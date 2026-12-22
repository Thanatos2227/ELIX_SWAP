import { DEXProtocol, Token, TradeType } from '@elis/types';
import { DEXProvider, DEXQuote, DEXExecution } from './types';
import { ElisV1Provider } from './elisV1Provider';
import { ElisV2Provider } from './elisV2Provider';
import { ElisV3Provider } from './elisV3Provider';
import { UniswapV3Provider } from './uniswapV3Provider';
import { QuickSwapProvider } from './quickswapProvider';
import { AerodromeProvider } from './aerodromeProvider';
import { VelodromeProvider } from './velodromeProvider';
import { CamelotProvider } from './camelotProvider';
import { PancakeSwapProvider } from './pancakeSwapProvider';
import { TraderJoeProvider } from './traderJoeProvider';
export type DEXAggregationMode = 'ELIS_ONLY' | 'ELIS_SOVEREIGN' | 'EXTERNAL_AGGREGATION';
export const SOVEREIGN_ELIS_PROTOCOLS: DEXProtocol[] = ['ELIS_V1', 'ELIS_V2', 'ELIS_V3'];
export class DEXAggregator {
    private providers: Map<DEXProtocol, DEXProvider> = new Map();
    private mode: DEXAggregationMode = 'EXTERNAL_AGGREGATION';
    constructor(customProviders?: DEXProvider[], mode: DEXAggregationMode = 'EXTERNAL_AGGREGATION') {
        this.mode = mode;
        if (customProviders && customProviders.length > 0) {
            for (const p of customProviders) {
                this.providers.set(p.protocol, p);
            }
        }
        else {
            this.registerProvider(new ElisV3Provider());
            this.registerProvider(new ElisV2Provider());
            this.registerProvider(new ElisV1Provider());
            this.registerProvider(new UniswapV3Provider());
            this.registerProvider(new QuickSwapProvider());
            this.registerProvider(new AerodromeProvider());
            this.registerProvider(new VelodromeProvider());
            this.registerProvider(new CamelotProvider());
            this.registerProvider(new PancakeSwapProvider());
            this.registerProvider(new TraderJoeProvider());
        }
    }
    public setExecutionMode(mode: DEXAggregationMode): void {
        this.mode = mode;
    }
    public getExecutionMode(): DEXAggregationMode {
        return this.mode;
    }
    public registerProvider(provider: DEXProvider): void {
        this.providers.set(provider.protocol, provider);
    }
    public getProvider(protocol: DEXProtocol): DEXProvider | undefined {
        return this.providers.get(protocol);
    }
    public isSovereignMode(mode?: DEXAggregationMode): boolean {
        const active = mode || this.mode;
        return active === 'ELIS_ONLY' || active === 'ELIS_SOVEREIGN';
    }
    public async getQuotes(params: {
        chainId: number;
        tokenIn: Token;
        tokenOut: Token;
        amountIn: bigint;
        slippageToleranceBps: number;
        tradeType?: TradeType;
        amountOut?: bigint;
        recipient?: string;
        mode?: DEXAggregationMode;
    }): Promise<DEXQuote[]> {
        const activeMode = params.mode || this.mode;
        const isSovereign = this.isSovereignMode(activeMode);
        const applicableProviders = Array.from(this.providers.values()).filter((p) => {
            if (isSovereign && !SOVEREIGN_ELIS_PROTOCOLS.includes(p.protocol)) {
                return false;
            }
            return p.supportedChainIds.includes(params.chainId);
        });
        if (applicableProviders.length === 0) {
            return [];
        }
        const quotePromises = applicableProviders.map(async (provider) => {
            try {
                return await provider.getQuote(params);
            }
            catch {
                return null;
            }
        });
        const results = await Promise.allSettled(quotePromises);
        const validQuotes: DEXQuote[] = [];
        for (const res of results) {
            if (res.status === 'fulfilled' && res.value !== null) {
                validQuotes.push(res.value);
            }
        }
        validQuotes.sort((a, b) => {
            const aIsLive = a.liquiditySource === 'LIVE_RPC' || a.liquiditySource === 'LIVE_ON_CHAIN';
            const bIsLive = b.liquiditySource === 'LIVE_RPC' || b.liquiditySource === 'LIVE_ON_CHAIN';
            if (aIsLive && !bIsLive) return -1;
            if (!aIsLive && bIsLive) return 1;
            if (params.tradeType === 'EXACT_OUTPUT') {
                const aExact = a.tradeType === 'EXACT_OUTPUT';
                const bExact = b.tradeType === 'EXACT_OUTPUT';
                if (aExact && !bExact) return -1;
                if (!aExact && bExact) return 1;
                if (a.amountIn < b.amountIn) return -1;
                if (a.amountIn > b.amountIn) return 1;
                return 0;
            }
            if (b.amountOut > a.amountOut)
                return 1;
            if (b.amountOut < a.amountOut)
                return -1;
            return 0;
        });
        return validQuotes;
    }
    public async getBestQuote(params: {
        chainId: number;
        tokenIn: Token;
        tokenOut: Token;
        amountIn: bigint;
        slippageToleranceBps: number;
        recipient?: string;
        mode?: DEXAggregationMode;
    }): Promise<DEXQuote | null> {
        const quotes = await this.getQuotes(params);
        if (quotes.length === 0 && this.isSovereignMode(params.mode)) {
            return null;
        }
        return quotes.length > 0 ? quotes[0] : null;
    }
    public async buildExecution(quote: DEXQuote, userAddress: string, recipientAddress?: string, deadline?: number, mode?: DEXAggregationMode): Promise<DEXExecution> {
        const activeMode = mode || this.mode;
        if (this.isSovereignMode(activeMode) && !SOVEREIGN_ELIS_PROTOCOLS.includes(quote.provider)) {
            throw new Error(`ELIS_EXTERNAL_EXECUTION_DETECTED: DEXAggregator is operating in sovereign ELIS_ONLY mode / ELIS_SOVEREIGN mode. External protocol execution (${quote.provider}) is strictly prohibited.`);
        }
        const provider = this.providers.get(quote.provider);
        if (!provider) {
            throw new Error(`No provider registered for DEX protocol: ${quote.provider}`);
        }
        return provider.buildExecution(quote, userAddress, recipientAddress, deadline);
    }
}
export const defaultDEXAggregator = new DEXAggregator();
