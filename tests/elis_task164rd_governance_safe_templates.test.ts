import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getAddress, Interface, ZeroAddress } from 'ethers';
import {
  ELIS_FEE_CONTROLLER_ABI,
  ELIS_TREASURY_ABI,
  TurnkeySigningNotAuthorizedError
} from '../packages/contracts/src';
import {
  CURATED_TESTNET_NETWORK_INVENTORY
} from '../packages/chains/src';
import {
  generateCastCliVerificationCommands,
  generateDeployerInitiationBatch,
  generateSafeMultisigAcceptanceBatch,
  loadProtocolDeploymentConfigFromEnv,
  SEPOLIA_SAFE_TEMPLATE_CHAIN_ID,
  validateSepoliaProtocolDeploymentConfig,
  type ProtocolDeploymentConfig
} from '../scripts/generate-safe-multisig-txs';

const REPO_ROOT = path.resolve(__dirname, '..');

function makeValidSepoliaConfig(): ProtocolDeploymentConfig {
  return {
    chainId: SEPOLIA_SAFE_TEMPLATE_CHAIN_ID,
    safeMultisigAddress: getAddress('0xa100000000000000000000000000000000000001'),
    deployerAddress: getAddress('0xa100000000000000000000000000000000000002'),
    emergencyGuardianAddress: getAddress('0xa100000000000000000000000000000000000003'),
    contracts: {
      elisTreasury: getAddress('0xa100000000000000000000000000000000000011'),
      elisFeeController: getAddress('0xa100000000000000000000000000000000000012'),
      elisV1Factory: getAddress('0xa100000000000000000000000000000000000013'),
      elisV1Router: getAddress('0xa100000000000000000000000000000000000014'),
      elisV2Factory: getAddress('0xa100000000000000000000000000000000000015'),
      elisV2Router: getAddress('0xa100000000000000000000000000000000000016'),
      elisV3Factory: getAddress('0xa100000000000000000000000000000000000017'),
      elisV3Router: getAddress('0xa100000000000000000000000000000000000018'),
      elisV3PositionManager: getAddress('0xa100000000000000000000000000000000000019'),
      elisUnifiedRouter: getAddress('0xa10000000000000000000000000000000000001a'),
      elisCircuitBreaker: getAddress('0xa10000000000000000000000000000000000001b'),
      elisCrossChainRouter: getAddress('0xa10000000000000000000000000000000000001c')
    }
  };
}

describe('TASK 164R-D — Sepolia Governance Safe Template Reconstruction', () => {
  it('1 & 2. Enforces Sepolia chain ID (11155111) and rejects Mainnet / non-Sepolia chain IDs', () => {
    const valid = makeValidSepoliaConfig();
    assert.equal(validateSepoliaProtocolDeploymentConfig(valid).chainId, 11155111);

    for (const badChainId of [1, 10, 56, 137, 8453, 42161, 43114]) {
      const cfg = { ...valid, chainId: badChainId };
      assert.throws(() => generateDeployerInitiationBatch(cfg), /MAINNET_CHAIN_FORBIDDEN/);
      assert.throws(() => generateSafeMultisigAcceptanceBatch(cfg), /MAINNET_CHAIN_FORBIDDEN/);
    }

    for (const nonSepoliaId of [0, 31337, 421614, 84532]) {
      const cfg = { ...valid, chainId: nonSepoliaId };
      assert.throws(() => validateSepoliaProtocolDeploymentConfig(cfg), /UNSUPPORTED_SAFE_TEMPLATE_CHAIN_ID/);
    }
  });

  it('3 & 4. Rejects placeholder, Anvil, malformed, unresolved-token, duplicate, and zero addresses', () => {
    const valid = makeValidSepoliaConfig();

    // Zero address rejection
    assert.throws(
      () => validateSepoliaProtocolDeploymentConfig({ ...valid, safeMultisigAddress: ZeroAddress }),
      /ZERO_ADDRESS_FORBIDDEN/
    );
    assert.throws(
      () =>
        validateSepoliaProtocolDeploymentConfig({
          ...valid,
          contracts: { ...valid.contracts, elisTreasury: ZeroAddress }
        }),
      /ZERO_ADDRESS_FORBIDDEN/
    );

    // Anvil #3 and #4 rejection
    assert.throws(
      () =>
        validateSepoliaProtocolDeploymentConfig({
          ...valid,
          deployerAddress: '0x90F79bf6EB2c4f870365E785982E1f101E93b906'
        }),
      /ANVIL_ADDRESS_PROHIBITED/
    );
    assert.throws(
      () =>
        validateSepoliaProtocolDeploymentConfig({
          ...valid,
          emergencyGuardianAddress: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65'
        }),
      /ANVIL_ADDRESS_PROHIBITED/
    );

    // Synthetic placeholder rejection (e.g. legacy 0x742d35... and 0x1111...)
    assert.throws(
      () =>
        validateSepoliaProtocolDeploymentConfig({
          ...valid,
          safeMultisigAddress: '0x742d35Cc6634C0532925a3b844Bc454e4438f44e'
        }),
      /PLACEHOLDER_ADDRESS_PROHIBITED/
    );
    assert.throws(
      () =>
        validateSepoliaProtocolDeploymentConfig({
          ...valid,
          contracts: { ...valid.contracts, elisTreasury: '0x' + '1'.repeat(40) }
        }),
      /PLACEHOLDER_ADDRESS_PROHIBITED/
    );

    // Unresolved template token rejection & duplicate governance/guardian rejection
    assert.throws(
      () =>
        validateSepoliaProtocolDeploymentConfig({
          ...valid,
          safeMultisigAddress: '<EXTERNAL_SEPOLIA_GOVERNANCE_MULTISIG>'
        }),
      /UNRESOLVED_TEMPLATE_PLACEHOLDER/
    );
    assert.throws(
      () =>
        validateSepoliaProtocolDeploymentConfig({
          ...valid,
          emergencyGuardianAddress: valid.safeMultisigAddress
        }),
      /DUPLICATE_GOVERNANCE_AND_GUARDIAN/
    );
    assert.throws(() => loadProtocolDeploymentConfigFromEnv({}), /MISSING_ADDRESS/);
  });

  it('5, 6, 7 & 10. Retains only ABI-confirmed two-step calls with ABI selectors & unsigned metadata', () => {
    const valid = makeValidSepoliaConfig();
    const treasuryIface = new Interface(ELIS_TREASURY_ABI);
    const fcIface = new Interface(ELIS_FEE_CONTROLLER_ABI);

    const p1 = generateDeployerInitiationBatch(valid);
    const p2 = generateSafeMultisigAcceptanceBatch(valid);

    assert.equal(p1.chainId, '11155111');
    assert.equal(p2.chainId, '11155111');
    assert.equal(p1.transactions.length, 2);
    assert.equal(p2.transactions.length, 2);

    // Exact targets: only ElisTreasury and ElisFeeController
    assert.deepEqual(
      p1.transactions.map((tx) => tx.to),
      [valid.contracts.elisTreasury, valid.contracts.elisFeeController]
    );
    assert.deepEqual(
      p2.transactions.map((tx) => tx.to),
      [valid.contracts.elisTreasury, valid.contracts.elisFeeController]
    );

    // Exact ABI-derived selectors & calldata
    const transferSelector = treasuryIface.getFunction('transferGovernance')!.selector;
    const acceptSelector = fcIface.getFunction('acceptGovernance')!.selector;
    assert.equal(transferSelector, '0xd38bfff4');
    assert.equal(acceptSelector, '0x238efcbc');

    assert.equal(p1.transactions[0].selector, transferSelector);
    assert.equal(p1.transactions[0].data, treasuryIface.encodeFunctionData('transferGovernance', [valid.safeMultisigAddress]));
    assert.equal(p1.transactions[1].selector, transferSelector);
    assert.equal(p1.transactions[1].data, fcIface.encodeFunctionData('transferGovernance', [valid.safeMultisigAddress]));

    assert.equal(p2.transactions[0].selector, acceptSelector);
    assert.equal(p2.transactions[0].data, '0x238efcbc');
    assert.equal(p2.transactions[1].selector, acceptSelector);
    assert.equal(p2.transactions[1].data, '0x238efcbc');

    // No nonexistent / constructor-bound / immutable calls (ElisV2Factory.setFeeToSetter, ElisRouter transfer/accept, updateGuardian)
    for (const batch of [p1, p2]) {
      const serialized = JSON.stringify(batch);
      assert.equal(serialized.includes('setFeeToSetter'), false);
      assert.equal(serialized.includes('updateGuardian'), false);
      assert.equal(serialized.includes('setOwner'), false);
      assert.equal(serialized.includes(valid.contracts.elisV2Factory), false);
      assert.equal(serialized.includes(valid.contracts.elisUnifiedRouter), false);
      assert.equal(serialized.includes(valid.contracts.elisCircuitBreaker), false);

      // Cannot be mistaken for signed or executed batch
      assert.equal(batch.executionStatus, 'UNSIGNED_TEMPLATE');
      assert.equal(batch.meta.executionStatus, 'UNSIGNED_TEMPLATE');
      assert.equal(batch.meta.unsigned, true);
      assert.equal(batch.meta.checksum, '');
      assert.equal('signatures' in (batch as any), false);
      assert.equal('safeTxHash' in (batch as any), false);
      assert.equal('executed' in (batch as any), false);
    }
  });

  it('8 & 9. Checked-in multisig templates & verify_governance.sh match Sepolia 12-contract ABIs without fake identities', () => {
    const p1Json = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'multisig', 'phase1_deployer_initiation_batch.json'), 'utf8')
    );
    const p2Json = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'multisig', 'phase2_safe_acceptance_batch.json'), 'utf8')
    );
    const verifySh = fs.readFileSync(path.join(REPO_ROOT, 'deployments', 'multisig', 'verify_governance.sh'), 'utf8');

    assert.equal(p1Json.chainId, '11155111');
    assert.equal(p2Json.chainId, '11155111');
    assert.equal(p1Json.executionStatus, 'UNCONFIGURED_TEMPLATE_NOT_EXECUTABLE');
    assert.equal(p2Json.executionStatus, 'UNCONFIGURED_TEMPLATE_NOT_EXECUTABLE');
    assert.equal(p1Json.transactions.length, 2);
    assert.equal(p2Json.transactions.length, 2);
    assert.equal(p2Json.transactions[0].data, '0x238efcbc');
    assert.equal(p2Json.transactions[1].data, '0x238efcbc');

    for (const raw of [JSON.stringify(p1Json), JSON.stringify(p2Json), verifySh]) {
      assert.equal(raw.includes('setFeeToSetter'), false, 'Broken setFeeToSetter reference must be removed from templates/scripts');
      assert.equal(raw.includes('updateGuardian'), false);
      assert.equal(raw.includes('0x90F79bf6EB2c4f870365E785982E1f101E93b906'), false);
      assert.equal(raw.includes('0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65'), false);
      assert.equal(raw.includes('0x742d35Cc6634C0532925a3b844Bc454e4438f44e'), false);
      assert.equal(raw.includes('0x1111111111111111111111111111111111111111'), false);
    }

    // verify_governance.sh verifies chainId=11155111 and all 12 contracts' getters including emergencyGuardian & V2Factory.governance
    assert.match(verifySh, /CHAIN_ID="\$\(cast chain-id/);
    assert.match(verifySh, /!= "11155111"/);
    for (const check of [
      'ElisTreasury.governance',
      'ElisTreasury.pendingGovernance',
      'ElisCircuitBreaker.governance',
      'ElisCircuitBreaker.emergencyGuardian',
      'ElisFeeController.governance',
      'ElisFeeController.pendingGovernance',
      'ElisFeeController.treasury',
      'ElisV1Factory.feeToSetter',
      'ElisV1Factory.feeTo',
      'ElisV1Router.factory',
      'ElisV2Factory.governance',
      'ElisV2Router.factory',
      'ElisV3Factory.owner',
      'ElisV3Router.factory',
      'ElisV3PositionManager.factory',
      'ElisRouter.governance',
      'ElisCrossChainRouter.owner',
      'ElisCrossChainRouter.permit2'
    ]) {
      assert.ok(verifySh.includes(check), `verify_governance.sh missing verification for ${check}`);
    }

    // Generator verification commands cover the exact getters & contracts as well
    const cliCmds = generateCastCliVerificationCommands(makeValidSepoliaConfig()).join('\n');
    assert.match(cliCmds, /cast chain-id/);
    assert.match(cliCmds, /"emergencyGuardian\(\)\(address\)"/);
    assert.match(cliCmds, /"governance\(\)\(address\)"/);
    assert.match(cliCmds, /"owner\(\)\(address\)"/);
    assert.match(cliCmds, /"feeToSetter\(\)\(address\)"/);
    assert.equal(cliCmds.includes('ElisV2Factory FeeToSetter'), false);

    // Safety posture unchanged
    const err = new TurnkeySigningNotAuthorizedError(['SEPOLIA_SAFE_TEMPLATE_PREPARATION_ONLY'], 'EVM');
    assert.equal(err.code, 'TURNKEY_SIGNING_NOT_AUTHORIZED');
    assert.equal(CURATED_TESTNET_NETWORK_INVENTORY.sepolia.eligibleForControlledTesting, false);
  });
});
