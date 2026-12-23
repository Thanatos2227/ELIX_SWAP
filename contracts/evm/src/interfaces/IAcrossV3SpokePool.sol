// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title IAcrossV3SpokePool
 * @notice Minimal authoritative Across V3 SpokePool interface matching
 *         `packages/contracts/src/protocols/across.ts` (`ACROSS_SPOKE_POOL_ABI`).
 *         No unverified selectors, events, or settlement claims are invented here.
 */
interface IAcrossV3SpokePool {
    function depositV3(
        address depositor,
        address recipient,
        address inputToken,
        address outputToken,
        uint256 inputAmount,
        uint256 outputAmount,
        uint256 destinationChainId,
        address exclusiveRelayer,
        uint32 quoteTimestamp,
        uint32 fillDeadline,
        uint32 exclusivityDeadline,
        bytes calldata message
    ) external payable;
}
