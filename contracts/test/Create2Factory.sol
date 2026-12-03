// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;
contract Create2Factory{function deploy(bytes32 s,bytes memory c) external returns(address a){assembly{a:=create2(0,add(c,0x20),mload(c),s)} require(a!=address(0),"create2");}}