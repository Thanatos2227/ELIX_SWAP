import test from 'node:test';
import assert from 'node:assert/strict';
import { AbiCoder, Interface } from 'ethers';
import {
    CANONICAL_NATIVE_ADDRESS,
    UNISWAP_UNIVERSAL_ROUTER_ABI,
    UNISWAP_V3_SWAP_ROUTER_ABI,
    QUICKSWAP_V3_ROUTER_ABI,
    ElisSimulationFailedError,
    SourceSwapFailedError
    } from '@elis/contracts';
import {
    DEXAggregator,
    ElisRouter,
    QuickSwapProvider,
    RouteArbitrator,
    RouteCapabilityFilter,
    RouteNormalizer,
    UniswapV3DexAdapter,
    UniswapV3Provider,
    CANONICAL_DEXES,
    resolvePoolTokenAddress
} from '@elis/routing';
import { EVMExecutionAdapter, ExecutionCoordinator } from '@elis/execution';
import { SimulationEngine } from '../packages/security/src/simulationEngine';
import type { DEXQuote, QuoteRequest, SwapRoute, Token } from '@elis/types';

const USER_ADDRESS = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
const WPOL_ADDRESS = '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270';
const USDC_POLYGON = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
const SWAP_ROUTER_01 = '0xE592427A0AEce92De3Edee1F18E0157C05861564';
const SWAP_ROUTER_02 = '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45';
const UNIVERSAL_ROUTER = '0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD';
const QUICKSWAP_ROUTER = '0xf5b509bB0909a69B1c207E495f687a596C168E12';

const POL_NATIVE: Token = {
    address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
    chainId: 'polygon',
    name: 'Polygon Ecosystem Token',
    symbol: 'POL',
    decimals: 18,
    isNative: true,
    wrappedAddress: WPOL_ADDRESS,
    priceUSD: 0.06,
    verificationTier: 'VERIFIED_CANONICAL'
};

const USDC_TOKEN: Token = {
    address: USDC_POLYGON,
    chainId: 'polygon',
    name: 'USD Coin',
    symbol: 'USDC',
    decimals: 6,
    priceUSD: 1.0,
    verificationTier: 'VERIFIED_CANONICAL'
};

const SWAP_ROUTER_IFACE = new Interface(UNISWAP_V3_SWAP_ROUTER_ABI);
const UNIVERSAL_IFACE = new Interface(UNISWAP_UNIVERSAL_ROUTER_ABI);
const QUICKSWAP_IFACE = new Interface(QUICKSWAP_V3_ROUTER_ABI);

test('Case 1 & 8: Live RPC quote strictly outranks higher stale SIMULATION fixture in RouteArbitrator & LIVE_EXECUTION rejects SIMULATION', async () => {
    const req: QuoteRequest = {
        sourceChainId: 'polygon',
        destinationChainId: 'polygon',
        tokenIn: POL_NATIVE,
        tokenOut: USDC_TOKEN,
        amountInRaw: '1000000000000000000',
        slippageTolerancePercent: 0.5,
        userWalletAddress: USER_ADDRESS
    };
    const now = Date.now();
    const uniLiveQuote: DEXQuote = {
        provider: 'UNISWAP_V3',
        providerName: 'Uniswap V3',
        chainId: 137,
        tokenIn: POL_NATIVE,
        tokenOut: USDC_TOKEN,
        amountIn: 10n ** 18n,
        amountOut: 60429n,
        minimumAmountOut: 60126n,
        feeAmount: 10n ** 14n,
        feeTierBps: 1,
        priceImpactPercent: 0.05,
        executionTarget: UNIVERSAL_ROUTER,
        approvalTarget: CANONICAL_NATIVE_ADDRESS,
        gasEstimate: 148660n,
        gasCostUSD: 0.02,
        quoteTimestamp: now,
        expiration: now + 15000,
        liquiditySource: 'LIVE_RPC'
    };
    const quickSimQuote: DEXQuote = {
        provider: 'QUICKSWAP',
        providerName: 'QuickSwap V3',
        chainId: 137,
        tokenIn: POL_NATIVE,
        tokenOut: USDC_TOKEN,
        amountIn: 10n ** 18n,
        amountOut: 99699n,
        minimumAmountOut: 99200n,
        feeAmount: 3n * 10n ** 15n,
        feeTierBps: 30,
        priceImpactPercent: 0.05,
        executionTarget: QUICKSWAP_ROUTER,
        approvalTarget: CANONICAL_NATIVE_ADDRESS,
        gasEstimate: 175000n,
        gasCostUSD: 0.04,
        quoteTimestamp: now,
        expiration: now + 15000,
        liquiditySource: 'SIMULATION'
    };

    const routes: SwapRoute[] = [
        {
            id: 'route-direct-quickswap-polygon',
            routeType: 'DIRECT',
            hops: [],
            dexQuote: quickSimQuote,
            gasCostUSD: 0.04,
            estimatedGasUnits: 175000n,
            execution: {
                to: QUICKSWAP_ROUTER,
                data: '0xbc6511880000000000000000',
                value: (10n ** 18n).toString(),
                chainId: 137,
                gasLimit: '175000',
                approvalTarget: CANONICAL_NATIVE_ADDRESS
            }
        },
        {
            id: 'route-direct-uniswap_v3-polygon',
            routeType: 'DIRECT',
            hops: [],
            dexQuote: uniLiveQuote,
            gasCostUSD: 0.02,
            estimatedGasUnits: 148660n,
            execution: {
                to: UNIVERSAL_ROUTER,
                data: '0x3593564c0000000000000000',
                value: (10n ** 18n).toString(),
                chainId: 137,
                gasLimit: '148660',
                approvalTarget: CANONICAL_NATIVE_ADDRESS
            }
        }
    ];

    const normalized = routes.map((r) => RouteNormalizer.normalize(r, req));
    const simModeArb = RouteArbitrator.arbitrate(normalized, req, { executionMode: 'SIMULATION' });
    assert.equal(simModeArb.selectedRoute?.sourceDex, 'UNISWAP_V3', 'LIVE_RPC must strictly outrank higher fake SIMULATION fixture');

    const quickNorm = normalized.find((n) => n.sourceDex === 'QUICKSWAP')!;
    const liveEval = RouteCapabilityFilter.evaluate(quickNorm, req, { executionMode: 'LIVE_EXECUTION' });
    assert.equal(liveEval.isExecutable, false);
    assert.ok(liveEval.unexecutableReason?.includes('LIVE_DEX_LIQUIDITY_UNAVAILABLE'));

    const uniNorm = normalized.find((n) => n.sourceDex === 'UNISWAP_V3')!;
    const uniLiveEval = RouteCapabilityFilter.evaluate(uniNorm, req, { executionMode: 'LIVE_EXECUTION' });
    assert.equal(uniLiveEval.isExecutable, true);
});

test('Case 2, 3, 4: Reproduces Too little received revert cleanly when stale SIMULATION minOut exceeds pool output; fresh LIVE_RPC passes pre-flight', async () => {
    const coordinator = new ExecutionCoordinator(new EVMExecutionAdapter());
    const uni = new UniswapV3Provider();
    const quoterIface = new Interface([
        'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)'
    ]);
    const coder = AbiCoder.defaultAbiCoder();

    // Live pool yields 60,429 raw USDC for 1 POL
    const liveRpcOutput = 60429n;
    const mockLiveProvider: any = {
        getBlockNumber: async () => 98725924,
        getBalance: async () => 10n * 10n ** 18n,
        getFeeData: async () => ({ maxFeePerGas: 30000000000n, maxPriorityFeePerGas: 1000000000n }),
        call: async (tx: { to?: string; data?: string; value?: bigint }) => {
            const target = (tx.to || '').toLowerCase();
            if (target === '0x61ffe014ba17989e743c5f6cb21bf9697530b21e') {
                return coder.encode(['uint256', 'uint160', 'uint32', 'uint256'], [liveRpcOutput, 1n, 0, 148660n]);
            }
            if (target === QUICKSWAP_ROUTER.toLowerCase() && tx.data) {
                const decoded = QUICKSWAP_IFACE.decodeFunctionData('exactInputSingle', tx.data);
                const minOut = BigInt(decoded[0].amountOutMinimum.toString());
                if (liveRpcOutput < minOut) {
                    const revertData = new Interface(['function Error(string)']).encodeFunctionData('Error', ['Too little received']);
                    const err: any = new Error('execution reverted: "Too little received"');
                    err.reason = 'Too little received';
                    err.data = revertData;
                    throw err;
                }
                return coder.encode(['uint256'], [liveRpcOutput]);
            }
            if (target === UNIVERSAL_ROUTER.toLowerCase()) {
                return '0x';
            }
            return '0x';
        }
    };

    // 1. Verify slippage math: 0.5% (50 bps) of 60429 = 60126 (single application, integer truncation)
    const liveQuote = await uni.getQuote({
        chainId: 137,
        tokenIn: POL_NATIVE,
        tokenOut: USDC_TOKEN,
        amountIn: 10n ** 18n,
        slippageToleranceBps: 50,
        provider: mockLiveProvider
    });
    assert.ok(liveQuote);
    assert.equal(liveQuote.liquiditySource, 'LIVE_RPC');
    assert.equal(liveQuote.amountOut, liveRpcOutput);
    assert.equal(liveQuote.minimumAmountOut, (liveRpcOutput * 9950n) / 10000n);
    assert.equal(liveQuote.minimumAmountOut, 60126n);
    assert.ok(quoterIface);

    // 2. Reproduce stale/simulated minOut = 99200 failing pre-flight simulation safely with SOURCE_SWAP_FAILED + ELIS_SIMULATION_FAILED
    const quick = new QuickSwapProvider();
    const staleExec = await quick.buildExecution({
        provider: 'QUICKSWAP',
        providerName: 'QuickSwap V3',
        chainId: 137,
        tokenIn: POL_NATIVE,
        tokenOut: USDC_TOKEN,
        amountIn: 10n ** 18n,
        amountOut: 99699n,
        minimumAmountOut: 99200n,
        feeAmount: 3n * 10n ** 15n,
        feeTierBps: 30,
        priceImpactPercent: 0.05,
        executionTarget: QUICKSWAP_ROUTER,
        approvalTarget: CANONICAL_NATIVE_ADDRESS,
        gasEstimate: 175000n,
        gasCostUSD: 0.04,
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 15000
    }, USER_ADDRESS, USER_ADDRESS);

    let sendInvokedOnRevert = false;
    const revertingSigner: any = {
        provider: mockLiveProvider,
        getAddress: async () => USER_ADDRESS,
        estimateGas: async () => 175000n,
        sendTransaction: async () => {
            sendInvokedOnRevert = true;
            return { hash: '0xdead', wait: async () => ({ status: 1 }) };
        }
    };

    const req: QuoteRequest = {
        sourceChainId: 'polygon',
        destinationChainId: 'polygon',
        tokenIn: POL_NATIVE,
        tokenOut: USDC_TOKEN,
        amountInRaw: (10n ** 18n).toString(),
        slippageTolerancePercent: 0.5,
        userWalletAddress: USER_ADDRESS,
        recipientAddress: USER_ADDRESS
    };

    await assert.rejects(async () => {
        await coordinator.executeTrade({
            userAddress: USER_ADDRESS,
            signer: revertingSigner,
            provider: mockLiveProvider,
            quote: {
                requestId: 'req-stale-poly',
                tradeType: 'EXACT_INPUT',
                request: req,
                amountInRaw: (10n ** 18n).toString(),
                amountInFormatted: '1',
                amountOutRaw: '99699',
                amountOutFormatted: '0.099699',
                minimumReceivedRaw: '99200',
                minimumReceivedFormatted: '0.0992',
                executionPrice: 0.099699,
                priceImpact: { percentage: 0.05 },
                protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
                effectiveExecutionScore: 95,
                quoteTimestamp: Date.now(),
                expiresAt: Date.now() + 15000,
                deadline: Math.floor(Date.now() / 1000) + 1200,
                freshnessSeconds: 15,
                executionTarget: QUICKSWAP_ROUTER,
                bestRoute: {
                    id: 'route-stale-quickswap',
                    routeType: 'DIRECT',
                    hops: [],
                    gasCostUSD: 0.04,
                    estimatedGasUnits: 175000n,
                    dexQuote: {
                        provider: 'QUICKSWAP',
                        providerName: 'QuickSwap V3',
                        chainId: 137,
                        tokenIn: POL_NATIVE,
                        tokenOut: USDC_TOKEN,
                        amountIn: 10n ** 18n,
                        amountOut: 99699n,
                        minimumAmountOut: 99200n,
                        feeAmount: 3n * 10n ** 15n,
                        feeTierBps: 30,
                        priceImpactPercent: 0.05,
                        executionTarget: QUICKSWAP_ROUTER,
                        approvalTarget: CANONICAL_NATIVE_ADDRESS,
                        gasEstimate: 175000n,
                        gasCostUSD: 0.04,
                        quoteTimestamp: Date.now(),
                        expiration: Date.now() + 15000
                    },
                    execution: staleExec
                },
                routes: []
            }
        });
    }, (err: any) => {
        assert.ok(err instanceof SourceSwapFailedError || err instanceof ElisSimulationFailedError || err?.code === 'SOURCE_SWAP_FAILED' || err?.code === 'ELIS_SIMULATION_FAILED');
        assert.ok(err.message.includes('ELIS_SIMULATION_FAILED'));
        assert.ok(err.message.includes('Too little received'));
        return true;
    });
    assert.equal(sendInvokedOnRevert, false, 'Wallet broadcast must NEVER occur when pre-flight eth_call reverts');

    // 3. Fresh LIVE_RPC quote passes pre-flight simulation and executes cleanly
    const freshExec = await uni.buildExecution(liveQuote, USER_ADDRESS, USER_ADDRESS);
    assert.equal(freshExec.to.toLowerCase(), UNIVERSAL_ROUTER.toLowerCase());
    assert.equal(freshExec.value, (10n ** 18n).toString());
    const decodedUniv = UNIVERSAL_IFACE.decodeFunctionData('execute(bytes,bytes[],uint256)', freshExec.data);
    assert.equal(decodedUniv[0], '0x0b00');

    let sendInvokedOnFresh = false;
    const passingSigner: any = {
        provider: mockLiveProvider,
        getAddress: async () => USER_ADDRESS,
        estimateGas: async () => 148660n,
        kmsSigner: { getSignerPolicy: () => ({ maxGasLimit: 500_000n }) },
        sendTransaction: async () => {
            sendInvokedOnFresh = true;
            return {
                hash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                wait: async () => ({
                    status: 1,
                    hash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                    transactionHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                    blockNumber: 98725925,
                    gasUsed: 135000n,
                    gasPrice: 30000000000n,
                    logs: [{
                        address: USDC_TOKEN.address,
                        topics: [
                            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                            '0x' + '0'.repeat(24) + UNIVERSAL_ROUTER.slice(2).toLowerCase(),
                            '0x' + '0'.repeat(24) + USER_ADDRESS.slice(2).toLowerCase()
                        ],
                        data: '0x' + BigInt(liveQuote.amountOut).toString(16).padStart(64, '0')
                    }]
                })
            };
        }
    };

    const receipt = await coordinator.executeTrade({
        userAddress: USER_ADDRESS,
        signer: passingSigner,
        provider: mockLiveProvider,
        quote: {
            requestId: 'req-live-poly',
            tradeType: 'EXACT_INPUT',
            request: req,
            amountInRaw: (10n ** 18n).toString(),
            amountInFormatted: '1',
            amountOutRaw: liveQuote.amountOut.toString(),
            amountOutFormatted: '0.060429',
            minimumReceivedRaw: liveQuote.minimumAmountOut.toString(),
            minimumReceivedFormatted: '0.060126',
            executionPrice: 0.060429,
            priceImpact: { percentage: 0.05 },
            protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
            effectiveExecutionScore: 99,
            quoteTimestamp: liveQuote.quoteTimestamp,
            expiresAt: liveQuote.expiration,
            deadline: Math.floor(liveQuote.expiration / 1000),
            freshnessSeconds: 15,
            executionTarget: freshExec.to,
            dexQuote: liveQuote,
            bestRoute: {
                id: 'route-direct-uniswap_v3-polygon',
                routeType: 'DIRECT',
                hops: [],
                dexQuote: liveQuote,
                execution: freshExec,
                gasCostUSD: 0.02,
                estimatedGasUnits: 148660n
            },
            routes: []
        }
    });
    assert.equal(sendInvokedOnFresh, true);
    assert.equal(receipt.status, 'COMPLETED');
});

test('Case 5, 6, 7: Polygon WPOL mapping, decimals (18->6), SwapRouter01 (0x414bf389) vs SwapRouter02 (0x04e45aaf) ABI, and EXACT_OUTPUT', async () => {
    assert.equal(resolvePoolTokenAddress(POL_NATIVE, 137).toLowerCase(), WPOL_ADDRESS.toLowerCase());
    assert.equal(resolvePoolTokenAddress(USDC_TOKEN, 137).toLowerCase(), USDC_POLYGON.toLowerCase());
    assert.equal(POL_NATIVE.decimals, 18);
    assert.equal(USDC_TOKEN.decimals, 6);

    // SwapRouter01 8-field selector check (0xE592427A0AEce92De3Edee1F18E0157C05861564)
    const polyDef = CANONICAL_DEXES.find((d) => d.dexId === 'polygon:uniswap-v3')!;
    assert.equal(polyDef.routerAddress.toLowerCase(), SWAP_ROUTER_01.toLowerCase());
    const uniAdapter = new UniswapV3DexAdapter(polyDef);
    const swapTx = await uniAdapter.buildSwapTransaction({
        dexId: 'uniswap_v3',
        dexIdentityKey: 'polygon:uniswap-v3',
        networkId: 'polygon',
        chainId: 137,
        protocol: 'UNISWAP_V3',
        taxonomy: 'CLMM',
        tokenIn: { ...POL_NATIVE, address: WPOL_ADDRESS, isNative: false },
        tokenOut: USDC_TOKEN,
        amountIn: 10n ** 18n,
        amountOut: 60429n,
        minimumAmountOut: 60126n,
        feeTierBps: 1,
        priceImpactPercent: 0.05,
        routerAddress: SWAP_ROUTER_01,
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 15000,
        liquiditySource: 'LIVE_RPC'
    } as any, USER_ADDRESS, USER_ADDRESS);
    assert.ok(swapTx.calldata.startsWith('0x414bf389'));
    const decoded01 = SWAP_ROUTER_IFACE.decodeFunctionData(
        'exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))',
        swapTx.calldata
    );
    assert.equal(decoded01[0][0].toLowerCase(), WPOL_ADDRESS.toLowerCase());
    assert.equal(decoded01[0][1].toLowerCase(), USDC_POLYGON.toLowerCase());
    assert.equal(decoded01[0][2], 100n);
    assert.equal(decoded01[0][3].toLowerCase(), USER_ADDRESS.toLowerCase());
    assert.equal(decoded01[0][5], 10n ** 18n);
    assert.equal(decoded01[0][6], 60126n);
    assert.equal(decoded01[0][7], 0n);

    // SwapRouter02 ERC20->ERC20 check on Polygon (0x68b3... -> 0x04e45aaf) & EXACT_OUTPUT
    const uni = new UniswapV3Provider();
    const wpolErc20: Token = { ...POL_NATIVE, address: WPOL_ADDRESS, isNative: false, symbol: 'WPOL' };
    const ercQuote = await uni.getQuote({ chainId: 137, tokenIn: wpolErc20, tokenOut: USDC_TOKEN, amountIn: 10n ** 18n, slippageToleranceBps: 50 });
    assert.ok(ercQuote);
    const ercExec = await uni.buildExecution(ercQuote, USER_ADDRESS, USER_ADDRESS);
    assert.equal(ercExec.to.toLowerCase(), SWAP_ROUTER_02.toLowerCase());
    assert.ok(ercExec.data.startsWith('0x04e45aaf'));

    const exactOutQuote = await uni.getQuote({
        chainId: 137,
        tokenIn: POL_NATIVE,
        tokenOut: USDC_TOKEN,
        amountIn: 0n,
        amountOut: 100000n,
        tradeType: 'EXACT_OUTPUT',
        slippageToleranceBps: 50
    });
    assert.ok(exactOutQuote);
    assert.equal(exactOutQuote.tradeType, 'EXACT_OUTPUT');
    const exactOutExec = await uni.buildExecution(exactOutQuote, USER_ADDRESS, USER_ADDRESS);
    assert.equal(exactOutExec.to.toLowerCase(), UNIVERSAL_ROUTER.toLowerCase());
    const decodedExactOut = UNIVERSAL_IFACE.decodeFunctionData('execute(bytes,bytes[],uint256)', exactOutExec.data);
    assert.equal(decodedExactOut[0], '0x0b010c');
});

test('ElisRouter.simulationPreview forwards msg.value for native POL->USDC simulation & SimulationEngine remains unaffected', async () => {
    let seenValue: bigint | undefined;
    const captureAgg = new DEXAggregator([new UniswapV3Provider()]);
    const simEngine = new SimulationEngine();
    const spySim = {
        simulateSwap: async (p: any) => {
            seenValue = p.valueWei ? BigInt(p.valueWei) : 0n;
            return simEngine.simulateSwap(p);
        }
    } as any;
    const router = new ElisRouter(captureAgg, undefined, undefined, spySim);
    const q = await router.getQuote({
        sourceChainId: 'polygon',
        destinationChainId: 'polygon',
        tokenIn: POL_NATIVE,
        tokenOut: USDC_TOKEN,
        amountInRaw: '1000000000000000000',
        slippageTolerancePercent: 0.5,
        userWalletAddress: USER_ADDRESS
    });
    assert.equal(seenValue, 1000000000000000000n);
    assert.ok(q.executableTransaction);
});
