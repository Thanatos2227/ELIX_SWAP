# ElixSwap — Trade Beyond Limits

<div align="center">

![ElixSwap Platform](https://img.shields.io/badge/ElixSwap-v4.0.0-00E599?style=for-the-badge&logo=target&logoColor=black)
![License](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)
![Supported Chains](https://img.shields.io/badge/Chains-52%2B%20Networks%20by%20Support%20Tier-7C3AED?style=for-the-badge)
![Tests](https://img.shields.io/badge/Tests-Comprehensive%20Automated%20Suite-00E599?style=for-the-badge)
![Security](https://img.shields.io/badge/Security-Non--Custodial%20%2B%20MEV%20Protected-0EA5E9?style=for-the-badge)

**Universal Multi-Chain Decentralized Trading, Smart Routing & Execution Engine**

</div>

---

## 📑 Table of Contents

1. [Overview & Core Principles](#-overview--core-principles)
2. [Monorepo Architecture & Structure](#-monorepo-architecture--structure)
3. [Smart Contract Deployment Guide](#-smart-contract-deployment-guide)
   - [Contract Locations & Artifacts](#contract-locations--artifacts)
   - [Deployment Dependency Order](#deployment-dependency-order)
   - [Step-by-Step Foundry Deployment](#step-by-step-foundry-deployment)
   - [Verification & Multisig Handover](#verification--multisig-handover)
4. [Frontend Web App Deployment Guide](#-frontend-web-app-deployment-guide)
   - [Environment Variables](#environment-variables)
   - [Vercel & Netlify Deployment](#vercel--netlify-deployment)
   - [Docker & Containerized Deployment](#docker--containerized-deployment)
5. [Supported Chains & Execution Topology](#-supported-chains--execution-topology)
6. [Security, Risk Engine & Circuit Breaker](#-security-risk-engine--circuit-breaker)
7. [Local Development & Testing](#-local-development--testing)

---

## 🌟 Overview & Core Principles

**ElixSwap** is an institutional-grade, non-custodial decentralized trading platform engineered to provide seamless liquidity aggregation and atomic cross-chain swaps across the documented 52+ network support tiers, spanning EVM, L2, L3, Solana SVM, and other supported ecosystems.

- **Non-Custodial Architecture:** Zero private key storage; contracts never hold user balances outside of atomic swap execution.
- **Dynamic Best Execution Router (EES):** Multi-DEX splitting and scoring based on price impact, gas ratios, bridge latency, and liquidity depth.
- **Pre-Flight Simulation & Honeypot Detection:** Real-time static analysis and `eth_call` transaction dry-runs prior to wallet signature prompts.
- **MEV Protection:** Automated Flashbots private mempool routing for frontrunning and sandwich protection.
- **Automated Circuit Breaker:** Instant anomaly pause for abnormal price deviations (>15%) or simulation failure spikes.

---

## 📂 Monorepo Architecture & Structure

The repository is configured as an npm workspace monorepo dividing business logic into modular, independently versioned packages, smart contracts, and frontend applications:

```
ELIX_SWAP/
├── apps/
│   └── web/                            # Production Web Client (React 18, Vite 5, TailwindCSS)
│       ├── src/
│       │   ├── components/             # UI Components (Simple Swap, Pro Trading, Risk Badges)
│       │   ├── stores/                 # Zustand Single-Source-of-Truth Store
│       │   ├── utils/                  # Web Client Helpers
│       │   ├── App.tsx                 # Root Component
│       │   └── main.tsx                # Entry Point
│       ├── .env.example                # Web App Environment Configuration Template
│       └── package.json                # @elis/web package definition
│
├── contracts/
│   └── evm/                            # Foundry EVM Smart Contracts Suite
│       ├── src/
│       │   ├── treasury/
│       │   │   ├── ElisTreasury.sol      # Sovereign Protocol Revenue Vault
│       │   │   ├── ElisFeeController.sol  # Protocol Fee & AMM Tier Controller
│       │   │   └── interfaces/             # IElisTreasury & IElisFeeController
│       │   ├── v1/                         # Elis V1 Constant Product AMM Suite
│       │   ├── v2/                         # Elis V2 Multi-Fee AMM Suite
│       │   ├── v3/                         # Elis V3 Concentrated Liquidity AMM Suite
│       │   ├── router/
│       │   │   └── ElisRouter.sol        # Unified AMM Aggregator Router
│       │   ├── ElisCrossChainRouter.sol  # Sovereign Cross-Chain Swap Router
│       │   └── ElisCircuitBreaker.sol    # Emergency Guardian & Governance Pauser
│       ├── script/
│       │   └── Deploy.s.sol                # Automated Foundry Deployment Script
│       ├── test/                           # Foundry Test Suites (Treasury, Controller, AMMs)
│       ├── foundry.toml                    # Foundry Build, Solc 0.8.24 & Optimization Config
│       ├── .env.example                    # Smart Contract Deployment Variables
│       └── package.json                    # @elis/contracts-evm
│
├── packages/
│   ├── chains/                         # Network Configurations, RPC Fallbacks & Explorer Metadata
│   ├── execution/                      # State Machine (IDLE -> QUOTE -> EXEC -> RX) & EVM/Solana Adapters
│   ├── routing/                        # Best Execution Router, AMM Math & Bridge Aggregator
│   ├── sdk/                            # Elis TypeScript SDK
│   ├── security/                       # Token Risk Engine, Honeypot Detector & MEV Protection
│   ├── tokens/                         # Multi-chain Token Registry & Custom Token Importer
│   ├── types/                          # Shared TypeScript Types, Interfaces & Schemas
│   └── ui/                             # Design System Tokens, Theme Definitions & Color Palettes
│
├── tests/                              # Comprehensive Monorepo Test Suites
│
├── package.json                        # Root Workspace Configuration & Monorepo Scripts
└── tsconfig.base.json                  # Monorepo TypeScript Compiler Base
```

---

## ⚡ Smart Contract Deployment Guide

### Contract Locations & Roles

All smart contracts are located in `contracts/evm/` (12 deployment targets in `Deploy.s.sol`; custom V3 contracts are deferred under ADR-02 with `CUSTOM_V3_NOT_DEPLOYABLE = true`):

| Contract | File Path | Scope | Role & Constructor Parameters |
| :--- | :--- | :--- | :--- |
| **ElisTreasury** | `contracts/evm/src/treasury/ElisTreasury.sol` | Wave 1 | Sovereign protocol revenue vault (`address _governance`) |
| **ElisCircuitBreaker** | `contracts/evm/src/ElisCircuitBreaker.sol` | Wave 1 | Emergency guardian & protocol pause control (`address _governance, address _emergencyGuardian`) |
| **ElisFeeController** | `contracts/evm/src/treasury/ElisFeeController.sol` | Wave 1 | Fee ceilings & AMM tier parameters (`address _governance, address _treasury`) |
| **ElisV1Factory / ElisV1Router** | `contracts/evm/src/v1/ElisV1Factory.sol`, `ElisV1Router.sol` | Wave 1 | V1 constant-product AMM suite |
| **ElisV2Factory / ElisV2Router** | `contracts/evm/src/v2/ElisV2Factory.sol`, `ElisV2Router.sol` | Wave 1 | V2 multi-tier configurable-fee AMM suite (integrated with `ElisFeeController`) |
| **ElisV3Factory / ElisV3Router / ElisV3PositionManager** | `contracts/evm/src/v3/ElisV3Factory.sol`, `ElisV3Router.sol`, `ElisV3PositionManager.sol` | Deferred (ADR-02) | Custom V3 concentrated liquidity suite (`CUSTOM_V3_NOT_DEPLOYABLE = true` until audited) |
| **ElisRouter (Unified)** | `contracts/evm/src/router/ElisRouter.sol` | Wave 1 | Unified AMM router (`_governance, _weth9, _treasury, _feeController, _v1Router, _v2Router, _v3Router`) |
| **ElisCrossChainRouter** | `contracts/evm/src/ElisCrossChainRouter.sol` | Wave 1 | Across V3 direct deposit router (`_owner, _treasury, _feeController, _circuitBreaker, _permit2`); legacy custom path disabled |
| **ElisTimelockController** | `contracts/evm/src/governance/ElisTimelockController.sol` | Primitive (not yet deployed) | Minimal role-separated timelock controller (configuration pending owner approval) |

### Deployment Dependency Order

Contracts **must** be deployed in the following strict order:

```mermaid
graph TD
    A[1. Deploy ElisTreasury] --> CB[2. Deploy ElisCircuitBreaker]
    A --> B[3. Deploy ElisFeeController]
    B --> C[4. Deploy ElisV1Factory & ElisV1Router]
    B --> D[5. Deploy ElisV2Factory & ElisV2Router]
    B -. Deferred ADR-02 .-> E[6. Custom V3 Suite]
    C --> F[7. Deploy ElisRouter Unified]
    D --> F
    B --> G[8. Deploy ElisCrossChainRouter]
    CB --> G
    F --> H[9. Wire Authorizations & Initiate Safe Governance Handoff]
    G --> H
```

### Step-by-Step Foundry Deployment

#### 1. Setup Environment
Navigate to `contracts/evm/` and copy the environment template:
```bash
cd contracts/evm
cp .env.example .env
```

Configure your `.env` variables:
```ini
DEPLOYER_PRIVATE_KEY=0x...
RPC_URL=https://eth.llamarpc.com
ETHERSCAN_API_KEY=ABC123XYZ...
GOVERNANCE_MULTISIG=0xSafeMultisigAddress...
EMERGENCY_GUARDIAN=0xEmergencyGuardianAddress...
TREASURY_ADDRESS=0xProtocolTreasuryAddress...
DEFAULT_FEE_BPS=5
```

#### 2. Local Simulation / Dry Run
Test the deployment on a local Anvil node or with `--dry-run`:
```bash
forge script script/Deploy.s.sol:DeployElis --rpc-url $RPC_URL
```

#### 3. Live Deployment & Broadcast
Broadcast the deployment transaction to the target blockchain:
```bash
forge script script/Deploy.s.sol:DeployElis \
  --rpc-url $RPC_URL \
  --broadcast \
  --verify \
  --etherscan-api-key $ETHERSCAN_API_KEY \
  -vvvv
```

### Verification & Multisig Handover

1. **Verify Contract Sources:**
   If deploying to networks without automated verification during broadcast:
   ```bash
   forge verify-contract <DEPLOYED_ROUTER_ADDRESS> src/router/ElisRouter.sol:ElisRouter \
     --etherscan-api-key $ETHERSCAN_API_KEY \
     --constructor-args $(cast abi-encode "constructor(address,address,address,address,address,address,address)" <GOVERNANCE> <WETH9> <TREASURY> <FEE_CONTROLLER> <V1_ROUTER> <V2_ROUTER> <V3_ROUTER>)
   ```

2. **Multisig Governance Confirmation:**
   Ensure governance permissions are transferred via two-step handoff (`transferGovernance` / `acceptGovernance`) to the approved Sepolia **3-of-4** Governance Safe Multisig structure (see `deployments/multisig/verify_governance.sh`). Note that Wave 1 deployment and live Safe acceptance remain gated pending `INP-07` ratification, `G-6.8` independent review, and explicit `INP-08` authorization.

---

## 🌐 Frontend Web App Deployment Guide

The frontend is a high-performance React 18 single-page application built with Vite 5.

### Environment Variables

Copy `apps/web/.env.example` to `apps/web/.env` and configure the documented variables (see `apps/web/.env.example` for the authoritative list; router addresses are read from the shared network/manifest configuration rather than `VITE_ELIS_ROUTER_*` overrides).

### Build Commands

```bash
# Build all packages & the web app
npm run build

# Or build web client directly
npm run build --workspace=@elis/web
```
The compiled output is emitted to `apps/web/dist/`.

### Vercel / Netlify Deployment

1. **Root Directory:** `.` (Workspace Root)
2. **Build Command:** `npm run build`
3. **Output Directory:** `apps/web/dist`
4. **Install Command:** `npm install`

### Docker & Containerized Deployment

To deploy using Docker and Nginx:

```dockerfile
# Build Stage
FROM node:22.13-alpine AS builder
WORKDIR /app
COPY package*.json ./
COPY packages/ ./packages/
COPY apps/ ./apps/
COPY contracts/evm/package.json ./contracts/evm/
COPY tsconfig.base.json ./
RUN npm ci
RUN npm run build

# Production Static Server Stage
FROM nginx:alpine
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
```

---

## ⛓️ Universal Network Support Tier System (52+ Networks)

ElixSwap features a formal, dynamic **Network Support Tier System** covering 52+ documented network targets. The tiers describe capability and execution readiness; they should not be interpreted as a guarantee that every listed network has identical production functionality.

| Tier | Classification | Feature Set & Availability | Network Targets |
| :-- | :--- | :--- | :--- |
| **Tier 1** | **Core / Full Production** | Full DEX routing, pre-flight simulation, private MEV relay, automated failover RPCs | **Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche, Solana** (8 networks) |
| **Tier 2** | **Expanding Production** | Smart DEX routing, live token discovery, security risk scoring, and portfolio tracking | **Unichain, Linea, zkSync, Scroll, Blast, Zora, World Chain, Mantle, Celo, Gnosis, Sonic, Soneium, Berachain, Cronos, X Layer, Sei, Sui, Aptos, NEAR, Cosmos Hub, Osmosis, Injective** (22 networks) |
| **Tier 3** | **Experimental / Limited** | Specialized networks with selective liquidity, constrained simulation, or customized token standards | **Arbitrum Nova, Polygon zkEVM, Mode, Taiko, Metis, Moonbeam, Moonriver, Rootstock, Tron, TON, Hedera, Algorand, Stellar, XRP Ledger, Cardano, Polkadot, Internet Computer** (17 networks) |
| **Tier 4** | **Research / Adapter Ready** | Architecture prepared in adapter development / testnet validation (swaps safe-gated) | **Bitcoin, Monad, Robinhood Chain, Tempo, MegaETH** (5+ networks) |

### 🛠️ Granular Capability Matrix
Every network exposes 15+ individual capability flags (`wallet`, `tokenDiscovery`, `tokenRisk`, `priceData`, `liquidityDiscovery`, `swap`, `smartRouting`, `simulation`, `portfolio`, `history`, `mevProtection`, `crossChain`, `elisLiquidity`, `api`, `sdk`) and supported asset standards (`ERC-20`, `SPL`, `Move Coin`, `IBC`, `Runes`, `TRC-20`, etc.).

---

## 🛡️ Security, Risk Engine & Circuit Breaker

### Effective Execution Score (EES)
$$EES = 100 - (\text{PriceImpact} \times 8) - \text{GasPenalty} - \text{SlippagePenalty} - \text{BridgeLatencyPenalty}$$

### Token Risk Engine Checks
Every asset undergoes pre-trade evaluation:
- Honeypot simulation (`isHoneypot: false`)
- Maximum buy/sell tax limits (flags if $>5\%$)
- Whitelist/Blacklist ability detection
- Liquidity lock and top 10 holder concentration analysis

### Emergency Circuit Breaker Protocol
- **Trigger:** Automated trigger on $>15\%$ oracle deviation or $>25\%$ pre-flight simulation reverts.
- **Safe Failure Principle:** Emergency pause halts new routing on the contract level; user funds in wallets or balances are **never locked or confiscated**.

---

## 🛠️ Local Development & Testing

### Prerequisites
- Node.js >= 22.13.0
- npm >= 9.0.0
- Foundry (`forge`, `cast`, `anvil`) for contract compilation/testing

### Installation
```bash
# Clone the repository
git clone https://github.com/Thanatos2227/ElixSwap.git
cd ElixSwap

# Install dependencies across all workspaces
npm install
```

### Running Locally
```bash
# Start Vite development server for Web Client
npm run dev

# Run TypeScript type verification across all packages
npm run type-check

# Run end-to-end integration and state machine tests
npm run test
```

### Running Test Suite
```bash
npm run test
```
The automated suite covers the protocol's routing, execution, persistence/recovery, security, network capability, token-registry, and Task 164 security/closure regression suites (see `package.json` `"test"` script and `.github/workflows/ci.yml` for the authoritative gate sequence, pinned Foundry `v1.10.1` / Solc `0.8.24` checks, ABI selector verification, and storage-layout comparison artifacts).

---

<div align="center">
  <sub>Built with precision by ElixSwap Core Engineering. Released under the MIT License.</sub>
</div>
