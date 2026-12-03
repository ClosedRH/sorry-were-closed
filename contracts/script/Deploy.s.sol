// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/*
    $CLOSED 런칭 스크립트 (한 번에 전부)

      1) 토큰 10억 개 민팅 (배포 지갑으로)
      2) 훅 배포 (주소 채굴 + CREATE2), launcher = 배포 지갑
      3) ETH/CLOSED 풀 초기화 (동적 수수료). 시작 가격 = START_TICK
      4) LP 잠금 컨트랙트 배포 (수수료 수령인 = FEE_RECIPIENT, 바이백 봇 = KEEPER), 훅에 바이백 주소 지정
      5) 공급량 전부를 CLOSED 한쪽짜리 LP 로 넣고, 포지션 NFT 를 잠금 컨트랙트로 바로 민팅
      6) 반올림으로 남는 극소량은 소각

    끝나면 배포 지갑에는 CLOSED 가 0 개. 유동성은 영원히 못 빼고, 수수료만 받는다.
    풀은 FIRST_OPEN 전까지 닫혀 있으니 3)과 5) 사이에 누가 거래할 틈도 없다.

    환경변수:
      PRIVATE_KEY       배포 지갑 키
      POOL_MANAGER      로빈후드 체인 Uniswap v4 PoolManager 0x8366a39cc670b4001a1121b8f6a443a643e40951
      POSITION_MANAGER  로빈후드 체인 Uniswap v4 PositionManager 0x58daec3116aae6d93017baaea7749052e8a04fa7
                        (Uniswap 문서 + Blockscout 검증 컨트랙트 확인, 2026-12-03. 배포 직전에 한 번 더 확인)
      PERMIT2           Permit2 (보통 0x000000000022D473030F116dDEE9F6B43aC78BA3)
      FIRST_OPEN        첫 개장 unix timestamp
      START_TICK        시작 가격 틱 (TICK_SPACING 200 의 배수).
                        시작 시가총액 M ETH 면 tick ≈ ln(1e9 / M) / ln(1.0001)
                        예: 3 ETH -> 196600, 5 ETH -> 191400, 10 ETH -> 184400
      MAX_BUY_ETH       개장 후 5분 동안 추가 수수료 없이 살 수 있는 1회 ETH 한도 (wei)
      FEE_RECIPIENT     LP 수수료 받을 지갑 (비우면 배포 지갑)
      CREATOR_BPS       ETH 수수료 중 개발 펀드 몫 (비우면 5000 = 50%). CLOSED 수수료는 전부 소각
      DEEDS_BPS         수수료 중 시간 증서 몫 (비우면 1000 = 10%)
      DEED_START / DEED_FLOOR  시간 증서 첫 가격 / 바닥가, 소각되는 CLOSED (비우면 5M / 500k).
                        뺏을 때마다 다음 가격은 낸 값 x1.2, 7일마다 절반
      NOTE_MIN          문 메모 최소 소각량 (비우면 100,000 CLOSED)
      BUYBACK_BPS       ETH 수수료 중 바이백 몫 (비우면 2000 = 20%). 나머지는 shop (팁 + 게임 상금)
      TIP_WEI           종지기 팁 (비우면 0.0002 ETH)
      ENTRY_COST        개장 시각 맞히기 참가비, 소각되는 CLOSED (비우면 100,000)
      MIN_HOLD          단골 출석에 필요한 최소 보유량 (비우면 1,000,000 CLOSED)
      MAX_BUYBACK_ETH   바이백 1회 최대 ETH (wei, 비우면 0.05 ETH)
      KEEPER            바이백을 실행할 봇 지갑 (bell bot: 0x68A91186BdEA663783Bcc552659ffAAc6fB4F20b)

    실행:
      forge script script/Deploy.s.sol --rpc-url $ROBINHOOD_RPC --broadcast
    CREATE2 Deployer Proxy(0x4e59...956C)가 체인에 있어야 함 (스크립트가 확인).
*/

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {IPositionManager} from "@uniswap/v4-periphery/src/interfaces/IPositionManager.sol";
import {Actions} from "@uniswap/v4-periphery/src/libraries/Actions.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IAllowanceTransfer} from "permit2/src/interfaces/IAllowanceTransfer.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {HookMiner} from "./HookMiner.sol";

import {SorryWereClosed} from "../src/SorryWereClosed.sol";
import {RandomBellHook} from "../src/RandomBellHook.sol";
import {ClosedLpLocker} from "../src/ClosedLpLocker.sol";
import {ClosedShop, IBellHookShop, ITokenShop} from "../src/ClosedShop.sol";
import {HourDeeds, IBellHookDeeds, ITokenDeeds} from "../src/HourDeeds.sol";
import {DoorNotes, IBellHookNotes, ITokenNotes} from "../src/DoorNotes.sol";
import {ClosedRouter} from "../src/ClosedRouter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract Deploy is Script {
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    uint256 constant MAX_BUY_TOKENS = 5_000_000 ether; // 토큰 개수 지정 매수 한도: 발행량의 0.5%
    int24 constant TICK_SPACING = 200;
    int24 constant LOWEST_TICK = -887200; // TICK_SPACING 에 맞춘 최저 틱

    struct Env {
        uint256 pk;
        address deployer;
        IPoolManager manager;
        IPositionManager posm;
        address permit2;
        uint256 firstOpen;
        int24 startTick;
        uint256 maxBuyEth;
        address feeRecipient;
        uint256 creatorBps;
        uint256 deedsBps;
        uint256 deedStart;
        uint256 deedFloor;
        uint256 noteMin;
        uint256 buybackBps;
        uint256 tipWei;
        uint256 entryCost;
        uint256 minHold;
        uint256 maxBuybackEth;
        address keeper;
    }

    function _env() internal view returns (Env memory e) {
        // 키는 PRIVATE_KEY 대신 forge 키스토어(--account)로도 쓸 수 있다: 그때는 DEPLOYER 에 주소를 넣는다
        e.pk = vm.envOr("PRIVATE_KEY", uint256(0));
        e.deployer = e.pk != 0 ? vm.addr(e.pk) : vm.envAddress("DEPLOYER");
        e.manager = IPoolManager(vm.envAddress("POOL_MANAGER"));
        e.posm = IPositionManager(vm.envAddress("POSITION_MANAGER"));
        e.permit2 = vm.envAddress("PERMIT2");
        e.firstOpen = vm.envUint("FIRST_OPEN");
        e.startTick = int24(vm.envInt("START_TICK"));
        e.maxBuyEth = vm.envUint("MAX_BUY_ETH");
        e.feeRecipient = vm.envOr("FEE_RECIPIENT", e.deployer);
        e.creatorBps = vm.envOr("CREATOR_BPS", uint256(5000));
        e.deedsBps = vm.envOr("DEEDS_BPS", uint256(1000));
        e.deedStart = vm.envOr("DEED_START", uint256(5_000_000 ether));
        e.deedFloor = vm.envOr("DEED_FLOOR", uint256(500_000 ether));
        e.noteMin = vm.envOr("NOTE_MIN", uint256(100_000 ether));
        e.buybackBps = vm.envOr("BUYBACK_BPS", uint256(2000));
        e.tipWei = vm.envOr("TIP_WEI", uint256(0.0002 ether));
        e.entryCost = vm.envOr("ENTRY_COST", uint256(100_000 ether));
        e.minHold = vm.envOr("MIN_HOLD", uint256(1_000_000 ether));
        e.maxBuybackEth = vm.envOr("MAX_BUYBACK_ETH", uint256(0.05 ether));
        e.keeper = vm.envAddress("KEEPER");

        require(CREATE2_DEPLOYER.code.length > 0, "no CREATE2 deployer on this chain");
        require(e.firstOpen > block.timestamp + 10 minutes, "FIRST_OPEN too soon");
        require(e.startTick % TICK_SPACING == 0 && e.startTick > LOWEST_TICK, "START_TICK must be a multiple of 200");
    }

    function run() external {
        Env memory e = _env();
        if (e.pk != 0) vm.startBroadcast(e.pk);
        else vm.startBroadcast(e.deployer);

        // 1) 토큰
        SorryWereClosed token = new SorryWereClosed(e.deployer);
        uint256 supply = token.TOTAL_SUPPLY();

        // 2) 훅
        RandomBellHook hook = _deployHook(e, address(token));

        // 3) 풀
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(token)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        e.manager.initialize(key, TickMath.getSqrtPriceAtTick(e.startTick));

        // 4) shop (팁, 게임, 배지), 시간 증서, 문 메모 + 잠금 컨트랙트
        (address shop, address deeds, address notes, ClosedLpLocker locker) = _deployExtras(e, address(hook), address(token));
        hook.setBuybacker(address(locker)); // 바이백 스왑은 수수료 0

        // 5) 공급량 전부를 한쪽짜리 LP 로, NFT 는 잠금 컨트랙트로
        uint256 positionId = e.posm.nextTokenId();
        _mintLockedLp(e, key, address(token), supply, address(locker));
        locker.lock(positionId);
        require(locker.locked() && IERC721(address(e.posm)).ownerOf(positionId) == address(locker), "LP not locked");
        hook.sealLiquidity(); // 이후 누구도 이 풀에 유동성을 넣을 수 없음

        // 6) 사이트용 스왑 창구 (owner 없음, 돈 보관 안 함)
        address router = address(new ClosedRouter(e.manager, IERC20(address(token)), address(hook)));

        // 7) 남은 극소량 소각
        uint256 dust = token.balanceOf(e.deployer);
        if (dust > 0) token.burn(dust);

        vm.stopBroadcast();

        console2.log("CLOSED token :", address(token));
        console2.log("Bell hook    :", address(hook));
        console2.log("LP locker    :", address(locker));
        console2.log("Shop         :", shop);
        console2.log("Hour deeds   :", deeds);
        console2.log("Door notes   :", notes);
        console2.log("Site router  :", router);
        console2.log("LP token id  :", locker.tokenId());
        console2.log("Dust burned  :", dust);
        console2.log("First open   :", e.firstOpen);
    }

    function _deployExtras(Env memory e, address hook, address token)
        internal
        returns (address shop, address deeds, address notes, ClosedLpLocker locker)
    {
        shop = address(new ClosedShop(IBellHookShop(hook), ITokenShop(token), e.tipWei, e.entryCost, e.minHold));
        deeds = address(new HourDeeds(IBellHookDeeds(hook), ITokenDeeds(token), shop, e.deedStart, e.deedFloor));
        notes = address(new DoorNotes(IBellHookNotes(hook), ITokenNotes(token), e.noteMin));
        locker = new ClosedLpLocker(
            e.posm, e.manager, e.feeRecipient, e.keeper, shop, deeds, e.creatorBps, e.buybackBps, e.deedsBps, e.maxBuybackEth
        );
    }

    function _deployHook(Env memory e, address token) internal returns (RandomBellHook hook) {
        uint160 flags = uint160(Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_SWAP_FLAG);
        bytes memory args =
            abi.encode(e.manager, Currency.wrap(token), e.maxBuyEth, MAX_BUY_TOKENS, e.firstOpen, e.deployer);
        (address predicted, bytes32 salt) =
            HookMiner.find(CREATE2_DEPLOYER, flags, type(RandomBellHook).creationCode, args);
        hook = new RandomBellHook{salt: salt}(
            e.manager, Currency.wrap(token), e.maxBuyEth, MAX_BUY_TOKENS, e.firstOpen, e.deployer
        );
        require(address(hook) == predicted, "hook address mismatch");
    }

    function _mintLockedLp(Env memory e, PoolKey memory key, address token, uint256 supply, address locker)
        internal
    {
        // 범위: [최저 틱, 시작 틱]. 시작 가격이 범위 위 끝이라 CLOSED 만 들어간다.
        uint160 sqrtLower = TickMath.getSqrtPriceAtTick(LOWEST_TICK);
        uint160 sqrtUpper = TickMath.getSqrtPriceAtTick(e.startTick);
        uint256 liquidity = LiquidityAmounts.getLiquidityForAmount1(sqrtLower, sqrtUpper, supply);

        SorryWereClosed(token).approve(e.permit2, supply);
        IAllowanceTransfer(e.permit2).approve(token, address(e.posm), uint160(supply), uint48(block.timestamp + 1 hours));

        bytes memory actions = abi.encodePacked(uint8(Actions.MINT_POSITION), uint8(Actions.SETTLE_PAIR));
        bytes[] memory params = new bytes[](2);
        params[0] = abi.encode(key, LOWEST_TICK, e.startTick, liquidity, uint128(0), uint128(supply), locker, bytes(""));
        params[1] = abi.encode(key.currency0, key.currency1);
        e.posm.modifyLiquidities(abi.encode(actions, params), block.timestamp + 1 hours);
    }
}
