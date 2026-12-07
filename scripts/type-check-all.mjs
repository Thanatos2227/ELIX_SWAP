import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

function normalizeRelPath(rootDir, filePath) {
  return path.relative(rootDir, filePath).replace(/\\/g, '/');
}

function summarizeDiagnosticsByScope(rootDir, diagnostics) {
  const byScope = {
    apps: { total: 0, unused: 0, typeErrors: 0 },
    packages: { total: 0, unused: 0, typeErrors: 0 },
    scripts: { total: 0, unused: 0, typeErrors: 0 },
    tests: { total: 0, unused: 0, typeErrors: 0 },
    other: { total: 0, unused: 0, typeErrors: 0 }
  };

  const samples = [];
  for (const diag of diagnostics) {
    const isUnused = diag.code === 6133 || diag.code === 6196;
    let relPath = 'other';
    let lineNum = 0;
    if (diag.file) {
      relPath = normalizeRelPath(rootDir, diag.file.fileName);
      if (typeof diag.start === 'number') {
        lineNum = diag.file.getLineAndCharacterOfPosition(diag.start).line + 1;
      }
    }

    let bucket = byScope.other;
    if (relPath.startsWith('apps/')) bucket = byScope.apps;
    else if (relPath.startsWith('packages/')) bucket = byScope.packages;
    else if (relPath.startsWith('scripts/')) bucket = byScope.scripts;
    else if (relPath.startsWith('tests/')) bucket = byScope.tests;

    bucket.total++;
    if (isUnused) bucket.unused++;
    else bucket.typeErrors++;

    if (samples.length < 25) {
      const msg = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
      samples.push(`${relPath}(${lineNum}): TS${diag.code}: ${msg}`);
    }
  }

  return { byScope, samples };
}

export function runScriptsAndTestsTypeCheck(rootDir = REPO_ROOT, options = {}) {
  const configName = options.configFile || 'tsconfig.scripts-tests.json';
  const configPath = path.resolve(rootDir, configName);
  const readRes = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readRes.error) {
    throw new Error(`Failed to read ${configName}: ${ts.flattenDiagnosticMessageText(readRes.error.messageText, '\n')}`);
  }

  const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, rootDir, undefined, configPath);
  if (parsed.errors.length > 0) {
    const msgs = parsed.errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('; ');
    throw new Error(`Invalid tsconfig ${configName}: ${msgs}`);
  }

  const rootNames = options.files && options.files.length > 0
    ? options.files.map((f) => path.resolve(rootDir, f))
    : parsed.fileNames;

  const program = ts.createProgram({
    rootNames,
    options: parsed.options
  });

  const allDiagnostics = ts.getPreEmitDiagnostics(program);
  const relevantDiagnostics = options.filterToRootFiles === false
    ? allDiagnostics
    : allDiagnostics.filter((diag) => {
        if (!diag.file) return true;
        const rel = normalizeRelPath(rootDir, diag.file.fileName);
        return rel.startsWith('scripts/') || rel.startsWith('tests/');
      });

  const { byScope, samples } = summarizeDiagnosticsByScope(rootDir, relevantDiagnostics);
  return {
    configPath,
    filesChecked: rootNames.length,
    totalDiagnostics: relevantDiagnostics.length,
    byScope,
    samples,
    pass: relevantDiagnostics.length === 0
  };
}

export function runWorkspaceTypeChecks(rootDir = REPO_ROOT) {
  const pkgJsonPath = path.resolve(rootDir, 'package.json');
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['run', 'type-check', '--workspaces', '--if-present'], {
    cwd: rootDir,
    encoding: 'utf8',
    shell: process.platform === 'win32'
  });

  return {
    command: 'npm run type-check --workspaces --if-present',
    workspacesConfig: pkgJson.workspaces || [],
    exitCode: typeof res.status === 'number' ? res.status : 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    pass: res.status === 0
  };
}

export function runFullTypeCheck(rootDir = REPO_ROOT, options = {}) {
  const workspaceResult = options.skipWorkspaces
    ? { command: 'skipped', workspacesConfig: [], exitCode: 0, stdout: '', stderr: '', pass: true }
    : runWorkspaceTypeChecks(rootDir);

  const scriptsTestsResult = runScriptsAndTestsTypeCheck(rootDir, {
    configFile: options.configFile,
    files: options.files
  });

  return {
    workspaceResult,
    scriptsTestsResult,
    pass: workspaceResult.pass && scriptsTestsResult.pass
  };
}

function main() {
  const args = process.argv.slice(2);
  let skipWorkspaces = false;
  let files = undefined;
  for (const arg of args) {
    if (arg === '--scripts-tests-only') {
      skipWorkspaces = true;
    } else if (arg.startsWith('--files=')) {
      files = arg.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean);
    }
  }

  console.log('================================================================================');
  console.log('   ELIXSWAP — FULL REPOSITORY TYPESCRIPT VERIFICATION (ALL WORKSPACES + SCRIPTS + TESTS)');
  console.log('================================================================================');

  const result = runFullTypeCheck(REPO_ROOT, { skipWorkspaces, files });

  if (!skipWorkspaces) {
    console.log(`[1/2] Workspace Type-Check (packages/* + apps/*): ${result.workspaceResult.pass ? 'PASS' : 'FAIL'} (exit ${result.workspaceResult.exitCode})`);
  }
  const st = result.scriptsTestsResult;
  console.log(`[2/2] Root Scripts & Tests (tsconfig.scripts-tests.json): ${st.pass ? 'PASS' : 'FAIL'} (${st.filesChecked} files checked, ${st.totalDiagnostics} diagnostics)`);
  console.log(`  - scripts/: ${st.byScope.scripts.total} total (${st.byScope.scripts.typeErrors} type errors, ${st.byScope.scripts.unused} unused locals/imports)`);
  console.log(`  - tests/:   ${st.byScope.tests.total} total (${st.byScope.tests.typeErrors} type errors, ${st.byScope.tests.unused} unused locals/imports)`);

  if (st.samples.length > 0) {
    console.log('\nSample diagnostics (first 25):');
    for (const sample of st.samples) {
      console.log(`  * ${sample}`);
    }
  }

  console.log('================================================================================');
  console.log(`OVERALL RESULT: ${result.pass ? 'PASS' : 'FAIL'}`);
  process.exit(result.pass ? 0 : 2);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
