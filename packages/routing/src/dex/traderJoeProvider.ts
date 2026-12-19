import { DEXProtocol, Token } from '@elis/types';
import { Interface } from 'ethers';
import { TRADER_JOE_LB_ROUTERS, TRADER_JOE_ROUTER_ABI, CANONICAL_NATIVE_ADDRESS, getTraderJoeRouter } from '@elis/contracts';
import { DEXProvider, DEXQuote, DEXExecution, DEXQuoteParams } from './types';
import { calculateDEXLiquidityOutput, isNativeToken, resolvePoolTokenAddress } from './dexMath';

function isLiveLiquiditySource(source?: DEXQuote['liquiditySource']): boolean {
    return source === 'LIVE_RPC' || source === 'LIVE_ON_CHAIN';
}

export class TraderJoeProvider implements DEXProvider {
    public readonly id: DEXProtocol = 'TRADER_JOE';
    public readonly protocol: DEXProtocol = 'TRADER_JOE';
    public readonly name = 'Trader Joe (LFJ)';
    public readonly supportedChainIds: number[] = Object.keys(TRADER_JOE_LB_ROUTERS).map(Number);
    public isAvailable(chainId: number | string, _tokenIn: Token, _tokenOut: Token): boolean {
        const id = typeof chainId === 'number' ? chainId : (chainId === 'avalanche' ? 43114 : Number(chainId));
        return this.supportedChainIds.includes(id);
    }
    public async getQuote(params: DEXQuoteParams): Promise<DEXQuote | null> {
        if (!this.supportedChainIds.includes(params.chainId)) {
            return null;
        }
        try {
            const calculated = calculateDEXLiquidityOutput({
                chainId: params.chainId,
                tokenIn: params.tokenIn,
                tokenOut: params.tokenOut,
                amountIn: params.amountIn,
                slippageToleranceBps: params.slippageToleranceBps
            });
            if (!calculated || !isLiveLiquiditySource(calculated.liquiditySource)) {
                return null;
            }
            const routerAddress = getTraderJoeRouter(params.chainId);
            const quoteTimestamp = Date.now();
            return {
                provider: this.protocol,
                providerName: this.name,
                chainId: params.chainId,
                tokenIn: params.tokenIn,
                tokenOut: params.tokenOut,
                amountIn: params.amountIn,
                amountOut: calculated.amountOut,
                minimumAmountOut: calculated.minimumAmountOut,
                amountInRaw: params.amountIn.toString(),
                amountOutRaw: calculated.amountOut.toString(),
                minimumOutRaw: calculated.minimumAmountOut.toString(),
                feeAmount: calculated.feeAmount,
                feeAmountRaw: calculated.feeAmount.toString(),
                feeTierBps: calculated.feeTierBps,
                priceImpactPercent: calculated.priceImpactPercent,
                executionTarget: routerAddress,
                approvalTarget: routerAddress,
                gasEstimate: 165000n,
                gasEstimateUnits: 165000n,
                gasCostUSD: 0.04,
                quoteTimestamp,
                expiration: quoteTimestamp + 15000,
                routePath: [params.tokenIn.address, params.tokenOut.address],
                liquiditySource: calculated.liquiditySource
            };
        }
        catch {
            return null;
        }
    }
    public async buildExecution(quote: DEXQuote, userAddress: string, recipientAddress?: string, deadline?: number): Promise<DEXExecution> {
        if (!isLiveLiquiditySource(quote.liquiditySource)) {
            throw new Error('Trader Joe execution requires a live liquidity quote.');
        }
        const chainIdNum = typeof quote.chainId === 'number' ? quote.chainId : Number(quote.chainId);
        const routerAddress = getTraderJoeRouter(chainIdNum);
        const iface = new Interface(TRADER_JOE_ROUTER_ABI);
        const recipient = recipientAddress || userAddress;
        const swapDeadline = deadline || Math.floor(Date.now() / 1000) + 1200;
        const tokenInAddr = resolvePoolTokenAddress(quote.tokenIn, chainIdNum);
        const tokenOutAddr = resolvePoolTokenAddress(quote.tokenOut, chainIdNum);
        const path = {
            pairBinSteps: [20],
            versions: [2],
            tokenPath: [tokenInAddr, tokenOutAddr]
        };
        const isNativeIn = isNativeToken(quote.tokenIn.address) || Boolean(quote.tokenIn.isNative);
        const isNativeOut = isNativeToken(quote.tokenOut.address) || Boolean(quote.tokenOut.isNative);
        let calldata: string;
        if (isNativeIn) {
            calldata = iface.encodeFunctionData('swapExactNATIVEForTokens', [
                quote.minimumAmountOut,
                path,
                recipient,
                swapDeadline
            ]);
        }
        else if (isNativeOut) {
            calldata = iface.encodeFunctionData('swapExactTokensForNATIVE', [
                quote.amountIn,
                quote.minimumAmountOut,
                path,
                recipient,
                swapDeadline
            ]);
        }
        else {
            calldata = iface.encodeFunctionData('swapExactTokensForTokens', [
                quote.amountIn,
                quote.minimumAmountOut,
                path,
                recipient,
                swapDeadline
            ]);
        }
        return {
            to: routerAddress,
            data: calldata,
            value: isNativeIn ? quote.amountIn.toString() : '0',
            chainId: chainIdNum,
            gasLimit: quote.gasEstimate.toString(),
            gasEstimateUnits: quote.gasEstimate,
            approvalTarget: isNativeIn ? CANONICAL_NATIVE_ADDRESS : routerAddress,
            approvalAmount: quote.amountIn.toString(),
            requiredAllowanceRaw: quote.amountIn.toString()
        };
    }
}
