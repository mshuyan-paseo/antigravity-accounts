// G3-01 wiring regression (dispatch 51-C). contribute() cannot be safely instantiated in a unit
// test (it starts brokers / reads credentials — see election-log-dedup.test.ts), so the index.server
// wiring is locked with deterministic source-structure assertions, the repo's established pattern.
// The behavioral crash/recovery proof lives in job-failure-recovery.test.ts (SwitchEngine level).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";

const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");

function region(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `end marker not found after ${startMarker}: ${endMarker}`);
  return source.slice(start, end);
}

test("G3-01 wiring: every void runTick() entry carries a .catch (no bare fire-and-forget)", () => {
  assert.ok(!source.includes("void runTick();"),
    "a bare `void runTick();` lets a tick rejection escape as unhandledRejection; it must be `void runTick().catch(...)`");
});

test("G3-01 wiring: every void pushLoop() entry carries a .catch", () => {
  assert.ok(!source.includes("void pushLoop(true);") && !source.includes("void pushLoop(false);"),
    "pushLoop fire-and-forget entries must carry a .catch");
});

test("G3-01 wiring: the initialized.then bootstrap chain carries a .catch", () => {
  assert.match(source, /void initialized\.then\([\s\S]*?\)\.catch\(/,
    "the initialized.then chain must end with a .catch");
});

test("G3-01 wiring: recordElectionAudit wraps its ledger write in try/catch and degrades to a sanitized warn", () => {
  const body = region("async function recordElectionAudit", "function startBackgroundStandbyPrefetch");
  assert.match(body, /try\s*\{/, "recordElectionAudit must guard its stateStore.update with try/catch");
  assert.match(body, /catch/, "recordElectionAudit must catch a ledger write failure");
  assert.match(body, /logAsyncFailure|console\.warn/, "a failed audit write must degrade to a sanitized warn, never block the tick");
});

test("G3-01 wiring: onQuotaStop no longer silently swallows failures — it logs a sanitized warn", () => {
  const body = region("onQuotaStop:", "async function recordElectionAudit");
  assert.ok(!body.includes(".catch(() => undefined)"),
    "onQuotaStop must not silently swallow a recordQuotaStop failure");
  assert.match(body, /logAsyncFailure|console\.warn/, "onQuotaStop failure must emit a sanitized warn");
});

test("G3-01 wiring: the sanitized failure funnel masks emails and caps length", () => {
  const body = region("function logAsyncFailure", "/** Canonical groups");
  assert.match(body, /console\.warn/, "the funnel logs a warn");
  assert.match(body, /sanitizeLogText|maskEmails/, "the funnel redacts emails (sanitizeLogText superset, AG-R1)");
  assert.match(body, /slice\(0,\s*300\)/, "the funnel caps the message length");
});
