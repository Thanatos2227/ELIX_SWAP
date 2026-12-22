import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  COMPANION_SECURITY_CONTRACTS,
  DEPLOY_SCRIPT_CONTRACT_MAPPINGS,
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  ELIS_DEPLOYMENTS,
  GOVERNED_CORE_CONTRACT_ROLES,
  GOVERNED_CORE_MANIFEST_KEYS,
  REQUIRED_ELIS_MANIFEST_CONTRACTS,
  createEmptyCompanionCircuitBreakerRecord,
  createEmptyTestnetManifest,
  getElisDeployment,
  isElisDeployed,
  parseFoundryBroadcastArtifact,
  reconcileDeploymentCaptureWithRpc,
  serializeCompanionSecurityRecordSafe,
  serializeDeploymentManifestSafe,
  validateSepoliaDeploymentReadiness,
  verifyManifestAgainstOnChainEvidence,
  type CompanionSecurityContractRecord,
  type ContractGovernanceRoleMethod,
  type OnChainManifestReader,
  type OnChainManifestReceipt,
  type RequiredDependencyAddressRecord,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import {
  defaultJournalPathForManifest,
  persistDeploymentManifestPairAtomic,
  recoverInterruptedDeploymentPersistence,
  replaceFileWindowsSafe,
  type PersistenceStageName
} from '../scripts/deployment-persistence';
import { executeDeploymentEvidenceCaptureWorkflow } from '../scripts/reconcile-sepolia-deployment';
import { loadProtocolDeploymentConfigFromVerifiedManifests } from '../scripts/generate-safe-multisig-txs';

const REPO_ROOT = path.resolve(__dirname, '..');
const SEPOLIA_CHAIN_ID = 11155111;
const SOURCE_COMMIT = '6bc0685e7fcaa897e7392c07183f09ceacdf8898';

function deriveAddr(label: string): string {
  return ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(label)).slice(2, 42));
}

const GOV_SAFE = deriveAddr('164al-gov-safe');
const GUARDIAN = deriveAddr('164al-emergency-guardian');
const DEPLOYER = deriveAddr('164al-deployer');
const WETH_SEPOLIA = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const USDC_SEPOLIA = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const ACROSS_SPOKE_SEPOLIA = '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662';

const DEFAULT_BYTECODE = '0x6080604052348015600f57600080fd5b50603f80601d6000396000f3fe';

function buildSepoliaDeps(bytecodeVerified = false): Record<string, RequiredDependencyAddressRecord> {
  return {
    weth: {
      dependencyName: 'Wrapped Ether (Sepolia)',
      address: WETH_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'chains.data.ts',
      bytecodeVerified
    },
    usdc: {
      dependencyName: 'USD Coin (Sepolia)',
      address: USDC_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'chains.data.ts',
      bytecodeVerified
    },
    acrossV3SpokePool: {
      dependencyName: 'Across V3 SpokePool (Sepolia)',
      address: ACROSS_SPOKE_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'protocols/across.ts',
      bytecodeVerified
    },
    permit2: {
      dependencyName: 'Permit2 (Sepolia)',
      address: null,
      requiredForExecution: false,
      sourceConfigRef: 'protocols/permit2.ts',
      bytecodeVerified: false
    }
  };
}

function makeFoundryBroadcastFixture(seed = 'run-1', dualHandoff = true) {
  const transactions: any[] = [];
  const receipts: any[] = [];
  const bytecodeByAddr = new Map<string, string>();
  const addrByKey = new Map<string, string>();
  const receiptByHash = new Map<string, OnChainManifestReceipt>();
  const contractNameByAddr = new Map<string, string>();

  DEPLOY_SCRIPT_CONTRACT_MAPPINGS.forEach((spec, idx) => {
    const addr = deriveAddr(`164al-${seed}-${spec.contractName}-${idx}`);
    const txHash = ethers.keccak256(ethers.toUtf8Bytes(`164al-tx-${seed}-${spec.contractName}`));
    const blockNumber = 7800000 + idx;
    const code = `${DEFAULT_BYTECODE}${idx.toString(16).padStart(2, '0')}ff`;
    addrByKey.set(spec.manifestKey, addr);
    contractNameByAddr.set(addr.toLowerCase(), spec.contractName);
    bytecodeByAddr.set(addr.toLowerCase(), code);

    transactions.push({
      hash: txHash,
      transactionType: 'CREATE',
      contractName: spec.contractName,
      contractAddress: addr,
      function: null,
      arguments: [],
      transaction: {
        from: DEPLOYER,
        to: null,
        gas: '0x200000',
        value: '0x0',
        chainId: `0x${SEPOLIA_CHAIN_ID.toString(16)}`
      }
    });

    const receiptEntry = {
      transactionHash: txHash,
      blockNumber: `0x${blockNumber.toString(16)}`,
      status: '0x1',
      contractAddress: addr,
      logs: []
    };
    receipts.push(receiptEntry);
    receiptByHash.set(txHash.toLowerCase(), {
      transactionHash: txHash,
      blockNumber,
      status: 1,
      contractAddress: addr,
      logs: []
    });
  });

  // Add realistic post-deploy setFeeCollector & transferGovernance CALL txs matching Deploy.s.sol
  const treasuryAddr = addrByKey.get('treasury')!;
  const feeControllerAddr = addrByKey.get('feeController')!;
  const govTransferredTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));
  const handoffTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164al-handoff-${seed}`));
  const feeHandoffTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164al-fee-handoff-${seed}`));
  const handoffBlock = 7800050;

  transactions.push({
    hash: handoffTxHash,
    transactionType: 'CALL',
    contractName: 'ElisTreasury',
    contractAddress: treasuryAddr,
    function: 'transferGovernance(address)',
    arguments: [GOV_SAFE],
    transaction: {
      from: DEPLOYER,
      to: treasuryAddr,
      chainId: `0x${SEPOLIA_CHAIN_ID.toString(16)}`
    }
  });
  if (dualHandoff) {
    transactions.push({
      hash: feeHandoffTxHash,
      transactionType: 'CALL',
      contractName: 'ElisFeeController',
      contractAddress: feeControllerAddr,
      function: 'transferGovernance(address)',
      arguments: [GOV_SAFE],
      transaction: {
        from: DEPLOYER,
        to: feeControllerAddr,
        chainId: `0x${SEPOLIA_CHAIN_ID.toString(16)}`
      }
    });
  }
  receipts.push({
    transactionHash: handoffTxHash,
    blockNumber: `0x${handoffBlock.toString(16)}`,
    status: '0x1',
    to: treasuryAddr,
    contractAddress: null,
    logs: []
  });
  if (dualHandoff) {
    receipts.push({
      transactionHash: feeHandoffTxHash,
      blockNumber: `0x${(handoffBlock + 1).toString(16)}`,
      status: '0x1',
      to: feeControllerAddr,
      contractAddress: null,
      logs: []
    });
  }
  receiptByHash.set(handoffTxHash.toLowerCase(), {
    transactionHash: handoffTxHash,
    blockNumber: handoffBlock,
    status: 1,
    to: treasuryAddr,
    contractAddress: treasuryAddr,
    logs: [
      {
        address: treasuryAddr,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)]
      }
    ]
  });
  receiptByHash.set(feeHandoffTxHash.toLowerCase(), {
    transactionHash: feeHandoffTxHash,
    blockNumber: handoffBlock + 1,
    status: 1,
    to: feeControllerAddr,
    contractAddress: feeControllerAddr,
    logs: [
      {
        address: feeControllerAddr,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)]
      }
    ]
  });

  const artifact = {
    transactions,
    receipts,
    libraries: [],
    pending: [],
    returns: {},
    timestamp: 1797600000,
    chain: SEPOLIA_CHAIN_ID,
    commit: SOURCE_COMMIT
  };

  const roleCallsObserved: Array<{ address: string; roleMethod: ContractGovernanceRoleMethod }> = [];
  const rpcReader: OnChainManifestReader & {
    getEmergencyGuardian: (address: string) => Promise<string | null>;
  } = {
    getChainId: async () => SEPOLIA_CHAIN_ID,
    getCode: async (address: string) => {
      const lower = address.toLowerCase();
      if (lower === WETH_SEPOLIA.toLowerCase() || lower === USDC_SEPOLIA.toLowerCase() || lower === ACROSS_SPOKE_SEPOLIA.toLowerCase()) {
        return DEFAULT_BYTECODE;
      }
      return bytecodeByAddr.get(lower) ?? '0x';
    },
    getTransactionReceipt: async (hash: string) => receiptByHash.get(hash.toLowerCase()) ?? null,
    getTransaction: async (hash: string) => {
      const rec = receiptByHash.get(hash.toLowerCase());
      if (!rec) return null;
      return {
        hash: rec.transactionHash ?? hash,
        to: rec.to ?? null,
        data: '0x238efcbc',
        chainId: SEPOLIA_CHAIN_ID,
        blockNumber: rec.blockNumber
      };
    },
    getGovernanceOwner: async () => GOV_SAFE,
    getContractGovernanceRole: async (address: string, roleMethod: ContractGovernanceRoleMethod) => {
      roleCallsObserved.push({ address, roleMethod });
      return GOV_SAFE;
    },
    getEmergencyGuardian: async () => GUARDIAN
  };

  return {
    artifact,
    rpcReader,
    roleCallsObserved,
    addrByKey,
    bytecodeByAddr,
    receiptByHash,
    handoffTxHash,
    feeHandoffTxHash,
    bootstrapHandoff: {
      bootstrapDeployer: DEPLOYER,
      handoffTargetGovernance: GOV_SAFE,
      handoffStatus: 'VERIFIED' as const,
      handoffTxHash: null,
      handoffReceiptVerified: true,
      handoffTransactions: [
        {
          targetKey: 'treasury' as const,
          targetContractAddress: treasuryAddr,
          handoffTxHash,
          handoffTargetGovernance: GOV_SAFE,
          handoffBlockNumber: handoffBlock,
          chainId: SEPOLIA_CHAIN_ID
        },
        {
          targetKey: 'feeController' as const,
          targetContractAddress: feeControllerAddr,
          handoffTxHash: feeHandoffTxHash,
          handoffTargetGovernance: GOV_SAFE,
          handoffBlockNumber: handoffBlock + 1,
          chainId: SEPOLIA_CHAIN_ID
        }
      ]
    }
  };
}

describe('TASK 164AL — Deployment Evidence Capture, Reconciliation & Atomic Persistence Suite', () => {
  it('1, 16 & F-164AK-6: Enforces 12-contract bijection, ElisRouter log parity, Sepolia registry slot, and parses hex Foundry run-latest.json', () => {
    assert.equal(DEPLOY_SCRIPT_CONTRACT_MAPPINGS.length, 12);
    assert.equal(REQUIRED_ELIS_MANIFEST_CONTRACTS.length + COMPANION_SECURITY_CONTRACTS.length, DEPLOY_SCRIPT_TOTAL_CONTRACTS);
    assert.equal(GOVERNED_CORE_CONTRACT_ROLES.v1Factory, 'feeToSetter');
    assert.equal(GOVERNED_CORE_CONTRACT_ROLES.v3Factory, 'owner');
    assert.equal(GOVERNED_CORE_CONTRACT_ROLES.unifiedRouter, 'governance');
    assert.equal(GOVERNED_CORE_CONTRACT_ROLES.v1Router, undefined);

    const unified = DEPLOY_SCRIPT_CONTRACT_MAPPINGS.find((m) => m.manifestKey === 'unifiedRouter');
    assert.ok(unified);
    assert.equal(unified.contractName, 'ElisRouter');

    const deploySol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'script', 'Deploy.s.sol'), 'utf8');
    assert.equal(deploySol.includes('ElisUnifiedRouter'), false, 'Deploy.s.sol console label must say ElisRouter');
    assert.ok(deploySol.includes('"11. ElisRouter:'));

    const sepoliaLegacy = getElisDeployment(11155111);
    assert.ok(sepoliaLegacy, 'Sepolia slot should exist in ELIS_DEPLOYMENTS as undeployed');
    assert.equal(ELIS_DEPLOYMENTS[11155111].treasury, null);
    assert.equal(isElisDeployed(11155111), false);

    const fixture = makeFoundryBroadcastFixture('parse-ok', false);
    const parsed = parseFoundryBroadcastArtifact(fixture.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(parsed.valid, true, JSON.stringify(parsed.errors));
    assert.ok(parsed.artifact);
    assert.equal(parsed.artifact.all12Contracts.length, 12);
    assert.equal(parsed.artifact.coreContracts.unifiedRouter.contractName, 'ElisRouter');
    assert.equal(parsed.artifact.companionContract.contractName, 'ElisCircuitBreaker');
    assert.equal(parsed.artifact.detectedBootstrapHandoffTxHash, fixture.handoffTxHash);
  });

  it('2, 3, 4, 5, 6, 7, 8, 9, 17 & 18: Rejects missing/malformed, unknown, duplicate, failed receipt, txHash/block/address mismatches, and partial 11/12 artifacts', () => {
    const missingFileParsed = parseFoundryBroadcastArtifact(null, SEPOLIA_CHAIN_ID);
    assert.equal(missingFileParsed.valid, false);
    assert.ok(missingFileParsed.errors.some((e) => e.code === 'MALFORMED_BROADCAST_ARTIFACT'));

    // Wrong chain ID in broadcast artifact
    const wrongChainFx = makeFoundryBroadcastFixture('wrong-chain');
    wrongChainFx.artifact.chain = 421614;
    const wrongChainRes = parseFoundryBroadcastArtifact(wrongChainFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(wrongChainRes.valid, false);
    assert.ok(wrongChainRes.errors.some((e) => e.code === 'ARTIFACT_CHAIN_ID_MISMATCH'));

    // Unknown contract identifier rejected
    const unknownFx = makeFoundryBroadcastFixture('unknown-name');
    unknownFx.artifact.transactions.push({
      hash: ethers.keccak256(ethers.toUtf8Bytes('unknown-tx')),
      transactionType: 'CREATE',
      contractName: 'ElisBogusRouter',
      contractAddress: deriveAddr('164al-bogus-addr')
    });
    unknownFx.artifact.receipts.push({
      transactionHash: ethers.keccak256(ethers.toUtf8Bytes('unknown-tx')),
      blockNumber: '0x7700ff',
      status: '0x1',
      contractAddress: deriveAddr('164al-bogus-addr')
    });
    const unknownRes = parseFoundryBroadcastArtifact(unknownFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(unknownRes.valid, false);
    assert.ok(unknownRes.errors.some((e) => e.code === 'UNKNOWN_DEPLOYED_CONTRACT'));

    // Duplicate contract mapping rejected
    const dupFx = makeFoundryBroadcastFixture('dup-name');
    const dupHash = ethers.keccak256(ethers.toUtf8Bytes('dup-router-tx'));
    const dupAddr = deriveAddr('164al-dup-router');
    dupFx.artifact.transactions.push({
      hash: dupHash,
      transactionType: 'CREATE',
      contractName: 'ElisRouter',
      contractAddress: dupAddr
    });
    dupFx.artifact.receipts.push({
      transactionHash: dupHash,
      blockNumber: '0x7700fe',
      status: '0x1',
      contractAddress: dupAddr
    });
    const dupRes = parseFoundryBroadcastArtifact(dupFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(dupRes.valid, false);
    assert.ok(dupRes.errors.some((e) => e.code === 'DUPLICATE_CONTRACT_MAPPING'));

    // Missing receipt rejected
    const noRcptFx = makeFoundryBroadcastFixture('no-rcpt');
    noRcptFx.artifact.receipts = noRcptFx.artifact.receipts.slice(1);
    const noRcptRes = parseFoundryBroadcastArtifact(noRcptFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(noRcptRes.valid, false);
    assert.ok(noRcptRes.errors.some((e) => e.code === 'MISSING_DEPLOYMENT_RECEIPT'));

    // Failed receipt (status 0x0) rejected
    const failRcptFx = makeFoundryBroadcastFixture('fail-rcpt');
    failRcptFx.artifact.receipts[0].status = '0x0';
    const failRcptRes = parseFoundryBroadcastArtifact(failRcptFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(failRcptRes.valid, false);
    assert.ok(failRcptRes.errors.some((e) => e.code === 'FAILED_DEPLOYMENT_RECEIPT'));

    // Receipt contractAddress mismatch rejected
    const badAddrFx = makeFoundryBroadcastFixture('bad-rcpt-addr');
    badAddrFx.artifact.receipts[0].contractAddress = deriveAddr('164al-other-contract');
    const badAddrRes = parseFoundryBroadcastArtifact(badAddrFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(badAddrRes.valid, false);
    assert.ok(badAddrRes.errors.some((e) => e.code === 'ARTIFACT_RECEIPT_ADDRESS_MISMATCH'));

    // Invalid/zero blockNumber rejected
    const badBlkFx = makeFoundryBroadcastFixture('bad-blk');
    badBlkFx.artifact.receipts[0].blockNumber = '0x0';
    const badBlkRes = parseFoundryBroadcastArtifact(badBlkFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(badBlkRes.valid, false);
    assert.ok(badBlkRes.errors.some((e) => e.code === 'INVALID_RECEIPT_BLOCK_NUMBER'));

    // Missing companion ElisCircuitBreaker (11/12) rejected
    const missingCompFx = makeFoundryBroadcastFixture('missing-comp');
    missingCompFx.artifact.transactions = missingCompFx.artifact.transactions.filter(
      (tx: any) => tx.contractName !== 'ElisCircuitBreaker'
    );
    const missingCompRes = parseFoundryBroadcastArtifact(missingCompFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(missingCompRes.valid, false);
    assert.ok(missingCompRes.errors.some((e) => e.code === 'MISSING_DEPLOYED_CONTRACT' && e.field === 'contracts.circuitBreaker'));

    // Missing core contract (ElisRouter omitted) rejected
    const missingCoreFx = makeFoundryBroadcastFixture('missing-core');
    missingCoreFx.artifact.transactions = missingCoreFx.artifact.transactions.filter(
      (tx: any) => tx.contractName !== 'ElisRouter'
    );
    const missingCoreRes = parseFoundryBroadcastArtifact(missingCoreFx.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(missingCoreRes.valid, false);
    assert.ok(missingCoreRes.errors.some((e) => e.code === 'MISSING_DEPLOYED_CONTRACT' && e.field === 'contracts.unifiedRouter'));
  });

  it('7, 8, 9, 10, 11, 12, 13, 14, 15 & F-164AK-4/5: Isolated RPC verification failures during capture & role-aware governance scope', async () => {
    // Success check confirms ONLY the 7 governed core slots (+ companion) are queried via role method, never periphery routers
    const okFx = makeFoundryBroadcastFixture('rpc-ok');
    const okRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: okFx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: okFx.rpcReader,
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      requiredDependencies: buildSepoliaDeps(false),
      bootstrapHandoff: okFx.bootstrapHandoff
    });
    assert.equal(okRes.ok, true, JSON.stringify(okRes.errors.concat(okRes.violations as any)));
    assert.equal(okRes.readinessResult?.verifiedContractTargets, 12);
    assert.equal(okFx.roleCallsObserved.length, GOVERNED_CORE_MANIFEST_KEYS.size);
    const checkedAddrs = new Set(okFx.roleCallsObserved.map((c) => c.address.toLowerCase()));
    for (const ungovernedKey of ['v1Router', 'v2Router', 'v3Router', 'v3PositionManager'] as const) {
      assert.equal(
        checkedAddrs.has(okFx.addrByKey.get(ungovernedKey)!.toLowerCase()),
        false,
        `${ungovernedKey} must NOT be queried for governance/owner`
      );
      assert.equal(okRes.onChainEvidence?.contractChecks[ungovernedKey].governanceOwnerMatched, null);
    }
    for (const govKey of GOVERNED_CORE_MANIFEST_KEYS) {
      assert.equal(okRes.onChainEvidence?.contractChecks[govKey].governanceOwnerMatched, true);
    }

    // F-164AK-4: computeRuntimeHash throwing inside verifyManifestAgainstOnChainEvidence fails cleanly without escaping
    const hashThrowRes = await verifyManifestAgainstOnChainEvidence(
      okRes.manifest!,
      okFx.rpcReader,
      () => {
        throw new Error('hasher-failure');
      }
    );
    assert.equal(hashThrowRes.verified, false);
    assert.ok(hashThrowRes.failures.some((f) => f.includes('hasher-failure')));

    // Governance mismatch on a non-treasury governed factory (ElisV1Factory feeToSetter) fails closed!
    const badV1GovFx = makeFoundryBroadcastFixture('bad-v1-gov');
    const v1Addr = badV1GovFx.addrByKey.get('v1Factory')!.toLowerCase();
    const origGetRole = badV1GovFx.rpcReader.getContractGovernanceRole!;
    badV1GovFx.rpcReader.getContractGovernanceRole = async (addr, role) => {
      if (addr.toLowerCase() === v1Addr) return deriveAddr('164al-rogue-gov');
      return origGetRole(addr, role);
    };
    const badV1GovRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: badV1GovFx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: badV1GovFx.rpcReader,
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      requiredDependencies: buildSepoliaDeps(false),
      requireBootstrapHandoffVerification: false
    });
    assert.equal(badV1GovRes.ok, false);
    assert.ok(badV1GovRes.errors.some((e) => e.message.includes('v1Factory (feeToSetter)')));

    // Guardian mismatch on ElisCircuitBreaker fails closed
    const badGuardianFx = makeFoundryBroadcastFixture('bad-guardian');
    badGuardianFx.rpcReader.getEmergencyGuardian = async () => deriveAddr('164al-wrong-guardian');
    const badGuardianRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: badGuardianFx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: badGuardianFx.rpcReader,
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      requiredDependencies: buildSepoliaDeps(false),
      requireBootstrapHandoffVerification: false
    });
    assert.equal(badGuardianRes.ok, false);
    assert.ok(badGuardianRes.errors.some((e) => e.code === 'COMPANION_ONCHAIN_VERIFICATION_FAILED'));

    // Empty bytecode on a contract fails capture
    const emptyCodeFx = makeFoundryBroadcastFixture('empty-code');
    const tresAddr = emptyCodeFx.addrByKey.get('treasury')!.toLowerCase();
    const origGetCode = emptyCodeFx.rpcReader.getCode;
    emptyCodeFx.rpcReader.getCode = async (addr) => (addr.toLowerCase() === tresAddr ? '0x' : origGetCode(addr));
    const emptyCodeRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: emptyCodeFx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: emptyCodeFx.rpcReader,
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      requiredDependencies: buildSepoliaDeps(false),
      requireBootstrapHandoffVerification: false
    });
    assert.equal(emptyCodeRes.ok, false);
    assert.ok(emptyCodeRes.errors.some((e) => e.code === 'EMPTY_ONCHAIN_BYTECODE'));

    // Dependency verification failure (WETH returns 0x) fails capture
    const badDepFx = makeFoundryBroadcastFixture('bad-weth');
    const origWethGetCode = badDepFx.rpcReader.getCode;
    badDepFx.rpcReader.getCode = async (addr) => (addr.toLowerCase() === WETH_SEPOLIA.toLowerCase() ? '0x' : origWethGetCode(addr));
    const badDepRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: badDepFx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: badDepFx.rpcReader,
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      requiredDependencies: buildSepoliaDeps(false),
      requireBootstrapHandoffVerification: false
    });
    assert.equal(badDepRes.ok, false);
    assert.ok(badDepRes.errors.some((e) => e.code === 'EMPTY_DEPENDENCY_BYTECODE'));

    // Runtime hash mismatch & receipt mismatches during verifyManifestAgainstOnChainEvidence
    const mutatedHashManifest = JSON.parse(JSON.stringify(okRes.manifest)) as TestnetDeploymentManifest;
    mutatedHashManifest.contracts.v2Router.runtimeBytecodeHash = ethers.keccak256('0xdeadbeef');
    const hashMismatchCheck = await verifyManifestAgainstOnChainEvidence(mutatedHashManifest, okFx.rpcReader, ethers.keccak256);
    assert.equal(hashMismatchCheck.verified, false);
    assert.equal(hashMismatchCheck.contractChecks.v2Router.runtimeHashMatched, false);

    // RPC throwing on getTransactionReceipt during verification becomes explicit failure
    const throwRpcFx = makeFoundryBroadcastFixture('rpc-throw');
    throwRpcFx.rpcReader.getTransactionReceipt = async () => {
      throw new Error('rpc-receipt-network-error');
    };
    const throwRpcRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: throwRpcFx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: throwRpcFx.rpcReader,
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      requiredDependencies: buildSepoliaDeps(false),
      requireBootstrapHandoffVerification: false
    });
    assert.equal(throwRpcRes.ok, false);
    assert.ok(throwRpcRes.errors.some((e) => e.message.includes('rpc-receipt-network-error')));

    // RPC txHash / blockNumber mismatch in verifyManifestAgainstOnChainEvidence
    const origGetReceipt = okFx.rpcReader.getTransactionReceipt!;
    const v3TxHash = okRes.manifest!.contracts.v3Factory.deploymentTxHash!;
    const origV3Receipt = okFx.receiptByHash.get(v3TxHash.toLowerCase())!;
    const driftedV3Receipt = { ...origV3Receipt, blockNumber: (origV3Receipt.blockNumber ?? 0) + 7 };
    const blockDriftCheck = await verifyManifestAgainstOnChainEvidence(
      okRes.manifest!,
      {
        ...okFx.rpcReader,
        getTransactionReceipt: async (h) =>
          h.toLowerCase() === v3TxHash.toLowerCase() ? driftedV3Receipt : origGetReceipt(h)
      },
      ethers.keccak256
    );
    assert.equal(blockDriftCheck.verified, false);
    assert.equal(blockDriftCheck.contractChecks.v3Factory.receiptConfirmed, false);
  });

  it('19, 20, 21, 22, 23 & 24: Atomic dual-file persistence, overwrite/duplicate guards, stage fault rollback, interrupted recovery & Windows safe replace', async () => {
    const fx = makeFoundryBroadcastFixture('persist-suite');
    const recRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: fx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: fx.rpcReader,
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      requiredDependencies: buildSepoliaDeps(false),
      requireBootstrapHandoffVerification: false
    });
    assert.equal(recRes.ok, true);
    const manifest = recRes.manifest!;
    const companion = recRes.companion!;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164al-persist-'));
    try {
      const manifestPath = path.join(tmpDir, '11155111.manifest.json');
      const companionPath = path.join(tmpDir, '11155111.circuit-breaker.json');
      const journalPath = defaultJournalPathForManifest(manifestPath);

      // Seed NOT_DEPLOYED manifests initially
      const initialManifest = createEmptyTestnetManifest({
        networkId: 'sepolia',
        chainId: SEPOLIA_CHAIN_ID,
        requiredDependencies: buildSepoliaDeps(false)
      });
      const initialCompanion = createEmptyCompanionCircuitBreakerRecord(SEPOLIA_CHAIN_ID);
      const initialMJson = serializeDeploymentManifestSafe(initialManifest);
      const initialCJson = serializeCompanionSecurityRecordSafe(initialCompanion);
      fs.writeFileSync(manifestPath, initialMJson, 'utf8');
      fs.writeFileSync(companionPath, initialCJson, 'utf8');

      // Core/companion mismatch rejected before touching files
      const badComp = { ...companion, chainId: 421614 };
      assert.throws(
        () => persistDeploymentManifestPairAtomic({ manifest, companion: badComp, manifestPath, companionPath }),
        /DUAL_MANIFEST_CHAIN_MISMATCH/
      );

      // Failure injected at EVERY write stage leaves pre-existing pair byte-for-byte untouched (rollback!)
      const stages: PersistenceStageName[] = [
        'stage_temp_files',
        'verify_staged_temp_files',
        'write_backups_and_journal',
        'commit_manifest',
        'commit_companion',
        'verify_committed_pair'
      ];
      for (const failStage of stages) {
        assert.throws(
          () =>
            persistDeploymentManifestPairAtomic({
              manifest,
              companion,
              manifestPath,
              companionPath,
              onStage: (s) => {
                if (s === failStage) throw new Error(`INJECTED_FAIL_${failStage}`);
              }
            }),
          new RegExp(`INJECTED_FAIL_${failStage}`)
        );
        assert.equal(fs.readFileSync(manifestPath, 'utf8'), initialMJson, `Rollback failed at ${failStage} (manifest)`);
        assert.equal(fs.readFileSync(companionPath, 'utf8'), initialCJson, `Rollback failed at ${failStage} (companion)`);
        assert.equal(fs.existsSync(journalPath), false, `Journal left behind after rollback at ${failStage}`);
      }

      // Successful atomic persistence
      const persisted = persistDeploymentManifestPairAtomic({
        manifest,
        companion,
        manifestPath,
        companionPath
      });
      assert.equal(persisted.persisted, true);
      assert.equal(fs.existsSync(journalPath), false);

      // Existing VERIFIED evidence overwrite blocked unless explicit reconciliation matches identically
      const fx2 = makeFoundryBroadcastFixture('overwrite-attempt');
      const recRes2 = await reconcileDeploymentCaptureWithRpc({
        rawBroadcastArtifact: fx2.artifact,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: fx2.rpcReader,
        keccak256Hex: ethers.keccak256,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        requiredDependencies: buildSepoliaDeps(false),
        requireBootstrapHandoffVerification: false,
        existingManifest: manifest,
        existingCompanion: companion,
        allowReconcileExistingVerified: false
      });
      assert.equal(recRes2.ok, false);
      assert.ok(recRes2.errors.some((e) => e.code === 'EXISTING_VERIFIED_EVIDENCE_PROTECTED'));

      // Re-persisting without explicit flag fails; reconciling IDENTICAL verified deployment succeeds
      assert.throws(
        () => persistDeploymentManifestPairAtomic({ manifest, companion, manifestPath, companionPath }),
        /EXISTING_VERIFIED_EVIDENCE_PROTECTED/
      );
      const conflictManifest = JSON.parse(JSON.stringify(manifest)) as TestnetDeploymentManifest;
      conflictManifest.contracts.treasury.address = deriveAddr('164al-conflicting-treasury');
      assert.throws(
        () =>
          persistDeploymentManifestPairAtomic({
            manifest: conflictManifest,
            companion,
            manifestPath,
            companionPath,
            allowReconcileExistingVerified: true
          }),
        /EXISTING_MANIFEST_OVERWRITE_CONFLICT/
      );
      const reconciledOk = persistDeploymentManifestPairAtomic({
        manifest,
        companion,
        manifestPath,
        companionPath,
        allowReconcileExistingVerified: true
      });
      assert.equal(reconciledOk.reconciledExisting, true);

      // Interrupted persistence recovery (crash after manifest commit, before companion commit) rolls back split-brain pair
      const bakManifest = `${manifestPath}.bak.simcrash`;
      const bakCompanion = `${companionPath}.bak.simcrash`;
      fs.writeFileSync(bakManifest, initialMJson, 'utf8');
      fs.writeFileSync(bakCompanion, initialCJson, 'utf8');
      // Simulate manifest updated to VERIFIED while companion still holds old NOT_DEPLOYED
      fs.writeFileSync(companionPath, initialCJson, 'utf8');
      const simJournal = {
        schema: 'elis.deployment-commit-journal.v1',
        txId: 'simcrash',
        state: 'COMMITTING_COMPANION',
        manifestPath,
        companionPath,
        manifestTempPath: `${manifestPath}.tmp.simcrash`,
        companionTempPath: `${companionPath}.tmp.simcrash`,
        manifestBackupPath: bakManifest,
        companionBackupPath: bakCompanion,
        hadManifestBefore: true,
        hadCompanionBefore: true,
        expectedManifestSha256: crypto.createHash('sha256').update(serializeDeploymentManifestSafe(manifest)).digest('hex'),
        expectedCompanionSha256: crypto.createHash('sha256').update(serializeCompanionSecurityRecordSafe(companion)).digest('hex'),
        createdAtIso: new Date().toISOString()
      };
      fs.writeFileSync(journalPath, JSON.stringify(simJournal, null, 2), 'utf8');

      // Writing while unresolved journal exists MUST fail closed
      assert.throws(
        () => persistDeploymentManifestPairAtomic({ manifest, companion, manifestPath, companionPath, allowReconcileExistingVerified: true }),
        /PENDING_DEPLOYMENT_JOURNAL_EXISTS/
      );

      // Recovery restores consistent pre-crash pair cleanly
      const recov = recoverInterruptedDeploymentPersistence(journalPath);
      assert.equal(recov.recovered, true);
      assert.equal(recov.action, 'ROLLED_BACK_INTERRUPTED_COMMIT');
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), initialMJson);
      assert.equal(fs.readFileSync(companionPath, 'utf8'), initialCJson);

      // Windows-safe replace succeeds when replacing existing file cleanly
      const srcWin = path.join(tmpDir, 'win-src.txt');
      const dstWin = path.join(tmpDir, 'win-dst.txt');
      fs.writeFileSync(srcWin, 'new-content', 'utf8');
      fs.writeFileSync(dstWin, 'old-content', 'utf8');
      replaceFileWindowsSafe(srcWin, dstWin);
      assert.equal(fs.readFileSync(dstWin, 'utf8'), 'new-content');
      assert.equal(fs.existsSync(srcWin), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('25, 26 & 27: Readiness target counts accurately reflect 0..12 verified targets, full end-to-end workflow succeeds, and Safe generator refuses unverified data', async () => {
    const fx = makeFoundryBroadcastFixture('e2e-164al');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164al-e2e-'));
    try {
      const broadcastArtifactPath = path.join(tmpDir, 'run-latest.json');
      const manifestPath = path.join(tmpDir, '11155111.manifest.json');
      const companionPath = path.join(tmpDir, '11155111.circuit-breaker.json');
      fs.writeFileSync(broadcastArtifactPath, JSON.stringify(fx.artifact, null, 2), 'utf8');

      // Safe generator refuses NOT_DEPLOYED / unverified manifests
      const emptyM = createEmptyTestnetManifest({
        networkId: 'sepolia',
        chainId: SEPOLIA_CHAIN_ID,
        requiredDependencies: buildSepoliaDeps(false)
      });
      const emptyC = createEmptyCompanionCircuitBreakerRecord(SEPOLIA_CHAIN_ID);
      assert.throws(
        () =>
          loadProtocolDeploymentConfigFromVerifiedManifests({
            manifest: emptyM,
            companionCircuitBreaker: emptyC,
            deployerAddress: DEPLOYER
          }),
        /UNVERIFIED_MANIFEST_REJECTED/
      );

      // Dry-run validates end-to-end without persisting files
      const dryRunRes = await executeDeploymentEvidenceCaptureWorkflow({
        broadcastArtifactPath,
        manifestPath,
        companionPath,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: fx.rpcReader,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        requiredDependencies: buildSepoliaDeps(false),
        dryRun: true
      });
      assert.equal(dryRunRes.ok, true, JSON.stringify(dryRunRes.errors));
      assert.equal(fs.existsSync(manifestPath), false);
      assert.equal(fs.existsSync(companionPath), false);

      // Real local persistence + reload + readiness validation (12/12 verified!)
      const e2eRes = await executeDeploymentEvidenceCaptureWorkflow({
        broadcastArtifactPath,
        manifestPath,
        companionPath,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: fx.rpcReader,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        requiredDependencies: buildSepoliaDeps(false),
        dryRun: false
      });
      assert.equal(e2eRes.ok, true, JSON.stringify(e2eRes.errors));
      assert.equal(e2eRes.postPersistReadiness?.ready, true);
      assert.equal(e2eRes.postPersistReadiness?.verifiedContractTargets, 12);

      const persistedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as TestnetDeploymentManifest;
      const persistedCompanion = JSON.parse(fs.readFileSync(companionPath, 'utf8')) as CompanionSecurityContractRecord;

      // Safe generator accepts verified manifests + bound evidence cleanly
      const safeCfg = loadProtocolDeploymentConfigFromVerifiedManifests({
        manifest: persistedManifest,
        companionCircuitBreaker: persistedCompanion,
        deployerAddress: DEPLOYER,
        onChainEvidence: e2eRes.reconcileResult!.onChainEvidence!,
        companionOnChainEvidence: e2eRes.reconcileResult!.companionOnChainEvidence!,
        requireBoundOnChainEvidence: true
      });
      assert.equal(safeCfg.contracts.elisUnifiedRouter, persistedManifest.contracts.unifiedRouter.address);
      assert.equal(safeCfg.contracts.elisCircuitBreaker, persistedCompanion.address);

      // F-164AK-3: Verify verifiedContractTargets sweeps accurately from 0 -> 12
      const baseEv = e2eRes.reconcileResult!.onChainEvidence!;
      const baseCompEv = e2eRes.reconcileResult!.companionOnChainEvidence!;
      const baseHandoffEv = e2eRes.reconcileResult!.onChainHandoffEvidence!;
      const baseHandoff = {
        bootstrapDeployer: DEPLOYER,
        handoffTargetGovernance: GOV_SAFE,
        handoffStatus: 'VERIFIED' as const,
        handoffTxHash: fx.handoffTxHash,
        handoffReceiptVerified: true
      };

      // Omitted onChainEvidence -> 0 targets even if static flags say VERIFIED and companion passed
      const zeroOnMissingCoreEv = validateSepoliaDeploymentReadiness({
        manifest: persistedManifest,
        companionCircuitBreaker: persistedCompanion,
        onChainEvidence: null,
        companionOnChainEvidence: baseCompEv,
        deployerAddress: DEPLOYER,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        bootstrapHandoff: baseHandoff,
        onChainHandoffEvidence: baseHandoffEv
      });
      assert.equal(zeroOnMissingCoreEv.verifiedContractTargets, 1); // only verified companion

      // Both core + companion missing on-chain evidence -> 0 targets even if statically VERIFIED!
      const zeroBoth = validateSepoliaDeploymentReadiness({
        manifest: persistedManifest,
        companionCircuitBreaker: persistedCompanion,
        deployerAddress: DEPLOYER,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN
      });
      assert.equal(zeroBoth.verifiedContractTargets, 0);

      // Sweep core contracts 1..11 (starting with partial contractChecks verified) -> counts 0..11, then +companion = 12
      const coreKeys = REQUIRED_ELIS_MANIFEST_CONTRACTS.map((s) => s.key);
      for (let count = 0; count <= coreKeys.length; count++) {
        const partialChecks: any = {};
        for (let i = 0; i < coreKeys.length; i++) {
          const k = coreKeys[i];
          partialChecks[k] = i < count
            ? { ...baseEv.contractChecks[k] }
            : { ...baseEv.contractChecks[k], receiptConfirmed: false };
        }
        const partialRes = validateSepoliaDeploymentReadiness({
          manifest: persistedManifest,
          companionCircuitBreaker: persistedCompanion,
          onChainEvidence: { ...baseEv, contractChecks: partialChecks },
          companionOnChainEvidence: null,
          deployerAddress: DEPLOYER,
          governanceMultisig: GOV_SAFE,
          emergencyGuardian: GUARDIAN,
          bootstrapHandoff: baseHandoff,
          onChainHandoffEvidence: baseHandoffEv
        });
        assert.equal(partialRes.verifiedContractTargets, count, `Expected ${count} targets without companion`);
        assert.equal(partialRes.ready, false);
      }

      const full12 = validateSepoliaDeploymentReadiness({
        manifest: persistedManifest,
        companionCircuitBreaker: persistedCompanion,
        onChainEvidence: baseEv,
        companionOnChainEvidence: baseCompEv,
        deployerAddress: DEPLOYER,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        bootstrapHandoff: baseHandoff,
        onChainHandoffEvidence: baseHandoffEv
      });
      assert.equal(full12.verifiedContractTargets, 12);
      assert.equal(full12.ready, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
