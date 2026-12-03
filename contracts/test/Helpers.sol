// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {LiquidityAmounts} from "@uniswap/v4-periphery/src/libraries/LiquidityAmounts.sol";
import {WETH} from "solmate/src/tokens/WETH.sol";
contract Helpers {
    function sqrtAt(int24 t) external pure returns (uint160) { return TickMath.getSqrtPriceAtTick(t); }
    function liqFor1(int24 lo, int24 hi, uint256 amt) external pure returns (uint256) {
        return LiquidityAmounts.getLiquidityForAmount1(TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), amt);
    }
}
contract TestWETH is WETH {}
