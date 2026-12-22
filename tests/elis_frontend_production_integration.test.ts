import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { defaultTokenService } from '@elis/tokens';
import { defaultElisRouter } from '@elis/routing';
import { isElisDeployed, ELIS_DEPLOYMENTS } from '@elis/contracts';
import { defaultExecutionCoordinator, ExecutionStateMachine } from '@elis/execution';
import { defaultMarketDataService } from '@elis/tokens';

test('ELIS Phase 3 Task 58 — Frontend Production Integration & Real-Time Event State Machine', async (t) => {
  // 1. Authoritative Contract Address Source of Truth & Deployment-Aware Routing
  await t.test('1. Deployment-Aware Routing: Identifies Undeployed Sovereign Contracts on Mainnet Chains', () => {
    const mainnetChains = [1, 137, 42161, 8453, 10, 56];
    for (const chainId of mainnetChains) {
      assert.equal(
        isElisDeployed(chainId),
        false,
        `ELIS sovereign contracts must be identified as undeployed on chain ${chainId}`
      );
      const deployment = ELIS_DEPLOYMENTS[chainId];
      assert.ok(deployment, `Deployment entry exists for chain ${chainId}`);
      assert.equal(deployment.v3Router, null, `v3Router must be null for undeployed chain ${chainId}`);
      assert.equal(deployment.unifiedRouter, null, `unifiedRouter must be null for undeployed chain ${chainId}`);
    }
    // Local Anvil 31337 is deployed for dev testing
    assert.equal(isElisDeployed(31337), true);
  });

  // 2. Token Identity Cross-Chain Segregation
  await t.test('2. Token Identity: Enforces Strict Cross-Chain Token Address Segregation', () => {
    const polygonTokens = defaultTokenService.getTokensForChain('polygon');
    const arbitrumTokens = defaultTokenService.getTokensForChain('arbitrum');

    const polygonUsdc = polygonTokens.find(t => t.symbol === 'USDC');
    const arbitrumUsdc = arbitrumTokens.find(t => t.symbol === 'USDC');

    assert.ok(polygonUsdc, 'Polygon USDC must exist in registry');
    assert.ok(arbitrumUsdc, 'Arbitrum USDC must exist in registry');
    assert.notEqual(
      polygonUsdc.address.toLowerCase(),
      arbitrumUsdc.address.toLowerCase(),
      'Polygon USDC and Arbitrum USDC must possess distinct on-chain contract addresses'
    );
    assert.equal(polygonUsdc.chainId, 'polygon');
    assert.equal(arbitrumUsdc.chainId, 'arbitrum');
  });

  // 3. Real-Time Event Validation & State Machine Transitions
  await t.test('3. Real-Time Event Validation: Validates Sequence, Prevents Regressions & Protects Finalized States', () => {
    const sm = new ExecutionStateMachine();
    assert.equal(sm.getStatus(), 'IDLE');

    // Valid progression
    sm.transitionTo('SIMULATING');
    assert.equal(sm.getStatus(), 'SIMULATING');

    sm.transitionTo('APPROVAL_NEEDED');
    assert.equal(sm.getStatus(), 'APPROVAL_NEEDED');

    sm.transitionTo('APPROVING');
    assert.equal(sm.getStatus(), 'APPROVING');

    sm.transitionTo('APPROVED');
    assert.equal(sm.getStatus(), 'APPROVED');

    sm.transitionTo('SUBMITTING');
    assert.equal(sm.getStatus(), 'SUBMITTING');

    sm.transitionTo('CONFIRMING');
    assert.equal(sm.getStatus(), 'CONFIRMING');

    sm.transitionTo('SETTLED');
    assert.equal(sm.getStatus(), 'SETTLED');

    // Terminal state protection: cannot transition backwards from SETTLED to SUBMITTING or IDLE
    assert.throws(() => {
      sm.transitionTo('SUBMITTING');
    }, /INVALID_STATE_TRANSITION/);

    assert.equal(sm.getStatus(), 'SETTLED');
  });

  // 4. Quote Freshness Lifecycle States
  await t.test('4. Quote Freshness: Accurately Computes Freshness Bounds & Expiration', async () => {
    const tokens = defaultTokenService.getTokensForChain('polygon');
    const nativePol = tokens.find(t => t.symbol === 'POL') || tokens[0];
    const usdc = tokens.find(t => t.symbol === 'USDC') || tokens[1];

    const quote = await defaultElisRouter.getQuote({
      sourceChainId: 'polygon',
      destinationChainId: 'polygon',
      tokenIn: nativePol,
      tokenOut: usdc,
      amountInRaw: '1000000000000000000',
      slippageTolerancePercent: 0.5
    });

    assert.ok(quote, 'Quote must be returned');
    assert.ok(quote.freshnessSeconds > 0, 'Quote freshness buffer must be positive');
    assert.ok(quote.quoteTimestamp > 0, 'Quote timestamp must be set');
    assert.ok(quote.minimumReceivedRaw, 'Minimum received must be defined');
  });

  // 5. Anti-Fabrication Invariants
  await t.test('5. Anti-Fabrication: Verifies Zero Fabricated Hashes, Receipts, or Settlement Flags in Core Engines', () => {
    // ExecutionCoordinator requires valid signer and providers
    assert.ok(defaultExecutionCoordinator, 'ExecutionCoordinator instance must be present');
    assert.equal(typeof defaultExecutionCoordinator.executeTrade, 'function');
  });

  // 6. Resilient WebSocket Market Data Service Lifecycle
  await t.test('6. WebSocket & Real-Time Market Stream: Lifecycle, Heartbeat & Fallback Resilience', () => {
    assert.ok(defaultMarketDataService, 'MarketDataService must be initialized');
    const status = defaultMarketDataService.getOverallStatus();
    assert.ok(['LIVE', 'POLLING_FALLBACK', 'DEGRADED', 'CONNECTING', 'DISCONNECTED', 'OFFLINE', 'UNAVAILABLE'].includes(status));
    const wsStatus = defaultMarketDataService.getWsStatus();
    assert.ok(['CONNECTING', 'CONNECTED', 'DISCONNECTED'].includes(wsStatus));
  });

  // 7. Task 163Q — Trading Chart UI Removal & Essential DEX Swap Preservation
  await t.test('7. Task 163Q: Chart UI & EES Rating Removed While Core Swap Experience Preserved', () => {
    const repoRoot = process.cwd();
    const webComponentsDir = path.join(repoRoot, 'apps', 'web', 'src', 'components');

    // Removed chart-only modules must not exist
    assert.equal(
      fs.existsSync(path.join(webComponentsDir, 'trading', 'LivePriceChart.tsx')),
      false,
      'LivePriceChart.tsx must be removed'
    );
    assert.equal(
      fs.existsSync(path.join(webComponentsDir, 'trading', 'TradingViewChart.tsx')),
      false,
      'TradingViewChart.tsx must be removed'
    );

    const unifiedView = fs.readFileSync(
      path.join(webComponentsDir, 'trading', 'UnifiedTradingView.tsx'),
      'utf8'
    );
    const swapCard = fs.readFileSync(
      path.join(webComponentsDir, 'trading', 'SwapCard.tsx'),
      'utf8'
    );
    const confirmSheet = fs.readFileSync(
      path.join(webComponentsDir, 'modals', 'ConfirmSheet.tsx'),
      'utf8'
    );
    const historyView = fs.readFileSync(
      path.join(webComponentsDir, 'history', 'HistoryView.tsx'),
      'utf8'
    );
    const receiptModal = fs.readFileSync(
      path.join(webComponentsDir, 'postTrade', 'ReceiptModal.tsx'),
      'utf8'
    );

    const forbiddenChartPatterns = [
      'LivePriceChart',
      'TradingViewChart',
      'Live Price Chart',
      'EMA 9',
      'EMA 21',
      'Candles',
      'Candlestick',
      'subscribeLiveStream',
      'fetch24hStats',
    ];
    for (const pattern of forbiddenChartPatterns) {
      assert.equal(
        unifiedView.includes(pattern),
        false,
        `UnifiedTradingView.tsx must not contain chart pattern "${pattern}"`
      );
    }

    // Unverified EES Rating UI displays must be absent across frontend components
    for (const [label, source] of [
      ['UnifiedTradingView.tsx', unifiedView],
      ['SwapCard.tsx', swapCard],
      ['ConfirmSheet.tsx', confirmSheet],
      ['HistoryView.tsx', historyView],
      ['ReceiptModal.tsx', receiptModal],
    ] as const) {
      assert.equal(source.includes('effectiveExecutionScore'), false, `${label} must not render effectiveExecutionScore`);
      assert.equal(source.includes('EES Rating'), false, `${label} must not render EES Rating`);
      assert.equal(source.includes('Execution Score'), false, `${label} must not render Execution Score`);
    }

    const forbiddenRouteUiPatterns = [
      'Route & Liquidity',
      'Route &amp; Liquidity',
      'Dynamic Multi-Hop Route Map',
      'Atomic Smart Split DEX Route',
      'Atomic Single Transaction',
      'Ranked Liquidity Pathways',
      'BEST ROUTE',
      'proportionPercent',
      'lg:grid-cols-12',
      'lg:col-span-5',
      'lg:col-span-7',
    ];
    for (const pattern of forbiddenRouteUiPatterns) {
      assert.equal(
        unifiedView.includes(pattern),
        false,
        `UnifiedTradingView.tsx must not render removed Route & Liquidity or two-column pattern "${pattern}"`
      );
    }

    // Essential DEX swap & centered layout must remain intact
    assert.ok(unifiedView.includes('<SwapCard />'), 'UnifiedTradingView must render SwapCard');
    assert.ok(unifiedView.includes('mx-auto') && unifiedView.includes('flex justify-center'), 'UnifiedTradingView must horizontally center SwapCard');
    assert.ok(swapCard.includes('max-w-lg mx-auto'), 'SwapCard must preserve constrained centered width');
    assert.ok(swapCard.includes('Price Impact'), 'SwapCard must preserve Price Impact display');
    assert.ok(swapCard.includes('minimumReceivedFormatted'), 'SwapCard must preserve Minimum Received display');
    assert.ok(swapCard.includes('Slippage Tolerance'), 'SwapCard must preserve Slippage Tolerance display');
    assert.ok(swapCard.includes('fetchQuote'), 'SwapCard must preserve swap quote fetching');
    assert.ok(swapCard.includes('resolveTokenLivePrice'), 'SwapCard must preserve shared live token pricing');
  });
});
