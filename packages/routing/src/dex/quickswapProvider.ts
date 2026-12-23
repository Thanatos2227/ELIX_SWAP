import { DEXProtocol, Token } from '@elis/types';
import { Contract, Interface, JsonRpcProvider, Provider, ZeroAddress } from 'ethers';
import { defaultChainRegistry } from '@elis/chains';
import { QUICKSWAP_V3_ROUTER_ABI, CANONICAL_NATIVE_ADDRESS, getQuickSwapRouter } from '@elis/contracts';
import { DEXProvider, DEXQuote, DEXExecution, DEXQuoteParams } from './types';
import { calculateDEXLiquidityOutput, calculatePriceImpactPercent, isDeterministicQuoteTestMode, isNativeToken, resolvePoolTokenAddress, withRpcTimeout } from './dexMath';
import { simulateV3Swap, TickInfo } from '../math/v3ExactMath';

const QUICKSWAP_V3_FACTORY = '0x411b0fAcC3489691f28ad58c47006AF5E3Ab3A28';
const ALGEBRA_FACTORY_ABI = [
    'function poolByPair(address tokenA, address tokenB) external view returns (address pool)'
];
const ALGEBRA_POOL_ABI = [
    'function token0() external view returns (address)',
    'function liquidity() external view returns (uint128)',
    'function tickSpacing() external view returns (int24)',
    'function globalState() external view returns (uint160 price, int24 tick, uint16 fee, uint16 timepointIndex, uint8 communityFeeToken0, uint8 communityFeeToken1, bool unlocked)',
    'function tickTable(int16 wordPosition) external view returns (uint256)',
    'function ticks(int24 tick) external view returns (uint128 liquidityTotal, int128 liquidityDelta, uint256 outerFeeGrowth0Token, uint256 outerFeeGrowth1Token, int56 outerTickCumulative, uint160 outerSecondsPerLiquidity, uint32 outerSecondsSpent, bool initialized)'
];

export class QuickSwapProvider implements DEXProvider {
    public readonly id: DEXProtocol = 'QUICKSWAP';
    public readonly protocol: DEXProtocol = 'QUICKSWAP';
    public readonly name = 'QuickSwap V3';
    public readonly supportedChainIds: number[] = [137];
    public isAvailable(chainId: number | string, _tokenIn: Token, _tokenOut: Token): boolean {
        const id = typeof chainId === 'number' ? chainId : (chainId === 'polygon' ? 137 : Number(chainId));
        return this.supportedChainIds.includes(id);
    }
    public async getQuote(params: DEXQuoteParams): Promise<DEXQuote | null> {
        if (!this.supportedChainIds.includes(params.chainId)) {
            return null;
        }
        try {
            const routerAddress = getQuickSwapRouter(params.chainId);
            const isNativeIn = isNativeToken(params.tokenIn.address) || Boolean(params.tokenIn.isNative);

            if (params.tradeType !== 'EXACT_OUTPUT' && params.amountIn > 0n) {
                const skipAmbientLiveRpc = !params.provider && !params.rpcUrl && isDeterministicQuoteTestMode();
                const rpcUrls = skipAmbientLiveRpc
                    ? []
                    : (params.rpcUrl
                        ? [params.rpcUrl]
                        : (defaultChainRegistry.getChain(params.chainId)?.rpcEndpoints || []).slice(0, 2).map((e) => e.url));
                const candidateTargets: Array<{ sharedProvider?: Provider; rpcUrl?: string }> = params.provider
                    ? [{ sharedProvider: params.provider }]
                    : rpcUrls.map((url) => ({ rpcUrl: url }));

                const tokenInAddr = resolvePoolTokenAddress(params.tokenIn, params.chainId);
                const tokenOutAddr = resolvePoolTokenAddress(params.tokenOut, params.chainId);

                for (const target of candidateTargets) {
                    const ephemeralProvider = target.sharedProvider
                        ? null
                        : new JsonRpcProvider(target.rpcUrl!, params.chainId, { staticNetwork: true });
                    const provider: Provider = target.sharedProvider || ephemeralProvider!;
                    try {
                        const factory = new Contract(QUICKSWAP_V3_FACTORY, ALGEBRA_FACTORY_ABI, provider);
                        const poolAddress: string = await withRpcTimeout(factory.poolByPair(tokenInAddr, tokenOutAddr));
                        if (!poolAddress || poolAddress === ZeroAddress) {
                            continue;
                        }
                        const pool = new Contract(poolAddress, ALGEBRA_POOL_ABI, provider);
                        const [token0, liquidityRaw, tickSpacingRaw, globalState, blockNumber] = await withRpcTimeout(Promise.all([
                            pool.token0(),
                            pool.liquidity(),
                            pool.tickSpacing(),
                            pool.globalState(),
                            provider.getBlockNumber().catch(() => undefined)
                        ]));
                        const liquidity = BigInt(liquidityRaw.toString());
                        const sqrtPriceX96 = BigInt(globalState.price.toString());
                        if (liquidity <= 0n || sqrtPriceX96 <= 0n) {
                            continue;
                        }
                        const tickSpacing = Number(tickSpacingRaw);
                        const currentTick = Number(globalState.tick);
                        const feePips = Number(globalState.fee);
                        const unlocked = Boolean(globalState.unlocked);
                        if (!unlocked) {
                            continue;
                        }
                        const zeroForOne = tokenInAddr.toLowerCase() === token0.toLowerCase();
                        const currentWord = Math.floor(currentTick / (tickSpacing * 256));
                        const candidateTicks: number[] = [];
                        const bitmaps = await withRpcTimeout(Promise.all(
                            [currentWord - 1, currentWord, currentWord + 1].map(async (wordPos) => ({
                                wordPos,
                                bitmap: BigInt((await pool.tickTable(wordPos)).toString())
                            }))
                        )).catch(() => []);
                        for (const { wordPos, bitmap } of bitmaps) {
                            if (bitmap === 0n) continue;
                            for (let bit = 0; bit < 256; bit++) {
                                if ((bitmap & (1n << BigInt(bit))) !== 0n) {
                                    candidateTicks.push((wordPos * 256 + bit) * tickSpacing);
                                }
                            }
                        }
                        candidateTicks.sort((a, b) => Math.abs(a - currentTick) - Math.abs(b - currentTick));
                        const nearestTicks = candidateTicks.slice(0, 24);
                        const tickResults: Array<TickInfo | null> = await withRpcTimeout(Promise.all(
                            nearestTicks.map(async (tickIdx): Promise<TickInfo | null> => {
                                try {
                                    const td = await pool.ticks(tickIdx);
                                    if (td.initialized) {
                                        return { tick: tickIdx, liquidityNet: BigInt(td.liquidityDelta.toString()) };
                                    }
                                } catch {
                                    // ignore single tick fetch failure
                                }
                                return null;
                            })
                        )).catch(() => []);
                        const initializedTicks: TickInfo[] = [];
                        for (const item of tickResults) {
                            if (item) {
                                initializedTicks.push(item);
                            }
                        }

                        const simResult = simulateV3Swap({
                            amountIn: params.amountIn,
                            zeroForOne,
                            sqrtPriceX96,
                            currentTick,
                            liquidity,
                            feePips,
                            tickSpacing,
                            initializedTicks
                        });
                        if (simResult.amountOut > 0n) {
                            const safeSlippage = params.slippageToleranceBps !== undefined && !isNaN(params.slippageToleranceBps)
                                ? Math.max(0, params.slippageToleranceBps)
                                : 50;
                            const minimumAmountOut = (simResult.amountOut * (10000n - BigInt(safeSlippage))) / 10000n;
                            const safeMinOut = minimumAmountOut === 0n ? 1n : minimumAmountOut;
                            const feeTierBps = Math.max(1, Math.round(feePips / 100));
                            const feeAmount = (params.amountIn * BigInt(feeTierBps)) / 10000n;
                            const quoteTimestamp = Date.now();
                            const approvalTarget = isNativeIn ? CANONICAL_NATIVE_ADDRESS : routerAddress;
                            return {
                                provider: this.protocol,
                                providerName: this.name,
                                chainId: params.chainId,
                                tokenIn: params.tokenIn,
                                tokenOut: params.tokenOut,
                                amountIn: params.amountIn,
                                amountOut: simResult.amountOut,
                                minimumAmountOut: safeMinOut,
                                amountInRaw: params.amountIn.toString(),
                                amountOutRaw: simResult.amountOut.toString(),
                                minimumOutRaw: safeMinOut.toString(),
                                feeAmount,
                                feeAmountRaw: feeAmount.toString(),
                                feeTierBps,
                                priceImpactPercent: calculatePriceImpactPercent(params.amountIn, simResult.amountOut, params.amountIn, simResult.amountOut),
                                executionTarget: routerAddress,
                                approvalTarget,
                                poolAddress,
                                quoteBlockNumber: blockNumber,
                                gasEstimate: 175000n,
                                gasEstimateUnits: 175000n,
                                gasCostUSD: 0.04,
                                quoteTimestamp,
                                expiration: quoteTimestamp + 15000,
                                routePath: [params.tokenIn.address, params.tokenOut.address],
                                liquiditySource: 'LIVE_RPC'
                            };
                        }
                    } catch {
                        // Try next RPC endpoint
                    } finally {
                        if (ephemeralProvider) {
                            ephemeralProvider.destroy();
                        }
                    }
                }
            }

            const calculated = calculateDEXLiquidityOutput({
                chainId: params.chainId,
                tokenIn: params.tokenIn,
                tokenOut: params.tokenOut,
                amountIn: params.amountIn,
                slippageToleranceBps: params.slippageToleranceBps
            });
            if (!calculated) {
                return null;
            }
            const quoteTimestamp = Date.now();
            const simApprovalTarget = isNativeIn ? CANONICAL_NATIVE_ADDRESS : routerAddress;
            return {
                provider: this.protocol,
                providerName: this.name,
                chainId: params.chainId,
                tokenIn: params.tokenIn,
                tokenOut: params.tokenOut,
                amountIn: params.amountIn,
                amountOut: calculated.amountOut,
                minimumAmountOut: calculated.minimumAmountOut,
                amountInRaw: params.amountIn.toString(),
                amountOutRaw: calculated.amountOut.toString(),
                minimumOutRaw: calculated.minimumAmountOut.toString(),
                feeAmount: calculated.feeAmount,
                feeAmountRaw: calculated.feeAmount.toString(),
                feeTierBps: calculated.feeTierBps,
                priceImpactPercent: calculated.priceImpactPercent,
                executionTarget: routerAddress,
                approvalTarget: simApprovalTarget,
                gasEstimate: 175000n,
                gasEstimateUnits: 175000n,
                gasCostUSD: 0.04,
                quoteTimestamp,
                expiration: quoteTimestamp + 15000,
                routePath: [params.tokenIn.address, params.tokenOut.address],
                liquiditySource: calculated.liquiditySource
            };
        }
        catch {
            return null;
        }
    }
    public async buildExecution(quote: DEXQuote, userAddress: string, recipientAddress?: string, deadline?: number): Promise<DEXExecution> {
        const chainIdNum = typeof quote.chainId === 'number' ? quote.chainId : Number(quote.chainId);
        const routerAddress = getQuickSwapRouter(chainIdNum);
        const recipient = recipientAddress || userAddress;
        const swapDeadline = deadline || Math.floor(Date.now() / 1000) + 1200;
        const tokenInAddr = resolvePoolTokenAddress(quote.tokenIn, chainIdNum);
        const tokenOutAddr = resolvePoolTokenAddress(quote.tokenOut, chainIdNum);
        const isNativeIn = isNativeToken(quote.tokenIn.address) || Boolean(quote.tokenIn.isNative);
        const iface = new Interface(QUICKSWAP_V3_ROUTER_ABI);
        const calldata = iface.encodeFunctionData('exactInputSingle', [
            [
                tokenInAddr,
                tokenOutAddr,
                recipient,
                swapDeadline,
                quote.amountIn,
                quote.minimumAmountOut,
                0
            ]
        ]);
        return {
            to: routerAddress,
            data: calldata,
            value: isNativeIn ? quote.amountIn.toString() : '0',
            chainId: chainIdNum,
            gasLimit: quote.gasEstimate.toString(),
            gasEstimateUnits: quote.gasEstimate,
            approvalTarget: isNativeIn ? CANONICAL_NATIVE_ADDRESS : routerAddress,
            approvalAmount: isNativeIn ? '0' : quote.amountIn.toString(),
            requiredAllowanceRaw: isNativeIn ? '0' : quote.amountIn.toString()
        };
    }
}
