import { QuoteResponse, TransactionStatus } from '@elis/types';
import { SignerRequiredError, ConfigurationError } from '@elis/contracts';

const SOLANA_ADDRESS_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type SolanaCommitmentLevel = 'confirmed' | 'finalized';

export interface SolanaExecutionParams {
    quote: QuoteResponse;
    userPublicKey: string;
    walletProvider?: any;
    instructions?: unknown[];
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
    public async checkAssociatedTokenAccount(_params: {
        walletPublicKey: string;
        tokenMintAddress: string;
        connection?: any;
    }): Promise<boolean> {
        throw new ConfigurationError('Solana Associated Token Account verification is not implemented and fails closed.', 'SOLANA_ATA_CHECK_UNSUPPORTED');
    }

    public async executeSwap(params: SolanaExecutionParams): Promise<SolanaExecutionResult> {
        const { userPublicKey, walletProvider } = params;
        if (!userPublicKey || !SOLANA_ADDRESS_REGEX.test(userPublicKey.trim())) {
            throw new SignerRequiredError('Valid Solana Base58 public key / wallet connection is required.');
        }
        const quoteInstructions = (params.quote as any)?.executableTransaction?.instructions || (params.quote?.bestRoute?.execution as any)?.instructions;
        const swapInstructions = params.instructions !== undefined ? params.instructions : quoteInstructions;
        if (params.instructions !== undefined && (!Array.isArray(params.instructions) || params.instructions.length === 0)) {
            params.onStatusChange?.('FAILED');
            throw new ConfigurationError('Solana swap execution rejected: transaction instructions are empty or missing.', 'SOLANA_EMPTY_INSTRUCTIONS');
        }
        if (!Array.isArray(swapInstructions) || swapInstructions.length === 0) {
            params.onStatusChange?.('FAILED');
            throw new ConfigurationError('Solana direct DEX instruction construction is not available; refusing to sign empty transaction.', 'SOLANA_EXECUTION_UNAVAILABLE');
        }
        if (!walletProvider || typeof walletProvider.signAndSendTransaction !== 'function') {
            throw new ConfigurationError('Connected Solana wallet does not support automated transaction signing. Please sign through wallet extension.', 'SOLANA_SIGNER_UNAVAILABLE');
        }
        params.onStatusChange?.('FAILED');
        throw new ConfigurationError('Solana live swap execution is not implemented and is disabled.', 'SOLANA_EXECUTION_UNSUPPORTED');
    }
}
export const defaultSolanaAdapter = new SolanaExecutionAdapter();
