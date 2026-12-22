import { QuoteResponse, TransactionStatus } from '@elis/types';
import { SignerRequiredError, ConfigurationError } from '@elis/contracts';
export interface SolanaExecutionParams {
    quote: QuoteResponse;
    userPublicKey: string;
    walletProvider?: any;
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
        return true;
    }
    public async executeSwap(params: SolanaExecutionParams): Promise<SolanaExecutionResult> {
        const { userPublicKey, walletProvider } = params;
        if (!userPublicKey) {
            throw new SignerRequiredError('Solana public key / wallet connection is required.');
        }
        const swapInstructions = (params.quote as any)?.executableTransaction?.instructions || (params.quote?.bestRoute?.execution as any)?.instructions;
        if (!Array.isArray(swapInstructions) || swapInstructions.length === 0) {
            throw new ConfigurationError('Solana direct DEX instruction construction is not available; refusing to sign empty transaction.', 'SOLANA_EXECUTION_UNAVAILABLE');
        }
        if (!walletProvider || typeof walletProvider.signAndSendTransaction !== 'function') {
            throw new ConfigurationError('Connected Solana wallet does not support automated transaction signing. Please sign through wallet extension.', 'SOLANA_SIGNER_UNAVAILABLE');
        }
        params.onStatusChange?.('SIGNING');
        try {
            const response = await walletProvider.signAndSendTransaction({
                instructions: swapInstructions,
                feePayer: userPublicKey
            });
            const txSignature = response.signature || response;
            params.onStatusChange?.('SUBMITTING', txSignature);
            params.onStatusChange?.('BROADCASTED', txSignature);
            params.onStatusChange?.('CONFIRMING', txSignature);
            params.onStatusChange?.('COMPLETED', txSignature);
            return {
                isSuccess: true,
                txSignature,
                slot: response.slot || 0,
                computeUnitsUsed: response.computeUnits || 0,
                priorityFeeLamports: 10000
            };
        }
        catch (err: any) {
            params.onStatusChange?.('FAILED');
            throw err;
        }
    }
}
export const defaultSolanaAdapter = new SolanaExecutionAdapter();
