import { ELIS_TESTNET_CHAINS } from '../chains.data';
import { ELIS_AUTHORITATIVE_NETWORKS } from '../authoritative/networkRegistry.data';
import { sanitizeRpcUrl } from './rpcProvider.types';
import {
  extractRegistrableDomain,
  hasEmbeddedUrlCredentials,
  isLoopbackRpcHost,
  isPlaceholderOrDemoRpcUrl,
  normalizeEndpointKey
} from './rpcHealthValidator';

export type RpcEndpointTrustClass =
  | 'APPROVED_OPERATOR_MANAGED'
  | 'PUBLIC_UNVERIFIED_OFFLINE'
  | 'ENV_SECRET_BINDING'
  | 'DEMO_PLACEHOLDER'
  | 'MISSING';

export interface TestnetEndpointDescriptor {
  id: string;
  operatorId: string;
  role: 'READ_ONLY' | 'PREFLIGHT' | 'BROADCAST';
  trustClass: RpcEndpointTrustClass;
  urlOrEnvBinding: string;
  isEnvBinding: boolean;
  readCapability: boolean;
  preflightCapability: boolean;
  broadcastCapability: boolean;
  approvalStatus: 'APPROVED' | 'UNVERIFIED_PUBLIC' | 'REQUIRES_ENV_BINDING' | 'REJECTED';
  notes: string;
}

export interface RpcTimeoutAndRetryBounds {
  minTimeoutMs: number;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxReadRetries: number;
  backoffBaseMs: number;
  maxBackoffMs: number;
  broadcastRetriesAllowed: 0;
}

export interface CuratedTestnetNetworkEntry {
  networkId: string;
  canonicalName: string;
  chainId: number | string;
  networkIdentityKey: string;
  family: 'EVM' | 'SOLANA';
  environment: 'TESTNET' | 'DEVNET';
  registryStatus: 'REGISTERED' | 'NOT_ONBOARDED';
  supportedCapabilities: {
    swap: boolean;
    crossChain: boolean;
    permit2: boolean;
    acrossBridgeSpokePool: string | null;
    executionAdapter: string;
  };
  requiredContractKeys: readonly string[];
  requiredMinimumEndpoints: number;
  timeoutAndRetryBounds: RpcTimeoutAndRetryBounds;
  endpoints: TestnetEndpointDescriptor[];
  envBindings: {
    primaryReadEnvVar: string;
    secondaryReadEnvVar: string;
    broadcastEnvVar: string;
  };
  registryDiscrepancies: string[];
  eligibleForControlledTesting: boolean;
  eligibilityBlockers: string[];
}

export const DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS: RpcTimeoutAndRetryBounds = {
  minTimeoutMs: 1000,
  defaultTimeoutMs: 5000,
  maxTimeoutMs: 10000,
  maxReadRetries: 3,
  backoffBaseMs: 150,
  maxBackoffMs: 1500,
  broadcastRetriesAllowed: 0
};

export const REQUIRED_EVM_SOVEREIGN_CONTRACT_KEYS = [
  'treasury',
  'feeController',
  'v1Factory',
  'v1Router',
  'v2Factory',
  'v2Router',
  'v3Factory',
  'v3Router',
  'v3PositionManager',
  'unifiedRouter',
  'crossChainRouter'
] as const;

export const CURATED_TESTNET_NETWORK_INVENTORY: Record<string, CuratedTestnetNetworkEntry> = {
  sepolia: {
    networkId: 'sepolia',
    canonicalName: 'Ethereum Sepolia Testnet',
    chainId: 11155111,
    networkIdentityKey: 'EVM:eip155:11155111',
    family: 'EVM',
    environment: 'TESTNET',
    registryStatus: 'REGISTERED',
    supportedCapabilities: {
      swap: true,
      crossChain: true,
      permit2: false,
      acrossBridgeSpokePool: '0x5ef6C01E11889d86803e0B23e3cB3F9E9d97B662',
      executionAdapter: 'EvmExecutionAdapter'
    },
    requiredContractKeys: REQUIRED_EVM_SOVEREIGN_CONTRACT_KEYS,
    requiredMinimumEndpoints: 2,
    timeoutAndRetryBounds: DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS,
    endpoints: [
      {
        id: 'sepolia-publicnode',
        operatorId: 'publicnode',
        role: 'READ_ONLY',
        trustClass: 'PUBLIC_UNVERIFIED_OFFLINE',
        urlOrEnvBinding: 'https://ethereum-sepolia-rpc.publicnode.com',
        isEnvBinding: false,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'UNVERIFIED_PUBLIC',
        notes: 'Public endpoint configured in chains.data.ts & networkRegistry.data.ts; read-only/preflight only; offline-unverified.'
      },
      {
        id: 'sepolia-tenderly',
        operatorId: 'tenderly',
        role: 'READ_ONLY',
        trustClass: 'PUBLIC_UNVERIFIED_OFFLINE',
        urlOrEnvBinding: 'https://gateway.tenderly.co/public/sepolia',
        isEnvBinding: false,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'UNVERIFIED_PUBLIC',
        notes: 'Second independent public operator configured in chains.data.ts & networkRegistry.data.ts; read-only/preflight only.'
      },
      {
        id: 'sepolia-managed-primary',
        operatorId: 'operator-managed-primary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_SEPOLIA_PRIMARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Operator-provisioned primary read/preflight endpoint via environment binding.'
      },
      {
        id: 'sepolia-managed-secondary',
        operatorId: 'operator-managed-secondary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_SEPOLIA_SECONDARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Independent secondary read/preflight operator via environment binding.'
      },
      {
        id: 'sepolia-managed-broadcast',
        operatorId: 'operator-managed-broadcast',
        role: 'BROADCAST',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_SEPOLIA_BROADCAST',
        isEnvBinding: true,
        readCapability: false,
        preflightCapability: true,
        broadcastCapability: true,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Dedicated single-attempt broadcast provider (retries prohibited to avoid BroadcastUncertain double-spend).'
      }
    ],
    envBindings: {
      primaryReadEnvVar: 'ELIS_RPC_SEPOLIA_PRIMARY',
      secondaryReadEnvVar: 'ELIS_RPC_SEPOLIA_SECONDARY',
      broadcastEnvVar: 'ELIS_RPC_SEPOLIA_BROADCAST'
    },
    registryDiscrepancies: [],
    eligibleForControlledTesting: false,
    eligibilityBlockers: [
      'NO_SOVEREIGN_CONTRACTS_DEPLOYED (deployments/testnets/11155111.manifest.json is NOT_DEPLOYED)',
      'OFFLINE_QUORUM_UNVERIFIED (live eth_chainId and block lag unverified in sandbox)',
      'BROADCAST_ENDPOINT_UNBOUND (ELIS_RPC_SEPOLIA_BROADCAST env binding unset)'
    ]
  },
  arbitrum_sepolia: {
    networkId: 'arbitrum_sepolia',
    canonicalName: 'Arbitrum Sepolia Testnet',
    chainId: 421614,
    networkIdentityKey: 'EVM:eip155:421614',
    family: 'EVM',
    environment: 'TESTNET',
    registryStatus: 'REGISTERED',
    supportedCapabilities: {
      swap: true,
      crossChain: true,
      permit2: false,
      acrossBridgeSpokePool: '0x7E63A5f1a8F0B4d0934B2F2327DAED3F6bb2ee75',
      executionAdapter: 'EvmExecutionAdapter'
    },
    requiredContractKeys: REQUIRED_EVM_SOVEREIGN_CONTRACT_KEYS,
    requiredMinimumEndpoints: 2,
    timeoutAndRetryBounds: DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS,
    endpoints: [
      {
        id: 'arb-sep-rpc',
        operatorId: 'offchain-labs-public',
        role: 'READ_ONLY',
        trustClass: 'PUBLIC_UNVERIFIED_OFFLINE',
        urlOrEnvBinding: 'https://sepolia-rollup.arbitrum.io/rpc',
        isEnvBinding: false,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'UNVERIFIED_PUBLIC',
        notes: 'Single public endpoint in chains.data.ts & networkRegistry.data.ts (insufficient quorum on its own).'
      },
      {
        id: 'arb-sep-managed-primary',
        operatorId: 'operator-managed-primary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_ARBITRUM_SEPOLIA_PRIMARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Operator-provisioned primary Arbitrum Sepolia RPC via env binding.'
      },
      {
        id: 'arb-sep-managed-secondary',
        operatorId: 'operator-managed-secondary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_ARBITRUM_SEPOLIA_SECONDARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Independent secondary Arbitrum Sepolia RPC via env binding.'
      },
      {
        id: 'arb-sep-managed-broadcast',
        operatorId: 'operator-managed-broadcast',
        role: 'BROADCAST',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_ARBITRUM_SEPOLIA_BROADCAST',
        isEnvBinding: true,
        readCapability: false,
        preflightCapability: true,
        broadcastCapability: true,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Dedicated broadcast provider via env binding.'
      }
    ],
    envBindings: {
      primaryReadEnvVar: 'ELIS_RPC_ARBITRUM_SEPOLIA_PRIMARY',
      secondaryReadEnvVar: 'ELIS_RPC_ARBITRUM_SEPOLIA_SECONDARY',
      broadcastEnvVar: 'ELIS_RPC_ARBITRUM_SEPOLIA_BROADCAST'
    },
    registryDiscrepancies: [
      'SINGLE_PUBLIC_ENDPOINT_IN_REGISTRIES: chains.data.ts and networkRegistry.data.ts list only 1 endpoint (https://sepolia-rollup.arbitrum.io/rpc), whereas preBroadcastReadinessAuditor.ts also falls back to https://arbitrum-sepolia-rpc.publicnode.com.'
    ],
    eligibleForControlledTesting: false,
    eligibilityBlockers: [
      'INSUFFICIENT_STATIC_RPC_QUORUM (only 1 public endpoint in chains.data.ts/networkRegistry.data.ts; requires >= 2 independent verified endpoints)',
      'NO_SOVEREIGN_CONTRACTS_DEPLOYED (deployments/testnets/421614.manifest.json is NOT_DEPLOYED)',
      'OFFLINE_QUORUM_UNVERIFIED'
    ]
  },
  base_sepolia: {
    networkId: 'base_sepolia',
    canonicalName: 'Base Sepolia Testnet',
    chainId: 84532,
    networkIdentityKey: 'EVM:eip155:84532',
    family: 'EVM',
    environment: 'TESTNET',
    registryStatus: 'REGISTERED',
    supportedCapabilities: {
      swap: true,
      crossChain: true,
      permit2: false,
      acrossBridgeSpokePool: '0x82B564983aE7274c86695917BBf8C99ECb6F0F8F',
      executionAdapter: 'EvmExecutionAdapter'
    },
    requiredContractKeys: REQUIRED_EVM_SOVEREIGN_CONTRACT_KEYS,
    requiredMinimumEndpoints: 2,
    timeoutAndRetryBounds: DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS,
    endpoints: [
      {
        id: 'base-sep-rpc',
        operatorId: 'coinbase-base-public',
        role: 'READ_ONLY',
        trustClass: 'PUBLIC_UNVERIFIED_OFFLINE',
        urlOrEnvBinding: 'https://sepolia.base.org',
        isEnvBinding: false,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'UNVERIFIED_PUBLIC',
        notes: 'Single public endpoint in chains.data.ts & networkRegistry.data.ts (insufficient quorum on its own).'
      },
      {
        id: 'base-sep-managed-primary',
        operatorId: 'operator-managed-primary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_BASE_SEPOLIA_PRIMARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Operator-provisioned primary Base Sepolia RPC via env binding.'
      },
      {
        id: 'base-sep-managed-secondary',
        operatorId: 'operator-managed-secondary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_BASE_SEPOLIA_SECONDARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Independent secondary Base Sepolia RPC via env binding.'
      },
      {
        id: 'base-sep-managed-broadcast',
        operatorId: 'operator-managed-broadcast',
        role: 'BROADCAST',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_BASE_SEPOLIA_BROADCAST',
        isEnvBinding: true,
        readCapability: false,
        preflightCapability: true,
        broadcastCapability: true,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Dedicated broadcast provider via env binding.'
      }
    ],
    envBindings: {
      primaryReadEnvVar: 'ELIS_RPC_BASE_SEPOLIA_PRIMARY',
      secondaryReadEnvVar: 'ELIS_RPC_BASE_SEPOLIA_SECONDARY',
      broadcastEnvVar: 'ELIS_RPC_BASE_SEPOLIA_BROADCAST'
    },
    registryDiscrepancies: [
      'SINGLE_PUBLIC_ENDPOINT_IN_REGISTRIES: chains.data.ts and networkRegistry.data.ts configure only 1 endpoint (https://sepolia.base.org).'
    ],
    eligibleForControlledTesting: false,
    eligibilityBlockers: [
      'INSUFFICIENT_STATIC_RPC_QUORUM (1 public endpoint < required 2)',
      'NO_SOVEREIGN_CONTRACTS_DEPLOYED (deployments/testnets/84532.manifest.json is NOT_DEPLOYED)',
      'OFFLINE_QUORUM_UNVERIFIED'
    ]
  },
  optimism_sepolia: {
    networkId: 'optimism_sepolia',
    canonicalName: 'Optimism Sepolia Testnet',
    chainId: 11155420,
    networkIdentityKey: 'EVM:eip155:11155420',
    family: 'EVM',
    environment: 'TESTNET',
    registryStatus: 'REGISTERED',
    supportedCapabilities: {
      swap: true,
      crossChain: true,
      permit2: false,
      acrossBridgeSpokePool: '0x4e8E101924eDE233C13e2D8622DC8aED2872d505',
      executionAdapter: 'EvmExecutionAdapter'
    },
    requiredContractKeys: REQUIRED_EVM_SOVEREIGN_CONTRACT_KEYS,
    requiredMinimumEndpoints: 2,
    timeoutAndRetryBounds: DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS,
    endpoints: [
      {
        id: 'op-sep-rpc',
        operatorId: 'optimism-foundation-public',
        role: 'READ_ONLY',
        trustClass: 'PUBLIC_UNVERIFIED_OFFLINE',
        urlOrEnvBinding: 'https://sepolia.optimism.io',
        isEnvBinding: false,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'UNVERIFIED_PUBLIC',
        notes: 'Single public endpoint in chains.data.ts & networkRegistry.data.ts (insufficient quorum on its own).'
      },
      {
        id: 'op-sep-managed-primary',
        operatorId: 'operator-managed-primary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_OPTIMISM_SEPOLIA_PRIMARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Operator-provisioned primary Optimism Sepolia RPC via env binding.'
      },
      {
        id: 'op-sep-managed-secondary',
        operatorId: 'operator-managed-secondary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_OPTIMISM_SEPOLIA_SECONDARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Independent secondary Optimism Sepolia RPC via env binding.'
      },
      {
        id: 'op-sep-managed-broadcast',
        operatorId: 'operator-managed-broadcast',
        role: 'BROADCAST',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_OPTIMISM_SEPOLIA_BROADCAST',
        isEnvBinding: true,
        readCapability: false,
        preflightCapability: true,
        broadcastCapability: true,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Dedicated broadcast provider via env binding.'
      }
    ],
    envBindings: {
      primaryReadEnvVar: 'ELIS_RPC_OPTIMISM_SEPOLIA_PRIMARY',
      secondaryReadEnvVar: 'ELIS_RPC_OPTIMISM_SEPOLIA_SECONDARY',
      broadcastEnvVar: 'ELIS_RPC_OPTIMISM_SEPOLIA_BROADCAST'
    },
    registryDiscrepancies: [
      'SINGLE_PUBLIC_ENDPOINT_IN_REGISTRIES: chains.data.ts and networkRegistry.data.ts configure only 1 endpoint (https://sepolia.optimism.io).'
    ],
    eligibleForControlledTesting: false,
    eligibilityBlockers: [
      'INSUFFICIENT_STATIC_RPC_QUORUM (1 public endpoint < required 2)',
      'NO_SOVEREIGN_CONTRACTS_DEPLOYED (deployments/testnets/11155420.manifest.json is NOT_DEPLOYED)',
      'OFFLINE_QUORUM_UNVERIFIED'
    ]
  },
  polygon_amoy: {
    networkId: 'polygon_amoy',
    canonicalName: 'Polygon Amoy Testnet',
    chainId: 80002,
    networkIdentityKey: 'EVM:eip155:80002',
    family: 'EVM',
    environment: 'TESTNET',
    registryStatus: 'REGISTERED',
    supportedCapabilities: {
      swap: true,
      crossChain: false,
      permit2: false,
      acrossBridgeSpokePool: null,
      executionAdapter: 'EvmExecutionAdapter'
    },
    requiredContractKeys: REQUIRED_EVM_SOVEREIGN_CONTRACT_KEYS,
    requiredMinimumEndpoints: 2,
    timeoutAndRetryBounds: DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS,
    endpoints: [
      {
        id: 'amoy-rpc-polygon-tech',
        operatorId: 'polygon-technology-public',
        role: 'READ_ONLY',
        trustClass: 'PUBLIC_UNVERIFIED_OFFLINE',
        urlOrEnvBinding: 'https://rpc-amoy.polygon.technology',
        isEnvBinding: false,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'UNVERIFIED_PUBLIC',
        notes: 'Configured as single public endpoint in chains.data.ts and networkRegistry.data.ts.'
      },
      {
        id: 'amoy-managed-primary',
        operatorId: 'operator-managed-primary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_POLYGON_AMOY_PRIMARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Operator-provisioned primary Polygon Amoy RPC via env binding.'
      },
      {
        id: 'amoy-managed-secondary',
        operatorId: 'operator-managed-secondary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_POLYGON_AMOY_SECONDARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: true,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Independent secondary Polygon Amoy RPC via env binding.'
      },
      {
        id: 'amoy-managed-broadcast',
        operatorId: 'operator-managed-broadcast',
        role: 'BROADCAST',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_POLYGON_AMOY_BROADCAST',
        isEnvBinding: true,
        readCapability: false,
        preflightCapability: true,
        broadcastCapability: true,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Dedicated broadcast provider via env binding.'
      }
    ],
    envBindings: {
      primaryReadEnvVar: 'ELIS_RPC_POLYGON_AMOY_PRIMARY',
      secondaryReadEnvVar: 'ELIS_RPC_POLYGON_AMOY_SECONDARY',
      broadcastEnvVar: 'ELIS_RPC_POLYGON_AMOY_BROADCAST'
    },
    registryDiscrepancies: [
      'SINGLE_PUBLIC_ENDPOINT_IN_REGISTRIES: chains.data.ts and networkRegistry.data.ts list only 1 endpoint (https://rpc-amoy.polygon.technology).',
      'CROSS_CHAIN_DISABLED: chains.data.ts marks crossChain=false and ACROSS_V3_SPOKE_POOLS has no Amoy deployment.'
    ],
    eligibleForControlledTesting: false,
    eligibilityBlockers: [
      'INSUFFICIENT_STATIC_RPC_QUORUM (only 1 public endpoint in chains.data.ts/networkRegistry.data.ts; requires >= 2 independent verified endpoints)',
      'NO_USDC_DEX_OR_BRIDGE_INFRASTRUCTURE (chains.data.ts defaultTokens has native POL only; crossChain=false; no Amoy USDC/WPOL or DEX/bridge registrations)',
      'NO_SOVEREIGN_CONTRACTS_DEPLOYED (deployments/testnets/80002.manifest.json is NOT_DEPLOYED)'
    ]
  },
  solana_devnet: {
    networkId: 'solana_devnet',
    canonicalName: 'Solana Devnet',
    chainId: 'devnet',
    networkIdentityKey: 'SOLANA:solana:devnet',
    family: 'SOLANA',
    environment: 'DEVNET',
    registryStatus: 'NOT_ONBOARDED',
    supportedCapabilities: {
      swap: false,
      crossChain: false,
      permit2: false,
      acrossBridgeSpokePool: null,
      executionAdapter: 'UnsupportedExecutionAdapter'
    },
    requiredContractKeys: [],
    requiredMinimumEndpoints: 2,
    timeoutAndRetryBounds: DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS,
    endpoints: [
      {
        id: 'solana-devnet-managed-primary',
        operatorId: 'operator-managed-primary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_SOLANA_DEVNET_PRIMARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: false,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Not registered in ELIS_AUTHORITATIVE_NETWORKS or ELIS_TESTNET_CHAINS; requires onboarding & Solana adapter.'
      },
      {
        id: 'solana-devnet-managed-secondary',
        operatorId: 'operator-managed-secondary',
        role: 'READ_ONLY',
        trustClass: 'ENV_SECRET_BINDING',
        urlOrEnvBinding: 'ELIS_RPC_SOLANA_DEVNET_SECONDARY',
        isEnvBinding: true,
        readCapability: true,
        preflightCapability: false,
        broadcastCapability: false,
        approvalStatus: 'REQUIRES_ENV_BINDING',
        notes: 'Independent secondary Solana Devnet RPC via env binding.'
      }
    ],
    envBindings: {
      primaryReadEnvVar: 'ELIS_RPC_SOLANA_DEVNET_PRIMARY',
      secondaryReadEnvVar: 'ELIS_RPC_SOLANA_DEVNET_SECONDARY',
      broadcastEnvVar: 'ELIS_RPC_SOLANA_DEVNET_BROADCAST'
    },
    registryDiscrepancies: [
      'NO_SOLANA_TESTNET_ENTRY: ELIS_TESTNET_CHAINS and ELIS_AUTHORITATIVE_NETWORKS define only Solana mainnet-beta (which also lists https://solana-mainnet.g.alchemy.com/v2/demo in chains.data.ts).',
      'ADAPTER_UNSUPPORTED: networkRegistry.data.ts classifies Solana as QUOTE_AVAILABLE with UnsupportedExecutionAdapter.'
    ],
    eligibleForControlledTesting: false,
    eligibilityBlockers: [
      'NOT_ONBOARDED_IN_REGISTRIES (no devnet/testnet entry in chains.data.ts or networkRegistry.data.ts)',
      'EXECUTION_ADAPTER_UNSUPPORTED (UnsupportedExecutionAdapter)',
      'STAGE15_RECEIPT_EVM_ONLY (authoritativeDestinationVerifier.ts TX_PREFIXED_REGEX requires 0x prefix)'
    ]
  }
};

export interface RpcQuorumConfigEndpointInput {
  url: string;
  operatorId?: string;
  role: 'READ_ONLY' | 'PREFLIGHT' | 'BROADCAST';
}

export const APPROVED_RPC_OPERATOR_IDS: ReadonlySet<string> = new Set([
  'alchemy',
  'infura',
  'quicknode',
  'ankr',
  'drpc',
  'llamarpc',
  'publicnode',
  'tenderly',
  'chainstack',
  'blastapi',
  'flashbots'
]);

export const GENERIC_OPERATOR_PLACEHOLDERS: ReadonlySet<string> = new Set([
  'operator-managed-primary',
  'operator-managed-secondary',
  'operator-managed-broadcast',
  'primary',
  'secondary',
  'broadcast',
  'default',
  'unknown',
  'placeholder',
  'none',
  'test',
  'operator'
]);

export const KNOWN_OPERATOR_DOMAINS: Record<string, string> = {
  'alchemy.com': 'alchemy',
  'infura.io': 'infura',
  'quiknode.pro': 'quicknode',
  'ankr.com': 'ankr',
  'drpc.org': 'drpc',
  'llamarpc.com': 'llamarpc',
  'publicnode.com': 'publicnode',
  'tenderly.co': 'tenderly',
  'chainstack.com': 'chainstack',
  'blastapi.io': 'blastapi',
  'flashbots.net': 'flashbots'
};

const KNOWN_VENDOR_TO_DOMAIN: Record<string, string> = Object.fromEntries(
  Object.entries(KNOWN_OPERATOR_DOMAINS).map(([domain, op]) => [op, domain])
);

export interface RpcQuorumConfigInput {
  networkId: string;
  environment: string;
  expectedChainId: number | string;
  minIndependentEndpoints?: number;
  timeoutMs?: number;
  maxReadRetries?: number;
  broadcastRetriesAllowed?: number;
  requireIsolatedBroadcastProvider?: boolean;
  requireApprovedOperators?: boolean;
  approvedOperators?: string[];
  approvedSharedDomainOperators?: string[];
  allowLocalhostHttpForTest?: boolean;
  endpoints: RpcQuorumConfigEndpointInput[];
}

export {
  isPlaceholderOrDemoRpcUrl,
  hasEmbeddedUrlCredentials,
  extractRegistrableDomain
};

export function normalizeRpcUrlForDedup(url: string): string {
  return normalizeEndpointKey(url);
}

export interface ManifestReadinessEvaluator {
  validateTestnetDeploymentManifest: (manifest: unknown) => {
    valid: boolean;
    violations: Array<{ code: string; field: string; message: string }>;
  };
  isManifestReadyForExecution: (manifest: any) => { ready: boolean; reason?: string };
}

export interface OnChainManifestEvidenceInput {
  provenance?: string;
  verificationLevel?: 'DECLARATION_ONLY' | 'PARTIALLY_VERIFIED' | 'INDEPENDENTLY_VERIFIED';
  verified?: boolean;
  chainIdVerified?: boolean;
  observedChainId?: number | null;
  governanceVerified?: boolean;
  checkedAtIso?: string;
  contractChecks?: Record<string, unknown>;
  dependencyChecks?: Record<string, unknown>;
  failures?: string[];
}

export interface CuratedTestnetExecutionPolicyInput {
  networkId: string;
  expectedChainId: number | string;
  executionMode: 'READ_ONLY' | 'PREFLIGHT' | 'LIVE_TESTNET';
  env?: Record<string, string | undefined>;
  manifest?: unknown;
  companionCircuitBreaker?: unknown;
  companionOnChainEvidence?: unknown;
  deployerAddress?: string | null;
  governanceMultisig?: string | null;
  emergencyGuardian?: string | null;
  bootstrapHandoff?: unknown;
  onChainHandoffEvidence?: unknown;
  nowMs?: number;
  maxEvidenceAgeMs?: number;
  requireManifestReadyForBroadcast?: boolean;
  requireIndependentOnChainVerification?: boolean;
  onChainEvidence?: OnChainManifestEvidenceInput;
  manifestValidator?: ManifestReadinessEvaluator;
  operatorIds?: {
    primaryRead?: string;
    secondaryRead?: string;
    broadcast?: string;
  };
  approvedOperators?: string[];
  approvedSharedDomainOperators?: string[];
  requireIsolatedBroadcastProvider?: boolean;
  allowLocalhostHttpForTest?: boolean;
}

export interface CuratedTestnetExecutionPolicyResult {
  allowed: boolean;
  broadcastEligible: boolean;
  manifestReady: boolean;
  networkEntry: CuratedTestnetNetworkEntry | null;
  readOnlyUrls: string[];
  broadcastUrls: string[];
  missingEnvVars: string[];
  violations: RpcQuorumConfigViolation[];
}

interface AuthoritativeContractsValidators extends ManifestReadinessEvaluator {
  validateBoundOnChainManifestEvidence?: (input: Record<string, unknown>) => {
    valid: boolean;
    violations: Array<{ code: string; field: string; message: string }>;
  };
  validateSepoliaDeploymentReadiness?: (input: Record<string, unknown>) => {
    ready: boolean;
    violations: Array<{ code: string; field: string; message: string }>;
  };
}

function resolveAuthoritativeContractsManifestValidator(): AuthoritativeContractsValidators | null {
  try {
    // Always resolve authoritative manifest validator from @elis/contracts without accepting arbitrary permissive overrides.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const contractsPkg = require('@elis/contracts') as Partial<AuthoritativeContractsValidators>;
    if (
      typeof contractsPkg?.validateTestnetDeploymentManifest === 'function' &&
      typeof contractsPkg?.isManifestReadyForExecution === 'function'
    ) {
      return {
        validateTestnetDeploymentManifest: contractsPkg.validateTestnetDeploymentManifest,
        isManifestReadyForExecution: contractsPkg.isManifestReadyForExecution,
        validateBoundOnChainManifestEvidence:
          typeof contractsPkg.validateBoundOnChainManifestEvidence === 'function'
            ? contractsPkg.validateBoundOnChainManifestEvidence
            : undefined,
        validateSepoliaDeploymentReadiness:
          typeof contractsPkg.validateSepoliaDeploymentReadiness === 'function'
            ? contractsPkg.validateSepoliaDeploymentReadiness
            : undefined
      };
    }
  } catch {
    return null;
  }
  return null;
}

function isAuthoritativeManifestValidatorMatch(
  candidate: ManifestReadinessEvaluator,
  authoritative: ManifestReadinessEvaluator
): boolean {
  return (
    candidate.validateTestnetDeploymentManifest === authoritative.validateTestnetDeploymentManifest &&
    candidate.isManifestReadyForExecution === authoritative.isManifestReadyForExecution
  );
}

function applyOnChainEvidencePolicy(
  input: CuratedTestnetExecutionPolicyInput,
  entry: CuratedTestnetNetworkEntry | null,
  authoritativeValidator: AuthoritativeContractsValidators | null,
  manifestSchemaValid: boolean,
  violations: RpcQuorumConfigViolation[]
): boolean {
  if (input.executionMode === 'LIVE_TESTNET' && input.requireIndependentOnChainVerification === false) {
    violations.push({
      code: 'ONCHAIN_VERIFICATION_CANNOT_BE_DISABLED',
      message: 'Mandatory independent on-chain evidence verification cannot be disabled in LIVE_TESTNET mode'
    });
    return false;
  }

  const requireEvidence =
    input.executionMode === 'LIVE_TESTNET' ||
    Boolean(input.onChainEvidence) ||
    Boolean(input.requireIndependentOnChainVerification);
  if (!requireEvidence) {
    return true;
  }

  const ev = input.onChainEvidence;
  if (!ev || ev.verified !== true || ev.verificationLevel !== 'INDEPENDENTLY_VERIFIED') {
    violations.push({
      code: 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED',
      message: `On-chain verification level "${ev?.verificationLevel || 'NONE'}" (verified=${Boolean(ev?.verified)}) cannot satisfy INDEPENDENTLY_VERIFIED execution requirement`
    });
    return false;
  }

  if (
    entry &&
    (ev.chainIdVerified !== true ||
      typeof ev.observedChainId !== 'number' ||
      !Number.isSafeInteger(ev.observedChainId) ||
      ev.observedChainId <= 0 ||
      ev.observedChainId !== Number(entry.chainId))
  ) {
    violations.push({
      code: typeof ev.observedChainId === 'number' && ev.observedChainId > 0 && ev.observedChainId !== Number(entry.chainId)
        ? 'ONCHAIN_CHAIN_ID_MISMATCH'
        : 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
      message: `On-chain evidence requires chainIdVerified=true and observedChainId=${entry.chainId}, received observedChainId=${String(ev.observedChainId)}`
    });
    return false;
  }

  if (input.manifest && typeof input.manifest === 'object' && entry && authoritativeValidator) {
    if (Number(entry.chainId) === 11155111 && typeof authoritativeValidator.validateSepoliaDeploymentReadiness === 'function') {
      const sepoliaRes = authoritativeValidator.validateSepoliaDeploymentReadiness({
        manifest: input.manifest,
        companionCircuitBreaker: input.companionCircuitBreaker ?? null,
        onChainEvidence: ev,
        companionOnChainEvidence: input.companionOnChainEvidence ?? null,
        deployerAddress: input.deployerAddress,
        governanceMultisig: input.governanceMultisig,
        emergencyGuardian: input.emergencyGuardian,
        bootstrapHandoff: input.bootstrapHandoff,
        onChainHandoffEvidence: input.onChainHandoffEvidence,
        features: {
          swap: entry.supportedCapabilities.swap,
          crossChain: entry.supportedCapabilities.crossChain,
          permit2: entry.supportedCapabilities.permit2
        },
        nowMs: input.nowMs,
        maxEvidenceAgeMs: input.maxEvidenceAgeMs
      });
      if (!sepoliaRes.ready) {
        const seen = new Set(violations.map((v) => `${v.code}:${v.message}`));
        for (const v of sepoliaRes.violations) {
          const msg = `${v.field ? `${v.field}: ` : ''}${v.message}`;
          if (!seen.has(`${v.code}:${msg}`)) {
            seen.add(`${v.code}:${msg}`);
            violations.push({ code: v.code, message: msg });
          }
        }
        return false;
      }
    } else if (manifestSchemaValid && typeof authoritativeValidator.validateBoundOnChainManifestEvidence === 'function') {
      const boundRes = authoritativeValidator.validateBoundOnChainManifestEvidence({
        manifest: input.manifest,
        onChainEvidence: ev,
        expectedChainId: Number(entry.chainId),
        companionCircuitBreaker: input.companionCircuitBreaker ?? null,
        companionOnChainEvidence: input.companionOnChainEvidence ?? null,
        requireCompanionEvidence: Boolean(
          input.executionMode === 'LIVE_TESTNET' || input.companionCircuitBreaker || input.companionOnChainEvidence
        ),
        nowMs: input.nowMs,
        maxEvidenceAgeMs: input.maxEvidenceAgeMs
      });
      if (!boundRes.valid) {
        for (const v of boundRes.violations) {
          violations.push({ code: v.code, message: `${v.field ? `${v.field}: ` : ''}${v.message}` });
        }
        return false;
      }
    }
  }
  return true;
}

export function enforceCuratedTestnetExecutionPolicy(
  input: CuratedTestnetExecutionPolicyInput
): CuratedTestnetExecutionPolicyResult {
  const violations: RpcQuorumConfigViolation[] = [];
  const entry = CURATED_TESTNET_NETWORK_INVENTORY[input.networkId] ?? null;
  const requireIsolatedBroadcast = input.requireIsolatedBroadcastProvider ?? true;
  let manifestReady = false;

  if (!entry) {
    violations.push({
      code: 'UNCURATED_TESTNET_NETWORK',
      message: `Network "${input.networkId}" is not in CURATED_TESTNET_NETWORK_INVENTORY`
    });
    return {
      allowed: false,
      broadcastEligible: false,
      manifestReady: false,
      networkEntry: null,
      readOnlyUrls: [],
      broadcastUrls: [],
      missingEnvVars: [],
      violations
    };
  }

  if (entry.family === 'SOLANA' || entry.registryStatus === 'NOT_ONBOARDED') {
    violations.push({
      code: 'NETWORK_NOT_ONBOARDED',
      message: `Network "${input.networkId}" (${entry.networkIdentityKey}) has status "${entry.registryStatus}" and is not eligible for execution`
    });
  }

  if (Number(entry.chainId) !== Number(input.expectedChainId)) {
    violations.push({
      code: 'CHAIN_ID_MISMATCH',
      message: `Expected chainId ${input.expectedChainId} disagrees with curated chainId ${entry.chainId} for "${input.networkId}"`
    });
  }

  const authoritative = Object.values(ELIS_AUTHORITATIVE_NETWORKS).find(
    (n) => n.networkId === entry.networkId
  );
  if (authoritative && authoritative.environment !== entry.environment) {
    violations.push({
      code: 'ENVIRONMENT_MISMATCH',
      message: `Authoritative environment "${authoritative.environment}" disagrees with curated environment "${entry.environment}"`
    });
  }

  const envResolved = resolveEnvRpcEndpoints(entry.networkId, input.env ?? process.env);

  if (input.executionMode === 'LIVE_TESTNET') {
    if (input.requireManifestReadyForBroadcast === false) {
      violations.push({
        code: 'MANIFEST_POLICY_CANNOT_BE_DISABLED',
        message: 'Mandatory deployment manifest readiness validation cannot be disabled in LIVE_TESTNET mode'
      });
    }
    if (requireIsolatedBroadcast && envResolved.broadcastUrls.length === 0) {
      violations.push({
        code: 'MISSING_ISOLATED_BROADCAST_PROVIDER',
        message: `LIVE_TESTNET execution on "${entry.networkId}" requires isolated broadcast binding ${entry.envBindings.broadcastEnvVar}`
      });
    }

    const readOpIds = [
      input.operatorIds?.primaryRead ?? envResolved.readOnlyOperators[0],
      input.operatorIds?.secondaryRead ?? envResolved.readOnlyOperators[1]
    ];
    const bcastOpId = input.operatorIds?.broadcast ?? envResolved.broadcastOperators[0];

    const quorumEndpoints: RpcQuorumConfigEndpointInput[] = [
      ...envResolved.readOnlyUrls.map((url, idx) => ({
        url,
        operatorId: readOpIds[idx],
        role: 'READ_ONLY' as const
      })),
      ...envResolved.broadcastUrls.map((url, idx) => ({
        url,
        operatorId: idx === 0 ? bcastOpId : undefined,
        role: 'BROADCAST' as const
      }))
    ];

    const quorumResult = validateTestnetRpcQuorumConfig({
      networkId: entry.networkId,
      environment: entry.environment,
      expectedChainId: entry.chainId,
      minIndependentEndpoints: entry.requiredMinimumEndpoints,
      timeoutMs: entry.timeoutAndRetryBounds.defaultTimeoutMs,
      maxReadRetries: entry.timeoutAndRetryBounds.maxReadRetries,
      broadcastRetriesAllowed: 0,
      requireIsolatedBroadcastProvider: requireIsolatedBroadcast,
      requireApprovedOperators: true,
      approvedOperators: input.approvedOperators,
      approvedSharedDomainOperators: input.approvedSharedDomainOperators,
      allowLocalhostHttpForTest: input.allowLocalhostHttpForTest,
      endpoints: quorumEndpoints
    });

    violations.push(...quorumResult.violations);

    const authoritativeValidator = resolveAuthoritativeContractsManifestValidator();
    let manifestSchemaValid = false;
    if (!authoritativeValidator) {
      violations.push({
        code: 'MANIFEST_VALIDATOR_UNAVAILABLE',
        message: 'Authoritative manifest validator (@elis/contracts) unavailable to certify deployment readiness'
      });
    } else {
      if (input.manifestValidator && !isAuthoritativeManifestValidatorMatch(input.manifestValidator, authoritativeValidator)) {
        violations.push({
          code: 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED',
          message: 'Custom or non-authoritative manifestValidator overrides cannot replace @elis/contracts during LIVE_TESTNET authorization'
        });
      }
      if (input.manifest === undefined || input.manifest === null || typeof input.manifest !== 'object') {
        violations.push({
          code: 'MISSING_DEPLOYMENT_MANIFEST',
          message: `LIVE_TESTNET execution on "${entry.networkId}" (${entry.chainId}) requires a validated VERIFIED deployment manifest`
        });
      } else {
        const schemaRes = authoritativeValidator.validateTestnetDeploymentManifest(input.manifest);
        if (!schemaRes.valid) {
          violations.push({
            code: 'INVALID_DEPLOYMENT_MANIFEST',
            message: `Deployment manifest failed schema validation: ${schemaRes.violations[0]?.code || 'INVALID_SCHEMA'} — ${schemaRes.violations[0]?.message || 'Malformed manifest'}`
          });
        } else {
          manifestSchemaValid = true;
          const m = input.manifest as Record<string, unknown>;
          const readiness = authoritativeValidator.isManifestReadyForExecution(input.manifest);
          if (!readiness.ready) {
            violations.push({
              code: 'MANIFEST_NOT_READY_FOR_EXECUTION',
              message: readiness.reason || 'Deployment manifest is not ready for broadcast execution'
            });
          } else if (Number(m.chainId) !== Number(entry.chainId) || m.networkId !== entry.networkId || m.environment !== entry.environment) {
            violations.push({
              code: 'MANIFEST_NETWORK_MISMATCH',
              message: `Supplied manifest (${m.networkId}/${m.chainId}/${m.environment}) does not match target (${entry.networkId}/${entry.chainId}/${entry.environment})`
            });
          } else {
            manifestReady = true;
          }
        }
      }
    }

    if (!applyOnChainEvidencePolicy(input, entry, authoritativeValidator, manifestSchemaValid, violations)) {
      manifestReady = false;
    }
  } else {
    // READ_ONLY & PREFLIGHT modes must still strictly validate any configured RPC endpoints & any supplied manifest.
    if (envResolved.readOnlyUrls.length > 0 || envResolved.broadcastUrls.length > 0) {
      const readOpIds = [
        input.operatorIds?.primaryRead ?? envResolved.readOnlyOperators[0],
        input.operatorIds?.secondaryRead ?? envResolved.readOnlyOperators[1]
      ];
      const bcastOpId = input.operatorIds?.broadcast ?? envResolved.broadcastOperators[0];
      const quorumEndpoints: RpcQuorumConfigEndpointInput[] = [
        ...envResolved.readOnlyUrls.map((url, idx) => ({
          url,
          operatorId: readOpIds[idx],
          role: 'READ_ONLY' as const
        })),
        ...envResolved.broadcastUrls.map((url, idx) => ({
          url,
          operatorId: idx === 0 ? bcastOpId : undefined,
          role: 'BROADCAST' as const
        }))
      ];
      const readQuorumCheck = validateTestnetRpcQuorumConfig({
        networkId: entry.networkId,
        environment: entry.environment,
        expectedChainId: entry.chainId,
        minIndependentEndpoints:
          input.executionMode === 'READ_ONLY' ? 1 : entry.requiredMinimumEndpoints,
        timeoutMs: entry.timeoutAndRetryBounds.defaultTimeoutMs,
        maxReadRetries: entry.timeoutAndRetryBounds.maxReadRetries,
        broadcastRetriesAllowed: 0,
        requireIsolatedBroadcastProvider: false,
        requireApprovedOperators: Boolean(
          (input.approvedOperators && input.approvedOperators.length > 0) ||
          readOpIds.some(Boolean)
        ),
        approvedOperators: input.approvedOperators,
        approvedSharedDomainOperators: input.approvedSharedDomainOperators,
        allowLocalhostHttpForTest: input.allowLocalhostHttpForTest,
        endpoints: quorumEndpoints
      });
      violations.push(...readQuorumCheck.violations);
    }

    let preflightManifestSchemaValid = false;
    let authoritativeValidatorForPreflight: AuthoritativeContractsValidators | null = null;
    if (input.manifest !== undefined) {
      authoritativeValidatorForPreflight = resolveAuthoritativeContractsManifestValidator();
      const authoritativeValidator = authoritativeValidatorForPreflight;
      if (!authoritativeValidator) {
        violations.push({
          code: 'MANIFEST_VALIDATOR_UNAVAILABLE',
          message: 'Authoritative manifest validator unavailable'
        });
      } else {
        if (
          input.manifestValidator &&
          !isAuthoritativeManifestValidatorMatch(input.manifestValidator, authoritativeValidator) &&
          (input.executionMode === 'PREFLIGHT' || input.requireManifestReadyForBroadcast === true)
        ) {
          violations.push({
            code: 'NON_AUTHORITATIVE_MANIFEST_VALIDATOR_REJECTED',
            message: 'Custom manifestValidator overrides cannot replace @elis/contracts during PREFLIGHT or manifest readiness validation'
          });
        }
        const schemaRes = authoritativeValidator.validateTestnetDeploymentManifest(input.manifest);
        if (!schemaRes.valid) {
          violations.push({
            code: 'INVALID_DEPLOYMENT_MANIFEST',
            message: `Manifest invalid: ${schemaRes.violations[0]?.code} — ${schemaRes.violations[0]?.message}`
          });
        } else {
          preflightManifestSchemaValid = true;
          const m = input.manifest as Record<string, unknown>;
          if (Number(m.chainId) !== Number(entry.chainId) || m.networkId !== entry.networkId || m.environment !== entry.environment) {
            violations.push({
              code: 'MANIFEST_NETWORK_MISMATCH',
              message: `Supplied manifest (${m.networkId}/${m.chainId}/${m.environment}) does not match target (${entry.networkId}/${entry.chainId}/${entry.environment})`
            });
          } else if (input.requireManifestReadyForBroadcast === true) {
            const readiness = authoritativeValidator.isManifestReadyForExecution(input.manifest);
            if (!readiness.ready) {
              violations.push({
                code: 'MANIFEST_NOT_READY_FOR_EXECUTION',
                message: readiness.reason || 'Manifest is not ready for broadcast'
              });
            } else {
              manifestReady = true;
            }
          }
        }
      }
    } else if (input.requireManifestReadyForBroadcast === true) {
      violations.push({
        code: 'MISSING_DEPLOYMENT_MANIFEST',
        message: 'Manifest readiness requested without providing manifest object'
      });
    }

    if (!applyOnChainEvidencePolicy(input, entry, authoritativeValidatorForPreflight, preflightManifestSchemaValid, violations)) {
      manifestReady = false;
    }
  }

  const allowed = violations.length === 0;
  return {
    allowed,
    broadcastEligible: input.executionMode === 'LIVE_TESTNET' && allowed && manifestReady,
    manifestReady,
    networkEntry: entry,
    readOnlyUrls: envResolved.readOnlyUrls.map(sanitizeRpcUrl),
    broadcastUrls: input.executionMode === 'LIVE_TESTNET' ? envResolved.broadcastUrls.map(sanitizeRpcUrl) : [],
    missingEnvVars: envResolved.missingEnvVars,
    violations
  };
}

export interface RpcQuorumConfigViolation {
  code: string;
  message: string;
  sanitizedTarget?: string;
}

export interface RpcQuorumConfigValidationResult {
  valid: boolean;
  networkId: string;
  uniqueReadEndpointCount: number;
  uniqueBroadcastEndpointCount: number;
  independentReadOperators: number;
  violations: RpcQuorumConfigViolation[];
}

export function validateTestnetRpcQuorumConfig(input: RpcQuorumConfigInput): RpcQuorumConfigValidationResult {
  const violations: RpcQuorumConfigViolation[] = [];
  const requestedMin = input.minIndependentEndpoints ?? 2;
  const minEndpoints = Math.max(1, requestedMin);

  if (input.environment !== 'TESTNET' && input.environment !== 'DEVNET') {
    violations.push({
      code: 'ENVIRONMENT_MISMATCH',
      message: `Testnet quorum policy applies only to TESTNET/DEVNET environments, received "${input.environment}"`
    });
  }

  const authoritative = Object.values(ELIS_AUTHORITATIVE_NETWORKS).find(
    (n) => n.networkId === input.networkId
  );
  if (authoritative && authoritative.environment === 'MAINNET') {
    violations.push({
      code: 'MAINNET_MIXUP',
      message: `Network "${input.networkId}" is classified as MAINNET and cannot enter testnet RPC quorum config`
    });
  }
  if (authoritative && authoritative.family === 'EVM' && authoritative.numericChainId !== Number(input.expectedChainId)) {
    violations.push({
      code: 'CHAIN_ID_MISMATCH',
      message: `Expected chainId ${input.expectedChainId} disagrees with authoritative chainId ${authoritative.numericChainId} for "${input.networkId}"`
    });
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS.defaultTimeoutMs;
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS.minTimeoutMs ||
    timeoutMs > DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS.maxTimeoutMs
  ) {
    violations.push({
      code: 'TIMEOUT_OUT_OF_BOUNDS',
      message: `RPC timeout ${timeoutMs}ms violates bounds [${DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS.minTimeoutMs}, ${DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS.maxTimeoutMs}]`
    });
  }

  const maxReadRetries = input.maxReadRetries ?? DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS.maxReadRetries;
  if (!Number.isInteger(maxReadRetries) || maxReadRetries < 0 || maxReadRetries > DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS.maxReadRetries) {
    violations.push({
      code: 'RETRY_BOUND_EXCEEDED',
      message: `maxReadRetries ${maxReadRetries} exceeds allowed maximum ${DEFAULT_TESTNET_TIMEOUT_RETRY_BOUNDS.maxReadRetries}`
    });
  }

  const broadcastRetries = input.broadcastRetriesAllowed ?? 0;
  if (broadcastRetries !== 0) {
    violations.push({
      code: 'BROADCAST_RETRY_PROHIBITED',
      message: `broadcastRetriesAllowed must be 0 to prevent double-spend ambiguity (received ${broadcastRetries})`
    });
  }

  const seenReadUrls = new Set<string>();
  const readHosts = new Set<string>();
  const readDomains = new Map<string, string>();
  const readOperators = new Set<string>();
  const readUrlsSet = new Set<string>();
  const broadcastUrlsSet = new Set<string>();
  const requireIsolatedBroadcast = input.requireIsolatedBroadcastProvider ?? true;
  const approvedOperatorOverrides = new Set(
    (input.approvedSharedDomainOperators ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean)
  );
  const callerApprovedOperators = new Set(
    (input.approvedOperators ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean)
  );

  for (const ep of input.endpoints || []) {
    if (!ep.url || typeof ep.url !== 'string' || ep.url.trim() === '') {
      violations.push({ code: 'EMPTY_ENDPOINT_URL', message: 'RPC endpoint URL must be non-empty' });
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(ep.url.trim());
    } catch {
      violations.push({ code: 'MALFORMED_RPC_URL', message: 'Malformed RPC URL', sanitizedTarget: sanitizeRpcUrl(ep.url) });
      continue;
    }

    const isLocalhost = isLoopbackRpcHost(parsed.hostname);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:' && !(input.allowLocalhostHttpForTest && isLocalhost && (parsed.protocol === 'http:' || parsed.protocol === 'ws:'))) {
      violations.push({
        code: 'INSECURE_RPC_TRANSPORT',
        message: `Testnet RPC endpoint must use https:// or wss:// (found ${parsed.protocol})`,
        sanitizedTarget: sanitizeRpcUrl(ep.url)
      });
    }

    if (isPlaceholderOrDemoRpcUrl(ep.url)) {
      violations.push({
        code: 'DEMO_OR_PLACEHOLDER_ENDPOINT',
        message: 'Demo or placeholder RPC endpoint URLs are prohibited for controlled testing',
        sanitizedTarget: sanitizeRpcUrl(ep.url)
      });
    }

    if (hasEmbeddedUrlCredentials(ep.url)) {
      violations.push({
        code: 'EMBEDDED_URL_CREDENTIALS',
        message: 'RPC URL must not embed credentials or secret query parameters; use environment bindings',
        sanitizedTarget: sanitizeRpcUrl(ep.url)
      });
    }

    const explicitOpId = ep.operatorId && ep.operatorId.trim() ? ep.operatorId.trim().toLowerCase() : '';
    const baseDomain = extractRegistrableDomain(parsed.hostname);
    if (!explicitOpId && !isLocalhost) {
      violations.push({
        code: 'MISSING_OPERATOR_IDENTITY',
        message: 'RPC endpoint must explicitly declare an operatorId to verify quorum independence',
        sanitizedTarget: sanitizeRpcUrl(ep.url)
      });
    } else if (explicitOpId && GENERIC_OPERATOR_PLACEHOLDERS.has(explicitOpId)) {
      violations.push({
        code: 'GENERIC_OPERATOR_IDENTITY_REJECTED',
        message: `Generic placeholder operatorId "${explicitOpId}" is rejected; declare an authentic operator identifier`,
        sanitizedTarget: sanitizeRpcUrl(ep.url)
      });
    } else if (
      input.requireApprovedOperators &&
      explicitOpId &&
      !isLocalhost &&
      !APPROVED_RPC_OPERATOR_IDS.has(explicitOpId) &&
      !callerApprovedOperators.has(explicitOpId) &&
      !approvedOperatorOverrides.has(explicitOpId)
    ) {
      violations.push({
        code: 'UNAPPROVED_OPERATOR_IDENTITY',
        message: `Operator "${explicitOpId}" is not in APPROVED_RPC_OPERATOR_IDS or validated approvedOperators configuration`,
        sanitizedTarget: sanitizeRpcUrl(ep.url)
      });
    }

    if (!isLocalhost && explicitOpId) {
      const domainVendor = KNOWN_OPERATOR_DOMAINS[baseDomain];
      const claimedVendorDomain = KNOWN_VENDOR_TO_DOMAIN[explicitOpId];
      if (domainVendor && domainVendor !== explicitOpId) {
        violations.push({
          code: 'CONFLICTING_OPERATOR_METADATA',
          message: `Endpoint domain "${baseDomain}" belongs to operator "${domainVendor}" but claimed "${explicitOpId}"`,
          sanitizedTarget: sanitizeRpcUrl(ep.url)
        });
      } else if (claimedVendorDomain && claimedVendorDomain !== baseDomain) {
        violations.push({
          code: 'CONFLICTING_OPERATOR_METADATA',
          message: `Operator "${explicitOpId}" requires vendor domain "${claimedVendorDomain}" but received "${baseDomain}"`,
          sanitizedTarget: sanitizeRpcUrl(ep.url)
        });
      }
    }

    const dedupKey = normalizeRpcUrlForDedup(ep.url);
    if (ep.role === 'READ_ONLY' || ep.role === 'PREFLIGHT') {
      if (seenReadUrls.has(dedupKey)) {
        violations.push({
          code: 'DUPLICATE_RPC_ENDPOINT',
          message: `Duplicate read/preflight RPC endpoint detected`,
          sanitizedTarget: sanitizeRpcUrl(ep.url)
        });
        continue;
      }
      seenReadUrls.add(dedupKey);
      readUrlsSet.add(dedupKey);
      readHosts.add(isLocalhost && input.allowLocalhostHttpForTest ? parsed.host.toLowerCase() : parsed.hostname.toLowerCase());

      if (explicitOpId && !GENERIC_OPERATOR_PLACEHOLDERS.has(explicitOpId)) {
        if (readOperators.has(explicitOpId) && !isLocalhost) {
          violations.push({
            code: 'NON_INDEPENDENT_OPERATOR',
            message: `Multiple endpoints share operator "${explicitOpId}" and do not provide independent quorum`,
            sanitizedTarget: sanitizeRpcUrl(ep.url)
          });
        }
        readOperators.add(explicitOpId);
      } else if (isLocalhost && input.allowLocalhostHttpForTest) {
        readOperators.add(`localhost:${parsed.port || '80'}`);
      }

      if (!isLocalhost) {
        const prevOperator = readDomains.get(baseDomain);
        if (prevOperator !== undefined) {
          const isSingleKnownVendor = Boolean(KNOWN_OPERATOR_DOMAINS[baseDomain]);
          const bothExplicitlyApprovedMultiTenant =
            !isSingleKnownVendor &&
            explicitOpId !== '' &&
            prevOperator !== '' &&
            prevOperator !== explicitOpId &&
            approvedOperatorOverrides.has(explicitOpId) &&
            approvedOperatorOverrides.has(prevOperator);
          if (!bothExplicitlyApprovedMultiTenant) {
            violations.push({
              code: 'SHARED_PROVIDER_DOMAIN',
              message: `Multiple read endpoints share provider domain "${baseDomain}" and cannot establish independent infrastructure quorum`,
              sanitizedTarget: sanitizeRpcUrl(ep.url)
            });
          }
        } else {
          readDomains.set(baseDomain, explicitOpId);
        }
      }
    } else if (ep.role === 'BROADCAST') {
      broadcastUrlsSet.add(dedupKey);
    }
  }

  if (readUrlsSet.size < minEndpoints) {
    violations.push({
      code: 'INSUFFICIENT_QUORUM_ENDPOINTS',
      message: `Network "${input.networkId}" configures ${readUrlsSet.size} unique read endpoint(s), below required minimum ${minEndpoints}`
    });
  }

  if (readOperators.size < minEndpoints) {
    violations.push({
      code: 'INSUFFICIENT_INDEPENDENT_OPERATORS',
      message: `Network "${input.networkId}" has ${readOperators.size} independent operator(s), below required minimum ${minEndpoints}`
    });
  }

  if (requireIsolatedBroadcast) {
    if (broadcastUrlsSet.size === 0) {
      violations.push({
        code: 'MISSING_ISOLATED_BROADCAST_PROVIDER',
        message: `Network "${input.networkId}" requires a dedicated broadcast RPC provider binding`
      });
    } else {
      for (const bUrl of broadcastUrlsSet) {
        if (readUrlsSet.has(bUrl)) {
          violations.push({
            code: 'READ_BROADCAST_ENDPOINT_OVERLAP',
            message: `Broadcast provider must be isolated from shared read-only pool`,
            sanitizedTarget: sanitizeRpcUrl(bUrl)
          });
        }
      }
    }
  }

  return {
    valid: violations.length === 0,
    networkId: input.networkId,
    uniqueReadEndpointCount: readUrlsSet.size,
    uniqueBroadcastEndpointCount: broadcastUrlsSet.size,
    independentReadOperators: readOperators.size,
    violations
  };
}

export function resolveEnvRpcEndpoints(
  networkId: string,
  env: Record<string, string | undefined> = process.env
): {
  readOnlyUrls: string[];
  broadcastUrls: string[];
  readOnlyOperators: Array<string | undefined>;
  broadcastOperators: Array<string | undefined>;
  boundEnvVars: string[];
  missingEnvVars: string[];
} {
  const entry = CURATED_TESTNET_NETWORK_INVENTORY[networkId];
  if (!entry) {
    throw new Error(`UNKNOWN_TESTNET_NETWORK: "${networkId}" is not in CURATED_TESTNET_NETWORK_INVENTORY`);
  }
  const vars = [
    {
      key: entry.envBindings.primaryReadEnvVar,
      operatorKey: `${entry.envBindings.primaryReadEnvVar}_OPERATOR`,
      role: 'READ_ONLY' as const
    },
    {
      key: entry.envBindings.secondaryReadEnvVar,
      operatorKey: `${entry.envBindings.secondaryReadEnvVar}_OPERATOR`,
      role: 'READ_ONLY' as const
    },
    {
      key: entry.envBindings.broadcastEnvVar,
      operatorKey: `${entry.envBindings.broadcastEnvVar}_OPERATOR`,
      role: 'BROADCAST' as const
    }
  ];
  const readOnlyUrls: string[] = [];
  const broadcastUrls: string[] = [];
  const readOnlyOperators: Array<string | undefined> = [];
  const broadcastOperators: Array<string | undefined> = [];
  const boundEnvVars: string[] = [];
  const missingEnvVars: string[] = [];

  for (const item of vars) {
    const val = env[item.key];
    const opVal = env[item.operatorKey];
    const normalizedOp = typeof opVal === 'string' && opVal.trim().length > 0 ? opVal.trim() : undefined;
    if (typeof val === 'string' && val.trim().length > 0) {
      boundEnvVars.push(item.key);
      if (item.role === 'BROADCAST') {
        broadcastUrls.push(val.trim());
        broadcastOperators.push(normalizedOp);
      } else {
        readOnlyUrls.push(val.trim());
        readOnlyOperators.push(normalizedOp);
      }
    } else {
      missingEnvVars.push(item.key);
    }
  }
  return { readOnlyUrls, broadcastUrls, readOnlyOperators, broadcastOperators, boundEnvVars, missingEnvVars };
}

export function auditRegistryTestnetRpcCoverage(): Array<{
  networkId: string;
  chainId: number | string;
  chainsDataEndpointCount: number;
  authoritativeRegistryEndpointCount: number;
  requiredMinimumEndpoints: number;
  meetsStaticMinimum: boolean;
  eligibleForControlledTesting: boolean;
  discrepancies: string[];
}> {
  return Object.values(CURATED_TESTNET_NETWORK_INVENTORY).map((entry) => {
    const chainCfg = ELIS_TESTNET_CHAINS[entry.networkId];
    const authCfg = ELIS_AUTHORITATIVE_NETWORKS[entry.networkId];
    const chainsCount = chainCfg?.rpcEndpoints?.length ?? 0;
    const authCount = authCfg?.rpcEndpoints?.length ?? 0;
    return {
      networkId: entry.networkId,
      chainId: entry.chainId,
      chainsDataEndpointCount: chainsCount,
      authoritativeRegistryEndpointCount: authCount,
      requiredMinimumEndpoints: entry.requiredMinimumEndpoints,
      meetsStaticMinimum: Math.min(chainsCount, authCount) >= entry.requiredMinimumEndpoints,
      eligibleForControlledTesting: entry.eligibleForControlledTesting,
      discrepancies: [...entry.registryDiscrepancies]
    };
  });
}
