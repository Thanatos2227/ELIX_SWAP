import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { KmsSignerProvider } from '../packages/execution/src/signer/kmsSignerProvider';
import {
    Q5_APPROVED_MAX_FRESHNESS_MS,
    Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI
} from '../packages/execution/src/signer/q5PolicyConstants';
import {
    validateGovernanceAndDeployerConfig,
    verifyBootstrapHandoffOnChainEvidence
} from '../packages/contracts/src/deploymentManifest';
import type { SignerPolicy } from '../packages/execution/src/signer/signerInterface';

const TEST_SIGNER = new ethers.Wallet('0x' + '11'.repeat(32));
const TEST_ROUTER = '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662';
const DISTINCT_GOV = '0x739B5579C5d617534803d5129F9563B30E42e3a8';
const DISTINCT_GUARDIAN = '0xd6b4BEc147e97f31B2C06621211d56EFC12723B7';
const DISTINCT_DEPLOYER = '0xF70a2101c6435ce23229e7F19510e00c1Fde987A';
const DISTINCT_TREASURY = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('task-164cq-treasury')).slice(0, 42));
const DISTINCT_FEE_CONTROLLER = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('task-164cq-fee-controller')).slice(0, 42));

function mkPolicy(overrides: Partial<SignerPolicy> = {}): SignerPolicy {
    return {
        allowedChainIds: [11155111],
        destinationAllowlist: [TEST_ROUTER],
        maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
        maxGasLimit: 300_000n,
        maxFeePerGasWei: 50_000_000_000n,
        maxPriorityFeePerGasWei: 2_000_000_000n,
        requireOperatorConfirmation: false,
        allowUnboundedApprovals: false,
        runtimeEnv: { TURNKEY_EMERGENCY_REVOKED: 'false' },
        ...overrides
    };
}

function mkSigner(policy: SignerPolicy): KmsSignerProvider {
    return new KmsSignerProvider({
        environment: 'TESTNET',
        keyId: 'task-164cq-test-key',
        providerType: 'AWS_KMS',
        policy,
        addressResolver: async () => TEST_SIGNER.address,
        signatureDelegate: async (digest: Uint8Array) => {
            const sig = TEST_SIGNER.signingKey.sign(digest);
            return { r: sig.r, s: sig.s, v: sig.v };
        }
    });
}

describe('Task 164CQ — TS-M-01 & GOV-L-02 Regression Closure', () => {
    it('TS-M-01: omitted enforceApprovedQ5ReserveBounds defaults to true (fail-closed)', () => {
        const signer = mkSigner(mkPolicy());
        const nowMs = Date.now();

        // Missing kill-switch env fails closed even on non-TURNKEY_KMS
        const missingKillSwitchSigner = mkSigner(mkPolicy({ runtimeEnv: {} }));
        assert.throws(
            () =>
                missingKillSwitchSigner.validatePolicy({
                    chainId: 11155111,
                    to: TEST_ROUTER,
                    value: 0n,
                    data: '0x',
                    gasLimit: 21_000n,
                    maxFeePerGas: 10_000_000_000n,
                    maxPriorityFeePerGas: 1_000_000_000n,
                    quoteTimestampMs: nowMs,
                    simulationTimestampMs: nowMs,
                    currentTimestampMs: nowMs,
                    observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 10n ** 18n
                }),
            /TURNKEY_EMERGENCY_REVOKED|MISSING_FAIL_CLOSED/
        );

        // Missing quoteTimestampMs rejected by default
        assert.throws(
            () =>
                signer.validatePolicy({
                    chainId: 11155111,
                    to: TEST_ROUTER,
                    value: 0n,
                    data: '0x',
                    gasLimit: 21_000n,
                    maxFeePerGas: 10_000_000_000n,
                    maxPriorityFeePerGas: 1_000_000_000n,
                    simulationTimestampMs: nowMs,
                    currentTimestampMs: nowMs,
                    observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 10n ** 18n
                }),
            /quoteTimestampMs/
        );

        // Missing observedNativeBalanceWei rejected by default
        assert.throws(
            () =>
                signer.validatePolicy({
                    chainId: 11155111,
                    to: TEST_ROUTER,
                    value: 0n,
                    data: '0x',
                    gasLimit: 21_000n,
                    maxFeePerGas: 10_000_000_000n,
                    maxPriorityFeePerGas: 1_000_000_000n,
                    quoteTimestampMs: nowMs,
                    simulationTimestampMs: nowMs,
                    currentTimestampMs: nowMs
                }),
            /observedNativeBalanceWei/
        );

        // Valid full Q5 observation passes by default
        signer.validatePolicy({
            chainId: 11155111,
            to: TEST_ROUTER,
            value: 0n,
            data: '0x',
            gasLimit: 21_000n,
            maxFeePerGas: 10_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            quoteTimestampMs: nowMs - Q5_APPROVED_MAX_FRESHNESS_MS + 1000,
            simulationTimestampMs: nowMs,
            currentTimestampMs: nowMs,
            observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 10n ** 18n
        });
    });

    it('TS-M-01: malformed non-boolean enforceApprovedQ5ReserveBounds fails closed', () => {
        for (const badVal of ['true', 'false', 1, 0, null]) {
            const signer = mkSigner(
                mkPolicy({
                    enforceApprovedQ5ReserveBounds: badVal as unknown as boolean
                })
            );
            assert.throws(
                () =>
                    signer.validatePolicy({
                        chainId: 11155111,
                        to: TEST_ROUTER,
                        value: 0n,
                        data: '0x',
                        gasLimit: 21_000n,
                        maxFeePerGas: 10_000_000_000n,
                        maxPriorityFeePerGas: 1_000_000_000n
                    }),
                /enforceApprovedQ5ReserveBounds must be a boolean/
            );
        }
    });

    it('TS-M-01: explicit false opts out for non-Q5 tests; explicit true enforces all bounds', () => {
        const optOut = mkSigner(mkPolicy({ enforceApprovedQ5ReserveBounds: false, runtimeEnv: {} }));
        optOut.validatePolicy({
            chainId: 11155111,
            to: TEST_ROUTER,
            value: 0n,
            data: '0x',
            gasLimit: 21_000n,
            maxFeePerGas: 10_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n
        });

        const optIn = mkSigner(mkPolicy({ enforceApprovedQ5ReserveBounds: true }));
        assert.throws(
            () =>
                optIn.validatePolicy({
                    chainId: 11155111,
                    to: TEST_ROUTER,
                    value: 0n,
                    data: '0x',
                    gasLimit: 21_000n,
                    maxFeePerGas: 10_000_000_000n,
                    maxPriorityFeePerGas: 1_000_000_000n
                }),
            /quoteTimestampMs/
        );
    });

    it('GOV-L-02: strict mode rejects omitted deployerAddress and omitted handoffTransactions', async () => {
        // Missing deployerAddress fails closed when requireDeployerAddress=true
        const missingDeployer = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: DISTINCT_GOV,
            emergencyGuardian: DISTINCT_GUARDIAN,
            requireDeployerAddress: true
        });
        assert.equal(missingDeployer.valid, false);
        assert.ok(missingDeployer.violations.some((v) => v.code === 'MISSING_DEPLOYER_ADDRESS'));

        // Missing handoffTransactions array fails closed when requireMultiTxHandoff=true
        const txA = `0x${'aa'.repeat(32)}`;
        const missingMultiTx = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: DISTINCT_GOV,
            emergencyGuardian: DISTINCT_GUARDIAN,
            deployerAddress: DISTINCT_DEPLOYER,
            requireDeployerAddress: true,
            requireMultiTxHandoff: true,
            bootstrapHandoff: {
                bootstrapDeployer: DISTINCT_DEPLOYER,
                handoffTargetGovernance: DISTINCT_GOV,
                handoffStatus: 'VERIFIED',
                handoffTxHash: txA,
                handoffReceiptVerified: true
            }
        });
        assert.equal(missingMultiTx.valid, false);
        assert.ok(missingMultiTx.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_MULTI_TX_REQUIRED'));

        // Unauthorized deployer mismatch rejected
        const wrongDeployer = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: DISTINCT_GOV,
            emergencyGuardian: DISTINCT_GUARDIAN,
            deployerAddress: DISTINCT_DEPLOYER,
            requireDeployerAddress: true,
            requireMultiTxHandoff: true,
            bootstrapHandoff: {
                bootstrapDeployer: DISTINCT_TREASURY,
                handoffTargetGovernance: DISTINCT_GOV,
                handoffStatus: 'VERIFIED',
                handoffReceiptVerified: true,
                handoffTransactions: [
                    { targetKey: 'treasury', targetContractAddress: DISTINCT_TREASURY, handoffTxHash: `0x${'01'.repeat(32)}` },
                    { targetKey: 'feeController', targetContractAddress: DISTINCT_FEE_CONTROLLER, handoffTxHash: `0x${'02'.repeat(32)}` }
                ]
            }
        });
        assert.equal(wrongDeployer.valid, false);
        assert.ok(wrongDeployer.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_MISMATCH'));

        // Complete authorized multi-tx handoff passes
        const tx1 = `0x${'11'.repeat(32)}`;
        const tx2 = `0x${'22'.repeat(32)}`;
        const govTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));
        const acceptSelector = ethers.id('acceptGovernance()').slice(0, 10);
        const handoff = {
            bootstrapDeployer: DISTINCT_DEPLOYER,
            handoffTargetGovernance: DISTINCT_GOV,
            handoffStatus: 'VERIFIED' as const,
            handoffReceiptVerified: true,
            handoffTransactions: [
                { targetKey: 'treasury' as const, targetContractAddress: DISTINCT_TREASURY, handoffTxHash: tx1 },
                { targetKey: 'feeController' as const, targetContractAddress: DISTINCT_FEE_CONTROLLER, handoffTxHash: tx2 }
            ]
        };
        const ev = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: handoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: DISTINCT_GOV,
                targetContractAddresses: [DISTINCT_TREASURY, DISTINCT_FEE_CONTROLLER]
            },
            {
                getChainId: async () => 11155111,
                getCode: async () => '0x6080',
                getTransactionReceipt: async (hash: string) => {
                    const target = hash === tx1 ? DISTINCT_TREASURY : DISTINCT_FEE_CONTROLLER;
                    return {
                        transactionHash: hash,
                        blockNumber: 12345,
                        status: 1,
                        chainId: 11155111,
                        to: target,
                        logs: [
                            {
                                address: target,
                                topics: [
                                    govTopic,
                                    ethers.zeroPadValue(DISTINCT_DEPLOYER, 32),
                                    ethers.zeroPadValue(DISTINCT_GOV, 32)
                                ]
                            }
                        ]
                    };
                },
                getTransaction: async (hash: string) => ({
                    hash,
                    to: hash === tx1 ? DISTINCT_TREASURY : DISTINCT_FEE_CONTROLLER,
                    data: acceptSelector,
                    chainId: 11155111,
                    blockNumber: 12345
                }),
                getGovernanceOwner: async () => DISTINCT_GOV
            }
        );
        const valid = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: DISTINCT_GOV,
            emergencyGuardian: DISTINCT_GUARDIAN,
            deployerAddress: DISTINCT_DEPLOYER,
            expectedContractAddresses: [DISTINCT_TREASURY, DISTINCT_FEE_CONTROLLER],
            requireDeployerAddress: true,
            requireMultiTxHandoff: true,
            bootstrapHandoff: handoff,
            onChainHandoffEvidence: ev
        });
        assert.equal(valid.valid, true, JSON.stringify(valid.violations));
    });
});
