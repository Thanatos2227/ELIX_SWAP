import fs from 'node:fs';
import path from 'node:path';
import { getAddress, Interface, keccak256, ZeroAddress } from 'ethers';
import {
    ELIS_FEE_CONTROLLER_ABI,
    ELIS_TREASURY_ABI,
    validateBoundOnChainManifestEvidence,
    validateCompanionSecurityContractEvidence,
    validateTestnetDeploymentManifest,
    verifyCompanionContractOnChainEvidence,
    verifyManifestAgainstOnChainEvidence,
    type CompanionSecurityContractRecord,
    type OnChainManifestReader,
    type TestnetDeploymentManifest
} from '../packages/contracts/src';
import {
    persistValidatedFileBundleAtomic,
    recoverInterruptedFileBundlePersistence,
    type RecoveryResult
} from './deployment-persistence';
import {
    buildDualProviderQuorumManifestReader,
    resolveSepoliaQuorumEnvConfig,
    type ReadOnlyManifestReaderWithGuardian
} from './reconcile-sepolia-deployment';

export const SEPOLIA_SAFE_TEMPLATE_CHAIN_ID = 11155111;

const MAINNET_CHAIN_IDS = new Set([1, 10, 56, 137, 8453, 42161, 43114]);

const STANDARD_ANVIL_ADDRESSES = new Set([
    '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
    '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
    '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc',
    '0x90f79bf6eb2c4f870365e785982e1f101e93b906',
    '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65',
    '0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc',
    '0x976ea74026e726554db657fa54763abd0c3a0aa9',
    '0x14dc79964da2c08b23698b3d3cc7ca32193d9955',
    '0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f',
    '0xa0ee7a142d267c1f36714e4a8f75612f20a79720'
]);

const KNOWN_SYNTHETIC_PLACEHOLDER_ADDRESSES = new Set([
    '0x742d35cc6634c0532925a3b844bc454e4438f44e',
    '0x11111112' + '54eeb25477b68fb85ed929f73a960582'
]);

const TREASURY_INTERFACE = new Interface(ELIS_TREASURY_ABI);
const FEE_CONTROLLER_INTERFACE = new Interface(ELIS_FEE_CONTROLLER_ABI);

export interface SafeTransactionMeta {
    name: string;
    description: string;
    txBuilderVersion: string;
    createdAt: number;
    createdFromSafeAddress: string;
    createdFromOwnerAddress: string;
    checksum: string;
    executionStatus: 'UNSIGNED_TEMPLATE';
    unsigned: true;
    requiresOwnerVerification: true;
}

export interface SafeTransactionItem {
    to: string;
    value: string;
    data: string | null;
    selector: string;
    contractMethod: {
        inputs: Array<{
            name: string;
            type: string;
            internalType?: string;
        }>;
        name: string;
        payable: boolean;
    } | null;
    contractInputsValues: Record<string, string>;
}

export interface SafeBatchFile {
    version: string;
    chainId: string;
    createdAt: number;
    executionStatus: 'UNSIGNED_TEMPLATE';
    meta: SafeTransactionMeta;
    transactions: SafeTransactionItem[];
}

export interface ProtocolDeploymentConfig {
    chainId: number;
    safeMultisigAddress: string;
    deployerAddress: string;
    emergencyGuardianAddress: string;
    wethAddress?: string;
    permit2Address?: string | null;
    contracts: {
        elisTreasury: string;
        elisFeeController: string;
        elisV1Factory: string;
        elisV1Router?: string;
        elisV2Factory: string;
        elisV2Router?: string;
        elisV3Factory: string;
        elisV3Router?: string;
        elisV3PositionManager?: string;
        elisUnifiedRouter: string;
        elisCircuitBreaker: string;
        elisCrossChainRouter: string;
    };
}

function isPlaceholderAddress(normalizedLower: string): boolean {
    if (KNOWN_SYNTHETIC_PLACEHOLDER_ADDRESSES.has(normalizedLower)) {
        return true;
    }
    if (/^0x([0-9a-f])\1{39}$/i.test(normalizedLower)) {
        return true;
    }
    if (/^0x[1-9a-f]0{39}$/i.test(normalizedLower)) {
        return true;
    }
    if (/^0xdead0{32}dead$/i.test(normalizedLower)) {
        return true;
    }
    return false;
}

export function validateSepoliaTemplateAddress(rawValue: unknown, label: string): string {
    if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
        throw new Error(`MISSING_ADDRESS: ${label} is required and cannot be empty or unpopulated`);
    }
    const trimmed = rawValue.trim();
    if (trimmed.includes('<') || trimmed.includes('>')) {
        throw new Error(`UNRESOLVED_TEMPLATE_PLACEHOLDER: ${label} contains unresolved template token`);
    }
    let checksummed: string;
    try {
        checksummed = getAddress(trimmed);
    } catch {
        throw new Error(`MALFORMED_ADDRESS: ${label} is not a valid EVM address`);
    }
    if (checksummed === ZeroAddress) {
        throw new Error(`ZERO_ADDRESS_FORBIDDEN: ${label} cannot be the zero address`);
    }
    const lower = checksummed.toLowerCase();
    if (STANDARD_ANVIL_ADDRESSES.has(lower)) {
        throw new Error(`ANVIL_ADDRESS_PROHIBITED: ${label} uses standard Anvil dev address ${checksummed}`);
    }
    if (isPlaceholderAddress(lower)) {
        throw new Error(`PLACEHOLDER_ADDRESS_PROHIBITED: ${label} uses synthetic placeholder address ${checksummed}`);
    }
    return checksummed;
}

export function validateSepoliaProtocolDeploymentConfig(config: ProtocolDeploymentConfig): ProtocolDeploymentConfig {
    if (!config || typeof config !== 'object') {
        throw new Error('INVALID_CONFIG: ProtocolDeploymentConfig is required');
    }
    if (typeof config.chainId !== 'number' || !Number.isInteger(config.chainId)) {
        throw new Error('INVALID_SAFE_TEMPLATE_CHAIN_ID: chainId must be an integer');
    }
    if (MAINNET_CHAIN_IDS.has(config.chainId)) {
        throw new Error(
            `MAINNET_CHAIN_FORBIDDEN: Sepolia Safe governance templates reject Mainnet chainId=${config.chainId}`
        );
    }
    if (config.chainId !== SEPOLIA_SAFE_TEMPLATE_CHAIN_ID) {
        throw new Error(
            `UNSUPPORTED_SAFE_TEMPLATE_CHAIN_ID: Expected Sepolia (${SEPOLIA_SAFE_TEMPLATE_CHAIN_ID}), received ${config.chainId}`
        );
    }

    const safeMultisigAddress = validateSepoliaTemplateAddress(config.safeMultisigAddress, 'safeMultisigAddress');
    const deployerAddress = validateSepoliaTemplateAddress(config.deployerAddress, 'deployerAddress');
    const emergencyGuardianAddress = validateSepoliaTemplateAddress(
        config.emergencyGuardianAddress,
        'emergencyGuardianAddress'
    );

    if (safeMultisigAddress.toLowerCase() === emergencyGuardianAddress.toLowerCase()) {
        throw new Error('DUPLICATE_GOVERNANCE_AND_GUARDIAN: safeMultisigAddress and emergencyGuardianAddress must differ');
    }

    const c = config.contracts;
    if (!c || typeof c !== 'object') {
        throw new Error('MISSING_CONTRACTS: contracts map is required');
    }

    const normalizedContracts: ProtocolDeploymentConfig['contracts'] = {
        elisTreasury: validateSepoliaTemplateAddress(c.elisTreasury, 'contracts.elisTreasury'),
        elisFeeController: validateSepoliaTemplateAddress(c.elisFeeController, 'contracts.elisFeeController'),
        elisV1Factory: validateSepoliaTemplateAddress(c.elisV1Factory, 'contracts.elisV1Factory'),
        elisV2Factory: validateSepoliaTemplateAddress(c.elisV2Factory, 'contracts.elisV2Factory'),
        elisV3Factory: validateSepoliaTemplateAddress(c.elisV3Factory, 'contracts.elisV3Factory'),
        elisUnifiedRouter: validateSepoliaTemplateAddress(c.elisUnifiedRouter, 'contracts.elisUnifiedRouter'),
        elisCircuitBreaker: validateSepoliaTemplateAddress(c.elisCircuitBreaker, 'contracts.elisCircuitBreaker'),
        elisCrossChainRouter: validateSepoliaTemplateAddress(c.elisCrossChainRouter, 'contracts.elisCrossChainRouter'),
        ...(c.elisV1Router ? { elisV1Router: validateSepoliaTemplateAddress(c.elisV1Router, 'contracts.elisV1Router') } : {}),
        ...(c.elisV2Router ? { elisV2Router: validateSepoliaTemplateAddress(c.elisV2Router, 'contracts.elisV2Router') } : {}),
        ...(c.elisV3Router ? { elisV3Router: validateSepoliaTemplateAddress(c.elisV3Router, 'contracts.elisV3Router') } : {}),
        ...(c.elisV3PositionManager
            ? {
                  elisV3PositionManager: validateSepoliaTemplateAddress(
                      c.elisV3PositionManager,
                      'contracts.elisV3PositionManager'
                  )
              }
            : {})
    };

    const contractAddressSet = new Set<string>();
    for (const [slot, addr] of Object.entries(normalizedContracts)) {
        if (!addr) continue;
        const lower = addr.toLowerCase();
        if (contractAddressSet.has(lower)) {
            throw new Error(`DUPLICATE_CONTRACT_ADDRESS: Duplicate deployment address ${addr} on ${slot}`);
        }
        if (
            lower === safeMultisigAddress.toLowerCase() ||
            lower === emergencyGuardianAddress.toLowerCase() ||
            lower === deployerAddress.toLowerCase()
        ) {
            throw new Error(`ROLE_CONTRACT_COLLISION: Contract slot ${slot} collides with authority identity ${addr}`);
        }
        contractAddressSet.add(lower);
    }

    const wethAddress = config.wethAddress
        ? validateSepoliaTemplateAddress(config.wethAddress, 'wethAddress')
        : undefined;
    const permit2Address =
        config.permit2Address && config.permit2Address !== ZeroAddress
            ? validateSepoliaTemplateAddress(config.permit2Address, 'permit2Address')
            : null;

    return {
        chainId: SEPOLIA_SAFE_TEMPLATE_CHAIN_ID,
        safeMultisigAddress,
        deployerAddress,
        emergencyGuardianAddress,
        ...(wethAddress ? { wethAddress } : {}),
        permit2Address,
        contracts: normalizedContracts
    };
}

function buildTransferGovernanceItem(
    iface: Interface,
    contractAddress: string,
    newGovernance: string
): SafeTransactionItem {
    const fragment = iface.getFunction('transferGovernance');
    if (!fragment || fragment.inputs.length !== 1) {
        throw new Error('ABI_MISMATCH: transferGovernance(address) missing from contract ABI');
    }
    const paramName = fragment.inputs[0].name || 'newGovernance';
    const data = iface.encodeFunctionData(fragment, [newGovernance]);
    return {
        to: contractAddress,
        value: '0',
        data,
        selector: fragment.selector,
        contractMethod: {
            name: fragment.name,
            payable: false,
            inputs: [{ name: paramName, type: 'address' }]
        },
        contractInputsValues: {
            [paramName]: newGovernance
        }
    };
}

function buildAcceptGovernanceItem(iface: Interface, contractAddress: string): SafeTransactionItem {
    const fragment = iface.getFunction('acceptGovernance');
    if (!fragment || fragment.inputs.length !== 0) {
        throw new Error('ABI_MISMATCH: acceptGovernance() missing from contract ABI');
    }
    const data = iface.encodeFunctionData(fragment, []);
    return {
        to: contractAddress,
        value: '0',
        data,
        selector: fragment.selector,
        contractMethod: {
            name: fragment.name,
            payable: false,
            inputs: []
        },
        contractInputsValues: {}
    };
}

export function generateDeployerInitiationBatch(config: ProtocolDeploymentConfig): SafeBatchFile {
    const validated = validateSepoliaProtocolDeploymentConfig(config);
    const now = Date.now();

    // Only ElisTreasury and ElisFeeController support two-step bootstrap governance handoff in Deploy.s.sol.
    // All other 10 contracts bind governance/owner directly at deployment time.
    const transactions: SafeTransactionItem[] = [
        buildTransferGovernanceItem(
            TREASURY_INTERFACE,
            validated.contracts.elisTreasury,
            validated.safeMultisigAddress
        ),
        buildTransferGovernanceItem(
            FEE_CONTROLLER_INTERFACE,
            validated.contracts.elisFeeController,
            validated.safeMultisigAddress
        )
    ];

    return {
        version: '1.0',
        chainId: String(SEPOLIA_SAFE_TEMPLATE_CHAIN_ID),
        createdAt: now,
        executionStatus: 'UNSIGNED_TEMPLATE',
        meta: {
            name: 'ELIS — Sepolia Phase 1: Deployer Two-Step Handoff Reference Batch',
            description:
                'ABI-verified transferGovernance calls for ElisTreasury and ElisFeeController only (already executed atomically by Deploy.s.sol when BOOTSTRAP_GOVERNANCE_HANDOFF=true). Constructor-bound/immutable roles are intentionally excluded.',
            txBuilderVersion: '1.16.5',
            createdAt: now,
            createdFromSafeAddress: validated.safeMultisigAddress,
            createdFromOwnerAddress: validated.deployerAddress,
            checksum: '',
            executionStatus: 'UNSIGNED_TEMPLATE',
            unsigned: true,
            requiresOwnerVerification: true
        },
        transactions
    };
}

export function generateSafeMultisigAcceptanceBatch(config: ProtocolDeploymentConfig): SafeBatchFile {
    const validated = validateSepoliaProtocolDeploymentConfig(config);
    const now = Date.now();

    // Only ElisTreasury and ElisFeeController expose acceptGovernance().
    // ElisCircuitBreaker sets emergencyGuardian in constructor; ElisRouter/ElisV2Factory/ElisCrossChainRouter have no handoff functions.
    const transactions: SafeTransactionItem[] = [
        buildAcceptGovernanceItem(TREASURY_INTERFACE, validated.contracts.elisTreasury),
        buildAcceptGovernanceItem(FEE_CONTROLLER_INTERFACE, validated.contracts.elisFeeController)
    ];

    return {
        version: '1.0',
        chainId: String(SEPOLIA_SAFE_TEMPLATE_CHAIN_ID),
        createdAt: now,
        executionStatus: 'UNSIGNED_TEMPLATE',
        meta: {
            name: 'ELIS — Sepolia Phase 2: Governance Multisig Acceptance Batch',
            description:
                'Unsigned Safe Transaction Builder template executing ABI-verified acceptGovernance() calls on ElisTreasury and ElisFeeController after Sepolia deployment.',
            txBuilderVersion: '1.16.5',
            createdAt: now,
            createdFromSafeAddress: validated.safeMultisigAddress,
            createdFromOwnerAddress: validated.safeMultisigAddress,
            checksum: '',
            executionStatus: 'UNSIGNED_TEMPLATE',
            unsigned: true,
            requiresOwnerVerification: true
        },
        transactions
    };
}

export function generateCastCliVerificationCommands(
    config: ProtocolDeploymentConfig,
    rpcUrl: string = '${ELIS_RPC_SEPOLIA_PRIMARY:?Set ELIS_RPC_SEPOLIA_PRIMARY}'
): string[] {
    const validated = validateSepoliaProtocolDeploymentConfig(config);
    const c = validated.contracts;

    const lines: string[] = [
        `#!/usr/bin/env bash`,
        `set -euo pipefail`,
        ``,
        `# 0. Verify Sepolia Chain ID (${SEPOLIA_SAFE_TEMPLATE_CHAIN_ID})`,
        `test "$(cast chain-id --rpc-url "${rpcUrl}")" = "${SEPOLIA_SAFE_TEMPLATE_CHAIN_ID}"`,
        ``,
        `# 1. Verify ElisTreasury Governance & Pending Governance (expected: ${validated.safeMultisigAddress}, ZeroAddress)`,
        `cast call ${c.elisTreasury} "governance()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisTreasury} "pendingGovernance()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisTreasury} "isAuthorizedCollector(address)(bool)" ${c.elisUnifiedRouter} --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisTreasury} "isAuthorizedCollector(address)(bool)" ${c.elisCrossChainRouter} --rpc-url "${rpcUrl}"`,
        ``,
        `# 2. Verify ElisCircuitBreaker Immutable Governance & Distinct Emergency Guardian`,
        `cast call ${c.elisCircuitBreaker} "governance()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisCircuitBreaker} "emergencyGuardian()(address)" --rpc-url "${rpcUrl}"`,
        ``,
        `# 3. Verify ElisFeeController Governance, Pending Governance & Treasury Binding`,
        `cast call ${c.elisFeeController} "governance()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisFeeController} "pendingGovernance()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisFeeController} "treasury()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisFeeController} "isFeeCollector(address)(bool)" ${c.elisUnifiedRouter} --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisFeeController} "isFeeCollector(address)(bool)" ${c.elisCrossChainRouter} --rpc-url "${rpcUrl}"`,
        ``,
        `# 4. Verify ElisV1Factory Constructor-Bound feeToSetter & feeTo`,
        `cast call ${c.elisV1Factory} "feeToSetter()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisV1Factory} "feeTo()(address)" --rpc-url "${rpcUrl}"`,
        ``,
        `# 6. Verify ElisV2Factory Immutable/Constructor-Bound governance, feeController & treasury`,
        `cast call ${c.elisV2Factory} "governance()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisV2Factory} "feeController()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisV2Factory} "treasury()(address)" --rpc-url "${rpcUrl}"`,
        ``,
        `# 8. Verify ElisV3Factory Constructor-Bound owner`,
        `cast call ${c.elisV3Factory} "owner()(address)" --rpc-url "${rpcUrl}"`,
        ``,
        `# 11. Verify ElisRouter (Unified) Immutable Governance & Bindings`,
        `cast call ${c.elisUnifiedRouter} "governance()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisUnifiedRouter} "WETH9()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisUnifiedRouter} "treasury()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisUnifiedRouter} "feeController()(address)" --rpc-url "${rpcUrl}"`,
        ``,
        `# 12. Verify ElisCrossChainRouter Immutable Owner & Bindings`,
        `cast call ${c.elisCrossChainRouter} "owner()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisCrossChainRouter} "treasury()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisCrossChainRouter} "feeController()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisCrossChainRouter} "circuitBreaker()(address)" --rpc-url "${rpcUrl}"`,
        `cast call ${c.elisCrossChainRouter} "permit2()(address)" --rpc-url "${rpcUrl}"`
    ];

    if (c.elisV1Router) {
        lines.push(
            ``,
            `# 5. Verify ElisV1Router Immutable Factory & WETH`,
            `cast call ${c.elisV1Router} "factory()(address)" --rpc-url "${rpcUrl}"`,
            `cast call ${c.elisV1Router} "WETH()(address)" --rpc-url "${rpcUrl}"`
        );
    }
    if (c.elisV2Router) {
        lines.push(
            ``,
            `# 7. Verify ElisV2Router Immutable Factory & WETH`,
            `cast call ${c.elisV2Router} "factory()(address)" --rpc-url "${rpcUrl}"`,
            `cast call ${c.elisV2Router} "WETH()(address)" --rpc-url "${rpcUrl}"`
        );
    }
    if (c.elisV3Router) {
        lines.push(
            ``,
            `# 9. Verify ElisV3Router Immutable Factory & WETH9`,
            `cast call ${c.elisV3Router} "factory()(address)" --rpc-url "${rpcUrl}"`,
            `cast call ${c.elisV3Router} "WETH9()(address)" --rpc-url "${rpcUrl}"`
        );
    }
    if (c.elisV3PositionManager) {
        lines.push(
            ``,
            `# 10. Verify ElisV3PositionManager Immutable Factory & WETH9`,
            `cast call ${c.elisV3PositionManager} "factory()(address)" --rpc-url "${rpcUrl}"`,
            `cast call ${c.elisV3PositionManager} "WETH9()(address)" --rpc-url "${rpcUrl}"`
        );
    }

    return lines;
}

export interface VerifiedManifestSafeConfigInput {
    manifest: unknown;
    companionCircuitBreaker: unknown;
    deployerAddress: string;
    onChainEvidence?: unknown;
    companionOnChainEvidence?: unknown;
    requireBoundOnChainEvidence?: boolean;
}

export function loadProtocolDeploymentConfigFromVerifiedManifests(
    input: VerifiedManifestSafeConfigInput
): ProtocolDeploymentConfig {
    const manifestVal = validateTestnetDeploymentManifest(input.manifest);
    if (!manifestVal.valid) {
        throw new Error(
            `UNVERIFIED_MANIFEST_REJECTED: ${manifestVal.violations.map((v) => `[${v.code}] ${v.message}`).join('; ')}`
        );
    }
    const manifest = input.manifest as TestnetDeploymentManifest;
    if (manifest.chainId !== SEPOLIA_SAFE_TEMPLATE_CHAIN_ID || manifest.verificationStatus !== 'VERIFIED') {
        throw new Error(
            `UNVERIFIED_MANIFEST_REJECTED: Sepolia manifest must be VERIFIED on chainId ${SEPOLIA_SAFE_TEMPLATE_CHAIN_ID} (found ${manifest.chainId} / ${manifest.verificationStatus})`
        );
    }

    const compVal = validateCompanionSecurityContractEvidence(
        input.companionCircuitBreaker as CompanionSecurityContractRecord
    );
    if (!compVal.valid || !compVal.verifiedReady) {
        throw new Error(
            `UNVERIFIED_COMPANION_REJECTED: ElisCircuitBreaker companion manifest must be VERIFIED (${compVal.violations
                .map((v) => `[${v.code}] ${v.message}`)
                .join('; ')})`
        );
    }
    const companion = input.companionCircuitBreaker as CompanionSecurityContractRecord;
    if (companion.chainId !== SEPOLIA_SAFE_TEMPLATE_CHAIN_ID) {
        throw new Error(`UNVERIFIED_COMPANION_REJECTED: Companion chainId ${companion.chainId} !== ${SEPOLIA_SAFE_TEMPLATE_CHAIN_ID}`);
    }

    if (
        !manifest.ownershipGovernance.ownershipVerified ||
        !manifest.ownershipGovernance.expectedGovernanceAddress ||
        !manifest.ownershipGovernance.emergencyPauseGuardian ||
        manifest.ownershipGovernance.expectedGovernanceAddress.toLowerCase() !==
            (companion.expectedGovernanceAddress || '').toLowerCase() ||
        manifest.ownershipGovernance.emergencyPauseGuardian.toLowerCase() !==
            (companion.expectedEmergencyGuardian || '').toLowerCase()
    ) {
        throw new Error('UNVERIFIED_GOVERNANCE_PARITY: Core and companion manifests lack verified matching governance/guardian');
    }

    const requireBoundEvidence = input.requireBoundOnChainEvidence !== false;
    if (
        requireBoundEvidence ||
        input.onChainEvidence !== undefined ||
        input.companionOnChainEvidence !== undefined
    ) {
        const boundCheck = validateBoundOnChainManifestEvidence({
            manifest,
            onChainEvidence: input.onChainEvidence as any,
            expectedChainId: SEPOLIA_SAFE_TEMPLATE_CHAIN_ID,
            companionCircuitBreaker: companion,
            companionOnChainEvidence: input.companionOnChainEvidence as any,
            requireCompanionEvidence: true
        });
        if (!boundCheck.valid) {
            throw new Error(
                `UNVERIFIED_ONCHAIN_EVIDENCE: ${boundCheck.violations.map((v) => `[${v.code}] ${v.message}`).join('; ')}`
            );
        }
    }

    for (const [slot, rec] of Object.entries(manifest.contracts)) {
        if (!rec || rec.verificationStatus !== 'VERIFIED' || !rec.address) {
            throw new Error(`UNVERIFIED_CONTRACT_SLOT: contracts.${slot} is not VERIFIED with an address`);
        }
    }

    const config: ProtocolDeploymentConfig = {
        chainId: SEPOLIA_SAFE_TEMPLATE_CHAIN_ID,
        safeMultisigAddress: manifest.ownershipGovernance.expectedGovernanceAddress,
        deployerAddress: input.deployerAddress,
        emergencyGuardianAddress: manifest.ownershipGovernance.emergencyPauseGuardian,
        ...(manifest.requiredDependencies?.weth?.address
            ? { wethAddress: manifest.requiredDependencies.weth.address }
            : {}),
        permit2Address: manifest.requiredDependencies?.permit2?.address ?? null,
        contracts: {
            elisTreasury: manifest.contracts.treasury.address!,
            elisFeeController: manifest.contracts.feeController.address!,
            elisV1Factory: manifest.contracts.v1Factory.address!,
            elisV1Router: manifest.contracts.v1Router.address!,
            elisV2Factory: manifest.contracts.v2Factory.address!,
            elisV2Router: manifest.contracts.v2Router.address!,
            elisV3Factory: manifest.contracts.v3Factory.address!,
            elisV3Router: manifest.contracts.v3Router.address!,
            elisV3PositionManager: manifest.contracts.v3PositionManager.address!,
            elisUnifiedRouter: manifest.contracts.unifiedRouter.address!,
            elisCircuitBreaker: companion.address!,
            elisCrossChainRouter: manifest.contracts.crossChainRouter.address!
        }
    };
    return validateSepoliaProtocolDeploymentConfig(config);
}

export async function loadLiveVerifiedProtocolDeploymentConfig(options: {
    manifest: unknown;
    companionCircuitBreaker: unknown;
    deployerAddress: string;
    rpcReader: OnChainManifestReader & { getEmergencyGuardian?: (address: string) => Promise<string | null> };
}): Promise<ProtocolDeploymentConfig> {
    const manifestVal = validateTestnetDeploymentManifest(options.manifest);
    if (!manifestVal.valid) {
        throw new Error(
            `UNVERIFIED_MANIFEST_REJECTED: ${manifestVal.violations.map((v) => `[${v.code}] ${v.message}`).join('; ')}`
        );
    }
    const manifest = options.manifest as TestnetDeploymentManifest;
    const companion = options.companionCircuitBreaker as CompanionSecurityContractRecord;

    const hashFn = (hexBytes: string) => keccak256(hexBytes);
    const [onChainEvidence, companionOnChainEvidence] = await Promise.all([
        verifyManifestAgainstOnChainEvidence(manifest, options.rpcReader, hashFn),
        verifyCompanionContractOnChainEvidence(companion, options.rpcReader, hashFn)
    ]);

    return loadProtocolDeploymentConfigFromVerifiedManifests({
        manifest,
        companionCircuitBreaker: companion,
        deployerAddress: options.deployerAddress,
        onChainEvidence,
        companionOnChainEvidence,
        requireBoundOnChainEvidence: true
    });
}

export function defaultSafeBundleJournalPath(outDir: string): string {
    return path.join(outDir, '.safe-bundle-commit-journal.json');
}

function validateSafeBatchFileRaw(raw: string, expectedNameSubstring: string): void {
    const parsed = JSON.parse(raw) as Partial<SafeBatchFile>;
    if (
        !parsed ||
        parsed.executionStatus !== 'UNSIGNED_TEMPLATE' ||
        parsed.chainId !== String(SEPOLIA_SAFE_TEMPLATE_CHAIN_ID) ||
        !Array.isArray(parsed.transactions) ||
        parsed.transactions.length === 0 ||
        !parsed.meta?.name?.includes(expectedNameSubstring)
    ) {
        throw new Error(`INVALID_STAGED_SAFE_BATCH: Expected unsigned Safe batch (${expectedNameSubstring})`);
    }
}

function validateCastVerificationScriptRaw(raw: string): void {
    if (!raw.includes('#!/usr/bin/env bash') || !raw.includes('cast call')) {
        throw new Error('INVALID_STAGED_VERIFICATION_SCRIPT: verify_governance.sh missing expected verification commands');
    }
}

export function recoverSafeMultisigArtifactBundle(outDir: string): RecoveryResult {
    return recoverInterruptedFileBundlePersistence(defaultSafeBundleJournalPath(outDir), {
        validators: {
            phase1: (raw) => validateSafeBatchFileRaw(raw, 'Phase 1'),
            phase2: (raw) => validateSafeBatchFileRaw(raw, 'Phase 2'),
            verifyScript: validateCastVerificationScriptRaw
        }
    });
}

export function publishSafeMultisigArtifactBundleAtomic(options: {
    outDir: string;
    phase1Batch: SafeBatchFile;
    phase2Batch: SafeBatchFile;
    verificationCommands: string[];
    recoverPendingJournal?: boolean;
    onStage?: (stage: 'validate_and_stage' | 'write_backups_and_journal' | 'commit_entries' | 'verify_committed_bundle', key?: string) => void;
}): {
    txId: string;
    phase1Path: string;
    phase2Path: string;
    verificationPath: string;
    recovery: RecoveryResult | null;
} {
    const { outDir, phase1Batch, phase2Batch, verificationCommands } = options;
    if (phase1Batch.executionStatus !== 'UNSIGNED_TEMPLATE' || phase2Batch.executionStatus !== 'UNSIGNED_TEMPLATE') {
        throw new Error('SIGNED_SAFE_BATCH_PROHIBITED: Generator emits unsigned templates only');
    }

    const journalPath = defaultSafeBundleJournalPath(outDir);
    let recovery: RecoveryResult | null = null;
    if (options.recoverPendingJournal) {
        recovery = recoverSafeMultisigArtifactBundle(outDir);
    }

    const phase1Path = path.join(outDir, 'phase1_deployer_initiation_batch.json');
    const phase2Path = path.join(outDir, 'phase2_safe_acceptance_batch.json');
    const verificationPath = path.join(outDir, 'verify_governance.sh');

    const result = persistValidatedFileBundleAtomic({
        journalPath,
        onStage: options.onStage,
        entries: [
            {
                key: 'phase1',
                targetPath: phase1Path,
                content: JSON.stringify(phase1Batch, null, 2) + '\n',
                validateContent: (raw) => validateSafeBatchFileRaw(raw, 'Phase 1')
            },
            {
                key: 'phase2',
                targetPath: phase2Path,
                content: JSON.stringify(phase2Batch, null, 2) + '\n',
                validateContent: (raw) => validateSafeBatchFileRaw(raw, 'Phase 2')
            },
            {
                key: 'verifyScript',
                targetPath: verificationPath,
                content: verificationCommands.join('\n') + '\n',
                validateContent: validateCastVerificationScriptRaw
            }
        ]
    });

    return {
        txId: result.txId,
        phase1Path,
        phase2Path,
        verificationPath,
        recovery
    };
}

export function loadProtocolDeploymentConfigFromEnv(
    env: Record<string, string | undefined> = process.env
): ProtocolDeploymentConfig {
    const rawChainId = Number(env.SEPOLIA_CHAIN_ID ?? env.CHAIN_ID ?? SEPOLIA_SAFE_TEMPLATE_CHAIN_ID);
    const config: ProtocolDeploymentConfig = {
        chainId: rawChainId,
        safeMultisigAddress: env.GOVERNANCE_MULTISIG ?? '',
        deployerAddress: env.DEPLOYER_ADDRESS ?? '',
        emergencyGuardianAddress: env.EMERGENCY_GUARDIAN ?? '',
        contracts: {
            elisTreasury: env.ELIS_TREASURY_ADDRESS ?? '',
            elisFeeController: env.ELIS_FEE_CONTROLLER_ADDRESS ?? '',
            elisV1Factory: env.ELIS_V1_FACTORY_ADDRESS ?? '',
            elisV2Factory: env.ELIS_V2_FACTORY_ADDRESS ?? '',
            elisV3Factory: env.ELIS_V3_FACTORY_ADDRESS ?? '',
            elisUnifiedRouter: env.ELIS_UNIFIED_ROUTER_ADDRESS ?? '',
            elisCircuitBreaker: env.ELIS_CIRCUIT_BREAKER_ADDRESS ?? '',
            elisCrossChainRouter: env.ELIS_CROSS_CHAIN_ROUTER_ADDRESS ?? '',
            ...(env.ELIS_V1_ROUTER_ADDRESS ? { elisV1Router: env.ELIS_V1_ROUTER_ADDRESS } : {}),
            ...(env.ELIS_V2_ROUTER_ADDRESS ? { elisV2Router: env.ELIS_V2_ROUTER_ADDRESS } : {}),
            ...(env.ELIS_V3_ROUTER_ADDRESS ? { elisV3Router: env.ELIS_V3_ROUTER_ADDRESS } : {}),
            ...(env.ELIS_V3_POSITION_MANAGER_ADDRESS
                ? { elisV3PositionManager: env.ELIS_V3_POSITION_MANAGER_ADDRESS }
                : {})
        }
    };
    return validateSepoliaProtocolDeploymentConfig(config);
}

if (process.argv[1] && path.basename(process.argv[1]).includes('generate-safe-multisig-txs')) {
    (async () => {
        const outDir = path.resolve(process.cwd(), 'deployments', 'multisig');
        if (process.argv.includes('--recover')) {
            const rec = recoverSafeMultisigArtifactBundle(outDir);
            console.log(JSON.stringify(rec, null, 2));
            return;
        }

        const isDryRun = process.argv.includes('--dry-run');
        const useEnvFallback = process.argv.includes('--from-env');
        const recoverPendingJournal = process.argv.includes('--recover-pending');
        let validatedConfig: ProtocolDeploymentConfig;

        if (useEnvFallback) {
            validatedConfig = loadProtocolDeploymentConfigFromEnv(process.env);
        } else {
            const quorumEnv = resolveSepoliaQuorumEnvConfig(process.env);
            const quorumReader: ReadOnlyManifestReaderWithGuardian = buildDualProviderQuorumManifestReader({
                primaryRpcUrl: quorumEnv.primaryRpcUrl,
                secondaryRpcUrl: quorumEnv.secondaryRpcUrl,
                primaryOperator: quorumEnv.primaryOperator,
                secondaryOperator: quorumEnv.secondaryOperator
            });
            const manifestPath = path.resolve(process.cwd(), 'deployments', 'testnets', '11155111.manifest.json');
            const companionPath = path.resolve(process.cwd(), 'deployments', 'testnets', '11155111.circuit-breaker.json');
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            const companionCircuitBreaker = JSON.parse(fs.readFileSync(companionPath, 'utf8'));
            validatedConfig = await loadLiveVerifiedProtocolDeploymentConfig({
                manifest,
                companionCircuitBreaker,
                deployerAddress: process.env.DEPLOYER_ADDRESS ?? '',
                rpcReader: quorumReader
            });
        }

        const phase1Batch = generateDeployerInitiationBatch(validatedConfig);
        const phase2Batch = generateSafeMultisigAcceptanceBatch(validatedConfig);
        const verificationCommands = generateCastCliVerificationCommands(validatedConfig);

        if (isDryRun) {
            console.log(
                `[Safe Multisig Generator] DRY RUN VALIDATION PASSED for Sepolia (${validatedConfig.chainId}). Actions: ${
                    phase1Batch.transactions.length + phase2Batch.transactions.length
                }`
            );
        } else {
            if (!fs.existsSync(outDir)) {
                fs.mkdirSync(outDir, { recursive: true });
            }
            const published = publishSafeMultisigArtifactBundleAtomic({
                outDir,
                phase1Batch,
                phase2Batch,
                verificationCommands,
                recoverPendingJournal
            });
            console.log(`[Safe Multisig Generator] Generated Phase 1 Batch: ${published.phase1Path}`);
            console.log(`[Safe Multisig Generator] Generated Phase 2 Batch: ${published.phase2Path}`);
            console.log(`[Safe Multisig Generator] Generated Cast Verification Script: ${published.verificationPath}`);
        }
    })().catch((err: any) => {
        console.error(`[Safe Multisig Generator] FAILED: ${err?.message || err}`);
        process.exit(1);
    });
}
