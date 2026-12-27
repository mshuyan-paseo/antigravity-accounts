import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canUseFastPathSwitch, electAccount, FAST_SWITCH_CACHE_MAX_AGE_MS,
  previewStandbyCandidate,
} from "../server/election.ts";
import {
  COLD_RECLAIM_HYSTERESIS_RATIO, DEFAULT_K_RESOLVER, K_DEFAULT, K_MAX, K_MIN, K_SAMPLE_WINDOW,
  RESIDUAL_MIN_R, SCORE_BETA, SCORE_C, SCORE_T0_HOURS, TOP_BAND_GAP_RATIO,
  resolveK, scoreAndRankAccounts, scoreFromAggregate, scoreQuotaPhysics, stableHostSlotHash,
} from "../server/election-scoring.ts";
import { BackendError, ManagedBackend } from "../server/managed-backend.ts";
import { QuotaStore, resolveGroupForModel, type NormalizedAccountQuota, type StandbySample } from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 10, 26, 5, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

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

function score(q: NormalizedAccountQuota, groups: readonly string[] = ["gemini"]): number {
  return scoreQuotaPhysics(q, groups, NOW, DEFAULT_K_RESOLVER).score;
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


test("R198 v5 取代旧 weekly-reset/weekly/5h 分档：物理评分同时计入更早重置、续航与周清理压力，等分按稳定主机槽位哈希而非旧 LRU", () => {
  // 1) Earlier weekly reset + ample effective run wins over a later bigger account.
  const byScore = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("early", makeQuota(0.9, 0.8, { r5h: NOW + 3 * HOUR, rWeekly: NOW + 10 * HOUR })),
      standby("late-big", makeQuota(1.0, 0.95, { r5h: NOW + 3 * HOUR, rWeekly: NOW + 72 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(byScore.action, "switch");
  assert.equal(byScore.targetAccountId, "early");
  assert.ok(score(makeQuota(0.9, 0.8, { r5h: NOW + 3 * HOUR, rWeekly: NOW + 10 * HOUR })) > score(makeQuota(1.0, 0.95, { r5h: NOW + 3 * HOUR, rWeekly: NOW + 72 * HOUR })));

  // 2) A near-reset account that still clears the return line wins through high urgency.
  const byUrgency = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("partial-near", makeQuota(0.90, 1.0, { r5h: NOW + 20 * MIN, rWeekly: NOW + 5 * HOUR })),
      standby("full-late", makeQuota(1.0, 0.90, { r5h: NOW + 180 * MIN, rWeekly: NOW + 72 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(byUrgency.targetAccountId, "partial-near");

  // 3) Equal physics is resolved by stable host-slot hash (hostId + accountId), never by LRU or input order.
  const sameA = makeQuota(0.9, 0.8, { r5h: NOW + 3 * HOUR, rWeekly: NOW + 24 * HOUR });
  const sameB = makeQuota(0.9, 0.8, { r5h: NOW + 3 * HOUR, rWeekly: NOW + 24 * HOUR });
  const ids = ["tie-late", "tie-early"];
  const expected = [...ids].sort((a, b) => stableHostSlotHash("local-host", a) < stableHostSlotHash("local-host", b) ? -1 : 1)[0];
  for (const [order, lastUsedAt] of [
    [[standby(ids[0]!, sameA), standby(ids[1]!, sameB)], { "tie-early": NOW - 10_000, "tie-late": NOW - 60_000 }],
    [[standby(ids[1]!, sameB), standby(ids[0]!, sameA)], { "tie-early": NOW - 60_000, "tie-late": NOW - 10_000 }],
  ] as const) {
    const tie = electAccount({
      now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
      candidates: order as unknown as StandbySample[], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: { ...lastUsedAt },
    });
    assert.equal(tie.targetAccountId, expected);
    assert.equal(tie.reasonCode, "stable-host-slot-stagger");
  }
  // Two identical sealed accounts are ordered deterministically within the reserve pool as well.
  const sealedA = makeQuota(1, 1, { r5h: null, rWeekly: null });
  const sealedB = makeQuota(1, 1, { r5h: null, rWeekly: null });
  const sealedExpected = [...ids].sort((a, b) => stableHostSlotHash("local-host", a) < stableHostSlotHash("local-host", b) ? -1 : 1)[0];
  const sealedPick = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby(ids[0]!, sealedA), standby(ids[1]!, sealedB)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    hostId: "local-host",
  });
  assert.equal(sealedPick.targetAccountId, sealedExpected);
  assert.equal(sealedPick.reasonCode, "unopened-full-reserve");
});

test("R198 v5: 未开封 100% 账号归入第二池保鲜，已启动 dated 账号优先（绝不由未开封新号抢占第一池）", () => {
  const undated = standby("undated", makeQuota(1, 1, { r5h: null, rWeekly: null }));
  const dated = standby("dated", makeQuota(0.7, 0.8, { r5h: NOW + 60 * MIN, rWeekly: NOW + 24 * HOUR }));
  for (const candidates of [[undated, dated], [dated, undated]]) {
    const decision = electAccount({
      now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5, { rWeekly: null }), requiredModelIds: ["gemini-4-neon"],
      candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    });
    assert.equal(decision.action, "switch");
    assert.equal(decision.targetAccountId, "dated");
    assert.equal(decision.audits.find((a) => a.accountId === "undated")?.pool, "reserved");
  }
  // A dated 100% account has its weekly clock started (resetAt present), so it is a started first-pool account.
  const startedFull = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5, { rWeekly: null }), requiredModelIds: ["gemini-4-neon"],
    candidates: [undated, standby("dated-full", makeQuota(1, 1, { r5h: NOW + 180 * MIN, rWeekly: NOW + 24 * HOUR }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(startedFull.targetAccountId, "dated-full");
  assert.equal(startedFull.reasonCode, "earlier-weekly-reset-full-run");
});

test("previewStandbyCandidate 只用缓存读数走 v5 唯一排序并尊重 cooldown departed list", () => {
  const candidates = [
    standby("departed", makeQuota(1.0, 0.95, { r5h: NOW + 180 * MIN, rWeekly: NOW + 6 * HOUR }), "cache"),
    standby("other", makeQuota(0.8, 0.7, { r5h: NOW + 180 * MIN, rWeekly: NOW + 48 * HOUR }), "cache"),
    standby("late", makeQuota(1.0, 0.80, { r5h: NOW + 90 * MIN, rWeekly: NOW + 12 * HOUR }), "cache"),
  ];
  const preview = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9), requiredModelIds: ["gemini-4-neon"],
    candidates, cooldown: { until: NOW + 60_000, departedAccountIds: ["departed"] }, lastUsedAt: {},
  });
  assert.equal(preview?.accountId, "late");
  assert.equal(preview?.reasonCode, "earlier-weekly-reset-full-run");
  const afterCooldown = previewStandbyCandidate({
    now: NOW + 120_000, currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9, { observedAt: NOW + 120_000 }),
    requiredModelIds: ["gemini-4-neon"], candidates,
    cooldown: { until: NOW + 60_000, departedAccountIds: ["departed"] }, lastUsedAt: {},
  });
  assert.equal(afterCooldown?.accountId, "departed");
  assert.equal(afterCooldown?.reasonCode, "earlier-weekly-reset-full-run");
});

test("R198 v5: 多组木桶下未开表 100% 子组不缺省，按木桶 R_eff/R/T_eff/u 综合评分", () => {
  const withNullClaude = (g5hReset: number, gWkReset: number, cVal = 1, g5h = 0.99, gWk = 0.90): NormalizedAccountQuota => ({
    fetchedAt: NOW, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [
      {
        groupId: "gemini", name: "Gemini Models",
        w5h: { remaining: g5h, resetAt: g5hReset, observedAt: NOW },
        weekly: { remaining: gWk, resetAt: gWkReset, observedAt: NOW },
      },
      {
        groupId: "claude-gpt", name: "Claude and GPT models",
        w5h: { remaining: cVal, resetAt: null, observedAt: NOW },
        weekly: { remaining: cVal, resetAt: null, observedAt: NOW },
      },
    ],
  });
  const exhaustedCur = withNullClaude(NOW + 2 * HOUR, NOW + 48 * HOUR);
  exhaustedCur.groups[0]!.w5h!.remaining = 0;
  const requiredModelIds = ["gemini-4-neon", "claude-opus-5-6"];
  const healthy = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: withNullClaude(NOW + 2 * HOUR, NOW + 48 * HOUR),
    requiredModelIds,
    candidates: [standby("early", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR)), standby("late", withNullClaude(NOW + 180 * MIN, NOW + 12 * HOUR))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(healthy.action, "keep");
  const switched = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: exhaustedCur, requiredModelIds,
    candidates: [standby("early", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR)), standby("late", withNullClaude(NOW + 180 * MIN, NOW + 12 * HOUR))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(switched.action, "switch");
  assert.equal(switched.targetAccountId, "late");
  assert.equal(switched.reasonCode, "higher-continuation-score");
  assert.ok(switched.audits.every((a) => a.physics?.groups.length === 2), "barrel physics covers both required groups");
  const preview = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: withNullClaude(NOW + 2 * HOUR, NOW + 48 * HOUR), requiredModelIds: [],
    candidates: [standby("late", withNullClaude(NOW + 180 * MIN, NOW + 12 * HOUR), "cache"), standby("early", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR), "cache")],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(preview?.accountId, "late");
  // A partially-used group with missing weeklyResetAt is NOT sealed; it conservatively uses T_eff=168h.
  const partialMissing = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: exhaustedCur, requiredModelIds,
    candidates: [standby("early-broken", withNullClaude(NOW + 30 * MIN, NOW + 24 * HOUR, 0.5))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(partialMissing.action, "switch");
  assert.equal(partialMissing.audits[0]?.shortRemaining, 0.5);
  assert.equal(partialMissing.audits[0]?.physics?.sealed, false);
  assert.equal(partialMissing.audits[0]?.physics?.groups.find((g) => g.groupId === "claude-gpt")?.T_eff, 168);
  assert.equal(partialMissing.audits[0]?.shortResetAt, undefined, "missing 5h reset in one group omits audit reset anchor");
});

// ---------------------------------------------------------------------------
// v5 soft/hard/preview/ranking regression replacements
// ---------------------------------------------------------------------------
test("idle-soft 在统一 R_cur <= 0.05 且空闲时触发；0.06 或忙碌时保持 keep", () => {
  const ample = [standby("b", makeQuota(0.9, 0.9))];
  const elect = (current: NormalizedAccountQuota, idle: boolean) => electAccount({
    now: NOW, currentAccountId: "a", currentQuota: current, requiredModelIds: ["gemini-4-neon"], candidates: ample,
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: idle,
  });
  const soft = elect(makeQuota(0.05, 0.8), true);
  assert.equal(soft.action, "switch");
  assert.equal(soft.switchMode, "idle-soft");
  assert.equal(soft.pressure, "low");
  assert.equal(soft.confirmedZero, false);
  assert.equal(soft.reasonCode, "idle-soft-switch");
  assert.equal(soft.targetAccountId, "b");
  const above = elect(makeQuota(0.06, 0.8), true);
  assert.equal(above.action, "keep");
  assert.equal(above.pressure, "low");
  assert.equal(above.reasonCode, "prefetch-only");
  const busy = elect(makeQuota(0.05, 0.8), false);
  assert.equal(busy.action, "keep");
  assert.equal(busy.reasonCode, "prefetch-only");
});

test("R198 v5 替换旧 weekly<=1% 软切：按 k_g 折算 R_cur，hot cache 不在 weekly=1% 时被提前浪费", () => {
  const ample = [standby("b", makeQuota(0.9, 0.9))];
  const elect = (current: NormalizedAccountQuota) => electAccount({
    now: NOW, currentAccountId: "a", currentQuota: current, requiredModelIds: ["gemini-4-neon"], candidates: ample,
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  // weekly=3% => W=0.42, R=min(0.5,0.42)=0.42 >0.05: keep.
  const weeklyAt3 = elect(makeQuota(0.5, 0.03));
  assert.equal(weeklyAt3.action, "keep");
  assert.equal(weeklyAt3.reasonCode, "prefetch-only");
  // weekly=1% => W=0.14, R=min(0.5,0.14)=0.14 >0.05: old rule would switch, v5 preserves the ~14% tube hot cache.
  const weeklyAt1 = elect(makeQuota(0.5, 0.01));
  assert.equal(weeklyAt1.action, "keep");
  assert.equal(weeklyAt1.reasonCode, "prefetch-only");
  // weekly=0.35% => W=0.049 <=0.05: now truly at the unified remaining-run floor.
  const weeklyBelow = elect(makeQuota(0.5, 0.0035));
  assert.equal(weeklyBelow.action, "switch");
  assert.equal(weeklyBelow.switchMode, "idle-soft");
  assert.equal(weeklyBelow.targetAccountId, "b");
});

test("soft-switch 只从第一/第二池选号（不足回本线残血号不参与）且非零冷却期阻止静默预切", () => {
  const lowHeadroom = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0.04, 0.8), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("res1", makeQuota(0.08, 0.5)), standby("res2", makeQuota(0.09, 0.5))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  assert.equal(lowHeadroom.action, "keep");
  assert.equal(lowHeadroom.pressure, "low");
  assert.equal(lowHeadroom.reasonCode, "soft-switch-no-headroom");
  const cooled = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0.04, 0.8), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("b", makeQuota(0.9, 0.9))], cooldown: { until: NOW + 60_000, departedAccountIds: ["x"] },
    lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  assert.equal(cooled.action, "wait");
  assert.equal(cooled.reasonCode, "cooldown");
});

test("R198 v5 取代旧 2% 周/5h 梯队容差：微差由连续物理评分计算，近档只在 <15% 时按稳定错峰", () => {
  const nearA = makeQuota(1.0, 0.70, { r5h: NOW + 10 * MIN });
  const nearB = makeQuota(0.98, 0.95, { r5h: NOW + 180 * MIN });
  const sA = score(nearA);
  const sB = score(nearB);
  assert.ok(Number.isFinite(sA) && Number.isFinite(sB) && sA > 0 && sB > 0);
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("a100", nearA), standby("a98", nearB)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  const top = Math.max(sA, sB);
  assert.ok(Math.abs(sA - sB) < 0.15 * top, "fixture remains in one near-score band");
  const expected = stableHostSlotHash("local-host", "a100") < stableHostSlotHash("local-host", "a98") ? "a100" : "a98";
  assert.equal(decision.targetAccountId, expected);
  assert.equal(decision.reasonCode, "stable-host-slot-stagger");
  const high = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("a100", makeQuota(1.0, 0.50, { r5h: NOW + 180 * MIN })), standby("a979", makeQuota(0.979, 1.0, { r5h: NOW + 10 * MIN }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.ok(["a100", "a979"].includes(high.targetAccountId!));
  assert.ok((high.audits.find((a) => a.accountId === high.targetAccountId)?.physics?.score ?? 0) > 0);
});

test("上游满额微噪不再按旧周剩余容差分档：连续评分选真实最优，近档由稳定哈希决定", () => {
  const candidates = [
    standby("n03", makeQuota(0.9998465, 0.7425012, { r5h: NOW + 14 * MIN, rWeekly: NOW + 120 * HOUR }), "cache"),
    standby("shuyan", makeQuota(0.99981076, 0.7488786, { r5h: NOW + 13 * MIN, rWeekly: NOW + 120 * HOUR }), "cache"),
    standby("n04", makeQuota(0.9997839, 0.9997787, { r5h: NOW + 15 * MIN, rWeekly: NOW + 120 * HOUR }), "cache"),
    standby("n02", makeQuota(0.99973065, 0.61977774, { r5h: NOW + 12 * MIN, rWeekly: NOW + 120 * HOUR }), "cache"),
  ];
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.8), requiredModelIds: ["gemini-4-neon"],
    candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "n04");
  const scored = decision.audits.map((a) => ({ id: a.accountId, score: a.physics?.score ?? 0 })).sort((a, b) => b.score - a.score);
  assert.equal(scored[0]?.id, "n04", "highest continuous score wins");
  assert.ok(scored.every((x) => Number.isFinite(x.score) && x.score > 0));
  const preview = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.27, 0.82), requiredModelIds: ["gemini-4-neon"],
    candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(preview?.accountId, "n04");
  assert.equal(preview?.reasonCode, decision.reasonCode);
  // Two near-identical dual-full accounts: stable host hash, not noisy old reset tolerance / LRU.
  const dualFull = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("full-late", makeQuota(0.99985, 0.99985, { r5h: NOW + 90 * MIN, rWeekly: NOW + 48 * HOUR })),
      standby("full-early", makeQuota(0.99978, 0.99978, { r5h: NOW + 180 * MIN, rWeekly: NOW + 48 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  const expectedDual = stableHostSlotHash("local-host", "full-late") < stableHostSlotHash("local-host", "full-early") ? "full-late" : "full-early";
  assert.equal(dualFull.targetAccountId, expectedDual);
  assert.equal(dualFull.reasonCode, "stable-host-slot-stagger");
});

test("排序对所有输入排列一致：近档候选由稳定主机槽位哈希选第一/第二备选，不随输入顺序漂移", () => {
  const a = standby("A", makeQuota(1.00, 0.50, { r5h: NOW + 180 * MIN }));
  const b = standby("B", makeQuota(0.985, 0.70, { r5h: NOW + 180 * MIN }));
  const c = standby("C", makeQuota(0.97, 0.99, { r5h: NOW + 180 * MIN }));
  const perms = [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]];
  const ranked = ["A", "B", "C"].sort((x, y) => stableHostSlotHash("local-host", x) < stableHostSlotHash("local-host", y) ? -1 : 1);
  for (const list of perms) {
    const decision = electAccount({
      now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
      candidates: list, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    });
    assert.equal(decision.action, "switch");
    assert.equal(decision.targetAccountId, ranked[0]);
    assert.equal(decision.standbyAccountId, ranked[1]);
    assert.equal(decision.reasonCode, "stable-host-slot-stagger");
  }
});

test("R198 v5: 0 分账号按 Score 归入第三池；只有 Score=0 且 R>=0.01 的残血号可硬切兜底，不再按旧 10%/5% 梯队", () => {
  const low5h = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("a2pct", makeQuota(0.02, 0.50, { r5h: NOW + 120 * MIN })), standby("b01pct", makeQuota(0.001, 1.00, { r5h: NOW + 10 * MIN }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(low5h.targetAccountId, "a2pct");
  assert.equal(low5h.reasonCode, "residual-fallback");
  assert.equal(low5h.audits.find((a) => a.accountId === "a2pct")?.pool, "residual");
  assert.equal(low5h.audits.find((a) => a.accountId === "b01pct")?.pool, "below-return-line");
  const lowWeekly = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("wk2pct", makeQuota(1.0, 0.02, { r5h: NOW + 120 * MIN })), standby("wk01pct", makeQuota(1.0, 0.001, { r5h: NOW + 10 * MIN }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  // With k=14, weekly 2% => W=0.28 tubes (started, positive score); weekly 0.1% => W=0.014 tubes => Score=0 residual.
  assert.equal(lowWeekly.targetAccountId, "wk2pct");
  assert.equal(lowWeekly.reasonCode, "higher-continuation-score");
  assert.equal(lowWeekly.audits.find((a) => a.accountId === "wk2pct")?.pool, "started");
  assert.equal(lowWeekly.audits.find((a) => a.accountId === "wk01pct")?.pool, "residual");
});

test("R198 v5 物理常量替换旧 v0.7.0 重置档锚点：k/评分/回本线/滞回/避让阈值唯一权威", () => {
  assert.equal(K_DEFAULT, 14);
  assert.equal(K_MIN, 4);
  assert.equal(K_MAX, 25);
  assert.equal(K_SAMPLE_WINDOW, 5);
  assert.equal(SCORE_C, 0.10);
  assert.equal(SCORE_T0_HOURS, 5);
  assert.equal(SCORE_BETA, 0.5);
  assert.equal(RESIDUAL_MIN_R, 0.01);
  assert.equal(COLD_RECLAIM_HYSTERESIS_RATIO, 1.5);
  assert.equal(TOP_BAND_GAP_RATIO, 0.15);
  assert.equal(scoreFromAggregate({ R_eff: 0.10, T_eff: 24, u: 1 }), 0);
  assert.ok(scoreFromAggregate({ R_eff: 0.1001, T_eff: 24, u: 1 }) > 0);
  assert.deepEqual(resolveK(undefined)("PRO", "gemini"), 14);
});

test("R198 v5: 更早周重置的账号以更高紧迫度胜出（不再按旧同档周余量优先）", () => {
  const early = makeQuota(0.9, 0.80, { rWeekly: NOW + 10 * HOUR });
  const lateHigh = makeQuota(0.9, 0.95, { rWeekly: NOW + 60 * HOUR });
  assert.ok(score(early) > score(lateHigh));
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("early-lowwk", early), standby("late-highwk", lateHigh)],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "early-lowwk");
  assert.equal(decision.reasonCode, "higher-continuation-score");
});

test("R198 v5: 周重置相差数小时不再合并同档；早重置带来的紧迫度可压过周余量优势", () => {
  const tightEarly = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("reset-6h-lowwk", makeQuota(0.9, 0.60, { rWeekly: NOW + 6 * HOUR })),
      standby("reset-12h-highwk", makeQuota(0.9, 0.90, { rWeekly: NOW + 12 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(tightEarly.targetAccountId, "reset-6h-lowwk");
  assert.ok(score(makeQuota(0.9, 0.60, { rWeekly: NOW + 6 * HOUR })) > score(makeQuota(0.9, 0.90, { rWeekly: NOW + 12 * HOUR })));
  const boundary = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [
      standby("reset-24h-lowwk", makeQuota(0.9, 0.60, { rWeekly: NOW + 24 * HOUR })),
      standby("reset-48h-highwk", makeQuota(0.9, 0.90, { rWeekly: NOW + 48 * HOUR })),
    ],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(boundary.targetAccountId, "reset-24h-lowwk");
});

test("R198 v5: 未开封 100% 满血保鲜池不参与第一池竞争；即使已启动号分数更低也先耗尽已启动号", () => {
  const undated = standby("unstarted-full", makeQuota(1, 1, { r5h: null, rWeekly: null }));
  const losesToTwoDay = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [undated, standby("two-day-reset", makeQuota(0.9, 0.9, { rWeekly: NOW + 2 * DAY }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(losesToTwoDay.targetAccountId, "two-day-reset");
  assert.equal(losesToTwoDay.audits.find((a) => a.accountId === "unstarted-full")?.pool, "reserved");
  const beats = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [undated, standby("seven-day-lowwk", makeQuota(0.9, 0.5, { rWeekly: NOW + 7 * DAY }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(beats.targetAccountId, "seven-day-lowwk", "started first-pool account always opens before sealed reserve");
  assert.equal(beats.reasonCode, "higher-continuation-score");
});

test("R198 v5: 周重置更近时 5h 略低仍在近档内按稳定主机哈希；得分更高的紧迫档不被旧裸百分比顺序绑死", () => {
  const low5h = makeQuota(0.60, 0.80, { rWeekly: NOW + 24 * HOUR });
  const high5h = makeQuota(0.90, 0.80, { rWeekly: NOW + 30 * HOUR });
  const sLow = score(low5h);
  const sHigh = score(high5h);
  assert.ok(sLow > 0 && sHigh > 0);
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("low5h", low5h), standby("high5h", high5h)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  const top = Math.max(sLow, sHigh);
  assert.ok(Math.abs(sLow - sHigh) < 0.15 * top);
  const expected = sLow === sHigh
    ? (stableHostSlotHash("local-host", "low5h") < stableHostSlotHash("local-host", "high5h") ? "low5h" : "high5h")
    : null;
  if (expected) assert.equal(decision.targetAccountId, expected);
  else assert.ok(["low5h", "high5h"].includes(decision.targetAccountId!));
  assert.equal(decision.reasonCode, "stable-host-slot-stagger");
});

test("R198 v5: previewStandbyCandidate 与 electAccount 在唯一物理排序上逐字一致（含理由码与预览人话）", () => {
  const candidates = [
    standby("early-lowwk", makeQuota(0.9, 0.80, { rWeekly: NOW + 10 * HOUR }), "cache"),
    standby("late-highwk", makeQuota(0.9, 0.95, { rWeekly: NOW + 60 * HOUR }), "cache"),
    standby("mid", makeQuota(0.9, 0.85, { rWeekly: NOW + 12 * HOUR }), "cache"),
  ];
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  const preview = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9), requiredModelIds: ["gemini-4-neon"],
    candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  const ranked = scoreAndRankAccounts({
    now: NOW, mode: "preview", currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9),
    requiredGroups: ["gemini"], candidates, hostId: "local-host", kResolver: () => K_DEFAULT,
  });
  assert.equal(decision.targetAccountId, ranked.target?.accountId);
  assert.equal(preview?.accountId, decision.targetAccountId);
  assert.equal(preview?.reasonCode, decision.reasonCode);
  assert.equal(preview?.reasonText, ranked.previewText);
  assert.equal(preview?.reasonText, "同档续航 · 稳定主机错峰");
});

test("R198 v5: 缺 weeklyResetAt 的部分已用账号保守取 T_eff=168h 参与物理评分，全部未开封才进第二池", () => {
  const candidates = [
    standby("p-lowwk", makeQuota(0.9, 0.5, { r5h: null, rWeekly: null })),
    standby("p-highwk", makeQuota(0.8, 0.6, { r5h: null, rWeekly: null })),
  ];
  const lowP = scoreQuotaPhysics(makeQuota(0.9, 0.5, { r5h: null, rWeekly: null }), ["gemini"], NOW, DEFAULT_K_RESOLVER);
  const highP = scoreQuotaPhysics(makeQuota(0.8, 0.6, { r5h: null, rWeekly: null }), ["gemini"], NOW, DEFAULT_K_RESOLVER);
  assert.equal(lowP.T_eff, 168);
  assert.equal(lowP.sealed, false);
  assert.equal(highP.T_eff, 168);
  const partialPool = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(partialPool.action, "switch");
  assert.equal(partialPool.targetAccountId, highP.score > lowP.score
    ? "p-highwk"
    : (stableHostSlotHash("local-host", "p-lowwk") < stableHostSlotHash("local-host", "p-highwk") ? "p-lowwk" : "p-highwk"));
  const fullPool = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("full-a", makeQuota(0.7, 1, { r5h: null, rWeekly: null })), standby("full-b", makeQuota(0.9, 1, { r5h: null, rWeekly: null }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(fullPool.action, "switch");
  assert.equal(fullPool.targetAccountId, "full-b");
  assert.equal(fullPool.reasonCode, "unopened-full-reserve");
});

test("R198 v5 取代旧 R10 软切候选硬门槛：只要候选 Score>0（或第二池启用）即可被 idle-soft 选中，不再要求 5h>=20% 且 weekly>5%", () => {
  // score at R=0.15 is positive (above c=0.10) even though 5h only 15% and weekly tiny; old hard gate rejected it.
  const modest = makeQuota(0.15, 0.02);
  assert.ok(score(modest) > 0);
  const soft = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0.04, 0.8), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("modest", modest)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  assert.equal(soft.action, "switch");
  assert.equal(soft.switchMode, "idle-soft");
  assert.equal(soft.targetAccountId, "modest");
  // A candidate at/below c=0.10 scores zero -> residual -> idle-soft never picks it.
  const residual = makeQuota(0.10, 0.5);
  assert.equal(score(residual), 0);
  const none = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0.04, 0.8), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("residual", residual)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  assert.equal(none.action, "keep");
  assert.equal(none.reasonCode, "soft-switch-no-headroom");
});

test("R198 v5: 旧 weekly=5%/3% 残血号若 Score>0 仍是第一池正分候选；近周重置的高紧迫度可胜出（不再有旧 5% 禁赢规则）", () => {
  const r5 = makeQuota(0.5, 0.05, { rWeekly: NOW + 1 * HOUR });
  const r3 = makeQuota(0.5, 0.03, { rWeekly: NOW + 2 * HOUR });
  const healthyLate = makeQuota(0.5, 0.60, { rWeekly: NOW + 72 * HOUR });
  assert.ok(score(r5) > 0 && score(r3) > 0 && score(healthyLate) > 0);
  assert.ok(score(r5) > score(healthyLate), "near weekly reset urgency outweighs the old weekly<=5% label");
  const candidates = [standby("residual-5pct", r5), standby("residual-3pct", r3), standby("healthy-late", healthyLate)];
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "residual-5pct");
  assert.equal(decision.reasonCode, "higher-continuation-score");
  assert.equal(decision.audits.find((a) => a.accountId === "residual-5pct")?.eligible, true);
  assert.equal(decision.audits.find((a) => a.accountId === "residual-5pct")?.pool, "started");
  const preview = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9), requiredModelIds: ["gemini-4-neon"],
    candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(preview?.accountId, "residual-5pct");
});

test("R198 v5: 5h 仅 2% 的残血号 Score=0 不抢第一池；5h=10% 回本线边界严格为 0 分，但仍可作为第三池按 R 排序", () => {
  const hijack = makeQuota(0.02, 0.60, { rWeekly: NOW + 1 * HOUR });
  const healthy = makeQuota(0.50, 0.50, { rWeekly: NOW + 96 * HOUR });
  assert.equal(score(hijack), 0);
  assert.ok(score(healthy) > 0);
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("hijack-5h2pct", hijack), standby("healthy-5h50", healthy)],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "healthy-5h50");
  const h10 = makeQuota(0.10, 0.60, { rWeekly: NOW + 96 * HOUR });
  const h99 = makeQuota(0.099, 0.90, { rWeekly: NOW + 1 * HOUR });
  assert.equal(score(h10), 0);
  assert.equal(score(h99), 0);
  const boundary = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("h5h10", h10), standby("h5h99", h99)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(boundary.action, "switch");
  assert.equal(boundary.targetAccountId, "h5h10", "both residual score 0; third pool orders by R descending (0.10 > 0.099)");
  assert.equal(boundary.reasonCode, "residual-fallback");
});

test("R198 v5: 近周重置的 5h=20%/weekly=8% 账号凭正分与紧迫度胜出大余量远期号，且优先于未开封保鲜号", () => {
  const expiring = standby("expiring-8pct", makeQuota(0.20, 0.08, { rWeekly: NOW + 20 * HOUR }));
  const bigLate = standby("big-late", makeQuota(0.90, 0.90, { rWeekly: NOW + 5 * DAY }));
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [expiring, bigLate], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "expiring-8pct");
  assert.equal(decision.reasonCode, "higher-continuation-score");
  assert.ok((decision.audits.find((a) => a.accountId === "expiring-8pct")?.physics?.score ?? 0) > (decision.audits.find((a) => a.accountId === "big-late")?.physics?.score ?? 0));
  const vsUnstarted = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [expiring, standby("unstarted-full", makeQuota(1, 1, { r5h: null, rWeekly: null }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(vsUnstarted.targetAccountId, "expiring-8pct");
  assert.equal(vsUnstarted.audits.find((a) => a.accountId === "unstarted-full")?.pool, "reserved");
});

test("R198 v5: 72h 重置的 weekly=8%/5h=80% 尾料与 96h 大号同为第一池正分近档，由稳定槽位哈希错峰而非旧梯队", () => {
  const tail = makeQuota(0.80, 0.08, { rWeekly: NOW + 72 * HOUR });
  const primary = makeQuota(0.90, 0.90, { rWeekly: NOW + 96 * HOUR });
  const sTail = score(tail);
  const sPrimary = score(primary);
  assert.ok(sTail > 0 && sPrimary > 0);
  assert.ok(Math.abs(sTail - sPrimary) < 0.15 * Math.max(sTail, sPrimary));
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("tail-72h", tail), standby("primary-90", primary)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  const expected = stableHostSlotHash("local-host", "tail-72h") < stableHostSlotHash("local-host", "primary-90") ? "tail-72h" : "primary-90";
  assert.equal(decision.targetAccountId, expected);
  assert.equal(decision.reasonCode, "stable-host-slot-stagger");
  assert.deepEqual(decision.audits.map((a) => a.pool).sort(), ["started", "started"]);
});

test("R198 v5: 48h/48h+1m 不再是特殊临期档边界——两处均由连续评分/近档稳定哈希决定，远期号分更高", () => {
  for (const offset of [0, 1]) {
    const edge = makeQuota(0.20, 0.08, { rWeekly: NOW + 48 * HOUR + offset * MIN });
    const late = makeQuota(0.90, 0.90, { rWeekly: NOW + 96 * HOUR });
    assert.ok(score(edge) > 0 && score(late) > 0);
    const decision = electAccount({
      now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
      candidates: [standby("edge", edge), standby("primary-late", late)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    });
    const sEdge = score(edge);
    const sLate = score(late);
    const top = Math.max(sEdge, sLate);
    const expected = Math.abs(sEdge - sLate) < 0.15 * top
      ? (stableHostSlotHash("local-host", "edge") < stableHostSlotHash("local-host", "primary-late") ? "edge" : "primary-late")
      : (sLate > sEdge ? "primary-late" : "edge");
    assert.equal(decision.action, "switch");
    assert.equal(decision.targetAccountId, expected);
    assert.ok(decision.audits.every((a) => a.pool === "started"), "no legacy 48h expiring tier exists");
  }
  assert.ok(score(makeQuota(0.90, 0.90, { rWeekly: NOW + 96 * HOUR })) > score(makeQuota(0.20, 0.08, { rWeekly: NOW + 48 * HOUR })));
});

test("R198 v5: 旧第二梯队场景同样进入唯一第一池按分排序；近档结果与稳定槽位哈希一致", () => {
  const t2Low = makeQuota(0.50, 0.08, { rWeekly: NOW + 5 * DAY });
  const t2High = makeQuota(0.60, 0.12, { rWeekly: NOW + 6 * DAY });
  const sLow = score(t2Low);
  const sHigh = score(t2High);
  assert.ok(sLow > 0 && sHigh > 0);
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("t2-low", t2Low), standby("t2-high", t2High)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.audits.find((a) => a.accountId === decision.targetAccountId)?.pool, "started");
  if (Math.abs(sLow - sHigh) >= 0.15 * Math.max(sLow, sHigh)) {
    assert.equal(decision.targetAccountId, sLow > sHigh ? "t2-low" : "t2-high");
  } else {
    const expected = stableHostSlotHash("local-host", "t2-low") < stableHostSlotHash("local-host", "t2-high") ? "t2-low" : "t2-high";
    assert.equal(decision.targetAccountId, expected);
    assert.equal(decision.reasonCode, "stable-host-slot-stagger");
  }
});

test("R198 v5: 全第三池时 idle-soft 保持 keep（soft-switch-no-headroom），hard 按 R_i 降序兜底并带人话解释", () => {
  const residualPool = [
    standby("r-mid", makeQuota(0.05, 0.5)),
    standby("r-top", makeQuota(0.09, 0.5)),
    standby("r-low", makeQuota(0.02, 0.5)),
  ];
  for (const c of residualPool) assert.equal(score(c.quota!), 0);
  const soft = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.04, 0.8), requiredModelIds: ["gemini-4-neon"],
    candidates: residualPool, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  assert.equal(soft.action, "keep");
  assert.equal(soft.reasonCode, "soft-switch-no-headroom");
  const hard = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: residualPool, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(hard.action, "switch");
  assert.equal(hard.switchMode, "hard");
  assert.equal(hard.targetAccountId, "r-top");
  assert.equal(hard.standbyAccountId, "r-mid");
  assert.equal(hard.reasonCode, "residual-fallback");
  assert.match(hard.reasonText, /残血号/);
  assert.match(hard.reasonText, /回本线/);
  // Equal R ties break deterministically by stable host hash (accountId), not old weekly tie order.
  const tie = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("tie-a", makeQuota(0.05, 0.5)), standby("tie-b", makeQuota(0.05, 0.5))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(tie.targetAccountId, stableHostSlotHash("local-host", "tie-a") < stableHostSlotHash("local-host", "tie-b") ? "tie-a" : "tie-b");
  assert.equal(tie.reasonCode, "residual-fallback");
});

test("R198 v5: idle-soft 候选只要求正分第一池（或第二池）；weekly 0.5% 正分仍入选，低于 c 的残血号落第三池不入选", () => {
  const wk5 = makeQuota(0.9, 0.05);
  assert.ok(score(wk5) > 0);
  const admitted = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0.04, 0.8), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("wk5", wk5)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  assert.equal(admitted.action, "switch");
  assert.equal(admitted.switchMode, "idle-soft");
  assert.equal(admitted.targetAccountId, "wk5");
  const wk005 = makeQuota(0.9, 0.005);
  assert.equal(score(wk005), 0);
  const excluded = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0.04, 0.8), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("wk005", wk005)], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  assert.equal(excluded.action, "keep");
  assert.equal(excluded.reasonCode, "soft-switch-no-headroom");
  assert.equal(excluded.audits[0]?.pool, "residual");
});

test("R198 v5: previewStandbyCandidate 与 electAccount 在 第一池/第二池/第三池 v5 边界逐项一致", () => {
  const pools: Array<{ name: string; candidates: StandbySample[] }> = [
    { name: "first-vs-residual", candidates: [standby("residual", makeQuota(0.5, 0.05, { rWeekly: NOW + 1 * HOUR })), standby("healthy-late", makeQuota(0.5, 0.60, { rWeekly: NOW + 72 * HOUR }))] },
    { name: "first-near-reset", candidates: [standby("expiring", makeQuota(0.20, 0.08, { rWeekly: NOW + 20 * HOUR })), standby("big-late", makeQuota(0.90, 0.90, { rWeekly: NOW + 5 * DAY }))] },
    { name: "first-near-band", candidates: [standby("tail-72h", makeQuota(0.80, 0.08, { rWeekly: NOW + 72 * HOUR })), standby("primary-90", makeQuota(0.90, 0.90, { rWeekly: NOW + 96 * HOUR }))] },
    { name: "first-vs-sealed", candidates: [standby("new", makeQuota(1, 1, { r5h: null, rWeekly: null })), standby("started", makeQuota(0.3, 0.05, { rWeekly: NOW + 20 * HOUR }))] },
    { name: "sealed-only", candidates: [standby("new", makeQuota(1, 1, { r5h: null, rWeekly: null }))] },
    { name: "residual-only", candidates: [standby("r-wk4", makeQuota(0.09, 0.5, { rWeekly: NOW + 10 * HOUR })), standby("r-5h8", makeQuota(0.05, 0.5, { rWeekly: NOW + 5 * HOUR }))] },
  ];
  for (const { name, candidates } of pools) {
    const decision = electAccount({
      now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
      candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    });
    const preview = previewStandbyCandidate({
      now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9), requiredModelIds: ["gemini-4-neon"],
      candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    });
    assert.equal(decision.action, "switch", name);
    assert.equal(preview?.accountId, decision.targetAccountId, name);
    assert.equal(preview?.reasonCode, decision.reasonCode, name);
  }
  const tier3Preview = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9), requiredModelIds: ["gemini-4-neon"],
    candidates: pools[5]!.candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(tier3Preview?.reasonCode, "residual-fallback");
  assert.equal(tier3Preview?.reasonText, "残血兜底 · 回本线以上");
});

test("R198 v5: 仅额度原因的 target-not-fresh 排除仍允许第三池残血兜底（非额度排除否决由相邻用例锁定）", () => {
  const decision = electAccount({
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0, 0), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("b", makeQuota(0.9, 0.9)), standby("r", makeQuota(0.08, 0.50, { rWeekly: NOW + 5 * HOUR }))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    excludedAccountIds: ["b"], excludedAccountReasons: { b: "target-not-fresh" }, forceZeroSwitch: true,
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "r");
  assert.equal(decision.reasonCode, "residual-fallback");
  assert.equal(decision.audits.find((a) => a.accountId === "r")?.pool, "residual");
});

test("R198 v5: 第三池统一回本线 R_i >= 0.01（每组双窗仍 >0）；旧 weekly 0.97% 高 5h 号凭正分进入第一池，floor 边界严格", () => {
  const base = {
    now: NOW, currentAccountId: "a", currentQuota: makeQuota(0, 0), requiredModelIds: ["gemini-4-neon"],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, forceZeroSwitch: true,
  };
  const incident = electAccount({ ...base, candidates: [standby("low-weekly", makeQuota(0.5, 0.0097))] });
  assert.equal(incident.action, "switch");
  assert.equal(incident.targetAccountId, "low-weekly");
  assert.equal(incident.reasonCode, "higher-continuation-score");
  assert.equal(incident.audits[0]?.pool, "started");
  const low5h = electAccount({ ...base, candidates: [standby("low-5h", makeQuota(0.001, 1.0))] });
  assert.equal(low5h.action, "wait");
  assert.equal(low5h.reasonCode, "no-eligible-account");
  const usable = electAccount({ ...base, candidates: [standby("ok", makeQuota(0.02, 0.02))] });
  assert.equal(usable.action, "switch");
  assert.equal(usable.targetAccountId, "ok");
  assert.equal(usable.reasonCode, "residual-fallback");
  const boundary = electAccount({ ...base, candidates: [standby("edge", makeQuota(0.01, 0.01))] });
  assert.equal(boundary.action, "switch");
  assert.equal(boundary.targetAccountId, "edge");
  const below = electAccount({ ...base, candidates: [standby("below", makeQuota(0.009, 0.5))] });
  assert.equal(below.action, "wait");
});

test("R198 v5: preview 应用同一 R_i >= 0.01 回本线（不足回本线无预览，刚好过线可预览）", () => {
  const below = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("below", makeQuota(0.009, 0.5))], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(below, undefined);
  const atFloor = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: makeQuota(0.9, 0.9), requiredModelIds: ["gemini-4-neon"],
    candidates: [standby("edge", makeQuota(0.01, 0.5))], cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(atFloor?.accountId, "edge");
  assert.equal(atFloor?.reasonCode, "residual-fallback");
  assert.equal(atFloor?.reasonText, "残血兜底 · 回本线以上");
});
