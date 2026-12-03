// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/*
    $CLOSED Hour Deeds: UTC 0~23시, 24개의 증서. 누구나 언제든 뺏을 수 있다.

    - 뺏기: take(hour, maxBurn). 지금 가격만큼 CLOSED 를 소각하면 증서가 내게 온다 (먼저 approve).
      처음 가격은 startPrice. 누가 뺏으면 다음 가격은 그 사람이 낸 값 x STEP(1.2배)에서 시작해
      HALVING(7일)마다 절반으로 줄어든다. floorPrice 아래로는 내려가지 않는다.
    - 수익: 잠금 컨트랙트가 일반 수수료 ETH 의 일부를 deposit(장 번호)로 보낸다. 그 장이 열린
      UTC 시의 증서 주인에게 쌓인다. 단, 증서를 뺏은 지 COOLDOWN(24시간) 안이거나 주인이 없으면
      그 몫은 shop(종지기 팁 + 맞히기 상금)으로 간다. 다음 개장 시각은 12~24시간 전에 공개되므로,
      공개된 시간대를 개장 직전에 뺏어 수익만 챙기는 걸 막는다.
    - 쌓인 ETH 는 주소별로 남는다. 증서를 뺏겨도 이미 쌓인 몫은 그대로 claim() 할 수 있다.
    - owner 없음.
*/

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

interface IBellHookDeeds {
    function openTimeOf(uint256 session) external view returns (uint256);
}

interface ITokenDeeds {
    function burnFrom(address account, uint256 value) external;
}

contract HourDeeds is ERC721 {
    using Strings for uint256;

    uint256 public constant STEP_BPS = 12_000; // 다음 가격 = 낸 값 x 1.2
    uint256 public constant HALVING = 7 days; // 가격이 절반이 되는 시간
    uint256 public constant COOLDOWN = 24 hours; // 뺏은 뒤 수익이 쌓이지 않는 시간

    IBellHookDeeds public immutable hook;
    ITokenDeeds public immutable token;
    address public immutable shop;
    uint256 public immutable startPrice;
    uint256 public immutable floorPrice;

    mapping(uint256 => uint256) public lastPaid; // 시 -> 마지막으로 뺏을 때 낸 값 (0 = 아직 아무도)
    mapping(uint256 => uint256) public takenAt; // 시 -> 마지막으로 뺏긴 시각
    mapping(uint256 => uint256) public earned; // 시 -> 이 증서로 누적된 ETH
    mapping(address => uint256) public owed; // 주소 -> 찾아갈 ETH
    uint256 public totalBurned;

    event Taken(uint256 indexed hourUtc, address indexed from, address indexed to, uint256 burned);
    event Deposited(uint256 indexed session, uint256 indexed hourUtc, address to, uint256 amount);
    event Claimed(address indexed owner, uint256 amount);

    error BadHour();
    error TooExpensive(uint256 price);
    error AlreadyYours();
    error NothingToClaim();
    error EthSendFailed();

    constructor(
        IBellHookDeeds _hook,
        ITokenDeeds _token,
        address _shop,
        uint256 _startPrice,
        uint256 _floorPrice
    ) ERC721("Sorry We're Closed Hour Deeds", "HOUR") {
        hook = _hook;
        token = _token;
        shop = _shop;
        startPrice = _startPrice;
        floorPrice = _floorPrice;
    }

    /// @notice 지금 이 시간대 증서를 뺏는 데 드는 CLOSED (소각됨)
    function price(uint256 hourUtc) public view returns (uint256) {
        if (hourUtc > 23) revert BadHour();
        uint256 paid = lastPaid[hourUtc];
        if (paid == 0) return startPrice;
        uint256 p = paid * STEP_BPS / 10_000;
        uint256 e = block.timestamp - takenAt[hourUtc];
        uint256 halvings = e / HALVING;
        if (halvings >= 64) return floorPrice;
        p >>= halvings;
        // 한 주 안에서는 직선으로 절반까지
        p -= p * (e % HALVING) / (2 * HALVING);
        return p < floorPrice ? floorPrice : p;
    }

    /// @notice 수익이 다시 쌓이기 시작하는 시각
    function earningFrom(uint256 hourUtc) public view returns (uint256) {
        return takenAt[hourUtc] + COOLDOWN;
    }

    function take(uint256 hourUtc, uint256 maxBurn) external returns (uint256 paid) {
        paid = price(hourUtc);
        if (paid > maxBurn) revert TooExpensive(paid);
        address from = _ownerOf(hourUtc);
        if (from == msg.sender) revert AlreadyYours();
        token.burnFrom(msg.sender, paid);
        totalBurned += paid;
        lastPaid[hourUtc] = paid;
        takenAt[hourUtc] = block.timestamp;
        if (from == address(0)) _mint(msg.sender, hourUtc);
        else _update(msg.sender, hourUtc, address(0)); // 강제 이전 (승인 없이)
        emit Taken(hourUtc, from, msg.sender, paid);
    }

    /// @notice 장 번호의 개장 시각으로 시간대를 정해 그 증서 주인에게 ETH 를 쌓는다. 누구나 보낼 수 있다.
    function deposit(uint256 session) external payable {
        uint256 h = (hook.openTimeOf(session) / 1 hours) % 24;
        address holder = _ownerOf(h);
        if (holder == address(0) || block.timestamp < takenAt[h] + COOLDOWN) {
            (bool ok,) = shop.call{value: msg.value}("");
            if (!ok) revert EthSendFailed();
            emit Deposited(session, h, shop, msg.value);
            return;
        }
        owed[holder] += msg.value;
        earned[h] += msg.value;
        emit Deposited(session, h, holder, msg.value);
    }

    function claim() external returns (uint256 amount) {
        amount = owed[msg.sender];
        if (amount == 0) revert NothingToClaim();
        owed[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert EthSendFailed();
        emit Claimed(msg.sender, amount);
    }

    function tokenURI(uint256 id) public view override returns (string memory) {
        _requireOwned(id);
        string memory hh = id < 10 ? string.concat("0", id.toString()) : id.toString();
        return string.concat(
            "data:application/json;utf8,{\"name\":\"Hour Deed ",
            hh,
            ":00 UTC\",\"description\":\"Earns a share of $CLOSED pool fees whenever the shop opens in this hour. Anyone can take it by burning more $CLOSED.\",\"attributes\":[{\"trait_type\":\"Hour (UTC)\",\"value\":",
            id.toString(),
            "},{\"trait_type\":\"Last paid (wei)\",\"value\":",
            lastPaid[id].toString(),
            "},{\"trait_type\":\"Earned (wei)\",\"value\":",
            earned[id].toString(),
            "}]}"
        );
    }
}
