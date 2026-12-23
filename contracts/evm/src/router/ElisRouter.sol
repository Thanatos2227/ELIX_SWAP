pragma solidity 0.8.24;

import "../interfaces/IERC20.sol";
import "../interfaces/IWETH9.sol";
import "../security/ElisTokenPolicy.sol";
import "../ElisCircuitBreaker.sol";
import "../treasury/ElisTreasury.sol";
import "../treasury/ElisFeeController.sol";
import "../v1/ElisV1Router.sol";
import "../v2/ElisV2Router.sol";
import "../v3/ElisV3Router.sol";

contract ElisRouter {
    enum ProtocolTier { AUTO, ELIS_V1, ELIS_V2, ELIS_V3 }

    address public governance;
    address public pendingGovernance;
    address public immutable WETH9;
    ElisTreasury public immutable treasury;
    ElisFeeController public immutable feeController;
    ElisCircuitBreaker public circuitBreaker;

    ElisV1Router public v1Router;
    ElisV2Router public v2Router;
    ElisV3Router public v3Router;

    uint256 private _unlocked = 1;
    modifier nonReentrant() {
        require(_unlocked == 1, "ElisRouter: REENTRANT");
        _unlocked = 0;
        _;
        _unlocked = 1;
    }

    modifier ensure(uint256 deadline) {
        require(deadline >= block.timestamp, "ElisRouter: EXPIRED");
        _;
    }

    modifier whenNotPaused() {
        if (address(circuitBreaker) != address(0)) {
            require(!circuitBreaker.isPaused(), "ElisRouter: PAUSED");
        }
        _;
    }

    event GovernanceTransferInitiated(address indexed currentGovernance, address indexed pendingGovernance);
    event GovernanceTransferCancelled(address indexed currentGovernance, address indexed cancelledPendingGovernance);
    event GovernanceTransferred(address indexed previousGovernance, address indexed newGovernance);
    event CircuitBreakerUpdated(address indexed previousCircuitBreaker, address indexed newCircuitBreaker);

    struct SwapParams {
        ProtocolTier protocol;
        address tokenIn;
        address tokenOut;
        uint24 feeTier;
        uint256 amountIn;
        uint256 amountOutMinimum;
        address recipient;
        uint256 deadline;
    }

    event ProtocolSwap(
        address indexed sender,
        address indexed recipient,
        address indexed tokenIn,
        address tokenOut,
        ProtocolTier protocol,
        uint256 amountIn,
        uint256 amountOut,
        uint256 protocolFee
    );

    constructor(
        address _governance,
        address _weth9,
        address _treasury,
        address _feeController,
        address _v1Router,
        address _v2Router,
        address _v3Router
    ) {
        require(_governance != address(0), "ElisRouter: Zero governance");
        require(_weth9 != address(0), "ElisRouter: Zero WETH");
        require(_treasury != address(0), "ElisRouter: Zero treasury");
        require(_feeController != address(0), "ElisRouter: Zero feeController");

        governance = _governance;
        WETH9 = _weth9;
        treasury = ElisTreasury(payable(_treasury));
        feeController = ElisFeeController(_feeController);

        v1Router = ElisV1Router(payable(_v1Router));
        v2Router = ElisV2Router(payable(_v2Router));
        v3Router = ElisV3Router(payable(_v3Router));
    }

    receive() external payable {}

    function setRouters(address _v1, address _v2, address _v3) external {
        require(msg.sender == governance, "ElisRouter: ONLY_GOVERNANCE");
        if (_v1 != address(0)) v1Router = ElisV1Router(payable(_v1));
        if (_v2 != address(0)) v2Router = ElisV2Router(payable(_v2));
        if (_v3 != address(0)) v3Router = ElisV3Router(payable(_v3));
    }

    function setCircuitBreaker(address _cb) external {
        require(msg.sender == governance, "ElisRouter: ONLY_GOVERNANCE");
        if (_cb != address(0)) {
            require(_cb.code.length > 0, "ElisRouter: CB_NO_CODE");
        }
        emit CircuitBreakerUpdated(address(circuitBreaker), _cb);
        circuitBreaker = ElisCircuitBreaker(_cb);
    }

    function disableRouter(ProtocolTier tier) external {
        require(msg.sender == governance, "ElisRouter: ONLY_GOVERNANCE");
        if (tier == ProtocolTier.ELIS_V1) v1Router = ElisV1Router(payable(address(0)));
        else if (tier == ProtocolTier.ELIS_V2) v2Router = ElisV2Router(payable(address(0)));
        else if (tier == ProtocolTier.ELIS_V3) v3Router = ElisV3Router(payable(address(0)));
        else revert("ElisRouter: UNSUPPORTED_PROTOCOL");
    }

    // Task 164CP / ADR-04: Two-step governance rotation (closes SC-M-03)
    function transferGovernance(address newGovernance) external {
        require(msg.sender == governance, "ElisRouter: ONLY_GOVERNANCE");
        require(newGovernance != address(0), "ElisRouter: ZERO_GOVERNANCE");
        require(newGovernance != governance, "ElisRouter: SAME_GOVERNANCE");
        pendingGovernance = newGovernance;
        emit GovernanceTransferInitiated(governance, newGovernance);
    }

    function cancelGovernanceTransfer() external {
        require(msg.sender == governance, "ElisRouter: ONLY_GOVERNANCE");
        address cancelled = pendingGovernance;
        require(cancelled != address(0), "ElisRouter: NO_PENDING_TRANSFER");
        pendingGovernance = address(0);
        emit GovernanceTransferCancelled(governance, cancelled);
    }

    function acceptGovernance() external {
        address pending = pendingGovernance;
        require(pending != address(0) && msg.sender == pending, "ElisRouter: NOT_PENDING_GOVERNANCE");
        address prev = governance;
        governance = pending;
        pendingGovernance = address(0);
        emit GovernanceTransferred(prev, pending);
    }

    function swap(SwapParams calldata params)
        external
        payable
        nonReentrant
        whenNotPaused
        ensure(params.deadline)
        returns (uint256 amountOut)
    {
        require(params.amountIn > 0, "ElisRouter: ZERO_AMOUNT_IN");
        require(params.recipient != address(0), "ElisRouter: ZERO_RECIPIENT");

        bool isNativeIn = msg.value > 0;
        if (isNativeIn) {
            require(
                params.tokenIn == WETH9 || params.tokenIn == address(0),
                "ElisRouter: NATIVE_TOKEN_MISMATCH"
            );
            require(msg.value == params.amountIn, "ElisRouter: VALUE_MISMATCH");
            IWETH9(WETH9).deposit{value: msg.value}();
        } else {
            _safeTransferFrom(params.tokenIn, msg.sender, address(this), params.amountIn);
        }

        uint256 feeBps = feeController.protocolFeeBps();
        uint256 protocolFee = (params.amountIn * feeBps) / 10000;
        uint256 swapAmountIn = params.amountIn - protocolFee;

        address actualTokenIn = isNativeIn ? WETH9 : params.tokenIn;

        if (protocolFee > 0) {
            _safeApprove(actualTokenIn, address(treasury), protocolFee);
            treasury.depositERC20Fee(actualTokenIn, protocolFee);
        }

        if (params.protocol == ProtocolTier.ELIS_V1 || (params.protocol == ProtocolTier.AUTO && address(v1Router) != address(0))) {
            amountOut = _swapV1(actualTokenIn, params.tokenOut, swapAmountIn, params.amountOutMinimum, params.recipient, params.deadline);
        } else if (params.protocol == ProtocolTier.ELIS_V2 || (params.protocol == ProtocolTier.AUTO && address(v2Router) != address(0))) {
            amountOut = _swapV2(actualTokenIn, params.tokenOut, params.feeTier, swapAmountIn, params.amountOutMinimum, params.recipient, params.deadline);
        } else if (params.protocol == ProtocolTier.ELIS_V3) {
            amountOut = _swapV3(actualTokenIn, params.tokenOut, params.feeTier, swapAmountIn, params.amountOutMinimum, params.recipient, params.deadline);
        } else {
            revert("ElisRouter: UNSUPPORTED_PROTOCOL");
        }

        require(amountOut >= params.amountOutMinimum, "ElisRouter: INSUFFICIENT_OUTPUT_AMOUNT");

        emit ProtocolSwap(
            msg.sender,
            params.recipient,
            actualTokenIn,
            params.tokenOut,
            params.protocol,
            params.amountIn,
            amountOut,
            protocolFee
        );
    }

    function _swapV1(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        uint256 amountOutMinimum,
        address recipient,
        uint256 deadline
    ) private returns (uint256) {
        require(address(v1Router) != address(0), "ElisRouter: V1_ROUTER_DISABLED");
        _safeApprove(tokenIn, address(v1Router), amountIn);
        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;
        uint256[] memory amounts = v1Router.swapExactTokensForTokens(
            amountIn,
            amountOutMinimum,
            path,
            recipient,
            deadline
        );
        return amounts[1];
    }

    function _swapV2(
        address tokenIn,
        address tokenOut,
        uint24 feeTier,
        uint256 amountIn,
        uint256 amountOutMinimum,
        address recipient,
        uint256 deadline
    ) private returns (uint256) {
        require(address(v2Router) != address(0), "ElisRouter: V2_ROUTER_DISABLED");
        _safeApprove(tokenIn, address(v2Router), amountIn);
        address[] memory path = new address[](2);
        path[0] = tokenIn;
        path[1] = tokenOut;
        uint24[] memory feePath = new uint24[](1);
        feePath[0] = feeTier > 0 ? feeTier : 30;
        uint256[] memory amounts = v2Router.swapExactTokensForTokens(
            amountIn,
            amountOutMinimum,
            path,
            feePath,
            recipient,
            deadline
        );
        return amounts[1];
    }

    function _swapV3(
        address tokenIn,
        address tokenOut,
        uint24 feeTier,
        uint256 amountIn,
        uint256 amountOutMinimum,
        address recipient,
        uint256 deadline
    ) private returns (uint256) {
        require(address(v3Router) != address(0), "ElisRouter: V3_ROUTER_DISABLED");
        _safeApprove(tokenIn, address(v3Router), amountIn);
        return v3Router.exactInputSingle(
            ElisV3Router.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: feeTier > 0 ? feeTier : 3000,
                recipient: recipient,
                deadline: deadline,
                amountIn: amountIn,
                amountOutMinimum: amountOutMinimum,
                sqrtPriceLimitX96: 0
            })
        );
    }

    function _safeTransfer(address token, address to, uint256 value) private {
        (bool success, bytes memory data) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, to, value));
        require(success && (data.length == 0 || abi.decode(data, (bool))), "ElisRouter: TF_FAILED");
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) private {
        ElisTokenPolicy.safeTransferFromExact(token, from, to, value);
    }

    function _safeApprove(address token, address spender, uint256 value) private {
        ElisTokenPolicy.safeApprove(token, spender, value);
    }
}
