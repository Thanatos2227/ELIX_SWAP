import {
    AbstractSigner,
    Provider,
    TransactionLike,
    TransactionRequest,
    TypedDataDomain,
    TypedDataField,
    Wallet,
    keccak256,
    resolveAddress
} from 'ethers';
import {
    AuthorizationBoundaryBreachError,
    QuoteFreshnessExpiredError,
    SecurityPolicyViolationError,
    TurnkeySigningNotAuthorizedError,
    ZERO_ADDRESS,
    isAnvilDevelopmentAddress,
    validateEvmAddress
} from '@elis/contracts';
import {
    ISecureSignerProvider,
    KmsProviderType,
    KmsSigningRequest,
    SignerEnvironment,
    SignerExecutionMode
} from './signerInterface';
import {
    Q5_APPROVED_MAX_FRESHNESS_MS,
    evaluateTurnkeyEmergencyRevocation
} from './q5PolicyConstants';
import {
    BroadcastAuthorization,
    BroadcastAuthorizationGate,
    BroadcastExecutionContext
} from '../security/broadcastAuthorizationGate';
import {
    resolveDefaultDurableReplayStore,
    SingleUseReplayStore
} from '../security/durableReplayStore';
import { assertSanitizedSecurityTelemetry } from '../security/executionAuthorizationValidator';

const KMS_ENV_HINT_KEYS = [
    'ELIS_KMS_KEY_ID',
    'ELIS_KMS_PROVIDER',
    'AWS_KMS_KEY_ID',
    'GCP_KMS_KEY_NAME',
    'AZURE_KEY_VAULT_KEY_ID',
    'HASHICORP_VAULT_KEY_ID',
    'TURNKEY_ORGANIZATION_ID',
    'TURNKEY_API_PUBLIC_KEY',
    'TURNKEY_API_PRIVATE_KEY',
    'TURNKEY_WALLET_ID',
    'TURNKEY_SERVICE_USER_ID'
] as const;

export interface KmsHintDetectionResult {
    readonly explicitMode: SignerExecutionMode | null;
    readonly kmsRequestedOrHinted: boolean;
    readonly hintKeysPresent: string[];
}

export function detectKmsConfigurationHints(
    env: Record<string, string | undefined> = process.env
): KmsHintDetectionResult {
    const rawMode = env.ELIS_SIGNER_MODE?.trim().toUpperCase();
    let explicitMode: SignerExecutionMode | null = null;
    if (rawMode === 'KMS' || rawMode === 'SCOPED_KEY' || rawMode === 'AUTO') {
        explicitMode = rawMode;
    } else if (rawMode && rawMode !== '') {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `INVALID_SIGNER_MODE: Unsupported ELIS_SIGNER_MODE="${rawMode}"`
        );
    }

    const hintKeysPresent = KMS_ENV_HINT_KEYS.filter((k) => {
        const val = env[k];
        return typeof val === 'string' && val.trim() !== '';
    });

    return {
        explicitMode,
        kmsRequestedOrHinted: explicitMode === 'KMS' || hintKeysPresent.length > 0,
        hintKeysPresent
    };
}

export type ResolvedControlledSignerAuthority =
    | {
        readonly mode: 'KMS';
        readonly kmsSigner: ISecureSignerProvider;
        readonly keyId: string;
        readonly providerType: KmsProviderType;
        readonly fallbackSuppressed: true;
    }
    | {
        readonly mode: 'SCOPED_KEY';
        readonly rawKey: string;
        readonly runtimeSource?: string;
        readonly fallbackSuppressed: false;
    }
    | {
        readonly mode: 'NONE_CONFIGURED';
        readonly fallbackSuppressed: true;
    };

export type SignerChainScope = 'LOCAL' | 'TESTNET' | 'MAINNET';

export interface ScopedKeyValidationResult {
    readonly normalizedKey: string;
    readonly derivedAddress: string;
}

const STRICT_CANONICAL_PRIVATE_KEY_REGEX = /^0x[0-9a-fA-F]{64}$/;
const BARE_PRIVATE_KEY_HEX_REGEX = /^[0-9a-fA-F]{64}$/;

/**
 * Single authoritative fail-closed private-key validator and Anvil identity guard.
 * Documented format policy:
 * - Only unquoted, non-whitespace-padded `0x` + 64-hex EVM private keys are accepted.
 * - Quoted, whitespace-padded, uppercase `0X`-prefixed, bare 64-hex, or malformed keys
 *   are rejected with INVALID_PRIVATE_KEY_FORMAT (and ANVIL_DEPLOYER_PROHIBITED if they
 *   encode a standard Foundry/Hardhat development account outside LOCAL scope).
 * - Never logs or serializes raw key material.
 */
export function validateAndNormalizeScopedPrivateKey(
    rawKey: string | null | undefined,
    options: {
        scope: SignerChainScope;
        context?: string;
    }
): ScopedKeyValidationResult {
    const label = options.context ?? 'Scoped Signer';
    if (typeof rawKey !== 'string' || rawKey.length === 0) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `INVALID_PRIVATE_KEY_FORMAT: [${label}] Private key is missing or empty`
        );
    }

    const trimmed = rawKey.trim();
    if (trimmed.length === 0) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `INVALID_PRIVATE_KEY_FORMAT: [${label}] Private key is empty/whitespace`
        );
    }

    const hasOuterWhitespace = rawKey !== trimmed;
    const isQuoted =
        (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2);
    const unwrapped = isQuoted ? trimmed.slice(1, -1).trim() : trimmed;
    const isUppercasePrefix = unwrapped.startsWith('0X');
    const isMissing0xPrefix = BARE_PRIVATE_KEY_HEX_REGEX.test(unwrapped);

    // Probe unwrapped candidate only in memory to guarantee ambiguous representations
    // (0X, quotes, whitespace, bare hex) cannot evade Anvil development-key detection.
    if (options.scope !== 'LOCAL') {
        let probeHex: string | null = null;
        if (/^0x[0-9a-fA-F]{64}$/i.test(unwrapped)) {
            probeHex = `0x${unwrapped.slice(2).toLowerCase()}`;
        } else if (BARE_PRIVATE_KEY_HEX_REGEX.test(unwrapped)) {
            probeHex = `0x${unwrapped.toLowerCase()}`;
        }
        if (probeHex) {
            try {
                const probeAddr = new Wallet(probeHex).address;
                if (isAnvilDevelopmentAddress(probeAddr)) {
                    throw new AuthorizationBoundaryBreachError(
                        'SIGNING_AUTHORIZATION',
                        `ANVIL_DEPLOYER_PROHIBITED${hasOuterWhitespace || isQuoted || isUppercasePrefix || isMissing0xPrefix ? ' (INVALID_PRIVATE_KEY_FORMAT)' : ''}: [${label}] Standard Anvil/Hardhat development private key is strictly prohibited in ${options.scope} scope (derived public address ${probeAddr})`
                    );
                }
            } catch (err) {
                if (err instanceof AuthorizationBoundaryBreachError) {
                    throw err;
                }
            }
        }
    }

    if (hasOuterWhitespace || isQuoted || isUppercasePrefix || isMissing0xPrefix || !STRICT_CANONICAL_PRIVATE_KEY_REGEX.test(rawKey)) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `INVALID_PRIVATE_KEY_FORMAT: [${label}] Rejecting malformed, quoted, whitespace-padded, or non-'0x'-prefixed 64-hex private key`
        );
    }

    let derivedAddress: string;
    try {
        derivedAddress = new Wallet(rawKey).address;
    } catch {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `INVALID_PRIVATE_KEY_FORMAT: [${label}] Private key scalar failed secp256k1 wallet initialization`
        );
    }

    validateEvmAddress(derivedAddress, `${label} Derived Address`);

    if (options.scope !== 'LOCAL' && isAnvilDevelopmentAddress(derivedAddress)) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `ANVIL_DEPLOYER_PROHIBITED: [${label}] Standard Anvil/Hardhat development private key is strictly prohibited in ${options.scope} scope (derived public address ${derivedAddress})`
        );
    }

    return {
        normalizedKey: rawKey.toLowerCase(),
        derivedAddress
    };
}

/**
 * Validates a resolved KMS signer identity (non-zero, valid EVM format,
 * prohibited Anvil identity check for non-LOCAL environments, and optional
 * expected-address parity).
 */
export function validateKmsSignerAddress(
    address: string | null | undefined,
    options?: {
        scope?: SignerChainScope;
        environment?: SignerEnvironment;
        keyId?: string;
        expectedAddress?: string;
    }
): string {
    const context = options?.keyId ? `KMS Signer (${options.keyId})` : 'KMS Signer';
    if (typeof address !== 'string' || address.length === 0 || address !== address.trim()) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `INVALID_KMS_SIGNER_ADDRESS: [${context}] KMS address must be a non-empty unpadded EVM address`
        );
    }
    try {
        validateEvmAddress(address, context);
    } catch (err: any) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `INVALID_KMS_SIGNER_ADDRESS: [${context}] ${err?.message || 'Malformed or placeholder KMS signer address'}`
        );
    }

    const isLocal = options?.scope === 'LOCAL' || (options?.scope === undefined && options?.environment === 'LOCAL');
    if (!isLocal && isAnvilDevelopmentAddress(address)) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `ANVIL_DEPLOYER_PROHIBITED: [${context}] KMS signer address ${address} matches a prohibited Anvil/Hardhat development identity`
        );
    }

    if (options?.expectedAddress !== undefined) {
        try {
            validateEvmAddress(options.expectedAddress, `${context} Expected Address`);
        } catch (err: any) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS_SIGNER_ADDRESS_MISMATCH: [${context}] Invalid expectedSignerAddress (${err?.message || 'invalid'})`
            );
        }
        if (address.toLowerCase() !== options.expectedAddress.toLowerCase()) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS_SIGNER_ADDRESS_MISMATCH: [${context}] Observed KMS address ${address} does not match expected ${options.expectedAddress}`
            );
        }
    }

    return address;
}

/**
 * Resolves `await kmsSigner.getAddress()` and enforces full KMS identity policy.
 */
export async function validateKmsSignerIdentity(
    kmsSigner: ISecureSignerProvider,
    options?: {
        scope?: SignerChainScope;
        expectedAddress?: string;
    }
): Promise<string> {
    if (options?.scope && options.scope !== 'LOCAL' && kmsSigner.environment === 'LOCAL') {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `KMS_ENVIRONMENT_SCOPE_MISMATCH: LOCAL KMS signer (${kmsSigner.keyId}) cannot authorize ${options.scope} scope`
        );
    }
    const addr = await kmsSigner.getAddress();
    return validateKmsSignerAddress(addr, {
        scope: options?.scope,
        environment: kmsSigner.environment,
        keyId: kmsSigner.keyId,
        expectedAddress: options?.expectedAddress
    });
}

/**
 * Resolves the active controlled execution signer authority cleanly without
 * permitting silent fallback to a raw private-key `Wallet` whenever KMS mode
 * or KMS key hints are active.
 */
export function resolveControlledSignerAuthority(params: {
    env?: Record<string, string | undefined>;
    signerMode?: SignerExecutionMode;
    kmsSigner?: ISecureSignerProvider;
    rawScopedKey?: string | null;
    scopedRuntimeSource?: string;
    scope?: SignerChainScope;
    resolvedKmsAddress?: string;
    expectedSignerAddress?: string;
}): ResolvedControlledSignerAuthority {
    const hints = detectKmsConfigurationHints(params.env ?? process.env);
    const effectiveMode = params.signerMode ?? hints.explicitMode ?? 'AUTO';
    const effectiveScope: SignerChainScope = params.scope ?? 'TESTNET';

    if (effectiveMode === 'SCOPED_KEY' && params.kmsSigner) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'CONFLICTING_SIGNER_MODE: Explicit SCOPED_KEY mode prohibits supplying an injected KMS signer'
        );
    }

    if (effectiveMode === 'KMS' || (effectiveMode === 'AUTO' && hints.kmsRequestedOrHinted)) {
        if (!params.kmsSigner) {
            const hintDesc = hints.hintKeysPresent.length > 0
                ? hints.hintKeysPresent.join(', ')
                : 'ELIS_SIGNER_MODE=KMS';
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS_SIGNER_UNAVAILABLE_NO_RAW_FALLBACK: KMS signing requested (${hintDesc}) without an initialized ISecureSignerProvider; silent fallback to raw private-key Wallet is strictly prohibited`
            );
        }
        if (effectiveScope !== 'LOCAL' && params.kmsSigner.environment === 'LOCAL') {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS_ENVIRONMENT_SCOPE_MISMATCH: LOCAL KMS signer (${params.kmsSigner.keyId}) cannot authorize ${effectiveScope} scope`
            );
        }
        if (params.resolvedKmsAddress !== undefined) {
            validateKmsSignerAddress(params.resolvedKmsAddress, {
                scope: effectiveScope,
                environment: params.kmsSigner.environment,
                keyId: params.kmsSigner.keyId,
                expectedAddress: params.expectedSignerAddress
            });
        }
        return {
            mode: 'KMS',
            kmsSigner: params.kmsSigner,
            keyId: params.kmsSigner.keyId,
            providerType: params.kmsSigner.providerType,
            fallbackSuppressed: true
        };
    }

    if (params.kmsSigner) {
        if (effectiveScope !== 'LOCAL' && params.kmsSigner.environment === 'LOCAL') {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS_ENVIRONMENT_SCOPE_MISMATCH: LOCAL KMS signer (${params.kmsSigner.keyId}) cannot authorize ${effectiveScope} scope`
            );
        }
        if (params.resolvedKmsAddress !== undefined) {
            validateKmsSignerAddress(params.resolvedKmsAddress, {
                scope: effectiveScope,
                environment: params.kmsSigner.environment,
                keyId: params.kmsSigner.keyId,
                expectedAddress: params.expectedSignerAddress
            });
        }
        return {
            mode: 'KMS',
            kmsSigner: params.kmsSigner,
            keyId: params.kmsSigner.keyId,
            providerType: params.kmsSigner.providerType,
            fallbackSuppressed: true
        };
    }

    if (params.rawScopedKey !== undefined && params.rawScopedKey !== null && params.rawScopedKey !== '') {
        const { normalizedKey, derivedAddress } = validateAndNormalizeScopedPrivateKey(params.rawScopedKey, {
            scope: effectiveScope,
            context: 'resolveControlledSignerAuthority'
        });
        if (
            params.expectedSignerAddress &&
            derivedAddress.toLowerCase() !== params.expectedSignerAddress.toLowerCase()
        ) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `SIGNER_ADDRESS_MISMATCH: Scoped signer address ${derivedAddress} does not match expected ${params.expectedSignerAddress}`
            );
        }
        return {
            mode: 'SCOPED_KEY',
            rawKey: normalizedKey,
            runtimeSource: params.scopedRuntimeSource,
            fallbackSuppressed: false
        };
    }

    return {
        mode: 'NONE_CONFIGURED',
        fallbackSuppressed: true
    };
}

export interface SignerProvenanceAuditRecord {
    readonly providerType: KmsProviderType;
    readonly keyId: string;
    readonly environment: SignerEnvironment;
    readonly signerAddress: string;
    readonly chainId: number;
    readonly to: string;
    readonly valueWei: string;
    readonly calldataDigestHex: string;
    readonly nonce: number;
    readonly gasLimit: string;
    readonly maxFeePerGas: string;
    readonly maxPriorityFeePerGas: string;
    readonly txHash: string;
    readonly signatureTimestamp: number;
    readonly broadcastAuthorizationId?: string;
}

export interface ControlledKmsEthersSignerConfig {
    readonly kmsSigner: ISecureSignerProvider;
    readonly provider: Provider;
    readonly readProvider?: unknown;
    readonly operatorConfirmationToken?: string;
    readonly operatorConfirmationTokenProvider?: (context: {
        chainId: number;
        signerAddress: string;
        to: string;
        value: bigint;
        calldataHash: string;
        nonce: number;
        gasLimit: bigint;
        maxFeePerGas: bigint;
        maxPriorityFeePerGas: bigint;
        authorizationId?: string;
    }) => string | undefined | Promise<string | undefined>;
    readonly broadcastAuthorization?: BroadcastAuthorization;
    readonly broadcastAuthorizationContext?: Omit<BroadcastExecutionContext, 'calldata' | 'sourceChainId' | 'signerAddress'>;
    readonly quoteTimestampMs?: number;
    readonly simulationTimestampMs?: number;
    readonly currentChainTimestamp?: number;
    readonly quotedAmountOutRaw?: bigint;
    readonly expectedMinimumAmountOutRaw?: bigint;
    readonly slippageBps?: number;
    readonly expectedChainId?: number;
    readonly scope?: SignerChainScope;
    readonly replayStore?: SingleUseReplayStore;
    readonly auditTrail?: SignerProvenanceAuditRecord[];
}

/**
 * Provider-independent `ethers.Signer` adapter for `ISecureSignerProvider`.
 * Enforces isolated broadcast provider binding, optional BroadcastAuthorization
 * gate continuity before signing, strict EIP-1559 parameters, and sanitized
 * signing provenance recording without storing or forwarding raw private keys.
 */
export class ControlledKmsEthersSigner extends AbstractSigner {
    public readonly kmsSigner: ISecureSignerProvider;
    private readonly readProvider?: unknown;
    private readonly operatorConfirmationToken?: string;
    private readonly operatorConfirmationTokenProvider?: ControlledKmsEthersSignerConfig['operatorConfirmationTokenProvider'];
    private readonly broadcastAuthorization?: BroadcastAuthorization;
    private readonly broadcastAuthorizationContext?: ControlledKmsEthersSignerConfig['broadcastAuthorizationContext'];
    private readonly quoteTimestampMs?: number;
    private readonly simulationTimestampMs?: number;
    private readonly currentChainTimestamp?: number;
    private readonly quotedAmountOutRaw?: bigint;
    private readonly expectedMinimumAmountOutRaw?: bigint;
    private readonly slippageBps?: number;
    private readonly expectedChainId?: number;
    private readonly scope?: SignerChainScope;
    private validatedChainId: number | null = null;
    private readonly replayStore?: SingleUseReplayStore;
    private readonly auditTrail: SignerProvenanceAuditRecord[];

    constructor(config: ControlledKmsEthersSignerConfig) {
        if (!config.provider) {
            throw new AuthorizationBoundaryBreachError(
                'PRE_FLIGHT_BROADCAST',
                'ISOLATED_BROADCAST_PROVIDER_REQUIRED: ControlledKmsEthersSigner requires a validated broadcast provider'
            );
        }
        if (config.readProvider && config.provider === config.readProvider) {
            throw new AuthorizationBoundaryBreachError(
                'PRE_FLIGHT_BROADCAST',
                'SHARED_READ_PROVIDER_FORBIDDEN_FOR_BROADCAST: Broadcast signer cannot share the read/health provider'
            );
        }
        super(config.provider);
        this.kmsSigner = config.kmsSigner;
        this.readProvider = config.readProvider;
        this.operatorConfirmationToken = config.operatorConfirmationToken;
        this.operatorConfirmationTokenProvider = config.operatorConfirmationTokenProvider;
        this.broadcastAuthorization = config.broadcastAuthorization;
        this.broadcastAuthorizationContext = config.broadcastAuthorizationContext;
        this.quoteTimestampMs = config.quoteTimestampMs;
        this.simulationTimestampMs = config.simulationTimestampMs;
        this.currentChainTimestamp = config.currentChainTimestamp;
        this.quotedAmountOutRaw = config.quotedAmountOutRaw;
        this.expectedMinimumAmountOutRaw = config.expectedMinimumAmountOutRaw;
        this.slippageBps = config.slippageBps;
        this.expectedChainId = config.expectedChainId;
        this.scope = config.scope;
        this.replayStore = config.replayStore;
        this.auditTrail = config.auditTrail ?? [];
    }

    public getAuditTrail(): readonly SignerProvenanceAuditRecord[] {
        return [...this.auditTrail];
    }

    private async assertProviderChainIdentity(): Promise<{ chainId: number; effectiveScope: SignerChainScope }> {
        const provider = this.provider;
        if (!provider || typeof (provider as any).getNetwork !== 'function') {
            throw new AuthorizationBoundaryBreachError(
                'PRE_FLIGHT_BROADCAST',
                'INVALID_PROVIDER_CHAIN_ID: ControlledKmsEthersSigner requires a broadcast provider supporting getNetwork()'
            );
        }
        let chainId: number;
        try {
            const network = await provider.getNetwork();
            chainId = Number(network?.chainId);
        } catch (err: any) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `INVALID_PROVIDER_CHAIN_ID: Failed to observe provider chain ID (${err?.message || err})`
            );
        }
        if (!Number.isSafeInteger(chainId) || chainId <= 0) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `INVALID_PROVIDER_CHAIN_ID: Broadcast provider returned invalid chainId ${String(chainId)}`
            );
        }
        if (this.expectedChainId !== undefined && chainId !== this.expectedChainId) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `CHAIN_ID_MISMATCH: Broadcast provider chainId ${chainId} does not match expected chainId ${this.expectedChainId}`
            );
        }
        const policy = this.kmsSigner.getSignerPolicy();
        const isLockedTurnkeyReadOnly =
            this.kmsSigner.providerType === 'TURNKEY_KMS' &&
            Array.isArray(policy.allowedChainIds) &&
            policy.allowedChainIds.length === 0;
        if (!isLockedTurnkeyReadOnly && (!Array.isArray(policy.allowedChainIds) || !policy.allowedChainIds.includes(chainId))) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `CHAIN_ID_MISMATCH: Broadcast provider chainId ${chainId} is not authorized by KMS policy allowedChainIds [${(policy.allowedChainIds || []).join(', ')}]`
            );
        }
        const isLocalChain = chainId === 31337;
        if (isLocalChain && (this.kmsSigner.environment !== 'LOCAL' || (this.scope !== undefined && this.scope !== 'LOCAL'))) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS_ENVIRONMENT_SCOPE_MISMATCH: Local chainId 31337 requires LOCAL KMS environment and scope (got env=${this.kmsSigner.environment}, scope=${this.scope ?? 'UNSET'})`
            );
        }
        if (!isLocalChain && (this.kmsSigner.environment === 'LOCAL' || this.scope === 'LOCAL')) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS_ENVIRONMENT_SCOPE_MISMATCH: LOCAL KMS signer (${this.kmsSigner.keyId}) cannot authorize chainId ${chainId}`
            );
        }
        if (this.validatedChainId !== null && chainId !== this.validatedChainId) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `PROVIDER_CHAIN_MUTATION_DETECTED: Broadcast provider chainId changed mid-lifecycle from ${this.validatedChainId} to ${chainId}`
            );
        }
        this.validatedChainId = chainId;
        const effectiveScope: SignerChainScope =
            this.scope ?? (isLocalChain ? 'LOCAL' : this.kmsSigner.environment === 'PRODUCTION' ? 'MAINNET' : 'TESTNET');
        return { chainId, effectiveScope };
    }

    public async getAddress(): Promise<string> {
        const { effectiveScope } = await this.assertProviderChainIdentity();
        const address = await this.kmsSigner.getAddress();
        return validateKmsSignerAddress(address, {
            scope: effectiveScope,
            environment: this.kmsSigner.environment,
            keyId: this.kmsSigner.keyId
        });
    }

    public connect(provider: Provider | null): ControlledKmsEthersSigner {
        if (!provider) {
            throw new AuthorizationBoundaryBreachError(
                'PRE_FLIGHT_BROADCAST',
                'ISOLATED_BROADCAST_PROVIDER_REQUIRED: Cannot detach broadcast provider from ControlledKmsEthersSigner'
            );
        }
        return new ControlledKmsEthersSigner({
            kmsSigner: this.kmsSigner,
            provider,
            readProvider: this.readProvider,
            operatorConfirmationToken: this.operatorConfirmationToken,
            operatorConfirmationTokenProvider: this.operatorConfirmationTokenProvider,
            broadcastAuthorization: this.broadcastAuthorization,
            broadcastAuthorizationContext: this.broadcastAuthorizationContext,
            quoteTimestampMs: this.quoteTimestampMs,
            simulationTimestampMs: this.simulationTimestampMs,
            currentChainTimestamp: this.currentChainTimestamp,
            quotedAmountOutRaw: this.quotedAmountOutRaw,
            expectedMinimumAmountOutRaw: this.expectedMinimumAmountOutRaw,
            slippageBps: this.slippageBps,
            expectedChainId: this.expectedChainId ?? this.validatedChainId ?? undefined,
            scope: this.scope,
            replayStore: this.replayStore,
            auditTrail: this.auditTrail
        });
    }

    private runDeterministicPreRpcChecks(tx: TransactionRequest) {
        const signerPolicy = this.kmsSigner.getSignerPolicy();
        const revEval = evaluateTurnkeyEmergencyRevocation(signerPolicy.runtimeEnv ?? process.env);
        if (
            revEval.state === 'ACTIVE_REVOKED' ||
            revEval.state === 'MALFORMED_FAIL_CLOSED' ||
            ((this.kmsSigner.providerType === 'TURNKEY_KMS' || signerPolicy.enforceEmergencyRevocation || signerPolicy.enforceApprovedQ5ReserveBounds) && revEval.revoked)
        ) {
            if (this.kmsSigner.providerType === 'TURNKEY_KMS') {
                throw new TurnkeySigningNotAuthorizedError(
                    [revEval.reasonCode || 'TURNKEY_EMERGENCY_REVOKED', 'TASK_160_READ_ONLY_SAFETY_LOCK_ACTIVE'],
                    'EVM',
                    'controlledSigner.signTransaction'
                );
            }
            throw new AuthorizationBoundaryBreachError('SIGNING_AUTHORIZATION', `${revEval.reasonCode}: ${revEval.reason}`);
        }
        if (!tx.to) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Contract deployment / empty `to` address is prohibited',
                ['to']
            );
        }

        const rawData = typeof tx.data === 'string' && tx.data.trim() !== '' ? tx.data : '0x';
        const rawCalldataHash = keccak256(rawData);
        const rawValue = tx.value != null ? BigInt(tx.value) : 0n;
        const earlyNowMs = Date.now();
        const earlyCheckMs = this.broadcastAuthorizationContext?.currentTimeMs ?? earlyNowMs;

        const authQuotedAmountOutRaw = this.broadcastAuthorization?.quotedOutputAmountRaw !== undefined
            ? BigInt(this.broadcastAuthorization.quotedOutputAmountRaw)
            : undefined;
        const authMinAmountOutRaw = this.broadcastAuthorization?.minimumOutputAmountRaw !== undefined
            ? BigInt(this.broadcastAuthorization.minimumOutputAmountRaw)
            : undefined;
        if (
            this.quotedAmountOutRaw !== undefined &&
            authQuotedAmountOutRaw !== undefined &&
            this.quotedAmountOutRaw !== authQuotedAmountOutRaw
        ) {
            throw new AuthorizationBoundaryBreachError(
                'PRE_FLIGHT_BROADCAST',
                `QUOTED_OUTPUT_MISMATCH: Signer quotedAmountOutRaw (${this.quotedAmountOutRaw}) does not match authorized (${authQuotedAmountOutRaw})`
            );
        }
        if (
            this.expectedMinimumAmountOutRaw !== undefined &&
            authMinAmountOutRaw !== undefined &&
            this.expectedMinimumAmountOutRaw !== authMinAmountOutRaw
        ) {
            throw new AuthorizationBoundaryBreachError(
                'PRE_FLIGHT_BROADCAST',
                `MINIMUM_OUTPUT_MISMATCH: Signer expectedMinimumAmountOutRaw (${this.expectedMinimumAmountOutRaw}) does not match authorized (${authMinAmountOutRaw})`
            );
        }
        if (this.broadcastAuthorization) {
            if (earlyNowMs > this.broadcastAuthorization.validUntil) {
                throw new AuthorizationBoundaryBreachError(
                    'PRE_FLIGHT_BROADCAST',
                    `AUTHORIZATION_EXPIRED: BroadcastAuthorization expired at ${this.broadcastAuthorization.validUntil}`
                );
            }
            if (this.broadcastAuthorization.calldataHash !== rawCalldataHash) {
                throw new AuthorizationBoundaryBreachError(
                    'PRE_FLIGHT_BROADCAST',
                    `CALLDATA_HASH_MISMATCH: Calldata hash ${rawCalldataHash} does not match authorized ${this.broadcastAuthorization.calldataHash}`
                );
            }
        }

        const effectiveQuoteTimestampMs = this.broadcastAuthorization?.quoteTimestamp
            ? this.broadcastAuthorization.quoteTimestamp * 1000
            : this.quoteTimestampMs;
        const effectiveSimTimestampMs = this.broadcastAuthorization?.simulationTimestamp ?? this.simulationTimestampMs;
        const resolvedQuotedOut = authQuotedAmountOutRaw ?? this.quotedAmountOutRaw;
        const resolvedMinOut = authMinAmountOutRaw ?? this.expectedMinimumAmountOutRaw;

        const isLockedTurnkeyCoordinator =
            this.kmsSigner.providerType === 'TURNKEY_KMS' &&
            Array.isArray(signerPolicy.allowedChainIds) &&
            signerPolicy.allowedChainIds.length === 0;

        // Deterministic pre-RPC policy and quote/slippage validation before getNetwork/getTransactionCount/estimateGas/getFeeData/getBalance.
        type PreRpcValidator = {
            validatePreRpcBoundary?: (preview: {
                readonly to?: string;
                readonly value: bigint;
                readonly data: string;
                readonly chainId?: number;
                readonly signerAddress?: string;
                readonly allowEnsResolution?: boolean;
                readonly nonce?: number;
                readonly gasLimit?: bigint;
                readonly maxFeePerGas?: bigint;
                readonly maxPriorityFeePerGas?: bigint;
                readonly authorizationId?: string;
                readonly expectedMinimumAmountOutRaw?: bigint;
                readonly quotedAmountOutRaw?: bigint;
                readonly slippageBps?: number;
                readonly quoteTimestampMs?: number;
                readonly simulationTimestampMs?: number;
                readonly currentTimestampMs?: number;
            }) => void;
        };
        const preRpcValidator = (this.kmsSigner as PreRpcValidator).validatePreRpcBoundary;
        if (!isLockedTurnkeyCoordinator && typeof preRpcValidator === 'function') {
            preRpcValidator.call(this.kmsSigner, {
                to: typeof tx.to === 'string' ? tx.to : undefined,
                value: rawValue,
                data: rawData,
                chainId: tx.chainId != null ? Number(tx.chainId) : (this.expectedChainId ?? this.validatedChainId ?? undefined),
                signerAddress: this.broadcastAuthorization?.signerAddress,
                allowEnsResolution: typeof (this.provider as { resolveName?: unknown } | null)?.resolveName === 'function',
                nonce: tx.nonce != null ? Number(tx.nonce) : undefined,
                gasLimit: tx.gasLimit != null ? BigInt(tx.gasLimit) : undefined,
                maxFeePerGas: tx.maxFeePerGas != null ? BigInt(tx.maxFeePerGas) : undefined,
                maxPriorityFeePerGas: tx.maxPriorityFeePerGas != null ? BigInt(tx.maxPriorityFeePerGas) : undefined,
                authorizationId: this.broadcastAuthorization?.authorizationId,
                expectedMinimumAmountOutRaw: resolvedMinOut,
                quotedAmountOutRaw: resolvedQuotedOut,
                slippageBps: this.slippageBps,
                quoteTimestampMs: effectiveQuoteTimestampMs,
                simulationTimestampMs: effectiveSimTimestampMs,
                currentTimestampMs: earlyCheckMs
            });
        }

        return {
            signerPolicy,
            rawData,
            rawCalldataHash,
            rawValue,
            earlyCheckMs,
            effectiveQuoteTimestampMs,
            effectiveSimTimestampMs,
            resolvedQuotedOut,
            resolvedMinOut,
            isLockedTurnkeyCoordinator,
            preRpcValidator
        };
    }

    public async populateTransaction(tx: TransactionRequest): Promise<TransactionLike<string>> {
        const checks = this.runDeterministicPreRpcChecks(tx);
        if (typeof tx.to === 'string' && !/^0x[0-9a-fA-F]{40}$/.test(tx.to) && this.provider) {
            const resolvedTo = await resolveAddress(tx.to, this.provider);
            validateEvmAddress(resolvedTo, 'ControlledKmsEthersSigner Destination');
            if (!checks.isLockedTurnkeyCoordinator && typeof checks.preRpcValidator === 'function') {
                checks.preRpcValidator.call(this.kmsSigner, {
                    to: resolvedTo,
                    value: checks.rawValue,
                    data: checks.rawData,
                    chainId: tx.chainId != null ? Number(tx.chainId) : (this.expectedChainId ?? this.validatedChainId ?? undefined),
                    signerAddress: this.broadcastAuthorization?.signerAddress,
                    nonce: tx.nonce != null ? Number(tx.nonce) : undefined,
                    gasLimit: tx.gasLimit != null ? BigInt(tx.gasLimit) : undefined,
                    maxFeePerGas: tx.maxFeePerGas != null ? BigInt(tx.maxFeePerGas) : undefined,
                    maxPriorityFeePerGas: tx.maxPriorityFeePerGas != null ? BigInt(tx.maxPriorityFeePerGas) : undefined,
                    authorizationId: this.broadcastAuthorization?.authorizationId,
                    expectedMinimumAmountOutRaw: checks.resolvedMinOut,
                    quotedAmountOutRaw: checks.resolvedQuotedOut,
                    slippageBps: this.slippageBps,
                    quoteTimestampMs: checks.effectiveQuoteTimestampMs,
                    simulationTimestampMs: checks.effectiveSimTimestampMs,
                    currentTimestampMs: checks.earlyCheckMs
                });
            }
            return super.populateTransaction({ ...tx, to: resolvedTo });
        }
        return super.populateTransaction(tx);
    }

    public async signTransaction(tx: TransactionRequest): Promise<string> {
        const {
            signerPolicy,
            rawData,
            rawCalldataHash,
            rawValue,
            earlyCheckMs,
            effectiveQuoteTimestampMs,
            effectiveSimTimestampMs,
            resolvedQuotedOut,
            resolvedMinOut,
            isLockedTurnkeyCoordinator,
            preRpcValidator
        } = this.runDeterministicPreRpcChecks(tx);

        const { chainId: observedProviderChainId } = await this.assertProviderChainIdentity();
        if (isLockedTurnkeyCoordinator) {
            await this.kmsSigner.signTransaction({
                chainId: observedProviderChainId,
                to: typeof tx.to === 'string' ? tx.to : ZERO_ADDRESS,
                value: rawValue,
                data: rawData
            });
        }

        const provider = this.provider;
        if (!provider) {
            throw new AuthorizationBoundaryBreachError(
                'PRE_FLIGHT_BROADCAST',
                'ISOLATED_BROADCAST_PROVIDER_REQUIRED: Broadcast provider is required to sign EIP-1559 transaction'
            );
        }

        const expectedSigner = await this.getAddress();
        if (tx.from != null) {
            const requestedFrom = await resolveAddress(tx.from, provider);
            if (requestedFrom.toLowerCase() !== expectedSigner.toLowerCase()) {
                throw new AuthorizationBoundaryBreachError(
                    'SIGNING_AUTHORIZATION',
                    `SIGNER_ADDRESS_MISMATCH: tx.from ${requestedFrom} does not match KMS key address ${expectedSigner}`
                );
            }
        }

        if (!tx.to) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Contract deployment / empty `to` address is prohibited',
                ['to']
            );
        }
        const resolvedTo = await resolveAddress(tx.to, provider);
        validateEvmAddress(resolvedTo, 'ControlledKmsEthersSigner Destination');

        const chainId = tx.chainId != null ? Number(tx.chainId) : observedProviderChainId;
        if (!Number.isSafeInteger(chainId) || chainId !== observedProviderChainId) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `CHAIN_ID_MISMATCH: Transaction chainId ${chainId} does not match broadcast provider chainId ${observedProviderChainId}`
            );
        }

        const data = rawData;
        const calldataHash = rawCalldataHash;
        const value = rawValue;

        if (!isLockedTurnkeyCoordinator && typeof preRpcValidator === 'function') {
            preRpcValidator.call(this.kmsSigner, {
                to: resolvedTo,
                value,
                data,
                chainId,
                signerAddress: expectedSigner,
                nonce: tx.nonce != null ? Number(tx.nonce) : undefined,
                gasLimit: tx.gasLimit != null ? BigInt(tx.gasLimit) : undefined,
                maxFeePerGas: tx.maxFeePerGas != null ? BigInt(tx.maxFeePerGas) : undefined,
                maxPriorityFeePerGas: tx.maxPriorityFeePerGas != null ? BigInt(tx.maxPriorityFeePerGas) : undefined,
                authorizationId: this.broadcastAuthorization?.authorizationId,
                expectedMinimumAmountOutRaw: resolvedMinOut,
                quotedAmountOutRaw: resolvedQuotedOut,
                slippageBps: this.slippageBps,
                quoteTimestampMs: effectiveQuoteTimestampMs,
                simulationTimestampMs: effectiveSimTimestampMs,
                currentTimestampMs: earlyCheckMs
            });
        }

        const nonce = tx.nonce != null
            ? Number(tx.nonce)
            : await provider.getTransactionCount(expectedSigner, 'pending');
        const gasLimit = tx.gasLimit != null
            ? BigInt(tx.gasLimit)
            : await provider.estimateGas({ from: expectedSigner, to: resolvedTo, data, value });

        let maxFeePerGas = tx.maxFeePerGas != null ? BigInt(tx.maxFeePerGas) : undefined;
        let maxPriorityFeePerGas = tx.maxPriorityFeePerGas != null ? BigInt(tx.maxPriorityFeePerGas) : undefined;
        if (maxFeePerGas === undefined || maxPriorityFeePerGas === undefined) {
            const feeData = await provider.getFeeData();
            maxFeePerGas = maxFeePerGas ?? feeData.maxFeePerGas ?? feeData.gasPrice ?? undefined;
            maxPriorityFeePerGas = maxPriorityFeePerGas ?? feeData.maxPriorityFeePerGas ?? maxFeePerGas;
        }
        if (maxFeePerGas === undefined || maxPriorityFeePerGas === undefined) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Unable to resolve EIP-1559 fee parameters from request or provider',
                ['maxFeePerGas', 'maxPriorityFeePerGas']
            );
        }

        const balanceSource = (this.readProvider as Provider | undefined) || provider;
        if (typeof (balanceSource as any).getBalance !== 'function') {
            throw new AuthorizationBoundaryBreachError(
                'PRE_FLIGHT_BROADCAST',
                'OBSERVED_NATIVE_BALANCE_UNAVAILABLE: Provider must support getBalance() to enforce Q5 reserve and wallet floor.'
            );
        }
        const observedNativeBalanceWei = BigInt((await balanceSource.getBalance(expectedSigner)).toString());
        const nowMs = Date.now();

        const accessList = Array.isArray(tx.accessList)
            ? tx.accessList.map((entry) => Array.isArray(entry)
                ? { address: entry[0], storageKeys: [...entry[1]] }
                : { address: entry.address, storageKeys: [...entry.storageKeys] })
            : undefined;
        const preValidationTimestampMs = this.broadcastAuthorizationContext?.currentTimeMs ?? Math.max(nowMs, Date.now());

        const baseRequest: KmsSigningRequest = {
            chainId,
            to: resolvedTo,
            value,
            data,
            nonce,
            gasLimit,
            maxFeePerGas,
            maxPriorityFeePerGas,
            accessList,
            observedNativeBalanceWei,
            currentTimestampMs: preValidationTimestampMs,
            authorizationId: this.broadcastAuthorization?.authorizationId,
            quotedAmountOutRaw: resolvedQuotedOut,
            expectedMinimumAmountOutRaw: resolvedMinOut,
            slippageBps: this.slippageBps,
            quoteTimestampMs: effectiveQuoteTimestampMs,
            simulationTimestampMs: effectiveSimTimestampMs
        };

        // Fail closed on KMS/Q5 policy (including slippage and quote bounds) before consuming single-use authorizations or requesting operator tokens.
        if (typeof (this.kmsSigner as { validatePolicy?: (req: KmsSigningRequest, addr?: string) => void }).validatePolicy === 'function') {
            (this.kmsSigner as { validatePolicy: (req: KmsSigningRequest, addr?: string) => void }).validatePolicy(baseRequest, expectedSigner);
        }

        if (this.broadcastAuthorization) {
            if (this.broadcastAuthorizationContext) {
                let chainTs = this.broadcastAuthorizationContext.currentChainTimestamp ?? this.currentChainTimestamp;
                if (chainTs === undefined && typeof (balanceSource as any).getBlock === 'function') {
                    const latestBlock = await balanceSource.getBlock('latest');
                    chainTs = latestBlock ? Number(latestBlock.timestamp) : undefined;
                }
                BroadcastAuthorizationGate.consumeAuthorization(
                    this.broadcastAuthorization,
                    {
                        ...this.broadcastAuthorizationContext,
                        currentChainTimestamp: chainTs,
                        currentTimeMs: this.broadcastAuthorizationContext.currentTimeMs ?? nowMs,
                        sourceChainId: chainId,
                        signerAddress: expectedSigner,
                        calldata: data,
                        nonce,
                        gasLimit,
                        maxFeePerGas,
                        maxPriorityFeePerGas
                    },
                    this.replayStore
                );
            } else {
                const replayStore = this.replayStore ?? resolveDefaultDurableReplayStore({
                    env: signerPolicy.runtimeEnv,
                    scope: 'broadcast-authorizations'
                });
                if (nowMs > this.broadcastAuthorization.validUntil) {
                    throw new AuthorizationBoundaryBreachError(
                        'PRE_FLIGHT_BROADCAST',
                        `AUTHORIZATION_EXPIRED: BroadcastAuthorization expired at ${this.broadcastAuthorization.validUntil}`
                    );
                }
                if (this.broadcastAuthorization.sourceChainId !== chainId) {
                    throw new AuthorizationBoundaryBreachError(
                        'PRE_FLIGHT_BROADCAST',
                        `SOURCE_CHAIN_MISMATCH: Context chainId ${chainId} does not match authorized ${this.broadcastAuthorization.sourceChainId}`
                    );
                }
                if (this.broadcastAuthorization.signerAddress.toLowerCase() !== expectedSigner.toLowerCase()) {
                    throw new AuthorizationBoundaryBreachError(
                        'PRE_FLIGHT_BROADCAST',
                        `SIGNER_MISMATCH: KMS signer ${expectedSigner} does not match authorized ${this.broadcastAuthorization.signerAddress}`
                    );
                }
                if (this.broadcastAuthorization.calldataHash !== calldataHash) {
                    throw new AuthorizationBoundaryBreachError(
                        'PRE_FLIGHT_BROADCAST',
                        `CALLDATA_HASH_MISMATCH: Calldata hash ${calldataHash} does not match authorized ${this.broadcastAuthorization.calldataHash}`
                    );
                }
                replayStore.consumeBroadcastAuthorizationAtomic({
                    authorizationId: this.broadcastAuthorization.authorizationId,
                    sourceChainId: this.broadcastAuthorization.sourceChainId,
                    destinationChainId: this.broadcastAuthorization.destinationChainId,
                    signerAddress: this.broadcastAuthorization.signerAddress,
                    calldataHash,
                    expiresAtMs: this.broadcastAuthorization.validUntil,
                    consumedAtMs: nowMs
                });
            }
        }

        const token = this.operatorConfirmationTokenProvider
            ? await this.operatorConfirmationTokenProvider({
                chainId,
                signerAddress: expectedSigner,
                to: resolvedTo,
                value,
                calldataHash,
                nonce,
                gasLimit,
                maxFeePerGas,
                maxPriorityFeePerGas,
                authorizationId: this.broadcastAuthorization?.authorizationId
            })
            : this.operatorConfirmationToken;

        const signingCurrentTimestampMs = this.broadcastAuthorizationContext?.currentTimeMs ?? Math.max(nowMs, Date.now());
        const request: KmsSigningRequest = {
            ...baseRequest,
            currentTimestampMs: signingCurrentTimestampMs
        };

        const signed = await this.kmsSigner.signTransaction(request, token);

        const auditRecord: SignerProvenanceAuditRecord = {
            providerType: signed.providerType,
            keyId: signed.keyId,
            environment: this.kmsSigner.environment,
            signerAddress: expectedSigner,
            chainId,
            to: resolvedTo,
            valueWei: value.toString(),
            calldataDigestHex: calldataHash.slice(2),
            nonce,
            gasLimit: gasLimit.toString(),
            maxFeePerGas: maxFeePerGas.toString(),
            maxPriorityFeePerGas: maxPriorityFeePerGas.toString(),
            txHash: signed.transactionHash,
            signatureTimestamp: signed.signatureTimestamp,
            broadcastAuthorizationId: this.broadcastAuthorization?.authorizationId
        };
        assertSanitizedSecurityTelemetry(auditRecord as unknown as Record<string, unknown>);
        this.auditTrail.push(auditRecord);

        return signed.rawTransaction;
    }

    public async signMessage(message: string | Uint8Array): Promise<string> {
        await this.getAddress();
        return this.kmsSigner.signMessage(message);
    }

    public async signTypedData(
        _domain: TypedDataDomain,
        _types: Record<string, TypedDataField[]>,
        _value: Record<string, any>
    ): Promise<string> {
        throw new SecurityPolicyViolationError(
            'KMS Signer Policy Breach: Typed-data EIP-712 signing is not enabled on ControlledKmsEthersSigner',
            ['signTypedData']
        );
    }
}

export interface AuthoritativeTimestampValidationOptions {
    readonly nowMs?: number;
    readonly maxAgeMs?: number;
    readonly notBeforeMs?: number;
    readonly notBeforeLabel?: string;
    readonly maxFutureSkewMs?: number;
}

/**
 * Validates that an execution quote or simulation observation timestamp is
 * an authoritative, non-zero, finite epoch millisecond timestamp within policy TTL
 * and chronological ordering bounds. Fails closed without synthesizing fallback clocks.
 */
export function validateAuthoritativeTimestampMs(
    timestampMs: number | undefined | null,
    label: string,
    options?: AuthoritativeTimestampValidationOptions
): number {
    const nowMs = options?.nowMs !== undefined ? options.nowMs : Date.now();
    if (!Number.isFinite(nowMs) || nowMs <= 0) {
        throw new QuoteFreshnessExpiredError(
            0,
            options?.maxAgeMs ?? Q5_APPROVED_MAX_FRESHNESS_MS,
            'Invalid reference nowMs timestamp'
        );
    }
    const maxAgeMs = options?.maxAgeMs ?? Q5_APPROVED_MAX_FRESHNESS_MS;
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
        throw new SecurityPolicyViolationError(
            `${label} validation maxAgeMs must be a positive finite millisecond interval`,
            ['maxAgeMs']
        );
    }
    if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
        throw new SecurityPolicyViolationError(
            `${label} must be a positive finite epoch millisecond timestamp (fail-closed; unsafe fallbacks prohibited)`,
            [label]
        );
    }
    const maxFutureSkewMs = options?.maxFutureSkewMs ?? 0;
    if (timestampMs > nowMs + maxFutureSkewMs) {
        throw new SecurityPolicyViolationError(
            `${label} (${timestampMs}) cannot be in the future relative to reference clock (${nowMs})`,
            [label]
        );
    }
    if (nowMs - timestampMs > maxAgeMs) {
        throw new QuoteFreshnessExpiredError(
            nowMs - timestampMs,
            maxAgeMs,
            `${label} (${timestampMs}) expired against reference clock (${nowMs}); maxAgeMs=${maxAgeMs}`
        );
    }
    if (options?.notBeforeMs !== undefined) {
        if (!Number.isFinite(options.notBeforeMs) || options.notBeforeMs <= 0) {
            throw new SecurityPolicyViolationError(
                `${options.notBeforeLabel ?? 'notBeforeMs'} must be a positive finite epoch millisecond timestamp`,
                [options.notBeforeLabel ?? 'notBeforeMs']
            );
        }
        if (timestampMs < options.notBeforeMs) {
            throw new SecurityPolicyViolationError(
                `${label} (${timestampMs}) precedes ${options.notBeforeLabel ?? 'prior observation'} (${options.notBeforeMs})`,
                [label]
            );
        }
    }
    return timestampMs;
}
