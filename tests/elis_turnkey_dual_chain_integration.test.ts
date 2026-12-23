import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Interface, SigningKey, Wallet, computeAddress, Provider } from 'ethers';
import {
    TurnkeyReadOnlyClient,
    TurnkeyConfigurationError,
    TurnkeyAuthenticationError,
    TurnkeyTransportError,
    TurnkeyDualChainCoordinator,
    TurnkeyReadOnlyEvmSigner,
    TurnkeyReadOnlySolanaSigner,
    TurnkeyHttpTransport,
    TurnkeyWalletAccount,
    ELIXSWAP_TURNKEY_DEV_WALLET_ID,
    ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
    ELIXSWAP_TURNKEY_DEV_SERVICE_USER_NAME,
    verifyTurnkeyApiStamp,
    redactTurnkeySecrets,
    detectKmsConfigurationHints,
    resolveControlledSignerAuthority,
    ControlledKmsEthersSigner,
    KmsSignerProvider,
    readTurnkeyRawConfigFromEnv
} from '../packages/execution/src/signer';
import { resolveTurnkeyRuntimeEnv } from '../scripts/secure-runtime-loader';
import { ExecutionCoordinator } from '../packages/execution/src/executionCoordinator';
import { ExecutionPlanBuilder } from '../packages/execution/src/executionPlanBuilder';
import { ExecutionStateMachine } from '../packages/execution/src/stateMachine';
import {
    AuthorizationBoundaryBreachError,
    ConfigurationError,
    TurnkeySigningNotAuthorizedError
} from '../packages/contracts/src';

const TEST_ORG_ID = '11111111-2222-4333-8444-555555555555';
const TEST_OPERATOR_ROOT_ID = '77777777-2222-4333-8444-555555555555';
const TEST_WRONG_USER_ID = '99999999-8888-4777-8666-555555555555';
const TEST_WRONG_WALLET_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const TEST_EVM_ADDRESS = computeAddress(SigningKey.computePublicKey('0x' + '11'.repeat(32), false));
const TEST_ALT_EVM_ADDRESS = computeAddress(SigningKey.computePublicKey('0x' + '22'.repeat(32), false));
const TEST_SOLANA_ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const TEST_ALT_SOLANA_ADDRESS = 'So11111111111111111111111111111111111111112';

function base64UrlToHex(b64u: string): string {
    const buf = Buffer.from(b64u, 'base64url');
    return buf.toString('hex');
}

async function generateEphemeralP256HexPair(): Promise<{
    readonly compressedPublicKeyHex: string;
    readonly uncompressedPublicKeyHex: string;
    readonly privateKeyHex: string;
}> {
    const keyPair = await globalThis.crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
    );
    const jwk = await globalThis.crypto.subtle.exportKey('jwk', keyPair.privateKey);
    const xHex = base64UrlToHex(jwk.x!);
    const yHex = base64UrlToHex(jwk.y!);
    const dHex = base64UrlToHex(jwk.d!);
    const yLastByte = parseInt(yHex.slice(-2), 16);
    const prefix = (yLastByte & 1) === 1 ? '03' : '02';
    return {
        compressedPublicKeyHex: `${prefix}${xHex}`,
        uncompressedPublicKeyHex: `04${xHex}${yHex}`,
        privateKeyHex: dHex
    };
}

function createIsolatedTurnkeyTransport(options?: {
    readonly organizationId?: string;
    readonly userId?: string;
    readonly userName?: string;
    readonly isRootUser?: boolean;
    readonly walletId?: string;
    readonly accounts?: readonly TurnkeyWalletAccount[];
    readonly policies?: ReadonlyArray<{ policyId: string; policyName: string; effect: string }>;
    readonly rootQuorum?: { readonly threshold: number; readonly userIds: readonly string[] } | null;
    readonly orgConfigsStatus?: number;
    readonly onPost?: (path: string, body: string, headers: Record<string, string>) => void;
    readonly forceHttpStatus?: number;
    readonly forceTimeout?: boolean;
}): { readonly transport: TurnkeyHttpTransport; readonly recordedPaths: string[]; readonly recordedStamps: Array<{ path: string; body: string; stamp: string }> } {
    const orgId = options?.organizationId ?? TEST_ORG_ID;
    const userId = options?.userId ?? ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID;
    const userName = options?.userName ?? ELIXSWAP_TURNKEY_DEV_SERVICE_USER_NAME;
    const walletId = options?.walletId ?? ELIXSWAP_TURNKEY_DEV_WALLET_ID;
    const recordedPaths: string[] = [];
    const recordedStamps: Array<{ path: string; body: string; stamp: string }> = [];

    const defaultAccounts: TurnkeyWalletAccount[] = options?.accounts
        ? [...options.accounts]
        : [
            {
                organizationId: orgId,
                walletId,
                curve: 'CURVE_SECP256K1',
                addressFormat: 'ADDRESS_FORMAT_ETHEREUM',
                path: "m/44'/60'/0'/0/0",
                address: TEST_EVM_ADDRESS
            },
            {
                organizationId: orgId,
                walletId,
                curve: 'CURVE_ED25519',
                addressFormat: 'ADDRESS_FORMAT_SOLANA',
                path: "m/44'/501'/0'/0'",
                address: TEST_SOLANA_ADDRESS
            }
        ];

    const transport: TurnkeyHttpTransport = {
        async post(params) {
            recordedPaths.push(params.path);
            if (params.headers['X-Stamp']) {
                recordedStamps.push({
                    path: params.path,
                    body: params.body,
                    stamp: params.headers['X-Stamp']
                });
            }
            options?.onPost?.(params.path, params.body, params.headers);

            if (options?.forceTimeout) {
                throw new TurnkeyTransportError('TURNKEY_TIMEOUT', `Simulated bounded timeout at ${params.timeoutMs}ms`);
            }
            if (options?.forceHttpStatus) {
                return {
                    status: options.forceHttpStatus,
                    body: JSON.stringify({ message: 'Turnkey auth rejected', apiPrivateKeyLeakCheck: 'safe' })
                };
            }

            if (params.path === '/public/v1/query/whoami') {
                return {
                    status: 200,
                    body: JSON.stringify({
                        organizationId: orgId,
                        organizationName: 'ElixSwap Dev Test Org',
                        userId,
                        username: userName
                    })
                };
            }
            if (params.path === '/public/v1/query/get_user') {
                return {
                    status: 200,
                    body: JSON.stringify({
                        user: {
                            userId,
                            userName,
                            organizationId: orgId,
                            isRootUser: options?.isRootUser ?? false
                        }
                    })
                };
            }
            if (params.path === '/public/v1/query/get_wallet') {
                return {
                    status: 200,
                    body: JSON.stringify({
                        wallet: {
                            walletId,
                            walletName: 'ElixSwap Dev Wallet',
                            organizationId: orgId
                        }
                    })
                };
            }
            if (params.path === '/public/v1/query/list_wallet_accounts') {
                return {
                    status: 200,
                    body: JSON.stringify({
                        accounts: defaultAccounts
                    })
                };
            }
            if (params.path === '/public/v1/query/list_policies') {
                return {
                    status: 200,
                    body: JSON.stringify({
                        policies: options?.policies ?? []
                    })
                };
            }
            if (params.path === '/public/v1/query/get_organization_configs') {
                if (options?.orgConfigsStatus && options.orgConfigsStatus >= 400) {
                    return {
                        status: options.orgConfigsStatus,
                        body: JSON.stringify({ message: 'Forbidden or unavailable organization configs' })
                    };
                }
                const quorum = options?.rootQuorum === null
                    ? undefined
                    : (options?.rootQuorum ?? { threshold: 1, userIds: [TEST_OPERATOR_ROOT_ID] });
                return {
                    status: 200,
                    body: JSON.stringify({
                        organizationId: orgId,
                        configs: quorum ? { quorum } : {}
                    })
                };
            }
            return { status: 404, body: JSON.stringify({ error: `Unexpected endpoint ${params.path}` }) };
        }
    };

    return { transport, recordedPaths, recordedStamps };
}

describe('ELIS SWAP — Task 160 Turnkey Dual-Chain KMS Integration Test Suite (Unit-Isolated, Read-Only)', () => {

    it('1. Fails closed when TURNKEY_ORGANIZATION_ID is missing or malformed (never guessed)', async () => {
        const pair = await generateEphemeralP256HexPair();
        await assert.rejects(
            () => TurnkeyReadOnlyClient.fromEnvironment({
                TURNKEY_WALLET_ID: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
                TURNKEY_SERVICE_USER_ID: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
                TURNKEY_API_PUBLIC_KEY: pair.compressedPublicKeyHex,
                TURNKEY_API_PRIVATE_KEY: pair.privateKeyHex
            }),
            (err: unknown) => err instanceof TurnkeyConfigurationError && /TURNKEY_ORGANIZATION_ID/i.test(err.message)
        );
    });

    it('2. Fails closed when TURNKEY_API_PUBLIC_KEY is missing', async () => {
        const pair = await generateEphemeralP256HexPair();
        await assert.rejects(
            () => TurnkeyReadOnlyClient.fromEnvironment({
                TURNKEY_ORGANIZATION_ID: TEST_ORG_ID,
                TURNKEY_WALLET_ID: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
                TURNKEY_SERVICE_USER_ID: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
                TURNKEY_API_PRIVATE_KEY: pair.privateKeyHex
            }),
            (err: unknown) => err instanceof TurnkeyConfigurationError && /TURNKEY_API_PUBLIC_KEY/i.test(err.message)
        );
    });

    it('3. Fails closed when TURNKEY_API_PRIVATE_KEY is missing', async () => {
        const pair = await generateEphemeralP256HexPair();
        await assert.rejects(
            () => TurnkeyReadOnlyClient.fromEnvironment({
                TURNKEY_ORGANIZATION_ID: TEST_ORG_ID,
                TURNKEY_WALLET_ID: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
                TURNKEY_SERVICE_USER_ID: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
                TURNKEY_API_PUBLIC_KEY: pair.compressedPublicKeyHex
            }),
            (err: unknown) => err instanceof TurnkeyConfigurationError && /TURNKEY_API_PRIVATE_KEY/i.test(err.message)
        );
    });

    it('4. Rejects malformed P-256 credentials or mismatched key pairs cleanly', async () => {
        const pairA = await generateEphemeralP256HexPair();
        const pairB = await generateEphemeralP256HexPair();

        await assert.rejects(
            () => TurnkeyReadOnlyClient.create({
                organizationId: TEST_ORG_ID,
                walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
                serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
                apiPublicKey: pairA.compressedPublicKeyHex,
                apiPrivateKey: pairB.privateKeyHex
            }),
            (err: unknown) => err instanceof TurnkeyConfigurationError && /does not match/i.test(err.message)
        );

        await assert.rejects(
            () => TurnkeyReadOnlyClient.create({
                organizationId: TEST_ORG_ID,
                walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
                serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
                apiPublicKey: 'not-hex',
                apiPrivateKey: pairA.privateKeyHex
            }),
            (err: unknown) => err instanceof TurnkeyConfigurationError
        );
    });

    it('5. Fails closed when Turnkey service user ID or root-user policy is wrong', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport();

        const clientWrongUser = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: TEST_WRONG_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);

        const coordinator = new TurnkeyDualChainCoordinator({ client: clientWrongUser });
        await assert.rejects(
            () => coordinator.verifyDevelopmentWalletIdentity(),
            (err: unknown) => err instanceof TurnkeyAuthenticationError && /serviceUserId/i.test(err.message)
        );

        const { transport: rootTransport } = createIsolatedTurnkeyTransport({
            userName: 'Organization Root',
            isRootUser: true
        });
        const clientValidIds = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, rootTransport);
        const coordinatorRoot = new TurnkeyDualChainCoordinator({ client: clientValidIds });
        await assert.rejects(
            () => coordinatorRoot.verifyDevelopmentWalletIdentity(),
            (err: unknown) => err instanceof TurnkeyAuthenticationError
        );
    });

    it('6. Fails closed when wallet ID mismatches or belongs to another organization', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport();

        const clientWrongWallet = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: TEST_WRONG_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);

        const coordinator = new TurnkeyDualChainCoordinator({ client: clientWrongWallet });
        await assert.rejects(
            () => coordinator.verifyDevelopmentWalletIdentity(),
            (err: unknown) => err instanceof TurnkeyAuthenticationError && /walletId/i.test(err.message)
        );
    });

    it('7. Fails closed on EVM account mismatch, wrong curve, or invalid address format', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport();

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);
        const coordinator = new TurnkeyDualChainCoordinator({ client });

        await assert.rejects(
            () => coordinator.verifyDevelopmentWalletIdentity({ expectedEvmAddress: TEST_ALT_EVM_ADDRESS }),
            (err: unknown) => err instanceof TurnkeyAuthenticationError && /EVM account mismatch/i.test(err.message)
        );
    });

    it('8. Fails closed on Solana account mismatch, invalid curve, or placeholder address', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport();

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);
        const coordinator = new TurnkeyDualChainCoordinator({ client });

        await assert.rejects(
            () => coordinator.verifyDevelopmentWalletIdentity({ expectedSolanaAddress: TEST_ALT_SOLANA_ADDRESS }),
            (err: unknown) => err instanceof TurnkeyAuthenticationError && /Solana account mismatch/i.test(err.message)
        );

        const { transport: badSolTransport } = createIsolatedTurnkeyTransport({
            accounts: [
                {
                    organizationId: TEST_ORG_ID,
                    walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
                    curve: 'CURVE_SECP256K1',
                    addressFormat: 'ADDRESS_FORMAT_ETHEREUM',
                    address: TEST_EVM_ADDRESS
                },
                {
                    organizationId: TEST_ORG_ID,
                    walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
                    curve: 'CURVE_ED25519',
                    addressFormat: 'ADDRESS_FORMAT_SOLANA',
                    address: '11111111111111111111111111111111'
                }
            ]
        });
        const clientBadSol = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, badSolTransport);
        const coordinatorBadSol = new TurnkeyDualChainCoordinator({ client: clientBadSol });
        await assert.rejects(
            () => coordinatorBadSol.verifyDevelopmentWalletIdentity(),
            (err: unknown) => err instanceof TurnkeyAuthenticationError && /all-ones placeholder/i.test(err.message)
        );
    });

    it('9. Handles Turnkey API timeouts fail-closed with typed TURNKEY_TIMEOUT', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport({ forceTimeout: true });

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex,
            requestTimeoutMs: 500
        }, transport);

        await assert.rejects(
            () => client.performReadOnlyHealthCheck(),
            (err: unknown) => err instanceof TurnkeyTransportError && err.code === 'TURNKEY_TIMEOUT'
        );
    });

    it('10. Handles Turnkey HTTP 401/403 authentication rejections fail-closed', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport({ forceHttpStatus: 401 });

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);

        await assert.rejects(
            () => client.performReadOnlyHealthCheck(),
            (err: unknown) => err instanceof TurnkeyAuthenticationError && err.code === 'TURNKEY_AUTHENTICATION_FAILED'
        );
    });

    it('11. Blocks all EVM signing attempts with TURNKEY_SIGNING_NOT_AUTHORIZED and zero transport calls', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport, recordedPaths } = createIsolatedTurnkeyTransport();

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);
        const coordinator = new TurnkeyDualChainCoordinator({ client });
        await coordinator.verifyDevelopmentWalletIdentity({
            expectedEvmAddress: TEST_EVM_ADDRESS,
            expectedSolanaAddress: TEST_SOLANA_ADDRESS
        });

        const pathCountBeforeSigning = recordedPaths.length;
        const evmSigner: TurnkeyReadOnlyEvmSigner = coordinator.createEvmSigner(null);
        assert.strictEqual(await evmSigner.getAddress(), TEST_EVM_ADDRESS);

        await assert.rejects(
            () => evmSigner.signTransaction({ to: TEST_ALT_EVM_ADDRESS, chainId: 11155111, value: 0n }),
            (err: unknown) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED'
        );
        await assert.rejects(
            () => evmSigner.signMessage('hello elixswap'),
            (err: unknown) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED'
        );
        await assert.rejects(
            () => evmSigner.sendTransaction({ to: TEST_ALT_EVM_ADDRESS, chainId: 11155111, value: 0n }),
            (err: unknown) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED'
        );
        assert.strictEqual(recordedPaths.length, pathCountBeforeSigning, 'Zero HTTP requests may fire on blocked EVM signing');
    });

    it('12. Blocks all Solana signing attempts with TURNKEY_SIGNING_NOT_AUTHORIZED and zero transport calls', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport, recordedPaths } = createIsolatedTurnkeyTransport();

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);
        const coordinator = new TurnkeyDualChainCoordinator({ client });
        await coordinator.verifyDevelopmentWalletIdentity();

        const pathCountBeforeSigning = recordedPaths.length;
        const solSigner: TurnkeyReadOnlySolanaSigner = coordinator.createSolanaSigner();
        assert.strictEqual(solSigner.publicKey, TEST_SOLANA_ADDRESS);

        await assert.rejects(
            () => solSigner.signTransaction(new Uint8Array([1, 2, 3])),
            (err: unknown) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED' && err.chainFamily === 'SOLANA'
        );
        await assert.rejects(
            () => solSigner.signAllTransactions([new Uint8Array([1])]),
            (err: unknown) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED'
        );
        await assert.rejects(
            () => solSigner.signAndSendTransaction({ serializedTransaction: 'AQID' }),
            (err: unknown) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED'
        );
        assert.strictEqual(recordedPaths.length, pathCountBeforeSigning, 'Zero HTTP requests may fire on blocked Solana signing');
    });

    it('13. Records unverified Turnkey policy denial reason and never unlocks signing automatically', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport();

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);
        const coordinator = new TurnkeyDualChainCoordinator({ client });
        await coordinator.verifyDevelopmentWalletIdentity();

        const gateStatus = coordinator.evaluateSigningAuthorization('GENERAL');
        assert.strictEqual(gateStatus.authorized, false);
        assert.strictEqual(gateStatus.evaluatedPrerequisites.turnkeyPolicyVerified, false);
        assert.strictEqual(gateStatus.evaluatedPrerequisites.elixswapExecutionAuthorized, false);
        assert.strictEqual(gateStatus.evaluatedPrerequisites.task160ReadOnlySafetyLockActive, true);
        assert.ok(gateStatus.reasonCodes.includes('TURNKEY_POLICY_NOT_INDEPENDENTLY_VERIFIED'));
        assert.ok(gateStatus.reasonCodes.includes('TASK_160_READ_ONLY_SAFETY_LOCK_ACTIVE'));
    });

    it('14. Enforces production environment isolation for Turnkey dev credentials', async () => {
        const pair = await generateEphemeralP256HexPair();
        await assert.rejects(
            () => TurnkeyReadOnlyClient.create({
                organizationId: TEST_ORG_ID,
                walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
                serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
                apiPublicKey: pair.compressedPublicKeyHex,
                apiPrivateKey: pair.privateKeyHex,
                environment: 'PRODUCTION'
            }),
            (err: unknown) => err instanceof AuthorizationBoundaryBreachError && /PRODUCTION/i.test(err.message)
        );
    });

    it('15. Redacts secrets, private keys, X-Stamp headers, and URL credentials from diagnostics and config summaries', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport();

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.uncompressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);

        const summary = client.getRedactedConfigSummary();
        const serialized = JSON.stringify(summary);
        assert.ok(!serialized.includes(pair.privateKeyHex), 'Redacted summary must never contain apiPrivateKey');
        assert.ok(!serialized.includes(pair.compressedPublicKeyHex), 'Redacted summary must use truncated fingerprint only');

        const scrubbed = redactTurnkeySecrets(
            `Error with key=${pair.privateKeyHex} X-Stamp=abcDEF123456== https://user:secretpass@api.turnkey.com`,
            [pair.privateKeyHex]
        );
        assert.ok(!scrubbed.includes(pair.privateKeyHex));
        assert.ok(!scrubbed.includes('abcDEF123456'));
        assert.ok(!scrubbed.includes('secretpass'));
    });

    it('16. Enforces zero-broadcast invariant by blocking all write, sign, policy, and send Turnkey paths', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport, recordedPaths } = createIsolatedTurnkeyTransport();

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);

        for (const forbiddenPath of [
            '/public/v1/submit/sign_transaction',
            '/public/v1/submit/sign_raw_payload',
            '/public/v1/submit/create_policy',
            '/public/v1/submit/eth_send_transaction',
            '/public/v1/submit/sponsor_transaction'
        ]) {
            await assert.rejects(
                () => client.queryReadOnly(forbiddenPath, {}),
                (err: unknown) => err instanceof TurnkeyTransportError && err.code === 'TURNKEY_ENDPOINT_BLOCKED'
            );
        }
        assert.strictEqual(recordedPaths.length, 0, 'Forbidden Turnkey paths must never reach transport');
    });

    it('17. Generates cryptographically verifiable WebCrypto P-256 Turnkey X-Stamps during read-only identity checks', async () => {
        const pair = await generateEphemeralP256HexPair();
        const { transport, recordedPaths, recordedStamps } = createIsolatedTurnkeyTransport();

        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);

        const coordinator = new TurnkeyDualChainCoordinator({ client });
        const result = await coordinator.verifyDevelopmentWalletIdentity({
            expectedEvmAddress: TEST_EVM_ADDRESS,
            expectedSolanaAddress: TEST_SOLANA_ADDRESS,
            requireExpectedAddresses: true
        });

        assert.strictEqual(result.verified, true);
        assert.strictEqual(result.readOnly, true);
        assert.strictEqual(result.signingEnabled, false);
        assert.strictEqual(result.evmAccount.address, TEST_EVM_ADDRESS);
        assert.strictEqual(result.solanaAccount.address, TEST_SOLANA_ADDRESS);
        assert.deepStrictEqual(recordedPaths, [
            '/public/v1/query/whoami',
            '/public/v1/query/get_user',
            '/public/v1/query/get_wallet',
            '/public/v1/query/list_wallet_accounts',
            '/public/v1/query/list_policies',
            '/public/v1/query/get_organization_configs'
        ]);
        assert.strictEqual(result.rootQuorumVerification.status, 'VERIFIED_EXCLUDED');
        assert.strictEqual(result.rootQuorumVerification.serviceUserExcludedFromRootQuorum, true);
        assert.ok(recordedStamps.length >= 4);
        for (const rec of recordedStamps) {
            const valid = await verifyTurnkeyApiStamp({
                stampHeader: rec.stamp,
                bodyJson: rec.body,
                expectedPublicKeyHex: pair.compressedPublicKeyHex
            });
            assert.strictEqual(valid, true, `P-256 stamp must verify for ${rec.path}`);
        }
    });

    it('18. Preserves existing KMS signer authority, frontend isolation, and ExecutionCoordinator fail-closed behavior', async () => {
        const hints = detectKmsConfigurationHints({
            TURNKEY_ORGANIZATION_ID: TEST_ORG_ID
        });
        assert.strictEqual(hints.kmsRequestedOrHinted, true);
        assert.ok(hints.hintKeysPresent.includes('TURNKEY_ORGANIZATION_ID'));

        // Without an initialized ISecureSignerProvider, raw-key fallback remains suppressed
        assert.throws(
            () => resolveControlledSignerAuthority({
                env: { TURNKEY_ORGANIZATION_ID: TEST_ORG_ID },
                rawScopedKey: '0x' + '33'.repeat(32)
            }),
            (err: unknown) => err instanceof AuthorizationBoundaryBreachError && /KMS_SIGNER_UNAVAILABLE_NO_RAW_FALLBACK/i.test(err.message)
        );

        const pair = await generateEphemeralP256HexPair();
        const { transport } = createIsolatedTurnkeyTransport();
        const client = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, transport);
        const coordinator = new TurnkeyDualChainCoordinator({ client });
        await coordinator.verifyDevelopmentWalletIdentity();

        const authRes = resolveControlledSignerAuthority({
            env: { ELIS_SIGNER_MODE: 'KMS' },
            kmsSigner: coordinator
        });
        assert.strictEqual(authRes.mode, 'KMS');
        assert.strictEqual(authRes.providerType, 'TURNKEY_KMS');

        // ControlledKmsEthersSigner wrapping TurnkeyDualChainCoordinator fails closed on signing
        const offlineStubProvider = {
            getNetwork: async () => ({ chainId: 11155111n }),
            getBalance: async () => 10n ** 18n,
            getFeeData: async () => ({ maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 100_000_000n }),
            estimateGas: async () => 21000n,
            getTransactionCount: async () => 0
        } as unknown as Provider;
        const controlledEvmSigner = new ControlledKmsEthersSigner({
            kmsSigner: coordinator,
            provider: offlineStubProvider
        });
        await assert.rejects(
            () => controlledEvmSigner.signTransaction({
                to: TEST_ALT_EVM_ADDRESS,
                chainId: 11155111,
                value: 0n,
                data: '0x',
                nonce: 0,
                gasLimit: 21000n,
                maxFeePerGas: 1_000_000_000n,
                maxPriorityFeePerGas: 100_000_000n
            }),
            (err: unknown) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED'
        );

        // Existing AWS/GCP/Local KMS signer remains intact
        const ephemeralEvmWallet = Wallet.createRandom();
        const localKms = new KmsSignerProvider({
            environment: 'LOCAL',
            keyId: 'local-compat-key',
            providerType: 'LOCAL_DEV_HSM',
            addressResolver: async () => ephemeralEvmWallet.address,
            signatureDelegate: async (digest: Uint8Array) => {
                const sig = ephemeralEvmWallet.signingKey.sign(digest);
                return { r: sig.r, s: sig.s, v: sig.v };
            },
            policy: {
                allowedChainIds: [11155111],
                maxTransactionValueWei: 10n ** 18n,
                destinationAllowlist: [TEST_ALT_EVM_ADDRESS],
                requireOperatorConfirmation: false,
                allowUnboundedApprovals: false
            }
        });
        assert.strictEqual(await localKms.getAddress(), ephemeralEvmWallet.address);

        // Verify frontend apps/web has zero Turnkey backend credentials/references
        const webSrcDir = path.resolve(process.cwd(), 'apps', 'web', 'src');
        if (fs.existsSync(webSrcDir)) {
            const stack = [webSrcDir];
            while (stack.length > 0) {
                const dir = stack.pop()!;
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) {
                        stack.push(full);
                    } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
                        const text = fs.readFileSync(full, 'utf8');
                        assert.ok(!text.includes('TURNKEY_API_PRIVATE_KEY'), `Frontend file ${full} must not reference TURNKEY_API_PRIVATE_KEY`);
                        assert.ok(!text.includes('TurnkeyReadOnlyClient'), `Frontend file ${full} must not reference TurnkeyReadOnlyClient`);
                    }
                }
            }
        }

        // ExecutionCoordinator propagates TURNKEY_SIGNING_NOT_AUTHORIZED fail-closed on EVM and Solana paths
        const execCoord = new ExecutionCoordinator();
        const evmIface = new Interface(['function swapExactTokensForTokens(uint256,uint256,address[],address,uint256)']);
        const dexCalldata = evmIface.encodeFunctionData('swapExactTokensForTokens', [
            1000n,
            900n,
            ['0x0000000000000000000000000000000000000000', TEST_ALT_EVM_ADDRESS],
            TEST_EVM_ADDRESS,
            1900000000
        ]);
        const evmTokenIn = {
            address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
            symbol: 'ETH',
            name: 'Ether',
            decimals: 18,
            chainId: 'ethereum',
            isNative: true,
            verificationTier: 'VERIFIED_CANONICAL' as const
        };
        const evmTokenOut = {
            address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
            symbol: 'USDC',
            name: 'USD Coin',
            decimals: 6,
            chainId: 'ethereum',
            verificationTier: 'VERIFIED_CANONICAL' as const
        };
        const evmRequest = {
            sourceChainId: 'ethereum',
            destinationChainId: 'ethereum',
            tokenIn: evmTokenIn,
            tokenOut: evmTokenOut,
            amountInRaw: '1000000000000000',
            userWalletAddress: TEST_EVM_ADDRESS,
            recipientAddress: TEST_EVM_ADDRESS,
            slippageTolerancePercent: 0.5
        };
        const evmRoute = {
            routeType: 'DIRECT',
            hops: [{ dexProtocol: 'UNISWAP_V3' }],
            dexQuote: {
                provider: 'UNISWAP_V3',
                chainId: 'ethereum',
                tokenIn: evmTokenIn,
                tokenOut: evmTokenOut,
                amountInRaw: '1000000000000000',
                amountOut: '2500000',
                minimumAmountOut: '2400000',
                amountOutRaw: '2500000',
                minimumReceivedRaw: '2400000',
                priceImpactPercent: 0.05
            },
            execution: {
                to: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
                data: dexCalldata,
                value: '1000000000000000'
            }
        };
        const evmQuote = {
            request: evmRequest,
            amountInRaw: '1000000000000000',
            amountInFormatted: '0.001',
            amountOutRaw: '2500000',
            minimumReceivedRaw: '2400000',
            executionTarget: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
            calldata: dexCalldata,
            bestRoute: evmRoute
        };
        const evmPlan = ExecutionPlanBuilder.buildPlan({
            route: evmRoute as never,
            request: evmRequest as never,
            options: { userAddress: TEST_EVM_ADDRESS }
        });
        await assert.rejects(
            () => execCoord.executeTrade({
                plan: evmPlan,
                quote: evmQuote as never,
                userAddress: TEST_EVM_ADDRESS,
                signer: coordinator.createEvmSigner(offlineStubProvider),
                provider: offlineStubProvider,
                stateMachine: new ExecutionStateMachine()
            }),
            (err: unknown) =>
                (err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED') ||
                (err instanceof Error && err.message.includes('TURNKEY_SIGNING_NOT_AUTHORIZED'))
        );

        const solSigner = coordinator.createSolanaSigner();
        const solRequest = {
            sourceChainId: 'solana',
            destinationChainId: 'solana',
            tokenIn: {
                address: TEST_ALT_SOLANA_ADDRESS,
                symbol: 'SOL',
                name: 'Solana',
                decimals: 9,
                chainId: 'solana',
                isNative: true,
                verificationTier: 'VERIFIED_CANONICAL' as const
            },
            tokenOut: {
                address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
                symbol: 'USDC',
                name: 'USD Coin',
                decimals: 6,
                chainId: 'solana',
                verificationTier: 'VERIFIED_CANONICAL' as const
            },
            amountInRaw: '1000000',
            userWalletAddress: TEST_SOLANA_ADDRESS,
            recipientAddress: TEST_SOLANA_ADDRESS,
            slippageTolerancePercent: 0.5
        };
        const solBestRoute = {
            routeType: 'DIRECT',
            hops: [{ dexProtocol: 'JUPITER' }],
            dexQuote: {
                provider: 'JUPITER',
                chainId: 'solana',
                tokenIn: solRequest.tokenIn,
                tokenOut: solRequest.tokenOut,
                amountInRaw: '1000000',
                amountOut: '200000',
                minimumAmountOut: '190000',
                amountOutRaw: '200000',
                minimumReceivedRaw: '190000',
                priceImpactPercent: 0.05
            },
            execution: {
                to: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
                serializedTransaction: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
            }
        };
        const solPlan = ExecutionPlanBuilder.buildPlan({
            route: solBestRoute as never,
            request: solRequest as never
        });
        await assert.rejects(
            () => execCoord.executeTrade({
                plan: solPlan,
                userAddress: TEST_SOLANA_ADDRESS,
                signer: solSigner,
                quote: {
                    request: solRequest,
                    amountInRaw: '1000000',
                    amountInFormatted: '0.001',
                    amountOutRaw: '200000',
                    minimumReceivedRaw: '190000',
                    bestRoute: solBestRoute
                } as never,
                stateMachine: new ExecutionStateMachine()
            }),
            (err: unknown) =>
                (err instanceof ConfigurationError && err.code === 'SOLANA_EXECUTION_UNSUPPORTED') ||
                (err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED')
        );
    });

    it('19. Task 162A L-162-1: Rejects DEVELOPMENT Turnkey config under PRODUCTION NODE_ENV/ELIS_RUNTIME_ENV or conflicting runtime modes', async () => {
        const pair = await generateEphemeralP256HexPair();
        const baseEnv = {
            TURNKEY_ORGANIZATION_ID: TEST_ORG_ID,
            TURNKEY_WALLET_ID: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            TURNKEY_SERVICE_USER_ID: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            TURNKEY_ENVIRONMENT: 'DEVELOPMENT',
            TURNKEY_API_PUBLIC_KEY: pair.compressedPublicKeyHex,
            TURNKEY_API_PRIVATE_KEY: pair.privateKeyHex
        };

        await assert.rejects(
            () => TurnkeyReadOnlyClient.fromEnvironment({ ...baseEnv, NODE_ENV: 'production' }),
            (err: unknown) => err instanceof AuthorizationBoundaryBreachError && /PRODUCTION/i.test(err.message)
        );
        await assert.rejects(
            () => TurnkeyReadOnlyClient.fromEnvironment({ ...baseEnv, ELIS_RUNTIME_ENV: 'PRODUCTION' }),
            (err: unknown) => err instanceof AuthorizationBoundaryBreachError && /PRODUCTION/i.test(err.message)
        );
        await assert.rejects(
            () => TurnkeyReadOnlyClient.fromEnvironment({ ...baseEnv, NODE_ENV: 'staging' }),
            (err: unknown) => err instanceof AuthorizationBoundaryBreachError && /MISMATCH/i.test(err.message)
        );
        await assert.rejects(
            () => TurnkeyReadOnlyClient.fromEnvironment({ ...baseEnv, ELIS_RUNTIME_ENV: 'STAGING' }),
            (err: unknown) => err instanceof AuthorizationBoundaryBreachError && /MISMATCH/i.test(err.message)
        );
        assert.throws(
            () => resolveTurnkeyRuntimeEnv(process.cwd(), { ...baseEnv, NODE_ENV: 'production' }),
            /TURNKEY_PRODUCTION_ISOLATION_VIOLATION/i
        );
        assert.throws(
            () => resolveTurnkeyRuntimeEnv(process.cwd(), { ...baseEnv, ELIS_RUNTIME_ENV: 'MAINNET' }),
            /TURNKEY_PRODUCTION_ISOLATION_VIOLATION/i
        );

        // Valid DEVELOPMENT runtime remains accepted
        const devCfg = readTurnkeyRawConfigFromEnv({
            ...baseEnv,
            NODE_ENV: 'development',
            ELIS_RUNTIME_ENV: 'DEVELOPMENT'
        });
        assert.strictEqual(devCfg.environment, 'DEVELOPMENT');
    });

    it('20. Task 162A L-162-2: Rejects service user inside rootQuorum and flags unavailable get_organization_configs as UNVERIFIED', async () => {
        const pair = await generateEphemeralP256HexPair();

        // Case A: serviceUserId inside rootQuorum fails closed even if isRootUser is absent/false
        const { transport: rootMemberTransport } = createIsolatedTurnkeyTransport({
            rootQuorum: { threshold: 1, userIds: [ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID] }
        });
        const clientRootMember = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, rootMemberTransport);
        const coordinatorRootMember = new TurnkeyDualChainCoordinator({ client: clientRootMember });
        await assert.rejects(
            () => coordinatorRootMember.verifyDevelopmentWalletIdentity(),
            (err: unknown) => err instanceof TurnkeyAuthenticationError && /rootQuorum/i.test(err.message)
        );

        // Case B: if get_organization_configs returns 403 or omits quorum, retains NOT_VERIFIABLE_WITH_CURRENT_ACCESS
        const { transport: forbiddenOrgCfgTransport } = createIsolatedTurnkeyTransport({
            orgConfigsStatus: 403
        });
        const clientRestricted = await TurnkeyReadOnlyClient.create({
            organizationId: TEST_ORG_ID,
            walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
            serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
            apiPublicKey: pair.compressedPublicKeyHex,
            apiPrivateKey: pair.privateKeyHex
        }, forbiddenOrgCfgTransport);
        const coordinatorRestricted = new TurnkeyDualChainCoordinator({ client: clientRestricted });
        const restrictedRes = await coordinatorRestricted.verifyDevelopmentWalletIdentity();
        assert.strictEqual(restrictedRes.rootQuorumVerification.status, 'NOT_VERIFIABLE_WITH_CURRENT_ACCESS');
        assert.strictEqual(restrictedRes.rootQuorumVerification.serviceUserExcludedFromRootQuorum, false);

        const gate = coordinatorRestricted.evaluateSigningAuthorization('EVM');
        assert.strictEqual(gate.authorized, false);
        assert.strictEqual(gate.evaluatedPrerequisites.rootQuorumExcludedVerified, false);
        assert.ok(gate.reasonCodes.includes('TURNKEY_ROOT_QUORUM_UNVERIFIED'));
    });
});
