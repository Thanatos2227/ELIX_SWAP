import React from 'react';
import { useElisStore } from '../../stores/useElisStore';
import { TokenLogo } from '../common/TokenLogo';
import { Lock, ArrowRight } from 'lucide-react';
import { SwapCard } from './SwapCard';
import { defaultMarketDataService } from '../../services/marketDataService';

export const UnifiedTradingView: React.FC = () => {
    const { sourceChain, destChain, tokenIn, tokenOut, marketData } = useElisStore();
    const isCrossChain = sourceChain.id !== destChain.id;
    const currentPair = `${tokenIn.symbol} / ${tokenOut.symbol}`;
    const tokenKey = `${tokenIn.chainId.toLowerCase()}:${tokenIn.address.toLowerCase()}`;
    const markPrice = marketData[tokenKey]?.priceUSD ||
        marketData[tokenIn.symbol.toLowerCase()]?.priceUSD ||
        defaultMarketDataService.getCachedMarketData(tokenIn.chainId, tokenIn.address)?.priceUSD ||
        tokenIn.priceUSD ||
        0;

    return (
      <div className="w-full max-w-2xl mx-auto space-y-5">
        <div className="glass-panel rounded-2xl p-4 sm:p-5 border border-slate-800/80 shadow-xl flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="flex -space-x-2 shrink-0">
                <TokenLogo symbol={tokenIn.symbol} name={tokenIn.name} logoURI={tokenIn.logoURI} chainId={tokenIn.chainId} address={tokenIn.address} isNative={tokenIn.isNative} className="w-8 h-8 rounded-full border-2 border-[#080B11] z-10" />
                <TokenLogo symbol={tokenOut.symbol} name={tokenOut.name} logoURI={tokenOut.logoURI} chainId={tokenOut.chainId} address={tokenOut.address} isNative={tokenOut.isNative} className="w-8 h-8 rounded-full border-2 border-[#080B11]" />
              </div>

              <div>
                <div className="flex items-center gap-2">
                  <h2 className="font-display font-black text-lg sm:text-xl text-white tracking-wide">
                    {currentPair}
                  </h2>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold font-mono uppercase bg-cyan-500/10 text-cyan-400 border border-cyan-500/20 whitespace-nowrap">
                    {isCrossChain ? 'Cross-Chain' : 'Same-Chain'}
                  </span>
                </div>

                <div className="flex items-center gap-2 text-xs text-slate-400 font-mono flex-wrap mt-0.5">
                  <span className="font-medium text-slate-300">{sourceChain.shortName}</span>
                  <span className={`px-1.5 py-0.2 rounded text-[9px] font-bold ${sourceChain.tier === 'TIER_1' ? 'text-emerald-400 bg-emerald-500/10' :
                    sourceChain.tier === 'TIER_2' ? 'text-cyan-400 bg-cyan-500/10' :
                      sourceChain.tier === 'TIER_3' ? 'text-amber-400 bg-amber-500/10' :
                        'text-purple-400 bg-purple-500/10'}`}>
                    {sourceChain.tier.replace('_', ' ')}
                  </span>
                  {isCrossChain && (
                    <>
                      <ArrowRight className="w-3 h-3 text-cyan-400" />
                      <span className="font-medium text-slate-300">{destChain.shortName}</span>
                      <span className={`px-1.5 py-0.2 rounded text-[9px] font-bold ${destChain.tier === 'TIER_1' ? 'text-emerald-400 bg-emerald-500/10' :
                        destChain.tier === 'TIER_2' ? 'text-cyan-400 bg-cyan-500/10' :
                          destChain.tier === 'TIER_3' ? 'text-amber-400 bg-amber-500/10' :
                            'text-purple-400 bg-purple-500/10'}`}>
                        {destChain.tier.replace('_', ' ')}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between sm:justify-end gap-4 sm:gap-5 text-xs font-mono">
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold tracking-wider">Mark Price</span>
              <span className="font-bold text-white text-sm">
                {markPrice > 0
                  ? `$${markPrice >= 1000 ? markPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : markPrice >= 1 ? markPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 }) : markPrice >= 0.0001 ? markPrice.toFixed(6) : markPrice.toFixed(8)}`
                  : '--'}
              </span>
            </div>

            <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900/90 border border-slate-800 text-slate-300 text-xs font-mono shrink-0 shadow-sm">
              <Lock className="w-3.5 h-3.5 text-cyan-400" />
              <span className="font-semibold text-cyan-300">Private Relay Protected</span>
            </div>
          </div>
        </div>

        <div className="w-full flex justify-center">
          <SwapCard />
        </div>
      </div>
    );
};
