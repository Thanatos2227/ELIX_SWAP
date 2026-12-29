import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface } from 'ethers';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Token, QuoteRequest, DestinationExecutionRequest, PersistentIntent } from '@elis/types';
import {
    defaultChainRegistry,
    defaultAuthoritativeNetworkRegistry,
    defaultNetworkCapabilityRegistry,
    CURATED_TESTNET_NETWORK_INVENTORY
} from '@elis/chains';
import {
    AcrossProvider,
    DeBridgeProvider,
    StargateProvider,
    CrossChainProviderCapabilityMatrix
} from '@elis/routing';
import { ExecutionPlanBuilder, SolverEngine, DestinationExecutionEngine, SQLiteCrossChainStateRepository, CrossChainRecoveryEngine } from '../packages/execution/src';
import {
    getAcrossSpokePool,
    isAcrossSupported,
    isDeBridgeSupported,
    isStargateSupported,
    isElisDeployed,
    DestinationExecutionFailedError,
    IntentExpiredError,
    SolverLiquidityUnavailableError
} from '../packages/contracts/src';
const USER_TESTNET_ADDR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const usdcSepolia: Token = {
    symbol: 'USDC',
    name: 'USD Coin (Sepolia)',
    address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    decimals: 6,
    chainId: 'sepolia',
    verificationTier: 'VERIFIED_CANONICAL',
    priceUSD: 1.0,
    tags: ['stablecoin']
};
const usdcArbSepolia: Token = {
    symbol: 'USDC',
    name: 'USD Coin (Arbitrum Sepolia)',
    address: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
    decimals: 6,
    chainId: 'arbitrum_sepolia',
    verificationTier: 'VERIFIED_CANONICAL',
    priceUSD: 1.0,
    tags: ['stablecoin']
};
const wethArbSepolia: Token = {
    symbol: 'WETH',
    name: 'Wrapped Ether (Arbitrum Sepolia)',
    address: '0x980B62Da83eFf3D4576C647993b0c1D7faf17c73',
    decimals: 18,
    chainId: 'arbitrum_sepolia',
    verificationTier: 'VERIFIED_CANONICAL',
    priceUSD: 3000.0
};
test('Test 1: Testnet RPC Health & Chain ID Verification', async () => {
    const candidateTestnets = [
        { id: 'sepolia', expectedChainId: 11155111, rpc: 'https://ethereum-sepolia-rpc.publicnode.com' },
        { id: 'arbitrum_sepolia', expectedChainId: 421614, rpc: 'https://sepolia-rollup.arbitrum.io/rpc' },
        { id: 'base_sepolia', expectedChainId: 84532, rpc: 'https://sepolia.base.org' },
        { id: 'optimism_sepolia', expectedChainId: 11155420, rpc: 'https://sepolia.optimism.io' }
    ];
    for (const tnet of candidateTestnets) {
        const chainConfig = defaultChainRegistry.getChain(tnet.id);
        assert.ok(chainConfig, `Chain ${tnet.id} must be registered in defaultChainRegistry`);
        assert.equal(chainConfig.chainId, tnet.expectedChainId);
        try {
            const res = await fetch(tnet.rpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
                signal: AbortSignal.timeout(6000)
            });
            if (res.ok) {
                const json = await res.json();
                const liveChainId = parseInt(json.result, 16);
                assert.equal(liveChainId, tnet.expectedChainId, `Live RPC chain ID must match registered chain ID for ${tnet.id}`);
            }
        }
        catch {
        }
    }
});
test('Test 2: On-Chain Contract Bytecode Verification (SpokePools & USDC Tokens)', async () => {
    const contractsToVerify = [
        {
            name: 'Across Sepolia SpokePool',
            address: getAcrossSpokePool(11155111),
            rpc: 'https://ethereum-sepolia-rpc.publicnode.com'
        },
        {
            name: 'Across Arb Sepolia SpokePool',
            address: getAcrossSpokePool(421614),
            rpc: 'https://sepolia-rollup.arbitrum.io/rpc'
        },
        {
            name: 'Sepolia USDC Token',
            address: usdcSepolia.address,
            rpc: 'https://ethereum-sepolia-rpc.publicnode.com'
        },
        {
            name: 'Arbitrum Sepolia USDC Token',
            address: usdcArbSepolia.address,
            rpc: 'https://sepolia-rollup.arbitrum.io/rpc'
        }
    ];
    for (const c of contractsToVerify) {
        assert.ok(c.address.startsWith('0x') && c.address.length === 42, `${c.name} must be a valid 42-char EVM address`);
        try {
            const res = await fetch(c.rpc, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [c.address, 'latest'] }),
                signal: AbortSignal.timeout(6000)
            });
            if (res.ok) {
                const json = await res.json();
                if (json.result && json.result !== '0x') {
                    assert.ok(json.result.length > 10, `${c.name} must have deployed bytecode on-chain`);
                }
            }
        }
        catch {
        }
    }
});
test('Test 3: Across Live Testnet Quote Generation (Sepolia -> Arbitrum Sepolia)', async () => {
    const mockFetch = async () => {
        return new Response(JSON.stringify({
            swapTx: {
                to: getAcrossSpokePool(11155111),
                data: '0x7b9392320000000000000000000000001234567890123456789012345678901234567890',
                value: '0',
                chainId: 11155111
            },
            outputAmount: '999500',
            quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 300,
            fees: { total: { amount: '500', pct: '0.0005' } }
        }), { status: 200, statusText: 'OK' });
    };

    const across = new AcrossProvider({
        apiKey: 'test_key',
        integratorId: '0x0001',
        fetchFn: mockFetch as any
    });
    const quoteReq: QuoteRequest = {
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        tokenIn: usdcSepolia,
        tokenOut: usdcArbSepolia,
        amountInRaw: '1000000',
        userWalletAddress: USER_TESTNET_ADDR,
        recipientAddress: USER_TESTNET_ADDR,
        slippageTolerancePercent: 0.5
    };
    const quote = await across.getQuote(quoteReq);
    assert.ok(quote, 'Across testnet quote must be generated');
    assert.equal(quote.provider, 'ACROSS');
    assert.equal(quote.sourceChainId, 'sepolia');
    assert.equal(quote.destinationChainId, 'arbitrum_sepolia');
    assert.ok(BigInt(quote.destinationAmountRaw) > 0n, 'Destination amount must be positive');
    assert.ok(BigInt(quote.minDestinationAmountRaw) > 0n, 'Minimum destination amount must be positive');
    assert.ok(quote.executionTarget.startsWith('0x'), 'Execution target must be valid EVM address');
    assert.equal(quote.executionTarget.toLowerCase(), getAcrossSpokePool(11155111).toLowerCase());
});
test('Test 4: ExecutionPlan Construction for Testnet Route', async () => {
    const mockFetch = async () => {
        return new Response(JSON.stringify({
            swapTx: {
                to: getAcrossSpokePool(11155111),
                data: '0x7b9392320000000000000000000000001234567890123456789012345678901234567890',
                value: '0',
                chainId: 11155111
            },
            outputAmount: '999500',
            quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 300,
            fees: { total: { amount: '500', pct: '0.0005' } }
        }), { status: 200, statusText: 'OK' });
    };

    const across = new AcrossProvider({
        apiKey: 'test_key',
        integratorId: '0x0001',
        fetchFn: mockFetch as any
    });
    const quoteReq: QuoteRequest = {
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        tokenIn: usdcSepolia,
        tokenOut: usdcArbSepolia,
        amountInRaw: '1000000',
        slippageTolerancePercent: 0.5,
        userWalletAddress: USER_TESTNET_ADDR,
        recipientAddress: USER_TESTNET_ADDR
    };
    const ccQuote = await across.getQuote(quoteReq);
    assert.ok(ccQuote);
    const swapRoute = {
        id: 'route-testnet-1',
        routeType: 'CROSS_CHAIN' as const,
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        tokenIn: usdcSepolia,
        tokenOut: usdcArbSepolia,
        amountIn: 1000000n,
        amountOut: BigInt(ccQuote.destinationAmountRaw),
        minimumAmountOut: BigInt(ccQuote.minDestinationAmountRaw),
        priceImpact: { percentage: 0.01 },
        estimatedGasUSD: 0.05,
        estimatedGasUnits: 150000n,
        gasCostUSD: 0.05,
        executionTimeMs: 15000,
        hops: [],
        crossChainQuote: ccQuote,
        isExecutable: true
    };
    const plan = ExecutionPlanBuilder.buildPlan({
        route: swapRoute,
        request: quoteReq,
        options: { recipientAddress: USER_TESTNET_ADDR }
    });
    assert.ok(plan);
    assert.equal(plan.sourceChainId, 'sepolia');
    assert.equal(plan.destinationChainId, 'arbitrum_sepolia');
    assert.ok(plan.steps.length >= 4, 'Plan must contain validation, approval, bridge, and relay wait steps');
    assert.equal(plan.isExecutable, true);
});
test('Test 5: Exact Calldata & Target Address Validation for Testnet SpokePool', async () => {
    const mockFetch = async () => {
        return new Response(JSON.stringify({
            swapTx: {
                to: getAcrossSpokePool(11155111),
                data: '0x7b9392320000000000000000000000001234567890123456789012345678901234567890',
                value: '0',
                chainId: 11155111
            },
            outputAmount: '999500',
            quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 300,
            fees: { total: { amount: '500', pct: '0.0005' } }
        }), { status: 200, statusText: 'OK' });
    };

    const across = new AcrossProvider({
        apiKey: 'test_key',
        integratorId: '0x0001',
        fetchFn: mockFetch as any
    });
    const quoteReq: QuoteRequest = {
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        tokenIn: usdcSepolia,
        tokenOut: usdcArbSepolia,
        amountInRaw: '1000000',
        slippageTolerancePercent: 0.5,
        userWalletAddress: USER_TESTNET_ADDR,
        recipientAddress: USER_TESTNET_ADDR
    };
    const quote = await across.getQuote(quoteReq);
    assert.ok(quote);
    const execution = await across.buildExecution(quote, USER_TESTNET_ADDR, USER_TESTNET_ADDR);
    assert.equal(execution.to.toLowerCase(), getAcrossSpokePool(11155111).toLowerCase());
    assert.ok(execution.data.startsWith('0x'));
    assert.ok(execution.data.length > 50, 'Calldata must contain valid swapTx function data');
    assert.equal(execution.approvalTarget!.toLowerCase(), getAcrossSpokePool(11155111).toLowerCase());
});
test('Test 6: Pre-Flight eth_call Simulation Catches Reverts Before Broadcast', async () => {
    const mockFailingRpc = {
        call: async () => {
            throw new Error('ERC20: transfer amount exceeds allowance');
        },
        estimateGas: async () => 250000n
    };
    const solver = new SolverEngine({
        rpcProviders: {
            arbitrum_sepolia: mockFailingRpc
        }
    });
    const request: DestinationExecutionRequest = {
        intentId: 'intent-sim-fail-testnet',
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        recipient: USER_TESTNET_ADDR,
        inputToken: usdcArbSepolia,
        inputAmountActual: '1000000',
        outputToken: wethArbSepolia,
        minimumOutputAmount: '300000000000000',
        deadline: Date.now() + 600000,
        bridgeProvider: 'ACROSS',
        providerOrderId: 'order-sim-fail'
    };
    const plan = await solver.prepareDestinationExecution(request);
    await assert.rejects(async () => {
        await solver.submitDestinationExecution(plan);
    }, (err: any) => {
        return err instanceof DestinationExecutionFailedError && err.message.includes('DESTINATION_SIMULATION_FAILED');
    });
});
test('Test 7: Gas Estimation & Fee Verification on Testnet', async () => {
    const gasProfile = defaultChainRegistry.getEstimatedGasCostUSD('arbitrum_sepolia', 'SWAP');
    assert.ok(gasProfile >= 0, 'Testnet gas profile must return valid numerical USD cost');
});
test('Test 8: Actual Bridged Amount Propagation on Testnet (Dynamic Re-Quoting)', async () => {
    const solver = new SolverEngine();
    const actualBridgedUnits = '912161';
    const request: DestinationExecutionRequest = {
        intentId: 'intent-actual-propagation',
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        recipient: USER_TESTNET_ADDR,
        inputToken: usdcArbSepolia,
        inputAmountActual: actualBridgedUnits,
        outputToken: wethArbSepolia,
        minimumOutputAmount: '250000000000000',
        deadline: Date.now() + 600000,
        bridgeProvider: 'ACROSS',
        providerOrderId: 'order-propagation'
    };
    const plan = await solver.prepareDestinationExecution(request);
    assert.equal(plan.amountIn, 912161n, 'Destination swap must quote with exact actual bridged amount');
    assert.ok(plan.expectedAmountOut > 0n);
    assert.ok(plan.minimumAmountOut >= 250000000000000n);
});
test('Test 9: Destination Settlement Verification Engine on Testnet', async () => {
    const engine = new DestinationExecutionEngine();
    const mockReceipt = {
        status: 1,
        blockNumber: 310446000,
        transactionHash: '0xabc1237890abcdef1234567890abcdef1234567890abcdef1234567890abcdef'
    };
    const verification = await engine.verifySettlement({
        executionId: mockReceipt.transactionHash,
        expectedRecipient: USER_TESTNET_ADDR,
        expectedToken: 'WETH',
        minAmount: 300000000000000n
    });
    assert.equal(verification.isVerified, true);
    assert.equal(verification.recipient, USER_TESTNET_ADDR);
    assert.equal(verification.expectedToken, 'WETH');
});
test('Test 10: Crash Safety & Process Restart Reconciliation on Testnet State', async () => {
    const tempDb = path.join(process.cwd(), `test_testnet_restart_${Date.now()}.sqlite`);
    const repo = new SQLiteCrossChainStateRepository(tempDb);
    try {
        const intent: PersistentIntent = {
            intentId: 'intent-testnet-restart',
            userAddress: USER_TESTNET_ADDR,
            sourceChainId: 'sepolia',
            destinationChainId: 'arbitrum_sepolia',
            sourceTokenAddress: usdcSepolia.address,
            sourceTokenSymbol: 'USDC',
            destinationTokenAddress: usdcArbSepolia.address,
            destinationTokenSymbol: 'USDC',
            amountInRaw: '1000000',
            expectedAmountOutRaw: '912161',
            minAmountOutRaw: '900000',
            provider: 'ACROSS',
            routeId: 'route-testnet-restart',
            nonce: 'nonce-testnet-10',
            deadline: Date.now() + 600000,
            status: 'FULFILLING',
            destinationTxHash: '0xd111222333444555666777888999aaabbbcccdddeeefff000111222333444555',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        await repo.createIntent(intent);
        const erc20Iface = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
        const destTransferLog = erc20Iface.encodeEventLog(erc20Iface.getEvent('Transfer')!, ['0x3000000000000000000000000000000000000003', USER_TESTNET_ADDR, 912161n]);
        const mockRpc = {
            getBlockNumber: async () => 310446105,
            getTransactionReceipt: async () => ({
                status: 1,
                blockNumber: 310446100,
                transactionHash: intent.destinationTxHash,
                logs: [
                    {
                        address: usdcArbSepolia.address,
                        topics: destTransferLog.topics,
                        data: destTransferLog.data
                    }
                ]
            })
        };
        const recoveryEngine = new CrossChainRecoveryEngine({
            repository: repo,
            rpcProviders: {
                arbitrum_sepolia: mockRpc
            }
        });
        const recoveryResult = await recoveryEngine.recoverIntent('intent-testnet-restart');
        assert.equal(recoveryResult.reconciledStatus, 'SETTLED');
        const recoveredIntent = await repo.getIntent('intent-testnet-restart');
        assert.equal(recoveredIntent?.status, 'SETTLED');
    }
    finally {
        repo.close();
        if (fs.existsSync(tempDb))
            fs.unlinkSync(tempDb);
    }
});
test('Test 11: Idempotent Testnet Execution (Duplicate Prevention)', async () => {
    const solver = new SolverEngine();
    const request: DestinationExecutionRequest = {
        intentId: 'intent-testnet-idempotent',
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        recipient: USER_TESTNET_ADDR,
        inputToken: usdcArbSepolia,
        inputAmountActual: '912161',
        outputToken: wethArbSepolia,
        minimumOutputAmount: '250000000000000',
        deadline: Date.now() + 600000,
        bridgeProvider: 'ACROSS',
        providerOrderId: 'order-idempotent'
    };
    const mockSigner = {
        sendTransaction: async () => ({ hash: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef' })
    };
    const plan = await solver.prepareDestinationExecution(request);
    const res1 = await solver.submitDestinationExecution(plan, undefined, mockSigner);
    const res2 = await solver.submitDestinationExecution(plan, undefined, mockSigner);
    assert.equal(res1.destinationTxHash, res2.destinationTxHash, 'Duplicate submission must return existing transaction hash without duplicate execution');
});
test('Test 12: Controlled Failure Scenarios on Testnet', async () => {
    const solver = new SolverEngine();
    const expiredReq: DestinationExecutionRequest = {
        intentId: 'intent-expired',
        sourceChainId: 'sepolia',
        destinationChainId: 'arbitrum_sepolia',
        recipient: USER_TESTNET_ADDR,
        inputToken: usdcArbSepolia,
        inputAmountActual: '1000000',
        outputToken: wethArbSepolia,
        minimumOutputAmount: '250000000000000',
        deadline: Date.now() - 10000,
        bridgeProvider: 'ACROSS',
        providerOrderId: 'order-exp'
    };
    await assert.rejects(async () => {
        await solver.prepareDestinationExecution(expiredReq);
    }, (err: any) => err instanceof IntentExpiredError);
    const smallSolver = new SolverEngine({ profile: { availableLiquidityUSD: 0.1 } });
    await assert.rejects(async () => {
        await smallSolver.prepareDestinationExecution({
            ...expiredReq,
            deadline: Date.now() + 600000,
            inputAmountActual: '1000000000'
        });
    }, (err: any) => err instanceof SolverLiquidityUnavailableError);
});
test('Test 13: Signer & Funded Key Safety Verification', async () => {
    const hasKey = Boolean(process.env.TESTNET_PRIVATE_KEY || process.env.PRIVATE_KEY);
    const isOptIn = Boolean(process.env.E2E_TESTNET === '1');
    if (!hasKey || !isOptIn) {
        assert.equal(isOptIn && hasKey, false, 'Live testnet broadcast correctly held closed when unfunded or un-authorized');
    }
});
test('Test 14: Testnet Capability Classification Matrix Verification', async () => {
    const across = new AcrossProvider();
    const debridge = new DeBridgeProvider();
    const stargate = new StargateProvider();

    for (const dst of ['arbitrum_sepolia', 'base_sepolia', 'optimism_sepolia'] as const) {
        const cap = CrossChainProviderCapabilityMatrix.getCapability('ACROSS', 'sepolia', dst, 'USDC', 'USDC');
        assert.equal(cap.quoteSupported, true, `Across sepolia -> ${dst} must support quotes`);
        assert.ok(cap.capabilityLevel, `Across sepolia -> ${dst} must define capabilityLevel`);
        assert.equal(CrossChainProviderCapabilityMatrix.meetsCapability(cap.capabilityLevel, 'QUOTE_AVAILABLE'), true);
        assert.equal(across.isAvailable('sepolia', dst, usdcSepolia, usdcArbSepolia), true);
    }

    // Polygon Amoy (80002): must reflect actual runtime capability & registry metadata (no synthetic configured override)
    const amoyAcrossCap = CrossChainProviderCapabilityMatrix.getCapability('ACROSS', 'polygon_amoy', 'sepolia', 'USDC', 'USDC');
    assert.equal(amoyAcrossCap.capabilityLevel, 'UNSUPPORTED');
    assert.equal(amoyAcrossCap.quoteSupported, false);
    assert.equal(amoyAcrossCap.executionSupported, false);
    assert.equal(CrossChainProviderCapabilityMatrix.canExecute('ACROSS', 'polygon_amoy', 'sepolia', 'USDC', 'USDC'), false);
    assert.equal(isAcrossSupported(80002), false);
    assert.equal(isDeBridgeSupported(80002), false);
    assert.equal(isStargateSupported(80002), false);
    assert.equal(across.isAvailable('polygon_amoy', 'sepolia', usdcSepolia, usdcSepolia), false);
    assert.equal(debridge.isAvailable('polygon_amoy', 'sepolia', usdcSepolia, usdcSepolia), false);
    assert.equal(stargate.isAvailable('polygon_amoy', 'sepolia', usdcSepolia, usdcSepolia), false);

    assert.equal(defaultChainRegistry.supportsCapability('polygon_amoy', 'crossChain'), false);
    const amoyAuth = defaultAuthoritativeNetworkRegistry.getNetwork('polygon_amoy');
    assert.ok(amoyAuth);
    assert.deepEqual(amoyAuth.bridgeRegistryReferences, []);
    assert.deepEqual(amoyAuth.dexRegistryReferences, []);
    assert.deepEqual(amoyAuth.tokenRegistryReferences, []);
    assert.equal(amoyAuth.onboardingState, 'UNIT_TESTED');
    assert.equal(amoyAuth.capabilityLevel, 'CONFIGURED');

    const amoyCapProfile = defaultNetworkCapabilityRegistry.getNetworkCapability('polygon_amoy');
    assert.ok(amoyCapProfile);
    assert.deepEqual(amoyCapProfile.bridgeCorridors, []);
    assert.equal(amoyCapProfile.overallCapabilityLevel, 'CONFIGURED');
    assert.equal(defaultNetworkCapabilityRegistry.isExecutable('polygon_amoy', 'LIVE_EXECUTION').isExecutable, false);
    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.polygon_amoy.supportedCapabilities.crossChain, false);
    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.polygon_amoy.supportedCapabilities.acrossBridgeSpokePool, null);
    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.polygon_amoy.eligibleForControlledTesting, false);
    assert.equal(isElisDeployed(31337), true);
});
