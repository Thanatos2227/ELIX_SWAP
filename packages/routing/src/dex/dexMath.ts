import { Token } from '@elis/types';
import { simulateV3Swap, TickMath } from '../math/v3ExactMath';
export function isNativeToken(address: string | undefined | null): boolean {
    if (!address)
        return false;
    const lower = address.trim().toLowerCase();
    return (lower === '0x0000000000000000000000000000000000000000' ||
        lower === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
}
/**
 * Returns true only when deterministic quote testing is explicitly activated via
 * `ELIS_DETERMINISTIC_QUOTE_TESTS=1` and live RPC test flags are not enabled.
 * Always returns false in browsers and normal production/CLI runtimes (even if
 * `CI=true` is set), preserving live on-chain quoting behavior.
 */
export function isDeterministicQuoteTestMode(): boolean {
    if (typeof process === 'undefined' || !process.env) {
        return false;
    }
    const isLiveTestOverride =
        process.env.ELIS_LIVE_INTEGRATION_TESTS === '1' ||
        process.env.ELIS_LIVE_DEX_TESTS === '1' ||
        process.env.LIVE_RPC_TESTS === '1';
    if (isLiveTestOverride) {
        return false;
    }
    return process.env.ELIS_DETERMINISTIC_QUOTE_TESTS === '1';
}
export class RpcTimeoutError extends Error {
    public readonly timeoutMs: number;
    constructor(timeoutMs: number) {
        super(`RPC timeout after ${timeoutMs}ms`);
        this.name = 'RpcTimeoutError';
        this.timeoutMs = timeoutMs;
    }
}
export function isRpcTimeoutError(err: unknown): boolean {
    return err instanceof RpcTimeoutError || (err instanceof Error && err.message.includes('RPC timeout'));
}
/**
 * Races an async RPC operation against a bounded timer and clears/unrefs the
 * timer upon settlement so completed calls leave no dangling timer handles.
 */
export async function withRpcTimeout<T>(promise: Promise<T>, ms: number = 3500): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(() => reject(new RpcTimeoutError(ms)), ms);
                if (typeof (timer as { unref?: () => void }).unref === 'function') {
                    (timer as { unref: () => void }).unref();
                }
            })
        ]);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}
export const WRAPPED_NATIVE_ADDRESSES: Record<number, string> = {
    1: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    137: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
    42161: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
    8453: '0x4200000000000000000000000000000000000006',
    10: '0x4200000000000000000000000000000000000006',
    56: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
    43114: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7',
    31337: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    11155111: '0xfff9976782d46cc05630d1f6ebab18b2324d6b14',
    421614: '0x980b62da83eff3d4576c647993b0c1d7faf17c73',
    84532: '0x4200000000000000000000000000000000000006',
    11155420: '0x4200000000000000000000000000000000000006'
};
export function resolvePoolTokenAddress(token: Token, chainId: number): string {
    if (token.isNative || isNativeToken(token.address)) {
        if (token.wrappedAddress)
            return token.wrappedAddress;
        const wrapped = WRAPPED_NATIVE_ADDRESSES[chainId];
        if (wrapped)
            return wrapped;
    }
    return token.address;
}
export function scaleTokenUnits(amount: bigint, fromDecimals: number, toDecimals: number): bigint {
    if (fromDecimals === toDecimals)
        return amount;
    if (toDecimals > fromDecimals) {
        const factor = 10n ** BigInt(toDecimals - fromDecimals);
        return amount * factor;
    }
    else {
        const factor = 10n ** BigInt(fromDecimals - toDecimals);
        return amount / factor;
    }
}
export interface PoolReserves {
    token0: string;
    token1: string;
    reserve0: bigint;
    reserve1: bigint;
    feeBps: number;
}
export function calculateConstantProductOutput(params: {
    amountInRaw: bigint;
    reserveInRaw: bigint;
    reserveOutRaw: bigint;
    feeBps: number;
    slippageToleranceBps: number;
}): {
    amountOutRaw: bigint;
    minimumOutRaw: bigint;
    feeAmountRaw: bigint;
    priceImpactPercent: number;
} {
    const { amountInRaw, reserveInRaw, reserveOutRaw, feeBps, slippageToleranceBps } = params;
    if (amountInRaw <= 0n) {
        throw new Error('Amount in must be greater than 0');
    }
    if (reserveInRaw <= 0n || reserveOutRaw <= 0n) {
        throw new Error('Insufficient liquidity in pool');
    }
    const feeMultiplier = 10000n - BigInt(feeBps);
    const feeAmountRaw = (amountInRaw * BigInt(feeBps)) / 10000n;
    const amountInWithFee = amountInRaw * feeMultiplier;
    const numerator = amountInWithFee * reserveOutRaw;
    const denominator = (reserveInRaw * 10000n) + amountInWithFee;
    const rawCalc = numerator / denominator;
    const amountOutRaw = rawCalc === 0n ? 1n : rawCalc;
    const safeSlippage = slippageToleranceBps !== undefined && !isNaN(slippageToleranceBps) ? slippageToleranceBps : 50;
    const slippageMultiplier = 10000n - BigInt(Math.max(0, safeSlippage));
    const calcMin = (amountOutRaw * slippageMultiplier) / 10000n;
    const minimumOutRaw = calcMin === 0n ? 1n : calcMin;
    const impactBps = Number((amountInWithFee * 10000n) / denominator);
    const priceImpactPercent = Math.max(0.01, Number((impactBps / 100).toFixed(4)));
    return {
        amountOutRaw,
        minimumOutRaw,
        feeAmountRaw,
        priceImpactPercent
    };
}
/**
 * DETERMINISTIC_TEST_POOLS: Static pool reserve fixtures for local testing,
 * mathematical invariant fuzzing, and deterministic simulation test suites.
 *
 * CRITICAL INVARIANT: These static reserves MUST NOT be treated as live production liquidity.
 * Quotes derived from static simulation reserves carry liquiditySource = 'SIMULATION' / 'TEST_FIXTURE'
 * and must remain non-executable in LIVE_EXECUTION and LIVE_ONCHAIN modes.
 */
export const DETERMINISTIC_TEST_POOLS: Record<number, PoolReserves[]> = {
    31337: [
        {
            token0: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
            token1: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
            reserve0: 50000n * 10n ** 18n,
            reserve1: 125000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
            token1: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
            reserve0: 10000000n * 10n ** 18n,
            reserve1: 1000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
            token1: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
            reserve0: 10000000n * 10n ** 18n,
            reserve1: 1000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
            token1: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
            reserve0: 10000000n * 10n ** 18n,
            reserve1: 1000000n * 10n ** 6n,
            feeBps: 30
        }
    ],
    137: [
        {
            token0: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
            token1: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
            reserve0: 10000000n * 10n ** 18n,
            reserve1: 1000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
            token1: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
            reserve0: 10000000n * 10n ** 18n,
            reserve1: 1000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
            token1: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
            reserve0: 10000000n * 10n ** 18n,
            reserve1: 1000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
            token1: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
            reserve0: 50000000n * 10n ** 6n,
            reserve1: 50000000n * 10n ** 6n,
            feeBps: 5
        },
        {
            token0: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
            token1: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619',
            reserve0: 30000000n * 10n ** 6n,
            reserve1: 10000n * 10n ** 18n,
            feeBps: 30
        },
        {
            token0: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
            token1: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619',
            reserve0: 30000000n * 10n ** 6n,
            reserve1: 10000n * 10n ** 18n,
            feeBps: 30
        },
        {
            token0: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
            token1: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619',
            reserve0: 30000000n * 10n ** 18n,
            reserve1: 1000n * 10n ** 18n,
            feeBps: 30
        }
    ],
    1: [
        {
            token0: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
            token1: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
            reserve0: 50000n * 10n ** 18n,
            reserve1: 125000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
            token1: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
            reserve0: 50000n * 10n ** 18n,
            reserve1: 125000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
            token1: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
            reserve0: 100000000n * 10n ** 6n,
            reserve1: 100000000n * 10n ** 6n,
            feeBps: 5
        },
        {
            token0: '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984',
            token1: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
            reserve0: 1000000n * 10n ** 18n,
            reserve1: 2500n * 10n ** 18n,
            feeBps: 30
        },
        {
            token0: '0x514910771af9ca656af840dff83e8264ecf986ca',
            token1: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
            reserve0: 1000000n * 10n ** 18n,
            reserve1: 4800n * 10n ** 18n,
            feeBps: 30
        }
    ],
    42161: [
        {
            token0: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
            token1: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            reserve0: 40000n * 10n ** 18n,
            reserve1: 100000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
            token1: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
            reserve0: 40000n * 10n ** 18n,
            reserve1: 100000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x912CE59144191C1204E64559FE8253a0e49E6548',
            token1: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            reserve0: 50000000n * 10n ** 18n,
            reserve1: 25000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
            token1: '0x912CE59144191C1204E64559FE8253a0e49E6548',
            reserve0: 10000n * 10n ** 18n,
            reserve1: 45000000n * 10n ** 18n,
            feeBps: 30
        }
    ],
    8453: [
        {
            token0: '0x4200000000000000000000000000000000000006',
            token1: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            reserve0: 30000n * 10n ** 18n,
            reserve1: 75000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x4200000000000000000000000000000000000006',
            token1: '0x940181a94A35A4569E4529A3CDfB74e38FD98631',
            reserve0: 5000n * 10n ** 18n,
            reserve1: 10000000n * 10n ** 18n,
            feeBps: 30
        },
        {
            token0: '0x4200000000000000000000000000000000000006',
            token1: '0x532f27101965dd16442E59d40670FaF5eBB142E4',
            reserve0: 2000n * 10n ** 18n,
            reserve1: 1000000000n * 10n ** 18n,
            feeBps: 30
        },
        {
            token0: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            token1: '0x532f27101965dd16442E59d40670FaF5eBB142E4',
            reserve0: 5000000n * 10n ** 6n,
            reserve1: 1000000000n * 10n ** 18n,
            feeBps: 30
        }
    ],
    10: [
        {
            token0: '0x4200000000000000000000000000000000000006',
            token1: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
            reserve0: 25000n * 10n ** 18n,
            reserve1: 62500000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x4200000000000000000000000000000000000042',
            token1: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
            reserve0: 20000000n * 10n ** 18n,
            reserve1: 30000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0x4200000000000000000000000000000000000006',
            token1: '0x4200000000000000000000000000000000000042',
            reserve0: 5000n * 10n ** 18n,
            reserve1: 7500000n * 10n ** 18n,
            feeBps: 30
        }
    ],
    56: [
        {
            token0: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
            token1: '0x55d398326f99059fF775485246999027B3197955',
            reserve0: 100000n * 10n ** 18n,
            reserve1: 60000000n * 10n ** 18n,
            feeBps: 25
        },
        {
            token0: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
            token1: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
            reserve0: 100000n * 10n ** 18n,
            reserve1: 60000000n * 10n ** 18n,
            feeBps: 25
        },
        {
            token0: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
            token1: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',
            reserve0: 50000n * 10n ** 18n,
            reserve1: 15000000n * 10n ** 18n,
            feeBps: 25
        }
    ],
    43114: [
        {
            token0: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7',
            token1: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
            reserve0: 500000n * 10n ** 18n,
            reserve1: 15000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7',
            token1: '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7',
            reserve0: 500000n * 10n ** 18n,
            reserve1: 15000000n * 10n ** 6n,
            feeBps: 30
        },
        {
            token0: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7',
            token1: '0x6e84a6216eA6dACC71eE8E6b0a5B7322EEbC0fDd',
            reserve0: 100000n * 10n ** 18n,
            reserve1: 7500000n * 10n ** 18n,
            feeBps: 30
        }
    ],
    11155111: [
        {
            token0: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
            token1: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
            reserve0: 10000n * 10n ** 18n,
            reserve1: 30000000n * 10n ** 6n,
            feeBps: 30
        }
    ],
    421614: [
        {
            token0: '0x980B62Da83eFf3D4576C647993b0c1D7faf17c73',
            token1: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
            reserve0: 10000n * 10n ** 18n,
            reserve1: 30000000n * 10n ** 6n,
            feeBps: 30
        }
    ]
};

/** @deprecated Use DETERMINISTIC_TEST_POOLS. Retained for test fixture compatibility. */
export const VERIFIED_DEX_POOLS = DETERMINISTIC_TEST_POOLS;

function normalizeAddress(tokenAddress: string, chainId: number, wrappedAddress?: string): string {
    const lower = (tokenAddress || '').trim().toLowerCase();
    if (isNativeToken(lower)) {
        if (wrappedAddress)
            return wrappedAddress.toLowerCase();
        switch (chainId) {
            case 137:
                return '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270';
            case 1:
                return '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
            case 42161:
                return '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';
            case 8453:
                return '0x4200000000000000000000000000000000000006';
            case 10:
                return '0x4200000000000000000000000000000000000006';
            case 56:
                return '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
            case 43114:
                return '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7';
            case 31337:
                return '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
            default:
                return lower;
        }
    }
    return lower;
}

export function findDeterministicTestPool(chainId: number, tokenInAddress: string, tokenOutAddress: string, tokenInWrapped?: string, tokenOutWrapped?: string): {
    reserveIn: bigint;
    reserveOut: bigint;
    feeBps: number;
} | null {
    const pools = DETERMINISTIC_TEST_POOLS[chainId];
    if (!pools || pools.length === 0)
        return null;
    const inNorm = normalizeAddress(tokenInAddress, chainId, tokenInWrapped);
    const outNorm = normalizeAddress(tokenOutAddress, chainId, tokenOutWrapped);
    for (const pool of pools) {
        const t0 = pool.token0.toLowerCase();
        const t1 = pool.token1.toLowerCase();
        if (t0 === inNorm && t1 === outNorm) {
            return {
                reserveIn: pool.reserve0,
                reserveOut: pool.reserve1,
                feeBps: pool.feeBps
            };
        }
        if (t1 === inNorm && t0 === outNorm) {
            return {
                reserveIn: pool.reserve1,
                reserveOut: pool.reserve0,
                feeBps: pool.feeBps
            };
        }
    }
    if (chainId === 31337 || chainId === 137) {
        const altIn = tokenInWrapped ? tokenInWrapped.toLowerCase() : inNorm;
        const altOut = tokenOutWrapped ? tokenOutWrapped.toLowerCase() : outNorm;
        for (const pool of pools) {
            const t0 = pool.token0.toLowerCase();
            const t1 = pool.token1.toLowerCase();
            if ((t0 === altIn && t1 === altOut) || (t0 === inNorm && t1 === altOut) || (t0 === altIn && t1 === outNorm)) {
                return { reserveIn: pool.reserve0, reserveOut: pool.reserve1, feeBps: pool.feeBps };
            }
            if ((t1 === altIn && t0 === altOut) || (t1 === inNorm && t0 === altOut) || (t1 === altIn && t0 === outNorm)) {
                return { reserveIn: pool.reserve1, reserveOut: pool.reserve0, feeBps: pool.feeBps };
            }
        }
    }
    return null;
}

/** @deprecated Use findDeterministicTestPool. Retained for test fixture compatibility. */
export const findVerifiedPool = findDeterministicTestPool;

export function calculateDEXLiquidityOutput(params: {
    chainId: number;
    tokenIn: Token;
    tokenOut: Token;
    amountIn: bigint;
    feeTierBps?: number;
    slippageToleranceBps: number;
    customReserveIn?: bigint;
    customReserveOut?: bigint;
}): {
    amountOut: bigint;
    minimumAmountOut: bigint;
    feeAmount: bigint;
    feeTierBps: number;
    priceImpactPercent: number;
    liquiditySource: 'SIMULATION' | 'TEST_FIXTURE';
} | null {
    const { chainId, tokenIn, tokenOut, amountIn, feeTierBps, slippageToleranceBps, customReserveIn, customReserveOut } = params;
    if (amountIn <= 0n)
        return null;
    let reserveIn: bigint;
    let reserveOut: bigint;
    let effectiveFeeBps: number;
    if (customReserveIn !== undefined && customReserveOut !== undefined) {
        if (customReserveIn <= 0n || customReserveOut <= 0n)
            return null;
        reserveIn = customReserveIn;
        reserveOut = customReserveOut;
        effectiveFeeBps = feeTierBps !== undefined ? feeTierBps : 30;
    }
    else {
        const pool = findDeterministicTestPool(chainId, tokenIn.address, tokenOut.address, tokenIn.wrappedAddress, tokenOut.wrappedAddress);
        if (!pool || pool.reserveIn <= 0n || pool.reserveOut <= 0n) {
            return null;
        }
        reserveIn = pool.reserveIn;
        reserveOut = pool.reserveOut;
        effectiveFeeBps = feeTierBps !== undefined ? feeTierBps : pool.feeBps;
    }
    const result = calculateConstantProductOutput({
        amountInRaw: amountIn,
        reserveInRaw: reserveIn,
        reserveOutRaw: reserveOut,
        feeBps: effectiveFeeBps,
        slippageToleranceBps
    });
    return {
        amountOut: result.amountOutRaw,
        minimumAmountOut: result.minimumOutRaw,
        feeAmount: result.feeAmountRaw,
        feeTierBps: effectiveFeeBps,
        priceImpactPercent: result.priceImpactPercent,
        liquiditySource: customReserveIn !== undefined ? 'TEST_FIXTURE' : 'SIMULATION'
    };
}
export function calculateDEXLiquidityInput(params: {
    chainId: number;
    tokenIn: Token;
    tokenOut: Token;
    amountOut: bigint;
    feeTierBps?: number;
    slippageToleranceBps: number;
}): {
    amountIn: bigint;
    maximumAmountIn: bigint;
    feeAmount: bigint;
    feeTierBps: number;
    priceImpactPercent: number;
    liquiditySource: 'SIMULATION';
} | null {
    const { chainId, tokenIn, tokenOut, amountOut, feeTierBps, slippageToleranceBps } = params;
    if (amountOut <= 0n)
        return null;
    const pool = findDeterministicTestPool(chainId, tokenIn.address, tokenOut.address, tokenIn.wrappedAddress, tokenOut.wrappedAddress);
    if (!pool || pool.reserveIn <= 0n || pool.reserveOut <= 0n || amountOut >= pool.reserveOut) {
        return null;
    }
    const effectiveFeeBps = feeTierBps !== undefined ? feeTierBps : pool.feeBps;
    const amountIn = calculateConstantProductInput(amountOut, pool.reserveIn, pool.reserveOut, effectiveFeeBps);
    const safeSlippage = slippageToleranceBps !== undefined && !isNaN(slippageToleranceBps) ? Math.max(0, slippageToleranceBps) : 50;
    const maximumAmountIn = (amountIn * (10000n + BigInt(safeSlippage))) / 10000n;
    const feeAmount = (amountIn * BigInt(effectiveFeeBps)) / 10000n;
    const priceImpactPercent = calculatePriceImpactPercent(amountIn, amountOut, pool.reserveIn, pool.reserveOut);
    return {
        amountIn,
        maximumAmountIn: maximumAmountIn < amountIn ? amountIn : maximumAmountIn,
        feeAmount,
        feeTierBps: effectiveFeeBps,
        priceImpactPercent,
        liquiditySource: 'SIMULATION'
    };
}
export function calculateConstantProductInput(amountOutRaw: bigint, reserveInRaw: bigint, reserveOutRaw: bigint, feeBps: number = 30): bigint {
    if (amountOutRaw >= reserveOutRaw) {
        throw new Error('Requested amount exceeds pool reserves');
    }
    const numerator = reserveInRaw * amountOutRaw * 10000n;
    const denominator = (reserveOutRaw - amountOutRaw) * (10000n - BigInt(feeBps));
    return (numerator / denominator) + 1n;
}
export function sqrtBigInt(value: bigint): bigint {
    if (value < 0n)
        throw new Error('Square root of negative number');
    if (value === 0n)
        return 0n;
    let z = (value + 1n) / 2n;
    let y = value;
    while (z < y) {
        y = z;
        z = (value / z + z) / 2n;
    }
    return y;
}
export function calculateV3SqrtPriceX96(reserve0: bigint, reserve1: bigint): bigint {
    if (reserve0 <= 0n || reserve1 <= 0n)
        throw new Error('Reserves must be positive');
    const ratioX192 = (reserve1 * (1n << 192n)) / reserve0;
    return sqrtBigInt(ratioX192);
}
export function calculateV3AmountOut(amountIn: bigint, _liquidity: bigint, sqrtPriceX96: bigint, feeBps: number = 30): bigint {
    const feeMultiplier = 10000n - BigInt(feeBps);
    const amountInWithFee = (amountIn * feeMultiplier) / 10000n;
    const numerator = amountInWithFee * sqrtPriceX96 * sqrtPriceX96;
    return numerator >> 192n;
}
export function calculatePriceImpactPercent(amountIn: bigint, amountOut: bigint, reserveIn: bigint, reserveOut: bigint): number {
    if (reserveIn <= 0n || reserveOut <= 0n)
        return 0;
    const idealOut = (amountIn * reserveOut) / reserveIn;
    if (idealOut <= 0n)
        return 0;
    const diff = idealOut > amountOut ? idealOut - amountOut : 0n;
    const impactBps = Number((diff * 10000n) / idealOut);
    return Number((impactBps / 100).toFixed(4));
}
export function calculateV3ConcentratedOutput(params: {
    chainId: number;
    tokenIn: Token;
    tokenOut: Token;
    amountIn: bigint;
    feeTierBps?: number;
    slippageToleranceBps: number;
    customReserveIn?: bigint;
    customReserveOut?: bigint;
    customLiquidity?: bigint;
    customSqrtPriceX96?: bigint;
    customCurrentTick?: number;
    customTickSpacing?: number;
    initializedTicks?: {
        tick: number;
        liquidityNet: bigint;
    }[];
}): {
    amountOut: bigint;
    minimumAmountOut: bigint;
    feeAmount: bigint;
    feeTierBps: number;
    priceImpactPercent: number;
    finalSqrtPriceX96?: bigint;
    finalTick?: number;
} | null {
    const { chainId, tokenIn, tokenOut, amountIn, feeTierBps, slippageToleranceBps, customReserveIn, customReserveOut, customLiquidity, customSqrtPriceX96, customCurrentTick, customTickSpacing, initializedTicks } = params;
    if (amountIn <= 0n)
        return null;
    let reserveIn: bigint;
    let reserveOut: bigint;
    let effectiveFeeBps: number;
    const inNorm = normalizeAddress(tokenIn.address, chainId, tokenIn.wrappedAddress);
    const outNorm = normalizeAddress(tokenOut.address, chainId, tokenOut.wrappedAddress);
    if (customReserveIn !== undefined && customReserveOut !== undefined) {
        if (customReserveIn <= 0n || customReserveOut <= 0n)
            return null;
        reserveIn = customReserveIn;
        reserveOut = customReserveOut;
        effectiveFeeBps = feeTierBps !== undefined ? feeTierBps : 30;
    }
    else {
        const pool = findVerifiedPool(chainId, tokenIn.address, tokenOut.address, tokenIn.wrappedAddress, tokenOut.wrappedAddress);
        if (!pool || pool.reserveIn <= 0n || pool.reserveOut <= 0n) {
            return null;
        }
        reserveIn = pool.reserveIn;
        reserveOut = pool.reserveOut;
        effectiveFeeBps = feeTierBps !== undefined ? feeTierBps : pool.feeBps;
    }
    const zeroForOne = inNorm.toLowerCase() < outNorm.toLowerCase();
    const feePips = effectiveFeeBps * 100;
    const tickSpacing = customTickSpacing !== undefined
        ? customTickSpacing
        : (feePips === 500 ? 10 : (feePips === 3000 ? 60 : (feePips === 10000 ? 200 : 60)));
    let liquidity: bigint;
    let sqrtPriceX96: bigint;
    let currentTick: number;
    if (customLiquidity !== undefined && customSqrtPriceX96 !== undefined) {
        liquidity = customLiquidity;
        sqrtPriceX96 = customSqrtPriceX96;
        currentTick = customCurrentTick !== undefined
            ? customCurrentTick
            : TickMath.getTickAtSqrtRatio(sqrtPriceX96);
    }
    else {
        const reserve0 = zeroForOne ? reserveIn : reserveOut;
        const reserve1 = zeroForOne ? reserveOut : reserveIn;
        liquidity = sqrtBigInt(reserve0 * reserve1);
        sqrtPriceX96 = calculateV3SqrtPriceX96(reserve0, reserve1);
        currentTick = TickMath.getTickAtSqrtRatio(sqrtPriceX96);
    }
    const simResult = simulateV3Swap({
        amountIn,
        zeroForOne,
        sqrtPriceX96,
        currentTick,
        liquidity,
        feePips,
        tickSpacing,
        initializedTicks
    });
    if (simResult.amountOut <= 0n)
        return null;
    const safeSlippage = slippageToleranceBps !== undefined && !isNaN(slippageToleranceBps)
        ? slippageToleranceBps
        : 50;
    const slippageMultiplier = 10000n - BigInt(Math.max(0, safeSlippage));
    const minimumAmountOut = (simResult.amountOut * slippageMultiplier) / 10000n;
    const priceImpactPercent = calculatePriceImpactPercent(amountIn, simResult.amountOut, reserveIn, reserveOut);
    return {
        amountOut: simResult.amountOut,
        minimumAmountOut: minimumAmountOut === 0n ? 1n : minimumAmountOut,
        feeAmount: simResult.feeAmount,
        feeTierBps: effectiveFeeBps,
        priceImpactPercent,
        finalSqrtPriceX96: simResult.finalSqrtPriceX96,
        finalTick: simResult.finalTick
    };
}
