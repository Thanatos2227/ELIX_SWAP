import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { keccak256, toUtf8Bytes } from 'ethers';
import {
    AuthorizationBoundaryBreachError,
    InsufficientNativeReserveError,
    SecurityPolicyViolationError,
    validateEvmAddress,
    ZERO_ADDRESS
} from '@elis/contracts';
import {
    resolveDefaultDurableReplayStore,
    SingleUseReplayStore
} from '../security/durableReplayStore';

export const MIN_CONFIRMATION_HMAC_SECRET_LENGTH = 32;

const WEAK_PLACEHOLDER_SECRETS = new Set([
    'dev-secret',
    'default-secret',
    'changeme',
    'secret',
    'password',
    'test-secret',
    '00000000000000000000000000000000'
]);

/**
 * Validates that an operator confirmation HMAC secret is present, non-empty,
 * non-whitespace, and meets minimum entropy length without any dev fallback.
 */
export function assertValidConfirmationHmacSecret(
    secret: string | undefined,
    context = 'Confirmation token verification'
): string {
    if (typeof secret !== 'string' || secret.trim() === '') {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `CONFIRMATION_HMAC_SECRET_MISSING: ${context} requires an explicit confirmationTokenHmacSecret (fail-closed; silent HMAC skip is prohibited).`
        );
    }
    const trimmed = secret.trim();
    if (trimmed !== secret || trimmed.length < MIN_CONFIRMATION_HMAC_SECRET_LENGTH || WEAK_PLACEHOLDER_SECRETS.has(trimmed.toLowerCase())) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `CONFIRMATION_HMAC_SECRET_INVALID: ${context} requires a valid secret (>= ${MIN_CONFIRMATION_HMAC_SECRET_LENGTH} chars without surrounding whitespace or placeholder patterns).`
        );
    }
    return secret;
}

/**
 * Owner-approved Q5 financial reserve & freshness invariants (Task 163O §2).
 * Unapproved numerical limits (e.g. gas limit, fee ceilings, token caps,
 * slippage bounds, and < 60s sub-TTLs) are intentionally excluded here and
 * must be supplied explicitly by validated policy configuration.
 */
export const Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI = 50_000_000_000_000_000n; // 0.05 ETH
export const Q5_APPROVED_SWAP_GAS_RESERVE_WEI = 80_000_000_000_000_000n; // 0.08 ETH
export const Q5_APPROVED_APPROVAL_CANCEL_RESERVE_WEI = 80_000_000_000_000_000n; // 0.08 ETH
export const Q5_APPROVED_ADDITIONAL_RESERVE_MARGIN_WEI = 10_000_000_000_000_000n; // 0.01 ETH
export const Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI =
    Q5_APPROVED_SWAP_GAS_RESERVE_WEI +
    Q5_APPROVED_APPROVAL_CANCEL_RESERVE_WEI +
    Q5_APPROVED_ADDITIONAL_RESERVE_MARGIN_WEI; // 0.17 ETH (170_000_000_000_000_000n wei)
export const Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI =
    Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI + Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI; // 0.22 ETH (220_000_000_000_000_000n wei)

export const Q5_APPROVED_MAX_FRESHNESS_SECONDS = 60;
export const Q5_APPROVED_MAX_FRESHNESS_MS = 60_000;
export const Q5_APPROVED_DURABLE_NONCE_DISABLED = true;

export function makeTokenCapPolicyKey(chainId: number, tokenAddress: string): string {
    if (!Number.isSafeInteger(chainId) || chainId <= 0) {
        throw new SecurityPolicyViolationError(
            `Token policy key requires positive integer chainId, got ${chainId}`,
            ['chainId']
        );
    }
    validateEvmAddress(tokenAddress, 'TokenCapPolicy Token Address');
    return `${chainId}:${tokenAddress.toLowerCase()}`;
}

export interface Q5ReserveValidationInput {
    readonly nativeBalanceWei: bigint;
    readonly nativePrincipalWei: bigint;
    readonly gasLimit: bigint;
    readonly maxFeePerGas: bigint;
    readonly isApprovalOrCancel?: boolean;
}

export interface Q5ReserveValidationResult {
    readonly totalRequiredNativeWei: bigint;
    readonly maxGasCostWei: bigint;
    readonly applicableGasReserveWei: bigint;
    readonly remainingReserveWei: bigint;
}

/**
 * Enforces owner-approved Q5 principal, swap/approval reserve, 0.17 ETH operational
 * reserve, and 0.22 ETH minimum total wallet floor in pure integer wei arithmetic.
 */
export function validateQ5ReserveAndWalletFloor(input: Q5ReserveValidationInput): Q5ReserveValidationResult {
    if (
        typeof input.nativeBalanceWei !== 'bigint' ||
        typeof input.nativePrincipalWei !== 'bigint' ||
        typeof input.gasLimit !== 'bigint' ||
        typeof input.maxFeePerGas !== 'bigint'
    ) {
        throw new SecurityPolicyViolationError(
            'Q5 reserve validation requires bigint inputs for balance, principal, gasLimit, and maxFeePerGas',
            ['nativeBalanceWei', 'nativePrincipalWei', 'gasLimit', 'maxFeePerGas']
        );
    }
    if (input.nativeBalanceWei < 0n) {
        throw new SecurityPolicyViolationError('Native wallet balance cannot be negative', ['nativeBalanceWei']);
    }
    if (input.nativePrincipalWei < 0n) {
        throw new SecurityPolicyViolationError('Native principal value cannot be negative', ['nativePrincipalWei']);
    }
    if (input.gasLimit <= 0n) {
        throw new SecurityPolicyViolationError('Gas limit must be strictly positive', ['gasLimit']);
    }
    if (input.maxFeePerGas < 0n) {
        throw new SecurityPolicyViolationError('maxFeePerGas cannot be negative', ['maxFeePerGas']);
    }

    if (input.nativePrincipalWei > Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI) {
        throw new SecurityPolicyViolationError(
            `Q5 Policy Breach: Native principal ${input.nativePrincipalWei} wei exceeds approved 0.05 ETH cap (${Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI} wei)`,
            ['value']
        );
    }

    const applicableGasReserveWei = input.isApprovalOrCancel
        ? Q5_APPROVED_APPROVAL_CANCEL_RESERVE_WEI
        : Q5_APPROVED_SWAP_GAS_RESERVE_WEI;
    const maxGasCostWei = input.gasLimit * input.maxFeePerGas;

    if (maxGasCostWei > applicableGasReserveWei) {
        throw new InsufficientNativeReserveError(
            applicableGasReserveWei.toString(),
            maxGasCostWei.toString(),
            `Q5 Policy Breach: Worst-case tx gas cost (${maxGasCostWei} wei) exceeds approved gas reserve allowance (${applicableGasReserveWei} wei = 0.08 ETH)`
        );
    }

    const principalPlusReserveWei = input.nativePrincipalWei + Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI;
    const totalRequiredNativeWei =
        principalPlusReserveWei > Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI
            ? principalPlusReserveWei
            : Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI;

    if (input.nativeBalanceWei < totalRequiredNativeWei) {
        throw new InsufficientNativeReserveError(
            totalRequiredNativeWei.toString(),
            input.nativeBalanceWei.toString(),
            `Q5 Wallet Floor Breach: Wallet balance (${input.nativeBalanceWei} wei) is below required floor (${totalRequiredNativeWei} wei: principal ${input.nativePrincipalWei} + 0.17 ETH operational reserve, min 0.22 ETH total)`
        );
    }

    return {
        totalRequiredNativeWei,
        maxGasCostWei,
        applicableGasReserveWei,
        remainingReserveWei: input.nativeBalanceWei - principalPlusReserveWei
    };
}

export type TurnkeyEmergencyRevocationState =
    | 'CLEARED'
    | 'ACTIVE_REVOKED'
    | 'MISSING_FAIL_CLOSED'
    | 'MALFORMED_FAIL_CLOSED';

export interface TurnkeyEmergencyRevocationEvaluation {
    readonly revoked: boolean;
    readonly state: TurnkeyEmergencyRevocationState;
    readonly reasonCode: string | null;
    readonly reason: string;
}

/**
 * Evaluates TURNKEY_EMERGENCY_REVOKED strictly fail-closed: only explicit
 * boolean `'false'` permits clearing the kill switch; missing, blank, active
 * `'true'`, or malformed values halt authorization immediately.
 */
export function evaluateTurnkeyEmergencyRevocation(
    env: Record<string, string | undefined> = process.env
): TurnkeyEmergencyRevocationEvaluation {
    const raw = env.TURNKEY_EMERGENCY_REVOKED;
    if (raw === undefined || raw.trim() === '') {
        return {
            revoked: true,
            state: 'MISSING_FAIL_CLOSED',
            reasonCode: 'TURNKEY_EMERGENCY_REVOKED_MISSING',
            reason: 'TURNKEY_EMERGENCY_REVOKED is missing or empty; failing closed.'
        };
    }

    const normalized = raw.trim().toLowerCase();
    if (normalized === 'false') {
        return {
            revoked: false,
            state: 'CLEARED',
            reasonCode: null,
            reason: 'TURNKEY_EMERGENCY_REVOKED explicitly cleared (false).'
        };
    }

    if (normalized === 'true') {
        return {
            revoked: true,
            state: 'ACTIVE_REVOKED',
            reasonCode: 'TURNKEY_EMERGENCY_REVOKED_ACTIVE',
            reason: 'TURNKEY_EMERGENCY_REVOKED=true emergency kill switch is ACTIVE.'
        };
    }

    return {
        revoked: true,
        state: 'MALFORMED_FAIL_CLOSED',
        reasonCode: 'TURNKEY_EMERGENCY_REVOKED_MALFORMED',
        reason: 'TURNKEY_EMERGENCY_REVOKED has unrecognized non-boolean value; failing closed.'
    };
}

export interface TransactionIntentBinding {
    readonly chainId: number;
    readonly signerAddress: string;
    readonly to: string;
    readonly valueWei: bigint;
    readonly calldataHash: string;
    readonly nonce: number;
    readonly gasLimit: bigint;
    readonly maxFeePerGas: bigint;
    readonly maxPriorityFeePerGas: bigint;
    readonly keyId?: string;
    readonly authorizationId?: string;
}

export type ConfirmationTokenPurpose = 'EVM_TRANSACTION_SIGNING';

export interface OperatorConfirmationTokenEnvelope {
    readonly version: 1;
    readonly purpose: ConfirmationTokenPurpose;
    readonly tokenId: string;
    readonly intentDigest: string;
    readonly chainId: number;
    readonly signerAddress: string;
    readonly authorizationId?: string;
    readonly issuedAtMs: number;
    readonly expiresAtMs: number;
    readonly hmacHex: string;
}

/**
 * Produces a deterministic Keccak-256 intent digest binding every immutable
 * EIP-1559 transaction parameter and signer/authorization context.
 */
export function computeTransactionIntentHash(intent: TransactionIntentBinding): string {
    if (!Number.isSafeInteger(intent.chainId) || intent.chainId <= 0) {
        throw new AuthorizationBoundaryBreachError('SIGNING_AUTHORIZATION', 'Invalid chainId for intent digest');
    }
    validateEvmAddress(intent.signerAddress, 'Intent Signer Address');
    validateEvmAddress(intent.to, 'Intent Destination Address');
    if (intent.to.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        throw new AuthorizationBoundaryBreachError('SIGNING_AUTHORIZATION', 'Intent destination cannot be zero address');
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(intent.calldataHash)) {
        throw new AuthorizationBoundaryBreachError('SIGNING_AUTHORIZATION', 'Invalid calldataHash for intent digest');
    }

    const canonicalPayload = JSON.stringify({
        chainId: intent.chainId,
        signerAddress: intent.signerAddress.toLowerCase(),
        to: intent.to.toLowerCase(),
        valueWei: intent.valueWei.toString(),
        calldataHash: intent.calldataHash.toLowerCase(),
        nonce: intent.nonce,
        gasLimit: intent.gasLimit.toString(),
        maxFeePerGas: intent.maxFeePerGas.toString(),
        maxPriorityFeePerGas: intent.maxPriorityFeePerGas.toString(),
        keyId: intent.keyId ?? null,
        authorizationId: intent.authorizationId ?? null
    });
    return keccak256(toUtf8Bytes(canonicalPayload));
}

export function issueBoundOperatorConfirmationToken(
    intent: TransactionIntentBinding,
    options: {
        readonly ttlMs?: number;
        readonly nowMs?: number;
        readonly tokenId?: string;
        readonly purpose?: ConfirmationTokenPurpose;
        readonly hmacSecret: string;
    }
): string {
    const validSecret = assertValidConfirmationHmacSecret(
        options?.hmacSecret,
        'issueBoundOperatorConfirmationToken'
    );
    const purpose: ConfirmationTokenPurpose = options?.purpose ?? 'EVM_TRANSACTION_SIGNING';
    const nowMs = options?.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs) || nowMs <= 0) {
        throw new SecurityPolicyViolationError(
            `Confirmation token nowMs (${nowMs}) must be a positive finite timestamp`,
            ['operatorConfirmationToken.nowMs']
        );
    }
    const ttlMs = options?.ttlMs ?? Q5_APPROVED_MAX_FRESHNESS_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > Q5_APPROVED_MAX_FRESHNESS_MS) {
        throw new SecurityPolicyViolationError(
            `Confirmation token TTL (${ttlMs} ms) must be within (0, ${Q5_APPROVED_MAX_FRESHNESS_MS}] ms`,
            ['operatorConfirmationToken.ttlMs']
        );
    }

    const tokenId = options?.tokenId ?? randomBytes(16).toString('hex');
    const intentDigest = computeTransactionIntentHash(intent);
    const expiresAtMs = nowMs + ttlMs;
    const baseEnvelope: Omit<OperatorConfirmationTokenEnvelope, 'hmacHex'> = {
        version: 1,
        purpose,
        tokenId,
        intentDigest,
        chainId: intent.chainId,
        signerAddress: intent.signerAddress.toLowerCase(),
        authorizationId: intent.authorizationId,
        issuedAtMs: nowMs,
        expiresAtMs
    };

    const envelope: OperatorConfirmationTokenEnvelope = {
        ...baseEnvelope,
        hmacHex: createHmac('sha256', validSecret)
            .update(JSON.stringify(baseEnvelope))
            .digest('hex')
    };

    return Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
}

export interface SingleUseConfirmationTokenRegistryConfig {
    readonly replayStore?: SingleUseReplayStore;
    readonly replayDbPath?: string;
    readonly runtimeEnv?: Record<string, string | undefined>;
}

/**
 * Durable, ACID-atomic single-use confirmation token store backed by
 * `SQLiteSingleUseReplayStore` (`node:sqlite` `BEGIN IMMEDIATE` transactions).
 * Zero in-memory fallback is permitted for replay state.
 */
export class SingleUseConfirmationTokenRegistry {
    private readonly replayStore: SingleUseReplayStore;

    constructor(config: SingleUseConfirmationTokenRegistryConfig = {}) {
        this.replayStore = config.replayStore ?? resolveDefaultDurableReplayStore({
            explicitDbPath: config.replayDbPath,
            env: config.runtimeEnv,
            scope: 'confirmation-tokens'
        });
    }

    public hasConsumed(tokenId: string): boolean {
        return this.replayStore.hasConsumedConfirmationToken(tokenId);
    }

    public consumeAndVerify(params: {
        readonly rawToken: string | undefined;
        readonly expectedIntent: TransactionIntentBinding;
        readonly expectedPurpose?: ConfirmationTokenPurpose;
        readonly nowMs?: number;
        readonly hmacSecret: string | undefined;
    }): OperatorConfirmationTokenEnvelope {
        const validSecret = assertValidConfirmationHmacSecret(
            params.hmacSecret,
            'SingleUseConfirmationTokenRegistry.consumeAndVerify'
        );
        const expectedPurpose: ConfirmationTokenPurpose = params.expectedPurpose ?? 'EVM_TRANSACTION_SIGNING';

        if (!params.rawToken || typeof params.rawToken !== 'string' || params.rawToken.trim() === '') {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'CONFIRMATION_TOKEN_MISSING: Single-use operator confirmation token is required'
            );
        }

        let envelope: OperatorConfirmationTokenEnvelope;
        try {
            const decoded = Buffer.from(params.rawToken.trim(), 'base64url').toString('utf8');
            envelope = JSON.parse(decoded) as OperatorConfirmationTokenEnvelope;
        } catch {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'CONFIRMATION_TOKEN_MALFORMED: Confirmation token must be a valid bound envelope'
            );
        }

        if (
            !envelope ||
            envelope.version !== 1 ||
            typeof envelope.purpose !== 'string' ||
            envelope.purpose !== expectedPurpose ||
            typeof envelope.tokenId !== 'string' ||
            envelope.tokenId.trim() === '' ||
            typeof envelope.intentDigest !== 'string' ||
            typeof envelope.signerAddress !== 'string' ||
            typeof envelope.chainId !== 'number' ||
            typeof envelope.issuedAtMs !== 'number' ||
            typeof envelope.expiresAtMs !== 'number'
        ) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'CONFIRMATION_TOKEN_MALFORMED: Confirmation token missing required binding or purpose fields'
            );
        }

        if (typeof envelope.hmacHex !== 'string' || !/^[0-9a-f]{64}$/i.test(envelope.hmacHex)) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'CONFIRMATION_TOKEN_INVALID_SIGNATURE: Missing or malformed confirmation HMAC'
            );
        }
        const base: Omit<OperatorConfirmationTokenEnvelope, 'hmacHex'> = {
            version: envelope.version,
            purpose: envelope.purpose,
            tokenId: envelope.tokenId,
            intentDigest: envelope.intentDigest,
            chainId: envelope.chainId,
            signerAddress: envelope.signerAddress,
            authorizationId: envelope.authorizationId,
            issuedAtMs: envelope.issuedAtMs,
            expiresAtMs: envelope.expiresAtMs
        };
        const expectedMac = createHmac('sha256', validSecret)
            .update(JSON.stringify(base))
            .digest('hex');
        if (!timingSafeEqual(Buffer.from(expectedMac, 'hex'), Buffer.from(envelope.hmacHex.toLowerCase(), 'hex'))) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'CONFIRMATION_TOKEN_INVALID_SIGNATURE: Confirmation token HMAC verification failed'
            );
        }

        const nowMs = params.nowMs ?? Date.now();
        if (!Number.isFinite(nowMs) || nowMs <= 0) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'CONFIRMATION_TOKEN_MALFORMED: Evaluation timestamp nowMs must be finite and positive'
            );
        }
        if (!Number.isFinite(envelope.issuedAtMs) || !Number.isFinite(envelope.expiresAtMs) || envelope.expiresAtMs <= envelope.issuedAtMs) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'CONFIRMATION_TOKEN_MALFORMED: Invalid issuedAtMs/expiresAtMs window'
            );
        }
        if (envelope.issuedAtMs > nowMs) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `CONFIRMATION_TOKEN_FUTURE_TIMESTAMP: Token issuedAtMs (${envelope.issuedAtMs}) is in the future (${nowMs})`
            );
        }
        if (envelope.expiresAtMs - envelope.issuedAtMs > Q5_APPROVED_MAX_FRESHNESS_MS) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `CONFIRMATION_TOKEN_TTL_EXCEEDS_CEILING: Token lifetime (${envelope.expiresAtMs - envelope.issuedAtMs} ms) exceeds ${Q5_APPROVED_MAX_FRESHNESS_MS} ms ceiling`
            );
        }
        if (nowMs > envelope.expiresAtMs) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `CONFIRMATION_TOKEN_EXPIRED: Confirmation token expired at ${envelope.expiresAtMs} (now: ${nowMs})`
            );
        }

        const expectedDigest = computeTransactionIntentHash(params.expectedIntent);
        if (
            envelope.intentDigest.toLowerCase() !== expectedDigest.toLowerCase() ||
            envelope.chainId !== params.expectedIntent.chainId ||
            envelope.signerAddress.toLowerCase() !== params.expectedIntent.signerAddress.toLowerCase() ||
            (envelope.authorizationId ?? undefined) !== (params.expectedIntent.authorizationId ?? undefined)
        ) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'CONFIRMATION_TOKEN_INTENT_MISMATCH: Confirmation token does not match complete transaction intent, chain, account, or authorization'
            );
        }

        // Durable SQLite BEGIN IMMEDIATE check-and-insert guarantees ACID atomicity across concurrency and restarts.
        this.replayStore.consumeConfirmationTokenAtomic({
            tokenId: envelope.tokenId,
            rawToken: params.rawToken.trim(),
            purpose: envelope.purpose,
            intentDigest: expectedDigest,
            chainId: params.expectedIntent.chainId,
            signerAddress: params.expectedIntent.signerAddress,
            authorizationId: params.expectedIntent.authorizationId,
            issuedAtMs: envelope.issuedAtMs,
            expiresAtMs: envelope.expiresAtMs,
            consumedAtMs: nowMs
        });

        return envelope;
    }
}
