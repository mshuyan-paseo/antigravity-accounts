import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVE_OBSERVATION_STALE_MS, AUTO_FETCH_MIN_GAP_MS, buildUsageReport,
  createAntigravityUsageSource, GENTLE_RECHECK_COOLDOWN_MS, GENTLE_RECHECK_TIMEOUT_MS,
  POOL_ACCOUNT_KEY, STALE_FIVE_HOUR_HEAL_COOLDOWN_MS, USAGE_SOURCE_ID,
  type AntigravityUsageSourceDeps,
} from "../server/usage-source.ts";
import type { Snapshot } from "../shared/contracts.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

function makeSnapshot(partial: Partial<Snapshot> = {}): Snapshot {
  return {
    epoch: "test-epoch", revision: 1,
    activeEmail: null, targetEmail: null,
    phase: "idle", message: "",
    accounts: [], sessions: [], operationId: null,
    ready: true, runtimeManaged: true,
    ...partial,
  } as Snapshot;
}

function liveSnapshot(remaining5h = 36, remainingWeekly = 67, reset5h: string | null = iso(NOW + 3_600_000)): Snapshot {
  const checkedAt = iso(NOW - 60_000);
  return makeSnapshot({
    activeEmail: "active@example.test",
    activeQuotaGroups: ["gemini"],
    accounts: [{
      id: "a1", email: "active@example.test", subscriptionTier: "PRO",
      quota: {
        fetchedAt: checkedAt,
        windows: [
          { label: "Gemini Models · 5h", remaining: remaining5h, resetAt: reset5h },
          { label: "Gemini Models · weekly", remaining: remainingWeekly, resetAt: iso(NOW + 86_400_000) },
        ],
      },
    }],
    quotaMonitor: {
      status: "ready", accountId: "a1", checkedAt,
      groups: [{
        name: "Gemini Models", state: "ok",
        windows: [
          { label: "5h", remaining: remaining5h, resetAt: reset5h },
          { label: "weekly", remaining: remainingWeekly, resetAt: iso(NOW + 86_400_000) },
        ],
      }],
    },
  });
}

/** Two-hour-old cached readings: outside the 15min/90min fresh windows, still displayable. */
function staleSnapshot(): Snapshot {
  return makeSnapshot({
    activeEmail: "active@example.test",
    activeQuotaGroups: ["gemini"],
    accounts: [{
      id: "a1", email: "active@example.test", subscriptionTier: "PRO",
      quota: {
        fetchedAt: iso(NOW - 2 * 3_600_000),
        windows: [
          { label: "Gemini Models · 5h", remaining: 36, resetAt: iso(NOW + 3_600_000) },
          { label: "Gemini Models · weekly", remaining: 67, resetAt: iso(NOW + 86_400_000) },
        ],
      },
    }],
  });
}

interface HarnessOptions {
  snapshot?: Snapshot;
  activeId?: string | null;
  observedAt?: number;
  busy?: boolean;
  initialized?: Promise<unknown>;
  recheck?: (accountId: string, signal?: AbortSignal) => Promise<void> | undefined;
  readSnapshot?: () => Promise<Snapshot>;
}

function harness(options: HarnessOptions = {}) {
  let clock = NOW;
  let snapshot = options.snapshot ?? liveSnapshot();
  const calls = { recheck: [] as string[], delay: [] as number[], snapshotReads: 0, signals: [] as (AbortSignal | undefined)[] };
  const deps: AntigravityUsageSourceDeps = {
    initialized: options.initialized ?? Promise.resolve(),
    readSnapshot: options.readSnapshot ?? (async () => { calls.snapshotReads += 1; return snapshot; }),
    activeAccount: () => {
      const id = options.activeId === undefined ? "a1" : options.activeId;
      return id ? { id } : undefined;
    },
    activeObservedAt: () => options.observedAt ?? NOW - 60_000,
    isBusy: () => Boolean(options.busy),
    recheckAccount: (accountId, signal) => {
      calls.recheck.push(accountId);
      calls.signals.push(signal);
      return options.recheck ? options.recheck(accountId, signal) : Promise.resolve();
    },
    now: () => clock,
    delay: async (ms) => { calls.delay.push(ms); },
  };
  const source = createAntigravityUsageSource(deps);
  return {
    source,
    calls,
    advance: (ms: number) => { clock += ms; },
    setSnapshot: (next: Snapshot) => { snapshot = next; },
  };
}

test("registration: distinct id, pool label, icon, providers hint without provider launch, automatic 60s cache", () => {
  const { source } = harness();
  assert.equal(source.id, USAGE_SOURCE_ID);
  assert.equal(source.id, "antigravity-accounts");
  assert.notEqual(source.id, "antigravity");
  assert.equal(source.label, "Antigravity 账号池");
  assert.equal(source.icon, "icon.svg");
  assert.deepEqual(source.providers, ["antigravity"]);
  assert.equal("provider" in source, false, "non-built-in plugins must not reference the built-in provider launch");
  assert.equal(source.refresh, "automatic");
  assert.equal(source.cacheTtlMs, 60_000);
  assert.equal(source.input.safeParse({ mode: "pool" }).success, true);
  assert.equal(source.input.safeParse({ mode: "other" }).success, false);
  assert.equal(source.input.safeParse({ mode: "pool", extra: 1 }).success, false, "input schema is strict");
  assert.equal(source.input.safeParse({}).success, false);
});

test("discover: global scope returns the single fixed pool account with a privacy-safe label", async () => {
  const { source } = harness();
  const accounts = await source.discover({ kind: "global" });
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.key, POOL_ACCOUNT_KEY);
  assert.equal(accounts[0]!.key, "antigravity-pool");
  assert.equal(accounts[0]!.provider, "antigravity");
  assert.deepEqual(accounts[0]!.input, { mode: "pool" });
  assert.equal(accounts[0]!.label, "ac***@example.test");
  assert.ok(!accounts[0]!.label!.includes("active@example.test"));
});

test("discover: non-antigravity sessions return nothing; antigravity sessions get the pool", async () => {
  const { source } = harness();
  assert.deepEqual(await source.discover({ kind: "session", provider: "claude", env: {} }), []);
  assert.deepEqual(await source.discover({ kind: "session", provider: "codex", env: {} }), []);
  const accounts = await source.discover({ kind: "session", provider: "antigravity", env: {} });
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.key, POOL_ACCOUNT_KEY);
});

test("discover: empty pool without login returns nothing; accounts without login still discover", async () => {
  const empty = harness({ snapshot: makeSnapshot() });
  assert.deepEqual(await empty.source.discover({ kind: "global" }), []);

  const noLogin = harness({ snapshot: makeSnapshot({ accounts: [{ id: "a1", email: "a@example.test" }] }) });
  const accounts = await noLogin.source.discover({ kind: "global" });
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.label, "Antigravity 账号池");
});

test("discover: waits for plugin initialization before reading state", async () => {
  let resolveInit!: () => void;
  const initialized = new Promise<void>((resolve) => { resolveInit = resolve; });
  const { source } = harness({ initialized });
  let settled = false;
  const pending = source.discover({ kind: "global" }).then((accounts) => { settled = true; return accounts; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false, "discover must await initialized");
  resolveInit();
  const accounts = await pending;
  assert.equal(accounts.length, 1);
});

test("discover: the pool key stays constant across account switches", async () => {
  const { source, setSnapshot } = harness();
  const before = await source.discover({ kind: "global" });
  const switched = liveSnapshot();
  switched.activeEmail = "second@example.test";
  switched.accounts.push({ id: "a2", email: "second@example.test" } as Snapshot["accounts"][number]);
  switched.quotaMonitor = { ...switched.quotaMonitor!, accountId: "a2" };
  setSnapshot(switched);
  const after = await source.discover({ kind: "global" });
  assert.equal(before[0]!.key, after[0]!.key);
  assert.equal(after[0]!.key, "antigravity-pool");
  assert.equal(after[0]!.label, "se***@example.test");
});

test("fetch: automatic cycles (>= 55s apart) read the snapshot with zero rechecks", async () => {
  const { source, calls, advance } = harness({ observedAt: 0 });
  const first = await source.fetch({ mode: "pool" });
  assert.equal(first.status, "available");
  assert.deepEqual(calls.recheck, [], "the first fetch is an automatic cycle: no external read");
  advance(AUTO_FETCH_MIN_GAP_MS + 5_000);
  const second = await source.fetch({ mode: "pool" });
  assert.equal(second.status, "available");
  assert.deepEqual(calls.recheck, [], "the 60s automatic cycle never triggers a recheck");
  assert.ok(calls.snapshotReads >= 2);
});

test("fetch: a manual refresh with a stale observation triggers one gentle recheck with an 8s cap", async () => {
  const { source, calls, advance } = harness({ observedAt: NOW - 60_000 });
  await source.fetch({ mode: "pool" });
  advance(5_000);
  const report = await source.fetch({ mode: "pool" });
  assert.deepEqual(calls.recheck, ["a1"]);
  assert.deepEqual(calls.delay, [GENTLE_RECHECK_TIMEOUT_MS]);
  assert.equal(GENTLE_RECHECK_TIMEOUT_MS, 8_000);
  assert.equal(ACTIVE_OBSERVATION_STALE_MS, 30_000);
  assert.equal(report.status, "available");
});

test("fetch: manual refresh skips the recheck when the observation is fresh, busy, or there is no active account", async () => {
  // At the manual fetch (t=+5s) the observation is only 15s old: still inside the 30s freshness window.
  const fresh = harness({ observedAt: NOW - 10_000 });
  await fresh.source.fetch({ mode: "pool" });
  fresh.advance(5_000);
  await fresh.source.fetch({ mode: "pool" });
  assert.deepEqual(fresh.calls.recheck, []);

  const busy = harness({ busy: true, observedAt: 0 });
  await busy.source.fetch({ mode: "pool" });
  busy.advance(5_000);
  await busy.source.fetch({ mode: "pool" });
  assert.deepEqual(busy.calls.recheck, []);

  const noActive = harness({ activeId: null, observedAt: 0 });
  await noActive.source.fetch({ mode: "pool" });
  noActive.advance(5_000);
  await noActive.source.fetch({ mode: "pool" });
  assert.deepEqual(noActive.calls.recheck, []);
});

test("fetch: gentle rechecks are throttled to one per 30s; automatic cadence resumes afterwards", async () => {
  const { source, calls, advance } = harness({ observedAt: 0 });
  await source.fetch({ mode: "pool" });          // t=0 automatic
  advance(5_000);
  await source.fetch({ mode: "pool" });          // t=5s manual -> recheck #1
  assert.deepEqual(calls.recheck, ["a1"]);
  advance(5_000);
  await source.fetch({ mode: "pool" });          // t=10s manual -> cooldown skip
  assert.deepEqual(calls.recheck, ["a1"]);
  advance(30_000);
  await source.fetch({ mode: "pool" });          // t=40s manual, 35s since recheck -> recheck #2
  assert.deepEqual(calls.recheck, ["a1", "a1"]);
  assert.equal(GENTLE_RECHECK_COOLDOWN_MS, 30_000);
  advance(60_000);
  await source.fetch({ mode: "pool" });          // t=100s automatic again
  assert.deepEqual(calls.recheck, ["a1", "a1"]);
});

test("fetch: a hanging recheck is cut off by the 8s cap and never blocks or throws", async () => {
  const { source, calls, advance } = harness({
    observedAt: 0,
    recheck: () => new Promise<void>(() => {}),
  });
  await source.fetch({ mode: "pool" });
  advance(5_000);
  const report = await source.fetch({ mode: "pool" });
  assert.equal(report.status, "available");
  assert.deepEqual(calls.delay, [8_000]);
});

test("fetch: recheck failure or an in-flight store refresh falls back silently to the snapshot", async () => {
  const failing = harness({ observedAt: 0, recheck: () => Promise.reject(new Error("upstream down")) });
  await failing.source.fetch({ mode: "pool" });
  failing.advance(5_000);
  const failed = await failing.source.fetch({ mode: "pool" });
  assert.equal(failed.status, "available");

  const inflight = harness({ observedAt: 0, recheck: () => undefined });
  await inflight.source.fetch({ mode: "pool" });
  inflight.advance(5_000);
  const busy = await inflight.source.fetch({ mode: "pool" });
  assert.equal(busy.status, "available");
});

test("fetch: invalid input returns unavailable instead of throwing", async () => {
  const { source, calls } = harness();
  for (const input of [{}, { mode: "other" }, null, { mode: "pool", extra: true }]) {
    const report = await source.fetch(input);
    assert.equal(report.status, "unavailable");
  }
  assert.deepEqual(calls.recheck, []);
});

test("fetch: an unexpected snapshot failure never blocks the panel", async () => {
  const { source } = harness({ readSnapshot: async () => { throw new Error("boom"); } });
  const report = await source.fetch({ mode: "pool" });
  assert.equal(report.status, "unavailable");
});

test("report: both windows mark summary: true for the top usage bar and use usedPct = 100 - remaining", () => {
  const report = buildUsageReport(liveSnapshot(), NOW);
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.equal(report.windows.length, 2);
  const [fiveHour, weekly] = report.windows;
  assert.equal(fiveHour!.id, "active_five_hour");
  assert.equal(fiveHour!.label, "当前账号 5 小时");
  assert.equal(fiveHour!.shortLabel, "5h");
  assert.equal(fiveHour!.summary, true);
  assert.equal(fiveHour!.usedPct, 64);
  assert.equal(fiveHour!.remainingPct, 36);
  assert.equal(fiveHour!.durationSeconds, 5 * 3600);
  assert.equal(fiveHour!.resetsAt, iso(NOW + 3_600_000));
  assert.equal(fiveHour!.tone, "ok");
  assert.equal(weekly!.id, "pool_weekly");
  assert.equal(weekly!.label, "所有账号周额度");
  assert.equal(weekly!.shortLabel, "wk");
  assert.equal(weekly!.summary, true);
  assert.equal(weekly!.usedPct, 33);
  assert.equal(weekly!.remainingPct, 67);
  assert.equal(weekly!.durationSeconds, 7 * 86400);
  assert.equal(weekly!.resetsAt, null);
  assert.equal(weekly!.tone, "ok");
});

test("report: tones follow the official usedPct scale (>=70 warning, >90 danger)", () => {
  const warning = buildUsageReport(liveSnapshot(25, 67), NOW);
  assert.equal(warning.status, "available");
  if (warning.status !== "available") return;
  assert.equal(warning.windows[0]!.usedPct, 75);
  assert.equal(warning.windows[0]!.tone, "warning");

  const danger = buildUsageReport(liveSnapshot(0, 4), NOW);
  assert.equal(danger.status, "available");
  if (danger.status !== "available") return;
  assert.equal(danger.windows[0]!.usedPct, 100);
  assert.equal(danger.windows[0]!.tone, "danger");
  assert.equal(danger.windows[1]!.usedPct, 96);
  assert.equal(danger.windows[1]!.tone, "danger");
});

test("report: epoch reset times are filtered to null in the five-hour window", () => {
  const report = buildUsageReport(liveSnapshot(36, 67, "1970-01-01T00:00:00.000Z"), NOW);
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.equal(report.windows[0]!.resetsAt, null);
});

test("report: details carry the masked active account, group and pool sample counts", () => {
  const report = buildUsageReport(liveSnapshot(), NOW);
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.equal(report.planLabel, "PRO");
  assert.equal(report.observedAt, iso(NOW - 60_000));
  const byId = new Map((report.details ?? []).map((detail) => [detail.id, detail]));
  assert.equal(byId.get("active_account")?.value, "ac***@example.test");
  assert.equal(byId.get("quota_group")?.value, "Gemini Models");
  assert.equal(byId.get("pool_weekly_samples")?.value, "1/1");
});

test("report: only the weekly window when there is no active login", () => {
  const snapshot = liveSnapshot();
  snapshot.activeEmail = null;
  snapshot.quotaMonitor = undefined;
  const report = buildUsageReport(snapshot, NOW);
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.deepEqual(report.windows.map((w) => w.id), ["pool_weekly"]);
  assert.equal(report.windows[0]!.summary, true);
  assert.equal(report.planLabel, "Antigravity 账号池");
  assert.equal((report.details ?? []).some((d) => d.id === "active_account"), false);
});

test("report: a two-hour-old cached reading keeps the five-hour window; only an empty pool is unavailable", () => {
  const stale = makeSnapshot({
    activeEmail: "active@example.test",
    accounts: [{
      id: "a1", email: "active@example.test",
      quota: {
        fetchedAt: iso(NOW - 2 * 3_600_000),
        windows: [{ label: "Gemini Models · 5h", remaining: 36, resetAt: iso(NOW + 3_600_000) }],
      },
    }],
  });
  const report = buildUsageReport(stale, NOW);
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.deepEqual(report.windows.map((window) => window.id), ["active_five_hour"]);
  assert.equal(report.windows[0]!.summary, true);
  assert.equal(report.windows[0]!.remainingPct, 36);
  assert.equal(report.windows[0]!.usedPct, 64);

  const empty = buildUsageReport(makeSnapshot(), NOW);
  assert.equal(empty.status, "unavailable");
  if (empty.status !== "unavailable") return;
  assert.equal(empty.problem.kind, "no_quota");
  if (empty.problem.kind !== "no_quota") return;
  assert.equal(empty.problem.detail, "暂无有效额度读数，可在 Antigravity 账号页刷新");
});

test("fetch: the first fetch self-heals a stale 5h reading and returns the fresh double window", async () => {
  let setSnapshot!: (next: Snapshot) => void;
  const h = harness({
    snapshot: staleSnapshot(),
    observedAt: 0,
    recheck: () => {
      setSnapshot(liveSnapshot(48, 72));
      return Promise.resolve();
    },
  });
  setSnapshot = h.setSnapshot;

  const report = await h.source.fetch({ mode: "pool" });
  assert.deepEqual(h.calls.recheck, ["a1"], "the first fetch heals the cache-only 5h reading");
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.deepEqual(report.windows.map((window) => window.id), ["active_five_hour", "pool_weekly"]);
  assert.equal(report.windows[0]!.remainingPct, 48);
  assert.equal(report.windows[1]!.remainingPct, 72);
  assert.equal(report.windows[0]!.summary, true);
  assert.equal(report.windows[1]!.summary, true);
  assert.equal(h.calls.signals[0]?.aborted, false);
});

test("fetch: a just-crossed 5h reset also triggers the stale self-heal", async () => {
  const crossed = liveSnapshot();
  crossed.quotaMonitor = undefined;
  crossed.accounts[0]!.quota!.windows[0]!.resetAt = iso(NOW - 1_000);
  const h = harness({ snapshot: crossed, observedAt: 0, recheck: () => Promise.resolve() });

  const report = await h.source.fetch({ mode: "pool" });
  assert.deepEqual(h.calls.recheck, ["a1"]);
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.deepEqual(report.windows.map((window) => window.id), ["active_five_hour", "pool_weekly"]);
  assert.equal(report.windows[0]!.summary, true);
});

test("fetch: a failed self-heal still returns both cached windows", async () => {
  const h = harness({ snapshot: staleSnapshot(), observedAt: 0, recheck: () => Promise.reject(new Error("upstream down")) });
  const report = await h.source.fetch({ mode: "pool" });
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.deepEqual(report.windows.map((window) => window.id), ["active_five_hour", "pool_weekly"]);
  assert.equal(report.windows[0]!.remainingPct, 36);
  assert.equal(report.windows[1]!.remainingPct, 67);
  assert.equal(report.windows[0]!.summary, true);
  assert.equal(report.windows[1]!.summary, true);
});

test("fetch: a hanging self-heal is cut off at 8s and aborts its signal while the cache is still shown", async () => {
  const h = harness({ snapshot: staleSnapshot(), observedAt: 0, recheck: () => new Promise<void>(() => {}) });
  const report = await h.source.fetch({ mode: "pool" });
  assert.equal(report.status, "available");
  if (report.status !== "available") return;
  assert.deepEqual(report.windows.map((window) => window.id), ["active_five_hour", "pool_weekly"]);
  assert.deepEqual(h.calls.delay, [GENTLE_RECHECK_TIMEOUT_MS]);
  assert.equal(h.calls.signals.length, 1);
  assert.equal(h.calls.signals[0]?.aborted, true);
});

test("fetch: stale-five-hour self-heal honors its 120s cooldown", async () => {
  const h = harness({ snapshot: staleSnapshot(), observedAt: 0, recheck: () => Promise.resolve() });
  await h.source.fetch({ mode: "pool" });
  assert.deepEqual(h.calls.recheck, ["a1"], "first fetch heals");
  h.advance(60_000);
  await h.source.fetch({ mode: "pool" });
  assert.deepEqual(h.calls.recheck, ["a1"], "60s later the stale cooldown suppresses a second heal");
  h.advance(60_000);
  await h.source.fetch({ mode: "pool" });
  assert.deepEqual(h.calls.recheck, ["a1", "a1"], "120s after the last heal another attempt is allowed");
  assert.equal(STALE_FIVE_HOUR_HEAL_COOLDOWN_MS, 120_000);
});

test("fetch: busy, no active account, or no login never self-heals but keeps the cached figures", async () => {
  const busy = harness({ snapshot: staleSnapshot(), observedAt: 0, busy: true, recheck: () => Promise.resolve() });
  const busyReport = await busy.source.fetch({ mode: "pool" });
  assert.deepEqual(busy.calls.recheck, []);
  assert.equal(busyReport.status, "available");
  if (busyReport.status === "available") {
    assert.deepEqual(busyReport.windows.map((window) => window.id), ["active_five_hour", "pool_weekly"]);
  }

  const noActive = harness({ snapshot: staleSnapshot(), observedAt: 0, activeId: null, recheck: () => Promise.resolve() });
  const noActiveReport = await noActive.source.fetch({ mode: "pool" });
  assert.deepEqual(noActive.calls.recheck, []);
  assert.equal(noActiveReport.status, "available");
  if (noActiveReport.status === "available") {
    assert.deepEqual(noActiveReport.windows.map((window) => window.id), ["active_five_hour", "pool_weekly"]);
  }

  const noLoginSnapshot = staleSnapshot();
  noLoginSnapshot.activeEmail = null;
  const noLogin = harness({ snapshot: noLoginSnapshot, observedAt: 0, recheck: () => Promise.resolve() });
  const noLoginReport = await noLogin.source.fetch({ mode: "pool" });
  assert.deepEqual(noLogin.calls.recheck, []);
  assert.equal(noLoginReport.status, "available");
  if (noLoginReport.status === "available") {
    assert.deepEqual(noLoginReport.windows.map((window) => window.id), ["pool_weekly"]);
  }
});

test("fetch: a fresh automatic cycle never self-heals", async () => {
  const h = harness({ observedAt: 0 });
  await h.source.fetch({ mode: "pool" });
  h.advance(AUTO_FETCH_MIN_GAP_MS + 1_000);
  await h.source.fetch({ mode: "pool" });
  assert.deepEqual(h.calls.recheck, [], "a fresh 5h reading keeps automatic cycles free of vendor reads");
  assert.deepEqual(h.calls.delay, []);
});