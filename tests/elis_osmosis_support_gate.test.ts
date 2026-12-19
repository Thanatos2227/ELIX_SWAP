import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultChainRegistry } from '../packages/chains/src/registry';
import { defaultNetworkCapabilityRegistry } from '../packages/chains/src';
import { defaultAuthoritativeNetworkRegistry } from '../packages/chains/src/authoritative/authoritativeNetworkRegistry';

test('Osmosis remains read-only until Cosmos execution adapters are implemented', () => {
    const chain = defaultChainRegistry.getChain('osmosis');
    const profile = defaultNetworkCapabilityRegistry.getNetworkCapability('osmosis');
    const authoritative = defaultAuthoritativeNetworkRegistry.getNetwork('osmosis');

    assert.ok(chain);
    assert.ok(profile);
    assert.ok(authoritative);
    assert.equal(chain?.capabilities.wallet, false);
    assert.equal(chain?.capabilities.tokenDiscovery, false);
    assert.equal(chain?.capabilities.liquidityDiscovery, false);
    assert.equal(chain?.capabilities.swap, false);
    assert.equal(chain?.capabilities.smartRouting, false);
    assert.equal(chain?.capabilities.simulation, false);
    assert.equal(chain?.capabilities.portfolio, false);
    assert.equal(chain?.capabilities.history, false);
    assert.equal(chain?.capabilities.crossChain, false);
    assert.equal(chain?.capabilities.elisLiquidity, false);
    assert.equal(chain?.capabilities.sdk, false);
    assert.equal(profile?.readCapability, 'CONFIGURED');
    assert.equal(profile?.preflightCapability, 'UNSUPPORTED');
    assert.equal(profile?.txConstructionCapability, 'UNSUPPORTED');
    assert.equal(profile?.signingCapability, 'UNSUPPORTED');
    assert.equal(profile?.sameChainSwapCapability, 'UNSUPPORTED');
    assert.equal(profile?.crossChainSourceCapability, 'UNSUPPORTED');
    assert.equal(profile?.crossChainDestCapability, 'UNSUPPORTED');
    assert.deepEqual(authoritative?.dexRegistryReferences, []);
    assert.deepEqual(authoritative?.bridgeRegistryReferences, []);
    assert.equal(authoritative?.completenessStatus, 'PARTIAL');
    assert.equal(authoritative?.rpcEndpoints.some((endpoint) => endpoint.broadcastCapability), false);
});
