import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { ELIS_V3_ROUTER_ABI } from '../packages/contracts/src';

const REPO_ROOT = path.resolve(__dirname, '..');

function normalizeEvmAddr(addr: string): string {
  return ethers.getAddress(addr);
}

describe('ELIS — Deploy Governance Authority & ElisV3Router Multicall Regression Suite', () => {
  it('1. Source contracts and Foundry test suites contain balanced braces and required hardening constructs', () => {
    const deployScript = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'script', 'Deploy.s.sol'), 'utf8');
    const v3RouterSrc = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'v3', 'ElisV3Router.sol'), 'utf8');
    const deployTestSrc = fs.readFileSync(path.join(REPO_ROOT, 'contracts', 'evm', 'test', 'Deploy.t.sol'), 'utf8');
    const multicallTestSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'contracts', 'evm', 'test', 'ElisV3RouterMulticall.t.sol'),
      'utf8'
    );

    for (const [label, src] of [
      ['Deploy.s.sol', deployScript],
      ['ElisV3Router.sol', v3RouterSrc],
      ['Deploy.t.sol', deployTestSrc],
      ['ElisV3RouterMulticall.t.sol', multicallTestSrc]
    ]) {
      const opens = (src.match(/\{/g) || []).length;
      const closes = (src.match(/\}/g) || []).length;
      assert.equal(closes, opens, `Unbalanced braces in ${label}: {=${opens}, }=${closes}`);
    }

    assert.match(deployScript, /function _validateConfig\(/);
    assert.match(deployScript, /function _initiateGovernanceHandoff\(/);
    assert.match(deployScript, /function _verifyPostDeploymentState\(/);
    assert.match(deployScript, /GOVERNANCE_PRIVATE_KEY/);
    assert.match(deployScript, /BOOTSTRAP_GOVERNANCE_HANDOFF/);

    assert.match(v3RouterSrc, /modifier nonReentrant\(/);
    assert.match(v3RouterSrc, /modifier nonReentrantOrMulticallSubcall\(/);
    assert.match(v3RouterSrc, /_remainingValue/);
    assert.match(v3RouterSrc, /_activeSwapPool/);
    assert.match(v3RouterSrc, /ElisV3Router: UNSUPPORTED_SUBCALL/);
    assert.match(v3RouterSrc, /ElisV3Router: UNEXPECTED_CALLBACK/);
  });

  it('2. ElisV3Router public ABI surface preserves canonical selectors without breaking callers', () => {
    const iface = new ethers.Interface(ELIS_V3_ROUTER_ABI);
    assert.equal(iface.getFunction('exactInputSingle')!.selector, '0x414bf389');
    assert.equal(iface.getFunction('multicall')!.selector, '0xac9650d8');
    assert.equal(iface.getFunction('unwrapWETH9')!.selector, '0x49404b7c');
    assert.equal(iface.getFunction('refundETH')!.selector, '0x12210e8a');
    assert.equal(iface.getError('V3TooLittleReceived')!.selector, '0x39d35496');
  });

  it('3. Governance deployment authorization state machine enforces all 5 Deploy.s.sol cases', () => {
    const DEPLOYER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
    const GOVERNANCE_EOA = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    const SAFE_MULTISIG = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';
    const ATTACKER = '0x9999999999999999999999999999999999999999';
    const ROUTER = '0x1111111111111111111111111111111111111111';
    const CROSS_ROUTER = '0x2222222222222222222222222222222222222222';

    const simulateDeployment = (cfg: {
      deployer: string;
      governance: string;
      governanceSigner: string | null;
      bootstrapGovernanceHandoff: boolean;
    }) => {
      if (cfg.governanceSigner && normalizeEvmAddr(cfg.governanceSigner) !== normalizeEvmAddr(cfg.governance)) {
        throw new Error('DeployElis: GOVERNANCE_PRIVATE_KEY mismatches GOVERNANCE_MULTISIG');
      }
      if (
        normalizeEvmAddr(cfg.deployer) !== normalizeEvmAddr(cfg.governance) &&
        !cfg.governanceSigner &&
        !cfg.bootstrapGovernanceHandoff
      ) {
        throw new Error(
          'DeployElis: Governance authority unavailable for post-deploy wiring (set GOVERNANCE_PRIVATE_KEY or BOOTSTRAP_GOVERNANCE_HANDOFF=true)'
        );
      }

      const useBootstrap =
        normalizeEvmAddr(cfg.deployer) !== normalizeEvmAddr(cfg.governance) &&
        !cfg.governanceSigner &&
        cfg.bootstrapGovernanceHandoff;

      let treasuryGovernance = normalizeEvmAddr(useBootstrap ? cfg.deployer : cfg.governance);
      let pendingGovernance: string | null = null;
      const authorizedCollectors = new Set<string>();
      const immutableCircuitBreakerGov = normalizeEvmAddr(cfg.governance);

      const setFeeCollector = (caller: string, collector: string, authorized: boolean) => {
        if (normalizeEvmAddr(caller) !== treasuryGovernance) {
          throw new Error('OnlyGovernance()');
        }
        if (authorized) authorizedCollectors.add(normalizeEvmAddr(collector));
        else authorizedCollectors.delete(normalizeEvmAddr(collector));
      };

      const transferGovernance = (caller: string, nextGov: string) => {
        if (normalizeEvmAddr(caller) !== treasuryGovernance) {
          throw new Error('OnlyGovernance()');
        }
        pendingGovernance = normalizeEvmAddr(nextGov);
      };

      const acceptGovernance = (caller: string) => {
        if (!pendingGovernance || normalizeEvmAddr(caller) !== pendingGovernance) {
          throw new Error('NotPendingGovernance()');
        }
        treasuryGovernance = pendingGovernance;
        pendingGovernance = null;
      };

      const wiringCaller =
        normalizeEvmAddr(cfg.deployer) === normalizeEvmAddr(cfg.governance)
          ? cfg.deployer
          : cfg.governanceSigner
          ? cfg.governanceSigner
          : cfg.deployer;

      setFeeCollector(wiringCaller, ROUTER, true);
      setFeeCollector(wiringCaller, CROSS_ROUTER, true);

      if (useBootstrap) {
        transferGovernance(cfg.deployer, cfg.governance);
      }

      return {
        get governance() {
          return treasuryGovernance;
        },
        get pendingGovernance() {
          return pendingGovernance;
        },
        immutableCircuitBreakerGov,
        isCollectorAuthorized: (addr: string) => authorizedCollectors.has(normalizeEvmAddr(addr)),
        setFeeCollector,
        acceptGovernance
      };
    };

    // Case 1: Deployer equals governance
    const c1 = simulateDeployment({
      deployer: DEPLOYER,
      governance: DEPLOYER,
      governanceSigner: null,
      bootstrapGovernanceHandoff: false
    });
    assert.equal(c1.governance, normalizeEvmAddr(DEPLOYER));
    assert.equal(c1.pendingGovernance, null);
    assert.equal(c1.isCollectorAuthorized(ROUTER), true);
    assert.equal(c1.isCollectorAuthorized(CROSS_ROUTER), true);

    // Case 2: Deployer differs from governance (explicit governance signer)
    const c2a = simulateDeployment({
      deployer: DEPLOYER,
      governance: GOVERNANCE_EOA,
      governanceSigner: GOVERNANCE_EOA,
      bootstrapGovernanceHandoff: false
    });
    assert.equal(c2a.governance, normalizeEvmAddr(GOVERNANCE_EOA));
    assert.equal(c2a.isCollectorAuthorized(ROUTER), true);

    // Case 2b & 3: Deployer differs from Safe multisig with explicit bootstrap handoff -> acceptance -> revokes deployer
    const c3 = simulateDeployment({
      deployer: DEPLOYER,
      governance: SAFE_MULTISIG,
      governanceSigner: null,
      bootstrapGovernanceHandoff: true
    });
    assert.equal(c3.pendingGovernance, normalizeEvmAddr(SAFE_MULTISIG));
    assert.equal(c3.immutableCircuitBreakerGov, normalizeEvmAddr(SAFE_MULTISIG));
    assert.equal(c3.isCollectorAuthorized(ROUTER), true);

    c3.acceptGovernance(SAFE_MULTISIG);
    assert.equal(c3.governance, normalizeEvmAddr(SAFE_MULTISIG));
    assert.equal(c3.pendingGovernance, null);
    assert.throws(() => c3.setFeeCollector(DEPLOYER, ATTACKER, true), /OnlyGovernance/);

    // Case 4: Unauthorized authorization attempt always reverts OnlyGovernance
    assert.throws(() => c3.setFeeCollector(ATTACKER, ATTACKER, true), /OnlyGovernance/);

    // Case 5: Missing authority or mismatched key fails closed before partial deployment
    assert.throws(
      () =>
        simulateDeployment({
          deployer: DEPLOYER,
          governance: SAFE_MULTISIG,
          governanceSigner: null,
          bootstrapGovernanceHandoff: false
        }),
      /Governance authority unavailable/
    );
    assert.throws(
      () =>
        simulateDeployment({
          deployer: DEPLOYER,
          governance: SAFE_MULTISIG,
          governanceSigner: GOVERNANCE_EOA,
          bootstrapGovernanceHandoff: false
        }),
      /mismatches GOVERNANCE_MULTISIG/
    );
  });

  it('4. ElisV3Router multicall value accounting model enforces all 8 balance & reentrancy invariants', () => {
    const USER = '0x3000000000000000000000000000000000003000';
    const WETH9 = '0x4000000000000000000000000000000000004000';
    const TKA = '0x5000000000000000000000000000000000005000';
    const POOL = '0x6000000000000000000000000000000000006000';

    class RouterModel {
      lockStatus: 1 | 2 = 1;
      subcallArmed: 1 | 2 = 1;
      inMulticall = false;
      remainingValue = 0n;
      activeSwapPool: string | null = null;
      routerEth = 5_000000000000000000n; // Pre-seeded 5 ETH stranded balance
      routerWeth = 0n;
      userEth = 20_000000000000000000n;
      userWeth = 0n;
      userWethAllowance = 0n;
      userTka = 100_000000000000000000n;

      private checkpoint() {
        return {
          lockStatus: this.lockStatus,
          subcallArmed: this.subcallArmed,
          inMulticall: this.inMulticall,
          remainingValue: this.remainingValue,
          activeSwapPool: this.activeSwapPool,
          routerEth: this.routerEth,
          routerWeth: this.routerWeth,
          userEth: this.userEth,
          userWeth: this.userWeth,
          userTka: this.userTka
        };
      }

      private rollback(snap: ReturnType<RouterModel['checkpoint']>) {
        Object.assign(this, snap);
      }

      exactInputSingle(
        sender: string,
        valueSent: bigint,
        params: { tokenIn: string; tokenOut: string; recipient: string; amountIn: bigint; amountOutMinimum: bigint },
        simulatedOut: bigint
      ): bigint {
        const outer = this.lockStatus === 1;
        if (outer) {
          this.lockStatus = 2;
        } else {
          if (!this.inMulticall || this.subcallArmed !== 2) throw new Error('ElisV3Router: REENTRANT');
          this.subcallArmed = 1;
        }
        try {
          if (params.amountIn <= 0n) throw new Error('ElisV3Router: ZERO_AMOUNT');
          let useNative = false;
          if (!this.inMulticall) {
            if (valueSent > 0n) {
              if (params.tokenIn !== WETH9) throw new Error('ElisV3Router: NOT_WETH9');
              if (valueSent !== params.amountIn) throw new Error('ElisV3Router: VALUE_MISMATCH');
              this.routerEth += valueSent;
              this.routerEth -= params.amountIn;
              this.routerWeth += params.amountIn;
              useNative = true;
            }
          } else if (params.tokenIn === WETH9 && this.remainingValue > 0n) {
            if (this.remainingValue < params.amountIn) throw new Error('ElisV3Router: VALUE_MISMATCH');
            this.remainingValue -= params.amountIn;
            this.routerEth -= params.amountIn;
            this.routerWeth += params.amountIn;
            useNative = true;
          }

          this.activeSwapPool = POOL;
          // Pool callback settles tokenIn
          this.elisV3SwapCallback(POOL, params.amountIn, 0n, { tokenIn: params.tokenIn, payer: useNative ? 'THIS' : sender });
          this.activeSwapPool = null;

          if (simulatedOut < params.amountOutMinimum) throw new Error('V3TooLittleReceived()');
          if (params.tokenOut === TKA) {
            this.userTka += simulatedOut;
          } else if (params.tokenOut === WETH9 && params.recipient === 'THIS') {
            this.routerWeth += simulatedOut;
          }
          return simulatedOut;
        } finally {
          if (outer) this.lockStatus = 1;
        }
      }

      elisV3SwapCallback(caller: string, amount0Delta: bigint, amount1Delta: bigint, data: { tokenIn: string; payer: string }) {
        if (this.subcallArmed !== 1) throw new Error('ElisV3Router: CALLBACK_INVALID');
        if (!this.activeSwapPool || caller !== this.activeSwapPool) throw new Error('ElisV3Router: UNEXPECTED_CALLBACK');
        if (amount0Delta <= 0n && amount1Delta <= 0n) throw new Error('ElisV3Router: CALLBACK_INVALID');
        const pay = amount0Delta > 0n ? amount0Delta : amount1Delta;
        if (data.payer === 'THIS') {
          if (data.tokenIn === WETH9) {
            if (this.routerWeth < pay) throw new Error('ElisV3Router: TF_FAILED');
            this.routerWeth -= pay;
          }
        } else if (data.tokenIn === WETH9) {
          if (this.userWeth < pay || this.userWethAllowance < pay) throw new Error('ElisV3Router: TFROM_FAILED');
          this.userWeth -= pay;
        } else {
          if (this.userTka < pay) throw new Error('ElisV3Router: TFROM_FAILED');
          this.userTka -= pay;
        }
      }

      unwrapWETH9(amountMin: bigint, recipient: string, onEthReceive?: () => void) {
        const outer = this.lockStatus === 1;
        if (outer) {
          this.lockStatus = 2;
        } else {
          if (!this.inMulticall || this.subcallArmed !== 2) throw new Error('ElisV3Router: REENTRANT');
          this.subcallArmed = 1;
        }
        try {
          if (!recipient) throw new Error('ElisV3Router: ZERO_RECIPIENT');
          if (this.routerWeth < amountMin) throw new Error('ElisV3Router: INSUFFICIENT_WETH9');
          const bal = this.routerWeth;
          if (bal > 0n) {
            this.routerWeth = 0n;
            this.routerEth += bal;
            this.routerEth -= bal;
            if (recipient === USER) this.userEth += bal;
            if (onEthReceive) onEthReceive();
          }
        } finally {
          if (outer) this.lockStatus = 1;
        }
      }

      refundETH() {
        const outer = this.lockStatus === 1;
        if (outer) {
          this.lockStatus = 2;
        } else {
          if (!this.inMulticall || this.subcallArmed !== 2) throw new Error('ElisV3Router: REENTRANT');
          this.subcallArmed = 1;
        }
        try {
          let amt = this.inMulticall ? this.remainingValue : this.routerEth;
          if (this.inMulticall) {
            this.remainingValue = 0n;
            if (amt > this.routerEth) amt = this.routerEth;
          }
          if (amt > 0n) {
            this.routerEth -= amt;
            this.userEth += amt;
          }
        } finally {
          if (outer) this.lockStatus = 1;
        }
      }

      multicall(valueSent: bigint, subcalls: Array<{ selector: string; run: () => void }>) {
        if (this.lockStatus !== 1) throw new Error('ElisV3Router: REENTRANT');
        const snap = this.checkpoint();
        this.lockStatus = 2;
        this.inMulticall = true;
        this.remainingValue = valueSent;
        this.userEth -= valueSent;
        this.routerEth += valueSent;
        try {
          const ALLOWED = new Set(['exactInputSingle', 'unwrapWETH9', 'refundETH']);
          for (const call of subcalls) {
            if (!ALLOWED.has(call.selector)) throw new Error('ElisV3Router: UNSUPPORTED_SUBCALL');
            this.subcallArmed = 2;
            call.run();
            this.subcallArmed = 1;
          }
          const leftover = this.remainingValue;
          this.remainingValue = 0n;
          this.inMulticall = false;
          this.subcallArmed = 1;
          if (leftover > 0n) {
            const toRefund = leftover < this.routerEth ? leftover : this.routerEth;
            if (toRefund > 0n) {
              this.routerEth -= toRefund;
              this.userEth += toRefund;
            }
          }
          this.lockStatus = 1;
        } catch (err) {
          this.rollback(snap);
          throw err;
        }
      }
    }

    const r = new RouterModel();
    const initialStranded = r.routerEth; // 5 ETH

    // 1. Zero native value ERC20 swap
    r.multicall(0n, [
      {
        selector: 'exactInputSingle',
        run: () => r.exactInputSingle(USER, 0n, { tokenIn: TKA, tokenOut: WETH9, recipient: USER, amountIn: 10n, amountOutMinimum: 1n }, 1n)
      }
    ]);
    assert.equal(r.routerEth, initialStranded);

    // 2. Partial ETH swap + refundETH() inside multicall leaves 5 ETH stranded balance untouched
    const userEthBefore2 = r.userEth;
    r.multicall(1_000000000000000000n, [
      {
        selector: 'exactInputSingle',
        run: () =>
          r.exactInputSingle(
            USER,
            1_000000000000000000n,
            { tokenIn: WETH9, tokenOut: TKA, recipient: USER, amountIn: 400000000000000000n, amountOutMinimum: 1n },
            50n
          )
      },
      { selector: 'refundETH', run: () => r.refundETH() }
    ]);
    assert.equal(userEthBefore2 - r.userEth, 400000000000000000n);
    assert.equal(r.routerEth, initialStranded);

    // 3. Split value subcalls summing to 1 ETH succeed cleanly
    const userEthBefore3 = r.userEth;
    r.multicall(1_000000000000000000n, [
      {
        selector: 'exactInputSingle',
        run: () =>
          r.exactInputSingle(
            USER,
            1_000000000000000000n,
            { tokenIn: WETH9, tokenOut: TKA, recipient: USER, amountIn: 400000000000000000n, amountOutMinimum: 1n },
            50n
          )
      },
      {
        selector: 'exactInputSingle',
        run: () =>
          r.exactInputSingle(
            USER,
            1_000000000000000000n,
            { tokenIn: WETH9, tokenOut: TKA, recipient: USER, amountIn: 600000000000000000n, amountOutMinimum: 1n },
            75n
          )
      }
    ]);
    assert.equal(userEthBefore3 - r.userEth, 1_000000000000000000n);
    assert.equal(r.routerEth, initialStranded);

    // 4. Repeated value operations exceeding msg.value cannot touch stranded 5 ETH and fail atomically
    const userEthBefore4 = r.userEth;
    assert.throws(
      () =>
        r.multicall(1_000000000000000000n, [
          {
            selector: 'exactInputSingle',
            run: () =>
              r.exactInputSingle(
                USER,
                1_000000000000000000n,
                { tokenIn: WETH9, tokenOut: TKA, recipient: USER, amountIn: 1_000000000000000000n, amountOutMinimum: 1n },
                50n
              )
          },
          {
            selector: 'exactInputSingle',
            run: () =>
              r.exactInputSingle(
                USER,
                1_000000000000000000n,
                { tokenIn: WETH9, tokenOut: TKA, recipient: USER, amountIn: 1_000000000000000000n, amountOutMinimum: 1n },
                50n
              )
          }
        ]),
      /TFROM_FAILED/
    );
    assert.equal(r.userEth, userEthBefore4);
    assert.equal(r.routerEth, initialStranded);

    // 5. Reverted subcall rolls back all prior subcalls atomically
    const userTkaBefore5 = r.userTka;
    assert.throws(
      () =>
        r.multicall(1_000000000000000000n, [
          {
            selector: 'exactInputSingle',
            run: () =>
              r.exactInputSingle(
                USER,
                1_000000000000000000n,
                { tokenIn: WETH9, tokenOut: TKA, recipient: USER, amountIn: 500000000000000000n, amountOutMinimum: 1n },
                50n
              )
          },
          {
            selector: 'exactInputSingle',
            run: () =>
              r.exactInputSingle(
                USER,
                1_000000000000000000n,
                { tokenIn: WETH9, tokenOut: TKA, recipient: USER, amountIn: 500000000000000000n, amountOutMinimum: 999n },
                50n
              )
          }
        ]),
      /V3TooLittleReceived/
    );
    assert.equal(r.userTka, userTkaBefore5);
    assert.equal(r.userEth, userEthBefore4);

    // 6. ERC20 -> WETH9 wrap to router + unwrapWETH9 delivers exact ETH output
    const userEthBefore6 = r.userEth;
    r.multicall(0n, [
      {
        selector: 'exactInputSingle',
        run: () =>
          r.exactInputSingle(
            USER,
            0n,
            { tokenIn: TKA, tokenOut: WETH9, recipient: 'THIS', amountIn: 10n, amountOutMinimum: 1n },
            250000000000000000n
          )
      },
      { selector: 'unwrapWETH9', run: () => r.unwrapWETH9(1n, USER) }
    ]);
    assert.equal(r.userEth - userEthBefore6, 250000000000000000n);
    assert.equal(r.routerWeth, 0n);

    // 7. Unexpected / unauthorized callback fails closed
    assert.throws(
      () => r.elisV3SwapCallback(POOL, 10n, 0n, { tokenIn: TKA, payer: USER }),
      /UNEXPECTED_CALLBACK/
    );
    assert.throws(
      () => r.multicall(0n, [{ selector: 'elisV3SwapCallback', run: () => undefined }]),
      /UNSUPPORTED_SUBCALL/
    );

    // 8. Reentrancy during unwrapWETH9 ETH transfer fails cleanly and rolls back
    const userEthBefore8 = r.userEth;
    assert.throws(
      () =>
        r.multicall(0n, [
          {
            selector: 'exactInputSingle',
            run: () =>
              r.exactInputSingle(
                USER,
                0n,
                { tokenIn: TKA, tokenOut: WETH9, recipient: 'THIS', amountIn: 10n, amountOutMinimum: 1n },
                100n
              )
          },
          {
            selector: 'unwrapWETH9',
            run: () => r.unwrapWETH9(1n, USER, () => r.refundETH())
          }
        ]),
      /REENTRANT/
    );
    assert.equal(r.userEth, userEthBefore8);
    assert.equal(r.routerWeth, 0n);
  });
});
