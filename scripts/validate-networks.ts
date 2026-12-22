import fs from 'node:fs';
import path from 'node:path';
import {
    defaultAuthoritativeNetworkRegistry,
    auditRegistryTestnetRpcCoverage,
    isPlaceholderOrDemoRpcUrl,
    hasEmbeddedUrlCredentials,
    normalizeEndpointKey,
    ELIS_TESTNET_CHAINS,
    ELIS_NETWORK_PROFILES,
    CURATED_TESTNET_NETWORK_INVENTORY,
    CuratedTestnetNetworkEntry
} from '../packages/chains/src';
import {
    KNOWN_TESTNET_CHAIN_IDENTITY,
    isPermit2Supported,
    validateManifestCollection,
    validateCompanionSecurityContractEvidence,
    validateUniqueDeploymentContractAddresses,
    DEPLOY_SCRIPT_TOTAL_CONTRACTS,
    REQUIRED_ELIS_MANIFEST_CONTRACTS,
    COMPANION_SECURITY_CONTRACTS,
    CompanionSecurityContractRecord,
    TestnetDeploymentManifest
} from '../packages/contracts/src';

export interface NetworkValidationError {
    networkKey: string;
    chainId?: string | number;
    issue: string;
}

export function validateCrossRegistryTestnetConsistency(params: {
    authoritativeNetworks: Array<{
        networkId: string;
        family: string;
        environment: string;
        isTestnet: boolean;
        numericChainId?: number;
        status?: string;
        rpcEndpoints?: Array<{ url: string; endpointClass?: string; broadcastCapability?: boolean }>;
    }>;
    legacyTestnetChains: Record<
        string,
        {
            id?: string;
            chainId?: number;
            isTestnet?: boolean;
            supportedStandards?: string[];
            capabilities?: { supportsPermit2?: boolean };
            rpcEndpoints?: Array<{ url: string }>;
        }
    >;
    networkProfiles?: Record<string, { supportedTokenStandards?: string[] }>;
    curatedInventory: Record<string, CuratedTestnetNetworkEntry>;
    manifestsByChainId: Map<number, TestnetDeploymentManifest>;
}): NetworkValidationError[] {
    const errors: NetworkValidationError[] = [];
    const seenLegacyChainIds = new Map<number, string>();
    const mainnetOrLocalIds = new Set<number>([1, 10, 56, 137, 8453, 42161, 43114, 31337]);

    for (const [legacyKey, chainCfg] of Object.entries(params.legacyTestnetChains)) {
        if (!chainCfg || typeof chainCfg.chainId !== 'number' || chainCfg.chainId <= 0) {
            errors.push({ networkKey: legacyKey, issue: 'ELIS_TESTNET_CHAINS entry missing valid numeric chainId.' });
            continue;
        }
        if (chainCfg.isTestnet === false || mainnetOrLocalIds.has(chainCfg.chainId)) {
            errors.push({ networkKey: legacyKey, chainId: chainCfg.chainId, issue: `ELIS_TESTNET_CHAINS entry "${legacyKey}" has non-testnet/mainnet identity (${chainCfg.chainId}).` });
        }
        const prevLegacy = seenLegacyChainIds.get(chainCfg.chainId);
        if (prevLegacy && prevLegacy !== legacyKey) {
            errors.push({
                networkKey: legacyKey,
                chainId: chainCfg.chainId,
                issue: `Duplicate chainId ${chainCfg.chainId} in ELIS_TESTNET_CHAINS (conflicts with ${prevLegacy}).`
            });
        } else {
            seenLegacyChainIds.set(chainCfg.chainId, legacyKey);
        }

        const seenUrls = new Set<string>();
        for (const rpc of chainCfg.rpcEndpoints || []) {
            if (!rpc.url || (!rpc.url.startsWith('https://') && !rpc.url.startsWith('wss://'))) {
                errors.push({
                    networkKey: legacyKey,
                    chainId: chainCfg.chainId,
                    issue: `ELIS_TESTNET_CHAINS RPC must use https:// or wss://: ${rpc.url}`
                });
            } else if (isPlaceholderOrDemoRpcUrl(rpc.url) || hasEmbeddedUrlCredentials(rpc.url)) {
                errors.push({
                    networkKey: legacyKey,
                    chainId: chainCfg.chainId,
                    issue: 'ELIS_TESTNET_CHAINS RPC must not use demo placeholder or embedded credentials.'
                });
            }
            const norm = normalizeEndpointKey(rpc.url || '');
            if (norm && seenUrls.has(norm)) {
                errors.push({
                    networkKey: legacyKey,
                    chainId: chainCfg.chainId,
                    issue: `Duplicate normalized RPC URL in ELIS_TESTNET_CHAINS: ${norm}`
                });
            }
            seenUrls.add(norm);
        }
    }

    for (const [curatedKey, entry] of Object.entries(params.curatedInventory)) {
        if (entry.family === 'SOLANA' || entry.registryStatus === 'NOT_ONBOARDED') {
            if (entry.eligibleForControlledTesting) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `NOT_ONBOARDED network "${curatedKey}" cannot be marked eligibleForControlledTesting=true.`
                });
            }
            const unexpectedAuth = params.authoritativeNetworks.find((n) => n.networkId === entry.networkId);
            if (unexpectedAuth) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `NOT_ONBOARDED network "${curatedKey}" unexpectedly appears in ELIS_AUTHORITATIVE_NETWORKS.`
                });
            }
            continue;
        }

        const authNet = params.authoritativeNetworks.find((n) => n.networkId === entry.networkId);
        if (!authNet) {
            errors.push({
                networkKey: curatedKey,
                chainId: entry.chainId,
                issue: `Onboarded curated testnet "${entry.networkId}" missing from ELIS_AUTHORITATIVE_NETWORKS.`
            });
        } else {
            if (Number(authNet.numericChainId) !== Number(entry.chainId)) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `Chain ID mismatch between curated inventory (${entry.chainId}) and authoritative registry (${authNet.numericChainId}).`
                });
            }
            if (authNet.environment !== 'TESTNET' || !authNet.isTestnet) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `Environment mismatch in authoritative registry for "${entry.networkId}": expected TESTNET / isTestnet=true.`
                });
            }
        }

        const legacyNet = params.legacyTestnetChains[entry.networkId];
        if (!legacyNet) {
            errors.push({
                networkKey: curatedKey,
                chainId: entry.chainId,
                issue: `Onboarded curated testnet "${entry.networkId}" missing from ELIS_TESTNET_CHAINS.`
            });
        } else if (Number(legacyNet.chainId) !== Number(entry.chainId)) {
            errors.push({
                networkKey: curatedKey,
                chainId: entry.chainId,
                issue: `Chain ID mismatch between curated inventory (${entry.chainId}) and ELIS_TESTNET_CHAINS (${legacyNet.chainId}).`
            });
        } else if (authNet) {
            const authUrls = new Set((authNet.rpcEndpoints || []).map((r) => normalizeEndpointKey(r.url)).filter(Boolean));
            const legacyUrls = new Set((legacyNet.rpcEndpoints || []).map((r) => normalizeEndpointKey(r.url)).filter(Boolean));
            const missingInLegacy = [...authUrls].filter((u) => !legacyUrls.has(u));
            const missingInAuth = [...legacyUrls].filter((u) => !authUrls.has(u));
            if (missingInLegacy.length > 0 || missingInAuth.length > 0) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `Static RPC URL divergence between ELIS_AUTHORITATIVE_NETWORKS (${[...authUrls].join(', ') || 'none'}) and ELIS_TESTNET_CHAINS (${[...legacyUrls].join(', ') || 'none'}).`
                });
            }
        }

        const chainIdNum = Number(entry.chainId);
        if (entry.family === 'EVM') {
            const chainSupportedInPermit2 = isPermit2Supported(chainIdNum);
            if (entry.supportedCapabilities.permit2 === true && !chainSupportedInPermit2) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `Curated inventory declares supportedCapabilities.permit2=true while chainId ${chainIdNum} is excluded from PERMIT2_SUPPORTED_CHAINS.`
                });
            }
            if (legacyNet) {
                if (Boolean(legacyNet.capabilities?.supportsPermit2) !== entry.supportedCapabilities.permit2) {
                    errors.push({
                        networkKey: curatedKey,
                        chainId: entry.chainId,
                        issue: `ELIS_TESTNET_CHAINS.capabilities.supportsPermit2 (${String(legacyNet.capabilities?.supportsPermit2)}) contradicts curated supportedCapabilities.permit2 (${entry.supportedCapabilities.permit2}).`
                    });
                }
                if (Array.isArray(legacyNet.supportedStandards) && legacyNet.supportedStandards.includes('Permit2') !== entry.supportedCapabilities.permit2) {
                    errors.push({
                        networkKey: curatedKey,
                        chainId: entry.chainId,
                        issue: `ELIS_TESTNET_CHAINS.supportedStandards Permit2 declaration contradicts curated supportedCapabilities.permit2 (${entry.supportedCapabilities.permit2}).`
                    });
                }
            }
            const profile = params.networkProfiles?.[entry.networkId];
            if (profile && Array.isArray(profile.supportedTokenStandards) && profile.supportedTokenStandards.includes('Permit2') !== entry.supportedCapabilities.permit2) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `ELIS_NETWORK_PROFILES.supportedTokenStandards Permit2 declaration contradicts curated supportedCapabilities.permit2 (${entry.supportedCapabilities.permit2}).`
                });
            }
        }

        const manifest = params.manifestsByChainId.get(Number(entry.chainId));
        if (manifest) {
            if (manifest.networkId !== entry.networkId || manifest.networkIdentityKey !== entry.networkIdentityKey) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `Manifest identity mismatch (${manifest.networkId} / ${manifest.networkIdentityKey}) vs curated inventory (${entry.networkId} / ${entry.networkIdentityKey}).`
                });
            }
            const permit2Dep = manifest.requiredDependencies?.permit2;
            if (entry.family === 'EVM' && !permit2Dep) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `EVM curated testnet manifest missing explicit requiredDependencies.permit2 declaration.`
                });
            } else if (permit2Dep && entry.supportedCapabilities.permit2 === true && (permit2Dep.address === null || !permit2Dep.bytecodeVerified || !permit2Dep.requiredForExecution || !isPermit2Supported(chainIdNum))) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `Curated inventory declares supportedCapabilities.permit2=true while manifest requiredDependencies.permit2 is unverified/null/disabled.`
                });
            } else if (permit2Dep && entry.supportedCapabilities.permit2 === false && (permit2Dep.address !== null || permit2Dep.bytecodeVerified || permit2Dep.requiredForExecution)) {
                errors.push({
                    networkKey: curatedKey,
                    chainId: entry.chainId,
                    issue: `Curated inventory declares supportedCapabilities.permit2=false while manifest requiredDependencies.permit2 is marked required, verified, or non-null.`
                });
            }
        }
    }

    return errors;
}

export function validateNetworkRegistry(): NetworkValidationError[] {
    const errors: NetworkValidationError[] = [];
    const evmChainIdMap = new Map<number, string>();

    const networks = defaultAuthoritativeNetworkRegistry.getNetworks();
    if (!networks || networks.length === 0) {
        errors.push({ networkKey: 'GLOBAL', issue: 'Network registry is empty.' });
        return errors;
    }

    for (const net of networks) {
        const key = net.networkId;

        // 1. Mandatory Identity Check
        if (!key) {
            errors.push({ networkKey: 'UNKNOWN', issue: 'Missing network key / ID.' });
            continue;
        }

        if (!net.family) {
            errors.push({ networkKey: key, issue: 'Missing execution environment family.' });
        }

        // 2. EVM Chain ID Collision & Integrity Check
        if (net.family === 'EVM') {
            if (typeof net.numericChainId !== 'number' || net.numericChainId <= 0) {
                errors.push({ networkKey: key, issue: `Invalid EVM numeric chain ID: ${net.numericChainId}` });
            } else {
                if (evmChainIdMap.has(net.numericChainId)) {
                    const existingKey = evmChainIdMap.get(net.numericChainId);
                    errors.push({
                        networkKey: key,
                        chainId: net.numericChainId,
                        issue: `Duplicate EVM Chain ID ${net.numericChainId} with network '${existingKey}'`
                    });
                } else {
                    evmChainIdMap.set(net.numericChainId, key);
                }
            }
        }

        // 3. RPC Validation
        const rpcEndpoints = net.rpcEndpoints || [];
        const isExecutionSupported = net.gasModel?.supportedExecutionAdapter !== 'UnsupportedExecutionAdapter';
        const isExecutionActive = (net.family === 'EVM' && isExecutionSupported) || net.status === 'SUPPORTED' || net.status === 'TESTNET_ONLY';
        if (isExecutionActive && rpcEndpoints.length === 0) {
            errors.push({ networkKey: key, issue: 'No RPC endpoints configured for active execution network.' });
        } else {
            const seenAuthUrls = new Set<string>();
            for (const rpc of rpcEndpoints) {
                if (!rpc.url || (!rpc.url.startsWith('http://') && !rpc.url.startsWith('https://') && !rpc.url.startsWith('wss://'))) {
                    errors.push({ networkKey: key, issue: `Invalid RPC URL format: ${rpc.url}` });
                }
                if (net.isTestnet && rpc.url && (isPlaceholderOrDemoRpcUrl(rpc.url) || hasEmbeddedUrlCredentials(rpc.url))) {
                    errors.push({ networkKey: key, issue: 'Testnet RPC endpoint must not use demo placeholder or embedded credentials.' });
                }
                if (net.isTestnet && rpc.endpointClass === 'PUBLIC' && rpc.broadcastCapability === true) {
                    errors.push({ networkKey: key, chainId: net.numericChainId, issue: `Public testnet RPC "${rpc.providerId}" must not declare broadcastCapability=true.` });
                }
                if (rpc.url) {
                    const norm = normalizeEndpointKey(rpc.url);
                    if (seenAuthUrls.has(norm)) {
                        errors.push({ networkKey: key, chainId: net.numericChainId, issue: `Duplicate normalized RPC endpoint URL: ${norm}` });
                    }
                    seenAuthUrls.add(norm);
                }
            }
        }

        // 4. Native Asset Validation
        if (!net.nativeAsset || !net.nativeAsset.symbol) {
            errors.push({ networkKey: key, issue: 'Missing native asset configuration.' });
        }

        // 5. Finality Policy Check
        if (net.family === 'EVM' && (!net.finality || (typeof net.finality.finalityDepthBlocks === 'number' && net.finality.finalityDepthBlocks < 1))) {
            errors.push({ networkKey: key, issue: 'Invalid or missing finality finalityDepthBlocks rule.' });
        }
    }

    // 6. Testnet Specific Matrix Check
    const requiredTestnets = [
        { key: 'sepolia', chainId: 11155111 },
        { key: 'arbitrum_sepolia', chainId: 421614 },
        { key: 'polygon_amoy', chainId: 80002 },
        { key: 'base_sepolia', chainId: 84532 }
    ];

    for (const testnet of requiredTestnets) {
        const found = networks.find(
            n => n.numericChainId === testnet.chainId || n.networkId === testnet.key
        );
        if (!found) {
            errors.push({
                networkKey: testnet.key,
                chainId: testnet.chainId,
                issue: `Required testnet '${testnet.key}' (Chain ID ${testnet.chainId}) not found in registry.`
            });
        }
    }

    // 7. Curated Testnet Deployment Manifest Schema Validation (Fail-Closed on Fabrication/Corruption)
    const testnetManifestDir = path.resolve(process.cwd(), 'deployments', 'testnets');
    const loadedManifests: unknown[] = [];
    const manifestsByChainId = new Map<number, TestnetDeploymentManifest>();
    for (const [chainIdStr, meta] of Object.entries(KNOWN_TESTNET_CHAIN_IDENTITY)) {
        const manifestFile = path.join(testnetManifestDir, `${chainIdStr}.manifest.json`);
        if (!fs.existsSync(manifestFile)) {
            errors.push({
                networkKey: meta.networkId,
                chainId: Number(chainIdStr),
                issue: `Missing versioned testnet manifest file: deployments/testnets/${chainIdStr}.manifest.json`
            });
            continue;
        }
        try {
            const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as TestnetDeploymentManifest;
            loadedManifests.push(parsed);
            manifestsByChainId.set(Number(chainIdStr), parsed);
        } catch (err: any) {
            errors.push({
                networkKey: meta.networkId,
                chainId: Number(chainIdStr),
                issue: `Malformed JSON in testnet manifest ${chainIdStr}.manifest.json: ${err?.message || err}`
            });
        }
    }
    if (loadedManifests.length > 0) {
        const manifestReport = validateManifestCollection(loadedManifests);
        for (const v of manifestReport.violations) {
            errors.push({
                networkKey: 'TESTNET_MANIFEST',
                issue: `[${v.code}] ${v.field}: ${v.message}`
            });
        }
    }

    // 7b. Sepolia ElisCircuitBreaker Companion Manifest Schema & 12-Contract Parity Validation
    const sepoliaCompanionFile = path.join(testnetManifestDir, '11155111.circuit-breaker.json');
    if (REQUIRED_ELIS_MANIFEST_CONTRACTS.length + COMPANION_SECURITY_CONTRACTS.length !== DEPLOY_SCRIPT_TOTAL_CONTRACTS) {
        errors.push({
            networkKey: 'sepolia',
            chainId: 11155111,
            issue: 'Core manifest + companion contract count diverges from DEPLOY_SCRIPT_TOTAL_CONTRACTS (12).'
        });
    }
    if (!fs.existsSync(sepoliaCompanionFile)) {
        errors.push({
            networkKey: 'sepolia',
            chainId: 11155111,
            issue: 'Missing companion security manifest file: deployments/testnets/11155111.circuit-breaker.json'
        });
    } else {
        try {
            const companion = JSON.parse(fs.readFileSync(sepoliaCompanionFile, 'utf8')) as CompanionSecurityContractRecord;
            const compRes = validateCompanionSecurityContractEvidence(companion);
            if (!compRes.valid) {
                for (const v of compRes.violations) {
                    errors.push({
                        networkKey: 'sepolia_companion_circuit_breaker',
                        chainId: 11155111,
                        issue: `[${v.code}] ${v.field}: ${v.message}`
                    });
                }
            }
            if (companion.chainId !== 11155111) {
                errors.push({
                    networkKey: 'sepolia_companion_circuit_breaker',
                    chainId: companion.chainId,
                    issue: `Expected Sepolia companion chainId 11155111, found ${String(companion.chainId)}`
                });
            }
            const sepoliaManifest = manifestsByChainId.get(11155111);
            if (sepoliaManifest) {
                if (
                    sepoliaManifest.ownershipGovernance?.expectedGovernanceAddress &&
                    companion.expectedGovernanceAddress &&
                    sepoliaManifest.ownershipGovernance.expectedGovernanceAddress.toLowerCase() !==
                        companion.expectedGovernanceAddress.toLowerCase()
                ) {
                    errors.push({
                        networkKey: 'sepolia_companion_circuit_breaker',
                        chainId: 11155111,
                        issue: 'Companion ElisCircuitBreaker expectedGovernanceAddress mismatches 11155111.manifest.json'
                    });
                }
                if (
                    sepoliaManifest.ownershipGovernance?.emergencyPauseGuardian &&
                    companion.expectedEmergencyGuardian &&
                    sepoliaManifest.ownershipGovernance.emergencyPauseGuardian.toLowerCase() !==
                        companion.expectedEmergencyGuardian.toLowerCase()
                ) {
                    errors.push({
                        networkKey: 'sepolia_companion_circuit_breaker',
                        chainId: 11155111,
                        issue: 'Companion ElisCircuitBreaker expectedEmergencyGuardian mismatches 11155111.manifest.json'
                    });
                }
                for (const v of validateUniqueDeploymentContractAddresses({
                    contracts: sepoliaManifest.contracts,
                    companionCircuitBreakerAddress: companion.address,
                    requiredDependencies: sepoliaManifest.requiredDependencies
                })) {
                    errors.push({
                        networkKey: 'sepolia_companion_circuit_breaker',
                        chainId: 11155111,
                        issue: `[${v.code}] ${v.field}: ${v.message}`
                    });
                }
            }
        } catch (err: any) {
            errors.push({
                networkKey: 'sepolia_companion_circuit_breaker',
                chainId: 11155111,
                issue: `Malformed JSON in 11155111.circuit-breaker.json: ${err?.message || err}`
            });
        }
    }

    errors.push(
        ...validateCrossRegistryTestnetConsistency({
            authoritativeNetworks: networks,
            legacyTestnetChains: ELIS_TESTNET_CHAINS,
            networkProfiles: ELIS_NETWORK_PROFILES,
            curatedInventory: CURATED_TESTNET_NETWORK_INVENTORY,
            manifestsByChainId
        })
    );

    return errors;
}

if (require.main === module) {
    console.log('🌐 Validating ElixSwap Network & Chain Registry configurations...');
    const errors = validateNetworkRegistry();
    if (errors.length > 0) {
        console.error(`❌ Network Registry Validation FAILED with ${errors.length} error(s):`);
        for (const err of errors) {
            console.error(`  - [${err.networkKey}] (ChainId: ${err.chainId ?? 'N/A'}): ${err.issue}`);
        }
        process.exit(1);
    } else {
        console.log(`✅ Network Registry Validation PASSED: All supported networks and testnets verified.`);
        const coverage = auditRegistryTestnetRpcCoverage();
        console.log('ℹ️  Curated Testnet Quorum & Deployment Readiness (Non-Ready Offline Summary):');
        for (const item of coverage) {
            console.log(
                `  - ${item.networkId} (${item.chainId}): staticRPCs=[chains=${item.chainsDataEndpointCount}, auth=${item.authoritativeRegistryEndpointCount}, req>=${item.requiredMinimumEndpoints}], controlledTestEligible=${item.eligibleForControlledTesting}`
            );
        }
    }
}
