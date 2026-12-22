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
    REQUIRED_ELIS_MANIFEST_CONTRACTS,
    TestnetDeploymentManifest,
    createEmptyTestnetManifest,
    isPermit2Supported,
    validateBoundOnChainManifestEvidence,
    validateSepoliaDeploymentReadiness,
    verifyBootstrapHandoffOnChainEvidence,
    verifyCompanionContractOnChainEvidence,
    verifyManifestAgainstOnChainEvidence
} from '../packages/contracts/src';
import {
    CURATED_TESTNET_NETWORK_INVENTORY,
    ELIS_NETWORK_PROFILES,
    ELIS_TESTNET_CHAINS,
    defaultAuthoritativeNetworkRegistry,
    enforceCuratedTestnetExecutionPolicy
} from '../packages/chains/src';
import {
    ControlledKmsEthersSigner,
    KmsSignerProvider,
    PreBroadcastReadinessAuditor,
    Q5_APPROVED_DURABLE_NONCE_DISABLED,
    Q5_APPROVED_MAX_FRESHNESS_SECONDS,
    Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
    Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
    resolveControlledSignerAuthority,
    validateAndNormalizeScopedPrivateKey,
    validateKmsSignerAddress,
    validateKmsSignerIdentity
} from '../packages/execution/src';
import { ChainScope, resolveScopedSignerKey, resolveSecureSignerKey } from '../scripts/secure-runtime-loader';
import { runTask43BPreparation } from '../scripts/prepare-wmatic';
import { runTestnetDiagnostic } from '../scripts/diagnose-testnet';
import { validateCrossRegistryTestnetConsistency } from '../scripts/validate-networks';

const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
const DISTINCT_GOV_ADDR = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
const DISTINCT_GUARDIAN_ADDR = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
const DISTINCT_DEPLOYER_ADDR = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';

function deriveAnvilDevWallet(index: number): { address: string; privateKey: string } {
    const w = HDNodeWallet.fromPhrase(ANVIL_MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`);
    return { address: w.address, privateKey: w.privateKey };
}

function buildVerified12ContractSepoliaBundle(includePermit2InSupportedListMock?: boolean) {
    const sampleBytecode = '0x608060405234801561001057600080fd5b50';
    const sampleHash = ethers.keccak256(sampleBytecode);
    const deps: TestnetDeploymentManifest['requiredDependencies'] = {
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
        }
    };
    if (includePermit2InSupportedListMock !== false) {
        deps.permit2 = {
            dependencyName: 'Permit2 (Sepolia)',
            address: PERMIT2_CANONICAL_ADDRESS,
            requiredForExecution: true,
            sourceConfigRef: 'protocols/permit2.ts',
            bytecodeVerified: true
        };
    }
    const manifest = createEmptyTestnetManifest({
        networkId: 'sepolia',
        chainId: 11155111,
        compilerVersion: '0.8.24',
        requiredDependencies: deps
    });
    manifest.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
    manifest.deploymentTimestamp = '2026-12-10T12:00:00.000Z';
    manifest.verificationStatus = 'VERIFIED';
    manifest.evidenceReferences = [`https://sepolia.etherscan.io/tx/0x${'1a'.repeat(32)}`];
    manifest.ownershipGovernance = {
        expectedGovernanceAddress: DISTINCT_GOV_ADDR,
        observedGovernanceOwner: DISTINCT_GOV_ADDR,
        pendingGovernanceAddress: null,
        emergencyPauseGuardian: DISTINCT_GUARDIAN_ADDR,
        ownershipVerified: true,
        ownershipEvidenceRef: `eth_call:owner()==${DISTINCT_GOV_ADDR}`
    };

    const nowIso = new Date().toISOString();
    const contractChecks: Record<string, any> = {};
    REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
        const suffix = (idx + 1).toString(16).padStart(4, '0');
        const addr = `0x999900000000000000000000000000000000${suffix}`;
        const txHash = `0x${(idx + 10).toString(16).padStart(2, '0').repeat(32)}`;
        manifest.contracts[spec.key] = {
            contractName: spec.contractName,
            address: addr,
            deploymentTxHash: txHash,
            deploymentBlockNumber: 7500000 + idx,
            runtimeBytecodeHash: sampleHash,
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

    const dependencyChecks: Record<string, any> = {};
    for (const [k, d] of Object.entries(deps)) {
        dependencyChecks[k] = { address: d.address, bytecodePresent: true };
    }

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

    return {
        manifest,
        companion,
        onChainEvidence: {
            provenance: 'ON_CHAIN_RPC_VERIFIED' as const,
            verificationLevel: 'INDEPENDENTLY_VERIFIED' as const,
            verified: true,
            chainIdVerified: true,
            observedChainId: 11155111,
            governanceVerified: true,
            checkedAtIso: nowIso,
            contractChecks,
            dependencyChecks,
            failures: [] as string[]
        },
        companionOnChainEvidence: {
            provenance: 'ON_CHAIN_RPC_VERIFIED' as const,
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
            failures: [] as string[]
        },
        sampleBytecode,
        sampleHash
    };
}

describe('TASK 163W — Signer Boundary, Trusted Evidence & Permit2 Remediation Suite', () => {
    it('1. F-163V-1: Rejects 0x, 0X, quoted, whitespace-padded, malformed, and all Anvil #0-#9 keys across loaders & authority (while allowing LOCAL)', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-163w-keys-'));
        fs.writeFileSync(path.join(tmpDir, '.gitignore'), '.env.*\n.env.local\n', 'utf8');

        const envKeys = [
            'ELIS_MAINNET_PRIVATE_KEY',
            'ELIS_TESTNET_PRIVATE_KEY',
            'TESTNET_PRIVATE_KEY',
            'ELIS_PRIVATE_KEY',
            'ELIS_SIGNER_PRIVATE_KEY',
            'PRIVATE_KEY'
        ] as const;
        const saved: Record<string, string | undefined> = {};
        for (const k of envKeys) {
            saved[k] = process.env[k];
            delete process.env[k];
        }

        try {
            // All 10 standard Anvil accounts #0..#9 rejected in TESTNET, MAINNET, resolveSecureSignerKey, and SCOPED_KEY authority
            for (let i = 0; i < 10; i++) {
                const anvil = deriveAnvilDevWallet(i);
                assert.equal(anvil.address.toLowerCase(), ANVIL_DEFAULT_EOA_ADDRESSES[i].toLowerCase());

                assert.throws(
                    () => validateAndNormalizeScopedPrivateKey(anvil.privateKey, { scope: 'TESTNET' }),
                    (err: any) => /ANVIL_DEPLOYER_PROHIBITED/.test(err.message) && !err.message.includes(anvil.privateKey.slice(4))
                );
                assert.throws(
                    () => validateAndNormalizeScopedPrivateKey(anvil.privateKey, { scope: 'MAINNET' }),
                    (err: any) => /ANVIL_DEPLOYER_PROHIBITED/.test(err.message) && !err.message.includes(anvil.privateKey.slice(4))
                );

                process.env.ELIS_TESTNET_PRIVATE_KEY = anvil.privateKey;
                assert.throws(() => resolveScopedSignerKey(ChainScope.TESTNET, tmpDir), /ANVIL_DEPLOYER_PROHIBITED/);
                assert.throws(() => resolveSecureSignerKey(tmpDir), /ANVIL_DEPLOYER_PROHIBITED/);
                delete process.env.ELIS_TESTNET_PRIVATE_KEY;

                assert.throws(
                    () => resolveControlledSignerAuthority({ env: {}, signerMode: 'SCOPED_KEY', rawScopedKey: anvil.privateKey, scope: 'TESTNET' }),
                    /ANVIL_DEPLOYER_PROHIBITED/
                );

                // Explicitly permitted in LOCAL scope
                const localRes = validateAndNormalizeScopedPrivateKey(anvil.privateKey, { scope: 'LOCAL' });
                assert.equal(localRes.derivedAddress.toLowerCase(), anvil.address.toLowerCase());
            }

            // Adversarial ambiguous encodings on Anvil #0: uppercase 0X, double-quoted, single-quoted, whitespace-padded
            const anvil0 = deriveAnvilDevWallet(0);
            const upper0X = anvil0.privateKey.replace(/^0x/, '0X');
            const doubleQuoted = `"${anvil0.privateKey}"`;
            const singleQuoted = `'${anvil0.privateKey}'`;
            const wsPadded = `  ${anvil0.privateKey}  `;
            const bareHex = anvil0.privateKey.slice(2);

            for (const encoding of [upper0X, doubleQuoted, singleQuoted, wsPadded, bareHex]) {
                assert.throws(
                    () => validateAndNormalizeScopedPrivateKey(encoding, { scope: 'TESTNET' }),
                    /ANVIL_DEPLOYER_PROHIBITED|INVALID_PRIVATE_KEY_FORMAT/
                );
                process.env.TESTNET_PRIVATE_KEY = encoding;
                assert.throws(() => resolveScopedSignerKey(ChainScope.TESTNET, tmpDir), /ANVIL_DEPLOYER_PROHIBITED|INVALID_PRIVATE_KEY_FORMAT/);
                assert.throws(() => resolveSecureSignerKey(tmpDir), /ANVIL_DEPLOYER_PROHIBITED|INVALID_PRIVATE_KEY_FORMAT/);
                assert.throws(
                    () => resolveControlledSignerAuthority({ env: {}, signerMode: 'SCOPED_KEY', rawScopedKey: encoding }),
                    /ANVIL_DEPLOYER_PROHIBITED|INVALID_PRIVATE_KEY_FORMAT/
                );
                delete process.env.TESTNET_PRIVATE_KEY;
            }

            // Quoted/whitespace/0X representations of even a NON-Anvil key must fail closed on strict loader
            const randomWallet = Wallet.createRandom();
            for (const badNonAnvil of [
                randomWallet.privateKey.replace(/^0x/, '0X'),
                `"${randomWallet.privateKey}"`,
                ` ${randomWallet.privateKey} `,
                'not-a-valid-hex-key',
                '0x1234',
                '0x' + '00'.repeat(32)
            ]) {
                assert.throws(
                    () => validateAndNormalizeScopedPrivateKey(badNonAnvil, { scope: 'TESTNET' }),
                    /INVALID_PRIVATE_KEY_FORMAT/
                );
                process.env.ELIS_TESTNET_PRIVATE_KEY = badNonAnvil;
                assert.throws(() => resolveScopedSignerKey(ChainScope.TESTNET, tmpDir), /INVALID_PRIVATE_KEY_FORMAT/);
                assert.throws(() => resolveSecureSignerKey(tmpDir), /INVALID_PRIVATE_KEY_FORMAT/);
                delete process.env.ELIS_TESTNET_PRIVATE_KEY;
            }

            // Direct readers: PreBroadcastReadinessAuditor, prepare-wmatic, diagnose-testnet
            const auditor = new PreBroadcastReadinessAuditor();
            await assert.rejects(
                () => auditor.audit({ testnetPrivateKey: anvil0.privateKey }),
                /ANVIL_DEPLOYER_PROHIBITED/
            );
            await assert.rejects(
                () => auditor.audit({ testnetPrivateKey: upper0X }),
                /ANVIL_DEPLOYER_PROHIBITED/
            );
            await assert.rejects(
                () => auditor.audit({ testnetPrivateKey: 'not-valid-hex' }),
                /INVALID_PRIVATE_KEY_FORMAT/
            );

            // prepare-wmatic blocks Anvil / uppercase / quoted key without touching broadcast
            process.env.ELIS_MAINNET_PRIVATE_KEY = upper0X;
            let wmaticDestroyCount = 0;
            await assert.rejects(
                () =>
                    runTask43BPreparation({
                        env: { ELIS_MAINNET_PRIVATE_KEY: upper0X },
                        readProviderFactory: async () => ({
                            getNetwork: async () => ({ chainId: 137n }),
                            getBalance: async () => 10n * 10n ** 18n,
                            getTransactionCount: async () => 1,
                            getBlockNumber: async () => 90000000,
                            call: async () => ethers.zeroPadValue('0x00', 32),
                            estimateGas: async () => 100000n,
                            getFeeData: async () => ({ maxFeePerGas: 30_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n, gasPrice: null }),
                            destroy: async () => {
                                wmaticDestroyCount++;
                            }
                        })
                    }),
                /ANVIL_DEPLOYER_PROHIBITED|INVALID_PRIVATE_KEY_FORMAT/
            );
            assert.equal(wmaticDestroyCount, 1);
            delete process.env.ELIS_MAINNET_PRIVATE_KEY;

            // diagnose-testnet refuses Anvil key cleanly (never exposes/initializes signer)
            process.env.TESTNET_PRIVATE_KEY = anvil0.privateKey;
            const diagRes = await runTestnetDiagnostic();
            assert.equal(diagRes.signerPresent, false);
            assert.equal(diagRes.signerAddress, null);
            assert.match(diagRes.blockerReason || '', /ANVIL_DEPLOYER_PROHIBITED/);
            delete process.env.TESTNET_PRIVATE_KEY;

            // Valid non-Anvil random key succeeds across TESTNET, MAINNET, resolveSecureSignerKey, SCOPED_KEY
            process.env.ELIS_TESTNET_PRIVATE_KEY = randomWallet.privateKey;
            const validScoped = resolveScopedSignerKey(ChainScope.TESTNET, tmpDir);
            assert.equal(validScoped.rawKey, randomWallet.privateKey.toLowerCase());
            const validLegacy = resolveSecureSignerKey(tmpDir);
            assert.equal(validLegacy.rawKey, randomWallet.privateKey.toLowerCase());
            const validAuth = resolveControlledSignerAuthority({
                env: {},
                signerMode: 'SCOPED_KEY',
                rawScopedKey: randomWallet.privateKey,
                scope: 'MAINNET'
            });
            assert.equal(validAuth.mode, 'SCOPED_KEY');

            // Verify Deploy.s.sol non-local Anvil & guardian & extcodesize checks exist in source
            const deploySol = fs.readFileSync(path.resolve(process.cwd(), 'contracts/evm/script/Deploy.s.sol'), 'utf8');
            assert.match(deploySol, /_isStandardAnvilAddress/);
            assert.match(deploySol, /ANVIL_DEPLOYER_PROHIBITED/);
            assert.match(deploySol, /DUPLICATE_GOVERNANCE_AND_GUARDIAN/);
            assert.match(deploySol, /permit2Address\.code\.length > 0/);
        } finally {
            for (const k of envKeys) {
                if (saved[k] === undefined) delete process.env[k];
                else process.env[k] = saved[k];
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('2. F-163V-2: Rejects forged manifest booleans and stale/wrong-chain/mismatched/missing on-chain evidence across readiness & runtime gate', async () => {
        const cleanEnv = {
            ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
            ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy',
            ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.infura.io/v3/b',
            ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'infura',
            ELIS_RPC_SEPOLIA_BROADCAST: 'https://sepolia.quiknode.pro/c',
            ELIS_RPC_SEPOLIA_BROADCAST_OPERATOR: 'quicknode'
        };

        // Case A: Forged VERIFIED manifest booleans without onChainEvidence MUST fail Sepolia readiness
        const b1 = buildVerified12ContractSepoliaBundle(true);
        const missingEv = validateSepoliaDeploymentReadiness({
            manifest: b1.manifest,
            companionCircuitBreaker: b1.companion,
            deployerAddress: DISTINCT_DEPLOYER_ADDR,
            governanceMultisig: DISTINCT_GOV_ADDR,
            emergencyGuardian: DISTINCT_GUARDIAN_ADDR,
            bootstrapHandoff: {
                bootstrapDeployer: DISTINCT_DEPLOYER_ADDR,
                handoffTargetGovernance: DISTINCT_GOV_ADDR,
                handoffStatus: 'VERIFIED'
            }
        });
        assert.equal(missingEv.ready, false);
        assert.ok(missingEv.violations.some((v) => v.code === 'MISSING_ONCHAIN_MANIFEST_EVIDENCE'));
        assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);

        // Case B: Runtime execution gate rejects disabling independent verification & rejects missing evidence / forged self-attested manifest
        const disableAttempt = enforceCuratedTestnetExecutionPolicy({
            networkId: 'sepolia',
            expectedChainId: 11155111,
            executionMode: 'LIVE_TESTNET',
            manifest: b1.manifest,
            requireIndependentOnChainVerification: false,
            env: cleanEnv
        });
        assert.equal(disableAttempt.allowed, false);
        assert.ok(disableAttempt.violations.some((v) => v.code === 'ONCHAIN_VERIFICATION_CANNOT_BE_DISABLED'));

        const selfAttestedGate = enforceCuratedTestnetExecutionPolicy({
            networkId: 'sepolia',
            expectedChainId: 11155111,
            executionMode: 'LIVE_TESTNET',
            manifest: b1.manifest,
            env: cleanEnv
        });
        assert.equal(selfAttestedGate.allowed, false);
        assert.ok(selfAttestedGate.violations.some((v) => v.code === 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED'));

        // Case C: Validate negative evidence checks directly on validateBoundOnChainManifestEvidence
        const wrongProv = validateBoundOnChainManifestEvidence({
            manifest: b1.manifest,
            onChainEvidence: { ...b1.onChainEvidence, provenance: 'MANIFEST_DECLARATION_ONLY' as any },
            companionCircuitBreaker: b1.companion,
            companionOnChainEvidence: b1.companionOnChainEvidence
        });
        assert.equal(wrongProv.valid, false);
        assert.ok(wrongProv.violations.some((v) => v.code === 'UNTRUSTED_EVIDENCE_PROVENANCE'));

        const staleTime = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
        const staleEv = validateBoundOnChainManifestEvidence({
            manifest: b1.manifest,
            onChainEvidence: { ...b1.onChainEvidence, checkedAtIso: staleTime },
            companionCircuitBreaker: b1.companion,
            companionOnChainEvidence: b1.companionOnChainEvidence
        });
        assert.equal(staleEv.valid, false);
        assert.ok(staleEv.violations.some((v) => v.code === 'STALE_OR_INVALID_ONCHAIN_EVIDENCE'));

        const wrongChainEv = validateBoundOnChainManifestEvidence({
            manifest: b1.manifest,
            onChainEvidence: { ...b1.onChainEvidence, observedChainId: 421614 },
            companionCircuitBreaker: b1.companion,
            companionOnChainEvidence: b1.companionOnChainEvidence
        });
        assert.equal(wrongChainEv.valid, false);
        assert.ok(wrongChainEv.violations.some((v) => v.code === 'ONCHAIN_CHAIN_ID_MISMATCH'));

        const mutatedContractChecks = {
            ...b1.onChainEvidence.contractChecks,
            treasury: { ...b1.onChainEvidence.contractChecks.treasury, address: DISTINCT_DEPLOYER_ADDR }
        };
        const wrongAddrEv = validateBoundOnChainManifestEvidence({
            manifest: b1.manifest,
            onChainEvidence: { ...b1.onChainEvidence, contractChecks: mutatedContractChecks },
            companionCircuitBreaker: b1.companion,
            companionOnChainEvidence: b1.companionOnChainEvidence
        });
        assert.equal(wrongAddrEv.valid, false);
        assert.ok(wrongAddrEv.violations.some((v) => v.code === 'ONCHAIN_CONTRACT_ADDRESS_MISMATCH'));

        const badBytecodeChecks = {
            ...b1.onChainEvidence.contractChecks,
            unifiedRouter: { ...b1.onChainEvidence.contractChecks.unifiedRouter, bytecodePresent: false }
        };
        const emptyCodeEv = validateBoundOnChainManifestEvidence({
            manifest: b1.manifest,
            onChainEvidence: { ...b1.onChainEvidence, contractChecks: badBytecodeChecks },
            companionCircuitBreaker: b1.companion,
            companionOnChainEvidence: b1.companionOnChainEvidence
        });
        assert.equal(emptyCodeEv.valid, false);
        assert.ok(emptyCodeEv.violations.some((v) => v.code === 'ONCHAIN_BYTECODE_NOT_VERIFIED'));

        const missingCompEv = validateBoundOnChainManifestEvidence({
            manifest: b1.manifest,
            onChainEvidence: b1.onChainEvidence,
            companionCircuitBreaker: b1.companion,
            companionOnChainEvidence: null
        });
        assert.equal(missingCompEv.valid, false);
        assert.ok(missingCompEv.violations.some((v) => v.code === 'MISSING_COMPANION_ONCHAIN_EVIDENCE'));

        // Case D: Real output from verifyManifestAgainstOnChainEvidence + verifyCompanionContractOnChainEvidence
        const nonPermit2Manifest = buildVerified12ContractSepoliaBundle(false);
        const receiptLookup = new Map<string, { transactionHash: string; contractAddress: string; blockNumber: number }>();
        for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
            const rec = nonPermit2Manifest.manifest.contracts[spec.key];
            receiptLookup.set(rec.deploymentTxHash!.toLowerCase(), {
                transactionHash: rec.deploymentTxHash!,
                contractAddress: rec.address!,
                blockNumber: rec.deploymentBlockNumber!
            });
        }
        receiptLookup.set(nonPermit2Manifest.companion.deploymentTxHash!.toLowerCase(), {
            transactionHash: nonPermit2Manifest.companion.deploymentTxHash!,
            contractAddress: nonPermit2Manifest.companion.address!,
            blockNumber: nonPermit2Manifest.companion.deploymentBlockNumber!
        });
        const mockReader = {
            getChainId: async () => 11155111,
            getCode: async () => nonPermit2Manifest.sampleBytecode,
            getTransactionReceipt: async (hash: string) => {
                const hit = receiptLookup.get(hash.toLowerCase());
                return hit ? { ...hit, status: 1 } : null;
            },
            getGovernanceOwner: async () => DISTINCT_GOV_ADDR,
            getEmergencyGuardian: async () => DISTINCT_GUARDIAN_ADDR
        };
        const verifiedEv = await verifyManifestAgainstOnChainEvidence(nonPermit2Manifest.manifest, mockReader, ethers.keccak256);
        const verifiedCompEv = await verifyCompanionContractOnChainEvidence(nonPermit2Manifest.companion, mockReader, ethers.keccak256);
        assert.equal(verifiedEv.verified, true, JSON.stringify(verifiedEv.failures));
        assert.equal(verifiedCompEv.verified, true, JSON.stringify(verifiedCompEv.failures));

        const boundCheck = validateBoundOnChainManifestEvidence({
            manifest: nonPermit2Manifest.manifest,
            onChainEvidence: verifiedEv,
            companionCircuitBreaker: nonPermit2Manifest.companion,
            companionOnChainEvidence: verifiedCompEv
        });
        assert.equal(boundCheck.valid, true, JSON.stringify(boundCheck.violations));

        const handoffTxHash = `0x${'dd'.repeat(32)}`;
        const feeHandoffTxHash = `0x${'de'.repeat(32)}`;
        const govTransferredTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));
        const handoffReader = {
            ...mockReader,
            getTransactionReceipt: async (hash: string) => {
                if (hash.toLowerCase() === handoffTxHash.toLowerCase()) {
                    return {
                        transactionHash: handoffTxHash,
                        blockNumber: 7500199,
                        status: 1,
                        chainId: 11155111,
                        to: nonPermit2Manifest.manifest.contracts.treasury.address!,
                        logs: [
                            {
                                address: nonPermit2Manifest.manifest.contracts.treasury.address!,
                                topics: [
                                    govTransferredTopic,
                                    ethers.zeroPadValue(DISTINCT_DEPLOYER_ADDR, 32),
                                    ethers.zeroPadValue(DISTINCT_GOV_ADDR, 32)
                                ]
                            }
                        ]
                    };
                }
                if (hash.toLowerCase() === feeHandoffTxHash.toLowerCase()) {
                    return {
                        transactionHash: feeHandoffTxHash,
                        blockNumber: 7500200,
                        status: 1,
                        chainId: 11155111,
                        to: nonPermit2Manifest.manifest.contracts.feeController.address!,
                        logs: [
                            {
                                address: nonPermit2Manifest.manifest.contracts.feeController.address!,
                                topics: [
                                    govTransferredTopic,
                                    ethers.zeroPadValue(DISTINCT_DEPLOYER_ADDR, 32),
                                    ethers.zeroPadValue(DISTINCT_GOV_ADDR, 32)
                                ]
                            }
                        ]
                    };
                }
                return mockReader.getTransactionReceipt(hash);
            },
            getTransaction: async (hash: string) => {
                const isFee = hash.toLowerCase() === feeHandoffTxHash.toLowerCase();
                return {
                    hash,
                    to: isFee
                        ? nonPermit2Manifest.manifest.contracts.feeController.address!
                        : nonPermit2Manifest.manifest.contracts.treasury.address!,
                    data: '0x238efcbc',
                    chainId: 11155111,
                    blockNumber: isFee ? 7500200 : 7500199
                };
            }
        };
        const bootstrapHandoff = {
            bootstrapDeployer: DISTINCT_DEPLOYER_ADDR,
            handoffTargetGovernance: DISTINCT_GOV_ADDR,
            handoffStatus: 'VERIFIED' as const,
            handoffTxHash: null,
            handoffReceiptVerified: true,
            handoffTransactions: [
                {
                    targetKey: 'treasury' as const,
                    targetContractAddress: nonPermit2Manifest.manifest.contracts.treasury.address!,
                    handoffTxHash,
                    handoffTargetGovernance: DISTINCT_GOV_ADDR,
                    handoffBlockNumber: 7500199,
                    chainId: 11155111
                },
                {
                    targetKey: 'feeController' as const,
                    targetContractAddress: nonPermit2Manifest.manifest.contracts.feeController.address!,
                    handoffTxHash: feeHandoffTxHash,
                    handoffTargetGovernance: DISTINCT_GOV_ADDR,
                    handoffBlockNumber: 7500200,
                    chainId: 11155111
                }
            ]
        };
        const onChainHandoffEvidence = await verifyBootstrapHandoffOnChainEvidence(
            {
                bootstrapHandoff,
                expectedChainId: 11155111,
                expectedGovernanceMultisig: DISTINCT_GOV_ADDR,
                targetContractAddresses: [
                    nonPermit2Manifest.manifest.contracts.treasury.address!,
                    nonPermit2Manifest.manifest.contracts.feeController.address!
                ]
            },
            handoffReader
        );
        assert.equal(onChainHandoffEvidence.verified, true, JSON.stringify(onChainHandoffEvidence.failures));

        // Sepolia readiness succeeds without Permit2 when deployment-mandatory & active feature deps (WETH/USDC/Across) are verified
        const withoutPermit2Sepolia = validateSepoliaDeploymentReadiness({
            manifest: nonPermit2Manifest.manifest,
            companionCircuitBreaker: nonPermit2Manifest.companion,
            onChainEvidence: verifiedEv,
            companionOnChainEvidence: verifiedCompEv,
            deployerAddress: DISTINCT_DEPLOYER_ADDR,
            governanceMultisig: DISTINCT_GOV_ADDR,
            emergencyGuardian: DISTINCT_GUARDIAN_ADDR,
            bootstrapHandoff,
            onChainHandoffEvidence
        });
        assert.equal(withoutPermit2Sepolia.ready, true, JSON.stringify(withoutPermit2Sepolia.violations));

        // Enabling Permit2 feature on Sepolia still fails closed on UNSUPPORTED_PERMIT2_CHAIN
        const featureRequestedSepolia = validateSepoliaDeploymentReadiness({
            manifest: nonPermit2Manifest.manifest,
            companionCircuitBreaker: nonPermit2Manifest.companion,
            onChainEvidence: verifiedEv,
            companionOnChainEvidence: verifiedCompEv,
            deployerAddress: DISTINCT_DEPLOYER_ADDR,
            governanceMultisig: DISTINCT_GOV_ADDR,
            emergencyGuardian: DISTINCT_GUARDIAN_ADDR,
            bootstrapHandoff,
            onChainHandoffEvidence,
            features: { permit2: true }
        });
        assert.equal(featureRequestedSepolia.ready, false);
        assert.ok(featureRequestedSepolia.violations.some((v) => v.code === 'UNSUPPORTED_PERMIT2_CHAIN'));
    });

    it('3. F-163V-3: Reconciles Permit2 across all 5 curated EVM testnets and catches cross-registry spoofing', () => {
        const evmTestnets = [
            { networkId: 'sepolia', chainId: 11155111 },
            { networkId: 'arbitrum_sepolia', chainId: 421614 },
            { networkId: 'base_sepolia', chainId: 84532 },
            { networkId: 'optimism_sepolia', chainId: 11155420 },
            { networkId: 'polygon_amoy', chainId: 80002 }
        ] as const;

        const manifestsMap = new Map<number, TestnetDeploymentManifest>();
        for (const t of evmTestnets) {
            assert.equal(isPermit2Supported(t.chainId), false, `${t.networkId} (${t.chainId}) must remain unsupported in PERMIT2_SUPPORTED_CHAINS`);
            const inv = CURATED_TESTNET_NETWORK_INVENTORY[t.networkId];
            assert.equal(inv.supportedCapabilities.permit2, false, `${t.networkId} inventory permit2 must be false`);
            assert.equal(inv.eligibleForControlledTesting, false);
            assert.ok(inv.eligibilityBlockers.some((b) => b.includes('NO_SOVEREIGN_CONTRACTS_DEPLOYED')), `${t.networkId} missing sovereign contract blocker`);

            const legacy = ELIS_TESTNET_CHAINS[t.networkId];
            assert.equal(legacy.capabilities.supportsPermit2, false, `${t.networkId} chains.data supportsPermit2 must be false`);
            assert.equal(legacy.supportedStandards.includes('Permit2'), false, `${t.networkId} chains.data supportedStandards must exclude Permit2`);

            const profile = ELIS_NETWORK_PROFILES[t.networkId];
            assert.equal(profile.supportedTokenStandards.includes('Permit2'), false, `${t.networkId} profile must exclude Permit2`);

            const manifestPath = path.resolve(process.cwd(), `deployments/testnets/${t.chainId}.manifest.json`);
            const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as TestnetDeploymentManifest;
            assert.equal(m.verificationStatus, 'NOT_DEPLOYED');
            assert.ok(m.requiredDependencies.permit2, `${t.chainId}.manifest.json must declare permit2`);
            assert.equal(m.requiredDependencies.permit2.address, null);
            assert.equal(m.requiredDependencies.permit2.requiredForExecution, false);
            assert.equal(m.requiredDependencies.permit2.bytecodeVerified, false);
            manifestsMap.set(t.chainId, m);
        }

        // Clean baseline consistency passes
        const baselineErrs = validateCrossRegistryTestnetConsistency({
            authoritativeNetworks: defaultAuthoritativeNetworkRegistry.getNetworks(),
            legacyTestnetChains: ELIS_TESTNET_CHAINS,
            networkProfiles: ELIS_NETWORK_PROFILES,
            curatedInventory: CURATED_TESTNET_NETWORK_INVENTORY,
            manifestsByChainId: manifestsMap
        });
        assert.equal(baselineErrs.length, 0, JSON.stringify(baselineErrs));

        // Enabling Permit2 on Arbitrum Sepolia (421614) without verified dependency fails cross-registry check
        const spoofedInv = {
            ...CURATED_TESTNET_NETWORK_INVENTORY,
            arbitrum_sepolia: {
                ...CURATED_TESTNET_NETWORK_INVENTORY.arbitrum_sepolia,
                supportedCapabilities: {
                    ...CURATED_TESTNET_NETWORK_INVENTORY.arbitrum_sepolia.supportedCapabilities,
                    permit2: true
                }
            }
        };
        const spoofErrs = validateCrossRegistryTestnetConsistency({
            authoritativeNetworks: defaultAuthoritativeNetworkRegistry.getNetworks(),
            legacyTestnetChains: ELIS_TESTNET_CHAINS,
            networkProfiles: ELIS_NETWORK_PROFILES,
            curatedInventory: spoofedInv,
            manifestsByChainId: manifestsMap
        });
        assert.ok(spoofErrs.some((e) => e.chainId === 421614 && e.issue.includes('PERMIT2_SUPPORTED_CHAINS')));
    });

    it('4. F-163V-4 & §6: Hardens KMS signer identity validation while preserving Q5 constants & TURNKEY_SIGNING_NOT_AUTHORIZED', async () => {
        const anvil0Addr = ANVIL_DEFAULT_EOA_ADDRESSES[0];
        const zeroAddr = ethers.ZeroAddress;

        // Zero / malformed / whitespace / placeholder / mismatched / Anvil KMS addresses rejected
        assert.throws(() => validateKmsSignerAddress(zeroAddr, { scope: 'TESTNET' }), /INVALID_KMS_SIGNER_ADDRESS/);
        assert.throws(() => validateKmsSignerAddress('0x1234', { scope: 'TESTNET' }), /INVALID_KMS_SIGNER_ADDRESS/);
        assert.throws(() => validateKmsSignerAddress(` ${DISTINCT_GOV_ADDR} `, { scope: 'TESTNET' }), /INVALID_KMS_SIGNER_ADDRESS/);
        assert.throws(() => validateKmsSignerAddress(anvil0Addr, { scope: 'TESTNET' }), /ANVIL_DEPLOYER_PROHIBITED/);
        assert.throws(
            () => validateKmsSignerAddress(DISTINCT_DEPLOYER_ADDR, { scope: 'TESTNET', expectedAddress: DISTINCT_GOV_ADDR }),
            /KMS_SIGNER_ADDRESS_MISMATCH/
        );
        assert.equal(validateKmsSignerAddress(DISTINCT_DEPLOYER_ADDR, { scope: 'TESTNET', expectedAddress: DISTINCT_DEPLOYER_ADDR }), DISTINCT_DEPLOYER_ADDR);

        const mkMockSigner = (addr: string, env: 'LOCAL' | 'TESTNET' | 'PRODUCTION' = 'TESTNET') =>
            new KmsSignerProvider({
                providerType: 'AWS_KMS',
                keyId: 'arn:aws:kms:us-east-1:000000000000:key/test',
                environment: env,
                policy: {
                    allowedChainIds: [11155111],
                    maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
                    destinationAllowlist: [DISTINCT_GOV_ADDR],
                    requireOperatorConfirmation: false,
                    allowUnboundedApprovals: false,
                    maxGasLimit: 250000n,
                    maxFeePerGasWei: 50_000_000_000n,
                    maxPriorityFeePerGasWei: 2_000_000_000n
                },
                addressResolver: async () => addr,
                signatureDelegate: async () => ({ r: '0x', s: '0x', v: 27 })
            });

        // KmsSignerProvider.getAddress() + validateKmsSignerIdentity reject Anvil & zero in non-LOCAL
        await assert.rejects(() => mkMockSigner(anvil0Addr, 'TESTNET').getAddress(), /ANVIL_DEPLOYER_PROHIBITED/);
        await assert.rejects(() => mkMockSigner(zeroAddr, 'TESTNET').getAddress(), /forbidden placeholder\/test address|INVALID_KMS_SIGNER_ADDRESS/);
        await assert.rejects(
            () => validateKmsSignerIdentity(mkMockSigner(DISTINCT_DEPLOYER_ADDR, 'LOCAL'), { scope: 'TESTNET' }),
            /KMS_ENVIRONMENT_SCOPE_MISMATCH/
        );

        // resolveControlledSignerAuthority synchronous KMS screening & scope check
        assert.throws(
            () =>
                resolveControlledSignerAuthority({
                    env: {},
                    signerMode: 'KMS',
                    kmsSigner: mkMockSigner(anvil0Addr, 'TESTNET'),
                    resolvedKmsAddress: anvil0Addr,
                    scope: 'TESTNET'
                }),
            /ANVIL_DEPLOYER_PROHIBITED/
        );
        assert.throws(
            () =>
                resolveControlledSignerAuthority({
                    env: {},
                    signerMode: 'KMS',
                    kmsSigner: mkMockSigner(DISTINCT_DEPLOYER_ADDR, 'LOCAL'),
                    scope: 'TESTNET'
                }),
            /KMS_ENVIRONMENT_SCOPE_MISMATCH/
        );

        // ControlledKmsEthersSigner enforces getAddress/signMessage validation on underlying KMS identity
        const badRawProvider: any = { getNetwork: async () => ({ chainId: 11155111n }) };
        const kmsSignerBadAddr = {
            keyId: 'bad-kms-key',
            providerType: 'AWS_KMS',
            environment: 'TESTNET',
            getAddress: async () => anvil0Addr,
            getSignerPolicy: () => ({
                allowedChainIds: [11155111],
                maxTransactionValueWei: 1n,
                destinationAllowlist: [],
                requireOperatorConfirmation: false,
                allowUnboundedApprovals: false
            }),
            signTransaction: async () => { throw new Error('blocked'); },
            signMessage: async () => { throw new Error('blocked'); },
            validatePolicy: async () => ({ allowed: false, violations: ['blocked'] })
        } as any;
        const controlledBad = new ControlledKmsEthersSigner({ kmsSigner: kmsSignerBadAddr, provider: badRawProvider });
        await assert.rejects(() => controlledBad.getAddress(), /ANVIL_DEPLOYER_PROHIBITED/);
        await assert.rejects(() => controlledBad.signMessage('hello'), /ANVIL_DEPLOYER_PROHIBITED/);

        // Valid KMS signer passes
        const validKms = mkMockSigner(DISTINCT_DEPLOYER_ADDR, 'TESTNET');
        const okAddr = await validateKmsSignerIdentity(validKms, { scope: 'TESTNET', expectedAddress: DISTINCT_DEPLOYER_ADDR });
        assert.equal(okAddr, DISTINCT_DEPLOYER_ADDR);

        // Q5 approved invariants unchanged
        assert.equal(Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI, 50_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI, 170_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI, 220_000_000_000_000_000n);
        assert.equal(Q5_APPROVED_MAX_FRESHNESS_SECONDS, 60);
        assert.equal(Q5_APPROVED_DURABLE_NONCE_DISABLED, true);
    });
});
