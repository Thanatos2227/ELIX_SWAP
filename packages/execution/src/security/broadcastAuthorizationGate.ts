/**
 * ELIS Protocol — Authoritative Broadcast Authorization Gate
 *
 * Final safety boundary before any transaction dispatch or on-chain broadcast.
 *
 * INVARIANTS ENFORCED:
 * 1. Quote != Execution Plan != Simulation Success != Broadcast Authorization
 * 2. sendTransaction / eth_sendRawTransaction are strictly blocked unless a valid,
 *    unexpired, parameter-locked BroadcastAuthorization object is explicitly verified.
 * 3. Read-only audits NEVER automatically transition into BROADCAST_AUTHORIZED.
 * 4. Calldata integrity: keccak256(calldata) must exactly match the authorized hash.
 * 5. Quote freshness: quoteTimestamp must satisfy on-chain tolerance.
 * 6. ZERO private key logging, serialization, or exposure.
 * 7. Fail-closed: Any parameter divergence halts progression and revokes authorization.
 */

import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { ethers, keccak256, getAddress } from 'ethers';
import { AuthorizationBoundaryBreachError } from '@elis/contracts';
import { resolveDefaultDurableReplayStore, SingleUseReplayStore } from './durableReplayStore';

export type BroadcastLifecycleState =
  | 'NO_SIGNER_CONFIGURED'
  | 'SIGNER_CONFIGURED_BUT_UNFUNDED'
  | 'SIGNER_CONFIGURED_INSUFFICIENT_USDC'
  | 'SIGNER_CONFIGURED_INSUFFICIENT_NATIVE_GAS'
  | 'SIGNER_CONFIGURED_ALLOWANCE_INSUFFICIENT'
  | 'SIGNER_CONFIGURED_EXECUTION_READY'
  | 'BROADCAST_AUTHORIZATION_REQUIRED'
  | 'BROADCAST_AUTHORIZED'
  | 'BROADCAST_SUBMITTED'
  | 'BROADCAST_CONFIRMED'
  | 'BROADCAST_FAILED';

export type SimulationExecutionStatus = 'SUCCESS' | 'REVERTED' | 'UNAVAILABLE';

export type SimulationClassification =
  | 'SIMULATION_PASS'
  | 'EXPECTED_STALE_QUOTE'
  | 'EXPECTED_UNAPPROVED_CALLER'
  | 'EXPECTED_UNFUNDED_CALLER'
  | 'NO_SIGNER_CONFIGURED'
  | 'UNEXPECTED_REVERT';

export interface BroadcastAuthorization {
  authorizationId: string;
  sourceChainId: number;
  destinationChainId: number;
  signerAddress: string;
  recipientAddress: string;
  sourceToken: string;
  destinationToken: string;
  sourceSpokePool: string;
  destinationSpokePool: string;
  inputAmountRaw: string;
  quotedOutputAmountRaw: string;
  minimumOutputAmountRaw: string;
  quoteTimestamp: number;
  quoteExpiry: number;
  routeId: string;
  calldataHash: string;
  simulationStatus: SimulationExecutionStatus;
  simulationClassification: SimulationClassification;
  gasReadiness: 'READY' | 'INSUFFICIENT_FUNDS' | 'NOT_CHECKED';
  balanceReadiness: 'SUFFICIENT' | 'INSUFFICIENT' | 'NOT_CHECKED';
  allowanceReadiness: 'SUFFICIENT' | 'INSUFFICIENT' | 'NOT_CHECKED';
  simulationTimestamp: number;
  authorizedAt: number;
  validUntil: number;
  authorizedBy: string;
  nonce?: number;
  gasLimit?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  integrityMac?: string;
}

export interface BroadcastExecutionContext {
  sourceChainId: number;
  destinationChainId: number;
  signerAddress: string;
  recipientAddress: string;
  sourceToken: string;
  destinationToken: string;
  sourceSpokePool: string;
  inputAmountRaw: string;
  calldata: string;
  currentChainTimestamp?: number;
  currentTimeMs?: number;
  nonce?: number;
  gasLimit?: bigint | string;
  maxFeePerGas?: bigint | string;
  maxPriorityFeePerGas?: bigint | string;
}

export class BroadcastAuthorizationError extends Error {
  public readonly code: string;
  public readonly details?: Record<string, any>;

  constructor(code: string, message: string, details?: Record<string, any>) {
    super(`[ELIS BroadcastAuthorizationGate] ${code}: ${message}`);
    this.name = 'BroadcastAuthorizationError';
    this.code = code;
    this.details = details;
  }
}

export class BroadcastAuthorizationGate {
  public static readonly MAX_QUOTE_AGE_SEC = 60; // Approved Q5 maximum freshness ceiling (60s)
  public static readonly MAX_SIMULATION_AGE_MS = 60000; // Approved Q5 maximum simulation freshness ceiling (60s)
  public static readonly AUTHORIZATION_VALIDITY_MS = 60000; // 60 seconds max TTL

  /**
   * Deterministically compute the keccak256 hash of the transaction calldata.
   */
  public static computeCalldataHash(calldata: string): string {
    if (!calldata || !calldata.startsWith('0x')) {
      throw new BroadcastAuthorizationError('INVALID_CALLDATA', 'Calldata must be a non-empty 0x-prefixed hex string');
    }
    return keccak256(calldata);
  }

  /**
   * Verify all pre-broadcast readiness gates and return the strict lifecycle state.
   * NOTE: Even if all checks pass, this returns BROADCAST_AUTHORIZATION_REQUIRED.
   * It will NEVER return BROADCAST_AUTHORIZED automatically.
   */
  public static evaluateReadinessState(params: {
    signerConfigured: boolean;
    signerAddress: string | null;
    nativeBalanceSufficient: boolean;
    usdcBalanceSufficient: boolean;
    allowanceSufficient: boolean;
    sourceRpcHealthy: boolean;
    destinationRpcHealthy: boolean;
    routeSupported: boolean;
    quoteValid: boolean;
    quoteExpired: boolean;
    simulationExecution: SimulationExecutionStatus;
    simulationClassification: SimulationClassification;
  }): { state: BroadcastLifecycleState; authorized: false; reason: string } {
    if (!params.signerConfigured || !params.signerAddress) {
      return {
        state: 'NO_SIGNER_CONFIGURED',
        authorized: false,
        reason: 'Signer is not configured in the active environment.'
      };
    }

    if (!params.nativeBalanceSufficient && !params.usdcBalanceSufficient) {
      return {
        state: 'SIGNER_CONFIGURED_BUT_UNFUNDED',
        authorized: false,
        reason: 'Signer lacks both native gas funds and source USDC balance.'
      };
    }

    if (params.nativeBalanceSufficient && !params.usdcBalanceSufficient) {
      return {
        state: 'SIGNER_CONFIGURED_INSUFFICIENT_USDC',
        authorized: false,
        reason: 'Signer has sufficient gas but lacks required source USDC balance.'
      };
    }

    if (!params.nativeBalanceSufficient && params.usdcBalanceSufficient) {
      return {
        state: 'SIGNER_CONFIGURED_INSUFFICIENT_NATIVE_GAS',
        authorized: false,
        reason: 'Signer has source USDC but lacks sufficient native gas balance.'
      };
    }

    if (!params.allowanceSufficient) {
      return {
        state: 'SIGNER_CONFIGURED_ALLOWANCE_INSUFFICIENT',
        authorized: false,
        reason: 'SpokePool contract allowance is insufficient for the intended amount.'
      };
    }

    if (!params.sourceRpcHealthy || !params.destinationRpcHealthy) {
      return {
        state: 'SIGNER_CONFIGURED_EXECUTION_READY',
        authorized: false,
        reason: 'One or more RPC quorums are offline or degraded.'
      };
    }

    if (!params.routeSupported || !params.quoteValid || params.quoteExpired) {
      return {
        state: 'SIGNER_CONFIGURED_EXECUTION_READY',
        authorized: false,
        reason: 'Route is unavailable or live quote is invalid/expired.'
      };
    }

    // Task 164CO (TS-H-02 residual): Do not report all prerequisites verified when simulation failed/unavailable
    if (params.simulationExecution !== 'SUCCESS' || params.simulationClassification !== 'SIMULATION_PASS') {
      return {
        state: 'SIGNER_CONFIGURED_EXECUTION_READY',
        authorized: false,
        reason: `Simulation did not succeed (status=${params.simulationExecution}, classification=${params.simulationClassification}).`
      };
    }

    // All on-chain and architectural prerequisites met -> requires explicit authorization
    return {
      state: 'BROADCAST_AUTHORIZATION_REQUIRED',
      authorized: false,
      reason: 'All technical prerequisites verified. Explicit operator authorization required before broadcast.'
    };
  }

  /**
   * Task 164CN (TS-H-02): Fail-closed assertion that simulation and all readiness
   * gates explicitly passed before issuing or verifying a BroadcastAuthorization.
   */
  private static assertSimulationAndReadinessPassed(params: {
    simulationStatus: SimulationExecutionStatus;
    simulationClassification: SimulationClassification;
    gasReadiness: 'READY' | 'INSUFFICIENT_FUNDS' | 'NOT_CHECKED';
    balanceReadiness: 'SUFFICIENT' | 'INSUFFICIENT' | 'NOT_CHECKED';
    allowanceReadiness: 'SUFFICIENT' | 'INSUFFICIENT' | 'NOT_CHECKED';
  }): void {
    if (params.simulationStatus !== 'SUCCESS') {
      throw new BroadcastAuthorizationError(
        'SIMULATION_NOT_SUCCESS',
        `Broadcast blocked: simulationStatus must be "SUCCESS" (got "${String(params.simulationStatus)}").`
      );
    }
    if (params.simulationClassification !== 'SIMULATION_PASS') {
      throw new BroadcastAuthorizationError(
        'SIMULATION_CLASSIFICATION_NOT_PASS',
        `Broadcast blocked: simulationClassification must be "SIMULATION_PASS" (got "${String(params.simulationClassification)}").`
      );
    }
    if (params.gasReadiness !== 'READY') {
      throw new BroadcastAuthorizationError(
        'GAS_READINESS_FAILED',
        `Broadcast blocked: gasReadiness must be "READY" (got "${String(params.gasReadiness)}").`
      );
    }
    if (params.balanceReadiness !== 'SUFFICIENT') {
      throw new BroadcastAuthorizationError(
        'BALANCE_READINESS_FAILED',
        `Broadcast blocked: balanceReadiness must be "SUFFICIENT" (got "${String(params.balanceReadiness)}").`
      );
    }
    if (params.allowanceReadiness !== 'SUFFICIENT') {
      throw new BroadcastAuthorizationError(
        'ALLOWANCE_READINESS_FAILED',
        `Broadcast blocked: allowanceReadiness must be "SUFFICIENT" (got "${String(params.allowanceReadiness)}").`
      );
    }
  }

  /**
   * Deterministic canonical payload digest for optional HMAC-SHA256 integrity binding.
   */
  public static computeAuthorizationPayloadDigest(auth: Omit<BroadcastAuthorization, 'integrityMac'>): string {
    const canonical = JSON.stringify({
      authorizationId: auth.authorizationId,
      sourceChainId: auth.sourceChainId,
      destinationChainId: auth.destinationChainId,
      signerAddress: auth.signerAddress,
      recipientAddress: auth.recipientAddress,
      sourceToken: auth.sourceToken,
      destinationToken: auth.destinationToken,
      sourceSpokePool: auth.sourceSpokePool,
      destinationSpokePool: auth.destinationSpokePool,
      inputAmountRaw: auth.inputAmountRaw,
      quotedOutputAmountRaw: auth.quotedOutputAmountRaw,
      minimumOutputAmountRaw: auth.minimumOutputAmountRaw,
      quoteTimestamp: auth.quoteTimestamp,
      quoteExpiry: auth.quoteExpiry,
      routeId: auth.routeId,
      calldataHash: auth.calldataHash,
      simulationStatus: auth.simulationStatus,
      simulationClassification: auth.simulationClassification,
      gasReadiness: auth.gasReadiness,
      balanceReadiness: auth.balanceReadiness,
      allowanceReadiness: auth.allowanceReadiness,
      simulationTimestamp: auth.simulationTimestamp,
      authorizedAt: auth.authorizedAt,
      validUntil: auth.validUntil,
      authorizedBy: auth.authorizedBy,
      nonce: auth.nonce ?? null,
      gasLimit: auth.gasLimit ?? null,
      maxFeePerGas: auth.maxFeePerGas ?? null,
      maxPriorityFeePerGas: auth.maxPriorityFeePerGas ?? null
    });
    return keccak256(ethers.toUtf8Bytes(canonical));
  }

  /**
   * Explicitly issue an authorization record.
   * Can ONLY be called by an authorized operator ceremony, NEVER by read-only probes.
   */
  public static issueAuthorization(params: {
    sourceChainId: number;
    destinationChainId: number;
    signerAddress: string;
    recipientAddress: string;
    sourceToken: string;
    destinationToken: string;
    sourceSpokePool: string;
    destinationSpokePool: string;
    inputAmountRaw: string;
    quotedOutputAmountRaw: string;
    minimumOutputAmountRaw: string;
    quoteTimestamp: number;
    quoteExpiry: number;
    routeId: string;
    calldata: string;
    simulationStatus: SimulationExecutionStatus;
    simulationClassification: SimulationClassification;
    gasReadiness: 'READY' | 'INSUFFICIENT_FUNDS' | 'NOT_CHECKED';
    balanceReadiness: 'SUFFICIENT' | 'INSUFFICIENT' | 'NOT_CHECKED';
    allowanceReadiness: 'SUFFICIENT' | 'INSUFFICIENT' | 'NOT_CHECKED';
    authorizedBy: string;
    validityMs?: number;
    simulationTimestamp: number;
    nonce?: number;
    gasLimit?: bigint | string;
    maxFeePerGas?: bigint | string;
    maxPriorityFeePerGas?: bigint | string;
    integritySecret?: string | Buffer;
  }): BroadcastAuthorization {
    const now = Date.now();
    const validity = params.validityMs ?? this.AUTHORIZATION_VALIDITY_MS;
    if (!Number.isFinite(validity) || validity <= 0 || validity > this.AUTHORIZATION_VALIDITY_MS) {
      throw new BroadcastAuthorizationError(
        'INVALID_AUTHORIZATION_TTL',
        `Authorization validityMs (${validity}) must be within (0, ${this.AUTHORIZATION_VALIDITY_MS}] ms`
      );
    }
    if (typeof params.simulationTimestamp !== 'number' || !Number.isFinite(params.simulationTimestamp) || params.simulationTimestamp <= 0) {
      throw new BroadcastAuthorizationError(
        'MISSING_SIMULATION_TIMESTAMP',
        'Broadcast authorization issuance requires an explicit authoritative simulationTimestamp (synthetic Date.now fallback prohibited).'
      );
    }
    if (params.simulationTimestamp > now) {
      throw new BroadcastAuthorizationError(
        'INVALID_FUTURE_SIMULATION_TIMESTAMP',
        `Simulation timestamp (${params.simulationTimestamp}) is in the future (now: ${now}).`
      );
    }
    if (now - params.simulationTimestamp > this.MAX_SIMULATION_AGE_MS) {
      throw new BroadcastAuthorizationError(
        'STALE_SIMULATION_TIMESTAMP',
        `Simulation age (${now - params.simulationTimestamp}ms) exceeds max ${this.MAX_SIMULATION_AGE_MS}ms.`
      );
    }
    this.assertSimulationAndReadinessPassed(params);
    const simulationTimestamp = params.simulationTimestamp;

    // Zero key validation (prevent any accidental key passing)
    if ((params.signerAddress as any).length === 66 && (params.signerAddress as any).startsWith('0x')) {
      // Check if user accidentally passed a private key instead of an address
      try {
        new ethers.Wallet(params.signerAddress);
        throw new BroadcastAuthorizationError('SECURITY_BREACH_PRIVATE_KEY_PASSED', 'Private key passed where address was expected! Key discarded.');
      } catch (err: any) {
        if (err.code === 'SECURITY_BREACH_PRIVATE_KEY_PASSED') throw err;
      }
    }

    const normalizedSigner = getAddress(params.signerAddress);
    const normalizedRecipient = getAddress(params.recipientAddress);
    const normalizedSourceToken = getAddress(params.sourceToken);
    const normalizedDestToken = getAddress(params.destinationToken);
    const normalizedSourceSpokePool = getAddress(params.sourceSpokePool);
    const normalizedDestSpokePool = getAddress(params.destinationSpokePool);

    const calldataHash = this.computeCalldataHash(params.calldata);
    // Task 164CN (TS-H-03): Use full 128-bit CSPRNG hex entropy (lossless, non-predictable)
    const authEntropy = randomBytes(16).toString('hex');

    const payload: Omit<BroadcastAuthorization, 'integrityMac'> = {
      authorizationId: `AUTH-${params.sourceChainId}-${params.destinationChainId}-${now}-${authEntropy}`,
      sourceChainId: params.sourceChainId,
      destinationChainId: params.destinationChainId,
      signerAddress: normalizedSigner,
      recipientAddress: normalizedRecipient,
      sourceToken: normalizedSourceToken,
      destinationToken: normalizedDestToken,
      sourceSpokePool: normalizedSourceSpokePool,
      destinationSpokePool: normalizedDestSpokePool,
      inputAmountRaw: params.inputAmountRaw,
      quotedOutputAmountRaw: params.quotedOutputAmountRaw,
      minimumOutputAmountRaw: params.minimumOutputAmountRaw,
      quoteTimestamp: params.quoteTimestamp,
      quoteExpiry: params.quoteExpiry,
      routeId: params.routeId,
      calldataHash,
      simulationStatus: params.simulationStatus,
      simulationClassification: params.simulationClassification,
      gasReadiness: params.gasReadiness,
      balanceReadiness: params.balanceReadiness,
      allowanceReadiness: params.allowanceReadiness,
      simulationTimestamp,
      authorizedAt: now,
      validUntil: now + validity,
      authorizedBy: params.authorizedBy,
      nonce: params.nonce,
      gasLimit: params.gasLimit !== undefined ? String(params.gasLimit) : undefined,
      maxFeePerGas: params.maxFeePerGas !== undefined ? String(params.maxFeePerGas) : undefined,
      maxPriorityFeePerGas: params.maxPriorityFeePerGas !== undefined ? String(params.maxPriorityFeePerGas) : undefined
    };

    if (params.integritySecret !== undefined) {
      const secretBuf = typeof params.integritySecret === 'string'
        ? Buffer.from(params.integritySecret, 'utf8')
        : params.integritySecret;
      if (secretBuf.length < 16) {
        throw new BroadcastAuthorizationError(
          'WEAK_INTEGRITY_SECRET',
          'integritySecret must be at least 16 bytes for HMAC-SHA256 binding.'
        );
      }
      const digest = this.computeAuthorizationPayloadDigest(payload);
      const mac = createHmac('sha256', secretBuf).update(digest).digest('hex');
      return { ...payload, integrityMac: mac };
    }

    return payload;
  }

  /**
   * Authoritatively verify a BroadcastAuthorization before any transaction dispatch.
   * Throws BroadcastAuthorizationError if any condition is violated.
   */
  public static verifyAuthorization(
    auth: BroadcastAuthorization | null | undefined,
    context: BroadcastExecutionContext,
    replayStore?: SingleUseReplayStore,
    integritySecret?: string | Buffer
  ): { authorized: true; calldataHash: string; authorizedAt: number } {
    if (!auth) {
      throw new BroadcastAuthorizationError('NO_AUTHORIZATION_PROVIDED', 'Broadcast blocked: No BroadcastAuthorization provided.');
    }

    // Task 164CN (TS-H-03): Optional/bound HMAC-SHA256 verification using timingSafeEqual
    if (integritySecret !== undefined || auth.integrityMac !== undefined) {
      if (integritySecret === undefined) {
        throw new BroadcastAuthorizationError(
          'MISSING_INTEGRITY_SECRET',
          'BroadcastAuthorization carries integrityMac, but integritySecret was not supplied for verification.'
        );
      }
      if (typeof auth.integrityMac !== 'string' || !/^[0-9a-f]{64}$/i.test(auth.integrityMac)) {
        throw new BroadcastAuthorizationError(
          'INVALID_INTEGRITY_MAC',
          'BroadcastAuthorization is missing or carries a malformed HMAC-SHA256 integrityMac.'
        );
      }
      const secretBuf = typeof integritySecret === 'string'
        ? Buffer.from(integritySecret, 'utf8')
        : integritySecret;
      if (secretBuf.length < 16) {
        throw new BroadcastAuthorizationError(
          'WEAK_INTEGRITY_SECRET',
          'integritySecret must be at least 16 bytes for HMAC-SHA256 verification.'
        );
      }
      const { integrityMac, ...payload } = auth;
      const digest = this.computeAuthorizationPayloadDigest(payload);
      const expectedMac = createHmac('sha256', secretBuf).update(digest).digest();
      const actualMac = Buffer.from(integrityMac, 'hex');
      if (expectedMac.length !== actualMac.length || !timingSafeEqual(expectedMac, actualMac)) {
        throw new BroadcastAuthorizationError(
          'INTEGRITY_MAC_MISMATCH',
          'BroadcastAuthorization integrityMac failed HMAC-SHA256 verification (tampered payload).'
        );
      }
    }

    // Task 164CN (TS-H-02): Re-enforce simulation and readiness terminal pass states on verification
    this.assertSimulationAndReadinessPassed(auth);

    const store = replayStore ?? resolveDefaultDurableReplayStore({ scope: 'broadcast-authorizations' });
    let alreadyConsumed = false;
    try {
      alreadyConsumed = store.hasConsumedBroadcastAuthorization(auth.authorizationId);
    } catch (err: any) {
      throw new BroadcastAuthorizationError(
        'DURABLE_REPLAY_STORE_FAILURE',
        `Failed checking durable authorization replay state (${err?.message || err}).`
      );
    }
    if (alreadyConsumed) {
      throw new BroadcastAuthorizationError(
        'AUTHORIZATION_REPLAYED',
        `BroadcastAuthorization "${auth.authorizationId}" has already been consumed.`
      );
    }

    const now = context.currentTimeMs ?? Date.now();
    if (!Number.isFinite(now) || now <= 0) {
      throw new BroadcastAuthorizationError('INVALID_CURRENT_TIMESTAMP', `Invalid context currentTimeMs (${now}).`);
    }

    // 1. Check Authorization TTL & 60s Hard Ceiling
    if (!Number.isFinite(auth.authorizedAt) || !Number.isFinite(auth.validUntil) || auth.authorizedAt > now) {
      throw new BroadcastAuthorizationError('INVALID_FUTURE_AUTHORIZATION_TIMESTAMP', `Authorization issuedAt (${auth.authorizedAt}) is invalid or in the future (now: ${now}).`);
    }
    if (auth.validUntil - auth.authorizedAt > this.AUTHORIZATION_VALIDITY_MS) {
      throw new BroadcastAuthorizationError('AUTHORIZATION_TTL_EXCEEDS_CEILING', `Authorization window (${auth.validUntil - auth.authorizedAt}ms) exceeds max ${this.AUTHORIZATION_VALIDITY_MS}ms.`);
    }
    if (now > auth.validUntil) {
      throw new BroadcastAuthorizationError('AUTHORIZATION_EXPIRED', `Authorization expired at ${auth.validUntil} (current time: ${now}).`, { validUntil: auth.validUntil, now });
    }

    // 2. Check Simulation Freshness (<= 60s, non-future)
    if (typeof auth.simulationTimestamp !== 'number' || !Number.isFinite(auth.simulationTimestamp) || auth.simulationTimestamp <= 0) {
      throw new BroadcastAuthorizationError('MISSING_SIMULATION_TIMESTAMP', 'Broadcast blocked: Missing authoritative simulationTimestamp.');
    }
    if (auth.simulationTimestamp > now) {
      throw new BroadcastAuthorizationError('INVALID_FUTURE_SIMULATION_TIMESTAMP', `Simulation timestamp (${auth.simulationTimestamp}) is in the future (now: ${now}).`);
    }
    if (now - auth.simulationTimestamp > this.MAX_SIMULATION_AGE_MS) {
      throw new BroadcastAuthorizationError('STALE_SIMULATION_TIMESTAMP', `Simulation age (${now - auth.simulationTimestamp}ms) exceeds max ${this.MAX_SIMULATION_AGE_MS}ms.`);
    }

    // 3. Check Quote Expiry
    if (now > auth.quoteExpiry) {
      throw new BroadcastAuthorizationError('QUOTE_EXPIRED', `Underlying route quote expired at ${auth.quoteExpiry} (current time: ${now}).`, { quoteExpiry: auth.quoteExpiry, now });
    }

    // 4. Check Quote Timestamp Age vs Observed On-Chain Time (<= 60s, zero future tolerance)
    if (
      typeof context.currentChainTimestamp !== 'number' ||
      !Number.isFinite(context.currentChainTimestamp) ||
      context.currentChainTimestamp <= 0
    ) {
      throw new BroadcastAuthorizationError(
        'MISSING_CHAIN_TIMESTAMP',
        'Broadcast blocked: Authoritative currentChainTimestamp observation is required.'
      );
    }
    const currentChainTs = context.currentChainTimestamp;
    if (auth.quoteTimestamp > currentChainTs) {
      throw new BroadcastAuthorizationError('INVALID_FUTURE_QUOTE_TIMESTAMP', `Quote timestamp (${auth.quoteTimestamp}) is in the future relative to chain timestamp (${currentChainTs}).`, { quoteTimestamp: auth.quoteTimestamp, currentChainTs });
    }
    if (currentChainTs - auth.quoteTimestamp > this.MAX_QUOTE_AGE_SEC) {
      throw new BroadcastAuthorizationError('STALE_QUOTE_TIMESTAMP', `Quote timestamp (${auth.quoteTimestamp}) is too old relative to chain timestamp (${currentChainTs}, max ${this.MAX_QUOTE_AGE_SEC}s).`, { quoteTimestamp: auth.quoteTimestamp, currentChainTs });
    }

    // 4. Verify Chain IDs
    if (context.sourceChainId !== auth.sourceChainId) {
      throw new BroadcastAuthorizationError('SOURCE_CHAIN_MISMATCH', `Context sourceChainId (${context.sourceChainId}) does not match authorized (${auth.sourceChainId}).`);
    }
    if (context.destinationChainId !== auth.destinationChainId) {
      throw new BroadcastAuthorizationError('DESTINATION_CHAIN_MISMATCH', `Context destinationChainId (${context.destinationChainId}) does not match authorized (${auth.destinationChainId}).`);
    }

    // 5. Verify Signer & Recipient
    const normalizedContextSigner = getAddress(context.signerAddress);
    const normalizedContextRecipient = getAddress(context.recipientAddress);

    if (normalizedContextSigner !== auth.signerAddress) {
      throw new BroadcastAuthorizationError('SIGNER_MISMATCH', `Context signer (${normalizedContextSigner}) does not match authorized (${auth.signerAddress}).`);
    }
    if (normalizedContextRecipient !== auth.recipientAddress) {
      throw new BroadcastAuthorizationError('RECIPIENT_MISMATCH', `Context recipient (${normalizedContextRecipient}) does not match authorized (${auth.recipientAddress}).`);
    }

    // 6. Verify Tokens & SpokePool
    const normalizedContextToken = getAddress(context.sourceToken);
    const normalizedContextDestToken = getAddress(context.destinationToken);
    const normalizedContextSpokePool = getAddress(context.sourceSpokePool);

    if (normalizedContextToken !== auth.sourceToken) {
      throw new BroadcastAuthorizationError('SOURCE_TOKEN_MISMATCH', `Context sourceToken (${normalizedContextToken}) does not match authorized (${auth.sourceToken}).`);
    }
    if (normalizedContextDestToken !== auth.destinationToken) {
      throw new BroadcastAuthorizationError('DEST_TOKEN_MISMATCH', `Context destinationToken (${normalizedContextDestToken}) does not match authorized (${auth.destinationToken}).`);
    }
    if (normalizedContextSpokePool !== auth.sourceSpokePool) {
      throw new BroadcastAuthorizationError('SPOKE_POOL_MISMATCH', `Context spokePool (${normalizedContextSpokePool}) does not match authorized (${auth.sourceSpokePool}).`);
    }

    // 7. Verify Amount
    if (context.inputAmountRaw !== auth.inputAmountRaw) {
      throw new BroadcastAuthorizationError('AMOUNT_MISMATCH', `Context amount (${context.inputAmountRaw}) does not match authorized (${auth.inputAmountRaw}).`);
    }

    // 8. Calldata Integrity Hash & Execution Parameter Verification
    const contextCalldataHash = this.computeCalldataHash(context.calldata);
    if (contextCalldataHash !== auth.calldataHash) {
      throw new BroadcastAuthorizationError('CALLDATA_HASH_MISMATCH', `Calldata has been modified post-authorization! (Expected: ${auth.calldataHash}, Actual: ${contextCalldataHash})`);
    }
    // Task 164CN (TS-H-01): Fail-closed symmetric parity for nonce, gasLimit, maxFeePerGas, maxPriorityFeePerGas.
    // If either auth or context supplies a parameter, the counterpart MUST also supply it and match exactly.
    if (auth.nonce !== undefined || context.nonce !== undefined) {
      if (auth.nonce === undefined || context.nonce === undefined || auth.nonce !== context.nonce) {
        throw new BroadcastAuthorizationError(
          'NONCE_MISMATCH',
          `Context nonce (${String(context.nonce)}) does not match authorized (${String(auth.nonce)}).`
        );
      }
    }
    if (auth.gasLimit !== undefined || context.gasLimit !== undefined) {
      if (
        auth.gasLimit === undefined ||
        context.gasLimit === undefined ||
        String(context.gasLimit) !== auth.gasLimit
      ) {
        throw new BroadcastAuthorizationError(
          'GAS_LIMIT_MISMATCH',
          `Context gasLimit (${String(context.gasLimit)}) does not match authorized (${String(auth.gasLimit)}).`
        );
      }
    }
    if (auth.maxFeePerGas !== undefined || context.maxFeePerGas !== undefined) {
      if (
        auth.maxFeePerGas === undefined ||
        context.maxFeePerGas === undefined ||
        String(context.maxFeePerGas) !== auth.maxFeePerGas
      ) {
        throw new BroadcastAuthorizationError(
          'MAX_FEE_MISMATCH',
          `Context maxFeePerGas (${String(context.maxFeePerGas)}) does not match authorized (${String(auth.maxFeePerGas)}).`
        );
      }
    }
    if (auth.maxPriorityFeePerGas !== undefined || context.maxPriorityFeePerGas !== undefined) {
      if (
        auth.maxPriorityFeePerGas === undefined ||
        context.maxPriorityFeePerGas === undefined ||
        String(context.maxPriorityFeePerGas) !== auth.maxPriorityFeePerGas
      ) {
        throw new BroadcastAuthorizationError(
          'MAX_PRIORITY_FEE_MISMATCH',
          `Context maxPriorityFeePerGas (${String(context.maxPriorityFeePerGas)}) does not match authorized (${String(auth.maxPriorityFeePerGas)}).`
        );
      }
    }

    return {
      authorized: true,
      calldataHash: auth.calldataHash,
      authorizedAt: auth.authorizedAt
    };
  }

  /**
   * Verifies and atomically consumes a single-use BroadcastAuthorization in
   * durable SQLite storage before transaction signing or broadcast.
   */
  public static consumeAuthorization(
    auth: BroadcastAuthorization | null | undefined,
    context: BroadcastExecutionContext,
    replayStore?: SingleUseReplayStore,
    integritySecret?: string | Buffer
  ): { authorized: true; calldataHash: string; authorizedAt: number } {
    const store = replayStore ?? resolveDefaultDurableReplayStore({ scope: 'broadcast-authorizations' });
    const verified = this.verifyAuthorization(auth, context, store, integritySecret);
    const now = context.currentTimeMs ?? Date.now();

    try {
      store.consumeBroadcastAuthorizationAtomic({
        authorizationId: auth!.authorizationId,
        sourceChainId: auth!.sourceChainId,
        destinationChainId: auth!.destinationChainId,
        signerAddress: auth!.signerAddress,
        calldataHash: verified.calldataHash,
        expiresAtMs: auth!.validUntil,
        consumedAtMs: now
      });
    } catch (err: any) {
      if (err instanceof BroadcastAuthorizationError) {
        throw err;
      }
      if (err instanceof AuthorizationBoundaryBreachError && err.message.includes('AUTHORIZATION_REPLAYED')) {
        throw new BroadcastAuthorizationError(
          'AUTHORIZATION_REPLAYED',
          `BroadcastAuthorization "${auth!.authorizationId}" has already been consumed.`
        );
      }
      throw new BroadcastAuthorizationError(
        'DURABLE_REPLAY_STORE_FAILURE',
        `Durable authorization consumption failed (${err?.message || err}).`
      );
    }

    return verified;
  }

  /**
   * Secure wrapper: intercept transaction broadcast and execute only after gate passes
   * with durable atomic single-use authorizationId replay lock.
   */
  public static async executeWithGate<T>(
    auth: BroadcastAuthorization | null | undefined,
    context: BroadcastExecutionContext,
    broadcastFn: () => Promise<T>,
    replayStore?: SingleUseReplayStore,
    integritySecret?: string | Buffer
  ): Promise<T> {
    this.consumeAuthorization(auth, context, replayStore, integritySecret);
    return await broadcastFn();
  }
}
