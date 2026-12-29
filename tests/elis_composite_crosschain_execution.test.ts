import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Interface } from 'ethers';
import { defaultMultiProviderRpcManager } from '../packages/chains/src';
import { ExecutionCoordinator, CrossChainTracker, ExecutionStateMachine, ActiveCrossChainOrder, ExecutionPlanBuilder, ExecutionPlanValidator, extractActualSourceSwapOutput, sealPlan, SolanaExecutionAdapter, CompositeSettlementMonitoringEngine, computeCanonicalIntentId, CrossChainStatusReconciler, CrossChainRecoveryEngine, InMemoryCrossChainStateRepository } from '../packages/execution/src';
import { CrossChainAggregator, defaultAcrossProvider, defaultDeBridgeProvider, validateCrossChainQuoteExecutability } from '../packages/routing/src';
import { defaultTokenService, DEFAULT_TOKENS } from '../packages/tokens/src';
import { ConfigurationError, SignerRequiredError, SourceSwapUnavailableError, SourceSwapFailedError, BridgeFailedError, DestinationExecutionFailedError, AmountMismatchError, TokenMismatchError, ChainMismatchError, StatusConflictError, CompositePlanValidationError, ACROSS_SPOKE_POOLS, DEBRIDGE_DLN_SOURCE } from '../packages/contracts/src';
import { CrossChainQuote, ExecutionPlan, SwapRoute, DEXQuote } from '../packages/types/src';
const USER_ADDR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const ROUTER_ADDR = '0xE592427A0AEce92De3Edee1F18E0157C05861564';
const ERC20_INTERFACE = new Interface([
    'event Transfer(address indexed from, address indexed to, uint256 value)'
]);
const MOCK_FEE_DATA = {
    maxFeePerGas: 30000000000n,
    maxPriorityFeePerGas: 1500000000n,
    gasPrice: 30000000000n
};
function resetCompositeTestRpcHealth() {
    for (const chain of ['ethereum', 'polygon', 'arbitrum']) {
        for (const ep of defaultMultiProviderRpcManager.getEndpoints(chain)) {
            defaultMultiProviderRpcManager.updateEndpointStatus(ep.id, 'HEALTHY');
        }
    }
}
beforeEach(() => {
    resetCompositeTestRpcHealth();
});
afterEach(() => {
    resetCompositeTestRpcHealth();
});
test('Test 1: Valid Source DEX -> Bridge Plan correctly structures DAG steps', async () => {
    const daiEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'DAI') || {
        address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
        chainId: 'ethereum',
        name: 'Dai Stablecoin',
        symbol: 'DAI',
        decimals: 18
    };
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const sourceDexQuote: DEXQuote = {
        provider: 'UNISWAP_V3',
        providerName: 'Uniswap V3',
        chainId: 1,
        tokenIn: daiEth as any,
        tokenOut: usdcEth,
        amountIn: 1000000000000000000000n,
        amountOut: 999500000n,
        minimumAmountOut: 994502500n,
        feeAmount: 500000n,
        feeTierBps: 5,
        priceImpactPercent: 0.01,
        gasEstimate: 120000n,
        gasCostUSD: 2.5,
        executionTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        approvalTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        calldata: '0x04e45aaf000000000000000000000000',
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000
    };
    const underlyingBridgeQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '999500000',
        destinationAmountRaw: '999000000',
        minDestinationAmountRaw: '994005000',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-eth-arb',
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const compositeQuote: CrossChainQuote = {
        ...underlyingBridgeQuote,
        sourceToken: daiEth as any,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000000000000000',
        destinationAmountRaw: '999000000',
        minDestinationAmountRaw: '994005000',
        sourceDexQuote,
        underlyingBridgeQuote,
        sourceConnectorToken: usdcEth,
        compositeExecutionMode: 'SEPARATE_DESTINATION_TX',
        isExecutable: true
    };
    const route: SwapRoute = {
        id: 'route-composite-test',
        routeType: 'CROSS_CHAIN',
        hops: [],
        gasCostUSD: 7.5,
        estimatedGasUnits: 250000n,
        crossChainQuote: compositeQuote,
        isExecutable: true
    };
    const plan = ExecutionPlanBuilder.buildPlan({
        route,
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: daiEth as any,
            tokenOut: usdcArb,
            amountInRaw: '1000000000000000000000',
            slippageTolerancePercent: 0.5,
            userWalletAddress: USER_ADDR
        }
    });
    assert.equal(plan.isExecutable, true);
    assert.equal(plan.routeType, 'CROSS_CHAIN_COMPOSITE');
    assert.equal(plan.compositeExecutionMode, 'SEPARATE_DESTINATION_TX');
    const stepTypes = plan.steps.map((s) => s.type);
    assert.ok(stepTypes.includes('VALIDATION'));
    assert.ok(stepTypes.includes('APPROVAL'));
    assert.ok(stepTypes.includes('SOURCE_SWAP'));
    assert.ok(stepTypes.includes('BRIDGE_QUOTE_REFRESH'));
    assert.ok(stepTypes.includes('BRIDGE_DEPOSIT'));
    assert.ok(stepTypes.includes('BRIDGE_RELAY_WAIT'));
    assert.ok(stepTypes.includes('DESTINATION_VERIFY'));
    assert.ok(stepTypes.includes('SETTLEMENT_COMPLETE'));
    const topo = ExecutionPlanValidator.getTopologicalOrder(plan);
    const srcSwapIdx = topo.findIndex((s) => s.type === 'SOURCE_SWAP');
    const refreshIdx = topo.findIndex((s) => s.type === 'BRIDGE_QUOTE_REFRESH');
    const bridgeIdx = topo.findIndex((s) => s.type === 'BRIDGE_DEPOSIT');
    assert.ok(srcSwapIdx < refreshIdx, 'SOURCE_SWAP must precede BRIDGE_QUOTE_REFRESH');
    assert.ok(refreshIdx < bridgeIdx, 'BRIDGE_QUOTE_REFRESH must precede BRIDGE_DEPOSIT');
});
test('Test 2: Source DEX has quote but no calldata -> SOURCE_SWAP_UNAVAILABLE', async () => {
    const daiEth = {
        address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
        chainId: 'ethereum',
        name: 'Dai Stablecoin',
        symbol: 'DAI',
        decimals: 18
    };
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const unexecutableSourceQuote: DEXQuote = {
        provider: 'UNISWAP_V3',
        providerName: 'Uniswap V3',
        chainId: 1,
        tokenIn: daiEth as any,
        tokenOut: usdcEth,
        amountIn: 1000000000000000000000n,
        amountOut: 999500000n,
        minimumAmountOut: 994502500n,
        feeAmount: 500000n,
        feeTierBps: 5,
        priceImpactPercent: 0.01,
        gasEstimate: 120000n,
        gasCostUSD: 2.5,
        executionTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        approvalTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        calldata: undefined,
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000
    };
    const compositeQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: daiEth as any,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000000000000000',
        destinationAmountRaw: '999000000',
        minDestinationAmountRaw: '994005000',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-eth-arb',
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        sourceDexQuote: unexecutableSourceQuote,
        sourceConnectorToken: usdcEth,
        isExecutable: false,
        unexecutableReason: 'SOURCE_SWAP_UNAVAILABLE'
    };
    const plan = ExecutionPlanBuilder.buildPlan({
        route: {
            id: 'route-no-calldata',
            routeType: 'CROSS_CHAIN',
            hops: [],
            gasCostUSD: 7.5,
            estimatedGasUnits: 250000n,
            crossChainQuote: compositeQuote,
            isExecutable: false
        },
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: daiEth as any,
            tokenOut: usdcArb,
            amountInRaw: '1000000000000000000000',
            slippageTolerancePercent: 0.5,
            userWalletAddress: USER_ADDR
        }
    });
    assert.equal(plan.isExecutable, false);
    assert.equal(plan.unexecutableReason, 'SOURCE_SWAP_UNAVAILABLE');
    const coordinator = new ExecutionCoordinator();
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            quote: {
                requestId: 'req-1',
                request: {
                    sourceChainId: 'ethereum',
                    destinationChainId: 'arbitrum',
                    tokenIn: daiEth as any,
                    tokenOut: usdcArb,
                    amountInRaw: '1000000000000000000000',
                    slippageTolerancePercent: 0.5,
                    userWalletAddress: USER_ADDR
                },
                tradeType: 'EXACT_INPUT',
                routes: [],
                bestRoute: {
                    id: 'route-no-calldata',
                    routeType: 'CROSS_CHAIN',
                    hops: [],
                    gasCostUSD: 7.5,
                    estimatedGasUnits: 250000n,
                    crossChainQuote: compositeQuote,
                    isExecutable: false
                },
                amountInRaw: '1000000000000000000000',
                amountInFormatted: '1000',
                amountOutRaw: '999000000',
                amountOutFormatted: '999',
                minimumReceivedRaw: '994005000',
                minimumReceivedFormatted: '994',
                executionPrice: 0.999,
                priceImpact: { percentage: 0 },
                protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
                effectiveExecutionScore: 90,
                quoteTimestamp: Date.now(),
                expiresAt: Date.now() + 60000,
                deadline: Date.now() + 1200000,
                freshnessSeconds: 10,
                executionPlan: plan
            },
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any
        });
    }, (err: any) => {
        assert.ok(err instanceof SourceSwapUnavailableError || err.message.includes('SOURCE_SWAP_UNAVAILABLE'));
        return true;
    });
});
test('Test 3: Destination DEX has quote but no executable mechanism -> DESTINATION_EXECUTION_UNAVAILABLE', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const arbToken = {
        address: '0x912CE59144191C1204E64559FE8253a0e49E6548',
        chainId: 'arbitrum',
        name: 'Arbitrum',
        symbol: 'ARB',
        decimals: 18
    };
    const destDexQuote: DEXQuote = {
        provider: 'CAMELOT',
        providerName: 'Camelot DEX',
        chainId: 42161,
        tokenIn: usdcArb,
        tokenOut: arbToken as any,
        amountIn: 1000000000n,
        amountOut: 2000000000000000000000n,
        minimumAmountOut: 1990000000000000000000n,
        feeAmount: 3000000n,
        feeTierBps: 30,
        priceImpactPercent: 0.05,
        gasEstimate: 150000n,
        gasCostUSD: 0.2,
        executionTarget: '0xc873fEcbd354f5A56E00E710B90EF4201db2448d',
        approvalTarget: '0xc873fEcbd354f5A56E00E710B90EF4201db2448d',
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000
    };
    const compositeQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: arbToken as any,
        sourceAmountRaw: '1000000000',
        destinationAmountRaw: '2000000000000000000000',
        minDestinationAmountRaw: '1990000000000000000000',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-eth-arb-dest-swap',
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        destDexQuote,
        destConnectorToken: usdcArb,
        compositeExecutionMode: 'UNSUPPORTED',
        isExecutable: false,
        unexecutableReason: 'DESTINATION_EXECUTION_UNAVAILABLE'
    };
    const plan = ExecutionPlanBuilder.buildPlan({
        route: {
            id: 'route-dest-unavail',
            routeType: 'CROSS_CHAIN',
            hops: [],
            gasCostUSD: 5.2,
            estimatedGasUnits: 250000n,
            crossChainQuote: compositeQuote,
            isExecutable: false
        },
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: usdcEth,
            tokenOut: arbToken as any,
            amountInRaw: '1000000000',
            slippageTolerancePercent: 0.5,
            userWalletAddress: USER_ADDR
        }
    });
    assert.equal(plan.isExecutable, false);
    assert.equal(plan.unexecutableReason, 'DESTINATION_EXECUTION_UNAVAILABLE');
});
test('Test 4: Source swap succeeds but actual output differs from quote -> Bridge uses actual output', async () => {
    const coordinator = new ExecutionCoordinator();
    const daiEth = {
        address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
        chainId: 'ethereum',
        name: 'Dai Stablecoin',
        symbol: 'DAI',
        decimals: 18
    };
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const sourceDexQuote: DEXQuote = {
        provider: 'UNISWAP_V3',
        providerName: 'Uniswap V3',
        chainId: 1,
        tokenIn: daiEth as any,
        tokenOut: usdcEth,
        amountIn: 1000000000000000000000n,
        amountOut: 999500000n,
        minimumAmountOut: 990000000n,
        feeAmount: 500000n,
        feeTierBps: 5,
        priceImpactPercent: 0.01,
        gasEstimate: 120000n,
        gasCostUSD: 2.5,
        executionTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        approvalTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        calldata: '0xswapcalldata123',
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000
    };
    const underlyingBridgeQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '999500000',
        destinationAmountRaw: '999000000',
        minDestinationAmountRaw: '994005000',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-eth-arb',
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const compositeQuote: CrossChainQuote = {
        ...underlyingBridgeQuote,
        sourceToken: daiEth as any,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000000000000000',
        destinationAmountRaw: '999000000',
        minDestinationAmountRaw: '994005000',
        sourceDexQuote,
        underlyingBridgeQuote,
        sourceConnectorToken: usdcEth,
        compositeExecutionMode: 'SEPARATE_DESTINATION_TX',
        isExecutable: true
    };
    const dispatchedTxs: any[] = [];
    const mockSigner = {
        getAddress: async () => USER_ADDR,
        estimateGas: async () => 150000n,
        sendTransaction: async (tx: any) => {
            dispatchedTxs.push(tx);
            return {
                hash: `0xtx_${dispatchedTxs.length}`,
                wait: async () => ({ status: 1, blockNumber: 100 })
            };
        },
        provider: {
            call: async () => '0x00000000000000000000000000000000000000000000003635c9adc5dea00000',
            getTransactionReceipt: async () => ({ status: 1, blockNumber: 100 }),
            getFeeData: async () => MOCK_FEE_DATA
        }
    };
    const actualAmountOut = 995000000n;
    const quoteResponse: any = {
        requestId: 'req-act-prop',
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: daiEth as any,
            tokenOut: usdcArb,
            amountInRaw: '1000000000000000000000',
            userWalletAddress: USER_ADDR
        },
        tradeType: 'EXACT_INPUT',
        routes: [],
        bestRoute: {
            id: 'route-prop-test',
            routeType: 'CROSS_CHAIN',
            hops: [],
            gasCostUSD: 7.5,
            crossChainQuote: compositeQuote,
            isExecutable: true
        },
        amountInRaw: '1000000000000000000000',
        amountInFormatted: '1000',
        amountOutRaw: '999000000',
        amountOutFormatted: '999',
        minimumReceivedRaw: '994005000',
        minimumReceivedFormatted: '994',
        executionPrice: 0.999,
        priceImpact: { percentage: 0 },
        protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        effectiveExecutionScore: 90,
        quoteTimestamp: Date.now(),
        expiresAt: Date.now() + 60000,
        deadline: Date.now() + 1200000,
        freshnessSeconds: 10,
        crossChainQuote: compositeQuote
    };
    const receipt = await coordinator.executeTrade({
        quote: quoteResponse,
        userAddress: USER_ADDR,
        signer: mockSigner as any,
        skipDestinationWait: true,
        actualAmounts: {
            sourceSwapActualOut: actualAmountOut
        },
        maxGasCeiling: 1000000n
    });
    assert.equal(receipt.status, 'BRIDGE_IN_FLIGHT');
    assert.equal(dispatchedTxs.length >= 2, true, 'Must execute source swap and bridge deposit');
});
test('Test 5: Bridge deposit fails -> Destination wait/swap must NOT execute', async () => {
    const coordinator = new ExecutionCoordinator();
    const daiEth = {
        address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
        chainId: 'ethereum',
        name: 'Dai Stablecoin',
        symbol: 'DAI',
        decimals: 18
    };
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const sourceDexQuote: DEXQuote = {
        provider: 'UNISWAP_V3',
        providerName: 'Uniswap V3',
        chainId: 1,
        tokenIn: daiEth as any,
        tokenOut: usdcEth,
        amountIn: 1000000000000000000000n,
        amountOut: 999500000n,
        minimumAmountOut: 990000000n,
        feeAmount: 500000n,
        feeTierBps: 5,
        priceImpactPercent: 0.01,
        gasEstimate: 120000n,
        gasCostUSD: 2.5,
        executionTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        approvalTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        calldata: '0xswapcalldata123',
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000
    };
    const underlyingBridgeQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '999500000',
        destinationAmountRaw: '999000000',
        minDestinationAmountRaw: '994005000',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-eth-arb',
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const compositeQuote: CrossChainQuote = {
        ...underlyingBridgeQuote,
        sourceToken: daiEth as any,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000000000000000',
        destinationAmountRaw: '999000000',
        minDestinationAmountRaw: '994005000',
        sourceDexQuote,
        underlyingBridgeQuote,
        sourceConnectorToken: usdcEth,
        compositeExecutionMode: 'SEPARATE_DESTINATION_TX',
        isExecutable: true
    };
    let txCount = 0;
    const swapOutLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 999500000n]);
    const swapHash = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    let userUsdcBalance = 0n;
    const mockSigner = {
        getAddress: async () => USER_ADDR,
        estimateGas: async () => 150000n,
        sendTransaction: async () => {
            txCount++;
            if (txCount === 1) {
                userUsdcBalance = 999500000n;
                return {
                    hash: swapHash,
                    wait: async () => ({
                        status: 1,
                        blockNumber: 100,
                        transactionHash: swapHash,
                        logs: [{
                            address: usdcEth.address,
                            topics: swapOutLog.topics,
                            data: swapOutLog.data
                        }]
                    })
                };
            }
            return {
                hash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                wait: async () => ({
                    status: 0,
                    blockNumber: 101,
                    transactionHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                    logs: []
                })
            };
        },
        provider: {
            call: async (tx: any) => {
                if (typeof tx?.data === 'string' &&
                    tx.data.startsWith('0x70a08231') &&
                    tx?.to?.toLowerCase() === usdcEth.address.toLowerCase()) {
                    return '0x' + userUsdcBalance.toString(16).padStart(64, '0');
                }
                return '0x00000000000000000000000000000000000000000000003635c9adc5dea00000';
            },
            getTransactionReceipt: async () => ({ status: 1, blockNumber: 100 }),
            getFeeData: async () => MOCK_FEE_DATA
        }
    };
    const quoteResponse: any = {
        requestId: 'req-bridge-fail',
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: daiEth as any,
            tokenOut: usdcArb,
            amountInRaw: '1000000000000000000000',
            userWalletAddress: USER_ADDR
        },
        tradeType: 'EXACT_INPUT',
        routes: [],
        bestRoute: {
            id: 'route-prop-test',
            routeType: 'CROSS_CHAIN',
            hops: [],
            gasCostUSD: 7.5,
            crossChainQuote: compositeQuote,
            isExecutable: true
        },
        amountInRaw: '1000000000000000000000',
        amountInFormatted: '1000',
        amountOutRaw: '999000000',
        amountOutFormatted: '999',
        minimumReceivedRaw: '994005000',
        minimumReceivedFormatted: '994',
        executionPrice: 0.999,
        priceImpact: { percentage: 0 },
        protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        effectiveExecutionScore: 90,
        quoteTimestamp: Date.now(),
        expiresAt: Date.now() + 60000,
        deadline: Date.now() + 1200000,
        freshnessSeconds: 10,
        crossChainQuote: compositeQuote
    };
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            quote: quoteResponse,
            userAddress: USER_ADDR,
            signer: mockSigner as any,
            maxGasCeiling: 1000000n
        });
    }, (err: any) => {
        assert.ok(err instanceof BridgeFailedError || err.message.includes('reverted'));
        return true;
    });
});
test('Test 6: Bridge succeeds but destination DEX swap fails -> Final state is DESTINATION_EXECUTION_FAILED', async () => {
    const coordinator = new ExecutionCoordinator();
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const arbToken = {
        address: '0x912CE59144191C1204E64559FE8253a0e49E6548',
        chainId: 'arbitrum',
        name: 'Arbitrum',
        symbol: 'ARB',
        decimals: 18
    };
    const destDexQuote: DEXQuote = {
        provider: 'CAMELOT',
        providerName: 'Camelot DEX',
        chainId: 42161,
        tokenIn: usdcArb,
        tokenOut: arbToken as any,
        amountIn: 1000000000n,
        amountOut: 2000000000000000000000n,
        minimumAmountOut: 1990000000000000000000n,
        feeAmount: 3000000n,
        feeTierBps: 30,
        priceImpactPercent: 0.05,
        gasEstimate: 150000n,
        gasCostUSD: 0.2,
        executionTarget: '0xc873fEcbd354f5A56E00E710B90EF4201db2448d',
        approvalTarget: '0xc873fEcbd354f5A56E00E710B90EF4201db2448d',
        calldata: '0xdestswapcalldata',
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000
    };
    const compositeQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: arbToken as any,
        sourceAmountRaw: '1000000000',
        destinationAmountRaw: '2000000000000000000000',
        minDestinationAmountRaw: '1990000000000000000000',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-eth-arb-dest',
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        destDexQuote,
        destConnectorToken: usdcArb,
        compositeExecutionMode: 'SEPARATE_DESTINATION_TX',
        isExecutable: true
    };
    const plan = ExecutionPlanBuilder.buildPlan({
        route: {
            id: 'route-dest-fail',
            routeType: 'CROSS_CHAIN',
            hops: [],
            gasCostUSD: 5.2,
            estimatedGasUnits: 250000n,
            crossChainQuote: compositeQuote,
            isExecutable: true
        },
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: usdcEth,
            tokenOut: arbToken as any,
            amountInRaw: '1000000000',
            slippageTolerancePercent: 0.5,
            userWalletAddress: USER_ADDR
        }
    });
    const quoteResponse: any = {
        requestId: 'req-dest-fail',
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: usdcEth,
            tokenOut: arbToken as any,
            amountInRaw: '1000000000',
            userWalletAddress: USER_ADDR
        },
        tradeType: 'EXACT_INPUT',
        routes: [],
        bestRoute: {
            id: 'route-dest-fail',
            routeType: 'CROSS_CHAIN',
            hops: [],
            gasCostUSD: 5.2,
            crossChainQuote: compositeQuote,
            isExecutable: true
        },
        amountInRaw: '1000000000',
        amountInFormatted: '1000',
        amountOutRaw: '2000000000000000000000',
        amountOutFormatted: '2000',
        minimumReceivedRaw: '1990000000000000000000',
        minimumReceivedFormatted: '1990',
        executionPrice: 2.0,
        priceImpact: { percentage: 0 },
        protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        effectiveExecutionScore: 90,
        quoteTimestamp: Date.now(),
        expiresAt: Date.now() + 60000,
        deadline: Date.now() + 1200000,
        freshnessSeconds: 10,
        crossChainQuote: compositeQuote,
        executionPlan: { ...plan, isExecutable: true, compositeExecutionMode: 'SEPARATE_DESTINATION_TX' }
    };
    const mockSourceSigner = {
        getAddress: async () => USER_ADDR,
        estimateGas: async () => 150000n,
        sendTransaction: async () => ({
            hash: '0xsource_bridge_ok',
            wait: async () => ({ status: 1, blockNumber: 100 })
        }),
        provider: {
            call: async () => '0x000000000000000000000000000000000000000000000000000000003b9aca00',
            getTransactionReceipt: async () => ({ status: 1, blockNumber: 100 }),
            getFeeData: async () => MOCK_FEE_DATA
        }
    };
    const mockDestSigner = {
        getAddress: async () => USER_ADDR,
        estimateGas: async () => 150000n,
        sendTransaction: async () => ({
            hash: '0xdest_swap_tx_reverted',
            wait: async () => ({ status: 0, blockNumber: 200 })
        }),
        provider: {
            call: async () => '0x000000000000000000000000000000000000000000000000000000003b9aca00',
            getFeeData: async () => ({ maxFeePerGas: 1000000000n, maxPriorityFeePerGas: 100000000n, gasPrice: 1000000000n })
        }
    };
    const customTracker = new CrossChainTracker();
    customTracker.trackUntilSettled = async () => ({
        isSuccess: true,
        destinationTxHash: '0xbridge_relay_dest_tx',
        state: 'DESTINATION_FILLED'
    });
    (coordinator as any).tracker = customTracker;
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            quote: quoteResponse,
            userAddress: USER_ADDR,
            signer: mockSourceSigner as any,
            destSigner: mockDestSigner as any,
            maxGasCeiling: 1000000n
        });
    }, (err: any) => {
        assert.ok(err instanceof DestinationExecutionFailedError ||
            err.message.includes('DESTINATION_EXECUTION_FAILED') ||
            err.message.includes('reverted on-chain'));
        return true;
    });
});
test('Test 7: Destination transaction succeeds but expected output is not received -> DESTINATION_VERIFICATION_FAILED', async () => {
    const tracker = new CrossChainTracker();
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const quote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000',
        destinationAmountRaw: '999500000',
        minDestinationAmountRaw: '994502500',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-dest-verify-fail',
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const activeOrder: ActiveCrossChainOrder = {
        orderId: 'order-verify-fail-test',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceTxHash: '0xsource123',
        provider: 'ACROSS',
        recipient: USER_ADDR,
        quote,
        status: 'FULFILLING',
        createdAt: Date.now(),
        lastUpdated: Date.now()
    };
    (tracker as any).aggregator = {
        getProvider: () => ({
            getStatus: async () => ({
                state: 'DESTINATION_FILLED',
                sourceTxHash: '0xsource123',
                destinationTxHash: '0xdest456',
                isComplete: true,
                isFailed: false,
                timestamp: Date.now()
            })
        })
    };
    tracker.verifyDestinationSettlement = async () => ({
        isVerified: false,
        reason: 'Token balance delta was 0 on destination chain'
    });
    const res = await tracker.trackUntilSettled({
        order: activeOrder,
        stateMachine: new ExecutionStateMachine(),
        pollIntervalMs: 10,
        maxPollDurationMs: 500
    });
    assert.equal(res.isSuccess, false);
    assert.equal(res.error?.includes('balance delta'), true);
});
test('Test 8: Tracking temporarily fails -> Do not duplicate bridge transaction', async () => {
    const tracker = new CrossChainTracker();
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const quote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000',
        destinationAmountRaw: '999500000',
        minDestinationAmountRaw: '994502500',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-dest-verify-fail',
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const activeOrder: ActiveCrossChainOrder = {
        orderId: 'order-tracking-fail-test',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceTxHash: '0xsource123_unique',
        provider: 'ACROSS',
        recipient: USER_ADDR,
        quote,
        status: 'FULFILLING',
        createdAt: Date.now(),
        lastUpdated: Date.now()
    };
    (tracker as any).aggregator = {
        getProvider: () => ({
            getStatus: async () => ({
                state: 'TRACKING_UNAVAILABLE',
                sourceTxHash: '0xsource123_unique',
                isComplete: false,
                isFailed: false,
                errorMessage: 'API timeout',
                timestamp: Date.now()
            })
        })
    };
    const res = await tracker.trackUntilSettled({
        order: activeOrder,
        stateMachine: new ExecutionStateMachine(),
        pollIntervalMs: 10,
        maxPollDurationMs: 50
    });
    assert.equal(res.isTimeout, true);
    assert.equal(activeOrder.sourceTxHash, '0xsource123_unique');
});
test('Test 9: Browser/backend restart recovery with deterministic order identifiers', () => {
    const tracker = new CrossChainTracker();
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const activeOrder: ActiveCrossChainOrder = {
        orderId: 'order-persisted-123',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceTxHash: '0xpersisted_tx_hash',
        provider: 'ACROSS',
        recipient: USER_ADDR,
        quote: {
            provider: 'ACROSS',
            providerName: 'Across Protocol V3',
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            sourceToken: usdcEth,
            destinationToken: usdcArb,
            sourceAmountRaw: '1000000000',
            destinationAmountRaw: '999500000',
            minDestinationAmountRaw: '994502500',
            bridgeFeeUSD: 0.5,
            relayerFee: '0.05%',
            gasEstimateUSD: 5,
            recipient: USER_ADDR,
            expiration: Date.now() + 300000,
            routeIdentifier: 'across-persisted-order',
            executionTarget: ACROSS_SPOKE_POOLS[1],
            calldata: '0x1234',
            value: '0',
            approvalTarget: ACROSS_SPOKE_POOLS[1],
            quoteTimestamp: Date.now(),
            estimatedTransferTimeSec: 30,
            securityRating: 'A+',
            isExecutable: true
        },
        status: 'FULFILLING',
        createdAt: Date.now(),
        lastUpdated: Date.now()
    };
    tracker.registerOrder(activeOrder);
    const retrieved = tracker.getActiveOrder('order-persisted-123');
    assert.ok(retrieved);
    assert.equal(retrieved?.sourceTxHash, '0xpersisted_tx_hash');
    assert.equal(retrieved?.status, 'FULFILLING');
});
test('Test 10: Invalid source/destination chain mismatch rejects execution', () => {
    assert.throws(() => {
        ExecutionPlanBuilder.buildPlan({
            route: {
                id: 'route-invalid-chain',
                routeType: 'DIRECT',
                hops: [],
                gasCostUSD: 1,
                estimatedGasUnits: 150000n
            },
            request: {
                sourceChainId: 'unsupported_chain_xyz',
                destinationChainId: 'arbitrum',
                tokenIn: DEFAULT_TOKENS[0],
                tokenOut: DEFAULT_TOKENS[1],
                amountInRaw: '1000000000000000000',
                slippageTolerancePercent: 0.5
            }
        });
    }, /Invalid or unrecognized token address|Invalid EVM address format|Unsupported token chain/);
});
test('Test 11: Source and destination token decimals differ -> Amounts remain numerically correct', () => {
    const daiEth = {
        address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
        chainId: 'ethereum',
        name: 'Dai Stablecoin',
        symbol: 'DAI',
        decimals: 18
    };
    const usdcArb = {
        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        chainId: 'arbitrum',
        name: 'USD Coin',
        symbol: 'USDC',
        decimals: 6
    };
    const route: SwapRoute = {
        id: 'route-decimals-test',
        routeType: 'CROSS_CHAIN',
        hops: [],
        gasCostUSD: 5,
        estimatedGasUnits: 250000n,
        crossChainQuote: {
            provider: 'ACROSS',
            providerName: 'Across Protocol V3',
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            sourceToken: daiEth as any,
            destinationToken: usdcArb as any,
            sourceAmountRaw: '1000000000000000000000',
            destinationAmountRaw: '999500000',
            minDestinationAmountRaw: '994502500',
            bridgeFeeUSD: 0.5,
            relayerFee: '0.05%',
            gasEstimateUSD: 5,
            recipient: USER_ADDR,
            expiration: Date.now() + 300000,
            routeIdentifier: 'across-decimals',
            executionTarget: ACROSS_SPOKE_POOLS[1],
            calldata: '0x1234',
            value: '0',
            approvalTarget: ACROSS_SPOKE_POOLS[1],
            quoteTimestamp: Date.now(),
            estimatedTransferTimeSec: 30,
            securityRating: 'A+',
            isExecutable: true
        },
        isExecutable: true
    };
    const plan = ExecutionPlanBuilder.buildPlan({
        route,
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: daiEth as any,
            tokenOut: usdcArb as any,
            amountInRaw: '1000000000000000000000',
            slippageTolerancePercent: 0.5,
            userWalletAddress: USER_ADDR
        }
    });
    assert.equal(plan.expectedAmountInRaw, '1000000000000000000000');
    assert.equal(plan.expectedAmountOutRaw, '999500000');
    assert.equal(plan.minimumAmountOutRaw, '994502500');
});
test('Test 12: Slippage bounds exceeded -> Execution halts safely before bridge', async () => {
    defaultMultiProviderRpcManager.resetAll();
    const coordinator = new ExecutionCoordinator();
    const daiEth = {
        address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
        chainId: 'ethereum',
        name: 'Dai Stablecoin',
        symbol: 'DAI',
        decimals: 18
    };
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const sourceDexQuote: DEXQuote = {
        provider: 'UNISWAP_V3',
        providerName: 'Uniswap V3',
        chainId: 1,
        tokenIn: daiEth as any,
        tokenOut: usdcEth,
        amountIn: 1000000000000000000000n,
        amountOut: 999500000n,
        minimumAmountOut: 990000000n,
        feeAmount: 500000n,
        feeTierBps: 5,
        priceImpactPercent: 0.01,
        gasEstimate: 120000n,
        gasCostUSD: 2.5,
        executionTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        approvalTarget: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
        calldata: '0xswapcalldata123',
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000
    };
    const compositeQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: daiEth as any,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000000000000000',
        destinationAmountRaw: '999000000',
        minDestinationAmountRaw: '994005000',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-eth-arb',
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        sourceDexQuote,
        sourceConnectorToken: usdcEth,
        compositeExecutionMode: 'SEPARATE_DESTINATION_TX',
        isExecutable: true
    };
    const mockSigner = {
        getAddress: async () => USER_ADDR,
        estimateGas: async () => 150000n,
        sendTransaction: async () => ({
            hash: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
            wait: async () => ({ status: 1, blockNumber: 100 })
        }),
        provider: {
            call: async () => '0x00000000000000000000000000000000000000000000003635c9adc5dea00000',
            getTransactionReceipt: async () => ({ status: 1, blockNumber: 100 }),
            getBalance: async () => 10000000000000000000n,
            getFeeData: async () => MOCK_FEE_DATA
        }
    };
    const quoteResponse: any = {
        requestId: 'req-slippage-fail',
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            tokenIn: daiEth as any,
            tokenOut: usdcArb,
            amountInRaw: '1000000000000000000000',
            userWalletAddress: USER_ADDR
        },
        tradeType: 'EXACT_INPUT',
        routes: [],
        bestRoute: {
            id: 'route-slippage-test',
            routeType: 'CROSS_CHAIN',
            hops: [],
            gasCostUSD: 7.5,
            crossChainQuote: compositeQuote,
            isExecutable: true
        },
        amountInRaw: '1000000000000000000000',
        amountInFormatted: '1000',
        amountOutRaw: '999000000',
        amountOutFormatted: '999',
        minimumReceivedRaw: '994005000',
        minimumReceivedFormatted: '994',
        executionPrice: 0.999,
        priceImpact: { percentage: 0 },
        protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        effectiveExecutionScore: 90,
        quoteTimestamp: Date.now(),
        expiresAt: Date.now() + 60000,
        deadline: Date.now() + 1200000,
        freshnessSeconds: 10,
        crossChainQuote: compositeQuote
    };
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            quote: quoteResponse,
            userAddress: USER_ADDR,
            signer: mockSigner as any,
            actualAmounts: {
                sourceSwapActualOut: 950000000n
            },
            maxGasCeiling: 1000000n
        });
    }, (err: any) => {
        assert.ok(err instanceof SourceSwapFailedError || err instanceof AmountMismatchError || err.message.includes('minimum acceptable amount'));
        return true;
    });
});
test('Test 13: Source swap output extraction from single Transfer event log', () => {
    const usdcEth = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const transferLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 995500000n]);
    const receipt = {
        status: 1,
        logs: [
            {
                address: usdcEth,
                topics: transferLog.topics,
                data: transferLog.data
            }
        ]
    };
    const result = extractActualSourceSwapOutput({
        receipt,
        expectedTokenOutAddress: usdcEth,
        recipientAddress: USER_ADDR,
        minimumAmountOutRaw: '990000000',
        sourceChainId: 'ethereum'
    });
    assert.equal(result.actualAmountRaw, '995500000');
    assert.equal(result.actualAmountBig, 995500000n);
    assert.equal(result.verified, true);
    assert.equal(result.extractionMethod, 'RECEIPT_LOGS');
});
test('Test 14: Source swap output extraction isolates final transfer from multiple internal pool hops', () => {
    const usdcEth = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const intermediatePool = '0x1111111111111111111111111111111111111111';
    const hop1Log = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [USER_ADDR, intermediatePool, 1000000000000000000000n]);
    const feeLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [intermediatePool, '0x2222222222222222222222222222222222222222', 500000n]);
    const finalHopLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [intermediatePool, USER_ADDR, 994500000n]);
    const receipt = {
        status: 1,
        logs: [
            { address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', topics: hop1Log.topics, data: hop1Log.data },
            { address: usdcEth, topics: feeLog.topics, data: feeLog.data },
            { address: usdcEth, topics: finalHopLog.topics, data: finalHopLog.data }
        ]
    };
    const result = extractActualSourceSwapOutput({
        receipt,
        expectedTokenOutAddress: usdcEth,
        recipientAddress: USER_ADDR,
        minimumAmountOutRaw: '990000000',
        sourceChainId: 'ethereum'
    });
    assert.equal(result.actualAmountRaw, '994500000');
    assert.equal(result.actualAmountBig, 994500000n);
    assert.equal(result.extractionMethod, 'RECEIPT_LOGS');
});
test('Test 15: Source swap output extraction fails closed on reverted receipt status', () => {
    const usdcEth = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const receipt = { status: 0, transactionHash: '0xreverted_tx' };
    assert.throws(() => {
        extractActualSourceSwapOutput({
            receipt,
            expectedTokenOutAddress: usdcEth,
            recipientAddress: USER_ADDR,
            minimumAmountOutRaw: '990000000',
            sourceChainId: 'ethereum'
        });
    }, (err: any) => {
        assert.ok(err instanceof SourceSwapFailedError);
        return true;
    });
});
test('Test 16: Source swap output extraction fails closed when matching log is missing', () => {
    const usdcEth = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const receipt = { status: 1, logs: [] };
    assert.throws(() => {
        extractActualSourceSwapOutput({
            receipt,
            expectedTokenOutAddress: usdcEth,
            recipientAddress: USER_ADDR,
            minimumAmountOutRaw: '990000000',
            sourceChainId: 'ethereum'
        });
    }, (err: any) => {
        assert.ok(err instanceof SourceSwapFailedError);
        return true;
    });
});
test('Test 17: Transfer-Balance Cross-Check: passes when balance delta matches event output', () => {
    const usdcEth = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const transferLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 998000000n]);
    const receipt = {
        status: 1,
        logs: [
            { address: usdcEth, topics: transferLog.topics, data: transferLog.data }
        ]
    };
    const result = extractActualSourceSwapOutput({
        receipt,
        expectedTokenOutAddress: usdcEth,
        recipientAddress: USER_ADDR,
        minimumAmountOutRaw: '990000000',
        sourceChainId: 'ethereum',
        balanceBeforeRaw: 10000000n,
        balanceAfterRaw: 1008000000n
    });
    assert.equal(result.actualAmountRaw, '998000000');
    assert.equal(result.extractionMethod, 'COMBINED_RECONCILED');
    assert.equal(result.verified, true);
});
test('Test 18: Transfer-Balance Cross-Check: throws StatusConflictError on divergence', () => {
    const usdcEth = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const transferLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 998000000n]);
    const receipt = {
        status: 1,
        logs: [
            { address: usdcEth, topics: transferLog.topics, data: transferLog.data }
        ]
    };
    assert.throws(() => {
        extractActualSourceSwapOutput({
            receipt,
            expectedTokenOutAddress: usdcEth,
            recipientAddress: USER_ADDR,
            minimumAmountOutRaw: '990000000',
            sourceChainId: 'ethereum',
            balanceBeforeRaw: 10000000n,
            balanceAfterRaw: 980000000n
        });
    }, (err: any) => {
        assert.ok(err instanceof StatusConflictError);
        assert.equal(err.code, 'STATUS_CONFLICT');
        return true;
    });
});
test('Test 19: Source swap output extraction throws AmountMismatchError if output < minimum', () => {
    const usdcEth = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const transferLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 950000000n]);
    const receipt = {
        status: 1,
        logs: [
            { address: usdcEth, topics: transferLog.topics, data: transferLog.data }
        ]
    };
    assert.throws(() => {
        extractActualSourceSwapOutput({
            receipt,
            expectedTokenOutAddress: usdcEth,
            recipientAddress: USER_ADDR,
            minimumAmountOutRaw: '990000000',
            sourceChainId: 'ethereum'
        });
    }, (err: any) => {
        assert.ok(err instanceof AmountMismatchError);
        assert.equal(err.code, 'AMOUNT_MISMATCH');
        return true;
    });
});
test('Test 20: Dynamic Bridge Quote Refresh updates bridge deposit requiredAmountRaw', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcPol = defaultTokenService.getTokensForChain('polygon').find((t) => t.symbol === 'USDC')!;
    const coordinator = new ExecutionCoordinator();
    const mockPlan: any = {
        planId: 'plan-refresh-test-1',
        routeId: 'route-refresh-1',
        routeType: 'CROSS_CHAIN_COMPOSITE',
        sourceChainId: 'ethereum',
        destinationChainId: 'polygon',
        tokenIn: usdcEth,
        tokenOut: usdcPol,
        expectedAmountInRaw: '1000000000',
        expectedAmountOutRaw: '999000000',
        minimumAmountOutRaw: '994000000',
        isExecutable: true,
        steps: [
            {
                id: 'validation',
                type: 'VALIDATION',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                status: 'NOT_STARTED',
                dependencies: [],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'source-swap:uniswap',
                type: 'SOURCE_SWAP',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ROUTER_ADDR,
                calldata: '0x1111',
                outputTokenAddress: usdcEth.address,
                outputTokenSymbol: 'USDC',
                expectedAmountOutRaw: '1000000000',
                minimumAmountOutRaw: '990000000',
                status: 'NOT_STARTED',
                dependencies: ['validation'],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'bridge-quote-refresh:across',
                type: 'BRIDGE_QUOTE_REFRESH',
                chainId: 'ethereum',
                executionEnvironment: 'OFF_CHAIN',
                requiredTokenAddress: usdcEth.address,
                requiredTokenSymbol: 'USDC',
                requiredAmountRaw: '1000000000',
                status: 'NOT_STARTED',
                dependencies: ['source-swap:uniswap'],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'bridge:across',
                type: 'BRIDGE_DEPOSIT',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ACROSS_SPOKE_POOLS[1],
                calldata: '0x2222',
                requiredTokenAddress: usdcEth.address,
                requiredTokenSymbol: 'USDC',
                requiredAmountRaw: '1000000000',
                status: 'NOT_STARTED',
                dependencies: ['bridge-quote-refresh:across'],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'bridge-relay-wait:across',
                type: 'BRIDGE_RELAY_WAIT',
                chainId: 'polygon',
                executionEnvironment: 'OFF_CHAIN',
                status: 'NOT_STARTED',
                dependencies: ['bridge:across'],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'destination-verification:polygon',
                type: 'DESTINATION_VERIFY',
                chainId: 'polygon',
                executionEnvironment: 'EVM',
                status: 'NOT_STARTED',
                dependencies: ['bridge-relay-wait:across'],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'settlement',
                type: 'SETTLEMENT_COMPLETE',
                chainId: 'polygon',
                executionEnvironment: 'OFF_CHAIN',
                status: 'NOT_STARTED',
                dependencies: ['destination-verification:polygon'],
                retryPolicy: { maxRetries: 1 }
            }
        ]
    };
    const executedCalldatas: string[] = [];
    const mockSigner = {
        getAddress: async () => USER_ADDR,
        estimateGas: async () => 150000n,
        sendTransaction: async (tx: any) => {
            executedCalldatas.push(tx.data);
            return {
                hash: `0xtx_${executedCalldatas.length}`,
                wait: async () => ({ status: 1, blockNumber: 100 })
            };
        },
        provider: {
            call: async () => '0x000000000000000000000000000000000000000000000000000000003b9aca00',
            getTransactionReceipt: async () => ({ status: 1, blockNumber: 100 }),
            getFeeData: async () => MOCK_FEE_DATA
        }
    };
    const receipt = await coordinator.executeTrade({
        plan: mockPlan,
        userAddress: USER_ADDR,
        signer: mockSigner as any,
        skipDestinationWait: true,
        actualAmounts: {
            sourceSwapActualOut: 996000000n
        },
        maxGasCeiling: 1000000n
    });
    assert.equal(receipt.status, 'BRIDGE_IN_FLIGHT');
    const bridgeDepositStep = mockPlan.steps.find((s: any) => s.type === 'BRIDGE_DEPOSIT');
    assert.equal(bridgeDepositStep.requiredAmountRaw, '996000000');
});
test('Test 21: validateCrossChainQuoteExecutability rejects expired quotes', () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const expiredQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000',
        destinationAmountRaw: '999500000',
        minDestinationAmountRaw: '994502500',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now() - 600000,
        expiration: Date.now() - 1000,
        routeIdentifier: 'across-expired-test',
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const validation = validateCrossChainQuoteExecutability(expiredQuote);
    assert.equal(validation.isExecutable, false);
    assert.ok(validation.failedGates.includes('EXPIRATION_VALID'));
});
test('Test 22: Across Protocol Calldata verification: depositV3 target matches SpokePool', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const quote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000',
        destinationAmountRaw: '999500000',
        minDestinationAmountRaw: '994502500',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-spokepool-test',
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const exec = await defaultAcrossProvider.buildExecution(quote, USER_ADDR, USER_ADDR);
    assert.ok(exec);
    assert.equal(exec?.to.toLowerCase(), ACROSS_SPOKE_POOLS[1].toLowerCase());
    assert.ok(exec?.data.startsWith('0x'));
});
test('Test 23: deBridge DLN Calldata verification: createOrder target matches DLN Source', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const quote: CrossChainQuote = {
        provider: 'DEBRIDGE_DLN',
        providerName: 'deBridge DLN',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000',
        destinationAmountRaw: '999500000',
        minDestinationAmountRaw: '994502500',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        executionTarget: DEBRIDGE_DLN_SOURCE[1],
        calldata: '0x1234',
        value: '0',
        approvalTarget: DEBRIDGE_DLN_SOURCE[1],
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000,
        routeIdentifier: 'debridge-target-test',
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const exec = await defaultDeBridgeProvider.buildExecution(quote, USER_ADDR, USER_ADDR);
    assert.ok(exec);
    assert.equal(exec?.to.toLowerCase(), DEBRIDGE_DLN_SOURCE[1].toLowerCase());
});
test('Test 24: Bridge Target Validation: rejects invalid or zero execution target address', () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const invalidQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceToken: usdcEth,
        destinationToken: usdcArb,
        sourceAmountRaw: '1000000000',
        destinationAmountRaw: '999500000',
        minDestinationAmountRaw: '994502500',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 5,
        recipient: USER_ADDR,
        executionTarget: '0x0000000000000000000000000000000000000000',
        calldata: '0x1234',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-invalid-target',
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const validation = validateCrossChainQuoteExecutability(invalidQuote);
    assert.equal(validation.isExecutable, false);
    assert.ok(validation.failedGates.includes('EXECUTION_TARGET_VALID'));
});
test('Test 25: Composite DAG Token Continuity: throws TokenMismatchError on connector token divergence', () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const daiEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'DAI')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const brokenPlan: any = {
        planId: 'plan-token-mismatch',
        routeId: 'route-token-mismatch',
        routeType: 'CROSS_CHAIN_COMPOSITE',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        tokenIn: daiEth,
        tokenOut: usdcArb,
        expectedAmountInRaw: '1000000000000000000000',
        expectedAmountOutRaw: '999000000',
        minimumAmountOutRaw: '994000000',
        isExecutable: true,
        steps: [
            {
                id: 'source-swap',
                type: 'SOURCE_SWAP',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ROUTER_ADDR,
                calldata: '0x1111',
                outputTokenAddress: usdcEth.address,
                dependencies: [],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'bridge-deposit',
                type: 'BRIDGE_DEPOSIT',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ACROSS_SPOKE_POOLS[1],
                calldata: '0x2222',
                requiredTokenAddress: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
                dependencies: ['source-swap'],
                retryPolicy: { maxRetries: 1 }
            }
        ]
    };
    assert.throws(() => {
        ExecutionPlanValidator.validateCompositePlan(brokenPlan);
    }, (err: any) => {
        assert.ok(err instanceof TokenMismatchError);
        assert.equal(err.code, 'TOKEN_MISMATCH');
        return true;
    });
});
test('Test 26: Composite DAG Chain Continuity: throws ChainMismatchError on chain divergence', () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const daiEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'DAI')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const brokenPlan: any = {
        planId: 'plan-chain-mismatch',
        routeId: 'route-chain-mismatch',
        routeType: 'CROSS_CHAIN_COMPOSITE',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        tokenIn: daiEth,
        tokenOut: usdcArb,
        expectedAmountInRaw: '1000000000000000000000',
        expectedAmountOutRaw: '999000000',
        minimumAmountOutRaw: '994000000',
        isExecutable: true,
        steps: [
            {
                id: 'source-swap',
                type: 'SOURCE_SWAP',
                chainId: 'polygon',
                executionEnvironment: 'EVM',
                targetAddress: ROUTER_ADDR,
                calldata: '0x1111',
                outputTokenAddress: usdcEth.address,
                dependencies: [],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'bridge-deposit',
                type: 'BRIDGE_DEPOSIT',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ACROSS_SPOKE_POOLS[1],
                calldata: '0x2222',
                requiredTokenAddress: usdcEth.address,
                dependencies: ['source-swap'],
                retryPolicy: { maxRetries: 1 }
            }
        ]
    };
    assert.throws(() => {
        ExecutionPlanValidator.validateCompositePlan(brokenPlan);
    }, (err: any) => {
        assert.ok(err instanceof ChainMismatchError);
        assert.equal(err.code, 'CHAIN_MISMATCH');
        return true;
    });
});
test('Test 27: Composite DAG Slippage Isolation: throws CompositePlanValidationError if minOut > expectedOut', () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const daiEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'DAI')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const brokenPlan: any = {
        planId: 'plan-slippage-invalid',
        routeId: 'route-slippage-invalid',
        routeType: 'CROSS_CHAIN_COMPOSITE',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        tokenIn: daiEth,
        tokenOut: usdcArb,
        expectedAmountInRaw: '1000000000000000000000',
        expectedAmountOutRaw: '999000000',
        minimumAmountOutRaw: '994000000',
        isExecutable: true,
        steps: [
            {
                id: 'source-swap',
                type: 'SOURCE_SWAP',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ROUTER_ADDR,
                calldata: '0x1111',
                outputTokenAddress: usdcEth.address,
                expectedAmountOutRaw: '999500000',
                minimumAmountOutRaw: '1050000000',
                dependencies: [],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'bridge-deposit',
                type: 'BRIDGE_DEPOSIT',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ACROSS_SPOKE_POOLS[1],
                calldata: '0x2222',
                requiredTokenAddress: usdcEth.address,
                requiredAmountRaw: '999500000',
                dependencies: ['source-swap'],
                retryPolicy: { maxRetries: 1 }
            }
        ]
    };
    assert.throws(() => {
        ExecutionPlanValidator.validateCompositePlan(brokenPlan);
    }, (err: any) => {
        assert.ok(err instanceof CompositePlanValidationError);
        return true;
    });
});
test('Test 28: Composite DAG Amount Continuity: throws AmountMismatchError on planning estimate discrepancy', () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const daiEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'DAI')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const brokenPlan: any = {
        planId: 'plan-amount-mismatch',
        routeId: 'route-amount-mismatch',
        routeType: 'CROSS_CHAIN_COMPOSITE',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        tokenIn: daiEth,
        tokenOut: usdcArb,
        expectedAmountInRaw: '1000000000000000000000',
        expectedAmountOutRaw: '999000000',
        minimumAmountOutRaw: '994000000',
        isExecutable: true,
        steps: [
            {
                id: 'source-swap',
                type: 'SOURCE_SWAP',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ROUTER_ADDR,
                calldata: '0x1111',
                outputTokenAddress: usdcEth.address,
                expectedAmountOutRaw: '999500000',
                minimumAmountOutRaw: '990000000',
                dependencies: [],
                retryPolicy: { maxRetries: 1 }
            },
            {
                id: 'bridge-deposit',
                type: 'BRIDGE_DEPOSIT',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ACROSS_SPOKE_POOLS[1],
                calldata: '0x2222',
                requiredTokenAddress: usdcEth.address,
                requiredAmountRaw: '800000000',
                dependencies: ['source-swap'],
                retryPolicy: { maxRetries: 1 }
            }
        ]
    };
    assert.throws(() => {
        ExecutionPlanValidator.validateCompositePlan(brokenPlan);
    }, (err: any) => {
        assert.ok(err instanceof AmountMismatchError);
        assert.equal(err.code, 'AMOUNT_MISMATCH');
        return true;
    });
});
test('Test 29: Complete End-to-End Composite execution (POL -> USDC on Polygon -> Bridge to Ethereum USDC)', async () => {
    defaultMultiProviderRpcManager.resetAll();
    const coordinator = new ExecutionCoordinator();
    const pol = defaultTokenService.getTokensForChain('polygon').find((t) => t.symbol === 'POL') || {
        address: '0x0000000000000000000000000000000000001010',
        chainId: 'polygon',
        name: 'Polygon Ecosystem Token',
        symbol: 'POL',
        decimals: 18
    };
    const usdcPol = defaultTokenService.getTokensForChain('polygon').find((t) => t.symbol === 'USDC')!;
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const transferLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 420000000n]);
    let txIndex = 0;
    let userPolygonUsdcBalance = 0n;
    const mockSigner = {
        getAddress: async () => USER_ADDR,
        estimateGas: async () => 180000n,
        sendTransaction: async () => {
            txIndex++;
            if (txIndex === 1) {
                userPolygonUsdcBalance = 420000000n;
                return {
                    hash: '0x1111111111111111111111111111111111111111111111111111111111111111',
                    wait: async () => ({
                        status: 1,
                        transactionHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
                        blockNumber: 50000000,
                        logs: [
                            {
                                address: usdcPol.address,
                                topics: transferLog.topics,
                                data: transferLog.data
                            }
                        ]
                    })
                };
            }
            return {
                hash: '0x2222222222222222222222222222222222222222222222222222222222222222',
                wait: async () => ({
                    status: 1,
                    transactionHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
                    blockNumber: 50000001,
                    logs: []
                })
            };
        },
        provider: {
            call: async (tx: any) => {
                if (typeof tx?.data === 'string' && tx.data.startsWith('0x70a08231')) {
                    return '0x' + userPolygonUsdcBalance.toString(16).padStart(64, '0');
                }
                return '0x000000000000000000000000000000000000000000000000000000001908b100';
            },
            getBalance: async () => 2000000000000000000000n,
            getTransactionReceipt: async () => ({ status: 1, blockNumber: 50000000 }),
            getFeeData: async () => ({ maxFeePerGas: 50000000000n, maxPriorityFeePerGas: 30000000000n, gasPrice: 50000000000n })
        }
    };
    const customTracker = new CrossChainTracker();
    customTracker.trackUntilSettled = async () => ({
        isSuccess: true,
        destinationTxHash: '0x3333333333333333333333333333333333333333333333333333333333333333',
        state: 'DESTINATION_FILLED'
    });
    customTracker.verifyDestinationSettlement = async () => ({
        isVerified: true,
        txConfirmed: true,
        actualDeliveredAmountRaw: '417000000'
    });
    (coordinator as any).tracker = customTracker;
    const sourceDexQuote: DEXQuote = {
        provider: 'QUICKSWAP',
        providerName: 'QuickSwap V3',
        chainId: 137,
        tokenIn: pol as any,
        tokenOut: usdcPol,
        amountIn: 1000000000000000000000n,
        amountOut: 420000000n,
        minimumAmountOut: 415000000n,
        feeAmount: 1000000n,
        feeTierBps: 30,
        priceImpactPercent: 0.02,
        gasEstimate: 160000n,
        gasCostUSD: 0.05,
        executionTarget: '0xf5b509bB0909a69B1c207E495f687a596C168E12',
        approvalTarget: '0xf5b509bB0909a69B1c207E495f687a596C168E12',
        calldata: '0xswapquickswap123',
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 300000
    };
    const underlyingBridgeQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'polygon',
        destinationChainId: 'ethereum',
        sourceToken: usdcPol,
        destinationToken: usdcEth,
        sourceAmountRaw: '420000000',
        destinationAmountRaw: '419500000',
        minDestinationAmountRaw: '415000000',
        bridgeFeeUSD: 0.5,
        relayerFee: '0.05%',
        gasEstimateUSD: 0.5,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-pol-eth',
        executionTarget: ACROSS_SPOKE_POOLS[137],
        calldata: '0xacrossdepositcalldata',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[137],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: true
    };
    const compositeQuote: CrossChainQuote = {
        ...underlyingBridgeQuote,
        sourceToken: pol as any,
        destinationToken: usdcEth,
        sourceAmountRaw: '1000000000000000000000',
        destinationAmountRaw: '419500000',
        minDestinationAmountRaw: '415000000',
        sourceDexQuote,
        underlyingBridgeQuote,
        sourceConnectorToken: usdcPol,
        compositeExecutionMode: 'SEPARATE_DESTINATION_TX',
        isExecutable: true
    };
    const quoteResponse: any = {
        requestId: 'req-e2e-pol-eth',
        request: {
            sourceChainId: 'polygon',
            destinationChainId: 'ethereum',
            tokenIn: pol as any,
            tokenOut: usdcEth,
            amountInRaw: '1000000000000000000000',
            userWalletAddress: USER_ADDR
        },
        tradeType: 'EXACT_INPUT',
        routes: [],
        bestRoute: {
            id: 'route-e2e-pol-eth',
            routeType: 'CROSS_CHAIN',
            hops: [],
            gasCostUSD: 0.55,
            crossChainQuote: compositeQuote,
            isExecutable: true
        },
        amountInRaw: '1000000000000000000000',
        amountInFormatted: '1000',
        amountOutRaw: '419500000',
        amountOutFormatted: '419.5',
        minimumReceivedRaw: '415000000',
        minimumReceivedFormatted: '415',
        executionPrice: 0.4195,
        priceImpact: { percentage: 0.02 },
        protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        effectiveExecutionScore: 95,
        quoteTimestamp: Date.now(),
        expiresAt: Date.now() + 60000,
        deadline: Date.now() + 1200000,
        freshnessSeconds: 10,
        crossChainQuote: compositeQuote
    };
    const receipt = await coordinator.executeTrade({
        quote: quoteResponse,
        userAddress: USER_ADDR,
        signer: mockSigner as any,
        maxGasCeiling: 1000000n
    });
    assert.equal(receipt.status, 'COMPLETED');
    assert.equal(receipt.bridgeDetails?.sourceTxHash, '0x2222222222222222222222222222222222222222222222222222222222222222');
    assert.equal(receipt.bridgeDetails?.destTxHash, '0x3333333333333333333333333333333333333333333333333333333333333333');
    assert.equal(receipt.bridgeDetails?.destinationVerified, true);
});
test('Test 30: Anti-Mock & Safety Audit: Zero live transactions, zero synthetic fallback quotes promoted to executable', () => {
    const aggregator = new CrossChainAggregator();
    const providers = aggregator.getProviders();
    assert.equal(providers.length >= 2, true);
    for (const provider of providers) {
        assert.ok(provider.id);
        assert.ok(provider.name);
    }
    const unverifiedQuote: CrossChainQuote = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'ethereum',
        destinationChainId: 'polygon',
        sourceToken: DEFAULT_TOKENS[0],
        destinationToken: DEFAULT_TOKENS[1],
        sourceAmountRaw: '1000000',
        destinationAmountRaw: '990000',
        minDestinationAmountRaw: '980000',
        bridgeFeeUSD: 1,
        relayerFee: '0.1%',
        gasEstimateUSD: 2,
        recipient: USER_ADDR,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-unverified-test',
        executionTarget: ACROSS_SPOKE_POOLS[1],
        calldata: '0x',
        value: '0',
        approvalTarget: ACROSS_SPOKE_POOLS[1],
        quoteTimestamp: Date.now(),
        estimatedTransferTimeSec: 30,
        securityRating: 'A+',
        isExecutable: false,
        unexecutableReason: 'PROVIDER_UNAVAILABLE: Test mock unavailable'
    };
    const validation = validateCrossChainQuoteExecutability(unverifiedQuote);
    assert.equal(validation.isExecutable, false);
    assert.equal(validation.unexecutableReason, 'PROVIDER_UNAVAILABLE: Test mock unavailable');
});

let coordZeroFabSeq = 0;

function buildCoordinatorCompositePlan(overrides?: { expectedOut?: string; minOut?: string }): ExecutionPlan {
    const daiEth = {
        address: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
        chainId: 'ethereum',
        name: 'Dai Stablecoin',
        symbol: 'DAI',
        decimals: 18
    };
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const expectedOut = overrides?.expectedOut || '999500000';
    const minOut = overrides?.minOut || '990000000';
    coordZeroFabSeq++;
    const plan: ExecutionPlan = {
        planId: `plan-coord-zf-${Date.now()}-${coordZeroFabSeq}`,
        routeId: 'route-coord-zero-fabrication',
        routeType: 'CROSS_CHAIN_COMPOSITE',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        tokenIn: daiEth as any,
        tokenOut: usdcArb,
        expectedAmountInRaw: '1000000000000000000000',
        expectedAmountOutRaw: '998000000',
        minimumAmountOutRaw: '988000000',
        isExecutable: true,
        currentStepIndex: 0,
        overallStatus: 'IDLE',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        diagnostics: [],
        steps: [
            {
                id: 'validation',
                type: 'VALIDATION',
                title: 'Validate Plan',
                description: 'Pre-execution validation step',
                chainId: 'ethereum',
                executionEnvironment: 'OFF_CHAIN',
                status: 'NOT_STARTED',
                dependencies: [],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            },
            {
                id: 'source-swap:uniswap',
                type: 'SOURCE_SWAP',
                title: 'Source Swap',
                description: 'Execute source DEX swap',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ROUTER_ADDR,
                calldata: '0x11112222',
                requiredTokenAddress: daiEth.address,
                requiredTokenSymbol: 'DAI',
                requiredAmountRaw: '1000000000000000000000',
                outputTokenAddress: usdcEth.address,
                outputTokenSymbol: 'USDC',
                expectedAmountOutRaw: expectedOut,
                minimumAmountOutRaw: minOut,
                status: 'NOT_STARTED',
                dependencies: ['validation'],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            },
            {
                id: 'bridge-quote-refresh:across',
                type: 'BRIDGE_QUOTE_REFRESH',
                title: 'Refresh Bridge Quote',
                description: 'Refresh bridge quote with verified actual output',
                chainId: 'ethereum',
                executionEnvironment: 'OFF_CHAIN',
                requiredTokenAddress: usdcEth.address,
                requiredTokenSymbol: 'USDC',
                requiredAmountRaw: expectedOut,
                status: 'NOT_STARTED',
                dependencies: ['source-swap:uniswap'],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            },
            {
                id: 'bridge:across',
                type: 'BRIDGE_DEPOSIT',
                title: 'Bridge Deposit',
                description: 'Deposit verified source output into bridge',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ACROSS_SPOKE_POOLS[1],
                approvalTarget: ACROSS_SPOKE_POOLS[1],
                calldata: '0x33334444',
                requiredTokenAddress: usdcEth.address,
                requiredTokenSymbol: 'USDC',
                requiredAmountRaw: expectedOut,
                status: 'NOT_STARTED',
                dependencies: ['bridge-quote-refresh:across'],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            }
        ]
    };
    return sealPlan(plan);
}

test('Test 31 (Task 104): Missing source-output evidence & expectedAmountOutRaw fallback blocked before bridge execution', async () => {
    const bridgeCalls: any[] = [];
    const swapTxHash = '0x1111111111111111111111111111111111111111111111111111111111111111';
    const mockAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async (txParams: any) => {
            if (txParams.to?.toLowerCase() === ACROSS_SPOKE_POOLS[1].toLowerCase()) {
                bridgeCalls.push(txParams);
            }
            return {
                isSuccess: true,
                txHash: swapTxHash,
                blockNumber: 100,
                gasUsed: 150000n,
                effectiveGasPriceWei: 30000000000n,
                receipt: { status: 1, transactionHash: swapTxHash, logs: [] }
            };
        }
    };
    const coordinator = new ExecutionCoordinator(mockAdapter);
    const plan = buildCoordinatorCompositePlan({ expectedOut: '999500000', minOut: '990000000' });
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            plan,
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any,
            skipDestinationWait: true
        });
    }, (err: any) => err instanceof SourceSwapFailedError);
    assert.equal(bridgeCalls.length, 0, 'Bridge step must not execute when actual source output lacks evidence');
});

test('Test 32 (Task 104): Failed or missing-receipt source transaction rejects output and blocks downstream bridge', async () => {
    const bridgeCalls: any[] = [];
    const swapTxHash = '0x2222222222222222222222222222222222222222222222222222222222222222';
    const missingReceiptAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async (txParams: any) => {
            if (txParams.to?.toLowerCase() === ACROSS_SPOKE_POOLS[1].toLowerCase()) {
                bridgeCalls.push(txParams);
            }
            return {
                isSuccess: true,
                txHash: swapTxHash,
                blockNumber: 100,
                gasUsed: 150000n,
                effectiveGasPriceWei: 30000000000n,
                receipt: undefined
            };
        }
    };
    const coordinatorA = new ExecutionCoordinator(missingReceiptAdapter);
    await assert.rejects(async () => {
        await coordinatorA.executeTrade({
            plan: buildCoordinatorCompositePlan(),
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any,
            skipDestinationWait: true
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    const revertedReceiptAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async (txParams: any) => {
            if (txParams.to?.toLowerCase() === ACROSS_SPOKE_POOLS[1].toLowerCase()) {
                bridgeCalls.push(txParams);
            }
            return {
                isSuccess: false,
                txHash: swapTxHash,
                blockNumber: 100,
                gasUsed: 150000n,
                effectiveGasPriceWei: 30000000000n,
                receipt: { status: 0, transactionHash: swapTxHash, logs: [] }
            };
        }
    };
    const coordinatorB = new ExecutionCoordinator(revertedReceiptAdapter);
    await assert.rejects(async () => {
        await coordinatorB.executeTrade({
            plan: buildCoordinatorCompositePlan(),
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any,
            skipDestinationWait: true
        });
    }, (err: any) => err instanceof SourceSwapFailedError);
    assert.equal(bridgeCalls.length, 0);
});

test('Test 33 (Task 104): Receipt transaction-hash mismatch blocks execution with StatusConflictError', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const swapTxHash = '0x3333333333333333333333333333333333333333333333333333333333333333';
    const wrongTxHash = '0x4444444444444444444444444444444444444444444444444444444444444444';
    const transferLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 995000000n]);
    let bridgeCalled = false;
    const mockAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async (txParams: any) => {
            if (txParams.to?.toLowerCase() === ACROSS_SPOKE_POOLS[1].toLowerCase()) {
                bridgeCalled = true;
            }
            return {
                isSuccess: true,
                txHash: swapTxHash,
                blockNumber: 100,
                gasUsed: 150000n,
                effectiveGasPriceWei: 30000000000n,
                receipt: {
                    status: 1,
                    transactionHash: wrongTxHash,
                    logs: [{ address: usdcEth.address, topics: transferLog.topics, data: transferLog.data }]
                }
            };
        }
    };
    const coordinator = new ExecutionCoordinator(mockAdapter);
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            plan: buildCoordinatorCompositePlan(),
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any,
            skipDestinationWait: true
        });
    }, (err: any) => err instanceof StatusConflictError);
    assert.equal(bridgeCalled, false);
});

test('Test 34 (Task 104): Zero and malformed output amounts are rejected across coordinator and verifier', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const swapTxHash = '0x5555555555555555555555555555555555555555555555555555555555555555';
    const zeroLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 0n]);

    assert.throws(() => {
        ExecutionCoordinator.verifyCoordinatorSourceSwapOutput({
            receipt: {
                status: 1,
                transactionHash: swapTxHash,
                logs: [{ address: usdcEth.address, topics: zeroLog.topics, data: zeroLog.data }]
            },
            expectedTxHash: swapTxHash,
            expectedTokenOutAddress: usdcEth.address,
            recipientAddress: USER_ADDR,
            minimumAmountOutRaw: '0',
            sourceChainId: 'ethereum'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    assert.throws(() => {
        ExecutionCoordinator.verifyCoordinatorSourceSwapOutput({
            receipt: { status: 1, transactionHash: swapTxHash, logs: [] },
            expectedTxHash: swapTxHash,
            expectedTokenOutAddress: usdcEth.address,
            recipientAddress: USER_ADDR,
            minimumAmountOutRaw: '1000',
            sourceChainId: 'ethereum',
            balanceBeforeRaw: 'bad-balance',
            balanceAfterRaw: '2000'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    const coordinator = new ExecutionCoordinator();
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            plan: buildCoordinatorCompositePlan(),
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any,
            actualAmounts: { sourceSwapActualOut: 0n },
            skipDestinationWait: true
        });
    }, (err: any) => err instanceof AmountMismatchError);
});

test('Test 35 (Task 104): Valid actual Transfer-log output propagates unchanged to BRIDGE_DEPOSIT without using expectedAmountOutRaw', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const swapTxHash = '0x6666666666666666666666666666666666666666666666666666666666666666';
    const bridgeTxHash = '0x7777777777777777777777777777777777777777777777777777777777777777';
    const actualOut = 993210000n; // differs from expectedOut 999500000
    const transferLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, actualOut]);
    let bridgeAmountInRaw: string | undefined;
    const mockAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async (txParams: any) => {
            if (txParams.to?.toLowerCase() === ROUTER_ADDR.toLowerCase()) {
                return {
                    isSuccess: true,
                    txHash: swapTxHash,
                    blockNumber: 200,
                    gasUsed: 140000n,
                    effectiveGasPriceWei: 30000000000n,
                    receipt: {
                        status: 1,
                        transactionHash: swapTxHash,
                        logs: [{ address: usdcEth.address, topics: transferLog.topics, data: transferLog.data }]
                    }
                };
            }
            bridgeAmountInRaw = txParams.amountInRaw;
            return {
                isSuccess: true,
                txHash: bridgeTxHash,
                blockNumber: 201,
                gasUsed: 110000n,
                effectiveGasPriceWei: 30000000000n,
                receipt: { status: 1, transactionHash: bridgeTxHash, logs: [] }
            };
        }
    };
    const coordinator = new ExecutionCoordinator(mockAdapter);
    const plan = buildCoordinatorCompositePlan({ expectedOut: '999500000', minOut: '990000000' });
    const receipt = await coordinator.executeTrade({
        plan,
        userAddress: USER_ADDR,
        signer: { getAddress: async () => USER_ADDR } as any,
        skipDestinationWait: true
    });
    assert.equal(receipt.status, 'BRIDGE_IN_FLIGHT');
    assert.equal(bridgeAmountInRaw, '993210000');
    assert.equal(plan.steps.find((s) => s.type === 'BRIDGE_DEPOSIT')?.requiredAmountRaw, '993210000');
});

test('Test 36 (Task 104): Asymmetric pre-swap balance-read failure never fabricates delta from existing wallet balance', async () => {
    const swapTxHash = '0x8888888888888888888888888888888888888888888888888888888888888888';
    let callCount = 0;
    let bridgeCalled = false;
    const mockAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async (txParams: any) => {
            if (txParams.to?.toLowerCase() === ACROSS_SPOKE_POOLS[1].toLowerCase()) {
                bridgeCalled = true;
            }
            return {
                isSuccess: true,
                txHash: swapTxHash,
                blockNumber: 210,
                gasUsed: 140000n,
                effectiveGasPriceWei: 30000000000n,
                receipt: { status: 1, transactionHash: swapTxHash, logs: [] }
            };
        }
    };
    const signerWithAsymmetricBalanceRpc: any = {
        getAddress: async () => USER_ADDR,
        provider: {
            call: async (tx: any) => {
                if (typeof tx?.data === 'string' && tx.data.startsWith('0x70a08231')) {
                    callCount++;
                    if (callCount === 1) {
                        throw new Error('Pre-swap balanceOf RPC timeout');
                    }
                    // Post-swap returns pre-existing 5,000 USDC balance
                    return '0x' + 5000000000n.toString(16).padStart(64, '0');
                }
                return '0x';
            }
        }
    };
    const coordinator = new ExecutionCoordinator(mockAdapter);
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            plan: buildCoordinatorCompositePlan(),
            userAddress: USER_ADDR,
            signer: signerWithAsymmetricBalanceRpc,
            skipDestinationWait: true
        });
    }, (err: any) => err instanceof SourceSwapFailedError);
    assert.equal(callCount, 2);
    assert.equal(bridgeCalled, false);
});

test('Test 37 (Task 104): Balance-delta-only evidence succeeds cleanly when both paired balances are valid and increments exceed minimum', async () => {
    const swapTxHash = '0x9999999999999999999999999999999999999999999999999999999999999999';
    const bridgeTxHash = '0xabababababababababababababababababababababababababababababababab';
    let currentBal = 1000000n;
    let bridgeAmountInRaw: string | undefined;
    const mockAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async (txParams: any) => {
            if (txParams.to?.toLowerCase() === ROUTER_ADDR.toLowerCase()) {
                currentBal = 994500000n; // +993500000n verified delta
                return {
                    isSuccess: true,
                    txHash: swapTxHash,
                    blockNumber: 220,
                    gasUsed: 140000n,
                    effectiveGasPriceWei: 30000000000n,
                    receipt: { status: 1, transactionHash: swapTxHash, logs: [] }
                };
            }
            bridgeAmountInRaw = txParams.amountInRaw;
            return {
                isSuccess: true,
                txHash: bridgeTxHash,
                blockNumber: 221,
                gasUsed: 110000n,
                effectiveGasPriceWei: 30000000000n,
                receipt: { status: 1, transactionHash: bridgeTxHash, logs: [] }
            };
        }
    };
    const pairedBalanceSigner: any = {
        getAddress: async () => USER_ADDR,
        provider: {
            call: async (tx: any) => {
                if (typeof tx?.data === 'string' && tx.data.startsWith('0x70a08231')) {
                    return '0x' + currentBal.toString(16).padStart(64, '0');
                }
                return '0x';
            }
        }
    };
    const coordinator = new ExecutionCoordinator(mockAdapter);
    const plan = buildCoordinatorCompositePlan({ expectedOut: '999500000', minOut: '990000000' });
    const receipt = await coordinator.executeTrade({
        plan,
        userAddress: USER_ADDR,
        signer: pairedBalanceSigner,
        skipDestinationWait: true
    });
    assert.equal(receipt.status, 'BRIDGE_IN_FLIGHT');
    assert.equal(bridgeAmountInRaw, '993500000');
});

test('Test 38 (Task 104): Contradictory Transfer-log and balance-delta evidence fails closed with StatusConflictError', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const swapTxHash = '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd';
    const transferLog = ERC20_INTERFACE.encodeEventLog(ERC20_INTERFACE.getEvent('Transfer')!, [ROUTER_ADDR, USER_ADDR, 995000000n]);
    let currentBal = 1000000n;
    let bridgeCalled = false;
    const mockAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async (txParams: any) => {
            if (txParams.to?.toLowerCase() === ROUTER_ADDR.toLowerCase()) {
                currentBal = 992000000n; // delta = 991000000n != 995000000n Transfer log
                return {
                    isSuccess: true,
                    txHash: swapTxHash,
                    blockNumber: 230,
                    gasUsed: 140000n,
                    effectiveGasPriceWei: 30000000000n,
                    receipt: {
                        status: 1,
                        transactionHash: swapTxHash,
                        logs: [{ address: usdcEth.address, topics: transferLog.topics, data: transferLog.data }]
                    }
                };
            }
            bridgeCalled = true;
            return { isSuccess: true, txHash: swapTxHash, blockNumber: 231, gasUsed: 1n, effectiveGasPriceWei: 1n, receipt: { status: 1 } };
        }
    };
    const conflictSigner: any = {
        getAddress: async () => USER_ADDR,
        provider: {
            call: async (tx: any) => {
                if (typeof tx?.data === 'string' && tx.data.startsWith('0x70a08231')) {
                    return '0x' + currentBal.toString(16).padStart(64, '0');
                }
                return '0x';
            }
        }
    };
    const coordinator = new ExecutionCoordinator(mockAdapter);
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            plan: buildCoordinatorCompositePlan(),
            userAddress: USER_ADDR,
            signer: conflictSigner,
            skipDestinationWait: true
        });
    }, (err: any) => err instanceof StatusConflictError);
    assert.equal(bridgeCalled, false);
});

test('Test 39 (Task 104): Non-EVM/missing-signer read-only plan construction stays isolated from live actual-output execution', async () => {
    const plan = buildCoordinatorCompositePlan();
    assert.equal(plan.expectedAmountOutRaw, '998000000');
    const coordinator = new ExecutionCoordinator();
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            plan,
            userAddress: USER_ADDR,
            signer: undefined
        });
    }, (err: any) => err instanceof SignerRequiredError);
});

test('Test 40 (Task 106): SolanaExecutionAdapter fails closed on unsupported ATA check, empty instructions, and disabled live swap execution', async () => {
    const solAdapter: any = new SolanaExecutionAdapter();
    const solUser = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
    const solUsdcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const validSig = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d11111111111111111111111111111111111111111111';
    const baseQuote: any = { requestId: 'sol-test', amountOutRaw: '1000000' };

    // 0. Unsupported ATA verification fails closed
    await assert.rejects(async () => {
        await solAdapter.checkAssociatedTokenAccount({ walletPublicKey: solUser, tokenMintAddress: solUsdcMint });
    }, (err: any) => err instanceof ConfigurationError && err.code === 'SOLANA_ATA_CHECK_UNSUPPORTED');

    // 1. Empty instructions rejected fail-closed
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            instructions: [],
            expectedOutputMint: solUsdcMint,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof ConfigurationError && err.code === 'SOLANA_EMPTY_INSTRUCTIONS');

    // 2. Missing RPC confirmation connection rejected fail-closed (live execution disabled)
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            instructions: [{ programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4' }],
            expectedOutputMint: solUsdcMint,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof ConfigurationError && err.code === 'SOLANA_EXECUTION_UNSUPPORTED');

    // 3. Transaction meta.err rejected even when signature returned (blocked by disabled live execution)
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSignatureStatuses: async () => ({ value: [{ err: { InstructionError: [0, 'Custom'] }, confirmationStatus: 'confirmed' }] }),
                getTransaction: async () => ({ slot: 250000000, meta: { err: { InstructionError: [0, 'Custom'] } } })
            },
            instructions: [{ programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4' }],
            expectedOutputMint: solUsdcMint,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof ConfigurationError && err.code === 'SOLANA_EXECUTION_UNSUPPORTED');

    // 4. Wrong mint / wrong SPL owner rejected fail-closed (blocked by disabled live execution)
    const otherMint = 'So11111111111111111111111111111111111111112';
    const otherUser = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSignatureStatuses: async () => ({ value: [{ err: null, confirmationStatus: 'confirmed' }] }),
                getTransaction: async () => ({
                    slot: 250000001,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 1, mint: otherMint, owner: solUser, uiTokenAmount: { amount: '100000', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 1, mint: otherMint, owner: solUser, uiTokenAmount: { amount: '1050000', decimals: 6 } }]
                    }
                })
            },
            instructions: [{ programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4' }],
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof ConfigurationError && err.code === 'SOLANA_EXECUTION_UNSUPPORTED');

    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSignatureStatuses: async () => ({ value: [{ err: null, confirmationStatus: 'confirmed' }] }),
                getTransaction: async () => ({
                    slot: 250000001,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: otherUser, uiTokenAmount: { amount: '100000', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: otherUser, uiTokenAmount: { amount: '1050000', decimals: 6 } }]
                    }
                })
            },
            instructions: [{ programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4' }],
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof ConfigurationError && err.code === 'SOLANA_EXECUTION_UNSUPPORTED');

    // 5. Live swap execution remains disabled fail-closed per Phase 2/3 capability policy
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSignatureStatuses: async () => ({ value: [{ err: null, confirmationStatus: 'confirmed' }] }),
                getTransaction: async () => ({
                    slot: 250000001,
                    blockTime: Math.floor(Date.now() / 1000),
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'] } },
                    meta: {
                        err: null,
                        computeUnitsConsumed: 112000,
                        fee: 5000,
                        preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '100000', decimals: 6, uiAmountString: '0.1' } }],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1050000', decimals: 6, uiAmountString: '1.05' } }]
                    }
                })
            },
            instructions: [{ programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4' }],
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000',
            commitment: 'confirmed'
        });
    }, (err: any) => err instanceof ConfigurationError && err.code === 'SOLANA_EXECUTION_UNSUPPORTED');
});

test('Test 41 (Task 106): ExecutionCoordinator blocks Solana SOURCE_SWAP bridge fallback & cross-process idempotency without verified output', async () => {
    const basePlan = buildCoordinatorCompositePlan();
    const plan: ExecutionPlan = sealPlan({
        ...basePlan,
        steps: basePlan.steps
            .filter((s) => s.id !== 'validation')
            .map((s) => (s.id === 'source-swap:uniswap' ? { ...s, dependencies: [] } : s))
    });
    // Simulate cross-process crash resume where SOURCE_SWAP step was already persisted SUCCESS without verified sourceSwapActualOut
    const repo = new InMemoryCrossChainStateRepository();
    await repo.saveExecutionPlan(plan);
    await repo.updatePlanStep(plan.planId, 'source-swap:uniswap', { status: 'SUCCESS', txHash: '0x1111111111111111111111111111111111111111111111111111111111111111' });
    let bridgeCalled = false;
    const mockAdapter: any = {
        checkAllowance: async () => 1000000000000n,
        executeTransaction: async () => {
            bridgeCalled = true;
            return { isSuccess: true, txHash: '0x2222222222222222222222222222222222222222222222222222222222222222', blockNumber: 1, gasUsed: 1n, effectiveGasPriceWei: 1n, receipt: { status: 1 } };
        }
    };
    const coord = new ExecutionCoordinator(mockAdapter, undefined, undefined, undefined, undefined, repo);
    await assert.rejects(async () => {
        await coord.executeTrade({
            plan: (await repo.getExecutionPlan(plan.planId))!,
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any,
            repository: repo,
            skipDestinationWait: true
        });
    }, (err: any) => err instanceof SourceSwapFailedError);
    assert.equal(bridgeCalled, false);

    // Solana composite plan missing RPC / empty instructions must fail closed without proceeding to BRIDGE_QUOTE_REFRESH/BRIDGE_DEPOSIT
    const solPlan: ExecutionPlan = sealPlan({
        ...plan,
        planId: `plan-sol-failclosed-${Date.now()}`,
        sourceChainId: 'solana',
        tokenIn: {
            address: 'So11111111111111111111111111111111111111112',
            chainId: 'solana',
            name: 'Wrapped SOL',
            symbol: 'SOL',
            decimals: 9
        } as any,
        steps: [
            {
                id: 'sol-src-swap',
                type: 'SOURCE_SWAP',
                title: 'Solana Source Swap',
                description: 'Solana swap',
                chainId: 'solana',
                executionEnvironment: 'SOLANA',
                requiredTokenAddress: 'So11111111111111111111111111111111111111112',
                requiredAmountRaw: '1000000000',
                outputTokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
                minimumAmountOutRaw: '900000',
                status: 'NOT_STARTED',
                dependencies: [],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            },
            {
                id: 'sol-bridge-deposit',
                type: 'BRIDGE_DEPOSIT',
                title: 'Bridge Deposit',
                description: 'Deposit',
                chainId: 'solana',
                executionEnvironment: 'SOLANA',
                requiredTokenAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
                requiredAmountRaw: '950000',
                status: 'NOT_STARTED',
                dependencies: ['sol-src-swap'],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            }
        ]
    });
    const solCoord = new ExecutionCoordinator();
    await assert.rejects(async () => {
        await solCoord.executeTrade({
            plan: solPlan,
            userAddress: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
            signer: { signAndSendTransaction: async () => ({ signature: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d11111111111111111111111111111111111111111111' }) }
        });
    }, (err: any) => (err instanceof ConfigurationError && err.code === 'SOLANA_EXECUTION_UNSUPPORTED') || err instanceof SourceSwapFailedError || err instanceof SourceSwapUnavailableError);
});

test('Test 42 (Task 106): Secondary settlement & monitoring paths reject empty-log or missing-output fabrication', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    // 1. CrossChainTracker refuses empty-log destination receipt when expectedToken is specified
    const tracker = new CrossChainTracker();
    const emptyVerify = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        expectedMinAmountRaw: '900000',
        provider: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 123, logs: [] }) }
    });
    assert.equal(emptyVerify.isVerified, false);

    // 2. CompositeSettlementMonitoringEngine refuses inputAmountRaw fallback when actualOutputRaw is omitted
    const monitor = new CompositeSettlementMonitoringEngine();
    const intent: any = {
        intentId: 'mon-t106-1',
        sourceChainId: 1,
        destinationChainId: 42161,
        inputToken: { symbol: 'ETH', name: 'Ether', decimals: 18, address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE', chainId: 'ethereum', verificationTier: 'VERIFIED_CANONICAL' as const },
        requestedOutputToken: usdcArb,
        inputAmountRaw: 1000000000000000000n,
        minimumOutputRaw: 900000n,
        recipient: USER_ADDR,
        bridgeProvider: 'across',
        sourceExecutionMode: 'SWAP_AND_BRIDGE' as const,
        destinationExecutionMode: 'DIRECT' as const,
        routeType: 'COMPOSITE_CROSS_CHAIN' as const,
        deadline: Date.now() + 60000,
        slippageBps: 50,
        executionPlanId: 'plan-mon-t106',
        planHash: computeCanonicalIntentId({
            sourceChainId: 1, destinationChainId: 42161,
            inputTokenAddress: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
            requestedOutputTokenAddress: usdcArb.address,
            inputAmountRaw: 1000000000000000000n, minimumOutputRaw: 900000n,
            recipient: USER_ADDR, planHash: '0x1', semanticHash: '0x2', createdAt: 1
        }),
        semanticHash: '0x2',
        createdAt: Date.now()
    };
    monitor.registerIntent(intent);
    assert.throws(() => {
        monitor.recordSourceSwapExecution({
            intentId: intent.intentId,
            txHash: '0x1234',
            blockNumber: 100,
            status: 'SUCCESS'
        });
    }, /Verified positive actualOutputRaw is required/);

    // 3. CrossChainStatusReconciler & CrossChainRecoveryEngine do not mark empty-log receipt settled with expectedAmountOutRaw
    const repo = new InMemoryCrossChainStateRepository();
    await repo.createIntent({
        intentId: 'rec-t106',
        userAddress: USER_ADDR,
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceTokenAddress: usdcEth.address,
        sourceTokenSymbol: 'USDC',
        destinationTokenAddress: usdcArb.address,
        destinationTokenSymbol: 'USDC',
        amountInRaw: '1000000',
        expectedAmountOutRaw: '999000',
        minAmountOutRaw: '990000',
        provider: 'ACROSS',
        routeId: 'r-t106',
        nonce: '99106',
        deadline: Date.now() + 60000,
        status: 'FULFILLING',
        sourceTxHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        destinationTxHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        createdAt: Date.now(),
        updatedAt: Date.now()
    });
    const reconciler = new CrossChainStatusReconciler({
        repository: repo,
        rpcClient: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [] }) } as any
    });
    const recRes = await reconciler.reconcileIntent('rec-t106');
    assert.equal(recRes.status, 'STATUS_UNKNOWN');
    assert.equal(await repo.getSettlement('rec-t106'), null);

    const recEngine = new CrossChainRecoveryEngine({
        repository: repo,
        rpcProviders: { arbitrum: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [] }) } }
    });
    const engRes = await recEngine.recoverIntent('rec-t106');
    assert.equal(engRes.actionTaken, 'DESTINATION_EVIDENCE_UNVERIFIED');
    assert.equal(await repo.getSettlement('rec-t106'), null);
});

test('Test 43 (Task 108): CrossChainTracker requires expectedToken, positive minimumAmount, matching token/recipient, and consistent Transfer + balance evidence', async () => {
    const tracker = new CrossChainTracker();
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const usdtArb = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9';
    const destTx = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const otherRecipient = '0x1111111111111111111111111111111111111111';
    const erc20Iface = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
    const encodeLog = (token: string, to: string, amount: bigint) => {
        const ev = erc20Iface.encodeEventLog(erc20Iface.getEvent('Transfer')!, ['0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5', to, amount]);
        return { address: token, topics: ev.topics as string[], data: ev.data };
    };

    // 1. Receipt status 1 with missing expectedToken -> txConfirmed=true, isVerified=false (UNRESOLVED)
    const missingTokenRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedMinAmountRaw: '900000',
        provider: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [encodeLog(usdcArb.address, USER_ADDR, 950000n)] }) }
    });
    assert.equal(missingTokenRes.isVerified, false);
    assert.equal(missingTokenRes.txConfirmed, true);
    assert.equal(missingTokenRes.settlementStatus, 'UNRESOLVED');

    // 2. Receipt status 1 with missing or zero expectedMinAmountRaw -> txConfirmed=true, isVerified=false (UNRESOLVED)
    const missingMinRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        provider: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [encodeLog(usdcArb.address, USER_ADDR, 950000n)] }) }
    });
    assert.equal(missingMinRes.isVerified, false);
    assert.equal(missingMinRes.txConfirmed, true);
    assert.equal(missingMinRes.settlementStatus, 'UNRESOLVED');

    const zeroMinRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        expectedMinAmountRaw: '0',
        provider: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [encodeLog(usdcArb.address, USER_ADDR, 950000n)] }) }
    });
    assert.equal(zeroMinRes.isVerified, false);
    assert.equal(zeroMinRes.settlementStatus, 'UNRESOLVED');

    // 3. Wrong destination token -> isVerified=false, txConfirmed=true
    const wrongTokenRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        expectedMinAmountRaw: '900000',
        provider: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [encodeLog(usdtArb, USER_ADDR, 950000n)] }) }
    });
    assert.equal(wrongTokenRes.isVerified, false);
    assert.equal(wrongTokenRes.txConfirmed, true);

    // 4. Wrong recipient -> isVerified=false, txConfirmed=true, STATUS_CONFLICT
    const wrongRecipRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        expectedMinAmountRaw: '900000',
        provider: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [encodeLog(usdcArb.address, otherRecipient, 950000n)] }) }
    });
    assert.equal(wrongRecipRes.isVerified, false);
    assert.equal(wrongRecipRes.txConfirmed, true);
    assert.equal(wrongRecipRes.settlementStatus, 'STATUS_CONFLICT');

    // 5. Insufficient amount -> isVerified=false
    const lowAmtRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        expectedMinAmountRaw: '900000',
        provider: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [encodeLog(usdcArb.address, USER_ADDR, 850000n)] }) }
    });
    assert.equal(lowAmtRes.isVerified, false);
    assert.equal(lowAmtRes.txConfirmed, true);

    // 6. Contradictory Transfer (950000) vs Balance Delta (920000) -> STATUS_CONFLICT
    const conflictRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        expectedMinAmountRaw: '900000',
        preBridgeBalanceRaw: '1000000',
        currentBalanceRaw: '1920000',
        provider: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [encodeLog(usdcArb.address, USER_ADDR, 950000n)] }) }
    });
    assert.equal(conflictRes.isVerified, false);
    assert.equal(conflictRes.settlementStatus, 'STATUS_CONFLICT');

    // 7. Pending receipt -> txConfirmed=false, settlementStatus=PENDING
    const pendingRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        expectedMinAmountRaw: '900000',
        provider: { getTransactionReceipt: async () => null }
    });
    assert.equal(pendingRes.isVerified, false);
    assert.equal(pendingRes.txConfirmed, false);
    assert.equal(pendingRes.settlementStatus, 'PENDING');

    // 8. Correct token, recipient, sufficient Transfer + matching balance delta -> isVerified=true
    const okRes = await tracker.verifyDestinationSettlement({
        destinationChainId: 'arbitrum',
        destinationTxHash: destTx,
        expectedRecipient: USER_ADDR,
        expectedToken: usdcArb.address,
        expectedMinAmountRaw: '900000',
        preBridgeBalanceRaw: '1000000',
        currentBalanceRaw: '1950000',
        provider: { getBlockNumber: async () => 105, getTransactionReceipt: async () => ({ status: 1, blockNumber: 100, logs: [encodeLog(usdcArb.address, USER_ADDR, 950000n)] }) }
    });
    assert.equal(okRes.isVerified, true);
    assert.equal(okRes.txConfirmed, true);
    assert.equal(okRes.settlementStatus, 'DESTINATION_SETTLED');
    assert.equal(okRes.actualDeliveredAmountRaw, '950000');
});

test('Test 44 (Task 108): ExecutionCoordinator propagates tokenOut/minimumAmountOutRaw into DESTINATION_VERIFY and blocks unverified recovery skips', async () => {
    const usdcEth = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
    const usdcArb = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const bridgeTx = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const destTx = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

    const buildVerifyPlan = (minimumAmountOutRaw: string, tokenOutAddr: string): ExecutionPlan => sealPlan({
        planId: `plan-dest-verify-${Date.now()}-${Math.random()}`,
        routeId: 'route-dest-verify',
        routeType: 'CROSS_CHAIN_DIRECT',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        tokenIn: usdcEth,
        tokenOut: { ...usdcArb, address: tokenOutAddr },
        expectedAmountInRaw: '1000000',
        expectedAmountOutRaw: '990000',
        minimumAmountOutRaw,
        isExecutable: true,
        diagnostics: [],
        currentStepIndex: 0,
        overallStatus: 'IDLE',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        steps: [
            {
                id: 'bridge-deposit',
                type: 'BRIDGE_DEPOSIT',
                title: 'Bridge',
                description: 'Deposit',
                chainId: 'ethereum',
                executionEnvironment: 'EVM',
                targetAddress: ACROSS_SPOKE_POOLS[1],
                calldata: '0x12345678',
                requiredTokenAddress: usdcEth.address,
                requiredAmountRaw: '1000000',
                status: 'SUCCESS',
                txHash: bridgeTx,
                dependencies: [],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            },
            {
                id: 'relay-wait',
                type: 'BRIDGE_RELAY_WAIT',
                title: 'Relay Wait',
                description: 'Wait',
                chainId: 'arbitrum',
                executionEnvironment: 'OFF_CHAIN',
                status: 'SUCCESS',
                txHash: destTx,
                dependencies: ['bridge-deposit'],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            },
            {
                id: 'dest-verify',
                type: 'DESTINATION_VERIFY',
                title: 'Verify Destination',
                description: 'Verify destination delivery',
                chainId: 'arbitrum',
                executionEnvironment: 'EVM',
                status: 'NOT_STARTED',
                dependencies: ['relay-wait'],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 5000 }
            }
        ]
    });

    const capturedVerifyParams: any[] = [];
    const customTracker = new CrossChainTracker();
    customTracker.verifyDestinationSettlement = async (p: any) => {
        capturedVerifyParams.push(p);
        return { isVerified: true, txConfirmed: true, settlementStatus: 'DESTINATION_SETTLED', actualDeliveredAmountRaw: '985000', receipt: { status: 1 } };
    };
    const coord = new ExecutionCoordinator(undefined, undefined, undefined, customTracker);
    const receipt = await coord.executeTrade({
        plan: buildVerifyPlan('980000', usdcArb.address),
        userAddress: USER_ADDR,
        signer: { getAddress: async () => USER_ADDR } as any
    });
    assert.equal(receipt.status, 'COMPLETED');
    assert.equal(capturedVerifyParams.length, 1);
    assert.equal(capturedVerifyParams[0].expectedToken.toLowerCase(), usdcArb.address.toLowerCase());
    assert.equal(capturedVerifyParams[0].expectedMinAmountRaw, '980000');
    assert.equal(capturedVerifyParams[0].expectedRecipient.toLowerCase(), USER_ADDR.toLowerCase());

    // Fails closed when tracker returns verified receipt without delivered amount or unverified token
    const failTracker = new CrossChainTracker();
    failTracker.verifyDestinationSettlement = async () => ({
        isVerified: false,
        txConfirmed: true,
        settlementStatus: 'UNRESOLVED',
        reason: 'Missing Transfer log'
    });
    const failCoord = new ExecutionCoordinator(undefined, undefined, undefined, failTracker);
    await assert.rejects(async () => {
        await failCoord.executeTrade({
            plan: buildVerifyPlan('980000', usdcArb.address),
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any
        });
    }, /Destination verification failed/);

    // Fails closed if persisted DESTINATION_VERIFY step was SUCCESS without verified requiredAmountRaw
    const repo = new InMemoryCrossChainStateRepository();
    const bypassPlan = buildVerifyPlan('980000', usdcArb.address);
    bypassPlan.steps[2].status = 'SUCCESS';
    await repo.saveExecutionPlan(bypassPlan);
    await assert.rejects(async () => {
        await failCoord.executeTrade({
            plan: bypassPlan,
            userAddress: USER_ADDR,
            signer: { getAddress: async () => USER_ADDR } as any,
            repository: repo
        });
    }, /Destination verification failed/);
});

test('Test 45 (Task 108): CrossChainStatusReconciler refuses SETTLED without token metadata and preserves verified historical records', async () => {
    const repo = new InMemoryCrossChainStateRepository();
    const arbUsdc = defaultTokenService.getTokensForChain('arbitrum').find((t) => t.symbol === 'USDC')!;
    const destTx = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
    const sourceTx = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

    const reconciler = new CrossChainStatusReconciler({
        repository: repo,
        rpcClient: { getTransactionReceipt: async () => ({ status: 1, blockNumber: 555, logs: [] }) } as any
    });

    // 1. Missing quote/token metadata with receipt.status === 1 must NOT mark order SETTLED
    await repo.createProviderOrder({
        orderId: 'ord-no-meta',
        intentId: 'int-no-meta',
        provider: 'ACROSS',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceTxHash: sourceTx,
        destinationTxHash: destTx,
        recipient: USER_ADDR,
        quoteJson: '',
        status: 'FULFILLING',
        createdAt: Date.now(),
        updatedAt: Date.now()
    });
    const noMetaRes = await reconciler.reconcileOrder('ord-no-meta');
    assert.equal(noMetaRes.status, 'STATUS_UNKNOWN');
    assert.equal(noMetaRes.actionTaken, 'DESTINATION_METADATA_MISSING_UNVERIFIED');
    assert.equal((await repo.getProviderOrder('ord-no-meta'))?.status, 'FULFILLING');
    assert.equal(await repo.getSettlement('int-no-meta'), null);

    // 2. Historical verified SETTLED record is preserved cleanly without downgrading when RPC/logs absent
    await repo.createIntent({
        intentId: 'int-historical',
        userAddress: USER_ADDR,
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceTokenAddress: arbUsdc.address,
        sourceTokenSymbol: 'USDC',
        destinationTokenAddress: arbUsdc.address,
        destinationTokenSymbol: 'USDC',
        amountInRaw: '1000000',
        expectedAmountOutRaw: '990000',
        minAmountOutRaw: '980000',
        provider: 'ACROSS',
        routeId: 'r-hist',
        nonce: '88108',
        deadline: Date.now() + 60000,
        status: 'SETTLED',
        sourceTxHash: sourceTx,
        destinationTxHash: destTx,
        createdAt: Date.now(),
        updatedAt: Date.now()
    });
    await repo.createProviderOrder({
        orderId: 'ord-historical',
        intentId: 'int-historical',
        provider: 'ACROSS',
        sourceChainId: 'ethereum',
        destinationChainId: 'arbitrum',
        sourceTxHash: sourceTx,
        destinationTxHash: destTx,
        recipient: USER_ADDR,
        quoteJson: '',
        status: 'SETTLED',
        createdAt: Date.now(),
        updatedAt: Date.now()
    });
    await repo.recordSettlement({
        intentId: 'int-historical',
        destinationTxHash: destTx,
        destinationChainId: 'arbitrum',
        tokenAddress: arbUsdc.address,
        tokenSymbol: 'USDC',
        recipient: USER_ADDR,
        expectedAmountRaw: '990000',
        actualAmountRaw: '991234',
        verified: true,
        verifiedAt: Date.now()
    });
    const histRes = await reconciler.reconcileOrder('ord-historical');
    assert.equal(histRes.status, 'SETTLED');
    assert.equal(histRes.actionTaken, 'ALREADY_SETTLED_PRESERVED');
    assert.equal((await repo.getSettlement('int-historical'))?.actualAmountRaw, '991234');
});

test('Test 46 (Task 108): SolanaExecutionAdapter validates SPL decimals, uiAmountString consistency, transaction signature parity, and replay blockTime/minSlot', async (t) => {
    t.skip('SKIPPED — DEFERRED TO PHASE 2/3: Solana live swap execution is disabled (SOLANA_EXECUTION_UNSUPPORTED)');
    return;
    const solAdapter: any = new SolanaExecutionAdapter();
    const solUser = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
    const solUsdcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const validSig = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d11111111111111111111111111111111111111111111';
    const otherSig = '4eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d22222222222222222222222222222222222222222222';
    const baseQuote: any = { requestId: 'sol-t108', amountOutRaw: '1000000' };
    const ix = [{ programId: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4' }];

    // 1. Invalid SPL decimals (negative / >18 / mismatch with expectedOutputDecimals) rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000010,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 9 } }],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 9 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 2. Missing decimals when expectedOutputDecimals is explicitly required fails closed
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000010,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0' } }],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000' } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    // 3. Inconsistent uiAmountString vs raw amount and decimals rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000010,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6, uiAmountString: '0' } }],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6, uiAmountString: '99.0' } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 4. Signature list mismatch in txInfo.transaction.signatures rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000010,
                    transaction: { signatures: [otherSig], message: { accountKeys: [solUser] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 5. Stale replay blockTime / minSlot rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000010,
                    blockTime: 1700000000,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);
});

test('Test 47: Task 110 Solana identity, replay slot/drift tightening, closed-account accounting, and coordinator minSlot propagation', async (t) => {
    t.skip('SKIPPED — DEFERRED TO PHASE 2/3: Solana live swap execution is disabled (SOLANA_EXECUTION_UNSUPPORTED)');
    return;
    const solAdapter: any = new SolanaExecutionAdapter();
    const solUser = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
    const otherUser = '6bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin9xQeWvG81';
    const solUsdcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const dexProgram = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
    const wrongProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    const validSig = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d2v4Q9V9m2oT9B8wX3v6hR5s3k9M4p2n7q8w9x2y3z4a5';
    const nowSec = Math.floor(Date.now() / 1000);
    const baseQuote: any = { provider: 'JUPITER', inputMint: 'So11111111111111111111111111111111111111112', outputMint: solUsdcMint };
    const ix = [{ programId: dexProgram, keys: [], data: Buffer.alloc(1) }];

    // 1. Live getSlot() pre-sign capture rejects txInfo.slot < preSignSlot
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSlot: async () => 250000100,
                getTransaction: async () => ({
                    slot: 250000099,
                    blockTime: nowSec,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, dexProgram], instructions: [{ programIdIndex: 1 }] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 2. Absent minSlot & absent getSlot tightens blockTime drift default to 60s
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec - 90,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, dexProgram], instructions: [{ programIdIndex: 1 }] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 3. Unrelated accountKeys (excluding userPublicKey) rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: { signatures: [validSig], message: { accountKeys: [otherUser, dexProgram], instructions: [{ programIdIndex: 1 }] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 4. Submitted programId mismatch against tx instructions rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, wrongProgram], instructions: [{ programIdIndex: 1 }] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 5. Empty signatures array rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: { signatures: [], message: { accountKeys: [solUser, dexProgram] } },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    // 6. Invalid SPL token decimals (>18 or <0) rejected
    for (const badDecimals of [-1, 19]) {
        await assert.rejects(async () => {
            await solAdapter.executeSwap({
                quote: baseQuote,
                userPublicKey: solUser,
                walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
                connection: {
                    getTransaction: async () => ({
                        slot: 250000100,
                        blockTime: nowSec,
                        transaction: { signatures: [validSig], message: { accountKeys: [solUser, dexProgram] } },
                        meta: {
                            err: null,
                            preTokenBalances: [],
                            postTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: badDecimals } }]
                        }
                    })
                },
                instructions: ix,
                expectedOutputMint: solUsdcMint,
                minimumAmountOutRaw: '900000'
            });
        }, (err: any) => err instanceof SourceSwapFailedError);
    }

    // 7. Missing postTokenBalances for pre-existing user account WITHOUT closure proof fails closed
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, dexProgram, 'AtaA111111111111111111111111111111111111111', 'AtaNew1111111111111111111111111111111111111'] } },
                    meta: {
                        err: null,
                        preBalances: [5000000, 1, 2039280, 0],
                        postBalances: [4995000, 1, 2039280, 2039280],
                        preTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '400000', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 3, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1200000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '700000'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    // 8. Closed old ATA WITH authoritative lamport closure proof deducts prior balance from net output
    const closedRes = await solAdapter.executeSwap({
        quote: baseQuote,
        userPublicKey: solUser,
        walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
        connection: {
            getSlot: async () => 250000090,
            getTransaction: async () => ({
                slot: 250000100,
                blockTime: nowSec,
                transaction: { signatures: [validSig], message: { accountKeys: [solUser, dexProgram, 'AtaA111111111111111111111111111111111111111', 'AtaNew1111111111111111111111111111111111111'], instructions: [{ programIdIndex: 1 }] } },
                meta: {
                    err: null,
                    preBalances: [5000000, 1, 2039280, 0],
                    postBalances: [4995000, 1, 0, 2039280],
                    preTokenBalances: [{ accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '400000', decimals: 6 } }],
                    postTokenBalances: [{ accountIndex: 3, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1200000', decimals: 6 } }]
                }
            })
        },
        instructions: ix,
        expectedOutputMint: solUsdcMint,
        expectedOutputDecimals: 6,
        minimumAmountOutRaw: '700000'
    });
    assert.strictEqual(closedRes.actualAmountOutRaw, '800000');

    // 9. Duplicate postTokenBalances accountIndex rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, dexProgram] } },
                    meta: {
                        err: null,
                        preTokenBalances: [],
                        postTokenBalances: [
                            { accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } },
                            { accountIndex: 2, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }
                        ]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    // 10. ExecutionCoordinator forwards step.minSlot to SolanaExecutionAdapter
    const solUsdcObj: any = { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: solUsdcMint, chainId: 'solana' };
    let capturedMinSlot: number | undefined;
    const coord = new ExecutionCoordinator(undefined, {
        executeSwap: async (execParams: any) => {
            capturedMinSlot = execParams.minSlot;
            return {
                isSuccess: true,
                verified: true,
                txSignature: validSig,
                actualAmountOutRaw: '1000000',
                actualAmountOutBig: 1000000n,
                slot: 250000125,
                outputMint: solUsdcMint,
                outputTokenAccount: 'AtaOut1111111111111111111111111111111111111',
                confirmationCommitment: 'confirmed' as const
            };
        }
    } as any);
    const plan: any = sealPlan({
        planId: 'plan-sol-minslot',
        routeId: 'route-sol-minslot',
        routeType: 'DIRECT',
        sourceChainId: 'solana',
        destinationChainId: 'solana',
        tokenIn: { symbol: 'SOL', name: 'Solana', decimals: 9, address: 'So11111111111111111111111111111111111111112', chainId: 'solana' } as any,
        tokenOut: solUsdcObj,
        expectedAmountInRaw: '1000000000',
        expectedAmountOutRaw: '1000000',
        minimumAmountOutRaw: '900000',
        isExecutable: true,
        diagnostics: [],
        currentStepIndex: 0,
        overallStatus: 'IDLE',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        steps: [
            {
                id: 'step-sol-1',
                type: 'SOURCE_SWAP',
                title: 'Solana Swap',
                description: 'Execute Solana DEX Swap',
                chainId: 'solana',
                executionEnvironment: 'SOLANA',
                status: 'NOT_STARTED',
                dependencies: [],
                retryPolicy: { maxRetries: 0, backoffMs: 0, timeoutMs: 5000 },
                requiredTokenAddress: 'So11111111111111111111111111111111111111112',
                requiredAmountRaw: '1000000000',
                outputTokenAddress: solUsdcMint,
                outputTokenDecimals: 6,
                expectedAmountInRaw: '1000000000',
                expectedAmountOutRaw: '1000000',
                minimumAmountOutRaw: '900000',
                minSlot: 250000123,
                instructions: ix
            } as any
        ]
    });
    const coordRes = await coord.executeTrade({
        plan,
        userAddress: solUser,
        quote: baseQuote,
        signer: { signAndSendTransaction: async () => ({ signature: validSig }) } as any
    });
    assert.strictEqual(capturedMinSlot, 250000123);
    assert.strictEqual(coordRes.status, 'COMPLETED');
    assert.strictEqual(coordRes.txHash, validSig);
});

test('Test 48: Task 112 Solana legacy/v0 loadedAddresses mapping, signer-slice authorization, and missing/malformed identity rejection', async (t) => {
    t.skip('SKIPPED — DEFERRED TO PHASE 2/3: Solana live swap execution is disabled (SOLANA_EXECUTION_UNSUPPORTED)');
    return;
    const solAdapter: any = new SolanaExecutionAdapter();
    const solUser = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
    const otherSigner = '6bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin9xQeWvG81';
    const solUsdcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const dexProgram = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
    const altWritableAta = 'AtaLoadedW111111111111111111111111111111111';
    const altReadonlyProg = dexProgram;
    const validSig = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d2v4Q9V9m2oT9B8wX3v6hR5s3k9M4p2n7q8w9x2y3z4a5';
    const nowSec = Math.floor(Date.now() / 1000);
    const baseQuote: any = { provider: 'JUPITER', inputMint: 'So11111111111111111111111111111111111111112', outputMint: solUsdcMint };
    const ix = [{ programId: dexProgram, keys: [], data: Buffer.alloc(1) }];

    // 1. Legacy tx where userPublicKey is present in accountKeys ONLY as non-signer (numRequiredSignatures=1) -> rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSlot: async () => 250000090,
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: {
                        signatures: [validSig],
                        message: {
                            header: { numRequiredSignatures: 1 },
                            accountKeys: [otherSigner, solUser, dexProgram],
                            instructions: [{ programIdIndex: 2 }]
                        }
                    },
                    meta: {
                        err: null,
                        preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '0', decimals: 6 } }],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 2. Explicit signer=false parsed key metadata -> rejected even if userPublicKey is in accountKeys
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSlot: async () => 250000090,
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: {
                        signatures: [validSig],
                        message: {
                            accountKeys: [
                                { pubkey: otherSigner, signer: true },
                                { pubkey: solUser, signer: false }
                            ]
                        }
                    },
                    meta: {
                        err: null,
                        preTokenBalances: [],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof StatusConflictError);

    // 3. Versioned v0 tx with meta.loadedAddresses.writable & readonly resolves accountIndex >= staticKeys.length accurately
    const v0Res = await solAdapter.executeSwap({
        quote: baseQuote,
        userPublicKey: solUser,
        walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
        connection: {
            getSlot: async () => 250000090,
            getTransaction: async () => ({
                version: 0,
                slot: 250000100,
                blockTime: nowSec,
                transaction: {
                    signatures: [validSig],
                    message: {
                        header: { numRequiredSignatures: 1 },
                        staticAccountKeys: [solUser],
                        addressTableLookups: [{ accountKey: otherSigner, writableIndexes: [0], readonlyIndexes: [0] }],
                        compiledInstructions: [{ programIdIndex: 2 }]
                    }
                },
                meta: {
                    err: null,
                    loadedAddresses: {
                        writable: [altWritableAta],
                        readonly: [altReadonlyProg]
                    },
                    preTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '100000', decimals: 6 } }],
                    postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1100000', decimals: 6 } }]
                }
            })
        },
        instructions: ix,
        expectedOutputMint: solUsdcMint,
        expectedOutputTokenAccount: altWritableAta,
        expectedOutputDecimals: 6,
        minimumAmountOutRaw: '900000'
    });
    assert.strictEqual(v0Res.actualAmountOutRaw, '1000000');
    assert.strictEqual(v0Res.outputTokenAccount, altWritableAta);

    // 4. Versioned v0 tx declaring addressTableLookups WITHOUT meta.loadedAddresses fails closed
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSlot: async () => 250000090,
                getTransaction: async () => ({
                    version: 0,
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: {
                        signatures: [validSig],
                        message: {
                            header: { numRequiredSignatures: 1 },
                            staticAccountKeys: [solUser],
                            addressTableLookups: [{ accountKey: otherSigner, writableIndexes: [0], readonlyIndexes: [] }]
                        }
                    },
                    meta: {
                        err: null,
                        preTokenBalances: [],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    // 5. Malformed Base58 account key rejected
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSlot: async () => 250000090,
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    transaction: { signatures: [validSig], message: { accountKeys: [solUser, 'not-valid-base58!'] } },
                    meta: {
                        err: null,
                        preTokenBalances: [],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);

    // 6. Missing transaction envelope / omitted signatures field rejected fail-closed
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: baseQuote,
            userPublicKey: solUser,
            walletProvider: { signAndSendTransaction: async () => ({ signature: validSig }) },
            connection: {
                getSlot: async () => 250000090,
                getTransaction: async () => ({
                    slot: 250000100,
                    blockTime: nowSec,
                    meta: {
                        err: null,
                        preTokenBalances: [],
                        postTokenBalances: [{ accountIndex: 1, mint: solUsdcMint, owner: solUser, uiTokenAmount: { amount: '1000000', decimals: 6 } }]
                    }
                })
            },
            instructions: ix,
            expectedOutputMint: solUsdcMint,
            expectedOutputDecimals: 6,
            minimumAmountOutRaw: '900000'
        });
    }, (err: any) => err instanceof SourceSwapFailedError);
});
