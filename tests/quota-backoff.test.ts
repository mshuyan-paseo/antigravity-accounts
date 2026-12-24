import assert from "node:assert/strict";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { isScheduledBackoffFailure, QuotaStore, scheduledBackoffDelayMs } from "../server/quota-store.ts";

const quota: BackendQuota = {
  lastUpdated: null, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [{ id: "b", window: "5h", remainingFraction: 0.6, resetTime: "" }],
  }],
};
const accounts = (ids: string[]): BackendAccount[] => ids.map((id) => ({
  id, email: `${id}@example.test`, name: null, disabled: false, quota: null,
}));

test("scheduled backoff covers 5xx/transport UNAVAILABLE, EMPTY_QUOTA, rate limits and timeouts, not health locks", () => {
  assert.equal(isScheduledBackoffFailure(new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true })), true);
  assert.equal(isScheduledBackoffFailure(new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNREFUSED" })), true);
  assert.equal(isScheduledBackoffFailure(new BackendError("UNAVAILABLE", { httpStatus: 429, temporary: true, failureKind: "RATE_LIMITED" })), true);
  // Production EMPTY_QUOTA shape thrown by QuotaStore.fetchAccountQuota (temporary + failureKind).
  assert.equal(isScheduledBackoffFailure(new BackendError("INVALID_RESPONSE", { temporary: true, detail: "empty quota groups", failureKind: "EMPTY_QUOTA" })), true);
  // Even if diagnostic context ever attaches unavailability, the read-failure kind wins (no dead branch).
  assert.equal(isScheduledBackoffFailure(new BackendError("INVALID_RESPONSE", { temporary: true, failureKind: "EMPTY_QUOTA", unavailability: { kind: "restricted", reason: "x" } })), true);
  assert.equal(isScheduledBackoffFailure(new BackendError("TIMEOUT", { temporary: true })), true);
  assert.equal(isScheduledBackoffFailure(new BackendError("UNAVAILABLE", { httpStatus: 403 })), false);
  // Environmental (non-structured) 401/403 rejections are temporary observation failures
  // since P1-A, so they back off scheduled reads just like 5xx.
  assert.equal(isScheduledBackoffFailure(new BackendError("UNAVAILABLE", { httpStatus: 403, temporary: true })), true);
  assert.equal(isScheduledBackoffFailure(new BackendError("UNAVAILABLE", { httpStatus: 401, temporary: true })), true);
  assert.equal(isScheduledBackoffFailure(new BackendError("AUTHENTICATION", { httpStatus: 401 })), false);
  assert.equal(isScheduledBackoffFailure(new BackendError("INVALID_RESPONSE", { unavailability: { kind: "needs-auth", reason: "x" } })), false);
  assert.equal(isScheduledBackoffFailure(new Error("plain")), false);
});

test("scheduled backoff grows exponentially per account and caps at one hour", () => {
  assert.equal(scheduledBackoffDelayMs(1), 60_000);
  assert.equal(scheduledBackoffDelayMs(2), 120_000);
  assert.equal(scheduledBackoffDelayMs(3), 240_000);
  assert.equal(scheduledBackoffDelayMs(4), 480_000);
  assert.equal(scheduledBackoffDelayMs(10), 3_600_000);
  assert.equal(scheduledBackoffDelayMs(0), 60_000);
});

function storeWith(behavior: { fail?: (id: string, nth: number) => unknown }, ids: string[]) {
  let fakeNow = 1_000_000;
  const calls = new Map<string, number>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(ids); },
    async fetchQuota(id) {
      const nth = (calls.get(id) ?? 0) + 1;
      calls.set(id, nth);
      const failure = behavior.fail?.(id, nth);
      if (failure) throw failure;
      return quota;
    },
  }, { now: () => fakeNow, sleep: async () => {} });
  return {
    store, calls,
    advance: (ms: number) => { fakeNow += ms; },
    now: () => fakeNow,
  };
}

test("scheduled rounds back off per account; manual and election reads bypass; success clears", async () => {
  let failing = true;
  const h = storeWith({
    fail: () => failing ? new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true }) : undefined,
  }, ["a"]);
  await h.store.syncAccounts();

  // AG-03 (207-C): 5xx is never retried inside one read; the first 500 settles immediately and is
  // paced by per-account exponential backoff. The backoff-gating invariants (scheduled paced,
  // manual/election bypass, success clears) are unchanged.
  await h.store.refreshAll("scheduled");
  assert.equal(h.calls.get("a"), 1, "a 500 fails fast once instead of the old blind 3 attempts");
  assert.equal(h.store.scheduledBackoffUntil("a"), h.now() + 60_000);

  // Within backoff: a scheduled round must not fetch at all.
  h.advance(30_000);
  await h.store.refreshAll("scheduled");
  assert.equal(h.calls.get("a"), 1, "scheduled read inside backoff must be skipped");

  // Manual refresh bypasses backoff: the initial read plus the in-round transient recovery pass both
  // fetch once each (fail-fast 500 initial + one in-round recovery pass = 2 calls). Manual failures
  // do NOT extend the background backoff — only scheduled-round failures pace the fallback.
  await h.store.refreshAll("manual");
  assert.equal(h.calls.get("a"), 3);
  assert.equal(h.store.scheduledBackoffUntil("a"), 1_060_000, "manual failures leave the scheduled backoff unchanged");

  // Election sampling is on-demand and bypasses backoff too (one fail-fast 500 call on failure).
  await h.store.sampleCandidatesForElection("other");
  assert.equal(h.calls.get("a"), 4);

  // After the backoff expires a scheduled round fetches again; success clears the state.
  h.advance(120_001);
  failing = false;
  await h.store.refreshAll("scheduled");
  assert.equal(h.calls.get("a"), 5);
  assert.equal(h.store.scheduledBackoffUntil("a"), 0);
});

test("one account never has two sampling flights at once", async () => {
  let release!: (q: BackendQuota) => void;
  const gate = new Promise<BackendQuota>((resolve) => { release = resolve; });
  let calls = 0;
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota() { calls++; return gate; },
  }, { now: () => 1_000_000, sleep: async () => {} });
  await store.syncAccounts();

  const first = store.fetchAccountQuota("a", 5_000, { retries: 0 });
  const second = store.fetchAccountQuota("a", 5_000, { retries: 0 });
  assert.equal(calls, 1, "concurrent reads of one account share a single flight");
  release(quota);
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.groups[0]?.w5h?.remaining, 0.6);
  assert.equal(r2.groups[0]?.w5h?.remaining, 0.6);
  assert.equal(calls, 1);
});

test("switch decisions never trust an over-age cache: the fast path is rejected so a live sample runs", async () => {
  const { canUseFastPathSwitch, electAccount, FAST_SWITCH_CACHE_MAX_AGE_MS } = await import("../server/election.ts");
  const NOW = 1_800_000_000_000;
  const makeQuota = (fetchedAt: number, remaining: number) => ({
    fetchedAt,
    tier: "PRO", isPro: true, forbidden: false, restricted: false,
    groups: [{
      groupId: "gemini", name: "Gemini",
      w5h: { remaining, resetAt: NOW + 3_600_000, observedAt: fetchedAt },
      weekly: { remaining, resetAt: NOW + 86_400_000, observedAt: fetchedAt },
    }],
    modelNames: new Set<string>(),
  });
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(NOW, 0),
    requiredModelIds: [],
    requiredGroupIds: ["gemini"],
    candidates: [{ accountId: "cand", email: "c@example.test", source: "cache", quota: makeQuota(NOW - FAST_SWITCH_CACHE_MAX_AGE_MS - 1, 0.9) }],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    forceZeroSwitch: true,
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "cand");
  // Over-age cache: the executor must NOT take the fast path and must sample live first.
  const staleCache = [{ accountId: "cand", email: "c@example.test", source: "cache" as const, quota: makeQuota(NOW - FAST_SWITCH_CACHE_MAX_AGE_MS - 1, 0.9) }];
  assert.equal(canUseFastPathSwitch(decision, staleCache, NOW), false);
  // Fresh cache: fast path allowed (single-target verification still runs at commit time).
  const freshCache = [{ accountId: "cand", email: "c@example.test", source: "cache" as const, quota: makeQuota(NOW - 60_000, 0.9) }];
  assert.equal(canUseFastPathSwitch(decision, freshCache, NOW), true);

  // A stale CURRENT reading blocks any switch decision until a new sample arrives.
  const staleCurrent = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(NOW - 10 * 60_000, 0),
    requiredModelIds: [],
    requiredGroupIds: ["gemini"],
    candidates: [],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    forceZeroSwitch: true,
  });
  assert.equal(staleCurrent.action, "wait");
  assert.equal(staleCurrent.reasonCode, "current-state-unverified");
});

test("requiredGroupIds passes canonical groups straight through without any model catalog", async () => {
  const { electAccount } = await import("../server/election.ts");
  const NOW = 1_800_000_000_000;
  const quota = (remaining: number) => ({
    fetchedAt: NOW, tier: "PRO", isPro: true, forbidden: false, restricted: false,
    groups: [
      { groupId: "gemini", name: "Gemini", w5h: { remaining, resetAt: NOW + 3_600_000, observedAt: NOW }, weekly: { remaining, resetAt: NOW + 86_400_000, observedAt: NOW } },
      { groupId: "claude-gpt", name: "Claude and GPT models", w5h: { remaining, resetAt: NOW + 3_600_000, observedAt: NOW }, weekly: { remaining, resetAt: NOW + 86_400_000, observedAt: NOW } },
    ],
    modelNames: new Set<string>(),
  });
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: quota(0),
    requiredModelIds: [],
    requiredGroupIds: ["claude-gpt"],
    candidates: [{ accountId: "cand", email: "c@example.test", source: "live", quota: quota(0.9) }],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    forceZeroSwitch: true,
  });
  assert.deepEqual(decision.requiredGroups, ["claude-gpt"]);
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "cand");
});
