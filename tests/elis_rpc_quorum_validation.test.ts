import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  validateSingleRpcEndpoint,
  evaluateRpcQuorum,
  validateTestnetRpcQuorumConfig,
  resolveEnvRpcEndpoints,
  enforceCuratedTestnetExecutionPolicy,
  normalizeEndpointKey,
  extractRegistrableDomain,
  CURATED_TESTNET_NETWORK_INVENTORY,
  ELIS_TESTNET_CHAINS
} from '../packages/chains/src';
import { KNOWN_TESTNET_CHAIN_IDENTITY, createEmptyTestnetManifest, isManifestReadyForExecution, validateTestnetDeploymentManifest, REQUIRED_ELIS_MANIFEST_CONTRACTS, PERMIT2_CANONICAL_ADDRESS, type TestnetDeploymentManifest, type CompanionSecurityContractRecord } from '../packages/contracts/src';
import { ethers } from 'ethers';
import { validateCrossRegistryTestnetConsistency } from '../scripts/validate-networks';

function createMockRpcServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ server: http.Server; url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as any;
      const url = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        url,
        close: () => new Promise((res) => server.close(() => res()))
      });
    });
  });
}

test('ELIS Protocol — RPC Quorum Validation & Error Handling Suite', async (t) => {
  await t.test('Test A — Healthy RPC returns HEALTHY status and block data', async () => {
    const mock = await createMockRpcServer((req, res) => {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        const json = JSON.parse(body);
        if (json.method === 'eth_chainId') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: '0xaa36a7' })); // 11155111
        } else if (json.method === 'eth_getBlockByNumber') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: { number: '0xb4b434', timestamp: '0x66fbf4a0' } }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: null }));
        }
      });
    });

    try {
      const result = await validateSingleRpcEndpoint(mock.url, 11155111);
      assert.equal(result.healthy, true);
      assert.equal(result.observedChainId, 11155111);
      assert.equal(result.blockNumber, 11842612);
      assert.equal(result.httpStatus, 200);
    } finally {
      await mock.close();
    }
  });

  await t.test('Test B — HTTP 404 is classified as UNHEALTHY without infinite retry', async () => {
    const mock = await createMockRpcServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404 Not Found');
    });

    try {
      const result = await validateSingleRpcEndpoint(mock.url, 11155111);
      assert.equal(result.healthy, false);
      assert.equal(result.httpStatus, 404);
      assert.ok(result.reason?.includes('404'));
      assert.equal(result.blockNumber, null);
    } finally {
      await mock.close();
    }
  });

  await t.test('Test C — Wrong chain ID is classified as UNHEALTHY', async () => {
    const mock = await createMockRpcServer((req, res) => {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        const json = JSON.parse(body);
        if (json.method === 'eth_chainId') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: '0x1' })); // Ethereum Mainnet (1) instead of 11155111
        }
      });
    });

    try {
      const result = await validateSingleRpcEndpoint(mock.url, 11155111);
      assert.equal(result.healthy, false);
      assert.equal(result.observedChainId, 1);
      assert.ok(result.reason?.includes('Chain ID mismatch'));
    } finally {
      await mock.close();
    }
  });

  await t.test('Test D — Malformed JSON-RPC is classified as UNHEALTHY', async () => {
    const mock = await createMockRpcServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"error": {"code": -32600, "message": "Invalid Request"}}');
    });

    try {
      const result = await validateSingleRpcEndpoint(mock.url, 11155111);
      assert.equal(result.healthy, false);
      assert.ok(result.reason?.includes('Invalid Request'));
    } finally {
      await mock.close();
    }
  });

  await t.test('Test E — One healthy + one failed provider produces DEGRADED quorum with healthy provider usable', async () => {
    const healthyMock = await createMockRpcServer((req, res) => {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        const json = JSON.parse(body);
        if (json.method === 'eth_chainId') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: '0xaa36a7' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: { number: '0x100', timestamp: '0x100' } }));
        }
      });
    });

    const failingMock = await createMockRpcServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Server Error');
    });

    try {
      const quorum = await evaluateRpcQuorum('Sepolia', 11155111, [healthyMock.url, failingMock.url]);
      assert.equal(quorum.healthyCount, 1);
      assert.equal(quorum.unhealthyCount, 1);
      assert.equal(quorum.quorumStatus, 'DEGRADED');
      assert.deepEqual(quorum.healthyEndpoints, [healthyMock.url]);
    } finally {
      await healthyMock.close();
      await failingMock.close();
    }
  });

  await t.test('Test F — All providers fail produces FAILED quorum', async () => {
    const fail1 = await createMockRpcServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });
    const fail2 = await createMockRpcServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Service Unavailable');
    });

    try {
      const quorum = await evaluateRpcQuorum('Sepolia', 11155111, [fail1.url, fail2.url]);
      assert.equal(quorum.healthyCount, 0);
      assert.equal(quorum.unhealthyCount, 2);
      assert.equal(quorum.quorumStatus, 'FAILED');
      assert.deepEqual(quorum.healthyEndpoints, []);
    } finally {
      await fail1.close();
      await fail2.close();
    }
  });

  await t.test('Test G — Duplicate URLs and single-endpoint pools cannot falsely claim HEALTHY quorum', async () => {
    const healthyMock = await createMockRpcServer((req, res) => {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        const json = JSON.parse(body);
        if (json.method === 'eth_chainId') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: '0x66eee' })); // 421614 Arbitrum Sepolia
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: { number: '0x200', timestamp: '0x66fbf4a0' } }));
        }
      });
    });

    try {
      const single = await evaluateRpcQuorum('Arbitrum Sepolia', 421614, [healthyMock.url]);
      assert.equal(single.healthyCount, 1);
      assert.equal(single.quorumStatus, 'DEGRADED');
      assert.match(single.quorumReason || '', /Insufficient redundant quorum/);

      const duplicated = await evaluateRpcQuorum('Arbitrum Sepolia', 421614, [healthyMock.url, `${healthyMock.url}/`]);
      assert.equal(duplicated.uniqueEndpointsChecked, 1);
      assert.equal(duplicated.duplicateEndpointsRemoved, 1);
      assert.equal(duplicated.healthyCount, 1);
      assert.equal(duplicated.quorumStatus, 'DEGRADED');
    } finally {
      await healthyMock.close();
    }
  });

  await t.test('Test H — Curated quorum policy rejects duplicate/demo/secret-bearing/mainnet-confused/shared-broadcast configs', () => {
    // 1. Valid independent HTTPS read quorum + isolated broadcast provider
    const valid = validateTestnetRpcQuorumConfig({
      networkId: 'sepolia',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      timeoutMs: 5000,
      maxReadRetries: 3,
      broadcastRetriesAllowed: 0,
      requireIsolatedBroadcastProvider: true,
      endpoints: [
        { url: 'https://rpc.op-a-provider.invalid/sepolia', operatorId: 'op-a', role: 'READ_ONLY' },
        { url: 'https://rpc.op-b-provider.invalid/sepolia', operatorId: 'op-b', role: 'READ_ONLY' },
        { url: 'https://rpc.broadcast-provider.invalid/sepolia', operatorId: 'op-c', role: 'BROADCAST' }
      ]
    });
    assert.equal(valid.valid, true);
    assert.equal(valid.uniqueReadEndpointCount, 2);
    assert.equal(valid.independentReadOperators, 2);
    assert.equal(valid.uniqueBroadcastEndpointCount, 1);

    // 2. Same operator, demo URL, embedded query token, and overlapping broadcast URL fail closed
    const bad = validateTestnetRpcQuorumConfig({
      networkId: 'ethereum',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      timeoutMs: 25000,
      maxReadRetries: 5,
      broadcastRetriesAllowed: 1,
      requireIsolatedBroadcastProvider: true,
      endpoints: [
        { url: 'https://rpc.example.com/v2/demo?apikey=secretval', operatorId: 'shared-op', role: 'READ_ONLY' },
        { url: 'https://rpc.example.com/v2/demo?apikey=secretval', operatorId: 'shared-op', role: 'READ_ONLY' }
      ]
    });
    assert.equal(bad.valid, false);
    const codes = new Set(bad.violations.map(v => v.code));
    assert.ok(codes.has('MAINNET_MIXUP'));
    assert.ok(codes.has('TIMEOUT_OUT_OF_BOUNDS'));
    assert.ok(codes.has('RETRY_BOUND_EXCEEDED'));
    assert.ok(codes.has('BROADCAST_RETRY_PROHIBITED'));
    assert.ok(codes.has('DEMO_OR_PLACEHOLDER_ENDPOINT'));
    assert.ok(codes.has('EMBEDDED_URL_CREDENTIALS'));
    assert.ok(codes.has('DUPLICATE_RPC_ENDPOINT'));
    assert.ok(codes.has('INSUFFICIENT_QUORUM_ENDPOINTS'));
    assert.ok(codes.has('MISSING_ISOLATED_BROADCAST_PROVIDER'));
    // Must redact secret query param in diagnostics
    assert.ok(bad.violations.every(v => !(v.sanitizedTarget || '').includes('secretval')));
  });

  await t.test('Test I — Curated inventory records non-ready status honestly and resolves env bindings without secret defaults', () => {
    for (const key of ['sepolia', 'arbitrum_sepolia', 'base_sepolia', 'optimism_sepolia', 'polygon_amoy', 'solana_devnet']) {
      const entry = CURATED_TESTNET_NETWORK_INVENTORY[key];
      assert.ok(entry, `Inventory entry ${key} must exist`);
      assert.equal(entry.eligibleForControlledTesting, false, `${key} must remain ineligible without live verification and deployment`);
    }
    const resolved = resolveEnvRpcEndpoints('sepolia', {
      ELIS_RPC_SEPOLIA_PRIMARY: 'https://primary.test.invalid',
      ELIS_RPC_SEPOLIA_SECONDARY: 'https://secondary.test.invalid'
    });
    assert.deepEqual(resolved.readOnlyUrls, ['https://primary.test.invalid', 'https://secondary.test.invalid']);
    assert.deepEqual(resolved.broadcastUrls, []);
    assert.deepEqual(resolved.missingEnvVars, ['ELIS_RPC_SEPOLIA_BROADCAST']);
  });

  await t.test('Test J — Task 140 L-139-3: validateSingleRpcEndpoint rejects remote HTTP, embedded credentials, and demo URLs while sanitizing outputs', async () => {
    const httpRes = await validateSingleRpcEndpoint('http://remote-rpc.provider-a.invalid/sepolia', 11155111, 500);
    assert.equal(httpRes.healthy, false);
    assert.match(httpRes.reason || '', /Insecure RPC transport/i);

    const credRes = await validateSingleRpcEndpoint('https://user:supersecret@rpc.provider-a.invalid/v1?apikey=my_leaked_key', 11155111, 500);
    assert.equal(credRes.healthy, false);
    assert.match(credRes.reason || '', /credentials/i);
    assert.ok(!credRes.url.includes('supersecret'));
    assert.ok(!credRes.url.includes('my_leaked_key'));

    const demoRes = await validateSingleRpcEndpoint('https://eth-sepolia.g.alchemy.com/v2/demo', 11155111, 500);
    assert.equal(demoRes.healthy, false);
    assert.match(demoRes.reason || '', /Demo or placeholder/i);
  });

  await t.test('Test K — Task 140 L-139-3: Endpoint normalization preserves non-credential query params while stripping default ports and trailing slashes', () => {
    const k1 = normalizeEndpointKey('HTTPS://RPC.Provider.Invalid:443/v1///?b=2&a=1');
    const k2 = normalizeEndpointKey('https://rpc.provider.invalid/v1?a=1&b=2');
    const k3 = normalizeEndpointKey('https://rpc.provider.invalid/v1?a=1&b=3');
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
    assert.equal(extractRegistrableDomain('node-a.vendor-cloud.invalid'), 'vendor-cloud.invalid');
    assert.equal(extractRegistrableDomain('node-b.vendor-cloud.invalid'), 'vendor-cloud.invalid');
  });

  await t.test('Test L — Task 140 L-139-3: Subdomain operator spoof & omitted operatorId / default requireIsolatedBroadcast fail closed', () => {
    const missingOps = validateTestnetRpcQuorumConfig({
      networkId: 'sepolia',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      endpoints: [
        { url: 'https://sub1.vendor-alpha.invalid/rpc', role: 'READ_ONLY' },
        { url: 'https://sub2.vendor-alpha.invalid/rpc', role: 'READ_ONLY' }
      ]
    });
    assert.equal(missingOps.valid, false);
    const missingCodes = new Set(missingOps.violations.map(v => v.code));
    assert.ok(missingCodes.has('MISSING_OPERATOR_IDENTITY'));
    assert.ok(missingCodes.has('SHARED_PROVIDER_DOMAIN'));
    // requireIsolatedBroadcastProvider now defaults to true
    assert.ok(missingCodes.has('MISSING_ISOLATED_BROADCAST_PROVIDER'));

    const unapprovedSubdomainLabels = validateTestnetRpcQuorumConfig({
      networkId: 'sepolia',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      endpoints: [
        { url: 'https://east.vendor-alpha.invalid/rpc', operatorId: 'custom-unapproved-1', role: 'READ_ONLY' },
        { url: 'https://west.vendor-alpha.invalid/rpc', operatorId: 'custom-unapproved-2', role: 'READ_ONLY' },
        { url: 'https://broadcast.vendor-beta.invalid/rpc', operatorId: 'op-broadcast', role: 'BROADCAST' }
      ]
    });
    assert.equal(unapprovedSubdomainLabels.valid, false);
    assert.ok(unapprovedSubdomainLabels.violations.some(v => v.code === 'SHARED_PROVIDER_DOMAIN'));

    const approvedMultiTenant = validateTestnetRpcQuorumConfig({
      networkId: 'sepolia',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      approvedSharedDomainOperators: ['op-gateway-1', 'op-gateway-2'],
      endpoints: [
        { url: 'https://east.vendor-alpha.invalid/rpc', operatorId: 'op-gateway-1', role: 'READ_ONLY' },
        { url: 'https://west.vendor-alpha.invalid/rpc', operatorId: 'op-gateway-2', role: 'READ_ONLY' },
        { url: 'https://broadcast.vendor-beta.invalid/rpc', operatorId: 'op-broadcast', role: 'BROADCAST' }
      ]
    });
    assert.equal(approvedMultiTenant.valid, true, JSON.stringify(approvedMultiTenant.violations));
  });

  await t.test('Test M — Task 140 L-139-3: Cross-registry consistency detects mismatches, legacy demo URLs, and Solana NOT_ONBOARDED tampering', () => {
    const emptyManifests = new Map<number, TestnetDeploymentManifest>();
    for (const [idStr, meta] of Object.entries(KNOWN_TESTNET_CHAIN_IDENTITY)) {
      emptyManifests.set(Number(idStr), createEmptyTestnetManifest({
        networkId: meta.networkId,
        chainId: Number(idStr),
        requiredDependencies: {}
      }));
    }
    const solanaTampered = structuredClone(CURATED_TESTNET_NETWORK_INVENTORY);
    solanaTampered.solana_devnet.eligibleForControlledTesting = true;
    const issues = validateCrossRegistryTestnetConsistency({
      authoritativeNetworks: [],
      legacyTestnetChains: {
        ...ELIS_TESTNET_CHAINS,
        bad_net: {
          id: 'bad_net',
          chainId: 1, // Mainnet chainId mixed into ELIS_TESTNET_CHAINS
          rpcEndpoints: [{ url: 'https://solana-mainnet.g.alchemy.com/v2/demo' }]
        }
      },
      curatedInventory: solanaTampered,
      manifestsByChainId: emptyManifests
    });
    assert.ok(issues.some(i => i.issue.includes('NOT_ONBOARDED')));
    assert.ok(issues.some(i => i.issue.includes('non-testnet/mainnet identity')));
    assert.ok(issues.some(i => i.issue.includes('demo placeholder')));
    assert.ok(issues.some(i => i.issue.includes('missing from ELIS_AUTHORITATIVE_NETWORKS')));

    // Task 155 L-154-2: Static RPC URL divergence between ELIS_AUTHORITATIVE_NETWORKS and ELIS_TESTNET_CHAINS fails validation
    const divergentIssues = validateCrossRegistryTestnetConsistency({
      authoritativeNetworks: [
        {
          networkId: 'polygon_amoy',
          family: 'EVM',
          environment: 'TESTNET',
          isTestnet: true,
          numericChainId: 80002,
          status: 'TESTNET_ONLY',
          rpcEndpoints: [{ url: 'https://rpc-amoy.polygon.technology', endpointClass: 'PUBLIC', broadcastCapability: false }]
        }
      ],
      legacyTestnetChains: {
        ...ELIS_TESTNET_CHAINS,
        polygon_amoy: {
          ...ELIS_TESTNET_CHAINS.polygon_amoy,
          rpcEndpoints: [{ url: 'https://polygon-amoy-bor-rpc.publicnode.com' }]
        }
      },
      curatedInventory: CURATED_TESTNET_NETWORK_INVENTORY,
      manifestsByChainId: emptyManifests
    });
    assert.ok(divergentIssues.some(i => i.networkKey === 'polygon_amoy' && i.issue.includes('Static RPC URL divergence')));
  });

  await t.test('Test N — Task 142 L-141-1: Generic operator bypass, conflicting vendor metadata, same-vendor subdomains, and unapproved operators fail closed', () => {
    const manifestHelpers = { validateTestnetDeploymentManifest, isManifestReadyForExecution };
    const buildSepoliaVerifiedManifest = (): TestnetDeploymentManifest => {
      const m = createEmptyTestnetManifest({ networkId: 'sepolia', chainId: 11155111, requiredDependencies: {} });
      m.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
      m.deploymentTimestamp = '2026-12-09T00:00:00.000Z';
      m.verificationStatus = 'VERIFIED';
      m.evidenceReferences = [`https://sepolia.etherscan.io/tx/0x${'1b'.repeat(32)}`];
      const gov = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
      m.ownershipGovernance = {
        expectedGovernanceAddress: gov,
        observedGovernanceOwner: gov,
        pendingGovernanceAddress: null,
        emergencyPauseGuardian: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
        ownershipVerified: true,
        ownershipEvidenceRef: `eth_call:owner()==${gov}`
      };
      REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
        const digest = ethers.keccak256(ethers.toUtf8Bytes(`quorum-test-${spec.key}-${idx}`));
        const addr = ethers.getAddress('0x' + digest.slice(2, 42));
        m.contracts[spec.key] = {
          contractName: spec.contractName,
          address: addr,
          deploymentTxHash: ethers.keccak256(ethers.toUtf8Bytes(`quorum-tx-${spec.key}-${idx}`)),
          deploymentBlockNumber: 7100000 + idx,
          runtimeBytecodeHash: ethers.keccak256('0x6080604052'),
          verificationStatus: 'VERIFIED',
          evidenceReferences: [`https://sepolia.etherscan.io/address/${addr}#code`]
        };
      });
      return m;
    };

    const verifiedManifest = buildSepoliaVerifiedManifest();

    // 1. Same vendor subdomains resolved from env MUST fail closed (no generic operator-managed-primary bypass)
    const sameVendorEnv = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: verifiedManifest,
      manifestValidator: manifestHelpers,
      env: {
        ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
        ELIS_RPC_SEPOLIA_SECONDARY: 'https://eth-sepolia-2.g.alchemy.com/v2/b',
        ELIS_RPC_SEPOLIA_BROADCAST: 'https://sepolia.infura.io/v3/c'
      }
    });
    assert.equal(sameVendorEnv.allowed, false);
    const sameVendorCodes = new Set(sameVendorEnv.violations.map(v => v.code));
    assert.ok(sameVendorCodes.has('MISSING_OPERATOR_IDENTITY'));
    assert.ok(sameVendorCodes.has('SHARED_PROVIDER_DOMAIN'));

    // 2. Caller supplying generic placeholder IDs to bypass approved registry fails closed
    const genericBypass = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: verifiedManifest,
      manifestValidator: manifestHelpers,
      operatorIds: {
        primaryRead: 'operator-managed-primary',
        secondaryRead: 'operator-managed-secondary',
        broadcast: 'operator-managed-broadcast'
      },
      env: {
        ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
        ELIS_RPC_SEPOLIA_SECONDARY: 'https://eth-sepolia-2.g.alchemy.com/v2/b',
        ELIS_RPC_SEPOLIA_BROADCAST: 'https://sepolia.infura.io/v3/c'
      }
    });
    assert.equal(genericBypass.allowed, false);
    assert.ok(genericBypass.violations.some(v => v.code === 'GENERIC_OPERATOR_IDENTITY_REJECTED'));

    // 3. Conflicting operator metadata & same vendor with two different claimed IDs fail closed
    const conflicting = validateTestnetRpcQuorumConfig({
      networkId: 'sepolia',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      requireApprovedOperators: true,
      approvedSharedDomainOperators: ['alchemy', 'infura'],
      endpoints: [
        { url: 'https://eth-sepolia.g.alchemy.com/v2/a', operatorId: 'alchemy', role: 'READ_ONLY' },
        { url: 'https://arb-sepolia.g.alchemy.com/v2/b', operatorId: 'infura', role: 'READ_ONLY' },
        { url: 'https://sepolia.quiknode.pro/c', operatorId: 'quicknode', role: 'BROADCAST' }
      ]
    });
    assert.equal(conflicting.valid, false);
    const conflictCodes = new Set(conflicting.violations.map(v => v.code));
    assert.ok(conflictCodes.has('CONFLICTING_OPERATOR_METADATA'));
    assert.ok(conflictCodes.has('SHARED_PROVIDER_DOMAIN'));

    // 4. Unapproved arbitrary operator ID fails closed when requireApprovedOperators=true
    const unapproved = validateTestnetRpcQuorumConfig({
      networkId: 'sepolia',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      requireApprovedOperators: true,
      endpoints: [
        { url: 'https://rpc1.unknown-node.invalid/v1', operatorId: 'unregistered-op-1', role: 'READ_ONLY' },
        { url: 'https://rpc2.other-node.invalid/v1', operatorId: 'unregistered-op-2', role: 'READ_ONLY' },
        { url: 'https://rpc3.third-node.invalid/v1', operatorId: 'unregistered-op-3', role: 'BROADCAST' }
      ]
    });
    assert.equal(unapproved.valid, false);
    assert.ok(unapproved.violations.some(v => v.code === 'UNAPPROVED_OPERATOR_IDENTITY'));

    // 5. Distinct approved operators matching vendor domains pass RPC & operator checks cleanly (PREFLIGHT allowed=true; LIVE_TESTNET still fails closed on unverified Sepolia Permit2 dependency)
    const approvedRpcCheck = validateTestnetRpcQuorumConfig({
      networkId: 'sepolia',
      environment: 'TESTNET',
      expectedChainId: 11155111,
      requireApprovedOperators: true,
      endpoints: [
        { url: 'https://eth-sepolia.g.alchemy.com/v2/a', operatorId: 'alchemy', role: 'READ_ONLY' },
        { url: 'https://sepolia.infura.io/v3/b', operatorId: 'infura', role: 'READ_ONLY' },
        { url: 'https://sepolia.quiknode.pro/c', operatorId: 'quicknode', role: 'BROADCAST' }
      ]
    });
    assert.equal(approvedRpcCheck.valid, true, JSON.stringify(approvedRpcCheck.violations));

    const approvedPreflightOk = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'PREFLIGHT',
      manifest: verifiedManifest,
      manifestValidator: manifestHelpers,
      env: {
        ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
        ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy',
        ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.infura.io/v3/b',
        ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'infura',
        ELIS_RPC_SEPOLIA_BROADCAST: 'https://sepolia.quiknode.pro/c',
        ELIS_RPC_SEPOLIA_BROADCAST_OPERATOR: 'quicknode'
      }
    });
    assert.equal(approvedPreflightOk.allowed, true, JSON.stringify(approvedPreflightOk.violations));
    assert.equal(approvedPreflightOk.broadcastEligible, false);

    // LIVE_TESTNET fails closed when self-attested manifest lacks bound ON_CHAIN_RPC_VERIFIED evidence, zero RPC operator violations
    const approvedLiveMissingEvidence = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: verifiedManifest,
      manifestValidator: manifestHelpers,
      env: {
        ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
        ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy',
        ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.infura.io/v3/b',
        ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'infura',
        ELIS_RPC_SEPOLIA_BROADCAST: 'https://sepolia.quiknode.pro/c',
        ELIS_RPC_SEPOLIA_BROADCAST_OPERATOR: 'quicknode'
      }
    });
    assert.equal(approvedLiveMissingEvidence.allowed, false);
    assert.ok(approvedLiveMissingEvidence.violations.some(v => v.code === 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED'));
    assert.equal(approvedLiveMissingEvidence.violations.some(v => v.code === 'UNAPPROVED_OPERATOR_IDENTITY' || v.code === 'GENERIC_OPERATOR_IDENTITY_REJECTED' || v.code === 'SHARED_PROVIDER_DOMAIN'), false);
  });

  await t.test('Test O — Task 142 L-141-1: READ_ONLY / PREFLIGHT URL validation and manifest input contract fail closed', () => {
    const manifestHelpers = { validateTestnetDeploymentManifest, isManifestReadyForExecution };
    // READ_ONLY / PREFLIGHT must reject http://, embedded credentials, demo URLs, duplicates, and insufficient preflight quorum
    const readHttp = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'READ_ONLY',
      manifestValidator: manifestHelpers,
      env: {
        ELIS_RPC_SEPOLIA_PRIMARY: 'http://insecure.provider-a.invalid/rpc'
      }
    });
    assert.equal(readHttp.allowed, false);
    assert.ok(readHttp.violations.some(v => v.code === 'INSECURE_RPC_TRANSPORT'));

    const preflightCredAndDemo = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'PREFLIGHT',
      manifestValidator: manifestHelpers,
      env: {
        ELIS_RPC_SEPOLIA_PRIMARY: 'https://user:passsecret@rpc.example.com/v2/demo?token=tokval',
        ELIS_RPC_SEPOLIA_SECONDARY: 'https://user:passsecret@rpc.example.com/v2/demo?token=tokval'
      }
    });
    assert.equal(preflightCredAndDemo.allowed, false);
    const pCodes = new Set(preflightCredAndDemo.violations.map(v => v.code));
    assert.ok(pCodes.has('DEMO_OR_PLACEHOLDER_ENDPOINT'));
    assert.ok(pCodes.has('EMBEDDED_URL_CREDENTIALS'));
    assert.ok(pCodes.has('DUPLICATE_RPC_ENDPOINT'));
    assert.equal(preflightCredAndDemo.broadcastEligible, false);

    // PREFLIGHT with only 1 endpoint fails quorum count
    const preflightSingle = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'PREFLIGHT',
      manifestValidator: manifestHelpers,
      env: {
        ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
        ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy'
      }
    });
    assert.equal(preflightSingle.allowed, false);
    assert.ok(preflightSingle.violations.some(v => v.code === 'INSUFFICIENT_QUORUM_ENDPOINTS'));

    // LIVE_TESTNET manifest contract: cannot disable via requireManifestReadyForBroadcast=false, rejects NOT_DEPLOYED, wrong chain manifest, and non-INDEPENDENTLY_VERIFIED evidence
    const cleanEnv = {
      ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
      ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy',
      ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.infura.io/v3/b',
      ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'infura',
      ELIS_RPC_SEPOLIA_BROADCAST: 'https://sepolia.quiknode.pro/c',
      ELIS_RPC_SEPOLIA_BROADCAST_OPERATOR: 'quicknode'
    };

    const disabledFlag = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      requireManifestReadyForBroadcast: false,
      manifestValidator: manifestHelpers,
      env: cleanEnv
    });
    assert.equal(disabledFlag.allowed, false);
    assert.ok(disabledFlag.violations.some(v => v.code === 'MANIFEST_POLICY_CANNOT_BE_DISABLED'));
    assert.ok(disabledFlag.violations.some(v => v.code === 'MISSING_DEPLOYMENT_MANIFEST'));

    const notDeployedManifest = createEmptyTestnetManifest({ networkId: 'sepolia', chainId: 11155111, requiredDependencies: {} });
    const rejectedNotDeployed = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: notDeployedManifest,
      manifestValidator: manifestHelpers,
      env: cleanEnv
    });
    assert.equal(rejectedNotDeployed.allowed, false);
    assert.ok(rejectedNotDeployed.violations.some(v => v.code === 'MANIFEST_NOT_READY_FOR_EXECUTION'));

    // Same NOT_DEPLOYED manifest remains usable for READ_ONLY documentation/inventory inspection without broadcast
    const readInventoryOk = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'READ_ONLY',
      manifest: notDeployedManifest,
      manifestValidator: manifestHelpers
    });
    assert.equal(readInventoryOk.allowed, true, JSON.stringify(readInventoryOk.violations));
    assert.equal(readInventoryOk.broadcastEligible, false);
    assert.equal(readInventoryOk.manifestReady, false);

    // Wrong network manifest rejected for Sepolia
    const arbManifest = createEmptyTestnetManifest({ networkId: 'arbitrum_sepolia', chainId: 421614, requiredDependencies: {} });
    arbManifest.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
    arbManifest.deploymentTimestamp = '2026-12-09T00:00:00.000Z';
    arbManifest.verificationStatus = 'VERIFIED';
    arbManifest.evidenceReferences = [`https://sepolia.arbiscan.io/tx/0x${'2c'.repeat(32)}`];
    const gov = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
    arbManifest.ownershipGovernance = {
      expectedGovernanceAddress: gov,
      observedGovernanceOwner: gov,
      pendingGovernanceAddress: null,
      emergencyPauseGuardian: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
      ownershipVerified: true,
      ownershipEvidenceRef: `eth_call:owner()==${gov}`
    };
    REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
      const digest = ethers.keccak256(ethers.toUtf8Bytes(`arb-test-${spec.key}-${idx}`));
      const addr = ethers.getAddress('0x' + digest.slice(2, 42));
      arbManifest.contracts[spec.key] = {
        contractName: spec.contractName,
        address: addr,
        deploymentTxHash: ethers.keccak256(ethers.toUtf8Bytes(`arb-tx-${spec.key}-${idx}`)),
        deploymentBlockNumber: 7100000 + idx,
        runtimeBytecodeHash: ethers.keccak256('0x6080604052'),
        verificationStatus: 'VERIFIED',
        evidenceReferences: [`https://sepolia.arbiscan.io/address/${addr}#code`]
      };
    });
    const wrongNetRes = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: arbManifest,
      manifestValidator: manifestHelpers,
      env: cleanEnv
    });
    assert.equal(wrongNetRes.allowed, false);
    assert.ok(wrongNetRes.violations.some(v => v.code === 'MANIFEST_NETWORK_MISMATCH'));

    // DECLARATION_ONLY / PARTIALLY_VERIFIED evidence rejected when independent verification is required
    const partialRes = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: { ...arbManifest, networkId: 'sepolia', chainId: 11155111, networkIdentityKey: 'EVM:eip155:11155111' },
      onChainEvidence: { verificationLevel: 'PARTIALLY_VERIFIED', verified: false },
      requireIndependentOnChainVerification: true,
      manifestValidator: manifestHelpers,
      env: cleanEnv
    });
    assert.equal(partialRes.allowed, false);
    assert.ok(partialRes.violations.some(v => v.code === 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED'));

    // Task 144 OBS-143-1: LIVE_TESTNET invokes validateTestnetDeploymentManifest explicitly even if readiness stub returns true
    const schemaRejectedRes = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: { unexpected: true },
      manifestValidator: {
        validateTestnetDeploymentManifest,
        isManifestReadyForExecution: () => ({ ready: true })
      },
      env: cleanEnv
    });
    assert.equal(schemaRejectedRes.allowed, false);
    assert.ok(schemaRejectedRes.violations.some(v => v.code === 'INVALID_DEPLOYMENT_MANIFEST'));
  });

  await t.test('Test P — Task 142 INFO-141-1: evaluateRpcQuorum classifies shared-provider domain / same-operator pool as DEGRADED', async () => {
    const mkServer = () => createMockRpcServer((req, res) => {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        const json = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (json.method === 'eth_chainId') {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: '0xaa36a7' }));
        } else {
          res.end(JSON.stringify({ jsonrpc: '2.0', id: json.id, result: { number: '0x100', timestamp: '0x100' } }));
        }
      });
    });
    const s1 = await mkServer();
    const s2 = await mkServer();
    try {
      const degradedSharedVendor = await evaluateRpcQuorum('Sepolia', 11155111, [s1.url, s2.url], 1000, {
        endpointOperators: {
          [s1.url]: 'shared-vendor',
          [s2.url]: 'shared-vendor'
        }
      });
      assert.equal(degradedSharedVendor.healthyCount, 2);
      assert.equal(degradedSharedVendor.quorumStatus, 'DEGRADED');
      assert.match(degradedSharedVendor.quorumReason || '', /same provider domain\/origin/);
    } finally {
      await s1.close();
      await s2.close();
    }
  });

  await t.test('Test Q — Task 146 INF-145-2: Authoritative @elis/contracts validator cannot be bypassed by custom overrides or missing module resolution', () => {
    const cleanEnv = {
      ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
      ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy',
      ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.infura.io/v3/b',
      ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'infura',
      ELIS_RPC_SEPOLIA_BROADCAST: 'https://sepolia.quiknode.pro/c',
      ELIS_RPC_SEPOLIA_BROADCAST_OPERATOR: 'quicknode'
    };
    const buildValidSepoliaManifest = (): TestnetDeploymentManifest => {
      const m = createEmptyTestnetManifest({ networkId: 'sepolia', chainId: 11155111, requiredDependencies: {} });
      m.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
      m.deploymentTimestamp = '2026-12-09T00:00:00.000Z';
      m.verificationStatus = 'VERIFIED';
      m.evidenceReferences = [`https://sepolia.etherscan.io/tx/0x${'3d'.repeat(32)}`];
      const gov = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
      m.ownershipGovernance = {
        expectedGovernanceAddress: gov,
        observedGovernanceOwner: gov,
        pendingGovernanceAddress: null,
        emergencyPauseGuardian: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
        ownershipVerified: true,
        ownershipEvidenceRef: `eth_call:owner()==${gov}`
      };
      REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
        const digest = ethers.keccak256(ethers.toUtf8Bytes(`inf1452-${spec.key}-${idx}`));
        const addr = ethers.getAddress('0x' + digest.slice(2, 42));
        m.contracts[spec.key] = {
          contractName: spec.contractName,
          address: addr,
          deploymentTxHash: ethers.keccak256(ethers.toUtf8Bytes(`inf1452-tx-${spec.key}-${idx}`)),
          deploymentBlockNumber: 7200000 + idx,
          runtimeBytecodeHash: ethers.keccak256('0x6080604052'),
          verificationStatus: 'VERIFIED',
          evidenceReferences: [`https://sepolia.etherscan.io/address/${addr}#code`]
        };
      });
      return m;
    };
    const permissiveCustomValidator = {
      validateTestnetDeploymentManifest: () => ({ valid: true, violations: [] }),
      isManifestReadyForExecution: () => ({ ready: true })
    };

    // 1. Custom validator reports ready for an INVALID manifest -> blocked with NON_AUTHORITATIVE + INVALID_DEPLOYMENT_MANIFEST
    const customInvalid = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: { unexpected: true },
      manifestValidator: permissiveCustomValidator,
      env: cleanEnv
    });
    assert.equal(customInvalid.allowed, false);
    assert.equal(customInvalid.broadcastEligible, false);
    assert.ok(customInvalid.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED'));
    assert.ok(customInvalid.violations.some(v => v.code === 'INVALID_DEPLOYMENT_MANIFEST'));

    // 2. Custom validator reports ready for a NOT_DEPLOYED manifest -> blocked with NON_AUTHORITATIVE + MANIFEST_NOT_READY_FOR_EXECUTION
    const notDeployed = createEmptyTestnetManifest({ networkId: 'sepolia', chainId: 11155111, requiredDependencies: {} });
    const customNotDeployed = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: notDeployed,
      manifestValidator: permissiveCustomValidator,
      env: cleanEnv
    });
    assert.equal(customNotDeployed.allowed, false);
    assert.equal(customNotDeployed.broadcastEligible, false);
    assert.ok(customNotDeployed.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED'));
    assert.ok(customNotDeployed.violations.some(v => v.code === 'MANIFEST_NOT_READY_FOR_EXECUTION'));

    // 3. Custom validator attempts to accept DECLARATION_ONLY evidence -> fails closed
    const validSepolia = buildValidSepoliaManifest();
    const customDeclOnly = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: validSepolia,
      onChainEvidence: { verificationLevel: 'DECLARATION_ONLY', verified: false },
      requireIndependentOnChainVerification: true,
      manifestValidator: permissiveCustomValidator,
      env: cleanEnv
    });
    assert.equal(customDeclOnly.allowed, false);
    assert.equal(customDeclOnly.broadcastEligible, false);
    assert.ok(customDeclOnly.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED'));
    assert.ok(customDeclOnly.violations.some(v => v.code === 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED'));

    // 4. Production caller attempts to supply a custom validator even with valid populated manifest + INDEPENDENTLY_VERIFIED evidence -> rejected
    const customValidRejected = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: validSepolia,
      onChainEvidence: { verificationLevel: 'INDEPENDENTLY_VERIFIED', verified: true },
      requireIndependentOnChainVerification: true,
      manifestValidator: permissiveCustomValidator,
      env: cleanEnv
    });
    assert.equal(customValidRejected.allowed, false);
    assert.equal(customValidRejected.broadcastEligible, false);
    assert.ok(customValidRejected.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED'));

    // 5. Authoritative manifest + bound 12-contract ON_CHAIN_RPC_VERIFIED evidence clears validator/evidence gates cleanly while Sepolia still fails strictly on UNSUPPORTED_PERMIT2_CHAIN
    const buildBoundSepoliaFixture = (m: TestnetDeploymentManifest) => {
      m.requiredDependencies = {
        weth: { dependencyName: 'WETH', address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:sepolia', bytecodeVerified: true },
        usdc: { dependencyName: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:sepolia', bytecodeVerified: true },
        acrossV3SpokePool: { dependencyName: 'Across', address: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662', requiredForExecution: true, sourceConfigRef: 'protocols/across.ts', bytecodeVerified: true },
        permit2: { dependencyName: 'Permit2', address: PERMIT2_CANONICAL_ADDRESS, requiredForExecution: true, sourceConfigRef: 'protocols/permit2.ts', bytecodeVerified: true }
      };
      const checkedAtIso = new Date().toISOString();
      const govTargets = new Set(['treasury', 'feeController', 'v1Factory', 'v2Factory', 'v3Factory', 'unifiedRouter', 'crossChainRouter']);
      const contractChecks: Record<string, any> = {};
      for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
        const rec = m.contracts[spec.key];
        contractChecks[spec.key] = {
          address: rec.address,
          bytecodePresent: true,
          runtimeHashMatched: true,
          receiptConfirmed: true,
          contractAddressMatched: true,
          governanceOwnerMatched: govTargets.has(spec.key) ? true : null
        };
      }
      const dependencyChecks: Record<string, any> = {};
      for (const [k, d] of Object.entries(m.requiredDependencies)) {
        dependencyChecks[k] = { address: d.address, bytecodePresent: true };
      }
      const companion: CompanionSecurityContractRecord = {
        contractName: 'ElisCircuitBreaker',
        chainId: 11155111,
        address: '0x9999000000000000000000000000000000000099',
        deploymentTxHash: `0x${'4e'.repeat(32)}`,
        deploymentBlockNumber: 7200099,
        runtimeBytecodeHash: ethers.keccak256('0x6080604052'),
        expectedGovernanceAddress: m.ownershipGovernance.expectedGovernanceAddress,
        expectedEmergencyGuardian: m.ownershipGovernance.emergencyPauseGuardian,
        verificationStatus: 'VERIFIED',
        evidenceReferences: [`https://sepolia.etherscan.io/tx/0x${'4e'.repeat(32)}`]
      };
      return {
        manifest: m,
        companion,
        onChainEvidence: {
          provenance: 'ON_CHAIN_RPC_VERIFIED',
          verificationLevel: 'INDEPENDENTLY_VERIFIED' as const,
          verified: true,
          chainIdVerified: true,
          observedChainId: 11155111,
          governanceVerified: true,
          checkedAtIso,
          contractChecks,
          dependencyChecks,
          failures: []
        },
        companionOnChainEvidence: {
          provenance: 'ON_CHAIN_RPC_VERIFIED',
          verified: true,
          chainIdVerified: true,
          bytecodePresent: true,
          runtimeHashMatched: true,
          receiptConfirmed: true,
          contractAddressMatched: true,
          governanceOwnerMatched: true,
          emergencyGuardianMatched: true,
          address: companion.address,
          observedChainId: 11155111,
          checkedAtIso,
          failures: []
        }
      };
    };

    const qFixture = buildBoundSepoliaFixture(buildValidSepoliaManifest());
    const authOmitted = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: qFixture.manifest,
      companionCircuitBreaker: qFixture.companion,
      onChainEvidence: qFixture.onChainEvidence,
      companionOnChainEvidence: qFixture.companionOnChainEvidence,
      requireIndependentOnChainVerification: true,
      env: cleanEnv
    });
    assert.equal(authOmitted.allowed, false);
    assert.ok(authOmitted.violations.length > 0);
    assert.ok(authOmitted.violations.every(v => v.code === 'UNSUPPORTED_PERMIT2_CHAIN' || (v.code === 'INVALID_DEPLOYMENT_MANIFEST' && v.message.includes('UNSUPPORTED_PERMIT2_CHAIN'))), JSON.stringify(authOmitted.violations));
    assert.equal(authOmitted.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED' || v.code === 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED'), false);

    const authPassed = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'LIVE_TESTNET',
      manifest: qFixture.manifest,
      companionCircuitBreaker: qFixture.companion,
      onChainEvidence: qFixture.onChainEvidence,
      companionOnChainEvidence: qFixture.companionOnChainEvidence,
      requireIndependentOnChainVerification: true,
      manifestValidator: { validateTestnetDeploymentManifest, isManifestReadyForExecution },
      env: cleanEnv
    });
    assert.equal(authPassed.allowed, false);
    assert.ok(authPassed.violations.length > 0);
    assert.ok(authPassed.violations.every(v => v.code === 'UNSUPPORTED_PERMIT2_CHAIN' || (v.code === 'INVALID_DEPLOYMENT_MANIFEST' && v.message.includes('UNSUPPORTED_PERMIT2_CHAIN'))), JSON.stringify(authPassed.violations));
    assert.equal(authPassed.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED' || v.code === 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED'), false);

    // 6. Missing authoritative validator fails closed with MANIFEST_VALIDATOR_UNAVAILABLE even when custom validator is provided
    const resolvedContractsPath = require.resolve('@elis/contracts');
    const cachedContractsModule = require.cache[resolvedContractsPath];
    const originalExports = cachedContractsModule?.exports;
    try {
      if (cachedContractsModule) {
        cachedContractsModule.exports = {};
      }
      const missingAuth = enforceCuratedTestnetExecutionPolicy({
        networkId: 'sepolia',
        expectedChainId: 11155111,
        executionMode: 'LIVE_TESTNET',
        manifest: validSepolia,
        manifestValidator: permissiveCustomValidator,
        env: cleanEnv
      });
      assert.equal(missingAuth.allowed, false);
      assert.equal(missingAuth.broadcastEligible, false);
      assert.ok(missingAuth.violations.some(v => v.code === 'MANIFEST_VALIDATOR_UNAVAILABLE'));
    } finally {
      if (cachedContractsModule) {
        cachedContractsModule.exports = originalExports;
      }
    }

    // 7. READ_ONLY inventory remains allowed with NOT_DEPLOYED manifest and zero broadcast capability
    const readOnlyInv = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'READ_ONLY',
      manifest: notDeployed
    });
    assert.equal(readOnlyInv.allowed, true, JSON.stringify(readOnlyInv.violations));
    assert.equal(readOnlyInv.manifestReady, false);
    assert.equal(readOnlyInv.broadcastEligible, false);
  });

  await t.test('Test R — Task 148 INF-147-2: PREFLIGHT custom-validator hardening & workspace authoritative module identity consistency', async () => {
    const cleanEnv = {
      ELIS_RPC_SEPOLIA_PRIMARY: 'https://eth-sepolia.g.alchemy.com/v2/a',
      ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR: 'alchemy',
      ELIS_RPC_SEPOLIA_SECONDARY: 'https://sepolia.infura.io/v3/b',
      ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR: 'infura'
    };
    const buildValidSepoliaManifest = (): TestnetDeploymentManifest => {
      const m = createEmptyTestnetManifest({ networkId: 'sepolia', chainId: 11155111, requiredDependencies: {} });
      m.sourceCommit = 'a19e6716578348ea4687453893a33fb6153e2110';
      m.deploymentTimestamp = '2026-12-09T00:00:00.000Z';
      m.verificationStatus = 'VERIFIED';
      m.evidenceReferences = [`https://sepolia.etherscan.io/tx/0x${'3d'.repeat(32)}`];
      const gov = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
      m.ownershipGovernance = {
        expectedGovernanceAddress: gov,
        observedGovernanceOwner: gov,
        pendingGovernanceAddress: null,
        emergencyPauseGuardian: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
        ownershipVerified: true,
        ownershipEvidenceRef: `eth_call:owner()==${gov}`
      };
      REQUIRED_ELIS_MANIFEST_CONTRACTS.forEach((spec, idx) => {
        const digest = ethers.keccak256(ethers.toUtf8Bytes(`inf1472-${spec.key}-${idx}`));
        const addr = ethers.getAddress('0x' + digest.slice(2, 42));
        m.contracts[spec.key] = {
          contractName: spec.contractName,
          address: addr,
          deploymentTxHash: ethers.keccak256(ethers.toUtf8Bytes(`inf1472-tx-${spec.key}-${idx}`)),
          deploymentBlockNumber: 7300000 + idx,
          runtimeBytecodeHash: ethers.keccak256('0x6080604052'),
          verificationStatus: 'VERIFIED',
          evidenceReferences: [`https://sepolia.etherscan.io/address/${addr}#code`]
        };
      });
      return m;
    };
    const permissiveCustomValidator = {
      validateTestnetDeploymentManifest: () => ({ valid: true, violations: [] }),
      isManifestReadyForExecution: () => ({ ready: true })
    };
    const notDeployed = createEmptyTestnetManifest({ networkId: 'sepolia', chainId: 11155111, requiredDependencies: {} });
    const validSepolia = buildValidSepoliaManifest();

    // 1. PREFLIGHT: Permissive custom validator cannot authorize an INVALID manifest
    const preflightInvalid = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'PREFLIGHT',
      manifest: { unexpected: true },
      requireManifestReadyForBroadcast: true,
      manifestValidator: permissiveCustomValidator,
      env: cleanEnv
    });
    assert.equal(preflightInvalid.allowed, false);
    assert.equal(preflightInvalid.manifestReady, false);
    assert.equal(preflightInvalid.broadcastEligible, false);
    assert.ok(preflightInvalid.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED'));
    assert.ok(preflightInvalid.violations.some(v => v.code === 'INVALID_DEPLOYMENT_MANIFEST'));

    // 2. PREFLIGHT: Custom validator cannot authorize NOT_DEPLOYED manifest
    const preflightNotDeployed = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'PREFLIGHT',
      manifest: notDeployed,
      requireManifestReadyForBroadcast: true,
      manifestValidator: permissiveCustomValidator,
      env: cleanEnv
    });
    assert.equal(preflightNotDeployed.allowed, false);
    assert.equal(preflightNotDeployed.manifestReady, false);
    assert.equal(preflightNotDeployed.broadcastEligible, false);
    assert.ok(preflightNotDeployed.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED'));
    assert.ok(preflightNotDeployed.violations.some(v => v.code === 'MANIFEST_NOT_READY_FOR_EXECUTION'));

    // 3. PREFLIGHT: Custom validator cannot authorize DECLARATION_ONLY evidence
    const preflightDeclOnly = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'PREFLIGHT',
      manifest: validSepolia,
      requireManifestReadyForBroadcast: true,
      onChainEvidence: { verificationLevel: 'DECLARATION_ONLY', verified: false },
      requireIndependentOnChainVerification: true,
      manifestValidator: permissiveCustomValidator,
      env: cleanEnv
    });
    assert.equal(preflightDeclOnly.allowed, false);
    assert.equal(preflightDeclOnly.manifestReady, false);
    assert.equal(preflightDeclOnly.broadcastEligible, false);
    assert.ok(preflightDeclOnly.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED'));
    assert.ok(preflightDeclOnly.violations.some(v => v.code === 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED'));

    // 4. PREFLIGHT: Missing authoritative @elis/contracts module fails closed with MANIFEST_VALIDATOR_UNAVAILABLE
    const resolvedContractsPath = require.resolve('@elis/contracts');
    const cachedContractsModule = require.cache[resolvedContractsPath];
    const originalExports = cachedContractsModule?.exports;
    try {
      if (cachedContractsModule) {
        cachedContractsModule.exports = {};
      }
      const preflightMissingAuth = enforceCuratedTestnetExecutionPolicy({
        networkId: 'sepolia',
        expectedChainId: 11155111,
        executionMode: 'PREFLIGHT',
        manifest: validSepolia,
        requireManifestReadyForBroadcast: true,
        manifestValidator: permissiveCustomValidator,
        env: cleanEnv
      });
      assert.equal(preflightMissingAuth.allowed, false);
      assert.equal(preflightMissingAuth.manifestReady, false);
      assert.equal(preflightMissingAuth.broadcastEligible, false);
      assert.ok(preflightMissingAuth.violations.some(v => v.code === 'MANIFEST_VALIDATOR_UNAVAILABLE'));
    } finally {
      if (cachedContractsModule) {
        cachedContractsModule.exports = originalExports;
      }
    }

    // 5. PREFLIGHT: Authoritative @elis/contracts validator accepted cleanly (no evidence/validator errors; Sepolia fails closed only on UNSUPPORTED_PERMIT2_CHAIN when full readiness applies, and PREFLIGHT never broadcasts)
    const checkedAtIsoR = new Date().toISOString();
    const rContractChecks: Record<string, any> = {};
    for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
      const rec = validSepolia.contracts[spec.key];
      rContractChecks[spec.key] = {
        address: rec.address,
        bytecodePresent: true,
        runtimeHashMatched: true,
        receiptConfirmed: true,
        contractAddressMatched: true,
        governanceOwnerMatched: new Set(['treasury', 'feeController', 'v1Factory', 'v2Factory', 'v3Factory', 'unifiedRouter', 'crossChainRouter']).has(spec.key) ? true : null
      };
    }
    validSepolia.requiredDependencies = {
      weth: { dependencyName: 'WETH', address: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:sepolia', bytecodeVerified: true },
      usdc: { dependencyName: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', requiredForExecution: true, sourceConfigRef: 'chains.data.ts:sepolia', bytecodeVerified: true },
      acrossV3SpokePool: { dependencyName: 'Across', address: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662', requiredForExecution: true, sourceConfigRef: 'protocols/across.ts', bytecodeVerified: true },
      permit2: { dependencyName: 'Permit2', address: PERMIT2_CANONICAL_ADDRESS, requiredForExecution: true, sourceConfigRef: 'protocols/permit2.ts', bytecodeVerified: true }
    };
    const rDepChecks: Record<string, any> = {};
    for (const [k, d] of Object.entries(validSepolia.requiredDependencies)) {
      rDepChecks[k] = { address: d.address, bytecodePresent: true };
    }
    const rCompanion: CompanionSecurityContractRecord = {
      contractName: 'ElisCircuitBreaker',
      chainId: 11155111,
      address: '0x9999000000000000000000000000000000000099',
      deploymentTxHash: `0x${'5f'.repeat(32)}`,
      deploymentBlockNumber: 7300099,
      runtimeBytecodeHash: ethers.keccak256('0x6080604052'),
      expectedGovernanceAddress: validSepolia.ownershipGovernance.expectedGovernanceAddress,
      expectedEmergencyGuardian: validSepolia.ownershipGovernance.emergencyPauseGuardian,
      verificationStatus: 'VERIFIED',
      evidenceReferences: [`https://sepolia.etherscan.io/tx/0x${'5f'.repeat(32)}`]
    };
    const preflightAuthOk = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'PREFLIGHT',
      manifest: validSepolia,
      companionCircuitBreaker: rCompanion,
      requireManifestReadyForBroadcast: true,
      onChainEvidence: {
        provenance: 'ON_CHAIN_RPC_VERIFIED',
        verificationLevel: 'INDEPENDENTLY_VERIFIED',
        verified: true,
        chainIdVerified: true,
        observedChainId: 11155111,
        governanceVerified: true,
        checkedAtIso: checkedAtIsoR,
        contractChecks: rContractChecks,
        dependencyChecks: rDepChecks,
        failures: []
      },
      companionOnChainEvidence: {
        provenance: 'ON_CHAIN_RPC_VERIFIED',
        verified: true,
        chainIdVerified: true,
        bytecodePresent: true,
        runtimeHashMatched: true,
        receiptConfirmed: true,
        contractAddressMatched: true,
        governanceOwnerMatched: true,
        emergencyGuardianMatched: true,
        address: rCompanion.address,
        observedChainId: 11155111,
        checkedAtIso: checkedAtIsoR,
        failures: []
      },
      requireIndependentOnChainVerification: true,
      manifestValidator: { validateTestnetDeploymentManifest, isManifestReadyForExecution },
      env: cleanEnv
    });
    assert.equal(preflightAuthOk.allowed, false);
    assert.ok(preflightAuthOk.violations.length > 0);
    assert.ok(preflightAuthOk.violations.every(v => v.code === 'UNSUPPORTED_PERMIT2_CHAIN' || (v.code === 'INVALID_DEPLOYMENT_MANIFEST' && v.message.includes('UNSUPPORTED_PERMIT2_CHAIN'))), JSON.stringify(preflightAuthOk.violations));
    assert.equal(preflightAuthOk.violations.some(v => v.code === 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED' || v.code === 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED'), false);
    assert.equal(preflightAuthOk.broadcastEligible, false);

    // 6. READ_ONLY inventory inspection remains available on NOT_DEPLOYED manifest
    const readOnlyInv = enforceCuratedTestnetExecutionPolicy({
      networkId: 'sepolia',
      expectedChainId: 11155111,
      executionMode: 'READ_ONLY',
      manifest: notDeployed
    });
    assert.equal(readOnlyInv.allowed, true, JSON.stringify(readOnlyInv.violations));
    assert.equal(readOnlyInv.manifestReady, false);
    assert.equal(readOnlyInv.broadcastEligible, false);

    // 7. Workspace loaders resolve identical authoritative function references (CJS/TSX/import default)
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cjsPkg = require('@elis/contracts');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const subMod = require('../packages/contracts/src/deploymentManifest');
    const dynImport = (await import('@elis/contracts')) as unknown as {
      validateTestnetDeploymentManifest?: typeof validateTestnetDeploymentManifest;
      isManifestReadyForExecution?: typeof isManifestReadyForExecution;
      default?: {
        validateTestnetDeploymentManifest?: typeof validateTestnetDeploymentManifest;
        isManifestReadyForExecution?: typeof isManifestReadyForExecution;
      };
    };
    const dynValidate = dynImport.validateTestnetDeploymentManifest ?? dynImport.default?.validateTestnetDeploymentManifest;
    const dynReady = dynImport.isManifestReadyForExecution ?? dynImport.default?.isManifestReadyForExecution;
    assert.equal(cjsPkg.validateTestnetDeploymentManifest, validateTestnetDeploymentManifest);
    assert.equal(cjsPkg.isManifestReadyForExecution, isManifestReadyForExecution);
    assert.equal(subMod.validateTestnetDeploymentManifest, validateTestnetDeploymentManifest);
    assert.equal(subMod.isManifestReadyForExecution, isManifestReadyForExecution);
    assert.equal(dynValidate, validateTestnetDeploymentManifest);
    assert.equal(dynReady, isManifestReadyForExecution);
  });
});
