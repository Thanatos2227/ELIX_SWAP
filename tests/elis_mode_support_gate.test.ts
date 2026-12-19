import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultChainRegistry } from '../packages/chains/src/registry';
import { defaultNetworkCapabilityRegistry } from '../packages/chains/src';
import { defaultAuthoritativeNetworkRegistry } from '../packages/chains/src/authoritative/authoritativeNetworkRegistry';
import { UNISWAP_V3_QUOTER_V2, UNISWAP_V3_SWAP_ROUTERS } from '../packages/contracts/src/protocols/uniswap';
import { isAcrossSupported } from '../packages/contracts/src/protocols/across';
import { defaultTokenService } from '../packages/tokens/src/tokenService';

test('Mode remains configured but does not advertise unsupported swap or bridge execution', () => {
    const chain = defaultChainRegistry.getChain(34443);
    const profile = defaultNetworkCapabilityRegistry.getNetworkCapability(34443);
    const authoritative = defaultAuthoritativeNetworkRegistry.getNetwork(34443);

    assert.ok(chain);
    assert.ok(profile);
    assert.ok(authoritative);
    assert.equal(chain?.id, 'mode');
    assert.equal(chain?.capabilities.liquidityDiscovery, false);
    assert.equal(chain?.capabilities.swap, false);
    assert.equal(chain?.capabilities.smartRouting, false);
    assert.equal(chain?.capabilities.crossChain, false);
    assert.equal(profile?.overallCapabilityLevel, 'CONFIGURED');
    assert.equal(profile?.sameChainSwapCapability, 'UNSUPPORTED');
    assert.equal(profile?.crossChainSourceCapability, 'UNSUPPORTED');
    assert.equal(profile?.crossChainDestCapability, 'UNSUPPORTED');
    assert.deepEqual(authoritative?.dexRegistryReferences, []);
    assert.deepEqual(authoritative?.bridgeRegistryReferences, []);
    assert.deepEqual(authoritative?.tokenRegistryReferences, ['WETH']);
    assert.equal(authoritative?.capabilityLevel, 'CONFIGURED');
    assert.equal(authoritative?.completenessStatus, 'PARTIAL');
    assert.equal(authoritative?.explorer.baseUrl, 'https://explorer.mode.network');
    assert.equal(chain?.finality.reorgSafetyBlocks, 20);
    assert.equal(chain?.productionStatus, 'BETA');
    assert.equal(chain?.rpcEndpoints.length, 2);
    assert.equal(authoritative?.rpcEndpoints.length, 2);
    assert.equal(UNISWAP_V3_SWAP_ROUTERS[34443], undefined);
    assert.equal(UNISWAP_V3_QUOTER_V2[34443], undefined);
    assert.equal(isAcrossSupported(34443), false);
});

test('Mode custom tokens fail closed when metadata is unverified', () => {
    assert.throws(() => defaultTokenService.importCustomToken({
        chainId: 'mode',
        address: '0x1234',
        name: 'Spoof',
        symbol: 'spoof',
        decimals: 18
    }), /Invalid Mode ERC-20 token address/);

    assert.throws(() => defaultTokenService.importCustomToken({
        chainId: 'mode',
        address: '0x1111111111111111111111111111111111111111',
        name: 'Spoof',
        symbol: 'spoof',
        decimals: 19
    }), /Invalid token decimals/);

    const token = defaultTokenService.importCustomToken({
        chainId: 'mode',
        address: '0x2222222222222222222222222222222222222222',
        name: 'Custom',
        symbol: 'custom',
        decimals: 18
    });
    assert.equal(token.enabled, false);
    assert.equal(token.verificationTier, 'UNVERIFIED');
});
