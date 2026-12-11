// COMMON-R6 §1.3: AST import-boundary gate coverage.
// ① real plugin sources pass; ② TSX apostrophes / comment & string fake imports never false-positive;
// ③ undeclared `import type ... from "@getpaseo/client"` is caught; ④ client-reachable runtime
// `node:fs` is caught. Extra cases pin the host whitelist and server-side builtin allowance.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkImportBoundary } from "../scripts/check-import-boundary.mjs";

function fixture(t, files, pkg = {}) {
  const root = mkdtempSync(join(tmpdir(), "import-boundary-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "boundary-fixture", version: "0.0.0",
    devDependencies: { "@getpaseo/plugin": "0.20.3", typescript: "^5.9.3" },
    ...pkg,
  }, null, 2));
  for (const [file, content] of Object.entries(files)) {
    const abs = join(root, file);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

test("① the real plugin sources pass the AST boundary gate with zero violations", () => {
  const result = checkImportBoundary();
  assert.deepEqual(result.violations, [], JSON.stringify(result.violations, null, 2));
  assert.ok(result.scannedServer.some((f) => f.endsWith("index.server.ts")));
  assert.ok(result.scannedClient.some((f) => f.endsWith("accounts-screen.tsx")));
  assert.ok(result.scannedServer.some((f) => f.endsWith("paseo-client.ts")), "server graph reaches the managed backend client");
  assert.ok(result.scannedClient.some((f) => f.endsWith("view-state.ts")));
});

test("② TSX apostrophes and fake imports inside comments/strings produce no false positives", (t) => {
  const root = fixture(t, {
    "index.client.tsx": [
      'import { useState } from "react";',
      '// import fs from "node:fs";',
      '// import evil from "totally-undeclared";',
      '/* require("node:fs"); import("also-undeclared"); */',
      'const note = "import x from \'string-undeclared\'";',
      "const template = `require('template-undeclared')`;",
      "export default function Screen() {",
      "  const [value] = useState(0);",
      "  return <View>{`it's fine ${value}, don't panic — ${note} ${template}`}</View>;",
      "}",
    ].join("\n"),
  });
  const result = checkImportBoundary(root);
  assert.deepEqual(result.violations, [], JSON.stringify(result.violations, null, 2));
  assert.equal(result.scannedClient.length, 1);
});

test("③ an undeclared @getpaseo/client type import is caught even though it is type-only", (t) => {
  const root = fixture(t, {
    "index.server.ts": 'import type { PaseoAgent } from "@getpaseo/client";\nexport default function contribute() { return () => {}; }\n',
  });
  const result = checkImportBoundary(root);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "@getpaseo/client");
  assert.equal(result.violations[0].specifier, "@getpaseo/client");
  assert.match(result.violations[0].file, /index\.server\.ts$/);
  assert.match(result.violations[0].reason, /not declared/);
});

test("③b a declared @getpaseo/client import passes", (t) => {
  const root = fixture(t, {
    "index.server.ts": 'import type { PaseoAgent } from "@getpaseo/client";\nexport default function contribute() { return () => {}; }\n',
  }, { dependencies: { "@getpaseo/client": "0.20.3" } });
  assert.deepEqual(checkImportBoundary(root).violations, []);
});

test("④ a runtime node:fs import in a client-reachable file is caught", (t) => {
  const root = fixture(t, {
    "index.client.tsx": 'import { read } from "./client/helper";\nexport default function contribute() { return read; }\n',
    "client/helper.ts": 'import fs from "node:fs";\nexport const read = () => fs.readFileSync;\n',
  });
  const result = checkImportBoundary(root);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0].file, /helper\.ts$/);
  assert.equal(result.violations[0].specifier, "node:fs");
  assert.equal(result.violations[0].side, "client");
  assert.match(result.violations[0].reason, /Node builtins/);
});

test("④b a type-only node: import on the client and runtime node: imports on the server are allowed", (t) => {
  const root = fixture(t, {
    "index.client.tsx": 'import type { Stats } from "node:fs";\nexport type S = Stats;\nexport default function contribute() { return () => {}; }\n',
    "index.server.ts": 'import { readFileSync } from "node:fs";\nimport { isBuiltin } from "module";\nexport default function contribute() { return () => { readFileSync; isBuiltin; }; }\n',
  });
  assert.deepEqual(checkImportBoundary(root).violations, []);
});

test("host whitelist: @getpaseo/protocol is type-only exempt, runtime use must be declared", (t) => {
  const typeOnly = fixture(t, {
    "index.server.ts": 'import type { Agent } from "@getpaseo/protocol";\nexport type A = Agent;\n',
  });
  assert.deepEqual(checkImportBoundary(typeOnly).violations, []);
  const runtime = fixture(t, {
    "index.server.ts": 'import { something } from "@getpaseo/protocol";\nexport const x = something;\n',
  });
  const result = checkImportBoundary(runtime);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].package, "@getpaseo/protocol");
});

test("dynamic import(), require() and re-exports are tracked; import-type nodes are type-only", (t) => {
  const root = fixture(t, {
    "index.server.ts": [
      'export { thing } from "undeclared-reexport";',
      'const lazy = () => import("undeclared-dynamic");',
      'const legacy = require("undeclared-require");',
      'type T = import("undeclared-import-type").Thing;',
      "export default function contribute() { return () => { lazy; legacy; }; }",
    ].join("\n"),
  });
  const result = checkImportBoundary(root);
  const packages = result.violations.map((v) => v.package).sort();
  assert.deepEqual(packages, ["undeclared-dynamic", "undeclared-import-type", "undeclared-reexport", "undeclared-require"]);
});

test("unresolved local imports are reported instead of silently skipped", (t) => {
  const root = fixture(t, {
    "index.server.ts": 'import { x } from "./missing-module";\nexport const y = x;\n',
  });
  const result = checkImportBoundary(root);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0].reason, /unresolved local import/);
});
