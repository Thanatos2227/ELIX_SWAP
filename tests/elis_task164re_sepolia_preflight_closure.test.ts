import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getAddress, ZeroAddress } from 'ethers';
import {
  TurnkeySigningNotAuthorizedError,
  validateGovernanceAndDeployerConfig,
  validateSepoliaDeploymentReadiness,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import {
  CURATED_TESTNET_NETWORK_INVENTORY,
  enforceCuratedTestnetExecutionPolicy,
  validateTestnetRpcQuorumConfig
} from '../packages/chains/src';
import {
  ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
  ELIXSWAP_TURNKEY_DEV_WALLET_ID,
  TurnkeyDualChainCoordinator,
  TurnkeyReadOnlyClient,
  type TurnkeyHttpTransport
} from '../packages/execution/src/signer';
import { BroadcastAuthorizationGate } from '../packages/execution/src';
import {
  generateSafeMultisigAcceptanceBatch,
  validateSepoliaProtocolDeploymentConfig
} from '../scripts/generate-safe-multisig-txs';

const REPO_ROOT = path.resolve(__dirname, '..');

function cloneSepoliaManifest(): TestnetDeploymentManifest {
  return JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'testnets', '11155111.manifest.json'), 'utf8')
  ) as TestnetDeploymentManifest;
}

describe('TASK 164R-E — Sepolia Governance Identity & Deployment Preflight Closure Suite', () => {
  it('1–4. Fails closed on missing governance, missing guardian, governance==guardian, and Anvil/placeholder identities', () => {
    const validGov = getAddress('0xa100000000000000000000000000000000000001');
    const validGuardian = getAddress('0xa100000000000000000000000000000000000002');
    const validDeployer = getAddress('0xa100000000000000000000000000000000000003');

    // 1. Missing governance identity
    const missingGov = validateGovernanceAndDeployerConfig({
      environment: 'TESTNET',
      chainId: 11155111,
      governanceMultisig: null,
      emergencyGuardian: validGuardian,
      deployerAddress: validDeployer
    });
    assert.equal(missingGov.valid, false);
    assert.ok(missingGov.violations.some((v) => v.code === 'MISSING_GOVERNANCE_MULTISIG'));

    // 2. Missing emergency guardian
    const missingGuardian = validateGovernanceAndDeployerConfig({
      environment: 'TESTNET',
      chainId: 11155111,
      governanceMultisig: validGov,
      emergencyGuardian: null,
      deployerAddress: validDeployer
    });
    assert.equal(missingGuardian.valid, false);
    assert.ok(missingGuardian.violations.some((v) => v.code === 'MISSING_EMERGENCY_GUARDIAN'));

    // 3. Governance and guardian equality
    const duplicateRole = validateGovernanceAndDeployerConfig({
      environment: 'TESTNET',
      chainId: 11155111,
      governanceMultisig: validGov,
      emergencyGuardian: validGov,
      deployerAddress: validDeployer
    });
    assert.equal(duplicateRole.valid, false);
    assert.ok(duplicateRole.violations.some((v) => v.code === 'DUPLICATE_GOVERNANCE_AND_GUARDIAN'));

    // 4a. Anvil identities rejected across governance validator & Safe template generator
    const anvilRes = validateGovernanceAndDeployerConfig({
      environment: 'TESTNET',
      chainId: 11155111,
      governanceMultisig: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
      emergencyGuardian: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
      deployerAddress: validDeployer
    });
    assert.equal(anvilRes.valid, false);
    assert.ok(anvilRes.violations.some((v) => v.code === 'ANVIL_GOVERNANCE_PROHIBITED'));
    assert.ok(anvilRes.violations.some((v) => v.code === 'ANVIL_GUARDIAN_PROHIBITED'));

    // 4b. Safe template & verify_governance.sh reject placeholders & Anvil addresses
    assert.throws(
      () =>
        validateSepoliaProtocolDeploymentConfig({
          chainId: 11155111,
          safeMultisigAddress: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e',
          deployerAddress: validDeployer,
          emergencyGuardianAddress: validGuardian,
          contracts: {
            elisTreasury: getAddress('0xa100000000000000000000000000000000000011'),
            elisFeeController: getAddress('0xa100000000000000000000000000000000000012'),
            elisV1Factory: getAddress('0xa100000000000000000000000000000000000013'),
            elisV2Factory: getAddress('0xa100000000000000000000000000000000000014'),
            elisV3Factory: getAddress('0xa100000000000000000000000000000000000015'),
            elisUnifiedRouter: getAddress('0xa100000000000000000000000000000000000016'),
            elisCircuitBreaker: getAddress('0xa100000000000000000000000000000000000017'),
            elisCrossChainRouter: getAddress('0xa100000000000000000000000000000000000018')
          }
        }),
      /PLACEHOLDER_ADDRESS_PROHIBITED/
    );

    const verifySh = fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'multisig', 'verify_governance.sh'), 'utf8');
    assert.match(verifySh, /0x90f79bf6eb2c4f870365e785982e1f101e93b906/);
    assert.match(verifySh, /0x742d35cc6634c0532925a3b844bc454e4438f44e/);
  });

  it('5–7. Enforces Sepolia chain ID and rejects missing, duplicate, HTTP, and broadcast-overlapping RPC providers', () => {
    // 5. Unsupported / Mainnet chain ID rejected in Safe generator and curated policy
    assert.throws(
      () =>
        generateSafeMultisigAcceptanceBatch({
          chainId: 1,
          safeMultisigAddress: getAddress('0xa100000000000000000000000000000000000001'),
          deployerAddress: getAddress('0xa100000000000000000000000000000000000002'),
          emergencyGuardianAddress: getAddress('0xa100000000000000000000000000000000000003'),
          contracts: {
            elisTreasury: getAddress('0xa100000000000000000000000000000000000011'),
            elisFeeController: getAddress('0xa100000000000000000000000000000000000012'),
            elisV1Factory: getAddress('0xa100000000000000000000000000000000000013'),
            elisV2Factory: getAddress('0xa100000000000000000000000000000000000014'),
            elisV3Factory: getAddress('0xa100000000000000000000000000000000000015'),
            elisUnifiedRouter: getAddress('0xa100000000000000000000000000000000000016'),
            elisCircuitBreaker: getAddress('0xa100000000000000000000000000000000000017'),
            elisCrossChainRouter: getAddress('0xa100000000000000000000000000000000000018')
          }
        }),
      /MAINNET_CHAIN_FORBIDDEN/
    );

    // 6a. Missing Sepolia RPC bindings fail LIVE_TESTNET policy
    const missingRpc = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      env: {},
      manifest: cloneSepoliaManifest()
    });
    assert.equal(missingRpc.allowed, false);
    assert.equal(missingRpc.broadcastEligible, false);
    assert.ok(missingRpc.violations.some((v) => v.code === 'MISSING_ISOLATED_BROADCAST_PROVIDER'));
    assert.ok(missingRpc.violations.some((v) => v.code === 'INSUFFICIENT_QUORUM_ENDPOINTS'));

    // 6b & 7. Duplicate RPC provider + insecure HTTP endpoint rejected
    const quorumBad = validateTestnetRpcQuorumConfig({
      networkId: 'sepolia',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      minIndependentEndpoints: 2,
      requireIsolatedBroadcastProvider: true,
      endpoints: [
        { url: 'http://rpc-a.example.org/sepolia', operatorId: 'publicnode', role: 'READ_ONLY' },
        { url: 'http://rpc-a.example.org/sepolia', operatorId: 'publicnode', role: 'READ_ONLY' },
        { url: 'https://rpc-b.example.org/sepolia', operatorId: 'tenderly', role: 'BROADCAST' }
      ]
    });
    assert.equal(quorumBad.valid, false);
    assert.ok(quorumBad.violations.some((v) => v.code === 'INSECURE_RPC_TRANSPORT'));
    assert.ok(quorumBad.violations.some((v) => v.code === 'DUPLICATE_RPC_ENDPOINT'));
    assert.ok(quorumBad.violations.some((v) => v.code === 'INSUFFICIENT_QUORUM_ENDPOINTS'));
  });

  it('8–12. Fails closed on missing WETH/feature deps, keeps Permit2 optional, and requires all 12 contracts + companion CB', () => {
    const manifest = cloneSepoliaManifest();

    // Checked-in manifest fails readiness cleanly: WETH/USDC/Across unverified, companion missing, 0/12 verified
    const readiness = validateSepoliaDeploymentReadiness({ manifest });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.totalRequiredContractTargets, 12);
    assert.equal(readiness.verifiedContractTargets, 0);
    assert.ok(readiness.violations.some((v) => v.code === 'MANIFEST_NOT_VERIFIED'));
    assert.ok(readiness.violations.some((v) => v.code === 'MISSING_COMPANION_CIRCUIT_BREAKER'));
    assert.ok(readiness.violations.some((v) => v.code === 'UNVERIFIED_DEPENDENCY_BYTECODE'));
    assert.equal(readiness.violations.some((v) => v.code === 'UNSUPPORTED_PERMIT2_CHAIN'), false);

    // Features disabled with across/usdc non-required & null -> WETH still fails mandatory check, while USDC/Across are optional
    const manifestFeaturesOff = cloneSepoliaManifest();
    manifestFeaturesOff.requiredDependencies.usdc.requiredForExecution = false;
    manifestFeaturesOff.requiredDependencies.usdc.address = null;
    manifestFeaturesOff.requiredDependencies.acrossV3SpokePool.requiredForExecution = false;
    manifestFeaturesOff.requiredDependencies.acrossV3SpokePool.address = null;
    const featuresOff = validateSepoliaDeploymentReadiness({
      manifest: manifestFeaturesOff,
      features: { swap: false, crossChain: false, permit2: false }
    });
    assert.equal(featuresOff.ready, false);
    assert.ok(
      featuresOff.violations.some(
        (v) => v.code === 'UNVERIFIED_DEPENDENCY_BYTECODE' && v.field === 'requiredDependencies.weth.bytecodeVerified'
      )
    );
    assert.equal(
      featuresOff.violations.some((v) => v.field === 'requiredDependencies.acrossV3SpokePool.bytecodeVerified'),
      false
    );
    assert.equal(
      featuresOff.violations.some((v) => v.field === 'requiredDependencies.usdc.bytecodeVerified'),
      false
    );
  });

  it('13–14. Missing Turnkey quorum keeps Model B locked and signing/broadcasting unauthorized', async () => {
    const keyPair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const jwk = await globalThis.crypto.subtle.exportKey('jwk', keyPair.privateKey);
    const xHex = Buffer.from(jwk.x!, 'base64url').toString('hex');
    const yHex = Buffer.from(jwk.y!, 'base64url').toString('hex');
    const dHex = Buffer.from(jwk.d!, 'base64url').toString('hex');
    const prefix = (parseInt(yHex.slice(-2), 16) & 1) === 1 ? '03' : '02';

    const noopTransport: TurnkeyHttpTransport = {
      async post() {
        throw new Error('READ_ONLY_AUDIT_NO_NETWORK');
      }
    };

    const client = await TurnkeyReadOnlyClient.create(
      {
        organizationId: '11111111-2222-4333-8444-555555555555',
        apiPublicKey: `${prefix}${xHex}`,
        apiPrivateKey: dHex,
        serviceUserId: ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID,
        walletId: ELIXSWAP_TURNKEY_DEV_WALLET_ID,
        environment: 'DEVELOPMENT'
      },
      noopTransport
    );

    const coordinator = new TurnkeyDualChainCoordinator({ client });
    const authStatus = coordinator.evaluateSigningAuthorization('EVM', {
      NODE_ENV: 'development',
      ELIS_RUNTIME_ENV: 'DEVELOPMENT'
    });

    assert.equal(authStatus.authorized, false);
    assert.equal(authStatus.evaluatedPrerequisites.modelBQuorumVerified, false);
    assert.equal(authStatus.evaluatedPrerequisites.turnkeyPolicyVerified, false);
    assert.equal(authStatus.evaluatedPrerequisites.task160ReadOnlySafetyLockActive, true);
    assert.ok(authStatus.reasonCodes.includes('TURNKEY_MODEL_B_QUORUM_NOT_MET'));
    assert.ok(authStatus.reasonCodes.includes('TASK_160_READ_ONLY_SAFETY_LOCK_ACTIVE'));

    await assert.rejects(
      () =>
        coordinator.signTransaction({
          chainId: 11155111,
          to: ZeroAddress,
          valueWei: 0n,
          data: '0x',
          nonce: 0,
          gasLimit: 21000n,
          maxFeePerGasWei: 1_000_000_000n,
          maxPriorityFeePerGasWei: 1_000_000_000n,
          transactionIntent: 'SWAP',
          requestedAtMs: Date.now()
        } as any),
      (err: any) => err instanceof TurnkeySigningNotAuthorizedError && err.code === 'TURNKEY_SIGNING_NOT_AUTHORIZED'
    );

    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.sepolia.eligibleForControlledTesting, false);
    const readinessGate = BroadcastAuthorizationGate.evaluateReadinessState({
      signerConfigured: false,
      signerAddress: null,
      nativeBalanceSufficient: false,
      usdcBalanceSufficient: false,
      allowanceSufficient: false,
      sourceRpcHealthy: false,
      destinationRpcHealthy: false,
      routeSupported: false,
      quoteValid: false,
      quoteExpired: true,
      simulationExecution: 'UNAVAILABLE',
      simulationClassification: 'NO_SIGNER_CONFIGURED'
    });
    assert.equal(readinessGate.authorized, false);
    assert.equal(readinessGate.state, 'NO_SIGNER_CONFIGURED');
  });
});
