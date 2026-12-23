import { QuoteResponse, TransactionStatus } from '@elis/types';
import { SignerRequiredError, ConfigurationError, SourceSwapFailedError, SourceSwapUnavailableError, AmountMismatchError, StatusConflictError } from '@elis/contracts';

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOLANA_TX_HASH_REGEX = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const NON_NEGATIVE_INT_REGEX = /^(0|[1-9][0-9]*)$/;

export type SolanaCommitmentLevel = 'confirmed' | 'finalized';

export interface SolanaExecutionParams {
    quote: QuoteResponse;
    userPublicKey: string;
    walletProvider?: any;
    connection?: any;
    instructions?: any[];
    serializedTransaction?: string | Uint8Array;
    expectedOutputMint?: string;
    expectedOutputTokenAccount?: string;
    expectedOutputDecimals?: number;
    minimumAmountOutRaw?: string | bigint;
    commitment?: SolanaCommitmentLevel;
    maxBlockTimeDriftSec?: number;
    minSlot?: number;
    onStatusChange?: (status: TransactionStatus, txSignature?: string) => void;
}
export interface SolanaExecutionResult {
    isSuccess: boolean;
    verified: boolean;
    txSignature: string;
    commitment: SolanaCommitmentLevel;
    slot: number;
    blockTime?: number;
    computeUnitsUsed: number;
    priorityFeeLamports: number;
    actualAmountOutRaw: string;
    actualAmountOutBig: bigint;
    actualDecimals?: number;
    outputMint: string;
    outputTokenAccount?: string;
    revertReason?: string;
}

function parseUiAmountStringToScaledBigInt(uiAmountStr: string, decimals: number): bigint | null {
    const trimmed = uiAmountStr.trim();
    if (!/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(trimmed)) {
        return null;
    }
    const [wholePart, fracPart = ''] = trimmed.split('.');
    if (fracPart.length > decimals) {
        const extra = fracPart.slice(decimals);
        if (!/^0*$/.test(extra)) {
            return null;
        }
    }
    const paddedFrac = fracPart.slice(0, decimals).padEnd(decimals, '0');
    return BigInt(`${wholePart}${paddedFrac}`);
}
export class SolanaExecutionAdapter {
    public async checkAssociatedTokenAccount(params: {
        walletPublicKey: string;
        tokenMintAddress: string;
        connection?: any;
    }): Promise<boolean> {
        if (!SOLANA_ADDRESS_REGEX.test(params.walletPublicKey || '') || !SOLANA_ADDRESS_REGEX.test(params.tokenMintAddress || '')) {
            return false;
        }
        const rpcConnection = params.connection;
        if (!rpcConnection || typeof rpcConnection.getParsedTokenAccountsByOwner !== 'function') {
            throw new ConfigurationError('Solana Associated Token Account verification is not implemented without an active RPC connection.', 'SOLANA_ATA_CHECK_UNSUPPORTED');
        }
        try {
            const resp = await rpcConnection.getParsedTokenAccountsByOwner(params.walletPublicKey, {
                mint: params.tokenMintAddress
            });
            return Array.isArray(resp?.value) && resp.value.length > 0;
        }
        catch {
            return false;
        }
    }

    public async executeSwap(params: SolanaExecutionParams): Promise<SolanaExecutionResult> {
        const { userPublicKey, walletProvider } = params;
        if (!userPublicKey || !SOLANA_ADDRESS_REGEX.test(userPublicKey.trim())) {
            throw new SignerRequiredError('Valid Solana Base58 public key / wallet connection is required.');
        }
        if (!walletProvider || typeof walletProvider.signAndSendTransaction !== 'function') {
            throw new ConfigurationError('Connected Solana wallet does not support automated transaction signing. Please sign through wallet extension.', 'SOLANA_SIGNER_UNAVAILABLE');
        }

        const commitment = params.commitment ?? 'confirmed';
        if (commitment !== 'confirmed' && commitment !== 'finalized') {
            throw new ConfigurationError(`Unsupported Solana confirmation commitment: "${String(commitment)}". Only "confirmed" or "finalized" is permitted.`, 'SOLANA_INVALID_COMMITMENT');
        }

        const hasValidInstructions = Array.isArray(params.instructions) &&
            params.instructions.length > 0 &&
            params.instructions.every((ix) => ix !== null && typeof ix === 'object');
        const hasSerializedTx = (typeof params.serializedTransaction === 'string' && params.serializedTransaction.trim().length > 0) ||
            (params.serializedTransaction instanceof Uint8Array && params.serializedTransaction.length > 0);
        if (!hasValidInstructions && !hasSerializedTx) {
            throw new SourceSwapFailedError('Solana execution rejected: transaction instructions are empty or missing (direct DEX instruction construction not available).');
        }

        const outputMint = params.expectedOutputMint?.trim() || '';
        if (!SOLANA_ADDRESS_REGEX.test(outputMint)) {
            throw new SourceSwapFailedError('Solana execution rejected: missing or invalid expectedOutputMint.');
        }
        if (params.expectedOutputTokenAccount && !SOLANA_ADDRESS_REGEX.test(params.expectedOutputTokenAccount.trim())) {
            throw new SourceSwapFailedError('Solana execution rejected: invalid expectedOutputTokenAccount.');
        }

        if (params.expectedOutputDecimals !== undefined) {
            if (typeof params.expectedOutputDecimals !== 'number' || !Number.isInteger(params.expectedOutputDecimals) || params.expectedOutputDecimals < 0 || params.expectedOutputDecimals > 18) {
                throw new SourceSwapFailedError(`Solana execution rejected: invalid expectedOutputDecimals "${String(params.expectedOutputDecimals)}".`);
            }
        }
        if (params.minSlot !== undefined && (typeof params.minSlot !== 'number' || !Number.isInteger(params.minSlot) || params.minSlot < 0)) {
            throw new ConfigurationError(`Invalid minSlot "${String(params.minSlot)}".`, 'SOLANA_INVALID_MIN_SLOT');
        }
        let effectiveMinSlot: number | undefined = params.minSlot;
        const maxDriftSec = params.maxBlockTimeDriftSec ?? 300;
        if (typeof maxDriftSec !== 'number' || !Number.isInteger(maxDriftSec) || maxDriftSec <= 0) {
            throw new ConfigurationError(`Invalid maxBlockTimeDriftSec "${String(maxDriftSec)}".`, 'SOLANA_INVALID_DRIFT');
        }

        const minOutStr = params.minimumAmountOutRaw === undefined || params.minimumAmountOutRaw === null
            ? '0'
            : params.minimumAmountOutRaw.toString().trim();
        if (!NON_NEGATIVE_INT_REGEX.test(minOutStr)) {
            throw new AmountMismatchError('non-negative integer', String(params.minimumAmountOutRaw), 'Invalid Solana minimumAmountOutRaw.');
        }
        const minOutBig = BigInt(minOutStr);

        const rpcConnection = params.connection || walletProvider.connection;
        if (!rpcConnection || typeof rpcConnection.getTransaction !== 'function') {
            throw new SourceSwapUnavailableError('Solana execution disabled: verified RPC connection with getTransaction confirmation inspection is unavailable.');
        }

        params.onStatusChange?.('SIGNING');
        let txSignature = '';
        const submittedAtSec = Math.floor(Date.now() / 1000);
        try {
            if (effectiveMinSlot === undefined && typeof rpcConnection.getSlot === 'function') {
                const preSignSlot = await rpcConnection.getSlot(commitment);
                if (typeof preSignSlot === 'number' && Number.isInteger(preSignSlot) && preSignSlot >= 0) {
                    effectiveMinSlot = preSignSlot;
                }
            }
            const effectiveMaxDriftSec = params.maxBlockTimeDriftSec !== undefined
                ? maxDriftSec
                : (effectiveMinSlot !== undefined ? 300 : 60);
            const payload = hasSerializedTx
                ? { serializedTransaction: params.serializedTransaction, feePayer: userPublicKey }
                : { instructions: params.instructions, feePayer: userPublicKey };
            const response = await walletProvider.signAndSendTransaction(payload);
            const rawSig = typeof response === 'string' ? response : response?.signature;
            if (typeof rawSig !== 'string' || !SOLANA_TX_HASH_REGEX.test(rawSig.trim())) {
                throw new SourceSwapFailedError(`Solana transaction returned invalid or missing signature: "${String(rawSig)}"`);
            }
            txSignature = rawSig.trim();

            params.onStatusChange?.('SUBMITTING', txSignature);
            params.onStatusChange?.('BROADCASTED', txSignature);
            params.onStatusChange?.('CONFIRMING', txSignature);

            if (typeof rpcConnection.getSignatureStatuses === 'function') {
                const statusResp = await rpcConnection.getSignatureStatuses([txSignature], { searchTransactionHistory: true });
                const sigStatus = statusResp?.value?.[0];
                if (!sigStatus) {
                    throw new SourceSwapFailedError(`Solana transaction signature "${txSignature}" is not yet confirmed on-chain.`, txSignature);
                }
                if (sigStatus.err !== null && sigStatus.err !== undefined) {
                    throw new SourceSwapFailedError(`Solana transaction failed on-chain: ${JSON.stringify(sigStatus.err)}`, txSignature);
                }
                const conf = sigStatus.confirmationStatus;
                const meetsCommitment = commitment === 'finalized'
                    ? conf === 'finalized'
                    : (conf === 'confirmed' || conf === 'finalized');
                if (!meetsCommitment) {
                    throw new SourceSwapFailedError(`Solana transaction confirmation status "${String(conf)}" does not satisfy required commitment "${commitment}".`, txSignature);
                }
            }

            const txInfo = await rpcConnection.getTransaction(txSignature, {
                commitment,
                maxSupportedTransactionVersion: 0
            });
            if (!txInfo || !txInfo.meta || typeof txInfo.slot !== 'number' || txInfo.slot <= 0) {
                throw new SourceSwapFailedError(`Solana confirmed transaction metadata unavailable for signature "${txSignature}".`, txSignature);
            }
            if (effectiveMinSlot !== undefined && txInfo.slot < effectiveMinSlot) {
                throw new StatusConflictError(
                    `Solana transaction slot (${txInfo.slot}) predates minimum expected slot (${effectiveMinSlot}); rejecting stale replay evidence.`,
                    String(effectiveMinSlot),
                    String(txInfo.slot)
                );
            }
            let verifiedBlockTime: number | undefined = undefined;
            if (txInfo.blockTime !== undefined && txInfo.blockTime !== null) {
                if (typeof txInfo.blockTime !== 'number' || !Number.isInteger(txInfo.blockTime) || txInfo.blockTime <= 0) {
                    throw new SourceSwapFailedError(`Malformed Solana transaction blockTime (${String(txInfo.blockTime)}) for "${txSignature}".`, txSignature);
                }
                if (txInfo.blockTime < submittedAtSec - effectiveMaxDriftSec) {
                    throw new StatusConflictError(
                        `Solana transaction blockTime (${txInfo.blockTime}) is older than allowed replay window relative to submission (${submittedAtSec}).`,
                        String(submittedAtSec),
                        String(txInfo.blockTime)
                    );
                }
                verifiedBlockTime = txInfo.blockTime;
            }
            if (txInfo.meta.err !== null && txInfo.meta.err !== undefined) {
                throw new SourceSwapFailedError(`Solana transaction execution error: ${JSON.stringify(txInfo.meta.err)}`, txSignature);
            }

            if (!txInfo.transaction || typeof txInfo.transaction !== 'object') {
                throw new SourceSwapFailedError(`Solana confirmed transaction envelope metadata unavailable for "${txSignature}".`, txSignature);
            }
            if (!('signatures' in txInfo.transaction)) {
                throw new SourceSwapFailedError(`Solana confirmed transaction is missing signatures metadata for "${txSignature}".`, txSignature);
            }
            const sigs = txInfo.transaction.signatures;
            if (!Array.isArray(sigs) || sigs.length === 0) {
                throw new SourceSwapFailedError(`Solana confirmed transaction has empty signatures metadata for "${txSignature}".`, txSignature);
            }
            if (sigs.some((s: any) => typeof s !== 'string' || s.trim().length === 0)) {
                throw new SourceSwapFailedError(`Solana confirmed transaction contains malformed signature entries for "${txSignature}".`, txSignature);
            }
            const matchesSubmittedSig = sigs.some((s: any) => s.trim() === txSignature);
            if (!matchesSubmittedSig) {
                throw new StatusConflictError(
                    `Solana transaction signature list (${sigs.join(', ')}) does not include submitted signature (${txSignature}).`,
                    txSignature,
                    String(sigs[0] ?? '')
                );
            }

            const preBalances: any[] = Array.isArray(txInfo.meta.preTokenBalances) ? txInfo.meta.preTokenBalances : [];
            const postBalances: any[] = Array.isArray(txInfo.meta.postTokenBalances) ? txInfo.meta.postTokenBalances : [];
            const txMsg: any = (txInfo.transaction as any)?.message;
            if (!txMsg || typeof txMsg !== 'object') {
                throw new SourceSwapFailedError(`Solana confirmed transaction is missing message metadata for "${txSignature}".`, txSignature);
            }
            const rawStaticKeys: any[] | null = Array.isArray(txMsg.accountKeys)
                ? txMsg.accountKeys
                : (Array.isArray(txMsg.staticAccountKeys) ? txMsg.staticAccountKeys : null);
            if (!rawStaticKeys || rawStaticKeys.length === 0) {
                throw new SourceSwapFailedError(`Solana confirmed transaction message has empty accountKeys metadata for "${txSignature}".`, txSignature);
            }
            const extractAccountKeyStr = (k: any): string => {
                if (typeof k === 'string') return k.trim();
                if (k && typeof k === 'object') {
                    if (typeof k.pubkey === 'string') return k.pubkey.trim();
                    if (k.pubkey && typeof k.pubkey.toString === 'function') return String(k.pubkey.toString()).trim();
                    if (typeof k.toBase58 === 'function') return String(k.toBase58()).trim();
                }
                return '';
            };
            const staticKeys: string[] = rawStaticKeys.map(extractAccountKeyStr);
            if (staticKeys.some((k) => !SOLANA_ADDRESS_REGEX.test(k))) {
                throw new SourceSwapFailedError(`Solana transaction contains malformed static accountKey entry for "${txSignature}".`, txSignature);
            }

            const hasAddressLookups = Array.isArray(txMsg.addressTableLookups) && txMsg.addressTableLookups.length > 0;
            const loadedRaw = (txInfo.meta as any).loadedAddresses;
            let loadedWritableKeys: string[] = [];
            let loadedReadonlyKeys: string[] = [];
            if (loadedRaw !== undefined && loadedRaw !== null) {
                if (typeof loadedRaw !== 'object') {
                    throw new SourceSwapFailedError(`Malformed Solana meta.loadedAddresses metadata for "${txSignature}".`, txSignature);
                }
                if (loadedRaw.writable !== undefined) {
                    if (!Array.isArray(loadedRaw.writable)) {
                        throw new SourceSwapFailedError(`Malformed Solana meta.loadedAddresses.writable metadata for "${txSignature}".`, txSignature);
                    }
                    loadedWritableKeys = loadedRaw.writable.map(extractAccountKeyStr);
                    if (loadedWritableKeys.some((k) => !SOLANA_ADDRESS_REGEX.test(k))) {
                        throw new SourceSwapFailedError(`Solana meta.loadedAddresses.writable contains invalid Base58 address for "${txSignature}".`, txSignature);
                    }
                }
                if (loadedRaw.readonly !== undefined) {
                    if (!Array.isArray(loadedRaw.readonly)) {
                        throw new SourceSwapFailedError(`Malformed Solana meta.loadedAddresses.readonly metadata for "${txSignature}".`, txSignature);
                    }
                    loadedReadonlyKeys = loadedRaw.readonly.map(extractAccountKeyStr);
                    if (loadedReadonlyKeys.some((k) => !SOLANA_ADDRESS_REGEX.test(k))) {
                        throw new SourceSwapFailedError(`Solana meta.loadedAddresses.readonly contains invalid Base58 address for "${txSignature}".`, txSignature);
                    }
                }
            }
            if (hasAddressLookups && (!loadedRaw || (loadedRaw.writable === undefined && loadedRaw.readonly === undefined))) {
                throw new SourceSwapFailedError(
                    `Solana versioned transaction declares addressTableLookups without meta.loadedAddresses metadata for "${txSignature}".`,
                    txSignature
                );
            }
            const accountKeys: string[] = [...staticKeys, ...loadedWritableKeys, ...loadedReadonlyKeys];

            const hasExplicitSignerFlags = rawStaticKeys.some((k: any) => k && typeof k === 'object' && typeof k.signer === 'boolean');
            if (hasExplicitSignerFlags) {
                const isExplicitSigner = rawStaticKeys.some((k: any) => extractAccountKeyStr(k) === userPublicKey && k.signer === true);
                if (!isExplicitSigner) {
                    throw new StatusConflictError(
                        `Solana userPublicKey (${userPublicKey}) is not marked as a transaction signer in accountKeys metadata.`,
                        userPublicKey,
                        staticKeys[0] || ''
                    );
                }
            }
            const numRequiredSignatures = txMsg.header?.numRequiredSignatures;
            if (numRequiredSignatures !== undefined && numRequiredSignatures !== null) {
                if (typeof numRequiredSignatures !== 'number' || !Number.isInteger(numRequiredSignatures) || numRequiredSignatures < 1 || numRequiredSignatures > staticKeys.length) {
                    throw new SourceSwapFailedError(`Malformed Solana message header.numRequiredSignatures (${String(numRequiredSignatures)}) for "${txSignature}".`, txSignature);
                }
                if (sigs.length < numRequiredSignatures) {
                    throw new SourceSwapFailedError(`Solana transaction signatures length (${sigs.length}) is below required signer count (${numRequiredSignatures}) for "${txSignature}".`, txSignature);
                }
                const requiredSigners = staticKeys.slice(0, numRequiredSignatures);
                if (!requiredSigners.includes(userPublicKey)) {
                    throw new StatusConflictError(
                        `Solana userPublicKey (${userPublicKey}) is not an authorized transaction signer (required signer slice of length ${numRequiredSignatures}).`,
                        userPublicKey,
                        requiredSigners[0] || ''
                    );
                }
            }
            else if (!hasExplicitSignerFlags) {
                const inferredSigners = staticKeys.slice(0, Math.min(sigs.length, staticKeys.length));
                if (!inferredSigners.includes(userPublicKey)) {
                    throw new StatusConflictError(
                        `Solana transaction signer slice does not include expected signer (${userPublicKey}); rejecting non-signer membership or unrelated transaction.`,
                        userPublicKey,
                        inferredSigners[0] || ''
                    );
                }
            }

            const txInstructions: any[] = Array.isArray(txMsg.instructions)
                ? txMsg.instructions
                : (Array.isArray(txMsg.compiledInstructions) ? txMsg.compiledInstructions : []);
            for (const txIx of txInstructions) {
                if (txIx && typeof txIx.programIdIndex === 'number') {
                    if (!Number.isInteger(txIx.programIdIndex) || txIx.programIdIndex < 0 || txIx.programIdIndex >= accountKeys.length) {
                        throw new SourceSwapFailedError(
                            `Solana instruction programIdIndex (${txIx.programIdIndex}) is out of bounds for resolved accountKeys length (${accountKeys.length}).`,
                            txSignature
                        );
                    }
                }
            }
            if (Array.isArray(params.instructions) && params.instructions.length > 0 && txInstructions.length > 0) {
                const expectedPrograms = params.instructions
                    .map((ix: any) => ix?.programId?.toString?.()?.trim?.())
                    .filter((p: any): p is string => typeof p === 'string' && p.length > 0);
                const invokedPrograms = txInstructions
                    .map((ix: any) => typeof ix?.programIdIndex === 'number' ? accountKeys[ix.programIdIndex] : ix?.programId?.toString?.()?.trim?.())
                    .filter((p: any): p is string => typeof p === 'string' && p.length > 0);
                if (expectedPrograms.length > 0 && invokedPrograms.length > 0) {
                    const hasProgramMatch = expectedPrograms.some((p) => invokedPrograms.includes(p));
                    if (!hasProgramMatch) {
                        throw new StatusConflictError(
                            `Solana transaction invoked programs (${invokedPrograms.join(', ')}) do not match any submitted instruction programId (${expectedPrograms.join(', ')}).`,
                            expectedPrograms[0],
                            invokedPrograms[0]
                        );
                    }
                }
            }

            let observedDecimals: number | undefined = params.expectedOutputDecimals;
            const validateSplTokenAmount = (uiAmount: any, contextLabel: string): bigint => {
                const amtStr = uiAmount?.amount?.toString?.().trim();
                if (!amtStr || !NON_NEGATIVE_INT_REGEX.test(amtStr)) {
                    throw new SourceSwapFailedError(`Malformed Solana ${contextLabel} amount metadata.`, txSignature);
                }
                const rawAmountBig = BigInt(amtStr);
                const rawDecimals = uiAmount?.decimals;
                if (rawDecimals !== undefined && rawDecimals !== null) {
                    if (typeof rawDecimals !== 'number' || !Number.isInteger(rawDecimals) || rawDecimals < 0 || rawDecimals > 18) {
                        throw new SourceSwapFailedError(`Invalid Solana SPL token decimals (${String(rawDecimals)}) in ${contextLabel}.`, txSignature);
                    }
                    if (observedDecimals !== undefined && rawDecimals !== observedDecimals) {
                        throw new StatusConflictError(
                            `Inconsistent Solana SPL token decimals (${rawDecimals} vs expected ${observedDecimals}) for mint ${outputMint}.`,
                            String(observedDecimals),
                            String(rawDecimals)
                        );
                    }
                    observedDecimals = rawDecimals;
                    if (typeof uiAmount.uiAmountString === 'string' && uiAmount.uiAmountString.trim().length > 0) {
                        const scaled = parseUiAmountStringToScaledBigInt(uiAmount.uiAmountString, rawDecimals);
                        if (scaled === null || scaled !== rawAmountBig) {
                            throw new StatusConflictError(
                                `Solana ${contextLabel} uiAmountString (${uiAmount.uiAmountString}) contradicts raw amount (${amtStr}) at ${rawDecimals} decimals.`,
                                amtStr,
                                uiAmount.uiAmountString
                            );
                        }
                    }
                }
                else if (params.expectedOutputDecimals !== undefined) {
                    throw new SourceSwapFailedError(`Missing Solana SPL decimals in ${contextLabel} when expectedOutputDecimals (${params.expectedOutputDecimals}) is required.`, txSignature);
                }
                return rawAmountBig;
            };

            const preByIndex = new Map<number, bigint>();
            const preMatchedUserAccounts: Array<{ accountIndex: number; preBal: bigint; accountKey: string }> = [];
            for (const entry of preBalances) {
                if (!entry || entry.mint !== outputMint || typeof entry.accountIndex !== 'number') {
                    continue;
                }
                if (preByIndex.has(entry.accountIndex)) {
                    throw new SourceSwapFailedError(
                        `Duplicate Solana preTokenBalances entry for accountIndex ${entry.accountIndex} and mint ${outputMint}.`,
                        txSignature
                    );
                }
                const preBal = validateSplTokenAmount(entry.uiTokenAmount, 'preTokenBalances');
                preByIndex.set(entry.accountIndex, preBal);
                if ((params.expectedOutputTokenAccount || hasAddressLookups) && entry.owner === userPublicKey && (entry.accountIndex < 0 || entry.accountIndex >= accountKeys.length)) {
                    throw new SourceSwapFailedError(
                        `Solana preTokenBalances accountIndex (${entry.accountIndex}) is out of bounds for resolved accountKeys length (${accountKeys.length}).`,
                        txSignature
                    );
                }
                const entryAccountKey = accountKeys[entry.accountIndex] || '';
                const ownerMatches = entry.owner === userPublicKey;
                const explicitAccountMatches = params.expectedOutputTokenAccount
                    ? entryAccountKey === params.expectedOutputTokenAccount
                    : false;
                if (params.expectedOutputTokenAccount && explicitAccountMatches && entry.owner && entry.owner !== userPublicKey) {
                    throw new StatusConflictError(
                        `Solana pre-balance output token account owner (${entry.owner}) does not match userPublicKey (${userPublicKey}).`,
                        userPublicKey,
                        entry.owner
                    );
                }
                if (params.expectedOutputTokenAccount ? explicitAccountMatches : ownerMatches) {
                    preMatchedUserAccounts.push({
                        accountIndex: entry.accountIndex,
                        preBal,
                        accountKey: entryAccountKey
                    });
                }
            }

            let netOutputDelta = 0n;
            let matchedOutputAccountCount = 0;
            let resolvedOutputAccount: string | undefined = params.expectedOutputTokenAccount;
            const seenPostMintIndices = new Set<number>();
            for (const entry of postBalances) {
                if (!entry || entry.mint !== outputMint || typeof entry.accountIndex !== 'number') {
                    continue;
                }
                if (seenPostMintIndices.has(entry.accountIndex)) {
                    throw new SourceSwapFailedError(
                        `Duplicate Solana postTokenBalances entry for accountIndex ${entry.accountIndex} and mint ${outputMint}.`,
                        txSignature
                    );
                }
                seenPostMintIndices.add(entry.accountIndex);
                if ((params.expectedOutputTokenAccount || hasAddressLookups) && entry.owner === userPublicKey && (entry.accountIndex < 0 || entry.accountIndex >= accountKeys.length)) {
                    throw new SourceSwapFailedError(
                        `Solana postTokenBalances accountIndex (${entry.accountIndex}) is out of bounds for resolved accountKeys length (${accountKeys.length}).`,
                        txSignature
                    );
                }
                const entryAccountKey = accountKeys[entry.accountIndex] || '';
                const ownerMatches = entry.owner === userPublicKey;
                const explicitAccountMatches = params.expectedOutputTokenAccount
                    ? entryAccountKey === params.expectedOutputTokenAccount
                    : false;
                if (params.expectedOutputTokenAccount ? !explicitAccountMatches : !ownerMatches) {
                    continue;
                }
                if (params.expectedOutputTokenAccount && entry.owner && entry.owner !== userPublicKey) {
                    throw new StatusConflictError(
                        `Solana output token account owner (${entry.owner}) does not match userPublicKey (${userPublicKey}).`,
                        userPublicKey,
                        entry.owner
                    );
                }
                const postBal = validateSplTokenAmount(entry.uiTokenAmount, 'postTokenBalances');
                const preBal = preByIndex.get(entry.accountIndex) ?? 0n;
                if (postBal < preBal) {
                    throw new StatusConflictError(
                        `Solana output mint balance decreased (${preBal.toString()} -> ${postBal.toString()}).`,
                        preBal.toString(),
                        postBal.toString()
                    );
                }
                netOutputDelta += postBal - preBal;
                matchedOutputAccountCount++;
                if (!resolvedOutputAccount && entryAccountKey) {
                    resolvedOutputAccount = entryAccountKey;
                }
            }
            for (const preEntry of preMatchedUserAccounts) {
                if (seenPostMintIndices.has(preEntry.accountIndex)) {
                    continue;
                }
                const lamportPre = Array.isArray((txInfo.meta as any).preBalances) ? (txInfo.meta as any).preBalances[preEntry.accountIndex] : undefined;
                const lamportPost = Array.isArray((txInfo.meta as any).postBalances) ? (txInfo.meta as any).postBalances[preEntry.accountIndex] : undefined;
                const closedList: any[] = Array.isArray((txInfo.meta as any).closedTokenAccounts) ? (txInfo.meta as any).closedTokenAccounts : [];
                const hasClosureProof = (typeof lamportPre === 'number' && lamportPre > 0 && lamportPost === 0)
                    || closedList.includes(preEntry.accountIndex)
                    || (preEntry.accountKey.length > 0 && closedList.includes(preEntry.accountKey));
                if (!hasClosureProof) {
                    throw new SourceSwapFailedError(
                        `Solana postTokenBalances omitted pre-existing output token account (index ${preEntry.accountIndex}) without authoritative account closure proof.`,
                        txSignature
                    );
                }
                if (preEntry.preBal > 0n) {
                    netOutputDelta -= preEntry.preBal;
                }
            }
            if (netOutputDelta < 0n) {
                throw new StatusConflictError(
                    `Solana net output mint balance decreased (${netOutputDelta.toString()}) after accounting for closed output token account.`,
                    '0',
                    netOutputDelta.toString()
                );
            }

            if (matchedOutputAccountCount === 0 || netOutputDelta <= 0n) {
                throw new SourceSwapFailedError(`Solana transaction "${txSignature}" yielded zero or unverified output for mint ${outputMint}.`, txSignature);
            }
            if (minOutBig > 0n && netOutputDelta < minOutBig) {
                throw new AmountMismatchError(
                    minOutBig.toString(),
                    netOutputDelta.toString(),
                    `Solana actual swap output (${netOutputDelta.toString()}) is below minimum (${minOutBig.toString()}).`
                );
            }

            params.onStatusChange?.('COMPLETED', txSignature);
            return {
                isSuccess: true,
                verified: true,
                txSignature,
                commitment,
                slot: txInfo.slot,
                blockTime: verifiedBlockTime,
                computeUnitsUsed: typeof txInfo.meta.computeUnitsConsumed === 'number' ? txInfo.meta.computeUnitsConsumed : 0,
                priorityFeeLamports: typeof txInfo.meta.fee === 'number' ? txInfo.meta.fee : 0,
                actualAmountOutRaw: netOutputDelta.toString(),
                actualAmountOutBig: netOutputDelta,
                actualDecimals: observedDecimals,
                outputMint,
                outputTokenAccount: resolvedOutputAccount
            };
        }
        catch (err: any) {
            params.onStatusChange?.('FAILED', txSignature || undefined);
            throw err;
        }
    }
}
export const defaultSolanaAdapter = new SolanaExecutionAdapter();
