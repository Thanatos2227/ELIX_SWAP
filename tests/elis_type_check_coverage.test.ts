import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT, runScriptsAndTestsTypeCheck } from '../scripts/type-check-all.mjs';

describe('ELIS — Full TypeScript Verification Coverage Suite', () => {
  it('1. tsconfig.scripts-tests.json and package.json configure non-conflicting full-repo scripts/tests coverage', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['type-check:scripts-tests'], 'tsc --noEmit -p tsconfig.scripts-tests.json');
    assert.equal(pkg.scripts['type-check:all'], 'node scripts/type-check-all.mjs');

    const rootTs = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tsconfig.scripts-tests.json'), 'utf8'));
    const baseTs = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tsconfig.base.json'), 'utf8'));

    assert.equal(rootTs.extends, './tsconfig.base.json');
    assert.equal(rootTs.compilerOptions.noEmit, true);
    assert.equal(baseTs.compilerOptions.strict, true);
    assert.equal(baseTs.compilerOptions.noUnusedLocals, true);
    assert.equal(baseTs.compilerOptions.noUnusedParameters, true);

    assert.ok(rootTs.include.includes('scripts/**/*.ts'));
    assert.ok(rootTs.include.includes('tests/**/*.ts'));
    assert.ok(rootTs.exclude.includes('apps/**'));
    assert.ok(rootTs.exclude.includes('packages/**'));
    assert.ok(rootTs.exclude.includes('contracts/**'));
  });

  it('2. Detects real type defects in scripts/ without false passes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-tc-negative-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });

      fs.writeFileSync(
        path.join(tmpDir, 'tsconfig.base.json'),
        fs.readFileSync(path.join(REPO_ROOT, 'tsconfig.base.json'), 'utf8'),
        'utf8'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'tsconfig.scripts-tests.json'),
        JSON.stringify({
          extends: './tsconfig.base.json',
          compilerOptions: { noEmit: true, declaration: false, declarationMap: false, sourceMap: false },
          include: ['scripts/**/*.ts', 'tests/**/*.ts']
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'scripts', 'bad_script.ts'),
        'export const count: number = "not-a-number";\n',
        'utf8'
      );

      const res = runScriptsAndTestsTypeCheck(tmpDir, { filterToRootFiles: false });
      assert.equal(res.pass, false);
      assert.ok(res.byScope.scripts.typeErrors >= 1, 'Must flag real TS type mismatch in scripts/');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. New and remediated Task 77-79 script and test modules have zero type errors', () => {
    const res = runScriptsAndTestsTypeCheck(REPO_ROOT, {
      files: [
        'tests/elis_crosschain_router.test.ts',
        'tests/elis_callback_selector_compatibility.test.ts',
        'tests/elis_type_check_coverage.test.ts',
        'tests/elis_controlled_testnet_rpc_lifecycle.test.ts',
        'tests/elis_crosschain_production.test.ts'
      ]
    });

    assert.equal(
      res.byScope.scripts.typeErrors,
      0,
      `Expected 0 non-TS6133 type errors in remediated scripts, got: ${res.samples.join(' | ')}`
    );
    assert.equal(
      res.byScope.tests.typeErrors,
      0,
      `Expected 0 non-TS6133 type errors in remediated tests, got: ${res.samples.join(' | ')}`
    );

    const newFileDiags = res.samples.filter(
      (s) =>
        s.startsWith('tests/elis_crosschain_router.test.ts(') ||
        s.startsWith('tests/elis_callback_selector_compatibility.test.ts(') ||
        s.startsWith('tests/elis_type_check_coverage.test.ts(') ||
        s.startsWith('tests/elis_controlled_testnet_rpc_lifecycle.test.ts(')
    );
    assert.deepEqual(newFileDiags, [], `Expected 0 diagnostics in new/clean tests, got: ${newFileDiags.join(' | ')}`);
  });
});
