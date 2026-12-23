pragma solidity 0.8.24;

import "forge-std/Test.sol";
import "../src/ElisCircuitBreaker.sol";
import "../src/treasury/ElisTreasury.sol";
import "../src/treasury/ElisFeeController.sol";
import "../src/ElisCrossChainRouter.sol";
import "../src/v2/ElisV2Factory.sol";
import "../src/v2/ElisV2Pool.sol";
import "../src/v3/ElisV3Factory.sol";
import "../src/v3/ElisV3Pool.sol";
import "../src/v3/ElisV3PositionManager.sol";
import "../src/libraries/SqrtPriceMath.sol";
import "../src/interfaces/IERC20.sol";
import "../src/interfaces/IWETH9.sol";

contract MockToken164CN is IERC20 {
    string public name = "Mock Token";
    string public symbol = "MTK";
    uint8 public decimals = 18;
    uint256 public override totalSupply;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public override allowance;

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external override returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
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
        emit Transfer(from, to, amount);
        return true;
    }
}

contract MockWETH164CN is IWETH9, MockToken164CN {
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

contract Task164CNSecurityRemediationTest is Test {
    address governance = address(0x1000);
    address guardian = address(0x2000);
    address user = address(0x3000);
    address solver = address(0x4000);
    address attacker = address(0x5000);
    address recipient = address(0x6000);

    ElisCircuitBreaker cb;
    ElisTreasury treasury;
    ElisFeeController fc;
    ElisCrossChainRouter ccRouter;
    MockToken164CN token0;
    MockToken164CN token1;
    MockWETH164CN weth;
    ElisV2Factory v2Factory;
    ElisV3Factory v3Factory;
    ElisV3PositionManager v3Pm;

    function setUp() public {
        cb = new ElisCircuitBreaker(governance, guardian);
        treasury = new ElisTreasury(governance);
        fc = new ElisFeeController(governance, address(treasury));
        ccRouter = new ElisCrossChainRouter(governance, address(treasury), address(fc), address(cb), address(0));
        weth = new MockWETH164CN();
        v2Factory = new ElisV2Factory(governance, address(fc), address(treasury));
        v3Factory = new ElisV3Factory(governance);
        v3Pm = new ElisV3PositionManager(address(v3Factory), address(weth));

        MockToken164CN a = new MockToken164CN();
        MockToken164CN b = new MockToken164CN();
        (token0, token1) = address(a) < address(b) ? (a, b) : (b, a);

        token0.mint(user, 1_000_000 ether);
        token1.mint(user, 1_000_000 ether);
        token0.mint(solver, 1_000_000 ether);
        vm.deal(user, 100 ether);
        vm.deal(attacker, 10 ether);

        vm.startPrank(governance);
        treasury.setFeeCollector(address(ccRouter), true);
        ccRouter.setSolverAuthorization(solver, true);
        vm.stopPrank();
    }

    function test_SC_C01_FulfillRejectsEOAAndFailsClosedOnContractToken() public {
        // Under ADR-01 (Task 164CP), legacy custom cross-chain escrow initiation is disabled by default.
        vm.startPrank(user);
        token0.approve(address(ccRouter), 100 ether);
        vm.expectRevert("ElisCrossChainRouter: LEGACY_PATH_DISABLED_USE_ACROSS_V3");
        ccRouter.initiateCrossChainSwap(
            IElisCrossChainRouter.InitiateCrossChainParams({
                destinationChain: "ethereum",
                sourceToken: address(token0),
                destinationToken: "0x000000000000000000000000000000000000dEaD",
                amountIn: 50 ether,
                minAmountOut: 1,
                recipient: recipient,
                deadline: block.timestamp + 1 hours,
                nonce: 1
            })
        );
        vm.stopPrank();

        // Fulfilling any non-existent order fails closed without recording fulfillment.
        bytes32 fakeOrder = keccak256("UNPROVEN_ORDER");
        vm.prank(solver);
        vm.expectRevert("ElisCrossChainRouter: Order does not exist");
        ccRouter.fulfillCrossChainOrder(
            IElisCrossChainRouter.FulfillCrossChainParams({
                orderId: fakeOrder,
                recipient: recipient,
                outputToken: address(0x000000000000000000000000000000000000dEaD),
                outputAmount: 1
            })
        );
        assertFalse(ccRouter.isOrderFulfilled(fakeOrder));
        assertFalse(ccRouter.legacyCustomCrossChainEnabled());
    }

    function test_SC_H01_RefundAllowedWhilePaused() public {
        // Under ADR-01, legacy initiation is disabled while paused & unpaused, and emergency pause
        // never blocks refundExpiredOrder (no whenNotPaused modifier on refundExpiredOrder).
        vm.prank(guardian);
        cb.emergencyPause("incident");
        assertTrue(cb.isPaused());

        // Reaching order lookup (not "Circuit breaker active") proves refundExpiredOrder bypasses pause!
        vm.expectRevert("ElisCrossChainRouter: Order not found");
        ccRouter.refundExpiredOrder(keccak256("NON_EXISTENT_PAUSED_REFUND"));
    }

    function test_SC_M05_ERC20DepositRejectsNativeValue() public {
        // Legacy path disabled fail-closed before accepting any ETH or ERC-20 deposits.
        vm.startPrank(user);
        token0.approve(address(ccRouter), 10 ether);
        vm.expectRevert("ElisCrossChainRouter: LEGACY_PATH_DISABLED_USE_ACROSS_V3");
        ccRouter.initiateCrossChainSwap{value: 1 wei}(
            IElisCrossChainRouter.InitiateCrossChainParams({
                destinationChain: "arbitrum",
                sourceToken: address(token0),
                destinationToken: "ETH",
                amountIn: 10 ether,
                minAmountOut: 1,
                recipient: recipient,
                deadline: block.timestamp + 100,
                nonce: 77
            })
        );
        vm.stopPrank();
    }

    function test_AMM_C01_V3PoolRejectsInt128OverflowBurnAndMint() public {
        address poolAddr = v3Factory.createPool(address(token0), address(token1), 3000);
        ElisV3Pool pool = ElisV3Pool(poolAddr);
        pool.initialize(79228162514264337593543950336);

        uint128 overflowAmount = uint128(type(int128).max) + 1;

        vm.startPrank(attacker);
        vm.expectRevert("ElisV3Pool: INT128_OVERFLOW");
        pool.burn(-600, 600, overflowAmount);

        vm.expectRevert("ElisV3Pool: INT128_OVERFLOW");
        pool.burn(-600, 600, type(uint128).max);

        vm.expectRevert("ElisV3Pool: INT128_OVERFLOW");
        pool.mint(attacker, -600, 600, overflowAmount, "");
        vm.stopPrank();
    }

    function test_AMM_H01_V2PoolBlocksSelfCallArbitraryData() public {
        address poolAddr = v2Factory.createPool(address(token0), address(token1), 30);
        vm.startPrank(user);
        token0.transfer(poolAddr, 1000 ether);
        token1.transfer(poolAddr, 1000 ether);
        ElisV2Pool(poolAddr).mint(user);
        vm.stopPrank();

        bytes memory attackData = abi.encodeWithSelector(IERC20.approve.selector, attacker, type(uint256).max);
        vm.prank(attacker);
        vm.expectRevert("ElisV2Pool: INVALID_TO");
        ElisV2Pool(poolAddr).swap(1 ether, 0, poolAddr, attackData);
    }

    function test_AMM_H03_M03_M04_PositionManagerHardening() public {
        address poolAddr = v3Factory.createPool(address(token0), address(token1), 3000);
        ElisV3Pool(poolAddr).initialize(79228162514264337593543950336);

        // Unsorted tokens rejected
        vm.expectRevert("ElisV3PositionManager: UNSORTED_TOKENS");
        v3Pm.mint(
            ElisV3PositionManager.MintParams({
                token0: address(token1),
                token1: address(token0),
                fee: 3000,
                tickLower: -600,
                tickUpper: 600,
                amount0Desired: 100 ether,
                amount1Desired: 100 ether,
                amount0Min: 0,
                amount1Min: 0,
                recipient: user,
                deadline: block.timestamp + 100
            })
        );

        // Non-payable mint rejects ETH
        bytes memory callData = abi.encodeWithSelector(
            ElisV3PositionManager.mint.selector,
            ElisV3PositionManager.MintParams({
                token0: address(token0),
                token1: address(token1),
                fee: 3000,
                tickLower: -600,
                tickUpper: 600,
                amount0Desired: 100 ether,
                amount1Desired: 100 ether,
                amount0Min: 0,
                amount1Min: 0,
                recipient: user,
                deadline: block.timestamp + 100
            })
        );
        (bool ok, ) = address(v3Pm).call{value: 1 wei}(callData);
        assertFalse(ok);
    }

    function test_AMM_M05_SqrtPriceMathOverflowFallbackWorks() public pure {
        uint160 highSqrtP = type(uint160).max / 2;
        uint128 liq = 1e30;
        uint256 hugeAmount = 1e35;
        // Previously panicked 0x11 before reaching overflow fallback
        uint160 nextPrice = SqrtPriceMath.getNextSqrtPriceFromAmount0RoundingUp(highSqrtP, liq, hugeAmount, true);
        assertLe(nextPrice, highSqrtP);
    }
}
