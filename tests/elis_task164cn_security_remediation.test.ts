import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  BroadcastAuthorizationGate,
  BroadcastAuthorizationError,
  type BroadcastAuthorization,
  type BroadcastExecutionContext,
} from '../packages/execution/src/security/broadcastAuthorizationGate';
import { SQLiteSingleUseReplayStore } from '../packages/execution/src/security/durableReplayStore';
import { KmsSignerProvider } from '../packages/execution/src/signer/kmsSignerProvider';
import { ControlledKmsEthersSigner } from '../packages/execution/src/signer/kmsExecutionIntegration';
import {
  Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
  Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
} from '../packages/execution/src/signer/q5PolicyConstants';
import {
  verifySafeGovernanceOnChain,
  validateEmergencyGuardianAttestation,
  type SafeGovernanceRpcReader,
} from '../packages/contracts/src/deploymentManifest';
import { CURATED_TESTNET_NETWORK_INVENTORY } from '../packages/chains/src/rpc/testnetQuorumPolicy';

const REPO_ROOT = path.resolve(__dirname, '..');
const SEPOLIA_CHAIN_ID = 11155111;
const TEST_WALLET = ethers.Wallet.createRandom();
const TEST_SIGNER = TEST_WALLET.address;
const TEST_RECIPIENT = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const TEST_USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const TEST_SPOKE = '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662';
const SAFE_ADDR = '0xB931327514a3863C9d8f10F6Ec85a277e6ea3E5c';
const OWNER_1 = '0x739B5579C5d617534803d5129F9563B30E42e3a8';
const OWNER_2 = '0x3A569cBd26079956e20fE0442aB00ecB8E3C2298';
const OWNER_3 = '0xd2206dB611d5677c8552A9DCBaDf3077aDB4Af88';
const OWNER_4 = '0xca4AFbFfC9B55a064c1fc848F6Cb23b089AF4f92';
const GUARDIAN = '0xd6b4BEc147e97f31B2C06621211d56EFC12723B7';
const DEPLOYER = '0xF70a2101c6435ce23229e7F19510e00c1Fde987A';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

function withTempStore<T>(fn: (store: SQLiteSingleUseReplayStore) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164cn-'));
  const store = new SQLiteSingleUseReplayStore(path.join(dir, 'replay.sqlite'));
  try {
    return fn(store);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempStoreAsync<T>(fn: (store: SQLiteSingleUseReplayStore) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164cn-'));
  const store = new SQLiteSingleUseReplayStore(path.join(dir, 'replay.sqlite'));
  try {
    return await fn(store);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function baseIssueParams(now = Date.now()) {
  return {
    sourceChainId: SEPOLIA_CHAIN_ID,
    destinationChainId: 421614,
    signerAddress: TEST_SIGNER,
    recipientAddress: TEST_RECIPIENT,
    sourceToken: TEST_USDC,
    destinationToken: TEST_USDC,
    sourceSpokePool: TEST_SPOKE,
    destinationSpokePool: TEST_SPOKE,
    inputAmountRaw: '1000000',
    quotedOutputAmountRaw: '995000',
    minimumOutputAmountRaw: '990000',
    quoteTimestamp: Math.floor(now / 1000),
    quoteExpiry: now + 60_000,
    routeId: 'route-164cn',
    calldata: '0x1234abcd',
    simulationStatus: 'SUCCESS' as const,
    simulationClassification: 'SIMULATION_PASS' as const,
    gasReadiness: 'READY' as const,
    balanceReadiness: 'SUFFICIENT' as const,
    allowanceReadiness: 'SUFFICIENT' as const,
    authorizedBy: 'operator-164cn',
    simulationTimestamp: now,
    nonce: 3,
    gasLimit: 250_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
  };
}

function baseContext(auth: BroadcastAuthorization, overrides?: Partial<BroadcastExecutionContext>): BroadcastExecutionContext {
  return {
    sourceChainId: SEPOLIA_CHAIN_ID,
    destinationChainId: 421614,
    signerAddress: TEST_SIGNER,
    recipientAddress: TEST_RECIPIENT,
    sourceToken: TEST_USDC,
    destinationToken: TEST_USDC,
    sourceSpokePool: TEST_SPOKE,
    inputAmountRaw: '1000000',
    calldata: '0x1234abcd',
    currentChainTimestamp: Math.floor(auth.authorizedAt / 1000),
    currentTimeMs: auth.authorizedAt,
    nonce: 3,
    gasLimit: 250_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    ...overrides,
  };
}

describe('TASK 164CN — Security Remediation & Regression Suite', () => {
  it('TS-H-01: enforces symmetric fail-closed parity when optional tx parameters are omitted on either side', () => {
    withTempStore((store) => {
      const auth = BroadcastAuthorizationGate.issueAuthorization(baseIssueParams());

      // Positive baseline
      assert.equal(BroadcastAuthorizationGate.verifyAuthorization(auth, baseContext(auth), store).authorized, true);

      // auth defined, context undefined
      assert.throws(
        () => BroadcastAuthorizationGate.verifyAuthorization(auth, baseContext(auth, { nonce: undefined }), store),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'NONCE_MISMATCH'
      );
      assert.throws(
        () => BroadcastAuthorizationGate.verifyAuthorization(auth, baseContext(auth, { gasLimit: undefined }), store),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'GAS_LIMIT_MISMATCH'
      );
      assert.throws(
        () => BroadcastAuthorizationGate.verifyAuthorization(auth, baseContext(auth, { maxFeePerGas: undefined }), store),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'MAX_FEE_MISMATCH'
      );
      assert.throws(
        () =>
          BroadcastAuthorizationGate.verifyAuthorization(
            auth,
            baseContext(auth, { maxPriorityFeePerGas: undefined }),
            store
          ),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'MAX_PRIORITY_FEE_MISMATCH'
      );

      // auth undefined, context defined
      const stripped = BroadcastAuthorizationGate.issueAuthorization({
        ...baseIssueParams(),
        nonce: undefined,
        gasLimit: undefined,
        maxFeePerGas: undefined,
        maxPriorityFeePerGas: undefined,
      });
      assert.throws(
        () =>
          BroadcastAuthorizationGate.verifyAuthorization(
            stripped,
            baseContext(stripped, { nonce: 9, gasLimit: undefined, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined }),
            store
          ),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'NONCE_MISMATCH'
      );
      assert.throws(
        () =>
          BroadcastAuthorizationGate.verifyAuthorization(
            stripped,
            baseContext(stripped, { nonce: undefined, gasLimit: 100_000n, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined }),
            store
          ),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'GAS_LIMIT_MISMATCH'
      );
    });
  });

  it('TS-H-02: rejects non-SUCCESS simulation and failed/unchecked readiness in both issueAuthorization and verifyAuthorization', () => {
    withTempStore((store) => {
      const cases = [
        { patch: { simulationStatus: 'REVERTED' as const }, code: 'SIMULATION_NOT_SUCCESS' },
        { patch: { simulationStatus: 'UNAVAILABLE' as const }, code: 'SIMULATION_NOT_SUCCESS' },
        { patch: { simulationClassification: 'UNEXPECTED_REVERT' as const }, code: 'SIMULATION_CLASSIFICATION_NOT_PASS' },
        { patch: { gasReadiness: 'INSUFFICIENT_FUNDS' as const }, code: 'GAS_READINESS_FAILED' },
        { patch: { gasReadiness: 'NOT_CHECKED' as const }, code: 'GAS_READINESS_FAILED' },
        { patch: { balanceReadiness: 'INSUFFICIENT' as const }, code: 'BALANCE_READINESS_FAILED' },
        { patch: { allowanceReadiness: 'NOT_CHECKED' as const }, code: 'ALLOWANCE_READINESS_FAILED' },
      ];

      const valid = BroadcastAuthorizationGate.issueAuthorization(baseIssueParams());
      for (const c of cases) {
        assert.throws(
          () => BroadcastAuthorizationGate.issueAuthorization({ ...baseIssueParams(), ...c.patch }),
          (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === c.code
        );
        assert.throws(
          () => BroadcastAuthorizationGate.verifyAuthorization({ ...valid, ...c.patch }, baseContext(valid), store),
          (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === c.code
        );
      }
    });
  });

  it('TS-H-03: generates 128-bit CSPRNG entropy and enforces optional HMAC-SHA256 integrityMac', () => {
    withTempStore((store) => {
      const secret = 'test-hmac-secret-at-least-32-bytes-long!';
      const a1 = BroadcastAuthorizationGate.issueAuthorization({ ...baseIssueParams(), integritySecret: secret });
      const a2 = BroadcastAuthorizationGate.issueAuthorization({ ...baseIssueParams(), integritySecret: secret });

      const entropy1 = a1.authorizationId.split('-').pop()!;
      const entropy2 = a2.authorizationId.split('-').pop()!;
      assert.match(entropy1, /^[0-9a-f]{32}$/);
      assert.notEqual(entropy1, entropy2);
      assert.match(a1.integrityMac!, /^[0-9a-f]{64}$/);

      // Valid HMAC passes
      assert.equal(BroadcastAuthorizationGate.verifyAuthorization(a1, baseContext(a1), store, secret).authorized, true);

      // Tampered payload rejected
      assert.throws(
        () =>
          BroadcastAuthorizationGate.verifyAuthorization(
            { ...a1, inputAmountRaw: '999999999' },
            baseContext(a1, { inputAmountRaw: '999999999' }),
            store,
            secret
          ),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'INTEGRITY_MAC_MISMATCH'
      );

      // Missing secret rejected when integrityMac present
      assert.throws(
        () => BroadcastAuthorizationGate.verifyAuthorization(a1, baseContext(a1), store),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'MISSING_INTEGRITY_SECRET'
      );

      // Weak secret rejected
      assert.throws(
        () => BroadcastAuthorizationGate.issueAuthorization({ ...baseIssueParams(), integritySecret: 'too-short' }),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'WEAK_INTEGRITY_SECRET'
      );
    });
  });

  it('TS-H-04 & TS-L-01: blocks fallback when broadcastAuthorizationContext is omitted and checks kill switch on signMessage', async () => {
    await withTempStoreAsync(async (store) => {
      const now = Date.now();
      const auth = BroadcastAuthorizationGate.issueAuthorization({
        ...baseIssueParams(now),
        calldata: '0x',
        nonce: 1,
      });

      const inner = new KmsSignerProvider({
        environment: 'TESTNET',
        keyId: 'task164cn-kms',
        providerType: 'AWS_KMS',
        replayStore: store,
        addressResolver: async () => TEST_SIGNER,
        signatureDelegate: async (digest: Uint8Array) => {
          const sig = TEST_WALLET.signingKey.sign(digest);
          return { r: sig.r, s: sig.s, v: sig.v };
        },
        policy: {
          allowedChainIds: [SEPOLIA_CHAIN_ID],
          destinationAllowlist: [TEST_RECIPIENT],
          maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
          maxGasLimit: 500_000n,
          maxFeePerGasWei: 5_000_000_000n,
          maxPriorityFeePerGasWei: 2_000_000_000n,
          maxSlippageBps: 100,
          requireOperatorConfirmation: false,
          allowUnboundedApprovals: false,
          enforceApprovedQ5ReserveBounds: true,
          runtimeEnv: { TURNKEY_EMERGENCY_REVOKED: 'false' },
        },
      });

      const mockProvider = {
        getNetwork: async () => ({ chainId: BigInt(SEPOLIA_CHAIN_ID) }),
        getBalance: async () => Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n,
      } as unknown as ethers.Provider;

      // Missing broadcastAuthorizationContext must FAIL CLOSED
      const signerNoCtx = new ControlledKmsEthersSigner({
        kmsSigner: inner,
        provider: mockProvider,
        broadcastAuthorization: auth,
        replayStore: store,
      });
      await assert.rejects(
        () =>
          signerNoCtx.signTransaction({
            chainId: SEPOLIA_CHAIN_ID,
            to: TEST_RECIPIENT,
            value: 0n,
            data: '0x',
            nonce: 1,
            gasLimit: 250_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        /MISSING_BROADCAST_AUTHORIZATION_CONTEXT/
      );
      assert.equal(store.hasConsumedBroadcastAuthorization(auth.authorizationId), false);

      // TS-L-01: signMessage blocked immediately under active TURNKEY_EMERGENCY_REVOKED
      const revokedInner = new KmsSignerProvider({
        environment: 'TESTNET',
        keyId: 'task164cn-revoked',
        providerType: 'AWS_KMS',
        replayStore: store,
        addressResolver: async () => TEST_SIGNER,
        signatureDelegate: async (digest: Uint8Array) => {
          const sig = TEST_WALLET.signingKey.sign(digest);
          return { r: sig.r, s: sig.s, v: sig.v };
        },
        policy: {
          allowedChainIds: [SEPOLIA_CHAIN_ID],
          destinationAllowlist: [TEST_RECIPIENT],
          maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
          maxGasLimit: 500_000n,
          maxFeePerGasWei: 5_000_000_000n,
          maxPriorityFeePerGasWei: 2_000_000_000n,
          requireOperatorConfirmation: false,
          allowUnboundedApprovals: false,
          enforceEmergencyRevocation: true,
          runtimeEnv: { TURNKEY_EMERGENCY_REVOKED: 'true' },
        },
      });
      const revokedSigner = new ControlledKmsEthersSigner({ kmsSigner: revokedInner, provider: mockProvider });
      await assert.rejects(() => revokedSigner.signMessage('hello'), /TURNKEY_EMERGENCY_REVOKED|REVOKED/i);
    });
  });

  it('GOV-L-03 & GOV-L-04: Safe verifier enforces version, modules, guards, owner count, and deployer separation', async () => {
    const makeReader = (overrides?: Partial<SafeGovernanceRpcReader>): SafeGovernanceRpcReader => ({
      getChainId: async () => SEPOLIA_CHAIN_ID,
      getCode: async () => '0x60806040',
      getSafeOwners: async () => [OWNER_1, OWNER_2, OWNER_3, OWNER_4],
      getSafeThreshold: async () => 3,
      getSafeVersion: async () => '1.5.0',
      getSafeModules: async () => [],
      getSafeGuard: async () => ZERO_ADDR,
      getSafeModuleGuard: async () => ZERO_ADDR,
      ...overrides,
    });

    // Clean pass
    const ok = await verifySafeGovernanceOnChain({
      expectedChainId: SEPOLIA_CHAIN_ID,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN,
      deployerAddress: DEPLOYER,
      expectedSafeOwners: [OWNER_1, OWNER_2, OWNER_3, OWNER_4],
      expectedSafeThreshold: 3,
      expectedSafeVersion: '1.5.0',
      expectedOwnerCount: 4,
      requireZeroModulesAndGuards: true,
      primaryReader: makeReader(),
      secondaryReader: makeReader(),
    });
    assert.equal(ok.verified, true);

    // Version mismatch
    const badVer = await verifySafeGovernanceOnChain({
      expectedChainId: SEPOLIA_CHAIN_ID,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN,
      expectedSafeOwners: [OWNER_1, OWNER_2, OWNER_3, OWNER_4],
      expectedSafeThreshold: 3,
      expectedSafeVersion: '1.4.1',
      primaryReader: makeReader({ getSafeVersion: async () => '1.5.0' }),
      secondaryReader: makeReader({ getSafeVersion: async () => '1.5.0' }),
    });
    assert.equal(badVer.verified, false);
    assert.ok(badVer.violationCodes.includes('SAFE_VERSION_MISMATCH'));

    // Unexpected module & guard
    const badSec = await verifySafeGovernanceOnChain({
      expectedChainId: SEPOLIA_CHAIN_ID,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN,
      expectedSafeOwners: [OWNER_1, OWNER_2, OWNER_3, OWNER_4],
      expectedSafeThreshold: 3,
      requireZeroModulesAndGuards: true,
      primaryReader: makeReader({
        getSafeModules: async () => [OWNER_1],
        getSafeGuard: async () => OWNER_2,
        getSafeModuleGuard: async () => OWNER_3,
      }),
      secondaryReader: makeReader({
        getSafeModules: async () => [OWNER_1],
        getSafeGuard: async () => OWNER_2,
        getSafeModuleGuard: async () => OWNER_3,
      }),
    });
    assert.equal(badSec.verified, false);
    assert.ok(badSec.violationCodes.includes('UNEXPECTED_SAFE_MODULES'));
    assert.ok(badSec.violationCodes.includes('UNEXPECTED_SAFE_GUARD'));
    assert.ok(badSec.violationCodes.includes('UNEXPECTED_SAFE_MODULE_GUARD'));

    // Deployer overlaps Safe owner
    const badDep = await verifySafeGovernanceOnChain({
      expectedChainId: SEPOLIA_CHAIN_ID,
      safeAddress: SAFE_ADDR,
      emergencyGuardian: GUARDIAN,
      deployerAddress: OWNER_3,
      expectedSafeOwners: [OWNER_1, OWNER_2, OWNER_3, OWNER_4],
      expectedSafeThreshold: 3,
      primaryReader: makeReader(),
      secondaryReader: makeReader(),
    });
    assert.equal(badDep.verified, false);
    assert.ok(badDep.violationCodes.includes('DEPLOYER_SAFE_OWNER_OVERLAP'));

    // GOV-L-04: requireSeparationInputs rejects omitted safeAddress / safeOwners / deployerAddress
    const missingSep = validateEmergencyGuardianAttestation({
      address: GUARDIAN,
      custodyType: 'Individual personal MetaMask wallet',
      namedResponder: 'Ranthiya',
      requireSeparationInputs: true,
    });
    assert.equal(missingSep.valid, false);
    assert.ok(missingSep.violationCodes.includes('MISSING_SAFE_ADDRESS_FOR_SEPARATION'));
    assert.ok(missingSep.violationCodes.includes('MISSING_SAFE_OWNERS_FOR_SEPARATION'));
    assert.ok(missingSep.violationCodes.includes('MISSING_DEPLOYER_FOR_SEPARATION'));
  });

  it('Static verification: hardened Solidity files, verify_governance.sh, and preserved testnet locks', () => {
    const files = [
      'contracts/evm/src/v3/ElisV3Pool.sol',
      'contracts/evm/src/v3/ElisV3PositionManager.sol',
      'contracts/evm/src/v2/ElisV2Pool.sol',
      'contracts/evm/src/ElisCrossChainRouter.sol',
      'contracts/evm/src/libraries/SqrtPriceMath.sol',
      'contracts/evm/src/treasury/ElisTreasury.sol',
      'contracts/evm/src/router/ElisRouter.sol',
    ];
    for (const rel of files) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const opens = (src.match(/\{/g) || []).length;
      const closes = (src.match(/\}/g) || []).length;
      assert.equal(closes, opens, `Unbalanced braces in ${rel}: {=${opens}, }=${closes}`);
    }

    const v3Pool = fs.readFileSync(path.join(REPO_ROOT, 'contracts/evm/src/v3/ElisV3Pool.sol'), 'utf8');
    assert.match(v3Pool, /function _toInt128\(/);
    assert.match(v3Pool, /function _toUint128\(/);
    assert.match(v3Pool, /ElisV3Pool: LO/);
    assert.match(v3Pool, /ElisV3Pool: INVALID_BURN_DELTA/);

    const v3Pm = fs.readFileSync(path.join(REPO_ROOT, 'contracts/evm/src/v3/ElisV3PositionManager.sol'), 'utf8');
    assert.doesNotMatch(v3Pm, /function mint\(MintParams calldata params\)\s+external\s+payable/);
    assert.match(v3Pm, /ElisV3PositionManager: UNSORTED_TOKENS/);
    assert.match(v3Pm, /ElisV3PositionManager: AMOUNT_EXCEEDS_DESIRED/);
    assert.match(v3Pm, /amount0Collect/);

    const v2Pool = fs.readFileSync(path.join(REPO_ROOT, 'contracts/evm/src/v2/ElisV2Pool.sol'), 'utf8');
    assert.doesNotMatch(v2Pool, /to\.call\(data\)/);
    assert.match(v2Pool, /IElisV2Callee\(to\)\.elisV2Call\(/);
    assert.match(v2Pool, /ElisV2Pool: ALREADY_INITIALIZED/);

    const ccRouter = fs.readFileSync(path.join(REPO_ROOT, 'contracts/evm/src/ElisCrossChainRouter.sol'), 'utf8');
    assert.match(ccRouter, /DESTINATION_PROOF_REQUIRED_NOT_IMPLEMENTED/);
    assert.match(ccRouter, /ElisTokenPolicy\./);
    assert.doesNotMatch(ccRouter, /function refundExpiredOrder\([\s\S]*?whenNotPaused/);

    const verifySh = fs.readFileSync(path.join(REPO_ROOT, 'deployments/multisig/verify_governance.sh'), 'utf8');
    assert.match(verifySh, /PARTIAL_OWNER_SET/);
    assert.match(verifySh, /UNEXPECTED_SAFE_GUARD/);
    assert.match(verifySh, /UNEXPECTED_SAFE_MODULE_GUARD/);
    assert.match(verifySh, /UNEXPECTED_SAFE_MODULES/);
    assert.match(verifySh, /DEPLOYER_SAFE_OWNER_OVERLAP/);
    // Task 164CO GOV-L-01 regression fix: safe 0-module pipefail + dual-RPC module parity
    assert.match(verifySh, /PRIMARY_MODULE_COUNT=.*\|\| true/);
    assert.match(verifySh, /SEC_MODULE_COUNT=.*\|\| true/);
    assert.match(verifySh, /SEC_MODULE_COUNT.*PRIMARY_MODULE_COUNT/);

    // Task 164CO TS-H-02 residual fix: evaluateReadinessState must not claim ready on reverted/unavailable simulation
    const simFailed = BroadcastAuthorizationGate.evaluateReadinessState({
      signerConfigured: true,
      signerAddress: TEST_SIGNER,
      nativeBalanceSufficient: true,
      usdcBalanceSufficient: true,
      allowanceSufficient: true,
      sourceRpcHealthy: true,
      destinationRpcHealthy: true,
      routeSupported: true,
      quoteValid: true,
      quoteExpired: false,
      simulationExecution: 'REVERTED',
      simulationClassification: 'UNEXPECTED_REVERT',
    });
    assert.equal(simFailed.authorized, false);
    assert.equal(simFailed.state, 'SIGNER_CONFIGURED_EXECUTION_READY');
    assert.match(simFailed.reason, /Simulation did not succeed/);

    // Task 164CO TS-H-03 residual fix: consumeAuthorization forwards integritySecret & verify rejects weak secret
    withTempStore((store) => {
      const secret = 'task164co-hmac-secret-at-least-32-bytes!';
      const signedAuth = BroadcastAuthorizationGate.issueAuthorization({ ...baseIssueParams(), integritySecret: secret });
      assert.throws(
        () => BroadcastAuthorizationGate.verifyAuthorization(signedAuth, baseContext(signedAuth), store, 'short'),
        (err: unknown) => err instanceof BroadcastAuthorizationError && err.code === 'WEAK_INTEGRITY_SECRET'
      );
      assert.equal(
        BroadcastAuthorizationGate.consumeAuthorization(signedAuth, baseContext(signedAuth), store, secret).authorized,
        true
      );
      assert.equal(store.hasConsumedBroadcastAuthorization(signedAuth.authorizationId), true);
    });

    // Verify all curated testnets remain ineligible for controlled testing
    for (const [key, policy] of Object.entries(CURATED_TESTNET_NETWORK_INVENTORY)) {
      assert.equal(policy.eligibleForControlledTesting, false, `Expected ${key} eligibleForControlledTesting=false`);
    }
  });
});
