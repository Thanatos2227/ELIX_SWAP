import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PERMIT2_CANONICAL_ADDRESS,
  PERMIT2_SUPPORTED_CHAINS,
  getPermit2Address,
  isPermit2Supported,
  validatePermit2ChainDependency,
  REQUIRED_ELIS_MANIFEST_CONTRACTS,
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  validateSepoliaDeploymentReadiness,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import {
  ELIS_TESTNET_CHAINS,
  ELIS_NETWORK_PROFILES,
  CURATED_TESTNET_NETWORK_INVENTORY
} from '../packages/chains/src';

const REPO_ROOT = path.resolve(__dirname, '..');

function countBraces(src: string): { opens: number; closes: number } {
  return {
    opens: (src.match(/\{/g) || []).length,
    closes: (src.match(/\}/g) || []).length
  };
}

describe('TASK 164Q-A — Sepolia Permit2 Deployment Dependency Correction', () => {
  it('1. Deploy.s.sol defaults optional PERMIT2_ADDRESS to address(0) and rejects malformed values without silent fallback', () => {
    const deploySol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'script', 'Deploy.s.sol'), 'utf8');
    const braces = countBraces(deploySol);
    assert.equal(braces.closes, braces.opens, 'Deploy.s.sol must have balanced braces');

    // No hardcoded canonical Permit2 default fallback
    assert.equal(
      deploySol.includes('vm.envOr("PERMIT2_ADDRESS", address(0x000000000022D473030F116dDEE9F6B43aC78BA3))'),
      false,
      'Deploy.s.sol must not default PERMIT2_ADDRESS to canonical mainnet address'
    );

    // Must use optional string env loader that defaults empty/unset to address(0) and strictly validates 0x + 40 hex chars
    assert.match(deploySol, /function _loadOptionalPermit2Address\(\) internal view returns \(address\)/);
    assert.match(deploySol, /vm\.envOr\("PERMIT2_ADDRESS",\s*string\(""\)\)/);
    assert.match(deploySol, /if \(rawBytes\.length == 0\)\s*\{\s*return address\(0\);/s);
    assert.match(deploySol, /rawBytes\.length == 42 && rawBytes\[0\] == "0" && rawBytes\[1\] == "x"/);
    assert.match(deploySol, /_isHexDigit\(rawBytes\[i\]\)/);
    assert.match(deploySol, /DeployElis: Malformed PERMIT2_ADDRESS/);
    assert.match(deploySol, /return vm\.parseAddress\(rawPermit2\);/);

    // Must allow address(0) while retaining runtime bytecode check whenever non-zero on non-31337 chains
    assert.equal(
      deploySol.includes('DeployElis: PERMIT2_ADDRESS cannot be zero address'),
      false,
      'Deploy.s.sol must allow address(0) when Permit2 is optional'
    );
    assert.match(
      deploySol,
      /if \(cfg\.permit2Address != address\(0\)\)\s*\{\s*require\(cfg\.permit2Address\.code\.length > 0,\s*"DeployElis: PERMIT2_ADDRESS has no runtime bytecode"\);/s
    );
  });

  it('2. Deploy.s.sol preserves WETH, Anvil, guardian, 12-contract scope, and ElisCrossChainRouter constructor ABI', () => {
    const deploySol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'script', 'Deploy.s.sol'), 'utf8');
    const crossChainSol = fs.readFileSync(
      path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'ElisCrossChainRouter.sol'),
      'utf8'
    );

    // Genuinely required WETH checks and Anvil/guardian protections stay intact
    assert.match(deploySol, /require\(cfg\.wethAddress != address\(0\), "DeployElis: WETH_ADDRESS cannot be zero address"\);/);
    assert.match(deploySol, /require\(cfg\.wethAddress\.code\.length > 0, "DeployElis: WETH_ADDRESS has no runtime bytecode"\);/);
    assert.match(deploySol, /require\(!_isStandardAnvilAddress\(derivedDeployer\), "DeployElis: ANVIL_DEPLOYER_PROHIBITED"\);/);
    assert.match(deploySol, /require\(!_isStandardAnvilAddress\(cfg\.governance\), "DeployElis: ANVIL_GOVERNANCE_PROHIBITED"\);/);
    assert.match(deploySol, /require\(!_isStandardAnvilAddress\(cfg\.emergencyGuardian\), "DeployElis: ANVIL_GUARDIAN_PROHIBITED"\);/);
    assert.match(deploySol, /require\(cfg\.governance != cfg\.emergencyGuardian, "DeployElis: DUPLICATE_GOVERNANCE_AND_GUARDIAN"\);/);

    // 12-contract deployment fields & ElisCrossChainRouter 5-arg constructor call preserved
    assert.equal(REQUIRED_ELIS_MANIFEST_CONTRACTS.length, 11);
    assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);
    assert.match(
      deploySol,
      /new ElisCrossChainRouter\(\s*cfg\.governance,\s*d\.treasuryAddr,\s*d\.feeControllerAddr,\s*d\.circuitBreakerAddr,\s*cfg\.permit2Address\s*\)/s
    );
    assert.match(
      crossChainSol,
      /constructor\(\s*address _owner,\s*address _treasury,\s*address _feeController,\s*address _circuitBreaker,\s*address _permit2\s*\)/s
    );
  });

  it('3. Deploy.t.sol includes balanced focused tests for optional zero, bytecode-verified non-zero, empty-code rejection, and malformed env', () => {
    const deployTestSol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'test', 'Deploy.t.sol'), 'utf8');
    const braces = countBraces(deployTestSol);
    assert.equal(braces.closes, braces.opens, 'Deploy.t.sol must have balanced braces');

    assert.match(deployTestSol, /test_6_OptionalPermit2DefaultsToZeroWhenUnconfiguredOnSepolia/);
    assert.match(deployTestSol, /test_7_NonZeroPermit2WithBytecodeAcceptedOnSupportedNonLocalChain/);
    assert.match(deployTestSol, /test_8_NonZeroPermit2WithoutBytecodeRejectedOnNonLocalChain/);
    assert.match(deployTestSol, /test_9_MalformedPermit2EnvRejectedWithoutSilentZeroFallback/);
    assert.match(deployTestSol, /test_10_RequiredWethStillFailsClosedWhenPermit2IsZero/);
  });

  it('4. Sepolia does not accidentally gain Permit2 runtime support and supported chains remain unchanged', () => {
    // Sepolia remains unsupported at runtime/manifest layer until independently verified
    assert.equal(isPermit2Supported(11155111), false);
    assert.equal(PERMIT2_SUPPORTED_CHAINS.has(11155111), false);
    assert.throws(() => getPermit2Address(11155111), (err: any) => err?.code === 'PERMIT2_UNAVAILABLE');
    assert.equal(validatePermit2ChainDependency(11155111, PERMIT2_CANONICAL_ADDRESS).supported, false);

    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.sepolia.supportedCapabilities.permit2, false);
    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.sepolia.eligibleForControlledTesting, false);
    assert.equal(ELIS_TESTNET_CHAINS.sepolia.capabilities.supportsPermit2, false);
    assert.equal(ELIS_TESTNET_CHAINS.sepolia.supportedStandards.includes('Permit2'), false);
    assert.equal(ELIS_NETWORK_PROFILES.sepolia.supportedTokenStandards.includes('Permit2'), false);

    // Existing supported mainnets retain canonical Permit2 resolution
    for (const mainnetId of [1, 10, 56, 137, 8453, 42161, 43114]) {
      assert.equal(isPermit2Supported(mainnetId), true);
      assert.equal(getPermit2Address(mainnetId), PERMIT2_CANONICAL_ADDRESS);
      assert.equal(validatePermit2ChainDependency(mainnetId, PERMIT2_CANONICAL_ADDRESS).supported, true);
    }

    // Checked-in Sepolia manifest remains NOT_DEPLOYED and fail-closed
    const sepoliaManifest = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'testnets', '11155111.manifest.json'), 'utf8')
    ) as TestnetDeploymentManifest;
    const readiness = validateSepoliaDeploymentReadiness({ manifest: sepoliaManifest });
    assert.equal(readiness.ready, false);
  });
});
