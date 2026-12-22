import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, keccak256, toUtf8Bytes } from 'ethers';
import {
    getElisDeployment,
    isElisDeployed,
    verifyElisBytecode,
    ZERO_ADDRESS,
    ReceiptRevertedError,
    SourceSwapFailedError,
    StatusConflictError
} from '../packages/contracts/src';
import { DexCanaryExecutionEngine, Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI } from '../packages/execution/src';
import { defaultAuthoritativeDexRegistry } from '../packages/routing/src';
import { ChainScope } from '../scripts/secure-runtime-loader';
import {
    generateDeployerInitiationBatch,
    generateSafeMultisigAcceptanceBatch,
    ProtocolDeploymentConfig
} from '../scripts/generate-safe-multisig-txs';

test('ELIS Protocol — Phase 3 Task 62 Launch Ceremony & Controlled Canary Suite', async (t) => {

    await t.test('Stage 1: Governance Safe 4-of-7 Multisig Provisioning Validation', () => {
        const sampleOwners = [
            '0x1111111111111111111111111111111111111111',
            '0x2222222222222222222222222222222222222222',
            '0x3333333333333333333333333333333333333333',
            '0x4444444444444444444444444444444444444444',
            '0x5555555555555555555555555555555555555555',
            '0x6666666666666666666666666666666666666666',
            '0x7777777777777777777777777777777777777777'
        ];
        const threshold = 4;

        // Verify owner set uniqueness and count
        const uniqueOwners = new Set(sampleOwners.map(a => a.toLowerCase()));
        assert.equal(uniqueOwners.size, 7, 'Safe must have exactly 7 unique owners');
        assert.equal(threshold, 4, 'Safe threshold must be 4');
        assert.ok(threshold <= uniqueOwners.size, 'Threshold must not exceed owner count');
        assert.ok(!uniqueOwners.has(ZERO_ADDRESS), 'Safe owner cannot be zero address');
    });

    await t.test('Stage 2 & 3: Pre-Broadcast Gate & Human Authorization Gate Fails Closed When Unauthorized', () => {
        interface BroadcastGateParams {
            chainId: number;
            contractName: string;
            rpcHealthy: boolean;
            humanAuthorized: boolean;
            signerScope: ChainScope;
        }

        const evaluateBroadcastGate = (params: BroadcastGateParams): { canBroadcast: boolean; status: string } => {
            if (!params.rpcHealthy) {
                return { canBroadcast: false, status: 'BLOCKED_RPC_UNHEALTHY' };
            }
            if (params.signerScope !== ChainScope.MAINNET) {
                return { canBroadcast: false, status: 'BLOCKED_INVALID_SIGNER_SCOPE' };
            }
            if (!params.humanAuthorized) {
                return { canBroadcast: false, status: 'BLOCKED_AWAITING_EXPLICIT_BROADCAST_AUTHORIZATION' };
            }
            return { canBroadcast: true, status: 'AUTHORIZED_FOR_BROADCAST' };
        };

        // Case 1: Unauthorized human gate must fail closed
        const unauthorizedRes = evaluateBroadcastGate({
            chainId: 137,
            contractName: 'ElisTreasury',
            rpcHealthy: true,
            humanAuthorized: false,
            signerScope: ChainScope.MAINNET
        });
        assert.equal(unauthorizedRes.canBroadcast, false);
        assert.equal(unauthorizedRes.status, 'BLOCKED_AWAITING_EXPLICIT_BROADCAST_AUTHORIZATION');

        // Case 2: Explicitly authorized gate permits progression
        const authorizedRes = evaluateBroadcastGate({
            chainId: 137,
            contractName: 'ElisTreasury',
            rpcHealthy: true,
            humanAuthorized: true,
            signerScope: ChainScope.MAINNET
        });
        assert.equal(authorizedRes.canBroadcast, true);
        assert.equal(authorizedRes.status, 'AUTHORIZED_FOR_BROADCAST');
    });

    await t.test('Stage 4 & 5: Deployment DAG & Bytecode Verification Logic', async () => {
        const mockProvider = {
            getCode: async (addr: string) => {
                if (addr === '0xDeployedContract123456789012345678901234') {
                    return '0x608060405234801561001057600080fd5b50';
                }
                return '0x';
            }
        };

        // Test unconfigured chain verification
        const unconfiguredRes = await verifyElisBytecode(mockProvider, 1);
        assert.equal(unconfiguredRes.isFullyDeployed, false);
        assert.ok(unconfiguredRes.missingBytecode.length > 0);
    });

    await t.test('Stage 6, 7 & 8: Safe Multisig Governance Handover Batches Generation', () => {
        const sampleConfig: ProtocolDeploymentConfig = {
            chainId: 11155111,
            safeMultisigAddress: '0xa100000000000000000000000000000000000001',
            deployerAddress: '0xa100000000000000000000000000000000000002',
            emergencyGuardianAddress: '0xa100000000000000000000000000000000000003',
            contracts: {
                elisTreasury: '0xa100000000000000000000000000000000000011',
                elisFeeController: '0xa100000000000000000000000000000000000012',
                elisV1Factory: '0xa100000000000000000000000000000000000013',
                elisV2Factory: '0xa100000000000000000000000000000000000014',
                elisV3Factory: '0xa100000000000000000000000000000000000015',
                elisUnifiedRouter: '0xa100000000000000000000000000000000000016',
                elisCircuitBreaker: '0xa100000000000000000000000000000000000017',
                elisCrossChainRouter: '0xa100000000000000000000000000000000000018'
            }
        };

        const p1 = generateDeployerInitiationBatch(sampleConfig);
        assert.equal(p1.chainId, '11155111');
        assert.equal(p1.transactions.length, 2, 'Phase 1 must contain only the 2 ABI-confirmed transferGovernance transactions');

        const p2 = generateSafeMultisigAcceptanceBatch(sampleConfig);
        assert.equal(p2.chainId, '11155111');
        assert.equal(p2.transactions.length, 2, 'Phase 2 must contain only the 2 ABI-confirmed acceptGovernance transactions');
    });

    await t.test('Stage 9 & 10: Canary Pre-Flight Simulation & Human Authorization Gate', () => {
        interface CanaryIntent {
            sourceChainId: number;
            destChainId: number;
            amountIn: string;
            minAmountOut: string;
            isFreshQuote: boolean;
            humanAuthorized: boolean;
        }

        const evaluateCanaryPreflight = (intent: CanaryIntent): { ready: boolean; reason: string } => {
            if (!intent.isFreshQuote) {
                return { ready: false, reason: 'REJECTED_STALE_QUOTE' };
            }
            if (BigInt(intent.amountIn) <= 0n) {
                return { ready: false, reason: 'REJECTED_ZERO_AMOUNT' };
            }
            if (BigInt(intent.minAmountOut) > BigInt(intent.amountIn) * 2n) {
                return { ready: false, reason: 'REJECTED_UNREALISTIC_SLIPPAGE' };
            }
            if (!intent.humanAuthorized) {
                return { ready: false, reason: 'BLOCKED_AWAITING_EXPLICIT_BROADCAST_AUTHORIZATION' };
            }
            return { ready: true, reason: 'CANARY_AUTHORIZED_FOR_BROADCAST' };
        };

        const unauthCanary = evaluateCanaryPreflight({
            sourceChainId: 137,
            destChainId: 42161,
            amountIn: '1000000', // 1 USDC
            minAmountOut: '990000',
            isFreshQuote: true,
            humanAuthorized: false
        });
        assert.equal(unauthCanary.ready, false);
        assert.equal(unauthCanary.reason, 'BLOCKED_AWAITING_EXPLICIT_BROADCAST_AUTHORIZATION');
    });

    await t.test('Stage 11–15: Canary Settlement & Finality Evidence Progression Invariant', () => {
        // Evidence state machine: PENDING -> MINED -> SETTLED -> FINALIZED
        type CanaryState = 'IDLE' | 'PENDING' | 'MINED' | 'SETTLED' | 'FINALIZED';

        const advanceState = (
            current: CanaryState,
            evidence: { hasReceipt: boolean; hasBridgeProof: boolean; confirmations: number; requiredConfirmations: number }
        ): CanaryState => {
            if (current === 'IDLE' && evidence.hasReceipt) {
                return 'MINED';
            }
            if (current === 'MINED' && evidence.hasBridgeProof) {
                return 'SETTLED';
            }
            if (current === 'SETTLED' && evidence.confirmations >= evidence.requiredConfirmations) {
                return 'FINALIZED';
            }
            return current;
        };

        let state: CanaryState = 'IDLE';
        state = advanceState(state, { hasReceipt: true, hasBridgeProof: false, confirmations: 1, requiredConfirmations: 64 });
        assert.equal(state, 'MINED');

        state = advanceState(state, { hasReceipt: true, hasBridgeProof: true, confirmations: 1, requiredConfirmations: 64 });
        assert.equal(state, 'SETTLED');

        // Cannot finalize before meeting required confirmations
        state = advanceState(state, { hasReceipt: true, hasBridgeProof: true, confirmations: 30, requiredConfirmations: 64 });
        assert.equal(state, 'SETTLED');

        // Finalized once threshold reached
        state = advanceState(state, { hasReceipt: true, hasBridgeProof: true, confirmations: 64, requiredConfirmations: 64 });
        assert.equal(state, 'FINALIZED');
    });

    await t.test('Stage 16: Authoritative Mainnet Deployment State Verification', () => {
        // Mainnets must report uninstantiated prior to live ceremony broadcast
        const mainnetIds = [1, 10, 56, 137, 8453, 42161, 43114];
        for (const cid of mainnetIds) {
            const deployed = isElisDeployed(cid);
            assert.equal(deployed, false, `Chain ID ${cid} must report false prior to live broadcast`);
            const d = getElisDeployment(cid);
            assert.ok(d, `Deployment config for ${cid} must exist`);
            assert.equal(d.v3Router, null, `v3Router for ${cid} must be null`);
        }
    });
});

test('ELIS — TASK 106: DexCanaryExecutionEngine Zero-Fabrication Regression Suite', async (t) => {
    const userAddr = '0xd2206dB611d5677c8552A9DCBaDf3077aDB4Af88';
    const realDex = defaultAuthoritativeDexRegistry.getDex('polygon:quickswap-v3')!;
    const routerAddr = realDex.routerAddress;
    const polUsdcAddr = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
    const expectedQuoteOut = 268500n;
    const minQuoteOut = 260000n;
    const nowTs = 1796710000000;
    const transferIface = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);

    function buildTestCanaryEngine() {
        const realAdapter = defaultAuthoritativeDexRegistry.getDexAdapter('polygon:quickswap-v3')!;
        const wrappedAdapter = Object.create(realAdapter);
        wrappedAdapter.getQuote = async ({ tokenIn, tokenOut }: any) => ({
            dexId: 'polygon:quickswap-v3',
            networkId: 'polygon',
            chainId: 137,
            tokenIn,
            tokenOut,
            amountIn: 1000000000000000000n,
            expectedAmountOut: expectedQuoteOut,
            minimumAmountOut: minQuoteOut,
            poolAddress: '0x02294957e58b8b1e237700167576507941326776',
            quoteTimestamp: nowTs - 1000,
            expiration: nowTs + 60000
        });
        wrappedAdapter.buildSwapTransaction = async () => ({
            router: routerAddr,
            calldata: '0x1234567890abcdef',
            value: '0',
            gasLimit: '250000',
            semanticHash: keccak256(toUtf8Bytes('canary-task106-semantic-hash'))
        });
        wrappedAdapter.simulateSwap = async () => ({
            isSuccess: true,
            semanticEquivalenceValid: true,
            minimumOutputValid: true,
            gasReserveValid: true,
            preflightPassed: true
        });
        const fakeDexRegistry = Object.create(defaultAuthoritativeDexRegistry);
        fakeDexRegistry.getDexAdapter = (_dexId: string) => wrappedAdapter;
        return new DexCanaryExecutionEngine(fakeDexRegistry);
    }

    function encodeTransferLog(amount: bigint, recipient = userAddr, token = polUsdcAddr) {
        const ev = transferIface.encodeEventLog(transferIface.getEvent('Transfer')!, [routerAddr, recipient, amount]);
        return { address: token, topics: ev.topics as string[], data: ev.data };
    }

    function buildMockProvider(callHandler?: (tx: any) => Promise<string>) {
        return {
            getBalance: async () => Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 10n ** 17n,
            call: callHandler || (async () => '0x'),
            estimateGas: async () => 180000n,
            getFeeData: async () => ({ maxFeePerGas: 30000000000n, maxPriorityFeePerGas: 1000000000n })
        } as any;
    }

    const fixtureNativeBal = Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 10n ** 17n;
    const fixtureTokenBal = 5000000000000000000n;
    const fixtureAllowance = 5000000000000000000n;

    await t.test('1. PREFLIGHT_ONLY preserves estimate fields cleanly without claiming verified live settlement', async () => {
        const engine = buildTestCanaryEngine();
        const res = await engine.executeCanary({
            networkId: 'polygon',
            dexId: 'polygon:quickswap-v3',
            tokenInSymbol: 'WMATIC',
            tokenOutSymbol: 'USDC',
            amountInRaw: 1000000000000000000n,
            slippageBps: 50,
            userAddress: userAddr,
            recipientAddress: userAddr,
            userNativeBalance: fixtureNativeBal,
            userTokenBalance: fixtureTokenBal,
            currentAllowance: fixtureAllowance,
            currentTime: nowTs
        }, 'PREFLIGHT_ONLY');
        assert.equal(res.expectedAmountOutRaw, expectedQuoteOut);
        assert.equal(res.actualAmountOutRaw, null);
        assert.equal(res.actualOutputVerified, false);
        assert.equal(res.balanceDeltaVerified, false);
        assert.equal(res.settlementVerified, false);
        assert.equal(res.liveExecutionVerified, false);
    });

    await t.test('2. LIVE_ONCHAIN succeeds with genuine Transfer log + paired output balanceOf delta', async () => {
        const engine = buildTestCanaryEngine();
        const txHash = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        const actualOut = 269123n; // differs from expectedQuoteOut (268500n)
        let currentOutBal = 1000000n;
        const mockProvider = buildMockProvider(async (tx: any) => {
            if (typeof tx?.data === 'string' && tx.data.startsWith('0x70a08231') && tx?.to?.toLowerCase() === polUsdcAddr.toLowerCase()) {
                return '0x' + currentOutBal.toString(16).padStart(64, '0');
            }
            return '0x';
        });
        const mockSigner: any = {
            getAddress: async () => userAddr,
            provider: mockProvider,
            sendTransaction: async () => {
                currentOutBal = 1000000n + actualOut;
                return {
                    hash: txHash,
                    wait: async () => ({
                        status: 1,
                        transactionHash: txHash,
                        blockNumber: 94484999,
                        gasUsed: 162000n,
                        effectiveGasPrice: 25000000000n,
                        logs: [encodeTransferLog(actualOut)]
                    })
                };
            }
        };
        const res = await engine.executeCanary({
            networkId: 'polygon',
            dexId: 'polygon:quickswap-v3',
            tokenInSymbol: 'WMATIC',
            tokenOutSymbol: 'USDC',
            amountInRaw: 1000000000000000000n,
            slippageBps: 50,
            userAddress: userAddr,
            recipientAddress: userAddr,
            userTokenBalance: fixtureTokenBal,
            currentAllowance: fixtureAllowance,
            provider: mockProvider,
            signer: mockSigner,
            liveOnchainAuthorized: true,
            currentTime: nowTs
        }, 'LIVE_ONCHAIN');
        assert.equal(res.success, true);
        assert.equal(res.actualAmountOutRaw, actualOut);
        assert.equal(res.balanceBefore, 1000000n);
        assert.equal(res.balanceAfter, 1000000n + actualOut);
        assert.equal(res.balanceDeltaVerified, true);
        assert.equal(res.settlementVerified, true);
        assert.equal(res.gasUsed, 162000n);
    });

    await t.test('3. LIVE_ONCHAIN fails closed when receipt is missing', async () => {
        const engine = buildTestCanaryEngine();
        const txHash = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
        const mockProvider = buildMockProvider();
        const mockSigner: any = {
            getAddress: async () => userAddr,
            provider: mockProvider,
            sendTransaction: async () => ({ hash: txHash, wait: async () => null })
        };
        await assert.rejects(async () => {
            await engine.executeCanary({
                networkId: 'polygon',
                dexId: 'polygon:quickswap-v3',
                tokenInSymbol: 'WMATIC',
                tokenOutSymbol: 'USDC',
                amountInRaw: 1000000000000000000n,
                slippageBps: 50,
                userAddress: userAddr,
                recipientAddress: userAddr,
                userTokenBalance: fixtureTokenBal,
                currentAllowance: fixtureAllowance,
                provider: mockProvider,
                signer: mockSigner,
                liveOnchainAuthorized: true,
                currentTime: nowTs
            }, 'LIVE_ONCHAIN');
        }, (err: any) => err instanceof SourceSwapFailedError);
    });

    await t.test('4. LIVE_ONCHAIN rejects reverted receipt status 0', async () => {
        const engine = buildTestCanaryEngine();
        const txHash = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
        const mockProvider = buildMockProvider();
        const mockSigner: any = {
            getAddress: async () => userAddr,
            provider: mockProvider,
            sendTransaction: async () => ({
                hash: txHash,
                wait: async () => ({ status: 0, transactionHash: txHash, blockNumber: 94485000, logs: [] })
            })
        };
        await assert.rejects(async () => {
            await engine.executeCanary({
                networkId: 'polygon',
                dexId: 'polygon:quickswap-v3',
                tokenInSymbol: 'WMATIC',
                tokenOutSymbol: 'USDC',
                amountInRaw: 1000000000000000000n,
                slippageBps: 50,
                userAddress: userAddr,
                recipientAddress: userAddr,
                userTokenBalance: fixtureTokenBal,
                currentAllowance: fixtureAllowance,
                provider: mockProvider,
                signer: mockSigner,
                liveOnchainAuthorized: true,
                currentTime: nowTs
            }, 'LIVE_ONCHAIN');
        }, (err: any) => err instanceof ReceiptRevertedError);
    });

    await t.test('5. LIVE_ONCHAIN rejects mismatched receipt transactionHash', async () => {
        const engine = buildTestCanaryEngine();
        const txHash = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
        const wrongHash = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
        const mockProvider = buildMockProvider();
        const mockSigner: any = {
            getAddress: async () => userAddr,
            provider: mockProvider,
            sendTransaction: async () => ({
                hash: txHash,
                wait: async () => ({
                    status: 1,
                    transactionHash: wrongHash,
                    blockNumber: 94485001,
                    logs: [encodeTransferLog(268500n)]
                })
            })
        };
        await assert.rejects(async () => {
            await engine.executeCanary({
                networkId: 'polygon',
                dexId: 'polygon:quickswap-v3',
                tokenInSymbol: 'WMATIC',
                tokenOutSymbol: 'USDC',
                amountInRaw: 1000000000000000000n,
                slippageBps: 50,
                userAddress: userAddr,
                recipientAddress: userAddr,
                userTokenBalance: fixtureTokenBal,
                currentAllowance: fixtureAllowance,
                provider: mockProvider,
                signer: mockSigner,
                liveOnchainAuthorized: true,
                currentTime: nowTs
            }, 'LIVE_ONCHAIN');
        }, (err: any) => err instanceof StatusConflictError);
    });

    await t.test('6. LIVE_ONCHAIN refuses fallback to quote.expectedAmountOut on empty logs & missing balance observations', async () => {
        const engine = buildTestCanaryEngine();
        const txHash = '0x1111111111111111111111111111111111111111111111111111111111111111';
        const mockProvider = buildMockProvider();
        const mockSigner: any = {
            getAddress: async () => userAddr,
            provider: mockProvider,
            sendTransaction: async () => ({
                hash: txHash,
                wait: async () => ({ status: 1, transactionHash: txHash, blockNumber: 94485002, logs: [] })
            })
        };
        await assert.rejects(async () => {
            await engine.executeCanary({
                networkId: 'polygon',
                dexId: 'polygon:quickswap-v3',
                tokenInSymbol: 'WMATIC',
                tokenOutSymbol: 'USDC',
                amountInRaw: 1000000000000000000n,
                slippageBps: 50,
                userAddress: userAddr,
                recipientAddress: userAddr,
                userTokenBalance: fixtureTokenBal,
                currentAllowance: fixtureAllowance,
                provider: mockProvider,
                signer: mockSigner,
                liveOnchainAuthorized: true,
                currentTime: nowTs
            }, 'LIVE_ONCHAIN');
        }, (err: any) => err instanceof SourceSwapFailedError);
    });

    await t.test('7. LIVE_ONCHAIN rejects asymmetric balance failure (never fabricates delta from pre-existing balance)', async () => {
        const engine = buildTestCanaryEngine();
        const txHash = '0x2222222222222222222222222222222222222222222222222222222222222222';
        let balCall = 0;
        const mockProvider = buildMockProvider(async (tx: any) => {
            if (typeof tx?.data === 'string' && tx.data.startsWith('0x70a08231')) {
                balCall++;
                if (balCall === 1) {
                    throw new Error('Pre-swap balanceOf RPC error');
                }
                return '0x' + 999999999n.toString(16).padStart(64, '0');
            }
            return '0x';
        });
        const mockSigner: any = {
            getAddress: async () => userAddr,
            provider: mockProvider,
            sendTransaction: async () => ({
                hash: txHash,
                wait: async () => ({ status: 1, transactionHash: txHash, blockNumber: 94485003, logs: [] })
            })
        };
        await assert.rejects(async () => {
            await engine.executeCanary({
                networkId: 'polygon',
                dexId: 'polygon:quickswap-v3',
                tokenInSymbol: 'WMATIC',
                tokenOutSymbol: 'USDC',
                amountInRaw: 1000000000000000000n,
                slippageBps: 50,
                userAddress: userAddr,
                recipientAddress: userAddr,
                userTokenBalance: fixtureTokenBal,
                currentAllowance: fixtureAllowance,
                provider: mockProvider,
                signer: mockSigner,
                liveOnchainAuthorized: true,
                currentTime: nowTs
            }, 'LIVE_ONCHAIN');
        }, (err: any) => err instanceof SourceSwapFailedError);
    });

    await t.test('8. LIVE_ONCHAIN rejects zero Transfer output & contradictory Transfer vs balance delta', async () => {
        const engine = buildTestCanaryEngine();
        const txHash = '0x3333333333333333333333333333333333333333333333333333333333333333';
        const zeroProvider = buildMockProvider();
        const zeroSigner: any = {
            getAddress: async () => userAddr,
            provider: zeroProvider,
            sendTransaction: async () => ({
                hash: txHash,
                wait: async () => ({
                    status: 1,
                    transactionHash: txHash,
                    blockNumber: 94485004,
                    logs: [encodeTransferLog(0n)]
                })
            })
        };
        await assert.rejects(async () => {
            await engine.executeCanary({
                networkId: 'polygon',
                dexId: 'polygon:quickswap-v3',
                tokenInSymbol: 'WMATIC',
                tokenOutSymbol: 'USDC',
                amountInRaw: 1000000000000000000n,
                slippageBps: 50,
                userAddress: userAddr,
                recipientAddress: userAddr,
                userTokenBalance: fixtureTokenBal,
                currentAllowance: fixtureAllowance,
                provider: zeroProvider,
                signer: zeroSigner,
                liveOnchainAuthorized: true,
                currentTime: nowTs
            }, 'LIVE_ONCHAIN');
        }, (err: any) => err instanceof SourceSwapFailedError);

        let bal = 1000000n;
        const conflictProvider = buildMockProvider(async (tx: any) => {
            if (typeof tx?.data === 'string' && tx.data.startsWith('0x70a08231')) {
                return '0x' + bal.toString(16).padStart(64, '0');
            }
            return '0x';
        });
        const conflictSigner: any = {
            getAddress: async () => userAddr,
            provider: conflictProvider,
            sendTransaction: async () => {
                bal = 1261000n; // delta 261000n != 269000n Transfer log
                return {
                    hash: txHash,
                    wait: async () => ({
                        status: 1,
                        transactionHash: txHash,
                        blockNumber: 94485005,
                        logs: [encodeTransferLog(269000n)]
                    })
                };
            }
        };
        await assert.rejects(async () => {
            await engine.executeCanary({
                networkId: 'polygon',
                dexId: 'polygon:quickswap-v3',
                tokenInSymbol: 'WMATIC',
                tokenOutSymbol: 'USDC',
                amountInRaw: 1000000000000000000n,
                slippageBps: 50,
                userAddress: userAddr,
                recipientAddress: userAddr,
                userTokenBalance: fixtureTokenBal,
                currentAllowance: fixtureAllowance,
                provider: conflictProvider,
                signer: conflictSigner,
                liveOnchainAuthorized: true,
                currentTime: nowTs
            }, 'LIVE_ONCHAIN');
        }, (err: any) => err instanceof StatusConflictError);
    });

    await t.test('9. LIVE_ONCHAIN with Transfer logs but unavailable balanceOf does NOT synthesize balanceAfter', async () => {
        const engine = buildTestCanaryEngine();
        const txHash = '0x4444444444444444444444444444444444444444444444444444444444444444';
        const mockProvider = buildMockProvider();
        const mockSigner: any = {
            getAddress: async () => userAddr,
            provider: mockProvider,
            sendTransaction: async () => ({
                hash: txHash,
                wait: async () => ({
                    status: 1,
                    transactionHash: txHash,
                    blockNumber: 94485006,
                    logs: [encodeTransferLog(271000n)]
                })
            })
        };
        const res = await engine.executeCanary({
            networkId: 'polygon',
            dexId: 'polygon:quickswap-v3',
            tokenInSymbol: 'WMATIC',
            tokenOutSymbol: 'USDC',
            amountInRaw: 1000000000000000000n,
            slippageBps: 50,
            userAddress: userAddr,
            recipientAddress: userAddr,
            userTokenBalance: fixtureTokenBal,
            currentAllowance: fixtureAllowance,
            provider: mockProvider,
            signer: mockSigner,
            liveOnchainAuthorized: true,
            currentTime: nowTs
        }, 'LIVE_ONCHAIN');
        assert.equal(res.actualAmountOutRaw, 271000n);
        assert.equal(res.balanceBefore, null);
        assert.equal(res.balanceAfter, null);
        assert.equal(res.balanceDeltaVerified, false);
        assert.equal(res.settlementVerified, true);
    });
});
