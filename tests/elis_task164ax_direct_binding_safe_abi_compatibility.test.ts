import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  verifyBootstrapHandoffOnChainEvidence,
  type BootstrapHandoffEvidence,
  type OnChainManifestReader,
  type OnChainManifestReceipt,
  type OnChainManifestTransaction
} from '../packages/contracts/src';
import { buildDualProviderQuorumManifestReader, type ReadOnlyManifestReaderWithGuardian } from '../scripts/reconcile-sepolia-deployment';

function deriveAddr(label: string): string {
  return ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(`164ax-${label}`)).slice(2, 42));
}

const SEPOLIA = 11155111;
const DEPLOYER = deriveAddr('deployer');
const GOV_SAFE = deriveAddr('gov-safe');
const GUARDIAN = deriveAddr('guardian');
const ALT_SAFE = deriveAddr('alt-safe');
const ALT_CONTRACT = deriveAddr('alt-contract');
const MULTISEND = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D';
const ZERO_B32 = '0x' + '00'.repeat(32);

const TOPIC_GOV_INITIATED = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferInitiated(address,address)'));
const TOPIC_GOV_TRANSFERRED = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));
const TOPIC_SAFE_SUCCESS = ethers.keccak256(ethers.toUtf8Bytes('ExecutionSuccess(bytes32,uint256)'));
const TOPIC_SAFE_FAILURE = ethers.keccak256(ethers.toUtf8Bytes('ExecutionFailure(bytes32,uint256)'));
const TOPIC_BOGUS_EVENT = ethers.keccak256(ethers.toUtf8Bytes('ExecutionBogus(bytes32,uint256)'));

const SAFE_EXEC_IFACE = new ethers.Interface([
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address payable refundReceiver,bytes signatures) returns (bool success)'
]);
const GOV_IFACE = new ethers.Interface([
  'function transferGovernance(address newGovernance)',
  'function acceptGovernance()',
  'function setProtocolFeeBps(uint256 bps)'
]);
const MULTISEND_IFACE = new ethers.Interface(['function multiSend(bytes transactions)']);

function encodeSafeExec(to: string, value: bigint, innerData: string, operation = 0): string {
  return SAFE_EXEC_IFACE.encodeFunctionData('execTransaction', [
    to,
    value,
    innerData,
    operation,
    0n,
    0n,
    0n,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    '0x' + '11'.repeat(65)
  ]);
}

function makeFixture(seed: string) {
  const treasuryAddr = deriveAddr(`${seed}-treasury`);
  const feeControllerAddr = deriveAddr(`${seed}-feeController`);
  const transferCall = GOV_IFACE.encodeFunctionData('transferGovernance', [GOV_SAFE]);
  const wrongTransferCall = GOV_IFACE.encodeFunctionData('transferGovernance', [ALT_SAFE]);
  const acceptCall = GOV_IFACE.encodeFunctionData('acceptGovernance', []);
  const wrongSelectorCall = GOV_IFACE.encodeFunctionData('setProtocolFeeBps', [5n]);

  const p1TresHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-p1-tres`));
  const p1FeeHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-p1-fee`));
  const p2TresHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-p2-tres`));
  const p2FeeHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-p2-fee`));
  const dirTresHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-dir-tres`));
  const dirFeeHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-dir-fee`));

  const safeTxTres = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-safe-tx-tres`));
  const safeTxFee = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-safe-tx-fee`));
  const v141Payment = ethers.zeroPadValue('0x00', 32);
  const v130DataTres = ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256'], [safeTxTres, 0n]);
  const v130DataFee = ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256'], [safeTxFee, 0n]);

  const receipts = new Map<string, OnChainManifestReceipt>([
    [
      p1TresHash.toLowerCase(),
      {
        transactionHash: p1TresHash,
        blockNumber: 9200010,
        status: 1,
        chainId: SEPOLIA,
        to: treasuryAddr,
        logs: [{ address: treasuryAddr, topics: [TOPIC_GOV_INITIATED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
      }
    ],
    [
      p1FeeHash.toLowerCase(),
      {
        transactionHash: p1FeeHash,
        blockNumber: 9200011,
        status: 1,
        chainId: SEPOLIA,
        to: feeControllerAddr,
        logs: [{ address: feeControllerAddr, topics: [TOPIC_GOV_INITIATED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
      }
    ],
    [
      p2TresHash.toLowerCase(),
      {
        transactionHash: p2TresHash,
        blockNumber: 9200050,
        status: 1,
        chainId: SEPOLIA,
        to: GOV_SAFE,
        logs: [
          { address: treasuryAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
          { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, safeTxTres], data: v141Payment }
        ]
      }
    ],
    [
      p2FeeHash.toLowerCase(),
      {
        transactionHash: p2FeeHash,
        blockNumber: 9200051,
        status: 1,
        chainId: SEPOLIA,
        to: GOV_SAFE,
        logs: [
          { address: feeControllerAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
          { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, safeTxFee], data: v141Payment }
        ]
      }
    ],
    [
      dirTresHash.toLowerCase(),
      {
        transactionHash: dirTresHash,
        blockNumber: 9200060,
        status: 1,
        chainId: SEPOLIA,
        to: treasuryAddr,
        logs: [{ address: treasuryAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
      }
    ],
    [
      dirFeeHash.toLowerCase(),
      {
        transactionHash: dirFeeHash,
        blockNumber: 9200061,
        status: 1,
        chainId: SEPOLIA,
        to: feeControllerAddr,
        logs: [{ address: feeControllerAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
      }
    ]
  ]);

  const txs = new Map<string, OnChainManifestTransaction>([
    [p1TresHash.toLowerCase(), { hash: p1TresHash, to: treasuryAddr, data: transferCall, chainId: SEPOLIA, blockNumber: 9200010 }],
    [p1FeeHash.toLowerCase(), { hash: p1FeeHash, to: feeControllerAddr, data: transferCall, chainId: SEPOLIA, blockNumber: 9200011 }],
    [p2TresHash.toLowerCase(), { hash: p2TresHash, to: GOV_SAFE, data: encodeSafeExec(treasuryAddr, 0n, acceptCall, 0), chainId: SEPOLIA, blockNumber: 9200050 }],
    [p2FeeHash.toLowerCase(), { hash: p2FeeHash, to: GOV_SAFE, data: encodeSafeExec(feeControllerAddr, 0n, acceptCall, 0), chainId: SEPOLIA, blockNumber: 9200051 }],
    [dirTresHash.toLowerCase(), { hash: dirTresHash, to: treasuryAddr, data: acceptCall, chainId: SEPOLIA, blockNumber: 9200060 }],
    [dirFeeHash.toLowerCase(), { hash: dirFeeHash, to: feeControllerAddr, data: acceptCall, chainId: SEPOLIA, blockNumber: 9200061 }]
  ]);

  const owners = new Map<string, string>([
    [treasuryAddr.toLowerCase(), GOV_SAFE],
    [feeControllerAddr.toLowerCase(), GOV_SAFE]
  ]);

  const makeReader = (opts?: { omitGetTx?: boolean }): ReadOnlyManifestReaderWithGuardian => {
    const r: ReadOnlyManifestReaderWithGuardian = {
      getChainId: async () => SEPOLIA,
      getCode: async () => '0x60806040',
      getTransactionReceipt: async (h) => receipts.get(h.toLowerCase()) ?? null,
      getGovernanceOwner: async (addr) => owners.get(addr.toLowerCase()) ?? null,
      getEmergencyGuardian: async () => GUARDIAN
    };
    if (!opts?.omitGetTx) {
      r.getTransaction = async (h) => txs.get(h.toLowerCase()) ?? null;
    }
    return r;
  };

  const makeSafeBootstrap = (): BootstrapHandoffEvidence => ({
    bootstrapDeployer: DEPLOYER,
    handoffTargetGovernance: GOV_SAFE,
    handoffStatus: 'VERIFIED',
    handoffTxHash: null,
    handoffReceiptVerified: true,
    handoffTransactions: [
      {
        targetKey: 'treasury',
        targetContractAddress: treasuryAddr,
        handoffTxHash: p2TresHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9200050,
        chainId: SEPOLIA,
        handoffPhase: 'PHASE_2_ACCEPTANCE',
        executionMode: 'SAFE_EXECUTION',
        expectedSafeAddress: GOV_SAFE,
        safeTxHash: safeTxTres
      },
      {
        targetKey: 'feeController',
        targetContractAddress: feeControllerAddr,
        handoffTxHash: p2FeeHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9200051,
        chainId: SEPOLIA,
        handoffPhase: 'PHASE_2_ACCEPTANCE',
        executionMode: 'SAFE_EXECUTION',
        expectedSafeAddress: GOV_SAFE,
        safeTxHash: safeTxFee
      }
    ],
    phase1InitiationTransactions: [
      {
        targetKey: 'treasury',
        targetContractAddress: treasuryAddr,
        handoffTxHash: p1TresHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9200010,
        chainId: SEPOLIA,
        handoffPhase: 'PHASE_1_INITIATION',
        executionMode: 'DIRECT'
      },
      {
        targetKey: 'feeController',
        targetContractAddress: feeControllerAddr,
        handoffTxHash: p1FeeHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9200011,
        chainId: SEPOLIA,
        handoffPhase: 'PHASE_1_INITIATION',
        executionMode: 'DIRECT'
      }
    ]
  });

  const makeDirectBootstrap = (): BootstrapHandoffEvidence => ({
    bootstrapDeployer: DEPLOYER,
    handoffTargetGovernance: GOV_SAFE,
    handoffStatus: 'VERIFIED',
    handoffTxHash: null,
    handoffReceiptVerified: true,
    handoffTransactions: [
      {
        targetKey: 'treasury',
        targetContractAddress: treasuryAddr,
        handoffTxHash: dirTresHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9200060,
        chainId: SEPOLIA,
        handoffPhase: 'PHASE_2_ACCEPTANCE',
        executionMode: 'DIRECT'
      },
      {
        targetKey: 'feeController',
        targetContractAddress: feeControllerAddr,
        handoffTxHash: dirFeeHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9200061,
        chainId: SEPOLIA,
        handoffPhase: 'PHASE_2_ACCEPTANCE',
        executionMode: 'DIRECT'
      }
    ]
  });

  return {
    treasuryAddr,
    feeControllerAddr,
    transferCall,
    wrongTransferCall,
    acceptCall,
    wrongSelectorCall,
    p1TresHash,
    p1FeeHash,
    p2TresHash,
    p2FeeHash,
    dirTresHash,
    dirFeeHash,
    safeTxTres,
    safeTxFee,
    v141Payment,
    v130DataTres,
    v130DataFee,
    receipts,
    txs,
    owners,
    makeReader,
    makeSafeBootstrap,
    makeDirectBootstrap
  };
}

describe('TASK 164AX — Mandatory Direct Transaction Binding & Safe v1.3.0 / v1.4.1+ ABI Compatibility', () => {
  it('Part A (1-17): Direct verification requires reader.getTransaction and valid governance calldata (F-164AU-3)', async () => {
    const verifySingleDirect = (fx: ReturnType<typeof makeFixture>, reader: OnChainManifestReader = fx.makeReader()) =>
      verifyBootstrapHandoffOnChainEvidence(
        {
          bootstrapHandoff: {
            bootstrapDeployer: DEPLOYER,
            handoffTargetGovernance: GOV_SAFE,
            handoffStatus: 'VERIFIED',
            handoffTxHash: fx.dirTresHash,
            handoffReceiptVerified: true
          },
          expectedChainId: SEPOLIA,
          expectedGovernanceMultisig: GOV_SAFE,
          targetContractAddresses: [fx.treasuryAddr]
        },
        reader
      );

    // 1. AUDIT_164AW_SINGLE_DIRECT_WITHOUT_GET_TX_VERIFIED -> MUST BE FALSE
    const f1 = makeFixture('ax-nogettx-s');
    const r1 = await verifySingleDirect(f1, f1.makeReader({ omitGetTx: true }));
    assert.equal(r1.verified, false);
    assert.ok(r1.failures.some((m) => m.includes('reader.getTransaction is required')));

    // 2. AUDIT_164AW_MULTI_DIRECT_WITHOUT_GET_TX_VERIFIED -> MUST BE FALSE
    const f2 = makeFixture('ax-nogettx-m');
    const r2 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: f2.makeDirectBootstrap(),
        expectedChainId: SEPOLIA,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f2.treasuryAddr, f2.feeControllerAddr]
      },
      f2.makeReader({ omitGetTx: true })
    );
    assert.equal(r2.verified, false);
    assert.ok(r2.failures.some((m) => m.includes('reader.getTransaction is required')));

    // 3. AUDIT_164AW_DIRECT_OMITTED_TX_DATA_VERIFIED -> MUST BE FALSE
    const f3 = makeFixture('ax-nodata');
    const tx3 = { ...f3.txs.get(f3.dirTresHash.toLowerCase())! };
    delete tx3.data;
    f3.txs.set(f3.dirTresHash.toLowerCase(), tx3);
    const r3 = await verifySingleDirect(f3);
    assert.equal(r3.verified, false);
    assert.ok(r3.failures.some((m) => m.includes('missing governance calldata')));

    // 4 & 5. getTransaction returning null (single-tx and multi-record DIRECT)
    const f4 = makeFixture('ax-nulltx');
    f4.txs.delete(f4.dirTresHash.toLowerCase());
    assert.equal((await verifySingleDirect(f4)).verified, false);
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          {
            bootstrapHandoff: f4.makeDirectBootstrap(),
            expectedChainId: SEPOLIA,
            expectedGovernanceMultisig: GOV_SAFE,
            targetContractAddresses: [f4.treasuryAddr, f4.feeControllerAddr]
          },
          f4.makeReader()
        )
      ).verified,
      false
    );

    // 6. getTransaction throwing RPC error
    const f6 = makeFixture('ax-throwtx');
    const throwReader = f6.makeReader();
    throwReader.getTransaction = async () => {
      throw new Error('RPC_GET_TX_UNAVAILABLE');
    };
    assert.equal((await verifySingleDirect(f6, throwReader)).verified, false);

    // 7. Returned tx.hash mismatch AND undefined tx.hash
    const f7a = makeFixture('ax-txhash-mismatch');
    f7a.txs.set(f7a.dirTresHash.toLowerCase(), { ...f7a.txs.get(f7a.dirTresHash.toLowerCase())!, hash: f7a.dirFeeHash });
    assert.equal((await verifySingleDirect(f7a)).verified, false);

    const f7b = makeFixture('ax-txhash-undef');
    const tx7b = { ...f7b.txs.get(f7b.dirTresHash.toLowerCase())! };
    delete tx7b.hash;
    f7b.txs.set(f7b.dirTresHash.toLowerCase(), tx7b);
    assert.equal((await verifySingleDirect(f7b)).verified, false);

    // 8. Wrong tx.to AND null tx.to
    const f8 = makeFixture('ax-txto');
    f8.txs.set(f8.dirTresHash.toLowerCase(), { ...f8.txs.get(f8.dirTresHash.toLowerCase())!, to: ALT_CONTRACT });
    assert.equal((await verifySingleDirect(f8)).verified, false);
    f8.txs.set(f8.dirTresHash.toLowerCase(), { ...f8.txs.get(f8.dirTresHash.toLowerCase())!, to: null });
    assert.equal((await verifySingleDirect(f8)).verified, false);

    // 9. Wrong tx.chainId (1, 0, NaN)
    for (const badChain of [1, 0, Number.NaN]) {
      const f9 = makeFixture(`ax-chain-${String(badChain)}`);
      f9.txs.set(f9.dirTresHash.toLowerCase(), { ...f9.txs.get(f9.dirTresHash.toLowerCase())!, chainId: badChain });
      assert.equal((await verifySingleDirect(f9)).verified, false);
    }

    // 10. Receipt vs tx blockNumber mismatch AND null tx.blockNumber (pending)
    const f10 = makeFixture('ax-blk');
    f10.txs.set(f10.dirTresHash.toLowerCase(), { ...f10.txs.get(f10.dirTresHash.toLowerCase())!, blockNumber: 9999999 });
    assert.equal((await verifySingleDirect(f10)).verified, false);
    f10.txs.set(f10.dirTresHash.toLowerCase(), { ...f10.txs.get(f10.dirTresHash.toLowerCase())!, blockNumber: null });
    assert.equal((await verifySingleDirect(f10)).verified, false);

    // 11. Empty / '0x' / whitespace calldata
    for (const badCall of ['', '   ', '0x']) {
      const f11 = makeFixture(`ax-empty-call-${badCall.length}`);
      f11.txs.set(f11.dirTresHash.toLowerCase(), { ...f11.txs.get(f11.dirTresHash.toLowerCase())!, data: badCall });
      assert.equal((await verifySingleDirect(f11)).verified, false);
    }

    // 12. Malformed/truncated transferGovernance calldata
    for (const malCall of ['0xd38bfff4', `${makeFixture('mal').transferCall}deadbeef`, `0xd38bfff4${'1'.repeat(24)}${GOV_SAFE.slice(2).toLowerCase()}`]) {
      const f12 = makeFixture(`ax-mal-${malCall.slice(0, 12)}`);
      f12.txs.set(f12.dirTresHash.toLowerCase(), { ...f12.txs.get(f12.dirTresHash.toLowerCase())!, data: malCall });
      assert.equal((await verifySingleDirect(f12)).verified, false);
    }

    // 13. Unsupported governance selector & wrong governance transferGovernance target
    const f13 = makeFixture('ax-sel');
    f13.txs.set(f13.dirTresHash.toLowerCase(), { ...f13.txs.get(f13.dirTresHash.toLowerCase())!, data: f13.wrongSelectorCall });
    assert.equal((await verifySingleDirect(f13)).verified, false);
    f13.txs.set(f13.dirTresHash.toLowerCase(), { ...f13.txs.get(f13.dirTresHash.toLowerCase())!, data: f13.wrongTransferCall });
    assert.equal((await verifySingleDirect(f13)).verified, false);

    // 14. Contradictory tx.data vs tx.input
    const f14 = makeFixture('ax-contradict');
    f14.txs.set(f14.dirTresHash.toLowerCase(), {
      ...f14.txs.get(f14.dirTresHash.toLowerCase())!,
      data: f14.acceptCall,
      input: f14.wrongTransferCall
    });
    const r14 = await verifySingleDirect(f14);
    assert.equal(r14.verified, false);
    assert.ok(r14.failures.some((m) => m.includes('contradict')));

    // 15. Multi-record PHASE_2_ACCEPTANCE DIRECT rejects transferGovernance(GOV) (must use acceptGovernance)
    const f15 = makeFixture('ax-p2op');
    f15.txs.set(f15.dirFeeHash.toLowerCase(), { ...f15.txs.get(f15.dirFeeHash.toLowerCase())!, data: f15.transferCall });
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          {
            bootstrapHandoff: f15.makeDirectBootstrap(),
            expectedChainId: SEPOLIA,
            expectedGovernanceMultisig: GOV_SAFE,
            targetContractAddresses: [f15.treasuryAddr, f15.feeControllerAddr]
          },
          f15.makeReader()
        )
      ).verified,
      false
    );

    // 16. Null / missing / empty / wrong receipt.to rejected (E38B)
    for (const badTo of [undefined, null, '', '   ', ALT_CONTRACT]) {
      const f16 = makeFixture(`ax-recto-${String(badTo)}`);
      const rec = { ...f16.receipts.get(f16.dirTresHash.toLowerCase())! };
      if (badTo === undefined) delete rec.to;
      else rec.to = badTo;
      f16.receipts.set(f16.dirTresHash.toLowerCase(), rec);
      assert.equal((await verifySingleDirect(f16)).verified, false);
    }

    // 17. Valid complete direct handoffs pass (data, input alias, and multi-record dual DIRECT)
    const f17 = makeFixture('ax-dir-valid');
    assert.equal((await verifySingleDirect(f17)).verified, true);
    const txInputOnly = { ...f17.txs.get(f17.dirTresHash.toLowerCase())! };
    delete txInputOnly.data;
    txInputOnly.input = f17.acceptCall;
    f17.txs.set(f17.dirTresHash.toLowerCase(), txInputOnly);
    assert.equal((await verifySingleDirect(f17)).verified, true);
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          {
            bootstrapHandoff: f17.makeDirectBootstrap(),
            expectedChainId: SEPOLIA,
            expectedGovernanceMultisig: GOV_SAFE,
            targetContractAddresses: [f17.treasuryAddr, f17.feeControllerAddr]
          },
          f17.makeReader()
        )
      ).verified,
      true
    );
  });

  it('Part B (18-32): Safe v1.3.0 (unindexed txHash) and Safe v1.4.1+ (indexed txHash) ABI compatibility (F-164AU-4)', async () => {
    const convertReceiptToV130 = (fx: ReturnType<typeof makeFixture>, receiptHash: string, safeTxHash: string, paymentWei = 0n) => {
      const rec = fx.receipts.get(receiptHash.toLowerCase())!;
      const encoded = ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256'], [safeTxHash, paymentWei]);
      fx.receipts.set(receiptHash.toLowerCase(), {
        ...rec,
        logs: [rec.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS], data: encoded }]
      });
    };

    const verifySafeArray = (fx: ReturnType<typeof makeFixture>) =>
      verifyBootstrapHandoffOnChainEvidence(
        {
          bootstrapHandoff: fx.makeSafeBootstrap(),
          expectedChainId: SEPOLIA,
          expectedGovernanceMultisig: GOV_SAFE,
          targetContractAddresses: [fx.treasuryAddr, fx.feeControllerAddr]
        },
        fx.makeReader()
      );

    // 18 & 19. Valid Safe v1.3.0 (unindexed txHash -> 1 topic, 64B data) with payment=0n and payment=1000000000000000n ACCEPTED
    const f18 = makeFixture('ax-v130-zero');
    convertReceiptToV130(f18, f18.p2TresHash, f18.safeTxTres, 0n);
    convertReceiptToV130(f18, f18.p2FeeHash, f18.safeTxFee, 0n);
    const r18 = await verifySafeArray(f18);
    assert.equal(r18.verified, true, JSON.stringify(r18.failures));

    const f19 = makeFixture('ax-v130-paid');
    convertReceiptToV130(f19, f19.p2TresHash, f19.safeTxTres, 1000000000000000n);
    convertReceiptToV130(f19, f19.p2FeeHash, f19.safeTxFee, 2500000000000000n);
    const r19 = await verifySafeArray(f19);
    assert.equal(r19.verified, true, JSON.stringify(r19.failures));

    // 20. Valid Safe v1.3.0 in single-tx Safe mode ACCEPTED
    const f20 = makeFixture('ax-v130-single');
    convertReceiptToV130(f20, f20.p2TresHash, f20.safeTxTres, 0n);
    const r20 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: f20.p2TresHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f20.treasuryAddr]
      },
      f20.makeReader()
    );
    assert.equal(r20.verified, true, JSON.stringify(r20.failures));

    // 21 & 22. Valid Safe v1.4.1+ preserved ACCEPTED
    const f21 = makeFixture('ax-v141-ok');
    assert.equal((await verifySafeArray(f21)).verified, true);

    // 23 & 24. Wrong Safe emitter rejected for BOTH v1.3.0 and v1.4.1+
    const f23 = makeFixture('ax-v130-emitter');
    convertReceiptToV130(f23, f23.p2TresHash, f23.safeTxTres);
    const rec23 = f23.receipts.get(f23.p2TresHash.toLowerCase())!;
    f23.receipts.set(f23.p2TresHash.toLowerCase(), { ...rec23, logs: [rec23.logs![0], { ...rec23.logs![1], address: ALT_SAFE }] });
    assert.equal((await verifySafeArray(f23)).verified, false);

    const f24 = makeFixture('ax-v141-emitter');
    const rec24 = f24.receipts.get(f24.p2TresHash.toLowerCase())!;
    f24.receipts.set(f24.p2TresHash.toLowerCase(), { ...rec24, logs: [rec24.logs![0], { ...rec24.logs![1], address: ALT_SAFE }] });
    assert.equal((await verifySafeArray(f24)).verified, false);

    // 25. Wrong event signature rejected
    const f25 = makeFixture('ax-bogus-sig');
    const rec25 = f25.receipts.get(f25.p2TresHash.toLowerCase())!;
    f25.receipts.set(f25.p2TresHash.toLowerCase(), {
      ...rec25,
      logs: [rec25.logs![0], { address: GOV_SAFE, topics: [TOPIC_BOGUS_EVENT, f25.safeTxTres], data: f25.v141Payment }]
    });
    assert.equal((await verifySafeArray(f25)).verified, false);

    // 26. Incorrect topic counts (0 topics, 3 topics) rejected
    for (const badTopics of [[], [TOPIC_SAFE_SUCCESS, makeFixture('t3').safeTxTres, ZERO_B32]]) {
      const f26 = makeFixture(`ax-badtopics-${badTopics.length}`);
      const rec26 = f26.receipts.get(f26.p2TresHash.toLowerCase())!;
      f26.receipts.set(f26.p2TresHash.toLowerCase(), {
        ...rec26,
        logs: [rec26.logs![0], { address: GOV_SAFE, topics: badTopics, data: f26.v141Payment }]
      });
      assert.equal((await verifySafeArray(f26)).verified, false);
    }

    // 27. Safe v1.3.0 incorrect data length (32B, 96B, empty, non-hex) rejected
    for (const badV130Data of [
      ethers.zeroPadValue('0x00', 32),
      `0x${'ab'.repeat(96)}`,
      '0x',
      `0x${'zz'.repeat(64)}`
    ]) {
      const f27 = makeFixture(`ax-v130-baddata-${badV130Data.length}`);
      const rec27 = f27.receipts.get(f27.p2TresHash.toLowerCase())!;
      f27.receipts.set(f27.p2TresHash.toLowerCase(), {
        ...rec27,
        logs: [rec27.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS], data: badV130Data }]
      });
      assert.equal((await verifySafeArray(f27)).verified, false);
    }

    // 28. Safe v1.4.1+ incorrect data length (64B v1.3.0 payload paired with 2 topics, empty '0x', short) rejected
    for (const badV141Data of [makeFixture('tmp').v130DataTres, '0x', '0x1234']) {
      const f28 = makeFixture(`ax-v141-baddata-${badV141Data.length}`);
      const rec28 = f28.receipts.get(f28.p2TresHash.toLowerCase())!;
      f28.receipts.set(f28.p2TresHash.toLowerCase(), {
        ...rec28,
        logs: [rec28.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, f28.safeTxTres], data: badV141Data }]
      });
      assert.equal((await verifySafeArray(f28)).verified, false);
    }

    // 29. Zero safeTxHash rejected for BOTH v1.3.0 and v1.4.1+
    const f29a = makeFixture('ax-v130-zero-hash');
    convertReceiptToV130(f29a, f29a.p2TresHash, ZERO_B32);
    assert.equal((await verifySafeArray(f29a)).verified, false);

    const f29b = makeFixture('ax-v141-zero-hash');
    const rec29b = f29b.receipts.get(f29b.p2TresHash.toLowerCase())!;
    f29b.receipts.set(f29b.p2TresHash.toLowerCase(), {
      ...rec29b,
      logs: [rec29b.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, ZERO_B32], data: f29b.v141Payment }]
    });
    assert.equal((await verifySafeArray(f29b)).verified, false);

    // 30. Duplicate identical & mixed ExecutionSuccess events rejected for v1.3.0 and v1.4.1+
    const f30a = makeFixture('ax-v130-dup');
    convertReceiptToV130(f30a, f30a.p2TresHash, f30a.safeTxTres);
    const rec30a = f30a.receipts.get(f30a.p2TresHash.toLowerCase())!;
    f30a.receipts.set(f30a.p2TresHash.toLowerCase(), { ...rec30a, logs: [rec30a.logs![0], rec30a.logs![1], rec30a.logs![1]] });
    assert.equal((await verifySafeArray(f30a)).verified, false);

    const f30b = makeFixture('ax-mixed-dup');
    const rec30b = f30b.receipts.get(f30b.p2TresHash.toLowerCase())!;
    f30b.receipts.set(f30b.p2TresHash.toLowerCase(), {
      ...rec30b,
      logs: [rec30b.logs![0], rec30b.logs![1], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS], data: f30b.v130DataTres }]
    });
    assert.equal((await verifySafeArray(f30b)).verified, false);

    // 31. Conflicting ExecutionSuccess + ExecutionFailure rejected for v1.3.0 and v1.4.1+
    const f31 = makeFixture('ax-v130-fail');
    convertReceiptToV130(f31, f31.p2TresHash, f31.safeTxTres);
    const rec31 = f31.receipts.get(f31.p2TresHash.toLowerCase())!;
    f31.receipts.set(f31.p2TresHash.toLowerCase(), {
      ...rec31,
      logs: [rec31.logs![0], rec31.logs![1], { address: GOV_SAFE, topics: [TOPIC_SAFE_FAILURE], data: f31.v130DataTres }]
    });
    assert.equal((await verifySafeArray(f31)).verified, false);

    // 32. Declared safeTxHash mismatch against v1.3.0 extracted txHash & cross-target Safe txHash reuse rejected
    const f32a = makeFixture('ax-v130-txhash-mismatch');
    convertReceiptToV130(f32a, f32a.p2TresHash, f32a.safeTxFee); // emits fee safeTxHash inside treasury receipt!
    assert.equal((await verifySafeArray(f32a)).verified, false);

    const f32b = makeFixture('ax-v130-cross-dup');
    convertReceiptToV130(f32b, f32b.p2TresHash, f32b.safeTxTres);
    convertReceiptToV130(f32b, f32b.p2FeeHash, f32b.safeTxTres); // same hash reused across targets!
    assert.equal((await verifySafeArray(f32b)).verified, false);
  });

  it('Part C (33-35): Preserves F-164AU-1/2, MultiSend rejection, and dual-RPC quorum Safe v1.3.0 & Direct parity', async () => {
    // 33. F-164AU-1 chronology attack fails while v1.3.0 Phase 2 succeeds
    const f33 = makeFixture('ax-p1-v130');
    const rTres = f33.receipts.get(f33.p2TresHash.toLowerCase())!;
    f33.receipts.set(f33.p2TresHash.toLowerCase(), { ...rTres, logs: [rTres.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS], data: f33.v130DataTres }] });
    const rFee = f33.receipts.get(f33.p2FeeHash.toLowerCase())!;
    f33.receipts.set(f33.p2FeeHash.toLowerCase(), { ...rFee, logs: [rFee.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS], data: f33.v130DataFee }] });
    f33.receipts.set(f33.p1TresHash.toLowerCase(), { ...f33.receipts.get(f33.p1TresHash.toLowerCase())!, blockNumber: 9999999 });
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          { bootstrapHandoff: f33.makeSafeBootstrap(), expectedChainId: SEPOLIA, expectedGovernanceMultisig: GOV_SAFE, targetContractAddresses: [f33.treasuryAddr, f33.feeControllerAddr] },
          f33.makeReader()
        )
      ).verified,
      false
    );

    // 34. F-164AU-2 single Safe v1.3.0 CALL multi-target isolation & MultiSend rejection
    const f34 = makeFixture('ax-v130-c28b');
    const r34 = f34.receipts.get(f34.p2TresHash.toLowerCase())!;
    f34.receipts.set(f34.p2TresHash.toLowerCase(), {
      ...r34,
      logs: [
        r34.logs![0],
        { address: f34.feeControllerAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
        { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS], data: f34.v130DataTres }
      ]
    });
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          {
            bootstrapHandoff: { bootstrapDeployer: DEPLOYER, handoffTargetGovernance: GOV_SAFE, handoffStatus: 'VERIFIED', handoffTxHash: f34.p2TresHash, handoffReceiptVerified: true },
            expectedChainId: SEPOLIA,
            expectedGovernanceMultisig: GOV_SAFE,
            targetContractAddresses: [f34.treasuryAddr, f34.feeControllerAddr],
            requireAllTargetsTransferred: true
          },
          f34.makeReader()
        )
      ).verified,
      false
    );

    const msCall = MULTISEND_IFACE.encodeFunctionData('multiSend', ['0x1234']);
    f34.txs.set(f34.p2TresHash.toLowerCase(), { ...f34.txs.get(f34.p2TresHash.toLowerCase())!, data: encodeSafeExec(MULTISEND, 0n, msCall, 1) });
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          { bootstrapHandoff: f34.makeSafeBootstrap(), expectedChainId: SEPOLIA, expectedGovernanceMultisig: GOV_SAFE, targetContractAddresses: [f34.treasuryAddr, f34.feeControllerAddr] },
          f34.makeReader()
        )
      ).verified,
      false
    );

    // 35. Dual-RPC quorum reader rejects when one provider omits getTransaction & accepts complete Safe v1.3.0 / Direct quorum
    const f35 = makeFixture('ax-quorum');
    const qIncomplete = buildDualProviderQuorumManifestReader({
      primaryOperator: 'alchemy',
      secondaryOperator: 'quicknode',
      primaryReader: f35.makeReader(),
      secondaryReader: f35.makeReader({ omitGetTx: true })
    });
    const resIncomp = await verifyBootstrapHandoffOnChainEvidence(
      { bootstrapHandoff: f35.makeDirectBootstrap(), expectedChainId: SEPOLIA, expectedGovernanceMultisig: GOV_SAFE, targetContractAddresses: [f35.treasuryAddr, f35.feeControllerAddr] },
      qIncomplete
    );
    assert.equal(resIncomp.verified, false);

    const r35t = f35.receipts.get(f35.p2TresHash.toLowerCase())!;
    f35.receipts.set(f35.p2TresHash.toLowerCase(), { ...r35t, logs: [r35t.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS], data: f35.v130DataTres }] });
    const r35f = f35.receipts.get(f35.p2FeeHash.toLowerCase())!;
    f35.receipts.set(f35.p2FeeHash.toLowerCase(), { ...r35f, logs: [r35f.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS], data: f35.v130DataFee }] });
    const qOk = buildDualProviderQuorumManifestReader({
      primaryOperator: 'alchemy',
      secondaryOperator: 'quicknode',
      primaryReader: f35.makeReader(),
      secondaryReader: f35.makeReader()
    });
    const resOk = await verifyBootstrapHandoffOnChainEvidence(
      { bootstrapHandoff: f35.makeSafeBootstrap(), expectedChainId: SEPOLIA, expectedGovernanceMultisig: GOV_SAFE, targetContractAddresses: [f35.treasuryAddr, f35.feeControllerAddr] },
      qOk
    );
    assert.equal(resOk.verified, true, JSON.stringify(resOk.failures));
  });
});
