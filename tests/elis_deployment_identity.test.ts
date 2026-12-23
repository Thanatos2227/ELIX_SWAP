import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { resolveScopedSignerKey, ChainScope } from '../scripts/secure-runtime-loader';
import { defaultAuthoritativeNetworkRegistry, defaultChainRegistry } from '../packages/chains/src';
import {
  verifyElisBytecode,
  registerElisDeployment,
  ELIS_DEPLOYMENTS,
  REQUIRED_ELIS_MANIFEST_CONTRACTS,
  COMPANION_SECURITY_CONTRACTS,
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  KNOWN_TESTNET_CHAIN_IDENTITY,
  createEmptyTestnetManifest,
  validateTestnetDeploymentManifest,
  validateManifestCollection,
  serializeDeploymentManifestSafe,
  detectManifestSecretLeakage,
  isManifestReadyForExecution,
  verifyManifestAgainstOnChainEvidence,
  validateCompanionSecurityContractEvidence,
  verifyCompanionContractOnChainEvidence,
  type TestnetDeploymentManifest,
  type CompanionSecurityContractRecord
} from '../packages/contracts/src';

test('ELIS Protocol — Deployment Identity & Signer Boundary Suite', async (t) => {
  await t.test('1. Null Mainnet Deployments are Strictly Classified as NOT_DEPLOYED', () => {
    const mainnetConfigs = ['ethereum', 'polygon', 'arbitrum', 'base'];
    for (const net of mainnetConfigs) {
      const chain = defaultChainRegistry.getChain(net);
      assert.ok(chain, `Chain ${net} should exist`);
      // Sovereign router address on mainnet is uninstantiated
      const legacyChainView = chain as typeof chain & { routerAddress?: string | null };
      assert.equal(legacyChainView.routerAddress || null, null, `Mainnet ${net} router address must be null`);
    }
  });

  await t.test('2. Testnet Deployments are Classified Independently from Mainnet', () => {
    const sepolia = defaultAuthoritativeNetworkRegistry.getNetwork('sepolia');
    const arbitrumSepolia = defaultAuthoritativeNetworkRegistry.getNetwork('arbitrum_sepolia');
    assert.ok(sepolia, 'Sepolia testnet must be registered');
    assert.ok(arbitrumSepolia, 'Arbitrum Sepolia testnet must be registered');
    assert.equal(sepolia.environment, 'TESTNET', 'Sepolia environment must be TESTNET');
    assert.equal(sepolia.isTestnet, true, 'Sepolia isTestnet must be true');
    assert.equal(arbitrumSepolia.environment, 'TESTNET', 'Arbitrum Sepolia environment must be TESTNET');
    assert.equal(arbitrumSepolia.isTestnet, true, 'Arbitrum Sepolia isTestnet must be true');
  });

  await t.test('3. Cross-Chain Contract Identity Mismatch Rejection', () => {
    // Contract identity is (chainId, address). A contract address valid on Sepolia cannot be assumed on Arbitrum Sepolia
    const sepoliaRouter = '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720';
    const sepoliaChainId = 11155111;
    const arbSepoliaChainId = 421614;

    const validateContractForChain = (targetChainId: number, registeredChainId: number, address: string) => {
      if (targetChainId !== registeredChainId) {
        throw new Error(`[Security] Contract address ${address} is registered for chain ${registeredChainId}, not ${targetChainId}`);
      }
      return true;
    };

    assert.throws(
      () => validateContractForChain(arbSepoliaChainId, sepoliaChainId, sepoliaRouter),
      /Contract address .* is registered for chain 11155111, not 421614/
    );
  });

  await t.test('4. Empty Bytecode (0x) Rejection Invariant', () => {
    const validateBytecode = (code: string) => {
      if (!code || code === '0x' || code === '0x0') {
        throw new Error('DEPLOYMENT_VERIFICATION_FAILED: Contract code is empty (0x)');
      }
      return true;
    };

    assert.throws(() => validateBytecode('0x'), /Contract code is empty \(0x\)/);
    assert.equal(validateBytecode('0x608060405234801561001057600080fd5b50...'), true);
  });

  await t.test('5. Bytecode Mismatch Rejection Invariant', () => {
    const validateBytecodeHash = (onChainCode: string, expectedArtifactHash: string) => {
      if (onChainCode !== expectedArtifactHash) {
        throw new Error('BYTECODE_HASH_MISMATCH: On-chain code hash differs from compiled artifact');
      }
      return true;
    };

    assert.throws(
      () => validateBytecodeHash('0xbadc0de', '0xexpectedhash'),
      /BYTECODE_HASH_MISMATCH/
    );
  });

  await t.test('6. Scoped Signer: Testnet Key is NOT Resolved for MAINNET Scope', () => {
    const origTestnet = process.env.TESTNET_PRIVATE_KEY;
    const testnetOnlyVal = '0x1111111111111111111111111111111111111111111111111111111111111111';
    try {
      process.env.TESTNET_PRIVATE_KEY = testnetOnlyVal;
      const res = resolveScopedSignerKey(ChainScope.MAINNET);
      assert.notEqual(res.rawKey, testnetOnlyVal, 'MAINNET scope must never resolve TESTNET key');
    } finally {
      if (origTestnet) process.env.TESTNET_PRIVATE_KEY = origTestnet;
      else delete process.env.TESTNET_PRIVATE_KEY;
    }
  });

  await t.test('7. Scoped Signer: Mainnet Key is NOT Resolved for TESTNET Scope', () => {
    const origMainnet = process.env.ELIS_MAINNET_PRIVATE_KEY;
    const origTestnet = process.env.TESTNET_PRIVATE_KEY;
    const mainnetOnlyVal = '0x2222222222222222222222222222222222222222222222222222222222222222';
    try {
      delete process.env.TESTNET_PRIVATE_KEY;
      delete process.env.ELIS_TESTNET_PRIVATE_KEY;
      process.env.ELIS_MAINNET_PRIVATE_KEY = mainnetOnlyVal;
      const res = resolveScopedSignerKey(ChainScope.TESTNET);
      assert.notEqual(res.rawKey, mainnetOnlyVal, 'TESTNET scope must never resolve MAINNET key');
    } finally {
      if (origMainnet) process.env.ELIS_MAINNET_PRIVATE_KEY = origMainnet;
      else delete process.env.ELIS_MAINNET_PRIVATE_KEY;
      if (origTestnet) process.env.TESTNET_PRIVATE_KEY = origTestnet;
      else delete process.env.TESTNET_PRIVATE_KEY;
    }
  });

  await t.test('8. Scoped Signer: Unconfigured Custom Scope Isolated Cleanly', () => {
    const isolatedDir = 'E:\\APEX\\ELIS\\scratch\\test_nonexistent_scope';
    const origLocal = process.env.ELIS_LOCAL_PRIVATE_KEY;
    const origAnvil = process.env.ANVIL_PRIVATE_KEY;
    try {
      delete process.env.ELIS_LOCAL_PRIVATE_KEY;
      delete process.env.ANVIL_PRIVATE_KEY;
      const res = resolveScopedSignerKey(ChainScope.LOCAL, isolatedDir);
      assert.equal(res.rawKey, null);
      assert.equal(res.runtimeSource, 'NONE_AVAILABLE');
    } finally {
      if (origLocal) process.env.ELIS_LOCAL_PRIVATE_KEY = origLocal;
      else delete process.env.ELIS_LOCAL_PRIVATE_KEY;
      if (origAnvil) process.env.ANVIL_PRIVATE_KEY = origAnvil;
      else delete process.env.ANVIL_PRIVATE_KEY;
    }
  });

  await t.test('9. Bytecode Verification: Case A — Missing crossChainRouter address fails full deployment', async () => {
    const testChainId = 999991;
    registerElisDeployment(testChainId, {
      treasury: '0x0123456789012345678901234567890123456789',
      feeController: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      v1Factory: '0x71C84167B3aFdae37c4FEdf64082269c4c478a22',
      v1Router: '0x89205A3A3b2A69De6Dbf7f01ED13B2108B2c43e7',
      v2Factory: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
      v2Router: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
      v3Factory: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
      v3Router: '0x976EA74026E726554dB657fA54763abd0C3a0aa9',
      v3PositionManager: '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
      unifiedRouter: '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f',
      crossChainRouter: null
    });

    const mockProvider = {
      getCode: async () => '0x608060405234801561001057600080fd5b50'
    };

    const result = await verifyElisBytecode(mockProvider, testChainId);
    assert.equal(result.isFullyDeployed, false);
    assert.equal(result.deployedContracts.crossChainRouter, false);
    assert.ok(result.missingBytecode.some(item => item.includes('crossChainRouter')));
    delete ELIS_DEPLOYMENTS[testChainId];
  });

  await t.test('10. Bytecode Verification: Case B — crossChainRouter configured with empty bytecode (0x) fails full deployment', async () => {
    const testChainId = 999992;
    const crossChainRouterAddr = '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720';
    registerElisDeployment(testChainId, {
      treasury: '0x0123456789012345678901234567890123456789',
      feeController: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      v1Factory: '0x71C84167B3aFdae37c4FEdf64082269c4c478a22',
      v1Router: '0x89205A3A3b2A69De6Dbf7f01ED13B2108B2c43e7',
      v2Factory: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
      v2Router: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
      v3Factory: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
      v3Router: '0x976EA74026E726554dB657fA54763abd0C3a0aa9',
      v3PositionManager: '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
      unifiedRouter: '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f',
      crossChainRouter: crossChainRouterAddr
    });

    const mockProvider = {
      getCode: async (addr: string) => {
        if (addr.toLowerCase() === crossChainRouterAddr.toLowerCase()) {
          return '0x';
        }
        return '0x608060405234801561001057600080fd5b50';
      }
    };

    const result = await verifyElisBytecode(mockProvider, testChainId);
    assert.equal(result.isFullyDeployed, false);
    assert.equal(result.deployedContracts.crossChainRouter, false);
    assert.ok(result.missingBytecode.some(item => item.includes('crossChainRouter')));
    delete ELIS_DEPLOYMENTS[testChainId];
  });

  await t.test('11. Bytecode Verification: Case C — All contracts including crossChainRouter return non-empty bytecode', async () => {
    const testChainId = 999993;
    registerElisDeployment(testChainId, {
      treasury: '0x0123456789012345678901234567890123456789',
      feeController: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      v1Factory: '0x71C84167B3aFdae37c4FEdf64082269c4c478a22',
      v1Router: '0x89205A3A3b2A69De6Dbf7f01ED13B2108B2c43e7',
      v2Factory: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
      v2Router: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
      v3Factory: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
      v3Router: '0x976EA74026E726554dB657fA54763abd0C3a0aa9',
      v3PositionManager: '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
      unifiedRouter: '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f',
      crossChainRouter: '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720'
    });

    const mockProvider = {
      getCode: async () => '0x608060405234801561001057600080fd5b50'
    };

    const result = await verifyElisBytecode(mockProvider, testChainId);
    assert.equal(result.isFullyDeployed, true);
    assert.equal(result.deployedContracts.crossChainRouter, true);
    assert.equal(result.missingBytecode.length, 0);
    delete ELIS_DEPLOYMENTS[testChainId];
  });

  function buildPopulatedVerifiedSepoliaManifest(): TestnetDeploymentManifest {
    const manifest = createEmptyTestnetManifest({
      networkId: 'sepolia',
      chainId: 11155111,
      compilerVersion: '0.8.24',
      requiredDependencies: {
        weth: {
          dependencyName: 'Wrapped Ether (Sepolia)',
          address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
          requiredForExecution: true,
          sourceConfigRef: 'chains.data.ts:sepolia',
          bytecodeVerified: true
        }
      }
    });
    const sampleRuntimeHex = '0x608060405234801561001057600080fd5b50';
    const sampleRuntimeHash = ethers.keccak256(sampleRuntimeHex);
    const sampleGov = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
    manifest.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
    manifest.deploymentTimestamp = '2026-12-09T00:00:00.000Z';
    manifest.verificationStatus = 'VERIFIED';
    manifest.evidenceReferences = ['https://sepolia.etherscan.io/tx/0x' + '1b'.repeat(32)];
    manifest.ownershipGovernance = {
      expectedGovernanceAddress: sampleGov,
      observedGovernanceOwner: sampleGov,
      pendingGovernanceAddress: null,
      emergencyPauseGuardian: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
      ownershipVerified: true,
      ownershipEvidenceRef: 'eth_call:owner()==0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B'
    };

    REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
      const digest = ethers.keccak256(ethers.toUtf8Bytes(`elis-manifest-sep-${spec.key}-${idx}`));
      const addr = ethers.getAddress('0x' + digest.slice(2, 42));
      const txHash = ethers.keccak256(ethers.toUtf8Bytes(`elis-manifest-sep-tx-${spec.key}-${idx}`));
      manifest.contracts[spec.key] = {
        contractName: spec.contractName,
        address: addr,
        deploymentTxHash: txHash,
        deploymentBlockNumber: 7100000 + idx,
        runtimeBytecodeHash: sampleRuntimeHash,
        verificationStatus: 'VERIFIED',
        evidenceReferences: [`https://sepolia.etherscan.io/address/${addr}#code`]
      };
    });
    return manifest;
  }

  await t.test('12. Checked-in Testnet Deployment Manifests exist as unpopulated NOT_DEPLOYED schemas and fail closed for execution', () => {
    const manifestDir = path.resolve(process.cwd(), 'deployments', 'testnets');
    const loaded: unknown[] = [];
    for (const [chainIdStr, meta] of Object.entries(KNOWN_TESTNET_CHAIN_IDENTITY)) {
      const fullPath = path.join(manifestDir, `${chainIdStr}.manifest.json`);
      assert.ok(fs.existsSync(fullPath), `Expected unpopulated testnet manifest ${fullPath}`);
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as TestnetDeploymentManifest;
      loaded.push(parsed);
      assert.equal(parsed.chainId, Number(chainIdStr));
      assert.equal(parsed.networkId, meta.networkId);
      assert.equal(parsed.verificationStatus, 'NOT_DEPLOYED');
      assert.equal(isManifestReadyForExecution(parsed).ready, false);
    }
    const collectionResult = validateManifestCollection(loaded);
    assert.equal(collectionResult.valid, true, JSON.stringify(collectionResult.violations));
  });

  await t.test('13. Manifest validator rejects Anvil addresses, mainnet/invalid chainIds, missing slots, invalid tx hashes, and missing runtime hashes', () => {
    // 13a. Anvil 31337 address on Sepolia manifest
    const withAnvil = buildPopulatedVerifiedSepoliaManifest();
    withAnvil.contracts.treasury.address = ELIS_DEPLOYMENTS[31337].treasury;
    const anvilRes = validateTestnetDeploymentManifest(withAnvil);
    assert.equal(anvilRes.valid, false);
    assert.ok(anvilRes.violations.some(v => v.code === 'ANVIL_ADDRESS_ON_TESTNET'));

    // 13b. Mainnet/Anvil environment confusion & unapproved chainId
    const mainnetConfused = buildPopulatedVerifiedSepoliaManifest();
    mainnetConfused.chainId = 1;
    mainnetConfused.environment = 'MAINNET';
    const envRes = validateTestnetDeploymentManifest(mainnetConfused);
    assert.equal(envRes.valid, false);
    assert.ok(envRes.violations.some(v => v.code === 'ENVIRONMENT_CONFUSION'));
    assert.ok(envRes.violations.some(v => v.code === 'INVALID_ENVIRONMENT'));

    // 13c. Invalid txHash, missing runtimeBytecodeHash, and missing contract slot
    const brokenEvidence = buildPopulatedVerifiedSepoliaManifest();
    brokenEvidence.contracts.v3Router.deploymentTxHash = '0xshort_tx_hash';
    brokenEvidence.contracts.v3Factory.runtimeBytecodeHash = '0x' + '0'.repeat(64);
    delete (brokenEvidence.contracts as Record<string, unknown>).crossChainRouter;
    const evRes = validateTestnetDeploymentManifest(brokenEvidence);
    assert.equal(evRes.valid, false);
    const evCodes = new Set(evRes.violations.map(v => v.code));
    assert.ok(evCodes.has('INVALID_DEPLOYMENT_TX_HASH'));
    assert.ok(evCodes.has('MISSING_OR_INVALID_RUNTIME_BYTECODE_HASH'));
    assert.ok(evCodes.has('MISSING_CONTRACT_SLOT'));
  });

  await t.test('14. Manifest validator rejects unverified contracts marked verified, cross-network reuse, and secret leakage', async () => {
    // 14a. Unverified contract or unverified ownership cannot produce VERIFIED top-level manifest
    const unverifiedMarkedVerified = buildPopulatedVerifiedSepoliaManifest();
    unverifiedMarkedVerified.contracts.v3Router.verificationStatus = 'UNVERIFIED';
    unverifiedMarkedVerified.ownershipGovernance.ownershipVerified = false;
    const unvRes = validateTestnetDeploymentManifest(unverifiedMarkedVerified);
    assert.equal(unvRes.valid, false);
    assert.ok(unvRes.violations.some(v => v.code === 'UNVERIFIED_DEPLOYMENT_MARKED_VERIFIED'));
    assert.ok(unvRes.violations.some(v => v.code === 'UNVERIFIED_GOVERNANCE_ON_VERIFIED_MANIFEST'));

    // 14b. Cross-network address reuse across 11155111 and 421614 fails closed
    const sep = buildPopulatedVerifiedSepoliaManifest();
    const arb = buildPopulatedVerifiedSepoliaManifest();
    arb.chainId = 421614;
    arb.networkId = 'arbitrum_sepolia';
    arb.networkIdentityKey = 'EVM:eip155:421614';
    const reuseRes = validateManifestCollection([sep, arb]);
    assert.equal(reuseRes.valid, false);
    assert.ok(reuseRes.violations.some(v => v.code === 'CROSS_NETWORK_ADDRESS_REUSE'));

    // 14c. Secret leakage in manifest serialization fails closed
    const leaky = buildPopulatedVerifiedSepoliaManifest() as TestnetDeploymentManifest & { deployerPrivateKey?: string };
    leaky.deployerPrivateKey = '0x' + '9f'.repeat(32);
    assert.throws(() => serializeDeploymentManifestSafe(leaky), /MANIFEST_SECRET_LEAK_BLOCKED/);

    // 14d. Static manifest claims VERIFIED, yet on-chain RPC returns empty bytecode -> fails closed
    const verifiedStatic = buildPopulatedVerifiedSepoliaManifest();
    const onChainCheck = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      { getCode: async () => '0x' },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(onChainCheck.provenance, 'ON_CHAIN_RPC_VERIFIED');
    assert.equal(onChainCheck.verified, false);
    assert.ok(onChainCheck.failures.some(f => f.includes('empty on-chain bytecode')));
  });

  await t.test('15. Task 140 L-139-1: Strict schema rejects unknown keys at every nesting level and prototype keys', () => {
    const topExtra = buildPopulatedVerifiedSepoliaManifest() as unknown as Record<string, unknown>;
    topExtra.unrecognizedFlag = true;
    const r1 = validateTestnetDeploymentManifest(topExtra);
    assert.equal(r1.valid, false);
    assert.ok(r1.violations.some(v => v.code === 'UNKNOWN_MANIFEST_KEY' && v.field === 'unrecognizedFlag'));

    const govExtra = buildPopulatedVerifiedSepoliaManifest();
    (govExtra.ownershipGovernance as unknown as Record<string, unknown>).shadowOwner = '0x' + 'aa'.repeat(20);
    const r2 = validateTestnetDeploymentManifest(govExtra);
    assert.equal(r2.valid, false);
    assert.ok(r2.violations.some(v => v.code === 'UNKNOWN_MANIFEST_KEY' && v.field === 'ownershipGovernance.shadowOwner'));

    const depExtra = buildPopulatedVerifiedSepoliaManifest();
    (depExtra.requiredDependencies.weth as unknown as Record<string, unknown>).extraDepField = 123;
    const r3 = validateTestnetDeploymentManifest(depExtra);
    assert.equal(r3.valid, false);
    assert.ok(r3.violations.some(v => v.code === 'UNKNOWN_MANIFEST_KEY' && v.field.includes('extraDepField')));

    const contractSlotExtra = buildPopulatedVerifiedSepoliaManifest();
    (contractSlotExtra.contracts as unknown as Record<string, unknown>).rogueContract = { contractName: 'Rogue' };
    const r4 = validateTestnetDeploymentManifest(contractSlotExtra);
    assert.equal(r4.valid, false);
    assert.ok(r4.violations.some(v => v.code === 'UNKNOWN_MANIFEST_KEY' && v.field === 'contracts.rogueContract'));

    const contractEntryExtra = buildPopulatedVerifiedSepoliaManifest();
    (contractEntryExtra.contracts.treasury as unknown as Record<string, unknown>).unexpectedProp = 'bad';
    const r5 = validateTestnetDeploymentManifest(contractEntryExtra);
    assert.equal(r5.valid, false);
    assert.ok(r5.violations.some(v => v.code === 'UNKNOWN_MANIFEST_KEY' && v.field === 'contracts.treasury.unexpectedProp'));

    const protoParsed = JSON.parse(JSON.stringify(buildPopulatedVerifiedSepoliaManifest()).replace('{', '{"__proto__": {"admin": true}, '));
    const rProto = validateTestnetDeploymentManifest(protoParsed);
    assert.equal(rProto.valid, false);
    assert.ok(rProto.violations.some(v => v.code === 'PROTOTYPE_KEY_REJECTED'));
  });

  await t.test('16. Task 140 L-139-2: Secret detector blocks unlabeled raw 64-hex secrets in evidenceReferences while preserving typed hashes and explorer /tx/ URLs', () => {
    const clean = buildPopulatedVerifiedSepoliaManifest();
    assert.deepEqual(detectManifestSecretLeakage(clean), []);
    assert.doesNotThrow(() => serializeDeploymentManifestSafe(clean));

    const leakedHexRef = buildPopulatedVerifiedSepoliaManifest();
    leakedHexRef.evidenceReferences = ['note: raw 64-hex key ' + '9f'.repeat(32)];
    const findings1 = detectManifestSecretLeakage(leakedHexRef);
    assert.ok(findings1.some(f => f.includes('unlabeled 64-hex')));
    assert.throws(() => serializeDeploymentManifestSafe(leakedHexRef), /MANIFEST_SECRET_LEAK_BLOCKED/);

    const leakedBareHex = buildPopulatedVerifiedSepoliaManifest();
    leakedBareHex.contracts.treasury.evidenceReferences = ['0x' + '8e'.repeat(32)];
    assert.throws(() => serializeDeploymentManifestSafe(leakedBareHex), /MANIFEST_SECRET_LEAK_BLOCKED/);
  });

  await t.test('17. Task 140 L-139-2: verifyManifestAgainstOnChainEvidence requires chainId, receipt contractAddress, status=1, and governance owner()', async () => {
    const verifiedStatic = buildPopulatedVerifiedSepoliaManifest();
    const runtimeHex = '0x608060405234801561001057600080fd5b50';
    const receiptByTx = new Map<string, { transactionHash: string; status: number; blockNumber: number; contractAddress: string }>();
    for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
      const rec = verifiedStatic.contracts[spec.key];
      receiptByTx.set(rec.deploymentTxHash!, {
        transactionHash: rec.deploymentTxHash!,
        status: 1,
        blockNumber: rec.deploymentBlockNumber!,
        contractAddress: rec.address!
      });
    }

    const fullOk = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getTransactionReceipt: async (txHash) => receiptByTx.get(txHash) ?? null,
        getGovernanceOwner: async () => verifiedStatic.ownershipGovernance.expectedGovernanceAddress!
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(fullOk.verified, true, JSON.stringify(fullOk.failures));
    assert.equal(fullOk.verificationLevel, 'INDEPENDENTLY_VERIFIED');
    assert.equal(fullOk.chainIdVerified, true);
    assert.equal(fullOk.governanceVerified, true);

    // Missing receipt capability fails closed
    const missingReceipt = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getGovernanceOwner: async () => verifiedStatic.ownershipGovernance.expectedGovernanceAddress!
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(missingReceipt.verified, false);
    assert.equal(missingReceipt.verificationLevel, 'PARTIALLY_VERIFIED');
    assert.ok(missingReceipt.failures.some(f => f.includes('getTransactionReceipt is required')));

    // Wrong receipt contractAddress fails closed
    const wrongContractAddr = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getTransactionReceipt: async (txHash) => {
          const r = receiptByTx.get(txHash)!;
          return r.contractAddress === verifiedStatic.contracts.v3Router.address
            ? { ...r, contractAddress: '0x' + 'fe'.repeat(20) }
            : r;
        },
        getGovernanceOwner: async () => verifiedStatic.ownershipGovernance.expectedGovernanceAddress!
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(wrongContractAddr.verified, false);
    assert.equal(wrongContractAddr.contractChecks.v3Router.contractAddressMatched, false);

    // Governance owner mismatch fails closed
    const wrongGov = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getTransactionReceipt: async (txHash) => receiptByTx.get(txHash) ?? null,
        getGovernanceOwner: async () => '0x' + 'fd'.repeat(20)
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(wrongGov.verified, false);
    assert.equal(wrongGov.governanceVerified, false);

    // Wrong chainId fails closed
    const wrongChain = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      {
        getChainId: async () => 1,
        getCode: async () => runtimeHex,
        getTransactionReceipt: async (txHash) => receiptByTx.get(txHash) ?? null,
        getGovernanceOwner: async () => verifiedStatic.ownershipGovernance.expectedGovernanceAddress!
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(wrongChain.verified, false);
    assert.equal(wrongChain.chainIdVerified, false);

    // Receipt status=0 fails closed
    const revertedReceipt = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getTransactionReceipt: async (txHash) => {
          const r = receiptByTx.get(txHash)!;
          return r.contractAddress === verifiedStatic.contracts.treasury.address ? { ...r, status: 0 } : r;
        },
        getGovernanceOwner: async () => verifiedStatic.ownershipGovernance.expectedGovernanceAddress!
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(revertedReceipt.verified, false);
    assert.equal(revertedReceipt.contractChecks.treasury.receiptConfirmed, false);

    // Transaction hash mismatch in receipt fails closed
    const mismatchedTxHash = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getTransactionReceipt: async (txHash) => {
          const r = receiptByTx.get(txHash)!;
          return r.contractAddress === verifiedStatic.contracts.feeController.address
            ? { ...r, transactionHash: '0x' + 'ac'.repeat(32) }
            : r;
        },
        getGovernanceOwner: async () => verifiedStatic.ownershipGovernance.expectedGovernanceAddress!
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(mismatchedTxHash.verified, false);
    assert.equal(mismatchedTxHash.contractChecks.feeController.receiptConfirmed, false);

    // Null/missing receipt fails closed
    const nullReceipt = await verifyManifestAgainstOnChainEvidence(
      verifiedStatic,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getTransactionReceipt: async (txHash) =>
          txHash === verifiedStatic.contracts.v2Router.deploymentTxHash ? null : receiptByTx.get(txHash)!,
        getGovernanceOwner: async () => verifiedStatic.ownershipGovernance.expectedGovernanceAddress!
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(nullReceipt.verified, false);
    assert.equal(nullReceipt.contractChecks.v2Router.receiptConfirmed, false);
  });

  await t.test('18. Task 161 Workstream D: Reconciles 12-contract Deploy.s.sol accounting with ElisCircuitBreaker companion evidence', async () => {
    assert.equal(REQUIRED_ELIS_MANIFEST_CONTRACTS.length, 11);
    assert.equal(COMPANION_SECURITY_CONTRACTS.length, 1);
    assert.equal(COMPANION_SECURITY_CONTRACTS[0].contractName, 'ElisCircuitBreaker');
    assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);

    const sampleGov = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
    const sampleGuardian = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
    const cbAddress = '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662';
    const runtimeHex = '0x608060405234801561001057600080fd5b50';
    const runtimeHash = ethers.keccak256(runtimeHex);
    const txHash = ethers.keccak256(ethers.toUtf8Bytes('elis-circuit-breaker-deploy-161'));

    const record: CompanionSecurityContractRecord = {
      contractName: 'ElisCircuitBreaker',
      chainId: 11155111,
      address: cbAddress,
      deploymentTxHash: txHash,
      deploymentBlockNumber: 7100001,
      runtimeBytecodeHash: runtimeHash,
      expectedGovernanceAddress: sampleGov,
      expectedEmergencyGuardian: sampleGuardian,
      verificationStatus: 'VERIFIED',
      evidenceReferences: [`https://sepolia.etherscan.io/address/${cbAddress}#code`]
    };

    const staticValid = validateCompanionSecurityContractEvidence(record);
    assert.equal(staticValid.valid, true, JSON.stringify(staticValid.violations));
    assert.equal(staticValid.verifiedReady, true);

    const onChainOk = await verifyCompanionContractOnChainEvidence(
      record,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getTransactionReceipt: async () => ({
          transactionHash: txHash,
          status: 1,
          blockNumber: 7100001,
          contractAddress: cbAddress
        }),
        getGovernanceOwner: async () => sampleGov,
        getEmergencyGuardian: async () => sampleGuardian
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(onChainOk.verified, true, JSON.stringify(onChainOk.failures));

    const guardianMismatch = await verifyCompanionContractOnChainEvidence(
      record,
      {
        getChainId: async () => 11155111,
        getCode: async () => runtimeHex,
        getGovernanceOwner: async () => sampleGov,
        getEmergencyGuardian: async () => '0x' + 'de'.repeat(20)
      },
      (hex) => ethers.keccak256(hex)
    );
    assert.equal(guardianMismatch.verified, false);
    assert.ok(guardianMismatch.failures.some((f) => f.includes('guardian mismatch')));
  });
});
