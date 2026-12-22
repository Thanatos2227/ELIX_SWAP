import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getAddress, keccak256, toUtf8Bytes, ZeroAddress } from 'ethers';
import {
  COMPANION_SECURITY_CONTRACTS,
  createEmptyCompanionCircuitBreakerRecord,
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  REQUIRED_ELIS_MANIFEST_CONTRACTS,
  TurnkeySigningNotAuthorizedError,
  validateCompanionSecurityContractEvidence,
  validateSepoliaDeploymentReadiness,
  validateUniqueDeploymentContractAddresses,
  type CompanionSecurityContractRecord,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import { CURATED_TESTNET_NETWORK_INVENTORY } from '../packages/chains/src';

const REPO_ROOT = path.resolve(__dirname, '..');

function loadCheckedInSepoliaManifest(): TestnetDeploymentManifest {
  return JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'testnets', '11155111.manifest.json'), 'utf8')
  ) as TestnetDeploymentManifest;
}

function loadCheckedInSepoliaCompanion(): CompanionSecurityContractRecord {
  return JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'testnets', '11155111.circuit-breaker.json'), 'utf8')
  ) as CompanionSecurityContractRecord;
}

function makeVerifiedCompanionSample(): CompanionSecurityContractRecord {
  const txHash = keccak256(toUtf8Bytes('task164t-cb-tx'));
  return {
    contractName: 'ElisCircuitBreaker',
    chainId: 11155111,
    address: getAddress('0xa100000000000000000000000000000000000017'),
    deploymentTxHash: txHash,
    deploymentBlockNumber: 7500001,
    runtimeBytecodeHash: keccak256('0x6080604052'),
    expectedGovernanceAddress: getAddress('0xa100000000000000000000000000000000000001'),
    expectedEmergencyGuardian: getAddress('0xa100000000000000000000000000000000000002'),
    verificationStatus: 'VERIFIED',
    evidenceReferences: [`https://sepolia.etherscan.io/tx/${txHash}`]
  };
}

describe('TASK 164T — ElisCircuitBreaker Companion Manifest Schema & Local Validation', () => {
  it('1, 13 & 14. Accepts unconfigured checked-in companion manifest while keeping G-6 fail-closed and preserving 12-contract parity', () => {
    const manifest = loadCheckedInSepoliaManifest();
    const companion = loadCheckedInSepoliaCompanion();
    const helperEmpty = createEmptyCompanionCircuitBreakerRecord(11155111);

    assert.deepEqual(companion, helperEmpty);
    assert.equal(companion.contractName, 'ElisCircuitBreaker');
    assert.equal(companion.chainId, 11155111);
    assert.equal(companion.address, null);
    assert.equal(companion.deploymentTxHash, null);
    assert.equal(companion.deploymentBlockNumber, null);
    assert.equal(companion.runtimeBytecodeHash, null);
    assert.equal(companion.expectedGovernanceAddress, null);
    assert.equal(companion.expectedEmergencyGuardian, null);
    assert.equal(companion.verificationStatus, 'NOT_DEPLOYED');
    assert.deepEqual(companion.evidenceReferences, []);

    const compValidation = validateCompanionSecurityContractEvidence(companion);
    assert.equal(compValidation.valid, true, JSON.stringify(compValidation.violations));
    assert.equal(compValidation.verifiedReady, false);

    // Exact 12-contract parity: 11 core manifest slots + 1 companion ElisCircuitBreaker
    assert.equal(REQUIRED_ELIS_MANIFEST_CONTRACTS.length, 11);
    assert.equal(COMPANION_SECURITY_CONTRACTS.length, 1);
    assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);

    const readiness = validateSepoliaDeploymentReadiness({
      manifest,
      companionCircuitBreaker: companion
    });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.totalRequiredContractTargets, 12);
    assert.equal(readiness.verifiedContractTargets, 0);
    assert.equal(readiness.violations.some((v) => v.code === 'MISSING_COMPANION_CIRCUIT_BREAKER'), false);
    assert.ok(readiness.violations.some((v) => v.code === 'COMPANION_CIRCUIT_BREAKER_NOT_VERIFIED'));
    assert.ok(readiness.violations.some((v) => v.code === 'MANIFEST_NOT_VERIFIED'));

    // Locks preserved
    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.sepolia.eligibleForControlledTesting, false);
    const lockErr = new TurnkeySigningNotAuthorizedError(['COMPANION_NOT_DEPLOYED'], 'EVM');
    assert.equal(lockErr.code, 'TURNKEY_SIGNING_NOT_AUTHORIZED');
  });

  it('2 & 3. Detects missing companion manifest and rejects incorrect chain IDs (Mainnet, Anvil, wrong testnet)', () => {
    const manifest = loadCheckedInSepoliaManifest();
    const missingRes = validateSepoliaDeploymentReadiness({ manifest });
    assert.equal(missingRes.ready, false);
    assert.ok(missingRes.violations.some((v) => v.code === 'MISSING_COMPANION_CIRCUIT_BREAKER'));

    // Mainnet & Anvil rejected statically
    for (const badChain of [1, 137, 31337]) {
      const res = validateCompanionSecurityContractEvidence({
        ...createEmptyCompanionCircuitBreakerRecord(badChain)
      });
      assert.equal(res.valid, false);
      assert.ok(res.violations.some((v) => v.code === 'ENVIRONMENT_CONFUSION'));
    }

    // Arbitrary unapproved chain rejected
    const unknownRes = validateCompanionSecurityContractEvidence(
      createEmptyCompanionCircuitBreakerRecord(999999)
    );
    assert.equal(unknownRes.valid, false);
    assert.ok(unknownRes.violations.some((v) => v.code === 'UNAPPROVED_TESTNET_CHAIN_ID'));

    // Non-Sepolia curated chain rejected by Sepolia readiness gate
    const arbCompanion = createEmptyCompanionCircuitBreakerRecord(421614);
    const readiness = validateSepoliaDeploymentReadiness({
      manifest,
      companionCircuitBreaker: arbCompanion
    });
    assert.ok(readiness.violations.some((v) => v.code === 'COMPANION_CHAIN_MISMATCH'));
  });

  it('4. Rejects duplicate contract addresses and duplicate ElisCircuitBreaker slot inside core manifest contracts', () => {
    const manifest = loadCheckedInSepoliaManifest();
    const sharedAddr = getAddress('0xa100000000000000000000000000000000000091');
    manifest.contracts.treasury.address = sharedAddr;

    const dupAddrViolations = validateUniqueDeploymentContractAddresses({
      contracts: manifest.contracts,
      companionCircuitBreakerAddress: sharedAddr,
      requiredDependencies: manifest.requiredDependencies
    });
    assert.ok(dupAddrViolations.some((v) => v.code === 'DUPLICATE_CONTRACT_ADDRESS'));

    // Injecting ElisCircuitBreaker name inside core manifest slots fails duplicate check
    manifest.contracts.unifiedRouter.contractName = 'ElisCircuitBreaker';
    const dupSlotRes = validateSepoliaDeploymentReadiness({
      manifest,
      companionCircuitBreaker: loadCheckedInSepoliaCompanion()
    });
    assert.ok(dupSlotRes.violations.some((v) => v.code === 'DUPLICATE_COMPANION_CONTRACT_RECORD'));
  });

  it('5, 6 & 7. Rejects missing address when verified, placeholder addresses, Anvil addresses, and zero addresses', () => {
    const valid = makeVerifiedCompanionSample();

    const missingAddr = validateCompanionSecurityContractEvidence({ ...valid, address: null });
    assert.equal(missingAddr.valid, false);
    assert.ok(missingAddr.violations.some((v) => v.code === 'MISSING_COMPANION_ADDRESS'));

    const zeroAddr = validateCompanionSecurityContractEvidence({ ...valid, address: ZeroAddress });
    assert.equal(zeroAddr.valid, false);
    assert.ok(zeroAddr.violations.some((v) => v.code === 'ZERO_ADDRESS_FORBIDDEN'));

    const zeroGov = validateCompanionSecurityContractEvidence({ ...valid, expectedGovernanceAddress: ZeroAddress });
    assert.equal(zeroGov.valid, false);
    assert.ok(zeroGov.violations.some((v) => v.code === 'ZERO_ADDRESS_FORBIDDEN'));

    const repeatingPlaceholder = validateCompanionSecurityContractEvidence({
      ...valid,
      address: '0x' + '1'.repeat(40)
    });
    assert.equal(repeatingPlaceholder.valid, false);
    assert.ok(repeatingPlaceholder.violations.some((v) => v.code === 'PLACEHOLDER_ADDRESS_PROHIBITED'));

    const legacyPlaceholder = validateCompanionSecurityContractEvidence({
      ...valid,
      expectedGovernanceAddress: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e'
    });
    assert.equal(legacyPlaceholder.valid, false);
    assert.ok(legacyPlaceholder.violations.some((v) => v.code === 'PLACEHOLDER_ADDRESS_PROHIBITED'));

    const anvilGuardian = validateCompanionSecurityContractEvidence({
      ...valid,
      expectedEmergencyGuardian: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65'
    });
    assert.equal(anvilGuardian.valid, false);
    assert.ok(anvilGuardian.violations.some((v) => v.code === 'ANVIL_ADDRESS_ON_TESTNET'));
  });

  it('8, 9, 10 & 11. Rejects missing txHash, blockNumber, runtimeBytecodeHash, and false VERIFIED / non-null NOT_DEPLOYED', () => {
    const valid = makeVerifiedCompanionSample();

    const noTx = validateCompanionSecurityContractEvidence({ ...valid, deploymentTxHash: null });
    assert.equal(noTx.valid, false);
    assert.ok(noTx.violations.some((v) => v.code === 'INVALID_DEPLOYMENT_TX_HASH'));

    const noBlock = validateCompanionSecurityContractEvidence({ ...valid, deploymentBlockNumber: null });
    assert.equal(noBlock.valid, false);
    assert.ok(noBlock.violations.some((v) => v.code === 'INVALID_DEPLOYMENT_BLOCK'));

    const noBytecode = validateCompanionSecurityContractEvidence({ ...valid, runtimeBytecodeHash: null });
    assert.equal(noBytecode.valid, false);
    assert.ok(noBytecode.violations.some((v) => v.code === 'MISSING_OR_INVALID_RUNTIME_BYTECODE_HASH'));

    const emptyCodeHash = validateCompanionSecurityContractEvidence({
      ...valid,
      runtimeBytecodeHash: keccak256('0x')
    });
    assert.equal(emptyCodeHash.valid, false);
    assert.ok(emptyCodeHash.violations.some((v) => v.code === 'MISSING_OR_INVALID_RUNTIME_BYTECODE_HASH'));

    // False verified status without evidence references
    const falseVerified = validateCompanionSecurityContractEvidence({
      ...createEmptyCompanionCircuitBreakerRecord(11155111),
      verificationStatus: 'VERIFIED'
    });
    assert.equal(falseVerified.valid, false);
    assert.equal(falseVerified.verifiedReady, false);

    // NOT_DEPLOYED carrying populated deployment evidence fails closed
    const forgedNotDeployed = validateCompanionSecurityContractEvidence({
      ...createEmptyCompanionCircuitBreakerRecord(11155111),
      address: valid.address
    });
    assert.equal(forgedNotDeployed.valid, false);
    assert.ok(forgedNotDeployed.violations.some((v) => v.code === 'UNDECLARED_DEPLOYMENT_EVIDENCE_IN_NOT_DEPLOYED'));
  });

  it('12. Enforces governance vs guardian separation and cross-manifest parity', () => {
    const valid = makeVerifiedCompanionSample();
    const dupRole = validateCompanionSecurityContractEvidence({
      ...valid,
      expectedEmergencyGuardian: valid.expectedGovernanceAddress
    });
    assert.equal(dupRole.valid, false);
    assert.ok(dupRole.violations.some((v) => v.code === 'DUPLICATE_GOVERNANCE_AND_GUARDIAN'));

    const manifest = loadCheckedInSepoliaManifest();
    manifest.ownershipGovernance.expectedGovernanceAddress = getAddress('0xa100000000000000000000000000000000000008');
    manifest.ownershipGovernance.emergencyPauseGuardian = getAddress('0xa100000000000000000000000000000000000009');

    const parityMismatch = validateSepoliaDeploymentReadiness({
      manifest,
      companionCircuitBreaker: valid
    });
    assert.ok(parityMismatch.violations.some((v) => v.code === 'COMPANION_GOVERNANCE_MISMATCH'));
    assert.ok(parityMismatch.violations.some((v) => v.code === 'COMPANION_GUARDIAN_MISMATCH'));
  });
});
