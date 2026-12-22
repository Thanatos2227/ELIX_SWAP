/**
 * ELIS Protocol — Authoritative RPC Endpoint Health & Quorum Validator
 *
 * Pre-validates RPC endpoints via raw JSON-RPC before instantiating ethers providers.
 * Completely prevents ethers autodetection retry loops and unhandled 404 / connection errors.
 */

import { sanitizeRpcUrl, isSensitiveRpcQueryParam } from './rpcProvider.types';

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'com.au',
  'net.au',
  'org.au',
  'co.jp',
  'com.br',
  'co.in',
  'com.sg'
]);

export function isLoopbackRpcHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function isPlaceholderOrDemoRpcUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.includes('/v2/demo') ||
    lower.includes('your_api_key') ||
    lower.includes('your-api-key') ||
    lower.includes('replace_me') ||
    lower.includes('placeholder') ||
    lower.includes('example.com') ||
    lower.includes('example.org')
  );
}

export function hasEmbeddedUrlCredentials(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    if (parsed.username || parsed.password) {
      return true;
    }
    for (const key of parsed.searchParams.keys()) {
      if (isSensitiveRpcQueryParam(key)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function extractRegistrableDomain(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!clean) {
    return clean;
  }
  if (isLoopbackRpcHost(clean) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean) || clean.includes(':')) {
    return clean;
  }
  const parts = clean.split('.').filter(Boolean);
  if (parts.length <= 2) {
    return parts.join('.');
  }
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export interface EndpointHealthCheckResult {
  url: string;
  healthy: boolean;
  httpStatus: number | null;
  observedChainId: number | null;
  expectedChainId: number;
  blockNumber: number | null;
  blockTimestamp: number | null;
  latencyMs: number;
  reason?: string;
}

export interface SingleEndpointCheckOptions {
  allowLocalhostHttpForTest?: boolean;
}

export interface QuorumEvaluationOptions {
  minHealthyRequired?: number;
  allowSingleEndpointQuorum?: boolean;
  allowSharedOriginForLocalTest?: boolean;
  allowLocalhostHttpForTest?: boolean;
  endpointOperators?: Record<string, string>;
}

export interface QuorumEvaluationResult {
  networkName: string;
  expectedChainId: number;
  totalConfigured: number;
  uniqueEndpointsChecked: number;
  duplicateEndpointsRemoved: number;
  minHealthyRequired: number;
  healthyCount: number;
  unhealthyCount: number;
  quorumStatus: 'HEALTHY' | 'DEGRADED' | 'FAILED';
  quorumReason?: string;
  results: EndpointHealthCheckResult[];
  healthyEndpoints: string[];
}

export async function validateSingleRpcEndpoint(
  url: string,
  expectedChainId: number,
  timeoutMs = 4000,
  options: SingleEndpointCheckOptions = {}
): Promise<EndpointHealthCheckResult> {
  const startTime = Date.now();
  let safeUrl = sanitizeRpcUrl(url);
  try {
    const trimmedInput = typeof url === 'string' ? url.trim() : '';
    const preParsed = trimmedInput ? new URL(trimmedInput) : null;
    if (preParsed && preParsed.pathname === '/' && !trimmedInput.endsWith('/') && safeUrl.endsWith('/')) {
      safeUrl = safeUrl.slice(0, -1);
    }
  } catch {
    // Keep sanitizeRpcUrl fallback on malformed inputs
  }
  let httpStatus: number | null = null;

  let parsed: URL;
  try {
    if (!url || typeof url !== 'string' || url.trim() === '') {
      throw new Error('Empty RPC URL');
    }
    parsed = new URL(url.trim());
  } catch {
    return {
      url: safeUrl,
      healthy: false,
      httpStatus: null,
      observedChainId: null,
      expectedChainId,
      blockNumber: null,
      blockTimestamp: null,
      latencyMs: Date.now() - startTime,
      reason: 'Malformed RPC URL'
    };
  }

  if (hasEmbeddedUrlCredentials(url)) {
    return {
      url: safeUrl,
      healthy: false,
      httpStatus: null,
      observedChainId: null,
      expectedChainId,
      blockNumber: null,
      blockTimestamp: null,
      latencyMs: Date.now() - startTime,
      reason: 'RPC URL must not embed credentials or secret query parameters'
    };
  }

  if (isPlaceholderOrDemoRpcUrl(url)) {
    return {
      url: safeUrl,
      healthy: false,
      httpStatus: null,
      observedChainId: null,
      expectedChainId,
      blockNumber: null,
      blockTimestamp: null,
      latencyMs: Date.now() - startTime,
      reason: 'Demo or placeholder RPC endpoint URLs are rejected'
    };
  }

  const proto = parsed.protocol.toLowerCase();
  const isLoopback = isLoopbackRpcHost(parsed.hostname);
  const allowLocalHttp = options.allowLocalhostHttpForTest ?? true;
  if (proto !== 'https:' && proto !== 'wss:') {
    if (!(allowLocalHttp && isLoopback && (proto === 'http:' || proto === 'ws:'))) {
      return {
        url: safeUrl,
        healthy: false,
        httpStatus: null,
        observedChainId: null,
        expectedChainId,
        blockNumber: null,
        blockTimestamp: null,
        latencyMs: Date.now() - startTime,
        reason: `Insecure RPC transport "${parsed.protocol}": remote endpoints must use https:// or wss://`
      };
    }
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    // Step 1: Query eth_chainId
    const chainIdReq = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_chainId',
        params: []
      }),
      signal: controller.signal
    }).finally(() => clearTimeout(timeoutId));

    httpStatus = chainIdReq.status;

    if (!chainIdReq.ok) {
      return {
        url: safeUrl,
        healthy: false,
        httpStatus,
        observedChainId: null,
        expectedChainId,
        blockNumber: null,
        blockTimestamp: null,
        latencyMs: Date.now() - startTime,
        reason: `HTTP ${chainIdReq.status} ${chainIdReq.statusText || 'Error'}`
      };
    }

    const chainIdJson: any = await chainIdReq.json();
    if (!chainIdJson || chainIdJson.error || !chainIdJson.result) {
      return {
        url: safeUrl,
        healthy: false,
        httpStatus,
        observedChainId: null,
        expectedChainId,
        blockNumber: null,
        blockTimestamp: null,
        latencyMs: Date.now() - startTime,
        reason: chainIdJson?.error?.message || 'Malformed JSON-RPC response for eth_chainId'
      };
    }

    const observedChainId = typeof chainIdJson.result === 'string'
      ? parseInt(chainIdJson.result, 16)
      : Number(chainIdJson.result);

    if (observedChainId !== expectedChainId) {
      return {
        url: safeUrl,
        healthy: false,
        httpStatus,
        observedChainId,
        expectedChainId,
        blockNumber: null,
        blockTimestamp: null,
        latencyMs: Date.now() - startTime,
        reason: `Chain ID mismatch: observed ${observedChainId} != expected ${expectedChainId}`
      };
    }

    // Step 2: Query latest block for block number and timestamp
    const blockController = new AbortController();
    const blockTimeoutId = setTimeout(() => blockController.abort(), timeoutMs);

    const blockReq = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'eth_getBlockByNumber',
        params: ['latest', false]
      }),
      signal: blockController.signal
    }).finally(() => clearTimeout(blockTimeoutId));

    if (!blockReq.ok) {
      return {
        url: safeUrl,
        healthy: false,
        httpStatus: blockReq.status,
        observedChainId,
        expectedChainId,
        blockNumber: null,
        blockTimestamp: null,
        latencyMs: Date.now() - startTime,
        reason: `HTTP ${blockReq.status} fetching latest block`
      };
    }

    const blockJson: any = await blockReq.json();
    const block = blockJson?.result;

    if (!block || !block.number) {
      return {
        url: safeUrl,
        healthy: false,
        httpStatus,
        observedChainId,
        expectedChainId,
        blockNumber: null,
        blockTimestamp: null,
        latencyMs: Date.now() - startTime,
        reason: 'Missing or invalid block data from eth_getBlockByNumber'
      };
    }

    const blockNumber = parseInt(block.number, 16);
    const blockTimestamp = parseInt(block.timestamp, 16);

    return {
      url: safeUrl,
      healthy: true,
      httpStatus,
      observedChainId,
      expectedChainId,
      blockNumber,
      blockTimestamp,
      latencyMs: Date.now() - startTime
    };
  } catch (err: any) {
    const isTimeout = err.name === 'AbortError' || err.message?.includes('aborted');
    return {
      url: safeUrl,
      healthy: false,
      httpStatus,
      observedChainId: null,
      expectedChainId,
      blockNumber: null,
      blockTimestamp: null,
      latencyMs: Date.now() - startTime,
      reason: isTimeout ? `Request timed out after ${timeoutMs}ms` : (err.message || 'Connection failed')
    };
  }
}

export function normalizeEndpointKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const proto = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    const isDefaultPort =
      ((proto === 'https:' || proto === 'wss:') && parsed.port === '443') ||
      ((proto === 'http:' || proto === 'ws:') && parsed.port === '80');
    const portSuffix = parsed.port && !isDefaultPort ? `:${parsed.port}` : '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');

    const queryEntries = Array.from(parsed.searchParams.entries())
      .filter(([k]) => !isSensitiveRpcQueryParam(k))
      .sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)));

    const sortedParams = new URLSearchParams(queryEntries);
    const qs = sortedParams.toString();
    return `${proto}//${hostname}${portSuffix}${cleanPath}${qs ? `?${qs}` : ''}`;
  } catch {
    return url.trim().toLowerCase().replace(/\/+$/, '');
  }
}

export async function evaluateRpcQuorum(
  networkName: string,
  expectedChainId: number,
  endpoints: string[],
  timeoutMs = 4000,
  options: QuorumEvaluationOptions = {}
): Promise<QuorumEvaluationResult> {
  const minHealthyRequired = Math.max(1, options.minHealthyRequired ?? 2);
  const seenKeys = new Set<string>();
  const uniqueEndpoints: string[] = [];

  for (const rawUrl of endpoints) {
    if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim() === '') {
      continue;
    }
    const key = normalizeEndpointKey(rawUrl);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueEndpoints.push(rawUrl.trim());
    }
  }

  const duplicateEndpointsRemoved = endpoints.length - uniqueEndpoints.length;
  const checkPromises = uniqueEndpoints.map(url =>
    validateSingleRpcEndpoint(url, expectedChainId, timeoutMs, {
      allowLocalhostHttpForTest: options.allowLocalhostHttpForTest
    })
  );
  const results = await Promise.all(checkPromises);

  const healthyResults = results.filter(r => r.healthy);
  const healthyCount = healthyResults.length;
  const unhealthyCount = uniqueEndpoints.length - healthyCount;

  const healthyOrigins = new Set(
    healthyResults.map((r) => {
      try {
        const u = new URL(r.url);
        const explicitOperator =
          options.endpointOperators?.[r.url] ||
          options.endpointOperators?.[normalizeEndpointKey(r.url)];
        if (explicitOperator && explicitOperator.trim()) {
          return `op:${explicitOperator.trim().toLowerCase()}`;
        }
        const isLoopback = isLoopbackRpcHost(u.hostname);
        return isLoopback && !options.allowSharedOriginForLocalTest
          ? u.host.toLowerCase()
          : extractRegistrableDomain(u.hostname);
      } catch {
        return r.url.toLowerCase();
      }
    })
  );

  let quorumStatus: 'HEALTHY' | 'DEGRADED' | 'FAILED' = 'FAILED';
  let quorumReason: string | undefined;

  if (healthyCount === 0) {
    quorumStatus = 'FAILED';
    quorumReason = uniqueEndpoints.length === 0
      ? 'No valid unique RPC endpoints configured'
      : `0 of ${uniqueEndpoints.length} unique endpoints healthy`;
  } else if (
    (healthyCount >= minHealthyRequired && healthyOrigins.size >= minHealthyRequired) ||
    (options.allowSingleEndpointQuorum === true && uniqueEndpoints.length === 1 && healthyCount === 1)
  ) {
    quorumStatus = 'HEALTHY';
  } else {
    quorumStatus = 'DEGRADED';
    quorumReason = healthyCount < minHealthyRequired
      ? `Insufficient redundant quorum: ${healthyCount} healthy endpoint(s) < minimum ${minHealthyRequired}`
      : `Healthy endpoints share the same provider domain/origin (${healthyOrigins.size} unique origin(s) < ${minHealthyRequired})`;
  }

  return {
    networkName,
    expectedChainId,
    totalConfigured: endpoints.length,
    uniqueEndpointsChecked: uniqueEndpoints.length,
    duplicateEndpointsRemoved,
    minHealthyRequired,
    healthyCount,
    unhealthyCount,
    quorumStatus,
    quorumReason,
    results,
    healthyEndpoints: healthyResults.map(r => r.url)
  };
}
