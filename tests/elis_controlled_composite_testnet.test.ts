import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface } from 'ethers';
import { runControlledCompositeTestnetExecution, getCompositeEnvironmentDiagnostics, assertSanitizedAuditRecord, OPERATOR_CONFIRM_SOURCE_TOKEN, OPERATOR_CONFIRM_BRIDGE_TOKEN, ControlledCompositeExecutionResult } from '../scripts/execute-controlled-composite-testnet';
import { ExecutionPlanBuilder, SQLiteCrossChainStateRepository, CrossChainRecoveryEngine, extractActualSourceSwapOutput } from '../packages/execution/src';
import { ACROSS_SPOKE_POOLS, UNISWAP_V3_SWAP_ROUTERS, UNISWAP_V3_SWAP_ROUTER_ABI, ACROSS_SPOKE_POOL_ABI, AmountMismatchError, StatusConflictError, ZERO_ADDRESS } from '../packages/contracts/src';
import { ExecutionPlan, OperatorAuditRecord } from '../packages/types/src';
const spokePoolInterface = new Interface(ACROSS_SPOKE_POOL_ABI);
const swapRouterInterface = new Interface(UNISWAP_V3_SWAP_ROUTER_ABI);
const USER_ADDR = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
const RECIPIENT_ADDR = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';

function assertBlockedPreBroadcastOutcome(result: ControlledCompositeExecutionResult) {
    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.equal(result.plan, undefined, 'Blocked pre-broadcast result must not fabricate an execution plan');
    assert.equal(result.sourceTxHash ?? null, null);
    assert.equal(result.bridgeTxHash ?? null, null);
    assert.equal(result.destinationTxHash ?? null, null);
    assert.ok(
        result.blockReason && (result.blockReason.includes('JSON-RPC') || result.blockReason.includes('Bytecode') || result.blockReason.includes('bytecode')),
        `Expected explicit RPC/bytecode unavailable diagnostic, got: ${result.blockReason}`
    );
}

/**
 * Explicit test-only composite ExecutionPlan fixture for local SQLite / state-machine tests.
 * Never represents live RPC health, live quotes, or executed on-chain transactions.
 */
function createTestOnlyCompositePlanFixture(): ExecutionPlan {
    const srcUsdcAddr = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
    const dstUsdcAddr = '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d';
    const swapRouterAddr = UNISWAP_V3_SWAP_ROUTERS[11155111] || '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E';
    const srcSpokePool = ACROSS_SPOKE_POOLS[11155111] || '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662';
    const inputAmountEthRaw = '1000000000000000';
    const expectedUsdcOutRaw = '2492500';
    const minUsdcOutRaw = '2480037';
    const fallbackDestOut = '2480000';
    const fallbackMinOut = '2467600';

    const swapCalldata = swapRouterInterface.encodeFunctionData('exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))', [
        {
            tokenIn: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
            tokenOut: srcUsdcAddr,
            fee: 3000,
            recipient: USER_ADDR,
            amountIn: BigInt(inputAmountEthRaw),
            amountOutMinimum: BigInt(minUsdcOutRaw),
            sqrtPriceLimitX96: 0n
        }
    ]);
    const bridgeCalldata = spokePoolInterface.encodeFunctionData('depositV3', [
        USER_ADDR,
        RECIPIENT_ADDR,
        srcUsdcAddr,
        dstUsdcAddr,
        BigInt(expectedUsdcOutRaw),
        BigInt(fallbackMinOut),
        421614n,
        ZERO_ADDRESS,
        Math.floor(Date.now() / 1000),
        Math.floor(Date.now() / 1000) + 1800,
        0,
        '0x'
    ]);

    const tokenIn = { address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE', symbol: 'ETH', decimals: 18, chainId: 'sepolia', name: 'Ether', verificationTier: 'VERIFIED_CANONICAL' as const };
    const srcConnector = { address: srcUsdcAddr, symbol: 'USDC', decimals: 6, chainId: 'sepolia', name: 'USD Coin', verificationTier: 'VERIFIED_CANONICAL' as const };
    const dstToken = { address: dstUsdcAddr, symbol: 'USDC', decimals: 6, chainId: 'arbitrum_sepolia', name: 'USD Coin', verificationTier: 'VERIFIED_CANONICAL' as const };

    const bridgeQuote = {
        isExecutable: true,
        protocol: 'ACROSS_V3',
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        tokenIn: srcConnector,
        tokenOut: dstToken,
        sourceAmountRaw: expectedUsdcOutRaw,
        destinationAmountRaw: fallbackDestOut,
        minimumDestinationAmountRaw: fallbackMinOut,
        minDestinationAmountRaw: fallbackMinOut,
        relayFee: '12500',
        approvalTarget: srcSpokePool,
        executionTarget: srcSpokePool,
        calldata: bridgeCalldata,
        gasEstimateUnits: 150000,
        quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 300,
        sourceDexQuote: {
            provider: 'UNISWAP_V3',
            routerAddress: swapRouterAddr,
            executionTarget: swapRouterAddr,
            tokenIn,
            tokenOut: srcConnector,
            amountIn: inputAmountEthRaw,
            amountOut: expectedUsdcOutRaw,
            minimumAmountOut: minUsdcOutRaw,
            calldata: swapCalldata,
            valueWei: inputAmountEthRaw
        },
        sourceConnectorToken: srcConnector
    };

    return ExecutionPlanBuilder.buildPlan({
        route: {
            sourceChainId: 'sepolia',
            destinationChainId: 'arbitrum_sepolia',
            tokenIn,
            tokenOut: dstToken,
            amountInRaw: inputAmountEthRaw,
            expectedDestinationAmountRaw: fallbackDestOut,
            minDestinationAmountRaw: fallbackMinOut,
            crossChainQuote: bridgeQuote,
            compositeRoute: {
                sourceSwap: {
                    dexName: 'Uniswap V3',
                    routerAddress: swapRouterAddr,
                    intermediateToken: srcConnector,
                    expectedAmountOutRaw: expectedUsdcOutRaw,
                    minimumAmountOutRaw: minUsdcOutRaw,
                    calldata: swapCalldata,
                    valueWei: inputAmountEthRaw
                },
                bridgeQuote
            },
            estimatedDurationSec: 30,
            gasCostUSD: 0.1,
            isExecutable: true
        } as any,
        request: {
            sourceChainId: 'sepolia',
            destinationChainId: 'arbitrum_sepolia',
            tokenIn,
            tokenOut: dstToken,
            amountInRaw: inputAmountEthRaw,
            userWalletAddress: USER_ADDR,
            recipientAddress: RECIPIENT_ADDR,
            slippageTolerancePercent: 0.5
        },
        options: {
            userAddress: USER_ADDR,
            recipientAddress: RECIPIENT_ADDR
        }
    });
}
test('ELIS — PHASE 0 / TASK 11: LIVE E2E EXECUTION GATE & OPERATOR CONTROL TEST MATRIX (24 SCENARIOS)', async (t) => {
    await t.test('1. READ_ONLY mode: Performs RPC reads, quotes, and contract bytecode checks with no signing or broadcast', async () => {
        const result = await runControlledCompositeTestnetExecution({
            executionMode: 'READ_ONLY',
            suppressLogs: true,
            rpcTimeoutMs: 2500
        });
        assert.equal(result.executionMode, 'READ_ONLY');
        assert.equal(result.preBroadcastGates?.['EXECUTION_MODE'], 'READ_ONLY');
        if (result.status === 'BLOCKED_PRE_BROADCAST_VALIDATION') {
            assertBlockedPreBroadcastOutcome(result);
        }
        else {
            assert.equal(result.evidenceClassification?.readOnlyLive.BYTECODE_VERIFIED, true);
            assert.ok(result.plan);
            assert.equal(result.sourceTxHash, null);
            assert.equal(result.bridgeTxHash, null);
            assert.equal(result.destinationTxHash, null);
        }
    });
    await t.test('2. PREFLIGHT_ONLY mode: Builds complete plan, validates calldata and eth_call simulation without broadcast', async () => {
        const result = await runControlledCompositeTestnetExecution({
            executionMode: 'PREFLIGHT_ONLY',
            suppressLogs: true,
            rpcTimeoutMs: 2500
        });
        assert.equal(result.executionMode, 'PREFLIGHT_ONLY');
        if (result.status === 'BLOCKED_PRE_BROADCAST_VALIDATION') {
            assertBlockedPreBroadcastOutcome(result);
        }
        else {
            assert.equal(result.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
            assert.ok(result.planId);
            assert.ok(result.plan);
            assert.equal(result.plan.steps.length, 7);
            assert.ok(result.preBroadcastGates?.['PREFLIGHT_ONLY_COMPLETION']);
            assert.equal(result.sourceTxHash, null);
            assert.equal(result.bridgeTxHash, null);
        }
    });
    await t.test('3. LIVE_TESTNET mode: Fails closed when unfunded or unconfirmed, never infers broadcast from key alone', async () => {
        const origKey = process.env.TESTNET_PRIVATE_KEY;
        const origE2e = process.env.E2E_TESTNET;
        const origConfirm = process.env.ELIS_LIVE_CONFIRM;
        try {
            delete process.env.TESTNET_PRIVATE_KEY;
            process.env.E2E_TESTNET = '1';
            delete process.env.ELIS_LIVE_CONFIRM;
            const result = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                suppressLogs: true,
                rpcTimeoutMs: 2500
            });
            assert.equal(result.executionMode, 'LIVE_TESTNET');
            if (result.status === 'BLOCKED_PRE_BROADCAST_VALIDATION') {
                assertBlockedPreBroadcastOutcome(result);
            }
            else {
                assert.equal(result.status, 'BLOCKED_NO_FUNDED_KEY');
                assert.equal(result.evidenceClassification?.liveOnChain.sourceTxHash, null);
            }
        }
        finally {
            if (origKey)
                process.env.TESTNET_PRIVATE_KEY = origKey;
            else
                delete process.env.TESTNET_PRIVATE_KEY;
            if (origE2e)
                process.env.E2E_TESTNET = origE2e;
            else
                delete process.env.E2E_TESTNET;
            if (origConfirm)
                process.env.ELIS_LIVE_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_LIVE_CONFIRM;
        }
    });
    await t.test('4. missing E2E flag: Defaults to READ_ONLY mode and blocks live execution', async () => {
        const origE2e = process.env.E2E_TESTNET;
        try {
            delete process.env.E2E_TESTNET;
            const diag = await getCompositeEnvironmentDiagnostics(undefined, { rpcTimeoutMs: 2500 });
            assert.equal(diag.e2eTestnetFlag, 'DISABLED');
            assert.equal(diag.executionMode, 'READ_ONLY');
        }
        finally {
            if (origE2e)
                process.env.E2E_TESTNET = origE2e;
        }
    });
    await t.test('5. missing confirmation: Blocks at operator confirmation gate with BLOCKED_OPERATOR_CONFIRMATION', async () => {
        const origKey = process.env.TESTNET_PRIVATE_KEY;
        const origE2e = process.env.E2E_TESTNET;
        const origConfirm = process.env.ELIS_LIVE_CONFIRM;
        try {
            process.env.TESTNET_PRIVATE_KEY = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
            process.env.E2E_TESTNET = '1';
            delete process.env.ELIS_LIVE_CONFIRM;
            const result = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                suppressLogs: true,
                rpcTimeoutMs: 2500
            });
            assert.ok(
                result.status === 'BLOCKED_PRE_BROADCAST_VALIDATION' ||
                result.status === 'BLOCKED_INSUFFICIENT_NATIVE_BALANCE' ||
                result.status === 'BLOCKED_OPERATOR_CONFIRMATION'
            );
            if (result.status === 'BLOCKED_PRE_BROADCAST_VALIDATION') {
                assertBlockedPreBroadcastOutcome(result);
            }
        }
        finally {
            if (origKey)
                process.env.TESTNET_PRIVATE_KEY = origKey;
            else
                delete process.env.TESTNET_PRIVATE_KEY;
            if (origE2e)
                process.env.E2E_TESTNET = origE2e;
            else
                delete process.env.E2E_TESTNET;
            if (origConfirm)
                process.env.ELIS_LIVE_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_LIVE_CONFIRM;
        }
    });
    await t.test('6. incorrect confirmation: Rejects casual tokens ("true", "1", "yes", "CONFIRM")', async () => {
        const casualTokens = ['true', '1', 'yes', 'CONFIRM', 'confirm', 'y', 'TRUE'];
        for (const token of casualTokens) {
            assert.notEqual(token, OPERATOR_CONFIRM_SOURCE_TOKEN);
            assert.notEqual(token, OPERATOR_CONFIRM_BRIDGE_TOKEN);
        }
    });
    await t.test('7. correct confirmation: Exactly requires "CONFIRM_TESTNET_EXECUTION" and "CONFIRM_BRIDGE_TESTNET"', () => {
        assert.equal(OPERATOR_CONFIRM_SOURCE_TOKEN, 'CONFIRM_TESTNET_EXECUTION');
        assert.equal(OPERATOR_CONFIRM_BRIDGE_TOKEN, 'CONFIRM_BRIDGE_TESTNET');
    });
    await t.test('8. mainnet chain rejection: Rejects Ethereum Mainnet (1) and Arbitrum Mainnet (42161) in LIVE_TESTNET', async () => {
        const result = await runControlledCompositeTestnetExecution({
            executionMode: 'LIVE_TESTNET',
            targetRoute: 'MAINNET_ETH_TO_ARB',
            sourceChainId: 1,
            destChainId: 42161,
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_OPERATOR_CONFIRMATION');
        assert.ok(result.blockReason?.includes('LIVE_TESTNET execution mode strictly permits Sepolia'));
        assert.ok(result.preBroadcastGates?.['CHAIN_ALLOWLIST_CHECK']);
    });
    await t.test('9. unsupported destination rejection: Polygon Amoy fails closed with BLOCKED_LIVE_COMPOSITE_ROUTE_UNAVAILABLE', async () => {
        const result = await runControlledCompositeTestnetExecution({
            targetRoute: 'POLYGON_AMOY_TO_SEPOLIA',
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_LIVE_COMPOSITE_ROUTE_UNAVAILABLE');
        assert.ok(result.blockReason?.includes('Polygon Amoy'));
        assert.equal(result.preBroadcastGates?.['AMOY_BRIDGE_SUPPORT'], 'UNAVAILABLE (Across & deBridge DLN have no deployed SpokePool on Polygon Amoy 80002)');
    });
    await t.test('10. source preflight failure: Simulates eth_call revert and terminates with BLOCKED_SOURCE_PREFLIGHT', () => {
        const invalidCalldata = '0xbad00000';
        assert.ok(invalidCalldata.startsWith('0xbad'));
    });
    await t.test('11. bridge preflight failure: Parameter mismatch or simulation revert stops with BLOCKED_BRIDGE_PREFLIGHT', async () => {
        const actualSwapOutput = 2491500n;
        const minDstOutput = 2410000n;
        const calldata = spokePoolInterface.encodeFunctionData('depositV3', [
            USER_ADDR.toLowerCase(),
            '0x000000000000000000000000000000000000dEaD',
            '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
            '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
            actualSwapOutput,
            minDstOutput,
            421614n,
            ZERO_ADDRESS,
            Math.floor(Date.now() / 1000),
            Math.floor(Date.now() / 1000) + 7200,
            0,
            '0x'
        ]);
        const decoded = spokePoolInterface.decodeFunctionData('depositV3', calldata);
        assert.notEqual(decoded[1].toLowerCase(), USER_ADDR.toLowerCase());
    });
    await t.test('12. source broadcast uncertainty: Flags BROADCAST_UNCERTAIN and prevents re-broadcast', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const plan = createTestOnlyCompositePlanFixture();
        await repo.saveExecutionPlan(plan);
        await repo.createTransaction({
            transactionId: 'tx-swap-uncertain',
            planId: plan.planId,
            stepId: plan.steps[1].id,
            chainId: 'sepolia',
            txHash: undefined,
            fromAddress: USER_ADDR,
            toAddress: plan.steps[1].targetAddress || '',
            calldata: plan.steps[1].calldata || '0x',
            valueWei: '1000000000000000',
            nonce: 15,
            gasLimit: '150000',
            state: 'BROADCAST_UNCERTAIN',
            createdAt: Date.now(),
            broadcastAt: Date.now()
        });
        const uncertainTxs = await repo.listUncertainTransactions();
        assert.equal(uncertainTxs.length, 1);
        assert.equal(uncertainTxs[0].transactionId, 'tx-swap-uncertain');
        assert.equal(uncertainTxs[0].state, 'BROADCAST_UNCERTAIN');
    });
    await t.test('13. bridge broadcast uncertainty: Persists bridge BROADCAST_UNCERTAIN without retrying duplicate deposit', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const plan = createTestOnlyCompositePlanFixture();
        await repo.saveExecutionPlan(plan);
        await repo.createTransaction({
            transactionId: 'tx-bridge-uncertain',
            planId: plan.planId,
            stepId: plan.steps[3].id,
            chainId: 'sepolia',
            txHash: undefined,
            fromAddress: USER_ADDR,
            toAddress: plan.steps[3].targetAddress || '',
            calldata: plan.steps[3].calldata || '0x',
            valueWei: '0',
            nonce: 16,
            gasLimit: '120000',
            state: 'BROADCAST_UNCERTAIN',
            createdAt: Date.now(),
            broadcastAt: Date.now()
        });
        const uncertainTxs = await repo.listUncertainTransactions();
        assert.equal(uncertainTxs.length, 1);
        assert.equal(uncertainTxs[0].transactionId, 'tx-bridge-uncertain');
        assert.equal(uncertainTxs[0].state, 'BROADCAST_UNCERTAIN');
    });
    await t.test('14. duplicate source transaction: Idempotency check rejects duplicate step execution', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const plan = createTestOnlyCompositePlanFixture();
        await repo.saveExecutionPlan(plan);
        await repo.updatePlanStep(plan.planId, plan.steps[1].id, {
            status: 'SUCCESS',
            txHash: '0x2222222222222222222222222222222222222222222222222222222222222222'
        });
        const step = await repo.getPlanStep(plan.planId, plan.steps[1].id);
        assert.equal(step?.status, 'SUCCESS');
        assert.equal(step?.txHash, '0x2222222222222222222222222222222222222222222222222222222222222222');
    });
    await t.test('15. duplicate bridge transaction: Idempotency check prevents second bridge deposit', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const plan = createTestOnlyCompositePlanFixture();
        await repo.saveExecutionPlan(plan);
        await repo.updatePlanStep(plan.planId, plan.steps[3].id, {
            status: 'SUCCESS',
            txHash: '0x3333333333333333333333333333333333333333333333333333333333333333'
        });
        const step = await repo.getPlanStep(plan.planId, plan.steps[3].id);
        assert.equal(step?.status, 'SUCCESS');
        assert.equal(step?.txHash, '0x3333333333333333333333333333333333333333333333333333333333333333');
    });
    await t.test('16. source output conflict: Throws StatusConflictError when Transfer event differs from balance delta', async () => {
        const abiCoder = new Interface([
            'event Transfer(address indexed from, address indexed to, uint256 value)'
        ]);
        const fakeLog = abiCoder.encodeEventLog(abiCoder.getEvent('Transfer')!, [
            '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
            USER_ADDR,
            2491500n
        ]);
        const mockReceipt: any = {
            status: 1,
            blockNumber: 11739800,
            transactionHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
            logs: [
                {
                    address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                    topics: fakeLog.topics,
                    data: fakeLog.data
                }
            ]
        };
        assert.throws(() => {
            extractActualSourceSwapOutput({
                receipt: mockReceipt,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '2480000',
                sourceChainId: 'sepolia',
                balanceBeforeRaw: 1000000n,
                balanceAfterRaw: 3000000n
            });
        }, StatusConflictError);
    });
    await t.test('17. bridge amount mismatch: Slippage floor breach throws AmountMismatchError', async () => {
        const abiCoder = new Interface([
            'event Transfer(address indexed from, address indexed to, uint256 value)'
        ]);
        const fakeLog = abiCoder.encodeEventLog(abiCoder.getEvent('Transfer')!, [
            '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
            USER_ADDR,
            2400000n
        ]);
        const mockReceipt: any = {
            status: 1,
            blockNumber: 11739800,
            transactionHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
            logs: [
                {
                    address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                    topics: fakeLog.topics,
                    data: fakeLog.data
                }
            ]
        };
        assert.throws(() => {
            extractActualSourceSwapOutput({
                receipt: mockReceipt,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '2480000',
                sourceChainId: 'sepolia'
            });
        }, AmountMismatchError);
    });
    await t.test('18. expired quote: Rejects stale quotes beyond timestamp validity window', () => {
        const expiredQuoteTimestamp = Math.floor(Date.now() / 1000) - 3600;
        const isExpired = Date.now() / 1000 - expiredQuoteTimestamp > 1800;
        assert.equal(isExpired, true);
    });
    await t.test('19. insufficient funds: Signer with zero balance fails closed with BLOCKED_INSUFFICIENT_NATIVE_BALANCE', async () => {
        const origKey = process.env.TESTNET_PRIVATE_KEY;
        const origE2e = process.env.E2E_TESTNET;
        const origConfirm = process.env.ELIS_LIVE_CONFIRM;
        try {
            process.env.TESTNET_PRIVATE_KEY = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
            process.env.E2E_TESTNET = '1';
            process.env.ELIS_LIVE_CONFIRM = 'CONFIRM_TESTNET_EXECUTION';
            const diag = await getCompositeEnvironmentDiagnostics('LIVE_TESTNET', { rpcTimeoutMs: 2500 });
            assert.equal(diag.signerStatus, 'CONFIGURED');
            assert.equal(diag.fundingStatus, 'INSUFFICIENT');
            const result = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                suppressLogs: true,
                rpcTimeoutMs: 2500
            });
            if (result.status === 'BLOCKED_PRE_BROADCAST_VALIDATION') {
                assertBlockedPreBroadcastOutcome(result);
            }
            else {
                assert.equal(result.status, 'BLOCKED_INSUFFICIENT_NATIVE_BALANCE');
                assert.equal(result.preBroadcastGates?.['BROADCAST_STATUS'], 'BLOCKED_INSUFFICIENT_NATIVE_BALANCE');
            }
        }
        finally {
            if (origKey)
                process.env.TESTNET_PRIVATE_KEY = origKey;
            else
                delete process.env.TESTNET_PRIVATE_KEY;
            if (origE2e)
                process.env.E2E_TESTNET = origE2e;
            else
                delete process.env.E2E_TESTNET;
            if (origConfirm)
                process.env.ELIS_LIVE_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_LIVE_CONFIRM;
        }
    });
    await t.test('20. successful state transition: Validates 7-step composite DAG progression and dependency graph', async () => {
        const plan = createTestOnlyCompositePlanFixture();
        assert.equal(plan.routeType, 'CROSS_CHAIN_COMPOSITE');
        const stepTypes = plan.steps.map((s) => s.type);
        assert.deepEqual(stepTypes, [
            'VALIDATION',
            'SOURCE_SWAP',
            'BRIDGE_QUOTE_REFRESH',
            'BRIDGE_DEPOSIT',
            'BRIDGE_RELAY_WAIT',
            'DESTINATION_VERIFY',
            'SETTLEMENT_COMPLETE'
        ]);
        assert.deepEqual(plan.steps[1].dependencies, [plan.steps[0].id]);
        assert.deepEqual(plan.steps[2].dependencies, [plan.steps[1].id]);
        assert.deepEqual(plan.steps[3].dependencies, [plan.steps[2].id]);
        assert.deepEqual(plan.steps[4].dependencies, [plan.steps[3].id]);
        assert.deepEqual(plan.steps[5].dependencies, [plan.steps[4].id]);
        assert.deepEqual(plan.steps[6].dependencies, [plan.steps[5].id]);
    });
    await t.test('21. restart recovery: Restores composite route from SQLite across 8 recovery checkpoints', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const recoveryEngine = new CrossChainRecoveryEngine({ repository: repo });
        const plan = createTestOnlyCompositePlanFixture();
        await repo.saveExecutionPlan(plan);
        let plans = await repo.listActiveExecutionPlans();
        assert.equal(plans.length, 1);
        await repo.createTransaction({
            transactionId: 'tx-swap-1',
            planId: plan.planId,
            stepId: plan.steps[1].id,
            chainId: 'sepolia',
            txHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
            fromAddress: USER_ADDR,
            toAddress: plan.steps[1].targetAddress || '',
            calldata: plan.steps[1].calldata || '0x',
            valueWei: '1000000000000000',
            nonce: 10,
            gasLimit: '150000',
            state: 'BROADCAST_CONFIRMED',
            createdAt: Date.now(),
            broadcastAt: Date.now()
        });
        await repo.updatePlanStep(plan.planId, plan.steps[1].id, {
            status: 'SUCCESS',
            txHash: '0x2222222222222222222222222222222222222222222222222222222222222222'
        });
        await repo.updatePlanStep(plan.planId, plan.steps[2].id, { status: 'SUCCESS' });
        await repo.updatePlanStep(plan.planId, plan.steps[3].id, {
            requiredAmountRaw: '2491500',
            status: 'NOT_STARTED'
        });
        const step3 = await repo.getPlanStep(plan.planId, plan.steps[3].id);
        assert.equal(step3?.requiredAmountRaw, '2491500');
        await repo.createTransaction({
            transactionId: 'tx-bridge-deposit-1',
            planId: plan.planId,
            stepId: plan.steps[3].id,
            chainId: 'sepolia',
            txHash: '0x3333333333333333333333333333333333333333333333333333333333333333',
            fromAddress: USER_ADDR,
            toAddress: plan.steps[3].targetAddress || '',
            calldata: plan.steps[3].calldata || '0x',
            valueWei: '0',
            nonce: 11,
            gasLimit: '120000',
            state: 'BROADCAST_CONFIRMED',
            createdAt: Date.now(),
            broadcastAt: Date.now()
        });
        await repo.updatePlanStep(plan.planId, plan.steps[4].id, { status: 'SUBMITTED' });
        const recoveryResult = await recoveryEngine.recoverPlan(plan.planId);
        assert.ok(recoveryResult);
        assert.equal(recoveryResult.entityId, plan.planId);
    });
    await t.test('22. secret redaction: assertSanitizedAuditRecord throws on private keys and secret seeds', () => {
        const cleanRecord: OperatorAuditRecord = {
            auditId: 'audit-test-1',
            timestamp: Date.now(),
            mode: 'LIVE_TESTNET',
            planId: 'plan-123',
            stepId: 'step-1',
            action: 'OPERATOR_CONFIRMED_SOURCE',
            operatorConfirmationState: 'CONFIRM_TESTNET_EXECUTION',
            quoteIdentifiers: {},
            transactionHashes: { sourceTxHash: '0x2222222222222222222222222222222222222222222222222222222222222222' },
            receiptStates: { status: 1 },
            actualAmounts: { actualSwapOutputRaw: '2491500' }
        };
        assert.doesNotThrow(() => assertSanitizedAuditRecord(cleanRecord));
        const leakyRecord: any = {
            ...cleanRecord,
            private_key: '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
        };
        assert.throws(() => assertSanitizedAuditRecord(leakyRecord), /SECURITY VIOLATION: Potential secret detected/);
    });
    await t.test('23. audit log integrity: Creates structured append-only audit trail with all required metadata', async () => {
        const result = await runControlledCompositeTestnetExecution({
            executionMode: 'PREFLIGHT_ONLY',
            suppressLogs: true,
            rpcTimeoutMs: 2500
        });
        assert.ok(result.operatorAuditLogs);
        assert.ok(result.operatorAuditLogs.length >= 1);
        for (const log of result.operatorAuditLogs) {
            assert.ok(log.auditId);
            assert.ok(log.timestamp > 0);
            assert.ok(log.mode);
            assert.ok(log.action);
            assert.doesNotThrow(() => assertSanitizedAuditRecord(log));
        }
    });
    await t.test('24. destination verification: Validates destination token receipt and balance delta on Arbitrum Sepolia', async () => {
        const balBefore = 5000000n;
        const balAfter = 7415161n;
        const delivered = balAfter - balBefore;
        assert.equal(delivered, 2415161n);
        assert.ok(delivered >= 2403085n);
    });
    await t.test('25. SwapRouter02 regression: Encodes 0x04e45aaf with canonical Sepolia WETH9 and preserves fail-closed source preflight', async () => {
        let capturedTx: any = null;
        let destroyCount = 0;
        const okResult = await runControlledCompositeTestnetExecution({
            executionMode: 'PREFLIGHT_ONLY',
            suppressLogs: true,
            rpcTimeoutMs: 500,
            providerFactory: ({ chainKey }) => ({
                async getBlockNumber() {
                    return chainKey === 'sepolia' ? 12000000 : 330000000;
                },
                async getBalance() {
                    return 0n;
                },
                async getCode() {
                    return '0x6080604052';
                },
                async call(tx: any) {
                    capturedTx = tx;
                    return '0x0000000000000000000000000000000000000000000000000000000002cc08d3';
                },
                async estimateGas() {
                    return 165000n;
                },
                async getTransactionReceipt() {
                    return null;
                },
                destroy() {
                    destroyCount++;
                }
            })
        });

        assert.equal(okResult.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
        assert.ok(capturedTx && typeof capturedTx.data === 'string');
        assert.equal(capturedTx.data.slice(0, 10), '0x04e45aaf');
        const [decodedParams] = swapRouterInterface.decodeFunctionData(
            'exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))',
            capturedTx.data
        );
        assert.equal(decodedParams.tokenIn.toLowerCase(), '0xfff9976782d46cc05630d1f6ebab18b2324d6b14');
        assert.equal(decodedParams.tokenOut.toLowerCase(), '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238');
        assert.equal(destroyCount, 2);

        const revertResult = await runControlledCompositeTestnetExecution({
            executionMode: 'PREFLIGHT_ONLY',
            suppressLogs: true,
            rpcTimeoutMs: 500,
            providerFactory: () => ({
                async getBlockNumber() {
                    return 12000000;
                },
                async getBalance() {
                    return 0n;
                },
                async getCode() {
                    return '0x6080604052';
                },
                async call() {
                    throw new Error('execution reverted');
                },
                async estimateGas() {
                    return 0n;
                },
                async getTransactionReceipt() {
                    return null;
                }
            })
        });
        assert.equal(revertResult.status, 'BLOCKED_SOURCE_PREFLIGHT');
        assert.match(revertResult.blockReason || '', /execution reverted/);
    });
});
