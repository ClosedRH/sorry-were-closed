// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/*
    $CLOSED Door Notes: 가게 문에 붙이는 한 줄 메모

    - 누구나 CLOSED 를 태워서 메모(1~100바이트)를 붙인다 (먼저 이 컨트랙트에 approve).
    - 장 번호마다 가장 많이 태운 메모 하나가 문에 걸린다. 더 많이 태우면 갈아치운다.
    - 최소 소각량 minBurn. 내용은 체인에 그대로 남는다. 웹사이트는 텍스트로만 표시한다.
    - owner 없음, 검열 기능 없음. 무엇을 보여줄지는 웹사이트 쪽 판단이다.
*/

interface IBellHookNotes {
    function sessionNumber() external view returns (uint256);
}

interface ITokenNotes {
    function burnFrom(address account, uint256 value) external;
}

contract DoorNotes {
    struct Note {
        address author;
        uint256 burned;
        string text;
    }

    IBellHookNotes public immutable hook;
    ITokenNotes public immutable token;
    uint256 public immutable minBurn;

    mapping(uint256 => Note) public top; // 장 번호 -> 걸린 메모

    event Posted(uint256 indexed session, address indexed author, uint256 burned, string text, bool onTheDoor);

    error BadLength();
    error TooSmall();
    error OutBid();

    constructor(IBellHookNotes _hook, ITokenNotes _token, uint256 _minBurn) {
        hook = _hook;
        token = _token;
        minBurn = _minBurn;
    }

    function post(string calldata text, uint256 burn) external {
        uint256 n = bytes(text).length;
        if (n == 0 || n > 100) revert BadLength();
        if (burn < minBurn) revert TooSmall();
        uint256 s = hook.sessionNumber();
        if (burn <= top[s].burned) revert OutBid();
        token.burnFrom(msg.sender, burn);
        top[s] = Note(msg.sender, burn, text);
        emit Posted(s, msg.sender, burn, text, true);
    }

    /// @notice 지금 문에 걸린 메모
    function current() external view returns (address author, uint256 burned, string memory text) {
        Note storage t = top[hook.sessionNumber()];
        return (t.author, t.burned, t.text);
    }
}
