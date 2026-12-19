import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultChainRegistry } from '../packages/chains/src/registry';
import { isPermit2Supported } from '../packages/contracts/src/protocols/permit2';

test('Sonic only advertises configured execution capabilities', () => {
    const sonic = defaultChainRegistry.getChain('sonic');

    assert.ok(sonic);
    assert.equal(sonic?.chainId, 146);
    assert.equal(sonic?.capabilities.swap, false);
    assert.equal(sonic?.capabilities.smartRouting, false);
    assert.equal(sonic?.capabilities.simulation, false);
    assert.equal(sonic?.capabilities.crossChain, false);
    assert.equal(sonic?.capabilities.elisLiquidity, false);
    assert.equal(sonic?.capabilities.supportsPermit2, false);
    assert.equal(sonic?.supportedStandards.includes('Permit2'), false);
    assert.equal(isPermit2Supported(146), false);
});
