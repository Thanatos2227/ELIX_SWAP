import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Wallet, parseEther, parseUnits } from 'ethers';
import {
    EXPECTED_OPERATOR_ADDRESS,
    resolvePolygonCrossChainProductionRuntime,
    runControlledPolygonCrossChainExecution
} from '../scripts/execute-controlled-polygon-crosschain';
import { resolveScopedSignerKey } from '../scripts/secure-runtime-loader';
import {
    DEPLOY_SCRIPT_TOTAL_CONTRACTS,
    PERMIT2_SUPPORTED_CHAINS,
    createEmptyTestnetManifest,
    validateGovernanceAndDeployerConfig,
    validateSepoliaDeploymentReadiness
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

describe('TASK 163AC — Residual MAINNET Signer Isolation & Production Runtime Boundary Hardening', () => {
    it('1. L-163AB-1: Enforces strict ELIS_MAINNET_PRIVATE_KEY-only resolution and operator parity in Polygon cross-chain runner', async () => {
        const { readProvider, arbProvider, broadcastProvider } = createMockProviders();
        const savedKeys: Record<string, string | undefined> = {
            ELIS_MAINNET_PRIVATE_KEY: process.env.ELIS_MAINNET_PRIVATE_KEY,
            ELIS_PRIVATE_KEY: process.env.ELIS_PRIVATE_KEY,
            ELIS_SIGNER_PRIVATE_KEY: process.env.ELIS_SIGNER_PRIVATE_KEY,
            PRIVATE_KEY: process.env.PRIVATE_KEY,
            TESTNET_PRIVATE_KEY: process.env.TESTNET_PRIVATE_KEY,
            ELIS_TESTNET_PRIVATE_KEY: process.env.ELIS_TESTNET_PRIVATE_KEY,
            ELIS_MAINNET_CONFIRM: process.env.ELIS_MAINNET_CONFIRM,
            POLYGON_BROADCAST_RPC_URL: process.env.POLYGON_BROADCAST_RPC_URL
        };
        const clearAllEnvKeys = () => {
            delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            delete process.env.ELIS_PRIVATE_KEY;
            delete process.env.ELIS_SIGNER_PRIVATE_KEY;
            delete process.env.PRIVATE_KEY;
            delete process.env.TESTNET_PRIVATE_KEY;
            delete process.env.ELIS_TESTNET_PRIVATE_KEY;
        };

        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const dummyWallet = Wallet.createRandom();
            const wrongWallet = Wallet.createRandom();

            // 1a. Missing ELIS_MAINNET_PRIVATE_KEY fails closed
            clearAllEnvKeys();
            const missingRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: {},
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                suppressLogs: true
            });
            assert.equal(missingRes.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.equal(missingRes.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, false);
            assert.equal(missingRes.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'EMPTY_KEY');

            // 1b. Only ELIS_PRIVATE_KEY / ELIS_SIGNER_PRIVATE_KEY / PRIVATE_KEY / TESTNET vars -> all fail closed
            for (const aliasVar of [
                'ELIS_PRIVATE_KEY',
                'ELIS_SIGNER_PRIVATE_KEY',
                'PRIVATE_KEY',
                'TESTNET_PRIVATE_KEY',
                'ELIS_TESTNET_PRIVATE_KEY'
            ]) {
                clearAllEnvKeys();
                process.env[aliasVar] = dummyWallet.privateKey;
                const procAliasRes = await runControlledPolygonCrossChainExecution({
                    executionMode: 'LIVE_ONCHAIN',
                    injectedProvider: readProvider,
                    injectedArbitrumProvider: arbProvider,
                    injectedBroadcastProvider: broadcastProvider,
                    suppressLogs: true
                });
                assert.equal(procAliasRes.status, 'BLOCKED_NO_FUNDED_KEY', `${aliasVar} in process.env must fail closed`);
                assert.equal(procAliasRes.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, false);
                assert.equal(procAliasRes.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'EMPTY_KEY');

                const envAliasRes = await runControlledPolygonCrossChainExecution({
                    executionMode: 'LIVE_ONCHAIN',
                    env: { [aliasVar]: dummyWallet.privateKey },
                    injectedProvider: readProvider,
                    injectedArbitrumProvider: arbProvider,
                    injectedBroadcastProvider: broadcastProvider,
                    suppressLogs: true
                });
                assert.equal(envAliasRes.status, 'BLOCKED_NO_FUNDED_KEY', `${aliasVar} in options.env must fail closed`);
                assert.equal(envAliasRes.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, false);
                assert.equal(envAliasRes.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'EMPTY_KEY');
            }

            // 1c. Malformed ELIS_MAINNET_PRIVATE_KEY fails closed cleanly with zero key leakage
            clearAllEnvKeys();
            for (const badMainnetKey of ['not-hex', dummyWallet.privateKey.slice(2), `"${dummyWallet.privateKey}"`]) {
                const malformedRes = await runControlledPolygonCrossChainExecution({
                    executionMode: 'LIVE_ONCHAIN',
                    env: { ELIS_MAINNET_PRIVATE_KEY: badMainnetKey },
                    injectedProvider: readProvider,
                    injectedArbitrumProvider: arbProvider,
                    injectedBroadcastProvider: broadcastProvider,
                    suppressLogs: true
                });
                assert.equal(malformedRes.status, 'BLOCKED_NO_FUNDED_KEY');
                assert.equal(malformedRes.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'INVALID_PRIVATE_KEY_FORMAT');
                assert.equal(JSON.stringify(malformedRes).includes(dummyWallet.privateKey.slice(2)), false);
            }

            // 1d. Valid ELIS_MAINNET_PRIVATE_KEY with wrong expected operator fails closed
            const mismatchRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { ELIS_MAINNET_PRIVATE_KEY: dummyWallet.privateKey },
                expectedOperatorAddressOverride: wrongWallet.address,
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(mismatchRes.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
            assert.match(mismatchRes.blockReason || '', /BLOCKED_SIGNER_MISMATCH/);

            // 1e. Valid ELIS_MAINNET_PRIVATE_KEY resolves through authoritative MAINNET path & matching operator succeeds up to broadcast gate
            clearAllEnvKeys();
            process.env.ELIS_MAINNET_PRIVATE_KEY = dummyWallet.privateKey;
            const resolvedMainnet = resolveScopedSignerKey('MAINNET', process.cwd());
            assert.equal(resolvedMainnet.rawKey, dummyWallet.privateKey);

            const matchRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                expectedOperatorAddressOverride: dummyWallet.address,
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(matchRes.status, 'READY_FOR_LIVE_BROADCAST');
            assert.equal(matchRes.diagnostics?.signerAddress?.toLowerCase(), dummyWallet.address.toLowerCase());
            assert.equal(matchRes.diagnostics?.addressMatch, true);

            // 1f. Static scan: scripts/execute-controlled-polygon-crosschain.ts has zero legacy alias lookups
            const runnerSrc = fs.readFileSync(
                path.resolve(process.cwd(), 'scripts/execute-controlled-polygon-crosschain.ts'),
                'utf8'
            );
            assert.equal(runnerSrc.includes('ELIS_PRIVATE_KEY'), false);
            assert.equal(runnerSrc.includes('ELIS_SIGNER_PRIVATE_KEY'), false);
            assert.equal(runnerSrc.includes('legacyMainnetFallback'), false);
            assert.equal(/\bPRIVATE_KEY\b/.test(runnerSrc.replace(/ELIS_MAINNET_PRIVATE_KEY/g, '')), false);
        } finally {
            for (const [k, v] of Object.entries(savedKeys)) {
                if (v !== undefined) process.env[k] = v;
                else delete process.env[k];
            }
        }
    });

    it('2. I-163AB-1: Authoritative production runtime detection cannot be downgraded by options.env overrides', async () => {
        const { readProvider, arbProvider, broadcastProvider } = createMockProviders();
        const savedNodeEnv = process.env.NODE_ENV;
        const savedElisRuntimeEnv = process.env.ELIS_RUNTIME_ENV;
        const savedConfirm = process.env.ELIS_MAINNET_CONFIRM;

        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const opWallet: any = { address: EXPECTED_OPERATOR_ADDRESS, provider: broadcastProvider };
            const nonOpWallet = new Wallet(Wallet.createRandom().privateKey, broadcastProvider);

            // 2a. Host NODE_ENV=production with injected options.env.NODE_ENV=development
            process.env.NODE_ENV = 'production';
            delete process.env.ELIS_RUNTIME_ENV;
            assert.equal(resolvePolygonCrossChainProductionRuntime({ NODE_ENV: 'development', ELIS_RUNTIME_ENV: 'test' }), true);
            const r1 = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { NODE_ENV: 'development', ELIS_RUNTIME_ENV: 'test' },
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: opWallet,
                testOnlyAllowNonOperatorInjectedWallet: true,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(r1.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(r1.blockReason || '', /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);

            // 2b. Host ELIS_RUNTIME_ENV=production with injected development values
            delete process.env.NODE_ENV;
            process.env.ELIS_RUNTIME_ENV = 'production';
            assert.equal(resolvePolygonCrossChainProductionRuntime({ NODE_ENV: 'development', ELIS_RUNTIME_ENV: 'development' }), true);
            const r2 = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { NODE_ENV: 'development', ELIS_RUNTIME_ENV: 'development' },
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: nonOpWallet,
                testOnlyAllowNonOperatorInjectedWallet: true,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(r2.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(r2.blockReason || '', /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);

            // 2c. Both host production indicators set -> blocked even with test-only flags & injected provider
            process.env.NODE_ENV = 'production';
            process.env.ELIS_RUNTIME_ENV = 'production';
            const r3 = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { NODE_ENV: 'test' },
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: opWallet,
                testOnlyAllowNonOperatorInjectedWallet: true,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(r3.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(r3.blockReason || '', /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);

            // 2d. Conflicting host non-production vs injected production -> resolves production (blocked)
            process.env.NODE_ENV = 'test';
            process.env.ELIS_RUNTIME_ENV = 'development';
            assert.equal(resolvePolygonCrossChainProductionRuntime({ NODE_ENV: 'production' }), true);
            const r4 = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { NODE_ENV: 'production' },
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: opWallet,
                testOnlyAllowNonOperatorInjectedWallet: true,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(r4.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(r4.blockReason || '', /INJECTED_WALLET_FORBIDDEN_IN_PRODUCTION/);

            // 2e. Case/whitespace variant "  PRODUCTION  " triggers production protection
            process.env.NODE_ENV = '  PRODUCTION  ';
            delete process.env.ELIS_RUNTIME_ENV;
            assert.equal(resolvePolygonCrossChainProductionRuntime({ NODE_ENV: 'test' }), true);

            // 2f. Missing or malformed non-production indicators preserve operator parity without bypassing identity checks
            delete process.env.NODE_ENV;
            delete process.env.ELIS_RUNTIME_ENV;
            const badNonOp = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { NODE_ENV: 'prod-typo', ELIS_RUNTIME_ENV: '' },
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: nonOpWallet,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(badNonOp.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');

            // 2g. Legitimate non-production unit-test injection works when host and env are non-production
            process.env.NODE_ENV = 'test';
            process.env.ELIS_RUNTIME_ENV = 'development';
            const okNonProd = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                env: { NODE_ENV: 'test', ELIS_RUNTIME_ENV: 'development' },
                injectedProvider: readProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: broadcastProvider,
                injectedWallet: opWallet,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(okNonProd.status, 'READY_FOR_LIVE_BROADCAST');
        } finally {
            if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
            else delete process.env.NODE_ENV;
            if (savedElisRuntimeEnv !== undefined) process.env.ELIS_RUNTIME_ENV = savedElisRuntimeEnv;
            else delete process.env.ELIS_RUNTIME_ENV;
            if (savedConfirm !== undefined) process.env.ELIS_MAINNET_CONFIRM = savedConfirm;
            else delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });

    it('3. I-163AB-2 & §5: Confirms zero external frontend reachability for onChainHandoffEvidence and preserved invariants', async () => {
        // Check apps/ has zero references to handoff validators or evidence bypass surfaces
        const appsDir = path.resolve(process.cwd(), 'apps');
        const walk = (dir: string): string[] => {
            const out: string[] = [];
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
                    out.push(...walk(full));
                } else if (/\.(ts|tsx)$/.test(entry.name)) {
                    out.push(full);
                }
            }
            return out;
        };
        for (const f of walk(appsDir)) {
            const src = fs.readFileSync(f, 'utf8');
            assert.equal(src.includes('onChainHandoffEvidence'), false, `${f} must not touch onChainHandoffEvidence`);
            assert.equal(src.includes('validateGovernanceAndDeployerConfig'), false, `${f} must not call validateGovernanceAndDeployerConfig`);
            assert.equal(src.includes('validateSepoliaDeploymentReadiness'), false, `${f} must not call validateSepoliaDeploymentReadiness`);
        }

        // Checked-in Sepolia manifest remains fail closed against Sepolia readiness gate
        const sepoliaManifest = JSON.parse(
            fs.readFileSync(path.resolve(process.cwd(), 'deployments/testnets/11155111.manifest.json'), 'utf8')
        );
        const readiness = validateSepoliaDeploymentReadiness({ manifest: sepoliaManifest });
        assert.equal(readiness.ready, false);
        assert.equal(readiness.totalRequiredContractTargets, 12);

        const emptyM = createEmptyTestnetManifest({ networkId: 'sepolia', chainId: 11155111, compilerVersion: '0.8.24', requiredDependencies: {} });
        assert.equal(emptyM.verificationStatus, 'NOT_DEPLOYED');
        const badGov = validateGovernanceAndDeployerConfig({
            environment: 'TESTNET',
            chainId: 11155111,
            governanceMultisig: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
            emergencyGuardian: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
            deployerAddress: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e'
        });
        assert.equal(badGov.valid, false);

        // Established invariants preserved untouched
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
    });
});
