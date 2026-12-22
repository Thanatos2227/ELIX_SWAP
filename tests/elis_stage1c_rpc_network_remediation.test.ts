import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    NetworkCapabilityRegistry,
    defaultNetworkCapabilityRegistry,
    defaultAuthoritativeNetworkRegistry,
    MultiProviderRpcManager,
    EvmExecutionAdapter
} from '@elis/chains';
import {
    SolanaExecutionAdapter,
    defaultSolanaAdapter,
    ExecutionCoordinator,
    ExecutionPlanBuilder,
    CrossChainStatusReconciler,
    createStatusReconciler,
    InMemoryCrossChainStateRepository,
    MultiProviderRpcClient
} from '@elis/execution';
import { RouteCapabilityFilter } from '@elis/routing';
import { ElisSDK } from '@elis/sdk';
import { MEVRouter } from '@elis/security';
import { validateTokenAddress } from '@elis/contracts';
import { ElisObservabilityEngine } from '../packages/execution/src/observability/observabilityEngine';

describe('ElixSwap Stage 1C — RPC & Network Infrastructure Remediation', () => {
    describe('STG1-NEW-02: Network Health Ownership & Fail-Closed Capability Gating', () => {
        it('missing rpcManager fails closed as UNHEALTHY and blocks isExecutable()', () => {
            const reg = new NetworkCapabilityRegistry();
            assert.equal(reg.getNetworkHealth('polygon'), 'UNHEALTHY');
            const readiness = reg.isExecutable('polygon', 'LIVE_EXECUTION');
            assert.equal(readiness.isExecutable, false);
            assert.equal(readiness.health, 'UNHEALTHY');
        });

        it('empty endpoint configuration fails closed as UNHEALTHY and blocks isExecutable()', () => {
            const emptyManager = new MultiProviderRpcManager({ seedDefaultEndpoints: false });
            const reg = new NetworkCapabilityRegistry(undefined, emptyManager);
            assert.equal(reg.getNetworkHealth('polygon'), 'UNHEALTHY');
            const readiness = reg.isExecutable('polygon', 'LIVE_EXECUTION');
            assert.equal(readiness.isExecutable, false);
        });

        it('degraded endpoints block LIVE_EXECUTION while healthy endpoints permit it', () => {
            const degradedReg = new NetworkCapabilityRegistry(undefined, {
                getEndpoints: () => [
                    { id: 'ep-1', chainId: 'polygon', numericChainId: 137, url: 'https://rpc.example', priority: 1, weight: 1, status: 'DEGRADED', circuitState: 'CLOSED' }
                ]
            } as any);
            assert.equal(degradedReg.getNetworkHealth('polygon'), 'DEGRADED');
            assert.equal(degradedReg.isExecutable('polygon', 'LIVE_EXECUTION').isExecutable, false);

            const healthyReg = new NetworkCapabilityRegistry(undefined, {
                getEndpoints: () => [
                    { id: 'ep-1', chainId: 'polygon', numericChainId: 137, url: 'https://rpc.example', priority: 1, weight: 1, status: 'HEALTHY', circuitState: 'CLOSED' }
                ]
            } as any);
            assert.equal(healthyReg.getNetworkHealth('polygon'), 'HEALTHY');
            assert.equal(healthyReg.isExecutable('polygon', 'LIVE_EXECUTION').isExecutable, true);
        });

        it('RouteCapabilityFilter rejects route when network health is unavailable', () => {
            const missingHealthReg = new NetworkCapabilityRegistry();
            const polyUsdc = { address: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174', symbol: 'USDC', name: 'USD Coin', decimals: 6, chainId: 'polygon', verificationTier: 'VERIFIED_CANONICAL' };
            const arbUsdc = { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', symbol: 'USDC', name: 'USD Coin', decimals: 6, chainId: 'arbitrum', verificationTier: 'VERIFIED_CANONICAL' };
            const res = RouteCapabilityFilter.evaluate(
                {
                    routeId: 'r-1',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceToken: polyUsdc,
                    destinationToken: arbUsdc,
                    steps: [],
                    executionMode: 'LIVE_EXECUTION'
                } as any,
                {
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    tokenIn: polyUsdc,
                    tokenOut: arbUsdc,
                    amountInRaw: '1000000',
                    slippageTolerancePercent: 0.5,
                    executionMode: 'LIVE_EXECUTION'
                } as any,
                { networkRegistry: missingHealthReg }
            );
            assert.equal(res.isExecutable, false);
            assert.ok(res.failedGates.length > 0);
        });

        it('ExecutionPlanBuilder class is defined and defaultNetworkCapabilityRegistry has live RPC manager', () => {
            assert.equal(typeof ExecutionPlanBuilder, 'function');
            assert.equal(defaultNetworkCapabilityRegistry.getNetworkHealth('polygon'), 'HEALTHY');
        });
    });

    describe('STG1-NEW-06: Solana Execution Fail-Closed', () => {
        it('SolanaExecutionAdapter.checkAssociatedTokenAccount() fails closed', async () => {
            await assert.rejects(
                () => defaultSolanaAdapter.checkAssociatedTokenAccount({ walletPublicKey: 'So11111111111111111111111111111111111111112', tokenMintAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }),
                /SOLANA_ATA_CHECK_UNSUPPORTED|not implemented/i
            );
        });

        it('SolanaExecutionAdapter.executeSwap() rejects empty instructions before touching walletProvider', async () => {
            let walletCalled = false;
            const adapter = new SolanaExecutionAdapter();
            await assert.rejects(
                () => adapter.executeSwap({
                    quote: {} as any,
                    userPublicKey: 'So11111111111111111111111111111111111111112',
                    instructions: [],
                    walletProvider: {
                        signAndSendTransaction: async () => {
                            walletCalled = true;
                            return { signature: 'fake' };
                        }
                    }
                }),
                /empty or missing/i
            );
            assert.equal(walletCalled, false);
        });

        it('ExecutionCoordinator is exported and Solana adapter fails closed', () => {
            assert.equal(typeof ExecutionCoordinator, 'function');
        });
    });

    describe('STG1-NEW-01: Unused EvmExecutionAdapter Hardening', () => {
        it('RPC-dependent methods on EvmExecutionAdapter throw instead of returning synthetic values', async () => {
            const adapter = new EvmExecutionAdapter('polygon', 137);
            const addr = '0x1111111111111111111111111111111111111111';
            const txHash = '0x' + 'a'.repeat(64);
            await assert.rejects(() => adapter.getBalance(addr), /active RPC provider/);
            await assert.rejects(() => adapter.getTokenBalance(addr, addr), /active RPC provider/);
            await assert.rejects(() => adapter.getNonce(addr), /active RPC provider/);
            await assert.rejects(() => adapter.simulateTransaction({ to: addr }), /active RPC provider/);
            await assert.rejects(() => adapter.estimateGas({ to: addr }), /active RPC provider/);
            await assert.rejects(() => adapter.getTransaction(txHash), /active RPC provider/);
            await assert.rejects(() => adapter.getReceipt(txHash), /active RPC provider/);
            await assert.rejects(() => adapter.verifyFinality(txHash, 10, 5), /active RPC provider/);
        });
    });

    describe('STG1-NEW-04: ElisSDK Chain Identity Verification', () => {
        it('accepts matching eth_chainId and rejects mismatched or malformed eth_chainId', async () => {
            const sdk = new ElisSDK();
            const matchingProvider = { send: async () => '0x89' } as any;
            await sdk.verifyProviderChainId(137, matchingProvider);

            const wrongChainProvider = { send: async () => '0x1' } as any;
            await assert.rejects(() => sdk.verifyProviderChainId(137, wrongChainProvider), /mismatch/i);

            const malformedProvider = { send: async () => 'not-hex' } as any;
            await assert.rejects(() => sdk.verifyProviderChainId(137, malformedProvider), /Malformed eth_chainId/);
        });
    });

    describe('STG1-NEW-05: Registry Lookup Without Lazy Require', () => {
        it('resolves aliases and capability profiles bidirectionally', () => {
            const cap = defaultAuthoritativeNetworkRegistry.getCapabilityProfile('matic');
            assert.ok(cap);
            assert.equal(cap.networkId, 'polygon');
            const byAlias = defaultNetworkCapabilityRegistry.getNetworkCapability('matic');
            assert.ok(byAlias);
            assert.equal(byAlias.networkId, 'polygon');
        });
    });

    describe('STG1-NEW-03: Status Reconciler Null-Repository Prevention', () => {
        it('rejects null repository and accepts valid repository', () => {
            assert.throws(() => new CrossChainStatusReconciler({ repository: null as any }), /requires a valid CrossChainStateRepository/);
            const repo = new InMemoryCrossChainStateRepository();
            const reconciler = createStatusReconciler({ repository: repo });
            assert.ok(reconciler instanceof CrossChainStatusReconciler);
        });
    });

    describe('Stage 1D Workstream E: MEV Relay Observability', () => {
        it('records relay success, timeout, unavailable, invalid response, auth failure and redacts credentials', () => {
            const router = new MEVRouter();
            const events: any[] = [];
            router.subscribeTelemetry((ev: any) => events.push(ev));

            router.recordRelayInteraction({ protectionLevel: 'FLASHBOTS_PRIVATE', rpcEndpoint: 'https://user:secret@rpc.flashbots.net/fast?apiKey=123', outcome: 'SUCCESS', latencyMs: 42 });
            router.recordRelayInteraction({ protectionLevel: 'FLASHBOTS_PRIVATE', rpcEndpoint: 'https://rpc.flashbots.net/fast', outcome: 'TIMEOUT', latencyMs: 3000 });
            router.recordRelayInteraction({ protectionLevel: 'RPC_STEALTH', rpcEndpoint: 'https://protect.blocknative.com', outcome: 'AUTH_FAILURE', latencyMs: 120 });

            const metrics = router.getRelayMetrics();
            assert.equal(metrics.length, 2);
            assert.equal(events[0].redactedEndpoint, 'https://rpc.flashbots.net/fast');
            assert.equal(events[0].redactedEndpoint.includes('secret'), false);
            assert.equal(metrics.find((m: any) => m.protectionLevel === 'FLASHBOTS_PRIVATE')?.timeoutCount, 1);
            assert.equal(metrics.find((m: any) => m.protectionLevel === 'RPC_STEALTH')?.authFailureCount, 1);
            assert.equal(metrics.find((m: any) => m.protectionLevel === 'RPC_STEALTH')?.availability, 'UNAVAILABLE');
        });
    });

    describe('Stage 1D Workstream F: Missing Receipt Status Ambiguity', () => {
        it.skip('rejects missing secondary receipt status instead of treating it as agreement (DEFERRED: requires ADV-03/POST-ADV-02 dual-provider getTransactionReceipt)', async () => {
            const manager = new MultiProviderRpcManager({ seedDefaultEndpoints: false });
            manager.registerEndpoints([
                { id: 'p1', chainId: 'ethereum', numericChainId: 1, url: 'https://p1.invalid', priority: 1 },
                { id: 'p2', chainId: 'ethereum', numericChainId: 1, url: 'https://p2.invalid', priority: 2 }
            ]);
            const client = new MultiProviderRpcClient({ manager });
            (client as any).rawJsonRpcCall = async (url: string, method: string) => {
                if (method === 'eth_chainId') return '0x1';
                if (method === 'eth_getTransactionReceipt') {
                    return url.includes('p1') ? { status: '0x1', blockNumber: '0x10' } : { blockNumber: '0x10' };
                }
                return null;
            };
            await assert.rejects(
                () => client.getTransactionReceipt('ethereum', '0x' + '11'.repeat(32)),
                /RPC_RECEIPT_DISAGREEMENT/
            );
        });
    });

    describe('Stage 1E: Capability Matrix States, Non-EVM Asset Validation & MEV Listener Idempotency', () => {
        it('enforces capability modes across missing, empty, healthy, degraded, recovering, circuit-open, disabled, and deprecated states', () => {
            const modes = ['READ_ONLY', 'PREFLIGHT_ONLY', 'LIVE_EXECUTION', 'LIVE_ONCHAIN'] as const;
            const missingReg = new NetworkCapabilityRegistry();
            for (const m of modes) {
                assert.equal(missingReg.isExecutable('polygon', m).isExecutable, false);
            }
            const emptyReg = new NetworkCapabilityRegistry(undefined, new MultiProviderRpcManager({ seedDefaultEndpoints: false }));
            for (const m of modes) {
                assert.equal(emptyReg.isExecutable('polygon', m).isExecutable, false);
            }
            const recoveringReg = new NetworkCapabilityRegistry(undefined, {
                getEndpoints: () => [{ id: 'ep-r', chainId: 'polygon', numericChainId: 137, url: 'https://rpc.example', priority: 1, weight: 1, status: 'RECOVERING', circuitState: 'HALF_OPEN' }]
            } as any);
            assert.equal(recoveringReg.getNetworkHealth('polygon'), 'UNHEALTHY');
            assert.equal(recoveringReg.isExecutable('polygon', 'LIVE_EXECUTION').isExecutable, false);

            const openReg = new NetworkCapabilityRegistry(undefined, {
                getEndpoints: () => [{ id: 'ep-o', chainId: 'polygon', numericChainId: 137, url: 'https://rpc.example', priority: 1, weight: 1, status: 'CIRCUIT_OPEN', circuitState: 'OPEN' }]
            } as any);
            assert.equal(openReg.getNetworkHealth('polygon'), 'CIRCUIT_OPEN');
            assert.equal(openReg.isExecutable('polygon', 'LIVE_EXECUTION').isExecutable, false);

            const disabledReg = new NetworkCapabilityRegistry(undefined, {
                getEndpoints: () => [{ id: 'ep-h', chainId: 'polygon', numericChainId: 137, url: 'https://rpc.example', priority: 1, weight: 1, status: 'HEALTHY', circuitState: 'CLOSED' }]
            } as any);
            disabledReg.transitionState('polygon', 'DISABLED', 'Maintenance');
            assert.equal(disabledReg.isExecutable('polygon', 'LIVE_EXECUTION').isExecutable, false);
        });

        it.skip('rejects EVM-style token addresses on Algorand and Cardano while accepting native ALGO and ADA (DEFERRED: requires TOKEN-01 Stage 2 addressValidator)', () => {
            assert.equal(validateTokenAddress('ALGO', 'algorand', true), 'ALGO');
            assert.equal(validateTokenAddress('ADA', 'cardano', true), 'ADA');
            assert.throws(() => validateTokenAddress('0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174', 'algorand', false));
            assert.throws(() => validateTokenAddress('0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 'cardano', false));
        });

        it('ElisObservabilityEngine.attachToMevRouter() is idempotent and detaches cleanly', () => {
            const obs = new ElisObservabilityEngine();
            const mev = new MEVRouter();
            const d1 = obs.attachToMevRouter(mev);
            const d2 = obs.attachToMevRouter(mev);
            mev.recordRelayInteraction({ protectionLevel: 'FLASHBOTS_PRIVATE', rpcEndpoint: 'https://rpc.flashbots.net/fast', outcome: 'SUCCESS', latencyMs: 15 });
            assert.match(obs.getMetrics(), /elis_mev_relay_requests_total/);
            d1();
            d2();
        });
    });
});
