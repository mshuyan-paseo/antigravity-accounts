import assert from "node:assert/strict";
import test from "node:test";
import { fallbackRefreshIntervalMs, isExplicitQuotaFailure, isQuotaSuspectFailure } from "../index.server.ts";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import {
  activeReadRetryDelayMs, normalizeQuota, QuotaStore, type NormalizedAccountQuota,
} from "../server/quota-store.ts";

const now0 = Date.UTC(2026, 11, 10, 4, 0, 0);

const storedNoTimestamps: BackendQuota = {
  lastUpdated: null, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [{ id: "b", window: "5h", remainingFraction: 0.6, resetTime: "" }],
  }],
};

const liveQuota = (observedAt: number, remaining = 0.6): BackendQuota => ({
  lastUpdated: observedAt / 1000, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [
      { id: "b", window: "5h", remainingFraction: remaining, resetTime: new Date(observedAt + 3_600_000).toISOString(), observedAt },
      { id: "w", window: "weekly", remainingFraction: 0.8, resetTime: new Date(observedAt + 86_400_000).toISOString(), observedAt },
    ],
  }],
});

const accounts = (quota: BackendQuota | null): BackendAccount[] => [
  { id: "a", email: "a@example.test", name: null, disabled: false, quota },
];

test("H1 guard: timestamp-less stored quota is never laundered into now nor overwrites a newer live read", async () => {
  let now = now0;
  let stored: BackendQuota | null = storedNoTimestamps;
  const store = new QuotaStore({
    async listAccounts() { return accounts(stored); },
    async fetchQuota() { return liveQuota(now); },
  }, { now: () => now, sleep: async () => {} });

  assert.equal(normalizeQuota(storedNoTimestamps, 0).fetchedAt, 0);
  await store.syncAccounts();
  // Unknown observation time stays unknown (fetchedAt 0), never stamped with now.
  assert.equal(store.getQuota("a")?.fetchedAt, 0);
  const monitor = store.buildActiveMonitorView("a@example.test");
  assert.equal(monitor.status, "unavailable");
  assert.equal(monitor.reason, "stale");

  // A real live read lands; a later sync of the timestamp-less stored snapshot must not overwrite it.
  await store.fetchAccountQuota("a");
  assert.equal(store.getQuota("a")?.fetchedAt, now0);
  now += 60_000;
  await store.syncAccounts();
  assert.equal(store.getQuota("a")?.fetchedAt, now0, "stored snapshot without timestamps must not replace the live read");

  // An older but timestamped stored snapshot must not overwrite a newer live read either.
  stored = liveQuota(now0 - 3_600_000);
  await store.syncAccounts();
  assert.equal(store.getQuota("a")?.fetchedAt, now0);
});

test("read failures are tracked separately, never lock the account, and clear on success", async () => {
  let now = now0;
  let empty = true;
  const store = new QuotaStore({
    async listAccounts() { return accounts(liveQuota(now0)); },
    async fetchQuota() { return empty ? { ...liveQuota(now), groups: [] } : liveQuota(now); },
  }, { now: () => now, sleep: async () => {} });
  await store.syncAccounts();

  await assert.rejects(store.fetchAccountQuota("a", 5_000, { retries: 0 }));
  assert.equal(store.getUnavailability("a"), undefined, "EMPTY_QUOTA must never become an account lock");
  const failure = store.readFailure("a");
  assert.equal(failure?.kind, "empty-quota");
  assert.equal(failure?.streak, 1);
  assert.equal(failure?.nextRetryAt, now0 + 15_000);

  // One record per failed call, not per internal retry attempt.
  now += 1_000;
  await assert.rejects(store.fetchAccountQuota("a", 5_000, { retries: 2 }));
  assert.equal(store.readFailure("a")?.streak, 2);
  assert.equal(store.readFailure("a")?.nextRetryAt, now + 30_000);

  // Election sampling still participates via the fresh stored cache instead of pre-skipping.
  const samples = await store.sampleCandidatesForElection("other");
  assert.equal(samples[0]?.source, "cache");

  empty = false;
  now += 1_000;
  await store.fetchAccountQuota("a", 5_000, { retries: 0 });
  assert.equal(store.readFailure("a"), undefined);
  assert.equal(store.getUnavailability("a"), undefined);
});

test("real account locks still gate, and a lock is never downgraded by a later read failure", async () => {
  const store = new QuotaStore({
    async listAccounts() {
      return accounts(liveQuota(now0)).map((a) => ({ ...a, banned: true }));
    },
    async fetchQuota() { return { ...liveQuota(now0), groups: [] }; },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();
  assert.equal(store.getUnavailability("a")?.kind, "banned");
  const samples = await store.sampleCandidatesForElection("other");
  assert.equal(samples[0]?.source, "skipped");
  assert.equal(samples[0]?.skipReason, "banned");
});

test("active read retry is bounded 15s→2min and the degraded safety net tightens to 5min", () => {
  assert.equal(activeReadRetryDelayMs(1), 15_000);
  assert.equal(activeReadRetryDelayMs(2), 30_000);
  assert.equal(activeReadRetryDelayMs(3), 60_000);
  assert.equal(activeReadRetryDelayMs(4), 120_000);
  assert.equal(activeReadRetryDelayMs(10), 120_000);
  assert.equal(fallbackRefreshIntervalMs(true), 5 * 60_000);
  assert.equal(fallbackRefreshIntervalMs(false), 60 * 60_000);
});

test("quota failure detection covers Google generic exhaustion text and keeps overload exclusions", () => {
  assert.equal(isExplicitQuotaFailure({ message: "Resource has been exhausted (e.g. check quota)." }), true);
  assert.equal(isExplicitQuotaFailure({ message: "429 RESOURCE_EXHAUSTED: Resource has been exhausted (e.g. check quota)." }), true);
  assert.equal(isExplicitQuotaFailure({ message: "Your account quota has been exhausted", code: "account_quota_exhausted" }), true);
  assert.equal(isExplicitQuotaFailure({ message: "额度已耗尽，请稍后再试" }), true);
  assert.equal(isExplicitQuotaFailure({ message: "The server is temporarily at capacity", code: "503" }), false);
  assert.equal(isExplicitQuotaFailure({ message: "overloaded_error: try later", code: "overloaded" }), false);
  assert.equal(isExplicitQuotaFailure({ message: "Context length exceeded the model limit" }), false);
  assert.equal(isExplicitQuotaFailure({ message: "connection reset by peer" }), false);
  // Suspect-but-unmatched texts are flagged for masked logging, not silently dropped.
  assert.equal(isQuotaSuspectFailure({ message: "weird quota-ish rejection text" }), true);
  assert.equal(isQuotaSuspectFailure({ message: "connection reset by peer" }), false);
});
