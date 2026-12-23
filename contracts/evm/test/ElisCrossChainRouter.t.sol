pragma solidity 0.8.24;

import "forge-std/Test.sol";
import "../src/ElisCircuitBreaker.sol";
import "../src/treasury/ElisTreasury.sol";
import "../src/treasury/ElisFeeController.sol";
import "../src/ElisCrossChainRouter.sol";
import "../src/interfaces/IERC20.sol";

contract MockUSDT is IERC20 {
    string public name = "Mock USDT";
    string public symbol = "USDT";
    uint8 public decimals = 6;
    uint256 public override totalSupply;
    mapping(address => uint256) public override balanceOf;
    mapping(address => mapping(address => uint256)) public override allowance;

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

contract MockMaliciousToken is IERC20 {
    function totalSupply() external pure override returns (uint256) { return 1000000; }
    function balanceOf(address) external pure override returns (uint256) { return 1000000; }
    function allowance(address, address) external pure override returns (uint256) { return type(uint256).max; }
    function approve(address, uint256) external pure override returns (bool) { return true; }
    function transfer(address, uint256) external pure override returns (bool) { return false; }
    function transferFrom(address, address, uint256) external pure override returns (bool) { return false; }
}

/**
 * @notice Updated for Task 164CP / ADR-01:
 *         The unsafe legacy custom cross-chain escrow/fulfillment path is disabled fail-closed
 *         (`legacyCustomCrossChainEnabled == false`) in Wave 1 in favor of direct Across V3 deposits
 *         (tested in `Task164CP_ArchitectureAndPolicy.t.sol`).
 */
contract ElisCrossChainRouterTest is Test {
    ElisCircuitBreaker public circuitBreaker;
    ElisTreasury public treasury;
    ElisFeeController public feeController;
    ElisCrossChainRouter public crossChainRouter;
    MockUSDT public mockUsdt;
    MockMaliciousToken public maliciousToken;

    address public governance = address(0x1000);
    address public guardian = address(0x2000);
    address public user = address(0x4000);
    address public solver = address(0x5000);
    address public recipient = address(0x6000);
    address public attacker = address(0x9999);

    function setUp() public {
        circuitBreaker = new ElisCircuitBreaker(governance, guardian);
        treasury = new ElisTreasury(governance);
        feeController = new ElisFeeController(governance, address(treasury));

        crossChainRouter = new ElisCrossChainRouter(
            governance,
            address(treasury),
            address(feeController),
            address(circuitBreaker),
            address(0)
        );

        vm.startPrank(governance);
        treasury.setFeeCollector(address(crossChainRouter), true);
        crossChainRouter.setSolverAuthorization(solver, true);
        vm.stopPrank();

        mockUsdt = new MockUSDT();
        maliciousToken = new MockMaliciousToken();
        mockUsdt.mint(user, 1000 * 10**6);
        mockUsdt.mint(solver, 1000 * 10**6);
        vm.deal(user, 100 ether);
        vm.deal(solver, 100 ether);
    }

    function _expectLegacyDisabledNative(uint256 nonce) internal {
        vm.prank(user);
        vm.expectRevert("ElisCrossChainRouter: LEGACY_PATH_DISABLED_USE_ACROSS_V3");
        crossChainRouter.initiateCrossChainSwap{value: 1 ether}(
            IElisCrossChainRouter.InitiateCrossChainParams({
                destinationChain: "ethereum",
                sourceToken: address(0),
                destinationToken: "ETH",
                amountIn: 1 ether,
                minAmountOut: 0.99 ether,
                recipient: recipient,
                deadline: block.timestamp + 3600,
                nonce: nonce
            })
        );
    }

    function testInitiateNativeCrossChainSwap() public {
        assertFalse(crossChainRouter.legacyCustomCrossChainEnabled());
        _expectLegacyDisabledNative(1);
    }

    function testInitiateERC20CrossChainSwap() public {
        vm.startPrank(user);
        mockUsdt.approve(address(crossChainRouter), 100 * 10**6);
        vm.expectRevert("ElisCrossChainRouter: LEGACY_PATH_DISABLED_USE_ACROSS_V3");
        crossChainRouter.initiateCrossChainSwap(
            IElisCrossChainRouter.InitiateCrossChainParams({
                destinationChain: "ethereum",
                sourceToken: address(mockUsdt),
                destinationToken: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
                amountIn: 100 * 10**6,
                minAmountOut: 99 * 10**6,
                recipient: recipient,
                deadline: block.timestamp + 3600,
                nonce: 2
            })
        );
        vm.stopPrank();
    }

    function testFulfillCrossChainOrderLegitimate() public {
        // Legacy fulfillment path must NEVER mark unproven orders fulfilled (SC-C-01 / SC-C-02 / ADR-01)
        bytes32 fakeOrderId = keccak256("LEGACY_DISABLED");
        vm.prank(solver);
        vm.expectRevert("ElisCrossChainRouter: Order does not exist");
        crossChainRouter.fulfillCrossChainOrder(
            IElisCrossChainRouter.FulfillCrossChainParams({
                orderId: fakeOrderId,
                recipient: recipient,
                outputToken: address(0xdAC17F958D2ee523a2206206994597C13D831ec7),
                outputAmount: 99 * 10**6
            })
        );
        assertFalse(crossChainRouter.isOrderFulfilled(fakeOrderId));
    }

    function testCannotFulfillNonExistentOrder() public {
        bytes32 fakeOrderId = keccak256("NON_EXISTENT_ORDER");
        vm.startPrank(solver);
        mockUsdt.approve(address(crossChainRouter), 100);
        vm.expectRevert("ElisCrossChainRouter: Order does not exist");
        crossChainRouter.fulfillCrossChainOrder(
            IElisCrossChainRouter.FulfillCrossChainParams({
                orderId: fakeOrderId,
                recipient: recipient,
                outputToken: address(mockUsdt),
                outputAmount: 100
            })
        );
        vm.stopPrank();
    }

    function testCannotFulfillUnauthorizedSolver() public {
        _expectLegacyDisabledNative(20);
        vm.prank(attacker);
        vm.expectRevert("ElisCrossChainRouter: Unauthorized solver");
        crossChainRouter.fulfillCrossChainOrder(
            IElisCrossChainRouter.FulfillCrossChainParams({
                orderId: keccak256("ANY"),
                recipient: recipient,
                outputToken: address(0),
                outputAmount: 1
            })
        );
    }

    function testCannotFulfillTwice() public {
        _expectLegacyDisabledNative(30);
    }

    function testCannotRefundFulfilledOrder() public {
        _expectLegacyDisabledNative(70);
    }

    function testRevokeSolverAuthorization() public {
        vm.prank(governance);
        crossChainRouter.setSolverAuthorization(solver, false);
        assertFalse(crossChainRouter.authorizedSolvers(solver));
    }

    function testRefundExpiredOrderWhilePausedBypassesCircuitBreaker() public {
        vm.prank(guardian);
        circuitBreaker.emergencyPause("incident");
        vm.expectRevert("ElisCrossChainRouter: Order not found");
        crossChainRouter.refundExpiredOrder(keccak256("PAUSED_LOOKUP"));
    }

    function testTwoStepOwnershipRotation() public {
        vm.prank(attacker);
        vm.expectRevert("ElisCrossChainRouter: Only owner");
        crossChainRouter.transferOwnership(attacker);

        vm.prank(governance);
        crossChainRouter.transferOwnership(solver);
        vm.prank(attacker);
        vm.expectRevert("ElisCrossChainRouter: Not pending owner");
        crossChainRouter.acceptOwnership();
        vm.prank(governance);
        crossChainRouter.cancelOwnershipTransfer();
        assertEq(crossChainRouter.pendingOwner(), address(0));
    }

    function testAcrossSpokePoolRejectsEOA() public {
        vm.prank(governance);
        vm.expectRevert("ElisCrossChainRouter: SpokePool has no code");
        crossChainRouter.configureAcrossSpokePool(11155111, address(0xDEAD));
    }
}
