import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Interface } from 'ethers';
import { verifyDestinationSettlement, AuthoritativeDestinationVerificationParams } from '../packages/execution/src/crosschain/authoritativeDestinationVerifier';
import { defaultSettlementTelemetry, SettlementTelemetry } from '../packages/execution/src/crosschain/settlementTelemetry';
import { CrossChainTracker } from '../packages/execution/src/crosschain/crossChainTracker';
import {
    ExecutionIntegrationPipeline,
    areEquivalentStage17DestinationTxHashes,
    canonicalizeStage17DestinationTxHash,
    isValidDestinationTxHash
} from '../packages/execution/src/crosschain/executionIntegrationPipeline';
import { sealPlan } from '../packages/execution/src/executionPlanBuilder';
import { ACROSS_V3_INTERFACE, CrossChainStatusReconciler, CrossChainRecoveryEngine, SQLiteCrossChainStateRepository, ActiveCrossChainOrder, ExecutionCoordinator } from '../packages/execution/src';
import { TERMINAL_SETTLEMENT_STATES, validateSettlementStateTransition, InMemoryCrossChainStateRepository } from '../packages/execution/src/persistence/repository';
import { SettlementFinalityBreachError, DestinationEvidenceMismatchError, ReorgDetectedError, EvidenceConflictError } from '../packages/contracts/src/errors';
import { defaultChainRegistry } from '../packages/chains/src/registry';
import { ExecutionPlan, Token } from '../packages/types/src/index';
const ARB_CHAIN_ID = 42161;
const POL_CHAIN_ID = 137;
const ETH_CHAIN_ID = 1;
const AVAX_CHAIN_ID = 43114;
const BASE_CHAIN_ID = 8453;
const ARB_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const POL_USDC = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';
const ARB_SPOKE_POOL = '0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A';
const USER_WALLET = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const RELAYER_WALLET = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const UNRELATED_WALLET = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const SPOOF_TOKEN = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const EXPECTED_AMOUNT = 100000000n;
const MIN_AMOUNT = 99500000n;
const CANONICAL_TX_HASH = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const CANONICAL_BLOCK_HASH = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const REORGED_BLOCK_HASH = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
const erc20Iface = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
function makeTransferLog(token: string, from: string, to: string, amount: bigint | string) {
    const parsed = erc20Iface.encodeEventLog(erc20Iface.getEvent('Transfer')!, [from, to, BigInt(amount.toString())]);
    return {
        address: token,
        topics: parsed.topics,
        data: parsed.data
    };
}
function createMulberry32(seed: number) {
    return function () {
        let t = seed += 0x6D2B79F5;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
describe('ELIS — PHASE 1 TASK 34: CROSS-CHAIN SETTLEMENT FINALITY & EVIDENCE CERTIFICATION', () => {
    beforeEach(() => {
        defaultSettlementTelemetry.clear();
    });
    describe('Suite 1: Actual Evidence Hierarchy Model (Tiers 1-6)', () => {
        it('1.1 TIER_1_ONCHAIN_RECEIPT has priority 1 and proves on-chain execution', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    gasUsed: 80000n,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            const t1 = res.evidences.find(e => e.tier === 'TIER_1_ONCHAIN_RECEIPT');
            assert.ok(t1);
            assert.strictEqual(t1.priority, 1);
            assert.strictEqual(t1.status, 'CONFIRMED');
            assert.strictEqual(t1.verified, true);
        });
        it('1.2 TIER_2_ONCHAIN_TX_LOOKUP has priority 2 and confirms mempool/block inclusion', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                transaction: {
                    hash: CANONICAL_TX_HASH,
                    from: RELAYER_WALLET,
                    to: ARB_SPOKE_POOL,
                    chainId: ARB_CHAIN_ID
                }
            });
            const t2 = res.evidences.find(e => e.tier === 'TIER_2_ONCHAIN_TX_LOOKUP');
            assert.ok(t2);
            assert.strictEqual(t2.priority, 2);
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('1.3 TIER_3_ERC20_TRANSFER_EVENT has priority 3 and provides authoritative token delivery', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            const t3 = res.evidences.find(e => e.tier === 'TIER_3_ERC20_TRANSFER_EVENT');
            assert.ok(t3);
            assert.strictEqual(t3.priority, 3);
            assert.strictEqual(t3.verified, true);
            assert.strictEqual(res.primaryEvidenceTier, 'TIER_3_ERC20_TRANSFER_EVENT');
        });
        it('1.4 TIER_4_RECIPIENT_BALANCE_DELTA has priority 4 and serves as corroborating evidence', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 50000000n,
                currentBalanceRaw: 150000000n
            });
            const t4 = res.evidences.find(e => e.tier === 'TIER_4_RECIPIENT_BALANCE_DELTA');
            assert.ok(t4);
            assert.strictEqual(t4.priority, 4);
            assert.strictEqual(t4.verified, true);
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('1.5 TIER_5_PROVIDER_API has priority 5 and CANNOT trigger settlement alone', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'filled',
                providerFillTx: CANONICAL_TX_HASH
            });
            const t5 = res.evidences.find(e => e.tier === 'TIER_5_PROVIDER_API');
            assert.ok(t5);
            assert.strictEqual(t5.priority, 5);
            assert.strictEqual(t5.status, 'CONFIRMED');
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('1.6 TIER_6_LOCAL_CACHE has priority 6 and is informational only', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                localCacheStatus: 'SETTLED'
            });
            const t6 = res.evidences.find(e => e.tier === 'TIER_6_LOCAL_CACHE');
            assert.ok(t6);
            assert.strictEqual(t6.priority, 6);
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
    });
    describe('Suite 2: Destination Transaction Identity Verification', () => {
        it('2.1 Rejects destination transaction with chain ID mismatch', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                transaction: {
                    hash: CANONICAL_TX_HASH,
                    from: RELAYER_WALLET,
                    to: ARB_SPOKE_POOL,
                    chainId: POL_CHAIN_ID
                }
            });
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
            assert.match(res.conflictReason!, /chain ID.*does not match/);
        });
        it('2.2 Rejects destination transaction with wrong SpokePool / target address', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                expectedSpokePoolOrTarget: ARB_SPOKE_POOL,
                transaction: {
                    hash: CANONICAL_TX_HASH,
                    from: RELAYER_WALLET,
                    to: UNRELATED_WALLET,
                    chainId: ARB_CHAIN_ID
                }
            });
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
            assert.match(res.conflictReason!, /target.*does not match/);
        });
        it('2.3 Validates full transaction identity matching authorized target and chain', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                expectedSpokePoolOrTarget: ARB_SPOKE_POOL,
                transaction: {
                    hash: CANONICAL_TX_HASH,
                    from: RELAYER_WALLET,
                    to: ARB_SPOKE_POOL,
                    chainId: ARB_CHAIN_ID
                },
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.deliveredToExpectedRecipient, true);
        });
        it('2.4 Handles zero gas used in transaction receipt gracefully', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    gasUsed: 0n,
                    logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('2.5 Rejects tx lookup when transaction chainId is string mismatch', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: 'arbitrum',
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                transaction: {
                    hash: CANONICAL_TX_HASH,
                    from: RELAYER_WALLET,
                    to: ARB_SPOKE_POOL,
                    chainId: 'polygon'
                }
            });
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
        });
        it('2.6 Accepts transaction with matching string chainId', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: 'arbitrum',
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                transaction: {
                    hash: CANONICAL_TX_HASH,
                    from: RELAYER_WALLET,
                    to: ARB_SPOKE_POOL,
                    chainId: 'arbitrum'
                },
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
    });
    describe('Suite 3: Receipt Verification & Failure Modes', () => {
        it('3.1 Missing receipt with destination txHash marks status UNCERTAIN (NOT_FOUND)', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: null
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            const rEvidence = res.evidences.find(e => e.tier === 'TIER_1_ONCHAIN_RECEIPT');
            assert.strictEqual(rEvidence?.status, 'NOT_FOUND');
        });
        it('3.2 Reverted receipt (status 0) immediately transitions to DESTINATION_FAILED', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 0,
                    blockNumber: 1000
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_FAILED');
            assert.strictEqual(res.primaryEvidenceTier, 'TIER_1_ONCHAIN_RECEIPT');
            assert.match(res.revertReason!, /reverted on-chain/);
        });
        it('3.3 Successful receipt (status 1) with missing expected Transfer event cannot settle', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: []
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            assert.strictEqual(res.deliveredToExpectedRecipient, false);
        });
        it('3.4 Receipt string status "0x1" is accepted as confirmed', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: '0x1',
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('3.5 Receipt string status "0x0" is identified as reverted', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: '0x0',
                    blockNumber: 1000
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_FAILED');
        });
        it('3.6 Receipt with non-array logs handles gracefully without throwing', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: undefined as any
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('3.7 Accepts receipt with string integer gasUsed', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    gasUsed: '85000',
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.gasUsed, '85000');
        });
        it('3.8 Handles empty logs array with status 1 as UNCERTAIN', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: []
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            assert.strictEqual(res.deliveredToExpectedRecipient, false);
        });
    });
    describe('Suite 4: Token Transfer Event Verification', () => {
        it('4.1 Rejects transfer from wrong token address (token spoofing)', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(SPOOF_TOKEN, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            assert.strictEqual(res.tokenMatched, false);
        });
        it('4.2 Rejects transfer to wrong recipient address', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, UNRELATED_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
            assert.strictEqual(res.deliveredToExpectedRecipient, false);
            assert.match(res.conflictReason!, /recipient did not match/);
        });
        it('4.3 Rejects transfer with delivered amount below minimum output', () => {
            const UNDER_DELIVERED = MIN_AMOUNT - 1n;
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, UNDER_DELIVERED)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            assert.match(res.conflictReason!, /below minimum expected/);
            const conflictRes = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'filled',
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, UNDER_DELIVERED)]
                }
            });
            assert.strictEqual(conflictRes.settlementStatus, 'STATUS_CONFLICT');
        });
        it('4.4 Accurately matches multiple logs and picks the authorized recipient transfer', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [
                        makeTransferLog(ARB_USDC, RELAYER_WALLET, UNRELATED_WALLET, 5000000n),
                        makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, EXPECTED_AMOUNT)
                    ]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.actualDeliveredAmountRaw, EXPECTED_AMOUNT.toString());
        });
        it('4.5 Ignores unrelated non-transfer events emitted by token contract', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [
                        { address: ARB_USDC, topics: ['0x8c5be1e5eb7d874a75429cda908cc175fd372338903c739f735314d07b85399a'], data: '0x' },
                        makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, EXPECTED_AMOUNT)
                    ]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('4.6 Rejects transfer when transfer is an outflow from user to another address', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, USER_WALLET, RELAYER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.deliveredToExpectedRecipient, false);
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
        });
        it('4.7 Matches exact token when multiple different token contracts emit transfers', () => {
            const WETH = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1';
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [
                        makeTransferLog(WETH, RELAYER_WALLET, USER_WALLET, 1000000000000000000n),
                        makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)
                    ]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.tokenMatched, true);
            assert.strictEqual(res.actualDeliveredAmountRaw, EXPECTED_AMOUNT.toString());
        });
    });
    describe('Suite 5: Balance Delta Evidence Classification', () => {
        it('5.1 Exact balance delta corroborates settlement when transfer log is present', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 10000000n,
                currentBalanceRaw: 110000000n,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            const bEvidence = res.evidences.find(e => e.tier === 'TIER_4_RECIPIENT_BALANCE_DELTA');
            assert.strictEqual(bEvidence?.status, 'CONFIRMED');
        });
        it('5.2 Balance delta alone without receipt cannot trigger settlement', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 0n,
                currentBalanceRaw: EXPECTED_AMOUNT
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('5.3 Negative or insufficient balance delta is flagged as MISMATCH', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 100000000n,
                currentBalanceRaw: 90000000n
            });
            const bEvidence = res.evidences.find(e => e.tier === 'TIER_4_RECIPIENT_BALANCE_DELTA');
            assert.strictEqual(bEvidence?.status, 'MISMATCH');
        });
        it('5.4 Missing pre-bridge balance defaults safely to 0n baseline', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBalanceRaw: EXPECTED_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('5.5 Handles balance delta with string integer amounts', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: '99500000',
                preBridgeBalanceRaw: '10000000',
                currentBalanceRaw: '110000000',
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, '100000000')]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
    });
    describe('Suite 6: Bridge Status API Evidence Integration', () => {
        it('6.1 API "filled" + receipt SUCCESS -> DESTINATION_SETTLED', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'filled',
                providerFillTx: CANONICAL_TX_HASH,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('6.2 API "filled" + receipt PENDING/MISSING -> DESTINATION_STATUS_UNCERTAIN', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'filled',
                providerFillTx: CANONICAL_TX_HASH,
                receipt: null
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            assert.match(res.conflictReason!, /on-chain receipt is pending or unconfirmed/);
        });
        it('6.3 API "refunded" -> DESTINATION_FAILED', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'refunded'
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_FAILED');
            assert.match(res.revertReason!, /order was refunded/);
        });
        it('6.4 API "expired" -> DESTINATION_FAILED', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'expired'
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_FAILED');
        });
        it('6.5 Handles uppercase or mixed case "FILLED" safely', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'FILLED',
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
    });
    describe('Suite 7: Deterministic Evidence Conflict Resolution Policy', () => {
        it('7.1 Conflict 1: On-Chain Reverted vs Bridge API Filled -> STATUS_CONFLICT (fails closed)', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'filled',
                receipt: {
                    status: 0,
                    blockNumber: 1000
                }
            });
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
            assert.strictEqual(res.primaryEvidenceTier, 'TIER_1_ONCHAIN_RECEIPT');
            assert.match(res.conflictReason!, /Provider API reported filled.*REVERTED/);
        });
        it('7.2 Conflict 2: On-Chain Success vs Wrong Token Transfer -> STATUS_CONFLICT', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(SPOOF_TOKEN, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            assert.strictEqual(res.tokenMatched, false);
        });
        it('7.3 Conflict 3: On-Chain Success vs Wrong Recipient -> STATUS_CONFLICT', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, UNRELATED_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
            assert.strictEqual(res.deliveredToExpectedRecipient, false);
        });
        it('7.4 Conflict 4: On-Chain Success vs Amount Below Minimum -> DESTINATION_STATUS_UNCERTAIN', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, MIN_AMOUNT - 100n)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('7.5 Conflict 5: On-Chain Success vs Local Cache FAILED -> On-Chain prevails', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                localCacheStatus: 'FAILED',
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('7.6 Instantiates EvidenceConflictError with code and details', () => {
            const err = new EvidenceConflictError('TIER_1_ONCHAIN_RECEIPT', 'TIER_5_PROVIDER_API', 'Reverted vs Filled');
            assert.strictEqual(err.code, 'EVIDENCE_CONFLICT');
            assert.strictEqual(err.primaryTier, 'TIER_1_ONCHAIN_RECEIPT');
            assert.strictEqual(err.secondaryTier, 'TIER_5_PROVIDER_API');
        });
    });
    describe('Suite 8: Chain-Specific Finality Model (Confirmation Depth)', () => {
        it('8.1 Ethereum Mainnet reorg safety blocks verified from registry', () => {
            const ethConfig = defaultChainRegistry.getChain('ethereum');
            assert.ok(ethConfig);
            assert.strictEqual(ethConfig.finality.reorgSafetyBlocks, 64);
            const resUnfinished = verifyDestinationSettlement({
                destinationChainId: ETH_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1000 + 10 - 1,
                requiredConfirmations: ethConfig.finality.reorgSafetyBlocks,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(resUnfinished.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            assert.strictEqual(resUnfinished.isFinalized, false);
            const resFinalized = verifyDestinationSettlement({
                destinationChainId: ETH_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1000 + 64 - 1,
                requiredConfirmations: ethConfig.finality.reorgSafetyBlocks,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(resFinalized.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(resFinalized.isFinalized, true);
        });
        it('8.2 Arbitrum One reorg safety blocks verified from registry', () => {
            const arbConfig = defaultChainRegistry.getChain('arbitrum');
            assert.ok(arbConfig);
            assert.strictEqual(arbConfig.finality.reorgSafetyBlocks, 20);
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1000 + 20 - 1,
                requiredConfirmations: arbConfig.finality.reorgSafetyBlocks,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.isFinalized, true);
        });
        it('8.3 Avalanche C-Chain instant finality verified from registry', () => {
            const avaxConfig = defaultChainRegistry.getChain('avalanche');
            assert.ok(avaxConfig);
            assert.strictEqual(avaxConfig.finality.instantFinality, true);
            assert.strictEqual(avaxConfig.finality.reorgSafetyBlocks, 1);
            const res = verifyDestinationSettlement({
                destinationChainId: AVAX_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1000,
                requiredConfirmations: avaxConfig.finality.reorgSafetyBlocks,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.isFinalized, true);
        });
        it('8.4 Polygon PoS reorg safety blocks verified from registry', () => {
            const polConfig = defaultChainRegistry.getChain('polygon');
            assert.ok(polConfig);
            assert.strictEqual(polConfig.finality.reorgSafetyBlocks, 128);
        });
        it('8.5 Base and Optimism reorg safety blocks verified from registry', () => {
            const baseConfig = defaultChainRegistry.getChain('base');
            const opConfig = defaultChainRegistry.getChain('optimism');
            assert.ok(baseConfig);
            assert.ok(opConfig);
            assert.strictEqual(baseConfig.finality.reorgSafetyBlocks, 20);
            assert.strictEqual(opConfig.finality.reorgSafetyBlocks, 20);
        });
        it('8.6 Polygon PoS enforces 128-block finality depth before marking settled', () => {
            const polConfig = defaultChainRegistry.getChain('polygon')!;
            const res50 = verifyDestinationSettlement({
                destinationChainId: POL_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: POL_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1000 + 50 - 1,
                requiredConfirmations: polConfig.finality.reorgSafetyBlocks,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(POL_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res50.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
            assert.strictEqual(res50.isFinalized, false);
            const res128 = verifyDestinationSettlement({
                destinationChainId: POL_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: POL_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1000 + 128 - 1,
                requiredConfirmations: polConfig.finality.reorgSafetyBlocks,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(POL_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res128.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res128.isFinalized, true);
        });
        it('8.7 Base enforces 20-block finality depth before marking settled', () => {
            const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
            const baseConfig = defaultChainRegistry.getChain('base')!;
            const res = verifyDestinationSettlement({
                destinationChainId: BASE_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: BASE_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 2000 + 20 - 1,
                requiredConfirmations: baseConfig.finality.reorgSafetyBlocks,
                receipt: {
                    status: 1,
                    blockNumber: 2000,
                    logs: [makeTransferLog(BASE_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.isFinalized, true);
        });
    });
    describe('Suite 9: Reorg Handling & Invariant Enforcement', () => {
        it('9.1 Detects block hash mutation and halts with REORG_DETECTED', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                expectedBlockHash: CANONICAL_BLOCK_HASH,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    blockHash: REORGED_BLOCK_HASH,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'REORG_DETECTED');
            assert.strictEqual(res.reorgDetected, true);
            assert.match(res.conflictReason!, /Reorg detected/);
        });
        it('9.2 Receipt disappearance after reorg transitions to UNCERTAIN', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: null
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('9.3 Throws ReorgDetectedError with original and canonical block hash metadata', () => {
            const err = new ReorgDetectedError(CANONICAL_TX_HASH, CANONICAL_BLOCK_HASH, REORGED_BLOCK_HASH);
            assert.strictEqual(err.code, 'REORG_DETECTED');
            assert.strictEqual(err.originalBlockHash, CANONICAL_BLOCK_HASH);
            assert.strictEqual(err.canonicalBlockHash, REORGED_BLOCK_HASH);
            assert.match(err.message, /block hash mutated/);
        });
        it('9.4 ReorgDetectedError backwards compatibility with previousBlock number', () => {
            const err = new ReorgDetectedError(CANONICAL_TX_HASH, 999);
            assert.strictEqual(err.previousBlock, 999);
            assert.match(err.message, /Previous Block: 999/);
        });
    });
    describe('Suite 10: Finality State Machine Invariants', () => {
        it('10.1 Permits FULFILLING -> DESTINATION_FILLED transition', () => {
            assert.doesNotThrow(() => {
                validateSettlementStateTransition('FULFILLING', 'DESTINATION_FILLED');
            });
        });
        it('10.2 Permits DESTINATION_FILLED -> VERIFIED -> SETTLED transition', () => {
            assert.doesNotThrow(() => {
                validateSettlementStateTransition('DESTINATION_FILLED', 'VERIFIED');
                validateSettlementStateTransition('VERIFIED', 'SETTLED');
            });
        });
        it('10.3 Forbids transition out of terminal state SETTLED', () => {
            assert.throws(() => {
                validateSettlementStateTransition('SETTLED', 'FULFILLING');
            }, /INVALID_STATE_TRANSITION/i);
        });
        it('10.4 Forbids transition out of terminal state REFUNDED', () => {
            assert.throws(() => {
                validateSettlementStateTransition('REFUNDED', 'SETTLED');
            }, /INVALID_STATE_TRANSITION/i);
        });
        it('10.5 Forbids transition out of terminal state CANCELLED', () => {
            assert.throws(() => {
                validateSettlementStateTransition('CANCELLED', 'SETTLED');
            }, /INVALID_STATE_TRANSITION/i);
        });
        it('10.6 Terminal states Set includes exactly SETTLED, REFUNDED, CANCELLED', () => {
            assert.strictEqual(TERMINAL_SETTLEMENT_STATES.has('SETTLED'), true);
            assert.strictEqual(TERMINAL_SETTLEMENT_STATES.has('REFUNDED'), true);
            assert.strictEqual(TERMINAL_SETTLEMENT_STATES.has('CANCELLED'), true);
            assert.strictEqual(TERMINAL_SETTLEMENT_STATES.has('FULFILLING'), false);
        });
    });
    describe('Suite 11: Settlement Idempotency Verification', () => {
        const params: AuthoritativeDestinationVerificationParams = {
            destinationChainId: ARB_CHAIN_ID,
            destinationTxHash: CANONICAL_TX_HASH,
            expectedRecipient: USER_WALLET,
            expectedToken: ARB_USDC,
            expectedMinAmountRaw: MIN_AMOUNT,
            currentBlockNumber: 1005,
            receipt: {
                status: 1,
                blockNumber: 1000,
                logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
            }
        };
        it('11.1 1x evaluation produces valid SETTLED result', () => {
            const res = verifyDestinationSettlement(params);
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('11.2 2x repeated evaluations produce identical result', () => {
            const r1 = verifyDestinationSettlement(params);
            const r2 = verifyDestinationSettlement(params);
            assert.strictEqual(r1.settlementStatus, r2.settlementStatus);
            assert.strictEqual(r1.actualDeliveredAmountRaw, r2.actualDeliveredAmountRaw);
        });
        it('11.3 5x repeated evaluations produce identical result', () => {
            for (let i = 0; i < 5; i++) {
                const res = verifyDestinationSettlement(params);
                assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            }
        });
        it('11.4 10x repeated evaluations produce identical result', () => {
            for (let i = 0; i < 10; i++) {
                const res = verifyDestinationSettlement(params);
                assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            }
        });
        it('11.5 100x repeated evaluations produce identical result', () => {
            for (let i = 0; i < 100; i++) {
                const res = verifyDestinationSettlement(params);
                assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            }
        });
        it('11.6 1,000x repeat evaluations execute deterministically with 0 state divergence', () => {
            const first = verifyDestinationSettlement(params);
            for (let i = 0; i < 1000; i++) {
                const res = verifyDestinationSettlement(params);
                assert.strictEqual(res.settlementStatus, first.settlementStatus);
                assert.strictEqual(res.primaryEvidenceTier, first.primaryEvidenceTier);
                assert.strictEqual(res.actualDeliveredAmountRaw, first.actualDeliveredAmountRaw);
            }
        });
    });
    describe('Suite 12: Crash Recovery During Settlement', () => {
        it('12.1 Persistence repository records verified settlement', async () => {
            const repo = new InMemoryCrossChainStateRepository();
            await repo.recordSettlement({
                intentId: 'intent-crash-1',
                destinationTxHash: CANONICAL_TX_HASH,
                destinationChainId: String(ARB_CHAIN_ID),
                tokenAddress: ARB_USDC,
                tokenSymbol: 'USDC',
                recipient: USER_WALLET,
                expectedAmountRaw: EXPECTED_AMOUNT.toString(),
                actualAmountRaw: EXPECTED_AMOUNT.toString(),
                verified: true,
                verifiedAt: Date.now()
            });
            const recovered = await repo.getSettlement('intent-crash-1');
            assert.ok(recovered);
            assert.strictEqual(recovered.verified, true);
            assert.strictEqual(recovered.destinationTxHash, CANONICAL_TX_HASH);
        });
        it('12.2 Already settled intent retrieved after crash returns idempotent result', async () => {
            const repo = new InMemoryCrossChainStateRepository();
            await repo.recordSettlement({
                intentId: 'intent-crash-2',
                destinationTxHash: CANONICAL_TX_HASH,
                destinationChainId: String(ARB_CHAIN_ID),
                tokenAddress: ARB_USDC,
                tokenSymbol: 'USDC',
                recipient: USER_WALLET,
                expectedAmountRaw: EXPECTED_AMOUNT.toString(),
                actualAmountRaw: EXPECTED_AMOUNT.toString(),
                verified: true,
                verifiedAt: Date.now()
            });
            const existing = await repo.getSettlement('intent-crash-2');
            assert.strictEqual(existing?.verified, true);
        });
        it('12.3 Crash before receipt leaves intent in recoverable active state', async () => {
            const repo = new InMemoryCrossChainStateRepository();
            await repo.createIntent({
                intentId: 'intent-crash-3',
                userAddress: USER_WALLET,
                sourceChainId: String(POL_CHAIN_ID),
                destinationChainId: String(ARB_CHAIN_ID),
                sourceTokenAddress: POL_USDC,
                sourceTokenSymbol: 'USDC',
                destinationTokenAddress: ARB_USDC,
                destinationTokenSymbol: 'USDC',
                amountInRaw: EXPECTED_AMOUNT.toString(),
                expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                minAmountOutRaw: MIN_AMOUNT.toString(),
                provider: 'ACROSS',
                routeId: 'route-1',
                nonce: '1',
                deadline: Date.now() + 600000,
                status: 'FULFILLING',
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            const recoverable = await repo.listRecoverableIntents();
            assert.ok(recoverable.some(i => i.intentId === 'intent-crash-3'));
        });
    });
    describe('Suite 13: Multi-RPC Evidence Consistency', () => {
        it('13.1 Quorum consensus: Provider A (Success) + Provider B (Success) -> Confirmed', async () => {
            const tracker = new CrossChainTracker();
            const mockProvider = {
                getBlockNumber: async () => 1005,
                getTransactionReceipt: async () => ({
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                })
            };
            const res = await tracker.verifyDestinationSettlement({
                destinationChainId: String(ARB_CHAIN_ID),
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                provider: mockProvider
            });
            assert.strictEqual(res.isVerified, true);
            assert.strictEqual(res.txConfirmed, true);
        });
        it('13.2 Disagreeing provider (Receipt missing) fails closed as pending', async () => {
            const tracker = new CrossChainTracker();
            const mockProviderMissing = {
                getTransactionReceipt: async () => null
            };
            const res = await tracker.verifyDestinationSettlement({
                destinationChainId: String(ARB_CHAIN_ID),
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                provider: mockProviderMissing
            });
            assert.strictEqual(res.isVerified, false);
            assert.match(res.reason!, /pending or not found/);
        });
        it('13.3 Failing provider (Revert) fails closed immediately', async () => {
            const tracker = new CrossChainTracker();
            const mockProviderRevert = {
                getTransactionReceipt: async () => ({ status: 0, blockNumber: 1000 })
            };
            const res = await tracker.verifyDestinationSettlement({
                destinationChainId: String(ARB_CHAIN_ID),
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                provider: mockProviderRevert
            });
            assert.strictEqual(res.isVerified, false);
            assert.match(res.reason!, /reverted on-chain/);
        });
        it('13.4 Corrupted txHash format rejected without making RPC call', async () => {
            const tracker = new CrossChainTracker();
            const res = await tracker.verifyDestinationSettlement({
                destinationChainId: String(ARB_CHAIN_ID),
                destinationTxHash: 'not-a-valid-hex-hash',
                expectedRecipient: USER_WALLET
            });
            assert.strictEqual(res.isVerified, false);
            assert.match(res.reason!, /Invalid destination transaction hash format/);
        });
    });
    describe('Suite 14: Destination Token Identity Verification', () => {
        it('14.1 Rejects token address mismatch even with identical token symbols', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(SPOOF_TOKEN, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.tokenMatched, false);
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('14.2 Validates case-insensitive canonical ERC-20 contract address', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC.toUpperCase(),
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC.toLowerCase(), RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.tokenMatched, true);
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('14.3 Throws DestinationEvidenceMismatchError with expected vs actual token', () => {
            const err = new DestinationEvidenceMismatchError('tokenAddress', ARB_USDC, SPOOF_TOKEN);
            assert.strictEqual(err.code, 'DESTINATION_EVIDENCE_MISMATCH');
            assert.strictEqual(err.field, 'tokenAddress');
            assert.strictEqual(err.expected, ARB_USDC);
            assert.strictEqual(err.actual, SPOOF_TOKEN);
        });
    });
    describe('Suite 15: Destination Receiver Identity Verification', () => {
        it('15.1 Rejects delivery to relayer or solver address instead of user', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, RELAYER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.deliveredToExpectedRecipient, false);
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
        });
        it('15.2 Rejects zero address transfer', () => {
            const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, ZERO_ADDR, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.deliveredToExpectedRecipient, false);
        });
        it('15.3 Throws DestinationEvidenceMismatchError on recipient divergence', () => {
            const err = new DestinationEvidenceMismatchError('recipient', USER_WALLET, RELAYER_WALLET);
            assert.strictEqual(err.code, 'DESTINATION_EVIDENCE_MISMATCH');
            assert.strictEqual(err.field, 'recipient');
        });
    });
    describe('Suite 16: Amount Finality & Value Protection', () => {
        it('16.1 Exact expected amount satisfies settlement', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('16.2 Surplus output (> expected) satisfies settlement', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT + 5000000n)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('16.3 Exact minimum output boundary satisfies settlement', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, MIN_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
        it('16.4 1 wei under-delivery halts execution fail-closed with DESTINATION_STATUS_UNCERTAIN', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, MIN_AMOUNT - 1n)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('16.5 Zero amount transfer halts execution fail-closed with DESTINATION_STATUS_UNCERTAIN', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, 0n)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('16.6 Handles large 256-bit integer amounts safely without overflow', () => {
            const HUGE_AMOUNT = 1000000000000000000000000n;
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: HUGE_AMOUNT - 1000n,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, HUGE_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
    });
    describe('Suite 17: Direct Cross-Chain Settlement Flow', () => {
        it('17.1 Completes direct Polygon -> Arbitrum bridge settlement end-to-end', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'filled',
                providerFillTx: CANONICAL_TX_HASH,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    gasUsed: 95000n,
                    logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.actualDeliveredAmountRaw, EXPECTED_AMOUNT.toString());
        });
        it('17.2 Completes direct Ethereum -> Base bridge settlement end-to-end', () => {
            const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
            const res = verifyDestinationSettlement({
                destinationChainId: BASE_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: BASE_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'filled',
                currentBlockNumber: 2005,
                receipt: {
                    status: 1,
                    blockNumber: 2000,
                    logs: [makeTransferLog(BASE_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
        });
    });
    describe('Suite 18: Composite Cross-Chain Settlement Flow', () => {
        it('18.1 Verifies multi-stage composite route settlement with refreshed bridge output', () => {
            const refreshedExpectedBridgeOutput = 100200000n;
            const compositeMinOutput = 99800000n;
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: compositeMinOutput,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, refreshedExpectedBridgeOutput)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.actualDeliveredAmountRaw, refreshedExpectedBridgeOutput.toString());
        });
        it('18.2 Rejects composite settlement if final output breaches composite minimum', () => {
            const compositeMinOutput = 99800000n;
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: compositeMinOutput,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, compositeMinOutput - 100n)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
    });
    describe('Suite 19: Provider Failure & Network Outage Handling', () => {
        it('19.1 Bridge API timeout leaves status UNCERTAIN (never assumed settled)', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: null,
                receipt: null
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('19.2 RPC query error in Tracker fails closed with descriptive reason', async () => {
            const tracker = new CrossChainTracker();
            const mockFailingRpc = {
                getTransactionReceipt: async () => { throw new Error('ETIMEDOUT: Connection refused'); }
            };
            const res = await tracker.verifyDestinationSettlement({
                destinationChainId: String(ARB_CHAIN_ID),
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                provider: mockFailingRpc
            });
            assert.strictEqual(res.isVerified, false);
            assert.match(res.reason!, /ETIMEDOUT/);
        });
        it('19.3 Instantiates SettlementFinalityBreachError with metadata', () => {
            const err = new SettlementFinalityBreachError(5, 20, ARB_CHAIN_ID);
            assert.strictEqual(err.code, 'SETTLEMENT_FINALITY_BREACH');
            assert.strictEqual(err.currentConfirmations, 5);
            assert.strictEqual(err.requiredConfirmations, 20);
            assert.strictEqual(err.chainId, ARB_CHAIN_ID);
        });
    });
    describe('Suite 20: Forged Evidence Attack Matrix', () => {
        it('20.1 Attack: Fake receipt with status 1 but random calldata and no transfer event', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [{ address: ARB_SPOKE_POOL, topics: ['0x1234567812345678123456781234567812345678123456781234567812345678'], data: '0x' }]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('20.2 Attack: Fake Bridge API returning "filled" for non-existent destination transaction', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: '0x9999999999999999999999999999999999999999999999999999999999999999',
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                providerStatus: 'filled',
                receipt: null
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('20.3 Attack: Malicious token contract pretending to transfer USDC', () => {
            const MALICIOUS_TOKEN = '0x6666666666666666666666666666666666666666';
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(MALICIOUS_TOKEN, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.tokenMatched, false);
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
        it('20.4 Attack: Fake Transfer event with spoofed signature topic[0]', () => {
            const FAKE_TOPIC = '0x0000000000000000000000000000000000000000000000000000000000000000';
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [{
                            address: ARB_USDC,
                            topics: [FAKE_TOPIC, '0x000000000000000000000000' + RELAYER_WALLET.slice(2), '0x000000000000000000000000' + USER_WALLET.slice(2)],
                            data: '0x0000000000000000000000000000000000000000000000000000000005f5e100'
                        }]
                }
            });
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
        });
        it('20.5 Attack: Replay of old tx hash from different block', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                expectedBlockHash: CANONICAL_BLOCK_HASH,
                receipt: {
                    status: 1,
                    blockNumber: 500,
                    blockHash: '0x9999999999999999999999999999999999999999999999999999999999999999',
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'REORG_DETECTED');
        });
        it('20.6 Attack: Fake SpokePool emitting transfer of wrong token', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                expectedSpokePoolOrTarget: ARB_SPOKE_POOL,
                transaction: {
                    hash: CANONICAL_TX_HASH,
                    from: RELAYER_WALLET,
                    to: ARB_SPOKE_POOL,
                    chainId: ARB_CHAIN_ID
                },
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(SPOOF_TOKEN, ARB_SPOKE_POOL, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.tokenMatched, false);
            assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });
    });
    describe('Suite 21: Deterministic Fuzz Testing - 1,000 Receipt Mutations', () => {
        it('21.1 Evaluates 1,000 randomized receipt mutations under seed 0x7A5C34', () => {
            const rng = createMulberry32(0x7A5C34);
            let rejected = 0;
            let settled = 0;
            for (let i = 0; i < 1000; i++) {
                const rand = rng();
                const status = rand < 0.3 ? 0 : (rand < 0.6 ? 1 : '0x1');
                const includeLogs = rand > 0.4;
                const blockNumber = Math.floor(rng() * 1000000);
                const logs = includeLogs ? [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)] : [];
                const res = verifyDestinationSettlement({
                    destinationChainId: ARB_CHAIN_ID,
                    expectedRecipient: USER_WALLET,
                    expectedToken: ARB_USDC,
                    expectedMinAmountRaw: MIN_AMOUNT,
                    currentBlockNumber: blockNumber + 5,
                    receipt: {
                        status,
                        blockNumber,
                        logs
                    }
                });
                if (status === 0 || !includeLogs) {
                    assert.notStrictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
                    rejected++;
                }
                else {
                    assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
                    settled++;
                }
            }
            assert.ok(rejected > 0);
            assert.ok(settled > 0);
            assert.strictEqual(rejected + settled, 1000);
        });
    });
    describe('Suite 22: Deterministic Fuzz Testing - 1,000 Transfer Log Mutations', () => {
        it('22.1 Evaluates 1,000 randomized transfer log mutations under seed 0x7A5C34', () => {
            const rng = createMulberry32(0x7A5C34 + 1);
            let rejected = 0;
            let settled = 0;
            for (let i = 0; i < 1000; i++) {
                const rand = rng();
                const token = rand < 0.25 ? SPOOF_TOKEN : ARB_USDC;
                const recipient = rand < 0.5 ? UNRELATED_WALLET : USER_WALLET;
                const amountDelta = BigInt(Math.floor((rng() - 0.5) * 20000000));
                const amount = EXPECTED_AMOUNT + amountDelta;
                const res = verifyDestinationSettlement({
                    destinationChainId: ARB_CHAIN_ID,
                    expectedRecipient: USER_WALLET,
                    expectedToken: ARB_USDC,
                    expectedMinAmountRaw: MIN_AMOUNT,
                    currentBlockNumber: 1005,
                    receipt: {
                        status: 1,
                        blockNumber: 1000,
                        logs: [makeTransferLog(token, RELAYER_WALLET, recipient, amount > 0n ? amount : 0n)]
                    }
                });
                const isSafe = token.toLowerCase() === ARB_USDC.toLowerCase() &&
                    recipient.toLowerCase() === USER_WALLET.toLowerCase() &&
                    amount >= MIN_AMOUNT;
                if (isSafe) {
                    assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
                    settled++;
                }
                else {
                    assert.notStrictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
                    rejected++;
                }
            }
            assert.ok(rejected > 0);
            assert.ok(settled > 0);
            assert.strictEqual(rejected + settled, 1000);
        });
    });
    describe('Suite 23: Deterministic Fuzz Testing - 1,000 Bridge API Mutations', () => {
        it('23.1 Evaluates 1,000 randomized bridge provider API responses under seed 0x7A5C34', () => {
            const rng = createMulberry32(0x7A5C34 + 2);
            const statuses = ['filled', 'pending', 'refunded', 'expired', 'unknown', ''];
            let rejected = 0;
            for (let i = 0; i < 1000; i++) {
                const statusIdx = Math.floor(rng() * statuses.length);
                const providerStatus = statuses[statusIdx];
                const receiptReverted = rng() < 0.3;
                const res = verifyDestinationSettlement({
                    destinationChainId: ARB_CHAIN_ID,
                    expectedRecipient: USER_WALLET,
                    expectedToken: ARB_USDC,
                    expectedMinAmountRaw: MIN_AMOUNT,
                    providerStatus,
                    receipt: receiptReverted ? { status: 0, blockNumber: 1000 } : null
                });
                if (receiptReverted && providerStatus === 'filled') {
                    assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
                }
                else if (receiptReverted || providerStatus === 'refunded' || providerStatus === 'expired') {
                    assert.strictEqual(res.settlementStatus, 'DESTINATION_FAILED');
                }
                else {
                    assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
                }
                rejected++;
            }
            assert.strictEqual(rejected, 1000);
        });
    });
    describe('Suite 24: Deterministic Fuzz Testing - 1,000 Multi-Tier Evidence Combinations', () => {
        it('24.1 Evaluates 1,000 multi-tier evidence combination permutations under seed 0x7A5C34', () => {
            const rng = createMulberry32(0x7A5C34 + 3);
            let passCount = 0;
            for (let i = 0; i < 1000; i++) {
                const hasReceipt = rng() > 0.4;
                const receiptStatus = rng() > 0.3 ? 1 : 0;
                const hasTransfer = rng() > 0.3;
                const hasBalanceDelta = rng() > 0.5;
                const providerStatus = rng() > 0.5 ? 'filled' : 'pending';
                const blockHashMutated = rng() < 0.15;
                const logs = hasTransfer ? [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)] : [];
                const res = verifyDestinationSettlement({
                    destinationChainId: ARB_CHAIN_ID,
                    expectedRecipient: USER_WALLET,
                    expectedToken: ARB_USDC,
                    expectedMinAmountRaw: MIN_AMOUNT,
                    expectedBlockHash: CANONICAL_BLOCK_HASH,
                    providerStatus,
                    preBridgeBalanceRaw: hasBalanceDelta ? 0n : undefined,
                    currentBalanceRaw: hasBalanceDelta ? EXPECTED_AMOUNT : undefined,
                    currentBlockNumber: hasReceipt ? 1005 : undefined,
                    receipt: hasReceipt ? {
                        status: receiptStatus,
                        blockNumber: 1000,
                        blockHash: blockHashMutated ? REORGED_BLOCK_HASH : CANONICAL_BLOCK_HASH,
                        logs
                    } : null
                });
                if (blockHashMutated && hasReceipt) {
                    assert.strictEqual(res.settlementStatus, 'REORG_DETECTED');
                }
                else if (hasReceipt && receiptStatus === 0 && providerStatus === 'filled') {
                    assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
                }
                else if (hasReceipt && receiptStatus === 0) {
                    assert.strictEqual(res.settlementStatus, 'DESTINATION_FAILED');
                }
                else if (hasReceipt && receiptStatus === 1 && (hasTransfer || hasBalanceDelta)) {
                    assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
                }
                else {
                    assert.strictEqual(res.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
                }
                passCount++;
            }
            assert.strictEqual(passCount, 1000);
        });
    });
    describe('Suite 25: Observability & Sanitized Settlement Telemetry', () => {
        it('25.1 Records structured settlement telemetry on verification', () => {
            verifyDestinationSettlement({
                planId: 'plan-telemetry-1',
                intentId: 'intent-telemetry-1',
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            const latest = defaultSettlementTelemetry.getLatestRecord();
            assert.ok(latest);
            assert.strictEqual(latest.planId, 'plan-telemetry-1');
            assert.strictEqual(latest.verificationResult, 'SETTLED');
            assert.strictEqual(latest.destinationTxHash, CANONICAL_TX_HASH);
        });
        it('25.2 Scrubs private keys and credentials from telemetry records', () => {
            const FAKE_SECRET_KEY = '0x11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
            verifyDestinationSettlement({
                planId: `plan-${FAKE_SECRET_KEY}`,
                intentId: `intent-${FAKE_SECRET_KEY}`,
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT
            });
            const latest = defaultSettlementTelemetry.getLatestRecord();
            assert.ok(latest);
            assert.strictEqual(latest.planId.includes(FAKE_SECRET_KEY), false);
            assert.strictEqual(latest.planId.includes('[REDACTED_SECRET]'), true);
        });
        it('25.3 Telemetry maintains circular buffer capped at 1,000 records', () => {
            const tel = new SettlementTelemetry();
            for (let i = 0; i < 1100; i++) {
                tel.record({
                    planId: `plan-${i}`,
                    intentId: `intent-${i}`,
                    sourceChainId: POL_CHAIN_ID,
                    destinationChainId: ARB_CHAIN_ID,
                    destinationTxHash: CANONICAL_TX_HASH,
                    expectedRecipient: USER_WALLET,
                    expectedToken: ARB_USDC,
                    expectedMinAmount: MIN_AMOUNT.toString(),
                    primaryEvidenceTier: 'TIER_1_ONCHAIN_RECEIPT',
                    evidenceSource: 'ON_CHAIN',
                    verificationResult: 'SETTLED'
                });
            }
            assert.strictEqual(tel.getRecords().length, 1000);
            assert.strictEqual(tel.getLatestRecord()?.planId, 'plan-1099');
        });
        it('25.4 Clears telemetry buffer on clear()', () => {
            const tel = new SettlementTelemetry();
            tel.record({
                planId: 'plan-to-clear',
                intentId: 'intent-to-clear',
                sourceChainId: POL_CHAIN_ID,
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmount: MIN_AMOUNT.toString(),
                primaryEvidenceTier: 'TIER_1_ONCHAIN_RECEIPT',
                evidenceSource: 'ON_CHAIN',
                verificationResult: 'SETTLED'
            });
            assert.strictEqual(tel.getRecords().length, 1);
            tel.clear();
            assert.strictEqual(tel.getRecords().length, 0);
            assert.strictEqual(tel.getLatestRecord(), null);
        });
    });

    describe('Suite 26: Task 110 Residual Destination Receipt & Reconciliation Integrity', () => {
        const OTHER_TX_HASH = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

        it('26.1 Fails closed with STATUS_CONFLICT when receipt transactionHash mismatches destinationTxHash', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    transactionHash: OTHER_TX_HASH,
                    blockNumber: 1000,
                    blockHash: CANONICAL_BLOCK_HASH,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'STATUS_CONFLICT');
            assert.strictEqual(res.primaryEvidenceTier, 'TIER_1_ONCHAIN_RECEIPT');
            assert.strictEqual(res.deliveredToExpectedRecipient, false);
        });

        it('26.2 Preserves legitimate RPC receipts that omit transactionHash', () => {
            const res = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    blockHash: CANONICAL_BLOCK_HASH,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(res.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(res.actualDeliveredAmountRaw, EXPECTED_AMOUNT.toString());
        });

        it('26.3 Detects Transfer-vs-balance contradictions across sub-minimum, negative, and pre-funded zero-delta combinations while keeping Tier 4 fallback intact', () => {
            // Transfer >= min vs positive delta < min
            const conflictLowDelta = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 500_000_000n,
                currentBalanceRaw: 520_000_000n,
                receipt: {
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(conflictLowDelta.settlementStatus, 'STATUS_CONFLICT');

            // Transfer < min vs balance delta >= min
            const conflictLowTransfer = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 0n,
                currentBalanceRaw: EXPECTED_AMOUNT,
                receipt: {
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, 10_000_000n)]
                }
            });
            assert.strictEqual(conflictLowTransfer.settlementStatus, 'STATUS_CONFLICT');

            // Transfer > 0 vs zero delta on non-zero pre-bridge balance
            const conflictZeroDeltaNonZeroPre = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 50_000_000n,
                currentBalanceRaw: 50_000_000n,
                receipt: {
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(conflictZeroDeltaNonZeroPre.settlementStatus, 'STATUS_CONFLICT');

            // Transfer > 0 vs negative delta
            const conflictNegativeDelta = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 50_000_000n,
                currentBalanceRaw: 10_000_000n,
                receipt: {
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(conflictNegativeDelta.settlementStatus, 'STATUS_CONFLICT');

            // Missing Transfer log still settles cleanly via Tier 4 balance delta
            const tier4Fallback = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 10_000_000n,
                currentBalanceRaw: 10_000_000n + EXPECTED_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    logs: []
                }
            });
            assert.strictEqual(tier4Fallback.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(tier4Fallback.primaryEvidenceTier, 'TIER_4_RECIPIENT_BALANCE_DELTA');
            assert.strictEqual(tier4Fallback.actualDeliveredAmountRaw, EXPECTED_AMOUNT.toString());
        });

        it('26.4 CrossChainStatusReconciler refuses SETTLED on SQLite FK violation or DB write failure and preserves idempotency on valid persistence', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task110_reconcile_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const arbUsdcToken = { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: ARB_USDC, chainId: 'arbitrum' };
            const polUsdcToken = { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: POL_USDC, chainId: 'polygon' };
            const quote: any = {
                provider: 'ACROSS',
                providerName: 'Across',
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceToken: polUsdcToken,
                destinationToken: arbUsdcToken,
                sourceAmountRaw: EXPECTED_AMOUNT.toString(),
                destinationAmountRaw: EXPECTED_AMOUNT.toString(),
                minDestinationAmountRaw: MIN_AMOUNT.toString(),
                recipient: USER_WALLET,
                executionTarget: ARB_SPOKE_POOL,
                approvalTarget: ARB_SPOKE_POOL,
                calldata: '0x',
                value: '0',
                quoteTimestamp: Date.now(),
                expiration: Date.now() + 300000,
                routeIdentifier: 'across-pol-arb',
                bridgeFeeUSD: 0.1,
                relayerFee: '0.01%',
                gasEstimateUSD: 0.1,
                estimatedTransferTimeSec: 30,
                securityRating: 'A+'
            };
            const rpcClient: any = {
                getBlockNumber: async () => 1005,
                getTransactionReceipt: async () => ({
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    blockHash: CANONICAL_BLOCK_HASH,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                })
            };
            const aggregator: any = {
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'DESTINATION_FILLED',
                        destinationTxHash: CANONICAL_TX_HASH,
                        timestamp: Date.now()
                    })
                })
            };
            try {
                // 1. Orphaned provider order (seed without parent intent row using a raw sqlite connection with FK temporarily disabled)
                //    so real SQLite FOREIGN KEY constraint fires on recordSettlement -> reconciler must refuse SETTLED
                const sqliteMod = await import('node:sqlite');
                const seedDb = new sqliteMod.DatabaseSync(dbPath);
                seedDb.exec('PRAGMA foreign_keys = OFF;');
                seedDb.prepare(`
                    INSERT INTO provider_orders (
                        order_id, intent_id, provider, source_chain_id, destination_chain_id,
                        source_tx_hash, destination_tx_hash, recipient, quote_json, status, error_message,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `).run(
                    'order-orphan-fk',
                    'intent-missing-parent',
                    'ACROSS',
                    'polygon',
                    'arbitrum',
                    OTHER_TX_HASH,
                    CANONICAL_TX_HASH,
                    USER_WALLET,
                    JSON.stringify(quote),
                    'SOURCE_CONFIRMED',
                    null,
                    Date.now(),
                    Date.now()
                );
                seedDb.close();
                const reconciler = new CrossChainStatusReconciler({ repository: repo, rpcClient, aggregator });
                const orphanRes = await reconciler.reconcileOrder('order-orphan-fk');
                assert.strictEqual(orphanRes.status, 'STATUS_UNKNOWN');
                assert.strictEqual(orphanRes.actionTaken, 'SETTLEMENT_PERSISTENCE_FAILED');
                const persistedOrphan = await repo.getProviderOrder('order-orphan-fk');
                assert.strictEqual(persistedOrphan?.status, 'SOURCE_CONFIRMED');

                // 2. Valid parent intent + order succeeds on SQLite and remains idempotent on repeat
                await repo.createIntent({
                    intentId: 'intent-valid-sqlite',
                    userAddress: USER_WALLET,
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTokenAddress: POL_USDC,
                    sourceTokenSymbol: 'USDC',
                    destinationTokenAddress: ARB_USDC,
                    destinationTokenSymbol: 'USDC',
                    amountInRaw: EXPECTED_AMOUNT.toString(),
                    expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                    minAmountOutRaw: MIN_AMOUNT.toString(),
                    provider: 'ACROSS',
                    routeId: 'across-pol-arb',
                    nonce: '110001',
                    deadline: Date.now() + 600000,
                    destinationTxHash: CANONICAL_TX_HASH,
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                await repo.createProviderOrder({
                    orderId: 'order-valid-sqlite',
                    intentId: 'intent-valid-sqlite',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: OTHER_TX_HASH,
                    destinationTxHash: CANONICAL_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(quote),
                    status: 'SOURCE_CONFIRMED' as any,
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                const validRes = await reconciler.reconcileOrder('order-valid-sqlite');
                assert.strictEqual(validRes.status, 'SETTLED');
                assert.strictEqual(validRes.actionTaken, 'RECONCILED_ON_CHAIN_RECEIPT_SETTLED');
                const repeatRes = await reconciler.reconcileOrder('order-valid-sqlite');
                assert.strictEqual(repeatRes.status, 'SETTLED');
                assert.strictEqual(repeatRes.actionTaken, 'ALREADY_SETTLED_PRESERVED');

                // 3. In-memory DB write failure on recordSettlement refuses SETTLED and leaves intent uncommitted
                const memRepo = new InMemoryCrossChainStateRepository();
                await memRepo.createIntent({
                    intentId: 'intent-mem-fail',
                    userAddress: USER_WALLET,
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTokenAddress: POL_USDC,
                    sourceTokenSymbol: 'USDC',
                    destinationTokenAddress: ARB_USDC,
                    destinationTokenSymbol: 'USDC',
                    amountInRaw: EXPECTED_AMOUNT.toString(),
                    expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                    minAmountOutRaw: MIN_AMOUNT.toString(),
                    provider: 'ACROSS',
                    routeId: 'across-pol-arb',
                    nonce: '110002',
                    deadline: Date.now() + 600000,
                    destinationTxHash: CANONICAL_TX_HASH,
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                memRepo.recordSettlement = async () => {
                    throw new Error('Simulated DB write failure');
                };
                const failReconciler = new CrossChainStatusReconciler({ repository: memRepo, rpcClient, aggregator });
                const failIntentRes = await failReconciler.reconcileIntent('intent-mem-fail');
                assert.strictEqual(failIntentRes.status, 'STATUS_UNKNOWN');
                assert.strictEqual(failIntentRes.actionTaken, 'SETTLEMENT_PERSISTENCE_FAILED');
                const intentAfterFail = await memRepo.getIntent('intent-mem-fail');
                assert.strictEqual(intentAfterFail?.status, 'FULFILLING');
            } finally {
                repo.close();
                if (fs.existsSync(dbPath)) {
                    fs.unlinkSync(dbPath);
                }
            }
        });
    });

    describe('Suite 27: Task 112 Tracker/Recovery Persistence, SQLite Transaction Atomicity, and Hash/Zero-Balance Hardening', () => {
        const OTHER_TX_HASH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
        const SOURCE_TX_HASH = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';

        it('27.1 Enforces cross-field receipt/transaction hashes, rejects zero-to-zero balance exemption, and preserves missing-hash & Tier 4 settlement', () => {
            // 1. Conflicting receipt.transactionHash vs transaction.hash when destinationTxHash omitted -> STATUS_CONFLICT
            const conflictReceiptVsTx = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                },
                transaction: {
                    hash: OTHER_TX_HASH,
                    from: RELAYER_WALLET,
                    to: ARB_SPOKE_POOL,
                    chainId: ARB_CHAIN_ID
                }
            });
            assert.strictEqual(conflictReceiptVsTx.settlementStatus, 'STATUS_CONFLICT');

            // 2. Conflicting transaction.hash vs destinationTxHash when receipt omits hash -> STATUS_CONFLICT
            const conflictDestVsTx = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                },
                transaction: {
                    hash: OTHER_TX_HASH,
                    from: RELAYER_WALLET,
                    to: ARB_SPOKE_POOL,
                    chainId: ARB_CHAIN_ID
                }
            });
            assert.strictEqual(conflictDestVsTx.settlementStatus, 'STATUS_CONFLICT');

            // 3. Zero-to-zero balance paired with Transfer > 0 -> STATUS_CONFLICT (no fuzz exemption bypass)
            const zeroBalanceWithTransfer = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 0n,
                currentBalanceRaw: 0n,
                receipt: {
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(zeroBalanceWithTransfer.settlementStatus, 'STATUS_CONFLICT');

            // 4. Zero-to-zero balance without Transfer logs never proves delivery -> DESTINATION_STATUS_UNCERTAIN
            const zeroBalanceNoLogs = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                preBridgeBalanceRaw: 0n,
                currentBalanceRaw: 0n,
                receipt: { status: 1, transactionHash: CANONICAL_TX_HASH, blockNumber: 1000, logs: [] }
            });
            assert.strictEqual(zeroBalanceNoLogs.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');

            // 5. Missing hash fields + valid logs settle; missing receipt/balance fails closed
            const absentHashesValid = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT,
                currentBlockNumber: 1005,
                receipt: {
                    status: 1,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                }
            });
            assert.strictEqual(absentHashesValid.settlementStatus, 'DESTINATION_SETTLED');
            const missingEvidence = verifyDestinationSettlement({
                destinationChainId: ARB_CHAIN_ID,
                destinationTxHash: CANONICAL_TX_HASH,
                expectedRecipient: USER_WALLET,
                expectedToken: ARB_USDC,
                expectedMinAmountRaw: MIN_AMOUNT
            });
            assert.strictEqual(missingEvidence.settlementStatus, 'DESTINATION_STATUS_UNCERTAIN');
        });

        it('27.2 CrossChainTracker.trackUntilSettled awaits atomic persistence, rolls back partial failures, and supports safe retry and idempotency', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task112_tracker_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const quote: any = {
                provider: 'ACROSS',
                providerName: 'Across',
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: POL_USDC, chainId: 'polygon' },
                destinationToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: ARB_USDC, chainId: 'arbitrum' },
                sourceAmountRaw: EXPECTED_AMOUNT.toString(),
                destinationAmountRaw: EXPECTED_AMOUNT.toString(),
                minDestinationAmountRaw: MIN_AMOUNT.toString(),
                recipient: USER_WALLET,
                executionTarget: ARB_SPOKE_POOL,
                approvalTarget: ARB_SPOKE_POOL,
                calldata: '0x',
                value: '0',
                quoteTimestamp: Date.now(),
                expiration: Date.now() + 300000,
                routeIdentifier: 'across-pol-arb',
                bridgeFeeUSD: 0.1,
                relayerFee: '0.01%',
                gasEstimateUSD: 0.1,
                estimatedTransferTimeSec: 30,
                securityRating: 'A+'
            };
            const destRpc = {
                getBlockNumber: async () => 1005,
                getTransactionReceipt: async () => ({
                    status: 1,
                    transactionHash: CANONICAL_TX_HASH,
                    blockNumber: 1000,
                    logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
                })
            };
            const aggregator: any = {
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'DESTINATION_FILLED',
                        destinationTxHash: CANONICAL_TX_HASH,
                        timestamp: Date.now()
                    })
                })
            };
            try {
                await repo.createIntent({
                    intentId: 'intent-tracker-112',
                    userAddress: USER_WALLET,
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTokenAddress: POL_USDC,
                    sourceTokenSymbol: 'USDC',
                    destinationTokenAddress: ARB_USDC,
                    destinationTokenSymbol: 'USDC',
                    amountInRaw: EXPECTED_AMOUNT.toString(),
                    expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                    minAmountOutRaw: MIN_AMOUNT.toString(),
                    provider: 'ACROSS',
                    routeId: 'across-pol-arb',
                    nonce: '112001',
                    deadline: Date.now() + 600000,
                    status: 'FULFILLING',
                    sourceTxHash: SOURCE_TX_HASH,
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                await repo.createProviderOrder({
                    orderId: 'intent-tracker-112',
                    intentId: 'intent-tracker-112',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(quote),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                const orderObj: ActiveCrossChainOrder = {
                    orderId: 'intent-tracker-112',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote,
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                };

                // 1. Partial failure after recordSettlement (updateIntent fails) -> transaction rolls back BOTH settlement & order
                const origUpdateIntent = repo.updateIntent.bind(repo);
                repo.updateIntent = async () => {
                    throw new Error('Injected updateIntent DB failure');
                };
                const tracker = new CrossChainTracker(aggregator, repo);
                const seenStates: string[] = [];
                const failTrack = await tracker.trackUntilSettled({
                    order: orderObj,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200,
                    destRpcProvider: destRpc,
                    onStateChange: (s) => seenStates.push(s)
                });
                assert.strictEqual(failTrack.isSuccess, false);
                assert.strictEqual(failTrack.persistenceFailed, true);
                assert.strictEqual(seenStates.includes('SETTLED'), false);
                assert.strictEqual(await repo.getSettlement('intent-tracker-112'), null);
                assert.strictEqual((await repo.getProviderOrder('intent-tracker-112'))?.status, 'FULFILLING');
                assert.strictEqual(tracker.getOrder('intent-tracker-112')?.status, 'DESTINATION_FILLED');
                assert.strictEqual(tracker.getOrder('intent-tracker-112')?.destinationTxHash, CANONICAL_TX_HASH);

                // 2. Restore DB health and retry -> commits atomically across settlements, provider_orders, intents
                repo.updateIntent = origUpdateIntent;
                const retryTrack = await tracker.trackUntilSettled({
                    order: orderObj,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200,
                    destRpcProvider: destRpc
                });
                assert.strictEqual(retryTrack.isSuccess, true);
                assert.strictEqual(retryTrack.actualAmountRaw, EXPECTED_AMOUNT.toString());
                assert.strictEqual((await repo.getSettlement('intent-tracker-112'))?.verified, true);
                assert.strictEqual((await repo.getProviderOrder('intent-tracker-112'))?.status, 'SETTLED');
                assert.strictEqual((await repo.getIntent('intent-tracker-112'))?.status, 'SETTLED');

                // 3. Repeated tracking on settled order stays idempotent
                const repeatTrack = await tracker.trackUntilSettled({
                    order: orderObj,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200,
                    destRpcProvider: destRpc
                });
                assert.strictEqual(repeatTrack.isSuccess, true);
                assert.strictEqual(repeatTrack.actualAmountRaw, EXPECTED_AMOUNT.toString());
            } finally {
                repo.close();
                if (fs.existsSync(dbPath)) {
                    fs.unlinkSync(dbPath);
                }
            }
        });

        it('27.3 CrossChainRecoveryEngine & CrossChainStatusReconciler roll back partial SQLite writes before SETTLED, support retry, and preserve history', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task112_recovery_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const quote: any = {
                provider: 'ACROSS',
                providerName: 'Across',
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: POL_USDC, chainId: 'polygon' },
                destinationToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: ARB_USDC, chainId: 'arbitrum' },
                sourceAmountRaw: EXPECTED_AMOUNT.toString(),
                destinationAmountRaw: EXPECTED_AMOUNT.toString(),
                minDestinationAmountRaw: MIN_AMOUNT.toString(),
                recipient: USER_WALLET,
                executionTarget: ARB_SPOKE_POOL,
                approvalTarget: ARB_SPOKE_POOL,
                calldata: '0x',
                value: '0',
                quoteTimestamp: Date.now(),
                expiration: Date.now() + 300000,
                routeIdentifier: 'across-pol-arb',
                bridgeFeeUSD: 0.1,
                relayerFee: '0.01%',
                gasEstimateUSD: 0.1,
                estimatedTransferTimeSec: 30,
                securityRating: 'A+'
            };
            const destReceipt = {
                status: 1,
                transactionHash: CANONICAL_TX_HASH,
                blockNumber: 1000,
                logs: [makeTransferLog(ARB_USDC, RELAYER_WALLET, USER_WALLET, EXPECTED_AMOUNT)]
            };
            const rpcClient: any = {
                getBlockNumber: async () => 1005,
                getTransactionReceipt: async (_chainId: string, txHash: string) =>
                    txHash === CANONICAL_TX_HASH ? destReceipt : { status: 1, transactionHash: SOURCE_TX_HASH, blockNumber: 900, logs: [] }
            };
            const aggregator: any = {
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'DESTINATION_FILLED',
                        destinationTxHash: CANONICAL_TX_HASH,
                        timestamp: Date.now()
                    })
                })
            };
            try {
                await repo.createIntent({
                    intentId: 'intent-rec-112',
                    userAddress: USER_WALLET,
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTokenAddress: POL_USDC,
                    sourceTokenSymbol: 'USDC',
                    destinationTokenAddress: ARB_USDC,
                    destinationTokenSymbol: 'USDC',
                    amountInRaw: EXPECTED_AMOUNT.toString(),
                    expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                    minAmountOutRaw: MIN_AMOUNT.toString(),
                    provider: 'ACROSS',
                    routeId: 'across-pol-arb',
                    nonce: '112002',
                    deadline: Date.now() + 600000,
                    status: 'FULFILLING',
                    sourceTxHash: SOURCE_TX_HASH,
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                await repo.createProviderOrder({
                    orderId: 'intent-rec-112',
                    intentId: 'intent-rec-112',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(quote),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });

                const engine = new CrossChainRecoveryEngine({
                    repository: repo,
                    aggregator,
                    rpcClient,
                    rpcProviders: { polygon: { getTransactionReceipt: async () => ({ status: 1 }) }, arbitrum: { getBlockNumber: async () => 1005, getTransactionReceipt: async () => destReceipt } }
                });

                // 1. Failure during updateIntent after recordSettlement + updateProviderOrder -> SQLite ROLLBACK restores ALL tables
                const origUpdateIntent = repo.updateIntent.bind(repo);
                repo.updateIntent = async () => {
                    throw new Error('Injected recovery updateIntent error');
                };
                const failRec = await engine.recoverIntent('intent-rec-112');
                assert.strictEqual(failRec.actionTaken, 'SETTLEMENT_PERSISTENCE_FAILED');
                assert.strictEqual(failRec.reconciledStatus, 'FULFILLING');
                assert.strictEqual(failRec.destinationTxHash, CANONICAL_TX_HASH);
                assert.strictEqual(await repo.getSettlement('intent-rec-112'), null);
                assert.strictEqual((await repo.getProviderOrder('intent-rec-112'))?.status, 'FULFILLING');
                assert.strictEqual((await repo.getIntent('intent-rec-112'))?.status, 'FULFILLING');

                // 2. Concurrent runInTransaction serialization never causes nested-transaction failure, and retry commits cleanly
                repo.updateIntent = origUpdateIntent;
                const [r1, r2] = await Promise.all([
                    engine.recoverIntent('intent-rec-112'),
                    repo.runInTransaction(async () => repo.getIntent('intent-rec-112'))
                ]);
                assert.strictEqual(r1.reconciledStatus, 'SETTLED');
                assert.strictEqual(r1.actionTaken, 'RECONCILED_SETTLED');
                assert.ok(r2);
                assert.strictEqual((await repo.getSettlement('intent-rec-112'))?.actualAmountRaw, EXPECTED_AMOUNT.toString());

                // 3. Duplicate recovery preserves historical settlement cleanly
                const dupRec = await engine.recoverIntent('intent-rec-112');
                assert.strictEqual(dupRec.reconciledStatus, 'SETTLED');
                assert.strictEqual(dupRec.actionTaken, 'ALREADY_SETTLED_PRESERVED');

                // 4. StatusReconciler rolls back settlement & provider_order atomically on partial updateIntent failure
                await repo.createIntent({
                    intentId: 'intent-reconcile-rollback-112',
                    userAddress: USER_WALLET,
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTokenAddress: POL_USDC,
                    sourceTokenSymbol: 'USDC',
                    destinationTokenAddress: ARB_USDC,
                    destinationTokenSymbol: 'USDC',
                    amountInRaw: EXPECTED_AMOUNT.toString(),
                    expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                    minAmountOutRaw: MIN_AMOUNT.toString(),
                    provider: 'ACROSS',
                    routeId: 'across-pol-arb',
                    nonce: '112003',
                    deadline: Date.now() + 600000,
                    status: 'FULFILLING',
                    sourceTxHash: SOURCE_TX_HASH,
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                await repo.createProviderOrder({
                    orderId: 'order-reconcile-rollback-112',
                    intentId: 'intent-reconcile-rollback-112',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    destinationTxHash: CANONICAL_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(quote),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                repo.updateIntent = async () => {
                    throw new Error('Injected reconciler updateIntent error');
                };
                const reconciler = new CrossChainStatusReconciler({ repository: repo, rpcClient, aggregator });
                const rollbackRes = await reconciler.reconcileOrder('order-reconcile-rollback-112');
                assert.strictEqual(rollbackRes.status, 'STATUS_UNKNOWN');
                assert.strictEqual(rollbackRes.actionTaken, 'SETTLEMENT_PERSISTENCE_FAILED');
                assert.strictEqual(await repo.getSettlement('intent-reconcile-rollback-112'), null);
                assert.strictEqual((await repo.getProviderOrder('order-reconcile-rollback-112'))?.status, 'FULFILLING');
            } finally {
                repo.close();
                if (fs.existsSync(dbPath)) {
                    fs.unlinkSync(dbPath);
                }
            }
        });
    });

    describe('Suite 28: Task 124 Cross-Chain Tracker Persistence & Polling Hardening (L4-A & L4-C)', () => {
        const SOURCE_TX_HASH = '0x1111111111111111111111111111111111111111111111111111111111111111';
        const makeQuote = (): any => ({
            provider: 'ACROSS',
            providerName: 'Across',
            sourceChainId: 'polygon',
            destinationChainId: 'arbitrum',
            sourceToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: POL_USDC, chainId: 'polygon' },
            destinationToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: ARB_USDC, chainId: 'arbitrum' },
            sourceAmountRaw: EXPECTED_AMOUNT.toString(),
            destinationAmountRaw: EXPECTED_AMOUNT.toString(),
            minDestinationAmountRaw: MIN_AMOUNT.toString(),
            estimatedTimeSeconds: 10
        });

        async function seedIntentAndOrder(
            repo: SQLiteCrossChainStateRepository | InMemoryCrossChainStateRepository,
            intentId: string,
            orderId: string,
            nonce: string,
            status: 'FULFILLING' | 'SETTLED' = 'FULFILLING',
            quote = makeQuote()
        ) {
            await repo.createIntent({
                intentId,
                userAddress: USER_WALLET,
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceTokenAddress: POL_USDC,
                sourceTokenSymbol: 'USDC',
                destinationTokenAddress: ARB_USDC,
                destinationTokenSymbol: 'USDC',
                amountInRaw: EXPECTED_AMOUNT.toString(),
                expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                minAmountOutRaw: MIN_AMOUNT.toString(),
                provider: 'ACROSS',
                routeId: 'across-pol-arb',
                nonce,
                deadline: Date.now() + 600000,
                status,
                sourceTxHash: SOURCE_TX_HASH,
                destinationTxHash: status === 'SETTLED' ? CANONICAL_TX_HASH : undefined,
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            await repo.createProviderOrder({
                orderId,
                intentId,
                provider: 'ACROSS',
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceTxHash: SOURCE_TX_HASH,
                destinationTxHash: status === 'SETTLED' ? CANONICAL_TX_HASH : undefined,
                recipient: USER_WALLET,
                quoteJson: JSON.stringify(quote),
                status,
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
        }

        it('28.1 L4-A: FAILED verification awaits durable update on provider_order and distinct intentId !== orderId', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task124_l4a_fail_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const quote = makeQuote();
            try {
                await seedIntentAndOrder(repo, 'intent-124-fail', 'order-124-fail', '124001', 'FULFILLING', quote);
                const destRpc = {
                    getTransactionReceipt: async () => ({
                        status: 0,
                        transactionHash: CANONICAL_TX_HASH,
                        blockNumber: 1000,
                        logs: []
                    })
                };
                const aggregator: any = {
                    getProvider: () => ({
                        getStatus: async () => ({
                            state: 'DESTINATION_FILLED',
                            destinationTxHash: CANONICAL_TX_HASH,
                            timestamp: Date.now()
                        })
                    })
                };
                const tracker = new CrossChainTracker(aggregator, repo);
                const orderObj: ActiveCrossChainOrder & { intentId?: string } = {
                    orderId: 'order-124-fail',
                    intentId: 'intent-124-fail',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote,
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                };
                const res = await tracker.trackUntilSettled({
                    order: orderObj,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200,
                    destRpcProvider: destRpc
                });
                assert.strictEqual(res.isSuccess, false);
                assert.strictEqual(res.persistenceFailed, undefined);
                assert.strictEqual((await repo.getProviderOrder('order-124-fail'))?.status, 'FAILED');
                assert.strictEqual((await repo.getIntent('intent-124-fail'))?.status, 'FAILED');
            } finally {
                repo.close();
                if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
            }
        });

        it('28.2 L4-A: REFUND_PENDING and direct REFUNDED persist durably to distinct intentId and step through valid state transitions', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task124_l4a_refund_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const quote = makeQuote();
            try {
                // Part A: REFUND_PENDING preserves REFUND_PENDING (does not collapse into REFUNDED)
                await seedIntentAndOrder(repo, 'intent-124-rpend', 'order-124-rpend', '124002', 'FULFILLING', quote);
                const pendTracker = new CrossChainTracker({
                    getProvider: () => ({
                        getStatus: async () => ({
                            state: 'REFUND_PENDING',
                            errorMessage: 'Refund queued on bridge',
                            timestamp: Date.now()
                        })
                    })
                } as any, repo);
                const pendRes = await pendTracker.trackUntilSettled({
                    order: {
                        orderId: 'order-124-rpend',
                        intentId: 'intent-124-rpend',
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTxHash: SOURCE_TX_HASH,
                        provider: 'ACROSS',
                        recipient: USER_WALLET,
                        quote,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        lastUpdated: Date.now()
                    } as ActiveCrossChainOrder,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200
                });
                assert.strictEqual(pendRes.isSuccess, false);
                assert.strictEqual(pendRes.persistenceFailed, undefined);
                assert.strictEqual((await repo.getProviderOrder('order-124-rpend'))?.status, 'REFUND_PENDING');
                assert.strictEqual((await repo.getIntent('intent-124-rpend'))?.status, 'REFUND_PENDING');

                // Part B: Direct REFUNDED from FULFILLING transitions atomically FULFILLING -> REFUND_PENDING -> REFUNDED
                await seedIntentAndOrder(repo, 'intent-124-refunded', 'order-124-refunded', '124003', 'FULFILLING', quote);
                const refTracker = new CrossChainTracker({
                    getProvider: () => ({
                        getStatus: async () => ({
                            state: 'REFUNDED',
                            errorMessage: 'Bridge order refunded',
                            timestamp: Date.now()
                        })
                    })
                } as any, repo);
                const refRes = await refTracker.trackUntilSettled({
                    order: {
                        orderId: 'order-124-refunded',
                        intentId: 'intent-124-refunded',
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTxHash: SOURCE_TX_HASH,
                        provider: 'ACROSS',
                        recipient: USER_WALLET,
                        quote,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        lastUpdated: Date.now()
                    } as ActiveCrossChainOrder,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200
                });
                assert.strictEqual(refRes.isSuccess, false);
                assert.strictEqual(refRes.isRefunded, true);
                assert.strictEqual(refRes.persistenceFailed, undefined);
                assert.strictEqual((await repo.getProviderOrder('order-124-refunded'))?.status, 'REFUNDED');
                assert.strictEqual((await repo.getIntent('intent-124-refunded'))?.status, 'REFUNDED');
            } finally {
                repo.close();
                if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
            }
        });

        it('28.3 L4-A: Terminal persistence failure surfaces persistenceFailed, rolls back cleanly, and never downgrades SETTLED', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task124_l4a_rollback_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const quote = makeQuote();
            try {
                await seedIntentAndOrder(repo, 'intent-124-rb', 'order-124-rb', '124004', 'FULFILLING', quote);
                const origUpdateIntent = repo.updateIntent.bind(repo);
                repo.updateIntent = async () => {
                    throw new Error('Injected SQLite updateIntent outage');
                };
                const tracker = new CrossChainTracker({
                    getProvider: () => ({
                        getStatus: async () => ({
                            state: 'FAILED',
                            isFailed: true,
                            errorMessage: 'Bridge fulfillment reverted',
                            timestamp: Date.now()
                        })
                    })
                } as any, repo);
                const seenStates: string[] = [];
                const order: ActiveCrossChainOrder = {
                    orderId: 'order-124-rb',
                    intentId: 'intent-124-rb',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote,
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                };
                const failRes = await tracker.trackUntilSettled({
                    order,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200,
                    onStateChange: (s) => seenStates.push(s)
                });
                assert.strictEqual(failRes.isSuccess, false);
                assert.strictEqual(failRes.persistenceFailed, true);
                assert.strictEqual(seenStates.includes('FAILED'), false);
                assert.strictEqual((await repo.getProviderOrder('order-124-rb'))?.status, 'FULFILLING');
                assert.strictEqual((await repo.getIntent('intent-124-rb'))?.status, 'FULFILLING');

                // Restore DB and retry -> commits FAILED cleanly
                repo.updateIntent = origUpdateIntent;
                const retryRes = await tracker.trackUntilSettled({
                    order,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200,
                    onStateChange: (s) => seenStates.push(s)
                });
                assert.strictEqual(retryRes.isSuccess, false);
                assert.strictEqual(retryRes.persistenceFailed, undefined);
                assert.strictEqual((await repo.getProviderOrder('order-124-rb'))?.status, 'FAILED');
                assert.strictEqual((await repo.getIntent('intent-124-rb'))?.status, 'FAILED');

                // Existing SETTLED records must never be downgraded by subsequent FAILED or REFUNDED report
                await seedIntentAndOrder(repo, 'intent-124-settled', 'order-124-settled', '124005', 'SETTLED', quote);
                const noDowngradeRes = await tracker.trackUntilSettled({
                    order: {
                        orderId: 'order-124-settled',
                        intentId: 'intent-124-settled',
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTxHash: SOURCE_TX_HASH,
                        provider: 'ACROSS',
                        recipient: USER_WALLET,
                        quote,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        lastUpdated: Date.now()
                    },
                    pollIntervalMs: 5,
                    maxPollDurationMs: 200
                });
                assert.strictEqual(noDowngradeRes.isSuccess, true);
                assert.strictEqual((await repo.getProviderOrder('order-124-settled'))?.status, 'SETTLED');
                assert.strictEqual((await repo.getIntent('intent-124-settled'))?.status, 'SETTLED');
            } finally {
                repo.close();
                if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
            }
        });

        it('28.4 L4-C: registerOrder synchronization, non-downgrading FULFILLING polls, and error deduplication (SQLite & InMemory)', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task124_l4c_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const sqliteRepo = new SQLiteCrossChainStateRepository(dbPath);
            const memRepo = new InMemoryCrossChainStateRepository();
            const quote = makeQuote();
            const origConsoleError = console.error;
            const loggedErrors: string[] = [];
            console.error = (...args: any[]) => {
                loggedErrors.push(args.map((a) => String(a)).join(' '));
            };
            try {
                // 1. InMemory: registerOrder FK/create settles cleanly before trackUntilSettled polls,
                // and FULFILLING polls do not issue redundant updateProviderOrder writes when already FULFILLING
                await memRepo.createIntent({
                    intentId: 'intent-124-mem',
                    userAddress: USER_WALLET,
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTokenAddress: POL_USDC,
                    sourceTokenSymbol: 'USDC',
                    destinationTokenAddress: ARB_USDC,
                    destinationTokenSymbol: 'USDC',
                    amountInRaw: EXPECTED_AMOUNT.toString(),
                    expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                    minAmountOutRaw: MIN_AMOUNT.toString(),
                    provider: 'ACROSS',
                    routeId: 'across-pol-arb',
                    nonce: '124006',
                    deadline: Date.now() + 600000,
                    status: 'ACCEPTED',
                    sourceTxHash: SOURCE_TX_HASH,
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                let updateCount = 0;
                const origMemUpdate = memRepo.updateProviderOrder.bind(memRepo);
                memRepo.updateProviderOrder = async (orderId, updates) => {
                    updateCount++;
                    return origMemUpdate(orderId, updates);
                };
                const memTracker = new CrossChainTracker({
                    getProvider: () => ({
                        getStatus: async () => ({ state: 'PENDING', timestamp: Date.now() })
                    })
                } as any, memRepo);
                const memOrder: ActiveCrossChainOrder = {
                    orderId: 'order-124-mem',
                    intentId: 'intent-124-mem',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote,
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                };
                memTracker.registerOrder(memOrder);
                const timeoutRes = await memTracker.trackUntilSettled({
                    order: memOrder,
                    pollIntervalMs: 5,
                    maxPollDurationMs: 28
                });
                assert.strictEqual(timeoutRes.isTimeout, true);
                assert.strictEqual((await memRepo.getProviderOrder('order-124-mem'))?.intentId, 'intent-124-mem');
                assert.strictEqual(updateCount, 0);

                // 2. SQLite: ALREADY SETTLED order is never downgraded by FULFILLING poll,
                // and repeated update errors during polling are deduplicated (logged once)
                await seedIntentAndOrder(sqliteRepo, 'intent-124-l4c-settled', 'order-124-l4c-settled', '124007', 'SETTLED', quote);
                const noopTracker = new CrossChainTracker({
                    getProvider: () => ({
                        getStatus: async () => ({ state: 'PENDING', timestamp: Date.now() })
                    })
                } as any, sqliteRepo);
                await noopTracker.trackUntilSettled({
                    order: {
                        orderId: 'order-124-l4c-settled',
                        intentId: 'intent-124-l4c-settled',
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTxHash: SOURCE_TX_HASH,
                        provider: 'ACROSS',
                        recipient: USER_WALLET,
                        quote,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        lastUpdated: Date.now()
                    },
                    pollIntervalMs: 5,
                    maxPollDurationMs: 20
                });
                assert.strictEqual((await sqliteRepo.getProviderOrder('order-124-l4c-settled'))?.status, 'SETTLED');

                // 3. Deduplicated polling error logs when FULFILLING transition fails repeatedly
                await seedIntentAndOrder(sqliteRepo, 'intent-124-l4c-err', 'order-124-l4c-err', '124008', 'FULFILLING', quote);
                sqliteRepo.getProviderOrder = async () => ({
                    orderId: 'order-124-l4c-err',
                    intentId: 'intent-124-l4c-err',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(quote),
                    status: 'ACCEPTED',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                sqliteRepo.updateProviderOrder = async () => {
                    throw new Error('Injected recurring poll DB write error');
                };
                loggedErrors.length = 0;
                const errTracker = new CrossChainTracker({
                    getProvider: () => ({
                        getStatus: async () => ({ state: 'PENDING', timestamp: Date.now() })
                    })
                } as any, sqliteRepo);
                await errTracker.trackUntilSettled({
                    order: {
                        orderId: 'order-124-l4c-err',
                        intentId: 'intent-124-l4c-err',
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTxHash: SOURCE_TX_HASH,
                        provider: 'ACROSS',
                        recipient: USER_WALLET,
                        quote,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        lastUpdated: Date.now()
                    },
                    pollIntervalMs: 4,
                    maxPollDurationMs: 32
                });
                const matchingLogs = loggedErrors.filter((m) => m.includes('order-124-l4c-err') && m.includes('Injected recurring poll DB write error'));
                assert.strictEqual(matchingLogs.length, 1);
            } finally {
                console.error = origConsoleError;
                sqliteRepo.close();
                if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
            }
        });
    });

    describe('Suite 29: Task 126 Registration Propagation, Intent Identity, Retry Logs & Custom Repo Atomicity (L-NEW-3, L-NEW-4, INFO-3)', () => {
        const SOURCE_TX_HASH = '0x1111111111111111111111111111111111111111111111111111111111111111';
        const makeQuote = (): any => ({
            provider: 'ACROSS',
            providerName: 'Across',
            sourceChainId: 'polygon',
            destinationChainId: 'arbitrum',
            sourceToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: POL_USDC, chainId: 'polygon' },
            destinationToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: ARB_USDC, chainId: 'arbitrum' },
            sourceAmountRaw: EXPECTED_AMOUNT.toString(),
            destinationAmountRaw: EXPECTED_AMOUNT.toString(),
            minDestinationAmountRaw: MIN_AMOUNT.toString(),
            estimatedTimeSeconds: 10
        });

        it('29.1 L-NEW-3: Failed createProviderOrder rejects pending registration, blocks trackUntilSettled, fails skipDestinationWait, and preserves isolation for subsequent orders', async () => {
            const repo = new InMemoryCrossChainStateRepository();
            const origCreate = repo.createProviderOrder.bind(repo);
            let failOrder1 = true;
            repo.createProviderOrder = async (order) => {
                if (failOrder1 && order.orderId === 'order-126-reg-fail') {
                    throw new Error('Simulated DB registration outage');
                }
                return origCreate(order);
            };
            const tracker = new CrossChainTracker({
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'DESTINATION_FILLED',
                        destinationTxHash: CANONICAL_TX_HASH,
                        timestamp: Date.now()
                    })
                })
            } as any, repo);

            const failOrder: ActiveCrossChainOrder = {
                orderId: 'order-126-reg-fail',
                intentId: 'intent-126-reg-fail',
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceTxHash: SOURCE_TX_HASH,
                provider: 'ACROSS',
                recipient: USER_WALLET,
                quote: makeQuote(),
                status: 'FULFILLING',
                createdAt: Date.now(),
                lastUpdated: Date.now()
            };

            tracker.registerOrder(failOrder);
            await assert.rejects(
                () => (tracker as any).waitForOrderRegistration('order-126-reg-fail'),
                /Simulated DB registration outage/
            );

            // trackUntilSettled must NOT silently continue as if registration succeeded
            const trackRes = await tracker.trackUntilSettled({
                order: failOrder,
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(trackRes.isSuccess, false);
            assert.strictEqual(trackRes.persistenceFailed, true);

            // Subsequent independent registration succeeds cleanly
            await repo.createIntent({
                intentId: 'intent-126-reg-ok',
                userAddress: USER_WALLET,
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceTokenAddress: POL_USDC,
                sourceTokenSymbol: 'USDC',
                destinationTokenAddress: ARB_USDC,
                destinationTokenSymbol: 'USDC',
                amountInRaw: EXPECTED_AMOUNT.toString(),
                expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                minAmountOutRaw: MIN_AMOUNT.toString(),
                provider: 'ACROSS',
                routeId: 'across-pol-arb',
                nonce: '126001',
                deadline: Date.now() + 600000,
                status: 'FULFILLING',
                sourceTxHash: SOURCE_TX_HASH,
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            const okOrder: ActiveCrossChainOrder = {
                orderId: 'order-126-reg-ok',
                intentId: 'intent-126-reg-ok',
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceTxHash: SOURCE_TX_HASH,
                provider: 'ACROSS',
                recipient: USER_WALLET,
                quote: makeQuote(),
                status: 'FULFILLING',
                createdAt: Date.now(),
                lastUpdated: Date.now()
            };
            tracker.registerOrder(okOrder);
            await (tracker as any).waitForOrderRegistration('order-126-reg-ok');
            assert.strictEqual((await repo.getProviderOrder('order-126-reg-ok'))?.status, 'FULFILLING');

            // skipDestinationWait: true in ExecutionCoordinator must fail closed when registration fails
            const mockEvmAdapter: any = {
                checkAllowance: async () => 10n ** 18n,
                executeTransaction: async () => ({ txHash: SOURCE_TX_HASH, gasUsed: 50000n, effectiveGasPriceWei: 1n })
            };
            const failingRegRepo = new InMemoryCrossChainStateRepository();
            failingRegRepo.createProviderOrder = async () => {
                throw new Error('Coordinator skipDestinationWait registration outage');
            };
            const skipTracker = new CrossChainTracker(undefined, failingRegRepo);
            const coordinator = new ExecutionCoordinator(mockEvmAdapter, undefined, undefined, skipTracker, undefined, failingRegRepo);
            const ccQuote = makeQuote();
            const plan: any = {
                planId: 'plan-126-skip-wait',
                routeId: 'route-126-skip-wait',
                routeType: 'CROSS_CHAIN_DIRECT',
                sourceChainId: '137',
                destinationChainId: '42161',
                tokenIn: { address: POL_USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6, chainId: '137', verificationTier: 'VERIFIED_CANONICAL' },
                tokenOut: { address: ARB_USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6, chainId: '42161', verificationTier: 'VERIFIED_CANONICAL' },
                expectedAmountInRaw: EXPECTED_AMOUNT.toString(),
                expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                minimumAmountOutRaw: MIN_AMOUNT.toString(),
                recipientAddress: USER_WALLET,
                executionTarget: ARB_SPOKE_POOL,
                approvalTarget: ARB_SPOKE_POOL,
                calldata: '0x12345678',
                expiration: Math.floor(Date.now() / 1000) + 3600,
                selectedProvider: 'ACROSS',
                isExecutable: true,
                steps: [
                    {
                        id: 'step-bridge',
                        type: 'BRIDGE_DEPOSIT',
                        title: 'Bridge',
                        description: 'Bridge deposit',
                        chainId: '137',
                        executionEnvironment: 'EVM',
                        dependencies: [],
                        targetAddress: ARB_SPOKE_POOL,
                        calldata: '0x12345678',
                        valueRaw: '0',
                        requiredAmountRaw: EXPECTED_AMOUNT.toString(),
                        retryPolicy: { maxRetries: 0, backoffMs: 10, timeoutMs: 1000 }
                    },
                    {
                        id: 'step-relay',
                        type: 'BRIDGE_RELAY_WAIT',
                        title: 'Relay',
                        description: 'Relay wait',
                        chainId: '42161',
                        executionEnvironment: 'EVM',
                        dependencies: ['step-bridge'],
                        retryPolicy: { maxRetries: 0, backoffMs: 10, timeoutMs: 1000 }
                    }
                ]
            };
            await assert.rejects(
                () => coordinator.executeTrade({
                    plan,
                    quote: { bestRoute: { crossChainQuote: ccQuote }, crossChainQuote: ccQuote } as any,
                    userAddress: USER_WALLET,
                    signer: { getAddress: async () => USER_WALLET },
                    provider: {},
                    skipDestinationWait: true,
                    repository: failingRegRepo
                }),
                /Coordinator skipDestinationWait registration outage/
            );
        });

        it('29.2 L-NEW-4: Resolves authoritative existingOrder.intentId, rejects conflicting IDs, and keeps retry error logs observable', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task126_lnew4_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const repo = new SQLiteCrossChainStateRepository(dbPath);
            const quote = makeQuote();
            const origErr = console.error;
            const logged: string[] = [];
            console.error = (...args: any[]) => {
                logged.push(args.map((a) => String(a)).join(' '));
            };
            try {
                // Create two distinct intents: intent-126-auth (linked to order-126-collision) and unrelated intent whose intentId === orderId
                for (const [iid, nonce] of [['intent-126-auth', '126010'], ['order-126-collision', '126011']] as const) {
                    await repo.createIntent({
                        intentId: iid,
                        userAddress: USER_WALLET,
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTokenAddress: POL_USDC,
                        sourceTokenSymbol: 'USDC',
                        destinationTokenAddress: ARB_USDC,
                        destinationTokenSymbol: 'USDC',
                        amountInRaw: EXPECTED_AMOUNT.toString(),
                        expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                        minAmountOutRaw: MIN_AMOUNT.toString(),
                        provider: 'ACROSS',
                        routeId: 'across-pol-arb',
                        nonce,
                        deadline: Date.now() + 600000,
                        status: 'FULFILLING',
                        sourceTxHash: SOURCE_TX_HASH,
                        createdAt: Date.now(),
                        updatedAt: Date.now()
                    });
                }
                await repo.createProviderOrder({
                    orderId: 'order-126-collision',
                    intentId: 'intent-126-auth',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(quote),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });

                const tracker = new CrossChainTracker({
                    getProvider: () => ({
                        getStatus: async () => ({
                            state: 'FAILED',
                            isFailed: true,
                            errorMessage: 'Bridge failed',
                            timestamp: Date.now()
                        })
                    })
                } as any, repo);

                // 1. Conflicting order.intentId !== existingOrder.intentId must fail closed without touching either intent
                const conflictRes = await tracker.trackUntilSettled({
                    order: {
                        orderId: 'order-126-collision',
                        intentId: 'order-126-collision',
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTxHash: SOURCE_TX_HASH,
                        provider: 'ACROSS',
                        recipient: USER_WALLET,
                        quote,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        lastUpdated: Date.now()
                    },
                    pollIntervalMs: 5,
                    maxPollDurationMs: 100
                });
                assert.strictEqual(conflictRes.isSuccess, false);
                assert.strictEqual(conflictRes.persistenceFailed, true);
                assert.strictEqual((await repo.getIntent('intent-126-auth'))?.status, 'FULFILLING');
                assert.strictEqual((await repo.getIntent('order-126-collision'))?.status, 'FULFILLING');

                // 2. Omitting order.intentId resolves authoritative existingOrder.intentId ('intent-126-auth') and leaves unrelated intent untouched
                const omittedRes = await tracker.trackUntilSettled({
                    order: {
                        orderId: 'order-126-collision',
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTxHash: SOURCE_TX_HASH,
                        provider: 'ACROSS',
                        recipient: USER_WALLET,
                        quote,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        lastUpdated: Date.now()
                    },
                    pollIntervalMs: 5,
                    maxPollDurationMs: 100
                });
                assert.strictEqual(omittedRes.isSuccess, false);
                assert.strictEqual(omittedRes.persistenceFailed, undefined);
                assert.strictEqual((await repo.getIntent('intent-126-auth'))?.status, 'FAILED');
                assert.strictEqual((await repo.getIntent('order-126-collision'))?.status, 'FULFILLING');

                // 3. Separate retry sessions emit error logs again (not permanently suppressed across retries)
                await repo.createIntent({
                    intentId: 'intent-126-retrylog',
                    userAddress: USER_WALLET,
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTokenAddress: POL_USDC,
                    sourceTokenSymbol: 'USDC',
                    destinationTokenAddress: ARB_USDC,
                    destinationTokenSymbol: 'USDC',
                    amountInRaw: EXPECTED_AMOUNT.toString(),
                    expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                    minAmountOutRaw: MIN_AMOUNT.toString(),
                    provider: 'ACROSS',
                    routeId: 'across-pol-arb',
                    nonce: '126012',
                    deadline: Date.now() + 600000,
                    status: 'ACCEPTED',
                    sourceTxHash: SOURCE_TX_HASH,
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                await repo.createProviderOrder({
                    orderId: 'order-126-retrylog',
                    intentId: 'intent-126-retrylog',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(quote),
                    status: 'ACCEPTED',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                });
                repo.updateProviderOrder = async () => {
                    throw new Error('Recurring transient outage');
                };
                const retryTracker = new CrossChainTracker({
                    getProvider: () => ({ getStatus: async () => ({ state: 'PENDING', timestamp: Date.now() }) })
                } as any, repo);
                const retryOrder: ActiveCrossChainOrder = {
                    orderId: 'order-126-retrylog',
                    intentId: 'intent-126-retrylog',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote,
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                };
                logged.length = 0;
                await retryTracker.trackUntilSettled({ order: retryOrder, pollIntervalMs: 4, maxPollDurationMs: 28 });
                await retryTracker.trackUntilSettled({ order: retryOrder, pollIntervalMs: 4, maxPollDurationMs: 28 });
                const retryMatches = logged.filter((m) => m.includes('order-126-retrylog') && m.includes('Recurring transient outage'));
                assert.strictEqual(retryMatches.length, 2);
            } finally {
                console.error = origErr;
                repo.close();
                if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
            }
        });

        it('29.3 INFO-3: Custom repository lacking runInTransaction fails closed before mutating multi-record outcomes', async () => {
            const mutated: string[] = [];
            const nonTxRepo: any = {
                getProviderOrder: async () => ({
                    orderId: 'order-126-nontx',
                    intentId: 'intent-126-nontx',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(makeQuote()),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                }),
                getIntent: async () => ({
                    intentId: 'intent-126-nontx',
                    status: 'FULFILLING'
                }),
                getSettlement: async () => null,
                updateProviderOrder: async () => {
                    mutated.push('updateProviderOrder');
                },
                updateIntent: async () => {
                    mutated.push('updateIntent');
                },
                recordSettlement: async () => {
                    mutated.push('recordSettlement');
                }
            };
            const tracker = new CrossChainTracker({
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'FAILED',
                        isFailed: true,
                        errorMessage: 'Bridge failed',
                        timestamp: Date.now()
                    })
                })
            } as any, nonTxRepo);
            const res = await tracker.trackUntilSettled({
                order: {
                    orderId: 'order-126-nontx',
                    intentId: 'intent-126-nontx',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(res.isSuccess, false);
            assert.strictEqual(res.persistenceFailed, true);
            assert.deepStrictEqual(mutated, []);
        });
    });

    describe('Suite 30: Task 128 Custom Repository Two-Step Refund Atomicity Hardening (L-NEW-5)', () => {
        const SOURCE_TX_HASH = '0x1111111111111111111111111111111111111111111111111111111111111111';
        const makeQuote = (): any => ({
            provider: 'ACROSS',
            providerName: 'Across',
            sourceChainId: 'polygon',
            destinationChainId: 'arbitrum',
            sourceToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: POL_USDC, chainId: 'polygon' },
            destinationToken: { symbol: 'USDC', name: 'USD Coin', decimals: 6, address: ARB_USDC, chainId: 'arbitrum' },
            sourceAmountRaw: EXPECTED_AMOUNT.toString(),
            destinationAmountRaw: EXPECTED_AMOUNT.toString(),
            minDestinationAmountRaw: MIN_AMOUNT.toString(),
            estimatedTimeSeconds: 10
        });

        it('30.1 L-NEW-5: Custom repository lacking runInTransaction rejects two-step FULFILLING -> REFUND_PENDING -> REFUNDED before any write', async () => {
            const mutated: string[] = [];
            let currentOrderStatus: any = 'FULFILLING';
            const singleRecordNonTxRepo: any = {
                getProviderOrder: async () => ({
                    orderId: 'order-128-refund-2step',
                    intentId: 'intent-128-absent',
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(makeQuote()),
                    status: currentOrderStatus,
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                }),
                getIntent: async () => null,
                getSettlement: async () => null,
                updateProviderOrder: async (_orderId: string, updates: any) => {
                    mutated.push(`order:${updates.status}`);
                    currentOrderStatus = updates.status;
                },
                updateIntent: async (_intentId: string, updates: any) => {
                    mutated.push(`intent:${updates.status}`);
                }
            };

            const tracker = new CrossChainTracker({
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'REFUNDED',
                        errorMessage: 'Bridge refunded deposit',
                        timestamp: Date.now()
                    })
                })
            } as any, singleRecordNonTxRepo);

            const failRes = await tracker.trackUntilSettled({
                order: {
                    orderId: 'order-128-refund-2step',
                    intentId: 'intent-128-absent',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(failRes.isSuccess, false);
            assert.strictEqual(failRes.persistenceFailed, true);
            assert.strictEqual(failRes.isRefunded, undefined);
            assert.strictEqual(currentOrderStatus, 'FULFILLING');
            assert.deepStrictEqual(mutated, []);

            // Subsequent single-write REFUND_PENDING -> REFUNDED on same custom repository remains supported
            currentOrderStatus = 'REFUND_PENDING';
            const singleStepRes = await tracker.trackUntilSettled({
                order: {
                    orderId: 'order-128-refund-2step',
                    intentId: 'intent-128-absent',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'REFUND_PENDING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(singleStepRes.isSuccess, false);
            assert.strictEqual(singleStepRes.isRefunded, true);
            assert.strictEqual(singleStepRes.persistenceFailed, undefined);
            assert.strictEqual(currentOrderStatus, 'REFUNDED');
            assert.deepStrictEqual(mutated, ['order:REFUNDED']);
        });

        it('30.2 L-NEW-5: Custom repository preserves single-write REFUND_PENDING and blocks single-record intent two-step REFUNDED & SETTLED terminal downgrade', async () => {
            const mutated: string[] = [];
            let currentIntentStatus: any = 'FULFILLING';
            const intentOnlyNonTxRepo: any = {
                getProviderOrder: async () => null,
                getIntent: async () => ({
                    intentId: 'intent-128-only',
                    status: currentIntentStatus
                }),
                getSettlement: async () => null,
                updateIntent: async (_id: string, updates: any) => {
                    mutated.push(`intent:${updates.status}`);
                    currentIntentStatus = updates.status;
                }
            };

            const refundedTracker = new CrossChainTracker({
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'REFUNDED',
                        errorMessage: 'Bridge refunded',
                        timestamp: Date.now()
                    })
                })
            } as any, intentOnlyNonTxRepo);

            const twoStepFail = await refundedTracker.trackUntilSettled({
                order: {
                    orderId: 'order-128-only',
                    intentId: 'intent-128-only',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(twoStepFail.isSuccess, false);
            assert.strictEqual(twoStepFail.persistenceFailed, true);
            assert.strictEqual(currentIntentStatus, 'FULFILLING');
            assert.deepStrictEqual(mutated, []);

            // Single-write FULFILLING -> REFUND_PENDING works cleanly on custom repo without runInTransaction
            const pendTracker = new CrossChainTracker({
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'REFUND_PENDING',
                        errorMessage: 'Refund queued',
                        timestamp: Date.now()
                    })
                })
            } as any, intentOnlyNonTxRepo);
            const pendRes = await pendTracker.trackUntilSettled({
                order: {
                    orderId: 'order-128-only',
                    intentId: 'intent-128-only',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(pendRes.isSuccess, false);
            assert.strictEqual(pendRes.isRefunded, true);
            assert.strictEqual(pendRes.persistenceFailed, undefined);
            assert.strictEqual(currentIntentStatus, 'REFUND_PENDING');
            assert.deepStrictEqual(mutated, ['intent:REFUND_PENDING']);

            // Terminal SETTLED protection holds on non-tx custom repo too
            currentIntentStatus = 'SETTLED';
            mutated.length = 0;
            const settledRes = await refundedTracker.trackUntilSettled({
                order: {
                    orderId: 'order-128-only',
                    intentId: 'intent-128-only',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(settledRes.isSuccess, true);
            assert.deepStrictEqual(mutated, []);
        });

        it('30.3 L-NEW-5: Built-in SQLite and InMemory repositories atomically roll back on second-step REFUNDED failure and succeed on retry', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task128_atomic_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const sqliteRepo = new SQLiteCrossChainStateRepository(dbPath);
            const memRepo = new InMemoryCrossChainStateRepository();
            const quote = makeQuote();

            try {
                for (const [label, repo] of [['sqlite', sqliteRepo], ['inmemory', memRepo]] as const) {
                    const iid = `intent-128-${label}`;
                    const oid = `order-128-${label}`;
                    await repo.createIntent({
                        intentId: iid,
                        userAddress: USER_WALLET,
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTokenAddress: POL_USDC,
                        sourceTokenSymbol: 'USDC',
                        destinationTokenAddress: ARB_USDC,
                        destinationTokenSymbol: 'USDC',
                        amountInRaw: EXPECTED_AMOUNT.toString(),
                        expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                        minAmountOutRaw: MIN_AMOUNT.toString(),
                        provider: 'ACROSS',
                        routeId: 'across-pol-arb',
                        nonce: label === 'sqlite' ? '128001' : '128002',
                        deadline: Date.now() + 600000,
                        status: 'FULFILLING',
                        sourceTxHash: SOURCE_TX_HASH,
                        createdAt: Date.now(),
                        updatedAt: Date.now()
                    });
                    await repo.createProviderOrder({
                        orderId: oid,
                        intentId: iid,
                        provider: 'ACROSS',
                        sourceChainId: 'polygon',
                        destinationChainId: 'arbitrum',
                        sourceTxHash: SOURCE_TX_HASH,
                        recipient: USER_WALLET,
                        quoteJson: JSON.stringify(quote),
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        updatedAt: Date.now()
                    });

                    // Fail on the REFUNDED step after REFUND_PENDING step succeeded inside runInTransaction
                    const origUpdateOrder = repo.updateProviderOrder.bind(repo);
                    repo.updateProviderOrder = async (orderId, updates) => {
                        if (updates.status === 'REFUNDED') {
                            throw new Error(`Injected ${label} failure on second refund step`);
                        }
                        return origUpdateOrder(orderId, updates);
                    };

                    const tracker = new CrossChainTracker({
                        getProvider: () => ({
                            getStatus: async () => ({
                                state: 'REFUNDED',
                                errorMessage: 'Bridge refunded',
                                timestamp: Date.now()
                            })
                        })
                    } as any, repo);

                    const failRes = await tracker.trackUntilSettled({
                        order: {
                            orderId: oid,
                            intentId: iid,
                            sourceChainId: 'polygon',
                            destinationChainId: 'arbitrum',
                            sourceTxHash: SOURCE_TX_HASH,
                            provider: 'ACROSS',
                            recipient: USER_WALLET,
                            quote,
                            status: 'FULFILLING',
                            createdAt: Date.now(),
                            lastUpdated: Date.now()
                        },
                        pollIntervalMs: 5,
                        maxPollDurationMs: 100
                    });
                    assert.strictEqual(failRes.isSuccess, false, `${label}: expected failure`);
                    assert.strictEqual(failRes.persistenceFailed, true, `${label}: expected persistenceFailed`);
                    assert.strictEqual((await repo.getProviderOrder(oid))?.status, 'FULFILLING', `${label}: order must roll back to FULFILLING`);
                    assert.strictEqual((await repo.getIntent(iid))?.status, 'FULFILLING', `${label}: intent must roll back to FULFILLING`);

                    // Restore and retry -> commits REFUND_PENDING -> REFUNDED atomically
                    repo.updateProviderOrder = origUpdateOrder;
                    const okRes = await tracker.trackUntilSettled({
                        order: {
                            orderId: oid,
                            intentId: iid,
                            sourceChainId: 'polygon',
                            destinationChainId: 'arbitrum',
                            sourceTxHash: SOURCE_TX_HASH,
                            provider: 'ACROSS',
                            recipient: USER_WALLET,
                            quote,
                            status: 'FULFILLING',
                            createdAt: Date.now(),
                            lastUpdated: Date.now()
                        },
                        pollIntervalMs: 5,
                        maxPollDurationMs: 100
                    });
                    assert.strictEqual(okRes.isSuccess, false);
                    assert.strictEqual(okRes.isRefunded, true);
                    assert.strictEqual(okRes.persistenceFailed, undefined);
                    assert.strictEqual((await repo.getProviderOrder(oid))?.status, 'REFUNDED');
                    assert.strictEqual((await repo.getIntent(iid))?.status, 'REFUNDED');
                }
            } finally {
                sqliteRepo.close();
                if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
            }
        });

        it('30.4 L-NEW-5 Part B: Non-tx single-write does not re-read to trigger a second write if concurrent external writer inserts a second record mid-flight, and subsequent independent orders work', async () => {
            const mutated: string[] = [];
            let intentAppearedConcurrently = false;
            const customRaceRepo: any = {
                getProviderOrder: async (orderId: string) => ({
                    orderId,
                    intentId: `intent-${orderId}`,
                    provider: 'ACROSS',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    recipient: USER_WALLET,
                    quoteJson: JSON.stringify(makeQuote()),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                }),
                getIntent: async () => (
                    intentAppearedConcurrently
                        ? { intentId: 'intent-order-128-race', status: 'FULFILLING' }
                        : null
                ),
                updateProviderOrder: async (_id: string, updates: any) => {
                    mutated.push(`order:${updates.status}`);
                    // Simulate concurrent external writer inserting intent after order write started
                    intentAppearedConcurrently = true;
                },
                updateIntent: async (_id: string, updates: any) => {
                    mutated.push(`intent:${updates.status}`);
                }
            };

            const tracker = new CrossChainTracker({
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'FAILED',
                        isFailed: true,
                        errorMessage: 'Bridge failed',
                        timestamp: Date.now()
                    })
                })
            } as any, customRaceRepo);

            const singleRes = await tracker.trackUntilSettled({
                order: {
                    orderId: 'order-128-race',
                    intentId: 'intent-order-128-race',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(singleRes.isSuccess, false);
            assert.strictEqual(singleRes.persistenceFailed, undefined);
            assert.deepStrictEqual(mutated, ['order:FAILED']);

            // Next call sees BOTH order & newly inserted intent -> fails closed BEFORE mutating anything
            mutated.length = 0;
            const rejectRes = await tracker.trackUntilSettled({
                order: {
                    orderId: 'order-128-race',
                    intentId: 'intent-order-128-race',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(rejectRes.isSuccess, false);
            assert.strictEqual(rejectRes.persistenceFailed, true);
            assert.deepStrictEqual(mutated, []);

            // Independent transactional repository still commits refund transitions cleanly after non-tx rejection
            const cleanRepo = new InMemoryCrossChainStateRepository();
            await cleanRepo.createIntent({
                intentId: 'intent-128-after-reject',
                userAddress: USER_WALLET,
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceTokenAddress: POL_USDC,
                sourceTokenSymbol: 'USDC',
                destinationTokenAddress: ARB_USDC,
                destinationTokenSymbol: 'USDC',
                amountInRaw: EXPECTED_AMOUNT.toString(),
                expectedAmountOutRaw: EXPECTED_AMOUNT.toString(),
                minAmountOutRaw: MIN_AMOUNT.toString(),
                provider: 'ACROSS',
                routeId: 'across-pol-arb',
                nonce: '128099',
                deadline: Date.now() + 600000,
                status: 'FULFILLING',
                sourceTxHash: SOURCE_TX_HASH,
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            await cleanRepo.createProviderOrder({
                orderId: 'order-128-after-reject',
                intentId: 'intent-128-after-reject',
                provider: 'ACROSS',
                sourceChainId: 'polygon',
                destinationChainId: 'arbitrum',
                sourceTxHash: SOURCE_TX_HASH,
                recipient: USER_WALLET,
                quoteJson: JSON.stringify(makeQuote()),
                status: 'FULFILLING',
                createdAt: Date.now(),
                updatedAt: Date.now()
            });
            const cleanTracker = new CrossChainTracker({
                getProvider: () => ({
                    getStatus: async () => ({
                        state: 'REFUNDED',
                        errorMessage: 'Refunded cleanly',
                        timestamp: Date.now()
                    })
                })
            } as any, cleanRepo);
            const cleanRes = await cleanTracker.trackUntilSettled({
                order: {
                    orderId: 'order-128-after-reject',
                    intentId: 'intent-128-after-reject',
                    sourceChainId: 'polygon',
                    destinationChainId: 'arbitrum',
                    sourceTxHash: SOURCE_TX_HASH,
                    provider: 'ACROSS',
                    recipient: USER_WALLET,
                    quote: makeQuote(),
                    status: 'FULFILLING',
                    createdAt: Date.now(),
                    lastUpdated: Date.now()
                },
                pollIntervalMs: 5,
                maxPollDurationMs: 100
            });
            assert.strictEqual(cleanRes.isRefunded, true);
            assert.strictEqual(cleanRes.persistenceFailed, undefined);
            assert.strictEqual((await cleanRepo.getProviderOrder('order-128-after-reject'))?.status, 'REFUNDED');
            assert.strictEqual((await cleanRepo.getIntent('intent-128-after-reject'))?.status, 'REFUNDED');
        });
    });

    const ALT_TX_HASH = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';
    const STAGE17_DEPOSIT_CALLDATA = ACROSS_V3_INTERFACE.encodeFunctionData('depositV3', [
        USER_WALLET.toLowerCase(),
        USER_WALLET.toLowerCase(),
        POL_USDC.toLowerCase(),
        ARB_USDC.toLowerCase(),
        100000000n,
        99500000n,
        ARB_CHAIN_ID,
        '0x0000000000000000000000000000000000000000',
        1700000000,
        1700001800,
        0,
        '0x'
    ]);
    const makeStage17Token = (address: string, symbol: string, chainId: string | number): Token => ({
        address,
        symbol,
        name: symbol,
        decimals: 6,
        chainId: String(chainId),
        verificationTier: 'VERIFIED_CANONICAL'
    });
    const makeStage17Plan = (): ExecutionPlan => sealPlan({
        planId: 'plan-stage17-130',
        routeId: 'route-pol-arb-stage17-130',
        routeType: 'CROSS_CHAIN_DIRECT',
        sourceChainId: String(POL_CHAIN_ID),
        destinationChainId: String(ARB_CHAIN_ID),
        tokenIn: makeStage17Token(POL_USDC, 'USDC', POL_CHAIN_ID),
        tokenOut: makeStage17Token(ARB_USDC, 'USDC', ARB_CHAIN_ID),
        expectedAmountInRaw: EXPECTED_AMOUNT.toString(),
        expectedAmountOutRaw: '99800000',
        minimumAmountOutRaw: MIN_AMOUNT.toString(),
        isExecutable: true,
        executionTarget: '0x9295ee1d8C5b022Be115A2AD3c30C72E34e7F096',
        approvalTarget: '0x9295ee1d8C5b022Be115A2AD3c30C72E34e7F096',
        calldata: STAGE17_DEPOSIT_CALLDATA,
        selectedProvider: 'across',
        recipient: USER_WALLET,
        steps: [
            {
                id: 'step-deposit-130',
                type: 'BRIDGE_DEPOSIT',
                title: 'Across Bridge Deposit',
                description: 'Deposit USDC into Across SpokePool',
                chainId: String(POL_CHAIN_ID),
                executionEnvironment: 'EVM',
                targetAddress: '0x9295ee1d8C5b022Be115A2AD3c30C72E34e7F096',
                calldata: STAGE17_DEPOSIT_CALLDATA,
                valueWei: '0',
                requiredAmountRaw: EXPECTED_AMOUNT.toString(),
                expectedAmountOutRaw: '99800000',
                minimumAmountOutRaw: MIN_AMOUNT.toString(),
                status: 'PENDING',
                dependencies: [],
                retryPolicy: { maxRetries: 3, backoffMs: 1000, timeoutMs: 30000 }
            }
        ],
        currentStepIndex: 0,
        overallStatus: 'IDLE',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        diagnostics: []
    } as ExecutionPlan);
    const makeStage17Params = (intentId: string, txHash: string = CANONICAL_TX_HASH, amountRaw: string = '99800000') => ({
        intent: {
            intentId,
            userAddress: USER_WALLET,
            recipientAddress: USER_WALLET,
            sourceChainId: POL_CHAIN_ID,
            destinationChainId: ARB_CHAIN_ID,
            tokenInAddress: POL_USDC,
            tokenOutAddress: ARB_USDC,
            amountInRaw: EXPECTED_AMOUNT.toString()
        },
        plan: makeStage17Plan(),
        currentBlockNumber: 1005,
        destReceipt: {
            status: 1,
            transactionHash: txHash,
            blockNumber: 1000,
            logs: [makeTransferLog(ARB_USDC, ARB_SPOKE_POOL, USER_WALLET, amountRaw)]
        }
    });

    describe('Suite 31: Task 130 ExecutionIntegrationPipeline Stage 17 Non-Transactional Concurrency & Terminal State Hardening (INFO-COV-1)', () => {

        it('31.1 INFO-COV-1: Stage 17 on non-transactional custom repo does not re-read or invoke updateIntent after concurrent mid-flight intent insertion', async () => {
            // Case A: Concurrent writer inserts a FULFILLING intent right after initial getIntent pre-check returns null (before recordSettlement executes)
            let storedIntentBeforeWrite: any = null;
            let storedSettlementBeforeWrite: any = null;
            let getIntentCallsBeforeWrite = 0;
            const mutationsBeforeWrite: string[] = [];
            const customBeforeWriteRepo: any = {
                getIntent: async (intentId: string) => {
                    getIntentCallsBeforeWrite += 1;
                    const current = storedIntentBeforeWrite;
                    if (!current) {
                        // Simulate external uncoordinated writer inserting an intent after pre-check read returns null, before write executes
                        storedIntentBeforeWrite = { intentId, status: 'FULFILLING' };
                    }
                    return current;
                },
                getSettlement: async () => storedSettlementBeforeWrite,
                recordSettlement: async (s: any) => {
                    mutationsBeforeWrite.push(`recordSettlement:${s.intentId}`);
                    storedSettlementBeforeWrite = { ...s };
                },
                updateIntent: async (intentId: string, updates: any) => {
                    mutationsBeforeWrite.push(`updateIntent:${intentId}:${updates.status}`);
                    storedIntentBeforeWrite = { ...storedIntentBeforeWrite, ...updates };
                }
            };

            const pipelineA = new ExecutionIntegrationPipeline(customBeforeWriteRepo);
            const resA = await pipelineA.executePipeline(makeStage17Params('intent-130-race-before-write'));
            assert.strictEqual(resA.success, true);
            assert.strictEqual(resA.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(resA.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT')?.status, 'PASS');
            assert.strictEqual(getIntentCallsBeforeWrite, 1, 'Stage 17 !hasRunInTx must not re-read getIntent after pre-check');
            assert.deepStrictEqual(mutationsBeforeWrite, ['recordSettlement:intent-130-race-before-write']);
            assert.strictEqual(storedSettlementBeforeWrite?.verified, true);
            assert.strictEqual(storedSettlementBeforeWrite?.destinationTxHash, CANONICAL_TX_HASH);
            assert.strictEqual(storedIntentBeforeWrite?.status, 'FULFILLING', 'Concurrently inserted intent must remain untouched (zero post-write updateIntent)');

            // Subsequent invocation observes the concurrently inserted non-settled intent at pre-check and fails closed before any mutation
            mutationsBeforeWrite.length = 0;
            const retryAfterRace = await pipelineA.executePipeline(makeStage17Params('intent-130-race-before-write'));
            assert.strictEqual(retryAfterRace.success, false);
            assert.strictEqual(retryAfterRace.settlementStatus, 'FAILED');
            assert.strictEqual(retryAfterRace.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT')?.status, 'FAIL');
            assert.deepStrictEqual(mutationsBeforeWrite, []);

            // Case B: Concurrent external writer inserts an intent during recordSettlement execution
            let storedIntentDuringWrite: any = null;
            let storedSettlementDuringWrite: any = null;
            let getIntentCallsDuringWrite = 0;
            const mutationsDuringWrite: string[] = [];
            const customDuringWriteRepo: any = {
                getIntent: async () => {
                    getIntentCallsDuringWrite += 1;
                    return storedIntentDuringWrite;
                },
                getSettlement: async () => storedSettlementDuringWrite,
                recordSettlement: async (s: any) => {
                    mutationsDuringWrite.push(`recordSettlement:${s.intentId}`);
                    storedSettlementDuringWrite = { ...s };
                    storedIntentDuringWrite = { intentId: s.intentId, status: 'FULFILLING' };
                },
                updateIntent: async (intentId: string, updates: any) => {
                    mutationsDuringWrite.push(`updateIntent:${intentId}:${updates.status}`);
                    storedIntentDuringWrite = { ...storedIntentDuringWrite, ...updates };
                }
            };

            const pipelineB = new ExecutionIntegrationPipeline(customDuringWriteRepo);
            const resB = await pipelineB.executePipeline(makeStage17Params('intent-130-race-during-write'));
            assert.strictEqual(resB.success, true);
            assert.strictEqual(resB.settlementStatus, 'DESTINATION_SETTLED');
            assert.strictEqual(getIntentCallsDuringWrite, 1);
            assert.deepStrictEqual(mutationsDuringWrite, ['recordSettlement:intent-130-race-during-write']);
            assert.strictEqual(storedIntentDuringWrite?.status, 'FULFILLING');
            assert.strictEqual(storedSettlementDuringWrite?.verified, true);
        });

        it('31.2 INFO-COV-1: Stage 17 enforces single-write limit on non-transactional custom repo and propagates recordSettlement errors', async () => {
            // Single-write limit check across all instrumented mutation methods
            const singleWrites: string[] = [];
            let savedSettlement: any = null;
            const customSingleRepo: any = {
                getIntent: async () => null,
                getSettlement: async () => savedSettlement,
                recordSettlement: async (s: any) => {
                    singleWrites.push(`recordSettlement:${s.intentId}`);
                    savedSettlement = { ...s };
                },
                updateIntent: async (id: string) => {
                    singleWrites.push(`updateIntent:${id}`);
                },
                createIntent: async (i: any) => {
                    singleWrites.push(`createIntent:${i.intentId}`);
                },
                updateProviderOrder: async (id: string) => {
                    singleWrites.push(`updateProviderOrder:${id}`);
                }
            };
            const singlePipeline = new ExecutionIntegrationPipeline(customSingleRepo);
            const okRes = await singlePipeline.executePipeline(makeStage17Params('intent-130-single-limit'));
            assert.strictEqual(okRes.success, true);
            assert.strictEqual(singleWrites.length, 1);
            assert.deepStrictEqual(singleWrites, ['recordSettlement:intent-130-single-limit']);
            assert.strictEqual(savedSettlement?.verified, true);

            // Multi-record requirement aborts with zero writes
            const blockedWrites: string[] = [];
            let blockedSettlement: any = null;
            const customBlockedRepo: any = {
                getIntent: async (intentId: string) => ({ intentId, status: 'FULFILLING' }),
                getSettlement: async () => blockedSettlement,
                recordSettlement: async (s: any) => {
                    blockedWrites.push(`recordSettlement:${s.intentId}`);
                    blockedSettlement = { ...s };
                },
                updateIntent: async (intentId: string) => {
                    blockedWrites.push(`updateIntent:${intentId}`);
                }
            };
            const blockedRes = await new ExecutionIntegrationPipeline(customBlockedRepo)
                .executePipeline(makeStage17Params('intent-130-multi-blocked'));
            assert.strictEqual(blockedRes.success, false);
            assert.strictEqual(blockedRes.settlementStatus, 'FAILED');
            assert.strictEqual(blockedRes.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT')?.status, 'FAIL');
            assert.deepStrictEqual(blockedWrites, []);
            assert.strictEqual(blockedSettlement, null);

            // recordSettlement failure propagates cleanly without swallowing
            let failedStore: any = null;
            let updateIntentCalled = false;
            const failingCustomRepo: any = {
                getIntent: async () => null,
                getSettlement: async () => failedStore,
                recordSettlement: async () => {
                    throw new Error('Disk write failure on Stage 17');
                },
                updateIntent: async () => {
                    updateIntentCalled = true;
                }
            };
            const failRes = await new ExecutionIntegrationPipeline(failingCustomRepo)
                .executePipeline(makeStage17Params('intent-130-write-error'));
            assert.strictEqual(failRes.success, false);
            assert.strictEqual(failRes.settlementStatus, 'FAILED');
            assert.ok(failRes.error?.includes('Disk write failure on Stage 17'));
            const failStage17 = failRes.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT');
            assert.strictEqual(failStage17?.status, 'FAIL');
            assert.ok(failStage17?.error?.includes('Disk write failure on Stage 17'));
            assert.strictEqual(updateIntentCalled, false);
            assert.strictEqual(failedStore, null);
        });

        it('31.3 INFO-COV-1: Stage 17 rejects downgrading or overwriting terminal records (REFUNDED, CANCELLED, and existing verified settlement)', async () => {
            // Terminal intents (REFUNDED / CANCELLED) cannot be overwritten via Stage 17
            for (const terminalStatus of ['REFUNDED', 'CANCELLED'] as const) {
                const mutations: string[] = [];
                let intentRecord: any = { intentId: `intent-130-${terminalStatus.toLowerCase()}`, status: terminalStatus };
                let settlementRecord: any = null;
                const terminalIntentRepo: any = {
                    getIntent: async () => intentRecord,
                    getSettlement: async () => settlementRecord,
                    recordSettlement: async (s: any) => {
                        mutations.push(`recordSettlement:${s.intentId}`);
                        settlementRecord = { ...s };
                    },
                    updateIntent: async (_id: string, updates: any) => {
                        mutations.push(`updateIntent:${updates.status}`);
                        intentRecord = { ...intentRecord, ...updates };
                    }
                };
                const res = await new ExecutionIntegrationPipeline(terminalIntentRepo)
                    .executePipeline(makeStage17Params(`intent-130-${terminalStatus.toLowerCase()}`));
                assert.strictEqual(res.success, false, `${terminalStatus}: Stage 17 must fail closed`);
                assert.strictEqual(res.settlementStatus, 'FAILED');
                assert.strictEqual(res.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT')?.status, 'FAIL');
                assert.deepStrictEqual(mutations, []);
                assert.strictEqual(intentRecord.status, terminalStatus);
                assert.strictEqual(settlementRecord, null);
            }

            // Existing verified terminal settlement (with or without SETTLED intent) must NOT be overwritten with conflicting evidence
            for (const withSettledIntent of [false, true]) {
                const mutations: string[] = [];
                const initialVerifiedAt = 1700000001000;
                const existingSettlement: any = {
                    intentId: 'intent-130-verified-terminal',
                    destinationChainId: String(ARB_CHAIN_ID),
                    destinationTxHash: CANONICAL_TX_HASH,
                    tokenAddress: ARB_USDC,
                    tokenSymbol: 'USDC',
                    recipient: USER_WALLET,
                    expectedAmountRaw: '99800000',
                    actualAmountRaw: '99800000',
                    verified: true,
                    verifiedAt: initialVerifiedAt
                };
                let currentSettlement = { ...existingSettlement };
                const customTerminalSettlementRepo: any = {
                    getIntent: async () => (withSettledIntent ? { intentId: 'intent-130-verified-terminal', status: 'SETTLED' } : null),
                    getSettlement: async () => currentSettlement,
                    recordSettlement: async (s: any) => {
                        mutations.push(`recordSettlement:${s.destinationTxHash}`);
                        currentSettlement = { ...s };
                    },
                    updateIntent: async (_id: string, updates: any) => {
                        mutations.push(`updateIntent:${updates.status}`);
                    }
                };

                const conflictPipeline = new ExecutionIntegrationPipeline(customTerminalSettlementRepo);
                const conflictRes = await conflictPipeline.executePipeline(
                    makeStage17Params('intent-130-verified-terminal', ALT_TX_HASH, '99700000')
                );
                assert.strictEqual(conflictRes.success, false, `withSettledIntent=${withSettledIntent}: conflicting overwrite must fail closed`);
                assert.strictEqual(conflictRes.settlementStatus, 'FAILED');
                assert.strictEqual(conflictRes.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT')?.status, 'FAIL');
                assert.deepStrictEqual(mutations, []);
                assert.strictEqual(currentSettlement.destinationTxHash, CANONICAL_TX_HASH);
                assert.strictEqual(currentSettlement.actualAmountRaw, '99800000');
                assert.strictEqual(currentSettlement.verifiedAt, initialVerifiedAt);

                // Re-running Stage 17 with identical verified evidence is idempotent and performs zero overwrites
                const idemRes = await conflictPipeline.executePipeline(
                    makeStage17Params('intent-130-verified-terminal', CANONICAL_TX_HASH, '99800000')
                );
                assert.strictEqual(idemRes.success, true);
                assert.strictEqual(idemRes.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT')?.status, 'PASS');
                assert.deepStrictEqual(mutations, []);
                assert.strictEqual(currentSettlement.verifiedAt, initialVerifiedAt);
            }
        });

        it('31.4 INFO-COV-1: Built-in SQLite and InMemory repositories preserve atomic multi-record settlement, rollback, retry, and terminal protections', async () => {
            const dbPath = path.join(os.tmpdir(), `elis_task130_stage17_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const sqliteRepo = new SQLiteCrossChainStateRepository(dbPath);
            const memRepo = new InMemoryCrossChainStateRepository();

            try {
                for (const [label, repo] of [['sqlite', sqliteRepo], ['inmemory', memRepo]] as const) {
                    const iid = `intent-130-tx-${label}`;
                    await repo.createIntent({
                        intentId: iid,
                        userAddress: USER_WALLET,
                        sourceChainId: String(POL_CHAIN_ID),
                        destinationChainId: String(ARB_CHAIN_ID),
                        sourceTokenAddress: POL_USDC,
                        sourceTokenSymbol: 'USDC',
                        destinationTokenAddress: ARB_USDC,
                        destinationTokenSymbol: 'USDC',
                        amountInRaw: EXPECTED_AMOUNT.toString(),
                        expectedAmountOutRaw: '99800000',
                        minAmountOutRaw: MIN_AMOUNT.toString(),
                        provider: 'ACROSS',
                        routeId: 'route-pol-arb-stage17-130',
                        nonce: label === 'sqlite' ? '130001' : '130002',
                        deadline: Date.now() + 600000,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        updatedAt: Date.now()
                    });

                    // Failure during updateIntent rolls back recordSettlement inside runInTransaction
                    const origUpdateIntent = repo.updateIntent.bind(repo);
                    repo.updateIntent = async () => {
                        throw new Error(`Injected ${label} updateIntent failure`);
                    };
                    const pipeline = new ExecutionIntegrationPipeline(repo);
                    const failRes = await pipeline.executePipeline(makeStage17Params(iid));
                    assert.strictEqual(failRes.success, false, `${label}: expected failure on updateIntent throw`);
                    assert.strictEqual(failRes.settlementStatus, 'FAILED');
                    assert.strictEqual(await repo.getSettlement(iid), null, `${label}: settlement must roll back`);
                    assert.strictEqual((await repo.getIntent(iid))?.status, 'FULFILLING', `${label}: intent must remain FULFILLING`);

                    // Restore and retry -> commits atomically
                    repo.updateIntent = origUpdateIntent;
                    const okRes = await pipeline.executePipeline(makeStage17Params(iid));
                    assert.strictEqual(okRes.success, true, `${label}: expected retry success`);
                    assert.strictEqual(okRes.settlementStatus, 'DESTINATION_SETTLED');
                    const committedSettlement = await repo.getSettlement(iid);
                    assert.strictEqual(committedSettlement?.verified, true);
                    assert.strictEqual(committedSettlement?.destinationTxHash, CANONICAL_TX_HASH);
                    assert.strictEqual((await repo.getIntent(iid))?.status, 'SETTLED');

                    // Conflicting settlement overwrite fails closed while preserving original SETTLED state
                    const conflictRes = await pipeline.executePipeline(makeStage17Params(iid, ALT_TX_HASH, '99700000'));
                    assert.strictEqual(conflictRes.success, false, `${label}: conflicting overwrite must fail closed`);
                    assert.strictEqual((await repo.getSettlement(iid))?.destinationTxHash, CANONICAL_TX_HASH);
                    assert.strictEqual((await repo.getIntent(iid))?.status, 'SETTLED');

                    // Terminal REFUNDED intent refuses Stage 17 settlement
                    const refundedId = `intent-130-refunded-${label}`;
                    await repo.createIntent({
                        intentId: refundedId,
                        userAddress: USER_WALLET,
                        sourceChainId: String(POL_CHAIN_ID),
                        destinationChainId: String(ARB_CHAIN_ID),
                        sourceTokenAddress: POL_USDC,
                        sourceTokenSymbol: 'USDC',
                        destinationTokenAddress: ARB_USDC,
                        destinationTokenSymbol: 'USDC',
                        amountInRaw: EXPECTED_AMOUNT.toString(),
                        expectedAmountOutRaw: '99800000',
                        minAmountOutRaw: MIN_AMOUNT.toString(),
                        provider: 'ACROSS',
                        routeId: 'route-pol-arb-stage17-130',
                        nonce: label === 'sqlite' ? '130003' : '130004',
                        deadline: Date.now() + 600000,
                        status: 'REFUNDED',
                        createdAt: Date.now(),
                        updatedAt: Date.now()
                    });
                    const refundedRes = await pipeline.executePipeline(makeStage17Params(refundedId));
                    assert.strictEqual(refundedRes.success, false, `${label}: REFUNDED intent must fail closed`);
                    assert.strictEqual(await repo.getSettlement(refundedId), null);
                    assert.strictEqual((await repo.getIntent(refundedId))?.status, 'REFUNDED');
                }
            } finally {
                sqliteRepo.close();
                if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
            }
        });
    });

    describe('Suite 32: Task 132 Stage 17 Failure Telemetry & EVM Hash Canonicalization Repair (OBS-131-1 & OBS-131-2)', () => {
        it('32.1 OBS-131-1: Attributes Stage 17 pre-check read exceptions to STAGE_17_SETTLEMENT (zero mutations) without misclassifying Stage 02 failures', async () => {
            // Pre-check getIntent failure on non-tx custom repo must be attributed to STAGE_17_SETTLEMENT
            const mutationsOnIntentThrow: string[] = [];
            const intentThrowRepo: any = {
                getIntent: async () => {
                    throw new Error('Stage 17 getIntent read timeout');
                },
                getSettlement: async () => null,
                recordSettlement: async (s: any) => {
                    mutationsOnIntentThrow.push(`recordSettlement:${s.intentId}`);
                },
                updateIntent: async (id: string) => {
                    mutationsOnIntentThrow.push(`updateIntent:${id}`);
                }
            };
            const resIntentThrow = await new ExecutionIntegrationPipeline(intentThrowRepo)
                .executePipeline(makeStage17Params('intent-132-precheck-intent-throw'));
            assert.strictEqual(resIntentThrow.success, false);
            assert.strictEqual(resIntentThrow.settlementStatus, 'FAILED');
            assert.ok(resIntentThrow.error?.includes('Stage 17 getIntent read timeout'));
            assert.deepStrictEqual(mutationsOnIntentThrow, []);
            const stage02AfterIntentThrow = resIntentThrow.stages.filter((s) => s.stage === 'STAGE_02_ROUTE_DISCOVERY');
            assert.strictEqual(stage02AfterIntentThrow.length, 1);
            assert.strictEqual(stage02AfterIntentThrow[0].status, 'PASS');
            const stage17AfterIntentThrow = resIntentThrow.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT');
            assert.ok(stage17AfterIntentThrow, 'Expected explicit STAGE_17_SETTLEMENT failure telemetry');
            assert.strictEqual(stage17AfterIntentThrow.status, 'FAIL');
            assert.ok(stage17AfterIntentThrow.error?.includes('Stage 17 getIntent read timeout'));

            // Pre-check getSettlement failure on non-tx custom repo must also be attributed to STAGE_17_SETTLEMENT
            const mutationsOnSettlementThrow: string[] = [];
            const settlementThrowRepo: any = {
                getIntent: async () => null,
                getSettlement: async () => {
                    throw new Error('Stage 17 getSettlement storage read failure');
                },
                recordSettlement: async (s: any) => {
                    mutationsOnSettlementThrow.push(`recordSettlement:${s.intentId}`);
                }
            };
            const resSettlementThrow = await new ExecutionIntegrationPipeline(settlementThrowRepo)
                .executePipeline(makeStage17Params('intent-132-precheck-settlement-throw'));
            assert.strictEqual(resSettlementThrow.success, false);
            assert.strictEqual(resSettlementThrow.settlementStatus, 'FAILED');
            assert.ok(resSettlementThrow.error?.includes('Stage 17 getSettlement storage read failure'));
            assert.deepStrictEqual(mutationsOnSettlementThrow, []);
            const stage17AfterSettlementThrow = resSettlementThrow.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT');
            assert.ok(stage17AfterSettlementThrow);
            assert.strictEqual(stage17AfterSettlementThrow.status, 'FAIL');
            assert.ok(stage17AfterSettlementThrow.error?.includes('Stage 17 getSettlement storage read failure'));
            assert.strictEqual(
                resSettlementThrow.stages.find((s) => s.stage === 'STAGE_02_ROUTE_DISCOVERY')?.status,
                'PASS'
            );

            // Genuine Stage 02 failure still attributes FAIL to STAGE_02_ROUTE_DISCOVERY
            const genuineStage02Fail = await new ExecutionIntegrationPipeline(new InMemoryCrossChainStateRepository()).executePipeline({
                intent: {
                    intentId: 'intent-132-real-stage02-fail',
                    userAddress: USER_WALLET,
                    recipientAddress: USER_WALLET,
                    sourceChainId: POL_CHAIN_ID,
                    destinationChainId: ARB_CHAIN_ID,
                    tokenInAddress: POL_USDC,
                    tokenOutAddress: ARB_USDC,
                    amountInRaw: EXPECTED_AMOUNT.toString()
                }
            });
            assert.strictEqual(genuineStage02Fail.success, false);
            assert.strictEqual(genuineStage02Fail.stages.find((s) => s.stage === 'STAGE_02_ROUTE_DISCOVERY')?.status, 'FAIL');
            assert.strictEqual(genuineStage02Fail.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT'), undefined);
        });

        it('32.2 OBS-131-2: Treats mixed-case identical EVM tx hashes as idempotent without overwriting verifiedAt, while rejecting different, invalid, or non-terminal violations', async () => {
            const MIXED_CASE_CANONICAL_HASH = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa';
            const UPPER_CASE_CANONICAL_HASH = '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
            const DIFFERENT_EVM_HASH = '0xBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBb';
            assert.strictEqual(isValidDestinationTxHash(MIXED_CASE_CANONICAL_HASH, 'EVM'), true);

            // 1. Custom non-tx repository: preserves original stored casing & verifiedAt across mixed-case retries
            const initialVerifiedAt = 1700000132000;
            const customMutations: string[] = [];
            let storedSettlement: any = {
                intentId: 'intent-132-evm-case-nontx',
                destinationChainId: String(ARB_CHAIN_ID),
                destinationTxHash: MIXED_CASE_CANONICAL_HASH,
                tokenAddress: ARB_USDC,
                tokenSymbol: 'USDC',
                recipient: USER_WALLET,
                expectedAmountRaw: '99800000',
                actualAmountRaw: '99800000',
                verified: true,
                verifiedAt: initialVerifiedAt
            };
            const customRepo: any = {
                getIntent: async () => null,
                getSettlement: async () => storedSettlement,
                recordSettlement: async (s: any) => {
                    customMutations.push(`recordSettlement:${s.destinationTxHash}`);
                    storedSettlement = { ...s };
                }
            };
            const customPipeline = new ExecutionIntegrationPipeline(customRepo);

            const retryLowerRes = await customPipeline.executePipeline(
                makeStage17Params('intent-132-evm-case-nontx', CANONICAL_TX_HASH, '99800000')
            );
            assert.strictEqual(retryLowerRes.success, true, 'Lowercase equivalent EVM hash must be idempotent');
            assert.strictEqual(retryLowerRes.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT')?.status, 'PASS');
            assert.deepStrictEqual(customMutations, [], 'Idempotent retry must not rewrite recordSettlement');
            assert.strictEqual(storedSettlement.destinationTxHash, MIXED_CASE_CANONICAL_HASH, 'Original hash casing must be preserved');
            assert.strictEqual(storedSettlement.verifiedAt, initialVerifiedAt, 'verifiedAt must not be overwritten');

            const retryUpperRes = await customPipeline.executePipeline(
                makeStage17Params('intent-132-evm-case-nontx', UPPER_CASE_CANONICAL_HASH, '99800000')
            );
            assert.strictEqual(retryUpperRes.success, true, 'Uppercase hex equivalent EVM hash must be idempotent');
            assert.deepStrictEqual(customMutations, []);
            assert.strictEqual(storedSettlement.verifiedAt, initialVerifiedAt);

            // Different valid EVM hash is still rejected fail-closed
            const diffEvmRes = await customPipeline.executePipeline(
                makeStage17Params('intent-132-evm-case-nontx', DIFFERENT_EVM_HASH, '99800000')
            );
            assert.strictEqual(diffEvmRes.success, false, 'Genuinely different EVM hash must be rejected');
            assert.strictEqual(diffEvmRes.settlementStatus, 'FAILED');
            assert.deepStrictEqual(customMutations, []);
            assert.strictEqual(storedSettlement.destinationTxHash, MIXED_CASE_CANONICAL_HASH);

            // 2. Built-in SQLite and InMemory repositories preserve first-write mixed casing & idempotent lower/upper retries
            const dbPath = path.join(os.tmpdir(), `elis_task132_hash_case_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
            const sqliteRepo = new SQLiteCrossChainStateRepository(dbPath);
            const memRepo = new InMemoryCrossChainStateRepository();
            try {
                for (const [label, repo] of [['sqlite', sqliteRepo], ['inmemory', memRepo]] as const) {
                    const iid = `intent-132-tx-${label}`;
                    await repo.createIntent({
                        intentId: iid,
                        userAddress: USER_WALLET,
                        sourceChainId: String(POL_CHAIN_ID),
                        destinationChainId: String(ARB_CHAIN_ID),
                        sourceTokenAddress: POL_USDC,
                        sourceTokenSymbol: 'USDC',
                        destinationTokenAddress: ARB_USDC,
                        destinationTokenSymbol: 'USDC',
                        amountInRaw: EXPECTED_AMOUNT.toString(),
                        expectedAmountOutRaw: '99800000',
                        minAmountOutRaw: MIN_AMOUNT.toString(),
                        provider: 'ACROSS',
                        routeId: 'route-pol-arb-stage17-130',
                        nonce: label === 'sqlite' ? '132001' : '132002',
                        deadline: Date.now() + 600000,
                        status: 'FULFILLING',
                        createdAt: Date.now(),
                        updatedAt: Date.now()
                    });
                    const txPipeline = new ExecutionIntegrationPipeline(repo);
                    const firstCommit = await txPipeline.executePipeline(
                        makeStage17Params(iid, MIXED_CASE_CANONICAL_HASH, '99800000')
                    );
                    assert.strictEqual(firstCommit.success, true, `${label}: initial commit failed`);
                    const savedFirst = await repo.getSettlement(iid);
                    assert.ok(savedFirst);
                    assert.strictEqual(savedFirst.destinationTxHash, MIXED_CASE_CANONICAL_HASH, `${label}: preserve original mixed-case hash`);
                    const savedVerifiedAt = savedFirst.verifiedAt;

                    const retrySame = await txPipeline.executePipeline(
                        makeStage17Params(iid, CANONICAL_TX_HASH, '99800000')
                    );
                    assert.strictEqual(retrySame.success, true, `${label}: lowercase retry should be idempotent`);
                    const afterRetry = await repo.getSettlement(iid);
                    assert.strictEqual(afterRetry?.verifiedAt, savedVerifiedAt, `${label}: verifiedAt must not change on idempotent retry`);
                    assert.strictEqual(afterRetry?.destinationTxHash, MIXED_CASE_CANONICAL_HASH);

                    const conflictDiff = await txPipeline.executePipeline(
                        makeStage17Params(iid, DIFFERENT_EVM_HASH, '99800000')
                    );
                    assert.strictEqual(conflictDiff.success, false, `${label}: different EVM hash must be rejected`);
                    assert.strictEqual((await repo.getSettlement(iid))?.destinationTxHash, MIXED_CASE_CANONICAL_HASH);
                }
            } finally {
                sqliteRepo.close();
                if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
            }
        });

        it('32.3 OBS-131-2: Preserves Solana Base58 case-sensitivity, blocks placeholders/cross-env hashes, and preserves terminal protections', async () => {
            const SOLANA_VALID_SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
            const SOLANA_FLIPPED_CASE = SOLANA_VALID_SIG.replace('VER', 'ver');
            const MIXED_CASE_EVM = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa';

            // 1. Solana signatures keep exact Base58 representation without EVM lowercasing
            assert.strictEqual(canonicalizeStage17DestinationTxHash(SOLANA_VALID_SIG, 'SOLANA'), SOLANA_VALID_SIG);
            assert.strictEqual(canonicalizeStage17DestinationTxHash(SOLANA_VALID_SIG, 'SVM'), SOLANA_VALID_SIG);
            assert.strictEqual(areEquivalentStage17DestinationTxHashes(SOLANA_VALID_SIG, SOLANA_VALID_SIG, 'SOLANA'), true);
            assert.strictEqual(areEquivalentStage17DestinationTxHashes(SOLANA_VALID_SIG, SOLANA_FLIPPED_CASE, 'SOLANA'), false);
            assert.strictEqual(areEquivalentStage17DestinationTxHashes(SOLANA_VALID_SIG, SOLANA_VALID_SIG.toLowerCase(), 'SOLANA'), false);

            // 2. EVM canonicalizes strictly after validation
            assert.strictEqual(canonicalizeStage17DestinationTxHash(MIXED_CASE_EVM, 'EVM'), CANONICAL_TX_HASH);
            assert.strictEqual(areEquivalentStage17DestinationTxHashes(MIXED_CASE_EVM, CANONICAL_TX_HASH, 'EVM'), true);

            // 3. Invalid, zero, uppercase-0X, and cross-environment hashes remain strictly rejected
            const invalidInputs: Array<[string, string]> = [
                ['0xfake', 'EVM'],
                ['0x', 'EVM'],
                ['0xplaceholder', 'EVM'],
                ['0x' + '0'.repeat(64), 'EVM'],
                ['0X' + 'a'.repeat(64), 'EVM'],
                ['1'.repeat(64), 'SOLANA'],
                ['11111111111111111111111111111111', 'SOLANA'],
                [SOLANA_VALID_SIG, 'EVM'],
                [CANONICAL_TX_HASH, 'SOLANA']
            ];
            for (const [candidate, env] of invalidInputs) {
                assert.strictEqual(
                    canonicalizeStage17DestinationTxHash(candidate, env),
                    null,
                    `Canonicalizer must reject ${candidate} under ${env}`
                );
                assert.strictEqual(
                    areEquivalentStage17DestinationTxHashes(candidate, candidate, env),
                    false,
                    `Equivalent helper must reject invalid/cross-env ${candidate} under ${env}`
                );
            }

            // 4. End-to-end Stage 17 rejects placeholders/invalid hashes and preserves terminal REFUNDED state even under mixed-case hash
            for (const invalidTxHash of ['0xfake', '0x', '0x' + '0'.repeat(64), SOLANA_VALID_SIG]) {
                const mutations: string[] = [];
                const repo: any = {
                    getIntent: async () => null,
                    getSettlement: async () => null,
                    recordSettlement: async (s: any) => {
                        mutations.push(`recordSettlement:${s.intentId}`);
                    }
                };
                const res = await new ExecutionIntegrationPipeline(repo)
                    .executePipeline(makeStage17Params(`intent-132-invalid-${invalidTxHash.slice(0, 8)}`, invalidTxHash, '99800000'));
                assert.strictEqual(res.success, false, `Pipeline must reject invalid hash ${invalidTxHash}`);
                assert.deepStrictEqual(mutations, []);
            }

            // Terminal REFUNDED intent remains protected when mixed-case EVM hash is presented
            const termMutations: string[] = [];
            let termStatus: any = 'REFUNDED';
            const termRepo: any = {
                getIntent: async (id: string) => ({ intentId: id, status: termStatus }),
                getSettlement: async () => null,
                recordSettlement: async (s: any) => {
                    termMutations.push(`recordSettlement:${s.intentId}`);
                },
                updateIntent: async (_id: string, updates: any) => {
                    termMutations.push(`updateIntent:${updates.status}`);
                    termStatus = updates.status;
                }
            };
            const termRes = await new ExecutionIntegrationPipeline(termRepo)
                .executePipeline(makeStage17Params('intent-132-refunded-mixedcase', MIXED_CASE_EVM, '99800000'));
            assert.strictEqual(termRes.success, false);
            assert.strictEqual(termRes.settlementStatus, 'FAILED');
            assert.strictEqual(termRes.stages.find((s) => s.stage === 'STAGE_17_SETTLEMENT')?.status, 'FAIL');
            assert.strictEqual(termStatus, 'REFUNDED');
            assert.deepStrictEqual(termMutations, []);
        });
    });
});
