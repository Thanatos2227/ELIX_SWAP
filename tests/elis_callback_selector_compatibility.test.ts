import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ethers } from 'ethers';
import {
  ACROSS_SPOKE_POOL_ABI,
  ELIS_V3_ROUTER_ABI,
  UNISWAP_V3_SWAP_ROUTER_ABI
} from '../packages/contracts/src';

const REPO_ROOT = path.resolve(__dirname, '..');

function collectSolFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSolFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.sol')) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('ELIS — Solidity Syntax, Callback & External ABI Selector Regression Suite', () => {
  it('1. All Solidity contracts under contracts/evm/src have balanced curly braces', () => {
    const solDir = path.join(REPO_ROOT, 'contracts', 'evm', 'src');
    const files = collectSolFiles(solDir);
    assert.ok(files.length >= 29, `Expected at least 29 .sol files, found ${files.length}`);

    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      let openCount = 0;
      let closeCount = 0;
      for (const ch of src) {
        if (ch === '{') openCount++;
        else if (ch === '}') closeCount++;
      }
      assert.equal(
        closeCount,
        openCount,
        `Unbalanced braces in ${path.relative(REPO_ROOT, file)}: {=${openCount}, }=${closeCount}`
      );
    }
  });

  it('2. Internal ElixSwap AMM callback selectors match pool callers and router/position-manager callees', () => {
    const v1PairSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'v1', 'ElisV1Pair.sol'),
      'utf8'
    );
    const v3PoolSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'v3', 'ElisV3Pool.sol'),
      'utf8'
    );
    const v3PosMgrSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'v3', 'ElisV3PositionManager.sol'),
      'utf8'
    );
    const v3RouterSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'contracts', 'evm', 'src', 'v3', 'ElisV3Router.sol'),
      'utf8'
    );

    // Verify interface definitions and call sites match implementations
    assert.match(v1PairSrc, /interface IElisV1Callee[\s\S]*function elisV1Call\(address sender, uint256 amount0, uint256 amount1, bytes calldata data\) external;/);
    assert.match(v1PairSrc, /IElisV1Callee\(to\)\.elisV1Call\(/);

    assert.match(v3PoolSrc, /interface IElisV3MintCallback[\s\S]*function elisV3MintCallback\(uint256 amount0Owed, uint256 amount1Owed, bytes calldata data\) external;/);
    assert.match(v3PoolSrc, /IElisV3MintCallback\(msg\.sender\)\.elisV3MintCallback\(/);
    assert.match(v3PosMgrSrc, /contract ElisV3PositionManager is IElisV3MintCallback/);
    assert.match(v3PosMgrSrc, /function elisV3MintCallback\(/);

    assert.match(v3PoolSrc, /interface IElisV3SwapCallback[\s\S]*function elisV3SwapCallback\(int256 amount0Delta, int256 amount1Delta, bytes calldata data\) external;/);
    assert.match(v3PoolSrc, /IElisV3SwapCallback\(msg\.sender\)\.elisV3SwapCallback\(/);
    assert.match(v3RouterSrc, /contract ElisV3Router is IElisV3SwapCallback/);
    assert.match(v3RouterSrc, /function elisV3SwapCallback\(/);

    // Verify exact 4-byte selectors computed via ethers Interface
    const callbackIface = new ethers.Interface([
      'function elisV1Call(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external',
      'function elisV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata data) external',
      'function elisV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external'
    ]);

    assert.equal(
      callbackIface.getFunction('elisV1Call')!.selector,
      ethers.id('elisV1Call(address,uint256,uint256,bytes)').slice(0, 10)
    );
    assert.equal(
      callbackIface.getFunction('elisV3MintCallback')!.selector,
      ethers.id('elisV3MintCallback(uint256,uint256,bytes)').slice(0, 10)
    );
    assert.equal(
      callbackIface.getFunction('elisV3SwapCallback')!.selector,
      ethers.id('elisV3SwapCallback(int256,int256,bytes)').slice(0, 10)
    );

    // Confirm ElixSwap internal callbacks do not collide with Uniswap external protocol callbacks
    assert.notEqual(
      callbackIface.getFunction('elisV1Call')!.selector,
      ethers.id('uniswapV2Call(address,uint256,uint256,bytes)').slice(0, 10)
    );
    assert.notEqual(
      callbackIface.getFunction('elisV3MintCallback')!.selector,
      ethers.id('uniswapV3MintCallback(uint256,uint256,bytes)').slice(0, 10)
    );
    assert.notEqual(
      callbackIface.getFunction('elisV3SwapCallback')!.selector,
      ethers.id('uniswapV3SwapCallback(int256,int256,bytes)').slice(0, 10)
    );
  });

  it('3. External protocol and core router/error selectors remain preserved', () => {
    const acrossIface = new ethers.Interface(ACROSS_SPOKE_POOL_ABI);
    assert.equal(acrossIface.getFunction('depositV3')!.selector, '0x7b939232');

    const elisV3RouterIface = new ethers.Interface(ELIS_V3_ROUTER_ABI);
    assert.equal(elisV3RouterIface.getFunction('exactInputSingle')!.selector, '0x414bf389');
    assert.equal(elisV3RouterIface.getFunction('multicall')!.selector, '0xac9650d8');
    assert.equal(elisV3RouterIface.getFunction('unwrapWETH9')!.selector, '0x49404b7c');
    assert.equal(
      elisV3RouterIface.getError('V3TooLittleReceived')!.selector,
      ethers.id('V3TooLittleReceived()').slice(0, 10)
    );

    const uniswapV3Iface = new ethers.Interface(UNISWAP_V3_SWAP_ROUTER_ABI);
    assert.equal(
      uniswapV3Iface.getFunction(
        'exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))'
      )!.selector,
      '0x414bf389'
    );
    assert.equal(uniswapV3Iface.getFunction('multicall(bytes[])')!.selector, '0xac9650d8');
    assert.equal(uniswapV3Iface.getFunction('unwrapWETH9(uint256,address)')!.selector, '0x49404b7c');
  });
});
