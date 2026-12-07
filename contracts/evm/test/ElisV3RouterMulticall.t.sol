pragma solidity 0.8.24;

import "forge-std/Test.sol";
import "../src/v3/ElisV3Factory.sol";
import "../src/v3/ElisV3Pool.sol";
import "../src/v3/ElisV3PositionManager.sol";
import "../src/v3/ElisV3Router.sol";
import "../src/interfaces/IERC20.sol";
import "../src/interfaces/IWETH9.sol";

contract MulticallTestERC20 is IERC20 {
    string public name;
    string public symbol;
    uint8 public decimals = 18;
    uint256 public override totalSupply;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public override allowance;

    constructor(string memory _name, string memory _symbol) {
        name = _name;
        symbol = _symbol;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        require(balanceOf[msg.sender] >= amount, "ERC20: Insufficient balance");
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
        require(balanceOf[from] >= amount, "ERC20: Insufficient balance");
        if (allowance[from][msg.sender] != type(uint256).max) {
            require(allowance[from][msg.sender] >= amount, "ERC20: Insufficient allowance");
            allowance[from][msg.sender] -= amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}

contract MulticallTestWETH is IWETH9, MulticallTestERC20 {
    constructor() MulticallTestERC20("Wrapped Ether", "WETH") {}

    function deposit() external payable override {
        totalSupply += msg.value;
        balanceOf[msg.sender] += msg.value;
        emit Transfer(address(0), msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external override {
        require(balanceOf[msg.sender] >= amount, "WETH: Insufficient balance");
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
        emit Transfer(msg.sender, address(0), amount);
        (bool success, ) = msg.sender.call{value: amount}("");
        require(success, "WETH: ETH transfer failed");
    }
}

contract ReentrantEthRecipient {
    ElisV3Router public immutable router;
    bool public attemptReentry = true;

    constructor(ElisV3Router _router) {
        router = _router;
    }

    receive() external payable {
        if (attemptReentry) {
            router.refundETH();
        }
    }
}

contract ElisV3RouterMulticallTest is Test {
    ElisV3Factory public factory;
    ElisV3PositionManager public positionManager;
    ElisV3Router public router;
    MulticallTestWETH public weth;
    MulticallTestERC20 public tokenA;
    MulticallTestERC20 public tokenB;

    address public governance = address(0x1000);
    address public lpProvider = address(0x2000);
    address public trader = address(0x3000);

    function setUp() public {
        factory = new ElisV3Factory(governance);
        weth = new MulticallTestWETH();
        positionManager = new ElisV3PositionManager(address(factory), address(weth));
        router = new ElisV3Router(address(factory), address(weth));

        tokenA = new MulticallTestERC20("Token A", "TKNA");
        tokenB = new MulticallTestERC20("Token B", "TKNB");

        tokenA.mint(lpProvider, 1_000_000 ether);
        tokenB.mint(lpProvider, 1_000_000 ether);
        vm.deal(lpProvider, 1_000 ether);

        // Initialize pools: tokenA<->tokenB, WETH<->tokenA, WETH<->tokenB
        _initAndSeedPool(address(tokenA), address(tokenB), 100_000 ether);
        vm.prank(lpProvider);
        weth.deposit{value: 400 ether}();
        _initAndSeedPool(address(weth), address(tokenA), 100 ether);
        _initAndSeedPool(address(weth), address(tokenB), 100 ether);

        tokenA.mint(trader, 10_000 ether);
        vm.deal(trader, 50 ether);
    }

    function _initAndSeedPool(address tA, address tB, uint256 amountEach) internal {
        (address t0, address t1) = tA < tB ? (tA, tB) : (tB, tA);
        address pool = factory.createPool(t0, t1, 3000);
        ElisV3Pool(pool).initialize(79228162514264337593543950336);

        vm.startPrank(lpProvider);
        IERC20(t0).approve(address(positionManager), type(uint256).max);
        IERC20(t1).approve(address(positionManager), type(uint256).max);
        positionManager.mint(
            ElisV3PositionManager.MintParams({
                token0: t0,
                token1: t1,
                fee: 3000,
                tickLower: -12000,
                tickUpper: 12000,
                amount0Desired: amountEach,
                amount1Desired: amountEach,
                amount0Min: 0,
                amount1Min: 0,
                recipient: lpProvider,
                deadline: block.timestamp + 1 hours
            })
        );
        vm.stopPrank();
    }

    function _encodeExactInputSingle(
        address tokenIn,
        address tokenOut,
        address recipient,
        uint256 amountIn,
        uint256 amountOutMinimum
    ) internal view returns (bytes memory) {
        return abi.encodeWithSelector(
            router.exactInputSingle.selector,
            ElisV3Router.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: 3000,
                recipient: recipient,
                deadline: block.timestamp + 1 hours,
                amountIn: amountIn,
                amountOutMinimum: amountOutMinimum,
                sqrtPriceLimitX96: 0
            })
        );
    }

    function test_1_MulticallZeroNativeValue() public {
        bytes[] memory calls = new bytes[](1);
        calls[0] = _encodeExactInputSingle(address(tokenA), address(tokenB), trader, 100 ether, 1);

        uint256 aBefore = tokenA.balanceOf(trader);
        uint256 bBefore = tokenB.balanceOf(trader);

        vm.startPrank(trader);
        tokenA.approve(address(router), 100 ether);
        bytes[] memory results = router.multicall(calls);
        vm.stopPrank();

        uint256 amountOut = abi.decode(results[0], (uint256));
        assertTrue(amountOut > 0);
        assertEq(aBefore - tokenA.balanceOf(trader), 100 ether);
        assertEq(tokenB.balanceOf(trader) - bBefore, amountOut);
        assertEq(address(router).balance, 0);
        assertEq(weth.balanceOf(address(router)), 0);
    }

    function test_2_MulticallOneValueOperationAndRefundLeavesStrandedEthUntouched() public {
        // Pre-seed router with stranded ETH to verify refundETH cannot steal pre-existing balance
        vm.deal(address(router), 5 ether);

        bytes[] memory calls = new bytes[](2);
        calls[0] = _encodeExactInputSingle(address(weth), address(tokenA), trader, 0.4 ether, 1);
        calls[1] = abi.encodeWithSelector(router.refundETH.selector);

        uint256 ethBefore = trader.balance;
        uint256 aBefore = tokenA.balanceOf(trader);

        vm.prank(trader);
        bytes[] memory results = router.multicall{value: 1 ether}(calls);

        uint256 amountOut = abi.decode(results[0], (uint256));
        assertTrue(amountOut > 0);
        assertEq(tokenA.balanceOf(trader) - aBefore, amountOut);
        assertEq(ethBefore - trader.balance, 0.4 ether);
        assertEq(address(router).balance, 5 ether);
        assertEq(weth.balanceOf(address(router)), 0);
    }

    function test_3_MulticallMultipleValueSubcallsSumToBudget() public {
        bytes[] memory calls = new bytes[](2);
        calls[0] = _encodeExactInputSingle(address(weth), address(tokenA), trader, 0.4 ether, 1);
        calls[1] = _encodeExactInputSingle(address(weth), address(tokenB), trader, 0.6 ether, 1);

        uint256 ethBefore = trader.balance;
        uint256 aBefore = tokenA.balanceOf(trader);
        uint256 bBefore = tokenB.balanceOf(trader);

        vm.prank(trader);
        bytes[] memory results = router.multicall{value: 1 ether}(calls);

        uint256 outA = abi.decode(results[0], (uint256));
        uint256 outB = abi.decode(results[1], (uint256));
        assertTrue(outA > 0 && outB > 0);
        assertEq(tokenA.balanceOf(trader) - aBefore, outA);
        assertEq(tokenB.balanceOf(trader) - bBefore, outB);
        assertEq(ethBefore - trader.balance, 1 ether);
        assertEq(address(router).balance, 0);
    }

    function test_4_MulticallRepeatedValueOperationsCannotDoubleSpendMsgValue() public {
        vm.deal(address(router), 5 ether);

        bytes[] memory calls = new bytes[](2);
        calls[0] = _encodeExactInputSingle(address(weth), address(tokenA), trader, 1 ether, 1);
        calls[1] = _encodeExactInputSingle(address(weth), address(tokenB), trader, 1 ether, 1);

        uint256 ethBefore = trader.balance;
        uint256 aBefore = tokenA.balanceOf(trader);
        uint256 bBefore = tokenB.balanceOf(trader);

        vm.prank(trader);
        vm.expectRevert();
        router.multicall{value: 1 ether}(calls);

        // Partial budget overrun must also fail atomically with VALUE_MISMATCH
        bytes[] memory overrunCalls = new bytes[](2);
        overrunCalls[0] = _encodeExactInputSingle(address(weth), address(tokenA), trader, 0.6 ether, 1);
        overrunCalls[1] = _encodeExactInputSingle(address(weth), address(tokenB), trader, 0.6 ether, 1);

        vm.prank(trader);
        vm.expectRevert("ElisV3Router: VALUE_MISMATCH");
        router.multicall{value: 1 ether}(overrunCalls);

        assertEq(trader.balance, ethBefore);
        assertEq(tokenA.balanceOf(trader), aBefore);
        assertEq(tokenB.balanceOf(trader), bBefore);
        assertEq(address(router).balance, 5 ether);
    }

    function test_5_MulticallRevertedSubcallIsAtomic() public {
        bytes[] memory calls = new bytes[](2);
        calls[0] = _encodeExactInputSingle(address(weth), address(tokenA), trader, 0.5 ether, 1);
        calls[1] = _encodeExactInputSingle(address(weth), address(tokenB), trader, 0.5 ether, type(uint256).max);

        uint256 ethBefore = trader.balance;
        uint256 aBefore = tokenA.balanceOf(trader);

        vm.prank(trader);
        vm.expectRevert(ElisV3Router.V3TooLittleReceived.selector);
        router.multicall{value: 1 ether}(calls);

        assertEq(trader.balance, ethBefore);
        assertEq(tokenA.balanceOf(trader), aBefore);
        assertEq(address(router).balance, 0);
        assertEq(weth.balanceOf(address(router)), 0);
    }

    function test_6_WrapAndUnwrapWETH9() public {
        bytes[] memory calls = new bytes[](2);
        calls[0] = _encodeExactInputSingle(address(tokenA), address(weth), address(router), 10 ether, 1);
        calls[1] = abi.encodeWithSelector(router.unwrapWETH9.selector, 1, trader);

        uint256 ethBefore = trader.balance;
        uint256 aBefore = tokenA.balanceOf(trader);

        vm.startPrank(trader);
        tokenA.approve(address(router), 10 ether);
        bytes[] memory results = router.multicall(calls);
        vm.stopPrank();

        uint256 wethOut = abi.decode(results[0], (uint256));
        assertTrue(wethOut > 0);
        assertEq(aBefore - tokenA.balanceOf(trader), 10 ether);
        assertEq(trader.balance - ethBefore, wethOut);
        assertEq(weth.balanceOf(address(router)), 0);
        assertEq(address(router).balance, 0);

        vm.prank(trader);
        vm.expectRevert("ElisV3Router: UNEXPECTED_VALUE");
        router.unwrapWETH9{value: 0.1 ether}(0, trader);
    }

    function test_7_UnauthorizedAndOutOfContextCallbacksRevert() public {
        bytes memory payload = abi.encode(address(tokenA), address(tokenB), uint24(3000), trader);

        vm.prank(trader);
        vm.expectRevert("ElisV3Router: UNEXPECTED_CALLBACK");
        router.elisV3SwapCallback(1 ether, 0, payload);

        address pool = factory.getPool(address(tokenA), address(tokenB), 3000);
        vm.prank(pool);
        vm.expectRevert("ElisV3Router: UNEXPECTED_CALLBACK");
        router.elisV3SwapCallback(1 ether, 0, payload);

        bytes[] memory badCalls = new bytes[](1);
        badCalls[0] = abi.encodeWithSelector(router.elisV3SwapCallback.selector, int256(1), int256(0), payload);
        vm.prank(trader);
        vm.expectRevert("ElisV3Router: UNSUPPORTED_SUBCALL");
        router.multicall(badCalls);
    }

    function test_8_ReentrancyAttemptsRevert() public {
        // Nested multicall must be rejected
        bytes[] memory inner = new bytes[](0);
        bytes[] memory outer = new bytes[](1);
        outer[0] = abi.encodeWithSelector(router.multicall.selector, inner);

        vm.prank(trader);
        vm.expectRevert("ElisV3Router: UNSUPPORTED_SUBCALL");
        router.multicall(outer);

        // External reentrancy from ETH recipient during unwrapWETH9 inside multicall must revert
        ReentrantEthRecipient attacker = new ReentrantEthRecipient(router);
        bytes[] memory calls = new bytes[](2);
        calls[0] = _encodeExactInputSingle(address(tokenA), address(weth), address(router), 10 ether, 1);
        calls[1] = abi.encodeWithSelector(router.unwrapWETH9.selector, 1, address(attacker));

        uint256 aBefore = tokenA.balanceOf(trader);
        vm.startPrank(trader);
        tokenA.approve(address(router), 10 ether);
        vm.expectRevert("ElisV3Router: ETH_TF_FAILED");
        router.multicall(calls);
        vm.stopPrank();

        assertEq(tokenA.balanceOf(trader), aBefore);
        assertEq(address(attacker).balance, 0);
    }

    function test_9_PartialFillWhenPoolLiquidityExhaustedStillUnwrapsExactOutput() public {
        MulticallTestERC20 tokenC = new MulticallTestERC20("Token C", "TKNC");
        tokenC.mint(lpProvider, 1_000 ether);
        tokenC.mint(trader, 100 ether);

        (address t0, address t1) = address(tokenC) < address(weth)
            ? (address(tokenC), address(weth))
            : (address(weth), address(tokenC));
        address narrowPool = factory.createPool(t0, t1, 3000);
        ElisV3Pool(narrowPool).initialize(79228162514264337593543950336);

        vm.startPrank(lpProvider);
        tokenC.approve(address(positionManager), type(uint256).max);
        weth.approve(address(positionManager), type(uint256).max);
        // Narrow [-600, 600] range intentionally holds < 2 ether per side
        positionManager.mint(
            ElisV3PositionManager.MintParams({
                token0: t0,
                token1: t1,
                fee: 3000,
                tickLower: -600,
                tickUpper: 600,
                amount0Desired: 100 ether,
                amount1Desired: 100 ether,
                amount0Min: 0,
                amount1Min: 0,
                recipient: lpProvider,
                deadline: block.timestamp + 1 hours
            })
        );
        vm.stopPrank();

        bytes[] memory calls = new bytes[](2);
        calls[0] = _encodeExactInputSingle(address(tokenC), address(weth), address(router), 10 ether, 1);
        calls[1] = abi.encodeWithSelector(router.unwrapWETH9.selector, 1, trader);

        uint256 ethBefore = trader.balance;
        uint256 cBefore = tokenC.balanceOf(trader);

        vm.startPrank(trader);
        tokenC.approve(address(router), 10 ether);
        bytes[] memory results = router.multicall(calls);
        vm.stopPrank();

        uint256 wethOut = abi.decode(results[0], (uint256));
        uint256 tokenCSpent = cBefore - tokenC.balanceOf(trader);
        assertTrue(wethOut > 0 && wethOut < 2 ether);
        assertTrue(tokenCSpent > 0 && tokenCSpent < 10 ether);
        assertEq(trader.balance - ethBefore, wethOut);
        assertEq(weth.balanceOf(address(router)), 0);
        assertEq(address(router).balance, 0);
    }
}
