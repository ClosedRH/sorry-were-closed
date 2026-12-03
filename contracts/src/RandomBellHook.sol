// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/*
    Random Bell Hook v3 (Uniswap v4, Robinhood Chain)

    - 하루 한 번, 1시간만 스왑 가능. 개장 시각은 매번 랜덤.
    - 종 울리기는 두 단계 (누구나 호출):
        1) 장이 끝난 뒤 ringBell(): 지금 시각을 기준점으로 잡고, "다음 블록"의 해시를 난수로 쓰기로 약속한다.
        2) 그 블록이 지난 뒤 ringBell() 한 번 더: 그 블록 해시로 다음 개장 = 기준점 + 12시간 + (0~12시간).
       호출하는 사람이 결과를 미리 보고 유리한 순간을 고를 수 없다 (맞히기 게임, 시간 증서 조작 방지).
       256블록 안에 2)가 없으면 1)부터 다시.
    - 개장 직후 봇 방지: 수수료 80%에서 2분 동안 제곱 곡선으로 1%까지.
      개장 후 5분 동안 한도를 넘는 매수는 한도 배수 1당 +10%p (총 80% 상한).
    - 기습 해피아워: 개장 10~49분을 3분 칸 13개로 나눠 칸마다 그 자리에서 추첨, 장마다 정확히 한 번 3분 동안 0%.
    - 연장 영업: 장중에 CLOSED 를 소각해 5분씩 (비용 두 배씩, 최대 6단계).
    - 유동성: 배포자가 처음 한 번 넣은 뒤 sealLiquidity() 로 닫는다. 이후 누구도 이 풀에 유동성을 넣을 수 없다
      (개장 직전 집중 유동성을 넣어 수수료를 가로채는 JIT 공격 차단). 빼기는 막지 않는다 (잠금 LP 는 애초에 못 뺀다).
    - 풀 초기화는 배포자만, 한 번. 바이백 컨트랙트(배포자가 한 번 지정)의 스왑은 수수료 0.
    - owner 없음. 배포 후 규칙을 바꿀 수 있는 사람은 아무도 없음.

    난수: 블록 해시. 체인 운영자(시퀀서)는 영향을 줄 수 있다. 해피아워 추첨은 칸에 처음 들어온 거래가
    직전 블록 해시로 정하므로, 그 순간을 고르는 거래자는 몇 초 먼저 알 수 있다 (금액 이득은 그 3분의 0% 수수료뿐).

    한계: 이 훅이 없는 별도 ETH/CLOSED 풀을 누군가 만들면 그 풀은 24시간 거래된다. 토큰 전송을 막지 않는 한 못 막는다.

    배포 메모: 훅 주소 하위 비트 = BEFORE_INITIALIZE | BEFORE_ADD_LIQUIDITY | BEFORE_SWAP -> salt 채굴 후 CREATE2.
*/

import {BaseHook} from "@openzeppelin/uniswap-hooks/src/base/BaseHook.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {SwapParams, ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";

interface IBurnFrom {
    function burnFrom(address account, uint256 value) external;
}

contract RandomBellHook is BaseHook {
    using LPFeeLibrary for uint24;

    // ---- 시간 규칙 ----
    uint256 public constant SESSION = 1 hours;
    uint256 public constant FEE_DECAY = 2 minutes;
    uint256 public constant SIZE_WINDOW = 5 minutes;
    uint256 public constant MIN_NOTICE = 12 hours;
    uint256 public constant RANDOM_RANGE = 12 hours;
    uint256 public constant HAPPY_LEN = 3 minutes;
    uint256 public constant HAPPY_EARLIEST = 10 minutes;
    uint256 public constant HAPPY_SLOTS = 13; // 개장 10분~49분을 3분 칸 13개로. 칸마다 그 자리에서 추첨 (예고 없음)
    uint256 public constant OVERTIME_STEP = 5 minutes;
    uint256 public constant OVERTIME_MAX_STEPS = 6;
    uint256 public constant OVERTIME_BASE_COST = 5_000_000 ether;

    // ---- 수수료 (pips: 1_000_000 = 100%) ----
    uint24 public constant START_FEE = 800_000; // 80%
    uint24 public constant BASE_FEE = 10_000; // 1%
    uint256 public constant SURCHARGE_PER_MULTIPLE = 100_000; // 한도 배수 1당 +10%p
    uint24 public constant MAX_FEE = 800_000; // 80%

    Currency public immutable bellToken;
    address public immutable launcher;
    uint256 public immutable maxBuyEthIn; // 정확한 입력(ETH로 사기) 기준 한도, wei
    uint256 public immutable maxBuyTokensOut; // 정확한 출력(토큰 개수 지정) 기준 한도

    uint256 public nextOpen;
    uint256 public sessionNumber;
    bool public poolInitialized;
    bool public liquiditySealed; // true 가 되면 누구도 유동성을 더 넣을 수 없음
    uint256 public drawBlock; // 종 1단계 후 난수로 쓸 블록 번호 (0 = 대기 중 아님)
    uint256 public drawBase; // 종 1단계 시각 (다음 개장 계산 기준점)
    address public buybacker;
    uint256 public overtimeSteps; // 현재 장에 산 연장 단계 수
    uint256 public happyStart; // 이번 장 해피아워가 시작된 시각 (아직이면 0)
    uint256 public happySession; // happyStart 가 속한 장 번호
    uint256 public happyChecked; // 이번 장에서 추첨을 마친 칸 수 (칸 번호 + 1)
    mapping(uint256 => uint256) public openTimeOf; // 장 번호 -> 개장 시각

    event BellRung(uint256 indexed sessionNumber, uint256 openAt, address ringer);
    event BellPulled(uint256 indexed sessionNumber, uint256 drawBlock, address puller);
    event LiquiditySealed();
    event HappyHour(uint256 indexed sessionNumber, uint256 startsAt);
    event Overtime(uint256 indexed sessionNumber, uint256 step, uint256 burned, uint256 closesAt, address buyer);

    error MarketClosed();
    error WrongPool();
    error NotLauncher();
    error BuybackerAlreadySet();
    error SessionNotOver();
    error FirstOpenInPast();
    error OvertimeMaxed();
    error DrawNotReady();
    error LiquidityClosed();

    constructor(
        IPoolManager _poolManager,
        Currency _bellToken,
        uint256 _maxBuyEthIn,
        uint256 _maxBuyTokensOut,
        uint256 _firstOpen,
        address _launcher
    ) BaseHook(_poolManager) {
        if (_firstOpen <= block.timestamp) revert FirstOpenInPast();
        bellToken = _bellToken;
        maxBuyEthIn = _maxBuyEthIn;
        maxBuyTokensOut = _maxBuyTokensOut;
        launcher = _launcher;
        nextOpen = _firstOpen;
        sessionNumber = 1;
        openTimeOf[1] = _firstOpen;
        emit BellRung(1, _firstOpen, msg.sender);
    }

    function getHookPermissions() public pure override returns (Hooks.Permissions memory) {
        return Hooks.Permissions({
            beforeInitialize: true,
            afterInitialize: false,
            beforeAddLiquidity: true,
            afterAddLiquidity: false,
            beforeRemoveLiquidity: false,
            afterRemoveLiquidity: false,
            beforeSwap: true,
            afterSwap: false,
            beforeDonate: false,
            afterDonate: false,
            beforeSwapReturnDelta: false,
            afterSwapReturnDelta: false,
            afterAddLiquidityReturnDelta: false,
            afterRemoveLiquidityReturnDelta: false
        });
    }

    /// @notice 바이백 컨트랙트 지정. 배포자만, 딱 한 번.
    function setBuybacker(address b) external {
        if (msg.sender != launcher) revert NotLauncher();
        if (buybacker != address(0) || b == address(0)) revert BuybackerAlreadySet();
        buybacker = b;
    }

    /// @notice 유동성 넣기를 영구히 닫는다. 배포자만 (잠금 LP 를 넣은 직후).
    function sealLiquidity() external {
        if (msg.sender != launcher) revert NotLauncher();
        liquiditySealed = true;
        emit LiquiditySealed();
    }

    // ---------------- 종 울리기 ----------------

    /// @notice 장이 끝난 뒤 누구나 호출. 첫 호출은 약속(0 반환), 다음 블록이 지난 뒤 두 번째 호출이 다음 개장 시각을 정한다.
    function ringBell() external returns (uint256 openAt) {
        uint256 db = drawBlock;
        if (db == 0) {
            if (block.timestamp < sessionEnd()) revert SessionNotOver();
            _pull();
            return 0;
        }
        if (block.number <= db) revert DrawNotReady();
        bytes32 h = blockhash(db);
        if (h == bytes32(0)) {
            _pull(); // 256블록이 지나 해시가 사라짐: 다시 약속
            return 0;
        }
        uint256 rand = uint256(keccak256(abi.encodePacked(h, sessionNumber, address(this))));
        openAt = drawBase + MIN_NOTICE + (rand % RANDOM_RANGE);
        if (openAt < block.timestamp + 10 minutes) openAt = block.timestamp + 10 minutes; // 공개가 매우 늦은 경우

        drawBlock = 0;
        nextOpen = openAt;
        sessionNumber += 1;
        openTimeOf[sessionNumber] = openAt;
        overtimeSteps = 0;
        emit BellRung(sessionNumber, openAt, msg.sender);
    }

    function _pull() internal {
        drawBlock = block.number + 1;
        drawBase = block.timestamp;
        emit BellPulled(sessionNumber, block.number + 1, msg.sender);
    }

    /// @notice 종 2단계를 지금 호출할 수 있는지
    function canReveal() external view returns (bool) {
        return drawBlock != 0 && block.number > drawBlock;
    }

    // ---------------- view helpers ----------------

    /// @return open 지금 장이 열려 있는지
    /// @return elapsed 개장 후 경과 초 (닫혀 있으면 0)
    /// @return needsBell 장이 끝났고 아직 ringBell()이 호출되지 않았는지
    function marketStatus() public view returns (bool open, uint256 elapsed, bool needsBell) {
        uint256 o = nextOpen;
        if (block.timestamp < o) return (false, 0, false);
        if (block.timestamp < sessionEnd()) return (true, block.timestamp - o, false);
        return (false, 0, true);
    }

    /// @notice 해피아워 추첨. 개장 10분부터 3분 칸마다 한 번, 그 칸에 처음 들어온 스왑 또는 누구의 호출로 실행된다.
    ///         남은 칸이 n개면 확률 1/n 으로 당첨되므로, 칸마다 추첨이 돌면 장마다 정확히 한 번 (마지막 칸은 확정).
    ///         결과는 당첨 순간까지 체인 어디에도 없다.
    function drawHappy() public returns (bool started) {
        (bool open, uint256 elapsed,) = marketStatus();
        if (!open || elapsed < HAPPY_EARLIEST) return false;
        uint256 slot = (elapsed - HAPPY_EARLIEST) / HAPPY_LEN;
        if (slot >= HAPPY_SLOTS) return false;
        uint256 s = sessionNumber;
        if (happySession != s) {
            happySession = s;
            happyStart = 0;
            happyChecked = 0;
        }
        if (happyStart != 0 || slot < happyChecked) return false;
        happyChecked = slot + 1;
        uint256 rand = uint256(keccak256(abi.encodePacked(blockhash(block.number - 1), block.timestamp, s, slot)));
        if (rand % (HAPPY_SLOTS - slot) == 0) {
            happyStart = block.timestamp;
            emit HappyHour(s, block.timestamp);
            return true;
        }
        return false;
    }

    /// @notice 지금이 해피아워인지
    function isHappyHour() public view returns (bool) {
        return happySession == sessionNumber && happyStart != 0 && block.timestamp < happyStart + HAPPY_LEN;
    }

    /// @notice 현재(또는 다음) 장의 마감 시각. 연장 영업 포함.
    function sessionEnd() public view returns (uint256) {
        return nextOpen + SESSION + overtimeSteps * OVERTIME_STEP;
    }

    /// @notice 다음 연장 단계 비용 (CLOSED, 18 decimals). 최대면 0.
    function overtimeCost() public view returns (uint256) {
        if (overtimeSteps >= OVERTIME_MAX_STEPS) return 0;
        return OVERTIME_BASE_COST << overtimeSteps;
    }

    /// @notice 장중에 CLOSED 를 소각해 영업시간을 5분 늘린다. 먼저 이 훅에 approve 필요.
    function buyOvertime() external returns (uint256 closesAt) {
        (bool open,,) = marketStatus();
        if (!open) revert MarketClosed();
        if (overtimeSteps >= OVERTIME_MAX_STEPS) revert OvertimeMaxed();
        uint256 cost = overtimeCost();
        IBurnFrom(Currency.unwrap(bellToken)).burnFrom(msg.sender, cost);
        overtimeSteps += 1;
        closesAt = sessionEnd();
        emit Overtime(sessionNumber, overtimeSteps, cost, closesAt, msg.sender);
    }

    function secondsUntilOpen() external view returns (uint256) {
        if (block.timestamp < nextOpen) return nextOpen - block.timestamp;
        return 0;
    }

    /// @notice 시간에 따른 기본 수수료. 80% -> 1%, 남은 시간 비율의 제곱으로 감소.
    function timeFee(uint256 elapsed) public pure returns (uint24) {
        if (elapsed >= FEE_DECAY) return BASE_FEE;
        uint256 remaining = FEE_DECAY - elapsed;
        return uint24(BASE_FEE + (uint256(START_FEE - BASE_FEE) * remaining * remaining) / (FEE_DECAY * FEE_DECAY));
    }

    /// @notice 큰 매수에 붙는 추가 수수료 (개장 후 5분 동안만)
    /// @param size 매수 크기 (ETH 입력이면 wei, 토큰 출력이면 토큰 단위)
    /// @param limit 그 단위의 한도
    function sizeSurcharge(uint256 size, uint256 limit) public pure returns (uint256) {
        if (limit == 0 || size <= limit) return 0;
        return (SURCHARGE_PER_MULTIPLE * (size - limit)) / limit;
    }

    /// @notice 지금 이 스왑에 적용될 수수료 (웹사이트/테스트용)
    function quoteFee(bool isBuy, bool exactInput, uint256 size) public view returns (uint24) {
        (, uint256 elapsed,) = marketStatus();
        return _feeFor(elapsed, isBuy, exactInput, size);
    }

    function _feeFor(uint256 elapsed, bool isBuy, bool exactInput, uint256 size) internal view returns (uint24) {
        if (isHappyHour()) return 0;
        uint256 fee = timeFee(elapsed);
        if (isBuy && elapsed < SIZE_WINDOW) {
            fee += exactInput ? sizeSurcharge(size, maxBuyEthIn) : sizeSurcharge(size, maxBuyTokensOut);
        }
        if (fee > MAX_FEE) fee = MAX_FEE;
        return uint24(fee);
    }

    // ---------------- hooks ----------------

    function _beforeInitialize(address sender, PoolKey calldata key, uint160) internal override returns (bytes4) {
        if (sender != launcher) revert NotLauncher();
        if (poolInitialized) revert WrongPool();
        if (!(key.currency0 == bellToken || key.currency1 == bellToken)) revert WrongPool();
        if (!key.fee.isDynamicFee()) revert WrongPool();
        poolInitialized = true;
        return this.beforeInitialize.selector;
    }

    function _beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata)
        internal
        view
        override
        returns (bytes4)
    {
        // 봉인 전에는 배포자가 보낸 거래에서만 (배포 스크립트의 잠금 LP), 봉인 후에는 아무도
        if (liquiditySealed || tx.origin != launcher) revert LiquidityClosed();
        return this.beforeAddLiquidity.selector;
    }

    function _beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        internal
        override
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        (bool open, uint256 elapsed,) = marketStatus();
        if (!open) revert MarketClosed();
        drawHappy();

        // 바이백 컨트랙트의 매수는 수수료 0 (장 시간 규칙은 그대로)
        if (sender == buybacker && buybacker != address(0)) {
            return (this.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, LPFeeLibrary.OVERRIDE_FEE_FLAG);
        }

        // 매수 = 상대 통화를 내고 bellToken을 받는 방향
        bool tokenIs1 = key.currency1 == bellToken;
        bool isBuy = tokenIs1 ? params.zeroForOne : !params.zeroForOne;
        bool exactInput = params.amountSpecified < 0;
        uint256 size = exactInput ? uint256(-params.amountSpecified) : uint256(params.amountSpecified);

        uint24 fee = _feeFor(elapsed, isBuy, exactInput, size) | LPFeeLibrary.OVERRIDE_FEE_FLAG;
        return (this.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, fee);
    }
}
