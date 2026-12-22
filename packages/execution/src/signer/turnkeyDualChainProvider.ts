import { AbstractSigner, Provider, TransactionRequest, TypedDataDomain, TypedDataField, getAddress } from 'ethers';
import {
    TurnkeySigningNotAuthorizedError,
    ZERO_ADDRESS,
    validateEvmAddress
} from '@elis/contracts';
import {
    ISecureSignerProvider,
    KmsProviderType,
    KmsSignedTransaction,
    KmsSigningRequest,
    SignerEnvironment,
    SignerPolicy
} from './signerInterface';
import { evaluateTurnkeyEmergencyRevocation, TurnkeyEmergencyRevocationEvaluation } from './q5PolicyConstants';
import {
    ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
    ELIXSWAP_TURNKEY_DEV_SERVICE_USER_NAME,
    ELIXSWAP_TURNKEY_DEV_WALLET_ID,
    TurnkeyAuthenticationError,
    TurnkeyHealthCheckResult,
    TurnkeyPolicyRecord,
    TurnkeyReadOnlyClient,
    TurnkeyWalletAccount
} from './turnkeyClient';

const SOLANA_ADDRESS_STRICT_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOLANA_ALL_ONES_PLACEHOLDER = '11111111111111111111111111111111';
const EVM_STRICT_ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;

export interface TurnkeyVerifiedEvmAccount {
    readonly chainFamily: 'EVM';
    readonly address: string;
    readonly organizationId: string;
    readonly walletId: string;
    readonly curve: string;
    readonly addressFormat: string;
    readonly path?: string;
    readonly verifiedAtMs: number;
}

export interface TurnkeyVerifiedSolanaAccount {
    readonly chainFamily: 'SOLANA';
    readonly address: string;
    readonly organizationId: string;
    readonly walletId: string;
    readonly curve: string;
    readonly addressFormat: string;
    readonly path?: string;
    readonly verifiedAtMs: number;
}

export interface TurnkeyRootQuorumVerification {
    readonly status: 'VERIFIED_EXCLUDED' | 'NOT_VERIFIABLE_WITH_CURRENT_ACCESS';
    readonly serviceUserExcludedFromRootQuorum: boolean;
    readonly meetsModelBQuorum?: boolean;
    readonly threshold?: number;
    readonly rootUserCount?: number;
    readonly distinctNonServiceUsers?: number;
    readonly separateOperatorsRequired?: boolean;
    readonly reason?: string;
}

export interface TurnkeyDevelopmentWalletVerificationResult {
    readonly verified: true;
    readonly environment: 'DEVELOPMENT';
    readonly readOnly: true;
    readonly signingEnabled: false;
    readonly health: TurnkeyHealthCheckResult;
    readonly serviceUserId: string;
    readonly serviceUserName: string;
    readonly walletId: string;
    readonly evmAccount: TurnkeyVerifiedEvmAccount;
    readonly solanaAccount: TurnkeyVerifiedSolanaAccount;
    readonly observedPolicies: readonly TurnkeyPolicyRecord[];
    readonly rootQuorumVerification: TurnkeyRootQuorumVerification;
    readonly verifiedAtMs: number;
}

export interface TurnkeySigningAuthorizationStatus {
    readonly authorized: false;
    readonly reasonCodes: readonly string[];
    readonly evaluatedPrerequisites: {
        readonly credentialsValid: boolean;
        readonly organizationVerified: boolean;
        readonly serviceUserVerified: boolean;
        readonly walletVerified: boolean;
        readonly evmAccountVerified: boolean;
        readonly solanaAccountVerified: boolean;
        readonly rootQuorumExcludedVerified: boolean;
        readonly modelBQuorumVerified: boolean;
        readonly emergencyRevocationCleared: boolean;
        readonly turnkeyPolicyVerified: boolean;
        readonly elixswapExecutionAuthorized: boolean;
        readonly task160ReadOnlySafetyLockActive: true;
    };
    readonly emergencyRevocation?: TurnkeyEmergencyRevocationEvaluation;
}

export interface TurnkeySigningReadinessReport {
    readonly authorized: false;
    readonly readyForPolicyCommissioningReview: boolean;
    readonly modelBQuorumVerified: boolean;
    readonly serviceUserExcludedFromRootQuorum: boolean;
    readonly emergencyRevocation: TurnkeyEmergencyRevocationEvaluation;
    readonly reasonCodes: readonly string[];
}

export interface TurnkeyPolicyVerificationEvidence {
    readonly turnkeyPolicyVerified: boolean;
    readonly verifiedPolicyIds: readonly string[];
    readonly elixswapExecutionAuthorized: boolean;
}

export interface VerifyDevelopmentWalletOptions {
    readonly expectedEvmAddress?: string;
    readonly expectedSolanaAddress?: string;
    readonly requireExpectedAddresses?: boolean;
    readonly enforceCanonicalDevIdentifiers?: boolean;
    readonly checkPolicies?: boolean;
}

function isEvmAccountDescriptor(account: TurnkeyWalletAccount): boolean {
    const fmt = account.addressFormat?.toUpperCase() || '';
    const curve = account.curve?.toUpperCase() || '';
    return fmt === 'ADDRESS_FORMAT_ETHEREUM' || curve === 'CURVE_SECP256K1';
}

function isSolanaAccountDescriptor(account: TurnkeyWalletAccount): boolean {
    const fmt = account.addressFormat?.toUpperCase() || '';
    const curve = account.curve?.toUpperCase() || '';
    return fmt === 'ADDRESS_FORMAT_SOLANA' || curve === 'CURVE_ED25519';
}

export function validateTurnkeyEvmAddressStrict(address: string): string {
    const trimmed = address.trim();
    if (!EVM_STRICT_ADDRESS_REGEX.test(trimmed)) {
        throw new TurnkeyAuthenticationError(
            `Turnkey returned malformed EVM account address "${trimmed}"`,
            'verify_evm_account'
        );
    }
    const checksummed = getAddress(validateEvmAddress(trimmed, 'Turnkey EVM Account'));
    if (checksummed.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        throw new TurnkeyAuthenticationError('Turnkey EVM account address cannot be the zero address.', 'verify_evm_account');
    }
    return checksummed;
}

export function validateTurnkeySolanaAddressStrict(address: string): string {
    const trimmed = address.trim();
    if (!SOLANA_ADDRESS_STRICT_REGEX.test(trimmed)) {
        throw new TurnkeyAuthenticationError(
            `Turnkey returned invalid Solana Base58 account address "${trimmed}"`,
            'verify_solana_account'
        );
    }
    if (trimmed === SOLANA_ALL_ONES_PLACEHOLDER || /^1{32,44}$/.test(trimmed)) {
        throw new TurnkeyAuthenticationError(
            'Turnkey Solana account address cannot be an all-ones placeholder.',
            'verify_solana_account'
        );
    }
    return trimmed;
}

export function selectAndVerifyEvmAccount(params: {
    readonly accounts: readonly TurnkeyWalletAccount[];
    readonly organizationId: string;
    readonly walletId: string;
    readonly expectedEvmAddress?: string;
}): TurnkeyVerifiedEvmAccount {
    const scoped = params.accounts.filter(
        (acc) =>
            acc.organizationId === params.organizationId &&
            acc.walletId === params.walletId &&
            isEvmAccountDescriptor(acc)
    );
    if (scoped.length === 0) {
        throw new TurnkeyAuthenticationError(
            `No verified EVM account found inside Turnkey wallet "${params.walletId}" for organization "${params.organizationId}".`,
            'discover_evm_account'
        );
    }

    let matchedAccount: TurnkeyWalletAccount | undefined;
    if (params.expectedEvmAddress) {
        const expectedCanonical = validateTurnkeyEvmAddressStrict(params.expectedEvmAddress);
        const matches = scoped.filter((acc) => validateTurnkeyEvmAddressStrict(acc.address).toLowerCase() === expectedCanonical.toLowerCase());
        if (matches.length === 0) {
            throw new TurnkeyAuthenticationError(
                `Turnkey EVM account mismatch: expected ${expectedCanonical} inside wallet "${params.walletId}" (found ${scoped.length} non-matching EVM account(s)).`,
                'verify_evm_account'
            );
        }
        if (matches.length > 1) {
            throw new TurnkeyAuthenticationError(
                `Ambiguous duplicate EVM accounts matching ${expectedCanonical} inside Turnkey wallet "${params.walletId}".`,
                'verify_evm_account'
            );
        }
        matchedAccount = matches[0];
    } else {
        if (scoped.length > 1) {
            throw new TurnkeyAuthenticationError(
                `Ambiguous multiple EVM accounts (${scoped.length}) in wallet "${params.walletId}"; specify expectedEvmAddress explicitly.`,
                'verify_evm_account'
            );
        }
        matchedAccount = scoped[0];
    }

    if (matchedAccount.curve.toUpperCase() !== 'CURVE_SECP256K1' || matchedAccount.addressFormat.toUpperCase() !== 'ADDRESS_FORMAT_ETHEREUM') {
        throw new TurnkeyAuthenticationError(
            `EVM account curve/format mismatch: curve="${matchedAccount.curve}", addressFormat="${matchedAccount.addressFormat}".`,
            'verify_evm_account'
        );
    }

    const address = validateTurnkeyEvmAddressStrict(matchedAccount.address);
    return {
        chainFamily: 'EVM',
        address,
        organizationId: matchedAccount.organizationId,
        walletId: matchedAccount.walletId,
        curve: matchedAccount.curve,
        addressFormat: matchedAccount.addressFormat,
        path: matchedAccount.path,
        verifiedAtMs: Date.now()
    };
}

export function selectAndVerifySolanaAccount(params: {
    readonly accounts: readonly TurnkeyWalletAccount[];
    readonly organizationId: string;
    readonly walletId: string;
    readonly expectedSolanaAddress?: string;
}): TurnkeyVerifiedSolanaAccount {
    const scoped = params.accounts.filter(
        (acc) =>
            acc.organizationId === params.organizationId &&
            acc.walletId === params.walletId &&
            isSolanaAccountDescriptor(acc)
    );
    if (scoped.length === 0) {
        throw new TurnkeyAuthenticationError(
            `No verified Solana account found inside Turnkey wallet "${params.walletId}" for organization "${params.organizationId}".`,
            'discover_solana_account'
        );
    }

    let matchedAccount: TurnkeyWalletAccount | undefined;
    if (params.expectedSolanaAddress) {
        const expectedCanonical = validateTurnkeySolanaAddressStrict(params.expectedSolanaAddress);
        const matches = scoped.filter((acc) => validateTurnkeySolanaAddressStrict(acc.address) === expectedCanonical);
        if (matches.length === 0) {
            throw new TurnkeyAuthenticationError(
                `Turnkey Solana account mismatch: expected ${expectedCanonical} inside wallet "${params.walletId}" (found ${scoped.length} non-matching Solana account(s)).`,
                'verify_solana_account'
            );
        }
        if (matches.length > 1) {
            throw new TurnkeyAuthenticationError(
                `Ambiguous duplicate Solana accounts matching ${expectedCanonical} inside Turnkey wallet "${params.walletId}".`,
                'verify_solana_account'
            );
        }
        matchedAccount = matches[0];
    } else {
        if (scoped.length > 1) {
            throw new TurnkeyAuthenticationError(
                `Ambiguous multiple Solana accounts (${scoped.length}) in wallet "${params.walletId}"; specify expectedSolanaAddress explicitly.`,
                'verify_solana_account'
            );
        }
        matchedAccount = scoped[0];
    }

    if (matchedAccount.curve.toUpperCase() !== 'CURVE_ED25519' || matchedAccount.addressFormat.toUpperCase() !== 'ADDRESS_FORMAT_SOLANA') {
        throw new TurnkeyAuthenticationError(
            `Solana account curve/format mismatch: curve="${matchedAccount.curve}", addressFormat="${matchedAccount.addressFormat}".`,
            'verify_solana_account'
        );
    }

    const address = validateTurnkeySolanaAddressStrict(matchedAccount.address);
    return {
        chainFamily: 'SOLANA',
        address,
        organizationId: matchedAccount.organizationId,
        walletId: matchedAccount.walletId,
        curve: matchedAccount.curve,
        addressFormat: matchedAccount.addressFormat,
        path: matchedAccount.path,
        verifiedAtMs: Date.now()
    };
}

/**
 * Dual-chain Turnkey coordinator implementing strict read-only identity/account
 * verification and an unbypassable Task 160 signing safety lock
 * (`TURNKEY_SIGNING_NOT_AUTHORIZED`).
 */
export class TurnkeyDualChainCoordinator implements ISecureSignerProvider {
    public readonly environment: SignerEnvironment;
    public readonly keyId: string;
    public readonly providerType: KmsProviderType = 'TURNKEY_KMS';
    public readonly client: TurnkeyReadOnlyClient;

    private readonly signerPolicy: SignerPolicy;
    private readonly policyEvidence: TurnkeyPolicyVerificationEvidence;
    private readonly runtimeEnv?: Record<string, string | undefined>;
    private verificationState: TurnkeyDevelopmentWalletVerificationResult | null = null;

    constructor(params: {
        readonly client: TurnkeyReadOnlyClient;
        readonly signerPolicy?: SignerPolicy;
        readonly environment?: SignerEnvironment;
        readonly policyEvidence?: TurnkeyPolicyVerificationEvidence;
        readonly runtimeEnv?: Record<string, string | undefined>;
    }) {
        const env = params.environment ?? 'TESTNET';
        if (env === 'PRODUCTION' || env === 'STAGING') {
            throw new TurnkeySigningNotAuthorizedError(
                [`TURNKEY_ENVIRONMENT_NOT_COMMISSIONED:${env}`],
                'GENERAL',
                'TURNKEY_PROVIDER_INIT'
            );
        }
        this.client = params.client;
        this.environment = env;
        this.runtimeEnv = params.runtimeEnv;
        this.keyId = `turnkey:${params.client.config.organizationId}:${params.client.config.walletId}`;
        this.signerPolicy = params.signerPolicy ?? {
            allowedChainIds: [],
            maxTransactionValueWei: 0n,
            maxGasLimit: 0n,
            maxFeePerGasWei: 0n,
            maxPriorityFeePerGasWei: 0n,
            destinationAllowlist: [],
            requireOperatorConfirmation: true,
            allowUnboundedApprovals: false,
            requireExplicitTxParameters: true,
            enforceEmergencyRevocation: true
        };
        this.policyEvidence = params.policyEvidence ?? {
            turnkeyPolicyVerified: false,
            verifiedPolicyIds: [],
            elixswapExecutionAuthorized: false
        };
    }

    /**
     * Performs strict read-only verification against Turnkey organization,
     * service user, wallet, and EVM + Solana accounts without signing or broadcasting.
     */
    public async verifyDevelopmentWalletIdentity(
        options: VerifyDevelopmentWalletOptions = {}
    ): Promise<TurnkeyDevelopmentWalletVerificationResult> {
        const enforceCanonicalDev = options.enforceCanonicalDevIdentifiers ?? true;
        if (enforceCanonicalDev) {
            if (this.client.config.serviceUserId !== ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID) {
                throw new TurnkeyAuthenticationError(
                    `Unexpected Turnkey serviceUserId "${this.client.config.serviceUserId}"; expected canonical dev backend ID "${ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID}".`,
                    'verify_service_user'
                );
            }
            if (this.client.config.serviceUserName !== ELIXSWAP_TURNKEY_DEV_SERVICE_USER_NAME) {
                throw new TurnkeyAuthenticationError(
                    `Unexpected Turnkey serviceUserName "${this.client.config.serviceUserName}"; expected "${ELIXSWAP_TURNKEY_DEV_SERVICE_USER_NAME}".`,
                    'verify_service_user'
                );
            }
            if (this.client.config.walletId !== ELIXSWAP_TURNKEY_DEV_WALLET_ID) {
                throw new TurnkeyAuthenticationError(
                    `Unexpected Turnkey walletId "${this.client.config.walletId}"; expected canonical dev wallet ID "${ELIXSWAP_TURNKEY_DEV_WALLET_ID}".`,
                    'verify_wallet'
                );
            }
        }

        if (options.requireExpectedAddresses && (!options.expectedEvmAddress || !options.expectedSolanaAddress)) {
            throw new TurnkeyAuthenticationError(
                'Expected EVM and Solana public addresses must both be configured when requireExpectedAddresses is enabled.',
                'verify_accounts'
            );
        }

        const health = await this.client.performReadOnlyHealthCheck();
        const user = await this.client.getUser(this.client.config.serviceUserId);
        if (user.isRootUser === true || user.userName.toUpperCase().includes('ROOT')) {
            throw new TurnkeyAuthenticationError('Root Turnkey service user rejected by security boundary.', 'verify_user');
        }
        if (user.userId !== this.client.config.serviceUserId || user.userName !== this.client.config.serviceUserName) {
            throw new TurnkeyAuthenticationError(
                `Turnkey service user identity mismatch: expected (${this.client.config.serviceUserId}, ${this.client.config.serviceUserName}), received (${user.userId}, ${user.userName}).`,
                'verify_user'
            );
        }
        if (user.organizationId && user.organizationId !== this.client.config.organizationId) {
            throw new TurnkeyAuthenticationError(
                `Service user belongs to wrong organization "${user.organizationId}" (expected "${this.client.config.organizationId}").`,
                'verify_user'
            );
        }

        const wallet = await this.client.getWallet(this.client.config.walletId);
        if (wallet.walletId !== this.client.config.walletId) {
            throw new TurnkeyAuthenticationError(
                `Wallet ID mismatch: expected "${this.client.config.walletId}", received "${wallet.walletId}".`,
                'verify_wallet'
            );
        }
        if (wallet.organizationId && wallet.organizationId !== this.client.config.organizationId) {
            throw new TurnkeyAuthenticationError(
                `Wallet belongs to wrong organization "${wallet.organizationId}" (expected "${this.client.config.organizationId}").`,
                'verify_wallet'
            );
        }

        const accounts = await this.client.getWalletAccounts(this.client.config.walletId);
        const evmAccount = selectAndVerifyEvmAccount({
            accounts,
            organizationId: this.client.config.organizationId,
            walletId: this.client.config.walletId,
            expectedEvmAddress: options.expectedEvmAddress
        });
        const solanaAccount = selectAndVerifySolanaAccount({
            accounts,
            organizationId: this.client.config.organizationId,
            walletId: this.client.config.walletId,
            expectedSolanaAddress: options.expectedSolanaAddress
        });

        const observedPolicies = options.checkPolicies === false
            ? []
            : await this.client.listPolicies();

        let rootQuorumVerification: TurnkeyRootQuorumVerification;
        try {
            const orgConfigs = await this.client.getOrganizationConfigs();
            const quorum = orgConfigs?.configs?.quorum ?? orgConfigs?.config?.quorum;
            if (
                !quorum ||
                typeof quorum.threshold !== 'number' ||
                !Number.isInteger(quorum.threshold) ||
                quorum.threshold < 1 ||
                !Array.isArray(quorum.userIds) ||
                quorum.userIds.length === 0 ||
                quorum.userIds.some((id) => typeof id !== 'string' || id.trim() === '')
            ) {
                rootQuorumVerification = {
                    status: 'NOT_VERIFIABLE_WITH_CURRENT_ACCESS',
                    serviceUserExcludedFromRootQuorum: false,
                    reason: 'Turnkey get_organization_configs response did not contain a valid quorum schema.'
                };
            } else {
                const serviceIdLower = this.client.config.serviceUserId.toLowerCase();
                const inRootQuorum = quorum.userIds.some((id) => id.trim().toLowerCase() === serviceIdLower);
                if (inRootQuorum) {
                    throw new TurnkeyAuthenticationError(
                        `Service user "${this.client.config.serviceUserId}" is a member of Turnkey organization rootQuorum; separate non-service operator quorum is required.`,
                        'verify_root_quorum'
                    );
                }
                const distinctNonServiceUsers = new Set(quorum.userIds.map((id) => id.trim().toLowerCase())).size;
                const meetsThreshold = distinctNonServiceUsers >= quorum.threshold;
                const meetsModelBQuorum = Boolean(
                    !inRootQuorum &&
                    quorum.threshold >= 2 &&
                    distinctNonServiceUsers >= 3 &&
                    quorum.userIds.length >= 3
                );
                rootQuorumVerification = meetsThreshold
                    ? {
                        status: 'VERIFIED_EXCLUDED',
                        serviceUserExcludedFromRootQuorum: true,
                        meetsModelBQuorum,
                        threshold: quorum.threshold,
                        rootUserCount: quorum.userIds.length,
                        distinctNonServiceUsers,
                        separateOperatorsRequired: true,
                        reason: meetsModelBQuorum
                            ? 'Model B 2-of-3 human rootQuorum verified with service user excluded.'
                            : `Service user excluded, but Model B 2-of-3 human quorum NOT met (threshold=${quorum.threshold}, distinctNonServiceUsers=${distinctNonServiceUsers}).`
                    }
                    : {
                        status: 'NOT_VERIFIABLE_WITH_CURRENT_ACCESS',
                        serviceUserExcludedFromRootQuorum: true,
                        meetsModelBQuorum: false,
                        threshold: quorum.threshold,
                        rootUserCount: quorum.userIds.length,
                        distinctNonServiceUsers,
                        separateOperatorsRequired: false,
                        reason: 'Distinct non-service root quorum user count is below quorum threshold.'
                    };
            }
        } catch (err) {
            if (err instanceof TurnkeyAuthenticationError && /rootQuorum/i.test(err.message)) {
                throw err;
            }
            rootQuorumVerification = {
                status: 'NOT_VERIFIABLE_WITH_CURRENT_ACCESS',
                serviceUserExcludedFromRootQuorum: false,
                reason: `get_organization_configs unavailable or rejected (${(err as Error)?.message || 'UNVERIFIED'}).`
            };
        }

        const result: TurnkeyDevelopmentWalletVerificationResult = {
            verified: true,
            environment: 'DEVELOPMENT',
            readOnly: true,
            signingEnabled: false,
            health,
            serviceUserId: user.userId,
            serviceUserName: user.userName,
            walletId: wallet.walletId,
            evmAccount,
            solanaAccount,
            observedPolicies,
            rootQuorumVerification,
            verifiedAtMs: Date.now()
        };
        this.verificationState = result;
        return result;
    }

    public getVerificationState(): TurnkeyDevelopmentWalletVerificationResult | null {
        return this.verificationState;
    }

    /**
     * Evaluates all signing authorization prerequisites.
     * During Task 160, signing ALWAYS remains blocked (`authorized: false`) even when
     * dev wallet identity is verified, ensuring fail-closed isolation until exact
     * Turnkey policy rules and ElixSwap authorization are independently audited.
     */
    public evaluateSigningAuthorization(
        chainFamily: 'EVM' | 'SOLANA' | 'GENERAL' = 'GENERAL',
        envOverride?: Record<string, string | undefined>
    ): TurnkeySigningAuthorizationStatus {
        const state = this.verificationState;
        const credentialsValid = Boolean(this.client?.config?.organizationId && this.client?.config?.apiPublicKey);
        const organizationVerified = Boolean(state?.verified && state.health.organizationId === this.client.config.organizationId);
        const serviceUserVerified = Boolean(state?.verified && state.serviceUserId === this.client.config.serviceUserId);
        const walletVerified = Boolean(state?.verified && state.walletId === this.client.config.walletId);
        const evmAccountVerified = Boolean(state?.verified && state.evmAccount?.address);
        const solanaAccountVerified = Boolean(state?.verified && state.solanaAccount?.address);
        const rootQuorumExcludedVerified = Boolean(
            state?.verified &&
            state.rootQuorumVerification?.status === 'VERIFIED_EXCLUDED' &&
            state.rootQuorumVerification?.serviceUserExcludedFromRootQuorum
        );
        const modelBQuorumVerified = Boolean(
            state?.verified &&
            state.rootQuorumVerification?.serviceUserExcludedFromRootQuorum &&
            state.rootQuorumVerification?.meetsModelBQuorum
        );
        const emergencyRevocation = evaluateTurnkeyEmergencyRevocation(envOverride ?? this.runtimeEnv ?? process.env);
        const emergencyRevocationCleared = !emergencyRevocation.revoked;

        const observedPolicyIds = new Set((state?.observedPolicies || []).map((p) => p.policyId));
        const turnkeyPolicyVerified = Boolean(
            this.policyEvidence.turnkeyPolicyVerified &&
            this.policyEvidence.verifiedPolicyIds.length > 0 &&
            this.policyEvidence.verifiedPolicyIds.every((id) => observedPolicyIds.has(id))
        );
        const elixswapExecutionAuthorized = Boolean(
            this.policyEvidence.elixswapExecutionAuthorized &&
            this.signerPolicy.allowedChainIds.length > 0 &&
            this.signerPolicy.maxTransactionValueWei > 0n
        );

        const reasonCodes: string[] = [];
        if (emergencyRevocation.reasonCode) reasonCodes.push(emergencyRevocation.reasonCode);
        if (!credentialsValid) reasonCodes.push('TURNKEY_CREDENTIALS_MISSING_OR_INVALID');
        if (!organizationVerified) reasonCodes.push('TURNKEY_ORGANIZATION_UNVERIFIED');
        if (!serviceUserVerified) reasonCodes.push('TURNKEY_SERVICE_USER_UNVERIFIED');
        if (!walletVerified) reasonCodes.push('TURNKEY_WALLET_UNVERIFIED');
        if (chainFamily === 'EVM' || chainFamily === 'GENERAL') {
            if (!evmAccountVerified) reasonCodes.push('TURNKEY_EVM_ACCOUNT_UNVERIFIED');
        }
        if (chainFamily === 'SOLANA' || chainFamily === 'GENERAL') {
            if (!solanaAccountVerified) reasonCodes.push('TURNKEY_SOLANA_ACCOUNT_UNVERIFIED');
        }
        if (!rootQuorumExcludedVerified) reasonCodes.push('TURNKEY_ROOT_QUORUM_UNVERIFIED');
        if (!modelBQuorumVerified) reasonCodes.push('TURNKEY_MODEL_B_QUORUM_NOT_MET');
        if (!turnkeyPolicyVerified) reasonCodes.push('TURNKEY_POLICY_NOT_INDEPENDENTLY_VERIFIED');
        if (!elixswapExecutionAuthorized) reasonCodes.push('ELIXSWAP_SIGNING_AUTHORIZATION_MISSING');
        reasonCodes.push('TASK_160_READ_ONLY_SAFETY_LOCK_ACTIVE');

        return {
            authorized: false,
            reasonCodes,
            evaluatedPrerequisites: {
                credentialsValid,
                organizationVerified,
                serviceUserVerified,
                walletVerified,
                evmAccountVerified,
                solanaAccountVerified,
                rootQuorumExcludedVerified,
                modelBQuorumVerified,
                emergencyRevocationCleared,
                turnkeyPolicyVerified,
                elixswapExecutionAuthorized,
                task160ReadOnlySafetyLockActive: true
            },
            emergencyRevocation
        };
    }

    public evaluateTurnkeySigningReadiness(options?: {
        readonly env?: Record<string, string | undefined>;
        readonly chainFamily?: 'EVM' | 'SOLANA' | 'GENERAL';
    }): TurnkeySigningReadinessReport {
        const evalResult = this.evaluateSigningAuthorization(options?.chainFamily ?? 'EVM', options?.env);
        const pr = evalResult.evaluatedPrerequisites;
        return {
            authorized: false,
            readyForPolicyCommissioningReview: Boolean(
                pr.credentialsValid &&
                pr.organizationVerified &&
                pr.serviceUserVerified &&
                pr.walletVerified &&
                pr.evmAccountVerified &&
                pr.rootQuorumExcludedVerified &&
                pr.modelBQuorumVerified &&
                pr.emergencyRevocationCleared
            ),
            modelBQuorumVerified: pr.modelBQuorumVerified,
            serviceUserExcludedFromRootQuorum: pr.rootQuorumExcludedVerified,
            emergencyRevocation: evalResult.emergencyRevocation!,
            reasonCodes: evalResult.reasonCodes
        };
    }

    public assertSigningBlocked(
        chainFamily: 'EVM' | 'SOLANA' | 'GENERAL',
        attemptedAction: string
    ): never {
        const evalResult = this.evaluateSigningAuthorization(chainFamily);
        throw new TurnkeySigningNotAuthorizedError(
            evalResult.reasonCodes,
            chainFamily,
            attemptedAction
        );
    }

    public async getAddress(): Promise<string> {
        if (!this.verificationState?.evmAccount?.address) {
            throw new TurnkeyAuthenticationError(
                'Turnkey EVM address unavailable before verifyDevelopmentWalletIdentity() succeeds.',
                'getAddress'
            );
        }
        return this.verificationState.evmAccount.address;
    }

    public async getSolanaAddress(): Promise<string> {
        if (!this.verificationState?.solanaAccount?.address) {
            throw new TurnkeyAuthenticationError(
                'Turnkey Solana address unavailable before verifyDevelopmentWalletIdentity() succeeds.',
                'getSolanaAddress'
            );
        }
        return this.verificationState.solanaAccount.address;
    }

    public getSignerPolicy(): SignerPolicy {
        return this.signerPolicy;
    }

    public validatePolicy(_request: KmsSigningRequest): void {
        this.assertSigningBlocked('EVM', 'validatePolicy');
    }

    public async signTransaction(
        _request: KmsSigningRequest,
        _operatorConfirmationToken?: string
    ): Promise<KmsSignedTransaction> {
        this.assertSigningBlocked('EVM', 'signTransaction');
    }

    public async signMessage(_message: Uint8Array | string): Promise<string> {
        this.assertSigningBlocked('EVM', 'signMessage');
    }

    public async signSolanaTransaction(_serializedTransaction: Uint8Array | string): Promise<never> {
        this.assertSigningBlocked('SOLANA', 'signSolanaTransaction');
    }

    public createEvmSigner(provider: Provider | null = null): TurnkeyReadOnlyEvmSigner {
        return new TurnkeyReadOnlyEvmSigner(this, provider);
    }

    public createSolanaSigner(): TurnkeyReadOnlySolanaSigner {
        return new TurnkeyReadOnlySolanaSigner(this);
    }
}

/**
 * Read-only `ethers.Signer` adapter backed by `TurnkeyDualChainCoordinator`.
 * Resolves the verified EVM address read-only and blocks every signing or
 * transaction broadcast operation with `TURNKEY_SIGNING_NOT_AUTHORIZED`.
 */
export class TurnkeyReadOnlyEvmSigner extends AbstractSigner {
    public readonly isTurnkeyReadOnlySigner = true;
    public readonly coordinator: TurnkeyDualChainCoordinator;

    constructor(coordinator: TurnkeyDualChainCoordinator, provider: Provider | null = null) {
        super(provider);
        this.coordinator = coordinator;
    }

    public async getAddress(): Promise<string> {
        return this.coordinator.getAddress();
    }

    public connect(provider: Provider | null): TurnkeyReadOnlyEvmSigner {
        return new TurnkeyReadOnlyEvmSigner(this.coordinator, provider);
    }

    public async signTransaction(_tx: TransactionRequest): Promise<string> {
        return this.coordinator.assertSigningBlocked('EVM', 'evmSigner.signTransaction');
    }

    public async signMessage(_message: string | Uint8Array): Promise<string> {
        return this.coordinator.assertSigningBlocked('EVM', 'evmSigner.signMessage');
    }

    public async signTypedData(
        _domain: TypedDataDomain,
        _types: Record<string, TypedDataField[]>,
        _value: Record<string, unknown>
    ): Promise<string> {
        return this.coordinator.assertSigningBlocked('EVM', 'evmSigner.signTypedData');
    }

    public override async sendTransaction(_tx: TransactionRequest): Promise<never> {
        return this.coordinator.assertSigningBlocked('EVM', 'evmSigner.sendTransaction');
    }
}

/**
 * Read-only Solana wallet provider compatible with `SolanaExecutionAdapter`.
 * Exposes verified Solana public key read-only and fails closed on every
 * signing or `signAndSendTransaction` invocation with `TURNKEY_SIGNING_NOT_AUTHORIZED`.
 */
export class TurnkeyReadOnlySolanaSigner {
    public readonly isTurnkeyReadOnlySigner = true;
    public readonly coordinator: TurnkeyDualChainCoordinator;

    constructor(coordinator: TurnkeyDualChainCoordinator) {
        this.coordinator = coordinator;
    }

    public get publicKey(): string {
        const addr = this.coordinator.getVerificationState()?.solanaAccount?.address;
        if (!addr) {
            throw new TurnkeyAuthenticationError(
                'Turnkey Solana publicKey unavailable before verifyDevelopmentWalletIdentity() succeeds.',
                'solanaSigner.publicKey'
            );
        }
        return addr;
    }

    public async getAddress(): Promise<string> {
        return this.coordinator.getSolanaAddress();
    }

    public async signTransaction(_tx: unknown): Promise<never> {
        return this.coordinator.assertSigningBlocked('SOLANA', 'solanaSigner.signTransaction');
    }

    public async signAllTransactions(_txs: unknown[]): Promise<never> {
        return this.coordinator.assertSigningBlocked('SOLANA', 'solanaSigner.signAllTransactions');
    }

    public async signAndSendTransaction(_tx: unknown): Promise<never> {
        return this.coordinator.assertSigningBlocked('SOLANA', 'solanaSigner.signAndSendTransaction');
    }
}
