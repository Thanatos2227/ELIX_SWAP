import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Wallet, ethers, getAddress, keccak256, parseEther, parseUnits, toUtf8Bytes } from 'ethers';
import {
    CompanionSecurityContractRecord,
    DEPLOY_SCRIPT_TOTAL_CONTRACTS,
    PERMIT2_SUPPORTED_CHAINS,
    REQUIRED_ELIS_MANIFEST_CONTRACTS,
    TestnetDeploymentManifest,
    createEmptyTestnetManifest,
    validateBoundOnChainManifestEvidence,
    validateGovernanceAndDeployerConfig,
    verifyBootstrapHandoffOnChainEvidence,
    verifyCompanionContractOnChainEvidence,
    verifyManifestAgainstOnChainEvidence
} from '../packages/contracts/src';
import { enforceCuratedTestnetExecutionPolicy } from '../packages/chains/src';
import {
    Q5_APPROVED_DURABLE_NONCE_DISABLED,
    Q5_APPROVED_MAX_FRESHNESS_SECONDS,
    Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
    Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
    TurnkeyDualChainCoordinator
} from '../packages/execution/src';
import { resolveScopedSignerKey, resolveSecureSignerKey } from '../scripts/secure-runtime-loader';
import {
    EXPECTED_OPERATOR_ADDRESS,
    runControlledPolygonCrossChainExecution
} from '../scripts/execute-controlled-polygon-crosschain';
import { runTask43BPreparation } from '../scripts/prepare-wmatic';

const GOV_TRANSFERRED_TOPIC = keccak256(toUtf8Bytes('GovernanceTransferred(address,address)'));

function deterministicAddr(seedByte: number): string {
    return getAddress(`0x${seedByte.toString(16).padStart(2, '0').repeat(20)}`);
}

function padTopicAddress(addr: string): string {
    return `0x${addr.slice(2).toLowerCase().padStart(64, '0')}`;
}

function buildVerified12ContractSepoliaBundle() {
    const gov = deterministicAddr(0x61);
    const guardian = deterministicAddr(0x62);
    const deployer = deterministicAddr(0x63);
    const compAddr = deterministicAddr(0x64);
    const weth = deterministicAddr(0x71);
    const usdc = deterministicAddr(0x72);
    const spoke = deterministicAddr(0x73);
    const runtimeHash = keccak256('0x60806040');
    const nowIso = new Date().toISOString();

    const manifest: TestnetDeploymentManifest = createEmptyTestnetManifest({
        networkId: 'sepolia',
        chainId: 11155111,
        requiredDependencies: {
            weth: { dependencyName: 'WETH', address: weth, requiredForExecution: true, sourceConfigRef: 'test', bytecodeVerified: true },
            usdc: { dependencyName: 'USDC', address: usdc, requiredForExecution: true, sourceConfigRef: 'test', bytecodeVerified: true },
            acrossV3SpokePool: { dependencyName: 'Across', address: spoke, requiredForExecution: true, sourceConfigRef: 'test', bytecodeVerified: true },
            permit2: { dependencyName: 'Permit2', address: null, requiredForExecution: true, sourceConfigRef: 'test', bytecodeVerified: false }
        }
    });
    manifest.verificationStatus = 'VERIFIED';
    manifest.sourceCommit = 'b2'.repeat(20);
    manifest.deploymentTimestamp = nowIso;
    manifest.evidenceReferences = ['https://sepolia.etherscan.io/tx/0x11'];
    manifest.ownershipGovernance = {
        expectedGovernanceAddress: gov,
        observedGovernanceOwner: gov,
        pendingGovernanceAddress: null,
        emergencyPauseGuardian: guardian,
        ownershipVerified: true,
        ownershipEvidenceRef: 'https://sepolia.etherscan.io/gov'
    };

    const contractChecks: Record<string, any> = {};
    REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
        const addr = deterministicAddr(0x20 + idx);
        const txHash = `0x${(0x30 + idx).toString(16).padStart(2, '0').repeat(32)}`;
        manifest.contracts[spec.key] = {
            contractName: spec.contractName,
            address: addr,
            deploymentTxHash: txHash,
            deploymentBlockNumber: 7000 + idx,
            runtimeBytecodeHash: runtimeHash,
            verificationStatus: 'VERIFIED',
            evidenceReferences: [`https://sepolia.etherscan.io/tx/${txHash}`]
        };
        contractChecks[spec.key] = {
            address: addr,
            bytecodePresent: true,
            runtimeHashMatched: true,
            receiptConfirmed: true,
            contractAddressMatched: true,
            governanceOwnerMatched: new Set(['treasury', 'feeController', 'v1Factory', 'v2Factory', 'v3Factory', 'unifiedRouter', 'crossChainRouter']).has(spec.key) ? true : null
        };
    });

    const companion: CompanionSecurityContractRecord = {
        contractName: 'ElisCircuitBreaker',
        chainId: 11155111,
        address: compAddr,
        deploymentTxHash: `0x${'ab'.repeat(32)}`,
        deploymentBlockNumber: 7100,
        runtimeBytecodeHash: runtimeHash,
        verificationStatus: 'VERIFIED',
        expectedGovernanceAddress: gov,
        expectedEmergencyGuardian: guardian,
        evidenceReferences: ['https://sepolia.etherscan.io/comp']
    };

    const onChainEvidence = {
        provenance: 'ON_CHAIN_RPC_VERIFIED' as const,
        verificationLevel: 'INDEPENDENTLY_VERIFIED' as const,
        verified: true,
        chainIdVerified: true,
        observedChainId: 11155111,
        governanceVerified: true,
        checkedAtIso: nowIso,
        contractChecks,
        dependencyChecks: {
            weth: { address: weth, bytecodePresent: true },
            usdc: { address: usdc, bytecodePresent: true },
            acrossV3SpokePool: { address: spoke, bytecodePresent: true },
            permit2: { address: null, bytecodePresent: false, reason: 'Permit2 unsupported on Sepolia' }
        },
        failures: []
    };

    const companionOnChainEvidence = {
        provenance: 'ON_CHAIN_RPC_VERIFIED' as const,
        verified: true,
        chainIdVerified: true,
        bytecodePresent: true,
        runtimeHashMatched: true,
        receiptConfirmed: true,
        contractAddressMatched: true,
        governanceOwnerMatched: true,
        emergencyGuardianMatched: true,
        address: compAddr,
        observedChainId: 11155111,
        checkedAtIso: nowIso,
        failures: []
    };

    return { gov, guardian, deployer, compAddr, manifest, companion, onChainEvidence, companionOnChainEvidence };
}

describe('TASK 163AA — Bootstrap Handoff Closure & Residual Trust-Boundary Hardening', () => {
    it('1. M-163Z-1: Rejects all 12 unverified/forged/incomplete bootstrap handoff cases and accepts only Case 13 RPC-verified handoff', async () => {
        const bundle = buildVerified12ContractSepoliaBundle();
        const { gov, guardian, deployer, manifest } = bundle;
        const treasuryAddr = manifest.contracts.treasury.address!;
        const feeControllerAddr = manifest.contracts.feeController.address!;
        const handoffTxHash = `0x${'d1'.repeat(32)}`;
        const feeHandoffTxHash = `0x${'d3'.repeat(32)}`;
        const otherTxHash = `0x${'d2'.repeat(32)}`;
        const attackerAddr = deterministicAddr(0x99);

        const buildTrustedReader = (overrides: Record<string, any> = {}) => ({
            getChainId: async () => 11155111,
            getCode: async () => '0x60806040',
            getTransactionReceipt: async (hash: string) => {
                if (hash.toLowerCase() === feeHandoffTxHash.toLowerCase()) {
                    return {
                        transactionHash: feeHandoffTxHash,
                        blockNumber: 8889,
                        status: 1,
                        chainId: 11155111,
                        to: feeControllerAddr,
                        logs: [
                            {
                                address: feeControllerAddr,
                                topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(gov)]
                            }
                        ]
                    };
                }
                return {
                    transactionHash: handoffTxHash,
                    blockNumber: 8888,
                    status: 1,
                    chainId: 11155111,
                    to: treasuryAddr,
                    logs: [
                        {
                            address: treasuryAddr,
                            topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(gov)]
                        }
                    ]
                };
            },
            getGovernanceOwner: async () => gov,
            getTransaction: async (hash: string) => {
                const isFee = hash.toLowerCase() === feeHandoffTxHash.toLowerCase();
                return {
                    hash,
                    to: isFee ? feeControllerAddr : treasuryAddr,
                    data: '0x238efcbc',
                    chainId: 11155111,
                    blockNumber: isFee ? 8889 : 8888
                };
            },
            ...overrides
        });

        const validHandoff = {
            bootstrapDeployer: deployer,
            handoffTargetGovernance: gov,
            handoffStatus: 'VERIFIED' as const,
            handoffTxHash,
            handoffBlockNumber: 8888,
            handoffReceiptVerified: true
        };
        const validDualHandoff = {
            bootstrapDeployer: deployer,
            handoffTargetGovernance: gov,
            handoffStatus: 'VERIFIED' as const,
            handoffTxHash: null,
            handoffReceiptVerified: true,
            handoffTransactions: [
                {
                    targetKey: 'treasury' as const,
                    targetContractAddress: treasuryAddr,
                    handoffTxHash,
                    handoffTargetGovernance: gov,
                    handoffBlockNumber: 8888,
                    chainId: 11155111
                },
                {
                    targetKey: 'feeController' as const,
                    targetContractAddress: feeControllerAddr,
                    handoffTxHash: feeHandoffTxHash,
                    handoffTargetGovernance: gov,
                    handoffBlockNumber: 8889,
                    chainId: 11155111
                }
            ]
        };

        // Case 13: Valid independently verified handoff (ONLY passing case)
        const validEvidence = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: validDualHandoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: gov,
                targetContractAddresses: [treasuryAddr, feeControllerAddr]
            },
            buildTrustedReader()
        );
        assert.equal(validEvidence.verified, true, JSON.stringify(validEvidence.failures));
        const passRes = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            treasuryAddress: treasuryAddr,
            expectedContractAddresses: [treasuryAddr, feeControllerAddr],
            bootstrapHandoff: validHandoff,
            onChainHandoffEvidence: validEvidence
        });
        assert.equal(passRes.valid, true, JSON.stringify(passRes.violations));

        // Case 1: handoffReceiptVerified omitted (even WITH valid-looking onChainHandoffEvidence)
        const case1 = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            bootstrapHandoff: {
                bootstrapDeployer: deployer,
                handoffTargetGovernance: gov,
                handoffStatus: 'VERIFIED',
                handoffTxHash
            },
            onChainHandoffEvidence: validEvidence
        });
        assert.equal(case1.valid, false);
        assert.ok(case1.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID'));

        // Case 2: handoffReceiptVerified explicitly undefined
        const case2 = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            bootstrapHandoff: {
                bootstrapDeployer: deployer,
                handoffTargetGovernance: gov,
                handoffStatus: 'VERIFIED',
                handoffTxHash,
                handoffReceiptVerified: undefined
            },
            onChainHandoffEvidence: validEvidence
        });
        assert.equal(case2.valid, false);
        assert.ok(case2.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID'));

        // Case 3: handoffReceiptVerified explicitly false
        const case3 = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            bootstrapHandoff: { ...validHandoff, handoffReceiptVerified: false },
            onChainHandoffEvidence: validEvidence
        });
        assert.equal(case3.valid, false);
        assert.ok(case3.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID'));

        // Case 4: handoffReceiptVerified: true WITHOUT independently verified receipt evidence
        const case4 = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            bootstrapHandoff: validHandoff
        });
        assert.equal(case4.valid, false);
        assert.ok(case4.violations.some((v) => v.code === 'MISSING_ONCHAIN_HANDOFF_EVIDENCE'));

        // Also test untrusted provenance on caller-supplied evidence
        const case4b = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            bootstrapHandoff: validHandoff,
            onChainHandoffEvidence: { ...validEvidence, provenance: 'MANIFEST_DECLARATION_ONLY' as any }
        });
        assert.equal(case4b.valid, false);
        assert.ok(case4b.violations.some((v) => v.code === 'UNTRUSTED_EVIDENCE_PROVENANCE'));

        // Case 5: Missing, zero, malformed, or mismatched handoffTxHash
        for (const badTx of [undefined, null, `0x${'00'.repeat(32)}`, '0x1234']) {
            const badHashEv = await verifyBootstrapHandoffOnChainEvidence(
                {
                    bootstrapHandoff: { ...validHandoff, handoffTxHash: badTx as any },
                    expectedChainId: 11155111,
                    expectedGovernanceMultisig: gov,
                    targetContractAddresses: [treasuryAddr]
                },
                buildTrustedReader()
            );
            assert.equal(badHashEv.verified, false);
            const case5 = validateGovernanceAndDeployerConfig({
                environment: 'TESTNET',
                chainId: 11155111,
                governanceMultisig: gov,
                emergencyGuardian: guardian,
                deployerAddress: deployer,
                bootstrapHandoff: { ...validHandoff, handoffTxHash: badTx as any },
                onChainHandoffEvidence: validEvidence
            });
            assert.equal(case5.valid, false);
        }

        // Case 6: Receipt status 0, missing (undefined), or malformed ('0x1')
        for (const badStatus of [0, undefined, '0x1']) {
            const badStatusEv = await verifyBootstrapHandoffOnChainEvidence(
                {
                    bootstrapHandoff: validHandoff,
                    expectedChainId: 11155111,
                    expectedGovernanceMultisig: gov,
                    targetContractAddresses: [treasuryAddr]
                },
                buildTrustedReader({
                    getTransactionReceipt: async () => ({
                        transactionHash: handoffTxHash,
                        blockNumber: 8888,
                        status: badStatus,
                        chainId: 11155111,
                        to: treasuryAddr,
                        logs: [{ address: treasuryAddr, topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(gov)] }]
                    })
                })
            );
            assert.equal(badStatusEv.verified, false);
            assert.equal(badStatusEv.receiptConfirmed, false);
            const case6 = validateGovernanceAndDeployerConfig({
                environment: 'TESTNET',
                chainId: 11155111,
                governanceMultisig: gov,
                emergencyGuardian: guardian,
                deployerAddress: deployer,
                bootstrapHandoff: validHandoff,
                onChainHandoffEvidence: badStatusEv
            });
            assert.equal(case6.valid, false);
        }

        // Case 7: Wrong receipt chain ID (421614 vs 11155111)
        const wrongReceiptChainEv = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: validHandoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: gov,
                targetContractAddresses: [treasuryAddr]
            },
            buildTrustedReader({
                getTransactionReceipt: async () => ({
                    transactionHash: handoffTxHash,
                    blockNumber: 8888,
                    status: 1,
                    chainId: 421614,
                    to: treasuryAddr,
                    logs: [{ address: treasuryAddr, topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(gov)] }]
                })
            })
        );
        assert.equal(wrongReceiptChainEv.verified, false);
        const case7 = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            bootstrapHandoff: validHandoff,
            onChainHandoffEvidence: wrongReceiptChainEv
        });
        assert.equal(case7.valid, false);
        assert.ok(case7.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_MISMATCH'));

        // Case 8: Receipt hash different from declared handoffTxHash
        const diffHashEv = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: validHandoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: gov,
                targetContractAddresses: [treasuryAddr]
            },
            buildTrustedReader({
                getTransactionReceipt: async () => ({
                    transactionHash: otherTxHash,
                    blockNumber: 8888,
                    status: 1,
                    chainId: 11155111,
                    to: treasuryAddr,
                    logs: [{ address: treasuryAddr, topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(gov)] }]
                })
            })
        );
        assert.equal(diffHashEv.verified, false);
        const case8 = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            bootstrapHandoff: validHandoff,
            onChainHandoffEvidence: diffHashEv
        });
        assert.equal(case8.valid, false);

        // Case 9: Missing governance-transfer event (empty logs or unrelated contract emitter)
        for (const logs of [[], [{ address: attackerAddr, topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(gov)] }]]) {
            const noEventEv = await verifyBootstrapHandoffOnChainEvidence(
                {
                    bootstrapHandoff: validHandoff,
                    expectedChainId: 11155111,
                    expectedGovernanceMultisig: gov,
                    targetContractAddresses: [treasuryAddr]
                },
                buildTrustedReader({
                    getTransactionReceipt: async () => ({
                        transactionHash: handoffTxHash,
                        blockNumber: 8888,
                        status: 1,
                        chainId: 11155111,
                        to: treasuryAddr,
                        logs
                    })
                })
            );
            assert.equal(noEventEv.verified, false);
            assert.equal(noEventEv.governanceTransferEventVerified, false);
            const case9 = validateGovernanceAndDeployerConfig({
                environment: 'TESTNET',
                chainId: 11155111,
                governanceMultisig: gov,
                emergencyGuardian: guardian,
                deployerAddress: deployer,
                bootstrapHandoff: validHandoff,
                onChainHandoffEvidence: noEventEv
            });
            assert.equal(case9.valid, false);
            assert.ok(case9.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_EVENT_NOT_VERIFIED'));
        }

        // Case 10: Incorrect governance recipient in event
        const wrongRecipientEv = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: validHandoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: gov,
                targetContractAddresses: [treasuryAddr]
            },
            buildTrustedReader({
                getTransactionReceipt: async () => ({
                    transactionHash: handoffTxHash,
                    blockNumber: 8888,
                    status: 1,
                    chainId: 11155111,
                    to: treasuryAddr,
                    logs: [{ address: treasuryAddr, topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(attackerAddr)] }]
                })
            })
        );
        assert.equal(wrongRecipientEv.verified, false);
        assert.equal(wrongRecipientEv.governanceTransferEventVerified, false);

        // Case 10b: Mixed recipients across multiple emitters in same receipt must fail closed
        const mixedRecipientEv = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: validHandoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: gov,
                targetContractAddresses: [treasuryAddr, feeControllerAddr]
            },
            buildTrustedReader({
                getTransactionReceipt: async () => ({
                    transactionHash: handoffTxHash,
                    blockNumber: 8888,
                    status: 1,
                    chainId: 11155111,
                    to: treasuryAddr,
                    logs: [
                        { address: treasuryAddr, topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(attackerAddr)] },
                        { address: feeControllerAddr, topics: [GOV_TRANSFERRED_TOPIC, padTopicAddress(deployer), padTopicAddress(gov)] }
                    ]
                })
            })
        );
        assert.equal(mixedRecipientEv.verified, false);
        assert.equal(mixedRecipientEv.governanceTransferEventVerified, false);

        // Case 11: Ownership not transferred (one contract still owned by bootstrap deployer)
        const untransferredEv = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: validHandoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: gov,
                targetContractAddresses: [treasuryAddr, feeControllerAddr]
            },
            buildTrustedReader({
                getGovernanceOwner: async (addr: string) => (addr.toLowerCase() === feeControllerAddr.toLowerCase() ? deployer : gov)
            })
        );
        assert.equal(untransferredEv.verified, false);
        assert.equal(untransferredEv.governanceOwnerVerified, false);

        // Case 12: RPC unavailable (throws / null / missing getTransactionReceipt) or mismatched expectedContractAddresses
        const rpcDownEv = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: validHandoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: gov,
                targetContractAddresses: [treasuryAddr]
            },
            buildTrustedReader({
                getTransactionReceipt: async () => {
                    throw new Error('RPC_TIMEOUT');
                }
            })
        );
        assert.equal(rpcDownEv.verified, false);
        const partialContractCheck = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: gov,
            emergencyGuardian: guardian,
            deployerAddress: deployer,
            expectedContractAddresses: [treasuryAddr, deterministicAddr(0x88)],
            bootstrapHandoff: validHandoff,
            onChainHandoffEvidence: validEvidence
        });
        assert.equal(partialContractCheck.valid, false);
        assert.ok(partialContractCheck.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_CONTRACT_MISMATCH'));
    });

    it('2. L-163Z-2: Companion chain verification fails closed on omitted, undefined, false, malformed, and mismatched chainIdVerified / observedChainId', async () => {
        const bundle = buildVerified12ContractSepoliaBundle();
        const { manifest, companion, onChainEvidence, companionOnChainEvidence } = bundle;

        // Omitted chainIdVerified
        const { chainIdVerified: _omitted, ...noChainFlag } = companionOnChainEvidence;
        const resOmitted = validateBoundOnChainManifestEvidence({
            manifest,
            onChainEvidence,
            companionCircuitBreaker: companion,
            companionOnChainEvidence: noChainFlag
        });
        assert.equal(resOmitted.valid, false);
        assert.ok(resOmitted.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_NOT_VERIFIED'));

        // Explicit undefined chainIdVerified
        const resUndefined = validateBoundOnChainManifestEvidence({
            manifest,
            onChainEvidence,
            companionCircuitBreaker: companion,
            companionOnChainEvidence: { ...companionOnChainEvidence, chainIdVerified: undefined }
        });
        assert.equal(resUndefined.valid, false);
        assert.ok(resUndefined.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_NOT_VERIFIED'));

        // Explicit false chainIdVerified
        const resFalse = validateBoundOnChainManifestEvidence({
            manifest,
            onChainEvidence,
            companionCircuitBreaker: companion,
            companionOnChainEvidence: { ...companionOnChainEvidence, chainIdVerified: false }
        });
        assert.equal(resFalse.valid, false);
        assert.ok(resFalse.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_NOT_VERIFIED'));

        // Malformed / zero / mismatched observedChainId
        for (const badObserved of [undefined, null, 0, '11155111', 421614]) {
            const resBadChain = validateBoundOnChainManifestEvidence({
                manifest,
                onChainEvidence,
                companionCircuitBreaker: companion,
                companionOnChainEvidence: { ...companionOnChainEvidence, observedChainId: badObserved as any }
            });
            assert.equal(resBadChain.valid, false);
        }

        // Core & companion RPC verifiers also enforce the exact same chain-id rule symmetrically
        const compMissingChain = await verifyCompanionContractOnChainEvidence(
            companion,
            { getChainId: async () => 421614, getCode: async () => '0x60806040' } as any,
            keccak256
        );
        assert.equal(compMissingChain.verified, false);
        assert.equal(compMissingChain.chainIdVerified, false);

        const coreMissingChain = await verifyManifestAgainstOnChainEvidence(
            manifest,
            { getChainId: async () => 421614, getCode: async () => '0x60806040' } as any,
            keccak256
        );
        assert.equal(coreMissingChain.verified, false);
        assert.equal(coreMissingChain.chainIdVerified, false);

        // Policy also blocks omitted companion chainIdVerified in Sepolia readiness / runtime policy
        const policyBlocked = enforceCuratedTestnetExecutionPolicy({
            networkId: 'sepolia',
            expectedChainId: 11155111,
            executionMode: 'PREFLIGHT',
            manifest,
            onChainEvidence,
            companionCircuitBreaker: companion,
            companionOnChainEvidence: noChainFlag
        });
        assert.equal(policyBlocked.allowed, false);
        assert.ok(policyBlocked.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_NOT_VERIFIED'));
    });

    it('3. L-163Z-1: MAINNET signer resolution never falls back to TESTNET_PRIVATE_KEY across loaders and scripts', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-163aa-scope-'));
        const origEnv = {
            ELIS_MAINNET_PRIVATE_KEY: process.env.ELIS_MAINNET_PRIVATE_KEY,
            ELIS_TESTNET_PRIVATE_KEY: process.env.ELIS_TESTNET_PRIVATE_KEY,
            TESTNET_PRIVATE_KEY: process.env.TESTNET_PRIVATE_KEY,
            ELIS_PRIVATE_KEY: process.env.ELIS_PRIVATE_KEY,
            ELIS_SIGNER_PRIVATE_KEY: process.env.ELIS_SIGNER_PRIVATE_KEY,
            PRIVATE_KEY: process.env.PRIVATE_KEY
        };
        const randomTestWallet = Wallet.createRandom();
        const randomMainWallet = Wallet.createRandom();

        try {
            delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            delete process.env.ELIS_TESTNET_PRIVATE_KEY;
            delete process.env.TESTNET_PRIVATE_KEY;
            delete process.env.ELIS_PRIVATE_KEY;
            delete process.env.ELIS_SIGNER_PRIVATE_KEY;
            delete process.env.PRIVATE_KEY;

            // 3a. Missing MAINNET credentials returns null cleanly
            assert.equal(resolveScopedSignerKey('MAINNET', tmpDir).rawKey, null);
            assert.equal(resolveSecureSignerKey(tmpDir, { scope: 'MAINNET' }).rawKey, null);

            // 3b. TESTNET-only credentials NEVER resolve in MAINNET scope
            process.env.TESTNET_PRIVATE_KEY = randomTestWallet.privateKey;
            process.env.ELIS_TESTNET_PRIVATE_KEY = randomTestWallet.privateKey;
            assert.equal(resolveScopedSignerKey('MAINNET', tmpDir).rawKey, null);
            assert.equal(resolveSecureSignerKey(tmpDir, { scope: 'MAINNET' }).rawKey, null);

            // prepare-wmatic ignores TESTNET_PRIVATE_KEY cleanly when ELIS_MAINNET_PRIVATE_KEY is missing
            const prepRes = await runTask43BPreparation({
                env: { TESTNET_PRIVATE_KEY: randomTestWallet.privateKey },
                readProviderFactory: async () => ({
                    getNetwork: async () => ({ chainId: 137n }),
                    getBalance: async () => 10n * 10n ** 18n,
                    getTransactionCount: async () => 1,
                    getBlockNumber: async () => 90000000,
                    call: async () => ethers.zeroPadValue('0x00', 32),
                    estimateGas: async () => 100000n,
                    getFeeData: async () => ({ maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n, gasPrice: null })
                })
            });
            assert.equal(prepRes.status, 'BLOCKED_NO_LOCAL_SIGNER');

            // 3c. Malformed MAINNET key fails closed without exposing raw key material
            process.env.ELIS_MAINNET_PRIVATE_KEY = `"${randomMainWallet.privateKey}"`;
            assert.throws(
                () => resolveScopedSignerKey('MAINNET', tmpDir),
                /INVALID_PRIVATE_KEY_FORMAT/
            );
            assert.throws(
                () => resolveSecureSignerKey(tmpDir, { scope: 'MAINNET' }),
                /INVALID_PRIVATE_KEY_FORMAT/
            );

            // 3d. Valid canonical ELIS_MAINNET_PRIVATE_KEY resolves in MAINNET scope cleanly
            process.env.ELIS_MAINNET_PRIVATE_KEY = randomMainWallet.privateKey;
            const resolvedMain = resolveScopedSignerKey('MAINNET', tmpDir);
            assert.equal(resolvedMain.runtimeSource, 'PROCESS_ENV');
            assert.equal(resolvedMain.rawKey, randomMainWallet.privateKey.toLowerCase());
            assert.equal(
                resolveSecureSignerKey(tmpDir, { scope: 'MAINNET' }).rawKey,
                randomMainWallet.privateKey.toLowerCase()
            );

            // 3e. Static audit: confirm none of the MAINNET scripts call resolveSecureSignerKey or TESTNET_PRIVATE_KEY fallback
            const mainnetScripts = [
                'scripts/execute-canary-swap.ts',
                'scripts/canary-preflight.ts',
                'scripts/certify-arbitrum-uniswap-v3.ts',
                'scripts/execute-controlled-preparation.ts',
                'scripts/probe-signer.ts',
                'scripts/wmatic-preparation-preflight.ts',
                'scripts/prepare-wmatic.ts',
                'scripts/probe-polygon-recovery.ts'
            ];
            for (const rel of mainnetScripts) {
                const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
                assert.equal(content.includes('resolveSecureSignerKey'), false, `${rel} must not use unscoped resolveSecureSignerKey`);
                assert.equal(content.includes('TESTNET_PRIVATE_KEY'), false, `${rel} must not reference TESTNET_PRIVATE_KEY`);
            }
        } finally {
            for (const [k, v] of Object.entries(origEnv)) {
                if (v !== undefined) (process.env as any)[k] = v;
                else delete (process.env as any)[k];
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('4. I-163Z-1: Hardens injectedWallet against production runtime, mismatched operator, and missing expectedOperatorAddress', async () => {
        const readProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            call: async () => '0x',
            estimateGas: async () => 150000n
        };
        const arbProvider: any = {
            getNetwork: async () => ({ chainId: 42161n }),
            getBlockNumber: async () => 250000000,
            getCode: async () => '0x60806040'
        };
        const bcastProvider: any = { getNetwork: async () => ({ chainId: 137n }) };

        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';

            // 4a. Matching injectedWallet identity succeeds up to pre-broadcast gate in non-production
            const matchingWallet: any = { address: EXPECTED_OPERATOR_ADDRESS, provider: bcastProvider };
            const matchRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: bcastProvider,
                injectedWallet: matchingWallet,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(matchRes.status, 'READY_FOR_LIVE_BROADCAST');

            // 4b. Mismatched injectedWallet identity fails closed by default
            const mismatchWallet = new Wallet(Wallet.createRandom().privateKey, bcastProvider);
            const mismatchRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: bcastProvider,
                injectedWallet: mismatchWallet,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(mismatchRes.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
            assert.match(mismatchRes.blockReason || '', /BLOCKED_SIGNER_MISMATCH/);

            // 4c. Missing/empty expectedOperatorAddress fails closed cleanly
            const missingOpRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: bcastProvider,
                injectedWallet: matchingWallet,
                expectedOperatorAddressOverride: null,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(missingOpRes.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
            assert.match(missingOpRes.blockReason || '', /MISSING_EXPECTED_OPERATOR_ADDRESS/);

            // 4d. Production runtime rejects ANY injectedWallet (even matching operator or with test flag)
            for (const prodEnv of [
                { NODE_ENV: 'production' },
                { ELIS_RUNTIME_ENV: 'production' }
            ]) {
                const prodRes = await runControlledPolygonCrossChainExecution({
                    executionMode: 'LIVE_ONCHAIN',
                    env: prodEnv,
                    injectedProvider: readProvider,
                    injectedArbitrumProvider: arbProvider,
                    injectedBroadcastProvider: bcastProvider,
                    injectedWallet: matchingWallet,
                    testOnlyAllowNonOperatorInjectedWallet: true,
                    stopAtBroadcastGate: true,
                    suppressLogs: true
                });
                assert.equal(prodRes.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
                assert.match(prodRes.blockReason || '', /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);
            }

            // 4e. Test-only explicit controlled fixture opt-in works only outside production
            const controlledTestRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: bcastProvider,
                injectedWallet: mismatchWallet,
                testOnlyAllowNonOperatorInjectedWallet: true,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(controlledTestRes.status, 'READY_FOR_LIVE_BROADCAST');
        } finally {
            if (origConfirm !== undefined) process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });

    it('5. §6: Preserves Q5 constants, TURNKEY_SIGNING_NOT_AUTHORIZED lock, Sepolia Permit2 exclusion, and 12-contract target', async () => {
        assert.equal(Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI, 50_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI, 170_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI, 220_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_MAX_FRESHNESS_SECONDS, 60);
        assert.equal(Q5_APPROVED_DURABLE_NONCE_DISABLED, true);
        assert.equal(PERMIT2_SUPPORTED_CHAINS.has(11155111), false);
        assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);
        assert.equal(REQUIRED_ELIS_MANIFEST_CONTRACTS.length, 11);

        const tk = new TurnkeyDualChainCoordinator({
            client: {
                config: {
                    organizationId: '11111111-1111-1111-1111-111111111111',
                    walletId: '22222222-2222-2222-2222-222222222222',
                    serviceUserId: '33333333-3333-3333-3333-333333333333',
                    environment: 'DEVELOPMENT'
                }
            } as any,
            environment: 'TESTNET',
            runtimeEnv: { NODE_ENV: 'test', ELIS_RUNTIME_ENV: 'development', TURNKEY_ENVIRONMENT: 'DEVELOPMENT' }
        });
        await assert.rejects(
            () => tk.signTransaction({ chainId: 11155111, to: deterministicAddr(0x01), value: 0n, data: '0x' }),
            /TURNKEY_SIGNING_NOT_AUTHORIZED/
        );
    });
});
