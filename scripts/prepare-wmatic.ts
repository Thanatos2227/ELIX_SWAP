import { JsonRpcProvider, FetchRequest, Contract, formatUnits, formatEther, Wallet, getAddress, parseEther } from 'ethers';
import { defaultDexCanaryExecutionEngine, validateAndNormalizeScopedPrivateKey } from '../packages/execution/src';
import type { CanaryExecutionConfig } from '../packages/execution/src/canary';
import { EXPECTED_OPERATOR_ADDRESS, validateIsolatedPolygonBroadcastUrl, assertIsolatedBroadcastWalletBinding, selectHealthyPolygonReadProvider } from './execute-controlled-polygon-crosschain';
const HARD_PROCESS_TIMEOUT_MS = 300000;
const PROVIDER_OPERATION_TIMEOUT_MS = 60000;
const processTimer = setTimeout(() => {
    console.error('\n[FATAL] Task 43B Process Timeout Exceeded. Fail-closed invoked.');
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
const WMATIC_ABI = [
    'function deposit() payable',
    'function withdraw(uint256 wad)',
    'function approve(address spender, uint256 amount) returns (bool)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function balanceOf(address owner) view returns (uint256)',
    'function decimals() view returns (uint8)',
    'function symbol() view returns (string)'
];
const ERC20_ABI = [
    'function balanceOf(address owner) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function decimals() view returns (uint8)',
    'function symbol() view returns (string)'
];
export interface Task43BExecutionReport {
    polBalanceBefore: bigint;
    wmaticBalanceBefore: bigint;
    usdcBalanceBefore: bigint;
    allowanceBefore: bigint;
    wrapPreflightPassed: boolean;
    wrapTxHash: string | null;
    wrapGasUsed: bigint | null;
    wmaticBalanceAfter: bigint;
    approvalPreflightPassed: boolean;
    approvalTxHash: string | null;
    approvalGasUsed: bigint | null;
    allowanceAfter: bigint;
    preflightGateChecklist: Record<string, boolean>;
    allGatesPassed: boolean;
    status: 'SUCCESS_READINESS_CONFIRMED' | 'BLOCKED_NO_LOCAL_SIGNER' | 'FAILED_PREFLIGHT';
}
export type OwnedOrRawWmaticProvider =
    | PrepareWmaticProvider
    | { provider: PrepareWmaticProvider; owned: boolean };
export async function getQuorumProviderWithOwnership(probeOptions?: {
    rpcUrls?: readonly string[];
    sharedProvider?: PrepareWmaticProvider;
    probeFactory?: (rpcUrl: string, timeoutMs: number) => PrepareWmaticProvider;
}): Promise<{ provider: PrepareWmaticProvider; owned: boolean }> {
    return selectHealthyPolygonReadProvider<PrepareWmaticProvider>({
        rpcUrls: probeOptions?.rpcUrls ?? POLYGON_HEALTHY_RPCS,
        timeoutMs: PROVIDER_OPERATION_TIMEOUT_MS,
        sharedProvider: probeOptions?.sharedProvider,
        probeFactory: probeOptions?.probeFactory
    });
}
export async function getQuorumProvider(probeOptions?: {
    rpcUrls?: readonly string[];
    sharedProvider?: PrepareWmaticProvider;
    probeFactory?: (rpcUrl: string, timeoutMs: number) => PrepareWmaticProvider;
}): Promise<PrepareWmaticProvider> {
    const res = await getQuorumProviderWithOwnership(probeOptions);
    return res.provider;
}
export interface PrepareWmaticProvider {
    getBalance(address: string): Promise<bigint>;
    getTransactionCount(address: string): Promise<number>;
    getBlockNumber(): Promise<number>;
    getFeeData(): Promise<any>;
    call(tx: any): Promise<string>;
    estimateGas(tx: any): Promise<bigint>;
    getNetwork(): Promise<{ chainId: bigint | number }>;
    destroy?: () => void | Promise<void>;
}
export interface PrepareWmaticOptions {
    env?: Record<string, string | undefined>;
    readProvider?: PrepareWmaticProvider;
    readProviderFactory?: () => Promise<OwnedOrRawWmaticProvider>;
    broadcastProviderFactory?: (rpcUrl: string) => PrepareWmaticProvider;
    canaryEngine?: Pick<typeof defaultDexCanaryExecutionEngine, 'executeCanary'>;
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
export async function createVerifiedIsolatedPolygonBroadcastProvider(params: {
    rpcUrl: string;
    readProvider: PrepareWmaticProvider;
    broadcastProviderFactory?: (rpcUrl: string) => PrepareWmaticProvider;
}): Promise<PrepareWmaticProvider> {
    const candidateBroadcastProvider = params.broadcastProviderFactory
        ? params.broadcastProviderFactory(params.rpcUrl)
        : (() => {
            const bReq = new FetchRequest(params.rpcUrl);
            bReq.timeout = PROVIDER_OPERATION_TIMEOUT_MS;
            return new JsonRpcProvider(bReq, 137, { staticNetwork: true });
        })();
    if (candidateBroadcastProvider === params.readProvider) {
        throw new Error('SHARED_READ_PROVIDER_FORBIDDEN_FOR_BROADCAST: Broadcast provider cannot reuse shared read provider');
    }
    try {
        const bNet = await candidateBroadcastProvider.getNetwork();
        if (BigInt(bNet.chainId) !== 137n) {
            throw new Error(`CHAIN_ID_MISMATCH: Isolated broadcast provider reported chainId ${bNet.chainId.toString()}, expected 137`);
        }
        return candidateBroadcastProvider;
    }
    catch (err) {
        await safeDestroyProvider(candidateBroadcastProvider);
        throw err;
    }
}
export async function runTask43BPreparation(options?: PrepareWmaticOptions): Promise<Task43BExecutionReport> {
    console.log('================================================================');
    console.log('ELIS — TASK 43B: PREPARATORY WMATIC FUNDING & APPROVAL RUNNER');
    console.log('================================================================');
    console.log('TARGET_CHAIN:         Polygon Mainnet (137)');
    console.log('TARGET_ROUTER:        ', QUICKSWAP_ROUTER);
    console.log('WMATIC_CONTRACT:      ', WMATIC_ADDR);
    console.log('USDC_CONTRACT:        ', USDC_ADDR);
    console.log('AUTHORIZED_WALLET:    ', EXPECTED_OPERATOR_ADDRESS);
    console.log('================================================================\n');
    const envObj = options?.env ?? process.env;
    let ownedReadProvider: PrepareWmaticProvider | null = null;
    let ownedBroadcastProvider: PrepareWmaticProvider | null = null;
    try {
    let provider: PrepareWmaticProvider;
    if (options?.readProvider) {
        provider = options.readProvider;
    }
    else {
        const selectedRead = options?.readProviderFactory
            ? await options.readProviderFactory()
            : await getQuorumProviderWithOwnership();
        if (selectedRead && typeof selectedRead === 'object' && 'provider' in selectedRead && 'owned' in selectedRead) {
            provider = selectedRead.provider;
            ownedReadProvider = selectedRead.owned ? selectedRead.provider : null;
        }
        else {
            provider = selectedRead;
            ownedReadProvider = selectedRead;
        }
    }
    const wmaticContract = new Contract(WMATIC_ADDR, WMATIC_ABI, provider as any);
    const usdcContract = new Contract(USDC_ADDR, ERC20_ABI, provider as any);
    console.log('[STAGE 1] Querying Live Baseline Polygon State...');
    const [polBalBefore, wmaticBalBefore, usdcBalBefore, allowanceBefore, currentNonce, blockNum] = await Promise.all([
        provider.getBalance(EXPECTED_OPERATOR_ADDRESS),
        wmaticContract.balanceOf(EXPECTED_OPERATOR_ADDRESS),
        usdcContract.balanceOf(EXPECTED_OPERATOR_ADDRESS),
        wmaticContract.allowance(EXPECTED_OPERATOR_ADDRESS, QUICKSWAP_ROUTER),
        provider.getTransactionCount(EXPECTED_OPERATOR_ADDRESS),
        provider.getBlockNumber()
    ]);
    console.log(`  - Block Height:               ${blockNum}`);
    console.log(`  - Operator Nonce:             ${currentNonce}`);
    console.log(`  - Native POL Balance:         ${polBalBefore.toString()} wei (${formatEther(polBalBefore)} POL)`);
    console.log(`  - WMATIC Balance:             ${wmaticBalBefore.toString()} wei (${formatUnits(wmaticBalBefore, 18)} WMATIC)`);
    console.log(`  - USDC Balance:               ${usdcBalBefore.toString()} raw (${formatUnits(usdcBalBefore, 6)} USDC)`);
    console.log(`  - Router Allowance:           ${allowanceBefore.toString()} wei (${formatUnits(allowanceBefore, 18)} WMATIC)\n`);
    const rawKey = envObj.ELIS_MAINNET_PRIVATE_KEY;
    let broadcastProvider: PrepareWmaticProvider | null = null;
    let isolatedSignerWallet: Wallet | null = null;
    let signerAuthorized = false;
    if (rawKey !== undefined && rawKey !== '') {
        const { normalizedKey, derivedAddress } = validateAndNormalizeScopedPrivateKey(rawKey, {
            scope: 'MAINNET',
            context: 'prepare-wmatic'
        });
        let derivedWallet: Wallet;
        try {
            derivedWallet = new Wallet(normalizedKey);
        }
        catch {
            throw new Error('SIGNER_INIT_FAILED: Signer wallet failed initialization');
        }
        if (derivedAddress.toLowerCase() !== EXPECTED_OPERATOR_ADDRESS.toLowerCase()) {
            throw new Error(`SIGNER_ADDRESS_MISMATCH: Configured signer address does not match ${EXPECTED_OPERATOR_ADDRESS}`);
        }
        signerAuthorized = true;
        console.log(`[STAGE 2] Signer Verification: Authorized wallet match confirmed (detached until broadcast isolation passes).`);
        const bCheck = validateIsolatedPolygonBroadcastUrl({ env: envObj, sharedReadUrls: POLYGON_HEALTHY_RPCS });
        if (bCheck.valid && bCheck.url) {
            const verifiedBroadcastProvider = await createVerifiedIsolatedPolygonBroadcastProvider({
                rpcUrl: bCheck.url,
                readProvider: provider,
                broadcastProviderFactory: options?.broadcastProviderFactory
            });
            ownedBroadcastProvider = verifiedBroadcastProvider;
            broadcastProvider = verifiedBroadcastProvider;
            isolatedSignerWallet = derivedWallet.connect(broadcastProvider as any);
            assertIsolatedBroadcastWalletBinding({
                wallet: isolatedSignerWallet,
                readProvider: provider,
                broadcastProvider
            });
        }
        else {
            console.log(`[STAGE 2] BROADCAST DISABLED (READ-ONLY PREFLIGHT ONLY): ${bCheck.reason}`);
        }
    }
    else {
        console.log(`[STAGE 2] Signer Resolution: NO_LOCAL_SIGNER (Environment key unset).`);
        console.log(`          Simulation & dry-run validation will proceed without on-chain broadcast.`);
    }
    console.log('');
    console.log('[STAGE 3] Evaluating POL -> WMATIC Wrap Preflight Gates...');
    const CANARY_AMOUNT = 1000000000000000000n;
    const WRAP_AMOUNT = 1050000000000000000n;
    const MIN_GAS_RESERVE = 10000000000000000n;
    const hasWrapBalance = polBalBefore >= WRAP_AMOUNT + MIN_GAS_RESERVE;
    let wrapEthCallPassed = false;
    let wrapEthEstimateGasPassed = false;
    let wrapEstimatedGas: bigint | null = null;
    try {
        const depositData = wmaticContract.interface.encodeFunctionData('deposit');
        await provider.call({
            to: WMATIC_ADDR,
            data: depositData,
            value: WRAP_AMOUNT,
            from: EXPECTED_OPERATOR_ADDRESS
        });
        wrapEthCallPassed = true;
        wrapEstimatedGas = await provider.estimateGas({
            to: WMATIC_ADDR,
            data: depositData,
            value: WRAP_AMOUNT,
            from: EXPECTED_OPERATOR_ADDRESS
        });
        wrapEthEstimateGasPassed = true;
    }
    catch (err: any) {
        console.error(`  - Wrap Simulation Error: ${err.message}`);
    }
    console.log(`  - POL Balance Sufficient:     ${hasWrapBalance}`);
    console.log(`  - Wrap eth_call:              ${wrapEthCallPassed ? 'PASSED' : 'FAILED'}`);
    console.log(`  - Wrap eth_estimateGas:       ${wrapEthEstimateGasPassed ? `PASSED (${wrapEstimatedGas} gas)` : 'FAILED'}`);
    let wrapTxHash: string | null = null;
    let wrapGasUsed: bigint | null = null;
    let wmaticBalAfter = wmaticBalBefore;
    if (isolatedSignerWallet && broadcastProvider && wrapEthCallPassed && wrapEthEstimateGasPassed && hasWrapBalance) {
        console.log('\n[STAGE 3.1] Broadcasting Authorized POL -> WMATIC Wrap Transaction via Isolated Broadcast Provider...');
        const feeData = await provider.getFeeData();
        const maxFeePerGas = (feeData.maxFeePerGas || parseEther('0.0000003')) * 12n / 10n;
        const maxPriorityFeePerGas = feeData.maxPriorityFeePerGas || parseEther('0.00000003');
        try {
            const wrapTx = await isolatedSignerWallet.sendTransaction({
                to: WMATIC_ADDR,
                data: wmaticContract.interface.encodeFunctionData('deposit'),
                value: WRAP_AMOUNT,
                gasLimit: (wrapEstimatedGas! * 12n) / 10n,
                maxFeePerGas,
                maxPriorityFeePerGas
            });
            wrapTxHash = wrapTx.hash;
            console.log(`  -> Wrap Dispatched. Hash: ${wrapTxHash}`);
            const receipt = await wrapTx.wait(1);
            if (receipt && receipt.status === 1) {
                wrapGasUsed = receipt.gasUsed;
                console.log(`  -> Wrap Confirmed in Block: ${receipt.blockNumber} (Gas Used: ${receipt.gasUsed})`);
                wmaticBalAfter = await wmaticContract.balanceOf(EXPECTED_OPERATOR_ADDRESS);
                console.log(`  -> WMATIC Balance Delta: +${formatUnits(wmaticBalAfter - wmaticBalBefore, 18)} WMATIC`);
            }
            else {
                throw new Error('Wrap transaction reverted on-chain');
            }
        }
        catch (err: any) {
            throw new Error(`WRAP_BROADCAST_FAILED: Wrap broadcast or confirmation failed: ${err.message}`);
        }
    }
    else {
        console.log(`  -> Live Wrap Broadcast Skipped (Signer Unset: fail-closed safety preserved)\n`);
    }
    console.log('[STAGE 4] Evaluating WMATIC Approval Preflight Gates...');
    const APPROVAL_AMOUNT = CANARY_AMOUNT;
    let approveEthCallPassed = false;
    let approveEthEstimateGasPassed = false;
    let approveEstimatedGas: bigint | null = null;
    try {
        const approveData = wmaticContract.interface.encodeFunctionData('approve', [QUICKSWAP_ROUTER, APPROVAL_AMOUNT]);
        await provider.call({
            to: WMATIC_ADDR,
            data: approveData,
            value: 0n,
            from: EXPECTED_OPERATOR_ADDRESS
        });
        approveEthCallPassed = true;
        approveEstimatedGas = await provider.estimateGas({
            to: WMATIC_ADDR,
            data: approveData,
            value: 0n,
            from: EXPECTED_OPERATOR_ADDRESS
        });
        approveEthEstimateGasPassed = true;
    }
    catch (err: any) {
        console.error(`  - Approval Simulation Error: ${err.message}`);
    }
    console.log(`  - Approval eth_call:          ${approveEthCallPassed ? 'PASSED' : 'FAILED'}`);
    console.log(`  - Approval eth_estimateGas:   ${approveEthEstimateGasPassed ? `PASSED (${approveEstimatedGas} gas)` : 'FAILED'}`);
    let approvalTxHash: string | null = null;
    let approvalGasUsed: bigint | null = null;
    let allowanceAfter = allowanceBefore;
    if (isolatedSignerWallet && broadcastProvider && approveEthCallPassed && approveEthEstimateGasPassed) {
        console.log('\n[STAGE 4.1] Broadcasting Authorized WMATIC Approval Transaction via Isolated Broadcast Provider...');
        const feeData = await provider.getFeeData();
        const maxFeePerGas = (feeData.maxFeePerGas || parseEther('0.0000003')) * 12n / 10n;
        const maxPriorityFeePerGas = feeData.maxPriorityFeePerGas || parseEther('0.00000003');
        try {
            const approveTx = await isolatedSignerWallet.sendTransaction({
                to: WMATIC_ADDR,
                data: wmaticContract.interface.encodeFunctionData('approve', [QUICKSWAP_ROUTER, APPROVAL_AMOUNT]),
                value: 0n,
                gasLimit: (approveEstimatedGas! * 12n) / 10n,
                maxFeePerGas,
                maxPriorityFeePerGas
            });
            approvalTxHash = approveTx.hash;
            console.log(`  -> Approval Dispatched. Hash: ${approvalTxHash}`);
            const receipt = await approveTx.wait(1);
            if (receipt && receipt.status === 1) {
                approvalGasUsed = receipt.gasUsed;
                console.log(`  -> Approval Confirmed in Block: ${receipt.blockNumber} (Gas Used: ${receipt.gasUsed})`);
                allowanceAfter = await wmaticContract.allowance(EXPECTED_OPERATOR_ADDRESS, QUICKSWAP_ROUTER);
                console.log(`  -> Allowance Delta: +${formatUnits(allowanceAfter - allowanceBefore, 18)} WMATIC`);
            }
            else {
                throw new Error('Approval transaction reverted on-chain');
            }
        }
        catch (err: any) {
            throw new Error(`APPROVAL_BROADCAST_FAILED: Approval broadcast or confirmation failed: ${err.message}`);
        }
    }
    else {
        console.log(`  -> Live Approval Broadcast Skipped (Signer Unset: fail-closed safety preserved)\n`);
    }
    console.log('[STAGE 5] Re-running Task 43 PREFLIGHT_ONLY (with fresh quote and fresh deadline)...');
    const canaryConfig: CanaryExecutionConfig = {
        networkId: 'polygon',
        dexId: 'polygon:quickswap-v3',
        tokenInSymbol: 'WMATIC',
        tokenOutSymbol: 'USDC',
        amountInRaw: CANARY_AMOUNT,
        slippageBps: 50,
        feeTierBps: 30,
        userAddress: EXPECTED_OPERATOR_ADDRESS,
        recipientAddress: EXPECTED_OPERATOR_ADDRESS,
        signer: null,
        provider: provider as any,
        userTokenBalance: wmaticBalAfter,
        userNativeBalance: polBalBefore,
        currentAllowance: allowanceAfter,
        gasReserveMin: MIN_GAS_RESERVE,
        liveOnchainAuthorized: false
    };
    const canaryEngine = options?.canaryEngine ?? defaultDexCanaryExecutionEngine;
    const preflightRes = await canaryEngine.executeCanary(canaryConfig, 'PREFLIGHT_ONLY');
    console.log('\n================================================================');
    console.log('TASK 43B PREPARATORY READINESS GATE REPORT');
    console.log('================================================================');
    console.log('MODE:                      PREFLIGHT_ONLY');
    console.log('LIVE_ONCHAIN:              FALSE');
    console.log('SIGNING_OPERATIONS (SWAP): 0');
    console.log('MAINNET_BROADCASTS (SWAP): 0');
    console.log('MAINNET_SPENDING (SWAP):   $0.00');
    console.log('PLAN_HASH:                ', preflightRes.planHash);
    console.log('SEMANTIC_HASH:            ', preflightRes.semanticHash);
    console.log('ALL_25_GATES_PASSED:      ', preflightRes.preBroadcastGateReport.allGatesPassed);
    console.log('\n25-POINT GATE CHECKLIST:');
    console.log(JSON.stringify(preflightRes.preBroadcastGateReport.checklist, null, 2));
    const status = signerAuthorized && preflightRes.preBroadcastGateReport.allGatesPassed
        ? 'SUCCESS_READINESS_CONFIRMED'
        : !signerAuthorized
            ? 'BLOCKED_NO_LOCAL_SIGNER'
            : 'FAILED_PREFLIGHT';
    return {
        polBalanceBefore: polBalBefore,
        wmaticBalanceBefore: wmaticBalBefore,
        usdcBalanceBefore: usdcBalBefore,
        allowanceBefore,
        wrapPreflightPassed: wrapEthCallPassed && wrapEthEstimateGasPassed,
        wrapTxHash,
        wrapGasUsed,
        wmaticBalanceAfter: wmaticBalAfter,
        approvalPreflightPassed: approveEthCallPassed && approveEthEstimateGasPassed,
        approvalTxHash,
        approvalGasUsed,
        allowanceAfter,
        preflightGateChecklist: preflightRes.preBroadcastGateReport.checklist,
        allGatesPassed: preflightRes.preBroadcastGateReport.allGatesPassed,
        status
    };
    }
    finally {
        clearTimeout(processTimer);
        const destroyedHandles = new Set<object>();
        const destroyOwnedOnce = async (p: PrepareWmaticProvider | null | undefined) => {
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
if ((typeof require !== 'undefined' && require.main === module) ||
    process.argv[1]?.includes('prepare-wmatic') ||
    process.argv[1]?.includes('task43b-prepare-wmatic')) {
    runTask43BPreparation()
        .then((r) => {
        console.log('\nTASK 43B RESULT STATUS:', r.status);
        process.exit(0);
    })
        .catch((err) => {
        console.error('\n[FATAL] Task 43B Failed:', err);
        process.exit(1);
    });
}
