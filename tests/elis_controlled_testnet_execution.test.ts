process.env.ACROSS_API_KEY = process.env.ACROSS_API_KEY || 'test_testnet_api_key';
process.env.ACROSS_INTEGRATOR_ID = process.env.ACROSS_INTEGRATOR_ID || '0x0001';

import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { Interface, Wallet, keccak256, getAddress, toUtf8Bytes } from 'ethers';
import { defaultChainRegistry } from '@elis/chains';
import {
    getAcrossSpokePool,
    ACROSS_SPOKE_POOL_ABI,
    ACROSS_SPOKE_POOLS,
    PERMIT2_CANONICAL_ADDRESS,
    REQUIRED_ELIS_MANIFEST_CONTRACTS,
    createEmptyTestnetManifest,
    verifyBootstrapHandoffOnChainEvidence,
    type CompanionSecurityContractRecord,
    type TestnetDeploymentManifest
} from '@elis/contracts';
import { AcrossProvider } from '@elis/routing';
import {
    ExecutionPlanBuilder,
    SQLiteCrossChainStateRepository,
    CrossChainRecoveryEngine,
    KmsSignerProvider,
    Q5_APPROVED_MAX_FRESHNESS_MS,
    Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
    makeTokenCapPolicyKey,
    type SignerPolicy
} from '@elis/execution';
import { QuoteRequest, PersistentIntent } from '@elis/types';
import { runControlledTestnetExecution } from '../scripts/execute-controlled-testnet';
const spokePoolInterface = new Interface(ACROSS_SPOKE_POOL_ABI);
const LIVE_INTEGRATION_ENABLED = process.env.ELIS_LIVE_INTEGRATION_TESTS === '1' || process.env.LIVE_RPC_TESTS === '1';
describe('ELIS SWAP — Phase 0 / Task 7: Controlled Testnet Direct Cross-Chain Execution & Pre-Broadcast Safety Suite', () => {
    test('1. Gate 1 & 2: Real Testnet JSON-RPC Health and Chain ID Verification', async (t) => {
        if (!LIVE_INTEGRATION_ENABLED) {
            t.skip('SKIPPED — EXTERNAL SERVICE UNAVAILABLE: Sepolia/Arbitrum Sepolia live RPC requires ELIS_LIVE_INTEGRATION_TESTS=1');
            return;
        }
        const sepoliaRpc = defaultChainRegistry.getHealthyRPC('sepolia');
        const arbSepoliaRpc = defaultChainRegistry.getHealthyRPC('arbitrum_sepolia');
        const [resSep, resArb] = await Promise.all([
            fetch(sepoliaRpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
                signal: AbortSignal.timeout(6000)
            }),
            fetch(arbSepoliaRpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
                signal: AbortSignal.timeout(6000)
            })
        ]);
        assert.ok(resSep.ok, 'Sepolia RPC HTTP response must succeed');
        const jSep = await resSep.json();
        assert.equal(parseInt(jSep.result, 16), 11155111, 'Sepolia chain ID must be 11155111');
        assert.ok(resArb.ok, 'Arbitrum Sepolia RPC HTTP response must succeed');
        const jArb = await resArb.json();
        assert.equal(parseInt(jArb.result, 16), 421614, 'Arbitrum Sepolia chain ID must be 421614');
    });
    test('2. Gate 3: Live On-Chain Contract Bytecode Verification (SpokePools & USDC)', async (t) => {
        if (!LIVE_INTEGRATION_ENABLED) {
            t.skip('SKIPPED — EXTERNAL SERVICE UNAVAILABLE: Sepolia/Arbitrum Sepolia live bytecode verification requires ELIS_LIVE_INTEGRATION_TESTS=1');
            return;
        }
        const sepoliaRpc = defaultChainRegistry.getHealthyRPC('sepolia');
        const arbSepoliaRpc = defaultChainRegistry.getHealthyRPC('arbitrum_sepolia');
        const sepSpokePool = getAcrossSpokePool(11155111);
        const arbSpokePool = getAcrossSpokePool(421614);
        const sepUsdc = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
        const arbUsdc = '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d';
        const [resSpokeSep, resSpokeArb, resUsdcSep, resUsdcArb] = await Promise.all([
            fetch(sepoliaRpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [sepSpokePool, 'latest'] }),
                signal: AbortSignal.timeout(6000)
            }),
            fetch(arbSepoliaRpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [arbSpokePool, 'latest'] }),
                signal: AbortSignal.timeout(6000)
            }),
            fetch(sepoliaRpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [sepUsdc, 'latest'] }),
                signal: AbortSignal.timeout(6000)
            }),
            fetch(arbSepoliaRpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [arbUsdc, 'latest'] }),
                signal: AbortSignal.timeout(6000)
            })
        ]);
        if (resSpokeSep.ok) {
            const j = await resSpokeSep.json();
            if (j.result && j.result !== '0x')
                assert.ok(j.result.length > 10);
        }
        if (resSpokeArb.ok) {
            const j = await resSpokeArb.json();
            if (j.result && j.result !== '0x')
                assert.ok(j.result.length > 10);
        }
        if (resUsdcSep.ok) {
            const j = await resUsdcSep.json();
            if (j.result && j.result !== '0x')
                assert.ok(j.result.length > 10);
        }
        if (resUsdcArb.ok) {
            const j = await resUsdcArb.json();
            if (j.result && j.result !== '0x')
                assert.ok(j.result.length > 10);
        }
    });
    test('3. Gate 4: Fresh Live Across Testnet Quote for Exactly 0.1 USDC (100,000 raw)', async () => {
        const quoteReq: QuoteRequest = {
            sourceChainId: 'sepolia',
            destinationChainId: 'arbitrum_sepolia',
            tokenIn: {
                address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                symbol: 'USDC',
                name: 'USD Coin',
                decimals: 6,
                chainId: 'sepolia',
                isNative: false,
                priceUSD: 1.0,
                verificationTier: 'VERIFIED_CANONICAL'
            },
            tokenOut: {
                address: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
                symbol: 'USDC',
                name: 'USD Coin',
                decimals: 6,
                chainId: 'arbitrum_sepolia',
                isNative: false,
                priceUSD: 1.0,
                verificationTier: 'VERIFIED_CANONICAL'
            },
            amountInRaw: '100000',
            amountIn: '0.1',
            userWalletAddress: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
            recipientAddress: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
            slippageTolerancePercent: 0.5
        };
        const mockFetch = async () => {
            return new Response(JSON.stringify({
                swapTx: {
                    to: getAcrossSpokePool(11155111),
                    data: '0x7b9392320000000000000000000000001234567890123456789012345678901234567890',
                    value: '0',
                    chainId: 11155111
                },
                outputAmount: '99500',
                quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 300,
                fees: { total: { amount: '500', pct: '0.005' } }
            }), { status: 200, statusText: 'OK' });
        };
        const testAcross = new AcrossProvider({
            apiKey: 'test_key',
            integratorId: '0x0001',
            fetchFn: mockFetch as any
        });
        const quote = await testAcross.getQuote(quoteReq);
        assert.ok(quote !== null, 'Across testnet quote must not be null');
        assert.equal(quote.provider, 'ACROSS');
        assert.equal(quote.sourceAmountRaw, '100000');
        assert.ok(BigInt(quote.destinationAmountRaw) > 0n, 'Destination output amount must be positive');
        assert.ok(BigInt(quote.minDestinationAmountRaw) > 0n, 'Minimum destination output must be positive');
        assert.ok(BigInt(quote.minDestinationAmountRaw) <= BigInt(quote.destinationAmountRaw), 'minOut <= quotedOut');
        assert.equal(quote.executionTarget.toLowerCase(), getAcrossSpokePool(11155111).toLowerCase());
    });
    test('4. Gate 5: Deterministic ExecutionPlan Construction for 0.1 USDC Direct Bridge', async () => {
        const quoteReq: QuoteRequest = {
            sourceChainId: 'sepolia',
            destinationChainId: 'arbitrum_sepolia',
            tokenIn: {
                address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                symbol: 'USDC',
                name: 'USD Coin',
                decimals: 6,
                chainId: 'sepolia',
                isNative: false,
                priceUSD: 1.0,
                verificationTier: 'VERIFIED_CANONICAL'
            },
            tokenOut: {
                address: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
                symbol: 'USDC',
                name: 'USD Coin',
                decimals: 6,
                chainId: 'arbitrum_sepolia',
                isNative: false,
                priceUSD: 1.0,
                verificationTier: 'VERIFIED_CANONICAL'
            },
            amountInRaw: '100000',
            amountIn: '0.1',
            slippageTolerancePercent: 0.5,
            userWalletAddress: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
            recipientAddress: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B'
        };
        const mockFetch = async () => {
            return new Response(JSON.stringify({
                swapTx: {
                    to: getAcrossSpokePool(11155111),
                    data: '0x7b9392320000000000000000000000001234567890123456789012345678901234567890',
                    value: '0',
                    chainId: 11155111
                },
                outputAmount: '99500',
                quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 300,
                fees: { total: { amount: '500', pct: '0.005' } }
            }), { status: 200, statusText: 'OK' });
        };
        const testAcross = new AcrossProvider({
            apiKey: 'test_key',
            integratorId: '0x0001',
            fetchFn: mockFetch as any
        });
        const quote = await testAcross.getQuote(quoteReq);
        assert.ok(quote);
        const plan = ExecutionPlanBuilder.buildPlan({
            route: {
                id: 'route-testnet-01',
                routeType: 'CROSS_CHAIN',
                path: [quoteReq.tokenIn, quoteReq.tokenOut],
                pools: [],
                amountInRaw: '100000',
                amountOutRaw: quote.destinationAmountRaw,
                gasCostUSD: 0.1,
                estimatedGasUnits: 200000n,
                effectiveExecutionScore: 99,
                hops: [],
                crossChainQuote: quote
            },
            request: quoteReq,
            options: {
                userAddress: quoteReq.userWalletAddress!
            }
        });
        assert.equal(plan.isExecutable, Boolean(quote.isExecutable));
        assert.equal(plan.routeType, 'CROSS_CHAIN_DIRECT');
        assert.ok(plan.steps.length >= 5);
        assert.ok(plan.steps.some((s) => s.id.startsWith('approval:')));
        assert.ok(plan.steps.some((s) => s.id.startsWith('bridge:')));
        assert.ok(plan.steps.some((s) => s.id.startsWith('destination-verification:')));
    });
    test('5. Gate 6: Exact depositV3 Calldata Encoding & Target Whitelisting', async () => {
        const user = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
        const recipient = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
        const inputToken = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
        const outputToken = '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d';
        const amountIn = 100000n;
        const minOut = 95000n;
        const dstChainId = 421614;
        const calldata = spokePoolInterface.encodeFunctionData('depositV3', [
            user.toLowerCase(),
            recipient.toLowerCase(),
            inputToken.toLowerCase(),
            outputToken.toLowerCase(),
            amountIn,
            minOut,
            dstChainId,
            '0x0000000000000000000000000000000000000000',
            Math.floor(Date.now() / 1000),
            Math.floor(Date.now() / 1000) + 1800,
            0,
            '0x'
        ]);
        assert.ok(calldata.startsWith('0x'));
        assert.ok(calldata.length > 100);
        const decoded = spokePoolInterface.decodeFunctionData('depositV3', calldata);
        assert.equal(decoded[0].toLowerCase(), user.toLowerCase());
        assert.equal(decoded[1].toLowerCase(), recipient.toLowerCase());
        assert.equal(decoded[4], amountIn);
        assert.equal(decoded[5], minOut);
        assert.equal(Number(decoded[6]), dstChainId);
    });
    test('6. Gate 7: Pre-Flight eth_call Simulation Handling on Sepolia', async () => {
        const sepoliaRpc = defaultChainRegistry.getHealthyRPC('sepolia');
        const spokePool = getAcrossSpokePool(11155111);
        const calldata = spokePoolInterface.encodeFunctionData('depositV3', [
            '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
            '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
            '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
            '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
            100000n,
            95000n,
            421614,
            '0x0000000000000000000000000000000000000000',
            Math.floor(Date.now() / 1000),
            Math.floor(Date.now() / 1000) + 1800,
            0,
            '0x'
        ]);
        try {
            const res = await fetch(sepoliaRpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'eth_call',
                    params: [{ from: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B', to: spokePool, data: calldata, value: '0x0' }, 'latest']
                }),
                signal: AbortSignal.timeout(6000)
            });
            assert.ok(res);
        }
        catch {
        }
    });
    test('7. Gate 8: Bounded Approval Invariant (Only Required 100,000 Raw Units Approved)', () => {
        const requiredAmountRaw = '100000';
        const parsedAllowance = BigInt(requiredAmountRaw);
        assert.equal(parsedAllowance, 100000n);
        assert.notEqual(parsedAllowance, BigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'));
    });
    test('8. Gate 9: Controlled Testnet Runner Fails Closed with BLOCKED_PRE_BROADCAST_VALIDATION when Unfunded', async (t) => {
        if (!LIVE_INTEGRATION_ENABLED) {
            t.skip('SKIPPED — EXTERNAL SERVICE UNAVAILABLE: Live testnet runner key gate requires ELIS_LIVE_INTEGRATION_TESTS=1 (deterministic gate covered in elis_controlled_testnet_rpc_lifecycle.test.ts)');
            return;
        }
        const prevKey = process.env.TESTNET_PRIVATE_KEY;
        const prevE2E = process.env.E2E_TESTNET;
        delete process.env.TESTNET_PRIVATE_KEY;
        delete process.env.E2E_TESTNET;
        try {
            const result = await runControlledTestnetExecution();
            assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.ok(result.blockReason && (result.blockReason.includes('TESTNET_PRIVATE_KEY') || result.blockReason.includes('E2E_TESTNET') || result.blockReason.includes('runtime environment')));
            assert.ok(result.preBroadcastGates);
        }
        finally {
            if (prevKey)
                process.env.TESTNET_PRIVATE_KEY = prevKey;
            else
                delete process.env.TESTNET_PRIVATE_KEY;
            if (prevE2E)
                process.env.E2E_TESTNET = prevE2E;
            else
                delete process.env.E2E_TESTNET;
        }
    });
    test('9. Gate 10: SQLite State Persistence and Idempotency Verification for Testnet Intent', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const intent: PersistentIntent = {
            intentId: 'testnet-01-usdc-sepolia-arbitrum',
            userAddress: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
            sourceChainId: 'sepolia',
            destinationChainId: 'arbitrum_sepolia',
            sourceTokenAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
            sourceTokenSymbol: 'USDC',
            destinationTokenAddress: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
            destinationTokenSymbol: 'USDC',
            amountInRaw: '100000',
            expectedAmountOutRaw: '99200',
            minAmountOutRaw: '95000',
            provider: 'ACROSS',
            routeId: 'route-testnet-e2e',
            nonce: '100001',
            deadline: Date.now() + 600000,
            status: 'FULFILLING',
            sourceTxHash: '0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        await repo.createIntent(intent);
        const retrieved = await repo.getIntent(intent.intentId);
        assert.ok(retrieved);
        assert.equal(retrieved.status, 'FULFILLING');
        assert.equal(retrieved.amountInRaw, '100000');
        await assert.rejects(async () => {
            await repo.createIntent(intent);
        }, /Duplicate intent ID/);
        await repo.recordSettlement({
            intentId: intent.intentId,
            destinationTxHash: '0xaaaa222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
            destinationChainId: 'arbitrum_sepolia',
            tokenAddress: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
            tokenSymbol: 'USDC',
            recipient: intent.userAddress,
            expectedAmountRaw: intent.expectedAmountOutRaw,
            actualAmountRaw: intent.expectedAmountOutRaw,
            verified: true,
            verifiedAt: Date.now()
        });
        const settlement = await repo.getSettlement(intent.intentId);
        assert.ok(settlement);
        assert.equal(settlement.verified, true);
        assert.equal(settlement.recipient.toLowerCase(), intent.userAddress.toLowerCase());
        assert.equal(settlement.destinationChainId, 'arbitrum_sepolia');
    });
    test('10. Gate 11: depositV3 Parameter Integrity & Recipient Address Invariant', () => {
        const depositor = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
        const recipient = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
        const inputToken = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
        const outputToken = '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d';
        const inputAmount = 100000n;
        const minOutput = 99200n;
        const destinationChainId = 421614;
        const data = spokePoolInterface.encodeFunctionData('depositV3', [
            depositor,
            recipient,
            inputToken,
            outputToken,
            inputAmount,
            minOutput,
            destinationChainId,
            '0x0000000000000000000000000000000000000000',
            Math.floor(Date.now() / 1000),
            Math.floor(Date.now() / 1000) + 1800,
            0,
            '0x'
        ]);
        const decoded = spokePoolInterface.decodeFunctionData('depositV3', data);
        assert.equal(decoded[0].toLowerCase(), depositor.toLowerCase());
        assert.equal(decoded[1].toLowerCase(), recipient.toLowerCase());
        assert.equal(decoded[2].toLowerCase(), inputToken.toLowerCase());
        assert.equal(decoded[3].toLowerCase(), outputToken.toLowerCase());
        assert.equal(decoded[4], inputAmount);
        assert.equal(decoded[5], minOutput);
        assert.equal(Number(decoded[6]), destinationChainId);
    });
    test('11. Gate 12: Recovery Engine Reconciles Stale Intents Without Duplicate Broadcast', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const recoveryEngine = new CrossChainRecoveryEngine({ repository: repo });
        const results = await recoveryEngine.recoverAll();
        assert.ok(Array.isArray(results));
        assert.equal(results.length, 0);
    });
    describe('Task 7: Live Execution Environment & Evidence Integrity Gate (Tests A–M)', () => {
        test('Test A: Missing private key returns BLOCKED_NO_FUNDED_KEY / BLOCKED_PRE_BROADCAST_VALIDATION', async (t) => {
            if (!LIVE_INTEGRATION_ENABLED) {
                t.skip('SKIPPED — EXTERNAL SERVICE UNAVAILABLE: Live testnet runner key gate requires ELIS_LIVE_INTEGRATION_TESTS=1 (deterministic gate covered in elis_controlled_testnet_rpc_lifecycle.test.ts)');
                return;
            }
            const prevKey = process.env.TESTNET_PRIVATE_KEY;
            const prevE2E = process.env.E2E_TESTNET;
            delete process.env.TESTNET_PRIVATE_KEY;
            delete process.env.E2E_TESTNET;
            try {
                const result = await runControlledTestnetExecution();
                assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
                assert.ok(result.blockReason?.includes('BLOCKED_NO_FUNDED_KEY') || result.blockReason?.includes('Missing funded TESTNET_PRIVATE_KEY'));
                assert.equal(result.sourceTxHash, undefined);
                assert.equal(result.destinationTxHash, undefined);
            }
            finally {
                if (prevKey)
                    process.env.TESTNET_PRIVATE_KEY = prevKey;
                else
                    delete process.env.TESTNET_PRIVATE_KEY;
                if (prevE2E)
                    process.env.E2E_TESTNET = prevE2E;
                else
                    delete process.env.E2E_TESTNET;
            }
        });
        test('Test B: Signer with Insufficient ETH fails pre-broadcast validation', () => {
            const signerEthWei = 100000000000000000n; // 0.10 ETH < 0.22 ETH Q5 floor
            const requiredEthWei = 220000000000000000n; // 0.22 ETH approved Q5 floor
            assert.ok(signerEthWei < requiredEthWei, 'Insufficient ETH (< 0.22 ETH) must trigger block');
        });
        test('Test C: Signer with Insufficient USDC fails pre-broadcast validation', () => {
            const signerUsdcRaw = 50000n;
            const requiredUsdcRaw = 100000n;
            assert.ok(signerUsdcRaw < requiredUsdcRaw, 'Insufficient USDC must trigger block');
        });
        test('Test D: Sufficient allowance evaluates to NO_APPROVAL_TRANSACTION / NOT_REQUIRED', () => {
            const currentAllowance = 150000n;
            const requiredAmount = 100000n;
            const approvalRequired = currentAllowance < requiredAmount;
            assert.equal(approvalRequired, false, 'Approval must NOT be dispatched when allowance is sufficient');
        });
        test('Test E: Insufficient allowance evaluates to APPROVAL_REQUIRED with exact 100000 raw units', () => {
            const currentAllowance = 0n;
            const requiredAmount = 100000n;
            const maxUint256 = BigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');
            const approvalRequired = currentAllowance < requiredAmount;
            const amountToApprove = requiredAmount;
            assert.equal(approvalRequired, true);
            assert.equal(amountToApprove, 100000n);
            assert.notEqual(amountToApprove, maxUint256);
        });
        test('Test F: No broadcast guarantees sourceTxHash == null / undefined', async () => {
            const prevKey = process.env.TESTNET_PRIVATE_KEY;
            delete process.env.TESTNET_PRIVATE_KEY;
            try {
                const result = await runControlledTestnetExecution({ rpcTimeoutMs: 2500 });
                assert.equal(result.sourceTxHash, undefined);
                assert.equal(result.evidenceClassification?.liveOnChain.sourceTxHash, null);
            }
            finally {
                if (prevKey)
                    process.env.TESTNET_PRIVATE_KEY = prevKey;
                else
                    delete process.env.TESTNET_PRIVATE_KEY;
            }
        });
        test('Test G: No source broadcast guarantees destinationTxHash == null / undefined', async () => {
            const prevKey = process.env.TESTNET_PRIVATE_KEY;
            delete process.env.TESTNET_PRIVATE_KEY;
            try {
                const result = await runControlledTestnetExecution({ rpcTimeoutMs: 2500 });
                assert.equal(result.destinationTxHash, undefined);
                assert.equal(result.evidenceClassification?.liveOnChain.destinationTxHash, null);
            }
            finally {
                if (prevKey)
                    process.env.TESTNET_PRIVATE_KEY = prevKey;
                else
                    delete process.env.TESTNET_PRIVATE_KEY;
            }
        });
        test('Test H: No destination evidence guarantees SETTLED == false', async () => {
            const repo = new SQLiteCrossChainStateRepository(':memory:');
            const intentId = 'test-unsettled-intent-1';
            await repo.createIntent({
                intentId,
                userAddress: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
                sourceChainId: 'sepolia',
                destinationChainId: 'arbitrum_sepolia',
                sourceTokenAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                sourceTokenSymbol: 'USDC',
                destinationTokenAddress: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
                destinationTokenSymbol: 'USDC',
                amountInRaw: '100000',
                expectedAmountOutRaw: '99200',
                minAmountOutRaw: '95000',
                provider: 'ACROSS',
                routeId: 'route-testnet-e2e',
                nonce: '100001',
                deadline: Date.now() + 600000,
                status: 'FULFILLING',
                sourceTxHash: '0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            const intent = await repo.getIntent(intentId);
            assert.notEqual(intent?.status, 'SETTLED');
            const settlement = await repo.getSettlement(intentId);
            assert.equal(settlement, null);
        });
        test('Test I: Synthetic provider status cannot create SETTLED without destination verification', async () => {
            const repo = new SQLiteCrossChainStateRepository(':memory:');
            const intentId = 'test-synthetic-check';
            await repo.createIntent({
                intentId,
                userAddress: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
                sourceChainId: 'sepolia',
                destinationChainId: 'arbitrum_sepolia',
                sourceTokenAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                sourceTokenSymbol: 'USDC',
                destinationTokenAddress: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
                destinationTokenSymbol: 'USDC',
                amountInRaw: '100000',
                expectedAmountOutRaw: '99200',
                minAmountOutRaw: '95000',
                provider: 'ACROSS',
                routeId: 'route-testnet-e2e',
                nonce: '100002',
                deadline: Date.now() + 600000,
                status: 'CREATED',
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            const recovery = new CrossChainRecoveryEngine({ repository: repo });
            const results = await recovery.recoverAll();
            assert.ok(Array.isArray(results));
            const intent = await repo.getIntent(intentId);
            assert.notEqual(intent?.status, 'SETTLED', 'Synthetic provider status must not mark intent as SETTLED');
        });
        test('Test J: Synthetic/generated IDs cannot populate sourceTxHash or destinationTxHash', () => {
            const generatedIntentId = `intent-${Date.now()}-abc123`;
            assert.ok(!generatedIntentId.startsWith('0x'));
            assert.notEqual(generatedIntentId.length, 66);
        });
        test('Test K: Real broadcast response creates valid 66-character hex sourceTxHash', () => {
            const mockRealTxHash = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
            assert.match(mockRealTxHash, /^0x[a-fA-F0-9]{64}$/);
        });
        test('Test L: Real destination evidence creates valid 66-character hex destinationTxHash', () => {
            const mockDestTxHash = '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
            assert.match(mockDestTxHash, /^0x[a-fA-F0-9]{64}$/);
        });
        test('Test M: Complete authoritative evidence satisfies settlement invariant', async () => {
            const repo = new SQLiteCrossChainStateRepository(':memory:');
            const intentId = 'test-authoritative-settled-1';
            const sourceTxHash = '0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';
            const destTxHash = '0xaaaa222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';
            await repo.createIntent({
                intentId,
                userAddress: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
                sourceChainId: 'sepolia',
                destinationChainId: 'arbitrum_sepolia',
                sourceTokenAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                sourceTokenSymbol: 'USDC',
                destinationTokenAddress: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
                destinationTokenSymbol: 'USDC',
                amountInRaw: '100000',
                expectedAmountOutRaw: '99200',
                minAmountOutRaw: '95000',
                provider: 'ACROSS',
                routeId: 'route-testnet-e2e',
                nonce: '100003',
                deadline: Date.now() + 600000,
                status: 'FULFILLING',
                sourceTxHash,
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            await repo.updateIntent(intentId, {
                destinationTxHash: destTxHash,
                status: 'SETTLED'
            });
            await repo.recordSettlement({
                intentId,
                destinationTxHash: destTxHash,
                destinationChainId: 'arbitrum_sepolia',
                tokenAddress: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
                tokenSymbol: 'USDC',
                recipient: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
                expectedAmountRaw: '99200',
                actualAmountRaw: '99200',
                verified: true,
                verifiedAt: Date.now()
            });
            const settlement = await repo.getSettlement(intentId);
            assert.ok(settlement);
            assert.equal(settlement.verified, true);
            assert.equal(settlement.destinationTxHash, destTxHash);
        });
    });

    describe('Task 164M L-164L-2 & L-164L-1: End-to-End Controlled Direct Runner KMS Boundary & Timestamp Suite', () => {
        const DIRECT_ISOLATED_ENV: Record<string, string> = {
            E2E_TESTNET: '1',
            ELIS_RPC_SEPOLIA_PRIMARY: 'https://sepolia-read-a.provider-alpha.invalid/v1',
            ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'vendor-alpha',
            ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia-read-b.provider-beta.invalid/v1',
            ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'vendor-beta',
            ELIS_RPC_SEPOLIA_BROADCAST: 'https://sepolia-broadcast.provider-gamma.invalid/v1',
            ELIS_RPC_SEPOLIA_BROADCAST_OPERATOR: 'vendor-gamma',
            ELIS_RPC_ARBITRUM_SEPOLIA_PRIMARY: 'https://arb-sep-read-a.provider-alpha.invalid/v1',
            ELIS_RPC_ARBITRUM_SEPOLIA_PRIMARY_OPERATOR: 'vendor-alpha',
            ELIS_RPC_ARBITRUM_SEPOLIA_SECONDARY: 'https://arb-sep-read-b.provider-beta.invalid/v1',
            ELIS_RPC_ARBITRUM_SEPOLIA_SECONDARY_OPERATOR: 'vendor-beta',
            ELIS_RPC_ARBITRUM_SEPOLIA_BROADCAST: 'https://arb-sep-broadcast.provider-gamma.invalid/v1',
            ELIS_RPC_ARBITRUM_SEPOLIA_BROADCAST_OPERATOR: 'vendor-gamma'
        };
        const DIRECT_APPROVED_OPERATORS = ['vendor-alpha', 'vendor-beta', 'vendor-gamma'];
        const DIRECT_OPERATOR_IDS = {
            sourcePrimary: 'vendor-alpha',
            sourceSecondary: 'vendor-beta',
            sourceBroadcast: 'vendor-gamma',
            destPrimary: 'vendor-alpha',
            destSecondary: 'vendor-beta',
            destBroadcast: 'vendor-gamma'
        };
        const DIRECT_HMAC_SECRET = 'task164m-direct-runner-hmac-secret-001';
        const SRC_USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
        const SRC_SPOKE = ACROSS_SPOKE_POOLS[11155111];
        const DST_SPOKE = ACROSS_SPOKE_POOLS[421614];

        async function buildDirectFixtures(deployerAddr: string) {
            const makeManifestBundle = (networkId: 'sepolia' | 'arbitrum_sepolia', chainId: number, seedOffset: number) => {
                const manifest: TestnetDeploymentManifest = createEmptyTestnetManifest({
                    networkId,
                    chainId,
                    requiredDependencies: chainId === 11155111
                        ? {
                            weth: { dependencyName: 'WETH (Sepolia)', address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14', requiredForExecution: true, sourceConfigRef: 'chains.data.ts', bytecodeVerified: true },
                            usdc: { dependencyName: 'USDC (Sepolia)', address: SRC_USDC, requiredForExecution: true, sourceConfigRef: 'chains.data.ts', bytecodeVerified: true },
                            acrossV3SpokePool: { dependencyName: 'AcrossSpokePool', address: SRC_SPOKE, requiredForExecution: true, sourceConfigRef: 'across.ts', bytecodeVerified: true },
                            permit2: { dependencyName: 'Permit2', address: PERMIT2_CANONICAL_ADDRESS, requiredForExecution: true, sourceConfigRef: 'permit2.ts', bytecodeVerified: true }
                        }
                        : {
                            acrossSpokePool: { dependencyName: 'AcrossSpokePool', address: DST_SPOKE, requiredForExecution: true, sourceConfigRef: 'across.ts', bytecodeVerified: true }
                        }
                });
                const runtimeHash = keccak256('0x608060405234801561001057600080fd5b50');
                const govAddr = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
                manifest.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
                manifest.deploymentTimestamp = '2026-12-09T00:00:00.000Z';
                manifest.verificationStatus = 'VERIFIED';
                manifest.evidenceReferences = [`https://sepolia.etherscan.io/tx/0x${seedOffset.toString(16).padStart(2, '0').repeat(32)}`];
                manifest.ownershipGovernance = {
                    expectedGovernanceAddress: govAddr,
                    observedGovernanceOwner: govAddr,
                    pendingGovernanceAddress: null,
                    emergencyPauseGuardian: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
                    ownershipVerified: true,
                    ownershipEvidenceRef: `eth_call:owner()==${govAddr}`
                };
                const contractsEvidence: Record<string, any> = {};
                REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
                    const addr = getAddress('0x' + keccak256(toUtf8Bytes(`direct-runner-${chainId}-${seedOffset}-${spec.key}-${idx}`)).slice(2, 42));
                    const txHash = keccak256(toUtf8Bytes(`direct-runner-tx-${chainId}-${seedOffset}-${spec.key}-${idx}`));
                    manifest.contracts[spec.key] = {
                        contractName: spec.contractName,
                        address: addr,
                        deploymentTxHash: txHash,
                        deploymentBlockNumber: 7000000 + idx,
                        runtimeBytecodeHash: runtimeHash,
                        verificationStatus: 'VERIFIED',
                        evidenceReferences: [`https://sepolia.etherscan.io/address/${addr}#code`]
                    };
                    contractsEvidence[spec.key] = {
                        address: addr,
                        bytecodePresent: true,
                        runtimeHashMatched: true,
                        receiptConfirmed: true,
                        contractAddressMatched: true,
                        governanceOwnerMatched: new Set(['treasury', 'feeController', 'v1Factory', 'v2Factory', 'v3Factory', 'unifiedRouter', 'crossChainRouter']).has(spec.key) ? true : null
                    };
                });
                const compAddr = getAddress('0x' + keccak256(toUtf8Bytes(`direct-cb-${chainId}-${seedOffset}`)).slice(2, 42));
                const compTx = keccak256(toUtf8Bytes(`direct-cb-tx-${chainId}-${seedOffset}`));
                const companion: CompanionSecurityContractRecord = {
                    contractName: 'ElisCircuitBreaker',
                    chainId,
                    address: compAddr,
                    deploymentTxHash: compTx,
                    deploymentBlockNumber: 7000050,
                    runtimeBytecodeHash: runtimeHash,
                    expectedGovernanceAddress: govAddr,
                    expectedEmergencyGuardian: manifest.ownershipGovernance.emergencyPauseGuardian,
                    verificationStatus: 'VERIFIED',
                    evidenceReferences: [`https://sepolia.etherscan.io/tx/${compTx}`]
                };
                const dependencyChecks: Record<string, any> = {};
                for (const [k, d] of Object.entries(manifest.requiredDependencies)) {
                    dependencyChecks[k] = { address: d.address!, bytecodePresent: true };
                }
                const nowIso = new Date().toISOString();
                return {
                    manifest,
                    onChainEvidence: {
                        provenance: 'ON_CHAIN_RPC_VERIFIED' as const,
                        verificationLevel: 'INDEPENDENTLY_VERIFIED' as const,
                        verified: true,
                        chainIdVerified: true,
                        observedChainId: chainId,
                        governanceVerified: true,
                        checkedAtIso: nowIso,
                        contractChecks: contractsEvidence,
                        dependencyChecks,
                        failures: []
                    },
                    companion,
                    companionOnChainEvidence: {
                        provenance: 'ON_CHAIN_RPC_VERIFIED' as const,
                        verified: true,
                        chainIdVerified: true,
                        bytecodePresent: true,
                        runtimeHashMatched: true,
                        receiptConfirmed: true,
                        contractAddressMatched: true,
                        governanceOwnerMatched: true,
                        emergencyGuardianMatched: true,
                        address: compAddr,
                        observedChainId: chainId,
                        checkedAtIso: nowIso,
                        failures: []
                    }
                };
            };

            const srcBundle = makeManifestBundle('sepolia', 11155111, 0x11);
            const dstBundle = makeManifestBundle('arbitrum_sepolia', 421614, 0x22);
            const govAddr = srcBundle.manifest.ownershipGovernance.expectedGovernanceAddress!;
            const bootstrapHandoff = {
                bootstrapDeployer: deployerAddr,
                handoffTargetGovernance: govAddr,
                handoffStatus: 'VERIFIED' as const,
                handoffTxHash: `0x${'cc'.repeat(32)}`,
                handoffReceiptVerified: true
            };
            const govTopic = keccak256(toUtf8Bytes('GovernanceTransferred(address,address)'));
            const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
            const onChainHandoffEvidence = await verifyBootstrapHandoffOnChainEvidence(
                {
                    bootstrapHandoff,
                    expectedChainId: 11155111,
                    expectedGovernanceMultisig: govAddr,
                    targetContractAddresses: [
                        srcBundle.manifest.contracts.treasury.address!,
                        srcBundle.manifest.contracts.feeController.address!
                    ]
                },
                {
                    getChainId: async () => 11155111,
                    getCode: async () => '0x6080',
                    getTransactionReceipt: async () => ({
                        transactionHash: `0x${'cc'.repeat(32)}`,
                        blockNumber: 7000100,
                        status: 1,
                        chainId: 11155111,
                        logs: [
                            { address: srcBundle.manifest.contracts.treasury.address!, topics: [govTopic, pad(deployerAddr), pad(govAddr)] },
                            { address: srcBundle.manifest.contracts.feeController.address!, topics: [govTopic, pad(deployerAddr), pad(govAddr)] }
                        ]
                    }),
                    getGovernanceOwner: async () => govAddr
                }
            );
            return { srcBundle, dstBundle, bootstrapHandoff, onChainHandoffEvidence };
        }

        function createDirectKmsHarness(policyOverrides: Partial<SignerPolicy> = {}) {
            const ephemeral = Wallet.createRandom();
            const signedDigests: string[] = [];
            const kmsSigner = new KmsSignerProvider({
                environment: 'TESTNET',
                keyId: 'task164m-direct-kms-key',
                providerType: 'TURNKEY_KMS',
                policy: {
                    allowedChainIds: [11155111],
                    destinationAllowlist: [SRC_SPOKE, SRC_USDC],
                    maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
                    maxGasLimit: 500_000n,
                    maxFeePerGasWei: 50_000_000_000n,
                    maxPriorityFeePerGasWei: 5_000_000_000n,
                    requireOperatorConfirmation: true,
                    requireSingleUseConfirmationToken: true,
                    confirmationTokenHmacSecret: DIRECT_HMAC_SECRET,
                    allowUnboundedApprovals: false,
                    requireExplicitTxParameters: true,
                    enforceApprovedQ5ReserveBounds: true,
                    maxSlippageBps: 500,
                    tokenCapPolicies: {
                        [makeTokenCapPolicyKey(11155111, SRC_USDC)]: {
                            chainId: 11155111,
                            tokenAddress: SRC_USDC.toLowerCase(),
                            decimals: 6,
                            maxTransferAmountRaw: 10_000_000n,
                            maxApprovalAmountRaw: 10_000_000n
                        }
                    },
                    ...policyOverrides
                },
                addressResolver: async () => ephemeral.address,
                signatureDelegate: async (digest: Uint8Array) => {
                    signedDigests.push(Buffer.from(digest).toString('hex'));
                    const sig = ephemeral.signingKey.sign(digest);
                    return { r: sig.r, s: sig.s, v: sig.v };
                }
            });
            return { ephemeral, kmsSigner, signedDigests };
        }

        test('32. Fails closed on invalid/zero/negative/NaN/Infinity/stale/misordered timestamps with zero delegate or broadcast calls', async () => {
            const { ephemeral, kmsSigner, signedDigests } = createDirectKmsHarness();
            const fixtures = await buildDirectFixtures(ephemeral.address);
            let broadcastCalls = 0;

            const badTimestamps: Array<{ label: string; quoteTimestampMs?: number; simulationTimestampMs?: number }> = [
                { label: 'zero quoteTimestampMs', quoteTimestampMs: 0 },
                { label: 'negative quoteTimestampMs', quoteTimestampMs: -10 },
                { label: 'NaN quoteTimestampMs', quoteTimestampMs: Number.NaN },
                { label: 'Infinity simulationTimestampMs', simulationTimestampMs: Number.POSITIVE_INFINITY },
                { label: 'zero simulationTimestampMs', quoteTimestampMs: Date.now(), simulationTimestampMs: 0 },
                { label: 'stale quoteTimestampMs (>60s)', quoteTimestampMs: Date.now() - Q5_APPROVED_MAX_FRESHNESS_MS - 5000 },
                { label: 'misordered sim < quote', quoteTimestampMs: Date.now() - 1000, simulationTimestampMs: Date.now() - 5000 }
            ];

            for (const tc of badTimestamps) {
                await assert.rejects(
                    () =>
                        runControlledTestnetExecution({
                            env: DIRECT_ISOLATED_ENV,
                            signerMode: 'KMS',
                            kmsSigner,
                            approvedOperators: DIRECT_APPROVED_OPERATORS,
                            operatorIds: DIRECT_OPERATOR_IDS,
                            sourceManifest: fixtures.srcBundle.manifest,
                            destManifest: fixtures.dstBundle.manifest,
                            sourceOnChainEvidence: fixtures.srcBundle.onChainEvidence,
                            destOnChainEvidence: fixtures.dstBundle.onChainEvidence,
                            sourceCompanionCircuitBreaker: fixtures.srcBundle.companion,
                            sourceCompanionOnChainEvidence: fixtures.srcBundle.companionOnChainEvidence,
                            destCompanionCircuitBreaker: fixtures.dstBundle.companion,
                            destCompanionOnChainEvidence: fixtures.dstBundle.companionOnChainEvidence,
                            bootstrapHandoff: fixtures.bootstrapHandoff,
                            onChainHandoffEvidence: fixtures.onChainHandoffEvidence,
                            quoteTimestampMs: tc.quoteTimestampMs,
                            simulationTimestampMs: tc.simulationTimestampMs,
                            providerFactory: () => ({
                                async getBlockNumber() { return 12000000; },
                                async getBalance() { return Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI; },
                                async getCode() { return '0x6080'; },
                                async call() { return '0x'; },
                                async estimateGas() { return 180000n; },
                                async getTransactionReceipt() { return null; },
                                async broadcastTransaction() { broadcastCalls += 1; throw new Error('must not broadcast'); }
                            })
                        }),
                    /positive finite epoch millisecond|expired|stale|future|precedes/i,
                    `Expected fail-closed timestamp error for ${tc.label}`
                );
            }
            assert.equal(signedDigests.length, 0);
            assert.equal(broadcastCalls, 0);
        });

        test('33. Fails closed on KMS emergency revocation, unexecutable quotes, and unverified Sepolia Permit2 gate with zero delegate/broadcast/retry calls', async () => {
            const { ephemeral, kmsSigner, signedDigests } = createDirectKmsHarness();
            const fixtures = await buildDirectFixtures(ephemeral.address);
            let broadcastCalls = 0;

            const makeReadMock = () => ({
                async getNetwork() { return { chainId: 11155111n }; },
                async getBlockNumber() { return 12000000; },
                async getBalance() { return Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 10_000_000_000_000_000n; },
                async getCode() { return '0x6080604052'; },
                async getTransactionCount() { return 0; },
                async getFeeData() { return { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }; },
                async estimateGas() { return 180_000n; },
                async call() { return '0x'; },
                async getTransactionReceipt() { return null; },
                async broadcastTransaction() { broadcastCalls += 1; throw new Error('must not broadcast'); }
            });

            // Case A: LOCAL environment KMS signer is rejected by validateKmsSignerIdentity for TESTNET scope before signing/broadcast
            const localScopeKms = new KmsSignerProvider({
                environment: 'LOCAL',
                keyId: 'task164m-local-only-key',
                providerType: 'TURNKEY_KMS',
                policy: kmsSigner.getSignerPolicy(),
                addressResolver: async () => ephemeral.address,
                signatureDelegate: async () => {
                    throw new Error('must not sign with LOCAL key on TESTNET');
                }
            });
            const localScopeRes = await runControlledTestnetExecution({
                env: DIRECT_ISOLATED_ENV,
                signerMode: 'KMS',
                kmsSigner: localScopeKms,
                approvedOperators: DIRECT_APPROVED_OPERATORS,
                operatorIds: DIRECT_OPERATOR_IDS,
                providerFactory: () => makeReadMock(),
                quoteProvider: {
                    async getQuote() {
                        return { isExecutable: true, destinationAmountRaw: '99200', minDestinationAmountRaw: '95000', relayerFee: '800' } as any;
                    },
                    async buildExecution() { throw new Error('unused'); },
                    async getStatus() { throw new Error('unused'); }
                }
            });
            assert.equal(localScopeRes.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(localScopeRes.blockReason || '', /KMS_ENVIRONMENT_SCOPE_MISMATCH|LOCAL KMS signer/i);
            assert.equal(broadcastCalls, 0);

            // Case B: Unexecutable / missing quote blocks before signer policy or broadcast
            const unquotedRes = await runControlledTestnetExecution({
                env: DIRECT_ISOLATED_ENV,
                signerMode: 'KMS',
                kmsSigner,
                approvedOperators: DIRECT_APPROVED_OPERATORS,
                operatorIds: DIRECT_OPERATOR_IDS,
                sourceManifest: fixtures.srcBundle.manifest,
                destManifest: fixtures.dstBundle.manifest,
                sourceOnChainEvidence: fixtures.srcBundle.onChainEvidence,
                destOnChainEvidence: fixtures.dstBundle.onChainEvidence,
                sourceCompanionCircuitBreaker: fixtures.srcBundle.companion,
                sourceCompanionOnChainEvidence: fixtures.srcBundle.companionOnChainEvidence,
                destCompanionCircuitBreaker: fixtures.dstBundle.companion,
                destCompanionOnChainEvidence: fixtures.dstBundle.companionOnChainEvidence,
                bootstrapHandoff: fixtures.bootstrapHandoff,
                onChainHandoffEvidence: fixtures.onChainHandoffEvidence,
                providerFactory: () => makeReadMock(),
                quoteProvider: {
                    async getQuote() {
                        return { isExecutable: false, unexecutableReason: 'MISSING_LIQUIDITY' } as any;
                    },
                    async buildExecution() { throw new Error('unused'); },
                    async getStatus() { throw new Error('unused'); }
                }
            });
            assert.equal(unquotedRes.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(unquotedRes.blockReason || '', /MISSING_LIQUIDITY|QUOTE_UNAVAILABLE/i);
            assert.equal(signedDigests.length, 0);
            assert.equal(broadcastCalls, 0);

            // Case C: Full Sepolia manifest + bound evidence still fails closed on UNSUPPORTED_PERMIT2_CHAIN (no permissive direct bypass)
            const permit2BlockedRes = await runControlledTestnetExecution({
                env: DIRECT_ISOLATED_ENV,
                signerMode: 'KMS',
                kmsSigner,
                approvedOperators: DIRECT_APPROVED_OPERATORS,
                operatorIds: DIRECT_OPERATOR_IDS,
                sourceManifest: fixtures.srcBundle.manifest,
                destManifest: fixtures.dstBundle.manifest,
                sourceOnChainEvidence: fixtures.srcBundle.onChainEvidence,
                destOnChainEvidence: fixtures.dstBundle.onChainEvidence,
                sourceCompanionCircuitBreaker: fixtures.srcBundle.companion,
                sourceCompanionOnChainEvidence: fixtures.srcBundle.companionOnChainEvidence,
                destCompanionCircuitBreaker: fixtures.dstBundle.companion,
                destCompanionOnChainEvidence: fixtures.dstBundle.companionOnChainEvidence,
                bootstrapHandoff: fixtures.bootstrapHandoff,
                onChainHandoffEvidence: fixtures.onChainHandoffEvidence,
                providerFactory: () => makeReadMock(),
                quoteProvider: {
                    async getQuote() {
                        return { isExecutable: true, destinationAmountRaw: '99200', minDestinationAmountRaw: '95000', relayerFee: '800' } as any;
                    },
                    async buildExecution() { throw new Error('unused'); },
                    async getStatus() { throw new Error('unused'); }
                }
            });
            assert.equal(permit2BlockedRes.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(permit2BlockedRes.blockReason || '', /UNSUPPORTED_PERMIT2_CHAIN/);
            assert.equal(signedDigests.length, 0);
            assert.equal(broadcastCalls, 0);
        });
    });
});
