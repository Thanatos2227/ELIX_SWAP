import { JsonRpcProvider, FetchRequest, Contract, formatUnits, formatEther, Wallet, getAddress, parseEther } from 'ethers';
import { defaultDexCanaryExecutionEngine, validateAndNormalizeScopedPrivateKey } from '../packages/execution/src';
import { defaultAuthoritativeRpcProviderRegistry } from '@elis/chains';
import type { CanaryExecutionConfig } from '../packages/execution/src/canary';
import { EXPECTED_OPERATOR_ADDRESS, validateIsolatedPolygonBroadcastUrl, assertIsolatedBroadcastWalletBinding, selectHealthyPolygonReadProvider } from './execute-controlled-polygon-crosschain';
import { resolveScopedSignerKey } from './secure-runtime-loader';
const HARD_PROCESS_TIMEOUT_MS = 300000;
const PROVIDER_OPERATION_TIMEOUT_MS = 60000;
const processTimer = setTimeout(() => {
    console.error('\n[FATAL] Canary Execution Timeout Exceeded. Fail-closed invoked.');
    process.exit(1);
}, HARD_PROCESS_TIMEOUT_MS);
processTimer.unref();
const POLYGON_HEALTHY_RPCS = [
    'https://polygon-bor-rpc.publicnode.com',
    'https://polygon.drpc.org',
    'https://polygon.gateway.tenderly.co'
];
const WMATIC_ADDR = getAddress('0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270'.toLowerCase());
const USDC_ADDR = getAddress('0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'.toLowerCase());
const QUICKSWAP_ROUTER = getAddress('0xf5b509bB0909a69B1c207E495f687a596C168E12'.toLowerCase());
const ERC20_ABI = [
    'function balanceOf(address owner) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function decimals() view returns (uint8)',
    'function symbol() view returns (string)'
];
export type OwnedOrRawCanaryProvider =
    | CanaryRpcProvider
    | { provider: CanaryRpcProvider; owned: boolean };
export async function getQuorumProviderWithOwnership(probeOptions?: {
    rpcUrls?: readonly string[];
    sharedProvider?: CanaryRpcProvider;
    probeFactory?: (rpcUrl: string, timeoutMs: number) => CanaryRpcProvider;
}): Promise<{ provider: CanaryRpcProvider; owned: boolean }> {
    return selectHealthyPolygonReadProvider<CanaryRpcProvider>({
        rpcUrls: probeOptions?.rpcUrls ?? POLYGON_HEALTHY_RPCS,
        timeoutMs: PROVIDER_OPERATION_TIMEOUT_MS,
        sharedProvider: probeOptions?.sharedProvider,
        probeFactory: probeOptions?.probeFactory
    });
}
export async function getQuorumProvider(probeOptions?: {
    rpcUrls?: readonly string[];
    sharedProvider?: CanaryRpcProvider;
    probeFactory?: (rpcUrl: string, timeoutMs: number) => CanaryRpcProvider;
}): Promise<CanaryRpcProvider> {
    const res = await getQuorumProviderWithOwnership(probeOptions);
    return res.provider;
}
export interface CanaryRpcProvider {
    getNetwork(): Promise<{ chainId: bigint | number }>;
    getBlockNumber(): Promise<number>;
    getBalance(address: string): Promise<bigint>;
    getTransactionCount(address: string): Promise<number>;
    getFeeData(): Promise<any>;
    call(tx: any): Promise<string>;
    estimateGas(tx: any): Promise<bigint>;
    destroy?: () => void | Promise<void>;
}
export interface ControlledCanarySwapOptions {
    env?: Record<string, string | undefined>;
    readProvider?: CanaryRpcProvider;
    readProviderFactory?: () => Promise<OwnedOrRawCanaryProvider>;
    broadcastProviderFactory?: (rpcUrl: string) => CanaryRpcProvider;
    canaryEngine?: Pick<typeof defaultDexCanaryExecutionEngine, 'executeCanary'>;
    signerKeyOverride?: string;
}
async function safeDestroyProvider(p: { destroy?: () => void | Promise<void> } | null | undefined): Promise<void> {
    if (!p || typeof p.destroy !== 'function') {
        return;
    }
    try {
        await p.destroy();
    }
    catch {
    }
}
export async function withOwnedPolygonProviders<T>(params: {
    readProvider?: CanaryRpcProvider;
    readProviderFactory: () => Promise<OwnedOrRawCanaryProvider>;
    fn: (ctx: {
        provider: CanaryRpcProvider;
        trackBroadcastProvider: (b: CanaryRpcProvider) => CanaryRpcProvider;
    }) => Promise<T>;
}): Promise<T> {
    let ownedReadProvider: CanaryRpcProvider | null = null;
    let ownedBroadcastProvider: CanaryRpcProvider | null = null;
    try {
        let provider: CanaryRpcProvider;
        if (params.readProvider) {
            provider = params.readProvider;
        }
        else {
            const selectedRead = await params.readProviderFactory();
            if (selectedRead && typeof selectedRead === 'object' && 'provider' in selectedRead && 'owned' in selectedRead) {
                provider = selectedRead.provider;
                ownedReadProvider = selectedRead.owned ? selectedRead.provider : null;
            }
            else {
                provider = selectedRead;
                ownedReadProvider = selectedRead;
            }
        }
        return await params.fn({
            provider,
            trackBroadcastProvider: (b) => {
                if (b === provider) {
                    throw new Error('SHARED_READ_PROVIDER_FORBIDDEN_FOR_BROADCAST: Broadcast provider cannot reuse shared read provider');
                }
                ownedBroadcastProvider = b;
                return b;
            }
        });
    }
    finally {
        const destroyedHandles = new Set<object>();
        const destroyOwnedOnce = async (p: CanaryRpcProvider | null | undefined) => {
            if (!p || destroyedHandles.has(p)) {
                return;
            }
            destroyedHandles.add(p);
            await safeDestroyProvider(p);
        };
        await destroyOwnedOnce(ownedBroadcastProvider);
        await destroyOwnedOnce(ownedReadProvider);
    }
}
export async function runControlledCanarySwap(options?: ControlledCanarySwapOptions) {
    console.log('================================================================');
    console.log('ELIS — PHASE 2: CONTROLLED LIVE CANARY SWAP EXECUTION');
    console.log('================================================================');
    console.log('TARGET_NETWORK:       Polygon Mainnet (Chain ID: 137)');
    console.log('TARGET_DEX:           polygon:quickswap-v3');
    console.log('AUTHORIZED_WALLET:    ' + EXPECTED_OPERATOR_ADDRESS);
    console.log('PAIR:                 WMATIC -> USDC');
    console.log('INPUT_AMOUNT:         1.0 WMATIC (1000000000000000000 wei)');
    console.log('MODE:                 LIVE_ONCHAIN (Operator Authorized)');
    console.log('================================================================\n');
    const envObj = options?.env ?? process.env;
    try {
    return await withOwnedPolygonProviders({
        readProvider: options?.readProvider,
        readProviderFactory: options?.readProviderFactory ?? (() => getQuorumProviderWithOwnership()),
        fn: async ({ provider, trackBroadcastProvider }) => {
    console.log('[STAGE 1] Multi-Provider Quorum & RPC Consensus Verification...');
    const network = await provider.getNetwork();
    const headBlock = await provider.getBlockNumber();
    console.log(`  -> Chain ID Consensus: ${network.chainId}`);
    console.log(`  -> Current Head Block: ${headBlock}\n`);
    try {
        defaultAuthoritativeRpcProviderRegistry.registerProvider({
            providerId: 'polygon-bor-publicnode',
            providerName: 'Polygon Bor PublicNode',
            networkId: 'polygon',
            family: 'EVM',
            namespace: 'eip155',
            environment: 'MAINNET',
            endpointClass: 'PUBLIC',
            endpoint: POLYGON_HEALTHY_RPCS[0],
            transport: 'HTTPS',
            readCapability: true,
            preflightCapability: true,
            broadcastCapability: false,
            websocketCapability: false,
            priority: 1,
            timeoutMs: PROVIDER_OPERATION_TIMEOUT_MS,
            healthState: 'HEALTHY',
            expectedChainIdentity: { family: 'EVM', namespace: 'eip155', chainId: '137', numericChainId: 137 },
            verificationStatus: 'CONFIGURED',
            rateLimitPolicy: { maxRequestsPerSec: 50, burstCapacity: 100 },
            retryPolicy: { maxRetries: 3, backoffBaseMs: 150, maxBackoffMs: 1500 },
            lastVerifiedAt: Date.now()
        });
    }
    catch {
    }
    console.log('[STAGE 2] Authoritative Execution Wallet & Isolated Broadcast Provider Verification...');
    const broadcastCheck = validateIsolatedPolygonBroadcastUrl({ env: envObj, sharedReadUrls: POLYGON_HEALTHY_RPCS });
    if (!broadcastCheck.valid || !broadcastCheck.url) {
        throw new Error(`ISOLATED_BROADCAST_REQUIRED: ${broadcastCheck.reason}`);
    }
    const broadcastProvider = trackBroadcastProvider(
        options?.broadcastProviderFactory
            ? options.broadcastProviderFactory(broadcastCheck.url)
            : (() => {
                const broadcastReq = new FetchRequest(broadcastCheck.url);
                broadcastReq.timeout = PROVIDER_OPERATION_TIMEOUT_MS;
                return new JsonRpcProvider(broadcastReq, 137, { staticNetwork: true });
            })()
    );
    const broadcastNet = await broadcastProvider.getNetwork();
    if (BigInt(broadcastNet.chainId) !== 137n) {
        throw new Error(`CHAIN_ID_MISMATCH: Isolated broadcast provider reported chainId ${broadcastNet.chainId}, expected 137`);
    }
    const resolvedKeyInfo = options?.signerKeyOverride !== undefined
        ? { rawKey: options.signerKeyOverride, runtimeSource: 'TEST_OVERRIDE' }
        : resolveScopedSignerKey('MAINNET', process.cwd());
    if (!resolvedKeyInfo.rawKey) {
        throw new Error('SIGNER_UNAVAILABLE: Signer key unavailable in secure runtime');
    }
    const { normalizedKey } = validateAndNormalizeScopedPrivateKey(resolvedKeyInfo.rawKey, {
        scope: 'MAINNET',
        context: options?.signerKeyOverride !== undefined ? 'execute-canary-swap:override' : 'execute-canary-swap'
    });
    const wallet = new Wallet(normalizedKey, broadcastProvider as any);
    assertIsolatedBroadcastWalletBinding({
        wallet,
        readProvider: provider,
        broadcastProvider
    });
    if (wallet.address.toLowerCase() !== EXPECTED_OPERATOR_ADDRESS.toLowerCase()) {
        throw new Error(`SIGNER_ADDRESS_MISMATCH: Signer mismatch: derived ${wallet.address} != authorized ${EXPECTED_OPERATOR_ADDRESS}`);
    }
    console.log(`  -> Signer Configured (${resolvedKeyInfo.runtimeSource}). Derived: ${wallet.address}`);
    console.log(`  -> Signer Match: TRUE\n`);
    console.log('[STAGE 3] Querying Baseline Balances Before Swap...');
    const wmaticContract = new Contract(WMATIC_ADDR, ERC20_ABI, provider as any);
    const usdcContract = new Contract(USDC_ADDR, ERC20_ABI, provider as any);
    const [polBalBefore, wmaticBalBefore, usdcBalBefore, allowanceBefore, initialNonce] = await Promise.all([
        provider.getBalance(EXPECTED_OPERATOR_ADDRESS),
        wmaticContract.balanceOf(EXPECTED_OPERATOR_ADDRESS),
        usdcContract.balanceOf(EXPECTED_OPERATOR_ADDRESS),
        wmaticContract.allowance(EXPECTED_OPERATOR_ADDRESS, QUICKSWAP_ROUTER),
        provider.getTransactionCount(EXPECTED_OPERATOR_ADDRESS)
    ]);
    console.log(`  - Initial Nonce:            ${initialNonce}`);
    console.log(`  - Native POL Balance:       ${formatEther(polBalBefore)} POL (${polBalBefore.toString()} wei)`);
    console.log(`  - WMATIC Balance:           ${formatUnits(wmaticBalBefore, 18)} WMATIC (${wmaticBalBefore.toString()} wei)`);
    console.log(`  - USDC Balance:             ${formatUnits(usdcBalBefore, 6)} USDC (${usdcBalBefore.toString()} raw)`);
    console.log(`  - WMATIC Router Allowance:  ${formatUnits(allowanceBefore, 18)} WMATIC (${allowanceBefore.toString()} wei)\n`);
    if (wmaticBalBefore < parseEther('1.0')) {
        throw new Error('INSUFFICIENT_WMATIC_BALANCE: Insufficient WMATIC balance for 1.0 WMATIC canary swap');
    }
    if (allowanceBefore < parseEther('1.0')) {
        throw new Error('INSUFFICIENT_WMATIC_ALLOWANCE: Insufficient WMATIC router allowance');
    }
    console.log('[STAGE 4] Executing Live Canary Swap via DexCanaryExecutionEngine...');
    const canaryConfig: CanaryExecutionConfig = {
        networkId: 'polygon',
        dexId: 'polygon:quickswap-v3',
        tokenInSymbol: 'WMATIC',
        tokenOutSymbol: 'USDC',
        amountInRaw: parseEther('1.0'),
        slippageBps: 50,
        feeTierBps: 30,
        userAddress: EXPECTED_OPERATOR_ADDRESS,
        recipientAddress: EXPECTED_OPERATOR_ADDRESS,
        signer: wallet,
        provider: provider as any,
        userTokenBalance: wmaticBalBefore,
        userNativeBalance: polBalBefore,
        currentAllowance: allowanceBefore,
        gasReserveMin: parseEther('0.01'),
        liveOnchainAuthorized: true
    };
    const canaryEngine = options?.canaryEngine ?? defaultDexCanaryExecutionEngine;
    const result = await canaryEngine.executeCanary(canaryConfig, 'LIVE_ONCHAIN');
    console.log('\n[STAGE 5] Verifying Post-Swap Balances and Settlement Evidence...');
    const [polBalAfter, wmaticBalAfter, usdcBalAfter, allowanceAfter] = await Promise.all([
        provider.getBalance(EXPECTED_OPERATOR_ADDRESS),
        wmaticContract.balanceOf(EXPECTED_OPERATOR_ADDRESS),
        usdcContract.balanceOf(EXPECTED_OPERATOR_ADDRESS),
        wmaticContract.allowance(EXPECTED_OPERATOR_ADDRESS, QUICKSWAP_ROUTER)
    ]);
    const usdcReceived = usdcBalAfter - usdcBalBefore;
    console.log(`  - Native POL Balance After:  ${formatEther(polBalAfter)} POL`);
    console.log(`  - WMATIC Balance After:      ${formatUnits(wmaticBalAfter, 18)} WMATIC`);
    console.log(`  - USDC Balance After:        ${formatUnits(usdcBalAfter, 6)} USDC (+${formatUnits(usdcReceived, 6)} USDC received)`);
    console.log(`  - WMATIC Allowance After:    ${formatUnits(allowanceAfter, 18)} WMATIC`);
    console.log('\n================================================================');
    console.log('CANARY EXECUTION RESULT');
    console.log('================================================================');
    console.log(`SUCCESS:                  ${result.success}`);
    console.log(`TRANSACTION_HASH:         ${result.transactionHash}`);
    console.log(`BLOCK_NUMBER:             ${result.blockNumber}`);
    console.log(`RECEIPT_STATUS:           ${result.receiptStatus}`);
    console.log(`GAS_USED:                 ${result.gasUsed?.toString()}`);
    console.log(`EXPECTED_AMOUNT_OUT:      ${result.expectedAmountOutRaw.toString()} raw (${formatUnits(result.expectedAmountOutRaw, 6)} USDC)`);
    console.log(`MINIMUM_AMOUNT_OUT:       ${result.minimumAmountOutRaw.toString()} raw (${formatUnits(result.minimumAmountOutRaw, 6)} USDC)`);
    console.log(`ACTUAL_AMOUNT_OUT:        ${usdcReceived.toString()} raw (${formatUnits(usdcReceived, 6)} USDC)`);
    console.log(`OUTPUT_VERIFIED:          ${result.actualOutputVerified}`);
    console.log(`BALANCE_DELTA_VERIFIED:   ${result.balanceDeltaVerified}`);
    console.log(`SETTLEMENT_VERIFIED:      ${result.settlementVerified}`);
    console.log(`FINALITY_VERIFIED:        ${result.finalityVerified}`);
    console.log('================================================================');
    return result;
        }
    });
    }
    finally {
        clearTimeout(processTimer);
    }
}
if (require.main === module) {
    runControlledCanarySwap().catch((err) => {
        console.error('\n[FATAL] Canary Swap Execution Failed:', err);
        process.exit(1);
    });
}
