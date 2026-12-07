import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MarketDataService } from '../packages/tokens/src/marketDataService';
import { DEFAULT_TOKENS } from '../packages/tokens/src/defaultTokens';

const ethToken = DEFAULT_TOKENS.find((t) => t.chainId === 'ethereum' && t.symbol === 'ETH')!;
const usdcToken = DEFAULT_TOKENS.find((t) => t.chainId === 'ethereum' && t.symbol === 'USDC')!;
const testTokens = [ethToken, usdcToken];

describe('ELIS — MarketDataService Offline Resilience & Fallback Regression Suite', () => {
  it('1. Primary CoinGecko provider succeeds and preserves valid zero change/volume metrics', async () => {
    const svc = new MarketDataService({
      fetchFn: (async (url: string) => {
        if (url.includes('api.coingecko.com')) {
          return new Response(
            JSON.stringify({
              ethereum: { usd: 2500.5, usd_24h_change: 0, usd_24h_vol: 0 },
              'usd-coin': { usd: 1.0, usd_24h_change: 0, usd_24h_vol: 100000 }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        throw new Error('Unexpected fallback call');
      }) as typeof fetch,
      timeoutMs: 500
    });

    await svc.fetchMarketData(testTokens, true);
    assert.equal(svc.getOverallStatus(), 'LIVE');
    assert.equal(svc.getLastError(), null);

    const ethData = svc.getCachedMarketData(ethToken.chainId, ethToken.address)!;
    assert.equal(ethData.priceUSD, 2500.5);
    assert.equal(ethData.change24hUSD, 0);
    assert.equal(ethData.volume24hUSD, 0);
    assert.equal(ethData.isLive, true);
    assert.equal(ethData.source, 'COINGECKO');
  });

  it('2. Primary provider fails and Binance fallback succeeds cleanly', async () => {
    const svc = new MarketDataService({
      fetchFn: (async (url: string) => {
        if (url.includes('api.coingecko.com')) {
          return new Response('Rate limited', { status: 429, statusText: 'Too Many Requests' });
        }
        if (url.includes('api.binance.com')) {
          return new Response(
            JSON.stringify([
              { symbol: 'ETHUSDT', lastPrice: '2480.25', priceChangePercent: '1.5', quoteVolume: '50000000', highPrice: '2510', lowPrice: '2420' },
              { symbol: 'USDCUSDT', lastPrice: '1.0001', priceChangePercent: '0', quoteVolume: '12000000' }
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch,
      timeoutMs: 500
    });

    await svc.fetchMarketData(testTokens, true);
    assert.equal(svc.getOverallStatus(), 'FALLBACK');
    assert.equal(svc.getLastError(), null);

    const ethData = svc.getCachedMarketData(ethToken.chainId, ethToken.address)!;
    assert.equal(ethData.priceUSD, 2480.25);
    assert.equal(ethData.isLive, true);
    assert.equal(ethData.status, 'FALLBACK');
    assert.equal(ethData.source, 'BINANCE_REST');
  });

  it('3. Both providers fail -> OFFLINE status, null prices, diagnostic error, zero fabricated prices', async () => {
    const svc = new MarketDataService({
      fetchFn: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
      timeoutMs: 500
    });

    await svc.fetchMarketData(testTokens, true);
    assert.equal(svc.getOverallStatus(), 'OFFLINE');
    assert.ok(svc.getLastError());

    const ethData = svc.getCachedMarketData(ethToken.chainId, ethToken.address)!;
    assert.equal(ethData.priceUSD, null);
    assert.equal(ethData.isLive, false);
    assert.equal(ethData.source, 'UNAVAILABLE');
  });

  it('4. DNS resolution failure (getaddrinfo ENOTFOUND api.binance.com) fails cleanly without fabrication', async () => {
    const svc = new MarketDataService({
      fetchFn: (async (url: string) => {
        if (url.includes('api.coingecko.com')) {
          throw new Error('getaddrinfo ENOTFOUND api.coingecko.com');
        }
        const dnsErr: any = new TypeError('fetch failed');
        dnsErr.cause = Object.assign(new Error('getaddrinfo ENOTFOUND api.binance.com'), {
          code: 'ENOTFOUND',
          hostname: 'api.binance.com'
        });
        throw dnsErr;
      }) as typeof fetch,
      timeoutMs: 500
    });

    await svc.fetchMarketData(testTokens, true);
    assert.equal(svc.getOverallStatus(), 'OFFLINE');
    assert.match(svc.getLastError() || '', /fetch failed/);

    const ethData = svc.getCachedMarketData(ethToken.chainId, ethToken.address)!;
    assert.equal(ethData.priceUSD, null);
    assert.equal(ethData.isLive, false);
  });

  it('5. Hung provider requests abort cleanly via AbortSignal timeout', async () => {
    const svc = new MarketDataService({
      fetchFn: ((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason || new DOMException('The operation timed out', 'TimeoutError'));
          });
        });
      }) as typeof fetch,
      timeoutMs: 50
    });

    const start = Date.now();
    await svc.fetchMarketData(testTokens, true);
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 1000, `Expected bounded abort under 1000ms, took ${elapsed}ms`);
    assert.equal(svc.getOverallStatus(), 'OFFLINE');
    assert.match(svc.getLastError() || '', /timed out|TimeoutError/i);
    assert.equal(svc.getCachedMarketData(ethToken.chainId, ethToken.address)!.priceUSD, null);
  });

  it('6. Malformed provider responses (non-object / array / non-JSON) are rejected without poisoning cache', async () => {
    const svc = new MarketDataService({
      fetchFn: (async (url: string) => {
        if (url.includes('api.coingecko.com')) {
          return new Response(JSON.stringify(['unexpected', 'array']), { status: 200 });
        }
        return new Response('<html>bad gateway</html>', { status: 200 });
      }) as typeof fetch,
      timeoutMs: 500
    });

    await svc.fetchMarketData(testTokens, true);
    assert.equal(svc.getOverallStatus(), 'OFFLINE');
    assert.ok(svc.getLastError());
    assert.equal(svc.getCachedMarketData(ethToken.chainId, ethToken.address)!.priceUSD, null);
  });

  it('7. Invalid/zero/NaN prices and empty payloads are rejected and never stored as valid prices', async () => {
    const svc = new MarketDataService({
      fetchFn: (async (url: string) => {
        if (url.includes('api.coingecko.com')) {
          return new Response(
            JSON.stringify({
              ethereum: { usd: 0 },
              'usd-coin': { usd: -1 }
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            { symbol: 'ETHUSDT', lastPrice: '0', priceChangePercent: '0', quoteVolume: '0' },
            { symbol: 'USDCUSDT', lastPrice: 'NaN', priceChangePercent: '0', quoteVolume: '0' }
          ]),
          { status: 200 }
        );
      }) as typeof fetch,
      timeoutMs: 500
    });

    await svc.fetchMarketData(testTokens, true);
    assert.equal(svc.getOverallStatus(), 'OFFLINE');
    assert.match(svc.getLastError() || '', /no valid positive token prices/i);

    const ethData = svc.getCachedMarketData(ethToken.chainId, ethToken.address)!;
    assert.equal(ethData.priceUSD, null);
    assert.equal(ethData.isLive, false);
  });

  it('8. Hung provider ignoring AbortSignal settles cleanly via timeout lifecycle without stalling subsequent tests', async () => {
    const svc = new MarketDataService({
      fetchFn: (() => new Promise(() => {
        // Intentionally ignore init.signal to verify deterministic timeout settlement & cleanup
      })) as typeof fetch,
      timeoutMs: 40
    });

    const start = Date.now();
    await svc.fetchMarketData(testTokens, true);
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 1000, `Expected bounded timeout under 1000ms, took ${elapsed}ms`);
    assert.equal(svc.getOverallStatus(), 'OFFLINE');
    assert.match(svc.getLastError() || '', /timed out|TimeoutError/i);
    assert.equal(svc.getCachedMarketData(ethToken.chainId, ethToken.address)!.priceUSD, null);
  });
});
