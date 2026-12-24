// G3-01 wiring regression (dispatch 51-C). contribute() cannot be safely instantiated in a unit
// test (it starts brokers / reads credentials — see election-log-dedup.test.ts), so the index.server
// wiring is locked with deterministic source-structure assertions, the repo's established pattern.
// The behavioral crash/recovery proof lives in job-failure-recovery.test.ts (SwitchEngine level).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { sanitizeLogText } from "../server/error-log.ts";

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
  // 229-1：300 限长迁入母版 maxLength，省略号/回退由母版统一安全处理；不再允许脱敏后手工 slice。
  assert.match(body, /sanitizeLogText\(\s*message\s*,\s*\{\s*maxLength:\s*300,\s*truncationMarker:\s*""\s*\}\s*\)/, "the funnel caps via master maxLength:300 with empty marker");
  assert.ok(!/\.slice\(0,\s*300\)/.test(body), "the funnel must not post-truncate the sanitized result with manual slice");
  // 行为对照：同一脱敏漏斗 + maxLength 选项对超长输入先脱敏后限长，结果严格 ≤300 且无邮箱/凭据片段。
  const raw = `failed with secret.person@example.invalid and PGPASSWORD=synthetic-r84-secret ${"long diagnostic ".repeat(40)}`;
  const out = sanitizeLogText(raw, { maxLength: 300, truncationMarker: "" });
  assert.ok(out.length <= 300, `sanitized failure length must be <= 300, got ${out.length}`);
  for (const fragment of ["secret.person", "example.invalid", "synthetic-r84-secret", "PGPASSWORD=synthetic"]) {
    assert.ok(!out.includes(fragment), `sanitized failure must not leak ${fragment}: ${out}`);
  }
  assert.ok(out.includes("failed with"), "prose before the redacted spans remains readable");
});
