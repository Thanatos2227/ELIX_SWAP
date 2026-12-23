// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title ElisTimelockController
 * @notice Minimal, role-separated timelock controller (Task 164CP / ADR-04).
 *
 * Security invariants:
 * - Strictly separates ADMIN, PROPOSER, EXECUTOR, and CANCELLER roles.
 * - Fails closed if `minDelay` is 0 or not explicitly approved at deployment (`DELAY_NOT_CONFIGURED`).
 *   This contract does NOT invent a delay duration — callers MUST supply an Owner-approved delay.
 * - Prevents duplicate scheduling, premature execution, replay after execution, and reentrancy.
 * - Emergency pause on `ElisCircuitBreaker` intentionally remains separate from normal timelocked
 *   governance parameter changes.
 * - Admin role should be assigned to the Governance Safe multisig (or renounced to self) — never a
 *   permanent single-person EOA.
 */
contract ElisTimelockController {
    uint256 public immutable minDelay;
    address public admin;
    address public pendingAdmin;

    mapping(address => bool) public isProposer;
    mapping(address => bool) public isExecutor;
    mapping(address => bool) public isCanceller;

    mapping(bytes32 => uint256) public timestamps;
    mapping(bytes32 => bool) public executed;

    uint256 private _status = 1;

    event OperationScheduled(
        bytes32 indexed id,
        address indexed target,
        uint256 value,
        bytes data,
        bytes32 salt,
        uint256 eta
    );
    event OperationExecuted(
        bytes32 indexed id,
        address indexed target,
        uint256 value,
        bytes data,
        bytes32 salt
    );
    event OperationCancelled(bytes32 indexed id);
    event RoleUpdated(bytes32 indexed role, address indexed account, bool granted);
    event AdminTransferInitiated(address indexed currentAdmin, address indexed pendingAdmin);
    event AdminTransferCancelled(address indexed currentAdmin, address indexed cancelledPendingAdmin);
    event AdminTransferred(address indexed previousAdmin, address indexed newAdmin);

    bytes32 public constant PROPOSER_ROLE = keccak256("PROPOSER_ROLE");
    bytes32 public constant EXECUTOR_ROLE = keccak256("EXECUTOR_ROLE");
    bytes32 public constant CANCELLER_ROLE = keccak256("CANCELLER_ROLE");

    modifier nonReentrant() {
        require(_status == 1, "ElisTimelock: REENTRANT");
        _status = 2;
        _;
        _status = 1;
    }

    modifier onlyAdmin() {
        require(msg.sender == admin, "ElisTimelock: ONLY_ADMIN");
        _;
    }

    constructor(
        uint256 _minDelay,
        address _admin,
        address _proposer,
        address _executor,
        address _canceller
    ) {
        require(_minDelay > 0, "ElisTimelock: DELAY_NOT_CONFIGURED");
        require(_admin != address(0), "ElisTimelock: ZERO_ADMIN");
        require(_proposer != address(0), "ElisTimelock: ZERO_PROPOSER");
        require(_executor != address(0), "ElisTimelock: ZERO_EXECUTOR");
        require(_canceller != address(0), "ElisTimelock: ZERO_CANCELLER");

        minDelay = _minDelay;
        admin = _admin;
        isProposer[_proposer] = true;
        isExecutor[_executor] = true;
        isCanceller[_canceller] = true;

        emit RoleUpdated(PROPOSER_ROLE, _proposer, true);
        emit RoleUpdated(EXECUTOR_ROLE, _executor, true);
        emit RoleUpdated(CANCELLER_ROLE, _canceller, true);
    }

    receive() external payable {}

    function hashOperation(
        address target,
        uint256 value,
        bytes calldata data,
        bytes32 salt
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(target, value, keccak256(data), salt));
    }

    function schedule(
        address target,
        uint256 value,
        bytes calldata data,
        bytes32 salt,
        uint256 delay
    ) external returns (bytes32 id) {
        require(isProposer[msg.sender], "ElisTimelock: ONLY_PROPOSER");
        require(target != address(0), "ElisTimelock: ZERO_TARGET");
        require(delay >= minDelay, "ElisTimelock: INSUFFICIENT_DELAY");

        id = hashOperation(target, value, data, salt);
        require(timestamps[id] == 0 && !executed[id], "ElisTimelock: ALREADY_SCHEDULED");

        uint256 eta = block.timestamp + delay;
        timestamps[id] = eta;
        emit OperationScheduled(id, target, value, data, salt, eta);
    }

    function cancel(bytes32 id) external {
        require(isCanceller[msg.sender], "ElisTimelock: ONLY_CANCELLER");
        require(timestamps[id] != 0 && !executed[id], "ElisTimelock: NOT_PENDING");
        delete timestamps[id];
        emit OperationCancelled(id);
    }

    function execute(
        address target,
        uint256 value,
        bytes calldata data,
        bytes32 salt
    ) external payable nonReentrant returns (bytes memory returnData) {
        require(isExecutor[msg.sender], "ElisTimelock: ONLY_EXECUTOR");
        bytes32 id = hashOperation(target, value, data, salt);
        uint256 eta = timestamps[id];
        require(eta != 0, "ElisTimelock: NOT_SCHEDULED");
        require(!executed[id], "ElisTimelock: ALREADY_EXECUTED");
        require(block.timestamp >= eta, "ElisTimelock: NOT_READY");

        executed[id] = true;
        delete timestamps[id];

        (bool success, bytes memory res) = target.call{value: value}(data);
        require(success, "ElisTimelock: EXECUTION_FAILED");

        emit OperationExecuted(id, target, value, data, salt);
        return res;
    }

    function setRole(bytes32 role, address account, bool granted) external onlyAdmin {
        require(account != address(0), "ElisTimelock: ZERO_ACCOUNT");
        if (role == PROPOSER_ROLE) {
            isProposer[account] = granted;
        } else if (role == EXECUTOR_ROLE) {
            isExecutor[account] = granted;
        } else if (role == CANCELLER_ROLE) {
            isCanceller[account] = granted;
        } else {
            revert("ElisTimelock: UNKNOWN_ROLE");
        }
        emit RoleUpdated(role, account, granted);
    }

    function transferAdmin(address newAdmin) external onlyAdmin {
        require(newAdmin != address(0), "ElisTimelock: ZERO_ADMIN");
        require(newAdmin != admin, "ElisTimelock: SAME_ADMIN");
        pendingAdmin = newAdmin;
        emit AdminTransferInitiated(admin, newAdmin);
    }

    function cancelAdminTransfer() external onlyAdmin {
        address cancelled = pendingAdmin;
        require(cancelled != address(0), "ElisTimelock: NO_PENDING_TRANSFER");
        pendingAdmin = address(0);
        emit AdminTransferCancelled(admin, cancelled);
    }

    function acceptAdmin() external {
        address pending = pendingAdmin;
        require(pending != address(0) && msg.sender == pending, "ElisTimelock: NOT_PENDING_ADMIN");
        address prev = admin;
        admin = pending;
        pendingAdmin = address(0);
        emit AdminTransferred(prev, pending);
    }
}
