import { QuoteResponse, TransactionStatus } from '@elis/types';
import { SignerRequiredError, ConfigurationError } from '@elis/contracts';

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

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
            throw new ConfigurationError(
                'Solana Associated Token Account verification is not implemented without an active RPC connection.',
                'SOLANA_ATA_CHECK_UNSUPPORTED'
            );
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
            throw new ConfigurationError(
                'Connected Solana wallet does not support automated transaction signing. Please sign through wallet extension.',
                'SOLANA_SIGNER_UNAVAILABLE'
            );
        }
        const commitment = params.commitment ?? 'confirmed';
        if (commitment !== 'confirmed' && commitment !== 'finalized') {
            throw new ConfigurationError(
                `Unsupported Solana confirmation commitment: "${String(commitment)}". Only "confirmed" or "finalized" is permitted.`,
                'SOLANA_INVALID_COMMITMENT'
            );
        }
        if (Array.isArray(params.instructions) && params.instructions.length === 0) {
            params.onStatusChange?.('FAILED');
            throw new ConfigurationError(
                'Solana execution rejected: transaction instructions are empty or missing (direct DEX instruction construction not available).',
                'SOLANA_EMPTY_INSTRUCTIONS'
            );
        }
        params.onStatusChange?.('FAILED');
        throw new ConfigurationError(
            'Solana live swap execution is not available and is disabled.',
            'SOLANA_EXECUTION_UNSUPPORTED'
        );
    }
}

export const defaultSolanaAdapter = new SolanaExecutionAdapter();
