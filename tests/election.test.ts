import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canUseFastPathSwitch, effectiveWeeklyResetAt, electAccount, FAST_SWITCH_CACHE_MAX_AGE_MS,
  previewStandbyCandidate, WEEKLY_RESET_TIER_TOLERANCE_MS, WEEKLY_WINDOW_MS,
  CANDIDATE_MIN_WEEKLY, CANDIDATE_MIN_5H, PRIMARY_MIN_WEEKLY, PRIMARY_MIN_5H, EXPIRING_SOON_WINDOW_MS,
  IDLE_SOFT_SWITCH_MIN_CANDIDATE_WEEKLY, hasSoftSwitchCandidateHeadroom,
} from "../server/election.ts";
import { BackendError, ManagedBackend } from "../server/managed-backend.ts";
import { QuotaStore, resolveGroupForModel, type NormalizedAccountQuota, type StandbySample } from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 10, 26, 5, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeQuota(
  gemini5h: number,
  geminiWeekly: number,
  options: {
    r5h?: number | null;
    rWeekly?: number | null;
    c5h?: number;
    cWeekly?: number;
    observedAt?: number;
    pro?: boolean;
  } = {},
): NormalizedAccountQuota {
  const observedAt = options.observedAt ?? NOW;
  return {
    fetchedAt: observedAt,
    tier: options.pro === false ? "FREE" : "PRO",
    isPro: options.pro !== false,
    forbidden: false,
    restricted: false,
    modelNames: new Set(),
    groups: [
      {
        groupId: "gemini",
        name: "Gemini Models",
        w5h: { remaining: gemini5h, resetAt: options.r5h === undefined ? NOW + 2 * HOUR : options.r5h, observedAt },
        weekly: { remaining: geminiWeekly, resetAt: options.rWeekly === undefined ? NOW + 48 * HOUR : options.rWeekly, observedAt },
      },
      {
        groupId: "claude-gpt",
        name: "Claude and GPT models",
        w5h: { remaining: options.c5h ?? 1, resetAt: NOW + 2 * HOUR, observedAt },
        weekly: { remaining: options.cWeekly ?? 1, resetAt: NOW + 48 * HOUR, observedAt },
      },
    ],
  };
}

function standby(id: string, quota: NormalizedAccountQuota, source: StandbySample["source"] = "live"): StandbySample {
  return { accountId: id, email: `${id}@example.test`, source, quota };
}

test("dynamically resolves current and future models without hardcoded model lists", () => {
  const groups = makeQuota(1, 1).groups;
  assert.equal(resolveGroupForModel("gemini-pro-orchestrator-neon", groups), "gemini");
  assert.equal(resolveGroupForModel("gemini-4-argon", groups), "gemini");
  assert.equal(resolveGroupForModel("claude-opus-5-6", groups), "claude-gpt");
  assert.equal(resolveGroupForModel("gpt-oss-240b", groups), "claude-gpt");
});

test("triggers switch only at 0%, warns at <= 10%, keeps above 10%", () => {
  const cand = [standby("b", makeQuota(0.9, 0.9))];
  const healthy = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0.5, 0.8),
    requiredModelIds: ["gemini-4-neon"], candidates: cand,
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(healthy.action, "keep");
  assert.equal(healthy.pressure, "ok");

  for (const rem of [0.05, 0.01, 0.001]) {
    const low = electAccount({
      now: NOW, currentAccountId: "a", currentQuota: makeQuota(rem, 0.8),
      requiredModelIds: ["gemini-4-neon"], candidates: cand,
      cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    });
    assert.equal(low.action, "keep");
    assert.equal(low.pressure, "low");
  }

  const exhausted = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0, 0.8),
    requiredModelIds: ["gemini-4-neon"], candidates: cand,
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(exhausted.action, "switch");
  assert.equal(exhausted.targetAccountId, "b");
});

test("prioritizes earlier weekly-reset tier first, then weekly remaining, then 5h remaining, then reset/LRU tie-breaks (v0.7.0)", () => {
  // 1) A weekly reset >24h earlier wins even against a higher 5h remaining on the later account.
  const byResetTier = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("low5h-early-highwk", makeQuota(0.80, 0.99, { r5h: NOW + 10 * MIN, rWeekly: NOW + 12 * HOUR })),
      standby("high5h-late-lowwk", makeQuota(0.95, 0.40, { r5h: NOW + 180 * MIN, rWeekly: NOW + 96 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(byResetTier.action, "switch");
  assert.equal(byResetTier.targetAccountId, "low5h-early-highwk");
  assert.equal(byResetTier.reasonCode, "earliest-weekly-reset");

  // 2) Within the earliest weekly-reset tier (5h/10h apart <= 24h), highest weekly remaining
  //    wins; the 72h-reset account is outside the tier even with a full 5h window.
  const byWeekly = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("full5h-early-midwk", makeQuota(1.0, 0.50, { r5h: NOW + 30 * MIN, rWeekly: NOW + 10 * HOUR })),
      standby("full5h-late-highwk", makeQuota(1.0, 0.90, { r5h: NOW + 180 * MIN, rWeekly: NOW + 72 * HOUR })),
      standby("partial5h-highwk", makeQuota(0.90, 1.0, { r5h: NOW + 20 * MIN, rWeekly: NOW + 5 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(byWeekly.action, "switch");
  assert.equal(byWeekly.targetAccountId, "partial5h-highwk");
  assert.equal(byWeekly.reasonCode, "highest-weekly-among-earliest-reset");

  // 3) Weekly resets 24h apart share one tier; with weekly AND 5h tied, the earlier weekly
  //    reset wins the tie-break (then earlier 5h reset, then LRU).
  const byResetTiebreak = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("tied-late", makeQuota(1.0, 0.80, { r5h: NOW + 120 * MIN, rWeekly: NOW + 48 * HOUR })),
      standby("tied-early", makeQuota(1.0, 0.80, { r5h: NOW + 30 * MIN, rWeekly: NOW + 24 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: { "tied-early": NOW - 10_000, "tied-late": NOW - 60_000 },
  });
  assert.equal(byResetTiebreak.action, "switch");
  assert.equal(byResetTiebreak.targetAccountId, "tied-early");
  assert.equal(byResetTiebreak.reasonCode, "weekly-reset-and-quota-tiebreak");

  const byLruTiebreak = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("recent", makeQuota(1.0, 1.0, { r5h: null, rWeekly: null })),
      standby("stale-lru", makeQuota(1.0, 1.0, { r5h: null, rWeekly: null })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: { recent: NOW - 10_000, "stale-lru": NOW - 120_000 },
  });
  assert.equal(byLruTiebreak.action, "switch");
  assert.equal(byLruTiebreak.targetAccountId, "stale-lru");
  assert.equal(byLruTiebreak.reasonCode, "weekly-reset-and-quota-tiebreak");
});

test("handles missing resetAt gracefully: unstarted full accounts anchor at now+7d and lose to a 24h reset", () => {
  // The unstarted 100% account anchors at now + 7d; the dated account resets in 24h, which is
  // >24h earlier, so the reset tier wins even though the unstarted account has more quota.
  const resetTierWins = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5, { rWeekly: null }),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("undated", makeQuota(1, 1, { r5h: null, rWeekly: null })),
      standby("dated", makeQuota(0.7, 0.8, { r5h: NOW + 60 * MIN, rWeekly: NOW + 24 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(resetTierWins.action, "switch");
  assert.equal(resetTierWins.targetAccountId, "dated");
  assert.equal(resetTierWins.reasonCode, "earliest-weekly-reset");

  const datedWinsTie = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5, { rWeekly: null }),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("undated", makeQuota(1, 1, { r5h: null, rWeekly: null })),
      standby("dated", makeQuota(1, 1, { r5h: NOW + 60 * MIN, rWeekly: NOW + 24 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(datedWinsTie.action, "switch");
  assert.equal(datedWinsTie.targetAccountId, "dated");
  assert.equal(datedWinsTie.reasonCode, "earliest-weekly-reset");
});

test("breaks cooldown immediately on confirmed zero while blocking ping-pong back to departed source", () => {
  const cooldown = { until: NOW + 4 * MIN, departedAccountIds: ["source"] };
  // Low (non-zero) respects cooldown
  const wait = electAccount({
    now: NOW, currentAccountId: "b", currentQuota: makeQuota(0.05, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("source", makeQuota(0.9, 0.9)), standby("c", makeQuota(0.8, 0.8))],
    cooldown, lastUsedAt: {},
  });
  assert.equal(wait.action, "wait");
  assert.equal(wait.reasonCode, "cooldown");

  // 0% breaks cooldown AND excludes departed "source"
  const go = electAccount({
    now: NOW, currentAccountId: "b", currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("source", makeQuota(0.9, 0.9, { r5h: NOW + 10 * MIN })), standby("c", makeQuota(0.8, 0.8, { r5h: NOW + 120 * MIN }))],
    cooldown, lastUsedAt: {},
  });
  assert.equal(go.action, "switch");
  assert.equal(go.targetAccountId, "c");
});

test("excludes failed switch targets and chooses the next eligible candidate", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("b", makeQuota(0.9, 0.9, { r5h: NOW + 10 * MIN })),
      standby("c", makeQuota(0.8, 0.8, { r5h: NOW + 60 * MIN })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    excludedAccountIds: ["b"],
    forceZeroSwitch: true,
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "c");
  assert.equal(decision.audits.find((a) => a.accountId === "b")?.reason, "excluded-target-failed");
});

test("QuotaStore does not bump observedAt on a stale reading whose resetAt boundary already passed", async () => {
  const pastResetIso = new Date(NOW - 5 * MIN).toISOString();
  const futureWeeklyIso = new Date(NOW + 48 * HOUR).toISOString();
  const store = new QuotaStore({
    async listAccounts() {
      return [{ id: "a1", email: "a1@example.test", name: null, disabled: false, quota: null }];
    },
    async fetchQuota() {
      return {
        lastUpdated: Math.floor((NOW - 10 * MIN) / 1000),
        subscriptionTier: "PRO",
        forbidden: false,
        models: [],
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remainingFraction: 0, resetTime: pastResetIso },
              { id: "gemini-weekly", window: "weekly", remainingFraction: 0.7, resetTime: futureWeeklyIso },
            ],
          },
        ],
      };
    },
  }, { now: () => NOW });

  await store.syncAccounts();
  const fetched = await store.fetchAccountQuota("a1");
  const w5h = fetched.groups[0]?.w5h;
  const weekly = fetched.groups[0]?.weekly;
  assert.equal(w5h?.observedAt, NOW - 10 * MIN);
  assert.equal(weekly?.observedAt, NOW);
});

test("QuotaStore falls back to valid recent cache on transient timeout and rejects crossed-reset cache", async () => {
  let now = NOW;
  let failTransient = false;
  const resetAtIso = new Date(NOW + 10 * MIN).toISOString();
  const weeklyIso = new Date(NOW + 48 * HOUR).toISOString();

  const store = new QuotaStore({
    async listAccounts() {
      return [
        { id: "cur", email: "cur@example.test", name: null, disabled: false, quota: null },
        { id: "b", email: "b@example.test", name: null, disabled: false, quota: null },
      ];
    },
    async fetchQuota(id) {
      if (failTransient && id === "b") throw new BackendError("TIMEOUT", { temporary: true });
      return {
        last_updated: Math.floor(now / 1000),
        subscriptionTier: "PRO",
        forbidden: false,
        lastUpdated: Math.floor(now / 1000),
        models: [],
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remainingFraction: 0.9, resetTime: resetAtIso, observedAt: now },
              { id: "gemini-weekly", window: "weekly", remainingFraction: 0.8, resetTime: weeklyIso, observedAt: now },
            ],
          },
        ],
      };
    },
  }, { now: () => now });

  await store.syncAccounts();
  await store.fetchAccountQuota("b");

  // Transient error within 15m and before resetAt -> uses cache!
  now += 5 * MIN;
  failTransient = true;
  const cachedSamples = await store.sampleCandidatesForElection("cur");
  assert.equal(cachedSamples[0]?.source, "cache");
  assert.ok(cachedSamples[0]?.quota);

  // Advance past resetAt -> election must reject crossed-reset cache!
  now += 10 * MIN;
  const decision = electAccount({
    now,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5, { observedAt: now }),
    requiredModelIds: ["gemini-4-neon"],
    candidates: cachedSamples,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "wait");
  assert.equal(decision.reasonCode, "no-eligible-account");
});

test("previewStandbyCandidate returns #1 standby purely from cached quota following the weekly-reset -> weekly -> 5h rule and respects cooldown departed list", () => {
  const candidates = [
    standby("departed", makeQuota(1.0, 0.95, { r5h: NOW + 180 * MIN }), "cache"),
    standby("early", makeQuota(0.8, 0.7, { r5h: NOW + 30 * MIN }), "cache"),
    standby("late", makeQuota(1.0, 0.80, { r5h: NOW + 90 * MIN }), "cache"),
  ];
  const preview = previewStandbyCandidate({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.9, 0.9),
    requiredModelIds: ["gemini-4-neon"],
    candidates,
    cooldown: { until: NOW + 60_000, departedAccountIds: ["departed"] },
    lastUsedAt: {},
  });
  assert.equal(preview?.accountId, "late");
  assert.equal(preview?.reasonCode, "highest-weekly-among-earliest-reset");

  const afterCooldown = previewStandbyCandidate({
    now: NOW + 120_000,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.9, 0.9, { observedAt: NOW + 120_000 }),
    requiredModelIds: [],
    candidates,
    cooldown: { until: NOW + 60_000, departedAccountIds: ["departed"] },
    lastUsedAt: {},
  });
  assert.equal(afterCooldown?.accountId, "departed");
  assert.equal(afterCooldown?.reasonCode, "highest-weekly-among-earliest-reset");
});

test("QuotaStore limits refresh concurrency to 7 with priority, auto-recovers transient failures in pass 2, and clears stale failures", async () => {
  let now = NOW;
  let attemptsForA1 = 0;
  let attemptsForA2 = 0;
  let activeCalls = 0;
  let maxConcurrent = 0;
  const startOrder: string[] = [];

  const mkBackendQuota = (pct: number) => ({
    lastUpdated: Math.floor(now / 1000),
    subscriptionTier: "PRO",
    forbidden: false,
    models: [],
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          { id: "gemini-5h", window: "5h", remainingFraction: pct, resetTime: new Date(now + 3_600_000).toISOString(), observedAt: now },
          { id: "gemini-weekly", window: "weekly", remainingFraction: pct, resetTime: new Date(now + 86_400_000).toISOString(), observedAt: now },
        ],
      },
    ],
  });

  const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"];
  const store = new QuotaStore({
    async listAccounts() {
      return ids.map((id) => ({ id, email: `${id}@example.test`, name: null, disabled: false, quota: null }));
    },
    async fetchQuota(id) {
      startOrder.push(id);
      activeCalls++;
      maxConcurrent = Math.max(maxConcurrent, activeCalls);
      try {
        await new Promise((r) => setTimeout(r, 15));
        if (id === "a1") {
          attemptsForA1++;
          // AG-03: a whitelisted transient transport reset gets ONE bounded retry per read. Fails
          // the whole initial read (2 attempts) AND the in-round recovery read (2 attempts), then
          // recovers on the next independent read (attempt 5).
          if (attemptsForA1 <= 4) throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" });
        }
        if (id === "a2") {
          attemptsForA2++;
          // BUSY is the other whitelisted transient: the initial read fails both attempts (2), the
          // in-round recovery pass succeeds on attempt 3.
          if (attemptsForA2 <= 2) throw new BackendError("BUSY", { httpStatus: 409 });
        }
        return mkBackendQuota(0.8);
      } finally {
        activeCalls--;
      }
    },
  }, { now: () => now, sleep: async () => {} });

  await store.syncAccounts();
  await store.refreshAll("manual", undefined, "a4");
  assert.equal(startOrder[0], "a4");
  assert.equal(maxConcurrent, 7);
  assert.equal(attemptsForA1, 4, "whitelisted reset: 2 attempts in the failed initial read + 2 in the failed recovery read");
  assert.equal(attemptsForA2, 3, "BUSY: 2 attempts in the failed initial read + 1 successful recovery attempt");
  assert.equal(store.refreshView()?.status, "partial");
  assert.equal(store.refreshView()?.accounts?.find((r) => r.accountId === "a2")?.status, "updated");
  assert.equal(store.refreshView()?.accounts?.find((r) => r.accountId === "a1")?.status, "failed");
  assert.deepEqual(store.lastTransientFailureIds(), ["a1"]);

  // Single-account recovery for a1 succeeds on 3rd call -> clears stale failure and transient list!
  await store.fetchAccountQuota("a1", 30_000, { retries: 1 });
  assert.equal(store.refreshView()?.status, "complete");
  assert.equal(store.refreshView()?.accounts?.find((r) => r.accountId === "a1")?.status, "updated");
  assert.deepEqual(store.lastTransientFailureIds(), []);
});

test("QuotaStore preserves existing quota when backend returns empty non-forbidden groups", async () => {
  let now = NOW;
  let returnEmpty = false;
  const fullQuota = {
    lastUpdated: Math.floor(now / 1000),
    subscriptionTier: "PRO",
    forbidden: false,
    models: [],
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          { id: "gemini-5h", window: "5h", remainingFraction: 0.75, resetTime: new Date(now + 3_600_000).toISOString(), observedAt: now },
          { id: "gemini-weekly", window: "weekly", remainingFraction: 0.65, resetTime: new Date(now + 86_400_000).toISOString(), observedAt: now },
        ],
      },
    ],
  };
  const emptyQuota = {
    lastUpdated: Math.floor((now + 60_000) / 1000),
    subscriptionTier: "PRO",
    forbidden: false,
    models: [],
    groups: [],
  };

  const store = new QuotaStore({
    async listAccounts() {
      return [{ id: "a1", email: "a1@example.test", name: null, disabled: false, quota: returnEmpty ? emptyQuota : fullQuota }];
    },
    async fetchQuota() {
      return returnEmpty ? emptyQuota : fullQuota;
    },
  }, { now: () => now, sleep: async () => {} });

  await store.syncAccounts();
  await store.fetchAccountQuota("a1");
  assert.equal(store.getQuota("a1")?.groups[0]?.w5h?.remaining, 0.75);

  // Subsequent empty-group responses must NOT overwrite populated previous quota
  now += 60_000;
  returnEmpty = true;
  await store.syncAccounts();
  assert.equal(store.getQuota("a1")?.groups[0]?.w5h?.remaining, 0.75);
  await assert.rejects(
    () => store.fetchAccountQuota("a1", 10_000, { retries: 1 }),
    (err: unknown) => err instanceof BackendError && err.code === "INVALID_RESPONSE" && err.temporary === true,
  );
  assert.equal(store.getQuota("a1")?.groups[0]?.w5h?.remaining, 0.75);
});

test("ignores unstarted 100% windows with null resetAt in another required group so tiebreak reset ordering stays intact", () => {
  const withNullClaude = (g5hReset: number, gWkReset: number, cVal = 1, g5h = 0.99, gWk = 0.90): NormalizedAccountQuota => ({
    fetchedAt: NOW,
    tier: "PRO",
    isPro: true,
    forbidden: false,
    restricted: false,
    modelNames: new Set(),
    groups: [
      {
        groupId: "gemini",
        name: "Gemini Models",
        w5h: { remaining: g5h, resetAt: g5hReset, observedAt: NOW },
        weekly: { remaining: gWk, resetAt: gWkReset, observedAt: NOW },
      },
      {
        groupId: "claude-gpt",
        name: "Claude and GPT models",
        w5h: { remaining: cVal, resetAt: null, observedAt: NOW },
        weekly: { remaining: cVal, resetAt: null, observedAt: NOW },
      },
    ],
  });

  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: withNullClaude(NOW + 2 * HOUR, NOW + 48 * HOUR),
    requiredModelIds: ["gemini-4-neon", "claude-opus-5-6"],
    candidates: [
      standby("early", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR)),
      standby("late", withNullClaude(NOW + 180 * MIN, NOW + 12 * HOUR)),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  // Make current exhausted on Gemini so switch triggers:
  const exhaustedCur = withNullClaude(NOW + 2 * HOUR, NOW + 48 * HOUR);
  exhaustedCur.groups[0]!.w5h!.remaining = 0;
  const switched = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: exhaustedCur,
    requiredModelIds: ["gemini-4-neon", "claude-opus-5-6"],
    candidates: [
      standby("early", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR)),
      standby("late", withNullClaude(NOW + 180 * MIN, NOW + 12 * HOUR)),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "keep");
  assert.equal(switched.action, "switch");
  // Weekly resets 12h vs 24h share one tier; quotas tie, so the earlier WEEKLY reset wins
  // the v0.7.0 tie-break (before the 5h reset comparison).
  assert.equal(switched.reasonCode, "weekly-reset-and-quota-tiebreak");
  assert.equal(switched.targetAccountId, "late");

  // Full-group preview (no required models) must behave identically:
  const preview = previewStandbyCandidate({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: withNullClaude(NOW + 2 * HOUR, NOW + 48 * HOUR),
    requiredModelIds: [],
    candidates: [
      standby("late", withNullClaude(NOW + 180 * MIN, NOW + 12 * HOUR), "cache"),
      standby("early", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR), "cache"),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(preview?.accountId, "late");
  assert.equal(preview?.reasonCode, "weekly-reset-and-quota-tiebreak");

  // v0.7.0: the weekly-reset tier outranks quota — the 24h-reset account beats the 72h-reset
  // account (>24h gap) even though the latter has more 5h/weekly remaining.
  const higherSecondary = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: exhaustedCur,
    requiredModelIds: ["gemini-4-neon", "claude-opus-5-6"],
    candidates: [
      standby("lower", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR, 1, 0.90, 0.90)),
      standby("fuller", withNullClaude(NOW + 180 * MIN, NOW + 72 * HOUR, 1, 1.0, 0.95)),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(higherSecondary.action, "switch");
  assert.equal(higherSecondary.targetAccountId, "lower");
  assert.equal(higherSecondary.reasonCode, "earliest-weekly-reset");

  // Sub-100% window missing resetAt must NOT be treated as unstarted (shortResetAt stays undefined -> sorts behind dated ties):
  const partialMissing = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: exhaustedCur,
    requiredModelIds: ["gemini-4-neon", "claude-opus-5-6"],
    candidates: [
      standby("early-broken", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR, 0.5)),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(partialMissing.audits[0]?.shortResetAt, undefined);
  assert.equal(partialMissing.audits[0]?.shortRemaining, 0.5);
});

test("QuotaStore upgrades active scheduled refresh to manual and fires per-account progress callbacks", async () => {
  let progressCalls = 0;
  const store = new QuotaStore({
    async listAccounts() {
      return [
        { id: "a1", email: "a1@example.test", name: null, disabled: false, quota: null },
        { id: "a2", email: "a2@example.test", name: null, disabled: false, quota: null },
      ];
    },
    async fetchQuota() {
      await new Promise((r) => setTimeout(r, 25));
      return {
        lastUpdated: Math.floor(NOW / 1000),
        subscriptionTier: "PRO",
        forbidden: false,
        models: [],
        groups: [{ name: "Gemini Models", buckets: [
          { id: "gemini-5h", window: "5h", remainingFraction: 0.8, resetTime: new Date(NOW + HOUR).toISOString(), observedAt: NOW },
        ] }],
      };
    },
  }, { now: () => NOW, onProgress: () => { progressCalls++; } });

  await store.syncAccounts();
  const scheduled = store.refreshAll("scheduled");
  assert.ok(scheduled);
  assert.equal(store.refreshView()?.origin, "scheduled");

  const upgraded = store.refreshAll("manual");
  assert.equal(upgraded, scheduled);
  assert.equal(store.refreshView()?.origin, "manual");
  await upgraded;
  assert.ok(progressCalls >= 4);
  assert.equal(store.refreshView()?.status, "complete");
});

test("ManagedBackend maps aborted body reads to TIMEOUT/UNKNOWN_RESULT and clears authorization even if cancel fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "backend-abort-"));
  try {
    const toolsDir = join(dir, "managed-tools");
    const dataDir = join(toolsDir, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(toolsDir, "deployment.json"), JSON.stringify({
      version: "5.0.4",
      sha256: "0".repeat(64),
    }));
    await writeFile(join(dataDir, "gui_config.json"), JSON.stringify({
      auto_refresh: false,
      startup_refresh: false,
      scheduled_warmup: { enabled: false },
      proxy: {
        allow_lan_access: false,
        auth_mode: "strict",
        port: 19999,
        api_key: "a".repeat(32),
      },
    }));

    const backend = new ManagedBackend(dir, {
      adoptExisting: true,
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/accounts")) {
          return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
        }
        if (url.endsWith("/quota")) {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"quota_groups":['));
            },
          });
          return new Response(stream as unknown as NonNullable<ConstructorParameters<typeof Response>[0]>, { status: 200 });
        }
        if (url.endsWith("/oauth/prepare")) {
          return new Response(JSON.stringify({
            url: "https://accounts.google.com/o/oauth2/v2/auth?state=s1&redirect_uri=http%3A%2F%2F127.0.0.1%3A19999%2Foauth-callback",
          }), { status: 200 });
        }
        if (url.endsWith("/oauth/cancel")) {
          return new Response("boom", { status: 500 });
        }
        return new Response("", { status: 404 });
      },
    });

    await assert.rejects(
      () => backend.fetchQuota("acct-1", 40),
      (err: unknown) => err instanceof BackendError && err.code === "TIMEOUT" && err.temporary === true,
    );

    await backend.beginAuthorization();
    assert.equal(backend.hasActiveAuthorization(), true);
    await assert.rejects(
      () => backend.cancelAuthorization(),
      (err: unknown) => err instanceof BackendError && err.code === "UNKNOWN_RESULT",
    );
    assert.equal(backend.hasActiveAuthorization(), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ManagedBackend classifies HTTP 429 and nested undici timeout causes as temporary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "backend-transient-"));
  try {
    const toolsDir = join(dir, "managed-tools");
    const dataDir = join(toolsDir, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(toolsDir, "deployment.json"), JSON.stringify({
      version: "5.0.4",
      sha256: "0".repeat(64),
    }));
    await writeFile(join(dataDir, "gui_config.json"), JSON.stringify({
      auto_refresh: false,
      startup_refresh: false,
      scheduled_warmup: { enabled: false },
      proxy: {
        allow_lan_access: false,
        auth_mode: "strict",
        port: 19998,
        api_key: "b".repeat(32),
      },
    }));

    let mode: "429" | "undici" = "429";
    const backend = new ManagedBackend(dir, {
      adoptExisting: true,
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/accounts")) {
          return new Response(JSON.stringify({ accounts: [] }), { status: 200 });
        }
        if (mode === "429") {
          return new Response("too many requests", { status: 429 });
        }
        const inner = Object.assign(new Error("headers timeout"), { code: "UND_ERR_HEADERS_TIMEOUT", name: "HeadersTimeoutError" });
        throw Object.assign(new TypeError("fetch failed"), { cause: new Error("wrapped", { cause: inner }) });
      },
    });

    await assert.rejects(
      () => backend.fetchQuota("acct-1", 1000),
      (err: unknown) => err instanceof BackendError && err.code === "UNAVAILABLE" && err.temporary === true,
    );

    mode = "undici";
    await assert.rejects(
      () => backend.fetchQuota("acct-1", 1000),
      (err: unknown) => err instanceof BackendError && err.code === "UNAVAILABLE" && err.temporary === true,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("electAccount rejects stale prior quota as current-state-unverified, while synthetic zero quota allows fallback for any demanded group", () => {
  const staleCurrent = makeQuota(0, 0.5, { observedAt: NOW - 10 * MIN });
  const candidates = [
    standby("b", makeQuota(0.8, 0.8, { r5h: NOW + 30 * MIN })),
    standby("c", makeQuota(0.9, 0.9, { r5h: NOW + 60 * MIN })),
  ];

  const staleBlocked = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: staleCurrent,
    requiredModelIds: ["claude-opus-5-5"],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    excludedAccountIds: ["b"],
    forceZeroSwitch: true,
  });
  assert.equal(staleBlocked.action, "wait");
  assert.equal(staleBlocked.reasonCode, "current-state-unverified");

  const syntheticPrior: ReturnType<typeof makeQuota> = {
    fetchedAt: NOW,
    tier: "PRO",
    isPro: true,
    forbidden: false,
    restricted: false,
    modelNames: new Set(),
    groups: [
      {
        groupId: "gemini",
        name: "Gemini Models",
        w5h: { remaining: 0, resetAt: NOW + MIN, observedAt: NOW },
        weekly: { remaining: 0, resetAt: NOW + MIN, observedAt: NOW },
      },
      {
        groupId: "claude-gpt",
        name: "Claude and GPT models",
        w5h: { remaining: 0, resetAt: NOW + MIN, observedAt: NOW },
        weekly: { remaining: 0, resetAt: NOW + MIN, observedAt: NOW },
      },
    ],
  };

  const fallback = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: syntheticPrior,
    requiredModelIds: ["claude-opus-5-5"],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    excludedAccountIds: ["b"],
    forceZeroSwitch: true,
  });
  assert.equal(fallback.action, "switch");
  assert.equal(fallback.targetAccountId, "c");
  assert.deepEqual(fallback.requiredGroups, ["claude-gpt"]);
});

test("triggers idle-soft switch at 5h <= 5% when idle with ample candidate, and stays keep at 6% or when busy", () => {
  const ample = [standby("b", makeQuota(0.9, 0.9))];

  // 5h = 5% + idleSoftSwitchEligible: true -> idle-soft switch
  const soft = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.05, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates: ample,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(soft.action, "switch");
  assert.equal(soft.switchMode, "idle-soft");
  assert.equal(soft.pressure, "low");
  assert.equal(soft.confirmedZero, false);
  assert.equal(soft.reasonCode, "idle-soft-switch");
  assert.equal(soft.targetAccountId, "b");

  // 5h = 6% + idle -> still keep (prefetch-only)
  const above5 = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.06, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates: ample,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(above5.action, "keep");
  assert.equal(above5.pressure, "low");
  assert.equal(above5.reasonCode, "prefetch-only");

  // 5h = 5% + busy (idleSoftSwitchEligible: false) -> still keep
  const busy = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.05, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates: ample,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: false,
  });
  assert.equal(busy.action, "keep");
  assert.equal(busy.pressure, "low");
  assert.equal(busy.reasonCode, "prefetch-only");
});

test("enforces asymmetric weekly <= 1% soft-switch threshold vs 5h <= 5%", () => {
  const ample = [standby("b", makeQuota(0.9, 0.9))];

  // weekly = 3%, 5h = 50% -> does NOT trigger soft switch
  const weeklyAt3 = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.5, 0.03),
    requiredModelIds: ["gemini-4-neon"],
    candidates: ample,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(weeklyAt3.action, "keep");
  assert.equal(weeklyAt3.pressure, "low");
  assert.equal(weeklyAt3.reasonCode, "prefetch-only");

  // weekly = 1%, 5h = 50% + idle -> triggers soft switch
  const weeklyAt1 = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.5, 0.01),
    requiredModelIds: ["gemini-4-neon"],
    candidates: ample,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(weeklyAt1.action, "switch");
  assert.equal(weeklyAt1.switchMode, "idle-soft");
  assert.equal(weeklyAt1.targetAccountId, "b");
});

test("soft-switch hysteresis avoids low-headroom lock-in and respects cooldown", () => {
  // Candidates only have 15% 5h or 3% weekly -> keep with soft-switch-no-headroom
  const lowHeadroom = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.04, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("low-5h", makeQuota(0.15, 0.9)),
      standby("low-wk", makeQuota(0.9, 0.03)),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(lowHeadroom.action, "keep");
  assert.equal(lowHeadroom.pressure, "low");
  assert.equal(lowHeadroom.reasonCode, "soft-switch-no-headroom");

  // Cooldown blocks soft switch (non-zero)
  const cooled = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.04, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("b", makeQuota(0.9, 0.9))],
    cooldown: { until: NOW + 60_000, departedAccountIds: ["x"] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(cooled.action, "wait");
  assert.equal(cooled.reasonCode, "cooldown");
});

test("canUseFastPathSwitch accepts <= 5m fresh cache and rejects stale, crossed-reset, restricted, or non-switch decisions", () => {
  const freshCache = [standby("b", makeQuota(0.8, 0.8, { observedAt: NOW - 4 * MIN }), "cache")];
  const decision = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: freshCache,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.switchMode, "hard");
  assert.equal(canUseFastPathSwitch(decision, freshCache, NOW), true);

  // Older than 5 minutes -> false
  const staleCache = [standby("b", makeQuota(0.8, 0.8, { observedAt: NOW - FAST_SWITCH_CACHE_MAX_AGE_MS - 1_000 }), "cache")];
  assert.equal(canUseFastPathSwitch(decision, staleCache, NOW), false);

  // Crossed resetAt boundary -> false
  const crossedReset = [standby("b", makeQuota(0.8, 0.8, { observedAt: NOW - 2 * MIN, r5h: NOW - 1_000 }), "cache")];
  assert.equal(canUseFastPathSwitch(decision, crossedReset, NOW), false);

  // Restricted target -> false
  const restrictedQuota = makeQuota(0.8, 0.8, { observedAt: NOW - MIN });
  restrictedQuota.restricted = true;
  assert.equal(canUseFastPathSwitch(decision, [standby("b", restrictedQuota, "cache")], NOW), false);

  // Non-switch decision -> false
  const keepDecision = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.5, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: freshCache,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(canUseFastPathSwitch(keepDecision, freshCache, NOW), false);
});

test("treats 100% and 98% as the same 2% tier (including IEEE 754 subtraction) while separating >= 2.1% gaps", () => {
  // 1.0 - 0.98 === 0.020000000000000018 in IEEE 754; must still fall within the 2% tier.
  const sameTier = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("a100", makeQuota(1.0, 0.70, { r5h: NOW + 10 * MIN })),
      standby("a98", makeQuota(0.98, 0.95, { r5h: NOW + 180 * MIN })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(sameTier.action, "switch");
  assert.equal(sameTier.targetAccountId, "a98");
  assert.equal(sameTier.reasonCode, "highest-weekly-among-earliest-reset");

  // 2.1% 5h gap (1.0 vs 0.979) exceeds the 2% tier, but v0.7.0 ranks WEEKLY first:
  // the 100%-weekly account wins within the shared weekly-reset tier.
  const outsideTier = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("a100", makeQuota(1.0, 0.50, { r5h: NOW + 180 * MIN })),
      standby("a979", makeQuota(0.979, 1.0, { r5h: NOW + 10 * MIN })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(outsideTier.action, "switch");
  assert.equal(outsideTier.targetAccountId, "a979");
  assert.equal(outsideTier.reasonCode, "highest-weekly-among-earliest-reset");
});

test("ignores upstream full-quota micro-noise and prefers truly full weekly account across electAccount and previewStandbyCandidate", () => {
  const candidates = [
    standby("n03", makeQuota(0.9998465, 0.7425012, { r5h: NOW + 14 * MIN, rWeekly: NOW + 120 * HOUR }), "cache"),
    standby("shuyan", makeQuota(0.99981076, 0.7488786, { r5h: NOW + 13 * MIN, rWeekly: NOW + 120 * HOUR }), "cache"),
    standby("n04", makeQuota(0.9997839, 0.9997787, { r5h: NOW + 15 * MIN, rWeekly: NOW + 120 * HOUR }), "cache"),
    standby("n02", makeQuota(0.99973065, 0.61977774, { r5h: NOW + 12 * MIN, rWeekly: NOW + 120 * HOUR }), "cache"),
  ];

  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "n04");
  assert.equal(decision.standbyAccountId, "shuyan");
  assert.equal(decision.reasonCode, "highest-weekly-among-earliest-reset");

  const preview = previewStandbyCandidate({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.27, 0.82),
    requiredModelIds: ["gemini-4-neon"],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(preview?.accountId, "n04");
  assert.equal(preview?.reasonCode, "highest-weekly-among-earliest-reset");

  // Two noisy dual-full candidates must tiebreak by earlier reset / LRU instead of noise.
  const dualFull = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("full-late", makeQuota(0.99985, 0.99985, { r5h: NOW + 90 * MIN, rWeekly: NOW + 48 * HOUR })),
      standby("full-early", makeQuota(0.99978, 0.99978, { r5h: NOW + 15 * MIN, rWeekly: NOW + 48 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(dualFull.targetAccountId, "full-early");
  assert.equal(dualFull.reasonCode, "weekly-reset-and-quota-tiebreak");
});

test("prevents non-transitive chaining across all input permutations when ranking top bands", () => {
  const a = standby("A", makeQuota(1.00, 0.50, { r5h: NOW + 60 * MIN }));
  const b = standby("B", makeQuota(0.985, 0.70, { r5h: NOW + 90 * MIN }));
  const c = standby("C", makeQuota(0.97, 0.99, { r5h: NOW + 30 * MIN }));
  const perms = [
    [a, b, c], [a, c, b], [b, a, c],
    [b, c, a], [c, a, b], [c, b, a],
  ];
  for (const list of perms) {
    const decision = electAccount({
      now: NOW,
      currentAccountId: "cur",
      currentQuota: makeQuota(0, 0.5),
      requiredModelIds: ["gemini-4-neon"],
      candidates: list,
      cooldown: { until: 0, departedAccountIds: [] },
      lastUsedAt: {},
    });
    // v0.7.0: all weekly resets share the 48h tier; C has the highest weekly remaining (0.99),
    // then B (0.70) outranks A (0.50) for standby — independent of input order.
    assert.equal(decision.targetAccountId, "C");
    assert.equal(decision.standbyAccountId, "B");
    assert.equal(decision.reasonCode, "highest-weekly-among-earliest-reset");
  }
});

test("R10 方案 2 契约调整: sub-10% 5h / sub-5% weekly residuals drop to tier-3 bottleneck fallback instead of hijacking", () => {
  // R10 方案 2 契约调整：旧规则下 0.1% 5h 的满周号借「周额度优先 + 早重置」抢赢（b01pct），
  // 残血周号 likewise 借早重置抢位。方案 2 将 5h < 10% 或 weekly <= 5% 的 eligible 号一律归入
  // 第三梯队残血兜底池：健康号存在时绝不抢赢；全残血时按剩余瓶颈能力降序兜底（low-headroom-fallback）。
  const low5h = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("a2pct", makeQuota(0.02, 0.50, { r5h: NOW + 120 * MIN })),
      standby("b01pct", makeQuota(0.001, 1.00, { r5h: NOW + 10 * MIN })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  // 两候选 5h 均 < 10% → 全池第三梯队；瓶颈 min(weekly,5h)：a2pct=0.02 > b01pct=0.001。
  assert.equal(low5h.targetAccountId, "a2pct");
  assert.equal(low5h.reasonCode, "low-headroom-fallback");

  const lowWeekly = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("wk2pct", makeQuota(1.0, 0.02, { r5h: NOW + 120 * MIN })),
      standby("wk01pct", makeQuota(1.0, 0.001, { r5h: NOW + 10 * MIN })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  // 两候选 weekly 均 <= 5% → 第三梯队；瓶颈 0.02 > 0.001，wk2pct 兜底胜出（目标不变，原因码更新）。
  assert.equal(lowWeekly.targetAccountId, "wk2pct");
  assert.equal(lowWeekly.reasonCode, "low-headroom-fallback");
});

test("computes nextRecoveryAt from the latest exhausted window per candidate and omits blockedUntil if any zero window lacks resetAt", () => {
  const curExhausted = makeQuota(0, 0, { r5h: NOW + 240 * MIN, rWeekly: NOW + 72 * HOUR });
  const bothZero = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: curExhausted,
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("cand-both", makeQuota(0, 0, { r5h: NOW + 10 * MIN, rWeekly: NOW + 48 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(bothZero.action, "wait");
  assert.equal(bothZero.reasonCode, "no-eligible-account");
  assert.equal(bothZero.nextRecoveryAt, NOW + 48 * HOUR);

  // If weekly is 0% with null resetAt while 5h is 0% with an early reset, candidate must NOT report the early 5h reset as blockedUntil.
  const currentHealthyEnoughReset = makeQuota(0, 0.5, { r5h: NOW + 120 * MIN });
  const missingWeeklyReset = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: currentHealthyEnoughReset,
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("cand-null-wk", makeQuota(0, 0, { r5h: NOW + 10 * MIN, rWeekly: null })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(missingWeeklyReset.action, "wait");
  assert.equal(missingWeeklyReset.nextRecoveryAt, NOW + 120 * MIN);

  // Symmetric check on currentAccount: 5h=0 (10m) and weekly=0 (null) must NOT mislead nextRecoveryAt to 10m.
  const currentMissingWeekly = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0, { r5h: NOW + 10 * MIN, rWeekly: null }),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("cand-later", makeQuota(0, 0.5, { r5h: NOW + 36 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(currentMissingWeekly.action, "wait");
  assert.equal(currentMissingWeekly.nextRecoveryAt, NOW + 36 * HOUR);
});

/* ------------------------- v0.7.0 批注 3 weekly-reset-first coverage ------------------------- */

const DAY = 24 * HOUR;

test("v0.7.0 constants and effectiveWeeklyResetAt anchor rules", () => {
  assert.equal(WEEKLY_WINDOW_MS, 7 * 24 * 60 * 60_000);
  assert.equal(WEEKLY_RESET_TIER_TOLERANCE_MS, 24 * 60 * 60_000);
  // Finite reported reset is authoritative.
  assert.equal(effectiveWeeklyResetAt({ weeklyResetAt: NOW + 3 * HOUR }, NOW), NOW + 3 * HOUR);
  // Unstarted full account anchors one full weekly window away.
  assert.equal(effectiveWeeklyResetAt({ weeklyResetAt: undefined, weeklyRemaining: 1 }, NOW), NOW + WEEKLY_WINDOW_MS);
  assert.equal(effectiveWeeklyResetAt({ weeklyRemaining: 1 }, NOW), NOW + WEEKLY_WINDOW_MS);
  // Partial quota without a reset reading has no trustworthy anchor.
  assert.equal(effectiveWeeklyResetAt({ weeklyRemaining: 0.5 }, NOW), undefined);
  assert.equal(effectiveWeeklyResetAt({}, NOW), undefined);
  // Non-finite reported values fall back to the remaining-based rule.
  assert.equal(effectiveWeeklyResetAt({ weeklyResetAt: Number.NaN, weeklyRemaining: 1 }, NOW), NOW + WEEKLY_WINDOW_MS);
  assert.equal(effectiveWeeklyResetAt({ weeklyResetAt: Number.POSITIVE_INFINITY, weeklyRemaining: 0.4 }, NOW), undefined);
});

test("v0.7.0 ①: a weekly reset >24h earlier wins even when its weekly remaining is slightly lower", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("early-lowwk", makeQuota(0.9, 0.80, { rWeekly: NOW + 10 * HOUR })),
      standby("late-highwk", makeQuota(0.9, 0.95, { rWeekly: NOW + 60 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "early-lowwk");
  assert.equal(decision.reasonCode, "earliest-weekly-reset");
});

test("v0.7.0 ②: weekly resets <=24h apart share one tier and the higher weekly remaining wins", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("reset-10h-lowwk", makeQuota(0.9, 0.60, { rWeekly: NOW + 10 * HOUR })),
      standby("reset-12h-highwk", makeQuota(0.9, 0.90, { rWeekly: NOW + 12 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "reset-12h-highwk");
  assert.equal(decision.reasonCode, "highest-weekly-among-earliest-reset");

  // Exactly 24h apart still shares the tier (boundary inclusive via FLOAT_EPS).
  const boundary = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("reset-24h-lowwk", makeQuota(0.9, 0.60, { rWeekly: NOW + 24 * HOUR })),
      standby("reset-48h-highwk", makeQuota(0.9, 0.90, { rWeekly: NOW + 48 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(boundary.targetAccountId, "reset-48h-highwk");
  assert.equal(boundary.reasonCode, "highest-weekly-among-earliest-reset");
});

test("v0.7.0 ③: unstarted 100% accounts anchor at now+7d — lose to a 2d reset, beat a ~7d reset with less quota", () => {
  const losesToTwoDayReset = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("unstarted-full", makeQuota(1, 1, { r5h: null, rWeekly: null })),
      standby("two-day-reset", makeQuota(0.9, 0.9, { rWeekly: NOW + 2 * DAY })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(losesToTwoDayReset.action, "switch");
  assert.equal(losesToTwoDayReset.targetAccountId, "two-day-reset");
  assert.equal(losesToTwoDayReset.reasonCode, "earliest-weekly-reset");

  const beatsSevenDayLowQuota = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("unstarted-full", makeQuota(1, 1, { r5h: null, rWeekly: null })),
      standby("seven-day-lowwk", makeQuota(0.9, 0.5, { rWeekly: NOW + 7 * DAY })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(beatsSevenDayLowQuota.action, "switch");
  assert.equal(beatsSevenDayLowQuota.targetAccountId, "unstarted-full");
  assert.equal(beatsSevenDayLowQuota.reasonCode, "highest-weekly-among-earliest-reset");
});

test("v0.7.0 ④: with weekly-reset and weekly quota both tied, the higher 5h remaining wins", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("low5h", makeQuota(0.60, 0.80, { rWeekly: NOW + 24 * HOUR })),
      standby("high5h", makeQuota(0.90, 0.80, { rWeekly: NOW + 30 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "high5h");
  assert.equal(decision.reasonCode, "highest-5h-among-max-weekly");
});

test("v0.7.0 ⑤: previewStandbyCandidate and electAccount agree under the new ordering", () => {
  const candidates = [
    standby("early-lowwk", makeQuota(0.9, 0.80, { rWeekly: NOW + 10 * HOUR }), "cache"),
    standby("late-highwk", makeQuota(0.9, 0.95, { rWeekly: NOW + 60 * HOUR }), "cache"),
    standby("mid", makeQuota(0.9, 0.85, { rWeekly: NOW + 12 * HOUR }), "cache"),
  ];
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  const preview = previewStandbyCandidate({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.9, 0.9),
    requiredModelIds: ["gemini-4-neon"],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  // early(10h) and mid(12h) share the earliest reset tier; late(60h) is outside it.
  // Within the tier, mid has the highest weekly remaining.
  assert.equal(decision.targetAccountId, "mid");
  assert.equal(decision.reasonCode, "highest-weekly-among-earliest-reset");
  assert.equal(preview?.accountId, decision.targetAccountId);
  assert.equal(preview?.reasonCode, decision.reasonCode);
  assert.equal(preview?.reasonText, "周重置同档，周剩余最多");
});

test("v0.7.0 ⑥: a pool with no finite weekly reset anchors degrades to quota ranking without breaking", () => {
  // Partial quotas without reset readings: no effective anchor anywhere -> whole pool stays.
  const partialPool = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("p-lowwk", makeQuota(0.9, 0.5, { r5h: null, rWeekly: null })),
      standby("p-highwk", makeQuota(0.8, 0.6, { r5h: null, rWeekly: null })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(partialPool.action, "switch");
  assert.equal(partialPool.targetAccountId, "p-highwk");
  assert.equal(partialPool.reasonCode, "highest-weekly-among-earliest-reset");

  // All-unstarted full pool: every anchor is now+7d, quota tie-breaks still work.
  const fullPool = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("full-a", makeQuota(0.7, 1, { r5h: null, rWeekly: null })),
      standby("full-b", makeQuota(0.9, 1, { r5h: null, rWeekly: null })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(fullPool.action, "switch");
  assert.equal(fullPool.targetAccountId, "full-b");
  assert.equal(fullPool.reasonCode, "highest-5h-among-max-weekly");
});

/* ------------------------- R10 方案 2 三梯队选号回归 coverage ------------------------- */

test("R10 方案 2 constants and the single soft-headroom authority", () => {
  assert.equal(CANDIDATE_MIN_WEEKLY, 0.05);
  assert.equal(CANDIDATE_MIN_5H, 0.10);
  assert.equal(PRIMARY_MIN_WEEKLY, 0.20);
  assert.equal(PRIMARY_MIN_5H, 0.15);
  assert.equal(EXPIRING_SOON_WINDOW_MS, 48 * 60 * 60_000);
  assert.equal(IDLE_SOFT_SWITCH_MIN_CANDIDATE_WEEKLY, CANDIDATE_MIN_WEEKLY);
  // 软切余量权威：5h >= 20% 且 weekly 严格 > 5%（FLOAT_EPS 守卫边界）。
  assert.equal(hasSoftSwitchCandidateHeadroom(0.20, 0.06), true);
  assert.equal(hasSoftSwitchCandidateHeadroom(0.20, 0.05), false);
  assert.equal(hasSoftSwitchCandidateHeadroom(0.19, 0.9), false);
  assert.equal(hasSoftSwitchCandidateHeadroom(undefined, undefined), false);
});

test("R10 方案 2 ①: weekly = 5% (boundary equal) and 3% never hijack a healthy account via early reset", () => {
  const candidates = [
    standby("residual-5pct", makeQuota(0.5, 0.05, { rWeekly: NOW + 1 * HOUR })),
    standby("residual-3pct", makeQuota(0.5, 0.03, { rWeekly: NOW + 2 * HOUR })),
    standby("healthy-late", makeQuota(0.5, 0.60, { rWeekly: NOW + 72 * HOUR })),
  ];
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "healthy-late");
  // 残血号仍 eligible（两窗口均 > 0），但归入第三梯队，健康号存在时绝不获胜。
  assert.equal(decision.audits.find((a) => a.accountId === "residual-5pct")?.eligible, true);
  assert.equal(decision.audits.find((a) => a.accountId === "residual-3pct")?.eligible, true);
  const preview = previewStandbyCandidate({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.9, 0.9),
    requiredModelIds: ["gemini-4-neon"],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(preview?.accountId, "healthy-late");
});

test("R10 方案 2 ②: weekly = 60% with 5h = 2% cannot hijack a healthy 5h >= 15% account; 5h = 10% boundary is healthy", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("hijack-5h2pct", makeQuota(0.02, 0.60, { rWeekly: NOW + 1 * HOUR })),
      standby("healthy-5h50", makeQuota(0.50, 0.50, { rWeekly: NOW + 96 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "healthy-5h50");

  // 5h 恰好 10% 为健康（第二梯队，重置 96h > 48h）；9.9% 为残血——早重置也不能抢赢。
  const boundary = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("h5h10", makeQuota(0.10, 0.60, { rWeekly: NOW + 96 * HOUR })),
      standby("h5h99", makeQuota(0.099, 0.90, { rWeekly: NOW + 1 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(boundary.action, "switch");
  assert.equal(boundary.targetAccountId, "h5h10");
});

test("R10 方案 2 ③: a 24h-expiring weekly = 8% / 5h = 20% account joins tier 1 and beats later-reset big accounts", () => {
  const expiring = standby("expiring-8pct", makeQuota(0.20, 0.08, { rWeekly: NOW + 20 * HOUR }));
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      expiring,
      standby("big-late", makeQuota(0.90, 0.90, { rWeekly: NOW + 5 * DAY })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "expiring-8pct");
  assert.equal(decision.reasonCode, "earliest-weekly-reset");

  // 已开表快重置的临期号优先，不轻易提前激活未开表满血号（锚定 now+7d）。
  const vsUnstarted = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      expiring,
      standby("unstarted-full", makeQuota(1, 1, { r5h: null, rWeekly: null })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(vsUnstarted.action, "switch");
  assert.equal(vsUnstarted.targetAccountId, "expiring-8pct");
  assert.equal(vsUnstarted.reasonCode, "earliest-weekly-reset");
});

test("R10 方案 2 ④: a 72h-reset weekly = 8% / 5h = 80% tail account stays tier 2 and loses to a tier-1 primary", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("tail-72h", makeQuota(0.80, 0.08, { rWeekly: NOW + 72 * HOUR })),
      standby("primary-90", makeQuota(0.90, 0.90, { rWeekly: NOW + 96 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  // 尾料重置更早（72h < 96h）但梯队优先于重置档：主力号仍在第一梯队获胜。
  assert.equal(decision.targetAccountId, "primary-90");
  assert.equal(decision.reasonCode, "earliest-weekly-reset");
});

test("R10 方案 2 ④b: the 48h expiring window is boundary-inclusive (48h joins tier 1, 48h+1m stays tier 2)", () => {
  const at48 = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("edge-48h", makeQuota(0.20, 0.08, { rWeekly: NOW + 48 * HOUR })),
      standby("primary-late", makeQuota(0.90, 0.90, { rWeekly: NOW + 96 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(at48.action, "switch");
  assert.equal(at48.targetAccountId, "edge-48h");

  const beyond48 = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("edge-48h1m", makeQuota(0.20, 0.08, { rWeekly: NOW + 48 * HOUR + 1 * MIN })),
      standby("primary-late", makeQuota(0.90, 0.90, { rWeekly: NOW + 96 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(beyond48.action, "switch");
  assert.equal(beyond48.targetAccountId, "primary-late");
});

test("R10 方案 2 ⑤: with tier 1 empty the election degrades to tier 2 and keeps the core order inside it", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("t2-low", makeQuota(0.50, 0.08, { rWeekly: NOW + 5 * DAY })),
      standby("t2-high", makeQuota(0.60, 0.12, { rWeekly: NOW + 6 * DAY })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  // 两号均健康但非主力、重置 > 48h → 第二梯队；重置同档（24h 内）→ 周剩余最多者胜。
  assert.equal(decision.targetAccountId, "t2-high");
  assert.equal(decision.reasonCode, "highest-weekly-among-earliest-reset");
});

test("R10 方案 2 ⑥: an all-residual pool keeps idle-soft (keep) while hard switch falls back by bottleneck capacity", () => {
  const residualPool = [
    standby("r-wk4", makeQuota(0.40, 0.04, { rWeekly: NOW + 10 * HOUR })),
    standby("r-5h8", makeQuota(0.08, 0.50, { rWeekly: NOW + 5 * HOUR })),
    standby("r-wk3", makeQuota(0.30, 0.03, { rWeekly: NOW + 1 * HOUR })),
  ];
  const soft = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.04, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates: residualPool,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(soft.action, "keep");
  assert.equal(soft.reasonCode, "soft-switch-no-headroom");

  const hard = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: residualPool,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(hard.action, "switch");
  assert.equal(hard.switchMode, "hard");
  // 瓶颈 min(weekly,5h)：r-5h8=0.08 > r-wk4=0.04 > r-wk3=0.03；最早重置的 r-wk3 不再抢位。
  assert.equal(hard.targetAccountId, "r-5h8");
  assert.equal(hard.standbyAccountId, "r-wk4");
  assert.equal(hard.reasonCode, "low-headroom-fallback");
  assert.equal(hard.reasonText, "健康备用号均不足，兜底切换至剩余额度最多的备用账号。");

  // 瓶颈同值时按 weekly 降序再决胜（早重置不再插队）。
  const tie = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("tie-lowwk", makeQuota(0.50, 0.04, { rWeekly: NOW + 2 * HOUR })),
      standby("tie-highwk", makeQuota(0.04, 0.50, { rWeekly: NOW + 10 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(tie.action, "switch");
  assert.equal(tie.targetAccountId, "tie-highwk");
  assert.equal(tie.reasonCode, "low-headroom-fallback");
});

test("R10 方案 2: idle-soft weekly admission is strictly > 5% (5% excluded, 6% admitted) and never enters tier 3", () => {
  const at5 = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.04, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("wk5", makeQuota(0.9, 0.05))],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(at5.action, "keep");
  assert.equal(at5.reasonCode, "soft-switch-no-headroom");

  const above5 = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0.04, 0.8),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("wk6", makeQuota(0.9, 0.06))],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(above5.action, "switch");
  assert.equal(above5.switchMode, "idle-soft");
  assert.equal(above5.targetAccountId, "wk6");
});

test("R10 方案 2 ⑦: previewStandbyCandidate matches electAccount exactly across all three tier boundaries", () => {
  const pools: Array<{ name: string; candidates: StandbySample[] }> = [
    {
      name: "tier1-primary-vs-residual",
      candidates: [
        standby("residual-5pct", makeQuota(0.5, 0.05, { rWeekly: NOW + 1 * HOUR })),
        standby("healthy-late", makeQuota(0.5, 0.60, { rWeekly: NOW + 72 * HOUR })),
      ],
    },
    {
      name: "tier1-expiring",
      candidates: [
        standby("expiring-8pct", makeQuota(0.20, 0.08, { rWeekly: NOW + 20 * HOUR })),
        standby("big-late", makeQuota(0.90, 0.90, { rWeekly: NOW + 5 * DAY })),
      ],
    },
    {
      name: "tier1-over-tier2",
      candidates: [
        standby("tail-72h", makeQuota(0.80, 0.08, { rWeekly: NOW + 72 * HOUR })),
        standby("primary-90", makeQuota(0.90, 0.90, { rWeekly: NOW + 96 * HOUR })),
      ],
    },
    {
      name: "tier2-only",
      candidates: [
        standby("t2-low", makeQuota(0.50, 0.08, { rWeekly: NOW + 5 * DAY })),
        standby("t2-high", makeQuota(0.60, 0.12, { rWeekly: NOW + 6 * DAY })),
      ],
    },
    {
      name: "tier3-fallback",
      candidates: [
        standby("r-wk4", makeQuota(0.40, 0.04, { rWeekly: NOW + 10 * HOUR })),
        standby("r-5h8", makeQuota(0.08, 0.50, { rWeekly: NOW + 5 * HOUR })),
        standby("r-wk3", makeQuota(0.30, 0.03, { rWeekly: NOW + 1 * HOUR })),
      ],
    },
  ];
  for (const { name, candidates } of pools) {
    const decision = electAccount({
      now: NOW,
      currentAccountId: "cur",
      currentQuota: makeQuota(0, 0.5),
      requiredModelIds: ["gemini-4-neon"],
      candidates,
      cooldown: { until: 0, departedAccountIds: [] },
      lastUsedAt: {},
    });
    const preview = previewStandbyCandidate({
      now: NOW,
      currentAccountId: "cur",
      currentQuota: makeQuota(0.9, 0.9),
      requiredModelIds: ["gemini-4-neon"],
      candidates,
      cooldown: { until: 0, departedAccountIds: [] },
      lastUsedAt: {},
    });
    assert.equal(decision.action, "switch", name);
    assert.equal(preview?.accountId, decision.targetAccountId, name);
    assert.equal(preview?.reasonCode, decision.reasonCode, name);
  }

  // 第三梯队预览文案为明确的残血兜底标签。
  const tier3Preview = previewStandbyCandidate({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.9, 0.9),
    requiredModelIds: ["gemini-4-neon"],
    candidates: pools[4]!.candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(tier3Preview?.reasonCode, "low-headroom-fallback");
  assert.equal(tier3Preview?.reasonText, "残血兜底（无 >5% 健康号）");
});

/* ------------------- v0.7.13 残血兜底约束（2026-12-17 事故回归） ------------------- */

test("v0.7.13: non-quota switch-failure exclusions disable the tier-3 residual fallback", () => {
  // 事故形态：健康号 b/c 因运行时故障被排除（非额度原因），只剩残血号 r。
  // 旧行为会 low-headroom-fallback 选中 r；新契约必须 wait，绝不烧掉残血号。
  const residual = standby("r", makeQuota(0.08, 0.50, { rWeekly: NOW + 5 * HOUR }));
  const decision = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0, 0),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("b", makeQuota(0.9, 0.9)), standby("c", makeQuota(0.95, 0.95)), residual],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    excludedAccountIds: ["b", "c"],
    excludedAccountReasons: { b: "target-runtime-not-ready", c: "target-auth-failed" },
    forceZeroSwitch: true,
  });
  assert.equal(decision.action, "wait");
  assert.equal(decision.reasonCode, "no-eligible-account");
  assert.equal(decision.audits.find((x) => x.accountId === "b")?.reason, "excluded-target-failed");

  // 即使残血号高于可用门槛，非额度失败排除仍然否决第三梯队。
  const aboveFloor = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0, 0),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("b", makeQuota(0.9, 0.9)), standby("r2", makeQuota(0.08, 0.04, { rWeekly: NOW + 5 * HOUR }))],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    excludedAccountIds: ["b"],
    excludedAccountReasons: { b: "target-write-failed" },
    forceZeroSwitch: true,
  });
  assert.equal(aboveFloor.action, "wait");
  assert.equal(aboveFloor.reasonCode, "no-eligible-account");
});

test("v0.7.13: quota-driven exclusions (target-not-fresh) still allow the tier-3 fallback", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0, 0),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("b", makeQuota(0.9, 0.9)), standby("r", makeQuota(0.08, 0.50, { rWeekly: NOW + 5 * HOUR }))],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    excludedAccountIds: ["b"],
    excludedAccountReasons: { b: "target-not-fresh" },
    forceZeroSwitch: true,
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "r");
  assert.equal(decision.reasonCode, "low-headroom-fallback");
});

test("v0.7.13: exclusions without a recorded reason fail closed (no tier-3 unlock)", () => {
  const decision = electAccount({
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0, 0),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("b", makeQuota(0.9, 0.9)), standby("r", makeQuota(0.08, 0.50, { rWeekly: NOW + 5 * HOUR }))],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    excludedAccountIds: ["b"],
    forceZeroSwitch: true,
  });
  assert.equal(decision.action, "wait");
  assert.equal(decision.reasonCode, "no-eligible-account");
});

test("v0.7.13: tier-3 usable floor rejects sub-1% residuals in either window (incident 0.97% weekly)", () => {
  const base = {
    now: NOW,
    currentAccountId: "a",
    currentQuota: makeQuota(0, 0),
    requiredModelIds: ["gemini-4-neon"],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    forceZeroSwitch: true,
  };
  // 事故账号形态：周剩 0.97%（< 1% 门槛），即使 5h 充裕也不得兜底。
  const incident = electAccount({ ...base, candidates: [standby("low-weekly", makeQuota(0.5, 0.0097))] });
  assert.equal(incident.action, "wait");
  assert.equal(incident.reasonCode, "no-eligible-account");

  const low5h = electAccount({ ...base, candidates: [standby("low-5h", makeQuota(0.001, 1.0))] });
  assert.equal(low5h.action, "wait");
  assert.equal(low5h.reasonCode, "no-eligible-account");

  // 双窗口均 >= 1% 的残血号仍可兜底（保留 R10 方案 2 的残血兜底语义）。
  const usable = electAccount({ ...base, candidates: [standby("ok", makeQuota(0.02, 0.02))] });
  assert.equal(usable.action, "switch");
  assert.equal(usable.targetAccountId, "ok");
  assert.equal(usable.reasonCode, "low-headroom-fallback");

  // 门槛边界：恰好 1% 允许（含浮点容差）。
  const boundary = electAccount({ ...base, candidates: [standby("edge", makeQuota(0.01, 0.01))] });
  assert.equal(boundary.action, "switch");
  assert.equal(boundary.targetAccountId, "edge");
});

test("v0.7.13: preview applies the same usable floor (no sub-1% residual preview)", () => {
  const preview = previewStandbyCandidate({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.9, 0.9),
    requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("low-weekly", makeQuota(0.5, 0.0097))],
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
  });
  assert.equal(preview, undefined);
});
