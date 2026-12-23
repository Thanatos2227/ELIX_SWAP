import test from 'node:test';
import assert from 'node:assert/strict';
import { AbiCoder, Interface } from 'ethers';
import {
    PERMIT2_CANONICAL_ADDRESS,
    UNISWAP_UNIVERSAL_ROUTER_ABI,
    UNISWAP_V3_SWAP_ROUTER_ABI,
    ElisApprovalTargetMismatchError,
    getUniswapUniversalRouter,
    getUniswapV3Router
} from '../packages/contracts/src';
import { defaultChainRegistry, ELIS_AUTHORITATIVE_NETWORKS } from '../packages/chains/src';
import {
    UniswapV3Provider,
    ElisRouter,
    UniswapV3DexAdapter,
    CANONICAL_DEXES,
    WRAPPED_NATIVE_ADDRESSES
} from '../packages/routing/src';
import { EVMExecutionAdapter, SolanaExecutionAdapter } from '../packages/execution/src';
import type { QuoteResponse, Token } from '../packages/types/src';

const TEST_USER = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
const SWAP_ROUTER_02_ABI = new Interface(UNISWAP_V3_SWAP_ROUTER_ABI);
const UNIVERSAL_ROUTER_IFACE = new Interface(UNISWAP_UNIVERSAL_ROUTER_ABI);

const TOKEN_USDC_ETH: Token = {
    address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    chainId: 'ethereum',
    name: 'USD Coin',
    symbol: 'USDC',
    decimals: 6,
    priceUSD: 1.0,
    verificationTier: 'VERIFIED_CANONICAL'
};

const TOKEN_ETH_NATIVE: Token = {
    address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
    chainId: 'ethereum',
    name: 'Ether',
    symbol: 'ETH',
    decimals: 18,
    priceUSD: 2450.0,
    isNative: true,
    wrappedAddress: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    verificationTier: 'VERIFIED_CANONICAL'
};

test('Fix 1 (BSC 56): removes false UniversalRouter entry, enforces supportsEIP1559=false, and unwraps BNB via SwapRouter02 multicall', async () => {
    assert.equal(getUniswapUniversalRouter(56), undefined);
    const bnbChain = defaultChainRegistry.getChain('bnb');
    assert.ok(bnbChain);
    assert.equal(bnbChain.capabilities.supportsEIP1559, false);

    const provider = new UniswapV3Provider();
    const cake: Token = {
        address: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',
        chainId: 'bsc',
        name: 'PancakeSwap',
        symbol: 'CAKE',
        decimals: 18,
        priceUSD: 2.5,
        verificationTier: 'VERIFIED_CANONICAL'
    };
    const nativeBnb: Token = {
        address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
        chainId: 'bsc',
        name: 'BNB',
        symbol: 'BNB',
        decimals: 18,
        priceUSD: 600,
        isNative: true,
        wrappedAddress: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
        verificationTier: 'VERIFIED_CANONICAL'
    };
    const quote = await provider.getQuote({
        chainId: 56,
        tokenIn: cake,
        tokenOut: nativeBnb,
        amountIn: 10n * 10n ** 18n,
        slippageToleranceBps: 50
    });
    assert.ok(quote);
    const exec = await provider.buildExecution(quote, TEST_USER, TEST_USER);
    const expectedRouter = getUniswapV3Router(56);
    assert.equal(exec.to.toLowerCase(), expectedRouter.toLowerCase());
    assert.equal(exec.approvalTarget?.toLowerCase(), expectedRouter.toLowerCase());
    assert.equal(exec.value, '0');
    assert.ok(exec.data.startsWith('0xac9650d8'), 'Must use SwapRouter02 multicall(bytes[]) to unwrap WBNB');
    const decodedMulticall = SWAP_ROUTER_02_ABI.decodeFunctionData('multicall(bytes[])', exec.data);
    assert.equal(decodedMulticall[0].length, 2);
    const unwrapDecoded = SWAP_ROUTER_02_ABI.decodeFunctionData('unwrapWETH9(uint256,address)', decodedMulticall[0][1]);
    assert.equal(unwrapDecoded[1].toLowerCase(), TEST_USER.toLowerCase());
});

test('Fix 2 (Avalanche 43114): recognizes Avalanche SwapRouter02 (0xbb00FF...) and encodes 7-param exactInputSingle', async () => {
    const provider = new UniswapV3Provider();
    const wavax: Token = {
        address: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7',
        chainId: 'avalanche',
        name: 'Wrapped AVAX',
        symbol: 'WAVAX',
        decimals: 18,
        priceUSD: 35,
        verificationTier: 'VERIFIED_CANONICAL'
    };
    const usdcAvax: Token = {
        address: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
        chainId: 'avalanche',
        name: 'USD Coin',
        symbol: 'USDC',
        decimals: 6,
        priceUSD: 1,
        verificationTier: 'VERIFIED_CANONICAL'
    };
    const quote = await provider.getQuote({
        chainId: 43114,
        tokenIn: wavax,
        tokenOut: usdcAvax,
        amountIn: 5n * 10n ** 18n,
        slippageToleranceBps: 50
    });
    assert.ok(quote);
    const exec = await provider.buildExecution(quote, TEST_USER, TEST_USER);
    assert.equal(exec.to.toLowerCase(), '0xbb00ff08d01d300023c629e8ffffcb65a5a578ce');
    assert.ok(exec.data.startsWith('0x04e45aaf'), 'Avalanche SwapRouter02 must encode 7-field exactInputSingle (0x04e45aaf)');
});

test('Fix 3 (Polygon 137 UniswapV3DexAdapter): encodes 8-param SwapRouter01 calldata matching router 0xE592...', async () => {
    const polyUniDef = CANONICAL_DEXES.find((d) => d.dexId === 'polygon:uniswap-v3');
    assert.ok(polyUniDef);
    const adapter = new UniswapV3DexAdapter(polyUniDef);
    const quote = {
        dexId: 'uniswap_v3',
        dexIdentityKey: 'polygon:uniswap-v3',
        networkId: 'polygon',
        chainId: 137,
        protocol: 'UNISWAP_V3' as const,
        taxonomy: 'CLMM' as const,
        tokenIn: {
            address: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
            symbol: 'WPOL',
            name: 'Wrapped POL',
            decimals: 18,
            chainId: 'polygon'
        },
        tokenOut: {
            address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
            symbol: 'USDC',
            name: 'USD Coin',
            decimals: 6,
            chainId: 'polygon'
        },
        amountIn: 10n ** 18n,
        amountOut: 500000n,
        minimumAmountOut: 495000n,
        feeTierBps: 30,
        priceImpactPercent: 0.05,
        routerAddress: polyUniDef.routerAddress,
        quoteTimestamp: Date.now(),
        expiration: Date.now() + 15000,
        liquiditySource: 'SIMULATION' as const
    };
    const exec = await adapter.buildSwapTransaction(quote as any, TEST_USER, TEST_USER);
    assert.equal(exec.router.toLowerCase(), '0xe592427a0aece92de3edee1f18e0157c05861564');
    assert.ok(exec.calldata.startsWith('0x414bf389'), 'Polygon SwapRouter01 must encode 8-field exactInputSingle (0x414bf389)');

    const ethUniDef = CANONICAL_DEXES.find((d) => d.dexId === 'ethereum:uniswap-v3')!;
    const ethAdapter = new UniswapV3DexAdapter(ethUniDef);
    const ethExec = await ethAdapter.buildSwapTransaction({ ...quote, networkId: 'ethereum', chainId: 1, routerAddress: ethUniDef.routerAddress } as any, TEST_USER, TEST_USER);
    assert.ok(ethExec.calldata.startsWith('0x04e45aaf'), 'Ethereum SwapRouter02 must continue encoding 7-field selector');
});

test('Fix 4 (ERC-20 -> Native Permit2): resolves Permit2 approvalTarget and approves both ERC-20->Permit2 and Permit2->UniversalRouter', async () => {
    const provider = new UniswapV3Provider();
    const quote = await provider.getQuote({
        chainId: 1,
        tokenIn: TOKEN_USDC_ETH,
        tokenOut: TOKEN_ETH_NATIVE,
        amountIn: 1000n * 10n ** 6n,
        slippageToleranceBps: 50
    });
    assert.ok(quote);
    assert.equal(quote.approvalTarget.toLowerCase(), PERMIT2_CANONICAL_ADDRESS.toLowerCase());
    const exec = await provider.buildExecution(quote, TEST_USER, TEST_USER);
    assert.equal(exec.to.toLowerCase(), getUniswapUniversalRouter(1)!.toLowerCase());
    assert.equal(exec.approvalTarget?.toLowerCase(), PERMIT2_CANONICAL_ADDRESS.toLowerCase());

    const txTargets: string[] = [];
    const erc20ApproveSelector = '0x095ea7b3';
    const permit2ApproveSelector = new Interface(['function approve(address token, address spender, uint160 amount, uint48 expiration)']).getFunction('approve')!.selector;
    const erc20AllowanceSelector = '0xdd62ed3e';
    const permit2AllowanceSelector = new Interface(['function allowance(address user, address token, address spender) view returns (uint160, uint48, uint48)']).getFunction('allowance')!.selector;
    const balanceOfSelector = '0x70a08231';

    let erc20Approved = false;
    let permit2Approved = false;
    const coder = AbiCoder.defaultAbiCoder();

    const mockProvider = {
        call: async (tx: { to?: string; data?: string }) => {
            const target = (tx.to || '').toLowerCase();
            const data = tx.data || '0x';
            if (target === TOKEN_USDC_ETH.address.toLowerCase() && data.startsWith(balanceOfSelector)) {
                return coder.encode(['uint256'], [10000n * 10n ** 6n]);
            }
            if (target === TOKEN_USDC_ETH.address.toLowerCase() && data.startsWith(erc20AllowanceSelector)) {
                return coder.encode(['uint256'], [erc20Approved ? 1000n * 10n ** 6n : 0n]);
            }
            if (target === PERMIT2_CANONICAL_ADDRESS.toLowerCase() && data.startsWith(permit2AllowanceSelector)) {
                const exp = Math.floor(Date.now() / 1000) + 3600;
                return coder.encode(['uint160', 'uint48', 'uint48'], [permit2Approved ? 1000n * 10n ** 6n : 0n, permit2Approved ? exp : 0, 0]);
            }
            return '0x';
        },
        estimateGas: async () => 180000n,
        getFeeData: async () => ({ maxFeePerGas: 30000000000n, maxPriorityFeePerGas: 1000000000n }),
        getBalance: async () => 10n ** 18n,
        getBlockNumber: async () => 1,
        getTransactionCount: async () => 0,
        getTransaction: async (hash: string) => ({ hash, blockNumber: 1 }),
        getTransactionReceipt: async (hash: string) => ({
            status: 1,
            hash,
            blockNumber: 1,
            gasUsed: 50000n,
            gasPrice: 30000000000n,
            logs: []
        })
    };

    const mockSigner = {
        provider: mockProvider,
        getAddress: async () => TEST_USER,
        kmsSigner: { getSignerPolicy: () => ({ maxGasLimit: 500_000n }) },
        sendTransaction: async (tx: { to?: string; data?: string }) => {
            const target = (tx.to || '').toLowerCase();
            const data = tx.data || '0x';
            txTargets.push(`${target}:${data.slice(0, 10)}`);
            if (target === TOKEN_USDC_ETH.address.toLowerCase() && data.startsWith(erc20ApproveSelector)) {
                erc20Approved = true;
            }
            if (target === PERMIT2_CANONICAL_ADDRESS.toLowerCase() && data.startsWith(permit2ApproveSelector)) {
                permit2Approved = true;
            }
            return {
                hash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                wait: async () => ({ status: 1, blockNumber: 1, gasUsed: 50000n, gasPrice: 30000000000n })
            };
        }
    } as any;

    const evmAdapter = new EVMExecutionAdapter();
    const quoteResp: QuoteResponse = {
        requestId: 'req-permit2-test',
        tradeType: 'EXACT_INPUT',
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'ethereum',
            tokenIn: TOKEN_USDC_ETH,
            tokenOut: TOKEN_ETH_NATIVE,
            amountInRaw: (1000n * 10n ** 6n).toString(),
            slippageTolerancePercent: 0.5,
            userWalletAddress: TEST_USER
        },
        amountInRaw: (1000n * 10n ** 6n).toString(),
        amountInFormatted: '1000',
        amountOutRaw: quote.amountOut.toString(),
        amountOutFormatted: '0.4',
        minimumReceivedRaw: quote.minimumAmountOut.toString(),
        minimumReceivedFormatted: '0.398',
        executionPrice: 0.0004,
        priceImpact: { percentage: 0.05 },
        protocolFee: { feeBps: 0, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        effectiveExecutionScore: 100,
        quoteTimestamp: quote.quoteTimestamp,
        expiresAt: quote.expiration,
        deadline: Math.floor(quote.expiration / 1000),
        freshnessSeconds: 15,
        executionTarget: exec.to,
        dexQuote: quote,
        routes: [{ id: 'r1', routeType: 'DIRECT', hops: [], gasCostUSD: 1, estimatedGasUnits: 185000n, dexQuote: quote, execution: exec }],
        bestRoute: { id: 'r1', routeType: 'DIRECT', hops: [], gasCostUSD: 1, estimatedGasUnits: 185000n, dexQuote: quote, execution: exec }
    };

    const result = await evmAdapter.executeSwap({ quote: quoteResp, userAddress: TEST_USER, signer: mockSigner });
    assert.equal(result.isSuccess, true);
    assert.equal(txTargets[0], `${TOKEN_USDC_ETH.address.toLowerCase()}:${erc20ApproveSelector}`);
    assert.equal(txTargets[1], `${PERMIT2_CANONICAL_ADDRESS.toLowerCase()}:${permit2ApproveSelector}`);
    assert.equal(txTargets[2], `${getUniswapUniversalRouter(1)!.toLowerCase()}:0x3593564c`);

    // Negative check: non-Permit2 arbitrary approvalTarget still throws ElisApprovalTargetMismatchError against UniversalRouter
    const badExec = { ...exec, approvalTarget: '0x6543210987654321098765432109876543210987' };
    await assert.rejects(async () => {
        await evmAdapter.executeSwap({
            quote: { ...quoteResp, bestRoute: { ...quoteResp.bestRoute, execution: badExec }, routes: [{ ...quoteResp.bestRoute, execution: badExec }] },
            userAddress: TEST_USER,
            signer: mockSigner
        });
    }, (err: any) => err instanceof ElisApprovalTargetMismatchError);
});

test('Fix 5 (EXACT_OUTPUT): quotes EXACT_OUTPUT and encodes reversed UniversalRouter path + SwapRouter02 exactOutputSingle', async () => {
    const provider = new UniswapV3Provider();
    const targetOut = 2000n * 10n ** 6n;
    const exactOutQuote = await provider.getQuote({
        chainId: 1,
        tokenIn: TOKEN_ETH_NATIVE,
        tokenOut: TOKEN_USDC_ETH,
        amountIn: 0n,
        amountOut: targetOut,
        tradeType: 'EXACT_OUTPUT',
        slippageToleranceBps: 50
    });
    assert.ok(exactOutQuote);
    assert.equal(exactOutQuote.tradeType, 'EXACT_OUTPUT');
    assert.equal(exactOutQuote.amountOut, targetOut);
    assert.ok(exactOutQuote.maximumAmountIn && exactOutQuote.maximumAmountIn >= exactOutQuote.amountIn);

    const exec = await provider.buildExecution(exactOutQuote, TEST_USER, TEST_USER);
    assert.equal(exec.to.toLowerCase(), getUniswapUniversalRouter(1)!.toLowerCase());
    assert.equal(exec.value, exactOutQuote.maximumAmountIn!.toString());
    const decoded = UNIVERSAL_ROUTER_IFACE.decodeFunctionData('execute(bytes,bytes[],uint256)', exec.data);
    assert.equal(decoded[0], '0x0b010c', 'UniversalRouter EXACT_OUTPUT native->ERC20 uses WRAP_ETH + V3_SWAP_EXACT_OUT + UNWRAP_WETH');

    // Also test ERC20 -> ERC20 EXACT_OUTPUT on SwapRouter02
    const weth: Token = { ...TOKEN_ETH_NATIVE, address: WRAPPED_NATIVE_ADDRESSES[1], isNative: false, symbol: 'WETH' };
    const erc20ExactOut = await provider.getQuote({
        chainId: 1,
        tokenIn: weth,
        tokenOut: TOKEN_USDC_ETH,
        amountIn: 0n,
        amountOut: targetOut,
        tradeType: 'EXACT_OUTPUT',
        slippageToleranceBps: 50
    });
    assert.ok(erc20ExactOut);
    const erc20Exec = await provider.buildExecution(erc20ExactOut, TEST_USER, TEST_USER);
    assert.ok(erc20Exec.data.startsWith('0x5023b4df'), 'SwapRouter02 EXACT_OUTPUT must encode exactOutputSingle (0x5023b4df)');
    assert.equal(erc20Exec.approvalAmount, erc20ExactOut.maximumAmountIn!.toString());
});

test('Fix 6 (MULTI_HOP): uses chain-specific wrapped native connector on L2s and encodes exactInput(bytes path)', async () => {
    const router = new ElisRouter();
    const arbUsdc: Token = {
        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        chainId: 'arbitrum',
        name: 'USD Coin',
        symbol: 'USDC',
        decimals: 6,
        priceUSD: 1.0,
        verificationTier: 'VERIFIED_CANONICAL'
    };
    const arbTokenOut: Token = {
        address: '0x912CE59144191C1204E64559FE8253a0e49E6548',
        chainId: 'arbitrum',
        name: 'Arbitrum',
        symbol: 'ARB',
        decimals: 18,
        priceUSD: 1.0,
        verificationTier: 'VERIFIED_CANONICAL'
    };
    const quote = await router.getQuote({
        sourceChainId: 'arbitrum',
        destinationChainId: 'arbitrum',
        tokenIn: arbUsdc,
        tokenOut: arbTokenOut,
        amountInRaw: (100n * 10n ** 6n).toString(),
        slippageTolerancePercent: 0.5
    });
    const mh = quote.routes.find((r) => r.routeType === 'MULTI_HOP');
    assert.ok(mh, 'Multi-hop route should be constructed when hopping through Arbitrum WETH');
    assert.equal(mh.hops[0].tokenOut.address.toLowerCase(), WRAPPED_NATIVE_ADDRESSES[42161].toLowerCase());
    assert.ok(mh.dexQuote?.routeHops && mh.dexQuote.routeHops.length === 2);

    const provider = new UniswapV3Provider();
    const mhExec = await provider.buildExecution(mh.dexQuote!, TEST_USER, TEST_USER);
    assert.ok(mhExec.data.startsWith('0xb858183f'), 'SwapRouter02 multi-hop must encode exactInput(bytes path) selector 0xb858183f');
});

test('Fix 7 (Solana & Non-EVM & Capabilities): Solana adapter fails closed, non-EVM does not fall back to chainId=1, and unichain/registry capabilities match implementation', async () => {
    const solAdapter = new SolanaExecutionAdapter();
    let signCalled = false;
    await assert.rejects(async () => {
        await solAdapter.executeSwap({
            quote: { requestId: 'sol-empty' } as any,
            userPublicKey: '11111111111111111111111111111111',
            walletProvider: {
                signAndSendTransaction: async () => {
                    signCalled = true;
                    return { signature: 'fake' };
                }
            }
        });
    }, /SOLANA_EXECUTION_UNAVAILABLE|not available/i);
    assert.equal(signCalled, false);

    const router = new ElisRouter();
    await assert.rejects(async () => {
        await router.getQuote({
            sourceChainId: 'solana',
            destinationChainId: 'solana',
            tokenIn: {
                address: 'So11111111111111111111111111111111111111112',
                chainId: 'solana',
                name: 'Solana',
                symbol: 'SOL',
                decimals: 9,
                isNative: true,
                verificationTier: 'VERIFIED_CANONICAL'
            },
            tokenOut: {
                address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
                chainId: 'solana',
                name: 'USD Coin',
                symbol: 'USDC',
                decimals: 6,
                verificationTier: 'VERIFIED_CANONICAL'
            },
            amountInRaw: '1000000000',
            slippageTolerancePercent: 0.5
        });
    }, /non-EVM network/i);

    const unichain = defaultChainRegistry.getChain('unichain');
    assert.equal(unichain?.capabilities.swap, false);
    for (const id of ['celo', 'gnosis', 'fantom', 'polygon_zkevm'] as const) {
        const entry = ELIS_AUTHORITATIVE_NETWORKS[id];
        assert.equal(entry.capabilityLevel, 'CONFIGURED', `${id} should be CONFIGURED until DEX/execution adapter exists`);
    }
});
