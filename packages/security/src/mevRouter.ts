import { MEVProtectionLevel } from '@elis/types';
export interface MEVRouteConfig {
    protectionLevel: MEVProtectionLevel;
    rpcEndpoint: string;
    isPrivateMempool: boolean;
    frontrunningProtection: boolean;
    sandwichProtection: boolean;
    revertProtection: boolean;
    disclaimer?: string;
}
export type MEVRelayOutcome = 'SUCCESS' | 'TIMEOUT' | 'UNAVAILABLE' | 'INVALID_RESPONSE' | 'AUTH_FAILURE';
export interface MEVRelayTelemetryEvent {
    protectionLevel: MEVProtectionLevel;
    rpcEndpoint: string;
    outcome: MEVRelayOutcome;
    latencyMs?: number;
    errorMessage?: string;
    timestamp?: number;
}
export interface MEVRelayMetricsSnapshot {
    rpcEndpoint: string;
    protectionLevel: MEVProtectionLevel;
    requestCount: number;
    successCount: number;
    failureCount: number;
    timeoutCount: number;
    authFailureCount: number;
    invalidResponseCount: number;
    lastLatencyMs: number | null;
    lastSuccessAt: number | null;
    lastFailureAt: number | null;
    lastErrorCategory: MEVRelayOutcome | null;
    availability: 'AVAILABLE' | 'DEGRADED' | 'UNAVAILABLE' | 'UNKNOWN';
}
function redactRelayEndpoint(url: string): string {
    if (!url)
        return '';
    try {
        const parsed = new URL(url);
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString();
    }
    catch {
        return 'invalid-relay-url';
    }
}
export class MEVRouter {
    private relayMetrics: Map<string, MEVRelayMetricsSnapshot> = new Map();
    private telemetryListeners: ((event: MEVRelayTelemetryEvent & {
        redactedEndpoint: string;
    }) => void)[] = [];
    public recordRelayInteraction(event: MEVRelayTelemetryEvent): MEVRelayMetricsSnapshot {
        const safeEndpoint = redactRelayEndpoint(event.rpcEndpoint);
        const key = `${event.protectionLevel}:${safeEndpoint}`;
        const now = event.timestamp ?? Date.now();
        const current = this.relayMetrics.get(key) || {
            rpcEndpoint: safeEndpoint,
            protectionLevel: event.protectionLevel,
            requestCount: 0,
            successCount: 0,
            failureCount: 0,
            timeoutCount: 0,
            authFailureCount: 0,
            invalidResponseCount: 0,
            lastLatencyMs: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            lastErrorCategory: null,
            availability: 'UNKNOWN' as const
        };
        current.requestCount += 1;
        if (event.latencyMs !== undefined && Number.isFinite(event.latencyMs)) {
            current.lastLatencyMs = Math.max(0, event.latencyMs);
        }
        if (event.outcome === 'SUCCESS') {
            current.successCount += 1;
            current.lastSuccessAt = now;
            current.availability = 'AVAILABLE';
        }
        else {
            current.failureCount += 1;
            current.lastFailureAt = now;
            current.lastErrorCategory = event.outcome;
            if (event.outcome === 'TIMEOUT')
                current.timeoutCount += 1;
            if (event.outcome === 'AUTH_FAILURE')
                current.authFailureCount += 1;
            if (event.outcome === 'INVALID_RESPONSE')
                current.invalidResponseCount += 1;
            current.availability = event.outcome === 'UNAVAILABLE' || event.outcome === 'AUTH_FAILURE' ? 'UNAVAILABLE' : 'DEGRADED';
        }
        this.relayMetrics.set(key, current);
        const redactedEvent = {
            protectionLevel: event.protectionLevel,
            rpcEndpoint: safeEndpoint,
            redactedEndpoint: safeEndpoint,
            outcome: event.outcome,
            latencyMs: current.lastLatencyMs ?? undefined,
            timestamp: now
        };
        for (const listener of this.telemetryListeners) {
            try {
                listener(redactedEvent);
            }
            catch {
            }
        }
        return { ...current };
    }
    public getRelayMetrics(): MEVRelayMetricsSnapshot[] {
        return Array.from(this.relayMetrics.values()).map((m) => ({ ...m }));
    }
    public subscribeTelemetry(listener: (event: MEVRelayTelemetryEvent & {
        redactedEndpoint: string;
    }) => void): () => void {
        this.telemetryListeners.push(listener);
        return () => {
            this.telemetryListeners = this.telemetryListeners.filter((l) => l !== listener);
        };
    }
    public resolveMEVRoute(chainId: string, preferredLevel: MEVProtectionLevel): MEVRouteConfig {
        const normChain = chainId.toLowerCase();
        if (normChain === 'ethereum' || normChain === '1') {
            if (preferredLevel === 'FLASHBOTS_PRIVATE') {
                return {
                    protectionLevel: 'FLASHBOTS_PRIVATE',
                    rpcEndpoint: 'https://rpc.flashbots.net/fast',
                    isPrivateMempool: true,
                    frontrunningProtection: true,
                    sandwichProtection: true,
                    revertProtection: true
                };
            }
            if (preferredLevel === 'RPC_STEALTH') {
                return {
                    protectionLevel: 'RPC_STEALTH',
                    rpcEndpoint: 'https://protect.blocknative.com',
                    isPrivateMempool: true,
                    frontrunningProtection: true,
                    sandwichProtection: true,
                    revertProtection: false
                };
            }
        }
        const hasSequencerProtection = ['arbitrum', 'base', 'optimism'].includes(normChain);
        return {
            protectionLevel: 'NONE',
            rpcEndpoint: '',
            isPrivateMempool: false,
            frontrunningProtection: hasSequencerProtection,
            sandwichProtection: hasSequencerProtection,
            revertProtection: false,
            disclaimer: hasSequencerProtection
                ? 'Network utilizes a FIFO Sequencer for frontrunning defense (No private mempool bundle required).'
                : undefined
        };
    }
}
export const defaultMEVRouter = new MEVRouter();
