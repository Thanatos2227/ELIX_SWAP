pragma solidity 0.8.24;

contract ElisCircuitBreaker {
    address public governance;
    address public pendingGovernance;
    address public emergencyGuardian;

    bool public isPaused;
    uint256 public lastPausedTimestamp;
    string public lastPauseReason;

    event EmergencyPaused(address indexed triggeredBy, string reason, uint256 timestamp);
    event Resumed(address indexed triggeredBy, uint256 timestamp);
    event EmergencyGuardianUpdated(address indexed previousGuardian, address indexed newGuardian);
    event GovernanceTransferInitiated(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferCancelled(address indexed currentGovernance, address indexed cancelledPendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);

    modifier onlyAuthorized() {
        require(msg.sender == governance || msg.sender == emergencyGuardian, "ElisCB: Unauthorized");
        _;
    }

    modifier onlyGovernance() {
        require(msg.sender == governance, "ElisCB: Only governance");
        _;
    }

    constructor(address _governance, address _emergencyGuardian) {
        require(_governance != address(0), "ElisCB: Zero governance address");
        require(_emergencyGuardian != address(0), "ElisCB: Zero guardian address");
        require(_governance != _emergencyGuardian, "ElisCB: Duplicate governance and guardian");
        governance = _governance;
        emergencyGuardian = _emergencyGuardian;
    }

    function emergencyPause(string calldata reason) external onlyAuthorized {
        require(!isPaused, "ElisCB: Already paused");
        isPaused = true;
        lastPausedTimestamp = block.timestamp;
        lastPauseReason = reason;
        emit EmergencyPaused(msg.sender, reason, block.timestamp);
    }

    function resume() external onlyGovernance {
        require(isPaused, "ElisCB: Not paused");
        isPaused = false;
        lastPauseReason = "";
        emit Resumed(msg.sender, block.timestamp);
    }

    function updateGuardian(address newGuardian) external onlyGovernance {
        require(newGuardian != address(0), "ElisCB: Zero guardian");
        require(newGuardian != governance, "ElisCB: Duplicate governance and guardian");
        require(newGuardian != pendingGovernance, "ElisCB: Duplicate pending governance and guardian");
        emit EmergencyGuardianUpdated(emergencyGuardian, newGuardian);
        emergencyGuardian = newGuardian;
    }

    // Task 164CP / ADR-04: Two-step governance rotation (closes SC-M-03)
    function transferGovernance(address newGovernance) external onlyGovernance {
        require(newGovernance != address(0), "ElisCB: Zero governance");
        require(newGovernance != governance, "ElisCB: Same governance");
        require(newGovernance != emergencyGuardian, "ElisCB: Duplicate governance and guardian");
        pendingGovernance = newGovernance;
        emit GovernanceTransferInitiated(governance, newGovernance);
    }

    function cancelGovernanceTransfer() external onlyGovernance {
        address cancelled = pendingGovernance;
        require(cancelled != address(0), "ElisCB: No pending transfer");
        pendingGovernance = address(0);
        emit GovernanceTransferCancelled(governance, cancelled);
    }

    function acceptGovernance() external {
        address pending = pendingGovernance;
        require(pending != address(0) && msg.sender == pending, "ElisCB: Not pending governance");
        require(pending != emergencyGuardian, "ElisCB: Duplicate governance and guardian");
        address prev = governance;
        governance = pending;
        pendingGovernance = address(0);
        emit GovernanceTransferred(prev, pending);
    }
}
