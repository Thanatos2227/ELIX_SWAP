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
  verifyBootstrapHandoffOnChainEvidence,
  type BootstrapHandoffEvidence,
  type CompanionSecurityContractRecord,
  type ContractGovernanceRoleMethod,
  type OnChainManifestReceipt,
  type RequiredDependencyAddressRecord,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import { persistDeploymentManifestPairAtomic } from '../scripts/deployment-persistence';
import {
  buildDualProviderQuorumManifestReader,
  executeDeploymentEvidenceCaptureWorkflow,
  type ReadOnlyManifestReaderWithGuardian
} from '../scripts/reconcile-sepolia-deployment';

const SEPOLIA_CHAIN_ID = 11155111;
const SOURCE_COMMIT = '6bc0685e7fcaa897e7392c07183f09ceacdf8898';

function deriveAddr(label: string): string {
  return ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(label)).slice(2, 42));
}

const GOV_SAFE = deriveAddr('164ap-gov-safe');
const ALT_GOV_SAFE = deriveAddr('164ap-alt-gov-safe');
const GUARDIAN = deriveAddr('164ap-guardian');
const DEPLOYER = deriveAddr('164ap-deployer');
const ANVIL_0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const PLACEHOLDER_SOPHIA = '0x742d35cc6634c0532925a3b844bc454e4438f44e';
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

function makeDualHandoffFixture(seed = '164ap') {
  const transactions: any[] = [];
  const receipts: any[] = [];
  const bytecodeByAddr = new Map<string, string>();
  const addrByKey = new Map<string, string>();
  const receiptByHash = new Map<string, OnChainManifestReceipt>();
  const returnsObj: Record<string, { internal_type: string; value: string }> = {};

  DEPLOY_SCRIPT_CONTRACT_MAPPINGS.forEach((spec, idx) => {
    const addr = deriveAddr(`164ap-${seed}-${spec.contractName}-${idx}`);
    const txHash = ethers.keccak256(ethers.toUtf8Bytes(`164ap-tx-${seed}-${spec.contractName}`));
    const blockNumber = 7950000 + idx;
    const code = `${DEFAULT_BYTECODE}${idx.toString(16).padStart(2, '0')}cc`;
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
  const treasuryTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164ap-handoff-treasury-${seed}`));
  const feeCtrlTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164ap-handoff-feectrl-${seed}`));
  const govTransferredTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));

  transactions.push({
    hash: treasuryTxHash,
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
  receipts.push({
    transactionHash: treasuryTxHash,
    blockNumber: `0x${(7950050).toString(16)}`,
    status: '0x1',
    to: treasuryAddr,
    contractAddress: null,
    logs: []
  });
  receiptByHash.set(treasuryTxHash.toLowerCase(), {
    transactionHash: treasuryTxHash,
    blockNumber: 7950050,
    status: 1,
    to: treasuryAddr,
    contractAddress: null,
    logs: [
      {
        address: treasuryAddr,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)],
        data: '0x'
      }
    ]
  });

  transactions.push({
    hash: feeCtrlTxHash,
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
    transactionHash: feeCtrlTxHash,
    blockNumber: `0x${(7950051).toString(16)}`,
    status: '0x1',
    to: feeControllerAddr,
    contractAddress: null,
    logs: []
  });
  receiptByHash.set(feeCtrlTxHash.toLowerCase(), {
    transactionHash: feeCtrlTxHash,
    blockNumber: 7950051,
    status: 1,
    to: feeControllerAddr,
    contractAddress: null,
    logs: [
      {
        address: feeControllerAddr,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)],
        data: '0x'
      }
    ]
  });

  const artifact = {
    transactions,
    receipts,
    returns: returnsObj,
    timestamp: 1797620000,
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

  const bootstrapHandoff: BootstrapHandoffEvidence = {
    bootstrapDeployer: DEPLOYER,
    handoffTargetGovernance: GOV_SAFE,
    handoffStatus: 'VERIFIED',
    handoffTxHash: null,
    handoffReceiptVerified: true,
    handoffTransactions: [
      {
        targetKey: 'treasury',
        targetContractAddress: treasuryAddr,
        handoffTxHash: treasuryTxHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 7950050,
        chainId: SEPOLIA_CHAIN_ID
      },
      {
        targetKey: 'feeController',
        targetContractAddress: feeControllerAddr,
        handoffTxHash: feeCtrlTxHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 7950051,
        chainId: SEPOLIA_CHAIN_ID
      }
    ]
  };

  return {
    artifact,
    addrByKey,
    treasuryAddr,
    feeControllerAddr,
    treasuryTxHash,
    feeCtrlTxHash,
    receiptByHash,
    govTransferredTopic,
    bootstrapHandoff,
    makeReader
  };
}

describe('Task 164AP — Residual Findings Remediation Suite', () => {
  it('FINDING-164AO-1: Positive 2-handoff 12/12 reconciliation & E2E verification via 2/2 dual-RPC quorum reader (no last-write-wins)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164ap-pos-'));
    try {
      const fx = makeDualHandoffFixture('pos');
      const parsed = parseFoundryBroadcastArtifact(fx.artifact, SEPOLIA_CHAIN_ID);
      assert.equal(parsed.valid, true, JSON.stringify(parsed.errors));
      assert.equal(parsed.artifact!.bootstrapHandoffCalls.length, 2);
      // Multiple distinct handoff hashes MUST NOT select a single hash via last-write-wins
      assert.equal(parsed.artifact!.detectedBootstrapHandoffTxHash, null);

      const broadcastPath = path.join(tmpDir, 'run-latest.json');
      const manifestPath = path.join(tmpDir, '11155111.manifest.json');
      const companionPath = path.join(tmpDir, '11155111.circuit-breaker.json');
      fs.writeFileSync(broadcastPath, JSON.stringify(fx.artifact));

      const fetchedHashes: string[] = [];
      const wrapReader = (base: ReadOnlyManifestReaderWithGuardian): ReadOnlyManifestReaderWithGuardian => ({
        ...base,
        getTransactionReceipt: async (hash: string) => {
          fetchedHashes.push(hash.toLowerCase());
          return base.getTransactionReceipt!(hash);
        }
      });

      const quorumReader = buildDualProviderQuorumManifestReader({
        primaryOperator: 'alchemy',
        secondaryOperator: 'quicknode',
        primaryReader: wrapReader(fx.makeReader()),
        secondaryReader: wrapReader(fx.makeReader())
      });

      const wf = await executeDeploymentEvidenceCaptureWorkflow({
        broadcastArtifactPath: broadcastPath,
        manifestPath,
        companionPath,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: quorumReader,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        requiredDependencies: buildSepoliaDeps(false),
        dryRun: false
      });
      assert.equal(wf.ok, true, JSON.stringify(wf.errors));
      assert.equal(wf.postPersistReadiness?.ready, true);
      assert.equal(wf.postPersistReadiness?.verifiedContractTargets, 12);

      // Both handoff receipts were independently fetched via both providers
      assert.equal(fetchedHashes.filter((h) => h === fx.treasuryTxHash.toLowerCase()).length >= 2, true);
      assert.equal(fetchedHashes.filter((h) => h === fx.feeCtrlTxHash.toLowerCase()).length >= 2, true);
      assert.equal(wf.reconcileResult?.onChainHandoffEvidence?.verifiedHandoffs?.length, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('FINDING-164AO-1: Rejects missing, duplicate, unexpected, wrong-recipient, wrong-hash, reverted, unavailable, RPC-disagreeing, and conflicting handoffs', async () => {
    // 1. Treasury handoff missing (only feeController CALL tx & log)
    const fxNoTreasury = makeDualHandoffFixture('no-tres');
    fxNoTreasury.artifact.transactions = fxNoTreasury.artifact.transactions.filter(
      (t) => t.hash !== fxNoTreasury.treasuryTxHash
    );
    const noTresRes = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          ...fxNoTreasury.bootstrapHandoff,
          handoffTransactions: [fxNoTreasury.bootstrapHandoff.handoffTransactions![1]]
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxNoTreasury.treasuryAddr, fxNoTreasury.feeControllerAddr]
      },
      fxNoTreasury.makeReader()
    );
    assert.equal(noTresRes.verified, false);
    assert.ok(noTresRes.failures.some((f) => f.includes('ElisTreasury')));

    // 2. FeeController handoff missing (only treasury tx/log, attempting to prove both from 1 tx)
    const noFeeRes = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          ...fxNoTreasury.bootstrapHandoff,
          handoffTxHash: fxNoTreasury.treasuryTxHash,
          handoffTransactions: undefined
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxNoTreasury.treasuryAddr, fxNoTreasury.feeControllerAddr],
        requireAllTargetsTransferred: true
      },
      fxNoTreasury.makeReader()
    );
    assert.equal(noFeeRes.verified, false);
    assert.ok(noFeeRes.failures.some((f) => f.includes(fxNoTreasury.feeControllerAddr.toLowerCase())));

    // 3. Duplicate Treasury handoff in broadcast artifact AND in handoffTransactions
    const fxDupTres = makeDualHandoffFixture('dup-tres');
    const dupTresHash = ethers.keccak256(ethers.toUtf8Bytes('dup-tres-call'));
    fxDupTres.artifact.transactions.push({
      hash: dupTresHash,
      transactionType: 'CALL',
      contractName: 'ElisTreasury',
      contractAddress: fxDupTres.treasuryAddr,
      function: 'transferGovernance(address)',
      arguments: [GOV_SAFE],
      transaction: { from: DEPLOYER, to: fxDupTres.treasuryAddr, chainId: `0x${SEPOLIA_CHAIN_ID.toString(16)}` }
    });
    fxDupTres.artifact.receipts.push({
      transactionHash: dupTresHash,
      blockNumber: '0x795040',
      status: '0x1',
      to: fxDupTres.treasuryAddr,
      contractAddress: null,
      logs: []
    });
    const parsedDupTres = parseFoundryBroadcastArtifact(fxDupTres.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(parsedDupTres.valid, false);
    assert.ok(parsedDupTres.errors.some((e) => e.code === 'DUPLICATE_BOOTSTRAP_HANDOFF_CALL'));

    const dupTresEv = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          ...fxNoTreasury.bootstrapHandoff,
          handoffTransactions: [
            fxNoTreasury.bootstrapHandoff.handoffTransactions![0],
            { ...fxNoTreasury.bootstrapHandoff.handoffTransactions![0], handoffTxHash: dupTresHash }
          ]
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxNoTreasury.treasuryAddr, fxNoTreasury.feeControllerAddr]
      },
      fxNoTreasury.makeReader()
    );
    assert.equal(dupTresEv.verified, false);
    assert.ok(dupTresEv.failures.some((f) => f.includes('Duplicate bootstrap handoff record')));

    // 4. Duplicate FeeController handoff in broadcast artifact
    const fxDupFee = makeDualHandoffFixture('dup-fee');
    const dupFeeHash = ethers.keccak256(ethers.toUtf8Bytes('dup-fee-call'));
    fxDupFee.artifact.transactions.push({
      hash: dupFeeHash,
      transactionType: 'CALL',
      contractName: 'ElisFeeController',
      contractAddress: fxDupFee.feeControllerAddr,
      function: 'transferGovernance(address)',
      arguments: [GOV_SAFE],
      transaction: { from: DEPLOYER, to: fxDupFee.feeControllerAddr, chainId: `0x${SEPOLIA_CHAIN_ID.toString(16)}` }
    });
    fxDupFee.artifact.receipts.push({
      transactionHash: dupFeeHash,
      blockNumber: '0x795041',
      status: '0x1',
      to: fxDupFee.feeControllerAddr,
      contractAddress: null,
      logs: []
    });
    const parsedDupFee = parseFoundryBroadcastArtifact(fxDupFee.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(parsedDupFee.valid, false);
    assert.ok(parsedDupFee.errors.some((e) => e.code === 'DUPLICATE_BOOTSTRAP_HANDOFF_CALL'));

    // 5. Unexpected handoff target
    const fxUnexp = makeDualHandoffFixture('unexp');
    const unexpHash = ethers.keccak256(ethers.toUtf8Bytes('unexp-call'));
    fxUnexp.artifact.transactions.push({
      hash: unexpHash,
      transactionType: 'CALL',
      contractName: 'ElisRouter',
      contractAddress: fxUnexp.addrByKey.get('unifiedRouter'),
      function: 'transferGovernance(address)',
      arguments: [GOV_SAFE],
      transaction: {
        from: DEPLOYER,
        to: fxUnexp.addrByKey.get('unifiedRouter'),
        chainId: `0x${SEPOLIA_CHAIN_ID.toString(16)}`
      }
    });
    fxUnexp.artifact.receipts.push({
      transactionHash: unexpHash,
      blockNumber: '0x795042',
      status: '0x1',
      to: fxUnexp.addrByKey.get('unifiedRouter'),
      contractAddress: null,
      logs: []
    });
    const parsedUnexp = parseFoundryBroadcastArtifact(fxUnexp.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(parsedUnexp.valid, false);
    assert.ok(parsedUnexp.errors.some((e) => e.code === 'UNEXPECTED_BOOTSTRAP_HANDOFF_TARGET'));

    // 6. Wrong governance recipient in second handoff log (even though first handoff is valid)
    const fxWrongRec = makeDualHandoffFixture('wrong-rec');
    fxWrongRec.receiptByHash.set(fxWrongRec.feeCtrlTxHash.toLowerCase(), {
      transactionHash: fxWrongRec.feeCtrlTxHash,
      blockNumber: 7950051,
      status: 1,
      to: fxWrongRec.feeControllerAddr,
      contractAddress: null,
      logs: [
        {
          address: fxWrongRec.feeControllerAddr,
          topics: [fxWrongRec.govTransferredTopic, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(ALT_GOV_SAFE, 32)],
          data: '0x'
        }
      ]
    });
    const wrongRecEv = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongRec.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongRec.treasuryAddr, fxWrongRec.feeControllerAddr]
      },
      fxWrongRec.makeReader()
    );
    assert.equal(wrongRecEv.verified, false);
    assert.equal(wrongRecEv.verifiedHandoffs?.find((h) => h.targetKey === 'treasury')?.governanceTransferEventVerified, true);
    assert.equal(wrongRecEv.verifiedHandoffs?.find((h) => h.targetKey === 'feeController')?.governanceTransferEventVerified, false);

    // 7. Incorrect receipt hash on second handoff
    const fxBadHash = makeDualHandoffFixture('bad-hash');
    const origFeeRec = fxBadHash.receiptByHash.get(fxBadHash.feeCtrlTxHash.toLowerCase())!;
    fxBadHash.receiptByHash.set(fxBadHash.feeCtrlTxHash.toLowerCase(), {
      ...origFeeRec,
      transactionHash: fxBadHash.treasuryTxHash
    });
    const badHashEv = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxBadHash.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxBadHash.treasuryAddr, fxBadHash.feeControllerAddr]
      },
      fxBadHash.makeReader()
    );
    assert.equal(badHashEv.verified, false);

    // 8. Reverted receipt on second handoff (status = 0)
    const fxReverted = makeDualHandoffFixture('reverted');
    fxReverted.receiptByHash.set(fxReverted.feeCtrlTxHash.toLowerCase(), {
      ...fxReverted.receiptByHash.get(fxReverted.feeCtrlTxHash.toLowerCase())!,
      status: 0
    });
    const revertedEv = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxReverted.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxReverted.treasuryAddr, fxReverted.feeControllerAddr]
      },
      fxReverted.makeReader()
    );
    assert.equal(revertedEv.verified, false);

    // 9. One receipt unavailable (null)
    const fxUnavailable = makeDualHandoffFixture('unavail');
    fxUnavailable.receiptByHash.delete(fxUnavailable.feeCtrlTxHash.toLowerCase());
    const unavailRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: fxUnavailable.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: fxUnavailable.makeReader(),
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      bootstrapHandoff: fxUnavailable.bootstrapHandoff,
      requiredDependencies: buildSepoliaDeps(false)
    });
    assert.equal(unavailRes.ok, false);
    assert.notEqual(unavailRes.readinessResult?.ready, true);

    // 10. 2/2 RPC disagreement on second handoff receipt -> fails closed
    const fxDisagree = makeDualHandoffFixture('disagree');
    const disagreeQuorum = buildDualProviderQuorumManifestReader({
      primaryOperator: 'op-a',
      secondaryOperator: 'op-b',
      primaryReader: fxDisagree.makeReader(),
      secondaryReader: fxDisagree.makeReader({
        getTransactionReceipt: async (hash: string) => {
          const base = fxDisagree.receiptByHash.get(hash.toLowerCase()) ?? null;
          if (base && hash.toLowerCase() === fxDisagree.feeCtrlTxHash.toLowerCase()) {
            return { ...base, status: 0 };
          }
          return base;
        }
      })
    });
    const disagreeEv = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxDisagree.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxDisagree.treasuryAddr, fxDisagree.feeControllerAddr]
      },
      disagreeQuorum
    );
    assert.equal(disagreeEv.verified, false);
    assert.ok(disagreeEv.failures.some((f) => f.includes('RPC_QUORUM_DISAGREEMENT')));

    // 11. Conflicting recipient args between handoff 1 and handoff 2 in artifact -> rejected in parser
    const fxConflictArgs = makeDualHandoffFixture('conflict-args');
    fxConflictArgs.artifact.transactions[fxConflictArgs.artifact.transactions.length - 1].arguments = [ALT_GOV_SAFE];
    const parsedConflict = parseFoundryBroadcastArtifact(fxConflictArgs.artifact, SEPOLIA_CHAIN_ID);
    assert.equal(parsedConflict.valid, false);
    assert.ok(parsedConflict.errors.some((e) => e.code === 'CONFLICTING_BOOTSTRAP_HANDOFF_RECIPIENTS'));

    // 12. Artifact has two handoff txs but caller omits handoffTransactions (tries old single hash) -> rejected
    const fxNoArray = makeDualHandoffFixture('no-array');
    const noArrayRes = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: fxNoArray.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: fxNoArray.makeReader(),
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      bootstrapHandoff: {
        bootstrapDeployer: DEPLOYER,
        handoffTargetGovernance: GOV_SAFE,
        handoffStatus: 'VERIFIED',
        handoffTxHash: fxNoArray.treasuryTxHash,
        handoffReceiptVerified: true
      },
      requiredDependencies: buildSepoliaDeps(false)
    });
    assert.equal(noArrayRes.ok, false);
    assert.ok(noArrayRes.errors.some((e) => e.code === 'BOOTSTRAP_HANDOFF_MULTI_TX_REQUIRED'));

    // 13. Shared identical txHash duplicated across both handoffTransactions entries -> rejected
    const dupHashEv = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffReceiptVerified: true,
          handoffTransactions: [
            {
              targetKey: 'treasury',
              targetContractAddress: fxNoTreasury.treasuryAddr,
              handoffTxHash: fxNoTreasury.treasuryTxHash,
              chainId: SEPOLIA_CHAIN_ID
            },
            {
              targetKey: 'feeController',
              targetContractAddress: fxNoTreasury.feeControllerAddr,
              handoffTxHash: fxNoTreasury.treasuryTxHash,
              chainId: SEPOLIA_CHAIN_ID
            }
          ]
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxNoTreasury.treasuryAddr, fxNoTreasury.feeControllerAddr]
      },
      fxNoTreasury.makeReader()
    );
    assert.equal(dupHashEv.verified, false);
    assert.ok(dupHashEv.failures.some((f) => f.includes('Duplicate/ambiguous handoffTxHash')));
  });

  it('FINDING-164AO-2: Rejects missing, empty, null, invalid, zero, placeholder, Anvil, and mismatched existing VERIFIED identities across capture & persistence', async () => {
    const fx = makeDualHandoffFixture('f2-id');
    const base = await reconcileDeploymentCaptureWithRpc({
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
    assert.equal(base.ok, true, JSON.stringify(base.errors));

    const badValues: Array<{ label: string; value: any; expectedPattern: RegExp }> = [
      { label: 'undefined', value: undefined, expectedPattern: /EXISTING_MISSING_/ },
      { label: 'null', value: null, expectedPattern: /EXISTING_MISSING_/ },
      { label: 'empty string', value: '', expectedPattern: /EXISTING_MISSING_/ },
      { label: 'whitespace string', value: '   ', expectedPattern: /EXISTING_MISSING_/ },
      { label: 'invalid format', value: 'not-an-address', expectedPattern: /EXISTING_INVALID_/ },
      { label: 'zero address', value: ethers.ZeroAddress, expectedPattern: /EXISTING_INVALID_/ },
      { label: 'placeholder address', value: PLACEHOLDER_SOPHIA, expectedPattern: /EXISTING_INVALID_/ },
      { label: 'Anvil address', value: ANVIL_0, expectedPattern: /EXISTING_INVALID_/ }
    ];

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164ap-id-'));
    try {
      const mPath = path.join(tmpDir, '11155111.manifest.json');
      const cPath = path.join(tmpDir, '11155111.circuit-breaker.json');

      for (const bv of badValues) {
        // Test bad governance on existing VERIFIED core manifest with allowReconcileExistingVerified=true
        const badGovM: TestnetDeploymentManifest = {
          ...base.manifest!,
          ownershipGovernance: {
            ...base.manifest!.ownershipGovernance,
            expectedGovernanceAddress: bv.value
          }
        };
        const rGov = await reconcileDeploymentCaptureWithRpc({
          rawBroadcastArtifact: fx.artifact,
          expectedChainId: SEPOLIA_CHAIN_ID,
          rpcReader: fx.makeReader(),
          keccak256Hex: ethers.keccak256,
          governanceMultisig: GOV_SAFE,
          emergencyGuardian: GUARDIAN,
          deployerAddress: DEPLOYER,
          bootstrapHandoff: fx.bootstrapHandoff,
          requiredDependencies: buildSepoliaDeps(false),
          existingManifest: badGovM,
          existingCompanion: base.companion,
          allowReconcileExistingVerified: true
        });
        assert.equal(rGov.ok, false, `Bad existing governance (${bv.label}) must fail closed`);
        assert.ok(rGov.errors.some((e) => bv.expectedPattern.test(e.code)), JSON.stringify(rGov.errors));

        // Test bad guardian on existing VERIFIED core manifest with allowReconcileExistingVerified=true
        const badGuardM: TestnetDeploymentManifest = {
          ...base.manifest!,
          ownershipGovernance: {
            ...base.manifest!.ownershipGovernance,
            emergencyPauseGuardian: bv.value
          }
        };
        const rGuard = await reconcileDeploymentCaptureWithRpc({
          rawBroadcastArtifact: fx.artifact,
          expectedChainId: SEPOLIA_CHAIN_ID,
          rpcReader: fx.makeReader(),
          keccak256Hex: ethers.keccak256,
          governanceMultisig: GOV_SAFE,
          emergencyGuardian: GUARDIAN,
          deployerAddress: DEPLOYER,
          bootstrapHandoff: fx.bootstrapHandoff,
          requiredDependencies: buildSepoliaDeps(false),
          existingManifest: badGuardM,
          existingCompanion: base.companion,
          allowReconcileExistingVerified: true
        });
        assert.equal(rGuard.ok, false, `Bad existing guardian (${bv.label}) must fail closed`);
        assert.ok(rGuard.errors.some((e) => bv.expectedPattern.test(e.code)), JSON.stringify(rGuard.errors));

        // Persistence layer also rejects invalid existing manifest identity under allowReconcileExistingVerified=true
        fs.writeFileSync(mPath, JSON.stringify(badGovM));
        fs.writeFileSync(cPath, JSON.stringify(base.companion!));
        assert.throws(
          () =>
            persistDeploymentManifestPairAtomic({
              manifest: base.manifest!,
              companion: base.companion!,
              manifestPath: mPath,
              companionPath: cPath,
              allowReconcileExistingVerified: true
            }),
          bv.expectedPattern
        );
      }

      // Mismatched existing core vs companion identity rejected
      const altComp: CompanionSecurityContractRecord = {
        ...base.companion!,
        expectedGovernanceAddress: ALT_GOV_SAFE
      };
      const coreCompMismatch = await reconcileDeploymentCaptureWithRpc({
        rawBroadcastArtifact: fx.artifact,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: fx.makeReader(),
        keccak256Hex: ethers.keccak256,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        bootstrapHandoff: fx.bootstrapHandoff,
        requiredDependencies: buildSepoliaDeps(false),
        existingManifest: base.manifest,
        existingCompanion: altComp,
        allowReconcileExistingVerified: true
      });
      assert.equal(coreCompMismatch.ok, false);
      assert.ok(
        coreCompMismatch.errors.some((e) => e.code === 'EXISTING_GOVERNANCE_CONFLICT') &&
          coreCompMismatch.errors.some((e) => e.code === 'EXISTING_CORE_COMPANION_IDENTITY_MISMATCH')
      );

      // Valid unchanged identities succeed cleanly under allowReconcileExistingVerified=true
      const validReconcile = await reconcileDeploymentCaptureWithRpc({
        rawBroadcastArtifact: fx.artifact,
        expectedChainId: SEPOLIA_CHAIN_ID,
        rpcReader: fx.makeReader(),
        keccak256Hex: ethers.keccak256,
        governanceMultisig: GOV_SAFE,
        emergencyGuardian: GUARDIAN,
        deployerAddress: DEPLOYER,
        bootstrapHandoff: fx.bootstrapHandoff,
        requiredDependencies: buildSepoliaDeps(false),
        existingManifest: base.manifest,
        existingCompanion: base.companion,
        allowReconcileExistingVerified: true
      });
      assert.equal(validReconcile.ok, true, JSON.stringify(validReconcile.errors));
      assert.equal(validReconcile.reconciledExisting, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
