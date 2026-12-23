pragma solidity 0.8.24;

import "forge-std/Test.sol";
import "../script/Deploy.s.sol";
import "../src/treasury/interfaces/IElisTreasury.sol";
import "../src/treasury/interfaces/IElisFeeController.sol";

contract DeployElisHarness is DeployElis {
    function deployWithConfig(DeploymentConfig memory cfg) external returns (DeployedContracts memory d) {
        return _executeDeploymentWithConfig(cfg);
    }

    function loadConfigFromEnv() external view returns (DeploymentConfig memory cfg) {
        return _loadConfig();
    }

    function validateConfig(DeploymentConfig memory cfg) external view {
        _validateConfig(cfg);
    }

    function parseOptionalPermit2Address(string memory rawPermit2) external pure returns (address) {
        return _parseOptionalPermit2Address(rawPermit2);
    }

    function validateSupportedDeploymentChain(uint256 chainId) external pure {
        _validateSupportedDeploymentChain(chainId);
    }

    function verifyPostDeploymentState(
        DeploymentConfig memory cfg,
        DeployedContracts memory d,
        bool usedBootstrapHandoff
    ) external view {
        _verifyPostDeploymentState(cfg, d, usedBootstrapHandoff);
    }
}

contract DeployTest is Test {
    uint256 internal constant DEPLOYER_KEY = 0xA11CE;
    uint256 internal constant GOV_KEY = 0xB0B;
    uint256 internal constant NON_ANVIL_DEPLOYER_KEY = 0x11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff;
    address internal constant NON_ANVIL_GOV = address(0xa100000000000000000000000000000000000001);
    address internal constant EMERGENCY_GUARDIAN = address(0x2000);
    address internal constant NON_ANVIL_GUARDIAN = address(0xa100000000000000000000000000000000000002);
    address internal constant SAFE_MULTISIG = address(0x5AFE);
    address internal constant DUMMY_WETH = address(0xCAFE);
    address internal constant NON_ANVIL_WETH = address(0xa100000000000000000000000000000000000003);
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
            deployCustomV3: false,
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

    function _setBaseEnv(string memory permit2Value) internal {
        vm.setEnv(
            "DEPLOYER_PRIVATE_KEY",
            "0x11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff"
        );
        vm.setEnv("GOVERNANCE_MULTISIG", "0xa100000000000000000000000000000000000001");
        vm.setEnv("EMERGENCY_GUARDIAN", "0xa100000000000000000000000000000000000002");
        vm.setEnv("WETH_ADDRESS", "0xa100000000000000000000000000000000000003");
        vm.setEnv("GOVERNANCE_PRIVATE_KEY", "0");
        vm.setEnv("BOOTSTRAP_GOVERNANCE_HANDOFF", "true");
        vm.setEnv("PERMIT2_ADDRESS", permit2Value);
    }

    function _nonLocalConfig(address permit2Addr) internal pure returns (DeployElis.DeploymentConfig memory cfg) {
        cfg = DeployElis.DeploymentConfig({
            deployerPrivateKey: NON_ANVIL_DEPLOYER_KEY,
            deployer: vm.addr(NON_ANVIL_DEPLOYER_KEY),
            governancePrivateKey: 0,
            bootstrapGovernanceHandoff: true,
            deployCustomV3: false,
            governance: NON_ANVIL_GOV,
            emergencyGuardian: NON_ANVIL_GUARDIAN,
            wethAddress: NON_ANVIL_WETH,
            permit2Address: permit2Addr
        });
    }

    /// @dev Only this test mutates process-wide PERMIT2_ADDRESS env vars so parallel `forge test` execution cannot race.
    function test_6_OptionalPermit2DefaultsToZeroWhenUnconfiguredOnSepolia() public {
        vm.chainId(11155111);
        vm.etch(NON_ANVIL_WETH, hex"00");

        // 1. Empty/unset env resolves to address(0) and deploys all 12 contracts cleanly on Sepolia
        _setBaseEnv("");
        DeployElis.DeploymentConfig memory cfg = harness.loadConfigFromEnv();
        assertEq(cfg.permit2Address, address(0));

        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);
        assertEq(address(ElisCrossChainRouter(payable(d.crossChainRouterAddr)).permit2()), address(0));

        // 2. Explicit canonical non-zero env value parses deterministically
        _setBaseEnv("0x000000000022D473030F116dDEE9F6B43aC78BA3");
        DeployElis.DeploymentConfig memory nonZeroCfg = harness.loadConfigFromEnv();
        assertEq(nonZeroCfg.permit2Address, DUMMY_PERMIT2);

        // 3. Explicit zero env value parses cleanly as address(0)
        _setBaseEnv(vm.toString(address(0)));
        DeployElis.DeploymentConfig memory explicitZeroCfg = harness.loadConfigFromEnv();
        assertEq(explicitZeroCfg.permit2Address, address(0));

        // 4. Malformed non-empty env values revert strictly without silent fallback to address(0)
        // (Note: Foundry vm.setEnv/vm.envOr normalizes whitespace-only " " to "" before Solidity executes;
        // raw whitespace rejection at the Solidity parser boundary is verified in test_9.)
        string[5] memory invalidEnvValues = [
            "not-an-address",
            "0x1234",
            "0xZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ",
            "0X000000000022D473030F116dDEE9F6B43aC78BA3",
            "0x000000000022D473030F116dDEE9F6B43aC78BA3_extra"
        ];
        for (uint256 i = 0; i < invalidEnvValues.length; i++) {
            _setBaseEnv(invalidEnvValues[i]);
            vm.expectRevert("DeployElis: Malformed PERMIT2_ADDRESS");
            harness.loadConfigFromEnv();
        }
        _setBaseEnv("");
    }

    function test_7_NonZeroPermit2WithBytecodeAcceptedOnSupportedNonLocalChain() public {
        vm.chainId(11155111);
        vm.etch(NON_ANVIL_WETH, hex"00");
        vm.etch(DUMMY_PERMIT2, hex"00");

        DeployElis.DeploymentConfig memory cfg = _nonLocalConfig(DUMMY_PERMIT2);
        harness.validateConfig(cfg);

        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);
        assertEq(address(ElisCrossChainRouter(payable(d.crossChainRouterAddr)).permit2()), DUMMY_PERMIT2);
    }

    function test_8_NonZeroPermit2WithoutBytecodeRejectedOnNonLocalChain() public {
        vm.chainId(11155111);
        vm.etch(NON_ANVIL_WETH, hex"00");

        DeployElis.DeploymentConfig memory cfg = _nonLocalConfig(DUMMY_PERMIT2);
        vm.expectRevert("DeployElis: PERMIT2_ADDRESS has no runtime bytecode");
        harness.validateConfig(cfg);
    }

    /// @dev Pure parser boundary test (thread-safe under parallel forge execution): rejects whitespace & malformed values.
    function test_9_MalformedPermit2EnvRejectedWithoutSilentZeroFallback() public {
        string memory explicitZeroStr = vm.toString(address(0));
        assertEq(bytes(explicitZeroStr).length, 42);
        assertEq(harness.parseOptionalPermit2Address(""), address(0));
        assertEq(harness.parseOptionalPermit2Address(explicitZeroStr), address(0));
        assertEq(harness.parseOptionalPermit2Address("0x000000000022D473030F116dDEE9F6B43aC78BA3"), DUMMY_PERMIT2);

        string[7] memory invalidValues = [
            " ",
            "   ",
            "not-an-address",
            "0x1234",
            "0xZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ",
            " 0x000000000022D473030F116dDEE9F6B43aC78BA3",
            "0X000000000022D473030F116dDEE9F6B43aC78BA3"
        ];
        for (uint256 i = 0; i < invalidValues.length; i++) {
            vm.expectRevert("DeployElis: Malformed PERMIT2_ADDRESS");
            harness.parseOptionalPermit2Address(invalidValues[i]);
        }
    }

    function test_10_RequiredWethStillFailsClosedWhenPermit2IsZero() public {
        vm.chainId(11155111);

        DeployElis.DeploymentConfig memory noBytecodeWeth = _nonLocalConfig(address(0));
        vm.expectRevert("DeployElis: WETH_ADDRESS has no runtime bytecode");
        harness.validateConfig(noBytecodeWeth);

        DeployElis.DeploymentConfig memory zeroWeth = _nonLocalConfig(address(0));
        zeroWeth.wethAddress = address(0);
        vm.expectRevert("DeployElis: WETH_ADDRESS cannot be zero address");
        harness.validateConfig(zeroWeth);
    }

    function test_11_DeploymentChainAllowlistAcceptsSepoliaAndAnvilOnly() public {
        // Approved chains succeed at chain-validation gate
        harness.validateSupportedDeploymentChain(11155111);
        harness.validateSupportedDeploymentChain(31337);

        // Zero chainId fails closed
        vm.expectRevert("DeployElis: Invalid chainId");
        harness.validateSupportedDeploymentChain(0);

        // Mainnets & non-Wave-1 chains fail closed with explicit rejected chainId
        uint256[10] memory rejectedChains = [
            uint256(1),        // Ethereum Mainnet
            uint256(10),       // Optimism
            uint256(56),       // BSC
            uint256(137),      // Polygon Mainnet
            uint256(8453),     // Base Mainnet
            uint256(42161),    // Arbitrum One
            uint256(421614),   // Arbitrum Sepolia
            uint256(84532),    // Base Sepolia
            uint256(80002),    // Polygon Amoy
            uint256(999999)    // Arbitrary unsupported chain
        ];

        vm.etch(NON_ANVIL_WETH, hex"00");
        for (uint256 i = 0; i < rejectedChains.length; i++) {
            uint256 badChainId = rejectedChains[i];
            bytes memory expectedErr = bytes(
                string.concat(
                    "DeployElis: UNSUPPORTED_DEPLOYMENT_CHAIN (chainId=",
                    vm.toString(badChainId),
                    ")"
                )
            );

            vm.expectRevert(expectedErr);
            harness.validateSupportedDeploymentChain(badChainId);

            vm.chainId(badChainId);

            // Also confirm fail-closed in _validateConfig, _executeDeploymentWithConfig, and _loadConfig
            DeployElis.DeploymentConfig memory cfg = _nonLocalConfig(address(0));
            vm.expectRevert(expectedErr);
            harness.validateConfig(cfg);

            vm.expectRevert(expectedErr);
            harness.deployWithConfig(cfg);

            vm.expectRevert(expectedErr);
            harness.loadConfigFromEnv();
        }
    }

    function test_12_All12DeploymentTargetsVerifiedOnSepoliaAndAnvil() public {
        vm.chainId(11155111);
        vm.etch(NON_ANVIL_WETH, hex"00");
        DeployElis.DeploymentConfig memory cfg = _nonLocalConfig(address(0));

        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);
        harness.verifyPostDeploymentState(cfg, d, true);

        // Confirm constructors & getters across all 12 contracts
        assertEq(ElisTreasury(payable(d.treasuryAddr)).governance(), cfg.deployer);
        assertEq(ElisTreasury(payable(d.treasuryAddr)).pendingGovernance(), cfg.governance);
        assertEq(ElisCircuitBreaker(d.circuitBreakerAddr).governance(), cfg.governance);
        assertEq(ElisCircuitBreaker(d.circuitBreakerAddr).emergencyGuardian(), cfg.emergencyGuardian);
        assertEq(ElisFeeController(d.feeControllerAddr).governance(), cfg.deployer);
        assertEq(ElisFeeController(d.feeControllerAddr).pendingGovernance(), cfg.governance);
        assertEq(ElisFeeController(d.feeControllerAddr).treasury(), d.treasuryAddr);

        assertEq(ElisV1Factory(d.v1FactoryAddr).feeToSetter(), cfg.governance);
        assertEq(ElisV1Factory(d.v1FactoryAddr).feeTo(), d.treasuryAddr);
        assertEq(ElisV1Router(payable(d.v1RouterAddr)).factory(), d.v1FactoryAddr);
        assertEq(ElisV1Router(payable(d.v1RouterAddr)).WETH(), cfg.wethAddress);

        assertEq(ElisV2Factory(d.v2FactoryAddr).governance(), cfg.governance);
        assertEq(ElisV2Factory(d.v2FactoryAddr).feeController(), d.feeControllerAddr);
        assertEq(ElisV2Factory(d.v2FactoryAddr).treasury(), d.treasuryAddr);
        assertEq(ElisV2Router(payable(d.v2RouterAddr)).factory(), d.v2FactoryAddr);
        assertEq(ElisV2Router(payable(d.v2RouterAddr)).WETH(), cfg.wethAddress);

        assertEq(d.v3FactoryAddr, address(0));
        assertEq(d.v3RouterAddr, address(0));
        assertEq(d.v3PositionManagerAddr, address(0));

        assertEq(ElisRouter(payable(d.unifiedRouterAddr)).governance(), cfg.governance);
        assertEq(ElisRouter(payable(d.unifiedRouterAddr)).WETH9(), cfg.wethAddress);
        assertEq(address(ElisRouter(payable(d.unifiedRouterAddr)).treasury()), d.treasuryAddr);
        assertEq(address(ElisRouter(payable(d.unifiedRouterAddr)).feeController()), d.feeControllerAddr);
        assertEq(address(ElisRouter(payable(d.unifiedRouterAddr)).v1Router()), d.v1RouterAddr);
        assertEq(address(ElisRouter(payable(d.unifiedRouterAddr)).v2Router()), d.v2RouterAddr);
        assertEq(address(ElisRouter(payable(d.unifiedRouterAddr)).v3Router()), address(0));

        assertEq(ElisCrossChainRouter(payable(d.crossChainRouterAddr)).owner(), cfg.governance);
        assertEq(address(ElisCrossChainRouter(payable(d.crossChainRouterAddr)).treasury()), d.treasuryAddr);
        assertEq(address(ElisCrossChainRouter(payable(d.crossChainRouterAddr)).feeController()), d.feeControllerAddr);
        assertEq(address(ElisCrossChainRouter(payable(d.crossChainRouterAddr)).circuitBreaker()), d.circuitBreakerAddr);
        assertEq(address(ElisCrossChainRouter(payable(d.crossChainRouterAddr)).permit2()), address(0));
    }

    function test_13_PostDeploymentVerificationFailsOnGuardianAndFactoryRoleMismatch() public {
        vm.chainId(11155111);
        vm.etch(NON_ANVIL_WETH, hex"00");
        DeployElis.DeploymentConfig memory cfg = _nonLocalConfig(address(0));
        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);
        address rogueActor = vm.addr(0xBEEF);

        // 1. Incorrect CircuitBreaker.emergencyGuardian()
        vm.prank(cfg.governance);
        ElisCircuitBreaker(d.circuitBreakerAddr).updateGuardian(rogueActor);
        vm.expectRevert("DeployElis: CircuitBreaker guardian mismatch");
        harness.verifyPostDeploymentState(cfg, d, true);

        // Restore guardian so subsequent checks execute sequentially
        vm.prank(cfg.governance);
        ElisCircuitBreaker(d.circuitBreakerAddr).updateGuardian(cfg.emergencyGuardian);
        harness.verifyPostDeploymentState(cfg, d, true);

        // 2. Incorrect ElisV1Factory.feeToSetter() via two-step rotation (ADR-04)
        vm.prank(cfg.governance);
        ElisV1Factory(d.v1FactoryAddr).setFeeToSetter(rogueActor);
        vm.prank(rogueActor);
        ElisV1Factory(d.v1FactoryAddr).acceptFeeToSetter();
        vm.expectRevert("DeployElis: V1Factory feeToSetter mismatch");
        harness.verifyPostDeploymentState(cfg, d, true);

        vm.prank(rogueActor);
        ElisV1Factory(d.v1FactoryAddr).setFeeToSetter(cfg.governance);
        vm.prank(cfg.governance);
        ElisV1Factory(d.v1FactoryAddr).acceptFeeToSetter();
        harness.verifyPostDeploymentState(cfg, d, true);

        // 3. Incorrect ElisV2Factory.governance()
        address savedV2Factory = d.v2FactoryAddr;
        d.v2FactoryAddr = address(new ElisV2Factory(rogueActor, d.feeControllerAddr, d.treasuryAddr));
        vm.expectRevert("DeployElis: V2Factory gov mismatch");
        harness.verifyPostDeploymentState(cfg, d, true);

        d.v2FactoryAddr = savedV2Factory;
        harness.verifyPostDeploymentState(cfg, d, true);

        // 4. ADR-02: Non-zero custom V3 rejected on Sepolia
        DeployElis.DeploymentConfig memory badV3Cfg = _nonLocalConfig(address(0));
        badV3Cfg.deployCustomV3 = true;
        vm.expectRevert("DeployElis: CUSTOM_V3_NOT_DEPLOYABLE");
        harness.validateConfig(badV3Cfg);
    }

    function test_14_PostDeploymentVerificationFailsOnZeroCriticalAddresses() public {
        vm.chainId(11155111);
        vm.etch(NON_ANVIL_WETH, hex"00");
        DeployElis.DeploymentConfig memory cfg = _nonLocalConfig(address(0));
        DeployElis.DeployedContracts memory d = harness.deployWithConfig(cfg);

        DeployElis.DeploymentConfig memory zeroGov = _nonLocalConfig(address(0));
        zeroGov.governance = address(0);
        vm.expectRevert("DeployElis: Zero governance in verification");
        harness.verifyPostDeploymentState(zeroGov, d, true);

        DeployElis.DeploymentConfig memory zeroGuardian = _nonLocalConfig(address(0));
        zeroGuardian.emergencyGuardian = address(0);
        vm.expectRevert("DeployElis: Zero emergencyGuardian in verification");
        harness.verifyPostDeploymentState(zeroGuardian, d, true);

        DeployElis.DeploymentConfig memory zeroWeth = _nonLocalConfig(address(0));
        zeroWeth.wethAddress = address(0);
        vm.expectRevert("DeployElis: Zero wethAddress in verification");
        harness.verifyPostDeploymentState(zeroWeth, d, true);

        DeployElis.DeploymentConfig memory zeroDeployer = _nonLocalConfig(address(0));
        zeroDeployer.deployer = address(0);
        vm.expectRevert("DeployElis: Zero deployer in verification");
        harness.verifyPostDeploymentState(zeroDeployer, d, true);
    }
}
