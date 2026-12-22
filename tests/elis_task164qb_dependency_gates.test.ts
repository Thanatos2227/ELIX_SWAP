import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  ACROSS_V3_SPOKE_POOLS,
  ANVIL_DEFAULT_EOA_ADDRESSES,
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  PERMIT2_CANONICAL_ADDRESS,
  PERMIT2_SUPPORTED_CHAINS,
  REQUIRED_ELIS_MANIFEST_CONTRACTS,
  SEPOLIA_DEPLOYMENT_REQUIRED_DEPENDENCY_KEYS,
  SEPOLIA_OPTIONAL_DEPENDENCY_KEYS,
  createEmptyTestnetManifest,
  getPermit2Address,
  isPermit2Supported,
  validateBoundOnChainManifestEvidence,
  validatePermit2ChainDependency,
  validateSepoliaDeploymentReadiness,
  validateTestnetDeploymentManifest,
  verifyBootstrapHandoffOnChainEvidence,
  verifyCompanionContractOnChainEvidence,
  verifyManifestAgainstOnChainEvidence,
  type CompanionSecurityContractRecord,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import {
  CURATED_TESTNET_NETWORK_INVENTORY,
  ELIS_NETWORK_PROFILES,
  ELIS_TESTNET_CHAINS,
  defaultAuthoritativeNetworkRegistry,
  enforceCuratedTestnetExecutionPolicy
} from '../packages/chains/src';
import { validateCrossRegistryTestnetConsistency } from '../scripts/validate-networks';
import { runControlledCompositeTestnetExecution } from '../scripts/execute-controlled-composite-testnet';

const REPO_ROOT = path.resolve(__dirname, '..');
const GOV_ADDR = '0xa100000000000000000000000000000000000001';
const GUARDIAN_ADDR = '0xa100000000000000000000000000000000000002';
const DEPLOYER_ADDR = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';
const WETH_SEPOLIA = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const USDC_SEPOLIA = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const ACROSS_SEPOLIA = ACROSS_V3_SPOKE_POOLS[11155111];

async function buildVerifiedSepoliaBundle(
  overrideDeps?: TestnetDeploymentManifest['requiredDependencies'],
  options?: { wrongWethBytecode?: boolean; omitDependencyCheckKey?: string }
) {
  const sampleBytecode = '0x608060405234801561001057600080fd5b50';
  const sampleHash = ethers.keccak256(sampleBytecode);
  const deps: TestnetDeploymentManifest['requiredDependencies'] = overrideDeps ?? {
    weth: {
      dependencyName: 'Wrapped Ether (Sepolia)',
      address: WETH_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'chains.data.ts:sepolia.defaultTokens[WETH]',
      bytecodeVerified: true
    },
    usdc: {
      dependencyName: 'USD Coin (Sepolia)',
      address: USDC_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'chains.data.ts:sepolia.defaultTokens[USDC]',
      bytecodeVerified: true
    },
    acrossV3SpokePool: {
      dependencyName: 'Across V3 SpokePool (Sepolia)',
      address: ACROSS_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'protocols/across.ts:ACROSS_V3_SPOKE_POOLS[11155111]',
      bytecodeVerified: true
    },
    permit2: {
      dependencyName: 'Permit2 (Sepolia)',
      address: null,
      requiredForExecution: false,
      sourceConfigRef: 'protocols/permit2.ts (Sepolia 11155111 optional/disabled; Deploy.s.sol defaults _permit2 to address(0))',
      bytecodeVerified: false
    }
  };

  const manifest = createEmptyTestnetManifest({
    networkId: 'sepolia',
    chainId: 11155111,
    compilerVersion: '0.8.24',
    requiredDependencies: deps
  });
  manifest.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
  manifest.deploymentTimestamp = new Date().toISOString();
  manifest.verificationStatus = 'VERIFIED';
  manifest.evidenceReferences = [`https://sepolia.etherscan.io/tx/0x${'1a'.repeat(32)}`];
  manifest.ownershipGovernance = {
    expectedGovernanceAddress: GOV_ADDR,
    observedGovernanceOwner: GOV_ADDR,
    pendingGovernanceAddress: null,
    emergencyPauseGuardian: GUARDIAN_ADDR,
    ownershipVerified: true,
    ownershipEvidenceRef: `eth_call:governance()==${GOV_ADDR}`
  };

  const receiptMap = new Map<string, { transactionHash: string; to?: string | null; contractAddress: string; blockNumber: number; status: number; chainId: number; logs: any[] }>();
  const govTransferredTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));

  REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
    const addr = ethers.getAddress(
      '0x' + ethers.keccak256(ethers.toUtf8Bytes(`164qb-sepolia-${spec.key}-${idx}`)).slice(2, 42)
    );
    const txHash = ethers.keccak256(ethers.toUtf8Bytes(`164qb-sepolia-tx-${spec.key}-${idx}`));
    const blockNum = 7600001 + idx;
    manifest.contracts[spec.key] = {
      contractName: spec.contractName,
      address: addr,
      deploymentTxHash: txHash,
      deploymentBlockNumber: blockNum,
      runtimeBytecodeHash: sampleHash,
      verificationStatus: 'VERIFIED',
      evidenceReferences: [`https://sepolia.etherscan.io/tx/${txHash}`]
    };
    receiptMap.set(txHash.toLowerCase(), {
      transactionHash: txHash,
      contractAddress: addr,
      blockNumber: blockNum,
      status: 1,
      chainId: 11155111,
      logs: []
    });
  });

  const compAddr = ethers.getAddress(
    '0x' + ethers.keccak256(ethers.toUtf8Bytes('164qb-sepolia-companion')).slice(2, 42)
  );
  const compTx = ethers.keccak256(ethers.toUtf8Bytes('164qb-sepolia-companion-tx'));
  const companion: CompanionSecurityContractRecord = {
    contractName: 'ElisCircuitBreaker',
    chainId: 11155111,
    address: compAddr,
    deploymentTxHash: compTx,
    deploymentBlockNumber: 7600099,
    runtimeBytecodeHash: sampleHash,
    expectedGovernanceAddress: GOV_ADDR,
    expectedEmergencyGuardian: GUARDIAN_ADDR,
    verificationStatus: 'VERIFIED',
    evidenceReferences: [`https://sepolia.etherscan.io/tx/${compTx}`]
  };
  receiptMap.set(compTx.toLowerCase(), {
    transactionHash: compTx,
    contractAddress: compAddr,
    blockNumber: 7600099,
    status: 1,
    chainId: 11155111,
    logs: []
  });

  const handoffTxHash = ethers.keccak256(ethers.toUtf8Bytes('164qb-sepolia-handoff'));
  const feeHandoffTxHash = ethers.keccak256(ethers.toUtf8Bytes('164qb-sepolia-fee-handoff'));
  receiptMap.set(handoffTxHash.toLowerCase(), {
    transactionHash: handoffTxHash,
    to: manifest.contracts.treasury.address!,
    contractAddress: manifest.contracts.treasury.address!,
    blockNumber: 7600150,
    status: 1,
    chainId: 11155111,
    logs: [
      {
        address: manifest.contracts.treasury.address!,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER_ADDR, 32), ethers.zeroPadValue(GOV_ADDR, 32)]
      }
    ]
  });
  receiptMap.set(feeHandoffTxHash.toLowerCase(), {
    transactionHash: feeHandoffTxHash,
    to: manifest.contracts.feeController.address!,
    contractAddress: manifest.contracts.feeController.address!,
    blockNumber: 7600151,
    status: 1,
    chainId: 11155111,
    logs: [
      {
        address: manifest.contracts.feeController.address!,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER_ADDR, 32), ethers.zeroPadValue(GOV_ADDR, 32)]
      }
    ]
  });

  const reader = {
    getChainId: async () => 11155111,
    getCode: async (addr: string) => {
      if (options?.wrongWethBytecode && addr.toLowerCase() === WETH_SEPOLIA.toLowerCase()) {
        return '0x';
      }
      return sampleBytecode;
    },
    getTransactionReceipt: async (hash: string) => receiptMap.get(hash.toLowerCase()) ?? null,
    getTransaction: async (hash: string) => {
      const rec = receiptMap.get(hash.toLowerCase());
      if (!rec) return null;
      return {
        hash: rec.transactionHash,
        to: rec.to ?? manifest.contracts.treasury.address!,
        data: '0x238efcbc',
        chainId: rec.chainId ?? 11155111,
        blockNumber: rec.blockNumber
      };
    },
    getGovernanceOwner: async () => GOV_ADDR,
    getEmergencyGuardian: async () => GUARDIAN_ADDR
  };

  const onChainEvidence = await verifyManifestAgainstOnChainEvidence(manifest, reader, ethers.keccak256);
  if (options?.omitDependencyCheckKey && onChainEvidence.dependencyChecks) {
    delete onChainEvidence.dependencyChecks[options.omitDependencyCheckKey];
  }
  const companionOnChainEvidence = await verifyCompanionContractOnChainEvidence(companion, reader, ethers.keccak256);
  const bootstrapHandoff = {
    bootstrapDeployer: DEPLOYER_ADDR,
    handoffTargetGovernance: GOV_ADDR,
    handoffStatus: 'VERIFIED' as const,
    handoffTxHash: null,
    handoffReceiptVerified: true,
    handoffTransactions: [
      {
        targetKey: 'treasury' as const,
        targetContractAddress: manifest.contracts.treasury.address!,
        handoffTxHash,
        handoffTargetGovernance: GOV_ADDR,
        handoffBlockNumber: 7600150,
        chainId: 11155111
      },
      {
        targetKey: 'feeController' as const,
        targetContractAddress: manifest.contracts.feeController.address!,
        handoffTxHash: feeHandoffTxHash,
        handoffTargetGovernance: GOV_ADDR,
        handoffBlockNumber: 7600151,
        chainId: 11155111
      }
    ]
  };
  const onChainHandoffEvidence = await verifyBootstrapHandoffOnChainEvidence(
    {
      bootstrapHandoff,
      expectedChainId: 11155111,
      expectedGovernanceMultisig: GOV_ADDR,
      targetContractAddresses: [manifest.contracts.treasury.address!, manifest.contracts.feeController.address!]
    },
    reader
  );

  return {
    manifest,
    companion,
    onChainEvidence,
    companionOnChainEvidence,
    bootstrapHandoff,
    onChainHandoffEvidence
  };
}

describe('TASK 164Q-B — Chain-Specific & Feature-Scoped Dependency Gates', () => {
  it('1. Sepolia deployment readiness succeeds without Permit2 when WETH, USDC, Across, 12 contracts, governance, and handoff are verified', async () => {
    assert.deepEqual([...SEPOLIA_DEPLOYMENT_REQUIRED_DEPENDENCY_KEYS], ['weth']);
    assert.deepEqual([...SEPOLIA_OPTIONAL_DEPENDENCY_KEYS], ['permit2']);

    const b = await buildVerifiedSepoliaBundle();
    assert.equal(b.onChainEvidence.verified, true, JSON.stringify(b.onChainEvidence.failures));
    assert.equal(b.companionOnChainEvidence.verified, true);
    assert.equal(b.onChainHandoffEvidence.verified, true);

    const readiness = validateSepoliaDeploymentReadiness({
      manifest: b.manifest,
      companionCircuitBreaker: b.companion,
      onChainEvidence: b.onChainEvidence,
      companionOnChainEvidence: b.companionOnChainEvidence,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: b.bootstrapHandoff,
      onChainHandoffEvidence: b.onChainHandoffEvidence
    });
    assert.equal(readiness.ready, true, JSON.stringify(readiness.violations));
    assert.equal(readiness.verifiedContractTargets, DEPLOY_SCRIPT_TOTAL_CONTRACTS);
  });

  it('2. Explicitly configured Permit2 passes on supported chains (Mainnet/Arb/Base) and fails closed on unsupported chains (Sepolia)', async () => {
    for (const chainId of [1, 10, 56, 137, 8453, 42161, 43114]) {
      assert.equal(isPermit2Supported(chainId), true);
      assert.equal(getPermit2Address(chainId), PERMIT2_CANONICAL_ADDRESS);
      const validRes = validatePermit2ChainDependency(chainId, PERMIT2_CANONICAL_ADDRESS);
      assert.equal(validRes.supported, true);
      assert.equal(validRes.verifiedAddress, PERMIT2_CANONICAL_ADDRESS);

      const wrongRes = validatePermit2ChainDependency(chainId, WETH_SEPOLIA);
      assert.equal(wrongRes.supported, false);
    }

    // Unsupported chain: explicit address OR requiredForExecution=true fails closed in both manifest and readiness validators
    assert.equal(PERMIT2_SUPPORTED_CHAINS.has(11155111), false);
    const explicitAddrBundle = await buildVerifiedSepoliaBundle({
      weth: { dependencyName: 'WETH', address: WETH_SEPOLIA, requiredForExecution: true, sourceConfigRef: 'chains.data.ts', bytecodeVerified: true },
      usdc: { dependencyName: 'USDC', address: USDC_SEPOLIA, requiredForExecution: true, sourceConfigRef: 'chains.data.ts', bytecodeVerified: true },
      acrossV3SpokePool: { dependencyName: 'Across', address: ACROSS_SEPOLIA, requiredForExecution: true, sourceConfigRef: 'across.ts', bytecodeVerified: true },
      permit2: { dependencyName: 'Permit2', address: PERMIT2_CANONICAL_ADDRESS, requiredForExecution: true, sourceConfigRef: 'permit2.ts', bytecodeVerified: true }
    });
    const manifestRes = validateTestnetDeploymentManifest(explicitAddrBundle.manifest);
    assert.equal(manifestRes.valid, false);
    assert.ok(manifestRes.violations.some((v) => v.code === 'UNSUPPORTED_PERMIT2_CHAIN'));

    const readinessRes = validateSepoliaDeploymentReadiness({
      manifest: explicitAddrBundle.manifest,
      companionCircuitBreaker: explicitAddrBundle.companion,
      onChainEvidence: explicitAddrBundle.onChainEvidence,
      companionOnChainEvidence: explicitAddrBundle.companionOnChainEvidence,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: explicitAddrBundle.bootstrapHandoff,
      onChainHandoffEvidence: explicitAddrBundle.onChainHandoffEvidence
    });
    assert.equal(readinessRes.ready, false);
    assert.ok(readinessRes.violations.some((v) => v.code === 'UNSUPPORTED_PERMIT2_CHAIN'));
  });

  it('3. Missing deployment-mandatory WETH is always rejected, even when optional/execution features are disabled', async () => {
    const missingWeth = await buildVerifiedSepoliaBundle({
      usdc: { dependencyName: 'USDC', address: null, requiredForExecution: false, sourceConfigRef: 'chains.data.ts', bytecodeVerified: false },
      acrossV3SpokePool: { dependencyName: 'Across', address: null, requiredForExecution: false, sourceConfigRef: 'across.ts', bytecodeVerified: false },
      permit2: { dependencyName: 'Permit2', address: null, requiredForExecution: false, sourceConfigRef: 'permit2.ts', bytecodeVerified: false }
    });
    const res = validateSepoliaDeploymentReadiness({
      manifest: missingWeth.manifest,
      companionCircuitBreaker: missingWeth.companion,
      onChainEvidence: missingWeth.onChainEvidence,
      companionOnChainEvidence: missingWeth.companionOnChainEvidence,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: missingWeth.bootstrapHandoff,
      onChainHandoffEvidence: missingWeth.onChainHandoffEvidence,
      features: { swap: false, crossChain: false, permit2: false }
    });
    assert.equal(res.ready, false);
    assert.ok(res.violations.some((v) => v.code === 'MISSING_SEPOLIA_DEPENDENCY' && v.field === 'requiredDependencies.weth'));
  });

  it('4. Missing swap/bridge feature dependencies fail closed when enabled, and are optional only when their feature is disabled', async () => {
    // Missing Across SpokePool rejects cross-chain-enabled readiness
    const noAcross = await buildVerifiedSepoliaBundle({
      weth: { dependencyName: 'WETH', address: WETH_SEPOLIA, requiredForExecution: true, sourceConfigRef: 'chains.data.ts', bytecodeVerified: true },
      usdc: { dependencyName: 'USDC', address: USDC_SEPOLIA, requiredForExecution: true, sourceConfigRef: 'chains.data.ts', bytecodeVerified: true },
      acrossV3SpokePool: { dependencyName: 'Across', address: null, requiredForExecution: false, sourceConfigRef: 'across.ts', bytecodeVerified: false },
      permit2: { dependencyName: 'Permit2', address: null, requiredForExecution: false, sourceConfigRef: 'permit2.ts', bytecodeVerified: false }
    });

    const crossChainEnabledRes = validateSepoliaDeploymentReadiness({
      manifest: noAcross.manifest,
      companionCircuitBreaker: noAcross.companion,
      onChainEvidence: noAcross.onChainEvidence,
      companionOnChainEvidence: noAcross.companionOnChainEvidence,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: noAcross.bootstrapHandoff,
      onChainHandoffEvidence: noAcross.onChainHandoffEvidence,
      features: { swap: true, crossChain: true, permit2: false }
    });
    assert.equal(crossChainEnabledRes.ready, false);
    assert.ok(crossChainEnabledRes.violations.some((v) => v.field.includes('acrossV3SpokePool')));

    // Swap-only mode (crossChain disabled) allows absent Across while still enforcing WETH + USDC
    const swapOnlyRes = validateSepoliaDeploymentReadiness({
      manifest: noAcross.manifest,
      companionCircuitBreaker: noAcross.companion,
      onChainEvidence: noAcross.onChainEvidence,
      companionOnChainEvidence: noAcross.companionOnChainEvidence,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: noAcross.bootstrapHandoff,
      onChainHandoffEvidence: noAcross.onChainHandoffEvidence,
      features: { swap: true, crossChain: false, permit2: false }
    });
    assert.equal(swapOnlyRes.ready, true, JSON.stringify(swapOnlyRes.violations));

    // Requesting optional Permit2 on Sepolia fails closed
    const permit2RequestedRes = validateSepoliaDeploymentReadiness({
      manifest: noAcross.manifest,
      companionCircuitBreaker: noAcross.companion,
      onChainEvidence: noAcross.onChainEvidence,
      companionOnChainEvidence: noAcross.companionOnChainEvidence,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: noAcross.bootstrapHandoff,
      onChainHandoffEvidence: noAcross.onChainHandoffEvidence,
      features: { swap: true, crossChain: false, permit2: true }
    });
    assert.equal(permit2RequestedRes.ready, false);
    assert.ok(permit2RequestedRes.violations.some((v) => v.code === 'UNSUPPORTED_PERMIT2_CHAIN'));
  });

  it('5. Incorrect/missing on-chain dependency bytecode fails closed (no fabricated verification)', async () => {
    const emptyWethCode = await buildVerifiedSepoliaBundle(undefined, { wrongWethBytecode: true });
    assert.equal(emptyWethCode.onChainEvidence.verified, false);
    assert.equal(emptyWethCode.onChainEvidence.dependencyChecks?.weth?.bytecodePresent, false);

    const boundRes = validateBoundOnChainManifestEvidence({
      manifest: emptyWethCode.manifest,
      onChainEvidence: emptyWethCode.onChainEvidence,
      expectedChainId: 11155111,
      companionCircuitBreaker: emptyWethCode.companion,
      companionOnChainEvidence: emptyWethCode.companionOnChainEvidence
    });
    assert.equal(boundRes.valid, false);
    assert.ok(boundRes.violations.some((v) => v.code === 'ONCHAIN_DEPENDENCY_NOT_VERIFIED' && v.field.includes('weth')));
  });

  it('6. Checked-in manifests have zero fabricated Permit2 data and cross-registry rejects disabled/required contradictions', () => {
    const manifestsByChain = new Map<number, TestnetDeploymentManifest>();
    for (const [chainIdStr] of [['11155111'], ['421614'], ['84532'], ['11155420'], ['80002']]) {
      const m = JSON.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'testnets', `${chainIdStr}.manifest.json`), 'utf8')
      ) as TestnetDeploymentManifest;
      assert.equal(m.verificationStatus, 'NOT_DEPLOYED');
      assert.equal(m.requiredDependencies.permit2.address, null);
      assert.equal(m.requiredDependencies.permit2.requiredForExecution, false);
      assert.equal(m.requiredDependencies.permit2.bytecodeVerified, false);
      manifestsByChain.set(Number(chainIdStr), m);
    }

    const cleanCross = validateCrossRegistryTestnetConsistency({
      authoritativeNetworks: defaultAuthoritativeNetworkRegistry.getNetworks(),
      legacyTestnetChains: ELIS_TESTNET_CHAINS,
      networkProfiles: ELIS_NETWORK_PROFILES,
      curatedInventory: CURATED_TESTNET_NETWORK_INVENTORY,
      manifestsByChainId: manifestsByChain
    });
    assert.equal(cleanCross.length, 0, JSON.stringify(cleanCross));

    // Spoofing Sepolia manifest permit2.requiredForExecution=true while capability=false must fail cross-registry parity
    const tampered = new Map(manifestsByChain);
    const sepCopy = JSON.parse(JSON.stringify(manifestsByChain.get(11155111)!)) as TestnetDeploymentManifest;
    sepCopy.requiredDependencies.permit2.requiredForExecution = true;
    tampered.set(11155111, sepCopy);

    const badCross = validateCrossRegistryTestnetConsistency({
      authoritativeNetworks: defaultAuthoritativeNetworkRegistry.getNetworks(),
      legacyTestnetChains: ELIS_TESTNET_CHAINS,
      networkProfiles: ELIS_NETWORK_PROFILES,
      curatedInventory: CURATED_TESTNET_NETWORK_INVENTORY,
      manifestsByChainId: tampered
    });
    assert.ok(badCross.some((e) => e.chainId === 11155111 && e.issue.includes('requiredDependencies.permit2')));
  });

  it('7. Unrelated governance, Anvil, RPC, and signer blockers remain fail-closed when Permit2 is optional, and hasOnlySepoliaPermit2Gap is retired', async () => {
    const compositeSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts', 'execute-controlled-composite-testnet.ts'),
      'utf8'
    );
    assert.equal(compositeSrc.includes('hasOnlySepoliaPermit2Gap'), false);
    assert.equal(compositeSrc.includes('isUnitTestHarnessWithFullBoundEvidence'), false);

    const b = await buildVerifiedSepoliaBundle();
    // Anvil deployer must still fail closed even when Permit2 is properly optional
    const anvilBlocked = validateSepoliaDeploymentReadiness({
      manifest: b.manifest,
      companionCircuitBreaker: b.companion,
      onChainEvidence: b.onChainEvidence,
      companionOnChainEvidence: b.companionOnChainEvidence,
      deployerAddress: ANVIL_DEFAULT_EOA_ADDRESSES[0],
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: b.bootstrapHandoff,
      onChainHandoffEvidence: b.onChainHandoffEvidence
    });
    assert.equal(anvilBlocked.ready, false);
    assert.ok(anvilBlocked.violations.some((v) => v.code === 'ANVIL_DEPLOYER_PROHIBITED'));

    // EnforceCuratedTestnetExecutionPolicy PREFLIGHT passes validation with optional Permit2 & verified evidence, while LIVE_TESTNET fails on missing RPCs
    const cleanRpcEnv = {
      ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
      ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy',
      ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.infura.io/v3/b',
      ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'infura',
      ELIS_RPC_SEPOLIA_BROADCAST: 'https://rpc.quiknode.pro/c',
      ELIS_RPC_SEPOLIA_BROADCAST_OPERATOR: 'quicknode'
    };
    const policyOk = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'PREFLIGHT',
      manifest: b.manifest,
      companionCircuitBreaker: b.companion,
      onChainEvidence: b.onChainEvidence,
      companionOnChainEvidence: b.companionOnChainEvidence,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: b.bootstrapHandoff,
      onChainHandoffEvidence: b.onChainHandoffEvidence,
      requireManifestReadyForBroadcast: true,
      requireIndependentOnChainVerification: true,
      env: cleanRpcEnv
    });
    assert.equal(policyOk.allowed, true, JSON.stringify(policyOk.violations));
    assert.equal(policyOk.manifestReady, true);
    assert.equal(policyOk.broadcastEligible, false);

    // Composite runner rejects missing broadcast RPC / unverified evidence without any harness bypass
    const blockedComposite = await runControlledCompositeTestnetExecution({
      executionMode: 'LIVE_TESTNET',
      env: {},
      suppressLogs: true,
      liveExecutionAdapter: {
        sendSwapTransaction: async () => { throw new Error('must never run when RPC/manifest invalid'); }
      }
    });
    assert.equal(blockedComposite.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
  });
});
