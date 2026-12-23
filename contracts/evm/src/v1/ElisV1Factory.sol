pragma solidity 0.8.24;

import "./ElisV1Pair.sol";

contract ElisV1Factory {
    address public feeTo;
    address public feeToSetter;
    address public pendingFeeToSetter;

    mapping(address => mapping(address => address)) public getPair;
    address[] public allPairs;

    event PairCreated(address indexed token0, address indexed token1, address pair, uint256);
    event FeeToUpdated(address indexed previousFeeTo, address indexed newFeeTo);
    event FeeToSetterTransferInitiated(address indexed currentFeeToSetter, address indexed pendingFeeToSetter);
    event FeeToSetterTransferCancelled(address indexed currentFeeToSetter, address indexed cancelledPending);
    event FeeToSetterTransferred(address indexed previousFeeToSetter, address indexed newFeeToSetter);

    constructor(address _feeToSetter, address _initialFeeTo) {
        require(_feeToSetter != address(0), "ElisV1Factory: Zero feeToSetter");
        feeToSetter = _feeToSetter;
        feeTo = _initialFeeTo;
    }

    function allPairsLength() external view returns (uint256) {
        return allPairs.length;
    }

    function createPair(address tokenA, address tokenB) external returns (address pair) {
        require(tokenA != tokenB, "ElisV1Factory: IDENTICAL_ADDRESSES");
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        require(token0 != address(0), "ElisV1Factory: ZERO_ADDRESS");
        require(token0.code.length > 0 && token1.code.length > 0, "ElisV1Factory: TOKEN_NO_CODE");
        require(getPair[token0][token1] == address(0), "ElisV1Factory: PAIR_EXISTS");

        bytes memory bytecode = type(ElisV1Pair).creationCode;
        bytes32 salt = keccak256(abi.encodePacked(token0, token1));
        assembly {
            pair := create2(0, add(bytecode, 32), mload(bytecode), salt)
        }
        require(pair != address(0), "ElisV1Factory: DEPLOY_FAILED");
        ElisV1Pair(pair).initialize(token0, token1);

        getPair[token0][token1] = pair;
        getPair[token1][token0] = pair;
        allPairs.push(pair);
        emit PairCreated(token0, token1, pair, allPairs.length);
    }

    function setFeeTo(address _feeTo) external {
        require(msg.sender == feeToSetter, "ElisV1Factory: FORBIDDEN");
        emit FeeToUpdated(feeTo, _feeTo);
        feeTo = _feeTo;
    }

    // Task 164CP / ADR-04: Two-step feeToSetter rotation (closes AMM-L-05)
    function setFeeToSetter(address _feeToSetter) external {
        require(msg.sender == feeToSetter, "ElisV1Factory: FORBIDDEN");
        require(_feeToSetter != address(0), "ElisV1Factory: ZERO_ADDRESS");
        require(_feeToSetter != feeToSetter, "ElisV1Factory: SAME_ADDRESS");
        pendingFeeToSetter = _feeToSetter;
        emit FeeToSetterTransferInitiated(feeToSetter, _feeToSetter);
    }

    function cancelFeeToSetterTransfer() external {
        require(msg.sender == feeToSetter, "ElisV1Factory: FORBIDDEN");
        address cancelled = pendingFeeToSetter;
        require(cancelled != address(0), "ElisV1Factory: NO_PENDING_TRANSFER");
        pendingFeeToSetter = address(0);
        emit FeeToSetterTransferCancelled(feeToSetter, cancelled);
    }

    function acceptFeeToSetter() external {
        address pending = pendingFeeToSetter;
        require(pending != address(0) && msg.sender == pending, "ElisV1Factory: NOT_PENDING");
        address prev = feeToSetter;
        feeToSetter = pending;
        pendingFeeToSetter = address(0);
        emit FeeToSetterTransferred(prev, pending);
    }
}
