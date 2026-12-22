import { AuthorizationBoundaryBreachError, ConfigurationError } from '@elis/contracts';

/**
 * Authoritative non-secret ElixSwap Turnkey development identifiers.
 * NOTE: Organization ID is never hardcoded here; it must be supplied
 * explicitly through trusted backend environment configuration.
 */
export const ELIXSWAP_TURNKEY_DEV_WALLET_ID = '394434c3-0963-5503-9fdb-62ef8121bd12' as const;
export const ELIXSWAP_TURNKEY_DEV_SERVICE_USER_ID = '6358477c-6f57-4e51-9e87-274e4fec7c0e' as const;
export const ELIXSWAP_TURNKEY_DEV_SERVICE_USER_NAME = 'ELIXSWAP_DEV_BACKEND' as const;
export const ELIXSWAP_TURNKEY_DEV_API_KEY_NAME = 'ELIXSWAP_DEV_BACKEND_KEY' as const;
export const DEFAULT_TURNKEY_API_BASE_URL = 'https://api.turnkey.com' as const;
export const DEFAULT_TURNKEY_TIMEOUT_MS = 10_000 as const;

export const ALLOWED_TURNKEY_READ_PATHS = new Set<string>([
    '/public/v1/query/whoami',
    '/public/v1/query/get_user',
    '/public/v1/query/get_wallet',
    '/public/v1/query/list_wallet_accounts',
    '/public/v1/query/list_policies',
    '/public/v1/query/get_organization_configs'
]);

const FORBIDDEN_TURNKEY_WRITE_TOKENS = [
    '/submit/',
    'sign_transaction',
    'sign_raw_payload',
    'create_policy',
    'update_policy',
    'delete_policy',
    'create_wallet',
    'create_api_keys',
    'eth_send',
    'send_transaction',
    'send_raw_transaction',
    'broadcast',
    'sponsor'
] as const;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPRESSED_P256_PUBLIC_KEY_REGEX = /^0[23][0-9a-f]{64}$/i;
const UNCOMPRESSED_P256_PUBLIC_KEY_REGEX = /^04[0-9a-f]{128}$/i;
const PRIVATE_KEY_SCALAR_HEX_REGEX = /^[0-9a-f]{64}$/i;

// NIST P-256 (secp256r1) field constants
const P256_P = BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff');
const P256_N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const P256_A = P256_P - 3n;
const P256_B = BigInt('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b');
const P256_SQRT_EXP = (P256_P + 1n) >> 2n;

export type TurnkeyEnvironmentMode = 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';

export interface TurnkeyRawConfigInput {
    readonly organizationId?: string;
    readonly walletId?: string;
    readonly serviceUserId?: string;
    readonly serviceUserName?: string;
    readonly apiPublicKey?: string;
    readonly apiPrivateKey?: string;
    readonly apiBaseUrl?: string;
    readonly environment?: string;
    readonly elisRuntimeEnv?: string;
    readonly nodeEnv?: string;
    readonly requestTimeoutMs?: number;
}

export interface TurnkeyOrganizationQuorum {
    readonly threshold: number;
    readonly userIds: readonly string[];
}

export interface TurnkeyOrganizationConfigsResponse {
    readonly organizationId?: string;
    readonly configs?: {
        readonly quorum?: TurnkeyOrganizationQuorum;
        readonly features?: readonly unknown[];
    };
    readonly config?: {
        readonly quorum?: TurnkeyOrganizationQuorum;
        readonly features?: readonly unknown[];
    };
}

export interface ValidatedTurnkeyConfig {
    readonly organizationId: string;
    readonly walletId: string;
    readonly serviceUserId: string;
    readonly serviceUserName: string;
    readonly apiPublicKey: string;
    readonly apiBaseUrl: string;
    readonly environment: 'DEVELOPMENT';
    readonly requestTimeoutMs: number;
}

export interface TurnkeyWhoamiResponse {
    readonly organizationId: string;
    readonly organizationName?: string;
    readonly userId: string;
    readonly username?: string;
}

export interface TurnkeyUserResponse {
    readonly userId: string;
    readonly userName: string;
    readonly organizationId?: string;
    readonly apiKeys?: ReadonlyArray<{
        readonly apiKeyId?: string;
        readonly apiKeyName?: string;
        readonly publicKey?: string;
    }>;
    readonly isRootUser?: boolean;
}

export interface TurnkeyWalletAccount {
    readonly walletAccountId?: string;
    readonly organizationId: string;
    readonly walletId: string;
    readonly curve: string;
    readonly pathFormat?: string;
    readonly path?: string;
    readonly addressFormat: string;
    readonly address: string;
}

export interface TurnkeyWalletResponse {
    readonly walletId: string;
    readonly walletName?: string;
    readonly organizationId?: string;
    readonly accounts?: readonly TurnkeyWalletAccount[];
}

export interface TurnkeyPolicyRecord {
    readonly policyId: string;
    readonly policyName?: string;
    readonly effect?: string;
    readonly consensus?: string;
    readonly condition?: string;
}

export interface TurnkeyHttpResponse {
    readonly status: number;
    readonly body: string;
}

export interface TurnkeyHttpTransport {
    post(params: {
        readonly url: string;
        readonly path: string;
        readonly headers: Record<string, string>;
        readonly body: string;
        readonly timeoutMs: number;
    }): Promise<TurnkeyHttpResponse>;
}

export interface TurnkeyHealthCheckResult {
    readonly healthy: boolean;
    readonly endpoint: string;
    readonly environment: 'DEVELOPMENT';
    readonly organizationId: string;
    readonly userId: string;
    readonly username?: string;
    readonly walletId: string;
    readonly readOnly: true;
    readonly checkedAtMs: number;
}

export class TurnkeyConfigurationError extends ConfigurationError {
    constructor(message: string, code = 'TURNKEY_CONFIGURATION_ERROR') {
        super(message, code);
        this.name = 'TurnkeyConfigurationError';
        Object.setPrototypeOf(this, TurnkeyConfigurationError.prototype);
    }
}

export class TurnkeyAuthenticationError extends AuthorizationBoundaryBreachError {
    public readonly code = 'TURNKEY_AUTHENTICATION_FAILED';
    constructor(reason: string, attemptedAction = 'TURNKEY_READ_ONLY_AUTH') {
        super('SIGNING_AUTHORIZATION', attemptedAction, `TURNKEY_AUTHENTICATION_FAILED: ${reason}`);
        this.name = 'TurnkeyAuthenticationError';
        Object.setPrototypeOf(this, TurnkeyAuthenticationError.prototype);
    }
}

export class TurnkeyTransportError extends Error {
    public readonly code: 'TURNKEY_TIMEOUT' | 'TURNKEY_HTTP_ERROR' | 'TURNKEY_ENDPOINT_BLOCKED';
    public readonly statusCode?: number;
    constructor(
        code: 'TURNKEY_TIMEOUT' | 'TURNKEY_HTTP_ERROR' | 'TURNKEY_ENDPOINT_BLOCKED',
        message: string,
        statusCode?: number
    ) {
        super(message);
        this.name = 'TurnkeyTransportError';
        this.code = code;
        this.statusCode = statusCode;
        Object.setPrototypeOf(this, TurnkeyTransportError.prototype);
    }
}

/**
 * Ensures Turnkey backend API credentials and stamping never execute inside a
 * browser runtime or public frontend client bundle.
 */
export function assertTurnkeyBackendRuntimeOnly(): void {
    const g = globalThis as Record<string, unknown>;
    if (typeof g.window !== 'undefined' || typeof g.document !== 'undefined') {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'TURNKEY_BACKEND_ONLY_VIOLATION',
            'Turnkey API client and credential loaders are strictly restricted to trusted backend runtimes.'
        );
    }
}

function stripHexPrefix(hex: string): string {
    return hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
}

function bytesToHex(bytes: Uint8Array): string {
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) {
        out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
}

function hexToBytes(hex: string): Uint8Array {
    const clean = stripHexPrefix(hex);
    if (clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) {
        throw new TurnkeyConfigurationError('Invalid hexadecimal byte sequence for Turnkey key material.');
    }
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i += 1) {
        out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
    }
    const b64 = typeof btoa === 'function'
        ? btoa(binary)
        : Buffer.from(bytes).toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function utf8ToBase64Url(value: string): string {
    const bytes = new TextEncoder().encode(value);
    return bytesToBase64Url(bytes);
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
    let result = 1n;
    let b = ((base % mod) + mod) % mod;
    let e = exp;
    while (e > 0n) {
        if ((e & 1n) === 1n) {
            result = (result * b) % mod;
        }
        e >>= 1n;
        b = (b * b) % mod;
    }
    return result;
}

function bigintTo32Bytes(n: bigint): Uint8Array {
    return hexToBytes(n.toString(16).padStart(64, '0'));
}

function assertPointOnP256(x: bigint, y: bigint): void {
    if (x <= 0n || x >= P256_P || y <= 0n || y >= P256_P) {
        throw new TurnkeyConfigurationError('Turnkey P-256 public key coordinates are out of field range.');
    }
    const lhs = (y * y) % P256_P;
    const rhs = (modPow(x, 3n, P256_P) + ((P256_A * x) % P256_P) + P256_B) % P256_P;
    if (lhs !== rhs) {
        throw new TurnkeyConfigurationError('Turnkey API public key point does not lie on NIST P-256.');
    }
}

export function extractP256PublicCoordinates(publicKeyHex: string): {
    readonly compressedHex: string;
    readonly x: Uint8Array;
    readonly y: Uint8Array;
} {
    const normalized = stripHexPrefix(publicKeyHex.trim()).toLowerCase();
    if (UNCOMPRESSED_P256_PUBLIC_KEY_REGEX.test(normalized)) {
        const xHex = normalized.slice(2, 66);
        const yHex = normalized.slice(66, 130);
        const xBig = BigInt(`0x${xHex}`);
        const yBig = BigInt(`0x${yHex}`);
        assertPointOnP256(xBig, yBig);
        const prefix = (yBig & 1n) === 1n ? '03' : '02';
        return {
            compressedHex: `${prefix}${xHex}`,
            x: hexToBytes(xHex),
            y: hexToBytes(yHex)
        };
    }

    if (COMPRESSED_P256_PUBLIC_KEY_REGEX.test(normalized)) {
        const parity = normalized.slice(0, 2) === '03' ? 1n : 0n;
        const xHex = normalized.slice(2, 66);
        const xBig = BigInt(`0x${xHex}`);
        if (xBig <= 0n || xBig >= P256_P) {
            throw new TurnkeyConfigurationError('Turnkey compressed P-256 X coordinate out of range.');
        }
        const rhs = (modPow(xBig, 3n, P256_P) + ((P256_A * xBig) % P256_P) + P256_B) % P256_P;
        const root = modPow(rhs, P256_SQRT_EXP, P256_P);
        const yBig = (root & 1n) === parity ? root : P256_P - root;
        assertPointOnP256(xBig, yBig);
        return {
            compressedHex: normalized,
            x: bigintTo32Bytes(xBig),
            y: bigintTo32Bytes(yBig)
        };
    }

    throw new TurnkeyConfigurationError(
        'TURNKEY_API_PUBLIC_KEY must be a compressed (66-hex 02/03) or uncompressed (130-hex 04) NIST P-256 public key.'
    );
}

function encodeAsn1DerInteger(bytes: Uint8Array): Uint8Array {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) {
        start += 1;
    }
    const trimmed = bytes.slice(start);
    const needsSignPad = (trimmed[0] & 0x80) !== 0;
    const result = new Uint8Array(2 + trimmed.length + (needsSignPad ? 1 : 0));
    result[0] = 0x02;
    result[1] = trimmed.length + (needsSignPad ? 1 : 0);
    if (needsSignPad) {
        result[2] = 0x00;
        result.set(trimmed, 3);
    } else {
        result.set(trimmed, 2);
    }
    return result;
}

function rawP256SignatureToDerHex(rawSignature: Uint8Array): string {
    if (rawSignature.length !== 64) {
        throw new TurnkeyAuthenticationError(`Expected 64-byte raw P-256 signature, received ${rawSignature.length} bytes.`);
    }
    const rDer = encodeAsn1DerInteger(rawSignature.slice(0, 32));
    const sDer = encodeAsn1DerInteger(rawSignature.slice(32, 64));
    const totalLen = rDer.length + sDer.length;
    const der = new Uint8Array(2 + totalLen);
    der[0] = 0x30;
    der[1] = totalLen;
    der.set(rDer, 2);
    der.set(sDer, 2 + rDer.length);
    return bytesToHex(der);
}

function derP256SignatureToRaw64(derHex: string): Uint8Array {
    const bytes = hexToBytes(derHex);
    if (bytes.length < 8 || bytes[0] !== 0x30 || bytes[1] !== bytes.length - 2) {
        throw new TurnkeyAuthenticationError('Invalid DER ECDSA signature envelope.');
    }
    let offset = 2;
    if (bytes[offset] !== 0x02) {
        throw new TurnkeyAuthenticationError('Invalid DER ECDSA r integer tag.');
    }
    const rLen = bytes[offset + 1];
    offset += 2;
    const rSlice = bytes.slice(offset, offset + rLen);
    offset += rLen;
    if (bytes[offset] !== 0x02) {
        throw new TurnkeyAuthenticationError('Invalid DER ECDSA s integer tag.');
    }
    const sLen = bytes[offset + 1];
    offset += 2;
    const sSlice = bytes.slice(offset, offset + sLen);

    const out = new Uint8Array(64);
    const rTrim = rSlice[0] === 0 && rSlice.length > 32 ? rSlice.slice(rSlice.length - 32) : rSlice;
    const sTrim = sSlice[0] === 0 && sSlice.length > 32 ? sSlice.slice(sSlice.length - 32) : sSlice;
    if (rTrim.length > 32 || sTrim.length > 32) {
        throw new TurnkeyAuthenticationError('DER ECDSA scalar exceeds 32 bytes.');
    }
    out.set(rTrim, 32 - rTrim.length);
    out.set(sTrim, 64 - sTrim.length);
    return out;
}

/**
 * Redacts potential hex credentials, Turnkey X-Stamp headers, and embedded URL
 * userinfo from diagnostic messages so secrets never enter logs or errors.
 */
export function redactTurnkeySecrets(
    message: string,
    secretsToScrub: readonly (string | undefined)[] = []
): string {
    let scrubbed = message;
    for (const secret of secretsToScrub) {
        if (!secret) continue;
        const trimmed = secret.trim();
        if (trimmed.length >= 8) {
            scrubbed = scrubbed.split(trimmed).join('[REDACTED_TURNKEY_SECRET]');
            const noPrefix = stripHexPrefix(trimmed);
            if (noPrefix.length >= 8) {
                scrubbed = scrubbed.split(noPrefix).join('[REDACTED_TURNKEY_SECRET]');
            }
        }
    }
    scrubbed = scrubbed.replace(/\b(?:0x)?[0-9a-fA-F]{48,130}\b/g, '[REDACTED_HEX_CREDENTIAL]');
    scrubbed = scrubbed.replace(/X-Stamp\s*[:=]\s*[A-Za-z0-9\-_=]+/gi, 'X-Stamp=[REDACTED]');
    scrubbed = scrubbed.replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, 'https://[REDACTED_CREDENTIALS]@');
    return scrubbed;
}

function getSubtleCrypto(): SubtleCrypto {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
        throw new TurnkeyConfigurationError('WebCrypto SubtleCrypto is unavailable in this runtime.');
    }
    return subtle;
}

const PRODUCTION_RUNTIME_TOKENS = new Set(['PRODUCTION', 'PROD', 'MAINNET']);
const ALLOWED_DEV_ELIS_RUNTIMES = new Set(['DEVELOPMENT', 'DEV', 'TEST', 'TESTNET', 'LOCAL']);
const ALLOWED_DEV_NODE_ENVS = new Set(['DEVELOPMENT', 'DEV', 'TEST']);

/**
 * Enforces fail-closed separation between DEVELOPMENT Turnkey credentials and
 * any PRODUCTION runtime (`ELIS_RUNTIME_ENV` or `NODE_ENV`) or conflicting runtime modes.
 */
export function assertTurnkeyRuntimeEnvironmentIsolation(params: {
    readonly turnkeyEnvironment?: string;
    readonly elisRuntimeEnv?: string;
    readonly nodeEnv?: string;
}): 'DEVELOPMENT' {
    const rawTurnkeyEnv = (params.turnkeyEnvironment ?? 'DEVELOPMENT').trim().toUpperCase();
    const rawElisEnv = (params.elisRuntimeEnv ?? '').trim().toUpperCase();
    const rawNodeEnv = (params.nodeEnv ?? '').trim().toUpperCase();

    if (PRODUCTION_RUNTIME_TOKENS.has(rawElisEnv) || PRODUCTION_RUNTIME_TOKENS.has(rawNodeEnv)) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'TURNKEY_PRODUCTION_ISOLATION_VIOLATION',
            `Refusing Turnkey DEVELOPMENT configuration inside production runtime (ELIS_RUNTIME_ENV="${rawElisEnv || 'UNSET'}", NODE_ENV="${rawNodeEnv || 'UNSET'}")`
        );
    }

    if (PRODUCTION_RUNTIME_TOKENS.has(rawTurnkeyEnv)) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'TURNKEY_PRODUCTION_ISOLATION_VIOLATION',
            `Turnkey integration is strictly restricted to isolated DEVELOPMENT environments; received environment="${rawTurnkeyEnv}"`
        );
    }

    if (rawTurnkeyEnv !== 'DEVELOPMENT') {
        throw new TurnkeyConfigurationError(
            `TURNKEY_ENVIRONMENT must be DEVELOPMENT during un-commissioned integration; received "${rawTurnkeyEnv}"`
        );
    }

    if (rawElisEnv && !ALLOWED_DEV_ELIS_RUNTIMES.has(rawElisEnv)) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'TURNKEY_ENVIRONMENT_RUNTIME_MISMATCH',
            `Conflicting runtime environment ELIS_RUNTIME_ENV="${rawElisEnv}" for Turnkey DEVELOPMENT integration`
        );
    }

    if (rawNodeEnv && !ALLOWED_DEV_NODE_ENVS.has(rawNodeEnv)) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'TURNKEY_ENVIRONMENT_RUNTIME_MISMATCH',
            `Conflicting NODE_ENV="${rawNodeEnv}" for Turnkey DEVELOPMENT integration`
        );
    }

    return 'DEVELOPMENT';
}

/**
 * Validates Turnkey credentials and returns a clean, secret-free validated config
 * along with an encapsulated WebCrypto P-256 stamp signer closure (raw scalar is
 * imported into SubtleCrypto as non-extractable and zeroed from the input array).
 */
export async function buildTurnkeyCredentialsBundle(input: TurnkeyRawConfigInput): Promise<{
    readonly config: ValidatedTurnkeyConfig;
    readonly stampBody: (bodyJson: string) => Promise<string>;
}> {
    assertTurnkeyBackendRuntimeOnly();

    const procEnv = typeof process !== 'undefined' ? process.env : {};
    assertTurnkeyRuntimeEnvironmentIsolation({
        turnkeyEnvironment: input.environment,
        elisRuntimeEnv: input.elisRuntimeEnv ?? procEnv.ELIS_RUNTIME_ENV,
        nodeEnv: input.nodeEnv ?? procEnv.NODE_ENV
    });

    const organizationId = input.organizationId?.trim() || '';
    if (!UUID_REGEX.test(organizationId)) {
        throw new TurnkeyConfigurationError(
            'Missing or malformed TURNKEY_ORGANIZATION_ID (must be a canonical UUID and never guessed).'
        );
    }

    const walletId = input.walletId?.trim() || '';
    if (!UUID_REGEX.test(walletId)) {
        throw new TurnkeyConfigurationError('Missing or malformed TURNKEY_WALLET_ID (must be a canonical UUID).');
    }

    const serviceUserId = input.serviceUserId?.trim() || '';
    if (!UUID_REGEX.test(serviceUserId)) {
        throw new TurnkeyConfigurationError('Missing or malformed TURNKEY_SERVICE_USER_ID (must be a canonical UUID).');
    }

    const serviceUserName = (input.serviceUserName || ELIXSWAP_TURNKEY_DEV_SERVICE_USER_NAME).trim();
    if (!serviceUserName || serviceUserName.toUpperCase().includes('ROOT')) {
        throw new AuthorizationBoundaryBreachError(
            'SIGNING_AUTHORIZATION',
            'TURNKEY_ROOT_USER_PROHIBITED',
            'Root Turnkey users are strictly prohibited; configure ELIXSWAP_DEV_BACKEND service user credentials.'
        );
    }

    const apiPublicKeyRaw = input.apiPublicKey?.trim() || '';
    if (!apiPublicKeyRaw) {
        throw new TurnkeyConfigurationError('Missing required TURNKEY_API_PUBLIC_KEY.');
    }
    const pubPoint = extractP256PublicCoordinates(apiPublicKeyRaw);

    const apiPrivateKeyRaw = input.apiPrivateKey?.trim() || '';
    if (!apiPrivateKeyRaw) {
        throw new TurnkeyConfigurationError('Missing required TURNKEY_API_PRIVATE_KEY.');
    }
    const cleanPrivHex = stripHexPrefix(apiPrivateKeyRaw).toLowerCase();
    if (!PRIVATE_KEY_SCALAR_HEX_REGEX.test(cleanPrivHex)) {
        throw new TurnkeyConfigurationError('TURNKEY_API_PRIVATE_KEY must be a 64-character hex NIST P-256 scalar.');
    }
    const privBig = BigInt(`0x${cleanPrivHex}`);
    if (privBig <= 0n || privBig >= P256_N) {
        throw new TurnkeyConfigurationError('TURNKEY_API_PRIVATE_KEY scalar is outside valid NIST P-256 curve order.');
    }

    const rawBaseUrl = (input.apiBaseUrl || DEFAULT_TURNKEY_API_BASE_URL).trim();
    let parsedUrl: URL;
    try {
        parsedUrl = new URL(rawBaseUrl);
    } catch {
        throw new TurnkeyConfigurationError(`Invalid TURNKEY_API_BASE_URL: "${redactTurnkeySecrets(rawBaseUrl)}"`);
    }
    if (parsedUrl.protocol !== 'https:') {
        throw new TurnkeyConfigurationError(`TURNKEY_API_BASE_URL must use strict HTTPS (received "${parsedUrl.protocol}")`);
    }
    if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
        throw new TurnkeyConfigurationError('TURNKEY_API_BASE_URL must not contain credentials, query params, or fragments.');
    }

    const timeoutMs = input.requestTimeoutMs ?? DEFAULT_TURNKEY_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
        throw new TurnkeyConfigurationError(`Invalid Turnkey requestTimeoutMs (${String(timeoutMs)}); expected integer 100..60000.`);
    }

    const subtle = getSubtleCrypto();
    const dBytes = hexToBytes(cleanPrivHex);
    const jwk: JsonWebKey = {
        kty: 'EC',
        crv: 'P-256',
        x: bytesToBase64Url(pubPoint.x),
        y: bytesToBase64Url(pubPoint.y),
        d: bytesToBase64Url(dBytes)
    };

    let signingKey: CryptoKey;
    let verifyingKey: CryptoKey;
    try {
        signingKey = await subtle.importKey(
            'jwk',
            jwk,
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['sign']
        );
        verifyingKey = await subtle.importKey(
            'jwk',
            { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify']
        );
        // Self-check that private key cryptographically binds to TURNKEY_API_PUBLIC_KEY
        const selfCheckPayload = new TextEncoder().encode('elixswap-turnkey-p256-self-check');
        const checkSig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, selfCheckPayload);
        const verified = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyingKey, checkSig, selfCheckPayload);
        if (!verified) {
            throw new TurnkeyConfigurationError('TURNKEY_API_PRIVATE_KEY does not match TURNKEY_API_PUBLIC_KEY.');
        }
    } catch (err) {
        if (err instanceof TurnkeyConfigurationError) throw err;
        throw new TurnkeyConfigurationError(
            `TURNKEY_API_PRIVATE_KEY does not match TURNKEY_API_PUBLIC_KEY or P-256 key material is invalid: ${redactTurnkeySecrets((err as Error)?.message || String(err), [apiPrivateKeyRaw])}`
        );
    } finally {
        dBytes.fill(0);
    }

    const config: ValidatedTurnkeyConfig = {
        organizationId,
        walletId,
        serviceUserId,
        serviceUserName,
        apiPublicKey: pubPoint.compressedHex,
        apiBaseUrl: parsedUrl.origin,
        environment: 'DEVELOPMENT',
        requestTimeoutMs: timeoutMs
    };

    const stampBody = async (bodyJson: string): Promise<string> => {
        const bodyBytes = new TextEncoder().encode(bodyJson);
        const rawSig = new Uint8Array(
            await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, bodyBytes)
        );
        const derHex = rawP256SignatureToDerHex(rawSig);
        const stampEnvelope = JSON.stringify({
            publicKey: config.apiPublicKey,
            scheme: 'SIGNATURE_SCHEME_TK_API_P256',
            signature: derHex
        });
        return utf8ToBase64Url(stampEnvelope);
    };

    return { config, stampBody };
}

export async function verifyTurnkeyApiStamp(params: {
    readonly stampHeader: string;
    readonly bodyJson: string;
    readonly expectedPublicKeyHex: string;
}): Promise<boolean> {
    const jsonText = Buffer.from(params.stampHeader, 'base64url').toString('utf8');
    const parsed = JSON.parse(jsonText) as { publicKey?: string; scheme?: string; signature?: string };
    if (parsed.scheme !== 'SIGNATURE_SCHEME_TK_API_P256' || !parsed.publicKey || !parsed.signature) {
        return false;
    }
    const expectedPoint = extractP256PublicCoordinates(params.expectedPublicKeyHex);
    const stampPoint = extractP256PublicCoordinates(parsed.publicKey);
    if (expectedPoint.compressedHex !== stampPoint.compressedHex) {
        return false;
    }
    const subtle = getSubtleCrypto();
    const verifyKey = await subtle.importKey(
        'jwk',
        {
            kty: 'EC',
            crv: 'P-256',
            x: bytesToBase64Url(stampPoint.x),
            y: bytesToBase64Url(stampPoint.y)
        },
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
    );
    const rawSig = derP256SignatureToRaw64(parsed.signature);
    return subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        verifyKey,
        new Uint8Array(rawSig),
        new TextEncoder().encode(params.bodyJson)
    );
}

/**
 * Loads Turnkey configuration strictly from a trusted backend environment map.
 * Never logs or exposes API private keys; fails closed on missing or invalid fields.
 */
export function readTurnkeyRawConfigFromEnv(
    env?: Record<string, string | undefined>
): TurnkeyRawConfigInput {
    assertTurnkeyBackendRuntimeOnly();
    const procEnv = typeof process !== 'undefined' ? process.env : {};
    const resolvedEnv = env ?? procEnv;
    const elisRuntimeEnv = 'ELIS_RUNTIME_ENV' in resolvedEnv ? resolvedEnv.ELIS_RUNTIME_ENV : procEnv.ELIS_RUNTIME_ENV;
    const nodeEnv = 'NODE_ENV' in resolvedEnv ? resolvedEnv.NODE_ENV : procEnv.NODE_ENV;
    const turnkeyEnvironment = resolvedEnv.TURNKEY_ENVIRONMENT || 'DEVELOPMENT';

    assertTurnkeyRuntimeEnvironmentIsolation({
        turnkeyEnvironment,
        elisRuntimeEnv,
        nodeEnv
    });

    return {
        organizationId: resolvedEnv.TURNKEY_ORGANIZATION_ID,
        walletId: resolvedEnv.TURNKEY_WALLET_ID,
        serviceUserId: resolvedEnv.TURNKEY_SERVICE_USER_ID,
        serviceUserName: resolvedEnv.TURNKEY_SERVICE_USER_NAME || ELIXSWAP_TURNKEY_DEV_SERVICE_USER_NAME,
        apiPublicKey: resolvedEnv.TURNKEY_API_PUBLIC_KEY,
        apiPrivateKey: resolvedEnv.TURNKEY_API_PRIVATE_KEY,
        apiBaseUrl: resolvedEnv.TURNKEY_API_BASE_URL || DEFAULT_TURNKEY_API_BASE_URL,
        environment: turnkeyEnvironment,
        elisRuntimeEnv,
        nodeEnv
    };
}

export function createFetchTurnkeyTransport(): TurnkeyHttpTransport {
    assertTurnkeyBackendRuntimeOnly();
    if (typeof globalThis.fetch !== 'function') {
        throw new TurnkeyConfigurationError('Native global fetch is unavailable for Turnkey HTTP transport.');
    }
    return {
        async post(params): Promise<TurnkeyHttpResponse> {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), params.timeoutMs);
            try {
                const response = await globalThis.fetch(params.url, {
                    method: 'POST',
                    headers: params.headers,
                    body: params.body,
                    signal: controller.signal
                });
                const body = await response.text();
                return { status: response.status, body };
            } catch (err) {
                const message = (err as Error)?.message || String(err);
                if ((err as Error)?.name === 'AbortError' || /abort|timed out/i.test(message)) {
                    throw new TurnkeyTransportError(
                        'TURNKEY_TIMEOUT',
                        `Turnkey request timed out after ${params.timeoutMs}ms on ${params.path}`
                    );
                }
                throw new TurnkeyTransportError(
                    'TURNKEY_HTTP_ERROR',
                    `Turnkey transport failure on ${params.path}: ${redactTurnkeySecrets(message)}`
                );
            } finally {
                clearTimeout(timer);
            }
        }
    };
}

/**
 * Strictly read-only Turnkey HTTP client.
 * Blocks every signing, transaction-submission, policy-mutation, and sponsorship endpoint
 * at the transport boundary before dispatching any request.
 */
export class TurnkeyReadOnlyClient {
    public readonly config: ValidatedTurnkeyConfig;
    private readonly stampBody: (bodyJson: string) => Promise<string>;
    private readonly transport: TurnkeyHttpTransport;

    private constructor(
        config: ValidatedTurnkeyConfig,
        stampBody: (bodyJson: string) => Promise<string>,
        transport: TurnkeyHttpTransport
    ) {
        this.config = config;
        this.stampBody = stampBody;
        this.transport = transport;
    }

    public static async create(
        input: TurnkeyRawConfigInput,
        transport?: TurnkeyHttpTransport
    ): Promise<TurnkeyReadOnlyClient> {
        const bundle = await buildTurnkeyCredentialsBundle(input);
        return new TurnkeyReadOnlyClient(
            bundle.config,
            bundle.stampBody,
            transport ?? createFetchTurnkeyTransport()
        );
    }

    public static async fromEnvironment(
        env?: Record<string, string | undefined>,
        transport?: TurnkeyHttpTransport
    ): Promise<TurnkeyReadOnlyClient> {
        return TurnkeyReadOnlyClient.create(readTurnkeyRawConfigFromEnv(env), transport);
    }

    public getRedactedConfigSummary(): Omit<ValidatedTurnkeyConfig, 'apiPublicKey'> & {
        readonly apiPublicKeyFingerprint: string;
        readonly privateKeyConfigured: true;
        readonly readOnly: true;
    } {
        return {
            organizationId: this.config.organizationId,
            walletId: this.config.walletId,
            serviceUserId: this.config.serviceUserId,
            serviceUserName: this.config.serviceUserName,
            apiBaseUrl: this.config.apiBaseUrl,
            environment: this.config.environment,
            requestTimeoutMs: this.config.requestTimeoutMs,
            apiPublicKeyFingerprint: `${this.config.apiPublicKey.slice(0, 8)}...${this.config.apiPublicKey.slice(-6)}`,
            privateKeyConfigured: true,
            readOnly: true
        };
    }

    public async queryReadOnly<T>(path: string, payload: Record<string, unknown>): Promise<T> {
        assertTurnkeyBackendRuntimeOnly();

        const normalizedPath = path.trim();
        const lowerPath = normalizedPath.toLowerCase();
        for (const forbidden of FORBIDDEN_TURNKEY_WRITE_TOKENS) {
            if (lowerPath.includes(forbidden)) {
                throw new TurnkeyTransportError(
                    'TURNKEY_ENDPOINT_BLOCKED',
                    `FORBIDDEN_TURNKEY_WRITE_ENDPOINT: Refusing non-read-only path "${normalizedPath}"`
                );
            }
        }
        if (!ALLOWED_TURNKEY_READ_PATHS.has(normalizedPath)) {
            throw new TurnkeyTransportError(
                'TURNKEY_ENDPOINT_BLOCKED',
                `TURNKEY_PATH_NOT_ALLOWLISTED: Only strictly read-only query paths are permitted (received "${normalizedPath}")`
            );
        }

        const bodyJson = JSON.stringify(payload);
        let stamp: string;
        try {
            stamp = await this.stampBody(bodyJson);
        } catch (err) {
            throw new TurnkeyAuthenticationError(
                redactTurnkeySecrets((err as Error)?.message || String(err), [this.config.apiPublicKey]),
                normalizedPath
            );
        }

        const response = await this.transport.post({
            url: `${this.config.apiBaseUrl}${normalizedPath}`,
            path: normalizedPath,
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'X-Stamp': stamp
            },
            body: bodyJson,
            timeoutMs: this.config.requestTimeoutMs
        });

        if (response.status === 401 || response.status === 403) {
            throw new TurnkeyAuthenticationError(
                `Turnkey rejected authentication (HTTP ${response.status}) for ${normalizedPath}`,
                normalizedPath
            );
        }
        if (response.status < 200 || response.status >= 300) {
            throw new TurnkeyTransportError(
                'TURNKEY_HTTP_ERROR',
                `Turnkey read-only query failed (HTTP ${response.status}) on ${normalizedPath}: ${redactTurnkeySecrets(response.body.slice(0, 256), [this.config.apiPublicKey])}`,
                response.status
            );
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(response.body);
        } catch {
            throw new TurnkeyTransportError(
                'TURNKEY_HTTP_ERROR',
                `Malformed JSON response from Turnkey endpoint ${normalizedPath}`
            );
        }
        if (!parsed || typeof parsed !== 'object') {
            throw new TurnkeyTransportError(
                'TURNKEY_HTTP_ERROR',
                `Unexpected empty Turnkey response payload on ${normalizedPath}`
            );
        }
        return parsed as T;
    }

    public async getWhoami(): Promise<TurnkeyWhoamiResponse> {
        return this.queryReadOnly<TurnkeyWhoamiResponse>('/public/v1/query/whoami', {
            organizationId: this.config.organizationId
        });
    }

    public async getUser(userId = this.config.serviceUserId): Promise<TurnkeyUserResponse> {
        const resp = await this.queryReadOnly<{ user?: TurnkeyUserResponse } & Partial<TurnkeyUserResponse>>(
            '/public/v1/query/get_user',
            {
                organizationId: this.config.organizationId,
                userId
            }
        );
        const user = resp.user ?? resp;
        if (!user || typeof user.userId !== 'string' || typeof user.userName !== 'string') {
            throw new TurnkeyAuthenticationError('Turnkey get_user response missing required identity fields.', 'get_user');
        }
        return user as TurnkeyUserResponse;
    }

    public async getWallet(walletId = this.config.walletId): Promise<TurnkeyWalletResponse> {
        const resp = await this.queryReadOnly<{ wallet?: TurnkeyWalletResponse } & Partial<TurnkeyWalletResponse>>(
            '/public/v1/query/get_wallet',
            {
                organizationId: this.config.organizationId,
                walletId
            }
        );
        const wallet = resp.wallet ?? resp;
        if (!wallet || typeof wallet.walletId !== 'string') {
            throw new TurnkeyTransportError('TURNKEY_HTTP_ERROR', 'Turnkey get_wallet response missing walletId.');
        }
        return wallet as TurnkeyWalletResponse;
    }

    public async getWalletAccounts(walletId = this.config.walletId): Promise<readonly TurnkeyWalletAccount[]> {
        const resp = await this.queryReadOnly<{ accounts?: readonly TurnkeyWalletAccount[] }>(
            '/public/v1/query/list_wallet_accounts',
            {
                organizationId: this.config.organizationId,
                walletId
            }
        );
        if (!Array.isArray(resp.accounts)) {
            throw new TurnkeyTransportError('TURNKEY_HTTP_ERROR', 'Turnkey list_wallet_accounts response missing accounts array.');
        }
        return resp.accounts;
    }

    public async listPolicies(): Promise<readonly TurnkeyPolicyRecord[]> {
        const resp = await this.queryReadOnly<{ policies?: readonly TurnkeyPolicyRecord[] }>(
            '/public/v1/query/list_policies',
            {
                organizationId: this.config.organizationId
            }
        );
        if (!Array.isArray(resp.policies)) {
            throw new TurnkeyTransportError('TURNKEY_HTTP_ERROR', 'Turnkey list_policies response missing policies array.');
        }
        return resp.policies;
    }

    public async getOrganizationConfigs(): Promise<TurnkeyOrganizationConfigsResponse> {
        return this.queryReadOnly<TurnkeyOrganizationConfigsResponse>(
            '/public/v1/query/get_organization_configs',
            {
                organizationId: this.config.organizationId
            }
        );
    }

    public async performReadOnlyHealthCheck(): Promise<TurnkeyHealthCheckResult> {
        const whoami = await this.getWhoami();
        if (whoami.organizationId !== this.config.organizationId) {
            throw new TurnkeyAuthenticationError(
                `Organization ID mismatch: expected "${this.config.organizationId}", received "${whoami.organizationId}"`,
                'whoami'
            );
        }
        if (whoami.userId !== this.config.serviceUserId) {
            throw new TurnkeyAuthenticationError(
                `Service User ID mismatch: expected "${this.config.serviceUserId}", received "${whoami.userId}"`,
                'whoami'
            );
        }
        if (whoami.username && whoami.username !== this.config.serviceUserName) {
            throw new TurnkeyAuthenticationError(
                `Service username mismatch: expected "${this.config.serviceUserName}", received "${whoami.username}"`,
                'whoami'
            );
        }
        if (whoami.username?.toUpperCase().includes('ROOT')) {
            throw new TurnkeyAuthenticationError('Root user authentication is strictly prohibited.', 'whoami');
        }
        return {
            healthy: true,
            endpoint: `${this.config.apiBaseUrl}/public/v1/query/whoami`,
            environment: this.config.environment,
            organizationId: whoami.organizationId,
            userId: whoami.userId,
            username: whoami.username,
            walletId: this.config.walletId,
            readOnly: true,
            checkedAtMs: Date.now()
        };
    }
}
