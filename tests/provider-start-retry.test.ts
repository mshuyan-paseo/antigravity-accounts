// R2-G3-02 regression (dispatch 65-C): an account-provider start failure must enter an independent
// bounded-backoff retry (stage flag + next-retry time) WITHOUT degrading launch management — the
// auxiliary endpoint semantics stay, but "not degraded" no longer means "never retried".
// Behavior tests drive the exported retry helper with a start() double faithful to the real
// AccountProvider.start() contract (account-provider.ts:193-194: throws when already started;
// rejects on listen/write failure). Wiring is locked with source-structure assertions (repo
// pattern: contribute() cannot be safely instantiated in a unit test).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import {
  attemptAccountProviderStart,
  launchInitRetryDelayMs,
  shouldRetryProviderStart,
  type ProviderStartRetryState,
} from "../index.server.ts";

const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");

function freshState(): ProviderStartRetryState {
  return { started: false, attempts: 0, nextRetryAt: 0 };
}

/** Faithful start() double: rejects while failing; throws if called after success (real contract). */
function makeStartDouble(failures: number) {
  let calls = 0;
  let remaining = failures;
  let started = false;
  return {
    get calls() { return calls; },
    start: async () => {
      calls += 1;
      if (started) throw new Error("account provider already started");
      if (remaining > 0) {
        remaining -= 1;
        throw new Error("listen EACCES");
      }
      started = true;
    },
  };
}

test("R2-G3-02: a provider start failure never throws and schedules bounded monotonic backoff capped at 60s", async () => {
  const state = freshState();
  const double = makeStartDouble(Infinity);
  const warnings: string[] = [];
  let now = 1_000_000;
  const delays: number[] = [];
  for (let i = 0; i < 8; i++) {
    // The helper must RESOLVE even though start() rejects (auxiliary: never degrade launch init).
    await attemptAccountProviderStart(state, double.start, now, (message) => warnings.push(message));
    assert.equal(state.started, false);
    assert.equal(state.attempts, i + 1);
    const delay = state.nextRetryAt - now;
    delays.push(delay);
    assert.ok(delay >= 5_000 && delay <= 60_000, `delay ${delay} must stay within [5s, 60s]`);
    now = state.nextRetryAt; // advance to the scheduled retry instant
  }
  for (let i = 1; i < delays.length; i++) {
    assert.ok(delays[i]! >= delays[i - 1]!, "backoff must be non-decreasing");
  }
  // First failure is attempt 1 -> 5s * 2^1 = 10s; the 5s floor is the attempt-0 base of the
  // shared launchInitRetryDelayMs authority (same cadence as G3-04 launch-init retries).
  assert.equal(delays[0], 10_000);
  assert.equal(delays.at(-1), 60_000);
  assert.equal(double.calls, 8, "each attempt calls start exactly once");
  assert.equal(warnings.length, 8, "every failure logs exactly one sanitized warning");
  for (const w of warnings) {
    assert.ok(!w.includes("listen EACCES") || w.length <= 400, "warning goes through the sanitized funnel");
  }
});

test("R2-G3-02: success after failures sets the stage flag, resets the retry state, and never double-starts", async () => {
  const state = freshState();
  const double = makeStartDouble(2);
  let now = 1_000_000;
  await attemptAccountProviderStart(state, double.start, now, () => {});
  assert.equal(state.started, false);
  assert.equal(state.attempts, 1);
  now = state.nextRetryAt;
  await attemptAccountProviderStart(state, double.start, now, () => {});
  assert.equal(state.started, false);
  assert.equal(state.attempts, 2);
  now = state.nextRetryAt;
  await attemptAccountProviderStart(state, double.start, now, () => {});
  assert.equal(state.started, true, "third attempt succeeds");
  assert.equal(state.attempts, 0, "success resets the attempt counter");
  assert.equal(state.nextRetryAt, 0, "success clears the retry deadline");
  // Further calls are no-ops: the real start() throws when already started, so the stage flag
  // must guard every subsequent call (tick retry and runLaunchInit re-entry alike).
  await attemptAccountProviderStart(state, double.start, now + 10 * 60_000, () => {});
  await attemptAccountProviderStart(state, double.start, now + 20 * 60_000, () => {});
  assert.equal(double.calls, 3, "start() must never be called again after success");
});

test("R2-G3-02: the retry gate honors the deadline and the stage flag", () => {
  const state = freshState();
  // Initial state: retry immediately (first failure schedules the first deadline).
  assert.equal(shouldRetryProviderStart(state, 0), true);
  state.attempts = 1;
  state.nextRetryAt = 10_000;
  assert.equal(shouldRetryProviderStart(state, 9_999), false, "before the deadline: no retry");
  assert.equal(shouldRetryProviderStart(state, 10_000), true, "at the deadline: retry");
  assert.equal(shouldRetryProviderStart(state, 60_000), true);
  state.started = true;
  assert.equal(shouldRetryProviderStart(state, 60_000), false, "started: never retry");
});

test("R2-G3-02: the backoff cadence is the same bounded authority as launch-init retries (C4 convergence)", () => {
  for (let attempt = 1; attempt <= 10; attempt++) {
    const delay = launchInitRetryDelayMs(attempt);
    assert.ok(delay >= 5_000 && delay <= 60_000);
  }
  assert.equal(launchInitRetryDelayMs(0), 5_000);
  assert.equal(launchInitRetryDelayMs(1), 10_000);
  assert.equal(launchInitRetryDelayMs(4), 60_000);
  assert.equal(launchInitRetryDelayMs(99), 60_000);
});

test("R2-G3-02 wiring: runLaunchInit starts the provider through the retry helper (no swallow-and-forget)", () => {
  const start = source.indexOf("async function runLaunchInit()");
  assert.ok(start > 0, "runLaunchInit not found");
  const end = source.indexOf("// Slow phase", start);
  assert.ok(end > start, "runLaunchInit region end not found");
  const body = source.slice(start, end);
  assert.match(body, /attemptAccountProviderStart\(/, "provider start must go through the retry helper");
  assert.ok(!/accountProvider\.start\(\)\.then\(\(\) => \{ providerStarted = true; \}\)\.catch/.test(body),
    "the old swallow-and-never-retry catch must be gone");
});

test("R2-G3-02 wiring: the tick retries a failed provider start on the independent deadline", () => {
  assert.match(source, /shouldRetryProviderStart\(providerRetry,\s*Date\.now\(\)\)/,
    "the tick must gate the provider retry on its own deadline");
  const tickStart = source.indexOf("async function runTick()");
  const tickEnd = source.indexOf("async function evaluateAutoSwitch(", tickStart);
  const tickBody = source.slice(tickStart, tickEnd);
  assert.match(tickBody, /attemptAccountProviderStart\(/, "the tick must invoke the retry helper");
});

test("R2-G3-02 wiring: provider failure keeps the auxiliary semantics (never sets hostProblem)", () => {
  const start = source.indexOf("export async function attemptAccountProviderStart");
  assert.ok(start > 0, "retry helper not found");
  const end = source.indexOf("\n}", start);
  const body = source.slice(start, end);
  assert.ok(!body.includes("hostProblem"), "the provider retry helper must never touch hostProblem");
  assert.match(body, /catch/, "start failures are caught inside the helper");
  assert.match(body, /nextRetryAt\s*=\s*now\s*\+\s*launchInitRetryDelayMs/, "failure schedules the bounded next retry");
});
