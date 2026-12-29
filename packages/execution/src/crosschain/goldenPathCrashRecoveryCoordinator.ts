import { validateEvmAddress } from '@elis/contracts';
import { CrossChainStateRepository } from '../persistence/repository';
import { verifyDestinationSettlement } from './authoritativeDestinationVerifier';
import { verifyAuthoritativeSourceSwapOutput } from './sourceSwapOutputExtractor';

const EXACT_POSITIVE_INT_REGEX = /^[1-9][0-9]*$/;

export type GoldenPathPhase = 'INITIAL_IDLE' | 'PHASE_1_SOURCE_SWAP_MINED' | 'PHASE_2_OUTPUT_EXTRACTED' | 'PHASE_3_QUOTE_REFRESHED' | 'PHASE_4_APPROVAL_MINED' | 'PHASE_5_DEPOSIT_MINED' | 'PHASE_6_RELAY_WAITING' | 'PHASE_7_DESTINATION_VERIFIED' | 'PHASE_8_SETTLEMENT_COMPLETED';
export type GoldenPathTxState = 'NOT_SUBMITTED' | 'SUBMITTED' | 'CONFIRMED' | 'REVERTED' | 'UNKNOWN';
export interface GoldenPathExecutionMetrics {
    totalExecutionDurationMs: number;
    sourceGasUsed?: string;
    destinationGasUsed?: string;
    bridgeFee?: string;
    sourceInputAmount?: string;
    actualSourceOutput?: string;
    bridgeExpectedOutput?: string;
    actualDestinationOutput?: string;
    startedAt: number;
    completedAt: number;
}
export interface GoldenPathExecutionResult {
    planId: string;
    status: 'DESTINATION_SETTLED' | 'IN_PROGRESS' | 'FAILED' | 'BLOCKED' | 'STATUS_UNKNOWN';
    phase: GoldenPathPhase;
    sourceTxHash?: string;
    sourceBlockNumber?: number;
    sourceTxStatus?: GoldenPathTxState;
    actualMinedOutputRaw?: string;
    refreshedBridgeQuote?: any;
    approvalTxHash?: string;
    bridgeTxHash?: string;
    bridgeBlockNumber?: number;
    destinationTxHash?: string;
    destinationBlockNumber?: number;
    destinationTxStatus?: GoldenPathTxState;
    actualDestinationOutputRaw?: string;
    settled: boolean;
    settlementVerified?: boolean;
    errorReason?: string;
    actionsPerformed: {
        sourceSwapBroadcasted: boolean;
        outputExtracted: boolean;
        bridgeQuoteRefreshed: boolean;
        approvalBroadcasted: boolean;
        bridgeDepositBroadcasted: boolean;
        destinationReceiptVerified: boolean;
        settlementRecorded: boolean;
    };
    metrics?: GoldenPathExecutionMetrics;
}
export interface GoldenPathAdapter {
    executeSourceSwap?: () => Promise<{
        hash: string;
        receipt: any;
    }>;
    fetchSourceReceipt?: (sourceTxHash: string) => Promise<any>;
    fetchFreshBridgeQuote?: (minedAmountRaw: string) => Promise<any>;
    executeApproval?: (spender: string, amount: bigint) => Promise<{
        hash: string;
        receipt: any;
    }>;
    checkAllowance?: (spender: string) => Promise<bigint>;
    executeBridgeDeposit?: (calldata: string) => Promise<{
        hash: string;
        receipt: any;
    }>;
    pollAcrossRelay?: (depositTxHash: string) => Promise<{
        fillTxHash: string | null;
        status: string;
    }>;
    fetchDestinationReceipt?: (fillTxHash: string) => Promise<any>;
    fetchDestinationBlockNumber?: () => Promise<number>;
    getRecipientDestinationBalanceDelta?: () => Promise<string>;
}
export interface GoldenPathCoordinatorOptions {
    repository: CrossChainStateRepository;
    adapter: GoldenPathAdapter;
    stopAfterPhase?: GoldenPathPhase;
}
export class GoldenPathCrashRecoveryCoordinator {
    private repository: CrossChainStateRepository;
    private adapter: GoldenPathAdapter;
    constructor(options: {
        repository: CrossChainStateRepository;
        adapter: GoldenPathAdapter;
    }) {
        this.repository = options.repository;
        this.adapter = options.adapter;
    }
    public async executeOrResume(planId: string, options?: {
        stopAfterPhase?: GoldenPathPhase;
        recipientAddress?: string;
        currentBlockNumber?: number;
    }): Promise<GoldenPathExecutionResult> {
        const startTime = Date.now();
        const actionsPerformed = {
            sourceSwapBroadcasted: false,
            outputExtracted: false,
            bridgeQuoteRefreshed: false,
            approvalBroadcasted: false,
            bridgeDepositBroadcasted: false,
            destinationReceiptVerified: false,
            settlementRecorded: false
        };
        const existingSettlement = await this.repository.getSettlement(planId);
        let plan = await this.repository.getExecutionPlan(planId);
        const existingIntent = await this.repository.getIntent(planId);
        let steps = plan ? await this.repository.getPlanSteps(planId) : [];
        let swapStep = steps.find((s) => s.id === 'step-1-source-swap' || s.type === 'SOURCE_SWAP');
        let outputStep = steps.find((s) => s.id === 'step-2-output-extract');
        let quoteStep = steps.find((s) => s.id === 'step-3-quote-refresh');
        let approvalStep = steps.find((s) => s.id === 'step-4-token-approval' || s.type === 'APPROVAL' || s.type === 'SOURCE_APPROVAL');
        let depositStep = steps.find((s) => s.id === 'step-5-bridge-deposit' || s.type === 'BRIDGE_DEPOSIT');
        let relayStep = steps.find((s) => s.id === 'step-6-relay-tracking');
        let destStep = steps.find((s) => s.id === 'step-7-dest-verify' || s.type === 'DESTINATION_VERIFY');

        if (existingSettlement) {
            if (existingSettlement.verified &&
                typeof existingSettlement.destinationTxHash === 'string' &&
                existingSettlement.destinationTxHash.trim().length > 0 &&
                EXACT_POSITIVE_INT_REGEX.test(existingSettlement.actualAmountRaw || '')) {
                return {
                    planId,
                    status: 'DESTINATION_SETTLED',
                    phase: 'PHASE_8_SETTLEMENT_COMPLETED',
                    sourceTxHash: swapStep?.txHash,
                    sourceBlockNumber: swapStep?.blockNumber,
                    sourceTxStatus: swapStep?.txHash ? 'CONFIRMED' : 'UNKNOWN',
                    bridgeTxHash: depositStep?.txHash,
                    bridgeBlockNumber: depositStep?.blockNumber,
                    destinationTxHash: existingSettlement.destinationTxHash,
                    destinationBlockNumber: destStep?.blockNumber,
                    destinationTxStatus: 'CONFIRMED',
                    actualDestinationOutputRaw: existingSettlement.actualAmountRaw,
                    settled: true,
                    settlementVerified: true,
                    actionsPerformed,
                    metrics: {
                        totalExecutionDurationMs: 0,
                        actualDestinationOutput: existingSettlement.actualAmountRaw,
                        startedAt: startTime,
                        completedAt: Date.now()
                    }
                };
            }
            return {
                planId,
                status: 'STATUS_UNKNOWN',
                phase: 'PHASE_7_DESTINATION_VERIFIED',
                sourceTxHash: swapStep?.txHash,
                bridgeTxHash: depositStep?.txHash,
                destinationTxHash: existingSettlement.destinationTxHash,
                destinationTxStatus: 'UNKNOWN',
                settled: false,
                settlementVerified: false,
                errorReason: 'Existing settlement record is unverified or lacks authoritative actual output.',
                actionsPerformed
            };
        }
        if (!plan) {
            throw new Error(`[RecoveryCoordinator] Execution plan ${planId} not found in repository.`);
        }

        const recipientRaw = options?.recipientAddress || existingIntent?.userAddress || (plan as any).recipient || '';
        const recipientAddress = validateEvmAddress(recipientRaw, 'GoldenPath recipient address');
        const sourceTokenOutAddress = swapStep?.outputTokenAddress || quoteStep?.requiredTokenAddress || existingIntent?.sourceTokenAddress || '';
        const sourceMinOutRaw = swapStep?.minimumAmountOutRaw || '0';

        let currentPhase: GoldenPathPhase = 'INITIAL_IDLE';
        let sourceTxHash = swapStep?.txHash;
        let sourceBlockNumber = swapStep?.blockNumber;
        let sourceReceipt: any = null;
        let sourceTxStatus: GoldenPathTxState = 'NOT_SUBMITTED';

        if (swapStep && swapStep.status === 'FAILED') {
            return {
                planId,
                status: 'FAILED',
                phase: 'INITIAL_IDLE',
                sourceTxHash,
                sourceTxStatus: 'REVERTED',
                settled: false,
                settlementVerified: false,
                errorReason: swapStep.error || 'Source swap previously failed.',
                actionsPerformed
            };
        }
        if (swapStep && swapStep.status === 'SUCCESS' && swapStep.txHash) {
            sourceTxHash = swapStep.txHash;
            sourceBlockNumber = swapStep.blockNumber;
            sourceTxStatus = 'CONFIRMED';
            currentPhase = 'PHASE_1_SOURCE_SWAP_MINED';
        }
        else {
            if (!this.adapter.executeSourceSwap) {
                throw new Error('Adapter missing executeSourceSwap capability');
            }
            const swapRes = await this.adapter.executeSourceSwap();
            sourceTxHash = swapRes.hash;
            sourceReceipt = swapRes.receipt;
            if (!sourceTxHash) {
                return {
                    planId,
                    status: 'STATUS_UNKNOWN',
                    phase: currentPhase,
                    sourceTxStatus: 'UNKNOWN',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Source swap submission returned without transaction hash.',
                    actionsPerformed
                };
            }
            if (!sourceReceipt) {
                if (swapStep) {
                    await this.repository.updatePlanStep(planId, swapStep.id, {
                        status: 'SUBMITTED',
                        txHash: sourceTxHash
                    });
                }
                return {
                    planId,
                    status: 'IN_PROGRESS',
                    phase: 'INITIAL_IDLE',
                    sourceTxHash,
                    sourceTxStatus: 'SUBMITTED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Source swap transaction submitted; receipt pending.',
                    actionsPerformed
                };
            }
            if (sourceReceipt.status !== 1 && sourceReceipt.status !== '0x1') {
                if (swapStep) {
                    await this.repository.updatePlanStep(planId, swapStep.id, {
                        status: 'FAILED',
                        txHash: sourceTxHash,
                        error: 'Source swap reverted on-chain.'
                    });
                }
                await this.repository.updateExecutionPlan(planId, {
                    overallStatus: 'FAILED',
                    updatedAt: Date.now()
                });
                return {
                    planId,
                    status: 'FAILED',
                    phase: 'INITIAL_IDLE',
                    sourceTxHash,
                    sourceBlockNumber: sourceReceipt.blockNumber,
                    sourceTxStatus: 'REVERTED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Source swap transaction reverted on-chain.',
                    actionsPerformed
                };
            }
            sourceBlockNumber = sourceReceipt.blockNumber;
            sourceTxStatus = 'CONFIRMED';
            actionsPerformed.sourceSwapBroadcasted = true;
            if (swapStep) {
                await this.repository.updatePlanStep(planId, swapStep.id, {
                    status: 'SUCCESS',
                    txHash: sourceTxHash,
                    blockNumber: sourceBlockNumber
                });
            }
            currentPhase = 'PHASE_1_SOURCE_SWAP_MINED';
        }
        if (options?.stopAfterPhase === 'PHASE_1_SOURCE_SWAP_MINED') {
            return {
                planId,
                status: 'IN_PROGRESS',
                phase: 'PHASE_1_SOURCE_SWAP_MINED',
                sourceTxHash,
                sourceBlockNumber,
                sourceTxStatus,
                settled: false,
                settlementVerified: false,
                actionsPerformed
            };
        }

        let actualMinedOutputRaw: string | undefined = undefined;
        if (outputStep &&
            outputStep.status === 'SUCCESS' &&
            typeof outputStep.requiredAmountRaw === 'string' &&
            EXACT_POSITIVE_INT_REGEX.test(outputStep.requiredAmountRaw)) {
            actualMinedOutputRaw = outputStep.requiredAmountRaw;
            currentPhase = 'PHASE_2_OUTPUT_EXTRACTED';
        }
        else {
            if (!sourceReceipt && sourceTxHash && typeof this.adapter.fetchSourceReceipt === 'function') {
                sourceReceipt = await this.adapter.fetchSourceReceipt(sourceTxHash);
            }
            if (!sourceReceipt) {
                return {
                    planId,
                    status: 'STATUS_UNKNOWN',
                    phase: currentPhase,
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus: sourceTxHash ? 'SUBMITTED' : 'UNKNOWN',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Source swap receipt unavailable for authoritative output verification.',
                    actionsPerformed
                };
            }
            if (sourceReceipt.status !== 1 && sourceReceipt.status !== '0x1') {
                return {
                    planId,
                    status: 'FAILED',
                    phase: currentPhase,
                    sourceTxHash,
                    sourceBlockNumber: sourceReceipt.blockNumber,
                    sourceTxStatus: 'REVERTED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Recovered source swap receipt reverted on-chain.',
                    actionsPerformed
                };
            }
            if (!sourceTokenOutAddress) {
                return {
                    planId,
                    status: 'STATUS_UNKNOWN',
                    phase: currentPhase,
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus: 'CONFIRMED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Missing source output token address; cannot verify mined output.',
                    actionsPerformed
                };
            }
            let extracted;
            try {
                extracted = verifyAuthoritativeSourceSwapOutput({
                    receipt: sourceReceipt,
                    expectedTxHash: sourceTxHash,
                    expectedTokenOutAddress: sourceTokenOutAddress,
                    recipientAddress,
                    minimumAmountOutRaw: sourceMinOutRaw,
                    sourceChainId: plan.sourceChainId
                });
            }
            catch (err: any) {
                return {
                    planId,
                    status: err?.name === 'StatusConflictError' ? 'BLOCKED' : 'STATUS_UNKNOWN',
                    phase: currentPhase,
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus: 'CONFIRMED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: err?.message || 'Source swap output extraction failed.',
                    actionsPerformed
                };
            }
            actualMinedOutputRaw = extracted.actualAmountRaw;
            actionsPerformed.outputExtracted = true;
            if (outputStep) {
                await this.repository.updatePlanStep(planId, outputStep.id, {
                    status: 'SUCCESS',
                    requiredAmountRaw: actualMinedOutputRaw
                });
            }
            currentPhase = 'PHASE_2_OUTPUT_EXTRACTED';
        }
        if (options?.stopAfterPhase === 'PHASE_2_OUTPUT_EXTRACTED') {
            return {
                planId,
                status: 'IN_PROGRESS',
                phase: 'PHASE_2_OUTPUT_EXTRACTED',
                sourceTxHash,
                sourceBlockNumber,
                sourceTxStatus,
                actualMinedOutputRaw,
                settled: false,
                settlementVerified: false,
                actionsPerformed
            };
        }

        let refreshedBridgeQuote: any = null;
        if (quoteStep && quoteStep.status === 'SUCCESS' && quoteStep.calldata) {
            refreshedBridgeQuote = {
                calldata: quoteStep.calldata,
                expectedOutput: quoteStep.expectedAmountOutRaw,
                sourceAmountRaw: quoteStep.requiredAmountRaw || actualMinedOutputRaw
            };
            currentPhase = 'PHASE_3_QUOTE_REFRESHED';
        }
        else {
            if (!this.adapter.fetchFreshBridgeQuote) {
                throw new Error('Adapter missing fetchFreshBridgeQuote capability');
            }
            refreshedBridgeQuote = await this.adapter.fetchFreshBridgeQuote(actualMinedOutputRaw);
            if (!refreshedBridgeQuote || !refreshedBridgeQuote.calldata) {
                return {
                    planId,
                    status: 'BLOCKED',
                    phase: currentPhase,
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Refreshed bridge quote missing executable calldata.',
                    actionsPerformed
                };
            }
            actionsPerformed.bridgeQuoteRefreshed = true;
            if (quoteStep) {
                await this.repository.updatePlanStep(planId, quoteStep.id, {
                    status: 'SUCCESS',
                    calldata: refreshedBridgeQuote.calldata,
                    requiredAmountRaw: actualMinedOutputRaw
                });
            }
            currentPhase = 'PHASE_3_QUOTE_REFRESHED';
        }
        if (options?.stopAfterPhase === 'PHASE_3_QUOTE_REFRESHED') {
            return {
                planId,
                status: 'IN_PROGRESS',
                phase: 'PHASE_3_QUOTE_REFRESHED',
                sourceTxHash,
                sourceBlockNumber,
                sourceTxStatus,
                actualMinedOutputRaw,
                refreshedBridgeQuote,
                settled: false,
                settlementVerified: false,
                actionsPerformed
            };
        }

        const approvalSpender = approvalStep?.approvalTarget || depositStep?.approvalTarget || depositStep?.targetAddress || plan.approvalTarget;
        let approvalTxHash = approvalStep?.txHash;
        if (approvalStep && approvalStep.status === 'SUCCESS') {
            approvalTxHash = approvalStep.txHash;
            currentPhase = 'PHASE_4_APPROVAL_MINED';
        }
        else {
            if (!approvalSpender) {
                throw new Error('Missing approval spender address in ExecutionPlan.');
            }
            const neededBig = BigInt(actualMinedOutputRaw);
            let currentAllowance = 0n;
            if (this.adapter.checkAllowance) {
                currentAllowance = await this.adapter.checkAllowance(approvalSpender);
            }
            if (currentAllowance < neededBig) {
                if (!this.adapter.executeApproval) {
                    throw new Error('Adapter missing executeApproval capability');
                }
                const appRes = await this.adapter.executeApproval(approvalSpender, neededBig);
                approvalTxHash = appRes.hash;
                actionsPerformed.approvalBroadcasted = true;
            }
            if (approvalStep) {
                await this.repository.updatePlanStep(planId, approvalStep.id, {
                    status: 'SUCCESS',
                    txHash: approvalTxHash
                });
            }
            currentPhase = 'PHASE_4_APPROVAL_MINED';
        }
        if (options?.stopAfterPhase === 'PHASE_4_APPROVAL_MINED') {
            return {
                planId,
                status: 'IN_PROGRESS',
                phase: 'PHASE_4_APPROVAL_MINED',
                sourceTxHash,
                sourceBlockNumber,
                sourceTxStatus,
                actualMinedOutputRaw,
                refreshedBridgeQuote,
                approvalTxHash,
                settled: false,
                settlementVerified: false,
                actionsPerformed
            };
        }

        let bridgeTxHash = depositStep?.txHash;
        let bridgeBlockNumber = depositStep?.blockNumber;
        if (depositStep && depositStep.status === 'SUCCESS' && depositStep.txHash) {
            bridgeTxHash = depositStep.txHash;
            bridgeBlockNumber = depositStep.blockNumber;
            currentPhase = 'PHASE_5_DEPOSIT_MINED';
        }
        else {
            if (!this.adapter.executeBridgeDeposit) {
                throw new Error('Adapter missing executeBridgeDeposit capability');
            }
            const depRes = await this.adapter.executeBridgeDeposit(refreshedBridgeQuote.calldata);
            bridgeTxHash = depRes.hash;
            if (depRes.receipt && depRes.receipt.status !== 1 && depRes.receipt.status !== '0x1') {
                if (depositStep) {
                    await this.repository.updatePlanStep(planId, depositStep.id, {
                        status: 'FAILED',
                        txHash: bridgeTxHash,
                        error: 'Bridge deposit reverted on-chain.'
                    });
                }
                return {
                    planId,
                    status: 'FAILED',
                    phase: 'PHASE_4_APPROVAL_MINED',
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    refreshedBridgeQuote,
                    approvalTxHash,
                    bridgeTxHash,
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Bridge deposit transaction reverted on-chain.',
                    actionsPerformed
                };
            }
            bridgeBlockNumber = depRes.receipt?.blockNumber;
            actionsPerformed.bridgeDepositBroadcasted = true;
            if (depositStep) {
                await this.repository.updatePlanStep(planId, depositStep.id, {
                    status: 'SUCCESS',
                    txHash: bridgeTxHash,
                    blockNumber: bridgeBlockNumber
                });
            }
            currentPhase = 'PHASE_5_DEPOSIT_MINED';
        }
        if (options?.stopAfterPhase === 'PHASE_5_DEPOSIT_MINED') {
            return {
                planId,
                status: 'IN_PROGRESS',
                phase: 'PHASE_5_DEPOSIT_MINED',
                sourceTxHash,
                sourceBlockNumber,
                sourceTxStatus,
                actualMinedOutputRaw,
                refreshedBridgeQuote,
                approvalTxHash,
                bridgeTxHash,
                bridgeBlockNumber,
                settled: false,
                settlementVerified: false,
                actionsPerformed
            };
        }

        let fillTxHash = relayStep?.txHash;
        if (relayStep && relayStep.status === 'SUCCESS' && relayStep.txHash) {
            fillTxHash = relayStep.txHash;
            currentPhase = 'PHASE_6_RELAY_WAITING';
        }
        else {
            if (!this.adapter.pollAcrossRelay) {
                throw new Error('Adapter missing pollAcrossRelay capability');
            }
            const relayRes = await this.adapter.pollAcrossRelay(bridgeTxHash!);
            fillTxHash = relayRes.fillTxHash || undefined;
            if (relayRes.status === 'failed' || relayRes.status === 'reverted' || relayRes.status === 'refunded') {
                return {
                    planId,
                    status: 'FAILED',
                    phase: 'PHASE_5_DEPOSIT_MINED',
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    bridgeTxHash,
                    bridgeBlockNumber,
                    settled: false,
                    settlementVerified: false,
                    errorReason: `Bridge relay reported terminal non-settled status: ${relayRes.status}`,
                    actionsPerformed
                };
            }
            if (!fillTxHash) {
                return {
                    planId,
                    status: 'IN_PROGRESS',
                    phase: 'PHASE_6_RELAY_WAITING',
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    bridgeTxHash,
                    bridgeBlockNumber,
                    destinationTxStatus: 'NOT_SUBMITTED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Bridge relay still in flight; destination transaction hash unavailable.',
                    actionsPerformed
                };
            }
            if (relayStep) {
                await this.repository.updatePlanStep(planId, relayStep.id, {
                    status: 'SUCCESS',
                    txHash: fillTxHash
                });
            }
            currentPhase = 'PHASE_6_RELAY_WAITING';
        }
        if (options?.stopAfterPhase === 'PHASE_6_RELAY_WAITING') {
            return {
                planId,
                status: 'IN_PROGRESS',
                phase: 'PHASE_6_RELAY_WAITING',
                sourceTxHash,
                sourceBlockNumber,
                sourceTxStatus,
                actualMinedOutputRaw,
                refreshedBridgeQuote,
                approvalTxHash,
                bridgeTxHash,
                bridgeBlockNumber,
                destinationTxHash: fillTxHash,
                destinationTxStatus: 'SUBMITTED',
                settled: false,
                settlementVerified: false,
                actionsPerformed
            };
        }

        let destinationBlockNumber = destStep?.blockNumber;
        let actualDestinationOutputRaw: string | undefined = undefined;
        let destReceipt: any = null;
        if (destStep &&
            destStep.status === 'SUCCESS' &&
            destStep.txHash &&
            typeof destStep.requiredAmountRaw === 'string' &&
            EXACT_POSITIVE_INT_REGEX.test(destStep.requiredAmountRaw)) {
            destinationBlockNumber = destStep.blockNumber;
            actualDestinationOutputRaw = destStep.requiredAmountRaw;
            currentPhase = 'PHASE_7_DESTINATION_VERIFIED';
        }
        else {
            if (!this.adapter.fetchDestinationReceipt) {
                throw new Error('Adapter missing fetchDestinationReceipt capability');
            }
            if (!fillTxHash) {
                return {
                    planId,
                    status: 'STATUS_UNKNOWN',
                    phase: currentPhase,
                    sourceTxHash,
                    sourceTxStatus,
                    bridgeTxHash,
                    destinationTxStatus: 'NOT_SUBMITTED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Missing destination transaction hash for receipt verification.',
                    actionsPerformed
                };
            }
            destReceipt = await this.adapter.fetchDestinationReceipt(fillTxHash);
            if (!destReceipt) {
                return {
                    planId,
                    status: 'STATUS_UNKNOWN',
                    phase: 'PHASE_6_RELAY_WAITING',
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    refreshedBridgeQuote,
                    approvalTxHash,
                    bridgeTxHash,
                    bridgeBlockNumber,
                    destinationTxHash: fillTxHash,
                    destinationTxStatus: 'SUBMITTED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Destination transaction receipt pending or unavailable.',
                    actionsPerformed
                };
            }
            if (destReceipt.status === 0 || destReceipt.status === '0x0') {
                if (destStep) {
                    await this.repository.updatePlanStep(planId, destStep.id, {
                        status: 'FAILED',
                        txHash: fillTxHash,
                        blockNumber: destReceipt.blockNumber,
                        error: 'Destination transaction reverted on-chain.'
                    });
                }
                return {
                    planId,
                    status: 'FAILED',
                    phase: 'PHASE_7_DESTINATION_VERIFIED',
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    bridgeTxHash,
                    destinationTxHash: fillTxHash,
                    destinationBlockNumber: destReceipt.blockNumber,
                    destinationTxStatus: 'REVERTED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: 'Destination transaction reverted on-chain.',
                    actionsPerformed
                };
            }

            const expectedBridgeMinOut =
                refreshedBridgeQuote?.minDestinationAmountRaw ||
                refreshedBridgeQuote?.minOutputRaw ||
                plan.minimumAmountOutRaw ||
                '0';
            let currentBlockNumber: number | undefined = options?.currentBlockNumber;
            if (currentBlockNumber === undefined && typeof this.adapter.fetchDestinationBlockNumber === 'function') {
                try {
                    const bn: unknown = await this.adapter.fetchDestinationBlockNumber();
                    const parsed = typeof bn === 'number' ? bn : (typeof bn === 'string' && bn.trim() !== '' ? Number(bn) : NaN);
                    if (Number.isSafeInteger(parsed) && parsed >= 0) {
                        currentBlockNumber = parsed;
                    }
                }
                catch {
                    currentBlockNumber = undefined;
                }
            }
            const destVerification = verifyDestinationSettlement({
                destinationChainId: plan.destinationChainId,
                destinationTxHash: fillTxHash,
                expectedRecipient: recipientAddress,
                expectedToken: plan.tokenOut?.address || existingIntent?.destinationTokenAddress || '',
                expectedMinAmountRaw: expectedBridgeMinOut,
                receipt: destReceipt,
                currentBlockNumber,
                planId
            });

            if (destVerification.settlementStatus === 'STATUS_CONFLICT' || destVerification.settlementStatus === 'REORG_DETECTED') {
                return {
                    planId,
                    status: 'BLOCKED',
                    phase: 'PHASE_7_DESTINATION_VERIFIED',
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    bridgeTxHash,
                    destinationTxHash: fillTxHash,
                    destinationBlockNumber: destReceipt.blockNumber,
                    destinationTxStatus: 'CONFIRMED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: destVerification.conflictReason || 'Destination settlement conflict or reorg detected.',
                    actionsPerformed
                };
            }
            if (destVerification.settlementStatus === 'DESTINATION_FAILED') {
                return {
                    planId,
                    status: 'FAILED',
                    phase: 'PHASE_7_DESTINATION_VERIFIED',
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    bridgeTxHash,
                    destinationTxHash: fillTxHash,
                    destinationBlockNumber: destReceipt.blockNumber,
                    destinationTxStatus: 'REVERTED',
                    settled: false,
                    settlementVerified: false,
                    errorReason: destVerification.revertReason || 'Destination settlement verification failed.',
                    actionsPerformed
                };
            }
            if (destVerification.settlementStatus !== 'DESTINATION_SETTLED' ||
                !destVerification.actualDeliveredAmountRaw ||
                !EXACT_POSITIVE_INT_REGEX.test(destVerification.actualDeliveredAmountRaw)) {
                return {
                    planId,
                    status: 'STATUS_UNKNOWN',
                    phase: 'PHASE_7_DESTINATION_VERIFIED',
                    sourceTxHash,
                    sourceBlockNumber,
                    sourceTxStatus,
                    actualMinedOutputRaw,
                    refreshedBridgeQuote,
                    approvalTxHash,
                    bridgeTxHash,
                    bridgeBlockNumber,
                    destinationTxHash: fillTxHash,
                    destinationBlockNumber: destReceipt.blockNumber,
                    destinationTxStatus: destReceipt.status === 1 || destReceipt.status === '0x1' ? 'CONFIRMED' : 'UNKNOWN',
                    settled: false,
                    settlementVerified: false,
                    errorReason: destVerification.conflictReason || 'Destination settlement lacked verifiable transfer or balance output evidence.',
                    actionsPerformed
                };
            }

            destinationBlockNumber = destReceipt.blockNumber;
            actualDestinationOutputRaw = destVerification.actualDeliveredAmountRaw;
            actionsPerformed.destinationReceiptVerified = true;
            if (destStep) {
                await this.repository.updatePlanStep(planId, destStep.id, {
                    status: 'SUCCESS',
                    txHash: fillTxHash,
                    blockNumber: destinationBlockNumber,
                    requiredAmountRaw: actualDestinationOutputRaw
                });
            }
            currentPhase = 'PHASE_7_DESTINATION_VERIFIED';
        }
        if (options?.stopAfterPhase === 'PHASE_7_DESTINATION_VERIFIED') {
            return {
                planId,
                status: 'IN_PROGRESS',
                phase: 'PHASE_7_DESTINATION_VERIFIED',
                sourceTxHash,
                sourceBlockNumber,
                sourceTxStatus,
                actualMinedOutputRaw,
                refreshedBridgeQuote,
                approvalTxHash,
                bridgeTxHash,
                bridgeBlockNumber,
                destinationTxHash: fillTxHash,
                destinationBlockNumber,
                destinationTxStatus: 'CONFIRMED',
                actualDestinationOutputRaw,
                settled: false,
                settlementVerified: false,
                actionsPerformed
            };
        }

        const runRepoTx = typeof this.repository.runInTransaction === 'function'
            ? this.repository.runInTransaction.bind(this.repository)
            : async <T>(fn: () => Promise<T>) => fn();
        let recordedSettlementInTx = false;
        await runRepoTx(async () => {
            if (!existingIntent) {
                await this.repository.createIntent({
                    intentId: planId,
                    userAddress: recipientAddress,
                    sourceChainId: plan.sourceChainId,
                    destinationChainId: plan.destinationChainId,
                    sourceTokenAddress: plan.tokenIn.address,
                    sourceTokenSymbol: plan.tokenIn.symbol,
                    destinationTokenAddress: plan.tokenOut.address,
                    destinationTokenSymbol: plan.tokenOut.symbol,
                    amountInRaw: plan.expectedAmountInRaw,
                    expectedAmountOutRaw: refreshedBridgeQuote?.expectedOutput || plan.expectedAmountOutRaw,
                    minAmountOutRaw: plan.minimumAmountOutRaw,
                    provider: plan.selectedProvider || 'ACROSS',
                    routeId: plan.routeId,
                    nonce: String(Date.now()),
                    deadline: plan.expiration || (Math.floor(Date.now() / 1000) + 3600),
                    status: 'FULFILLING',
                    sourceTxHash: bridgeTxHash,
                    destinationTxHash: fillTxHash,
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
            }
            const postCheckSettlement = await this.repository.getSettlement(planId);
            if (!postCheckSettlement?.verified) {
                await this.repository.recordSettlement({
                    intentId: planId,
                    destinationTxHash: fillTxHash!,
                    destinationChainId: plan.destinationChainId,
                    tokenAddress: plan.tokenOut.address,
                    tokenSymbol: plan.tokenOut.symbol,
                    recipient: recipientAddress,
                    expectedAmountRaw: refreshedBridgeQuote?.expectedOutput || plan.expectedAmountOutRaw,
                    actualAmountRaw: actualDestinationOutputRaw,
                    verified: true,
                    verifiedAt: Date.now()
                });
                recordedSettlementInTx = true;
            }
            await this.repository.updateExecutionPlan(planId, {
                overallStatus: 'COMPLETED',
                updatedAt: Date.now()
            });
        });
        if (recordedSettlementInTx) {
            actionsPerformed.settlementRecorded = true;
        }
        currentPhase = 'PHASE_8_SETTLEMENT_COMPLETED';
        return {
            planId,
            status: 'DESTINATION_SETTLED',
            phase: currentPhase,
            sourceTxHash,
            sourceBlockNumber,
            sourceTxStatus,
            actualMinedOutputRaw,
            refreshedBridgeQuote,
            approvalTxHash,
            bridgeTxHash,
            bridgeBlockNumber,
            destinationTxHash: fillTxHash,
            destinationBlockNumber,
            destinationTxStatus: 'CONFIRMED',
            actualDestinationOutputRaw,
            settled: true,
            settlementVerified: true,
            actionsPerformed,
            metrics: {
                totalExecutionDurationMs: Date.now() - startTime,
                sourceGasUsed: sourceReceipt?.gasUsed?.toString(),
                destinationGasUsed: destReceipt?.gasUsed?.toString(),
                sourceInputAmount: plan.expectedAmountInRaw,
                actualSourceOutput: actualMinedOutputRaw,
                bridgeExpectedOutput: refreshedBridgeQuote?.expectedOutput,
                actualDestinationOutput: actualDestinationOutputRaw,
                startedAt: startTime,
                completedAt: Date.now()
            }
        };
    }
}
