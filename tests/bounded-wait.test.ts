/**
 * Dispatch 137-A S2: bounded polling wait regression (audit-136-z1 §3.1).
 * The old quota-review-rework waits used an unbounded setInterval whose handle
 * survived test abortion; waitForCondition must clear the interval on success
 * AND on its own timeout so no residual handle can keep the worker alive.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

import { waitForCondition } from "./bounded-wait.ts";

test("S2-U1: waitForCondition resolves once the condition becomes true", async () => {
  let ready = false;
  setTimeout(() => { ready = true; }, 30);
  await waitForCondition(() => ready, 2_000);
  assert.equal(ready, true);
});

test("S2-U2: a never-true condition rejects within its own bound (no infinite wait)", async () => {
  const startedAt = Date.now();
  await assert.rejects(
    () => waitForCondition(() => false, 150),
    /condition not met within 150ms/,
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1_500, `bounded rejection must be fast: ${elapsed}ms`);
});

test("S2-U3: after rejection no residual interval handle keeps firing", async () => {
  let ticks = 0;
  await assert.rejects(() => waitForCondition(() => { ticks += 1; return false; }, 100, 10));
  const ticksAtRejection = ticks;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(ticks, ticksAtRejection, "the interval must be cleared on timeout (no residual handle)");
});

test("S2-W1 wiring: quota-review-rework uses the bounded wait and npm test carries --test-timeout", () => {
  const rework = readFileSync(fileURLToPath(new URL("./quota-review-rework.test.ts", import.meta.url)), "utf8");
  assert.ok(rework.includes("waitForCondition("), "both joiner waits must use the bounded helper");
  assert.ok(!/setInterval\(\(\) => \{ if \(calls\.length > 0\)/.test(rework), "no unbounded setInterval wait may remain");
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts.test, /--test-timeout=\d+/, "npm test must cap runaway tests with --test-timeout");
});