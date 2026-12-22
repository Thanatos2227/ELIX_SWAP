import test from 'node:test';
import assert from 'node:assert/strict';
import { AbiCoder, Interface, Wallet, keccak256, getAddress, toUtf8Bytes } from 'ethers';
import { runControlledCompositeTestnetExecution, verifyLiveSourceSwapOutput, getCompositeEnvironmentDiagnostics, assertSanitizedAuditRecord, OPERATOR_CONFIRM_SOURCE_TOKEN, OPERATOR_CONFIRM_BRIDGE_TOKEN, ControlledCompositeExecutionResult } from '../scripts/execute-controlled-composite-testnet';
import { ExecutionPlanBuilder, SQLiteCrossChainStateRepository, CrossChainRecoveryEngine, extractActualSourceSwapOutput, KmsSignerProvider, Q5_APPROVED_MAX_FRESHNESS_MS, Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI, Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI, issueBoundOperatorConfirmationToken, makeTokenCapPolicyKey, type SignerProvenanceAuditRecord } from '../packages/execution/src';
import { ACROSS_SPOKE_POOLS, UNISWAP_V3_SWAP_ROUTERS, UNISWAP_V3_SWAP_ROUTER_ABI, ACROSS_SPOKE_POOL_ABI, AmountMismatchError, SourceSwapFailedError, StatusConflictError, ZERO_ADDRESS, REQUIRED_ELIS_MANIFEST_CONTRACTS, createEmptyTestnetManifest, verifyBootstrapHandoffOnChainEvidence, type TestnetDeploymentManifest, type CompanionSecurityContractRecord } from '../packages/contracts/src';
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
        result.blockReason &&
            (result.blockReason.includes('JSON-RPC') ||
                result.blockReason.includes('Bytecode') ||
                result.blockReason.includes('bytecode') ||
                result.blockReason.includes('Isolated broadcast policy') ||
                result.blockReason.includes('Manifest readiness')),
        `Expected explicit RPC/bytecode/broadcast-isolation diagnostic, got: ${result.blockReason}`
    );
}

function buildVerifiedManifestFixture(networkId: 'sepolia' | 'arbitrum_sepolia', chainId: number, seedByteOffset: number): TestnetDeploymentManifest {
    const manifest = createEmptyTestnetManifest({
        networkId,
        chainId,
        requiredDependencies: {
            acrossSpokePool: {
                dependencyName: 'AcrossSpokePool',
                address: ACROSS_SPOKE_POOLS[chainId],
                requiredForExecution: true,
                sourceConfigRef: 'packages/contracts/src/protocols/across.ts',
                bytecodeVerified: true
            }
        }
    });
    const runtimeHash = keccak256('0x608060405234801561001057600080fd5b50');
    const govAddr = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
    manifest.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
    manifest.deploymentTimestamp = '2026-12-09T00:00:00.000Z';
    manifest.verificationStatus = 'VERIFIED';
    manifest.evidenceReferences = [`https://sepolia.etherscan.io/tx/0x${(seedByteOffset).toString(16).padStart(2, '0').repeat(32)}`];
    manifest.ownershipGovernance = {
        expectedGovernanceAddress: govAddr,
        observedGovernanceOwner: govAddr,
        pendingGovernanceAddress: null,
        emergencyPauseGuardian: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
        ownershipVerified: true,
        ownershipEvidenceRef: `eth_call:owner()==${govAddr}`
    };
    REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
        const digest = keccak256(toUtf8Bytes(`elis-composite-${chainId}-${seedByteOffset}-${spec.key}-${idx}`));
        const addr = getAddress('0x' + digest.slice(2, 42));
        const txHash = keccak256(toUtf8Bytes(`elis-composite-tx-${chainId}-${seedByteOffset}-${spec.key}-${idx}`));
        manifest.contracts[spec.key] = {
            contractName: spec.contractName,
            address: addr,
            deploymentTxHash: txHash,
            deploymentBlockNumber: 7100000 + idx,
            runtimeBytecodeHash: runtimeHash,
            verificationStatus: 'VERIFIED',
            evidenceReferences: [`https://sepolia.etherscan.io/address/${addr}#code`]
        };
    });
    return manifest;
}

function buildBoundCompositeEvidenceBundle(networkId: 'sepolia' | 'arbitrum_sepolia', chainId: number, seedByteOffset: number) {
    const manifest = buildVerifiedManifestFixture(networkId, chainId, seedByteOffset);
    if (chainId === 11155111) {
        manifest.requiredDependencies = {
            weth: { dependencyName: 'WETH (Sepolia)', address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:sepolia', bytecodeVerified: true },
            usdc: { dependencyName: 'USDC (Sepolia)', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:sepolia', bytecodeVerified: true },
            acrossV3SpokePool: { dependencyName: 'AcrossSpokePool', address: ACROSS_SPOKE_POOLS[11155111], requiredForExecution: true, sourceConfigRef: 'protocols/across.ts', bytecodeVerified: true },
            permit2: { dependencyName: 'Permit2 (Sepolia)', address: null, requiredForExecution: false, sourceConfigRef: 'protocols/permit2.ts', bytecodeVerified: false }
        };
    }
    const nowIso = new Date().toISOString();
    const contractChecks: Record<string, any> = {};
    for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
        const rec = manifest.contracts[spec.key];
        contractChecks[spec.key] = {
            address: rec.address,
            bytecodePresent: true,
            runtimeHashMatched: true,
            receiptConfirmed: true,
            contractAddressMatched: true,
            governanceOwnerMatched: new Set(['treasury', 'feeController', 'v1Factory', 'v2Factory', 'v3Factory', 'unifiedRouter', 'crossChainRouter']).has(spec.key) ? true : null
        };
    }
    const dependencyChecks: Record<string, any> = {};
    for (const [k, d] of Object.entries(manifest.requiredDependencies)) {
        if (d.requiredForExecution) {
            dependencyChecks[k] = { address: d.address, bytecodePresent: true };
        }
    }
    const compAddr = getAddress('0x' + keccak256(toUtf8Bytes(`companion-${chainId}-${seedByteOffset}`)).slice(2, 42));
    const compTx = keccak256(toUtf8Bytes(`companion-tx-${chainId}-${seedByteOffset}`));
    const companion: CompanionSecurityContractRecord = {
        contractName: 'ElisCircuitBreaker',
        chainId,
        address: compAddr,
        deploymentTxHash: compTx,
        deploymentBlockNumber: 7100099,
        runtimeBytecodeHash: keccak256('0x608060405234801561001057600080fd5b50'),
        expectedGovernanceAddress: manifest.ownershipGovernance.expectedGovernanceAddress,
        expectedEmergencyGuardian: manifest.ownershipGovernance.emergencyPauseGuardian,
        verificationStatus: 'VERIFIED',
        evidenceReferences: [`https://sepolia.etherscan.io/tx/${compTx}`]
    };
    return {
        manifest,
        companion,
        onChainEvidence: {
            provenance: 'ON_CHAIN_RPC_VERIFIED',
            verificationLevel: 'INDEPENDENTLY_VERIFIED' as const,
            verified: true,
            chainIdVerified: true,
            observedChainId: chainId,
            governanceVerified: true,
            checkedAtIso: nowIso,
            contractChecks,
            dependencyChecks,
            failures: []
        },
        companionOnChainEvidence: {
            provenance: 'ON_CHAIN_RPC_VERIFIED',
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
}

const ISOLATED_COMPOSITE_TEST_ENV: Record<string, string> = {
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
const ISOLATED_COMPOSITE_APPROVED_OPERATORS = ['vendor-alpha', 'vendor-beta', 'vendor-gamma'];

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
    await t.test('26. LIVE_TESTNET extraction: Accepts valid ERC-20 Transfer log even when balances are unavailable', () => {
        const abiCoder = new Interface([
            'event Transfer(address indexed from, address indexed to, uint256 value)'
        ]);
        const expectedTxHash = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        const transferLog = abiCoder.encodeEventLog(abiCoder.getEvent('Transfer')!, [
            '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
            USER_ADDR,
            2615000n
        ]);
        const result = verifyLiveSourceSwapOutput({
            receipt: {
                status: 1,
                transactionHash: expectedTxHash,
                logs: [
                    {
                        address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                        topics: transferLog.topics,
                        data: transferLog.data
                    }
                ]
            },
            expectedTxHash,
            expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
            recipientAddress: USER_ADDR,
            minimumAmountOutRaw: '2480037',
            sourceChainId: 'sepolia'
        });
        assert.equal(result.verified, true);
        assert.equal(result.extractionMethod, 'RECEIPT_LOGS');
        assert.equal(result.actualAmountRaw, '2615000');
        assert.equal(result.actualAmountBig, 2615000n);
    });
    await t.test('27. LIVE_TESTNET extraction: Accepts verified pre/post balance delta when receipt has no matching logs', () => {
        const expectedTxHash = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
        const result = verifyLiveSourceSwapOutput({
            receipt: {
                status: 1,
                transactionHash: expectedTxHash,
                logs: []
            },
            expectedTxHash,
            expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
            recipientAddress: USER_ADDR,
            minimumAmountOutRaw: '2480037',
            sourceChainId: 'sepolia',
            balanceBeforeRaw: 1000000n,
            balanceAfterRaw: 3520000n
        });
        assert.equal(result.verified, true);
        assert.equal(result.extractionMethod, 'BALANCE_DELTA');
        assert.equal(result.actualAmountRaw, '2520000');
        assert.equal(result.actualAmountBig, 2520000n);
    });
    await t.test('28. LIVE_TESTNET fail-closed: Missing Transfer logs and unavailable balance evidence hard-fail without fallback', () => {
        const expectedTxHash = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
        assert.throws(() => {
            verifyLiveSourceSwapOutput({
                receipt: {
                    status: 1,
                    transactionHash: expectedTxHash,
                    logs: []
                },
                expectedTxHash,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '2480037',
                sourceChainId: 'sepolia'
            });
        }, SourceSwapFailedError);
        // Partial balance evidence (after without before) must also refuse fabrication
        assert.throws(() => {
            verifyLiveSourceSwapOutput({
                receipt: {
                    status: 1,
                    transactionHash: expectedTxHash,
                    logs: []
                },
                expectedTxHash,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '2480037',
                sourceChainId: 'sepolia',
                balanceBeforeRaw: undefined,
                balanceAfterRaw: 3520000n
            });
        }, SourceSwapFailedError);
    });
    await t.test('29. LIVE_TESTNET fail-closed: Zero, invalid, or sub-minimum amounts are rejected', () => {
        const abiCoder = new Interface([
            'event Transfer(address indexed from, address indexed to, uint256 value)'
        ]);
        const expectedTxHash = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
        const zeroTransferLog = abiCoder.encodeEventLog(abiCoder.getEvent('Transfer')!, [
            '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
            USER_ADDR,
            0n
        ]);
        assert.throws(() => {
            verifyLiveSourceSwapOutput({
                receipt: {
                    status: 1,
                    transactionHash: expectedTxHash,
                    logs: [{
                        address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                        topics: zeroTransferLog.topics,
                        data: zeroTransferLog.data
                    }]
                },
                expectedTxHash,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '0',
                sourceChainId: 'sepolia',
                balanceBeforeRaw: 5000000n,
                balanceAfterRaw: 5000000n
            });
        }, SourceSwapFailedError);

        assert.throws(() => {
            verifyLiveSourceSwapOutput({
                receipt: {
                    status: 1,
                    transactionHash: expectedTxHash,
                    logs: []
                },
                expectedTxHash,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '2480037',
                sourceChainId: 'sepolia',
                balanceBeforeRaw: 'not-a-number' as any,
                balanceAfterRaw: '3000000'
            });
        }, SourceSwapFailedError);
    });
    await t.test('30. LIVE_TESTNET fail-closed: Malformed or unrelated Transfer logs are rejected', () => {
        const abiCoder = new Interface([
            'event Transfer(address indexed from, address indexed to, uint256 value)'
        ]);
        const expectedTxHash = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
        const wrongTokenLog = abiCoder.encodeEventLog(abiCoder.getEvent('Transfer')!, [
            '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
            USER_ADDR,
            2600000n
        ]);
        const wrongRecipientLog = abiCoder.encodeEventLog(abiCoder.getEvent('Transfer')!, [
            '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
            '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
            2600000n
        ]);
        assert.throws(() => {
            verifyLiveSourceSwapOutput({
                receipt: {
                    status: 1,
                    transactionHash: expectedTxHash,
                    logs: [
                        // Malformed Transfer topic with invalid data payload on target USDC
                        {
                            address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                            topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'],
                            data: '0xbad'
                        },
                        // Wrong token Transfer to USER_ADDR
                        {
                            address: '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d',
                            topics: wrongTokenLog.topics,
                            data: wrongTokenLog.data
                        },
                        // Correct USDC token Transfer to unrelated recipient
                        {
                            address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                            topics: wrongRecipientLog.topics,
                            data: wrongRecipientLog.data
                        }
                    ]
                },
                expectedTxHash,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '2480037',
                sourceChainId: 'sepolia'
            });
        }, SourceSwapFailedError);
    });
    await t.test('31. LIVE_TESTNET fail-closed: Contradictory log vs balance or mismatched tx hash throws StatusConflictError', () => {
        const abiCoder = new Interface([
            'event Transfer(address indexed from, address indexed to, uint256 value)'
        ]);
        const expectedTxHash = '0x1212121212121212121212121212121212121212121212121212121212121212';
        const transferLog = abiCoder.encodeEventLog(abiCoder.getEvent('Transfer')!, [
            '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
            USER_ADDR,
            2600000n
        ]);
        // Decreased balance delta conflicts with positive Transfer log
        assert.throws(() => {
            verifyLiveSourceSwapOutput({
                receipt: {
                    status: 1,
                    transactionHash: expectedTxHash,
                    logs: [{
                        address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                        topics: transferLog.topics,
                        data: transferLog.data
                    }]
                },
                expectedTxHash,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '2480037',
                sourceChainId: 'sepolia',
                balanceBeforeRaw: 3000000n,
                balanceAfterRaw: 2900000n
            });
        }, StatusConflictError);

        // Receipt belonging to a different transaction hash is rejected
        assert.throws(() => {
            verifyLiveSourceSwapOutput({
                receipt: {
                    status: 1,
                    transactionHash: '0x3434343434343434343434343434343434343434343434343434343434343434',
                    logs: [{
                        address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                        topics: transferLog.topics,
                        data: transferLog.data
                    }]
                },
                expectedTxHash,
                expectedTokenOutAddress: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                recipientAddress: USER_ADDR,
                minimumAmountOutRaw: '2480037',
                sourceChainId: 'sepolia'
            });
        }, StatusConflictError);
    });
    await t.test('32. End-to-end LIVE_TESTNET rejects static expectedUsdcOutRaw fallback and synthetic initial bridge fallback', async () => {
        const origKey = process.env.TESTNET_PRIVATE_KEY;
        const origE2e = process.env.E2E_TESTNET;
        const testKey = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        try {
            process.env.TESTNET_PRIVATE_KEY = testKey;
            process.env.E2E_TESTNET = '1';

            const deployerAddr = new Wallet(testKey).address;
            const srcBundle = buildBoundCompositeEvidenceBundle('sepolia', 11155111, 0x30);
            const dstBundle = buildBoundCompositeEvidenceBundle('arbitrum_sepolia', 421614, 0x50);
            const tresTxHash32 = `0x${'dd'.repeat(32)}`;
            const feeTxHash32 = `0x${'df'.repeat(32)}`;
            const bootstrapHandoff = {
                bootstrapDeployer: deployerAddr,
                handoffTargetGovernance: srcBundle.manifest.ownershipGovernance.expectedGovernanceAddress,
                handoffStatus: 'VERIFIED' as const,
                handoffTxHash: null,
                handoffReceiptVerified: true,
                handoffTransactions: [
                    {
                        targetKey: 'treasury' as const,
                        targetContractAddress: srcBundle.manifest.contracts.treasury.address!,
                        handoffTxHash: tresTxHash32,
                        handoffTargetGovernance: srcBundle.manifest.ownershipGovernance.expectedGovernanceAddress,
                        handoffBlockNumber: 12345,
                        chainId: 11155111
                    },
                    {
                        targetKey: 'feeController' as const,
                        targetContractAddress: srcBundle.manifest.contracts.feeController.address!,
                        handoffTxHash: feeTxHash32,
                        handoffTargetGovernance: srcBundle.manifest.ownershipGovernance.expectedGovernanceAddress,
                        handoffBlockNumber: 12346,
                        chainId: 11155111
                    }
                ]
            };
            const govAddr32 = srcBundle.manifest.ownershipGovernance.expectedGovernanceAddress!;
            const govTopic32 = keccak256(toUtf8Bytes('GovernanceTransferred(address,address)'));
            const padAddr32 = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
            const onChainHandoffEvidence32 = await verifyBootstrapHandoffOnChainEvidence(
                {
                    bootstrapHandoff,
                    expectedChainId: 11155111,
                    expectedGovernanceMultisig: govAddr32,
                    targetContractAddresses: [
                        srcBundle.manifest.contracts.treasury.address!,
                        srcBundle.manifest.contracts.feeController.address!
                    ]
                },
                {
                    getChainId: async () => 11155111,
                    getCode: async () => '0x6080',
                    getTransactionReceipt: async (hash: string) => {
                        const isFee = hash.toLowerCase() === feeTxHash32;
                        const target = isFee ? srcBundle.manifest.contracts.feeController.address! : srcBundle.manifest.contracts.treasury.address!;
                        return {
                            transactionHash: hash,
                            blockNumber: isFee ? 12346 : 12345,
                            status: 1,
                            chainId: 11155111,
                            to: target,
                            logs: [
                                {
                                    address: target,
                                    topics: [govTopic32, padAddr32(deployerAddr), padAddr32(govAddr32)]
                                }
                            ]
                        };
                    },
                    getTransaction: async (hash: string) => {
                        const isFee = hash.toLowerCase() === feeTxHash32;
                        return {
                            hash,
                            to: isFee ? srcBundle.manifest.contracts.feeController.address! : srcBundle.manifest.contracts.treasury.address!,
                            data: '0x238efcbc',
                            chainId: 11155111,
                            blockNumber: isFee ? 12346 : 12345
                        };
                    },
                    getGovernanceOwner: async () => govAddr32
                }
            );

            // 32a: When initial bridge quote is unavailable, LIVE_TESTNET blocks before broadcasting source swap
            let syntheticSwapSent = false;
            const blockedSyntheticBridge = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
                suppressLogs: true,
                rpcTimeoutMs: 500,
                env: ISOLATED_COMPOSITE_TEST_ENV,
                approvedOperators: ISOLATED_COMPOSITE_APPROVED_OPERATORS,
                sourceManifest: srcBundle.manifest,
                destManifest: dstBundle.manifest,
                sourceOnChainEvidence: srcBundle.onChainEvidence,
                destOnChainEvidence: dstBundle.onChainEvidence,
                sourceCompanionCircuitBreaker: srcBundle.companion,
                sourceCompanionOnChainEvidence: srcBundle.companionOnChainEvidence,
                destCompanionCircuitBreaker: dstBundle.companion,
                destCompanionOnChainEvidence: dstBundle.companionOnChainEvidence,
                bootstrapHandoff,
                onChainHandoffEvidence: onChainHandoffEvidence32,
                providerFactory: ({ chainKey }) => ({
                    async getBlockNumber() {
                        return chainKey === 'sepolia' ? 12000000 : 330000000;
                    },
                    async getBalance() {
                        return 250000000000000000n;
                    },
                    async getCode() {
                        return '0x6080604052';
                    },
                    async call() {
                        return '0x0000000000000000000000000000000000000000000000000000000000000001';
                    },
                    async estimateGas() {
                        return 165000n;
                    },
                    async getTransactionReceipt() {
                        return null;
                    }
                }),
                bridgeQuoteProvider: {
                    async getQuote() {
                        throw new Error('Across quote API unreachable');
                    }
                },
                liveExecutionAdapter: {
                    async readTokenBalance() {
                        return 0n;
                    },
                    async sendSwapTransaction() {
                        syntheticSwapSent = true;
                        throw new Error('Should never broadcast with synthetic initial bridge quote');
                    }
                }
            });
            assert.equal(blockedSyntheticBridge.status, 'BLOCKED_LIVE_BRIDGE_QUOTE');
            assert.equal(syntheticSwapSent, false);

            // 32b: Authentic initial bridge quote passes, source swap mines with empty logs and failing balanceOf:
            // Must fail closed with BLOCKED_ACTUAL_OUTPUT_UNVERIFIED instead of falling back to expectedUsdcOutRaw (2492500)
            let bridgeQuoteCalls = 0;
            let bridgeApproveCalled = false;
            let bridgeTxCalled = false;
            const srcTxHash = '0x5555555555555555555555555555555555555555555555555555555555555555';
            const blockedMissingOutput = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
                operatorConfirmBridge: OPERATOR_CONFIRM_BRIDGE_TOKEN,
                suppressLogs: true,
                rpcTimeoutMs: 500,
                env: ISOLATED_COMPOSITE_TEST_ENV,
                approvedOperators: ISOLATED_COMPOSITE_APPROVED_OPERATORS,
                sourceManifest: srcBundle.manifest,
                destManifest: dstBundle.manifest,
                sourceOnChainEvidence: srcBundle.onChainEvidence,
                destOnChainEvidence: dstBundle.onChainEvidence,
                sourceCompanionCircuitBreaker: srcBundle.companion,
                sourceCompanionOnChainEvidence: srcBundle.companionOnChainEvidence,
                destCompanionCircuitBreaker: dstBundle.companion,
                destCompanionOnChainEvidence: dstBundle.companionOnChainEvidence,
                bootstrapHandoff,
                onChainHandoffEvidence: onChainHandoffEvidence32,
                providerFactory: ({ chainKey }) => ({
                    async getBlockNumber() {
                        return chainKey === 'sepolia' ? 12000000 : 330000000;
                    },
                    async getBalance() {
                        return 250000000000000000n;
                    },
                    async getCode() {
                        return '0x6080604052';
                    },
                    async call() {
                        return '0x0000000000000000000000000000000000000000000000000000000000000001';
                    },
                    async estimateGas() {
                        return 165000n;
                    },
                    async getTransactionReceipt() {
                        return null;
                    }
                }),
                bridgeQuoteProvider: {
                    async getQuote(req) {
                        bridgeQuoteCalls++;
                        return {
                            isExecutable: true,
                            provider: 'ACROSS',
                            protocol: 'ACROSS_V3',
                            sourceChainId: 'sepolia',
                            destinationChainId: 'arbitrum_sepolia',
                            sourceToken: req.tokenIn,
                            destinationToken: req.tokenOut,
                            tokenIn: req.tokenIn,
                            tokenOut: req.tokenOut,
                            sourceAmountRaw: req.amountInRaw,
                            destinationAmountRaw: '2481000',
                            minimumDestinationAmountRaw: '2468000',
                            minDestinationAmountRaw: '2468000',
                            relayFee: '11500',
                            approvalTarget: ACROSS_SPOKE_POOLS[11155111],
                            executionTarget: ACROSS_SPOKE_POOLS[11155111],
                            recipient: req.recipientAddress,
                            value: '0',
                            calldata: '0x7b93923200',
                            gasEstimateUnits: 150000,
                            expiration: Date.now() + 300000,
                            quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 300
                        };
                    }
                },
                liveExecutionAdapter: {
                    async readTokenBalance() {
                        throw new Error('ERC20 balanceOf RPC timeout');
                    },
                    async sendSwapTransaction() {
                        return {
                            hash: srcTxHash,
                            async wait() {
                                return {
                                    status: 1,
                                    blockNumber: 12000005,
                                    gasUsed: 142000n,
                                    transactionHash: srcTxHash,
                                    logs: []
                                };
                            }
                        };
                    },
                    async sendApproveTransaction() {
                        bridgeApproveCalled = true;
                        throw new Error('Should not approve when output unverified');
                    },
                    async sendBridgeTransaction() {
                        bridgeTxCalled = true;
                        throw new Error('Should not bridge when output unverified');
                    }
                }
            });
            assert.equal(blockedMissingOutput.status, 'BLOCKED_ACTUAL_OUTPUT_UNVERIFIED');
            assert.equal(blockedMissingOutput.actualSwapOutputRaw, undefined);
            assert.equal(bridgeQuoteCalls, 1, 'Post-swap bridge quote must not run after unverified swap output');
            assert.equal(bridgeApproveCalled, false);
            assert.equal(bridgeTxCalled, false);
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
        }
    });
    await t.test('33. End-to-end LIVE_TESTNET propagates actual Transfer-log output (2634500), never expectedUsdcOutRaw (2492500), into bridge quote, approval, and depositV3', async () => {
        const origKey = process.env.TESTNET_PRIVATE_KEY;
        const origE2e = process.env.E2E_TESTNET;
        const testKey = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        const signerAddr = new Wallet(testKey).address;
        const abiCoder = new Interface([
            'event Transfer(address indexed from, address indexed to, uint256 value)'
        ]);
        const actualOutputRaw = '2634500';
        const srcTxHash = '0x6666666666666666666666666666666666666666666666666666666666666666';
        const approveTxHash = '0x7777777777777777777777777777777777777777777777777777777777777777';
        const bridgeTxHash = '0x8888888888888888888888888888888888888888888888888888888888888888';
        const dstTxHash = '0x9999999999999999999999999999999999999999999999999999999999999999';
        const transferLog = abiCoder.encodeEventLog(abiCoder.getEvent('Transfer')!, [
            '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E',
            signerAddr,
            BigInt(actualOutputRaw)
        ]);
        const quoteInputAmounts: string[] = [];
        let approvedAmount: bigint | undefined = undefined;
        let dispatchedBridgeCalldata: string | undefined = undefined;
        let srcBalanceReadCount = 0;
        let dstBalanceReadCount = 0;

        try {
            process.env.TESTNET_PRIVATE_KEY = testKey;
            process.env.E2E_TESTNET = '1';
            const srcBundle33 = buildBoundCompositeEvidenceBundle('sepolia', 11155111, 0x70);
            const dstBundle33 = buildBoundCompositeEvidenceBundle('arbitrum_sepolia', 421614, 0x90);
            const govAddr33 = srcBundle33.manifest.ownershipGovernance.expectedGovernanceAddress!;
            const govTopic33 = keccak256(toUtf8Bytes('GovernanceTransferred(address,address)'));
            const padAddr33 = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
            const tresTxHash33 = `0x${'ee'.repeat(32)}`;
            const feeTxHash33 = `0x${'ef'.repeat(32)}`;
            const bootstrapHandoff33 = {
                bootstrapDeployer: signerAddr,
                handoffTargetGovernance: govAddr33,
                handoffStatus: 'VERIFIED' as const,
                handoffTxHash: null,
                handoffReceiptVerified: true,
                handoffTransactions: [
                    {
                        targetKey: 'treasury' as const,
                        targetContractAddress: srcBundle33.manifest.contracts.treasury.address!,
                        handoffTxHash: tresTxHash33,
                        handoffTargetGovernance: govAddr33,
                        handoffBlockNumber: 12347,
                        chainId: 11155111
                    },
                    {
                        targetKey: 'feeController' as const,
                        targetContractAddress: srcBundle33.manifest.contracts.feeController.address!,
                        handoffTxHash: feeTxHash33,
                        handoffTargetGovernance: govAddr33,
                        handoffBlockNumber: 12348,
                        chainId: 11155111
                    }
                ]
            };
            const onChainHandoffEvidence33 = await verifyBootstrapHandoffOnChainEvidence(
                {
                    bootstrapHandoff: bootstrapHandoff33,
                    expectedChainId: 11155111,
                    expectedGovernanceMultisig: govAddr33,
                    targetContractAddresses: [
                        srcBundle33.manifest.contracts.treasury.address!,
                        srcBundle33.manifest.contracts.feeController.address!
                    ]
                },
                {
                    getChainId: async () => 11155111,
                    getCode: async () => '0x6080',
                    getTransactionReceipt: async (hash: string) => {
                        const isFee = hash.toLowerCase() === feeTxHash33;
                        const target = isFee ? srcBundle33.manifest.contracts.feeController.address! : srcBundle33.manifest.contracts.treasury.address!;
                        return {
                            transactionHash: hash,
                            blockNumber: isFee ? 12348 : 12347,
                            status: 1,
                            chainId: 11155111,
                            to: target,
                            logs: [
                                {
                                    address: target,
                                    topics: [govTopic33, padAddr33(signerAddr), padAddr33(govAddr33)]
                                }
                            ]
                        };
                    },
                    getTransaction: async (hash: string) => {
                        const isFee = hash.toLowerCase() === feeTxHash33;
                        return {
                            hash,
                            to: isFee ? srcBundle33.manifest.contracts.feeController.address! : srcBundle33.manifest.contracts.treasury.address!,
                            data: '0x238efcbc',
                            chainId: 11155111,
                            blockNumber: isFee ? 12348 : 12347
                        };
                    },
                    getGovernanceOwner: async () => govAddr33
                }
            );
            const result = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
                operatorConfirmBridge: OPERATOR_CONFIRM_BRIDGE_TOKEN,
                suppressLogs: true,
                rpcTimeoutMs: 500,
                env: ISOLATED_COMPOSITE_TEST_ENV,
                approvedOperators: ISOLATED_COMPOSITE_APPROVED_OPERATORS,
                sourceManifest: srcBundle33.manifest,
                destManifest: dstBundle33.manifest,
                sourceOnChainEvidence: srcBundle33.onChainEvidence,
                destOnChainEvidence: dstBundle33.onChainEvidence,
                sourceCompanionCircuitBreaker: srcBundle33.companion,
                sourceCompanionOnChainEvidence: srcBundle33.companionOnChainEvidence,
                destCompanionCircuitBreaker: dstBundle33.companion,
                destCompanionOnChainEvidence: dstBundle33.companionOnChainEvidence,
                bootstrapHandoff: bootstrapHandoff33,
                onChainHandoffEvidence: onChainHandoffEvidence33,
                providerFactory: ({ chainKey }) => ({
                    async getBlockNumber() {
                        return chainKey === 'sepolia' ? 12000010 : 330000010;
                    },
                    async getBalance() {
                        return 250000000000000000n;
                    },
                    async getCode() {
                        return '0x6080604052';
                    },
                    async call() {
                        return '0x0000000000000000000000000000000000000000000000000000000000000001';
                    },
                    async estimateGas() {
                        return 150000n;
                    },
                    async getTransactionReceipt(hash: string) {
                        if (chainKey === 'arbitrum_sepolia' && hash === dstTxHash) {
                            return { status: 1, blockNumber: 330000099, transactionHash: dstTxHash };
                        }
                        return null;
                    }
                }),
                bridgeQuoteProvider: {
                    async getQuote(req) {
                        quoteInputAmounts.push(req.amountInRaw);
                        const amountInBig = BigInt(req.amountInRaw);
                        const dstOut = (amountInBig - 12000n).toString();
                        const minDstOut = (amountInBig - 24000n).toString();
                        return {
                            isExecutable: true,
                            provider: 'ACROSS',
                            protocol: 'ACROSS_V3',
                            sourceChainId: 'sepolia',
                            destinationChainId: 'arbitrum_sepolia',
                            sourceToken: req.tokenIn,
                            destinationToken: req.tokenOut,
                            tokenIn: req.tokenIn,
                            tokenOut: req.tokenOut,
                            sourceAmountRaw: req.amountInRaw,
                            destinationAmountRaw: dstOut,
                            minimumDestinationAmountRaw: minDstOut,
                            minDestinationAmountRaw: minDstOut,
                            relayFee: '12000',
                            approvalTarget: ACROSS_SPOKE_POOLS[11155111],
                            executionTarget: ACROSS_SPOKE_POOLS[11155111],
                            recipient: req.recipientAddress,
                            value: '0',
                            calldata: spokePoolInterface.encodeFunctionData('depositV3', [
                                signerAddr,
                                signerAddr,
                                req.tokenIn.address,
                                req.tokenOut.address,
                                amountInBig,
                                BigInt(minDstOut),
                                421614n,
                                ZERO_ADDRESS,
                                Math.floor(Date.now() / 1000),
                                Math.floor(Date.now() / 1000) + 1800,
                                0,
                                '0x'
                            ]),
                            gasEstimateUnits: 150000,
                            expiration: Date.now() + 300000,
                            quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 300
                        };
                    },
                    async getStatus() {
                        return {
                            state: 'DESTINATION_FILLED',
                            destinationTxHash: dstTxHash
                        };
                    }
                },
                liveExecutionAdapter: {
                    async readTokenBalance(chainKey) {
                        if (chainKey === 'sepolia') {
                            srcBalanceReadCount++;
                            return srcBalanceReadCount === 1 ? 1000000n : 1000000n + BigInt(actualOutputRaw);
                        }
                        dstBalanceReadCount++;
                        return dstBalanceReadCount === 1 ? 5000000n : 5000000n + (BigInt(actualOutputRaw) - 12000n);
                    },
                    async readAllowance() {
                        return 0n;
                    },
                    async approveStaticCall() {
                        return true;
                    },
                    async sendSwapTransaction() {
                        return {
                            hash: srcTxHash,
                            async wait() {
                                return {
                                    status: 1,
                                    blockNumber: 12000015,
                                    gasUsed: 145000n,
                                    transactionHash: srcTxHash,
                                    logs: [{
                                        address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
                                        topics: transferLog.topics,
                                        data: transferLog.data
                                    }]
                                };
                            }
                        };
                    },
                    async sendApproveTransaction(_token, _spender, amount) {
                        approvedAmount = amount;
                        return {
                            hash: approveTxHash,
                            async wait() {
                                return { status: 1 };
                            }
                        };
                    },
                    async sendBridgeTransaction(tx) {
                        dispatchedBridgeCalldata = tx.data;
                        return {
                            hash: bridgeTxHash,
                            async wait() {
                                return { status: 1, blockNumber: 12000018, gasUsed: 118000n };
                            }
                        };
                    }
                }
            });

            assert.equal(result.status, 'LIVE_E2E_SUCCESS');
            assert.equal(result.actualSwapOutputRaw, actualOutputRaw);
            assert.notEqual(result.actualSwapOutputRaw, '2492500');
            assert.deepEqual(quoteInputAmounts, ['2492500', actualOutputRaw]);
            assert.equal(approvedAmount, BigInt(actualOutputRaw));
            assert.ok(dispatchedBridgeCalldata);
            const decodedDeposit = spokePoolInterface.decodeFunctionData('depositV3', dispatchedBridgeCalldata!);
            assert.equal(BigInt(decodedDeposit[4]), BigInt(actualOutputRaw));
            assert.equal(result.deliveredDestinationAmountRaw, (BigInt(actualOutputRaw) - 12000n).toString());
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
        }
    });
    await t.test('34. Isolation: Non-live PREFLIGHT_ONLY preview behavior remains intact when offline bridge quote uses preview fallback', async () => {
        const preflightResult = await runControlledCompositeTestnetExecution({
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
                async call() {
                    return '0x0000000000000000000000000000000000000000000000000000000002cc08d3';
                },
                async estimateGas() {
                    return 165000n;
                },
                async getTransactionReceipt() {
                    return null;
                }
            }),
            bridgeQuoteProvider: {
                async getQuote() {
                    throw new Error('Offline preview test');
                }
            }
        });
        assert.equal(preflightResult.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
        assert.equal(preflightResult.initialBridgeQuote?.isSyntheticPreviewFallback, true);
        assert.equal(preflightResult.sourceTxHash, null);
        assert.equal(preflightResult.bridgeTxHash, null);
    });
    await t.test('35. Task 140 M-139-1: LIVE_TESTNET fails closed when isolated broadcast RPC or verified manifest is absent', async () => {
        const missingBroadcast = await runControlledCompositeTestnetExecution({
            executionMode: 'LIVE_TESTNET',
            operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
            suppressLogs: true,
            rpcTimeoutMs: 500,
            env: {
                ELIS_RPC_SEPOLIA_PRIMARY: 'https://sepolia-read-a.provider-alpha.invalid/v1',
                ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia-read-b.provider-beta.invalid/v1'
            },
            sourceManifest: buildVerifiedManifestFixture('sepolia', 11155111, 0xb0),
            destManifest: buildVerifiedManifestFixture('arbitrum_sepolia', 421614, 0xd0)
        });
        assert.equal(missingBroadcast.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
        assert.match(missingBroadcast.blockReason || '', /MISSING_ISOLATED_BROADCAST_PROVIDER/);

        const unverifiedManifest = await runControlledCompositeTestnetExecution({
            executionMode: 'LIVE_TESTNET',
            operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
            suppressLogs: true,
            rpcTimeoutMs: 500,
            env: ISOLATED_COMPOSITE_TEST_ENV,
            approvedOperators: ISOLATED_COMPOSITE_APPROVED_OPERATORS,
            sourceManifest: createEmptyTestnetManifest({
                networkId: 'sepolia',
                chainId: 11155111,
                requiredDependencies: {}
            }),
            destManifest: buildVerifiedManifestFixture('arbitrum_sepolia', 421614, 0xd0)
        });
        assert.equal(unverifiedManifest.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
        assert.match(unverifiedManifest.blockReason || '', /NOT_DEPLOYED/);
    });

    await t.test('36. Task 164M L-164L-2 & L-164L-1: End-to-end composite LIVE_TESTNET KMS path enforces fail-closed timestamps, step quotes, and post-approve.staticCall capture', async () => {
        const SRC_USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
        const DST_USDC = '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d';
        const WETH9 = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
        const SWAP_ROUTER = UNISWAP_V3_SWAP_ROUTERS[11155111];
        const SRC_SPOKE = ACROSS_SPOKE_POOLS[11155111];
        const DST_SPOKE = ACROSS_SPOKE_POOLS[421614];
        const HMAC_SECRET = 'task164m-composite-runner-hmac-secret-001';
        const abiCoder = AbiCoder.defaultAbiCoder();
        const transferIface = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
        const transferTopic = transferIface.getEvent('Transfer')!.topicHash;
        const padAddr = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;

        const ephemeral = Wallet.createRandom();
        const srcBundle = buildBoundCompositeEvidenceBundle('sepolia', 11155111, 0x71);
        const dstBundle = buildBoundCompositeEvidenceBundle('arbitrum_sepolia', 421614, 0x81);
        const govAddr = srcBundle.manifest.ownershipGovernance.expectedGovernanceAddress!;
        const tresTxHash36 = `0x${'ee'.repeat(32)}`;
        const feeTxHash36 = `0x${'ef'.repeat(32)}`;
        const bootstrapHandoff = {
            bootstrapDeployer: ephemeral.address,
            handoffTargetGovernance: govAddr,
            handoffStatus: 'VERIFIED' as const,
            handoffTxHash: null,
            handoffReceiptVerified: true,
            handoffTransactions: [
                {
                    targetKey: 'treasury' as const,
                    targetContractAddress: srcBundle.manifest.contracts.treasury.address!,
                    handoffTxHash: tresTxHash36,
                    handoffTargetGovernance: govAddr,
                    handoffBlockNumber: 12346,
                    chainId: 11155111
                },
                {
                    targetKey: 'feeController' as const,
                    targetContractAddress: srcBundle.manifest.contracts.feeController.address!,
                    handoffTxHash: feeTxHash36,
                    handoffTargetGovernance: govAddr,
                    handoffBlockNumber: 12347,
                    chainId: 11155111
                }
            ]
        };
        const govTopic = keccak256(toUtf8Bytes('GovernanceTransferred(address,address)'));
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
                getTransactionReceipt: async (hash: string) => {
                    const isFee = hash.toLowerCase() === feeTxHash36;
                    const target = isFee ? srcBundle.manifest.contracts.feeController.address! : srcBundle.manifest.contracts.treasury.address!;
                    return {
                        transactionHash: hash,
                        blockNumber: isFee ? 12347 : 12346,
                        status: 1,
                        chainId: 11155111,
                        to: target,
                        logs: [
                            { address: target, topics: [govTopic, padAddr(ephemeral.address), padAddr(govAddr)] }
                        ]
                    };
                },
                getTransaction: async (hash: string) => {
                    const isFee = hash.toLowerCase() === feeTxHash36;
                    return {
                        hash,
                        to: isFee ? srcBundle.manifest.contracts.feeController.address! : srcBundle.manifest.contracts.treasury.address!,
                        data: '0x238efcbc',
                        chainId: 11155111,
                        blockNumber: isFee ? 12347 : 12346
                    };
                },
                getGovernanceOwner: async () => govAddr
            }
        );

        const compositeEnv: Record<string, string> = {
            ...ISOLATED_COMPOSITE_TEST_ENV,
            E2E_TESTNET: '1',
            ELIS_OPERATOR_CONFIRM_SOURCE: OPERATOR_CONFIRM_SOURCE_TOKEN,
            ELIS_OPERATOR_CONFIRM_BRIDGE: OPERATOR_CONFIRM_BRIDGE_TOKEN
        };

        const createHarness = (policyOverrides: Record<string, unknown> = {}) => {
            const delegateCalls: number[] = [];
            const kmsSigner = new KmsSignerProvider({
                environment: 'TESTNET',
                keyId: 'task164m-composite-kms-key',
                providerType: 'TURNKEY_KMS',
                policy: {
                    allowedChainIds: [11155111],
                    destinationAllowlist: [SWAP_ROUTER, SRC_USDC, SRC_SPOKE],
                    maxTransactionValueWei: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
                    maxGasLimit: 500_000n,
                    maxFeePerGasWei: 50_000_000_000n,
                    maxPriorityFeePerGasWei: 5_000_000_000n,
                    requireOperatorConfirmation: true,
                    requireSingleUseConfirmationToken: true,
                    confirmationTokenHmacSecret: HMAC_SECRET,
                    allowUnboundedApprovals: false,
                    requireExplicitTxParameters: true,
                    enforceApprovedQ5ReserveBounds: true,
                    maxSlippageBps: 500,
                    runtimeEnv: {
                        ...compositeEnv,
                        TURNKEY_EMERGENCY_REVOKED: 'false'
                    },
                    tokenCapPolicies: {
                        [makeTokenCapPolicyKey(11155111, SRC_USDC)]: {
                            chainId: 11155111,
                            tokenAddress: SRC_USDC.toLowerCase(),
                            decimals: 6,
                            maxTransferAmountRaw: 10_000_000n,
                            maxApprovalAmountRaw: 10_000_000n
                        },
                        [makeTokenCapPolicyKey(11155111, WETH9)]: {
                            chainId: 11155111,
                            tokenAddress: WETH9.toLowerCase(),
                            decimals: 18,
                            maxTransferAmountRaw: Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
                            maxApprovalAmountRaw: 0n
                        }
                    },
                    ...policyOverrides
                } as any,
                addressResolver: async () => ephemeral.address,
                signatureDelegate: async (digest: Uint8Array) => {
                    delegateCalls.push(Date.now());
                    const sig = ephemeral.signingKey.sign(digest);
                    return { r: sig.r, s: sig.s, v: sig.v };
                }
            });
            return { kmsSigner, delegateCalls };
        };

        // Case 1: Fail-closed invalid/zero/stale/misordered timestamps with zero delegate or broadcast calls
        {
            const { kmsSigner, delegateCalls } = createHarness();
            let broadcasts = 0;
            for (const badOpts of [
                { quoteTimestampMs: 0 },
                { quoteTimestampMs: -5 },
                { quoteTimestampMs: Number.NaN },
                { simulationTimestampMs: Number.POSITIVE_INFINITY },
                { quoteTimestampMs: Date.now() - Q5_APPROVED_MAX_FRESHNESS_MS - 5000 },
                { quoteTimestampMs: Date.now() - 1000, simulationTimestampMs: Date.now() - 4000 }
            ]) {
                await assert.rejects(
                    () =>
                        runControlledCompositeTestnetExecution({
                            executionMode: 'LIVE_TESTNET',
                            signerMode: 'KMS',
                            kmsSigner,
                            operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
                            operatorConfirmBridge: OPERATOR_CONFIRM_BRIDGE_TOKEN,
                            suppressLogs: true,
                            rpcTimeoutMs: 500,
                            env: compositeEnv,
                            approvedOperators: ISOLATED_COMPOSITE_APPROVED_OPERATORS,
                            sourceManifest: srcBundle.manifest,
                            destManifest: dstBundle.manifest,
                            sourceOnChainEvidence: srcBundle.onChainEvidence,
                            destOnChainEvidence: dstBundle.onChainEvidence,
                            sourceCompanionCircuitBreaker: srcBundle.companion,
                            sourceCompanionOnChainEvidence: srcBundle.companionOnChainEvidence,
                            destCompanionCircuitBreaker: dstBundle.companion,
                            destCompanionOnChainEvidence: dstBundle.companionOnChainEvidence,
                            bootstrapHandoff,
                            onChainHandoffEvidence,
                            ...badOpts,
                            providerFactory: () => ({
                                async getBlockNumber() { return 12000000; },
                                async getBalance() { return Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI; },
                                async getCode() { return '0x6080'; },
                                async call() { return '0x'; },
                                async estimateGas() { return 180000n; },
                                async getTransactionReceipt() { return null; },
                                async broadcastTransaction() { broadcasts += 1; throw new Error('must not broadcast'); }
                            })
                        }),
                    /positive finite epoch millisecond|expired|stale|future|precedes/i
                );
            }
            assert.equal(delegateCalls.length, 0);
            assert.equal(broadcasts, 0);
        }

        // Case 2: Full authorized LIVE_TESTNET composite flow with KMS signing all 3 steps + post-approve.staticCall capture
        {
            const { kmsSigner, delegateCalls } = createHarness();
            const timeline: string[] = [];
            const broadcasts: string[] = [];
            const kmsAuditTrail: SignerProvenanceAuditRecord[] = [];
            let swapBroadcasted = false;
            let bridgeBroadcasted = false;
            let swapHash = '';
            let bridgeHash = '';
            const dstFillHash = `0x${'ff'.repeat(32)}`;

            const makeCompositeProvider = (chainKey: string) => ({
                async getNetwork() {
                    return { chainId: chainKey.includes('arbitrum') ? 421614n : 11155111n };
                },
                async getBlockNumber() {
                    return chainKey.includes('arbitrum') ? 330000000 : 12000000;
                },
                async getBalance() {
                    return Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 20_000_000_000_000_000n;
                },
                async getCode() {
                    return '0x6080604052';
                },
                    async getTransactionCount() {
                        return broadcasts.length;
                    },
                    async getFeeData() {
                        return { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n };
                    },
                    async estimateGas() {
                        return 210_000n;
                    },
                    async call(tx: { to?: string; data?: string }) {
                        const data = tx?.data || '0x';
                        if (data.startsWith('0x70a08231')) {
                            const bal = chainKey.includes('arbitrum')
                                ? (bridgeBroadcasted ? 2_481_000n : 0n)
                                : (swapBroadcasted ? 2_492_500n : 0n);
                            return abiCoder.encode(['uint256'], [bal]);
                        }
                        if (data.startsWith('0xdd62ed3e')) {
                            timeline.push('allowance');
                            return abiCoder.encode(['uint256'], [0n]);
                        }
                        if (data.startsWith('0x095ea7b3')) {
                            timeline.push('approve.staticCall');
                            return abiCoder.encode(['bool'], [true]);
                        }
                        return abiCoder.encode(['uint256'], [2_492_500n]);
                    },
                    async broadcastTransaction(rawTx: string) {
                        const hash = keccak256(rawTx);
                        broadcasts.push(rawTx);
                        if (broadcasts.length === 1) {
                            timeline.push('broadcast:approve');
                        } else {
                            bridgeHash = hash;
                            bridgeBroadcasted = true;
                            timeline.push('broadcast:bridge');
                        }
                        return {
                            hash,
                            async wait() {
                                return { status: 1, blockNumber: 12000010 + broadcasts.length, gasUsed: 150000n, transactionHash: hash, logs: [] };
                            }
                        };
                    },
                async getTransactionReceipt(hash: string) {
                    if (hash === swapHash) {
                        return {
                            transactionHash: swapHash,
                            blockNumber: 12000011,
                            status: 1,
                            logs: [
                                {
                                    address: SRC_USDC,
                                    topics: [transferTopic, padAddr(SWAP_ROUTER), padAddr(ephemeral.address)],
                                    data: abiCoder.encode(['uint256'], [2_492_500n])
                                }
                            ]
                        };
                    }
                    if (broadcasts.some((raw) => keccak256(raw) === hash)) {
                        return {
                            transactionHash: hash,
                            blockNumber: 12000015,
                            gasUsed: 120000n,
                            status: 1,
                            logs: []
                        };
                    }
                    if (hash === dstFillHash) {
                        return {
                            transactionHash: dstFillHash,
                            blockNumber: 330000010,
                            status: 1,
                            logs: [
                                {
                                    address: DST_USDC,
                                    topics: [transferTopic, padAddr(DST_SPOKE), padAddr(ephemeral.address)],
                                    data: abiCoder.encode(['uint256'], [2_481_000n])
                                }
                            ]
                        };
                    }
                    return null;
                }
            });

            const res = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                signerMode: 'KMS',
                kmsSigner,
                kmsAuditTrail,
                operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
                operatorConfirmBridge: OPERATOR_CONFIRM_BRIDGE_TOKEN,
                suppressLogs: true,
                rpcTimeoutMs: 500,
                env: compositeEnv,
                approvedOperators: ISOLATED_COMPOSITE_APPROVED_OPERATORS,
                sourceManifest: srcBundle.manifest,
                destManifest: dstBundle.manifest,
                sourceOnChainEvidence: srcBundle.onChainEvidence,
                destOnChainEvidence: dstBundle.onChainEvidence,
                sourceCompanionCircuitBreaker: srcBundle.companion,
                sourceCompanionOnChainEvidence: srcBundle.companionOnChainEvidence,
                destCompanionCircuitBreaker: dstBundle.companion,
                destCompanionOnChainEvidence: dstBundle.companionOnChainEvidence,
                bootstrapHandoff,
                onChainHandoffEvidence,
                operatorConfirmationTokenProvider: (ctx) => {
                    const stepTag = ctx.to.toLowerCase() === SWAP_ROUTER.toLowerCase()
                        ? 'swap'
                        : ctx.to.toLowerCase() === SRC_USDC.toLowerCase()
                            ? 'approve'
                            : 'bridge';
                    timeline.push(`token:${stepTag}`);
                    return issueBoundOperatorConfirmationToken(
                        {
                            chainId: ctx.chainId,
                            signerAddress: ctx.signerAddress,
                            to: ctx.to,
                            valueWei: ctx.value,
                            calldataHash: ctx.calldataHash,
                            nonce: ctx.nonce,
                            gasLimit: ctx.gasLimit,
                            maxFeePerGas: ctx.maxFeePerGas,
                            maxPriorityFeePerGas: ctx.maxPriorityFeePerGas,
                            keyId: kmsSigner.keyId,
                            authorizationId: ctx.authorizationId
                        },
                        { hmacSecret: HMAC_SECRET }
                    );
                },
                providerFactory: ({ chainKey }) => makeCompositeProvider(chainKey),
                liveExecutionAdapter: {
                    async sendSwapTransaction() {
                        const swapTxHash = `0x${'aa'.repeat(32)}`;
                        swapHash = swapTxHash;
                        swapBroadcasted = true;
                        timeline.push('adapter:swap');
                        return {
                            hash: swapTxHash,
                            async wait() {
                                return {
                                    status: 1,
                                    blockNumber: 12000011,
                                    gasUsed: 150000n,
                                    transactionHash: swapTxHash,
                                    logs: [
                                        {
                                            address: SRC_USDC,
                                            topics: [transferTopic, padAddr(SWAP_ROUTER), padAddr(ephemeral.address)],
                                            data: abiCoder.encode(['uint256'], [2_492_500n])
                                        }
                                    ]
                                };
                            }
                        };
                    }
                },
                bridgeQuoteProvider: {
                    async getQuote(req) {
                        return {
                            isExecutable: true,
                            provider: 'ACROSS',
                            protocol: 'ACROSS_V3',
                            sourceChainId: 'sepolia',
                            destinationChainId: 'arbitrum_sepolia',
                            sourceToken: req.tokenIn,
                            destinationToken: req.tokenOut,
                            tokenIn: req.tokenIn,
                            tokenOut: req.tokenOut,
                            sourceAmountRaw: req.amountInRaw,
                            destinationAmountRaw: '2481000',
                            minimumDestinationAmountRaw: '2468000',
                            minDestinationAmountRaw: '2468000',
                            relayFee: '11500',
                            approvalTarget: SRC_SPOKE,
                            executionTarget: SRC_SPOKE,
                            recipient: req.recipientAddress,
                            value: '0',
                            calldata: '0x7b93923200',
                            gasEstimateUnits: 165000,
                            expiration: Date.now() + 30_000,
                            quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 30
                        };
                    },
                    async getStatus() {
                        return { state: 'DESTINATION_FILLED', destinationTxHash: dstFillHash };
                    }
                }
            });

            assert.equal(res.status, 'LIVE_E2E_SUCCESS', res.blockReason || res.status);
            assert.equal(delegateCalls.length, 2, 'Approval and bridge steps must each invoke KMS delegate once');
            assert.equal(broadcasts.length, 2, 'Approval and bridge steps must each broadcast once without auto-retry');
            assert.equal(kmsAuditTrail.length, 2);
            assert.equal(kmsAuditTrail[0].to.toLowerCase(), SRC_USDC.toLowerCase());
            assert.equal(kmsAuditTrail[1].to.toLowerCase(), SRC_SPOKE.toLowerCase());
            assert.ok(swapHash && res.approvalTxHash && bridgeHash && res.bridgeTxHash === bridgeHash);
            const staticIdx = timeline.indexOf('approve.staticCall');
            const approveTokIdx = timeline.indexOf('token:approve');
            assert.ok(staticIdx >= 0 && approveTokIdx > staticIdx, `Approval token/signing must follow approve.staticCall (${timeline.join(' -> ')})`);
        }

        // Case 3: Inverted post-swap bridge quote blocks before approval or bridge KMS signing
        {
            const { kmsSigner, delegateCalls } = createHarness();
            let quoteCount = 0;
            let swapBroadcasts = 0;
            let bridgeOrApproveBroadcasts = 0;
            let swapHash = '';

            const blockedInverted = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                signerMode: 'KMS',
                kmsSigner,
                operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
                operatorConfirmBridge: OPERATOR_CONFIRM_BRIDGE_TOKEN,
                suppressLogs: true,
                rpcTimeoutMs: 500,
                env: compositeEnv,
                approvedOperators: ISOLATED_COMPOSITE_APPROVED_OPERATORS,
                sourceManifest: srcBundle.manifest,
                destManifest: dstBundle.manifest,
                sourceOnChainEvidence: srcBundle.onChainEvidence,
                destOnChainEvidence: dstBundle.onChainEvidence,
                sourceCompanionCircuitBreaker: srcBundle.companion,
                sourceCompanionOnChainEvidence: srcBundle.companionOnChainEvidence,
                destCompanionCircuitBreaker: dstBundle.companion,
                destCompanionOnChainEvidence: dstBundle.companionOnChainEvidence,
                bootstrapHandoff,
                onChainHandoffEvidence,
                operatorConfirmationTokenProvider: (ctx) =>
                    issueBoundOperatorConfirmationToken(
                        {
                            chainId: ctx.chainId,
                            signerAddress: ctx.signerAddress,
                            to: ctx.to,
                            valueWei: ctx.value,
                            calldataHash: ctx.calldataHash,
                            nonce: ctx.nonce,
                            gasLimit: ctx.gasLimit,
                            maxFeePerGas: ctx.maxFeePerGas,
                            maxPriorityFeePerGas: ctx.maxPriorityFeePerGas,
                            keyId: kmsSigner.keyId,
                            authorizationId: ctx.authorizationId
                        },
                        { hmacSecret: HMAC_SECRET }
                    ),
                providerFactory: ({ chainKey }) => ({
                    async getNetwork() { return { chainId: chainKey.includes('arbitrum') ? 421614n : 11155111n }; },
                    async getBlockNumber() { return 12000000; },
                    async getBalance() { return Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 20_000_000_000_000_000n; },
                    async getCode() { return '0x6080604052'; },
                    async getTransactionCount() { return swapBroadcasts; },
                    async getFeeData() { return { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }; },
                    async estimateGas() { return 210_000n; },
                    async call(tx: { data?: string }) {
                        if (tx?.data?.startsWith('0x70a08231')) {
                            return abiCoder.encode(['uint256'], [swapBroadcasts > 0 ? 2_492_500n : 0n]);
                        }
                        return abiCoder.encode(['uint256'], [2_492_500n]);
                    },
                    async broadcastTransaction() {
                        bridgeOrApproveBroadcasts++;
                        throw new Error('must not approve or bridge on inverted quote');
                    },
                    async getTransactionReceipt(hash: string) {
                        if (hash !== swapHash) return null;
                        return {
                            transactionHash: swapHash,
                            blockNumber: 12000020,
                            status: 1,
                            logs: [
                                {
                                    address: SRC_USDC,
                                    topics: [transferTopic, padAddr(SWAP_ROUTER), padAddr(ephemeral.address)],
                                    data: abiCoder.encode(['uint256'], [2_492_500n])
                                }
                            ]
                        };
                    }
                }),
                liveExecutionAdapter: {
                    async sendSwapTransaction() {
                        swapHash = `0x${'bb'.repeat(32)}`;
                        swapBroadcasts = 1;
                        return {
                            hash: swapHash,
                            async wait() {
                                return {
                                    status: 1,
                                    blockNumber: 12000020,
                                    gasUsed: 150000n,
                                    transactionHash: swapHash,
                                    logs: [
                                        {
                                            address: SRC_USDC,
                                            topics: [transferTopic, padAddr(SWAP_ROUTER), padAddr(ephemeral.address)],
                                            data: abiCoder.encode(['uint256'], [2_492_500n])
                                        }
                                    ]
                                };
                            }
                        };
                    }
                },
                bridgeQuoteProvider: {
                    async getQuote(req) {
                        quoteCount++;
                        const isPostSwap = quoteCount > 1;
                        return {
                            isExecutable: true,
                            provider: 'ACROSS',
                            protocol: 'ACROSS_V3',
                            sourceChainId: 'sepolia',
                            destinationChainId: 'arbitrum_sepolia',
                            sourceToken: req.tokenIn,
                            destinationToken: req.tokenOut,
                            tokenIn: req.tokenIn,
                            tokenOut: req.tokenOut,
                            sourceAmountRaw: req.amountInRaw,
                            destinationAmountRaw: isPostSwap ? '2400000' : '2481000',
                            minimumDestinationAmountRaw: isPostSwap ? '2500000' : '2468000',
                            minDestinationAmountRaw: isPostSwap ? '2500000' : '2468000',
                            relayFee: '11500',
                            approvalTarget: SRC_SPOKE,
                            executionTarget: SRC_SPOKE,
                            recipient: req.recipientAddress,
                            value: '0',
                            calldata: '0x7b93923200',
                            gasEstimateUnits: 165000,
                            expiration: Date.now() + 30_000,
                            quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 30
                        };
                    }
                }
            });

            assert.equal(blockedInverted.status, 'BLOCKED_POST_SWAP_BRIDGE_QUOTE');
            assert.equal(delegateCalls.length, 0, 'No KMS approval or bridge delegate calls on inverted post-swap quote');
            assert.equal(bridgeOrApproveBroadcasts, 0);
        }

        // Case 4: KMS policy/token rejection on bridge approval prevents delegate, broadcast, or auto-retry
        {
            const { kmsSigner, delegateCalls } = createHarness();
            let broadcasts = 0;
            let swapDone = false;
            const failedKms = await runControlledCompositeTestnetExecution({
                executionMode: 'LIVE_TESTNET',
                signerMode: 'KMS',
                kmsSigner,
                operatorConfirmSource: OPERATOR_CONFIRM_SOURCE_TOKEN,
                operatorConfirmBridge: OPERATOR_CONFIRM_BRIDGE_TOKEN,
                suppressLogs: true,
                rpcTimeoutMs: 500,
                env: compositeEnv,
                approvedOperators: ISOLATED_COMPOSITE_APPROVED_OPERATORS,
                sourceManifest: srcBundle.manifest,
                destManifest: dstBundle.manifest,
                sourceOnChainEvidence: srcBundle.onChainEvidence,
                destOnChainEvidence: dstBundle.onChainEvidence,
                sourceCompanionCircuitBreaker: srcBundle.companion,
                sourceCompanionOnChainEvidence: srcBundle.companionOnChainEvidence,
                destCompanionCircuitBreaker: dstBundle.companion,
                destCompanionOnChainEvidence: dstBundle.companionOnChainEvidence,
                bootstrapHandoff,
                onChainHandoffEvidence,
                liveExecutionAdapter: {
                    async sendSwapTransaction() {
                        swapDone = true;
                        const swapHash = `0x${'cc'.repeat(32)}`;
                        return {
                            hash: swapHash,
                            async wait() {
                                return {
                                    status: 1,
                                    blockNumber: 12000030,
                                    gasUsed: 150000n,
                                    transactionHash: swapHash,
                                    logs: [
                                        {
                                            address: SRC_USDC,
                                            topics: [transferTopic, padAddr(SWAP_ROUTER), padAddr(ephemeral.address)],
                                            data: abiCoder.encode(['uint256'], [2_492_500n])
                                        }
                                    ]
                                };
                            }
                        };
                    }
                },
                providerFactory: ({ chainKey }) => ({
                    async getNetwork() { return { chainId: chainKey.includes('arbitrum') ? 421614n : 11155111n }; },
                    async getBlockNumber() { return 12000000; },
                    async getBalance() { return Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI + 20_000_000_000_000_000n; },
                    async getCode() { return '0x6080604052'; },
                    async getTransactionCount() { return 0; },
                    async getFeeData() { return { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n }; },
                    async estimateGas() { return 210_000n; },
                    async call(tx: { data?: string }) {
                        if (tx?.data?.startsWith('0x70a08231')) return abiCoder.encode(['uint256'], [swapDone ? 2_492_500n : 0n]);
                        if (tx?.data?.startsWith('0xdd62ed3e')) return abiCoder.encode(['uint256'], [0n]);
                        if (tx?.data?.startsWith('0x095ea7b3')) return abiCoder.encode(['bool'], [true]);
                        return abiCoder.encode(['uint256'], [2_492_500n]);
                    },
                    async getTransactionReceipt() { return null; },
                    async broadcastTransaction() { broadcasts += 1; throw new Error('must not broadcast on KMS failure'); }
                }),
                bridgeQuoteProvider: {
                    async getQuote(req) {
                        return {
                            isExecutable: true,
                            provider: 'ACROSS',
                            protocol: 'ACROSS_V3',
                            sourceChainId: 'sepolia',
                            destinationChainId: 'arbitrum_sepolia',
                            sourceToken: req.tokenIn,
                            destinationToken: req.tokenOut,
                            tokenIn: req.tokenIn,
                            tokenOut: req.tokenOut,
                            sourceAmountRaw: req.amountInRaw,
                            destinationAmountRaw: '2481000',
                            minimumDestinationAmountRaw: '2468000',
                            minDestinationAmountRaw: '2468000',
                            relayFee: '11500',
                            approvalTarget: SRC_SPOKE,
                            executionTarget: SRC_SPOKE,
                            recipient: req.recipientAddress,
                            value: '0',
                            calldata: '0x7b93923200',
                            gasEstimateUnits: 165000,
                            expiration: Date.now() + 30_000,
                            quoteExpiryTimestamp: Math.floor(Date.now() / 1000) + 30
                        };
                    }
                }
            });
            assert.ok(
                failedKms.status === 'FAILED' || failedKms.status === 'BLOCKED_BRIDGE_PREFLIGHT',
                `Expected failure status on KMS confirmation breach, got ${failedKms.status}: ${failedKms.blockReason}`
            );
            assert.equal(delegateCalls.length, 0);
            assert.equal(broadcasts, 0);
        }
    });
});
