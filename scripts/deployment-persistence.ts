import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isAnvilDevelopmentAddress,
  isZeroOrSyntheticPlaceholderAddress,
  serializeCompanionSecurityRecordSafe,
  serializeDeploymentManifestSafe,
  validateCompanionSecurityContractEvidence,
  validateEvmAddress,
  validateTestnetDeploymentManifest,
  validateUniqueDeploymentContractAddresses,
  type CompanionSecurityContractRecord,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';

export type PersistenceStageName =
  | 'validate_and_serialize'
  | 'check_existing'
  | 'stage_temp_files'
  | 'verify_staged_temp_files'
  | 'write_backups_and_journal'
  | 'commit_manifest'
  | 'commit_companion'
  | 'verify_committed_pair';

export interface DeploymentCommitJournal {
  schema: 'elis.deployment-commit-journal.v1';
  txId: string;
  state: 'PREPARED' | 'COMMITTING_MANIFEST' | 'COMMITTING_COMPANION' | 'COMMITTED' | 'ROLLED_BACK';
  expectedChainId?: number;
  manifestPath: string;
  companionPath: string;
  manifestTempPath: string;
  companionTempPath: string;
  manifestBackupPath: string;
  companionBackupPath: string;
  hadManifestBefore: boolean;
  hadCompanionBefore: boolean;
  manifestBackupSha256?: string | null;
  companionBackupSha256?: string | null;
  expectedManifestSha256: string;
  expectedCompanionSha256: string;
  createdAtIso: string;
}

export interface PersistDeploymentPairOptions {
  manifest: TestnetDeploymentManifest;
  companion: CompanionSecurityContractRecord;
  manifestPath: string;
  companionPath: string;
  journalPath?: string;
  lockPath?: string;
  staleLockMaxAgeMs?: number;
  allowReconcileExistingVerified?: boolean;
  onStage?: (stage: PersistenceStageName) => void;
}

export interface PersistDeploymentPairResult {
  persisted: boolean;
  txId: string;
  manifestPath: string;
  companionPath: string;
  manifestSha256: string;
  companionSha256: string;
  reconciledExisting: boolean;
}

export interface RecoveryResult {
  recovered: boolean;
  action: 'NO_PENDING_JOURNAL' | 'CLEANED_COMMITTED_JOURNAL' | 'ROLLED_BACK_INTERRUPTED_COMMIT' | 'FINALIZED_VERIFIED_COMMIT';
  txId: string | null;
  details: string;
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function writeAndFsyncFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const fd = fs.openSync(filePath, 'w', 0o644);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function copyFileAndFsync(srcPath: string, destPath: string): void {
  const content = fs.readFileSync(srcPath, 'utf8');
  writeAndFsyncFile(destPath, content);
}

/**
 * Windows NTFS file replacement helper:
 * `fs.renameSync` replaces an existing destination on Windows, but AV/indexers
 * can occasionally raise transient EPERM/EBUSY/EACCES right after file writes.
 */
export function replaceFileWindowsSafe(srcPath: string, destPath: string, maxRetries = 5): void {
  const retryableCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err: any) {
      lastError = err;
      if (!err || !retryableCodes.has(String(err.code)) || attempt === maxRetries) {
        throw err;
      }
      // Bounded synchronous backoff before retry without touching shells or spawning processes
      const until = Date.now() + 15 * (attempt + 1);
      while (Date.now() < until) {
        // brief spin wait (<= 90ms)
      }
    }
  }
  throw lastError;
}

function safeUnlinkIfExists(filePath: string): void {
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function validateDualManifestConsistency(
  manifest: TestnetDeploymentManifest,
  companion: CompanionSecurityContractRecord
): void {
  if (manifest.chainId !== companion.chainId) {
    throw new Error(
      `DUAL_MANIFEST_CHAIN_MISMATCH: core manifest chainId ${manifest.chainId} != companion chainId ${companion.chainId}`
    );
  }
  if (
    manifest.ownershipGovernance?.expectedGovernanceAddress &&
    companion.expectedGovernanceAddress &&
    manifest.ownershipGovernance.expectedGovernanceAddress.toLowerCase() !==
      companion.expectedGovernanceAddress.toLowerCase()
  ) {
    throw new Error('DUAL_MANIFEST_GOVERNANCE_MISMATCH: companion expectedGovernanceAddress mismatches core manifest');
  }
  if (
    manifest.ownershipGovernance?.emergencyPauseGuardian &&
    companion.expectedEmergencyGuardian &&
    manifest.ownershipGovernance.emergencyPauseGuardian.toLowerCase() !==
      companion.expectedEmergencyGuardian.toLowerCase()
  ) {
    throw new Error('DUAL_MANIFEST_GUARDIAN_MISMATCH: companion expectedEmergencyGuardian mismatches core manifest');
  }
  const uniqueViolations = validateUniqueDeploymentContractAddresses({
    contracts: manifest.contracts,
    companionCircuitBreakerAddress: companion.address,
    requiredDependencies: manifest.requiredDependencies
  });
  if (uniqueViolations.length > 0) {
    throw new Error(
      `DUAL_MANIFEST_ADDRESS_COLLISION: ${uniqueViolations.map((v) => `[${v.code}] ${v.message}`).join('; ')}`
    );
  }
  if (manifest.verificationStatus !== 'VERIFIED' || companion.verificationStatus !== 'VERIFIED') {
    throw new Error(
      `UNVERIFIED_PERSISTENCE_BLOCKED: Refusing to persist unverified state (core=${manifest.verificationStatus}, companion=${companion.verificationStatus})`
    );
  }
}

function validateExistingIdentityForUpdate(
  rawValue: unknown,
  incomingValue: string | null | undefined,
  field: string,
  roleKind: 'governance' | 'guardian',
  chainId: number
): string {
  const missingCode =
    roleKind === 'governance' ? 'EXISTING_MISSING_GOVERNANCE_IDENTITY' : 'EXISTING_MISSING_GUARDIAN_IDENTITY';
  const invalidCode =
    roleKind === 'governance' ? 'EXISTING_INVALID_GOVERNANCE_IDENTITY' : 'EXISTING_INVALID_GUARDIAN_IDENTITY';
  const conflictCode =
    roleKind === 'governance' ? 'EXISTING_GOVERNANCE_CONFLICT' : 'EXISTING_GUARDIAN_CONFLICT';

  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    throw new Error(`${missingCode}: Existing VERIFIED record at ${field} is missing ${roleKind} identity`);
  }
  const trimmed = rawValue.trim();
  try {
    validateEvmAddress(trimmed, field);
  } catch (err: any) {
    throw new Error(`${invalidCode}: Existing ${roleKind} identity at ${field} is invalid (${err?.message || err})`);
  }
  if (isZeroOrSyntheticPlaceholderAddress(trimmed) || (chainId !== 31337 && isAnvilDevelopmentAddress(trimmed))) {
    throw new Error(`${invalidCode}: Existing ${roleKind} identity at ${field} uses prohibited address ${trimmed}`);
  }
  const lower = trimmed.toLowerCase();
  const nextLower = typeof incomingValue === 'string' ? incomingValue.trim().toLowerCase() : '';
  if (!nextLower || lower !== nextLower) {
    throw new Error(`${conflictCode}: existing ${roleKind} ${trimmed} conflicts with ${String(incomingValue)}`);
  }
  return lower;
}

function assertExistingPairSafeToUpdate(
  manifestPath: string,
  companionPath: string,
  incomingManifest: TestnetDeploymentManifest,
  incomingCompanion: CompanionSecurityContractRecord,
  allowReconcileExistingVerified: boolean
): boolean {
  let reconciledExisting = false;
  let coreGovLower: string | null = null;
  let coreGuardianLower: string | null = null;
  let compGovLower: string | null = null;
  let compGuardianLower: string | null = null;

  if (fs.existsSync(manifestPath)) {
    let existingRaw: unknown;
    try {
      existingRaw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err: any) {
      throw new Error(`CORRUPT_EXISTING_MANIFEST: ${manifestPath} cannot be parsed (${err?.message || err})`);
    }
    const existing = existingRaw as Partial<TestnetDeploymentManifest>;
    const hasVerifiedCore =
      existing.verificationStatus === 'VERIFIED' ||
      Object.values(existing.contracts || {}).some((c) => c && (c.address !== null || c.verificationStatus === 'VERIFIED'));
    if (hasVerifiedCore) {
      reconciledExisting = true;
      if (!allowReconcileExistingVerified) {
        throw new Error(
          `EXISTING_VERIFIED_EVIDENCE_PROTECTED: ${manifestPath} already contains deployed/VERIFIED contracts; pass explicit reconciliation only if identical`
        );
      }
      for (const [key, prev] of Object.entries(existing.contracts || {})) {
        if (!prev?.address) continue;
        const next = (incomingManifest.contracts as Record<string, { address?: string | null; deploymentTxHash?: string | null; runtimeBytecodeHash?: string | null } | undefined>)[key];
        if (!next?.address || next.address.toLowerCase() !== prev.address.toLowerCase()) {
          throw new Error(
            `EXISTING_MANIFEST_OVERWRITE_CONFLICT: contracts.${key}.address ${prev.address} conflicts with ${String(next?.address)}`
          );
        }
        if (prev.deploymentTxHash && next.deploymentTxHash && prev.deploymentTxHash.toLowerCase() !== next.deploymentTxHash.toLowerCase()) {
          throw new Error(
            `EXISTING_MANIFEST_OVERWRITE_CONFLICT: contracts.${key}.deploymentTxHash ${prev.deploymentTxHash} conflicts with ${next.deploymentTxHash}`
          );
        }
        if (prev.runtimeBytecodeHash && next.runtimeBytecodeHash && prev.runtimeBytecodeHash.toLowerCase() !== next.runtimeBytecodeHash.toLowerCase()) {
          throw new Error(
            `EXISTING_MANIFEST_OVERWRITE_CONFLICT: contracts.${key}.runtimeBytecodeHash conflicts`
          );
        }
      }
      coreGovLower = validateExistingIdentityForUpdate(
        existing.ownershipGovernance?.expectedGovernanceAddress,
        incomingManifest.ownershipGovernance?.expectedGovernanceAddress,
        'manifest.ownershipGovernance.expectedGovernanceAddress',
        'governance',
        existing.chainId ?? incomingManifest.chainId
      );
      coreGuardianLower = validateExistingIdentityForUpdate(
        existing.ownershipGovernance?.emergencyPauseGuardian,
        incomingManifest.ownershipGovernance?.emergencyPauseGuardian,
        'manifest.ownershipGovernance.emergencyPauseGuardian',
        'guardian',
        existing.chainId ?? incomingManifest.chainId
      );
    }
  }

  if (fs.existsSync(companionPath)) {
    let existingCompRaw: unknown;
    try {
      existingCompRaw = JSON.parse(fs.readFileSync(companionPath, 'utf8'));
    } catch (err: any) {
      throw new Error(`CORRUPT_EXISTING_COMPANION: ${companionPath} cannot be parsed (${err?.message || err})`);
    }
    const existingComp = existingCompRaw as Partial<CompanionSecurityContractRecord>;
    if (existingComp.verificationStatus === 'VERIFIED' || existingComp.address !== null) {
      reconciledExisting = true;
      if (!allowReconcileExistingVerified) {
        throw new Error(
          `EXISTING_VERIFIED_EVIDENCE_PROTECTED: ${companionPath} already contains deployed/VERIFIED ElisCircuitBreaker (${String(existingComp.address)})`
        );
      }
      if (!existingComp.address || !incomingCompanion.address || existingComp.address.toLowerCase() !== incomingCompanion.address.toLowerCase()) {
        throw new Error(
          `EXISTING_COMPANION_OVERWRITE_CONFLICT: address ${String(existingComp.address)} conflicts with ${String(incomingCompanion.address)}`
        );
      }
      if (
        existingComp.deploymentTxHash &&
        incomingCompanion.deploymentTxHash &&
        existingComp.deploymentTxHash.toLowerCase() !== incomingCompanion.deploymentTxHash.toLowerCase()
      ) {
        throw new Error('EXISTING_COMPANION_OVERWRITE_CONFLICT: deploymentTxHash conflicts');
      }
      compGovLower = validateExistingIdentityForUpdate(
        existingComp.expectedGovernanceAddress,
        incomingCompanion.expectedGovernanceAddress,
        'companionCircuitBreaker.expectedGovernanceAddress',
        'governance',
        existingComp.chainId ?? incomingCompanion.chainId
      );
      compGuardianLower = validateExistingIdentityForUpdate(
        existingComp.expectedEmergencyGuardian,
        incomingCompanion.expectedEmergencyGuardian,
        'companionCircuitBreaker.expectedEmergencyGuardian',
        'guardian',
        existingComp.chainId ?? incomingCompanion.chainId
      );
    }
  }

  if (coreGovLower && compGovLower && coreGovLower !== compGovLower) {
    throw new Error(
      `EXISTING_CORE_COMPANION_IDENTITY_MISMATCH: core governance ${coreGovLower} != companion ${compGovLower}`
    );
  }
  if (coreGuardianLower && compGuardianLower && coreGuardianLower !== compGuardianLower) {
    throw new Error(
      `EXISTING_CORE_COMPANION_IDENTITY_MISMATCH: core guardian ${coreGuardianLower} != companion ${compGuardianLower}`
    );
  }

  return reconciledExisting;
}

const DEFAULT_STALE_LOCK_MAX_AGE_MS = 15 * 60 * 1000;

interface PersistenceLockMetadata {
  schema: 'elis.persistence-lock.v1';
  txId: string;
  pid: number;
  acquiredAtIso: string;
  acquiredAtMs: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    if (err && String(err.code) === 'EPERM') {
      return true;
    }
    return false;
  }
}

function tryInspectExistingLock(lockPath: string): {
  meta: Partial<PersistenceLockMetadata> | null;
  ageMs: number;
} {
  let ageMs = 0;
  try {
    const stat = fs.statSync(lockPath);
    ageMs = Math.max(0, Date.now() - stat.mtimeMs);
  } catch {
    return { meta: null, ageMs: 0 };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<PersistenceLockMetadata>;
    if (typeof parsed.acquiredAtMs === 'number' && Number.isFinite(parsed.acquiredAtMs)) {
      ageMs = Math.max(0, Date.now() - parsed.acquiredAtMs);
    }
    return { meta: parsed, ageMs };
  } catch {
    return { meta: null, ageMs };
  }
}

export function defaultLockPathForManifest(manifestPath: string): string {
  return path.join(path.dirname(manifestPath), '.deployment-persist.lock');
}

export function acquireExclusivePersistenceLock(
  lockPath: string,
  ownerTxId: string,
  staleLockMaxAgeMs = DEFAULT_STALE_LOCK_MAX_AGE_MS
): void {
  const dir = path.dirname(lockPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const effectiveStaleMs =
    Number.isFinite(staleLockMaxAgeMs) && staleLockMaxAgeMs > 0 ? staleLockMaxAgeMs : DEFAULT_STALE_LOCK_MAX_AGE_MS;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      try {
        const now = Date.now();
        const payload: PersistenceLockMetadata = {
          schema: 'elis.persistence-lock.v1',
          txId: ownerTxId,
          pid: process.pid,
          acquiredAtIso: new Date(now).toISOString(),
          acquiredAtMs: now
        };
        fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (err: any) {
      if (!err || String(err.code) !== 'EEXIST') {
        throw err;
      }
      const { meta, ageMs } = tryInspectExistingLock(lockPath);
      const existingPid = meta && typeof meta.pid === 'number' ? meta.pid : null;
      const ownerAlive = existingPid !== null ? isProcessAlive(existingPid) : false;
      const canReclaimStale = attempt === 0 && ageMs >= effectiveStaleMs && !ownerAlive;
      if (!canReclaimStale) {
        throw new Error(
          `PERSISTENCE_LOCK_ACTIVE: Exclusive deployment lock held at ${lockPath} (pid=${String(existingPid)}, ageMs=${Math.round(ageMs)}, ownerAlive=${ownerAlive})`
        );
      }
      safeUnlinkIfExists(lockPath);
    }
  }
}

export function releaseExclusivePersistenceLock(lockPath: string, ownerTxId: string): void {
  if (!fs.existsSync(lockPath)) {
    return;
  }
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistenceLockMetadata>;
    if (parsed.txId === ownerTxId) {
      safeUnlinkIfExists(lockPath);
    }
  } catch {
    // Preserve lock file if corrupted or owned by another writer
  }
}

export function defaultJournalPathForManifest(manifestPath: string): string {
  return path.join(path.dirname(manifestPath), '.deployment-commit-journal.json');
}

function validateManifestBackupContent(
  raw: string,
  expectedSha256?: string | null,
  expectedChainId?: number
): TestnetDeploymentManifest {
  if (expectedSha256 && sha256Hex(raw) !== expectedSha256) {
    throw new Error('RECOVERY_BACKUP_CHECKSUM_MISMATCH: Manifest backup SHA-256 does not match journal checksum');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new Error(`RECOVERY_BACKUP_CORRUPT: Manifest backup is not valid JSON (${err?.message || err})`);
  }
  const val = validateTestnetDeploymentManifest(parsed);
  if (!val.valid) {
    throw new Error(
      `RECOVERY_BACKUP_INVALID_SCHEMA: Manifest backup failed schema validation (${val.violations.map((v) => v.code).join(', ')})`
    );
  }
  const manifest = parsed as TestnetDeploymentManifest;
  if (typeof expectedChainId === 'number' && manifest.chainId !== expectedChainId) {
    throw new Error(
      `RECOVERY_BACKUP_CHAIN_MISMATCH: Manifest backup chainId ${manifest.chainId} != expected ${expectedChainId}`
    );
  }
  return manifest;
}

function validateCompanionBackupContent(
  raw: string,
  expectedSha256?: string | null,
  expectedChainId?: number
): CompanionSecurityContractRecord {
  if (expectedSha256 && sha256Hex(raw) !== expectedSha256) {
    throw new Error('RECOVERY_BACKUP_CHECKSUM_MISMATCH: Companion backup SHA-256 does not match journal checksum');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new Error(`RECOVERY_BACKUP_CORRUPT: Companion backup is not valid JSON (${err?.message || err})`);
  }
  const val = validateCompanionSecurityContractEvidence(parsed as CompanionSecurityContractRecord);
  if (!val.valid) {
    throw new Error(
      `RECOVERY_BACKUP_INVALID_SCHEMA: Companion backup failed schema validation (${val.violations.map((v) => v.code).join(', ')})`
    );
  }
  const companion = parsed as CompanionSecurityContractRecord;
  if (typeof expectedChainId === 'number' && companion.chainId !== expectedChainId) {
    throw new Error(
      `RECOVERY_BACKUP_CHAIN_MISMATCH: Companion backup chainId ${companion.chainId} != expected ${expectedChainId}`
    );
  }
  return companion;
}

function assertBackupPairIdentityConsistency(
  manifestBackup: TestnetDeploymentManifest | null,
  companionBackup: CompanionSecurityContractRecord | null
): void {
  if (!manifestBackup || !companionBackup) {
    return;
  }
  if (manifestBackup.chainId !== companionBackup.chainId) {
    throw new Error(
      `RECOVERY_BACKUP_PAIR_MISMATCH: manifest chainId ${manifestBackup.chainId} != companion chainId ${companionBackup.chainId}`
    );
  }
  const mg = manifestBackup.ownershipGovernance?.expectedGovernanceAddress;
  const cg = companionBackup.expectedGovernanceAddress;
  if (mg && cg && mg.toLowerCase() !== cg.toLowerCase()) {
    throw new Error('RECOVERY_BACKUP_PAIR_MISMATCH: manifest and companion backup governance addresses disagree');
  }
  const me = manifestBackup.ownershipGovernance?.emergencyPauseGuardian;
  const ce = companionBackup.expectedEmergencyGuardian;
  if (me && ce && me.toLowerCase() !== ce.toLowerCase()) {
    throw new Error('RECOVERY_BACKUP_PAIR_MISMATCH: manifest and companion backup guardian addresses disagree');
  }
}

export interface RecoverPersistenceOptions {
  lockPath?: string;
  staleLockMaxAgeMs?: number;
}

export function recoverInterruptedDeploymentPersistence(
  journalPath: string,
  options: RecoverPersistenceOptions = {}
): RecoveryResult {
  if (!fs.existsSync(journalPath)) {
    return {
      recovered: false,
      action: 'NO_PENDING_JOURNAL',
      txId: null,
      details: 'No pending deployment commit journal present'
    };
  }

  const recoveryOwnerId = `recover-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const lockPath = options.lockPath ?? path.join(path.dirname(journalPath), '.deployment-persist.lock');
  acquireExclusivePersistenceLock(lockPath, recoveryOwnerId, options.staleLockMaxAgeMs);

  try {
    if (!fs.existsSync(journalPath)) {
      return {
        recovered: false,
        action: 'NO_PENDING_JOURNAL',
        txId: null,
        details: 'No pending deployment commit journal present'
      };
    }

    let parsedJournal: unknown;
    try {
      parsedJournal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    } catch (err: any) {
      throw new Error(`RECOVERY_JOURNAL_CORRUPT: Journal at ${journalPath} is unreadable JSON (${err?.message || err})`);
    }
    const journal = parsedJournal as Partial<DeploymentCommitJournal>;
    if (
      !journal ||
      journal.schema !== 'elis.deployment-commit-journal.v1' ||
      typeof journal.txId !== 'string' ||
      !journal.txId ||
      typeof journal.manifestPath !== 'string' ||
      typeof journal.companionPath !== 'string' ||
      typeof journal.manifestTempPath !== 'string' ||
      typeof journal.companionTempPath !== 'string' ||
      typeof journal.manifestBackupPath !== 'string' ||
      typeof journal.companionBackupPath !== 'string' ||
      typeof journal.hadManifestBefore !== 'boolean' ||
      typeof journal.hadCompanionBefore !== 'boolean' ||
      typeof journal.expectedManifestSha256 !== 'string' ||
      typeof journal.expectedCompanionSha256 !== 'string'
    ) {
      throw new Error(`RECOVERY_JOURNAL_INVALID: Journal at ${journalPath} is missing required commit metadata`);
    }

    const cleanupArtifacts = () => {
      safeUnlinkIfExists(journal.manifestTempPath!);
      safeUnlinkIfExists(journal.companionTempPath!);
      safeUnlinkIfExists(journal.manifestBackupPath!);
      safeUnlinkIfExists(journal.companionBackupPath!);
      safeUnlinkIfExists(journalPath);
    };

    if (journal.state === 'COMMITTED' || journal.state === 'ROLLED_BACK') {
      cleanupArtifacts();
      return {
        recovered: true,
        action: 'CLEANED_COMMITTED_JOURNAL',
        txId: journal.txId,
        details: `Cleaned completed journal (${journal.state}) for txId=${journal.txId}`
      };
    }

    const manifestRaw = fs.existsSync(journal.manifestPath) ? fs.readFileSync(journal.manifestPath, 'utf8') : null;
    const companionRaw = fs.existsSync(journal.companionPath) ? fs.readFileSync(journal.companionPath, 'utf8') : null;
    const manifestCommitted =
      manifestRaw !== null && sha256Hex(manifestRaw) === journal.expectedManifestSha256;
    const companionCommitted =
      companionRaw !== null && sha256Hex(companionRaw) === journal.expectedCompanionSha256;

    if (manifestCommitted && companionCommitted && manifestRaw !== null && companionRaw !== null) {
      // Confirm the committed pair passes full schema & dual-manifest consistency before finalizing
      const committedManifest = validateManifestBackupContent(manifestRaw, journal.expectedManifestSha256, journal.expectedChainId);
      const committedCompanion = validateCompanionBackupContent(companionRaw, journal.expectedCompanionSha256, journal.expectedChainId);
      validateDualManifestConsistency(committedManifest, committedCompanion);
      cleanupArtifacts();
      return {
        recovered: true,
        action: 'FINALIZED_VERIFIED_COMMIT',
        txId: journal.txId,
        details: `Both manifest and companion files already matched expected checksums for txId=${journal.txId}`
      };
    }

    // Validate ALL required pre-transaction backups BEFORE mutating either live file or deleting journal/backups
    let validatedManifestBackup: TestnetDeploymentManifest | null = null;
    let validatedCompanionBackup: CompanionSecurityContractRecord | null = null;

    if (journal.hadManifestBefore) {
      if (!fs.existsSync(journal.manifestBackupPath)) {
        throw new Error(`RECOVERY_BACKUP_MISSING: Expected backup at ${journal.manifestBackupPath}`);
      }
      const backupRaw = fs.readFileSync(journal.manifestBackupPath, 'utf8');
      validatedManifestBackup = validateManifestBackupContent(
        backupRaw,
        journal.manifestBackupSha256,
        journal.expectedChainId
      );
    }

    if (journal.hadCompanionBefore) {
      if (!fs.existsSync(journal.companionBackupPath)) {
        throw new Error(`RECOVERY_BACKUP_MISSING: Expected backup at ${journal.companionBackupPath}`);
      }
      const backupRaw = fs.readFileSync(journal.companionBackupPath, 'utf8');
      validatedCompanionBackup = validateCompanionBackupContent(
        backupRaw,
        journal.companionBackupSha256,
        journal.expectedChainId
      );
    }

    assertBackupPairIdentityConsistency(validatedManifestBackup, validatedCompanionBackup);

    // Apply rollback only after both backups passed structural, checksum, and identity verification
    if (journal.hadManifestBefore) {
      copyFileAndFsync(journal.manifestBackupPath, journal.manifestPath);
    } else {
      safeUnlinkIfExists(journal.manifestPath);
    }

    if (journal.hadCompanionBefore) {
      copyFileAndFsync(journal.companionBackupPath, journal.companionPath);
    } else {
      safeUnlinkIfExists(journal.companionPath);
    }

    cleanupArtifacts();
    return {
      recovered: true,
      action: 'ROLLED_BACK_INTERRUPTED_COMMIT',
      txId: journal.txId,
      details: `Rolled back interrupted dual-manifest commit (state=${journal.state}, txId=${journal.txId})`
    };
  } finally {
    releaseExclusivePersistenceLock(lockPath, recoveryOwnerId);
  }
}

export function persistDeploymentManifestPairAtomic(
  options: PersistDeploymentPairOptions
): PersistDeploymentPairResult {
  const { manifest, companion, manifestPath, companionPath, onStage } = options;
  const journalPath = options.journalPath ?? defaultJournalPathForManifest(manifestPath);
  const lockPath = options.lockPath ?? defaultLockPathForManifest(manifestPath);
  const txId = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  // Acquire exclusive lock BEFORE checking journal/existing files or staging temp artifacts
  acquireExclusivePersistenceLock(lockPath, txId, options.staleLockMaxAgeMs);

  let backupCreated = false;
  const manifestTempPath = `${manifestPath}.tmp.${txId}`;
  const companionTempPath = `${companionPath}.tmp.${txId}`;
  const manifestBackupPath = `${manifestPath}.bak.${txId}`;
  const companionBackupPath = `${companionPath}.bak.${txId}`;

  try {
    if (fs.existsSync(journalPath)) {
      throw new Error(
        `PENDING_DEPLOYMENT_JOURNAL_EXISTS: Unresolved journal at ${journalPath}; run recoverInterruptedDeploymentPersistence() first`
      );
    }

    onStage?.('validate_and_serialize');
    validateDualManifestConsistency(manifest, companion);
    const serializedManifest = serializeDeploymentManifestSafe(manifest);
    const serializedCompanion = serializeCompanionSecurityRecordSafe(companion);
    const expectedManifestSha256 = sha256Hex(serializedManifest);
    const expectedCompanionSha256 = sha256Hex(serializedCompanion);

    onStage?.('check_existing');
    const reconciledExisting = assertExistingPairSafeToUpdate(
      manifestPath,
      companionPath,
      manifest,
      companion,
      Boolean(options.allowReconcileExistingVerified)
    );

    const hadManifestBefore = fs.existsSync(manifestPath);
    const hadCompanionBefore = fs.existsSync(companionPath);
    const manifestBackupSha256 = hadManifestBefore ? sha256Hex(fs.readFileSync(manifestPath, 'utf8')) : null;
    const companionBackupSha256 = hadCompanionBefore ? sha256Hex(fs.readFileSync(companionPath, 'utf8')) : null;

    const journal: DeploymentCommitJournal = {
      schema: 'elis.deployment-commit-journal.v1',
      txId,
      state: 'PREPARED',
      expectedChainId: manifest.chainId,
      manifestPath,
      companionPath,
      manifestTempPath,
      companionTempPath,
      manifestBackupPath,
      companionBackupPath,
      hadManifestBefore,
      hadCompanionBefore,
      manifestBackupSha256,
      companionBackupSha256,
      expectedManifestSha256,
      expectedCompanionSha256,
      createdAtIso: new Date().toISOString()
    };

    try {
      writeAndFsyncFile(manifestTempPath, serializedManifest);
      writeAndFsyncFile(companionTempPath, serializedCompanion);
      onStage?.('stage_temp_files');

      // Re-read & re-validate temp files from disk before committing
      const stagedManifestRaw = fs.readFileSync(manifestTempPath, 'utf8');
      const stagedCompanionRaw = fs.readFileSync(companionTempPath, 'utf8');
      if (sha256Hex(stagedManifestRaw) !== expectedManifestSha256 || sha256Hex(stagedCompanionRaw) !== expectedCompanionSha256) {
        throw new Error('STAGED_TEMP_CHECKSUM_MISMATCH: Disk temp file bytes diverge from serialized payload');
      }
      const reparsedManifest = JSON.parse(stagedManifestRaw) as TestnetDeploymentManifest;
      const reparsedCompanion = JSON.parse(stagedCompanionRaw) as CompanionSecurityContractRecord;
      const mVal = validateTestnetDeploymentManifest(reparsedManifest);
      const cVal = validateCompanionSecurityContractEvidence(reparsedCompanion);
      if (!mVal.valid || !cVal.valid || !cVal.verifiedReady) {
        throw new Error('STAGED_TEMP_REVALIDATION_FAILED: Reparsed temporary manifests failed schema validation');
      }
      onStage?.('verify_staged_temp_files');

      if (hadManifestBefore) {
        copyFileAndFsync(manifestPath, manifestBackupPath);
      }
      if (hadCompanionBefore) {
        copyFileAndFsync(companionPath, companionBackupPath);
      }
      backupCreated = true;
      writeAndFsyncFile(journalPath, JSON.stringify(journal, null, 2) + '\n');
      onStage?.('write_backups_and_journal');

      journal.state = 'COMMITTING_MANIFEST';
      writeAndFsyncFile(journalPath, JSON.stringify(journal, null, 2) + '\n');
      replaceFileWindowsSafe(manifestTempPath, manifestPath);
      onStage?.('commit_manifest');

      journal.state = 'COMMITTING_COMPANION';
      writeAndFsyncFile(journalPath, JSON.stringify(journal, null, 2) + '\n');
      replaceFileWindowsSafe(companionTempPath, companionPath);
      onStage?.('commit_companion');

      const finalManifestRaw = fs.readFileSync(manifestPath, 'utf8');
      const finalCompanionRaw = fs.readFileSync(companionPath, 'utf8');
      if (sha256Hex(finalManifestRaw) !== expectedManifestSha256 || sha256Hex(finalCompanionRaw) !== expectedCompanionSha256) {
        throw new Error('FINAL_COMMIT_CHECKSUM_MISMATCH: Committed files do not match staged checksums');
      }
      onStage?.('verify_committed_pair');

      journal.state = 'COMMITTED';
      writeAndFsyncFile(journalPath, JSON.stringify(journal, null, 2) + '\n');
      safeUnlinkIfExists(manifestBackupPath);
      safeUnlinkIfExists(companionBackupPath);
      safeUnlinkIfExists(journalPath);

      return {
        persisted: true,
        txId,
        manifestPath,
        companionPath,
        manifestSha256: expectedManifestSha256,
        companionSha256: expectedCompanionSha256,
        reconciledExisting
      };
    } catch (err) {
      // Roll back cleanly to pre-transaction backups whenever backups/journal exist
      try {
        if (backupCreated) {
          if (hadManifestBefore && fs.existsSync(manifestBackupPath)) {
            copyFileAndFsync(manifestBackupPath, manifestPath);
          } else if (!hadManifestBefore) {
            safeUnlinkIfExists(manifestPath);
          }
          if (hadCompanionBefore && fs.existsSync(companionBackupPath)) {
            copyFileAndFsync(companionBackupPath, companionPath);
          } else if (!hadCompanionBefore) {
            safeUnlinkIfExists(companionPath);
          }
          safeUnlinkIfExists(manifestBackupPath);
          safeUnlinkIfExists(companionBackupPath);
          safeUnlinkIfExists(journalPath);
        }
        safeUnlinkIfExists(manifestTempPath);
        safeUnlinkIfExists(companionTempPath);
      } catch {
        // Leave journal intact so recoverInterruptedDeploymentPersistence() can complete rollback
      }
      throw err;
    }
  } finally {
    releaseExclusivePersistenceLock(lockPath, txId);
  }
}

export interface FileBundleEntryInput {
  key: string;
  targetPath: string;
  content: string;
  validateContent?: (content: string) => void;
}

interface FileBundleJournalEntry {
  key: string;
  targetPath: string;
  tempPath: string;
  backupPath: string;
  hadBefore: boolean;
  backupSha256: string | null;
  expectedSha256: string;
}

export interface FileBundleCommitJournal {
  schema: 'elis.file-bundle-commit-journal.v1';
  txId: string;
  state: 'PREPARED' | 'COMMITTING' | 'COMMITTED' | 'ROLLED_BACK';
  entries: FileBundleJournalEntry[];
  createdAtIso: string;
}

export interface PersistFileBundleOptions {
  entries: FileBundleEntryInput[];
  journalPath: string;
  lockPath?: string;
  staleLockMaxAgeMs?: number;
  onStage?: (stage: 'validate_and_stage' | 'write_backups_and_journal' | 'commit_entries' | 'verify_committed_bundle', key?: string) => void;
}

export function recoverInterruptedFileBundlePersistence(
  journalPath: string,
  options: { lockPath?: string; staleLockMaxAgeMs?: number; validators?: Record<string, (content: string) => void> } = {}
): RecoveryResult {
  if (!fs.existsSync(journalPath)) {
    return {
      recovered: false,
      action: 'NO_PENDING_JOURNAL',
      txId: null,
      details: 'No pending file-bundle commit journal present'
    };
  }
  const ownerId = `recover-bundle-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const lockPath = options.lockPath ?? `${journalPath}.lock`;
  acquireExclusivePersistenceLock(lockPath, ownerId, options.staleLockMaxAgeMs);

  try {
    if (!fs.existsSync(journalPath)) {
      return {
        recovered: false,
        action: 'NO_PENDING_JOURNAL',
        txId: null,
        details: 'No pending file-bundle commit journal present'
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    } catch (err: any) {
      throw new Error(`RECOVERY_BUNDLE_JOURNAL_CORRUPT: ${err?.message || err}`);
    }
    const journal = parsed as Partial<FileBundleCommitJournal>;
    if (!journal || journal.schema !== 'elis.file-bundle-commit-journal.v1' || !journal.txId || !Array.isArray(journal.entries)) {
      throw new Error('RECOVERY_BUNDLE_JOURNAL_INVALID: Malformed bundle commit journal');
    }

    const cleanup = () => {
      for (const entry of journal.entries!) {
        safeUnlinkIfExists(entry.tempPath);
        safeUnlinkIfExists(entry.backupPath);
      }
      safeUnlinkIfExists(journalPath);
    };

    if (journal.state === 'COMMITTED' || journal.state === 'ROLLED_BACK') {
      cleanup();
      return {
        recovered: true,
        action: 'CLEANED_COMMITTED_JOURNAL',
        txId: journal.txId,
        details: `Cleaned completed bundle journal (${journal.state}) for txId=${journal.txId}`
      };
    }

    const allCommitted = journal.entries.every(
      (e) => fs.existsSync(e.targetPath) && sha256Hex(fs.readFileSync(e.targetPath, 'utf8')) === e.expectedSha256
    );
    if (allCommitted) {
      if (options.validators) {
        for (const e of journal.entries) {
          options.validators[e.key]?.(fs.readFileSync(e.targetPath, 'utf8'));
        }
      }
      cleanup();
      return {
        recovered: true,
        action: 'FINALIZED_VERIFIED_COMMIT',
        txId: journal.txId,
        details: `All ${journal.entries.length} committed bundle files matched expected checksums`
      };
    }

    // Pre-validate every backup before mutating any live target
    for (const entry of journal.entries) {
      if (entry.hadBefore) {
        if (!fs.existsSync(entry.backupPath)) {
          throw new Error(`RECOVERY_BACKUP_MISSING: Expected bundle backup at ${entry.backupPath}`);
        }
        const backupRaw = fs.readFileSync(entry.backupPath, 'utf8');
        if (entry.backupSha256 && sha256Hex(backupRaw) !== entry.backupSha256) {
          throw new Error(`RECOVERY_BACKUP_CHECKSUM_MISMATCH: Bundle backup ${entry.key} failed SHA-256 verification`);
        }
        options.validators?.[entry.key]?.(backupRaw);
      }
    }

    for (const entry of journal.entries) {
      if (entry.hadBefore) {
        copyFileAndFsync(entry.backupPath, entry.targetPath);
      } else {
        safeUnlinkIfExists(entry.targetPath);
      }
    }
    cleanup();
    return {
      recovered: true,
      action: 'ROLLED_BACK_INTERRUPTED_COMMIT',
      txId: journal.txId,
      details: `Rolled back interrupted ${journal.entries.length}-file bundle commit`
    };
  } finally {
    releaseExclusivePersistenceLock(lockPath, ownerId);
  }
}

export function persistValidatedFileBundleAtomic(options: PersistFileBundleOptions): { txId: string; paths: string[] } {
  const { entries, journalPath, onStage } = options;
  if (entries.length === 0) {
    throw new Error('EMPTY_FILE_BUNDLE: At least one entry is required');
  }
  const lockPath = options.lockPath ?? `${journalPath}.lock`;
  const txId = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  acquireExclusivePersistenceLock(lockPath, txId, options.staleLockMaxAgeMs);

  let backupCreated = false;
  const journalEntries: FileBundleJournalEntry[] = entries.map((e) => {
    const hadBefore = fs.existsSync(e.targetPath);
    return {
      key: e.key,
      targetPath: e.targetPath,
      tempPath: `${e.targetPath}.tmp.${txId}`,
      backupPath: `${e.targetPath}.bak.${txId}`,
      hadBefore,
      backupSha256: hadBefore ? sha256Hex(fs.readFileSync(e.targetPath, 'utf8')) : null,
      expectedSha256: sha256Hex(e.content)
    };
  });

  try {
    if (fs.existsSync(journalPath)) {
      throw new Error(`PENDING_BUNDLE_JOURNAL_EXISTS: Unresolved journal at ${journalPath}; run recovery first`);
    }

    const journal: FileBundleCommitJournal = {
      schema: 'elis.file-bundle-commit-journal.v1',
      txId,
      state: 'PREPARED',
      entries: journalEntries,
      createdAtIso: new Date().toISOString()
    };

    try {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const jEntry = journalEntries[i];
        entry.validateContent?.(entry.content);
        writeAndFsyncFile(jEntry.tempPath, entry.content);
        const reparsed = fs.readFileSync(jEntry.tempPath, 'utf8');
        if (sha256Hex(reparsed) !== jEntry.expectedSha256) {
          throw new Error(`STAGED_BUNDLE_CHECKSUM_MISMATCH: ${entry.key}`);
        }
        entry.validateContent?.(reparsed);
        onStage?.('validate_and_stage', entry.key);
      }

      for (const jEntry of journalEntries) {
        if (jEntry.hadBefore) {
          copyFileAndFsync(jEntry.targetPath, jEntry.backupPath);
        }
      }
      backupCreated = true;
      writeAndFsyncFile(journalPath, JSON.stringify(journal, null, 2) + '\n');
      onStage?.('write_backups_and_journal');

      journal.state = 'COMMITTING';
      writeAndFsyncFile(journalPath, JSON.stringify(journal, null, 2) + '\n');
      for (let i = 0; i < entries.length; i++) {
        replaceFileWindowsSafe(journalEntries[i].tempPath, journalEntries[i].targetPath);
        onStage?.('commit_entries', entries[i].key);
      }

      for (const jEntry of journalEntries) {
        if (!fs.existsSync(jEntry.targetPath) || sha256Hex(fs.readFileSync(jEntry.targetPath, 'utf8')) !== jEntry.expectedSha256) {
          throw new Error(`FINAL_BUNDLE_CHECKSUM_MISMATCH: ${jEntry.key}`);
        }
      }
      onStage?.('verify_committed_bundle');

      journal.state = 'COMMITTED';
      writeAndFsyncFile(journalPath, JSON.stringify(journal, null, 2) + '\n');
      for (const jEntry of journalEntries) {
        safeUnlinkIfExists(jEntry.backupPath);
      }
      safeUnlinkIfExists(journalPath);
      return { txId, paths: journalEntries.map((e) => e.targetPath) };
    } catch (err) {
      try {
        if (backupCreated) {
          for (const jEntry of journalEntries) {
            if (jEntry.hadBefore && fs.existsSync(jEntry.backupPath)) {
              copyFileAndFsync(jEntry.backupPath, jEntry.targetPath);
            } else if (!jEntry.hadBefore) {
              safeUnlinkIfExists(jEntry.targetPath);
            }
            safeUnlinkIfExists(jEntry.backupPath);
          }
          safeUnlinkIfExists(journalPath);
        }
        for (const jEntry of journalEntries) {
          safeUnlinkIfExists(jEntry.tempPath);
        }
      } catch {
        // Preserve journal for recoverInterruptedFileBundlePersistence
      }
      throw err;
    }
  } finally {
    releaseExclusivePersistenceLock(lockPath, txId);
  }
}

export function writeFileAtomicWindowsSafe(targetPath: string, content: string): void {
  const txId = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tempPath = `${targetPath}.tmp.${txId}`;
  try {
    writeAndFsyncFile(tempPath, content);
    replaceFileWindowsSafe(tempPath, targetPath);
  } catch (err) {
    safeUnlinkIfExists(tempPath);
    throw err;
  }
}
