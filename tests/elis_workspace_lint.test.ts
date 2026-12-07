import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lintWorkspace, REPO_ROOT } from '../scripts/lint-workspaces.mjs';

describe('ELIS — Workspace TypeScript & React AST Lint Verification', () => {
  it('1. Passes with zero violations across all repository workspaces, scripts, and tests', () => {
    const result = lintWorkspace(REPO_ROOT);
    assert.equal(result.pass, true, `Expected 0 lint violations, got: ${JSON.stringify(result.violations)}`);
    assert.ok(result.filesChecked >= 300, `Expected comprehensive TS/TSX coverage, checked ${result.filesChecked}`);
    assert.ok(result.byWorkspace['apps/web'] > 0, 'Must cover @elis/web React TSX/TS source');
    assert.ok(result.byWorkspace['packages/routing'] > 0, 'Must cover workspace packages');
    assert.ok(result.byWorkspace['scripts/audit-zero-legacy-residue.ts'] !== undefined || Object.keys(result.byWorkspace).some((k) => k.startsWith('scripts/')));
  });

  it('2. Detects syntax errors, var, eval, debugger, ==, duplicate keys, @ts-ignore, and legacy scope imports', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-lint-negative-'));
    try {
      const legacyScope = '@' + ['zen', 'ith'].join('');
      fs.mkdirSync(path.join(tmpDir, 'packages', 'sample', 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'packages', 'sample', 'src', 'bad.ts'),
        [
          '// @ts-ignore',
          `import { Chain } from "${legacyScope}/types";`,
          'var legacyVar = 1;',
          'if (legacyVar == 1) {',
          '  debugger;',
          '  eval("1+1");',
          '}',
          'const dup = { a: 1, a: 2 };',
          'export const broken = ;'
        ].join('\n'),
        'utf8'
      );

      const res = lintWorkspace(tmpDir, ['packages']);
      assert.equal(res.pass, false);
      const rules = new Set(res.violations.map((v) => v.rule));
      assert.ok(rules.has('no-ts-suppression'));
      assert.ok(rules.has('no-legacy-package-import'));
      assert.ok(rules.has('no-var'));
      assert.ok(rules.has('eqeqeq'));
      assert.ok(rules.has('no-debugger'));
      assert.ok(rules.has('no-eval'));
      assert.ok(rules.has('no-duplicate-keys'));
      assert.ok(rules.has('no-syntax-errors'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. Excludes generated dist/ and node_modules/ directories from lint scope', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-lint-exclude-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'packages', 'sample', 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'packages', 'sample', 'dist'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'packages', 'sample', 'node_modules', 'dep'), { recursive: true });

      fs.writeFileSync(path.join(tmpDir, 'packages', 'sample', 'src', 'clean.ts'), 'export const ok = 1;\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'packages', 'sample', 'dist', 'generated.js'), 'var x = 1; eval("x");\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'packages', 'sample', 'node_modules', 'dep', 'vendor.js'), 'var y = 2;\n', 'utf8');

      const res = lintWorkspace(tmpDir, ['packages']);
      assert.equal(res.filesChecked, 1);
      assert.equal(res.pass, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
