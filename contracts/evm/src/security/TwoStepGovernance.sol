// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title TwoStepGovernance
 * @notice Reusable fail-closed two-step governance rotation primitive (Task 164CP / ADR-04).
 *         Prevents accidental lockout from typos, rejects zero/self transfers, and allows
 *         current governance to cancel a pending transfer before acceptance.
 */
abstract contract TwoStepGovernance {
    address private _governance;
    address private _pendingGovernance;

    event GovernanceTransferInitiated(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferCancelled(address indexed currentGovernance, address indexed cancelledPendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);

    modifier onlyGovernance() {
        require(msg.sender == _governance, "TwoStepGovernance: ONLY_GOVERNANCE");
        _;
    }

    constructor(address initialGovernance) {
        require(initialGovernance != address(0), "TwoStepGovernance: ZERO_GOVERNANCE");
        _governance = initialGovernance;
    }

    function governance() public view virtual returns (address) {
        return _governance;
    }

    function pendingGovernance() public view virtual returns (address) {
        return _pendingGovernance;
    }

    function transferGovernance(address newGovernance) public virtual onlyGovernance {
        require(newGovernance != address(0), "TwoStepGovernance: ZERO_NEW_GOVERNANCE");
        require(newGovernance != _governance, "TwoStepGovernance: SAME_GOVERNANCE");
        _pendingGovernance = newGovernance;
        emit GovernanceTransferInitiated(_governance, newGovernance);
    }

    function cancelGovernanceTransfer() public virtual onlyGovernance {
        address cancelled = _pendingGovernance;
        require(cancelled != address(0), "TwoStepGovernance: NO_PENDING_TRANSFER");
        _pendingGovernance = address(0);
        emit GovernanceTransferCancelled(_governance, cancelled);
    }

    function acceptGovernance() public virtual {
        address pending = _pendingGovernance;
        require(pending != address(0) && msg.sender == pending, "TwoStepGovernance: NOT_PENDING_GOVERNANCE");
        address prev = _governance;
        _governance = pending;
        _pendingGovernance = address(0);
        emit GovernanceTransferred(prev, pending);
    }
}
