import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEPLOY_SCRIPT_TOTAL_CONTRACTS,
  REQUIRED_ELIS_MANIFEST_CONTRACTS,
  TurnkeySigningNotAuthorizedError,
  validateSepoliaDeploymentReadiness,
  type TestnetDeploymentManifest
} from '../packages/contracts/src';
import {
  CURATED_TESTNET_NETWORK_INVENTORY,
  ELIS_TESTNET_CHAINS
} from '../packages/chains/src';

const REPO_ROOT = path.resolve(__dirname, '..');

function countBraces(src: string): { opens: number; closes: number } {
  return {
    opens: (src.match(/\{/g) || []).length,
    closes: (src.match(/\}/g) || []).length
  };
}

describe('TASK 164R-C — Deployment Chain Allowlist & Post-Deployment Hardening', () => {
  it('1. Deploy.s.sol enforces fixed Sepolia (11155111) + Anvil (31337) allowlist before DEPLOYER_PRIVATE_KEY resolution', () => {
    const deploySol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'script', 'Deploy.s.sol'), 'utf8');
    const braces = countBraces(deploySol);
    assert.equal(braces.closes, braces.opens, 'Deploy.s.sol must have balanced braces');

    assert.match(deploySol, /uint256 public constant ANVIL_CHAIN_ID = 31337;/);
    assert.match(deploySol, /uint256 public constant SEPOLIA_CHAIN_ID = 11155111;/);
    assert.match(
      deploySol,
      /return chainId == SEPOLIA_CHAIN_ID \|\| chainId == ANVIL_CHAIN_ID;/
    );
    assert.match(deploySol, /DeployElis: UNSUPPORTED_DEPLOYMENT_CHAIN \(chainId=/);

    // Must not allow configurable env override for deployment chain policy
    assert.equal(
      /vm\.env\w*\(\s*"[^"]*CHAIN_ID[^"]*"/.test(deploySol),
      false,
      'Deploy.s.sol must not permit an env var override for the deployment chain allowlist'
    );

    // _loadConfig must invoke _validateSupportedDeploymentChain before vm.envUint("DEPLOYER_PRIVATE_KEY")
    const loadConfigBody = deploySol.slice(deploySol.indexOf('function _loadConfig()'));
    const chainCheckIdx = loadConfigBody.indexOf('_validateSupportedDeploymentChain(block.chainid);');
    const deployerKeyIdx = loadConfigBody.indexOf('vm.envUint("DEPLOYER_PRIVATE_KEY")');
    assert.ok(chainCheckIdx > 0 && deployerKeyIdx > chainCheckIdx);

    // _validateConfig must also invoke _validateSupportedDeploymentChain first
    const validateConfigBody = deploySol.slice(deploySol.indexOf('function _validateConfig('));
    const validateChainIdx = validateConfigBody.indexOf('_validateSupportedDeploymentChain(block.chainid);');
    const validateBroadcastBranchIdx = validateConfigBody.indexOf('if (block.chainid != ANVIL_CHAIN_ID)');
    assert.ok(validateChainIdx > 0 && validateBroadcastBranchIdx > validateChainIdx);
  });

  it('2. Deploy.s.sol _verifyPostDeploymentState asserts all 12 contracts and zero-address guards against real contract ABIs', () => {
    const deploySol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'script', 'Deploy.s.sol'), 'utf8');
    const verifyBody = deploySol.slice(deploySol.indexOf('function _verifyPostDeploymentState('));

    assert.equal(REQUIRED_ELIS_MANIFEST_CONTRACTS.length, 11);
    assert.equal(DEPLOY_SCRIPT_TOTAL_CONTRACTS, 12);

    // Explicit non-zero critical config guards
    for (const guardMsg of [
      'DeployElis: Zero deployer in verification',
      'DeployElis: Zero governance in verification',
      'DeployElis: Zero emergencyGuardian in verification',
      'DeployElis: Zero wethAddress in verification'
    ]) {
      assert.ok(verifyBody.includes(guardMsg), `Missing verification zero-guard: ${guardMsg}`);
    }

    // All 4 previously omitted Task 164R-B checks plus router/treasury/feeController checks
    const requiredAssertions = [
      'cb.emergencyGuardian() == cfg.emergencyGuardian',
      'v1Factory.feeToSetter() == cfg.governance',
      'v1Factory.feeTo() == d.treasuryAddr',
      'v1Router.factory() == d.v1FactoryAddr',
      'v1Router.WETH() == cfg.wethAddress',
      'v2Factory.governance() == cfg.governance',
      'v2Factory.feeController() == d.feeControllerAddr',
      'v2Factory.treasury() == d.treasuryAddr',
      'v2Router.factory() == d.v2FactoryAddr',
      'v2Router.WETH() == cfg.wethAddress',
      'v3Factory.owner() == cfg.governance',
      'v3Router.factory() == d.v3FactoryAddr',
      'v3Router.WETH9() == cfg.wethAddress',
      'v3Pm.factory() == d.v3FactoryAddr',
      'v3Pm.WETH9() == cfg.wethAddress',
      'unifiedRouter.governance() == cfg.governance',
      'crossRouter.owner() == cfg.governance',
      'fc.treasury() == d.treasuryAddr'
    ];
    for (const expr of requiredAssertions) {
      assert.ok(verifyBody.includes(expr), `Missing post-deployment assertion: ${expr}`);
    }

    // Verify getters exist verbatim in actual Solidity source contracts
    const cbSol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'ElisCircuitBreaker.sol'), 'utf8');
    const v1Sol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'v1', 'ElisV1Factory.sol'), 'utf8');
    const v2Sol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'v2', 'ElisV2Factory.sol'), 'utf8');
    const v3Sol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'v3', 'ElisV3Factory.sol'), 'utf8');
    assert.match(cbSol, /address public emergencyGuardian;/);
    assert.match(v1Sol, /address public feeToSetter;/);
    assert.match(v2Sol, /address public governance;/);
    assert.match(v3Sol, /address public owner;/);
  });

  it('3. Deploy.t.sol includes balanced Phase 4 chain-restriction and 12-contract verification tests without live Mainnet allowlist', () => {
    const deployTestSol = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'test', 'Deploy.t.sol'), 'utf8');
    const braces = countBraces(deployTestSol);
    assert.equal(braces.closes, braces.opens, 'Deploy.t.sol must have balanced braces');

    assert.equal(deployTestSol.includes('vm.chainId(1);'), false, 'Non-rejection test must not deploy on Mainnet 1');
    assert.match(deployTestSol, /test_11_DeploymentChainAllowlistAcceptsSepoliaAndAnvilOnly/);
    assert.match(deployTestSol, /test_12_All12DeploymentTargetsVerifiedOnSepoliaAndAnvil/);
    assert.match(deployTestSol, /test_13_PostDeploymentVerificationFailsOnGuardianAndFactoryRoleMismatch/);
    assert.match(deployTestSol, /test_14_PostDeploymentVerificationFailsOnZeroCriticalAddresses/);
  });

  it('4. DEPLOYER_PRIVATE_KEY remains isolated from TypeScript production tooling and Turnkey lock stays fail-closed', () => {
    const scriptFiles = fs.readdirSync(path.join(REPO_ROOT, 'scripts')).filter((f) => f.endsWith('.ts'));
    for (const file of scriptFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, 'scripts', file), 'utf8');
      assert.equal(
        content.includes('DEPLOYER_PRIVATE_KEY'),
        false,
        `Production/CLI script ${file} must not consume Foundry DEPLOYER_PRIVATE_KEY`
      );
    }

    const err = new TurnkeySigningNotAuthorizedError(['CEL_POLICY_MISSING'], 'EVM');
    assert.equal(err.code, 'TURNKEY_SIGNING_NOT_AUTHORIZED');

    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.sepolia.eligibleForControlledTesting, false);
    assert.equal(ELIS_TESTNET_CHAINS.sepolia.chainId, 11155111);

    const sepoliaManifest = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'testnets', '11155111.manifest.json'), 'utf8')
    ) as TestnetDeploymentManifest;
    const readiness = validateSepoliaDeploymentReadiness({ manifest: sepoliaManifest });
    assert.equal(readiness.ready, false);
  });
});
