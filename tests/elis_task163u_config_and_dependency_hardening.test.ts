import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HDNodeWallet, Wallet, ethers } from 'ethers';
import {
    ANVIL_DEFAULT_EOA_ADDRESSES,
    CompanionSecurityContractRecord,
    DEPLOY_SCRIPT_TOTAL_CONTRACTS,
    PERMIT2_CANONICAL_ADDRESS,
    PERMIT2_SUPPORTED_CHAINS,
    REQUIRED_ELIS_MANIFEST_CONTRACTS,
    TestnetDeploymentManifest,
    createEmptyTestnetManifest,
    getPermit2Address,
    isAnvilDevelopmentAddress,
    isPermit2Supported,
    validateCompanionSecurityContractEvidence,
    validateGovernanceAndDeployerConfig,
    validatePermit2ChainDependency,
    validateSepoliaDeploymentReadiness,
    validateTestnetDeploymentManifest,
    verifyBootstrapHandoffOnChainEvidence,
    verifyManifestAgainstOnChainEvidence
} from '../packages/contracts/src';
import {
    CURATED_TESTNET_NETWORK_INVENTORY,
    ELIS_NETWORK_PROFILES,
    ELIS_TESTNET_CHAINS,
    defaultAuthoritativeNetworkRegistry
} from '../packages/chains/src';
import { resolveControlledSignerAuthority } from '../packages/execution/src';
import { ChainScope, resolveScopedSignerKey } from '../scripts/secure-runtime-loader';
import { validateCrossRegistryTestnetConsistency } from '../scripts/validate-networks';

const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const DISTINCT_GOV_ADDR = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
const DISTINCT_GUARDIAN_ADDR = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
const DISTINCT_DEPLOYER_ADDR = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';
const DISTINCT_TREASURY_ADDR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';

function deriveAnvilDevKey(index: number): { address: string; privateKey: string } {
    const hd = HDNodeWallet.fromPhrase(ANVIL_MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`);
    return { address: hd.address, privateKey: hd.privateKey };
}

function buildVerifiedSepoliaManifestWithDeps(
    deps: TestnetDeploymentManifest['requiredDependencies']
): { manifest: TestnetDeploymentManifest; companion: CompanionSecurityContractRecord } {
    const m = createEmptyTestnetManifest({
        networkId: 'sepolia',
        chainId: 11155111,
        compilerVersion: '0.8.24',
        requiredDependencies: deps
    });
    const sampleHash = ethers.keccak256('0x608060405234801561001057600080fd5b50');
    m.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
    m.deploymentTimestamp = '2026-12-10T12:00:00.000Z';
    m.verificationStatus = 'VERIFIED';
    m.evidenceReferences = [`https://sepolia.etherscan.io/tx/0x${'1a'.repeat(32)}`];
    m.ownershipGovernance = {
        expectedGovernanceAddress: DISTINCT_GOV_ADDR,
        observedGovernanceOwner: DISTINCT_GOV_ADDR,
        pendingGovernanceAddress: null,
        emergencyPauseGuardian: DISTINCT_GUARDIAN_ADDR,
        ownershipVerified: true,
        ownershipEvidenceRef: `eth_call:owner()==${DISTINCT_GOV_ADDR}`
    };
    REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
        const suffix = (idx + 1).toString(16).padStart(4, '0');
        m.contracts[spec.key] = {
            contractName: spec.contractName,
            address: `0x999900000000000000000000000000000000${suffix}`,
            deploymentTxHash: `0x${(idx + 10).toString(16).padStart(2, '0').repeat(32)}`,
            deploymentBlockNumber: 7500000 + idx,
            runtimeBytecodeHash: sampleHash,
            verificationStatus: 'VERIFIED',
            evidenceReferences: [`https://sepolia.etherscan.io/tx/0x${(idx + 10).toString(16).padStart(2, '0').repeat(32)}`]
        };
    });

    const companion: CompanionSecurityContractRecord = {
        contractName: 'ElisCircuitBreaker',
        chainId: 11155111,
        address: '0x9999000000000000000000000000000000000099',
        deploymentTxHash: `0x${'2b'.repeat(32)}`,
        deploymentBlockNumber: 7500099,
        runtimeBytecodeHash: sampleHash,
        expectedGovernanceAddress: DISTINCT_GOV_ADDR,
        expectedEmergencyGuardian: DISTINCT_GUARDIAN_ADDR,
        verificationStatus: 'VERIFIED',
        evidenceReferences: [`https://sepolia.etherscan.io/tx/0x${'2b'.repeat(32)}`]
    };

    return { manifest: m, companion };
}

describe('TASK 163U — Sepolia Configuration Integrity & Dependency Gate Hardening', () => {
    it('1. Permit2 Sepolia consistency: keeps 11155111 unsupported in protocols/permit2.ts and fails closed on dependency validation', () => {
        assert.equal(PERMIT2_SUPPORTED_CHAINS.has(11155111), false);
        assert.equal(isPermit2Supported(11155111), false);
        assert.throws(
            () => getPermit2Address(11155111),
            (err: any) => err?.code === 'PERMIT2_UNAVAILABLE'
        );

        const sepoliaCheck = validatePermit2ChainDependency(11155111, PERMIT2_CANONICAL_ADDRESS);
        assert.equal(sepoliaCheck.supported, false);
        assert.equal(sepoliaCheck.verifiedAddress, null);
        assert.match(sepoliaCheck.reason || '', /11155111/);

        const mainnetCheck = validatePermit2ChainDependency(1, PERMIT2_CANONICAL_ADDRESS);
        assert.equal(mainnetCheck.supported, true);
        assert.equal(mainnetCheck.verifiedAddress, PERMIT2_CANONICAL_ADDRESS);

        const wrongAddrCheck = validatePermit2ChainDependency(1, DISTINCT_GOV_ADDR);
        assert.equal(wrongAddrCheck.supported, false);
        assert.equal(wrongAddrCheck.verifiedAddress, null);
    });

    it('2. Checked-in Sepolia manifest and chain registries agree cleanly without fabricating Permit2 verification', () => {
        const sepoliaManifestPath = path.resolve(process.cwd(), 'deployments/testnets/11155111.manifest.json');
        const sepoliaManifest = JSON.parse(fs.readFileSync(sepoliaManifestPath, 'utf8')) as TestnetDeploymentManifest;

        assert.equal(sepoliaManifest.verificationStatus, 'NOT_DEPLOYED');
        assert.ok(sepoliaManifest.requiredDependencies.permit2, '11155111.manifest.json must track permit2 dependency');
        assert.equal(sepoliaManifest.requiredDependencies.permit2.address, null);
        assert.equal(sepoliaManifest.requiredDependencies.permit2.requiredForExecution, false);
        assert.equal(sepoliaManifest.requiredDependencies.permit2.bytecodeVerified, false);

        const schemaValidation = validateTestnetDeploymentManifest(sepoliaManifest);
        assert.equal(schemaValidation.valid, true, JSON.stringify(schemaValidation.violations));

        assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.sepolia.supportedCapabilities.permit2, false);
        assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.sepolia.eligibleForControlledTesting, false);
        assert.ok(
            CURATED_TESTNET_NETWORK_INVENTORY.sepolia.eligibilityBlockers.some((b) =>
                b.includes('NO_SOVEREIGN_CONTRACTS_DEPLOYED')
            )
        );
        assert.equal(ELIS_TESTNET_CHAINS.sepolia.capabilities.supportsPermit2, false);
        assert.equal(ELIS_TESTNET_CHAINS.sepolia.supportedStandards.includes('Permit2'), false);
        assert.equal(ELIS_NETWORK_PROFILES.sepolia.supportedTokenStandards.includes('Permit2'), false);
    });

    it('3. Cross-registry consistency & manifest validator reject unsupported Permit2 claims and unverified required dependencies', async () => {
        const sepoliaManifestPath = path.resolve(process.cwd(), 'deployments/testnets/11155111.manifest.json');
        const sepoliaManifest = JSON.parse(fs.readFileSync(sepoliaManifestPath, 'utf8')) as TestnetDeploymentManifest;

        // Cross-registry fails if curated inventory claims permit2: true while manifest has null/unverified permit2
        const tamperedInventory = {
            ...CURATED_TESTNET_NETWORK_INVENTORY,
            sepolia: {
                ...CURATED_TESTNET_NETWORK_INVENTORY.sepolia,
                supportedCapabilities: {
                    ...CURATED_TESTNET_NETWORK_INVENTORY.sepolia.supportedCapabilities,
                    permit2: true
                }
            }
        };
        const manifestsMap = new Map<number, TestnetDeploymentManifest>([[11155111, sepoliaManifest]]);
        const crossErrors = validateCrossRegistryTestnetConsistency({
            authoritativeNetworks: defaultAuthoritativeNetworkRegistry.getNetworks(),
            legacyTestnetChains: ELIS_TESTNET_CHAINS,
            curatedInventory: tamperedInventory,
            manifestsByChainId: manifestsMap
        });
        assert.ok(crossErrors.some((e) => e.chainId === 11155111 && e.issue.includes('permit2')));

        // Manifest validator rejects non-null Permit2 address on unsupported chain 11155111
        const claimedPermit2Manifest = JSON.parse(JSON.stringify(sepoliaManifest)) as TestnetDeploymentManifest;
        claimedPermit2Manifest.requiredDependencies.permit2.address = PERMIT2_CANONICAL_ADDRESS;
        const claimRes = validateTestnetDeploymentManifest(claimedPermit2Manifest);
        assert.equal(claimRes.valid, false);
        assert.ok(claimRes.violations.some((v) => v.code === 'UNSUPPORTED_PERMIT2_CHAIN'));

        // VERIFIED manifest fails when required dependency has bytecodeVerified: false
        const { manifest: unverifiedDepManifest } = buildVerifiedSepoliaManifestWithDeps({
            weth: {
                dependencyName: 'WETH9 (Sepolia)',
                address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
                requiredForExecution: true,
                sourceConfigRef: 'protocols/weth',
                bytecodeVerified: false
            }
        });
        const unverifiedDepRes = validateTestnetDeploymentManifest(unverifiedDepManifest);
        assert.equal(unverifiedDepRes.valid, false);
        assert.ok(unverifiedDepRes.violations.some((v) => v.code === 'UNVERIFIED_DEPENDENCY_BYTECODE'));

        // On-chain verification passes optional null Permit2 cleanly while failing closed if a required dependency has null address or empty bytecode
        const nullWethManifest = JSON.parse(JSON.stringify(sepoliaManifest)) as TestnetDeploymentManifest;
        nullWethManifest.requiredDependencies.weth.address = null;
        const onChainRes = await verifyManifestAgainstOnChainEvidence(
            nullWethManifest,
            {
                getChainId: async () => 11155111,
                getCode: async () => '0x6080604052',
                getGovernanceOwner: async () => DISTINCT_GOV_ADDR
            },
            ethers.keccak256
        );
        assert.equal(onChainRes.verified, false);
        assert.ok(onChainRes.failures.some((f) => f.includes('dependency:weth')));
    });

    it('4. Governance identity hardening: rejects duplicate governance/guardian, missing/zero/malformed, Anvil addresses, and unverified bootstrap handoff', async () => {
        // Duplicate GOVERNANCE_MULTISIG === EMERGENCY_GUARDIAN fails closed
        const dup = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: '0x739B5579C5d617534803d5129F9563B30E42e3a8',
            emergencyGuardian: '0x739b5579c5d617534803d5129f9563b30e42e3a8',
            deployerAddress: DISTINCT_DEPLOYER_ADDR,
            requireBootstrapHandoffVerification: false
        });
        assert.equal(dup.valid, false);
        assert.ok(dup.violations.some((v) => v.code === 'DUPLICATE_GOVERNANCE_AND_GUARDIAN'));

        // Zero or malformed governance/guardian rejected
        const zeroAddress = ethers.ZeroAddress;
        const malformed = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: zeroAddress,
            emergencyGuardian: '0x1234',
            deployerAddress: 'not-an-address'
        });
        assert.equal(malformed.valid, false);
        assert.ok(malformed.violations.some((v) => v.code === 'INVALID_GOVERNANCE_ADDRESS'));
        assert.ok(malformed.violations.some((v) => v.code === 'INVALID_GUARDIAN_ADDRESS'));
        assert.ok(malformed.violations.some((v) => v.code === 'INVALID_DEPLOYER_ADDRESS'));

        // Anvil default EOA (#1) in guardian/governance rejected outside LOCAL (31337)
        const anvilGuard = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: ANVIL_DEFAULT_EOA_ADDRESSES[2],
            emergencyGuardian: ANVIL_DEFAULT_EOA_ADDRESSES[1],
            deployerAddress: ANVIL_DEFAULT_EOA_ADDRESSES[0],
            requireBootstrapHandoffVerification: false
        });
        assert.equal(anvilGuard.valid, false);
        assert.ok(anvilGuard.violations.some((v) => v.code === 'ANVIL_GOVERNANCE_PROHIBITED'));
        assert.ok(anvilGuard.violations.some((v) => v.code === 'ANVIL_GUARDIAN_PROHIBITED'));
        assert.ok(anvilGuard.violations.some((v) => v.code === 'ANVIL_DEPLOYER_PROHIBITED'));

        // Distinct deployer !== governance without verified bootstrap handoff fails closed
        const unverifiedHandoff = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: DISTINCT_GOV_ADDR,
            emergencyGuardian: DISTINCT_GUARDIAN_ADDR,
            deployerAddress: DISTINCT_DEPLOYER_ADDR
        });
        assert.equal(unverifiedHandoff.valid, false);
        assert.ok(unverifiedHandoff.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_UNVERIFIED'));

        // Valid distinct governance, guardian, deployer, and VERIFIED bootstrap handoff passes
        const validHandoffTx = `0x${'ab'.repeat(32)}`;
        const validHandoffRec = {
            bootstrapDeployer: DISTINCT_DEPLOYER_ADDR,
            handoffTargetGovernance: DISTINCT_GOV_ADDR,
            handoffStatus: 'VERIFIED' as const,
            handoffTxHash: validHandoffTx,
            handoffReceiptVerified: true
        };
        const govTransferredTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));
        const validHandoffEvidence = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff: validHandoffRec,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: DISTINCT_GOV_ADDR,
                targetContractAddresses: [DISTINCT_TREASURY_ADDR]
            },
            {
                getChainId: async () => 11155111,
                getCode: async () => '0x6080',
                getTransactionReceipt: async () => ({
                    transactionHash: validHandoffTx,
                    blockNumber: 12345,
                    status: 1,
                    chainId: 11155111,
                    to: DISTINCT_TREASURY_ADDR,
                    logs: [
                        {
                            address: DISTINCT_TREASURY_ADDR,
                            topics: [
                                govTransferredTopic,
                                ethers.zeroPadValue(DISTINCT_DEPLOYER_ADDR, 32),
                                ethers.zeroPadValue(DISTINCT_GOV_ADDR, 32)
                            ]
                        }
                    ]
                }),
                getTransaction: async () => ({
                    hash: validHandoffTx,
                    to: DISTINCT_TREASURY_ADDR,
                    data: '0x238efcbc',
                    chainId: 11155111,
                    blockNumber: 12345
                }),
                getGovernanceOwner: async () => DISTINCT_GOV_ADDR
            }
        );
        const validConfig = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: DISTINCT_GOV_ADDR,
            emergencyGuardian: DISTINCT_GUARDIAN_ADDR,
            deployerAddress: DISTINCT_DEPLOYER_ADDR,
            expectedContractAddresses: [DISTINCT_TREASURY_ADDR],
            bootstrapHandoff: validHandoffRec,
            onChainHandoffEvidence: validHandoffEvidence
        });
        assert.equal(validConfig.valid, true, JSON.stringify(validConfig.violations));

        // Manifest & companion ElisCircuitBreaker validators reject duplicate governance/guardian too
        const { manifest, companion } = buildVerifiedSepoliaManifestWithDeps({
            weth: {
                dependencyName: 'WETH9 (Sepolia)',
                address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
                requiredForExecution: true,
                sourceConfigRef: 'protocols/weth',
                bytecodeVerified: true
            }
        });
        manifest.ownershipGovernance.emergencyPauseGuardian = DISTINCT_GOV_ADDR;
        const manifestDupRes = validateTestnetDeploymentManifest(manifest);
        assert.equal(manifestDupRes.valid, false);
        assert.ok(manifestDupRes.violations.some((v) => v.code === 'DUPLICATE_GOVERNANCE_AND_GUARDIAN'));

        companion.expectedEmergencyGuardian = DISTINCT_GOV_ADDR;
        const companionDupRes = validateCompanionSecurityContractEvidence(companion);
        assert.equal(companionDupRes.valid, false);
        assert.ok(companionDupRes.violations.some((v) => v.code === 'DUPLICATE_GOVERNANCE_AND_GUARDIAN'));
    });

    it('5. Anvil deployer & private-key isolation: rejects Anvil dev accounts/keys for TESTNET & MAINNET while allowing LOCAL', () => {
        const anvil0 = deriveAnvilDevKey(0);
        const anvil1 = deriveAnvilDevKey(1);
        assert.equal(isAnvilDevelopmentAddress(anvil0.address), true);
        assert.equal(isAnvilDevelopmentAddress(anvil1.address), true);
        assert.equal(isAnvilDevelopmentAddress(DISTINCT_GOV_ADDR), false);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-task163u-anvil-'));
        const prevTestnetKey = process.env.ELIS_TESTNET_PRIVATE_KEY;
        const prevTestnetKeyLegacy = process.env.TESTNET_PRIVATE_KEY;
        const prevMainnetKey = process.env.ELIS_MAINNET_PRIVATE_KEY;

        try {
            fs.writeFileSync(path.join(tmpDir, '.gitignore'), '.env.*\n.env.local\n', 'utf8');
            fs.writeFileSync(
                path.join(tmpDir, '.env.local'),
                `TESTNET_PRIVATE_KEY=${anvil0.privateKey}\nANVIL_PRIVATE_KEY=${anvil0.privateKey}\n`,
                'utf8'
            );
            delete process.env.ELIS_TESTNET_PRIVATE_KEY;
            delete process.env.TESTNET_PRIVATE_KEY;
            delete process.env.ELIS_MAINNET_PRIVATE_KEY;

            assert.throws(
                () => resolveScopedSignerKey(ChainScope.TESTNET, tmpDir),
                /ANVIL_DEPLOYER_PROHIBITED/
            );

            // LOCAL scope intentionally permits Anvil key
            const localRes = resolveScopedSignerKey(ChainScope.LOCAL, tmpDir);
            assert.equal(localRes.rawKey, anvil0.privateKey);
            assert.equal(localRes.runtimeSource, 'LOCAL_GITIGNORED_ENV');

            // Process env TESTNET / MAINNET Anvil keys fail closed
            process.env.ELIS_MAINNET_PRIVATE_KEY = anvil1.privateKey;
            assert.throws(
                () => resolveScopedSignerKey(ChainScope.MAINNET, tmpDir),
                /ANVIL_DEPLOYER_PROHIBITED/
            );

            // KMS execution integration refuses Anvil rawScopedKey fallback
            assert.throws(
                () =>
                    resolveControlledSignerAuthority({
                        env: {},
                        signerMode: 'SCOPED_KEY',
                        rawScopedKey: anvil0.privateKey,
                        scopedRuntimeSource: 'PROCESS_ENV'
                    }),
                /ANVIL_DEPLOYER_PROHIBITED/
            );

            // Non-Anvil random key succeeds in SCOPED_KEY authority & TESTNET loader
            const safeRandomKey = Wallet.createRandom().privateKey;
            process.env.ELIS_TESTNET_PRIVATE_KEY = safeRandomKey;
            const safeScoped = resolveScopedSignerKey(ChainScope.TESTNET, tmpDir);
            assert.equal(safeScoped.rawKey, safeRandomKey);

            const safeAuthority = resolveControlledSignerAuthority({
                env: {},
                signerMode: 'SCOPED_KEY',
                rawScopedKey: safeRandomKey,
                scopedRuntimeSource: 'PROCESS_ENV'
            });
            assert.equal(safeAuthority.mode, 'SCOPED_KEY');
        } finally {
            if (prevTestnetKey === undefined) delete process.env.ELIS_TESTNET_PRIVATE_KEY;
            else process.env.ELIS_TESTNET_PRIVATE_KEY = prevTestnetKey;
            if (prevTestnetKeyLegacy === undefined) delete process.env.TESTNET_PRIVATE_KEY;
            else process.env.TESTNET_PRIVATE_KEY = prevTestnetKeyLegacy;
            if (prevMainnetKey === undefined) delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            else process.env.ELIS_MAINNET_PRIVATE_KEY = prevMainnetKey;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('6. Sepolia readiness gate validates all 12 contract targets and fails closed on unresolved external blockers', async () => {
        const sepoliaManifestPath = path.resolve(process.cwd(), 'deployments/testnets/11155111.manifest.json');
        const sepoliaManifest = JSON.parse(fs.readFileSync(sepoliaManifestPath, 'utf8')) as TestnetDeploymentManifest;

        // Reproduce exact Task 163T configuration defect shape cleanly in-memory without touching contracts/evm/.env
        const anvil0Address = deriveAnvilDevKey(0).address;
        const sharedGovGuardian = '0x739B5579C5d617534803d5129F9563B30E42e3a8';
        const currentStateReadiness = validateSepoliaDeploymentReadiness({
            manifest: sepoliaManifest,
            deployerAddress: anvil0Address,
            governanceMultisig: sharedGovGuardian,
            emergencyGuardian: sharedGovGuardian
        });
        assert.equal(currentStateReadiness.ready, false);
        assert.equal(currentStateReadiness.totalRequiredContractTargets, DEPLOY_SCRIPT_TOTAL_CONTRACTS);
        assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);
        assert.equal(currentStateReadiness.verifiedContractTargets, 0);
        const codes = new Set(currentStateReadiness.violations.map((v) => v.code));
        assert.ok(codes.has('MANIFEST_NOT_VERIFIED'));
        assert.ok(codes.has('MISSING_COMPANION_CIRCUIT_BREAKER'));
        assert.ok(codes.has('UNVERIFIED_DEPENDENCY_BYTECODE'));
        assert.ok(codes.has('DUPLICATE_GOVERNANCE_AND_GUARDIAN'));
        assert.ok(codes.has('ANVIL_DEPLOYER_PROHIBITED'));

        // Missing genuinely required WETH address fails closed with MISSING_REQUIRED_DEPENDENCY_ADDRESS
        const nullWethReadiness = JSON.parse(JSON.stringify(sepoliaManifest)) as TestnetDeploymentManifest;
        nullWethReadiness.requiredDependencies.weth.address = null;
        const missingWethRes = validateSepoliaDeploymentReadiness({ manifest: nullWethReadiness });
        assert.ok(missingWethRes.violations.some((v) => v.code === 'MISSING_REQUIRED_DEPENDENCY_ADDRESS' && v.field === 'requiredDependencies.weth.address'));

        // Even with 12/12 verified synthetic contracts and distinct governance/guardian/deployer,
        // Sepolia readiness still fails closed on Permit2 until Sepolia Permit2 bytecode is verified.
        const { manifest: populated, companion } = buildVerifiedSepoliaManifestWithDeps({
            weth: {
                dependencyName: 'WETH (Sepolia)',
                address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
                requiredForExecution: true,
                sourceConfigRef: 'chains.data.ts:sepolia',
                bytecodeVerified: true
            },
            usdc: {
                dependencyName: 'USDC (Sepolia)',
                address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                requiredForExecution: true,
                sourceConfigRef: 'chains.data.ts:sepolia',
                bytecodeVerified: true
            },
            acrossV3SpokePool: {
                dependencyName: 'Across V3 SpokePool (Sepolia)',
                address: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662',
                requiredForExecution: true,
                sourceConfigRef: 'protocols/across.ts',
                bytecodeVerified: true
            },
            permit2: {
                dependencyName: 'Permit2 (Sepolia)',
                address: PERMIT2_CANONICAL_ADDRESS,
                requiredForExecution: true,
                sourceConfigRef: 'protocols/permit2.ts',
                bytecodeVerified: true
            }
        });
        const nowIso = new Date().toISOString();
        const contractChecks: Record<string, any> = {};
        for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
            contractChecks[spec.key] = {
                address: populated.contracts[spec.key].address,
                bytecodePresent: true,
                runtimeHashMatched: true,
                receiptConfirmed: true,
                contractAddressMatched: true,
                governanceOwnerMatched: new Set(['treasury', 'feeController', 'v1Factory', 'v2Factory', 'v3Factory', 'unifiedRouter', 'crossChainRouter']).has(spec.key) ? true : null
            };
        }
        const dependencyChecks: Record<string, any> = {};
        for (const [k, d] of Object.entries(populated.requiredDependencies)) {
            dependencyChecks[k] = { address: d.address, bytecodePresent: true };
        }
        const govTransferredTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));
        const nearReady = validateSepoliaDeploymentReadiness({
            manifest: populated,
            companionCircuitBreaker: companion,
            onChainEvidence: {
                provenance: 'ON_CHAIN_RPC_VERIFIED',
                verificationLevel: 'INDEPENDENTLY_VERIFIED',
                verified: true,
                chainIdVerified: true,
                observedChainId: 11155111,
                governanceVerified: true,
                checkedAtIso: nowIso,
                contractChecks,
                dependencyChecks,
                failures: []
            },
            companionOnChainEvidence: {
                provenance: 'ON_CHAIN_RPC_VERIFIED',
                verified: true,
                chainIdVerified: true,
                bytecodePresent: true,
                runtimeHashMatched: true,
                receiptConfirmed: true,
                contractAddressMatched: true,
                governanceOwnerMatched: true,
                emergencyGuardianMatched: true,
                address: companion.address,
                observedChainId: 11155111,
                checkedAtIso: nowIso,
                failures: []
            },
            deployerAddress: DISTINCT_DEPLOYER_ADDR,
            governanceMultisig: DISTINCT_GOV_ADDR,
            emergencyGuardian: DISTINCT_GUARDIAN_ADDR,
            bootstrapHandoff: {
                bootstrapDeployer: DISTINCT_DEPLOYER_ADDR,
                handoffTargetGovernance: DISTINCT_GOV_ADDR,
                handoffStatus: 'VERIFIED',
                handoffTxHash: null,
                handoffReceiptVerified: true,
                handoffTransactions: [
                    {
                        targetKey: 'treasury',
                        targetContractAddress: populated.contracts.treasury.address!,
                        handoffTxHash: `0x${'cc'.repeat(32)}`,
                        handoffTargetGovernance: DISTINCT_GOV_ADDR,
                        handoffBlockNumber: 12346,
                        chainId: 11155111
                    },
                    {
                        targetKey: 'feeController',
                        targetContractAddress: populated.contracts.feeController.address!,
                        handoffTxHash: `0x${'cd'.repeat(32)}`,
                        handoffTargetGovernance: DISTINCT_GOV_ADDR,
                        handoffBlockNumber: 12347,
                        chainId: 11155111
                    }
                ]
            },
            onChainHandoffEvidence: await verifyBootstrapHandoffOnChainEvidence(
                {
                    bootstrapHandoff: {
                        bootstrapDeployer: DISTINCT_DEPLOYER_ADDR,
                        handoffTargetGovernance: DISTINCT_GOV_ADDR,
                        handoffStatus: 'VERIFIED',
                        handoffTxHash: null,
                        handoffReceiptVerified: true,
                        handoffTransactions: [
                            {
                                targetKey: 'treasury',
                                targetContractAddress: populated.contracts.treasury.address!,
                                handoffTxHash: `0x${'cc'.repeat(32)}`,
                                handoffTargetGovernance: DISTINCT_GOV_ADDR,
                                handoffBlockNumber: 12346,
                                chainId: 11155111
                            },
                            {
                                targetKey: 'feeController',
                                targetContractAddress: populated.contracts.feeController.address!,
                                handoffTxHash: `0x${'cd'.repeat(32)}`,
                                handoffTargetGovernance: DISTINCT_GOV_ADDR,
                                handoffBlockNumber: 12347,
                                chainId: 11155111
                            }
                        ]
                    },
                    expectedChainId: 11155111,
                    expectedGovernanceMultisig: DISTINCT_GOV_ADDR,
                    targetContractAddresses: [
                        populated.contracts.treasury.address!,
                        populated.contracts.feeController.address!
                    ]
                },
                {
                    getChainId: async () => 11155111,
                    getCode: async () => '0x6080',
                    getTransactionReceipt: async (hash: string) => {
                        const isFee = hash.toLowerCase() === `0x${'cd'.repeat(32)}`;
                        const target = isFee ? populated.contracts.feeController.address! : populated.contracts.treasury.address!;
                        return {
                            transactionHash: hash,
                            blockNumber: isFee ? 12347 : 12346,
                            status: 1,
                            chainId: 11155111,
                            to: target,
                            logs: [
                                {
                                    address: target,
                                    topics: [
                                        govTransferredTopic,
                                        ethers.zeroPadValue(DISTINCT_DEPLOYER_ADDR, 32),
                                        ethers.zeroPadValue(DISTINCT_GOV_ADDR, 32)
                                    ]
                                }
                            ]
                        };
                    },
                    getTransaction: async (hash: string) => {
                        const isFee = hash.toLowerCase() === `0x${'cd'.repeat(32)}`;
                        return {
                            hash,
                            to: isFee ? populated.contracts.feeController.address! : populated.contracts.treasury.address!,
                            data: '0x238efcbc',
                            chainId: 11155111,
                            blockNumber: isFee ? 12347 : 12346
                        };
                    },
                    getGovernanceOwner: async () => DISTINCT_GOV_ADDR
                }
            )
        });
        assert.equal(nearReady.verifiedContractTargets, 12);
        assert.equal(nearReady.ready, false);
        assert.ok(
            nearReady.violations.every((v) => v.code === 'UNSUPPORTED_PERMIT2_CHAIN'),
            JSON.stringify(nearReady.violations)
        );
    });
});
