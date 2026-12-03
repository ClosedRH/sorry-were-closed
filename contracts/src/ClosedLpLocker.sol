// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/*
    $CLOSED LP Locker + Buyback & Burn

    Uniswap v4 PositionManager 의 LP 포지션(NFT)을 영원히 보관한다.
    - 유동성을 빼는 함수가 없다. NFT 를 밖으로 보내는 함수도 없다.
    - PositionManager 는 NFT 를 콜백 없이 민팅하므로, 런칭 직후 launcher(배포자)가 lock(id)로
      그 포지션을 딱 한 번 등록한다. 이 컨트랙트가 실제로 그 NFT 를 갖고 있을 때만 된다.

    수수료 처리 (collectFees, 누구나 호출 가능):
    - 쌓인 LP 수수료(ETH + CLOSED)를 이 컨트랙트로 받아 나눈다.
      * ETH: creatorBps 는 feeRecipient, buybackBps 는 바이백 금고(여기 남김), deedsBps 는 그 장이 열린
             시간대의 시간 증서(HourDeeds), 나머지는 shop (종지기 팁 + 개장 시각 맞히기 상금).
      * CLOSED: creatorBps 는 feeRecipient, 나머지는 즉시 소각 (이미 토큰이라 살 필요 없음).
    - 개장 직후 봇 방지 수수료(80% -> 1%, 2분)로 쌓인 몫은 100% 홀더 몫:
      * 장중 처음 2분 동안은 collectFees 를 막는다.
      * 2분이 지난 뒤 그 장의 첫 collectFees 는 "도어버스터 정산": ETH 전부 바이백 금고, CLOSED 전부 소각.
      * 그 묶음에는 2분 이후 첫 수령 전까지의 1% 수수료와, 지난 장 마감 뒤 아무도 걷지 않은 수수료도
        섞일 수 있다 (봇이 매 장 마감 직후에 한 번 걷어서 줄인다). 섞이면 홀더에게 유리한 쪽이다.

    바이백 (buyback, keeper 만 호출 가능):
    - 장이 열려 있고 개장 후 2분이 지났을 때만. 훅이 이 컨트랙트의 스왑은 수수료 0 으로 처리한다.
    - 한 번에 최대 maxBuybackPerCall 만큼의 ETH 로 CLOSED 를 사서 바로 소각한다.
    - 연속 호출 사이 최소 BUYBACK_COOLDOWN. 시각은 keeper(봇)가 장중 랜덤으로 고른다.
    - 누구나 부를 수 있으면 봇이 "먼저 사기 -> buyback 호출 -> 바로 팔기"로 금고를 빼먹을 수 있어서
      호출을 keeper 로 제한한다. keeper 는 금고 ETH 를 바이백 말고 다른 데 쓸 수 없다.
    - 금고의 ETH 는 바이백 말고는 나갈 길이 없다.
*/

import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {IPositionManager} from "@uniswap/v4-periphery/src/interfaces/IPositionManager.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";

interface IBellHook {
    function marketStatus() external view returns (bool open, uint256 elapsed, bool needsBell);
    function sessionNumber() external view returns (uint256);
    function openTimeOf(uint256 session) external view returns (uint256);
}

interface IDeeds {
    function deposit(uint256 session) external payable;
}

interface IBurnable {
    function burn(uint256 amount) external;
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

contract ClosedLpLocker is IERC721Receiver, IUnlockCallback {
    uint256 public constant BPS = 10_000;
    uint256 public constant BUYBACK_COOLDOWN = 5 minutes;
    uint256 public constant BUYBACK_AFTER_OPEN = 2 minutes;
    uint256 public constant DOORBUSTER = 2 minutes; // 훅의 FEE_DECAY 와 같은 값

    IPositionManager public immutable positionManager;
    IPoolManager public immutable poolManager;
    address public immutable launcher;
    uint256 public immutable creatorBps; // 수수료 중 크리에이터 몫 (예: 4000 = 40%)
    uint256 public immutable buybackBps; // 수수료 중 바이백 몫 (예: 4000 = 40%)
    address public immutable shop; // 나머지 ETH 몫을 받는 ClosedShop
    address public immutable deeds; // 시간 증서 컨트랙트
    uint256 public immutable deedsBps; // 수수료 중 시간 증서 몫 (예: 1000 = 10%)
    uint256 public immutable maxBuybackPerCall; // wei

    address public feeRecipient;
    address public keeper;
    uint256 public tokenId;
    bool public locked;
    uint256 public lastBuyback;
    uint256 public totalBurned; // 이 컨트랙트가 소각한 CLOSED 누적
    uint256 public doorbusterSettled; // 도어버스터 정산을 마친 마지막 장 번호
    uint256 public creatorOwed; // 크리에이터 몫 중 송금 실패로 쌓인 ETH

    event Locked(uint256 indexed tokenId);
    event FeesCollected(uint256 ethToCreator, uint256 ethToBuyback, uint256 ethToShop, uint256 ethToDeeds, uint256 tokenToCreator, uint256 tokenBurned);
    event DoorbusterSettled(uint256 indexed session, uint256 ethToBuyback, uint256 tokenBurned);
    event Buyback(uint256 ethSpent, uint256 tokenBurned, address caller);
    event FeeRecipientChanged(address indexed from, address indexed to);
    event KeeperChanged(address indexed from, address indexed to);

    error NotLauncher();
    error NotOwnedByLocker();
    error AlreadyLocked();
    error NothingLocked();
    error NotFeeRecipient();
    error NotKeeper();
    error ZeroAddress();
    error BadBps();
    error ShopNotReady();
    error Cooldown();
    error NothingToBuy();
    error NotPoolManager();
    error EthSendFailed();
    error UnexpectedEth();
    error DoorbusterWindow();
    error TokenSendFailed();

    constructor(
        IPositionManager _positionManager,
        IPoolManager _poolManager,
        address _feeRecipient,
        address _keeper,
        address _shop,
        address _deeds,
        uint256 _creatorBps,
        uint256 _buybackBps,
        uint256 _deedsBps,
        uint256 _maxBuybackPerCall
    ) {
        if (_feeRecipient == address(0) || _keeper == address(0) || _shop == address(0) || _deeds == address(0)) {
            revert ZeroAddress();
        }
        if (_creatorBps + _buybackBps + _deedsBps > BPS) revert BadBps();
        positionManager = _positionManager;
        poolManager = _poolManager;
        launcher = msg.sender;
        feeRecipient = _feeRecipient;
        keeper = _keeper;
        shop = _shop;
        deeds = _deeds;
        deedsBps = _deedsBps;
        creatorBps = _creatorBps;
        buybackBps = _buybackBps;
        maxBuybackPerCall = _maxBuybackPerCall;
    }

    // ---------------- 잠금 ----------------

    function lock(uint256 id) external {
        if (msg.sender != launcher) revert NotLauncher();
        if (locked) revert AlreadyLocked();
        if (IERC721(address(positionManager)).ownerOf(id) != address(this)) revert NotOwnedByLocker();
        tokenId = id;
        locked = true;
        emit Locked(id);
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    // ---------------- 수수료 ----------------

    /// @notice 쌓인 LP 수수료를 받아 크리에이터 몫 / 바이백 금고 / 소각으로 나눈다. 누구나 호출 가능.
    function collectFees() external {
        if (!locked) revert NothingLocked();
        (PoolKey memory key,) = positionManager.getPoolAndPositionInfo(tokenId);
        IBurnable token = IBurnable(Currency.unwrap(key.currency1));

        // 도어버스터 구간 판정
        IBellHook bell = IBellHook(address(key.hooks));
        (bool open, uint256 elapsed, bool needsBell) = bell.marketStatus();
        // 이 수수료가 나온 장: 장중이거나 종 울리기 전이면 지금 장, 종이 울린 뒤 다음 장을 기다리는 중이면 직전 장
        uint256 feeSession = bell.sessionNumber();
        if (!open && !needsBell && feeSession > 1) feeSession -= 1;
        if (open && elapsed < DOORBUSTER) revert DoorbusterWindow();
        // 그 장의 첫 2분이 지났고 아직 도어버스터 정산 전이면, 이번 수령분 전부가 홀더 몫 (장중이든 마감 후든)
        bool doorbuster = false;
        uint256 o = bell.openTimeOf(feeSession);
        if (o != 0 && block.timestamp >= o + DOORBUSTER && doorbusterSettled < feeSession) {
            doorbusterSettled = feeSession;
            doorbuster = true;
        }

        uint256 eth0 = address(this).balance;
        uint256 tok0 = token.balanceOf(address(this));

        bytes memory actions = abi.encodePacked(uint8(Actions.DECREASE_LIQUIDITY), uint8(Actions.TAKE_PAIR));
        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(tokenId, uint256(0), uint128(0), uint128(0), bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1, address(this));
        positionManager.modifyLiquidities(abi.encode(actions, params), block.timestamp);

        uint256 ethGot = address(this).balance - eth0;
        uint256 tokGot = token.balanceOf(address(this)) - tok0;

        if (doorbuster) {
            // 전부 홀더 몫: ETH 는 바이백 금고에 남기고, CLOSED 는 소각
            if (tokGot > 0) {
                token.burn(tokGot);
                totalBurned += tokGot;
            }
            emit DoorbusterSettled(doorbusterSettled, ethGot, tokGot);
            return;
        }

        _split(token, ethGot, tokGot, feeSession);
    }

    function _split(IBurnable token, uint256 ethGot, uint256 tokGot, uint256 feeSession) internal {
        uint256 ethCreator = ethGot * creatorBps / BPS;
        uint256 ethBuyback = ethGot * buybackBps / BPS;
        uint256 ethDeeds = ethGot * deedsBps / BPS;
        uint256 ethShop = ethGot - ethCreator - ethBuyback - ethDeeds;
        uint256 tokCreator = tokGot * creatorBps / BPS;
        uint256 tokBurn = tokGot - tokCreator;

        if (ethCreator > 0) {
            // 받는 쪽이 거부해도 수령 전체가 멈추지 않게, 실패하면 쌓아 두고 나중에 찾아가게 한다
            (bool ok,) = feeRecipient.call{value: ethCreator}("");
            if (!ok) creatorOwed += ethCreator;
        }
        if (ethDeeds > 0) IDeeds(deeds).deposit{value: ethDeeds}(feeSession);
        if (ethShop > 0) {
            (bool ok2,) = shop.call{value: ethShop}("");
            if (!ok2) revert EthSendFailed();
        }
        if (tokCreator > 0 && !token.transfer(feeRecipient, tokCreator)) revert TokenSendFailed();
        if (tokBurn > 0) {
            token.burn(tokBurn);
            totalBurned += tokBurn;
        }
        emit FeesCollected(ethCreator, ethBuyback, ethShop, ethDeeds, tokCreator, tokBurn);
    }

    /// @notice 바이백 금고에 남은 ETH (크리에이터 미수령분 제외)
    function buybackBalance() public view returns (uint256) {
        return address(this).balance - creatorOwed;
    }

    /// @notice 송금 실패로 쌓인 크리에이터 몫을 찾아간다. 수수료 수령인만.
    function withdrawCreatorOwed(address payable to) external {
        if (msg.sender != feeRecipient) revert NotFeeRecipient();
        if (to == address(0)) revert ZeroAddress();
        uint256 a = creatorOwed;
        creatorOwed = 0;
        (bool ok,) = to.call{value: a}("");
        if (!ok) revert EthSendFailed();
    }

    // ---------------- 바이백 ----------------

    /// @notice 금고 ETH 로 CLOSED 를 사서 바로 소각. keeper 만 호출 가능.
    function buyback() external returns (uint256 spent, uint256 burned) {
        if (msg.sender != keeper) revert NotKeeper();
        if (!locked) revert NothingLocked();
        (PoolKey memory key,) = positionManager.getPoolAndPositionInfo(tokenId);
        (bool open, uint256 elapsed,) = IBellHook(address(key.hooks)).marketStatus();
        if (!open || elapsed < BUYBACK_AFTER_OPEN) revert ShopNotReady();
        if (block.timestamp < lastBuyback + BUYBACK_COOLDOWN) revert Cooldown();

        spent = buybackBalance();
        if (spent > maxBuybackPerCall) spent = maxBuybackPerCall;
        if (spent == 0) revert NothingToBuy();
        lastBuyback = block.timestamp;

        IBurnable token = IBurnable(Currency.unwrap(key.currency1));
        uint256 before = token.balanceOf(address(this));
        poolManager.unlock(abi.encode(key, spent));
        burned = token.balanceOf(address(this)) - before;
        token.burn(burned);
        totalBurned += burned;
        emit Buyback(spent, burned, msg.sender);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (PoolKey memory key, uint256 amount) = abi.decode(data, (PoolKey, uint256));
        BalanceDelta d = poolManager.swap(
            key,
            SwapParams({zeroForOne: true, amountSpecified: -int256(amount), sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            ""
        );
        poolManager.settle{value: uint256(uint128(-d.amount0()))}();
        poolManager.take(key.currency1, address(this), uint256(uint128(d.amount1())));
        return "";
    }

    // ---------------- 기타 ----------------

    function setFeeRecipient(address to) external {
        if (msg.sender != feeRecipient) revert NotFeeRecipient();
        if (to == address(0)) revert ZeroAddress();
        emit FeeRecipientChanged(feeRecipient, to);
        feeRecipient = to;
    }

    /// @notice 바이백 봇 교체. 수수료 수령인만 가능.
    function setKeeper(address to) external {
        if (msg.sender != feeRecipient) revert NotFeeRecipient();
        if (to == address(0)) revert ZeroAddress();
        emit KeeperChanged(keeper, to);
        keeper = to;
    }

    /// @dev ETH 는 PoolManager(수수료 정산) 에서만 받는다. 실수로 보낸 ETH 는 거절.
    receive() external payable {
        if (msg.sender != address(poolManager)) revert UnexpectedEth();
    }
}
