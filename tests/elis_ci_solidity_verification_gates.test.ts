import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  compareStorageLayouts,
  normalizeStorageLayout,
  verifyStorageLayoutPairs
} from '../scripts/verify-ci-storage-layout.mjs';
import {
  DEFAULT_COMPILED_ABI_CHECKS,
  verifyArtifactAbiExpectation,
  verifyCompiledAbiSuite
} from '../scripts/verify-ci-abi-selectors.mjs';

const REPO_ROOT = path.resolve(__dirname, '..');
const LEGACY_PREFIX = ['Z', 'e', 'n', 'i', 't', 'h'].join('');

function makeFeeControllerLayout(prefix: string, astOffset: number) {
  const contractId = `${prefix}FeeController`;
  const contractRef = `src/treasury/${contractId}.sol:${contractId}`;
  const ifaceTypeKey = `t_contract(I${prefix}Treasury)${100 + astOffset}`;
  const mapTierBoolKey = 't_mapping(t_uint24,t_bool)';
  const mapTierTickKey = 't_mapping(t_uint24,t_int24)';
  const mapAddrBoolKey = 't_mapping(t_address,t_bool)';

  return {
    storage: [
      { astId: 1 + astOffset, contract: contractRef, label: 'governance', offset: 0, slot: '0', type: 't_address' },
      { astId: 2 + astOffset, contract: contractRef, label: 'pendingGovernance', offset: 0, slot: '1', type: 't_address' },
      { astId: 3 + astOffset, contract: contractRef, label: 'treasury', offset: 0, slot: '2', type: 't_address' },
      { astId: 4 + astOffset, contract: contractRef, label: 'treasuryContractRef', offset: 0, slot: '3', type: ifaceTypeKey },
      { astId: 5 + astOffset, contract: contractRef, label: 'protocolFeeBps', offset: 0, slot: '4', type: 't_uint256' },
      { astId: 6 + astOffset, contract: contractRef, label: 'crossChainFeeBps', offset: 0, slot: '5', type: 't_uint256' },
      { astId: 7 + astOffset, contract: contractRef, label: 'v1TotalFeeBps', offset: 0, slot: '6', type: 't_uint256' },
      { astId: 8 + astOffset, contract: contractRef, label: 'isV2FeeTierAllowed', offset: 0, slot: '7', type: mapTierBoolKey },
      { astId: 9 + astOffset, contract: contractRef, label: 'isV3FeeTierAllowed', offset: 0, slot: '8', type: mapTierBoolKey },
      { astId: 10 + astOffset, contract: contractRef, label: 'v3TickSpacings', offset: 0, slot: '9', type: mapTierTickKey },
      { astId: 11 + astOffset, contract: contractRef, label: 'isFeeCollector', offset: 0, slot: '10', type: mapAddrBoolKey }
    ],
    types: {
      t_address: { encoding: 'inplace', label: 'address', numberOfBytes: '20' },
      t_bool: { encoding: 'inplace', label: 'bool', numberOfBytes: '1' },
      t_uint24: { encoding: 'inplace', label: 'uint24', numberOfBytes: '3' },
      t_int24: { encoding: 'inplace', label: 'int24', numberOfBytes: '3' },
      t_uint256: { encoding: 'inplace', label: 'uint256', numberOfBytes: '32' },
      [ifaceTypeKey]: { encoding: 'inplace', label: `contract I${prefix}Treasury`, numberOfBytes: '20' },
      [mapTierBoolKey]: { encoding: 'mapping', key: 't_uint24', value: 't_bool', label: 'mapping(uint24 => bool)', numberOfBytes: '32' },
      [mapTierTickKey]: { encoding: 'mapping', key: 't_uint24', value: 't_int24', label: 'mapping(uint24 => int24)', numberOfBytes: '32' },
      [mapAddrBoolKey]: { encoding: 'mapping', key: 't_address', value: 't_bool', label: 'mapping(address => bool)', numberOfBytes: '32' }
    }
  };
}

function makeTreasuryLayout(prefix: string, astOffset: number) {
  const contractId = `${prefix}Treasury`;
  const contractRef = `src/treasury/${contractId}.sol:${contractId}`;
  return {
    storage: [
      { astId: 21 + astOffset, contract: contractRef, label: 'governance', offset: 0, slot: '0', type: 't_address' },
      { astId: 22 + astOffset, contract: contractRef, label: 'pendingGovernance', offset: 0, slot: '1', type: 't_address' },
      { astId: 23 + astOffset, contract: contractRef, label: 'isEmergencyPaused', offset: 20, slot: '1', type: 't_bool' },
      { astId: 24 + astOffset, contract: contractRef, label: 'authorizedCollector', offset: 0, slot: '2', type: 't_mapping(t_address,t_bool)' },
      { astId: 25 + astOffset, contract: contractRef, label: 'cumulativeFeesCollected', offset: 0, slot: '3', type: 't_mapping(t_address,t_uint256)' },
      { astId: 26 + astOffset, contract: contractRef, label: '_status', offset: 0, slot: '4', type: 't_uint256' }
    ],
    types: {
      t_address: { encoding: 'inplace', label: 'address', numberOfBytes: '20' },
      t_bool: { encoding: 'inplace', label: 'bool', numberOfBytes: '1' },
      t_uint256: { encoding: 'inplace', label: 'uint256', numberOfBytes: '32' },
      't_mapping(t_address,t_bool)': { encoding: 'mapping', key: 't_address', value: 't_bool', label: 'mapping(address => bool)', numberOfBytes: '32' },
      't_mapping(t_address,t_uint256)': { encoding: 'mapping', key: 't_address', value: 't_uint256', label: 'mapping(address => uint256)', numberOfBytes: '32' }
    }
  };
}

function writeCompiledOutFixtures(outDir: string) {
  const artifacts: Record<string, unknown[]> = {
    'ElisV3Router.sol/ElisV3Router.json': [
      {
        type: 'function',
        name: 'exactInputSingle',
        stateMutability: 'payable',
        inputs: [
          {
            name: 'params',
            type: 'tuple',
            components: [
              { name: 'tokenIn', type: 'address' },
              { name: 'tokenOut', type: 'address' },
              { name: 'fee', type: 'uint24' },
              { name: 'recipient', type: 'address' },
              { name: 'deadline', type: 'uint256' },
              { name: 'amountIn', type: 'uint256' },
              { name: 'amountOutMinimum', type: 'uint256' },
              { name: 'sqrtPriceLimitX96', type: 'uint160' }
            ]
          }
        ],
        outputs: [{ name: 'amountOut', type: 'uint256' }]
      },
      {
        type: 'function',
        name: 'multicall',
        stateMutability: 'payable',
        inputs: [{ name: 'data', type: 'bytes[]' }],
        outputs: [{ name: 'results', type: 'bytes[]' }]
      },
      {
        type: 'function',
        name: 'unwrapWETH9',
        stateMutability: 'payable',
        inputs: [
          { name: 'amountMinimum', type: 'uint256' },
          { name: 'recipient', type: 'address' }
        ],
        outputs: []
      },
      {
        type: 'function',
        name: 'refundETH',
        stateMutability: 'payable',
        inputs: [],
        outputs: []
      },
      {
        type: 'function',
        name: 'elisV3SwapCallback',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'amount0Delta', type: 'int256' },
          { name: 'amount1Delta', type: 'int256' },
          { name: 'data', type: 'bytes' }
        ],
        outputs: []
      },
      {
        type: 'error',
        name: 'V3TooLittleReceived',
        inputs: []
      }
    ],
    'ElisV3Pool.sol/IElisV3SwapCallback.json': [
      {
        type: 'function',
        name: 'elisV3SwapCallback',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'amount0Delta', type: 'int256' },
          { name: 'amount1Delta', type: 'int256' },
          { name: 'data', type: 'bytes' }
        ],
        outputs: []
      }
    ],
    'ElisV3PositionManager.sol/ElisV3PositionManager.json': [
      {
        type: 'function',
        name: 'elisV3MintCallback',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'amount0Owed', type: 'uint256' },
          { name: 'amount1Owed', type: 'uint256' },
          { name: 'data', type: 'bytes' }
        ],
        outputs: []
      }
    ],
    'ElisV3Pool.sol/IElisV3MintCallback.json': [
      {
        type: 'function',
        name: 'elisV3MintCallback',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'amount0Owed', type: 'uint256' },
          { name: 'amount1Owed', type: 'uint256' },
          { name: 'data', type: 'bytes' }
        ],
        outputs: []
      }
    ],
    'ElisV1Pair.sol/IElisV1Callee.json': [
      {
        type: 'function',
        name: 'elisV1Call',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'sender', type: 'address' },
          { name: 'amount0', type: 'uint256' },
          { name: 'amount1', type: 'uint256' },
          { name: 'data', type: 'bytes' }
        ],
        outputs: []
      }
    ],
    'ElisV1Pair.sol/ElisV1Pair.json': [
      {
        type: 'function',
        name: 'swap',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'amount0Out', type: 'uint256' },
          { name: 'amount1Out', type: 'uint256' },
          { name: 'to', type: 'address' },
          { name: 'data', type: 'bytes' }
        ],
        outputs: []
      }
    ]
  };

  for (const [relPath, abi] of Object.entries(artifacts)) {
    const target = path.join(outDir, relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({ abi }, null, 2), 'utf8');
  }
}

describe('ELIS — CI Storage Layout, ABI Selector & Workflow Gate Verification', () => {
  it('1. Storage layout comparator normalizes contract renames while catching slot/offset/type/empty regressions', () => {
    const baseFee = makeFeeControllerLayout(LEGACY_PREFIX, 0);
    const currFee = makeFeeControllerLayout('Elis', 400);
    const feeRes = compareStorageLayouts(baseFee, currFee);
    assert.equal(feeRes.pass, true);
    assert.equal(feeRes.diffs.length, 0);

    const baseTres = makeTreasuryLayout(LEGACY_PREFIX, 0);
    const currTres = makeTreasuryLayout('Elis', 900);
    const tresRes = compareStorageLayouts(baseTres, currTres);
    assert.equal(tresRes.pass, true);
    assert.equal(tresRes.diffs.length, 0);

    // Packing / offset shift must fail loudly
    const unpackedTres = makeTreasuryLayout('Elis', 900);
    unpackedTres.storage[2].offset = 0;
    unpackedTres.storage[2].slot = '5';
    const packedDiff = compareStorageLayouts(baseTres, unpackedTres);
    assert.equal(packedDiff.pass, false);
    assert.ok(packedDiff.diffs.length >= 1);

    // Variable type shift must fail loudly
    const narrowedFee = makeFeeControllerLayout('Elis', 400);
    narrowedFee.storage[4].type = 't_uint128';
    (narrowedFee.types as Record<string, unknown>)['t_uint128'] = {
      encoding: 'inplace',
      label: 'uint128',
      numberOfBytes: '16'
    };
    const typeDiff = compareStorageLayouts(baseFee, narrowedFee);
    assert.equal(typeDiff.pass, false);
    assert.ok(typeDiff.diffs.some((d) => d.includes('protocolFeeBps')));

    // Empty storage must throw, never report green
    assert.throws(() => normalizeStorageLayout({ storage: [], types: {} }), /empty or missing storage/i);
  });

  it('2. Storage layout CLI script exits nonzero on diffs or missing files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-ci-storage-'));
    try {
      const prePath = path.join(tmpDir, 'pre.json');
      const postPath = path.join(tmpDir, 'post.json');
      fs.writeFileSync(prePath, JSON.stringify(makeTreasuryLayout(LEGACY_PREFIX, 0)), 'utf8');
      fs.writeFileSync(postPath, JSON.stringify(makeTreasuryLayout('Elis', 200)), 'utf8');

      const report = verifyStorageLayoutPairs([
        { name: 'Treasury', baselinePath: prePath, currentPath: postPath }
      ]);
      assert.equal(report.pass, true);

      // Mutate current slot to create divergence and confirm CLI fails with nonzero status
      const broken = makeTreasuryLayout('Elis', 200);
      broken.storage[5].label = 'reentrancyGuardRenamed';
      fs.writeFileSync(postPath, JSON.stringify(broken), 'utf8');

      assert.throws(() => {
        execFileSync(
          process.execPath,
          [
            path.join(REPO_ROOT, 'scripts', 'verify-ci-storage-layout.mjs'),
            '--pair',
            `Treasury,${prePath},${postPath}`
          ],
          { stdio: 'pipe' }
        );
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. Compiled ABI canonical verifier enforces full parameter signatures and rejects wrong contract artifacts', () => {
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-ci-abi-'));
    try {
      writeCompiledOutFixtures(tmpOut);
      const ok = verifyCompiledAbiSuite(tmpOut, DEFAULT_COMPILED_ABI_CHECKS);
      assert.equal(ok.pass, true);
      assert.equal(ok.artifactsChecked, 6);

      // Name-only false-green check: SwapRouter02 7-field exactInputSingle (no deadline) must FAIL 8-field requirement
      const swapRouter02Artifact = path.join(tmpOut, 'ElisV3Router.sol', 'ElisV3Router.json');
      const rawRouter = JSON.parse(fs.readFileSync(swapRouter02Artifact, 'utf8'));
      rawRouter.abi[0].inputs[0].components = rawRouter.abi[0].inputs[0].components.filter(
        (c: { name: string }) => c.name !== 'deadline'
      );
      fs.writeFileSync(swapRouter02Artifact, JSON.stringify(rawRouter), 'utf8');

      assert.throws(
        () => verifyArtifactAbiExpectation(tmpOut, DEFAULT_COMPILED_ABI_CHECKS[0]),
        /Compiled ABI check failed.*0x414bf389/
      );

      // Wrong-artifact check: checking elisV1Call against ElisV1Pair.json (caller) instead of IElisV1Callee.json must FAIL
      assert.throws(
        () =>
          verifyArtifactAbiExpectation(tmpOut, {
            artifactRelPath: 'ElisV1Pair.sol/ElisV1Pair.json',
            description: 'Wrong caller artifact for callback',
            requiredEntries: [
              {
                kind: 'function',
                canonicalSignature: 'elisV1Call(address,uint256,uint256,bytes)',
                expectedSelector: '0xc5c8f955'
              }
            ]
          }),
        /Compiled ABI check failed.*0xc5c8f955/
      );

      // Missing artifact must FAIL
      assert.throws(
        () => verifyCompiledAbiSuite(path.join(tmpOut, 'missing-dir')),
        /Missing compiled Foundry artifact/
      );
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });

  it('4. CI workflow enforces strict failure propagation and removes legacy false-green constructs', () => {
    const ciPath = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
    const ciText = fs.readFileSync(ciPath, 'utf8');

    assert.doesNotMatch(ciText, /continue-on-error:\s*true/, 'type-check:all must fail CI on diagnostics');
    assert.doesNotMatch(ciText, /diff\s+-u[^\n]*\|\|\s*true/, 'storage layout diff must not suppress failures with || true');
    assert.doesNotMatch(ciText, /basename\s+contracts\/evm\/src\/treasury\/\*/, 'must not use broken wildcard basename fallback');
    assert.doesNotMatch(ciText, /hasSelector\(pairAbi,\s*'elisV1Call/, 'must not assert elisV1Call against ElisV1Pair');

    assert.match(ciText, /permissions:\s*\r?\n\s*contents:\s*read/);
    assert.match(ciText, /fetch-depth:\s*0/);
    assert.match(ciText, /e460633/);
    assert.match(ciText, /forge build --sizes --use 0\.8\.24/);
    assert.match(ciText, /verify-ci-storage-layout\.mjs/);
    assert.match(ciText, /verify-ci-abi-selectors\.mjs/);
    assert.match(ciText, /STORAGE_DIR="\/tmp\/ci-reports\/storage-layout"/);
    assert.match(ciText, /storage-layout-comparison\.txt/);
    assert.match(ciText, /name:\s*elixswap-storage-layout-evidence-\$\{\{\s*github\.sha\s*\}\}/);
  });

  it('5. Task 164CN and 164CQ security/closure suites are included in package.json test script without duplicates', () => {
    const pkgPath = path.join(REPO_ROOT, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: { test?: string } };
    const testCmd = pkg.scripts?.test ?? '';
    const tokens = testCmd.split(/\s+/).filter((t) => t.startsWith('tests/'));

    const requiredSuites = [
      'tests/elis_task164cn_security_remediation.test.ts',
      'tests/elis_task164cq_closure.test.ts'
    ];
    for (const suite of requiredSuites) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, suite)), `Missing suite on disk: ${suite}`);
      const count = tokens.filter((t) => t === suite).length;
      assert.equal(count, 1, `Expected ${suite} exactly once in package.json scripts.test, found ${count}`);
    }

    const seen = new Set<string>();
    for (const t of tokens) {
      assert.equal(seen.has(t), false, `Duplicate test entry in package.json scripts.test: ${t}`);
      seen.add(t);
    }
  });
});
