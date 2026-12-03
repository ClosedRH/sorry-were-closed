// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/*
    $CLOSED 사이트용 스왑 창구 (ETH <-> CLOSED, 한 풀 전용)

    - buy(minOut, deadline): 보낸 ETH 로 CLOSED 를 사서 보낸 사람에게. 남는 ETH 는 돌려준다.
    - sell(amountIn, minOut, deadline): CLOSED 를 팔아 ETH 를 보낸 사람에게 (먼저 이 컨트랙트에 approve).
    - quoteBuy / quoteSell: 지금 받을 수량 (실제로 스왑해 보고 되돌림). eth_call 로 부른다.
    - 받을 최소 수량(minOut)보다 적으면 거래 전체가 취소된다.
    - 수수료는 훅이 정하는 풀 수수료 그대로. 이 컨트랙트는 수수료를 떼지 않고, 보관하는 돈도 없다. owner 없음.
*/

import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract ClosedRouter is IUnlockCallback {
    using SafeERC20 for IERC20;

    IPoolManager public immutable manager;
    IERC20 public immutable token;
    address public immutable hook;
    int24 public constant TICK_SPACING = 200;

    uint8 private constant BUY = 0;
    uint8 private constant SELL = 1;

    event Bought(address indexed user, uint256 ethIn, uint256 tokenOut);
    event Sold(address indexed user, uint256 tokenIn, uint256 ethOut);

    error Expired();
    error TooLittleReceived(uint256 got);
    error NotPoolManager();
    error QuoteResult(uint256 out);
    error EthSendFailed();

    constructor(IPoolManager _manager, IERC20 _token, address _hook) {
        manager = _manager;
        token = _token;
        hook = _hook;
    }

    function poolKey() public view returns (PoolKey memory) {
        return PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(token)),
            fee: LPFeeLibrary.DYNAMIC_FEE_FLAG,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(hook)
        });
    }

    function buy(uint256 minOut, uint256 deadline) external payable returns (uint256 out) {
        if (block.timestamp > deadline) revert Expired();
        (uint256 spent, uint256 got) =
            abi.decode(manager.unlock(abi.encode(BUY, false, msg.sender, msg.value, minOut)), (uint256, uint256));
        out = got;
        if (msg.value > spent) _sendEth(msg.sender, msg.value - spent);
        emit Bought(msg.sender, spent, got);
    }

    function sell(uint256 amountIn, uint256 minOut, uint256 deadline) external returns (uint256 out) {
        if (block.timestamp > deadline) revert Expired();
        (uint256 spent, uint256 got) =
            abi.decode(manager.unlock(abi.encode(SELL, false, msg.sender, amountIn, minOut)), (uint256, uint256));
        out = got;
        emit Sold(msg.sender, spent, got);
    }

    /// @notice ethIn 으로 지금 사면 받을 CLOSED. eth_call 전용 (상태를 바꾸지 않음).
    function quoteBuy(uint256 ethIn) external returns (uint256) {
        return _quote(BUY, ethIn);
    }

    /// @notice CLOSED amountIn 을 지금 팔면 받을 ETH. eth_call 전용.
    function quoteSell(uint256 amountIn) external returns (uint256) {
        return _quote(SELL, amountIn);
    }

    function _quote(uint8 side, uint256 amountIn) internal returns (uint256) {
        try manager.unlock(abi.encode(side, true, msg.sender, amountIn, uint256(0))) {
            return 0;
        } catch (bytes memory r) {
            if (r.length == 36 && bytes4(r) == QuoteResult.selector) {
                uint256 v;
                assembly {
                    v := mload(add(r, 36))
                }
                return v;
            }
            assembly {
                revert(add(r, 32), mload(r))
            }
        }
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert NotPoolManager();
        (uint8 side, bool quoteOnly, address user, uint256 amountIn, uint256 minOut) =
            abi.decode(data, (uint8, bool, address, uint256, uint256));
        PoolKey memory key = poolKey();
        bool zeroForOne = side == BUY;
        BalanceDelta d = manager.swap(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        uint256 spent;
        uint256 got;
        if (zeroForOne) {
            spent = uint256(uint128(-d.amount0()));
            got = uint256(uint128(d.amount1()));
        } else {
            spent = uint256(uint128(-d.amount1()));
            got = uint256(uint128(d.amount0()));
        }
        if (quoteOnly) revert QuoteResult(got);
        if (got < minOut) revert TooLittleReceived(got);

        if (zeroForOne) {
            manager.settle{value: spent}();
            manager.take(key.currency1, user, got);
        } else {
            manager.sync(key.currency1);
            token.safeTransferFrom(user, address(manager), spent);
            manager.settle();
            manager.take(key.currency0, user, got);
        }
        return abi.encode(spent, got);
    }

    function _sendEth(address to, uint256 amount) internal {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert EthSendFailed();
    }

    receive() external payable {
        if (msg.sender != address(manager)) revert NotPoolManager();
    }
}
