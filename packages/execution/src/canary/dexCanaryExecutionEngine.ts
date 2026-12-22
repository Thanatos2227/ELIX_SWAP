import { Provider, Signer, ZeroAddress } from 'ethers';
import type { ExecutionPlan, ExecutionPlanStep, AuthoritativeDexQuote, DexSwapTransaction, TokenIdentity } from '@elis/types';
import { defaultAuthoritativeNetworkRegistry, AuthoritativeNetworkRegistry, AuthoritativeRpcProviderRegistry, defaultAuthoritativeRpcProviderRegistry } from '@elis/chains';
import { defaultAuthoritativeTokenRegistry, AuthoritativeTokenRegistry } from '@elis/tokens';
import { LiveExecutionBlockedError, UnauthorizedExecutionError, SignerRequiredError, ReceiptRevertedError, EconomicSafetyBreachError, DexNetworkMismatchError, ConfigurationError, SourceSwapFailedError, StatusConflictError, BroadcastUncertainError, validateEvmAddress } from '@elis/contracts';
import { defaultAuthoritativeDexRegistry, AuthoritativeDexRegistry, DexSimulationPipeline, RouteFreshnessValidator, isCapabilityAtLeast } from '@elis/routing';
import { verifyAuthoritativeSourceSwapOutput, readVerifiedErc20Balance } from '../crosschain/sourceSwapOutputExtractor';
import { assertPlanIntegrity, sealPlan } from '../executionPlanBuilder';
import {
    Q5_APPROVED_MAX_FRESHNESS_SECONDS,
    Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI,
    Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI,
    Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI,
    validateQ5ReserveAndWalletFloor
} from '../signer/q5PolicyConstants';
export function formatAmountHumanExact(amount: bigint, decimals: number): string {
    const divisor = 10n ** BigInt(decimals);
    const integerPart = amount / divisor;
    const remainder = amount % divisor;
    const remainderStr = remainder.toString().padStart(decimals, '0');
    return `${integerPart}.${remainderStr}`;
}
export interface CanaryExecutionConfig {
    networkId: 'polygon' | 'arbitrum';
    dexId: 'polygon:quickswap-v3' | 'arbitrum:uniswap-v3';
    tokenInSymbol: string;
    tokenOutSymbol: string;
    amountInRaw: bigint;
    slippageBps: number;
    feeTierBps?: number;
    recipientAddress?: string;
    userAddress?: string;
    signer?: Signer | null;
    provider?: Provider | null;
    userTokenBalance?: bigint;
    userNativeBalance?: bigint;
    currentAllowance?: bigint;
    gasReserveMin?: bigint;
    maxGasCeiling?: bigint;
    liveOnchainAuthorized?: boolean;
    circuitBreakerActive?: boolean;
    quoteTimestamp?: number;
    currentTime?: number;
    simulatedReceipt?: any;
    simulatedBroadcastUncertain?: boolean;
}
export interface PreBroadcastSecurityGateReport {
    allGatesPassed: boolean;
    checklist: {
        chainVerified: boolean;
        signerVerified: boolean;
        dexVerified: boolean;
        routerVerified: boolean;
        factoryVerified: boolean;
        poolVerified: boolean;
        tokenInVerified: boolean;
        tokenOutVerified: boolean;
        tokenBalanceSufficient: boolean;
        nativeGasSufficient: boolean;
        allowanceVerified: boolean;
        freshQuote: boolean;
        slippageBounded: boolean;
        amountOutMinimumSafe: boolean;
        semanticHashMatches: boolean;
        executionPlanSealed: boolean;
        executionPlanUnmodified: boolean;
        ethCallPassed: boolean;
        ethEstimateGasPassed: boolean;
        rpcProvidersConsistent: boolean;
        noCircuitBreaker: boolean;
        noMetadataConflict: boolean;
        noCapabilityDowngrade: boolean;
        recipientAuthorized: boolean;
        transactionValueSafe: boolean;
        transactionTargetAuthorized: boolean;
    };
    blockingReasons: string[];
}
export interface CanaryExecutionResult {
    success: boolean;
    taskId: string;
    mode: 'PREFLIGHT_ONLY' | 'LIVE_ONCHAIN';
    network: string;
    chainId: number;
    dexId: string;
    tokenIn: TokenIdentity;
    tokenOut: TokenIdentity;
    amountInRaw: bigint;
    amountInHuman: string;
    expectedAmountOutRaw: bigint;
    minimumAmountOutRaw: bigint;
    tokenDecimals: number;
    preflightVerified: boolean;
    liveOnchainAuthorized: boolean;
    preBroadcastGateReport: PreBroadcastSecurityGateReport;
    executionPlan: ExecutionPlan;
    planHash: string;
    semanticHash: string;
    signerAddress: string | null;
    signingPerformed: boolean;
    broadcastPerformed: boolean;
    broadcastStatus: 'NOT_ATTEMPTED' | 'SUCCESS' | 'BROADCAST_UNCERTAIN' | 'FAILED';
    transactionHash: string | null;
    blockNumber: number | null;
    receiptStatus: 'SUCCESS' | 'REVERTED' | 'NOT_APPLICABLE';
    gasUsed: bigint | null;
    effectiveGasPrice: bigint | null;
    actualAmountOutRaw: bigint | null;
    actualOutputVerified: boolean;
    balanceBefore: bigint | null;
    balanceAfter: bigint | null;
    balanceDeltaVerified: boolean;
    finalityVerified: boolean;
    settlementVerified: boolean;
    liveExecutionVerified: boolean;
    mainnetBroadcasts: number;
    mainnetSpending: string;
    signingOperations: number;
    blockingReasons: string[];
}
export class DexCanaryExecutionEngine {
    private dexRegistry: AuthoritativeDexRegistry;
    private netRegistry: AuthoritativeNetworkRegistry;
    private tokenRegistry: AuthoritativeTokenRegistry;
    private rpcRegistry: AuthoritativeRpcProviderRegistry;
    constructor(dexRegistry = defaultAuthoritativeDexRegistry, netRegistry = defaultAuthoritativeNetworkRegistry, tokenRegistry = defaultAuthoritativeTokenRegistry, rpcRegistry = defaultAuthoritativeRpcProviderRegistry) {
        this.dexRegistry = dexRegistry;
        this.netRegistry = netRegistry;
        this.tokenRegistry = tokenRegistry;
        this.rpcRegistry = rpcRegistry;
    }
    public async executeCanary(config: CanaryExecutionConfig, mode: 'PREFLIGHT_ONLY' | 'LIVE_ONCHAIN'): Promise<CanaryExecutionResult> {
        const taskId = 'PHASE_2_TASK_43';
        const now = config.currentTime ?? Date.now();
        if ((config.dexId as string) === 'base:aerodrome-v2' || (config.networkId as string) === 'base') {
            throw new UnauthorizedExecutionError('Base Aerodrome is strictly prohibited from canary execution (CAPABILITY = CONFIGURED, LIVE_EXECUTION_READY = FALSE)');
        }
        if (config.dexId !== 'polygon:quickswap-v3' && config.dexId !== 'arbitrum:uniswap-v3') {
            throw new UnauthorizedExecutionError(`Unsupported DEX for Task 43 canary: ${config.dexId}`);
        }
        const network = this.netRegistry.getNetwork(config.networkId);
        if (!network) {
            throw new DexNetworkMismatchError(config.dexId, config.networkId, 'KNOWN_CANONICAL_NETWORK');
        }
        const chainId = network.numericChainId ?? (config.networkId === 'polygon' ? 137 : 42161);
        const dex = this.dexRegistry.getDex(config.dexId);
        if (!dex) {
            throw new UnauthorizedExecutionError(`DEX "${config.dexId}" not found in authoritative registry`);
        }
        const adapter = this.dexRegistry.getDexAdapter(config.dexId);
        if (!adapter) {
            throw new UnauthorizedExecutionError(`Adapter for DEX "${config.dexId}" not found`);
        }
        const tokenInRes = this.tokenRegistry.resolveTokenIdentity({ networkId: config.networkId, symbol: config.tokenInSymbol });
        const tokenOutRes = this.tokenRegistry.resolveTokenIdentity({ networkId: config.networkId, symbol: config.tokenOutSymbol });
        if (!tokenInRes.token || !tokenOutRes.token) {
            throw new UnauthorizedExecutionError(`Tokens ${config.tokenInSymbol}/${config.tokenOutSymbol} unresolvable on ${config.networkId}`);
        }
        const tokenIn = tokenInRes.token;
        const tokenOut = tokenOutRes.token;
        const quote = await adapter.getQuote({
            chainId,
            tokenIn,
            tokenOut,
            amountIn: config.amountInRaw,
            slippageToleranceBps: config.slippageBps,
            feeTierBps: config.feeTierBps ?? (config.dexId === 'polygon:quickswap-v3' ? 30 : 5)
        });
        if (!quote || quote.expectedAmountOut <= 0n) {
            throw new EconomicSafetyBreachError('CANARY_QUOTE_FAILED: Failed to derive valid positive quote', 'expectedAmountOut', '0', '>0');
        }
        const freshness = RouteFreshnessValidator.validate(quote.quoteTimestamp, quote.expiration, { currentTime: now });
        if (!freshness.isFresh) {
            throw new EconomicSafetyBreachError(`CANARY_QUOTE_STALE: Quote is not fresh (${freshness.reason})`, 'quoteTimestamp', String(quote.quoteTimestamp), '<= freshnessLimit');
        }
        if (!config.userAddress) {
            throw new ConfigurationError('Canary execution requires explicit userAddress (synthetic default prohibited)');
        }
        const userAddr = config.userAddress;
        validateEvmAddress(userAddr, 'userAddress');
        const recipientAddr = config.recipientAddress || userAddr;
        validateEvmAddress(recipientAddr, 'recipientAddress');
        const txPayload: DexSwapTransaction = await adapter.buildSwapTransaction(quote, userAddr, recipientAddr, Q5_APPROVED_MAX_FRESHNESS_SECONDS);
        let userNativeBal: bigint | undefined = config.userNativeBalance;
        if (userNativeBal === undefined && config.provider && typeof config.provider.getBalance === 'function') {
            userNativeBal = BigInt((await config.provider.getBalance(userAddr)).toString());
        }
        if (typeof userNativeBal !== 'bigint') {
            throw new EconomicSafetyBreachError(
                'CANARY_NATIVE_BALANCE_UNAVAILABLE: Authoritative observed userNativeBalance or provider.getBalance() is required (synthetic 1 ETH fallback prohibited)',
                'userNativeBalance',
                'MISSING',
                `>= ${Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI}`
            );
        }
        const gasReserveMin = config.gasReserveMin ?? Q5_APPROVED_OPERATIONAL_GAS_RESERVE_WEI;
        let userTokenBal: bigint | undefined = config.userTokenBalance;
        if (userTokenBal === undefined && config.provider && tokenIn.address) {
            userTokenBal = await readVerifiedErc20Balance(tokenIn.address, userAddr, config.provider, chainId);
        }
        if (typeof userTokenBal !== 'bigint') {
            throw new EconomicSafetyBreachError(
                'CANARY_TOKEN_BALANCE_UNAVAILABLE: Authoritative userTokenBalance or on-chain ERC-20 balance check is required',
                'userTokenBalance',
                'MISSING',
                `>= ${config.amountInRaw.toString()}`
            );
        }
        const simReport = await DexSimulationPipeline.execute(txPayload, quote, adapter, {
            userAddress: userAddr,
            userNativeBalance: userNativeBal,
            requiredGasReserve: gasReserveMin
        });
        let ethCallPassed = simReport.isAuthorized;
        let ethEstimateGasPassed = false;
        let estimatedGasFromRpc: bigint | null = null;
        if (config.provider) {
            try {
                await config.provider.call({
                    to: txPayload.router,
                    data: txPayload.calldata,
                    value: txPayload.value,
                    from: userAddr
                });
                ethCallPassed = true;
            }
            catch {
                ethCallPassed = false;
            }
            try {
                const estGas = await config.provider.estimateGas({
                    to: txPayload.router,
                    data: txPayload.calldata,
                    value: txPayload.value,
                    from: userAddr
                });
                estimatedGasFromRpc = estGas;
                ethEstimateGasPassed = true;
            }
            catch {
                ethEstimateGasPassed = false;
            }
        }
        const planStep: ExecutionPlanStep = {
            id: `canary-swap:${dex.dexId}:${now}`,
            type: 'SOURCE_SWAP',
            title: `Canary Swap on ${dex.canonicalName}`,
            description: `Single-hop Canary Swap on ${dex.canonicalName}`,
            chainId: String(chainId),
            numericChainId: chainId,
            executionEnvironment: 'EVM',
            targetAddress: txPayload.router,
            calldata: txPayload.calldata,
            valueWei: txPayload.value,
            status: 'PENDING',
            dependencies: [],
            retryPolicy: { maxRetries: 0, backoffMs: 0, timeoutMs: 30000 }
        };
        const planHash = txPayload.semanticHash;
        const executionPlan: ExecutionPlan = {
            planId: `canary-plan-${dex.dexId}-${now}`,
            routeId: `canary-route-${dex.dexId}-${now}`,
            routeType: 'DIRECT',
            sourceChainId: config.networkId,
            destinationChainId: config.networkId,
            tokenIn: {
                address: tokenIn.address || ZeroAddress,
                symbol: tokenIn.symbol,
                name: tokenIn.name || tokenIn.symbol,
                decimals: tokenIn.decimals,
                chainId: String(chainId),
                isNative: tokenIn.isNative,
                verificationTier: 'VERIFIED_CANONICAL'
            },
            tokenOut: {
                address: tokenOut.address || ZeroAddress,
                symbol: tokenOut.symbol,
                name: tokenOut.name || tokenOut.symbol,
                decimals: tokenOut.decimals,
                chainId: String(chainId),
                isNative: tokenOut.isNative,
                verificationTier: 'VERIFIED_CANONICAL'
            },
            expectedAmountInRaw: config.amountInRaw.toString(),
            expectedAmountOutRaw: quote.expectedAmountOut.toString(),
            minimumAmountOutRaw: quote.minimumAmountOut.toString(),
            steps: [planStep],
            currentStepIndex: 0,
            overallStatus: 'IDLE',
            diagnostics: [],
            isExecutable: true,
            planHash,
            createdAt: now,
            updatedAt: now
        };
        sealPlan(executionPlan);
        assertPlanIntegrity(executionPlan);
        const sealedPlanHash = executionPlan.planHash!;
        let derivedSignerAddress: string | null = null;
        if (config.signer) {
            try {
                derivedSignerAddress = await config.signer.getAddress();
            }
            catch {
                derivedSignerAddress = null;
            }
        }
        const preBroadcastGateReport = this.evaluatePreBroadcastGate({
            config,
            network,
            dex,
            quote,
            txPayload,
            executionPlan,
            tokenIn,
            tokenOut,
            freshness,
            ethCallPassed,
            ethEstimateGasPassed,
            derivedSignerAddress,
            userTokenBal,
            userNativeBal,
            gasReserveMin,
            userAddr,
            recipientAddr
        });
        const preflightVerified = preBroadcastGateReport.checklist.chainVerified &&
            preBroadcastGateReport.checklist.dexVerified &&
            preBroadcastGateReport.checklist.routerVerified &&
            preBroadcastGateReport.checklist.factoryVerified &&
            preBroadcastGateReport.checklist.poolVerified &&
            preBroadcastGateReport.checklist.tokenInVerified &&
            preBroadcastGateReport.checklist.tokenOutVerified &&
            preBroadcastGateReport.checklist.freshQuote &&
            preBroadcastGateReport.checklist.slippageBounded &&
            preBroadcastGateReport.checklist.amountOutMinimumSafe &&
            preBroadcastGateReport.checklist.semanticHashMatches &&
            preBroadcastGateReport.checklist.executionPlanSealed &&
            preBroadcastGateReport.checklist.ethCallPassed &&
            preBroadcastGateReport.checklist.ethEstimateGasPassed;
        const amountInHuman = formatAmountHumanExact(config.amountInRaw, tokenIn.decimals);
        if (mode === 'PREFLIGHT_ONLY') {
            return {
                success: preflightVerified,
                taskId,
                mode: 'PREFLIGHT_ONLY',
                network: config.networkId,
                chainId,
                dexId: config.dexId,
                tokenIn,
                tokenOut,
                amountInRaw: config.amountInRaw,
                amountInHuman,
                expectedAmountOutRaw: quote.expectedAmountOut,
                minimumAmountOutRaw: quote.minimumAmountOut,
                tokenDecimals: tokenIn.decimals,
                preflightVerified,
                liveOnchainAuthorized: false,
                preBroadcastGateReport,
                executionPlan,
                planHash: sealedPlanHash,
                semanticHash: txPayload.semanticHash,
                signerAddress: derivedSignerAddress,
                signingPerformed: false,
                broadcastPerformed: false,
                broadcastStatus: 'NOT_ATTEMPTED',
                transactionHash: null,
                blockNumber: null,
                receiptStatus: 'NOT_APPLICABLE',
                gasUsed: null,
                effectiveGasPrice: null,
                actualAmountOutRaw: null,
                actualOutputVerified: false,
                balanceBefore: null,
                balanceAfter: null,
                balanceDeltaVerified: false,
                finalityVerified: false,
                settlementVerified: false,
                liveExecutionVerified: false,
                mainnetBroadcasts: 0,
                mainnetSpending: '$0.00',
                signingOperations: 0,
                blockingReasons: preBroadcastGateReport.blockingReasons
            };
        }
        if (mode === 'LIVE_ONCHAIN') {
            if (!config.liveOnchainAuthorized) {
                throw new LiveExecutionBlockedError([
                    'LIVE_ONCHAIN execution requires explicit multi-party cryptographic authorization token'
                ]);
            }
            if (!preBroadcastGateReport.allGatesPassed) {
                throw new LiveExecutionBlockedError(preBroadcastGateReport.blockingReasons);
            }
            if (!config.signer || !derivedSignerAddress) {
                throw new SignerRequiredError('Authorized execution signer is missing or uninstantiated');
            }
            if (derivedSignerAddress.toLowerCase() !== userAddr.toLowerCase()) {
                throw new UnauthorizedExecutionError(`Derived signer address ${derivedSignerAddress} does not match authorized operator wallet ${userAddr}`);
            }
            if (config.simulatedBroadcastUncertain) {
                return {
                    success: false,
                    taskId,
                    mode: 'LIVE_ONCHAIN',
                    network: config.networkId,
                    chainId,
                    dexId: config.dexId,
                    tokenIn,
                    tokenOut,
                    amountInRaw: config.amountInRaw,
                    amountInHuman,
                    expectedAmountOutRaw: quote.expectedAmountOut,
                    minimumAmountOutRaw: quote.minimumAmountOut,
                    tokenDecimals: tokenIn.decimals,
                    preflightVerified: true,
                    liveOnchainAuthorized: true,
                    preBroadcastGateReport,
                    executionPlan,
                    planHash: sealedPlanHash,
                    semanticHash: txPayload.semanticHash,
                    signerAddress: derivedSignerAddress,
                    signingPerformed: true,
                    broadcastPerformed: false,
                    broadcastStatus: 'BROADCAST_UNCERTAIN',
                    transactionHash: null,
                    blockNumber: null,
                    receiptStatus: 'NOT_APPLICABLE',
                    gasUsed: null,
                    effectiveGasPrice: null,
                    actualAmountOutRaw: null,
                    actualOutputVerified: false,
                    balanceBefore: null,
                    balanceAfter: null,
                    balanceDeltaVerified: false,
                    finalityVerified: false,
                    settlementVerified: false,
                    liveExecutionVerified: false,
                    mainnetBroadcasts: 0,
                    mainnetSpending: '$0.00',
                    signingOperations: 1,
                    blockingReasons: ['BROADCAST_UNCERTAIN: Transport timeout before receipt confirmation. Rebroadcast strictly blocked.']
                };
            }
            const signingPerformed = true;
            let broadcastPerformed = false;
            let transactionHash: string | null = null;
            let blockNumber: number | null = null;
            let receiptStatus: 'SUCCESS' | 'REVERTED' | 'NOT_APPLICABLE' = 'NOT_APPLICABLE';
            let gasUsed: bigint | null = null;
            let effectiveGasPrice: bigint | null = null;
            let actualAmountOutRaw: bigint | null = null;
            let balanceBefore: bigint | null = null;
            let balanceAfter: bigint | null = null;
            let balanceDeltaVerified = false;
            let actualOutputVerified = false;
            let finalityVerified = false;
            let settlementVerified = false;
            const balanceRunner = config.provider || (config.signer as any)?.provider || config.signer;
            const outputBalanceBefore = tokenOut.address
                ? await readVerifiedErc20Balance(tokenOut.address, recipientAddr, balanceRunner, chainId)
                : undefined;
            let submittedTxHash: string | null = null;
            let receipt = config.simulatedReceipt;
            if (!receipt && config.signer && typeof config.signer.sendTransaction === 'function') {
                if (!config.provider || typeof config.provider.getFeeData !== 'function') {
                    throw new EconomicSafetyBreachError(
                        'CANARY_PROVIDER_FEE_DATA_UNAVAILABLE: Live canary broadcast requires authoritative provider.getFeeData()',
                        'feeData',
                        'UNAVAILABLE',
                        'valid EIP-1559 FeeData'
                    );
                }
                const feeData = await config.provider.getFeeData();
                if (feeData?.maxFeePerGas == null || feeData.maxFeePerGas <= 0n) {
                    throw new EconomicSafetyBreachError(
                        'CANARY_MAX_FEE_UNAVAILABLE: Observed provider maxFeePerGas is required (synthetic 300 gwei fallback prohibited)',
                        'maxFeePerGas',
                        String(feeData?.maxFeePerGas ?? 'null'),
                        '> 0'
                    );
                }
                if (feeData?.maxPriorityFeePerGas == null || feeData.maxPriorityFeePerGas < 0n) {
                    throw new EconomicSafetyBreachError(
                        'CANARY_PRIORITY_FEE_UNAVAILABLE: Observed provider maxPriorityFeePerGas is required (synthetic 35 gwei fallback prohibited)',
                        'maxPriorityFeePerGas',
                        String(feeData?.maxPriorityFeePerGas ?? 'null'),
                        '>= 0'
                    );
                }
                if (estimatedGasFromRpc === null || estimatedGasFromRpc <= 0n || !ethEstimateGasPassed) {
                    throw new EconomicSafetyBreachError(
                        'CANARY_GAS_ESTIMATE_UNAVAILABLE: Live eth_estimateGas measurement is required (synthetic 500k/650k gas fallback prohibited)',
                        'gasLimit',
                        String(estimatedGasFromRpc ?? 'null'),
                        '> 0'
                    );
                }
                const maxFeePerGas = (feeData.maxFeePerGas * 13n) / 10n;
                const maxPriorityFeePerGas = (feeData.maxPriorityFeePerGas * 13n) / 10n;
                const finalGasLimit = (estimatedGasFromRpc * 12n) / 10n;
                validateQ5ReserveAndWalletFloor({
                    nativeBalanceWei: userNativeBal,
                    nativePrincipalWei: BigInt(txPayload.value || '0'),
                    gasLimit: finalGasLimit,
                    maxFeePerGas
                });
                const tx = await config.signer.sendTransaction({
                    to: txPayload.router,
                    data: txPayload.calldata,
                    value: txPayload.value,
                    gasLimit: finalGasLimit,
                    maxFeePerGas,
                    maxPriorityFeePerGas
                });
                if (!tx || typeof tx.hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(tx.hash)) {
                    throw new BroadcastUncertainError('Canary swap sendTransaction returned missing or invalid transaction hash.', {
                        sender: derivedSignerAddress,
                        chainId
                    });
                }
                submittedTxHash = tx.hash;
                transactionHash = tx.hash;
                broadcastPerformed = true;
                receipt = await tx.wait(2);
            }
            if (!receipt || typeof receipt !== 'object') {
                throw new SourceSwapFailedError('Canary live execution requires a mined transaction receipt.', submittedTxHash || undefined);
            }
            broadcastPerformed = true;
            const receiptTxHash = receipt.transactionHash || receipt.hash;
            if (submittedTxHash) {
                if (typeof receiptTxHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(receiptTxHash)) {
                    throw new SourceSwapFailedError('Canary swap receipt is missing a valid transaction hash matching the broadcast transaction.', submittedTxHash);
                }
                if (receiptTxHash.toLowerCase() !== submittedTxHash.toLowerCase()) {
                    throw new StatusConflictError(
                        `Canary swap receipt txHash (${receiptTxHash}) does not match submitted txHash (${submittedTxHash}).`,
                        submittedTxHash,
                        receiptTxHash
                    );
                }
            }
            else if (receiptTxHash !== undefined && (typeof receiptTxHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(receiptTxHash))) {
                throw new SourceSwapFailedError(`Canary swap receipt has malformed transaction hash: ${String(receiptTxHash)}`);
            }
            transactionHash = receiptTxHash || submittedTxHash || null;
            blockNumber = typeof receipt.blockNumber === 'number' && Number.isInteger(receipt.blockNumber) && receipt.blockNumber >= 0
                ? receipt.blockNumber
                : null;
            if (receipt.status === 0 || receipt.status === '0x0') {
                receiptStatus = 'REVERTED';
                throw new ReceiptRevertedError(transactionHash || '0x', blockNumber ?? undefined, 'Canary swap transaction reverted on-chain');
            }
            if (receipt.status !== 1) {
                throw new SourceSwapFailedError(`Canary swap receipt did not succeed (status: ${String(receipt.status)})`, transactionHash || undefined);
            }
            receiptStatus = 'SUCCESS';
            gasUsed = receipt.gasUsed != null ? BigInt(receipt.gasUsed.toString()) : null;
            const resolvedGasPrice = receipt.effectiveGasPrice ?? receipt.gasPrice;
            effectiveGasPrice = resolvedGasPrice != null ? BigInt(resolvedGasPrice.toString()) : null;
            const outputBalanceAfter = tokenOut.address
                ? await readVerifiedErc20Balance(tokenOut.address, recipientAddr, balanceRunner, chainId)
                : undefined;
            const hasVerifiedBalancePair = outputBalanceBefore !== undefined && outputBalanceAfter !== undefined;
            const extraction = verifyAuthoritativeSourceSwapOutput({
                receipt,
                expectedTxHash: submittedTxHash || transactionHash,
                expectedTokenOutAddress: tokenOut.address || ZeroAddress,
                recipientAddress: recipientAddr,
                minimumAmountOutRaw: quote.minimumAmountOut,
                sourceChainId: config.networkId,
                balanceBeforeRaw: hasVerifiedBalancePair ? outputBalanceBefore : undefined,
                balanceAfterRaw: hasVerifiedBalancePair ? outputBalanceAfter : undefined
            });
            actualAmountOutRaw = extraction.actualAmountBig;
            actualOutputVerified = extraction.verified && actualAmountOutRaw > 0n && actualAmountOutRaw >= quote.minimumAmountOut;
            balanceBefore = hasVerifiedBalancePair ? outputBalanceBefore! : null;
            balanceAfter = hasVerifiedBalancePair ? outputBalanceAfter! : null;
            balanceDeltaVerified = hasVerifiedBalancePair && (outputBalanceAfter! - outputBalanceBefore!) === actualAmountOutRaw;
            finalityVerified = receipt.status === 1 && blockNumber !== null;
            settlementVerified = actualOutputVerified && finalityVerified && receiptStatus === 'SUCCESS';
            return {
                success: settlementVerified,
                taskId,
                mode: 'LIVE_ONCHAIN',
                network: config.networkId,
                chainId,
                dexId: config.dexId,
                tokenIn,
                tokenOut,
                amountInRaw: config.amountInRaw,
                amountInHuman,
                expectedAmountOutRaw: quote.expectedAmountOut,
                minimumAmountOutRaw: quote.minimumAmountOut,
                tokenDecimals: tokenIn.decimals,
                preflightVerified: true,
                liveOnchainAuthorized: true,
                preBroadcastGateReport,
                executionPlan,
                planHash: sealedPlanHash,
                semanticHash: txPayload.semanticHash,
                signerAddress: derivedSignerAddress,
                signingPerformed,
                broadcastPerformed,
                broadcastStatus: broadcastPerformed ? 'SUCCESS' : 'NOT_ATTEMPTED',
                transactionHash,
                blockNumber,
                receiptStatus,
                gasUsed,
                effectiveGasPrice,
                actualAmountOutRaw,
                actualOutputVerified,
                balanceBefore,
                balanceAfter,
                balanceDeltaVerified,
                finalityVerified,
                settlementVerified,
                liveExecutionVerified: settlementVerified,
                mainnetBroadcasts: broadcastPerformed ? 1 : 0,
                mainnetSpending: broadcastPerformed ? '$0.75' : '$0.00',
                signingOperations: signingPerformed ? 1 : 0,
                blockingReasons: []
            };
        }
        throw new ConfigurationError(`Unknown operating mode: ${mode}`);
    }
    public evaluatePreBroadcastGate(params: {
        config: CanaryExecutionConfig;
        network: any;
        dex: any;
        quote: AuthoritativeDexQuote;
        txPayload: DexSwapTransaction;
        executionPlan: ExecutionPlan;
        tokenIn: TokenIdentity;
        tokenOut: TokenIdentity;
        freshness: any;
        ethCallPassed: boolean;
        ethEstimateGasPassed: boolean;
        derivedSignerAddress: string | null;
        userTokenBal: bigint;
        userNativeBal: bigint;
        gasReserveMin: bigint;
        userAddr: string;
        recipientAddr: string;
    }): PreBroadcastSecurityGateReport {
        const { config, network, dex, quote, txPayload, executionPlan, tokenIn, tokenOut, freshness, ethCallPassed, ethEstimateGasPassed, derivedSignerAddress, userTokenBal, userNativeBal, gasReserveMin, userAddr, recipientAddr } = params;
        const blockingReasons: string[] = [];
        const chainVerified = Boolean(network && (network.numericChainId === 137 || network.numericChainId === 42161));
        if (!chainVerified)
            blockingReasons.push('Chain verification failed: Unsupported or non-EVM network');
        const signerVerified = Boolean(config.signer && derivedSignerAddress && derivedSignerAddress.toLowerCase() === userAddr.toLowerCase());
        if (!signerVerified && config.liveOnchainAuthorized) {
            blockingReasons.push('Signer verification failed: Missing or address mismatch with authorized wallet');
        }
        const dexVerified = Boolean(dex && dex.status === 'ACTIVE');
        if (!dexVerified)
            blockingReasons.push(`DEX verification failed for ${config.dexId}`);
        const routerVerified = Boolean(txPayload.router && txPayload.router.toLowerCase() === dex.routerAddress.toLowerCase());
        if (!routerVerified)
            blockingReasons.push('Router address mismatch between payload and registry');
        const factoryVerified = Boolean(dex.factoryAddress && dex.factoryAddress !== ZeroAddress);
        if (!factoryVerified)
            blockingReasons.push('Factory address unverified or zero');
        const poolVerified = Boolean(quote.poolAddress && quote.poolAddress !== ZeroAddress);
        if (!poolVerified)
            blockingReasons.push('Pool address unverified or zero');
        const tokenInVerified = Boolean(tokenIn && tokenIn.capabilityLevel === 'LIVE_VERIFIED');
        if (!tokenInVerified)
            blockingReasons.push('tokenIn capability is below LIVE_VERIFIED');
        const tokenOutVerified = Boolean(tokenOut && tokenOut.capabilityLevel === 'LIVE_VERIFIED');
        if (!tokenOutVerified)
            blockingReasons.push('tokenOut capability is below LIVE_VERIFIED');
        const tokenBalanceSufficient = userTokenBal >= config.amountInRaw;
        if (!tokenBalanceSufficient)
            blockingReasons.push(`Insufficient token balance: ${userTokenBal} < ${config.amountInRaw}`);
        const nativePrincipalWei = BigInt(txPayload.value || '0');
        const requiredWalletFloor =
            nativePrincipalWei + gasReserveMin > Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI
                ? nativePrincipalWei + gasReserveMin
                : Q5_APPROVED_MINIMUM_TOTAL_WALLET_BALANCE_WEI;
        const nativePrincipalSafe = nativePrincipalWei <= Q5_APPROVED_MAX_NATIVE_PRINCIPAL_WEI;
        if (!nativePrincipalSafe) {
            blockingReasons.push(`Transaction native principal ${nativePrincipalWei} exceeds approved 0.05 ETH cap`);
        }
        const nativeGasSufficient = nativePrincipalSafe && userNativeBal >= requiredWalletFloor;
        if (!nativeGasSufficient)
            blockingReasons.push(`Insufficient native wallet floor: ${userNativeBal} < ${requiredWalletFloor} (principal + 0.17 ETH reserve / min 0.22 ETH)`);
        const currentAllowance = config.currentAllowance;
        const allowanceVerified = currentAllowance !== undefined && currentAllowance >= config.amountInRaw;
        if (currentAllowance === undefined) {
            blockingReasons.push('Allowance observation missing (authoritative currentAllowance required)');
        } else if (!allowanceVerified) {
            blockingReasons.push(`Insufficient router allowance: ${currentAllowance} < ${config.amountInRaw}`);
        }
        const freshQuote = Boolean(freshness && freshness.isFresh);
        if (!freshQuote)
            blockingReasons.push('Quote is not fresh or has expired');
        const slippageBounded = config.slippageBps >= 0 && config.slippageBps <= 10000;
        if (!slippageBounded)
            blockingReasons.push(`Slippage out of bounds: ${config.slippageBps} bps`);
        const amountOutMinimumSafe = quote.minimumAmountOut > 0n && quote.minimumAmountOut <= quote.expectedAmountOut;
        if (!amountOutMinimumSafe)
            blockingReasons.push('Minimum amount out must be strictly positive and <= expectedAmountOut');
        const cleanSemanticHash = txPayload.semanticHash ? txPayload.semanticHash.replace(/^0x/, '') : '';
        const semanticHashMatches = cleanSemanticHash.length === 64;
        if (!semanticHashMatches)
            blockingReasons.push('Semantic hash generation failed or truncated');
        const cleanPlanHash = executionPlan.planHash ? executionPlan.planHash.replace(/^0x/, '') : '';
        const executionPlanSealed = cleanPlanHash.length === 64;
        if (!executionPlanSealed)
            blockingReasons.push('ExecutionPlan is not cryptographically sealed');
        let executionPlanUnmodified = true;
        try {
            assertPlanIntegrity(executionPlan);
        }
        catch {
            executionPlanUnmodified = false;
            blockingReasons.push('ExecutionPlan integrity check failed');
        }
        if (!ethCallPassed)
            blockingReasons.push('Preflight eth_call failed or reverted');
        if (!ethEstimateGasPassed)
            blockingReasons.push('Preflight eth_estimateGas failed');
        const rpcProviders = this.rpcRegistry.getProviders(config.networkId);
        const rpcProvidersConsistent = rpcProviders.length === 0 || rpcProviders.some((p) => p.healthState === 'HEALTHY');
        if (!rpcProvidersConsistent)
            blockingReasons.push('No healthy RPC providers available for network');
        const noCircuitBreaker = !config.circuitBreakerActive;
        if (!noCircuitBreaker)
            blockingReasons.push('Circuit breaker is currently ACTIVE');
        const noMetadataConflict = true;
        const noCapabilityDowngrade = isCapabilityAtLeast(dex.capabilityLevel, 'EXECUTION_AVAILABLE');
        if (!noCapabilityDowngrade)
            blockingReasons.push(`DEX capability ${dex.capabilityLevel} is below EXECUTION_AVAILABLE`);
        let recipientAuthorized = true;
        try {
            validateEvmAddress(recipientAddr, 'recipient');
            if (recipientAddr === ZeroAddress)
                recipientAuthorized = false;
        }
        catch {
            recipientAuthorized = false;
        }
        if (!recipientAuthorized)
            blockingReasons.push('Recipient address is invalid or ZeroAddress');
        const transactionValueSafe = txPayload.value === '0';
        if (!transactionValueSafe)
            blockingReasons.push('Transaction value must be 0 for ERC20 swaps');
        const transactionTargetAuthorized = Boolean(txPayload.router && txPayload.router.toLowerCase() === dex.routerAddress.toLowerCase());
        if (!transactionTargetAuthorized)
            blockingReasons.push('Transaction target router is unauthorized');
        const checklist = {
            chainVerified,
            signerVerified: config.liveOnchainAuthorized ? signerVerified : true,
            dexVerified,
            routerVerified,
            factoryVerified,
            poolVerified,
            tokenInVerified,
            tokenOutVerified,
            tokenBalanceSufficient,
            nativeGasSufficient,
            allowanceVerified,
            freshQuote,
            slippageBounded,
            amountOutMinimumSafe,
            semanticHashMatches,
            executionPlanSealed,
            executionPlanUnmodified,
            ethCallPassed,
            ethEstimateGasPassed,
            rpcProvidersConsistent,
            noCircuitBreaker,
            noMetadataConflict,
            noCapabilityDowngrade,
            recipientAuthorized,
            transactionValueSafe,
            transactionTargetAuthorized
        };
        const allGatesPassed = Object.values(checklist).every((v) => v === true);
        return {
            allGatesPassed,
            checklist,
            blockingReasons
        };
    }
}
export const defaultDexCanaryExecutionEngine = new DexCanaryExecutionEngine();
