import { CrossChainQuote, SettlementState } from '@elis/types';
import { defaultChainRegistry } from '@elis/chains';
import { validateEvmAddress } from '@elis/contracts';
import { defaultCrossChainAggregator, CrossChainAggregator } from '@elis/routing';
import { ExecutionStateMachine } from '../stateMachine';
import { CrossChainStateRepository, TERMINAL_SETTLEMENT_STATES, VALID_SETTLEMENT_STATE_TRANSITIONS } from '../persistence/repository';
import { defaultMultiProviderRpcClient } from '../providers/multiProviderRpcClient';
import { verifyDestinationSettlement as verifyAuthDestinationSettlement, DestinationSettlementStatus } from './authoritativeDestinationVerifier';

const EXACT_POSITIVE_INT_REGEX = /^[1-9][0-9]*$/;
const MAX_TRACKED_REG_ERRORS = 500;
const MAX_SESSION_LOG_KEYS = 100;
export interface ActiveCrossChainOrder {
    orderId: string;
    intentId?: string;
    sourceChainId: string;
    destinationChainId: string;
    sourceTxHash: string;
    destinationTxHash?: string;
    provider: string;
    recipient: string;
    quote: CrossChainQuote;
    status: SettlementState;
    createdAt: number;
    lastUpdated: number;
    errorMessage?: string;
}
export class CrossChainTracker {
    private activeOrders: Map<string, ActiveCrossChainOrder> = new Map();
    private pendingRegistrations: Map<string, Promise<void>> = new Map();
    private registrationErrors: Map<string, string> = new Map();
    private aggregator: CrossChainAggregator;
    private repository?: CrossChainStateRepository;
    constructor(aggregator = defaultCrossChainAggregator, repository?: CrossChainStateRepository) {
        this.aggregator = aggregator;
        this.repository = repository;
    }
    public setRepository(repository: CrossChainStateRepository): void {
        this.repository = repository;
    }
    private recordRegistrationError(orderId: string, message: string): void {
        if (this.registrationErrors.has(orderId)) {
            this.registrationErrors.delete(orderId);
        }
        else if (this.registrationErrors.size >= MAX_TRACKED_REG_ERRORS) {
            const oldestKey = this.registrationErrors.keys().next().value;
            if (oldestKey !== undefined) {
                this.registrationErrors.delete(oldestKey);
            }
        }
        this.registrationErrors.set(orderId, message);
    }
    private logPersistenceError(
        orderId: string,
        phase: string,
        err: unknown,
        sessionErrors?: Set<string>
    ): void {
        const message = err instanceof Error ? err.message : String(err);
        if (sessionErrors) {
            const dedupeKey = `${orderId}:${phase}:${message}`;
            if (sessionErrors.has(dedupeKey)) {
                return;
            }
            if (sessionErrors.size >= MAX_SESSION_LOG_KEYS) {
                const oldest = sessionErrors.values().next().value;
                if (oldest !== undefined) {
                    sessionErrors.delete(oldest);
                }
            }
            sessionErrors.add(dedupeKey);
        }
        console.error(`[CrossChainTracker] ${phase} persistence error for order ${orderId}: ${message}`);
    }
    private resolveAuthoritativeSettlementId(
        order: ActiveCrossChainOrder,
        existingOrder: { intentId?: string | null } | null | undefined
    ): string {
        const incomingIntentId = typeof order.intentId === 'string' && order.intentId.trim().length > 0
            ? order.intentId.trim()
            : undefined;
        const existingIntentId = typeof existingOrder?.intentId === 'string' && existingOrder.intentId.trim().length > 0
            ? existingOrder.intentId.trim()
            : undefined;
        if (incomingIntentId && existingIntentId && incomingIntentId !== existingIntentId) {
            throw new Error(
                `Intent identity conflict for order ${order.orderId}: incoming intentId "${incomingIntentId}" does not match persisted provider_order.intentId "${existingIntentId}".`
            );
        }
        return incomingIntentId || existingIntentId || order.orderId;
    }
    private async persistNonSettledOutcome(params: {
        order: ActiveCrossChainOrder;
        currentOrder: ActiveCrossChainOrder;
        targetState: 'FAILED' | 'REFUND_PENDING' | 'REFUNDED';
        errorReason?: string;
        destinationTxHash?: string;
        sessionErrors?: Set<string>;
    }): Promise<
        | { ok: true; alreadySettled?: { isSuccess: true; destinationTxHash?: string } }
        | { ok: false; persistenceFailed: true; error: string }
    > {
        const { order, currentOrder, targetState, errorReason, destinationTxHash, sessionErrors } = params;
        if (!this.repository) {
            return { ok: true };
        }
        const hasRunInTx = typeof this.repository.runInTransaction === 'function';
        const runRepoTx = hasRunInTx
            ? this.repository.runInTransaction!.bind(this.repository)
            : async <T>(fn: () => Promise<T>) => fn();
        let alreadySettledResult: { isSuccess: true; destinationTxHash?: string } | undefined;

        const canTransitionState = (fromState: SettlementState, toState: SettlementState): boolean => {
            if (fromState === toState) return true;
            if (TERMINAL_SETTLEMENT_STATES.has(fromState)) return false;
            const allowed = VALID_SETTLEMENT_STATE_TRANSITIONS[fromState] || [];
            return allowed.includes(toState);
        };
        const applyTransition = async (
            currentStatus: SettlementState,
            updateFn: (updates: { status: SettlementState; errorMessage?: string }) => Promise<any>
        ): Promise<boolean> => {
            if (TERMINAL_SETTLEMENT_STATES.has(currentStatus) && currentStatus !== targetState) {
                return false;
            }
            if (targetState === 'REFUNDED' &&
                !canTransitionState(currentStatus, 'REFUNDED') &&
                canTransitionState(currentStatus, 'REFUND_PENDING')) {
                await updateFn({ status: 'REFUND_PENDING', errorMessage: errorReason });
            }
            await updateFn({ status: targetState, errorMessage: errorReason });
            return true;
        };

        try {
            const countStateWrites = (currentStatus: SettlementState | undefined): number => {
                if (!currentStatus) return 0;
                if (TERMINAL_SETTLEMENT_STATES.has(currentStatus) && currentStatus !== targetState) {
                    return 0;
                }
                if (targetState === 'REFUNDED' &&
                    !canTransitionState(currentStatus, 'REFUNDED') &&
                    canTransitionState(currentStatus, 'REFUND_PENDING')) {
                    return 2;
                }
                return 1;
            };
            if (!hasRunInTx) {
                // Custom repositories omitting optional runInTransaction cannot guarantee atomicity across multiple writes
                // (even when targeting a single record such as FULFILLING -> REFUND_PENDING -> REFUNDED) and provide no lock
                // against external concurrent writers. Fail closed before any mutation when >1 write is needed, and execute
                // at most one checked write without re-reading to avoid starting one write then triggering a second.
                const preOrder = await this.repository.getProviderOrder(order.orderId);
                const preSettlementId = this.resolveAuthoritativeSettlementId(order, preOrder);
                const preIntent = await this.repository.getIntent(preSettlementId);
                if (preOrder?.status === 'SETTLED' || preIntent?.status === 'SETTLED') {
                    alreadySettledResult = {
                        isSuccess: true,
                        destinationTxHash: preOrder?.destinationTxHash || preIntent?.destinationTxHash || destinationTxHash
                    };
                    currentOrder.status = 'SETTLED';
                    currentOrder.destinationTxHash = alreadySettledResult.destinationTxHash;
                    this.activeOrders.set(order.orderId, currentOrder);
                    return { ok: true, alreadySettled: alreadySettledResult };
                }
                const orderWrites = countStateWrites(preOrder?.status);
                const intentWrites = countStateWrites(preIntent?.status);
                if (orderWrites + intentWrites >= 2) {
                    throw new Error('Custom repository lacks runInTransaction required for atomic multi-step or multi-record outcome persistence.');
                }
                if (orderWrites === 1 && preOrder) {
                    await applyTransition(preOrder.status, (updates) =>
                        this.repository!.updateProviderOrder(order.orderId, updates)
                    );
                } else if (intentWrites === 1 && preIntent) {
                    await applyTransition(preIntent.status, (updates) =>
                        this.repository!.updateIntent(preSettlementId, updates)
                    );
                }
                return { ok: true };
            }
            await runRepoTx(async () => {
                const existingOrder = await this.repository!.getProviderOrder(order.orderId);
                const settlementId = this.resolveAuthoritativeSettlementId(order, existingOrder);
                const parentIntent = await this.repository!.getIntent(settlementId);
                if (existingOrder?.status === 'SETTLED' || parentIntent?.status === 'SETTLED') {
                    alreadySettledResult = {
                        isSuccess: true,
                        destinationTxHash: existingOrder?.destinationTxHash || parentIntent?.destinationTxHash || destinationTxHash
                    };
                    return;
                }
                if (existingOrder) {
                    await applyTransition(existingOrder.status, (updates) =>
                        this.repository!.updateProviderOrder(order.orderId, updates)
                    );
                }
                if (parentIntent) {
                    await applyTransition(parentIntent.status, (updates) =>
                        this.repository!.updateIntent(settlementId, updates)
                    );
                }
            });
            if (alreadySettledResult) {
                currentOrder.status = 'SETTLED';
                currentOrder.destinationTxHash = alreadySettledResult.destinationTxHash;
                this.activeOrders.set(order.orderId, currentOrder);
                return { ok: true, alreadySettled: alreadySettledResult };
            }
            return { ok: true };
        } catch (persistErr: any) {
            this.logPersistenceError(order.orderId, `terminalOutcome(${targetState})`, persistErr, sessionErrors);
            const errMsg = persistErr?.message || String(persistErr);
            return {
                ok: false,
                persistenceFailed: true,
                error: `Cross-chain outcome (${targetState}) durable persistence failed: ${errMsg}`
            };
        }
    }
    private async persistOrderRegistration(order: ActiveCrossChainOrder): Promise<void> {
        const settlementId = order.intentId || order.orderId;
        try {
            await this.repository!.createProviderOrder({
                orderId: order.orderId,
                intentId: settlementId,
                provider: order.provider,
                sourceChainId: order.sourceChainId,
                destinationChainId: order.destinationChainId,
                sourceTxHash: order.sourceTxHash,
                destinationTxHash: order.destinationTxHash,
                recipient: order.recipient,
                quoteJson: JSON.stringify(order.quote),
                status: order.status,
                createdAt: order.createdAt,
                updatedAt: order.lastUpdated
            });
            this.registrationErrors.delete(order.orderId);
        } catch (createErr) {
            try {
                const existing = await this.repository!.getProviderOrder(order.orderId);
                if (existing) {
                    this.resolveAuthoritativeSettlementId(order, existing);
                    if (!TERMINAL_SETTLEMENT_STATES.has(existing.status) &&
                        existing.status !== 'FAILED' &&
                        existing.status !== order.status) {
                        await this.repository!.updateProviderOrder(order.orderId, {
                            status: order.status,
                            destinationTxHash: order.destinationTxHash,
                            errorMessage: order.errorMessage
                        });
                    }
                    this.registrationErrors.delete(order.orderId);
                    return;
                }
                const errMsg = createErr instanceof Error ? createErr.message : String(createErr);
                this.recordRegistrationError(order.orderId, errMsg);
                this.logPersistenceError(order.orderId, 'registerOrder.createProviderOrder', createErr);
                throw createErr instanceof Error ? createErr : new Error(errMsg);
            } catch (fallbackErr) {
                const errMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
                this.recordRegistrationError(order.orderId, errMsg);
                if (fallbackErr !== createErr) {
                    this.logPersistenceError(order.orderId, 'registerOrder', fallbackErr);
                }
                throw fallbackErr instanceof Error ? fallbackErr : new Error(errMsg);
            }
        }
    }
    public async waitForOrderRegistration(orderId: string): Promise<void> {
        const pending = this.pendingRegistrations.get(orderId);
        if (pending) {
            await pending;
        }
        const recordedErr = this.registrationErrors.get(orderId);
        if (recordedErr) {
            throw new Error(recordedErr);
        }
    }
    public registerOrder(order: ActiveCrossChainOrder): void {
        this.activeOrders.set(order.orderId, { ...order });
        this.registrationErrors.delete(order.orderId);
        if (this.repository) {
            let regPromise!: Promise<void>;
            regPromise = this.persistOrderRegistration(order).finally(() => {
                if (this.pendingRegistrations.get(order.orderId) === regPromise) {
                    this.pendingRegistrations.delete(order.orderId);
                }
            });
            // Prevent unhandledRejection when registerOrder is called synchronously; callers awaiting
            // waitForOrderRegistration() or trackUntilSettled() still observe the rejection/error.
            regPromise.catch(() => { });
            this.pendingRegistrations.set(order.orderId, regPromise);
        }
    }
    public getOrder(orderId: string): ActiveCrossChainOrder | undefined {
        return this.activeOrders.get(orderId);
    }
    public getActiveOrder(orderId: string): ActiveCrossChainOrder | undefined {
        return this.activeOrders.get(orderId);
    }
    public getAllActiveOrders(): ActiveCrossChainOrder[] {
        return Array.from(this.activeOrders.values());
    }
    public async trackUntilSettled(params: {
        order: ActiveCrossChainOrder;
        stateMachine?: ExecutionStateMachine;
        maxPollDurationMs?: number;
        pollIntervalMs?: number;
        destRpcProvider?: any;
        onStateChange?: (state: SettlementState, meta?: {
            destTxHash?: string;
            error?: string;
        }) => void;
    }): Promise<{
        isSuccess: boolean;
        destinationTxHash?: string;
        actualAmountRaw?: string;
        receipt?: any;
        error?: string;
        isTimeout?: boolean;
        isRefunded?: boolean;
        persistenceFailed?: boolean;
    }> {
        const { order, stateMachine, maxPollDurationMs = 1800000, pollIntervalMs = 4000, destRpcProvider, onStateChange } = params;
        const sessionPollErrors = new Set<string>();
        try {
            await this.waitForOrderRegistration(order.orderId);
        } catch (regErr: any) {
            const msg = regErr?.message || String(regErr);
            return {
                isSuccess: false,
                persistenceFailed: true,
                error: `Order registration persistence failed: ${msg}`
            };
        }
        const providerAdapter = this.aggregator.getProvider(order.provider);
        if (!providerAdapter) {
            const err = `Bridge provider ${order.provider} is not registered in tracker.`;
            onStateChange?.('FAILED', { error: err });
            stateMachine?.transitionTo('FAILED', { id: 'step-intent-fulfill', status: 'ERROR', error: err });
            return { isSuccess: false, error: err };
        }
        const startTime = Date.now();
        const currentOrder = { ...order };
        while (Date.now() - startTime < maxPollDurationMs) {
            try {
                const status = await providerAdapter.getStatus(currentOrder.sourceTxHash, currentOrder.quote);
                if (status.state === 'DESTINATION_FILLED' && status.destinationTxHash) {
                    currentOrder.destinationTxHash = status.destinationTxHash;
                    currentOrder.status = 'DESTINATION_FILLED';
                    this.activeOrders.set(order.orderId, currentOrder);
                    onStateChange?.('DESTINATION_FILLED', { destTxHash: status.destinationTxHash });
                    stateMachine?.transitionTo('BRIDGE_DESTINATION_CONFIRMED', {
                        id: 'step-intent-fulfill',
                        status: 'ACTIVE',
                        txHash: status.destinationTxHash
                    });
                    const expectedDestToken = order.quote?.destinationToken?.address?.trim() || '';
                    const expectedDestMinAmount = (order.quote?.minDestinationAmountRaw ?? order.quote?.destinationAmountRaw ?? '').toString().trim();
                    const destVerification = await this.verifyDestinationSettlement({
                        destinationChainId: order.destinationChainId,
                        destinationTxHash: status.destinationTxHash,
                        expectedRecipient: order.recipient,
                        expectedToken: expectedDestToken,
                        expectedMinAmountRaw: expectedDestMinAmount,
                        providerStatus: 'FILLED',
                        providerFillTx: status.destinationTxHash,
                        bridgeProvider: order.provider,
                        provider: destRpcProvider
                    });
                    if (destVerification.isVerified &&
                        destVerification.actualDeliveredAmountRaw &&
                        EXACT_POSITIVE_INT_REGEX.test(destVerification.actualDeliveredAmountRaw)) {
                        if (this.repository) {
                            const hasRunInTx = typeof this.repository.runInTransaction === 'function';
                            const runRepoTx = hasRunInTx
                                ? this.repository.runInTransaction!.bind(this.repository)
                                : async <T>(fn: () => Promise<T>) => fn();
                            try {
                                if (!hasRunInTx) {
                                    // Custom repositories omitting optional runInTransaction cannot guarantee multi-record atomicity
                                    // and provide no lock against concurrent external writers. Check once before any mutation and
                                    // perform at most one write so a second write can never partially follow the first.
                                    const preOrder = await this.repository.getProviderOrder(order.orderId);
                                    const preSettlementId = this.resolveAuthoritativeSettlementId(order, preOrder);
                                    const preSettlement = typeof this.repository.getSettlement === 'function'
                                        ? await this.repository.getSettlement(preSettlementId)
                                        : null;
                                    const preIntent = await this.repository.getIntent(preSettlementId);
                                    const needsSettlementWrite = !preSettlement?.verified;
                                    const needsOrderUpdate = Boolean(preOrder && preOrder.status !== 'SETTLED');
                                    const needsIntentUpdate = Boolean(preIntent && preIntent.status !== 'SETTLED');
                                    const writeCount = [needsSettlementWrite, needsOrderUpdate, needsIntentUpdate].filter(Boolean).length;
                                    if (writeCount >= 2) {
                                        throw new Error('Custom repository lacks runInTransaction required for atomic multi-record settlement persistence.');
                                    }
                                    if (needsSettlementWrite) {
                                        await this.repository.recordSettlement({
                                            intentId: preSettlementId,
                                            destinationTxHash: status.destinationTxHash!,
                                            destinationChainId: order.destinationChainId,
                                            tokenAddress: order.quote.destinationToken.address,
                                            tokenSymbol: order.quote.destinationToken.symbol,
                                            recipient: order.recipient,
                                            expectedAmountRaw: order.quote.destinationAmountRaw,
                                            actualAmountRaw: destVerification.actualDeliveredAmountRaw!,
                                            verified: true,
                                            verifiedAt: Date.now()
                                        });
                                    } else if (needsOrderUpdate && preOrder) {
                                        await this.repository.updateProviderOrder(order.orderId, {
                                            destinationTxHash: status.destinationTxHash,
                                            status: 'SETTLED'
                                        });
                                    } else if (needsIntentUpdate && preIntent) {
                                        await this.repository.updateIntent(preSettlementId, {
                                            destinationTxHash: status.destinationTxHash,
                                            status: 'SETTLED'
                                        });
                                    }
                                } else {
                                    await runRepoTx(async () => {
                                        const existingOrder = await this.repository!.getProviderOrder(order.orderId);
                                        const settlementId = this.resolveAuthoritativeSettlementId(order, existingOrder);
                                        const existingSettlement = typeof this.repository!.getSettlement === 'function'
                                            ? await this.repository!.getSettlement(settlementId)
                                            : null;
                                        if (!existingSettlement?.verified) {
                                            await this.repository!.recordSettlement({
                                                intentId: settlementId,
                                                destinationTxHash: status.destinationTxHash!,
                                                destinationChainId: order.destinationChainId,
                                                tokenAddress: order.quote.destinationToken.address,
                                                tokenSymbol: order.quote.destinationToken.symbol,
                                                recipient: order.recipient,
                                                expectedAmountRaw: order.quote.destinationAmountRaw,
                                                actualAmountRaw: destVerification.actualDeliveredAmountRaw!,
                                                verified: true,
                                                verifiedAt: Date.now()
                                            });
                                        }
                                        if (existingOrder && existingOrder.status !== 'SETTLED') {
                                            await this.repository!.updateProviderOrder(order.orderId, {
                                                destinationTxHash: status.destinationTxHash,
                                                status: 'SETTLED'
                                            });
                                        }
                                        const parentIntent = await this.repository!.getIntent(settlementId);
                                        if (parentIntent && parentIntent.status !== 'SETTLED') {
                                            await this.repository!.updateIntent(settlementId, {
                                                destinationTxHash: status.destinationTxHash,
                                                status: 'SETTLED'
                                            });
                                        }
                                    });
                                }
                            }
                            catch (persistErr: any) {
                                this.logPersistenceError(order.orderId, 'terminalOutcome(SETTLED)', persistErr, sessionPollErrors);
                                currentOrder.destinationTxHash = status.destinationTxHash;
                                currentOrder.status = 'DESTINATION_FILLED';
                                this.activeOrders.set(order.orderId, currentOrder);
                                const persistMsg = `Settlement verified on-chain, but durable persistence failed: ${persistErr?.message || String(persistErr)}`;
                                return {
                                    isSuccess: false,
                                    persistenceFailed: true,
                                    destinationTxHash: status.destinationTxHash,
                                    actualAmountRaw: destVerification.actualDeliveredAmountRaw,
                                    receipt: destVerification.receipt,
                                    error: persistMsg
                                };
                            }
                        }
                        currentOrder.status = 'SETTLED';
                        this.activeOrders.set(order.orderId, currentOrder);
                        onStateChange?.('SETTLED', { destTxHash: status.destinationTxHash });
                        stateMachine?.transitionTo('COMPLETED', {
                            id: 'step-intent-fulfill',
                            status: 'SUCCESS',
                            txHash: status.destinationTxHash
                        });
                        return {
                            isSuccess: true,
                            destinationTxHash: status.destinationTxHash,
                            actualAmountRaw: destVerification.actualDeliveredAmountRaw,
                            receipt: destVerification.receipt
                        };
                    }
                    else {
                        const failReason = destVerification.reason || 'Destination settlement lacked verifiable actual output amount.';
                        const persistRes = await this.persistNonSettledOutcome({
                            order,
                            currentOrder,
                            targetState: 'FAILED',
                            errorReason: failReason,
                            destinationTxHash: status.destinationTxHash,
                            sessionErrors: sessionPollErrors
                        });
                        if (!persistRes.ok) {
                            return {
                                isSuccess: false,
                                persistenceFailed: true,
                                destinationTxHash: status.destinationTxHash,
                                error: persistRes.error
                            };
                        }
                        if (persistRes.alreadySettled) {
                            return persistRes.alreadySettled;
                        }
                        currentOrder.status = 'FAILED';
                        currentOrder.errorMessage = failReason;
                        this.activeOrders.set(order.orderId, currentOrder);
                        onStateChange?.('FAILED', { error: failReason });
                        stateMachine?.transitionTo('FAILED', {
                            id: 'step-intent-fulfill',
                            status: 'ERROR',
                            error: failReason
                        });
                        return {
                            isSuccess: false,
                            destinationTxHash: status.destinationTxHash,
                            error: failReason
                        };
                    }
                }
                else if (status.state === 'REFUND_PENDING' || status.state === 'REFUNDED') {
                    const refundState = status.state;
                    const refundError = status.errorMessage || (refundState === 'REFUND_PENDING' ? 'Bridge order refund is pending' : 'Bridge order was refunded');
                    const persistRes = await this.persistNonSettledOutcome({
                        order,
                        currentOrder,
                        targetState: refundState,
                        errorReason: status.errorMessage,
                        destinationTxHash: status.destinationTxHash,
                        sessionErrors: sessionPollErrors
                    });
                    if (!persistRes.ok) {
                        return {
                            isSuccess: false,
                            persistenceFailed: true,
                            destinationTxHash: status.destinationTxHash,
                            error: persistRes.error
                        };
                    }
                    if (persistRes.alreadySettled) {
                        return persistRes.alreadySettled;
                    }
                    currentOrder.status = refundState;
                    currentOrder.errorMessage = status.errorMessage;
                    this.activeOrders.set(order.orderId, currentOrder);
                    onStateChange?.(refundState, { error: status.errorMessage });
                    stateMachine?.transitionTo(refundState, {
                        id: 'step-intent-fulfill',
                        status: 'ERROR',
                        error: status.errorMessage
                    });
                    return { isSuccess: false, isRefunded: true, error: refundError };
                }
                else if (status.isFailed) {
                    const persistRes = await this.persistNonSettledOutcome({
                        order,
                        currentOrder,
                        targetState: 'FAILED',
                        errorReason: status.errorMessage,
                        destinationTxHash: status.destinationTxHash,
                        sessionErrors: sessionPollErrors
                    });
                    if (!persistRes.ok) {
                        return {
                            isSuccess: false,
                            persistenceFailed: true,
                            destinationTxHash: status.destinationTxHash,
                            error: persistRes.error
                        };
                    }
                    if (persistRes.alreadySettled) {
                        return persistRes.alreadySettled;
                    }
                    currentOrder.status = 'FAILED';
                    currentOrder.errorMessage = status.errorMessage;
                    this.activeOrders.set(order.orderId, currentOrder);
                    onStateChange?.('FAILED', { error: status.errorMessage });
                    stateMachine?.transitionTo('FAILED', {
                        id: 'step-intent-fulfill',
                        status: 'ERROR',
                        error: status.errorMessage
                    });
                    return { isSuccess: false, error: status.errorMessage || 'Cross-chain fulfillment failed' };
                }
                else if (status.state === 'TRACKING_UNAVAILABLE') {
                    onStateChange?.('TRACKING_UNAVAILABLE');
                }
                else {
                    if (this.repository) {
                        try {
                            const existingOrder = await this.repository.getProviderOrder(order.orderId);
                            if (existingOrder &&
                                existingOrder.status !== 'FULFILLING' &&
                                !TERMINAL_SETTLEMENT_STATES.has(existingOrder.status) &&
                                existingOrder.status !== 'FAILED') {
                                await this.repository.updateProviderOrder(order.orderId, { status: 'FULFILLING' });
                            }
                        } catch (pollErr) {
                            this.logPersistenceError(order.orderId, 'pollingFulfillingUpdate', pollErr, sessionPollErrors);
                        }
                    }
                    onStateChange?.('FULFILLING');
                }
            }
            catch (err: any) {
                console.warn(`[CrossChainTracker] Polling note for order ${order.orderId}:`, err?.message || err);
            }
            await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        }
        const timeoutErr = `Cross-chain settlement tracking timed out after ${Math.round(maxPollDurationMs / 1000)} seconds. Order may still complete on-chain.`;
        currentOrder.status = 'TRACKING_TIMEOUT';
        currentOrder.errorMessage = timeoutErr;
        this.activeOrders.set(order.orderId, currentOrder);
        onStateChange?.('TRACKING_TIMEOUT', { error: timeoutErr });
        stateMachine?.transitionTo('TRACKING_TIMEOUT', { id: 'step-intent-fulfill', status: 'ACTIVE', error: timeoutErr });
        return { isSuccess: false, isTimeout: true, error: timeoutErr };
    }
    public async verifyDestinationSettlement(params: {
        destinationChainId: string;
        destinationTxHash: string;
        expectedRecipient: string;
        expectedToken?: string;
        expectedMinAmountRaw?: string | bigint;
        expectedSpokePoolOrTarget?: string;
        preBridgeBalanceRaw?: string | bigint;
        currentBalanceRaw?: string | bigint;
        providerStatus?: string | null;
        providerFillTx?: string | null;
        bridgeProvider?: string | null;
        transaction?: any;
        provider?: any;
        currentBlockNumber?: number;
        requiredConfirmations?: number;
    }): Promise<{
        isVerified: boolean;
        txConfirmed?: boolean;
        settlementStatus?: DestinationSettlementStatus | 'PENDING' | 'UNRESOLVED';
        receipt?: any;
        actualDeliveredAmountRaw?: string;
        evidenceTier?: string;
        reason?: string;
    }> {
        const destChain = defaultChainRegistry.getChain(params.destinationChainId);
        if (!destChain) {
            return { isVerified: false, txConfirmed: false, settlementStatus: 'UNRESOLVED', reason: 'Destination chain not found in registry' };
        }
        if (!params.destinationTxHash || !/^0x[0-9a-fA-F]{64}$/.test(params.destinationTxHash)) {
            return { isVerified: false, txConfirmed: false, settlementStatus: 'UNRESOLVED', reason: `Invalid destination transaction hash format: "${params.destinationTxHash}"` };
        }
        if (destChain.executionEnvironment === 'EVM') {
            try {
                let receipt: any;
                if (params.provider && typeof params.provider.getTransactionReceipt === 'function') {
                    receipt = await params.provider.getTransactionReceipt(params.destinationTxHash);
                }
                else {
                    receipt = await defaultMultiProviderRpcClient.getTransactionReceipt(destChain.id, params.destinationTxHash);
                }
                if (!receipt) {
                    return { isVerified: false, txConfirmed: false, settlementStatus: 'PENDING', reason: 'Destination transaction receipt pending or not found on-chain' };
                }
                if (receipt.status === 0 || receipt.status === '0x0') {
                    return { isVerified: false, txConfirmed: false, settlementStatus: 'DESTINATION_FAILED', receipt, reason: 'Destination transaction reverted on-chain' };
                }
                if (receipt.status !== 1 && receipt.status !== '0x1') {
                    return { isVerified: false, txConfirmed: false, settlementStatus: 'PENDING', receipt, reason: `Unexpected destination receipt status: ${String(receipt.status)}` };
                }
                let safeRecipient = '';
                try {
                    safeRecipient = validateEvmAddress(params.expectedRecipient || '', 'Destination Recipient');
                }
                catch {
                    return {
                        isVerified: false,
                        txConfirmed: true,
                        settlementStatus: 'UNRESOLVED',
                        receipt,
                        reason: 'Destination transaction confirmed on-chain, but expectedRecipient is missing or invalid for token settlement verification.'
                    };
                }
                const expectedToken = typeof params.expectedToken === 'string' ? params.expectedToken.trim() : '';
                const expectedMinStr = params.expectedMinAmountRaw === undefined || params.expectedMinAmountRaw === null
                    ? ''
                    : params.expectedMinAmountRaw.toString().trim();
                if (!expectedToken || !EXACT_POSITIVE_INT_REGEX.test(expectedMinStr)) {
                    return {
                        isVerified: false,
                        txConfirmed: true,
                        settlementStatus: 'UNRESOLVED',
                        receipt,
                        reason: 'Destination transaction confirmed on-chain, but missing required expectedToken or positive expectedMinAmountRaw for token settlement verification.'
                    };
                }
                let resolvedCurrentBlockNumber = params.currentBlockNumber;
                if (resolvedCurrentBlockNumber === undefined) {
                    if (params.provider) {
                        if (typeof params.provider.getBlockNumber === 'function') {
                            try {
                                const bn = await params.provider.getBlockNumber();
                                const parsedBn = typeof bn === 'number' ? bn : (typeof bn === 'string' && bn.trim() !== '' ? Number(bn) : NaN);
                                if (Number.isSafeInteger(parsedBn) && parsedBn >= 0) {
                                    resolvedCurrentBlockNumber = parsedBn;
                                }
                            }
                            catch {
                                resolvedCurrentBlockNumber = undefined;
                            }
                        }
                    }
                    else {
                        try {
                            const bn = await defaultMultiProviderRpcClient.getBlockNumber(destChain.id);
                            if (typeof bn === 'number' && Number.isSafeInteger(bn) && bn >= 0) {
                                resolvedCurrentBlockNumber = bn;
                            }
                        }
                        catch {
                            resolvedCurrentBlockNumber = undefined;
                        }
                    }
                }
                const authResult = verifyAuthDestinationSettlement({
                    destinationChainId: params.destinationChainId,
                    destinationTxHash: params.destinationTxHash,
                    expectedRecipient: safeRecipient,
                    expectedToken,
                    expectedMinAmountRaw: expectedMinStr,
                    expectedSpokePoolOrTarget: params.expectedSpokePoolOrTarget,
                    preBridgeBalanceRaw: params.preBridgeBalanceRaw,
                    currentBalanceRaw: params.currentBalanceRaw,
                    providerStatus: params.providerStatus,
                    providerFillTx: params.providerFillTx,
                    bridgeProvider: params.bridgeProvider,
                    transaction: params.transaction,
                    receipt,
                    currentBlockNumber: resolvedCurrentBlockNumber,
                    requiredConfirmations: params.requiredConfirmations
                });
                if (authResult.settlementStatus === 'DESTINATION_SETTLED' &&
                    authResult.deliveredToExpectedRecipient &&
                    authResult.tokenMatched &&
                    authResult.actualDeliveredAmountRaw &&
                    EXACT_POSITIVE_INT_REGEX.test(authResult.actualDeliveredAmountRaw)) {
                    return {
                        isVerified: true,
                        txConfirmed: true,
                        settlementStatus: 'DESTINATION_SETTLED',
                        receipt,
                        actualDeliveredAmountRaw: authResult.actualDeliveredAmountRaw,
                        evidenceTier: authResult.primaryEvidenceTier
                    };
                }
                return {
                    isVerified: false,
                    txConfirmed: true,
                    settlementStatus: authResult.settlementStatus,
                    receipt,
                    evidenceTier: authResult.primaryEvidenceTier,
                    reason: authResult.conflictReason || authResult.revertReason || `Destination verification failed with status: ${authResult.settlementStatus}`
                };
            }
            catch (err: any) {
                return { isVerified: false, txConfirmed: false, settlementStatus: 'UNRESOLVED', reason: err?.message || 'Destination RPC query failed' };
            }
        }
        return { isVerified: false, txConfirmed: false, settlementStatus: 'UNRESOLVED', reason: `Destination settlement verification unsupported for environment: ${destChain.executionEnvironment}` };
    }
}
export const defaultCrossChainTracker = new CrossChainTracker();
