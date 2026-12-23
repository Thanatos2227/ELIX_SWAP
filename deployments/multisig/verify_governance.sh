#!/usr/bin/env bash
set -euo pipefail

# Sepolia Wave 1 (chainId 11155111) Fail-Closed Governance & Role Parity Verification Script
# NOTE: Read-only inspection only. Do NOT run with synthetic/placeholder or Anvil addresses.

: "${RPC_URL:?Set RPC_URL to verified Sepolia HTTPS read endpoint}"
: "${GOVERNANCE_MULTISIG:?Set GOVERNANCE_MULTISIG to human-controlled Sepolia Safe address}"
: "${EMERGENCY_GUARDIAN:?Set EMERGENCY_GUARDIAN to distinct non-Anvil Sepolia guardian address}"
: "${WETH_ADDRESS:?Set WETH_ADDRESS to verified Sepolia WETH9 address}"
: "${ELIS_TREASURY_ADDRESS:?Set ELIS_TREASURY_ADDRESS}"
: "${ELIS_CIRCUIT_BREAKER_ADDRESS:?Set ELIS_CIRCUIT_BREAKER_ADDRESS}"
: "${ELIS_FEE_CONTROLLER_ADDRESS:?Set ELIS_FEE_CONTROLLER_ADDRESS}"
: "${ELIS_V1_FACTORY_ADDRESS:?Set ELIS_V1_FACTORY_ADDRESS}"
: "${ELIS_V1_ROUTER_ADDRESS:?Set ELIS_V1_ROUTER_ADDRESS}"
: "${ELIS_V2_FACTORY_ADDRESS:?Set ELIS_V2_FACTORY_ADDRESS}"
: "${ELIS_V2_ROUTER_ADDRESS:?Set ELIS_V2_ROUTER_ADDRESS}"
: "${ELIS_V3_FACTORY_ADDRESS:?Set ELIS_V3_FACTORY_ADDRESS}"
: "${ELIS_V3_ROUTER_ADDRESS:?Set ELIS_V3_ROUTER_ADDRESS}"
: "${ELIS_V3_POSITION_MANAGER_ADDRESS:?Set ELIS_V3_POSITION_MANAGER_ADDRESS}"
: "${ELIS_UNIFIED_ROUTER_ADDRESS:?Set ELIS_UNIFIED_ROUTER_ADDRESS}"
: "${ELIS_CROSS_CHAIN_ROUTER_ADDRESS:?Set ELIS_CROSS_CHAIN_ROUTER_ADDRESS}"

reject_invalid_addr() {
  local label="$1"
  local val="$2"
  if [[ "$val" == *"<"* || "$val" == *">"* ]]; then
    echo "ERROR: $label contains unresolved placeholder token: $val" >&2
    exit 1
  fi
  if [[ ! "$val" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
    echo "ERROR: $label is not a valid 20-byte EVM address: $val" >&2
    exit 1
  fi
  if [[ "${val,,}" =~ ^0x([0-9a-f])\1{39}$ ]]; then
    echo "ERROR: $label uses prohibited zero or repeating-hex placeholder: $val" >&2
    exit 1
  fi
  case "${val,,}" in
    0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266|\
    0x70997970c51812dc3a010c7d01b50e0d17dc79c8|\
    0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc|\
    0x90f79bf6eb2c4f870365e785982e1f101e93b906|\
    0x15d34aaf54267db7d7c367839aaf71a00a2c6a65|\
    0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc|\
    0x976ea74026e726554db657fa54763abd0c3a0aa9|\
    0x14dc79964da2c08b23698b3d3cc7ca32193d9955|\
    0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f|\
    0xa0ee7a142d267c1f36714e4a8f75612f20a79720|\
    0x742d35cc6634c0532925a3b844bc454e4438f44e)
      echo "ERROR: $label uses prohibited Anvil or historical placeholder address: $val" >&2
      exit 1
      ;;
  esac
}

assert_eq_addr() {
  local label="$1"
  local actual="$2"
  local expected="$3"
  if [[ "${actual,,}" != "${expected,,}" ]]; then
    echo "MISMATCH [$label]: actual=$actual expected=$expected" >&2
    exit 1
  fi
  echo "OK [$label]: $actual"
}

reject_invalid_addr "GOVERNANCE_MULTISIG" "$GOVERNANCE_MULTISIG"
reject_invalid_addr "EMERGENCY_GUARDIAN" "$EMERGENCY_GUARDIAN"
reject_invalid_addr "WETH_ADDRESS" "$WETH_ADDRESS"
if [[ "${GOVERNANCE_MULTISIG,,}" == "${EMERGENCY_GUARDIAN,,}" ]]; then
  echo "ERROR: GOVERNANCE_MULTISIG and EMERGENCY_GUARDIAN must be distinct" >&2
  exit 1
fi

for pair in \
  "ELIS_TREASURY_ADDRESS:$ELIS_TREASURY_ADDRESS" \
  "ELIS_CIRCUIT_BREAKER_ADDRESS:$ELIS_CIRCUIT_BREAKER_ADDRESS" \
  "ELIS_FEE_CONTROLLER_ADDRESS:$ELIS_FEE_CONTROLLER_ADDRESS" \
  "ELIS_V1_FACTORY_ADDRESS:$ELIS_V1_FACTORY_ADDRESS" \
  "ELIS_V1_ROUTER_ADDRESS:$ELIS_V1_ROUTER_ADDRESS" \
  "ELIS_V2_FACTORY_ADDRESS:$ELIS_V2_FACTORY_ADDRESS" \
  "ELIS_V2_ROUTER_ADDRESS:$ELIS_V2_ROUTER_ADDRESS" \
  "ELIS_V3_FACTORY_ADDRESS:$ELIS_V3_FACTORY_ADDRESS" \
  "ELIS_V3_ROUTER_ADDRESS:$ELIS_V3_ROUTER_ADDRESS" \
  "ELIS_V3_POSITION_MANAGER_ADDRESS:$ELIS_V3_POSITION_MANAGER_ADDRESS" \
  "ELIS_UNIFIED_ROUTER_ADDRESS:$ELIS_UNIFIED_ROUTER_ADDRESS" \
  "ELIS_CROSS_CHAIN_ROUTER_ADDRESS:$ELIS_CROSS_CHAIN_ROUTER_ADDRESS"; do
  reject_invalid_addr "${pair%%:*}" "${pair#*:}"
done

CHAIN_ID="$(cast chain-id --rpc-url "$RPC_URL")"
if [[ "$CHAIN_ID" != "11155111" ]]; then
  echo "ERROR: Expected Sepolia chainId=11155111, got $CHAIN_ID" >&2
  exit 1
fi
echo "OK [chainId]: $CHAIN_ID"

ZERO_ADDR="0x$(printf '0%.0s' {1..40})"

# 1. ElisTreasury (two-step handoff completed)
assert_eq_addr "ElisTreasury.governance" "$(cast call "$ELIS_TREASURY_ADDRESS" "governance()(address)" --rpc-url "$RPC_URL")" "$GOVERNANCE_MULTISIG"
assert_eq_addr "ElisTreasury.pendingGovernance" "$(cast call "$ELIS_TREASURY_ADDRESS" "pendingGovernance()(address)" --rpc-url "$RPC_URL")" "$ZERO_ADDR"
test "$(cast call "$ELIS_TREASURY_ADDRESS" "isAuthorizedCollector(address)(bool)" "$ELIS_UNIFIED_ROUTER_ADDRESS" --rpc-url "$RPC_URL")" = "true"
test "$(cast call "$ELIS_TREASURY_ADDRESS" "isAuthorizedCollector(address)(bool)" "$ELIS_CROSS_CHAIN_ROUTER_ADDRESS" --rpc-url "$RPC_URL")" = "true"

# 2. ElisCircuitBreaker (immutable governance + distinct emergencyGuardian)
assert_eq_addr "ElisCircuitBreaker.governance" "$(cast call "$ELIS_CIRCUIT_BREAKER_ADDRESS" "governance()(address)" --rpc-url "$RPC_URL")" "$GOVERNANCE_MULTISIG"
assert_eq_addr "ElisCircuitBreaker.emergencyGuardian" "$(cast call "$ELIS_CIRCUIT_BREAKER_ADDRESS" "emergencyGuardian()(address)" --rpc-url "$RPC_URL")" "$EMERGENCY_GUARDIAN"

# 3. ElisFeeController (two-step handoff completed + treasury binding)
assert_eq_addr "ElisFeeController.governance" "$(cast call "$ELIS_FEE_CONTROLLER_ADDRESS" "governance()(address)" --rpc-url "$RPC_URL")" "$GOVERNANCE_MULTISIG"
assert_eq_addr "ElisFeeController.pendingGovernance" "$(cast call "$ELIS_FEE_CONTROLLER_ADDRESS" "pendingGovernance()(address)" --rpc-url "$RPC_URL")" "$ZERO_ADDR"
assert_eq_addr "ElisFeeController.treasury" "$(cast call "$ELIS_FEE_CONTROLLER_ADDRESS" "treasury()(address)" --rpc-url "$RPC_URL")" "$ELIS_TREASURY_ADDRESS"
test "$(cast call "$ELIS_FEE_CONTROLLER_ADDRESS" "isFeeCollector(address)(bool)" "$ELIS_UNIFIED_ROUTER_ADDRESS" --rpc-url "$RPC_URL")" = "true"
test "$(cast call "$ELIS_FEE_CONTROLLER_ADDRESS" "isFeeCollector(address)(bool)" "$ELIS_CROSS_CHAIN_ROUTER_ADDRESS" --rpc-url "$RPC_URL")" = "true"

# 4 & 5. ElisV1Factory & ElisV1Router
assert_eq_addr "ElisV1Factory.feeToSetter" "$(cast call "$ELIS_V1_FACTORY_ADDRESS" "feeToSetter()(address)" --rpc-url "$RPC_URL")" "$GOVERNANCE_MULTISIG"
assert_eq_addr "ElisV1Factory.feeTo" "$(cast call "$ELIS_V1_FACTORY_ADDRESS" "feeTo()(address)" --rpc-url "$RPC_URL")" "$ELIS_TREASURY_ADDRESS"
assert_eq_addr "ElisV1Router.factory" "$(cast call "$ELIS_V1_ROUTER_ADDRESS" "factory()(address)" --rpc-url "$RPC_URL")" "$ELIS_V1_FACTORY_ADDRESS"
assert_eq_addr "ElisV1Router.WETH" "$(cast call "$ELIS_V1_ROUTER_ADDRESS" "WETH()(address)" --rpc-url "$RPC_URL")" "$WETH_ADDRESS"

# 6 & 7. ElisV2Factory (no feeToSetter; constructor governance) & ElisV2Router
assert_eq_addr "ElisV2Factory.governance" "$(cast call "$ELIS_V2_FACTORY_ADDRESS" "governance()(address)" --rpc-url "$RPC_URL")" "$GOVERNANCE_MULTISIG"
assert_eq_addr "ElisV2Factory.feeController" "$(cast call "$ELIS_V2_FACTORY_ADDRESS" "feeController()(address)" --rpc-url "$RPC_URL")" "$ELIS_FEE_CONTROLLER_ADDRESS"
assert_eq_addr "ElisV2Factory.treasury" "$(cast call "$ELIS_V2_FACTORY_ADDRESS" "treasury()(address)" --rpc-url "$RPC_URL")" "$ELIS_TREASURY_ADDRESS"
assert_eq_addr "ElisV2Router.factory" "$(cast call "$ELIS_V2_ROUTER_ADDRESS" "factory()(address)" --rpc-url "$RPC_URL")" "$ELIS_V2_FACTORY_ADDRESS"
assert_eq_addr "ElisV2Router.WETH" "$(cast call "$ELIS_V2_ROUTER_ADDRESS" "WETH()(address)" --rpc-url "$RPC_URL")" "$WETH_ADDRESS"

# 8, 9 & 10. ElisV3Factory, ElisV3Router & ElisV3PositionManager
assert_eq_addr "ElisV3Factory.owner" "$(cast call "$ELIS_V3_FACTORY_ADDRESS" "owner()(address)" --rpc-url "$RPC_URL")" "$GOVERNANCE_MULTISIG"
assert_eq_addr "ElisV3Router.factory" "$(cast call "$ELIS_V3_ROUTER_ADDRESS" "factory()(address)" --rpc-url "$RPC_URL")" "$ELIS_V3_FACTORY_ADDRESS"
assert_eq_addr "ElisV3Router.WETH9" "$(cast call "$ELIS_V3_ROUTER_ADDRESS" "WETH9()(address)" --rpc-url "$RPC_URL")" "$WETH_ADDRESS"
assert_eq_addr "ElisV3PositionManager.factory" "$(cast call "$ELIS_V3_POSITION_MANAGER_ADDRESS" "factory()(address)" --rpc-url "$RPC_URL")" "$ELIS_V3_FACTORY_ADDRESS"
assert_eq_addr "ElisV3PositionManager.WETH9" "$(cast call "$ELIS_V3_POSITION_MANAGER_ADDRESS" "WETH9()(address)" --rpc-url "$RPC_URL")" "$WETH_ADDRESS"

# 11. ElisRouter (immutable governance)
assert_eq_addr "ElisRouter.governance" "$(cast call "$ELIS_UNIFIED_ROUTER_ADDRESS" "governance()(address)" --rpc-url "$RPC_URL")" "$GOVERNANCE_MULTISIG"
assert_eq_addr "ElisRouter.WETH9" "$(cast call "$ELIS_UNIFIED_ROUTER_ADDRESS" "WETH9()(address)" --rpc-url "$RPC_URL")" "$WETH_ADDRESS"
assert_eq_addr "ElisRouter.treasury" "$(cast call "$ELIS_UNIFIED_ROUTER_ADDRESS" "treasury()(address)" --rpc-url "$RPC_URL")" "$ELIS_TREASURY_ADDRESS"
assert_eq_addr "ElisRouter.feeController" "$(cast call "$ELIS_UNIFIED_ROUTER_ADDRESS" "feeController()(address)" --rpc-url "$RPC_URL")" "$ELIS_FEE_CONTROLLER_ADDRESS"

# 12. ElisCrossChainRouter (immutable owner & dependencies)
assert_eq_addr "ElisCrossChainRouter.owner" "$(cast call "$ELIS_CROSS_CHAIN_ROUTER_ADDRESS" "owner()(address)" --rpc-url "$RPC_URL")" "$GOVERNANCE_MULTISIG"
assert_eq_addr "ElisCrossChainRouter.treasury" "$(cast call "$ELIS_CROSS_CHAIN_ROUTER_ADDRESS" "treasury()(address)" --rpc-url "$RPC_URL")" "$ELIS_TREASURY_ADDRESS"
assert_eq_addr "ElisCrossChainRouter.feeController" "$(cast call "$ELIS_CROSS_CHAIN_ROUTER_ADDRESS" "feeController()(address)" --rpc-url "$RPC_URL")" "$ELIS_FEE_CONTROLLER_ADDRESS"
assert_eq_addr "ElisCrossChainRouter.circuitBreaker" "$(cast call "$ELIS_CROSS_CHAIN_ROUTER_ADDRESS" "circuitBreaker()(address)" --rpc-url "$RPC_URL")" "$ELIS_CIRCUIT_BREAKER_ADDRESS"
assert_eq_addr "ElisCrossChainRouter.permit2" "$(cast call "$ELIS_CROSS_CHAIN_ROUTER_ADDRESS" "permit2()(address)" --rpc-url "$RPC_URL")" "$ZERO_ADDR"

# 13. Direct Safe multisig introspection (getOwners / getThreshold / VERSION / modules / guards) & dual-RPC agreement
# Task 164CN (GOV-L-01): Reject partial OWNER_1..OWNER_4 sets; require all 4 when VERIFY_SAFE_CONFIG=1;
# verify zero enabled modules, zero guard/moduleGuard, Safe VERSION, and DEPLOYER_ADDRESS separation when supplied.
OWNER_SET_COUNT=0
for var_name in OWNER_1_ADDRESS OWNER_2_ADDRESS OWNER_3_ADDRESS OWNER_4_ADDRESS; do
  if [[ -n "${!var_name:-}" ]]; then
    OWNER_SET_COUNT=$((OWNER_SET_COUNT + 1))
  fi
done
if [[ "$OWNER_SET_COUNT" -gt 0 && "$OWNER_SET_COUNT" -lt 4 ]]; then
  echo "ERROR: PARTIAL_OWNER_SET: Supply all four OWNER_1_ADDRESS..OWNER_4_ADDRESS or none (got $OWNER_SET_COUNT)" >&2
  exit 1
fi
if [[ "${VERIFY_SAFE_CONFIG:-0}" == "1" && "$OWNER_SET_COUNT" -ne 4 ]]; then
  echo "ERROR: VERIFY_SAFE_CONFIG=1 requires all four OWNER_1_ADDRESS..OWNER_4_ADDRESS" >&2
  exit 1
fi

if [[ "${VERIFY_SAFE_CONFIG:-0}" == "1" || "$OWNER_SET_COUNT" -eq 4 || -n "${SECONDARY_RPC_URL:-}" ]]; then
  EXPECTED_COUNT="${EXPECTED_SAFE_OWNER_COUNT:-4}"
  EXPECTED_THRESH="${EXPECTED_SAFE_THRESHOLD:-3}"
  SAFE_GUARD_SLOT="0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8"
  SAFE_MODULE_GUARD_SLOT="0xb104e0b93118902c651344349b610029d6f7f01a852b05a0c42a32aa0a2a988b"
  ZERO_WORD="0x$(printf '0%.0s' {1..64})"

  SAFE_CODE="$(cast code "$GOVERNANCE_MULTISIG" --rpc-url "$RPC_URL")"
  if [[ -z "$SAFE_CODE" || "$SAFE_CODE" == "0x" ]]; then
    echo "ERROR: GOVERNANCE_MULTISIG has empty bytecode on chain $CHAIN_ID" >&2
    exit 1
  fi

  PRIMARY_THRESHOLD="$(cast call "$GOVERNANCE_MULTISIG" "getThreshold()(uint256)" --rpc-url "$RPC_URL")"
  PRIMARY_OWNERS_RAW="$(cast call "$GOVERNANCE_MULTISIG" "getOwners()(address[])" --rpc-url "$RPC_URL")"
  PRIMARY_OWNERS_SORTED="$(echo "$PRIMARY_OWNERS_RAW" | grep -oE '0x[0-9a-fA-F]{40}' | tr '[:upper:]' '[:lower:]' | sort -u)"
  PRIMARY_OWNER_COUNT="$(echo "$PRIMARY_OWNERS_SORTED" | grep -c '^0x' || true)"
  PRIMARY_VERSION="$(cast call "$GOVERNANCE_MULTISIG" "VERSION()(string)" --rpc-url "$RPC_URL" | tr -d '"[:space:]')"
  PRIMARY_GUARD_SLOT="$(cast storage "$GOVERNANCE_MULTISIG" "$SAFE_GUARD_SLOT" --rpc-url "$RPC_URL" | tr '[:upper:]' '[:lower:]')"
  PRIMARY_MOD_GUARD_SLOT="$(cast storage "$GOVERNANCE_MULTISIG" "$SAFE_MODULE_GUARD_SLOT" --rpc-url "$RPC_URL" | tr '[:upper:]' '[:lower:]')"
  PRIMARY_MODULES_RAW="$(cast call "$GOVERNANCE_MULTISIG" "getModulesPaginated(address,uint256)(address[],address)" "0x0000000000000000000000000000000000000001" 10 --rpc-url "$RPC_URL")"
  PRIMARY_MODULE_COUNT="$(echo "$PRIMARY_MODULES_RAW" | grep -oE '0x[0-9a-fA-F]{40}' | { grep -viE '^0x0{39}1$' || true; } | wc -l | tr -d '[:space:]')"

  if [[ "$PRIMARY_THRESHOLD" != "$EXPECTED_THRESH" ]]; then
    echo "MISMATCH [Safe.getThreshold]: actual=$PRIMARY_THRESHOLD expected=$EXPECTED_THRESH" >&2
    exit 1
  fi
  if [[ "$PRIMARY_OWNER_COUNT" != "$EXPECTED_COUNT" ]]; then
    echo "MISMATCH [Safe.getOwners count]: actual=$PRIMARY_OWNER_COUNT expected=$EXPECTED_COUNT" >&2
    exit 1
  fi
  if [[ -n "${EXPECTED_SAFE_VERSION:-}" && "$PRIMARY_VERSION" != "$EXPECTED_SAFE_VERSION" ]]; then
    echo "MISMATCH [Safe.VERSION]: actual=$PRIMARY_VERSION expected=$EXPECTED_SAFE_VERSION" >&2
    exit 1
  fi
  if [[ "$PRIMARY_GUARD_SLOT" != "$ZERO_WORD" ]]; then
    echo "ERROR: UNEXPECTED_SAFE_GUARD: slot=$PRIMARY_GUARD_SLOT" >&2
    exit 1
  fi
  if [[ "$PRIMARY_MOD_GUARD_SLOT" != "$ZERO_WORD" ]]; then
    echo "ERROR: UNEXPECTED_SAFE_MODULE_GUARD: slot=$PRIMARY_MOD_GUARD_SLOT" >&2
    exit 1
  fi
  if [[ "$PRIMARY_MODULE_COUNT" != "0" ]]; then
    echo "ERROR: UNEXPECTED_SAFE_MODULES: count=$PRIMARY_MODULE_COUNT" >&2
    exit 1
  fi

  # Ensure EMERGENCY_GUARDIAN does not overlap any on-chain Safe owner
  if echo "$PRIMARY_OWNERS_SORTED" | grep -qx "${EMERGENCY_GUARDIAN,,}"; then
    echo "ERROR: GUARDIAN_SAFE_OWNER_OVERLAP: EMERGENCY_GUARDIAN matches an on-chain Safe owner" >&2
    exit 1
  fi

  # Ensure DEPLOYER_ADDRESS (when supplied) is distinct from Safe, Guardian, and all Safe owners
  if [[ -n "${DEPLOYER_ADDRESS:-}" ]]; then
    reject_invalid_addr "DEPLOYER_ADDRESS" "$DEPLOYER_ADDRESS"
    if [[ "${DEPLOYER_ADDRESS,,}" == "${GOVERNANCE_MULTISIG,,}" || "${DEPLOYER_ADDRESS,,}" == "${EMERGENCY_GUARDIAN,,}" ]]; then
      echo "ERROR: DEPLOYER_ROLE_OVERLAP: DEPLOYER_ADDRESS must differ from GOVERNANCE_MULTISIG and EMERGENCY_GUARDIAN" >&2
      exit 1
    fi
    if echo "$PRIMARY_OWNERS_SORTED" | grep -qx "${DEPLOYER_ADDRESS,,}"; then
      echo "ERROR: DEPLOYER_SAFE_OWNER_OVERLAP: DEPLOYER_ADDRESS matches an on-chain Safe owner" >&2
      exit 1
    fi
    echo "OK [DEPLOYER_ADDRESS separation]: distinct from Safe, Guardian, and owners"
  fi

  # Exact expected owner set comparison when OWNER_1..OWNER_4 are supplied
  if [[ "$OWNER_SET_COUNT" -eq 4 ]]; then
    for pair in \
      "OWNER_1_ADDRESS:$OWNER_1_ADDRESS" \
      "OWNER_2_ADDRESS:$OWNER_2_ADDRESS" \
      "OWNER_3_ADDRESS:$OWNER_3_ADDRESS" \
      "OWNER_4_ADDRESS:$OWNER_4_ADDRESS"; do
      reject_invalid_addr "${pair%%:*}" "${pair#*:}"
    done
    EXPECTED_OWNERS_SORTED="$(printf '%s\n%s\n%s\n%s\n' "${OWNER_1_ADDRESS,,}" "${OWNER_2_ADDRESS,,}" "${OWNER_3_ADDRESS,,}" "${OWNER_4_ADDRESS,,}" | sort -u)"
    if [[ "$PRIMARY_OWNERS_SORTED" != "$EXPECTED_OWNERS_SORTED" ]]; then
      echo "MISMATCH [Safe.getOwners set]: on-chain Safe owners do not match OWNER_1..OWNER_4" >&2
      exit 1
    fi
    echo "OK [Safe.getOwners set]: exact 4-owner match"
  fi

  # Dual-RPC agreement when SECONDARY_RPC_URL is provided
  if [[ -n "${SECONDARY_RPC_URL:-}" ]]; then
    SEC_CHAIN_ID="$(cast chain-id --rpc-url "$SECONDARY_RPC_URL")"
    if [[ "$SEC_CHAIN_ID" != "$CHAIN_ID" ]]; then
      echo "ERROR: RPC_QUORUM_DISAGREEMENT [chainId]: primary=$CHAIN_ID secondary=$SEC_CHAIN_ID" >&2
      exit 1
    fi
    SEC_THRESHOLD="$(cast call "$GOVERNANCE_MULTISIG" "getThreshold()(uint256)" --rpc-url "$SECONDARY_RPC_URL")"
    SEC_OWNERS_RAW="$(cast call "$GOVERNANCE_MULTISIG" "getOwners()(address[])" --rpc-url "$SECONDARY_RPC_URL")"
    SEC_OWNERS_SORTED="$(echo "$SEC_OWNERS_RAW" | grep -oE '0x[0-9a-fA-F]{40}' | tr '[:upper:]' '[:lower:]' | sort -u)"
    SEC_VERSION="$(cast call "$GOVERNANCE_MULTISIG" "VERSION()(string)" --rpc-url "$SECONDARY_RPC_URL" | tr -d '"[:space:]')"
    SEC_GUARD_SLOT="$(cast storage "$GOVERNANCE_MULTISIG" "$SAFE_GUARD_SLOT" --rpc-url "$SECONDARY_RPC_URL" | tr '[:upper:]' '[:lower:]')"
    SEC_MOD_GUARD_SLOT="$(cast storage "$GOVERNANCE_MULTISIG" "$SAFE_MODULE_GUARD_SLOT" --rpc-url "$SECONDARY_RPC_URL" | tr '[:upper:]' '[:lower:]')"
    SEC_MODULES_RAW="$(cast call "$GOVERNANCE_MULTISIG" "getModulesPaginated(address,uint256)(address[],address)" "0x0000000000000000000000000000000000000001" 10 --rpc-url "$SECONDARY_RPC_URL")"
    SEC_MODULE_COUNT="$(echo "$SEC_MODULES_RAW" | grep -oE '0x[0-9a-fA-F]{40}' | { grep -viE '^0x0{39}1$' || true; } | wc -l | tr -d '[:space:]')"
    if [[ "$SEC_THRESHOLD" != "$PRIMARY_THRESHOLD" || "$SEC_OWNERS_SORTED" != "$PRIMARY_OWNERS_SORTED" || "$SEC_VERSION" != "$PRIMARY_VERSION" || "$SEC_GUARD_SLOT" != "$PRIMARY_GUARD_SLOT" || "$SEC_MOD_GUARD_SLOT" != "$PRIMARY_MOD_GUARD_SLOT" || "$SEC_MODULE_COUNT" != "$PRIMARY_MODULE_COUNT" ]]; then
      echo "ERROR: RPC_QUORUM_DISAGREEMENT [Safe config]: primary and secondary RPCs disagree" >&2
      exit 1
    fi
    echo "OK [Safe dual-RPC quorum]: 2/2 agreement verified"
  fi
  echo "OK [Safe.VERSION]: $PRIMARY_VERSION"
  echo "OK [Safe.getThreshold]: $PRIMARY_THRESHOLD-of-$PRIMARY_OWNER_COUNT (0 modules, guard=0x0, moduleGuard=0x0)"
fi
