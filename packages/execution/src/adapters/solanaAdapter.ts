import { QuoteResponse, TransactionStatus } from '@elis/types';
import { SignerRequiredError, ConfigurationError } from '@elis/contracts';
export interface SolanaExecutionParams {
    quote: QuoteResponse;
    userPublicKey: string;
    walletProvider?: any;
    instructions?: unknown[];
    onStatusChange?: (status: TransactionStatus, txSignature?: string) => void;
}
export interface SolanaExecutionResult {
    isSuccess: boolean;
    txSignature: string;
    slot: number;
    computeUnitsUsed: number;
    priorityFeeLamports: number;
    revertReason?: string;
}
export class SolanaExecutionAdapter {
    public async checkAssociatedTokenAccount(_params: {
        walletPublicKey: string;
        tokenMintAddress: string;
    }): Promise<boolean> {
        throw new ConfigurationError('Solana Associated Token Account verification is not implemented and fails closed.', 'SOLANA_ATA_CHECK_UNSUPPORTED');
    }
    public async executeSwap(params: SolanaExecutionParams): Promise<SolanaExecutionResult> {
        const { userPublicKey, walletProvider } = params;
        if (!userPublicKey) {
            throw new SignerRequiredError('Solana public key / wallet connection is required.');
        }
        if (!Array.isArray(params.instructions) || params.instructions.length === 0) {
            params.onStatusChange?.('FAILED');
            throw new ConfigurationError('Solana swap execution rejected: transaction instructions are empty or missing.', 'SOLANA_EMPTY_INSTRUCTIONS');
        }
        if (!walletProvider || typeof walletProvider.signAndSendTransaction !== 'function') {
            throw new ConfigurationError('Connected Solana wallet does not support automated transaction signing. Please sign through wallet extension.', 'SOLANA_SIGNER_UNAVAILABLE');
        }
        params.onStatusChange?.('FAILED');
        throw new ConfigurationError('Solana live swap execution is not implemented and is disabled.', 'SOLANA_EXECUTION_UNSUPPORTED');
    }
}
export const defaultSolanaAdapter = new SolanaExecutionAdapter();
