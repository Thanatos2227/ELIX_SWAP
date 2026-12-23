import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAddress, ZeroAddress } from 'ethers';
import {
  EXPECTED_SAFE_OWNER_COUNT,
  EXPECTED_SAFE_THRESHOLD,
  validateEmergencyGuardianAttestation,
  verifySafeGovernanceOnChain,
  type SafeGovernanceRpcReader,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import { executeDeploymentEvidenceCaptureWorkflow } from '../scripts/reconcile-sepolia-deployment';

// Synthetic non-Anvil deterministic fixtures (zero real keys/secrets)
const OWNER_1 = '0xA000000000000000000000000000000000000001';
const OWNER_2 = '0xA000000000000000000000000000000000000002';
const OWNER_3 = '0xA000000000000000000000000000000000000003';
const OWNER_4 = '0x20d54068d7ee45aF16f35763EF95eeb6e6De04b3';
const OTHER_OWNER = '0xA000000000000000000000000000000000000005';
const SAFE_ADDR = '0xB000000000000000000000000000000000000010';
const GUARDIAN_ADDR = '0xC000000000000000000000000000000000000020';
const DEPLOYER_ADDR = '0xD000000000000000000000000000000000000030';
const SAFE_CODE = '0x6080604052600080fd';
const FOUR_OWNERS = [OWNER_1, OWNER_2, OWNER_3, OWNER_4] as const;

function makeSafeReader(overrides: Partial<SafeGovernanceRpcReader> = {}): SafeGovernanceRpcReader {
  return {
    getChainId: async () => 11155111,
    getCode: async () => SAFE_CODE,
    getSafeOwners: async () => [...FOUR_OWNERS],
    getSafeThreshold: async () => 3,
    ...overrides
  };
}

describe('TASK 164BJ — Deployment Readiness Technical Gap Closure', () => {
  it('1, 2, 3, 4. Safe verification rejects owner-set mismatch, wrong threshold, missing Safe, and dual-RPC disagreement', async () => {
    const mismatch = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeSafeReader({ getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, OTHER_OWNER] }),
      secondaryReader: makeSafeReader({ getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, OTHER_OWNER] })
    });
    assert.equal(mismatch.verified, false);
    assert.ok(mismatch.violationCodes.includes('MISSING_DEPLOYED_SAFE_OWNER'));
    assert.ok(mismatch.violationCodes.includes('UNEXPECTED_DEPLOYED_SAFE_OWNER'));

    const badThreshold = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeSafeReader({ getSafeThreshold: async () => 2 }),
      secondaryReader: makeSafeReader({ getSafeThreshold: async () => 2 })
    });
    assert.equal(badThreshold.verified, false);
    assert.ok(badThreshold.violationCodes.includes('SAFE_THRESHOLD_MISMATCH'));

    const missingSafe = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: '',
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeSafeReader(),
      secondaryReader: makeSafeReader()
    });
    assert.equal(missingSafe.verified, false);
    assert.ok(missingSafe.violationCodes.includes('MISSING_SAFE_ADDRESS'));

    const disagree = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeSafeReader(),
      secondaryReader: makeSafeReader({ getSafeThreshold: async () => 2 })
    });
    assert.equal(disagree.verified, false);
    assert.ok(disagree.violationCodes.includes('RPC_QUORUM_DISAGREEMENT'));
  });

  it('5. Reconciliation workflow invokes verifySafeGovernanceOnChain and fails closed before persisting on Safe failure', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elix_164bj_'));
    try {
      const artifactPath = path.join(tmpDir, 'run-latest.json');
      const manifestPath = path.join(tmpDir, '11155111.manifest.json');
      const companionPath = path.join(tmpDir, '11155111.circuit-breaker.json');
      fs.writeFileSync(
        artifactPath,
        JSON.stringify({
          chain: 11155111,
          transactions: [],
          receipts: []
        })
      );
      // Fails closed inside parseFoundryBroadcastArtifact or Safe governance check before any persistence
      const res = await executeDeploymentEvidenceCaptureWorkflow({
        broadcastArtifactPath: artifactPath,
        manifestPath,
        companionPath,
        expectedChainId: 11155111,
        rpcReader: {
          getChainId: async () => 11155111,
          getCode: async () => SAFE_CODE,
          getTransactionReceipt: async () => null,
          getGovernanceOwner: async () => SAFE_ADDR,
          getContractGovernanceRole: async () => SAFE_ADDR,
          getEmergencyGuardian: async () => GUARDIAN_ADDR
        },
        governanceMultisig: SAFE_ADDR,
        emergencyGuardian: GUARDIAN_ADDR,
        requireSafeGovernanceVerification: true,
        expectedSafeOwners: FOUR_OWNERS,
        expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
        safePrimaryReader: makeSafeReader(),
        safeSecondaryReader: makeSafeReader({ getSafeThreshold: async () => 2 })
      });
      assert.equal(res.ok, false);
      assert.equal(fs.existsSync(manifestPath), false);
      assert.equal(fs.existsSync(companionPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('6, 7, 8, 9. Production validateEmergencyGuardianAttestation enforces missing, overlap, custody, responder, checksum, and zero rules', () => {
    const notSupplied = validateEmergencyGuardianAttestation({
      address: null,
      custodyType: null,
      namedResponder: null,
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS,
      deployerAddress: DEPLOYER_ADDR
    });
    assert.equal(notSupplied.status, 'NOT_SUPPLIED');
    assert.equal(notSupplied.valid, false);
    assert.ok(notSupplied.violationCodes.includes('MISSING_EMERGENCY_GUARDIAN'));
    assert.ok(notSupplied.violationCodes.includes('MISSING_CUSTODY_TYPE'));
    assert.ok(notSupplied.violationCodes.includes('MISSING_NAMED_RESPONDER'));

    const owner4Overlap = validateEmergencyGuardianAttestation({
      address: OWNER_4,
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'Responder A',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS,
      deployerAddress: DEPLOYER_ADDR,
      toChecksumAddress: getAddress
    });
    assert.equal(owner4Overlap.status, 'INVALID');
    assert.ok(owner4Overlap.violationCodes.includes('GUARDIAN_SAFE_OWNER_OVERLAP'));

    const deployerOverlap = validateEmergencyGuardianAttestation({
      address: DEPLOYER_ADDR,
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'Responder A',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS,
      deployerAddress: DEPLOYER_ADDR,
      toChecksumAddress: getAddress
    });
    assert.equal(deployerOverlap.valid, false);
    assert.ok(deployerOverlap.violationCodes.includes('GUARDIAN_DEPLOYER_OVERLAP'));

    const zero = validateEmergencyGuardianAttestation({
      address: ZeroAddress,
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'Responder A',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS
    });
    assert.equal(zero.valid, false);
    assert.ok(zero.violationCodes.includes('ZERO_GUARDIAN_ADDRESS'));

    const badChecksum = validateEmergencyGuardianAttestation({
      address: '0x9f3b1c2d4e5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c',
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'Responder A',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS,
      toChecksumAddress: getAddress
    });
    assert.equal(badChecksum.valid, false);
    assert.ok(badChecksum.violationCodes.includes('INVALID_EIP55_CHECKSUM'));

    const valid = validateEmergencyGuardianAttestation({
      address: getAddress(GUARDIAN_ADDR),
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'Responder A',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS,
      deployerAddress: DEPLOYER_ADDR,
      toChecksumAddress: getAddress
    });
    assert.equal(valid.status, 'VALID');
    assert.equal(valid.valid, true);
    assert.deepEqual(valid.violationCodes, []);
  });

  it('10. Deployment env example templates document all required Sepolia variables with no secrets', () => {
    const requiredKeys = [
      'GOVERNANCE_MULTISIG=',
      'OWNER_1_ADDRESS=',
      'OWNER_2_ADDRESS=',
      'OWNER_3_ADDRESS=',
      'OWNER_4_ADDRESS=',
      'EXPECTED_SAFE_OWNER_COUNT=4',
      'EXPECTED_SAFE_THRESHOLD=3',
      'EMERGENCY_GUARDIAN_ADDRESS=',
      'DEPLOYER_ADDRESS=',
      'ELIS_RPC_SEPOLIA_PRIMARY=',
      'ELIS_RPC_SEPOLIA_SECONDARY=',
      'ELIS_RPC_SEPOLIA_BROADCAST=',
      'ELIS_RPC_SEPOLIA_BROADCAST_OPERATOR=',
      'BOOTSTRAP_GOVERNANCE_HANDOFF='
    ];
    for (const file of ['contracts/evm/.env.example', '.env.example']) {
      const content = fs.readFileSync(file, 'utf8');
      for (const key of requiredKeys) {
        assert.ok(content.includes(key), `Missing "${key}" in ${file}`);
      }
      assert.ok(!/https?:\/\/[a-z0-9.-]+/i.test(content), `Unexpected real URL in ${file}`);
    }
    assert.equal(EXPECTED_SAFE_OWNER_COUNT, 4);
    assert.equal(EXPECTED_SAFE_THRESHOLD, 3);
  });

  it('11 & 12. Preserves ACCEPT_164AH_SCOPE dependency flags, NOT_DEPLOYED status, and verify_governance.sh Safe checks', () => {
    const manifest = JSON.parse(
      fs.readFileSync('deployments/testnets/11155111.manifest.json', 'utf8')
    ) as TestnetDeploymentManifest;
    assert.equal(manifest.verificationStatus, 'NOT_DEPLOYED');
    assert.equal(manifest.requiredDependencies.weth.requiredForExecution, true);
    assert.equal(manifest.requiredDependencies.weth.bytecodeVerified, false);
    assert.equal(manifest.requiredDependencies.usdc.requiredForExecution, true);
    assert.equal(manifest.requiredDependencies.usdc.bytecodeVerified, false);
    assert.equal(manifest.requiredDependencies.acrossV3SpokePool.requiredForExecution, true);
    assert.equal(manifest.requiredDependencies.acrossV3SpokePool.bytecodeVerified, false);
    assert.equal(manifest.requiredDependencies.permit2.requiredForExecution, false);
    assert.equal(manifest.requiredDependencies.permit2.address, null);
    assert.equal(manifest.requiredDependencies.permit2.bytecodeVerified, false);

    const sh = fs.readFileSync('deployments/multisig/verify_governance.sh', 'utf8');
    assert.ok(sh.includes('getOwners()(address[])'));
    assert.ok(sh.includes('getThreshold()(uint256)'));
    assert.ok(sh.includes('GUARDIAN_SAFE_OWNER_OVERLAP'));
    assert.ok(sh.includes('RPC_QUORUM_DISAGREEMENT'));
  });
});
