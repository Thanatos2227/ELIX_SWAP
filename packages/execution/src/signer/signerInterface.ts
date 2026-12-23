export type SignerEnvironment = 'LOCAL' | 'TESTNET' | 'STAGING' | 'PRODUCTION';

export type KmsProviderType = 'AWS_KMS' | 'GCP_KMS' | 'AZURE_KEY_VAULT' | 'HASHICORP_VAULT' | 'LOCAL_DEV_HSM' | 'TURNKEY_KMS';

export type SignerExecutionMode = 'AUTO' | 'KMS' | 'SCOPED_KEY';

export interface TokenCapPolicyRule {
    readonly chainId: number;
    readonly tokenAddress: string;
    readonly symbol?: string;
    readonly decimals: number;
    readonly maxTransferAmountRaw: bigint;
    readonly maxApprovalAmountRaw: bigint;
    readonly exactApprovalOnly?: boolean;
}

export interface SignerPolicy {
    readonly allowedChainIds: number[];
    readonly maxTransactionValueWei: bigint;
    /** Explicit maximum EIP-1559 gas limit allowed by policy. Missing/<=0 fails closed. */
    readonly maxGasLimit?: bigint;
    /** Independent maxFeePerGas ceiling (wei). Takes precedence over deprecated `maxGasPriceWei`. */
    readonly maxFeePerGasWei?: bigint;
    /** Independent maxPriorityFeePerGas ceiling (wei). Missing/<0 fails closed. */
    readonly maxPriorityFeePerGasWei?: bigint;
    /** @deprecated Use `maxFeePerGasWei` and `maxPriorityFeePerGasWei` independently. */
    readonly maxGasPriceWei?: bigint;
    readonly destinationAllowlist: string[];
    readonly requireOperatorConfirmation: boolean;
    readonly allowUnboundedApprovals: boolean;
    /**
     * When true, `validatePolicy` fails closed unless `nonce`, `gasLimit`,
     * `maxFeePerGas`, and `maxPriorityFeePerGas` are explicitly provided.
     */
    readonly requireExplicitTxParameters?: boolean;
    /**
     * @deprecated Global scalar cap is insufficient across token decimals.
     * Prefer `tokenCapPolicies` keyed by `${chainId}:${tokenAddress.toLowerCase()}`.
     */
    readonly maxTokenApprovalAmount?: bigint;
    /** Token-specific transfer/approval policy keyed by `${chainId}:${tokenAddress.toLowerCase()}`. */
    readonly tokenCapPolicies?: Readonly<Record<string, TokenCapPolicyRule>>;
    /** Enables owner-approved Q5 0.05 ETH principal + 0.08/0.17 ETH reserve + 0.22 ETH floor bounds. */
    readonly enforceApprovedQ5ReserveBounds?: boolean;
    /** Requires single-use bound OperatorConfirmationTokenEnvelope instead of raw static token strings. */
    readonly requireSingleUseConfirmationToken?: boolean;
    /** Optional HMAC verification secret for bound single-use confirmation tokens. */
    readonly confirmationTokenHmacSecret?: string;
    /** Explicit maximum allowed slippage bps for swap calldata validation when configured. */
    readonly maxSlippageBps?: number;
    /** Enforces fail-closed TURNKEY_EMERGENCY_REVOKED gate check on signing. */
    readonly enforceEmergencyRevocation?: boolean;
    /** Optional environment source used to evaluate TURNKEY_EMERGENCY_REVOKED during testing/runtime. */
    readonly runtimeEnv?: Record<string, string | undefined>;
}

export interface KmsAccessListEntry {
    readonly address: string;
    readonly storageKeys: readonly string[];
}

/**
 * EIP-1559 (type 2) transaction signing request.
 *
 * Defaulting rules (when `SignerPolicy.requireExplicitTxParameters` is not set):
 * - `nonce`: defaults to `0`
 * - `gasLimit`: defaults to `21000n`
 * - `maxFeePerGas` and `maxPriorityFeePerGas`: default to `0n` when BOTH are omitted.
 *   Providing `maxPriorityFeePerGas` without an explicit `maxFeePerGas` is always rejected
 *   fail-closed by `validatePolicy` (resolves L-160-1).
 * - `accessList`: defaults to `[]`
 */
export interface KmsSigningRequest {
    readonly chainId: number;
    readonly to: string;
    readonly value: bigint;
    readonly data: string;
    readonly nonce?: number;
    readonly gasLimit?: bigint;
    readonly maxFeePerGas?: bigint;
    readonly maxPriorityFeePerGas?: bigint;
    readonly accessList?: readonly KmsAccessListEntry[];
    readonly authorizationId?: string;
    readonly expectedStepAmountRaw?: bigint;
    readonly expectedStepTokenAddress?: string;
    readonly expectedStepSpenderAddress?: string;
    readonly expectedMinimumAmountOutRaw?: bigint;
    readonly quotedAmountOutRaw?: bigint;
    readonly slippageBps?: number;
    readonly quoteTimestampMs?: number;
    readonly simulationTimestampMs?: number;
    readonly currentTimestampMs?: number;
    readonly isApprovalOrCancel?: boolean;
    readonly observedNativeBalanceWei?: bigint;
}

export interface KmsSignedTransaction {
    readonly rawTransaction: string;
    readonly transactionHash: string;
    readonly keyId: string;
    readonly providerType: KmsProviderType;
    readonly signatureTimestamp: number;
}

export interface ISecureSignerProvider {
    readonly environment: SignerEnvironment;
    readonly keyId: string;
    readonly providerType: KmsProviderType;
    
    getAddress(): Promise<string>;
    getSignerPolicy(): SignerPolicy;
    signTransaction(request: KmsSigningRequest, operatorConfirmationToken?: string): Promise<KmsSignedTransaction>;
    signMessage(message: Uint8Array | string): Promise<string>;
    validatePolicy(request: KmsSigningRequest): void;
}
