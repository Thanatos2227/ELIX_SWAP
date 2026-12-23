pragma solidity 0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {ElisTreasury} from "../src/treasury/ElisTreasury.sol";
import {ElisFeeController} from "../src/treasury/ElisFeeController.sol";
import {ElisV1Factory} from "../src/v1/ElisV1Factory.sol";
import {ElisV1Router} from "../src/v1/ElisV1Router.sol";
import {ElisV2Factory} from "../src/v2/ElisV2Factory.sol";
import {ElisV2Router} from "../src/v2/ElisV2Router.sol";
import {ElisV3Factory} from "../src/v3/ElisV3Factory.sol";
import {ElisV3Router} from "../src/v3/ElisV3Router.sol";
import {ElisV3PositionManager} from "../src/v3/ElisV3PositionManager.sol";
import {ElisRouter} from "../src/router/ElisRouter.sol";
import {ElisCrossChainRouter} from "../src/ElisCrossChainRouter.sol";
import {ElisCircuitBreaker} from "../src/ElisCircuitBreaker.sol";

contract DeployElis is Script {
    uint256 public constant ANVIL_CHAIN_ID = 31337;
    uint256 public constant SEPOLIA_CHAIN_ID = 11155111;

    struct DeploymentConfig {
        uint256 deployerPrivateKey;
        address deployer;
        uint256 governancePrivateKey;
        bool bootstrapGovernanceHandoff;
        bool deployCustomV3;
        address governance;
        address emergencyGuardian;
        address wethAddress;
        address permit2Address;
    }

    struct DeployedContracts {
        address treasuryAddr;
        address feeControllerAddr;
        address circuitBreakerAddr;
        address v1FactoryAddr;
        address v1RouterAddr;
        address v2FactoryAddr;
        address v2RouterAddr;
        address v3FactoryAddr;
        address v3RouterAddr;
        address v3PositionManagerAddr;
        address unifiedRouterAddr;
        address crossChainRouterAddr;
    }

    function run() external returns (
        address treasuryAddr,
        address feeControllerAddr,
        address circuitBreakerAddr,
        address v1FactoryAddr,
        address v1RouterAddr,
        address v2FactoryAddr,
        address v2RouterAddr,
        address v3FactoryAddr,
        address v3RouterAddr,
        address v3PositionManagerAddr,
        address unifiedRouterAddr,
        address crossChainRouterAddr
    ) {
        DeploymentConfig memory cfg = _loadConfig();
        DeployedContracts memory d = _executeDeploymentWithConfig(cfg);
        return (
            d.treasuryAddr,
            d.feeControllerAddr,
            d.circuitBreakerAddr,
            d.v1FactoryAddr,
            d.v1RouterAddr,
            d.v2FactoryAddr,
            d.v2RouterAddr,
            d.v3FactoryAddr,
            d.v3RouterAddr,
            d.v3PositionManagerAddr,
            d.unifiedRouterAddr,
            d.crossChainRouterAddr
        );
    }

    function _executeDeployment() internal returns (DeployedContracts memory d) {
        DeploymentConfig memory cfg = _loadConfig();
        return _executeDeploymentWithConfig(cfg);
    }

    function _executeDeploymentWithConfig(DeploymentConfig memory cfg) internal returns (DeployedContracts memory d) {
        _validateConfig(cfg);
        _logDeploymentStart(cfg);

        bool useBootstrapHandoff = (
            cfg.deployer != cfg.governance &&
            cfg.governancePrivateKey == 0 &&
            cfg.bootstrapGovernanceHandoff
        );
        address initialTreasuryGovernance = useBootstrapHandoff ? cfg.deployer : cfg.governance;

        vm.startBroadcast(cfg.deployerPrivateKey);

        _deployCore(cfg, d, initialTreasuryGovernance);
        _deployV1(cfg, d);
        _deployV2(cfg, d);
        if (cfg.deployCustomV3) {
            _deployV3(cfg, d);
        } else {
            console.log("8-10. Custom V3 DEFERRED (ADR-02: CUSTOM_V3_NOT_DEPLOYABLE)");
        }
        _deployRouters(cfg, d);

        if (cfg.deployer == cfg.governance) {
            _wireAuthorizations(d);
            ElisRouter(payable(d.unifiedRouterAddr)).setCircuitBreaker(d.circuitBreakerAddr);
            vm.stopBroadcast();
        } else if (cfg.governancePrivateKey != 0) {
            vm.stopBroadcast();
            vm.startBroadcast(cfg.governancePrivateKey);
            _wireAuthorizations(d);
            ElisRouter(payable(d.unifiedRouterAddr)).setCircuitBreaker(d.circuitBreakerAddr);
            vm.stopBroadcast();
        } else {
            _wireAuthorizations(d);
            _initiateGovernanceHandoff(cfg, d);
            vm.stopBroadcast();
        }

        _verifyPostDeploymentState(cfg, d, useBootstrapHandoff);

        console.log("=== Canonical Deployment Complete ===");
    }

    function _isSupportedDeploymentChain(uint256 chainId) internal pure returns (bool) {
        return chainId == SEPOLIA_CHAIN_ID || chainId == ANVIL_CHAIN_ID;
    }

    function _validateSupportedDeploymentChain(uint256 chainId) internal pure {
        require(chainId != 0, "DeployElis: Invalid chainId");
        if (!_isSupportedDeploymentChain(chainId)) {
            revert(
                string.concat(
                    "DeployElis: UNSUPPORTED_DEPLOYMENT_CHAIN (chainId=",
                    vm.toString(chainId),
                    ")"
                )
            );
        }
    }

    function _loadConfig() internal view returns (DeploymentConfig memory cfg) {
        _validateSupportedDeploymentChain(block.chainid);

        cfg.deployerPrivateKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        require(cfg.deployerPrivateKey != 0, "DeployElis: DEPLOYER_PRIVATE_KEY required");
        cfg.deployer = vm.addr(cfg.deployerPrivateKey);

        cfg.governance = vm.envAddress("GOVERNANCE_MULTISIG");
        require(cfg.governance != address(0), "DeployElis: GOVERNANCE_MULTISIG cannot be zero address");

        cfg.governancePrivateKey = vm.envOr("GOVERNANCE_PRIVATE_KEY", uint256(0));
        cfg.bootstrapGovernanceHandoff = vm.envOr("BOOTSTRAP_GOVERNANCE_HANDOFF", false);
        cfg.deployCustomV3 = vm.envOr("DEPLOY_CUSTOM_V3", false);

        cfg.emergencyGuardian = vm.envAddress("EMERGENCY_GUARDIAN");
        require(cfg.emergencyGuardian != address(0), "DeployElis: EMERGENCY_GUARDIAN cannot be zero address");

        cfg.wethAddress = vm.envAddress("WETH_ADDRESS");
        require(cfg.wethAddress != address(0), "DeployElis: WETH_ADDRESS cannot be zero address");

        cfg.permit2Address = _loadOptionalPermit2Address();
    }

    function _isHexDigit(bytes1 b) internal pure returns (bool) {
        return (
            (b >= 0x30 && b <= 0x39) ||
            (b >= 0x41 && b <= 0x46) ||
            (b >= 0x61 && b <= 0x66)
        );
    }

    function _parseOptionalPermit2Address(string memory rawPermit2) internal pure returns (address) {
        bytes memory rawBytes = bytes(rawPermit2);
        if (rawBytes.length == 0) {
            return address(0);
        }
        require(
            rawBytes.length == 42 && rawBytes[0] == "0" && rawBytes[1] == "x",
            "DeployElis: Malformed PERMIT2_ADDRESS"
        );
        for (uint256 i = 2; i < 42; i++) {
            require(_isHexDigit(rawBytes[i]), "DeployElis: Malformed PERMIT2_ADDRESS");
        }
        return vm.parseAddress(rawPermit2);
    }

    function _loadOptionalPermit2Address() internal view returns (address) {
        string memory rawPermit2 = vm.envOr("PERMIT2_ADDRESS", string(""));
        return _parseOptionalPermit2Address(rawPermit2);
    }

    function _isStandardAnvilAddress(address addr) internal pure returns (bool) {
        return (
            addr == address(0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266) ||
            addr == address(0x70997970C51812dc3A010C7d01b50e0d17dc79C8) ||
            addr == address(0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC) ||
            addr == address(0x90F79bf6EB2c4f870365E785982E1f101E93b906) ||
            addr == address(0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65) ||
            addr == address(0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc) ||
            addr == address(0x976EA74026E726554dB657fA54763abd0C3a0aa9) ||
            addr == address(0x14dC79964da2C08b23698B3D3cc7Ca32193d9955) ||
            addr == address(0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f) ||
            addr == address(0xa0Ee7A142d267C1f36714E4a8F75612F20a79720)
        );
    }

    function _validateConfig(DeploymentConfig memory cfg) internal view {
        _validateSupportedDeploymentChain(block.chainid);
        require(cfg.deployerPrivateKey != 0, "DeployElis: DEPLOYER_PRIVATE_KEY required");
        address derivedDeployer = cfg.deployer;
        require(derivedDeployer != address(0), "DeployElis: Zero deployer");
        require(cfg.governance != address(0), "DeployElis: GOVERNANCE_MULTISIG cannot be zero address");
        require(cfg.emergencyGuardian != address(0), "DeployElis: EMERGENCY_GUARDIAN cannot be zero address");
        require(cfg.wethAddress != address(0), "DeployElis: WETH_ADDRESS cannot be zero address");

        if (block.chainid != ANVIL_CHAIN_ID) {
            require(!cfg.deployCustomV3, "DeployElis: CUSTOM_V3_NOT_DEPLOYABLE");
            require(!_isStandardAnvilAddress(derivedDeployer), "DeployElis: ANVIL_DEPLOYER_PROHIBITED");
            require(!_isStandardAnvilAddress(cfg.governance), "DeployElis: ANVIL_GOVERNANCE_PROHIBITED");
            require(!_isStandardAnvilAddress(cfg.emergencyGuardian), "DeployElis: ANVIL_GUARDIAN_PROHIBITED");
            require(cfg.governance != cfg.emergencyGuardian, "DeployElis: DUPLICATE_GOVERNANCE_AND_GUARDIAN");
            require(cfg.wethAddress.code.length > 0, "DeployElis: WETH_ADDRESS has no runtime bytecode");
            if (cfg.permit2Address != address(0)) {
                require(cfg.permit2Address.code.length > 0, "DeployElis: PERMIT2_ADDRESS has no runtime bytecode");
            }
        }

        if (cfg.governancePrivateKey != 0) {
            address govSigner = vm.addr(cfg.governancePrivateKey);
            require(govSigner == cfg.governance, "DeployElis: GOVERNANCE_PRIVATE_KEY mismatches GOVERNANCE_MULTISIG");
        } else if (derivedDeployer != cfg.governance && !cfg.bootstrapGovernanceHandoff) {
            revert(
                "DeployElis: Governance authority unavailable for post-deploy wiring (set GOVERNANCE_PRIVATE_KEY or BOOTSTRAP_GOVERNANCE_HANDOFF=true)"
            );
        }
    }

    function _logDeploymentStart(DeploymentConfig memory cfg) internal view {
        console.log("=== Deploying ELIS SWAP Canonical Protocol Suite ===");
        console.log("Chain ID:           ", block.chainid);
        console.log("Deployer:           ", cfg.deployer);
        console.log("Governance:         ", cfg.governance);
        console.log("Bootstrap Handoff:  ", cfg.bootstrapGovernanceHandoff);
        console.log("Emergency Guardian: ", cfg.emergencyGuardian);
        console.log("WETH Address:       ", cfg.wethAddress);
        console.log("Permit2 Address:    ", cfg.permit2Address);
    }

    function _deployCore(
        DeploymentConfig memory cfg,
        DeployedContracts memory d,
        address initialTreasuryGovernance
    ) internal {
        d.treasuryAddr = address(new ElisTreasury(initialTreasuryGovernance));
        console.log("1. ElisTreasury:                    ", d.treasuryAddr);

        d.circuitBreakerAddr = address(new ElisCircuitBreaker(cfg.governance, cfg.emergencyGuardian));
        console.log("2. ElisCircuitBreaker:          ", d.circuitBreakerAddr);

        d.feeControllerAddr = address(new ElisFeeController(initialTreasuryGovernance, d.treasuryAddr));
        console.log("3. ElisFeeController:            ", d.feeControllerAddr);
    }

    function _deployV1(DeploymentConfig memory cfg, DeployedContracts memory d) internal {
        d.v1FactoryAddr = address(new ElisV1Factory(cfg.governance, d.treasuryAddr));
        d.v1RouterAddr = address(new ElisV1Router(d.v1FactoryAddr, cfg.wethAddress));
        console.log("4. ElisV1Factory:                    ", d.v1FactoryAddr);
        console.log("5. ElisV1Router:                      ", d.v1RouterAddr);
    }

    function _deployV2(DeploymentConfig memory cfg, DeployedContracts memory d) internal {
        d.v2FactoryAddr = address(new ElisV2Factory(cfg.governance, d.feeControllerAddr, d.treasuryAddr));
        d.v2RouterAddr = address(new ElisV2Router(d.v2FactoryAddr, cfg.wethAddress));
        console.log("6. ElisV2Factory:                    ", d.v2FactoryAddr);
        console.log("7. ElisV2Router:                      ", d.v2RouterAddr);
    }

    function _deployV3(DeploymentConfig memory cfg, DeployedContracts memory d) internal {
        d.v3FactoryAddr = address(new ElisV3Factory(cfg.governance));
        d.v3RouterAddr = address(new ElisV3Router(d.v3FactoryAddr, cfg.wethAddress));
        d.v3PositionManagerAddr = address(new ElisV3PositionManager(d.v3FactoryAddr, cfg.wethAddress));
        console.log("8. ElisV3Factory:                    ", d.v3FactoryAddr);
        console.log("9. ElisV3Router:                      ", d.v3RouterAddr);
        console.log("10. ElisV3PositionManager:  ", d.v3PositionManagerAddr);
    }

    function _deployRouters(DeploymentConfig memory cfg, DeployedContracts memory d) internal {
        d.unifiedRouterAddr = address(
            new ElisRouter(
                cfg.governance,
                cfg.wethAddress,
                d.treasuryAddr,
                d.feeControllerAddr,
                d.v1RouterAddr,
                d.v2RouterAddr,
                d.v3RouterAddr
            )
        );
        console.log("11. ElisRouter:              ", d.unifiedRouterAddr);

        d.crossChainRouterAddr = address(
            new ElisCrossChainRouter(
                cfg.governance,
                d.treasuryAddr,
                d.feeControllerAddr,
                d.circuitBreakerAddr,
                cfg.permit2Address
            )
        );
        console.log("12. ElisCrossChainRouter: ", d.crossChainRouterAddr);
    }

    function _wireAuthorizations(DeployedContracts memory d) internal {
        ElisTreasury(payable(d.treasuryAddr)).setFeeCollector(d.unifiedRouterAddr, true);
        ElisTreasury(payable(d.treasuryAddr)).setFeeCollector(d.crossChainRouterAddr, true);
        ElisFeeController(d.feeControllerAddr).setFeeCollector(d.unifiedRouterAddr, true);
        ElisFeeController(d.feeControllerAddr).setFeeCollector(d.crossChainRouterAddr, true);
        console.log("13. Post-Deployment Authorizations Wired Successfully");
    }

    function _initiateGovernanceHandoff(DeploymentConfig memory cfg, DeployedContracts memory d) internal {
        ElisTreasury(payable(d.treasuryAddr)).transferGovernance(cfg.governance);
        ElisFeeController(d.feeControllerAddr).transferGovernance(cfg.governance);
        console.log("14. Two-Step Governance Handoff Initiated -> ACTION REQUIRED: Governance must call acceptGovernance()");
    }

    function _verifyPostDeploymentState(
        DeploymentConfig memory cfg,
        DeployedContracts memory d,
        bool usedBootstrapHandoff
    ) internal view {
        require(cfg.deployer != address(0), "DeployElis: Zero deployer in verification");
        require(cfg.governance != address(0), "DeployElis: Zero governance in verification");
        require(cfg.emergencyGuardian != address(0), "DeployElis: Zero emergencyGuardian in verification");
        require(cfg.wethAddress != address(0), "DeployElis: Zero wethAddress in verification");

        ElisTreasury tres = ElisTreasury(payable(d.treasuryAddr));
        ElisCircuitBreaker cb = ElisCircuitBreaker(d.circuitBreakerAddr);
        ElisFeeController fc = ElisFeeController(d.feeControllerAddr);
        ElisV1Factory v1Factory = ElisV1Factory(d.v1FactoryAddr);
        ElisV1Router v1Router = ElisV1Router(payable(d.v1RouterAddr));
        ElisV2Factory v2Factory = ElisV2Factory(d.v2FactoryAddr);
        ElisV2Router v2Router = ElisV2Router(payable(d.v2RouterAddr));
        ElisRouter unifiedRouter = ElisRouter(payable(d.unifiedRouterAddr));
        ElisCrossChainRouter crossRouter = ElisCrossChainRouter(payable(d.crossChainRouterAddr));

        require(tres.isAuthorizedCollector(d.unifiedRouterAddr), "DeployElis: Treasury unifiedRouter collector unset");
        require(tres.isAuthorizedCollector(d.crossChainRouterAddr), "DeployElis: Treasury crossChainRouter collector unset");
        require(fc.treasury() == d.treasuryAddr, "DeployElis: FeeController treasury mismatch");
        require(fc.isFeeCollector(d.unifiedRouterAddr), "DeployElis: FeeController unifiedRouter collector unset");
        require(fc.isFeeCollector(d.crossChainRouterAddr), "DeployElis: FeeController crossChainRouter collector unset");

        if (usedBootstrapHandoff) {
            require(tres.governance() == cfg.deployer, "DeployElis: Treasury bootstrap gov mismatch");
            require(fc.governance() == cfg.deployer, "DeployElis: FeeController bootstrap gov mismatch");
            require(tres.pendingGovernance() == cfg.governance, "DeployElis: Treasury pendingGovernance unset");
            require(fc.pendingGovernance() == cfg.governance, "DeployElis: FeeController pendingGovernance unset");
        } else {
            require(tres.governance() == cfg.governance, "DeployElis: Treasury gov mismatch");
            require(fc.governance() == cfg.governance, "DeployElis: FeeController gov mismatch");
        }

        require(cb.governance() == cfg.governance, "DeployElis: CircuitBreaker gov mismatch");
        require(cb.emergencyGuardian() == cfg.emergencyGuardian, "DeployElis: CircuitBreaker guardian mismatch");

        require(v1Factory.feeToSetter() == cfg.governance, "DeployElis: V1Factory feeToSetter mismatch");
        require(v1Factory.feeTo() == d.treasuryAddr, "DeployElis: V1Factory feeTo mismatch");
        require(v1Router.factory() == d.v1FactoryAddr, "DeployElis: V1Router factory mismatch");
        require(v1Router.WETH() == cfg.wethAddress, "DeployElis: V1Router WETH mismatch");

        require(v2Factory.governance() == cfg.governance, "DeployElis: V2Factory gov mismatch");
        require(v2Factory.feeController() == d.feeControllerAddr, "DeployElis: V2Factory feeController mismatch");
        require(v2Factory.treasury() == d.treasuryAddr, "DeployElis: V2Factory treasury mismatch");
        require(v2Router.factory() == d.v2FactoryAddr, "DeployElis: V2Router factory mismatch");
        require(v2Router.WETH() == cfg.wethAddress, "DeployElis: V2Router WETH mismatch");

        if (cfg.deployCustomV3) {
            ElisV3Factory v3Factory = ElisV3Factory(d.v3FactoryAddr);
            ElisV3Router v3Router = ElisV3Router(payable(d.v3RouterAddr));
            ElisV3PositionManager v3Pm = ElisV3PositionManager(d.v3PositionManagerAddr);
            require(v3Factory.owner() == cfg.governance, "DeployElis: V3Factory owner mismatch");
            require(v3Router.factory() == d.v3FactoryAddr, "DeployElis: V3Router factory mismatch");
            require(v3Router.WETH9() == cfg.wethAddress, "DeployElis: V3Router WETH9 mismatch");
            require(v3Pm.factory() == d.v3FactoryAddr, "DeployElis: V3PositionManager factory mismatch");
            require(v3Pm.WETH9() == cfg.wethAddress, "DeployElis: V3PositionManager WETH9 mismatch");
        } else {
            require(d.v3FactoryAddr == address(0), "DeployElis: CUSTOM_V3_NOT_DEPLOYABLE");
            require(d.v3RouterAddr == address(0), "DeployElis: CUSTOM_V3_NOT_DEPLOYABLE");
            require(d.v3PositionManagerAddr == address(0), "DeployElis: CUSTOM_V3_NOT_DEPLOYABLE");
        }

        require(unifiedRouter.governance() == cfg.governance, "DeployElis: UnifiedRouter gov mismatch");
        require(unifiedRouter.WETH9() == cfg.wethAddress, "DeployElis: UnifiedRouter WETH9 mismatch");
        require(address(unifiedRouter.treasury()) == d.treasuryAddr, "DeployElis: UnifiedRouter treasury mismatch");
        require(address(unifiedRouter.feeController()) == d.feeControllerAddr, "DeployElis: UnifiedRouter feeController mismatch");
        require(address(unifiedRouter.v1Router()) == d.v1RouterAddr, "DeployElis: UnifiedRouter v1Router mismatch");
        require(address(unifiedRouter.v2Router()) == d.v2RouterAddr, "DeployElis: UnifiedRouter v2Router mismatch");
        require(address(unifiedRouter.v3Router()) == d.v3RouterAddr, "DeployElis: UnifiedRouter v3Router mismatch");

        require(crossRouter.owner() == cfg.governance, "DeployElis: CrossChainRouter owner mismatch");
        require(address(crossRouter.treasury()) == d.treasuryAddr, "DeployElis: CrossChainRouter treasury mismatch");
        require(address(crossRouter.feeController()) == d.feeControllerAddr, "DeployElis: CrossChainRouter feeController mismatch");
        require(address(crossRouter.circuitBreaker()) == d.circuitBreakerAddr, "DeployElis: CrossChainRouter circuitBreaker mismatch");
        require(address(crossRouter.permit2()) == cfg.permit2Address, "DeployElis: CrossChainRouter permit2 mismatch");
    }
}
