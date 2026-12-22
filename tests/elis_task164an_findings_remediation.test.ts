import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  DEPLOY_SCRIPT_CONTRACT_MAPPINGS,
  parseFoundryBroadcastArtifact,
  reconcileDeploymentCaptureWithRpc,
  type CompanionSecurityContractRecord,
  type ContractGovernanceRoleMethod,
  type OnChainManifestReceipt,
  type RequiredDependencyAddressRecord,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import {
  defaultJournalPathForManifest,
  defaultLockPathForManifest,
  persistDeploymentManifestPairAtomic,
  recoverInterruptedDeploymentPersistence
} from '../scripts/deployment-persistence';
import {
  buildDualProviderQuorumManifestReader,
  executeDeploymentEvidenceCaptureWorkflow,
  resolveSepoliaQuorumEnvConfig,
  type ReadOnlyManifestReaderWithGuardian
} from '../scripts/reconcile-sepolia-deployment';
import {
  generateCastCliVerificationCommands,
  generateDeployerInitiationBatch,
  generateSafeMultisigAcceptanceBatch,
  loadLiveVerifiedProtocolDeploymentConfig,
  loadProtocolDeploymentConfigFromVerifiedManifests,
  publishSafeMultisigArtifactBundleAtomic,
  recoverSafeMultisigArtifactBundle
} from '../scripts/generate-safe-multisig-txs';

const SEPOLIA_CHAIN_ID = 11155111;
const SOURCE_COMMIT = '6bc0685e7fcaa897e7392c07183f09ceacdf8898';

function deriveAddr(label: string): string {
  return ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(label)).slice(2, 42));
}

const GOV_SAFE = deriveAddr('164an-gov-safe');
const ALT_GOV_SAFE = deriveAddr('164an-alt-gov-safe');
const GUARDIAN = deriveAddr('164an-emergency-guardian');
const ALT_GUARDIAN = deriveAddr('164an-alt-guardian');
const DEPLOYER = deriveAddr('164an-deployer');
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

function makeFixture(seed = '164an') {
  const transactions: any[] = [];
  const receipts: any[] = [];
  const bytecodeByAddr = new Map<string, string>();
  const addrByKey = new Map<string, string>();
  const receiptByHash = new Map<string, OnChainManifestReceipt>();
  const returnsObj: Record<string, { internal_type: string; value: string }> = {};

  DEPLOY_SCRIPT_CONTRACT_MAPPINGS.forEach((spec, idx) => {
    const addr = deriveAddr(`164an-${seed}-${spec.contractName}-${idx}`);
    const txHash = ethers.keccak256(ethers.toUtf8Bytes(`164an-tx-${seed}-${spec.contractName}`));
    const blockNumber = 7810000 + idx;
    const code = `${DEFAULT_BYTECODE}${idx.toString(16).padStart(2, '0')}ee`;
    addrByKey.set(spec.manifestKey, addr);
    bytecodeByAddr.set(addr.toLowerCase(), code);
    returnsObj[spec.deployScriptField] = {
      internal_type: `contract ${spec.contractName}`,
      value: addr
    };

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

    receipts.push({
      transactionHash: txHash,
      blockNumber: `0x${blockNumber.toString(16)}`,
      status: '0x1',
      to: null,
      contractAddress: addr,
      logs: []
    });
    receiptByHash.set(txHash.toLowerCase(), {
      transactionHash: txHash,
      blockNumber,
      status: 1,
      to: null,
      contractAddress: addr,
      logs: []
    });
  });

  const treasuryAddr = addrByKey.get('treasury')!;
  const feeControllerAddr = addrByKey.get('feeController')!;
  const handoffTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164an-handoff-${seed}`));
  const feeHandoffTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164an-fee-handoff-${seed}`));
  const govTransferredTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));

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
  receipts.push({
    transactionHash: handoffTxHash,
    blockNumber: `0x${(7810050).toString(16)}`,
    status: '0x1',
    to: treasuryAddr,
    contractAddress: null,
    logs: []
  });
  receipts.push({
    transactionHash: feeHandoffTxHash,
    blockNumber: `0x${(7810051).toString(16)}`,
    status: '0x1',
    to: feeControllerAddr,
    contractAddress: null,
    logs: []
  });
  receiptByHash.set(handoffTxHash.toLowerCase(), {
    transactionHash: handoffTxHash,
    blockNumber: 7810050,
    status: 1,
    to: treasuryAddr,
    contractAddress: treasuryAddr,
    logs: [
      {
        address: treasuryAddr,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)],
        data: '0x'
      }
    ]
  });
  receiptByHash.set(feeHandoffTxHash.toLowerCase(), {
    transactionHash: feeHandoffTxHash,
    blockNumber: 7810051,
    status: 1,
    to: feeControllerAddr,
    contractAddress: feeControllerAddr,
    logs: [
      {
        address: feeControllerAddr,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)],
        data: '0x'
      }
    ]
  });

  const bootstrapHandoff = {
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
        handoffBlockNumber: 7810050,
        chainId: SEPOLIA_CHAIN_ID
      },
      {
        targetKey: 'feeController' as const,
        targetContractAddress: feeControllerAddr,
        handoffTxHash: feeHandoffTxHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 7810051,
        chainId: SEPOLIA_CHAIN_ID
      }
    ]
  };

  const artifact = {
    transactions,
    receipts,
    returns: returnsObj,
    timestamp: 1797600500,
    chain: SEPOLIA_CHAIN_ID,
    commit: SOURCE_COMMIT
  };

  const makeReader = (overrides: Partial<ReadOnlyManifestReaderWithGuardian> = {}): ReadOnlyManifestReaderWithGuardian => ({
    getChainId: async () => SEPOLIA_CHAIN_ID,
    getCode: async (address: string) => {
      const lower = address.toLowerCase();
      if ([WETH_SEPOLIA.toLowerCase(), USDC_SEPOLIA.toLowerCase(), ACROSS_SPOKE_SEPOLIA.toLowerCase()].includes(lower)) {
        return DEFAULT_BYTECODE;
      }
      return bytecodeByAddr.get(lower) ?? '0x';
    },
    getTransactionReceipt: async (txHash: string) => receiptByHash.get(txHash.toLowerCase()) ?? null,
    getTransaction: async (txHash: string) => {
      const rec = receiptByHash.get(txHash.toLowerCase());
      if (!rec) return null;
      return {
        hash: rec.transactionHash ?? txHash,
        to: rec.to ?? null,
        data: '0x238efcbc',
        chainId: SEPOLIA_CHAIN_ID,
        blockNumber: rec.blockNumber
      };
    },
    getGovernanceOwner: async () => GOV_SAFE,
    getContractGovernanceRole: async (_address: string, _roleMethod: ContractGovernanceRoleMethod) => GOV_SAFE,
    getEmergencyGuardian: async () => GUARDIAN,
    ...overrides
  });

  return {
    artifact,
    addrByKey,
    handoffTxHash,
    bootstrapHandoff,
    makeReader
  };
}

function sha256(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

describe('Task 164AN — Remediation of All Six Task 164AM Findings', () => {
  it('FINDING-164AM-1: Rejects corrupt, invalid-schema, checksum-mismatched, or identity-mismatched backups before restoring and preserves journal', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164an-f1-'));
    try {
      const fx = makeFixture('f1');
      const rec = await reconcileDeploymentCaptureWithRpc({
        rawBroadcastArtifact: fx.artifact,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: fx.makeReader(),
        keccak256Hex: ethers.keccak256,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        bootstrapHandoff: fx.bootstrapHandoff,
        requiredDependencies: buildSepoliaDeps(false)
      });
      assert.equal(rec.ok, true, JSON.stringify(rec.errors));

      const manifestPath = path.join(tmpDir, '11155111.manifest.json');
      const companionPath = path.join(tmpDir, '11155111.circuit-breaker.json');
      const journalPath = defaultJournalPathForManifest(manifestPath);

      const initialManifest = JSON.stringify(rec.manifest!, null, 2) + '\n';
      const initialCompanion = JSON.stringify(rec.companion!, null, 2) + '\n';
      fs.writeFileSync(manifestPath, initialManifest, 'utf8');
      fs.writeFileSync(companionPath, initialCompanion, 'utf8');

      // 1. Corrupt JSON backup
      const badBackupPath = `${manifestPath}.bak.corrupt`;
      const compBackupPath = `${companionPath}.bak.corrupt`;
      fs.writeFileSync(badBackupPath, '{not-valid-json', 'utf8');
      fs.writeFileSync(compBackupPath, initialCompanion, 'utf8');
      fs.writeFileSync(
        journalPath,
        JSON.stringify({
          schema: 'elis.deployment-commit-journal.v1',
          txId: 'tx-corrupt',
          state: 'COMMITTING_MANIFEST',
          expectedChainId: SEPOLIA_CHAIN_ID,
          manifestPath,
          companionPath,
          manifestTempPath: `${manifestPath}.tmp.corrupt`,
          companionTempPath: `${companionPath}.tmp.corrupt`,
          manifestBackupPath: badBackupPath,
          companionBackupPath: compBackupPath,
          hadManifestBefore: true,
          hadCompanionBefore: true,
          expectedManifestSha256: 'a'.repeat(64),
          expectedCompanionSha256: 'b'.repeat(64),
          createdAtIso: new Date().toISOString()
        })
      );

      assert.throws(() => recoverInterruptedDeploymentPersistence(journalPath), /RECOVERY_BACKUP_CORRUPT/);
      assert.equal(fs.existsSync(journalPath), true, 'Journal must remain intact when backup fails validation');
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), initialManifest, 'Live manifest must not be overwritten');

      // 2. Valid JSON but invalid manifest schema
      fs.writeFileSync(badBackupPath, JSON.stringify({ chainId: SEPOLIA_CHAIN_ID, bogus: true }), 'utf8');
      assert.throws(() => recoverInterruptedDeploymentPersistence(journalPath), /RECOVERY_BACKUP_INVALID_SCHEMA/);
      assert.equal(fs.existsSync(journalPath), true);
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), initialManifest);

      // 3. Valid backup failing schema network/chain parity AND checksum validation
      const wrongChainManifest: TestnetDeploymentManifest = {
        ...rec.manifest!,
        chainId: 84532
      };
      fs.writeFileSync(badBackupPath, JSON.stringify(wrongChainManifest, null, 2), 'utf8');
      assert.throws(() => recoverInterruptedDeploymentPersistence(journalPath), /RECOVERY_BACKUP_INVALID_SCHEMA/);
      assert.equal(fs.existsSync(journalPath), true);

      // 4. Valid backup with mismatched companion governance identity
      const wrongComp: CompanionSecurityContractRecord = {
        ...rec.companion!,
        expectedGovernanceAddress: ALT_GOV_SAFE
      };
      fs.writeFileSync(badBackupPath, initialManifest, 'utf8');
      fs.writeFileSync(compBackupPath, JSON.stringify(wrongComp, null, 2), 'utf8');
      assert.throws(() => recoverInterruptedDeploymentPersistence(journalPath), /RECOVERY_BACKUP_PAIR_MISMATCH/);
      assert.equal(fs.existsSync(journalPath), true);

      // 5. Restore valid pair & prove recovery succeeds cleanly and is idempotent
      fs.writeFileSync(compBackupPath, initialCompanion, 'utf8');
      fs.writeFileSync(manifestPath, '{"mutated":"during-crash"}', 'utf8');
      const r1 = recoverInterruptedDeploymentPersistence(journalPath);
      assert.equal(r1.recovered, true);
      assert.equal(r1.action, 'ROLLED_BACK_INTERRUPTED_COMMIT');
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), initialManifest);
      assert.equal(fs.readFileSync(companionPath, 'utf8'), initialCompanion);
      assert.equal(fs.existsSync(journalPath), false);

      const r2 = recoverInterruptedDeploymentPersistence(journalPath);
      assert.equal(r2.recovered, false);
      assert.equal(r2.action, 'NO_PENDING_JOURNAL');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('FINDING-164AM-2: Acquires exclusive lock before check_existing/temp staging and enforces conservative stale-lock semantics', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164an-f2-'));
    try {
      const fx = makeFixture('f2');
      const rec = await reconcileDeploymentCaptureWithRpc({
        rawBroadcastArtifact: fx.artifact,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: fx.makeReader(),
        keccak256Hex: ethers.keccak256,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        bootstrapHandoff: fx.bootstrapHandoff,
        requiredDependencies: buildSepoliaDeps(false)
      });
      assert.equal(rec.ok, true);

      const manifestPath = path.join(tmpDir, '11155111.manifest.json');
      const companionPath = path.join(tmpDir, '11155111.circuit-breaker.json');
      const lockPath = defaultLockPathForManifest(manifestPath);

      let lockObservedAtCheckExisting = false;
      let nestedBlockedBeforeCheckExisting = false;

      persistDeploymentManifestPairAtomic({
        manifest: rec.manifest!,
        companion: rec.companion!,
        manifestPath,
        companionPath,
        onStage: (stage) => {
          if (stage === 'check_existing') {
            lockObservedAtCheckExisting = fs.existsSync(lockPath);
            // Attempt concurrent write while active lock is held by alive PID
            try {
              persistDeploymentManifestPairAtomic({
                manifest: rec.manifest!,
                companion: rec.companion!,
                manifestPath,
                companionPath,
                onStage: (innerStage) => {
                  if (innerStage === 'check_existing') {
                    throw new Error('SHOULD_NOT_REACH_CHECK_EXISTING_WITHOUT_LOCK');
                  }
                }
              });
            } catch (err: any) {
              if (String(err?.message).includes('PERSISTENCE_LOCK_ACTIVE')) {
                nestedBlockedBeforeCheckExisting = true;
              } else {
                throw err;
              }
            }
          }
        }
      });

      assert.equal(lockObservedAtCheckExisting, true);
      assert.equal(nestedBlockedBeforeCheckExisting, true);
      assert.equal(fs.existsSync(lockPath), false, 'Lock file must be released after completion');

      // Alive-PID lock even if timestamp looks old must NOT be stolen
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          schema: 'elis.persistence-lock.v1',
          txId: 'alive-other',
          pid: process.pid,
          acquiredAtIso: new Date(Date.now() - 60_000).toISOString(),
          acquiredAtMs: Date.now() - 60_000
        })
      );
      assert.throws(
        () =>
          persistDeploymentManifestPairAtomic({
            manifest: rec.manifest!,
            companion: rec.companion!,
            manifestPath,
            companionPath,
            allowReconcileExistingVerified: true,
            staleLockMaxAgeMs: 100
          }),
        /PERSISTENCE_LOCK_ACTIVE/
      );

      // Fresh dead-PID lock (< staleLockMaxAgeMs) also must NOT be stolen prematurely
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          schema: 'elis.persistence-lock.v1',
          txId: 'dead-but-fresh',
          pid: 999_999_999,
          acquiredAtIso: new Date().toISOString(),
          acquiredAtMs: Date.now()
        })
      );
      assert.throws(
        () =>
          persistDeploymentManifestPairAtomic({
            manifest: rec.manifest!,
            companion: rec.companion!,
            manifestPath,
            companionPath,
            allowReconcileExistingVerified: true,
            staleLockMaxAgeMs: 60_000
          }),
        /PERSISTENCE_LOCK_ACTIVE/
      );

      // Stale dead-PID lock (>= staleLockMaxAgeMs AND dead PID) IS safely reclaimed
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          schema: 'elis.persistence-lock.v1',
          txId: 'dead-and-stale',
          pid: 999_999_999,
          acquiredAtIso: new Date(Date.now() - 60_000).toISOString(),
          acquiredAtMs: Date.now() - 60_000
        })
      );
      const reclaimed = persistDeploymentManifestPairAtomic({
        manifest: rec.manifest!,
        companion: rec.companion!,
        manifestPath,
        companionPath,
        allowReconcileExistingVerified: true,
        staleLockMaxAgeMs: 100
      });
      assert.equal(reclaimed.persisted, true);
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('FINDING-164AM-3: Rejects non-null CREATE.to, conflicting/unknown artifact returns, and duplicate or ambiguous transferGovernance calls', async () => {
    // 1. CREATE tx with non-null transaction.to
    const fxCreateTo = makeFixture('f3-create-to');
    fxCreateTo.artifact.transactions[0].transaction.to = deriveAddr('unexpected-target');
    const rCreateTo = parseFoundryBroadcastArtifact(fxCreateTo.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(rCreateTo.valid, false);
    assert.ok(rCreateTo.errors.some((e) => e.code === 'CREATE_TX_NON_NULL_TO'));

    // 2. Conflicting artifact.returns address & unknown key
    const fxBadRet = makeFixture('f3-ret-mismatch');
    fxBadRet.artifact.returns.treasuryAddr.value = fxBadRet.addrByKey.get('feeController')!;
    const rBadRet = parseFoundryBroadcastArtifact(fxBadRet.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(rBadRet.valid, false);
    assert.ok(rBadRet.errors.some((e) => e.code === 'ARTIFACT_RETURNS_ADDRESS_MISMATCH'));

    const fxUnknownRet = makeFixture('f3-ret-unknown');
    (fxUnknownRet.artifact.returns as any).unexpectedSlot = {
      internal_type: 'address',
      value: deriveAddr('unknown-slot')
    };
    const rUnknownRet = parseFoundryBroadcastArtifact(fxUnknownRet.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(rUnknownRet.valid, false);
    assert.ok(rUnknownRet.errors.some((e) => e.code === 'UNKNOWN_ARTIFACT_RETURN_KEY'));

    // 3. Duplicate transferGovernance call targeting same contract
    const fxDupHandoff = makeFixture('f3-dup-handoff');
    const dupHash = ethers.keccak256(ethers.toUtf8Bytes('dup-handoff-tx'));
    const treasuryAddr = fxDupHandoff.addrByKey.get('treasury')!;
    fxDupHandoff.artifact.transactions.push({
      hash: dupHash,
      transactionType: 'CALL',
      contractName: 'ElisTreasury',
      contractAddress: treasuryAddr,
      function: 'transferGovernance(address)',
      arguments: [ALT_GOV_SAFE],
      transaction: { from: DEPLOYER, to: treasuryAddr, chainId: `0x${SEPOLIA_CHAIN_ID.toString(16)}` }
    });
    fxDupHandoff.artifact.receipts.push({
      transactionHash: dupHash,
      blockNumber: `0x${(7810051).toString(16)}`,
      status: '0x1',
      to: treasuryAddr,
      contractAddress: null,
      logs: []
    });
    const rDup = parseFoundryBroadcastArtifact(fxDupHandoff.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(rDup.valid, false);
    assert.ok(rDup.errors.some((e) => e.code === 'DUPLICATE_BOOTSTRAP_HANDOFF_CALL'));

    // 4. TransferGovernance call targeting non-handoff/external address
    const fxBadTarget = makeFixture('f3-bad-handoff-target');
    fxBadTarget.artifact.transactions[fxBadTarget.artifact.transactions.length - 1].transaction.to =
      fxBadTarget.addrByKey.get('unifiedRouter');
    const rBadTarget = parseFoundryBroadcastArtifact(fxBadTarget.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(rBadTarget.valid, false);
    assert.ok(rBadTarget.errors.some((e) => e.code === 'UNEXPECTED_BOOTSTRAP_HANDOFF_TARGET'));

    // 5. Distinct valid treasury + feeController handoff calls targeting wrong governance arg rejected during reconcile
    const fxArgMismatch = makeFixture('f3-arg-mismatch');
    fxArgMismatch.artifact.transactions[fxArgMismatch.artifact.transactions.length - 2].arguments = [ALT_GOV_SAFE];
    fxArgMismatch.artifact.transactions[fxArgMismatch.artifact.transactions.length - 1].arguments = [ALT_GOV_SAFE];
    const rArgMismatch = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: fxArgMismatch.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: fxArgMismatch.makeReader(),
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      requiredDependencies: buildSepoliaDeps(false)
    });
    assert.equal(rArgMismatch.ok, false);
    assert.ok(rArgMismatch.errors.some((e) => e.code === 'BOOTSTRAP_HANDOFF_TARGET_GOVERNANCE_MISMATCH'));
  });

  it('FINDING-164AM-4: Enforces 2/2 dual-provider read-only RPC quorum, distinct operators/domains, and zero secret URL leakage', async () => {
    const fx = makeFixture('f4');

    // Env validation requires secondary URL + distinct operators
    assert.throws(
      () =>
        resolveSepoliaQuorumEnvConfig({
          ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/secret-key-1',
          GOVERNANCE_MULTISIG: GOV_SAFE,
          EMERGENCY_GUARDIAN: GUARDIAN
        }),
      /RPC_QUORUM_ENV_MISSING/
    );
    assert.throws(
      () =>
        resolveSepoliaQuorumEnvConfig({
          ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/secret-key-1',
          ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.quiknode.pro/secret-key-2',
          ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy',
          ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'alchemy',
          GOVERNANCE_MULTISIG: GOV_SAFE,
          EMERGENCY_GUARDIAN: GUARDIAN
        }),
      /RPC_OPERATOR_CONFLICT/
    );

    // Same provider domain URLs rejected even if operators claim to differ
    assert.throws(
      () =>
        buildDualProviderQuorumManifestReader({
          primaryRpcUrl: 'https://node-a.example-rpc.net/v2/secret-1',
          secondaryRpcUrl: 'https://node-b.example-rpc.net/v2/secret-2',
          primaryOperator: 'op-a',
          secondaryOperator: 'op-b'
        }),
      /RPC_QUORUM_SAME_OPERATOR_DOMAIN/
    );

    // Primary unavailable -> fails closed, no single-provider fallback, and redacts raw URL paths/tokens
    const failingUrl = 'https://eth-sepolia.g.alchemy.com/v2/SECRET_TOKEN_XYZ';
    const unavailableQuorum = buildDualProviderQuorumManifestReader({
      primaryRpcUrl: failingUrl,
      secondaryRpcUrl: 'https://sepolia.quiknode.pro/OTHER_SECRET_ABC',
      primaryOperator: 'alchemy',
      secondaryOperator: 'quicknode',
      primaryReader: fx.makeReader(),
      secondaryReader: fx.makeReader({
        getCode: async () => {
          throw new Error(`HTTP 503 calling ${failingUrl}`);
        }
      })
    });
    await assert.rejects(
      () => unavailableQuorum.getCode(fx.addrByKey.get('treasury')!),
      (err: Error) => {
        assert.match(err.message, /RPC_QUORUM_UNAVAILABLE/);
        assert.equal(err.message.includes('SECRET_TOKEN_XYZ'), false, 'Secret path token must be redacted');
        return true;
      }
    );

    // Disagreement on runtime bytecode fails closed
    const disagreeBytecodeQuorum = buildDualProviderQuorumManifestReader({
      primaryOperator: 'alchemy',
      secondaryOperator: 'quicknode',
      primaryReader: fx.makeReader(),
      secondaryReader: fx.makeReader({
        getCode: async () => `${DEFAULT_BYTECODE}deadbeef`
      })
    });
    await assert.rejects(
      () => disagreeBytecodeQuorum.getCode(fx.addrByKey.get('treasury')!),
      /RPC_QUORUM_DISAGREEMENT/
    );

    // Disagreement on governance role fails closed
    const disagreeGovQuorum = buildDualProviderQuorumManifestReader({
      primaryOperator: 'alchemy',
      secondaryOperator: 'quicknode',
      primaryReader: fx.makeReader(),
      secondaryReader: fx.makeReader({
        getContractGovernanceRole: async (_addr: string, _m: ContractGovernanceRoleMethod) => ALT_GOV_SAFE
      })
    });
    await assert.rejects(
      () => disagreeGovQuorum.getContractGovernanceRole!(fx.addrByKey.get('unifiedRouter')!, 'governance'),
      /RPC_QUORUM_DISAGREEMENT/
    );

    // Full agreeing 2/2 quorum workflow succeeds end-to-end
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164an-f4-'));
    try {
      const broadcastArtifactPath = path.join(tmpDir, 'run-latest.json');
      fs.writeFileSync(broadcastArtifactPath, JSON.stringify(fx.artifact));
      const agreeingQuorum = buildDualProviderQuorumManifestReader({
        primaryOperator: 'alchemy',
        secondaryOperator: 'quicknode',
        primaryReader: fx.makeReader(),
        secondaryReader: fx.makeReader()
      });
      const res = await executeDeploymentEvidenceCaptureWorkflow({
        broadcastArtifactPath,
        manifestPath: path.join(tmpDir, '11155111.manifest.json'),
        companionPath: path.join(tmpDir, '11155111.circuit-breaker.json'),
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: agreeingQuorum,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        requiredDependencies: buildSepoliaDeps(false),
        dryRun: true
      });
      assert.equal(res.ok, true, JSON.stringify(res.errors));
      assert.equal(res.reconcileResult?.readinessResult?.verifiedContractTargets, 12);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('FINDING-164AM-5: Safe generator requires bound/live on-chain evidence by default and publishes all 3 outputs atomically/recoverably', async () => {
    const fx = makeFixture('f5');
    const rec = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: fx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: fx.makeReader(),
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      bootstrapHandoff: fx.bootstrapHandoff,
      requiredDependencies: buildSepoliaDeps(false)
    });
    assert.equal(rec.ok, true);

    // Static disk-only VERIFIED claims without bound on-chain evidence MUST be rejected by default
    assert.throws(
      () =>
        loadProtocolDeploymentConfigFromVerifiedManifests({
          manifest: rec.manifest!,
          companionCircuitBreaker: rec.companion!,
          deployerAddress: DEPLOYER
        }),
      /UNVERIFIED_ONCHAIN_EVIDENCE/
    );

    // Live quorum-backed verification accepts genuine manifests & stays strictly unsigned
    const liveCfg = await loadLiveVerifiedProtocolDeploymentConfig({
      manifest: rec.manifest!,
      companionCircuitBreaker: rec.companion!,
      deployerAddress: DEPLOYER,
      rpcReader: buildDualProviderQuorumManifestReader({
        primaryOperator: 'alchemy',
        secondaryOperator: 'quicknode',
        primaryReader: fx.makeReader(),
        secondaryReader: fx.makeReader()
      })
    });
    const phase1Batch = generateDeployerInitiationBatch(liveCfg);
    const phase2Batch = generateSafeMultisigAcceptanceBatch(liveCfg);
    const cmds = generateCastCliVerificationCommands(liveCfg);
    assert.equal(phase1Batch.executionStatus, 'UNSIGNED_TEMPLATE');
    assert.equal(phase2Batch.executionStatus, 'UNSIGNED_TEMPLATE');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164an-f5-'));
    try {
      // Seed prior valid bundle
      const firstPub = publishSafeMultisigArtifactBundleAtomic({
        outDir: tmpDir,
        phase1Batch,
        phase2Batch,
        verificationCommands: cmds
      });
      const priorPhase1 = fs.readFileSync(firstPub.phase1Path, 'utf8');
      const priorPhase2 = fs.readFileSync(firstPub.phase2Path, 'utf8');
      const priorScript = fs.readFileSync(firstPub.verificationPath, 'utf8');

      // Mutated batch + injected crash right after committing phase1 entry -> rolls back ALL 3 files
      const mutatedPhase1 = { ...phase1Batch, createdAt: phase1Batch.createdAt + 1234 };
      const mutatedPhase2 = { ...phase2Batch, createdAt: phase2Batch.createdAt + 1234 };
      assert.throws(
        () =>
          publishSafeMultisigArtifactBundleAtomic({
            outDir: tmpDir,
            phase1Batch: mutatedPhase1,
            phase2Batch: mutatedPhase2,
            verificationCommands: cmds,
            onStage: (stage, key) => {
              if (stage === 'commit_entries' && key === 'phase1') {
                throw new Error('SIMULATED_SAFE_BUNDLE_CRASH');
              }
            }
          }),
        /SIMULATED_SAFE_BUNDLE_CRASH/
      );

      assert.equal(fs.readFileSync(firstPub.phase1Path, 'utf8'), priorPhase1);
      assert.equal(fs.readFileSync(firstPub.phase2Path, 'utf8'), priorPhase2);
      assert.equal(fs.readFileSync(firstPub.verificationPath, 'utf8'), priorScript);

      // Simulate unrecovered left-behind bundle journal -> recoverSafeMultisigArtifactBundle restores cleanly
      const jPath = path.join(tmpDir, '.safe-bundle-commit-journal.json');
      const b1 = `${firstPub.phase1Path}.bak.manual`;
      const b2 = `${firstPub.phase2Path}.bak.manual`;
      const b3 = `${firstPub.verificationPath}.bak.manual`;
      fs.writeFileSync(b1, priorPhase1);
      fs.writeFileSync(b2, priorPhase2);
      fs.writeFileSync(b3, priorScript);
      fs.writeFileSync(firstPub.phase1Path, '{"corrupt_partial":true}');
      fs.writeFileSync(
        jPath,
        JSON.stringify({
          schema: 'elis.file-bundle-commit-journal.v1',
          txId: 'manual-bundle-crash',
          state: 'COMMITTING',
          entries: [
            {
              key: 'phase1',
              targetPath: firstPub.phase1Path,
              tempPath: `${firstPub.phase1Path}.tmp.manual`,
              backupPath: b1,
              hadBefore: true,
              backupSha256: sha256(priorPhase1),
              expectedSha256: sha256(JSON.stringify(mutatedPhase1, null, 2) + '\n')
            },
            {
              key: 'phase2',
              targetPath: firstPub.phase2Path,
              tempPath: `${firstPub.phase2Path}.tmp.manual`,
              backupPath: b2,
              hadBefore: true,
              backupSha256: sha256(priorPhase2),
              expectedSha256: sha256(JSON.stringify(mutatedPhase2, null, 2) + '\n')
            },
            {
              key: 'verifyScript',
              targetPath: firstPub.verificationPath,
              tempPath: `${firstPub.verificationPath}.tmp.manual`,
              backupPath: b3,
              hadBefore: true,
              backupSha256: sha256(priorScript),
              expectedSha256: sha256(cmds.join('\n') + '\n')
            }
          ],
          createdAtIso: new Date().toISOString()
        })
      );
      const bundleRec = recoverSafeMultisigArtifactBundle(tmpDir);
      assert.equal(bundleRec.recovered, true);
      assert.equal(bundleRec.action, 'ROLLED_BACK_INTERRUPTED_COMMIT');
      assert.equal(fs.readFileSync(firstPub.phase1Path, 'utf8'), priorPhase1);
      assert.equal(fs.existsSync(jPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('FINDING-164AM-6: Rejects governance or emergency guardian changes during allowReconcileExistingVerified', async () => {
    const fx = makeFixture('f6');
      const initialRec = await reconcileDeploymentCaptureWithRpc({
        rawBroadcastArtifact: fx.artifact,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: fx.makeReader(),
        keccak256Hex: ethers.keccak256,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        bootstrapHandoff: fx.bootstrapHandoff,
        requiredDependencies: buildSepoliaDeps(false)
      });
      assert.equal(initialRec.ok, true);

    // Same contract addresses/txHashes/blocks, altered governanceMultisig -> rejected even with allowReconcileExistingVerified=true
    const govConflict = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: fx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: fx.makeReader({
        getGovernanceOwner: async () => ALT_GOV_SAFE,
        getContractGovernanceRole: async (_a, _m) => ALT_GOV_SAFE
      }),
      keccak256Hex: ethers.keccak256,
      governanceMultisig: ALT_GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      bootstrapHandoff: fx.bootstrapHandoff,
      requiredDependencies: buildSepoliaDeps(false),
      existingManifest: initialRec.manifest,
      existingCompanion: initialRec.companion,
      allowReconcileExistingVerified: true
    });
    assert.equal(govConflict.ok, false);
    assert.ok(govConflict.errors.some((e) => e.code === 'EXISTING_GOVERNANCE_CONFLICT'));

    // Same contract addresses/txHashes/blocks, altered emergencyGuardian -> rejected even with allowReconcileExistingVerified=true
    const guardianConflict = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: fx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: fx.makeReader({
        getEmergencyGuardian: async () => ALT_GUARDIAN
      }),
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: ALT_GUARDIAN,
      deployerAddress: DEPLOYER,
      bootstrapHandoff: fx.bootstrapHandoff,
      requiredDependencies: buildSepoliaDeps(false),
      existingManifest: initialRec.manifest,
      existingCompanion: initialRec.companion,
      allowReconcileExistingVerified: true
    });
    assert.equal(guardianConflict.ok, false);
    assert.ok(guardianConflict.errors.some((e) => e.code === 'EXISTING_GUARDIAN_CONFLICT'));

    // Direct persistence guard also rejects governance/guardian conflicts when reconciling existing pair
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164an-f6-'));
    try {
      const manifestPath = path.join(tmpDir, '11155111.manifest.json');
      const companionPath = path.join(tmpDir, '11155111.circuit-breaker.json');
      persistDeploymentManifestPairAtomic({
        manifest: initialRec.manifest!,
        companion: initialRec.companion!,
        manifestPath,
        companionPath
      });
      const altManifest: TestnetDeploymentManifest = {
        ...initialRec.manifest!,
        ownershipGovernance: {
          ...initialRec.manifest!.ownershipGovernance,
          expectedGovernanceAddress: ALT_GOV_SAFE,
          observedGovernanceOwner: ALT_GOV_SAFE
        }
      };
      const altCompanion: CompanionSecurityContractRecord = {
        ...initialRec.companion!,
        expectedGovernanceAddress: ALT_GOV_SAFE
      };
      assert.throws(
        () =>
          persistDeploymentManifestPairAtomic({
            manifest: altManifest,
            companion: altCompanion,
            manifestPath,
            companionPath,
            allowReconcileExistingVerified: true
          }),
        /EXISTING_GOVERNANCE_CONFLICT/
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
