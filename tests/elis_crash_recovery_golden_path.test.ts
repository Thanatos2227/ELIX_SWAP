import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import * as fs from 'fs';
import { SQLiteCrossChainStateRepository } from '../packages/execution/src/persistence/sqliteRepository';
import { GoldenPathCrashRecoveryCoordinator, GoldenPathAdapter } from '../packages/execution/src/crosschain/goldenPathCrashRecoveryCoordinator';
import { ExecutionPlan } from '../packages/types/src';
import { Interface } from 'ethers';
const TEST_DB_DIR = path.join(__dirname, '..', 'temp_test_dbs');
function getTempDbPath(testName: string): string {
    if (!fs.existsSync(TEST_DB_DIR)) {
        fs.mkdirSync(TEST_DB_DIR, { recursive: true });
    }
    return path.join(TEST_DB_DIR, `crash_recovery_${testName}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.db`);
}
function removeTempDb(dbPath: string): void {
    try {
        if (fs.existsSync(dbPath))
            fs.unlinkSync(dbPath);
    }
    catch { }
}
const OPERATOR_WALLET = '0xd2206dB611d5677c8552A9DCBaDf3077aDB4Af88';
const POLYGON_USDC = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const MINED_SOURCE_SWAP_TX = '0xbeaa1d786b82b5639bc89f0357dd00fd4f6ef801385a30f2a0e916e2f6bc60c0';
const MINED_APPROVAL_TX = '0x49247a7d4a59df80339c283406855d9ac6faa2e0ca1cc6cb61f19263e6b66c69';
const MINED_BRIDGE_DEPOSIT_TX = '0x6cdc877e7a12b0cefb05c480d507115456fef3a339908cf67484aa65103c99c8';
const MINED_DESTINATION_FILL_TX = '0xc3f73e3f169d66bfa29af744725e0b4eb3f9f321e29e144a5845eab074e0f3b5';
function createMockGoldenPlan(planId: string): ExecutionPlan {
    return {
        planId,
        routeId: 'route-polygon-arbitrum-golden-path',
        routeType: 'CROSS_CHAIN_COMPOSITE',
        sourceChainId: 'polygon',
        destinationChainId: 'arbitrum',
        approvalTarget: '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0',
        tokenIn: {
            address: '0x0000000000000000000000000000000000001010',
            name: 'Polygon Ecosystem Token',
            symbol: 'POL',
            decimals: 18,
            chainId: 'polygon',
            verificationTier: 'VERIFIED_CANONICAL'
        },
        tokenOut: {
            address: ARBITRUM_USDC,
            name: 'USD Coin',
            symbol: 'USDC',
            decimals: 6,
            chainId: 'arbitrum',
            verificationTier: 'VERIFIED_CANONICAL'
        },
        expectedAmountInRaw: '5000000000000000000',
        expectedAmountOutRaw: '542968',
        minimumAmountOutRaw: '505151',
        isExecutable: true,
        diagnostics: [],
        steps: [
            {
                id: 'step-1-source-swap',
                type: 'SOURCE_SWAP',
                title: 'Polygon POL -> USDC Swap',
                description: 'Swap 5.0 POL for USDC on Uniswap V3',
                chainId: 'polygon',
                numericChainId: 137,
                executionEnvironment: 'EVM',
                outputTokenAddress: POLYGON_USDC,
                outputTokenSymbol: 'USDC',
                expectedAmountOutRaw: '553197',
                minimumAmountOutRaw: '500000',
                status: 'NOT_STARTED',
                dependencies: [],
                retryPolicy: { maxRetries: 1, backoffMs: 1000, timeoutMs: 2000 }
            },
            {
                id: 'step-2-output-extract',
                type: 'VALIDATION',
                title: 'Extract Mined Output',
                description: 'Extract exact USDC mined from transfer event',
                chainId: 'polygon',
                numericChainId: 137,
                executionEnvironment: 'OFF_CHAIN',
                status: 'NOT_STARTED',
                dependencies: ['step-1-source-swap'],
                retryPolicy: { maxRetries: 1, backoffMs: 1000, timeoutMs: 2000 }
            },
            {
                id: 'step-3-quote-refresh',
                type: 'BRIDGE_QUOTE_REFRESH',
                title: 'Refresh Across Bridge Quote',
                description: 'Fetch fresh bridge quote with exact mined amount',
                chainId: 'polygon',
                numericChainId: 137,
                executionEnvironment: 'OFF_CHAIN',
                requiredTokenAddress: POLYGON_USDC,
                status: 'NOT_STARTED',
                dependencies: ['step-2-output-extract'],
                retryPolicy: { maxRetries: 1, backoffMs: 1000, timeoutMs: 2000 }
            },
            {
                id: 'step-4-token-approval',
                type: 'APPROVAL',
                title: 'Approve USDC to Across SpokePool',
                description: 'Bounded approval for exact mined USDC',
                chainId: 'polygon',
                numericChainId: 137,
                executionEnvironment: 'EVM',
                requiredTokenAddress: POLYGON_USDC,
                approvalTarget: '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0',
                status: 'NOT_STARTED',
                dependencies: ['step-3-quote-refresh'],
                retryPolicy: { maxRetries: 1, backoffMs: 1000, timeoutMs: 2000 }
            },
            {
                id: 'step-5-bridge-deposit',
                type: 'BRIDGE_DEPOSIT',
                title: 'Across V3 Deposit',
                description: 'Deposit USDC into Across SpokePool for Arbitrum relay',
                chainId: 'polygon',
                numericChainId: 137,
                executionEnvironment: 'EVM',
                requiredTokenAddress: POLYGON_USDC,
                approvalTarget: '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0',
                status: 'NOT_STARTED',
                dependencies: ['step-4-token-approval'],
                retryPolicy: { maxRetries: 1, backoffMs: 1000, timeoutMs: 2000 }
            },
            {
                id: 'step-6-relay-tracking',
                type: 'BRIDGE_RELAY_WAIT',
                title: 'Across Relay Wait',
                description: 'Poll Across API for fill transaction on Arbitrum One',
                chainId: 'arbitrum',
                numericChainId: 42161,
                executionEnvironment: 'OFF_CHAIN',
                status: 'NOT_STARTED',
                dependencies: ['step-5-bridge-deposit'],
                retryPolicy: { maxRetries: 1, backoffMs: 1000, timeoutMs: 2000 }
            },
            {
                id: 'step-7-dest-verify',
                type: 'DESTINATION_VERIFY',
                title: 'Destination On-Chain Verification',
                description: 'Authoritatively verify fill receipt on Arbitrum One',
                chainId: 'arbitrum',
                numericChainId: 42161,
                executionEnvironment: 'EVM',
                status: 'NOT_STARTED',
                dependencies: ['step-6-relay-tracking'],
                retryPolicy: { maxRetries: 1, backoffMs: 1000, timeoutMs: 2000 }
            }
        ],
        currentStepIndex: 0,
        overallStatus: 'IDLE',
        createdAt: Date.now(),
        updatedAt: Date.now()
    };
}
function createMockAdapter(counts: {
    swapCalls: number;
    quoteCalls: number;
    approvalCalls: number;
    depositCalls: number;
    relayCalls: number;
    verifyCalls: number;
}): GoldenPathAdapter {
    const erc20Iface = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
    const transferLog = erc20Iface.encodeEventLog(erc20Iface.getEvent('Transfer')!, ['0x3000000000000000000000000000000000000003', OPERATOR_WALLET, 553197n]);
    const destTransferLog = erc20Iface.encodeEventLog(erc20Iface.getEvent('Transfer')!, ['0x7E63A5f1a8F0B4d0934B2f2327DAED3F6bb2ee75', OPERATOR_WALLET, 542968n]);
    const minedSourceReceipt = {
        status: 1,
        transactionHash: MINED_SOURCE_SWAP_TX,
        blockNumber: 94206631,
        logs: [
            {
                address: POLYGON_USDC,
                topics: transferLog.topics,
                data: transferLog.data
            }
        ]
    };
    return {
        executeSourceSwap: async () => {
            counts.swapCalls++;
            return {
                hash: MINED_SOURCE_SWAP_TX,
                receipt: minedSourceReceipt
            };
        },
        fetchSourceReceipt: async () => minedSourceReceipt,
        fetchFreshBridgeQuote: async (_minedAmountRaw: string) => {
            counts.quoteCalls++;
            return {
                calldata: '0xmock_across_deposit_calldata_fresh',
                expectedOutput: '542968',
                minDestinationAmountRaw: '505151'
            };
        },
        executeApproval: async (_spender: string, _amount: bigint) => {
            counts.approvalCalls++;
            return {
                hash: MINED_APPROVAL_TX,
                receipt: { status: 1, blockNumber: 94206633 }
            };
        },
        checkAllowance: async (_spender: string) => {
            return 0n;
        },
        executeBridgeDeposit: async (_calldata: string) => {
            counts.depositCalls++;
            return {
                hash: MINED_BRIDGE_DEPOSIT_TX,
                receipt: { status: 1, blockNumber: 94206635 }
            };
        },
        pollAcrossRelay: async (_depositTxHash: string) => {
            counts.relayCalls++;
            return {
                fillTxHash: MINED_DESTINATION_FILL_TX,
                status: 'filled'
            };
        },
        fetchDestinationReceipt: async (_fillTxHash: string) => {
            counts.verifyCalls++;
            return {
                status: 1,
                transactionHash: MINED_DESTINATION_FILL_TX,
                blockNumber: 440381615,
                gasUsed: 89124n,
                logs: [
                    {
                        address: ARBITRUM_USDC,
                        topics: destTransferLog.topics,
                        data: destTransferLog.data
                    }
                ]
            };
        },
        fetchDestinationBlockNumber: async () => 440381620
    };
}
function seedGoldenIntent(repo: SQLiteCrossChainStateRepository, plan: ExecutionPlan, nonce: string): Promise<void> {
    return repo.createIntent({
        intentId: plan.planId,
        userAddress: OPERATOR_WALLET,
        sourceChainId: plan.sourceChainId,
        destinationChainId: plan.destinationChainId,
        sourceTokenAddress: POLYGON_USDC,
        sourceTokenSymbol: 'USDC',
        destinationTokenAddress: ARBITRUM_USDC,
        destinationTokenSymbol: 'USDC',
        amountInRaw: plan.expectedAmountInRaw,
        expectedAmountOutRaw: plan.expectedAmountOutRaw,
        minAmountOutRaw: plan.minimumAmountOutRaw,
        provider: 'ACROSS',
        routeId: plan.routeId,
        nonce,
        deadline: Math.floor(Date.now() / 1000) + 3600,
        status: 'CREATED',
        createdAt: Date.now(),
        updatedAt: Date.now()
    });
}
test('ELIS — PHASE 1 TASK 24: CRASH RECOVERY & SETTLEMENT IDEMPOTENCY SUITE', async (t) => {
    await t.test('1. Phase 1 Crash Recovery: Crashed after source swap mined -> restart recovers and NEVER rebroadcasts swap', async () => {
        const dbPath = getTempDbPath('phase_1');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo1 = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-phase-1');
            await repo1.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo1.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo1, plan, 'nonce-phase-1');
            const coord1 = new GoldenPathCrashRecoveryCoordinator({ repository: repo1, adapter });
            const res1 = await coord1.executeOrResume('plan-phase-1', { stopAfterPhase: 'PHASE_1_SOURCE_SWAP_MINED' });
            assert.equal(res1.phase, 'PHASE_1_SOURCE_SWAP_MINED');
            assert.equal(res1.sourceTxHash, MINED_SOURCE_SWAP_TX);
            assert.equal(res1.actionsPerformed.sourceSwapBroadcasted, true);
            assert.equal(counts.swapCalls, 1);
            repo1.close();
            const repo2 = new SQLiteCrossChainStateRepository(dbPath);
            const coord2 = new GoldenPathCrashRecoveryCoordinator({ repository: repo2, adapter });
            const res2 = await coord2.executeOrResume('plan-phase-1');
            assert.equal(res2.status, 'DESTINATION_SETTLED');
            assert.equal(res2.phase, 'PHASE_8_SETTLEMENT_COMPLETED');
            assert.equal(res2.sourceTxHash, MINED_SOURCE_SWAP_TX);
            assert.equal(res2.destinationTxHash, MINED_DESTINATION_FILL_TX);
            assert.equal(res2.actionsPerformed.sourceSwapBroadcasted, false);
            assert.equal(counts.swapCalls, 1);
            assert.equal(counts.depositCalls, 1);
            repo2.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('2. Phase 2 Crash Recovery: Crashed after output extracted -> restart preserves mined output and proceeds', async () => {
        const dbPath = getTempDbPath('phase_2');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo1 = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-phase-2');
            await repo1.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo1.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo1, plan, 'nonce-phase-2');
            const coord1 = new GoldenPathCrashRecoveryCoordinator({ repository: repo1, adapter });
            const res1 = await coord1.executeOrResume('plan-phase-2', { stopAfterPhase: 'PHASE_2_OUTPUT_EXTRACTED' });
            assert.equal(res1.phase, 'PHASE_2_OUTPUT_EXTRACTED');
            assert.equal(res1.actualMinedOutputRaw, '553197');
            repo1.close();
            const repo2 = new SQLiteCrossChainStateRepository(dbPath);
            const coord2 = new GoldenPathCrashRecoveryCoordinator({ repository: repo2, adapter });
            const res2 = await coord2.executeOrResume('plan-phase-2');
            assert.equal(res2.status, 'DESTINATION_SETTLED');
            assert.equal(res2.actionsPerformed.sourceSwapBroadcasted, false);
            assert.equal(counts.swapCalls, 1);
            assert.equal(res2.destinationTxHash, MINED_DESTINATION_FILL_TX);
            repo2.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('3. Phase 3 Crash Recovery: Crashed after bridge quote refreshed -> restart reuses refreshed quote', async () => {
        const dbPath = getTempDbPath('phase_3');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo1 = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-phase-3');
            await repo1.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo1.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo1, plan, 'nonce-phase-3');
            const coord1 = new GoldenPathCrashRecoveryCoordinator({ repository: repo1, adapter });
            const res1 = await coord1.executeOrResume('plan-phase-3', { stopAfterPhase: 'PHASE_3_QUOTE_REFRESHED' });
            assert.equal(res1.phase, 'PHASE_3_QUOTE_REFRESHED');
            assert.equal(counts.quoteCalls, 1);
            repo1.close();
            const repo2 = new SQLiteCrossChainStateRepository(dbPath);
            const coord2 = new GoldenPathCrashRecoveryCoordinator({ repository: repo2, adapter });
            const res2 = await coord2.executeOrResume('plan-phase-3');
            assert.equal(res2.status, 'DESTINATION_SETTLED');
            assert.equal(res2.actionsPerformed.sourceSwapBroadcasted, false);
            assert.equal(res2.actionsPerformed.bridgeQuoteRefreshed, false);
            assert.equal(counts.quoteCalls, 1);
            repo2.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('4. Phase 4 Crash Recovery: Crashed after token approval mined -> restart NEVER rebroadcasts approval', async () => {
        const dbPath = getTempDbPath('phase_4');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo1 = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-phase-4');
            await repo1.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo1.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo1, plan, 'nonce-phase-4');
            const coord1 = new GoldenPathCrashRecoveryCoordinator({ repository: repo1, adapter });
            const res1 = await coord1.executeOrResume('plan-phase-4', { stopAfterPhase: 'PHASE_4_APPROVAL_MINED' });
            assert.equal(res1.phase, 'PHASE_4_APPROVAL_MINED');
            assert.equal(res1.approvalTxHash, MINED_APPROVAL_TX);
            assert.equal(counts.approvalCalls, 1);
            repo1.close();
            const repo2 = new SQLiteCrossChainStateRepository(dbPath);
            const coord2 = new GoldenPathCrashRecoveryCoordinator({ repository: repo2, adapter });
            const res2 = await coord2.executeOrResume('plan-phase-4');
            assert.equal(res2.status, 'DESTINATION_SETTLED');
            assert.equal(res2.actionsPerformed.approvalBroadcasted, false);
            assert.equal(counts.approvalCalls, 1);
            assert.equal(counts.depositCalls, 1);
            repo2.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('5. Phase 5 Crash Recovery: Crashed after Across deposit mined -> restart NEVER rebroadcasts deposit', async () => {
        const dbPath = getTempDbPath('phase_5');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo1 = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-phase-5');
            await repo1.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo1.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo1, plan, 'nonce-phase-5');
            const coord1 = new GoldenPathCrashRecoveryCoordinator({ repository: repo1, adapter });
            const res1 = await coord1.executeOrResume('plan-phase-5', { stopAfterPhase: 'PHASE_5_DEPOSIT_MINED' });
            assert.equal(res1.phase, 'PHASE_5_DEPOSIT_MINED');
            assert.equal(res1.bridgeTxHash, MINED_BRIDGE_DEPOSIT_TX);
            assert.equal(counts.depositCalls, 1);
            repo1.close();
            const repo2 = new SQLiteCrossChainStateRepository(dbPath);
            const coord2 = new GoldenPathCrashRecoveryCoordinator({ repository: repo2, adapter });
            const res2 = await coord2.executeOrResume('plan-phase-5');
            assert.equal(res2.status, 'DESTINATION_SETTLED');
            assert.equal(res2.actionsPerformed.bridgeDepositBroadcasted, false);
            assert.equal(counts.depositCalls, 1);
            assert.equal(res2.destinationTxHash, MINED_DESTINATION_FILL_TX);
            repo2.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('6. Phase 6 Crash Recovery: Crashed while waiting for Across relay -> restart resumes tracking and verifies destination', async () => {
        const dbPath = getTempDbPath('phase_6');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo1 = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-phase-6');
            await repo1.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo1.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo1, plan, 'nonce-phase-6');
            const coord1 = new GoldenPathCrashRecoveryCoordinator({ repository: repo1, adapter });
            const res1 = await coord1.executeOrResume('plan-phase-6', { stopAfterPhase: 'PHASE_6_RELAY_WAITING' });
            assert.equal(res1.phase, 'PHASE_6_RELAY_WAITING');
            assert.equal(res1.destinationTxHash, MINED_DESTINATION_FILL_TX);
            repo1.close();
            const repo2 = new SQLiteCrossChainStateRepository(dbPath);
            const coord2 = new GoldenPathCrashRecoveryCoordinator({ repository: repo2, adapter });
            const res2 = await coord2.executeOrResume('plan-phase-6');
            assert.equal(res2.status, 'DESTINATION_SETTLED');
            assert.equal(res2.actionsPerformed.bridgeDepositBroadcasted, false);
            assert.equal(res2.actionsPerformed.destinationReceiptVerified, true);
            assert.equal(res2.destinationTxHash, MINED_DESTINATION_FILL_TX);
            repo2.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('7. Phase 7 Crash Recovery: Crashed after destination receipt fetched -> restart completes settlement recording', async () => {
        const dbPath = getTempDbPath('phase_7');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo1 = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-phase-7');
            await repo1.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo1.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo1, plan, 'nonce-phase-7');
            const coord1 = new GoldenPathCrashRecoveryCoordinator({ repository: repo1, adapter });
            const res1 = await coord1.executeOrResume('plan-phase-7', { stopAfterPhase: 'PHASE_7_DESTINATION_VERIFIED' });
            assert.equal(res1.phase, 'PHASE_7_DESTINATION_VERIFIED');
            assert.equal(res1.destinationBlockNumber, 440381615);
            repo1.close();
            const repo2 = new SQLiteCrossChainStateRepository(dbPath);
            const coord2 = new GoldenPathCrashRecoveryCoordinator({ repository: repo2, adapter });
            const res2 = await coord2.executeOrResume('plan-phase-7');
            assert.equal(res2.status, 'DESTINATION_SETTLED');
            assert.equal(res2.actionsPerformed.settlementRecorded, true);
            assert.equal(res2.settled, true);
            const settlement = await repo2.getSettlement('plan-phase-7');
            assert.ok(settlement);
            assert.equal(settlement?.verified, true);
            assert.equal(settlement?.destinationTxHash, MINED_DESTINATION_FILL_TX);
            repo2.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('8. Phase 8 Crash Recovery: Process terminates after settlement -> restart immediately returns settled', async () => {
        const dbPath = getTempDbPath('phase_8');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo1 = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-phase-8');
            await repo1.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo1.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo1, plan, 'nonce-phase-8');
            const coord1 = new GoldenPathCrashRecoveryCoordinator({ repository: repo1, adapter });
            const res1 = await coord1.executeOrResume('plan-phase-8');
            assert.equal(res1.status, 'DESTINATION_SETTLED');
            repo1.close();
            const repo2 = new SQLiteCrossChainStateRepository(dbPath);
            const coord2 = new GoldenPathCrashRecoveryCoordinator({ repository: repo2, adapter });
            const res2 = await coord2.executeOrResume('plan-phase-8');
            assert.equal(res2.status, 'DESTINATION_SETTLED');
            assert.equal(res2.settled, true);
            assert.equal(res2.actionsPerformed.sourceSwapBroadcasted, false);
            assert.equal(res2.actionsPerformed.approvalBroadcasted, false);
            assert.equal(res2.actionsPerformed.bridgeDepositBroadcasted, false);
            assert.equal(counts.swapCalls, 1);
            assert.equal(counts.depositCalls, 1);
            repo2.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('9. Settlement Idempotency: Calling reconciliation/settlement multiple times produces identical result with 0 duplicate transactions', async () => {
        const dbPath = getTempDbPath('idempotency');
        try {
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const adapter = createMockAdapter(counts);
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-idempotency');
            await repo.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo, plan, 'nonce-idempotency');
            const coord = new GoldenPathCrashRecoveryCoordinator({ repository: repo, adapter });
            const run1 = await coord.executeOrResume('plan-idempotency');
            assert.equal(run1.status, 'DESTINATION_SETTLED');
            assert.equal(run1.settled, true);
            assert.equal(counts.swapCalls, 1);
            assert.equal(counts.approvalCalls, 1);
            assert.equal(counts.depositCalls, 1);
            const run2 = await coord.executeOrResume('plan-idempotency');
            assert.equal(run2.status, 'DESTINATION_SETTLED');
            assert.equal(run2.settled, true);
            assert.equal(run2.destinationTxHash, run1.destinationTxHash);
            assert.equal(run2.sourceTxHash, run1.sourceTxHash);
            assert.equal(run2.bridgeTxHash, run1.bridgeTxHash);
            assert.equal(counts.swapCalls, 1, 'No additional swap calls on second invocation');
            assert.equal(counts.approvalCalls, 1, 'No additional approval calls on second invocation');
            assert.equal(counts.depositCalls, 1, 'No additional deposit calls on second invocation');
            assert.equal(run2.actionsPerformed.sourceSwapBroadcasted, false);
            assert.equal(run2.actionsPerformed.approvalBroadcasted, false);
            assert.equal(run2.actionsPerformed.bridgeDepositBroadcasted, false);
            assert.equal(run2.actionsPerformed.destinationReceiptVerified, false);
            const run3 = await coord.executeOrResume('plan-idempotency');
            assert.equal(run3.status, 'DESTINATION_SETTLED');
            assert.equal(counts.swapCalls, 1);
            assert.equal(counts.approvalCalls, 1);
            assert.equal(counts.depositCalls, 1);
            const settlement = await repo.getSettlement('plan-idempotency');
            assert.ok(settlement);
            assert.equal(settlement?.verified, true);
            assert.equal(settlement?.destinationTxHash, MINED_DESTINATION_FILL_TX);
            assert.equal(settlement?.actualAmountRaw, '542968');
            repo.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
    await t.test('10. Fail-Closed Invariant: Missing adapter capability prevents corrupted execution state', async () => {
        const dbPath = getTempDbPath('fail_closed');
        try {
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-fail-closed');
            await repo.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo, plan, 'nonce-fail-closed');
            const defectiveAdapter: GoldenPathAdapter = {};
            const coord = new GoldenPathCrashRecoveryCoordinator({ repository: repo, adapter: defectiveAdapter });
            await assert.rejects(async () => {
                await coord.executeOrResume('plan-fail-closed');
            }, /Adapter missing executeSourceSwap capability/);
            const storedPlan = await repo.getExecutionPlan('plan-fail-closed');
            assert.notEqual(storedPlan?.overallStatus, 'COMPLETED');
            assert.equal(storedPlan?.overallStatus, 'IDLE');
            repo.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });

    await t.test('11. Task 106: Missing source receipt on submission or crash resume fails closed without fabricating 553197', async () => {
        const dbPath = getTempDbPath('task106_missing_source_receipt');
        try {
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-t106-missing-src');
            await repo.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo, plan, 'nonce-t106-1');

            const pendingAdapter: GoldenPathAdapter = {
                executeSourceSwap: async () => ({ hash: MINED_SOURCE_SWAP_TX, receipt: null }),
                fetchSourceReceipt: async () => null
            };
            const coord = new GoldenPathCrashRecoveryCoordinator({ repository: repo, adapter: pendingAdapter });
            const res = await coord.executeOrResume(plan.planId);
            assert.equal(res.status, 'IN_PROGRESS');
            assert.equal(res.sourceTxStatus, 'SUBMITTED');
            assert.equal(res.actualMinedOutputRaw, undefined);
            assert.equal(res.settled, false);

            // Re-run resume: fetchSourceReceipt still null -> STATUS_UNKNOWN, never '553197'
            await repo.updatePlanStep(plan.planId, 'step-1-source-swap', { status: 'SUCCESS', txHash: MINED_SOURCE_SWAP_TX });
            const resumeRes = await coord.executeOrResume(plan.planId);
            assert.equal(resumeRes.status, 'STATUS_UNKNOWN');
            assert.equal(resumeRes.actualMinedOutputRaw, undefined);
            assert.equal(resumeRes.settled, false);
            assert.equal(await repo.getSettlement(plan.planId), null);
            repo.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });

    await t.test('12. Task 106: Reverted source swap and reverted destination receipt produce FAILED with zero settlement recorded', async () => {
        const dbPath = getTempDbPath('task106_reverted');
        try {
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const planSrcRev = createMockGoldenPlan('plan-t106-src-rev');
            await repo.saveExecutionPlan(planSrcRev);
            for (const s of planSrcRev.steps)
                await repo.savePlanStep(planSrcRev.planId, s);
            await seedGoldenIntent(repo, planSrcRev, 'nonce-t106-2a');
            const srcRevertCoord = new GoldenPathCrashRecoveryCoordinator({
                repository: repo,
                adapter: {
                    executeSourceSwap: async () => ({
                        hash: MINED_SOURCE_SWAP_TX,
                        receipt: { status: 0, transactionHash: MINED_SOURCE_SWAP_TX, blockNumber: 94206631, logs: [] }
                    })
                }
            });
            const srcRevRes = await srcRevertCoord.executeOrResume(planSrcRev.planId);
            assert.equal(srcRevRes.status, 'FAILED');
            assert.equal(srcRevRes.sourceTxStatus, 'REVERTED');
            assert.equal(srcRevRes.settled, false);
            assert.equal(await repo.getSettlement(planSrcRev.planId), null);

            const planDstRev = createMockGoldenPlan('plan-t106-dst-rev');
            await repo.saveExecutionPlan(planDstRev);
            for (const s of planDstRev.steps)
                await repo.savePlanStep(planDstRev.planId, s);
            await seedGoldenIntent(repo, planDstRev, 'nonce-t106-2b');
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const baseAdapter = createMockAdapter(counts);
            const dstRevertCoord = new GoldenPathCrashRecoveryCoordinator({
                repository: repo,
                adapter: {
                    ...baseAdapter,
                    fetchDestinationReceipt: async () => ({
                        status: 0,
                        transactionHash: MINED_DESTINATION_FILL_TX,
                        blockNumber: 440381615,
                        logs: []
                    })
                }
            });
            const dstRevRes = await dstRevertCoord.executeOrResume(planDstRev.planId);
            assert.equal(dstRevRes.status, 'FAILED');
            assert.equal(dstRevRes.destinationTxStatus, 'REVERTED');
            assert.equal(dstRevRes.settled, false);
            assert.equal(await repo.getSettlement(planDstRev.planId), null);
            repo.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });

    await t.test('13. Task 106: Missing or empty-log destination receipt yields STATUS_UNKNOWN without fabricating 542968', async () => {
        const dbPath = getTempDbPath('task106_missing_dest');
        try {
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-t106-empty-dst');
            await repo.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo, plan, 'nonce-t106-3');
            const counts = { swapCalls: 0, quoteCalls: 0, approvalCalls: 0, depositCalls: 0, relayCalls: 0, verifyCalls: 0 };
            const baseAdapter = createMockAdapter(counts);

            const pendingDstCoord = new GoldenPathCrashRecoveryCoordinator({
                repository: repo,
                adapter: {
                    ...baseAdapter,
                    fetchDestinationReceipt: async () => null
                }
            });
            const pendingRes = await pendingDstCoord.executeOrResume(plan.planId);
            assert.equal(pendingRes.status, 'STATUS_UNKNOWN');
            assert.equal(pendingRes.actualDestinationOutputRaw, undefined);
            assert.equal(pendingRes.settled, false);
            assert.equal(await repo.getSettlement(plan.planId), null);

            const emptyLogsDstCoord = new GoldenPathCrashRecoveryCoordinator({
                repository: repo,
                adapter: {
                    ...baseAdapter,
                    fetchDestinationReceipt: async () => ({
                        status: 1,
                        transactionHash: MINED_DESTINATION_FILL_TX,
                        blockNumber: 440381615,
                        logs: []
                    })
                }
            });
            const emptyRes = await emptyLogsDstCoord.executeOrResume(plan.planId);
            assert.equal(emptyRes.status, 'STATUS_UNKNOWN');
            assert.equal(emptyRes.actualDestinationOutputRaw, undefined);
            assert.equal(emptyRes.settled, false);
            assert.equal(await repo.getSettlement(plan.planId), null);
            repo.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });

    await t.test('14. Task 106: Dynamic verified non-fixture output (612345 -> 601234) is preserved and unverified settlement is not promoted', async () => {
        const dbPath = getTempDbPath('task106_dynamic_output');
        try {
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const plan = createMockGoldenPlan('plan-t106-dynamic');
            await repo.saveExecutionPlan(plan);
            for (const s of plan.steps)
                await repo.savePlanStep(plan.planId, s);
            await seedGoldenIntent(repo, plan, 'nonce-t106-4');

            const erc20Iface = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
            const srcLog = erc20Iface.encodeEventLog(erc20Iface.getEvent('Transfer')!, ['0x3000000000000000000000000000000000000003', OPERATOR_WALLET, 612345n]);
            const dstLog = erc20Iface.encodeEventLog(erc20Iface.getEvent('Transfer')!, ['0x7E63A5f1a8F0B4d0934B2f2327DAED3F6bb2ee75', OPERATOR_WALLET, 601234n]);
            let quoteInput: string | undefined;
            const srcReceipt = {
                status: 1,
                transactionHash: MINED_SOURCE_SWAP_TX,
                blockNumber: 94206631,
                gasUsed: 141000n,
                logs: [{ address: POLYGON_USDC, topics: srcLog.topics, data: srcLog.data }]
            };
            const dynamicCoord = new GoldenPathCrashRecoveryCoordinator({
                repository: repo,
                adapter: {
                    executeSourceSwap: async () => ({ hash: MINED_SOURCE_SWAP_TX, receipt: srcReceipt }),
                    fetchSourceReceipt: async () => srcReceipt,
                    fetchFreshBridgeQuote: async (amt) => {
                        quoteInput = amt;
                        return { calldata: '0xabcdef01', expectedOutput: '601000', minDestinationAmountRaw: '595000' };
                    },
                    checkAllowance: async () => 1000000n,
                    executeBridgeDeposit: async () => ({ hash: MINED_BRIDGE_DEPOSIT_TX, receipt: { status: 1, blockNumber: 94206635 } }),
                    pollAcrossRelay: async () => ({ fillTxHash: MINED_DESTINATION_FILL_TX, status: 'filled' }),
                    fetchDestinationReceipt: async () => ({
                        status: 1,
                        transactionHash: MINED_DESTINATION_FILL_TX,
                        blockNumber: 440381616,
                        gasUsed: 91000n,
                        logs: [{ address: ARBITRUM_USDC, topics: dstLog.topics, data: dstLog.data }]
                    }),
                    fetchDestinationBlockNumber: async () => 440381620
                }
            });

            const res1 = await dynamicCoord.executeOrResume(plan.planId);
            assert.equal(quoteInput, '612345');
            assert.equal(res1.status, 'DESTINATION_SETTLED');
            assert.equal(res1.actualMinedOutputRaw, '612345');
            assert.equal(res1.actualDestinationOutputRaw, '601234');
            assert.equal(res1.settlementVerified, true);
            const settlement = await repo.getSettlement(plan.planId);
            assert.equal(settlement?.actualAmountRaw, '601234');

            // Unverified existing settlement must never be promoted on retry
            const unverifiedPlan = createMockGoldenPlan('plan-t106-unverified-seed');
            await repo.saveExecutionPlan(unverifiedPlan);
            await seedGoldenIntent(repo, unverifiedPlan, 'nonce-t106-unverified');
            await repo.recordSettlement({
                intentId: unverifiedPlan.planId,
                destinationTxHash: MINED_DESTINATION_FILL_TX,
                destinationChainId: 'arbitrum',
                tokenAddress: ARBITRUM_USDC,
                tokenSymbol: 'USDC',
                recipient: OPERATOR_WALLET,
                expectedAmountRaw: '542968',
                actualAmountRaw: '542968',
                verified: false,
                verifiedAt: Date.now()
            });
            const retryRes = await dynamicCoord.executeOrResume(unverifiedPlan.planId);
            assert.equal(retryRes.status, 'STATUS_UNKNOWN');
            assert.equal(retryRes.settled, false);
            assert.equal(retryRes.settlementVerified, false);
            repo.close();
        }
        finally {
            removeTempDb(dbPath);
        }
    });
});
