import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_LINT_TARGETS = ['packages', 'apps', 'scripts', 'tests'];

export const EXCLUDED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.turbo',
  'out',
  'coverage',
  'generated',
  'scratch',
  'temp_test_dbs',
  'lib',
  'cache'
]);

const LINT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const LEGACY_WORKSPACE_PREFIX = '@' + ['zen', 'ith/'].join('');

function getScriptKind(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.jsx':
      return ts.ScriptKind.JSX;
    case '.js':
    case '.mjs':
    case '.cjs':
      return ts.ScriptKind.JS;
    default:
      return ts.ScriptKind.TS;
  }
}

function collectFiles(rootDir, targetRelPaths) {
  const files = [];
  for (const relTarget of targetRelPaths) {
    const absTarget = path.resolve(rootDir, relTarget);
    if (!fs.existsSync(absTarget)) {
      continue;
    }
    const stack = [absTarget];
    while (stack.length > 0) {
      const current = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!EXCLUDED_DIR_NAMES.has(entry.name)) {
            stack.push(fullPath);
          }
          continue;
        }
        const lower = entry.name.toLowerCase();
        if (lower.endsWith('.d.ts')) {
          continue;
        }
        if (LINT_EXTENSIONS.has(path.extname(lower))) {
          files.push(fullPath);
        }
      }
    }
  }
  files.sort();
  return files;
}

function addViolation(violations, filePath, sourceFile, pos, rule, message) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
  violations.push({
    filePath,
    line: line + 1,
    column: character + 1,
    rule,
    message
  });
}

function lintSourceFile(relPath, content) {
  const violations = [];
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(relPath)
  );

  for (const diag of sourceFile.parseDiagnostics || []) {
    const pos = typeof diag.start === 'number' ? diag.start : 0;
    addViolation(
      violations,
      relPath,
      sourceFile,
      pos,
      'no-syntax-errors',
      ts.flattenDiagnosticMessageText(diag.messageText, ' ')
    );
  }

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, content);
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const commentText = scanner.getTokenText();
      if (/@ts-(nocheck|ignore)\b/.test(commentText)) {
        addViolation(
          violations,
          relPath,
          sourceFile,
          scanner.getTokenPos(),
          'no-ts-suppression',
          'Disallowed TypeScript suppression directive (@ts-ignore / @ts-nocheck).'
        );
      }
    }
    token = scanner.scan();
  }

  function visit(node) {
    if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) === 0
    ) {
      addViolation(
        violations,
        relPath,
        sourceFile,
        node.getStart(sourceFile),
        'no-var',
        'Unexpected "var" declaration; use "const" or "let".'
      );
    }

    if (ts.isDebuggerStatement(node)) {
      addViolation(
        violations,
        relPath,
        sourceFile,
        node.getStart(sourceFile),
        'no-debugger',
        'Unexpected "debugger" statement.'
      );
    }

    if (ts.isWithStatement(node)) {
      addViolation(
        violations,
        relPath,
        sourceFile,
        node.getStart(sourceFile),
        'no-with',
        'Unexpected "with" statement.'
      );
    }

    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'eval') {
        addViolation(
          violations,
          relPath,
          sourceFile,
          node.getStart(sourceFile),
          'no-eval',
          'Disallowed eval() invocation.'
        );
      }
      if (
        ts.isIdentifier(node.expression) &&
        (node.expression.text === 'setTimeout' || node.expression.text === 'setInterval') &&
        node.arguments.length > 0 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        addViolation(
          violations,
          relPath,
          sourceFile,
          node.arguments[0].getStart(sourceFile),
          'no-eval',
          `Disallowed string evaluation in ${node.expression.text}().`
        );
      }
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length === 1 &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        node.arguments[0].text.startsWith(LEGACY_WORKSPACE_PREFIX)
      ) {
        addViolation(
          violations,
          relPath,
          sourceFile,
          node.arguments[0].getStart(sourceFile),
          'no-legacy-package-import',
          `Disallowed legacy package import "${node.arguments[0].text}".`
        );
      }
    }

    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Function'
    ) {
      addViolation(
        violations,
        relPath,
        sourceFile,
        node.getStart(sourceFile),
        'no-eval',
        'Disallowed dynamic Function() constructor.'
      );
    }

    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
    ) {
      const isNullish =
        node.left.kind === ts.SyntaxKind.NullKeyword ||
        node.right.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isIdentifier(node.left) && node.left.text === 'undefined') ||
        (ts.isIdentifier(node.right) && node.right.text === 'undefined');
      if (!isNullish) {
        addViolation(
          violations,
          relPath,
          sourceFile,
          node.operatorToken.getStart(sourceFile),
          'eqeqeq',
          'Use strict equality (=== / !==) instead of loose equality.'
        );
      }
    }

    if (ts.isObjectLiteralExpression(node)) {
      const seenKeys = new Set();
      for (const prop of node.properties) {
        if (
          (ts.isPropertyAssignment(prop) ||
            ts.isShorthandPropertyAssignment(prop) ||
            ts.isMethodDeclaration(prop)) &&
          prop.name &&
          (ts.isIdentifier(prop.name) ||
            ts.isStringLiteral(prop.name) ||
            ts.isNumericLiteral(prop.name))
        ) {
          const key = prop.name.text;
          if (seenKeys.has(key)) {
            addViolation(
              violations,
              relPath,
              sourceFile,
              prop.name.getStart(sourceFile),
              'no-duplicate-keys',
              `Duplicate object property key "${key}".`
            );
          }
          seenKeys.add(key);
        }
      }
    }

    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      node.moduleSpecifier.text.startsWith(LEGACY_WORKSPACE_PREFIX)
    ) {
      addViolation(
        violations,
        relPath,
        sourceFile,
        node.moduleSpecifier.getStart(sourceFile),
        'no-legacy-package-import',
        `Disallowed legacy workspace import "${node.moduleSpecifier.text}".`
      );
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

export function lintWorkspace(rootDir = REPO_ROOT, targets = DEFAULT_LINT_TARGETS) {
  const files = collectFiles(rootDir, targets);
  const violations = [];
  const byWorkspace = {};

  for (const absPath of files) {
    const relPath = path.relative(rootDir, absPath).replace(/\\/g, '/');
    const bucket = relPath.split('/').slice(0, 2).join('/');
    byWorkspace[bucket] = (byWorkspace[bucket] || 0) + 1;
    const content = fs.readFileSync(absPath, 'utf8');
    violations.push(...lintSourceFile(relPath, content));
  }

  return {
    rootDir,
    targets,
    filesChecked: files.length,
    byWorkspace,
    violations,
    pass: violations.length === 0
  };
}

function main() {
  const args = process.argv.slice(2);
  const targets = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir' && args[i + 1]) {
      targets.push(args[++i]);
    }
  }
  const effectiveTargets = targets.length > 0 ? targets : DEFAULT_LINT_TARGETS;
  const result = lintWorkspace(REPO_ROOT, effectiveTargets);

  console.log('================================================================================');
  console.log('   ELIXSWAP — WORKSPACE TYPESCRIPT & REACT AST LINT');
  console.log('================================================================================');
  console.log(`Targets:       ${result.targets.join(', ')}`);
  console.log(`Files Checked: ${result.filesChecked}`);
  for (const [scope, count] of Object.entries(result.byWorkspace).sort()) {
    console.log(`  - ${scope}: ${count} file(s)`);
  }
  console.log(`Violations:    ${result.violations.length}`);

  if (!result.pass) {
    console.error('\n❌ LINT VIOLATIONS DETECTED:');
    for (const v of result.violations) {
      console.error(`  ${v.filePath}:${v.line}:${v.column} [${v.rule}] ${v.message}`);
    }
    process.exit(1);
  }

  console.log('✅ WORKSPACE LINT PASSED (0 violations)');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
