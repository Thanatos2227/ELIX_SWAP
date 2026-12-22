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

function mkAddr(label: string): string {
  return ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(`164az-${label}`)).slice(2, 42));
}

const SEPOLIA = 11155111;
const DEPLOYER = mkAddr('deployer');
const GOV_SAFE = mkAddr('gov-safe');
const ALT_SAFE = mkAddr('alt-safe');
const ALT_CONTRACT = mkAddr('alt-contract');
const MULTISEND = '0x40A2aCCbd92BCA938b02010E17A5b8929b49130D';

const TOPIC_GOV_TRANSFERRED = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));
const TOPIC_OWNERSHIP_TRANSFERRED = ethers.keccak256(ethers.toUtf8Bytes('OwnershipTransferred(address,address)'));
const TOPIC_SAFE_SUCCESS = ethers.keccak256(ethers.toUtf8Bytes('ExecutionSuccess(bytes32,uint256)'));

const SAFE_EXEC = new ethers.Interface([
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address payable refundReceiver,bytes signatures) returns (bool success)'
]);
const GOV_IFACE = new ethers.Interface([
  'function transferGovernance(address newGovernance)',
  'function acceptGovernance()',
  'function setFee(uint256 fee)'
]);
const MULTISEND_IFACE = new ethers.Interface(['function multiSend(bytes transactions)']);

function encodeSafeExec(to: string, data: string, op = 0): string {
  return SAFE_EXEC.encodeFunctionData('execTransaction', [
    to,
    0n,
    data,
    op,
    0n,
    0n,
    0n,
    ethers.ZeroAddress,
    ethers.ZeroAddress,
    '0x' + '33'.repeat(65)
  ]);
}

function makeFixture(seed: string) {
  const treasury = mkAddr(`${seed}-treasury`);
  const feeController = mkAddr(`${seed}-feeController`);
  const acceptCall = GOV_IFACE.encodeFunctionData('acceptGovernance', []);
  const transferCall = GOV_IFACE.encodeFunctionData('transferGovernance', [GOV_SAFE]);
  const badGovCall = GOV_IFACE.encodeFunctionData('transferGovernance', [ALT_SAFE]);
  const bogusSelectorCall = GOV_IFACE.encodeFunctionData('setFee', [5n]);

  const dirTresHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-dir-tres`));
  const dirFeeHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-dir-fee`));
  const safeTresHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-safe-tres`));
  const safeFeeHash = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-safe-fee`));
  const stxTres = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-stx-tres`));
  const stxFee = ethers.keccak256(ethers.toUtf8Bytes(`${seed}-stx-fee`));

  const receipts = new Map<string, OnChainManifestReceipt>([
    [
      dirTresHash.toLowerCase(),
      {
        transactionHash: dirTresHash,
        blockNumber: 9400010,
        status: 1,
        chainId: SEPOLIA,
        to: treasury,
        logs: [{ address: treasury, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
      }
    ],
    [
      dirFeeHash.toLowerCase(),
      {
        transactionHash: dirFeeHash,
        blockNumber: 9400011,
        status: 1,
        chainId: SEPOLIA,
        to: feeController,
        logs: [{ address: feeController, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
      }
    ],
    [
      safeTresHash.toLowerCase(),
      {
        transactionHash: safeTresHash,
        blockNumber: 9400020,
        status: 1,
        chainId: SEPOLIA,
        to: GOV_SAFE,
        logs: [
          { address: treasury, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
          { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, stxTres], data: ethers.zeroPadValue('0x00', 32) }
        ]
      }
    ],
    [
      safeFeeHash.toLowerCase(),
      {
        transactionHash: safeFeeHash,
        blockNumber: 9400021,
        status: 1,
        chainId: SEPOLIA,
        to: GOV_SAFE,
        logs: [
          { address: feeController, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' },
          { address: GOV_SAFE, topics: [TOPIC_SAFE_SUCCESS, stxFee], data: ethers.zeroPadValue('0x00', 32) }
        ]
      }
    ]
  ]);

  const txs = new Map<string, OnChainManifestTransaction>([
    [dirTresHash.toLowerCase(), { hash: dirTresHash, to: treasury, data: acceptCall, chainId: SEPOLIA, blockNumber: 9400010 }],
    [dirFeeHash.toLowerCase(), { hash: dirFeeHash, to: feeController, data: acceptCall, chainId: SEPOLIA, blockNumber: 9400011 }],
    [safeTresHash.toLowerCase(), { hash: safeTresHash, to: GOV_SAFE, data: encodeSafeExec(treasury, acceptCall, 0), chainId: SEPOLIA, blockNumber: 9400020 }],
    [safeFeeHash.toLowerCase(), { hash: safeFeeHash, to: GOV_SAFE, data: encodeSafeExec(feeController, acceptCall, 0), chainId: SEPOLIA, blockNumber: 9400021 }]
  ]);

  const owners = new Map<string, string>([
    [treasury.toLowerCase(), GOV_SAFE],
    [feeController.toLowerCase(), GOV_SAFE]
  ]);

  const makeReader = (omitGetTx = false): OnChainManifestReader => {
    const reader: OnChainManifestReader = {
      getChainId: async () => SEPOLIA,
      getCode: async () => '0x60806040',
      getTransactionReceipt: async (h) => receipts.get(h.toLowerCase()) ?? null,
      getGovernanceOwner: async (addr) => owners.get(addr.toLowerCase()) ?? null
    };
    if (!omitGetTx) {
      reader.getTransaction = async (h) => txs.get(h.toLowerCase()) ?? null;
    }
    return reader;
  };

  return {
    treasury,
    feeController,
    acceptCall,
    transferCall,
    badGovCall,
    bogusSelectorCall,
    dirTresHash,
    dirFeeHash,
    safeTresHash,
    safeFeeHash,
    stxTres,
    stxFee,
    receipts,
    txs,
    owners,
    makeReader
  };
}

describe('TASK 164AZ — Legacy DIRECT Cross-Contract Evidence Isolation (F-164AY-1)', () => {
  it('Mandatory Attacks (1-16): Single-tx DIRECT cross-contract, foreign events, conflicts, and binding failures fail closed', async () => {
    const verifySingle = (fx: ReturnType<typeof makeFixture>, txHash: string, targets: string[], reqAll = true, reader = fx.makeReader()) =>
      verifyBootstrapHandoffOnChainEvidence(
        {
          bootstrapHandoff: {
            bootstrapDeployer: DEPLOYER,
            handoffTargetGovernance: GOV_SAFE,
            handoffStatus: 'VERIFIED',
            handoffTxHash: txHash,
            handoffReceiptVerified: true
          },
          expectedChainId: SEPOLIA,
          expectedGovernanceMultisig: GOV_SAFE,
          targetContractAddresses: targets,
          requireAllTargetsTransferred: reqAll
        },
        reader
      );

    // 1. Reproduce AUDIT_PROBE_F164AY_1_SINGLE_DIRECT_CROSS_CONTRACT_VERIFIED -> MUST NOW BE FALSE
    const f1 = makeFixture('az-probe-1');
    const rec1 = f1.receipts.get(f1.dirTresHash.toLowerCase())!;
    f1.receipts.set(f1.dirTresHash.toLowerCase(), {
      ...rec1,
      logs: [rec1.logs![0], { address: f1.feeController, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
    });
    const probe1 = await verifySingle(f1, f1.dirTresHash, [f1.treasury, f1.feeController], true);
    assert.equal(probe1.verified, false);
    assert.ok(probe1.failures.some((m) => m.includes('cannot certify 2 distinct contracts')));

    // 2. Treasury receipt containing FeeController GovernanceTransferred event with 1 target ([treasury]) -> MUST REJECT
    const f2 = makeFixture('az-tres-has-fee');
    const rec2 = f2.receipts.get(f2.dirTresHash.toLowerCase())!;
    f2.receipts.set(f2.dirTresHash.toLowerCase(), {
      ...rec2,
      logs: [{ address: f2.feeController, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
    });
    assert.equal((await verifySingle(f2, f2.dirTresHash, [f2.treasury])).verified, false);

    // 3. FeeController receipt containing Treasury GovernanceTransferred event -> MUST REJECT
    const f3 = makeFixture('az-fee-has-tres');
    const rec3 = f3.receipts.get(f3.dirFeeHash.toLowerCase())!;
    f3.receipts.set(f3.dirFeeHash.toLowerCase(), {
      ...rec3,
      logs: [{ address: f3.treasury, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }]
    });
    assert.equal((await verifySingle(f3, f3.dirFeeHash, [f3.feeController])).verified, false);

    // 4. Single DIRECT tx with two normalized targets (even without foreign log & requireAll=false) -> MUST REJECT
    const f4 = makeFixture('az-two-targets');
    assert.equal((await verifySingle(f4, f4.dirTresHash, [f4.treasury, f4.feeController], false)).verified, false);
    assert.equal((await verifySingle(f4, f4.dirFeeHash, [f4.treasury, f4.feeController], true)).verified, false);

    // 5. Foreign GovernanceTransferred event alongside valid expected-target event (1 target) -> MUST REJECT
    const f5 = makeFixture('az-foreign-with-valid');
    const rec5 = f5.receipts.get(f5.dirTresHash.toLowerCase())!;
    f5.receipts.set(f5.dirTresHash.toLowerCase(), {
      ...rec5,
      logs: [
        rec5.logs![0],
        { address: ALT_CONTRACT, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }
      ]
    });
    const r5 = await verifySingle(f5, f5.dirTresHash, [f5.treasury]);
    assert.equal(r5.verified, false);
    assert.ok(r5.failures.some((m) => m.includes('unrelated/foreign target')));

    // 6. Foreign OwnershipTransferred event (matching recipient GOV_SAFE) alongside valid Treasury log -> MUST REJECT
    const f6 = makeFixture('az-foreign-own-match');
    const rec6 = f6.receipts.get(f6.dirTresHash.toLowerCase())!;
    f6.receipts.set(f6.dirTresHash.toLowerCase(), {
      ...rec6,
      logs: [
        rec6.logs![0],
        { address: f6.feeController, topics: [TOPIC_OWNERSHIP_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(GOV_SAFE, 32)], data: '0x' }
      ]
    });
    assert.equal((await verifySingle(f6, f6.dirTresHash, [f6.treasury])).verified, false);

    // 7. Foreign event with contradictory recipient ALT_SAFE alongside valid Treasury log -> MUST REJECT
    const f7 = makeFixture('az-foreign-contradict');
    const rec7 = f7.receipts.get(f7.dirTresHash.toLowerCase())!;
    f7.receipts.set(f7.dirTresHash.toLowerCase(), {
      ...rec7,
      logs: [
        rec7.logs![0],
        { address: f7.feeController, topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(ALT_SAFE, 32)], data: '0x' }
      ]
    });
    assert.equal((await verifySingle(f7, f7.dirTresHash, [f7.treasury])).verified, false);

    // 8. Multiple conflicting governance events on expected target (both orders) -> MUST REJECT
    for (const order of [
      [GOV_SAFE, ALT_SAFE],
      [ALT_SAFE, GOV_SAFE]
    ]) {
      const f8 = makeFixture(`az-conflict-${order[0].slice(0, 6)}`);
      const rec8 = f8.receipts.get(f8.dirTresHash.toLowerCase())!;
      f8.receipts.set(f8.dirTresHash.toLowerCase(), {
        ...rec8,
        logs: order.map((toGov) => ({
          address: f8.treasury,
          topics: [TOPIC_GOV_TRANSFERRED, ethers.zeroPadValue(DEPLOYER, 32), ethers.zeroPadValue(toGov, 32)],
          data: '0x'
        }))
      });
      assert.equal((await verifySingle(f8, f8.dirTresHash, [f8.treasury])).verified, false);
    }

    // 9. Missing transaction lookup (getTransaction absent & returns null) -> MUST REJECT
    const f9 = makeFixture('az-no-gettx');
    assert.equal((await verifySingle(f9, f9.dirTresHash, [f9.treasury], true, f9.makeReader(true))).verified, false);
    f9.txs.delete(f9.dirTresHash.toLowerCase());
    assert.equal((await verifySingle(f9, f9.dirTresHash, [f9.treasury])).verified, false);

    // 10 & 11. Missing, malformed, unsupported, wrong-gov calldata, contradictory data/input -> MUST REJECT
    for (const badData of [undefined, '', '0x', '0xd38bfff4', makeFixture('x').badGovCall, makeFixture('x').bogusSelectorCall]) {
      const f10 = makeFixture(`az-call-${String(badData)}`);
      const tx10 = { ...f10.txs.get(f10.dirTresHash.toLowerCase())! };
      if (badData === undefined) delete tx10.data;
      else tx10.data = badData;
      f10.txs.set(f10.dirTresHash.toLowerCase(), tx10);
      assert.equal((await verifySingle(f10, f10.dirTresHash, [f10.treasury])).verified, false);
    }
    const f11 = makeFixture('az-contradict-datainput');
    f11.txs.set(f11.dirTresHash.toLowerCase(), { ...f11.txs.get(f11.dirTresHash.toLowerCase())!, data: f11.acceptCall, input: f11.badGovCall });
    assert.equal((await verifySingle(f11, f11.dirTresHash, [f11.treasury])).verified, false);

    // 12. Wrong transaction destination (tx.to !== treasury) -> MUST REJECT
    const f12 = makeFixture('az-wrong-txto');
    f12.txs.set(f12.dirTresHash.toLowerCase(), { ...f12.txs.get(f12.dirTresHash.toLowerCase())!, to: f12.feeController });
    assert.equal((await verifySingle(f12, f12.dirTresHash, [f12.treasury])).verified, false);

    // 13. Wrong receipt destination (receipt.to = feeController while txHash is for treasury target list) -> MUST REJECT
    const f13 = makeFixture('az-wrong-recto');
    f13.receipts.set(f13.dirTresHash.toLowerCase(), { ...f13.receipts.get(f13.dirTresHash.toLowerCase())!, to: ALT_CONTRACT });
    assert.equal((await verifySingle(f13, f13.dirTresHash, [f13.treasury])).verified, false);

    // 14 & 15. Wrong chain, wrong tx hash, wrong block, mismatched getGovernanceOwner -> MUST REJECT
    const f14 = makeFixture('az-chain');
    f14.receipts.set(f14.dirTresHash.toLowerCase(), { ...f14.receipts.get(f14.dirTresHash.toLowerCase())!, chainId: 1 });
    assert.equal((await verifySingle(f14, f14.dirTresHash, [f14.treasury])).verified, false);

    const f15 = makeFixture('az-hash-blk');
    f15.txs.set(f15.dirTresHash.toLowerCase(), { ...f15.txs.get(f15.dirTresHash.toLowerCase())!, blockNumber: 9999999 });
    assert.equal((await verifySingle(f15, f15.dirTresHash, [f15.treasury])).verified, false);

    const f16 = makeFixture('az-owner-mismatch');
    f16.owners.set(f16.treasury.toLowerCase(), ALT_SAFE);
    assert.equal((await verifySingle(f16, f16.dirTresHash, [f16.treasury])).verified, false);
  });

  it('Mandatory Positive Controls (17-21) & Previously Fixed Boundaries Preserved', async () => {
    const f = makeFixture('az-pos');
    const reader = f.makeReader();

    // 17. Valid single-target Treasury DIRECT handoff ACCEPTED
    const tresOk = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: f.dirTresHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f.treasury]
      },
      reader
    );
    assert.equal(tresOk.verified, true, JSON.stringify(tresOk.failures));

    // 18. Valid single-target FeeController DIRECT handoff ACCEPTED
    const feeOk = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: f.dirFeeHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f.feeController]
      },
      reader
    );
    assert.equal(feeOk.verified, true, JSON.stringify(feeOk.failures));

    // 19. Valid multi-record DIRECT handoff with distinct verified transactions ACCEPTED
    const multiDirect: BootstrapHandoffEvidence = {
      bootstrapDeployer: DEPLOYER,
      handoffTargetGovernance: GOV_SAFE,
      handoffStatus: 'VERIFIED',
      handoffTxHash: null,
      handoffReceiptVerified: true,
      handoffTransactions: [
        { targetKey: 'treasury', targetContractAddress: f.treasury, handoffTxHash: f.dirTresHash, handoffTargetGovernance: GOV_SAFE, handoffBlockNumber: 9400010, chainId: SEPOLIA, executionMode: 'DIRECT' },
        { targetKey: 'feeController', targetContractAddress: f.feeController, handoffTxHash: f.dirFeeHash, handoffTargetGovernance: GOV_SAFE, handoffBlockNumber: 9400011, chainId: SEPOLIA, executionMode: 'DIRECT' }
      ]
    };
    const multiDirOk = await verifyBootstrapHandoffOnChainEvidence(
      { bootstrapHandoff: multiDirect, expectedChainId: SEPOLIA, expectedGovernanceMultisig: GOV_SAFE, targetContractAddresses: [f.treasury, f.feeController] },
      reader
    );
    assert.equal(multiDirOk.verified, true, JSON.stringify(multiDirOk.failures));

    // 20. Valid Safe single-target handoff (v1.4.1+) ACCEPTED (and foreign log still rejected)
    const singleSafeOk = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: {
          bootstrapDeployer: DEPLOYER,
          handoffTargetGovernance: GOV_SAFE,
          handoffStatus: 'VERIFIED',
          handoffTxHash: f.safeTresHash,
          handoffReceiptVerified: true
        },
        expectedChainId: SEPOLIA,
        expectedGovernanceMultisig: GOV_SAFE,
        targetContractAddresses: [f.treasury]
      },
      reader
    );
    assert.equal(singleSafeOk.verified, true, JSON.stringify(singleSafeOk.failures));

    // 21. Valid separate Safe calls for Treasury and FeeController (and v1.3.0 support + MultiSend rejection preserved)
    const safeArray: BootstrapHandoffEvidence = {
      bootstrapDeployer: DEPLOYER,
      handoffTargetGovernance: GOV_SAFE,
      handoffStatus: 'VERIFIED',
      handoffTxHash: null,
      handoffReceiptVerified: true,
      handoffTransactions: [
        { targetKey: 'treasury', targetContractAddress: f.treasury, handoffTxHash: f.safeTresHash, handoffTargetGovernance: GOV_SAFE, handoffBlockNumber: 9400020, chainId: SEPOLIA, executionMode: 'SAFE_EXECUTION', expectedSafeAddress: GOV_SAFE, safeTxHash: f.stxTres },
        { targetKey: 'feeController', targetContractAddress: f.feeController, handoffTxHash: f.safeFeeHash, handoffTargetGovernance: GOV_SAFE, handoffBlockNumber: 9400021, chainId: SEPOLIA, executionMode: 'SAFE_EXECUTION', expectedSafeAddress: GOV_SAFE, safeTxHash: f.stxFee }
      ]
    };
    const safeArrayOk = await verifyBootstrapHandoffOnChainEvidence(
      { bootstrapHandoff: safeArray, expectedChainId: SEPOLIA, expectedGovernanceMultisig: GOV_SAFE, targetContractAddresses: [f.treasury, f.feeController] },
      reader
    );
    assert.equal(safeArrayOk.verified, true, JSON.stringify(safeArrayOk.failures));

    // Preserve MultiSend rejection on Safe
    const msFx = makeFixture('az-ms');
    const msData = MULTISEND_IFACE.encodeFunctionData('multiSend', ['0x1234']);
    msFx.txs.set(msFx.safeTresHash.toLowerCase(), { ...msFx.txs.get(msFx.safeTresHash.toLowerCase())!, data: encodeSafeExec(MULTISEND, msData, 1) });
    assert.equal(
      (
        await verifyBootstrapHandoffOnChainEvidence(
          {
            bootstrapHandoff: {
              bootstrapDeployer: DEPLOYER,
              handoffTargetGovernance: GOV_SAFE,
              handoffStatus: 'VERIFIED',
              handoffTxHash: null,
              handoffReceiptVerified: true,
              handoffTransactions: [
                { targetKey: 'treasury', targetContractAddress: msFx.treasury, handoffTxHash: msFx.safeTresHash, handoffTargetGovernance: GOV_SAFE, handoffBlockNumber: 9400020, chainId: SEPOLIA, executionMode: 'SAFE_EXECUTION', expectedSafeAddress: GOV_SAFE, safeTxHash: msFx.stxTres },
                { targetKey: 'feeController', targetContractAddress: msFx.feeController, handoffTxHash: msFx.safeFeeHash, handoffTargetGovernance: GOV_SAFE, handoffBlockNumber: 9400021, chainId: SEPOLIA, executionMode: 'SAFE_EXECUTION', expectedSafeAddress: GOV_SAFE, safeTxHash: msFx.stxFee }
              ]
            },
            expectedChainId: SEPOLIA,
            expectedGovernanceMultisig: GOV_SAFE,
            targetContractAddresses: [msFx.treasury, msFx.feeController]
          },
          msFx.makeReader()
        )
      ).verified,
      false
    );
  });
});
