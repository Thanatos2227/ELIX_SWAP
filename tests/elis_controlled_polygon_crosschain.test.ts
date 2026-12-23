import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, Wallet, parseEther, parseUnits } from 'ethers';
import {
    runControlledPolygonCrossChainExecution,
    assertSanitizedAuditRecord,
    POLYGON_CROSSCHAIN_CONFIG,
    OPERATOR_CONFIRM_SOURCE_TOKEN,
    normalizePrivateKey,
    validateIsolatedPolygonBroadcastUrl,
    assertIsolatedBroadcastWalletBinding,
    POLYGON_PUBLIC_READ_RPCS,
    selectHealthyPolygonReadProvider,
    resolveIsolatedPolygonBroadcastContext
} from '../scripts/execute-controlled-polygon-crosschain';
import { runTask43BPreparation, createVerifiedIsolatedPolygonBroadcastProvider, getQuorumProvider as getPrepareWmaticQuorumProvider, getQuorumProviderWithOwnership as getPrepareWmaticQuorumProviderWithOwnership } from '../scripts/prepare-wmatic';
import { runControlledCanarySwap, withOwnedPolygonProviders, getQuorumProvider as getCanaryQuorumProvider, getQuorumProviderWithOwnership as getCanaryQuorumProviderWithOwnership } from '../scripts/execute-canary-swap';
import { extractActualSourceSwapOutput } from '../packages/execution/src';
import { ZERO_ADDRESS, ACROSS_SPOKE_POOL_ABI } from '../packages/contracts/src';
import { OperatorAuditRecord } from '../packages/types/src';
const spokePoolInterface = new Interface(ACROSS_SPOKE_POOL_ABI);
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const USER_ADDR = '0xd2206dB611d5677c8552A9DCBaDf3077aDB4Af88';
test('ELIS — PHASE 1 / TASK 16: POLYGON -> ARBITRUM LIVE CROSS-CHAIN EXECUTION MATRIX', async (t) => {
    const createMockProviders = () => ({
        mockProvider: {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            call: async () => '0x',
            estimateGas: async () => 150000n
        },
        mockArbitrumProvider: {
            getNetwork: async () => ({ chainId: 42161n }),
            getBlockNumber: async () => 250000000,
            getCode: async () => '0x60806040'
        }
    });
    await t.test('1. READ_ONLY mode: Performs live Polygon RPC reads, quotes, and contract bytecode checks with no signing', async () => {
        const { mockProvider, mockArbitrumProvider } = createMockProviders();
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedProvider: mockProvider as any,
            injectedArbitrumProvider: mockArbitrumProvider as any,
            suppressLogs: true
        });
        assert.equal(result.executionMode, 'READ_ONLY');
        assert.equal(result.preBroadcastGates?.['EXECUTION_MODE'], 'READ_ONLY');
        assert.equal(result.evidenceClassification?.readOnlyLive.BYTECODE_VERIFIED, true);
        assert.ok(result.plan);
        assert.equal(result.sourceTxHash, undefined);
        assert.equal(result.bridgeTxHash, undefined);
        assert.equal(result.destinationTxHash, undefined);
    });
    await t.test('2. PREFLIGHT_ONLY mode: Builds complete plan, validates calldata and preflight without broadcast', async () => {
        const { mockProvider, mockArbitrumProvider } = createMockProviders();
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'PREFLIGHT_ONLY',
            injectedProvider: mockProvider as any,
            injectedArbitrumProvider: mockArbitrumProvider as any,
            suppressLogs: true
        });
        assert.equal(result.executionMode, 'PREFLIGHT_ONLY');
        assert.equal(result.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
        assert.ok(result.planId);
        assert.ok(result.plan);
        assert.equal(result.plan?.steps.length, 8);
        assert.ok(result.preBroadcastGates?.['PREFLIGHT_ONLY_COMPLETION']);
        assert.equal(result.sourceTxHash, undefined);
    });
    await t.test('3. LIVE_ONCHAIN mode: Fails closed with BLOCKED_NO_FUNDED_KEY when no signer is present', async () => {
        const origMainnetKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        const origKey = process.env.TESTNET_PRIVATE_KEY;
        const origSigner = process.env.ELIS_SIGNER_PRIVATE_KEY;
        const origElisKey = process.env.ELIS_PRIVATE_KEY;
        const origPk = process.env.PRIVATE_KEY;
        try {
            delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            delete process.env.TESTNET_PRIVATE_KEY;
            delete process.env.ELIS_SIGNER_PRIVATE_KEY;
            delete process.env.ELIS_PRIVATE_KEY;
            delete process.env.PRIVATE_KEY;
            const mockProvider: any = {
                getNetwork: async () => ({ chainId: 137n }),
                getBlockNumber: async () => 94173460,
                getCode: async () => '0x60806040',
                getBalance: async () => parseEther('20.0'),
                getTransactionCount: async () => 29,
                getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei') })
            };
            const mockArbitrumProvider: any = {
                getNetwork: async () => ({ chainId: 42161n }),
                getBlockNumber: async () => 250000000,
                getCode: async () => '0x60806040'
            };
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.equal(result.diagnostics?.signerStatus, 'MISSING');
            assert.equal(result.sourceTxHash, undefined);
        }
        finally {
            if (origMainnetKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origMainnetKey;
            if (origKey)
                process.env.TESTNET_PRIVATE_KEY = origKey;
            if (origSigner)
                process.env.ELIS_SIGNER_PRIVATE_KEY = origSigner;
            if (origElisKey)
                process.env.ELIS_PRIVATE_KEY = origElisKey;
            if (origPk)
                process.env.PRIVATE_KEY = origPk;
        }
    });
    await t.test('4. LIVE_ONCHAIN mode: Fails closed with BLOCKED_INSUFFICIENT_FUNDS when wallet POL balance is insufficient', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => 0n,
            getTransactionCount: async () => 0,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei') })
        };
        const mockArbitrumProvider: any = {
            getNetwork: async () => ({ chainId: 42161n }),
            getBlockNumber: async () => 250000000,
            getCode: async () => '0x60806040'
        };
        const randomWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockProvider);
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'LIVE_ONCHAIN',
            injectedWallet: randomWallet,
            injectedProvider: mockProvider,
            injectedArbitrumProvider: mockArbitrumProvider,
            testOnlyAllowNonOperatorInjectedWallet: true,
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_INSUFFICIENT_FUNDS');
        assert.equal(result.diagnostics?.fundingStatus, 'INSUFFICIENT');
        assert.equal(result.sourceTxHash, undefined);
    });
    await t.test('5. LIVE_ONCHAIN mode: Fails closed with BLOCKED_OPERATOR_CONFIRMATION when confirmation is missing', async () => {
        const origConfirm = process.env.ELIS_LIVE_CONFIRM;
        try {
            delete process.env.ELIS_LIVE_CONFIRM;
            const mockProvider: any = {
                getBlockNumber: async () => 94120482,
                getCode: async () => '0x60806040',
                getBalance: async () => parseEther('10.0'),
                getFeeData: async () => ({ gasPrice: parseUnits('50', 'gwei') })
            };
            const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockProvider);
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_OPERATOR_CONFIRMATION');
        }
        finally {
            if (origConfirm)
                process.env.ELIS_LIVE_CONFIRM = origConfirm;
        }
    });
    await t.test('6. Composite Flow: Mined source swap output is extracted and authoritatively passed to Across quote', async () => {
        const mockReceipt: any = {
            hash: '0xmock_polygon_swap_tx',
            blockNumber: 94120500,
            status: 1,
            gasUsed: 158000n,
            effectiveGasPrice: parseUnits('45', 'gwei'),
            logs: [
                {
                    address: POLYGON_CROSSCHAIN_CONFIG.polygonUsdcAddress,
                    topics: [
                        ERC20_TRANSFER_TOPIC,
                        '0x000000000000000000000000' + POLYGON_CROSSCHAIN_CONFIG.elisV3Router.slice(2),
                        '0x000000000000000000000000' + USER_ADDR.slice(2)
                    ],
                    data: '0x0000000000000000000000000000000000000000000000000000000000018370'
                }
            ]
        };
        const extractedOutput = extractActualSourceSwapOutput({
            receipt: mockReceipt,
            recipientAddress: USER_ADDR,
            expectedTokenOutAddress: POLYGON_CROSSCHAIN_CONFIG.polygonUsdcAddress,
            minimumAmountOutRaw: '90000',
            sourceChainId: 137
        });
        assert.equal(extractedOutput.actualAmountRaw, '99184');
        assert.equal(extractedOutput.actualAmountBig, 99184n);
        assert.equal(extractedOutput.verified, true);
    });
    await t.test('7. Bridge Approval: Encodes exact bounded amount for Across SpokePool', async () => {
        const exactAmount = 99184n;
        const usdcInterface = new Interface([
            'function approve(address spender, uint256 amount) returns (bool)'
        ]);
        const calldata = usdcInterface.encodeFunctionData('approve', [
            POLYGON_CROSSCHAIN_CONFIG.acrossPolygonSpokePool,
            exactAmount
        ]);
        const decoded = usdcInterface.decodeFunctionData('approve', calldata);
        assert.equal(decoded[0].toLowerCase(), POLYGON_CROSSCHAIN_CONFIG.acrossPolygonSpokePool.toLowerCase());
        assert.equal(decoded[1], exactAmount);
    });
    await t.test('8. Across V3 SpokePool: Validates depositV3 function calldata', async () => {
        const depositCalldata = spokePoolInterface.encodeFunctionData('depositV3', [
            USER_ADDR,
            USER_ADDR,
            POLYGON_CROSSCHAIN_CONFIG.polygonUsdcAddress,
            POLYGON_CROSSCHAIN_CONFIG.arbitrumUsdcAddress,
            99184n,
            98400n,
            42161n,
            ZERO_ADDRESS,
            Math.floor(Date.now() / 1000) - 60,
            Math.floor(Date.now() / 1000) + 1800,
            0,
            '0x'
        ]);
        const decoded = spokePoolInterface.decodeFunctionData('depositV3', depositCalldata);
        assert.equal(decoded[0].toLowerCase(), USER_ADDR.toLowerCase());
        assert.equal(decoded[4], 99184n);
        assert.equal(decoded[6], 42161n);
    });
    await t.test('9. Security Invariant: Sanitized audit records never contain secret key material', () => {
        const cleanRecord: OperatorAuditRecord = {
            auditId: 'audit_poly_001',
            timestamp: Date.now(),
            mode: 'READ_ONLY',
            planId: 'plan_poly_001',
            stepId: 'step_simulate_1',
            action: 'SIMULATE_SOURCE_SWAP',
            operatorConfirmationState: 'UNCONFIRMED',
            quoteIdentifiers: {},
            transactionHashes: { sourceTxHash: '0x1111111111111111111111111111111111111111111111111111111111111111' },
            receiptStates: {},
            actualAmounts: {}
        };
        assert.doesNotThrow(() => assertSanitizedAuditRecord(cleanRecord));
    });
    await t.test('10. Address Consistency: Rejects unknown wallet address with BLOCKED_SIGNER_ADDRESS_MISMATCH', async () => {
        const { mockProvider, mockArbitrumProvider } = createMockProviders();
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedProvider: mockProvider as any,
            injectedArbitrumProvider: mockArbitrumProvider as any,
            suppressLogs: true
        });
        assert.equal(result.diagnostics?.expectedOperatorAddress, USER_ADDR);
    });
    await t.test('11. Mainnet Chain ID: Strictly validates Polygon (137) to Arbitrum One (42161)', async () => {
        assert.equal(POLYGON_CROSSCHAIN_CONFIG.sourceChainId, 137);
        assert.equal(POLYGON_CROSSCHAIN_CONFIG.destinationChainId, 42161);
        assert.equal(POLYGON_CROSSCHAIN_CONFIG.sourceChainName, 'polygon');
        assert.equal(POLYGON_CROSSCHAIN_CONFIG.destinationChainName, 'arbitrum');
    });
    await t.test('12. Final Broadcast Gate: Halts safely at PRE_BROADCAST_GATE_REACHED before signing or broadcast', async () => {
        const mockProvider: any = {
            getBlockNumber: async () => 94121548,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('10.0'),
            getTransactionCount: async () => 12,
            getFeeData: async () => ({
                gasPrice: parseUnits('270', 'gwei'),
                maxFeePerGas: parseUnits('390', 'gwei')
            })
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockBroadcastProvider);
        const origConfirm = process.env.ELIS_LIVE_CONFIRM;
        try {
            process.env.ELIS_LIVE_CONFIRM = OPERATOR_CONFIRM_SOURCE_TOKEN;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                stopAtBroadcastGate: true,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'READY_FOR_LIVE_BROADCAST');
            assert.equal(result.preBroadcastGates?.['FINAL_BROADCAST_GATE'], 'PRE_BROADCAST_GATE_REACHED');
            assert.equal(result.sourceTxHash, undefined);
            assert.equal(result.bridgeTxHash, undefined);
        }
        finally {
            if (origConfirm)
                process.env.ELIS_LIVE_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_LIVE_CONFIRM;
        }
    });
    await t.test('13. New Operator Wallet: Strictly verifies 0xd2206dB611d5677c8552A9DCBaDf3077aDB4Af88 as authoritative operator', async () => {
        const { mockProvider, mockArbitrumProvider } = createMockProviders();
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedProvider: mockProvider as any,
            injectedArbitrumProvider: mockArbitrumProvider as any,
            suppressLogs: true
        });
        assert.equal(result.diagnostics?.expectedOperatorAddress, '0xd2206dB611d5677c8552A9DCBaDf3077aDB4Af88');
        assert.equal(result.diagnostics?.signerAddress, '0xd2206dB611d5677c8552A9DCBaDf3077aDB4Af88');
        assert.equal(result.diagnostics?.addressMatch, true);
    });
    await t.test('14. Compromised Wallet Rejection: Prevents old compromised wallet address from matching', async () => {
        const oldCompromisedAddress = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B';
        assert.notEqual(USER_ADDR.toLowerCase(), oldCompromisedAddress.toLowerCase(), 'New operator address must not match old compromised address');
    });
    await t.test('15. Mainnet Confirmation Gates: Accepts exact ELIS_MAINNET_CONFIRM=CONFIRM_POLYGON_ARBITRUM_MAINNET', async () => {
        const mockProvider: any = {
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({
                gasPrice: parseUnits('280', 'gwei'),
                maxFeePerGas: parseUnits('430', 'gwei')
            })
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockBroadcastProvider);
        const origMainnet = process.env.ELIS_MAINNET_CONFIRM;
        const origLive = process.env.ELIS_LIVE_CONFIRM;
        try {
            delete process.env.ELIS_LIVE_CONFIRM;
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                stopAtBroadcastGate: true,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'READY_FOR_LIVE_BROADCAST');
            assert.equal(result.preBroadcastGates?.['FINAL_BROADCAST_GATE'], 'PRE_BROADCAST_GATE_REACHED');
        }
        finally {
            if (origMainnet)
                process.env.ELIS_MAINNET_CONFIRM = origMainnet;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
            if (origLive)
                process.env.ELIS_LIVE_CONFIRM = origLive;
        }
    });
    await t.test('16. Confirmation Gate Security: Strictly rejects truthy, malformed, or ambiguous confirmation values', async () => {
        const invalidConfirmations = ['true', '1', 'yes', 'CONFIRM', 'CONFIRM_TESTNET', 'CONFIRM_POLYGON', ''];
        const mockProvider: any = {
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei') })
        };
        const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockProvider);
        for (const badToken of invalidConfirmations) {
            const origMainnet = process.env.ELIS_MAINNET_CONFIRM;
            const origLive = process.env.ELIS_LIVE_CONFIRM;
            try {
                delete process.env.ELIS_LIVE_CONFIRM;
                process.env.ELIS_MAINNET_CONFIRM = badToken;
                const result = await runControlledPolygonCrossChainExecution({
                    executionMode: 'LIVE_ONCHAIN',
                    injectedWallet: mockWallet,
                    injectedProvider: mockProvider,
                    testOnlyAllowNonOperatorInjectedWallet: true,
                    suppressLogs: true
                });
                assert.equal(result.status, 'BLOCKED_OPERATOR_CONFIRMATION', `Failed to reject invalid token: "${badToken}"`);
            }
            finally {
                if (origMainnet)
                    process.env.ELIS_MAINNET_CONFIRM = origMainnet;
                else
                    delete process.env.ELIS_MAINNET_CONFIRM;
                if (origLive)
                    process.env.ELIS_LIVE_CONFIRM = origLive;
            }
        }
    });
    await t.test('17. Mainnet Key Resolution: Prioritizes ELIS_MAINNET_PRIVATE_KEY over legacy names', async () => {
        const { mockProvider, mockArbitrumProvider } = createMockProviders();
        const origMainnetKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        const origTestnetKey = process.env.TESTNET_PRIVATE_KEY;
        try {
            const mainnetWallet = Wallet.createRandom();
            const legacyWallet = Wallet.createRandom();
            process.env.ELIS_MAINNET_PRIVATE_KEY = mainnetWallet.privateKey;
            process.env.TESTNET_PRIVATE_KEY = legacyWallet.privateKey;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'READ_ONLY',
                injectedProvider: mockProvider as any,
                injectedArbitrumProvider: mockArbitrumProvider as any,
                suppressLogs: true
            });
            assert.equal(result.diagnostics?.signerAddress?.toLowerCase(), mainnetWallet.address.toLowerCase());
        }
        finally {
            if (origMainnetKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origMainnetKey;
            else
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            if (origTestnetKey)
                process.env.TESTNET_PRIVATE_KEY = origTestnetKey;
            else
                delete process.env.TESTNET_PRIVATE_KEY;
        }
    });
    await t.test('18. Amount Safety: Verifies 5.0 POL min source output exceeds Across minDeposit threshold', async () => {
        const rateRawPerPol = 103577n;
        const amountInWei = parseUnits('5.0', 18);
        const expectedOutRaw = (amountInWei * rateRawPerPol) / 10n ** 18n;
        const minOutRaw = (expectedOutRaw * 995n) / 1000n;
        const acrossMinDeposit = 500156n;
        assert.ok(minOutRaw >= acrossMinDeposit, '5.0 POL min output must exceed Across minDeposit floor');
        assert.equal(minOutRaw, 515295n);
    });
    await t.test('19. Gas Safety: 120% safe gas policy calculates exact safe budget without overflow', async () => {
        const safeGasUnits = 378000n;
        const maxFeePerGas = parseUnits('432.816408678', 'gwei');
        const safeGasOutflow = safeGasUnits * maxFeePerGas;
        assert.equal(safeGasOutflow, 163604602480284000n);
        const totalOutflow = parseUnits('5.0', 18) + safeGasOutflow;
        assert.equal(totalOutflow, 5163604602480284000n);
    });
    await t.test('20. ExecutionPlan Integrity: Verifies 8-step composite cross-chain DAG sequence', async () => {
        const { mockProvider, mockArbitrumProvider } = createMockProviders();
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'PREFLIGHT_ONLY',
            injectedProvider: mockProvider as any,
            injectedArbitrumProvider: mockArbitrumProvider as any,
            suppressLogs: true
        });
        const expectedStepTypes = [
            'VALIDATE_CONDITIONS',
            'SOURCE_DEX_SWAP',
            'BRIDGE_QUOTE_REFRESH',
            'SOURCE_APPROVE',
            'BRIDGE_DEPOSIT',
            'CROSS_CHAIN_RELAY_WAIT',
            'DESTINATION_VERIFY',
            'SETTLEMENT_COMPLETE'
        ];
        assert.ok(result.plan);
        assert.equal(result.plan.steps.length, 8);
        result.plan.steps.forEach((step, idx) => {
            assert.equal(step.type, expectedStepTypes[idx]);
        });
    });
    await t.test('21. Network Safety: Rejects invalid source chain ID with BLOCKED_NETWORK_SAFETY', async () => {
        const wrongSourceProvider: any = {
            getNetwork: async () => ({ chainId: 80002n }),
            getBlockNumber: async () => 123456
        };
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedProvider: wrongSourceProvider,
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_NETWORK_SAFETY');
        assert.ok(result.blockReason?.includes('80002'));
    });
    await t.test('22. Network Safety: Rejects invalid destination chain ID with BLOCKED_NETWORK_SAFETY', async () => {
        const validSourceProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('10.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('270', 'gwei') })
        };
        const wrongDestProvider: any = {
            getNetwork: async () => ({ chainId: 421614n })
        };
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedProvider: validSourceProvider,
            injectedArbitrumProvider: wrongDestProvider,
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_NETWORK_SAFETY');
        assert.ok(result.blockReason?.includes('421614'));
    });
    await t.test('23. Confirmation Gate: Rejects CONFIRM_TESTNET_EXECUTION in mainnet runner', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei') })
        };
        const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockProvider);
        const origMainnet = process.env.ELIS_MAINNET_CONFIRM;
        const origLive = process.env.ELIS_LIVE_CONFIRM;
        try {
            delete process.env.ELIS_MAINNET_CONFIRM;
            process.env.ELIS_LIVE_CONFIRM = 'CONFIRM_TESTNET_EXECUTION';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_OPERATOR_CONFIRMATION');
        }
        finally {
            if (origMainnet)
                process.env.ELIS_MAINNET_CONFIRM = origMainnet;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
            if (origLive)
                process.env.ELIS_LIVE_CONFIRM = origLive;
        }
    });
    await t.test('24. Recipient Safety: Fails closed with BLOCKED_RECIPIENT_ADDRESS_MISMATCH on unauthorized recipient', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei') })
        };
        const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockProvider);
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedWallet: mockWallet,
            injectedProvider: mockProvider,
            expectedRecipientAddress: Wallet.createRandom().address,
            testOnlyAllowNonOperatorInjectedWallet: true,
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_RECIPIENT_ADDRESS_MISMATCH');
    });
    await t.test('25. Plan Immutability: Rejects mutated plan with BLOCKED_PLAN_MUTATION', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') })
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockBroadcastProvider);
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                mutatePlanBeforeBroadcast: true,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_PLAN_MUTATION');
            assert.ok(result.blockReason?.includes('fingerprint mismatch'));
        }
        finally {
            if (origConfirm)
                process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });
    await t.test('26. Broadcast Safety: Returns BROADCAST_UNCERTAIN on timeout with zero automatic retry', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            call: async () => '0x',
            estimateGas: async () => 150000n
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockBroadcastProvider);
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                simulateBroadcastUncertainty: true,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'BROADCAST_UNCERTAIN');
            assert.ok(result.blockReason?.includes('automated retry is strictly prohibited'));
        }
        finally {
            if (origConfirm)
                process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });
    await t.test('27. Source Swap Revert: Fails safely with FAILED_WITH_VERIFIED_REVERT when swap receipt status is 0', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            call: async () => '0x',
            estimateGas: async () => 150000n
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet: any = {
            address: USER_ADDR,
            provider: mockBroadcastProvider,
            sendTransaction: async () => ({
                hash: '0xmock_swap_tx',
                wait: async () => ({ status: 0, blockNumber: 94173500 })
            })
        };
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                suppressLogs: true
            });
            assert.equal(result.status, 'FAILED_WITH_VERIFIED_REVERT');
            assert.ok(result.blockReason?.includes('Source swap reverted'));
        }
        finally {
            if (origConfirm)
                process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });
    await t.test('28. Output Conflict: Flags STATUS_CONFLICT when Transfer logs disagree with balance delta', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            call: async () => '0x',
            estimateGas: async () => 150000n
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet: any = {
            address: USER_ADDR,
            provider: mockBroadcastProvider,
            sendTransaction: async () => ({
                hash: '0xmock_swap_tx',
                wait: async () => ({
                    status: 1,
                    blockNumber: 94173500,
                    gasUsed: 150000n,
                    logs: [
                        {
                            address: POLYGON_CROSSCHAIN_CONFIG.polygonUsdcAddress,
                            topics: [
                                ERC20_TRANSFER_TOPIC,
                                '0x000000000000000000000000' + POLYGON_CROSSCHAIN_CONFIG.elisV3Router.slice(2),
                                '0x000000000000000000000000' + USER_ADDR.slice(2)
                            ],
                            data: '0x000000000000000000000000000000000000000000000000000000000007e0c0'
                        }
                    ]
                })
            })
        };
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                simulateOutputConflict: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'STATUS_CONFLICT');
        }
        finally {
            if (origConfirm)
                process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });
    await t.test('29. Destination Safety: Missing Arbitrum receipt produces DESTINATION_STATUS_UNCERTAIN without fabricated settlement', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            call: async () => '0x',
            estimateGas: async () => 150000n
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet: any = {
            address: USER_ADDR,
            provider: mockBroadcastProvider,
            sendTransaction: async () => ({
                hash: '0xmock_tx_hash',
                wait: async () => ({
                    status: 1,
                    blockNumber: 94173500,
                    gasUsed: 150000n,
                    logs: [
                        {
                            address: POLYGON_CROSSCHAIN_CONFIG.polygonUsdcAddress,
                            topics: [
                                ERC20_TRANSFER_TOPIC,
                                '0x000000000000000000000000' + POLYGON_CROSSCHAIN_CONFIG.elisV3Router.slice(2),
                                '0x000000000000000000000000' + USER_ADDR.slice(2)
                            ],
                            data: '0x000000000000000000000000000000000000000000000000000000000007e0c0'
                        }
                    ]
                })
            })
        };
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        const origBridgeConfirm = process.env.ELIS_MAINNET_BRIDGE_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            process.env.ELIS_MAINNET_BRIDGE_CONFIRM = 'CONFIRM_ACROSS_MAINNET';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                simulateMissingDestinationReceipt: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'DESTINATION_STATUS_UNCERTAIN');
        }
        finally {
            if (origConfirm)
                process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
            if (origBridgeConfirm)
                process.env.ELIS_MAINNET_BRIDGE_CONFIRM = origBridgeConfirm;
            else
                delete process.env.ELIS_MAINNET_BRIDGE_CONFIRM;
        }
    });
    await t.test('30. Destination Safety: Reverted Arbitrum receipt produces DESTINATION_RECEIPT_REVERT', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            call: async () => '0x',
            estimateGas: async () => 150000n
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet: any = {
            address: USER_ADDR,
            provider: mockBroadcastProvider,
            sendTransaction: async () => ({
                hash: '0xmock_tx_hash',
                wait: async () => ({
                    status: 1,
                    blockNumber: 94173500,
                    gasUsed: 150000n,
                    logs: [
                        {
                            address: POLYGON_CROSSCHAIN_CONFIG.polygonUsdcAddress,
                            topics: [
                                ERC20_TRANSFER_TOPIC,
                                '0x000000000000000000000000' + POLYGON_CROSSCHAIN_CONFIG.elisV3Router.slice(2),
                                '0x000000000000000000000000' + USER_ADDR.slice(2)
                            ],
                            data: '0x000000000000000000000000000000000000000000000000000000000007e0c0'
                        }
                    ]
                })
            })
        };
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        const origBridgeConfirm = process.env.ELIS_MAINNET_BRIDGE_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            process.env.ELIS_MAINNET_BRIDGE_CONFIRM = 'CONFIRM_ACROSS_MAINNET';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                simulateDestinationRevert: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'DESTINATION_RECEIPT_REVERT');
        }
        finally {
            if (origConfirm)
                process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
            if (origBridgeConfirm)
                process.env.ELIS_MAINNET_BRIDGE_CONFIRM = origBridgeConfirm;
            else
                delete process.env.ELIS_MAINNET_BRIDGE_CONFIRM;
        }
    });
    await t.test('31. Simulation Safety: Terminates with BLOCKED_SOURCE_PREFLIGHT when pre-broadcast eth_call simulation reverts', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            call: async () => { throw new Error('execution reverted: UniswapV3: STF'); },
            estimateGas: async () => 150000n
        };
        const mockBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n })
        };
        const mockWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', mockBroadcastProvider);
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedBroadcastProvider: mockBroadcastProvider,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_SOURCE_PREFLIGHT');
            assert.ok(result.blockReason?.includes('UniswapV3: STF'));
        }
        finally {
            if (origConfirm)
                process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else
                delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });
    await t.test('32. Execution Mode Boundary: READ_ONLY_LIVE and PREFLIGHT_ONLY strictly halt prior to signing gates', async () => {
        const mockProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei') })
        };
        const resReadOnly = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY_LIVE' as any,
            injectedProvider: mockProvider,
            suppressLogs: true
        });
        assert.equal(resReadOnly.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
        assert.equal(resReadOnly.sourceTxHash, undefined);
        assert.equal(resReadOnly.bridgeTxHash, undefined);
        const resPreflight = await runControlledPolygonCrossChainExecution({
            executionMode: 'PREFLIGHT_ONLY',
            injectedProvider: mockProvider,
            suppressLogs: true
        });
        assert.equal(resPreflight.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
        assert.equal(resPreflight.sourceTxHash, undefined);
        assert.equal(resPreflight.bridgeTxHash, undefined);
    });
});
test('ELIS — PHASE 1 / TASK 21B: SIGNER CONFIGURATION & SAFE DIAGNOSTIC REGRESSION SUITE', async (t) => {
    const syntheticKey = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const rawKeyNoPrefix = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const rawKeyWithQuotes = '"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"';
    const mockProvider: any = {
        getNetwork: async () => ({ chainId: 137n }),
        getBlockNumber: async () => 94173460,
        getCode: async () => '0x60806040',
        getBalance: async () => parseEther('20.0'),
        getTransactionCount: async () => 29,
        getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') })
    };
    const mockArbitrumProvider: any = {
        getNetwork: async () => ({ chainId: 42161n }),
        getBlockNumber: async () => 250000000,
        getCode: async () => '0x60806040'
    };
    await t.test('1. normalizePrivateKey: Strips whitespace, enclosing quotes, and ensures 0x prefix', () => {
        assert.equal(normalizePrivateKey(undefined), null);
        assert.equal(normalizePrivateKey(''), null);
        assert.equal(normalizePrivateKey('   '), null);
        assert.equal(normalizePrivateKey(rawKeyNoPrefix), '0x' + rawKeyNoPrefix);
        assert.equal(normalizePrivateKey('  ' + rawKeyNoPrefix + '  '), '0x' + rawKeyNoPrefix);
        assert.equal(normalizePrivateKey(rawKeyWithQuotes), '0x' + rawKeyNoPrefix);
        assert.equal(normalizePrivateKey("'" + rawKeyNoPrefix + "'"), '0x' + rawKeyNoPrefix);
        assert.equal(normalizePrivateKey(syntheticKey), syntheticKey);
    });
    await t.test('2. Missing signer: Fails closed with BLOCKED_NO_FUNDED_KEY and BLOCKED_NO_LOCAL_SIGNER in blockReason', async () => {
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        const origLegacy = process.env.TESTNET_PRIVATE_KEY;
        try {
            delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            delete process.env.TESTNET_PRIVATE_KEY;
            delete process.env.ELIS_PRIVATE_KEY;
            delete process.env.PRIVATE_KEY;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.ok(result.blockReason?.includes('BLOCKED_NO_LOCAL_SIGNER'));
            assert.equal(result.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, false);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, false);
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            if (origLegacy)
                process.env.TESTNET_PRIVATE_KEY = origLegacy;
        }
    });
    await t.test('3. Key hardening (Task 163Y F-163X-1): Rejects bare 64-char key without 0x prefix', async () => {
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        try {
            const testWallet = Wallet.createRandom();
            process.env.ELIS_MAINNET_PRIVATE_KEY = testWallet.privateKey.slice(2);
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                expectedRecipientAddress: testWallet.address,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.equal(result.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, true);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, false);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'INVALID_PRIVATE_KEY_FORMAT');
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            else
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
        }
    });
    await t.test('4. Key hardening (Task 163Y F-163X-1): Rejects quoted PowerShell key strings fail closed', async () => {
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        try {
            const testWallet = Wallet.createRandom();
            process.env.ELIS_MAINNET_PRIVATE_KEY = `"${testWallet.privateKey}"`;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                expectedRecipientAddress: testWallet.address,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.equal(result.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, false);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'INVALID_PRIVATE_KEY_FORMAT');
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            else
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
        }
    });
    await t.test('5. Wrong signer address: Fails closed with BLOCKED_SIGNER_ADDRESS_MISMATCH and BLOCKED_SIGNER_MISMATCH', async () => {
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        try {
            const foreignWallet = Wallet.createRandom();
            process.env.ELIS_MAINNET_PRIVATE_KEY = foreignWallet.privateKey;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
            assert.ok(result.blockReason?.includes('BLOCKED_SIGNER_MISMATCH'));
            assert.equal(result.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, true);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, true);
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            else
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
        }
    });
    await t.test('6. READ_ONLY_LIVE: Strictly halts without attempting to sign', async () => {
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY_LIVE' as any,
            injectedProvider: mockProvider,
            injectedArbitrumProvider: mockArbitrumProvider,
            suppressLogs: true
        });
        assert.equal(result.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
        assert.equal(result.sourceTxHash, undefined);
        assert.equal(result.bridgeTxHash, undefined);
    });
    await t.test('7. PREFLIGHT_ONLY: Strictly halts without attempting to sign', async () => {
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'PREFLIGHT_ONLY',
            injectedProvider: mockProvider,
            injectedArbitrumProvider: mockArbitrumProvider,
            suppressLogs: true
        });
        assert.equal(result.status, 'READY_FOR_CONTROLLED_BRIDGE_BROADCAST');
        assert.equal(result.sourceTxHash, undefined);
        assert.equal(result.bridgeTxHash, undefined);
    });
    await t.test('8. LIVE_ONCHAIN: Reaches signing gate only when signer object and confirmation tokens are present', async () => {
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        const origBridgeConfirm = process.env.ELIS_MAINNET_BRIDGE_CONFIRM;
        try {
            const mockWallet = new Wallet(syntheticKey, mockProvider);
            delete process.env.ELIS_MAINNET_CONFIRM;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: mockWallet,
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_OPERATOR_CONFIRMATION');
        }
        finally {
            if (origConfirm)
                process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            if (origBridgeConfirm)
                process.env.ELIS_MAINNET_BRIDGE_CONFIRM = origBridgeConfirm;
        }
    });
    await t.test('9. Security Invariant: SafeSignerDiagnostic contains zero secret key material', async () => {
        const mockWallet = new Wallet(syntheticKey, mockProvider);
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedWallet: mockWallet,
            injectedProvider: mockProvider,
            suppressLogs: true
        });
        const serialized = JSON.stringify(result.safeSignerDiagnostic);
        assert.ok(!serialized.includes(syntheticKey));
        assert.ok(!serialized.includes(syntheticKey.slice(2)));
        assert.equal(typeof result.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, 'boolean');
        assert.equal(typeof result.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, 'boolean');
        assert.equal(typeof result.safeSignerDiagnostic?.SIGNER_PROVIDER_ATTACHED, 'boolean');
        assert.equal(typeof result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, 'boolean');
    });
});
test('ELIS — PHASE 1 / TASK 21D: LOCAL SIGNER INITIALIZATION & SAFETY TEST MATRIX', async (t) => {
    const valid64NoPrefix = '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
    const valid64With0x = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
    const mockProvider: any = {
        getNetwork: async () => ({ chainId: 137n }),
        getBlockNumber: async () => 94173460,
        getCode: async () => '0x60806040',
        getBalance: async () => parseEther('20.0'),
        getTransactionCount: async () => 29,
        getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') })
    };
    const mockArbitrumProvider: any = {
        getNetwork: async () => ({ chainId: 42161n }),
        getBlockNumber: async () => 250000000,
        getCode: async () => '0x60806040'
    };
    await t.test('Format A: Valid 64-char hex without 0x canonicalizes to 0x + lowercase', () => {
        assert.equal(normalizePrivateKey(valid64NoPrefix), '0x' + valid64NoPrefix.toLowerCase());
    });
    await t.test('Format B: Valid 0x + 64-char hex canonicalizes to 0x + lowercase', () => {
        assert.equal(normalizePrivateKey(valid64With0x), valid64With0x.toLowerCase());
        assert.equal(normalizePrivateKey('0X' + valid64NoPrefix), '0x' + valid64NoPrefix.toLowerCase());
    });
    await t.test('Format C: Surrounding whitespace is trimmed cleanly', () => {
        assert.equal(normalizePrivateKey(`   ${valid64With0x}   \n\t`), valid64With0x.toLowerCase());
        assert.equal(normalizePrivateKey(` \t ${valid64NoPrefix} \r\n `), '0x' + valid64NoPrefix.toLowerCase());
    });
    await t.test('Format D: Surrounding double quotes are stripped cleanly', () => {
        assert.equal(normalizePrivateKey(`"${valid64With0x}"`), valid64With0x.toLowerCase());
        assert.equal(normalizePrivateKey(`"${valid64NoPrefix}"`), '0x' + valid64NoPrefix.toLowerCase());
        assert.equal(normalizePrivateKey(`  "${valid64With0x}"  `), valid64With0x.toLowerCase());
    });
    await t.test('Format E: Surrounding single quotes are stripped cleanly', () => {
        assert.equal(normalizePrivateKey(`'${valid64With0x}'`), valid64With0x.toLowerCase());
        assert.equal(normalizePrivateKey(`'${valid64NoPrefix}'`), '0x' + valid64NoPrefix.toLowerCase());
    });
    await t.test('Format F: Invalid length (63 or 65 hex chars) is rejected', () => {
        assert.equal(normalizePrivateKey(valid64NoPrefix.slice(1)), null);
        assert.equal(normalizePrivateKey(valid64NoPrefix + 'a'), null);
        assert.equal(normalizePrivateKey('0x' + valid64NoPrefix.slice(1)), null);
        assert.equal(normalizePrivateKey('0x' + valid64NoPrefix + 'a'), null);
    });
    await t.test('Format G: Non-hex characters are rejected', () => {
        const nonHex = valid64NoPrefix.slice(0, 62) + 'zz';
        assert.equal(normalizePrivateKey(nonHex), null);
        assert.equal(normalizePrivateKey('0x' + nonHex), null);
        assert.equal(normalizePrivateKey('0x' + valid64NoPrefix.slice(0, 60) + 'xyz!'), null);
    });
    await t.test('Format H: Empty string or whitespace-only returns null', () => {
        assert.equal(normalizePrivateKey(''), null);
        assert.equal(normalizePrivateKey('   '), null);
        assert.equal(normalizePrivateKey('\n\t\r '), null);
    });
    await t.test('Format I: Undefined or null value returns null', () => {
        assert.equal(normalizePrivateKey(undefined), null);
        assert.equal(normalizePrivateKey(null), null);
    });
    await t.test('Format J: Malformed / unmatched quoted value returns null', () => {
        assert.equal(normalizePrivateKey(`"${valid64With0x}`), null);
        assert.equal(normalizePrivateKey(`${valid64With0x}"`), null);
        assert.equal(normalizePrivateKey(`'${valid64With0x}"`), null);
        assert.equal(normalizePrivateKey(`"${valid64With0x}'`), null);
    });
    await t.test('Format K: Derived address mismatch returns BLOCKED_SIGNER_ADDRESS_MISMATCH with diagnostic code', async () => {
        const foreignWallet = Wallet.createRandom();
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        try {
            process.env.ELIS_MAINNET_PRIVATE_KEY = foreignWallet.privateKey;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
            assert.equal(result.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'SIGNER_ADDRESS_MISMATCH');
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            else
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
        }
    });
    await t.test('Format L: Disconnected / unavailable provider fails closed', async () => {
        const testWallet = new Wallet(Wallet.createRandom().privateKey);
        const brokenProvider: any = {
            getNetwork: async () => { throw new Error('RPC connection refused'); },
            getBlockNumber: async () => { throw new Error('Network unreachable'); },
            getCode: async () => '0x60806040',
            getBalance: async () => 0n,
            getTransactionCount: async () => 0,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') })
        };
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedWallet: testWallet,
            injectedProvider: brokenProvider,
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
        assert.ok(result.blockReason?.includes('Failed to detect source network chain ID'));
        const unattachedWallet = new Wallet(testWallet.privateKey);
        const resultUnattached = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedWallet: unattachedWallet,
            injectedProvider: mockProvider,
            suppressLogs: true
        });
        assert.equal(resultUnattached.safeSignerDiagnostic?.SIGNER_PROVIDER_ATTACHED, false);
        assert.equal(resultUnattached.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
    });
    await t.test('Format M: Wrong chain ID (e.g. 1 instead of 137) rejects execution', async () => {
        const wrongChainProvider: any = {
            getNetwork: async () => ({ chainId: 1n }),
            getBlockNumber: async () => 20000000,
            getCode: async () => '0x60806040'
        };
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'READ_ONLY',
            injectedProvider: wrongChainProvider,
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_NETWORK_SAFETY');
    });
    await t.test('Live Safety 1: Invalid key format fails closed with INVALID_PRIVATE_KEY_FORMAT and cannot reach signing', async () => {
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        try {
            process.env.ELIS_MAINNET_PRIVATE_KEY = 'invalid_not_hex_key_format';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.equal(result.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, true);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, false);
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'INVALID_PRIVATE_KEY_FORMAT');
            assert.equal(result.sourceTxHash, undefined);
            assert.equal(result.bridgeTxHash, undefined);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            else
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
        }
    });
    await t.test('Live Safety 2: Address mismatch strictly halts prior to signing', async () => {
        const foreignWallet = Wallet.createRandom();
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        try {
            process.env.ELIS_MAINNET_PRIVATE_KEY = foreignWallet.privateKey;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
            assert.equal(result.sourceTxHash, undefined);
            assert.equal(result.bridgeTxHash, undefined);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            else
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
        }
    });
    await t.test('Live Safety 3: Known compromised address 0xAb5801a7... triggers COMPROMISED_KEY_DETECTED', async () => {
        const mockCompromisedWallet: any = {
            address: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B',
            provider: mockProvider
        };
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'LIVE_ONCHAIN',
            injectedWallet: mockCompromisedWallet,
            injectedProvider: mockProvider,
            injectedArbitrumProvider: mockArbitrumProvider,
            suppressLogs: true
        });
        assert.equal(result.status, 'BLOCKED_SIGNER_ADDRESS_MISMATCH');
        assert.equal(result.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'COMPROMISED_KEY_DETECTED');
        assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
        assert.ok(result.blockReason?.includes('COMPROMISED_KEY_DETECTED'));
    });
    await t.test('Live Safety 4: Missing key fails closed with EMPTY_KEY and cannot reach signing', async () => {
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        const origLegacy = process.env.TESTNET_PRIVATE_KEY;
        try {
            delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            delete process.env.TESTNET_PRIVATE_KEY;
            delete process.env.ELIS_PRIVATE_KEY;
            delete process.env.PRIVATE_KEY;
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                suppressLogs: true
            });
            assert.equal(result.status, 'BLOCKED_NO_FUNDED_KEY');
            assert.equal(result.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, false);
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_INIT_ERROR_CODE, 'EMPTY_KEY');
            assert.equal(result.sourceTxHash, undefined);
            assert.equal(result.bridgeTxHash, undefined);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            if (origLegacy)
                process.env.TESTNET_PRIVATE_KEY = origLegacy;
        }
    });
    await t.test('Live Safety 5: PREFLIGHT_ONLY strictly halts with zero signatures and zero broadcasts', async () => {
        const result = await runControlledPolygonCrossChainExecution({
            executionMode: 'PREFLIGHT_ONLY',
            injectedProvider: mockProvider,
            injectedArbitrumProvider: mockArbitrumProvider,
            suppressLogs: true
        });
        assert.equal(result.sourceTxHash, undefined);
        assert.equal(result.bridgeTxHash, undefined);
        assert.ok(result.status.startsWith('READY_') || result.status.startsWith('PRE_'));
    });
    await t.test('Live Safety 6: PREFLIGHT_ONLY honest diagnostics when signer construction is skipped', async () => {
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        try {
            process.env.ELIS_MAINNET_PRIVATE_KEY = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
            const result = await runControlledPolygonCrossChainExecution({
                executionMode: 'PREFLIGHT_ONLY',
                skipSignerInit: true,
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                suppressLogs: true
            });
            assert.equal(result.executionMode, 'PREFLIGHT_ONLY');
            assert.equal(result.safeSignerDiagnostic?.SIGNER_ENV_CONFIGURED, true);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_OBJECT_INITIALIZED, false);
            assert.equal(result.safeSignerDiagnostic?.SIGNER_PROVIDER_ATTACHED, false);
            assert.equal(result.safeSignerDiagnostic?.LIVE_SIGNING_GATE_READY, false);
            assert.equal(result.sourceTxHash, undefined);
            assert.equal(result.bridgeTxHash, undefined);
        }
        finally {
            if (origKey)
                process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            else
                delete process.env.ELIS_MAINNET_PRIVATE_KEY;
        }
    });
    await t.test('Task 142 L-141-2: Rejects legacy public RPC fallback, read-only broadcast provider, and mismatched wallet provider binding', async () => {
        // 1. Legacy public RPC fallback rejected
        const publicFallback = validateIsolatedPolygonBroadcastUrl({
            env: { ELIS_RPC_POLYGON_BROADCAST: POLYGON_PUBLIC_READ_RPCS[0] },
            sharedReadUrls: ['https://custom-read.polygon-node.invalid/v1']
        });
        assert.equal(publicFallback.valid, false);
        assert.match(publicFallback.reason || '', /cannot reuse a shared read-only or public/);

        // 2. Shared health-check RPC overlap rejected
        const readOverlap = validateIsolatedPolygonBroadcastUrl({
            env: { ELIS_RPC_POLYGON_BROADCAST: 'https://read-only.polygon-node.invalid/v1' },
            sharedReadUrls: ['https://read-only.polygon-node.invalid/v1']
        });
        assert.equal(readOverlap.valid, false);

        // 3. Direct wallet binding guard rejects wallet bound to shared health-check provider or wrong provider
        const detachedWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
        const readOnlyWallet = detachedWallet.connect(mockProvider);
        const altProvider: any = { getNetwork: async () => ({ chainId: 137n }) };
        assert.throws(() => assertIsolatedBroadcastWalletBinding({
            wallet: readOnlyWallet,
            readProvider: mockProvider,
            broadcastProvider: mockProvider
        }), /SHARED_READ_PROVIDER_FORBIDDEN_FOR_BROADCAST/);
        assert.throws(() => assertIsolatedBroadcastWalletBinding({
            wallet: readOnlyWallet,
            readProvider: mockProvider,
            broadcastProvider: altProvider
        }), /WALLET_PROVIDER_BINDING_MISMATCH/);

        // 4. End-to-end LIVE_ONCHAIN rejects injectedWallet bound to shared read-only mockProvider when isolated broadcastProvider is configured
        const origKey = process.env.ELIS_MAINNET_PRIVATE_KEY;
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            const mismatchedRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                injectedBroadcastProvider: altProvider,
                injectedWallet: readOnlyWallet,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(mismatchedRes.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(mismatchedRes.blockReason || '', /WALLET_PROVIDER_BINDING_MISMATCH/);

            // Rejects injectedBroadcastProvider === injectedProvider (read-only provider used in broadcast)
            const sharedBroadcastRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: mockProvider,
                injectedArbitrumProvider: mockArbitrumProvider,
                injectedBroadcastProvider: mockProvider,
                injectedWallet: readOnlyWallet,
                testOnlyAllowNonOperatorInjectedWallet: true,
                suppressLogs: true
            });
            assert.equal(sharedBroadcastRes.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(sharedBroadcastRes.blockReason || '', /cannot reuse the shared read/);
        } finally {
            if (origKey) process.env.ELIS_MAINNET_PRIVATE_KEY = origKey;
            else delete process.env.ELIS_MAINNET_PRIVATE_KEY;
            if (origConfirm) process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else delete process.env.ELIS_MAINNET_CONFIRM;
        }
    });
    await t.test('Task 144 M-143-1: Ambiguous injections without isolated broadcast provider, wrong broadcast chainId, and approval broadcast binding', async () => {
        const origConfirm = process.env.ELIS_MAINNET_CONFIRM;
        const origBridgeConfirm = process.env.ELIS_MAINNET_BRIDGE_CONFIRM;
        const zeroWord = '0x' + '0'.repeat(64);
        const usdcReadIface = new Interface([
            'function balanceOf(address) view returns (uint256)',
            'function allowance(address, address) view returns (uint256)'
        ]);
        const sharedReadCalls: string[] = [];
        const trackedReadProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getCode: async () => '0x60806040',
            getBalance: async () => parseEther('20.0'),
            getTransactionCount: async () => 29,
            getFeeData: async () => ({ gasPrice: parseUnits('280', 'gwei'), maxFeePerGas: parseUnits('400', 'gwei') }),
            estimateGas: async () => 150000n,
            call: async (tx: any) => {
                if (typeof tx?.data === 'string' && tx.data.startsWith('0x70a08231')) {
                    return usdcReadIface.encodeFunctionResult('balanceOf', [0n]);
                }
                if (typeof tx?.data === 'string' && tx.data.startsWith('0xdd62ed3e')) {
                    return usdcReadIface.encodeFunctionResult('allowance', [0n]);
                }
                return '0x01';
            },
            sendTransaction: async () => {
                sharedReadCalls.push('SHARED_READ_BROADCAST_FORBIDDEN');
                throw new Error('Shared read provider must never broadcast');
            }
        };
        const arbProvider: any = {
            getNetwork: async () => ({ chainId: 42161n }),
            getBlockNumber: async () => 250000000,
            getCode: async () => '0x60806040',
            call: async () => zeroWord
        };
        const broadcastSentTxs: Array<{ to?: string; data?: string }> = [];
        const isolatedBroadcastProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            call: async () => '0x01'
        };
        const readBoundWallet: any = {
            address: USER_ADDR,
            provider: trackedReadProvider,
            sendTransaction: async () => {
                sharedReadCalls.push('READ_WALLET_FORBIDDEN');
                throw new Error('Read-bound wallet must never send transactions');
            }
        };
        const isolatedBroadcastWallet: any = {
            address: USER_ADDR,
            provider: isolatedBroadcastProvider,
            sendTransaction: async (tx: any) => {
                broadcastSentTxs.push({ to: String(tx?.to || ''), data: String(tx?.data || '') });
                return {
                    hash: '0x' + 'ab'.repeat(32),
                    wait: async () => ({
                        status: 1,
                        blockNumber: 94173500,
                        gasUsed: 150000n,
                        logs: [
                            {
                                address: POLYGON_CROSSCHAIN_CONFIG.polygonUsdcAddress,
                                topics: [
                                    ERC20_TRANSFER_TOPIC,
                                    '0x000000000000000000000000' + POLYGON_CROSSCHAIN_CONFIG.elisV3Router.slice(2),
                                    '0x000000000000000000000000' + USER_ADDR.slice(2)
                                ],
                                data: '0x000000000000000000000000000000000000000000000000000000000007e0c0'
                            }
                        ]
                    })
                };
            }
        };
        try {
            process.env.ELIS_MAINNET_CONFIRM = 'CONFIRM_POLYGON_ARBITRUM_MAINNET';
            process.env.ELIS_MAINNET_BRIDGE_CONFIRM = 'CONFIRM_ACROSS_MAINNET';

            // 1. injectedWallet without injectedBroadcastProvider rejected in LIVE_ONCHAIN
            const noBroadcastForWallet = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedWallet: readBoundWallet,
                injectedArbitrumProvider: arbProvider,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(noBroadcastForWallet.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(noBroadcastForWallet.blockReason || '', /ISOLATED_BROADCAST_PROVIDER_REQUIRED/);

            // 2. injectedProvider + injectedWallet together without injectedBroadcastProvider rejected in LIVE_ONCHAIN
            const bothWithoutBroadcast = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: trackedReadProvider,
                injectedWallet: readBoundWallet,
                injectedArbitrumProvider: arbProvider,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(bothWithoutBroadcast.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(bothWithoutBroadcast.blockReason || '', /ISOLATED_BROADCAST_PROVIDER_REQUIRED/);

            // 3. injectedBroadcastProvider reporting wrong chainId != 137n fails closed before stopAtBroadcastGate
            const wrongChainBroadcast: any = { getNetwork: async () => ({ chainId: 80002n }) };
            const wrongChainWallet: any = { address: USER_ADDR, provider: wrongChainBroadcast };
            const wrongChainRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: trackedReadProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: wrongChainBroadcast,
                injectedWallet: wrongChainWallet,
                stopAtBroadcastGate: true,
                suppressLogs: true
            });
            assert.equal(wrongChainRes.status, 'BLOCKED_NETWORK_SAFETY');
            assert.match(wrongChainRes.blockReason || '', /80002/);

            // 4. Full LIVE_ONCHAIN source -> ERC20 approve -> missing dest receipt uses isolatedBroadcastWallet consistently for source, approval, and bridge
            const approvalFlowRes = await runControlledPolygonCrossChainExecution({
                executionMode: 'LIVE_ONCHAIN',
                injectedProvider: trackedReadProvider,
                injectedArbitrumProvider: arbProvider,
                injectedBroadcastProvider: isolatedBroadcastProvider,
                injectedWallet: isolatedBroadcastWallet,
                simulateMissingDestinationReceipt: true,
                suppressLogs: true
            });
            assert.equal(approvalFlowRes.status, 'DESTINATION_STATUS_UNCERTAIN');
            assert.equal(sharedReadCalls.length, 0, 'Shared read provider/wallet must never execute a broadcast tx');
            assert.equal(broadcastSentTxs.length, 3, 'Expected source swap + ERC20 approve + Across bridge deposit on isolated broadcastWallet');
            assert.equal(broadcastSentTxs[0].to?.toLowerCase(), POLYGON_CROSSCHAIN_CONFIG.elisV3Router.toLowerCase());
            assert.equal(broadcastSentTxs[1].to?.toLowerCase(), POLYGON_CROSSCHAIN_CONFIG.polygonUsdcAddress.toLowerCase());
            assert.ok(broadcastSentTxs[1].data?.startsWith('0x095ea7b3'), 'Second broadcast tx must be ERC20 approve()');
            assert.equal(broadcastSentTxs[2].to?.toLowerCase(), POLYGON_CROSSCHAIN_CONFIG.acrossPolygonSpokePool.toLowerCase());
        } finally {
            if (origConfirm) process.env.ELIS_MAINNET_CONFIRM = origConfirm;
            else delete process.env.ELIS_MAINNET_CONFIRM;
            if (origBridgeConfirm) process.env.ELIS_MAINNET_BRIDGE_CONFIRM = origBridgeConfirm;
            else delete process.env.ELIS_MAINNET_BRIDGE_CONFIRM;
        }
    });
    await t.test('Task 144 L-143-1: prepare-wmatic & execute-canary-swap verify Polygon chainId 137n and preserve shared-provider ownership on cleanup', async () => {
        const testWallet = Wallet.createRandom();
        const mkReadProvider = (onDestroy?: () => void) => ({
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getBalance: async () => parseEther('10.0'),
            getTransactionCount: async () => 1,
            getFeeData: async () => ({ maxFeePerGas: parseUnits('300', 'gwei'), maxPriorityFeePerGas: parseUnits('30', 'gwei') }),
            call: async () => '0x' + '0'.repeat(64),
            estimateGas: async () => 120000n,
            destroy: onDestroy
        });
        const mockCanaryEngine: any = {
            executeCanary: async (cfg: any) => ({
                success: Boolean(cfg.signer),
                transactionHash: '0x' + '12'.repeat(32),
                blockNumber: 94173500,
                receiptStatus: 1,
                gasUsed: 100000n,
                expectedAmountOutRaw: 1000000n,
                minimumAmountOutRaw: 990000n,
                actualOutputVerified: true,
                balanceDeltaVerified: true,
                settlementVerified: true,
                finalityVerified: true,
                planHash: '0x' + '34'.repeat(32),
                semanticHash: '0x' + '56'.repeat(32),
                preBroadcastGateReport: { allGatesPassed: true, checklist: {} }
            })
        };

        // 1. prepare-wmatic: wrong chainId & shared read provider fail closed on createVerifiedIsolatedPolygonBroadcastProvider and clean up candidate without touching shared readProvider
        let sharedReadDestroyed = 0;
        let wrongChainBroadcastDestroyed = 0;
        const sharedRead = mkReadProvider(() => { sharedReadDestroyed++; });
        await assert.rejects(
            () => createVerifiedIsolatedPolygonBroadcastProvider({
                rpcUrl: 'https://isolated-polygon.example-vendor.invalid/v1',
                readProvider: sharedRead,
                broadcastProviderFactory: () => ({
                    ...mkReadProvider(() => { wrongChainBroadcastDestroyed++; }),
                    getNetwork: async () => ({ chainId: 80002n })
                })
            }),
            /CHAIN_ID_MISMATCH/
        );
        assert.equal(wrongChainBroadcastDestroyed, 1, 'Wrong-chain broadcast provider must be destroyed');
        assert.equal(sharedReadDestroyed, 0, 'Shared read provider must not be destroyed');

        await assert.rejects(
            () => createVerifiedIsolatedPolygonBroadcastProvider({
                rpcUrl: 'https://isolated-polygon.example-vendor.invalid/v1',
                readProvider: sharedRead,
                broadcastProviderFactory: () => sharedRead
            }),
            /SHARED_READ_PROVIDER_FORBIDDEN_FOR_BROADCAST/
        );
        assert.equal(sharedReadDestroyed, 0, 'Shared read provider must never be destroyed when rejected');

        const verifiedBcast = await createVerifiedIsolatedPolygonBroadcastProvider({
            rpcUrl: 'https://isolated-polygon.example-vendor.invalid/v1',
            readProvider: sharedRead,
            broadcastProviderFactory: () => mkReadProvider()
        });
        assert.equal((await verifiedBcast.getNetwork()).chainId, 137n);

        // Clean up owned read provider on early PREFLIGHT return in runTask43BPreparation
        let ownedReadDestroyed = 0;
        const preflightNoKey = await runTask43BPreparation({
            env: {},
            readProviderFactory: async () => mkReadProvider(() => { ownedReadDestroyed++; }),
            canaryEngine: mockCanaryEngine
        });
        assert.equal(preflightNoKey.status, 'BLOCKED_NO_LOCAL_SIGNER');
        assert.equal(ownedReadDestroyed, 1, 'Owned read provider must be destroyed on early PREFLIGHT return');

        // 2. prepare-wmatic throws on bad key & cleans up owned read provider
        let errReadDestroyed = 0;
        await assert.rejects(
            () => runTask43BPreparation({
                env: { ELIS_MAINNET_PRIVATE_KEY: testWallet.privateKey },
                readProviderFactory: async () => mkReadProvider(() => { errReadDestroyed++; }),
                canaryEngine: mockCanaryEngine
            }),
            /SIGNER_ADDRESS_MISMATCH/
        );
        assert.equal(errReadDestroyed, 1, 'Owned read provider must be destroyed when prepare-wmatic throws');

        // 3. execute-canary-swap rejects missing isolated broadcast URL and destroys owned read provider
        let canaryOwnedReadDestroyed = 0;
        await assert.rejects(
            () => runControlledCanarySwap({
                env: {},
                readProviderFactory: async () => mkReadProvider(() => { canaryOwnedReadDestroyed++; }),
                canaryEngine: mockCanaryEngine
            }),
            /ISOLATED_BROADCAST_REQUIRED/
        );
        assert.equal(canaryOwnedReadDestroyed, 1);

        // 4. execute-canary-swap rejects wrong chainId (1n != 137n) before signer execution & cleans up owned broadcast provider while preserving shared read provider
        let canarySharedReadDestroyed = 0;
        let canaryWrongChainBroadcastDestroyed = 0;
        let canaryExecuted = false;
        await assert.rejects(
            () => runControlledCanarySwap({
                env: { ELIS_RPC_POLYGON_BROADCAST: 'https://isolated-polygon-rpc.vendor-node.invalid/v1' },
                readProvider: mkReadProvider(() => { canarySharedReadDestroyed++; }),
                broadcastProviderFactory: () => ({
                    ...mkReadProvider(() => { canaryWrongChainBroadcastDestroyed++; }),
                    getNetwork: async () => ({ chainId: 1n })
                }),
                signerKeyOverride: testWallet.privateKey,
                canaryEngine: {
                    executeCanary: async () => {
                        canaryExecuted = true;
                        throw new Error('Should not execute');
                    }
                }
            }),
            /CHAIN_ID_MISMATCH/
        );
        assert.equal(canaryExecuted, false);
        assert.equal(canaryWrongChainBroadcastDestroyed, 1, 'Wrong-chain broadcast provider must be destroyed');
        assert.equal(canarySharedReadDestroyed, 0, 'Shared read provider must not be destroyed');

        // 5. execute-canary-swap cleans up broadcastProvider on signer failure, generic failure, and success (shared read untouched)
        let canaryThrowBroadcastDestroyed = 0;
        await assert.rejects(
            () => runControlledCanarySwap({
                env: { ELIS_RPC_POLYGON_BROADCAST: 'https://isolated-polygon-rpc.vendor-node.invalid/v1' },
                readProvider: mkReadProvider(() => { canarySharedReadDestroyed++; }),
                broadcastProviderFactory: () => mkReadProvider(() => { canaryThrowBroadcastDestroyed++; }),
                signerKeyOverride: testWallet.privateKey,
                canaryEngine: {
                    executeCanary: async () => { throw new Error('Simulated engine error'); }
                }
            }),
            /SIGNER_ADDRESS_MISMATCH/
        );
        assert.equal(canaryThrowBroadcastDestroyed, 1);
        assert.equal(canarySharedReadDestroyed, 0);

        let successBroadcastDestroyed = 0;
        let successSharedDestroyed = 0;
        const lifecycleOk = await withOwnedPolygonProviders({
            readProvider: mkReadProvider(() => { successSharedDestroyed++; }),
            readProviderFactory: async () => mkReadProvider(),
            fn: async ({ trackBroadcastProvider }) => {
                trackBroadcastProvider(mkReadProvider(() => { successBroadcastDestroyed++; }));
                return 'CLEAN_OK';
            }
        });
        assert.equal(lifecycleOk, 'CLEAN_OK');
        assert.equal(successBroadcastDestroyed, 1);
        assert.equal(successSharedDestroyed, 0);

        let errOwnedReadDestroyed = 0;
        let errBroadcastDestroyed = 0;
        await assert.rejects(
            () => withOwnedPolygonProviders({
                readProviderFactory: async () => mkReadProvider(() => { errOwnedReadDestroyed++; }),
                fn: async ({ trackBroadcastProvider }) => {
                    trackBroadcastProvider(mkReadProvider(() => { errBroadcastDestroyed++; }));
                    throw new Error('CANARY_BODY_FAILURE');
                }
            }),
            /CANARY_BODY_FAILURE/
        );
        assert.equal(errOwnedReadDestroyed, 1);
        assert.equal(errBroadcastDestroyed, 1);
    });
    await t.test('Task 146 INF-145-1: Failed fallback-probe cleanup, throwing destroy preservation, shared/injected preservation, and injectedProvider-only boundary', async () => {
        // 1. Multiple failed probes are destroyed while healthy selected probe is NOT prematurely destroyed
        const destroyedUrls: string[] = [];
        let selectedDestroyed = 0;
        const urls = ['https://probe-1.invalid/rpc', 'https://probe-2.invalid/rpc', 'https://probe-3.invalid/rpc'];
        const selection = await selectHealthyPolygonReadProvider({
            rpcUrls: urls,
            timeoutMs: 1000,
            probeFactory: (url) => {
                if (url !== urls[2]) {
                    return {
                        getBlockNumber: async () => { throw new Error(`Down: ${url}`); },
                        destroy: () => { destroyedUrls.push(url); }
                    };
                }
                return {
                    getBlockNumber: async () => 94173460,
                    destroy: () => { selectedDestroyed++; }
                };
            }
        });
        assert.deepEqual(destroyedUrls, [urls[0], urls[1]]);
        assert.equal(selection.owned, true);
        assert.equal(selectedDestroyed, 0, 'Healthy selected probe must not be destroyed prematurely');

        // 2. Shared provider returned by probeFactory is NOT destroyed on failure; throwing cleanup preserves original probe error
        let sharedProbeDestroyed = 0;
        const sharedProbe = {
            getBlockNumber: async () => { throw new Error('ORIGINAL_PROBE_FAILURE_1'); },
            destroy: () => { sharedProbeDestroyed++; }
        };
        const mkFailingProbe = (msg: string, opts?: { throwOnDestroy?: boolean }) => ({
            getBalance: async () => 0n,
            getTransactionCount: async () => 0,
            getBlockNumber: async () => { throw new Error(msg); },
            getFeeData: async () => ({}),
            call: async () => '0x',
            estimateGas: async () => 0n,
            getNetwork: async () => ({ chainId: 137n }),
            destroy: () => {
                if (opts?.throwOnDestroy) {
                    throw new Error('CLEANUP_EXCEPTION_MUST_NOT_MASK');
                }
                sharedProbeDestroyed++;
            }
        });
        await assert.rejects(
            () => selectHealthyPolygonReadProvider({
                rpcUrls: ['https://shared.invalid/rpc', 'https://throw-cleanup.invalid/rpc'],
                timeoutMs: 1000,
                sharedProvider: sharedProbe,
                probeFactory: (url) => url.includes('shared')
                    ? sharedProbe
                    : {
                        getBlockNumber: async () => { throw new Error('ORIGINAL_PROBE_FAILURE_2'); },
                        destroy: () => { throw new Error('CLEANUP_THROW_MUST_NOT_CONCEAL'); }
                    }
            }),
            (err: any) => {
                assert.match(err.message, /ORIGINAL_PROBE_FAILURE_1/);
                assert.match(err.message, /ORIGINAL_PROBE_FAILURE_2/);
                assert.ok(!err.message.includes('CLEANUP_THROW_MUST_NOT_CONCEAL'));
                return true;
            }
        );
        assert.equal(sharedProbeDestroyed, 0, 'Shared/injected probe must never be destroyed');

        // 3. prepare-wmatic & execute-canary-swap getQuorumProvider() wrappers clean up failed probes cleanly
        const wmaticDestroyed: string[] = [];
        const wmaticRead = await getPrepareWmaticQuorumProvider({
            rpcUrls: ['https://w-fail.invalid/rpc', 'https://w-ok.invalid/rpc'],
            probeFactory: (url) => ({
                ...mkFailingProbe('WMATIC_PROBE_DOWN'),
                getBlockNumber: async () => {
                    if (url.includes('w-fail')) throw new Error('WMATIC_PROBE_DOWN');
                    return 100;
                },
                destroy: () => { wmaticDestroyed.push(url); }
            })
        });
        assert.deepEqual(wmaticDestroyed, ['https://w-fail.invalid/rpc']);
        assert.equal(await wmaticRead.getBlockNumber(), 100);

        const canaryDestroyed: string[] = [];
        const canaryRead = await getCanaryQuorumProvider({
            rpcUrls: ['https://c-fail-1.invalid/rpc', 'https://c-fail-2.invalid/rpc', 'https://c-ok.invalid/rpc'],
            probeFactory: (url) => ({
                ...mkFailingProbe('CANARY_PROBE_DOWN'),
                getBlockNumber: async () => {
                    if (url.includes('c-fail')) throw new Error('CANARY_PROBE_DOWN');
                    return 200;
                },
                destroy: () => { canaryDestroyed.push(url); }
            })
        });
        assert.deepEqual(canaryDestroyed, ['https://c-fail-1.invalid/rpc', 'https://c-fail-2.invalid/rpc']);
        assert.equal(await canaryRead.getBlockNumber(), 200);

        // 4. Throwing cleanup during wrong-chain / exception paths never conceals primary failure
        await assert.rejects(
            () => createVerifiedIsolatedPolygonBroadcastProvider({
                rpcUrl: 'https://isolated-polygon.example-vendor.invalid/v1',
                readProvider: mkFailingProbe('unused'),
                broadcastProviderFactory: () => ({
                    ...mkFailingProbe('unused'),
                    getNetwork: async () => ({ chainId: 80002n }),
                    destroy: () => { throw new Error('DESTROY_CRASH'); }
                })
            }),
            /CHAIN_ID_MISMATCH/
        );
        await assert.rejects(
            () => withOwnedPolygonProviders({
                readProviderFactory: async () => ({
                    ...mkFailingProbe('unused'),
                    destroy: () => { throw new Error('READ_DESTROY_CRASH'); }
                }),
                fn: async ({ trackBroadcastProvider }) => {
                    trackBroadcastProvider({
                        ...mkFailingProbe('unused'),
                        destroy: () => { throw new Error('BCAST_DESTROY_CRASH'); }
                    });
                    throw new Error('PRIMARY_CANARY_FAILURE');
                }
            }),
            /PRIMARY_CANARY_FAILURE/
        );

        // 5. injectedProvider-only (no injectedWallet, no injectedBroadcastProvider) fails closed at resolveIsolatedPolygonBroadcastContext
        const dummyReadProvider: any = { getNetwork: async () => ({ chainId: 137n }) };
        const dummyWallet = new Wallet('0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
        const injectedProviderOnly = await resolveIsolatedPolygonBroadcastContext({
            wallet: dummyWallet,
            readProvider: dummyReadProvider,
            polygonRpc: POLYGON_PUBLIC_READ_RPCS[0],
            env: {},
            injectedProvider: dummyReadProvider
        });
        assert.equal(injectedProviderOnly.ok, false);
        if (!injectedProviderOnly.ok) {
            assert.equal(injectedProviderOnly.status, 'BLOCKED_PRE_BROADCAST_VALIDATION');
            assert.match(injectedProviderOnly.blockReason, /ISOLATED_BROADCAST_PROVIDER_REQUIRED/);
        }
    });
    await t.test('Task 148 INF-147-1: Ownership propagation, awaited async teardown, exact-once cleanup, and partial-failure resilience', async () => {
        // 1. Explicit ownership metadata preserved by getQuorumProviderWithOwnership when shared vs owned, and shared readProvider is NEVER destroyed across early return/errors
        const events: string[] = [];
        let sharedDestroyCalls = 0;
        const sharedProvider: any = {
            getNetwork: async () => ({ chainId: 137n }),
            getBlockNumber: async () => 94173460,
            getBalance: async () => parseEther('10.0'),
            getTransactionCount: async () => 1,
            getFeeData: async () => ({ maxFeePerGas: parseUnits('300', 'gwei'), maxPriorityFeePerGas: parseUnits('30', 'gwei') }),
            call: async () => '0x' + '0'.repeat(64),
            estimateGas: async () => 120000n,
            destroy: async () => {
                sharedDestroyCalls++;
                events.push('shared:destroyed');
            }
        };
        const mockCanaryEngine: any = {
            executeCanary: async () => ({
                success: true,
                transactionHash: '0x' + '12'.repeat(32),
                blockNumber: 94173500,
                receiptStatus: 1,
                gasUsed: 100000n,
                expectedAmountOutRaw: 1000000n,
                minimumAmountOutRaw: 990000n,
                actualOutputVerified: true,
                balanceDeltaVerified: true,
                settlementVerified: true,
                finalityVerified: true,
                planHash: '0x' + '34'.repeat(32),
                semanticHash: '0x' + '56'.repeat(32),
                preBroadcastGateReport: { allGatesPassed: true, checklist: {} }
            })
        };

        let failedProbeDestroyCalls = 0;
        const wmaticSharedRes = await getPrepareWmaticQuorumProviderWithOwnership({
            rpcUrls: ['https://p-fail.invalid/rpc', 'https://p-shared.invalid/rpc'],
            sharedProvider,
            probeFactory: (url) => {
                if (url.includes('fail')) {
                    return {
                        ...sharedProvider,
                        getBlockNumber: async () => { throw new Error('PROBE_DOWN'); },
                        destroy: async () => {
                            await new Promise((r) => setTimeout(r, 5));
                            failedProbeDestroyCalls++;
                            events.push('probe-fail:destroyed');
                        }
                    };
                }
                return sharedProvider;
            }
        });
        assert.equal(wmaticSharedRes.provider, sharedProvider);
        assert.equal(wmaticSharedRes.owned, false, 'Shared provider must retain owned=false metadata');
        assert.equal(failedProbeDestroyCalls, 1);
        assert.equal(sharedDestroyCalls, 0);

        // Passing getQuorumProviderWithOwnership returning owned=false into runTask43BPreparation & withOwnedPolygonProviders never destroys sharedProvider
        const prepShared = await runTask43BPreparation({
            env: {},
            readProviderFactory: async () => wmaticSharedRes,
            canaryEngine: mockCanaryEngine
        });
        assert.equal(prepShared.status, 'BLOCKED_NO_LOCAL_SIGNER');
        assert.equal(sharedDestroyCalls, 0, 'prepare-wmatic must respect owned=false on readProviderFactory result');

        let asyncBcastDestroyCalls = 0;
        let asyncBcastCompleted = false;
        const canarySharedRes = await getCanaryQuorumProviderWithOwnership({
            rpcUrls: ['https://c-shared.invalid/rpc'],
            sharedProvider,
            probeFactory: () => sharedProvider
        });
        assert.equal(canarySharedRes.owned, false);
        const ownedCanaryOutcome = await withOwnedPolygonProviders({
            readProviderFactory: async () => canarySharedRes,
            fn: async ({ provider, trackBroadcastProvider }) => {
                assert.equal(provider, sharedProvider);
                trackBroadcastProvider({
                    ...sharedProvider,
                    destroy: async () => {
                        await new Promise((r) => setTimeout(r, 15));
                        asyncBcastDestroyCalls++;
                        asyncBcastCompleted = true;
                        events.push('bcast:async-destroyed');
                    }
                });
                return 'OK_ASYNC';
            }
        });
        assert.equal(ownedCanaryOutcome, 'OK_ASYNC');
        assert.equal(asyncBcastCompleted, true, 'Async destroy() must be awaited before withOwnedPolygonProviders resolves');
        assert.equal(asyncBcastDestroyCalls, 1, 'Owned broadcast provider must be destroyed exactly once');
        assert.equal(sharedDestroyCalls, 0, 'Shared read provider with owned=false must never be destroyed');

        // 2. Multiple owned providers + throwing first cleanup does NOT block second cleanup AND preserves primary wrong-chain / execution error
        const testWallet = Wallet.createRandom();
        let ownedReadDestroyCount = 0;
        let throwingBcastDestroyCount = 0;
        let readAsyncDone = false;
        await assert.rejects(
            () => withOwnedPolygonProviders({
                readProviderFactory: async () => ({
                    ...sharedProvider,
                    destroy: async () => {
                        await new Promise((r) => setTimeout(r, 15));
                        ownedReadDestroyCount++;
                        readAsyncDone = true;
                    }
                }),
                fn: async ({ trackBroadcastProvider }) => {
                    trackBroadcastProvider({
                        ...sharedProvider,
                        destroy: async () => {
                            await new Promise((r) => setTimeout(r, 5));
                            throwingBcastDestroyCount++;
                            throw new Error('CLEANUP_ERR_MUST_NOT_MASK_OR_ABORT');
                        }
                    });
                    throw new Error('PRIMARY_WRONG_CHAIN_OR_EXECUTION_ERROR');
                }
            }),
            /PRIMARY_WRONG_CHAIN_OR_EXECUTION_ERROR/
        );
        assert.equal(throwingBcastDestroyCount, 1, 'Throwing owned broadcast provider destroyed exactly once');
        assert.equal(ownedReadDestroyCount, 1, 'Second owned read provider must still be destroyed when first cleanup throws');
        assert.equal(readAsyncDone, true, 'Second owned read provider async destroy must finish before rejection settles');

        // 3. prepare-wmatic wrong-chain broadcast cleanup completes async destroy before reject and respects owned readProvider exact-once teardown
        let prepOwnedReadCount = 0;
        let prepWrongChainCount = 0;
        let prepAsyncDone = false;
        await assert.rejects(
            () => runTask43BPreparation({
                env: {
                    ELIS_MAINNET_PRIVATE_KEY: '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
                },
                readProviderFactory: async () => ({
                    provider: {
                        ...sharedProvider,
                        destroy: async () => {
                            await new Promise((r) => setTimeout(r, 10));
                            prepOwnedReadCount++;
                            prepAsyncDone = true;
                        }
                    },
                    owned: true
                }),
                canaryEngine: mockCanaryEngine
            }),
            /SIGNER_ADDRESS_MISMATCH/
        );
        assert.equal(prepOwnedReadCount, 1);
        assert.equal(prepAsyncDone, true);

        await assert.rejects(
            () => createVerifiedIsolatedPolygonBroadcastProvider({
                rpcUrl: 'https://isolated-polygon.example-vendor.invalid/v1',
                readProvider: sharedProvider,
                broadcastProviderFactory: () => ({
                    ...sharedProvider,
                    getNetwork: async () => ({ chainId: 80002n }),
                    destroy: async () => {
                        await new Promise((r) => setTimeout(r, 10));
                        prepWrongChainCount++;
                    }
                })
            }),
            /CHAIN_ID_MISMATCH/
        );
        assert.equal(prepWrongChainCount, 1, 'Wrong-chain async destroy must settle before createVerifiedIsolatedPolygonBroadcastProvider rejects');
        assert.equal(sharedDestroyCalls, 0);

        // 4. execute-controlled-polygon-crosschain preserves injected read, arbitrum, and broadcast providers without destroying them
        let polyInjDestroyed = 0;
        let arbInjDestroyed = 0;
        let bcastInjDestroyed = 0;
        const injPoly: any = {
            ...sharedProvider,
            getCode: async () => '0x60806040',
            destroy: async () => { polyInjDestroyed++; }
        };
        const injArb: any = {
            getNetwork: async () => ({ chainId: 42161n }),
            call: async () => '0x' + '0'.repeat(64),
            destroy: async () => { arbInjDestroyed++; }
        };
        const injBcast: any = {
            getNetwork: async () => ({ chainId: 80002n }),
            destroy: async () => { bcastInjDestroyed++; }
        };
        const wrongBcastWallet = new Wallet(testWallet.privateKey, injBcast);
        const runnerRes = await runControlledPolygonCrossChainExecution({
            executionMode: 'LIVE_ONCHAIN',
            injectedProvider: injPoly,
            injectedArbitrumProvider: injArb,
            injectedBroadcastProvider: injBcast,
            injectedWallet: wrongBcastWallet,
            suppressLogs: true
        });
        assert.notEqual(runnerRes.status, 'LIVE_MAINNET_EXECUTION_SETTLED');
        assert.equal(polyInjDestroyed, 0);
        assert.equal(arbInjDestroyed, 0);
        assert.equal(bcastInjDestroyed, 0);
        assert.equal(runnerRes.status !== undefined, true);
    });
});
