// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/*
    $CLOSED Shop: 종지기 팁, 개장 시각 맞히기, 단골 배지

    자금: 잠금 컨트랙트(ClosedLpLocker)가 LP 수수료 ETH 의 일부를 이 컨트랙트로 보낸다.
          받은 ETH 의 TIP_SHARE% 는 팁 통, 나머지는 게임 상금 통으로 간다. owner 없음.

    1) 종지기 팁 (ringAndTip)
       장이 끝난 뒤 누구나 호출. 훅의 ringBell() 을 대신 부른다 (두 단계). 다음 개장 시각을 정하는
       두 번째 호출자에게 팁(tipAmount)을 준다.
       팁 통이 비어 있으면 종만 울리고 팁은 0.

    2) 개장 시각 맞히기 (guess / settle / claim)
       - 장 N 이 열려 있는 동안, 다음 장(N+1)이 몇 시(UTC, 0~23)에 열릴지 찍는다.
       - 지갑당 장마다 한 번. 참가비 entryCost 만큼 CLOSED 를 소각한다 (먼저 이 컨트랙트에 approve).
       - 종이 울려 N+1 의 개장 시각이 정해지면 누구나 settle(N). 맞힌 사람들이 상금 통을 똑같이 나눈다.
         맞힌 사람이 없으면 상금은 다음 판으로 이월.
       - claim(N) 으로 각자 받아간다.

    3) 단골 배지 (checkIn)
       - 장이 열려 있을 때 minHold 이상 CLOSED 를 가진 지갑이 출석 체크.
       - 연속 출석(장 번호 기준) 3 / 7 / 30 회에 양도 불가 NFT 배지를 주고 등급을 올린다.
       - 토큰을 지갑끼리 옮겨가며 여러 지갑으로 출석하는 것은 막지 못한다. 배지는 기념품이다.
*/

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

interface IBellHookShop {
    function marketStatus() external view returns (bool open, uint256 elapsed, bool needsBell);
    function sessionNumber() external view returns (uint256);
    function openTimeOf(uint256 session) external view returns (uint256);
    function ringBell() external returns (uint256 openAt);
}

interface ITokenShop {
    function burnFrom(address account, uint256 value) external;
    function balanceOf(address account) external view returns (uint256);
}

contract ClosedShop is ERC721 {
    using Strings for uint256;

    uint256 public constant TIP_SHARE = 25; // 받은 ETH 중 팁 통 비율 (%)
    uint8 public constant NO_GUESS = 255;

    IBellHookShop public immutable hook;
    ITokenShop public immutable token;
    uint256 public immutable tipAmount; // wei
    uint256 public immutable entryCost; // CLOSED (18 decimals)
    uint256 public immutable minHold; // CLOSED (18 decimals)

    uint256 public tipPot;
    uint256 public gamePot;

    // ---- 게임 ----
    struct Round {
        bool settled;
        uint8 winningHour;
        uint256 perWinner;
        uint256 players;
    }

    mapping(uint256 => Round) public rounds;
    mapping(uint256 => mapping(uint8 => uint256)) public guessCount; // 장 -> 시 -> 인원
    mapping(uint256 => mapping(address => uint8)) internal _guessOf; // 0 = 안 찍음, 1..24 = 시+1
    mapping(uint256 => mapping(address => bool)) public claimed;

    // ---- 단골 ----
    mapping(address => uint256) public lastCheckIn; // 장 번호
    mapping(address => uint256) public streak;
    mapping(address => uint256) public visits;
    mapping(address => uint8) public badgeTier; // 0 없음, 1 단골(3), 2 VIP(7), 3 명예 점원(30)

    event Funded(address from, uint256 toTips, uint256 toGame);
    event BellRungWithTip(address ringer, uint256 openAt, uint256 tip);
    event Guessed(uint256 indexed round, address player, uint8 hour);
    event Settled(uint256 indexed round, uint8 winningHour, uint256 winners, uint256 perWinner);
    event Claimed(uint256 indexed round, address player, uint256 amount);
    event CheckedIn(address indexed who, uint256 session, uint256 streak, uint8 tier);

    error ShopClosed();
    error BadHour();
    error AlreadyGuessed();
    error AlreadySettled();
    error NotDrawnYet();
    error NotSettled();
    error NotAWinner();
    error AlreadyClaimed();
    error NotEnoughHeld();
    error AlreadyCheckedIn();
    error Soulbound();
    error EthSendFailed();

    constructor(IBellHookShop _hook, ITokenShop _token, uint256 _tipAmount, uint256 _entryCost, uint256 _minHold)
        ERC721("Sorry We're Closed Regulars", "REGULAR")
    {
        hook = _hook;
        token = _token;
        tipAmount = _tipAmount;
        entryCost = _entryCost;
        minHold = _minHold;
    }

    // ---------------- 자금 ----------------

    receive() external payable {
        uint256 toTips = msg.value * TIP_SHARE / 100;
        tipPot += toTips;
        gamePot += msg.value - toTips;
        emit Funded(msg.sender, toTips, msg.value - toTips);
    }

    // ---------------- 1) 종지기 팁 ----------------

    /// @notice 종 울리기 (두 단계). 다음 개장 시각을 정하는 두 번째 호출에만 팁을 준다.
    function ringAndTip() external returns (uint256 openAt, uint256 tip) {
        openAt = hook.ringBell(); // 장이 안 끝났거나 아직 공개할 수 없으면 여기서 되돌려진다
        if (openAt == 0) {
            emit BellRungWithTip(msg.sender, 0, 0);
            return (0, 0);
        }
        tip = tipAmount < tipPot ? tipAmount : tipPot;
        if (tip > 0) {
            tipPot -= tip;
            _send(msg.sender, tip);
        }
        emit BellRungWithTip(msg.sender, openAt, tip);
    }

    // ---------------- 2) 개장 시각 맞히기 ----------------

    /// @notice 지금 열린 장 동안, 다음 장이 열릴 UTC 시(0~23)를 찍는다.
    function guess(uint8 hourUtc) external {
        if (hourUtc > 23) revert BadHour();
        (bool open,,) = hook.marketStatus();
        if (!open) revert ShopClosed();
        uint256 r = hook.sessionNumber();
        if (_guessOf[r][msg.sender] != 0) revert AlreadyGuessed();
        token.burnFrom(msg.sender, entryCost);
        _guessOf[r][msg.sender] = hourUtc + 1;
        guessCount[r][hourUtc] += 1;
        rounds[r].players += 1;
        emit Guessed(r, msg.sender, hourUtc);
    }

    function guessOf(uint256 r, address who) external view returns (uint8) {
        uint8 g = _guessOf[r][who];
        return g == 0 ? NO_GUESS : g - 1;
    }

    /// @notice 다음 장의 개장 시각이 정해진 뒤 누구나 호출.
    function settle(uint256 r) external {
        Round storage rd = rounds[r];
        if (rd.settled) revert AlreadySettled();
        uint256 t = hook.openTimeOf(r + 1);
        if (t == 0) revert NotDrawnYet();
        uint8 h = uint8((t / 1 hours) % 24);
        uint256 winners = guessCount[r][h];
        rd.settled = true;
        rd.winningHour = h;
        if (winners > 0 && gamePot > 0) {
            rd.perWinner = gamePot / winners;
            gamePot -= rd.perWinner * winners;
        }
        emit Settled(r, h, winners, rd.perWinner);
    }

    function claim(uint256 r) external returns (uint256 amount) {
        Round storage rd = rounds[r];
        if (!rd.settled) revert NotSettled();
        uint8 g = _guessOf[r][msg.sender];
        if (g == 0 || g - 1 != rd.winningHour) revert NotAWinner();
        if (claimed[r][msg.sender]) revert AlreadyClaimed();
        claimed[r][msg.sender] = true;
        amount = rd.perWinner;
        if (amount > 0) _send(msg.sender, amount);
        emit Claimed(r, msg.sender, amount);
    }

    // ---------------- 3) 단골 배지 ----------------

    function checkIn() external returns (uint256 newStreak, uint8 tier) {
        (bool open,,) = hook.marketStatus();
        if (!open) revert ShopClosed();
        if (token.balanceOf(msg.sender) < minHold) revert NotEnoughHeld();
        uint256 s = hook.sessionNumber();
        uint256 last = lastCheckIn[msg.sender];
        if (last == s) revert AlreadyCheckedIn();

        newStreak = (last != 0 && last + 1 == s) ? streak[msg.sender] + 1 : 1;
        streak[msg.sender] = newStreak;
        lastCheckIn[msg.sender] = s;
        visits[msg.sender] += 1;

        tier = badgeTier[msg.sender];
        uint8 earned = newStreak >= 30 ? 3 : newStreak >= 7 ? 2 : newStreak >= 3 ? 1 : 0;
        if (earned > tier) {
            if (tier == 0) _mint(msg.sender, uint256(uint160(msg.sender)));
            badgeTier[msg.sender] = earned;
            tier = earned;
        }
        emit CheckedIn(msg.sender, s, newStreak, tier);
    }

    function tokenURI(uint256 id) public view override returns (string memory) {
        address who = ownerOf(id);
        uint8 t = badgeTier[who];
        string memory name = t == 3 ? "Honorary Clerk" : t == 2 ? "VIP" : "Regular";
        return string.concat(
            "data:application/json;utf8,{\"name\":\"$CLOSED ",
            name,
            "\",\"description\":\"Showed up when the shop was open. Soulbound.\",\"attributes\":[{\"trait_type\":\"Tier\",\"value\":\"",
            name,
            "\"},{\"trait_type\":\"Visits\",\"value\":",
            visits[who].toString(),
            "}]}"
        );
    }

    /// @dev 배지는 양도 불가: 민팅만 허용
    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        address from = _ownerOf(tokenId);
        if (from != address(0)) revert Soulbound();
        return super._update(to, tokenId, auth);
    }

    // ---------------- 내부 ----------------

    function _send(address to, uint256 amount) internal {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert EthSendFailed();
    }
}
