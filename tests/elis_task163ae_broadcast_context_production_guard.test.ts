import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Wallet, parseEther, parseUnits } from 'ethers';
import {
    EXPECTED_OPERATOR_ADDRESS,
    POLYGON_PUBLIC_READ_RPCS,
    resolveIsolatedPolygonBroadcastContext,
    runControlledPolygonCrossChainExecution
} from '../scripts/execute-controlled-polygon-crosschain';
import {
    DEPLOY_SCRIPT_TOTAL_CONTRACTS,
    PERMIT2_SUPPORTED_CHAINS
} from '../packages/contracts/src';
import {
    Q5_APPROVED_DURABLE_NONCE_DISABLED,
    Q5_APPROVED_MAX_FRESHNESS_SECONDS,
    Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
    Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
    TurnkeyDualChainCoordinator
} from '../packages/execution/src';

function createMockProviders() {
    const readProvider: any = {
        getNetwork: async () => ({ chainId: 137n }),
        getBlockNumber: async () => 94173460,
        getCode: async () => '0x60806040',
        getBalance: async () => parseEther('20.0'),
        getTransactionCount: async () => 29,
        getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
        call: async () => '0x',
        estimateGas: async () => 150000n
    };
    const arbProvider: any = {
        getNetwork: async () => ({ chainId: 42161n }),
        getBlockNumber: async () => 250000000,
        getCode: async () => '0x60806040'
    };
    const broadcastProvider: any = {
        getNetwork: async () => ({ chainId: 137n })
    };
    return { readProvider, arbProvider, broadcastProvider };
}

describe('TASK 163AE — Polygon Broadcast Context Production Guard Hardening (I-163AD-1)', () => {
    it('1. Direct resolveIsolatedPolygonBroadcastContext enforces production ban on injectedWallet regardless of env override or test flags', async () => {
        const { readProvider, broadcastProvider } = createMockProviders();
        const savedNodeEnv = process.env.NODE_ENV;
        const savedElisRuntimeEnv = process.env.ELIS_RUNTIME_ENV;

        try {
            const opWallet: any = { address: EXPECTED_OPERATOR_ADDRESS, provider: broadcastProvider };
            const dummyWallet = new Wallet(Wallet.createRandom().privateKey, broadcastProvider);

            // 1. Direct helper invocation with injected production env + injectedWallet
            delete process.env.NODE_ENV;
            delete process.env.ELIS_RUNTIME_ENV;
            const rDirectProd = await resolveIsolatedPolygonBroadcastContext({
                wallet: dummyWallet,
                readProvider,
                polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
                env: { NODE_ENV: 'production' },
                injectedProvider: readProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: opWallet
            });
            assert.equal(rDirectProd.ok, false);
            if (!rDirectProd.ok) {
                assert.equal(rDirectProd.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
                assert.match(rDirectProd.blockReason, /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);
            }

            // 2 & 4. Host NODE_ENV=production with caller params.env attempting downgrade
            process.env.NODE_ENV = 'production';
            delete process.env.ELIS_RUNTIME_ENV;
            const rHostNodeProd = await resolveIsolatedPolygonBroadcastContext({
                wallet: dummyWallet,
                readProvider,
                polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
                env: { NODE_ENV: 'development', ELIS_RUNTIME_ENV: 'test' },
                injectedProvider: readProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: opWallet
            });
            assert.equal(rHostNodeProd.ok, false);
            if (!rHostNodeProd.ok) {
                assert.equal(rHostNodeProd.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
                assert.match(rHostNodeProd.blockReason, /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);
            }

            // 3 & 4. Host ELIS_RUNTIME_ENV=production with caller params.env attempting downgrade
            delete process.env.NODE_ENV;
            process.env.ELIS_RUNTIME_ENV = 'production';
            const rHostElisProd = await resolveIsolatedPolygonBroadcastContext({
                wallet: dummyWallet,
                readProvider,
                polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
                env: { NODE_ENV: 'development', ELIS_RUNTIME_ENV: 'development' },
                injectedProvider: readProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: opWallet
            });
            assert.equal(rHostElisProd.ok, false);
            if (!rHostElisProd.ok) {
                assert.equal(rHostElisProd.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
                assert.match(rHostElisProd.blockReason, /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);
            }

            // 5. Test-only bypass flag supplied in production -> still rejected
            process.env.NODE_ENV = 'production';
            process.env.ELIS_RUNTIME_ENV = 'production';
            const rBypassInProd = await resolveIsolatedPolygonBroadcastContext({
                wallet: dummyWallet,
                readProvider,
                polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
                env: { NODE_ENV: 'test' },
                injectedProvider: readProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: dummyWallet,
                testOnlyAllowNonOperatorInjectedWallet: true
            });
            assert.equal(rBypassInProd.ok, false);
            if (!rBypassInProd.ok) {
                assert.equal(rBypassInProd.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
                assert.match(rBypassInProd.blockReason, /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);
            }
        } finally {
            if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
            else delete process.env.NODE_ENV;
            if (savedElisRuntimeEnv !== undefined) process.env.ELIS_RUNTIME_ENV = savedElisRuntimeEnv;
            else delete process.env.ELIS_RUNTIME_ENV;
        }
    });

    it('2. Non-production resolveIsolatedPolygonBroadcastContext enforces operator parity, missing-operator checks, and provider isolation', async () => {
        const { readProvider, broadcastProvider } = createMockProviders();
        const savedNodeEnv = process.env.NODE_ENV;
        const savedElisRuntimeEnv = process.env.ELIS_RUNTIME_ENV;

        try {
            process.env.NODE_ENV = 'test';
            process.env.ELIS_RUNTIME_ENV = 'development';
            const opWallet: any = { address: EXPECTED_OPERATOR_ADDRESS, provider: broadcastProvider };
            const foreignWallet = new Wallet(Wallet.createRandom().privateKey, broadcastProvider);

            // 8a. Operator identity mismatch fails closed directly in helper
            const mismatchRes = await resolveIsolatedPolygonBroadcastContext({
                wallet: foreignWallet,
                readProvider,
                polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
                env: { NODE_ENV: 'test' },
                injectedProvider: readProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: foreignWallet
            });
            assert.equal(mismatchRes.ok, false);
            if (!mismatchRes.ok) {
                assert.equal(mismatchRes.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
                assert.match(mismatchRes.blockReason, /BLOCKED_SIGNER_MISMATCH/);
            }

            // 8b. Missing / zero / malformed expectedOperatorAddressOverride fails closed
            for (const badOp of [null, '', '0x0000000000000000000000000000000000000000']) {
                const badOpRes = await resolveIsolatedPolygonBroadcastContext({
                    wallet: foreignWallet,
                    readProvider,
                    polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
                    env: { NODE_ENV: 'test' },
                    injectedProvider: readProvider,
                    injectedBroadcastProvider: broadcastProvider,
                    injectedWallet: opWallet,
                    expectedOperatorAddressOverride: badOp
                });
                assert.equal(badOpRes.ok, false);
                if (!badOpRes.ok) {
                    assert.equal(badOpRes.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
                    assert.match(badOpRes.blockReason, /MISSING_EXPECTED_OPERATOR_ADDRESS/);
                }
            }

            // 6a. Legitimate non-production operator-matching helper invocation succeeds cleanly
            const okOpRes = await resolveIsolatedPolygonBroadcastContext({
                wallet: foreignWallet,
                readProvider,
                polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
                env: { NODE_ENV: 'test', ELIS_RUNTIME_ENV: 'development' },
                injectedProvider: readProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: opWallet
            });
            assert.equal(okOpRes.ok, true);
            if (okOpRes.ok) {
                assert.equal(okOpRes.broadcastWallet, opWallet);
                assert.equal(okOpRes.activeBroadcastProvider, broadcastProvider);
                assert.equal(okOpRes.createdBroadcastProvider, null);
            }

            // 6b. Legitimate non-production explicit non-operator fixture succeeds only when testOnlyAllowNonOperatorInjectedWallet + injectedProvider set
            const okFixtureRes = await resolveIsolatedPolygonBroadcastContext({
                wallet: foreignWallet,
                readProvider,
                polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
                env: { NODE_ENV: 'test' },
                injectedProvider: readProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: foreignWallet,
                testOnlyAllowNonOperatorInjectedWallet: true
            });
            assert.equal(okFixtureRes.ok, true);
        } finally {
            if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
            else delete process.env.NODE_ENV;
            if (savedElisRuntimeEnv !== undefined) process.env.ELIS_RUNTIME_ENV = savedElisRuntimeEnv;
            else delete process.env.ELIS_RUNTIME_ENV;
        }
    });

    it('3. Parent execution behavior & established security invariants remain preserved', async () => {
        const { readProvider, arbProvider, broadcastProvider } = createMockProviders();
        const savedNodeEnv = process.env.NODE_ENV;
        const savedElisRuntimeEnv = process.env.ELIS_RUNTIME_ENV;
        const savedConfirm = process.env.ELIS_MAINNET_CONFIRM;

        try {
            process.env.NODE_ENV = 'test';
            process.env.ELIS_RUNTIME_ENV = 'development';
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';

            const testWallet = Wallet.createRandom();
            const wrongWallet = Wallet.createRandom();

            // 7a. Normal parent execution with valid ELIS_MAINNET_PRIVATE_KEY & matching operator
            const parentOk = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { ELIS_MAINNET_PRIVATE_KEY: testWallet.privateKey },
                expectedOperatorAddressOverride: testWallet.address,
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(parentOk.status, 'READY_FOR_LIVE_BROADCAST');

            // 7b. Parent execution still enforces MAINNET key isolation (PRIVATE_KEY ignored)
            const aliasBlocked = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { PRIVATE_KEY: testWallet.privateKey },
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(aliasBlocked.status, 'BLOCKED_NO_FUNDED_KEY');

            // 8c. Parent execution rejects operator mismatch
            const parentMismatch = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { ELIS_MAINNET_PRIVATE_KEY: testWallet.privateKey },
                expectedOperatorAddressOverride: wrongWallet.address,
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(parentMismatch.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');

            // §6 invariants preserved
            assert.equal(Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI, 50_000_000_000_000_000n);
            assert.equal(Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI, 170_000_000_000_000_000n);
            assert.equal(Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI, 220_000_000_000_000_000n);
            assert.equal(Q5_APPROVED_MAX_FRESHNESS_SECONDS, 60);
            assert.equal(Q5_APPROVED_DURABLE_NONCE_DISABLED, true);
            assert.equal(PERMIT2_SUPPORTED_CHAINS.has(11155111), false);
            assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);

            const tk = new TurnkeyDualChainCoordinator({
                client: {
                    config: {
                        organizationId: '11111111-1111-1111-1111-111111111111',
                        walletId: '22222222-2222-2222-2222-222222222222',
                        serviceUserId: '33333333-3333-3333-3333-333333333333',
                        environment: 'DEVELOPMENT'
                    }
                } as any,
                environment: 'TESTNET',
                runtimeEnv: { NODE_ENV: 'test', ELIS_RUNTIME_ENV: 'development', TURNKEY_ENVIRONMENT: 'DEVELOPMENT' }
            });
            await assert.rejects(
                () => tk.signTransaction({ chainId: 11155111, to: EXPECTED_OPERATOR_ADDRESS, value: 0n, data: '0x' }),
                /TURNKEY_SIGNING_NOT_AUTHORIZED/
            );
        } finally {
            if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
            else delete process.env.NODE_ENV;
            if (savedElisRuntimeEnv !== undefined) process.env.ELIS_RUNTIME_ENV = savedElisRuntimeEnv;
            else delete process.env.ELIS_RUNTIME_ENV;
            if (savedConfirm !== undefined) process.env.ELIS_MAINNET_CONFIRM = savedConfirm;
            else delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });
});
