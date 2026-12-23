import { validateEvmAddress } from './addressValidator';
import { isPermit2Supported } from './protocols/permit2';
import {
  COMPANION_SECURITY_CONTRACTS,
  DEPLOY_SCRIPT_CONTRACT_MAPPINGS,
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  KNOWN_TESTNET_CHAIN_IDENTITY,
  REQUIRED_ELIS_MANIFEST_CONTRACTS,
  createEmptyCompanionCircuitBreakerRecord,
  createEmptyTestnetManifest,
  isAnvilDevelopmentAddress,
  isZeroOrSyntheticPlaceholderAddress,
  serializeCompanionSecurityRecordSafe,
  serializeDeploymentManifestSafe,
  validateBoundOnChainManifestEvidence,
  validateCompanionSecurityContractEvidence,
  validateGovernanceAndDeployerConfig,
  validateSepoliaDeploymentReadiness,
  validateTestnetDeploymentManifest,
  verifyBootstrapHandoffOnChainEvidence,
  verifyCompanionContractOnChainEvidence,
  verifyManifestAgainstOnChainEvidence,
  type BootstrapHandoffEvidence,
  type CompanionOnChainVerificationResult,
  type CompanionSecurityContractRecord,
  type ContractDeploymentRecord,
  type ElisManifestContractKey,
  type ManifestValidationViolation,
  type OnChainBootstrapHandoffVerificationResult,
  type OnChainManifestReader,
  type OnChainManifestVerificationResult,
  type RequiredDependencyAddressRecord,
  type SepoliaDeploymentReadinessResult,
  type SepoliaFeatureFlags,
  type TestnetDeploymentManifest
} from './deploymentManifest';

const TX_HASH_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ZERO_TX_HASH = '0x' + '0'.repeat(64);
const HEX_ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS_LOWER = '0x' + '0'.repeat(40);
const GIT_SHA_40_REGEX = /^[0-9a-fA-F]{40}$/;
const EMPTY_CODE_KECCAK256 = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

export interface CaptureValidationError {
  code: string;
  field: string;
  message: string;
}

export interface ParsedFoundryDeployedContract {
  deployOrder: number;
  deployScriptField: string;
  contractName: string;
  manifestTarget: 'core' | 'companion';
  manifestKey: ElisManifestContractKey | 'circuitBreaker';
  address: string;
  deploymentTxHash: string;
  deploymentBlockNumber: number;
  transactionIndex: number;
}

export interface ParsedFoundryCallTransaction {
  hash: string;
  to: string | null;
  functionSignature: string | null;
  contractName: string | null;
  blockNumber: number;
  arguments: unknown[] | null;
}

export interface ParsedFoundryBootstrapHandoffCall {
  hash: string;
  to: string;
  targetKey: 'treasury' | 'feeController';
  targetContractName: string;
  functionSignature: string;
  targetNewGovernance: string | null;
  blockNumber: number;
  chainId?: number;
}

export interface ParsedFoundryDeploymentArtifact {
  chainId: number;
  commit: string | null;
  deploymentTimestampIso: string;
  coreContracts: Record<ElisManifestContractKey, ParsedFoundryDeployedContract>;
  companionContract: ParsedFoundryDeployedContract;
  all12Contracts: ParsedFoundryDeployedContract[];
  callTransactions: ParsedFoundryCallTransaction[];
  bootstrapHandoffCalls: ParsedFoundryBootstrapHandoffCall[];
  detectedBootstrapHandoffTxHash: string | null;
}

export interface FoundryBroadcastParseResult {
  valid: boolean;
  errors: CaptureValidationError[];
  artifact: ParsedFoundryDeploymentArtifact | null;
}

function parsePositiveIntegerField(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 16);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
  }
  return null;
}

function parseReceiptStatus(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 16);
      return Number.isSafeInteger(parsed) ? parsed : null;
    }
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isSafeInteger(parsed) ? parsed : null;
    }
  }
  return null;
}

function parseTimestampIso(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const d = new Date(raw.trim());
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function normalizeContractAddress(raw: unknown, field: string, errors: CaptureValidationError[]): string | null {
  if (typeof raw !== 'string' || !HEX_ADDRESS_REGEX.test(raw.trim())) {
    errors.push({
      code: 'INVALID_ARTIFACT_CONTRACT_ADDRESS',
      field,
      message: `Invalid EVM contract address "${String(raw)}" at ${field}`
    });
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === ZERO_ADDRESS_LOWER) {
    errors.push({
      code: 'ZERO_ARTIFACT_CONTRACT_ADDRESS',
      field,
      message: `Contract address cannot be zero address at ${field}`
    });
    return null;
  }
  try {
    return validateEvmAddress(trimmed, field);
  } catch (err: any) {
    errors.push({
      code: 'PROHIBITED_ARTIFACT_CONTRACT_ADDRESS',
      field,
      message: err?.message || `Prohibited contract address at ${field}`
    });
    return null;
  }
}

export function parseFoundryBroadcastArtifact(
  rawArtifact: unknown,
  expectedChainId: number
): FoundryBroadcastParseResult {
  const errors: CaptureValidationError[] = [];

  if (!isPlainObject(rawArtifact)) {
    return {
      valid: false,
      errors: [{ code: 'MALFORMED_BROADCAST_ARTIFACT', field: 'artifact', message: 'Foundry broadcast artifact must be a plain JSON object' }],
      artifact: null
    };
  }

  const parsedChain = parsePositiveIntegerField(rawArtifact.chain ?? rawArtifact.chainId);
  if (!parsedChain) {
    errors.push({
      code: 'INVALID_ARTIFACT_CHAIN_ID',
      field: 'chain',
      message: `Broadcast artifact missing valid positive chain ID (found ${String(rawArtifact.chain ?? rawArtifact.chainId)})`
    });
  } else if (parsedChain !== expectedChainId) {
    errors.push({
      code: 'ARTIFACT_CHAIN_ID_MISMATCH',
      field: 'chain',
      message: `Broadcast artifact chainId ${parsedChain} mismatches expected chainId ${expectedChainId}`
    });
  }

  const txs = rawArtifact.transactions;
  const receipts = rawArtifact.receipts;
  if (!Array.isArray(txs) || txs.length === 0) {
    errors.push({
      code: 'MISSING_ARTIFACT_TRANSACTIONS',
      field: 'transactions',
      message: 'Broadcast artifact must contain a non-empty transactions array'
    });
  }
  if (!Array.isArray(receipts) || receipts.length === 0) {
    errors.push({
      code: 'MISSING_ARTIFACT_RECEIPTS',
      field: 'receipts',
      message: 'Broadcast artifact must contain a non-empty receipts array'
    });
  }
  if (!Array.isArray(txs) || !Array.isArray(receipts)) {
    return { valid: false, errors, artifact: null };
  }

  const receiptByHash = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < receipts.length; i++) {
    const rec = receipts[i];
    if (!isPlainObject(rec)) {
      errors.push({
        code: 'MALFORMED_ARTIFACT_RECEIPT',
        field: `receipts[${i}]`,
        message: 'Broadcast receipt entry must be a JSON object'
      });
      continue;
    }
    const rawHash = rec.transactionHash ?? rec.hash;
    if (typeof rawHash !== 'string' || !TX_HASH_REGEX.test(rawHash) || rawHash.toLowerCase() === ZERO_TX_HASH) {
      errors.push({
        code: 'INVALID_RECEIPT_TX_HASH',
        field: `receipts[${i}].transactionHash`,
        message: `Broadcast receipt missing valid non-zero transactionHash`
      });
      continue;
    }
    const lowerHash = rawHash.toLowerCase();
    if (receiptByHash.has(lowerHash)) {
      errors.push({
        code: 'DUPLICATE_ARTIFACT_RECEIPT',
        field: `receipts[${i}].transactionHash`,
        message: `Duplicate broadcast receipt entry for tx ${rawHash}`
      });
      continue;
    }
    receiptByHash.set(lowerHash, rec);
  }

  const mappingByName = new Map(DEPLOY_SCRIPT_CONTRACT_MAPPINGS.map((m) => [m.contractName, m]));
  const deployedByKey = new Map<string, ParsedFoundryDeployedContract>();
  const seenAddresses = new Map<string, string>();
  const seenDeployTxHashes = new Map<string, string>();
  const callTransactions: ParsedFoundryCallTransaction[] = [];
  const rawTransferGovCalls: Array<{
    hash: string;
    to: string | null;
    fnSig: string;
    blockNumber: number;
    args: unknown[] | null;
    index: number;
  }> = [];

  for (let i = 0; i < txs.length; i++) {
    const tx = txs[i];
    if (!isPlainObject(tx)) {
      errors.push({
        code: 'MALFORMED_ARTIFACT_TRANSACTION',
        field: `transactions[${i}]`,
        message: 'Broadcast transaction entry must be a JSON object'
      });
      continue;
    }

    const txType = typeof tx.transactionType === 'string' ? tx.transactionType.toUpperCase() : '';
    const txHash = typeof tx.hash === 'string' ? tx.hash.trim() : '';
    if (!TX_HASH_REGEX.test(txHash) || txHash.toLowerCase() === ZERO_TX_HASH) {
      errors.push({
        code: 'MISSING_OR_INVALID_TX_HASH',
        field: `transactions[${i}].hash`,
        message: `Broadcast transaction[${i}] missing valid non-zero hash`
      });
      continue;
    }

    const innerTx = isPlainObject(tx.transaction) ? tx.transaction : null;
    if (innerTx && innerTx.chainId !== undefined) {
      const txChainId = parsePositiveIntegerField(innerTx.chainId);
      if (txChainId !== null && txChainId !== expectedChainId) {
        errors.push({
          code: 'ARTIFACT_TX_CHAIN_ID_MISMATCH',
          field: `transactions[${i}].transaction.chainId`,
          message: `Transaction ${txHash} chainId ${txChainId} mismatches expected ${expectedChainId}`
        });
      }
    }

    const receipt = receiptByHash.get(txHash.toLowerCase());
    if (!receipt) {
      errors.push({
        code: 'MISSING_DEPLOYMENT_RECEIPT',
        field: `transactions[${i}]`,
        message: `No matching receipt found in broadcast artifact for tx ${txHash}`
      });
      continue;
    }

    const status = parseReceiptStatus(receipt.status);
    if (status !== 1) {
      errors.push({
        code: 'FAILED_DEPLOYMENT_RECEIPT',
        field: `receipts[${txHash}].status`,
        message: `Transaction ${txHash} receipt status is ${String(receipt.status)}, expected 1`
      });
    }

    const blockNumber = parsePositiveIntegerField(receipt.blockNumber);
    if (!blockNumber) {
      errors.push({
        code: 'INVALID_RECEIPT_BLOCK_NUMBER',
        field: `receipts[${txHash}].blockNumber`,
        message: `Transaction ${txHash} receipt missing positive integer blockNumber`
      });
    }

    if (txType === 'CREATE' || txType === 'CREATE2') {
      if (innerTx && innerTx.to !== undefined && innerTx.to !== null && String(innerTx.to).trim() !== '') {
        errors.push({
          code: 'CREATE_TX_NON_NULL_TO',
          field: `transactions[${i}].transaction.to`,
          message: `${txType} deployment tx ${txHash} must have null transaction.to (found ${String(innerTx.to)})`
        });
      }
      if (receipt.to !== undefined && receipt.to !== null && String(receipt.to).trim() !== '') {
        errors.push({
          code: 'CREATE_RECEIPT_NON_NULL_TO',
          field: `receipts[${txHash}].to`,
          message: `${txType} receipt ${txHash} must have null to (found ${String(receipt.to)})`
        });
      }
      const contractName = typeof tx.contractName === 'string' ? tx.contractName.trim() : '';
      if (!contractName) {
        errors.push({
          code: 'MISSING_ARTIFACT_CONTRACT_NAME',
          field: `transactions[${i}].contractName`,
          message: `Deployment tx ${txHash} is missing contractName`
        });
        continue;
      }

      const spec = mappingByName.get(contractName);
      if (!spec) {
        errors.push({
          code: 'UNKNOWN_DEPLOYED_CONTRACT',
          field: `transactions[${i}].contractName`,
          message: `Unexpected contract "${contractName}" in Deploy.s.sol broadcast artifact (not in approved 12-contract scope)`
        });
        continue;
      }

      if (deployedByKey.has(spec.manifestKey)) {
        errors.push({
          code: 'DUPLICATE_CONTRACT_MAPPING',
          field: `transactions[${i}].contractName`,
          message: `Duplicate deployment record for contract "${contractName}" (${spec.manifestKey})`
        });
        continue;
      }

      const txAddr = normalizeContractAddress(tx.contractAddress, `transactions[${i}].contractAddress`, errors);
      const receiptAddr = normalizeContractAddress(receipt.contractAddress, `receipts[${txHash}].contractAddress`, errors);
      if (txAddr && receiptAddr && txAddr.toLowerCase() !== receiptAddr.toLowerCase()) {
        errors.push({
          code: 'ARTIFACT_RECEIPT_ADDRESS_MISMATCH',
          field: `transactions[${i}].contractAddress`,
          message: `Tx ${txHash} (${contractName}) contractAddress ${txAddr} disagrees with receipt contractAddress ${receiptAddr}`
        });
      }

      if (txAddr) {
        const prevSlot = seenAddresses.get(txAddr.toLowerCase());
        if (prevSlot) {
          errors.push({
            code: 'DUPLICATE_ARTIFACT_ADDRESS',
            field: `transactions[${i}].contractAddress`,
            message: `Address ${txAddr} on ${contractName} collides with ${prevSlot}`
          });
        } else {
          seenAddresses.set(txAddr.toLowerCase(), contractName);
        }
      }

      const prevTxSlot = seenDeployTxHashes.get(txHash.toLowerCase());
      if (prevTxSlot) {
        errors.push({
          code: 'DUPLICATE_DEPLOYMENT_TX_HASH',
          field: `transactions[${i}].hash`,
          message: `Tx hash ${txHash} duplicated between ${prevTxSlot} and ${contractName}`
        });
      } else {
        seenDeployTxHashes.set(txHash.toLowerCase(), contractName);
      }

      if (txAddr && blockNumber && status === 1 && receiptAddr && txAddr.toLowerCase() === receiptAddr.toLowerCase()) {
        deployedByKey.set(spec.manifestKey, {
          deployOrder: spec.deployOrder,
          deployScriptField: spec.deployScriptField,
          contractName: spec.contractName,
          manifestTarget: spec.manifestTarget,
          manifestKey: spec.manifestKey,
          address: txAddr,
          deploymentTxHash: txHash,
          deploymentBlockNumber: blockNumber,
          transactionIndex: i
        });
      }
    } else if (txType === 'CALL') {
      const fnSig = typeof tx.function === 'string' ? tx.function.trim() : null;
      const toAddr = innerTx && typeof innerTx.to === 'string' ? innerTx.to.trim() : null;
      const callName = typeof tx.contractName === 'string' ? tx.contractName.trim() : null;
      const callArgs = Array.isArray(tx.arguments) ? tx.arguments : null;
      if (blockNumber && status === 1) {
        callTransactions.push({
          hash: txHash,
          to: toAddr,
          functionSignature: fnSig,
          contractName: callName,
          blockNumber,
          arguments: callArgs
        });
        if (fnSig && fnSig.startsWith('transferGovernance(')) {
          rawTransferGovCalls.push({
            hash: txHash,
            to: toAddr,
            fnSig,
            blockNumber,
            args: callArgs,
            index: i
          });
        }
      }
    } else {
      errors.push({
        code: 'UNSUPPORTED_TRANSACTION_TYPE',
        field: `transactions[${i}].transactionType`,
        message: `Unsupported transactionType "${String(tx.transactionType)}" at transactions[${i}]`
      });
    }
  }

  for (const spec of DEPLOY_SCRIPT_CONTRACT_MAPPINGS) {
    if (!deployedByKey.has(spec.manifestKey)) {
      errors.push({
        code: 'MISSING_DEPLOYED_CONTRACT',
        field: `contracts.${spec.manifestKey}`,
        message: `Missing required ${spec.manifestTarget} contract deployment for ${spec.contractName} (${spec.manifestKey})`
      });
    }
  }

  // Validate Foundry rawArtifact.returns consistency when populated
  if (rawArtifact.returns !== undefined) {
    if (!isPlainObject(rawArtifact.returns)) {
      errors.push({
        code: 'INVALID_ARTIFACT_RETURNS',
        field: 'returns',
        message: 'Broadcast artifact returns field must be a plain JSON object'
      });
    } else {
      const returnEntries = Object.entries(rawArtifact.returns);
      const specByReturnKey = new Map<string, (typeof DEPLOY_SCRIPT_CONTRACT_MAPPINGS)[number]>();
      for (const spec of DEPLOY_SCRIPT_CONTRACT_MAPPINGS) {
        specByReturnKey.set(spec.deployScriptField, spec);
        specByReturnKey.set(spec.manifestKey, spec);
        specByReturnKey.set(spec.contractName, spec);
        specByReturnKey.set(String(spec.deployOrder - 1), spec);
      }
      const seenReturnSlots = new Map<string, string>();
      const seenReturnAddrs = new Map<string, string>();
      for (const [retKey, retEntry] of returnEntries) {
        const spec = specByReturnKey.get(retKey);
        if (!spec) {
          errors.push({
            code: 'UNKNOWN_ARTIFACT_RETURN_KEY',
            field: `returns.${retKey}`,
            message: `Unexpected key "${retKey}" in broadcast artifact returns`
          });
          continue;
        }
        const rawVal = isPlainObject(retEntry) && 'value' in retEntry ? retEntry.value : retEntry;
        const retAddr = normalizeContractAddress(rawVal, `returns.${retKey}`, errors);
        if (isPlainObject(retEntry) && typeof retEntry.internal_type === 'string') {
          const internalType = retEntry.internal_type.trim();
          const mentionedContract = DEPLOY_SCRIPT_CONTRACT_MAPPINGS.find((m) =>
            internalType.includes(m.contractName)
          );
          if (mentionedContract && mentionedContract.manifestKey !== spec.manifestKey) {
            errors.push({
              code: 'ARTIFACT_RETURNS_TYPE_MISMATCH',
              field: `returns.${retKey}.internal_type`,
              message: `Return slot "${retKey}" (${spec.contractName}) has conflicting internal_type "${internalType}"`
            });
          }
        }
        if (seenReturnSlots.has(spec.manifestKey)) {
          errors.push({
            code: 'DUPLICATE_ARTIFACT_RETURN_SLOT',
            field: `returns.${retKey}`,
            message: `Return slot "${retKey}" duplicates "${seenReturnSlots.get(spec.manifestKey)}" for ${spec.contractName}`
          });
        } else {
          seenReturnSlots.set(spec.manifestKey, retKey);
        }
        if (retAddr) {
          const prevRetKey = seenReturnAddrs.get(retAddr.toLowerCase());
          if (prevRetKey) {
            errors.push({
              code: 'DUPLICATE_ARTIFACT_RETURNS_ADDRESS',
              field: `returns.${retKey}`,
              message: `Return address ${retAddr} in "${retKey}" collides with "${prevRetKey}"`
            });
          } else {
            seenReturnAddrs.set(retAddr.toLowerCase(), retKey);
          }
          const deployed = deployedByKey.get(spec.manifestKey);
          if (deployed && deployed.address.toLowerCase() !== retAddr.toLowerCase()) {
            errors.push({
              code: 'ARTIFACT_RETURNS_ADDRESS_MISMATCH',
              field: `returns.${retKey}`,
              message: `Broadcast return "${retKey}" (${spec.contractName}) address ${retAddr} disagrees with deployed address ${deployed.address}`
            });
          }
        }
      }
    }
  }

  // Validate ALL transferGovernance CALL transactions explicitly (no silent last-wins selection)
  const bootstrapHandoffCalls: ParsedFoundryBootstrapHandoffCall[] = [];
  const handoffSeenByTarget = new Map<string, string>();
  const handoffSeenByHash = new Map<string, string>();
  const treasuryDeployed = deployedByKey.get('treasury');
  const feeControllerDeployed = deployedByKey.get('feeController');
  for (const call of rawTransferGovCalls) {
    const normalizedTo = normalizeContractAddress(call.to, `transactions[${call.index}].transaction.to`, errors);
    if (!normalizedTo) {
      continue;
    }
    let matchedTarget: { key: 'treasury' | 'feeController'; contractName: string } | null = null;
    if (treasuryDeployed && normalizedTo.toLowerCase() === treasuryDeployed.address.toLowerCase()) {
      matchedTarget = { key: 'treasury', contractName: treasuryDeployed.contractName };
    } else if (feeControllerDeployed && normalizedTo.toLowerCase() === feeControllerDeployed.address.toLowerCase()) {
      matchedTarget = { key: 'feeController', contractName: feeControllerDeployed.contractName };
    }
    if (!matchedTarget) {
      errors.push({
        code: 'UNEXPECTED_BOOTSTRAP_HANDOFF_TARGET',
        field: `transactions[${call.index}].transaction.to`,
        message: `transferGovernance call ${call.hash} targets unexpected contract ${normalizedTo} (expected ElisTreasury or ElisFeeController)`
      });
      continue;
    }
    const prevHash = handoffSeenByTarget.get(matchedTarget.key);
    if (prevHash) {
      errors.push({
        code: 'DUPLICATE_BOOTSTRAP_HANDOFF_CALL',
        field: `transactions[${call.index}].hash`,
        message: `Ambiguous multiple transferGovernance calls targeting ${matchedTarget.contractName} (${prevHash} and ${call.hash})`
      });
      continue;
    }
    handoffSeenByTarget.set(matchedTarget.key, call.hash);

    const prevTargetForHash = handoffSeenByHash.get(call.hash.toLowerCase());
    if (prevTargetForHash) {
      errors.push({
        code: 'DUPLICATE_BOOTSTRAP_HANDOFF_TX_HASH',
        field: `transactions[${call.index}].hash`,
        message: `Bootstrap handoff txHash ${call.hash} is duplicated between ${prevTargetForHash} and ${matchedTarget.contractName}`
      });
      continue;
    }
    handoffSeenByHash.set(call.hash.toLowerCase(), matchedTarget.contractName);

    let targetNewGovernance: string | null = null;
    if (call.args && call.args.length > 0 && call.args[0] !== undefined) {
      targetNewGovernance = normalizeContractAddress(
        call.args[0],
        `transactions[${call.index}].arguments[0]`,
        errors
      );
    }

    bootstrapHandoffCalls.push({
      hash: call.hash,
      to: normalizedTo,
      targetKey: matchedTarget.key,
      targetContractName: matchedTarget.contractName,
      functionSignature: call.fnSig,
      targetNewGovernance,
      blockNumber: call.blockNumber,
      ...(parsedChain ? { chainId: parsedChain } : {})
    });
  }

  const distinctRecipients = new Set(
    bootstrapHandoffCalls
      .map((c) => c.targetNewGovernance?.toLowerCase())
      .filter((addr): addr is string => Boolean(addr))
  );
  if (distinctRecipients.size > 1) {
    errors.push({
      code: 'CONFLICTING_BOOTSTRAP_HANDOFF_RECIPIENTS',
      field: 'bootstrapHandoffCalls',
      message: `Bootstrap transferGovernance calls target conflicting governance recipients: ${Array.from(distinctRecipients).join(', ')}`
    });
  }

  const commit =
    typeof rawArtifact.commit === 'string' && GIT_SHA_40_REGEX.test(rawArtifact.commit.trim())
      ? rawArtifact.commit.trim().toLowerCase()
      : null;
  const deploymentTimestampIso = parseTimestampIso(rawArtifact.timestamp);
  if (!deploymentTimestampIso) {
    errors.push({
      code: 'INVALID_ARTIFACT_TIMESTAMP',
      field: 'timestamp',
      message: `Broadcast artifact missing valid timestamp (found ${String(rawArtifact.timestamp)})`
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors, artifact: null };
  }

  const coreContracts = {} as Record<ElisManifestContractKey, ParsedFoundryDeployedContract>;
  for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
    coreContracts[spec.key] = deployedByKey.get(spec.key)!;
  }
  const companionContract = deployedByKey.get(COMPANION_SECURITY_CONTRACTS[0].key)!;
  const all12Contracts = DEPLOY_SCRIPT_CONTRACT_MAPPINGS.map((spec) => deployedByKey.get(spec.manifestKey)!);

  const uniqueHandoffHashes = Array.from(new Set(bootstrapHandoffCalls.map((c) => c.hash)));
  return {
    valid: true,
    errors: [],
    artifact: {
      chainId: parsedChain!,
      commit,
      deploymentTimestampIso: deploymentTimestampIso!,
      coreContracts,
      companionContract,
      all12Contracts,
      callTransactions,
      bootstrapHandoffCalls,
      // Only expose a single auto-detected hash when exactly one unambiguous handoff tx exists (no last-write-wins)
      detectedBootstrapHandoffTxHash: uniqueHandoffHashes.length === 1 ? uniqueHandoffHashes[0] : null
    }
  };
}

export interface ReconcileDeploymentCaptureInput {
  rawBroadcastArtifact?: unknown;
  parsedArtifact?: ParsedFoundryDeploymentArtifact | null;
  expectedChainId: number;
  rpcReader: OnChainManifestReader & {
    getEmergencyGuardian?: (address: string) => Promise<string | null>;
  };
  keccak256Hex: (hexBytes: string) => string;
  governanceMultisig: string;
  emergencyGuardian: string;
  deployerAddress?: string;
  sourceCommit?: string;
  compilerVersion?: string;
  requiredDependencies: Record<string, RequiredDependencyAddressRecord>;
  explorerTxBaseUrl?: string;
  evidenceReferences?: string[];
  ownershipEvidenceRef?: string;
  bootstrapHandoff?: BootstrapHandoffEvidence;
  onChainHandoffEvidence?: Partial<OnChainBootstrapHandoffVerificationResult> | null;
  requireBootstrapHandoffVerification?: boolean;
  existingManifest?: TestnetDeploymentManifest | null;
  existingCompanion?: CompanionSecurityContractRecord | null;
  allowReconcileExistingVerified?: boolean;
  features?: SepoliaFeatureFlags;
  nowMs?: number;
  maxEvidenceAgeMs?: number;
}

export interface ReconcileDeploymentCaptureResult {
  ok: boolean;
  errors: CaptureValidationError[];
  violations: ManifestValidationViolation[];
  manifest: TestnetDeploymentManifest | null;
  companion: CompanionSecurityContractRecord | null;
  serializedManifest: string | null;
  serializedCompanion: string | null;
  onChainEvidence: OnChainManifestVerificationResult | null;
  companionOnChainEvidence: CompanionOnChainVerificationResult | null;
  onChainHandoffEvidence: OnChainBootstrapHandoffVerificationResult | null;
  readinessResult: SepoliaDeploymentReadinessResult | null;
  reconciledExisting: boolean;
}

function validateExistingVerifiedIdentityField(
  rawValue: unknown,
  normalizedIncoming: string,
  field: string,
  roleKind: 'governance' | 'guardian',
  chainId: number,
  errors: CaptureValidationError[]
): string | null {
  const missingCode =
    roleKind === 'governance' ? 'EXISTING_MISSING_GOVERNANCE_IDENTITY' : 'EXISTING_MISSING_GUARDIAN_IDENTITY';
  const invalidCode =
    roleKind === 'governance' ? 'EXISTING_INVALID_GOVERNANCE_IDENTITY' : 'EXISTING_INVALID_GUARDIAN_IDENTITY';
  const conflictCode =
    roleKind === 'governance' ? 'EXISTING_GOVERNANCE_CONFLICT' : 'EXISTING_GUARDIAN_CONFLICT';

  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    errors.push({
      code: missingCode,
      field,
      message: `Existing VERIFIED record is missing required ${roleKind} identity at ${field}`
    });
    return null;
  }
  const trimmed = rawValue.trim();
  try {
    validateEvmAddress(trimmed, field);
  } catch (err: any) {
    errors.push({
      code: invalidCode,
      field,
      message: `Existing VERIFIED ${roleKind} identity at ${field} is invalid: ${err?.message || err}`
    });
    return null;
  }
  if (isZeroOrSyntheticPlaceholderAddress(trimmed) || (chainId !== 31337 && isAnvilDevelopmentAddress(trimmed))) {
    errors.push({
      code: invalidCode,
      field,
      message: `Existing VERIFIED ${roleKind} identity at ${field} uses prohibited zero/placeholder/Anvil address ${trimmed}`
    });
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower !== normalizedIncoming) {
    errors.push({
      code: conflictCode,
      field,
      message: `Existing ${roleKind} identity ${trimmed} conflicts with incoming ${normalizedIncoming}`
    });
  }
  return lower;
}

function checkExistingEvidenceOverwrite(
  existingManifest: TestnetDeploymentManifest | null | undefined,
  existingCompanion: CompanionSecurityContractRecord | null | undefined,
  parsed: ParsedFoundryDeploymentArtifact,
  governanceMultisig: string,
  emergencyGuardian: string,
  allowReconcileExistingVerified: boolean
): { errors: CaptureValidationError[]; reconciledExisting: boolean } {
  const errors: CaptureValidationError[] = [];
  let hasExistingDeployedOrVerified = false;
  const normalizedIncomingGov =
    typeof governanceMultisig === 'string' ? governanceMultisig.trim().toLowerCase() : '';
  const normalizedIncomingGuardian =
    typeof emergencyGuardian === 'string' ? emergencyGuardian.trim().toLowerCase() : '';

  let coreGovLower: string | null = null;
  let coreGuardianLower: string | null = null;
  let compGovLower: string | null = null;
  let compGuardianLower: string | null = null;

  if (existingManifest) {
    let manifestHasExisting = existingManifest.verificationStatus === 'VERIFIED';
    for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
      const prev = existingManifest.contracts?.[spec.key];
      if (!prev) continue;
      if (prev.address !== null || prev.verificationStatus === 'VERIFIED') {
        manifestHasExisting = true;
        hasExistingDeployedOrVerified = true;
        const next = parsed.coreContracts[spec.key];
        if (!allowReconcileExistingVerified) {
          errors.push({
            code: 'EXISTING_VERIFIED_EVIDENCE_PROTECTED',
            field: `manifest.contracts.${spec.key}`,
            message: `Existing core contract "${spec.key}" already has recorded evidence (${String(prev.address)}); explicit reconciliation is required`
          });
        } else {
          if (!prev.address || prev.address.toLowerCase() !== next.address.toLowerCase()) {
            errors.push({
              code: 'EXISTING_DEPLOYMENT_ADDRESS_CONFLICT',
              field: `manifest.contracts.${spec.key}.address`,
              message: `Existing address ${String(prev.address)} conflicts with incoming broadcast address ${next.address}`
            });
          }
          if (
            prev.deploymentTxHash &&
            prev.deploymentTxHash.toLowerCase() !== next.deploymentTxHash.toLowerCase()
          ) {
            errors.push({
              code: 'EXISTING_DEPLOYMENT_TX_CONFLICT',
              field: `manifest.contracts.${spec.key}.deploymentTxHash`,
              message: `Existing txHash ${prev.deploymentTxHash} conflicts with incoming ${next.deploymentTxHash}`
            });
          }
          if (
            typeof prev.deploymentBlockNumber === 'number' &&
            prev.deploymentBlockNumber !== next.deploymentBlockNumber
          ) {
            errors.push({
              code: 'EXISTING_DEPLOYMENT_BLOCK_CONFLICT',
              field: `manifest.contracts.${spec.key}.deploymentBlockNumber`,
              message: `Existing block ${prev.deploymentBlockNumber} conflicts with incoming ${next.deploymentBlockNumber}`
            });
          }
        }
      }
    }
    if (manifestHasExisting) {
      hasExistingDeployedOrVerified = true;
    }
    if (manifestHasExisting && allowReconcileExistingVerified) {
      coreGovLower = validateExistingVerifiedIdentityField(
        existingManifest.ownershipGovernance?.expectedGovernanceAddress,
        normalizedIncomingGov,
        'manifest.ownershipGovernance.expectedGovernanceAddress',
        'governance',
        existingManifest.chainId ?? parsed.chainId,
        errors
      );
      coreGuardianLower = validateExistingVerifiedIdentityField(
        existingManifest.ownershipGovernance?.emergencyPauseGuardian,
        normalizedIncomingGuardian,
        'manifest.ownershipGovernance.emergencyPauseGuardian',
        'guardian',
        existingManifest.chainId ?? parsed.chainId,
        errors
      );
    }
  }

  if (existingCompanion) {
    if (existingCompanion.address !== null || existingCompanion.verificationStatus === 'VERIFIED') {
      hasExistingDeployedOrVerified = true;
      if (!allowReconcileExistingVerified) {
        errors.push({
          code: 'EXISTING_VERIFIED_EVIDENCE_PROTECTED',
          field: 'companionCircuitBreaker',
          message: `Existing ElisCircuitBreaker record already has recorded evidence (${String(existingCompanion.address)}); explicit reconciliation is required`
        });
      } else {
        if (
          !existingCompanion.address ||
          existingCompanion.address.toLowerCase() !== parsed.companionContract.address.toLowerCase()
        ) {
          errors.push({
            code: 'EXISTING_DEPLOYMENT_ADDRESS_CONFLICT',
            field: 'companionCircuitBreaker.address',
            message: `Existing companion address ${String(existingCompanion.address)} conflicts with incoming ${parsed.companionContract.address}`
          });
        }
        if (
          existingCompanion.deploymentTxHash &&
          existingCompanion.deploymentTxHash.toLowerCase() !== parsed.companionContract.deploymentTxHash.toLowerCase()
        ) {
          errors.push({
            code: 'EXISTING_DEPLOYMENT_TX_CONFLICT',
            field: 'companionCircuitBreaker.deploymentTxHash',
            message: `Existing companion txHash ${existingCompanion.deploymentTxHash} conflicts with incoming ${parsed.companionContract.deploymentTxHash}`
          });
        }
        compGovLower = validateExistingVerifiedIdentityField(
          existingCompanion.expectedGovernanceAddress,
          normalizedIncomingGov,
          'companionCircuitBreaker.expectedGovernanceAddress',
          'governance',
          existingCompanion.chainId ?? parsed.chainId,
          errors
        );
        compGuardianLower = validateExistingVerifiedIdentityField(
          existingCompanion.expectedEmergencyGuardian,
          normalizedIncomingGuardian,
          'companionCircuitBreaker.expectedEmergencyGuardian',
          'guardian',
          existingCompanion.chainId ?? parsed.chainId,
          errors
        );
      }
    }
  }

  if (coreGovLower && compGovLower && coreGovLower !== compGovLower) {
    errors.push({
      code: 'EXISTING_CORE_COMPANION_IDENTITY_MISMATCH',
      field: 'ownershipGovernance.expectedGovernanceAddress',
      message: `Existing core manifest governance ${coreGovLower} disagrees with companion governance ${compGovLower}`
    });
  }
  if (coreGuardianLower && compGuardianLower && coreGuardianLower !== compGuardianLower) {
    errors.push({
      code: 'EXISTING_CORE_COMPANION_IDENTITY_MISMATCH',
      field: 'ownershipGovernance.emergencyPauseGuardian',
      message: `Existing core manifest guardian ${coreGuardianLower} disagrees with companion guardian ${compGuardianLower}`
    });
  }

  return { errors, reconciledExisting: hasExistingDeployedOrVerified && errors.length === 0 };
}

export async function reconcileDeploymentCaptureWithRpc(
  input: ReconcileDeploymentCaptureInput
): Promise<ReconcileDeploymentCaptureResult> {
  const fail = (
    errors: CaptureValidationError[],
    violations: ManifestValidationViolation[] = [],
    partial: Partial<ReconcileDeploymentCaptureResult> = {}
  ): ReconcileDeploymentCaptureResult => ({
    ok: false,
    errors,
    violations,
    manifest: partial.manifest ?? null,
    companion: partial.companion ?? null,
    serializedManifest: null,
    serializedCompanion: null,
    onChainEvidence: partial.onChainEvidence ?? null,
    companionOnChainEvidence: partial.companionOnChainEvidence ?? null,
    onChainHandoffEvidence: partial.onChainHandoffEvidence ?? null,
    readinessResult: partial.readinessResult ?? null,
    reconciledExisting: partial.reconciledExisting ?? false
  });

  const chainMeta = KNOWN_TESTNET_CHAIN_IDENTITY[input.expectedChainId];
  if (!chainMeta) {
    return fail([
      {
        code: 'UNAPPROVED_TESTNET_CHAIN_ID',
        field: 'expectedChainId',
        message: `Chain ID ${input.expectedChainId} is not in approved testnet registry`
      }
    ]);
  }

  let parsed = input.parsedArtifact ?? null;
  if (!parsed) {
    const parseRes = parseFoundryBroadcastArtifact(input.rawBroadcastArtifact, input.expectedChainId);
    if (!parseRes.valid || !parseRes.artifact) {
      return fail(parseRes.errors);
    }
    parsed = parseRes.artifact;
  } else if (parsed.chainId !== input.expectedChainId) {
    return fail([
      {
        code: 'ARTIFACT_CHAIN_ID_MISMATCH',
        field: 'parsedArtifact.chainId',
        message: `Parsed artifact chainId ${parsed.chainId} mismatches expected ${input.expectedChainId}`
      }
    ]);
  }

  const overwriteCheck = checkExistingEvidenceOverwrite(
    input.existingManifest,
    input.existingCompanion,
    parsed,
    input.governanceMultisig,
    input.emergencyGuardian,
    Boolean(input.allowReconcileExistingVerified)
  );
  if (overwriteCheck.errors.length > 0) {
    return fail(overwriteCheck.errors, [], { reconciledExisting: false });
  }

  const normalizedInputGov =
    typeof input.governanceMultisig === 'string' ? input.governanceMultisig.trim().toLowerCase() : '';
  const artifactCalls = parsed.bootstrapHandoffCalls ?? [];
  for (const call of artifactCalls) {
    if (call.targetNewGovernance && call.targetNewGovernance.toLowerCase() !== normalizedInputGov) {
      return fail([
        {
          code: 'BOOTSTRAP_HANDOFF_TARGET_GOVERNANCE_MISMATCH',
          field: 'parsedArtifact.bootstrapHandoffCalls',
          message: `Broadcast transferGovernance(${call.targetNewGovernance}) on ${call.targetContractName} mismatches expected governance ${input.governanceMultisig}`
        }
      ]);
    }
  }
  if (input.bootstrapHandoff && artifactCalls.length > 0) {
    const phase1Records = Array.isArray(input.bootstrapHandoff.phase1InitiationTransactions)
      ? input.bootstrapHandoff.phase1InitiationTransactions
      : null;
    const recordsToMatchArtifact = phase1Records ?? (
      Array.isArray(input.bootstrapHandoff.handoffTransactions)
        ? input.bootstrapHandoff.handoffTransactions
        : null
    );
    if (recordsToMatchArtifact) {
      if (recordsToMatchArtifact.length !== artifactCalls.length) {
        return fail([
          {
            code: 'BOOTSTRAP_HANDOFF_ARTIFACT_MISMATCH',
            field: phase1Records ? 'bootstrapHandoff.phase1InitiationTransactions' : 'bootstrapHandoff.handoffTransactions',
            message: `Bootstrap handoff transaction count (${recordsToMatchArtifact.length}) mismatches Foundry broadcast artifact transferGovernance calls (${artifactCalls.length})`
          }
        ]);
      }
      for (const call of artifactCalls) {
        const match = recordsToMatchArtifact.find((t) => t.targetKey === call.targetKey);
        if (
          !match ||
          match.handoffTxHash.toLowerCase() !== call.hash.toLowerCase() ||
          match.targetContractAddress.toLowerCase() !== call.to.toLowerCase()
        ) {
          return fail([
            {
              code: 'BOOTSTRAP_HANDOFF_ARTIFACT_MISMATCH',
              field: `${phase1Records ? 'bootstrapHandoff.phase1InitiationTransactions' : 'bootstrapHandoff.handoffTransactions'}.${call.targetKey}`,
              message: `Bootstrap handoff evidence for ${call.targetKey} disagrees with Foundry broadcast artifact call ${call.hash}`
            }
          ]);
        }
      }
    } else if (artifactCalls.length >= 2) {
      return fail([
        {
          code: 'BOOTSTRAP_HANDOFF_MULTI_TX_REQUIRED',
          field: 'bootstrapHandoff.handoffTransactions',
          message: 'Foundry broadcast artifact emitted separate ElisTreasury and ElisFeeController handoff calls; structured handoffTransactions covering both is required'
        }
      ]);
    }
  }

  const govConfigCheck = validateGovernanceAndDeployerConfig({
    environment: 'TESTNET',
    chainId: input.expectedChainId,
    governanceMultisig: input.governanceMultisig,
    emergencyGuardian: input.emergencyGuardian,
    deployerAddress: input.deployerAddress,
    treasuryAddress: parsed.coreContracts.treasury.address,
    expectedContractAddresses: [
      parsed.coreContracts.treasury.address,
      parsed.coreContracts.feeController.address
    ],
    bootstrapHandoff: input.bootstrapHandoff,
    onChainHandoffEvidence: input.onChainHandoffEvidence,
    requireBootstrapHandoffVerification: input.requireBootstrapHandoffVerification,
    requireDeployerAddress: true,
    requireMultiTxHandoff: true,
    nowMs: input.nowMs,
    maxEvidenceAgeMs: input.maxEvidenceAgeMs
  });

  const captureErrors: CaptureValidationError[] = [];
  if (!input.rpcReader || typeof input.rpcReader !== 'object') {
    captureErrors.push({
      code: 'MISSING_RPC_READER',
      field: 'rpcReader',
      message: 'On-chain RPC reader is required to independently compute bytecode hashes and verify receipts'
    });
    return fail(captureErrors, govConfigCheck.violations);
  }

  if (typeof input.rpcReader.getCode !== 'function') {
    captureErrors.push({
      code: 'MISSING_RPC_GET_CODE',
      field: 'rpcReader.getCode',
      message: 'rpcReader.getCode is required'
    });
    return fail(captureErrors, govConfigCheck.violations);
  }

  if (typeof input.keccak256Hex !== 'function') {
    captureErrors.push({
      code: 'MISSING_KECCAK256',
      field: 'keccak256Hex',
      message: 'keccak256Hex function is required'
    });
    return fail(captureErrors, govConfigCheck.violations);
  }

  // Independently query RPC bytecode & compute keccak256 hashes for all 12 contracts (never trusting broadcast JSON alone)
  const runtimeHashByKey = new Map<string, string>();
  for (const item of parsed.all12Contracts) {
    try {
      const code = await input.rpcReader.getCode(item.address);
      if (typeof code !== 'string' || !code || code === '0x' || code === '0x0' || code.length <= 2) {
        captureErrors.push({
          code: 'EMPTY_ONCHAIN_BYTECODE',
          field: `contracts.${item.manifestKey}.address`,
          message: `${item.contractName} at ${item.address} has empty on-chain bytecode`
        });
        continue;
      }
      const computedHash = input.keccak256Hex(code);
      if (
        typeof computedHash !== 'string' ||
        !TX_HASH_REGEX.test(computedHash) ||
        computedHash.toLowerCase() === ZERO_TX_HASH ||
        computedHash.toLowerCase() === EMPTY_CODE_KECCAK256
      ) {
        captureErrors.push({
          code: 'INVALID_COMPUTED_RUNTIME_HASH',
          field: `contracts.${item.manifestKey}.runtimeBytecodeHash`,
          message: `Invalid computed runtime bytecode hash "${String(computedHash)}" for ${item.contractName}`
        });
        continue;
      }
      runtimeHashByKey.set(item.manifestKey, computedHash.toLowerCase());
    } catch (err: any) {
      captureErrors.push({
        code: 'RPC_BYTECODE_FETCH_FAILED',
        field: `contracts.${item.manifestKey}.address`,
        message: `RPC getCode / runtime hash failed for ${item.contractName}: ${err?.message || err}`
      });
    }
  }

  // Independently verify required dependency bytecode before recording bytecodeVerified=true
  const verifiedDependencies: Record<string, RequiredDependencyAddressRecord> = {};
  for (const [depKey, dep] of Object.entries(input.requiredDependencies || {})) {
    const depCopy: RequiredDependencyAddressRecord = { ...dep, bytecodeVerified: false };
    if (depCopy.requiredForExecution) {
      if (!depCopy.address) {
        captureErrors.push({
          code: 'MISSING_REQUIRED_DEPENDENCY_ADDRESS',
          field: `requiredDependencies.${depKey}.address`,
          message: `Required dependency "${depKey}" address is null`
        });
      } else if (depKey === 'permit2' && !isPermit2Supported(input.expectedChainId)) {
        captureErrors.push({
          code: 'UNSUPPORTED_PERMIT2_CHAIN',
          field: `requiredDependencies.${depKey}`,
          message: `Permit2 is unsupported on chainId ${input.expectedChainId}`
        });
      } else {
        try {
          const depCode = await input.rpcReader.getCode(depCopy.address);
          if (typeof depCode === 'string' && depCode && depCode !== '0x' && depCode !== '0x0' && depCode.length > 2) {
            depCopy.bytecodeVerified = true;
          } else {
            captureErrors.push({
              code: 'EMPTY_DEPENDENCY_BYTECODE',
              field: `requiredDependencies.${depKey}.address`,
              message: `Dependency "${depKey}" at ${depCopy.address} returned empty on-chain bytecode`
            });
          }
        } catch (err: any) {
          captureErrors.push({
            code: 'RPC_DEPENDENCY_BYTECODE_FAILED',
            field: `requiredDependencies.${depKey}.address`,
            message: `RPC getCode failed for dependency "${depKey}": ${err?.message || err}`
          });
        }
      }
    }
    verifiedDependencies[depKey] = depCopy;
  }

  if (captureErrors.length > 0) {
    return fail(captureErrors, govConfigCheck.violations);
  }

  const commitSha = input.sourceCommit ?? parsed.commit;
  if (!commitSha || !GIT_SHA_40_REGEX.test(commitSha)) {
    return fail([
      {
        code: 'MISSING_OR_INVALID_SOURCE_COMMIT',
        field: 'sourceCommit',
        message: 'A 40-hex git sourceCommit SHA is required to persist verified deployment evidence'
      }
    ]);
  }

  const explorerBase =
    input.explorerTxBaseUrl ??
    (input.expectedChainId === 11155111
      ? 'https://sepolia.etherscan.io/tx/'
      : `https://explorer.chain-${input.expectedChainId}.invalid/tx/`);

  const manifest = createEmptyTestnetManifest({
    networkId: chainMeta.networkId,
    chainId: input.expectedChainId,
    compilerVersion: input.compilerVersion || '0.8.24',
    requiredDependencies: verifiedDependencies
  });
  manifest.sourceCommit = commitSha.toLowerCase();
  manifest.deploymentTimestamp = parsed.deploymentTimestampIso;
  manifest.verificationStatus = 'VERIFIED';
  manifest.evidenceReferences =
    input.evidenceReferences && input.evidenceReferences.length > 0
      ? [...input.evidenceReferences]
      : [`rpc-quorum://eip155:${input.expectedChainId}/commit/${commitSha.toLowerCase()}`];

  const primaryEvidenceRef =
    input.ownershipEvidenceRef ??
    manifest.evidenceReferences[0];

  manifest.ownershipGovernance = {
    expectedGovernanceAddress: input.governanceMultisig,
    observedGovernanceOwner: input.governanceMultisig,
    pendingGovernanceAddress: null,
    emergencyPauseGuardian: input.emergencyGuardian,
    ownershipVerified: true,
    ownershipEvidenceRef: primaryEvidenceRef
  };

  for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
    const dep = parsed.coreContracts[spec.key];
    manifest.contracts[spec.key] = {
      contractName: spec.contractName,
      address: dep.address,
      deploymentTxHash: dep.deploymentTxHash,
      deploymentBlockNumber: dep.deploymentBlockNumber,
      runtimeBytecodeHash: runtimeHashByKey.get(spec.key)!,
      verificationStatus: 'VERIFIED',
      evidenceReferences: [`${explorerBase}${dep.deploymentTxHash}`]
    } satisfies ContractDeploymentRecord;
  }

  const companion = createEmptyCompanionCircuitBreakerRecord(input.expectedChainId);
  companion.address = parsed.companionContract.address;
  companion.deploymentTxHash = parsed.companionContract.deploymentTxHash;
  companion.deploymentBlockNumber = parsed.companionContract.deploymentBlockNumber;
  companion.runtimeBytecodeHash = runtimeHashByKey.get(COMPANION_SECURITY_CONTRACTS[0].key)!;
  companion.expectedGovernanceAddress = input.governanceMultisig;
  companion.expectedEmergencyGuardian = input.emergencyGuardian;
  companion.verificationStatus = 'VERIFIED';
  companion.evidenceReferences = [`${explorerBase}${parsed.companionContract.deploymentTxHash}`];

  // Reconcile existing verified hashes if explicitly reconciling duplicate artifact
  if (input.allowReconcileExistingVerified) {
    if (input.existingManifest) {
      for (const spec of REQUIRED_ELIS_MANIFEST_CONTRACTS) {
        const prevHash = input.existingManifest.contracts?.[spec.key]?.runtimeBytecodeHash;
        const nextHash = manifest.contracts[spec.key].runtimeBytecodeHash;
        if (prevHash && nextHash && prevHash.toLowerCase() !== nextHash.toLowerCase()) {
          captureErrors.push({
            code: 'EXISTING_RUNTIME_HASH_CONFLICT',
            field: `manifest.contracts.${spec.key}.runtimeBytecodeHash`,
            message: `Existing runtimeBytecodeHash ${prevHash} conflicts with observed ${nextHash}`
          });
        }
      }
    }
    if (
      input.existingCompanion?.runtimeBytecodeHash &&
      companion.runtimeBytecodeHash &&
      input.existingCompanion.runtimeBytecodeHash.toLowerCase() !== companion.runtimeBytecodeHash.toLowerCase()
    ) {
      captureErrors.push({
        code: 'EXISTING_RUNTIME_HASH_CONFLICT',
        field: 'companionCircuitBreaker.runtimeBytecodeHash',
        message: `Existing companion runtimeBytecodeHash ${input.existingCompanion.runtimeBytecodeHash} conflicts with observed ${companion.runtimeBytecodeHash}`
      });
    }
    if (captureErrors.length > 0) {
      return fail(captureErrors, [], { manifest, companion });
    }
  }

  // Independent RPC evidence verification across all 11 core contracts + companion Circuit Breaker
  const onChainEvidence = await verifyManifestAgainstOnChainEvidence(
    manifest,
    input.rpcReader,
    input.keccak256Hex
  );
  const companionOnChainEvidence = await verifyCompanionContractOnChainEvidence(
    companion,
    input.rpcReader,
    input.keccak256Hex
  );

  let onChainHandoffEvidence = input.onChainHandoffEvidence ?? null;
  if (!onChainHandoffEvidence && input.bootstrapHandoff && input.requireBootstrapHandoffVerification !== false) {
    onChainHandoffEvidence = await verifyBootstrapHandoffOnChainEvidence(
      {
        bootstrapHandoff: input.bootstrapHandoff,
        expectedChainId: input.expectedChainId,
        expectedGovernanceMultisig: input.governanceMultisig,
        targetContractAddresses: [
          manifest.contracts.treasury.address!,
          manifest.contracts.feeController.address!
        ],
        requireAllTargetsTransferred: true
      },
      input.rpcReader
    );
  }

  if (!onChainEvidence.verified) {
    for (const f of onChainEvidence.failures) {
      captureErrors.push({
        code: 'CORE_ONCHAIN_VERIFICATION_FAILED',
        field: 'onChainEvidence',
        message: f
      });
    }
  }
  if (!companionOnChainEvidence.verified) {
    for (const f of companionOnChainEvidence.failures) {
      captureErrors.push({
        code: 'COMPANION_ONCHAIN_VERIFICATION_FAILED',
        field: 'companionOnChainEvidence',
        message: f
      });
    }
  }

  let readinessResult: SepoliaDeploymentReadinessResult | null = null;
  const allViolations: ManifestValidationViolation[] = [];

  if (input.expectedChainId === 11155111) {
    readinessResult = validateSepoliaDeploymentReadiness({
      manifest,
      companionCircuitBreaker: companion,
      onChainEvidence,
      companionOnChainEvidence,
      deployerAddress: input.deployerAddress,
      governanceMultisig: input.governanceMultisig,
      emergencyGuardian: input.emergencyGuardian,
      bootstrapHandoff: input.bootstrapHandoff,
      onChainHandoffEvidence,
      requireBootstrapHandoffVerification: input.requireBootstrapHandoffVerification,
      features: input.features,
      nowMs: input.nowMs,
      maxEvidenceAgeMs: input.maxEvidenceAgeMs
    });
    allViolations.push(...readinessResult.violations);
    if (!readinessResult.ready || readinessResult.verifiedContractTargets !== DEPLOY_SCRIPT_TOTAL_CONTRACTS) {
      captureErrors.push({
        code: 'SEPOLIA_READINESS_VERIFICATION_FAILED',
        field: 'readinessResult',
        message: `Sepolia 12-contract readiness check failed (${readinessResult.verifiedContractTargets}/${DEPLOY_SCRIPT_TOTAL_CONTRACTS} targets verified)`
      });
    }
  } else {
    const manifestVal = validateTestnetDeploymentManifest(manifest);
    const compVal = validateCompanionSecurityContractEvidence(companion);
    const boundVal = validateBoundOnChainManifestEvidence({
      manifest,
      onChainEvidence,
      expectedChainId: input.expectedChainId,
      companionCircuitBreaker: companion,
      companionOnChainEvidence,
      requireCompanionEvidence: true,
      nowMs: input.nowMs,
      maxEvidenceAgeMs: input.maxEvidenceAgeMs
    });
    allViolations.push(...manifestVal.violations, ...compVal.violations, ...boundVal.violations, ...govConfigCheck.violations);
    if (allViolations.length > 0) {
      captureErrors.push({
        code: 'BOUND_ONCHAIN_VERIFICATION_FAILED',
        field: 'boundEvidence',
        message: `Bound on-chain verification failed with ${allViolations.length} violation(s)`
      });
    }
  }

  if (captureErrors.length > 0 || allViolations.length > 0) {
    return fail(captureErrors, allViolations, {
      manifest: null,
      companion: null,
      onChainEvidence,
      companionOnChainEvidence,
      onChainHandoffEvidence: (onChainHandoffEvidence as OnChainBootstrapHandoffVerificationResult | null) ?? null,
      readinessResult,
      reconciledExisting: overwriteCheck.reconciledExisting
    });
  }

  const serializedManifest = serializeDeploymentManifestSafe(manifest);
  const serializedCompanion = serializeCompanionSecurityRecordSafe(companion);

  return {
    ok: true,
    errors: [],
    violations: [],
    manifest,
    companion,
    serializedManifest,
    serializedCompanion,
    onChainEvidence,
    companionOnChainEvidence,
    onChainHandoffEvidence: (onChainHandoffEvidence as OnChainBootstrapHandoffVerificationResult | null) ?? null,
    readinessResult,
    reconciledExisting: overwriteCheck.reconciledExisting
  };
}
