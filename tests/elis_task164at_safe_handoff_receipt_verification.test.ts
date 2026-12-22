import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  DEPLOY_SCRIPT_CONTRACT_MAPPINGS,
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  reconcileDeploymentCaptureWithRpc,
  validateGovernanceAndDeployerConfig,
  validateSepoliaDeploymentReadiness,
  verifyBootstrapHandoffOnChainEvidence,
  type BootstrapHandoffEvidence,
  type ContractGovernanceRoleMethod,
  type OnChainManifestReceipt,
  type OnChainManifestTransaction,
  type RequiredDependencyAddressRecord
} from '../packages/contracts/src';
import {
  buildDualProviderQuorumManifestReader,
  type ReadOnlyManifestReaderWithGuardian
} from '../scripts/reconcile-sepolia-deployment';

const SEPOLIA_CHAIN_ID = 11155111;
const SOURCE_COMMIT = '6bc0685e7fcaa897e7392c07183f09ceacdf8898';

function deriveAddr(label: string): string {
  return ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(label)).slice(2, 42));
}

const GOV_SAFE = deriveAddr('164at-gov-safe');
const ALT_GOV_SAFE = deriveAddr('164at-alt-gov-safe');
const GUARDIAN = deriveAddr('164at-guardian');
const DEPLOYER = deriveAddr('164at-deployer');
const ALT_TARGET = deriveAddr('164at-alt-contract');
const WETH_SEPOLIA = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const USDC_SEPOLIA = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const ACROSS_SPOKE_SEPOLIA = '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662';
const DEFAULT_BYTECODE = '0x6080604052348015600f57600080fd5b50603f80601d6000396000f3fe';

const ZERO_ADDRESS_VALUE = '0x' + '00'.repeat(20);

const GOV_TRANSFERRED_TOPIC = ethers.id('GovernanceTransferred(address,address)');
const GOV_INITIATED_TOPIC = ethers.id('GovernanceTransferInitiated(address,address)');
const SAFE_EXEC_SUCCESS_TOPIC = ethers.id('ExecutionSuccess(bytes32,uint256)');
const SAFE_EXEC_FAILURE_TOPIC = ethers.id('ExecutionFailure(bytes32,uint256)');

const SAFE_IFACE = new ethers.Interface([
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)'
]);
const GOV_IFACE = new ethers.Interface([
  'function transferGovernance(address newGovernance)',
  'function acceptGovernance()'
]);

function encodeSafeExecTx(params: {
  to: string;
  value?: bigint;
  data: string;
  operation?: number;
}): string {
  return SAFE_IFACE.encodeFunctionData('execTransaction', [
    params.to,
    params.value ?? 0n,
    params.data,
    params.operation ?? 0,
    0n,
    0n,
    0n,
    ZERO_ADDRESS_VALUE,
    ZERO_ADDRESS_VALUE,
    '0x' + '11'.repeat(65)
  ]);
}

function buildSepoliaDeps(): Record<string, RequiredDependencyAddressRecord> {
  return {
    weth: {
      dependencyName: 'Wrapped Ether (Sepolia)',
      address: WETH_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'chains.data.ts',
      bytecodeVerified: false
    },
    usdc: {
      dependencyName: 'USD Coin (Sepolia)',
      address: USDC_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'chains.data.ts',
      bytecodeVerified: false
    },
    acrossV3SpokePool: {
      dependencyName: 'Across V3 SpokePool (Sepolia)',
      address: ACROSS_SPOKE_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'protocols/across.ts',
      bytecodeVerified: false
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

function makeTwoStepSafeFixture(seed = 'safe-base') {
  const transactions: any[] = [];
  const receipts: any[] = [];
  const bytecodeByAddr = new Map<string, string>();
  const addrByKey = new Map<string, string>();
  const receiptByHash = new Map<string, OnChainManifestReceipt>();
  const txByHash = new Map<string, OnChainManifestTransaction>();
  const returnsObj: Record<string, { internal_type: string; value: string }> = {};

  DEPLOY_SCRIPT_CONTRACT_MAPPINGS.forEach((spec, idx) => {
    const addr = deriveAddr(`164at-${seed}-${spec.contractName}-${idx}`);
    const txHash = ethers.keccak256(ethers.toUtf8Bytes(`164at-create-${seed}-${spec.contractName}`));
    const blockNumber = 8100000 + idx;
    const code = `${DEFAULT_BYTECODE}${idx.toString(16).padStart(2, '0')}aa`;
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
      chainId: SEPOLIA_CHAIN_ID,
      to: null,
      contractAddress: addr,
      logs: []
    });
  });

  const treasuryAddr = addrByKey.get('treasury')!;
  const feeControllerAddr = addrByKey.get('feeController')!;

  // Phase 1: Direct Deploy.s.sol transferGovernance(GOV_SAFE) calls
  const p1TreasuryTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164at-p1-treasury-${seed}`));
  const p1FeeCtrlTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164at-p1-feectrl-${seed}`));

  const addPhase1DirectCall = (hash: string, contractName: string, targetAddr: string, blockNumber: number) => {
    transactions.push({
      hash,
      transactionType: 'CALL',
      contractName,
      contractAddress: targetAddr,
      function: 'transferGovernance(address)',
      arguments: [GOV_SAFE],
      transaction: {
        from: DEPLOYER,
        to: targetAddr,
        chainId: `0x${SEPOLIA_CHAIN_ID.toString(16)}`
      }
    });
    receipts.push({
      transactionHash: hash,
      blockNumber: `0x${blockNumber.toString(16)}`,
      status: '0x1',
      to: targetAddr,
      contractAddress: null,
      logs: []
    });
    receiptByHash.set(hash.toLowerCase(), {
      transactionHash: hash,
      blockNumber,
      status: 1,
      chainId: SEPOLIA_CHAIN_ID,
      to: targetAddr,
      contractAddress: null,
      logs: [
        {
          address: targetAddr,
          topics: [GOV_INITIATED_TOPIC, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)],
          data: '0x'
        }
      ]
    });
    txByHash.set(hash.toLowerCase(), {
      hash,
      to: targetAddr,
      from: DEPLOYER,
      data: GOV_IFACE.encodeFunctionData('transferGovernance', [GOV_SAFE]),
      value: '0',
      chainId: SEPOLIA_CHAIN_ID
    });
  };
  addPhase1DirectCall(p1TreasuryTxHash, 'ElisTreasury', treasuryAddr, 8100020);
  addPhase1DirectCall(p1FeeCtrlTxHash, 'ElisFeeController', feeControllerAddr, 8100021);

  // Phase 2: Safe.execTransaction -> acceptGovernance() on Treasury & FeeController
  const p2TreasuryTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164at-p2-safe-treasury-${seed}`));
  const p2FeeCtrlTxHash = ethers.keccak256(ethers.toUtf8Bytes(`164at-p2-safe-feectrl-${seed}`));
  const safeTxHashTreasury = ethers.keccak256(ethers.toUtf8Bytes(`164at-safetx-treasury-${seed}`));
  const safeTxHashFeeCtrl = ethers.keccak256(ethers.toUtf8Bytes(`164at-safetx-feectrl-${seed}`));
  const acceptCalldata = GOV_IFACE.encodeFunctionData('acceptGovernance', []);

  const addPhase2SafeCall = (
    txHash: string,
    safeTxHash: string,
    targetAddr: string,
    blockNumber: number
  ) => {
    const outerData = encodeSafeExecTx({
      to: targetAddr,
      value: 0n,
      data: acceptCalldata,
      operation: 0
    });
    receiptByHash.set(txHash.toLowerCase(), {
      transactionHash: txHash,
      blockNumber,
      status: 1,
      chainId: SEPOLIA_CHAIN_ID,
      to: GOV_SAFE, // Outer tx destination is the Gnosis Safe!
      contractAddress: null,
      logs: [
        {
          address: targetAddr,
          topics: [GOV_TRANSFERRED_TOPIC, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)],
          data: '0x'
        },
        {
          address: GOV_SAFE,
          topics: [SAFE_EXEC_SUCCESS_TOPIC, safeTxHash],
          data: ethers.zeroPadValue('0x00', 32)
        }
      ]
    });
    txByHash.set(txHash.toLowerCase(), {
      hash: txHash,
      to: GOV_SAFE,
      from: deriveAddr(`164at-relayer-${seed}`),
      data: outerData,
      value: '0',
      chainId: SEPOLIA_CHAIN_ID
    });
  };

  addPhase2SafeCall(p2TreasuryTxHash, safeTxHashTreasury, treasuryAddr, 8100050);
  addPhase2SafeCall(p2FeeCtrlTxHash, safeTxHashFeeCtrl, feeControllerAddr, 8100051);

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
        handoffTxHash: p2TreasuryTxHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 8100050,
        chainId: SEPOLIA_CHAIN_ID,
        executionMode: 'SAFE_EXECUTION',
        expectedSafeAddress: GOV_SAFE,
        handoffPhase: 'PHASE_2_ACCEPTANCE',
        safeTxHash: safeTxHashTreasury
      },
      {
        targetKey: 'feeController',
        targetContractAddress: feeControllerAddr,
        handoffTxHash: p2FeeCtrlTxHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 8100051,
        chainId: SEPOLIA_CHAIN_ID,
        executionMode: 'SAFE_EXECUTION',
        expectedSafeAddress: GOV_SAFE,
        handoffPhase: 'PHASE_2_ACCEPTANCE',
        safeTxHash: safeTxHashFeeCtrl
      }
    ],
    phase1InitiationTransactions: [
      {
        targetKey: 'treasury',
        targetContractAddress: treasuryAddr,
        handoffTxHash: p1TreasuryTxHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 8100020,
        chainId: SEPOLIA_CHAIN_ID,
        executionMode: 'DIRECT',
        handoffPhase: 'PHASE_1_INITIATION'
      },
      {
        targetKey: 'feeController',
        targetContractAddress: feeControllerAddr,
        handoffTxHash: p1FeeCtrlTxHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 8100021,
        chainId: SEPOLIA_CHAIN_ID,
        executionMode: 'DIRECT',
        handoffPhase: 'PHASE_1_INITIATION'
      }
    ]
  };

  const makeReader = (overrides: Partial<ReadOnlyManifestReaderWithGuardian> = {}): ReadOnlyManifestReaderWithGuardian => ({
    getChainId: async () => SEPOLIA_CHAIN_ID,
    getCode: async (address: string) => {
      const lower = address.toLowerCase();
      if ([WETH_SEPOLIA.toLowerCase(), USDC_SEPOLIA.toLowerCase(), ACROSS_SPOKE_SEPOLIA.toLowerCase()].includes(lower)) {
        return DEFAULT_BYTECODE;
      }
      if (lower === GOV_SAFE.toLowerCase() || lower === ALT_GOV_SAFE.toLowerCase()) {
        return DEFAULT_BYTECODE;
      }
      return bytecodeByAddr.get(lower) ?? '0x';
    },
    getTransactionReceipt: async (hash: string) => receiptByHash.get(hash.toLowerCase()) ?? null,
    getTransaction: async (hash: string) => txByHash.get(hash.toLowerCase()) ?? null,
    getGovernanceOwner: async () => GOV_SAFE,
    getContractGovernanceRole: async (_addr: string, _role: ContractGovernanceRoleMethod) => GOV_SAFE,
    getEmergencyGuardian: async () => GUARDIAN,
    ...overrides
  });

  return {
    artifact: {
      transactions,
      receipts,
      returns: returnsObj,
      timestamp: 1797640000,
      chain: SEPOLIA_CHAIN_ID,
      commit: SOURCE_COMMIT
    },
    treasuryAddr,
    feeControllerAddr,
    p1TreasuryTxHash,
    p1FeeCtrlTxHash,
    p2TreasuryTxHash,
    p2FeeCtrlTxHash,
    safeTxHashTreasury,
    safeTxHashFeeCtrl,
    receiptByHash,
    txByHash,
    bootstrapHandoff,
    makeReader
  };
}

describe('TASK 164AT — Safe Multi-Transaction Governance Handoff Receipt Verification Hardening', () => {
  it('1 & 2. Accepts valid direct Treasury and FeeController handoffs independently', async () => {
    const fx = makeTwoStepSafeFixture('direct-single');
    const dirTreasuryHash = ethers.keccak256(ethers.toUtf8Bytes('direct-tres'));
    const dirFeeHash = ethers.keccak256(ethers.toUtf8Bytes('direct-fee'));

    fx.receiptByHash.set(dirTreasuryHash.toLowerCase(), {
      transactionHash: dirTreasuryHash,
      blockNumber: 8100060,
      status: 1,
      chainId: SEPOLIA_CHAIN_ID,
      to: fx.treasuryAddr,
      contractAddress: null,
      logs: [{ address: fx.treasuryAddr, topics: [GOV_TRANSFERRED_TOPIC, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
    });
    fx.txByHash.set(dirTreasuryHash.toLowerCase(), {
      hash: dirTreasuryHash,
      to: fx.treasuryAddr,
      data: GOV_IFACE.encodeFunctionData('transferGovernance', [GOV_SAFE]),
      chainId: SEPOLIA_CHAIN_ID
    });

    fx.receiptByHash.set(dirFeeHash.toLowerCase(), {
      transactionHash: dirFeeHash,
      blockNumber: 8100061,
      status: 1,
      chainId: SEPOLIA_CHAIN_ID,
      to: fx.feeControllerAddr,
      contractAddress: null,
      logs: [{ address: fx.feeControllerAddr, topics: [GOV_TRANSFERRED_TOPIC, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
    });
    fx.txByHash.set(dirFeeHash.toLowerCase(), {
      hash: dirFeeHash,
      to: fx.feeControllerAddr,
      data: GOV_IFACE.encodeFunctionData('transferGovernance', [GOV_SAFE]),
      chainId: SEPOLIA_CHAIN_ID
    });

    const tresDirect = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: dirTreasuryHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fx.treasuryAddr]
      },
      fx.makeReader()
    );
    assert.equal(tresDirect.verified, true, JSON.stringify(tresDirect.failures));

    const feeDirect = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: dirFeeHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fx.feeControllerAddr]
      },
      fx.makeReader()
    );
    assert.equal(feeDirect.verified, true, JSON.stringify(feeDirect.failures));
  });

  it('3 & 4. Accepts valid Safe-executed single Treasury handoff and FeeController handoff independently', async () => {
    const fx = makeTwoStepSafeFixture('safe-single');

    const safeTres = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: fx.p2TreasuryTxHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fx.treasuryAddr]
      },
      fx.makeReader()
    );
    assert.equal(safeTres.verified, true, JSON.stringify(safeTres.failures));

    const safeFee = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: fx.p2FeeCtrlTxHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fx.feeControllerAddr]
      },
      fx.makeReader()
    );
    assert.equal(safeFee.verified, true, JSON.stringify(safeFee.failures));
  });

  it('5, 6 & 7. Verifies two-contract Safe handoff where receipt.to == Safe and inner targets equal Treasury & FeeController end-to-end (12/12 ready)', async () => {
    const fx = makeTwoStepSafeFixture('safe-e2e');
    const quorumReader = buildDualProviderQuorumManifestReader({
      primaryOperator: 'alchemy',
      secondaryOperator: 'quicknode',
      primaryReader: fx.makeReader(),
      secondaryReader: fx.makeReader()
    });

    const handoffEv = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fx.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fx.treasuryAddr, fx.feeControllerAddr],
        requireAllTargetsTransferred: true
      },
      quorumReader
    );
    assert.equal(handoffEv.verified, true, JSON.stringify(handoffEv.failures));
    assert.equal(handoffEv.verifiedHandoffs?.length, 2);

    const tresRec = handoffEv.verifiedHandoffs?.find((h) => h.targetKey === 'treasury');
    const feeRec = handoffEv.verifiedHandoffs?.find((h) => h.targetKey === 'feeController');
    assert.equal(tresRec?.executionMode, 'SAFE_EXECUTION');
    assert.equal(tresRec?.outerReceiptTo, GOV_SAFE.toLowerCase());
    assert.equal(tresRec?.safeExecutionVerified, true);
    assert.equal(feeRec?.executionMode, 'SAFE_EXECUTION');
    assert.equal(feeRec?.outerReceiptTo, GOV_SAFE.toLowerCase());
    assert.equal(feeRec?.safeExecutionVerified, true);

    const reconcile = await reconcileDeploymentCaptureWithRpc({
      rawBroadcastArtifact: fx.artifact,
      expectedChainId: SEPOLIA_CHAIN_ID,
      rpcReader: quorumReader,
      keccak256Hex: ethers.keccak256,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      bootstrapHandoff: fx.bootstrapHandoff,
      requiredDependencies: buildSepoliaDeps()
    });
    assert.equal(reconcile.ok, true, JSON.stringify([...reconcile.errors, ...reconcile.violations]));
    assert.equal(reconcile.readinessResult?.ready, true);
    assert.equal(reconcile.readinessResult?.verifiedContractTargets, DEPLOY_SCRIPT_TOTAL_CONTRACTS);

    // Explicitly re-run validateSepoliaDeploymentReadiness with reconciled outputs
    const readiness = validateSepoliaDeploymentReadiness({
      manifest: reconcile.manifest!,
      companionCircuitBreaker: reconcile.companion!,
      onChainEvidence: reconcile.onChainEvidence,
      companionOnChainEvidence: reconcile.companionOnChainEvidence,
      deployerAddress: DEPLOYER,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      bootstrapHandoff: fx.bootstrapHandoff,
      onChainHandoffEvidence: reconcile.onChainHandoffEvidence
    });
    assert.equal(readiness.ready, true, JSON.stringify(readiness.violations));
    assert.equal(readiness.verifiedContractTargets, 12);
  });

  it('8, 9, 10 & 11. Rejects inner target mismatch, wrong Safe identity, wrong chain identity, and wrong hash association', async () => {
    // 8. Inner target mismatch in Safe execTransaction calldata
    const fxInnerMismatch = makeTwoStepSafeFixture('inner-mismatch');
    fxInnerMismatch.txByHash.set(fxInnerMismatch.p2TreasuryTxHash.toLowerCase(), {
      hash: fxInnerMismatch.p2TreasuryTxHash,
      to: GOV_SAFE,
      data: encodeSafeExecTx({
        to: ALT_TARGET, // Wrong inner target
        value: 0n,
        data: GOV_IFACE.encodeFunctionData('acceptGovernance', []),
        operation: 0
      }),
      chainId: SEPOLIA_CHAIN_ID
    });
    const r8 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxInnerMismatch.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxInnerMismatch.treasuryAddr, fxInnerMismatch.feeControllerAddr]
      },
      fxInnerMismatch.makeReader()
    );
    assert.equal(r8.verified, false);
    assert.ok(r8.failures.some((f) => f.includes('inner target')));

    // 9a. Wrong Safe identity on receipt.to
    const fxWrongSafeReceipt = makeTwoStepSafeFixture('wrong-safe-rec');
    fxWrongSafeReceipt.receiptByHash.set(fxWrongSafeReceipt.p2FeeCtrlTxHash.toLowerCase(), {
      ...fxWrongSafeReceipt.receiptByHash.get(fxWrongSafeReceipt.p2FeeCtrlTxHash.toLowerCase())!,
      to: ALT_GOV_SAFE
    });
    const r9a = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongSafeReceipt.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongSafeReceipt.treasuryAddr, fxWrongSafeReceipt.feeControllerAddr]
      },
      fxWrongSafeReceipt.makeReader()
    );
    assert.equal(r9a.verified, false);

    // 9b. Wrong Safe identity on expectedSafeAddress field
    const fxWrongSafeField = makeTwoStepSafeFixture('wrong-safe-field');
    fxWrongSafeField.bootstrapHandoff.handoffTransactions![0].expectedSafeAddress = ALT_GOV_SAFE;
    const r9b = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongSafeField.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongSafeField.treasuryAddr, fxWrongSafeField.feeControllerAddr]
      },
      fxWrongSafeField.makeReader()
    );
    assert.equal(r9b.verified, false);
    assert.ok(r9b.failures.some((f) => f.includes('expectedSafeAddress')));

    // 9c. Wrong Safe identity on tx.to
    const fxWrongSafeTx = makeTwoStepSafeFixture('wrong-safe-tx');
    fxWrongSafeTx.txByHash.set(fxWrongSafeTx.p2TreasuryTxHash.toLowerCase(), {
      ...fxWrongSafeTx.txByHash.get(fxWrongSafeTx.p2TreasuryTxHash.toLowerCase())!,
      to: ALT_GOV_SAFE
    });
    const r9c = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongSafeTx.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongSafeTx.treasuryAddr, fxWrongSafeTx.feeControllerAddr]
      },
      fxWrongSafeTx.makeReader()
    );
    assert.equal(r9c.verified, false);
    assert.ok(r9c.failures.some((f) => f.includes('Safe transaction.to')));

    // 10. Wrong chainId on Safe transaction
    const fxWrongChain = makeTwoStepSafeFixture('wrong-chain');
    fxWrongChain.txByHash.set(fxWrongChain.p2FeeCtrlTxHash.toLowerCase(), {
      ...fxWrongChain.txByHash.get(fxWrongChain.p2FeeCtrlTxHash.toLowerCase())!,
      chainId: 1 // Mainnet chainId!
    });
    const r10 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongChain.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongChain.treasuryAddr, fxWrongChain.feeControllerAddr]
      },
      fxWrongChain.makeReader()
    );
    assert.equal(r10.verified, false);
    assert.ok(r10.failures.some((f) => f.includes('chainId')));

    // 11. Wrong tx hash association on tx payload
    const fxWrongHash = makeTwoStepSafeFixture('wrong-hash');
    fxWrongHash.txByHash.set(fxWrongHash.p2TreasuryTxHash.toLowerCase(), {
      ...fxWrongHash.txByHash.get(fxWrongHash.p2TreasuryTxHash.toLowerCase())!,
      hash: fxWrongHash.p2FeeCtrlTxHash
    });
    const r11 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongHash.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongHash.treasuryAddr, fxWrongHash.feeControllerAddr]
      },
      fxWrongHash.makeReader()
    );
    assert.equal(r11.verified, false);
  });

  it('12, 13, 14, 15 & 16. Rejects missing Safe execution evidence, missing/mismatched events, mismatched final governance state, failed outer receipt, and failed Safe inner execution', async () => {
    // 12a. Outer receipt == Safe with status=1 & logs, BUT reader lacks getTransaction -> MUST FAIL
    const fxNoGetTx = makeTwoStepSafeFixture('no-get-tx');
    const readerNoGetTx = fxNoGetTx.makeReader();
    delete readerNoGetTx.getTransaction;
    const r12a = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxNoGetTx.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxNoGetTx.treasuryAddr, fxNoGetTx.feeControllerAddr]
      },
      readerNoGetTx
    );
    assert.equal(r12a.verified, false);
    assert.ok(r12a.failures.some((f) => f.includes('reader.getTransaction is required')));

    // 12b. Missing Safe ExecutionSuccess event on receipt
    const fxNoExecSuccess = makeTwoStepSafeFixture('no-exec-success');
    const origRec = fxNoExecSuccess.receiptByHash.get(fxNoExecSuccess.p2TreasuryTxHash.toLowerCase())!;
    fxNoExecSuccess.receiptByHash.set(fxNoExecSuccess.p2TreasuryTxHash.toLowerCase(), {
      ...origRec,
      logs: origRec.logs!.slice(0, 1) // keep GovernanceTransferred, drop Safe ExecutionSuccess
    });
    const r12b = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxNoExecSuccess.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxNoExecSuccess.treasuryAddr, fxNoExecSuccess.feeControllerAddr]
      },
      fxNoExecSuccess.makeReader()
    );
    assert.equal(r12b.verified, false);
    assert.ok(r12b.failures.some((f) => f.includes('Missing Safe ExecutionSuccess')));

    // 13. Mismatched GovernanceTransferred recipient event
    const fxWrongEvent = makeTwoStepSafeFixture('wrong-event');
    const rec13 = fxWrongEvent.receiptByHash.get(fxWrongEvent.p2FeeCtrlTxHash.toLowerCase())!;
    fxWrongEvent.receiptByHash.set(fxWrongEvent.p2FeeCtrlTxHash.toLowerCase(), {
      ...rec13,
      logs: [
        {
          address: fxWrongEvent.feeControllerAddr,
          topics: [GOV_TRANSFERRED_TOPIC, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(ALT_GOV_SAFE, 32)],
          data: '0x'
        },
        rec13.logs![1]
      ]
    });
    const r13 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongEvent.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongEvent.treasuryAddr, fxWrongEvent.feeControllerAddr]
      },
      fxWrongEvent.makeReader()
    );
    assert.equal(r13.verified, false);

    // 14. Mismatched final on-chain governance owner
    const fxWrongFinalState = makeTwoStepSafeFixture('wrong-final-state');
    const r14 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongFinalState.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongFinalState.treasuryAddr, fxWrongFinalState.feeControllerAddr]
      },
      fxWrongFinalState.makeReader({
        getGovernanceOwner: async (addr: string) =>
          addr.toLowerCase() === fxWrongFinalState.feeControllerAddr.toLowerCase() ? DEPLOYER : GOV_SAFE
      })
    );
    assert.equal(r14.verified, false);
    assert.equal(r14.governanceOwnerVerified, false);

    // 15. Failed outer receipt (status === 0)
    const fxOuterFail = makeTwoStepSafeFixture('outer-fail');
    fxOuterFail.receiptByHash.set(fxOuterFail.p2TreasuryTxHash.toLowerCase(), {
      ...fxOuterFail.receiptByHash.get(fxOuterFail.p2TreasuryTxHash.toLowerCase())!,
      status: 0
    });
    const r15 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxOuterFail.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxOuterFail.treasuryAddr, fxOuterFail.feeControllerAddr]
      },
      fxOuterFail.makeReader()
    );
    assert.equal(r15.verified, false);

    // 16a. Failed inner execution: status === 1 outer receipt BUT Safe ExecutionFailure event emitted!
    const fxInnerFailEvent = makeTwoStepSafeFixture('inner-fail-ev');
    const rec16 = fxInnerFailEvent.receiptByHash.get(fxInnerFailEvent.p2TreasuryTxHash.toLowerCase())!;
    fxInnerFailEvent.receiptByHash.set(fxInnerFailEvent.p2TreasuryTxHash.toLowerCase(), {
      ...rec16,
      logs: [
        rec16.logs![0],
        {
          address: GOV_SAFE,
          topics: [SAFE_EXEC_FAILURE_TOPIC, fxInnerFailEvent.safeTxHashTreasury],
          data: ethers.zeroPadValue('0x00', 32)
        }
      ]
    });
    const r16a = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxInnerFailEvent.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxInnerFailEvent.treasuryAddr, fxInnerFailEvent.feeControllerAddr]
      },
      fxInnerFailEvent.makeReader()
    );
    assert.equal(r16a.verified, false);
    assert.ok(r16a.failures.some((f) => f.includes('ExecutionFailure')));

    // 16b. Safe execTransaction attempts DELEGATECALL (operation = 1) -> MUST FAIL
    const fxDelegateCall = makeTwoStepSafeFixture('delegatecall');
    fxDelegateCall.txByHash.set(fxDelegateCall.p2FeeCtrlTxHash.toLowerCase(), {
      hash: fxDelegateCall.p2FeeCtrlTxHash,
      to: GOV_SAFE,
      data: encodeSafeExecTx({
        to: fxDelegateCall.feeControllerAddr,
        value: 0n,
        data: GOV_IFACE.encodeFunctionData('acceptGovernance', []),
        operation: 1
      }),
      chainId: SEPOLIA_CHAIN_ID
    });
    const r16b = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxDelegateCall.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxDelegateCall.treasuryAddr, fxDelegateCall.feeControllerAddr]
      },
      fxDelegateCall.makeReader()
    );
    assert.equal(r16b.verified, false);
    assert.ok(r16b.failures.some((f) => f.includes('CALL (0)')));

    // 16c. Safe execTransaction invokes wrong selector -> MUST FAIL
    const fxWrongSelector = makeTwoStepSafeFixture('wrong-selector');
    fxWrongSelector.txByHash.set(fxWrongSelector.p2TreasuryTxHash.toLowerCase(), {
      hash: fxWrongSelector.p2TreasuryTxHash,
      to: GOV_SAFE,
      data: encodeSafeExecTx({
        to: fxWrongSelector.treasuryAddr,
        value: 0n,
        data: '0xdeadbeef',
        operation: 0
      }),
      chainId: SEPOLIA_CHAIN_ID
    });
    const r16c = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxWrongSelector.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxWrongSelector.treasuryAddr, fxWrongSelector.feeControllerAddr]
      },
      fxWrongSelector.makeReader()
    );
    assert.equal(r16c.verified, false);
  });

  it('17 & 18. Rejects duplicate receipt/Safe events and cross-assigned Treasury/FeeController Safe evidence', async () => {
    // 17a. Duplicate Safe ExecutionSuccess txHash across both targets
    const fxDupSafeTx = makeTwoStepSafeFixture('dup-safetx');
    const recFee = fxDupSafeTx.receiptByHash.get(fxDupSafeTx.p2FeeCtrlTxHash.toLowerCase())!;
    fxDupSafeTx.receiptByHash.set(fxDupSafeTx.p2FeeCtrlTxHash.toLowerCase(), {
      ...recFee,
      logs: [
        recFee.logs![0],
        {
          address: GOV_SAFE,
          topics: [SAFE_EXEC_SUCCESS_TOPIC, fxDupSafeTx.safeTxHashTreasury], // duplicated safeTxHash!
          data: ethers.zeroPadValue('0x00', 32)
        }
      ]
    });
    fxDupSafeTx.bootstrapHandoff.handoffTransactions![1].safeTxHash = fxDupSafeTx.safeTxHashTreasury;
    const r17a = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxDupSafeTx.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxDupSafeTx.treasuryAddr, fxDupSafeTx.feeControllerAddr]
      },
      fxDupSafeTx.makeReader()
    );
    assert.equal(r17a.verified, false);
    assert.ok(r17a.failures.some((f) => f.includes('Duplicate Safe ExecutionSuccess txHash')));

    // 17b. Duplicate conflicting GovernanceTransferred event within same receipt
    const fxConflictingLog = makeTwoStepSafeFixture('conflict-log');
    const recT = fxConflictingLog.receiptByHash.get(fxConflictingLog.p2TreasuryTxHash.toLowerCase())!;
    fxConflictingLog.receiptByHash.set(fxConflictingLog.p2TreasuryTxHash.toLowerCase(), {
      ...recT,
      logs: [
        {
          address: fxConflictingLog.treasuryAddr,
          topics: [GOV_TRANSFERRED_TOPIC, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(ALT_GOV_SAFE, 32)],
          data: '0x'
        },
        ...recT.logs!
      ]
    });
    const r17b = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxConflictingLog.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxConflictingLog.treasuryAddr, fxConflictingLog.feeControllerAddr]
      },
      fxConflictingLog.makeReader()
    );
    assert.equal(r17b.verified, false);
    assert.equal(r17b.verifiedHandoffs?.find((h) => h.targetKey === 'treasury')?.governanceTransferEventVerified, false);

    // 18. Cross-assigned Treasury <-> FeeController Safe transactions
    const fxSwapped = makeTwoStepSafeFixture('cross-assigned');
    const orig0 = { ...fxSwapped.bootstrapHandoff.handoffTransactions![0] };
    const orig1 = { ...fxSwapped.bootstrapHandoff.handoffTransactions![1] };
    fxSwapped.bootstrapHandoff.handoffTransactions = [
      {
        ...orig0,
        handoffTxHash: orig1.handoffTxHash,
        safeTxHash: orig1.safeTxHash,
        handoffBlockNumber: orig1.handoffBlockNumber
      },
      {
        ...orig1,
        handoffTxHash: orig0.handoffTxHash,
        safeTxHash: orig0.safeTxHash,
        handoffBlockNumber: orig0.handoffBlockNumber
      }
    ];
    const r18 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxSwapped.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxSwapped.treasuryAddr, fxSwapped.feeControllerAddr]
      },
      fxSwapped.makeReader()
    );
    assert.equal(r18.verified, false);
    assert.equal(r18.verifiedHandoffs?.[0].safeExecutionVerified, false);
    assert.equal(r18.verifiedHandoffs?.[1].safeExecutionVerified, false);
  });

  it('19 & 20. Rejects reordered/incomplete handoff phases and malformed or ambiguous evidence', async () => {
    // 19a. Phase 1 GovernanceTransferInitiated-only receipt trying to pass as completed Phase 2
    const fxPhase1Only = makeTwoStepSafeFixture('phase1-only');
    fxPhase1Only.bootstrapHandoff.handoffTransactions![0] = {
      ...fxPhase1Only.bootstrapHandoff.phase1InitiationTransactions![0],
      handoffPhase: undefined
    };
    const r19a = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxPhase1Only.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxPhase1Only.treasuryAddr, fxPhase1Only.feeControllerAddr]
      },
      fxPhase1Only.makeReader()
    );
    assert.equal(r19a.verified, false);

    // 19b. Reordered Phase 1 > Phase 2 blockNumber
    const fxReordered = makeTwoStepSafeFixture('reordered');
    fxReordered.bootstrapHandoff.phase1InitiationTransactions![0].handoffBlockNumber = 8100999;
    const r19b = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxReordered.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxReordered.treasuryAddr, fxReordered.feeControllerAddr]
      },
      fxReordered.makeReader()
    );
    assert.equal(r19b.verified, false);
    assert.ok(r19b.failures.some((f) => f.includes('Reordered handoff phases')));

    // 19c. Overlapping Phase 1 txHash inside validateGovernanceAndDeployerConfig
    const fxOverlapP1 = makeTwoStepSafeFixture('overlap-p1');
    const evOk = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxOverlapP1.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxOverlapP1.treasuryAddr, fxOverlapP1.feeControllerAddr]
      },
      fxOverlapP1.makeReader()
    );
    fxOverlapP1.bootstrapHandoff.phase1InitiationTransactions![0].handoffTxHash =
      fxOverlapP1.bootstrapHandoff.handoffTransactions![0].handoffTxHash;
    const govOverlap = validateGovernanceAndDeployerConfig({
      environment: 'TESTNET',
      chainId: SEPOLIA_CHAIN_ID,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      expectedContractAddresses: [fxOverlapP1.treasuryAddr, fxOverlapP1.feeControllerAddr],
      bootstrapHandoff: fxOverlapP1.bootstrapHandoff,
      onChainHandoffEvidence: evOk
    });
    assert.equal(govOverlap.valid, false);
    assert.ok(govOverlap.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_DUPLICATE_TX_HASH'));

    // 20a. Malformed / null receipt.to in multi-record mode
    const fxNullTo = makeTwoStepSafeFixture('null-to');
    fxNullTo.receiptByHash.set(fxNullTo.p2TreasuryTxHash.toLowerCase(), {
      ...fxNullTo.receiptByHash.get(fxNullTo.p2TreasuryTxHash.toLowerCase())!,
      to: null
    });
    const r20a = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxNullTo.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxNullTo.treasuryAddr, fxNullTo.feeControllerAddr]
      },
      fxNullTo.makeReader()
    );
    assert.equal(r20a.verified, false);
    assert.ok(r20a.failures.some((f) => f.includes('Receipt.to missing/empty')));

    // 20b. Truncated Safe execTransaction calldata
    const fxTruncated = makeTwoStepSafeFixture('truncated-data');
    fxTruncated.txByHash.set(fxTruncated.p2FeeCtrlTxHash.toLowerCase(), {
      hash: fxTruncated.p2FeeCtrlTxHash,
      to: GOV_SAFE,
      data: '0x6a761202deadbeef',
      chainId: SEPOLIA_CHAIN_ID
    });
    const r20b = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxTruncated.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxTruncated.treasuryAddr, fxTruncated.feeControllerAddr]
      },
      fxTruncated.makeReader()
    );
    assert.equal(r20b.verified, false);
    assert.ok(r20b.failures.some((f) => f.includes('Truncated Safe execTransaction')));

    // 20c. Mode declaration mismatch: SAFE_EXECUTION declared in validateGovernanceAndDeployerConfig without safeExecutionVerified
    const fxForgedEv = makeTwoStepSafeFixture('forged-ev');
    const cleanEv = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: fxForgedEv.bootstrapHandoff,
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [fxForgedEv.treasuryAddr, fxForgedEv.feeControllerAddr]
      },
      fxForgedEv.makeReader()
    );
    cleanEv.verifiedHandoffs![0].safeExecutionVerified = false;
    const govRes20c = validateGovernanceAndDeployerConfig({
      environment: 'TESTNET',
      chainId: SEPOLIA_CHAIN_ID,
      governanceMultisig: GOV_SAFE,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      expectedContractAddresses: [fxForgedEv.treasuryAddr, fxForgedEv.feeControllerAddr],
      bootstrapHandoff: fxForgedEv.bootstrapHandoff,
      onChainHandoffEvidence: cleanEv
    });
    assert.equal(govRes20c.valid, false);
    assert.ok(govRes20c.violations.some((v) => v.code === 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID'));
  });
});
