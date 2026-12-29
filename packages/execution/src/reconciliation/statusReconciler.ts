import { ReconciliationEvidence, ReconciliationResult, CrossChainQuote, SettlementState } from '@elis/types';
import { defaultChainRegistry } from '@elis/chains';
import { defaultCrossChainAggregator, CrossChainAggregator } from '@elis/routing';
import { CrossChainStateRepository } from '../persistence/repository';
import { MultiProviderRpcClient, defaultMultiProviderRpcClient } from '../providers/multiProviderRpcClient';
import { verifyDestinationSettlement } from '../crosschain/authoritativeDestinationVerifier';

const EXACT_POSITIVE_INT_REGEX = /^[1-9][0-9]*$/;
export interface ReconcilerOptions {
    repository: CrossChainStateRepository;
    rpcClient?: MultiProviderRpcClient;
    aggregator?: CrossChainAggregator;
    workerId?: string;
}
export class CrossChainStatusReconciler {
    private repository: CrossChainStateRepository;
    private rpcClient: MultiProviderRpcClient;
    private aggregator: CrossChainAggregator;
    private workerId: string;
    constructor(options: ReconcilerOptions) {
        if (!options || !options.repository) {
            throw new Error('CrossChainStatusReconciler requires a valid CrossChainStateRepository.');
        }
        this.repository = options.repository;
        this.rpcClient = options.rpcClient || defaultMultiProviderRpcClient;
        this.aggregator = options.aggregator || defaultCrossChainAggregator;
        this.workerId = options.workerId || `reconciler-${typeof process !== 'undefined' ? process.pid || 1 : 1}-${Date.now()}`;
    }
    public getWorkerId(): string {
        return this.workerId;
    }
    public async reconcileOrder(orderId: string): Promise<ReconciliationResult> {
        const order = await this.repository.getProviderOrder(orderId);
        if (!order) {
            return {
                entityId: orderId,
                entityType: 'ORDER',
                status: 'FAILED',
                previousStatus: 'UNKNOWN',
                evidences: [],
                actionTaken: 'ORDER_NOT_FOUND',
                timestamp: Date.now()
            };
        }
        const prevStatus = order.status;
        const settlementId = order.intentId || orderId;
        const existingSettlement = typeof this.repository.getSettlement === 'function'
            ? await this.repository.getSettlement(settlementId).catch(() => null)
            : null;
        if (prevStatus === 'SETTLED' &&
            existingSettlement?.verified &&
            existingSettlement.destinationTxHash &&
            EXACT_POSITIVE_INT_REGEX.test(existingSettlement.actualAmountRaw || '')) {
            return {
                entityId: orderId,
                entityType: 'ORDER',
                status: 'SETTLED',
                previousStatus: prevStatus,
                sourceTxHash: order.sourceTxHash,
                destinationTxHash: existingSettlement.destinationTxHash,
                evidences: [{
                        evidenceId: `ev-local-${Date.now()}`,
                        source: 'LOCAL_CACHE',
                        priority: 5,
                        timestamp: order.updatedAt,
                        status: order.status,
                        txHash: existingSettlement.destinationTxHash,
                        data: { orderId, verifiedSettlementPreserved: true }
                    }],
                actionTaken: 'ALREADY_SETTLED_PRESERVED',
                timestamp: Date.now()
            };
        }
        const evidences: ReconciliationEvidence[] = [];
        evidences.push({
            evidenceId: `ev-local-${Date.now()}`,
            source: 'LOCAL_CACHE',
            priority: 5,
            timestamp: order.updatedAt,
            status: order.status,
            txHash: order.destinationTxHash || order.sourceTxHash,
            data: { orderId }
        });
        let quote: CrossChainQuote | undefined = undefined;
        if (order.quoteJson) {
            try {
                quote = JSON.parse(order.quoteJson);
            }
            catch { }
        }
        const providerAdapter = this.aggregator.getProvider(order.provider);
        let providerStatus: any = null;
        if (providerAdapter && quote && order.sourceTxHash) {
            try {
                providerStatus = await providerAdapter.getStatus(order.sourceTxHash, quote);
                if (providerStatus) {
                    evidences.push({
                        evidenceId: `ev-provider-${Date.now()}`,
                        source: 'PROVIDER_API',
                        priority: 3,
                        timestamp: providerStatus.timestamp || Date.now(),
                        providerId: order.provider,
                        status: providerStatus.state,
                        txHash: providerStatus.destinationTxHash,
                        data: providerStatus
                    });
                }
            }
            catch (err: any) {
                evidences.push({
                    evidenceId: `ev-provider-err-${Date.now()}`,
                    source: 'PROVIDER_API',
                    priority: 3,
                    timestamp: Date.now(),
                    providerId: order.provider,
                    status: 'TRACKING_UNAVAILABLE',
                    data: { error: err?.message || String(err) }
                });
            }
        }
        const destTxHash = providerStatus?.destinationTxHash || order.destinationTxHash;
        let destCurrentBlockNumber: number | undefined = undefined;
        if (destTxHash && /^0x[0-9a-fA-F]{64}$/.test(destTxHash)) {
            try {
                const destChain = defaultChainRegistry.getChain(order.destinationChainId);
                if (destChain && destChain.executionEnvironment === 'EVM') {
                    const receipt = await this.rpcClient.getTransactionReceipt(destChain.id, destTxHash);
                    if (receipt) {
                        const isMinedSuccess = receipt.status === 1 || receipt.status === '0x1';
                        const isMinedReverted = receipt.status === 0 || receipt.status === '0x0';
                        if (isMinedSuccess && typeof (this.rpcClient as any)?.getBlockNumber === 'function') {
                            try {
                                const bn = await (this.rpcClient as any).getBlockNumber(destChain.id);
                                const parsedBn = typeof bn === 'number' ? bn : (typeof bn === 'string' && bn.trim() !== '' ? Number(bn) : NaN);
                                if (Number.isSafeInteger(parsedBn) && parsedBn >= 0) {
                                    destCurrentBlockNumber = parsedBn;
                                }
                            }
                            catch {
                                destCurrentBlockNumber = undefined;
                            }
                        }
                        const blockNumber = typeof receipt.blockNumber === 'string'
                            ? (receipt.blockNumber.startsWith('0x') ? parseInt(receipt.blockNumber, 16) : Number(receipt.blockNumber))
                            : Number(receipt.blockNumber);
                        evidences.push({
                            evidenceId: `ev-receipt-${Date.now()}`,
                            source: 'ON_CHAIN_RECEIPT',
                            priority: 1,
                            timestamp: Date.now(),
                            chainId: destChain.id,
                            txHash: destTxHash,
                            blockNumber,
                            status: isMinedSuccess ? 'CONFIRMED' : (isMinedReverted ? 'REVERTED' : 'PENDING'),
                            data: receipt
                        });
                    }
                }
            }
            catch (err: any) {
            }
        }
        const receiptEvidence = evidences.find((e) => e.source === 'ON_CHAIN_RECEIPT');
        const providerEvidence = evidences.find((e) => e.source === 'PROVIDER_API' && e.status !== 'TRACKING_UNAVAILABLE');
        if (providerEvidence?.status === 'DESTINATION_FILLED' && receiptEvidence?.status === 'REVERTED') {
            const conflictReason = `Provider ${order.provider} reports DESTINATION_FILLED with tx ${destTxHash}, but destination on-chain receipt indicates REVERTED.`;
            await this.repository.updateProviderOrder(orderId, {
                status: 'FAILED',
                errorMessage: conflictReason
            });
            return {
                entityId: orderId,
                entityType: 'ORDER',
                status: 'STATUS_CONFLICT',
                previousStatus: prevStatus,
                sourceTxHash: order.sourceTxHash,
                destinationTxHash: destTxHash,
                evidences,
                conflict: {
                    reason: conflictReason,
                    conflictingEvidences: [providerEvidence, receiptEvidence]
                },
                actionTaken: 'FLAGGED_STATUS_CONFLICT',
                timestamp: Date.now()
            };
        }
        if (receiptEvidence?.status === 'CONFIRMED') {
            const expectedToken = quote?.destinationToken?.address?.trim() || '';
            const expectedMinRaw = (quote?.minDestinationAmountRaw ?? quote?.destinationAmountRaw ?? '').toString().trim();
            if (!expectedToken || !EXACT_POSITIVE_INT_REGEX.test(expectedMinRaw)) {
                return {
                    entityId: orderId,
                    entityType: 'ORDER',
                    status: prevStatus === 'SETTLED' ? 'SETTLED' : 'STATUS_UNKNOWN',
                    previousStatus: prevStatus,
                    sourceTxHash: order.sourceTxHash,
                    destinationTxHash: destTxHash,
                    evidences,
                    actionTaken: 'DESTINATION_METADATA_MISSING_UNVERIFIED',
                    timestamp: Date.now()
                };
            }
            const destVerification = verifyDestinationSettlement({
                destinationChainId: order.destinationChainId,
                destinationTxHash: destTxHash!,
                expectedRecipient: order.recipient,
                expectedToken,
                expectedMinAmountRaw: expectedMinRaw,
                receipt: receiptEvidence.data,
                currentBlockNumber: destCurrentBlockNumber,
                intentId: settlementId
            });
            if (destVerification.settlementStatus === 'STATUS_CONFLICT' || destVerification.settlementStatus === 'REORG_DETECTED') {
                return {
                    entityId: orderId,
                    entityType: 'ORDER',
                    status: 'STATUS_CONFLICT',
                    previousStatus: prevStatus,
                    sourceTxHash: order.sourceTxHash,
                    destinationTxHash: destTxHash,
                    evidences,
                    conflict: {
                        reason: destVerification.conflictReason || 'Destination receipt settlement verification conflict.',
                        conflictingEvidences: [receiptEvidence]
                    },
                    actionTaken: 'FLAGGED_STATUS_CONFLICT',
                    timestamp: Date.now()
                };
            }
            if (destVerification.settlementStatus !== 'DESTINATION_SETTLED' ||
                !destVerification.deliveredToExpectedRecipient ||
                !destVerification.tokenMatched ||
                !EXACT_POSITIVE_INT_REGEX.test(destVerification.actualDeliveredAmountRaw || '')) {
                return {
                    entityId: orderId,
                    entityType: 'ORDER',
                    status: prevStatus === 'SETTLED' ? 'SETTLED' : 'STATUS_UNKNOWN',
                    previousStatus: prevStatus,
                    sourceTxHash: order.sourceTxHash,
                    destinationTxHash: destTxHash,
                    evidences,
                    actionTaken: 'DESTINATION_EVIDENCE_UNVERIFIED',
                    timestamp: Date.now()
                };
            }
            const usesRepoTx = typeof this.repository.runInTransaction === 'function';
            const runRepoTx = usesRepoTx
                ? this.repository.runInTransaction!.bind(this.repository)
                : async <T>(fn: () => Promise<T>) => fn();
            let orderMarkedSettled = false;
            try {
                await runRepoTx(async () => {
                    const parentIntent = typeof (this.repository as any).getIntent === 'function'
                        ? await (this.repository as any).getIntent(settlementId)
                        : null;
                    const latestSettlement = typeof this.repository.getSettlement === 'function'
                        ? await this.repository.getSettlement(settlementId)
                        : existingSettlement;
                    if (!latestSettlement?.verified) {
                        await this.repository.recordSettlement({
                            intentId: settlementId,
                            destinationTxHash: destTxHash!,
                            destinationChainId: order.destinationChainId,
                            tokenAddress: quote!.destinationToken.address,
                            tokenSymbol: quote!.destinationToken.symbol,
                            recipient: order.recipient,
                            expectedAmountRaw: quote!.destinationAmountRaw,
                            actualAmountRaw: destVerification.actualDeliveredAmountRaw!,
                            verified: true,
                            verifiedAt: Date.now()
                        });
                    }
                    await this.repository.updateProviderOrder(orderId, {
                        status: 'SETTLED',
                        destinationTxHash: destTxHash
                    });
                    orderMarkedSettled = true;
                    if (parentIntent && parentIntent.status !== 'SETTLED') {
                        await this.repository.updateIntent(settlementId, {
                            status: 'SETTLED',
                            destinationTxHash: destTxHash
                        });
                    }
                });
            } catch {
                if (!usesRepoTx && orderMarkedSettled && prevStatus !== 'SETTLED') {
                    await this.repository.updateProviderOrder(orderId, {
                        status: prevStatus,
                        destinationTxHash: order.destinationTxHash
                    }).catch(() => { });
                }
                return {
                    entityId: orderId,
                    entityType: 'ORDER',
                    status: prevStatus === 'SETTLED' ? 'SETTLED' : 'STATUS_UNKNOWN',
                    previousStatus: prevStatus,
                    sourceTxHash: order.sourceTxHash,
                    destinationTxHash: destTxHash,
                    evidences,
                    actionTaken: 'SETTLEMENT_PERSISTENCE_FAILED',
                    timestamp: Date.now()
                };
            }
            return {
                entityId: orderId,
                entityType: 'ORDER',
                status: 'SETTLED',
                previousStatus: prevStatus,
                sourceTxHash: order.sourceTxHash,
                destinationTxHash: destTxHash,
                evidences,
                actionTaken: 'RECONCILED_ON_CHAIN_RECEIPT_SETTLED',
                timestamp: Date.now()
            };
        }
        if (providerEvidence?.status === 'DESTINATION_FILLED') {
            await this.repository.updateProviderOrder(orderId, {
                status: 'DESTINATION_FILLED',
                destinationTxHash: destTxHash
            });
            return {
                entityId: orderId,
                entityType: 'ORDER',
                status: 'DESTINATION_FILLED',
                previousStatus: prevStatus,
                sourceTxHash: order.sourceTxHash,
                destinationTxHash: destTxHash,
                evidences,
                actionTaken: 'RECONCILED_PROVIDER_DESTINATION_FILLED',
                timestamp: Date.now()
            };
        }
        if (providerEvidence?.status === 'REFUND_PENDING' || providerEvidence?.status === 'REFUNDED') {
            const refundState = providerEvidence.status as SettlementState;
            await this.repository.updateProviderOrder(orderId, {
                status: refundState,
                errorMessage: providerEvidence.data?.errorMessage
            });
            return {
                entityId: orderId,
                entityType: 'ORDER',
                status: 'REFUNDED',
                previousStatus: prevStatus,
                sourceTxHash: order.sourceTxHash,
                destinationTxHash: destTxHash,
                evidences,
                actionTaken: 'RECONCILED_PROVIDER_REFUND',
                timestamp: Date.now()
            };
        }
        if (providerEvidence?.status === 'FAILED' && providerEvidence.data?.isFailed) {
            await this.repository.updateProviderOrder(orderId, {
                status: 'FAILED',
                errorMessage: providerEvidence.data?.errorMessage || 'Bridge provider confirmed failure'
            });
            return {
                entityId: orderId,
                entityType: 'ORDER',
                status: 'FAILED',
                previousStatus: prevStatus,
                sourceTxHash: order.sourceTxHash,
                destinationTxHash: destTxHash,
                evidences,
                actionTaken: 'RECONCILED_PROVIDER_FAILED',
                timestamp: Date.now()
            };
        }
        if (prevStatus === 'SETTLED') {
            return {
                entityId: orderId,
                entityType: 'ORDER',
                status: 'SETTLED',
                previousStatus: prevStatus,
                sourceTxHash: order.sourceTxHash,
                destinationTxHash: destTxHash,
                evidences,
                actionTaken: 'ALREADY_SETTLED_PRESERVED',
                timestamp: Date.now()
            };
        }
        return {
            entityId: orderId,
            entityType: 'ORDER',
            status: 'STATUS_UNKNOWN',
            previousStatus: prevStatus,
            sourceTxHash: order.sourceTxHash,
            destinationTxHash: destTxHash,
            evidences,
            actionTaken: 'TRACKING_UNAVAILABLE_STATE_PRESERVED',
            timestamp: Date.now()
        };
    }
    public async reconcileIntent(intentId: string): Promise<ReconciliationResult> {
        const intent = await this.repository.getIntent(intentId);
        if (!intent) {
            return {
                entityId: intentId,
                entityType: 'INTENT',
                status: 'FAILED',
                previousStatus: 'UNKNOWN',
                evidences: [],
                actionTaken: 'INTENT_NOT_FOUND',
                timestamp: Date.now()
            };
        }
        const existingSettlement = typeof this.repository.getSettlement === 'function'
            ? await this.repository.getSettlement(intentId).catch(() => null)
            : null;
        if (intent.status === 'SETTLED' &&
            existingSettlement?.verified &&
            existingSettlement.destinationTxHash &&
            EXACT_POSITIVE_INT_REGEX.test(existingSettlement.actualAmountRaw || '')) {
            return {
                entityId: intentId,
                entityType: 'INTENT',
                status: 'SETTLED',
                previousStatus: intent.status,
                sourceTxHash: intent.sourceTxHash,
                destinationTxHash: existingSettlement.destinationTxHash,
                evidences: [],
                actionTaken: 'ALREADY_SETTLED_PRESERVED',
                timestamp: Date.now()
            };
        }
        const order = await this.repository.getProviderOrder(intentId);
        if (order) {
            const orderResult = await this.reconcileOrder(order.orderId);
            return {
                ...orderResult,
                entityId: intentId,
                entityType: 'INTENT'
            };
        }
        if (intent.destinationTxHash && /^0x[0-9a-fA-F]{64}$/.test(intent.destinationTxHash)) {
            try {
                const destChain = defaultChainRegistry.getChain(intent.destinationChainId);
                if (destChain && destChain.executionEnvironment === 'EVM') {
                    const receipt = await this.rpcClient.getTransactionReceipt(destChain.id, intent.destinationTxHash);
                    if (receipt) {
                        const isMinedSuccess = receipt.status === 1 || receipt.status === '0x1';
                        if (isMinedSuccess) {
                            const receiptEvidence: ReconciliationEvidence = {
                                evidenceId: `ev-receipt-${Date.now()}`,
                                source: 'ON_CHAIN_RECEIPT',
                                priority: 1,
                                timestamp: Date.now(),
                                chainId: destChain.id,
                                txHash: intent.destinationTxHash,
                                status: 'CONFIRMED',
                                data: receipt
                            };
                            const expectedToken = (intent.destinationTokenAddress || '').trim();
                            const expectedMinRaw = (intent.minAmountOutRaw || '').toString().trim();
                            if (!expectedToken || !EXACT_POSITIVE_INT_REGEX.test(expectedMinRaw)) {
                                return {
                                    entityId: intentId,
                                    entityType: 'INTENT',
                                    status: intent.status === 'SETTLED' ? 'SETTLED' : 'STATUS_UNKNOWN',
                                    previousStatus: intent.status,
                                    sourceTxHash: intent.sourceTxHash,
                                    destinationTxHash: intent.destinationTxHash,
                                    evidences: [receiptEvidence],
                                    actionTaken: 'DESTINATION_METADATA_MISSING_UNVERIFIED',
                                    timestamp: Date.now()
                                };
                            }
                            let destCurrentBlockNumber: number | undefined = undefined;
                            if (typeof (this.rpcClient as any)?.getBlockNumber === 'function') {
                                try {
                                    const bn = await (this.rpcClient as any).getBlockNumber(destChain.id);
                                    const parsedBn = typeof bn === 'number' ? bn : (typeof bn === 'string' && bn.trim() !== '' ? Number(bn) : NaN);
                                    if (Number.isSafeInteger(parsedBn) && parsedBn >= 0) {
                                        destCurrentBlockNumber = parsedBn;
                                    }
                                }
                                catch {
                                    destCurrentBlockNumber = undefined;
                                }
                            }
                            const destVerification = verifyDestinationSettlement({
                                destinationChainId: intent.destinationChainId,
                                destinationTxHash: intent.destinationTxHash,
                                expectedRecipient: intent.userAddress,
                                expectedToken,
                                expectedMinAmountRaw: expectedMinRaw,
                                receipt,
                                currentBlockNumber: destCurrentBlockNumber,
                                intentId
                            });
                            if (destVerification.settlementStatus === 'STATUS_CONFLICT' || destVerification.settlementStatus === 'REORG_DETECTED') {
                                return {
                                    entityId: intentId,
                                    entityType: 'INTENT',
                                    status: 'STATUS_CONFLICT',
                                    previousStatus: intent.status,
                                    sourceTxHash: intent.sourceTxHash,
                                    destinationTxHash: intent.destinationTxHash,
                                    evidences: [receiptEvidence],
                                    conflict: {
                                        reason: destVerification.conflictReason || 'Destination receipt settlement verification conflict.',
                                        conflictingEvidences: [receiptEvidence]
                                    },
                                    actionTaken: 'FLAGGED_STATUS_CONFLICT',
                                    timestamp: Date.now()
                                };
                            }
                            if (destVerification.settlementStatus === 'DESTINATION_SETTLED' &&
                                destVerification.deliveredToExpectedRecipient &&
                                destVerification.tokenMatched &&
                                EXACT_POSITIVE_INT_REGEX.test(destVerification.actualDeliveredAmountRaw || '')) {
                                const runRepoTx = typeof this.repository.runInTransaction === 'function'
                                    ? this.repository.runInTransaction.bind(this.repository)
                                    : async <T>(fn: () => Promise<T>) => fn();
                                try {
                                    await runRepoTx(async () => {
                                        const latestSettlement = typeof this.repository.getSettlement === 'function'
                                            ? await this.repository.getSettlement(intentId)
                                            : existingSettlement;
                                        if (!latestSettlement?.verified) {
                                            await this.repository.recordSettlement({
                                                intentId,
                                                destinationTxHash: intent.destinationTxHash!,
                                                destinationChainId: intent.destinationChainId,
                                                tokenAddress: intent.destinationTokenAddress,
                                                tokenSymbol: intent.destinationTokenSymbol,
                                                recipient: intent.userAddress,
                                                expectedAmountRaw: intent.expectedAmountOutRaw,
                                                actualAmountRaw: destVerification.actualDeliveredAmountRaw!,
                                                verified: true,
                                                verifiedAt: Date.now()
                                            });
                                        }
                                        if (intent.status !== 'SETTLED') {
                                            await this.repository.updateIntent(intentId, { status: 'SETTLED' });
                                        }
                                    });
                                } catch {
                                    return {
                                        entityId: intentId,
                                        entityType: 'INTENT',
                                        status: intent.status === 'SETTLED' ? 'SETTLED' : 'STATUS_UNKNOWN',
                                        previousStatus: intent.status,
                                        sourceTxHash: intent.sourceTxHash,
                                        destinationTxHash: intent.destinationTxHash,
                                        evidences: [receiptEvidence],
                                        actionTaken: 'SETTLEMENT_PERSISTENCE_FAILED',
                                        timestamp: Date.now()
                                    };
                                }
                                return {
                                    entityId: intentId,
                                    entityType: 'INTENT',
                                    status: 'SETTLED',
                                    previousStatus: intent.status,
                                    sourceTxHash: intent.sourceTxHash,
                                    destinationTxHash: intent.destinationTxHash,
                                    evidences: [receiptEvidence],
                                    actionTaken: 'RECONCILED_INTENT_RECEIPT_SETTLED',
                                    timestamp: Date.now()
                                };
                            }
                            return {
                                entityId: intentId,
                                entityType: 'INTENT',
                                status: intent.status === 'SETTLED' ? 'SETTLED' : 'STATUS_UNKNOWN',
                                previousStatus: intent.status,
                                sourceTxHash: intent.sourceTxHash,
                                destinationTxHash: intent.destinationTxHash,
                                evidences: [receiptEvidence],
                                actionTaken: 'DESTINATION_EVIDENCE_UNVERIFIED',
                                timestamp: Date.now()
                            };
                        }
                    }
                }
            }
            catch { }
        }
        if (intent.status === 'SETTLED') {
            return {
                entityId: intentId,
                entityType: 'INTENT',
                status: 'SETTLED',
                previousStatus: intent.status,
                sourceTxHash: intent.sourceTxHash,
                destinationTxHash: intent.destinationTxHash,
                evidences: [],
                actionTaken: 'ALREADY_SETTLED_PRESERVED',
                timestamp: Date.now()
            };
        }
        return {
            entityId: intentId,
            entityType: 'INTENT',
            status: 'STATUS_UNKNOWN',
            previousStatus: intent.status,
            sourceTxHash: intent.sourceTxHash,
            destinationTxHash: intent.destinationTxHash,
            evidences: [],
            actionTaken: 'IN_FLIGHT_STATE_PRESERVED',
            timestamp: Date.now()
        };
    }
    public async reconcileAll(): Promise<ReconciliationResult[]> {
        const results: ReconciliationResult[] = [];
        const intents = await this.repository.listRecoverableIntents();
        for (const intent of intents) {
            const res = await this.reconcileIntent(intent.intentId);
            results.push(res);
        }
        return results;
    }
}
export function createStatusReconciler(options: ReconcilerOptions): CrossChainStatusReconciler {
    return new CrossChainStatusReconciler(options);
}
