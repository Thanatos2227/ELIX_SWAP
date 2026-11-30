import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runZeroResidueAudit } from '../scripts/audit-zero-legacy-residue';

const LEGACY_WORD = ['z', 'e', 'n', 'i', 't', 'h'].join('');

function withTempGitRepo(fn: (repoDir: string) => void) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'elis-legacy-audit-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(tmpDir, '.gitignore'),
      '*.md\n!/README.md\ndocs/\n',
      'utf8'
    );
    fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe('ELIS — Zero Legacy Residue Scanner Scope Regression Suite', () => {
  it('1. Detects legacy identifier in a tracked source file', () => {
    withTempGitRepo((repo) => {
      fs.mkdirSync(path.join(repo, 'packages', 'core'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'packages', 'core', 'service.ts'),
        `export const brand = '${LEGACY_WORD}';\n`,
        'utf8'
      );
      execFileSync('git', ['add', '.gitignore', 'packages/core/service.ts'], { cwd: repo, stdio: 'ignore' });

      const report = runZeroResidueAudit(repo);
      assert.equal(report.pass, false);
      assert.ok(report.contentFindings.some((f) => f.filePath === 'packages/core/service.ts'));
    });
  });

  it('2. Detects legacy identifier in a tracked test file', () => {
    withTempGitRepo((repo) => {
      fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'tests', 'sample.test.ts'),
        `const oldRef = '${LEGACY_WORD}_router';\n`,
        'utf8'
      );
      execFileSync('git', ['add', '.gitignore', 'tests/sample.test.ts'], { cwd: repo, stdio: 'ignore' });

      const report = runZeroResidueAudit(repo);
      assert.equal(report.pass, false);
      assert.ok(report.contentFindings.some((f) => f.filePath === 'tests/sample.test.ts'));
    });
  });

  it('3. Skips gitignored generated Markdown review reports and reports them in skippedIgnoredFiles', () => {
    withTempGitRepo((repo) => {
      fs.mkdirSync(path.join(repo, 'packages', 'core'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
      fs.writeFileSync(
        path.join(repo, 'packages', 'core', 'clean.ts'),
        'export const brand = "ElixSwap";\n',
        'utf8'
      );
      fs.writeFileSync(
        path.join(repo, 'README.md'),
        '# ElixSwap\nClean tracked documentation.\n',
        'utf8'
      );
      execFileSync('git', ['add', '.gitignore', 'packages/core/clean.ts', 'README.md'], { cwd: repo, stdio: 'ignore' });

      // Write gitignored Markdown reports containing historical legacy references
      fs.writeFileSync(
        path.join(repo, 'ELIXSWAP_TASK_69_PRECOMMIT_REVIEW.md'),
        `Historical workspace path E:/APEX/${LEGACY_WORD.toUpperCase()}\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(repo, 'docs', 'INTERNAL_NOTES.md'),
        `Historical identifier: ${LEGACY_WORD}V1Call\n`,
        'utf8'
      );

      const report = runZeroResidueAudit(repo);
      assert.equal(report.pass, true, `Expected clean audit when only gitignored reports cite legacy word, got ${JSON.stringify(report.contentFindings)}`);
      assert.equal(report.totalFindings, 0);
      assert.ok(report.skippedIgnoredFiles.includes('ELIXSWAP_TASK_69_PRECOMMIT_REVIEW.md'));
      assert.ok(report.skippedIgnoredFiles.includes('docs/INTERNAL_NOTES.md'));
    });
  });

  it('4. Still detects legacy identifier in a tracked documentation file (README.md)', () => {
    withTempGitRepo((repo) => {
      fs.writeFileSync(
        path.join(repo, 'README.md'),
        `# ${LEGACY_WORD.toUpperCase()} Docs\n`,
        'utf8'
      );
      execFileSync('git', ['add', '.gitignore', 'README.md'], { cwd: repo, stdio: 'ignore' });

      const report = runZeroResidueAudit(repo);
      assert.equal(report.pass, false);
      assert.ok(report.contentFindings.some((f) => f.filePath === 'README.md'));
    });
  });
});
