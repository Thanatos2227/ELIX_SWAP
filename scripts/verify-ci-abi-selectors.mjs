import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ethers } from 'ethers';

export const DEFAULT_COMPILED_ABI_CHECKS = [
  {
    artifactRelPath: 'ElisV3Router.sol/ElisV3Router.json',
    description: 'ElisV3Router compiled artifact',
    requiredEntries: [
      {
        kind: 'function',
        canonicalSignature: 'exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))',
        expectedSelector: '0x414bf389'
      },
      {
        kind: 'function',
        canonicalSignature: 'multicall(bytes[])',
        expectedSelector: '0xac9650d8'
      },
      {
        kind: 'function',
        canonicalSignature: 'unwrapWETH9(uint256,address)',
        expectedSelector: '0x49404b7c'
      },
      {
        kind: 'function',
        canonicalSignature: 'refundETH()',
        expectedSelector: '0x12210e8a'
      },
      {
        kind: 'function',
        canonicalSignature: 'elisV3SwapCallback(int256,int256,bytes)',
        expectedSelector: '0x06afff29'
      },
      {
        kind: 'error',
        canonicalSignature: 'V3TooLittleReceived()',
        expectedSelector: '0x39d35496'
      }
    ],
    forbiddenSelectors: [
      '0x04e45aaf', // Uniswap SwapRouter02 7-field exactInputSingle (without deadline)
      '0xfa461e33'  // Legacy/Uniswap uniswapV3SwapCallback
    ]
  },
  {
    artifactRelPath: 'ElisV3Pool.sol/IElisV3SwapCallback.json',
    description: 'ElisV3Pool swap callback caller interface',
    requiredEntries: [
      {
        kind: 'function',
        canonicalSignature: 'elisV3SwapCallback(int256,int256,bytes)',
        expectedSelector: '0x06afff29'
      }
    ],
    forbiddenSelectors: ['0xfa461e33']
  },
  {
    artifactRelPath: 'ElisV3PositionManager.sol/ElisV3PositionManager.json',
    description: 'ElisV3PositionManager compiled artifact',
    requiredEntries: [
      {
        kind: 'function',
        canonicalSignature: 'elisV3MintCallback(uint256,uint256,bytes)',
        expectedSelector: '0xb27f2d94'
      }
    ],
    forbiddenSelectors: ['0xd3487997']
  },
  {
    artifactRelPath: 'ElisV3Pool.sol/IElisV3MintCallback.json',
    description: 'ElisV3Pool mint callback caller interface',
    requiredEntries: [
      {
        kind: 'function',
        canonicalSignature: 'elisV3MintCallback(uint256,uint256,bytes)',
        expectedSelector: '0xb27f2d94'
      }
    ],
    forbiddenSelectors: ['0xd3487997']
  },
  {
    artifactRelPath: 'ElisV1Pair.sol/IElisV1Callee.json',
    description: 'ElisV1Pair flash callback callee interface (receiver ABI)',
    requiredEntries: [
      {
        kind: 'function',
        canonicalSignature: 'elisV1Call(address,uint256,uint256,bytes)',
        expectedSelector: '0xc5c8f955'
      }
    ],
    forbiddenSelectors: ['0x10d1e85c']
  },
  {
    artifactRelPath: 'ElisV1Pair.sol/ElisV1Pair.json',
    description: 'ElisV1Pair caller artifact (exposes swap, must not falsely claim callee entrypoint)',
    requiredEntries: [
      {
        kind: 'function',
        canonicalSignature: 'swap(uint256,uint256,address,bytes)',
        expectedSelector: '0x022c0d9f'
      }
    ],
    forbiddenSelectors: [
      '0xc5c8f955', // elisV1Call belongs on IElisV1Callee receiver, not ElisV1Pair caller
      '0x10d1e85c'
    ]
  }
];

export function loadCompiledArtifactAbi(outDir, artifactRelPath) {
  const fullPath = path.resolve(outDir, artifactRelPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Missing compiled Foundry artifact: ${fullPath}`);
  }
  const raw = fs.readFileSync(fullPath, 'utf8').trim();
  if (raw.length === 0) {
    throw new Error(`Empty compiled Foundry artifact: ${fullPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed JSON in compiled artifact ${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed.abi) || parsed.abi.length === 0) {
    throw new Error(`Compiled artifact ${fullPath} has missing or empty abi array`);
  }
  return { fullPath, abi: parsed.abi };
}

export function verifyArtifactAbiExpectation(outDir, check) {
  const { fullPath, abi } = loadCompiledArtifactAbi(outDir, check.artifactRelPath);
  const iface = new ethers.Interface(abi);

  const compiledFragments = iface.fragments.filter(
    (frag) => frag.type === 'function' || frag.type === 'error'
  );

  const verifiedEntries = [];
  for (const entry of check.requiredEntries) {
    const expectedFromCanonical = ethers.id(entry.canonicalSignature).slice(0, 10);
    if (expectedFromCanonical !== entry.expectedSelector) {
      throw new Error(
        `Specification mismatch for '${entry.canonicalSignature}': keccak256=${expectedFromCanonical}, expected=${entry.expectedSelector}`
      );
    }

    const matchingByTypeAndName = compiledFragments.filter(
      (frag) => frag.type === entry.kind && frag.name === entry.canonicalSignature.split('(')[0]
    );
    const exactMatch = matchingByTypeAndName.find(
      (frag) =>
        frag.format('sighash') === entry.canonicalSignature &&
        frag.selector === entry.expectedSelector
    );

    if (!exactMatch) {
      const foundSigs = matchingByTypeAndName.map(
        (frag) => `${frag.format('sighash')} [${frag.selector}]`
      );
      throw new Error(
        `Compiled ABI check failed for ${check.artifactRelPath} (${fullPath}): expected ${entry.kind} '${entry.canonicalSignature}' (${entry.expectedSelector}); found=[${foundSigs.join(', ') || 'none'}]`
      );
    }

    verifiedEntries.push({
      kind: entry.kind,
      canonicalSignature: entry.canonicalSignature,
      selector: exactMatch.selector
    });
  }

  for (const forbidden of check.forbiddenSelectors || []) {
    const hit = compiledFragments.find((frag) => frag.selector === forbidden);
    if (hit) {
      throw new Error(
        `Forbidden selector ${forbidden} (${hit.format('sighash')}) unexpectedly exposed on ${check.artifactRelPath}`
      );
    }
  }

  return {
    artifactRelPath: check.artifactRelPath,
    description: check.description,
    verifiedCount: verifiedEntries.length,
    verifiedEntries
  };
}

export function verifyCompiledAbiSuite(outDir, checks = DEFAULT_COMPILED_ABI_CHECKS) {
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new Error('No ABI verification checks configured');
  }
  const results = [];
  for (const check of checks) {
    results.push(verifyArtifactAbiExpectation(outDir, check));
  }
  return {
    pass: true,
    artifactsChecked: results.length,
    entriesVerified: results.reduce((acc, item) => acc + item.verifiedCount, 0),
    results
  };
}

function parseOutDirArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out-dir') {
      const val = argv[++i];
      if (!val) {
        throw new Error('--out-dir requires a directory path');
      }
      return val;
    }
  }
  return path.resolve(process.cwd(), 'contracts', 'evm', 'out');
}

function main() {
  try {
    const outDir = parseOutDirArg(process.argv.slice(2));
    const report = verifyCompiledAbiSuite(outDir);
    console.log(
      `PASS: Verified ${report.entriesVerified} canonical ABI selectors across ${report.artifactsChecked} compiled Foundry artifacts in ${outDir}`
    );
  } catch (err) {
    console.error(`COMPILED ABI VERIFICATION FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
