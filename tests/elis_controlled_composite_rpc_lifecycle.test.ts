import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  runControlledCompositeTestnetExecution,
  getCompositeEnvironmentDiagnostics,
  ManagedRpcProvider,
  RpcProviderFactory
} from '../scripts/execute-controlled-composite-testnet';

function createStubProvider(overrides?: Partial<ManagedRpcProvider> & {
  onDestroy?: () => void;
}): ManagedRpcProvider & { destroyCount: number } {
  const provider = {
    destroyCount: 0,
    async getBlockNumber() {
      return 123456;
    },
    async getBalance() {
      return 0n;
    },
    async getCode() {
      return '0x6080604052';
    },
    async call() {
      return '0x00000000000000000000000000000000000000000000000000000000002608ac';
    },
    async estimateGas() {
      return 180000n;
    },
    async getTransactionReceipt() {
      return null;
    },
    ...overrides,
    destroy() {
      provider.destroyCount++;
      overrides?.onDestroy?.();
    }
  };
  return provider;
}

describe('ELIS — Controlled Composite Testnet JSON-RPC Lifecycle Regression Suite', () => {
  it('1. Source RPC unavailable fails closed with original error and destroys both providers', async () => {
    const srcProvider = createStubProvider({
      async getBlockNumber() {
        throw new Error('ECONNREFUSED source RPC down');
      }
    });
    const dstProvider = createStubProvider();
    const factory: RpcProviderFactory = ({ chainKey }) =>
      chainKey === 'sepolia' ? srcProvider : dstProvider;

    const result = await runControlledCompositeTestnetExecution({
      executionMode: 'READ_ONLY',
      suppressLogs: true,
      providerFactory: factory,
      rpcTimeoutMs: 500
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.equal(result.plan, undefined);
    assert.match(result.blockReason || '', /ECONNREFUSED source RPC down/);
    assert.match(String(result.preBroadcastGates?.['RPC_HEALTH'] || ''), /ECONNREFUSED source RPC down/);
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });

  it('2. Destination RPC unavailable fails closed with original error and destroys both providers', async () => {
    const srcProvider = createStubProvider();
    const dstProvider = createStubProvider({
      async getBlockNumber() {
        throw new Error('503 destination RPC unavailable');
      }
    });
    const factory: RpcProviderFactory = ({ chainKey }) =>
      chainKey === 'sepolia' ? srcProvider : dstProvider;

    const result = await runControlledCompositeTestnetExecution({
      executionMode: 'READ_ONLY',
      suppressLogs: true,
      providerFactory: factory,
      rpcTimeoutMs: 500
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.equal(result.plan, undefined);
    assert.match(result.blockReason || '', /503 destination RPC unavailable/);
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });

  it('3. Health-check timeout fails boundedly with timeout diagnostics and destroys both providers', async () => {
    const srcProvider = createStubProvider({
      getBlockNumber() {
        return new Promise<number>(() => {
          // Intentionally never resolves to simulate hung socket
        });
      }
    });
    const dstProvider = createStubProvider();
    const factory: RpcProviderFactory = ({ chainKey }) =>
      chainKey === 'sepolia' ? srcProvider : dstProvider;

    const start = Date.now();
    const result = await runControlledCompositeTestnetExecution({
      executionMode: 'READ_ONLY',
      suppressLogs: true,
      providerFactory: factory,
      rpcTimeoutMs: 60
    });
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 1000, `Expected bounded timeout under 1000ms, took ${elapsed}ms`);
    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.equal(result.plan, undefined);
    assert.match(result.blockReason || '', /timed out after 60ms/);
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });

  it('4. Provider initialization failure on destination still destroys already-created source provider', async () => {
    const srcProvider = createStubProvider();
    const factory: RpcProviderFactory = ({ chainKey }) => {
      if (chainKey === 'arbitrum_sepolia') {
        throw new Error('Invalid destination RPC endpoint configuration');
      }
      return srcProvider;
    };

    const result = await runControlledCompositeTestnetExecution({
      executionMode: 'READ_ONLY',
      suppressLogs: true,
      providerFactory: factory,
      rpcTimeoutMs: 500
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.equal(result.plan, undefined);
    assert.match(result.blockReason || '', /Invalid destination RPC endpoint configuration/);
    assert.equal(srcProvider.destroyCount, 1);
  });

  it('5. Cleanup error during destroy() does not mask the original RPC health-check failure', async () => {
    const srcProvider = createStubProvider({
      async getBlockNumber() {
        throw new Error('ORIGINAL_RPC_FAILURE');
      },
      onDestroy() {
        throw new Error('DESTROY_CLEANUP_FAILURE');
      }
    });
    const dstProvider = createStubProvider({
      onDestroy() {
        throw new Error('DST_DESTROY_FAILURE');
      }
    });
    const factory: RpcProviderFactory = ({ chainKey }) =>
      chainKey === 'sepolia' ? srcProvider : dstProvider;

    const result = await runControlledCompositeTestnetExecution({
      executionMode: 'READ_ONLY',
      suppressLogs: true,
      providerFactory: factory,
      rpcTimeoutMs: 500
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.match(result.blockReason || '', /ORIGINAL_RPC_FAILURE/);
    assert.doesNotMatch(result.blockReason || '', /DESTROY_CLEANUP_FAILURE/);
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });

  it('6. Cleanup runs after successful READ_ONLY and PREFLIGHT_ONLY checks and destroys both providers', async () => {
    const srcReadOnly = createStubProvider();
    const dstReadOnly = createStubProvider();
    const readOnlyRes = await runControlledCompositeTestnetExecution({
      executionMode: 'READ_ONLY',
      suppressLogs: true,
      providerFactory: ({ chainKey }) => (chainKey === 'sepolia' ? srcReadOnly : dstReadOnly),
      rpcTimeoutMs: 500
    });
    assert.equal(readOnlyRes.status, 'BLOCKED_NO_FUNDED_KEY');
    assert.equal(srcReadOnly.destroyCount, 1);
    assert.equal(dstReadOnly.destroyCount, 1);

    let preflightCallCount = 0;
    const srcPreflight = createStubProvider({
      async call() {
        preflightCallCount++;
        return '0x00000000000000000000000000000000000000000000000000000000002608ac';
      }
    });
    const dstPreflight = createStubProvider();
    const preflightRes = await runControlledCompositeTestnetExecution({
      executionMode: 'PREFLIGHT_ONLY',
      suppressLogs: true,
      providerFactory: ({ chainKey }) => (chainKey === 'sepolia' ? srcPreflight : dstPreflight),
      rpcTimeoutMs: 500
    });
    assert.equal(preflightRes.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
    assert.equal(preflightCallCount, 1);
    assert.match(String(preflightRes.preBroadcastGates?.['SOURCE_SWAP_PREFLIGHT'] || ''), /eth_call OK/);
    assert.match(String(preflightRes.preBroadcastGates?.['PREFLIGHT_ONLY_COMPLETION'] || ''), /eth_call/);
    assert.equal(preflightRes.sourceTxHash, null);
    assert.equal(preflightRes.bridgeTxHash, null);
    assert.equal(srcPreflight.destroyCount, 1);
    assert.equal(dstPreflight.destroyCount, 1);

    const srcReverted = createStubProvider({
      async call() {
        return '0x';
      }
    });
    const dstReverted = createStubProvider();
    const revertedRes = await runControlledCompositeTestnetExecution({
      executionMode: 'PREFLIGHT_ONLY',
      suppressLogs: true,
      providerFactory: ({ chainKey }) => (chainKey === 'sepolia' ? srcReverted : dstReverted),
      rpcTimeoutMs: 500
    });
    assert.equal(revertedRes.status, 'BLOCKED_SOURCE_PREFLIGHT');
    assert.equal(srcReverted.destroyCount, 1);
    assert.equal(dstReverted.destroyCount, 1);
  });

  it('7. Cleanup runs when intermediate bytecode retrieval throws and preserves original error', async () => {
    const srcProvider = createStubProvider({
      async getCode() {
        throw new Error('INTERMEDIATE_GET_CODE_BOOM');
      }
    });
    const dstProvider = createStubProvider();
    const result = await runControlledCompositeTestnetExecution({
      executionMode: 'READ_ONLY',
      suppressLogs: true,
      providerFactory: ({ chainKey }) => (chainKey === 'sepolia' ? srcProvider : dstProvider),
      rpcTimeoutMs: 500
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.equal(result.plan, undefined);
    assert.match(result.blockReason || '', /INTERMEDIATE_GET_CODE_BOOM/);
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });

  it('8. getCompositeEnvironmentDiagnostics destroys its temporary RPC provider on RPC failure', async () => {
    const origKey = process.env.TESTNET_PRIVATE_KEY;
    const origE2e = process.env.E2E_TESTNET;
    const srcProvider = createStubProvider({
      async getBalance() {
        throw new Error('BALANCE_RPC_DOWN');
      }
    });
    try {
      process.env.TESTNET_PRIVATE_KEY = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      process.env.E2E_TESTNET = '1';
      const diag = await getCompositeEnvironmentDiagnostics('LIVE_TESTNET', {
        providerFactory: () => srcProvider,
        rpcTimeoutMs: 500
      });
      assert.equal(diag.signerStatus, 'CONFIGURED');
      assert.equal(diag.fundingStatus, 'INSUFFICIENT');
      assert.equal(srcProvider.destroyCount, 1);
    }
    finally {
      if (origKey) process.env.TESTNET_PRIVATE_KEY = origKey;
      else delete process.env.TESTNET_PRIVATE_KEY;
      if (origE2e) process.env.E2E_TESTNET = origE2e;
      else delete process.env.E2E_TESTNET;
    }
  });
});
