import type { RpcEndpointClass, RpcTransportType, RpcCapabilityType, RpcVerificationStatus, RpcDisagreementLevel, RpcErrorType, RateLimitPolicy, RetryPolicy, ExpectedChainIdentity, RpcProviderProfile, RpcDisagreementEvaluation, RpcMetricsSnapshot } from '@elis/types';
export type { RpcEndpointClass, RpcTransportType, RpcCapabilityType, RpcVerificationStatus, RpcDisagreementLevel, RpcErrorType, RateLimitPolicy, RetryPolicy, ExpectedChainIdentity, RpcProviderProfile, RpcDisagreementEvaluation, RpcMetricsSnapshot };
export function validateRpcEndpointUrl(url: string, transport: RpcTransportType): {
    valid: boolean;
    reason?: string;
} {
    if (!url || typeof url !== 'string' || url.trim() === '') {
        return { valid: false, reason: 'Endpoint URL must be a non-empty string' };
    }
    try {
        const parsed = new URL(url);
        if (transport === 'HTTPS' && parsed.protocol !== 'https:') {
            return { valid: false, reason: `HTTPS transport requires https: protocol, found ${parsed.protocol}` };
        }
        if (transport === 'HTTP' && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return { valid: false, reason: `HTTP transport requires http(s): protocol, found ${parsed.protocol}` };
        }
        if (transport === 'WSS' && parsed.protocol !== 'wss:') {
            return { valid: false, reason: `WSS transport requires wss: protocol, found ${parsed.protocol}` };
        }
        if (transport === 'WS' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
            return { valid: false, reason: `WS transport requires ws(s): protocol, found ${parsed.protocol}` };
        }
        return { valid: true };
    }
    catch (err: any) {
        return { valid: false, reason: `Malformed URL: ${err?.message || 'Invalid format'}` };
    }
}
export const SENSITIVE_RPC_QUERY_PARAM_NAMES: ReadonlySet<string> = new Set([
    'password',
    'pass',
    'pwd',
    'token',
    'auth_token',
    'authtoken',
    'access_token',
    'accesstoken',
    'bearer',
    'api_key',
    'apikey',
    'api-key',
    'key',
    'secret',
    'secret_key',
    'secretkey',
    'auth',
    'authorization',
    'private_key',
    'privatekey',
    'session',
    'sig',
    'signature'
]);
const MALFORMED_URL_CRED_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const MALFORMED_QUERY_SECRET_REGEX = /([?&](?:password|pass|pwd|token|auth_token|authtoken|access_token|accesstoken|bearer|api_key|apikey|api-key|key|secret|secret_key|secretkey|auth|authorization|private_key|privatekey|session|sig|signature)=)([^&#\s]*)/gi;
export function isSensitiveRpcQueryParam(paramName: string): boolean {
    return SENSITIVE_RPC_QUERY_PARAM_NAMES.has(paramName.trim().toLowerCase());
}
export function sanitizeRpcUrl(url: string): string {
    if (!url || typeof url !== 'string') {
        return '';
    }
    try {
        const parsed = new URL(url.trim());
        if (parsed.username || parsed.password) {
            parsed.username = '***';
            parsed.password = '***';
        }
        for (const key of parsed.searchParams.keys()) {
            if (isSensitiveRpcQueryParam(key)) {
                parsed.searchParams.set(key, '***');
            }
        }
        return parsed.toString();
    }
    catch {
        return url
            .replace(MALFORMED_URL_CRED_REGEX, '$1***:***@')
            .replace(MALFORMED_QUERY_SECRET_REGEX, '$1***');
    }
}
