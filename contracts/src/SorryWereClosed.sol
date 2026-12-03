// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title Sorry We're Closed ($CLOSED)
/// @notice 고정 발행 ERC-20. 추가 민트/블랙리스트/세금/owner 없음.
///         누구나 자기 토큰을 소각할 수 있다 (바이백 소각에 사용, 총발행량이 실제로 줄어든다).
///         "하루 1시간만 거래" 규칙은 토큰이 아니라 Uniswap v4 풀의 훅(RandomBellHook)에 있다.
contract SorryWereClosed is ERC20, ERC20Burnable {
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether; // 1B, 18 decimals

    constructor(address recipient) ERC20("Sorry We're Closed", "CLOSED") {
        _mint(recipient, TOTAL_SUPPLY);
    }
}
