// 派单 207-C / AG-03：额度读取按失败类别分派重试 + Retry-After + 有界 fetchFreshQuota + scheduled 预算门槛。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore, type QuotaReadEvent } from "../server/quota-store.ts";

const now0 = Date.UTC(2026, 11, 23, 8, 0, 0);
const quota = (observedAt = now0, w5h = 0.65): BackendQuota => ({
  lastUpdated: observedAt / 1000, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [
      { id: "b5", window: "5h", remainingFraction: w5h, resetTime: new Date(observedAt + 3_600_000).toISOString(), observedAt },
      { id: "bw", window: "weekly", remainingFraction: 0.8, resetTime: new Date(observedAt + 86_400_000).toISOString(), observedAt },
    ],
  }],
});
const accounts = (ids: string[]): BackendAccount[] =>
  ids.map((id) => ({ id, email: `${id}@example.test`, name: null, disabled: false, quota: null }));

test("AG-207C/AG-03: 429/5xx/TIMEOUT/EMPTY_QUOTA fail fast with one attempt and no in-read sleep; only reset/EOF/BUSY retry once with bounded jitter", async () => {
  const calls = new Map<string, number>();
  const sleepDelays: number[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(["rate", "server", "timeout", "empty", "reset", "busy", "ok"]); },
    async fetchQuota(id) {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      switch (id) {
        case "rate": throw new BackendError("UNAVAILABLE", { httpStatus: 429, temporary: true, failureKind: "RATE_LIMITED" });
        case "server": throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
        case "timeout": throw new BackendError("TIMEOUT", { temporary: true });
        case "empty": return { ...quota(), groups: [] };
        case "reset": throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" });
        case "busy": throw new BackendError("BUSY", { httpStatus: 409 });
        default: return quota();
      }
    },
  }, { now: () => now0, sleep: async (ms: number) => { sleepDelays.push(ms); }, random: () => 0.5 } as never);
  await store.syncAccounts();

  const nonWhitelisted: Array<[string, RegExp]> = [
    ["rate", /RATE_LIMITED|UNAVAILABLE/],
    ["server", /UNAVAILABLE/],
    ["timeout", /TIMEOUT/],
    ["empty", /EMPTY_QUOTA/],
  ];
  for (const [id] of nonWhitelisted) {
    await assert.rejects(() => store.fetchAccountQuota(id, 5_000, { retries: 0 }));
    assert.equal(calls.get(id), 1, `${id} must not be retried inside the same read`);
    assert.equal(store.getUnavailability(id), undefined, `${id} failure never locks the account`);
    assert.ok(store.readFailure(id), `${id} still records one read failure for per-account exponential backoff`);
  }
  assert.equal(sleepDelays.length, 0, "429/5xx/TIMEOUT/EMPTY_QUOTA never sleep for an in-read retry");
  assert.equal((await store.fetchAccountQuota("ok", 5_000, { retries: 0 })).groups[0]?.w5h?.remaining, 0.65);

  for (const id of ["reset", "busy"]) {
    await assert.rejects(() => store.fetchAccountQuota(id, 5_000, { retries: 0 }));
    assert.equal(calls.get(id), 2, `${id} gets exactly one bounded retry`);
    assert.equal(store.getUnavailability(id), undefined);
    assert.equal(store.readFailure(id)?.streak, 1, "one readFailure per failed call even after internal retry");
  }
  assert.equal(sleepDelays.length, 2, "one jittered delay per whitelisted transient retry");
  assert.ok(sleepDelays.every((ms) => ms >= 250 && ms <= 1_000), `retry delays must be bounded with jitter, got ${JSON.stringify(sleepDelays)}`);
  assert.ok(sleepDelays.every((ms) => ms < 1_500), "the old fixed 1.5s/3.5s blind ladder is gone");
  assert.equal(sleepDelays[0], 500, "injected random 0.5 yields the deterministic bounded mid-jitter delay");
  assert.equal(sleepDelays[1], 500);
});

test("AG-207C/AG-03: Retry-After is parsed and paces both scheduled and active per-account backoff without hammering 429", async () => {
  const mod = await import("../server/managed-backend.ts") as unknown as {
    parseRetryAfterMs?: (value: string | null | undefined, nowMs: number) => number | undefined;
  };
  assert.equal(typeof mod.parseRetryAfterMs, "function", "managed-backend must expose Retry-After parsing");
  const parse = mod.parseRetryAfterMs!;
  assert.equal(parse("120", now0), 120_000);
  assert.equal(parse(new Date(now0 + 120_000).toUTCString(), now0), 120_000);
  assert.equal(parse("0", now0), 0);
  assert.equal(parse("not-a-date", now0), undefined);
  assert.equal(parse("-5", now0), undefined);
  assert.equal(parse(null, now0), undefined);

  const err = new BackendError("UNAVAILABLE", { httpStatus: 429, temporary: true, failureKind: "RATE_LIMITED", retryAfterMs: 120_000 } as never);
  assert.equal((err as unknown as { retryAfterMs?: number }).retryAfterMs, 120_000, "BackendError carries the parsed Retry-After budget");

  // Active/direct read: the 15s first active retry step is extended to the server-requested 120s.
  const active = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota() { throw err; },
  }, { now: () => now0, sleep: async () => {} });
  await active.syncAccounts();
  await assert.rejects(() => active.fetchAccountQuota("a", 5_000, { retries: 0 }));
  assert.equal(active.readFailure("a")?.nextRetryAt, now0 + 120_000);
  assert.equal(active.getUnavailability("a"), undefined);

  // Scheduled read: 429 fails once (no in-read retry) and is paced at least Retry-After (>= 60s base).
  let scheduledCalls = 0;
  const scheduled = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota() { scheduledCalls++; throw err; },
  }, { now: () => now0, sleep: async () => {} });
  await scheduled.syncAccounts();
  await scheduled.refreshAll("scheduled");
  assert.equal(scheduledCalls, 1, "429 is not retried inside the same read");
  assert.equal(scheduled.scheduledBackoffUntil("a"), now0 + 120_000, "Retry-After extends the per-account scheduled backoff");
  assert.equal(scheduled.getUnavailability("a"), undefined);

  const source = readFileSync(fileURLToPath(new URL("../server/managed-backend.ts", import.meta.url)), "utf8");
  assert.match(source, /headers\.get\(\s*["']retry-after["']\s*\)/i, "the real backend response must read the Retry-After header");
});

test("AG-207C/AG-03: fetchFreshQuota passes an explicit small-budget AbortSignal bounded well below the 45s read timeout", async () => {
  const index = await import("../index.server.ts") as unknown as {
    FRESH_QUOTA_VERIFY_TIMEOUT_MS?: number;
    createBoundedFreshQuotaFetcher?: (store: { fetchAccountQuota: (id: string, timeoutMs?: number, options?: Record<string, unknown>) => Promise<unknown> }, timeoutMs?: number) => (accountId: string) => Promise<unknown>;
  };
  assert.equal(typeof index.createBoundedFreshQuotaFetcher, "function", "index.server must export the bounded fresh-quota fetcher");
  assert.equal(typeof index.FRESH_QUOTA_VERIFY_TIMEOUT_MS, "number");
  assert.ok(index.FRESH_QUOTA_VERIFY_TIMEOUT_MS! > 0 && index.FRESH_QUOTA_VERIFY_TIMEOUT_MS! <= 10_000, "fresh quota verification budget is small (<= 10s), not 45s and not unbounded");
  let captured: { id?: string; timeoutMs?: number; options?: Record<string, unknown> } = {};
  const fakeStore = {
    fetchAccountQuota(id: string, timeoutMs?: number, options?: Record<string, unknown>) {
      captured = { id, timeoutMs, options };
      const signal = options?.signal as AbortSignal;
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  };
  const fetcher = index.createBoundedFreshQuotaFetcher!(fakeStore, 60);
  const started = Date.now();
  await assert.rejects(() => fetcher("acct-a"));
  const elapsed = Date.now() - started;
  assert.equal(captured.id, "acct-a");
  assert.equal(captured.timeoutMs, 60);
  assert.equal(captured.options?.respectReadBackoff, true);
  const signal = captured.options?.signal as AbortSignal;
  assert.ok(signal instanceof AbortSignal, "an explicit AbortSignal must be forwarded to the shared read");
  assert.equal(signal.aborted, true, "the explicit small-budget signal aborts the waiter promptly");
  assert.ok(elapsed < 1_000, `bounded fetchFreshQuota waiter settles quickly, took ${elapsed}ms`);

  const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.match(source, /fetchFreshQuota:\s*createBoundedFreshQuotaFetcher\(quotaStore\)/, "index.server wires transaction fetchFreshQuota to the bounded fetcher");
  assert.doesNotMatch(source, /fetchFreshQuota:\s*\(accountId\)\s*=>\s*quotaStore\.fetchAccountQuota\(accountId,\s*45_000/, "the old unbounded 45s confirmation read must be gone");
});

test("AG-207C/AG-03: scheduled refresh with insufficient remaining budget skips the doomed attempt without calling the backend", async () => {
  const calls: string[] = [];
  const events: QuotaReadEvent[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota(id) { calls.push(id); return quota(); },
  }, { now: () => now0, sleep: async () => {}, onRead: (event) => events.push(event) });
  await store.syncAccounts();
  const started = performance.now();
  // Default 40s refresh budget, 32s already consumed: only ~8s remain, below the 10s viable-attempt floor.
  await store.refreshAll("scheduled", undefined, undefined, started - 32_000);
  assert.deepEqual(calls, [], "a scheduled round with insufficient remaining budget must not start a new doomed attempt");
  assert.equal(store.refreshView()?.accounts?.[0]?.status, "failed");
  assert.equal(store.refreshView()?.accounts?.[0]?.reason, "timeout");
  assert.ok(events.some((e) => e.result === "skipped" && e.reason === "DEADLINE"), "the skipped attempt is observable as DEADLINE");
  assert.equal(store.readFailure("a"), undefined, "skipping for lack of budget never records an upstream failure");

  // Control: a fresh scheduled round with the normal budget does start and update.
  const freshCalls: string[] = [];
  const fresh = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota(id) { freshCalls.push(id); return quota(); },
  }, { now: () => now0, sleep: async () => {} });
  await fresh.syncAccounts();
  await fresh.refreshAll("scheduled");
  assert.deepEqual(freshCalls, ["a"]);
  assert.equal(fresh.refreshView()?.accounts?.[0]?.status, "updated");
});
