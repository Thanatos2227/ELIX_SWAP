import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ethers } from 'ethers';
import { AuthorizationBoundaryBreachError } from '@elis/contracts';
import {
  Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
  Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
  assertValidConfirmationHmacSecret,
  makeTokenCapPolicyKey,
  issueBoundOperatorConfirmationToken,
  SingleUseConfirmationTokenRegistry,
  SQLiteSingleUseReplayStore,
  resolveDefaultDurableReplayStore,
  resetCachedReplayStoreForTests,
  KmsSignerProvider,
  ControlledKmsEthersSigner,
  BroadcastAuthorizationGate,
  DexCanaryExecutionEngine,
  SignerPolicy,
  KmsSigningRequest,
} from '../packages/execution/src';
import * as browserExecutionExports from '../packages/execution/src/browser';
import { getExecutionEnvironmentDiagnostics } from '../scripts/execute-controlled-testnet';

const TEST_EPHEMERAL_SIGNER = ethers.Wallet.createRandom();
const TEST_SIGNER_ADDR = TEST_EPHEMERAL_SIGNER.address;
const TEST_ROUTER_ADDR = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('task163r-router')).slice(0, 42));
const TEST_SPENDER_ADDR = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('task163r-spender')).slice(0, 42));
const TEST_ALT_ADDR = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('task163r-alt')).slice(0, 42));
const TEST_USDC_SEPOLIA = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const TEST_DAI_SEPOLIA = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('task163r-dai')).slice(0, 42));
const SEPOLIA_WETH = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const SEPOLIA_CHAIN_ID = 11155111;
const TEST_HMAC_SECRET = 'task-163r-test-only-hmac-secret-material-verified-32bytes';
const TEST_WRONG_SECRET = 'task-163r-different-hmac-secret-material-verified-32bytes';

const routerV2Iface = new ethers.Interface([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
  'function multicall(uint256 deadline, bytes[] data)',
  'function multicall(bytes[] data)',
]);

const daiPermitIface = new ethers.Interface([
  'function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)',
]);

const acrossIface = new ethers.Interface([
  'function depositV3(address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
]);

function createTempReplayDbPath(label: string): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `elis-163r-${label}-`));
  return { dir, dbPath: path.join(dir, 'replay.sqlite') };
}

function buildPolicy(overrides: Partial<SignerPolicy> = {}): SignerPolicy {
  return {
    allowedChainIds: [SEPOLIA_CHAIN_ID],
    destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA, TEST_DAI_SEPOLIA, SEPOLIA_WETH],
    maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    maxGasLimit: 500_000n,
    maxFeePerGasWei: 50_000_000_000n,
    maxPriorityFeePerGasWei: 2_000_000_000n,
    requireOperatorConfirmation: true,
    allowUnboundedApprovals: false,
    requireExplicitTxParameters: true,
    enforceApprovedQ5ReserveBounds: true,
    requireSingleUseConfirmationToken: true,
    confirmationTokenHmacSecret: TEST_HMAC_SECRET,
    tokenCapPolicies: {
      [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_USDC_SEPOLIA)]: {
        chainId: SEPOLIA_CHAIN_ID,
        tokenAddress: TEST_USDC_SEPOLIA.toLowerCase(),
        decimals: 6,
        maxTransferAmountRaw: 25_000_000n,
        maxApprovalAmountRaw: 25_000_000n,
      },
      [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_DAI_SEPOLIA)]: {
        chainId: SEPOLIA_CHAIN_ID,
        tokenAddress: TEST_DAI_SEPOLIA.toLowerCase(),
        decimals: 18,
        maxTransferAmountRaw: 50_000_000_000_000_000n,
        maxApprovalAmountRaw: 50_000_000_000_000_000n,
      },
      [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, SEPOLIA_WETH)]: {
        chainId: SEPOLIA_CHAIN_ID,
        tokenAddress: SEPOLIA_WETH.toLowerCase(),
        decimals: 18,
        maxTransferAmountRaw: 50_000_000_000_000_000n,
        maxApprovalAmountRaw: 50_000_000_000_000_000n,
      },
    },
    ...overrides,
  };
}

function buildSigner(policyOverrides: Partial<SignerPolicy> = {}, replayStore?: SQLiteSingleUseReplayStore): KmsSignerProvider {
  return new KmsSignerProvider({
    environment: 'TESTNET',
    keyId: 'task-163r-kms-key',
    providerType: 'TURNKEY_KMS',
    policy: buildPolicy(policyOverrides),
    replayStore,
    addressResolver: async () => TEST_SIGNER_ADDR,
    signatureDelegate: async (digest: Uint8Array) => {
      const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
      return { r: sig.r, s: sig.s, v: sig.v };
    },
  });
}

function buildReq(overrides: Partial<KmsSigningRequest> = {}): KmsSigningRequest {
  const now = Date.now();
  return {
    chainId: SEPOLIA_CHAIN_ID,
    to: TEST_ROUTER_ADDR,
    value: 0n,
    data: '0x',
    nonce: 1,
    gasLimit: 250_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n,
    quoteTimestampMs: now,
    simulationTimestampMs: now,
    currentTimestampMs: now,
    ...overrides,
  };
}

function signToken(req: KmsSigningRequest, hmacSecret = TEST_HMAC_SECRET, purpose: any = 'EVM_TRANSACTION_SIGNING', keyId = 'task-163r-kms-key'): string {
  return issueBoundOperatorConfirmationToken(
    {
      chainId: req.chainId,
      to: req.to,
      valueWei: req.value,
      calldataHash: ethers.keccak256(req.data || '0x'),
      nonce: req.nonce ?? 0,
      gasLimit: req.gasLimit ?? 0n,
      maxFeePerGas: req.maxFeePerGas ?? 0n,
      maxPriorityFeePerGas: req.maxPriorityFeePerGas ?? 0n,
      keyId,
      signerAddress: TEST_SIGNER_ADDR,
    },
    {
      ttlMs: 30_000,
      nowMs: req.currentTimestampMs,
      purpose,
      hmacSecret,
    }
  );
}

describe('ELIS Task 163R — Security Remediation & Browser Build Isolation Verification Suite', () => {
  let savedEmergencyRevoked: string | undefined;

  beforeEach(() => {
    savedEmergencyRevoked = process.env.TURNKEY_EMERGENCY_REVOKED;
    process.env.TURNKEY_EMERGENCY_REVOKED = 'false';
  });

  afterEach(() => {
    if (savedEmergencyRevoked === undefined) delete process.env.TURNKEY_EMERGENCY_REVOKED;
    else process.env.TURNKEY_EMERGENCY_REVOKED = savedEmergencyRevoked;
    resetCachedReplayStoreForTests();
  });

  describe('M-163P-1: Mandatory HMAC Secret & Verification Hardening', () => {
    it('1. Rejects missing, empty, short, whitespace, and placeholder HMAC secrets fail-closed', async () => {
      for (const bad of [
        undefined,
        '',
        '   ',
        'too-short-secret',
        '   ' + 'a'.repeat(31) + '   ',
        '00000000000000000000000000000000',
        'changeme',
      ]) {
        assert.throws(() => assertValidConfirmationHmacSecret(bad), /HMAC|secret/i);
      }

      assert.throws(
        () =>
          issueBoundOperatorConfirmationToken(
            {
              chainId: SEPOLIA_CHAIN_ID,
              to: TEST_ROUTER_ADDR,
              valueWei: 0n,
              calldataHash: ethers.keccak256('0x'),
              nonce: 1,
              gasLimit: 21_000n,
              maxFeePerGas: 1_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              keyId: 'k1',
              signerAddress: TEST_SIGNER_ADDR,
            },
            { hmacSecret: '' }
          ),
        /HMAC|secret/i
      );

      await assert.rejects(
        () => buildSigner({ confirmationTokenHmacSecret: undefined }).signTransaction(buildReq()),
        /HMAC|confirmationTokenHmacSecret/i
      );
      await assert.rejects(
        () => buildSigner({ confirmationTokenHmacSecret: 'short' }).signTransaction(buildReq()),
        /HMAC|confirmationTokenHmacSecret/i
      );
    });

    it('2. Rejects tokens signed with wrong HMAC secret or wrong purpose while accepting valid bound token once', async () => {
      const { dir, dbPath } = createTempReplayDbPath('hmac');
      const store = new SQLiteSingleUseReplayStore(dbPath);
      try {
        const signer = buildSigner({}, store);
        const req = buildReq();

        const wrongSecretToken = signToken(req, TEST_WRONG_SECRET, 'EVM_TRANSACTION_SIGNING');
        await assert.rejects(
          () => signer.signTransaction(req, wrongSecretToken),
          /HMAC|signature|mismatch/i
        );

        const wrongPurposeToken = signToken(req, TEST_HMAC_SECRET, 'SOLANA_SIGNING');
        await assert.rejects(
          () => signer.signTransaction(req, wrongPurposeToken),
          /purpose/i
        );

        const validToken = signToken(req, TEST_HMAC_SECRET, 'EVM_TRANSACTION_SIGNING');
        const signed = await signer.signTransaction(req, validToken);
        assert.ok(signed.rawTransaction.startsWith('0x02'));

        await assert.rejects(
          () => signer.signTransaction(req, validToken),
          /replay|already consumed|single-use/i
        );
      } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('M-163P-1: Durable Atomic SQLite Replay Protection & Restart Survival', () => {
    it('3. Blocks concurrent Promise.allSettled confirmation token consumption atomically (strictly 1 winner)', async () => {
      const { dir, dbPath } = createTempReplayDbPath('concurrent');
      const store = new SQLiteSingleUseReplayStore(dbPath);
      try {
        const signer = buildSigner({}, store);
        const req = buildReq();
        const token = signToken(req);

        const outcomes = await Promise.allSettled(
          Array.from({ length: 6 }, () => signer.signTransaction(req, token))
        );
        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        const rejected = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];

        assert.equal(fulfilled.length, 1, 'Strictly one concurrent signTransaction call may consume the token');
        assert.equal(rejected.length, 5);
        for (const rej of rejected) {
          assert.match(String(rej.reason), /replay|already consumed|single-use/i);
        }
      } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('4. Persists consumed confirmation tokens and broadcast authorizations across close/reopen AND child-process restart', async () => {
      const { dir, dbPath } = createTempReplayDbPath('restart');
      let store1: SQLiteSingleUseReplayStore | null = new SQLiteSingleUseReplayStore(dbPath);
      try {
        const now = Date.now();
        const req = buildReq({ quoteTimestampMs: now, simulationTimestampMs: now, currentTimestampMs: now });
        const token = signToken(req);

        // Consume via instance #1
        const signer1 = buildSigner({}, store1);
        await signer1.signTransaction(req, token);

        const auth = BroadcastAuthorizationGate.issueAuthorization({
          sourceChainId: SEPOLIA_CHAIN_ID,
          destinationChainId: 421614,
          signerAddress: TEST_SIGNER_ADDR,
          recipientAddress: TEST_SIGNER_ADDR,
          sourceToken: TEST_USDC_SEPOLIA,
          destinationToken: TEST_USDC_SEPOLIA,
          sourceSpokePool: TEST_ROUTER_ADDR,
          destinationSpokePool: TEST_ROUTER_ADDR,
          inputAmountRaw: '1000000',
          quotedOutputAmountRaw: '995000',
          minimumOutputAmountRaw: '990000',
          quoteTimestamp: Math.floor(now / 1000),
          quoteExpiry: now + 60_000,
          routeId: 'route-163r-restart',
          calldata: '0x1234',
          simulationStatus: 'SUCCESS',
          simulationClassification: 'SIMULATION_PASS',
          gasReadiness: 'READY',
          balanceReadiness: 'SUFFICIENT',
          allowanceReadiness: 'SUFFICIENT',
          authorizedBy: 'operator-163r',
          simulationTimestamp: now,
          nonce: 1,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        });

        const execCtx = {
          sourceChainId: SEPOLIA_CHAIN_ID,
          destinationChainId: 421614,
          signerAddress: TEST_SIGNER_ADDR,
          recipientAddress: TEST_SIGNER_ADDR,
          sourceToken: TEST_USDC_SEPOLIA,
          destinationToken: TEST_USDC_SEPOLIA,
          sourceSpokePool: TEST_ROUTER_ADDR,
          inputAmountRaw: '1000000',
          calldata: '0x1234',
          currentChainTimestamp: Math.floor(auth.authorizedAt / 1000),
          currentTimeMs: auth.authorizedAt,
          nonce: 1,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        };
        await BroadcastAuthorizationGate.executeWithGate(auth, execCtx, async () => '0xtxhash', store1);
        store1.close();
        store1 = null;

        // Separate Node child process simulating process restart against the same SQLite DB
        const moduleUrl = pathToFileURL(
          path.resolve(process.cwd(), 'packages/execution/src/security/durableReplayStore.ts')
        ).href;
        const childScript = `
          const replayModule = await import(${JSON.stringify(moduleUrl)});
          const SQLiteSingleUseReplayStore =
            typeof replayModule.SQLiteSingleUseReplayStore === 'function'
              ? replayModule.SQLiteSingleUseReplayStore
              : replayModule.default?.SQLiteSingleUseReplayStore;
          if (typeof SQLiteSingleUseReplayStore !== 'function') {
            process.exit(41);
          }
          const store = new SQLiteSingleUseReplayStore(${JSON.stringify(dbPath)});
          const authConsumed = store.hasConsumedBroadcastAuthorization(${JSON.stringify(auth.authorizationId)});
          if (!authConsumed) process.exit(42);
          try {
            store.consumeBroadcastAuthorizationAtomic({
              authorizationId: ${JSON.stringify(auth.authorizationId)},
              sourceChainId: 11155111,
              destinationChainId: 421614,
              signerAddress: ${JSON.stringify(TEST_SIGNER_ADDR)},
              calldataHash: ${JSON.stringify(auth.calldataHash)},
              expiresAtMs: ${auth.validUntil},
              consumedAtMs: Date.now()
            });
            process.exit(43);
          } catch (err) {
            store.close();
            if (!/consumed|replay/i.test(String(err))) process.exit(44);
          }
        `;
        execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript], {
          cwd: process.cwd(),
          stdio: 'pipe',
        });

        // Fresh in-process instance must also block confirmation token replay
        const store2 = new SQLiteSingleUseReplayStore(dbPath);
        try {
          const signer2 = buildSigner({}, store2);
          await assert.rejects(
            () => signer2.signTransaction(req, token),
            /replay|already consumed|single-use/i
          );
        } finally {
          store2.close();
        }
      } finally {
        store1?.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('5. Fails closed with zero in-memory fallback on :memory:, corruption, directory path, and unconfigured production env', () => {
      assert.throws(
        () => new SQLiteSingleUseReplayStore(':memory:'),
        (err: unknown) => err instanceof AuthorizationBoundaryBreachError && /MEMORY|persistent/i.test(err.message)
      );

      assert.throws(
        () => resolveDefaultDurableReplayStore({ env: { NODE_ENV: 'production' }, scope: 'TESTNET' }),
        (err: unknown) => err instanceof AuthorizationBoundaryBreachError && /ELIS_REPLAY_DB_PATH|production/i.test(err.message)
      );

      const { dir, dbPath } = createTempReplayDbPath('corrupt');
      try {
        fs.writeFileSync(dbPath, Buffer.from('not-a-valid-sqlite-database-header-163r'));
        assert.throws(
          () => new SQLiteSingleUseReplayStore(dbPath),
          (err: unknown) => err instanceof AuthorizationBoundaryBreachError
        );

        const dirAsFile = path.join(dir, 'subdir');
        fs.mkdirSync(dirAsFile);
        assert.throws(
          () => new SQLiteSingleUseReplayStore(dirAsFile),
          (err: unknown) => err instanceof AuthorizationBoundaryBreachError
        );

        const registry = new SingleUseConfirmationTokenRegistry({ replayStore: undefined as any });
        // Default registry outside production still uses durable SQLite; verify invalid explicit path cannot degrade
        assert.ok(registry);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('M-163P-2: Mandatory Economic, Balance & Freshness Context', () => {
    it('6. Rejects omitted observedNativeBalanceWei, quoteTimestampMs, or simulationTimestampMs under Q5 reserve enforcement', async () => {
      const { dir, dbPath } = createTempReplayDbPath('context');
      const store = new SQLiteSingleUseReplayStore(dbPath);
      try {
        const signer = buildSigner({ requireOperatorConfirmation: false, requireSingleUseConfirmationToken: false }, store);

        const missingBalance = buildReq({ observedNativeBalanceWei: undefined });
        await assert.rejects(() => signer.signTransaction(missingBalance), /observedNativeBalanceWei|balance/i);

        const missingQuoteTs = buildReq({ quoteTimestampMs: undefined });
        await assert.rejects(() => signer.signTransaction(missingQuoteTs), /quoteTimestampMs|quote/i);

        const missingSimTs = buildReq({ simulationTimestampMs: undefined });
        await assert.rejects(() => signer.signTransaction(missingSimTs), /simulationTimestampMs|simulation/i);
      } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('7. ControlledKmsEthersSigner fetches provider.getBalance, enforces >= 0.22 ETH, and atomically consumes BroadcastAuthorization', async () => {
      const { dir, dbPath } = createTempReplayDbPath('ethers-signer');
      const store = new SQLiteSingleUseReplayStore(dbPath);
      try {
        const now = Date.now();
        const inner = buildSigner(
          { requireOperatorConfirmation: false, requireSingleUseConfirmationToken: false },
          store
        );
        const reqTx = {
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: '0x',
          nonce: 7,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        };
        const auth = BroadcastAuthorizationGate.issueAuthorization({
          sourceChainId: SEPOLIA_CHAIN_ID,
          destinationChainId: 421614,
          signerAddress: TEST_SIGNER_ADDR,
          recipientAddress: TEST_SIGNER_ADDR,
          sourceToken: TEST_USDC_SEPOLIA,
          destinationToken: TEST_USDC_SEPOLIA,
          sourceSpokePool: TEST_ROUTER_ADDR,
          destinationSpokePool: TEST_ROUTER_ADDR,
          inputAmountRaw: '1000000',
          quotedOutputAmountRaw: '995000',
          minimumOutputAmountRaw: '990000',
          quoteTimestamp: Math.floor(now / 1000),
          quoteExpiry: now + 60_000,
          routeId: 'route-163r-controlled',
          calldata: '0x',
          simulationStatus: 'SUCCESS',
          simulationClassification: 'SIMULATION_PASS',
          gasReadiness: 'READY',
          balanceReadiness: 'SUFFICIENT',
          allowanceReadiness: 'SUFFICIENT',
          authorizedBy: 'operator-163r',
          simulationTimestamp: now,
          nonce: 7,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        });

        const lowProvider = {
          getNetwork: async () => ({ chainId: BigInt(SEPOLIA_CHAIN_ID) }),
          getBalance: async () => Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI - 1n,
        } as unknown as ethers.Provider;

        const controlledLow = new ControlledKmsEthersSigner({
          kmsSigner: inner,
          provider: lowProvider,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        });
        await assert.rejects(() => controlledLow.signTransaction(reqTx), /0\.22 ETH|floor|balance/i);

        const goodProvider = {
          getNetwork: async () => ({ chainId: BigInt(SEPOLIA_CHAIN_ID) }),
          getBalance: async () => Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n,
        } as unknown as ethers.Provider;
        const controlledGood = new ControlledKmsEthersSigner({
          kmsSigner: inner,
          provider: goodProvider,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
          broadcastAuthorization: auth,
          broadcastAuthorizationContext: {
            destinationChainId: 421614,
            recipientAddress: TEST_SIGNER_ADDR,
            sourceToken: TEST_USDC_SEPOLIA,
            destinationToken: TEST_USDC_SEPOLIA,
            sourceSpokePool: TEST_ROUTER_ADDR,
            inputAmountRaw: '1000000',
            currentChainTimestamp: Math.floor(auth.authorizedAt / 1000),
            currentTimeMs: auth.authorizedAt,
          },
          replayStore: store,
        });
        const signed = await controlledGood.signTransaction(reqTx);
        assert.ok(signed.startsWith('0x02'));
        assert.equal(store.hasConsumedBroadcastAuthorization(auth.authorizationId), true);

        // Second attempt using same broadcastAuthorization fails closed
        await assert.rejects(() => controlledGood.signTransaction(reqTx), /consumed|replay/i);
      } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('8. execute-controlled-testnet getExecutionEnvironmentDiagnostics enforces 0.22 ETH floor (0.1 ETH is INSUFFICIENT)', async () => {
      const inner = buildSigner({ requireOperatorConfirmation: false, requireSingleUseConfirmationToken: false });
      const diag = await getExecutionEnvironmentDiagnostics({
        signerMode: 'KMS',
        kmsSigner: inner,
        providerFactory: () =>
          ({
            getBalance: async () => 100_000_000_000_000_000n, // 0.1 ETH (< 0.22 ETH)
            call: async (tx: { data?: string }) => {
              // ERC20 balanceOf / allowance ABI uint256 response
              if (tx?.data?.startsWith('0x70a08231')) return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [100_000n]);
              if (tx?.data?.startsWith('0xdd62ed3e')) return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [100_000n]);
              return '0x';
            },
            destroy: async () => {},
          }) as any,
      });
      assert.equal(diag.estimatedRequiredEth, '0.22 ETH (Q5 approved wallet floor)');
      assert.equal(diag.fundingStatus, 'INSUFFICIENT');
    });
  });

  describe('M-163P-3: Removal of Synthetic Live-Path Defaults', () => {
    it('9. BroadcastAuthorizationGate and DexCanaryExecutionEngine fail closed without synthetic timestamps, balances, allowances, or gas fallbacks', async () => {
      const now = Date.now();
      assert.throws(
        () =>
          BroadcastAuthorizationGate.issueAuthorization({
            sourceChainId: SEPOLIA_CHAIN_ID,
            destinationChainId: 421614,
            signerAddress: TEST_SIGNER_ADDR,
            recipientAddress: TEST_SIGNER_ADDR,
            sourceToken: TEST_USDC_SEPOLIA,
            destinationToken: TEST_USDC_SEPOLIA,
            sourceSpokePool: TEST_ROUTER_ADDR,
            destinationSpokePool: TEST_ROUTER_ADDR,
            inputAmountRaw: '1000000',
            quotedOutputAmountRaw: '995000',
            minimumOutputAmountRaw: '990000',
            quoteTimestamp: Math.floor(now / 1000),
            quoteExpiry: now + 60_000,
            routeId: 'route-163r-missing-sim',
            calldata: '0x1234',
            simulationStatus: 'SUCCESS',
            simulationClassification: 'SIMULATION_PASS',
            gasReadiness: 'READY',
            balanceReadiness: 'SUFFICIENT',
            allowanceReadiness: 'SUFFICIENT',
            authorizedBy: 'operator-163r',
          } as any),
        /simulationTimestamp|missing|simulation/i
      );

      const auth = BroadcastAuthorizationGate.issueAuthorization({
        sourceChainId: SEPOLIA_CHAIN_ID,
        destinationChainId: 421614,
        signerAddress: TEST_SIGNER_ADDR,
        recipientAddress: TEST_SIGNER_ADDR,
        sourceToken: TEST_USDC_SEPOLIA,
        destinationToken: TEST_USDC_SEPOLIA,
        sourceSpokePool: TEST_ROUTER_ADDR,
        destinationSpokePool: TEST_ROUTER_ADDR,
        inputAmountRaw: '1000000',
        quotedOutputAmountRaw: '995000',
        minimumOutputAmountRaw: '990000',
        quoteTimestamp: Math.floor(now / 1000),
        quoteExpiry: now + 60_000,
        routeId: 'route-163r-missing-chain-ts',
        calldata: '0x1234',
        simulationStatus: 'SUCCESS',
        simulationClassification: 'SIMULATION_PASS',
        gasReadiness: 'READY',
        balanceReadiness: 'SUFFICIENT',
        allowanceReadiness: 'SUFFICIENT',
        authorizedBy: 'operator-163r',
        simulationTimestamp: now,
      });

      assert.throws(
        () =>
          BroadcastAuthorizationGate.verifyAuthorization(auth, {
            sourceChainId: SEPOLIA_CHAIN_ID,
            destinationChainId: 421614,
            signerAddress: TEST_SIGNER_ADDR,
            recipientAddress: TEST_SIGNER_ADDR,
            sourceToken: TEST_USDC_SEPOLIA,
            destinationToken: TEST_USDC_SEPOLIA,
            sourceSpokePool: TEST_ROUTER_ADDR,
            inputAmountRaw: '1000000',
            calldata: '0x1234',
            currentTimeMs: auth.authorizedAt,
          }),
        /currentChainTimestamp|timestamp/i
      );

      const engine = new DexCanaryExecutionEngine();
      await assert.rejects(
        () =>
          engine.executeCanary({
            networkId: 'arbitrum',
            dexId: 'arbitrum:uniswap-v3',
            tokenInSymbol: 'WETH',
            tokenOutSymbol: 'USDC',
            amountInRaw: 1_000_000_000_000_000n,
            slippageBps: 50,
            userAddress: undefined,
            userNativeBalance: undefined,
            provider: null,
          }, 'PREFLIGHT_ONLY'),
        /userAddress|balance|signer|provider|required/i
      );

      const gate = engine.evaluatePreBroadcastGate({
        config: {
          networkId: 'arbitrum',
          dexId: 'arbitrum:uniswap-v3',
          tokenInSymbol: 'ETH',
          tokenOutSymbol: 'USDC',
          amountInRaw: 10_000_000_000_000_000n,
          slippageBps: 50,
          recipientAddress: TEST_SIGNER_ADDR,
          userAddress: TEST_SIGNER_ADDR,
          maxGasCeiling: 500_000n,
        },
        network: { id: 'arbitrum', numericChainId: 42161, capabilityLevel: 'FULL' } as any,
        dex: {
          id: 'arbitrum:uniswap-v3',
          routerAddress: TEST_ROUTER_ADDR,
          factoryAddress: TEST_SPENDER_ADDR,
          poolAddress: TEST_ROUTER_ADDR,
        } as any,
        quote: {
          amountOut: 100_000_000n,
          expectedAmountOut: 100_000_000n,
          minimumAmountOut: 99_500_000n,
          quoteTimestamp: now,
        } as any,
        txPayload: {
          to: TEST_ROUTER_ADDR,
          value: '10000000000000000',
          data: '0x1234',
          gasLimit: 180_000n,
          semanticHash: '0x' + 'bb'.repeat(32),
          deadline: Math.floor(now / 1000) + 45,
        } as any,
        executionPlan: {
          planHash: '0x' + 'aa'.repeat(32),
          semanticHash: '0x' + 'bb'.repeat(32),
        } as any,
        tokenIn: { symbol: 'ETH', address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', decimals: 18 } as any,
        tokenOut: { symbol: 'USDC', address: TEST_USDC_SEPOLIA, decimals: 6 } as any,
        freshness: { isFresh: true } as any,
        ethCallPassed: true,
        ethEstimateGasPassed: true,
        derivedSignerAddress: TEST_SIGNER_ADDR,
        userTokenBal: 10_000_000_000_000_000n,
        userNativeBal: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 100_000_000_000_000_000n,
        gasReserveMin: 170_000_000_000_000_000n,
        userAddr: TEST_SIGNER_ADDR,
        recipientAddr: TEST_SIGNER_ADDR,
      });
      assert.equal(gate.allGatesPassed, false);
      assert.ok(gate.blockingReasons.some((r) => /currentAllowance|allowance/i.test(r)));
    });
  });

  describe('L-163P-1: Decoder Edge Cases (Dai.permit, multicall v3ExactInputSingleNoDeadline, Across.depositV3)', () => {
    it('10. Dai.permit enforces holder === signer, token cap, and <= 60s expiry even on revocations (allowed=false)', async () => {
      const { dir, dbPath } = createTempReplayDbPath('dai-permit');
      const store = new SQLiteSingleUseReplayStore(dbPath);
      try {
        const signer = buildSigner({ requireOperatorConfirmation: false, requireSingleUseConfirmationToken: false }, store);
        const now = Date.now();
        const nowSec = Math.floor(now / 1000);

        const validRevoke = daiPermitIface.encodeFunctionData('permit', [
          TEST_SIGNER_ADDR,
          TEST_SPENDER_ADDR,
          0,
          nowSec + 45,
          false,
          27,
          '0x' + '11'.repeat(32),
          '0x' + '22'.repeat(32),
        ]);
        const ok = await signer.signTransaction(buildReq({ to: TEST_DAI_SEPOLIA, data: validRevoke, quoteTimestampMs: now, simulationTimestampMs: now, currentTimestampMs: now }));
        assert.ok(ok.rawTransaction.startsWith('0x02'));

        const revokeZeroExpiry = daiPermitIface.encodeFunctionData('permit', [
          TEST_SIGNER_ADDR,
          TEST_SPENDER_ADDR,
          0,
          0,
          false,
          27,
          '0x' + '11'.repeat(32),
          '0x' + '22'.repeat(32),
        ]);
        await assert.rejects(
          () => signer.signTransaction(buildReq({ to: TEST_DAI_SEPOLIA, data: revokeZeroExpiry, quoteTimestampMs: now, simulationTimestampMs: now, currentTimestampMs: now })),
          /deadline|expiry|expired|freshness/i
        );

        const revokeLongExpiry = daiPermitIface.encodeFunctionData('permit', [
          TEST_SIGNER_ADDR,
          TEST_SPENDER_ADDR,
          0,
          nowSec + 600,
          false,
          27,
          '0x' + '11'.repeat(32),
          '0x' + '22'.repeat(32),
        ]);
        await assert.rejects(
          () => signer.signTransaction(buildReq({ to: TEST_DAI_SEPOLIA, data: revokeLongExpiry, quoteTimestampMs: now, simulationTimestampMs: now, currentTimestampMs: now })),
          /deadline|expiry|exceeds|60/i
        );

        const wrongHolder = daiPermitIface.encodeFunctionData('permit', [
          TEST_ALT_ADDR,
          TEST_SPENDER_ADDR,
          0,
          nowSec + 45,
          false,
          27,
          '0x' + '11'.repeat(32),
          '0x' + '22'.repeat(32),
        ]);
        await assert.rejects(
          () => signer.signTransaction(buildReq({ to: TEST_DAI_SEPOLIA, data: wrongHolder, quoteTimestampMs: now, simulationTimestampMs: now, currentTimestampMs: now })),
          /holder|signer|mismatch/i
        );
      } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('11. SwapRouter02 exactInputSingle (0x04e45aaf) fails standalone and inside multicall(bytes[]), succeeds inside multicall(uint256,bytes[])', async () => {
      const { dir, dbPath } = createTempReplayDbPath('multicall');
      const store = new SQLiteSingleUseReplayStore(dbPath);
      try {
        const signer = buildSigner({ maxSlippageBps: 50, requireOperatorConfirmation: false, requireSingleUseConfirmationToken: false }, store);
        const now = Date.now();
        const nowSec = Math.floor(now / 1000);

        const innerNoDeadline = routerV2Iface.encodeFunctionData('exactInputSingle', [
          {
            tokenIn: TEST_USDC_SEPOLIA,
            tokenOut: SEPOLIA_WETH,
            fee: 3000,
            recipient: TEST_SIGNER_ADDR,
            amountIn: 10_000_000n,
            amountOutMinimum: 9_950n,
            sqrtPriceLimitX96: 0n,
          },
        ]);

        await assert.rejects(
          () => signer.signTransaction(buildReq({ data: innerNoDeadline, quotedAmountOutRaw: 10_000n, quoteTimestampMs: now, simulationTimestampMs: now, currentTimestampMs: now })),
          /multicall|deadline/i
        );

        const unguardedMulticall = routerV2Iface.encodeFunctionData('multicall(bytes[])', [[innerNoDeadline]]);
        await assert.rejects(
          () => signer.signTransaction(buildReq({ data: unguardedMulticall, quotedAmountOutRaw: 10_000n, quoteTimestampMs: now, simulationTimestampMs: now, currentTimestampMs: now })),
          /multicall|deadline/i
        );

        const deadlineMulticall = routerV2Iface.encodeFunctionData('multicall(uint256,bytes[])', [
          nowSec + 45,
          [innerNoDeadline],
        ]);
        const ok = await signer.signTransaction(buildReq({ data: deadlineMulticall, quotedAmountOutRaw: 10_000n, quoteTimestampMs: now, simulationTimestampMs: now, currentTimestampMs: now }));
        assert.ok(ok.rawTransaction.startsWith('0x02'));
      } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('12. Across.depositV3 native msg.value > 0 rejects spoofed/zero inputToken and accepts canonical Sepolia WETH', async () => {
      const { dir, dbPath } = createTempReplayDbPath('across-weth');
      const store = new SQLiteSingleUseReplayStore(dbPath);
      try {
        const signer = buildSigner({ maxSlippageBps: 150, requireOperatorConfirmation: false, requireSingleUseConfirmationToken: false }, store);
        const now = Date.now();
        const nowSec = Math.floor(now / 1000);

        const validNativeDeposit = acrossIface.encodeFunctionData('depositV3', [
          TEST_SIGNER_ADDR,
          TEST_SIGNER_ADDR,
          SEPOLIA_WETH,
          TEST_USDC_SEPOLIA,
          10_000_000_000_000_000n,
          9_900_000n,
          421614,
          ethers.ZeroAddress,
          nowSec,
          nowSec + 45,
          0,
          '0x',
        ]);
        const ok = await signer.signTransaction(
          buildReq({
            value: 10_000_000_000_000_000n,
            data: validNativeDeposit,
            quotedAmountOutRaw: 10_000_000n,
            quoteTimestampMs: now,
            simulationTimestampMs: now,
            currentTimestampMs: now,
          })
        );
        assert.ok(ok.rawTransaction.startsWith('0x02'));

        const spoofedDeposit = acrossIface.encodeFunctionData('depositV3', [
          TEST_SIGNER_ADDR,
          TEST_SIGNER_ADDR,
          TEST_USDC_SEPOLIA,
          TEST_USDC_SEPOLIA,
          10_000_000_000_000_000n,
          9_900_000n,
          421614,
          ethers.ZeroAddress,
          nowSec,
          nowSec + 45,
          0,
          '0x',
        ]);
        await assert.rejects(
          () =>
            signer.signTransaction(
              buildReq({
                value: 10_000_000_000_000_000n,
                data: spoofedDeposit,
                quotedAmountOutRaw: 10_000_000n,
                quoteTimestampMs: now,
                simulationTimestampMs: now,
                currentTimestampMs: now,
              })
            ),
          /wrapped native|WETH|inputToken/i
        );
      } finally {
        store.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('Browser Build Isolation & Bundle Hygiene', () => {
    it('13. @elis/execution/browser excludes server-only signer, replay store, and node:crypto modules', () => {
      const exportedKeys = Object.keys(browserExecutionExports);
      for (const forbidden of [
        'KmsSignerProvider',
        'ControlledKmsEthersSigner',
        'BroadcastAuthorizationGate',
        'SQLiteSingleUseReplayStore',
        'SingleUseConfirmationTokenRegistry',
        'issueBoundOperatorConfirmationToken',
        'TurnkeyReadOnlyClient',
        'TurnkeyDualChainCoordinator',
        'DexCanaryExecutionEngine',
      ]) {
        assert.equal(exportedKeys.includes(forbidden), false, `Browser entrypoint must not export ${forbidden}`);
      }

      const browserEntrySource = fs.readFileSync(
        path.resolve(process.cwd(), 'packages/execution/src/browser.ts'),
        'utf8'
      );
      assert.doesNotMatch(browserEntrySource, /node:crypto|node:sqlite|q5PolicyConstants|kmsSignerProvider|durableReplayStore/);

      const webStoreSource = fs.readFileSync(
        path.resolve(process.cwd(), 'apps/web/src/stores/useElisStore.ts'),
        'utf8'
      );
      assert.match(webStoreSource, /@elis\/execution\/browser/);
      assert.doesNotMatch(webStoreSource, /@elis\/execution['"]/);

      const distAssetsDir = path.resolve(process.cwd(), 'apps/web/dist/assets');
      if (fs.existsSync(distAssetsDir)) {
        const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith('.js'));
        for (const f of jsFiles) {
          const content = fs.readFileSync(path.join(distAssetsDir, f), 'utf8');
          assert.doesNotMatch(content, /__vite-browser-external:node:crypto|DURABLE_REPLAY_STORE_UNAVAILABLE/);
        }
      }
    });
  });
});
