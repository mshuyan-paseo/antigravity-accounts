import ts from 'typescript';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';

/**
 * Authoritative AST import-boundary gate (fix-r6 COMMON-R6 §1).
 *
 * Mirrors Paseo 0.20.3's real install build boundary (plugins/compiler-build.js:168-175,324-333):
 * - Client-reachable code must never import Node builtins at runtime (type-only is fine).
 * - Every non-relative, non-builtin package import must be exempt by the host whitelist or be
 *   explicitly declared in package.json (dependencies/devDependencies/peerDependencies/
 *   optionalDependencies). `@getpaseo/client` is NOT host-exempt: even `import type` fails
 *   unless declared (the v0.4.2 cross-host install failure root cause).
 *
 * Parsing uses the TypeScript AST (never regex comment stripping), so TSX apostrophes
 * (`it's` / `don't`), comments and string literals containing fake imports cannot false-positive.
 */

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = resolve(dirname(SCRIPT_PATH), '..');

// Host externals exempt for both runtime and type-only imports.
const ALWAYS_EXEMPT = new Set([
  '@getpaseo/plugin', 'zod', 'react', 'react-native', '@tanstack/react-query', '@types/node',
]);
// Host externals exempt only when the import is type-only.
const TYPE_ONLY_EXEMPT = new Set(['@getpaseo/protocol']);

function packageName(specifier) {
  const segments = specifier.split('/');
  return specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
}

function scriptKindFor(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (file.endsWith('.ts') || file.endsWith('.mts') || file.endsWith('.cts')) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/** Collect every import/re-export/dynamic-import/require/import-type with its type-only flag. */
function collectImports(file, src) {
  const sourceFile = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const imports = [];
  const record = (specifier, isTypeOnly) => { imports.push({ specifier, isTypeOnly }); };
  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      let isTypeOnly = Boolean(clause?.isTypeOnly);
      if (!isTypeOnly && clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        const elements = clause.namedBindings.elements;
        isTypeOnly = elements.length > 0 && elements.every((element) => element.isTypeOnly);
      }
      record(node.moduleSpecifier.text, isTypeOnly);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text, Boolean(node.isTypeOnly));
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        record(node.arguments[0].text, false);
      }
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)) {
        record(argument.literal.text, true);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return imports;
}

function resolveRelative(specifier, fromFile) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`,
    join(base, 'index.ts'), join(base, 'index.tsx'),
  ];
  // TypeScript ESM commonly writes `./x.js` for `./x.ts`.
  const stripped = base.replace(/\.(js|mjs)$/, '');
  if (stripped !== base) candidates.push(`${stripped}.ts`, `${stripped}.tsx`);
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function isLocalSpecifier(specifier) {
  return specifier.startsWith('.') || specifier.startsWith('/');
}

export function checkImportBoundary(root = DEFAULT_ROOT) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  const entries = {
    server: ['index.server.ts', 'index.server.tsx'].map((f) => join(root, f)).filter((f) => existsSync(f)),
    client: ['index.client.ts', 'index.client.tsx'].map((f) => join(root, f)).filter((f) => existsSync(f)),
  };
  const violations = [];
  const seenViolation = new Set();
  const addViolation = (violation) => {
    const key = `${violation.file}|${violation.specifier}|${violation.reason}`;
    if (seenViolation.has(key)) return;
    seenViolation.add(key);
    violations.push(violation);
  };

  // Reachability graph per side, following only local relative imports.
  function reach(entryFiles, side) {
    const scanned = new Map();
    const queue = [...entryFiles];
    const visited = new Set();
    while (queue.length) {
      const file = resolve(queue.shift());
      if (visited.has(file)) continue;
      visited.add(file);
      if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
      let src;
      try { src = readFileSync(file, 'utf8'); } catch { continue; }
      const imports = collectImports(file, src);
      scanned.set(file, imports);
      for (const { specifier } of imports) {
        if (!isLocalSpecifier(specifier)) continue;
        const dependency = resolveRelative(specifier, file);
        if (dependency) queue.push(dependency);
        else addViolation({ file, specifier, package: specifier, side, reason: 'unresolved local import (the real install build would fail to resolve it)' });
      }
    }
    return scanned;
  }

  const serverScanned = reach(entries.server, 'server');
  const clientScanned = reach(entries.client, 'client');

  if (entries.server.length === 0 && entries.client.length === 0) {
    addViolation({ file: root, specifier: '-', package: '-', side: 'entry', reason: 'no index.server.* or index.client.* entry found' });
  }

  for (const [side, scanned] of [['server', serverScanned], ['client', clientScanned]]) {
    for (const [file, imports] of scanned) {
      for (const { specifier, isTypeOnly } of imports) {
        if (isLocalSpecifier(specifier)) continue;
        if (specifier.startsWith('node:') || isBuiltin(specifier)) {
          if (side === 'client' && !isTypeOnly) {
            addViolation({ file, specifier, package: packageName(specifier), side, reason: 'client-reachable code must not import Node builtins at runtime' });
          }
          continue;
        }
        const name = packageName(specifier);
        if (ALWAYS_EXEMPT.has(name)) continue;
        if (TYPE_ONLY_EXEMPT.has(name) && isTypeOnly) continue;
        if (declared.has(name)) continue;
        addViolation({
          file, specifier, package: name, side,
          reason: `package "${name}" is not declared in package.json (dependencies/devDependencies/peerDependencies/optionalDependencies) and is not host-exempt`,
        });
      }
    }
  }

  const scannedUnion = new Set([...serverScanned.keys(), ...clientScanned.keys()]);
  return {
    declared: [...declared],
    entries,
    scannedServer: [...serverScanned.keys()],
    scannedClient: [...clientScanned.keys()],
    scanned: [...scannedUnion],
    violations,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  const result = checkImportBoundary();
  if (result.violations.length) {
    console.error('Import boundary check FAILED: imports reachable from plugin entries violate the Paseo install boundary.');
    for (const v of result.violations) {
      console.error(`  [${v.side}] ${v.file}: imports "${v.specifier}" (package "${v.package}") — ${v.reason}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`Import boundary check passed: ${result.scanned.length} source files reachable from entries; all package imports declared.`);
  }
}
