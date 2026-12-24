import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RouteArbitrator } from '../packages/routing/src/arbitration/routeArbitrator';
import { RouteNormalizer } from '../packages/routing/src/arbitration/routeNormalizer';
import type { CrossChainQuote, NormalizedRoute, QuoteRequest } from '@elis/types';

const REPO_ROOT = path.resolve(__dirname, '..');

function baseRequest(): QuoteRequest {
  return {
    sourceChainId: 'ethereum',
    destinationChainId: 'arbitrum',
    tokenIn: {
      chainId: 'ethereum',
      address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
      isNative: false,
      verificationTier: 'VERIFIED_CANONICAL'
    },
    tokenOut: {
      chainId: 'arbitrum',
      address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      symbol: 'USDC',
      name: 'USD Coin',
      decimals: 6,
      isNative: false,
      verificationTier: 'VERIFIED_CANONICAL'
    },
    amountInRaw: '1000000',
    slippageTolerancePercent: 0.5,
    userWalletAddress: '0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF'
  };
}

describe('Task 164CZ — Solo Security & Integration Remediation Regression Suite', () => {
  it('RouteArbitrator does not throw SyntaxError on percentage relayerFee strings during tie-break', () => {
    const req = baseRequest();
    const now = Date.now();
    const mkRoute = (id: string, fee: string): NormalizedRoute => ({
      routeId: id,
      sourceChainId: req.sourceChainId,
      destinationChainId: req.destinationChainId,
      sourceToken: req.tokenIn,
      destinationToken: req.tokenOut,
      inputAmountRaw: '1000000',
      expectedOutputRaw: '995000',
      minimumOutputRaw: '990000',
      totalFeeRaw: fee,
      feeToken: req.tokenIn,
      estimatedGasRaw: '200000',
      estimatedGasCostRaw: '0',
      bridgeProvider: 'ACROSS',
      quotedAt: now,
      expiresAt: now + 30_000,
      freshnessState: 'FRESH',
      capabilityLevel: 'LIVE_VERIFIED',
      isExecutable: true,
      routeType: 'DIRECT_CROSS_CHAIN',
      liquiditySource: 'LIVE_ON_CHAIN',
      calldata: '0x12345678',
      executionTarget: '0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5',
      approvalTarget: '0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5',
      valueWei: '0'
    });

    const result = RouteArbitrator.arbitrate(
      [mkRoute('route-a', '0.05%'), mkRoute('route-b', '0.10%')],
      req
    );
    assert.ok(result.selectedRoute !== null, JSON.stringify(result.rejectedCandidates));
  });

  it('RouteNormalizer fails closed (isExecutable=false) when quote.isExecutable is omitted', () => {
    const req = baseRequest();
    const q = {
      provider: 'ACROSS',
      sourceChain: 'ethereum',
      destinationChain: 'arbitrum',
      sourceToken: req.tokenIn,
      destinationToken: req.tokenOut,
      sourceAmountRaw: '1000000',
      destinationAmountRaw: '995000',
      minDestinationAmountRaw: '990000',
      relayerFee: '0.05%',
      estimatedTimeSeconds: 15,
      quoteTimestamp: Date.now(),
      expiration: Date.now() + 30_000
    } as unknown as CrossChainQuote;

    const normalized = RouteNormalizer.normalizeQuote(q, req);
    assert.equal(normalized.isExecutable, false);
  });

  it('Frontend & Across V3 source invariants verify Task 164CZ remediations', () => {
    const swapCard = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/components/trading/SwapCard.tsx'), 'utf8');
    assert.doesNotMatch(swapCard, /tokenInBalanceRaw > 0n && isAmountValid/);

    const picker = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/components/modals/TokenPickerModal.tsx'), 'utf8');
    assert.doesNotMatch(picker, /parseInt\(customDecimals,\s*10\)\s*\|\|\s*18/);
    assert.doesNotMatch(picker, /alert\(err\.message\)/);

    const confirm = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/components/modals/ConfirmSheet.tsx'), 'utf8');
    assert.doesNotMatch(confirm, /Enabled \(Private Relay\)/);

    const store = fs.readFileSync(path.join(REPO_ROOT, 'apps/web/src/stores/useElisStore.ts'), 'utf8');
    assert.match(store, /switchTokens:[\s\S]{0,400}isWrongNetwork/);
    assert.match(store, /disconnectWallet:[\s\S]{0,300}activeQuoteRequestId\+\+/);

    const across = fs.readFileSync(path.join(REPO_ROOT, 'packages/routing/src/crosschain/providers/acrossProvider.ts'), 'utf8');
    assert.match(across, /WRAPPED_NATIVE_ADDRESSES\[srcChain\.chainId\]/);
    assert.match(across, /Across tracking API returned non-OK or unrecognized status/);

    const v2Pool = fs.readFileSync(path.join(REPO_ROOT, 'contracts/evm/src/v2/ElisV2Pool.sol'), 'utf8');
    assert.match(v2Pool, /protocolFeeBps < feeBps/);
  });
});
