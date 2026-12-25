import { QuoteRequest, QuoteResponse, SwapRoute, TradeType, CrossChainIntent, SwapFee, QuoteValidationResult, ExecutableTransaction, Token, DEXQuote } from '@elis/types';
import { defaultChainRegistry } from '@elis/chains';
import { defaultDEXAggregator, DEXAggregator } from './dex';
import { defaultCrossChainAggregator, CrossChainAggregator } from './crosschain/crossChainAggregator';
import { defaultScoringService, ScoringService } from './scoring';
import { defaultSimulationEngine, SimulationEngine } from '@elis/security';
import { MAX_SWAP_AMOUNT_NUM } from './amountValidation';
import { ConfigurationError, AggregateCrossChainQuoteError, ExecutionUnavailableError, ZERO_ADDRESS, validateEvmAddress } from '@elis/contracts';
import { parseTokenUnits, formatTokenUnits } from './tokenDecimals';
import { defaultQuoteDiagnosticLogger } from './crosschain/quoteDiagnostics';
import { WRAPPED_NATIVE_ADDRESSES } from './dex/dexMath';
import { RouteArbitrator, RouteNormalizer } from './arbitration';
export type PlanBuilderFn = (params: {
    normalizedRoute: any;
    request: QuoteRequest;
    options?: any;
}) => any;
export class ElisRouter {
    private dexAggregator: DEXAggregator;
    private crossChainAggregator: CrossChainAggregator;
    private scoringService: ScoringService;
    private simulationEngine: SimulationEngine;
    private planBuilder?: PlanBuilderFn;
    private intentNonceCounter: number = 1001;
    constructor(dexAggregator = defaultDEXAggregator, crossChainAggregator = defaultCrossChainAggregator, scoringService = defaultScoringService, simulationEngine = defaultSimulationEngine, planBuilder?: PlanBuilderFn) {
        this.dexAggregator = dexAggregator;
        this.crossChainAggregator = crossChainAggregator;
        this.scoringService = scoringService;
        this.simulationEngine = simulationEngine;
        this.planBuilder = planBuilder;
    }
    public setPlanBuilder(planBuilder: PlanBuilderFn): void {
        this.planBuilder = planBuilder;
    }
    private evaluateDirectSameChainExecutability(params: {
        sourceChainExecutionEnvironment: string;
        sourceChainIdNum: number;
        effectiveTokenIn: Token;
        effectiveTokenOut: Token;
        dQuote: DEXQuote;
        callerAddress?: string;
        execution?: {
            to?: string;
            data?: string;
            approvalTarget?: string;
        };
        executionError?: string;
    }): {
        isExecutable: boolean;
        unexecutableReason?: string;
    } {
        const { sourceChainExecutionEnvironment, sourceChainIdNum, effectiveTokenIn, effectiveTokenOut, dQuote, callerAddress, execution, executionError } = params;
        if (sourceChainExecutionEnvironment !== 'EVM' || !sourceChainIdNum || sourceChainIdNum <= 0) {
            return { isExecutable: false, unexecutableReason: 'UNSUPPORTED_EXECUTION_ENVIRONMENT: Non-EVM direct DEX route.' };
        }
        if (dQuote.chainId !== sourceChainIdNum) {
            return {
                isExecutable: false,
                unexecutableReason: `CHAIN_MISMATCH: Quote chainId ${dQuote.chainId} does not match source chainId ${sourceChainIdNum}.`
            };
        }
        if (!dQuote.tokenIn?.address || dQuote.tokenIn.address.toLowerCase() !== effectiveTokenIn.address.toLowerCase()) {
            return { isExecutable: false, unexecutableReason: 'TOKEN_IN_MISMATCH: Quote tokenIn does not match requested tokenIn.' };
        }
        if (!dQuote.tokenOut?.address || dQuote.tokenOut.address.toLowerCase() !== effectiveTokenOut.address.toLowerCase()) {
            return { isExecutable: false, unexecutableReason: 'TOKEN_OUT_MISMATCH: Quote tokenOut does not match requested tokenOut.' };
        }
        if (typeof dQuote.amountIn !== 'bigint' || dQuote.amountIn <= 0n || typeof dQuote.amountOut !== 'bigint' || dQuote.amountOut <= 0n) {
            return { isExecutable: false, unexecutableReason: 'INVALID_QUOTE_AMOUNTS: Quote amounts must be positive.' };
        }
        if (typeof dQuote.minimumAmountOut !== 'bigint' || dQuote.minimumAmountOut < 0n || dQuote.minimumAmountOut > dQuote.amountOut) {
            return { isExecutable: false, unexecutableReason: 'INVALID_MINIMUM_OUTPUT: Quote minimumAmountOut is invalid or exceeds amountOut.' };
        }
        if (!dQuote.executionTarget || dQuote.executionTarget === ZERO_ADDRESS || dQuote.executionTarget.trim() === '') {
            return { isExecutable: false, unexecutableReason: 'INVALID_EXECUTION_TARGET: Quote executionTarget is missing or ZeroAddress.' };
        }
        try {
            validateEvmAddress(dQuote.executionTarget, 'Quote Execution Target');
        }
        catch (err: any) {
            return { isExecutable: false, unexecutableReason: `INVALID_EXECUTION_TARGET: ${err?.message || err}` };
        }
        if (!callerAddress) {
            return { isExecutable: false, unexecutableReason: 'WALLET_NOT_CONNECTED: Connect wallet for executable signing calldata.' };
        }
        if (executionError) {
            return { isExecutable: false, unexecutableReason: `EXECUTION_BUILD_FAILED: ${executionError}` };
        }
        if (!execution) {
            return { isExecutable: false, unexecutableReason: 'EXECUTION_CALLDATA_UNAVAILABLE: Executable transaction was not constructed.' };
        }
        if (!execution.to || execution.to === ZERO_ADDRESS || execution.to.trim() === '') {
            return { isExecutable: false, unexecutableReason: 'INVALID_EXECUTION_TARGET: Execution target is missing or ZeroAddress.' };
        }
        try {
            validateEvmAddress(execution.to, 'Execution Target');
        }
        catch (err: any) {
            return { isExecutable: false, unexecutableReason: `INVALID_EXECUTION_TARGET: ${err?.message || err}` };
        }
        if (execution.to.toLowerCase() !== dQuote.executionTarget.toLowerCase()) {
            return {
                isExecutable: false,
                unexecutableReason: `EXECUTION_TARGET_MISMATCH: Execution target ${execution.to} does not match quote target ${dQuote.executionTarget}.`
            };
        }
        if (!execution.data || !/^0x[0-9a-fA-F]+$/.test(execution.data) || execution.data.length < 10 || execution.data.length % 2 !== 0) {
            return {
                isExecutable: false,
                unexecutableReason: `INVALID_CALLDATA: Execution calldata is missing, empty, or malformed (got "${execution.data || ''}").`
            };
        }
        if (!effectiveTokenIn.isNative && execution.approvalTarget !== undefined) {
            if (!execution.approvalTarget || execution.approvalTarget === ZERO_ADDRESS || execution.approvalTarget.trim() === '') {
                return { isExecutable: false, unexecutableReason: 'INVALID_APPROVAL_TARGET: Approval target is missing or ZeroAddress for non-native token.' };
            }
            try {
                validateEvmAddress(execution.approvalTarget, 'Approval Target');
            }
            catch (err: any) {
                return { isExecutable: false, unexecutableReason: `INVALID_APPROVAL_TARGET: ${err?.message || err}` };
            }
        }
        return { isExecutable: true };
    }
    public async getQuote(request: QuoteRequest): Promise<QuoteResponse> {
        const sourceChain = defaultChainRegistry.getChain(request.sourceChainId);
        const destChain = defaultChainRegistry.getChain(request.destinationChainId);
        if (!sourceChain) {
            throw new ConfigurationError(`Source chain ${request.sourceChainId} is not recognized`, 'UNKNOWN_SOURCE_CHAIN');
        }
        if (!destChain) {
            throw new ConfigurationError(`Destination chain ${request.destinationChainId} is not recognized`, 'UNKNOWN_DEST_CHAIN');
        }
        if (!defaultChainRegistry.supportsCapability(request.sourceChainId, 'swap')) {
            throw new ConfigurationError(`Swap capability is not supported on ${sourceChain.canonicalName} (${sourceChain.tier} - ${sourceChain.operationalStatus})`, 'SWAP_UNSUPPORTED');
        }
        if (!defaultChainRegistry.supportsCapability(request.destinationChainId, 'swap')) {
            throw new ConfigurationError(`Swap capability is not supported on ${destChain.canonicalName} (${destChain.tier} - ${destChain.operationalStatus})`, 'SWAP_UNSUPPORTED');
        }
        const isCrossChain = request.sourceChainId !== request.destinationChainId;
        const tradeType: TradeType = request.tradeType || 'EXACT_INPUT';
        const tokenInDecimals = request.tokenIn.decimals !== undefined ? request.tokenIn.decimals : 18;
        const tokenOutDecimals = request.tokenOut.decimals !== undefined ? request.tokenOut.decimals : 18;
        const callerAddress = request.userWalletAddress || (request as any).userAddress || request.recipientAddress || (request as any).recipient || undefined;
        const targetRecipient = request.recipientAddress || (request as any).recipient || callerAddress || '';
        const hasValidPrices = Boolean(request.tokenIn.priceUSD && request.tokenIn.priceUSD > 0 &&
            request.tokenOut.priceUSD && request.tokenOut.priceUSD > 0);
        const priceInUSD = request.tokenIn.priceUSD && request.tokenIn.priceUSD > 0 ? request.tokenIn.priceUSD : 1;
        const priceOutUSD = request.tokenOut.priceUSD && request.tokenOut.priceUSD > 0 ? request.tokenOut.priceUSD : 1;
        const referencePrice = hasValidPrices ? (request.tokenIn.priceUSD! / request.tokenOut.priceUSD!) : undefined;
        const effectiveTokenIn: Token = { ...request.tokenIn, priceUSD: priceInUSD };
        const effectiveTokenOut: Token = { ...request.tokenOut, priceUSD: priceOutUSD };
        const effectiveAmountInRaw = request.amountInRaw
            ? request.amountInRaw
            : request.amountIn !== undefined && request.amountIn !== null
                ? parseTokenUnits(request.amountIn.toString(), tokenInDecimals)
                : '0';
        let amountInBig: bigint = BigInt(effectiveAmountInRaw);
        let amountOutBig: bigint = 0n;
        let amountInNum: number = Number(formatTokenUnits(amountInBig, tokenInDecimals));
        let amountOutNum: number = 0;
        let maximumInputRaw: string | undefined;
        let maximumInputFormatted: string | undefined;
        let minimumReceivedRaw: string = '0';
        let minimumReceivedNum: number = 0;
        let routes: SwapRoute[] = [];
        let bestRoute: SwapRoute;
        let selectedNormalizedRoute: any = null;
        const slippagePct = request.slippageTolerancePercent !== undefined && !isNaN(request.slippageTolerancePercent) ? request.slippageTolerancePercent : 0.5;
        const slippageBps = Math.floor(slippagePct * 100);
        const quoteTimestamp = Date.now();
        const freshnessSeconds = 15;
        const expiresAt = quoteTimestamp + freshnessSeconds * 1000;
        const deadline = quoteTimestamp + (request.deadlineSeconds || 1200) * 1000;
        const deadlineSeconds = Math.floor(deadline / 1000);
        if (isCrossChain) {
            routes = await this.crossChainAggregator.findCrossChainRoutes({
                request: {
                    ...request,
                    amountInRaw: effectiveAmountInRaw,
                    tokenIn: effectiveTokenIn,
                    tokenOut: effectiveTokenOut,
                    userWalletAddress: callerAddress,
                    recipientAddress: targetRecipient
                },
                userAddress: callerAddress
            });
            if (routes.length === 0) {
                const diagnosticsList = defaultQuoteDiagnosticLogger.getDiagnostics(request.sourceChainId, request.destinationChainId);
                const diagMap: Record<string, any> = {};
                for (const d of diagnosticsList) {
                    diagMap[d.provider] = {
                        requestStatus: d.requestStatus,
                        error: d.normalizedError || d.unexecutableReason || 'UNKNOWN',
                        message: d.providerErrorMessage || d.unexecutableReason
                    };
                }
                throw new AggregateCrossChainQuoteError({
                    sourceChainId: request.sourceChainId,
                    destinationChainId: request.destinationChainId,
                    sourceTokenSymbol: request.tokenIn.symbol,
                    destinationTokenSymbol: request.tokenOut.symbol,
                    providerDiagnostics: diagMap
                });
            }
            try {
                const normalized = routes.map((r) => RouteNormalizer.normalize(r, request));
                const arbResult = RouteArbitrator.arbitrate(normalized, request, {
                    executionMode: request.executionMode
                });
                if (arbResult.selectedRoute) {
                    selectedNormalizedRoute = arbResult.selectedRoute;
                    const match = routes.find((r) => r.id === arbResult.selectedRoute!.routeId);
                    bestRoute = match || routes[0];
                }
                else if (request.executionMode === 'LIVE_EXECUTION' ||
                    request.executionMode === 'LIVE_ONCHAIN' ||
                    request.executionMode === 'PREFLIGHT_ONLY') {
                    const reasons = arbResult.rejectedCandidates
                        .map((c) => `${c.route.bridgeProvider || c.route.routeId}: ${c.reason}`)
                        .join('; ');
                    throw new ExecutionUnavailableError(`No executable route passed arbitration: ${reasons || 'All candidates rejected by RouteCapabilityFilter'}`);
                }
                else {
                    bestRoute = routes[0];
                    bestRoute.isExecutable = false;
                    bestRoute.unexecutableReason =
                        arbResult.rejectedCandidates[0]?.reason || 'READ_ONLY_MODE: Route not executable.';
                }
            }
            catch (err: any) {
                if (request.executionMode === 'LIVE_EXECUTION' ||
                    request.executionMode === 'LIVE_ONCHAIN' ||
                    request.executionMode === 'PREFLIGHT_ONLY') {
                    throw err;
                }
                bestRoute = routes[0];
                bestRoute.isExecutable = false;
                bestRoute.unexecutableReason = err?.message || 'ARBITRATION_FAILED';
            }
            const ccQuote = bestRoute.crossChainQuote!;
            amountInBig = BigInt(ccQuote.sourceAmountRaw);
            amountOutBig = BigInt(ccQuote.destinationAmountRaw);
            minimumReceivedRaw = ccQuote.minDestinationAmountRaw;
            amountInNum = Number(formatTokenUnits(amountInBig, tokenInDecimals));
            amountOutNum = Number(formatTokenUnits(amountOutBig, tokenOutDecimals));
            minimumReceivedNum = Number(formatTokenUnits(BigInt(minimumReceivedRaw), tokenOutDecimals));
            if (callerAddress && !bestRoute.execution) {
                try {
                    bestRoute.execution = await this.crossChainAggregator.buildExecution(ccQuote, callerAddress, targetRecipient || callerAddress);
                }
                catch {
                }
            }
        }
        else {
            if (sourceChain.executionEnvironment !== 'EVM' || !sourceChain.chainId || sourceChain.chainId <= 0) {
                throw new ExecutionUnavailableError(`[ElisRouter] Direct DEX swaps are unavailable for non-EVM network "${sourceChain.canonicalName}" (${sourceChain.id})`);
            }
            const sourceChainIdNum = sourceChain.chainId;
            if (tradeType === 'EXACT_INPUT') {
                if (request.amountInRaw) {
                    amountInBig = BigInt(request.amountInRaw);
                }
                else if (request.amountIn !== undefined && request.amountIn !== null) {
                    const inStr = request.amountIn.toString();
                    amountInBig = BigInt(parseTokenUnits(inStr, tokenInDecimals));
                }
                else {
                    amountInBig = 0n;
                }
                amountInNum = Number(formatTokenUnits(amountInBig, tokenInDecimals));
                if (amountInNum > MAX_SWAP_AMOUNT_NUM) {
                    throw new Error(`Swap amount (${amountInNum.toLocaleString()}) exceeds maximum allowed limit of ${MAX_SWAP_AMOUNT_NUM.toLocaleString()}`);
                }
            }
            else {
                if (request.amountOutRaw) {
                    amountOutBig = BigInt(request.amountOutRaw);
                }
                else if (request.amountOut !== undefined && request.amountOut !== null) {
                    const outStr = request.amountOut.toString();
                    amountOutBig = BigInt(parseTokenUnits(outStr, tokenOutDecimals));
                }
                else {
                    amountOutBig = 0n;
                }
                amountOutNum = Number(formatTokenUnits(amountOutBig, tokenOutDecimals));
                if (amountOutNum > MAX_SWAP_AMOUNT_NUM) {
                    throw new Error(`Swap amount (${amountOutNum.toLocaleString()}) exceeds maximum allowed limit of ${MAX_SWAP_AMOUNT_NUM.toLocaleString()}`);
                }
                const spotRatio = priceOutUSD / priceInUSD;
                const expectedInNum = amountOutNum * spotRatio * (10000 / 9970);
                const rawInStr = parseTokenUnits(expectedInNum.toFixed(Math.min(tokenInDecimals, 18)), tokenInDecimals);
                amountInBig = BigInt(rawInStr === '0' ? '1' : rawInStr);
                amountInNum = Number(formatTokenUnits(amountInBig, tokenInDecimals));
            }
            const reqMode = (request as any).dexAggregationMode || (request as any).aggregationMode;
            const dexQuotes = await this.dexAggregator.getQuotes({
                chainId: sourceChainIdNum,
                tokenIn: effectiveTokenIn,
                tokenOut: effectiveTokenOut,
                amountIn: amountInBig,
                slippageToleranceBps: slippageBps,
                tradeType,
                amountOut: tradeType === 'EXACT_OUTPUT' ? amountOutBig : undefined,
                recipient: targetRecipient || undefined,
                mode: reqMode
            });
            for (const dQuote of dexQuotes) {
                let execution = undefined;
                let executionError: string | undefined = undefined;
                if (callerAddress) {
                    try {
                        execution = await this.dexAggregator.buildExecution(dQuote, callerAddress, targetRecipient || callerAddress, deadlineSeconds, reqMode);
                    }
                    catch (err: any) {
                        executionError = err?.message || String(err);
                    }
                }
                const executability = this.evaluateDirectSameChainExecutability({
                    sourceChainExecutionEnvironment: sourceChain.executionEnvironment,
                    sourceChainIdNum,
                    effectiveTokenIn,
                    effectiveTokenOut,
                    dQuote,
                    callerAddress,
                    execution,
                    executionError
                });
                routes.push({
                    id: `route-direct-${dQuote.provider.toLowerCase()}-${sourceChain.id}`,
                    routeType: 'DIRECT',
                    hops: [
                        {
                            dexProtocol: dQuote.provider,
                            poolAddress: dQuote.executionTarget,
                            tokenIn: effectiveTokenIn,
                            tokenOut: effectiveTokenOut,
                            feeTierBps: dQuote.feeTierBps,
                            proportionPercent: 100,
                            estimatedGas: dQuote.gasEstimate
                        }
                    ],
                    dexQuote: dQuote,
                    execution,
                    gasCostUSD: defaultChainRegistry.getEstimatedGasCostUSD(sourceChain.id, 'SWAP', request.gasPreset),
                    estimatedGasUnits: dQuote.gasEstimate,
                    isExecutable: executability.isExecutable,
                    unexecutableReason: executability.unexecutableReason
                });
            }
            if (dexQuotes.length >= 2 && amountInBig > 10n * 10n ** 18n) {
                routes.push({
                    id: `route-split-${dexQuotes[0].provider.toLowerCase()}-${dexQuotes[1].provider.toLowerCase()}-${sourceChain.id}`,
                    routeType: 'SPLIT_ROUTE',
                    hops: [
                        {
                            dexProtocol: dexQuotes[0].provider,
                            poolAddress: dexQuotes[0].executionTarget,
                            tokenIn: effectiveTokenIn,
                            tokenOut: effectiveTokenOut,
                            feeTierBps: dexQuotes[0].feeTierBps,
                            proportionPercent: 60,
                            estimatedGas: dexQuotes[0].gasEstimate
                        },
                        {
                            dexProtocol: dexQuotes[1].provider,
                            poolAddress: dexQuotes[1].executionTarget,
                            tokenIn: effectiveTokenIn,
                            tokenOut: effectiveTokenOut,
                            feeTierBps: dexQuotes[1].feeTierBps,
                            proportionPercent: 40,
                            estimatedGas: dexQuotes[1].gasEstimate
                        }
                    ],
                    dexQuote: dexQuotes[0],
                    gasCostUSD: defaultChainRegistry.getEstimatedGasCostUSD(sourceChain.id, 'SWAP', request.gasPreset),
                    estimatedGasUnits: dexQuotes[0].gasEstimate + dexQuotes[1].gasEstimate,
                    isExecutable: false,
                    unexecutableReason: 'SPLIT_ROUTE_EXECUTION_UNAVAILABLE: Split-route execution calldata is not constructed.'
                });
            }
            const connectorAddress = WRAPPED_NATIVE_ADDRESSES[sourceChainIdNum] || '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
            const nativeSym = sourceChain.nativeCurrency?.symbol || 'ETH';
            const connectorSymbol = nativeSym === 'ETH' ? 'WETH' : `W${nativeSym}`;
            const isConnectorPair =
                effectiveTokenIn.address.toLowerCase() !== connectorAddress.toLowerCase() &&
                effectiveTokenOut.address.toLowerCase() !== connectorAddress.toLowerCase() &&
                effectiveTokenIn.symbol !== 'WETH' &&
                effectiveTokenOut.symbol !== 'WETH' &&
                effectiveTokenIn.symbol !== connectorSymbol &&
                effectiveTokenOut.symbol !== connectorSymbol &&
                effectiveTokenIn.symbol !== nativeSym &&
                effectiveTokenOut.symbol !== nativeSym;
            if (tradeType !== 'EXACT_OUTPUT' && (dexQuotes.length === 0 || isConnectorPair)) {
                const connectorToken: Token = {
                    address: connectorAddress,
                    chainId: sourceChain.id,
                    name: `Wrapped ${sourceChain.nativeCurrency?.name || 'Ether'}`,
                    symbol: connectorSymbol,
                    decimals: sourceChain.nativeCurrency?.decimals || 18,
                    priceUSD: nativeSym === 'ETH' ? 2450.0 : undefined,
                    verificationTier: 'VERIFIED_CANONICAL'
                };
                const hop1Quotes = await this.dexAggregator.getQuotes({
                    chainId: sourceChainIdNum,
                    tokenIn: effectiveTokenIn,
                    tokenOut: connectorToken,
                    amountIn: amountInBig,
                    slippageToleranceBps: Math.floor(slippageBps / 2),
                    recipient: targetRecipient || undefined,
                    mode: reqMode
                });
                if (hop1Quotes.length > 0) {
                    const hop1Quote = hop1Quotes[0];
                    const hop2Quotes = await this.dexAggregator.getQuotes({
                        chainId: sourceChainIdNum,
                        tokenIn: connectorToken,
                        tokenOut: effectiveTokenOut,
                        amountIn: hop1Quote.amountOut,
                        slippageToleranceBps: Math.floor(slippageBps / 2),
                        recipient: targetRecipient || undefined,
                        mode: reqMode
                    });
                    if (hop2Quotes.length > 0) {
                        const sameProviderHop2 = hop2Quotes.find((q) => q.provider === hop1Quote.provider);
                        const hop2Quote = sameProviderHop2 || hop2Quotes[0];
                        const isSameProvider = hop1Quote.provider === hop2Quote.provider;
                        const multihopQuote: DEXQuote = {
                            provider: hop1Quote.provider,
                            providerName: `${hop1Quote.providerName} Multi-Hop`,
                            chainId: sourceChainIdNum,
                            tokenIn: effectiveTokenIn,
                            tokenOut: effectiveTokenOut,
                            amountIn: amountInBig,
                            amountOut: hop2Quote.amountOut,
                            minimumAmountOut: hop2Quote.minimumAmountOut,
                            feeAmount: hop1Quote.feeAmount + hop2Quote.feeAmount,
                            feeTierBps: hop1Quote.feeTierBps,
                            priceImpactPercent: hop1Quote.priceImpactPercent + hop2Quote.priceImpactPercent,
                            executionTarget: hop1Quote.executionTarget,
                            approvalTarget: hop1Quote.approvalTarget,
                            gasEstimate: hop1Quote.gasEstimate + hop2Quote.gasEstimate,
                            gasCostUSD: hop1Quote.gasCostUSD + hop2Quote.gasCostUSD,
                            quoteTimestamp: Date.now(),
                            expiration: Date.now() + 15000,
                            routePath: [effectiveTokenIn.address, connectorToken.address, effectiveTokenOut.address],
                            routeHops: isSameProvider ? [
                                { tokenIn: effectiveTokenIn.address, tokenOut: connectorToken.address, feeTierBps: hop1Quote.feeTierBps },
                                { tokenIn: connectorToken.address, tokenOut: effectiveTokenOut.address, feeTierBps: hop2Quote.feeTierBps }
                            ] : undefined,
                            liquiditySource: (hop1Quote.liquiditySource === 'LIVE_RPC' && hop2Quote.liquiditySource === 'LIVE_RPC') ? 'LIVE_RPC' : (hop1Quote.liquiditySource || 'SIMULATION')
                        };
                        routes.push({
                            id: `route-multihop-${sourceChain.id}`,
                            routeType: 'MULTI_HOP',
                            hops: [
                                {
                                    dexProtocol: hop1Quote.provider,
                                    poolAddress: hop1Quote.executionTarget,
                                    tokenIn: effectiveTokenIn,
                                    tokenOut: connectorToken,
                                    feeTierBps: hop1Quote.feeTierBps,
                                    proportionPercent: 100,
                                    estimatedGas: hop1Quote.gasEstimate
                                },
                                {
                                    dexProtocol: hop2Quote.provider,
                                    poolAddress: hop2Quote.executionTarget,
                                    tokenIn: connectorToken,
                                    tokenOut: effectiveTokenOut,
                                    feeTierBps: hop2Quote.feeTierBps,
                                    proportionPercent: 100,
                                    estimatedGas: hop2Quote.gasEstimate
                                }
                            ],
                            dexQuote: multihopQuote,
                            gasCostUSD: defaultChainRegistry.getEstimatedGasCostUSD(sourceChain.id, 'SWAP', request.gasPreset),
                            estimatedGasUnits: multihopQuote.gasEstimate,
                            isExecutable: false,
                            unexecutableReason: 'MULTI_HOP_EXECUTION_UNAVAILABLE: Multi-hop execution calldata is not constructed.'
                        });
                    }
                }
            }
            if (dexQuotes.length === 0 && routes.length === 0) {
                throw new ConfigurationError(`[ElisRouter] No DEX liquidity or route available on ${sourceChain.canonicalName} for ${request.tokenIn.symbol}/${request.tokenOut.symbol}`, 'NO_DEX_QUOTE_AVAILABLE');
            }
            try {
                const normalized = routes.map((r) => RouteNormalizer.normalize(r, request));
                const arbResult = RouteArbitrator.arbitrate(normalized, request, {
                    executionMode: request.executionMode
                });
                if (arbResult.selectedRoute) {
                    selectedNormalizedRoute = arbResult.selectedRoute;
                    const match = routes.find((r) => r.id === arbResult.selectedRoute!.routeId);
                    bestRoute = match || routes[0];
                }
                else if (request.executionMode === 'LIVE_EXECUTION' ||
                    request.executionMode === 'LIVE_ONCHAIN' ||
                    request.executionMode === 'PREFLIGHT_ONLY') {
                    const reasons = arbResult.rejectedCandidates
                        .map((c) => `${c.route.sourceDex || c.route.routeId}: ${c.reason}`)
                        .join('; ');
                    throw new ExecutionUnavailableError(`No executable DEX route passed arbitration: ${reasons || 'All candidates rejected by RouteCapabilityFilter'}`);
                }
                else {
                    bestRoute = routes[0];
                    bestRoute.isExecutable = false;
                    bestRoute.unexecutableReason =
                        arbResult.rejectedCandidates[0]?.reason || 'READ_ONLY_MODE: Route not executable.';
                }
            }
            catch (err: any) {
                if (request.executionMode === 'LIVE_EXECUTION' ||
                    request.executionMode === 'LIVE_ONCHAIN' ||
                    request.executionMode === 'PREFLIGHT_ONLY') {
                    throw err;
                }
                bestRoute = routes[0];
                bestRoute.isExecutable = false;
                bestRoute.unexecutableReason = err?.message || 'ARBITRATION_FAILED';
            }
            const bestDEXQuote = bestRoute.dexQuote!;
            if (tradeType === 'EXACT_OUTPUT' && bestDEXQuote.tradeType === 'EXACT_OUTPUT') {
                amountInBig = bestDEXQuote.amountIn;
                amountInNum = Number(formatTokenUnits(amountInBig, tokenInDecimals));
                amountOutBig = bestDEXQuote.amountOut;
                minimumReceivedRaw = bestDEXQuote.minimumAmountOut.toString();
                amountOutNum = Number(formatTokenUnits(amountOutBig, tokenOutDecimals));
                minimumReceivedNum = Number(formatTokenUnits(BigInt(minimumReceivedRaw), tokenOutDecimals));
                maximumInputRaw = bestDEXQuote.maximumAmountIn
                    ? bestDEXQuote.maximumAmountIn.toString()
                    : this.scoringService.calculateMaximumInput(amountInBig.toString(), request.slippageTolerancePercent);
                maximumInputFormatted = Number(formatTokenUnits(BigInt(maximumInputRaw), tokenInDecimals)).toLocaleString(undefined, { maximumFractionDigits: 6 });
            }
            else {
                amountOutBig = bestDEXQuote.amountOut;
                minimumReceivedRaw = bestDEXQuote.minimumAmountOut.toString();
                amountOutNum = Number(formatTokenUnits(amountOutBig, tokenOutDecimals));
                minimumReceivedNum = Number(formatTokenUnits(BigInt(minimumReceivedRaw), tokenOutDecimals));
                if (tradeType === 'EXACT_OUTPUT') {
                    maximumInputRaw = this.scoringService.calculateMaximumInput(amountInBig.toString(), request.slippageTolerancePercent);
                    maximumInputFormatted = Number(formatTokenUnits(BigInt(maximumInputRaw), tokenInDecimals)).toLocaleString(undefined, { maximumFractionDigits: 6 });
                }
            }
        }
        const tradeValueUSD = amountInNum * priceInUSD;
        const executionPrice = amountInNum > 0 && amountOutNum > 0 ? (amountOutNum / amountInNum) : (priceInUSD / priceOutUSD);
        if (amountInBig <= 0n || amountOutBig <= 0n || amountInNum <= 0 || amountOutNum <= 0) {
            throw new ConfigurationError('QUOTE_INVALID: Quoted amount is zero or negative', 'QUOTE_INVALID');
        }
        if (BigInt(minimumReceivedRaw) > amountOutBig) {
            throw new ConfigurationError('QUOTE_INVALID: Minimum received raw amount exceeds quoted output amount', 'QUOTE_INVALID');
        }
        if (priceInUSD > 0 && priceOutUSD > 0) {
            const spotRatio = priceInUSD / priceOutUSD;
            const isMicroDust = (amountInNum * priceInUSD < 0.001);
            if (!isMicroDust && (executionPrice > spotRatio * 100 || executionPrice < spotRatio / 100)) {
                throw new ConfigurationError(`QUOTE_INVALID: Quoted execution rate (${executionPrice}) diverges anomalously from reference market rate (${spotRatio})`, 'QUOTE_INVALID');
            }
        }
        const poolFeeBps = bestRoute.dexQuote?.feeTierBps || 30;
        const swapFeeRaw = ((amountInBig * BigInt(poolFeeBps)) / 10000n).toString();
        const swapFeeNum = (amountInNum * poolFeeBps) / 10000;
        const swapFeeUSD = request.tokenIn.priceUSD ? swapFeeNum * request.tokenIn.priceUSD : 0;
        const swapFee: SwapFee = {
            feeBps: poolFeeBps,
            feeAmountRaw: swapFeeRaw,
            feeAmountFormatted: swapFeeNum.toLocaleString(undefined, { maximumFractionDigits: 6 }),
            feeUSD: Number(swapFeeUSD.toFixed(4))
        };
        const protocolFee = this.scoringService.calculateProtocolFee({
            tokenIn: effectiveTokenIn,
            amountInRaw: amountInBig.toString(),
            amountInNum
        });
        const totalFeeBps = protocolFee.feeBps + poolFeeBps;
        const priceImpact = this.scoringService.calculatePriceImpact({
            tokenIn: effectiveTokenIn,
            tokenOut: effectiveTokenOut,
            amountInNum,
            amountOutExpectedNum: amountOutNum,
            referencePrice,
            feeBpsTotal: totalFeeBps
        });
        const effectiveExecutionScore = this.scoringService.calculateEffectiveExecutionScore({
            priceImpactPercent: priceImpact.percentage,
            gasCostUSD: bestRoute.gasCostUSD || 0.1,
            tradeValueUSD,
            slippagePercent: request.slippageTolerancePercent,
            hasBridgeStep: isCrossChain
        });
        let executableTransaction: ExecutableTransaction | undefined = undefined;
        if (bestRoute.execution && callerAddress && sourceChain.chainId) {
            executableTransaction = {
                to: bestRoute.execution.to,
                data: bestRoute.execution.data,
                value: bestRoute.execution.value,
                from: callerAddress,
                chainId: sourceChain.chainId,
                approvalTarget: bestRoute.execution.approvalTarget,
                amountInRaw: amountInBig.toString(),
                minimumOutRaw: minimumReceivedRaw
            };
        }
        else if (callerAddress && bestRoute.dexQuote && sourceChain.chainId) {
            try {
                const reqMode = (request as any).dexAggregationMode || (request as any).aggregationMode;
                const exec = await this.dexAggregator.buildExecution(bestRoute.dexQuote, callerAddress, targetRecipient || callerAddress, deadlineSeconds, reqMode);
                if (exec && exec.data && exec.data !== '0x') {
                    bestRoute.execution = exec;
                    executableTransaction = {
                        to: exec.to,
                        data: exec.data,
                        value: exec.value,
                        from: callerAddress,
                        chainId: sourceChain.chainId,
                        approvalTarget: exec.approvalTarget,
                        amountInRaw: amountInBig.toString(),
                        minimumOutRaw: minimumReceivedRaw
                    };
                }
            }
            catch (execErr) {
                console.warn('[ElisRouter] Fallback buildExecution note:', execErr);
            }
        }
        else if (callerAddress && bestRoute.crossChainQuote && sourceChain.chainId) {
            try {
                const exec = await this.crossChainAggregator.buildExecution(bestRoute.crossChainQuote, callerAddress, targetRecipient || callerAddress);
                if (exec && exec.data && exec.data !== '0x') {
                    bestRoute.execution = exec;
                    executableTransaction = {
                        to: exec.to,
                        data: exec.data,
                        value: exec.value,
                        from: callerAddress,
                        chainId: sourceChain.chainId,
                        approvalTarget: exec.approvalTarget,
                        amountInRaw: amountInBig.toString(),
                        minimumOutRaw: minimumReceivedRaw
                    };
                }
            }
            catch (execErr) {
                console.warn('[ElisRouter] Fallback cross-chain buildExecution note:', execErr);
            }
        }
        const isExecutable = Boolean(callerAddress &&
            executableTransaction &&
            executableTransaction.data &&
            executableTransaction.data !== '0x' &&
            executableTransaction.data.length > 2);
        const validation: QuoteValidationResult = {
            isValid: true,
            isExecutable,
            errors: [],
            warnings: [],
            validatedAt: quoteTimestamp
        };
        if (amountInBig <= 0n) {
            validation.isValid = false;
            validation.errors.push('Amount in must be greater than zero');
        }
        if (amountOutBig <= 0n) {
            validation.isValid = false;
            validation.errors.push('Quoted amount out is zero');
        }
        if (!callerAddress) {
            validation.warnings.push('Wallet not connected. Connect wallet for executable signing calldata.');
        }
        if (callerAddress && (!executableTransaction || !isExecutable)) {
            validation.isValid = false;
            validation.isExecutable = false;
            validation.errors.push('Executable transaction could not be constructed');
        }
        const routerAddress = isCrossChain
            ? bestRoute.crossChainQuote?.executionTarget
            : bestRoute.dexQuote?.executionTarget;
        let simulationPreview = undefined;
        if (routerAddress && callerAddress) {
            simulationPreview = await this.simulationEngine.simulateSwap({
                chainId: request.sourceChainId,
                userAddress: callerAddress,
                routerAddress,
                tokenIn: effectiveTokenIn,
                tokenOut: effectiveTokenOut,
                amountInRaw: amountInBig.toString(),
                amountOutExpectedRaw: amountOutBig.toString(),
                slippageTolerancePercent: request.slippageTolerancePercent,
                calldata: executableTransaction?.data || (isCrossChain ? bestRoute.crossChainQuote?.calldata : undefined),
                valueWei: executableTransaction?.value || (isCrossChain ? bestRoute.crossChainQuote?.value : undefined)
            });
        }
        let intent: CrossChainIntent | undefined;
        if (isCrossChain) {
            const orderId = `intent_${Date.now()}_${this.intentNonceCounter++}`;
            intent = {
                orderId,
                sourceChainId: request.sourceChainId,
                destinationChainId: request.destinationChainId,
                sourceToken: effectiveTokenIn,
                destinationToken: effectiveTokenOut,
                sourceAmountRaw: amountInBig.toString(),
                minDestinationAmountRaw: minimumReceivedRaw,
                recipient: targetRecipient,
                deadline,
                nonce: this.intentNonceCounter,
                status: 'CREATED',
                solverId: bestRoute.crossChainQuote?.provider,
                createdAt: quoteTimestamp
            };
        }
        const uniqueNonce = this.intentNonceCounter++;
        return {
            requestId: `req_${Date.now()}_${uniqueNonce}`,
            request,
            tradeType,
            routes,
            bestRoute,
            amountIn: amountInBig.toString(),
            amountInRaw: amountInBig.toString(),
            amountInFormatted: amountInNum > 0 && amountInNum < 0.0001
                ? formatTokenUnits(amountInBig, tokenInDecimals).replace(/\.?0+$/, '') || '0'
                : amountInNum.toLocaleString(undefined, { maximumFractionDigits: Math.min(tokenInDecimals, 8) }),
            amountOut: amountOutBig.toString(),
            amountOutRaw: amountOutBig.toString(),
            amountOutFormatted: amountOutNum > 0 && amountOutNum < 0.0001
                ? (formatTokenUnits(amountOutBig, tokenOutDecimals).replace(/\.?0+$/, '') || '0')
                : amountOutNum.toLocaleString(undefined, { maximumFractionDigits: Math.min(tokenOutDecimals, 6) }),
            minimumReceivedRaw,
            minimumReceivedFormatted: minimumReceivedNum > 0 && minimumReceivedNum < 0.0001
                ? (formatTokenUnits(BigInt(minimumReceivedRaw), tokenOutDecimals).replace(/\.?0+$/, '') || '0')
                : minimumReceivedNum.toLocaleString(undefined, { maximumFractionDigits: Math.min(tokenOutDecimals, 6) }),
            maximumInputRaw,
            maximumInputFormatted,
            executionPrice,
            referencePrice,
            priceImpact,
            protocolFee,
            swapFee,
            effectiveExecutionScore,
            quoteTimestamp,
            expiresAt,
            deadline,
            freshnessSeconds,
            simulationPreview,
            intent,
            dexQuote: bestRoute.dexQuote,
            crossChainQuote: bestRoute.crossChainQuote,
            executionTarget: executableTransaction?.to || routerAddress || '',
            approvalAddress: executableTransaction?.approvalTarget || (isCrossChain ? bestRoute.crossChainQuote?.approvalTarget : bestRoute.dexQuote?.approvalTarget) || '',
            calldata: executableTransaction?.data || (isCrossChain ? bestRoute.crossChainQuote?.calldata : bestRoute.dexQuote?.calldata) || '0x',
            isExecutable,
            executableTransaction,
            validation,
            executionPlan: selectedNormalizedRoute && this.planBuilder
                ? this.planBuilder({
                    normalizedRoute: selectedNormalizedRoute,
                    request,
                    options: { userAddress: callerAddress, recipientAddress: targetRecipient }
                })
                : undefined
        } as any;
    }
}
export const defaultElisRouter = new ElisRouter();
