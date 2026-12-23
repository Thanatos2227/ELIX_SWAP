// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "../interfaces/IERC20.sol";

/**
 * @title ElisTokenPolicy
 * @notice Restrictive Wave 1 ERC-20 token compatibility library (Task 164CP / ADR-04).
 *
 * Security boundaries:
 * - Rejects zero addresses and addresses with no runtime bytecode (`code.length == 0`).
 * - Handles void-return (USDT-style) and boolean-return ERC-20 transfers safely.
 * - Uses reset-to-zero pattern before setting non-zero allowances (SC-L-01).
 * - Enforces exact recipient balance-delta parity on `safeTransferFromExact` and
 *   `safeTransferExact` to reject fee-on-transfer and transfer-time rebasing tokens.
 *
 * NOTE: Checking `balanceOf` delta does NOT guarantee a token is free of post-transfer
 * rebasing, blacklisting, upgradeability, or malicious hooks. Pair with explicit
 * governance allowlisting for production integrations.
 */
library ElisTokenPolicy {
    function requireContractToken(address token) internal view {
        require(token != address(0), "ElisTokenPolicy: ZERO_TOKEN");
        require(token.code.length > 0, "ElisTokenPolicy: TOKEN_NO_CODE");
    }

    function safeTransfer(address token, address to, uint256 value) internal {
        requireContractToken(token);
        require(to != address(0), "ElisTokenPolicy: ZERO_RECIPIENT");
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, value)
        );
        require(success && (data.length == 0 || abi.decode(data, (bool))), "ElisTokenPolicy: TRANSFER_FAILED");
    }

    function safeTransferExact(address token, address to, uint256 expectedAmount) internal {
        requireContractToken(token);
        require(to != address(0), "ElisTokenPolicy: ZERO_RECIPIENT");
        uint256 balBefore = IERC20(token).balanceOf(to);
        safeTransfer(token, to, expectedAmount);
        uint256 balAfter = IERC20(token).balanceOf(to);
        require(balAfter >= balBefore && (balAfter - balBefore) == expectedAmount, "ElisTokenPolicy: UNSUPPORTED_TOKEN_DELTA");
    }

    function safeTransferFrom(address token, address from, address to, uint256 value) internal {
        requireContractToken(token);
        require(from != address(0), "ElisTokenPolicy: ZERO_SENDER");
        require(to != address(0), "ElisTokenPolicy: ZERO_RECIPIENT");
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transferFrom.selector, from, to, value)
        );
        require(success && (data.length == 0 || abi.decode(data, (bool))), "ElisTokenPolicy: TRANSFER_FROM_FAILED");
    }

    function safeTransferFromExact(address token, address from, address to, uint256 expectedAmount) internal {
        requireContractToken(token);
        require(from != address(0), "ElisTokenPolicy: ZERO_SENDER");
        require(to != address(0), "ElisTokenPolicy: ZERO_RECIPIENT");
        uint256 balBefore = IERC20(token).balanceOf(to);
        safeTransferFrom(token, from, to, expectedAmount);
        uint256 balAfter = IERC20(token).balanceOf(to);
        require(balAfter >= balBefore && (balAfter - balBefore) == expectedAmount, "ElisTokenPolicy: UNSUPPORTED_TOKEN_DELTA");
    }

    /**
     * @notice USDT-safe reset-to-zero approval (closes SC-L-01).
     */
    function safeApprove(address token, address spender, uint256 value) internal {
        requireContractToken(token);
        require(spender != address(0), "ElisTokenPolicy: ZERO_SPENDER");
        if (value > 0) {
            uint256 currentAllowance = IERC20(token).allowance(address(this), spender);
            if (currentAllowance > 0) {
                (bool resetOk, bytes memory resetData) = token.call(
                    abi.encodeWithSelector(IERC20.approve.selector, spender, 0)
                );
                require(resetOk && (resetData.length == 0 || abi.decode(resetData, (bool))), "ElisTokenPolicy: APPROVE_RESET_FAILED");
            }
        }
        (bool success, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.approve.selector, spender, value)
        );
        require(success && (data.length == 0 || abi.decode(data, (bool))), "ElisTokenPolicy: APPROVE_FAILED");
    }
}
