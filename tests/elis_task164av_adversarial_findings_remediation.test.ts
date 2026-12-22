import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  verifyBootstrapHandoffOnChainEvidence,
  type BootstrapHandoffEvidence,
  type ContractGovernanceRoleMethod,
  type OnChainManifestReader,
  type OnChainManifestReceipt,
  type OnChainManifestTransaction
} from '../packages/contracts/src';

const SEPOLIA_CHAIN_ID = 11155111;
const MAINNET_CHAIN_ID = 1;

function deriveAddr(label: string): string {
  return ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(`164av:${label}`)).slice(2, 42));
}
function deriveHash(label: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(`164av-hash:${label}`));
}

const GOV_SAFE = deriveAddr('gov-safe');
const ALT_SAFE = deriveAddr('alt-safe');
const DEPLOYER = deriveAddr('deployer');
const RELAYER = deriveAddr('relayer');
const ALT_CONTRACT = deriveAddr('alt-contract');
const ZERO_ADDRESS = '0x' + '00'.repeat(20);
const ZERO_BYTES32 = '0x' + '00'.repeat(32);

const TOPIC_GOV_TRANSFERRED = ethers.id('GovernanceTransferred(address,address)');
const TOPIC_GOV_INITIATED = ethers.id('GovernanceTransferInitiated(address,address)');
const TOPIC_SAFE_SUCCESS = ethers.id('ExecutionSuccess(bytes32,uint256)');
const TOPIC_SAFE_FAILURE = ethers.id('ExecutionFailure(bytes32,uint256)');

const SAFE_IFACE = new ethers.Interface([
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address payable refundReceiver, bytes signatures)'
]);
const GOV_IFACE = new ethers.Interface([
  'function transferGovernance(address newGovernance)',
  'function acceptGovernance()'
]);

function encodeSafeExec(to: string, data: string, operation = 0): string {
  return SAFE_IFACE.encodeFunctionData('execTransaction', [
    to,
    0n,
    data,
    operation,
    0n,
    0n,
    0n,
    ZERO_ADDRESS,
    ZERO_ADDRESS,
    '0x' + '33'.repeat(65)
  ]);
}

function makeFixture(seed = 'base') {
  const treasuryAddr = deriveAddr(`${seed}-treasury`);
  const feeControllerAddr = deriveAddr(`${seed}-feeController`);

  const p1TresHash = deriveHash(`${seed}-p1-tres`);
  const p1FeeHash = deriveHash(`${seed}-p1-fee`);
  const p2TresHash = deriveHash(`${seed}-p2-tres`);
  const p2FeeHash = deriveHash(`${seed}-p2-fee`);
  const dirTresHash = deriveHash(`${seed}-dir-tres`);
  const dirFeeHash = deriveHash(`${seed}-dir-fee`);
  const safeTxTres = deriveHash(`${seed}-safetx-tres`);
  const safeTxFee = deriveHash(`${seed}-safetx-fee`);

  const acceptBytes = GOV_IFACE.encodeFunctionData('acceptGovernance', []);
  const transferBytes = GOV_IFACE.encodeFunctionData('transferGovernance', [GOV_SAFE]);
  const paymentWord = ethers.zeroPadValue('0x00', 32);

  const receiptByHash = new Map<string, OnChainManifestReceipt>();
  const txByHash = new Map<string, OnChainManifestTransaction>();
  const ownerMap = new Map<string, string>([
    [treasuryAddr.toLowerCase(), GOV_SAFE],
    [feeControllerAddr.toLowerCase(), GOV_SAFE]
  ]);

  // Phase 1 initiation txs
  receiptByHash.set(p1TresHash.toLowerCase(), {
    transactionHash: p1TresHash,
    blockNumber: 9100010,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
    to: treasuryAddr,
    contractAddress: null,
    logs: [{ address: treasuryAddr, topics: [TOPIC_GOV_INITIATED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
  });
  txByHash.set(p1TresHash.toLowerCase(), {
    hash: p1TresHash,
    to: treasuryAddr,
    from: DEPLOYER,
    data: transferBytes,
    value: '0',
    chainId: SEPOLIA_CHAIN_ID,
    blockNumber: 9100010
  });

  receiptByHash.set(p1FeeHash.toLowerCase(), {
    transactionHash: p1FeeHash,
    blockNumber: 9100011,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
    to: feeControllerAddr,
    contractAddress: null,
    logs: [{ address: feeControllerAddr, topics: [TOPIC_GOV_INITIATED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
  });
  txByHash.set(p1FeeHash.toLowerCase(), {
    hash: p1FeeHash,
    to: feeControllerAddr,
    from: DEPLOYER,
    data: transferBytes,
    value: '0',
    chainId: SEPOLIA_CHAIN_ID,
    blockNumber: 9100011
  });

  // Phase 2 Safe execution txs
  receiptByHash.set(p2TresHash.toLowerCase(), {
    transactionHash: p2TresHash,
    blockNumber: 9100050,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
    to: GOV_SAFE,
    contractAddress: null,
    logs: [
      { address: treasuryAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
      { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, safeTxTres], data: paymentWord }
    ]
  });
  txByHash.set(p2TresHash.toLowerCase(), {
    hash: p2TresHash,
    to: GOV_SAFE,
    from: RELAYER,
    data: encodeSafeExec(treasuryAddr, acceptBytes),
    value: '0',
    chainId: SEPOLIA_CHAIN_ID,
    blockNumber: 9100050
  });

  receiptByHash.set(p2FeeHash.toLowerCase(), {
    transactionHash: p2FeeHash,
    blockNumber: 9100051,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
    to: GOV_SAFE,
    contractAddress: null,
    logs: [
      { address: feeControllerAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
      { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, safeTxFee], data: paymentWord }
    ]
  });
  txByHash.set(p2FeeHash.toLowerCase(), {
    hash: p2FeeHash,
    to: GOV_SAFE,
    from: RELAYER,
    data: encodeSafeExec(feeControllerAddr, acceptBytes),
    value: '0',
    chainId: SEPOLIA_CHAIN_ID,
    blockNumber: 9100051
  });

  // Direct completed handoffs
  receiptByHash.set(dirTresHash.toLowerCase(), {
    transactionHash: dirTresHash,
    blockNumber: 9100070,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
    to: treasuryAddr,
    contractAddress: null,
    logs: [{ address: treasuryAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
  });
  txByHash.set(dirTresHash.toLowerCase(), {
    hash: dirTresHash,
    to: treasuryAddr,
    from: DEPLOYER,
    data: transferBytes,
    value: '0',
    chainId: SEPOLIA_CHAIN_ID,
    blockNumber: 9100070
  });

  receiptByHash.set(dirFeeHash.toLowerCase(), {
    transactionHash: dirFeeHash,
    blockNumber: 9100071,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
    to: feeControllerAddr,
    contractAddress: null,
    logs: [{ address: feeControllerAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
  });
  txByHash.set(dirFeeHash.toLowerCase(), {
    hash: dirFeeHash,
    to: feeControllerAddr,
    from: DEPLOYER,
    data: transferBytes,
    value: '0',
    chainId: SEPOLIA_CHAIN_ID,
    blockNumber: 9100071
  });

  const makeSafeHandoff = (): BootstrapHandoffEvidence => ({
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
        handoffBlockNumber: 9100050,
        chainId: SEPOLIA_CHAIN_ID,
        executionMode: 'SAFE_EXECUTION',
        expectedSafeAddress: GOV_SAFE,
        handoffPhase: 'PHASE_2_ACCEPTANCE',
        safeTxHash: safeTxTres
      },
      {
        targetKey: 'feeController',
        targetContractAddress: feeControllerAddr,
        handoffTxHash: p2FeeHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9100051,
        chainId: SEPOLIA_CHAIN_ID,
        executionMode: 'SAFE_EXECUTION',
        expectedSafeAddress: GOV_SAFE,
        handoffPhase: 'PHASE_2_ACCEPTANCE',
        safeTxHash: safeTxFee
      }
    ],
    phase1InitiationTransactions: [
      {
        targetKey: 'treasury',
        targetContractAddress: treasuryAddr,
        handoffTxHash: p1TresHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9100010,
        chainId: SEPOLIA_CHAIN_ID,
        executionMode: 'DIRECT',
        handoffPhase: 'PHASE_1_INITIATION'
      },
      {
        targetKey: 'feeController',
        targetContractAddress: feeControllerAddr,
        handoffTxHash: p1FeeHash,
        handoffTargetGovernance: GOV_SAFE,
        handoffBlockNumber: 9100011,
        chainId: SEPOLIA_CHAIN_ID,
        executionMode: 'DIRECT',
        handoffPhase: 'PHASE_1_INITIATION'
      }
    ]
  });

  const makeReader = (overrides: Partial<OnChainManifestReader> = {}): OnChainManifestReader => ({
    getChainId: async () => SEPOLIA_CHAIN_ID,
    getCode: async () => '0x60806040',
    getTransactionReceipt: async (hash: string) => receiptByHash.get(hash.toLowerCase()) ?? null,
    getTransaction: async (hash: string) => txByHash.get(hash.toLowerCase()) ?? null,
    getGovernanceOwner: async (addr: string) => ownerMap.get(addr.toLowerCase()) ?? null,
    getContractGovernanceRole: async (addr: string, _role: ContractGovernanceRoleMethod) => ownerMap.get(addr.toLowerCase()) ?? null,
    ...overrides
  });

  return {
    treasuryAddr,
    feeControllerAddr,
    p1TresHash,
    p1FeeHash,
    p2TresHash,
    p2FeeHash,
    dirTresHash,
    dirFeeHash,
    safeTxTres,
    safeTxFee,
    acceptBytes,
    transferBytes,
    paymentWord,
    receiptByHash,
    txByHash,
    ownerMap,
    makeSafeHandoff,
    makeReader
  };
}

describe('TASK 164AV — Adversarial Findings Remediation (F-164AU-1..4)', () => {
  it('F-164AU-1 (Tests 1-8): Phase 1 Initiation Receipt, Transaction, Target, and Chronology Binding', async () => {
    const verify = (fx: ReturnType<typeof makeFixture>, bh = fx.makeSafeHandoff(), r = fx.makeReader()) =>
      verifyBootstrapHandoffOnChainEvidence(
        {
          bootstrapHandoff: bh,
          expectedChainId: SEPOLIA_CHAIN_ID,
          expectedGovernanceMultisig: GOV_SAFE,
          targetContractAddresses: [fx.treasuryAddr, fx.feeControllerAddr]
        },
        r
      );

    // 1a. Spoofed handoffBlockNumber (receipt mined at block 9100099 AFTER Phase 2 block 9100050, while declared is 9100010)
    const f1a = makeFixture('p1-spoof-block');
    f1a.receiptByHash.set(f1a.p1TresHash.toLowerCase(), {
      ...f1a.receiptByHash.get(f1a.p1TresHash.toLowerCase())!,
      blockNumber: 9100099
    });
    const r1a = await verify(f1a);
    assert.equal(r1a.verified, false);
    assert.ok(r1a.failures.some((m) => m.includes('Phase 1 receipt blockNumber')));

    // 1b. Spoofed Phase 1 block with caller-controlled handoffBlockNumber omitted -> receipt block 9100099 > Phase 2 9100050 MUST STILL FAIL!
    const f1b = makeFixture('p1-omitted-spoof');
    f1b.receiptByHash.set(f1b.p1TresHash.toLowerCase(), {
      ...f1b.receiptByHash.get(f1b.p1TresHash.toLowerCase())!,
      blockNumber: 9100099
    });
    f1b.txByHash.set(f1b.p1TresHash.toLowerCase(), {
      ...f1b.txByHash.get(f1b.p1TresHash.toLowerCase())!,
      blockNumber: 9100099
    });
    const bh1b = f1b.makeSafeHandoff();
    delete bh1b.phase1InitiationTransactions![0].handoffBlockNumber;
    const r1b = await verify(f1b, bh1b);
    assert.equal(r1b.verified, false);
    assert.ok(r1b.failures.some((m) => m.includes('Reordered handoff phases')));

    // 2. Receipt chain mismatch (Mainnet 1)
    const f2 = makeFixture('p1-chain');
    f2.receiptByHash.set(f2.p1FeeHash.toLowerCase(), {
      ...f2.receiptByHash.get(f2.p1FeeHash.toLowerCase())!,
      chainId: MAINNET_CHAIN_ID
    });
    const r2 = await verify(f2);
    assert.equal(r2.verified, false);
    assert.ok(r2.failures.some((m) => m.includes('Phase 1 receipt chainId')));

    // 3. Receipt transactionHash mismatch
    const f3 = makeFixture('p1-hash');
    f3.receiptByHash.set(f3.p1FeeHash.toLowerCase(), {
      ...f3.receiptByHash.get(f3.p1FeeHash.toLowerCase())!,
      transactionHash: deriveHash('unrelated-p1')
    });
    const r3 = await verify(f3);
    assert.equal(r3.verified, false);
    assert.ok(r3.failures.some((m) => m.includes('Phase 1 receipt transactionHash')));

    // 4. Phase 1 target mismatch (ALT_CONTRACT != treasuryAddr)
    const f4 = makeFixture('p1-target');
    const altP1Hash = deriveHash('alt-p1-hash');
    f4.receiptByHash.set(altP1Hash.toLowerCase(), {
      transactionHash: altP1Hash,
      blockNumber: 9100010,
      status: 1,
      chainId: SEPOLIA_CHAIN_ID,
      to: ALT_CONTRACT,
      logs: [{ address: ALT_CONTRACT, topics: [TOPIC_GOV_INITIATED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
    });
    f4.txByHash.set(altP1Hash.toLowerCase(), {
      hash: altP1Hash,
      to: ALT_CONTRACT,
      data: f4.transferBytes,
      chainId: SEPOLIA_CHAIN_ID,
      blockNumber: 9100010
    });
    const bh4 = f4.makeSafeHandoff();
    bh4.phase1InitiationTransactions![0].targetContractAddress = ALT_CONTRACT;
    bh4.phase1InitiationTransactions![0].handoffTxHash = altP1Hash;
    const r4 = await verify(f4, bh4);
    assert.equal(r4.verified, false);
    assert.ok(r4.failures.some((m) => m.includes('disagrees with Phase 2 target')));

    // 5. Missing transaction lookup (getTransaction returns null for Phase 1; and reader without getTransaction)
    const f5a = makeFixture('p1-null-tx');
    f5a.txByHash.delete(f5a.p1TresHash.toLowerCase());
    const r5a = await verify(f5a);
    assert.equal(r5a.verified, false);
    assert.ok(r5a.failures.some((m) => m.includes('Transaction lookup returned null for phase1:treasury')));

    const f5b = makeFixture('p1-no-gettx');
    const readerNoTx = f5b.makeReader();
    delete readerNoTx.getTransaction;
    const r5b = await verify(f5b, f5b.makeSafeHandoff(), readerNoTx);
    assert.equal(r5b.verified, false);
    assert.ok(r5b.failures.some((m) => m.includes('reader.getTransaction is required to verify phase1')));

    // 6. Transaction destination mismatch & transaction block inconsistency on Phase 1
    const f6 = makeFixture('p1-tx-to');
    f6.txByHash.set(f6.p1TresHash.toLowerCase(), {
      ...f6.txByHash.get(f6.p1TresHash.toLowerCase())!,
      to: ALT_CONTRACT
    });
    const r6 = await verify(f6);
    assert.equal(r6.verified, false);
    assert.ok(r6.failures.some((m) => m.includes('mismatches direct target')));

    // 7. Reversed Phase 1/Phase 2 chronology via declared handoffBlockNumber
    const f7 = makeFixture('p1-reversed');
    const bh7 = f7.makeSafeHandoff();
    bh7.phase1InitiationTransactions![1].handoffBlockNumber = 9100999;
    const r7 = await verify(f7, bh7);
    assert.equal(r7.verified, false);

    // 8. Missing / malformed GovernanceTransferInitiated event (wrong recipient / missing log / extra topic)
    const f8 = makeFixture('p1-bad-event');
    f8.receiptByHash.set(f8.p1FeeHash.toLowerCase(), {
      ...f8.receiptByHash.get(f8.p1FeeHash.toLowerCase())!,
      logs: [{ address: f8.feeControllerAddr, topics: [TOPIC_GOV_INITIATED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(ALT_SAFE, 32)], data: '0x' }]
    });
    const r8 = await verify(f8);
    assert.equal(r8.verified, false);
    assert.ok(r8.failures.some((m) => m.includes('missing valid GovernanceTransferInitiated event')));
  });

  it('F-164AU-2 (Tests 9-15): Safe Multi-Contract Isolation Eliminates Cross-Target Single-Tx Forgery', async () => {
    // 9. Treasury inner Safe CALL + forged FeeController log in single-tx mode -> MUST FAIL CLOSED (AUDIT_PROBE_C28B eliminated)
    const f9 = makeFixture('iso-tres-forged-fee');
    const rec9 = f9.receiptByHash.get(f9.p2TresHash.toLowerCase())!;
    f9.receiptByHash.set(f9.p2TresHash.toLowerCase(), {
      ...rec9,
      logs: [
        rec9.logs![0],
        { address: f9.feeControllerAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
        rec9.logs![1]
      ]
    });
    const r9 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: f9.p2TresHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f9.treasuryAddr, f9.feeControllerAddr],
        requireAllTargetsTransferred: true
      },
      f9.makeReader()
    );
    assert.equal(r9.verified, false);
    assert.ok(r9.failures.some((m) => m.includes('cannot certify 2 distinct contracts')));

    // 10. FeeController inner Safe CALL + forged Treasury log in single-tx mode -> MUST FAIL CLOSED
    const f10 = makeFixture('iso-fee-forged-tres');
    const rec10 = f10.receiptByHash.get(f10.p2FeeHash.toLowerCase())!;
    f10.receiptByHash.set(f10.p2FeeHash.toLowerCase(), {
      ...rec10,
      logs: [
        { address: f10.treasuryAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
        ...rec10.logs!
      ]
    });
    const r10 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: f10.p2FeeHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f10.treasuryAddr, f10.feeControllerAddr],
        requireAllTargetsTransferred: true
      },
      f10.makeReader()
    );
    assert.equal(r10.verified, false);

    // 11. Shared receipt reused for two targets in array mode -> MUST FAIL CLOSED
    const f11 = makeFixture('iso-shared-rec');
    const dupRec = f11.receiptByHash.get(f11.p2TresHash.toLowerCase())!;
    f11.receiptByHash.set(f11.p2FeeHash.toLowerCase(), dupRec); // returns treasury receiptHash!
    const r11 = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: f11.makeSafeHandoff(),
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f11.treasuryAddr, f11.feeControllerAddr]
      },
      f11.makeReader()
    );
    assert.equal(r11.verified, false);

    // 12 & 13. Conflicting target events & wrong emitter
    const f12 = makeFixture('iso-conflict-events');
    const rec12 = f12.receiptByHash.get(f12.p2TresHash.toLowerCase())!;
    f12.receiptByHash.set(f12.p2TresHash.toLowerCase(), {
      ...rec12,
      logs: [
        rec12.logs![0],
        { address: f12.treasuryAddr, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(ALT_SAFE, 32)], data: '0x' },
        rec12.logs![1]
      ]
    });
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          {
            bootstrapHandoff: f12.makeSafeHandoff(),
            expectedChainId: SEPOLIA_CHAIN_ID,
            expectedGovernanceMultisig: GOV_SAFE,
            targetContractAddresses: [f12.treasuryAddr, f12.feeControllerAddr]
          },
          f12.makeReader()
        )
      ).verified,
      false
    );

    const f13 = makeFixture('iso-wrong-emitter');
    const rec13 = f13.receiptByHash.get(f13.p2FeeHash.toLowerCase())!;
    f13.receiptByHash.set(f13.p2FeeHash.toLowerCase(), {
      ...rec13,
      logs: [{ ...rec13.logs![0], address: ALT_CONTRACT }, rec13.logs![1]]
    });
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          {
            bootstrapHandoff: f13.makeSafeHandoff(),
            expectedChainId: SEPOLIA_CHAIN_ID,
            expectedGovernanceMultisig: GOV_SAFE,
            targetContractAddresses: [f13.treasuryAddr, f13.feeControllerAddr]
          },
          f13.makeReader()
        )
      ).verified,
      false
    );

    // 14 & 15. Positive control: Separate Safe calls for both targets (array mode) and single-target Safe calls (single mode) pass
    const f14 = makeFixture('iso-pos');
    const arrayOk = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: f14.makeSafeHandoff(),
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f14.treasuryAddr, f14.feeControllerAddr],
        requireAllTargetsTransferred: true
      },
      f14.makeReader()
    );
    assert.equal(arrayOk.verified, true, JSON.stringify(arrayOk.failures));

    const singleSafeTresOk = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: f14.p2TresHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA_CHAIN_ID,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f14.treasuryAddr]
      },
      f14.makeReader()
    );
    assert.equal(singleSafeTresOk.verified, true, JSON.stringify(singleSafeTresOk.failures));
  });

  it('F-164AU-3 (Tests 16-23): Legacy Direct Transaction Destination & Transaction Lookup Validation', async () => {
    const runSingleDirect = (fx: ReturnType<typeof makeFixture>, targetAddr: string, hash: string, reader = fx.makeReader()) =>
      verifyBootstrapHandoffOnChainEvidence(
        {
          bootstrapHandoff: {
            bootstrapDeployer: DEPLOYER,
            handoffTargetGovernance: GOV_SAFE,
            handoffStatus: 'VERIFIED',
            handoffTxHash: hash,
            handoffReceiptVerified: true
          },
          expectedChainId: SEPOLIA_CHAIN_ID,
          expectedGovernanceMultisig: GOV_SAFE,
          targetContractAddresses: [targetAddr]
        },
        reader
      );

    // 16. Null receipt.to -> REJECTED (AUDIT_PROBE_E38B eliminated)
    const f16 = makeFixture('dir-null-to');
    f16.receiptByHash.set(f16.dirTresHash.toLowerCase(), {
      ...f16.receiptByHash.get(f16.dirTresHash.toLowerCase())!,
      to: null
    });
    const r16 = await runSingleDirect(f16, f16.treasuryAddr, f16.dirTresHash);
    assert.equal(r16.verified, false);
    assert.ok(r16.failures.some((m) => m.includes('receipt.to is missing or empty')));

    // 17. Omitted receipt.to -> REJECTED
    const f17 = makeFixture('dir-undef-to');
    const rec17 = { ...f17.receiptByHash.get(f17.dirFeeHash.toLowerCase())! };
    delete rec17.to;
    f17.receiptByHash.set(f17.dirFeeHash.toLowerCase(), rec17);
    assert.equal((await runSingleDirect(f17, f17.feeControllerAddr, f17.dirFeeHash)).verified, false);

    // 18. Empty whitespace receipt.to -> REJECTED
    const f18 = makeFixture('dir-empty-to');
    f18.receiptByHash.set(f18.dirTresHash.toLowerCase(), {
      ...f18.receiptByHash.get(f18.dirTresHash.toLowerCase())!,
      to: '   '
    });
    assert.equal((await runSingleDirect(f18, f18.treasuryAddr, f18.dirTresHash)).verified, false);

    // 19. Receipt destination mismatch -> REJECTED
    const f19 = makeFixture('dir-wrong-to');
    f19.receiptByHash.set(f19.dirTresHash.toLowerCase(), {
      ...f19.receiptByHash.get(f19.dirTresHash.toLowerCase())!,
      to: ALT_CONTRACT
    });
    assert.equal((await runSingleDirect(f19, f19.treasuryAddr, f19.dirTresHash)).verified, false);

    // 20. Transaction.to mismatches receipt.to -> REJECTED
    const f20 = makeFixture('dir-tx-to-mismatch');
    f20.txByHash.set(f20.dirFeeHash.toLowerCase(), {
      ...f20.txByHash.get(f20.dirFeeHash.toLowerCase())!,
      to: ALT_CONTRACT
    });
    const r20 = await runSingleDirect(f20, f20.feeControllerAddr, f20.dirFeeHash);
    assert.equal(r20.verified, false);
    assert.ok(r20.failures.some((m) => m.includes('mismatches direct target')));

    // 21. Missing transaction evidence when reader supports getTransaction -> REJECTED
    const f21 = makeFixture('dir-missing-tx');
    f21.txByHash.delete(f21.dirTresHash.toLowerCase());
    const r21 = await runSingleDirect(f21, f21.treasuryAddr, f21.dirTresHash);
    assert.equal(r21.verified, false);
    assert.ok(r21.failures.some((m) => m.includes('Transaction lookup returned null')));

    // 22 & 23. Valid direct Treasury and FeeController handoffs remain ACCEPTED
    const fOk = makeFixture('dir-pos');
    const okTres = await runSingleDirect(fOk, fOk.treasuryAddr, fOk.dirTresHash);
    assert.equal(okTres.verified, true, JSON.stringify(okTres.failures));
    const okFee = await runSingleDirect(fOk, fOk.feeControllerAddr, fOk.dirFeeHash);
    assert.equal(okFee.verified, true, JSON.stringify(okFee.failures));
  });

  it('F-164AU-4 (Tests 24-30): Safe Execution Log Structural Validation', async () => {
    const verify = (fx: ReturnType<typeof makeFixture>) =>
      verifyBootstrapHandoffOnChainEvidence(
        {
          bootstrapHandoff: fx.makeSafeHandoff(),
          expectedChainId: SEPOLIA_CHAIN_ID,
          expectedGovernanceMultisig: GOV_SAFE,
          targetContractAddresses: [fx.treasuryAddr, fx.feeControllerAddr]
        },
        fx.makeReader()
      );

    // 24. Extra topics on Safe ExecutionSuccess (topics.length === 3) -> REJECTED
    const f24 = makeFixture('log-extra-topic');
    const rec24 = f24.receiptByHash.get(f24.p2TresHash.toLowerCase())!;
    f24.receiptByHash.set(f24.p2TresHash.toLowerCase(), {
      ...rec24,
      logs: [rec24.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, f24.safeTxTres, ZERO_BYTES32], data: f24.paymentWord }]
    });
    const r24 = await verify(f24);
    assert.equal(r24.verified, false);
    assert.ok(r24.failures.some((m) => m.includes('must have 1 (v1.3.0) or 2 (v1.4.1+) topics')));

    // 25. Malformed topic encoding (short hex / zero bytes32) -> REJECTED
    const f25 = makeFixture('log-bad-topic');
    const rec25 = f25.receiptByHash.get(f25.p2FeeHash.toLowerCase())!;
    f25.receiptByHash.set(f25.p2FeeHash.toLowerCase(), {
      ...rec25,
      logs: [rec25.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, '0x1234'], data: f25.paymentWord }]
    });
    assert.equal((await verify(f25)).verified, false);

    // 26. Malformed data encoding ('0x' instead of 32-byte uint256 payment word; '0xdeadbeef') -> REJECTED
    for (const badData of ['0x', '0xdeadbeef', undefined]) {
      const f26 = makeFixture(`log-bad-data-${String(badData)}`);
      const rec26 = f26.receiptByHash.get(f26.p2TresHash.toLowerCase())!;
      f26.receiptByHash.set(f26.p2TresHash.toLowerCase(), {
        ...rec26,
        logs: [rec26.logs![0], { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, f26.safeTxTres], data: badData }]
      });
      const r26 = await verify(f26);
      assert.equal(r26.verified, false);
      assert.ok(r26.failures.some((m) => m.includes('32-byte uint256 payment word')));
    }

    // 27. Duplicate identical ExecutionSuccess events in single receipt -> REJECTED
    const f27 = makeFixture('log-dup-success');
    const rec27 = f27.receiptByHash.get(f27.p2TresHash.toLowerCase())!;
    f27.receiptByHash.set(f27.p2TresHash.toLowerCase(), {
      ...rec27,
      logs: [rec27.logs![0], rec27.logs![1], rec27.logs![1]]
    });
    const r27 = await verify(f27);
    assert.equal(r27.verified, false);
    assert.ok(r27.failures.some((m) => m.includes('Duplicate or ambiguous Safe ExecutionSuccess')));

    // 28. Conflicting ExecutionSuccess + ExecutionFailure -> REJECTED
    const f28 = makeFixture('log-conflict-sf');
    const rec28 = f28.receiptByHash.get(f28.p2FeeHash.toLowerCase())!;
    f28.receiptByHash.set(f28.p2FeeHash.toLowerCase(), {
      ...rec28,
      logs: [rec28.logs![0], rec28.logs![1], { address: GOV_SAFE, topics: [TOPIC_SAFE_FAILURE, f28.safeTxFee], data: f28.paymentWord }]
    });
    const r28 = await verify(f28);
    assert.equal(r28.verified, false);
    assert.ok(r28.failures.some((m) => m.includes('ExecutionFailure')));

    // 29. Wrong Safe emitter -> REJECTED
    const f29 = makeFixture('log-wrong-safe-emitter');
    const rec29 = f29.receiptByHash.get(f29.p2TresHash.toLowerCase())!;
    f29.receiptByHash.set(f29.p2TresHash.toLowerCase(), {
      ...rec29,
      logs: [rec29.logs![0], { ...rec29.logs![1], address: ALT_SAFE }]
    });
    assert.equal((await verify(f29)).verified, false);

    // 30. Valid Safe execution remains ACCEPTED
    const f30 = makeFixture('log-valid');
    const r30 = await verify(f30);
    assert.equal(r30.verified, true, JSON.stringify(r30.failures));
  });
});
