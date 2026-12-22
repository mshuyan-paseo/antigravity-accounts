/**
 * Dispatch 137-A S1 (audit-136-z1 SW-01 cross-repo sweep gap): bounded,
 * fault-isolated browser/server teardown for the antigravity-accounts verify:ui
 * gate (tests/browser/ui.test.mjs). Red baseline: the old after() was unbounded
 * (`await browser?.close()` + bare `server?.close`); the teardown helper did not
 * exist (import red) and the unbounded hang is proven by the evidence-dir
 * s1-unbounded-demo.mjs watchdog. Fix ports the session-workbench SW-01 pattern:
 * 5s cap + SIGKILL fallback + closeAllConnections + try/catch isolation.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

import { createBoundedTeardown } from "./browser/teardown.ts";

const neverSettle = (): Promise<void> => new Promise<void>(() => {});

test("S1-U1: a never-settling close is rejected by the timeout cap and triggers the SIGKILL fallback exactly once", async () => {
  const t = createBoundedTeardown();
  let kills = 0;
  const startedAt = Date.now();
  await t.closeWithTimeout("browser.close", neverSettle, { ms: 120, onTimeout: () => { kills += 1; } });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1500, `timeout must settle fast: ${elapsed}ms`);
  assert.equal(kills, 1);
  assert.equal(t.notes.length, 1);
  assert.ok(t.notes[0].includes("timed out"));
});

test("S1-U1b: the default timeout cap is 5s (SW-01 contract)", { timeout: 15_000 }, async () => {
  const t = createBoundedTeardown();
  const startedAt = Date.now();
  await t.closeWithTimeout("browser.close", neverSettle);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed >= 4500 && elapsed < 9000, `default 5s cap: ${elapsed}ms`);
  assert.equal(t.notes.length, 1);
});

test("S1-U2: a rejecting close is isolated (no throw, diagnostic recorded); a normal close adds none", async () => {
  const t = createBoundedTeardown();
  await t.closeWithTimeout("browser.close", async () => { throw new Error("close race rejected"); });
  assert.equal(t.notes.length, 1);
  assert.ok(t.notes[0].includes("close race rejected"));
  await t.closeWithTimeout("server.close", async () => {});
  assert.equal(t.notes.length, 1);
});

test("S1-U3: a throwing onTimeout is best-effort isolated", async () => {
  const t = createBoundedTeardown();
  await t.closeWithTimeout("browser.close", neverSettle, {
    ms: 100,
    onTimeout: () => { throw new Error("process already gone"); },
  });
  assert.equal(t.notes.length, 1);
});

test("S1-U4: teardown diagnostics are home-redacted and capped", async () => {
  const t = createBoundedTeardown();
  const homePath = join(homedir(), "ag-teardown-fixture");
  await t.closeWithTimeout("rm tempDir", async () => { throw new Error(`ENOTEMPTY: directory not empty, rm '${homePath}'`); });
  assert.equal(t.notes.length, 1);
  assert.ok(t.notes[0].includes("~"), "home prefix normalized to ~");
  assert.ok(!t.notes[0].includes(homedir()), "no raw home prefix in diagnostics");
});

test("S1-W1 wiring: ui.test.mjs after() uses the bounded SW-01 teardown", () => {
  const src = readFileSync(fileURLToPath(new URL("./browser/ui.test.mjs", import.meta.url)), "utf8");
  assert.ok(src.includes("createBoundedTeardown"), "must use the bounded teardown helper");
  assert.ok(src.includes("closeAllConnections"), "server.close must close keep-alive connections first");
  assert.ok(src.includes("SIGKILL"), "browser timeout/reject must force-kill the process");
  assert.ok(!/after\(async \(\) => \{\s*await browser\?\.close\(\);\s*await new Promise\(\(resolve\) => server\?\.close\(resolve\)\);\s*\}\);/.test(src), "no unbounded after() may remain");
});