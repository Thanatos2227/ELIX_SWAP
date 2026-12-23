pragma solidity 0.8.24;

import "./ElisV2Pool.sol";

interface IElisV2FactoryFeeController {
    function isV2FeeTierAllowed(uint24 feeTierBps) external view returns (bool);
}

contract ElisV2Factory {
    address public feeController;
    address public treasury;
    address public governance;
    address public pendingGovernance;

    mapping(address => mapping(address => mapping(uint24 => address))) public getPool;
    address[] public allPools;

    event PoolCreated(address indexed token0, address indexed token1, uint24 indexed feeBps, address pool, uint256);
    event FeeControllerUpdated(address indexed oldFeeController, address indexed newFeeController);
    event TreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);
    event GovernanceTransferInitiated(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferCancelled(address indexed currentGovernance, address indexed cancelledPendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);

    modifier onlyGovernance() {
        require(msg.sender == governance, "ElisV2Factory: FORBIDDEN");
        _;
    }

    constructor(address _governance, address _feeController, address _treasury) {
        require(_governance != address(0), "ElisV2Factory: Zero governance");
        require(_feeController != address(0), "ElisV2Factory: Zero feeController");
        governance = _governance;
        feeController = _feeController;
        treasury = _treasury;
    }

    function allPoolsLength() external view returns (uint256) {
        return allPools.length;
    }

    function createPool(address tokenA, address tokenB, uint24 feeBps) external returns (address pool) {
        require(tokenA != tokenB, "ElisV2Factory: IDENTICAL_ADDRESSES");
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        require(token0 != address(0), "ElisV2Factory: ZERO_ADDRESS");
        require(token0.code.length > 0 && token1.code.length > 0, "ElisV2Factory: TOKEN_NO_CODE");
        require(getPool[token0][token1][feeBps] == address(0), "ElisV2Factory: POOL_EXISTS");
        require(feeBps > 0 && feeBps <= 1000, "ElisV2Factory: INVALID_FEE_BPS");
        // Task 164CP / ADR-03: Enforce ElisFeeController as authoritative V2 fee-tier source
        require(
            IElisV2FactoryFeeController(feeController).isV2FeeTierAllowed(feeBps),
            "ElisV2Factory: FEE_TIER_NOT_ALLOWED"
        );

        bytes memory bytecode = type(ElisV2Pool).creationCode;
        bytes32 salt = keccak256(abi.encodePacked(token0, token1, feeBps));
        assembly {
            pool := create2(0, add(bytecode, 32), mload(bytecode), salt)
        }
        require(pool != address(0), "ElisV2Factory: DEPLOY_FAILED");
        ElisV2Pool(pool).initialize(token0, token1, feeBps);

        getPool[token0][token1][feeBps] = pool;
        getPool[token1][token0][feeBps] = pool;
        allPools.push(pool);
        emit PoolCreated(token0, token1, feeBps, pool, allPools.length);
    }

    function setFeeController(address _feeController) external onlyGovernance {
        require(_feeController != address(0) && _feeController.code.length > 0, "ElisV2Factory: INVALID_FEE_CONTROLLER");
        emit FeeControllerUpdated(feeController, _feeController);
        feeController = _feeController;
    }

    function setTreasury(address _treasury) external onlyGovernance {
        emit TreasuryUpdated(treasury, _treasury);
        treasury = _treasury;
    }

    // Task 164CP / ADR-04: Two-step governance rotation (closes AMM-M-07)
    function transferGovernance(address newGovernance) external onlyGovernance {
        require(newGovernance != address(0), "ElisV2Factory: ZERO_GOVERNANCE");
        require(newGovernance != governance, "ElisV2Factory: SAME_GOVERNANCE");
        pendingGovernance = newGovernance;
        emit GovernanceTransferInitiated(governance, newGovernance);
    }

    function cancelGovernanceTransfer() external onlyGovernance {
        address cancelled = pendingGovernance;
        require(cancelled != address(0), "ElisV2Factory: NO_PENDING_TRANSFER");
        pendingGovernance = address(0);
        emit GovernanceTransferCancelled(governance, cancelled);
    }

    function acceptGovernance() external {
        address pending = pendingGovernance;
        require(pending != address(0) && msg.sender == pending, "ElisV2Factory: NOT_PENDING_GOVERNANCE");
        address prev = governance;
        governance = pending;
        pendingGovernance = address(0);
        emit GovernanceTransferred(prev, pending);
    }
}
