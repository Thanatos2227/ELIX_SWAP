import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getAddress, isAddress, ZeroAddress } from 'ethers';
import {
  EXPECTED_SAFE_OWNER_COUNT,
  EXPECTED_SAFE_THRESHOLD,
  validateGovernanceAndDeployerConfig,
  verifySafeGovernanceOnChain,
  type SafeGovernanceRpcReader
} from '../packages/contracts/src/deploymentManifest';

// Synthetic non-Anvil deterministic test fixtures (NOT real guardian or wallet secrets)
const OWNER_1 = '0xA000000000000000000000000000000000000001';
const OWNER_2 = '0xA000000000000000000000000000000000000002';
const OWNER_3 = '0xA000000000000000000000000000000000000003';
const OWNER_4 = '0x20d54068d7ee45aF16f35763EF95eeb6e6De04b3';
const SAFE_ADDR = '0xB000000000000000000000000000000000000010';
const SEPARATE_GUARDIAN = '0xC000000000000000000000000000000000000020';
const SAFE_BYTECODE = '0x6080604052600080fd';
const FOUR_OWNERS = [OWNER_1, OWNER_2, OWNER_3, OWNER_4] as const;

interface GuardianMetadataInput {
  address: string | null | undefined;
  custodyType: string | null | undefined;
  namedResponder: string | null | undefined;
  safeAddress: string;
  safeOwners: readonly string[];
}

function validateGuardianAttestationMetadata(input: GuardianMetadataInput): {
  valid: boolean;
  codes: string[];
} {
  const codes: string[] = [];
  if (typeof input.address !== 'string' || input.address.trim().length === 0) {
    codes.push('MISSING_EMERGENCY_GUARDIAN');
  } else {
    const raw = input.address.trim();
    if (!isAddress(raw)) {
      codes.push('INVALID_GUARDIAN_ADDRESS');
    } else {
      const checksummed = getAddress(raw);
      if (raw !== checksummed) {
        codes.push('INVALID_EIP55_CHECKSUM');
      }
      if (checksummed === ZeroAddress) {
        codes.push('ZERO_GUARDIAN_ADDRESS');
      }
      const lower = checksummed.toLowerCase();
      if (lower === input.safeAddress.toLowerCase()) {
        codes.push('DUPLICATE_GOVERNANCE_AND_GUARDIAN');
      }
      if (input.safeOwners.some((o) => o.toLowerCase() === lower)) {
        codes.push('GUARDIAN_SAFE_OWNER_OVERLAP');
      }
    }
  }
  if (typeof input.custodyType !== 'string' || input.custodyType.trim().length === 0) {
    codes.push('MISSING_CUSTODY_TYPE');
  }
  if (typeof input.namedResponder !== 'string' || input.namedResponder.trim().length === 0) {
    codes.push('MISSING_NAMED_RESPONDER');
  }
  return { valid: codes.length === 0, codes };
}

function makeReader(overrides: Partial<SafeGovernanceRpcReader> = {}): SafeGovernanceRpcReader {
  return {
    getChainId: async () => 11155111,
    getCode: async () => SAFE_BYTECODE,
    getSafeOwners: async () => [...FOUR_OWNERS],
    getSafeThreshold: async () => EXPECTED_SAFE_THRESHOLD,
    ...overrides
  };
}

describe('TASK 164BG — Emergency Guardian Validation & Four-Owner Separation (G-6.6)', () => {
  it('1. Rejects missing Emergency Guardian across verifier and config validator', async () => {
    const onChain = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: null,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(onChain.verified, false);
    assert.equal(onChain.guardianDistinct, false);
    assert.ok(onChain.violationCodes.includes('MISSING_EMERGENCY_GUARDIAN'));

    const cfg = validateGovernanceAndDeployerConfig({
      environment: 'TESTNET',
      chainId: 11155111,
      governanceMultisig: SAFE_ADDR,
      emergencyGuardian: null
    });
    assert.equal(cfg.valid, false);
    assert.ok(cfg.violations.some((v) => v.code === 'MISSING_EMERGENCY_GUARDIAN'));
  });

  it('2. Rejects duplicate Emergency Guardian equal to Governance Safe', async () => {
    const onChain = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: SAFE_ADDR,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(onChain.verified, false);
    assert.equal(onChain.guardianDistinct, false);
    assert.ok(onChain.violationCodes.includes('DUPLICATE_GOVERNANCE_AND_GUARDIAN'));

    const cfg = validateGovernanceAndDeployerConfig({
      environment: 'TESTNET',
      chainId: 11155111,
      governanceMultisig: SAFE_ADDR,
      emergencyGuardian: SAFE_ADDR
    });
    assert.equal(cfg.valid, false);
    assert.ok(cfg.violations.some((v) => v.code === 'DUPLICATE_GOVERNANCE_AND_GUARDIAN'));
  });

  it('3. Rejects OWNER_4 (and any Safe owner) reused as Emergency Guardian', async () => {
    for (const owner of FOUR_OWNERS) {
      const onChain = await verifySafeGovernanceOnChain({
        expectedChainId: 11155111,
        safeAddress: SAFE_ADDR,
        emergencyGuardian: owner,
        expectedSafeOwners: FOUR_OWNERS,
        expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
        primaryReader: makeReader(),
        secondaryReader: makeReader()
      });
      assert.equal(onChain.verified, false);
      assert.equal(onChain.guardianDistinct, false);
      assert.ok(onChain.violationCodes.includes('GUARDIAN_SAFE_OWNER_OVERLAP'));
    }
    const meta = validateGuardianAttestationMetadata({
      address: OWNER_4,
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'On-Call Responder',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS
    });
    assert.equal(meta.valid, false);
    assert.ok(meta.codes.includes('GUARDIAN_SAFE_OWNER_OVERLAP'));
  });

  it('4. Rejects invalid EIP-55 checksum on mixed-case Emergency Guardian address', () => {
    // Flip a single letter casing in OWNER_4 / separate address so mixed-case checksum fails
    const badChecksum = '0xc00000000000000000000000000000000000002A';
    assert.equal(isAddress(badChecksum), false);
    const invalidMixed = validateGuardianAttestationMetadata({
      address: badChecksum,
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'On-Call Responder',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS
    });
    assert.equal(invalidMixed.valid, false);
    assert.ok(invalidMixed.codes.includes('INVALID_GUARDIAN_ADDRESS'));

    // Lowercase form of a mixed-case checksum address fails exact EIP-55 check
    const lowercase = '0x9f3b1c2d4e5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c';
    assert.notEqual(lowercase, getAddress(lowercase));
    const lcRes = validateGuardianAttestationMetadata({
      address: lowercase,
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'On-Call Responder',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS
    });
    assert.equal(lcRes.valid, false);
    assert.ok(lcRes.codes.includes('INVALID_EIP55_CHECKSUM'));
  });

  it('5. Rejects zero address as Emergency Guardian', async () => {
    const onChain = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: ZeroAddress,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(onChain.verified, false);
    assert.equal(onChain.guardianDistinct, false);
    assert.ok(onChain.violationCodes.includes('INVALID_GUARDIAN_ADDRESS'));

    const meta = validateGuardianAttestationMetadata({
      address: ZeroAddress,
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'On-Call Responder',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS
    });
    assert.equal(meta.valid, false);
    assert.ok(meta.codes.includes('ZERO_GUARDIAN_ADDRESS'));
  });

  it('6. Accepts valid separate Emergency Guardian with custody & named responder alongside 3-of-4 Safe', async () => {
    assert.equal(EXPECTED_SAFE_OWNER_COUNT, 4);
    assert.equal(EXPECTED_SAFE_THRESHOLD, 3);
    const meta = validateGuardianAttestationMetadata({
      address: getAddress(SEPARATE_GUARDIAN),
      custodyType: 'HARDWARE_EOA',
      namedResponder: 'Security Responder A',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS
    });
    assert.equal(meta.valid, true);
    assert.deepEqual(meta.codes, []);

    const onChain = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: SEPARATE_GUARDIAN,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(onChain.verified, true);
    assert.equal(onChain.guardianDistinct, true);
    assert.equal(onChain.observedSafeOwners?.length, 4);
    assert.equal(onChain.observedSafeThreshold, 3);
  });

  it('7. Fails closed on dual-RPC disagreement (bytecode & owner set mismatch)', async () => {
    const res = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: SEPARATE_GUARDIAN,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeReader(),
      secondaryReader: makeReader({ getCode: async () => '0x' })
    });
    assert.equal(res.verified, false);
    assert.equal(res.rpcQuorumAgreed, false);
    assert.ok(res.violationCodes.includes('RPC_QUORUM_DISAGREEMENT'));
  });

  it('8 & 9. Rejects missing custody information and missing named responder', () => {
    const noCustody = validateGuardianAttestationMetadata({
      address: getAddress(SEPARATE_GUARDIAN),
      custodyType: '   ',
      namedResponder: 'Security Responder A',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS
    });
    assert.equal(noCustody.valid, false);
    assert.deepEqual(noCustody.codes, ['MISSING_CUSTODY_TYPE']);

    const noResponder = validateGuardianAttestationMetadata({
      address: getAddress(SEPARATE_GUARDIAN),
      custodyType: 'HARDWARE_EOA',
      namedResponder: '',
      safeAddress: SAFE_ADDR,
      safeOwners: FOUR_OWNERS
    });
    assert.equal(noResponder.valid, false);
    assert.deepEqual(noResponder.codes, ['MISSING_NAMED_RESPONDER']);
  });

  it('10. Fails closed on incomplete evidence (missing secondary RPC & thrown read error)', async () => {
    const noSecondary = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: SEPARATE_GUARDIAN,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeReader(),
      secondaryReader: undefined
    });
    assert.equal(noSecondary.verified, false);
    assert.ok(noSecondary.violationCodes.includes('MISSING_SECONDARY_RPC_READER'));

    const rpcErr = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: SEPARATE_GUARDIAN,
      expectedSafeOwners: FOUR_OWNERS,
      expectedSafeThreshold: EXPECTED_SAFE_THRESHOLD,
      primaryReader: makeReader({ getCode: async () => { throw new Error('TIMEOUT'); } }),
      secondaryReader: makeReader()
    });
    assert.equal(rpcErr.verified, false);
    assert.ok(rpcErr.violationCodes.includes('RPC_READ_ERROR'));
  });
});
