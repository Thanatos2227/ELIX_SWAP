import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    ELIS_AUTHORITATIVE_NETWORKS,
    ELIS_SUPPORTED_CHAINS,
    defaultNetworkCapabilityRegistry
} from '../packages/chains/src';
import { DEFAULT_TOKENS } from '../packages/tokens/src';
import { resolveTokenBalanceError } from '../apps/web/src/stores/useElisStore';

describe('Celo security remediation regressions', () => {
    it('does not advertise unsupported swap or bridge routes', () => {
        const chain = ELIS_SUPPORTED_CHAINS.celo;
        const authoritative = ELIS_AUTHORITATIVE_NETWORKS.celo;
        const profile = defaultNetworkCapabilityRegistry.getNetworkCapability('celo');

        assert.equal(chain.capabilities.swap, false);
        assert.equal(chain.capabilities.smartRouting, false);
        assert.equal(chain.capabilities.crossChain, false);
        assert.equal(chain.capabilities.elisLiquidity, false);
        assert.deepEqual(authoritative.dexRegistryReferences, []);
        assert.deepEqual(authoritative.bridgeRegistryReferences, []);
        assert.equal(authoritative.capabilityLevel, 'CONFIGURED');
        assert.equal(profile?.sameChainSwapCapability, 'UNSUPPORTED');
        assert.equal(profile?.crossChainSourceCapability, 'UNSUPPORTED');
        assert.equal(profile?.crossChainDestCapability, 'UNSUPPORTED');
    });

    it('uses consistent OP Stack and EIP-1559 metadata without claiming fee-currency support', () => {
        const chain = ELIS_SUPPORTED_CHAINS.celo;
        const authoritative = ELIS_AUTHORITATIVE_NETWORKS.celo;
        const profile = defaultNetworkCapabilityRegistry.getNetworkCapability('celo');

        assert.equal(chain.category, 'OPTIMISTIC_ROLLUP');
        assert.equal(chain.capabilities.supportsEIP1559, true);
        assert.ok(!chain.supportedStandards.includes('Fee Currencies'));
        assert.equal(authoritative.gasModel.modelType, 'EVM_OP_STACK_L2');
        assert.equal(authoritative.gasModel.feeMechanism, 'EIP-1559 with native CELO gas fees');
        assert.equal(profile?.gas.modelType, 'EVM_OP_STACK_L2');
        assert.equal(profile?.gas.supportsEIP1559, true);
    });

    it('marks Celo finality as non-instant sequencer confirmation', () => {
        const chain = ELIS_SUPPORTED_CHAINS.celo;
        const authoritative = ELIS_AUTHORITATIVE_NETWORKS.celo;
        const profile = defaultNetworkCapabilityRegistry.getNetworkCapability('celo');

        assert.equal(chain.finality.typicalBlockTimeSec, 1);
        assert.equal(chain.finality.instantFinality, false);
        assert.equal(authoritative.finality.model, 'OPTIMISTIC');
        assert.equal(authoritative.finality.confirmationModel, 'SEQUENCER_SOFT');
        assert.equal(profile?.finality.model, 'OPTIMISTIC');
        assert.equal(profile?.finality.instantFinality, false);
    });

    it('registers Mento Dollar and Euro without seeded market prices', () => {
        const usd = DEFAULT_TOKENS.find((token) => token.address.toLowerCase() === '0x765de816845861e75a25fca122bb6898b8b1282a' && token.chainId === 'celo');
        const eur = DEFAULT_TOKENS.find((token) => token.address.toLowerCase() === '0xd8763cba276a3738e6de85b4b3bf5fded6d6ca73' && token.chainId === 'celo');

        assert.ok(usd);
        assert.equal(usd.name, 'Mento Dollar');
        assert.equal(usd.symbol, 'USDm');
        assert.equal(usd.priceUSD, undefined);
        assert.equal(usd.change24hUSD, undefined);
        assert.equal(usd.volume24hUSD, undefined);
        assert.ok(eur);
        assert.equal(eur.name, 'Mento Euro');
        assert.equal(eur.symbol, 'EURm');
        assert.equal(eur.priceUSD, undefined);
        assert.equal(eur.change24hUSD, undefined);
        assert.equal(eur.volume24hUSD, undefined);
        assert.deepEqual(ELIS_AUTHORITATIVE_NETWORKS.celo.tokenRegistryReferences, ['USDm', 'EURm', 'CELO', 'USDC', 'USDT']);
    });

    it('resolves balance-read errors separately from real zero balances', () => {
        const token = DEFAULT_TOKENS.find((item) => item.chainId === 'celo' && item.symbol === 'USDm');
        assert.ok(token);
        const error = 'Balance unavailable; refresh to retry.';
        assert.equal(
            resolveTokenBalanceError('celo', token, { [`celo:${token.address.toLowerCase()}`]: error }),
            error
        );
        assert.equal(resolveTokenBalanceError('celo', token, {}), undefined);
    });
});
