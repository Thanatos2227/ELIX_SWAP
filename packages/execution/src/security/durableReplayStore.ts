import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuthorizationBoundaryBreachError } from '@elis/contracts';

interface SqliteStatementLike {
    run(...params: unknown[]): { changes: number | bigint };
    get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabaseLike {
    exec(sql: string): void;
    prepare(sql: string): SqliteStatementLike;
    close(): void;
}

function getDatabaseSyncConstructor(): new (path: string) => SqliteDatabaseLike {
    if (typeof window !== 'undefined' || typeof document !== 'undefined') {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'DURABLE_REPLAY_STORE_UNAVAILABLE_IN_BROWSER: Single-use security replay protection requires Node.js SQLite storage.'
        );
    }
    const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
    if (!isNode) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'DURABLE_REPLAY_STORE_UNAVAILABLE: Node.js runtime is required for durable replay protection.'
        );
    }

    let sqliteModule: { DatabaseSync?: new (path: string) => SqliteDatabaseLike } | undefined;
    if (typeof (process as any).getBuiltinModule === 'function') {
        sqliteModule = (process as any).getBuiltinModule('node:sqlite');
    }
    if (!sqliteModule) {
        const nodeRequire = (globalThis as any).require || (typeof require !== 'undefined' ? require : undefined);
        if (typeof nodeRequire === 'function') {
            sqliteModule = nodeRequire('node:sqlite');
        } else {
            const modulePkg = (process as any).getBuiltinModule?.('node:module');
            if (modulePkg?.createRequire) {
                const req = modulePkg.createRequire(path.resolve(process.cwd(), 'package.json'));
                sqliteModule = req('node:sqlite');
            }
        }
    }

    if (!sqliteModule?.DatabaseSync) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'DURABLE_REPLAY_STORE_UNAVAILABLE: Missing node:sqlite DatabaseSync support.'
        );
    }
    return sqliteModule.DatabaseSync;
}

export interface ConsumeConfirmationTokenRecord {
    readonly tokenId: string;
    readonly rawToken: string;
    readonly purpose: string;
    readonly intentDigest: string;
    readonly chainId: number;
    readonly signerAddress: string;
    readonly authorizationId?: string;
    readonly issuedAtMs: number;
    readonly expiresAtMs: number;
    readonly consumedAtMs: number;
}

export interface ConsumeBroadcastAuthorizationRecord {
    readonly authorizationId: string;
    readonly sourceChainId: number;
    readonly destinationChainId: number;
    readonly signerAddress: string;
    readonly calldataHash: string;
    readonly expiresAtMs: number;
    readonly consumedAtMs: number;
}

export interface SingleUseReplayStore {
    hasConsumedConfirmationToken(tokenId: string): boolean;
    consumeConfirmationTokenAtomic(record: ConsumeConfirmationTokenRecord): void;
    hasConsumedBroadcastAuthorization(authorizationId: string): boolean;
    consumeBroadcastAuthorizationAtomic(record: ConsumeBroadcastAuthorizationRecord): void;
    close(): void;
}

function hashOpaqueToken(rawToken: string): string {
    return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function isProductionRuntime(env: Record<string, string | undefined> = process.env): boolean {
    const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
    const elisEnv = env.ELIS_RUNTIME_ENV?.trim().toUpperCase();
    return nodeEnv === 'production' || elisEnv === 'PRODUCTION';
}

/**
 * Durable, ACID-transactional SQLite single-use replay store backed by Node's
 * built-in `node:sqlite`. Fails closed on `:memory:`, storage errors, locking
 * failures, corruption, or ambiguous commits, with zero in-memory fallback.
 */
export class SQLiteSingleUseReplayStore implements SingleUseReplayStore {
    public readonly dbPath: string;
    private readonly db: SqliteDatabaseLike;
    private closed = false;

    constructor(dbPath: string) {
        if (typeof dbPath !== 'string' || dbPath.trim() === '') {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'DURABLE_REPLAY_STORE_INVALID_PATH: Explicit persistent SQLite file path is required.'
            );
        }
        const trimmed = dbPath.trim();
        if (trimmed === ':memory:' || trimmed.toLowerCase().includes(':memory:') || trimmed.startsWith('file::memory:')) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'DURABLE_REPLAY_IN_MEMORY_PROHIBITED: Security-critical replay state cannot use :memory: storage.'
            );
        }

        const resolvedPath = path.resolve(trimmed);
        const parentDir = path.dirname(resolvedPath);
        try {
            fs.mkdirSync(parentDir, { recursive: true });
        } catch (err: any) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `DURABLE_REPLAY_STORE_UNAVAILABLE: Failed to initialize replay directory (${err?.message || err}).`
            );
        }

        const DatabaseSyncClass = getDatabaseSyncConstructor();
        let openedDb: SqliteDatabaseLike | undefined;
        try {
            this.dbPath = resolvedPath;
            openedDb = new DatabaseSyncClass(resolvedPath);
            this.db = openedDb;
            this.initializeSchema();
        } catch (err: any) {
            try {
                openedDb?.close?.();
            } catch {
                // ignore secondary close failure when failing closed
            }
            if (err instanceof AuthorizationBoundaryBreachError) {
                throw err;
            }
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `DURABLE_REPLAY_STORE_CORRUPT_OR_UNAVAILABLE: Unable to open SQLite replay database (${err?.message || err}).`
            );
        }
    }

    private assertOpen(): void {
        if (this.closed) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                'DURABLE_REPLAY_STORE_CLOSED: Replay store has been closed; failing closed.'
            );
        }
    }

    private initializeSchema(): void {
        this.db.exec('PRAGMA busy_timeout = 10000;');
        const existingTable = this.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'consumed_broadcast_authorizations'")
            .get();
        if (!existingTable) {
            this.db.exec(`
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = FULL;

                CREATE TABLE IF NOT EXISTS consumed_confirmation_tokens (
                    token_id TEXT PRIMARY KEY,
                    token_hash TEXT NOT NULL UNIQUE,
                    purpose TEXT NOT NULL,
                    intent_digest TEXT NOT NULL,
                    chain_id INTEGER NOT NULL,
                    signer_address TEXT NOT NULL,
                    authorization_id TEXT,
                    issued_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    consumed_at_ms INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS consumed_broadcast_authorizations (
                    authorization_id TEXT PRIMARY KEY,
                    source_chain_id INTEGER NOT NULL,
                    destination_chain_id INTEGER NOT NULL,
                    signer_address TEXT NOT NULL,
                    calldata_hash TEXT NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    consumed_at_ms INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_consumed_tokens_intent
                    ON consumed_confirmation_tokens(intent_digest, chain_id, signer_address);
                CREATE INDEX IF NOT EXISTS idx_consumed_auths_signer
                    ON consumed_broadcast_authorizations(signer_address, source_chain_id);
            `);
        } else {
            this.db.exec('PRAGMA synchronous = FULL;');
        }

        const integrityRow = this.db.prepare('PRAGMA quick_check(1)').get();
        const integrityVal = integrityRow ? Object.values(integrityRow)[0] : undefined;
        if (integrityVal !== 'ok') {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `DURABLE_REPLAY_STORE_CORRUPTED: SQLite quick_check returned "${String(integrityVal)}".`
            );
        }
    }

    private runImmediateTransaction(fn: () => void): void {
        this.assertOpen();
        let inTx = false;
        try {
            this.db.exec('BEGIN IMMEDIATE');
            inTx = true;
            fn();
            this.db.exec('COMMIT');
            inTx = false;
        } catch (err: any) {
            if (inTx) {
                try {
                    this.db.exec('ROLLBACK');
                } catch (rollbackErr: any) {
                    throw new AuthorizationBoundaryBreachError(
                        'SIGNING_AUTHORIZATION',
                        `DURABLE_REPLAY_AMBIGUOUS_COMMIT: Transaction failed and ROLLBACK failed (${rollbackErr?.message || rollbackErr}).`
                    );
                }
            }
            if (err instanceof AuthorizationBoundaryBreachError) {
                throw err;
            }
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `DURABLE_REPLAY_STORE_FAILURE: SQLite transaction failed (${err?.message || err}).`
            );
        }
    }

    public hasConsumedConfirmationToken(tokenId: string): boolean {
        this.assertOpen();
        try {
            const row = this.db
                .prepare('SELECT token_id FROM consumed_confirmation_tokens WHERE token_id = ?')
                .get(tokenId);
            return Boolean(row?.token_id);
        } catch (err: any) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `DURABLE_REPLAY_READ_FAILURE: Failed reading confirmation token replay state (${err?.message || err}).`
            );
        }
    }

    public consumeConfirmationTokenAtomic(record: ConsumeConfirmationTokenRecord): void {
        const tokenHash = hashOpaqueToken(record.rawToken);
        const normalizedSigner = record.signerAddress.toLowerCase();

        this.runImmediateTransaction(() => {
            const existing = this.db
                .prepare('SELECT token_id, token_hash FROM consumed_confirmation_tokens WHERE token_id = ? OR token_hash = ?')
                .get(record.tokenId, tokenHash);
            if (existing) {
                throw new AuthorizationBoundaryBreachError(
                    'SIGNING_AUTHORIZATION',
                    `CONFIRMATION_TOKEN_REPLAYED: Single-use operator confirmation token "${record.tokenId}" has already been consumed.`
                );
            }

            const result = this.db
                .prepare(`
                    INSERT INTO consumed_confirmation_tokens (
                        token_id,
                        token_hash,
                        purpose,
                        intent_digest,
                        chain_id,
                        signer_address,
                        authorization_id,
                        issued_at_ms,
                        expires_at_ms,
                        consumed_at_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `)
                .run(
                    record.tokenId,
                    tokenHash,
                    record.purpose,
                    record.intentDigest.toLowerCase(),
                    record.chainId,
                    normalizedSigner,
                    record.authorizationId ?? null,
                    record.issuedAtMs,
                    record.expiresAtMs,
                    record.consumedAtMs
                );

            if (Number(result.changes) !== 1) {
                throw new AuthorizationBoundaryBreachError(
                    'SIGNING_AUTHORIZATION',
                    `DURABLE_REPLAY_AMBIGUOUS_COMMIT: Expected 1 inserted replay row, got ${String(result.changes)}.`
                );
            }
        });
    }

    public hasConsumedBroadcastAuthorization(authorizationId: string): boolean {
        this.assertOpen();
        try {
            const row = this.db
                .prepare('SELECT authorization_id FROM consumed_broadcast_authorizations WHERE authorization_id = ?')
                .get(authorizationId);
            return Boolean(row?.authorization_id);
        } catch (err: any) {
            throw new AuthorizationBoundaryBreachError(
                'SIGNING_AUTHORIZATION',
                `DURABLE_REPLAY_READ_FAILURE: Failed reading broadcast authorization replay state (${err?.message || err}).`
            );
        }
    }

    public consumeBroadcastAuthorizationAtomic(record: ConsumeBroadcastAuthorizationRecord): void {
        const normalizedSigner = record.signerAddress.toLowerCase();

        this.runImmediateTransaction(() => {
            const existing = this.db
                .prepare('SELECT authorization_id FROM consumed_broadcast_authorizations WHERE authorization_id = ?')
                .get(record.authorizationId);
            if (existing) {
                throw new AuthorizationBoundaryBreachError(
                    'SIGNING_AUTHORIZATION',
                    `AUTHORIZATION_REPLAYED: BroadcastAuthorization "${record.authorizationId}" has already been consumed.`
                );
            }

            const result = this.db
                .prepare(`
                    INSERT INTO consumed_broadcast_authorizations (
                        authorization_id,
                        source_chain_id,
                        destination_chain_id,
                        signer_address,
                        calldata_hash,
                        expires_at_ms,
                        consumed_at_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                `)
                .run(
                    record.authorizationId,
                    record.sourceChainId,
                    record.destinationChainId,
                    normalizedSigner,
                    record.calldataHash.toLowerCase(),
                    record.expiresAtMs,
                    record.consumedAtMs
                );

            if (Number(result.changes) !== 1) {
                throw new AuthorizationBoundaryBreachError(
                    'SIGNING_AUTHORIZATION',
                    `DURABLE_REPLAY_AMBIGUOUS_COMMIT: Expected 1 inserted authorization row, got ${String(result.changes)}.`
                );
            }
        });
    }

    public close(): void {
        if (!this.closed) {
            this.closed = true;
            this.db.close();
        }
    }
}

const cachedStoresByPath = new Map<string, SQLiteSingleUseReplayStore>();

export function resolveDefaultDurableReplayStore(params?: {
    readonly explicitDbPath?: string;
    readonly env?: Record<string, string | undefined>;
    readonly scope?: string;
}): SQLiteSingleUseReplayStore {
    const env = params?.env ?? process.env;
    const configuredPath = params?.explicitDbPath?.trim() || env.ELIS_REPLAY_DB_PATH?.trim();

    let targetPath: string;
    if (configuredPath && configuredPath !== '') {
        targetPath = configuredPath;
    } else if (isProductionRuntime(env)) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'DURABLE_REPLAY_STORE_REQUIRED: Production environment requires ELIS_REPLAY_DB_PATH or an explicit SQLiteSingleUseReplayStore instance.'
        );
    } else {
        const safeScope = (params?.scope || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
        targetPath = path.join(os.tmpdir(), 'elixswap-security-state', `replay-${safeScope}.sqlite`);
    }

    const resolved = path.resolve(targetPath);
    const existing = cachedStoresByPath.get(resolved);
    if (existing) {
        return existing;
    }
    const created = new SQLiteSingleUseReplayStore(resolved);
    cachedStoresByPath.set(resolved, created);
    return created;
}

export function resetCachedReplayStoreForTests(dbPath?: string): void {
    if (dbPath) {
        const resolved = path.resolve(dbPath);
        const store = cachedStoresByPath.get(resolved);
        if (store) {
            store.close();
            cachedStoresByPath.delete(resolved);
        }
        return;
    }
    for (const [key, store] of cachedStoresByPath.entries()) {
        store.close();
        cachedStoresByPath.delete(key);
    }
}
