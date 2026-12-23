import { DEXProtocol, Token } from '@elis/types';
import { Interface, AbiCoder, solidityPacked, Contract, JsonRpcProvider } from 'ethers';
import { defaultChainRegistry } from '@elis/chains';
import {
  UNISWAP_V3_SWAP_ROUTERS,
  UNISWAP_V3_SWAP_ROUTER_ABI,
  CANONICAL_NATIVE_ADDRESS,
  PERMIT2_CANONICAL_ADDRESS,
  isPermit2Supported,
  getUniswapV3Router,
  getUniswapUniversalRouter,
  UNISWAP_UNIVERSAL_ROUTER_ABI,
  getUniswapV3Quoter,
  UNISWAP_V3_QUOTER_V2_ABI
} from '@elis/contracts';
import { DEXProvider, DEXQuote, DEXExecution, DEXQuoteParams } from './types';
import { calculateDEXLiquidityOutput, calculateDEXLiquidityInput, isDeterministicQuoteTestMode, isNativeToken, isRpcTimeoutError, resolvePoolTokenAddress, withRpcTimeout } from './dexMath';

export class UniswapV3Provider implements DEXProvider {
    private static readonly RPC_TIMEOUT_MS = 3500;
    public readonly id: DEXProtocol = 'UNISWAP_V3';
    public readonly protocol: DEXProtocol = 'UNISWAP_V3';
    public readonly name = 'Uniswap V3';
    public readonly supportedChainIds: number[] = Object.keys(UNISWAP_V3_SWAP_ROUTERS).map(Number);
    public isAvailable(chainId: number | string, _tokenIn: Token, _tokenOut: Token): boolean {
        const id = typeof chainId === 'number' ? chainId : Number(chainId);
        return this.supportedChainIds.includes(id);
    }
    private resolveApprovalTarget(chainId: number, tokenIn: Token, tokenOut: Token, routerAddress: string, universalRouter?: string): string {
        const isNativeIn = isNativeToken(tokenIn.address) || Boolean(tokenIn.isNative);
        const isNativeOut = isNativeToken(tokenOut.address) || Boolean(tokenOut.isNative);
        if (isNativeIn) {
            return CANONICAL_NATIVE_ADDRESS;
        }
        if (isNativeOut && universalRouter && isPermit2Supported(chainId)) {
            return PERMIT2_CANONICAL_ADDRESS;
        }
        if (isNativeOut && universalRouter) {
            return universalRouter;
        }
        return routerAddress;
    }
    private async queryCandidateProviders<T>(
        params: DEXQuoteParams,
        executeQuery: (provider: any) => Promise<T | null>
    ): Promise<T | null> {
        const targets: Array<{ sharedProvider?: any; rpcUrl?: string }> = params.provider
            ? [{ sharedProvider: params.provider }]
            : (!params.rpcUrl && isDeterministicQuoteTestMode())
                ? []
                : (params.rpcUrl
                    ? [params.rpcUrl]
                    : (defaultChainRegistry.getChain(params.chainId)?.rpcEndpoints || []).slice(0, 3).map((e) => e.url)
                ).map((rpcUrl) => ({ rpcUrl }));

        for (const target of targets) {
            const ephemeralProvider = target.sharedProvider
                ? null
                : new JsonRpcProvider(target.rpcUrl!, params.chainId, { staticNetwork: true });
            const provider = target.sharedProvider || ephemeralProvider!;
            try {
                const res = await executeQuery(provider);
                if (res !== null) {
                    return res;
                }
            } catch {
                // Try next RPC endpoint
            } finally {
                if (ephemeralProvider) {
                    ephemeralProvider.destroy();
                }
            }
        }
        return null;
    }
    public async getQuote(params: DEXQuoteParams): Promise<DEXQuote | null> {
        if (!this.supportedChainIds.includes(params.chainId)) {
            return null;
        }
        try {
            const isNative = isNativeToken(params.tokenIn.address) || Boolean(params.tokenIn.isNative) || isNativeToken(params.tokenOut.address) || Boolean(params.tokenOut.isNative);
            const universalRouter = getUniswapUniversalRouter(params.chainId);
            const routerAddress = (isNative && universalRouter) ? universalRouter : getUniswapV3Router(params.chainId);
            const quoterAddress = getUniswapV3Quoter(params.chainId);

            const isExactOutput = params.tradeType === 'EXACT_OUTPUT' && params.amountOut !== undefined && params.amountOut > 0n;
            const feeTiers = params.feeTierBps !== undefined
                ? [params.feeTierBps * 100]
                : [500, 3000, 10000, 100];

            if (isExactOutput) {
                const targetAmountOut = params.amountOut!;
                if (quoterAddress) {
                    const tokenInAddr = resolvePoolTokenAddress(params.tokenIn, params.chainId);
                    const tokenOutAddr = resolvePoolTokenAddress(params.tokenOut, params.chainId);
                    const liveExactOut = await this.queryCandidateProviders(params, async (provider) => {
                        const quoter = new Contract(quoterAddress, UNISWAP_V3_QUOTER_V2_ABI, provider);
                        let bestInResult: { amountIn: bigint; fee: number; gasEstimate: bigint } | null = null;
                        let endpointTimedOut = false;
                        for (const fee of feeTiers) {
                            try {
                                const res = await withRpcTimeout<any>(
                                    quoter.quoteExactOutputSingle.staticCall({
                                        tokenIn: tokenInAddr,
                                        tokenOut: tokenOutAddr,
                                        amount: targetAmountOut,
                                        fee,
                                        sqrtPriceLimitX96: 0n
                                    }),
                                    UniswapV3Provider.RPC_TIMEOUT_MS
                                );
                                if (res && res[0] > 0n) {
                                    const quotedIn = BigInt(res[0].toString());
                                    if (!bestInResult || quotedIn < bestInResult.amountIn) {
                                        bestInResult = {
                                            amountIn: quotedIn,
                                            fee,
                                            gasEstimate: res[3] ? BigInt(res[3].toString()) : 195000n
                                        };
                                    }
                                }
                            } catch (feeErr) {
                                if (isRpcTimeoutError(feeErr)) {
                                    endpointTimedOut = true;
                                    break;
                                }
                                // fee tier not available or transient RPC error
                            }
                        }
                        if (!endpointTimedOut && bestInResult && bestInResult.amountIn > 0n) {
                            const quoteTimestamp = Date.now();
                            let blockNumber: number | undefined = undefined;
                            try {
                                blockNumber = await withRpcTimeout<number>(provider.getBlockNumber(), UniswapV3Provider.RPC_TIMEOUT_MS);
                            } catch {
                                // ignore block number error
                            }
                            const safeSlippage = params.slippageToleranceBps !== undefined && !isNaN(params.slippageToleranceBps)
                                ? Math.max(0, params.slippageToleranceBps)
                                : 50;
                            const maximumAmountIn = (bestInResult.amountIn * (10000n + BigInt(safeSlippage))) / 10000n;
                            const feeTierBps = bestInResult.fee / 100;
                            const feeAmount = (bestInResult.amountIn * BigInt(feeTierBps)) / 10000n;
                            return {
                                provider: this.protocol,
                                providerName: this.name,
                                chainId: params.chainId,
                                tradeType: 'EXACT_OUTPUT' as const,
                                tokenIn: params.tokenIn,
                                tokenOut: params.tokenOut,
                                amountIn: bestInResult.amountIn,
                                maximumAmountIn,
                                amountOut: targetAmountOut,
                                minimumAmountOut: targetAmountOut,
                                amountInRaw: bestInResult.amountIn.toString(),
                                amountOutRaw: targetAmountOut.toString(),
                                minimumOutRaw: targetAmountOut.toString(),
                                feeAmount,
                                feeAmountRaw: feeAmount.toString(),
                                feeTierBps,
                                priceImpactPercent: 0.05,
                                executionTarget: routerAddress,
                                approvalTarget: this.resolveApprovalTarget(params.chainId, params.tokenIn, params.tokenOut, routerAddress, universalRouter),
                                gasEstimate: bestInResult.gasEstimate,
                                gasEstimateUnits: bestInResult.gasEstimate,
                                gasCostUSD: 0.05,
                                quoteTimestamp,
                                quoteBlockNumber: blockNumber,
                                expiration: quoteTimestamp + 15000,
                                routePath: [params.tokenIn.address, params.tokenOut.address],
                                liquiditySource: 'LIVE_RPC' as const
                            };
                        }
                        return null;
                    });
                    if (liveExactOut) {
                        return liveExactOut;
                    }
                }
                const calcIn = calculateDEXLiquidityInput({
                    chainId: params.chainId,
                    tokenIn: params.tokenIn,
                    tokenOut: params.tokenOut,
                    amountOut: targetAmountOut,
                    feeTierBps: params.feeTierBps,
                    slippageToleranceBps: params.slippageToleranceBps
                });
                if (!calcIn) {
                    return null;
                }
                const quoteTimestamp = Date.now();
                return {
                    provider: this.protocol,
                    providerName: this.name,
                    chainId: params.chainId,
                    tradeType: 'EXACT_OUTPUT',
                    tokenIn: params.tokenIn,
                    tokenOut: params.tokenOut,
                    amountIn: calcIn.amountIn,
                    maximumAmountIn: calcIn.maximumAmountIn,
                    amountOut: targetAmountOut,
                    minimumAmountOut: targetAmountOut,
                    amountInRaw: calcIn.amountIn.toString(),
                    amountOutRaw: targetAmountOut.toString(),
                    minimumOutRaw: targetAmountOut.toString(),
                    feeAmount: calcIn.feeAmount,
                    feeAmountRaw: calcIn.feeAmount.toString(),
                    feeTierBps: calcIn.feeTierBps,
                    priceImpactPercent: calcIn.priceImpactPercent,
                    executionTarget: routerAddress,
                    approvalTarget: this.resolveApprovalTarget(params.chainId, params.tokenIn, params.tokenOut, routerAddress, universalRouter),
                    gasEstimate: 195000n,
                    gasEstimateUnits: 195000n,
                    gasCostUSD: 0.05,
                    quoteTimestamp,
                    expiration: quoteTimestamp + 15000,
                    routePath: [params.tokenIn.address, params.tokenOut.address],
                    liquiditySource: calcIn.liquiditySource
                };
            }

            if (quoterAddress && params.amountIn > 0n) {
                const tokenInAddr = resolvePoolTokenAddress(params.tokenIn, params.chainId);
                const tokenOutAddr = resolvePoolTokenAddress(params.tokenOut, params.chainId);
                const liveExactIn = await this.queryCandidateProviders(params, async (provider) => {
                    const quoter = new Contract(quoterAddress, UNISWAP_V3_QUOTER_V2_ABI, provider);

                    let bestResult: {
                        amountOut: bigint;
                        fee: number;
                        gasEstimate: bigint;
                    } | null = null;
                    let endpointTimedOut = false;

                    for (const fee of feeTiers) {
                        try {
                            const res = await withRpcTimeout<any>(
                                quoter.quoteExactInputSingle.staticCall({
                                    tokenIn: tokenInAddr,
                                    tokenOut: tokenOutAddr,
                                    amountIn: params.amountIn,
                                    fee,
                                    sqrtPriceLimitX96: 0n
                                }),
                                UniswapV3Provider.RPC_TIMEOUT_MS
                            );
                            if (res && res[0] > 0n) {
                                if (!bestResult || res[0] > bestResult.amountOut) {
                                    bestResult = {
                                        amountOut: BigInt(res[0].toString()),
                                        fee,
                                        gasEstimate: res[3] ? BigInt(res[3].toString()) : 185000n
                                    };
                                }
                            }
                        } catch (feeErr) {
                            if (isRpcTimeoutError(feeErr)) {
                                endpointTimedOut = true;
                                break;
                            }
                            // fee tier not available or transient RPC error
                        }
                    }

                    if (!endpointTimedOut && bestResult && bestResult.amountOut > 0n) {
                        const quoteTimestamp = Date.now();
                        let blockNumber: number | undefined = undefined;
                        try {
                            blockNumber = await withRpcTimeout<number>(provider.getBlockNumber(), UniswapV3Provider.RPC_TIMEOUT_MS);
                        } catch {
                            // ignore block number error
                        }

                        const safeSlippage = params.slippageToleranceBps !== undefined && !isNaN(params.slippageToleranceBps)
                            ? params.slippageToleranceBps
                            : 50;
                        const slippageMultiplier = 10000n - BigInt(Math.max(0, safeSlippage));
                        const minimumAmountOut = (bestResult.amountOut * slippageMultiplier) / 10000n;
                        const feeTierBps = bestResult.fee / 100;
                        const feeAmount = (params.amountIn * BigInt(feeTierBps)) / 10000n;

                        return {
                            provider: this.protocol,
                            providerName: this.name,
                            chainId: params.chainId,
                            tokenIn: params.tokenIn,
                            tokenOut: params.tokenOut,
                            amountIn: params.amountIn,
                            amountOut: bestResult.amountOut,
                            minimumAmountOut: minimumAmountOut === 0n ? 1n : minimumAmountOut,
                            amountInRaw: params.amountIn.toString(),
                            amountOutRaw: bestResult.amountOut.toString(),
                            minimumOutRaw: (minimumAmountOut === 0n ? 1n : minimumAmountOut).toString(),
                            feeAmount,
                            feeAmountRaw: feeAmount.toString(),
                            feeTierBps,
                            priceImpactPercent: 0.05,
                            executionTarget: routerAddress,
                            approvalTarget: this.resolveApprovalTarget(params.chainId, params.tokenIn, params.tokenOut, routerAddress, universalRouter),
                            gasEstimate: bestResult.gasEstimate,
                            gasEstimateUnits: bestResult.gasEstimate,
                            gasCostUSD: 0.05,
                            quoteTimestamp,
                            quoteBlockNumber: blockNumber,
                            expiration: quoteTimestamp + 15000,
                            routePath: [params.tokenIn.address, params.tokenOut.address],
                            liquiditySource: 'LIVE_RPC' as const
                        };
                    }
                    return null;
                });
                if (liveExactIn) {
                    return liveExactIn;
                }
            }

            // 2. Fallback to Deterministic Simulation Fixtures for offline / unit tests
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
                approvalTarget: this.resolveApprovalTarget(params.chainId, params.tokenIn, params.tokenOut, routerAddress, universalRouter),
                gasEstimate: 185000n,
                gasEstimateUnits: 185000n,
                gasCostUSD: 0.05,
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
        const routerAddress = getUniswapV3Router(chainIdNum);
        const recipient = recipientAddress || userAddress;
        const swapDeadline = deadline || Math.floor(Date.now() / 1000) + 1200;
        const tokenInAddr = resolvePoolTokenAddress(quote.tokenIn, chainIdNum);
        const tokenOutAddr = resolvePoolTokenAddress(quote.tokenOut, chainIdNum);
        const isNativeIn = isNativeToken(quote.tokenIn.address) || Boolean(quote.tokenIn.isNative);
        const isNativeOut = isNativeToken(quote.tokenOut.address) || Boolean(quote.tokenOut.isNative);
        const universalRouter = getUniswapUniversalRouter(chainIdNum);
        const isExactOutput = quote.tradeType === 'EXACT_OUTPUT';
        const maxInputAmount = quote.maximumAmountIn ?? quote.amountIn;
        const isMultiHop = Array.isArray(quote.routeHops) && quote.routeHops.length >= 2;
        const buildMultiHopPath = (reverseOrder: boolean): string => {
            const hops = reverseOrder ? [...quote.routeHops!].reverse() : quote.routeHops!;
            const types: string[] = ['address'];
            const values: any[] = [reverseOrder ? resolvePoolTokenAddress({ ...quote.tokenOut, address: hops[0].tokenOut }, chainIdNum) : resolvePoolTokenAddress({ ...quote.tokenIn, address: hops[0].tokenIn }, chainIdNum)];
            for (const hop of hops) {
                const nextAddr = reverseOrder ? hop.tokenIn : hop.tokenOut;
                const nextToken = nextAddr.toLowerCase() === quote.tokenIn.address.toLowerCase()
                    ? quote.tokenIn
                    : (nextAddr.toLowerCase() === quote.tokenOut.address.toLowerCase() ? quote.tokenOut : { ...quote.tokenIn, address: nextAddr, isNative: false, wrappedAddress: undefined });
                types.push('uint24', 'address');
                values.push(hop.feeTierBps * 100, resolvePoolTokenAddress(nextToken, chainIdNum));
            }
            return solidityPacked(types, values);
        };
        if ((isNativeIn || isNativeOut) && universalRouter) {
            const uIface = new Interface(UNISWAP_UNIVERSAL_ROUTER_ABI);
            const abiCoder = AbiCoder.defaultAbiCoder();
            const ROUTER_ADDRESS_THIS = '0x0000000000000000000000000000000000000002';
            if (isExactOutput) {
                const reversedPath = solidityPacked(['address', 'uint24', 'address'], [tokenOutAddr, quote.feeTierBps * 100, tokenInAddr]);
                if (isNativeIn) {
                    const wrapInput = abiCoder.encode(['address', 'uint256'], [ROUTER_ADDRESS_THIS, maxInputAmount]);
                    const swapInput = abiCoder.encode(['address', 'uint256', 'uint256', 'bytes', 'bool'], [recipient, quote.amountOut, maxInputAmount, reversedPath, false]);
                    const refundInput = abiCoder.encode(['address', 'uint256'], [recipient, 0n]);
                    const calldata = uIface.encodeFunctionData('execute(bytes,bytes[],uint256)', [
                        '0x0b010c',
                        [wrapInput, swapInput, refundInput],
                        swapDeadline
                    ]);
                    return {
                        to: universalRouter,
                        data: calldata,
                        value: maxInputAmount.toString(),
                        chainId: chainIdNum,
                        gasLimit: quote.gasEstimate.toString(),
                        gasEstimateUnits: quote.gasEstimate,
                        approvalTarget: CANONICAL_NATIVE_ADDRESS,
                        approvalAmount: '0',
                        requiredAllowanceRaw: '0'
                    };
                }
                else {
                    const swapInput = abiCoder.encode(['address', 'uint256', 'uint256', 'bytes', 'bool'], [ROUTER_ADDRESS_THIS, quote.amountOut, maxInputAmount, reversedPath, true]);
                    const unwrapInput = abiCoder.encode(['address', 'uint256'], [recipient, quote.amountOut]);
                    const calldata = uIface.encodeFunctionData('execute(bytes,bytes[],uint256)', [
                        '0x010c',
                        [swapInput, unwrapInput],
                        swapDeadline
                    ]);
                    const approvalTarget = isPermit2Supported(chainIdNum) ? PERMIT2_CANONICAL_ADDRESS : universalRouter;
                    return {
                        to: universalRouter,
                        data: calldata,
                        value: '0',
                        chainId: chainIdNum,
                        gasLimit: quote.gasEstimate.toString(),
                        gasEstimateUnits: quote.gasEstimate,
                        approvalTarget,
                        approvalAmount: maxInputAmount.toString(),
                        requiredAllowanceRaw: maxInputAmount.toString()
                    };
                }
            }
            const path = isMultiHop
                ? buildMultiHopPath(false)
                : solidityPacked(['address', 'uint24', 'address'], [tokenInAddr, quote.feeTierBps * 100, tokenOutAddr]);
            if (isNativeIn) {
                const wrapInput = abiCoder.encode(['address', 'uint256'], [ROUTER_ADDRESS_THIS, quote.amountIn]);
                const swapInput = abiCoder.encode(['address', 'uint256', 'uint256', 'bytes', 'bool'], [recipient, quote.amountIn, quote.minimumAmountOut, path, false]);
                const calldata = uIface.encodeFunctionData('execute(bytes,bytes[],uint256)', [
                    '0x0b00',
                    [wrapInput, swapInput],
                    swapDeadline
                ]);
                return {
                    to: universalRouter,
                    data: calldata,
                    value: quote.amountIn.toString(),
                    chainId: chainIdNum,
                    gasLimit: quote.gasEstimate.toString(),
                    gasEstimateUnits: quote.gasEstimate,
                    approvalTarget: CANONICAL_NATIVE_ADDRESS,
                    approvalAmount: '0',
                    requiredAllowanceRaw: '0'
                };
            }
            else {
                const swapInput = abiCoder.encode(['address', 'uint256', 'uint256', 'bytes', 'bool'], [ROUTER_ADDRESS_THIS, quote.amountIn, quote.minimumAmountOut, path, true]);
                const unwrapInput = abiCoder.encode(['address', 'uint256'], [recipient, quote.minimumAmountOut]);
                const calldata = uIface.encodeFunctionData('execute(bytes,bytes[],uint256)', [
                    '0x0001',
                    [swapInput, unwrapInput],
                    swapDeadline
                ]);
                const approvalTarget = isPermit2Supported(chainIdNum) ? PERMIT2_CANONICAL_ADDRESS : universalRouter;
                return {
                    to: universalRouter,
                    data: calldata,
                    value: '0',
                    chainId: chainIdNum,
                    gasLimit: quote.gasEstimate.toString(),
                    gasEstimateUnits: quote.gasEstimate,
                    approvalTarget,
                    approvalAmount: quote.amountIn.toString(),
                    requiredAllowanceRaw: quote.amountIn.toString()
                };
            }
        }
        const iface = new Interface(UNISWAP_V3_SWAP_ROUTER_ABI);
        const isSwapRouter02 = routerAddress.toLowerCase() === '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45'.toLowerCase() ||
            routerAddress.toLowerCase() === '0x2626664c2603336e57b271c5c0b26f421741e481'.toLowerCase() ||
            routerAddress.toLowerCase() === '0xb9714879f3842923608032f71fc48e3006863d23'.toLowerCase() ||
            routerAddress.toLowerCase() === '0xbb00ff08d01d300023c629e8ffffcb65a5a578ce'.toLowerCase();
        const swapRecipient = isNativeOut ? routerAddress : recipient;
        let swapCall: string;
        if (isExactOutput) {
            if (isSwapRouter02) {
                swapCall = iface.encodeFunctionData('exactOutputSingle((address,address,uint24,address,uint256,uint256,uint160))', [
                    [
                        tokenInAddr,
                        tokenOutAddr,
                        quote.feeTierBps * 100,
                        swapRecipient,
                        quote.amountOut,
                        maxInputAmount,
                        0
                    ]
                ]);
            }
            else {
                swapCall = iface.encodeFunctionData('exactOutputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))', [
                    [
                        tokenInAddr,
                        tokenOutAddr,
                        quote.feeTierBps * 100,
                        swapRecipient,
                        swapDeadline,
                        quote.amountOut,
                        maxInputAmount,
                        0
                    ]
                ]);
            }
            let calldata: string = swapCall;
            if (isNativeIn) {
                const refundCall = iface.encodeFunctionData('refundETH()', []);
                calldata = iface.encodeFunctionData('multicall(bytes[])', [[swapCall, refundCall]]);
            }
            else if (isNativeOut) {
                const unwrapCall = iface.encodeFunctionData('unwrapWETH9(uint256,address)', [quote.amountOut, recipient]);
                calldata = iface.encodeFunctionData('multicall(bytes[])', [[swapCall, unwrapCall]]);
            }
            return {
                to: routerAddress,
                data: calldata,
                value: isNativeIn ? maxInputAmount.toString() : '0',
                chainId: chainIdNum,
                gasLimit: quote.gasEstimate.toString(),
                gasEstimateUnits: quote.gasEstimate,
                approvalTarget: isNativeIn ? CANONICAL_NATIVE_ADDRESS : routerAddress,
                approvalAmount: isNativeIn ? '0' : maxInputAmount.toString(),
                requiredAllowanceRaw: isNativeIn ? '0' : maxInputAmount.toString()
            };
        }
        if (isMultiHop) {
            const packedPath = buildMultiHopPath(false);
            if (isSwapRouter02) {
                swapCall = iface.encodeFunctionData('exactInput((bytes,address,uint256,uint256))', [
                    [
                        packedPath,
                        swapRecipient,
                        quote.amountIn,
                        quote.minimumAmountOut
                    ]
                ]);
            }
            else {
                swapCall = iface.encodeFunctionData('exactInput((bytes,address,uint256,uint256,uint256))', [
                    [
                        packedPath,
                        swapRecipient,
                        swapDeadline,
                        quote.amountIn,
                        quote.minimumAmountOut
                    ]
                ]);
            }
        }
        else if (isSwapRouter02) {
            swapCall = iface.encodeFunctionData('exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))', [
                [
                    tokenInAddr,
                    tokenOutAddr,
                    quote.feeTierBps * 100,
                    swapRecipient,
                    quote.amountIn,
                    quote.minimumAmountOut,
                    0
                ]
            ]);
        }
        else {
            swapCall = iface.encodeFunctionData('exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))', [
                [
                    tokenInAddr,
                    tokenOutAddr,
                    quote.feeTierBps * 100,
                    swapRecipient,
                    swapDeadline,
                    quote.amountIn,
                    quote.minimumAmountOut,
                    0
                ]
            ]);
        }
        let calldata: string = swapCall;
        if (isNativeOut) {
            const unwrapCall = iface.encodeFunctionData('unwrapWETH9(uint256,address)', [quote.minimumAmountOut, recipient]);
            calldata = iface.encodeFunctionData('multicall(bytes[])', [[swapCall, unwrapCall]]);
        }
        return {
            to: routerAddress,
            data: calldata,
            value: isNativeIn ? quote.amountIn.toString() : '0',
            chainId: chainIdNum,
            gasLimit: quote.gasEstimate.toString(),
            gasEstimateUnits: quote.gasEstimate,
            approvalTarget: isNativeIn ? CANONICAL_NATIVE_ADDRESS : routerAddress,
            approvalAmount: quote.amountIn.toString(),
            requiredAllowanceRaw: quote.amountIn.toString()
        };
    }
}
