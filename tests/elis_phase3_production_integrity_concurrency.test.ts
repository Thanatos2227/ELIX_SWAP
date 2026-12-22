import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthoritativeTokenRegistry } from '../packages/tokens/src/authoritative/authoritativeTokenRegistry';
import { AuthoritativeNetworkRegistry } from '../packages/chains/src/authoritative/authoritativeNetworkRegistry';
import { SQLiteCrossChainStateRepository } from '../packages/execution/src/persistence/sqliteRepository';
import {
    InMemoryCrossChainStateRepository,
    RepositoryTransactionCoordinator,
    RepositoryTransactionFrame,
    validateSettlementStateTransition,
    validateTransactionStateTransition,
    validatePlanStatusTransition,
    validateStepStatusTransition
} from '../packages/execution/src/persistence/repository';
import { CrossChainRecoveryEngine } from '../packages/execution/src/persistence/recoveryEngine';
import { CrossChainStatusReconciler } from '../packages/execution/src/reconciliation/statusReconciler';
import { TokenIdentity, PersistentIntent, PersistentSettlement, PersistentProviderOrder, ExecutionPlan } from '@elis/types';
import { InvalidStateTransitionError } from '@elis/contracts';

test('ELIS Phase 3 — Production Integrity, State Consistency & Concurrency Hardening', async (t) => {

    await t.test('1. Authoritative Token Registry: Cross-Index Synchrony on Mutation', async () => {
        const registry = new AuthoritativeTokenRegistry();
        const testToken: TokenIdentity = {
            tokenId: 'polygon:0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce',
            networkId: 'polygon',
            networkIdentityKey: 'EVM:eip155:137',
            family: 'EVM',
            namespace: 'eip155',
            standard: 'ERC20',
            address: '0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE',
            normalizedAddress: '0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce',
            symbol: 'SHIB_POLY',
            name: 'SHIBA INU on Polygon',
            decimals: 18,
            assetType: 'FUNGIBLE_TOKEN',
            isNative: false,
            isWrappedNative: false,
            verificationStatus: 'IDENTITY_VERIFIED',
            verificationDimensions: {
                identityVerified: true,
                addressVerified: true,
                standardVerified: true,
                decimalsVerified: true,
                metadataVerified: true,
                contractCodeVerified: true,
                networkVerified: true
            },
            metadataStatus: 'LIVE_VERIFIED',
            capabilityLevel: 'CONFIGURED',
            onboardingState: 'EXECUTION_ENABLED',
            source: 'USER_IMPORT',
            isFungible: true,
            isNFT: false,
            isMultiToken: false,
            tags: ['test', 'phase3']
        };

        // 1. Register and verify across all lookup paths
        registry.registerToken(testToken);

        const byId = registry.getToken(testToken.tokenId);
        assert.ok(byId);
        assert.equal(byId.symbol, 'SHIB_POLY');

        const byKey = registry.getTokenByIdentityKey('EVM:eip155:137:ERC20:0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce');
        assert.ok(byKey);
        assert.equal(byKey.tokenId, testToken.tokenId);

        const byAddress = registry.getTokenByAddress('polygon', 'ERC20', '0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE');
        assert.ok(byAddress);
        assert.equal(byAddress.tokenId, testToken.tokenId);

        const resolvedSym = registry.resolveTokenIdentity({ networkId: 'polygon', symbol: 'SHIB_POLY' });
        assert.equal(resolvedSym.status, 'RESOLVED_EXACT');
        assert.equal(resolvedSym.token?.tokenId, testToken.tokenId);

        const netTokens = registry.getTokens('polygon');
        assert.ok(netTokens.some(t => t.tokenId === testToken.tokenId));

        // 2. Promote token and verify all lookup paths reflect updated state
        registry.promoteToken(testToken.tokenId, 'LIVE_VERIFIED', { reason: 'Phase 3 Verification' });

        const promotedById = registry.getToken(testToken.tokenId);
        assert.equal(promotedById?.onboardingState, 'LIVE_VERIFIED');
        assert.equal(promotedById?.capabilityLevel, 'LIVE_VERIFIED');

        const promotedByAddr = registry.getTokenByAddress('polygon', 'ERC20', '0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE');
        assert.equal(promotedByAddr?.onboardingState, 'LIVE_VERIFIED');

        // 3. Disable token and verify state across all paths
        registry.disableToken(testToken.tokenId, 'Phase 3 Disable Test');
        const disabledById = registry.getToken(testToken.tokenId);
        assert.equal(disabledById?.onboardingState, 'DISABLED');
        assert.equal(disabledById?.capabilityLevel, 'UNSUPPORTED');

        // 4. Remove token and verify complete absence across all paths
        const removed = registry.removeToken(testToken.tokenId);
        assert.equal(removed, true);
        assert.equal(registry.getToken(testToken.tokenId), undefined);
        assert.equal(registry.getTokenByAddress('polygon', 'ERC20', '0x95aD61b0a150d79219dCF64E1E6Cc01f0B64C4cE'), undefined);
        assert.equal(registry.resolveTokenIdentity({ networkId: 'polygon', symbol: 'SHIB_POLY' }).status, 'UNRESOLVED');
        assert.ok(!registry.getTokens('polygon').some(t => t.tokenId === testToken.tokenId));
    });

    await t.test('2. Authoritative Token Registry: Deep Caller Immutability', async () => {
        const registry = new AuthoritativeTokenRegistry();
        const initial = registry.getNativeToken('polygon');
        assert.ok(initial);

        // Caller attempts to mutate returned object deeply
        (initial as any).symbol = 'MUTATED_POL';
        (initial as any).verificationDimensions.identityVerified = false;
        if (initial.tags) {
            initial.tags.push('HACKED_TAG');
        }

        // Fresh retrieval must remain pristine
        const fresh = registry.getNativeToken('polygon');
        assert.ok(fresh);
        assert.equal(fresh.symbol, 'POL');
        assert.equal(fresh.verificationDimensions.identityVerified, true);
        assert.ok(!fresh.tags?.includes('HACKED_TAG'));
    });

    await t.test('3. Authoritative Token Registry: O(1) Direct Native & Wrapped Indexing', async () => {
        const registry = new AuthoritativeTokenRegistry();
        const nativePol = registry.getNativeToken('polygon');
        assert.ok(nativePol);
        assert.equal(nativePol.isNative, true);
        assert.equal(nativePol.symbol, 'POL');

        const wrappedPol = registry.getWrappedNativeToken('polygon');
        assert.ok(wrappedPol);
        assert.equal(wrappedPol.isWrappedNative, true);
        assert.equal(wrappedPol.symbol, 'WMATIC');

        const nativeEth = registry.getNativeToken('ethereum');
        assert.ok(nativeEth);
        assert.equal(nativeEth.isNative, true);
        assert.equal(nativeEth.symbol, 'ETH');

        const wrappedEth = registry.getWrappedNativeToken('ethereum');
        assert.ok(wrappedEth);
        assert.equal(wrappedEth.isWrappedNative, true);
        assert.equal(wrappedEth.symbol, 'WETH');
    });

    await t.test('4. Authoritative Token Registry: Standard Filter Isolation', async () => {
        const registry = new AuthoritativeTokenRegistry();
        // ERC20 lookup should not match unsupported standard
        const usdc = registry.getTokenByAddress('polygon', 'ERC20', '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359');
        assert.ok(usdc);
        assert.equal(usdc.standard, 'ERC20');

        const erc721Lookup = registry.getTokenByAddress('polygon', 'ERC721', '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359');
        assert.equal(erc721Lookup, undefined, 'ERC721 lookup on ERC20 address must return undefined');

        const resolvedErc721 = registry.resolveTokenIdentity({
            networkId: 'polygon',
            symbol: 'USDC',
            standard: 'ERC721'
        });
        assert.equal(resolvedErc721.status, 'UNRESOLVED', 'Requesting incompatible standard must fail resolution');
    });

    await t.test('5. Authoritative Network Registry: Secondary Index Re-Registration & Removal', async () => {
        const netRegistry = new AuthoritativeNetworkRegistry();
        const customNetwork: any = {
            networkId: 'testnet_custom',
            numericChainId: 999999,
            family: 'EVM',
            namespace: 'eip155',
            networkIdentityKey: 'EVM:eip155:999999',
            name: 'Custom Testnet',
            environment: 'TESTNET',
            isMainnet: false,
            isTestnet: true,
            aliases: ['custom-test', 'c-test'],
            nativeAsset: {
                symbol: 'TEST',
                name: 'Test Native',
                decimals: 18,
                isNative: true,
                wrappedAddress: '0x0000000000000000000000000000000000000001'
            },
            gasModel: { type: 'EIP1559', baseFeeMultiplier: 1.2 },
            finality: { confirmationBlocks: 1, finalizedBlocks: 2 },
            rpcEndpoints: [{ url: 'https://rpc.test.custom', priority: 1, status: 'HEALTHY' }],
            onboardingState: 'CONFIGURED'
        };

        netRegistry.registerNetwork(customNetwork, true);
        assert.equal(netRegistry.resolveNetworkIdentity('custom-test'), 'testnet_custom');
        assert.equal(netRegistry.resolveNetworkIdentity(999999), 'testnet_custom');

        // Re-register with updated alias and chain ID
        const updatedNetwork = {
            ...customNetwork,
            numericChainId: 888888,
            networkIdentityKey: 'EVM:eip155:888888',
            aliases: ['new-custom-alias']
        };
        netRegistry.registerNetwork(updatedNetwork, true);

        assert.equal(netRegistry.resolveNetworkIdentity('new-custom-alias'), 'testnet_custom');
        assert.equal(netRegistry.resolveNetworkIdentity(888888), 'testnet_custom');
        assert.equal(netRegistry.resolveNetworkIdentity('custom-test'), undefined, 'Old alias must be unindexed');
        assert.equal(netRegistry.resolveNetworkIdentity(999999), undefined, 'Old chain ID must be unindexed');

        // Remove network
        const removed = netRegistry.removeNetwork('testnet_custom');
        assert.equal(removed, true);
        assert.equal(netRegistry.resolveNetworkIdentity('testnet_custom'), undefined);
        assert.equal(netRegistry.resolveNetworkIdentity('new-custom-alias'), undefined);
    });

    await t.test('6. Persistence: Atomic Concurrent Worker Lease Contention (Exactly One Winner)', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const resourceId = 'lease:plan-stress-test-1';

        // 10 concurrent workers attempt to acquire the exact same lease simultaneously
        const workers = Array.from({ length: 10 }, (_, i) => `worker-${i}`);
        const results = await Promise.all(
            workers.map(w => repo.acquireLease(resourceId, w, 5000))
        );

        const winners = results.filter(r => r === true);
        assert.equal(winners.length, 1, 'Exactly one worker must win concurrent lease contention');

        const winningWorkerIdx = results.findIndex(r => r === true);
        const winningWorkerId = workers[winningWorkerIdx];

        const lease = await repo.getLease(resourceId);
        assert.ok(lease);
        assert.equal(lease.workerId, winningWorkerId);

        // Same worker can renew/re-acquire
        const reacquired = await repo.acquireLease(resourceId, winningWorkerId, 5000);
        assert.equal(reacquired, true);

        // Different worker fails to acquire active lease
        const diffWorker = await repo.acquireLease(resourceId, 'rogue-worker', 5000);
        assert.equal(diffWorker, false);

        repo.close();
    });

    await t.test('7. Persistence: Atomic Concurrent Intent Lease Contention', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const intentId = 'intent-lease-test-101';

        await repo.createIntent({
            intentId,
            userAddress: '0x1111111111111111111111111111111111111111',
            sourceChainId: '137',
            destinationChainId: '42161',
            sourceTokenAddress: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
            sourceTokenSymbol: 'WMATIC',
            destinationTokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            destinationTokenSymbol: 'USDC',
            amountInRaw: '1000000000000000000',
            expectedAmountOutRaw: '1000000',
            minAmountOutRaw: '990000',
            provider: 'across',
            routeId: 'polygon-arbitrum:across',
            nonce: 'nonce-101',
            deadline: Date.now() + 3600000,
            status: 'CREATED',
            createdAt: Date.now(),
            updatedAt: Date.now()
        });

        // 10 concurrent workers attempt to claim intent lease
        const workers = Array.from({ length: 10 }, (_, i) => `worker-intent-${i}`);
        const claims = await Promise.all(
            workers.map(w => repo.claimIntentLease(intentId, w, 10000))
        );

        const winners = claims.filter(c => c === true);
        assert.equal(winners.length, 1, 'Exactly one worker must successfully claim intent lease');

        repo.close();
    });

    await t.test('8. Persistence: SQLite Unique Nonce Enforcement & Replay Rejection', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const baseIntent: PersistentIntent = {
            intentId: 'intent-nonce-1',
            userAddress: '0x2222222222222222222222222222222222222222',
            sourceChainId: '137',
            destinationChainId: '42161',
            sourceTokenAddress: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
            sourceTokenSymbol: 'WMATIC',
            destinationTokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            destinationTokenSymbol: 'USDC',
            amountInRaw: '1000000000000000000',
            expectedAmountOutRaw: '1000000',
            minAmountOutRaw: '990000',
            provider: 'across',
            routeId: 'polygon-arbitrum:across',
            nonce: 'unique-nonce-abc',
            deadline: Date.now() + 3600000,
            status: 'CREATED',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };

        await repo.createIntent(baseIntent);

        // Attempt duplicate intent with same (user, sourceChain, destChain, nonce)
        const duplicateIntent: PersistentIntent = {
            ...baseIntent,
            intentId: 'intent-nonce-2'
        };

        await assert.rejects(
            async () => repo.createIntent(duplicateIntent),
            /Nonce replay detected|UNIQUE constraint failed/,
            'Duplicate nonce must be rejected fail-closed'
        );

        repo.close();
    });

    await t.test('9. Persistence: Verified Settlement Invariant (Non-Regressive Verification)', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const intentId = 'intent-settle-1';

        await repo.createIntent({
            intentId,
            userAddress: '0x3333333333333333333333333333333333333333',
            sourceChainId: '137',
            destinationChainId: '42161',
            sourceTokenAddress: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
            sourceTokenSymbol: 'WMATIC',
            destinationTokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            destinationTokenSymbol: 'USDC',
            amountInRaw: '1000000000000000000',
            expectedAmountOutRaw: '1000000',
            minAmountOutRaw: '990000',
            provider: 'across',
            routeId: 'polygon-arbitrum:across',
            nonce: 'nonce-settle-1',
            deadline: Date.now() + 3600000,
            status: 'CREATED',
            createdAt: Date.now(),
            updatedAt: Date.now()
        });

        // 1. Record verified settlement
        const verifiedSettlement: PersistentSettlement = {
            intentId,
            destinationTxHash: '0xverifiedtx1234567890abcdef1234567890abcdef',
            destinationChainId: '42161',
            tokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            tokenSymbol: 'USDC',
            recipient: '0x3333333333333333333333333333333333333333',
            expectedAmountRaw: '1000000',
            actualAmountRaw: '1000000',
            verified: true,
            verifiedAt: 1727400000000
        };
        await repo.recordSettlement(verifiedSettlement);

        const fetched = await repo.getSettlement(intentId);
        assert.ok(fetched);
        assert.equal(fetched.verified, true);
        assert.equal(fetched.destinationTxHash, '0xverifiedtx1234567890abcdef1234567890abcdef');

        // 2. Attempt stale unverified settlement overwrite
        const staleUnverified: PersistentSettlement = {
            ...verifiedSettlement,
            destinationTxHash: '0xstaletx9999999999999999999999999999999999',
            verified: false,
            verifiedAt: 1727300000000
        };
        await repo.recordSettlement(staleUnverified);

        const afterStale = await repo.getSettlement(intentId);
        assert.ok(afterStale);
        assert.equal(afterStale.verified, true, 'Verified status must never be regressed by unverified write');

        repo.close();
    });

    await t.test('10. State Machine: Fail-Closed Terminal State Invariants', async () => {
        // Settlement Terminal States: SETTLED, REFUNDED, CANCELLED cannot transition
        assert.throws(() => validateSettlementStateTransition('SETTLED', 'FULFILLING'), InvalidStateTransitionError);
        assert.throws(() => validateSettlementStateTransition('SETTLED', 'FAILED'), InvalidStateTransitionError);
        assert.throws(() => validateSettlementStateTransition('REFUNDED', 'SUBMITTED'), InvalidStateTransitionError);
        assert.throws(() => validateSettlementStateTransition('CANCELLED', 'CREATED'), InvalidStateTransitionError);

        // Transaction Terminal States: CONFIRMED, REVERTED cannot transition
        assert.throws(() => validateTransactionStateTransition('CONFIRMED', 'BROADCASTING'), InvalidStateTransitionError);
        assert.throws(() => validateTransactionStateTransition('REVERTED', 'CONFIRMING'), InvalidStateTransitionError);

        // Plan Terminal States: COMPLETED, FAILED cannot transition
        assert.throws(() => validatePlanStatusTransition('COMPLETED', 'EXECUTING'), InvalidStateTransitionError);
        assert.throws(() => validatePlanStatusTransition('FAILED', 'EXECUTING'), InvalidStateTransitionError);

        // Step Terminal States: SUCCESS, FAILED cannot transition
        assert.throws(() => validateStepStatusTransition('SUCCESS', 'ACTIVE'), InvalidStateTransitionError);
        assert.throws(() => validateStepStatusTransition('FAILED', 'ACTIVE'), InvalidStateTransitionError);

        // Legal Transitions must succeed without error
        assert.doesNotThrow(() => validateSettlementStateTransition('CREATED', 'SUBMITTED'));
        assert.doesNotThrow(() => validateSettlementStateTransition('SUBMITTED', 'FULFILLING'));
        assert.doesNotThrow(() => validateSettlementStateTransition('FULFILLING', 'DESTINATION_FILLED'));
        assert.doesNotThrow(() => validateSettlementStateTransition('DESTINATION_FILLED', 'SETTLED'));
    });

    await t.test('11. Persistence: Atomic Submission Transaction Rollback & Provider Order Idempotency', async () => {
        const repo = new SQLiteCrossChainStateRepository(':memory:');
        const intentId = 'intent-atomic-1';
        const stepId = 'step-atomic-1';
        const orderId = 'order-atomic-1';

        await repo.createIntent({
            intentId,
            userAddress: '0x4444444444444444444444444444444444444444',
            sourceChainId: '137',
            destinationChainId: '42161',
            sourceTokenAddress: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
            sourceTokenSymbol: 'WMATIC',
            destinationTokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            destinationTokenSymbol: 'USDC',
            amountInRaw: '1000000000000000000',
            expectedAmountOutRaw: '1000000',
            minAmountOutRaw: '990000',
            provider: 'across',
            routeId: 'polygon-arbitrum:across',
            nonce: 'nonce-atomic-1',
            deadline: Date.now() + 3600000,
            status: 'CREATED',
            createdAt: Date.now(),
            updatedAt: Date.now()
        });

        await repo.createStep({
            stepId,
            intentId,
            stepIndex: 0,
            type: 'SOURCE_SWAP',
            chainId: '137',
            status: 'PENDING',
            dependsOn: [],
            createdAt: Date.now(),
            updatedAt: Date.now()
        });

        // 1. Successful atomic submission
        const order: PersistentProviderOrder = {
            orderId,
            intentId,
            provider: 'across',
            sourceChainId: '137',
            destinationChainId: '42161',
            sourceTxHash: '0xsourceTx1234567890abcdef1234567890abcdef',
            recipient: '0x4444444444444444444444444444444444444444',
            quoteJson: JSON.stringify({ fee: '100' }),
            status: 'FULFILLING',
            createdAt: Date.now(),
            updatedAt: Date.now()
        };

        await repo.atomicRecordSourceSubmission({
            intentId,
            stepId,
            sourceTxHash: '0xsourceTx1234567890abcdef1234567890abcdef',
            providerOrderId: orderId,
            order
        });

        const updatedIntent = await repo.getIntent(intentId);
        assert.equal(updatedIntent?.status, 'FULFILLING');
        assert.equal(updatedIntent?.sourceTxHash, '0xsourceTx1234567890abcdef1234567890abcdef');

        const updatedStep = await repo.getStep(stepId);
        assert.equal(updatedStep?.status, 'ACTIVE');

        const createdOrder = await repo.getProviderOrder(orderId);
        assert.ok(createdOrder);
        assert.equal(createdOrder.sourceTxHash, '0xsourceTx1234567890abcdef1234567890abcdef');

        // 2. Rollback when intent is already in terminal state
        await repo.updateIntent(intentId, { status: 'SETTLED' });

        await assert.rejects(
            async () => repo.atomicRecordSourceSubmission({
                intentId,
                stepId,
                sourceTxHash: '0xrogueTx99999999999999999999999999999999',
                providerOrderId: 'order-atomic-2',
                order: { ...order, orderId: 'order-atomic-2' }
            }),
            /in terminal state/
        );

        // Verify transaction rolled back completely
        const finalIntent = await repo.getIntent(intentId);
        assert.equal(finalIntent?.status, 'SETTLED');
        assert.equal(finalIntent?.sourceTxHash, '0xsourceTx1234567890abcdef1234567890abcdef');

        repo.close();
    });

    await t.test('12. Token Identity Collision Matrix: Fail-Closed Address & Standard Collision', async () => {
        const registry = new AuthoritativeTokenRegistry();

        // 1. Attempt to register duplicate address on same network
        const duplicateAddrToken: TokenIdentity = {
            tokenId: 'polygon:0x3c499c542cef5e3811e1192ce70d8cc03d5c3359:duplicate',
            networkId: 'polygon',
            networkIdentityKey: 'EVM:eip155:137',
            family: 'EVM',
            namespace: 'eip155',
            standard: 'ERC20',
            address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', // Already registered as USDC on Polygon
            normalizedAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
            symbol: 'FAKE_USDC',
            name: 'Fake USD Coin',
            decimals: 6,
            assetType: 'FUNGIBLE_TOKEN',
            isNative: false,
            isWrappedNative: false,
            verificationStatus: 'IDENTITY_VERIFIED',
            verificationDimensions: {
                identityVerified: true,
                addressVerified: true,
                standardVerified: true,
                decimalsVerified: true,
                metadataVerified: true,
                contractCodeVerified: true,
                networkVerified: true
            },
            metadataStatus: 'LIVE_VERIFIED',
            capabilityLevel: 'CONFIGURED',
            onboardingState: 'EXECUTION_ENABLED',
            source: 'USER_IMPORT',
            isFungible: true,
            isNFT: false,
            isMultiToken: false
        };

        assert.throws(
            () => registry.registerToken(duplicateAddrToken),
            /Token address collision|already registered/,
            'Same network + same canonical address must fail closed'
        );

        // 2. Same address on DIFFERENT network is allowed
        const arbUsdcToken: TokenIdentity = {
            tokenId: 'arbitrum:0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
            networkId: 'arbitrum',
            networkIdentityKey: 'EVM:eip155:42161',
            family: 'EVM',
            namespace: 'eip155',
            standard: 'ERC20',
            address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
            normalizedAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
            symbol: 'USDC_ARB_TEST',
            name: 'USD Coin on Arbitrum',
            decimals: 6,
            assetType: 'FUNGIBLE_TOKEN',
            isNative: false,
            isWrappedNative: false,
            verificationStatus: 'IDENTITY_VERIFIED',
            verificationDimensions: {
                identityVerified: true,
                addressVerified: true,
                standardVerified: true,
                decimalsVerified: true,
                metadataVerified: true,
                contractCodeVerified: true,
                networkVerified: true
            },
            metadataStatus: 'LIVE_VERIFIED',
            capabilityLevel: 'CONFIGURED',
            onboardingState: 'EXECUTION_ENABLED',
            source: 'USER_IMPORT',
            isFungible: true,
            isNFT: false,
            isMultiToken: false
        };

        assert.doesNotThrow(() => registry.registerToken(arbUsdcToken));
    });

    await t.test('13. Token Registry Performance Benchmark (Lookup Latencies < 1ms)', async () => {
        const registry = new AuthoritativeTokenRegistry();

        // Cold lookup
        const t0 = performance.now();
        const pol = registry.getNativeToken('polygon');
        const coldDuration = performance.now() - t0;
        assert.ok(pol);
        assert.ok(coldDuration < 5.0, `Cold lookup took ${coldDuration.toFixed(4)}ms (threshold < 5.0ms)`);

        // Warm batch lookups (10,000 queries)
        const count = 10000;
        const tStart = performance.now();
        for (let i = 0; i < count; i++) {
            registry.getTokenByAddress('polygon', 'ERC20', '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359');
            registry.getNativeToken('polygon');
            registry.getWrappedNativeToken('polygon');
        }
        const totalDuration = performance.now() - tStart;
        const avgPerOpUs = (totalDuration / (count * 3)) * 1000;
        assert.ok(avgPerOpUs < 50.0, `Average lookup took ${avgPerOpUs.toFixed(2)}µs (threshold < 50µs)`);
    });

    await t.test('14. Task 114: Atomic Transaction Isolation, Savepoint Nesting, Failure Recovery & InMemory Rollback', async (st) => {
        const makeIntent = (intentId: string, nonce: string, status: PersistentIntent['status'] = 'FULFILLING'): PersistentIntent => ({
            intentId,
            userAddress: '0x1111111111111111111111111111111111111111',
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            sourceTokenAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
            sourceTokenSymbol: 'USDC',
            destinationTokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            destinationTokenSymbol: 'USDC',
            amountInRaw: '1000000',
            expectedAmountOutRaw: '995000',
            minAmountOutRaw: '990000',
            provider: 'across',
            routeId: `route-${intentId}`,
            nonce,
            deadline: Math.floor(Date.now() / 1000) + 3600,
            status,
            createdAt: 1000,
            updatedAt: 1000
        });

        const makeOrder = (orderId: string, intentId: string, sourceTxHash: string): PersistentProviderOrder => ({
            orderId,
            intentId,
            provider: 'across',
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            sourceTxHash,
            recipient: '0x1111111111111111111111111111111111111111',
            quoteJson: JSON.stringify({ destinationAmountRaw: '995000' }),
            status: 'FULFILLING',
            createdAt: 1000,
            updatedAt: 1000
        });

        await st.test('14.1 Concurrent SQLite transactions serialize strictly without cross-transaction rollback', async () => {
            const repo = new SQLiteCrossChainStateRepository(':memory:');
            await repo.createIntent(makeIntent('intent-a', 'n-1'));
            await repo.createIntent(makeIntent('intent-b', 'n-2'));

            let releaseTxA!: () => void;
            const txAPaused = new Promise<void>((res) => { releaseTxA = res; });
            let markTxAEntered!: () => void;
            const txAEntered = new Promise<void>((res) => { markTxAEntered = res; });

            const events: string[] = [];

            const txA = repo.runInTransaction(async () => {
                events.push('A:start');
                await repo.updateIntent('intent-a', { status: 'SETTLED' });
                markTxAEntered();
                await txAPaused;
                events.push('A:throw');
                throw new Error('txA deliberate failure');
            });

            await txAEntered;

            const txB = repo.runInTransaction(async () => {
                events.push('B:start');
                await repo.updateIntent('intent-b', { status: 'SETTLED' });
                events.push('B:commit');
                return 'B_OK';
            });

            // Yield microtasks so if txB erroneously bypassed txQueue it would enter before txA resumes
            await new Promise((r) => setTimeout(r, 15));
            assert.deepEqual(events, ['A:start'], 'Concurrent caller B must stay blocked on txQueue while txA is suspended');

            releaseTxA();
            const [resA, resB] = await Promise.allSettled([txA, txB]);
            assert.equal(resA.status, 'rejected');
            assert.equal(resB.status, 'fulfilled');
            if (resB.status === 'fulfilled') {
                assert.equal(resB.value, 'B_OK');
            }

            assert.deepEqual(events, ['A:start', 'A:throw', 'B:start', 'B:commit']);
            assert.equal((await repo.getIntent('intent-a'))?.status, 'FULFILLING');
            assert.equal((await repo.getIntent('intent-b'))?.status, 'SETTLED');
            repo.close();
        });

        await st.test('14.2 Nested SQLite calls use SAVEPOINTs safely and leaked ALS context does not bypass top-level queue', async () => {
            const repo = new SQLiteCrossChainStateRepository(':memory:');
            const otherRepo = new SQLiteCrossChainStateRepository(':memory:');
            await repo.createIntent(makeIntent('intent-outer', 'n-10'));
            await otherRepo.createIntent(makeIntent('intent-other-repo', 'n-11'));

            let triggerPostTxContinuation!: () => void;
            const postTxGate = new Promise<void>((res) => { triggerPostTxContinuation = res; });
            let leakedContinuation!: Promise<string>;

            await repo.runInTransaction(async () => {
                await repo.updateIntent('intent-outer', { status: 'SETTLED' });

                // Inner failure rolled back via SAVEPOINT without poisoning outer tx
                await assert.rejects(
                    () => repo.runInTransaction(async () => {
                        await repo.createIntent(makeIntent('intent-inner-fail', 'n-12', 'SETTLED'));
                        throw new Error('inner savepoint revert');
                    }),
                    /inner savepoint revert/
                );

                // Cross-repository nested transaction initializes independently on otherRepo
                await otherRepo.runInTransaction(async () => {
                    await otherRepo.updateIntent('intent-other-repo', { status: 'SETTLED' });
                });

                // Inner commit preserved inside outer tx
                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent('intent-inner-ok', 'n-13', 'SETTLED'));
                });

                // Detached async continuation inheriting ALS context runs only after outer commits
                leakedContinuation = (async () => {
                    await postTxGate;
                    return await repo.runInTransaction(async () => {
                        await repo.createIntent(makeIntent('intent-leaked-top', 'n-14', 'FULFILLING'));
                        return 'FRESH_TOP_LEVEL';
                    });
                })();
            });

            assert.equal((await repo.getIntent('intent-outer'))?.status, 'SETTLED');
            assert.equal(await repo.getIntent('intent-inner-fail'), null);
            assert.equal((await repo.getIntent('intent-inner-ok'))?.status, 'SETTLED');
            assert.equal((await otherRepo.getIntent('intent-other-repo'))?.status, 'SETTLED');

            // Verify leaked continuation retaining a completed ALS frame is rejected fail-closed and writes nothing
            triggerPostTxContinuation();
            await assert.rejects(() => leakedContinuation, /stale or completed transaction context/i);
            assert.equal(await repo.getIntent('intent-leaked-top'), null);
            await assert.rejects(
                () => repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent('intent-post-verify', 'n-15'));
                    throw new Error('post-leaked must rollback');
                }),
                /post-leaked must rollback/
            );
            assert.equal(await repo.getIntent('intent-post-verify'), null);

            repo.close();
            otherRepo.close();
        });

        await st.test('14.3-14.6 SQLite callback, COMMIT, ROLLBACK, and BEGIN IMMEDIATE failures preserve errors and recover queue', async () => {
            const repo = new SQLiteCrossChainStateRepository(':memory:');
            await repo.createIntent(makeIntent('intent-rec', 'n-20'));
            const db = (repo as any).db;
            const origExec = db.exec.bind(db);

            // 14.3 Callback rejection rolls back cleanly
            await assert.rejects(
                () => repo.runInTransaction(async () => {
                    await repo.updateIntent('intent-rec', { status: 'SETTLED' });
                    throw new Error('callback abort');
                }),
                /callback abort/
            );
            assert.equal((await repo.getIntent('intent-rec'))?.status, 'FULFILLING');

            // 14.4 COMMIT failure runs ROLLBACK, propagates commit error, and allows subsequent commit
            let failNextCommit = true;
            db.exec = (sql: string) => {
                if (failNextCommit && sql === 'COMMIT') {
                    failNextCommit = false;
                    throw new Error('disk commit I/O error');
                }
                return origExec(sql);
            };
            await assert.rejects(
                () => repo.runInTransaction(async () => {
                    await repo.updateIntent('intent-rec', { status: 'SETTLED' });
                }),
                /disk commit I\/O error/
            );
            assert.equal((await repo.getIntent('intent-rec'))?.status, 'FULFILLING', 'Failed COMMIT must roll back partial writes');

            // 14.5 ROLLBACK failure preserves original error identity & message, records rollbackError separately, and releases lock
            const originalCallbackErr = new Error('original settlement write failure');
            const rollbackIoErr = new Error('rollback I/O failure');
            const origConsoleError = console.error;
            const loggedRollbackErrors: any[] = [];
            console.error = (...args: any[]) => {
                loggedRollbackErrors.push(args);
            };

            let failNextRollback = true;
            db.exec = (sql: string) => {
                if (failNextRollback && sql === 'ROLLBACK') {
                    failNextRollback = false;
                    origExec(sql); // Leave SQLite clean for reuse while simulating ROLLBACK failure reporting
                    throw rollbackIoErr;
                }
                return origExec(sql);
            };
            let caughtErr: any;
            try {
                await repo.runInTransaction(async () => {
                    await repo.updateIntent('intent-rec', { status: 'SETTLED' });
                    throw originalCallbackErr;
                });
            } catch (err) {
                caughtErr = err;
            } finally {
                console.error = origConsoleError;
            }
            assert.equal(caughtErr, originalCallbackErr, 'Original error identity must be preserved when ROLLBACK fails');
            assert.equal((caughtErr as any).rollbackFailed, true);
            assert.equal((caughtErr as any).rollbackError, rollbackIoErr);
            assert.ok(loggedRollbackErrors.length >= 1, 'Rollback failure must be logged separately');

            // 14.6 BEGIN IMMEDIATE failure releases txQueue and does NOT stick inTransaction=true
            let failNextBegin = true;
            db.exec = (sql: string) => {
                if (failNextBegin && sql === 'BEGIN IMMEDIATE') {
                    failNextBegin = false;
                    throw new Error('SQLITE_BUSY');
                }
                return origExec(sql);
            };
            await assert.rejects(
                () => repo.runInTransaction(async () => {
                    await repo.updateIntent('intent-rec', { status: 'SETTLED' });
                }),
                /SQLITE_BUSY/
            );

            // Queue recovered & real SQLite transaction semantics still roll back!
            db.exec = origExec;
            await assert.rejects(
                () => repo.runInTransaction(async () => {
                    await repo.updateIntent('intent-rec', { status: 'SETTLED' });
                    throw new Error('verify transaction still active after BEGIN failure');
                }),
                /verify transaction still active after BEGIN failure/
            );
            assert.equal((await repo.getIntent('intent-rec'))?.status, 'FULFILLING');

            await repo.runInTransaction(async () => {
                await repo.updateIntent('intent-rec', { status: 'SETTLED' });
            });
            assert.equal((await repo.getIntent('intent-rec'))?.status, 'SETTLED');
            repo.close();
        });

        await st.test('14.7 No lock leakage under interleaved concurrent successes and failures', async () => {
            const repo = new SQLiteCrossChainStateRepository(':memory:');
            const tasks = Array.from({ length: 10 }, (_, idx) =>
                repo.runInTransaction(async () => {
                    const id = `intent-burst-${idx}`;
                    await repo.createIntent(makeIntent(id, `n-burst-${idx}`, 'FULFILLING'));
                    await Promise.resolve();
                    if (idx % 2 === 1) {
                        throw new Error(`burst fail ${idx}`);
                    }
                    return id;
                })
            );
            const settled = await Promise.allSettled(tasks);
            assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 5);
            assert.equal(settled.filter((r) => r.status === 'rejected').length, 5);

            for (let idx = 0; idx < 10; idx++) {
                const row = await repo.getIntent(`intent-burst-${idx}`);
                if (idx % 2 === 0) {
                    assert.ok(row, `Even index ${idx} should be committed`);
                } else {
                    assert.equal(row, null, `Odd index ${idx} should be rolled back`);
                }
            }
            repo.close();
        });

        await st.test('14.8 InMemoryCrossChainStateRepository complete snapshot rollback, isolation, and anti-mutation', async () => {
            const mem = new InMemoryCrossChainStateRepository();
            const plan: ExecutionPlan = {
                planId: 'plan-mem-1',
                routeId: 'route-mem-1',
                routeType: 'CROSS_CHAIN_DIRECT',
                sourceChainId: 'ethereum',
                destinationChainId: 'arbitrum',
                tokenIn: {
                    address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
                    symbol: 'USDC',
                    name: 'USD Coin',
                    decimals: 6,
                    chainId: 'ethereum',
                    verificationTier: 'VERIFIED_CANONICAL'
                },
                tokenOut: {
                    address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                    symbol: 'USDC',
                    name: 'USD Coin',
                    decimals: 6,
                    chainId: 'arbitrum',
                    verificationTier: 'VERIFIED_CANONICAL'
                },
                expectedAmountInRaw: '1000000',
                expectedAmountOutRaw: '995000',
                minimumAmountOutRaw: '990000',
                steps: [],
                diagnostics: [],
                isExecutable: true,
                unexecutableReason: undefined,
                currentStepIndex: 0,
                overallStatus: 'EXECUTING',
                createdAt: 1000,
                updatedAt: 1000
            };
            await mem.saveExecutionPlan(plan);
            await mem.savePlanStep('plan-mem-1', {
                id: 'ps-1',
                type: 'BRIDGE_DEPOSIT',
                title: 'Bridge',
                description: 'Bridge USDC',
                chainId: 'ethereum',
                numericChainId: 1,
                executionEnvironment: 'EVM',
                status: 'PENDING',
                dependencies: [],
                retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 1000 }
            });
            await mem.createIntent(makeIntent('mem-base', 'nonce-base'));

            // Mutable reference isolation check
            const leakedRead = await mem.getIntent('mem-base');
            assert.ok(leakedRead);
            leakedRead.status = 'SETTLED';
            assert.equal((await mem.getIntent('mem-base'))?.status, 'FULFILLING');

            // Rollback across ALL 9 internal collections including nonces, plans, planSteps, transactions, leases
            await assert.rejects(
                () => mem.runInTransaction(async () => {
                    await mem.updateExecutionPlan('plan-mem-1', { overallStatus: 'COMPLETED' });
                    await mem.updatePlanStep('plan-mem-1', 'ps-1', { status: 'SUCCESS' });
                    await mem.createTransaction({
                        transactionId: 'tx-mem-rollback',
                        planId: 'plan-mem-1',
                        stepId: 'ps-1',
                        chainId: 'ethereum',
                        fromAddress: '0x1111111111111111111111111111111111111111',
                        toAddress: '0x2222222222222222222222222222222222222222',
                        valueWei: '0',
                        calldata: '0x',
                        state: 'BROADCASTING',
                        createdAt: 1000
                    });
                    await mem.acquireLease('lease-rollback', 'worker-1', 60000);
                    await mem.createIntent(makeIntent('mem-retry-nonce', 'nonce-rollback-reusable'));
                    await mem.createStep({
                        stepId: 'step-rb',
                        intentId: 'mem-base',
                        stepIndex: 0,
                        type: 'BRIDGE',
                        chainId: 'ethereum',
                        status: 'ACTIVE',
                        dependsOn: ['dep-1'],
                        createdAt: 1000,
                        updatedAt: 1000
                    });
                    await mem.createProviderOrder(makeOrder('ord-rb', 'mem-base', '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
                    await mem.recordSettlement({
                        intentId: 'mem-base',
                        destinationTxHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                        destinationChainId: 'arbitrum',
                        tokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                        tokenSymbol: 'USDC',
                        recipient: '0x1111111111111111111111111111111111111111',
                        expectedAmountRaw: '995000',
                        actualAmountRaw: '995000',
                        verified: true,
                        verifiedAt: 1000
                    });
                    throw new Error('rollback all 9 collections');
                }),
                /rollback all 9 collections/
            );

            assert.equal((await mem.getExecutionPlan('plan-mem-1'))?.overallStatus, 'EXECUTING');
            assert.equal((await mem.getPlanStep('plan-mem-1', 'ps-1'))?.status, 'PENDING');
            assert.equal(await mem.getTransaction('tx-mem-rollback'), null);
            assert.equal(await mem.getLease('lease-rollback'), null);
            assert.equal(await mem.getStep('step-rb'), null);
            assert.equal(await mem.getProviderOrder('ord-rb'), null);
            assert.equal(await mem.getSettlement('mem-base'), null);
            assert.equal(await mem.getIntent('mem-retry-nonce'), null);

            // Same nonce must succeed on retry since nonces Set was restored!
            await mem.createIntent(makeIntent('mem-retry-nonce', 'nonce-rollback-reusable'));
            assert.ok(await mem.getIntent('mem-retry-nonce'));

            // Concurrent isolation on InMemoryCrossChainStateRepository
            let releaseMemA!: () => void;
            const memAGate = new Promise<void>((res) => { releaseMemA = res; });
            let markMemAIn!: () => void;
            const memAIn = new Promise<void>((res) => { markMemAIn = res; });

            const pA = mem.runInTransaction(async () => {
                await mem.updateIntent('mem-base', { status: 'SETTLED' });
                markMemAIn();
                await memAGate;
                throw new Error('mem txA rollback');
            });
            await memAIn;
            const pB = mem.runInTransaction(async () => {
                await mem.updateIntent('mem-retry-nonce', { status: 'SETTLED' });
                return 'MEM_B_OK';
            });
            releaseMemA();
            const [mA, mB] = await Promise.allSettled([pA, pB]);
            assert.equal(mA.status, 'rejected');
            assert.equal(mB.status, 'fulfilled');
            assert.equal((await mem.getIntent('mem-base'))?.status, 'FULFILLING');
            assert.equal((await mem.getIntent('mem-retry-nonce'))?.status, 'SETTLED');
        });

        await st.test('14.9-14.11 atomicRecordSourceSubmission nesting/concurrency, recovery & no false settlement/submission', async () => {
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            const memRepo = new InMemoryCrossChainStateRepository();

            for (const repo of [sqliteRepo, memRepo]) {
                await repo.createIntent(makeIntent('intent-sub-1', 'n-sub-1', 'CREATED'));
                await repo.createStep({
                    stepId: 'step-sub-1',
                    intentId: 'intent-sub-1',
                    stepIndex: 0,
                    type: 'BRIDGE',
                    chainId: 'ethereum',
                    status: 'PENDING',
                    dependsOn: [],
                    createdAt: 1000,
                    updatedAt: 1000
                });

                // Nested inside failing outer tx -> must join safely and roll back
                await assert.rejects(
                    () => repo.runInTransaction(async () => {
                        await repo.atomicRecordSourceSubmission({
                            intentId: 'intent-sub-1',
                            stepId: 'step-sub-1',
                            sourceTxHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
                            providerOrderId: 'order-sub-1',
                            order: makeOrder('order-sub-1', 'intent-sub-1', '0x1111111111111111111111111111111111111111111111111111111111111111')
                        });
                        throw new Error('outer rollback after atomicRecordSourceSubmission');
                    }),
                    /outer rollback after atomicRecordSourceSubmission/
                );

                assert.equal((await repo.getIntent('intent-sub-1'))?.status, 'CREATED');
                assert.equal((await repo.getStep('step-sub-1'))?.status, 'PENDING');
                assert.equal(await repo.getProviderOrder('order-sub-1'), null);

                // Standalone submission after rolled-back attempt commits cleanly
                await repo.atomicRecordSourceSubmission({
                    intentId: 'intent-sub-1',
                    stepId: 'step-sub-1',
                    sourceTxHash: '0x2222222222222222222222222222222222222222222222222222222222222222',
                    providerOrderId: 'order-sub-1',
                    order: makeOrder('order-sub-1', 'intent-sub-1', '0x2222222222222222222222222222222222222222222222222222222222222222')
                });
                assert.equal((await repo.getIntent('intent-sub-1'))?.status, 'FULFILLING');
                assert.equal((await repo.getStep('step-sub-1'))?.status, 'ACTIVE');
                assert.equal((await repo.getProviderOrder('order-sub-1'))?.status, 'FULFILLING');

                // Missing or terminal intent rejects without creating partial order
                await assert.rejects(
                    () => repo.atomicRecordSourceSubmission({
                        intentId: 'missing-intent',
                        stepId: 'step-sub-1',
                        sourceTxHash: '0x3333333333333333333333333333333333333333333333333333333333333333',
                        providerOrderId: 'order-sub-missing',
                        order: makeOrder('order-sub-missing', 'missing-intent', '0x3333333333333333333333333333333333333333333333333333333333333333')
                    }),
                    /intent not found or in terminal state/
                );
                assert.equal(await repo.getProviderOrder('order-sub-missing'), null);
            }

            // Concurrent runInTransaction (failing with barrier) + atomicRecordSourceSubmission (succeeding)
            await sqliteRepo.createIntent(makeIntent('intent-sub-conc-fail', 'n-sub-c1', 'FULFILLING'));
            await sqliteRepo.createIntent(makeIntent('intent-sub-conc-ok', 'n-sub-c2', 'CREATED'));
            await sqliteRepo.createStep({
                stepId: 'step-sub-c2',
                intentId: 'intent-sub-conc-ok',
                stepIndex: 0,
                type: 'BRIDGE',
                chainId: 'ethereum',
                status: 'PENDING',
                dependsOn: [],
                createdAt: 1000,
                updatedAt: 1000
            });

            let releaseBlock!: () => void;
            const blockGate = new Promise<void>((res) => { releaseBlock = res; });
            let markIn!: () => void;
            const inGate = new Promise<void>((res) => { markIn = res; });

            const concurrentTx = sqliteRepo.runInTransaction(async () => {
                await sqliteRepo.updateIntent('intent-sub-conc-fail', { status: 'SETTLED' });
                markIn();
                await blockGate;
                throw new Error('concurrent tx rollback');
            });
            await inGate;
            const concurrentSub = sqliteRepo.atomicRecordSourceSubmission({
                intentId: 'intent-sub-conc-ok',
                stepId: 'step-sub-c2',
                sourceTxHash: '0x4444444444444444444444444444444444444444444444444444444444444444',
                providerOrderId: 'order-sub-c2',
                order: makeOrder('order-sub-c2', 'intent-sub-conc-ok', '0x4444444444444444444444444444444444444444444444444444444444444444')
            });
            releaseBlock();
            const [rTx, rSub] = await Promise.allSettled([concurrentTx, concurrentSub]);
            assert.equal(rTx.status, 'rejected');
            assert.equal(rSub.status, 'fulfilled');
            assert.equal((await sqliteRepo.getIntent('intent-sub-conc-fail'))?.status, 'FULFILLING');
            assert.equal((await sqliteRepo.getIntent('intent-sub-conc-ok'))?.status, 'FULFILLING');

            // No false settlement when getSettlement throws inside runRepoTx (F2 coupled fix in CrossChainStatusReconciler)
            const reconcileQuote = {
                provider: 'across',
                providerName: 'Across',
                sourceChainId: 'ethereum',
                destinationChainId: 'arbitrum',
                sourceToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', chainId: 'ethereum' },
                destinationToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', chainId: 'arbitrum' },
                sourceAmountRaw: '1000000',
                destinationAmountRaw: '995000',
                minDestinationAmountRaw: '990000',
                recipient: '0x1111111111111111111111111111111111111111'
            };
            const fillTxHash = '0x6666666666666666666666666666666666666666666666666666666666666666';
            await sqliteRepo.createProviderOrder({
                ...makeOrder('ord-reconcile-err', 'intent-sub-1', '0x5555555555555555555555555555555555555555555555555555555555555555'),
                quoteJson: JSON.stringify(reconcileQuote),
                destinationTxHash: fillTxHash
            });

            const origGetSettlement = sqliteRepo.getSettlement.bind(sqliteRepo);
            let getSettlementCalls = 0;
            sqliteRepo.getSettlement = async (id: string) => {
                getSettlementCalls += 1;
                if (getSettlementCalls === 2) {
                    throw new Error('simulated sqlite read I/O failure');
                }
                return origGetSettlement(id);
            };
            const destReceipt = {
                transactionHash: fillTxHash,
                status: 1,
                blockNumber: 123456,
                logs: [
                    {
                        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                        topics: [
                            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                            '0x0000000000000000000000009999999999999999999999999999999999999999',
                            '0x0000000000000000000000001111111111111111111111111111111111111111'
                        ],
                        data: '0x' + BigInt('995000').toString(16).padStart(64, '0')
                    }
                ]
            };
            const rpcClient = {
                getTransactionReceipt: async () => destReceipt,
                getBlockNumber: async () => 123500
            } as any;
            const aggregator = {
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'DESTINATION_FILLED',
                        destinationTxHash: fillTxHash,
                        timestamp: Date.now()
                    })
                })
            } as any;
            const reconciler = new CrossChainStatusReconciler({
                repository: sqliteRepo,
                rpcClient,
                aggregator
            });
            const failedReconcile = await reconciler.reconcileOrder('ord-reconcile-err');
            sqliteRepo.getSettlement = origGetSettlement;
            assert.equal(failedReconcile.actionTaken, 'SETTLEMENT_PERSISTENCE_FAILED');
            assert.notEqual(failedReconcile.status, 'SETTLED');
            assert.equal((await sqliteRepo.getProviderOrder('ord-reconcile-err'))?.status, 'FULFILLING');

            // Recovery after rolled-back partial failure succeeds deterministically without false settlement
            const retryReconcile = await reconciler.reconcileOrder('ord-reconcile-err');
            assert.equal(retryReconcile.status, 'SETTLED');
            assert.equal((await sqliteRepo.getSettlement('intent-sub-1'))?.verified, true);
            const recoveryEngine = new CrossChainRecoveryEngine({
                repository: sqliteRepo,
                rpcClient,
                aggregator,
                rpcProviders: { ethereum: rpcClient, arbitrum: rpcClient }
            });
            const recovered = await recoveryEngine.recoverIntent('intent-sub-1');
            assert.equal(recovered.reconciledStatus, 'SETTLED');
            assert.equal(recovered.actionTaken, 'ALREADY_SETTLED_PRESERVED');
            sqliteRepo.close();
        });
    });

    await t.test('15. Task 116: Repository-Wide Shared-Connection Operation Gate, L1 Un-awaited Child & Stale Context', async (st) => {
        const makeIntent116 = (intentId: string, nonce: string, status: PersistentIntent['status'] = 'FULFILLING'): PersistentIntent => ({
            intentId,
            userAddress: '0x1111111111111111111111111111111111111111',
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            sourceTokenAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
            sourceTokenSymbol: 'USDC',
            destinationTokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
            destinationTokenSymbol: 'USDC',
            amountInRaw: '1000000',
            expectedAmountOutRaw: '995000',
            minAmountOutRaw: '990000',
            provider: 'across',
            routeId: `route-${intentId}`,
            nonce,
            deadline: Math.floor(Date.now() / 1000) + 3600,
            status,
            createdAt: 1000,
            updatedAt: 1000
        });

        const makeOrder116 = (orderId: string, intentId: string, sourceTxHash: string): PersistentProviderOrder => ({
            orderId,
            intentId,
            provider: 'across',
            sourceChainId: 'ethereum',
            destinationChainId: 'arbitrum',
            sourceTxHash,
            recipient: '0x1111111111111111111111111111111111111111',
            quoteJson: JSON.stringify({ destinationAmountRaw: '995000' }),
            status: 'FULFILLING',
            createdAt: 1000,
            updatedAt: 1000
        });

        await st.test('15.1-15.2 & 15.8-15.9 SQLite independent reads & writes wait behind yielded root tx (no dirty reads, no lost writes on rollback)', async () => {
            const repo = new SQLiteCrossChainStateRepository(':memory:');
            await repo.createIntent(makeIntent116('sq-tx-intent', 'sq-n1', 'FULFILLING'));
            await repo.createIntent(makeIntent116('sq-ind-intent', 'sq-n2', 'FULFILLING'));

            // Yielded root rollback: independent read AND independent write must queue behind rollback
            let markEntered!: () => void;
            const entered = new Promise<void>((res) => { markEntered = res; });
            let releaseTx!: () => void;
            const gate = new Promise<void>((res) => { releaseTx = res; });

            const events: string[] = [];
            const rootRollbackTx = repo.runInTransaction(async () => {
                events.push('tx:write');
                await repo.updateIntent('sq-tx-intent', { status: 'SETTLED' });
                markEntered();
                await gate;
                events.push('tx:rollback');
                throw new Error('deliberate root rollback');
            });

            await entered;

            const indRead = repo.getIntent('sq-tx-intent').then((val) => {
                events.push(`indRead:${val?.status}`);
                return val;
            });
            const indWrite = repo.updateIntent('sq-ind-intent', { status: 'SETTLED' }).then((val) => {
                events.push(`indWrite:${val.status}`);
                return val;
            });
            const indSettlementWrite = repo.recordSettlement({
                intentId: 'sq-ind-intent',
                destinationTxHash: '0x7777777777777777777777777777777777777777777777777777777777777777',
                destinationChainId: 'arbitrum',
                tokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                tokenSymbol: 'USDC',
                recipient: '0x1111111111111111111111111111111111111111',
                expectedAmountRaw: '995000',
                actualAmountRaw: '995000',
                verified: true,
                verifiedAt: 1000
            }).then(() => events.push('indSettlement:done'));

            await new Promise((r) => setTimeout(r, 15));
            assert.deepEqual(events, ['tx:write'], 'Independent reads/writes must remain blocked while SQLite root tx is active');

            releaseTx();
            const [rTx, readVal, writeVal] = await Promise.all([
                rootRollbackTx.catch(() => 'ROLLED_BACK'),
                indRead,
                indWrite,
                indSettlementWrite
            ]);
            assert.equal(rTx, 'ROLLED_BACK');
            assert.equal(readVal?.status, 'FULFILLING', 'Independent read must never see uncommitted dirty tx state');
            assert.equal(writeVal.status, 'SETTLED');
            assert.deepEqual(events, ['tx:write', 'tx:rollback', 'indRead:FULFILLING', 'indWrite:SETTLED', 'indSettlement:done']);
            assert.equal((await repo.getIntent('sq-tx-intent'))?.status, 'FULFILLING');
            assert.equal((await repo.getIntent('sq-ind-intent'))?.status, 'SETTLED');
            assert.equal((await repo.getSettlement('sq-ind-intent'))?.verified, true);

            // Yielded root commit: waiting independent read sees final committed settlement state
            let markCommitEntered!: () => void;
            const commitEntered = new Promise<void>((res) => { markCommitEntered = res; });
            let releaseCommit!: () => void;
            const commitGate = new Promise<void>((res) => { releaseCommit = res; });

            const rootCommitTx = repo.runInTransaction(async () => {
                await repo.updateIntent('sq-tx-intent', { status: 'SETTLED' });
                await repo.recordSettlement({
                    intentId: 'sq-tx-intent',
                    destinationTxHash: '0x8888888888888888888888888888888888888888888888888888888888888888',
                    destinationChainId: 'arbitrum',
                    tokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                    tokenSymbol: 'USDC',
                    recipient: '0x1111111111111111111111111111111111111111',
                    expectedAmountRaw: '995000',
                    actualAmountRaw: '995000',
                    verified: true,
                    verifiedAt: 1001
                });
                markCommitEntered();
                await commitGate;
                return 'COMMITTED';
            });
            await commitEntered;
            let waitingReadSettled = false;
            const waitingSettlementRead = repo.getSettlement('sq-tx-intent').then((s) => {
                waitingReadSettled = true;
                return s;
            });
            await new Promise((r) => setTimeout(r, 15));
            assert.equal(waitingReadSettled, false, 'Independent read must wait for root commit');
            releaseCommit();
            const [commitRes, postCommitSettlement] = await Promise.all([rootCommitTx, waitingSettlementRead]);
            assert.equal(commitRes, 'COMMITTED');
            assert.equal(waitingReadSettled, true);
            assert.equal(postCommitSettlement?.verified, true);
            repo.close();
        });

        await st.test('15.3-15.4 & 15.8 InMemory independent reads & writes wait behind yielded root tx (no dirty reads, no snapshot erasure)', async () => {
            const mem = new InMemoryCrossChainStateRepository();
            await mem.createIntent(makeIntent116('mem-tx-intent', 'm-n1', 'FULFILLING'));
            await mem.createIntent(makeIntent116('mem-ind-intent', 'm-n2', 'FULFILLING'));

            let markEntered!: () => void;
            const entered = new Promise<void>((res) => { markEntered = res; });
            let releaseTx!: () => void;
            const gate = new Promise<void>((res) => { releaseTx = res; });

            const events: string[] = [];
            const rootFailTx = mem.runInTransaction(async () => {
                events.push('memTx:write');
                await mem.updateIntent('mem-tx-intent', { status: 'SETTLED' });
                markEntered();
                await gate;
                events.push('memTx:rollback');
                throw new Error('inmem deliberate rollback');
            });

            await entered;
            const indRead = mem.getIntent('mem-tx-intent').then((val) => {
                events.push(`memRead:${val?.status}`);
                return val;
            });
            const indWrite = mem.recordSettlement({
                intentId: 'mem-ind-intent',
                destinationTxHash: '0x9999999999999999999999999999999999999999999999999999999999999999',
                destinationChainId: 'arbitrum',
                tokenAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                tokenSymbol: 'USDC',
                recipient: '0x1111111111111111111111111111111111111111',
                expectedAmountRaw: '995000',
                actualAmountRaw: '995000',
                verified: true,
                verifiedAt: 1002
            }).then(() => events.push('memIndWrite:done'));

            await new Promise((r) => setTimeout(r, 15));
            assert.deepEqual(events, ['memTx:write'], 'InMemory independent read/write must wait behind active tx');

            releaseTx();
            const [rTx, readVal] = await Promise.all([
                rootFailTx.catch(() => 'ROLLED_BACK'),
                indRead,
                indWrite
            ]);
            assert.equal(rTx, 'ROLLED_BACK');
            assert.equal(readVal?.status, 'FULFILLING');
            assert.equal((await mem.getIntent('mem-tx-intent'))?.status, 'FULFILLING');
            assert.equal((await mem.getSettlement('mem-ind-intent'))?.verified, true, 'Rollback restoreSnapshot must never erase subsequent waiting independent writes');
        });

        await st.test('15.5-15.6 & 15.10-15.11 Concurrent independent ops, same-context nesting without self-deadlock, and error queue recovery', async () => {
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            const memRepo = new InMemoryCrossChainStateRepository();

            for (const repo of [sqliteRepo, memRepo]) {
                const plan: ExecutionPlan = {
                    planId: 'plan-116-conc',
                    routeId: 'route-116-conc',
                    routeType: 'CROSS_CHAIN_DIRECT',
                    sourceChainId: 'ethereum',
                    destinationChainId: 'arbitrum',
                    tokenIn: {
                        address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
                        symbol: 'USDC',
                        name: 'USD Coin',
                        decimals: 6,
                        chainId: 'ethereum',
                        verificationTier: 'VERIFIED_CANONICAL'
                    },
                    tokenOut: {
                        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                        symbol: 'USDC',
                        name: 'USD Coin',
                        decimals: 6,
                        chainId: 'arbitrum',
                        verificationTier: 'VERIFIED_CANONICAL'
                    },
                    expectedAmountInRaw: '1000000',
                    expectedAmountOutRaw: '995000',
                    minimumAmountOutRaw: '990000',
                    steps: [
                        {
                            id: 'step-116-bridge',
                            type: 'BRIDGE_DEPOSIT',
                            title: 'Bridge',
                            description: 'Bridge USDC',
                            chainId: 'ethereum',
                            numericChainId: 1,
                            executionEnvironment: 'EVM',
                            status: 'PENDING',
                            dependencies: [],
                            retryPolicy: { maxRetries: 1, backoffMs: 100, timeoutMs: 1000 }
                        }
                    ],
                    diagnostics: [],
                    isExecutable: true,
                    currentStepIndex: 0,
                    overallStatus: 'EXECUTING',
                    createdAt: 1000,
                    updatedAt: 1000
                };

                // Same-context compound & nested calls (saveExecutionPlan, savePlanStep, updatePlanStep, listActiveExecutionPlans, createTransaction, updateTransaction, acquireLease)
                await repo.runInTransaction(async () => {
                    await repo.saveExecutionPlan(plan);
                    await repo.savePlanStep('plan-116-conc', { ...plan.steps[0], status: 'SIMULATING' });
                    await repo.createTransaction({
                        transactionId: 'tx-116-1',
                        planId: 'plan-116-conc',
                        stepId: 'step-116-bridge',
                        chainId: 'ethereum',
                        fromAddress: '0x1111111111111111111111111111111111111111',
                        toAddress: '0x2222222222222222222222222222222222222222',
                        valueWei: '0',
                        calldata: '0x',
                        state: 'BROADCASTING',
                        createdAt: 1000
                    });
                    await repo.updateTransaction('tx-116-1', { state: 'BROADCAST_CONFIRMED' });
                    const active = await repo.listActiveExecutionPlans();
                    assert.equal(active.length, 1);
                    const leased = await repo.acquireLease('lease-116', 'w1', 60000);
                    assert.equal(leased, true);
                });

                // Concurrent mix of independent failing & succeeding operations does not poison queue
                const results = await Promise.allSettled([
                    repo.createIntent(makeIntent116('conc-i1', 'cn-1', 'FULFILLING')),
                    repo.updateIntent('non-existent-intent', { status: 'SETTLED' }),
                    repo.acquireLease('lease-116', 'w2', 60000),
                    repo.getExecutionPlan('plan-116-conc'),
                    repo.updatePlanStep('plan-116-conc', 'step-116-bridge', { status: 'SUCCESS' }),
                    repo.listActiveExecutionPlans()
                ]);
                assert.equal(results[0].status, 'fulfilled');
                assert.equal(results[1].status, 'rejected');
                assert.equal(results[2].status, 'fulfilled');
                if (results[2].status === 'fulfilled') {
                    assert.equal(results[2].value, false);
                }
                assert.equal(results[3].status, 'fulfilled');
                assert.equal(results[4].status, 'fulfilled');
                assert.equal(results[5].status, 'fulfilled');

                // Queue remains healthy after failing updateIntent
                await repo.updateIntent('conc-i1', { status: 'SETTLED' });
                assert.equal((await repo.getIntent('conc-i1'))?.status, 'SETTLED');
            }

            // Explicit COMMIT & ROLLBACK error handling recovery after gated operations
            const db = (sqliteRepo as any).db;
            const origExec = db.exec.bind(db);
            let failCommitOnce = true;
            db.exec = (sql: string) => {
                if (failCommitOnce && sql === 'COMMIT') {
                    failCommitOnce = false;
                    throw new Error('task116 commit failure');
                }
                return origExec(sql);
            };
            await assert.rejects(
                () => sqliteRepo.runInTransaction(async () => {
                    await sqliteRepo.createIntent(makeIntent116('commit-fail-i', 'cf-1', 'FULFILLING'));
                }),
                /task116 commit failure/
            );
            db.exec = origExec;
            assert.equal(await sqliteRepo.getIntent('commit-fail-i'), null);

            sqliteRepo.close();
        });

        await st.test('15.7 & 15.14 L1 Un-awaited nested transaction fails closed & rolls back; stale context writes & reads reject', async () => {
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            const memRepo = new InMemoryCrossChainStateRepository();

            for (const repo of [sqliteRepo, memRepo]) {
                await repo.createIntent(makeIntent116('unawaited-root', 'un-1', 'FULFILLING'));
                await repo.createIntent(makeIntent116('unawaited-child', 'un-2', 'FULFILLING'));

                let releaseOrphanedChild!: () => void;
                const orphanGate = new Promise<void>((res) => { releaseOrphanedChild = res; });
                let childInsideGateReached!: () => void;
                const childInside = new Promise<void>((res) => { childInsideGateReached = res; });
                let unawaitedChildPromise!: Promise<void>;

                await assert.rejects(
                    () => repo.runInTransaction(async () => {
                        await repo.updateIntent('unawaited-root', { status: 'SETTLED' });
                        // Buggy caller forgets to await nested runInTransaction!
                        unawaitedChildPromise = repo.runInTransaction(async () => {
                            childInsideGateReached();
                            await orphanGate;
                            await repo.updateIntent('unawaited-child', { status: 'SETTLED' });
                        });
                        await childInside;
                        // Outer callback returns while nested child is still active
                    }),
                    /Un-awaited nested transaction remained active/
                );

                // Root must NOT commit while child was active — root write was rolled back!
                assert.equal((await repo.getIntent('unawaited-root'))?.status, 'FULFILLING');
                assert.equal((await repo.getIntent('unawaited-child'))?.status, 'FULFILLING');

                // Subsequent top-level transaction starts cleanly without interference from orphaned child
                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('fresh-after-orphan', 'un-3', 'SETTLED'));
                });
                assert.equal((await repo.getIntent('fresh-after-orphan'))?.status, 'SETTLED');

                // Now let orphaned child resume — its late write MUST fail closed in stale/aborted context
                releaseOrphanedChild();
                await assert.rejects(() => unawaitedChildPromise, /stale or completed transaction context|Orphaned nested transaction/i);
                assert.equal((await repo.getIntent('unawaited-child'))?.status, 'FULFILLING');
                assert.equal((await repo.getIntent('fresh-after-orphan'))?.status, 'SETTLED');

                // Stale transaction context: capture late write, late read, and late runInTransaction after root commit
                let triggerStale!: () => void;
                const staleGate = new Promise<void>((res) => { triggerStale = res; });
                let staleWrite!: Promise<any>;
                let staleRead!: Promise<any>;
                let staleTx!: Promise<any>;
                let staleSub!: Promise<any>;

                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('committed-base', 'un-4', 'CREATED'));
                    staleWrite = staleGate.then(() => repo.updateIntent('committed-base', { status: 'FULFILLING' }));
                    staleRead = staleGate.then(() => repo.getIntent('committed-base'));
                    staleTx = staleGate.then(() => repo.runInTransaction(async () => repo.getIntent('committed-base')));
                    staleSub = staleGate.then(() =>
                        repo.atomicRecordSourceSubmission({
                            intentId: 'committed-base',
                            stepId: 'missing-step',
                            sourceTxHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                            providerOrderId: 'stale-ord',
                            order: makeOrder116('stale-ord', 'committed-base', '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
                        })
                    );
                });

                triggerStale();
                await assert.rejects(() => staleWrite, /stale or completed transaction context/i);
                await assert.rejects(() => staleRead, /stale or completed transaction context/i);
                await assert.rejects(() => staleTx, /stale or completed transaction context/i);
                await assert.rejects(() => staleSub, /stale or completed transaction context/i);
                assert.equal((await repo.getIntent('committed-base'))?.status, 'CREATED');
                assert.equal(await repo.getProviderOrder('stale-ord'), null);
            }
            sqliteRepo.close();
        });

        await st.test('15.12-15.13 Concurrent atomicRecordSourceSubmission & settlement persistence with shared-repo reads/writes', async () => {
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            const fillTxHash = '0x6666666666666666666666666666666666666666666666666666666666666666';
            const reconcileQuote = {
                provider: 'across',
                providerName: 'Across',
                sourceChainId: 'ethereum',
                destinationChainId: 'arbitrum',
                sourceToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', chainId: 'ethereum' },
                destinationToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', chainId: 'arbitrum' },
                sourceAmountRaw: '1000000',
                destinationAmountRaw: '995000',
                minDestinationAmountRaw: '990000',
                recipient: '0x1111111111111111111111111111111111111111'
            };

            await sqliteRepo.createIntent(makeIntent116('conc-settle-i', 'cs-1', 'FULFILLING'));
            await sqliteRepo.createProviderOrder({
                ...makeOrder116('conc-settle-ord', 'conc-settle-i', '0x5555555555555555555555555555555555555555555555555555555555555555'),
                quoteJson: JSON.stringify(reconcileQuote),
                destinationTxHash: fillTxHash
            });
            await sqliteRepo.createIntent(makeIntent116('conc-sub-i', 'cs-2', 'CREATED'));
            await sqliteRepo.createStep({
                stepId: 'conc-sub-step',
                intentId: 'conc-sub-i',
                stepIndex: 0,
                type: 'BRIDGE',
                chainId: 'ethereum',
                status: 'PENDING',
                dependsOn: [],
                createdAt: 1000,
                updatedAt: 1000
            });
            await sqliteRepo.createIntent(makeIntent116('conc-telemetry-i', 'cs-3', 'FULFILLING'));

            const destReceipt = {
                transactionHash: fillTxHash,
                status: 1,
                blockNumber: 123456,
                logs: [
                    {
                        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
                        topics: [
                            '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                            '0x0000000000000000000000009999999999999999999999999999999999999999',
                            '0x0000000000000000000000001111111111111111111111111111111111111111'
                        ],
                        data: '0x' + BigInt('995000').toString(16).padStart(64, '0')
                    }
                ]
            };
            const reconciler = new CrossChainStatusReconciler({
                repository: sqliteRepo,
                rpcClient: {
                    getTransactionReceipt: async () => destReceipt,
                    getBlockNumber: async () => 123500
                } as any,
                aggregator: {
                    getProvider: () => ({
                        getStatus: async () => ({
                            state: 'DESTINATION_FILLED',
                            destinationTxHash: fillTxHash,
                            timestamp: Date.now()
                        })
                    })
                } as any
            });

            const [recRes, _subRes, _telRes, settledRead] = await Promise.all([
                reconciler.reconcileOrder('conc-settle-ord'),
                sqliteRepo.atomicRecordSourceSubmission({
                    intentId: 'conc-sub-i',
                    stepId: 'conc-sub-step',
                    sourceTxHash: '0x4444444444444444444444444444444444444444444444444444444444444444',
                    providerOrderId: 'conc-sub-ord',
                    order: makeOrder116('conc-sub-ord', 'conc-sub-i', '0x4444444444444444444444444444444444444444444444444444444444444444')
                }),
                sqliteRepo.updateIntent('conc-telemetry-i', { errorMessage: 'concurrent telemetry update' }),
                sqliteRepo.getSettlement('conc-settle-i')
            ]);

            assert.equal(recRes.status, 'SETTLED');
            assert.ok(settledRead === null || settledRead.verified === true);
            assert.equal((await sqliteRepo.getSettlement('conc-settle-i'))?.verified, true);
            assert.equal((await sqliteRepo.getIntent('conc-sub-i'))?.status, 'FULFILLING');
            assert.equal((await sqliteRepo.getProviderOrder('conc-sub-ord'))?.status, 'FULFILLING');
            assert.equal((await sqliteRepo.getIntent('conc-telemetry-i'))?.errorMessage, 'concurrent telemetry update');
            sqliteRepo.close();
        });

        await st.test('16.1-16.8 L-NEW-1 Three-level root -> mid -> leaf ancestry invalidation & valid deep nesting (SQLite + InMemory)', async () => {
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            const memRepo = new InMemoryCrossChainStateRepository();

            for (const repo of [sqliteRepo, memRepo]) {
                // Case A: Mid starts un-awaited leaf, rolls back (root catches error & stays open).
                // While root is STILL active, resuming leaf must fail closed on reads, writes, nested tx, and savepoint commit.
                let releaseLeafReadWrite!: () => void;
                const leafReadWriteGate = new Promise<void>((res) => { releaseLeafReadWrite = res; });
                let leafEntered!: () => void;
                const leafEnteredPromise = new Promise<void>((res) => { leafEntered = res; });
                let leafProbesCreated!: () => void;
                const leafProbesCreatedPromise = new Promise<void>((res) => { leafProbesCreated = res; });

                let leafReadPromise!: Promise<PersistentIntent | null>;
                let leafWritePromise!: Promise<void>;
                let leafNestedTxPromise!: Promise<void>;
                let leafOuterPromise!: Promise<void>;
                let midCaughtErr: unknown = null;

                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('anc-root-base', 'an-1', 'CREATED'));

                    try {
                        await repo.runInTransaction(async () => {
                            await repo.createIntent(makeIntent116('anc-mid-rolled-back', 'an-2', 'CREATED'));

                            // Mid starts leaf without awaiting it; leaf enters and pauses behind barrier.
                            leafOuterPromise = repo.runInTransaction(async () => {
                                await repo.createIntent(makeIntent116('anc-leaf-pre-abort', 'an-3', 'CREATED'));
                                leafEntered();
                                await leafReadWriteGate;

                                // After mid has rolled back (while root stays active), leaf tries read, write, and 4th-level tx.
                                leafReadPromise = repo.getIntent('anc-root-base');
                                leafWritePromise = repo.createIntent(makeIntent116('anc-leaf-late-write', 'an-4', 'FULFILLING'));
                                leafNestedTxPromise = repo.runInTransaction(async () => {
                                    await repo.updateIntent('anc-root-base', { status: 'SETTLED' });
                                });
                                leafProbesCreated();

                                await Promise.allSettled([leafReadPromise, leafWritePromise, leafNestedTxPromise]);
                            });

                            await leafEnteredPromise;
                            // Mid returns without awaiting leaf -> Un-awaited nested transaction error -> mid rolls back savepoint
                        });
                    } catch (err) {
                        midCaughtErr = err;
                    }

                    // Root caught mid failure and MUST still be active with pre-mid state preserved and mid+leaf state erased.
                    assert.ok(midCaughtErr instanceof Error);
                    assert.match(midCaughtErr.message, /Un-awaited nested transaction remained active/i);
                    assert.equal((await repo.getIntent('anc-root-base'))?.status, 'CREATED');
                    assert.equal(await repo.getIntent('anc-mid-rolled-back'), null);
                    assert.equal(await repo.getIntent('anc-leaf-pre-abort'), null);

                    // Write inside root while leaf is STILL suspended to confirm root remains healthy and isolated
                    await repo.createIntent(makeIntent116('anc-root-after-mid', 'an-5', 'FULFILLING'));

                    // Trigger leaf WHILE root is still open (rootFrame.active === true!)
                    releaseLeafReadWrite();
                    await leafProbesCreatedPromise;

                    await assert.rejects(() => leafReadPromise, /stale or completed transaction context/i);
                    await assert.rejects(() => leafWritePromise, /stale or completed transaction context/i);
                    await assert.rejects(() => leafNestedTxPromise, /stale or completed transaction context/i);
                    await assert.rejects(() => leafOuterPromise, /Orphaned nested transaction rejected after parent transaction closed/i);

                    // Sibling nested transaction under root still succeeds cleanly after mid rollback + orphaned leaf rejection
                    await repo.runInTransaction(async () => {
                        await repo.createIntent(makeIntent116('anc-root-sibling-mid', 'an-6', 'SETTLED'));
                    });
                });

                assert.equal((await repo.getIntent('anc-root-base'))?.status, 'CREATED');
                assert.equal((await repo.getIntent('anc-root-after-mid'))?.status, 'FULFILLING');
                assert.equal((await repo.getIntent('anc-root-sibling-mid'))?.status, 'SETTLED');
                assert.equal(await repo.getIntent('anc-mid-rolled-back'), null);
                assert.equal(await repo.getIntent('anc-leaf-pre-abort'), null);
                assert.equal(await repo.getIntent('anc-leaf-late-write'), null);

                // Case B: Mid fails with an explicit throw and leaf performs NO failing reads/writes,
                // simply trying to return cleanly and commit/release its savepoint while root is still active.
                let releaseCleanLeaf!: () => void;
                const cleanLeafGate = new Promise<void>((res) => { releaseCleanLeaf = res; });
                let cleanLeafEntered!: () => void;
                const cleanLeafEnteredPromise = new Promise<void>((res) => { cleanLeafEntered = res; });
                let cleanLeafPromise!: Promise<string>;
                let caughtExplicitMidErr: unknown = null;

                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('anc2-root', 'an-7', 'CREATED'));

                    try {
                        await repo.runInTransaction(async () => {
                            await repo.createIntent(makeIntent116('anc2-mid', 'an-8', 'CREATED'));
                            cleanLeafPromise = repo.runInTransaction(async () => {
                                await repo.createIntent(makeIntent116('anc2-leaf', 'an-9', 'CREATED'));
                                cleanLeafEntered();
                                await cleanLeafGate;
                                return 'attempted-leaf-commit';
                            });
                            await cleanLeafEnteredPromise;
                            throw new Error('explicit mid failure triggers parent rollback');
                        });
                    } catch (err) {
                        caughtExplicitMidErr = err;
                    }

                    assert.ok(caughtExplicitMidErr instanceof Error);
                    assert.match(caughtExplicitMidErr.message, /explicit mid failure triggers parent rollback/);

                    // Release leaf while root is still open; leaf must NOT release a destroyed savepoint or emit no-such-savepoint
                    releaseCleanLeaf();
                    let orphanRejection: unknown = null;
                    try {
                        await cleanLeafPromise;
                        assert.fail('Expected cleanLeafPromise to fail closed after parent rollback');
                    } catch (err) {
                        orphanRejection = err;
                    }
                    assert.ok(orphanRejection instanceof Error);
                    assert.match(orphanRejection.message, /Orphaned nested transaction rejected after parent transaction closed/i);
                    assert.doesNotMatch(orphanRejection.message, /no such savepoint/i);

                    await repo.updateIntent('anc2-root', { status: 'FULFILLING' });
                });

                assert.equal((await repo.getIntent('anc2-root'))?.status, 'FULFILLING');
                assert.equal(await repo.getIntent('anc2-mid'), null);
                assert.equal(await repo.getIntent('anc2-leaf'), null);

                // Case C: Subsequent independent transaction succeeds cleanly
                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('anc-post-independent', 'an-10', 'SETTLED'));
                });
                assert.equal((await repo.getIntent('anc-post-independent'))?.status, 'SETTLED');

                // Case D: Valid three-level nested transactions commit cleanly (and caught leaf failure rolls back only leaf)
                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('valid3-root', 'an-11', 'CREATED'));
                    await repo.runInTransaction(async () => {
                        await repo.createIntent(makeIntent116('valid3-mid', 'an-12', 'CREATED'));
                        await repo.runInTransaction(async () => {
                            await repo.createIntent(makeIntent116('valid3-leaf', 'an-13', 'SETTLED'));
                            await repo.updateIntent('valid3-mid', { status: 'FULFILLING' });
                        });
                        try {
                            await repo.runInTransaction(async () => {
                                await repo.createIntent(makeIntent116('valid3-leaf-rollback', 'an-14', 'CREATED'));
                                throw new Error('expected inner leaf rollback');
                            });
                        } catch (err: any) {
                            assert.match(err.message, /expected inner leaf rollback/);
                        }
                        await repo.updateIntent('valid3-root', { status: 'FULFILLING' });
                    });
                });

                assert.equal((await repo.getIntent('valid3-root'))?.status, 'FULFILLING');
                assert.equal((await repo.getIntent('valid3-mid'))?.status, 'FULFILLING');
                assert.equal((await repo.getIntent('valid3-leaf'))?.status, 'SETTLED');
                assert.equal(await repo.getIntent('valid3-leaf-rollback'), null);
            }

            sqliteRepo.close();
        });

        await st.test('17.1 Task 120 L-NEW-2 Ancestry defense-in-depth rejects cycles, repeated frames & mismatched root invariants fail-closed', async () => {
            const coord = new RepositoryTransactionCoordinator('DefenseCoord');
            const anyCoord = coord as any;
            const noopHooks = {
                beginRoot: () => 'R',
                commitRoot: () => {},
                rollbackRoot: () => {},
                beginNested: () => 'N',
                commitNested: () => {},
                rollbackNested: () => {}
            };

            // Verify real ALS root + nested execution still validates cleanly while rejecting synthetic corruption
            await coord.runInTransaction(noopHooks, async () => {
                const activeRootTxId: symbol = anyCoord.activeRootTxId;
                const realRootFrame: RepositoryTransactionFrame = anyCoord.txContext.getStore();
                assert.equal(anyCoord.isFrameChainActive(realRootFrame), true);

                await coord.runInTransaction(noopHooks, async () => {
                    const realChildFrame: RepositoryTransactionFrame = anyCoord.txContext.getStore();
                    assert.equal(anyCoord.isFrameChainActive(realChildFrame), true);

                    // 1. Self-cycle
                    const selfCycle: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: realRootFrame,
                        parentFrame: null,
                        depth: 1,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    selfCycle.parentFrame = selfCycle;
                    assert.equal(anyCoord.isFrameChainActive(selfCycle), false);

                    // 2. Two-node mutual cycle & repeated frame identity
                    const cycleA: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: realRootFrame,
                        parentFrame: null,
                        depth: 2,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    const cycleB: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: realRootFrame,
                        parentFrame: cycleA,
                        depth: 1,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    cycleA.parentFrame = cycleB;
                    assert.equal(anyCoord.isFrameChainActive(cycleA), false);

                    // Also prove live txContext rejects immediately without looping if frame parent links are corrupted
                    const savedParent = realChildFrame.parentFrame;
                    realChildFrame.parentFrame = realChildFrame;
                    try {
                        await assert.rejects(
                            () => coord.withOperation('read', () => 'SHOULD_NOT_RUN'),
                            /stale or completed transaction context/i
                        );
                        await assert.rejects(
                            () => coord.runInTransaction(noopHooks, async () => 'SHOULD_NOT_RUN'),
                            /stale or completed transaction context/i
                        );
                    } finally {
                        realChildFrame.parentFrame = savedParent;
                    }
                    // Valid frame works again once intact pointer is restored in-flight
                    assert.equal(await coord.withOperation('read', () => 'OK_READ'), 'OK_READ');

                    // 3. Mismatched rootTxId on intermediate hop
                    const badHopTxIdParent: RepositoryTransactionFrame = {
                        rootTxId: Symbol('alien-root-tx'),
                        rootFrame: realRootFrame,
                        parentFrame: realRootFrame,
                        depth: 1,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    const childUnderBadTxId: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: realRootFrame,
                        parentFrame: badHopTxIdParent,
                        depth: 2,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    assert.equal(anyCoord.isFrameChainActive(childUnderBadTxId), false);

                    // 4. Mismatched rootFrame identity on intermediate hop
                    const foreignRoot: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: null as unknown as RepositoryTransactionFrame,
                        parentFrame: null,
                        depth: 0,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    foreignRoot.rootFrame = foreignRoot;
                    const badHopRootFrameParent: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: foreignRoot,
                        parentFrame: realRootFrame,
                        depth: 1,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    const childUnderForeignRootHop: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: realRootFrame,
                        parentFrame: badHopRootFrameParent,
                        depth: 2,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    assert.equal(anyCoord.isFrameChainActive(childUnderForeignRootHop), false);

                    // 5. Truncated chain terminating at non-root frame (parentFrame === null != expectedRootFrame)
                    const fakeTerminalParent: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: realRootFrame,
                        parentFrame: null,
                        depth: 0,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    const truncatedChild: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: realRootFrame,
                        parentFrame: fakeTerminalParent,
                        depth: 1,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    assert.equal(anyCoord.isFrameChainActive(truncatedChild), false);

                    // 6. Non-monotonic depth
                    const badDepthChild: RepositoryTransactionFrame = {
                        rootTxId: activeRootTxId,
                        rootFrame: realRootFrame,
                        parentFrame: realRootFrame,
                        depth: 3,
                        active: true,
                        activeChildCount: 0,
                        childQueue: Promise.resolve()
                    };
                    assert.equal(anyCoord.isFrameChainActive(badDepthChild), false);
                });
            });
        });

        await st.test('17.2-17.4 & 17.6 Task 120 Queued sibling descendants, pre-aborted depth-4 nesting, clean-child rollback race & same-intentId concurrent submissions (SQLite + InMemory)', async () => {
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            const memRepo = new InMemoryCrossChainStateRepository();

            for (const repo of [sqliteRepo, memRepo]) {
                // Scenario 17.2: Concurrent queued sibling descendants on mid.childQueue when mid aborts while root stays active
                let releaseLeaf1!: () => void;
                const leaf1Gate = new Promise<void>((res) => { releaseLeaf1 = res; });
                let markLeaf1Entered!: () => void;
                const leaf1Entered = new Promise<void>((res) => { markLeaf1Entered = res; });
                let leaf1Outer!: Promise<void>;
                let leaf2Queued!: Promise<void>;
                let leaf2BodyRan = false;
                let midSiblingErr: unknown = null;

                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('q-sib-root', 'qs-1', 'CREATED'));
                    try {
                        await repo.runInTransaction(async () => {
                            await repo.createIntent(makeIntent116('q-sib-mid', 'qs-2', 'CREATED'));
                            leaf1Outer = repo.runInTransaction(async () => {
                                await repo.createIntent(makeIntent116('q-sib-leaf1', 'qs-3', 'CREATED'));
                                markLeaf1Entered();
                                await leaf1Gate;
                            });
                            // Second child queued strictly behind leaf1 on mid.childQueue (waiting at await prevChild)
                            leaf2Queued = repo.runInTransaction(async () => {
                                leaf2BodyRan = true;
                                await repo.createIntent(makeIntent116('q-sib-leaf2', 'qs-4', 'CREATED'));
                            });
                            await leaf1Entered;
                            throw new Error('mid abort with active leaf1 and queued leaf2');
                        });
                    } catch (err) {
                        midSiblingErr = err;
                    }

                    assert.match((midSiblingErr as Error).message, /mid abort with active leaf1 and queued leaf2/);
                    assert.equal(await repo.getIntent('q-sib-mid'), null);
                    assert.equal(await repo.getIntent('q-sib-leaf1'), null);

                    // Release leaf1 while root stays open; leaf1 rejects at savepoint commit, then leaf2 dequeues & rejects before beginNested!
                    releaseLeaf1();
                    await assert.rejects(() => leaf1Outer, /Orphaned nested transaction rejected after parent transaction closed/i);
                    await assert.rejects(() => leaf2Queued, /Nested transaction rejected after parent transaction closed/i);
                    assert.equal(leaf2BodyRan, false, 'Queued leaf2 callback must never execute after mid rolled back');

                    await repo.updateIntent('q-sib-root', { status: 'FULFILLING' });
                });

                assert.equal((await repo.getIntent('q-sib-root'))?.status, 'FULFILLING');
                assert.equal(await repo.getIntent('q-sib-mid'), null);
                assert.equal(await repo.getIntent('q-sib-leaf1'), null);
                assert.equal(await repo.getIntent('q-sib-leaf2'), null);

                // Scenario 17.3: Pre-aborted depth-4 nested transaction (root -> mid -> leaf -> grandleaf)
                let releaseD4!: () => void;
                const d4Gate = new Promise<void>((res) => { releaseD4 = res; });
                let markD4Entered!: () => void;
                const d4Entered = new Promise<void>((res) => { markD4Entered = res; });
                let markD4ProbesDone!: () => void;
                const d4ProbesDone = new Promise<void>((res) => { markD4ProbesDone = res; });
                let d4LeafOuter!: Promise<void>;
                let d4GrandOuter!: Promise<void>;
                let d4GrandRead!: Promise<PersistentIntent | null>;
                let d4GrandWrite!: Promise<void>;
                let d4MidErr: unknown = null;

                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('d4-root', 'd4-1', 'CREATED'));
                    try {
                        await repo.runInTransaction(async () => {
                            await repo.createIntent(makeIntent116('d4-mid', 'd4-2', 'CREATED'));
                            d4LeafOuter = repo.runInTransaction(async () => {
                                await repo.createIntent(makeIntent116('d4-leaf', 'd4-3', 'CREATED'));
                                d4GrandOuter = repo.runInTransaction(async () => {
                                    await repo.createIntent(makeIntent116('d4-grand', 'd4-4', 'CREATED'));
                                    markD4Entered();
                                    await d4Gate;

                                    d4GrandRead = repo.getIntent('d4-root');
                                    d4GrandWrite = repo.createIntent(makeIntent116('d4-grand-late', 'd4-5', 'FULFILLING'));
                                    markD4ProbesDone();
                                    await Promise.allSettled([d4GrandRead, d4GrandWrite]);
                                });
                                await d4GrandOuter;
                            });
                            await d4Entered;
                            throw new Error('mid abort while depth-4 grandleaf suspended');
                        });
                    } catch (err) {
                        d4MidErr = err;
                    }

                    assert.match((d4MidErr as Error).message, /mid abort while depth-4 grandleaf suspended/);
                    assert.equal(await repo.getIntent('d4-mid'), null);
                    assert.equal(await repo.getIntent('d4-leaf'), null);
                    assert.equal(await repo.getIntent('d4-grand'), null);

                    releaseD4();
                    await d4ProbesDone;
                    await assert.rejects(() => d4GrandRead, /stale or completed transaction context/i);
                    await assert.rejects(() => d4GrandWrite, /stale or completed transaction context/i);
                    await assert.rejects(() => d4GrandOuter, /Orphaned nested transaction rejected after parent transaction closed/i);
                    await assert.rejects(() => d4LeafOuter, /Orphaned nested transaction rejected after parent transaction closed/i);

                    await repo.createIntent(makeIntent116('d4-root-after', 'd4-6', 'SETTLED'));
                });

                assert.equal((await repo.getIntent('d4-root'))?.status, 'CREATED');
                assert.equal((await repo.getIntent('d4-root-after'))?.status, 'SETTLED');
                assert.equal(await repo.getIntent('d4-mid'), null);
                assert.equal(await repo.getIntent('d4-leaf'), null);
                assert.equal(await repo.getIntent('d4-grand'), null);
                assert.equal(await repo.getIntent('d4-grand-late'), null);

                // Scenario 17.4: Parent rollback racing directly with clean child microtask completion
                let releaseRaceLeaf!: () => void;
                const raceLeafGate = new Promise<void>((res) => { releaseRaceLeaf = res; });
                let markRaceLeafEntered!: () => void;
                const raceLeafEntered = new Promise<void>((res) => { markRaceLeafEntered = res; });
                let raceLeafPromise!: Promise<string>;
                let raceMidErr: unknown = null;

                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('race-root', 'rc-1', 'CREATED'));
                    try {
                        await repo.runInTransaction(async () => {
                            await repo.createIntent(makeIntent116('race-mid', 'rc-2', 'CREATED'));
                            raceLeafPromise = repo.runInTransaction(async () => {
                                await repo.createIntent(makeIntent116('race-leaf', 'rc-3', 'CREATED'));
                                markRaceLeafEntered();
                                await raceLeafGate;
                                return 'CLEAN_MICROTASK_COMPLETION';
                            });
                            await raceLeafEntered;
                            // Schedule clean child continuation right as parent synchronously throws & rolls back
                            releaseRaceLeaf();
                            throw new Error('race mid synchronous rollback');
                        });
                    } catch (err) {
                        raceMidErr = err;
                    }

                    assert.match((raceMidErr as Error).message, /race mid synchronous rollback/);
                    let raceLeafErr: unknown = null;
                    try {
                        await raceLeafPromise;
                        assert.fail('Raced clean child completion must fail closed after mid rollback');
                    } catch (err) {
                        raceLeafErr = err;
                    }
                    assert.ok(raceLeafErr instanceof Error);
                    assert.match(raceLeafErr.message, /Orphaned nested transaction rejected after parent transaction closed/i);
                    assert.doesNotMatch(raceLeafErr.message, /no such savepoint/i);
                    await repo.createIntent(makeIntent116('race-root-after', 'rc-4', 'SETTLED'));
                });

                assert.equal((await repo.getIntent('race-root-after'))?.status, 'SETTLED');
                assert.equal(await repo.getIntent('race-mid'), null);
                assert.equal(await repo.getIntent('race-leaf'), null);

                // Scenario 17.6: Concurrent atomicRecordSourceSubmission calls using the same intentId
                await repo.createIntent(makeIntent116('same-sub-i', 'ss-1', 'CREATED'));
                await repo.createStep({
                    stepId: 'same-sub-step',
                    intentId: 'same-sub-i',
                    stepIndex: 0,
                    type: 'BRIDGE',
                    chainId: 'ethereum',
                    status: 'PENDING',
                    dependsOn: [],
                    createdAt: 1000,
                    updatedAt: 1000
                });

                let markHoldIn!: () => void;
                const holdEntered = new Promise<void>((res) => { markHoldIn = res; });
                let releaseHold!: () => void;
                const holdGate = new Promise<void>((res) => { releaseHold = res; });

                const holdingTx = repo.runInTransaction(async () => {
                    markHoldIn();
                    await holdGate;
                });
                await holdEntered;

                const subHash1 = '0x1111111111111111111111111111111111111111111111111111111111111111';
                const subHash2 = '0x2222222222222222222222222222222222222222222222222222222222222222';
                const subHash3 = '0x3333333333333333333333333333333333333333333333333333333333333333';

                const sub1 = repo.atomicRecordSourceSubmission({
                    intentId: 'same-sub-i',
                    stepId: 'same-sub-step',
                    sourceTxHash: subHash1,
                    providerOrderId: 'same-ord-1',
                    order: makeOrder116('same-ord-1', 'same-sub-i', subHash1)
                });
                const sub2 = repo.atomicRecordSourceSubmission({
                    intentId: 'same-sub-i',
                    stepId: 'same-sub-step',
                    sourceTxHash: subHash2,
                    providerOrderId: 'same-ord-2',
                    order: makeOrder116('same-ord-2', 'same-sub-i', subHash2)
                });
                const settleQueued = repo.updateIntent('same-sub-i', { status: 'SETTLED', destinationTxHash: subHash3 });
                const postSettleSub = repo.atomicRecordSourceSubmission({
                    intentId: 'same-sub-i',
                    stepId: 'same-sub-step',
                    sourceTxHash: subHash3,
                    providerOrderId: 'same-ord-3',
                    order: makeOrder116('same-ord-3', 'same-sub-i', subHash3)
                });

                releaseHold();
                const [, r1, r2, rSettle, rPost] = await Promise.allSettled([
                    holdingTx,
                    sub1,
                    sub2,
                    settleQueued,
                    postSettleSub
                ]);
                assert.equal(r1.status, 'fulfilled');
                assert.equal(r2.status, 'fulfilled');
                assert.equal(rSettle.status, 'fulfilled');
                assert.equal(rPost.status, 'rejected', 'Submission queued after SETTLED must reject fail-closed');
                assert.match((rPost as PromiseRejectedResult).reason.message, /terminal state/i);

                assert.equal((await repo.getIntent('same-sub-i'))?.status, 'SETTLED');
                assert.equal((await repo.getStep('same-sub-step'))?.status, 'ACTIVE');
                assert.equal((await repo.getProviderOrder('same-ord-1'))?.status, 'FULFILLING');
                assert.equal((await repo.getProviderOrder('same-ord-2'))?.status, 'FULFILLING');
                assert.equal(await repo.getProviderOrder('same-ord-3'), null);

                // Subsequent independent transaction succeeds cleanly after every scenario
                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('t120-post-ok', 'ok-120', 'SETTLED'));
                });
                assert.equal((await repo.getIntent('t120-post-ok'))?.status, 'SETTLED');
            }

            sqliteRepo.close();
        });

        await st.test('17.5 Task 120 SQLite ROLLBACK waiter ordering & queue recovery', async () => {
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            await sqliteRepo.createIntent(makeIntent116('rbw-tx', 'rbw-1', 'FULFILLING'));
            await sqliteRepo.createIntent(makeIntent116('rbw-ind', 'rbw-2', 'FULFILLING'));

            const db = (sqliteRepo as any).db;
            const origExec = db.exec.bind(db);
            const origConsoleError = console.error;
            const loggedErrs: any[] = [];
            console.error = (...args: any[]) => loggedErrs.push(args);

            const rbTriggerErr = new Error('task120 primary callback failure');
            const rbExecErr = new Error('task120 synthetic ROLLBACK io error');

            let markEntered!: () => void;
            const entered = new Promise<void>((res) => { markEntered = res; });
            let releaseTx!: () => void;
            const gate = new Promise<void>((res) => { releaseTx = res; });

            const events: string[] = [];
            let failNextRollback = true;
            db.exec = (sql: string) => {
                if (failNextRollback && sql === 'ROLLBACK') {
                    failNextRollback = false;
                    origExec(sql);
                    events.push('tx:rollback-throws');
                    throw rbExecErr;
                }
                return origExec(sql);
            };

            const failingTx = sqliteRepo.runInTransaction(async () => {
                events.push('tx:write');
                await sqliteRepo.updateIntent('rbw-tx', { status: 'SETTLED' });
                markEntered();
                await gate;
                throw rbTriggerErr;
            });

            await entered;

            const waitingRead = sqliteRepo.getIntent('rbw-tx').then((val) => {
                events.push(`waiter:read:${val?.status}`);
                return val;
            });
            const waitingWrite = sqliteRepo.updateIntent('rbw-ind', { status: 'SETTLED' }).then((val) => {
                events.push(`waiter:write:${val.status}`);
                return val;
            });
            const waitingTx = sqliteRepo.runInTransaction(async () => {
                await sqliteRepo.createIntent(makeIntent116('rbw-after', 'rbw-3', 'SETTLED'));
                return 'RECOVERY_TX_OK';
            }).then((res) => {
                events.push('waiter:tx:done');
                return res;
            });

            await new Promise((r) => setTimeout(r, 15));
            assert.deepEqual(events, ['tx:write'], 'All waiters must stay blocked until tx rollback completes');

            releaseTx();

            let caughtTxErr: any = null;
            try {
                await failingTx;
                assert.fail('Expected failingTx to reject');
            } catch (err) {
                caughtTxErr = err;
            } finally {
                db.exec = origExec;
                console.error = origConsoleError;
            }

            const [readRes, writeRes, txRes] = await Promise.all([waitingRead, waitingWrite, waitingTx]);
            assert.equal(caughtTxErr, rbTriggerErr);
            assert.equal((caughtTxErr as any).rollbackFailed, true);
            assert.equal((caughtTxErr as any).rollbackError, rbExecErr);
            assert.ok(loggedErrs.length >= 1);

            assert.deepEqual(events, [
                'tx:write',
                'tx:rollback-throws',
                'waiter:read:FULFILLING',
                'waiter:write:SETTLED',
                'waiter:tx:done'
            ]);
            assert.equal(readRes?.status, 'FULFILLING');
            assert.equal(writeRes.status, 'SETTLED');
            assert.equal(txRes, 'RECOVERY_TX_OK');
            assert.equal((await sqliteRepo.getIntent('rbw-after'))?.status, 'SETTLED');

            sqliteRepo.close();
        });

        await st.test('18.1 Task 123 L2-A ALS-unavailable transaction isolation, non-deadlock nested rejection & queue recovery', async () => {
            // 1. Real browser DOM simulation (`window` defined -> createTransactionAsyncStorage returns null)
            const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
            const prevWindow = (globalThis as any).window;
            let browserRepo: InMemoryCrossChainStateRepository;
            try {
                (globalThis as any).window = {};
                browserRepo = new InMemoryCrossChainStateRepository();
            } finally {
                if (hadWindow) {
                    (globalThis as any).window = prevWindow;
                } else {
                    delete (globalThis as any).window;
                }
            }
            assert.equal((browserRepo as any).txCoordinator.txContext, null, 'Browser DOM runtime must resolve txContext to null');

            await browserRepo.createIntent(makeIntent116('l2-parent', 'l2-1', 'FULFILLING'));
            await browserRepo.createIntent(makeIntent116('l2-unrelated', 'l2-2', 'FULFILLING'));

            let markEntered!: () => void;
            const entered = new Promise<void>((res) => { markEntered = res; });
            let releaseRoot!: () => void;
            const rootGate = new Promise<void>((res) => { releaseRoot = res; });

            let nestedStatus: 'pending' | 'fulfilled' | 'rejected' = 'pending';
            let nestedErr: unknown = null;
            let unrelatedWriteStatus: 'pending' | 'fulfilled' | 'rejected' = 'pending';
            let unrelatedWriteErr: unknown = null;
            let unrelatedReadStatus: 'pending' | 'fulfilled' | 'rejected' = 'pending';
            let unrelatedReadErr: unknown = null;
            let nestedPromise!: Promise<void>;

            const rootTx = browserRepo.runInTransaction(async () => {
                // Nested runInTransaction inside ALS-absent runtime MUST reject promptly (never deadlock txQueue)
                nestedPromise = browserRepo.runInTransaction(async () => 'SHOULD_NOT_RUN')
                    .then(
                        () => { nestedStatus = 'fulfilled'; },
                        (err) => { nestedStatus = 'rejected'; nestedErr = err; }
                    );
                markEntered();
                await rootGate;
                throw new Error('l2 intentional root rollback');
            });

            await entered;

            // Unrelated concurrent read/write while ALS-absent root tx is active must NOT bypass serialization boundary
            const unrelatedWrite = browserRepo.updateIntent('l2-unrelated', { status: 'SETTLED' })
                .then(
                    () => { unrelatedWriteStatus = 'fulfilled'; },
                    (err) => { unrelatedWriteStatus = 'rejected'; unrelatedWriteErr = err; }
                );
            const unrelatedRead = browserRepo.getIntent('l2-parent')
                .then(
                    () => { unrelatedReadStatus = 'fulfilled'; },
                    (err) => { unrelatedReadStatus = 'rejected'; unrelatedReadErr = err; }
                );

            for (let i = 0; i < 6; i++) {
                await Promise.resolve();
            }

            try {
                assert.equal(nestedStatus, 'rejected', 'Unsupported nested tx in ALS-absent runtime must fail promptly without deadlocking');
                assert.match((nestedErr as Error)?.message || '', /AsyncLocalStorage/i);
                assert.equal(unrelatedWriteStatus, 'rejected', 'Unrelated write must not bypass active ALS-absent transaction');
                assert.match((unrelatedWriteErr as Error)?.message || '', /AsyncLocalStorage/i);
                assert.equal(unrelatedReadStatus, 'rejected', 'Unrelated read must not bypass active ALS-absent transaction');
                assert.match((unrelatedReadErr as Error)?.message || '', /AsyncLocalStorage/i);
            } finally {
                releaseRoot();
            }
            await Promise.allSettled([nestedPromise, unrelatedWrite, unrelatedRead]);
            await assert.rejects(() => rootTx, /l2 intentional root rollback/);

            // Parent & unrelated records remain cleanly intact; queue recovers completely for subsequent operations
            assert.equal((await browserRepo.getIntent('l2-parent'))?.status, 'FULFILLING');
            assert.equal((await browserRepo.getIntent('l2-unrelated'))?.status, 'FULFILLING');
            await browserRepo.updateIntent('l2-unrelated', { status: 'SETTLED' });
            assert.equal((await browserRepo.getIntent('l2-unrelated'))?.status, 'SETTLED');
            await browserRepo.runInTransaction(async () => 'POST_BROWSER_TX_OK');

            // 2. Standalone coordinator with SQLite-like hooks when txContext === null: failed nesting does not corrupt parent
            const coord = new RepositoryTransactionCoordinator('BrowserSQLiteLikeHooks');
            (coord as any).txContext = null;
            let begunRoot = 0;
            let committedRoot = 0;
            let rolledBackRoot = 0;
            let begunNested = 0;
            const hooks = {
                beginRoot: () => { begunRoot += 1; return 'ROOT'; },
                commitRoot: () => { committedRoot += 1; },
                rollbackRoot: () => { rolledBackRoot += 1; },
                beginNested: () => { begunNested += 1; return 'SP'; },
                commitNested: () => {},
                rollbackNested: () => {}
            };

            const coordResult = await coord.runInTransaction(hooks, async () => {
                await assert.rejects(
                    () => coord.runInTransaction(hooks, async () => 'NESTED'),
                    /AsyncLocalStorage/i
                );
                return 'PARENT_COMMITTED';
            });
            assert.equal(coordResult, 'PARENT_COMMITTED');
            assert.equal(begunRoot, 1);
            assert.equal(committedRoot, 1);
            assert.equal(rolledBackRoot, 0);
            assert.equal(begunNested, 0, 'Rejected ALS-absent nested tx must never invoke beginNested');
            assert.equal(await coord.runInTransaction(hooks, async () => 'SUBSEQUENT_OK'), 'SUBSEQUENT_OK');
            assert.equal(committedRoot, 2);

            // 3. Verify normal Node AsyncLocalStorage nested behavior on SQLite + InMemory stays untouched
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            const memRepo = new InMemoryCrossChainStateRepository();
            for (const repo of [sqliteRepo, memRepo]) {
                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('node-als-r', 'na-1', 'CREATED'));
                    await repo.runInTransaction(async () => {
                        await repo.updateIntent('node-als-r', { status: 'FULFILLING' });
                    });
                });
                assert.equal((await repo.getIntent('node-als-r'))?.status, 'FULFILLING');
            }
            sqliteRepo.close();
        });

        await st.test('18.2 Task 123 L3-A & L3-B atomicRecordSourceSubmission providerOrderId mismatch, SETTLED order protection, idempotent retries & missing stepId no-op (SQLite + InMemory)', async () => {
            const sqliteRepo = new SQLiteCrossChainStateRepository(':memory:');
            const memRepo = new InMemoryCrossChainStateRepository();

            const hash1 = '0x1111111111111111111111111111111111111111111111111111111111111111';
            const hash2 = '0x2222222222222222222222222222222222222222222222222222222222222222';
            const hash3 = '0x3333333333333333333333333333333333333333333333333333333333333333';

            for (const repo of [sqliteRepo, memRepo]) {
                await repo.createIntent(makeIntent116('l3-i1', 'l3n-1', 'CREATED'));
                await repo.createStep({
                    stepId: 'l3-step1',
                    intentId: 'l3-i1',
                    stepIndex: 0,
                    type: 'BRIDGE',
                    chainId: 'ethereum',
                    status: 'PENDING',
                    dependsOn: [],
                    createdAt: 1000,
                    updatedAt: 1000
                });

                // 1. L3-A: providerOrderId mismatch rejects BEFORE mutating intent, step, or creating order
                await assert.rejects(
                    () => repo.atomicRecordSourceSubmission({
                        intentId: 'l3-i1',
                        stepId: 'l3-step1',
                        sourceTxHash: hash1,
                        providerOrderId: 'ord-param-mismatch',
                        order: makeOrder116('ord-body-actual', 'l3-i1', hash1)
                    }),
                    /Provider order ID mismatch/i
                );
                assert.equal((await repo.getIntent('l3-i1'))?.status, 'CREATED');
                assert.equal((await repo.getStep('l3-step1'))?.status, 'PENDING');
                assert.equal(await repo.getProviderOrder('ord-param-mismatch'), null);
                assert.equal(await repo.getProviderOrder('ord-body-actual'), null);

                // 2. L3-A: Existing SETTLED provider order must NEVER regress to FULFILLING (even if intent is non-terminal)
                await repo.createIntent({ ...makeIntent116('l3-i2', 'l3n-2', 'FULFILLING'), sourceTxHash: hash1 });
                await repo.createStep({
                    stepId: 'l3-step2',
                    intentId: 'l3-i2',
                    stepIndex: 0,
                    type: 'BRIDGE',
                    chainId: 'ethereum',
                    status: 'ACTIVE',
                    txHash: hash1,
                    dependsOn: [],
                    createdAt: 1000,
                    updatedAt: 1000
                });
                await repo.createProviderOrder({
                    ...makeOrder116('l3-settled-ord', 'l3-i2', hash1),
                    destinationTxHash: hash2,
                    status: 'SETTLED'
                });

                await assert.rejects(
                    () => repo.atomicRecordSourceSubmission({
                        intentId: 'l3-i2',
                        stepId: 'l3-step2',
                        sourceTxHash: hash3,
                        providerOrderId: 'l3-settled-ord',
                        order: makeOrder116('l3-settled-ord', 'l3-i2', hash3)
                    }),
                    /already in terminal status|SETTLED/i
                );
                // Verify all records rolled back / remained untouched
                assert.equal((await repo.getProviderOrder('l3-settled-ord'))?.status, 'SETTLED');
                assert.equal((await repo.getProviderOrder('l3-settled-ord'))?.sourceTxHash, hash1);
                assert.equal((await repo.getIntent('l3-i2'))?.sourceTxHash, hash1);
                assert.equal((await repo.getStep('l3-step2'))?.txHash, hash1);

                // 3. Legitimate idempotent retry & concurrent same-order submissions serialize cleanly
                await repo.atomicRecordSourceSubmission({
                    intentId: 'l3-i1',
                    stepId: 'l3-step1',
                    sourceTxHash: hash1,
                    providerOrderId: 'l3-retry-ord',
                    order: makeOrder116('l3-retry-ord', 'l3-i1', hash1)
                });
                await Promise.all([
                    repo.atomicRecordSourceSubmission({
                        intentId: 'l3-i1',
                        stepId: 'l3-step1',
                        sourceTxHash: hash2,
                        providerOrderId: 'l3-retry-ord',
                        order: makeOrder116('l3-retry-ord', 'l3-i1', hash2)
                    }),
                    repo.atomicRecordSourceSubmission({
                        intentId: 'l3-i1',
                        stepId: 'l3-step1',
                        sourceTxHash: hash3,
                        providerOrderId: 'l3-retry-ord',
                        order: makeOrder116('l3-retry-ord', 'l3-i1', hash3)
                    })
                ]);
                assert.equal((await repo.getIntent('l3-i1'))?.status, 'FULFILLING');
                assert.equal((await repo.getStep('l3-step1'))?.status, 'ACTIVE');
                assert.equal((await repo.getProviderOrder('l3-retry-ord'))?.status, 'FULFILLING');
                assert.equal((await repo.getProviderOrder('l3-retry-ord'))?.sourceTxHash, hash3);

                // 4. L3-B: Established missing stepId no-op compatibility succeeds when other validations hold
                await repo.createIntent(makeIntent116('l3-i4', 'l3n-4', 'CREATED'));
                await repo.atomicRecordSourceSubmission({
                    intentId: 'l3-i4',
                    stepId: 'non-existent-step-l3b',
                    sourceTxHash: hash1,
                    providerOrderId: 'l3-noop-step-ord',
                    order: makeOrder116('l3-noop-step-ord', 'l3-i4', hash1)
                });
                assert.equal((await repo.getIntent('l3-i4'))?.status, 'FULFILLING');
                assert.equal((await repo.getProviderOrder('l3-noop-step-ord'))?.status, 'FULFILLING');

                // Subsequent independent transaction succeeds cleanly after rejected submissions
                await repo.runInTransaction(async () => {
                    await repo.createIntent(makeIntent116('l3-post-ok', 'l3n-post', 'SETTLED'));
                });
                assert.equal((await repo.getIntent('l3-post-ok'))?.status, 'SETTLED');
            }

            sqliteRepo.close();
        });
    });
});
