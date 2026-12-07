pragma solidity 0.8.24;

import "forge-std/Test.sol";
import "../script/Deploy.s.sol";
import "../src/treasury/interfaces/IElisTreasury.sol";
import "../src/treasury/interfaces/IElisFeeController.sol";

contract DeployElisHarness is DeployElis {
    function deployWithConfig(DeploymentConfig memory cfg) external returns (DeployedContracts memory d) {
        return _executeDeploymentWithConfig(cfg);
    }
}

contract DeployTest is Test {
    uint256 internal constant DEPLOYER_KEY = 0xA11CE;
    uint256 internal constant GOV_KEY = 0xB0B;
    address internal constant EMERGENCY_GUARDIAN = address(0x2000);
    address internal constant SAFE_MULTISIG = address(0x5AFE);
    address internal constant DUMMY_WETH = address(0xCAFE);
    address internal constant DUMMY_PERMIT2 = address(0x000000000022D473030F116dDEE9F6B43aC78BA3);

    DeployElisHarness internal harness;

    function setUp() public {
        harness = new DeployElisHarness();
    }

    function _baseConfig(
        uint256 deployerKey,
        uint256 govKey,
        bool bootstrapHandoff,
        address governance
    ) internal pure returns (DeployElis.DeploymentConfig memory cfg) {
        cfg = DeployElis.DeploymentConfig({
            deployerPrivateKey: deployerKey,
            deployer: vm.addr(deployerKey),
            governancePrivateKey: govKey,
            bootstrapGovernanceHandoff: bootstrapHandoff,
            governance: governance,
            emergencyGuardian: EMERGENCY_GUARDIAN,
            wethAddress: DUMMY_WETH,
            permit2Address: DUMMY_PERMIT2
        });
    }

    function test_1_DeployerEqualsGovernance() public {
        address deployerAddr = vm.addr(DEPLOYER_KEY);
        DeployElis.DeploymentConfig memory cfg = _baseConfig(DEPLOYER_KEY, 0, false, deployerAddr);

        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);

        ElisTreasury tres = ElisTreasury(payable(d.treasuryAddr));
        ElisFeeController fc = ElisFeeController(d.feeControllerAddr);

        assertEq(tres.governance(), deployerAddr);
        assertEq(tres.pendingGovernance(), address(0));
        assertTrue(tres.isAuthorizedCollector(d.unifiedRouterAddr));
        assertTrue(tres.isAuthorizedCollector(d.crossChainRouterAddr));

        assertEq(fc.governance(), deployerAddr);
        assertEq(fc.pendingGovernance(), address(0));
        assertTrue(fc.isFeeCollector(d.unifiedRouterAddr));
        assertTrue(fc.isFeeCollector(d.crossChainRouterAddr));
    }

    function test_2a_DeployerDiffersFromGovernance_WithGovernanceKey() public {
        address govAddr = vm.addr(GOV_KEY);
        DeployElis.DeploymentConfig memory cfg = _baseConfig(DEPLOYER_KEY, GOV_KEY, false, govAddr);

        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);

        ElisTreasury tres = ElisTreasury(payable(d.treasuryAddr));
        ElisFeeController fc = ElisFeeController(d.feeControllerAddr);

        assertEq(tres.governance(), govAddr);
        assertEq(tres.pendingGovernance(), address(0));
        assertTrue(tres.isAuthorizedCollector(d.unifiedRouterAddr));
        assertTrue(tres.isAuthorizedCollector(d.crossChainRouterAddr));

        assertEq(fc.governance(), govAddr);
        assertEq(fc.pendingGovernance(), address(0));
        assertTrue(fc.isFeeCollector(d.unifiedRouterAddr));
        assertTrue(fc.isFeeCollector(d.crossChainRouterAddr));
    }

    function test_2b_DeployerDiffersFromGovernance_ExplicitBootstrapHandoff() public {
        address deployerAddr = vm.addr(DEPLOYER_KEY);
        DeployElis.DeploymentConfig memory cfg = _baseConfig(DEPLOYER_KEY, 0, true, SAFE_MULTISIG);

        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);

        ElisTreasury tres = ElisTreasury(payable(d.treasuryAddr));
        ElisFeeController fc = ElisFeeController(d.feeControllerAddr);

        // Two-step contracts retain temporary deployer governance until multisig accepts
        assertEq(tres.governance(), deployerAddr);
        assertEq(tres.pendingGovernance(), SAFE_MULTISIG);
        assertEq(fc.governance(), deployerAddr);
        assertEq(fc.pendingGovernance(), SAFE_MULTISIG);

        // Authorizations were explicitly wired before handoff completion
        assertTrue(tres.isAuthorizedCollector(d.unifiedRouterAddr));
        assertTrue(tres.isAuthorizedCollector(d.crossChainRouterAddr));
        assertTrue(fc.isFeeCollector(d.unifiedRouterAddr));
        assertTrue(fc.isFeeCollector(d.crossChainRouterAddr));

        // Immutable governance/owner contracts target final governance immediately
        assertEq(ElisCircuitBreaker(d.circuitBreakerAddr).governance(), SAFE_MULTISIG);
        assertEq(ElisRouter(payable(d.unifiedRouterAddr)).governance(), SAFE_MULTISIG);
        assertEq(ElisCrossChainRouter(payable(d.crossChainRouterAddr)).owner(), SAFE_MULTISIG);
    }

    function test_3_GovernanceHandoffAcceptsAndRevokesDeployer() public {
        address deployerAddr = vm.addr(DEPLOYER_KEY);
        DeployElis.DeploymentConfig memory cfg = _baseConfig(DEPLOYER_KEY, 0, true, SAFE_MULTISIG);

        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);
        ElisTreasury tres = ElisTreasury(payable(d.treasuryAddr));
        ElisFeeController fc = ElisFeeController(d.feeControllerAddr);

        vm.startPrank(SAFE_MULTISIG);
        tres.acceptGovernance();
        fc.acceptGovernance();
        vm.stopPrank();

        assertEq(tres.governance(), SAFE_MULTISIG);
        assertEq(tres.pendingGovernance(), address(0));
        assertEq(fc.governance(), SAFE_MULTISIG);
        assertEq(fc.pendingGovernance(), address(0));

        // Deployer can no longer modify authorizations after multisig acceptance
        vm.startPrank(deployerAddr);
        vm.expectRevert(IElisTreasury.OnlyGovernance.selector);
        tres.setFeeCollector(address(0x9999), true);
        vm.expectRevert(IElisFeeController.OnlyGovernance.selector);
        fc.setFeeCollector(address(0x9999), true);
        vm.stopPrank();
    }

    function test_4_UnauthorizedAuthorizationAttemptReverts() public {
        address attacker = address(0xBAD);
        DeployElis.DeploymentConfig memory cfg = _baseConfig(DEPLOYER_KEY, 0, true, SAFE_MULTISIG);
        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);

        ElisTreasury tres = ElisTreasury(payable(d.treasuryAddr));
        ElisFeeController fc = ElisFeeController(d.feeControllerAddr);

        vm.startPrank(attacker);
        vm.expectRevert(IElisTreasury.OnlyGovernance.selector);
        tres.setFeeCollector(address(0x7777), true);
        vm.expectRevert(IElisFeeController.OnlyGovernance.selector);
        fc.setFeeCollector(address(0x7777), true);
        vm.stopPrank();
    }

    function test_5_DeploymentFailsWhenRequiredAuthorityUnavailable() public {
        DeployElis.DeploymentConfig memory missingAuthorityCfg = _baseConfig(DEPLOYER_KEY, 0, false, SAFE_MULTISIG);
        vm.expectRevert(
            "DeployElis: Governance authority unavailable for post-deploy wiring (set GOVERNANCE_PRIVATE_KEY or BOOTSTRAP_GOVERNANCE_HANDOFF=true)"
        );
        harness.deployWithConfig(missingAuthorityCfg);

        DeployElis.DeploymentConfig memory mismatchedKeyCfg = _baseConfig(DEPLOYER_KEY, GOV_KEY, false, SAFE_MULTISIG);
        vm.expectRevert("DeployElis: GOVERNANCE_PRIVATE_KEY mismatches GOVERNANCE_MULTISIG");
        harness.deployWithConfig(mismatchedKeyCfg);
    }
}
