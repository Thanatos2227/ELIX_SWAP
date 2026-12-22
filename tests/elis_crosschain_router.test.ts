import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, ZeroAddress } from 'ethers';
import { ACROSS_SPOKE_POOLS, ACROSS_SPOKE_POOL_ABI, STARGATE_V2_ROUTERS, DEBRIDGE_DLN_SOURCE, getUniswapV3Router, getPermit2Address } from '../packages/contracts/src';
import { ExecutionStateMachine, ExecutionCoordinator } from '../packages/execution/src';
import { defaultElisRouter } from '../packages/routing/src';
import { DEFAULT_TOKENS } from '../packages/tokens/src';
import { SignerRequiredError } from '../packages/contracts/src/errors';

const LIVE_INTEGRATION_ENABLED = process.env.ELIS_LIVE_INTEGRATION_TESTS === '1' || process.env.LIVE_RPC_TESTS === '1';

function createTestOnlyRouterExecutableQuote(user: string) {
    const tokenIn = DEFAULT_TOKENS.find((t) => t.chainId === 'polygon' && t.symbol === 'USDC')!;
    const tokenOut = DEFAULT_TOKENS.find((t) => t.chainId === 'arbitrum' && t.symbol === 'USDC')!;
    const iface = new Interface(ACROSS_SPOKE_POOL_ABI);
    const nowSec = Math.floor(Date.now() / 1000);
    const calldata = iface.encodeFunctionData('depositV3', [
        user,
        user,
        tokenIn.address,
        tokenOut.address,
        100000000n,
        99500000n,
        42161n,
        ZeroAddress,
        nowSec,
        nowSec + 1800,
        0,
        '0x'
    ]);
    const crossChainQuote: any = {
        provider: 'ACROSS',
        providerName: 'Across Protocol V3',
        sourceChainId: 'polygon',
        destinationChainId: 'arbitrum',
        sourceToken: tokenIn,
        destinationToken: tokenOut,
        sourceAmountRaw: '100000000',
        destinationAmountRaw: '99900000',
        minDestinationAmountRaw: '99500000',
        bridgeFeeUSD: 0.1,
        relayerFee: '0.05%',
        gasEstimateUSD: 0.5,
        recipient: user,
        expiration: Date.now() + 300000,
        routeIdentifier: 'across-pol-arb-test-fixture',
        executionTarget: ACROSS_SPOKE_POOLS[137],
        approvalTarget: ACROSS_SPOKE_POOLS[137],
        calldata,
        valueWei: '0',
        estimatedDurationSeconds: 45,
        isExecutable: true,
        rawQuote: { isTestFixture: true }
    };
    const route: any = {
        id: 'route-pol-arb-deterministic',
        routeType: 'CROSS_CHAIN',
        hops: [],
        estimatedGasUnits: 150000n,
        dexKey: 'ACROSS_V3',
        dexName: 'Across V3',
        path: [tokenIn, tokenOut],
        pools: [],
        amountInRaw: '100000000',
        amountInFormatted: '100 USDC',
        amountOutRaw: '99900000',
        amountOutFormatted: '99.9 USDC',
        priceImpact: { percentage: 0.1, priceImpactUSD: 0.1, severity: 'LOW' },
        gasCostUSD: 0.5,
        effectiveExecutionScore: 98,
        crossChainQuote
    };
    return {
        requestId: 'quote-pol-arb-deterministic',
        request: {
            sourceChainId: 'polygon',
            destinationChainId: 'arbitrum',
            tokenIn,
            tokenOut,
            amountInRaw: '100000000',
            slippageTolerancePercent: 0.5,
            userWalletAddress: user,
            recipientAddress: user
        },
        tradeType: 'EXACT_INPUT' as const,
        routes: [route],
        bestRoute: route,
        amountInRaw: '100000000',
        amountInFormatted: '100',
        amountOutRaw: '99900000',
        amountOutFormatted: '99.9',
        minimumReceivedRaw: '99500000',
        minimumReceivedFormatted: '99.5',
        executionPrice: 0.999,
        priceImpact: { percentage: 0.1, priceImpactUSD: 0.1, severity: 'LOW' as const },
        protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        swapFee: { feeBps: 10, feeAmountRaw: '100000', feeAmountFormatted: '0.1', feeUSD: 0.1 },
        effectiveExecutionScore: 98,
        quoteTimestamp: Date.now(),
        expiresAt: Date.now() + 60000,
        deadline: Date.now() + 1200000,
        freshnessSeconds: 15,
        intent: {
            orderId: `intent-router-det-${Date.now()}`,
            sourceChainId: 'polygon',
            destinationChainId: 'arbitrum',
            sourceToken: tokenIn,
            destinationToken: tokenOut,
            sourceAmountRaw: '100000000',
            minDestinationAmountRaw: '99500000',
            recipient: user,
            deadline: Math.floor(Date.now() / 1000) + 3600,
            nonce: Date.now(),
            solverId: 'ACROSS',
            status: 'CREATED' as const,
            createdAt: Date.now()
        }
    };
}
test('Elis Cross-Chain Router: Canonical Protocol Registrations Validation', () => {
    assert.ok(ACROSS_SPOKE_POOLS[1]);
    assert.ok(ACROSS_SPOKE_POOLS[137]);
    assert.ok(ACROSS_SPOKE_POOLS[8453]);
    assert.ok(ACROSS_SPOKE_POOLS[42161]);
    assert.ok(ACROSS_SPOKE_POOLS[10]);
    assert.ok(STARGATE_V2_ROUTERS[1]);
    assert.ok(STARGATE_V2_ROUTERS[42161]);
    assert.ok(DEBRIDGE_DLN_SOURCE[1]);
    assert.equal(getPermit2Address(1), '0x000000000022D473030F116dDEE9F6B43aC78BA3');
    assert.equal(getPermit2Address(8453), '0x000000000022D473030F116dDEE9F6B43aC78BA3');
    assert.equal(getUniswapV3Router(1), '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45');
    assert.equal(getUniswapV3Router(42161), '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45');
});
test('Elis Cross-Chain Router: End-to-End Cross-Chain Quote & Routing', async () => {
    const tokenIn = DEFAULT_TOKENS.find((t) => t.chainId === 'polygon' && t.symbol === 'USDT')!;
    const tokenOut = DEFAULT_TOKENS.find((t) => t.chainId === 'ethereum' && t.symbol === 'USDT')!;
    const user = '0xd2206B1A832104F5E6cEBebBf1C2920fDba4Af88';
    assert.ok(tokenIn);
    assert.ok(tokenOut);
    const quote = await defaultElisRouter.getQuote({
        sourceChainId: 'polygon',
        destinationChainId: 'ethereum',
        tokenIn,
        tokenOut,
        amountInRaw: '100000000',
        recipient: user,
        slippageTolerancePercent: 0.5
    });
    assert.ok(quote);
    assert.equal(quote.bestRoute.routeType, 'CROSS_CHAIN');
    assert.ok(quote.intent);
    assert.equal(quote.intent.recipient, user);
    assert.ok(quote.bestRoute.crossChainQuote);
});
test('Elis Cross-Chain Router: Signer Requirement Enforcement', async (t) => {
    if (!LIVE_INTEGRATION_ENABLED) {
        t.skip('SKIPPED — EXTERNAL SERVICE UNAVAILABLE: Live cross-chain quote generation requires ELIS_LIVE_INTEGRATION_TESTS=1 (deterministic test runs below)');
        return;
    }
    const tokenIn = DEFAULT_TOKENS.find((t) => t.chainId === 'polygon' && t.symbol === 'USDC')!;
    const tokenOut = DEFAULT_TOKENS.find((t) => t.chainId === 'arbitrum' && t.symbol === 'USDC')!;
    const user = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
    assert.ok(tokenIn);
    assert.ok(tokenOut);
    const quote = await defaultElisRouter.getQuote({
        sourceChainId: 'polygon',
        destinationChainId: 'arbitrum',
        tokenIn,
        tokenOut,
        amountInRaw: '100000000',
        recipient: user,
        slippageTolerancePercent: 0.5
    });
    assert.ok(quote);
    assert.equal(quote.bestRoute.routeType, 'CROSS_CHAIN');
    const stateMachine = new ExecutionStateMachine();
    const coordinator = new ExecutionCoordinator();
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            quote,
            userAddress: user,
            stateMachine
        });
    }, (err: unknown) => {
        assert.ok(err instanceof SignerRequiredError);
        return true;
    });
});
test('Elis Cross-Chain Router: Mock Signer Execution Flow', async (t) => {
    if (!LIVE_INTEGRATION_ENABLED) {
        t.skip('SKIPPED — EXTERNAL SERVICE UNAVAILABLE: Live cross-chain quote generation requires ELIS_LIVE_INTEGRATION_TESTS=1 (deterministic test runs below)');
        return;
    }
    const tokenIn = DEFAULT_TOKENS.find((t) => t.chainId === 'polygon' && t.symbol === 'USDC')!;
    const tokenOut = DEFAULT_TOKENS.find((t) => t.chainId === 'arbitrum' && t.symbol === 'USDC')!;
    const user = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
    const quote = await defaultElisRouter.getQuote({
        sourceChainId: 'polygon',
        destinationChainId: 'arbitrum',
        tokenIn,
        tokenOut,
        amountInRaw: '100000000',
        recipient: user,
        slippageTolerancePercent: 0.5
    });
    const stateMachine = new ExecutionStateMachine();
    const stepStatuses: string[] = [];
    stateMachine.subscribe((status) => {
        stepStatuses.push(status);
    });
    const mockSigner = {
        getAddress: async () => user,
        estimateGas: async () => 150000n,
        sendTransaction: async (_tx: any) => ({
            hash: '0xabc1230000000000000000000000000000000000000000000000000000000001',
            wait: async () => ({
                status: 1,
                hash: '0xabc1230000000000000000000000000000000000000000000000000000000001',
                blockNumber: 12345678,
                gasUsed: BigInt(150000),
                gasPrice: BigInt(30000000000)
            })
        }),
        provider: {
            call: async () => '0x0000000000000000000000000000000000000000000000000000000005f5e100',
            estimateGas: async () => BigInt(150000),
            getFeeData: async () => ({ gasPrice: BigInt(30000000000) }),
            getTransactionReceipt: async (hash: string) => ({
                status: 1,
                hash,
                blockNumber: 12345678,
                gasUsed: BigInt(150000),
                gasPrice: BigInt(30000000000)
            })
        }
    } as any;
    const coordinator = new ExecutionCoordinator();
    const receipt = await coordinator.executeTrade({
        quote,
        userAddress: user,
        signer: mockSigner,
        stateMachine,
        skipDestinationWait: true,
        maxGasCeiling: 1000000n
    });
    assert.ok(receipt);
    assert.equal(receipt.status, 'BRIDGE_IN_FLIGHT');
    assert.equal(receipt.sourceChain.id, 'polygon');
    assert.equal(receipt.destChain?.id, 'arbitrum');
    assert.ok(receipt.txHash.startsWith('0x'));
    assert.ok(receipt.bridgeDetails);
    assert.ok(stepStatuses.includes('BRIDGE_IN_FLIGHT') || stepStatuses.includes('SUBMITTED'));
});
test('Elis Cross-Chain Router: Direct Unsupported Pair Fails Closed on Micro-Dust', async () => {
    const tokenIn = DEFAULT_TOKENS.find((t) => t.chainId === 'polygon' && t.isNative)!;
    const tokenOut = DEFAULT_TOKENS.find((t) => t.chainId === 'arbitrum' && t.symbol === 'USDT')!;
    const user = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
    await assert.rejects(async () => {
        await defaultElisRouter.getQuote({
            sourceChainId: 'polygon',
            destinationChainId: 'arbitrum',
            tokenIn,
            tokenOut,
            amountInRaw: '1000000000000000000',
            recipient: user,
            slippageTolerancePercent: 0.5
        });
    }, /CROSS_CHAIN_QUOTE_UNAVAILABLE|No valid cross-chain bridge quote available/);
});
test('Elis Cross-Chain Router: POL (Polygon) -> USDC (Arbitrum) Multi-Hop Swap + Bridge Routing', async () => {
    const polToken = DEFAULT_TOKENS.find((t) => t.chainId === 'polygon' && (t.symbol === 'POL' || t.isNative))!;
    const usdcToken = DEFAULT_TOKENS.find((t) => t.chainId === 'arbitrum' && t.symbol === 'USDC')!;
    const user = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
    assert.ok(polToken, 'POL token must exist on Polygon');
    assert.ok(usdcToken, 'USDC token must exist on Arbitrum');
    const quote = await defaultElisRouter.getQuote({
        sourceChainId: 'polygon',
        destinationChainId: 'arbitrum',
        tokenIn: polToken,
        tokenOut: usdcToken,
        amountInRaw: '100000000000000000000',
        recipient: user,
        slippageTolerancePercent: 0.5
    });
    assert.ok(quote, 'Quote must be returned for 100 POL -> USDC (Arbitrum)');
    assert.equal(quote.bestRoute.routeType, 'CROSS_CHAIN');
    assert.ok(quote.bestRoute.bridgeStep, 'Route must have bridgeStep');
    assert.ok(quote.bestRoute.hops.length >= 1, 'Route must have at least 1 hop (Source DEX Swap)');
    assert.equal(quote.request.tokenIn.symbol, 'POL');
    assert.equal(quote.request.tokenOut.symbol, 'USDC');
    const outAmountNum = parseFloat(quote.amountOutFormatted.replace(/,/g, ''));
    assert.ok(outAmountNum > 5.0 && outAmountNum < 15.0, `Expected ~9.7 USDC for 100 POL, got ${outAmountNum}`);
    assert.ok(BigInt(quote.amountOutRaw) > 0n);
    assert.ok(BigInt(quote.minimumReceivedRaw) > 0n);
    assert.ok(BigInt(quote.minimumReceivedRaw) <= BigInt(quote.amountOutRaw));
});
test('Elis Cross-Chain Router (Deterministic Fixture): Signer Requirement Enforcement', async () => {
    const user = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
    const quote = createTestOnlyRouterExecutableQuote(user);
    const stateMachine = new ExecutionStateMachine();
    const coordinator = new ExecutionCoordinator();
    await assert.rejects(async () => {
        await coordinator.executeTrade({
            quote,
            userAddress: user,
            stateMachine
        });
    }, (err: unknown) => {
        assert.ok(err instanceof SignerRequiredError);
        return true;
    });
});
test('Elis Cross-Chain Router (Deterministic Fixture): Controlled Test Signer Execution Flow', async () => {
    const user = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
    const quote = createTestOnlyRouterExecutableQuote(user);
    const stateMachine = new ExecutionStateMachine();
    const stepStatuses: string[] = [];
    stateMachine.subscribe((status) => {
        stepStatuses.push(status);
    });
    const testSigner = {
        getAddress: async () => user,
        estimateGas: async () => 150000n,
        sendTransaction: async () => ({
            hash: '0xabc1230000000000000000000000000000000000000000000000000000000001',
            wait: async () => ({
                status: 1,
                hash: '0xabc1230000000000000000000000000000000000000000000000000000000001',
                blockNumber: 12345678,
                gasUsed: BigInt(150000),
                gasPrice: BigInt(30000000000)
            })
        }),
        provider: {
            call: async () => '0x0000000000000000000000000000000000000000000000000000000005f5e100',
            estimateGas: async () => BigInt(150000),
            getFeeData: async () => ({ gasPrice: BigInt(30000000000) }),
            getTransactionReceipt: async (hash: string) => ({
                status: 1,
                hash,
                blockNumber: 12345678,
                gasUsed: BigInt(150000),
                gasPrice: BigInt(30000000000)
            })
        }
    } as any;
    const coordinator = new ExecutionCoordinator();
    const receipt = await coordinator.executeTrade({
        quote,
        userAddress: user,
        signer: testSigner,
        stateMachine,
        skipDestinationWait: true,
        maxGasCeiling: 1000000n
    });
    assert.ok(receipt);
    assert.equal(receipt.status, 'BRIDGE_IN_FLIGHT');
    assert.equal(receipt.sourceChain.id, 'polygon');
    assert.equal(receipt.destChain?.id, 'arbitrum');
    assert.ok(receipt.txHash.startsWith('0x'));
    assert.ok(receipt.bridgeDetails);
    assert.ok(stepStatuses.includes('BRIDGE_IN_FLIGHT') || stepStatuses.includes('SUBMITTED'));
});
