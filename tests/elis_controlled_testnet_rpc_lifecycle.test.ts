import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getExecutionEnvironmentDiagnostics,
  runControlledTestnetExecution,
  ManagedRpcProvider,
  RpcProviderFactory
} from '../scripts/execute-controlled-testnet';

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
      return '0x';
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

describe('ELIS — Controlled Testnet Direct Runner RPC Lifecycle Regression Suite', () => {
  it('1. getExecutionEnvironmentDiagnostics destroys temporary RPC provider on RPC failure', async () => {
    const origKey = process.env.TESTNET_PRIVATE_KEY;
    const origE2e = process.env.E2E_TESTNET;
    const srcProvider = createStubProvider({
      async getBalance() {
        throw new Error('BALANCE_RPC_UNAVAILABLE');
      }
    });
    try {
      process.env.TESTNET_PRIVATE_KEY = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      process.env.E2E_TESTNET = '1';
      const diag = await getExecutionEnvironmentDiagnostics({
        providerFactory: () => srcProvider,
        rpcTimeoutMs: 500
      });
      assert.equal(diag.signerStatus, 'CONFIGURED');
      assert.equal(diag.fundingStatus, 'INSUFFICIENT');
      assert.equal(srcProvider.destroyCount, 1);
    } finally {
      if (origKey) process.env.TESTNET_PRIVATE_KEY = origKey;
      else delete process.env.TESTNET_PRIVATE_KEY;
      if (origE2e) process.env.E2E_TESTNET = origE2e;
      else delete process.env.E2E_TESTNET;
    }
  });

  it('2. Source RPC health failure fails closed, populates null evidenceClassification hashes, and destroys both providers', async () => {
    const srcProvider = createStubProvider({
      async getBlockNumber() {
        throw new Error('ECONNREFUSED direct source RPC down');
      }
    });
    const dstProvider = createStubProvider();
    const factory: RpcProviderFactory = ({ chainKey }) =>
      chainKey === 'sepolia' ? srcProvider : dstProvider;

    const result = await runControlledTestnetExecution({
      providerFactory: factory,
      rpcTimeoutMs: 500
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.match(result.blockReason || '', /ECONNREFUSED direct source RPC down/);
    assert.equal(result.sourceTxHash, undefined);
    assert.equal(result.destinationTxHash, undefined);
    assert.equal(result.evidenceClassification?.liveOnChain.sourceTxHash, null);
    assert.equal(result.evidenceClassification?.liveOnChain.destinationTxHash, null);
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });

  it('3. Health-check timeout fails boundedly and destroys both providers without hanging', async () => {
    const srcProvider = createStubProvider({
      getBlockNumber() {
        return new Promise<number>(() => {});
      }
    });
    const dstProvider = createStubProvider();
    const result = await runControlledTestnetExecution({
      providerFactory: ({ chainKey }) => (chainKey === 'sepolia' ? srcProvider : dstProvider),
      rpcTimeoutMs: 60
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.match(result.blockReason || '', /timed out after 60ms/);
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });

  it('4. Empty bytecode retrieval fails closed with BLOCKED_PRE_BROADCAST_VALIDATION and destroys both providers', async () => {
    const srcProvider = createStubProvider({
      async getCode() {
        return '0x';
      }
    });
    const dstProvider = createStubProvider();
    const result = await runControlledTestnetExecution({
      providerFactory: ({ chainKey }) => (chainKey === 'sepolia' ? srcProvider : dstProvider),
      rpcTimeoutMs: 500
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.match(result.blockReason || '', /Contract bytecode verification failed/);
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });

  it('5. Missing key with healthy stub RPC fails closed at BLOCKED_NO_FUNDED_KEY and destroys both providers', async () => {
    const origKey = process.env.TESTNET_PRIVATE_KEY;
    const origE2e = process.env.E2E_TESTNET;
    const srcProvider = createStubProvider();
    const dstProvider = createStubProvider();
    try {
      delete process.env.TESTNET_PRIVATE_KEY;
      delete process.env.E2E_TESTNET;
      const result = await runControlledTestnetExecution({
        providerFactory: ({ chainKey }) => (chainKey === 'sepolia' ? srcProvider : dstProvider),
        rpcTimeoutMs: 500,
        quoteProvider: {
          async getQuote() {
            return null;
          },
          async buildExecution() {
            throw new Error('Should not build execution without key');
          },
          async getStatus() {
            throw new Error('Should not query status without tx');
          }
        }
      });

      assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
      assert.match(result.blockReason || '', /BLOCKED_NO_FUNDED_KEY|TESTNET_PRIVATE_KEY/);
      assert.equal(result.sourceTxHash, undefined);
      assert.equal(result.destinationTxHash, undefined);
      assert.equal(result.evidenceClassification?.liveOnChain.sourceTxHash, null);
      assert.equal(result.evidenceClassification?.liveOnChain.destinationTxHash, null);
      assert.equal(srcProvider.destroyCount, 1);
      assert.equal(dstProvider.destroyCount, 1);
    } finally {
      if (origKey) process.env.TESTNET_PRIVATE_KEY = origKey;
      else delete process.env.TESTNET_PRIVATE_KEY;
      if (origE2e) process.env.E2E_TESTNET = origE2e;
      else delete process.env.E2E_TESTNET;
    }
  });

  it('6. QuoteRequest provides canonical Token.verificationTier and string chainId fields', async () => {
    const srcProvider = createStubProvider();
    const dstProvider = createStubProvider();
    let capturedReq: any = null;
    const origKey = process.env.TESTNET_PRIVATE_KEY;
    const origE2e = process.env.E2E_TESTNET;
    delete process.env.TESTNET_PRIVATE_KEY;
    delete process.env.E2E_TESTNET;

    try {
      const result = await runControlledTestnetExecution({
        providerFactory: ({ chainId }) => (chainId === 11155111 ? srcProvider : dstProvider),
        rpcTimeoutMs: 500,
        quoteProvider: {
          async getQuote(req) {
            capturedReq = req;
            return null;
          },
          async buildExecution() {
            throw new Error('Should not build execution without key');
          },
          async getStatus() {
            throw new Error('Should not query status without tx');
          }
        }
      });

      assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
      assert.ok(capturedReq, 'quoteProvider.getQuote must receive QuoteRequest');
      assert.equal(capturedReq.tokenIn.chainId, 'sepolia');
      assert.equal(capturedReq.tokenOut.chainId, 'arbitrum_sepolia');
      assert.equal(capturedReq.tokenIn.verificationTier, 'VERIFIED_CANONICAL');
      assert.equal(capturedReq.tokenOut.verificationTier, 'VERIFIED_CANONICAL');
      assert.equal(srcProvider.destroyCount, 1);
      assert.equal(dstProvider.destroyCount, 1);
    } finally {
      if (origKey) process.env.TESTNET_PRIVATE_KEY = origKey;
      else delete process.env.TESTNET_PRIVATE_KEY;
      if (origE2e) process.env.E2E_TESTNET = origE2e;
      else delete process.env.E2E_TESTNET;
    }
  });

  it('7. Task 161 M-160-1: controlled testnet runner rejects KMS mode without initialized signer (no raw wallet fallback)', async () => {
    const srcProvider = createStubProvider();
    const dstProvider = createStubProvider();
    const providerFactory: RpcProviderFactory = ({ chainKey }) => {
      return chainKey === 'sepolia' ? srcProvider : dstProvider;
    };

    const result = await runControlledTestnetExecution({
      providerFactory,
      rpcTimeoutMs: 500,
      signerMode: 'KMS',
      env: {
        E2E_TESTNET: '1',
        ELIS_SIGNER_MODE: 'KMS',
        TESTNET_PRIVATE_KEY: '0x' + '44'.repeat(32)
      }
    });

    assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
    assert.ok(result.blockReason?.includes('KMS_SIGNER_UNAVAILABLE_NO_RAW_FALLBACK'));
    assert.equal(result.diagnostics?.signerStatus, 'MISSING');
    assert.equal(srcProvider.destroyCount, 1);
    assert.equal(dstProvider.destroyCount, 1);
  });
});
