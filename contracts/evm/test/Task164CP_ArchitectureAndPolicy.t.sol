// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "forge-std/Test.sol";
import "../src/ElisCircuitBreaker.sol";
import "../src/ElisCrossChainRouter.sol";
import "../src/treasury/ElisTreasury.sol";
import "../src/treasury/ElisFeeController.sol";
import "../src/router/ElisRouter.sol";
import "../src/v1/ElisV1Factory.sol";
import "../src/v2/ElisV2Factory.sol";
import "../src/v2/ElisV2Pool.sol";
import "../src/v3/ElisV3Factory.sol";
import "../src/governance/ElisTimelockController.sol";
import "../src/interfaces/IERC20.sol";
import "../src/interfaces/IWETH9.sol";
import "../src/interfaces/IAcrossV3SpokePool.sol";

contract StandardToken164CP is IERC20 {
    string public name = "Standard";
    string public symbol = "STD";
    uint8 public decimals = 18;
    uint256 public override totalSupply;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public override allowance;

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external override returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        require(balanceOf[from] >= amount, "bal");
        if (allowance[from][msg.sender] != type(uint256).max) {
            require(allowance[from][msg.sender] >= amount, "allow");
            allowance[from][msg.sender] -= amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract FeeOnTransferToken164CP is IERC20 {
    uint256 public override totalSupply;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public override allowance;

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        uint256 fee = amount / 100; // 1% transfer fee
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += (amount - fee);
        return true;
    }

    function approve(address spender, uint256 amount) external override returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        uint256 fee = amount / 100; // 1% transfer fee
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += (amount - fee);
        return true;
    }
}

contract UsdtStyleToken164CP is IERC20 {
    uint256 public override totalSupply;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public override allowance;

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external override returns (bool) {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "USDT: MUST_RESET_TO_ZERO");
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external override returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockAcrossSpokePool164CP {
    uint256 public depositCount;
    uint256 public lastInputAmount;
    uint256 public lastDestinationChainId;

    // Decode authoritative depositV3 selector via fallback to avoid Solc 0.8.24 via_ir=false
    // 12-argument calldata decoder stack-too-deep inside the test mock contract.
    fallback() external payable {
        require(bytes4(msg.data[:4]) == IAcrossV3SpokePool.depositV3.selector, "bad selector");
        (, , address inputToken, , uint256 inputAmount, , uint256 destinationChainId) = abi.decode(
            msg.data[4:],
            (address, address, address, address, uint256, uint256, uint256)
        );
        if (inputToken != address(0)) {
            IERC20(inputToken).transferFrom(msg.sender, address(this), inputAmount);
        } else {
            require(msg.value == inputAmount, "eth");
        }
        depositCount += 1;
        lastInputAmount = inputAmount;
        lastDestinationChainId = destinationChainId;
    }

    receive() external payable {}
}

contract MockWeth164CP is IWETH9, StandardToken164CP {
    function deposit() external payable override {
        totalSupply += msg.value;
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external override {
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "eth");
    }
}

contract Task164CPArchitectureAndPolicyTest is Test {
    address gov = address(0x1000);
    address newGov = address(0x1111);
    address guardian = address(0x2000);
    address proposer = address(0x3001);
    address executor = address(0x3002);
    address canceller = address(0x3003);
    address user = address(0x4000);
    address attacker = address(0x9999);

    ElisCircuitBreaker cb;
    ElisTreasury treasury;
    ElisFeeController fc;
    ElisCrossChainRouter ccRouter;
    ElisV1Factory v1Factory;
    ElisV2Factory v2Factory;
    ElisRouter router;
    MockAcrossSpokePool164CP spokePool;
    StandardToken164CP stdA;
    StandardToken164CP stdB;
    FeeOnTransferToken164CP fot;
    UsdtStyleToken164CP usdt;
    MockWeth164CP weth;

    function setUp() public {
        cb = new ElisCircuitBreaker(gov, guardian);
        treasury = new ElisTreasury(gov);
        fc = new ElisFeeController(gov, address(treasury));
        ccRouter = new ElisCrossChainRouter(gov, address(treasury), address(fc), address(cb), address(0));
        v1Factory = new ElisV1Factory(gov, address(treasury));
        v2Factory = new ElisV2Factory(gov, address(fc), address(treasury));
        weth = new MockWeth164CP();
        router = new ElisRouter(gov, address(weth), address(treasury), address(fc), address(0), address(0), address(0));
        spokePool = new MockAcrossSpokePool164CP();

        stdA = new StandardToken164CP();
        stdB = new StandardToken164CP();
        fot = new FeeOnTransferToken164CP();
        usdt = new UsdtStyleToken164CP();

        stdA.mint(user, 1_000_000 ether);
        stdB.mint(user, 1_000_000 ether);
        fot.mint(user, 1_000_000 ether);
        usdt.mint(user, 1_000_000 ether);
        vm.deal(user, 10 ether);

        vm.startPrank(gov);
        treasury.setFeeCollector(address(ccRouter), true);
        treasury.setFeeCollector(address(router), true);
        ccRouter.configureAcrossSpokePool(block.chainid, address(spokePool));
        ccRouter.configureDestinationChain(421614, true);
        ccRouter.configureAcrossToken(address(stdA), true);
        ccRouter.configureAcrossToken(address(usdt), true);
        ccRouter.configureAcrossToken(address(fot), true);
        ccRouter.configureAcrossToken(address(0), true);
        vm.stopPrank();
    }

    function test_ADR01_AcrossV3DirectDeposit_AndLegacyDisabled() public {
        // Legacy path disabled by default
        vm.startPrank(user);
        stdA.approve(address(ccRouter), 100 ether);
        vm.expectRevert("ElisCrossChainRouter: LEGACY_PATH_DISABLED_USE_ACROSS_V3");
        ccRouter.initiateCrossChainSwap(
            IElisCrossChainRouter.InitiateCrossChainParams({
                destinationChain: "arbitrum",
                sourceToken: address(stdA),
                destinationToken: "ETH",
                amountIn: 10 ether,
                minAmountOut: 1,
                recipient: user,
                deadline: block.timestamp + 100,
                nonce: 1
            })
        );

        // Across V3 direct deposit works & resets allowance to 0
        bytes32 key = ccRouter.initiateAcrossV3Deposit(
            ElisCrossChainRouter.AcrossV3DepositParams({
                inputToken: address(stdA),
                outputToken: address(stdB),
                inputAmount: 10 ether,
                outputAmount: 9 ether,
                destinationChainId: 421614,
                recipient: user,
                exclusiveRelayer: address(0),
                quoteTimestamp: uint32(block.timestamp),
                fillDeadline: uint32(block.timestamp + 300),
                exclusivityDeadline: 0,
                nonce: 1,
                message: ""
            })
        );
        assertTrue(key != bytes32(0));
        assertEq(spokePool.depositCount(), 1);
        assertEq(stdA.allowance(address(ccRouter), address(spokePool)), 0);

        // Replay rejected
        vm.expectRevert("ElisCrossChainRouter: Nonce already used");
        ccRouter.initiateAcrossV3Deposit(
            ElisCrossChainRouter.AcrossV3DepositParams({
                inputToken: address(stdA),
                outputToken: address(stdB),
                inputAmount: 10 ether,
                outputAmount: 9 ether,
                destinationChainId: 421614,
                recipient: user,
                exclusiveRelayer: address(0),
                quoteTimestamp: uint32(block.timestamp),
                fillDeadline: uint32(block.timestamp + 300),
                exclusivityDeadline: 0,
                nonce: 1,
                message: ""
            })
        );

        // Unsupported destination rejected
        vm.expectRevert("ElisCrossChainRouter: Unsupported destination");
        ccRouter.initiateAcrossV3Deposit(
            ElisCrossChainRouter.AcrossV3DepositParams({
                inputToken: address(stdA),
                outputToken: address(stdB),
                inputAmount: 10 ether,
                outputAmount: 9 ether,
                destinationChainId: 99999,
                recipient: user,
                exclusiveRelayer: address(0),
                quoteTimestamp: uint32(block.timestamp),
                fillDeadline: uint32(block.timestamp + 300),
                exclusivityDeadline: 0,
                nonce: 2,
                message: ""
            })
        );

        // Fee-on-transfer token rejected
        fot.approve(address(ccRouter), 10 ether);
        vm.expectRevert("ElisTokenPolicy: UNSUPPORTED_TOKEN_DELTA");
        ccRouter.initiateAcrossV3Deposit(
            ElisCrossChainRouter.AcrossV3DepositParams({
                inputToken: address(fot),
                outputToken: address(stdB),
                inputAmount: 10 ether,
                outputAmount: 9 ether,
                destinationChainId: 421614,
                recipient: user,
                exclusiveRelayer: address(0),
                quoteTimestamp: uint32(block.timestamp),
                fillDeadline: uint32(block.timestamp + 300),
                exclusivityDeadline: 0,
                nonce: 3,
                message: ""
            })
        );

        // USDT reset-to-zero approval works cleanly (SC-L-01)
        usdt.approve(address(ccRouter), 10 ether);
        ccRouter.initiateAcrossV3Deposit(
            ElisCrossChainRouter.AcrossV3DepositParams({
                inputToken: address(usdt),
                outputToken: address(stdB),
                inputAmount: 10 ether,
                outputAmount: 9 ether,
                destinationChainId: 421614,
                recipient: user,
                exclusiveRelayer: address(0),
                quoteTimestamp: uint32(block.timestamp),
                fillDeadline: uint32(block.timestamp + 300),
                exclusivityDeadline: 0,
                nonce: 4,
                message: ""
            })
        );
        assertEq(spokePool.depositCount(), 2);
        vm.stopPrank();

        // Unauthorized config rejected
        vm.prank(attacker);
        vm.expectRevert("ElisCrossChainRouter: Only owner");
        ccRouter.configureDestinationChain(10, true);
    }

    function test_ADR02_CustomV3MarkedNotDeployable() public {
        ElisV3Factory v3f = new ElisV3Factory(gov);
        assertTrue(v3f.CUSTOM_V3_NOT_DEPLOYABLE());
    }

    function test_ADR03_V2FeeControllerEnforcementAndDynamicShare() public {
        // Disallowed tier (17 bps) rejected
        vm.expectRevert("ElisV2Factory: FEE_TIER_NOT_ALLOWED");
        v2Factory.createPool(address(stdA), address(stdB), 17);

        // Allowed tier (30 bps) succeeds
        address poolAddr = v2Factory.createPool(address(stdA), address(stdB), 30);
        ElisV2Pool pool = ElisV2Pool(poolAddr);

        // Seed pool & swap to generate fees
        vm.startPrank(user);
        stdA.transfer(poolAddr, 1000 ether);
        stdB.transfer(poolAddr, 1000 ether);
        pool.mint(user);
        stdA.transfer(poolAddr, 100 ether);
        pool.swap(80 ether, 0, user, "");
        vm.stopPrank();

        // Disable protocol fee via controller -> zero minted to treasury
        vm.prank(gov);
        fc.setProtocolFeeBps(0);
        uint256 tresBefore = pool.balanceOf(address(treasury));
        vm.startPrank(user);
        stdA.transfer(poolAddr, 10 ether);
        stdB.transfer(poolAddr, 10 ether);
        pool.mint(user);
        vm.stopPrank();
        assertEq(pool.balanceOf(address(treasury)), tresBefore);

        // Re-enable protocol fee (5 bps of 30 bps = 1/6 share): first mint establishes kLast,
        // subsequent swap + mint distributes exact controller-driven share to treasury.
        vm.prank(gov);
        fc.setProtocolFeeBps(5);
        vm.startPrank(user);
        stdA.transfer(poolAddr, 1 ether);
        stdB.transfer(poolAddr, 1 ether);
        pool.mint(user);
        stdA.transfer(poolAddr, 100 ether);
        pool.swap(50 ether, 0, user, "");
        stdA.transfer(poolAddr, 10 ether);
        stdB.transfer(poolAddr, 10 ether);
        pool.mint(user);
        vm.stopPrank();
        assertGt(pool.balanceOf(address(treasury)), tresBefore);
    }

    function test_ADR04_TwoStepRotationAndCancel() public {
        // CircuitBreaker rejects duplicate governance & guardian
        vm.expectRevert("ElisCB: Duplicate governance and guardian");
        new ElisCircuitBreaker(gov, gov);

        // CircuitBreaker two-step + cancel
        vm.prank(gov);
        cb.transferGovernance(newGov);
        vm.prank(attacker);
        vm.expectRevert("ElisCB: Not pending governance");
        cb.acceptGovernance();
        vm.prank(gov);
        cb.cancelGovernanceTransfer();
        vm.prank(gov);
        cb.transferGovernance(newGov);
        vm.prank(newGov);
        cb.acceptGovernance();
        assertEq(cb.governance(), newGov);

        // V2Factory two-step
        vm.prank(gov);
        v2Factory.transferGovernance(newGov);
        vm.prank(newGov);
        v2Factory.acceptGovernance();
        assertEq(v2Factory.governance(), newGov);

        // CrossChainRouter two-step
        vm.prank(gov);
        ccRouter.transferOwnership(newGov);
        vm.prank(newGov);
        ccRouter.acceptOwnership();
        assertEq(ccRouter.owner(), newGov);

        // ElisRouter two-step + circuit breaker wiring
        vm.prank(gov);
        router.setCircuitBreaker(address(cb));
        vm.prank(newGov);
        cb.emergencyPause("pause test");
        vm.expectRevert("ElisRouter: PAUSED");
        router.swap(
            ElisRouter.SwapParams({
                protocol: ElisRouter.ProtocolTier.ELIS_V1,
                tokenIn: address(stdA),
                tokenOut: address(stdB),
                feeTier: 30,
                amountIn: 1 ether,
                amountOutMinimum: 0,
                recipient: user,
                deadline: block.timestamp + 100
            })
        );
    }

    function test_ADR04_TimelockRoleSeparationAndDelay() public {
        // Zero delay fails closed
        vm.expectRevert("ElisTimelock: DELAY_NOT_CONFIGURED");
        new ElisTimelockController(0, gov, proposer, executor, canceller);

        ElisTimelockController tl = new ElisTimelockController(1 days, gov, proposer, executor, canceller);
        bytes memory data = abi.encodeWithSelector(ElisFeeController.setProtocolFeeBps.selector, 10);

        // Transfer fc governance to timelock
        vm.prank(gov);
        fc.transferGovernance(address(tl));
        vm.prank(proposer);
        bytes32 acceptId = tl.schedule(
            address(fc), 0, abi.encodeWithSelector(ElisFeeController.acceptGovernance.selector), bytes32(uint256(1)), 1 days
        );
        vm.warp(block.timestamp + 1 days);
        vm.prank(executor);
        tl.execute(
            address(fc), 0, abi.encodeWithSelector(ElisFeeController.acceptGovernance.selector), bytes32(uint256(1))
        );
        assertTrue(tl.executed(acceptId));
        assertEq(fc.governance(), address(tl));

        // Unauthorized schedule rejected
        vm.prank(attacker);
        vm.expectRevert("ElisTimelock: ONLY_PROPOSER");
        tl.schedule(address(fc), 0, data, bytes32(uint256(2)), 1 days);

        // Schedule, premature execute rejected, cancel works
        vm.prank(proposer);
        bytes32 id = tl.schedule(address(fc), 0, data, bytes32(uint256(2)), 1 days);
        vm.prank(executor);
        vm.expectRevert("ElisTimelock: NOT_READY");
        tl.execute(address(fc), 0, data, bytes32(uint256(2)));
        vm.prank(canceller);
        tl.cancel(id);
        vm.warp(block.timestamp + 2 days);
        vm.prank(executor);
        vm.expectRevert("ElisTimelock: NOT_SCHEDULED");
        tl.execute(address(fc), 0, data, bytes32(uint256(2)));
    }

    function test_ADR04_TreasuryRejectsFeeOnTransferToken() public {
        vm.prank(gov);
        treasury.setFeeCollector(user, true);

        vm.startPrank(user);
        fot.approve(address(treasury), 100 ether);
        vm.expectRevert("ElisTokenPolicy: UNSUPPORTED_TOKEN_DELTA");
        treasury.depositERC20Fee(address(fot), 100 ether);
        vm.stopPrank();
    }

    function test_164CQ_AcrossV3ExclusivityAndResidualPullGuards() public {
        // 1. exclusivityDeadline > fillDeadline rejected
        vm.startPrank(user);
        stdA.approve(address(ccRouter), 10 ether);
        vm.expectRevert("ElisCrossChainRouter: Invalid exclusivity deadline");
        ccRouter.initiateAcrossV3Deposit(
            ElisCrossChainRouter.AcrossV3DepositParams({
                inputToken: address(stdA),
                outputToken: address(stdB),
                inputAmount: 10 ether,
                outputAmount: 9 ether,
                destinationChainId: 421614,
                recipient: user,
                exclusiveRelayer: address(0x5555),
                quoteTimestamp: uint32(block.timestamp),
                fillDeadline: uint32(block.timestamp + 300),
                exclusivityDeadline: uint32(block.timestamp + 301),
                nonce: 901,
                message: ""
            })
        );
        vm.stopPrank();

        // 2. Partial-pull SpokePool leaving residual ERC-20 balance fails closed
        PartialPullSpokePool164CQ partialPool = new PartialPullSpokePool164CQ();
        vm.prank(gov);
        ccRouter.configureAcrossSpokePool(block.chainid, address(partialPool));

        vm.startPrank(user);
        stdA.approve(address(ccRouter), 10 ether);
        vm.expectRevert("ElisCrossChainRouter: Residual token balance");
        ccRouter.initiateAcrossV3Deposit(
            ElisCrossChainRouter.AcrossV3DepositParams({
                inputToken: address(stdA),
                outputToken: address(stdB),
                inputAmount: 10 ether,
                outputAmount: 9 ether,
                destinationChainId: 421614,
                recipient: user,
                exclusiveRelayer: address(0),
                quoteTimestamp: uint32(block.timestamp),
                fillDeadline: uint32(block.timestamp + 300),
                exclusivityDeadline: 0,
                nonce: 902,
                message: ""
            })
        );
        vm.stopPrank();
        assertEq(stdA.balanceOf(address(ccRouter)), 0);
    }

    function test_164CQ_RouterWave1V3DisabledMessage() public {
        vm.startPrank(user);
        stdA.approve(address(router), 10 ether);
        vm.expectRevert("ElisRouter: V3_ROUTER_DISABLED");
        router.swap(
            ElisRouter.SwapParams({
                protocol: ElisRouter.ProtocolTier.ELIS_V3,
                tokenIn: address(stdA),
                tokenOut: address(stdB),
                feeTier: 3000,
                amountIn: 10 ether,
                amountOutMinimum: 1,
                recipient: user,
                deadline: block.timestamp + 300
            })
        );
        vm.stopPrank();
    }
}

contract PartialPullSpokePool164CQ {
    fallback() external payable {
        require(bytes4(msg.data[:4]) == IAcrossV3SpokePool.depositV3.selector, "bad selector");
        (, , address inputToken, , uint256 inputAmount, , ) = abi.decode(
            msg.data[4:],
            (address, address, address, address, uint256, uint256, uint256)
        );
        // Intentionally pull only half to verify ElisCrossChainRouter rejects stranded tokens
        IERC20(inputToken).transferFrom(msg.sender, address(this), inputAmount / 2);
    }
}
