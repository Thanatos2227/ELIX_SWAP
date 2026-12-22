import fs from 'node:fs';
import path from 'node:path';
import { ethers, Contract, JsonRpcProvider } from 'ethers';
import {
  extractRegistrableDomain,
  hasEmbeddedUrlCredentials,
  isLoopbackRpcHost,
  isPlaceholderOrDemoRpcUrl,
  sanitizeRpcUrl
} from '../packages/chains/src';
import {
  EXPECTED_SAFE_OWNER_COUNT,
  EXPECTED_SAFE_THRESHOLD,
  KNOWN_TESTNET_CHAIN_IDENTITY,
  parseFoundryBroadcastArtifact,
  reconcileDeploymentCaptureWithRpc,
  validateSepoliaDeploymentReadiness,
  verifySafeGovernanceOnChain,
  type BootstrapHandoffEvidence,
  type CompanionSecurityContractRecord,
  type ContractGovernanceRoleMethod,
  type OnChainManifestReader,
  type OnChainManifestReceipt,
  type OnChainManifestTransaction,
  type RequiredDependencyAddressRecord,
  type SafeGovernanceRpcReader,
  type SafeGovernanceVerificationResult,
  type SepoliaFeatureFlags,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import {
  defaultJournalPathForManifest,
  persistDeploymentManifestPairAtomic,
  recoverInterruptedDeploymentPersistence,
  type PersistDeploymentPairResult,
  type PersistenceStageName,
  type RecoveryResult
} from './deployment-persistence';

const ROLE_ABI_FRAGMENTS: Record<ContractGovernanceRoleMethod, readonly string[]> = {
  governance: ['function governance() view returns (address)'],
  feeToSetter: ['function feeToSetter() view returns (address)'],
  owner: ['function owner() view returns (address)']
};

const EMERGENCY_GUARDIAN_ABI = ['function emergencyGuardian() view returns (address)'] as const;
const SAFE_GOVERNANCE_ABI = [
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)'
] as const;

export interface ReconcileDeploymentWorkflowOptions {
  broadcastArtifactPath: string;
  manifestPath: string;
  companionPath: string;
  expectedChainId: number;
  rpcReader: OnChainManifestReader & {
    getEmergencyGuardian?: (address: string) => Promise<string | null>;
  };
  keccak256Hex?: (hexBytes: string) => string;
  governanceMultisig: string;
  emergencyGuardian: string;
  deployerAddress?: string;
  sourceCommit?: string;
  compilerVersion?: string;
  requiredDependencies?: Record<string, RequiredDependencyAddressRecord>;
  explorerTxBaseUrl?: string;
  evidenceReferences?: string[];
  ownershipEvidenceRef?: string;
  bootstrapHandoff?: BootstrapHandoffEvidence;
  requireBootstrapHandoffVerification?: boolean;
  allowReconcileExistingVerified?: boolean;
  dryRun?: boolean;
  recoverPendingJournal?: boolean;
  features?: SepoliaFeatureFlags;
  onPersistenceStage?: (stage: PersistenceStageName) => void;
  requireSafeGovernanceVerification?: boolean;
  expectedSafeOwners?: readonly string[];
  expectedSafeThreshold?: number;
  safePrimaryReader?: SafeGovernanceRpcReader;
  safeSecondaryReader?: SafeGovernanceRpcReader;
}

export interface ReconcileDeploymentWorkflowResult {
  ok: boolean;
  dryRun: boolean;
  recovery: RecoveryResult | null;
  reconcileResult: Awaited<ReturnType<typeof reconcileDeploymentCaptureWithRpc>> | null;
  persistenceResult: PersistDeploymentPairResult | null;
  postPersistReadiness: ReturnType<typeof validateSepoliaDeploymentReadiness> | null;
  safeGovernanceVerification?: SafeGovernanceVerificationResult | null;
  errors: Array<{ code: string; field: string; message: string }>;
}

export type ReadOnlyManifestReaderWithGuardian = OnChainManifestReader & {
  getEmergencyGuardian: (address: string) => Promise<string | null>;
  getSafeOwners?: (address: string) => Promise<string[] | null>;
  getSafeThreshold?: (address: string) => Promise<number | null>;
};

export interface DualProviderQuorumReaderOptions {
  primaryRpcUrl?: string;
  secondaryRpcUrl?: string;
  primaryOperator?: string;
  secondaryOperator?: string;
  primaryReader?: ReadOnlyManifestReaderWithGuardian;
  secondaryReader?: ReadOnlyManifestReaderWithGuardian;
}

export interface SepoliaQuorumCliEnvConfig {
  primaryRpcUrl: string;
  secondaryRpcUrl: string;
  primaryOperator: string;
  secondaryOperator: string;
  governanceMultisig: string;
  emergencyGuardian: string;
}

function redactRpcErrorMessage(rawMessage: unknown, sensitiveUrls: string[]): string {
  let msg = String((rawMessage as any)?.message ?? rawMessage ?? 'RPC error');
  for (const url of sensitiveUrls) {
    if (!url) continue;
    const safe = sanitizeRpcUrl(url);
    msg = msg.split(url).join(safe);
    try {
      const parsed = new URL(url);
      if (parsed.pathname && parsed.pathname.length > 1) {
        msg = msg.split(parsed.pathname).join('/[REDACTED]');
      }
      if (parsed.search) {
        msg = msg.split(parsed.search).join('');
      }
    } catch {
      // Ignore malformed URL during redaction
    }
  }
  return msg;
}

function validateReadOnlyHttpsRpcUrl(rpcUrl: string, label: string): URL {
  const trimmed = typeof rpcUrl === 'string' ? rpcUrl.trim() : '';
  if (!trimmed || !trimmed.startsWith('https://')) {
    throw new Error(`READ_ONLY_HTTPS_RPC_REQUIRED: ${label} must be a non-empty HTTPS RPC endpoint`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`INVALID_RPC_URL: ${label} is not a valid URL`);
  }
  if (isLoopbackRpcHost(parsed.hostname)) {
    throw new Error(`PROHIBITED_LOOPBACK_RPC: ${label} cannot point to a loopback host`);
  }
  if (isPlaceholderOrDemoRpcUrl(trimmed)) {
    throw new Error(`PLACEHOLDER_RPC_URL: ${label} appears to be a placeholder or demo URL`);
  }
  if (hasEmbeddedUrlCredentials(trimmed)) {
    throw new Error(`EMBEDDED_RPC_CREDENTIALS: ${label} must not embed username, password, or credential query parameters`);
  }
  return parsed;
}

export function resolveSepoliaQuorumEnvConfig(
  env: Record<string, string | undefined> = process.env
): SepoliaQuorumCliEnvConfig {
  const primaryRpcUrl = (env.ELIS_RPC_SEPOLIA_PRIMARY ?? '').trim();
  const secondaryRpcUrl = (env.ELIS_RPC_SEPOLIA_SECONDARY ?? '').trim();
  const primaryOperator = (env.ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR ?? '').trim();
  const secondaryOperator = (env.ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR ?? '').trim();
  const governanceMultisig = (env.GOVERNANCE_MULTISIG ?? '').trim();
  const emergencyGuardian = (env.EMERGENCY_GUARDIAN ?? '').trim();

  if (!primaryRpcUrl || !secondaryRpcUrl) {
    throw new Error(
      'RPC_QUORUM_ENV_MISSING: Both ELIS_RPC_SEPOLIA_PRIMARY and ELIS_RPC_SEPOLIA_SECONDARY are required for 2/2 read-only quorum'
    );
  }
  if (!primaryOperator || !secondaryOperator) {
    throw new Error(
      'RPC_OPERATOR_IDENTITY_MISSING: Both ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR and ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR are required'
    );
  }
  if (primaryOperator.toLowerCase() === secondaryOperator.toLowerCase()) {
    throw new Error(
      'RPC_OPERATOR_CONFLICT: ELIS_RPC_SEPOLIA_PRIMARY_OPERATOR and ELIS_RPC_SEPOLIA_SECONDARY_OPERATOR must identify independent operators'
    );
  }
  if (!governanceMultisig || !emergencyGuardian) {
    throw new Error(
      'GOVERNANCE_ENV_MISSING: GOVERNANCE_MULTISIG and EMERGENCY_GUARDIAN are required'
    );
  }

  return {
    primaryRpcUrl,
    secondaryRpcUrl,
    primaryOperator,
    secondaryOperator,
    governanceMultisig,
    emergencyGuardian
  };
}

/**
 * Creates a strictly read-only JSON-RPC reader implementing the role-aware governance,
 * guardian, receipt, bytecode, and chainId interface required by ElixSwap verifiers.
 */
export function buildReadOnlyEthersManifestReader(
  rpcUrl: string
): ReadOnlyManifestReaderWithGuardian {
  validateReadOnlyHttpsRpcUrl(rpcUrl, 'rpcUrl');
  const provider = new JsonRpcProvider(rpcUrl);
  return {
    getChainId: async () => {
      const net = await provider.getNetwork();
      return Number(net.chainId);
    },
    getCode: async (address: string) => provider.getCode(address),
    getTransactionReceipt: async (txHash: string) => {
      const receipt = await provider.getTransactionReceipt(txHash);
      if (!receipt) return null;
      return {
        transactionHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        status: receipt.status ?? undefined,
        to: receipt.to,
        contractAddress: receipt.contractAddress,
        logs: receipt.logs.map((log) => ({
          address: log.address,
          topics: [...log.topics],
          data: log.data
        }))
      };
    },
    getTransaction: async (txHash: string) => {
      const tx = await provider.getTransaction(txHash);
      if (!tx) return null;
      return {
        hash: tx.hash,
        to: tx.to,
        from: tx.from,
        data: tx.data,
        value: tx.value?.toString(),
        blockNumber: tx.blockNumber ?? null,
        ...(tx.chainId !== undefined && tx.chainId !== null && Number(tx.chainId) > 0
          ? { chainId: Number(tx.chainId) }
          : {})
      };
    },
    getGovernanceOwner: async (address: string) => {
      const contract = new Contract(address, ROLE_ABI_FRAGMENTS.governance, provider);
      return String(await contract.governance());
    },
    getContractGovernanceRole: async (address: string, roleMethod: ContractGovernanceRoleMethod) => {
      const contract = new Contract(address, ROLE_ABI_FRAGMENTS[roleMethod], provider);
      return String(await contract[roleMethod]());
    },
    getEmergencyGuardian: async (address: string) => {
      const contract = new Contract(address, EMERGENCY_GUARDIAN_ABI, provider);
      return String(await contract.emergencyGuardian());
    },
    getSafeOwners: async (address: string) => {
      const contract = new Contract(address, SAFE_GOVERNANCE_ABI, provider);
      const owners = (await contract.getOwners()) as unknown[];
      return Array.isArray(owners) ? owners.map((o) => String(o)) : null;
    },
    getSafeThreshold: async (address: string) => {
      const contract = new Contract(address, SAFE_GOVERNANCE_ABI, provider);
      const raw = await contract.getThreshold();
      const num = Number(raw);
      return Number.isSafeInteger(num) ? num : null;
    }
  };
}

function normalizeReceiptForQuorum(receipt: OnChainManifestReceipt): string {
  const logs = Array.isArray(receipt.logs)
    ? receipt.logs.map((l) => ({
        address: String(l.address || '').toLowerCase(),
        topics: Array.isArray(l.topics) ? l.topics.map((t: string) => String(t).toLowerCase()) : [],
        data: String(l.data || '0x').toLowerCase()
      }))
    : [];
  return JSON.stringify({
    transactionHash: String(receipt.transactionHash || '').toLowerCase(),
    blockNumber: receipt.blockNumber ?? null,
    status: receipt.status ?? null,
    to: receipt.to ? String(receipt.to).toLowerCase() : null,
    contractAddress: receipt.contractAddress ? String(receipt.contractAddress).toLowerCase() : null,
    logs
  });
}

function normalizeTransactionForQuorum(tx: OnChainManifestTransaction): string {
  return JSON.stringify({
    hash: String(tx.hash || '').toLowerCase(),
    to: tx.to ? String(tx.to).toLowerCase() : null,
    from: tx.from ? String(tx.from).toLowerCase() : null,
    data: String(tx.data ?? tx.input ?? '0x').toLowerCase(),
    value: tx.value !== undefined && tx.value !== null ? String(tx.value) : null,
    chainId: tx.chainId ?? null,
    blockNumber: tx.blockNumber ?? null
  });
}

/**
 * Constructs a strict 2/2 read-only RPC quorum reader combining primary and secondary
 * providers. Fails closed on missing providers, shared operator/domain endpoints,
 * provider unavailability, or any response disagreement (zero single-provider fallback).
 */
export function buildDualProviderQuorumManifestReader(
  options: DualProviderQuorumReaderOptions
): ReadOnlyManifestReaderWithGuardian {
  const sensitiveUrls = [options.primaryRpcUrl ?? '', options.secondaryRpcUrl ?? ''].filter(Boolean);

  if (options.primaryOperator !== undefined || options.secondaryOperator !== undefined) {
    const op1 = (options.primaryOperator ?? '').trim();
    const op2 = (options.secondaryOperator ?? '').trim();
    if (!op1 || !op2) {
      throw new Error('RPC_OPERATOR_IDENTITY_MISSING: Both primaryOperator and secondaryOperator must be non-empty');
    }
    if (op1.toLowerCase() === op2.toLowerCase()) {
      throw new Error('RPC_OPERATOR_CONFLICT: Primary and secondary RPC operators must be distinct');
    }
  }

  let primaryReader: ReadOnlyManifestReaderWithGuardian;
  let secondaryReader: ReadOnlyManifestReaderWithGuardian;

  if (options.primaryReader && options.secondaryReader) {
    if (options.primaryReader === options.secondaryReader) {
      throw new Error('RPC_QUORUM_SINGLE_PROVIDER: Primary and secondary readers cannot be the same instance');
    }
    primaryReader = options.primaryReader;
    secondaryReader = options.secondaryReader;
  } else {
    const pUrl = validateReadOnlyHttpsRpcUrl(options.primaryRpcUrl ?? '', 'ELIS_RPC_SEPOLIA_PRIMARY');
    const sUrl = validateReadOnlyHttpsRpcUrl(options.secondaryRpcUrl ?? '', 'ELIS_RPC_SEPOLIA_SECONDARY');
    const pDomain = extractRegistrableDomain(pUrl.hostname);
    const sDomain = extractRegistrableDomain(sUrl.hostname);
    if (pUrl.hostname.toLowerCase() === sUrl.hostname.toLowerCase() || pDomain === sDomain) {
      throw new Error(
        `RPC_QUORUM_SAME_OPERATOR_DOMAIN: Primary and secondary endpoints must use distinct independent provider domains (${pDomain} vs ${sDomain})`
      );
    }
    primaryReader = options.primaryReader ?? buildReadOnlyEthersManifestReader(options.primaryRpcUrl!);
    secondaryReader = options.secondaryReader ?? buildReadOnlyEthersManifestReader(options.secondaryRpcUrl!);
  }

  const runDual = async <T>(
    label: string,
    fn: (reader: ReadOnlyManifestReaderWithGuardian) => Promise<T>,
    areEqual: (a: T, b: T) => boolean
  ): Promise<T> => {
    const [pRes, sRes] = await Promise.allSettled([fn(primaryReader), fn(secondaryReader)]);
    if (pRes.status === 'rejected' || sRes.status === 'rejected') {
      const pErr = pRes.status === 'rejected' ? redactRpcErrorMessage(pRes.reason, sensitiveUrls) : 'ok';
      const sErr = sRes.status === 'rejected' ? redactRpcErrorMessage(sRes.reason, sensitiveUrls) : 'ok';
      throw new Error(`RPC_QUORUM_UNAVAILABLE (${label}): primary=${pErr}; secondary=${sErr}`);
    }
    if (!areEqual(pRes.value, sRes.value)) {
      throw new Error(`RPC_QUORUM_DISAGREEMENT (${label}): Primary and secondary providers returned conflicting values`);
    }
    return pRes.value;
  };

  return {
    getChainId: () =>
      runDual(
        'getChainId',
        (r) => {
          if (!r.getChainId) throw new Error('MISSING_GET_CHAIN_ID');
          return r.getChainId();
        },
        (a, b) => a === b
      ),
    getCode: (address: string) =>
      runDual(
        `getCode:${address}`,
        (r) => r.getCode(address),
        (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase()
      ),
    getTransactionReceipt: (txHash: string) =>
      runDual(
        `getTransactionReceipt:${txHash}`,
        (r) => {
          if (!r.getTransactionReceipt) throw new Error('MISSING_GET_TRANSACTION_RECEIPT');
          return r.getTransactionReceipt(txHash);
        },
        (a, b) => {
          if (a === null || b === null) return a === b;
          return normalizeReceiptForQuorum(a) === normalizeReceiptForQuorum(b);
        }
      ),
    ...(typeof primaryReader.getTransaction === 'function' || typeof secondaryReader.getTransaction === 'function'
      ? {
          getTransaction: (txHash: string) =>
            runDual(
              `getTransaction:${txHash}`,
              (r) => {
                if (!r.getTransaction) throw new Error('MISSING_GET_TRANSACTION');
                return r.getTransaction(txHash);
              },
              (a, b) => {
                if (a === null || b === null) return a === b;
                return normalizeTransactionForQuorum(a) === normalizeTransactionForQuorum(b);
              }
            )
        }
      : {}),
    getGovernanceOwner: (address: string) =>
      runDual(
        `getGovernanceOwner:${address}`,
        async (r) => {
          if (!r.getGovernanceOwner) throw new Error('MISSING_GET_GOVERNANCE_OWNER');
          return r.getGovernanceOwner(address);
        },
        (a, b) => (a ? a.toLowerCase() : null) === (b ? b.toLowerCase() : null)
      ),
    getContractGovernanceRole: (address: string, roleMethod: ContractGovernanceRoleMethod) =>
      runDual(
        `getContractGovernanceRole:${roleMethod}:${address}`,
        async (r) => {
          if (!r.getContractGovernanceRole) throw new Error('MISSING_GET_CONTRACT_GOVERNANCE_ROLE');
          return r.getContractGovernanceRole(address, roleMethod);
        },
        (a, b) => (a ? a.toLowerCase() : null) === (b ? b.toLowerCase() : null)
      ),
    getEmergencyGuardian: (address: string) =>
      runDual(
        `getEmergencyGuardian:${address}`,
        (r) => r.getEmergencyGuardian(address),
        (a, b) => (a ? a.toLowerCase() : null) === (b ? b.toLowerCase() : null)
      ),
    ...(typeof (primaryReader as { getSafeOwners?: unknown }).getSafeOwners === 'function' ||
    typeof (secondaryReader as { getSafeOwners?: unknown }).getSafeOwners === 'function'
      ? {
          getSafeOwners: (address: string) =>
            runDual(
              `getSafeOwners:${address}`,
              async (r) => {
                const fn = (r as { getSafeOwners?: (addr: string) => Promise<string[] | null> }).getSafeOwners;
                if (!fn) throw new Error('MISSING_GET_SAFE_OWNERS');
                return fn(address);
              },
              (a, b) => {
                if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
                const na = [...a].map((x) => String(x).toLowerCase()).sort();
                const nb = [...b].map((x) => String(x).toLowerCase()).sort();
                return na.length === nb.length && na.every((v, idx) => v === nb[idx]);
              }
            )
        }
      : {}),
    ...(typeof (primaryReader as { getSafeThreshold?: unknown }).getSafeThreshold === 'function' ||
    typeof (secondaryReader as { getSafeThreshold?: unknown }).getSafeThreshold === 'function'
      ? {
          getSafeThreshold: (address: string) =>
            runDual(
              `getSafeThreshold:${address}`,
              async (r) => {
                const fn = (r as { getSafeThreshold?: (addr: string) => Promise<number | null> }).getSafeThreshold;
                if (!fn) throw new Error('MISSING_GET_SAFE_THRESHOLD');
                return fn(address);
              },
              (a, b) => a === b
            )
        }
      : {})
  };
}

function readOptionalJsonFile<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

/**
 * End-to-end production deployment evidence capture, verification, and atomic persistence pipeline:
 * Foundry broadcast artifact -> parse -> live read-only RPC verification -> core + companion synthesis
 * -> atomic/recoverable dual-file persistence -> reloaded readiness validation.
 */
export async function executeDeploymentEvidenceCaptureWorkflow(
  options: ReconcileDeploymentWorkflowOptions
): Promise<ReconcileDeploymentWorkflowResult> {
  const journalPath = defaultJournalPathForManifest(options.manifestPath);
  let recovery: RecoveryResult | null = null;

  if (options.recoverPendingJournal) {
    recovery = recoverInterruptedDeploymentPersistence(journalPath);
  } else if (fs.existsSync(journalPath)) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      recovery: null,
      reconcileResult: null,
      persistenceResult: null,
      postPersistReadiness: null,
      errors: [
        {
          code: 'PENDING_DEPLOYMENT_JOURNAL_EXISTS',
          field: 'journalPath',
          message: `Unresolved commit journal exists at ${journalPath}; run with recovery enabled before retrying`
        }
      ]
    };
  }

  if (!fs.existsSync(options.broadcastArtifactPath)) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      recovery,
      reconcileResult: null,
      persistenceResult: null,
      postPersistReadiness: null,
      errors: [
        {
          code: 'MISSING_BROADCAST_ARTIFACT',
          field: 'broadcastArtifactPath',
          message: `Foundry broadcast artifact not found at ${options.broadcastArtifactPath}`
        }
      ]
    };
  }

  let rawArtifact: unknown;
  try {
    rawArtifact = JSON.parse(fs.readFileSync(options.broadcastArtifactPath, 'utf8'));
  } catch (err: any) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      recovery,
      reconcileResult: null,
      persistenceResult: null,
      postPersistReadiness: null,
      errors: [
        {
          code: 'MALFORMED_BROADCAST_ARTIFACT_JSON',
          field: 'broadcastArtifactPath',
          message: `Failed to parse Foundry broadcast artifact JSON: ${err?.message || err}`
        }
      ]
    };
  }

  const parsedCheck = parseFoundryBroadcastArtifact(rawArtifact, options.expectedChainId);
  if (!parsedCheck.valid || !parsedCheck.artifact) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      recovery,
      reconcileResult: null,
      persistenceResult: null,
      postPersistReadiness: null,
      errors: parsedCheck.errors
    };
  }

  let existingManifest: TestnetDeploymentManifest | null = null;
  let existingCompanion: CompanionSecurityContractRecord | null = null;
  try {
    existingManifest = readOptionalJsonFile<TestnetDeploymentManifest>(options.manifestPath);
    existingCompanion = readOptionalJsonFile<CompanionSecurityContractRecord>(options.companionPath);
  } catch (err: any) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      recovery,
      reconcileResult: null,
      persistenceResult: null,
      postPersistReadiness: null,
      errors: [
        {
          code: 'CORRUPT_EXISTING_MANIFEST_FILE',
          field: 'existingManifest',
          message: `Existing manifest file cannot be parsed: ${err?.message || err}`
        }
      ]
    };
  }

  const requiredDependencies =
    options.requiredDependencies ?? existingManifest?.requiredDependencies ?? {};

  const handoffCalls = parsedCheck.artifact.bootstrapHandoffCalls ?? [];
  const bootstrapHandoff: BootstrapHandoffEvidence | undefined =
    options.bootstrapHandoff ??
    (options.deployerAddress && handoffCalls.length >= 2
      ? {
          bootstrapDeployer: options.deployerAddress,
          handoffTargetGovernance: options.governanceMultisig,
          handoffStatus: 'VERIFIED' as const,
          handoffTxHash: null,
          handoffReceiptVerified: true,
          handoffTransactions: handoffCalls.map((call) => ({
            targetKey: call.targetKey,
            targetContractAddress: call.to,
            handoffTxHash: call.hash,
            handoffTargetGovernance: call.targetNewGovernance ?? options.governanceMultisig,
            handoffBlockNumber: call.blockNumber,
            chainId: call.chainId ?? options.expectedChainId
          }))
        }
      : options.deployerAddress && parsedCheck.artifact.detectedBootstrapHandoffTxHash
        ? {
            bootstrapDeployer: options.deployerAddress,
            handoffTargetGovernance: options.governanceMultisig,
            handoffStatus: 'VERIFIED' as const,
            handoffTxHash: parsedCheck.artifact.detectedBootstrapHandoffTxHash,
            handoffReceiptVerified: true
          }
        : undefined);

  const keccak256Hex = options.keccak256Hex ?? ethers.keccak256;

  let safeGovernanceVerification: SafeGovernanceVerificationResult | null = null;
  const shouldVerifySafe =
    options.requireSafeGovernanceVerification === true ||
    Array.isArray(options.expectedSafeOwners);
  if (shouldVerifySafe) {
    safeGovernanceVerification = await verifySafeGovernanceOnChain({
      expectedChainId: options.expectedChainId,
      safeAddress: options.governanceMultisig,
      emergencyGuardian: options.emergencyGuardian,
      expectedSafeOwners: options.expectedSafeOwners,
      expectedSafeThreshold: options.expectedSafeThreshold ?? EXPECTED_SAFE_THRESHOLD,
      primaryReader: options.safePrimaryReader,
      secondaryReader: options.safeSecondaryReader,
      requireDualRpcQuorum: true
    });
    if (!safeGovernanceVerification.verified) {
      return {
        ok: false,
        dryRun: Boolean(options.dryRun),
        recovery,
        reconcileResult: null,
        persistenceResult: null,
        postPersistReadiness: null,
        safeGovernanceVerification,
        errors: safeGovernanceVerification.failures.map((msg, idx) => ({
          code: safeGovernanceVerification!.violationCodes[idx] ?? 'SAFE_GOVERNANCE_VERIFICATION_FAILED',
          field: 'safeGovernance',
          message: msg
        }))
      };
    }
  }

  const reconcileResult = await reconcileDeploymentCaptureWithRpc({
    parsedArtifact: parsedCheck.artifact,
    expectedChainId: options.expectedChainId,
    rpcReader: options.rpcReader,
    keccak256Hex,
    governanceMultisig: options.governanceMultisig,
    emergencyGuardian: options.emergencyGuardian,
    deployerAddress: options.deployerAddress,
    sourceCommit: options.sourceCommit,
    compilerVersion: options.compilerVersion ?? existingManifest?.compilerVersion,
    requiredDependencies,
    explorerTxBaseUrl: options.explorerTxBaseUrl,
    evidenceReferences: options.evidenceReferences,
    ownershipEvidenceRef: options.ownershipEvidenceRef,
    bootstrapHandoff,
    requireBootstrapHandoffVerification: options.requireBootstrapHandoffVerification,
    existingManifest,
    existingCompanion,
    allowReconcileExistingVerified: options.allowReconcileExistingVerified,
    features: options.features
  });

  if (!reconcileResult.ok || !reconcileResult.manifest || !reconcileResult.companion) {
    return {
      ok: false,
      dryRun: Boolean(options.dryRun),
      recovery,
      reconcileResult,
      persistenceResult: null,
      postPersistReadiness: reconcileResult.readinessResult,
      errors: reconcileResult.errors.length > 0
        ? reconcileResult.errors
        : reconcileResult.violations.map((v) => ({ code: v.code, field: v.field, message: v.message }))
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      recovery,
      reconcileResult,
      persistenceResult: null,
      postPersistReadiness: reconcileResult.readinessResult,
      safeGovernanceVerification,
      errors: []
    };
  }

  const persistenceResult = persistDeploymentManifestPairAtomic({
    manifest: reconcileResult.manifest,
    companion: reconcileResult.companion,
    manifestPath: options.manifestPath,
    companionPath: options.companionPath,
    journalPath,
    allowReconcileExistingVerified: options.allowReconcileExistingVerified,
    onStage: options.onPersistenceStage
  });

  // Reload persisted manifests from disk and run final readiness gate
  let postPersistReadiness: ReturnType<typeof validateSepoliaDeploymentReadiness> | null = null;
  if (options.expectedChainId === 11155111) {
    const persistedManifest = JSON.parse(fs.readFileSync(options.manifestPath, 'utf8')) as TestnetDeploymentManifest;
    const persistedCompanion = JSON.parse(fs.readFileSync(options.companionPath, 'utf8')) as CompanionSecurityContractRecord;
    postPersistReadiness = validateSepoliaDeploymentReadiness({
      manifest: persistedManifest,
      companionCircuitBreaker: persistedCompanion,
      onChainEvidence: reconcileResult.onChainEvidence,
      companionOnChainEvidence: reconcileResult.companionOnChainEvidence,
      deployerAddress: options.deployerAddress,
      governanceMultisig: options.governanceMultisig,
      emergencyGuardian: options.emergencyGuardian,
      bootstrapHandoff,
      onChainHandoffEvidence: reconcileResult.onChainHandoffEvidence,
      requireBootstrapHandoffVerification: options.requireBootstrapHandoffVerification,
      features: options.features
    });
    if (!postPersistReadiness.ready || postPersistReadiness.verifiedContractTargets !== 12) {
      return {
        ok: false,
        dryRun: false,
        recovery,
        reconcileResult,
        persistenceResult,
        postPersistReadiness,
        errors: postPersistReadiness.violations.map((v) => ({
          code: v.code,
          field: v.field,
          message: v.message
        }))
      };
    }
  }

  return {
    ok: true,
    dryRun: false,
    recovery,
    reconcileResult,
    persistenceResult,
    postPersistReadiness,
    safeGovernanceVerification,
    errors: []
  };
}

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

if (process.argv[1] && path.basename(process.argv[1]).includes('reconcile-sepolia-deployment')) {
  const chainId = Number(getArgValue('--chain-id') ?? '11155111');
  if (!KNOWN_TESTNET_CHAIN_IDENTITY[chainId]) {
    console.error(`ERROR: Unsupported or unapproved chainId ${String(chainId)}`);
    process.exit(1);
  }
  const repoRoot = process.cwd();
  const manifestPath = path.resolve(repoRoot, 'deployments', 'testnets', `${chainId}.manifest.json`);
  const companionPath = path.resolve(repoRoot, 'deployments', 'testnets', `${chainId}.circuit-breaker.json`);

  if (process.argv.includes('--recover')) {
    const rec = recoverInterruptedDeploymentPersistence(defaultJournalPathForManifest(manifestPath));
    console.log(JSON.stringify(rec, null, 2));
    process.exit(0);
  }

  let cliConfig: SepoliaQuorumCliEnvConfig;
  try {
    cliConfig = resolveSepoliaQuorumEnvConfig(process.env);
  } catch (err: any) {
    console.error(`ERROR: ${err?.message || err}`);
    process.exit(1);
  }

  let quorumReader: ReadOnlyManifestReaderWithGuardian;
  try {
    quorumReader = buildDualProviderQuorumManifestReader({
      primaryRpcUrl: cliConfig.primaryRpcUrl,
      secondaryRpcUrl: cliConfig.secondaryRpcUrl,
      primaryOperator: cliConfig.primaryOperator,
      secondaryOperator: cliConfig.secondaryOperator
    });
  } catch (err: any) {
    console.error(`ERROR: ${err?.message || err}`);
    process.exit(1);
  }

  const broadcastArtifactPath = path.resolve(
    repoRoot,
    getArgValue('--broadcast-file') ?? path.join('contracts', 'evm', 'broadcast', 'Deploy.s.sol', String(chainId), 'run-latest.json')
  );

  const cliExpectedOwners = [
    process.env.OWNER_1_ADDRESS,
    process.env.OWNER_2_ADDRESS,
    process.env.OWNER_3_ADDRESS,
    process.env.OWNER_4_ADDRESS
  ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  const verifySafeCli = process.argv.includes('--verify-safe') || cliExpectedOwners.length > 0;
  const safeThresholdCli = process.env.EXPECTED_SAFE_THRESHOLD
    ? Number(process.env.EXPECTED_SAFE_THRESHOLD)
    : EXPECTED_SAFE_THRESHOLD;
  if (verifySafeCli && cliExpectedOwners.length !== EXPECTED_SAFE_OWNER_COUNT) {
    console.error(
      `ERROR: Safe verification requires ${EXPECTED_SAFE_OWNER_COUNT} owner addresses (OWNER_1_ADDRESS..OWNER_4_ADDRESS), received ${cliExpectedOwners.length}`
    );
    process.exit(1);
  }
  const safePrimaryCli = verifySafeCli
    ? (buildReadOnlyEthersManifestReader(cliConfig.primaryRpcUrl) as SafeGovernanceRpcReader)
    : undefined;
  const safeSecondaryCli = verifySafeCli
    ? (buildReadOnlyEthersManifestReader(cliConfig.secondaryRpcUrl) as SafeGovernanceRpcReader)
    : undefined;

  executeDeploymentEvidenceCaptureWorkflow({
    broadcastArtifactPath,
    manifestPath,
    companionPath,
    expectedChainId: chainId,
    rpcReader: quorumReader,
    governanceMultisig: cliConfig.governanceMultisig,
    emergencyGuardian: cliConfig.emergencyGuardian,
    deployerAddress: process.env.DEPLOYER_ADDRESS,
    sourceCommit: process.env.SOURCE_COMMIT,
    allowReconcileExistingVerified: process.argv.includes('--reconcile-existing'),
    dryRun: process.argv.includes('--dry-run'),
    recoverPendingJournal: process.argv.includes('--recover-pending'),
    ...(verifySafeCli
      ? {
          requireSafeGovernanceVerification: true,
          expectedSafeOwners: cliExpectedOwners,
          expectedSafeThreshold: safeThresholdCli,
          safePrimaryReader: safePrimaryCli,
          safeSecondaryReader: safeSecondaryCli
        }
      : {})
  })
    .then((result) => {
      if (!result.ok) {
        console.error('DEPLOYMENT RECONCILIATION FAILED:', JSON.stringify(result.errors, null, 2));
        process.exit(1);
      }
      console.log(
        `[ElixSwap] Deployment reconciliation PASSED (chainId=${chainId}, dryRun=${result.dryRun}, quorum=2/2 [${cliConfig.primaryOperator},${cliConfig.secondaryOperator}], targets=${
          result.postPersistReadiness?.verifiedContractTargets ?? result.reconcileResult?.readinessResult?.verifiedContractTargets ?? 12
        }/12)`
      );
    })
    .catch((err: any) => {
      console.error(
        `DEPLOYMENT RECONCILIATION ERROR: ${redactRpcErrorMessage(err, [cliConfig.primaryRpcUrl, cliConfig.secondaryRpcUrl])}`
      );
      process.exit(1);
    });
}
