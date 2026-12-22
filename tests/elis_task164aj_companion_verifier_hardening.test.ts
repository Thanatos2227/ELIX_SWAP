import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  REQUIRED_ELIS_MANIFEST_CONTRACTS,
  createEmptyCompanionCircuitBreakerRecord,
  createEmptyTestnetManifest,
  validateBoundOnChainManifestEvidence,
  validateSepoliaDeploymentReadiness,
  verifyBootstrapHandoffOnChainEvidence,
  verifyCompanionContractOnChainEvidence,
  verifyManifestAgainstOnChainEvidence,
  type CompanionSecurityContractRecord,
  type OnChainManifestReader,
  type OnChainManifestReceipt
} from '../packages/contracts/src';

function deriveAddress(label: string): string {
  return ethers.getAddress('0x' + ethers.keccak256(ethers.toUtf8Bytes(label)).slice(2, 42));
}

const SEPOLIA_CHAIN_ID = 11155111;
const SAMPLE_BYTECODE = '0x6080604052348015600f57600080fd5b50603f80601d6000396000f3fe';
const SAMPLE_BYTECODE_HASH = ethers.keccak256(SAMPLE_BYTECODE);
const GOV_ADDR = deriveAddress('164aj-gov-safe');
const GUARDIAN_ADDR = deriveAddress('164aj-emergency-guardian');
const DEPLOYER_ADDR = deriveAddress('164aj-deployer');
const COMPANION_ADDR = deriveAddress('164aj-elis-circuit-breaker');
const COMPANION_TX_HASH = ethers.keccak256(ethers.toUtf8Bytes('164aj-companion-deploy-tx'));
const COMPANION_BLOCK = 7700001;

const WETH_SEPOLIA = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const USDC_SEPOLIA = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const ACROSS_SPOKE_SEPOLIA = '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662';

function makeValidCompanionRecord(
  overrides: Partial<CompanionSecurityContractRecord> = {}
): CompanionSecurityContractRecord {
  return {
    contractName: 'ElisCircuitBreaker',
    chainId: SEPOLIA_CHAIN_ID,
    address: COMPANION_ADDR,
    deploymentTxHash: COMPANION_TX_HASH,
    deploymentBlockNumber: COMPANION_BLOCK,
    runtimeBytecodeHash: SAMPLE_BYTECODE_HASH,
    expectedGovernanceAddress: GOV_ADDR,
    expectedEmergencyGuardian: GUARDIAN_ADDR,
    verificationStatus: 'VERIFIED',
    evidenceReferences: [`https://sepolia.etherscan.io/tx/${COMPANION_TX_HASH}`],
    ...overrides
  };
}

type CompanionReader = OnChainManifestReader & {
  getEmergencyGuardian?: (address: string) => Promise<string | null>;
};

function makeValidReader(overrides: Partial<CompanionReader> = {}): CompanionReader {
  return {
    getChainId: async () => SEPOLIA_CHAIN_ID,
    getCode: async () => SAMPLE_BYTECODE,
    getTransactionReceipt: async (): Promise<OnChainManifestReceipt> => ({
      transactionHash: COMPANION_TX_HASH,
      blockNumber: COMPANION_BLOCK,
      status: 1,
      contractAddress: COMPANION_ADDR
    }),
    getGovernanceOwner: async () => GOV_ADDR,
    getEmergencyGuardian: async () => GUARDIAN_ADDR,
    ...overrides
  };
}

async function buildFull12ContractSepoliaFixture() {
  const requiredDependencies = {
    weth: {
      dependencyName: 'Wrapped Ether (Sepolia)',
      address: WETH_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'chains.data.ts',
      bytecodeVerified: true
    },
    usdc: {
      dependencyName: 'USD Coin (Sepolia)',
      address: USDC_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'chains.data.ts',
      bytecodeVerified: true
    },
    acrossV3SpokePool: {
      dependencyName: 'Across V3 SpokePool (Sepolia)',
      address: ACROSS_SPOKE_SEPOLIA,
      requiredForExecution: true,
      sourceConfigRef: 'protocols/across.ts',
      bytecodeVerified: true
    },
    permit2: {
      dependencyName: 'Permit2 (Sepolia)',
      address: null,
      requiredForExecution: false,
      sourceConfigRef: 'protocols/permit2.ts',
      bytecodeVerified: false
    }
  };
  const manifest = createEmptyTestnetManifest({
    networkId: 'sepolia',
    chainId: SEPOLIA_CHAIN_ID,
    requiredDependencies
  });
  manifest.sourceCommit = '6bc0685e7fcaa897e7392c07183f09ceacdf8898';
  manifest.deploymentTimestamp = new Date().toISOString();
  manifest.verificationStatus = 'VERIFIED';
  manifest.evidenceReferences = ['https://github.com/Thanatos2227/ELIX_SWAP/actions/runs/49611119901'];
  manifest.ownershipGovernance = {
    expectedGovernanceAddress: GOV_ADDR,
    observedGovernanceOwner: GOV_ADDR,
    pendingGovernanceAddress: null,
    emergencyPauseGuardian: GUARDIAN_ADDR,
    ownershipVerified: true,
    ownershipEvidenceRef: 'https://sepolia.etherscan.io/tx/handoff-164aj'
  };

  const receiptMap = new Map<string, OnChainManifestReceipt>();
  REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
    const addr = deriveAddress(`164aj-core-${spec.key}`);
    const txHash = ethers.keccak256(ethers.toUtf8Bytes(`164aj-core-tx-${spec.key}`));
    const blockNumber = COMPANION_BLOCK + idx + 1;
    manifest.contracts[spec.key] = {
      contractName: spec.contractName,
      address: addr,
      deploymentTxHash: txHash,
      deploymentBlockNumber: blockNumber,
      runtimeBytecodeHash: SAMPLE_BYTECODE_HASH,
      verificationStatus: 'VERIFIED',
      evidenceReferences: [`https://sepolia.etherscan.io/tx/${txHash}`]
    };
    receiptMap.set(txHash.toLowerCase(), {
      transactionHash: txHash,
      contractAddress: addr,
      blockNumber,
      status: 1,
      chainId: SEPOLIA_CHAIN_ID,
      logs: []
    });
  });

  const companion = makeValidCompanionRecord();
  receiptMap.set(COMPANION_TX_HASH.toLowerCase(), {
    transactionHash: COMPANION_TX_HASH,
    contractAddress: COMPANION_ADDR,
    blockNumber: COMPANION_BLOCK,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
    logs: []
  });

  const govTransferredTopic = ethers.keccak256(ethers.toUtf8Bytes('GovernanceTransferred(address,address)'));
  const handoffTxHash = ethers.keccak256(ethers.toUtf8Bytes('164aj-handoff-tx'));
  const feeHandoffTxHash = ethers.keccak256(ethers.toUtf8Bytes('164aj-fee-handoff-tx'));
  receiptMap.set(handoffTxHash.toLowerCase(), {
    transactionHash: handoffTxHash,
    to: manifest.contracts.treasury.address!,
    contractAddress: manifest.contracts.treasury.address!,
    blockNumber: COMPANION_BLOCK + 50,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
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
    blockNumber: COMPANION_BLOCK + 51,
    status: 1,
    chainId: SEPOLIA_CHAIN_ID,
    logs: [
      {
        address: manifest.contracts.feeController.address!,
        topics: [govTransferredTopic, ethers.zeroPadValue(DEPLOYER_ADDR, 32), ethers.zeroPadValue(GOV_ADDR, 32)]
      }
    ]
  });

  const reader: CompanionReader = {
    getChainId: async () => SEPOLIA_CHAIN_ID,
    getCode: async () => SAMPLE_BYTECODE,
    getTransactionReceipt: async (hash: string) => receiptMap.get(hash.toLowerCase()) ?? null,
    getTransaction: async (hash: string) => {
      const rec = receiptMap.get(hash.toLowerCase());
      if (!rec) return null;
      return {
        hash: rec.transactionHash,
        to: rec.to ?? manifest.contracts.treasury.address!,
        data: '0x238efcbc',
        chainId: rec.chainId ?? SEPOLIA_CHAIN_ID,
        blockNumber: rec.blockNumber
      };
    },
    getGovernanceOwner: async () => GOV_ADDR,
    getEmergencyGuardian: async () => GUARDIAN_ADDR
  };

  const onChainEvidence = await verifyManifestAgainstOnChainEvidence(manifest, reader, ethers.keccak256);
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
        handoffBlockNumber: COMPANION_BLOCK + 50,
        chainId: SEPOLIA_CHAIN_ID
      },
      {
        targetKey: 'feeController' as const,
        targetContractAddress: manifest.contracts.feeController.address!,
        handoffTxHash: feeHandoffTxHash,
        handoffTargetGovernance: GOV_ADDR,
        handoffBlockNumber: COMPANION_BLOCK + 51,
        chainId: SEPOLIA_CHAIN_ID
      }
    ]
  };
  const onChainHandoffEvidence = await verifyBootstrapHandoffOnChainEvidence(
    {
      bootstrapHandoff,
      expectedChainId: SEPOLIA_CHAIN_ID,
      expectedGovernanceMultisig: GOV_ADDR,
      targetContractAddresses: [
        manifest.contracts.treasury.address!,
        manifest.contracts.feeController.address!
      ]
    },
    reader
  );

  return {
    manifest,
    companion,
    reader,
    onChainEvidence,
    companionOnChainEvidence,
    bootstrapHandoff,
    onChainHandoffEvidence
  };
}

describe('TASK 164AJ — ElisCircuitBreaker On-Chain Evidence Fail-Closed Hardening', () => {
  it('1. Isolated failure: missing getTransactionReceipt fails verification while other checks pass', async () => {
    const reader = makeValidReader();
    delete reader.getTransactionReceipt;

    const res = await verifyCompanionContractOnChainEvidence(makeValidCompanionRecord(), reader, ethers.keccak256);
    assert.equal(res.verified, false);
    assert.equal(res.chainIdVerified, true);
    assert.equal(res.bytecodePresent, true);
    assert.equal(res.runtimeHashMatched, true);
    assert.equal(res.receiptConfirmed, false);
    assert.equal(res.contractAddressMatched, false);
    assert.equal(res.governanceOwnerMatched, true);
    assert.equal(res.emergencyGuardianMatched, true);
    assert.ok(res.failures.some((f) => f.includes('getTransactionReceipt is required')));
  });

  it('2. Isolated failure: missing getGovernanceOwner fails verification while other checks pass', async () => {
    const reader = makeValidReader();
    delete reader.getGovernanceOwner;

    const res = await verifyCompanionContractOnChainEvidence(makeValidCompanionRecord(), reader, ethers.keccak256);
    assert.equal(res.verified, false);
    assert.equal(res.chainIdVerified, true);
    assert.equal(res.bytecodePresent, true);
    assert.equal(res.runtimeHashMatched, true);
    assert.equal(res.receiptConfirmed, true);
    assert.equal(res.contractAddressMatched, true);
    assert.equal(res.governanceOwnerMatched, false);
    assert.equal(res.emergencyGuardianMatched, true);
    assert.ok(res.failures.some((f) => f.includes('getGovernanceOwner is required')));
  });

  it('3. Isolated failure: missing getEmergencyGuardian fails verification while other checks pass', async () => {
    const reader = makeValidReader();
    delete reader.getEmergencyGuardian;

    const res = await verifyCompanionContractOnChainEvidence(makeValidCompanionRecord(), reader, ethers.keccak256);
    assert.equal(res.verified, false);
    assert.equal(res.chainIdVerified, true);
    assert.equal(res.bytecodePresent, true);
    assert.equal(res.runtimeHashMatched, true);
    assert.equal(res.receiptConfirmed, true);
    assert.equal(res.contractAddressMatched, true);
    assert.equal(res.governanceOwnerMatched, true);
    assert.equal(res.emergencyGuardianMatched, false);
    assert.ok(res.failures.some((f) => f.includes('getEmergencyGuardian is required')));
  });

  it('4. Isolated failure: null or unsuccessful (status !== 1) receipt fails verification', async () => {
    const nullReceiptRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({ getTransactionReceipt: async () => null }),
      ethers.keccak256
    );
    assert.equal(nullReceiptRes.verified, false);
    assert.equal(nullReceiptRes.receiptConfirmed, false);
    assert.equal(nullReceiptRes.governanceOwnerMatched, true);
    assert.equal(nullReceiptRes.emergencyGuardianMatched, true);
    assert.ok(nullReceiptRes.failures.some((f) => f.includes('receipt not found')));

    const revertedReceiptRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getTransactionReceipt: async () => ({
          transactionHash: COMPANION_TX_HASH,
          blockNumber: COMPANION_BLOCK,
          status: 0,
          contractAddress: COMPANION_ADDR
        })
      }),
      ethers.keccak256
    );
    assert.equal(revertedReceiptRes.verified, false);
    assert.equal(revertedReceiptRes.receiptConfirmed, false);
    assert.equal(revertedReceiptRes.contractAddressMatched, true);
    assert.ok(revertedReceiptRes.failures.some((f) => f.includes('receipt status')));
  });

  it('5. Isolated failure: receipt transaction hash mismatch fails verification (and supports hash alias)', async () => {
    const wrongTxHash = ethers.keccak256(ethers.toUtf8Bytes('164aj-wrong-tx-hash'));
    const mismatchRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getTransactionReceipt: async () => ({
          transactionHash: wrongTxHash,
          blockNumber: COMPANION_BLOCK,
          status: 1,
          contractAddress: COMPANION_ADDR
        })
      }),
      ethers.keccak256
    );
    assert.equal(mismatchRes.verified, false);
    assert.equal(mismatchRes.receiptConfirmed, false);
    assert.equal(mismatchRes.contractAddressMatched, true);
    assert.ok(mismatchRes.failures.some((f) => f.includes('transactionHash mismatch')));

    const hashAliasRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getTransactionReceipt: async () => ({
          hash: COMPANION_TX_HASH.toUpperCase().replace('0X', '0x'),
          blockNumber: COMPANION_BLOCK,
          status: 1,
          contractAddress: COMPANION_ADDR
        })
      }),
      ethers.keccak256
    );
    assert.equal(hashAliasRes.verified, true, JSON.stringify(hashAliasRes.failures));
    assert.equal(hashAliasRes.receiptConfirmed, true);
  });

  it('6. Isolated failure: receipt block number mismatch or missing fails verification', async () => {
    const wrongBlockRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getTransactionReceipt: async () => ({
          transactionHash: COMPANION_TX_HASH,
          blockNumber: COMPANION_BLOCK + 99,
          status: 1,
          contractAddress: COMPANION_ADDR
        })
      }),
      ethers.keccak256
    );
    assert.equal(wrongBlockRes.verified, false);
    assert.equal(wrongBlockRes.receiptConfirmed, false);
    assert.equal(wrongBlockRes.contractAddressMatched, true);
    assert.ok(wrongBlockRes.failures.some((f) => f.includes('blockNumber')));

    const missingBlockRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getTransactionReceipt: async () => ({
          transactionHash: COMPANION_TX_HASH,
          status: 1,
          contractAddress: COMPANION_ADDR
        })
      }),
      ethers.keccak256
    );
    assert.equal(missingBlockRes.verified, false);
    assert.equal(missingBlockRes.receiptConfirmed, false);
    assert.ok(missingBlockRes.failures.some((f) => f.includes('blockNumber')));
  });

  it('7. Isolated failure: receipt contract address mismatch or null fails verification', async () => {
    const wrongContractRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getTransactionReceipt: async () => ({
          transactionHash: COMPANION_TX_HASH,
          blockNumber: COMPANION_BLOCK,
          status: 1,
          contractAddress: deriveAddress('164aj-other-contract')
        })
      }),
      ethers.keccak256
    );
    assert.equal(wrongContractRes.verified, false);
    assert.equal(wrongContractRes.receiptConfirmed, false);
    assert.equal(wrongContractRes.contractAddressMatched, false);
    assert.ok(wrongContractRes.failures.some((f) => f.includes('contractAddress mismatch')));

    const nullContractRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getTransactionReceipt: async () => ({
          transactionHash: COMPANION_TX_HASH,
          blockNumber: COMPANION_BLOCK,
          status: 1,
          contractAddress: null
        })
      }),
      ethers.keccak256
    );
    assert.equal(nullContractRes.verified, false);
    assert.equal(nullContractRes.contractAddressMatched, false);
    assert.equal(nullContractRes.receiptConfirmed, false);
  });

  it('8. Isolated failure: empty bytecode (0x / 0x0) fails verification', async () => {
    for (const emptyCode of ['0x', '0x0', '']) {
      const res = await verifyCompanionContractOnChainEvidence(
        makeValidCompanionRecord(),
        makeValidReader({ getCode: async () => emptyCode }),
        ethers.keccak256
      );
      assert.equal(res.verified, false);
      assert.equal(res.bytecodePresent, false);
      assert.equal(res.runtimeHashMatched, false);
      assert.equal(res.receiptConfirmed, true);
      assert.equal(res.governanceOwnerMatched, true);
      assert.equal(res.emergencyGuardianMatched, true);
      assert.ok(res.failures.some((f) => f.includes('empty bytecode')));
    }
  });

  it('9. Isolated failure: runtime bytecode hash mismatch fails verification (and uppercase expected hash passes)', async () => {
    const mismatchRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({ getCode: async () => `${SAMPLE_BYTECODE}00` }),
      ethers.keccak256
    );
    assert.equal(mismatchRes.verified, false);
    assert.equal(mismatchRes.bytecodePresent, true);
    assert.equal(mismatchRes.runtimeHashMatched, false);
    assert.equal(mismatchRes.receiptConfirmed, true);
    assert.ok(mismatchRes.failures.some((f) => f.includes('bytecode hash mismatch')));

    const upperHashRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord({
        runtimeBytecodeHash: '0x' + SAMPLE_BYTECODE_HASH.slice(2).toUpperCase()
      }),
      makeValidReader(),
      ethers.keccak256
    );
    assert.equal(upperHashRes.verified, true, JSON.stringify(upperHashRes.failures));
    assert.equal(upperHashRes.runtimeHashMatched, true);
  });

  it('10. Isolated failure: governance address mismatch fails verification while guardian passes', async () => {
    const res = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getGovernanceOwner: async () => deriveAddress('164aj-wrong-gov')
      }),
      ethers.keccak256
    );
    assert.equal(res.verified, false);
    assert.equal(res.governanceOwnerMatched, false);
    assert.equal(res.emergencyGuardianMatched, true);
    assert.equal(res.receiptConfirmed, true);
    assert.ok(res.failures.some((f) => f.includes('governance mismatch')));
  });

  it('11. Isolated failure: emergency guardian mismatch fails verification while governance passes', async () => {
    const res = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({
        getEmergencyGuardian: async () => deriveAddress('164aj-wrong-guardian')
      }),
      ethers.keccak256
    );
    assert.equal(res.verified, false);
    assert.equal(res.emergencyGuardianMatched, false);
    assert.equal(res.governanceOwnerMatched, true);
    assert.equal(res.receiptConfirmed, true);
    assert.ok(res.failures.some((f) => f.includes('guardian mismatch')));
  });

  it('12. Isolated failure: wrong or missing chain ID fails verification while other checks pass', async () => {
    const wrongChainRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord(),
      makeValidReader({ getChainId: async () => 421614 }),
      ethers.keccak256
    );
    assert.equal(wrongChainRes.verified, false);
    assert.equal(wrongChainRes.chainIdVerified, false);
    assert.equal(wrongChainRes.observedChainId, 421614);
    assert.equal(wrongChainRes.bytecodePresent, true);
    assert.equal(wrongChainRes.runtimeHashMatched, true);
    assert.equal(wrongChainRes.receiptConfirmed, true);
    assert.equal(wrongChainRes.governanceOwnerMatched, true);
    assert.equal(wrongChainRes.emergencyGuardianMatched, true);
    assert.ok(wrongChainRes.failures.some((f) => f.includes('mismatches companion chainId')));
  });

  it('13. RPC error handling: each RPC method or keccak256Hex throwing becomes an explicit failure without escaping', async () => {
    const failingMethods: Array<{
      label: string;
      readerOverride: Partial<CompanionReader>;
      hashOverride?: (hexBytes: string) => string;
    }> = [
      { label: 'getChainId', readerOverride: { getChainId: async () => { throw new Error('rpc chain timeout'); } } },
      { label: 'getCode', readerOverride: { getCode: async () => { throw new Error('rpc getCode timeout'); } } },
      {
        label: 'getTransactionReceipt',
        readerOverride: { getTransactionReceipt: async () => { throw new Error('rpc receipt timeout'); } }
      },
      {
        label: 'getGovernanceOwner',
        readerOverride: { getGovernanceOwner: async () => { throw new Error('rpc gov call revert'); } }
      },
      {
        label: 'getEmergencyGuardian',
        readerOverride: { getEmergencyGuardian: async () => { throw new Error('rpc guardian call revert'); } }
      },
      {
        label: 'runtime bytecode hash computation',
        readerOverride: {},
        hashOverride: () => {
          throw new Error('keccak boom');
        }
      }
    ];

    for (const item of failingMethods) {
      const res = await verifyCompanionContractOnChainEvidence(
        makeValidCompanionRecord(),
        makeValidReader(item.readerOverride),
        item.hashOverride ?? ethers.keccak256
      );
      assert.equal(res.verified, false, `${item.label} should fail verification`);
      assert.ok(
        res.failures.some((f) => f.includes(item.label) || f.includes('keccak boom')),
        `${item.label} failure missing: ${JSON.stringify(res.failures)}`
      );
    }
  });

  it('14. Malformed or missing evidence fields fail closed', async () => {
    const notDeployedRes = await verifyCompanionContractOnChainEvidence(
      createEmptyCompanionCircuitBreakerRecord(SEPOLIA_CHAIN_ID),
      makeValidReader(),
      ethers.keccak256
    );
    assert.equal(notDeployedRes.verified, false);
    assert.equal(notDeployedRes.chainIdVerified, false);
    assert.equal(notDeployedRes.bytecodePresent, false);
    assert.equal(notDeployedRes.receiptConfirmed, false);
    assert.equal(notDeployedRes.governanceOwnerMatched, false);
    assert.equal(notDeployedRes.emergencyGuardianMatched, false);

    const unverifiedRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord({ verificationStatus: 'UNVERIFIED' }),
      makeValidReader(),
      ethers.keccak256
    );
    assert.equal(unverifiedRes.verified, false);
    assert.ok(unverifiedRes.failures.some((f) => f.includes('not VERIFIED')));

    const missingHashRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord({ runtimeBytecodeHash: null }),
      makeValidReader(),
      ethers.keccak256
    );
    assert.equal(missingHashRes.verified, false);
    assert.equal(missingHashRes.runtimeHashMatched, false);
    assert.ok(missingHashRes.failures.some((f) => f.includes('MISSING_OR_INVALID_RUNTIME_BYTECODE_HASH')));

    const missingTxRes = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord({ deploymentTxHash: null }),
      makeValidReader(),
      ethers.keccak256
    );
    assert.equal(missingTxRes.verified, false);
    assert.equal(missingTxRes.receiptConfirmed, false);
    assert.ok(missingTxRes.failures.some((f) => f.includes('INVALID_DEPLOYMENT_TX_HASH')));
  });

  it('15. Complete valid companion verification succeeds with all outcome flags true', async () => {
    const res = await verifyCompanionContractOnChainEvidence(
      makeValidCompanionRecord({
        address: COMPANION_ADDR.toLowerCase(),
        expectedGovernanceAddress: GOV_ADDR.toLowerCase(),
        expectedEmergencyGuardian: GUARDIAN_ADDR.toLowerCase()
      }),
      makeValidReader(),
      ethers.keccak256
    );
    assert.equal(res.verified, true, JSON.stringify(res.failures));
    assert.equal(res.chainIdVerified, true);
    assert.equal(res.bytecodePresent, true);
    assert.equal(res.runtimeHashMatched, true);
    assert.equal(res.receiptConfirmed, true);
    assert.equal(res.contractAddressMatched, true);
    assert.equal(res.governanceOwnerMatched, true);
    assert.equal(res.emergencyGuardianMatched, true);
    assert.equal(res.observedChainId, SEPOLIA_CHAIN_ID);
    assert.equal(res.failures.length, 0);
  });

  it('16. Readiness integration: manual partial companion evidence cannot bypass readiness and failed companion cannot count toward 12 targets', async () => {
    const bundle = await buildFull12ContractSepoliaFixture();

    // Baseline: full 12-contract bundle passes readiness
    const baselineReady = validateSepoliaDeploymentReadiness({
      manifest: bundle.manifest,
      companionCircuitBreaker: bundle.companion,
      onChainEvidence: bundle.onChainEvidence,
      companionOnChainEvidence: bundle.companionOnChainEvidence,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: bundle.bootstrapHandoff,
      onChainHandoffEvidence: bundle.onChainHandoffEvidence
    });
    assert.equal(baselineReady.ready, true, JSON.stringify(baselineReady.violations));
    assert.equal(baselineReady.verifiedContractTargets, DEPLOY_SCRIPT_TOTAL_CONTRACTS);

    // Manually constructed object claiming verified=true without individual RPC verification outcomes is rejected
    const forgedManualEvidence = {
      provenance: 'ON_CHAIN_RPC_VERIFIED' as const,
      verified: true,
      chainIdVerified: true,
      address: bundle.companion.address,
      observedChainId: SEPOLIA_CHAIN_ID,
      checkedAtIso: new Date().toISOString(),
      failures: [] as string[]
    };
    const manualBypassCheck = validateBoundOnChainManifestEvidence({
      manifest: bundle.manifest,
      onChainEvidence: bundle.onChainEvidence,
      expectedChainId: SEPOLIA_CHAIN_ID,
      companionCircuitBreaker: bundle.companion,
      companionOnChainEvidence: forgedManualEvidence
    });
    assert.equal(manualBypassCheck.valid, false);
    assert.ok(manualBypassCheck.violations.some((v) => v.code === 'ONCHAIN_BYTECODE_NOT_VERIFIED'));
    assert.ok(manualBypassCheck.violations.some((v) => v.code === 'ONCHAIN_RECEIPT_NOT_VERIFIED'));
    assert.ok(manualBypassCheck.violations.some((v) => v.code === 'ONCHAIN_GOVERNANCE_OWNER_NOT_VERIFIED'));
    assert.ok(manualBypassCheck.violations.some((v) => v.code === 'ONCHAIN_EMERGENCY_GUARDIAN_NOT_VERIFIED'));

    // Failed companion verification from missing getEmergencyGuardian cannot contribute to the 12 verified targets
    const noGuardianReader = makeValidReader();
    delete noGuardianReader.getEmergencyGuardian;
    const failedCompanionEv = await verifyCompanionContractOnChainEvidence(
      bundle.companion,
      noGuardianReader,
      ethers.keccak256
    );
    assert.equal(failedCompanionEv.verified, false);

    const readinessWithFailedCompanion = validateSepoliaDeploymentReadiness({
      manifest: bundle.manifest,
      companionCircuitBreaker: bundle.companion,
      onChainEvidence: bundle.onChainEvidence,
      companionOnChainEvidence: failedCompanionEv,
      deployerAddress: DEPLOYER_ADDR,
      governanceMultisig: GOV_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      bootstrapHandoff: bundle.bootstrapHandoff,
      onChainHandoffEvidence: bundle.onChainHandoffEvidence
    });
    assert.equal(readinessWithFailedCompanion.ready, false);
    assert.equal(readinessWithFailedCompanion.verifiedContractTargets, 11);
    assert.ok(
      readinessWithFailedCompanion.violations.some((v) => v.code === 'COMPANION_ONCHAIN_NOT_VERIFIED'),
      JSON.stringify(readinessWithFailedCompanion.violations)
    );
  });
});
