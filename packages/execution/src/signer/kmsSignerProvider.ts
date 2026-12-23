import {
    ISecureSignerProvider,
    SignerEnvironment,
    KmsProviderType,
    SignerPolicy,
    TokenCapPolicyRule,
    KmsSigningRequest,
    KmsSignedTransaction
} from './signerInterface';
import {
    Q5_APPROVED_MAX_FRESHNESS_MS,
    Q5_APPROVED_MAX_FRESHNESS_SECONDS,
    Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
    SingleUseConfirmationTokenRegistry,
    assertValidConfirmationHmacSecret,
    evaluateTurnkeyEmergencyRevocation,
    makeTokenCapPolicyKey,
    validateQ5ReserveAndWalletFloor
} from './q5PolicyConstants';
import type { SingleUseReplayStore } from '../security/durableReplayStore';
import {
    validateEvmAddress,
    ZERO_ADDRESS,
    EVM_WRAPPED_NATIVE_TOKENS,
    AuthorizationBoundaryBreachError,
    InsufficientNativeReserveError,
    QuoteFreshnessExpiredError,
    SecurityPolicyViolationError,
    ChainIdMismatchError,
    isAnvilDevelopmentAddress
} from '@elis/contracts';
import { defaultAuthoritativeTokenRegistry } from '@elis/tokens';
import { WRAPPED_NATIVE_ADDRESSES } from '@elis/routing';
import {
    Transaction,
    Signature,
    Interface,
    hashMessage,
    recoverAddress,
    getBytes,
    keccak256,
    zeroPadValue
} from 'ethers';

const SECP256K1_HALF_N = BigInt('0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0');
const HEX_EVEN_REGEX = /^0x([0-9a-fA-F]{2})*$/;
const SCALAR_EVEN_HEX_REGEX = /^0x([0-9a-fA-F]{2}){1,32}$/;
const BYTES32_HEX_REGEX = /^0x[0-9a-fA-F]{64}$/;
const UNBOUNDED_UINT256_THRESHOLD = 1n << 255n;
const UNBOUNDED_UINT160_THRESHOLD = 1n << 159n;

export const DEFAULT_EIP1559_TX_DEFAULTS = Object.freeze({
    nonce: 0,
    gasLimit: 21000n,
    maxFeePerGas: 0n,
    maxPriorityFeePerGas: 0n
});

interface CalldataAggregateState {
    readonly approvalTotalsByTokenSpender: Map<string, bigint>;
    readonly transferTotalsByToken: Map<string, bigint>;
    hasApprovalOrCancel: boolean;
}

interface CalldataValidationContext {
    readonly policy: SignerPolicy;
    readonly request: KmsSigningRequest;
    readonly nowSec: number;
    readonly aggregate: CalldataAggregateState;
    readonly signerAddress?: string;
    readonly insideDeadlineProtectedMulticall?: boolean;
}

function assertAuthorizedRecipient(recipient: string, ctx: CalldataValidationContext, label: string): void {
    validateEvmAddress(recipient, label);
    if (recipient.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        throw new SecurityPolicyViolationError(`KMS Signer Policy Breach: ${label} cannot be zero address`, ['calldata', 'recipient']);
    }
    if (ctx.signerAddress && recipient.toLowerCase() !== ctx.signerAddress.toLowerCase()) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} "${recipient}" does not match authorized signer "${ctx.signerAddress}"`,
            ['calldata', 'recipient']
        );
    }
}

interface CalldataSelectorSpec {
    readonly name: string;
    readonly fnName: string;
    readonly iface: Interface;
    readonly exactByteLength: number | null;
    readonly validate: (decoded: readonly unknown[], ctx: CalldataValidationContext) => void;
}

function addAggregate(map: Map<string, bigint>, key: string, delta: bigint): bigint {
    const next = (map.get(key) ?? 0n) + delta;
    map.set(key, next);
    return next;
}

function resolveTokenPolicyOrThrow(
    policy: SignerPolicy,
    chainId: number,
    tokenAddress: string,
    label: string
): TokenCapPolicyRule | null {
    validateEvmAddress(tokenAddress, `${label} Token Address`);
    if (tokenAddress.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} token address cannot be zero address`,
            ['calldata']
        );
    }

    if (policy.tokenCapPolicies) {
        const key = makeTokenCapPolicyKey(chainId, tokenAddress);
        const rule = policy.tokenCapPolicies[key];
        if (!rule) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: Unlisted token ${tokenAddress} on chain ${chainId} has zero authorized spend`,
                ['calldata', 'tokenCapPolicies']
            );
        }
        if (rule.chainId !== chainId || rule.tokenAddress.toLowerCase() !== tokenAddress.toLowerCase()) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: Token policy entry mismatch for ${key}`,
                ['tokenCapPolicies']
            );
        }
        return rule;
    }

    throw new SecurityPolicyViolationError(
        `KMS Signer Policy Breach: Token policy map (tokenCapPolicies keyed by chainId+tokenAddress) is required for ${label} on token ${tokenAddress}`,
        ['tokenCapPolicies']
    );
}

function assertBoundedApproval(
    tokenAddress: string,
    spenderAddress: string,
    amount: bigint,
    unboundedThreshold: bigint,
    ctx: CalldataValidationContext,
    label: string
): void {
    validateEvmAddress(spenderAddress, `${label} Spender`);
    if (spenderAddress.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        throw new SecurityPolicyViolationError(`KMS Signer Policy Breach: ${label} spender cannot be zero address`, ['calldata']);
    }
    if (!ctx.policy.allowUnboundedApprovals && amount >= unboundedThreshold) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: Unbounded or sentinel-max ${label} (${amount.toString()}) prohibited`,
            ['calldata']
        );
    }

    const tokenRule = resolveTokenPolicyOrThrow(ctx.policy, ctx.request.chainId, tokenAddress, label)!;
    if (amount > tokenRule.maxApprovalAmountRaw) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} (${amount.toString()}) exceeds token maxApprovalAmountRaw (${tokenRule.maxApprovalAmountRaw.toString()}) for ${tokenAddress}`,
            ['calldata']
        );
    }

    const aggKey = `${ctx.request.chainId}:${tokenAddress.toLowerCase()}:${spenderAddress.toLowerCase()}`;
    const totalForSpender = addAggregate(ctx.aggregate.approvalTotalsByTokenSpender, aggKey, amount);
    if (totalForSpender > tokenRule.maxApprovalAmountRaw) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: Aggregate ${label} (${totalForSpender.toString()}) exceeds token maxApprovalAmountRaw (${tokenRule.maxApprovalAmountRaw.toString()})`,
            ['calldata']
        );
    }

    if (ctx.request.expectedStepTokenAddress) {
        if (ctx.request.expectedStepTokenAddress.toLowerCase() !== tokenAddress.toLowerCase()) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `Approval token ${tokenAddress} does not match authorized step token ${ctx.request.expectedStepTokenAddress}`
            );
        }
    }
    if (ctx.request.expectedStepSpenderAddress) {
        if (ctx.request.expectedStepSpenderAddress.toLowerCase() !== spenderAddress.toLowerCase()) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `Approval spender ${spenderAddress} does not match authorized step spender ${ctx.request.expectedStepSpenderAddress}`
            );
        }
    }
    if (ctx.request.expectedStepAmountRaw !== undefined) {
        if (amount !== ctx.request.expectedStepAmountRaw) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `Exact approval policy breach: ${amount.toString()} !== authorized step amount ${ctx.request.expectedStepAmountRaw.toString()}`
            );
        }
    } else if (tokenRule.exactApprovalOnly) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `Exact approval policy requires expectedStepAmountRaw for ${label}`
        );
    }

    ctx.aggregate.hasApprovalOrCancel = true;
}

function assertBoundedTokenTransfer(
    tokenAddress: string,
    amount: bigint,
    ctx: CalldataValidationContext,
    label: string
): void {
    if (amount <= 0n) {
        throw new SecurityPolicyViolationError(`KMS Signer Policy Breach: ${label} amount must be > 0`, ['calldata']);
    }

    const tokenRule = resolveTokenPolicyOrThrow(ctx.policy, ctx.request.chainId, tokenAddress, label)!;
    if (amount > tokenRule.maxTransferAmountRaw) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} (${amount.toString()}) exceeds token maxTransferAmountRaw (${tokenRule.maxTransferAmountRaw.toString()}) for ${tokenAddress}`,
            ['calldata']
        );
    }

    const aggKey = `${ctx.request.chainId}:${tokenAddress.toLowerCase()}`;
    const cumulative = addAggregate(ctx.aggregate.transferTotalsByToken, aggKey, amount);
    if (cumulative > tokenRule.maxTransferAmountRaw) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: Aggregate ${label} (${cumulative.toString()}) exceeds token maxTransferAmountRaw (${tokenRule.maxTransferAmountRaw.toString()})`,
            ['calldata']
        );
    }

    if (ctx.request.expectedStepTokenAddress) {
        if (ctx.request.expectedStepTokenAddress.toLowerCase() !== tokenAddress.toLowerCase()) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `${label} token ${tokenAddress} does not match authorized step token ${ctx.request.expectedStepTokenAddress}`
            );
        }
    }
    if (ctx.request.expectedStepAmountRaw !== undefined && amount !== ctx.request.expectedStepAmountRaw) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            `${label} amount (${amount.toString()}) does not match authorized step amount (${ctx.request.expectedStepAmountRaw.toString()})`
        );
    }
}

function resolveCanonicalWrappedNativeAddress(chainId: number): string {
    const fromContracts = EVM_WRAPPED_NATIVE_TOKENS[chainId];
    if (fromContracts) {
        return fromContracts;
    }
    const fromRegistry = defaultAuthoritativeTokenRegistry.getWrappedNativeToken(String(chainId));
    if (fromRegistry?.address) {
        return fromRegistry.address;
    }
    const fromRouting = WRAPPED_NATIVE_ADDRESSES[chainId];
    if (fromRouting) {
        return fromRouting;
    }
    throw new SecurityPolicyViolationError(
        `KMS Signer Policy Breach: Canonical wrapped native token address unavailable for chainId ${chainId}`,
        ['calldata', 'chainId']
    );
}

function assertCanonicalWrappedNativeToken(tokenAddress: string, chainId: number, label: string): void {
    validateEvmAddress(tokenAddress, `${label} Wrapped Native Token`);
    if (tokenAddress.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} native inputToken cannot be zero address`,
            ['calldata.inputToken']
        );
    }
    const canonicalWrapped = resolveCanonicalWrappedNativeAddress(chainId);
    if (tokenAddress.toLowerCase() !== canonicalWrapped.toLowerCase()) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} native token "${tokenAddress}" does not match canonical wrapped native "${canonicalWrapped}" on chain ${chainId}`,
            ['calldata.inputToken']
        );
    }
}

function validateDeadlineAgainstQ5(deadline: bigint, ctx: CalldataValidationContext, label: string): void {
    const maxDeadlineSec = BigInt(ctx.nowSec + Q5_APPROVED_MAX_FRESHNESS_SECONDS);
    if (deadline < BigInt(ctx.nowSec)) {
        throw new QuoteFreshnessExpiredError(
            0,
            Q5_APPROVED_MAX_FRESHNESS_MS,
            `${label} deadline (${deadline.toString()}) is already expired relative to ${ctx.nowSec}`
        );
    }
    if (deadline > maxDeadlineSec) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} deadline (${deadline.toString()}) exceeds authorized ${Q5_APPROVED_MAX_FRESHNESS_SECONDS}s horizon (${maxDeadlineSec.toString()})`,
            ['calldata.deadline']
        );
    }
}

function assertValidSlippageBps(
    bps: unknown,
    contextLabel: string,
    fieldPath: string
): number {
    if (bps === undefined || bps === null) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${contextLabel} requires an explicit owner-approved slippage ceiling (> 0 and < 10000 bps); undefined slippage fails closed`,
            [fieldPath]
        );
    }
    if (typeof bps !== 'number' || !Number.isSafeInteger(bps) || bps <= 0 || bps >= 10000) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${contextLabel} (${String(bps)}) must be a safe integer strictly between 1 and 9999 bps`,
            [fieldPath]
        );
    }
    return bps;
}

function validateMinimumOutAndIntent(minOut: bigint, ctx: CalldataValidationContext, label: string): void {
    if (!ctx || !ctx.policy || typeof ctx.policy !== 'object') {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} signer policy is missing`,
            ['policy']
        );
    }
    // Fail closed: swap/bridge/unwrap paths require an explicit owner-approved maxSlippageBps in (0, 10000).
    const policyMaxSlippageBps = assertValidSlippageBps(
        ctx.policy.maxSlippageBps,
        `${label} policy.maxSlippageBps`,
        'policy.maxSlippageBps'
    );
    if (minOut <= 0n) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} minimum output must be > 0`,
            ['calldata.amountOutMinimum']
        );
    }
    if (ctx.request.expectedMinimumAmountOutRaw !== undefined) {
        if (typeof ctx.request.expectedMinimumAmountOutRaw !== 'bigint' || ctx.request.expectedMinimumAmountOutRaw <= 0n) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: ${label} expectedMinimumAmountOutRaw must be a positive bigint`,
                ['request.expectedMinimumAmountOutRaw']
            );
        }
        if (minOut < ctx.request.expectedMinimumAmountOutRaw) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: ${label} minimum output (${minOut.toString()}) is below authorized floor (${ctx.request.expectedMinimumAmountOutRaw.toString()})`,
                ['calldata.amountOutMinimum']
            );
        }
    }
    let effectiveMaxSlippageBps = policyMaxSlippageBps;
    if (ctx.request.slippageBps !== undefined) {
        const requestSlippageBps = assertValidSlippageBps(
            ctx.request.slippageBps,
            `${label} request.slippageBps`,
            'request.slippageBps'
        );
        if (requestSlippageBps > policyMaxSlippageBps) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: ${label} request.slippageBps (${requestSlippageBps}) exceeds policy maxSlippageBps (${policyMaxSlippageBps})`,
                ['request.slippageBps', 'policy.maxSlippageBps']
            );
        }
        effectiveMaxSlippageBps = requestSlippageBps;
    }
    // Fail closed: omitting quotedAmountOutRaw cannot bypass policy maxSlippageBps on swap/bridge paths.
    if (typeof ctx.request.quotedAmountOutRaw !== 'bigint' || ctx.request.quotedAmountOutRaw <= 0n) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} requires explicit positive bigint quotedAmountOutRaw to enforce maxSlippageBps (${policyMaxSlippageBps})`,
            ['request.quotedAmountOutRaw']
        );
    }
    if (minOut > ctx.request.quotedAmountOutRaw) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} minimum output (${minOut.toString()}) exceeds quoted output (${ctx.request.quotedAmountOutRaw.toString()})`,
            ['calldata.amountOutMinimum']
        );
    }
    // Conservative ceiling division ensures minimum output never undershoots the mathematical slippage boundary on any raw amount.
    const minRequiredBySlippage =
        (ctx.request.quotedAmountOutRaw * BigInt(10000 - effectiveMaxSlippageBps) + 9999n) / 10000n;
    if (minOut < minRequiredBySlippage) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: ${label} minimum output (${minOut.toString()}) violates policy maxSlippageBps (${policyMaxSlippageBps}) / effective slippage (${effectiveMaxSlippageBps} bps, min required ${minRequiredBySlippage.toString()})`,
            ['calldata.amountOutMinimum']
        );
    }
}

const CALLDATA_IFACES = {
    erc20Approve: new Interface(['function approve(address spender, uint256 amount)']),
    erc20Transfer: new Interface(['function transfer(address to, uint256 amount)']),
    erc20TransferFrom: new Interface(['function transferFrom(address from, address to, uint256 amount)']),
    increaseAllowance: new Interface(['function increaseAllowance(address spender, uint256 addedValue)']),
    decreaseAllowance: new Interface(['function decreaseAllowance(address spender, uint256 subtractedValue)']),
    permit2Approve: new Interface(['function approve(address token, address spender, uint160 amount, uint48 expiration)']),
    setApprovalForAll: new Interface(['function setApprovalForAll(address operator, bool approved)']),
    eip2612Permit: new Interface(['function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)']),
    daiPermit: new Interface(['function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)']),
    permit2PermitSingle: new Interface([
        'function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) permitSingle, bytes signature)'
    ]),
    permit2PermitBatch: new Interface([
        'function permit(address owner, ((address token, uint160 amount, uint48 expiration, uint48 nonce)[] details, address spender, uint256 sigDeadline) permitBatch, bytes signature)'
    ]),
    elisRouterSwap: new Interface([
        'function swap((uint8 protocol, address tokenIn, address tokenOut, uint24 feeTier, uint256 amountIn, uint256 amountOutMinimum, address recipient, uint256 deadline) params)'
    ]),
    v2SwapExactTokensForTokens: new Interface([
        'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, uint24[] feeBpsPath, address to, uint256 deadline)'
    ]),
    v2SwapExactEthForTokens: new Interface([
        'function swapExactETHForTokens(uint256 amountOutMin, address[] path, uint24[] feeBpsPath, address to, uint256 deadline)'
    ]),
    v2SwapExactTokensForEth: new Interface([
        'function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, uint24[] feeBpsPath, address to, uint256 deadline)'
    ]),
    v3ExactInputSingleDeadline: new Interface([
        'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96))'
    ]),
    v3ExactInputSingleNoDeadline: new Interface([
        'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96))'
    ]),
    unwrapWeth9: new Interface(['function unwrapWETH9(uint256 amountMinimum, address recipient)']),
    refundEth: new Interface(['function refundETH()']),
    initiateCrossChainSwap: new Interface([
        'function initiateCrossChainSwap((string destinationChain, address sourceToken, string destinationToken, uint256 amountIn, uint256 minAmountOut, address recipient, uint256 deadline, uint256 nonce) params)'
    ]),
    acrossDepositV3: new Interface([
        'function depositV3(address depositor, address recipient, address inputToken, address outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, address exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes message)'
    ]),
    multicall: new Interface(['function multicall(bytes[] data)']),
    multicallWithDeadline: new Interface(['function multicall(uint256 deadline, bytes[] data)'])
};

const CALLDATA_SELECTOR_TABLE: Readonly<Record<string, CalldataSelectorSpec>> = {
    '0x095ea7b3': {
        name: 'ERC20.approve(address,uint256)',
        fnName: 'approve',
        iface: CALLDATA_IFACES.erc20Approve,
        exactByteLength: 4 + 32 * 2,
        validate: (decoded, ctx) => {
            assertBoundedApproval(
                ctx.request.to,
                String(decoded[0]),
                BigInt(decoded[1] as bigint),
                UNBOUNDED_UINT256_THRESHOLD,
                ctx,
                'ERC-20 approve'
            );
        }
    },
    '0xa9059cbb': {
        name: 'ERC20.transfer(address,uint256)',
        fnName: 'transfer',
        iface: CALLDATA_IFACES.erc20Transfer,
        exactByteLength: 4 + 32 * 2,
        validate: (decoded, ctx) => {
            const recipient = String(decoded[0]);
            validateEvmAddress(recipient, 'ERC-20 transfer recipient');
            if (recipient.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: ERC-20 transfer recipient cannot be zero address', ['calldata']);
            }
            assertBoundedTokenTransfer(ctx.request.to, BigInt(decoded[1] as bigint), ctx, 'ERC-20 transfer');
        }
    },
    '0x23b872dd': {
        name: 'ERC20.transferFrom(address,address,uint256)',
        fnName: 'transferFrom',
        iface: CALLDATA_IFACES.erc20TransferFrom,
        exactByteLength: 4 + 32 * 3,
        validate: (decoded, ctx) => {
            const from = String(decoded[0]);
            const to = String(decoded[1]);
            validateEvmAddress(from, 'ERC-20 transferFrom sender');
            validateEvmAddress(to, 'ERC-20 transferFrom recipient');
            if (from.toLowerCase() === ZERO_ADDRESS.toLowerCase() || to.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: ERC-20 transferFrom addresses cannot be zero address', ['calldata']);
            }
            assertBoundedTokenTransfer(ctx.request.to, BigInt(decoded[2] as bigint), ctx, 'ERC-20 transferFrom');
        }
    },
    '0x39509351': {
        name: 'ERC20.increaseAllowance(address,uint256)',
        fnName: 'increaseAllowance',
        iface: CALLDATA_IFACES.increaseAllowance,
        exactByteLength: 4 + 32 * 2,
        validate: (decoded, ctx) => {
            assertBoundedApproval(
                ctx.request.to,
                String(decoded[0]),
                BigInt(decoded[1] as bigint),
                UNBOUNDED_UINT256_THRESHOLD,
                ctx,
                'ERC-20 increaseAllowance'
            );
        }
    },
    '0xa457c2d7': {
        name: 'ERC20.decreaseAllowance(address,uint256)',
        fnName: 'decreaseAllowance',
        iface: CALLDATA_IFACES.decreaseAllowance,
        exactByteLength: 4 + 32 * 2,
        validate: (_decoded, ctx) => {
            ctx.aggregate.hasApprovalOrCancel = true;
        }
    },
    '0x87517c45': {
        name: 'Permit2.approve(address,address,uint160,uint48)',
        fnName: 'approve',
        iface: CALLDATA_IFACES.permit2Approve,
        exactByteLength: 4 + 32 * 4,
        validate: (decoded, ctx) => {
            assertBoundedApproval(
                String(decoded[0]),
                String(decoded[1]),
                BigInt(decoded[2] as bigint),
                UNBOUNDED_UINT160_THRESHOLD,
                ctx,
                'Permit2 approve'
            );
        }
    },
    '0xa22cb465': {
        name: 'Operator.setApprovalForAll(address,bool)',
        fnName: 'setApprovalForAll',
        iface: CALLDATA_IFACES.setApprovalForAll,
        exactByteLength: 4 + 32 * 2,
        validate: (decoded, ctx) => {
            const approved = Boolean(decoded[1]);
            if (!ctx.policy.allowUnboundedApprovals && approved) {
                throw new SecurityPolicyViolationError(
                    'KMS Signer Policy Breach: Unbounded operator setApprovalForAll(address,true) prohibited',
                    ['calldata']
                );
            }
            ctx.aggregate.hasApprovalOrCancel = true;
        }
    },
    '0xd505accf': {
        name: 'EIP2612.permit',
        fnName: 'permit',
        iface: CALLDATA_IFACES.eip2612Permit,
        exactByteLength: 4 + 32 * 7,
        validate: (decoded, ctx) => {
            validateDeadlineAgainstQ5(BigInt(decoded[3] as bigint), ctx, 'EIP-2612 permit');
            assertBoundedApproval(
                ctx.request.to,
                String(decoded[1]),
                BigInt(decoded[2] as bigint),
                UNBOUNDED_UINT256_THRESHOLD,
                ctx,
                'EIP-2612 permit'
            );
        }
    },
    '0x8fcbaf0c': {
        name: 'Dai.permit',
        fnName: 'permit',
        iface: CALLDATA_IFACES.daiPermit,
        exactByteLength: 4 + 32 * 8,
        validate: (decoded, ctx) => {
            const holder = String(decoded[0]);
            const spender = String(decoded[1]);
            const expiry = BigInt(decoded[3] as bigint);
            const allowed = Boolean(decoded[4]);
            assertAuthorizedRecipient(holder, ctx, 'Dai.permit holder');
            validateDeadlineAgainstQ5(expiry, ctx, allowed ? 'Dai.permit' : 'Dai.permit revoke');
            if (!ctx.policy.allowUnboundedApprovals && allowed) {
                throw new SecurityPolicyViolationError(
                    'KMS Signer Policy Breach: Unbounded Dai permit(allowed=true) prohibited',
                    ['calldata']
                );
            }
            const boundedAmount = allowed ? UNBOUNDED_UINT256_THRESHOLD : 0n;
            assertBoundedApproval(
                ctx.request.to,
                spender,
                boundedAmount,
                UNBOUNDED_UINT256_THRESHOLD,
                ctx,
                allowed ? 'Dai.permit' : 'Dai.permit revoke'
            );
            ctx.aggregate.hasApprovalOrCancel = true;
        }
    },
    '0x2b67b570': {
        name: 'Permit2.permit(PermitSingle)',
        fnName: 'permit',
        iface: CALLDATA_IFACES.permit2PermitSingle,
        exactByteLength: null,
        validate: (decoded, ctx) => {
            const permitSingle = decoded[1] as { details?: { token?: string; amount?: bigint }; spender?: string; sigDeadline?: bigint };
            if (!permitSingle?.details?.token || permitSingle.details.amount === undefined || !permitSingle.spender) {
                throw new SecurityPolicyViolationError(
                    'KMS Signer Policy Breach: Malformed Permit2 PermitSingle details payload',
                    ['calldata']
                );
            }
            if (permitSingle.sigDeadline !== undefined) {
                validateDeadlineAgainstQ5(BigInt(permitSingle.sigDeadline), ctx, 'Permit2 PermitSingle');
            }
            assertBoundedApproval(
                permitSingle.details.token,
                permitSingle.spender,
                BigInt(permitSingle.details.amount),
                UNBOUNDED_UINT160_THRESHOLD,
                ctx,
                'Permit2 PermitSingle'
            );
        }
    },
    '0x2a2d80d1': {
        name: 'Permit2.permit(PermitBatch)',
        fnName: 'permit',
        iface: CALLDATA_IFACES.permit2PermitBatch,
        exactByteLength: null,
        validate: (decoded, ctx) => {
            const permitBatch = decoded[1] as {
                details?: ReadonlyArray<{ token?: string; amount?: bigint }>;
                spender?: string;
                sigDeadline?: bigint;
            };
            if (!permitBatch?.details || permitBatch.details.length === 0 || !permitBatch.spender) {
                throw new SecurityPolicyViolationError(
                    'KMS Signer Policy Breach: Malformed Permit2 PermitBatch details payload',
                    ['calldata']
                );
            }
            if (permitBatch.sigDeadline !== undefined) {
                validateDeadlineAgainstQ5(BigInt(permitBatch.sigDeadline), ctx, 'Permit2 PermitBatch');
            }
            for (const entry of permitBatch.details) {
                if (!entry?.token || entry.amount === undefined) {
                    throw new SecurityPolicyViolationError(
                        'KMS Signer Policy Breach: Malformed Permit2 PermitBatch item missing token or amount',
                        ['calldata']
                    );
                }
                assertBoundedApproval(
                    entry.token,
                    permitBatch.spender,
                    BigInt(entry.amount),
                    UNBOUNDED_UINT160_THRESHOLD,
                    ctx,
                    'Permit2 PermitBatch'
                );
            }
        }
    }
};

function validateSwapLikeCalldata(data: string, selector: string, ctx: CalldataValidationContext): boolean {
    if (selector === CALLDATA_IFACES.elisRouterSwap.getFunction('swap')!.selector.toLowerCase()) {
        const decoded = CALLDATA_IFACES.elisRouterSwap.decodeFunctionData('swap', data);
        const p = decoded[0] as {
            tokenIn: string;
            amountIn: bigint;
            amountOutMinimum: bigint;
            recipient: string;
            deadline: bigint;
        };
        assertAuthorizedRecipient(p.recipient, ctx, 'ElisRouter.swap recipient');
        validateDeadlineAgainstQ5(BigInt(p.deadline), ctx, 'ElisRouter.swap');
        validateMinimumOutAndIntent(BigInt(p.amountOutMinimum), ctx, 'ElisRouter.swap');
        const amountIn = BigInt(p.amountIn);
        if (ctx.request.value > 0n) {
            if (amountIn !== ctx.request.value) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: ElisRouter.swap native amountIn != msg.value', ['calldata', 'value']);
            }
        } else {
            assertBoundedTokenTransfer(p.tokenIn, amountIn, ctx, 'ElisRouter.swap');
        }
        return true;
    }

    if (selector === CALLDATA_IFACES.v2SwapExactTokensForTokens.getFunction('swapExactTokensForTokens')!.selector.toLowerCase()) {
        const decoded = CALLDATA_IFACES.v2SwapExactTokensForTokens.decodeFunctionData('swapExactTokensForTokens', data);
        const amountIn = BigInt(decoded[0] as bigint);
        const minOut = BigInt(decoded[1] as bigint);
        const path = decoded[2] as readonly string[];
        if (!path || path.length < 2) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Invalid swap path', ['calldata']);
        }
        assertAuthorizedRecipient(String(decoded[4]), ctx, 'ElisV2.swapExactTokensForTokens recipient');
        validateDeadlineAgainstQ5(BigInt(decoded[5] as bigint), ctx, 'ElisV2.swapExactTokensForTokens');
        validateMinimumOutAndIntent(minOut, ctx, 'ElisV2.swapExactTokensForTokens');
        assertBoundedTokenTransfer(path[0], amountIn, ctx, 'ElisV2.swapExactTokensForTokens');
        return true;
    }

    if (selector === CALLDATA_IFACES.v2SwapExactEthForTokens.getFunction('swapExactETHForTokens')!.selector.toLowerCase()) {
        const decoded = CALLDATA_IFACES.v2SwapExactEthForTokens.decodeFunctionData('swapExactETHForTokens', data);
        const minOut = BigInt(decoded[0] as bigint);
        const path = decoded[1] as readonly string[];
        if (!path || path.length < 2 || ctx.request.value <= 0n) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Invalid swapExactETHForTokens path or native value', ['calldata', 'value']);
        }
        assertAuthorizedRecipient(String(decoded[3]), ctx, 'ElisV2.swapExactETHForTokens recipient');
        validateDeadlineAgainstQ5(BigInt(decoded[4] as bigint), ctx, 'ElisV2.swapExactETHForTokens');
        validateMinimumOutAndIntent(minOut, ctx, 'ElisV2.swapExactETHForTokens');
        // Task 164CP (TS-M-02): Bind canonical WETH9 & reject zero-address hops
        assertCanonicalWrappedNativeToken(path[0], ctx.request.chainId, 'ElisV2.swapExactETHForTokens');
        for (let i = 1; i < path.length; i++) {
            if (!path[i] || path[i].toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Zero address in swap path', ['calldata']);
            }
        }
        return true;
    }

    if (selector === CALLDATA_IFACES.v2SwapExactTokensForEth.getFunction('swapExactTokensForETH')!.selector.toLowerCase()) {
        const decoded = CALLDATA_IFACES.v2SwapExactTokensForEth.decodeFunctionData('swapExactTokensForETH', data);
        const amountIn = BigInt(decoded[0] as bigint);
        const minOut = BigInt(decoded[1] as bigint);
        const path = decoded[2] as readonly string[];
        if (!path || path.length < 2) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Invalid swapExactTokensForETH path', ['calldata']);
        }
        assertAuthorizedRecipient(String(decoded[4]), ctx, 'ElisV2.swapExactTokensForETH recipient');
        validateDeadlineAgainstQ5(BigInt(decoded[5] as bigint), ctx, 'ElisV2.swapExactTokensForETH');
        validateMinimumOutAndIntent(minOut, ctx, 'ElisV2.swapExactTokensForETH');
        assertBoundedTokenTransfer(path[0], amountIn, ctx, 'ElisV2.swapExactTokensForETH');
        return true;
    }

    if (selector === CALLDATA_IFACES.v3ExactInputSingleDeadline.getFunction('exactInputSingle')!.selector.toLowerCase()) {
        const decoded = CALLDATA_IFACES.v3ExactInputSingleDeadline.decodeFunctionData('exactInputSingle', data);
        const p = decoded[0] as { tokenIn: string; recipient: string; deadline: bigint; amountIn: bigint; amountOutMinimum: bigint };
        assertAuthorizedRecipient(p.recipient, ctx, 'ElisV3.exactInputSingle recipient');
        validateDeadlineAgainstQ5(BigInt(p.deadline), ctx, 'ElisV3.exactInputSingle');
        validateMinimumOutAndIntent(BigInt(p.amountOutMinimum), ctx, 'ElisV3.exactInputSingle');
        if (ctx.request.value > 0n) {
            // Task 164CP (TS-M-02): Canonical wrapped native + exact msg.value parity
            assertCanonicalWrappedNativeToken(p.tokenIn, ctx.request.chainId, 'ElisV3.exactInputSingle');
            if (BigInt(p.amountIn) !== ctx.request.value) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: V3 swap native amountIn != tx.value', ['calldata', 'value']);
            }
        } else {
            assertBoundedTokenTransfer(p.tokenIn, BigInt(p.amountIn), ctx, 'ElisV3.exactInputSingle');
        }
        return true;
    }

    if (selector === CALLDATA_IFACES.v3ExactInputSingleNoDeadline.getFunction('exactInputSingle')!.selector.toLowerCase()) {
        if (!ctx.insideDeadlineProtectedMulticall) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Standalone IV3SwapRouter.exactInputSingle (0x04e45aaf) without a deadline field must be wrapped in deadline-bound multicall(uint256,bytes[])',
                ['calldata.deadline']
            );
        }
        const decoded = CALLDATA_IFACES.v3ExactInputSingleNoDeadline.decodeFunctionData('exactInputSingle', data);
        const p = decoded[0] as { tokenIn: string; recipient: string; amountIn: bigint; amountOutMinimum: bigint };
        assertAuthorizedRecipient(p.recipient, ctx, 'ElisV3.exactInputSingle(V2) recipient');
        validateMinimumOutAndIntent(BigInt(p.amountOutMinimum), ctx, 'ElisV3.exactInputSingle(V2)');
        if (ctx.request.value > 0n) {
            assertCanonicalWrappedNativeToken(p.tokenIn, ctx.request.chainId, 'ElisV3.exactInputSingle(V2)');
            if (BigInt(p.amountIn) !== ctx.request.value) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: V3 swap native amountIn != tx.value', ['calldata', 'value']);
            }
        } else {
            assertBoundedTokenTransfer(p.tokenIn, BigInt(p.amountIn), ctx, 'ElisV3.exactInputSingle(V2)');
        }
        return true;
    }

    if (selector === CALLDATA_IFACES.unwrapWeth9.getFunction('unwrapWETH9')!.selector.toLowerCase()) {
        const decoded = CALLDATA_IFACES.unwrapWeth9.decodeFunctionData('unwrapWETH9', data);
        validateMinimumOutAndIntent(BigInt(decoded[0] as bigint), ctx, 'unwrapWETH9');
        assertAuthorizedRecipient(String(decoded[1]), ctx, 'unwrapWETH9 recipient');
        return true;
    }

    if (selector === CALLDATA_IFACES.refundEth.getFunction('refundETH')!.selector.toLowerCase()) {
        if (data.toLowerCase() !== '0x12210e8a') {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Malformed refundETH calldata', ['calldata']);
        }
        return true;
    }

    if (selector === CALLDATA_IFACES.initiateCrossChainSwap.getFunction('initiateCrossChainSwap')!.selector.toLowerCase()) {
        const decoded = CALLDATA_IFACES.initiateCrossChainSwap.decodeFunctionData('initiateCrossChainSwap', data);
        const p = decoded[0] as { sourceToken: string; amountIn: bigint; minAmountOut: bigint; recipient: string; deadline: bigint };
        assertAuthorizedRecipient(p.recipient, ctx, 'initiateCrossChainSwap recipient');
        validateDeadlineAgainstQ5(BigInt(p.deadline), ctx, 'ElisCrossChainRouter.initiateCrossChainSwap');
        validateMinimumOutAndIntent(BigInt(p.minAmountOut), ctx, 'ElisCrossChainRouter.initiateCrossChainSwap');
        const amountIn = BigInt(p.amountIn);
        if (p.sourceToken.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
            if (amountIn !== ctx.request.value) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: CrossChain native amountIn != tx.value', ['calldata', 'value']);
            }
        } else {
            if (ctx.request.value > 0n) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Unexpected native tx.value on ERC-20 cross-chain swap', ['calldata', 'value']);
            }
            assertBoundedTokenTransfer(p.sourceToken, amountIn, ctx, 'ElisCrossChainRouter.initiateCrossChainSwap');
        }
        return true;
    }

    if (selector === CALLDATA_IFACES.acrossDepositV3.getFunction('depositV3')!.selector.toLowerCase()) {
        const decoded = CALLDATA_IFACES.acrossDepositV3.decodeFunctionData('depositV3', data);
        assertAuthorizedRecipient(String(decoded[0]), ctx, 'Across.depositV3 depositor');
        assertAuthorizedRecipient(String(decoded[1]), ctx, 'Across.depositV3 recipient');
        const inputToken = String(decoded[2]);
        const inputAmount = BigInt(decoded[4] as bigint);
        const outputAmount = BigInt(decoded[5] as bigint);
        const destinationChainId = BigInt(decoded[6] as bigint);
        const quoteTimestamp = BigInt(decoded[8] as bigint);
        const fillDeadline = BigInt(decoded[9] as bigint);
        if (destinationChainId <= 0n || destinationChainId === BigInt(ctx.request.chainId)) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Invalid Across.depositV3 destinationChainId', ['calldata']);
        }
        if (quoteTimestamp <= 0n || quoteTimestamp > BigInt(ctx.nowSec)) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Invalid or future Across.depositV3 quoteTimestamp', ['calldata']);
        }
        validateDeadlineAgainstQ5(fillDeadline, ctx, 'Across.depositV3');
        validateMinimumOutAndIntent(outputAmount, ctx, 'Across.depositV3');
        if (ctx.request.value > 0n) {
            if (inputAmount !== ctx.request.value) {
                throw new SecurityPolicyViolationError(
                    'KMS Signer Policy Breach: Across.depositV3 native inputAmount != tx.value',
                    ['calldata', 'value']
                );
            }
            assertCanonicalWrappedNativeToken(inputToken, ctx.request.chainId, 'Across.depositV3');
        } else {
            assertBoundedTokenTransfer(inputToken, inputAmount, ctx, 'Across.depositV3');
        }
        return true;
    }

    return false;
}

function enforceCalldataPolicy(data: string, ctx: CalldataValidationContext, depth = 0): void {
    if (depth > 2) {
        throw new SecurityPolicyViolationError(
            'KMS Signer Policy Breach: Nested multicall depth exceeded policy limit (max 2)',
            ['calldata']
        );
    }
    const lowerData = data.toLowerCase();
    if (lowerData === '0x') {
        return;
    }
    if (lowerData.length < 10) {
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: Malformed truncated calldata (${lowerData})`,
            ['calldata']
        );
    }
    const selector = lowerData.slice(0, 10);

    if (selector === '0xac9650d8' || selector === '0x5ae401dc') {
        let subCalls: readonly string[];
        try {
            const decoded = selector === '0xac9650d8'
                ? CALLDATA_IFACES.multicall.decodeFunctionData('multicall', data)
                : CALLDATA_IFACES.multicallWithDeadline.decodeFunctionData('multicall', data);
            if (selector === '0x5ae401dc') {
                validateDeadlineAgainstQ5(BigInt(decoded[0] as bigint), ctx, 'multicall');
            }
            subCalls = (selector === '0xac9650d8' ? decoded[0] : decoded[1]) as readonly string[];
        } catch (err: any) {
            if (err instanceof SecurityPolicyViolationError || err instanceof QuoteFreshnessExpiredError) {
                throw err;
            }
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: Malformed multicall ABI encoding (${err?.message || err})`,
                ['calldata']
            );
        }
        if (!Array.isArray(subCalls) || subCalls.length === 0) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Empty multicall payload prohibited', ['calldata']);
        }
        for (const subCall of subCalls) {
            const childCtx: CalldataValidationContext =
                selector === '0x5ae401dc'
                    ? { ...ctx, insideDeadlineProtectedMulticall: true }
                    : ctx;
            enforceCalldataPolicy(subCall, childCtx, depth + 1);
        }
        return;
    }

    const spec = CALLDATA_SELECTOR_TABLE[selector];
    if (spec) {
        const calldataBytes = (lowerData.length - 2) / 2;
        if (spec.exactByteLength !== null && calldataBytes !== spec.exactByteLength) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: Malformed ${spec.name} calldata byte length ${calldataBytes} (expected ${spec.exactByteLength})`,
                ['calldata']
            );
        }
        let decoded: readonly unknown[];
        try {
            decoded = spec.iface.decodeFunctionData(spec.fnName, data);
        } catch (err: any) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: Failed ABI decoding for ${spec.name} (${err?.message || err})`,
                ['calldata']
            );
        }
        spec.validate(decoded, ctx);
        return;
    }

    try {
        if (validateSwapLikeCalldata(data, selector, ctx)) {
            return;
        }
    } catch (err: any) {
        if (
            err instanceof SecurityPolicyViolationError ||
            err instanceof AuthorizationBoundaryBreachError ||
            err instanceof QuoteFreshnessExpiredError
        ) {
            throw err;
        }
        throw new SecurityPolicyViolationError(
            `KMS Signer Policy Breach: Failed ABI decoding for swap/bridge selector ${selector} (${err?.message || err})`,
            ['calldata']
        );
    }

    throw new SecurityPolicyViolationError(
        `KMS Signer Policy Breach: Unsupported, ambiguous, or unrecognized calldata selector ${selector}`,
        ['calldata']
    );
}

function resolveEip1559TxParameters(request: KmsSigningRequest): {
    nonce: number;
    gasLimit: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    accessList: Array<{ address: string; storageKeys: string[] }>;
} {
    return {
        nonce: request.nonce ?? DEFAULT_EIP1559_TX_DEFAULTS.nonce,
        gasLimit: request.gasLimit ?? DEFAULT_EIP1559_TX_DEFAULTS.gasLimit,
        maxFeePerGas: request.maxFeePerGas ?? DEFAULT_EIP1559_TX_DEFAULTS.maxFeePerGas,
        maxPriorityFeePerGas: request.maxPriorityFeePerGas ?? DEFAULT_EIP1559_TX_DEFAULTS.maxPriorityFeePerGas,
        accessList: request.accessList
            ? request.accessList.map((entry) => ({
                address: entry.address,
                storageKeys: [...entry.storageKeys]
            }))
            : []
    };
}

function normalizeYParity(v: number): 0 | 1 {
    if (v === 0 || v === 27) return 0;
    if (v === 1 || v === 28) return 1;
    throw new SecurityPolicyViolationError(
        `KMS Signer: Invalid secp256k1 v/yParity value ${v}; expected 0, 1, 27, or 28`,
        ['signature.v']
    );
}

function normalize32ByteHex(value: string, fieldName: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new SecurityPolicyViolationError(`KMS Signer: Signature ${fieldName} must be non-empty hex`, [fieldName]);
    }
    const clean = value.trim().startsWith('0x') ? value.trim() : `0x${value.trim()}`;
    if (!SCALAR_EVEN_HEX_REGEX.test(clean)) {
        throw new SecurityPolicyViolationError(
            `KMS Signer: Invalid or odd-length ${fieldName} hex scalar encoding`,
            [fieldName]
        );
    }
    let padded: string;
    try {
        padded = zeroPadValue(clean, 32).toLowerCase();
    } catch (err: any) {
        throw new SecurityPolicyViolationError(
            `KMS Signer: Failed to normalize ${fieldName} hex scalar (${err?.message || err})`,
            [fieldName]
        );
    }
    if (BigInt(padded) === 0n) {
        throw new SecurityPolicyViolationError(`KMS Signer: Signature ${fieldName} cannot be zero`, [fieldName]);
    }
    return padded;
}

export interface KmsSignerConfig {
    readonly environment: SignerEnvironment;
    readonly keyId: string;
    readonly providerType: KmsProviderType;
    readonly policy: SignerPolicy;
    readonly addressResolver: () => Promise<string>;
    readonly signatureDelegate: (digest: Uint8Array) => Promise<{ r: string; s: string; v: number }>;
    readonly confirmationTokenRegistry?: SingleUseConfirmationTokenRegistry;
    readonly replayStore?: SingleUseReplayStore;
    readonly replayDbPath?: string;
}

export class KmsSignerProvider implements ISecureSignerProvider {
    public readonly environment: SignerEnvironment;
    public readonly keyId: string;
    public readonly providerType: KmsProviderType;
    private readonly policy: SignerPolicy;
    private readonly addressResolver: () => Promise<string>;
    private readonly signatureDelegate: (digest: Uint8Array) => Promise<{ r: string; s: string; v: number }>;
    private readonly confirmationTokenRegistry: SingleUseConfirmationTokenRegistry;
    private cachedAddress: string | null = null;

    constructor(config: KmsSignerConfig) {
        if (!config.keyId || config.keyId.trim() === '') {
            throw new SecurityPolicyViolationError('KmsSignerProvider: keyId must be a non-empty string', ['keyId']);
        }
        if (!config.policy || typeof config.policy !== 'object') {
            throw new SecurityPolicyViolationError('KmsSignerProvider: policy configuration is required', ['policy']);
        }
        this.environment = config.environment;
        this.keyId = config.keyId;
        this.providerType = config.providerType;
        this.policy = config.policy;
        this.addressResolver = config.addressResolver;
        this.signatureDelegate = config.signatureDelegate;
        this.confirmationTokenRegistry = config.confirmationTokenRegistry ?? new SingleUseConfirmationTokenRegistry({
            replayStore: config.replayStore,
            replayDbPath: config.replayDbPath,
            runtimeEnv: config.policy.runtimeEnv
        });
    }

    public async getAddress(): Promise<string> {
        if (this.cachedAddress) {
            return this.cachedAddress;
        }
        const address = await this.addressResolver();
        validateEvmAddress(address, `KMS Signer Address for Key ${this.keyId}`);
        if (address.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `INVALID_KMS_SIGNER_ADDRESS: KMS key ${this.keyId} resolved to zero address`
            );
        }
        if (this.environment !== 'LOCAL' && isAnvilDevelopmentAddress(address)) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `ANVIL_DEPLOYER_PROHIBITED: KMS key ${this.keyId} resolved to prohibited Anvil development identity ${address}`
            );
        }
        this.cachedAddress = address;
        return address;
    }

    public getSignerPolicy(): SignerPolicy {
        return {
            ...this.policy,
            allowedChainIds: [...this.policy.allowedChainIds],
            destinationAllowlist: [...this.policy.destinationAllowlist],
            tokenCapPolicies: this.policy.tokenCapPolicies ? { ...this.policy.tokenCapPolicies } : undefined
        };
    }

    private isApprovedQ5ReserveBoundsEnforced(): boolean {
        if (
            this.policy.enforceApprovedQ5ReserveBounds !== undefined &&
            typeof this.policy.enforceApprovedQ5ReserveBounds !== 'boolean'
        ) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: enforceApprovedQ5ReserveBounds must be a boolean when provided',
                ['policy.enforceApprovedQ5ReserveBounds']
            );
        }
        return this.policy.enforceApprovedQ5ReserveBounds !== false;
    }

    private assertEmergencyNotRevoked(): void {
        const evalEnv = this.policy.runtimeEnv ?? process.env;
        const rev = evaluateTurnkeyEmergencyRevocation(evalEnv);
        if (rev.state === 'ACTIVE_REVOKED' || rev.state === 'MALFORMED_FAIL_CLOSED') {
            throw new AuthorizationBoundaryBreachError('SIGNING_AUTHORIZATION', `${rev.reasonCode}: ${rev.reason}`);
        }
        if (
            (this.providerType === 'TURNKEY_KMS' || this.policy.enforceEmergencyRevocation || this.isApprovedQ5ReserveBoundsEnforced()) &&
            rev.revoked
        ) {
            throw new AuthorizationBoundaryBreachError('SIGNING_AUTHORIZATION', `${rev.reasonCode}: ${rev.reason}`);
        }
    }

    private validatePolicyConfiguration(): { maxFeeCap: bigint; maxPriorityCap: bigint; maxGasLimit: bigint } {
        if (!this.policy || typeof this.policy !== 'object') {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Signer policy object is required',
                ['policy']
            );
        }
        if (this.policy.maxSlippageBps !== undefined) {
            assertValidSlippageBps(
                this.policy.maxSlippageBps,
                'SignerPolicy.maxSlippageBps',
                'policy.maxSlippageBps'
            );
        }
        this.isApprovedQ5ReserveBoundsEnforced();
        if (typeof this.policy.maxTransactionValueWei !== 'bigint' || this.policy.maxTransactionValueWei < 0n) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: maxTransactionValueWei must be a non-negative bigint',
                ['policy.maxTransactionValueWei']
            );
        }
        if (typeof this.policy.maxGasLimit !== 'bigint' || this.policy.maxGasLimit <= 0n) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Explicit positive policy maxGasLimit is required (fail-open gas defaults prohibited)',
                ['policy.maxGasLimit']
            );
        }
        const maxFeeCap = this.policy.maxFeePerGasWei ?? this.policy.maxGasPriceWei;
        if (typeof maxFeeCap !== 'bigint' || maxFeeCap <= 0n) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Explicit positive maxFeePerGasWei ceiling is required',
                ['policy.maxFeePerGasWei']
            );
        }
        if (typeof this.policy.maxPriorityFeePerGasWei !== 'bigint' || this.policy.maxPriorityFeePerGasWei < 0n) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Explicit non-negative independent maxPriorityFeePerGasWei ceiling is required',
                ['policy.maxPriorityFeePerGasWei']
            );
        }
        if (this.policy.maxPriorityFeePerGasWei > maxFeeCap) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Policy maxPriorityFeePerGasWei cannot exceed maxFeePerGasWei',
                ['policy.maxPriorityFeePerGasWei', 'policy.maxFeePerGasWei']
            );
        }
        if (this.policy.requireOperatorConfirmation || this.policy.requireSingleUseConfirmationToken) {
            assertValidConfirmationHmacSecret(
                this.policy.confirmationTokenHmacSecret,
                'KmsSignerProvider.validatePolicyConfiguration'
            );
        }
        return {
            maxFeeCap,
            maxPriorityCap: this.policy.maxPriorityFeePerGasWei,
            maxGasLimit: this.policy.maxGasLimit
        };
    }

    private validateRequestFreshness(request: KmsSigningRequest, nowMs: number): void {
        if (!Number.isFinite(nowMs) || nowMs <= 0) {
            throw new QuoteFreshnessExpiredError(0, Q5_APPROVED_MAX_FRESHNESS_MS, 'Invalid currentTimestampMs observation');
        }
        if (this.isApprovedQ5ReserveBoundsEnforced()) {
            if (request.quoteTimestampMs === undefined) {
                throw new QuoteFreshnessExpiredError(
                    0,
                    Q5_APPROVED_MAX_FRESHNESS_MS,
                    'Q5 Freshness Breach: Authoritative quoteTimestampMs observation is strictly required'
                );
            }
            if (request.simulationTimestampMs === undefined) {
                throw new QuoteFreshnessExpiredError(
                    0,
                    Q5_APPROVED_MAX_FRESHNESS_MS,
                    'Q5 Freshness Breach: Authoritative simulationTimestampMs observation is strictly required'
                );
            }
        }
        if (request.quoteTimestampMs !== undefined) {
            if (!Number.isFinite(request.quoteTimestampMs) || request.quoteTimestampMs <= 0) {
                throw new QuoteFreshnessExpiredError(0, Q5_APPROVED_MAX_FRESHNESS_MS, 'Invalid or missing quoteTimestampMs');
            }
            if (request.quoteTimestampMs > nowMs) {
                throw new QuoteFreshnessExpiredError(
                    0,
                    Q5_APPROVED_MAX_FRESHNESS_MS,
                    `Future quoteTimestampMs (${request.quoteTimestampMs}) rejected relative to ${nowMs}`
                );
            }
            const quoteAgeMs = nowMs - request.quoteTimestampMs;
            if (quoteAgeMs > Q5_APPROVED_MAX_FRESHNESS_MS) {
                throw new QuoteFreshnessExpiredError(
                    quoteAgeMs,
                    Q5_APPROVED_MAX_FRESHNESS_MS,
                    `Quote age (${quoteAgeMs}ms) exceeds approved ${Q5_APPROVED_MAX_FRESHNESS_MS}ms ceiling`
                );
            }
        }
        if (request.simulationTimestampMs !== undefined) {
            if (!Number.isFinite(request.simulationTimestampMs) || request.simulationTimestampMs <= 0) {
                throw new QuoteFreshnessExpiredError(0, Q5_APPROVED_MAX_FRESHNESS_MS, 'Invalid or missing simulationTimestampMs');
            }
            if (request.simulationTimestampMs > nowMs) {
                throw new QuoteFreshnessExpiredError(
                    0,
                    Q5_APPROVED_MAX_FRESHNESS_MS,
                    `Future simulationTimestampMs (${request.simulationTimestampMs}) rejected relative to ${nowMs}`
                );
            }
            const simAgeMs = nowMs - request.simulationTimestampMs;
            if (simAgeMs > Q5_APPROVED_MAX_FRESHNESS_MS) {
                throw new QuoteFreshnessExpiredError(
                    simAgeMs,
                    Q5_APPROVED_MAX_FRESHNESS_MS,
                    `Simulation age (${simAgeMs}ms) exceeds approved ${Q5_APPROVED_MAX_FRESHNESS_MS}ms ceiling`
                );
            }
        }
    }

    private validateSlippageAndQuoteInputs(request: Pick<KmsSigningRequest, 'slippageBps' | 'quotedAmountOutRaw' | 'expectedMinimumAmountOutRaw'>): void {
        if (request.slippageBps !== undefined) {
            const policyMaxSlippageBps = assertValidSlippageBps(
                this.policy.maxSlippageBps,
                'SignerPolicy.maxSlippageBps',
                'policy.maxSlippageBps'
            );
            const requestSlippageBps = assertValidSlippageBps(
                request.slippageBps,
                'KmsSigningRequest.slippageBps',
                'request.slippageBps'
            );
            if (requestSlippageBps > policyMaxSlippageBps) {
                throw new SecurityPolicyViolationError(
                    `KMS Signer Policy Breach: request.slippageBps (${requestSlippageBps}) exceeds policy maxSlippageBps (${policyMaxSlippageBps})`,
                    ['request.slippageBps', 'policy.maxSlippageBps']
                );
            }
        }
        if (request.quotedAmountOutRaw !== undefined && (typeof request.quotedAmountOutRaw !== 'bigint' || request.quotedAmountOutRaw <= 0n)) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: quotedAmountOutRaw must be a positive bigint',
                ['request.quotedAmountOutRaw']
            );
        }
        if (request.expectedMinimumAmountOutRaw !== undefined && (typeof request.expectedMinimumAmountOutRaw !== 'bigint' || request.expectedMinimumAmountOutRaw <= 0n)) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: expectedMinimumAmountOutRaw must be a positive bigint',
                ['request.expectedMinimumAmountOutRaw']
            );
        }
    }

    /**
     * Runs deterministic pre-RPC validation checks (policy config, destination allowlist,
     * native value ceiling, quote/slippage bounds, freshness, explicit gas/fee caps when
     * provided, and calldata decoding when chainId is resolved) prior to provider read probes
     * (`getTransactionCount`, `estimateGas`, `getFeeData`, `getBalance`).
     */
    public validatePreRpcBoundary(preview: {
        readonly to?: string;
        readonly value: bigint;
        readonly data: string;
        readonly chainId?: number;
        readonly signerAddress?: string;
        readonly nonce?: number;
        readonly gasLimit?: bigint;
        readonly maxFeePerGas?: bigint;
        readonly maxPriorityFeePerGas?: bigint;
        readonly authorizationId?: string;
        readonly expectedStepAmountRaw?: bigint;
        readonly expectedStepTokenAddress?: string;
        readonly expectedStepSpenderAddress?: string;
        readonly expectedMinimumAmountOutRaw?: bigint;
        readonly quotedAmountOutRaw?: bigint;
        readonly slippageBps?: number;
        readonly quoteTimestampMs?: number;
        readonly simulationTimestampMs?: number;
        readonly currentTimestampMs?: number;
        readonly allowEnsResolution?: boolean;
        readonly isApprovalOrCancel?: boolean;
    }): void {
        this.assertEmergencyNotRevoked();
        const policyBounds = this.validatePolicyConfiguration();

        if (!Array.isArray(this.policy.allowedChainIds) || this.policy.allowedChainIds.length === 0) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'KMS Signer Policy Breach: Non-empty allowedChainIds is required for pre-RPC chain resolution'
            );
        }

        if (preview.chainId !== undefined) {
            if (!Number.isSafeInteger(preview.chainId) || preview.chainId <= 0 || !this.policy.allowedChainIds.includes(preview.chainId)) {
                throw new ChainIdMismatchError(
                    'KmsSignerProvider',
                    this.policy.allowedChainIds[0] || 1,
                    preview.chainId
                );
            }
        } else if (this.policy.allowedChainIds.length > 1) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: Multi-chain signer requires explicit chainId or expectedChainId before RPC resolution',
                ['chainId']
            );
        }
        const effectiveChainId = preview.chainId ?? this.policy.allowedChainIds[0];

        if (this.policy.destinationAllowlist.length === 0) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'KMS Signer Policy Breach: Non-empty destinationAllowlist is required (fail-closed default)'
            );
        }

        let effectiveTo: string | undefined;
        if (preview.to !== undefined) {
            if (typeof preview.to === 'string' && /^0x[0-9a-fA-F]{40}$/.test(preview.to)) {
                effectiveTo = preview.to;
            } else {
                const isValidEnsDomain =
                    typeof preview.to === 'string' &&
                    preview.to.length >= 3 &&
                    preview.to.length <= 255 &&
                    !preview.to.toLowerCase().startsWith('0x') &&
                    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(preview.to);
                if (!isValidEnsDomain || preview.allowEnsResolution !== true) {
                    throw new SecurityPolicyViolationError(
                        'KMS Signer Policy Breach: Transaction destination must be a valid 20-byte EVM address (or ENS domain when provider resolveName is supported)',
                        ['to']
                    );
                }
                effectiveTo = undefined;
            }
        }
        if (effectiveTo) {
            if (effectiveTo.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Transaction destination cannot be zero address', ['to']);
            }
            validateEvmAddress(effectiveTo, 'KMS Signer Destination');
            const isAllowlisted = this.policy.destinationAllowlist.some((addr) => addr.toLowerCase() === effectiveTo.toLowerCase());
            if (!isAllowlisted) {
                throw new AuthorizationBoundaryBreachError(
                    'SIGNING_AUTHORIZATION',
                    `KMS Signer Policy Breach: Destination address ${effectiveTo} is not in authorized allowlist`
                );
            }
        }

        if (typeof preview.value !== 'bigint') {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Transaction value must be a bigint', ['value']);
        }
        if (preview.value < 0n) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Transaction value cannot be negative', ['value']);
        }
        if (preview.value > this.policy.maxTransactionValueWei) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: Transaction value ${preview.value} exceeds maximum policy threshold ${this.policy.maxTransactionValueWei}`,
                ['value']
            );
        }

        if (typeof preview.data !== 'string' || !HEX_EVEN_REGEX.test(preview.data)) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Transaction data must be even-length 0x-prefixed hex', ['data']);
        }

        if (preview.gasLimit !== undefined) {
            if (typeof preview.gasLimit !== 'bigint' || preview.gasLimit <= 0n) {
                throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Gas limit must be a positive bigint', ['gasLimit']);
            }
            if (preview.gasLimit > policyBounds.maxGasLimit) {
                throw new SecurityPolicyViolationError(
                    `KMS Signer Policy Breach: gasLimit ${preview.gasLimit} exceeds policy maxGasLimit ${policyBounds.maxGasLimit}`,
                    ['gasLimit']
                );
            }
        }
        if (preview.maxFeePerGas !== undefined && (typeof preview.maxFeePerGas !== 'bigint' || preview.maxFeePerGas < 0n)) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: maxFeePerGas cannot be negative', ['maxFeePerGas']);
        }
        if (preview.maxPriorityFeePerGas !== undefined && (typeof preview.maxPriorityFeePerGas !== 'bigint' || preview.maxPriorityFeePerGas < 0n)) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: maxPriorityFeePerGas cannot be negative', ['maxPriorityFeePerGas']);
        }
        if (preview.maxFeePerGas !== undefined && preview.maxFeePerGas > policyBounds.maxFeeCap) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: maxFeePerGas ${preview.maxFeePerGas} exceeds policy cap ${policyBounds.maxFeeCap}`,
                ['maxFeePerGas']
            );
        }
        if (preview.maxPriorityFeePerGas !== undefined && preview.maxPriorityFeePerGas > policyBounds.maxPriorityCap) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: maxPriorityFeePerGas ${preview.maxPriorityFeePerGas} exceeds independent priority fee cap ${policyBounds.maxPriorityCap}`,
                ['maxPriorityFeePerGas']
            );
        }
        if (preview.maxFeePerGas !== undefined && preview.maxPriorityFeePerGas !== undefined && preview.maxPriorityFeePerGas > preview.maxFeePerGas) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: maxPriorityFeePerGas cannot exceed maxFeePerGas',
                ['maxPriorityFeePerGas', 'maxFeePerGas']
            );
        }

        const nowMs = preview.currentTimestampMs !== undefined ? preview.currentTimestampMs : Date.now();
        const syntheticReq: KmsSigningRequest = {
            chainId: effectiveChainId,
            to: effectiveTo ?? this.policy.destinationAllowlist[0],
            value: preview.value,
            data: preview.data,
            nonce: preview.nonce,
            gasLimit: preview.gasLimit,
            maxFeePerGas: preview.maxFeePerGas,
            maxPriorityFeePerGas: preview.maxPriorityFeePerGas,
            authorizationId: preview.authorizationId,
            expectedStepAmountRaw: preview.expectedStepAmountRaw,
            expectedStepTokenAddress: preview.expectedStepTokenAddress,
            expectedStepSpenderAddress: preview.expectedStepSpenderAddress,
            expectedMinimumAmountOutRaw: preview.expectedMinimumAmountOutRaw,
            quotedAmountOutRaw: preview.quotedAmountOutRaw,
            slippageBps: preview.slippageBps,
            quoteTimestampMs: preview.quoteTimestampMs,
            simulationTimestampMs: preview.simulationTimestampMs,
            currentTimestampMs: preview.currentTimestampMs,
            isApprovalOrCancel: preview.isApprovalOrCancel
        };

        this.validateRequestFreshness(syntheticReq, nowMs);
        this.validateSlippageAndQuoteInputs(syntheticReq);

        const resolvedChainIdForCalldata = effectiveChainId;
        if (resolvedChainIdForCalldata !== undefined && (effectiveTo || preview.to === undefined)) {
            const calldataCtx: CalldataValidationContext = {
                policy: this.policy,
                request: syntheticReq,
                nowSec: Math.floor(nowMs / 1000),
                signerAddress: preview.signerAddress ?? this.cachedAddress ?? undefined,
                aggregate: {
                    approvalTotalsByTokenSpender: new Map(),
                    transferTotalsByToken: new Map(),
                    hasApprovalOrCancel: false
                }
            };
            enforceCalldataPolicy(preview.data, calldataCtx);
        }
    }

    public validatePolicy(request: KmsSigningRequest, resolvedSignerAddress?: string): void {
        const policyBounds = this.validatePolicyConfiguration();
        this.assertEmergencyNotRevoked();

        if (!Number.isSafeInteger(request.chainId) || request.chainId <= 0 || !this.policy.allowedChainIds.includes(request.chainId)) {
            throw new ChainIdMismatchError(
                'KmsSignerProvider',
                this.policy.allowedChainIds[0] || 1,
                request.chainId
            );
        }

        if (!request.to || request.to.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Transaction destination cannot be zero address', ['to']);
        }

        validateEvmAddress(request.to, 'KMS Signer Destination');

        if (this.policy.destinationAllowlist.length === 0) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'KMS Signer Policy Breach: Non-empty destinationAllowlist is required (fail-closed default)'
            );
        }

        const normalizedTo = request.to.toLowerCase();
        const isAllowlisted = this.policy.destinationAllowlist.some((addr) => addr.toLowerCase() === normalizedTo);
        if (!isAllowlisted) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS Signer Policy Breach: Destination address ${request.to} is not in authorized allowlist`
            );
        }

        if (typeof request.value !== 'bigint') {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Transaction value must be a bigint', ['value']);
        }
        if (request.value < 0n) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Transaction value cannot be negative', ['value']);
        }
        if (request.value > this.policy.maxTransactionValueWei) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: Transaction value ${request.value} exceeds maximum policy threshold ${this.policy.maxTransactionValueWei}`,
                ['value']
            );
        }

        if (typeof request.data !== 'string' || !HEX_EVEN_REGEX.test(request.data)) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Transaction data must be even-length 0x-prefixed hex', ['data']);
        }

        if (this.policy.requireExplicitTxParameters) {
            if (
                request.nonce === undefined ||
                request.gasLimit === undefined ||
                request.maxFeePerGas === undefined ||
                request.maxPriorityFeePerGas === undefined
            ) {
                throw new SecurityPolicyViolationError(
                    'KMS Signer Policy Breach: Policy requires explicit nonce, gasLimit, maxFeePerGas, and maxPriorityFeePerGas',
                    ['nonce', 'gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas']
                );
            }
        }

        if (request.maxPriorityFeePerGas !== undefined && request.maxFeePerGas === undefined) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: maxPriorityFeePerGas requires explicit maxFeePerGas',
                ['maxFeePerGas', 'maxPriorityFeePerGas']
            );
        }

        const resolved = resolveEip1559TxParameters(request);

        if (!Number.isSafeInteger(resolved.nonce) || resolved.nonce < 0) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Nonce must be a non-negative safe integer', ['nonce']);
        }
        if (typeof resolved.gasLimit !== 'bigint' || resolved.gasLimit <= 0n) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: Gas limit must be a positive bigint', ['gasLimit']);
        }
        if (resolved.gasLimit > policyBounds.maxGasLimit) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: gasLimit ${resolved.gasLimit} exceeds policy maxGasLimit ${policyBounds.maxGasLimit}`,
                ['gasLimit']
            );
        }
        if (typeof resolved.maxFeePerGas !== 'bigint' || resolved.maxFeePerGas < 0n) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: maxFeePerGas cannot be negative', ['maxFeePerGas']);
        }
        if (typeof resolved.maxPriorityFeePerGas !== 'bigint' || resolved.maxPriorityFeePerGas < 0n) {
            throw new SecurityPolicyViolationError('KMS Signer Policy Breach: maxPriorityFeePerGas cannot be negative', ['maxPriorityFeePerGas']);
        }
        if (resolved.maxPriorityFeePerGas > resolved.maxFeePerGas) {
            throw new SecurityPolicyViolationError(
                'KMS Signer Policy Breach: maxPriorityFeePerGas cannot exceed maxFeePerGas',
                ['maxPriorityFeePerGas', 'maxFeePerGas']
            );
        }
        if (resolved.maxFeePerGas > policyBounds.maxFeeCap) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: maxFeePerGas ${resolved.maxFeePerGas} exceeds policy cap ${policyBounds.maxFeeCap}`,
                ['maxFeePerGas']
            );
        }
        if (resolved.maxPriorityFeePerGas > policyBounds.maxPriorityCap) {
            throw new SecurityPolicyViolationError(
                `KMS Signer Policy Breach: maxPriorityFeePerGas ${resolved.maxPriorityFeePerGas} exceeds independent priority fee cap ${policyBounds.maxPriorityCap}`,
                ['maxPriorityFeePerGas']
            );
        }

        for (const entry of resolved.accessList) {
            validateEvmAddress(entry.address, 'KMS Signer AccessList Address');
            for (const key of entry.storageKeys) {
                if (!BYTES32_HEX_REGEX.test(key)) {
                    throw new SecurityPolicyViolationError(
                        `KMS Signer Policy Breach: Invalid accessList storage key ${key}`,
                        ['accessList']
                    );
                }
            }
        }

        const nowMs = request.currentTimestampMs !== undefined ? request.currentTimestampMs : Date.now();
        this.validateRequestFreshness(request, nowMs);
        this.validateSlippageAndQuoteInputs(request);

        const calldataCtx: CalldataValidationContext = {
            policy: this.policy,
            request,
            nowSec: Math.floor(nowMs / 1000),
            signerAddress: resolvedSignerAddress ?? this.cachedAddress ?? undefined,
            aggregate: {
                approvalTotalsByTokenSpender: new Map(),
                transferTotalsByToken: new Map(),
                hasApprovalOrCancel: false
            }
        };
        enforceCalldataPolicy(request.data, calldataCtx);

        const isApprovalOrCancel = request.isApprovalOrCancel ?? calldataCtx.aggregate.hasApprovalOrCancel;

        if (this.isApprovedQ5ReserveBoundsEnforced() && typeof request.observedNativeBalanceWei !== 'bigint') {
            throw new InsufficientNativeReserveError(
                Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI.toString(),
                'MISSING',
                'Q5 Policy Breach: Genuine observedNativeBalanceWei is strictly required to verify 0.22 ETH wallet floor and 0.17 ETH operational reserve'
            );
        }

        if (request.observedNativeBalanceWei !== undefined) {
            validateQ5ReserveAndWalletFloor({
                nativeBalanceWei: request.observedNativeBalanceWei,
                nativePrincipalWei: request.value,
                gasLimit: resolved.gasLimit,
                maxFeePerGas: resolved.maxFeePerGas,
                isApprovalOrCancel
            });
        }
    }

    private async normalizeAndVerifySignature(
        digestHex: string,
        rawSig: { r: string; s: string; v: number },
        expectedSignerAddress: string
    ): Promise<Signature> {
        const r = normalize32ByteHex(rawSig.r, 'r');
        const s = normalize32ByteHex(rawSig.s, 's');
        if (BigInt(s) > SECP256K1_HALF_N) {
            throw new SecurityPolicyViolationError('KMS Signer: Non-canonical high-S signature rejected (EIP-2)', ['signature.s']);
        }
        const yParity = normalizeYParity(rawSig.v);
        let signature: Signature;
        let recovered: string;
        try {
            signature = Signature.from({ r, s, yParity });
            recovered = recoverAddress(digestHex, signature);
        } catch (err: any) {
            throw new SecurityPolicyViolationError(
                `KMS Signer: Invalid secp256k1 signature or recovery failure (${err?.message || err})`,
                ['signature']
            );
        }
        if (recovered.toLowerCase() !== expectedSignerAddress.toLowerCase()) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `KMS Signer: Recovered address ${recovered} does not match configured KMS key address ${expectedSignerAddress}`
            );
        }
        return signature;
    }

    public async signTransaction(
        request: KmsSigningRequest,
        operatorConfirmationToken?: string
    ): Promise<KmsSignedTransaction> {
        this.assertEmergencyNotRevoked();
        const expectedAddress = await this.getAddress();
        this.validatePolicy(request, expectedAddress);

        const resolved = resolveEip1559TxParameters(request);
        const nowMs = request.currentTimestampMs ?? Date.now();
        const calldataHash = keccak256(request.data);

        if (this.policy.requireOperatorConfirmation || this.policy.requireSingleUseConfirmationToken) {
            if (!operatorConfirmationToken || operatorConfirmationToken.trim() === '') {
                throw new AuthorizationBoundaryBreachError(
                    'SIGNING_AUTHORIZATION',
                    'KMS Signer: Operator confirmation token is strictly required for production signing'
                );
            }
            this.confirmationTokenRegistry.consumeAndVerify({
                rawToken: operatorConfirmationToken,
                nowMs,
                hmacSecret: this.policy.confirmationTokenHmacSecret,
                expectedIntent: {
                    chainId: request.chainId,
                    signerAddress: expectedAddress,
                    to: request.to,
                    valueWei: request.value,
                    calldataHash,
                    nonce: resolved.nonce,
                    gasLimit: resolved.gasLimit,
                    maxFeePerGas: resolved.maxFeePerGas,
                    maxPriorityFeePerGas: resolved.maxPriorityFeePerGas,
                    keyId: this.keyId,
                    authorizationId: request.authorizationId
                }
            });
        }

        const tx = Transaction.from({
            type: 2,
            chainId: request.chainId,
            nonce: resolved.nonce,
            to: request.to,
            value: request.value,
            data: request.data,
            gasLimit: resolved.gasLimit,
            maxFeePerGas: resolved.maxFeePerGas,
            maxPriorityFeePerGas: resolved.maxPriorityFeePerGas,
            accessList: resolved.accessList
        });

        const digestHex = tx.unsignedHash;
        const rawSig = await this.signatureDelegate(getBytes(digestHex));
        tx.signature = await this.normalizeAndVerifySignature(digestHex, rawSig, expectedAddress);

        const serialized = tx.serialized;
        const txHash = tx.hash;
        if (!txHash || !serialized.startsWith('0x02') || tx.from?.toLowerCase() !== expectedAddress.toLowerCase()) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'KMS Signer: Signed EIP-1559 transaction serialization or sender verification failed'
            );
        }

        return {
            rawTransaction: serialized,
            transactionHash: txHash,
            keyId: this.keyId,
            providerType: this.providerType,
            signatureTimestamp: Date.now()
        };
    }

    public async signMessage(message: Uint8Array | string): Promise<string> {
        this.assertEmergencyNotRevoked();
        const expectedAddress = await this.getAddress();
        const digestHex = hashMessage(message);
        const rawSig = await this.signatureDelegate(getBytes(digestHex));
        const signature = await this.normalizeAndVerifySignature(digestHex, rawSig, expectedAddress);
        return signature.serialized;
    }
}
