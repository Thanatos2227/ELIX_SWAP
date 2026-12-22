import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import {
    SignerChainScope,
    validateAndNormalizeScopedPrivateKey
} from '../packages/execution/src';

export type SignerRuntimeSource = 'PROCESS_ENV' | 'LOCAL_GITIGNORED_ENV' | 'WINDOWS_USER_REGISTRY' | 'NONE_AVAILABLE';

export interface SecureRuntimeSignerResult {
    rawKey: string | null;
    runtimeSource: SignerRuntimeSource;
}

export function isGitIgnoredFile(repoRoot: string, filename: string): boolean {
    try {
        const gitignorePath = path.join(repoRoot, '.gitignore');
        if (!fs.existsSync(gitignorePath)) {
            return false;
        }
        const gitignoreContent = fs.readFileSync(gitignorePath, 'utf8');
        const lines = gitignoreContent.split(/\r?\n/).map(l => l.trim()).filter(l => Boolean(l && !l.startsWith('#')));
        for (const rule of lines) {
            if (rule === filename)
                return true;
            if (rule === '.env' && filename === '.env')
                return true;
            if (rule === '.env.*' && filename.startsWith('.env.'))
                return true;
        }
        return false;
    }
    catch {
        return false;
    }
}

function parseKeyFromEnvFile(filePath: string, allowedKeys?: string[]): string | null {
    try {
        if (!fs.existsSync(filePath))
            return null;
        const content = fs.readFileSync(filePath, 'utf8');
        const lines = content.split(/\r?\n/);
        const targetKeys = allowedKeys || [
            'ELIS_MAINNET_PRIVATE_KEY',
            'ELIS_TESTNET_PRIVATE_KEY',
            'TESTNET_PRIVATE_KEY',
            'ELIS_PRIVATE_KEY',
            'ELIS_SIGNER_PRIVATE_KEY',
            'PRIVATE_KEY'
        ];
        for (const keyName of targetKeys) {
            for (const line of lines) {
                const trimmed = line.trim();
                if (trimmed.startsWith('#') || !trimmed.includes('='))
                    continue;
                const [k, ...vParts] = trimmed.split('=');
                if (k.trim() === keyName) {
                    const val = vParts.join('=');
                    if (val.trim().length > 0)
                        return val;
                }
            }
        }
        return null;
    }
    catch {
        return null;
    }
}

export type EnvironmentScope = 'MAINNET' | 'TESTNET' | 'LOCAL';
export enum ChainScope {
    LOCAL = 'LOCAL',
    TESTNET = 'TESTNET',
    MAINNET = 'MAINNET'
}

function assertScopedKeyAllowedForEnvironment(rawKey: string, scopeStr: string): string {
    const scope = scopeStr.toUpperCase() as SignerChainScope;
    const { normalizedKey } = validateAndNormalizeScopedPrivateKey(rawKey, {
        scope,
        context: 'resolveScopedSignerKey'
    });
    return normalizedKey;
}

export function resolveScopedSignerKey(
    envScope: EnvironmentScope | ChainScope,
    repoRoot: string = process.cwd()
): SecureRuntimeSignerResult {
    const scopeStr = String(envScope).toUpperCase();
    let targetKeyNames: string[];
    if (scopeStr === 'MAINNET') {
        targetKeyNames = ['ELIS_MAINNET_PRIVATE_KEY'];
    } else if (scopeStr === 'TESTNET') {
        targetKeyNames = ['ELIS_TESTNET_PRIVATE_KEY', 'TESTNET_PRIVATE_KEY'];
    } else if (scopeStr === 'LOCAL') {
        targetKeyNames = ['ELIS_LOCAL_PRIVATE_KEY', 'ANVIL_PRIVATE_KEY'];
    } else {
        throw new Error(`[Security] Unknown chain scope: ${envScope}`);
    }

    for (const keyName of targetKeyNames) {
        const val = process.env[keyName];
        if (val && val.trim()) {
            return {
                rawKey: assertScopedKeyAllowedForEnvironment(val, scopeStr),
                runtimeSource: 'PROCESS_ENV'
            };
        }
    }

    const candidateFiles = ['.env.local', '.env'];
    for (const file of candidateFiles) {
        if (isGitIgnoredFile(repoRoot, file)) {
            const fullPath = path.join(repoRoot, file);
            const val = parseKeyFromEnvFile(fullPath, targetKeyNames);
            if (val && val.trim()) {
                return {
                    rawKey: assertScopedKeyAllowedForEnvironment(val, scopeStr),
                    runtimeSource: 'LOCAL_GITIGNORED_ENV'
                };
            }
        }
    }

    if (process.platform === 'win32') {
        try {
            for (const keyName of targetKeyNames) {
                try {
                    const cmd = `reg query HKCU\\Environment /v ${keyName}`;
                    const output = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
                    const lines = output.split(/\r?\n/);
                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (trimmed.startsWith(keyName)) {
                            const parts = trimmed.split(/\s+/);
                            if (parts.length >= 3) {
                                const val = parts.slice(2).join(' ').trim();
                                if (val) {
                                    return {
                                        rawKey: assertScopedKeyAllowedForEnvironment(val, scopeStr),
                                        runtimeSource: 'WINDOWS_USER_REGISTRY'
                                    };
                                }
                            }
                        }
                    }
                } catch {
                    // Ignore registry key not found
                }
            }
        } catch {
            // Ignore registry query error
        }
    }

    return {
        rawKey: null,
        runtimeSource: 'NONE_AVAILABLE'
    };
}

export function resolveSecureSignerKey(
    repoRoot: string = process.cwd(),
    options?: { scope?: EnvironmentScope }
): SecureRuntimeSignerResult {
    if (options?.scope) {
        return resolveScopedSignerKey(options.scope, repoRoot);
    }
    const validateResolved = (rawVal: string, scope: SignerChainScope): string => {
        const { normalizedKey } = validateAndNormalizeScopedPrivateKey(rawVal, {
            scope,
            context: 'resolveSecureSignerKey'
        });
        return normalizedKey;
    };

    const processKeyEntry: Array<{ keyName: string; scope: SignerChainScope }> = [
        { keyName: 'ELIS_MAINNET_PRIVATE_KEY', scope: 'MAINNET' },
        { keyName: 'ELIS_TESTNET_PRIVATE_KEY', scope: 'TESTNET' },
        { keyName: 'TESTNET_PRIVATE_KEY', scope: 'TESTNET' },
        { keyName: 'ELIS_PRIVATE_KEY', scope: 'TESTNET' },
        { keyName: 'ELIS_SIGNER_PRIVATE_KEY', scope: 'TESTNET' },
        { keyName: 'PRIVATE_KEY', scope: 'TESTNET' }
    ];
    for (const entry of processKeyEntry) {
        const val = process.env[entry.keyName];
        if (val && val.trim()) {
            return {
                rawKey: validateResolved(val, options?.scope ?? entry.scope),
                runtimeSource: 'PROCESS_ENV'
            };
        }
    }
    const candidateFiles = ['.env.local', '.env'];
    for (const file of candidateFiles) {
        if (isGitIgnoredFile(repoRoot, file)) {
            const fullPath = path.join(repoRoot, file);
            const fileKey = parseKeyFromEnvFile(fullPath);
            if (fileKey && fileKey.trim()) {
                return {
                    rawKey: validateResolved(fileKey, options?.scope ?? 'TESTNET'),
                    runtimeSource: 'LOCAL_GITIGNORED_ENV'
                };
            }
        }
    }
    const regKey = queryWindowsUserRegistry();
    if (regKey && regKey.trim()) {
        return {
            rawKey: validateResolved(regKey, options?.scope ?? 'TESTNET'),
            runtimeSource: 'WINDOWS_USER_REGISTRY'
        };
    }
    return {
        rawKey: null,
        runtimeSource: 'NONE_AVAILABLE'
    };
}

function queryWindowsUserRegistry(): string | null {
    if (process.platform !== 'win32') return null;
    const targetKeyNames = [
        'ELIS_MAINNET_PRIVATE_KEY',
        'TESTNET_PRIVATE_KEY',
        'ELIS_PRIVATE_KEY',
        'ELIS_SIGNER_PRIVATE_KEY',
        'PRIVATE_KEY'
    ];
    try {
        for (const keyName of targetKeyNames) {
            try {
                const cmd = `reg query HKCU\\Environment /v ${keyName}`;
                const output = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
                const lines = output.split(/\r?\n/);
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (trimmed.startsWith(keyName)) {
                        const parts = trimmed.split(/\s+/);
                        if (parts.length >= 3) {
                            const val = parts.slice(2).join(' ').trim();
                            if (val) return val;
                        }
                    }
                }
            } catch {
                // Ignore key not found
            }
        }
    } catch {
        // Ignore registry query error
    }
    return null;
}

const TURNKEY_BACKEND_ENV_KEYS = [
    'TURNKEY_ORGANIZATION_ID',
    'TURNKEY_WALLET_ID',
    'TURNKEY_SERVICE_USER_ID',
    'TURNKEY_ENVIRONMENT',
    'TURNKEY_API_PUBLIC_KEY',
    'TURNKEY_API_PRIVATE_KEY',
    'TURNKEY_API_BASE_URL'
] as const;

export type TurnkeyBackendEnvKey = (typeof TURNKEY_BACKEND_ENV_KEYS)[number];

export interface TurnkeyRuntimeEnvResolution {
    readonly env: Record<string, string | undefined>;
    readonly sources: Readonly<Record<TurnkeyBackendEnvKey, SignerRuntimeSource>>;
}

function queryWindowsUserRegistrySingleKey(keyName: string): string | null {
    if (process.platform !== 'win32') return null;
    try {
        const cmd = `reg query HKCU\\Environment /v ${keyName}`;
        const output = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
        for (const line of output.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed.startsWith(keyName)) {
                const parts = trimmed.split(/\s+/);
                if (parts.length >= 3) {
                    const val = parts.slice(2).join(' ').trim();
                    if (val) return val;
                }
            }
        }
    } catch {
        // Ignore key not found
    }
    return null;
}

/**
 * Resolves Turnkey backend configuration following ElixSwap's approved secret-loading
 * precedence (PROCESS_ENV -> gitignored .env.local/.env -> Windows HKCU\Environment)
 * without logging or printing secret values.
 */
export function resolveTurnkeyRuntimeEnv(
    repoRoot: string = process.cwd(),
    processEnv: Record<string, string | undefined> = process.env
): TurnkeyRuntimeEnvResolution {
    const resolvedEnv: Record<string, string | undefined> = {};
    const sources: Record<string, SignerRuntimeSource> = {};

    for (const keyName of TURNKEY_BACKEND_ENV_KEYS) {
        const procVal = processEnv[keyName]?.trim();
        if (procVal) {
            resolvedEnv[keyName] = procVal;
            sources[keyName] = 'PROCESS_ENV';
            continue;
        }

        let foundFromFile: string | null = null;
        for (const file of ['.env.local', '.env']) {
            if (isGitIgnoredFile(repoRoot, file)) {
                const val = parseKeyFromEnvFile(path.join(repoRoot, file), [keyName]);
                if (val && val.trim()) {
                    foundFromFile = val.trim();
                    break;
                }
            }
        }
        if (foundFromFile) {
            resolvedEnv[keyName] = foundFromFile;
            sources[keyName] = 'LOCAL_GITIGNORED_ENV';
            continue;
        }

        const regVal = queryWindowsUserRegistrySingleKey(keyName);
        if (regVal && regVal.trim()) {
            resolvedEnv[keyName] = regVal.trim();
            sources[keyName] = 'WINDOWS_USER_REGISTRY';
            continue;
        }

        resolvedEnv[keyName] = undefined;
        sources[keyName] = 'NONE_AVAILABLE';
    }

    const runtimeNodeEnv = processEnv.NODE_ENV?.trim();
    const runtimeElisEnv = processEnv.ELIS_RUNTIME_ENV?.trim();
    const upperNodeEnv = (runtimeNodeEnv || '').toUpperCase();
    const upperElisEnv = (runtimeElisEnv || '').toUpperCase();
    const upperTurnkeyEnv = (resolvedEnv.TURNKEY_ENVIRONMENT || 'DEVELOPMENT').trim().toUpperCase();

    if (
        upperNodeEnv === 'PRODUCTION' || upperNodeEnv === 'PROD' || upperNodeEnv === 'MAINNET' ||
        upperElisEnv === 'PRODUCTION' || upperElisEnv === 'PROD' || upperElisEnv === 'MAINNET'
    ) {
        throw new Error(
            `TURNKEY_PRODUCTION_ISOLATION_VIOLATION: Refusing Turnkey DEVELOPMENT configuration in production runtime (NODE_ENV=${upperNodeEnv || 'UNSET'}, ELIS_RUNTIME_ENV=${upperElisEnv || 'UNSET'}).`
        );
    }
    if (upperTurnkeyEnv !== 'DEVELOPMENT') {
        throw new Error(`TURNKEY_ENVIRONMENT must be DEVELOPMENT (received "${upperTurnkeyEnv}").`);
    }
    if (upperNodeEnv && upperNodeEnv !== 'DEVELOPMENT' && upperNodeEnv !== 'DEV' && upperNodeEnv !== 'TEST') {
        throw new Error(`TURNKEY_ENVIRONMENT_RUNTIME_MISMATCH: Incompatible NODE_ENV="${upperNodeEnv}" for Turnkey DEVELOPMENT.`);
    }
    if (
        upperElisEnv &&
        upperElisEnv !== 'DEVELOPMENT' && upperElisEnv !== 'DEV' &&
        upperElisEnv !== 'TEST' && upperElisEnv !== 'TESTNET' && upperElisEnv !== 'LOCAL'
    ) {
        throw new Error(`TURNKEY_ENVIRONMENT_RUNTIME_MISMATCH: Incompatible ELIS_RUNTIME_ENV="${upperElisEnv}" for Turnkey DEVELOPMENT.`);
    }
    if (runtimeNodeEnv !== undefined) {
        resolvedEnv.NODE_ENV = runtimeNodeEnv;
    }
    if (runtimeElisEnv !== undefined) {
        resolvedEnv.ELIS_RUNTIME_ENV = runtimeElisEnv;
    }

    return {
        env: resolvedEnv,
        sources: sources as Record<TurnkeyBackendEnvKey, SignerRuntimeSource>
    };
}

export function getTurnkeyCredentialPresenceReport(
    repoRoot: string = process.cwd(),
    processEnv: Record<string, string | undefined> = process.env
): Readonly<Record<Exclude<TurnkeyBackendEnvKey, 'TURNKEY_API_BASE_URL'>, { present: boolean; source: SignerRuntimeSource }>> {
    const resolved = resolveTurnkeyRuntimeEnv(repoRoot, processEnv);
    return {
        TURNKEY_ORGANIZATION_ID: { present: Boolean(resolved.env.TURNKEY_ORGANIZATION_ID), source: resolved.sources.TURNKEY_ORGANIZATION_ID },
        TURNKEY_WALLET_ID: { present: Boolean(resolved.env.TURNKEY_WALLET_ID), source: resolved.sources.TURNKEY_WALLET_ID },
        TURNKEY_SERVICE_USER_ID: { present: Boolean(resolved.env.TURNKEY_SERVICE_USER_ID), source: resolved.sources.TURNKEY_SERVICE_USER_ID },
        TURNKEY_ENVIRONMENT: { present: Boolean(resolved.env.TURNKEY_ENVIRONMENT), source: resolved.sources.TURNKEY_ENVIRONMENT },
        TURNKEY_API_PUBLIC_KEY: { present: Boolean(resolved.env.TURNKEY_API_PUBLIC_KEY), source: resolved.sources.TURNKEY_API_PUBLIC_KEY },
        TURNKEY_API_PRIVATE_KEY: { present: Boolean(resolved.env.TURNKEY_API_PRIVATE_KEY), source: resolved.sources.TURNKEY_API_PRIVATE_KEY }
    };
}
