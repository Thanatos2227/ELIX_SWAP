import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultChainRegistry } from '../packages/chains/src/registry';
import { defaultNetworkCapabilityRegistry } from '../packages/chains/src';
import { defaultAuthoritativeNetworkRegistry } from '../packages/chains/src/authoritative/authoritativeNetworkRegistry';
import { DEFAULT_TOKENS } from '../packages/tokens/src/defaultTokens';

test('Sui is read-only until wallet and execution adapters are implemented', () => {
    const chain = defaultChainRegistry.getChain('sui');
    const profile = defaultNetworkCapabilityRegistry.getNetworkCapability('sui');
    const authoritative = defaultAuthoritativeNetworkRegistry.getNetwork('sui');

    assert.ok(chain);
    assert.ok(profile);
    assert.equal(chain?.capabilities.wallet, false);
    assert.equal(chain?.capabilities.tokenDiscovery, false);
    assert.equal(chain?.capabilities.liquidityDiscovery, false);
    assert.equal(chain?.capabilities.swap, false);
    assert.equal(chain?.capabilities.smartRouting, false);
    assert.equal(chain?.capabilities.simulation, false);
    assert.equal(chain?.capabilities.portfolio, false);
    assert.equal(chain?.capabilities.history, false);
    assert.equal(chain?.capabilities.crossChain, false);
    assert.equal(chain?.capabilities.sdk, false);
    assert.equal(profile?.readCapability, 'CONFIGURED');
    assert.equal(profile?.preflightCapability, 'UNSUPPORTED');
    assert.equal(profile?.txConstructionCapability, 'UNSUPPORTED');
    assert.equal(profile?.signingCapability, 'UNSUPPORTED');
    assert.equal(profile?.sameChainSwapCapability, 'UNSUPPORTED');
    assert.equal(profile?.crossChainSourceCapability, 'UNSUPPORTED');
    assert.equal(profile?.crossChainDestCapability, 'UNSUPPORTED');
    assert.equal(authoritative?.dexRegistryReferences?.length, 0);
    assert.equal(authoritative?.bridgeRegistryReferences?.length, 0);
    assert.equal(authoritative?.completenessStatus, 'PARTIAL');
});

test('Sui token metadata uses a Move coin type and excludes unverified Sui USDC', () => {
    const suiTokens = DEFAULT_TOKENS.filter((token) => token.chainId === 'sui');

    assert.deepEqual(suiTokens.map((token) => ({
        address: token.address,
        symbol: token.symbol,
        verificationTier: token.verificationTier
    })), [{
        address: '0x2::sui::SUI',
        symbol: 'SUI',
        verificationTier: 'VERIFIED_CANONICAL'
    }]);
});
