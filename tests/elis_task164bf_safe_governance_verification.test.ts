import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  EXPECTED_SAFE_OWNER_COUNT,
  EXPECTED_SAFE_THRESHOLD,
  validateTestnetDeploymentManifest,
  verifySafeGovernanceOnChain,
  type SafeGovernanceRpcReader,
  type TestnetDeploymentManifest
} from '../packages/contracts/src/deploymentManifest';
import { buildDualProviderQuorumManifestReader } from '../scripts/reconcile-sepolia-deployment';

// Synthetic non-Anvil deterministic test fixtures (NOT real deployed Safe or wallet secrets)
const OWNER_1 = '0xA000000000000000000000000000000000000001';
const OWNER_2 = '0xA000000000000000000000000000000000000002';
const OWNER_3 = '0xA000000000000000000000000000000000000003';
const OWNER_4 = '0x20d54068d7ee45aF16f35763EF95eeb6e6De04b3';
const UNEXPECTED_OWNER = '0xA000000000000000000000000000000000000005';
const SAFE_ADDR = '0xB000000000000000000000000000000000000010';
const GUARDIAN_ADDR = '0xC000000000000000000000000000000000000020';
const SAFE_BYTECODE = '0x6080604052600080fd';
const EXPECTED_FOUR_OWNERS = [OWNER_1, OWNER_2, OWNER_3, OWNER_4] as const;

function makeReader(overrides: Partial<SafeGovernanceRpcReader> = {}): SafeGovernanceRpcReader {
  return {
    getChainId: async () => 11155111,
    getCode: async () => SAFE_BYTECODE,
    getSafeOwners: async () => [...EXPECTED_FOUR_OWNERS],
    getSafeThreshold: async () => 3,
    ...overrides
  };
}

describe('TASK 164BF — Safe Governance Verification Readiness (Proposed 4-Owner / 3-of-4)', () => {
  it('1 & 2. Verifies four unique expected owners with 3-of-4 threshold under dual-RPC agreement', async () => {
    assert.equal(EXPECTED_SAFE_OWNER_COUNT, 4);
    assert.equal(EXPECTED_SAFE_THRESHOLD, 3);

    const res = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader(),
      // Shuffled order on secondary proves exact set equality regardless of ordering
      secondaryReader: makeReader({
        getSafeOwners: async () => [OWNER_4, OWNER_2, OWNER_1, OWNER_3]
      })
    });

    assert.equal(res.verified, true);
    assert.equal(res.chainIdVerified, true);
    assert.equal(res.safeDeployed, true);
    assert.equal(res.rpcQuorumAgreed, true);
    assert.equal(res.ownerSetMatched, true);
    assert.equal(res.thresholdMatched, true);
    assert.equal(res.guardianDistinct, true);
    assert.equal(res.observedSafeOwners?.length, 4);
    assert.equal(res.observedSafeThreshold, 3);
    assert.deepEqual(res.failures, []);
  });

  it('3. Rejects incorrect expected threshold values (0, >ownerCount, and insecure 1-of-4)', async () => {
    for (const badThreshold of [0, -1, 1, 5, 2.5]) {
      const res = await verifySafeGovernanceOnChain({
        expectedChainId: 11155111,
        safeAddress: SAFE_ADDR,
        emergencyGuardian: GUARDIAN_ADDR,
        expectedSafeOwners: EXPECTED_FOUR_OWNERS,
        expectedSafeThreshold: badThreshold,
        primaryReader: makeReader(),
        secondaryReader: makeReader()
      });
      assert.equal(res.verified, false, `Expected failure for threshold=${badThreshold}`);
      assert.ok(
        res.violationCodes.includes('INVALID_SAFE_THRESHOLD') ||
          res.violationCodes.includes('INSECURE_SAFE_THRESHOLD'),
        `Unexpected codes for threshold=${badThreshold}: ${res.violationCodes.join(',')}`
      );
    }
  });

  it('4. Rejects duplicate expected and observed Safe owners (case-insensitive)', async () => {
    const dupExpected = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: [OWNER_1, OWNER_2, OWNER_3, OWNER_1.toLowerCase()],
      expectedSafeThreshold: 3,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(dupExpected.verified, false);
    assert.ok(dupExpected.violationCodes.includes('DUPLICATE_EXPECTED_SAFE_OWNER'));

    const dupObserved = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader({
        getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, OWNER_3.toLowerCase()]
      }),
      secondaryReader: makeReader({
        getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, OWNER_3.toLowerCase()]
      })
    });
    assert.equal(dupObserved.verified, false);
    assert.ok(dupObserved.violationCodes.includes('DUPLICATE_OBSERVED_SAFE_OWNER'));
  });

  it('5. Rejects missing owner in deployed Safe owner set', async () => {
    const res = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader({ getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3] }),
      secondaryReader: makeReader({ getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3] })
    });
    assert.equal(res.verified, false);
    assert.equal(res.ownerSetMatched, false);
    assert.ok(res.violationCodes.includes('MISSING_DEPLOYED_SAFE_OWNER'));
  });

  it('6. Rejects unexpected owner in deployed Safe owner set', async () => {
    const res = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader({
        getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, OWNER_4, UNEXPECTED_OWNER]
      }),
      secondaryReader: makeReader({
        getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, OWNER_4, UNEXPECTED_OWNER]
      })
    });
    assert.equal(res.verified, false);
    assert.equal(res.ownerSetMatched, false);
    assert.ok(res.violationCodes.includes('UNEXPECTED_DEPLOYED_SAFE_OWNER'));
  });

  it('7. Fails closed on RPC disagreement (chainId, bytecode, owner set, threshold)', async () => {
    const cases: Array<{ label: string; secondary: Partial<SafeGovernanceRpcReader> }> = [
      { label: 'chainId', secondary: { getChainId: async () => 1 } },
      { label: 'bytecode', secondary: { getCode: async () => '0x6000' } },
      { label: 'owners', secondary: { getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, UNEXPECTED_OWNER] } },
      { label: 'threshold', secondary: { getSafeThreshold: async () => 2 } }
    ];
    for (const c of cases) {
      const res = await verifySafeGovernanceOnChain({
        expectedChainId: 11155111,
        safeAddress: SAFE_ADDR,
        emergencyGuardian: GUARDIAN_ADDR,
        expectedSafeOwners: EXPECTED_FOUR_OWNERS,
        expectedSafeThreshold: 3,
        primaryReader: makeReader(),
        secondaryReader: makeReader(c.secondary)
      });
      assert.equal(res.verified, false, `Expected RPC disagreement failure for ${c.label}`);
      assert.equal(res.rpcQuorumAgreed, false);
      assert.ok(res.violationCodes.includes('RPC_QUORUM_DISAGREEMENT'));
    }
  });

  it('8. Rejects missing Safe deployment (empty bytecode 0x or missing safeAddress)', async () => {
    const noCode = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader({ getCode: async () => '0x' }),
      secondaryReader: makeReader({ getCode: async () => '0x' })
    });
    assert.equal(noCode.verified, false);
    assert.equal(noCode.safeDeployed, false);
    assert.ok(noCode.violationCodes.includes('SAFE_NOT_DEPLOYED'));

    const missingAddr = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: null,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(missingAddr.verified, false);
    assert.ok(missingAddr.violationCodes.includes('MISSING_SAFE_ADDRESS'));
  });

  it('9. Rejects missing Emergency Guardian and rejects OWNER_4 / Safe reuse as Guardian', async () => {
    const missing = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: null,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(missing.verified, false);
    assert.equal(missing.guardianDistinct, false);
    assert.ok(missing.violationCodes.includes('MISSING_EMERGENCY_GUARDIAN'));

    const owner4AsGuardian = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: OWNER_4,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(owner4AsGuardian.verified, false);
    assert.equal(owner4AsGuardian.guardianDistinct, false);
    assert.ok(owner4AsGuardian.violationCodes.includes('GUARDIAN_SAFE_OWNER_OVERLAP'));

    const safeAsGuardian = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: SAFE_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader(),
      secondaryReader: makeReader()
    });
    assert.equal(safeAsGuardian.verified, false);
    assert.ok(safeAsGuardian.violationCodes.includes('DUPLICATE_GOVERNANCE_AND_GUARDIAN'));
  });

  it('10. Rejects incorrect deployed Safe owner set (swapped owner)', async () => {
    const res = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader({ getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, UNEXPECTED_OWNER] }),
      secondaryReader: makeReader({ getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, UNEXPECTED_OWNER] })
    });
    assert.equal(res.verified, false);
    assert.equal(res.ownerSetMatched, false);
    assert.ok(res.violationCodes.includes('MISSING_DEPLOYED_SAFE_OWNER'));
    assert.ok(res.violationCodes.includes('UNEXPECTED_DEPLOYED_SAFE_OWNER'));
  });

  it('11. Rejects incorrect deployed Safe threshold (2-of-4 when 3-of-4 expected)', async () => {
    const res = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader({ getSafeThreshold: async () => 2 }),
      secondaryReader: makeReader({ getSafeThreshold: async () => 2 })
    });
    assert.equal(res.verified, false);
    assert.equal(res.thresholdMatched, false);
    assert.ok(res.violationCodes.includes('SAFE_THRESHOLD_MISMATCH'));
  });

  it('12. Fails closed on incomplete evidence, missing secondary RPC, thrown errors, and manifest validation', async () => {
    const missingSecondary = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader(),
      secondaryReader: null
    });
    assert.equal(missingSecondary.verified, false);
    assert.ok(missingSecondary.violationCodes.includes('MISSING_SECONDARY_RPC_READER'));

    const throwingReader = await verifySafeGovernanceOnChain({
      expectedChainId: 11155111,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN_ADDR,
      expectedSafeOwners: EXPECTED_FOUR_OWNERS,
      expectedSafeThreshold: 3,
      primaryReader: makeReader({ getSafeOwners: async () => { throw new Error('RPC_TIMEOUT'); } }),
      secondaryReader: makeReader()
    });
    assert.equal(throwingReader.verified, false);
    assert.ok(throwingReader.violationCodes.includes('RPC_READ_ERROR'));

    // Checked-in Sepolia manifest remains backward-compatible and NOT_DEPLOYED
    const checkedIn = JSON.parse(
      fs.readFileSync('deployments/testnets/11155111.manifest.json', 'utf8')
    ) as TestnetDeploymentManifest;
    const baseCheck = validateTestnetDeploymentManifest(checkedIn);
    assert.equal(baseCheck.valid, true, `Checked-in manifest invalid: ${JSON.stringify(baseCheck.violations)}`);

    // Populating observed safeOwners / safeThreshold on NOT_DEPLOYED manifest must fail closed
    const badNotDeployed: TestnetDeploymentManifest = {
      ...checkedIn,
      ownershipGovernance: {
        ...checkedIn.ownershipGovernance,
        expectedSafeOwners: [...EXPECTED_FOUR_OWNERS],
        expectedSafeThreshold: 3,
        safeOwners: [...EXPECTED_FOUR_OWNERS],
        safeThreshold: 3
      }
    };
    const badRes = validateTestnetDeploymentManifest(badNotDeployed);
    assert.equal(badRes.valid, false);
    assert.ok(badRes.violations.some((v) => v.field === 'ownershipGovernance.safeOwners'));
    assert.ok(badRes.violations.some((v) => v.field === 'ownershipGovernance.safeThreshold'));

    // Dual-provider quorum reader propagates Safe owners/threshold and fails on disagreement
    const mkManifestReader = (owners: string[], threshold: number) => ({
      getChainId: async () => 11155111,
      getCode: async () => SAFE_BYTECODE,
      getTransactionReceipt: async () => null,
      getGovernanceOwner: async () => SAFE_ADDR,
      getContractGovernanceRole: async () => SAFE_ADDR,
      getEmergencyGuardian: async () => GUARDIAN_ADDR,
      getSafeOwners: async () => owners,
      getSafeThreshold: async () => threshold
    });
    const dualOk = buildDualProviderQuorumManifestReader({
      primaryReader: mkManifestReader([OWNER_1, OWNER_2, OWNER_3, OWNER_4], 3),
      secondaryReader: mkManifestReader([OWNER_4, OWNER_3, OWNER_2, OWNER_1], 3)
    }) as unknown as SafeGovernanceRpcReader;
    assert.deepEqual((await dualOk.getSafeOwners(SAFE_ADDR))?.length, 4);
    assert.equal(await dualOk.getSafeThreshold(SAFE_ADDR), 3);

    const dualBad = buildDualProviderQuorumManifestReader({
      primaryReader: mkManifestReader([OWNER_1, OWNER_2, OWNER_3, OWNER_4], 3),
      secondaryReader: mkManifestReader([OWNER_1, OWNER_2, OWNER_3, OWNER_4], 2)
    }) as unknown as SafeGovernanceRpcReader;
    await assert.rejects(() => dualBad.getSafeThreshold(SAFE_ADDR), /RPC_QUORUM_DISAGREEMENT/);
  });
});
