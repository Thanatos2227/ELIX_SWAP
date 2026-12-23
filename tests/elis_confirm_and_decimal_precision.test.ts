import test from 'node:test';
import assert from 'node:assert/strict';
import { AbiCoder, Interface } from 'ethers';
import {
    defaultElisRouter,
    ElisRouter,
    UniswapV3Provider,
    validateAndSanitizeAmount,
    validateTokenAmountInput,
    truncateToThreeDecimals,
    formatRawUnitsForInput,
    compareHumanAmountsWithDecimals,
    parseTokenUnits
} from '@elis/routing';
import {
    ExecutionCoordinator,
    ExecutionPlanBuilder,
    ExecutionStateMachine,
    EVMExecutionAdapter
} from '@elis/execution';
import { PERMIT2_CANONICAL_ADDRESS, UNISWAP_V3_SWAP_ROUTER_ABI, getUniswapV3Router, getUniswapUniversalRouter } from '@elis/contracts';
import { defaultTokenService } from '@elis/tokens';
import type { QuoteResponse, Token } from '@elis/types';
import { useElisStore } from '../apps/web/src/stores/useElisStore';

const TEST_USER = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
const ETH_NATIVE: Token = defaultTokenService.getNativeToken('ethereum')!;
const ETH_USDC: Token = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'USDC')!;
const ETH_WETH: Token = defaultTokenService.getTokensForChain('ethereum').find((t) => t.symbol === 'WETH')!;
const BTC_18: Token = {
    address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',
    chainId: 'ethereum',
    name: 'Wrapped Bitcoin (18-dec)',
    symbol: 'BTC18',
    decimals: 18,
    priceUSD: 95000,
    verificationTier: 'VERIFIED_CANONICAL'
};
const WBTC_8: Token = {
    address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',
    chainId: 'ethereum',
    name: 'Wrapped Bitcoin',
    symbol: 'WBTC',
    decimals: 8,
    priceUSD: 95000,
    verificationTier: 'VERIFIED_CANONICAL'
};

async function buildMockDirectQuote(params: {
    tokenIn: Token;
    tokenOut: Token;
    amountInRaw: string;
    amountOutRaw?: string;
    routerTo?: string;
    approvalTarget?: string;
    value?: string;
}): Promise<QuoteResponse> {
    const router = new ElisRouter();
    // Build offline deterministic execution calldata matching SwapRouter02 exactInputSingle
    const routerTo = params.routerTo || getUniswapV3Router(1);
    const iface = new Interface(UNISWAP_V3_SWAP_ROUTER_ABI);
    const weth = ETH_WETH.address;
    const tIn = params.tokenIn.isNative ? weth : params.tokenIn.address;
    const tOut = params.tokenOut.isNative ? weth : params.tokenOut.address;
    const outRaw = params.amountOutRaw || '2500000';
    const minOut = ((BigInt(outRaw) * 9950n) / 10000n).toString();
    const calldata = iface.encodeFunctionData('exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))', [
        [tIn, tOut, 3000, TEST_USER, BigInt(params.amountInRaw), BigInt(minOut), 0n]
    ]);
    const approvalTarget = params.approvalTarget || (params.tokenIn.isNative ? '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' : routerTo);
    const value = params.value ?? (params.tokenIn.isNative ? params.amountInRaw : '0');

    const quote = {
        requestId: `req_test_${Date.now()}`,
        request: {
            sourceChainId: 'ethereum',
            destinationChainId: 'ethereum',
            tokenIn: params.tokenIn,
            tokenOut: params.tokenOut,
            amountInRaw: params.amountInRaw,
            slippageTolerancePercent: 0.5,
            userWalletAddress: TEST_USER,
            recipientAddress: TEST_USER
        },
        tradeType: 'EXACT_INPUT',
        routes: [],
        bestRoute: {
            id: 'route-direct-uniswap_v3-ethereum',
            routeType: 'DIRECT',
            hops: [
                {
                    dexProtocol: 'UNISWAP_V3',
                    poolAddress: routerTo,
                    tokenIn: params.tokenIn,
                    tokenOut: params.tokenOut,
                    feeTierBps: 30,
                    proportionPercent: 100,
                    estimatedGas: 150000n
                }
            ],
            dexQuote: {
                provider: 'UNISWAP_V3',
                providerName: 'Uniswap V3',
                chainId: 1,
                tokenIn: params.tokenIn,
                tokenOut: params.tokenOut,
                amountIn: BigInt(params.amountInRaw),
                amountOut: BigInt(outRaw),
                minimumAmountOut: BigInt(minOut),
                feeAmount: 0n,
                feeTierBps: 30,
                priceImpactPercent: 0.05,
                executionTarget: routerTo,
                approvalTarget,
                calldata,
                gasEstimate: 150000n,
                gasCostUSD: 0.25,
                quoteTimestamp: Date.now(),
                expiration: Date.now() + 60000,
                liquiditySource: 'SIMULATION'
            },
            execution: {
                to: routerTo,
                data: calldata,
                value,
                chainId: 1,
                gasLimit: '180000',
                approvalTarget,
                approvalAmount: params.tokenIn.isNative ? '0' : params.amountInRaw,
                requiredAllowanceRaw: params.tokenIn.isNative ? '0' : params.amountInRaw
            },
            gasCostUSD: 0.25,
            estimatedGasUnits: 150000n,
            isExecutable: true
        },
        amountIn: params.amountInRaw,
        amountInRaw: params.amountInRaw,
        amountInFormatted: formatRawUnitsForInput(BigInt(params.amountInRaw), params.tokenIn.decimals),
        amountOut: outRaw,
        amountOutRaw: outRaw,
        amountOutFormatted: formatRawUnitsForInput(BigInt(outRaw), params.tokenOut.decimals),
        minimumReceivedRaw: minOut,
        minimumReceivedFormatted: formatRawUnitsForInput(BigInt(minOut), params.tokenOut.decimals),
        executionPrice: 1,
        priceImpact: { percentage: 0.05, level: 'LOW', warning: false },
        protocolFee: { feeBps: 5, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        swapFee: { feeBps: 30, feeAmountRaw: '0', feeAmountFormatted: '0', feeUSD: 0 },
        effectiveExecutionScore: 98,
        quoteTimestamp: Date.now(),
        expiresAt: Date.now() + 60000,
        deadline: Date.now() + 600000,
        freshnessSeconds: 60,
        executionTarget: routerTo,
        approvalAddress: approvalTarget,
        calldata,
        isExecutable: true,
        executableTransaction: {
            to: routerTo,
            data: calldata,
            value,
            from: TEST_USER,
            chainId: 1,
            approvalTarget,
            amountInRaw: params.amountInRaw,
            minimumOutRaw: minOut
        },
        validation: {
            isValid: true,
            isExecutable: true,
            errors: [],
            warnings: [],
            validatedAt: Date.now()
        }
    } as unknown as QuoteResponse;

    void router;
    return quote;
}

test('Issue 2: Dynamic decimal precision supports 18 decimals, tiny amounts, trailing zeros, and rejects excess decimals', async () => {
    // 1. Legacy 1-arg behavior preserved
    assert.equal(validateAndSanitizeAmount('0.0001').sanitized, '0.000');
    assert.equal(truncateToThreeDecimals(1.2349), '1.234');

    // 2. Dynamic 18-decimal validation allows very small amounts without truncating or scientific notation
    const smallInputs = [
        '0.00001',
        '0.000001',
        '0.0000001',
        '0.00000001',
        '0.000000001',
        '0.000000000000000001'
    ];
    for (const val of smallInputs) {
        const res = validateTokenAmountInput(val, 18);
        assert.equal(res.isValid, true, `Expected ${val} to be valid for 18 decimals`);
        assert.equal(res.sanitized, val, `Expected ${val} not to be truncated`);
        assert.equal(res.isPositive, true, `Expected ${val} to be strictly positive via BigInt`);
        assert.equal(res.rawUnits, parseTokenUnits(val, 18));
        assert.ok(BigInt(res.rawUnits) > 0n);
    }

    // 3. Trailing zeros preserved while editing
    const editingTrailing = validateTokenAmountInput('0.000100', 18);
    assert.equal(editingTrailing.isValid, true);
    assert.equal(editingTrailing.sanitized, '0.000100');
    assert.equal(editingTrailing.isPositive, true);

    const typingZeroPrefix = validateTokenAmountInput('0.0000000', 18);
    assert.equal(typingZeroPrefix.isValid, true);
    assert.equal(typingZeroPrefix.sanitized, '0.0000000');
    assert.equal(typingZeroPrefix.isPositive, false);

    // 4. Tokens with fewer decimals reject excess precision cleanly instead of rounding/truncating
    const usdcExcess = validateTokenAmountInput('1.1234567', 6);
    assert.equal(usdcExcess.isValid, false);
    assert.match(usdcExcess.error || '', /Maximum 6 decimal places/);

    const wbtcExact = validateTokenAmountInput('0.00000001', WBTC_8.decimals);
    assert.equal(wbtcExact.isValid, true);
    assert.equal(wbtcExact.rawUnits, '1');

    const wbtcExcess = validateTokenAmountInput('0.000000001', WBTC_8.decimals);
    assert.equal(wbtcExcess.isValid, false);

    // 5. No float rounding in balance/amount comparison beyond IEEE-754 float64 precision
    assert.equal(compareHumanAmountsWithDecimals('1.000000000000000001', '1.000000000000000000', 18), 1);
    assert.equal(formatRawUnitsForInput(1n, 18), '0.000000000000000001');
    assert.equal(formatRawUnitsForInput(1000000000n, 18), '0.000000001');

    // 6. Store setAmountIn accepts 0.00000001 for 18-dec token without truncating to 0.000
    useElisStore.setState({ tokenIn: BTC_18, tokenOut: ETH_USDC, amountIn: '1.0' });
    useElisStore.getState().setAmountIn('0.00000001');
    assert.equal(useElisStore.getState().amountIn, '0.00000001');
    // Excess decimals rejected without corrupting current amountIn
    useElisStore.setState({ tokenIn: ETH_USDC, amountIn: '1.5' });
    useElisStore.getState().setAmountIn('1.1234567');
    assert.equal(useElisStore.getState().amountIn, '1.5');
});

test('Issue 2: ElisRouter quote preserves exact raw & formatted precision for 0.00000001 and 0.00001 ETH swaps', async () => {
    const provider = new UniswapV3Provider();
    const dexQuote = await provider.getQuote({
        chainId: 1,
        tokenIn: ETH_NATIVE,
        tokenOut: ETH_USDC,
        amountIn: BigInt(parseTokenUnits('0.00000001', 18)),
        slippageToleranceBps: 50
    });
    assert.ok(dexQuote);
    assert.equal(dexQuote.amountIn, 10000000000n);
    assert.ok(dexQuote.amountOut > 0n);

    // Offline ElisRouter quote with custom deterministic-style simulation ensures amountInFormatted & executableTransaction preserve exact precision
    const quoteSmall = await defaultElisRouter.getQuote({
        sourceChainId: 'ethereum',
        destinationChainId: 'ethereum',
        tokenIn: ETH_NATIVE,
        tokenOut: ETH_USDC,
        amountInRaw: parseTokenUnits('0.00000001', 18),
        slippageTolerancePercent: 0.5,
        userWalletAddress: TEST_USER
    });
    assert.equal(quoteSmall.amountInRaw, '10000000000');
    assert.equal(quoteSmall.amountInFormatted, '0.00000001');
    assert.equal(quoteSmall.executableTransaction?.amountInRaw, '10000000000');
    assert.equal(quoteSmall.executableTransaction?.value, '10000000000');

    const mockQuote = await buildMockDirectQuote({
        tokenIn: BTC_18,
        tokenOut: ETH_USDC,
        amountInRaw: parseTokenUnits('0.00000001', 18),
        amountOutRaw: '950'
    });
    assert.equal(mockQuote.amountInFormatted, '0.00000001');
    assert.equal(mockQuote.amountInRaw, '10000000000');
});

test('Issue 1: Confirm Transaction triggers wallet signing, handles rejection/failure visibly, supports retry without terminal state lock, and prevents duplicate dispatch', async () => {
    const mockQuote = await buildMockDirectQuote({
        tokenIn: ETH_NATIVE,
        tokenOut: ETH_USDC,
        amountInRaw: parseTokenUnits('0.00000001', 18),
        amountOutRaw: '25'
    });

    const sentTxs: any[] = [];
    let shouldReject = true;
    const txHash = '0x' + 'b'.repeat(64);
    const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const transferLog = {
        address: ETH_USDC.address,
        topics: [transferTopic, '0x' + '0'.repeat(24) + '1111111111111111111111111111111111111111', '0x' + '0'.repeat(24) + TEST_USER.slice(2).toLowerCase()],
        data: '0x' + BigInt('25').toString(16).padStart(64, '0')
    };
    const mockProvider: any = {
        getBalance: async () => 10n ** 18n,
        call: async () => '0x',
        estimateGas: async () => 140000n,
        getFeeData: async () => ({ maxFeePerGas: 20000000000n, maxPriorityFeePerGas: 1000000000n }),
        getTransactionReceipt: async () => ({ status: 1, hash: txHash, transactionHash: txHash, blockNumber: 123, gasUsed: 120000n, effectiveGasPrice: 20000000000n, logs: [transferLog] }),
        getBlockNumber: async () => 125
    };
    const mockSigner: any = {
        provider: mockProvider,
        getNonce: async () => 1,
        estimateGas: async () => 140000n,
        kmsSigner: { getSignerPolicy: () => ({ maxGasLimit: 500_000n }) },
        sendTransaction: async (tx: any) => {
            sentTxs.push(tx);
            if (shouldReject) {
                const rejectErr: any = new Error('User rejected transaction in MetaMask');
                rejectErr.code = 4001;
                throw rejectErr;
            }
            return {
                hash: txHash,
                wait: async () => ({ status: 1, hash: txHash, transactionHash: txHash, blockNumber: 123, gasUsed: 120000n, gasPrice: 20000000000n, logs: [transferLog] })
            };
        }
    };

    // Reset store cleanly
    useElisStore.setState({
        isWalletConnected: true,
        isConnected: true,
        walletAddress: TEST_USER,
        chainId: 1,
        isWrongNetwork: false,
        provider: mockProvider,
        signer: mockSigner,
        tokenIn: ETH_NATIVE,
        tokenOut: ETH_USDC,
        amountIn: '0.00000001',
        quote: mockQuote,
        isConfirmSheetOpen: false,
        isExecutingTrade: false,
        executionError: null,
        isReceiptOpen: false
    });

    // 1. Open ConfirmSheet and click Confirm -> User rejects in wallet
    useElisStore.getState().openConfirmSheet();
    assert.equal(useElisStore.getState().isConfirmSheetOpen, true);
    await useElisStore.getState().executeTrade();

    assert.equal(sentTxs.length, 1, 'Wallet sendTransaction must be triggered on Confirm');
    assert.equal(useElisStore.getState().isExecutingTrade, false, 'Loading state must reset after user rejection');
    assert.equal(useElisStore.getState().isConfirmSheetOpen, true, 'ConfirmSheet remains open so user sees cancellation feedback');
    assert.match(useElisStore.getState().executionError || '', /rejected/i);

    // 2. Retry Confirm immediately after rejection -> Must NOT throw InvalidStateTransitionError!
    shouldReject = false;
    await useElisStore.getState().executeTrade();

    assert.equal(sentTxs.length, 2, 'Retry after rejection must dispatch transaction to wallet again');
    assert.equal(useElisStore.getState().executionStatus, 'COMPLETED');
    assert.equal(useElisStore.getState().isExecutingTrade, false);
    assert.equal(useElisStore.getState().isConfirmSheetOpen, false);
    assert.equal(useElisStore.getState().isReceiptOpen, true);
    assert.equal(useElisStore.getState().lastReceipt?.txHash, txHash);

    // 3. Subsequent swap after COMPLETED must also succeed cleanly (no terminal state lock)
    const mockQuote2 = await buildMockDirectQuote({
        tokenIn: ETH_NATIVE,
        tokenOut: ETH_USDC,
        amountInRaw: parseTokenUnits('0.00000002', 18),
        amountOutRaw: '50'
    });
    useElisStore.setState({ quote: mockQuote2, amountIn: '0.00000002', isReceiptOpen: false });
    useElisStore.getState().openConfirmSheet();
    assert.equal(useElisStore.getState().executionStatus, 'IDLE', 'openConfirmSheet must reset terminal COMPLETED state to IDLE');
    await useElisStore.getState().executeTrade();
    assert.equal(sentTxs.length, 3, 'Subsequent swap must execute cleanly');

    // 4. Duplicate concurrent invocation guard
    let resolveSlowTx!: (val: any) => void;
    mockSigner.sendTransaction = async (tx: any) => {
        sentTxs.push(tx);
        return await new Promise((resolve) => {
            resolveSlowTx = resolve;
        });
    };
    const mockQuote3 = await buildMockDirectQuote({
        tokenIn: ETH_NATIVE,
        tokenOut: ETH_USDC,
        amountInRaw: parseTokenUnits('0.00000003', 18),
        amountOutRaw: '75'
    });
    useElisStore.setState({ quote: mockQuote3, isReceiptOpen: false });
    useElisStore.getState().openConfirmSheet();
    const p1 = useElisStore.getState().executeTrade();
    const p2 = useElisStore.getState().executeTrade();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sentTxs.length, 4, 'Concurrent duplicate Confirm click must be blocked');
    resolveSlowTx({
        hash: txHash,
        wait: async () => ({ status: 1, blockNumber: 124, gasUsed: 120000n, gasPrice: 20000000000n })
    });
    await Promise.all([p1, p2]);
    assert.equal(useElisStore.getState().isExecutingTrade, false);
});

test('Issue 1: ERC-20 Permit2 approval propagation & APPROVAL step rejection fail-closed without stuck APPROVING state', async () => {
    const universalRouter = getUniswapUniversalRouter(1)!;
    assert.ok(universalRouter, 'Ethereum UniversalRouter must be defined');

    const quoteWithPermit2 = await buildMockDirectQuote({
        tokenIn: ETH_USDC,
        tokenOut: ETH_NATIVE,
        amountInRaw: '1000000',
        amountOutRaw: '400000000000000',
        routerTo: universalRouter,
        approvalTarget: PERMIT2_CANONICAL_ADDRESS,
        value: '0'
    });
    const plan = ExecutionPlanBuilder.buildPlan({
        route: quoteWithPermit2.bestRoute,
        request: quoteWithPermit2.request,
        options: { userAddress: TEST_USER, recipientAddress: TEST_USER }
    });
    const swapStep = plan.steps.find((s) => s.type === 'SOURCE_SWAP');
    assert.ok(swapStep);
    assert.equal(
        swapStep.approvalTarget?.toLowerCase(),
        PERMIT2_CANONICAL_ADDRESS.toLowerCase(),
        'SOURCE_SWAP must retain Permit2 approvalTarget for UniversalRouter execution'
    );

    // Ensure rejecting ERC-20 APPROVAL transitions ExecutionStateMachine to FAILED (never stuck in APPROVING)
    const sm = new ExecutionStateMachine();
    const coordinator = new ExecutionCoordinator(new EVMExecutionAdapter());
    const rejectApprovalSigner: any = {
        provider: {
            getBalance: async () => 10n ** 18n,
            call: async (tx: any) => {
                // allowance(owner, spender) -> 0
                if (typeof tx?.data === 'string' && tx.data.startsWith('0xdd62ed3e')) {
                    return AbiCoder.defaultAbiCoder().encode(['uint256'], [0n]);
                }
                return AbiCoder.defaultAbiCoder().encode(['uint256'], [10000000n]);
            },
            estimateGas: async () => 60000n,
            getFeeData: async () => ({ maxFeePerGas: 10000000000n, maxPriorityFeePerGas: 1000000000n })
        },
        sendTransaction: async () => {
            const err: any = new Error('User denied approval');
            err.code = 4001;
            throw err;
        }
    };

    await assert.rejects(
        () =>
            coordinator.executeTrade({
                quote: quoteWithPermit2,
                userAddress: TEST_USER,
                stateMachine: sm,
                signer: rejectApprovalSigner,
                provider: rejectApprovalSigner.provider
            }),
        /User denied approval/
    );
    assert.equal(sm.getStatus(), 'FAILED', 'Approval rejection must transition SM to FAILED instead of staying stuck in APPROVING');
});
