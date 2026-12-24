import assert from "node:assert/strict";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore, shouldLogQuotaRead, type QuotaReadEvent } from "../server/quota-store.ts";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const now = Date.UTC(2026, 11, 4);
const quota: BackendQuota = {
  lastUpdated: now / 1_000, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [{ id: "bucket", window: "5h", remainingFraction: 0.65, resetTime: new Date(now + 60_000).toISOString() }],
  }],
};
const list = (ids: string[]): BackendAccount[] => ids.map((id) => ({
  id, email: id + "@example.test", name: null, disabled: id === "disabled", quota,
}));

test("refresh runs transient recovery concurrently and keeps the same deadline and privacy-safe per-row outcomes", { timeout: 5_000 }, async () => {
  const events: QuotaReadEvent[] = [];
  const calls = new Map<string, number>();
  const recoveryStarted = deferred<void>();
  const finishRecovery = deferred<void>();
  const signals = new Set<AbortSignal>();
  const retrying: string[] = [];
  const progress: Array<string | undefined> = [];
  const store = new QuotaStore({
    async listAccounts() { return list(["a", "b", "empty", "limited", "denied", "disabled"]); },
    async fetchQuota(id, timeoutMs, signal) {
      const nth = (calls.get(id) ?? 0) + 1;
      calls.set(id, nth);
      // fix-r4 review B1: the per-attempt timeout is store-owned (SHARED_READ_ATTEMPT_TIMEOUT_MS),
      // identical across the initial and recovery passes — no longer the caller's remaining budget.
      assert.equal(timeoutMs, 30_000);
      assert.ok(signal);
      signals.add(signal);
      if (id === "empty") return { ...quota, groups: [] }; // EMPTY_QUOTA: transient read failure, retried in-round
      if (id === "limited") throw new BackendError("UNAVAILABLE", { temporary: true, httpStatus: 429 });
      if (id === "denied") throw new BackendError("AUTHENTICATION", { httpStatus: 403, detail: "dont-log@example.test private-token" });
      // AG-03: TIMEOUT fails fast on the initial read (no in-read retry); the manual refresh's
      // in-round recovery pass then succeeds on pass 2 for a and b.
      if (nth <= 1) throw new BackendError("TIMEOUT", { temporary: true });
      retrying.push(id);
      if (retrying.length === 2) recoveryStarted.resolve();
      await finishRecovery.promise;
      return quota;
    },
  }, {
    now: () => now,
    sleep: async () => {},
    onRead: (event) => events.push(event),
    onProgress: () => progress.push(store.refreshView()?.accounts?.[0]?.status),
  });
  await store.syncAccounts();
  const task = store.refreshAll("manual", undefined, "b");
  await recoveryStarted.promise;
  assert.deepEqual(retrying, ["b", "a"]);
  assert.equal(store.refreshView()?.status, "running");
  assert.equal(store.refreshView()?.accounts?.[0]?.accountId, "b");
  assert.equal(store.refreshView()?.accounts?.[0]?.status, "checking");
  assert.ok(calls.get("empty")! >= 1);
  assert.equal(calls.get("limited"), 1, "429 is not retried inside the same read");
  assert.equal(calls.get("denied"), 1);
  assert.equal(calls.get("disabled"), undefined);
  // Redesign (design/antigravity-accounts.md §8): each shared read owns its INTERNAL lifecycle
  // signal, so reads no longer share one refresh signal. The preserved intent: a successful
  // refresh (deadline never fired) aborts none of the underlying reads.
  assert.ok(signals.size >= 1 && [...signals].every((s) => !s.aborted), "a successful refresh aborts no underlying read");
  finishRecovery.resolve();
  await task;
  assert.equal(store.refreshView()?.status, "partial");
  assert.deepEqual(store.lastTransientFailureIds(), ["empty", "limited"]);
  assert.equal(store.getUnavailability("empty"), undefined);
  assert.equal(store.readFailure("empty")?.kind, "empty-quota");
  assert.equal(store.getUnavailability("limited"), undefined);
  assert.equal(store.getQuota("empty")?.groups[0]?.w5h?.remaining, 0.65);
  assert.ok(progress.includes("checking") && progress.includes("waiting") && progress.includes("updated"));
  assert.equal(events.filter((e) => e.pass === "recovery" && e.result === "ok").length, 2);
  assert.ok(events.some((e) => e.reason === "EMPTY_QUOTA"));
  assert.ok(events.some((e) => e.httpStatus === 429));
  assert.ok(events.some((e) => e.httpStatus === 403 && e.reason === "AUTHENTICATION"));
  assert.ok(events.every((e) => e.durationMs >= 0 && /^email#[0-9a-f]{10}$/.test(e.account)));
  assert.doesNotMatch(JSON.stringify(events), /@example\.test|private-token/);
});

test("refresh deadline cancels owned quota I/O and stops waiting for an existing independent read", { timeout: 5_000 }, async () => {
  const independent = deferred<BackendQuota>();
  const ownedStarted = deferred<void>();
  let ownedAborted = false;
  let independentSignal: AbortSignal | undefined;
  const requests: Array<{ id: string; timeoutMs?: number }> = [];
  const store = new QuotaStore({
    async listAccounts() { return list(["independent", "owned"]); },
    async fetchQuota(id, timeoutMs, signal) {
      requests.push({ id, timeoutMs });
      if (id === "independent") {
        // Redesign (§8): the backend receives the store's INTERNAL lifecycle signal (not undefined).
        independentSignal = signal;
        return independent.promise;
      }
      assert.ok(signal);
      signal.addEventListener("abort", () => { ownedAborted = true; }, { once: true });
      ownedStarted.resolve();
      return new Promise<BackendQuota>(() => {});
    },
  }, { now: () => now, sleep: async () => {}, refreshBudgetMs: 100 });
  await store.syncAccounts();
  const existing = store.fetchAccountQuota("independent", undefined, { retries: 0 });
  const run = store.refreshAll("manual");
  await ownedStarted.promise;
  await run;
  assert.equal(ownedAborted, true);
  // The independent read is still waited on by `existing`, so the refresh deadline only stops
  // refresh's own wait — it must NOT abort the independent underlying read (I2/I3).
  assert.ok(independentSignal, "independent read receives the internal lifecycle signal");
  assert.equal(independentSignal!.aborted, false, "refresh deadline must not abort a read another caller still waits on");
  assert.deepEqual(store.refreshView()?.accounts?.map((r) => [r.status, r.reason]), [
    ["failed", "timeout"], ["failed", "timeout"],
  ]);
  assert.equal(requests.length, 2);
  // fix-r4 review B1: the owned read's per-attempt timeout is store-owned (30s), NOT the refresh's
  // remaining budget. The refresh's OWN wait is still bounded by its 100ms budget (ownedAborted above).
  assert.equal(requests[1]!.timeoutMs, 30_000);
  assert.deepEqual(store.lastTransientFailureIds(), ["independent", "owned"]);
  independent.resolve(quota);
  assert.equal((await existing).groups[0]?.w5h?.remaining, 0.65);
});

test("election retains five-worker concurrency (AG-1) and the existing per-attempt timeout", async () => {
  // 派单 100-C AG-1 契约同步：ELECTION_CONCURRENCY 2→5——5 候选单波并发在飞，
  // store 自有每尝试 30s 超时不变（原「two workers」锁定的是旧并发 2 契约，按新契约同步，非削弱）。
  const allStarted = deferred<void>();
  const releaseAll = deferred<void>();
  let inFlight = 0;
  let maxInFlight = 0;
  const store = new QuotaStore({
    async listAccounts() { return list(["active", "a", "b", "c", "d", "e"]); },
    async fetchQuota(_id, timeoutMs) {
      assert.equal(timeoutMs, 30_000);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      if (inFlight === 5) allStarted.resolve();
      await releaseAll.promise;
      --inFlight;
      return quota;
    },
  }, { now: () => now, sleep: async () => {} });
  await store.syncAccounts();
  const sampling = store.sampleCandidatesForElection("active");
  await allStarted.promise;
  assert.equal(inFlight, 5);
  releaseAll.resolve();
  assert.deepEqual((await sampling).map((s) => s.source), ["live", "live", "live", "live", "live"]);
  assert.equal(maxInFlight, 5);
});

test("quota reads log only anomalies, not routine successes or known account locks", () => {
  const base = { account: "email#0123456789", source: "scheduled", attempt: 1, durationMs: 5 } as const;
  assert.equal(shouldLogQuotaRead({ ...base, result: "ok" }), false);
  assert.equal(shouldLogQuotaRead({ ...base, result: "skipped", reason: "restricted" }), false);
  assert.equal(shouldLogQuotaRead({ ...base, result: "skipped", reason: "validation-required" }), false);
  assert.equal(shouldLogQuotaRead({ ...base, result: "skipped", reason: "DEADLINE" }), true);
  for (const result of ["failed", "empty", "restricted", "forbidden"] as const) {
    assert.equal(shouldLogQuotaRead({ ...base, result }), true, result);
  }
});
