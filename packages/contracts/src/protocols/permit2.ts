import { ConfigurationError } from '../errors';
export const PERMIT2_CANONICAL_ADDRESS = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const PERMIT2_SUPPORTED_CHAINS: ReadonlySet<number> = new Set([
    1,
    10,
    56,
    137,
    324,
    8453,
    42161,
    43114,
    59144,
    534352,
    81457,
    34443,
    1101,
    42220,
    100,
    252
]);
export function getPermit2Address(chainId: number): string {
    if (PERMIT2_SUPPORTED_CHAINS.has(chainId)) {
        return PERMIT2_CANONICAL_ADDRESS;
    }
    throw new ConfigurationError(`Permit2 is not supported or verified on chain ID ${chainId}`, 'PERMIT2_UNAVAILABLE');
}
export interface Permit2DependencyValidationResult {
    supported: boolean;
    verifiedAddress: string | null;
    reason?: string;
}

export function isPermit2Supported(chainId: number): boolean {
    return PERMIT2_SUPPORTED_CHAINS.has(chainId);
}

/**
 * Validates whether Permit2 is both chain-supported and matches the canonical address.
 * Fails closed when a chain (e.g. Sepolia 11155111) is not verified in PERMIT2_SUPPORTED_CHAINS.
 */
export function validatePermit2ChainDependency(
    chainId: number,
    configuredAddress?: string | null
): Permit2DependencyValidationResult {
    if (!PERMIT2_SUPPORTED_CHAINS.has(chainId)) {
        return {
            supported: false,
            verifiedAddress: null,
            reason: `Permit2 is not supported or verified on chain ID ${chainId}`
        };
    }
    if (configuredAddress !== undefined) {
        if (typeof configuredAddress !== 'string' || configuredAddress.trim().length === 0) {
            return {
                supported: false,
                verifiedAddress: null,
                reason: `Permit2 dependency address is missing or unverified for chain ID ${chainId}`
            };
        }
        if (configuredAddress.toLowerCase() !== PERMIT2_CANONICAL_ADDRESS.toLowerCase()) {
            return {
                supported: false,
                verifiedAddress: null,
                reason: `Permit2 address ${configuredAddress} does not match canonical ${PERMIT2_CANONICAL_ADDRESS} on chain ID ${chainId}`
            };
        }
    }
    return {
        supported: true,
        verifiedAddress: PERMIT2_CANONICAL_ADDRESS
    };
}
