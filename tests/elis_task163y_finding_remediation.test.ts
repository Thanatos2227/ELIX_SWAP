import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { Wallet, getAddress, keccak256, parseEther, parseUnits } from 'ethers';
import {
    ANVIL_DEFAULT_EOA_ADDRESSES,
    COMPANION_SECURITY_CONTRACTS,
    DEPLOY_SCRIPT_TOTAL_CONTRACTS,
    PERMIT2_CANONICAL_ADDRESS,
    REQUIRED_ELIS_MANIFEST_CONTRACTS,
    TurnkeySigningNotAuthorizedError,
    ZERO_ADDRESS,
    CompanionSecurityContractRecord,
    TestnetDeploymentManifest,
    createEmptyTestnetManifest,
    isPermit2Supported,
    validateBoundOnChainManifestEvidence,
    validateGovernanceAndDeployerConfig,
    validateSepoliaDeploymentReadiness,
    validateTestnetDeploymentManifest,
    validateUniqueDeploymentContractAddresses,
    verifyCompanionContractOnChainEvidence,
    verifyManifestAgainstOnChainEvidence
} from '../packages/contracts/src';
import { enforceCuratedTestnetExecutionPolicy } from '../packages/chains/src';
import {
    ControlledKmsEthersSigner,
    KmsSignerProvider,
    Q5_APPROVED_DURABLE_NONCE_DISABLED,
    Q5_APPROVED_MAX_FRESHNESS_SECONDS,
    Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
    Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
    TurnkeyDualChainCoordinator,
    TurnkeyReadOnlyClient
} from '../packages/execution/src';
import {
    EXPECTED_OPERATOR_ADDRESS,
    runControlledPolygonCrossChainExecution
} from '../scripts/execute-controlled-polygon-crosschain';
import { runControlledCanarySwap } from '../scripts/execute-canary-swap';
import {
    OPERATOR_CONFIRM_BRIDGE_TOKEN,
    OPERATOR_CONFIRM_SOURCE_TOKEN,
    runControlledCompositeTestnetExecution
} from '../scripts/execute-controlled-composite-testnet';

const TX_HASH_A = `0x${'ab'.repeat(32)}`;
const TX_HASH_B = `0x${'cd'.repeat(32)}`;
const CODE_HASH_A = keccak256('0x6080604052');
const GOV_ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const GUARDIAN_ADDR = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
const DEPLOYER_ADDR = '0x999999cf1046e68e36E1aA2E0E07105eDDD1f08E';

function deriveAnvilPrivKey(index: number): string {
    const knownKeys = [
        '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
        '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
        '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
        '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
        '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
        '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
        '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e',
        '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356',
        '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97',
        '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6'
    ];
    return knownKeys[index];
}

function buildUniqueContractsAndEvidence(chainId: number, seedByte: number) {
    const baseHex = (offset: number): string => {
        const val = ((seedByte * 17 + offset) & 0xff).toString(16).padStart(2, '0');
        return getAddress(`0x${val.repeat(18)}dead`);
    };
    const isSepolia = chainId === 11155111;
    const networkId = isSepolia ? 'sepolia' : 'arbitrum_sepolia';
    const deps: TestnetDeploymentManifest['requiredDependencies'] = isSepolia
        ? {
            weth: { dependencyName: 'WETH', address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:sepolia', bytecodeVerified: true },
            usdc: { dependencyName: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:sepolia', bytecodeVerified: true },
            acrossV3SpokePool: { dependencyName: 'Across', address: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662', requiredForExecution: true, sourceConfigRef: 'protocols/across.ts', bytecodeVerified: true },
            permit2: { dependencyName: 'Permit2', address: PERMIT2_CANONICAL_ADDRESS, requiredForExecution: true, sourceConfigRef: 'protocols/permit2.ts', bytecodeVerified: true }
        }
        : {
            weth: { dependencyName: 'WETH', address: '0x980B62Da83eFf3D4576C647993b0c1D7faf17c73', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:arbitrum_sepolia', bytecodeVerified: true },
            usdc: { dependencyName: 'USDC', address: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:arbitrum_sepolia', bytecodeVerified: true },
            acrossV3SpokePool: { dependencyName: 'Across', address: '0x7E63A5f1a8F0B4d0934B2F2327DAED3F6bb2ee75', requiredForExecution: true, sourceConfigRef: 'protocols/across.ts', bytecodeVerified: true },
            permit2: { dependencyName: 'Permit2', address: null, requiredForExecution: false, sourceConfigRef: 'protocols/permit2.ts', bytecodeVerified: false }
        };

    const manifest = createEmptyTestnetManifest({ networkId, chainId, requiredDependencies: deps });
    manifest.verificationStatus = 'VERIFIED';
    manifest.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
    manifest.deploymentTimestamp = new Date().toISOString();
    manifest.evidenceReferences = [`https://sepolia.etherscan.io/tx/${TX_HASH_A}`];
    manifest.ownershipGovernance = {
        expectedGovernanceAddress: GOV_ADDR,
        observedGovernanceOwner: GOV_ADDR,
        pendingGovernanceAddress: null,
        emergencyPauseGuardian: GUARDIAN_ADDR,
        ownershipVerified: true,
        ownershipEvidenceRef: `https://sepolia.etherscan.io/tx/${TX_HASH_A}`
    };

    const contractChecks: Record<string, any> = {};
    REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
        const addr = baseHex(idx + 1);
        manifest.contracts[spec.key] = {
            contractName: spec.contractName,
            address: addr,
            deploymentTxHash: TX_HASH_A,
            deploymentBlockNumber: 7000001 + idx,
            runtimeBytecodeHash: CODE_HASH_A,
            verificationStatus: 'VERIFIED',
            evidenceReferences: [`https://sepolia.etherscan.io/tx/${TX_HASH_A}`]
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

    const companionAddress = baseHex(50);
    const companion: CompanionSecurityContractRecord = {
        contractName: 'ElisCircuitBreaker',
        chainId,
        address: companionAddress,
        deploymentTxHash: TX_HASH_B,
        deploymentBlockNumber: 7000099,
        runtimeBytecodeHash: CODE_HASH_A,
        expectedGovernanceAddress: GOV_ADDR,
        expectedEmergencyGuardian: GUARDIAN_ADDR,
        verificationStatus: 'VERIFIED',
        evidenceReferences: [`https://sepolia.etherscan.io/tx/${TX_HASH_B}`]
    };

    const dependencyChecks: Record<string, any> = {};
    for (const [k, d] of Object.entries(deps)) {
        if (d.requiredForExecution) {
            dependencyChecks[k] = { address: d.address, bytecodePresent: true };
        }
    }

    const nowIso = new Date().toISOString();
    const onChainEvidence = {
        provenance: 'ON_CHAIN_RPC_VERIFIED' as const,
        verificationLevel: 'INDEPENDENTLY_VERIFIED' as const,
        verified: true,
        chainIdVerified: true,
        observedChainId: chainId,
        governanceVerified: true,
        checkedAtIso: nowIso,
        contractChecks,
        dependencyChecks,
        failures: [] as string[]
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
        address: companionAddress,
        observedChainId: chainId,
        checkedAtIso: nowIso,
        failures: [] as string[]
    };
    return { manifest, companion, onChainEvidence, companionOnChainEvidence };
}

describe('TASK 163Y — Task 163X Finding Remediation & Evidence Trust Hardening Suite', () => {
    it('1. F-163X-1: Rejects quoted, whitespace, 0X, bare 64-hex, malformed, Anvil, and cross-scope fallback keys in Polygon & Canary runners', async () => {
        const prevMain = process.env.ELIS_MAINNET_PRIVATE_KEY;
        const prevTest = process.env.TESTNET_PRIVATE_KEY;
        const prevElisTest = process.env.ELIS_TESTNET_PRIVATE_KEY;
        const prevElis = process.env.ELIS_PRIVATE_KEY;
        const prevPk = process.env.PRIVATE_KEY;

        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') })
        };
        const mockArbProvider: any = {
            getNetwork: async () => ({ chainId: 42161n }),
            getBlockNumber: async () => 250000000,
            getCode: async () => '0x60806040'
        };

        try {
            const validWallet = Wallet.createRandom();
            const clearAllKeys = () => {
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
                delete process.env.TESTNET_PRIVATE_KEY;
                delete process.env.ELIS_TESTNET_PRIVATE_KEY;
                delete process.env.ELIS_PRIVATE_KEY;
                delete process.env.PRIVATE_KEY;
            };

            const invalidFormats = [
                `"${validWallet.privateKey}"`,
                `'${validWallet.privateKey}'`,
                `  ${validWallet.privateKey}  `,
                `0X${validWallet.privateKey.slice(2)}`,
                validWallet.privateKey.slice(2),
                '0xnot-valid-hex'
            ];

            for (const candidate of invalidFormats) {
                clearAllKeys();
                process.env.ELIS_MAINNET_PRIVATE_KEY = candidate;
                const res = await runControlledPolygonCrossChainExecution({
                    executionMode: 'LIVE_ONCHAIN',
                    injectedProvider: mockProvider,
                    injectedArbitrumProvider: mockArbProvider,
                    suppressLogs: true
                });
                assert.equal(res.status, 'BLOCKED_NO_FUNDED_KEY');
                assert.equal(res.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, false);
                assert.equal(res.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'INVALID_PRIVATE_KEY_FORMAT');
                const serialized = JSON.stringify(res);
                assert.equal(serialized.includes(validWallet.privateKey.slice(2)), false);
            }

            // All 10 Anvil keys (#0-#9) fail closed cleanly on Polygon MAINNET
            for (let i = 0; i < 10; i++) {
                clearAllKeys();
                process.env.ELIS_MAINNET_PRIVATE_KEY = deriveAnvilPrivKey(i);
                const anvilRes = await runControlledPolygonCrossChainExecution({
                    executionMode: 'LIVE_ONCHAIN',
                    injectedProvider: mockProvider,
                    injectedArbitrumProvider: mockArbProvider,
                    suppressLogs: true
                });
                assert.equal(anvilRes.status, 'BLOCKED_NO_FUNDED_KEY');
                assert.equal(anvilRes.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, false);
                assert.equal(anvilRes.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'COMPROMISED_KEY_DETECTED');
                assert.match(anvilRes.safeSignerDiagnostic?.initError || '', /ANVIL_DEPLOYER_PROHIBITED/);
            }

            // Legacy non-MAINNET TESTNET_PRIVATE_KEY must NOT be silently consumed on Polygon MAINNET
            clearAllKeys();
            process.env.TESTNET_PRIVATE_KEY = validWallet.privateKey;
            const testnetCrossScopeRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbProvider,
                suppressLogs: true
            });
            assert.equal(testnetCrossScopeRes.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.equal(testnetCrossScopeRes.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'EMPTY_KEY');

            // Legacy PRIVATE_KEY is strictly ignored on Polygon MAINNET (ELIS_MAINNET_PRIVATE_KEY only)
            clearAllKeys();
            process.env.PRIVATE_KEY = `"${validWallet.privateKey}"`;
            const legacyFallbackRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbProvider,
                suppressLogs: true
            });
            assert.equal(legacyFallbackRes.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.equal(legacyFallbackRes.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, false);
            assert.equal(legacyFallbackRes.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'EMPTY_KEY');

            // execute-canary-swap signerKeyOverride enforces authoritative validator
            clearAllKeys();
            const mkCanaryProvider = () => ({
                getNetwork: async () => ({ chainId: 137n }),
                getBlockNumber: async () => 94173460,
                getBalance: async () => parseEther('10'),
                getTransactionCount: async () => 1,
                getFeeData: async () => ({ maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n, gasPrice: null }),
                call: async () => '0x0000000000000000000000000000000000000000000000000000000000000000',
                estimateGas: async () => 100000n,
                destroy: async () => { }
            });
            for (const badOverride of invalidFormats) {
                await assert.rejects(
                    () => runControlledCanarySwap({
                        env: { ELIS_RPC_POLYGON_BROADCAST: 'https://isolated-polygon-rpc.vendor-node.invalid/v1' },
                        readProvider: mkCanaryProvider() as any,
                        broadcastProviderFactory: () => mkCanaryProvider() as any,
                        signerKeyOverride: badOverride
                    }),
                    /INVALID_PRIVATE_KEY_FORMAT/
                );
            }
            await assert.rejects(
                () => runControlledCanarySwap({
                    env: { ELIS_RPC_POLYGON_BROADCAST: 'https://isolated-polygon-rpc.vendor-node.invalid/v1' },
                    readProvider: mkCanaryProvider() as any,
                    broadcastProviderFactory: () => mkCanaryProvider() as any,
                    signerKeyOverride: deriveAnvilPrivKey(0)
                }),
                /ANVIL_DEPLOYER_PROHIBITED/
            );
            // Canonical non-Anvil foreign key still fails on EXPECTED_OPERATOR_ADDRESS mismatch
            await assert.rejects(
                () => runControlledCanarySwap({
                    env: { ELIS_RPC_POLYGON_BROADCAST: 'https://isolated-polygon-rpc.vendor-node.invalid/v1' },
                    readProvider: mkCanaryProvider() as any,
                    broadcastProviderFactory: () => mkCanaryProvider() as any,
                    signerKeyOverride: validWallet.privateKey
                }),
                new RegExp(`SIGNER_ADDRESS_MISMATCH.*${EXPECTED_OPERATOR_ADDRESS}`, 'i')
            );

            // Confirm zero runtime scripts still call legacy normalizePrivateKey
            const scriptsDir = path.resolve(process.cwd(), 'scripts');
            for (const file of fs.readdirSync(scriptsDir)) {
                if (!file.endsWith('.ts') || file === 'execute-controlled-polygon-crosschain.ts') continue;
                const src = fs.readFileSync(path.join(scriptsDir, file), 'utf8');
                assert.equal(src.includes('normalizePrivateKey('), false, `Script ${file} must not call legacy normalizePrivateKey`);
            }
        } finally {
            if (prevMain === undefined) delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            else process.env.ELIS_MAINNET_PRIVATE_KEY = prevMain;
            if (prevTest === undefined) delete process.env.TESTNET_PRIVATE_KEY;
            else process.env.TESTNET_PRIVATE_KEY = prevTest;
            if (prevElisTest === undefined) delete process.env.ELIS_TESTNET_PRIVATE_KEY;
            else process.env.ELIS_TESTNET_PRIVATE_KEY = prevElisTest;
            if (prevElis === undefined) delete process.env.ELIS_PRIVATE_KEY;
            else process.env.ELIS_PRIVATE_KEY = prevElis;
            if (prevPk === undefined) delete process.env.PRIVATE_KEY;
            else process.env.PRIVATE_KEY = prevPk;
        }
    });

    it('2. F-163X-2: Rejects exact, checksum-case, companion, and contract/dependency duplicate addresses while permitting shared dependencies', () => {
        const { manifest: sepDup, companion: compDup, onChainEvidence, companionOnChainEvidence } = buildUniqueContractsAndEvidence(11155111, 2);
        const origV1Factory = sepDup.contracts.v1Factory.address!;

        // 2a. Exact duplicate across two core slots
        sepDup.contracts.v1Factory.address = sepDup.contracts.treasury.address;
        let res = validateTestnetDeploymentManifest(sepDup);
        assert.equal(res.valid, false);
        assert.ok(res.violations.some((v) => v.code === 'DUPLICATE_CONTRACT_ADDRESS' && v.field === 'contracts.v1Factory.address'));

        // 2b. Checksum-case variation duplicate (lowercase vs EIP-55 mixed-case)
        sepDup.contracts.v1Factory.address = sepDup.contracts.treasury.address!.toLowerCase();
        res = validateTestnetDeploymentManifest(sepDup);
        assert.equal(res.valid, false);
        assert.ok(res.violations.some((v) => v.code === 'DUPLICATE_CONTRACT_ADDRESS'));
        sepDup.contracts.v1Factory.address = origV1Factory;

        // 2c. Duplicate companion ElisCircuitBreaker colliding with core contract
        const origCompAddr = compDup.address;
        compDup.address = sepDup.contracts.crossChainRouter.address;
        const readinessDupComp = validateSepoliaDeploymentReadiness({
            manifest: sepDup,
            companionCircuitBreaker: compDup,
            onChainEvidence,
            companionOnChainEvidence: { ...companionOnChainEvidence, address: compDup.address },
            deployerAddress: DEPLOYER_ADDR,
            governanceMultisig: GOV_ADDR,
            emergencyGuardian: GUARDIAN_ADDR,
            bootstrapHandoff: {
                bootstrapDeployer: DEPLOYER_ADDR,
                handoffTargetGovernance: GOV_ADDR,
                handoffStatus: 'VERIFIED',
                handoffTxHash: TX_HASH_A
            }
        });
        assert.equal(readinessDupComp.ready, false);
        assert.ok(readinessDupComp.violations.some((v) => v.code === 'DUPLICATE_CONTRACT_ADDRESS' && v.field === 'companionCircuitBreaker.address'));
        compDup.address = origCompAddr;

        // 2d. Core contract colliding with dependency address fails closed
        sepDup.contracts.crossChainRouter.address = sepDup.requiredDependencies.weth.address;
        const depCollide = validateTestnetDeploymentManifest(sepDup);
        assert.equal(depCollide.valid, false);
        assert.ok(depCollide.violations.some((v) => v.code === 'DUPLICATE_CONTRACT_ADDRESS'));
        sepDup.contracts.crossChainRouter.address = getAddress('0x2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b');

        // 2e. Zero & malformed addresses fail cleanly
        sepDup.contracts.treasury.address = ZERO_ADDRESS;
        const zeroRes = validateTestnetDeploymentManifest(sepDup);
        assert.equal(zeroRes.valid, false);
        assert.ok(zeroRes.violations.some((v) => v.code === 'INVALID_OR_PLACEHOLDER_ADDRESS'));
        sepDup.contracts.treasury.address = 'not-an-address';
        const badAddrRes = validateTestnetDeploymentManifest(sepDup);
        assert.equal(badAddrRes.valid, false);
        assert.ok(badAddrRes.violations.some((v) => v.code === 'INVALID_OR_PLACEHOLDER_ADDRESS'));

        // 2f. Legitimate shared external dependency addresses across distinct manifests/slots are NOT falsely rejected
        const sharedDepViolations = validateUniqueDeploymentContractAddresses({
            contracts: buildUniqueContractsAndEvidence(421614, 3).manifest.contracts,
            companionCircuitBreakerAddress: buildUniqueContractsAndEvidence(421614, 3).companion.address,
            requiredDependencies: {
                weth: { address: PERMIT2_CANONICAL_ADDRESS },
                permit2Alias: { address: PERMIT2_CANONICAL_ADDRESS }
            }
        });
        assert.deepEqual(sharedDepViolations, []);
    });

    it('3. F-163X-3: Rejects missing, zero, malformed, mismatched, and omitted observedChainId across core and companion evidence', async () => {
        const { manifest, companion, onChainEvidence, companionOnChainEvidence } = buildUniqueContractsAndEvidence(421614, 4);

        // 3a. verifyCompanionContractOnChainEvidence fails closed when getChainId is omitted or wrong
        const compNoChain = await verifyCompanionContractOnChainEvidence(
            companion,
            { getCode: async () => '0x6080604052' },
            keccak256
        );
        assert.equal(compNoChain.verified, false);
        assert.equal(compNoChain.chainIdVerified, false);
        assert.equal(compNoChain.observedChainId, null);

        const compWrongChain = await verifyCompanionContractOnChainEvidence(
            companion,
            { getChainId: async () => 11155111, getCode: async () => '0x6080604052' },
            keccak256
        );
        assert.equal(compWrongChain.verified, false);
        assert.equal(compWrongChain.chainIdVerified, false);
        assert.equal(compWrongChain.observedChainId, 11155111);

        // 3b. verifyManifestAgainstOnChainEvidence returns observedChainId=null and fails closed if getChainId absent
        const manNoChain = await verifyManifestAgainstOnChainEvidence(
            manifest,
            { getCode: async () => '0x6080604052' },
            keccak256
        );
        assert.equal(manNoChain.verified, false);
        assert.equal(manNoChain.observedChainId, null);

        // 3c. validateBoundOnChainManifestEvidence rejects missing/zero/malformed/mismatched observedChainId
        for (const badChainId of [undefined, null, 0, -1, 1.5, Number.NaN]) {
            const badMain = validateBoundOnChainManifestEvidence({
                manifest,
                onChainEvidence: { ...onChainEvidence, observedChainId: badChainId as any },
                expectedChainId: 421614,
                companionCircuitBreaker: companion,
                companionOnChainEvidence
            });
            assert.equal(badMain.valid, false);
            assert.ok(badMain.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_NOT_VERIFIED'));

            const badComp = validateBoundOnChainManifestEvidence({
                manifest,
                onChainEvidence,
                expectedChainId: 421614,
                companionCircuitBreaker: companion,
                companionOnChainEvidence: { ...companionOnChainEvidence, observedChainId: badChainId as any }
            });
            assert.equal(badComp.valid, false);
            assert.ok(badComp.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_NOT_VERIFIED'));
        }

        // Cross-network evidence reuse (Sepolia 11155111 evidence presented for Arbitrum Sepolia 421614)
        const crossReuse = validateBoundOnChainManifestEvidence({
            manifest,
            onChainEvidence: { ...onChainEvidence, observedChainId: 11155111 },
            expectedChainId: 421614,
            companionCircuitBreaker: companion,
            companionOnChainEvidence: { ...companionOnChainEvidence, observedChainId: 11155111 }
        });
        assert.equal(crossReuse.valid, false);
        assert.ok(crossReuse.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_MISMATCH'));

        // Stale evidence rejected cleanly
        const staleEv = validateBoundOnChainManifestEvidence({
            manifest,
            onChainEvidence: { ...onChainEvidence, checkedAtIso: new Date(Date.now() - 48 * 3600 * 1000).toISOString() },
            expectedChainId: 421614,
            companionCircuitBreaker: companion,
            companionOnChainEvidence
        });
        assert.equal(staleEv.valid, false);
        assert.ok(staleEv.violations.some((v) => v.code === 'STALE_OR_INVALID_ONCHAIN_EVIDENCE'));

        // enforceCuratedTestnetExecutionPolicy fails closed when observedChainId missing even without manifest
        const polMissingChain = enforceCuratedTestnetExecutionPolicy({
            networkId: 'arbitrum_sepolia',
            expectedChainId: 421614,
            executionMode: 'PREFLIGHT',
            onChainEvidence: {
                provenance: 'ON_CHAIN_RPC_VERIFIED',
                verificationLevel: 'INDEPENDENTLY_VERIFIED',
                verified: true,
                chainIdVerified: true
            }
        });
        assert.equal(polMissingChain.allowed, false);
        assert.ok(polMissingChain.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_NOT_VERIFIED'));
    });

    it('4. F-163X-4: Enforces handoffTxHash & on-chain ownership on VERIFIED bootstrap handoff and isolates liveExecutionAdapter carve-out from production', async () => {
        // 4a. Bootstrap handoff requires non-zero canonical handoffTxHash and receipt confirmation flag not false
        const missingTxRes = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: GOV_ADDR,
            emergencyGuardian: GUARDIAN_ADDR,
            deployerAddress: DEPLOYER_ADDR,
            bootstrapHandoff: {
                bootstrapDeployer: DEPLOYER_ADDR,
                handoffTargetGovernance: GOV_ADDR,
                handoffStatus: 'VERIFIED'
            }
        });
        assert.equal(missingTxRes.valid, false);
        assert.ok(missingTxRes.violations.some((v) => v.code === 'MISSING_OR_INVALID_HANDOFF_TX_HASH'));

        const zeroTxRes = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: GOV_ADDR,
            emergencyGuardian: GUARDIAN_ADDR,
            deployerAddress: DEPLOYER_ADDR,
            bootstrapHandoff: {
                bootstrapDeployer: DEPLOYER_ADDR,
                handoffTargetGovernance: GOV_ADDR,
                handoffStatus: 'VERIFIED',
                handoffTxHash: `0x${'00'.repeat(32)}`
            }
        });
        assert.equal(zeroTxRes.valid, false);
        assert.ok(zeroTxRes.violations.some((v) => v.code === 'MISSING_OR_INVALID_HANDOFF_TX_HASH'));

        const unconfirmedReceiptRes = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: GOV_ADDR,
            emergencyGuardian: GUARDIAN_ADDR,
            deployerAddress: DEPLOYER_ADDR,
            bootstrapHandoff: {
                bootstrapDeployer: DEPLOYER_ADDR,
                handoffTargetGovernance: GOV_ADDR,
                handoffStatus: 'VERIFIED',
                handoffTxHash: TX_HASH_A,
                handoffReceiptVerified: false
            }
        });
        assert.equal(unconfirmedReceiptRes.valid, false);
        assert.ok(unconfirmedReceiptRes.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID'));

        // 4b. Self-attested VERIFIED handoff cannot bypass missing on-chain governance verification on treasury/feeController/companion
        const { manifest: sepM, companion: sepComp, onChainEvidence: sepEv, companionOnChainEvidence: sepCompEv } = buildUniqueContractsAndEvidence(11155111, 5);
        const forgedOwnershipEv = {
            ...sepEv,
            governanceVerified: false,
            contractChecks: {
                ...sepEv.contractChecks,
                treasury: { ...sepEv.contractChecks.treasury, governanceOwnerMatched: false }
            }
        };
        const readinessNoGovProof = validateSepoliaDeploymentReadiness({
            manifest: sepM,
            companionCircuitBreaker: sepComp,
            onChainEvidence: forgedOwnershipEv,
            companionOnChainEvidence: sepCompEv,
            deployerAddress: DEPLOYER_ADDR,
            governanceMultisig: GOV_ADDR,
            emergencyGuardian: GUARDIAN_ADDR,
            bootstrapHandoff: {
                bootstrapDeployer: DEPLOYER_ADDR,
                handoffTargetGovernance: GOV_ADDR,
                handoffStatus: 'VERIFIED',
                handoffTxHash: TX_HASH_A
            }
        });
        assert.equal(readinessNoGovProof.ready, false);
        assert.ok(readinessNoGovProof.violations.some((v) => v.code === 'ONCHAIN_GOVERNANCE_NOT_VERIFIED'));
        assert.ok(readinessNoGovProof.violations.some((v) => v.code === 'ONCHAIN_GOVERNANCE_OWNER_NOT_VERIFIED'));

        // 4c. Production NODE_ENV / ELIS_RUNTIME_ENV blocks the liveExecutionAdapter test-harness carve-out
        const { manifest: dstM, companion: dstComp, onChainEvidence: dstEv, companionOnChainEvidence: dstCompEv } = buildUniqueContractsAndEvidence(421614, 7);
        const prodEnvBlocked = await runControlledCompositeTestnetExecution({
            executionMode: 'LIVE_TESTNET',
            operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
            operatorConfirmBridge: OPERATOR_CONFIRM_BRIDGE_TOKEN,
            suppressLogs: true,
            env: {
                NODE_ENV: 'production',
                E2E_TESTNET: '1',
                TESTNET_PRIVATE_KEY: '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
                ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/test-a',
                ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.infura.io/v3/test-b',
                ELIS_RPC_SEPOLIA_BROADCAST: 'https://rpc.quicknode.pro/test-c',
                ELIS_RPC_ARBITRUM_SEPOLIA_PRIMARY: 'https://arb-sepolia.g.alchemy.com/v2/test-d',
                ELIS_RPC_ARBITRUM_SEPOLIA_SECONDARY: 'https://arbitrum-sepolia.infura.io/v3/test-e',
                ELIS_RPC_ARBITRUM_SEPOLIA_BROADCAST: 'https://arb.quicknode.pro/test-f'
            },
            approvedOperators: ['alchemy', 'infura', 'quicknode'],
            sourceManifest: sepM,
            destManifest: dstM,
            sourceOnChainEvidence: sepEv,
            destOnChainEvidence: dstEv,
            sourceCompanionCircuitBreaker: sepComp,
            sourceCompanionOnChainEvidence: sepCompEv,
            destCompanionCircuitBreaker: dstComp,
            destCompanionOnChainEvidence: dstCompEv,
            bootstrapHandoff: {
                bootstrapDeployer: new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef').address,
                handoffTargetGovernance: GOV_ADDR,
                handoffStatus: 'VERIFIED',
                handoffTxHash: TX_HASH_A
            },
            liveExecutionAdapter: {
                readTokenBalance: async () => 0n,
                sendSwapTransaction: async () => { throw new Error('Must never execute in production runtime'); }
            }
        });
        assert.equal(prodEnvBlocked.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
        assert.match(prodEnvBlocked.blockReason || '', /UNSUPPORTED_PERMIT2_CHAIN|Isolated broadcast policy blocked/);
    });

    it('5. F-163X-5 & §7: Hardens direct ControlledKmsEthersSigner chain validation while preserving Q5, Turnkey lock, and 12-target gates', async () => {
        const makeKms = (env: 'LOCAL' | 'TESTNET', allowedChainIds: number[], resolvedAddr: string) =>
            new KmsSignerProvider({
                environment: env,
                keyId: `key-${env.toLowerCase()}`,
                providerType: env === 'LOCAL' ? 'LOCAL_DEV_HSM' : 'AWS_KMS',
                policy: {
                    allowedChainIds,
                    maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
                    maxGasLimit: 300000n,
                    maxFeePerGasWei: 50_000_000_000n,
                    maxPriorityFeePerGasWei: 2_000_000_000n,
                    destinationAllowlist: [GOV_ADDR],
                    requireOperatorConfirmation: false,
                    allowUnboundedApprovals: false,
                    requireSingleUseConfirmationToken: false,
                    enforceApprovedQ5ReserveBounds: true
                },
                addressResolver: async () => resolvedAddr,
                signatureDelegate: async () => {
                    throw new Error('READ_ONLY_AUDIT_MUST_NOT_SIGN');
                }
            });

        const safeRandomAddr = Wallet.createRandom().address;

        // 5a. Direct LOCAL KMS signer on Sepolia (11155111) fails closed even without resolveControlledSignerAuthority
        const localKmsOnSepolia = new ControlledKmsEthersSigner({
            kmsSigner: makeKms('LOCAL', [11155111], ANVIL_DEFAULT_EOA_ADDRESSES[0]),
            provider: { getNetwork: async () => ({ chainId: 11155111n }) } as any
        });
        await assert.rejects(() => localKmsOnSepolia.getAddress(), /KMS_ENVIRONMENT_SCOPE_MISMATCH/);

        // 5b. Missing / failing / invalid provider chain ID rejected
        const brokenNetSigner = new ControlledKmsEthersSigner({
            kmsSigner: makeKms('TESTNET', [11155111], safeRandomAddr),
            provider: { getNetwork: async () => ({ chainId: 0n }) } as any
        });
        await assert.rejects(() => brokenNetSigner.getAddress(), /INVALID_PROVIDER_CHAIN_ID/);

        // 5c. Wrong chain vs expectedChainId or allowedChainIds rejected
        const wrongChainSigner = new ControlledKmsEthersSigner({
            kmsSigner: makeKms('TESTNET', [11155111], safeRandomAddr),
            expectedChainId: 11155111,
            scope: 'TESTNET',
            provider: { getNetwork: async () => ({ chainId: 421614n }) } as any
        });
        await assert.rejects(() => wrongChainSigner.getAddress(), /CHAIN_ID_MISMATCH/);

        // 5d. Mid-lifecycle chain mutation detected and rejected cleanly
        let dynamicChain = 11155111n;
        const mutatingChainSigner = new ControlledKmsEthersSigner({
            kmsSigner: makeKms('TESTNET', [11155111, 421614], safeRandomAddr),
            provider: { getNetwork: async () => ({ chainId: dynamicChain }) } as any
        });
        assert.equal(await mutatingChainSigner.getAddress(), safeRandomAddr);
        dynamicChain = 421614n;
        await assert.rejects(() => mutatingChainSigner.getAddress(), /PROVIDER_CHAIN_MUTATION_DETECTED/);
        await assert.rejects(
            () => mutatingChainSigner.connect({ getNetwork: async () => ({ chainId: 421614n }) } as any).getAddress(),
            /CHAIN_ID_MISMATCH/
        );

        // 5e. Explicit LOCAL KMS on chainId 31337 succeeds
        const localValidSigner = new ControlledKmsEthersSigner({
            kmsSigner: makeKms('LOCAL', [31337], ANVIL_DEFAULT_EOA_ADDRESSES[0]),
            expectedChainId: 31337,
            scope: 'LOCAL',
            provider: { getNetwork: async () => ({ chainId: 31337n }) } as any
        });
        assert.equal(await localValidSigner.getAddress(), ANVIL_DEFAULT_EOA_ADDRESSES[0]);

        // 5f. Turnkey TURNKEY_SIGNING_NOT_AUTHORIZED remains locked alongside Q5, Permit2, and 12-contract invariants
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const jwk = privateKey.export({ format: 'jwk' }) as { d: string };
        const privHex = Buffer.from(jwk.d, 'base64url').toString('hex').padStart(64, '0');
        const pubSpkiDer = publicKey.export({ format: 'der', type: 'spki' });
        const uncomp = pubSpkiDer.subarray(pubSpkiDer.length - 65);
        const compressedPrefix = (uncomp[64] & 1) === 0 ? '02' : '03';
        const compPubHex = compressedPrefix + uncomp.subarray(1, 33).toString('hex');
        const client = await TurnkeyReadOnlyClient.create({
            organizationId: 'eee47093-4c98-4678-a25c-8028f5f35b71',
            walletId: '394434c3-0963-5503-9fdb-62ef8121bd12',
            serviceUserId: '6358477c-6f57-4e51-9e87-274e4fec7c0e',
            apiPublicKey: compPubHex,
            apiPrivateKey: privHex
        }, {
            post: async () => ({ status: 200, body: {} })
        } as any);
        const coordinator = new TurnkeyDualChainCoordinator({ client });
        const tkSigner = new ControlledKmsEthersSigner({
            kmsSigner: coordinator,
            provider: { getNetwork: async () => ({ chainId: 11155111n }) } as any
        });
        await assert.rejects(
            () => tkSigner.signTransaction({ to: GOV_ADDR, value: 0n }),
            (err: unknown) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED'
        );

        assert.equal(Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI, 50_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI, 170_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI, 220_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_MAX_FRESHNESS_SECONDS, 60);
        assert.equal(Q5_APPROVED_DURABLE_NONCE_DISABLED, true);
        assert.equal(isPermit2Supported(11155111), false);
        assert.equal(REQUIRED_ELIS_MANIFEST_CONTRACTS.length + COMPANION_SECURITY_CONTRACTS.length, DEPLOY_SCRIPT_TOTAL_CONTRACTS);
        assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);
    });
});
