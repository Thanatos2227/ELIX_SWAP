import { PersistentIntent, PersistentExecutionStep, PersistentProviderOrder, PersistentSettlement, SettlementState, ExecutionPlan, ExecutionPlanStep, PersistentTransaction, WorkerLease, TransactionLifecycleState } from '@elis/types';
import { InvalidStateTransitionError } from '@elis/contracts';

export interface TransactionAsyncStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, callback: () => R): R;
}

/**
 * Resolves Node's AsyncLocalStorage without static `node:async_hooks` imports so
 * browser bundles aliasing `@elis/execution` continue compiling cleanly.
 */
export function createTransactionAsyncStorage<T>(): TransactionAsyncStorage<T> | null {
    if (typeof window !== 'undefined' || typeof document !== 'undefined') {
        return null;
    }
    const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
    if (!isNode) {
        return null;
    }
    try {
        if (typeof (process as any).getBuiltinModule === 'function') {
            const mod = (process as any).getBuiltinModule('node:async_hooks');
            if (mod?.AsyncLocalStorage) {
                return new mod.AsyncLocalStorage() as TransactionAsyncStorage<T>;
            }
        }
        const nodeRequire = (globalThis as any).require || (typeof require !== 'undefined' ? require : undefined);
        if (typeof nodeRequire === 'function') {
            const mod = nodeRequire('node:async_hooks');
            if (mod?.AsyncLocalStorage) {
                return new mod.AsyncLocalStorage() as TransactionAsyncStorage<T>;
            }
        }
        const modulePkg = (process as any).getBuiltinModule?.('node:module') || (nodeRequire ? nodeRequire('node:module') : undefined);
        if (modulePkg?.createRequire) {
            const req = modulePkg.createRequire(process.cwd() + '/index.js');
            const mod = req('node:async_hooks');
            if (mod?.AsyncLocalStorage) {
                return new mod.AsyncLocalStorage() as TransactionAsyncStorage<T>;
            }
        }
    } catch {
        // Fallback for non-Node or restricted runtimes lacking async_hooks
    }
    return null;
}

/**
 * Reports rollback failure separately while preserving original error identity and message.
 */
export function attachRollbackFailure(originalError: unknown, rollbackError: unknown): void {
    console.error('[Repository] Transaction rollback failed after transaction error:', {
        originalError,
        rollbackError
    });
    if (originalError !== null && typeof originalError === 'object' && Object.isExtensible(originalError)) {
        try {
            (originalError as any).rollbackFailed = true;
            (originalError as any).rollbackError = rollbackError;
        } catch {
            // Ignore non-writable error fields
        }
    }
}

function cloneRepoValue<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (value instanceof Date) {
        return new Date(value.getTime()) as unknown as T;
    }
    if (Array.isArray(value)) {
        return value.map((item) => cloneRepoValue(item)) as unknown as T;
    }
    if (value instanceof Map) {
        const cloned = new Map();
        value.forEach((v, k) => cloned.set(cloneRepoValue(k), cloneRepoValue(v)));
        return cloned as unknown as T;
    }
    if (value instanceof Set) {
        const cloned = new Set();
        value.forEach((v) => cloned.add(cloneRepoValue(v)));
        return cloned as unknown as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = cloneRepoValue(v);
    }
    return out as T;
}
export const VALID_TRANSACTION_STATE_TRANSITIONS: Record<TransactionLifecycleState, TransactionLifecycleState[]> = {
    CREATED: ['PREFLIGHTING', 'PREFLIGHT_FAILED'],
    PREFLIGHTING: ['PREFLIGHT_PASSED', 'PREFLIGHT_FAILED'],
    PREFLIGHT_PASSED: ['READY_TO_BROADCAST', 'PREFLIGHT_FAILED'],
    READY_TO_BROADCAST: ['BROADCASTING', 'BROADCAST_FAILED'],
    BROADCASTING: ['BROADCAST_CONFIRMED', 'BROADCAST_FAILED', 'BROADCAST_UNCERTAIN'],
    BROADCAST_UNCERTAIN: ['BROADCAST_CONFIRMED', 'CONFIRMED', 'RECOVERY_REQUIRED', 'BROADCAST_FAILED', 'REVERTED'],
    BROADCAST_CONFIRMED: ['CONFIRMING', 'CONFIRMED', 'REVERTED', 'RECOVERY_REQUIRED'],
    CONFIRMING: ['CONFIRMED', 'REVERTED', 'DROPPED', 'EXPIRED', 'RECOVERY_REQUIRED'],
    CONFIRMED: [],
    PREFLIGHT_FAILED: ['PREFLIGHTING'],
    BROADCAST_FAILED: ['READY_TO_BROADCAST', 'PREFLIGHTING'],
    REVERTED: [],
    DROPPED: ['RECOVERY_REQUIRED'],
    EXPIRED: ['RECOVERY_REQUIRED'],
    RECOVERY_REQUIRED: ['BROADCAST_CONFIRMED', 'CONFIRMED', 'BROADCAST_FAILED', 'REVERTED']
};
export const TERMINAL_TRANSACTION_LIFECYCLE_STATES: Set<TransactionLifecycleState> = new Set(['CONFIRMED', 'REVERTED']);
export function validateTransactionStateTransition(fromState: TransactionLifecycleState, toState: TransactionLifecycleState): void {
    if (fromState === toState)
        return;
    if (TERMINAL_TRANSACTION_LIFECYCLE_STATES.has(fromState)) {
        throw new InvalidStateTransitionError(fromState, toState, 'Transaction');
    }
    const allowed = VALID_TRANSACTION_STATE_TRANSITIONS[fromState] || [];
    if (!allowed.includes(toState)) {
        throw new InvalidStateTransitionError(fromState, toState, 'Transaction');
    }
}
export const VALID_PLAN_STATUS_TRANSITIONS: Record<string, string[]> = {
    IDLE: ['EXECUTING', 'PAUSED', 'COMPLETED', 'FAILED'],
    EXECUTING: ['PAUSED', 'COMPLETED', 'FAILED'],
    PAUSED: ['EXECUTING', 'FAILED'],
    COMPLETED: [],
    FAILED: []
};
export const TERMINAL_PLAN_STATUSES: Set<string> = new Set(['COMPLETED', 'FAILED']);
export function validatePlanStatusTransition(fromState: string, toState: string): void {
    if (fromState === toState)
        return;
    if (TERMINAL_PLAN_STATUSES.has(fromState)) {
        throw new InvalidStateTransitionError(fromState, toState, 'ExecutionPlan');
    }
    const allowed = VALID_PLAN_STATUS_TRANSITIONS[fromState] || [];
    if (!allowed.includes(toState)) {
        throw new InvalidStateTransitionError(fromState, toState, 'ExecutionPlan');
    }
}
export const VALID_STEP_STATUS_TRANSITIONS: Record<string, string[]> = {
    NOT_STARTED: ['PENDING', 'ACTIVE', 'SIMULATING', 'SIGNING', 'SUBMITTED', 'CONFIRMING', 'SUCCESS', 'SKIPPED', 'FAILED', 'ERROR'],
    IDLE: ['PENDING', 'ACTIVE', 'SIMULATING', 'SIGNING', 'SUBMITTED', 'CONFIRMING', 'SUCCESS', 'SKIPPED', 'FAILED', 'ERROR'],
    PENDING: ['ACTIVE', 'SIMULATING', 'SIGNING', 'SUBMITTED', 'CONFIRMING', 'SUCCESS', 'SKIPPED', 'FAILED', 'ERROR'],
    ACTIVE: ['SIMULATING', 'SIGNING', 'SUBMITTED', 'CONFIRMING', 'SUCCESS', 'SKIPPED', 'FAILED', 'ERROR'],
    SIMULATING: ['ACTIVE', 'SIGNING', 'SUBMITTED', 'CONFIRMING', 'SUCCESS', 'FAILED', 'SKIPPED', 'ERROR'],
    SIGNING: ['ACTIVE', 'SUBMITTED', 'CONFIRMING', 'SUCCESS', 'FAILED', 'SKIPPED', 'ERROR'],
    SUBMITTED: ['CONFIRMING', 'SUCCESS', 'FAILED', 'ERROR'],
    CONFIRMING: ['SUCCESS', 'FAILED', 'ERROR'],
    SUCCESS: [],
    FAILED: [],
    SKIPPED: [],
    ERROR: []
};
export const TERMINAL_STEP_STATUSES: Set<string> = new Set(['SUCCESS', 'FAILED', 'SKIPPED', 'ERROR']);
export function validateStepStatusTransition(fromState: string, toState: string): void {
    if (fromState === toState)
        return;
    if (TERMINAL_STEP_STATUSES.has(fromState)) {
        throw new InvalidStateTransitionError(fromState, toState, 'ExecutionPlanStep');
    }
    const allowed = VALID_STEP_STATUS_TRANSITIONS[fromState] || [];
    if (!allowed.includes(toState)) {
        throw new InvalidStateTransitionError(fromState, toState, 'ExecutionPlanStep');
    }
}
export const VALID_SETTLEMENT_STATE_TRANSITIONS: Record<SettlementState, SettlementState[]> = {
    CREATED: ['SIGNED', 'SUBMITTED', 'FULFILLING', 'CANCELLED', 'EXPIRED'],
    SIGNED: ['SUBMITTED', 'CANCELLED', 'EXPIRED'],
    SUBMITTED: ['ACCEPTED', 'REJECTED', 'FAILED', 'EXPIRED', 'FULFILLING', 'SETTLED'],
    ACCEPTED: ['FULFILLING', 'FAILED', 'REFUND_PENDING'],
    FULFILLING: ['FULFILLING', 'DESTINATION_FILLED', 'FAILED', 'REFUND_PENDING', 'SETTLED', 'TRACKING_TIMEOUT', 'TRACKING_UNAVAILABLE'],
    DESTINATION_FILLED: ['VERIFIED', 'SETTLING', 'SETTLED', 'FAILED', 'REFUND_PENDING'],
    VERIFIED: ['SETTLING', 'SETTLED', 'FAILED', 'REFUND_PENDING'],
    SETTLING: ['SETTLED', 'FAILED'],
    SETTLED: [],
    FAILED: ['REFUND_PENDING', 'REFUNDED'],
    REFUND_PENDING: ['REFUNDED'],
    REFUNDED: [],
    CANCELLED: [],
    EXPIRED: ['REFUND_PENDING', 'REFUNDED'],
    REJECTED: ['REFUND_PENDING', 'REFUNDED'],
    TRACKING_TIMEOUT: ['FULFILLING', 'DESTINATION_FILLED', 'SETTLED', 'FAILED', 'REFUND_PENDING', 'REFUNDED'],
    TRACKING_UNAVAILABLE: ['FULFILLING', 'DESTINATION_FILLED', 'SETTLED', 'FAILED', 'REFUND_PENDING', 'REFUNDED']
};
export const TERMINAL_SETTLEMENT_STATES: Set<SettlementState> = new Set(['SETTLED', 'REFUNDED', 'CANCELLED']);
export function validateSettlementStateTransition(fromState: SettlementState, toState: SettlementState): void {
    if (fromState === toState)
        return;
    if (TERMINAL_SETTLEMENT_STATES.has(fromState)) {
        throw new InvalidStateTransitionError(fromState, toState, 'SettlementIntent');
    }
    const allowed = VALID_SETTLEMENT_STATE_TRANSITIONS[fromState] || [];
    if (!allowed.includes(toState)) {
        throw new InvalidStateTransitionError(fromState, toState, 'SettlementIntent');
    }
}
export interface CrossChainStateRepository {
    saveExecutionPlan(plan: ExecutionPlan): Promise<void>;
    getExecutionPlan(planId: string): Promise<ExecutionPlan | null>;
    updateExecutionPlan(planId: string, updates: Partial<ExecutionPlan>): Promise<ExecutionPlan>;
    listActiveExecutionPlans(): Promise<ExecutionPlan[]>;
    savePlanStep(planId: string, step: ExecutionPlanStep): Promise<void>;
    getPlanStep(planId: string, stepId: string): Promise<ExecutionPlanStep | null>;
    getPlanSteps(planId: string): Promise<ExecutionPlanStep[]>;
    updatePlanStep(planId: string, stepId: string, updates: Partial<ExecutionPlanStep>): Promise<ExecutionPlanStep>;
    createTransaction(tx: PersistentTransaction): Promise<void>;
    getTransaction(transactionId: string): Promise<PersistentTransaction | null>;
    getTransactionByTxHash(txHash: string): Promise<PersistentTransaction | null>;
    getTransactionsForStep(planId: string, stepId: string): Promise<PersistentTransaction[]>;
    updateTransaction(transactionId: string, updates: Partial<PersistentTransaction>): Promise<PersistentTransaction>;
    listUncertainTransactions(): Promise<PersistentTransaction[]>;
    acquireLease(resourceId: string, workerId: string, durationMs: number): Promise<boolean>;
    renewLease(resourceId: string, workerId: string, durationMs: number): Promise<boolean>;
    releaseLease(resourceId: string, workerId: string): Promise<void>;
    getLease(resourceId: string): Promise<WorkerLease | null>;
    listExpiredLeases(): Promise<WorkerLease[]>;
    createIntent(intent: PersistentIntent): Promise<void>;
    getIntent(intentId: string): Promise<PersistentIntent | null>;
    updateIntent(intentId: string, updates: Partial<PersistentIntent>): Promise<PersistentIntent>;
    listPendingIntents(): Promise<PersistentIntent[]>;
    listRecoverableIntents(): Promise<PersistentIntent[]>;
    claimIntentLease(intentId: string, workerId: string, leaseDurationMs: number): Promise<boolean>;
    releaseIntentLease(intentId: string, workerId: string): Promise<void>;
    createStep(step: PersistentExecutionStep): Promise<void>;
    getStep(stepId: string): Promise<PersistentExecutionStep | null>;
    getStepsForIntent(intentId: string): Promise<PersistentExecutionStep[]>;
    updateStep(stepId: string, updates: Partial<PersistentExecutionStep>): Promise<PersistentExecutionStep>;
    createProviderOrder(order: PersistentProviderOrder): Promise<void>;
    getProviderOrder(orderId: string): Promise<PersistentProviderOrder | null>;
    getProviderOrderBySourceTx(sourceTxHash: string): Promise<PersistentProviderOrder | null>;
    updateProviderOrder(orderId: string, updates: Partial<PersistentProviderOrder>): Promise<PersistentProviderOrder>;
    listActiveProviderOrders(): Promise<PersistentProviderOrder[]>;
    recordSettlement(settlement: PersistentSettlement): Promise<void>;
    getSettlement(intentId: string): Promise<PersistentSettlement | null>;
    atomicRecordSourceSubmission(params: {
        intentId: string;
        stepId: string;
        sourceTxHash: string;
        providerOrderId: string;
        order: PersistentProviderOrder;
    }): Promise<void>;
    runInTransaction?<T>(fn: () => Promise<T>): Promise<T>;
    clearAll(): Promise<void>;
}
export interface RepositoryTransactionFrame {
    rootTxId: symbol;
    rootFrame: RepositoryTransactionFrame;
    parentFrame: RepositoryTransactionFrame | null;
    depth: number;
    active: boolean;
    activeChildCount: number;
    childQueue: Promise<void>;
}

export interface TransactionLifecycleHooks<TState> {
    beginRoot(): TState;
    commitRoot(state: TState): void;
    rollbackRoot(state: TState): void;
    beginNested(depth: number): TState;
    commitNested(state: TState): void;
    rollbackNested(state: TState): void;
}

/**
 * Shared transaction & operation gate coordinator ensuring every repository
 * operation shares the same AsyncLocalStorage context and `txQueue` serialization.
 */
export class RepositoryTransactionCoordinator {
    private txQueue: Promise<void> = Promise.resolve();
    private readonly txContext = createTransactionAsyncStorage<RepositoryTransactionFrame>();
    private activeRootTxId: symbol | null = null;
    private readonly repoLabel: string;

    constructor(repoLabel: string) {
        this.repoLabel = repoLabel;
    }

    private isFrameChainActive(frame: RepositoryTransactionFrame): boolean {
        if (frame.rootTxId !== this.activeRootTxId) {
            return false;
        }
        const expectedRootFrame = frame.rootFrame;
        if (
            !expectedRootFrame ||
            expectedRootFrame.parentFrame !== null ||
            expectedRootFrame.depth !== 0 ||
            !expectedRootFrame.active
        ) {
            return false;
        }
        if (!Number.isInteger(frame.depth) || frame.depth < 0) {
            return false;
        }

        const visited = new Set<RepositoryTransactionFrame>();
        let current: RepositoryTransactionFrame | null = frame;
        let expectedDepth = frame.depth;
        let terminalFrame: RepositoryTransactionFrame | null = null;

        while (current !== null) {
            if (visited.has(current)) {
                return false;
            }
            visited.add(current);
            if (
                !current.active ||
                current.rootTxId !== frame.rootTxId ||
                current.rootFrame !== expectedRootFrame ||
                current.depth !== expectedDepth
            ) {
                return false;
            }
            terminalFrame = current;
            current = current.parentFrame;
            expectedDepth -= 1;
        }

        return terminalFrame === expectedRootFrame && expectedDepth === -1;
    }

    public async withOperation<T>(mode: 'read' | 'write', fn: () => Promise<T> | T): Promise<T> {
        const frame = this.txContext?.getStore();
        if (frame) {
            if (!this.isFrameChainActive(frame)) {
                throw new Error(`[${this.repoLabel}] Rejected ${mode} operation in stale or completed transaction context`);
            }
            return await fn();
        }
        if (!this.txContext && this.activeRootTxId !== null) {
            throw new Error(
                `[${this.repoLabel}] Rejected ${mode} operation: transaction ownership cannot be established while another transaction is active without AsyncLocalStorage`
            );
        }
        const prev = this.txQueue;
        let release!: () => void;
        this.txQueue = new Promise<void>((res) => { release = res; });
        try {
            await prev;
            return await fn();
        } finally {
            release();
        }
    }

    public async runInTransaction<T, TState>(
        hooks: TransactionLifecycleHooks<TState>,
        fn: () => Promise<T>
    ): Promise<T> {
        const parentFrame = this.txContext?.getStore();
        if (!this.txContext && this.activeRootTxId !== null) {
            throw new Error(
                `[${this.repoLabel}] Rejected nested or concurrent transaction: transaction ownership and parent/child isolation require AsyncLocalStorage`
            );
        }
        if (parentFrame !== undefined) {
            if (!this.isFrameChainActive(parentFrame)) {
                throw new Error(`[${this.repoLabel}] Rejected transaction start in stale or completed transaction context`);
            }
            parentFrame.activeChildCount += 1;
            const prevChild = parentFrame.childQueue;
            let releaseChild!: () => void;
            parentFrame.childQueue = new Promise<void>((res) => { releaseChild = res; });
            let childFrame: RepositoryTransactionFrame | null = null;
            try {
                await prevChild;
                if (!this.isFrameChainActive(parentFrame)) {
                    throw new Error(`[${this.repoLabel}] Nested transaction rejected after parent transaction closed`);
                }
                const activeChildFrame: RepositoryTransactionFrame = {
                    rootTxId: parentFrame.rootTxId,
                    rootFrame: parentFrame.rootFrame,
                    parentFrame,
                    depth: parentFrame.depth + 1,
                    active: true,
                    activeChildCount: 0,
                    childQueue: Promise.resolve()
                };
                childFrame = activeChildFrame;
                let nestedState: TState | undefined;
                let nestedActive = false;
                try {
                    nestedState = hooks.beginNested(activeChildFrame.depth);
                    nestedActive = true;
                    const result = await (this.txContext ? this.txContext.run(activeChildFrame, fn) : fn());
                    if (activeChildFrame.activeChildCount > 0) {
                        activeChildFrame.active = false;
                        throw new Error(`[${this.repoLabel}] Un-awaited nested transaction remained active when inner transaction resolved; failing closed`);
                    }
                    if (!this.isFrameChainActive(parentFrame)) {
                        activeChildFrame.active = false;
                        throw new Error(`[${this.repoLabel}] Orphaned nested transaction rejected after parent transaction closed`);
                    }
                    hooks.commitNested(nestedState);
                    activeChildFrame.active = false;
                    nestedActive = false;
                    return result;
                } catch (err) {
                    activeChildFrame.active = false;
                    const parentStillValid = this.isFrameChainActive(parentFrame);
                    if (nestedActive && parentStillValid) {
                        try {
                            hooks.rollbackNested(nestedState as TState);
                        } catch (rollbackErr) {
                            attachRollbackFailure(err, rollbackErr);
                        } finally {
                            nestedActive = false;
                        }
                    }
                    throw err;
                } finally {
                    activeChildFrame.active = false;
                }
            } finally {
                if (childFrame) {
                    childFrame.active = false;
                }
                parentFrame.activeChildCount = Math.max(0, parentFrame.activeChildCount - 1);
                releaseChild();
            }
        }

        const prev = this.txQueue;
        let release!: () => void;
        this.txQueue = new Promise<void>((res) => { release = res; });
        try {
            await prev;
            const rootTxId = Symbol('repo-tx');
            const rootFrame: RepositoryTransactionFrame = {
                rootTxId,
                rootFrame: null as unknown as RepositoryTransactionFrame,
                parentFrame: null,
                depth: 0,
                active: true,
                activeChildCount: 0,
                childQueue: Promise.resolve()
            };
            rootFrame.rootFrame = rootFrame;
            let rootState: TState | undefined;
            let rootActive = false;
            this.activeRootTxId = rootTxId;
            try {
                rootState = hooks.beginRoot();
                rootActive = true;
                const result = await (this.txContext ? this.txContext.run(rootFrame, fn) : fn());
                if (rootFrame.activeChildCount > 0) {
                    rootFrame.active = false;
                    throw new Error(`[${this.repoLabel}] Un-awaited nested transaction remained active when root transaction resolved; failing closed and rolling back`);
                }
                hooks.commitRoot(rootState);
                rootFrame.active = false;
                rootActive = false;
                return result;
            } catch (err) {
                rootFrame.active = false;
                if (rootActive) {
                    try {
                        hooks.rollbackRoot(rootState as TState);
                    } catch (rollbackErr) {
                        attachRollbackFailure(err, rollbackErr);
                    } finally {
                        rootActive = false;
                    }
                }
                throw err;
            } finally {
                rootFrame.active = false;
                if (this.activeRootTxId === rootTxId) {
                    this.activeRootTxId = null;
                }
            }
        } finally {
            release();
        }
    }
}

interface InMemoryRepositorySnapshot {
    plans: Map<string, ExecutionPlan>;
    planSteps: Map<string, Map<string, ExecutionPlanStep>>;
    transactions: Map<string, PersistentTransaction>;
    leases: Map<string, WorkerLease>;
    intents: Map<string, PersistentIntent>;
    steps: Map<string, PersistentExecutionStep>;
    providerOrders: Map<string, PersistentProviderOrder>;
    settlements: Map<string, PersistentSettlement>;
    nonces: Set<string>;
}

export class InMemoryCrossChainStateRepository implements CrossChainStateRepository {
    private plans: Map<string, ExecutionPlan> = new Map();
    private planSteps: Map<string, Map<string, ExecutionPlanStep>> = new Map();
    private transactions: Map<string, PersistentTransaction> = new Map();
    private leases: Map<string, WorkerLease> = new Map();
    private intents: Map<string, PersistentIntent> = new Map();
    private steps: Map<string, PersistentExecutionStep> = new Map();
    private providerOrders: Map<string, PersistentProviderOrder> = new Map();
    private settlements: Map<string, PersistentSettlement> = new Map();
    private nonces: Set<string> = new Set();
    private readonly txCoordinator = new RepositoryTransactionCoordinator('InMemoryRepo');

    private captureSnapshot(): InMemoryRepositorySnapshot {
        const planSteps = new Map<string, Map<string, ExecutionPlanStep>>();
        this.planSteps.forEach((stepMap, planId) => {
            const inner = new Map<string, ExecutionPlanStep>();
            stepMap.forEach((step, stepId) => inner.set(stepId, cloneRepoValue(step)));
            planSteps.set(planId, inner);
        });
        return {
            plans: new Map(Array.from(this.plans.entries(), ([k, v]) => [k, cloneRepoValue(v)])),
            planSteps,
            transactions: new Map(Array.from(this.transactions.entries(), ([k, v]) => [k, cloneRepoValue(v)])),
            leases: new Map(Array.from(this.leases.entries(), ([k, v]) => [k, cloneRepoValue(v)])),
            intents: new Map(Array.from(this.intents.entries(), ([k, v]) => [k, cloneRepoValue(v)])),
            steps: new Map(Array.from(this.steps.entries(), ([k, v]) => [k, cloneRepoValue(v)])),
            providerOrders: new Map(Array.from(this.providerOrders.entries(), ([k, v]) => [k, cloneRepoValue(v)])),
            settlements: new Map(Array.from(this.settlements.entries(), ([k, v]) => [k, cloneRepoValue(v)])),
            nonces: new Set(this.nonces)
        };
    }

    private restoreSnapshot(snap: InMemoryRepositorySnapshot): void {
        this.plans = snap.plans;
        this.planSteps = snap.planSteps;
        this.transactions = snap.transactions;
        this.leases = snap.leases;
        this.intents = snap.intents;
        this.steps = snap.steps;
        this.providerOrders = snap.providerOrders;
        this.settlements = snap.settlements;
        this.nonces = snap.nonces;
    }

    public async runInTransaction<T>(fn: () => Promise<T>): Promise<T> {
        return this.txCoordinator.runInTransaction<T, InMemoryRepositorySnapshot>(
            {
                beginRoot: () => this.captureSnapshot(),
                commitRoot: () => { /* State is already live upon clean root completion */ },
                rollbackRoot: (snap) => this.restoreSnapshot(snap),
                beginNested: () => this.captureSnapshot(),
                commitNested: () => { /* Nested snapshot merges into parent live maps */ },
                rollbackNested: (subSnap) => this.restoreSnapshot(subSnap)
            },
            fn
        );
    }

    private getExecutionPlanCore(planId: string): ExecutionPlan | null {
        const plan = this.plans.get(planId);
        if (!plan)
            return null;
        const stepMap = this.planSteps.get(planId);
        const steps = stepMap
            ? Array.from(stepMap.values()).map((s) => cloneRepoValue(s))
            : cloneRepoValue(plan.steps);
        return {
            ...cloneRepoValue(plan),
            steps
        };
    }

    public async saveExecutionPlan(plan: ExecutionPlan): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            if (this.plans.has(plan.planId)) {
                throw new Error(`[InMemoryRepo] Duplicate ExecutionPlan ID: ${plan.planId}`);
            }
            const clonedPlan: ExecutionPlan = cloneRepoValue(plan);
            this.plans.set(plan.planId, clonedPlan);
            const stepMap = new Map<string, ExecutionPlanStep>();
            for (const step of plan.steps) {
                stepMap.set(step.id, cloneRepoValue(step));
            }
            this.planSteps.set(plan.planId, stepMap);
        });
    }
    public async getExecutionPlan(planId: string): Promise<ExecutionPlan | null> {
        return this.txCoordinator.withOperation('read', () => this.getExecutionPlanCore(planId));
    }
    public async updateExecutionPlan(planId: string, updates: Partial<ExecutionPlan>): Promise<ExecutionPlan> {
        return this.txCoordinator.withOperation('write', () => {
            const existing = this.plans.get(planId);
            if (!existing) {
                throw new Error(`[InMemoryRepo] ExecutionPlan ${planId} not found`);
            }
            if (updates.overallStatus && updates.overallStatus !== existing.overallStatus) {
                validatePlanStatusTransition(existing.overallStatus, updates.overallStatus);
            }
            const updated: ExecutionPlan = cloneRepoValue({
                ...existing,
                ...updates
            });
            this.plans.set(planId, updated);
            return cloneRepoValue(updated);
        });
    }
    public async listActiveExecutionPlans(): Promise<ExecutionPlan[]> {
        return this.txCoordinator.withOperation('read', () => {
            const activePlans: ExecutionPlan[] = [];
            for (const plan of this.plans.values()) {
                const fullPlan = this.getExecutionPlanCore(plan.planId);
                if (fullPlan) {
                    const isComplete = fullPlan.steps.every((s) => s.status === 'SUCCESS');
                    const isFailed = fullPlan.steps.some((s) => s.status === 'FAILED');
                    if (!isComplete && !isFailed) {
                        activePlans.push(fullPlan);
                    }
                }
            }
            return activePlans;
        });
    }
    public async savePlanStep(planId: string, step: ExecutionPlanStep): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            let stepMap = this.planSteps.get(planId);
            if (!stepMap) {
                stepMap = new Map();
                this.planSteps.set(planId, stepMap);
            }
            stepMap.set(step.id, cloneRepoValue(step));
        });
    }
    public async getPlanStep(planId: string, stepId: string): Promise<ExecutionPlanStep | null> {
        return this.txCoordinator.withOperation('read', () => {
            const stepMap = this.planSteps.get(planId);
            if (!stepMap)
                return null;
            const step = stepMap.get(stepId);
            return step ? cloneRepoValue(step) : null;
        });
    }
    public async getPlanSteps(planId: string): Promise<ExecutionPlanStep[]> {
        return this.txCoordinator.withOperation('read', () => {
            const stepMap = this.planSteps.get(planId);
            if (!stepMap)
                return [];
            return Array.from(stepMap.values()).map((s) => cloneRepoValue(s));
        });
    }
    public async updatePlanStep(planId: string, stepId: string, updates: Partial<ExecutionPlanStep>): Promise<ExecutionPlanStep> {
        return this.txCoordinator.withOperation('write', () => {
            const stepMap = this.planSteps.get(planId);
            if (!stepMap) {
                throw new Error(`[InMemoryRepo] Plan steps for ${planId} not found`);
            }
            const existing = stepMap.get(stepId);
            if (!existing) {
                throw new Error(`[InMemoryRepo] Step ${stepId} not found in plan ${planId}`);
            }
            if (updates.status && updates.status !== existing.status) {
                validateStepStatusTransition(existing.status, updates.status);
            }
            const updated: ExecutionPlanStep = cloneRepoValue({
                ...existing,
                ...updates
            });
            stepMap.set(stepId, updated);
            return cloneRepoValue(updated);
        });
    }
    public async createTransaction(tx: PersistentTransaction): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            if (this.transactions.has(tx.transactionId)) {
                throw new Error(`[InMemoryRepo] Duplicate transaction ID: ${tx.transactionId}`);
            }
            if (tx.state === 'CREATED' || tx.state === 'PREFLIGHTING' || tx.state === 'PREFLIGHT_PASSED' || tx.state === 'READY_TO_BROADCAST') {
                if (tx.txHash) {
                    throw new Error(`[InMemoryRepo] Critical: txHash must remain undefined/null prior to genuine broadcast (found: "${tx.txHash}")`);
                }
            }
            this.transactions.set(tx.transactionId, cloneRepoValue({
                ...tx,
                createdAt: tx.createdAt || Date.now()
            }));
        });
    }
    public async getTransaction(transactionId: string): Promise<PersistentTransaction | null> {
        return this.txCoordinator.withOperation('read', () => {
            const tx = this.transactions.get(transactionId);
            return tx ? cloneRepoValue(tx) : null;
        });
    }
    public async getTransactionByTxHash(txHash: string): Promise<PersistentTransaction | null> {
        return this.txCoordinator.withOperation('read', () => {
            const lower = txHash.toLowerCase();
            for (const tx of this.transactions.values()) {
                if (tx.txHash && tx.txHash.toLowerCase() === lower) {
                    return cloneRepoValue(tx);
                }
            }
            return null;
        });
    }
    public async getTransactionsForStep(planId: string, stepId: string): Promise<PersistentTransaction[]> {
        return this.txCoordinator.withOperation('read', () =>
            Array.from(this.transactions.values())
                .filter((t) => t.planId === planId && t.stepId === stepId)
                .sort((a, b) => a.createdAt - b.createdAt)
                .map((t) => cloneRepoValue(t))
        );
    }
    public async updateTransaction(transactionId: string, updates: Partial<PersistentTransaction>): Promise<PersistentTransaction> {
        return this.txCoordinator.withOperation('write', () => {
            const existing = this.transactions.get(transactionId);
            if (!existing) {
                throw new Error(`[InMemoryRepo] Transaction ${transactionId} not found`);
            }
            if (updates.state && updates.state !== existing.state) {
                validateTransactionStateTransition(existing.state, updates.state);
            }
            const updated: PersistentTransaction = cloneRepoValue({
                ...existing,
                ...updates
            });
            this.transactions.set(transactionId, updated);
            return cloneRepoValue(updated);
        });
    }
    public async listUncertainTransactions(): Promise<PersistentTransaction[]> {
        return this.txCoordinator.withOperation('read', () =>
            Array.from(this.transactions.values())
                .filter((t) => t.state === 'BROADCAST_UNCERTAIN' || t.state === 'RECOVERY_REQUIRED')
                .map((t) => cloneRepoValue(t))
        );
    }
    public async acquireLease(resourceId: string, workerId: string, durationMs: number): Promise<boolean> {
        return this.txCoordinator.withOperation('write', () => {
            const now = Date.now();
            const existing = this.leases.get(resourceId);
            if (existing && existing.expiresAt > now && existing.workerId !== workerId) {
                return false;
            }
            const lease: WorkerLease = {
                resourceId,
                workerId,
                acquiredAt: existing && existing.workerId === workerId ? existing.acquiredAt : now,
                expiresAt: now + durationMs,
                renewedAt: now
            };
            this.leases.set(resourceId, lease);
            return true;
        });
    }
    public async renewLease(resourceId: string, workerId: string, durationMs: number): Promise<boolean> {
        return this.txCoordinator.withOperation('write', () => {
            const now = Date.now();
            const existing = this.leases.get(resourceId);
            if (!existing || existing.workerId !== workerId || existing.expiresAt <= now) {
                return false;
            }
            const updated: WorkerLease = {
                ...existing,
                expiresAt: now + durationMs,
                renewedAt: now
            };
            this.leases.set(resourceId, updated);
            return true;
        });
    }
    public async releaseLease(resourceId: string, workerId: string): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            const existing = this.leases.get(resourceId);
            if (existing && existing.workerId === workerId) {
                this.leases.delete(resourceId);
            }
        });
    }
    public async getLease(resourceId: string): Promise<WorkerLease | null> {
        return this.txCoordinator.withOperation('read', () => {
            const lease = this.leases.get(resourceId);
            return lease ? cloneRepoValue(lease) : null;
        });
    }
    public async listExpiredLeases(): Promise<WorkerLease[]> {
        return this.txCoordinator.withOperation('read', () => {
            const now = Date.now();
            return Array.from(this.leases.values())
                .filter((l) => l.expiresAt <= now)
                .map((l) => cloneRepoValue(l));
        });
    }
    public async createIntent(intent: PersistentIntent): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            const nonceKey = `${intent.userAddress.toLowerCase()}:${intent.sourceChainId}:${intent.destinationChainId}:${intent.nonce}`;
            if (this.nonces.has(nonceKey)) {
                throw new Error(`[InMemoryRepo] Nonce replay detected for ${intent.userAddress} (nonce: ${intent.nonce})`);
            }
            if (this.intents.has(intent.intentId)) {
                throw new Error(`[InMemoryRepo] Duplicate intent ID: ${intent.intentId}`);
            }
            this.nonces.add(nonceKey);
            this.intents.set(intent.intentId, cloneRepoValue({
                ...intent,
                createdAt: intent.createdAt || Date.now(),
                updatedAt: intent.updatedAt || Date.now()
            }));
        });
    }
    public async getIntent(intentId: string): Promise<PersistentIntent | null> {
        return this.txCoordinator.withOperation('read', () => {
            const item = this.intents.get(intentId);
            return item ? cloneRepoValue(item) : null;
        });
    }
    public async updateIntent(intentId: string, updates: Partial<PersistentIntent>): Promise<PersistentIntent> {
        return this.txCoordinator.withOperation('write', () => {
            const existing = this.intents.get(intentId);
            if (!existing) {
                throw new Error(`[InMemoryRepo] Intent ${intentId} not found`);
            }
            if (updates.status && updates.status !== existing.status) {
                validateSettlementStateTransition(existing.status, updates.status);
            }
            const updated: PersistentIntent = cloneRepoValue({
                ...existing,
                ...updates,
                updatedAt: Date.now()
            });
            this.intents.set(intentId, updated);
            return cloneRepoValue(updated);
        });
    }
    public async listPendingIntents(): Promise<PersistentIntent[]> {
        return this.txCoordinator.withOperation('read', () => {
            const pendingStates: SettlementState[] = ['CREATED', 'SIGNED', 'SUBMITTED', 'ACCEPTED', 'FULFILLING'];
            return Array.from(this.intents.values())
                .filter((i) => pendingStates.includes(i.status))
                .map((i) => cloneRepoValue(i));
        });
    }
    public async listRecoverableIntents(): Promise<PersistentIntent[]> {
        return this.txCoordinator.withOperation('read', () => {
            const terminalStates: SettlementState[] = ['SETTLED', 'FAILED', 'REFUNDED', 'CANCELLED'];
            return Array.from(this.intents.values())
                .filter((i) => !terminalStates.includes(i.status))
                .map((i) => cloneRepoValue(i));
        });
    }
    public async claimIntentLease(intentId: string, workerId: string, leaseDurationMs: number): Promise<boolean> {
        return this.txCoordinator.withOperation('write', () => {
            const existing = this.intents.get(intentId);
            if (!existing)
                return false;
            const now = Date.now();
            if (existing.leaseOwner && existing.leaseExpiresAt && existing.leaseExpiresAt > now && existing.leaseOwner !== workerId) {
                return false;
            }
            const updated: PersistentIntent = {
                ...cloneRepoValue(existing),
                leaseOwner: workerId,
                leaseExpiresAt: now + leaseDurationMs,
                updatedAt: now
            };
            this.intents.set(intentId, updated);
            return true;
        });
    }
    public async releaseIntentLease(intentId: string, workerId: string): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            const existing = this.intents.get(intentId);
            if (existing && existing.leaseOwner === workerId) {
                const updated: PersistentIntent = {
                    ...cloneRepoValue(existing),
                    leaseOwner: undefined,
                    leaseExpiresAt: undefined,
                    updatedAt: Date.now()
                };
                this.intents.set(intentId, updated);
            }
        });
    }
    public async createStep(step: PersistentExecutionStep): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            if (this.steps.has(step.stepId)) {
                throw new Error(`[InMemoryRepo] Duplicate step ID: ${step.stepId}`);
            }
            this.steps.set(step.stepId, cloneRepoValue({
                ...step,
                createdAt: step.createdAt || Date.now(),
                updatedAt: step.updatedAt || Date.now()
            }));
        });
    }
    public async getStep(stepId: string): Promise<PersistentExecutionStep | null> {
        return this.txCoordinator.withOperation('read', () => {
            const item = this.steps.get(stepId);
            return item ? cloneRepoValue(item) : null;
        });
    }
    public async getStepsForIntent(intentId: string): Promise<PersistentExecutionStep[]> {
        return this.txCoordinator.withOperation('read', () =>
            Array.from(this.steps.values())
                .filter((s) => s.intentId === intentId)
                .sort((a, b) => a.stepIndex - b.stepIndex)
                .map((s) => cloneRepoValue(s))
        );
    }
    public async updateStep(stepId: string, updates: Partial<PersistentExecutionStep>): Promise<PersistentExecutionStep> {
        return this.txCoordinator.withOperation('write', () => {
            const existing = this.steps.get(stepId);
            if (!existing) {
                throw new Error(`[InMemoryRepo] Step ${stepId} not found`);
            }
            const updated: PersistentExecutionStep = cloneRepoValue({
                ...existing,
                ...updates,
                updatedAt: Date.now()
            });
            this.steps.set(stepId, updated);
            return cloneRepoValue(updated);
        });
    }
    public async createProviderOrder(order: PersistentProviderOrder): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            if (this.providerOrders.has(order.orderId)) {
                throw new Error(`[InMemoryRepo] Duplicate provider order ID: ${order.orderId}`);
            }
            this.providerOrders.set(order.orderId, cloneRepoValue({
                ...order,
                createdAt: order.createdAt || Date.now(),
                updatedAt: order.updatedAt || Date.now()
            }));
        });
    }
    public async getProviderOrder(orderId: string): Promise<PersistentProviderOrder | null> {
        return this.txCoordinator.withOperation('read', () => {
            const item = this.providerOrders.get(orderId);
            return item ? cloneRepoValue(item) : null;
        });
    }
    public async getProviderOrderBySourceTx(sourceTxHash: string): Promise<PersistentProviderOrder | null> {
        return this.txCoordinator.withOperation('read', () => {
            const item = Array.from(this.providerOrders.values()).find((o) => o.sourceTxHash.toLowerCase() === sourceTxHash.toLowerCase());
            return item ? cloneRepoValue(item) : null;
        });
    }
    public async updateProviderOrder(orderId: string, updates: Partial<PersistentProviderOrder>): Promise<PersistentProviderOrder> {
        return this.txCoordinator.withOperation('write', () => {
            const existing = this.providerOrders.get(orderId);
            if (!existing) {
                throw new Error(`[InMemoryRepo] Provider order ${orderId} not found`);
            }
            const updated: PersistentProviderOrder = cloneRepoValue({
                ...existing,
                ...updates,
                updatedAt: Date.now()
            });
            this.providerOrders.set(orderId, updated);
            return cloneRepoValue(updated);
        });
    }
    public async listActiveProviderOrders(): Promise<PersistentProviderOrder[]> {
        return this.txCoordinator.withOperation('read', () => {
            const activeStates: SettlementState[] = ['ACCEPTED', 'FULFILLING', 'DESTINATION_FILLED', 'SETTLING'];
            return Array.from(this.providerOrders.values())
                .filter((o) => activeStates.includes(o.status))
                .map((o) => cloneRepoValue(o));
        });
    }
    public async recordSettlement(settlement: PersistentSettlement): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            this.settlements.set(settlement.intentId, cloneRepoValue(settlement));
        });
    }
    public async getSettlement(intentId: string): Promise<PersistentSettlement | null> {
        return this.txCoordinator.withOperation('read', () => {
            const item = this.settlements.get(intentId);
            return item ? cloneRepoValue(item) : null;
        });
    }
    public async atomicRecordSourceSubmission(params: {
        intentId: string;
        stepId: string;
        sourceTxHash: string;
        providerOrderId: string;
        order: PersistentProviderOrder;
    }): Promise<void> {
        await this.runInTransaction(async () => {
            const { intentId, stepId, sourceTxHash, order } = params;
            const paramOrderId = typeof params.providerOrderId === 'string' ? params.providerOrderId.trim() : '';
            const resolvedOrderId = typeof order?.orderId === 'string' ? order.orderId.trim() : '';
            if (!paramOrderId || !resolvedOrderId || paramOrderId !== resolvedOrderId) {
                throw new Error(
                    `[InMemoryRepo] Provider order ID mismatch: params.providerOrderId (${String(params.providerOrderId)}) does not match order.orderId (${String(order?.orderId)})`
                );
            }
            const now = Date.now();
            const terminalStates: SettlementState[] = ['SETTLED', 'REFUNDED', 'CANCELLED', 'FAILED'];
            const existingOrder = this.providerOrders.get(order.orderId);
            if (existingOrder && terminalStates.includes(existingOrder.status)) {
                throw new Error(
                    `[InMemoryRepo] Cannot record submission for provider order ${order.orderId}: order is already in terminal status ${existingOrder.status}`
                );
            }
            const existingIntent = this.intents.get(intentId);
            if (!existingIntent || terminalStates.includes(existingIntent.status)) {
                throw new Error(`[InMemoryRepo] Cannot record submission for intent ${intentId}: intent not found or in terminal state`);
            }
            const updatedIntent: PersistentIntent = cloneRepoValue({
                ...existingIntent,
                sourceTxHash,
                status: 'FULFILLING',
                updatedAt: now
            });
            this.intents.set(intentId, updatedIntent);

            const existingStep = this.steps.get(stepId);
            if (existingStep) {
                this.steps.set(stepId, cloneRepoValue({
                    ...existingStep,
                    txHash: sourceTxHash,
                    status: 'ACTIVE',
                    updatedAt: now
                }));
            }

            this.providerOrders.set(order.orderId, cloneRepoValue({
                ...order,
                sourceTxHash,
                status: 'FULFILLING',
                errorMessage: undefined,
                createdAt: existingOrder ? existingOrder.createdAt : (order.createdAt || now),
                updatedAt: now
            }));
        });
    }
    public async clearAll(): Promise<void> {
        return this.txCoordinator.withOperation('write', () => {
            this.plans.clear();
            this.planSteps.clear();
            this.transactions.clear();
            this.leases.clear();
            this.intents.clear();
            this.steps.clear();
            this.providerOrders.clear();
            this.settlements.clear();
            this.nonces.clear();
        });
    }
}
export const defaultInMemoryRepository = new InMemoryCrossChainStateRepository();
