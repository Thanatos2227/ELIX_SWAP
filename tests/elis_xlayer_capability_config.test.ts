import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultChainRegistry } from '../packages/chains/src/registry';
import { defaultNetworkCapabilityRegistry } from '../packages/chains/src';

test('X Layer does not advertise unimplemented swap or bridge capabilities', () => {
    const chain = defaultChainRegistry.getChain('xlayer');
    const profile = defaultNetworkCapabilityRegistry.getNetworkCapability(196);

    assert.ok(chain);
    assert.ok(profile);
    assert.equal(chain?.capabilities.swap, false);
    assert.equal(chain?.capabilities.smartRouting, false);
    assert.equal(chain?.capabilities.simulation, false);
    assert.equal(chain?.capabilities.crossChain, false);
    assert.equal(chain?.capabilities.elisLiquidity, false);
    assert.equal(profile?.sameChainSwapCapability, 'UNSUPPORTED');
    assert.equal(profile?.crossChainSourceCapability, 'UNSUPPORTED');
    assert.equal(profile?.crossChainDestCapability, 'UNSUPPORTED');
});
