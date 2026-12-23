import { ELIS_DEPLOYMENTS } from './deployments';
import { validateEvmAddress } from './addressValidator';
import { isPermit2Supported, validatePermit2ChainDependency } from './protocols/permit2';

export const DEPLOYMENT_MANIFEST_SCHEMA_VERSION = 'elis.deployment-manifest.v1' as const;
export const DEPLOYMENT_MANIFEST_VERSION = '1.0.0' as const;

export type ManifestEnvironment = 'TESTNET' | 'DEVNET' | 'MAINNET' | 'LOCAL';
export type ManifestVerificationStatus =
  | 'NOT_DEPLOYED'
  | 'UNVERIFIED'
  | 'PENDING_ONCHAIN_VERIFICATION'
  | 'VERIFIED';

export type ManifestProvenance = 'MANIFEST_DECLARATION_ONLY';

export const REQUIRED_ELIS_MANIFEST_CONTRACTS = [
  { key: 'treasury', contractName: 'ElisTreasury' },
  { key: 'feeController', contractName: 'ElisFeeController' },
  { key: 'v1Factory', contractName: 'ElisV1Factory' },
  { key: 'v1Router', contractName: 'ElisV1Router' },
  { key: 'v2Factory', contractName: 'ElisV2Factory' },
  { key: 'v2Router', contractName: 'ElisV2Router' },
  { key: 'v3Factory', contractName: 'ElisV3Factory' },
  { key: 'v3Router', contractName: 'ElisV3Router' },
  { key: 'v3PositionManager', contractName: 'ElisV3PositionManager' },
  { key: 'unifiedRouter', contractName: 'ElisRouter' },
  { key: 'crossChainRouter', contractName: 'ElisCrossChainRouter' }
] as const;

export type ElisManifestContractKey = typeof REQUIRED_ELIS_MANIFEST_CONTRACTS[number]['key'];

export interface ContractDeploymentRecord {
  contractName: string;
  address: string | null;
  deploymentTxHash: string | null;
  deploymentBlockNumber: number | null;
  runtimeBytecodeHash: string | null;
  verificationStatus: ManifestVerificationStatus;
  evidenceReferences: string[];
}

export const EXPECTED_SAFE_OWNER_COUNT = 4 as const;
export const EXPECTED_SAFE_THRESHOLD = 3 as const;

export interface OwnershipGovernanceVerification {
  expectedGovernanceAddress: string | null;
  observedGovernanceOwner: string | null;
  pendingGovernanceAddress: string | null;
  emergencyPauseGuardian: string | null;
  ownershipVerified: boolean;
  ownershipEvidenceRef: string | null;
  safeOwners?: string[] | null;
  safeThreshold?: number | null;
  expectedSafeOwners?: string[] | null;
  expectedSafeThreshold?: number | null;
}

export interface RequiredDependencyAddressRecord {
  dependencyName: string;
  address: string | null;
  requiredForExecution: boolean;
  sourceConfigRef: string;
  bytecodeVerified: boolean;
}

export interface TestnetDeploymentManifest {
  manifestVersion: string;
  schemaVersion: typeof DEPLOYMENT_MANIFEST_SCHEMA_VERSION;
  networkId: string;
  networkIdentityKey: string;
  chainId: number;
  environment: ManifestEnvironment;
  provenance: ManifestProvenance;
  compilerVersion: string;
  sourceCommit: string | null;
  deploymentTimestamp: string | null;
  verificationStatus: ManifestVerificationStatus;
  evidenceReferences: string[];
  ownershipGovernance: OwnershipGovernanceVerification;
  requiredDependencies: Record<string, RequiredDependencyAddressRecord>;
  contracts: Record<ElisManifestContractKey, ContractDeploymentRecord>;
}

export interface ManifestValidationViolation {
  code: string;
  field: string;
  message: string;
}

export interface ManifestValidationResult {
  valid: boolean;
  violations: ManifestValidationViolation[];
}

export interface OnChainReceiptLog {
  address?: string | null;
  topics?: readonly string[] | null;
  data?: string | null;
}

export interface OnChainManifestReceipt {
  transactionHash?: string;
  hash?: string;
  blockNumber?: number;
  status?: number;
  chainId?: number;
  to?: string | null;
  contractAddress?: string | null;
  logs?: readonly OnChainReceiptLog[] | null;
}

export interface OnChainManifestTransaction {
  hash?: string;
  to?: string | null;
  from?: string | null;
  data?: string;
  input?: string;
  value?: string | bigint;
  chainId?: number;
  blockNumber?: number | null;
}

export type ContractGovernanceRoleMethod = 'governance' | 'feeToSetter' | 'owner';

export interface DeployScriptContractMapping {
  deployOrder: number;
  deployScriptField: string;
  contractName: string;
  manifestTarget: 'core' | 'companion';
  manifestKey: ElisManifestContractKey | 'circuitBreaker';
  governanceRoleMethod: ContractGovernanceRoleMethod | null;
  twoStepHandoff: boolean;
}

export const DEPLOY_SCRIPT_CONTRACT_MAPPINGS: readonly DeployScriptContractMapping[] = [
  { deployOrder: 1, deployScriptField: 'treasuryAddr', contractName: 'ElisTreasury', manifestTarget: 'core', manifestKey: 'treasury', governanceRoleMethod: 'governance', twoStepHandoff: true },
  { deployOrder: 2, deployScriptField: 'circuitBreakerAddr', contractName: 'ElisCircuitBreaker', manifestTarget: 'companion', manifestKey: 'circuitBreaker', governanceRoleMethod: 'governance', twoStepHandoff: false },
  { deployOrder: 3, deployScriptField: 'feeControllerAddr', contractName: 'ElisFeeController', manifestTarget: 'core', manifestKey: 'feeController', governanceRoleMethod: 'governance', twoStepHandoff: true },
  { deployOrder: 4, deployScriptField: 'v1FactoryAddr', contractName: 'ElisV1Factory', manifestTarget: 'core', manifestKey: 'v1Factory', governanceRoleMethod: 'feeToSetter', twoStepHandoff: false },
  { deployOrder: 5, deployScriptField: 'v1RouterAddr', contractName: 'ElisV1Router', manifestTarget: 'core', manifestKey: 'v1Router', governanceRoleMethod: null, twoStepHandoff: false },
  { deployOrder: 6, deployScriptField: 'v2FactoryAddr', contractName: 'ElisV2Factory', manifestTarget: 'core', manifestKey: 'v2Factory', governanceRoleMethod: 'governance', twoStepHandoff: false },
  { deployOrder: 7, deployScriptField: 'v2RouterAddr', contractName: 'ElisV2Router', manifestTarget: 'core', manifestKey: 'v2Router', governanceRoleMethod: null, twoStepHandoff: false },
  { deployOrder: 8, deployScriptField: 'v3FactoryAddr', contractName: 'ElisV3Factory', manifestTarget: 'core', manifestKey: 'v3Factory', governanceRoleMethod: 'owner', twoStepHandoff: false },
  { deployOrder: 9, deployScriptField: 'v3RouterAddr', contractName: 'ElisV3Router', manifestTarget: 'core', manifestKey: 'v3Router', governanceRoleMethod: null, twoStepHandoff: false },
  { deployOrder: 10, deployScriptField: 'v3PositionManagerAddr', contractName: 'ElisV3PositionManager', manifestTarget: 'core', manifestKey: 'v3PositionManager', governanceRoleMethod: null, twoStepHandoff: false },
  { deployOrder: 11, deployScriptField: 'unifiedRouterAddr', contractName: 'ElisRouter', manifestTarget: 'core', manifestKey: 'unifiedRouter', governanceRoleMethod: 'governance', twoStepHandoff: false },
  { deployOrder: 12, deployScriptField: 'crossChainRouterAddr', contractName: 'ElisCrossChainRouter', manifestTarget: 'core', manifestKey: 'crossChainRouter', governanceRoleMethod: 'owner', twoStepHandoff: false }
] as const;

export const GOVERNED_CORE_CONTRACT_ROLES: Readonly<Partial<Record<ElisManifestContractKey, ContractGovernanceRoleMethod>>> =
  Object.fromEntries(
    DEPLOY_SCRIPT_CONTRACT_MAPPINGS
      .filter((m): m is DeployScriptContractMapping & { manifestKey: ElisManifestContractKey; governanceRoleMethod: ContractGovernanceRoleMethod } =>
        m.manifestTarget === 'core' && m.governanceRoleMethod !== null
      )
      .map((m) => [m.manifestKey, m.governanceRoleMethod])
  ) as Partial<Record<ElisManifestContractKey, ContractGovernanceRoleMethod>>;

export const GOVERNED_CORE_MANIFEST_KEYS: ReadonlySet<ElisManifestContractKey> = new Set<ElisManifestContractKey>(
  Object.keys(GOVERNED_CORE_CONTRACT_ROLES) as ElisManifestContractKey[]
);

export interface OnChainManifestReader {
  getChainId?: () => Promise<number>;
  getCode: (address: string) => Promise<string>;
  getTransactionReceipt?: (txHash: string) => Promise<OnChainManifestReceipt | null>;
  getTransaction?: (txHash: string) => Promise<OnChainManifestTransaction | null>;
  getGovernanceOwner?: (contractAddress: string) => Promise<string | null>;
  getContractGovernanceRole?: (
    contractAddress: string,
    roleMethod: ContractGovernanceRoleMethod
  ) => Promise<string | null>;
}

export type OnChainVerificationLevel =
  | 'DECLARATION_ONLY'
  | 'PARTIALLY_VERIFIED'
  | 'INDEPENDENTLY_VERIFIED';

export interface OnChainDependencyCheck {
  address: string | null;
  bytecodePresent: boolean;
  reason?: string;
}

export interface OnChainManifestVerificationResult {
  provenance: 'ON_CHAIN_RPC_VERIFIED';
  verificationLevel: OnChainVerificationLevel;
  verified: boolean;
  chainIdVerified: boolean;
  observedChainId: number | null;
  governanceVerified: boolean;
  checkedAtIso: string;
  contractChecks: Record<
    string,
    {
      address: string | null;
      bytecodePresent: boolean;
      runtimeHashMatched: boolean | null;
      receiptConfirmed: boolean | null;
      contractAddressMatched: boolean | null;
      governanceOwnerMatched: boolean | null;
      reason?: string;
    }
  >;
  dependencyChecks?: Record<string, OnChainDependencyCheck>;
  failures: string[];
}

export interface CompanionOnChainVerificationResult {
  provenance: 'ON_CHAIN_RPC_VERIFIED';
  verified: boolean;
  chainIdVerified: boolean;
  bytecodePresent: boolean;
  runtimeHashMatched: boolean;
  receiptConfirmed: boolean;
  contractAddressMatched: boolean;
  governanceOwnerMatched: boolean;
  emergencyGuardianMatched: boolean;
  address: string | null;
  observedChainId: number | null;
  checkedAtIso: string;
  failures: string[];
}

export type HandoffExecutionMode = 'DIRECT' | 'SAFE_EXECUTION';
export type HandoffPhase = 'PHASE_1_INITIATION' | 'PHASE_2_ACCEPTANCE';

export interface VerifiedBootstrapHandoffRecord {
  targetKey: 'treasury' | 'feeController' | string;
  targetContractAddress: string;
  handoffTxHash: string;
  executionMode?: HandoffExecutionMode;
  outerReceiptTo?: string | null;
  safeExecutionVerified?: boolean;
  receiptConfirmed: boolean;
  receiptTxHash: string | null;
  receiptChainId: number | null;
  governanceTransferEventVerified: boolean;
  observedGovernanceRecipient: string | null;
  failures: string[];
}

export interface OnChainBootstrapHandoffVerificationResult {
  provenance: 'ON_CHAIN_RPC_VERIFIED';
  verified: boolean;
  chainIdVerified: boolean;
  observedChainId: number | null;
  handoffTxHash: string | null;
  receiptConfirmed: boolean;
  receiptChainId: number | null;
  receiptTxHash: string | null;
  governanceTransferEventVerified: boolean;
  observedGovernanceRecipient: string | null;
  verifiedContracts: string[];
  governanceOwnerVerified: boolean;
  observedGovernanceOwners: Record<string, string | null>;
  verifiedHandoffs?: VerifiedBootstrapHandoffRecord[];
  checkedAtIso: string;
  failures: string[];
}

export const DEFAULT_ONCHAIN_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const KNOWN_TESTNET_CHAIN_IDENTITY: Record<number, { networkId: string; environment: 'TESTNET' }> = {
  11155111: { networkId: 'sepolia', environment: 'TESTNET' },
  421614: { networkId: 'arbitrum_sepolia', environment: 'TESTNET' },
  84532: { networkId: 'base_sepolia', environment: 'TESTNET' },
  11155420: { networkId: 'optimism_sepolia', environment: 'TESTNET' },
  80002: { networkId: 'polygon_amoy', environment: 'TESTNET' }
};

export const KNOWN_MAINNET_CHAIN_IDS = new Set<number>([1, 10, 56, 137, 8453, 42161, 43114]);

const TX_OR_BYTES32_HASH_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ZERO_BYTES32_HEX = '0x' + '0'.repeat(64);
const EMPTY_CODE_KECCAK256 = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';
const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const COMPILER_VERSION_REGEX = /^\d+\.\d+\.\d+(?:\+commit\.[0-9a-fA-F]+)?$/;
const GOVERNANCE_TRANSFERRED_EVENT_TOPIC = '0x5f56bee8cffbe9a78652a74a60705edede02af10b0bbb888ca44b79a0d42ce80';
const OWNERSHIP_TRANSFERRED_EVENT_TOPIC = '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0';
const GOVERNANCE_TRANSFER_INITIATED_EVENT_TOPIC = '0x10705730e98da50fb257fd92cd2817af22aba5a69113af740907ab35133237a1';
const SAFE_EXECUTION_SUCCESS_EVENT_TOPIC = '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e';
const SAFE_EXECUTION_FAILURE_EVENT_TOPIC = '0x23428b18acfb3ea64b08dc0c1d296ea9c09702c09083ca5272e64d115b687d23';
const SAFE_EXEC_TRANSACTION_SELECTOR = '0x6a761202';
const TRANSFER_GOVERNANCE_SELECTOR = '0xd38bfff4';
const ACCEPT_GOVERNANCE_SELECTOR = '0x238efcbc';
const INDEXED_ADDRESS_TOPIC_REGEX = /^0x0{24}([0-9a-fA-F]{40})$/;
const GIT_SHA_REGEX = /^[0-9a-fA-F]{40}$/;

/**
 * Standard Foundry Anvil / Hardhat default deterministic EOA accounts (#0-#9)
 * derived from the well-known public development mnemonic. Strictly prohibited
 * from testnet/mainnet deployer, governance, guardian, and manifest identities.
 */
export const ANVIL_DEFAULT_EOA_ADDRESSES: readonly string[] = [
  '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  '0x70997970C51812dc3A010C7D01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
  '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
  '0x976EA74026E726554dB657fA54763abd0C3a0aa9',
  '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
  '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f',
  '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720'
] as const;

function buildAnvilAddressSet(): Set<string> {
  const out = new Set<string>(ANVIL_DEFAULT_EOA_ADDRESSES.map((addr) => addr.toLowerCase()));
  const anvil = ELIS_DEPLOYMENTS[31337];
  if (!anvil) return out;
  for (const contract of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
    const addr = anvil[contract.key];
    if (typeof addr === 'string') {
      out.add(addr.toLowerCase());
    }
  }
  return out;
}

export const ANVIL_DEVNET_ADDRESS_SET: ReadonlySet<string> = buildAnvilAddressSet();

export function isAnvilDevelopmentAddress(address: string | null | undefined): boolean {
  if (typeof address !== 'string') return false;
  const trimmed = address.trim();
  if (!trimmed) return false;
  return ANVIL_DEVNET_ADDRESS_SET.has(trimmed.toLowerCase());
}

const SENSITIVE_FIELD_NAMES = [
  'privatekey',
  'private_key',
  'secretkey',
  'secret_key',
  'mnemonic',
  'seedphrase',
  'seed_phrase',
  'apikey',
  'api_key',
  'accesstoken',
  'access_token',
  'bearertoken',
  'password',
  'signingkey'
];

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bsk_live_[0-9A-Za-z]{16,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /[?&](?:api_?key|key|token|secret|auth)=[^&\s]+/i,
  /https?:\/\/[^:\s/]+:[^@\s/]+@/i
];

const ALLOWED_TOP_LEVEL_KEYS = new Set<string>([
  'manifestVersion',
  'schemaVersion',
  'networkId',
  'networkIdentityKey',
  'chainId',
  'environment',
  'provenance',
  'compilerVersion',
  'sourceCommit',
  'deploymentTimestamp',
  'verificationStatus',
  'evidenceReferences',
  'ownershipGovernance',
  'requiredDependencies',
  'contracts'
]);

const ALLOWED_OWNERSHIP_GOVERNANCE_KEYS = new Set<string>([
  'expectedGovernanceAddress',
  'observedGovernanceOwner',
  'pendingGovernanceAddress',
  'emergencyPauseGuardian',
  'ownershipVerified',
  'ownershipEvidenceRef',
  'safeOwners',
  'safeThreshold',
  'expectedSafeOwners',
  'expectedSafeThreshold'
]);

const ALLOWED_DEPENDENCY_RECORD_KEYS = new Set<string>([
  'dependencyName',
  'address',
  'requiredForExecution',
  'sourceConfigRef',
  'bytecodeVerified'
]);

const ALLOWED_CONTRACT_RECORD_KEYS = new Set<string>([
  'contractName',
  'address',
  'deploymentTxHash',
  'deploymentBlockNumber',
  'runtimeBytecodeHash',
  'verificationStatus',
  'evidenceReferences'
]);

const ALLOWED_CONTRACT_SLOT_KEYS = new Set<string>(
  REQUIRED_ELIS_MANIFEST_CONTRACTS.map((spec) => spec.key)
);

const ALLOWED_COMPANION_SECURITY_KEYS = new Set<string>([
  'contractName',
  'chainId',
  'address',
  'deploymentTxHash',
  'deploymentBlockNumber',
  'runtimeBytecodeHash',
  'expectedGovernanceAddress',
  'expectedEmergencyGuardian',
  'verificationStatus',
  'evidenceReferences'
]);

const VALID_VERIFICATION_STATUSES = new Set<ManifestVerificationStatus>([
  'NOT_DEPLOYED',
  'UNVERIFIED',
  'PENDING_ONCHAIN_VERIFICATION',
  'VERIFIED'
]);

export function isZeroOrSyntheticPlaceholderAddress(address: string): boolean {
  const lower = address.trim().toLowerCase();
  if (lower === `0x${'00'.repeat(20)}`) return true;
  if (/^0x([0-9a-f])\1{39}$/i.test(lower)) return true;
  if (/^0x[1-9a-f]0{39}$/i.test(lower)) return true;
  if (lower === '0x742d35cc6634c0532925a3b844bc454e4438f44e') return true;
  return false;
}

const PROTOTYPE_POLLUTION_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const TYPED_HEX_EVIDENCE_FIELDS = new Set<string>(['deploymentTxHash', 'runtimeBytecodeHash']);
const CANONICAL_EXPLORER_TX_URL_REGEX = /^https:\/\/[a-zA-Z0-9.-]+\/tx\/0x[0-9a-fA-F]{64}$/;
const UNLABELED_HEX64_REGEX = /(?:^|[^0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?:$|[^0-9a-fA-F])/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  fieldPrefix: string,
  violations: ManifestValidationViolation[]
): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
      violations.push({
        code: 'PROTOTYPE_KEY_REJECTED',
        field: fieldPrefix ? `${fieldPrefix}.${key}` : key,
        message: `Forbidden prototype key "${key}" in deployment manifest`
      });
      continue;
    }
    if (!allowed.has(key)) {
      violations.push({
        code: 'UNKNOWN_MANIFEST_KEY',
        field: fieldPrefix ? `${fieldPrefix}.${key}` : key,
        message: `Unrecognized manifest field "${fieldPrefix ? `${fieldPrefix}.${key}` : key}" is rejected under strict schema ${DEPLOYMENT_MANIFEST_SCHEMA_VERSION}`
      });
    }
  }
}

export function detectManifestSecretLeakage(
  value: unknown,
  fieldPath = 'manifest',
  propertyName?: string
): string[] {
  const findings: string[] = [];
  if (value === null || value === undefined) {
    return findings;
  }
  if (typeof value === 'string') {
    for (const pat of SECRET_VALUE_PATTERNS) {
      if (pat.test(value)) {
        findings.push(`${fieldPath}: contains prohibited credential or URL secret pattern`);
        break;
      }
    }
    const trimmed = value.trim();
    const allowTypedHex = propertyName !== undefined && TYPED_HEX_EVIDENCE_FIELDS.has(propertyName);
    const allowExplorerTxUrl = CANONICAL_EXPLORER_TX_URL_REGEX.test(trimmed);
    if (!allowTypedHex && !allowExplorerTxUrl && UNLABELED_HEX64_REGEX.test(trimmed)) {
      findings.push(
        `${fieldPath}: contains unlabeled 64-hex secret/hash material outside typed hash fields or canonical explorer /tx/ URL`
      );
    }
    return findings;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => {
      findings.push(...detectManifestSecretLeakage(item, `${fieldPath}[${idx}]`, propertyName));
    });
    return findings;
  }
  if (typeof value === 'object') {
    for (const key of Object.getOwnPropertyNames(value)) {
      const val = (value as Record<string, unknown>)[key];
      const lower = key.toLowerCase();
      if (SENSITIVE_FIELD_NAMES.some((s) => lower === s || lower.includes(s))) {
        findings.push(`${fieldPath}.${key}: prohibited secret-bearing field name in deployment manifest`);
      }
      findings.push(...detectManifestSecretLeakage(val, `${fieldPath}.${key}`, key));
    }
  }
  return findings;
}

function validateNonPlaceholderTestnetAddress(address: string, field: string, violations: ManifestValidationViolation[]): boolean {
  try {
    validateEvmAddress(address, field);
  } catch (err: any) {
    violations.push({
      code: 'INVALID_OR_PLACEHOLDER_ADDRESS',
      field,
      message: err?.message || `Invalid EVM address at ${field}`
    });
    return false;
  }
  if (ANVIL_DEVNET_ADDRESS_SET.has(address.toLowerCase())) {
    violations.push({
      code: 'ANVIL_ADDRESS_ON_TESTNET',
      field,
      message: `Anvil 31337 address ${address} is strictly prohibited on non-local networks`
    });
    return false;
  }
  return true;
}

/**
 * Validates pairwise uniqueness across all sovereign ELIS deployed contract slots
 * (11 core slots + optional companion ElisCircuitBreaker) and rejects collisions
 * between deployed sovereign ELIS contracts and external infrastructure dependencies.
 */
export function validateUniqueDeploymentContractAddresses(params: {
  contracts?: Record<string, { address?: string | null } | undefined> | null;
  companionCircuitBreakerAddress?: string | null;
  requiredDependencies?: Record<string, { address?: string | null } | undefined> | null;
}): ManifestValidationViolation[] {
  const violations: ManifestValidationViolation[] = [];
  const seenContracts = new Map<string, string>();

  const ZERO_EVM_ADDR = `0x${'00'.repeat(20)}`;
  const normalizeNonZero = (addr: unknown): string | null => {
    if (typeof addr !== 'string') return null;
    const trimmed = addr.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return null;
    const lower = trimmed.toLowerCase();
    if (lower === ZERO_EVM_ADDR) return null;
    return lower;
  };

  if (params.contracts && typeof params.contracts === 'object') {
    for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
      const rec = params.contracts[spec.key];
      const lower = normalizeNonZero(rec?.address);
      if (!lower) continue;
      const existingSlot = seenContracts.get(lower);
      if (existingSlot) {
        violations.push({
          code: 'DUPLICATE_CONTRACT_ADDRESS',
          field: `contracts.${spec.key}.address`,
          message: `Duplicate contract address ${rec?.address} for "${spec.key}" already assigned to "${existingSlot}"`
        });
      } else {
        seenContracts.set(lower, `contracts.${spec.key}`);
      }
    }
  }

  const companionLower = normalizeNonZero(params.companionCircuitBreakerAddress);
  if (companionLower) {
    const existingSlot = seenContracts.get(companionLower);
    if (existingSlot) {
      violations.push({
        code: 'DUPLICATE_CONTRACT_ADDRESS',
        field: 'companionCircuitBreaker.address',
        message: `Duplicate contract address ${params.companionCircuitBreakerAddress} for companionCircuitBreaker collides with "${existingSlot}"`
      });
    } else {
      seenContracts.set(companionLower, 'companionCircuitBreaker');
    }
  }

  if (params.requiredDependencies && typeof params.requiredDependencies === 'object') {
    for (const [depKey, dep] of Object.entries(params.requiredDependencies)) {
      const depLower = normalizeNonZero(dep?.address);
      if (!depLower) continue;
      const collidedContract = seenContracts.get(depLower);
      if (collidedContract) {
        violations.push({
          code: 'DUPLICATE_CONTRACT_ADDRESS',
          field: `requiredDependencies.${depKey}.address`,
          message: `External dependency "${depKey}" address ${dep?.address} collides with sovereign contract "${collidedContract}"`
        });
      }
    }
  }

  return violations;
}

export function validateTestnetDeploymentManifest(rawManifest: unknown): ManifestValidationResult {
  const violations: ManifestValidationViolation[] = [];

  if (!isPlainRecord(rawManifest)) {
    return {
      valid: false,
      violations: [{ code: 'MALFORMED_MANIFEST', field: 'manifest', message: 'Manifest must be a non-null plain JSON object' }]
    };
  }

  validateAllowedKeys(rawManifest, ALLOWED_TOP_LEVEL_KEYS, '', violations);

  for (const leak of detectManifestSecretLeakage(rawManifest)) {
    violations.push({ code: 'SECRET_LEAKAGE_DETECTED', field: 'manifest', message: leak });
  }

  const m = rawManifest as Partial<TestnetDeploymentManifest>;

  if (m.sourceCommit !== null && typeof m.sourceCommit !== 'string') {
    violations.push({
      code: 'MISSING_OR_INVALID_SOURCE_COMMIT',
      field: 'sourceCommit',
      message: 'sourceCommit must be a 40-hex SHA string or null'
    });
  }
  if (m.deploymentTimestamp !== null && typeof m.deploymentTimestamp !== 'string') {
    violations.push({
      code: 'INVALID_DEPLOYMENT_TIMESTAMP',
      field: 'deploymentTimestamp',
      message: 'deploymentTimestamp must be an ISO-8601 string or null'
    });
  }

  if (typeof m.manifestVersion !== 'string' || !SEMVER_REGEX.test(m.manifestVersion)) {
    violations.push({ code: 'INVALID_MANIFEST_VERSION', field: 'manifestVersion', message: `Expected semver manifestVersion, found "${m.manifestVersion}"` });
  }
  if (m.schemaVersion !== DEPLOYMENT_MANIFEST_SCHEMA_VERSION) {
    violations.push({
      code: 'INVALID_SCHEMA_VERSION',
      field: 'schemaVersion',
      message: `Expected schemaVersion "${DEPLOYMENT_MANIFEST_SCHEMA_VERSION}", found "${m.schemaVersion}"`
    });
  }
  if (m.provenance !== 'MANIFEST_DECLARATION_ONLY') {
    violations.push({
      code: 'INVALID_PROVENANCE',
      field: 'provenance',
      message: `Static manifest provenance must be "MANIFEST_DECLARATION_ONLY", found "${m.provenance}"`
    });
  }

  if (typeof m.chainId !== 'number' || !Number.isInteger(m.chainId) || m.chainId <= 0) {
    violations.push({ code: 'INVALID_CHAIN_ID', field: 'chainId', message: `Invalid positive EVM chainId: ${m.chainId}` });
  } else {
    if (m.chainId === 31337 || KNOWN_MAINNET_CHAIN_IDS.has(m.chainId)) {
      violations.push({
        code: 'ENVIRONMENT_CONFUSION',
        field: 'chainId',
        message: `Chain ID ${m.chainId} belongs to LOCAL/MAINNET and cannot be registered as a testnet deployment manifest`
      });
    }
    const known = KNOWN_TESTNET_CHAIN_IDENTITY[m.chainId];
    if (!known) {
      violations.push({
        code: 'UNAPPROVED_TESTNET_CHAIN_ID',
        field: 'chainId',
        message: `Chain ID ${m.chainId} is not in curated testnet allowlist [${Object.keys(KNOWN_TESTNET_CHAIN_IDENTITY).join(', ')}]`
      });
    } else if (m.networkId !== known.networkId) {
      violations.push({
        code: 'NETWORK_CHAIN_MISMATCH',
        field: 'networkId',
        message: `Chain ID ${m.chainId} requires networkId "${known.networkId}", found "${m.networkId}"`
      });
    }
  }

  if (m.environment !== 'TESTNET') {
    violations.push({
      code: 'INVALID_ENVIRONMENT',
      field: 'environment',
      message: `Testnet deployment manifest must set environment="TESTNET", found "${m.environment}"`
    });
  }

  if (typeof m.chainId === 'number' && m.networkIdentityKey !== `EVM:eip155:${m.chainId}`) {
    violations.push({
      code: 'INVALID_NETWORK_IDENTITY_KEY',
      field: 'networkIdentityKey',
      message: `Expected "EVM:eip155:${m.chainId}", found "${m.networkIdentityKey}"`
    });
  }

  if (typeof m.compilerVersion !== 'string' || !COMPILER_VERSION_REGEX.test(m.compilerVersion)) {
    violations.push({
      code: 'INVALID_COMPILER_VERSION',
      field: 'compilerVersion',
      message: `Invalid compilerVersion "${m.compilerVersion}"`
    });
  }

  const validTopStatuses: ManifestVerificationStatus[] = [
    'NOT_DEPLOYED',
    'UNVERIFIED',
    'PENDING_ONCHAIN_VERIFICATION',
    'VERIFIED'
  ];
  if (!m.verificationStatus || !validTopStatuses.includes(m.verificationStatus)) {
    violations.push({
      code: 'INVALID_VERIFICATION_STATUS',
      field: 'verificationStatus',
      message: `Invalid verificationStatus "${m.verificationStatus}"`
    });
  }

  if (!Array.isArray(m.evidenceReferences)) {
    violations.push({
      code: 'MISSING_EVIDENCE_REFERENCES',
      field: 'evidenceReferences',
      message: 'evidenceReferences must be an array'
    });
  } else {
    m.evidenceReferences.forEach((entry, idx) => {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        violations.push({
          code: 'MALFORMED_EVIDENCE_ENTRY',
          field: `evidenceReferences[${idx}]`,
          message: 'Every top-level evidenceReferences item must be a non-empty string'
        });
      }
    });
  }

  // Ownership / governance checks
  if (!isPlainRecord(m.ownershipGovernance)) {
    violations.push({
      code: 'MISSING_OWNERSHIP_GOVERNANCE',
      field: 'ownershipGovernance',
      message: 'Missing required ownershipGovernance plain object'
    });
  } else {
    const rawGov = m.ownershipGovernance as unknown as Record<string, unknown>;
    validateAllowedKeys(rawGov, ALLOWED_OWNERSHIP_GOVERNANCE_KEYS, 'ownershipGovernance', violations);
    const gov = m.ownershipGovernance;
    for (const nullableStrKey of [
      'expectedGovernanceAddress',
      'observedGovernanceOwner',
      'pendingGovernanceAddress',
      'emergencyPauseGuardian',
      'ownershipEvidenceRef'
    ] as const) {
      if (!Object.prototype.hasOwnProperty.call(rawGov, nullableStrKey)) {
        violations.push({
          code: 'MISSING_GOVERNANCE_FIELD',
          field: `ownershipGovernance.${nullableStrKey}`,
          message: `ownershipGovernance.${nullableStrKey} must be present (string or null)`
        });
      } else {
        const rawVal = rawGov[nullableStrKey];
        if (rawVal !== null && typeof rawVal !== 'string') {
          violations.push({
            code: 'INVALID_GOVERNANCE_FIELD_TYPE',
            field: `ownershipGovernance.${nullableStrKey}`,
            message: `ownershipGovernance.${nullableStrKey} must be string or null`
          });
        }
      }
    }
    for (const addrKey of [
      'expectedGovernanceAddress',
      'observedGovernanceOwner',
      'pendingGovernanceAddress',
      'emergencyPauseGuardian'
    ] as const) {
      const val = gov[addrKey];
      if (typeof val === 'string') {
        validateNonPlaceholderTestnetAddress(val, `ownershipGovernance.${addrKey}`, violations);
      }
    }
    if (typeof gov.ownershipVerified !== 'boolean') {
      violations.push({
        code: 'INVALID_OWNERSHIP_FLAG',
        field: 'ownershipGovernance.ownershipVerified',
        message: 'ownershipVerified must be boolean'
      });
    }
    if (m.verificationStatus === 'NOT_DEPLOYED' && gov.ownershipVerified) {
      violations.push({
        code: 'UNVERIFIED_DEPLOYMENT_MARKED_VERIFIED',
        field: 'ownershipGovernance.ownershipVerified',
        message: 'ownershipVerified cannot be true when verificationStatus is NOT_DEPLOYED'
      });
    }
    if (
      typeof gov.expectedGovernanceAddress === 'string' &&
      typeof gov.emergencyPauseGuardian === 'string' &&
      gov.expectedGovernanceAddress.toLowerCase() === gov.emergencyPauseGuardian.toLowerCase()
    ) {
      violations.push({
        code: 'DUPLICATE_GOVERNANCE_AND_GUARDIAN',
        field: 'ownershipGovernance.emergencyPauseGuardian',
        message: 'emergencyPauseGuardian must be distinct from expectedGovernanceAddress'
      });
    }
    if (
      typeof gov.observedGovernanceOwner === 'string' &&
      typeof gov.emergencyPauseGuardian === 'string' &&
      gov.observedGovernanceOwner.toLowerCase() === gov.emergencyPauseGuardian.toLowerCase()
    ) {
      violations.push({
        code: 'DUPLICATE_GOVERNANCE_AND_GUARDIAN',
        field: 'ownershipGovernance.observedGovernanceOwner',
        message: 'emergencyPauseGuardian must be distinct from observedGovernanceOwner'
      });
    }
    if (m.verificationStatus === 'VERIFIED') {
      if (!gov.ownershipVerified || !gov.expectedGovernanceAddress || !gov.observedGovernanceOwner || !gov.ownershipEvidenceRef) {
        violations.push({
          code: 'UNVERIFIED_GOVERNANCE_ON_VERIFIED_MANIFEST',
          field: 'ownershipGovernance',
          message: 'VERIFIED manifest requires verified governance owner and ownershipEvidenceRef'
        });
      } else if (gov.expectedGovernanceAddress.toLowerCase() !== gov.observedGovernanceOwner.toLowerCase()) {
        violations.push({
          code: 'GOVERNANCE_OWNER_MISMATCH',
          field: 'ownershipGovernance.observedGovernanceOwner',
          message: `Observed owner ${gov.observedGovernanceOwner} does not match expected ${gov.expectedGovernanceAddress}`
        });
      }
      if (!gov.emergencyPauseGuardian) {
        violations.push({
          code: 'MISSING_EMERGENCY_GUARDIAN',
          field: 'ownershipGovernance.emergencyPauseGuardian',
          message: 'VERIFIED manifest requires non-null emergencyPauseGuardian distinct from governance multisig'
        });
      }
    }
    const validateOptionalOwnerArray = (
      val: unknown,
      field: string
    ): string[] | null => {
      if (val === undefined || val === null) return null;
      if (!Array.isArray(val) || val.length === 0) {
        violations.push({
          code: 'INVALID_SAFE_OWNERS',
          field,
          message: `${field} must be a non-empty array of valid EVM addresses or null`
        });
        return null;
      }
      const seen = new Set<string>();
      const normalized: string[] = [];
      for (let i = 0; i < val.length; i += 1) {
        const entry = val[i];
        if (typeof entry !== 'string') {
          violations.push({
            code: 'INVALID_SAFE_OWNERS',
            field: `${field}[${i}]`,
            message: `${field}[${i}] must be a string EVM address`
          });
          continue;
        }
        const beforeCount = violations.length;
        validateNonPlaceholderTestnetAddress(entry, `${field}[${i}]`, violations);
        if (violations.length > beforeCount) continue;
        const lower = entry.trim().toLowerCase();
        if (seen.has(lower)) {
          violations.push({
            code: 'DUPLICATE_SAFE_OWNER',
            field: `${field}[${i}]`,
            message: `Duplicate Safe owner address ${entry} in ${field}`
          });
          continue;
        }
        seen.add(lower);
        normalized.push(lower);
      }
      return normalized;
    };

    const validateOptionalThreshold = (val: unknown, field: string): number | null => {
      if (val === undefined || val === null) return null;
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
        violations.push({
          code: 'INVALID_SAFE_THRESHOLD',
          field,
          message: `${field} must be a positive integer or null`
        });
        return null;
      }
      return val;
    };

    const normalizedExpectedOwners = Object.prototype.hasOwnProperty.call(rawGov, 'expectedSafeOwners')
      ? validateOptionalOwnerArray(rawGov.expectedSafeOwners, 'ownershipGovernance.expectedSafeOwners')
      : null;
    const normalizedObservedOwners = Object.prototype.hasOwnProperty.call(rawGov, 'safeOwners')
      ? validateOptionalOwnerArray(rawGov.safeOwners, 'ownershipGovernance.safeOwners')
      : null;
    const expectedThresholdVal = Object.prototype.hasOwnProperty.call(rawGov, 'expectedSafeThreshold')
      ? validateOptionalThreshold(rawGov.expectedSafeThreshold, 'ownershipGovernance.expectedSafeThreshold')
      : null;
    const observedThresholdVal = Object.prototype.hasOwnProperty.call(rawGov, 'safeThreshold')
      ? validateOptionalThreshold(rawGov.safeThreshold, 'ownershipGovernance.safeThreshold')
      : null;

    if (
      expectedThresholdVal !== null &&
      normalizedExpectedOwners !== null &&
      expectedThresholdVal > normalizedExpectedOwners.length
    ) {
      violations.push({
        code: 'INVALID_SAFE_THRESHOLD',
        field: 'ownershipGovernance.expectedSafeThreshold',
        message: `expectedSafeThreshold (${expectedThresholdVal}) exceeds expectedSafeOwners length (${normalizedExpectedOwners.length})`
      });
    }
    if (
      observedThresholdVal !== null &&
      normalizedObservedOwners !== null &&
      observedThresholdVal > normalizedObservedOwners.length
    ) {
      violations.push({
        code: 'INVALID_SAFE_THRESHOLD',
        field: 'ownershipGovernance.safeThreshold',
        message: `safeThreshold (${observedThresholdVal}) exceeds safeOwners length (${normalizedObservedOwners.length})`
      });
    }
    if (m.verificationStatus === 'NOT_DEPLOYED') {
      if (rawGov.safeOwners !== undefined && rawGov.safeOwners !== null) {
        violations.push({
          code: 'UNVERIFIED_DEPLOYMENT_MARKED_VERIFIED',
          field: 'ownershipGovernance.safeOwners',
          message: 'observed safeOwners cannot be populated when verificationStatus is NOT_DEPLOYED'
        });
      }
      if (rawGov.safeThreshold !== undefined && rawGov.safeThreshold !== null) {
        violations.push({
          code: 'UNVERIFIED_DEPLOYMENT_MARKED_VERIFIED',
          field: 'ownershipGovernance.safeThreshold',
          message: 'observed safeThreshold cannot be populated when verificationStatus is NOT_DEPLOYED'
        });
      }
    }
    if (m.verificationStatus === 'VERIFIED') {
      if (normalizedExpectedOwners !== null) {
        if (normalizedObservedOwners === null) {
          violations.push({
            code: 'MISSING_OBSERVED_SAFE_OWNERS',
            field: 'ownershipGovernance.safeOwners',
            message: 'VERIFIED manifest with expectedSafeOwners requires observed safeOwners'
          });
        } else {
          const expSet = new Set(normalizedExpectedOwners);
          const obsSet = new Set(normalizedObservedOwners);
          const missing = normalizedExpectedOwners.filter((a) => !obsSet.has(a));
          const extra = normalizedObservedOwners.filter((a) => !expSet.has(a));
          if (missing.length > 0 || extra.length > 0) {
            violations.push({
              code: 'SAFE_OWNER_SET_MISMATCH',
              field: 'ownershipGovernance.safeOwners',
              message: `Observed Safe owners mismatch expected owner set (missing=${missing.length}, unexpected=${extra.length})`
            });
          }
        }
      }
      if (expectedThresholdVal !== null) {
        if (observedThresholdVal === null) {
          violations.push({
            code: 'MISSING_OBSERVED_SAFE_THRESHOLD',
            field: 'ownershipGovernance.safeThreshold',
            message: 'VERIFIED manifest with expectedSafeThreshold requires observed safeThreshold'
          });
        } else if (observedThresholdVal !== expectedThresholdVal) {
          violations.push({
            code: 'SAFE_THRESHOLD_MISMATCH',
            field: 'ownershipGovernance.safeThreshold',
            message: `Observed safeThreshold (${observedThresholdVal}) mismatches expectedSafeThreshold (${expectedThresholdVal})`
          });
        }
      }
    }
  }

  // Required dependencies checks
  if (!isPlainRecord(m.requiredDependencies)) {
    violations.push({
      code: 'MISSING_REQUIRED_DEPENDENCIES',
      field: 'requiredDependencies',
      message: 'Missing requiredDependencies plain object'
    });
  } else {
    for (const depKey of Object.getOwnPropertyNames(m.requiredDependencies)) {
      if (PROTOTYPE_POLLUTION_KEYS.has(depKey)) {
        violations.push({
          code: 'PROTOTYPE_KEY_REJECTED',
          field: `requiredDependencies.${depKey}`,
          message: `Forbidden prototype key "${depKey}"`
        });
        continue;
      }
      const dep = (m.requiredDependencies as Record<string, RequiredDependencyAddressRecord | undefined>)[depKey];
      if (!isPlainRecord(dep)) {
        violations.push({ code: 'INVALID_DEPENDENCY_RECORD', field: `requiredDependencies.${depKey}`, message: 'Must be plain object' });
        continue;
      }
      validateAllowedKeys(dep as Record<string, unknown>, ALLOWED_DEPENDENCY_RECORD_KEYS, `requiredDependencies.${depKey}`, violations);
      if (typeof dep.dependencyName !== 'string' || !dep.dependencyName || typeof dep.sourceConfigRef !== 'string' || !dep.sourceConfigRef) {
        violations.push({
          code: 'INCOMPLETE_DEPENDENCY_RECORD',
          field: `requiredDependencies.${depKey}`,
          message: 'dependencyName and sourceConfigRef must be non-empty strings'
        });
      }
      if (typeof dep.requiredForExecution !== 'boolean') {
        violations.push({
          code: 'INVALID_DEPENDENCY_FLAG',
          field: `requiredDependencies.${depKey}.requiredForExecution`,
          message: 'requiredForExecution must be boolean'
        });
      }
      if (typeof dep.bytecodeVerified !== 'boolean') {
        violations.push({
          code: 'INVALID_DEPENDENCY_FLAG',
          field: `requiredDependencies.${depKey}.bytecodeVerified`,
          message: 'bytecodeVerified must be boolean'
        });
      }
      if (dep.address !== null) {
        if (typeof dep.address !== 'string') {
          violations.push({ code: 'INVALID_DEPENDENCY_ADDRESS', field: `requiredDependencies.${depKey}.address`, message: 'Must be string or null' });
        } else {
          validateNonPlaceholderTestnetAddress(dep.address, `requiredDependencies.${depKey}.address`, violations);
        }
      } else if (dep.requiredForExecution && m.verificationStatus === 'VERIFIED') {
        violations.push({
          code: 'MISSING_REQUIRED_DEPENDENCY_ADDRESS',
          field: `requiredDependencies.${depKey}.address`,
          message: `Required dependency "${depKey}" cannot be null on a VERIFIED manifest`
        });
      }
      if (dep.requiredForExecution && m.verificationStatus === 'VERIFIED' && dep.bytecodeVerified !== true) {
        violations.push({
          code: 'UNVERIFIED_DEPENDENCY_BYTECODE',
          field: `requiredDependencies.${depKey}.bytecodeVerified`,
          message: `Required dependency "${depKey}" must have bytecodeVerified=true on a VERIFIED manifest`
        });
      }
      if (
        depKey === 'permit2' &&
        typeof m.chainId === 'number' &&
        (dep.address !== null || dep.requiredForExecution === true || dep.bytecodeVerified === true)
      ) {
        const chainId = m.chainId;
        const permit2Check = validatePermit2ChainDependency(
          chainId,
          typeof dep.address === 'string' ? dep.address : null
        );
        if (!permit2Check.supported) {
          violations.push({
            code: isPermit2Supported(chainId) ? 'PERMIT2_ADDRESS_MISMATCH' : 'UNSUPPORTED_PERMIT2_CHAIN',
            field: `requiredDependencies.${depKey}`,
            message: permit2Check.reason || `Permit2 dependency is invalid or unverified on chainId ${chainId}`
          });
        }
      }
    }
  }

  // Contracts checks
  if (!isPlainRecord(m.contracts)) {
    violations.push({ code: 'MISSING_CONTRACTS_MAP', field: 'contracts', message: 'Missing required contracts plain object' });
  } else {
    validateAllowedKeys(m.contracts as unknown as Record<string, unknown>, ALLOWED_CONTRACT_SLOT_KEYS, 'contracts', violations);
    let deployedContractCount = 0;
    let verifiedContractCount = 0;
    for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
      const rec = (m.contracts as Record<string, ContractDeploymentRecord | undefined>)[spec.key];
      const prefix = `contracts.${spec.key}`;
      if (!isPlainRecord(rec)) {
        violations.push({ code: 'MISSING_CONTRACT_SLOT', field: prefix, message: `Missing mandatory contract entry "${spec.key}"` });
        continue;
      }
      validateAllowedKeys(rec as Record<string, unknown>, ALLOWED_CONTRACT_RECORD_KEYS, prefix, violations);
      if (rec.contractName !== spec.contractName) {
        violations.push({
          code: 'CONTRACT_NAME_MISMATCH',
          field: `${prefix}.contractName`,
          message: `Expected "${spec.contractName}", found "${rec.contractName}"`
        });
      }
      if (!Array.isArray(rec.evidenceReferences)) {
        violations.push({
          code: 'MISSING_CONTRACT_EVIDENCE',
          field: `${prefix}.evidenceReferences`,
          message: 'Contract evidenceReferences must be an array'
        });
      } else {
        rec.evidenceReferences.forEach((entry, idx) => {
          if (typeof entry !== 'string' || entry.trim().length === 0) {
            violations.push({
              code: 'MALFORMED_EVIDENCE_ENTRY',
              field: `${prefix}.evidenceReferences[${idx}]`,
              message: 'Contract evidenceReferences entries must be non-empty strings'
            });
          }
        });
      }

      if (rec.address === null) {
        if (rec.deploymentTxHash !== null || rec.deploymentBlockNumber !== null || rec.runtimeBytecodeHash !== null) {
          violations.push({
            code: 'ORPHAN_DEPLOYMENT_EVIDENCE',
            field: prefix,
            message: `Un-deployed contract "${spec.key}" (address=null) cannot specify txHash, blockNumber, or runtimeBytecodeHash`
          });
        }
        if (rec.verificationStatus !== 'NOT_DEPLOYED') {
          violations.push({
            code: 'UNDEPLOYED_CONTRACT_INVALID_STATUS',
            field: `${prefix}.verificationStatus`,
            message: `Contract "${spec.key}" has address=null and must have verificationStatus="NOT_DEPLOYED"`
          });
        }
      } else {
        deployedContractCount++;
        if (typeof rec.address !== 'string') {
          violations.push({ code: 'INVALID_CONTRACT_ADDRESS', field: `${prefix}.address`, message: 'Address must be string or null' });
        } else {
          validateNonPlaceholderTestnetAddress(rec.address, `${prefix}.address`, violations);
        }

        if (
          typeof rec.deploymentTxHash !== 'string' ||
          !TX_OR_BYTES32_HASH_REGEX.test(rec.deploymentTxHash) ||
          rec.deploymentTxHash.toLowerCase() === ZERO_BYTES32_HEX
        ) {
          violations.push({
            code: 'INVALID_DEPLOYMENT_TX_HASH',
            field: `${prefix}.deploymentTxHash`,
            message: `Deployed contract "${spec.key}" requires canonical 64-hex non-zero deploymentTxHash`
          });
        }

        if (
          typeof rec.deploymentBlockNumber !== 'number' ||
          !Number.isInteger(rec.deploymentBlockNumber) ||
          rec.deploymentBlockNumber <= 0
        ) {
          violations.push({
            code: 'INVALID_DEPLOYMENT_BLOCK',
            field: `${prefix}.deploymentBlockNumber`,
            message: `Deployed contract "${spec.key}" requires positive integer deploymentBlockNumber`
          });
        }

        if (
          typeof rec.runtimeBytecodeHash !== 'string' ||
          !TX_OR_BYTES32_HASH_REGEX.test(rec.runtimeBytecodeHash) ||
          rec.runtimeBytecodeHash.toLowerCase() === ZERO_BYTES32_HEX ||
          rec.runtimeBytecodeHash.toLowerCase() === EMPTY_CODE_KECCAK256
        ) {
          violations.push({
            code: 'MISSING_OR_INVALID_RUNTIME_BYTECODE_HASH',
            field: `${prefix}.runtimeBytecodeHash`,
            message: `Deployed contract "${spec.key}" requires non-zero non-empty 64-hex runtimeBytecodeHash`
          });
        }

        if (rec.verificationStatus === 'NOT_DEPLOYED') {
          violations.push({
            code: 'INCONSISTENT_CONTRACT_STATUS',
            field: `${prefix}.verificationStatus`,
            message: `Contract "${spec.key}" has non-null address so status cannot be NOT_DEPLOYED`
          });
        }
        if (rec.verificationStatus === 'VERIFIED') {
          verifiedContractCount++;
          if (!Array.isArray(rec.evidenceReferences) || rec.evidenceReferences.length === 0) {
            violations.push({
              code: 'MISSING_VERIFICATION_EVIDENCE',
              field: `${prefix}.evidenceReferences`,
              message: `VERIFIED contract "${spec.key}" must include at least one evidence reference`
            });
          }
        }
      }
    }

    if (m.verificationStatus === 'NOT_DEPLOYED') {
      if (deployedContractCount > 0) {
        violations.push({
          code: 'INCONSISTENT_TOP_LEVEL_STATUS',
          field: 'verificationStatus',
          message: 'Top-level verificationStatus="NOT_DEPLOYED" conflicts with non-null contract address(es)'
        });
      }
      if (m.sourceCommit !== null || m.deploymentTimestamp !== null) {
        violations.push({
          code: 'PREMATURE_DEPLOYMENT_METADATA',
          field: 'sourceCommit',
          message: 'NOT_DEPLOYED manifest must keep sourceCommit=null and deploymentTimestamp=null'
        });
      }
    } else {
      if (typeof m.sourceCommit !== 'string' || !GIT_SHA_REGEX.test(m.sourceCommit)) {
        violations.push({
          code: 'MISSING_OR_INVALID_SOURCE_COMMIT',
          field: 'sourceCommit',
          message: 'Non-empty deployed manifest requires 40-hex git sourceCommit SHA'
        });
      }
      if (typeof m.deploymentTimestamp !== 'string' || Number.isNaN(Date.parse(m.deploymentTimestamp))) {
        violations.push({
          code: 'INVALID_DEPLOYMENT_TIMESTAMP',
          field: 'deploymentTimestamp',
          message: 'Non-empty deployed manifest requires valid ISO-8601 deploymentTimestamp'
        });
      }
    }

    if (m.verificationStatus === 'VERIFIED') {
      if (verifiedContractCount !== REQUIRED_ELIS_MANIFEST_CONTRACTS.length) {
        violations.push({
          code: 'UNVERIFIED_DEPLOYMENT_MARKED_VERIFIED',
          field: 'verificationStatus',
          message: `Only ${verifiedContractCount}/${REQUIRED_ELIS_MANIFEST_CONTRACTS.length} contracts are VERIFIED; top-level status cannot be VERIFIED`
        });
      }
      if (!Array.isArray(m.evidenceReferences) || m.evidenceReferences.length === 0) {
        violations.push({
          code: 'MISSING_TOP_LEVEL_EVIDENCE',
          field: 'evidenceReferences',
          message: 'VERIFIED manifest requires non-empty top-level evidenceReferences'
        });
      }
    }

    violations.push(
      ...validateUniqueDeploymentContractAddresses({
        contracts: m.contracts as Record<string, { address?: string | null } | undefined>,
        requiredDependencies: isPlainRecord(m.requiredDependencies)
          ? (m.requiredDependencies as Record<string, { address?: string | null } | undefined>)
          : null
      })
    );
  }

  return { valid: violations.length === 0, violations };
}

export function validateManifestCollection(rawManifests: unknown[]): ManifestValidationResult {
  const violations: ManifestValidationViolation[] = [];
  const seenChainIds = new Map<number, string>();
  const seenContractAddresses = new Map<string, { chainId: number; contractKey: string }>();

  for (let i = 0; i < rawManifests.length; i++) {
    const raw = rawManifests[i];
    const single = validateTestnetDeploymentManifest(raw);
    for (const v of single.violations) {
      violations.push({
        code: v.code,
        field: `manifests[${i}].${v.field}`,
        message: v.message
      });
    }
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as Partial<TestnetDeploymentManifest>;
    if (typeof m.chainId === 'number') {
      if (seenChainIds.has(m.chainId)) {
        violations.push({
          code: 'DUPLICATE_CHAIN_MANIFEST',
          field: `manifests[${i}].chainId`,
          message: `Duplicate manifest for chainId ${m.chainId}`
        });
      } else {
        seenChainIds.set(m.chainId, String(m.networkId || i));
      }
    }

    if (m.contracts && typeof m.contracts === 'object') {
      for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
        const rec = (m.contracts as Record<string, ContractDeploymentRecord | undefined>)[spec.key];
        if (rec?.address && typeof rec.address === 'string') {
          const lowerAddr = rec.address.toLowerCase();
          const prev = seenContractAddresses.get(lowerAddr);
          if (prev && prev.chainId !== m.chainId) {
            violations.push({
              code: 'CROSS_NETWORK_ADDRESS_REUSE',
              field: `manifests[${i}].contracts.${spec.key}.address`,
              message: `Address ${rec.address} reused across chain ${prev.chainId} (${prev.contractKey}) and chain ${m.chainId} (${spec.key})`
            });
          } else if (typeof m.chainId === 'number') {
            seenContractAddresses.set(lowerAddr, { chainId: m.chainId, contractKey: spec.key });
          }
        }
      }
    }
  }

  return { valid: violations.length === 0, violations };
}

export function serializeDeploymentManifestSafe(manifest: TestnetDeploymentManifest): string {
  const leaks = detectManifestSecretLeakage(manifest);
  if (leaks.length > 0) {
    throw new Error(`MANIFEST_SECRET_LEAK_BLOCKED: ${leaks.join('; ')}`);
  }
  const validation = validateTestnetDeploymentManifest(manifest);
  if (!validation.valid) {
    throw new Error(
      `MANIFEST_VALIDATION_FAILED: ${validation.violations.map((v) => `[${v.code}] ${v.message}`).join('; ')}`
    );
  }
  return JSON.stringify(manifest, null, 2) + '\n';
}

export function isManifestReadyForExecution(manifest: TestnetDeploymentManifest): { ready: boolean; reason?: string } {
  const res = validateTestnetDeploymentManifest(manifest);
  if (!res.valid) {
    return {
      ready: false,
      reason: `Manifest invalid: ${res.violations[0]?.code} — ${res.violations[0]?.message}`
    };
  }
  if (manifest.verificationStatus !== 'VERIFIED') {
    return {
      ready: false,
      reason: `Testnet manifest for ${manifest.networkId} (${manifest.chainId}) has status ${manifest.verificationStatus}; requires VERIFIED deployment with on-chain evidence`
    };
  }
  return { ready: true };
}

export async function verifyManifestAgainstOnChainEvidence(
  manifest: TestnetDeploymentManifest,
  reader: OnChainManifestReader,
  computeRuntimeHash: (runtimeBytecodeHex: string) => string
): Promise<OnChainManifestVerificationResult> {
  const schemaCheck = validateTestnetDeploymentManifest(manifest);
  const failures: string[] = schemaCheck.violations.map((v) => `[${v.code}] ${v.message}`);
  const contractChecks: OnChainManifestVerificationResult['contractChecks'] = {};
  const dependencyChecks: Record<string, OnChainDependencyCheck> = {};

  if (manifest.verificationStatus !== 'VERIFIED') {
    failures.push(`Static manifest status is "${manifest.verificationStatus}", not VERIFIED`);
  }

  let chainIdVerified = false;
  let observedChainIdValue: number | null = null;
  if (typeof reader.getChainId !== 'function') {
    failures.push(`reader.getChainId is required to verify network chainId ${manifest.chainId}`);
  } else {
    try {
      const observedChainId = await reader.getChainId();
      const numericChainId = Number(observedChainId);
      if (!Number.isSafeInteger(numericChainId) || numericChainId <= 0) {
        failures.push(`Invalid observed chainId "${String(observedChainId)}" from reader.getChainId`);
      } else {
        observedChainIdValue = numericChainId;
        if (numericChainId !== manifest.chainId) {
          failures.push(`Chain ID mismatch: RPC returned ${numericChainId}, manifest expects ${manifest.chainId}`);
        } else {
          chainIdVerified = true;
        }
      }
    } catch (err: any) {
      failures.push(`reader.getChainId failed: ${err?.message || err}`);
    }
  }

  const governanceTargets = GOVERNED_CORE_MANIFEST_KEYS;
  let governanceCheckedCount = 0;
  let governancePassedCount = 0;

  const hasGovReader =
    typeof reader.getContractGovernanceRole === 'function' ||
    typeof reader.getGovernanceOwner === 'function';
  if (!hasGovReader) {
    failures.push('reader.getGovernanceOwner or reader.getContractGovernanceRole is required to verify on-chain governance ownership');
  }

  for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
    const rec = manifest.contracts[spec.key];
    const roleMethod = GOVERNED_CORE_CONTRACT_ROLES[spec.key] ?? null;
    if (!rec?.address) {
      contractChecks[spec.key] = {
        address: null,
        bytecodePresent: false,
        runtimeHashMatched: null,
        receiptConfirmed: null,
        contractAddressMatched: null,
        governanceOwnerMatched: roleMethod ? false : null,
        reason: 'Contract address is null'
      };
      if (roleMethod) {
        governanceCheckedCount++;
      }
      failures.push(`${spec.key}: address is null`);
      continue;
    }

    let code = '0x';
    try {
      code = await reader.getCode(rec.address);
    } catch (err: any) {
      contractChecks[spec.key] = {
        address: rec.address,
        bytecodePresent: false,
        runtimeHashMatched: false,
        receiptConfirmed: false,
        contractAddressMatched: false,
        governanceOwnerMatched: roleMethod ? false : null,
        reason: err?.message || 'eth_getCode failed'
      };
      if (roleMethod) {
        governanceCheckedCount++;
      }
      failures.push(`${spec.key}: RPC eth_getCode failed`);
      continue;
    }

    const bytecodePresent = Boolean(code && code !== '0x' && code !== '0x0' && code.length > 2);
    if (!bytecodePresent) {
      contractChecks[spec.key] = {
        address: rec.address,
        bytecodePresent: false,
        runtimeHashMatched: false,
        receiptConfirmed: false,
        contractAddressMatched: false,
        governanceOwnerMatched: roleMethod ? false : null,
        reason: 'Empty on-chain bytecode (0x)'
      };
      if (roleMethod) {
        governanceCheckedCount++;
      }
      failures.push(`${spec.key}: empty on-chain bytecode at ${rec.address}`);
      continue;
    }

    let runtimeHashMatched = false;
    const expectedHash = (rec.runtimeBytecodeHash || '').toLowerCase();
    try {
      const actualHash = computeRuntimeHash(code);
      if (
        typeof actualHash === 'string' &&
        TX_OR_BYTES32_HASH_REGEX.test(actualHash) &&
        actualHash.toLowerCase() !== ZERO_BYTES32_HEX &&
        expectedHash.length > 0 &&
        actualHash.toLowerCase() === expectedHash
      ) {
        runtimeHashMatched = true;
      } else {
        failures.push(`${spec.key}: on-chain runtime hash ${String(actualHash).toLowerCase()} != manifest ${expectedHash}`);
      }
    } catch (hashErr: any) {
      runtimeHashMatched = false;
      failures.push(`${spec.key}: runtime bytecode hash computation failed (${hashErr?.message || hashErr})`);
    }

    let receiptConfirmed = false;
    let contractAddressMatched = false;
    if (typeof reader.getTransactionReceipt !== 'function') {
      failures.push(`${spec.key}: reader.getTransactionReceipt is required for deployment receipt verification`);
    } else if (!rec.deploymentTxHash) {
      failures.push(`${spec.key}: missing deploymentTxHash for receipt verification`);
    } else {
      try {
        const receipt = await reader.getTransactionReceipt(rec.deploymentTxHash);
        const receiptTxHash = receipt ? (receipt.transactionHash ?? receipt.hash) : undefined;
        const hashMatches =
          typeof receiptTxHash === 'string' &&
          receiptTxHash.toLowerCase() === rec.deploymentTxHash.toLowerCase();
        const statusOk = Boolean(receipt && receipt.status === 1);
        const blockMatches = Boolean(receipt && receipt.blockNumber === rec.deploymentBlockNumber);
        contractAddressMatched = Boolean(
          receipt &&
          typeof receipt.contractAddress === 'string' &&
          receipt.contractAddress.toLowerCase() === rec.address.toLowerCase()
        );
        if (!contractAddressMatched) {
          failures.push(`${spec.key}: receipt contractAddress mismatch or missing (expected ${rec.address})`);
        }
        if (!hashMatches) {
          failures.push(`${spec.key}: receipt transactionHash mismatch or missing`);
        }
        receiptConfirmed = statusOk && blockMatches && hashMatches && contractAddressMatched;
        if (!statusOk || !blockMatches) {
          failures.push(`${spec.key}: deployment receipt status or blockNumber mismatch`);
        }
      } catch (err: any) {
        failures.push(`${spec.key}: RPC getTransactionReceipt failed (${err?.message || err})`);
      }
    }

    let governanceOwnerMatched: boolean | null = null;
    if (roleMethod) {
      governanceCheckedCount++;
      if (hasGovReader) {
        try {
          const observedOwner =
            typeof reader.getContractGovernanceRole === 'function'
              ? await reader.getContractGovernanceRole(rec.address, roleMethod)
              : await reader.getGovernanceOwner!(rec.address);
          const expectedGov = manifest.ownershipGovernance?.expectedGovernanceAddress;
          if (
            typeof observedOwner === 'string' &&
            typeof expectedGov === 'string' &&
            isValidHexAddressString(observedOwner) &&
            isValidHexAddressString(expectedGov) &&
            observedOwner.trim().toLowerCase() === expectedGov.trim().toLowerCase()
          ) {
            governanceOwnerMatched = true;
            governancePassedCount++;
          } else {
            governanceOwnerMatched = false;
            failures.push(
              `${spec.key} (${roleMethod}): on-chain governance owner ${observedOwner} != expected ${expectedGov}`
            );
          }
        } catch (err: any) {
          governanceOwnerMatched = false;
          failures.push(`${spec.key} (${roleMethod}): governance owner check failed (${err?.message || err})`);
        }
      } else {
        governanceOwnerMatched = false;
      }
    }

    contractChecks[spec.key] = {
      address: rec.address,
      bytecodePresent,
      runtimeHashMatched,
      receiptConfirmed,
      contractAddressMatched,
      governanceOwnerMatched
    };
  }

  for (const [depKey, dep] of Object.entries(manifest.requiredDependencies || {})) {
    if (!dep || !dep.requiredForExecution) continue;
    if (!dep.address) {
      const reason = `dependency:${depKey}: required dependency address is null`;
      dependencyChecks[depKey] = { address: null, bytecodePresent: false, reason };
      failures.push(reason);
      continue;
    }
    let depValid = true;
    let depReason: string | undefined;
    if (depKey === 'permit2') {
      const permit2Check = validatePermit2ChainDependency(manifest.chainId, dep.address);
      if (!permit2Check.supported) {
        depValid = false;
        depReason = `dependency:${depKey}: ${permit2Check.reason}`;
        failures.push(depReason);
      }
    }
    try {
      const depCode = await reader.getCode(dep.address);
      const present = Boolean(depCode && depCode !== '0x' && depCode.length > 2);
      if (!present) {
        depReason = `dependency:${depKey}: empty on-chain bytecode at ${dep.address}`;
        failures.push(depReason);
      }
      dependencyChecks[depKey] = {
        address: dep.address,
        bytecodePresent: present && depValid,
        ...(depReason ? { reason: depReason } : {})
      };
    } catch (err: any) {
      const reason = `dependency:${depKey}: RPC eth_getCode failed (${err?.message || err})`;
      dependencyChecks[depKey] = { address: dep.address, bytecodePresent: false, reason };
      failures.push(reason);
    }
  }

  const governanceVerified =
    governanceCheckedCount === governanceTargets.size && governancePassedCount === governanceTargets.size;
  const verified = failures.length === 0 && chainIdVerified && governanceVerified;
  const verificationLevel: OnChainVerificationLevel =
    manifest.verificationStatus === 'NOT_DEPLOYED'
      ? 'DECLARATION_ONLY'
      : verified
        ? 'INDEPENDENTLY_VERIFIED'
        : 'PARTIALLY_VERIFIED';

  return {
    provenance: 'ON_CHAIN_RPC_VERIFIED',
    verificationLevel,
    verified,
    chainIdVerified,
    observedChainId: observedChainIdValue,
    governanceVerified,
    checkedAtIso: new Date().toISOString(),
    contractChecks,
    dependencyChecks,
    failures
  };
}

export function createEmptyTestnetManifest(params: {
  networkId: string;
  chainId: number;
  compilerVersion?: string;
  requiredDependencies: Record<string, RequiredDependencyAddressRecord>;
}): TestnetDeploymentManifest {
  const contracts = {} as Record<ElisManifestContractKey, ContractDeploymentRecord>;
  for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
    contracts[spec.key] = {
      contractName: spec.contractName,
      address: null,
      deploymentTxHash: null,
      deploymentBlockNumber: null,
      runtimeBytecodeHash: null,
      verificationStatus: 'NOT_DEPLOYED',
      evidenceReferences: []
    };
  }

  return {
    manifestVersion: DEPLOYMENT_MANIFEST_VERSION,
    schemaVersion: DEPLOYMENT_MANIFEST_SCHEMA_VERSION,
    networkId: params.networkId,
    networkIdentityKey: `EVM:eip155:${params.chainId}`,
    chainId: params.chainId,
    environment: 'TESTNET',
    provenance: 'MANIFEST_DECLARATION_ONLY',
    compilerVersion: params.compilerVersion || '0.8.24',
    sourceCommit: null,
    deploymentTimestamp: null,
    verificationStatus: 'NOT_DEPLOYED',
    evidenceReferences: [],
    ownershipGovernance: {
      expectedGovernanceAddress: null,
      observedGovernanceOwner: null,
      pendingGovernanceAddress: null,
      emergencyPauseGuardian: null,
      ownershipVerified: false,
      ownershipEvidenceRef: null
    },
    requiredDependencies: params.requiredDependencies,
    contracts
  };
}

/**
 * Reconciliation accounting between `Deploy.s.sol` (`DeployElis`, 12 deployed
 * sovereign contracts) and `elis.deployment-manifest.v1` (`REQUIRED_ELIS_MANIFEST_CONTRACTS`,
 * 11 core protocol slots matching `ELIS_DEPLOYMENTS`).
 *
 * `ElisCircuitBreaker` is intentionally omitted from the 11-slot `ElisDeployment`
 * registry shape so existing v1 manifest files keep fixed schema keys, while requiring
 * separate deployment + on-chain governance/guardian verification prior to promotion.
 */
export const COMPANION_SECURITY_CONTRACTS = [
  {
    key: 'circuitBreaker',
    contractName: 'ElisCircuitBreaker',
    deployScriptField: 'circuitBreakerAddr',
    governanceRequired: true,
    guardianRequired: true
  }
] as const;

export const DEPLOY_SCRIPT_TOTAL_CONTRACTS =
  REQUIRED_ELIS_MANIFEST_CONTRACTS.length + COMPANION_SECURITY_CONTRACTS.length;

export interface CompanionSecurityContractRecord {
  contractName: 'ElisCircuitBreaker';
  chainId: number;
  address: string | null;
  deploymentTxHash: string | null;
  deploymentBlockNumber: number | null;
  runtimeBytecodeHash: string | null;
  expectedGovernanceAddress: string | null;
  expectedEmergencyGuardian: string | null;
  verificationStatus: ManifestVerificationStatus;
  evidenceReferences: string[];
}

export interface CompanionSecurityValidationResult {
  valid: boolean;
  verifiedReady: boolean;
  violations: ManifestValidationViolation[];
}

export function createEmptyCompanionCircuitBreakerRecord(
  chainId = 11155111
): CompanionSecurityContractRecord {
  return {
    contractName: 'ElisCircuitBreaker',
    chainId,
    address: null,
    deploymentTxHash: null,
    deploymentBlockNumber: null,
    runtimeBytecodeHash: null,
    expectedGovernanceAddress: null,
    expectedEmergencyGuardian: null,
    verificationStatus: 'NOT_DEPLOYED',
    evidenceReferences: []
  };
}

export function serializeCompanionSecurityRecordSafe(record: CompanionSecurityContractRecord): string {
  const leaks = detectManifestSecretLeakage(record, 'companionCircuitBreaker');
  if (leaks.length > 0) {
    throw new Error(`COMPANION_SECRET_LEAK_BLOCKED: ${leaks.join('; ')}`);
  }
  const validation = validateCompanionSecurityContractEvidence(record);
  if (!validation.valid) {
    throw new Error(
      `COMPANION_VALIDATION_FAILED: ${validation.violations.map((v) => `[${v.code}] ${v.message}`).join('; ')}`
    );
  }
  return JSON.stringify(record, null, 2) + '\n';
}

export function validateCompanionSecurityContractEvidence(
  record: CompanionSecurityContractRecord
): CompanionSecurityValidationResult {
  const violations: ManifestValidationViolation[] = [];

  if (!isPlainRecord(record)) {
    return {
      valid: false,
      verifiedReady: false,
      violations: [
        {
          code: 'MALFORMED_COMPANION_RECORD',
          field: 'companionCircuitBreaker',
          message: 'Companion ElisCircuitBreaker record must be a non-null plain JSON object'
        }
      ]
    };
  }

  validateAllowedKeys(record as unknown as Record<string, unknown>, ALLOWED_COMPANION_SECURITY_KEYS, '', violations);

  for (const leak of detectManifestSecretLeakage(record, 'companionCircuitBreaker')) {
    violations.push({ code: 'SECRET_LEAKAGE_DETECTED', field: 'companionCircuitBreaker', message: leak });
  }

  if (record.contractName !== 'ElisCircuitBreaker') {
    violations.push({
      code: 'INVALID_COMPANION_CONTRACT_NAME',
      field: 'contractName',
      message: `Expected companion security contract "ElisCircuitBreaker", received "${String(record.contractName)}"`
    });
  }

  if (typeof record.chainId !== 'number' || !Number.isInteger(record.chainId) || record.chainId <= 0) {
    violations.push({
      code: 'INVALID_CHAIN_ID',
      field: 'chainId',
      message: `Companion ElisCircuitBreaker requires positive integer chainId, got ${String(record.chainId)}`
    });
  } else {
    if (record.chainId === 31337 || KNOWN_MAINNET_CHAIN_IDS.has(record.chainId)) {
      violations.push({
        code: 'ENVIRONMENT_CONFUSION',
        field: 'chainId',
        message: `Companion ElisCircuitBreaker chainId ${record.chainId} belongs to LOCAL/MAINNET and cannot represent a testnet record`
      });
    } else if (!KNOWN_TESTNET_CHAIN_IDENTITY[record.chainId]) {
      violations.push({
        code: 'UNAPPROVED_TESTNET_CHAIN_ID',
        field: 'chainId',
        message: `Companion ElisCircuitBreaker chainId ${record.chainId} is not in curated testnet allowlist`
      });
    }
  }

  if (typeof record.verificationStatus !== 'string' || !VALID_VERIFICATION_STATUSES.has(record.verificationStatus)) {
    violations.push({
      code: 'INVALID_VERIFICATION_STATUS',
      field: 'verificationStatus',
      message: `Invalid companion verificationStatus "${String(record.verificationStatus)}"`
    });
  }

  for (const field of ['address', 'expectedGovernanceAddress', 'expectedEmergencyGuardian'] as const) {
    const val = record[field];
    if (val !== null) {
      if (typeof val !== 'string') {
        violations.push({
          code: 'INVALID_COMPANION_ADDRESS',
          field,
          message: `Companion security record.${field} must be string or null`
        });
        continue;
      }
      try {
        validateEvmAddress(val, field);
      } catch {
        violations.push({
          code: 'INVALID_COMPANION_ADDRESS',
          field,
          message: `Invalid EVM address on companion security record.${field}`
        });
      }
      if (val.trim().toLowerCase() === `0x${'00'.repeat(20)}`) {
        violations.push({
          code: 'ZERO_ADDRESS_FORBIDDEN',
          field,
          message: `Companion ElisCircuitBreaker.${field} cannot be the zero address`
        });
      } else if (isZeroOrSyntheticPlaceholderAddress(val)) {
        violations.push({
          code: 'PLACEHOLDER_ADDRESS_PROHIBITED',
          field,
          message: `Companion ElisCircuitBreaker.${field} cannot use synthetic placeholder address ${val}`
        });
      }
      if (isAnvilDevelopmentAddress(val) && record.chainId !== 31337) {
        violations.push({
          code: 'ANVIL_ADDRESS_ON_TESTNET',
          field,
          message: `Companion ElisCircuitBreaker cannot reuse Anvil address ${val} in field ${field} on chainId ${record.chainId}`
        });
      }
    }
  }

  if (
    typeof record.expectedGovernanceAddress === 'string' &&
    typeof record.expectedEmergencyGuardian === 'string' &&
    record.expectedGovernanceAddress.toLowerCase() === record.expectedEmergencyGuardian.toLowerCase()
  ) {
    violations.push({
      code: 'DUPLICATE_GOVERNANCE_AND_GUARDIAN',
      field: 'expectedEmergencyGuardian',
      message: 'Companion ElisCircuitBreaker expectedEmergencyGuardian must be distinct from expectedGovernanceAddress'
    });
  }

  if (!Array.isArray(record.evidenceReferences) || record.evidenceReferences.some((r) => typeof r !== 'string' || r.trim().length === 0)) {
    violations.push({
      code: 'INVALID_EVIDENCE_REFERENCES',
      field: 'evidenceReferences',
      message: 'Companion ElisCircuitBreaker evidenceReferences must be an array of non-empty strings'
    });
  }

  if (record.verificationStatus === 'NOT_DEPLOYED') {
    if (
      record.address !== null ||
      record.deploymentTxHash !== null ||
      record.deploymentBlockNumber !== null ||
      record.runtimeBytecodeHash !== null ||
      (Array.isArray(record.evidenceReferences) && record.evidenceReferences.length > 0)
    ) {
      violations.push({
        code: 'UNDECLARED_DEPLOYMENT_EVIDENCE_IN_NOT_DEPLOYED',
        field: 'verificationStatus',
        message: 'NOT_DEPLOYED companion record must keep address, deploymentTxHash, deploymentBlockNumber, runtimeBytecodeHash null and evidenceReferences empty'
      });
    }
  } else {
    if (record.deploymentTxHash !== null && (!TX_OR_BYTES32_HASH_REGEX.test(record.deploymentTxHash) || record.deploymentTxHash.toLowerCase() === ZERO_BYTES32_HEX)) {
      violations.push({
        code: 'INVALID_DEPLOYMENT_TX_HASH',
        field: 'deploymentTxHash',
        message: 'Companion ElisCircuitBreaker deploymentTxHash must be null or valid non-zero 32-byte hex hash'
      });
    }
    if (record.deploymentBlockNumber !== null && (typeof record.deploymentBlockNumber !== 'number' || !Number.isInteger(record.deploymentBlockNumber) || record.deploymentBlockNumber <= 0)) {
      violations.push({
        code: 'INVALID_DEPLOYMENT_BLOCK',
        field: 'deploymentBlockNumber',
        message: 'Companion ElisCircuitBreaker deploymentBlockNumber must be null or a positive integer'
      });
    }
    if (record.runtimeBytecodeHash !== null && (!TX_OR_BYTES32_HASH_REGEX.test(record.runtimeBytecodeHash) || record.runtimeBytecodeHash.toLowerCase() === ZERO_BYTES32_HEX || record.runtimeBytecodeHash.toLowerCase() === EMPTY_CODE_KECCAK256)) {
      violations.push({
        code: 'MISSING_OR_INVALID_RUNTIME_BYTECODE_HASH',
        field: 'runtimeBytecodeHash',
        message: 'Companion ElisCircuitBreaker runtimeBytecodeHash must be null or valid non-empty bytecode hash'
      });
    }
  }

  if (record.verificationStatus === 'VERIFIED') {
    if (!record.address) {
      violations.push({
        code: 'MISSING_COMPANION_ADDRESS',
        field: 'address',
        message: 'Verified ElisCircuitBreaker record requires non-null contract address'
      });
    }
    if (!record.deploymentTxHash || !TX_OR_BYTES32_HASH_REGEX.test(record.deploymentTxHash) || record.deploymentTxHash.toLowerCase() === ZERO_BYTES32_HEX) {
      violations.push({
        code: 'INVALID_DEPLOYMENT_TX_HASH',
        field: 'deploymentTxHash',
        message: 'Verified ElisCircuitBreaker record requires valid non-zero deploymentTxHash'
      });
    }
    if (typeof record.deploymentBlockNumber !== 'number' || !Number.isInteger(record.deploymentBlockNumber) || record.deploymentBlockNumber <= 0) {
      violations.push({
        code: 'INVALID_DEPLOYMENT_BLOCK',
        field: 'deploymentBlockNumber',
        message: 'Verified ElisCircuitBreaker record requires positive integer deploymentBlockNumber'
      });
    }
    if (!record.runtimeBytecodeHash || !TX_OR_BYTES32_HASH_REGEX.test(record.runtimeBytecodeHash) || record.runtimeBytecodeHash.toLowerCase() === ZERO_BYTES32_HEX || record.runtimeBytecodeHash.toLowerCase() === EMPTY_CODE_KECCAK256) {
      violations.push({
        code: 'MISSING_OR_INVALID_RUNTIME_BYTECODE_HASH',
        field: 'runtimeBytecodeHash',
        message: 'Verified ElisCircuitBreaker record requires non-empty runtimeBytecodeHash'
      });
    }
    if (!record.expectedGovernanceAddress || !record.expectedEmergencyGuardian) {
      violations.push({
        code: 'MISSING_GOVERNANCE_OR_GUARDIAN',
        field: 'expectedGovernanceAddress',
        message: 'Verified ElisCircuitBreaker record requires both expectedGovernanceAddress and expectedEmergencyGuardian'
      });
    }
    if (!Array.isArray(record.evidenceReferences) || record.evidenceReferences.length === 0) {
      violations.push({
        code: 'MISSING_EVIDENCE_REFERENCES',
        field: 'evidenceReferences',
        message: 'Verified ElisCircuitBreaker record requires non-empty evidenceReferences'
      });
    }
  }

  return {
    valid: violations.length === 0,
    verifiedReady: violations.length === 0 && record.verificationStatus === 'VERIFIED',
    violations
  };
}

function isValidHexAddressString(val: unknown): val is string {
  return typeof val === 'string' && /^0x[0-9a-fA-F]{40}$/.test(val.trim());
}

function isValidNonZeroBytes32Hex(val: unknown): val is string {
  return typeof val === 'string' && TX_OR_BYTES32_HASH_REGEX.test(val) && val.toLowerCase() !== ZERO_BYTES32_HEX;
}

async function verifyCompanionAddressRole(
  contractAddress: string,
  expectedAddress: string | null | undefined,
  readerFn: ((address: string) => Promise<string | null>) | undefined,
  methodName: string,
  roleLabel: string,
  failures: string[]
): Promise<boolean> {
  if (typeof readerFn !== 'function') {
    failures.push(`rpcReader.${methodName} is required to verify companion ElisCircuitBreaker ${roleLabel}`);
    return false;
  }
  if (!isValidHexAddressString(expectedAddress)) {
    failures.push(`ElisCircuitBreaker record is missing valid expected ${roleLabel} address`);
    return false;
  }
  try {
    const observed = await readerFn(contractAddress);
    if (!isValidHexAddressString(observed) || observed.trim().toLowerCase() !== expectedAddress.trim().toLowerCase()) {
      failures.push(`ElisCircuitBreaker ${roleLabel} mismatch: expected ${expectedAddress}, observed ${observed}`);
      return false;
    }
    return true;
  } catch (err: any) {
    failures.push(`Companion rpcReader.${methodName} failed: ${err?.message || err}`);
    return false;
  }
}

export async function verifyCompanionContractOnChainEvidence(
  record: CompanionSecurityContractRecord,
  rpcReader: OnChainManifestReader & {
    getEmergencyGuardian?: (address: string) => Promise<string | null>;
  },
  keccak256Hex: (hexBytes: string) => string
): Promise<CompanionOnChainVerificationResult> {
  const failures: string[] = [];
  const staticCheck = validateCompanionSecurityContractEvidence(record);
  if (!staticCheck.valid) {
    for (const v of staticCheck.violations) {
      failures.push(`[${v.code}] ${v.message}`);
    }
  }

  const buildResult = (flags: {
    verified: boolean;
    chainIdVerified: boolean;
    bytecodePresent: boolean;
    runtimeHashMatched: boolean;
    receiptConfirmed: boolean;
    contractAddressMatched: boolean;
    governanceOwnerMatched: boolean;
    emergencyGuardianMatched: boolean;
    address: string | null;
    observedChainId: number | null;
  }): CompanionOnChainVerificationResult => ({
    provenance: 'ON_CHAIN_RPC_VERIFIED',
    ...flags,
    checkedAtIso: new Date().toISOString(),
    failures
  });

  if (!isPlainRecord(record) || record.verificationStatus === 'NOT_DEPLOYED' || !isValidHexAddressString(record.address)) {
    failures.push('ElisCircuitBreaker companion record is NOT_DEPLOYED or missing valid contract address');
    return buildResult({
      verified: false,
      chainIdVerified: false,
      bytecodePresent: false,
      runtimeHashMatched: false,
      receiptConfirmed: false,
      contractAddressMatched: false,
      governanceOwnerMatched: false,
      emergencyGuardianMatched: false,
      address: isPlainRecord(record) && typeof record.address === 'string' ? record.address : null,
      observedChainId: null
    });
  }

  if (record.verificationStatus !== 'VERIFIED' && staticCheck.valid) {
    failures.push(`Companion static verificationStatus is "${String(record.verificationStatus)}", not VERIFIED`);
  }

  if (!rpcReader || typeof rpcReader !== 'object') {
    failures.push('rpcReader object is required to verify companion ElisCircuitBreaker');
    return buildResult({
      verified: false,
      chainIdVerified: false,
      bytecodePresent: false,
      runtimeHashMatched: false,
      receiptConfirmed: false,
      contractAddressMatched: false,
      governanceOwnerMatched: false,
      emergencyGuardianMatched: false,
      address: record.address,
      observedChainId: null
    });
  }

  let observedChainIdValue: number | null = null;
  let chainIdVerified = false;
  if (typeof rpcReader.getChainId !== 'function') {
    failures.push(`rpcReader.getChainId is required to verify companion ElisCircuitBreaker chainId ${record.chainId}`);
  } else {
    try {
      const observedChain = await rpcReader.getChainId();
      const numericChainId = Number(observedChain);
      if (!Number.isSafeInteger(numericChainId) || numericChainId <= 0) {
        failures.push(`Companion RPC returned invalid chainId "${String(observedChain)}"`);
      } else {
        observedChainIdValue = numericChainId;
        if (numericChainId !== record.chainId) {
          failures.push(`RPC chainId ${numericChainId} mismatches companion chainId ${record.chainId}`);
        } else {
          chainIdVerified = true;
        }
      }
    } catch (err: any) {
      failures.push(`Companion rpcReader.getChainId failed: ${err?.message || err}`);
    }
  }

  let bytecodePresent = false;
  let runtimeHashMatched = false;
  const expectedRuntimeHash =
    isValidNonZeroBytes32Hex(record.runtimeBytecodeHash) &&
    record.runtimeBytecodeHash.toLowerCase() !== EMPTY_CODE_KECCAK256
      ? record.runtimeBytecodeHash.toLowerCase()
      : null;
  if (!expectedRuntimeHash) {
    failures.push('ElisCircuitBreaker record is missing valid non-empty runtimeBytecodeHash');
  }
  if (typeof keccak256Hex !== 'function') {
    failures.push('keccak256Hex function is required to verify companion ElisCircuitBreaker runtime bytecode hash');
  }
  if (typeof rpcReader.getCode !== 'function') {
    failures.push('rpcReader.getCode is required to verify companion ElisCircuitBreaker runtime bytecode');
  } else {
    try {
      const code = await rpcReader.getCode(record.address);
      if (typeof code !== 'string' || !code || code === '0x' || code === '0x0' || code.length <= 2) {
        failures.push(`ElisCircuitBreaker returned empty bytecode (0x) at ${record.address}`);
      } else {
        bytecodePresent = true;
        if (typeof keccak256Hex === 'function' && expectedRuntimeHash) {
          try {
            const observedHash = keccak256Hex(code);
            if (!isValidNonZeroBytes32Hex(observedHash)) {
              failures.push(`ElisCircuitBreaker keccak256Hex returned invalid runtime hash "${String(observedHash)}"`);
            } else if (observedHash.toLowerCase() !== expectedRuntimeHash) {
              failures.push(
                `ElisCircuitBreaker bytecode hash mismatch: expected ${record.runtimeBytecodeHash}, observed ${observedHash.toLowerCase()}`
              );
            } else {
              runtimeHashMatched = true;
            }
          } catch (hashErr: any) {
            failures.push(`ElisCircuitBreaker runtime bytecode hash computation failed: ${hashErr?.message || hashErr}`);
          }
        }
      }
    } catch (err: any) {
      failures.push(`Companion rpcReader.getCode failed: ${err?.message || err}`);
    }
  }

  let receiptConfirmed = false;
  let contractAddressMatched = false;
  const hasValidTxHash = isValidNonZeroBytes32Hex(record.deploymentTxHash);
  const hasValidBlock =
    typeof record.deploymentBlockNumber === 'number' &&
    Number.isInteger(record.deploymentBlockNumber) &&
    record.deploymentBlockNumber > 0;
  if (!hasValidTxHash) {
    failures.push('ElisCircuitBreaker record is missing valid deploymentTxHash for receipt verification');
  }
  if (!hasValidBlock) {
    failures.push('ElisCircuitBreaker record is missing valid deploymentBlockNumber for receipt verification');
  }
  if (typeof rpcReader.getTransactionReceipt !== 'function') {
    failures.push('rpcReader.getTransactionReceipt is required to verify companion ElisCircuitBreaker deployment receipt');
  } else if (hasValidTxHash) {
    try {
      const receipt = await rpcReader.getTransactionReceipt(record.deploymentTxHash!);
      if (!receipt || typeof receipt !== 'object') {
        failures.push(`ElisCircuitBreaker deployment receipt not found for tx ${record.deploymentTxHash}`);
      } else {
        const receiptTxHash = receipt.transactionHash ?? receipt.hash;
        const hashMatches =
          isValidNonZeroBytes32Hex(receiptTxHash) &&
          receiptTxHash.toLowerCase() === record.deploymentTxHash!.toLowerCase();
        const statusOk = receipt.status === 1;
        const blockMatches =
          hasValidBlock &&
          typeof receipt.blockNumber === 'number' &&
          Number.isInteger(receipt.blockNumber) &&
          receipt.blockNumber > 0 &&
          receipt.blockNumber === record.deploymentBlockNumber;
        contractAddressMatched =
          isValidHexAddressString(receipt.contractAddress) &&
          receipt.contractAddress.trim().toLowerCase() === record.address.trim().toLowerCase();

        if (!hashMatches) {
          failures.push(`ElisCircuitBreaker receipt transactionHash mismatch or missing for tx ${record.deploymentTxHash}`);
        }
        if (!contractAddressMatched) {
          failures.push(`ElisCircuitBreaker receipt contractAddress mismatch or missing (expected ${record.address})`);
        }
        if (!statusOk) {
          failures.push(`ElisCircuitBreaker deployment receipt status is "${String(receipt.status)}", expected 1`);
        }
        if (!blockMatches) {
          failures.push(
            `ElisCircuitBreaker receipt blockNumber ${String(receipt.blockNumber)} mismatches expected ${String(record.deploymentBlockNumber)}`
          );
        }
        receiptConfirmed = hashMatches && statusOk && blockMatches && contractAddressMatched;
      }
    } catch (err: any) {
      failures.push(`Companion rpcReader.getTransactionReceipt failed: ${err?.message || err}`);
    }
  }

  const governanceOwnerMatched = await verifyCompanionAddressRole(
    record.address,
    record.expectedGovernanceAddress,
    rpcReader.getGovernanceOwner,
    'getGovernanceOwner',
    'governance',
    failures
  );

  const emergencyGuardianMatched = await verifyCompanionAddressRole(
    record.address,
    record.expectedEmergencyGuardian,
    rpcReader.getEmergencyGuardian,
    'getEmergencyGuardian',
    'guardian',
    failures
  );

  const verified =
    failures.length === 0 &&
    staticCheck.verifiedReady &&
    chainIdVerified &&
    bytecodePresent &&
    runtimeHashMatched &&
    receiptConfirmed &&
    contractAddressMatched &&
    governanceOwnerMatched &&
    emergencyGuardianMatched;

  return buildResult({
    verified,
    chainIdVerified,
    bytecodePresent,
    runtimeHashMatched,
    receiptConfirmed,
    contractAddressMatched,
    governanceOwnerMatched,
    emergencyGuardianMatched,
    address: record.address,
    observedChainId: observedChainIdValue
  });
}

export const SEPOLIA_DEPLOYMENT_REQUIRED_DEPENDENCY_KEYS = [
  'weth'
] as const;

export const SEPOLIA_EXECUTION_FEATURE_DEPENDENCY_RULES = [
  { key: 'usdc', feature: 'swapOrCrossChain' },
  { key: 'acrossV3SpokePool', feature: 'crossChain' }
] as const;

export const SEPOLIA_OPTIONAL_DEPENDENCY_KEYS = [
  'permit2'
] as const;

/**
 * Genuine default-enabled Sepolia dependencies (`weth` deployment-mandatory; `usdc` &
 * `acrossV3SpokePool` feature-mandatory for swap/cross-chain). `permit2` is intentionally
 * omitted here because ElisCrossChainRouter does not invoke Permit2 at runtime and
 * Deploy.s.sol defaults `_permit2` to `address(0)`.
 */
export const SEPOLIA_REQUIRED_DEPENDENCY_KEYS = [
  'weth',
  'usdc',
  'acrossV3SpokePool'
] as const;

export interface SepoliaFeatureFlags {
  swap?: boolean;
  crossChain?: boolean;
  permit2?: boolean;
}

export interface BootstrapHandoffTransactionRecord {
  targetKey: 'treasury' | 'feeController';
  targetContractAddress: string;
  handoffTxHash: string;
  handoffTargetGovernance?: string | null;
  handoffBlockNumber?: number | null;
  chainId?: number;
  executionMode?: HandoffExecutionMode;
  expectedSafeAddress?: string | null;
  handoffPhase?: HandoffPhase;
  safeTxHash?: string | null;
}

export interface BootstrapHandoffEvidence {
  bootstrapDeployer: string | null;
  handoffTargetGovernance: string | null;
  handoffStatus: 'NONE' | 'PENDING' | 'VERIFIED';
  handoffTxHash?: string | null;
  handoffBlockNumber?: number | null;
  handoffReceiptVerified?: boolean;
  handoffTransactions?: BootstrapHandoffTransactionRecord[];
  phase1InitiationTransactions?: BootstrapHandoffTransactionRecord[];
}

export interface GovernanceDeployerValidationInput {
  environment: ManifestEnvironment;
  chainId: number;
  governanceMultisig: string | null | undefined;
  emergencyGuardian: string | null | undefined;
  deployerAddress?: string | null;
  treasuryAddress?: string | null;
  expectedContractAddresses?: readonly string[];
  bootstrapHandoff?: BootstrapHandoffEvidence | null;
  onChainHandoffEvidence?: Partial<OnChainBootstrapHandoffVerificationResult> | null;
  requireBootstrapHandoffVerification?: boolean;
  /** Task 164CQ / GOV-L-02: Require explicit non-empty deployerAddress (fail closed when omitted). */
  requireDeployerAddress?: boolean;
  /** Task 164CQ / GOV-L-02: Require structured handoffTransactions covering both treasury & feeController. */
  requireMultiTxHandoff?: boolean;
  nowMs?: number;
  maxEvidenceAgeMs?: number;
}

export interface GovernanceDeployerValidationResult {
  valid: boolean;
  violations: ManifestValidationViolation[];
}

export interface VerifyBootstrapHandoffInput {
  bootstrapHandoff: BootstrapHandoffEvidence;
  expectedChainId: number;
  expectedGovernanceMultisig: string;
  targetContractAddresses: readonly string[];
  requireExplicitReceiptChainId?: boolean;
  requireAllTargetsTransferred?: boolean;
}

interface DecodedSafeExecTransaction {
  ok: true;
  to: string;
  value: bigint;
  operation: number;
  data: string;
}

/**
 * Decodes Safe `execTransaction(address,uint256,bytes,uint8,...)` calldata deterministically
 * using strict Solidity ABI bounds checking without external runtime dependencies.
 */
function decodeSafeExecTransactionCalldata(
  rawCalldata: string | undefined | null
): DecodedSafeExecTransaction | { ok: false; reason: string } {
  if (typeof rawCalldata !== 'string') {
    return { ok: false, reason: 'Safe transaction calldata is missing' };
  }
  const normalized = rawCalldata.trim().toLowerCase();
  if (!/^0x[0-9a-f]+$/.test(normalized) || normalized.length % 2 !== 0) {
    return { ok: false, reason: 'Safe transaction calldata must be canonical even-length hex' };
  }
  if (!normalized.startsWith(SAFE_EXEC_TRANSACTION_SELECTOR)) {
    return {
      ok: false,
      reason: `Safe transaction calldata selector mismatches execTransaction (${SAFE_EXEC_TRANSACTION_SELECTOR})`
    };
  }
  const bodyHex = normalized.slice(10);
  const bodyByteLen = bodyHex.length / 2;
  // Minimum 10 ABI head words (320 bytes)
  if (bodyByteLen < 320) {
    return { ok: false, reason: 'Truncated Safe execTransaction calldata (expected >= 10 ABI head words)' };
  }
  const readWord = (wordIndex: number): string => bodyHex.slice(wordIndex * 64, (wordIndex + 1) * 64);
  const wordTo = readWord(0);
  if (!/^0{24}[0-9a-f]{40}$/.test(wordTo)) {
    return { ok: false, reason: 'Malformed ABI address word for Safe execTransaction target' };
  }
  const innerTo = `0x${wordTo.slice(24)}`;
  const innerValue = BigInt(`0x${readWord(1)}`);
  const dataOffsetBig = BigInt(`0x${readWord(2)}`);
  const wordOp = readWord(3);
  if (!/^0{62}[0-9a-f]{2}$/.test(wordOp)) {
    return { ok: false, reason: 'Malformed ABI uint8 word for Safe execTransaction operation' };
  }
  const operation = Number.parseInt(wordOp.slice(62), 16);
  if (
    dataOffsetBig < 320n ||
    dataOffsetBig > BigInt(bodyByteLen) ||
    dataOffsetBig + 32n > BigInt(bodyByteLen) ||
    dataOffsetBig % 32n !== 0n
  ) {
    return { ok: false, reason: 'Out-of-bounds ABI bytes offset in Safe execTransaction calldata' };
  }
  const dataOffset = Number(dataOffsetBig);
  const dataLenHex = bodyHex.slice(dataOffset * 2, (dataOffset + 32) * 2);
  const dataLenBig = BigInt(`0x${dataLenHex}`);
  if (dataLenBig > BigInt(bodyByteLen - dataOffset - 32)) {
    return { ok: false, reason: 'Truncated inner bytes payload in Safe execTransaction calldata' };
  }
  const dataLen = Number(dataLenBig);
  const payloadStartHex = (dataOffset + 32) * 2;
  const innerData = `0x${bodyHex.slice(payloadStartHex, payloadStartHex + dataLen * 2)}`;
  return { ok: true, to: innerTo, value: innerValue, operation, data: innerData };
}

function validateGovernanceOperationCalldata(
  rawCalldata: string | undefined | null,
  expectedGovLower: string | null,
  allowedMode: 'TRANSFER_OR_ACCEPT' | 'ACCEPT_ONLY' | 'TRANSFER_ONLY'
): { ok: true; operation: 'acceptGovernance' | 'transferGovernance' } | { ok: false; reason: string } {
  if (typeof rawCalldata !== 'string') {
    return { ok: false, reason: 'Governance transaction calldata is missing' };
  }
  const normalized = rawCalldata.trim().toLowerCase();
  if (normalized === ACCEPT_GOVERNANCE_SELECTOR) {
    if (allowedMode === 'TRANSFER_ONLY') {
      return { ok: false, reason: 'Expected transferGovernance(address) calldata, received acceptGovernance()' };
    }
    return { ok: true, operation: 'acceptGovernance' };
  }
  if (normalized.startsWith(TRANSFER_GOVERNANCE_SELECTOR) && normalized.length === 74) {
    if (allowedMode === 'ACCEPT_ONLY') {
      return { ok: false, reason: 'Expected acceptGovernance() calldata for Phase 2 acceptance, received transferGovernance(address)' };
    }
    const argWord = normalized.slice(10);
    if (!/^0{24}[0-9a-f]{40}$/.test(argWord)) {
      return { ok: false, reason: 'Malformed address argument in transferGovernance(address) calldata' };
    }
    const argAddr = `0x${argWord.slice(24)}`;
    if (expectedGovLower && argAddr !== expectedGovLower) {
      return { ok: false, reason: `transferGovernance calldata recipient ${argAddr} mismatches expected ${expectedGovLower}` };
    }
    return { ok: true, operation: 'transferGovernance' };
  }
  return { ok: false, reason: 'Transaction calldata does not match acceptGovernance() or transferGovernance(address)' };
}

function inspectSafeExecutionLogs(
  logs: readonly OnChainReceiptLog[],
  expectedSafeLower: string,
  expectedSafeTxHash?: string | null
): { ok: true; safeTxHash: string; abiLayout: 'v1.4.1+' | 'v1.3.0' } | { ok: false; reason: string } {
  const safeSuccessMatches: Array<{ safeTxHash: string; abiLayout: 'v1.4.1+' | 'v1.3.0' }> = [];
  for (const log of logs) {
    const emitter = typeof log?.address === 'string' ? log.address.trim().toLowerCase() : '';
    if (emitter !== expectedSafeLower) {
      continue;
    }
    const topics = Array.isArray(log?.topics) ? log.topics : [];
    const topic0 = typeof topics[0] === 'string' ? topics[0].trim().toLowerCase() : '';
    if (topic0 === SAFE_EXECUTION_FAILURE_EVENT_TOPIC) {
      return { ok: false, reason: `Safe (${expectedSafeLower}) emitted ExecutionFailure event (inner execution failed)` };
    }
    if (topic0 === SAFE_EXECUTION_SUCCESS_EVENT_TOPIC) {
      const rawData = typeof log?.data === 'string' ? log.data.trim().toLowerCase() : '';
      if (topics.length === 2) {
        // Safe v1.4.1+ and v1.5.0: event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)
        const safeTxHash = typeof topics[1] === 'string' ? topics[1].trim().toLowerCase() : '';
        if (!TX_OR_BYTES32_HASH_REGEX.test(safeTxHash) || safeTxHash === ZERO_BYTES32_HEX) {
          return { ok: false, reason: 'Safe ExecutionSuccess event missing canonical non-zero indexed txHash topic' };
        }
        if (!/^0x[0-9a-f]{64}$/.test(rawData)) {
          return {
            ok: false,
            reason: 'Safe ExecutionSuccess (v1.4.1+/v1.5.0) event data must encode canonical 32-byte uint256 payment word'
          };
        }
        safeSuccessMatches.push({ safeTxHash, abiLayout: 'v1.4.1+' });
      } else if (topics.length === 1) {
        // Safe v1.3.0: event ExecutionSuccess(bytes32 txHash, uint256 payment) -> [bytes32 txHash, uint256 payment]
        if (!/^0x[0-9a-f]{128}$/.test(rawData)) {
          return {
            ok: false,
            reason:
              'Safe ExecutionSuccess (v1.3.0) unindexed event data must encode canonical 64-byte (bytes32 txHash, uint256 payment) words'
          };
        }
        const safeTxHash = `0x${rawData.slice(2, 66)}`;
        if (!TX_OR_BYTES32_HASH_REGEX.test(safeTxHash) || safeTxHash === ZERO_BYTES32_HEX) {
          return { ok: false, reason: 'Safe ExecutionSuccess (v1.3.0) event data encodes zero or invalid txHash' };
        }
        safeSuccessMatches.push({ safeTxHash, abiLayout: 'v1.3.0' });
      } else {
        return {
          ok: false,
          reason: `Safe ExecutionSuccess event must have 1 (v1.3.0) or 2 (v1.4.1+) topics, received ${topics.length}`
        };
      }
    }
  }
  if (safeSuccessMatches.length === 0) {
    return { ok: false, reason: `Missing Safe ExecutionSuccess log emitted by Safe ${expectedSafeLower}` };
  }
  if (safeSuccessMatches.length !== 1) {
    return {
      ok: false,
      reason: `Duplicate or ambiguous Safe ExecutionSuccess events (${safeSuccessMatches.length}) in single handoff receipt`
    };
  }
  const matched = safeSuccessMatches[0];
  if (typeof expectedSafeTxHash === 'string' && expectedSafeTxHash.trim().length > 0) {
    const expLower = expectedSafeTxHash.trim().toLowerCase();
    if (!TX_OR_BYTES32_HASH_REGEX.test(expLower) || expLower === ZERO_BYTES32_HEX) {
      return { ok: false, reason: `Invalid expected safeTxHash "${expectedSafeTxHash}"` };
    }
    if (matched.safeTxHash !== expLower) {
      return { ok: false, reason: `Safe ExecutionSuccess txHash ${matched.safeTxHash} mismatches declared ${expLower}` };
    }
  }
  return { ok: true, safeTxHash: matched.safeTxHash, abiLayout: matched.abiLayout };
}

/**
 * Verifies a direct-to-contract transaction returned by `reader.getTransaction`
 * against expected hash, contract target, chainId, receipt block, and governance calldata.
 */
async function verifyDirectTransactionConsistency(params: {
  reader: OnChainManifestReader;
  txHash: string;
  expectedTargetLower: string;
  expectedChainId: number;
  expectedGovLower: string | null;
  receiptBlockNumber?: number;
  allowedOp: 'TRANSFER_OR_ACCEPT' | 'ACCEPT_ONLY' | 'TRANSFER_ONLY';
  requireReaderMethod: boolean;
  requireCalldata: boolean;
  label: string;
}): Promise<string[]> {
  const errs: string[] = [];
  if (typeof params.reader.getTransaction !== 'function') {
    if (params.requireReaderMethod) {
      errs.push(`reader.getTransaction is required to verify ${params.label}`);
    }
    return errs;
  }
  try {
    const tx = await params.reader.getTransaction(params.txHash);
    if (!tx || typeof tx !== 'object') {
      errs.push(`Transaction lookup returned null for ${params.label} (${params.txHash})`);
      return errs;
    }
    if (
      typeof tx.hash !== 'string' ||
      !TX_OR_BYTES32_HASH_REGEX.test(tx.hash.trim()) ||
      tx.hash.trim().toLowerCase() !== params.txHash.toLowerCase()
    ) {
      errs.push(`Transaction hash ${String(tx.hash)} mismatches ${params.txHash} (${params.label})`);
    }
    if (typeof tx.to !== 'string' || tx.to.trim().toLowerCase() !== params.expectedTargetLower) {
      errs.push(`Transaction.to ${String(tx.to)} mismatches direct target ${params.expectedTargetLower} (${params.label})`);
    }
    if (tx.chainId !== undefined && tx.chainId !== null) {
      const parsedTxChain = Number(tx.chainId);
      if (!Number.isSafeInteger(parsedTxChain) || parsedTxChain <= 0 || parsedTxChain !== Number(params.expectedChainId)) {
        errs.push(`Transaction chainId ${String(tx.chainId)} mismatches expected ${params.expectedChainId} (${params.label})`);
      }
    }
    if (typeof params.receiptBlockNumber === 'number') {
      if (tx.blockNumber === null) {
        errs.push(
          `Transaction blockNumber is null while receipt blockNumber is ${params.receiptBlockNumber} (${params.label})`
        );
      } else if (tx.blockNumber !== undefined && Number(tx.blockNumber) !== params.receiptBlockNumber) {
        errs.push(
          `Transaction blockNumber ${String(tx.blockNumber)} mismatches receipt blockNumber ${params.receiptBlockNumber} (${params.label})`
        );
      }
    }
    const hasData = typeof tx.data === 'string' && tx.data.trim().length > 0;
    const hasInput = typeof tx.input === 'string' && tx.input.trim().length > 0;
    if (hasData && hasInput && tx.data!.trim().toLowerCase() !== tx.input!.trim().toLowerCase()) {
      errs.push(`Direct ${params.label} transaction data and input fields contradict each other`);
    } else {
      const rawTxData = hasData ? tx.data : hasInput ? tx.input : undefined;
      if (typeof rawTxData === 'string' && rawTxData.trim().length > 0) {
        const opCheck = validateGovernanceOperationCalldata(rawTxData, params.expectedGovLower, params.allowedOp);
        if (!opCheck.ok) {
          errs.push(`Direct ${params.label} calldata invalid: ${opCheck.reason}`);
        }
      } else if (params.requireCalldata) {
        errs.push(`Direct ${params.label} missing governance calldata`);
      }
    }
  } catch (err: any) {
    errs.push(`reader.getTransaction(${params.label}) failed: ${err?.message || err}`);
  }
  return errs;
}

function hasAnySafeExecutionFailureLog(
  logs: readonly OnChainReceiptLog[],
  expectedSafeLower: string | null
): boolean {
  for (const log of logs) {
    const emitter = typeof log?.address === 'string' ? log.address.trim().toLowerCase() : '';
    if (expectedSafeLower && emitter !== expectedSafeLower) {
      continue;
    }
    const topics = Array.isArray(log?.topics) ? log.topics : [];
    const topic0 = typeof topics[0] === 'string' ? topics[0].trim().toLowerCase() : '';
    if (topic0 === SAFE_EXECUTION_FAILURE_EVENT_TOPIC) {
      return true;
    }
  }
  return false;
}

/**
 * Independently verifies a bootstrap governance handoff transaction (or mandatory pair of
 * ElisTreasury + ElisFeeController handoff transactions) against read-only RPC chain
 * identity, transaction receipt status/hash/chainId, outer/inner Safe vs direct destination,
 * governance-transfer log recipient, and resulting on-chain contract governance ownership.
 */
export async function verifyBootstrapHandoffOnChainEvidence(
  input: VerifyBootstrapHandoffInput,
  reader: OnChainManifestReader
): Promise<OnChainBootstrapHandoffVerificationResult> {
  const failures: string[] = [];
  const handoff = input.bootstrapHandoff;
  const handoffRecords = Array.isArray(handoff?.handoffTransactions) ? handoff.handoffTransactions : null;
  const useMultiRecordVerification = handoffRecords !== null;

  const txHash =
    typeof handoff?.handoffTxHash === 'string' &&
    TX_OR_BYTES32_HASH_REGEX.test(handoff.handoffTxHash) &&
    handoff.handoffTxHash.toLowerCase() !== ZERO_BYTES32_HEX
      ? handoff.handoffTxHash
      : null;

  let normalizedExpectedGov: string | null = null;
  try {
    validateEvmAddress(input.expectedGovernanceMultisig, 'expectedGovernanceMultisig');
    normalizedExpectedGov = input.expectedGovernanceMultisig.trim().toLowerCase();
  } catch (err: any) {
    failures.push(`Invalid expectedGovernanceMultisig: ${err?.message || err}`);
  }

  if (!Number.isSafeInteger(input.expectedChainId) || input.expectedChainId <= 0) {
    failures.push(`Invalid expectedChainId "${String(input.expectedChainId)}"`);
  }

  const normalizedTargets: string[] = [];
  const seenTargets = new Set<string>();
  const ZERO_EVM_ADDR = `0x${'00'.repeat(20)}`;
  for (const rawAddr of input.targetContractAddresses || []) {
    try {
      validateEvmAddress(rawAddr, 'targetContractAddress');
      const lower = rawAddr.trim().toLowerCase();
      if (lower === ZERO_EVM_ADDR) {
        failures.push('Target contract address cannot be zero address');
      } else if (!seenTargets.has(lower)) {
        seenTargets.add(lower);
        normalizedTargets.push(lower);
      }
    } catch (err: any) {
      failures.push(`Invalid target contract address "${String(rawAddr)}": ${err?.message || err}`);
    }
  }
  if (normalizedTargets.length === 0) {
    failures.push('At least one valid governance-controlled target contract address is required');
  }

  if (!handoff || handoff.handoffStatus !== 'VERIFIED') {
    failures.push(`Bootstrap handoff status must be VERIFIED, received "${String(handoff?.handoffStatus)}"`);
  }
  if (!useMultiRecordVerification && !txHash) {
    failures.push('Bootstrap handoff requires a canonical nonzero 64-hex handoffTxHash');
  }
  if (handoff?.handoffReceiptVerified !== true) {
    failures.push('Bootstrap handoff requires explicit handoffReceiptVerified=true');
  }

  let observedChainIdValue: number | null = null;
  let chainIdVerified = false;
  if (!reader || typeof reader.getChainId !== 'function') {
    failures.push('reader.getChainId is required to verify bootstrap handoff chain identity');
  } else {
    try {
      const observed = Number(await reader.getChainId());
      if (!Number.isSafeInteger(observed) || observed <= 0) {
        failures.push(`Invalid observed chainId "${String(observed)}" from reader.getChainId`);
      } else {
        observedChainIdValue = observed;
        if (observed !== Number(input.expectedChainId)) {
          failures.push(`RPC chainId ${observed} mismatches expected chainId ${input.expectedChainId}`);
        } else {
          chainIdVerified = true;
        }
      }
    } catch (err: any) {
      failures.push(`reader.getChainId failed: ${err?.message || err}`);
    }
  }

  let receiptConfirmed = false;
  let receiptChainId: number | null = null;
  let receiptTxHash: string | null = null;
  let governanceTransferEventVerified = false;
  let observedGovernanceRecipient: string | null = null;
  const verifiedHandoffs: VerifiedBootstrapHandoffRecord[] = [];

  const safeReceiptHashes = new Set<string>();
  const safeTxHashes = new Set<string>();
  const phase2ReceiptBlocks = new Map<string, number>();

  if (useMultiRecordVerification) {
    const records = handoffRecords!;
    const seenKeys = new Set<string>();
    const seenTargetAddrs = new Set<string>();
    const seenHashes = new Set<string>();

    if (records.length !== 2) {
      failures.push(
        `Multi-transaction bootstrap handoff requires exactly 2 target records (ElisTreasury and ElisFeeController), received ${records.length}`
      );
    }

    for (const rec of records) {
      if (rec.targetKey !== 'treasury' && rec.targetKey !== 'feeController') {
        failures.push(`Unexpected bootstrap handoff targetKey "${String(rec.targetKey)}" (expected treasury or feeController)`);
        continue;
      }
      if (seenKeys.has(rec.targetKey)) {
        failures.push(`Duplicate bootstrap handoff record for target "${rec.targetKey}"`);
        continue;
      }
      seenKeys.add(rec.targetKey);

      let normalizedTargetAddr: string | null = null;
      try {
        validateEvmAddress(rec.targetContractAddress, `handoffTransactions.${rec.targetKey}.targetContractAddress`);
        normalizedTargetAddr = rec.targetContractAddress.trim().toLowerCase();
      } catch (err: any) {
        failures.push(`Invalid handoff targetContractAddress for ${rec.targetKey}: ${err?.message || err}`);
      }
      if (normalizedTargetAddr) {
        if (seenTargetAddrs.has(normalizedTargetAddr)) {
          failures.push(`Duplicate bootstrap handoff target contract address ${normalizedTargetAddr}`);
        } else {
          seenTargetAddrs.add(normalizedTargetAddr);
        }
        if (normalizedTargets.length > 0 && !seenTargets.has(normalizedTargetAddr)) {
          failures.push(
            `Bootstrap handoff target ${rec.targetKey} (${normalizedTargetAddr}) is not in expected targetContractAddresses`
          );
        }
      }

      const recTxHash =
        typeof rec.handoffTxHash === 'string' &&
        TX_OR_BYTES32_HASH_REGEX.test(rec.handoffTxHash) &&
        rec.handoffTxHash.toLowerCase() !== ZERO_BYTES32_HEX
          ? rec.handoffTxHash
          : null;
      if (!recTxHash) {
        failures.push(`Bootstrap handoff for ${rec.targetKey} missing valid non-zero handoffTxHash`);
      } else if (seenHashes.has(recTxHash.toLowerCase())) {
        failures.push(
          `Duplicate/ambiguous handoffTxHash ${recTxHash} shared across distinct bootstrap handoff records`
        );
      } else {
        seenHashes.add(recTxHash.toLowerCase());
      }

      if (rec.chainId !== undefined && Number(rec.chainId) !== Number(input.expectedChainId)) {
        failures.push(
          `Bootstrap handoff record for ${rec.targetKey} chainId ${String(rec.chainId)} mismatches expected ${input.expectedChainId}`
        );
      }

      if (
        typeof rec.handoffTargetGovernance === 'string' &&
        rec.handoffTargetGovernance.trim() &&
        normalizedExpectedGov &&
        rec.handoffTargetGovernance.trim().toLowerCase() !== normalizedExpectedGov
      ) {
        failures.push(
          `Bootstrap handoff record for ${rec.targetKey} targetGovernance ${rec.handoffTargetGovernance} mismatches expected ${input.expectedGovernanceMultisig}`
        );
      }

      const recFailures: string[] = [];
      let recConfirmed = false;
      let recObservedTxHash: string | null = null;
      let recChainId: number | null = null;
      let recEventVerified = false;
      let recRecipient: string | null = null;
      let recExecutionMode: HandoffExecutionMode | undefined = rec.executionMode;
      let recOuterReceiptTo: string | null = null;
      let recSafeExecutionVerified: boolean | undefined = undefined;

      if (rec.handoffPhase === 'PHASE_1_INITIATION') {
        recFailures.push(
          `Bootstrap handoff for ${rec.targetKey} declared PHASE_1_INITIATION; Phase 1 initiation alone cannot prove completed governance transfer`
        );
      }

      if (rec.expectedSafeAddress !== undefined && rec.expectedSafeAddress !== null) {
        if (typeof rec.expectedSafeAddress !== 'string' || rec.expectedSafeAddress.trim().length === 0) {
          recFailures.push(`Bootstrap handoff for ${rec.targetKey} has empty expectedSafeAddress`);
        } else {
          try {
            validateEvmAddress(rec.expectedSafeAddress, `handoffTransactions.${rec.targetKey}.expectedSafeAddress`);
            const safeLower = rec.expectedSafeAddress.trim().toLowerCase();
            if (normalizedExpectedGov && safeLower !== normalizedExpectedGov) {
              recFailures.push(
                `Bootstrap handoff for ${rec.targetKey} expectedSafeAddress ${rec.expectedSafeAddress} mismatches expected governance Safe ${input.expectedGovernanceMultisig}`
              );
            }
            if (rec.executionMode === 'DIRECT') {
              recFailures.push(
                `Bootstrap handoff for ${rec.targetKey} mixes DIRECT executionMode with expectedSafeAddress`
              );
            }
          } catch (err: any) {
            recFailures.push(`Invalid expectedSafeAddress for ${rec.targetKey}: ${err?.message || err}`);
          }
        }
      }

      if (!recTxHash) {
        recFailures.push(`Missing valid handoffTxHash for ${rec.targetKey}`);
      } else if (!reader || typeof reader.getTransactionReceipt !== 'function') {
        recFailures.push(`reader.getTransactionReceipt is required to verify ${rec.targetKey} handoff`);
      } else {
        try {
          const receipt = await reader.getTransactionReceipt(recTxHash);
          if (!receipt || typeof receipt !== 'object') {
            recFailures.push(`No transaction receipt found for ${rec.targetKey} handoff tx ${recTxHash}`);
          } else {
            const rawReceiptHash = receipt.transactionHash ?? receipt.hash;
            if (typeof rawReceiptHash !== 'string' || !TX_OR_BYTES32_HASH_REGEX.test(rawReceiptHash)) {
              recFailures.push(`Receipt for ${rec.targetKey} missing valid transactionHash`);
            } else {
              recObservedTxHash = rawReceiptHash;
              const recHashLower = rawReceiptHash.toLowerCase();
              if (recHashLower !== recTxHash.toLowerCase()) {
                recFailures.push(
                  `Receipt transactionHash ${rawReceiptHash} for ${rec.targetKey} mismatches declared ${recTxHash}`
                );
              }
              if (safeReceiptHashes.has(recHashLower)) {
                recFailures.push(`Duplicate receipt transactionHash ${rawReceiptHash} across handoff targets`);
              } else {
                safeReceiptHashes.add(recHashLower);
              }
            }
            if (receipt.status !== 1) {
              recFailures.push(`Receipt status for ${rec.targetKey} must equal 1, received ${String(receipt.status)}`);
            }
            if (receipt.chainId !== undefined && receipt.chainId !== null) {
              const parsedReceiptChain = Number(receipt.chainId);
              if (!Number.isSafeInteger(parsedReceiptChain) || parsedReceiptChain <= 0) {
                recFailures.push(`Receipt for ${rec.targetKey} has invalid chainId ${String(receipt.chainId)}`);
              } else {
                recChainId = parsedReceiptChain;
                if (parsedReceiptChain !== Number(input.expectedChainId)) {
                  recFailures.push(
                    `Receipt chainId ${parsedReceiptChain} for ${rec.targetKey} mismatches expected ${input.expectedChainId}`
                  );
                }
              }
            } else if (input.requireExplicitReceiptChainId === true) {
              recFailures.push(`Receipt for ${rec.targetKey} omitted required explicit receipt.chainId`);
            } else if (chainIdVerified && observedChainIdValue !== null) {
              recChainId = observedChainIdValue;
            }
            if (
              rec.handoffBlockNumber !== undefined &&
              rec.handoffBlockNumber !== null &&
              receipt.blockNumber !== rec.handoffBlockNumber
            ) {
              recFailures.push(
                `Receipt blockNumber ${String(receipt.blockNumber)} for ${rec.targetKey} mismatches expected ${rec.handoffBlockNumber}`
              );
            }
            if (typeof receipt.blockNumber === 'number' && Number.isInteger(receipt.blockNumber) && receipt.blockNumber > 0) {
              phase2ReceiptBlocks.set(rec.targetKey, receipt.blockNumber);
            }

            const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
            const rawReceiptTo = typeof receipt.to === 'string' ? receipt.to.trim() : '';
            if (!rawReceiptTo) {
              recFailures.push(`Receipt.to missing/empty for ${rec.targetKey} handoff transaction ${recTxHash}`);
            } else {
              let normalizedReceiptTo: string | null = null;
              try {
                validateEvmAddress(rawReceiptTo, `receipt.to(${rec.targetKey})`);
                normalizedReceiptTo = rawReceiptTo.toLowerCase();
                recOuterReceiptTo = normalizedReceiptTo;
              } catch {
                recFailures.push(`Malformed receipt.to "${rawReceiptTo}" for ${rec.targetKey}`);
              }

              if (normalizedReceiptTo && normalizedTargetAddr && normalizedReceiptTo === normalizedTargetAddr) {
                if (rec.executionMode === 'SAFE_EXECUTION') {
                  recFailures.push(
                    `Receipt.to ${rawReceiptTo} for ${rec.targetKey} targets contract directly while SAFE_EXECUTION was declared`
                  );
                }
                recExecutionMode = 'DIRECT';
                if (hasAnySafeExecutionFailureLog(logs, normalizedExpectedGov)) {
                  recFailures.push(`Unexpected Safe ExecutionFailure event in ${rec.targetKey} receipt`);
                }
                const directErrs = await verifyDirectTransactionConsistency({
                  reader,
                  txHash: recTxHash,
                  expectedTargetLower: normalizedTargetAddr,
                  expectedChainId: Number(input.expectedChainId),
                  expectedGovLower: normalizedExpectedGov,
                  receiptBlockNumber: receipt.blockNumber,
                  allowedOp: rec.handoffPhase === 'PHASE_2_ACCEPTANCE' ? 'ACCEPT_ONLY' : 'TRANSFER_OR_ACCEPT',
                  requireReaderMethod: true,
                  requireCalldata: true,
                  label: rec.targetKey
                });
                recFailures.push(...directErrs);
              } else if (normalizedReceiptTo && normalizedExpectedGov && normalizedReceiptTo === normalizedExpectedGov) {
                if (rec.executionMode === 'DIRECT') {
                  recFailures.push(
                    `Receipt.to ${rawReceiptTo} for ${rec.targetKey} points to Safe ${normalizedExpectedGov} while DIRECT executionMode was declared`
                  );
                }
                recExecutionMode = 'SAFE_EXECUTION';
                recSafeExecutionVerified = false;

                const safeLogRes = inspectSafeExecutionLogs(logs, normalizedExpectedGov, rec.safeTxHash);
                if (!safeLogRes.ok) {
                  recFailures.push(`Safe receipt log validation failed for ${rec.targetKey}: ${safeLogRes.reason}`);
                } else if (safeTxHashes.has(safeLogRes.safeTxHash)) {
                  recFailures.push(`Duplicate Safe ExecutionSuccess txHash ${safeLogRes.safeTxHash} across handoff targets`);
                } else {
                  safeTxHashes.add(safeLogRes.safeTxHash);
                }

                if (typeof reader.getTransaction !== 'function') {
                  recFailures.push(
                    `Missing Safe execution evidence for ${rec.targetKey}: reader.getTransaction is required when receipt.to is Safe ${normalizedExpectedGov}`
                  );
                } else {
                  try {
                    const tx = await reader.getTransaction(recTxHash);
                    if (!tx || typeof tx !== 'object') {
                      recFailures.push(`Missing Safe transaction payload for ${rec.targetKey} (${recTxHash})`);
                    } else {
                      if (typeof tx.hash === 'string' && tx.hash.toLowerCase() !== recTxHash.toLowerCase()) {
                        recFailures.push(`Safe transaction hash ${tx.hash} mismatches ${recTxHash}`);
                      }
                      if (typeof tx.to !== 'string' || tx.to.trim().toLowerCase() !== normalizedExpectedGov) {
                        recFailures.push(
                          `Safe transaction.to ${String(tx.to)} mismatches expected Safe ${normalizedExpectedGov}`
                        );
                      }
                      if (tx.chainId !== undefined && tx.chainId !== null && Number(tx.chainId) !== Number(input.expectedChainId)) {
                        recFailures.push(
                          `Safe transaction chainId ${String(tx.chainId)} mismatches expected ${input.expectedChainId}`
                        );
                      }
                      if (
                        tx.blockNumber !== undefined &&
                        tx.blockNumber !== null &&
                        typeof receipt.blockNumber === 'number' &&
                        Number(tx.blockNumber) !== receipt.blockNumber
                      ) {
                        recFailures.push(
                          `Safe transaction blockNumber ${String(tx.blockNumber)} mismatches receipt blockNumber ${receipt.blockNumber}`
                        );
                      }
                      const rawTxData = tx.data ?? tx.input;
                      const decoded = decodeSafeExecTransactionCalldata(rawTxData);
                      if (!decoded.ok) {
                        recFailures.push(`Safe execTransaction decoding failed for ${rec.targetKey}: ${decoded.reason}`);
                      } else {
                        if (decoded.operation !== 0) {
                          recFailures.push(
                            `Safe execTransaction operation for ${rec.targetKey} must be CALL (0), received ${decoded.operation}`
                          );
                        }
                        if (decoded.value !== 0n) {
                          recFailures.push(
                            `Safe execTransaction value for ${rec.targetKey} must be 0 wei, received ${decoded.value.toString()}`
                          );
                        }
                        if (!normalizedTargetAddr || decoded.to !== normalizedTargetAddr) {
                          recFailures.push(
                            `Safe execTransaction inner target ${decoded.to} for ${rec.targetKey} mismatches expected ${rec.targetContractAddress}`
                          );
                        }
                        const allowedSafeOp =
                          rec.handoffPhase === 'PHASE_2_ACCEPTANCE' ? 'ACCEPT_ONLY' : 'TRANSFER_OR_ACCEPT';
                        const opCheck = validateGovernanceOperationCalldata(
                          decoded.data,
                          normalizedExpectedGov,
                          allowedSafeOp
                        );
                        if (!opCheck.ok) {
                          recFailures.push(
                            `Safe execTransaction inner calldata invalid for ${rec.targetKey}: ${opCheck.reason}`
                          );
                        } else if (safeLogRes.ok && decoded.operation === 0 && decoded.value === 0n && decoded.to === normalizedTargetAddr) {
                          recSafeExecutionVerified = true;
                        }
                      }
                    }
                  } catch (err: any) {
                    recFailures.push(`reader.getTransaction(${rec.targetKey}) failed: ${err?.message || err}`);
                  }
                }
              } else if (normalizedReceiptTo) {
                recFailures.push(
                  `Receipt.to ${rawReceiptTo} for ${rec.targetKey} mismatches expected target ${rec.targetContractAddress} and expected Safe ${input.expectedGovernanceMultisig}`
                );
              }
            }

            if (logs.length === 0) {
              recFailures.push(`Receipt for ${rec.targetKey} contains no event logs`);
            } else if (normalizedTargetAddr) {
              let sawInitiatedOnly = false;
              let sawMismatchedRecipient = false;
              let matchedValidTransfer = false;
              for (const log of logs) {
                const emitter = typeof log?.address === 'string' ? log.address.trim().toLowerCase() : '';
                if (emitter !== normalizedTargetAddr) {
                  continue;
                }
                const topics = Array.isArray(log?.topics) ? log.topics : [];
                const topic0 = typeof topics[0] === 'string' ? topics[0].toLowerCase() : '';
                if (topic0 === GOVERNANCE_TRANSFER_INITIATED_EVENT_TOPIC) {
                  sawInitiatedOnly = true;
                  continue;
                }
                if (topic0 !== GOVERNANCE_TRANSFERRED_EVENT_TOPIC && topic0 !== OWNERSHIP_TRANSFERRED_EVENT_TOPIC) {
                  continue;
                }
                const recipientTopic = typeof topics[2] === 'string' ? topics[2] : '';
                const match = INDEXED_ADDRESS_TOPIC_REGEX.exec(recipientTopic);
                if (!match) {
                  sawMismatchedRecipient = true;
                  recFailures.push(
                    `Bootstrap handoff transfer event on ${rec.targetKey} has malformed indexed recipient topic`
                  );
                  continue;
                }
                const decodedRecipient = `0x${match[1].toLowerCase()}`;
                recRecipient = decodedRecipient;
                if (normalizedExpectedGov && decodedRecipient !== normalizedExpectedGov) {
                  sawMismatchedRecipient = true;
                  recFailures.push(
                    `Bootstrap handoff event on ${rec.targetKey} (${normalizedTargetAddr}) transferred governance to ${decodedRecipient}, expected ${input.expectedGovernanceMultisig}`
                  );
                } else if (normalizedExpectedGov) {
                  matchedValidTransfer = true;
                }
              }
              recEventVerified = matchedValidTransfer && !sawMismatchedRecipient;
              if (!matchedValidTransfer && !sawMismatchedRecipient) {
                recFailures.push(
                  sawInitiatedOnly
                    ? `Bootstrap handoff receipt for ${rec.targetKey} contains only Phase 1 GovernanceTransferInitiated without completed GovernanceTransferred log`
                    : `Bootstrap handoff receipt for ${rec.targetKey} missing GovernanceTransferred/OwnershipTransferred log from ${normalizedTargetAddr}`
                );
              }
            }

            recConfirmed =
              receipt.status === 1 &&
              Boolean(recObservedTxHash && recObservedTxHash.toLowerCase() === recTxHash.toLowerCase()) &&
              recChainId === Number(input.expectedChainId) &&
              (recExecutionMode !== 'SAFE_EXECUTION' || recSafeExecutionVerified === true);
          }
        } catch (err: any) {
          recFailures.push(`reader.getTransactionReceipt(${rec.targetKey}) failed: ${err?.message || err}`);
        }
      }

      failures.push(...recFailures);
      verifiedHandoffs.push({
        targetKey: rec.targetKey,
        targetContractAddress: normalizedTargetAddr ?? rec.targetContractAddress,
        handoffTxHash: recTxHash ?? rec.handoffTxHash,
        ...(recExecutionMode ? { executionMode: recExecutionMode } : {}),
        ...(recOuterReceiptTo ? { outerReceiptTo: recOuterReceiptTo } : {}),
        ...(recExecutionMode === 'SAFE_EXECUTION' ? { safeExecutionVerified: recSafeExecutionVerified === true && recFailures.length === 0 } : {}),
        receiptConfirmed: recConfirmed && recFailures.length === 0,
        receiptTxHash: recObservedTxHash,
        receiptChainId: recChainId,
        governanceTransferEventVerified: recEventVerified && recFailures.length === 0,
        observedGovernanceRecipient: recRecipient,
        failures: recFailures
      });
    }

    if (!seenKeys.has('treasury')) {
      failures.push('Mandatory bootstrap handoff record for ElisTreasury (treasury) is missing');
    }
    if (!seenKeys.has('feeController')) {
      failures.push('Mandatory bootstrap handoff record for ElisFeeController (feeController) is missing');
    }

    const bothRecordsValid =
      records.length === 2 &&
      seenKeys.has('treasury') &&
      seenKeys.has('feeController') &&
      verifiedHandoffs.length === 2 &&
      verifiedHandoffs.every(
        (v) =>
          v.receiptConfirmed &&
          v.governanceTransferEventVerified &&
          (v.executionMode !== 'SAFE_EXECUTION' || v.safeExecutionVerified === true) &&
          v.failures.length === 0
      );

    receiptConfirmed = bothRecordsValid;
    governanceTransferEventVerified = bothRecordsValid;
    if (bothRecordsValid) {
      receiptChainId = verifiedHandoffs[0].receiptChainId;
      receiptTxHash = txHash ?? verifiedHandoffs[0].receiptTxHash;
      observedGovernanceRecipient = normalizedExpectedGov;
    }

    // Optional distinct Phase 1 initiation evidence verification & phase-ordering enforcement (F-164AU-1 hardened)
    if (Array.isArray(handoff.phase1InitiationTransactions)) {
      const p1Records = handoff.phase1InitiationTransactions;
      const p1Keys = new Set<string>();
      const p1Hashes = new Set<string>();
      if (p1Records.length !== 2) {
        failures.push(`Phase 1 bootstrap initiation records require 2 targets (treasury + feeController), received ${p1Records.length}`);
      }
      for (const p1 of p1Records) {
        if (p1.targetKey !== 'treasury' && p1.targetKey !== 'feeController') {
          failures.push(`Unexpected Phase 1 initiation targetKey "${String(p1.targetKey)}"`);
          continue;
        }
        if (p1Keys.has(p1.targetKey)) {
          failures.push(`Duplicate Phase 1 initiation record for ${p1.targetKey}`);
          continue;
        }
        p1Keys.add(p1.targetKey);
        if (p1.handoffPhase === 'PHASE_2_ACCEPTANCE') {
          failures.push(`Phase 1 initiation record for ${p1.targetKey} cannot declare PHASE_2_ACCEPTANCE`);
        }
        if (p1.executionMode === 'SAFE_EXECUTION') {
          failures.push(`Phase 1 initiation record for ${p1.targetKey} must be DIRECT, not SAFE_EXECUTION`);
        }
        if (p1.chainId !== undefined && Number(p1.chainId) !== Number(input.expectedChainId)) {
          failures.push(`Phase 1 initiation for ${p1.targetKey} chainId ${String(p1.chainId)} mismatches expected ${input.expectedChainId}`);
        }
        if (
          typeof p1.handoffTargetGovernance === 'string' &&
          p1.handoffTargetGovernance.trim() &&
          normalizedExpectedGov &&
          p1.handoffTargetGovernance.trim().toLowerCase() !== normalizedExpectedGov
        ) {
          failures.push(`Phase 1 initiation for ${p1.targetKey} targetGovernance ${p1.handoffTargetGovernance} mismatches ${input.expectedGovernanceMultisig}`);
        }

        let p1TargetLower: string | null = null;
        try {
          validateEvmAddress(p1.targetContractAddress, `phase1InitiationTransactions.${p1.targetKey}.targetContractAddress`);
          p1TargetLower = p1.targetContractAddress.trim().toLowerCase();
        } catch (err: any) {
          failures.push(`Invalid Phase 1 targetContractAddress for ${p1.targetKey}: ${err?.message || err}`);
        }
        const matchingPhase2 = records.find((r) => r.targetKey === p1.targetKey);
        if (p1TargetLower) {
          if (normalizedTargets.length > 0 && !seenTargets.has(p1TargetLower)) {
            failures.push(`Phase 1 targetContractAddress ${p1TargetLower} for ${p1.targetKey} is not in expected targetContractAddresses`);
          }
          if (
            matchingPhase2 &&
            typeof matchingPhase2.targetContractAddress === 'string' &&
            matchingPhase2.targetContractAddress.trim().toLowerCase() !== p1TargetLower
          ) {
            failures.push(
              `Phase 1 targetContractAddress ${p1TargetLower} for ${p1.targetKey} disagrees with Phase 2 target ${matchingPhase2.targetContractAddress}`
            );
          }
        }

        const p1Hash =
          typeof p1.handoffTxHash === 'string' &&
          TX_OR_BYTES32_HASH_REGEX.test(p1.handoffTxHash) &&
          p1.handoffTxHash.toLowerCase() !== ZERO_BYTES32_HEX
            ? p1.handoffTxHash.toLowerCase()
            : null;
        if (!p1Hash) {
          failures.push(`Phase 1 initiation for ${p1.targetKey} missing canonical non-zero handoffTxHash`);
          continue;
        }
        if (p1Hashes.has(p1Hash)) {
          failures.push(`Duplicate Phase 1 initiation handoffTxHash ${p1Hash}`);
        } else {
          p1Hashes.add(p1Hash);
        }
        if (seenHashes.has(p1Hash)) {
          failures.push(`Phase 1 initiation handoffTxHash ${p1Hash} cannot overlap Phase 2 handoffTransactions`);
        }

        if (!reader || typeof reader.getTransactionReceipt !== 'function') {
          failures.push(`reader.getTransactionReceipt is required to verify Phase 1 initiation (${p1.targetKey})`);
          continue;
        }
        let p1Receipt: OnChainManifestReceipt | null = null;
        try {
          p1Receipt = await reader.getTransactionReceipt(p1Hash);
        } catch (err: any) {
          failures.push(`reader.getTransactionReceipt(phase1:${p1.targetKey}) failed: ${err?.message || err}`);
          continue;
        }
        if (!p1Receipt || p1Receipt.status !== 1) {
          failures.push(`Phase 1 initiation receipt invalid or reverted for ${p1.targetKey} (${p1Hash})`);
          continue;
        }

        const rawP1Hash = p1Receipt.transactionHash ?? p1Receipt.hash;
        if (typeof rawP1Hash !== 'string' || !TX_OR_BYTES32_HASH_REGEX.test(rawP1Hash)) {
          failures.push(`Phase 1 receipt for ${p1.targetKey} missing valid transactionHash`);
        } else {
          const p1RecHashLower = rawP1Hash.toLowerCase();
          if (p1RecHashLower !== p1Hash) {
            failures.push(`Phase 1 receipt transactionHash ${rawP1Hash} mismatches declared ${p1Hash}`);
          }
          if (safeReceiptHashes.has(p1RecHashLower)) {
            failures.push(`Duplicate Phase 1 receipt transactionHash ${rawP1Hash}`);
          } else {
            safeReceiptHashes.add(p1RecHashLower);
          }
        }

        if (p1Receipt.chainId !== undefined && p1Receipt.chainId !== null) {
          const parsedP1Chain = Number(p1Receipt.chainId);
          if (!Number.isSafeInteger(parsedP1Chain) || parsedP1Chain <= 0 || parsedP1Chain !== Number(input.expectedChainId)) {
            failures.push(`Phase 1 receipt chainId ${String(p1Receipt.chainId)} mismatches expected ${input.expectedChainId}`);
          }
        } else if (input.requireExplicitReceiptChainId === true) {
          failures.push(`Phase 1 receipt for ${p1.targetKey} omitted required explicit receipt.chainId`);
        }

        if (
          typeof p1.handoffBlockNumber === 'number' &&
          typeof p1Receipt.blockNumber === 'number' &&
          p1Receipt.blockNumber !== p1.handoffBlockNumber
        ) {
          failures.push(
            `Phase 1 receipt blockNumber ${p1Receipt.blockNumber} mismatches declared handoffBlockNumber ${p1.handoffBlockNumber}`
          );
        }

        const authoritativeP1Block =
          typeof p1Receipt.blockNumber === 'number' && Number.isInteger(p1Receipt.blockNumber) && p1Receipt.blockNumber > 0
            ? p1Receipt.blockNumber
            : null;
        const authoritativeP2Block =
          phase2ReceiptBlocks.get(p1.targetKey) ??
          (typeof matchingPhase2?.handoffBlockNumber === 'number' ? matchingPhase2.handoffBlockNumber : null);
        if (authoritativeP1Block !== null && authoritativeP2Block !== null && authoritativeP1Block > authoritativeP2Block) {
          failures.push(
            `Reordered handoff phases for ${p1.targetKey}: Phase 1 receipt block ${authoritativeP1Block} > Phase 2 block ${authoritativeP2Block}`
          );
        } else if (
          matchingPhase2 &&
          typeof p1.handoffBlockNumber === 'number' &&
          typeof matchingPhase2.handoffBlockNumber === 'number' &&
          p1.handoffBlockNumber > matchingPhase2.handoffBlockNumber
        ) {
          failures.push(
            `Reordered handoff phases for ${p1.targetKey}: Phase 1 declared block ${p1.handoffBlockNumber} > Phase 2 block ${matchingPhase2.handoffBlockNumber}`
          );
        }

        const rawP1To = typeof p1Receipt.to === 'string' ? p1Receipt.to.trim() : '';
        if (!rawP1To || !p1TargetLower || rawP1To.toLowerCase() !== p1TargetLower) {
          failures.push(`Phase 1 initiation receipt.to (${rawP1To || 'empty'}) must equal direct target ${p1TargetLower || 'invalid'}`);
        }

        if (p1TargetLower) {
          const p1TxErrs = await verifyDirectTransactionConsistency({
            reader,
            txHash: p1Hash,
            expectedTargetLower: p1TargetLower,
            expectedChainId: Number(input.expectedChainId),
            expectedGovLower: normalizedExpectedGov,
            receiptBlockNumber: p1Receipt.blockNumber,
            allowedOp: 'TRANSFER_ONLY',
            requireReaderMethod: true,
            requireCalldata: true,
            label: `phase1:${p1.targetKey}`
          });
          failures.push(...p1TxErrs);
        }

        const p1Logs = Array.isArray(p1Receipt.logs) ? p1Receipt.logs : [];
        const hasInitiated = p1TargetLower && p1Logs.some((log) => {
          const em = typeof log?.address === 'string' ? log.address.trim().toLowerCase() : '';
          const tp = Array.isArray(log?.topics) ? log.topics : [];
          const t0 = typeof tp[0] === 'string' ? tp[0].toLowerCase() : '';
          const m = INDEXED_ADDRESS_TOPIC_REGEX.exec(typeof tp[2] === 'string' ? tp[2] : '');
          return (
            tp.length === 3 &&
            em === p1TargetLower &&
            t0 === GOVERNANCE_TRANSFER_INITIATED_EVENT_TOPIC &&
            Boolean(m && `0x${m[1].toLowerCase()}` === normalizedExpectedGov)
          );
        });
        if (!hasInitiated) {
          failures.push(`Phase 1 initiation receipt for ${p1.targetKey} missing valid GovernanceTransferInitiated event to ${input.expectedGovernanceMultisig}`);
        }
      }
      if (!p1Keys.has('treasury') || !p1Keys.has('feeController')) {
        failures.push('Phase 1 initiation records must cover both treasury and feeController');
      }
    }
  } else if (!txHash) {
    // Missing/invalid txHash already recorded above
  } else if (!reader || typeof reader.getTransactionReceipt !== 'function') {
    failures.push('reader.getTransactionReceipt is required to verify bootstrap handoff receipt');
  } else {
    try {
      const receipt = await reader.getTransactionReceipt(txHash);
      if (!receipt || typeof receipt !== 'object') {
        failures.push(`No transaction receipt found for bootstrap handoff tx ${txHash}`);
      } else {
        const rawReceiptHash = receipt.transactionHash ?? receipt.hash;
        if (typeof rawReceiptHash !== 'string' || !TX_OR_BYTES32_HASH_REGEX.test(rawReceiptHash)) {
          failures.push(`Bootstrap handoff receipt missing valid transactionHash for ${txHash}`);
        } else {
          receiptTxHash = rawReceiptHash;
          if (rawReceiptHash.toLowerCase() !== txHash.toLowerCase()) {
            failures.push(`Receipt transactionHash ${rawReceiptHash} mismatches declared handoffTxHash ${txHash}`);
          }
        }

        if (receipt.status !== 1) {
          failures.push(`Bootstrap handoff receipt status must equal 1, received ${String(receipt.status)}`);
        }

        if (receipt.chainId !== undefined && receipt.chainId !== null) {
          const parsedReceiptChain = Number(receipt.chainId);
          if (!Number.isSafeInteger(parsedReceiptChain) || parsedReceiptChain <= 0) {
            failures.push(`Bootstrap handoff receipt has invalid chainId ${String(receipt.chainId)}`);
          } else {
            receiptChainId = parsedReceiptChain;
            if (parsedReceiptChain !== Number(input.expectedChainId)) {
              failures.push(`Bootstrap handoff receipt chainId ${parsedReceiptChain} mismatches expected ${input.expectedChainId}`);
            }
          }
        } else if (input.requireExplicitReceiptChainId === true) {
          failures.push('Bootstrap handoff receipt omitted required explicit receipt.chainId');
        } else if (chainIdVerified && observedChainIdValue !== null) {
          receiptChainId = observedChainIdValue;
        }

        if (
          handoff.handoffBlockNumber !== undefined &&
          handoff.handoffBlockNumber !== null &&
          receipt.blockNumber !== handoff.handoffBlockNumber
        ) {
          failures.push(`Bootstrap handoff receipt blockNumber ${String(receipt.blockNumber)} mismatches expected ${handoff.handoffBlockNumber}`);
        }

        const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
        let singleTxSafeVerified = true;
        let singleSafeInnerTarget: string | null = null;
        let singleDirectTarget: string | null = null;
        const rawSingleReceiptTo = typeof receipt.to === 'string' ? receipt.to.trim() : '';
        if (rawSingleReceiptTo.length === 0) {
          failures.push(`Bootstrap handoff receipt.to is missing or empty for tx ${txHash}`);
        } else {
          let singleToLower: string | null = null;
          try {
            validateEvmAddress(rawSingleReceiptTo, 'receipt.to');
            singleToLower = rawSingleReceiptTo.toLowerCase();
          } catch {
            failures.push(`Malformed receipt.to "${rawSingleReceiptTo}" on bootstrap handoff receipt`);
          }
          if (singleToLower) {
            if (normalizedExpectedGov && singleToLower === normalizedExpectedGov) {
              singleTxSafeVerified = false;
              const safeLogRes = inspectSafeExecutionLogs(logs, normalizedExpectedGov);
              if (!safeLogRes.ok) {
                failures.push(`Safe handoff receipt validation failed: ${safeLogRes.reason}`);
              }
              if (typeof reader.getTransaction !== 'function') {
                failures.push(
                  `Missing Safe execution evidence: reader.getTransaction is required when receipt.to is Safe ${normalizedExpectedGov}`
                );
              } else {
                const tx = await reader.getTransaction(txHash);
                if (!tx || typeof tx !== 'object') {
                  failures.push(`Missing Safe transaction payload for ${txHash}`);
                } else {
                  if (typeof tx.hash === 'string' && tx.hash.toLowerCase() !== txHash.toLowerCase()) {
                    failures.push(`Safe transaction hash ${tx.hash} mismatches ${txHash}`);
                  }
                  if (typeof tx.to !== 'string' || tx.to.trim().toLowerCase() !== normalizedExpectedGov) {
                    failures.push(`Safe transaction.to ${String(tx.to)} mismatches expected Safe ${normalizedExpectedGov}`);
                  }
                  if (tx.chainId !== undefined && tx.chainId !== null && Number(tx.chainId) !== Number(input.expectedChainId)) {
                    failures.push(`Safe transaction chainId ${String(tx.chainId)} mismatches expected ${input.expectedChainId}`);
                  }
                  if (
                    tx.blockNumber !== undefined &&
                    tx.blockNumber !== null &&
                    typeof receipt.blockNumber === 'number' &&
                    Number(tx.blockNumber) !== receipt.blockNumber
                  ) {
                    failures.push(`Safe transaction blockNumber ${String(tx.blockNumber)} mismatches receipt blockNumber ${receipt.blockNumber}`);
                  }
                  const decoded = decodeSafeExecTransactionCalldata(tx.data ?? tx.input);
                  if (!decoded.ok) {
                    failures.push(`Safe execTransaction decoding failed: ${decoded.reason}`);
                  } else {
                    if (decoded.operation !== 0) {
                      failures.push(`Safe execTransaction operation must be CALL (0), received ${decoded.operation}`);
                    }
                    if (decoded.value !== 0n) {
                      failures.push(`Safe execTransaction value must be 0 wei, received ${decoded.value.toString()}`);
                    }
                    if (!seenTargets.has(decoded.to)) {
                      failures.push(
                        `Safe execTransaction inner target ${decoded.to} is not in expected targetContractAddresses`
                      );
                    }
                    // F-164AU-2: Single-target Safe CALL cannot certify multiple governed contracts simultaneously
                    if (normalizedTargets.length > 1) {
                      failures.push(
                        `Single Safe execTransaction CALL to ${decoded.to} cannot certify ${normalizedTargets.length} distinct contracts; use per-target handoffTransactions`
                      );
                    }
                    const opCheck = validateGovernanceOperationCalldata(
                      decoded.data,
                      normalizedExpectedGov,
                      'TRANSFER_OR_ACCEPT'
                    );
                    if (!opCheck.ok) {
                      failures.push(`Safe execTransaction inner calldata invalid: ${opCheck.reason}`);
                    } else if (
                      safeLogRes.ok &&
                      decoded.operation === 0 &&
                      decoded.value === 0n &&
                      seenTargets.has(decoded.to) &&
                      normalizedTargets.length === 1
                    ) {
                      singleSafeInnerTarget = decoded.to;
                      singleTxSafeVerified = true;
                    }
                  }
                }
              }
            } else if (!seenTargets.has(singleToLower)) {
              failures.push(
                `Bootstrap handoff receipt.to ${rawSingleReceiptTo} mismatches expected target contracts and Safe ${input.expectedGovernanceMultisig}`
              );
            } else {
              // F-164AY-1 & F-164AU-3: Legacy single-tx DIRECT branch cannot certify >1 contract and enforces mandatory tx + calldata binding
              if (normalizedTargets.length !== 1) {
                failures.push(
                  `Single DIRECT handoff transaction to ${singleToLower} cannot certify ${normalizedTargets.length} distinct contracts; use per-target handoffTransactions`
                );
              } else {
                singleDirectTarget = singleToLower;
              }
              if (hasAnySafeExecutionFailureLog(logs, normalizedExpectedGov)) {
                failures.push('Safe ExecutionFailure event emitted in direct bootstrap handoff receipt');
              }
              const singleDirectErrs = await verifyDirectTransactionConsistency({
                reader,
                txHash,
                expectedTargetLower: singleToLower,
                expectedChainId: Number(input.expectedChainId),
                expectedGovLower: normalizedExpectedGov,
                receiptBlockNumber: receipt.blockNumber,
                allowedOp: 'TRANSFER_OR_ACCEPT',
                requireReaderMethod: true,
                requireCalldata: true,
                label: 'single-direct'
              });
              failures.push(...singleDirectErrs);
            }
          }
        }

        if (logs.length === 0) {
          failures.push('Bootstrap handoff receipt contains no event logs verifying governance transfer');
        } else {
          const singleExpectedTarget = singleSafeInnerTarget ?? singleDirectTarget;
          const lastRecipientByEmitter = new Map<string, string>();
          let mismatchedSingleTransfer = false;
          for (const log of logs) {
            const topics = Array.isArray(log?.topics) ? log.topics : [];
            const topic0 = typeof topics[0] === 'string' ? topics[0].toLowerCase() : '';
            if (topic0 !== GOVERNANCE_TRANSFERRED_EVENT_TOPIC && topic0 !== OWNERSHIP_TRANSFERRED_EVENT_TOPIC) {
              continue;
            }
            const emitter = typeof log?.address === 'string' ? log.address.trim().toLowerCase() : '';
            if (singleExpectedTarget) {
              if (!emitter || emitter !== singleExpectedTarget) {
                mismatchedSingleTransfer = true;
                failures.push(
                  `Single ${singleSafeInnerTarget ? 'Safe CALL' : 'DIRECT transaction'} targeted ${singleExpectedTarget} but receipt contains governance transfer event from unrelated/foreign target ${emitter || 'unknown'}`
                );
                continue;
              }
            } else if (!emitter || !seenTargets.has(emitter)) {
              mismatchedSingleTransfer = true;
              failures.push(
                `Single-tx bootstrap handoff receipt contains governance transfer event from unrelated/foreign target ${emitter || 'unknown'}`
              );
              continue;
            }
            const recipientTopic = typeof topics[2] === 'string' ? topics[2] : '';
            const match = INDEXED_ADDRESS_TOPIC_REGEX.exec(recipientTopic);
            if (!match) {
              mismatchedSingleTransfer = true;
              failures.push(`Bootstrap handoff event on ${emitter} has malformed indexed recipient topic`);
              continue;
            }
            const decodedRecipient = `0x${match[1].toLowerCase()}`;
            observedGovernanceRecipient = decodedRecipient;
            const prevRecipient = lastRecipientByEmitter.get(emitter);
            if (prevRecipient && prevRecipient !== decodedRecipient) {
              mismatchedSingleTransfer = true;
              failures.push(
                `Bootstrap handoff receipt contains conflicting governance transfer events on ${emitter} (${prevRecipient} vs ${decodedRecipient})`
              );
            }
            lastRecipientByEmitter.set(emitter, decodedRecipient);
            if (normalizedExpectedGov && decodedRecipient !== normalizedExpectedGov) {
              mismatchedSingleTransfer = true;
              failures.push(
                `Bootstrap handoff event on ${emitter} transferred governance to ${decodedRecipient}, expected ${input.expectedGovernanceMultisig}`
              );
            }
          }

          if (lastRecipientByEmitter.size === 0) {
            failures.push('Bootstrap handoff receipt missing GovernanceTransferred/OwnershipTransferred log from target contract');
          } else {
            if (input.requireAllTargetsTransferred === true) {
              for (const expectedTarget of normalizedTargets) {
                if (!lastRecipientByEmitter.has(expectedTarget)) {
                  failures.push(
                    `Bootstrap handoff receipt missing GovernanceTransferred/OwnershipTransferred log for mandatory target ${expectedTarget}`
                  );
                }
              }
            }
            const mismatchedEntries = Array.from(lastRecipientByEmitter.entries()).filter(
              ([, recipient]) => !normalizedExpectedGov || recipient !== normalizedExpectedGov
            );
            if (mismatchedEntries.length > 0) {
              const [badEmitter, badRecipient] = mismatchedEntries[0];
              observedGovernanceRecipient = badRecipient;
              failures.push(
                `Bootstrap handoff event on ${badEmitter} transferred governance to ${badRecipient}, expected ${input.expectedGovernanceMultisig}`
              );
            } else if (
              !mismatchedSingleTransfer &&
              normalizedExpectedGov &&
              (input.requireAllTargetsTransferred !== true ||
                normalizedTargets.every((t) => lastRecipientByEmitter.get(t) === normalizedExpectedGov))
            ) {
              observedGovernanceRecipient = normalizedExpectedGov;
              governanceTransferEventVerified = true;
            }
          }
        }

        receiptConfirmed =
          receipt.status === 1 &&
          singleTxSafeVerified &&
          Boolean(receiptTxHash && receiptTxHash.toLowerCase() === txHash.toLowerCase()) &&
          receiptChainId === Number(input.expectedChainId);
      }
    } catch (err: any) {
      failures.push(`reader.getTransactionReceipt failed: ${err?.message || err}`);
    }
  }

  const observedGovernanceOwners: Record<string, string | null> = {};
  const verifiedContracts: string[] = [];
  let governanceOwnerVerified = false;
  if (normalizedTargets.length > 0) {
    if (!reader || typeof reader.getGovernanceOwner !== 'function') {
      failures.push('reader.getGovernanceOwner is required to verify post-handoff on-chain ownership');
    } else {
      let allMatched = true;
      for (const addr of normalizedTargets) {
        try {
          const observedOwner = await reader.getGovernanceOwner(addr);
          observedGovernanceOwners[addr] = observedOwner;
          if (
            typeof observedOwner === 'string' &&
            normalizedExpectedGov &&
            observedOwner.trim().toLowerCase() === normalizedExpectedGov
          ) {
            verifiedContracts.push(addr);
          } else {
            allMatched = false;
            failures.push(`Post-handoff on-chain owner at ${addr} is ${String(observedOwner)}, expected ${input.expectedGovernanceMultisig}`);
          }
        } catch (err: any) {
          observedGovernanceOwners[addr] = null;
          allMatched = false;
          failures.push(`reader.getGovernanceOwner(${addr}) failed: ${err?.message || err}`);
        }
      }
      governanceOwnerVerified = allMatched && verifiedContracts.length === normalizedTargets.length;
    }
  }

  const verified =
    failures.length === 0 &&
    chainIdVerified &&
    receiptConfirmed &&
    governanceTransferEventVerified &&
    governanceOwnerVerified;

  return {
    provenance: 'ON_CHAIN_RPC_VERIFIED',
    verified,
    chainIdVerified,
    observedChainId: observedChainIdValue,
    handoffTxHash: useMultiRecordVerification ? (verifiedHandoffs[0]?.handoffTxHash ?? null) : txHash,
    receiptConfirmed,
    receiptChainId,
    receiptTxHash: useMultiRecordVerification ? (verifiedHandoffs[0]?.receiptTxHash ?? null) : receiptTxHash,
    governanceTransferEventVerified,
    observedGovernanceRecipient,
    verifiedContracts,
    governanceOwnerVerified,
    observedGovernanceOwners,
    ...(useMultiRecordVerification ? { verifiedHandoffs } : {}),
    checkedAtIso: new Date().toISOString(),
    failures
  };
}

/**
 * Validates governance multisig, emergency pause guardian, optional bootstrap deployer,
 * and bootstrap ownership handoff. Enforces strict non-Anvil, non-zero, and distinct
 * governance vs guardian identities for non-LOCAL environments.
 */
export function validateGovernanceAndDeployerConfig(
  input: GovernanceDeployerValidationInput
): GovernanceDeployerValidationResult {
  const violations: ManifestValidationViolation[] = [];
  const isLocal = input.environment === 'LOCAL' && input.chainId === 31337;

  const checkAddress = (
    value: string | null | undefined,
    field: string,
    missingCode: string,
    invalidCode: string,
    anvilCode: string,
    required: boolean
  ): string | null => {
    if (typeof value !== 'string' || value.trim().length === 0) {
      if (required) {
        violations.push({
          code: missingCode,
          field,
          message: `${field} is required and cannot be empty`
        });
      }
      return null;
    }
    const trimmed = value.trim();
    try {
      validateEvmAddress(trimmed, field);
    } catch (err: any) {
      violations.push({
        code: invalidCode,
        field,
        message: err?.message || `Invalid EVM address for ${field}`
      });
      return null;
    }
    if (!isLocal && isAnvilDevelopmentAddress(trimmed)) {
      violations.push({
        code: anvilCode,
        field,
        message: `${field} uses prohibited Anvil/Hardhat development address ${trimmed} in ${input.environment} (${input.chainId})`
      });
      return null;
    }
    return trimmed.toLowerCase();
  };

  const govLower = checkAddress(
    input.governanceMultisig,
    'governanceMultisig',
    'MISSING_GOVERNANCE_MULTISIG',
    'INVALID_GOVERNANCE_ADDRESS',
    'ANVIL_GOVERNANCE_PROHIBITED',
    true
  );

  const guardianLower = checkAddress(
    input.emergencyGuardian,
    'emergencyGuardian',
    'MISSING_EMERGENCY_GUARDIAN',
    'INVALID_GUARDIAN_ADDRESS',
    'ANVIL_GUARDIAN_PROHIBITED',
    true
  );

  if (govLower && guardianLower && govLower === guardianLower) {
    violations.push({
      code: 'DUPLICATE_GOVERNANCE_AND_GUARDIAN',
      field: 'emergencyGuardian',
      message: 'EMERGENCY_GUARDIAN must not equal GOVERNANCE_MULTISIG; dual-role concentration is prohibited'
    });
  }

  let deployerLower: string | null = null;
  if (input.deployerAddress !== undefined || input.requireDeployerAddress === true) {
    deployerLower = checkAddress(
      input.deployerAddress,
      'deployerAddress',
      'MISSING_DEPLOYER_ADDRESS',
      'INVALID_DEPLOYER_ADDRESS',
      'ANVIL_DEPLOYER_PROHIBITED',
      true
    );
  }

  if (input.treasuryAddress !== undefined && input.treasuryAddress !== null) {
    checkAddress(
      input.treasuryAddress,
      'treasuryAddress',
      'MISSING_TREASURY_ADDRESS',
      'INVALID_TREASURY_ADDRESS',
      'ANVIL_TREASURY_PROHIBITED',
      false
    );
  }

  const requireHandoff = input.requireBootstrapHandoffVerification !== false;
  if (requireHandoff && deployerLower && govLower && deployerLower !== govLower) {
    const handoff = input.bootstrapHandoff;
    if (!handoff || handoff.handoffStatus !== 'VERIFIED') {
      violations.push({
        code: 'BOOTSTRAP_HANDOFF_UNVERIFIED',
        field: 'bootstrapHandoff.handoffStatus',
        message: 'Bootstrap deployer differs from GOVERNANCE_MULTISIG and requires VERIFIED ownership handoff'
      });
    } else {
      if (!handoff.bootstrapDeployer || handoff.bootstrapDeployer.toLowerCase() !== deployerLower) {
        violations.push({
          code: 'BOOTSTRAP_HANDOFF_MISMATCH',
          field: 'bootstrapHandoff.bootstrapDeployer',
          message: 'bootstrapHandoff.bootstrapDeployer must match deployerAddress'
        });
      }
      if (!handoff.handoffTargetGovernance || handoff.handoffTargetGovernance.toLowerCase() !== govLower) {
        violations.push({
          code: 'BOOTSTRAP_HANDOFF_MISMATCH',
          field: 'bootstrapHandoff.handoffTargetGovernance',
          message: 'bootstrapHandoff.handoffTargetGovernance must match governanceMultisig'
        });
      }
      if (input.requireMultiTxHandoff === true && !Array.isArray(handoff.handoffTransactions)) {
        violations.push({
          code: 'BOOTSTRAP_HANDOFF_MULTI_TX_REQUIRED',
          field: 'bootstrapHandoff.handoffTransactions',
          message: 'Strict governance verification requires structured handoffTransactions covering both treasury and feeController targets'
        });
      } else if (Array.isArray(handoff.handoffTransactions)) {
        if (handoff.handoffTransactions.length !== 2) {
          violations.push({
            code: 'BOOTSTRAP_HANDOFF_INCOMPLETE',
            field: 'bootstrapHandoff.handoffTransactions',
            message: `Multi-tx bootstrap handoff requires exactly 2 target records (treasury + feeController), received ${handoff.handoffTransactions.length}`
          });
        } else {
          const seenKeys = new Set<string>();
          const seenHashes = new Set<string>();
          for (const rec of handoff.handoffTransactions) {
            if (rec.targetKey !== 'treasury' && rec.targetKey !== 'feeController') {
              violations.push({
                code: 'BOOTSTRAP_HANDOFF_INVALID_TARGET',
                field: 'bootstrapHandoff.handoffTransactions',
                message: `Invalid handoffTransactions targetKey "${String(rec.targetKey)}"`
              });
            } else {
              seenKeys.add(rec.targetKey);
            }
            if (
              typeof rec.handoffTxHash !== 'string' ||
              !TX_OR_BYTES32_HASH_REGEX.test(rec.handoffTxHash) ||
              rec.handoffTxHash.toLowerCase() === ZERO_BYTES32_HEX
            ) {
              violations.push({
                code: 'MISSING_OR_INVALID_HANDOFF_TX_HASH',
                field: `bootstrapHandoff.handoffTransactions.${String(rec.targetKey)}.handoffTxHash`,
                message: `Bootstrap handoff for ${String(rec.targetKey)} requires a canonical non-zero 64-hex handoffTxHash`
              });
            } else if (seenHashes.has(rec.handoffTxHash.toLowerCase())) {
              violations.push({
                code: 'BOOTSTRAP_HANDOFF_DUPLICATE_TX_HASH',
                field: 'bootstrapHandoff.handoffTransactions',
                message: `Duplicate handoffTxHash ${rec.handoffTxHash} across distinct bootstrap handoff targets`
              });
            } else {
              seenHashes.add(rec.handoffTxHash.toLowerCase());
            }
          }
          if (!seenKeys.has('treasury') || !seenKeys.has('feeController')) {
            violations.push({
              code: 'BOOTSTRAP_HANDOFF_INCOMPLETE',
              field: 'bootstrapHandoff.handoffTransactions',
              message: 'Multi-tx bootstrap handoff must include both treasury and feeController targets'
            });
          }
          if (Array.isArray(handoff.phase1InitiationTransactions)) {
            if (handoff.phase1InitiationTransactions.length !== 2) {
              violations.push({
                code: 'BOOTSTRAP_HANDOFF_INCOMPLETE',
                field: 'bootstrapHandoff.phase1InitiationTransactions',
                message: `Phase 1 initiation records require 2 targets (treasury + feeController), received ${handoff.phase1InitiationTransactions.length}`
              });
            } else {
              const p1Keys = new Set<string>();
              const p1Hashes = new Set<string>();
              for (const p1 of handoff.phase1InitiationTransactions) {
                if (p1.targetKey !== 'treasury' && p1.targetKey !== 'feeController') {
                  violations.push({
                    code: 'BOOTSTRAP_HANDOFF_INVALID_TARGET',
                    field: 'bootstrapHandoff.phase1InitiationTransactions',
                    message: `Invalid phase1InitiationTransactions targetKey "${String(p1.targetKey)}"`
                  });
                } else {
                  p1Keys.add(p1.targetKey);
                }
                const p1HashLower = typeof p1.handoffTxHash === 'string' ? p1.handoffTxHash.toLowerCase() : '';
                if (!TX_OR_BYTES32_HASH_REGEX.test(p1HashLower) || p1HashLower === ZERO_BYTES32_HEX) {
                  violations.push({
                    code: 'MISSING_OR_INVALID_HANDOFF_TX_HASH',
                    field: `bootstrapHandoff.phase1InitiationTransactions.${String(p1.targetKey)}.handoffTxHash`,
                    message: `Phase 1 initiation for ${String(p1.targetKey)} requires canonical non-zero 64-hex handoffTxHash`
                  });
                } else if (p1Hashes.has(p1HashLower) || seenHashes.has(p1HashLower)) {
                  violations.push({
                    code: 'BOOTSTRAP_HANDOFF_DUPLICATE_TX_HASH',
                    field: 'bootstrapHandoff.phase1InitiationTransactions',
                    message: `Phase 1 initiation txHash ${p1.handoffTxHash} overlaps another Phase 1 or Phase 2 handoff record`
                  });
                } else {
                  p1Hashes.add(p1HashLower);
                }
              }
              if (!p1Keys.has('treasury') || !p1Keys.has('feeController')) {
                violations.push({
                  code: 'BOOTSTRAP_HANDOFF_INCOMPLETE',
                  field: 'bootstrapHandoff.phase1InitiationTransactions',
                  message: 'Phase 1 initiation records must include both treasury and feeController targets'
                });
              }
            }
          }
        }
      } else if (
        typeof handoff.handoffTxHash !== 'string' ||
        !TX_OR_BYTES32_HASH_REGEX.test(handoff.handoffTxHash) ||
        handoff.handoffTxHash.toLowerCase() === ZERO_BYTES32_HEX
      ) {
        violations.push({
          code: 'MISSING_OR_INVALID_HANDOFF_TX_HASH',
          field: 'bootstrapHandoff.handoffTxHash',
          message: 'VERIFIED bootstrap handoff requires a canonical non-zero 64-hex handoffTxHash'
        });
      }
      if (handoff.handoffReceiptVerified !== true) {
        violations.push({
          code: 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID',
          field: 'bootstrapHandoff.handoffReceiptVerified',
          message: 'VERIFIED bootstrap handoff requires explicit handoffReceiptVerified=true (omitted/undefined/false values fail closed)'
        });
      }

      const handoffEv = input.onChainHandoffEvidence;
      if (!handoffEv || typeof handoffEv !== 'object') {
        violations.push({
          code: 'MISSING_ONCHAIN_HANDOFF_EVIDENCE',
          field: 'onChainHandoffEvidence',
          message: 'VERIFIED bootstrap handoff requires independently verified ON_CHAIN_RPC_VERIFIED receipt & ownership evidence'
        });
      } else {
        if (handoffEv.provenance !== 'ON_CHAIN_RPC_VERIFIED') {
          violations.push({
            code: 'UNTRUSTED_EVIDENCE_PROVENANCE',
            field: 'onChainHandoffEvidence.provenance',
            message: `Expected onChainHandoffEvidence provenance ON_CHAIN_RPC_VERIFIED, received "${String(handoffEv.provenance)}"`
          });
        }
        if (handoffEv.verified !== true) {
          violations.push({
            code: 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID',
            field: 'onChainHandoffEvidence.verified',
            message: 'Independently verified onChainHandoffEvidence must confirm verified=true'
          });
        }
        if (Array.isArray(handoffEv.failures) && handoffEv.failures.length > 0) {
          violations.push({
            code: 'ONCHAIN_EVIDENCE_CONTAINS_FAILURES',
            field: 'onChainHandoffEvidence.failures',
            message: `Bootstrap handoff RPC evidence contains ${handoffEv.failures.length} failure(s): ${handoffEv.failures[0]}`
          });
        }
        if (handoffEv.chainIdVerified !== true) {
          violations.push({
            code: 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
            field: 'onChainHandoffEvidence.chainIdVerified',
            message: 'Bootstrap handoff RPC evidence must confirm chainIdVerified=true'
          });
        }
        if (
          typeof handoffEv.observedChainId !== 'number' ||
          !Number.isSafeInteger(handoffEv.observedChainId) ||
          handoffEv.observedChainId <= 0 ||
          handoffEv.observedChainId !== Number(input.chainId)
        ) {
          violations.push({
            code: typeof handoffEv.observedChainId === 'number' && handoffEv.observedChainId > 0
              ? 'ONCHAIN_CHAIN_ID_MISMATCH'
              : 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
            field: 'onChainHandoffEvidence.observedChainId',
            message: `Bootstrap handoff RPC observedChainId ${String(handoffEv.observedChainId)} does not match expected chainId ${input.chainId}`
          });
        }
        if (
          typeof handoffEv.receiptChainId !== 'number' ||
          !Number.isSafeInteger(handoffEv.receiptChainId) ||
          handoffEv.receiptChainId <= 0 ||
          handoffEv.receiptChainId !== Number(input.chainId)
        ) {
          violations.push({
            code: typeof handoffEv.receiptChainId === 'number' && handoffEv.receiptChainId > 0
              ? 'ONCHAIN_CHAIN_ID_MISMATCH'
              : 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
            field: 'onChainHandoffEvidence.receiptChainId',
            message: `Bootstrap handoff receiptChainId ${String(handoffEv.receiptChainId)} does not match expected chainId ${input.chainId}`
          });
        }
        if (handoffEv.receiptConfirmed !== true) {
          violations.push({
            code: 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID',
            field: 'onChainHandoffEvidence.receiptConfirmed',
            message: 'Bootstrap handoff transaction receipt confirmation must equal true (status === 1)'
          });
        }
        if (
          !Array.isArray(handoff.handoffTransactions) &&
          typeof handoff.handoffTxHash === 'string' &&
          (typeof handoffEv.receiptTxHash !== 'string' ||
            handoffEv.receiptTxHash.toLowerCase() !== handoff.handoffTxHash.toLowerCase() ||
            (typeof handoffEv.handoffTxHash === 'string' &&
              handoffEv.handoffTxHash.toLowerCase() !== handoff.handoffTxHash.toLowerCase()))
        ) {
          violations.push({
            code: 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID',
            field: 'onChainHandoffEvidence.receiptTxHash',
            message: `Bootstrap handoff receiptTxHash ${String(handoffEv.receiptTxHash)} does not match handoffTxHash ${handoff.handoffTxHash}`
          });
        }
        if (input.requireMultiTxHandoff === true && !Array.isArray(handoff.handoffTransactions)) {
        violations.push({
          code: 'BOOTSTRAP_HANDOFF_MULTI_TX_REQUIRED',
          field: 'bootstrapHandoff.handoffTransactions',
          message: 'Strict governance verification requires structured handoffTransactions covering both treasury and feeController targets'
        });
      } else if (Array.isArray(handoff.handoffTransactions)) {
          const evList = Array.isArray(handoffEv.verifiedHandoffs) ? handoffEv.verifiedHandoffs : [];
          if (handoff.handoffTransactions.length !== 2 || evList.length !== 2) {
            violations.push({
              code: 'BOOTSTRAP_HANDOFF_INCOMPLETE',
              field: 'onChainHandoffEvidence.verifiedHandoffs',
              message: `Multi-tx bootstrap handoff requires exactly 2 verified records (ElisTreasury + ElisFeeController), received ${evList.length}`
            });
          } else {
            for (const expectedKey of ['treasury', 'feeController'] as const) {
              const declared = handoff.handoffTransactions.find((r) => r.targetKey === expectedKey);
              const verifiedRec = evList.find((r) => r.targetKey === expectedKey);
              if (
                !declared ||
                !verifiedRec ||
                !verifiedRec.receiptConfirmed ||
                !verifiedRec.governanceTransferEventVerified ||
                (Array.isArray(verifiedRec.failures) && verifiedRec.failures.length > 0) ||
                verifiedRec.handoffTxHash.toLowerCase() !== declared.handoffTxHash.toLowerCase() ||
                verifiedRec.targetContractAddress.toLowerCase() !== declared.targetContractAddress.toLowerCase() ||
                (verifiedRec.receiptTxHash ?? '').toLowerCase() !== declared.handoffTxHash.toLowerCase() ||
                verifiedRec.receiptChainId !== Number(input.chainId) ||
                (verifiedRec.observedGovernanceRecipient ?? '').toLowerCase() !== govLower ||
                ((declared.executionMode === 'SAFE_EXECUTION' || verifiedRec.executionMode === 'SAFE_EXECUTION') &&
                  verifiedRec.safeExecutionVerified !== true) ||
                (declared.executionMode && verifiedRec.executionMode && declared.executionMode !== verifiedRec.executionMode)
              ) {
                violations.push({
                  code: 'BOOTSTRAP_HANDOFF_RECEIPT_INVALID',
                  field: `onChainHandoffEvidence.verifiedHandoffs.${expectedKey}`,
                  message: `Verified on-chain handoff record missing or invalid for mandatory target "${expectedKey}"`
                });
              }
            }
          }
        }
        if (
          handoffEv.governanceTransferEventVerified !== true ||
          typeof handoffEv.observedGovernanceRecipient !== 'string' ||
          handoffEv.observedGovernanceRecipient.trim().toLowerCase() !== govLower
        ) {
          violations.push({
            code: 'BOOTSTRAP_HANDOFF_EVENT_NOT_VERIFIED',
            field: 'onChainHandoffEvidence.governanceTransferEventVerified',
            message: `Bootstrap handoff receipt must verify governance-transfer event recipient ${govLower}`
          });
        }
        const ownersMap = handoffEv.observedGovernanceOwners;
        const verifiedContracts = Array.isArray(handoffEv.verifiedContracts)
          ? handoffEv.verifiedContracts.map((a) => String(a).trim().toLowerCase())
          : [];
        if (
          handoffEv.governanceOwnerVerified !== true ||
          verifiedContracts.length === 0 ||
          !isPlainRecord(ownersMap)
        ) {
          violations.push({
            code: 'ONCHAIN_GOVERNANCE_OWNER_NOT_VERIFIED',
            field: 'onChainHandoffEvidence.governanceOwnerVerified',
            message: 'Bootstrap handoff requires independent post-handoff on-chain governance ownership verification'
          });
        } else {
          for (const contractAddr of verifiedContracts) {
            const matchedKey = Object.keys(ownersMap).find((k) => k.toLowerCase() === contractAddr);
            const obs = matchedKey ? ownersMap[matchedKey] : undefined;
            if (typeof obs !== 'string' || obs.trim().toLowerCase() !== govLower) {
              violations.push({
                code: 'ONCHAIN_GOVERNANCE_OWNER_NOT_VERIFIED',
                field: 'onChainHandoffEvidence.observedGovernanceOwners',
                message: `Observed on-chain owner at ${contractAddr} (${String(obs)}) mismatches governanceMultisig ${govLower}`
              });
            }
          }
          if (Array.isArray(input.expectedContractAddresses)) {
            for (const expectedAddr of input.expectedContractAddresses) {
              if (typeof expectedAddr !== 'string' || !expectedAddr.trim()) continue;
              const lowerExpected = expectedAddr.trim().toLowerCase();
              const obsKey = Object.keys(ownersMap).find((k) => k.toLowerCase() === lowerExpected);
              const obsOwner = obsKey ? ownersMap[obsKey] : undefined;
              if (
                !verifiedContracts.includes(lowerExpected) ||
                typeof obsOwner !== 'string' ||
                obsOwner.trim().toLowerCase() !== govLower
              ) {
                violations.push({
                  code: 'BOOTSTRAP_HANDOFF_CONTRACT_MISMATCH',
                  field: 'onChainHandoffEvidence.verifiedContracts',
                  message: `Contract ${expectedAddr} lacks verified post-handoff governance owner ${govLower}`
                });
              }
            }
          }
        }
        const nowMs = input.nowMs ?? Date.now();
        const maxAgeMs = input.maxEvidenceAgeMs ?? DEFAULT_ONCHAIN_EVIDENCE_MAX_AGE_MS;
        if (typeof handoffEv.checkedAtIso !== 'string' || handoffEv.checkedAtIso.trim().length === 0) {
          violations.push({
            code: 'STALE_OR_INVALID_ONCHAIN_EVIDENCE',
            field: 'onChainHandoffEvidence.checkedAtIso',
            message: 'onChainHandoffEvidence.checkedAtIso is required'
          });
        } else {
          const parsedMs = Date.parse(handoffEv.checkedAtIso);
          if (Number.isNaN(parsedMs) || parsedMs > nowMs + 60_000 || nowMs - parsedMs > maxAgeMs) {
            violations.push({
              code: 'STALE_OR_INVALID_ONCHAIN_EVIDENCE',
              field: 'onChainHandoffEvidence.checkedAtIso',
              message: `onChainHandoffEvidence.checkedAtIso (${handoffEv.checkedAtIso}) is invalid, future-dated, or stale`
            });
          }
        }
      }
    }
  }

  return { valid: violations.length === 0, violations };
}

export interface BoundOnChainEvidenceValidationInput {
  manifest: TestnetDeploymentManifest;
  onChainEvidence: Partial<OnChainManifestVerificationResult> | null | undefined;
  expectedChainId?: number;
  companionCircuitBreaker?: CompanionSecurityContractRecord | null;
  companionOnChainEvidence?: Partial<CompanionOnChainVerificationResult> | null;
  requireCompanionEvidence?: boolean;
  nowMs?: number;
  maxEvidenceAgeMs?: number;
}

/**
 * Validates that manifest readiness is grounded in fresh, complete, provider-verified
 * on-chain RPC evidence rather than self-attested manifest booleans (`bytecodeVerified`,
 * `ownershipVerified`, `handoffStatus`).
 */
export function validateBoundOnChainManifestEvidence(
  input: BoundOnChainEvidenceValidationInput
): ManifestValidationResult {
  const violations: ManifestValidationViolation[] = [];
  const manifest = input.manifest;
  const ev = input.onChainEvidence;
  const nowMs = input.nowMs ?? Date.now();
  const maxAgeMs = input.maxEvidenceAgeMs ?? DEFAULT_ONCHAIN_EVIDENCE_MAX_AGE_MS;

  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    violations.push({
      code: 'INVALID_EVIDENCE_MAX_AGE',
      field: 'maxEvidenceAgeMs',
      message: 'maxEvidenceAgeMs must be a positive finite number'
    });
  }

  if (!ev || typeof ev !== 'object') {
    violations.push({
      code: 'MISSING_ONCHAIN_MANIFEST_EVIDENCE',
      field: 'onChainEvidence',
      message: 'Independent ON_CHAIN_RPC_VERIFIED evidence object is required (manifest booleans alone cannot establish trust)'
    });
    return { valid: false, violations };
  }

  if (ev.provenance !== 'ON_CHAIN_RPC_VERIFIED') {
    violations.push({
      code: 'UNTRUSTED_EVIDENCE_PROVENANCE',
      field: 'onChainEvidence.provenance',
      message: `Expected provenance ON_CHAIN_RPC_VERIFIED, received "${String(ev.provenance)}"`
    });
  }

  if (ev.verified !== true || ev.verificationLevel !== 'INDEPENDENTLY_VERIFIED') {
    violations.push({
      code: 'INDEPENDENT_ONCHAIN_VERIFICATION_REQUIRED',
      field: 'onChainEvidence.verificationLevel',
      message: `On-chain verification level "${String(ev.verificationLevel)}" (verified=${Boolean(ev.verified)}) cannot satisfy INDEPENDENTLY_VERIFIED requirement`
    });
  }

  const targetChainId = input.expectedChainId ?? manifest.chainId;
  if (typeof targetChainId !== 'number' || !Number.isSafeInteger(targetChainId) || targetChainId <= 0) {
    violations.push({
      code: 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
      field: 'expectedChainId',
      message: `Expected positive integer target chainId, received ${String(targetChainId)}`
    });
  } else if (Number(manifest.chainId) !== Number(targetChainId)) {
    violations.push({
      code: 'ONCHAIN_CHAIN_ID_MISMATCH',
      field: 'manifest.chainId',
      message: `Manifest chainId ${manifest.chainId} mismatches target chainId ${targetChainId}`
    });
  }

  if (ev.chainIdVerified !== true) {
    violations.push({
      code: 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
      field: 'onChainEvidence.chainIdVerified',
      message: 'On-chain RPC evidence must confirm chainIdVerified=true'
    });
  }
  if (typeof ev.observedChainId !== 'number' || !Number.isSafeInteger(ev.observedChainId) || ev.observedChainId <= 0) {
    violations.push({
      code: 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
      field: 'onChainEvidence.observedChainId',
      message: 'On-chain RPC evidence requires a mandatory positive integer observedChainId'
    });
  } else if (typeof targetChainId === 'number' && ev.observedChainId !== Number(targetChainId)) {
    violations.push({
      code: 'ONCHAIN_CHAIN_ID_MISMATCH',
      field: 'onChainEvidence.observedChainId',
      message: `On-chain observedChainId ${ev.observedChainId} mismatches expected chainId ${targetChainId}`
    });
  }

  if (ev.governanceVerified !== true) {
    violations.push({
      code: 'ONCHAIN_GOVERNANCE_NOT_VERIFIED',
      field: 'onChainEvidence.governanceVerified',
      message: 'On-chain RPC evidence must verify treasury and feeController governance owners (governanceVerified=true)'
    });
  }

  if (Array.isArray(ev.failures) && ev.failures.length > 0) {
    violations.push({
      code: 'ONCHAIN_EVIDENCE_CONTAINS_FAILURES',
      field: 'onChainEvidence.failures',
      message: `On-chain evidence contains ${ev.failures.length} failure(s): ${ev.failures[0]}`
    });
  }

  const checkTimestamp = (iso: unknown, field: string) => {
    if (typeof iso !== 'string' || iso.trim().length === 0) {
      violations.push({
        code: 'STALE_OR_INVALID_ONCHAIN_EVIDENCE',
        field,
        message: `${field} is required on on-chain evidence`
      });
      return;
    }
    const parsedMs = Date.parse(iso);
    if (Number.isNaN(parsedMs)) {
      violations.push({
        code: 'STALE_OR_INVALID_ONCHAIN_EVIDENCE',
        field,
        message: `${field} is not a valid ISO-8601 timestamp`
      });
      return;
    }
    if (parsedMs > nowMs + 60_000) {
      violations.push({
        code: 'STALE_OR_INVALID_ONCHAIN_EVIDENCE',
        field,
        message: `${field} (${iso}) is future-dated beyond allowed 60s clock skew`
      });
      return;
    }
    if (nowMs - parsedMs > maxAgeMs) {
      violations.push({
        code: 'STALE_OR_INVALID_ONCHAIN_EVIDENCE',
        field,
        message: `${field} (${iso}) exceeded max allowed age (${maxAgeMs}ms)`
      });
    }
  };

  checkTimestamp(ev.checkedAtIso, 'onChainEvidence.checkedAtIso');

  if (!isPlainRecord(ev.contractChecks)) {
    violations.push({
      code: 'INCOMPLETE_ONCHAIN_CONTRACT_EVIDENCE',
      field: 'onChainEvidence.contractChecks',
      message: 'On-chain evidence must supply contractChecks for all 11 core contracts'
    });
  } else {
    const govTargets = GOVERNED_CORE_MANIFEST_KEYS;
    for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
      const mRec = manifest.contracts?.[spec.key];
      const chk = ev.contractChecks[spec.key];
      if (!chk || !mRec?.address) {
        violations.push({
          code: 'INCOMPLETE_ONCHAIN_CONTRACT_EVIDENCE',
          field: `onChainEvidence.contractChecks.${spec.key}`,
          message: `Missing bound on-chain contractCheck for ${spec.key}`
        });
        continue;
      }
      if (!chk.address || chk.address.toLowerCase() !== mRec.address.toLowerCase()) {
        violations.push({
          code: 'ONCHAIN_CONTRACT_ADDRESS_MISMATCH',
          field: `onChainEvidence.contractChecks.${spec.key}.address`,
          message: `Observed contractCheck address ${String(chk.address)} disagrees with manifest ${mRec.address}`
        });
      }
      if (chk.bytecodePresent !== true || chk.runtimeHashMatched !== true) {
        violations.push({
          code: 'ONCHAIN_BYTECODE_NOT_VERIFIED',
          field: `onChainEvidence.contractChecks.${spec.key}`,
          message: `On-chain bytecode/runtime hash not verified for ${spec.key}`
        });
      }
      if (chk.receiptConfirmed !== true || chk.contractAddressMatched !== true) {
        violations.push({
          code: 'ONCHAIN_RECEIPT_NOT_VERIFIED',
          field: `onChainEvidence.contractChecks.${spec.key}`,
          message: `On-chain deployment receipt or contractAddress not verified for ${spec.key}`
        });
      }
      if (govTargets.has(spec.key) && chk.governanceOwnerMatched !== true) {
        violations.push({
          code: 'ONCHAIN_GOVERNANCE_OWNER_NOT_VERIFIED',
          field: `onChainEvidence.contractChecks.${spec.key}.governanceOwnerMatched`,
          message: `On-chain governance owner not verified for ${spec.key}`
        });
      }
    }
  }

  const requiredDeps = Object.entries(manifest.requiredDependencies || {}).filter(([, d]) => Boolean(d?.requiredForExecution));
  if (requiredDeps.length > 0) {
    if (!isPlainRecord(ev.dependencyChecks)) {
      violations.push({
        code: 'MISSING_ONCHAIN_DEPENDENCY_EVIDENCE',
        field: 'onChainEvidence.dependencyChecks',
        message: 'On-chain dependencyChecks are required to prove external dependency bytecode exists'
      });
    } else {
      for (const [depKey, dep] of requiredDeps) {
        const dChk = ev.dependencyChecks[depKey];
        if (!dChk || !dep.address || !dChk.address || dChk.address.toLowerCase() !== dep.address.toLowerCase() || dChk.bytecodePresent !== true) {
          violations.push({
            code: 'ONCHAIN_DEPENDENCY_NOT_VERIFIED',
            field: `onChainEvidence.dependencyChecks.${depKey}`,
            message: `On-chain bytecode verification missing or mismatched for required dependency "${depKey}"`
          });
        }
      }
    }
  }

  if (input.requireCompanionEvidence !== false) {
    const comp = input.companionCircuitBreaker;
    const compEv = input.companionOnChainEvidence;
    if (!comp || !comp.address) {
      violations.push({
        code: 'MISSING_COMPANION_CIRCUIT_BREAKER',
        field: 'companionCircuitBreaker',
        message: 'Companion ElisCircuitBreaker record is required for 12-contract on-chain evidence binding'
      });
    } else if (!compEv || typeof compEv !== 'object') {
      violations.push({
        code: 'MISSING_COMPANION_ONCHAIN_EVIDENCE',
        field: 'companionOnChainEvidence',
        message: 'Independent ON_CHAIN_RPC_VERIFIED companion ElisCircuitBreaker evidence is required'
      });
    } else {
      if (compEv.provenance !== 'ON_CHAIN_RPC_VERIFIED') {
        violations.push({
          code: 'UNTRUSTED_EVIDENCE_PROVENANCE',
          field: 'companionOnChainEvidence.provenance',
          message: `Expected companion evidence provenance ON_CHAIN_RPC_VERIFIED, received "${String(compEv.provenance)}"`
        });
      }
      if (compEv.verified !== true) {
        violations.push({
          code: 'COMPANION_ONCHAIN_NOT_VERIFIED',
          field: 'companionOnChainEvidence.verified',
          message: 'Companion ElisCircuitBreaker on-chain verification must report verified=true'
        });
      }
      if (Array.isArray(compEv.failures) && compEv.failures.length > 0) {
        violations.push({
          code: 'ONCHAIN_EVIDENCE_CONTAINS_FAILURES',
          field: 'companionOnChainEvidence.failures',
          message: `Companion on-chain evidence contains ${compEv.failures.length} failure(s): ${compEv.failures[0]}`
        });
      }
      if (compEv.chainIdVerified !== true) {
        violations.push({
          code: 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
          field: 'companionOnChainEvidence.chainIdVerified',
          message: 'Companion ElisCircuitBreaker on-chain evidence must confirm chainIdVerified=true'
        });
      }
      if (comp.chainId !== targetChainId) {
        violations.push({
          code: 'COMPANION_CHAIN_MISMATCH',
          field: 'companionCircuitBreaker.chainId',
          message: `Companion ElisCircuitBreaker chainId ${comp.chainId} mismatches target ${targetChainId}`
        });
      }
      if (typeof compEv.observedChainId !== 'number' || !Number.isSafeInteger(compEv.observedChainId) || compEv.observedChainId <= 0) {
        violations.push({
          code: 'ONCHAIN_CHAIN_ID_NOT_VERIFIED',
          field: 'companionOnChainEvidence.observedChainId',
          message: 'Companion on-chain evidence requires a mandatory positive integer observedChainId'
        });
      } else if (compEv.observedChainId !== Number(targetChainId)) {
        violations.push({
          code: 'ONCHAIN_CHAIN_ID_MISMATCH',
          field: 'companionOnChainEvidence.observedChainId',
          message: `Companion observedChainId ${compEv.observedChainId} mismatches expected chainId ${targetChainId}`
        });
      }
      if (!compEv.address || compEv.address.toLowerCase() !== comp.address.toLowerCase()) {
        violations.push({
          code: 'ONCHAIN_CONTRACT_ADDRESS_MISMATCH',
          field: 'companionOnChainEvidence.address',
          message: `Companion evidence address ${String(compEv.address)} disagrees with record address ${comp.address}`
        });
      }
      if (compEv.bytecodePresent !== true || compEv.runtimeHashMatched !== true) {
        violations.push({
          code: 'ONCHAIN_BYTECODE_NOT_VERIFIED',
          field: 'companionOnChainEvidence.bytecodePresent',
          message: 'Companion on-chain bytecode/runtime hash not verified'
        });
      }
      if (compEv.receiptConfirmed !== true || compEv.contractAddressMatched !== true) {
        violations.push({
          code: 'ONCHAIN_RECEIPT_NOT_VERIFIED',
          field: 'companionOnChainEvidence.receiptConfirmed',
          message: 'Companion on-chain deployment receipt or contractAddress not verified'
        });
      }
      if (compEv.governanceOwnerMatched !== true) {
        violations.push({
          code: 'ONCHAIN_GOVERNANCE_OWNER_NOT_VERIFIED',
          field: 'companionOnChainEvidence.governanceOwnerMatched',
          message: 'Companion on-chain governance owner not verified'
        });
      }
      if (compEv.emergencyGuardianMatched !== true) {
        violations.push({
          code: 'ONCHAIN_EMERGENCY_GUARDIAN_NOT_VERIFIED',
          field: 'companionOnChainEvidence.emergencyGuardianMatched',
          message: 'Companion on-chain emergency guardian not verified'
        });
      }
      checkTimestamp(compEv.checkedAtIso, 'companionOnChainEvidence.checkedAtIso');
    }
  }

  violations.push(
    ...validateUniqueDeploymentContractAddresses({
      contracts: isPlainRecord(ev.contractChecks)
        ? (ev.contractChecks as Record<string, { address?: string | null } | undefined>)
        : null,
      companionCircuitBreakerAddress: input.companionCircuitBreaker?.address ?? null,
      requiredDependencies: isPlainRecord(ev.dependencyChecks)
        ? (ev.dependencyChecks as Record<string, { address?: string | null } | undefined>)
        : null
    })
  );

  return { valid: violations.length === 0, violations };
}

export interface SepoliaDeploymentReadinessInput {
  manifest: TestnetDeploymentManifest;
  companionCircuitBreaker?: CompanionSecurityContractRecord | null;
  onChainEvidence?: Partial<OnChainManifestVerificationResult> | null;
  companionOnChainEvidence?: Partial<CompanionOnChainVerificationResult> | null;
  nowMs?: number;
  maxEvidenceAgeMs?: number;
  deployerAddress?: string | null;
  governanceMultisig?: string | null;
  emergencyGuardian?: string | null;
  treasuryAddress?: string | null;
  bootstrapHandoff?: BootstrapHandoffEvidence | null;
  onChainHandoffEvidence?: Partial<OnChainBootstrapHandoffVerificationResult> | null;
  requireBootstrapHandoffVerification?: boolean;
  features?: SepoliaFeatureFlags;
}

export interface SepoliaDeploymentReadinessResult {
  ready: boolean;
  totalRequiredContractTargets: number;
  verifiedContractTargets: number;
  violations: ManifestValidationViolation[];
}

/**
 * Full Wave 1 Ethereum Sepolia (11155111) readiness gate covering:
 * - Strict deployment manifest schema and non-NOT_DEPLOYED status
 * - All 12 Deploy.s.sol contracts (11 core slots + companion ElisCircuitBreaker)
 * - Chain-specific & feature-scoped dependencies:
 *   - Deployment-mandatory: `weth` (always required + bytecodeVerified)
 *   - Feature-scoped: `usdc` (swap/crossChain) & `acrossV3SpokePool` (crossChain)
 *   - Optional/disabled by default: `permit2` (allowed null/disabled unless enabled or non-null, failing closed on unsupported chains)
 * - Isolated non-Anvil deployer, distinct governance multisig & emergency guardian, and bootstrap handoff
 */
export function validateSepoliaDeploymentReadiness(
  input: SepoliaDeploymentReadinessInput
): SepoliaDeploymentReadinessResult {
  const violations: ManifestValidationViolation[] = [];
  const manifest = input.manifest;

  const manifestResult = validateTestnetDeploymentManifest(manifest);
  violations.push(...manifestResult.violations);

  if (manifest.chainId !== 11155111 || manifest.networkId !== 'sepolia') {
    violations.push({
      code: 'WRONG_CHAIN_OR_NETWORK',
      field: 'chainId',
      message: `Expected Sepolia (11155111 / sepolia), received ${manifest.chainId} / ${manifest.networkId}`
    });
  }

  if (manifest.verificationStatus !== 'VERIFIED') {
    violations.push({
      code: 'MANIFEST_NOT_VERIFIED',
      field: 'verificationStatus',
      message: `Sepolia manifest verificationStatus is "${manifest.verificationStatus}" (must be VERIFIED)`
    });
  }

  const coreStaticSlotValid = new Set<ElisManifestContractKey>();
  for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
    const rec = manifest.contracts?.[spec.key];
    const hasSlotViolation = manifestResult.violations.some((v) => v.field.startsWith(`contracts.${spec.key}`));
    if (rec && rec.verificationStatus === 'VERIFIED' && rec.address && !hasSlotViolation) {
      coreStaticSlotValid.add(spec.key);
    }
  }
  if (
    manifest.contracts &&
    Object.values(manifest.contracts).some((rec) => rec && rec.contractName === 'ElisCircuitBreaker')
  ) {
    violations.push({
      code: 'DUPLICATE_COMPANION_CONTRACT_RECORD',
      field: 'contracts',
      message: 'ElisCircuitBreaker belongs strictly in the companion manifest record and must not be duplicated inside contracts'
    });
  }

  let companionStaticReady = false;
  if (!input.companionCircuitBreaker) {
    violations.push({
      code: 'MISSING_COMPANION_CIRCUIT_BREAKER',
      field: 'companionCircuitBreaker',
      message: 'Deploy.s.sol deploys 12 contracts; companion ElisCircuitBreaker evidence record is required'
    });
  } else {
    const companionCheck = validateCompanionSecurityContractEvidence(input.companionCircuitBreaker);
    violations.push(...companionCheck.violations);
    if (input.companionCircuitBreaker.chainId !== 11155111) {
      violations.push({
        code: 'COMPANION_CHAIN_MISMATCH',
        field: 'companionCircuitBreaker.chainId',
        message: `Companion ElisCircuitBreaker chainId must be 11155111, got ${input.companionCircuitBreaker.chainId}`
      });
    }
    if (!companionCheck.verifiedReady) {
      violations.push({
        code: 'COMPANION_CIRCUIT_BREAKER_NOT_VERIFIED',
        field: 'companionCircuitBreaker.verificationStatus',
        message: 'Companion ElisCircuitBreaker must be VERIFIED prior to Sepolia readiness promotion'
      });
    } else {
      companionStaticReady = true;
    }
  }

  const swapEnabled = input.features?.swap !== false;
  const crossChainEnabled = input.features?.crossChain !== false;
  const permit2FeatureEnabled = input.features?.permit2 === true;

  const validateRequiredSepoliaDependency = (depKey: string) => {
    const dep = manifest.requiredDependencies?.[depKey];
    if (!dep) {
      violations.push({
        code: 'MISSING_SEPOLIA_DEPENDENCY',
        field: `requiredDependencies.${depKey}`,
        message: `Sepolia manifest is missing required dependency entry "${depKey}"`
      });
      return;
    }
    if (!dep.requiredForExecution) {
      violations.push({
        code: 'SEPOLIA_DEPENDENCY_MUST_BE_REQUIRED',
        field: `requiredDependencies.${depKey}.requiredForExecution`,
        message: `Sepolia dependency "${depKey}" must have requiredForExecution=true`
      });
    }
    if (!dep.address) {
      violations.push({
        code: 'MISSING_REQUIRED_DEPENDENCY_ADDRESS',
        field: `requiredDependencies.${depKey}.address`,
        message: `Sepolia dependency "${depKey}" address is null`
      });
    }
    if (!dep.bytecodeVerified) {
      violations.push({
        code: 'UNVERIFIED_DEPENDENCY_BYTECODE',
        field: `requiredDependencies.${depKey}.bytecodeVerified`,
        message: `Sepolia dependency "${depKey}" bytecodeVerified must be true`
      });
    }
  };

  // Deployment-mandatory dependency (`weth` is required by V1/V2/V3/Unified routers & Deploy.s.sol)
  for (const depKey of SEPOLIA_DEPLOYMENT_REQUIRED_DEPENDENCY_KEYS) {
    validateRequiredSepoliaDependency(depKey);
  }

  // Feature-scoped execution dependencies (`usdc`, `acrossV3SpokePool`)
  const featureChecks: Array<{ key: 'usdc' | 'acrossV3SpokePool'; enabled: boolean }> = [
    { key: 'usdc', enabled: swapEnabled || crossChainEnabled },
    { key: 'acrossV3SpokePool', enabled: crossChainEnabled }
  ];
  for (const fc of featureChecks) {
    const dep = manifest.requiredDependencies?.[fc.key];
    if (fc.enabled || dep?.requiredForExecution || dep?.address !== null && dep?.address !== undefined) {
      validateRequiredSepoliaDependency(fc.key);
    }
  }

  // Optional / unsupported feature dependency (`permit2` is unused by 12 approved contracts and disabled by default)
  const permit2Dep = manifest.requiredDependencies?.permit2;
  const permit2ExplicitlyConfigured = Boolean(
    permit2FeatureEnabled ||
    (permit2Dep && (permit2Dep.address !== null || permit2Dep.requiredForExecution === true || permit2Dep.bytecodeVerified === true))
  );
  if (permit2ExplicitlyConfigured) {
    if (permit2Dep?.requiredForExecution && !permit2Dep.address) {
      violations.push({
        code: 'MISSING_REQUIRED_DEPENDENCY_ADDRESS',
        field: 'requiredDependencies.permit2.address',
        message: 'Sepolia dependency "permit2" address is null while requiredForExecution=true'
      });
    }
    if (permit2Dep?.requiredForExecution && !permit2Dep.bytecodeVerified) {
      violations.push({
        code: 'UNVERIFIED_DEPENDENCY_BYTECODE',
        field: 'requiredDependencies.permit2.bytecodeVerified',
        message: 'Sepolia dependency "permit2" bytecodeVerified must be true when requiredForExecution=true'
      });
    }
    const permit2Check = validatePermit2ChainDependency(
      11155111,
      typeof permit2Dep?.address === 'string' ? permit2Dep.address : null
    );
    if (!permit2Check.supported) {
      violations.push({
        code: 'UNSUPPORTED_PERMIT2_CHAIN',
        field: 'requiredDependencies.permit2',
        message: permit2Check.reason || 'Permit2 is unsupported/unverified on Sepolia (11155111)'
      });
    }
  }

  const govAddress = input.governanceMultisig ?? manifest.ownershipGovernance?.expectedGovernanceAddress;
  const guardianAddress = input.emergencyGuardian ?? manifest.ownershipGovernance?.emergencyPauseGuardian;
  const treasuryAddr = input.treasuryAddress !== undefined
    ? input.treasuryAddress
    : manifest.contracts?.treasury?.address;

  const expectedGovTargets: string[] = [];
  if (typeof treasuryAddr === 'string' && treasuryAddr.trim()) {
    expectedGovTargets.push(treasuryAddr);
  }
  if (typeof manifest.contracts?.feeController?.address === 'string' && manifest.contracts.feeController.address.trim()) {
    expectedGovTargets.push(manifest.contracts.feeController.address);
  }

  const govDeployerCheck = validateGovernanceAndDeployerConfig({
    environment: manifest.environment,
    chainId: manifest.chainId,
    governanceMultisig: govAddress,
    emergencyGuardian: guardianAddress,
    deployerAddress: input.deployerAddress,
    treasuryAddress: treasuryAddr,
    expectedContractAddresses: expectedGovTargets,
    bootstrapHandoff: input.bootstrapHandoff,
    onChainHandoffEvidence: input.onChainHandoffEvidence,
    requireBootstrapHandoffVerification: input.requireBootstrapHandoffVerification,
    nowMs: input.nowMs,
    maxEvidenceAgeMs: input.maxEvidenceAgeMs
  });
  violations.push(...govDeployerCheck.violations);

  if (input.companionCircuitBreaker && typeof govAddress === 'string' && input.companionCircuitBreaker.expectedGovernanceAddress) {
    if (input.companionCircuitBreaker.expectedGovernanceAddress.toLowerCase() !== govAddress.toLowerCase()) {
      violations.push({
        code: 'COMPANION_GOVERNANCE_MISMATCH',
        field: 'companionCircuitBreaker.expectedGovernanceAddress',
        message: 'Companion ElisCircuitBreaker governance must match manifest GOVERNANCE_MULTISIG'
      });
    }
  }
  if (input.companionCircuitBreaker && typeof guardianAddress === 'string' && input.companionCircuitBreaker.expectedEmergencyGuardian) {
    if (input.companionCircuitBreaker.expectedEmergencyGuardian.toLowerCase() !== guardianAddress.toLowerCase()) {
      violations.push({
        code: 'COMPANION_GUARDIAN_MISMATCH',
        field: 'companionCircuitBreaker.expectedEmergencyGuardian',
        message: 'Companion ElisCircuitBreaker guardian must match manifest EMERGENCY_GUARDIAN'
      });
    }
  }

  if (input.companionCircuitBreaker) {
    violations.push(
      ...validateUniqueDeploymentContractAddresses({
        contracts: manifest.contracts as unknown as Record<string, { address?: string | null } | undefined>,
        companionCircuitBreakerAddress: input.companionCircuitBreaker.address,
        requiredDependencies: manifest.requiredDependencies as unknown as Record<string, { address?: string | null } | undefined>
      })
    );
  }

  const evidenceCheck = validateBoundOnChainManifestEvidence({
    manifest,
    onChainEvidence: input.onChainEvidence,
    expectedChainId: 11155111,
    companionCircuitBreaker: input.companionCircuitBreaker,
    companionOnChainEvidence: input.companionOnChainEvidence,
    requireCompanionEvidence: true,
    nowMs: input.nowMs,
    maxEvidenceAgeMs: input.maxEvidenceAgeMs
  });
  violations.push(...evidenceCheck.violations);

  // Count each core contract ONLY after static manifest slot validation AND bound on-chain checks succeed (F-164AK-3)
  let verifiedTargets = 0;
  const ev = input.onChainEvidence;
  const topLevelCoreOnChainOk = Boolean(
    ev &&
    typeof ev === 'object' &&
    ev.provenance === 'ON_CHAIN_RPC_VERIFIED' &&
    ev.chainIdVerified === true &&
    ev.observedChainId === 11155111 &&
    isPlainRecord(ev.contractChecks)
  );
  if (topLevelCoreOnChainOk) {
    for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
      if (!coreStaticSlotValid.has(spec.key)) continue;
      const rec = manifest.contracts?.[spec.key];
      const chk = ev!.contractChecks![spec.key];
      if (!rec?.address || !chk?.address) continue;
      if (chk.address.toLowerCase() !== rec.address.toLowerCase()) continue;
      if (chk.bytecodePresent !== true || chk.runtimeHashMatched !== true) continue;
      if (chk.receiptConfirmed !== true || chk.contractAddressMatched !== true) continue;
      if (GOVERNED_CORE_MANIFEST_KEYS.has(spec.key) && chk.governanceOwnerMatched !== true) continue;
      const hasContractViolation = evidenceCheck.violations.some((v) =>
        v.field.startsWith(`onChainEvidence.contractChecks.${spec.key}`)
      );
      if (!hasContractViolation) {
        verifiedTargets++;
      }
    }
  }

  const companionOnChainVerified = Boolean(
    input.companionOnChainEvidence &&
    input.companionOnChainEvidence.verified === true &&
    !evidenceCheck.violations.some((v) => v.field.startsWith('companion'))
  );
  if (companionStaticReady && companionOnChainVerified) {
    verifiedTargets++;
  }

  return {
    ready: violations.length === 0 && verifiedTargets === DEPLOY_SCRIPT_TOTAL_CONTRACTS,
    totalRequiredContractTargets: DEPLOY_SCRIPT_TOTAL_CONTRACTS,
    verifiedContractTargets: verifiedTargets,
    violations
  };
}

export interface SafeGovernanceRpcReader {
  getChainId: () => Promise<number | null>;
  getCode: (address: string) => Promise<string | null>;
  getSafeOwners: (address: string) => Promise<string[] | null>;
  getSafeThreshold: (address: string) => Promise<number | null>;
  getSafeVersion?: (address: string) => Promise<string | null>;
  getSafeModules?: (address: string) => Promise<string[] | null>;
  getSafeGuard?: (address: string) => Promise<string | null>;
  getSafeModuleGuard?: (address: string) => Promise<string | null>;
}

export interface VerifySafeGovernanceInput {
  expectedChainId: number;
  safeAddress?: string | null;
  emergencyGuardian?: string | null;
  deployerAddress?: string | null;
  expectedSafeOwners?: readonly string[] | null;
  expectedSafeThreshold?: number | null;
  expectedSafeVersion?: string | null;
  expectedOwnerCount?: number | null;
  requireZeroModulesAndGuards?: boolean;
  environment?: ManifestEnvironment;
  primaryReader: SafeGovernanceRpcReader | null | undefined;
  secondaryReader?: SafeGovernanceRpcReader | null | undefined;
  requireDualRpcQuorum?: boolean;
}

export interface SafeGovernanceVerificationResult {
  verified: boolean;
  chainIdVerified: boolean;
  observedChainId: number | null;
  safeDeployed: boolean;
  rpcQuorumAgreed: boolean;
  safeAddress: string | null;
  observedSafeOwners: string[] | null;
  observedSafeThreshold: number | null;
  expectedSafeOwners: string[] | null;
  expectedSafeThreshold: number | null;
  ownerSetMatched: boolean;
  thresholdMatched: boolean;
  guardianDistinct: boolean;
  failures: string[];
  violationCodes: string[];
}

function normalizeOwnerSet(
  rawOwners: readonly string[] | null | undefined,
  label: string,
  isLocal: boolean,
  duplicateCode: string,
  invalidCode: string,
  pushFailure: (code: string, message: string) => void
): { normalized: string[] | null; sorted: string[] | null } {
  if (!Array.isArray(rawOwners) || rawOwners.length === 0) {
    pushFailure(invalidCode, `${label} must be a non-empty array of valid EVM addresses`);
    return { normalized: null, sorted: null };
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  let hasError = false;
  for (let i = 0; i < rawOwners.length; i += 1) {
    const raw = rawOwners[i];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      pushFailure(invalidCode, `${label}[${i}] must be a non-empty EVM address string`);
      hasError = true;
      continue;
    }
    const trimmed = raw.trim();
    const addrViolations: ManifestValidationViolation[] = [];
    if (isLocal) {
      try {
        validateEvmAddress(trimmed, `${label}[${i}]`);
      } catch (err: unknown) {
        pushFailure(invalidCode, (err as Error)?.message || `Invalid EVM address at ${label}[${i}]`);
        hasError = true;
        continue;
      }
    } else {
      validateNonPlaceholderTestnetAddress(trimmed, `${label}[${i}]`, addrViolations);
      if (addrViolations.length > 0) {
        for (const v of addrViolations) {
          pushFailure(invalidCode, v.message);
        }
        hasError = true;
        continue;
      }
    }
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) {
      pushFailure(duplicateCode, `Duplicate Safe owner address detected in ${label}: ${trimmed}`);
      hasError = true;
      continue;
    }
    seen.add(lower);
    normalized.push(lower);
  }
  if (hasError) {
    return { normalized: null, sorted: null };
  }
  return { normalized, sorted: [...normalized].sort() };
}

/**
 * Independently verifies a deployed Gnosis Safe multisig's bytecode, owner set,
 * threshold, and Emergency Guardian separation over dual read-only RPC providers.
 * Fail-closed: never infers ownership, threshold, or RPC agreement from missing data.
 */
export async function verifySafeGovernanceOnChain(
  input: VerifySafeGovernanceInput
): Promise<SafeGovernanceVerificationResult> {
  const failures: string[] = [];
  const codeSet = new Set<string>();
  const pushFailure = (code: string, message: string): void => {
    codeSet.add(code);
    failures.push(`[${code}] ${message}`);
  };

  const isLocal = input.environment === 'LOCAL' && input.expectedChainId === 31337;
  const requireDual = input.requireDualRpcQuorum !== false;

  if (!Number.isInteger(input.expectedChainId) || input.expectedChainId <= 0) {
    pushFailure('INVALID_CHAIN_ID', `expectedChainId must be a positive integer, got ${String(input.expectedChainId)}`);
  }

  let normalizedSafeAddr: string | null = null;
  if (typeof input.safeAddress !== 'string' || input.safeAddress.trim().length === 0) {
    pushFailure('MISSING_SAFE_ADDRESS', 'Deployed Governance Safe address is required');
  } else {
    const trimmed = input.safeAddress.trim();
    const v: ManifestValidationViolation[] = [];
    if (isLocal) {
      try {
        validateEvmAddress(trimmed, 'safeAddress');
      } catch (err: unknown) {
        pushFailure('INVALID_SAFE_ADDRESS', (err as Error)?.message || 'Invalid Safe address');
      }
    } else {
      validateNonPlaceholderTestnetAddress(trimmed, 'safeAddress', v);
      for (const item of v) pushFailure('INVALID_SAFE_ADDRESS', item.message);
    }
    if (v.length === 0 && !codeSet.has('INVALID_SAFE_ADDRESS')) {
      normalizedSafeAddr = trimmed.toLowerCase();
    }
  }

  let normalizedGuardian: string | null = null;
  let guardianDistinct = false;
  if (typeof input.emergencyGuardian !== 'string' || input.emergencyGuardian.trim().length === 0) {
    pushFailure('MISSING_EMERGENCY_GUARDIAN', 'Distinct Emergency Guardian address is required');
  } else {
    const trimmed = input.emergencyGuardian.trim();
    const v: ManifestValidationViolation[] = [];
    if (isLocal) {
      try {
        validateEvmAddress(trimmed, 'emergencyGuardian');
      } catch (err: unknown) {
        pushFailure('INVALID_GUARDIAN_ADDRESS', (err as Error)?.message || 'Invalid Emergency Guardian address');
      }
    } else {
      validateNonPlaceholderTestnetAddress(trimmed, 'emergencyGuardian', v);
      for (const item of v) pushFailure('INVALID_GUARDIAN_ADDRESS', item.message);
    }
    if (v.length === 0 && !codeSet.has('INVALID_GUARDIAN_ADDRESS')) {
      normalizedGuardian = trimmed.toLowerCase();
      guardianDistinct = true;
    }
  }

    if (normalizedSafeAddr && normalizedGuardian && normalizedSafeAddr === normalizedGuardian) {
      guardianDistinct = false;
      pushFailure(
        'DUPLICATE_GOVERNANCE_AND_GUARDIAN',
        'EMERGENCY_GUARDIAN must not equal GOVERNANCE_MULTISIG Safe address'
      );
    }

  let normalizedDeployer: string | null = null;
  if (typeof input.deployerAddress === 'string' && input.deployerAddress.trim().length > 0) {
    const trimmedDep = input.deployerAddress.trim();
    const depV: ManifestValidationViolation[] = [];
    if (isLocal) {
      try {
        validateEvmAddress(trimmedDep, 'deployerAddress');
      } catch (err: unknown) {
        pushFailure('INVALID_DEPLOYER_ADDRESS', (err as Error)?.message || 'Invalid deployerAddress');
      }
    } else {
      validateNonPlaceholderTestnetAddress(trimmedDep, 'deployerAddress', depV);
      for (const item of depV) pushFailure('INVALID_DEPLOYER_ADDRESS', item.message);
    }
    if (depV.length === 0 && !codeSet.has('INVALID_DEPLOYER_ADDRESS')) {
      normalizedDeployer = trimmedDep.toLowerCase();
      if (normalizedSafeAddr && normalizedDeployer === normalizedSafeAddr) {
        pushFailure('DEPLOYER_SAFE_ADDRESS_OVERLAP', 'DEPLOYER_ADDRESS must differ from GOVERNANCE_MULTISIG Safe address');
      }
      if (normalizedGuardian && normalizedDeployer === normalizedGuardian) {
        pushFailure('GUARDIAN_DEPLOYER_OVERLAP', 'DEPLOYER_ADDRESS must differ from EMERGENCY_GUARDIAN');
      }
    }
  }

  const expectedOwnersParsed =
    input.expectedSafeOwners === undefined || input.expectedSafeOwners === null
      ? (() => {
          pushFailure('MISSING_EXPECTED_SAFE_OWNERS', 'expectedSafeOwners is required');
          return { normalized: null, sorted: null };
        })()
      : normalizeOwnerSet(
          input.expectedSafeOwners,
          'expectedSafeOwners',
          isLocal,
          'DUPLICATE_EXPECTED_SAFE_OWNER',
          'INVALID_EXPECTED_SAFE_OWNER',
          pushFailure
        );

  let expectedThreshold: number | null = null;
  if (
    typeof input.expectedSafeThreshold !== 'number' ||
    !Number.isInteger(input.expectedSafeThreshold) ||
    input.expectedSafeThreshold < 1
  ) {
    pushFailure(
      'INVALID_SAFE_THRESHOLD',
      `expectedSafeThreshold must be a positive integer, received ${String(input.expectedSafeThreshold)}`
    );
  } else {
    expectedThreshold = input.expectedSafeThreshold;
    if (expectedOwnersParsed.normalized) {
      if (expectedThreshold > expectedOwnersParsed.normalized.length) {
        pushFailure(
          'INVALID_SAFE_THRESHOLD',
          `expectedSafeThreshold (${expectedThreshold}) exceeds expected owner count (${expectedOwnersParsed.normalized.length})`
        );
      } else if (expectedOwnersParsed.normalized.length >= 2 && expectedThreshold < 2) {
        pushFailure(
          'INSECURE_SAFE_THRESHOLD',
          `Multi-owner Safe (${expectedOwnersParsed.normalized.length} owners) requires threshold >= 2, received ${expectedThreshold}`
        );
      }
    }
  }

  if (normalizedGuardian && expectedOwnersParsed.normalized?.includes(normalizedGuardian)) {
    guardianDistinct = false;
    pushFailure(
      'GUARDIAN_SAFE_OWNER_OVERLAP',
      'EMERGENCY_GUARDIAN must remain distinct from every Governance Safe owner address'
    );
  }

  if (!input.primaryReader) {
    pushFailure('MISSING_PRIMARY_RPC_READER', 'primaryReader is required for Safe governance verification');
  }
  if (requireDual && !input.secondaryReader) {
    pushFailure('MISSING_SECONDARY_RPC_READER', 'secondaryReader is required for dual-RPC Safe verification');
  }

  const readEndpoint = async (
    label: 'primary' | 'secondary',
    reader: SafeGovernanceRpcReader
  ): Promise<{
    chainId: number | null;
    code: string | null;
    owners: string[] | null;
    threshold: number | null;
  }> => {
    let chainId: number | null = null;
    let code: string | null = null;
    let owners: string[] | null = null;
    let threshold: number | null = null;

    try {
      const rawChain = await reader.getChainId();
      if (typeof rawChain !== 'number' || !Number.isInteger(rawChain) || rawChain <= 0) {
        pushFailure('CHAIN_ID_MISMATCH', `${label} RPC returned invalid chainId: ${String(rawChain)}`);
      } else {
        chainId = rawChain;
      }
    } catch (err: unknown) {
      pushFailure('RPC_READ_ERROR', `${label}.getChainId failed: ${(err as Error)?.message || String(err)}`);
    }

    if (normalizedSafeAddr) {
      try {
        const rawCode = await reader.getCode(normalizedSafeAddr);
        code = typeof rawCode === 'string' ? rawCode.trim().toLowerCase() : null;
      } catch (err: unknown) {
        pushFailure('RPC_READ_ERROR', `${label}.getCode failed: ${(err as Error)?.message || String(err)}`);
      }
      try {
        const rawOwners = await reader.getSafeOwners(normalizedSafeAddr);
        owners = Array.isArray(rawOwners) ? rawOwners : null;
        if (!owners) {
          pushFailure('MISSING_OBSERVED_SAFE_OWNERS', `${label}.getSafeOwners returned non-array`);
        }
      } catch (err: unknown) {
        pushFailure('RPC_READ_ERROR', `${label}.getSafeOwners failed: ${(err as Error)?.message || String(err)}`);
      }
      try {
        const rawThreshold = await reader.getSafeThreshold(normalizedSafeAddr);
        if (typeof rawThreshold !== 'number' || !Number.isInteger(rawThreshold) || rawThreshold < 1) {
          pushFailure(
            'INVALID_OBSERVED_SAFE_THRESHOLD',
            `${label}.getSafeThreshold returned invalid value: ${String(rawThreshold)}`
          );
        } else {
          threshold = rawThreshold;
        }
      } catch (err: unknown) {
        pushFailure('RPC_READ_ERROR', `${label}.getSafeThreshold failed: ${(err as Error)?.message || String(err)}`);
      }
    }

    return { chainId, code, owners, threshold };
  };

  let chainIdVerified = false;
  let observedChainId: number | null = null;
  let safeDeployed = false;
  let rpcQuorumAgreed = false;
  let observedSafeOwners: string[] | null = null;
  let observedSafeThreshold: number | null = null;
  let ownerSetMatched = false;
  let thresholdMatched = false;

  if (input.primaryReader && (!requireDual || input.secondaryReader)) {
    const p = await readEndpoint('primary', input.primaryReader);
    const s = input.secondaryReader ? await readEndpoint('secondary', input.secondaryReader) : null;

    if (s) {
      rpcQuorumAgreed = true;
      if (p.chainId !== s.chainId) {
        rpcQuorumAgreed = false;
        pushFailure(
          'RPC_QUORUM_DISAGREEMENT',
          `Chain ID disagreement between primary (${String(p.chainId)}) and secondary (${String(s.chainId)})`
        );
      }
      if (normalizedSafeAddr && p.code !== s.code) {
        rpcQuorumAgreed = false;
        pushFailure('RPC_QUORUM_DISAGREEMENT', 'Safe bytecode disagreement between primary and secondary RPCs');
      }
      if (normalizedSafeAddr && p.threshold !== s.threshold) {
        rpcQuorumAgreed = false;
        pushFailure(
          'RPC_QUORUM_DISAGREEMENT',
          `Safe threshold disagreement between primary (${String(p.threshold)}) and secondary (${String(s.threshold)})`
        );
      }
    } else {
      rpcQuorumAgreed = true;
    }

    if (p.chainId !== null && (!s || p.chainId === s.chainId)) {
      observedChainId = p.chainId;
      if (p.chainId === input.expectedChainId) {
        chainIdVerified = true;
      } else {
        pushFailure(
          'CHAIN_ID_MISMATCH',
          `Observed chainId ${p.chainId} mismatches expected ${input.expectedChainId}`
        );
      }
    }

    if (normalizedSafeAddr) {
      const codeOk = (c: string | null) => typeof c === 'string' && c.startsWith('0x') && c !== '0x' && c !== '0x0';
      if (codeOk(p.code) && (!s || codeOk(s.code))) {
        safeDeployed = true;
      } else {
        pushFailure('SAFE_NOT_DEPLOYED', `Governance Safe contract ${normalizedSafeAddr} has empty bytecode on-chain`);
      }

      const pOwners = p.owners
        ? normalizeOwnerSet(
            p.owners,
            'primary.safeOwners',
            isLocal,
            'DUPLICATE_OBSERVED_SAFE_OWNER',
            'INVALID_OBSERVED_SAFE_OWNER',
            pushFailure
          )
        : { normalized: null, sorted: null };

      let ownersAgreed = true;
      if (s && s.owners) {
        const sOwners = normalizeOwnerSet(
          s.owners,
          'secondary.safeOwners',
          isLocal,
          'DUPLICATE_OBSERVED_SAFE_OWNER',
          'INVALID_OBSERVED_SAFE_OWNER',
          pushFailure
        );
        if (
          !pOwners.sorted ||
          !sOwners.sorted ||
          pOwners.sorted.length !== sOwners.sorted.length ||
          !pOwners.sorted.every((addr, idx) => addr === sOwners.sorted![idx])
        ) {
          ownersAgreed = false;
          rpcQuorumAgreed = false;
          pushFailure('RPC_QUORUM_DISAGREEMENT', 'Safe owner set disagreement between primary and secondary RPCs');
        }
      }

      if (ownersAgreed && pOwners.sorted) {
        observedSafeOwners = pOwners.sorted;
        if (normalizedGuardian && observedSafeOwners.includes(normalizedGuardian)) {
          guardianDistinct = false;
          pushFailure(
            'GUARDIAN_SAFE_OWNER_OVERLAP',
            'EMERGENCY_GUARDIAN matches an observed on-chain Governance Safe owner'
          );
        }
        if (expectedOwnersParsed.sorted) {
          const expSet = new Set(expectedOwnersParsed.sorted);
          const obsSet = new Set(observedSafeOwners);
          const missing = expectedOwnersParsed.sorted.filter((a) => !obsSet.has(a));
          const extra = observedSafeOwners.filter((a) => !expSet.has(a));
          if (missing.length > 0) {
            pushFailure(
              'MISSING_DEPLOYED_SAFE_OWNER',
              `Deployed Safe is missing expected owner(s): ${missing.join(', ')}`
            );
          }
          if (extra.length > 0) {
            pushFailure(
              'UNEXPECTED_DEPLOYED_SAFE_OWNER',
              `Deployed Safe contains unexpected owner(s): ${extra.join(', ')}`
            );
          }
          ownerSetMatched = missing.length === 0 && extra.length === 0;
        }
      }

      if (p.threshold !== null && (!s || p.threshold === s.threshold)) {
        observedSafeThreshold = p.threshold;
        if (expectedThreshold !== null) {
          if (observedSafeThreshold === expectedThreshold) {
            thresholdMatched = true;
          } else {
            pushFailure(
              'SAFE_THRESHOLD_MISMATCH',
              `Observed Safe threshold (${observedSafeThreshold}) mismatches expected (${expectedThreshold})`
            );
          }
        }
      }

      // Task 164CN (GOV-L-03): Optional strict deployer/owner-count/version/modules/guards checks
      if (normalizedDeployer && observedSafeOwners && observedSafeOwners.includes(normalizedDeployer)) {
        pushFailure('DEPLOYER_SAFE_OWNER_OVERLAP', 'DEPLOYER_ADDRESS matches an observed on-chain Governance Safe owner');
      }
      if (
        typeof input.expectedOwnerCount === 'number' &&
        observedSafeOwners &&
        observedSafeOwners.length !== input.expectedOwnerCount
      ) {
        ownerSetMatched = false;
        pushFailure(
          'SAFE_OWNER_COUNT_MISMATCH',
          `Observed Safe owner count (${observedSafeOwners.length}) mismatches expected (${input.expectedOwnerCount})`
        );
      }
      if (typeof input.expectedSafeVersion === 'string' && input.expectedSafeVersion.trim().length > 0) {
        const expVer = input.expectedSafeVersion.trim();
        if (typeof input.primaryReader.getSafeVersion !== 'function') {
          pushFailure('MISSING_SAFE_VERSION_READER', 'primaryReader.getSafeVersion is required when expectedSafeVersion is set');
        } else {
          const pVer = (await input.primaryReader.getSafeVersion(normalizedSafeAddr))?.trim() ?? null;
          if (s && input.secondaryReader) {
            if (typeof input.secondaryReader.getSafeVersion !== 'function') {
              rpcQuorumAgreed = false;
              pushFailure('MISSING_SAFE_VERSION_READER', 'secondaryReader.getSafeVersion is required for dual-RPC version verification');
            } else {
              const sVer = (await input.secondaryReader.getSafeVersion(normalizedSafeAddr))?.trim() ?? null;
              if (pVer !== sVer) {
                rpcQuorumAgreed = false;
                pushFailure('RPC_QUORUM_DISAGREEMENT', `Safe VERSION disagreement: primary=${String(pVer)} secondary=${String(sVer)}`);
              }
            }
          }
          if (!pVer || pVer !== expVer) {
            pushFailure('SAFE_VERSION_MISMATCH', `Observed Safe VERSION (${String(pVer)}) mismatches expected (${expVer})`);
          }
        }
      }
      if (input.requireZeroModulesAndGuards) {
        const checkAddrZero = (v: string | null | undefined) =>
          typeof v === 'string' && /^0x0{40}$/i.test(v.trim());
        const checkEmptyModules = (m: string[] | null | undefined) => Array.isArray(m) && m.length === 0;
        if (
          typeof input.primaryReader.getSafeModules !== 'function' ||
          typeof input.primaryReader.getSafeGuard !== 'function' ||
          typeof input.primaryReader.getSafeModuleGuard !== 'function'
        ) {
          pushFailure(
            'MISSING_SAFE_SECURITY_READER',
            'primaryReader must implement getSafeModules, getSafeGuard, and getSafeModuleGuard when requireZeroModulesAndGuards=true'
          );
        } else {
          const pMods = await input.primaryReader.getSafeModules(normalizedSafeAddr);
          const pGuard = await input.primaryReader.getSafeGuard(normalizedSafeAddr);
          const pModGuard = await input.primaryReader.getSafeModuleGuard(normalizedSafeAddr);
          if (!checkEmptyModules(pMods)) {
            pushFailure('UNEXPECTED_SAFE_MODULES', `Observed Safe has non-empty or invalid enabled modules: ${JSON.stringify(pMods)}`);
          }
          if (!checkAddrZero(pGuard)) {
            pushFailure('UNEXPECTED_SAFE_GUARD', `Observed Safe transaction guard is non-zero: ${String(pGuard)}`);
          }
          if (!checkAddrZero(pModGuard)) {
            pushFailure('UNEXPECTED_SAFE_MODULE_GUARD', `Observed Safe module guard is non-zero: ${String(pModGuard)}`);
          }
          if (s && input.secondaryReader) {
            if (
              typeof input.secondaryReader.getSafeModules !== 'function' ||
              typeof input.secondaryReader.getSafeGuard !== 'function' ||
              typeof input.secondaryReader.getSafeModuleGuard !== 'function'
            ) {
              rpcQuorumAgreed = false;
              pushFailure(
                'MISSING_SAFE_SECURITY_READER',
                'secondaryReader must implement getSafeModules, getSafeGuard, and getSafeModuleGuard when requireZeroModulesAndGuards=true'
              );
            } else {
              const sMods = await input.secondaryReader.getSafeModules(normalizedSafeAddr);
              const sGuard = await input.secondaryReader.getSafeGuard(normalizedSafeAddr);
              const sModGuard = await input.secondaryReader.getSafeModuleGuard(normalizedSafeAddr);
              if (
                JSON.stringify((pMods ?? []).map((x) => x.toLowerCase()).sort()) !==
                  JSON.stringify((sMods ?? []).map((x) => x.toLowerCase()).sort()) ||
                (pGuard ?? '').toLowerCase() !== (sGuard ?? '').toLowerCase() ||
                (pModGuard ?? '').toLowerCase() !== (sModGuard ?? '').toLowerCase()
              ) {
                rpcQuorumAgreed = false;
                pushFailure('RPC_QUORUM_DISAGREEMENT', 'Safe modules/guard/moduleGuard disagreement between primary and secondary RPCs');
              }
            }
          }
        }
      }
    }
  }

  const verified =
    failures.length === 0 &&
    chainIdVerified &&
    safeDeployed &&
    rpcQuorumAgreed &&
    ownerSetMatched &&
    thresholdMatched &&
    guardianDistinct;

  return {
    verified,
    chainIdVerified,
    observedChainId,
    safeDeployed,
    rpcQuorumAgreed,
    safeAddress: normalizedSafeAddr,
    observedSafeOwners,
    observedSafeThreshold,
    expectedSafeOwners: expectedOwnersParsed.sorted,
    expectedSafeThreshold: expectedThreshold,
    ownerSetMatched,
    thresholdMatched,
    guardianDistinct,
    failures,
    violationCodes: [...codeSet]
  };
}

export interface EmergencyGuardianAttestationInput {
  address?: string | null;
  custodyType?: string | null;
  namedResponder?: string | null;
  safeAddress?: string | null;
  safeOwners?: readonly string[] | null;
  deployerAddress?: string | null;
  requireSeparationInputs?: boolean;
  environment?: ManifestEnvironment;
  chainId?: number;
  toChecksumAddress?: (address: string) => string;
}

export interface EmergencyGuardianValidationResult {
  status: 'NOT_SUPPLIED' | 'INVALID' | 'VALID';
  valid: boolean;
  normalizedAddress: string | null;
  custodyType: string | null;
  namedResponder: string | null;
  violationCodes: string[];
  violations: ManifestValidationViolation[];
}

/**
 * Reusable production validator for G-6.6 Emergency Guardian attestation metadata.
 * Validates syntax, optional exact EIP-55 checksum, zero/Anvil/placeholder rejection,
 * separation from Safe, all Safe owners (incl. OWNER_4), and Deployer, plus custody
 * type and named responder. Never invents or substitutes an Emergency Guardian address.
 */
export function validateEmergencyGuardianAttestation(
  input: EmergencyGuardianAttestationInput
): EmergencyGuardianValidationResult {
  const violations: ManifestValidationViolation[] = [];
  const codeSet = new Set<string>();
  const pushViolation = (code: string, field: string, message: string): void => {
    codeSet.add(code);
    violations.push({ code, field, message });
  };

  const isLocal = input.environment === 'LOCAL' && input.chainId === 31337;
  const rawAddress = typeof input.address === 'string' ? input.address.trim() : '';
  const custodyType = typeof input.custodyType === 'string' && input.custodyType.trim().length > 0
    ? input.custodyType.trim()
    : null;
  const namedResponder = typeof input.namedResponder === 'string' && input.namedResponder.trim().length > 0
    ? input.namedResponder.trim()
    : null;

  if (!rawAddress) {
    pushViolation(
      'MISSING_EMERGENCY_GUARDIAN',
      'emergencyGuardian.address',
      'EMERGENCY_GUARDIAN is NOT_SUPPLIED; a distinct checksummed address is required'
    );
    if (!custodyType) {
      pushViolation('MISSING_CUSTODY_TYPE', 'emergencyGuardian.custodyType', 'custodyType is required');
    }
    if (!namedResponder) {
      pushViolation('MISSING_NAMED_RESPONDER', 'emergencyGuardian.namedResponder', 'namedResponder is required');
    }
    return {
      status: 'NOT_SUPPLIED',
      valid: false,
      normalizedAddress: null,
      custodyType,
      namedResponder,
      violationCodes: [...codeSet],
      violations
    };
  }

  let normalizedAddress: string | null = null;
  if (!/^0x[0-9a-fA-F]{40}$/.test(rawAddress)) {
    pushViolation(
      'INVALID_GUARDIAN_ADDRESS',
      'emergencyGuardian.address',
      `Invalid EVM address format for EMERGENCY_GUARDIAN: "${rawAddress}"`
    );
  } else if (/^0x0{40}$/i.test(rawAddress)) {
    pushViolation(
      'ZERO_GUARDIAN_ADDRESS',
      'emergencyGuardian.address',
      'EMERGENCY_GUARDIAN cannot be the zero address'
    );
  } else {
    if (input.toChecksumAddress) {
      try {
        const checksummed = input.toChecksumAddress(rawAddress);
        if (rawAddress !== checksummed) {
          pushViolation(
            'INVALID_EIP55_CHECKSUM',
            'emergencyGuardian.address',
            'EMERGENCY_GUARDIAN does not match canonical EIP-55 checksum'
          );
        }
      } catch {
        pushViolation(
          'INVALID_GUARDIAN_ADDRESS',
          'emergencyGuardian.address',
          `EMERGENCY_GUARDIAN failed EIP-55 checksum parsing: "${rawAddress}"`
        );
      }
    }
    if (!isLocal) {
      const addrViolations: ManifestValidationViolation[] = [];
      validateNonPlaceholderTestnetAddress(rawAddress, 'emergencyGuardian.address', addrViolations);
      for (const v of addrViolations) {
        pushViolation(v.code, v.field, v.message);
      }
    }
    const lower = rawAddress.toLowerCase();
    normalizedAddress = lower;

    if (typeof input.safeAddress === 'string' && input.safeAddress.trim().toLowerCase() === lower) {
      pushViolation(
        'DUPLICATE_GOVERNANCE_AND_GUARDIAN',
        'emergencyGuardian.address',
        'EMERGENCY_GUARDIAN must not equal GOVERNANCE_MULTISIG Safe address'
      );
    }
    if (
      Array.isArray(input.safeOwners) &&
      input.safeOwners.some((o) => typeof o === 'string' && o.trim().toLowerCase() === lower)
    ) {
      pushViolation(
        'GUARDIAN_SAFE_OWNER_OVERLAP',
        'emergencyGuardian.address',
        'EMERGENCY_GUARDIAN must remain distinct from every Governance Safe owner address'
      );
    }
    if (typeof input.deployerAddress === 'string' && input.deployerAddress.trim().toLowerCase() === lower) {
      pushViolation(
        'GUARDIAN_DEPLOYER_OVERLAP',
        'emergencyGuardian.address',
        'EMERGENCY_GUARDIAN must remain distinct from DEPLOYER_ADDRESS'
      );
    }
  }

  if (!custodyType) {
    pushViolation('MISSING_CUSTODY_TYPE', 'emergencyGuardian.custodyType', 'custodyType is required');
  }
  if (!namedResponder) {
    pushViolation('MISSING_NAMED_RESPONDER', 'emergencyGuardian.namedResponder', 'namedResponder is required');
  }
  if (input.requireSeparationInputs) {
    if (typeof input.safeAddress !== 'string' || input.safeAddress.trim().length === 0) {
      pushViolation('MISSING_SAFE_ADDRESS_FOR_SEPARATION', 'emergencyGuardian.safeAddress', 'safeAddress is required when requireSeparationInputs=true');
    }
    if (!Array.isArray(input.safeOwners) || input.safeOwners.length === 0) {
      pushViolation('MISSING_SAFE_OWNERS_FOR_SEPARATION', 'emergencyGuardian.safeOwners', 'safeOwners array is required when requireSeparationInputs=true');
    }
    if (typeof input.deployerAddress !== 'string' || input.deployerAddress.trim().length === 0) {
      pushViolation('MISSING_DEPLOYER_FOR_SEPARATION', 'emergencyGuardian.deployerAddress', 'deployerAddress is required when requireSeparationInputs=true');
    }
  }

  const valid = violations.length === 0 && normalizedAddress !== null;
  return {
    status: valid ? 'VALID' : 'INVALID',
    valid,
    normalizedAddress,
    custodyType,
    namedResponder,
    violationCodes: [...codeSet],
    violations
  };
}
