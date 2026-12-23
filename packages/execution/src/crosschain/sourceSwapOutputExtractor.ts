import { Contract, Interface } from 'ethers';
import { CANONICAL_NATIVE_ADDRESS, validateEvmAddress, validateTokenAddress, SourceSwapFailedError, AmountMismatchError, StatusConflictError } from '@elis/contracts';
const ERC20_TRANSFER_EVENT_ABI = [
    'event Transfer(address indexed from, address indexed to, uint256 value)'
];
const ERC20_BALANCE_ABI = [
    'function balanceOf(address account) view returns (uint256)'
];
const erc20Interface = new Interface(ERC20_TRANSFER_EVENT_ABI);
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const EXACT_POSITIVE_INT_REGEX = /^[1-9][0-9]*$/;
const NON_NEGATIVE_INT_REGEX = /^(0|[1-9][0-9]*)$/;
const TX_HASH_64_REGEX = /^0x[0-9a-fA-F]{64}$/;
export interface VerifyAuthoritativeSourceSwapOutputParams {
    receipt: any;
    expectedTxHash?: string | null;
    expectedTokenOutAddress: string;
    recipientAddress: string;
    minimumAmountOutRaw: string | bigint;
    sourceChainId?: string | number;
    balanceBeforeRaw?: string | bigint;
    balanceAfterRaw?: string | bigint;
}
export interface ExtractSourceSwapOutputParams {
    receipt?: any;
    expectedTokenOutAddress: string;
    recipientAddress: string;
    minimumAmountOutRaw: string | bigint;
    sourceChainId?: string | number;
    balanceBeforeRaw?: string | bigint;
    balanceAfterRaw?: string | bigint;
    fallbackAmountRaw?: string | bigint;
}
export interface SourceSwapOutputExtractionResult {
    actualAmountRaw: string;
    actualAmountBig: bigint;
    tokenAddress: string;
    recipient: string;
    verified: boolean;
    extractionMethod: 'RECEIPT_LOGS' | 'BALANCE_DELTA' | 'EXPLICIT_ACTUAL' | 'COMBINED_RECONCILED';
}
export function extractActualSourceSwapOutput(params: ExtractSourceSwapOutputParams): SourceSwapOutputExtractionResult {
    const { receipt, expectedTokenOutAddress, recipientAddress, minimumAmountOutRaw, sourceChainId, balanceBeforeRaw, balanceAfterRaw, fallbackAmountRaw } = params;
    const minOutBig = BigInt(minimumAmountOutRaw.toString());
    const safeRecipient = validateEvmAddress(recipientAddress, 'Recipient Address').toLowerCase();
    const safeTokenOut = validateTokenAddress(expectedTokenOutAddress, sourceChainId || 'ethereum').toLowerCase();
    if (receipt && receipt.status === 0) {
        throw new SourceSwapFailedError('Source swap transaction reverted on-chain (receipt status: 0)', receipt.hash || receipt.transactionHash);
    }
    let eventOutputBig: bigint | undefined = undefined;
    if (receipt && Array.isArray(receipt.logs) && receipt.logs.length > 0) {
        let totalTransferred = 0n;
        let foundMatchingTransfer = false;
        for (const log of receipt.logs) {
            const logAddress = (log.address || '').toLowerCase();
            if (logAddress !== safeTokenOut)
                continue;
            const topics = log.topics || [];
            if (topics[0]?.toLowerCase() === TRANSFER_TOPIC.toLowerCase()) {
                try {
                    const parsed = erc20Interface.parseLog({
                        topics: log.topics,
                        data: log.data
                    });
                    if (parsed && parsed.name === 'Transfer') {
                        const toAddr = (parsed.args[1] || '').toLowerCase();
                        if (toAddr === safeRecipient) {
                            const value = BigInt(parsed.args[2].toString());
                            totalTransferred += value;
                            foundMatchingTransfer = true;
                        }
                    }
                }
                catch {
                }
            }
        }
        if (foundMatchingTransfer && totalTransferred > 0n) {
            eventOutputBig = totalTransferred;
        }
    }
    let balanceDeltaBig: bigint | undefined = undefined;
    if (balanceBeforeRaw !== undefined && balanceAfterRaw !== undefined) {
        const bBefore = BigInt(balanceBeforeRaw.toString());
        const bAfter = BigInt(balanceAfterRaw.toString());
        if (bAfter >= bBefore) {
            balanceDeltaBig = bAfter - bBefore;
        }
    }
    let actualAmountBig: bigint;
    let extractionMethod: SourceSwapOutputExtractionResult['extractionMethod'];
    if (eventOutputBig !== undefined && balanceDeltaBig !== undefined) {
        if (eventOutputBig !== balanceDeltaBig) {
            throw new StatusConflictError(`Source swap output mismatch: decoded Transfer event amount (${eventOutputBig.toString()} raw) conflicts with balance delta (${balanceDeltaBig.toString()} raw).`, eventOutputBig.toString(), balanceDeltaBig.toString());
        }
        actualAmountBig = eventOutputBig;
        extractionMethod = 'COMBINED_RECONCILED';
    }
    else if (eventOutputBig !== undefined) {
        actualAmountBig = eventOutputBig;
        extractionMethod = 'RECEIPT_LOGS';
    }
    else if (balanceDeltaBig !== undefined && balanceDeltaBig > 0n) {
        actualAmountBig = balanceDeltaBig;
        extractionMethod = 'BALANCE_DELTA';
    }
    else if (fallbackAmountRaw !== undefined) {
        actualAmountBig = BigInt(fallbackAmountRaw.toString());
        extractionMethod = 'EXPLICIT_ACTUAL';
    }
    else {
        throw new SourceSwapFailedError('Unable to extract authoritative swap output amount: receipt contains no matching Transfer logs and balance delta is unavailable.', receipt?.hash || receipt?.transactionHash);
    }
    if (minOutBig > 0n && actualAmountBig < minOutBig) {
        throw new AmountMismatchError(minOutBig.toString(), actualAmountBig.toString(), `Actual swap output (${actualAmountBig.toString()} raw) is below minimum acceptable threshold (${minOutBig.toString()} raw)`);
    }
    return {
        actualAmountRaw: actualAmountBig.toString(),
        actualAmountBig,
        tokenAddress: safeTokenOut,
        recipient: safeRecipient,
        verified: true,
        extractionMethod
    };
}

/**
 * Authoritatively verifies an EVM source swap receipt and/or paired output token balances.
 * Never accepts quoted/expected/fallback amounts (`EXPLICIT_ACTUAL` is unconditionally rejected).
 */
export function verifyAuthoritativeSourceSwapOutput(
    params: VerifyAuthoritativeSourceSwapOutputParams
): SourceSwapOutputExtractionResult {
    const {
        receipt,
        expectedTxHash,
        expectedTokenOutAddress,
        recipientAddress,
        minimumAmountOutRaw,
        sourceChainId,
        balanceBeforeRaw,
        balanceAfterRaw
    } = params;

    if (!receipt || typeof receipt !== 'object') {
        throw new SourceSwapFailedError('Source swap verification requires a mined transaction receipt.', expectedTxHash || undefined);
    }
    if (receipt.status !== 1) {
        throw new SourceSwapFailedError(
            `Source swap receipt did not succeed (status: ${String(receipt.status)})`,
            receipt.transactionHash || receipt.hash || expectedTxHash || undefined
        );
    }

    const receiptTxHash = receipt.transactionHash ?? receipt.hash;
    const normalizedExpected = typeof expectedTxHash === 'string' ? expectedTxHash.trim() : '';
    if (normalizedExpected.length > 0) {
        if (typeof receiptTxHash !== 'string' || receiptTxHash.trim().length === 0) {
            throw new SourceSwapFailedError(
                'Source swap receipt is missing a valid transactionHash matching the broadcast transaction.',
                normalizedExpected
            );
        }
        if (TX_HASH_64_REGEX.test(normalizedExpected) && !TX_HASH_64_REGEX.test(receiptTxHash.trim())) {
            throw new SourceSwapFailedError(
                'Source swap receipt transactionHash is not a valid 64-byte hex hash.',
                normalizedExpected
            );
        }
        if (receiptTxHash.trim().toLowerCase() !== normalizedExpected.toLowerCase()) {
            throw new StatusConflictError(
                `Source swap receipt transaction hash (${receiptTxHash}) does not match executed txHash (${normalizedExpected}).`,
                normalizedExpected,
                receiptTxHash
            );
        }
    }
    else if (receiptTxHash !== undefined && receiptTxHash !== null) {
        if (typeof receiptTxHash !== 'string' || (receiptTxHash.trim().length > 0 && !TX_HASH_64_REGEX.test(receiptTxHash.trim()))) {
            throw new SourceSwapFailedError(`Malformed receipt transaction hash: ${String(receiptTxHash)}`);
        }
    }

    const minOutStr = minimumAmountOutRaw === undefined || minimumAmountOutRaw === null ? '' : minimumAmountOutRaw.toString().trim();
    if (!NON_NEGATIVE_INT_REGEX.test(minOutStr)) {
        throw new AmountMismatchError('valid non-negative integer minimumAmountOutRaw', String(minimumAmountOutRaw), 'Invalid minimumAmountOutRaw format');
    }

    let verifiedBalanceBefore: bigint | undefined = undefined;
    let verifiedBalanceAfter: bigint | undefined = undefined;
    if (balanceBeforeRaw !== undefined && balanceAfterRaw !== undefined) {
        const beforeStr = balanceBeforeRaw.toString().trim();
        const afterStr = balanceAfterRaw.toString().trim();
        if (!NON_NEGATIVE_INT_REGEX.test(beforeStr) || !NON_NEGATIVE_INT_REGEX.test(afterStr)) {
            throw new SourceSwapFailedError('Invalid pre/post token balance format during source swap verification.', typeof receiptTxHash === 'string' ? receiptTxHash : undefined);
        }
        verifiedBalanceBefore = BigInt(beforeStr);
        verifiedBalanceAfter = BigInt(afterStr);
        if (verifiedBalanceAfter < verifiedBalanceBefore) {
            throw new StatusConflictError(
                `Source swap output token balance decreased (${verifiedBalanceBefore.toString()} -> ${verifiedBalanceAfter.toString()}); refusing unverified balance delta.`,
                verifiedBalanceBefore.toString(),
                verifiedBalanceAfter.toString()
            );
        }
    }

    const extracted = extractActualSourceSwapOutput({
        receipt,
        expectedTokenOutAddress,
        recipientAddress,
        minimumAmountOutRaw: minOutStr,
        sourceChainId,
        balanceBeforeRaw: verifiedBalanceBefore,
        balanceAfterRaw: verifiedBalanceAfter
    });

    if (!extracted.verified || extracted.extractionMethod === 'EXPLICIT_ACTUAL') {
        throw new SourceSwapFailedError('Source swap output extraction refused non-authoritative fallback amount.', typeof receiptTxHash === 'string' ? receiptTxHash : undefined);
    }
    if (!EXACT_POSITIVE_INT_REGEX.test(extracted.actualAmountRaw) || extracted.actualAmountBig <= 0n || BigInt(extracted.actualAmountRaw) !== extracted.actualAmountBig) {
        throw new SourceSwapFailedError(`Source swap extracted invalid or non-positive actual output: ${extracted.actualAmountRaw}`, typeof receiptTxHash === 'string' ? receiptTxHash : undefined);
    }
    return extracted;
}

/**
 * Safely reads an ERC-20 token balance for an account without masking errors as 0n.
 * Returns undefined on native tokens, invalid inputs, missing runner, or RPC errors.
 */
export async function readVerifiedErc20Balance(
    tokenAddress: string,
    accountAddress: string,
    runner: any,
    chainId: string | number = 'ethereum'
): Promise<bigint | undefined> {
    if (!runner || !tokenAddress || !accountAddress) {
        return undefined;
    }
    try {
        const safeToken = validateTokenAddress(tokenAddress, chainId);
        if (safeToken.toLowerCase() === CANONICAL_NATIVE_ADDRESS.toLowerCase()) {
            return undefined;
        }
        const safeAccount = validateEvmAddress(accountAddress, 'Balance Account');
        const providerLike = runner.provider || runner;
        if (typeof providerLike?.call !== 'function' && typeof runner?.call !== 'function') {
            return undefined;
        }
        const tokenContract = new Contract(safeToken, ERC20_BALANCE_ABI, providerLike);
        const rawBal = await tokenContract.balanceOf(safeAccount);
        if (rawBal === undefined || rawBal === null) {
            return undefined;
        }
        const balStr = rawBal.toString().trim();
        if (!NON_NEGATIVE_INT_REGEX.test(balStr)) {
            return undefined;
        }
        return BigInt(balStr);
    }
    catch {
        return undefined;
    }
}
