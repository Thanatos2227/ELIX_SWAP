import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import { GasLimitOverflowError } from '@elis/contracts';
import {
  Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
  Q5_APPROVED_SWAP_GAS_RESERVE_WEI,
  Q5_APPROVED_APPROVAL_CANCEL_RESERVE_WEI,
  Q5_APPROVED_ADDITIONAL_RESERVE_MARGIN_WEI,
  Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
  Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
  Q5_APPROVED_MAX_FRESHNESS_SECONDS,
  Q5_APPROVED_MAX_FRESHNESS_MS,
  Q5_APPROVED_DURABLE_NONCE_DISABLED,
  makeTokenCapPolicyKey,
  validateQ5ReserveAndWalletFloor,
  evaluateTurnkeyEmergencyRevocation,
  computeTransactionIntentHash,
  issueBoundOperatorConfirmationToken,
  SingleUseConfirmationTokenRegistry,
  SQLiteSingleUseReplayStore,
  KmsSignerProvider,
  ControlledKmsEthersSigner,
  TurnkeyReadOnlyClient,
  TurnkeyDualChainCoordinator,
  TurnkeyHttpTransport,
  BroadcastAuthorizationGate,
  validateQuoteFreshnessEconomics,
  validateQuoteTimestamp,
  DexCanaryExecutionEngine,
  validateGasSemantics,
  EVMExecutionAdapter,
  SignerPolicy,
  KmsSigningRequest,
  validateAuthoritativeTimestampMs,
} from '../packages/execution/src';

const TEST_EPHEMERAL_SIGNER = ethers.Wallet.createRandom();
const TEST_SIGNER_ADDR = TEST_EPHEMERAL_SIGNER.address;
const TEST_ROUTER_ADDR = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('test-router-q5')).slice(0, 42));
const TEST_SPENDER_ADDR = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('test-spender-q5')).slice(0, 42));
const TEST_UNLISTED_TOKEN = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('test-unlisted-q5')).slice(0, 42));
const TEST_HIJACK_RECIPIENT = ethers.getAddress(ethers.keccak256(ethers.toUtf8Bytes('test-hijack-q5')).slice(0, 42));
const TEST_USDC_SEPOLIA = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const TEST_WETH_SEPOLIA = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const TEST_HMAC_SECRET = 'test-only-hmac-secret-material-q5-boundary-001';
const SEPOLIA_CHAIN_ID = 11155111;
const TEST_SOLANA_ADDR = '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV';

// Explicit test-only policy bounds (no unapproved defaults in active production code)
const TEST_MAX_GAS_LIMIT = 500_000n;
const TEST_MAX_FEE_PER_GAS_WEI = 50_000_000_000n; // 50 gwei test fixture ceiling
const TEST_MAX_PRIORITY_FEE_WEI = 2_000_000_000n; // 2 gwei test fixture ceiling
const TEST_USDC_CAP_RAW = 25_000_000n; // 25 USDC (6 decimals) test fixture cap
const TEST_WETH_CAP_RAW = 50_000_000_000_000_000n; // 0.05 ETH equivalent

const erc20Iface = new ethers.Interface([
  'function approve(address spender, uint256 value)',
  'function increaseAllowance(address spender, uint256 addedValue)',
  'function transfer(address to, uint256 value)',
  'function transferFrom(address from, address to, uint256 value)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'function setApprovalForAll(address operator, bool approved)',
]);

const routerIface = new ethers.Interface([
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)',
  'function multicall(uint256 deadline, bytes[] data)',
]);

const permit2Iface = new ethers.Interface([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
]);

const acrossIface = new ethers.Interface([
  'function depositV3(address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
]);

function buildTestKmsSigner(policyOverrides: Partial<SignerPolicy> = {}) {
  const defaultPolicy: SignerPolicy = {
    allowedChainIds: [SEPOLIA_CHAIN_ID],
    destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA, TEST_WETH_SEPOLIA],
    maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    maxGasLimit: TEST_MAX_GAS_LIMIT,
    maxFeePerGasWei: TEST_MAX_FEE_PER_GAS_WEI,
    maxPriorityFeePerGasWei: TEST_MAX_PRIORITY_FEE_WEI,
    requireOperatorConfirmation: false,
    allowUnboundedApprovals: false,
    requireExplicitTxParameters: true,
    enforceApprovedQ5ReserveBounds: true,
    requireSingleUseConfirmationToken: false,
    confirmationTokenHmacSecret: TEST_HMAC_SECRET,
    tokenCapPolicies: {
      [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_USDC_SEPOLIA)]: {
        chainId: SEPOLIA_CHAIN_ID,
        tokenAddress: TEST_USDC_SEPOLIA.toLowerCase(),
        decimals: 6,
        maxTransferAmountRaw: TEST_USDC_CAP_RAW,
        maxApprovalAmountRaw: TEST_USDC_CAP_RAW,
      },
      [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_WETH_SEPOLIA)]: {
        chainId: SEPOLIA_CHAIN_ID,
        tokenAddress: TEST_WETH_SEPOLIA.toLowerCase(),
        decimals: 18,
        maxTransferAmountRaw: TEST_WETH_CAP_RAW,
        maxApprovalAmountRaw: TEST_WETH_CAP_RAW,
      },
    },
    ...policyOverrides,
  };

  return new KmsSignerProvider({
    environment: 'TESTNET',
    keyId: 'test-kms-q5-key',
    providerType: 'TURNKEY_KMS',
    policy: defaultPolicy,
    addressResolver: async () => TEST_SIGNER_ADDR,
    signatureDelegate: async (digest: Uint8Array) => {
      const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
      return { r: sig.r, s: sig.s, v: sig.v };
    },
  });
}

async function generateEphemeralP256HexPair() {
  const keyPair = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const jwkPriv = await crypto.webcrypto.subtle.exportKey('jwk', keyPair.privateKey);
  const rawPub = new Uint8Array(await crypto.webcrypto.subtle.exportKey('raw', keyPair.publicKey));
  const x = rawPub.slice(1, 33);
  const yLastByte = rawPub[64];
  const prefix = (yLastByte & 1) === 1 ? 0x03 : 0x02;
  const compressed = Buffer.concat([Buffer.from([prefix]), Buffer.from(x)]).toString('hex');
  const dHex = Buffer.from(jwkPriv.d!, 'base64url').toString('hex').padStart(64, '0');
  return { compressedPublicKeyHex: compressed, privateKeyHex: dHex };
}

function createOfflineTurnkeyTransport(params: { threshold: number; rootUserIds: string[] }): TurnkeyHttpTransport {
  const orgId = '11111111-1111-4111-8111-111111111111';
  const walletId = '22222222-2222-4222-8222-222222222222';
  const svcUserId = '33333333-3333-4333-8333-333333333333';
  return {
    async post({ path }) {
      if (path.endsWith('/whoami')) {
        return { status: 200, body: JSON.stringify({ organizationId: orgId, userId: svcUserId, username: 'ELIXSWAP_DEV_BACKEND' }) };
      }
      if (path.endsWith('/get_user')) {
        return {
          status: 200,
          body: JSON.stringify({ user: { userId: svcUserId, userName: 'ELIXSWAP_DEV_BACKEND', organizationId: orgId, isRootUser: false } }),
        };
      }
      if (path.endsWith('/get_wallet')) {
        return { status: 200, body: JSON.stringify({ wallet: { walletId, walletName: 'DEV_WALLET', organizationId: orgId } }) };
      }
      if (path.endsWith('/list_wallet_accounts')) {
        return {
          status: 200,
          body: JSON.stringify({
            accounts: [
              { organizationId: orgId, walletId, curve: 'CURVE_SECP256K1', addressFormat: 'ADDRESS_FORMAT_ETHEREUM', address: TEST_SIGNER_ADDR },
              { organizationId: orgId, walletId, curve: 'CURVE_ED25519', addressFormat: 'ADDRESS_FORMAT_SOLANA', address: TEST_SOLANA_ADDR },
            ],
          }),
        };
      }
      if (path.endsWith('/list_policies')) {
        return { status: 200, body: JSON.stringify({ policies: [] }) };
      }
      if (path.endsWith('/get_organization_configs')) {
        return {
          status: 200,
          body: JSON.stringify({
            configs: { quorum: { threshold: params.threshold, userIds: params.rootUserIds } },
          }),
        };
      }
      return { status: 404, body: '{}' };
    },
  };
}

describe('ELIS Task 163O — Q5 Owner-Approved Policy & Boundary Hardening Suite', () => {
  let savedEmergencyRevokedEnv: string | undefined;

  beforeEach(() => {
    savedEmergencyRevokedEnv = process.env.TURNKEY_EMERGENCY_REVOKED;
    process.env.TURNKEY_EMERGENCY_REVOKED = 'false';
  });

  afterEach(() => {
    if (savedEmergencyRevokedEnv === undefined) {
      delete process.env.TURNKEY_EMERGENCY_REVOKED;
    } else {
      process.env.TURNKEY_EMERGENCY_REVOKED = savedEmergencyRevokedEnv;
    }
  });

  it('1. Exact Owner-Approved Q5 constants use exact bigint wei arithmetic with zero floating point', () => {
    assert.equal(Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI, 50_000_000_000_000_000n);
    assert.equal(Q5_APPROVED_SWAP_GAS_RESERVE_WEI, 80_000_000_000_000_000n);
    assert.equal(Q5_APPROVED_APPROVAL_CANCEL_RESERVE_WEI, 80_000_000_000_000_000n);
    assert.equal(Q5_APPROVED_ADDITIONAL_RESERVE_MARGIN_WEI, 10_000_000_000_000_000n);
    assert.equal(
      Q5_APPROVED_SWAP_GAS_RESERVE_WEI +
        Q5_APPROVED_APPROVAL_CANCEL_RESERVE_WEI +
        Q5_APPROVED_ADDITIONAL_RESERVE_MARGIN_WEI,
      Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI
    );
    assert.equal(Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI, 170_000_000_000_000_000n);
    assert.equal(
      Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI + Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
      Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI
    );
    assert.equal(Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI, 220_000_000_000_000_000n);
    assert.equal(Q5_APPROVED_MAX_FRESHNESS_SECONDS, 60);
    assert.equal(Q5_APPROVED_MAX_FRESHNESS_MS, 60_000);
    assert.equal(Q5_APPROVED_DURABLE_NONCE_DISABLED, true);
  });

  it('2. Fail-closed policy configuration rejects missing/zero maxGasLimit, maxFeePerGasWei, maxPriorityFeePerGasWei, or empty destinationAllowlist', async () => {
    const sufficientWallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 21_000n * 1_000_000_000n;
    const baseReq: KmsSigningRequest = {
      chainId: SEPOLIA_CHAIN_ID,
      to: TEST_ROUTER_ADDR,
      value: 0n,
      data: '0x',
      nonce: 0,
      gasLimit: 21_000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      observedNativeBalanceWei: sufficientWallet,
      quoteTimestampMs: Date.now(),
      simulationTimestampMs: Date.now(),
    };

    await assert.rejects(() => buildTestKmsSigner({ maxGasLimit: 0n }).signTransaction(baseReq), /maxGasLimit|policy/i);
    await assert.rejects(() => buildTestKmsSigner({ maxFeePerGasWei: 0n }).signTransaction(baseReq), /maxFeePerGasWei|policy/i);
    await assert.rejects(
      () => buildTestKmsSigner({ maxPriorityFeePerGasWei: -1n }).signTransaction(baseReq),
      /maxPriorityFeePerGasWei|policy/i
    );
    await assert.rejects(
      () => buildTestKmsSigner({ destinationAllowlist: [] }).signTransaction(baseReq),
      /destinationAllowlist|allowlist/i
    );
  });

  it('3. Native principal limit accepts exact 0.05 ETH and rejects 0.05 ETH + 1 wei', async () => {
    const signer = buildTestKmsSigner();
    const now = Date.now();
    const sufficientWallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 21_000n * 2_000_000_000n;

    const ok = await signer.signTransaction({
      chainId: SEPOLIA_CHAIN_ID,
      to: TEST_ROUTER_ADDR,
      value: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
      data: '0x',
      nonce: 1,
      gasLimit: 21_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      observedNativeBalanceWei: sufficientWallet,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    assert.ok(ok.rawTransaction.startsWith('0x02'));

    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI + 1n,
          data: '0x',
          nonce: 2,
          gasLimit: 21_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 100_000_000_000_000_000n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /principal|native|exceeds|value/i
    );
  });

  it('4. Operational gas reserve (0.17 ETH) & minimum wallet floor (0.22 ETH) enforce exact 1-wei boundaries', () => {
    const gasLimit = 21_000n;
    const maxFeePerGas = 2_000_000_000n;
    const gasCost = gasLimit * maxFeePerGas;

    // Exact 0.22 ETH floor (0.05 ETH principal + 0.17 ETH gas reserve) is valid
    const okFloor = validateQ5ReserveAndWalletFloor({
      nativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + gasCost,
      nativePrincipalWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
      gasLimit,
      maxFeePerGas,
    });
    assert.equal(okFloor.totalRequiredNativeWei, Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI);
    assert.equal(okFloor.remainingReserveWei, gasCost);

    // 0.22 ETH - 1 wei fails closed even with zero principal
    assert.throws(
      () =>
        validateQ5ReserveAndWalletFloor({
          nativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI - 1n,
          nativePrincipalWei: 0n,
          gasLimit: 21_000n,
          maxFeePerGas: 0n,
        }),
      /0\.22 ETH|220000000000000000|floor/i
    );

    // Worst-case swap gas cost > 0.08 ETH (0.08 ETH + 1 wei via 100_000n * ...) fails closed
    assert.throws(
      () =>
        validateQ5ReserveAndWalletFloor({
          nativeBalanceWei: 1_000_000_000_000_000_000n,
          nativePrincipalWei: 0n,
          gasLimit: Q5_APPROVED_SWAP_GAS_RESERVE_WEI + 1n,
          maxFeePerGas: 1n,
        }),
      /0\.08 ETH|reserve allowance/i
    );

    // Approval/cancel gas cost > 0.08 ETH also fails closed
    assert.throws(
      () =>
        validateQ5ReserveAndWalletFloor({
          nativeBalanceWei: 1_000_000_000_000_000_000n,
          nativePrincipalWei: 0n,
          gasLimit: Q5_APPROVED_APPROVAL_CANCEL_RESERVE_WEI + 1n,
          maxFeePerGas: 1n,
          isApprovalOrCancel: true,
        }),
      /0\.08 ETH|reserve allowance/i
    );
  });

  it('5. KmsSignerProvider rejects transactions when observedNativeBalanceWei breaches post-tx 0.17 ETH reserve or 0.22 ETH floor', async () => {
    const signer = buildTestKmsSigner();
    const now = Date.now();
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: '0x',
          nonce: 0,
          gasLimit: 21_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI - 1n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /reserve|floor|wallet/i
    );
  });

  it('6. Direct ERC-20 approve rejects amounts > maxApprovalAmountRaw (including MaxUint256) and accepts exact cap', async () => {
    const signer = buildTestKmsSigner();
    const now = Date.now();
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 60_000n * 2_000_000_000n;
    const exactApprove = erc20Iface.encodeFunctionData('approve', [TEST_SPENDER_ADDR, TEST_USDC_CAP_RAW]);
    const ok = await signer.signTransaction({
      chainId: SEPOLIA_CHAIN_ID,
      to: TEST_USDC_SEPOLIA,
      value: 0n,
      data: exactApprove,
      nonce: 1,
      gasLimit: 60_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      observedNativeBalanceWei: wallet,
      isApprovalOrCancel: true,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    assert.ok(ok.rawTransaction.startsWith('0x02'));

    const overApprove = erc20Iface.encodeFunctionData('approve', [TEST_SPENDER_ADDR, TEST_USDC_CAP_RAW + 1n]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_USDC_SEPOLIA,
          value: 0n,
          data: overApprove,
          nonce: 2,
          gasLimit: 60_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          isApprovalOrCancel: true,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /approval|cap|exceeds/i
    );

    const maxUintApprove = erc20Iface.encodeFunctionData('approve', [TEST_SPENDER_ADDR, ethers.MaxUint256]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_USDC_SEPOLIA,
          value: 0n,
          data: maxUintApprove,
          nonce: 3,
          gasLimit: 60_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          isApprovalOrCancel: true,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /approval|cap|exceeds|unlimited|unbounded/i
    );
  });

  it('7. Token cap scoping isolates (chainId, tokenAddress) rules and blocks unconfigured tokens', async () => {
    const unlistedToken = TEST_UNLISTED_TOKEN;
    const signer = buildTestKmsSigner({
      destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA, unlistedToken],
    });
    const now = Date.now();
    const approveUnlisted = erc20Iface.encodeFunctionData('approve', [TEST_SPENDER_ADDR, 1n]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: unlistedToken,
          value: 0n,
          data: approveUnlisted,
          nonce: 1,
          gasLimit: 60_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 60_000n * 2_000_000_000n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /token|cap|policy|unconfigured/i
    );
  });

  it('8. Unrecognized or malformed calldata fails closed instead of bypassing token-spend inspection', async () => {
    const signer = buildTestKmsSigner();
    const now = Date.now();
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 60_000n * 2_000_000_000n;
    for (const badData of ['0xdeadbeef00000000', '0x12']) {
      await assert.rejects(
        () =>
          signer.signTransaction({
            chainId: SEPOLIA_CHAIN_ID,
            to: TEST_ROUTER_ADDR,
            value: 0n,
            data: badData,
            nonce: 1,
            gasLimit: 60_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            observedNativeBalanceWei: wallet,
            quoteTimestampMs: now,
            simulationTimestampMs: now,
          }),
        /calldata|selector|malformed|unrecognized/i
      );
    }
  });

  it('9. Router calldata decoding (exactInputSingle) blocks over-cap amountIn, unauthorized recipient, or deadline > now + 60s', async () => {
    const signer = buildTestKmsSigner({ maxSlippageBps: 50 });
    const now = Date.now();
    const validDeadlineSec = Math.floor(now / 1000) + 45;
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 200_000n * 2_000_000_000n;
    const validSwap = routerIface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn: TEST_USDC_SEPOLIA,
        tokenOut: TEST_WETH_SEPOLIA,
        fee: 3000,
        recipient: TEST_SIGNER_ADDR,
        deadline: validDeadlineSec,
        amountIn: TEST_USDC_CAP_RAW,
        amountOutMinimum: 9_950n,
        sqrtPriceLimitX96: 0n,
      },
    ]);
    const ok = await signer.signTransaction({
      chainId: SEPOLIA_CHAIN_ID,
      to: TEST_ROUTER_ADDR,
      value: 0n,
      data: validSwap,
      nonce: 1,
      gasLimit: 200_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      observedNativeBalanceWei: wallet,
      quotedAmountOutRaw: 10_000n,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    assert.ok(ok.rawTransaction.startsWith('0x02'));

    const longDeadlineSwap = routerIface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn: TEST_USDC_SEPOLIA,
        tokenOut: TEST_WETH_SEPOLIA,
        fee: 3000,
        recipient: TEST_SIGNER_ADDR,
        deadline: Math.floor(now / 1000) + 120,
        amountIn: 1_000_000n,
        amountOutMinimum: 9_950n,
        sqrtPriceLimitX96: 0n,
      },
    ]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: longDeadlineSwap,
          nonce: 2,
          gasLimit: 200_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quotedAmountOutRaw: 10_000n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /deadline|freshness|exceeds/i
    );

    const hijackRecipientSwap = routerIface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn: TEST_USDC_SEPOLIA,
        tokenOut: TEST_WETH_SEPOLIA,
        fee: 3000,
        recipient: TEST_HIJACK_RECIPIENT,
        deadline: validDeadlineSec,
        amountIn: 1_000_000n,
        amountOutMinimum: 9_950n,
        sqrtPriceLimitX96: 0n,
      },
    ]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: hijackRecipientSwap,
          nonce: 3,
          gasLimit: 200_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quotedAmountOutRaw: 10_000n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /recipient|allowlist/i
    );
  });

  it('10. Permit2 approve and EIP-2612 permit enforce amount caps and 60s expiration ceiling', async () => {
    const signer = buildTestKmsSigner();
    const now = Date.now();
    const validExp = Math.floor(now / 1000) + 30;
    const tooLongExp = Math.floor(now / 1000) + 120;
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 80_000n * 2_000_000_000n;

    const overPermit2 = permit2Iface.encodeFunctionData('approve', [
      TEST_USDC_SEPOLIA,
      TEST_SPENDER_ADDR,
      TEST_USDC_CAP_RAW + 1n,
      validExp,
    ]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: overPermit2,
          nonce: 1,
          gasLimit: 80_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /approval|cap|exceeds/i
    );

    const longPermit = erc20Iface.encodeFunctionData('permit', [
      TEST_SIGNER_ADDR,
      TEST_SPENDER_ADDR,
      1_000_000n,
      tooLongExp,
      27,
      '0x' + '11'.repeat(32),
      '0x' + '22'.repeat(32),
    ]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_USDC_SEPOLIA,
          value: 0n,
          data: longPermit,
          nonce: 2,
          gasLimit: 80_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /deadline|freshness|exceeds/i
    );
  });

  it('11. Recursive multicall aggregates subcall token spends (preventing split bypass), enforces deadline <= 60s, and rejects depth > 2', async () => {
    const signer = buildTestKmsSigner({ maxSlippageBps: 50 });
    const now = Date.now();
    const validDeadlineSec = Math.floor(now / 1000) + 30;
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n;
    const halfPlusOne = TEST_USDC_CAP_RAW / 2n + 1n;
    const sub1 = routerIface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn: TEST_USDC_SEPOLIA,
        tokenOut: TEST_WETH_SEPOLIA,
        fee: 3000,
        recipient: TEST_SIGNER_ADDR,
        deadline: validDeadlineSec,
        amountIn: halfPlusOne,
        amountOutMinimum: 9_950n,
        sqrtPriceLimitX96: 0n,
      },
    ]);
    const splitMulticall = routerIface.encodeFunctionData('multicall', [validDeadlineSec, [sub1, sub1]]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: splitMulticall,
          nonce: 1,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quotedAmountOutRaw: 10_000n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /transfer|cap|exceeds|aggregate/i
    );

    const innerOk = erc20Iface.encodeFunctionData('transfer', [TEST_SIGNER_ADDR, 1_000_000n]);
    const level2 = routerIface.encodeFunctionData('multicall', [validDeadlineSec, [innerOk]]);
    const level1 = routerIface.encodeFunctionData('multicall', [validDeadlineSec, [level2]]);
    const level0Depth3 = routerIface.encodeFunctionData('multicall', [validDeadlineSec, [level1]]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: level0Depth3,
          nonce: 2,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /multicall|depth/i
    );
  });

  it('12. setApprovalForAll(..., true) is unconditionally blocked fail-closed', async () => {
    const signer = buildTestKmsSigner();
    const now = Date.now();
    const setAll = erc20Iface.encodeFunctionData('setApprovalForAll', [TEST_SPENDER_ADDR, true]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_USDC_SEPOLIA,
          value: 0n,
          data: setAll,
          nonce: 1,
          gasLimit: 60_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 60_000n * 2_000_000_000n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /setApprovalForAll|operator|blocked/i
    );
  });

  it('13. Independent EIP-1559 ceilings reject maxFeePerGas, maxPriorityFeePerGas, and gasLimit spikes', async () => {
    const signer = buildTestKmsSigner();
    const now = Date.now();
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 100_000_000_000_000_000n;

    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: '0x',
          nonce: 1,
          gasLimit: 21_000n,
          maxFeePerGas: TEST_MAX_FEE_PER_GAS_WEI + 1n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /maxFeePerGas|fee|exceeds/i
    );

    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: '0x',
          nonce: 2,
          gasLimit: 21_000n,
          maxFeePerGas: TEST_MAX_FEE_PER_GAS_WEI,
          maxPriorityFeePerGas: TEST_MAX_PRIORITY_FEE_WEI + 1n,
          observedNativeBalanceWei: wallet,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /priorityFee|maxPriorityFeePerGas|exceeds/i
    );

    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: '0x',
          nonce: 3,
          gasLimit: TEST_MAX_GAS_LIMIT + 1n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /gasLimit|gas limit|exceeds/i
    );
  });

  it('14. Bound HMAC operatorConfirmationToken rejects any mutation to nonce, gasLimit, maxFeePerGas, value, or destination', async () => {
    const signer = buildTestKmsSigner({ requireSingleUseConfirmationToken: true });
    const now = Date.now();
    const authorizationId = 'auth-q5-intent-binding-1';
    const calldataHash = ethers.keccak256('0x');
    const token = issueBoundOperatorConfirmationToken(
      {
        chainId: SEPOLIA_CHAIN_ID,
        signerAddress: TEST_SIGNER_ADDR,
        to: TEST_ROUTER_ADDR,
        valueWei: 1_000_000_000_000_000n,
        calldataHash,
        nonce: 7,
        gasLimit: 21_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        keyId: 'test-kms-q5-key',
        authorizationId,
      },
      { hmacSecret: TEST_HMAC_SECRET, nowMs: now, ttlMs: 30_000 }
    );

    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 10_000_000_000_000_000n;
    await assert.rejects(
      () =>
        signer.signTransaction(
          {
            chainId: SEPOLIA_CHAIN_ID,
            to: TEST_ROUTER_ADDR,
            value: 1_000_000_000_000_000n,
            data: '0x',
            nonce: 8,
            gasLimit: 21_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            observedNativeBalanceWei: wallet,
            authorizationId,
            quoteTimestampMs: now,
            simulationTimestampMs: now,
          },
          token
        ),
      /intent|signature|token|mismatch/i
    );

    await assert.rejects(
      () =>
        signer.signTransaction(
          {
            chainId: SEPOLIA_CHAIN_ID,
            to: TEST_ROUTER_ADDR,
            value: 1_000_000_000_000_000n,
            data: '0x',
            nonce: 7,
            gasLimit: 22_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            observedNativeBalanceWei: wallet,
            authorizationId,
            quoteTimestampMs: now,
            simulationTimestampMs: now,
          },
          token
        ),
      /intent|signature|token|mismatch/i
    );

    const signed = await signer.signTransaction(
      {
        chainId: SEPOLIA_CHAIN_ID,
        to: TEST_ROUTER_ADDR,
        value: 1_000_000_000_000_000n,
        data: '0x',
        nonce: 7,
        gasLimit: 21_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        observedNativeBalanceWei: wallet,
        authorizationId,
        quoteTimestampMs: now,
        simulationTimestampMs: now,
      },
      token
    );
    assert.ok(signed.rawTransaction.startsWith('0x02'));
  });

  it('15. Concurrent Promise.all replay race on single-use operatorConfirmationToken allows at most ONE winner', async () => {
    const signer = buildTestKmsSigner({ requireSingleUseConfirmationToken: true });
    const now = Date.now();
    const authorizationId = 'auth-q5-concurrent-race-1';
    const token = issueBoundOperatorConfirmationToken(
      {
        chainId: SEPOLIA_CHAIN_ID,
        signerAddress: TEST_SIGNER_ADDR,
        to: TEST_ROUTER_ADDR,
        valueWei: 0n,
        calldataHash: ethers.keccak256('0x'),
        nonce: 9,
        gasLimit: 21_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        keyId: 'test-kms-q5-key',
        authorizationId,
      },
      { hmacSecret: TEST_HMAC_SECRET, nowMs: now, ttlMs: 30_000 }
    );

    const baseReq: KmsSigningRequest = {
      chainId: SEPOLIA_CHAIN_ID,
      to: TEST_ROUTER_ADDR,
      value: 0n,
      data: '0x',
      nonce: 9,
      gasLimit: 21_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      observedNativeBalanceWei: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 21_000n * 2_000_000_000n,
      authorizationId,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    };

    const settled = await Promise.allSettled([signer.signTransaction(baseReq, token), signer.signTransaction(baseReq, token)]);
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0].reason), /replay|already consumed|single-use|used/i);

    const registry = new SingleUseConfirmationTokenRegistry();
    const expectedIntent = {
      chainId: SEPOLIA_CHAIN_ID,
      signerAddress: TEST_SIGNER_ADDR,
      to: TEST_ROUTER_ADDR,
      valueWei: 0n,
      calldataHash: ethers.keccak256('0x'),
      nonce: 10,
      gasLimit: 21_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      authorizationId: 'auth-race-direct',
    };
    const digestHex = computeTransactionIntentHash(expectedIntent);
    assert.ok(digestHex.startsWith('0x') && digestHex.length === 66);

    const t2 = issueBoundOperatorConfirmationToken(expectedIntent, {
      hmacSecret: TEST_HMAC_SECRET,
      nowMs: now,
      ttlMs: 30_000,
    });
    registry.consumeAndVerify({ rawToken: t2, expectedIntent, hmacSecret: TEST_HMAC_SECRET, nowMs: now });
    assert.throws(() => {
      registry.consumeAndVerify({ rawToken: t2, expectedIntent, hmacSecret: TEST_HMAC_SECRET, nowMs: now });
    }, /replay|consumed|used/i);
  });

  it('16. End-to-end 60s quote freshness & future-dated timestamp rejection across KmsSignerProvider, economicSafetyValidator, and PreBroadcastReadinessAuditor', async () => {
    const now = 1_700_000_000_000;
    const signer = buildTestKmsSigner();

    const exact60 = validateQuoteFreshnessEconomics(now - 60_000, now);
    assert.equal(exact60.freshnessState, 'EXPIRING_SOON');
    assert.throws(() => validateQuoteFreshnessEconomics(now - 60_001, now), /exceeds|fresh/i);
    assert.throws(() => validateQuoteFreshnessEconomics(now + 1, now), /future/i);
    assert.throws(() => validateQuoteFreshnessEconomics(now - 10_000, now, 60_001), /exceeds|60000|ceiling/i);

    const blockSec = 1_700_000_000;
    assert.equal(validateQuoteTimestamp(blockSec - 60, blockSec, 60).valid, true);
    assert.equal(validateQuoteTimestamp(blockSec - 61, blockSec, 60).valid, false);
    assert.equal(validateQuoteTimestamp(blockSec + 1, blockSec, 60).valid, false);
    assert.equal(validateQuoteTimestamp(blockSec - 10, blockSec, 61).valid, false);

    const realNow = Date.now();
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 21_000n * 2_000_000_000n;
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: '0x',
          nonce: 1,
          gasLimit: 21_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quoteTimestampMs: realNow - 61_000,
          simulationTimestampMs: realNow,
        }),
      /freshness|quote|expired/i
    );
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: '0x',
          nonce: 2,
          gasLimit: 21_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quoteTimestampMs: realNow,
          simulationTimestampMs: realNow + 5_000,
        }),
      /future|simulation|timestamp/i
    );
  });

  it('17. BroadcastAuthorizationGate enforces 60s quote + simulation TTL, intent binding, validityMs <= 60s, and single-use replay protection', async () => {
    const now = Date.now();
    const baseIssue = {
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
      routeId: 'across-sepolia-arb',
      calldata: '0x1234',
      simulationStatus: 'SUCCESS' as const,
      simulationClassification: 'SIMULATION_PASS' as const,
      gasReadiness: 'READY' as const,
      balanceReadiness: 'SUFFICIENT' as const,
      allowanceReadiness: 'SUFFICIENT' as const,
      authorizedBy: 'operator-q5-test',
      simulationTimestamp: now,
      nonce: 4,
      gasLimit: 120_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    };

    const authMissingSim = { ...BroadcastAuthorizationGate.issueAuthorization(baseIssue), simulationTimestamp: 0 };
    assert.throws(
      () => BroadcastAuthorizationGate.verifyAuthorization(authMissingSim, {
        sourceChainId: SEPOLIA_CHAIN_ID,
        destinationChainId: 421614,
        signerAddress: TEST_SIGNER_ADDR,
        recipientAddress: TEST_SIGNER_ADDR,
        sourceToken: TEST_USDC_SEPOLIA,
        destinationToken: TEST_USDC_SEPOLIA,
        sourceSpokePool: TEST_ROUTER_ADDR,
        inputAmountRaw: '1000000',
        calldata: '0x1234',
        currentChainTimestamp: Math.floor(authMissingSim.authorizedAt / 1000),
        currentTimeMs: authMissingSim.authorizedAt,
        nonce: 4,
        gasLimit: 120_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
      }),
      /simulationTimestamp|missing|simulation/i
    );
    assert.throws(
      () => BroadcastAuthorizationGate.issueAuthorization({ ...baseIssue, validityMs: 60_001 }),
      /validityMs|60|ceiling/i
    );

    const auth = BroadcastAuthorizationGate.issueAuthorization(baseIssue);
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
      nonce: 4,
      gasLimit: 120_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    };
    const exec1 = await BroadcastAuthorizationGate.executeWithGate(auth, execCtx, async () => '0xtxhash');
    assert.equal(exec1, '0xtxhash');
    await assert.rejects(
      () => BroadcastAuthorizationGate.executeWithGate(auth, execCtx, async () => '0xtxhash2'),
      /consumed|replay/i
    );
  });

  it('18. TURNKEY_EMERGENCY_REVOKED fail-closed kill switch only clears on explicit "false"', () => {
    for (const badVal of [undefined, '', '   ', 'true', 'TRUE', '1', 'yes', 'revoked']) {
      const res = evaluateTurnkeyEmergencyRevocation(
        badVal === undefined ? {} : { TURNKEY_EMERGENCY_REVOKED: badVal }
      );
      assert.equal(res.revoked, true, `Must treat "${String(badVal)}" as fail-closed revoked`);
    }
    const cleared = evaluateTurnkeyEmergencyRevocation({ TURNKEY_EMERGENCY_REVOKED: 'false' });
    assert.equal(cleared.revoked, false);
  });

  it('19. ControlledKmsEthersSigner enforces TURNKEY_EMERGENCY_REVOKED fail-closed BEFORE KmsSignerProvider dispatch', async () => {
    const innerSigner = buildTestKmsSigner();
    const dummyProvider = {
      getNetwork: async () => ({ chainId: BigInt(SEPOLIA_CHAIN_ID) }),
      getBalance: async () => Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 10n ** 17n,
      getTransactionCount: async () => 1,
      getFeeData: async () => ({ maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }),
      estimateGas: async () => 21_000n,
      call: async () => '0x',
    } as unknown as ethers.Provider;

    const origEnv = process.env.TURNKEY_EMERGENCY_REVOKED;
    try {
      process.env.TURNKEY_EMERGENCY_REVOKED = 'true';
      const controlled = new ControlledKmsEthersSigner({
        kmsSigner: innerSigner,
        provider: dummyProvider,
      });
      await assert.rejects(
        () =>
          controlled.signTransaction({
            chainId: SEPOLIA_CHAIN_ID,
            to: TEST_ROUTER_ADDR,
            value: 0n,
            data: '0x',
            nonce: 1,
            gasLimit: 21_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        /revoked|TURNKEY_EMERGENCY_REVOKED|kill/i
      );
    } finally {
      if (origEnv === undefined) delete process.env.TURNKEY_EMERGENCY_REVOKED;
      else process.env.TURNKEY_EMERGENCY_REVOKED = origEnv;
    }
  });

  it('20. TurnkeyDualChainCoordinator enforces Model B 2-of-3 quorum & emergency revocation in evaluateSigningAuthorization', async () => {
    const pair = await generateEphemeralP256HexPair();
    const baseCfg = {
      organizationId: '11111111-1111-4111-8111-111111111111',
      walletId: '22222222-2222-4222-8222-222222222222',
      serviceUserId: '33333333-3333-4333-8333-333333333333',
      apiPublicKey: pair.compressedPublicKeyHex,
      apiPrivateKey: pair.privateKeyHex,
    };

    const client1of3 = await TurnkeyReadOnlyClient.create(
      baseCfg,
      createOfflineTurnkeyTransport({ threshold: 1, rootUserIds: ['u1', 'u2', 'u3'] })
    );
    const coord1of3 = new TurnkeyDualChainCoordinator({
      client: client1of3,
      environment: 'TESTNET',
      runtimeEnv: { ELIS_RUNTIME_ENV: 'DEVELOPMENT', NODE_ENV: 'test', TURNKEY_EMERGENCY_REVOKED: 'false' },
    });
    await coord1of3.verifyDevelopmentWalletIdentity({ checkPolicies: false, enforceCanonicalDevIdentifiers: false });
    const deniedSmallThreshold = coord1of3.evaluateSigningAuthorization('EVM', { TURNKEY_EMERGENCY_REVOKED: 'false' });
    assert.equal(deniedSmallThreshold.authorized, false);
    assert.ok(deniedSmallThreshold.reasonCodes.includes('TURNKEY_MODEL_B_QUORUM_NOT_MET'));

    const client2of3 = await TurnkeyReadOnlyClient.create(
      baseCfg,
      createOfflineTurnkeyTransport({ threshold: 2, rootUserIds: ['u1', 'u2', 'u3'] })
    );
    const coord2of3Revoked = new TurnkeyDualChainCoordinator({
      client: client2of3,
      environment: 'TESTNET',
      runtimeEnv: { ELIS_RUNTIME_ENV: 'DEVELOPMENT', NODE_ENV: 'test', TURNKEY_EMERGENCY_REVOKED: 'true' },
    });
    await coord2of3Revoked.verifyDevelopmentWalletIdentity({ checkPolicies: false, enforceCanonicalDevIdentifiers: false });
    const revokedDenial = coord2of3Revoked.evaluateSigningAuthorization('EVM', { TURNKEY_EMERGENCY_REVOKED: 'true' });
    assert.equal(revokedDenial.authorized, false);
    assert.ok(revokedDenial.reasonCodes.includes('TURNKEY_EMERGENCY_REVOKED_ACTIVE'));
    assert.equal(revokedDenial.evaluatedPrerequisites.modelBQuorumVerified, true);
    assert.equal(revokedDenial.evaluatedPrerequisites.emergencyRevocationCleared, false);
  });

  it('21. SemanticEquivalenceValidator.validateGasSemantics fails closed when maxGasLimitCeiling is missing or <= 0', () => {
    assert.throws(
      () => validateGasSemantics(120_000n, 2_000_000_000n, 1_000_000_000n, undefined, 100_000n, 0n),
      /ceiling|maxGasLimitCeiling|positive/i
    );
    assert.throws(
      () => validateGasSemantics(120_000n, 2_000_000_000n, 1_000_000_000n, undefined, 100_000n, undefined),
      /ceiling|maxGasLimitCeiling|positive/i
    );
    validateGasSemantics(120_000n, 2_000_000_000n, 1_000_000_000n, undefined, 100_000n, TEST_MAX_GAS_LIMIT);
  });

  it('22. EVMExecutionAdapter.calculateSafeGasLimit fails closed without silent 30,000,000n fallback', () => {
    const adapter = new EVMExecutionAdapter();
    assert.throws(
      () => adapter.calculateSafeGasLimit(100_000n, 'sepolia'),
      (err: unknown) => err instanceof GasLimitOverflowError && /UNCONFIGURED_MAX_GAS_CEILING/.test(err.message)
    );
    assert.equal(adapter.calculateSafeGasLimit(100_000n, 'sepolia', TEST_MAX_GAS_LIMIT), 120_000n);
  });

  it('23. DexCanaryExecutionEngine enforces Q5 0.05 ETH principal ceiling and >= 0.22 ETH wallet floor (0.17 ETH reserve)', () => {
    const engine = new DexCanaryExecutionEngine();
    const baseQuote: any = {
      amountOut: 100_000_000n,
      expectedAmountOut: 100_000_000n,
      minimumAmountOut: 99_500_000n,
      quoteTimestamp: Date.now(),
    };
    const tokenIn: any = { symbol: 'ETH', address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', decimals: 18 };
    const tokenOut: any = { symbol: 'USDC', address: TEST_USDC_SEPOLIA, decimals: 6 };
    const network: any = { id: 'arbitrum', numericChainId: 42161, capabilityLevel: 'FULL' };
    const dex: any = {
      id: 'arbitrum:uniswap-v3',
      routerAddress: TEST_ROUTER_ADDR,
      factoryAddress: TEST_SPENDER_ADDR,
      poolAddress: TEST_ROUTER_ADDR,
    };
    const executionPlan: any = {
      planHash: '0x' + 'aa'.repeat(32),
      semanticHash: '0x' + 'bb'.repeat(32),
    };
    const txPayload: any = {
      to: TEST_ROUTER_ADDR,
      value: (Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI + 1n).toString(),
      data: '0x1234',
      gasLimit: 180_000n,
      semanticHash: '0x' + 'bb'.repeat(32),
      deadline: Math.floor(Date.now() / 1000) + 60,
    };
    const commonConfig: any = {
      networkId: 'arbitrum',
      dexId: 'arbitrum:uniswap-v3',
      tokenInSymbol: 'ETH',
      tokenOutSymbol: 'USDC',
      amountInRaw: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI + 1n,
      slippageBps: 50,
      recipientAddress: TEST_SIGNER_ADDR,
      userAddress: TEST_SIGNER_ADDR,
      userTokenBalance: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI + 1n,
      userNativeBalance: 500_000_000_000_000_000n,
      maxGasCeiling: TEST_MAX_GAS_LIMIT,
      liveOnchainAuthorized: true,
    };

    const overPrincipal = engine.evaluatePreBroadcastGate({
      config: commonConfig,
      network,
      dex,
      quote: baseQuote,
      txPayload,
      executionPlan,
      tokenIn,
      tokenOut,
      freshness: { isFresh: true },
      ethCallPassed: true,
      ethEstimateGasPassed: true,
      derivedSignerAddress: TEST_SIGNER_ADDR,
      userTokenBal: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI + 1n,
      userNativeBal: 500_000_000_000_000_000n,
      gasReserveMin: Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
      userAddr: TEST_SIGNER_ADDR,
      recipientAddr: TEST_SIGNER_ADDR,
    });
    assert.equal(overPrincipal.allGatesPassed, false);
    assert.ok(overPrincipal.blockingReasons.some((r) => /0\.05 ETH|principal/i.test(r)));

    const lowFloor = engine.evaluatePreBroadcastGate({
      config: {
        ...commonConfig,
        amountInRaw: 10_000_000_000_000_000n,
        userTokenBalance: 10_000_000_000_000_000n,
        userNativeBalance: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI - 1n,
      },
      network,
      dex,
      quote: baseQuote,
      txPayload: { ...txPayload, value: '10000000000000000' },
      executionPlan,
      tokenIn,
      tokenOut,
      freshness: { isFresh: true },
      ethCallPassed: true,
      ethEstimateGasPassed: true,
      derivedSignerAddress: TEST_SIGNER_ADDR,
      userTokenBal: 10_000_000_000_000_000n,
      userNativeBal: Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI - 1n,
      gasReserveMin: Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
      userAddr: TEST_SIGNER_ADDR,
      recipientAddr: TEST_SIGNER_ADDR,
    });
    assert.equal(lowFloor.allGatesPassed, false);
    assert.ok(lowFloor.blockingReasons.some((r) => /floor|reserve|0\.22 ETH|0\.17 ETH/i.test(r)));
  });

  it('24. Across depositV3 calldata inspection enforces token cap, depositor/recipient binding, and <= 60s fillDeadline', async () => {
    const signer = buildTestKmsSigner({ maxSlippageBps: 150 });
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n;
    const goodDeposit = acrossIface.encodeFunctionData('depositV3', [
      TEST_SIGNER_ADDR,
      TEST_SIGNER_ADDR,
      TEST_USDC_SEPOLIA,
      TEST_USDC_SEPOLIA,
      10_000_000n,
      9_900_000n,
      421614,
      ethers.ZeroAddress,
      nowSec,
      nowSec + 60,
      0,
      '0x',
    ]);
    const ok = await signer.signTransaction({
      chainId: SEPOLIA_CHAIN_ID,
      to: TEST_ROUTER_ADDR,
      value: 0n,
      data: goodDeposit,
      nonce: 1,
      gasLimit: 250_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      observedNativeBalanceWei: wallet,
      quotedAmountOutRaw: 10_000_000n,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    assert.ok(ok.rawTransaction.startsWith('0x02'));

    const badDepositDeadline = acrossIface.encodeFunctionData('depositV3', [
      TEST_SIGNER_ADDR,
      TEST_SIGNER_ADDR,
      TEST_USDC_SEPOLIA,
      TEST_USDC_SEPOLIA,
      10_000_000n,
      9_900_000n,
      421614,
      ethers.ZeroAddress,
      nowSec,
      nowSec + 1800,
      0,
      '0x',
    ]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: badDepositDeadline,
          nonce: 2,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quotedAmountOutRaw: 10_000_000n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
        }),
      /fillDeadline|deadline|freshness|exceeds/i
    );
  });

  it('25. Task 164I fail-closed: undefined/null/zero/negative/malformed maxSlippageBps rejects swaps before signing without invoking delegate', async () => {
    const now = Date.now();
    const validDeadlineSec = Math.floor(now / 1000) + 45;
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n;
    const swapCalldata = routerIface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn: TEST_USDC_SEPOLIA,
        tokenOut: TEST_WETH_SEPOLIA,
        fee: 3000,
        recipient: TEST_SIGNER_ADDR,
        deadline: validDeadlineSec,
        amountIn: 10_000_000n,
        amountOutMinimum: 1n,
        sqrtPriceLimitX96: 0n,
      },
    ]);
    const multicallSwap = routerIface.encodeFunctionData('multicall', [validDeadlineSec, [swapCalldata]]);
    const acrossDeposit = acrossIface.encodeFunctionData('depositV3', [
      TEST_SIGNER_ADDR,
      TEST_SIGNER_ADDR,
      TEST_USDC_SEPOLIA,
      TEST_USDC_SEPOLIA,
      10_000_000n,
      1n,
      421614,
      ethers.ZeroAddress,
      Math.floor(now / 1000),
      validDeadlineSec,
      0,
      '0x',
    ]);

    const invalidSlippageValues: unknown[] = [undefined, null, 0, -1, 10000, 15000, Number.NaN, Number.POSITIVE_INFINITY, 50.5, '50'];

    for (const invalidVal of invalidSlippageValues) {
      let delegateCalls = 0;
      const signer = new KmsSignerProvider({
        environment: 'TESTNET',
        keyId: 'task-164i-invalid-slippage',
        providerType: 'TURNKEY_KMS',
        policy: {
          allowedChainIds: [SEPOLIA_CHAIN_ID],
          destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA, TEST_WETH_SEPOLIA],
          maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
          maxGasLimit: TEST_MAX_GAS_LIMIT,
          maxFeePerGasWei: TEST_MAX_FEE_PER_GAS_WEI,
          maxPriorityFeePerGasWei: TEST_MAX_PRIORITY_FEE_WEI,
          requireOperatorConfirmation: false,
          allowUnboundedApprovals: false,
          requireExplicitTxParameters: true,
          enforceApprovedQ5ReserveBounds: true,
          requireSingleUseConfirmationToken: false,
          confirmationTokenHmacSecret: TEST_HMAC_SECRET,
          maxSlippageBps: invalidVal as any,
          tokenCapPolicies: {
            [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_USDC_SEPOLIA)]: {
              chainId: SEPOLIA_CHAIN_ID,
              tokenAddress: TEST_USDC_SEPOLIA.toLowerCase(),
              decimals: 6,
              maxTransferAmountRaw: TEST_USDC_CAP_RAW,
              maxApprovalAmountRaw: TEST_USDC_CAP_RAW,
            },
          },
        },
        addressResolver: async () => TEST_SIGNER_ADDR,
        signatureDelegate: async (digest: Uint8Array) => {
          delegateCalls += 1;
          const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
          return { r: sig.r, s: sig.s, v: sig.v };
        },
      });

      for (const calldata of [swapCalldata, multicallSwap, acrossDeposit]) {
        await assert.rejects(
          () =>
            signer.signTransaction({
              chainId: SEPOLIA_CHAIN_ID,
              to: TEST_ROUTER_ADDR,
              value: 0n,
              data: calldata,
              nonce: 1,
              gasLimit: 250_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              observedNativeBalanceWei: wallet,
              quotedAmountOutRaw: 10_000_000n,
              quoteTimestampMs: now,
              simulationTimestampMs: now,
              currentTimestampMs: now,
            }),
          /maxSlippageBps|slippage/i,
          `Expected fail-closed rejection for maxSlippageBps=${String(invalidVal)}`
        );
      }

      if (invalidVal !== undefined) {
        await assert.rejects(
          () =>
            signer.signTransaction({
              chainId: SEPOLIA_CHAIN_ID,
              to: TEST_ROUTER_ADDR,
              value: 0n,
              data: '0x',
              nonce: 2,
              gasLimit: 21_000n,
              maxFeePerGas: 2_000_000_000n,
              maxPriorityFeePerGas: 1_000_000_000n,
              observedNativeBalanceWei: wallet,
              quoteTimestampMs: now,
              simulationTimestampMs: now,
              currentTimestampMs: now,
            }),
          /maxSlippageBps|slippage/i,
          `Expected non-swap tx to also reject malformed maxSlippageBps=${String(invalidVal)}`
        );
      }
      assert.strictEqual(delegateCalls, 0, `Delegate must never be called for invalid maxSlippageBps=${String(invalidVal)}`);
    }

    assert.throws(
      () =>
        new KmsSignerProvider({
          environment: 'TESTNET',
          keyId: 'task-164i-missing-policy',
          providerType: 'TURNKEY_KMS',
          policy: null as any,
          addressResolver: async () => TEST_SIGNER_ADDR,
          signatureDelegate: async () => {
            throw new Error('Must not reach signatureDelegate');
          },
        }),
      /policy/i
    );
  });

  it('26. Task 164I fail-closed: omitted/invalid quotedAmountOutRaw and request.slippageBps > policy.maxSlippageBps cannot bypass slippage floor', async () => {
    const now = Date.now();
    const validDeadlineSec = Math.floor(now / 1000) + 45;
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n;
    let delegateCalls = 0;

    const signer = new KmsSignerProvider({
      environment: 'TESTNET',
      keyId: 'task-164i-quote-required',
      providerType: 'TURNKEY_KMS',
      policy: {
        allowedChainIds: [SEPOLIA_CHAIN_ID],
        destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA, TEST_WETH_SEPOLIA],
        maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
        maxGasLimit: TEST_MAX_GAS_LIMIT,
        maxFeePerGasWei: TEST_MAX_FEE_PER_GAS_WEI,
        maxPriorityFeePerGasWei: TEST_MAX_PRIORITY_FEE_WEI,
        requireOperatorConfirmation: false,
        allowUnboundedApprovals: false,
        requireExplicitTxParameters: true,
        enforceApprovedQ5ReserveBounds: true,
        requireSingleUseConfirmationToken: false,
        confirmationTokenHmacSecret: TEST_HMAC_SECRET,
        maxSlippageBps: 50,
        tokenCapPolicies: {
          [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_USDC_SEPOLIA)]: {
            chainId: SEPOLIA_CHAIN_ID,
            tokenAddress: TEST_USDC_SEPOLIA.toLowerCase(),
            decimals: 6,
            maxTransferAmountRaw: TEST_USDC_CAP_RAW,
            maxApprovalAmountRaw: TEST_USDC_CAP_RAW,
          },
        },
      },
      addressResolver: async () => TEST_SIGNER_ADDR,
      signatureDelegate: async (digest: Uint8Array) => {
        delegateCalls += 1;
        const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
        return { r: sig.r, s: sig.s, v: sig.v };
      },
    });

    const dustMinSwap = routerIface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn: TEST_USDC_SEPOLIA,
        tokenOut: TEST_WETH_SEPOLIA,
        fee: 3000,
        recipient: TEST_SIGNER_ADDR,
        deadline: validDeadlineSec,
        amountIn: 10_000_000n,
        amountOutMinimum: 1n,
        sqrtPriceLimitX96: 0n,
      },
    ]);

    for (const badQuote of [undefined, 0n, -1n] as const) {
      await assert.rejects(
        () =>
          signer.signTransaction({
            chainId: SEPOLIA_CHAIN_ID,
            to: TEST_ROUTER_ADDR,
            value: 0n,
            data: dustMinSwap,
            nonce: 1,
            gasLimit: 250_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
            observedNativeBalanceWei: wallet,
            quotedAmountOutRaw: badQuote as any,
            quoteTimestampMs: now,
            simulationTimestampMs: now,
            currentTimestampMs: now,
          }),
        /quotedAmountOutRaw/i
      );
    }

    const validBoundarySwap = routerIface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn: TEST_USDC_SEPOLIA,
        tokenOut: TEST_WETH_SEPOLIA,
        fee: 3000,
        recipient: TEST_SIGNER_ADDR,
        deadline: validDeadlineSec,
        amountIn: 10_000_000n,
        amountOutMinimum: 9_950_000n,
        sqrtPriceLimitX96: 0n,
      },
    ]);

    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: validBoundarySwap,
          nonce: 2,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quotedAmountOutRaw: 10_000_000n,
          slippageBps: 100,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
          currentTimestampMs: now,
        }),
      /slippageBps.*exceeds|maxSlippageBps/i
    );

    const underFloorSwap = routerIface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn: TEST_USDC_SEPOLIA,
        tokenOut: TEST_WETH_SEPOLIA,
        fee: 3000,
        recipient: TEST_SIGNER_ADDR,
        deadline: validDeadlineSec,
        amountIn: 10_000_000n,
        amountOutMinimum: 9_949_999n,
        sqrtPriceLimitX96: 0n,
      },
    ]);
    await assert.rejects(
      () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: underFloorSwap,
          nonce: 3,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quotedAmountOutRaw: 10_000_000n,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
          currentTimestampMs: now,
        }),
      /maxSlippageBps|minimum output/i
    );

    assert.strictEqual(delegateCalls, 0);

    const ok = await signer.signTransaction({
      chainId: SEPOLIA_CHAIN_ID,
      to: TEST_ROUTER_ADDR,
      value: 0n,
      data: validBoundarySwap,
      nonce: 4,
      gasLimit: 250_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      observedNativeBalanceWei: wallet,
      quotedAmountOutRaw: 10_000_000n,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
      currentTimestampMs: now,
    });
    assert.ok(ok.rawTransaction.startsWith('0x02'));
    assert.strictEqual(delegateCalls, 1);
  });

  it('27. Task 164I alternate caller boundary: ControlledKmsEthersSigner blocks swap without policy/quote before broadcast or token delegate', async () => {
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const validDeadlineSec = nowSec + 45;
    const walletBalance = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n;
    const readProvider = {
      getBalance: async () => walletBalance,
      getBlock: async () => ({ timestamp: nowSec }),
    };
    let broadcastCalls = 0;
    const broadcastProvider = {
      getNetwork: async () => ({ chainId: BigInt(SEPOLIA_CHAIN_ID) }),
      getTransactionCount: async () => 1,
      estimateGas: async () => 200_000n,
      getFeeData: async () => ({ maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }),
      broadcastTransaction: async (rawTx: string) => {
        broadcastCalls += 1;
        return { hash: ethers.keccak256(rawTx), wait: async () => ({ status: 1 }) };
      },
    } as any;

    const depositCalldata = acrossIface.encodeFunctionData('depositV3', [
      TEST_SIGNER_ADDR,
      TEST_SIGNER_ADDR,
      TEST_USDC_SEPOLIA,
      TEST_USDC_SEPOLIA,
      10_000_000n,
      9_900_000n,
      421614,
      ethers.ZeroAddress,
      nowSec,
      validDeadlineSec,
      0,
      '0x',
    ]);

    let delegateCalls = 0;
    let tokenProviderCalls = 0;
    const noSlippageKms = new KmsSignerProvider({
      environment: 'TESTNET',
      keyId: 'task-164i-alt-caller-no-slippage',
      providerType: 'TURNKEY_KMS',
      policy: {
        allowedChainIds: [SEPOLIA_CHAIN_ID],
        destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA],
        maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
        maxGasLimit: TEST_MAX_GAS_LIMIT,
        maxFeePerGasWei: TEST_MAX_FEE_PER_GAS_WEI,
        maxPriorityFeePerGasWei: TEST_MAX_PRIORITY_FEE_WEI,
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
            maxTransferAmountRaw: TEST_USDC_CAP_RAW,
            maxApprovalAmountRaw: TEST_USDC_CAP_RAW,
          },
        },
      },
      addressResolver: async () => TEST_SIGNER_ADDR,
      signatureDelegate: async (digest: Uint8Array) => {
        delegateCalls += 1;
        const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
        return { r: sig.r, s: sig.s, v: sig.v };
      },
    });

    const unconfiguredAltSigner = new ControlledKmsEthersSigner({
      kmsSigner: noSlippageKms,
      provider: broadcastProvider,
      readProvider,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
      quotedAmountOutRaw: 10_000_000n,
      operatorConfirmationTokenProvider: () => {
        tokenProviderCalls += 1;
        return undefined;
      },
    });

    await assert.rejects(
      () =>
        unconfiguredAltSigner.sendTransaction({
          to: TEST_ROUTER_ADDR,
          data: depositCalldata,
          value: 0n,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        }),
      /maxSlippageBps|slippage/i
    );
    assert.strictEqual(delegateCalls, 0);
    assert.strictEqual(broadcastCalls, 0);
    assert.strictEqual(tokenProviderCalls, 0);

    const withSlippageKms = buildTestKmsSigner({
      maxSlippageBps: 150,
      requireOperatorConfirmation: true,
      requireSingleUseConfirmationToken: true,
    });
    const noQuoteAltSigner = new ControlledKmsEthersSigner({
      kmsSigner: withSlippageKms,
      provider: broadcastProvider,
      readProvider,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
      operatorConfirmationTokenProvider: () => {
        tokenProviderCalls += 1;
        return undefined;
      },
    });
    await assert.rejects(
      () =>
        noQuoteAltSigner.sendTransaction({
          to: TEST_ROUTER_ADDR,
          data: depositCalldata,
          value: 0n,
          gasLimit: 250_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        }),
      /quotedAmountOutRaw/i
    );
    assert.strictEqual(broadcastCalls, 0);
    assert.strictEqual(tokenProviderCalls, 0);

    const validAltSigner = new ControlledKmsEthersSigner({
      kmsSigner: withSlippageKms,
      provider: broadcastProvider,
      readProvider,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
      quotedAmountOutRaw: 10_000_000n,
      expectedMinimumAmountOutRaw: 9_900_000n,
      operatorConfirmationTokenProvider: (ctx) =>
        issueBoundOperatorConfirmationToken(
          {
            chainId: ctx.chainId,
            signerAddress: ctx.signerAddress,
            to: ctx.to,
            valueWei: ctx.value,
            calldataHash: ctx.calldataHash,
            nonce: ctx.nonce,
            gasLimit: ctx.gasLimit,
            maxFeePerGas: ctx.maxFeePerGas,
            maxPriorityFeePerGas: ctx.maxPriorityFeePerGas,
            keyId: withSlippageKms.keyId,
            authorizationId: ctx.authorizationId,
          },
          { hmacSecret: TEST_HMAC_SECRET, nowMs: now }
        ),
    });

    const txResp = await validAltSigner.sendTransaction({
      to: TEST_ROUTER_ADDR,
      data: depositCalldata,
      value: 0n,
      gasLimit: 250_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    });
    assert.ok(txResp.hash.startsWith('0x'));
    assert.strictEqual(broadcastCalls, 1);
  });

  it('28. Task 164I preserves all five owner-approved Q5 constants unchanged', () => {
    assert.strictEqual(Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI, 50_000_000_000_000_000n);
    assert.strictEqual(Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI, 170_000_000_000_000_000n);
    assert.strictEqual(Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI, 220_000_000_000_000_000n);
    assert.strictEqual(Q5_APPROVED_MAX_FRESHNESS_SECONDS, 60);
    assert.strictEqual(Q5_APPROVED_MAX_FRESHNESS_MS, 60_000);
    assert.strictEqual(Q5_APPROVED_DURABLE_NONCE_DISABLED, true);
  });

  it('29. Task 164K (L-164J-1): BroadcastAuthorization + SQLiteSingleUseReplayStore enforces quote/minOut parity and preserves unconsumed state on rejection', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-164k-auth-'));
    const replayStore = new SQLiteSingleUseReplayStore(path.join(tmpDir, 'replay.sqlite'));
    try {
      const now = Date.now();
      const nowSec = Math.floor(now / 1000);
      const validDeadlineSec = nowSec + 45;
      const walletBalance = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n;
      const probes = {
        getNetwork: 0,
        getTransactionCount: 0,
        estimateGas: 0,
        getFeeData: 0,
        getBalance: 0,
        tokenProvider: 0,
        delegate: 0,
        broadcast: 0,
      };

      const readProvider = {
        getBalance: async () => {
          probes.getBalance += 1;
          return walletBalance;
        },
        getBlock: async () => ({ timestamp: nowSec }),
      };
      const broadcastProvider = {
        getNetwork: async () => {
          probes.getNetwork += 1;
          return { chainId: BigInt(SEPOLIA_CHAIN_ID) };
        },
        getTransactionCount: async () => {
          probes.getTransactionCount += 1;
          return 1;
        },
        estimateGas: async () => {
          probes.estimateGas += 1;
          return 200_000n;
        },
        getFeeData: async () => {
          probes.getFeeData += 1;
          return { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
        },
        broadcastTransaction: async (rawTx: string) => {
          probes.broadcast += 1;
          return { hash: ethers.keccak256(rawTx), wait: async () => ({ status: 1 }) };
        },
      } as any;

      const depositCalldata = acrossIface.encodeFunctionData('depositV3', [
        TEST_SIGNER_ADDR,
        TEST_SIGNER_ADDR,
        TEST_USDC_SEPOLIA,
        TEST_USDC_SEPOLIA,
        10_000_000n,
        9_900_000n,
        421614,
        ethers.ZeroAddress,
        nowSec,
        validDeadlineSec,
        0,
        '0x',
      ]);

      const auth = BroadcastAuthorizationGate.issueAuthorization({
        sourceChainId: SEPOLIA_CHAIN_ID,
        destinationChainId: 421614,
        signerAddress: TEST_SIGNER_ADDR,
        recipientAddress: TEST_SIGNER_ADDR,
        sourceToken: TEST_USDC_SEPOLIA,
        destinationToken: TEST_USDC_SEPOLIA,
        sourceSpokePool: TEST_ROUTER_ADDR,
        destinationSpokePool: TEST_SPENDER_ADDR,
        inputAmountRaw: '10000000',
        quotedOutputAmountRaw: '10000000',
        minimumOutputAmountRaw: '9900000',
        quoteTimestamp: nowSec,
        quoteExpiry: validDeadlineSec * 1000,
        routeId: 'route-164k-auth',
        calldata: depositCalldata,
        simulationStatus: 'SUCCESS',
        simulationClassification: 'SIMULATION_PASS',
        gasReadiness: 'READY',
        balanceReadiness: 'SUFFICIENT',
        allowanceReadiness: 'SUFFICIENT',
        authorizedBy: 'OPERATOR',
        validityMs: 45_000,
        simulationTimestamp: now,
        nonce: 1,
        gasLimit: 250_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
      });

      const validKms = new KmsSignerProvider({
        environment: 'TESTNET',
        keyId: 'task-164k-auth-key',
        providerType: 'TURNKEY_KMS',
        replayStore,
        policy: {
          allowedChainIds: [SEPOLIA_CHAIN_ID],
          destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA],
          maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
          maxGasLimit: TEST_MAX_GAS_LIMIT,
          maxFeePerGasWei: TEST_MAX_FEE_PER_GAS_WEI,
          maxPriorityFeePerGasWei: TEST_MAX_PRIORITY_FEE_WEI,
          requireOperatorConfirmation: true,
          allowUnboundedApprovals: false,
          requireExplicitTxParameters: true,
          enforceApprovedQ5ReserveBounds: true,
          requireSingleUseConfirmationToken: true,
          confirmationTokenHmacSecret: TEST_HMAC_SECRET,
          maxSlippageBps: 150,
          tokenCapPolicies: {
            [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_USDC_SEPOLIA)]: {
              chainId: SEPOLIA_CHAIN_ID,
              tokenAddress: TEST_USDC_SEPOLIA.toLowerCase(),
              decimals: 6,
              maxTransferAmountRaw: TEST_USDC_CAP_RAW,
              maxApprovalAmountRaw: TEST_USDC_CAP_RAW,
            },
          },
        },
        addressResolver: async () => TEST_SIGNER_ADDR,
        signatureDelegate: async (digest: Uint8Array) => {
          probes.delegate += 1;
          const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
          return { r: sig.r, s: sig.s, v: sig.v };
        },
      });

      // 1. Quote mismatch rejected before replay, token provider, delegate, broadcast, or RPC probes
      const quoteMismatchSigner = new ControlledKmsEthersSigner({
        kmsSigner: validKms,
        provider: broadcastProvider,
        readProvider,
        expectedChainId: SEPOLIA_CHAIN_ID,
        broadcastAuthorization: auth,
        quotedAmountOutRaw: 9_999_999n,
        replayStore,
        operatorConfirmationTokenProvider: () => {
          probes.tokenProvider += 1;
          return undefined;
        },
      });
      await assert.rejects(
        () =>
          quoteMismatchSigner.sendTransaction({
            to: TEST_ROUTER_ADDR,
            data: depositCalldata,
            value: 0n,
            nonce: 1,
            gasLimit: 250_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        /QUOTED_OUTPUT_MISMATCH/
      );
      assert.strictEqual(replayStore.hasConsumedBroadcastAuthorization(auth.authorizationId), false);
      assert.deepStrictEqual(probes, {
        getNetwork: 0,
        getTransactionCount: 0,
        estimateGas: 0,
        getFeeData: 0,
        getBalance: 0,
        tokenProvider: 0,
        delegate: 0,
        broadcast: 0,
      });

      // 2. Minimum-output mismatch rejected cleanly with zero consumption
      const minOutMismatchSigner = new ControlledKmsEthersSigner({
        kmsSigner: validKms,
        provider: broadcastProvider,
        readProvider,
        expectedChainId: SEPOLIA_CHAIN_ID,
        broadcastAuthorization: auth,
        broadcastAuthorizationContext: {
          destinationChainId: 421614,
          recipientAddress: TEST_SIGNER_ADDR,
          sourceToken: TEST_USDC_SEPOLIA,
          destinationToken: TEST_USDC_SEPOLIA,
          sourceSpokePool: TEST_ROUTER_ADDR,
          inputAmountRaw: '10000000',
          currentChainTimestamp: nowSec,
        },
        quotedAmountOutRaw: 10_000_000n,
        expectedMinimumAmountOutRaw: 9_850_000n,
        replayStore,
        operatorConfirmationTokenProvider: () => {
          probes.tokenProvider += 1;
          return undefined;
        },
      });
      await assert.rejects(
        () =>
          minOutMismatchSigner.sendTransaction({
            to: TEST_ROUTER_ADDR,
            data: depositCalldata,
            value: 0n,
            nonce: 1,
            gasLimit: 250_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        /MINIMUM_OUTPUT_MISMATCH/
      );
      assert.strictEqual(replayStore.hasConsumedBroadcastAuthorization(auth.authorizationId), false);
      assert.strictEqual(probes.tokenProvider, 0);
      assert.strictEqual(probes.delegate, 0);
      assert.strictEqual(probes.broadcast, 0);

      // 3. Policy violation with valid BroadcastAuthorization must NOT consume replay state
      const noSlippageKms = buildTestKmsSigner({
        requireOperatorConfirmation: true,
        requireSingleUseConfirmationToken: true,
      });
      const unconfiguredPolicyAltSigner = new ControlledKmsEthersSigner({
        kmsSigner: noSlippageKms,
        provider: broadcastProvider,
        readProvider,
        expectedChainId: SEPOLIA_CHAIN_ID,
        broadcastAuthorization: auth,
        replayStore,
        operatorConfirmationTokenProvider: () => {
          probes.tokenProvider += 1;
          return undefined;
        },
      });
      await assert.rejects(
        () =>
          unconfiguredPolicyAltSigner.sendTransaction({
            to: TEST_ROUTER_ADDR,
            data: depositCalldata,
            value: 0n,
            nonce: 1,
            gasLimit: 250_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        /maxSlippageBps|slippage/i
      );
      assert.strictEqual(replayStore.hasConsumedBroadcastAuthorization(auth.authorizationId), false);
      assert.strictEqual(probes.tokenProvider, 0);
      assert.strictEqual(probes.delegate, 0);
      assert.strictEqual(probes.broadcast, 0);

      // 4. Valid explicitly authorized execution consumes replay state exactly once; replay fails
      const validAuthSigner = new ControlledKmsEthersSigner({
        kmsSigner: validKms,
        provider: broadcastProvider,
        readProvider,
        expectedChainId: SEPOLIA_CHAIN_ID,
        broadcastAuthorization: auth,
        broadcastAuthorizationContext: {
          destinationChainId: 421614,
          recipientAddress: TEST_SIGNER_ADDR,
          sourceToken: TEST_USDC_SEPOLIA,
          destinationToken: TEST_USDC_SEPOLIA,
          sourceSpokePool: TEST_ROUTER_ADDR,
          inputAmountRaw: '10000000',
          currentChainTimestamp: nowSec,
        },
        quotedAmountOutRaw: 10_000_000n,
        expectedMinimumAmountOutRaw: 9_900_000n,
        replayStore,
        operatorConfirmationTokenProvider: (ctx) => {
          probes.tokenProvider += 1;
          return issueBoundOperatorConfirmationToken(
            {
              chainId: ctx.chainId,
              signerAddress: ctx.signerAddress,
              to: ctx.to,
              valueWei: ctx.value,
              calldataHash: ctx.calldataHash,
              nonce: ctx.nonce,
              gasLimit: ctx.gasLimit,
              maxFeePerGas: ctx.maxFeePerGas,
              maxPriorityFeePerGas: ctx.maxPriorityFeePerGas,
              keyId: validKms.keyId,
              authorizationId: ctx.authorizationId,
            },
            { hmacSecret: TEST_HMAC_SECRET }
          );
        },
      });

      const txResp = await validAuthSigner.sendTransaction({
        to: TEST_ROUTER_ADDR,
        data: depositCalldata,
        value: 0n,
        nonce: 1,
        gasLimit: 250_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
      });
      assert.ok(txResp.hash.startsWith('0x'));
      assert.strictEqual(replayStore.hasConsumedBroadcastAuthorization(auth.authorizationId), true);
      assert.strictEqual(probes.tokenProvider, 1);
      assert.strictEqual(probes.delegate, 1);
      assert.strictEqual(probes.broadcast, 1);

      await assert.rejects(
        () =>
          validAuthSigner.sendTransaction({
            to: TEST_ROUTER_ADDR,
            data: depositCalldata,
            value: 0n,
            nonce: 1,
            gasLimit: 250_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        /replay|already consumed|consumed|used/i
      );
      assert.strictEqual(probes.broadcast, 1);
    } finally {
      replayStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('30. Task 164K (I-164J-2): enforces conservative ceiling rounding for dust, non-divisible, exact, boundary-bps, and large BigInt quotes', async () => {
    const now = Date.now();
    const validDeadlineSec = Math.floor(now / 1000) + 45;
    const wallet = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n;
    let nonceCounter = 1;

    const assertSlippageCase = async (params: {
      maxSlippageBps: number;
      quotedAmountOutRaw: bigint;
      minOut: bigint;
      shouldPass: boolean;
    }) => {
      let delegateCalls = 0;
      const signer = new KmsSignerProvider({
        environment: 'TESTNET',
        keyId: 'task-164k-rounding-key',
        providerType: 'TURNKEY_KMS',
        policy: {
          allowedChainIds: [SEPOLIA_CHAIN_ID],
          destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA, TEST_WETH_SEPOLIA],
          maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
          maxGasLimit: TEST_MAX_GAS_LIMIT,
          maxFeePerGasWei: TEST_MAX_FEE_PER_GAS_WEI,
          maxPriorityFeePerGasWei: TEST_MAX_PRIORITY_FEE_WEI,
          requireOperatorConfirmation: false,
          allowUnboundedApprovals: false,
          requireExplicitTxParameters: true,
          enforceApprovedQ5ReserveBounds: true,
          requireSingleUseConfirmationToken: false,
          confirmationTokenHmacSecret: TEST_HMAC_SECRET,
          maxSlippageBps: params.maxSlippageBps,
          tokenCapPolicies: {
            [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_USDC_SEPOLIA)]: {
              chainId: SEPOLIA_CHAIN_ID,
              tokenAddress: TEST_USDC_SEPOLIA.toLowerCase(),
              decimals: 6,
              maxTransferAmountRaw: TEST_USDC_CAP_RAW,
              maxApprovalAmountRaw: TEST_USDC_CAP_RAW,
            },
          },
        },
        addressResolver: async () => TEST_SIGNER_ADDR,
        signatureDelegate: async (digest: Uint8Array) => {
          delegateCalls += 1;
          const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
          return { r: sig.r, s: sig.s, v: sig.v };
        },
      });

      const swapData = routerIface.encodeFunctionData('exactInputSingle', [
        {
          tokenIn: TEST_USDC_SEPOLIA,
          tokenOut: TEST_WETH_SEPOLIA,
          fee: 3000,
          recipient: TEST_SIGNER_ADDR,
          deadline: validDeadlineSec,
          amountIn: 1_000_000n,
          amountOutMinimum: params.minOut,
          sqrtPriceLimitX96: 0n,
        },
      ]);

      const send = () =>
        signer.signTransaction({
          chainId: SEPOLIA_CHAIN_ID,
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: swapData,
          nonce: nonceCounter++,
          gasLimit: 200_000n,
          maxFeePerGas: 2_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
          observedNativeBalanceWei: wallet,
          quotedAmountOutRaw: params.quotedAmountOutRaw,
          quoteTimestampMs: now,
          simulationTimestampMs: now,
          currentTimestampMs: now,
        });

      if (params.shouldPass) {
        const signed = await send();
        assert.ok(signed.rawTransaction.startsWith('0x02'));
        assert.strictEqual(delegateCalls, 1);
      } else {
        await assert.rejects(send, /maxSlippageBps|minimum output|quotedAmountOutRaw/i);
        assert.strictEqual(delegateCalls, 0);
      }
    };

    // Dust raw quotes: floor division previously allowed 1n (50% slippage) on quoted=2n at 50 bps
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: 1n, minOut: 1n, shouldPass: true });
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: 2n, minOut: 1n, shouldPass: false });
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: 2n, minOut: 2n, shouldPass: true });

    // Non-divisible raw quote: ceil((10001 * 9950 + 9999) / 10000) = 9951 (floor was 9950)
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: 10_001n, minOut: 9_950n, shouldPass: false });
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: 10_001n, minOut: 9_951n, shouldPass: true });

    // Exact divisibility unchanged
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: 10_000n, minOut: 9_949n, shouldPass: false });
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: 10_000n, minOut: 9_950n, shouldPass: true });

    // Boundary bps=1 and bps=9999 on 10_001n
    await assertSlippageCase({ maxSlippageBps: 1, quotedAmountOutRaw: 10_001n, minOut: 9_999n, shouldPass: false });
    await assertSlippageCase({ maxSlippageBps: 1, quotedAmountOutRaw: 10_001n, minOut: 10_000n, shouldPass: true });
    await assertSlippageCase({ maxSlippageBps: 9999, quotedAmountOutRaw: 10_001n, minOut: 1n, shouldPass: false });
    await assertSlippageCase({ maxSlippageBps: 9999, quotedAmountOutRaw: 10_001n, minOut: 2n, shouldPass: true });

    // Large 24-digit BigInt quote (exact 50 bps boundary)
    const largeQuote = 1_000_000_000_000_000_000_000_000n;
    const largeMin = 995_000_000_000_000_000_000_000n;
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: largeQuote, minOut: largeMin - 1n, shouldPass: false });
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: largeQuote, minOut: largeMin, shouldPass: true });

    // Zero minimum output always rejected
    await assertSlippageCase({ maxSlippageBps: 50, quotedAmountOutRaw: 10_000n, minOut: 0n, shouldPass: false });
  });

  it('31. Task 164K (I-164J-1): deterministic policy & quote checks reject BEFORE getTransactionCount, estimateGas, getFeeData, and getBalance', async () => {
    const now = Date.now();
    const nowSec = Math.floor(now / 1000);
    const validDeadlineSec = nowSec + 45;
    const walletBalance = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 250_000n * 2_000_000_000n;
    const probes = {
      getTransactionCount: 0,
      estimateGas: 0,
      getFeeData: 0,
      getBalance: 0,
      tokenProvider: 0,
      delegate: 0,
      broadcast: 0,
    };
    const readProvider = {
      getBalance: async () => {
        probes.getBalance += 1;
        return walletBalance;
      },
      getBlock: async () => ({ timestamp: nowSec }),
    };
    const broadcastProvider = {
      getNetwork: async () => ({ chainId: BigInt(SEPOLIA_CHAIN_ID) }),
      getTransactionCount: async () => {
        probes.getTransactionCount += 1;
        return 1;
      },
      estimateGas: async () => {
        probes.estimateGas += 1;
        return 200_000n;
      },
      getFeeData: async () => {
        probes.getFeeData += 1;
        return { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
      },
      broadcastTransaction: async (rawTx: string) => {
        probes.broadcast += 1;
        return { hash: ethers.keccak256(rawTx), wait: async () => ({ status: 1 }) };
      },
    } as any;

    const depositCalldata = acrossIface.encodeFunctionData('depositV3', [
      TEST_SIGNER_ADDR,
      TEST_SIGNER_ADDR,
      TEST_USDC_SEPOLIA,
      TEST_USDC_SEPOLIA,
      10_000_000n,
      9_900_000n,
      421614,
      ethers.ZeroAddress,
      nowSec,
      validDeadlineSec,
      0,
      '0x',
    ]);

    const withSlippageKms = buildTestKmsSigner({
      maxSlippageBps: 150,
      requireOperatorConfirmation: true,
      requireSingleUseConfirmationToken: true,
    });

    // Omitted quote on swap/bridge even when nonce/gas/fees are omitted on TransactionRequest
    const unquotedSigner = new ControlledKmsEthersSigner({
      kmsSigner: withSlippageKms,
      provider: broadcastProvider,
      readProvider,
      expectedChainId: SEPOLIA_CHAIN_ID,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
      operatorConfirmationTokenProvider: () => {
        probes.tokenProvider += 1;
        return undefined;
      },
    });
    await assert.rejects(
      () =>
        unquotedSigner.sendTransaction({
          to: TEST_ROUTER_ADDR,
          data: depositCalldata,
          value: 0n,
        }),
      /quotedAmountOutRaw/i
    );

    // Undefined maxSlippageBps on swap/bridge
    const noSlippageKms = buildTestKmsSigner({
      requireOperatorConfirmation: true,
      requireSingleUseConfirmationToken: true,
    });
    const noSlippageSigner = new ControlledKmsEthersSigner({
      kmsSigner: noSlippageKms,
      provider: broadcastProvider,
      readProvider,
      expectedChainId: SEPOLIA_CHAIN_ID,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
      quotedAmountOutRaw: 10_000_000n,
      operatorConfirmationTokenProvider: () => {
        probes.tokenProvider += 1;
        return undefined;
      },
    });
    await assert.rejects(
      () =>
        noSlippageSigner.sendTransaction({
          to: TEST_ROUTER_ADDR,
          data: depositCalldata,
          value: 0n,
        }),
      /maxSlippageBps|slippage/i
    );

    // Over-principal native value rejected before gas/fee/balance RPC probes
    const validSlippageQuoteSigner = new ControlledKmsEthersSigner({
      kmsSigner: withSlippageKms,
      provider: broadcastProvider,
      readProvider,
      expectedChainId: SEPOLIA_CHAIN_ID,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
      quotedAmountOutRaw: 10_000_000n,
      operatorConfirmationTokenProvider: () => {
        probes.tokenProvider += 1;
        return undefined;
      },
    });
    await assert.rejects(
      () =>
        validSlippageQuoteSigner.sendTransaction({
          to: TEST_ROUTER_ADDR,
          data: '0x',
          value: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI + 1n,
        }),
      /value|threshold|exceeds/i
    );

    // Cross-step approval isolation: approval-bound signer without swap quotes rejects swap/bridge before RPC probes
    const approvalOnlySigner = new ControlledKmsEthersSigner({
      kmsSigner: withSlippageKms,
      provider: broadcastProvider,
      readProvider,
      expectedChainId: SEPOLIA_CHAIN_ID,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    await assert.rejects(
      () =>
        approvalOnlySigner.sendTransaction({
          to: TEST_ROUTER_ADDR,
          data: depositCalldata,
          value: 0n,
        }),
      /quotedAmountOutRaw/i
    );

    assert.deepStrictEqual(probes, {
      getTransactionCount: 0,
      estimateGas: 0,
      getFeeData: 0,
      getBalance: 0,
      tokenProvider: 0,
      delegate: 0,
      broadcast: 0,
    });
  });

  it('32. Task 164M I-164L-1: Rejects malformed non-ENS destinations and multi-chain omitted chainId before RPC reads', async () => {
    const now = Date.now();
    const probes = {
      getNetwork: 0,
      resolveName: 0,
      getTransactionCount: 0,
      estimateGas: 0,
      getFeeData: 0,
      getBalance: 0,
      delegate: 0,
      broadcast: 0,
    };

    const readProviderWithoutEns = {
      getNetwork: async () => {
        probes.getNetwork += 1;
        return { chainId: BigInt(SEPOLIA_CHAIN_ID) };
      },
      getTransactionCount: async () => {
        probes.getTransactionCount += 1;
        return 0;
      },
      estimateGas: async () => {
        probes.estimateGas += 1;
        return 210_000n;
      },
      getFeeData: async () => {
        probes.getFeeData += 1;
        return { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
      },
      getBalance: async () => {
        probes.getBalance += 1;
        return Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI;
      },
    } as any;

    const broadcastProvider = {
      ...readProviderWithoutEns,
      broadcastTransaction: async (rawTx: string) => {
        probes.broadcast += 1;
        return { hash: ethers.keccak256(rawTx), wait: async () => ({ status: 1 }) };
      },
    } as any;

    const singleChainKms = buildTestKmsSigner({
      destinationAllowlist: [TEST_ROUTER_ADDR],
      requireOperatorConfirmation: false,
      requireSingleUseConfirmationToken: false,
      enforceApprovedQ5ReserveBounds: true,
    });

    // Direct KmsSignerProvider.validatePreRpcBoundary malformed destination checks
    for (const badTo of ['not-an-address', '0x1234', '', '   ', 'evil.eth']) {
      assert.throws(
        () =>
          singleChainKms.validatePreRpcBoundary({
            to: badTo,
            value: 0n,
            data: '0x',
            chainId: SEPOLIA_CHAIN_ID,
            quoteTimestampMs: now,
            simulationTimestampMs: now,
            currentTimestampMs: now,
          }),
        /destination|EVM address|ENS/i
      );
    }

    // Direct ControlledKmsEthersSigner fails closed before provider reads on malformed destinations & unsupported ENS
    const signerNoEns = new ControlledKmsEthersSigner({
      kmsSigner: singleChainKms,
      provider: broadcastProvider,
      readProvider: readProviderWithoutEns,
      expectedChainId: SEPOLIA_CHAIN_ID,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    for (const badTo of ['not-an-address', '0x1234', '', 'evil.eth']) {
      await assert.rejects(
        () => signerNoEns.populateTransaction({ to: badTo, data: '0x', value: 0n }),
        /destination|EVM address|ENS|empty .to. address/i
      );
    }
    assert.deepStrictEqual(probes, {
      getNetwork: 0,
      resolveName: 0,
      getTransactionCount: 0,
      estimateGas: 0,
      getFeeData: 0,
      getBalance: 0,
      delegate: 0,
      broadcast: 0,
    });

    // Valid ENS domain syntax defers cleanly only when provider supports resolveName, then still enforces allowlist
    const ensReadProvider = {
      ...readProviderWithoutEns,
      resolveName: async (name: string) => {
        probes.resolveName += 1;
        if (name === 'router.elis.eth') return TEST_ROUTER_ADDR;
        if (name === 'hijack.elis.eth') return TEST_HIJACK_RECIPIENT;
        return null;
      },
    } as any;
    const ensBroadcastProvider = {
      ...broadcastProvider,
      resolveName: ensReadProvider.resolveName,
    } as any;
    const ensSigner = new ControlledKmsEthersSigner({
      kmsSigner: singleChainKms,
      provider: ensBroadcastProvider,
      readProvider: ensReadProvider,
      expectedChainId: SEPOLIA_CHAIN_ID,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    await assert.rejects(
      () => ensSigner.populateTransaction({ to: 'hijack.elis.eth', data: '0x', value: 0n }),
      /allowlist/i
    );
    assert.equal(probes.resolveName, 1);

    const populatedEns = await ensSigner.populateTransaction({
      to: 'router.elis.eth',
      data: '0x',
      value: 0n,
    });
    assert.equal(populatedEns.to, TEST_ROUTER_ADDR);
    assert.equal(probes.resolveName, 2);

    // Multi-chain policy without expectedChainId or tx.chainId must fail closed BEFORE provider reads
    const preMultiReads = probes.getNetwork;
    const multiChainKms = buildTestKmsSigner({
      allowedChainIds: [SEPOLIA_CHAIN_ID, 421614],
      destinationAllowlist: [TEST_ROUTER_ADDR],
      requireOperatorConfirmation: false,
      requireSingleUseConfirmationToken: false,
      enforceApprovedQ5ReserveBounds: true,
    });
    assert.throws(
      () =>
        multiChainKms.validatePreRpcBoundary({
          to: TEST_ROUTER_ADDR,
          value: 0n,
          data: '0x',
          quoteTimestampMs: now,
          simulationTimestampMs: now,
          currentTimestampMs: now,
        }),
      /Multi-chain signer requires explicit chainId/i
    );

    const multiWithoutChain = new ControlledKmsEthersSigner({
      kmsSigner: multiChainKms,
      provider: broadcastProvider,
      readProvider: readProviderWithoutEns,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    await assert.rejects(
      () => multiWithoutChain.populateTransaction({ to: TEST_ROUTER_ADDR, data: '0x', value: 0n }),
      /Multi-chain signer requires explicit chainId/i
    );
    assert.equal(probes.getNetwork, preMultiReads, 'Omitted chainId on multi-chain signer must fail before getNetwork');

    // Explicit expectedChainId on multi-chain ControlledKmsEthersSigner succeeds deterministically
    const multiWithExpectedChain = new ControlledKmsEthersSigner({
      kmsSigner: new KmsSignerProvider({
        environment: 'TESTNET',
        keyId: 'multi-chain-explicit-key',
        providerType: 'TURNKEY_KMS',
        policy: {
          allowedChainIds: [SEPOLIA_CHAIN_ID, 421614],
          destinationAllowlist: [TEST_ROUTER_ADDR],
          maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
          maxGasLimit: TEST_MAX_GAS_LIMIT,
          maxFeePerGasWei: TEST_MAX_FEE_PER_GAS_WEI,
          maxPriorityFeePerGasWei: TEST_MAX_PRIORITY_FEE_WEI,
          requireOperatorConfirmation: false,
          allowUnboundedApprovals: false,
          requireExplicitTxParameters: true,
          enforceApprovedQ5ReserveBounds: true,
        },
        addressResolver: async () => TEST_SIGNER_ADDR,
        signatureDelegate: async (digest: Uint8Array) => {
          probes.delegate += 1;
          const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
          return { r: sig.r, s: sig.s, v: sig.v };
        },
      }),
      provider: {
        ...broadcastProvider,
        getNetwork: async () => {
          probes.getNetwork += 1;
          return { chainId: 421614n };
        },
      } as any,
      readProvider: {
        ...readProviderWithoutEns,
        getNetwork: async () => {
          probes.getNetwork += 1;
          return { chainId: 421614n };
        },
      } as any,
      expectedChainId: 421614,
      quoteTimestampMs: now,
      simulationTimestampMs: now,
    });
    const populatedMulti = await multiWithExpectedChain.populateTransaction({
      to: TEST_ROUTER_ADDR,
      data: '0x',
      value: 0n,
    });
    assert.equal(populatedMulti.chainId, 421614n);
    assert.equal(probes.delegate, 0);
  });

  it('33. Task 164M I-164L-2: Runtime ControlledKmsEthersSigner + on-disk SQLiteSingleUseReplayStore enforces atomic concurrent single-use replay protection', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-task164m-replay-'));
    const dbPath = path.join(tmpDir, 'replay-concurrent.sqlite');
    const replayStore = new SQLiteSingleUseReplayStore(dbPath);
    try {
      const now = Date.now();
      const nowSec = Math.floor(now / 1000);
      const validDeadlineSec = nowSec + 45;
      const probes = { delegate: 0, broadcast: 0 };

      const readProvider = {
        getNetwork: async () => ({ chainId: BigInt(SEPOLIA_CHAIN_ID) }),
        getBalance: async () => Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
        getTransactionCount: async () => 5,
        estimateGas: async () => 240_000n,
        getFeeData: async () => ({ maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }),
      } as any;
      const broadcastProvider = {
        ...readProvider,
        broadcastTransaction: async (rawTx: string) => {
          probes.broadcast += 1;
          return { hash: ethers.keccak256(rawTx), wait: async () => ({ status: 1 }) };
        },
      } as any;

      const depositCalldata = acrossIface.encodeFunctionData('depositV3', [
        TEST_SIGNER_ADDR,
        TEST_SIGNER_ADDR,
        TEST_USDC_SEPOLIA,
        TEST_USDC_SEPOLIA,
        1_000_000n,
        9_900_000n,
        421614,
        ethers.ZeroAddress,
        nowSec,
        validDeadlineSec,
        0,
        '0x',
      ]);

      const auth = BroadcastAuthorizationGate.issueAuthorization({
        sourceChainId: SEPOLIA_CHAIN_ID,
        destinationChainId: 421614,
        signerAddress: TEST_SIGNER_ADDR,
        recipientAddress: TEST_SIGNER_ADDR,
        sourceToken: TEST_USDC_SEPOLIA,
        destinationToken: TEST_USDC_SEPOLIA,
        sourceSpokePool: TEST_ROUTER_ADDR,
        destinationSpokePool: TEST_SPENDER_ADDR,
        inputAmountRaw: '1000000',
        quotedOutputAmountRaw: '10000000',
        minimumOutputAmountRaw: '9900000',
        quoteTimestamp: nowSec,
        quoteExpiry: validDeadlineSec * 1000,
        routeId: 'route-164m-concurrent',
        calldata: depositCalldata,
        simulationStatus: 'SUCCESS',
        simulationClassification: 'SIMULATION_PASS',
        gasReadiness: 'READY',
        balanceReadiness: 'SUFFICIENT',
        allowanceReadiness: 'SUFFICIENT',
        authorizedBy: 'OPERATOR',
        validityMs: 45_000,
        simulationTimestamp: now,
        nonce: 5,
        gasLimit: 240_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
      });

      const sharedKms = new KmsSignerProvider({
        environment: 'TESTNET',
        keyId: 'task164m-concurrent-replay-key',
        providerType: 'TURNKEY_KMS',
        replayStore,
        policy: {
          allowedChainIds: [SEPOLIA_CHAIN_ID],
          destinationAllowlist: [TEST_ROUTER_ADDR, TEST_USDC_SEPOLIA],
          maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
          maxGasLimit: TEST_MAX_GAS_LIMIT,
          maxFeePerGasWei: TEST_MAX_FEE_PER_GAS_WEI,
          maxPriorityFeePerGasWei: TEST_MAX_PRIORITY_FEE_WEI,
          requireOperatorConfirmation: true,
          allowUnboundedApprovals: false,
          requireExplicitTxParameters: true,
          enforceApprovedQ5ReserveBounds: true,
          requireSingleUseConfirmationToken: true,
          confirmationTokenHmacSecret: TEST_HMAC_SECRET,
          maxSlippageBps: 150,
          tokenCapPolicies: {
            [makeTokenCapPolicyKey(SEPOLIA_CHAIN_ID, TEST_USDC_SEPOLIA)]: {
              chainId: SEPOLIA_CHAIN_ID,
              tokenAddress: TEST_USDC_SEPOLIA.toLowerCase(),
              decimals: 6,
              maxTransferAmountRaw: TEST_USDC_CAP_RAW,
              maxApprovalAmountRaw: TEST_USDC_CAP_RAW,
            },
          },
        },
        addressResolver: async () => TEST_SIGNER_ADDR,
        signatureDelegate: async (digest: Uint8Array) => {
          probes.delegate += 1;
          const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
          return { r: sig.r, s: sig.s, v: sig.v };
        },
      });

      const buildRuntimeSigner = () =>
        new ControlledKmsEthersSigner({
          kmsSigner: sharedKms,
          provider: broadcastProvider,
          readProvider,
          expectedChainId: SEPOLIA_CHAIN_ID,
          broadcastAuthorization: auth,
          quotedAmountOutRaw: 10_000_000n,
          expectedMinimumAmountOutRaw: 9_900_000n,
          broadcastAuthorizationContext: {
            destinationChainId: 421614,
            recipientAddress: TEST_SIGNER_ADDR,
            sourceToken: TEST_USDC_SEPOLIA,
            destinationToken: TEST_USDC_SEPOLIA,
            sourceSpokePool: TEST_ROUTER_ADDR,
            inputAmountRaw: '1000000',
            currentChainTimestamp: nowSec,
          },
          replayStore,
          operatorConfirmationTokenProvider: (ctx) =>
            issueBoundOperatorConfirmationToken(
              {
                chainId: ctx.chainId,
                signerAddress: ctx.signerAddress,
                to: ctx.to,
                valueWei: ctx.value,
                calldataHash: ctx.calldataHash,
                nonce: ctx.nonce,
                gasLimit: ctx.gasLimit,
                maxFeePerGas: ctx.maxFeePerGas,
                maxPriorityFeePerGas: ctx.maxPriorityFeePerGas,
                keyId: sharedKms.keyId,
                authorizationId: ctx.authorizationId,
              },
              { hmacSecret: TEST_HMAC_SECRET }
            ),
        });

      // Policy failure BEFORE atomic consumption leaves replay state unconsumed
      await assert.rejects(
        () =>
          buildRuntimeSigner().sendTransaction({
            to: TEST_ROUTER_ADDR,
            data: depositCalldata,
            value: 0n,
            nonce: 5,
            gasLimit: 240_000n,
            maxFeePerGas: TEST_MAX_FEE_PER_GAS_WEI + 1n,
            maxPriorityFeePerGas: 1_000_000_000n,
          }),
        /maxFeePerGas|ceiling/i
      );
      assert.equal(replayStore.hasConsumedBroadcastAuthorization(auth.authorizationId), false);
      assert.equal(probes.delegate, 0);
      assert.equal(probes.broadcast, 0);

      // Concurrent contention: exactly 1 winner succeeds, remaining competitors fail atomically
      const txPayload = {
        to: TEST_ROUTER_ADDR,
        data: depositCalldata,
        value: 0n,
        nonce: 5,
        gasLimit: 240_000n,
        maxFeePerGas: 2_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
      };
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => buildRuntimeSigner().sendTransaction(txPayload))
      );
      const winners = results.filter((r) => r.status === 'fulfilled');
      const losers = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      assert.equal(winners.length, 1, 'Exactly one concurrent caller may consume BroadcastAuthorization');
      assert.equal(losers.length, 4);
      for (const l of losers) {
        assert.match(String(l.reason), /REPLAY|ALREADY_CONSUMED|consumed/i);
      }
      assert.equal(probes.delegate, 1);
      assert.equal(probes.broadcast, 1);
      assert.equal(replayStore.hasConsumedBroadcastAuthorization(auth.authorizationId), true);

      // Reopen the same on-disk SQLite database: durable sequential replay must still fail closed
      replayStore.close();
      const reopenedStore = new SQLiteSingleUseReplayStore(dbPath);
      try {
        assert.equal(reopenedStore.hasConsumedBroadcastAuthorization(auth.authorizationId), true);
        const reopenedSigner = new ControlledKmsEthersSigner({
          kmsSigner: new KmsSignerProvider({
            environment: 'TESTNET',
            keyId: 'task164m-concurrent-replay-key',
            providerType: 'TURNKEY_KMS',
            replayStore: reopenedStore,
            policy: sharedKms.getSignerPolicy(),
            addressResolver: async () => TEST_SIGNER_ADDR,
            signatureDelegate: async (digest: Uint8Array) => {
              probes.delegate += 1;
              const sig = TEST_EPHEMERAL_SIGNER.signingKey.sign(digest);
              return { r: sig.r, s: sig.s, v: sig.v };
            },
          }),
          provider: broadcastProvider,
          readProvider,
          expectedChainId: SEPOLIA_CHAIN_ID,
          broadcastAuthorization: auth,
          broadcastAuthorizationContext: {
            destinationChainId: 421614,
            recipientAddress: TEST_SIGNER_ADDR,
            sourceToken: TEST_USDC_SEPOLIA,
            destinationToken: TEST_USDC_SEPOLIA,
            sourceSpokePool: TEST_ROUTER_ADDR,
            inputAmountRaw: '1000000',
            currentChainTimestamp: nowSec,
          },
          quotedAmountOutRaw: 10_000_000n,
          expectedMinimumAmountOutRaw: 9_900_000n,
          replayStore: reopenedStore,
          operatorConfirmationToken: 'unused-on-replay',
        });
        await assert.rejects(
          () => reopenedSigner.sendTransaction(txPayload),
          /REPLAY|ALREADY_CONSUMED|consumed/i
        );
        assert.equal(probes.delegate, 1);
        assert.equal(probes.broadcast, 1);
      } finally {
        reopenedStore.close();
      }
    } finally {
      replayStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('34. Task 164M L-164L-1: validateAuthoritativeTimestampMs enforces fail-closed timestamp bounds without fallback', () => {
    const nowMs = Date.now();
    for (const invalidTs of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(
        () => validateAuthoritativeTimestampMs(invalidTs as number | undefined, 'testTimestampMs', { nowMs }),
        /positive finite epoch millisecond/i
      );
    }
    assert.throws(
      () => validateAuthoritativeTimestampMs(nowMs + 1000, 'futureTimestampMs', { nowMs }),
      /future/i
    );
    assert.throws(
      () =>
        validateAuthoritativeTimestampMs(nowMs - Q5_APPROVED_MAX_FRESHNESS_MS - 1, 'staleTimestampMs', {
          nowMs,
        }),
      /expired|stale|freshness/i
    );
    assert.throws(
      () =>
        validateAuthoritativeTimestampMs(nowMs - 2000, 'simTimestampMs', {
          nowMs,
          notBeforeMs: nowMs - 1000,
          notBeforeLabel: 'quoteTimestampMs',
        }),
      /precedes quoteTimestampMs/i
    );
    assert.equal(
      validateAuthoritativeTimestampMs(nowMs - 5000, 'validSimMs', {
        nowMs,
        notBeforeMs: nowMs - 5000,
        notBeforeLabel: 'quoteTimestampMs',
      }),
      nowMs - 5000
    );
    assert.equal(validateAuthoritativeTimestampMs(nowMs, 'exactNowMs', { nowMs }), nowMs);
  });
});
