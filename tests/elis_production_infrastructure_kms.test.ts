import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
    SigningKey,
    Transaction,
    Interface,
    computeAddress,
    keccak256,
    toUtf8Bytes,
    verifyMessage
} from 'ethers';
import {
    KmsSignerProvider,
    ISecureSignerProvider,
    SignerPolicy,
    KmsSigningRequest,
    DEFAULT_EIP1559_TX_DEFAULTS,
    resolveControlledSignerAuthority,
    ControlledKmsEthersSigner,
    SignerProvenanceAuditRecord,
    issueBoundOperatorConfirmationToken
} from '../packages/execution/src/signer';
import { resolveScopedSignerKey } from '../scripts/secure-runtime-loader';
import { AuthorizationBoundaryBreachError, SecurityPolicyViolationError, ChainIdMismatchError } from '../packages/contracts/src';

describe('ELIS SWAP — Phase 3 Task 55 Production Infrastructure & KMS Test Suite', () => {

    describe('1. Secure Runtime Loader & Environment Scoping', () => {
        it('resolves scoped signer key for TESTNET without contaminating other unconfigured scopes', () => {
            const originalTestnet = process.env.TESTNET_PRIVATE_KEY;
            const originalLocal = process.env.ELIS_LOCAL_PRIVATE_KEY;
            const isolatedDir = 'E:\\APEX\\ELIS\\scratch\\test_nonexistent';

            try {
                delete process.env.ELIS_LOCAL_PRIVATE_KEY;
                process.env.TESTNET_PRIVATE_KEY = '0x1111111111111111111111111111111111111111111111111111111111111111';

                const testnetRes = resolveScopedSignerKey('TESTNET', isolatedDir);
                assert.strictEqual(testnetRes.runtimeSource, 'PROCESS_ENV');
                assert.strictEqual(testnetRes.rawKey, '0x1111111111111111111111111111111111111111111111111111111111111111');

                const localRes = resolveScopedSignerKey('LOCAL', isolatedDir);
                assert.strictEqual(localRes.rawKey, null);
                assert.strictEqual(localRes.runtimeSource, 'NONE_AVAILABLE');
            } finally {
                if (originalLocal) process.env.ELIS_LOCAL_PRIVATE_KEY = originalLocal;
                else delete process.env.ELIS_LOCAL_PRIVATE_KEY;
                if (originalTestnet) process.env.TESTNET_PRIVATE_KEY = originalTestnet;
                else delete process.env.TESTNET_PRIVATE_KEY;
            }
        });


        it('resolves scoped signer key for MAINNET strictly when configured', () => {
            const originalMainnet = process.env.ELIS_MAINNET_PRIVATE_KEY;
            const isolatedDir = 'E:\\APEX\\ELIS\\scratch\\test_nonexistent';
            try {
                process.env.ELIS_MAINNET_PRIVATE_KEY = '0x2222222222222222222222222222222222222222222222222222222222222222';
                const mainnetRes = resolveScopedSignerKey('MAINNET', isolatedDir);
                assert.strictEqual(mainnetRes.runtimeSource, 'PROCESS_ENV');
                assert.strictEqual(mainnetRes.rawKey, '0x2222222222222222222222222222222222222222222222222222222222222222');
            } finally {
                if (originalMainnet) process.env.ELIS_MAINNET_PRIVATE_KEY = originalMainnet;
                else delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            }
        });
    });

    describe('2. KMS Signer Provider Policy Invariants & EIP-1559 Correctness', () => {
        const deterministicTestKey = new SigningKey(keccak256(toUtf8Bytes('elis-task-159-deterministic-kms-test-key')));
        const deterministicTestAddress = computeAddress(deterministicTestKey.publicKey);
        const mockSpokePool = '0x6f26Bf09B1C792e3228e5467807a900A503c0281';
        const unallowlistedAddress = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';

        const TEST_KMS_HMAC_SECRET = 'test-only-kms-hmac-secret-material-task163r-001';
        const signBoundTokenForReq = (
            req: KmsSigningRequest,
            keyId: string,
            secret = TEST_KMS_HMAC_SECRET
        ): string =>
            issueBoundOperatorConfirmationToken(
                {
                    chainId: req.chainId,
                    signerAddress: deterministicTestAddress,
                    to: req.to,
                    valueWei: req.value,
                    calldataHash: keccak256(req.data),
                    nonce: req.nonce ?? DEFAULT_EIP1559_TX_DEFAULTS.nonce,
                    gasLimit: req.gasLimit ?? DEFAULT_EIP1559_TX_DEFAULTS.gasLimit,
                    maxFeePerGas: req.maxFeePerGas ?? DEFAULT_EIP1559_TX_DEFAULTS.maxFeePerGas,
                    maxPriorityFeePerGas: req.maxPriorityFeePerGas ?? DEFAULT_EIP1559_TX_DEFAULTS.maxPriorityFeePerGas,
                    keyId,
                    authorizationId: req.authorizationId
                },
                { hmacSecret: secret }
            );

        const productionPolicy: SignerPolicy = {
            allowedChainIds: [1, 137, 42161],
            maxTransactionValueWei: 1000000000000000000n, // 1.0 ETH/POL max
            maxGasLimit: 500000n,
            maxFeePerGasWei: 500000000000n, // 500 Gwei test ceiling
            maxPriorityFeePerGasWei: 100000000000n, // 100 Gwei test ceiling
            destinationAllowlist: [mockSpokePool],
            requireOperatorConfirmation: true,
            confirmationTokenHmacSecret: TEST_KMS_HMAC_SECRET,
            allowUnboundedApprovals: false,
            // Explicit opt-out for non-Q5 AWS KMS signature/format unit tests (Task 164CQ / TS-M-01)
            enforceApprovedQ5ReserveBounds: false,
            tokenCapPolicies: {
                [`137:${mockSpokePool.toLowerCase()}`]: {
                    chainId: 137,
                    tokenAddress: mockSpokePool,
                    decimals: 6,
                    maxTransferAmountRaw: 10000000n,
                    maxApprovalAmountRaw: 10000000n
                },
                [`11155111:${mockSpokePool.toLowerCase()}`]: {
                    chainId: 11155111,
                    tokenAddress: mockSpokePool,
                    decimals: 6,
                    maxTransferAmountRaw: 10000000n,
                    maxApprovalAmountRaw: 10000000n
                }
            }
        };

        const createDeterministicKmsProvider = (policy: SignerPolicy = productionPolicy): ISecureSignerProvider => {
            return new KmsSignerProvider({
                environment: 'PRODUCTION',
                keyId: 'arn:aws:kms:us-east-1:123456789012:key/elis-prod-signer-01',
                providerType: 'AWS_KMS',
                policy,
                addressResolver: async () => deterministicTestAddress,
                signatureDelegate: async (digest: Uint8Array) => {
                    const sig = deterministicTestKey.sign(digest);
                    return {
                        r: sig.r,
                        s: sig.s,
                        v: sig.v
                    };
                }
            });
        };

        it('returns resolved address and validates address format', async () => {
            const provider = createDeterministicKmsProvider();
            const address = await provider.getAddress();
            assert.strictEqual(address, deterministicTestAddress);
        });

        it('rejects transactions to unallowlisted destination', async () => {
            const provider = createDeterministicKmsProvider();
            const req: KmsSigningRequest = {
                chainId: 137,
                to: unallowlistedAddress,
                value: 0n,
                data: '0x'
            };

            assert.throws(() => {
                provider.validatePolicy(req);
            }, (err: any) => err instanceof AuthorizationBoundaryBreachError);
        });


        it('rejects transactions exceeding value limit', async () => {
            const provider = createDeterministicKmsProvider();
            const req: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 2000000000000000000n, // 2 ETH > 1 ETH limit
                data: '0x'
            };

            assert.throws(() => {
                provider.validatePolicy(req);
            }, (err: any) => err instanceof SecurityPolicyViolationError);
        });

        it('rejects transactions on unauthorized chainId', async () => {
            const provider = createDeterministicKmsProvider();
            const req: KmsSigningRequest = {
                chainId: 56, // BSC not in allowedChainIds
                to: mockSpokePool,
                value: 0n,
                data: '0x'
            };

            assert.throws(() => {
                provider.validatePolicy(req);
            }, (err: any) => err instanceof ChainIdMismatchError);
        });

        it('rejects unbounded token approvals when policy prohibits them (including uppercase)', async () => {
            const provider = createDeterministicKmsProvider();
            const req: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x095ea7b30000000000000000000000006f26bf09b1c792e3228e5467807a900a503c0281FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF'
            };

            assert.throws(() => {
                provider.validatePolicy(req);
            }, (err: any) => err instanceof SecurityPolicyViolationError);
        });

        it('signs authentic RLP EIP-1559 transaction with Keccak-256 digest and verified sender recovery', async () => {
            const provider = createDeterministicKmsProvider();
            const slotKey = '0x0000000000000000000000000000000000000000000000000000000000000001';
            const approveCalldata = new Interface(['function approve(address spender, uint256 amount)'])
                .encodeFunctionData('approve', [mockSpokePool, 1000000n]);
            const req: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 100000000000000000n,
                data: approveCalldata,
                nonce: 7,
                gasLimit: 250000n,
                maxFeePerGas: 60000000000n,
                maxPriorityFeePerGas: 30000000000n,
                accessList: [
                    { address: mockSpokePool, storageKeys: [slotKey] }
                ]
            };

            const signed = await provider.signTransaction(req, signBoundTokenForReq(req, provider.keyId));
            assert.ok(signed.rawTransaction.startsWith('0x02'), 'EIP-1559 signed tx must start with 0x02 type byte');
            assert.strictEqual(signed.transactionHash, keccak256(signed.rawTransaction));
            assert.strictEqual(signed.providerType, 'AWS_KMS');
            assert.strictEqual(signed.keyId, 'arn:aws:kms:us-east-1:123456789012:key/elis-prod-signer-01');

            const decoded = Transaction.from(signed.rawTransaction);
            assert.strictEqual(decoded.type, 2);
            assert.strictEqual(decoded.chainId, 137n);
            assert.strictEqual(decoded.nonce, 7);
            assert.strictEqual(decoded.to?.toLowerCase(), mockSpokePool.toLowerCase());
            assert.strictEqual(decoded.value, 100000000000000000n);
            assert.strictEqual(decoded.data, approveCalldata);
            assert.strictEqual(decoded.gasLimit, 250000n);
            assert.strictEqual(decoded.maxFeePerGas, 60000000000n);
            assert.strictEqual(decoded.maxPriorityFeePerGas, 30000000000n);
            assert.ok(decoded.accessList, 'Decoded EIP-1559 transaction must carry accessList');
            assert.strictEqual(decoded.accessList.length, 1);
            assert.strictEqual(decoded.accessList[0].address.toLowerCase(), mockSpokePool.toLowerCase());
            assert.deepStrictEqual(decoded.accessList[0].storageKeys, [slotKey]);
            assert.strictEqual(decoded.from?.toLowerCase(), deterministicTestAddress.toLowerCase());
            assert.strictEqual(decoded.hash, signed.transactionHash);
        });

        it('enforces testnet-only chain isolation and verifies EIP-191 signMessage recovery', async () => {
            const testnetPolicy: SignerPolicy = {
                allowedChainIds: [11155111, 421614],
                maxTransactionValueWei: 100000000000000000n,
                maxGasLimit: 500000n,
                maxFeePerGasWei: 100000000000n,
                maxPriorityFeePerGasWei: 10000000000n,
                destinationAllowlist: ['0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662'],
                requireOperatorConfirmation: true,
                confirmationTokenHmacSecret: TEST_KMS_HMAC_SECRET,
                allowUnboundedApprovals: false,
                enforceApprovedQ5ReserveBounds: false
            };
            const testnetProvider = createDeterministicKmsProvider(testnetPolicy);

            assert.throws(() => {
                testnetProvider.validatePolicy({
                    chainId: 1,
                    to: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662',
                    value: 0n,
                    data: '0x'
                });
            }, (err: any) => err instanceof ChainIdMismatchError);

            const testnetReq: KmsSigningRequest = {
                chainId: 11155111,
                to: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662',
                value: 1000000000000000n,
                data: '0x',
                nonce: 2,
                gasLimit: 120000n,
                maxFeePerGas: 20000000000n,
                maxPriorityFeePerGas: 1000000000n
            };
            const signed = await testnetProvider.signTransaction(
                testnetReq,
                signBoundTokenForReq(testnetReq, testnetProvider.keyId)
            );
            const decoded = Transaction.from(signed.rawTransaction);
            assert.strictEqual(decoded.chainId, 11155111n);
            assert.strictEqual(decoded.from?.toLowerCase(), deterministicTestAddress.toLowerCase());

            const sigHex = await testnetProvider.signMessage('ELIS_KMS_TEST_MESSAGE');
            assert.strictEqual(verifyMessage('ELIS_KMS_TEST_MESSAGE', sigHex).toLowerCase(), deterministicTestAddress.toLowerCase());
        });

        it('rejects mismatched delegate signature recovery, off-curve signatures, high-S malleability, and invalid gas/nonce/hex', async () => {
            const wrongSigningKey = new SigningKey(keccak256(toUtf8Bytes('elis-task-159-wrong-signer-key')));
            const badRecoveryProvider = new KmsSignerProvider({
                environment: 'TESTNET',
                keyId: 'arn:aws:kms:us-east-1:123456789012:key/elis-bad-recovery',
                providerType: 'AWS_KMS',
                policy: productionPolicy,
                addressResolver: async () => deterministicTestAddress,
                signatureDelegate: async (digest: Uint8Array) => {
                    const sig = wrongSigningKey.sign(digest);
                    return { r: sig.r, s: sig.s, v: sig.v };
                }
            });

            const badRecoveryReq: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x'
            };
            await assert.rejects(async () => {
                await badRecoveryProvider.signTransaction(
                    badRecoveryReq,
                    signBoundTokenForReq(badRecoveryReq, badRecoveryProvider.keyId)
                );
            }, (err: any) => err instanceof AuthorizationBoundaryBreachError);

            const offCurveProvider = new KmsSignerProvider({
                environment: 'TESTNET',
                keyId: 'arn:aws:kms:us-east-1:123456789012:key/elis-off-curve',
                providerType: 'AWS_KMS',
                policy: productionPolicy,
                addressResolver: async () => deterministicTestAddress,
                signatureDelegate: async () => ({
                    r: '0x' + '11'.repeat(32),
                    s: '0x' + '22'.repeat(32),
                    v: 27
                })
            });

            const offCurveReq: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x'
            };
            await assert.rejects(async () => {
                await offCurveProvider.signTransaction(
                    offCurveReq,
                    signBoundTokenForReq(offCurveReq, offCurveProvider.keyId)
                );
            }, (err: any) => err instanceof SecurityPolicyViolationError);

            const highSProvider = new KmsSignerProvider({
                environment: 'TESTNET',
                keyId: 'arn:aws:kms:us-east-1:123456789012:key/elis-high-s',
                providerType: 'AWS_KMS',
                policy: productionPolicy,
                addressResolver: async () => deterministicTestAddress,
                signatureDelegate: async () => ({
                    r: '0x' + '11'.repeat(32),
                    s: '0x' + 'ff'.repeat(32),
                    v: 27
                })
            });

            const highSReq: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x'
            };
            await assert.rejects(async () => {
                await highSProvider.signTransaction(
                    highSReq,
                    signBoundTokenForReq(highSReq, highSProvider.keyId)
                );
            }, (err: any) => err instanceof SecurityPolicyViolationError);

            const provider = createDeterministicKmsProvider();
            assert.throws(() => provider.validatePolicy({
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x123'
            }), (err: any) => err instanceof SecurityPolicyViolationError);
            assert.throws(() => provider.validatePolicy({
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x',
                nonce: -1
            }), (err: any) => err instanceof SecurityPolicyViolationError);
            assert.throws(() => provider.validatePolicy({
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x',
                maxFeePerGas: 10n,
                maxPriorityFeePerGas: 20n
            }), (err: any) => err instanceof SecurityPolicyViolationError);
            assert.throws(() => provider.validatePolicy({
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x',
                maxFeePerGas: 600000000000n // > 500 Gwei cap
            }), (err: any) => err instanceof SecurityPolicyViolationError);
        });

        it('fails closed when operator confirmation token is missing', async () => {
            const provider = createDeterministicKmsProvider();
            const req: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 100000000000000000n,
                data: '0x'
            };

            await assert.rejects(async () => {
                await provider.signTransaction(req);
            }, (err: any) => err instanceof AuthorizationBoundaryBreachError);
        });

        it('Task 161 L-160-1 & INFO-160-1: rejects asymmetric fees consistently and enforces explicit parameter mode', async () => {
            const provider = createDeterministicKmsProvider();
            const asymmetricFeeReq: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x',
                maxPriorityFeePerGas: 1000000000n
            };
            assert.throws(
                () => provider.validatePolicy(asymmetricFeeReq),
                (err: any) => err instanceof SecurityPolicyViolationError
            );
            await assert.rejects(
                async () => provider.signTransaction(asymmetricFeeReq, 'CONFIRM_TASK_161'),
                (err: any) => err instanceof SecurityPolicyViolationError
            );

            // Default values applied consistently when omitted under standard policy
            const defaultReq: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x'
            };
            const signedDefault = await provider.signTransaction(
                defaultReq,
                signBoundTokenForReq(defaultReq, provider.keyId)
            );
            const decodedDefault = Transaction.from(signedDefault.rawTransaction);
            assert.strictEqual(decodedDefault.nonce, DEFAULT_EIP1559_TX_DEFAULTS.nonce);
            assert.strictEqual(decodedDefault.gasLimit, DEFAULT_EIP1559_TX_DEFAULTS.gasLimit);
            assert.strictEqual(decodedDefault.maxFeePerGas, DEFAULT_EIP1559_TX_DEFAULTS.maxFeePerGas);
            assert.strictEqual(decodedDefault.maxPriorityFeePerGas, DEFAULT_EIP1559_TX_DEFAULTS.maxPriorityFeePerGas);

            const strictProvider = createDeterministicKmsProvider({
                ...productionPolicy,
                requireExplicitTxParameters: true
            });
            assert.throws(
                () => strictProvider.validatePolicy({ chainId: 137, to: mockSpokePool, value: 0n, data: '0x' }),
                (err: any) => err instanceof SecurityPolicyViolationError
            );
        });

        it('Task 161 L-160-2: rejects odd-length and malformed hex scalars with controlled SecurityPolicyViolationError', async () => {
            const oddRProvider = new KmsSignerProvider({
                environment: 'TESTNET',
                keyId: 'arn:aws:kms:us-east-1:123456789012:key/elis-odd-r',
                providerType: 'AWS_KMS',
                policy: productionPolicy,
                addressResolver: async () => deterministicTestAddress,
                signatureDelegate: async () => ({
                    r: '0x' + '1'.repeat(63),
                    s: '0x' + '22'.repeat(32),
                    v: 27
                })
            });

            const oddRReq: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x'
            };
            await assert.rejects(
                async () => oddRProvider.signTransaction(oddRReq, signBoundTokenForReq(oddRReq, oddRProvider.keyId)),
                (err: any) => err instanceof SecurityPolicyViolationError && err.message.includes('odd-length')
            );

            const oddSProvider = new KmsSignerProvider({
                environment: 'TESTNET',
                keyId: 'arn:aws:kms:us-east-1:123456789012:key/elis-odd-s',
                providerType: 'AWS_KMS',
                policy: productionPolicy,
                addressResolver: async () => deterministicTestAddress,
                signatureDelegate: async () => ({
                    r: '0x' + '11'.repeat(32),
                    s: '0xabc',
                    v: 28
                })
            });

            const oddSReq: KmsSigningRequest = {
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: '0x'
            };
            await assert.rejects(
                async () => oddSProvider.signTransaction(oddSReq, signBoundTokenForReq(oddSReq, oddSProvider.keyId)),
                (err: any) => err instanceof SecurityPolicyViolationError
            );
        });

        it('Task 161 L-160-3: enforces ABI-decoded approval policy across ERC20, Permit2, increaseAllowance, setApprovalForAll, permit, and multicall', () => {
            const cappedPolicy: SignerPolicy = {
                ...productionPolicy,
                tokenCapPolicies: {
                    [`137:${mockSpokePool.toLowerCase()}`]: {
                        chainId: 137,
                        tokenAddress: mockSpokePool,
                        decimals: 6,
                        maxTransferAmountRaw: 5000000n,
                        maxApprovalAmountRaw: 5000000n
                    }
                }
            };
            const provider = createDeterministicKmsProvider(cappedPolicy);
            const erc20 = new Interface([
                'function approve(address spender, uint256 amount)',
                'function increaseAllowance(address spender, uint256 addedValue)'
            ]);
            const permit2 = new Interface([
                'function approve(address token, address spender, uint160 amount, uint48 expiration)',
                'function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature)'
            ]);
            const nft = new Interface(['function setApprovalForAll(address operator, bool approved)']);
            const eip2612 = new Interface([
                'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)'
            ]);
            const multicallIface = new Interface(['function multicall(bytes[] data)']);

            const checkBlocked = (data: string, label: string) => {
                assert.throws(
                    () => provider.validatePolicy({ chainId: 137, to: mockSpokePool, value: 0n, data }),
                    (err: any) => err instanceof SecurityPolicyViolationError,
                    `Expected rejection for ${label}`
                );
            };

            // Uppercase selector + near-max uint256 (2^256 - 2) + 2^255 + excess cap
            const approveMaxMinusOne = erc20.encodeFunctionData('approve', [mockSpokePool, (1n << 256n) - 2n]);
            checkBlocked('0x095EA7B3' + approveMaxMinusOne.slice(10), 'uppercase approve near-max');
            checkBlocked(erc20.encodeFunctionData('approve', [mockSpokePool, 1n << 255n]), 'approve 2^255');
            checkBlocked(erc20.encodeFunctionData('approve', [mockSpokePool, 6000000n]), 'approve above cap');
            checkBlocked('0x095ea7b300001234', 'malformed truncated approve');

            // increaseAllowance
            checkBlocked(erc20.encodeFunctionData('increaseAllowance', [mockSpokePool, (1n << 256n) - 1n]), 'increaseAllowance uint256.max');
            checkBlocked(erc20.encodeFunctionData('increaseAllowance', [mockSpokePool, (1n << 256n) - 2n]), 'increaseAllowance near-max');
            checkBlocked('0x39509351deadbeef', 'malformed increaseAllowance');

            const validPermitDeadline = Math.floor(Date.now() / 1000) + 45;
            // Permit2 approve (uint160) & PermitSingle
            checkBlocked(permit2.encodeFunctionData('approve', [mockSpokePool, unallowlistedAddress, (1n << 160n) - 1n, validPermitDeadline]), 'Permit2 uint160.max');
            checkBlocked(permit2.encodeFunctionData('approve', [mockSpokePool, unallowlistedAddress, 1n << 159n, validPermitDeadline]), 'Permit2 2^159');
            checkBlocked('0x87517c450000', 'malformed Permit2 approve');
            checkBlocked(
                permit2.encodeFunctionData('permit', [
                    deterministicTestAddress,
                    {
                        details: { token: mockSpokePool, amount: (1n << 160n) - 1n, expiration: validPermitDeadline, nonce: 0 },
                        spender: unallowlistedAddress,
                        sigDeadline: validPermitDeadline
                    },
                    '0x1234'
                ]),
                'Permit2 PermitSingle uint160.max'
            );

            // setApprovalForAll(true) blocked; revocation (false) permitted
            checkBlocked(nft.encodeFunctionData('setApprovalForAll', [unallowlistedAddress, true]), 'setApprovalForAll true');
            assert.doesNotThrow(() => provider.validatePolicy({
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: nft.encodeFunctionData('setApprovalForAll', [unallowlistedAddress, false])
            }));

            // EIP-2612 permit
            checkBlocked(
                eip2612.encodeFunctionData('permit', [
                    deterministicTestAddress,
                    unallowlistedAddress,
                    (1n << 256n) - 1n,
                    validPermitDeadline,
                    27,
                    '0x' + '11'.repeat(32),
                    '0x' + '22'.repeat(32)
                ]),
                'EIP-2612 permit uint256.max'
            );

            // Nested multicall smuggling unbounded approve fails closed
            const nestedApprove = erc20.encodeFunctionData('approve', [mockSpokePool, (1n << 256n) - 1n]);
            checkBlocked(multicallIface.encodeFunctionData('multicall', [[nestedApprove]]), 'multicall wrapped approve');

            // Valid bounded approvals pass, and non-approval calls (transfer to 0xFFf...fFF) do not false-positive
            const erc20TransferIface = new Interface(['function transfer(address to, uint256 amount)']);
            assert.doesNotThrow(() => provider.validatePolicy({
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: erc20.encodeFunctionData('approve', [mockSpokePool, 1000000n])
            }));
            assert.doesNotThrow(() => provider.validatePolicy({
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: permit2.encodeFunctionData('approve', [mockSpokePool, unallowlistedAddress, 1000000n, validPermitDeadline])
            }));
            assert.doesNotThrow(() => provider.validatePolicy({
                chainId: 137,
                to: mockSpokePool,
                value: 0n,
                data: erc20TransferIface.encodeFunctionData('transfer', ['0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF', 1000000n])
            }));
        });

        it('Task 161 M-160-1: enforces zero silent fallback to raw key and binds ControlledKmsEthersSigner with provenance', async () => {
            assert.throws(
                () => resolveControlledSignerAuthority({
                    env: {
                        ELIS_SIGNER_MODE: 'KMS',
                        TESTNET_PRIVATE_KEY: '0x' + '33'.repeat(32)
                    },
                    rawScopedKey: '0x' + '33'.repeat(32)
                }),
                (err: any) => err instanceof AuthorizationBoundaryBreachError && err.message.includes('KMS_SIGNER_UNAVAILABLE_NO_RAW_FALLBACK')
            );

            assert.throws(
                () => resolveControlledSignerAuthority({
                    env: {
                        AWS_KMS_KEY_ID: 'arn:aws:kms:us-east-1:123456789012:key/elis-kms',
                        TESTNET_PRIVATE_KEY: '0x' + '33'.repeat(32)
                    },
                    rawScopedKey: '0x' + '33'.repeat(32)
                }),
                (err: any) => err instanceof AuthorizationBoundaryBreachError
            );

            const kmsProvider = createDeterministicKmsProvider({
                ...productionPolicy,
                allowedChainIds: [11155111]
            });

            const sharedReadProvider = {
                getNetwork: async () => ({ chainId: 11155111n }),
                getBalance: async () => 500_000_000_000_000_000n
            } as any;
            assert.throws(
                () => new ControlledKmsEthersSigner({
                    kmsSigner: kmsProvider,
                    provider: sharedReadProvider,
                    readProvider: sharedReadProvider
                }),
                (err: any) => err instanceof AuthorizationBoundaryBreachError && err.message.includes('SHARED_READ_PROVIDER_FORBIDDEN_FOR_BROADCAST')
            );

            const broadcastedRawTxs: string[] = [];
            const isolatedBroadcastProvider = {
                getNetwork: async () => ({ chainId: 11155111n }),
                getBalance: async () => 500_000_000_000_000_000n,
                getTransactionCount: async () => 5,
                estimateGas: async () => 120000n,
                getFeeData: async () => ({
                    maxFeePerGas: 30000000000n,
                    maxPriorityFeePerGas: 2000000000n,
                    gasPrice: 30000000000n
                }),
                broadcastTransaction: async (rawTx: string) => {
                    broadcastedRawTxs.push(rawTx);
                    return {
                        hash: keccak256(rawTx),
                        wait: async () => ({ status: 1, blockNumber: 9001, gasUsed: 95000n })
                    };
                }
            } as any;

            const auditTrail: SignerProvenanceAuditRecord[] = [];
            const adapterSigner = new ControlledKmsEthersSigner({
                kmsSigner: kmsProvider,
                provider: isolatedBroadcastProvider,
                readProvider: sharedReadProvider,
                operatorConfirmationTokenProvider: (ctx) =>
                    issueBoundOperatorConfirmationToken(
                        { ...ctx, valueWei: ctx.value, keyId: kmsProvider.keyId },
                        { hmacSecret: TEST_KMS_HMAC_SECRET }
                    ),
                auditTrail
            });

            const txResp = await adapterSigner.sendTransaction({
                to: mockSpokePool,
                data: '0x',
                value: 0n
            });

            assert.strictEqual(broadcastedRawTxs.length, 1);
            assert.ok(broadcastedRawTxs[0].startsWith('0x02'));
            assert.strictEqual(auditTrail.length, 1);
            assert.strictEqual(auditTrail[0].chainId, 11155111);
            assert.strictEqual(auditTrail[0].txHash, txResp.hash);
            assert.strictEqual(auditTrail[0].signerAddress, deterministicTestAddress);
            assert.strictEqual(auditTrail[0].keyId, kmsProvider.keyId);
        });
    });

    describe('3. Production Deployment Invariant Validation', () => {
        it('validates that 8 deployment manifests exist and maintain strict zero-fabrication', () => {
            const fs = require('fs');
            const path = require('path');
            const targetChains = [1, 10, 56, 137, 8453, 42161, 43114, 31337];

            for (const chainId of targetChains) {
                const manifestPath = path.resolve(process.cwd(), 'deployments', `${chainId}.json`);
                assert.ok(fs.existsSync(manifestPath), `Manifest for chain ${chainId} must exist`);
                const content = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                assert.strictEqual(content.chainId, chainId);

                if (chainId !== 31337) {
                    assert.strictEqual(content.treasury, null, `Mainnet chain ${chainId} treasury must be null`);
                    assert.strictEqual(content.v3Router, null, `Mainnet chain ${chainId} v3Router must be null`);
                }
            }
        });
    });
});
