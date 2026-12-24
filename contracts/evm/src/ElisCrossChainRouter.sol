pragma solidity 0.8.24;

import "./interfaces/IERC20.sol";
import "./interfaces/IWETH9.sol";
import "./interfaces/IElisCrossChainRouter.sol";
import "./interfaces/IPermit2.sol";
import "./interfaces/IAcrossV3SpokePool.sol";
import "./security/ElisTokenPolicy.sol";
import "./treasury/ElisTreasury.sol";
import "./treasury/ElisFeeController.sol";
import "./ElisCircuitBreaker.sol";

contract ElisCrossChainRouter is IElisCrossChainRouter {
    bytes32 public constant ORDER_TYPEHASH = keccak256(
        "CrossChainOrder(address user,address sourceToken,uint256 amountIn,string destinationChain,string destinationToken,uint256 minAmountOut,address recipient,uint256 nonce,uint256 deadline)"
    );

    ElisTreasury public immutable treasury;
    ElisFeeController public immutable feeController;
    ElisCircuitBreaker public immutable circuitBreaker;
    IPermit2 public immutable permit2;
    address public owner;
    address public pendingOwner;

    // Task 164CP / ADR-01: Wave 1 Across V3 direct configuration & legacy fail-closed gate
    bool public legacyCustomCrossChainEnabled = false;
    mapping(uint256 => address) public acrossSpokePools;
    mapping(uint256 => address) public acrossWrappedNative;
    mapping(uint256 => bool) public supportedDestinationChains;
    mapping(address => bool) public supportedAcrossTokens;

    uint256 private _status;
    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;

    mapping(bytes32 => CrossChainOrder) private _orders;
    mapping(address => mapping(uint256 => bool)) public executedNonces;
    mapping(bytes32 => bool) public fulfilledOrders;
    mapping(bytes32 => bool) public refundedOrders;
    mapping(address => bool) public authorizedSolvers;

    event SolverAuthorizationUpdated(address indexed solver, bool isAuthorized);
    event OwnershipTransferInitiated(address indexed currentOwner, address indexed pendingOwner);
    event OwnershipTransferCancelled(address indexed currentOwner, address indexed cancelledPendingOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event AcrossSpokePoolConfigured(uint256 indexed chainId, address indexed spokePool);
    event AcrossWrappedNativeConfigured(uint256 indexed chainId, address indexed wrappedNative);
    event DestinationChainConfigured(uint256 indexed chainId, bool supported);
    event AcrossTokenConfigured(address indexed token, bool supported);
    event AcrossV3DepositInitiated(
        bytes32 indexed depositKey,
        address indexed user,
        address indexed recipient,
        address spokePool,
        address inputToken,
        address outputToken,
        uint256 inputAmount,
        uint256 outputAmount,
        uint256 destinationChainId,
        uint32 quoteTimestamp,
        uint32 fillDeadline
    );

    modifier nonReentrant() {
        _enterNonReentrant();
        _;
        _exitNonReentrant();
    }

    modifier whenNotPaused() {
        _checkNotPaused();
        _;
    }

    modifier checkDeadline(uint256 deadline) {
        _checkDeadline(deadline);
        _;
    }

    modifier onlyOwner() {
        _checkOwner();
        _;
    }

    function _enterNonReentrant() private {
        require(_status != _ENTERED, "ElisCrossChainRouter: Reentrant call");
        _status = _ENTERED;
    }

    function _exitNonReentrant() private {
        _status = _NOT_ENTERED;
    }

    function _checkNotPaused() private view {
        if (address(circuitBreaker) != address(0)) {
            require(!circuitBreaker.isPaused(), "ElisCrossChainRouter: Circuit breaker active");
        }
    }

    function _checkDeadline(uint256 deadline) private view {
        require(block.timestamp <= deadline, "ElisCrossChainRouter: Order deadline expired");
    }

    function _checkOwner() private view {
        require(msg.sender == owner, "ElisCrossChainRouter: Only owner");
    }

    constructor(
        address _owner,
        address _treasury,
        address _feeController,
        address _circuitBreaker,
        address _permit2
    ) {
        require(_owner != address(0), "ElisCrossChainRouter: Zero owner");
        owner = _owner;
        treasury = _treasury != address(0) ? ElisTreasury(payable(_treasury)) : ElisTreasury(payable(address(0)));
        feeController = _feeController != address(0) ? ElisFeeController(_feeController) : ElisFeeController(address(0));
        circuitBreaker = _circuitBreaker != address(0) ? ElisCircuitBreaker(_circuitBreaker) : ElisCircuitBreaker(address(0));
        permit2 = IPermit2(_permit2);
        _status = _NOT_ENTERED;
    }

    receive() external payable {
        address wrappedNative = acrossWrappedNative[block.chainid];
        require(wrappedNative != address(0) && msg.sender == wrappedNative, "ElisCrossChainRouter: Direct ETH rejected");
    }

    function setSolverAuthorization(address solver, bool isAuthorized) external onlyOwner {
        require(solver != address(0), "ElisCrossChainRouter: Zero solver");
        authorizedSolvers[solver] = isAuthorized;
        emit SolverAuthorizationUpdated(solver, isAuthorized);
    }

    // Task 164CP / ADR-04: Two-step ownership rotation
    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "ElisCrossChainRouter: Zero owner");
        require(newOwner != owner, "ElisCrossChainRouter: Same owner");
        pendingOwner = newOwner;
        emit OwnershipTransferInitiated(owner, newOwner);
    }

    function cancelOwnershipTransfer() external onlyOwner {
        address cancelled = pendingOwner;
        require(cancelled != address(0), "ElisCrossChainRouter: No pending transfer");
        pendingOwner = address(0);
        emit OwnershipTransferCancelled(owner, cancelled);
    }

    function acceptOwnership() external {
        address pending = pendingOwner;
        require(pending != address(0) && msg.sender == pending, "ElisCrossChainRouter: Not pending owner");
        address prev = owner;
        owner = pending;
        pendingOwner = address(0);
        emit OwnershipTransferred(prev, pending);
    }

    // Task 164CP / ADR-01: Across V3 direct configuration (strictly owner-gated)
    function configureAcrossSpokePool(uint256 chainId, address spokePool) external onlyOwner {
        require(chainId != 0, "ElisCrossChainRouter: Invalid chainId");
        if (spokePool != address(0)) {
            require(spokePool.code.length > 0, "ElisCrossChainRouter: SpokePool has no code");
        }
        acrossSpokePools[chainId] = spokePool;
        emit AcrossSpokePoolConfigured(chainId, spokePool);
    }

    function configureAcrossWrappedNative(uint256 chainId, address wrappedNative) external onlyOwner {
        require(chainId != 0, "ElisCrossChainRouter: Invalid chainId");
        if (wrappedNative != address(0)) {
            ElisTokenPolicy.requireContractToken(wrappedNative);
        }
        acrossWrappedNative[chainId] = wrappedNative;
        emit AcrossWrappedNativeConfigured(chainId, wrappedNative);
    }

    function configureDestinationChain(uint256 chainId, bool supported) external onlyOwner {
        require(chainId != 0 && chainId != block.chainid, "ElisCrossChainRouter: Invalid destination chain");
        supportedDestinationChains[chainId] = supported;
        emit DestinationChainConfigured(chainId, supported);
    }

    function configureAcrossToken(address token, bool supported) external onlyOwner {
        // Task 164CX / Workstream C: Live Across V3 SpokePool.depositV3 requires WETH (not address(0)).
        // Never allow address(0) to be allowlisted as a raw inputToken.
        if (supported) {
            ElisTokenPolicy.requireContractToken(token);
        }
        supportedAcrossTokens[token] = supported;
        emit AcrossTokenConfigured(token, supported);
    }

    // Task 164CP / ADR-01: Struct keeps stack shallow under Solc 0.8.24 (via_ir=false)
    struct AcrossV3DepositParams {
        address inputToken;
        address outputToken;
        uint256 inputAmount;
        uint256 outputAmount;
        uint256 destinationChainId;
        address recipient;
        address exclusiveRelayer;
        uint32 quoteTimestamp;
        uint32 fillDeadline;
        uint32 exclusivityDeadline;
        uint256 nonce;
        bytes message;
    }

    /**
     * @notice Wave 1 Across V3 direct deposit boundary (Task 164CP / ADR-01).
     *         Uses ONLY the authoritative `IAcrossV3SpokePool.depositV3` selector.
     *         Does NOT claim destination settlement or fabricate proofs.
     *         Enforces exact balance-delta token compatibility (no FoT/rebasing).
     */
    function initiateAcrossV3Deposit(AcrossV3DepositParams calldata params)
        external
        payable
        nonReentrant
        whenNotPaused
        returns (bytes32 depositKey)
    {
        address spokePool = acrossSpokePools[block.chainid];
        require(spokePool != address(0) && spokePool.code.length > 0, "ElisCrossChainRouter: SpokePool unconfigured");
        require(params.destinationChainId != block.chainid && supportedDestinationChains[params.destinationChainId], "ElisCrossChainRouter: Unsupported destination");
        require(params.inputAmount > 0 && params.outputAmount > 0, "ElisCrossChainRouter: Zero amount");
        require(params.recipient != address(0), "ElisCrossChainRouter: Zero recipient");
        require(params.quoteTimestamp <= block.timestamp, "ElisCrossChainRouter: Future quote");
        require(params.fillDeadline > block.timestamp, "ElisCrossChainRouter: Expired fill deadline");
        require(params.exclusivityDeadline == 0 || params.exclusivityDeadline <= params.fillDeadline, "ElisCrossChainRouter: Invalid exclusivity deadline");
        require(!executedNonces[msg.sender][params.nonce], "ElisCrossChainRouter: Nonce already used");

        bool isNativeWrap = (params.inputToken == address(0));
        address effectiveInputToken = params.inputToken;
        if (isNativeWrap) {
            require(msg.value == params.inputAmount, "ElisCrossChainRouter: Mismatched msg.value");
            address wrappedNative = acrossWrappedNative[block.chainid];
            require(wrappedNative != address(0), "ElisCrossChainRouter: ZERO_INPUT_TOKEN_UNSUPPORTED");
            ElisTokenPolicy.requireContractToken(wrappedNative);
            effectiveInputToken = wrappedNative;
        } else {
            require(msg.value == 0, "ElisCrossChainRouter: Unexpected ETH value");
        }
        require(supportedAcrossTokens[effectiveInputToken], "ElisCrossChainRouter: Unsupported input token");

        executedNonces[msg.sender][params.nonce] = true;
        depositKey = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                msg.sender,
                effectiveInputToken,
                params.outputToken,
                params.inputAmount,
                params.outputAmount,
                params.destinationChainId,
                params.recipient,
                params.nonce,
                params.fillDeadline
            )
        );

        uint256 balBefore = IERC20(effectiveInputToken).balanceOf(address(this));
        if (isNativeWrap) {
            IWETH9(effectiveInputToken).deposit{value: params.inputAmount}();
            require(
                IERC20(effectiveInputToken).balanceOf(address(this)) - balBefore == params.inputAmount,
                "ElisCrossChainRouter: WETH wrap mismatch"
            );
        } else {
            ElisTokenPolicy.safeTransferFromExact(effectiveInputToken, msg.sender, address(this), params.inputAmount);
        }

        _approveAndCallAcrossDepositV3(spokePool, params, effectiveInputToken, balBefore);
        _emitAcrossV3Deposit(depositKey, spokePool, effectiveInputToken, params);
    }

    function _approveAndCallAcrossDepositV3(
        address spokePool,
        AcrossV3DepositParams memory p,
        address effectiveInputToken,
        uint256 balBefore
    ) private {
        ElisTokenPolicy.safeApprove(effectiveInputToken, spokePool, p.inputAmount);
        // Always pass ethValue=0 with WETH/ERC-20 inputToken to prevent double-wrapping or raw ETH loss.
        _callAcrossDepositV3(spokePool, p, effectiveInputToken, 0);
        ElisTokenPolicy.safeApprove(effectiveInputToken, spokePool, 0);
        require(
            IERC20(effectiveInputToken).balanceOf(address(this)) == balBefore,
            "ElisCrossChainRouter: Residual token balance"
        );
    }

    function _callAcrossDepositV3(
        address spokePool,
        AcrossV3DepositParams memory p,
        address effectiveInputToken,
        uint256 ethValue
    ) private {
        bytes memory callData = abi.encodeWithSelector(
            IAcrossV3SpokePool.depositV3.selector,
            msg.sender,
            p.recipient,
            effectiveInputToken,
            p.outputToken,
            p.inputAmount,
            p.outputAmount,
            p.destinationChainId,
            p.exclusiveRelayer,
            p.quoteTimestamp,
            p.fillDeadline,
            p.exclusivityDeadline,
            p.message
        );
        (bool ok, ) = spokePool.call{value: ethValue}(callData);
        require(ok, "ElisCrossChainRouter: ACROSS_DEPOSIT_FAILED");
    }

    function _emitAcrossV3Deposit(
        bytes32 depositKey,
        address spokePool,
        address effectiveInputToken,
        AcrossV3DepositParams calldata p
    ) private {
        emit AcrossV3DepositInitiated(
            depositKey,
            msg.sender,
            p.recipient,
            spokePool,
            effectiveInputToken,
            p.outputToken,
            p.inputAmount,
            p.outputAmount,
            p.destinationChainId,
            p.quoteTimestamp,
            p.fillDeadline
        );
    }

    function _safeTransfer(address token, address to, uint256 value) internal {
        ElisTokenPolicy.safeTransfer(token, to, value);
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) internal {
        ElisTokenPolicy.safeTransferFromExact(token, from, to, value);
    }

    function _safeApprove(address token, address spender, uint256 value) internal {
        ElisTokenPolicy.safeApprove(token, spender, value);
    }

    function _parseAddress(string memory str) internal pure returns (bool success, address parsed) {
        bytes memory b = bytes(str);
        if (b.length != 42 || b[0] != "0" || (b[1] != "x" && b[1] != "X")) {
            return (false, address(0));
        }
        uint160 res = 0;
        for (uint256 i = 2; i < 42; i++) {
            uint8 c = uint8(b[i]);
            uint8 val;
            if (c >= 48 && c <= 57) {
                val = c - 48;
            } else if (c >= 65 && c <= 70) {
                val = c - 65 + 10;
            } else if (c >= 97 && c <= 102) {
                val = c - 97 + 10;
            } else {
                return (false, address(0));
            }
            res = (res << 4) | val;
        }
        return (true, address(res));
    }

    function _validateDestinationToken(string memory expectedToken, address actualToken) internal pure returns (bool) {
        (bool isAddress, address parsedAddr) = _parseAddress(expectedToken);
        if (isAddress) {
            if (actualToken == address(0)) {
                return (parsedAddr == address(0) || parsedAddr == address(0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE));
            }
            return parsedAddr == actualToken;
        }
        bytes32 expectedHash = keccak256(bytes(expectedToken));
        if (actualToken == address(0)) {
            return (
                expectedHash == keccak256(bytes("ETH")) ||
                expectedHash == keccak256(bytes("POL")) ||
                expectedHash == keccak256(bytes("MATIC")) ||
                expectedHash == keccak256(bytes("AVAX")) ||
                expectedHash == keccak256(bytes("BNB")) ||
                expectedHash == keccak256(bytes("NATIVE"))
            );
        }
        return false;
    }

    function hashOrder(
        address user,
        address sourceToken,
        uint256 amountIn,
        string memory destinationChain,
        string memory destinationToken,
        uint256 minAmountOut,
        address recipient,
        uint256 nonce,
        uint256 deadline
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                ORDER_TYPEHASH,
                user,
                sourceToken,
                amountIn,
                keccak256(bytes(destinationChain)),
                keccak256(bytes(destinationToken)),
                minAmountOut,
                recipient,
                nonce,
                deadline
            )
        );
    }

    function initiateCrossChainSwap(InitiateCrossChainParams calldata params)
        external
        payable
        override
        nonReentrant
        whenNotPaused
        checkDeadline(params.deadline)
        returns (bytes32 orderId)
    {
        require(legacyCustomCrossChainEnabled, "ElisCrossChainRouter: LEGACY_PATH_DISABLED_USE_ACROSS_V3");
        require(params.amountIn > 0, "ElisCrossChainRouter: Zero input amount");
        require(params.recipient != address(0), "ElisCrossChainRouter: Zero recipient");
        require(!executedNonces[msg.sender][params.nonce], "ElisCrossChainRouter: Nonce already used");

        orderId = hashOrder(
            msg.sender,
            params.sourceToken,
            params.amountIn,
            params.destinationChain,
            params.destinationToken,
            params.minAmountOut,
            params.recipient,
            params.nonce,
            params.deadline
        );

        require(_orders[orderId].orderId == bytes32(0), "ElisCrossChainRouter: Order already exists");

        executedNonces[msg.sender][params.nonce] = true;

        (uint256 protocolFee, uint256 netDeposit) = _handleDeposit(params.sourceToken, params.amountIn);

        _storeCrossChainOrder(orderId, msg.sender, params, netDeposit, protocolFee);

        _emitCrossChainOrderInitiated(orderId, msg.sender, params, protocolFee);
    }

    function _handleDeposit(
        address sourceToken,
        uint256 amountIn
    ) private returns (uint256 protocolFee, uint256 netDeposit) {
        if (address(feeController) != address(0)) {
            protocolFee = feeController.calculateCrossChainFee(amountIn);
        }
        netDeposit = amountIn - protocolFee;

        if (sourceToken == address(0)) {
            require(msg.value == amountIn, "ElisCrossChainRouter: Mismatched msg.value");
            if (protocolFee > 0 && address(treasury) != address(0)) {
                treasury.depositNativeFee{value: protocolFee}();
            }
        } else {
            require(msg.value == 0, "ElisCrossChainRouter: Unexpected ETH value");
            _safeTransferFrom(sourceToken, msg.sender, address(this), amountIn);
            if (protocolFee > 0 && address(treasury) != address(0)) {
                _safeApprove(sourceToken, address(treasury), protocolFee);
                treasury.depositERC20Fee(sourceToken, protocolFee);
            }
        }
    }

    function _storeCrossChainOrder(
        bytes32 orderId,
        address user,
        InitiateCrossChainParams calldata params,
        uint256 netDeposit,
        uint256 protocolFee
    ) private {
        _orders[orderId] = CrossChainOrder({
            orderId: orderId,
            user: user,
            sourceToken: params.sourceToken,
            amountIn: netDeposit,
            destinationChain: params.destinationChain,
            destinationToken: params.destinationToken,
            minAmountOut: params.minAmountOut,
            recipient: params.recipient,
            nonce: params.nonce,
            deadline: params.deadline,
            feePaid: protocolFee,
            timestamp: block.timestamp
        });
    }

    function _emitCrossChainOrderInitiated(
        bytes32 orderId,
        address user,
        InitiateCrossChainParams calldata params,
        uint256 protocolFee
    ) private {
        emit CrossChainOrderInitiated(
            orderId,
            user,
            params.destinationChain,
            params.sourceToken,
            params.destinationToken,
            params.amountIn,
            params.minAmountOut,
            params.recipient,
            params.nonce,
            params.deadline,
            protocolFee
        );
    }

    function fulfillCrossChainOrder(FulfillCrossChainParams calldata params)
        external
        payable
        override
        nonReentrant
        whenNotPaused
    {
        require(authorizedSolvers[msg.sender], "ElisCrossChainRouter: Unauthorized solver");

        CrossChainOrder storage order = _orders[params.orderId];
        require(order.orderId != bytes32(0), "ElisCrossChainRouter: Order does not exist");
        require(!fulfilledOrders[params.orderId], "ElisCrossChainRouter: Order already fulfilled");
        require(!refundedOrders[params.orderId], "ElisCrossChainRouter: Order already refunded");
        require(block.timestamp <= order.deadline, "ElisCrossChainRouter: Order deadline expired");

        require(params.recipient != address(0), "ElisCrossChainRouter: Zero recipient");
        require(params.recipient == order.recipient, "ElisCrossChainRouter: Recipient mismatch");

        require(params.outputAmount > 0, "ElisCrossChainRouter: Zero output amount");
        require(params.outputAmount >= order.minAmountOut, "ElisCrossChainRouter: Output below minimum");

        require(
            _validateDestinationToken(order.destinationToken, params.outputToken),
            "ElisCrossChainRouter: Destination token mismatch"
        );

        if (params.outputToken != address(0)) {
            require(params.outputToken.code.length > 0, "ElisCrossChainRouter: Token has no code");
        }

        // Fail-closed containment (Task 164CN / SC-C-01 & SC-C-02):
        // Cross-chain destination settlement proof and solver escrow-release economics are
        // not yet implemented in this contract. Block fulfillment until an approved ADR
        // defines cryptographic destination proof and escrow settlement semantics.
        revert("ElisCrossChainRouter: DESTINATION_PROOF_REQUIRED_NOT_IMPLEMENTED");
    }

    function refundExpiredOrder(bytes32 orderId)
        external
        override
        nonReentrant
    {
        CrossChainOrder storage order = _orders[orderId];
        require(order.orderId != bytes32(0), "ElisCrossChainRouter: Order not found");
        require(!fulfilledOrders[orderId], "ElisCrossChainRouter: Order already fulfilled");
        require(!refundedOrders[orderId], "ElisCrossChainRouter: Order already refunded");
        require(block.timestamp > order.deadline, "ElisCrossChainRouter: Deadline not passed");

        refundedOrders[orderId] = true;

        if (order.sourceToken == address(0)) {
            (bool success, ) = order.user.call{value: order.amountIn}("");
            require(success, "ElisCrossChainRouter: Native refund failed");
        } else {
            _safeTransfer(order.sourceToken, order.user, order.amountIn);
        }

        emit CrossChainOrderRefunded(orderId, order.user, order.sourceToken, order.amountIn);
    }

    function getOrder(bytes32 orderId) external view override returns (CrossChainOrder memory) {
        return _orders[orderId];
    }

    function isOrderFulfilled(bytes32 orderId) external view override returns (bool) {
        return fulfilledOrders[orderId];
    }

    function isOrderRefunded(bytes32 orderId) external view override returns (bool) {
        return refundedOrders[orderId];
    }
}
