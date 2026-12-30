/**
 * R240 R2 跨机复审收口回归：
 * - R2-M1：record 与 reuse 共用同一备用配额完整性校验（requiredGroups + now + STANDBY_CACHE_MAX_AGE_MS/isWindowUsable）。
 *   缺 weekly / 缺 requiredGroup / 过期 / NaN 等部分快照绝不被 hasUnsampledStandbyCandidate 当成完整缓存，
 *   冷归位不得走 fast-path 跳过 live 探测；新强号（live 返回完整强配额）必须触发真实冷归位。
 * - R2-S1：真实 contribute 并发 refresh / toggle 与在飞冷归位 live 探测竞态，旧代际迟到结果不得回填，下轮必须 live。
 * - R2-O1：所有直接与周期 syncAccounts 经统一跟踪器刷新 lastAccountRosterFingerprint，不重复多清新鲜负缓存。
 *
 * 先红后绿：R2-M1 单元/行为在未改生产码的 e8dabff7 上必红；R2-S1 并发回归与 R2-O1 静态接线在修复后全绿。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { AccountProvider } from "../server/account-provider.ts";
import { ManagedBackend } from "../server/managed-backend.ts";
import { PaseoLocalClient } from "../server/paseo-client.ts";
import { RuntimeBroker } from "../server/runtime-broker.ts";
import { StateStore } from "../server/state.ts";
import { WinCredService } from "../server/wincred.ts";
import { control, getSnapshot } from "../shared/contracts.ts";
import { STANDBY_CACHE_MAX_AGE_MS, type NormalizedAccountQuota, type NormalizedGroup, type StandbySample } from "../server/quota-store.ts";

const NOW0 = 2_000_000_000_000;
const REAL_DATE_NOW = Date.now;
const TTL = STANDBY_CACHE_MAX_AGE_MS;

async function loadCacheModule(): Promise<any> {
  return import("../server/cold-reclaim-cache.ts");
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleepReal = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function unitQuota(groups: NormalizedGroup[], overrides: Partial<NormalizedAccountQuota> = {}): NormalizedAccountQuota {
  return { fetchedAt: NOW0, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(), groups, ...overrides };
}

function unitGroup(groupId: string, overrides: Partial<NormalizedGroup> = {}): NormalizedGroup {
  return {
    groupId, name: groupId === "gemini" ? "Gemini Models" : "Claude and GPT models",
    w5h: { remaining: 0.8, resetAt: NOW0 + 2 * 3_600_000, observedAt: NOW0 },
    weekly: { remaining: 0.8, resetAt: NOW0 + 5 * 86_400_000, observedAt: NOW0 },
    ...overrides,
  };
}

function unitSample(quota: NormalizedAccountQuota | undefined, overrides: Partial<StandbySample> = {}): StandbySample {
  return { accountId: "b1", email: "b1@example.test", source: "live", ...(quota ? { quota } : {}), ...overrides };
}

function negative(overrides: Record<string, unknown> = {}) {
  return {
    action: "keep", pressure: "ok", confirmedZero: false, requiredGroups: ["gemini"],
    reasonCode: "cold-idle-reclaim-not-worthwhile",
    reasonText: "当前账号续航仍够用，冷缓存归位暂不值得切换。", audits: [], ...overrides,
  } as any;
}

test("R240 R2-M1 unit: 单一共享完整性校验按 requiredGroups+now+15min/isWindowUsable 拒绝缺 weekly/缺组/过期/NaN 部分快照", async () => {
  const mod = await loadCacheModule();
  assert.equal(typeof mod.coldReclaimStandbyFreshUntil, "function", "must export the single shared freshness/completeness validator");
  const freshUntil = mod.coldReclaimStandbyFreshUntil as (samples: readonly StandbySample[], requiredGroups: readonly string[], now: number, maxAgeMs?: number) => number | null;
  const unsampled = mod.hasUnsampledStandbyCandidate as (samples: readonly StandbySample[], requiredGroups: readonly string[], now: number, maxAgeMs?: number) => boolean;
  const required = ["gemini"] as const;
  const full = unitSample(unitQuota([unitGroup("gemini")]));
  const fullDeadline = freshUntil([full], required, NOW0);
  assert.equal(typeof fullDeadline, "number");
  assert.equal(fullDeadline, NOW0 + TTL, "complete fresh readings yield the inclusive 15min deadline");
  assert.equal(unsampled([full], required, NOW0), false);
  // Boundaries: exactly 15min old is still usable (isWindowUsable inclusive); reset boundary passed is stale.
  const exactBoundary = unitSample(unitQuota([unitGroup("gemini", {
    w5h: { remaining: 0.8, resetAt: NOW0 + 2 * 3_600_000, observedAt: NOW0 - TTL },
    weekly: { remaining: 0.8, resetAt: NOW0 + 5 * 86_400_000, observedAt: NOW0 },
  })]));
  assert.equal(freshUntil([exactBoundary], required, NOW0), NOW0, "oldest supporting reading at exactly 15min yields deadline NOW0 (inclusive)");
  assert.equal(unsampled([exactBoundary], required, NOW0), false);
  // Only required groups participate; an extra non-required partial group must not poison completeness.
  const extraPartial = unitSample(unitQuota([
    unitGroup("gemini"),
    unitGroup("claude-gpt", { weekly: null }),
  ]));
  assert.equal(typeof freshUntil([extraPartial], required, NOW0), "number");
  assert.equal(unsampled([extraPartial], required, NOW0), false);

  const missingWeekly = unitSample(unitQuota([unitGroup("gemini", { weekly: null })]));
  const missingGroup = unitSample(unitQuota([unitGroup("gemini")]));
  const expiredObserved = unitSample(unitQuota([unitGroup("gemini", {
    w5h: { remaining: 0.8, resetAt: NOW0 + 2 * 3_600_000, observedAt: NOW0 - TTL - 1 },
    weekly: { remaining: 0.8, resetAt: NOW0 + 5 * 86_400_000, observedAt: NOW0 - TTL - 1 },
  })]));
  const resetExpired = unitSample(unitQuota([unitGroup("gemini", {
    w5h: { remaining: 0.8, resetAt: NOW0 - 5_000, observedAt: NOW0 - 10_000 },
  })]));
  const nanRemaining = unitSample(unitQuota([unitGroup("gemini", {
    w5h: { remaining: Number.NaN, resetAt: NOW0 + 2 * 3_600_000, observedAt: NOW0 },
  })]));
  const infinityRemaining = unitSample(unitQuota([unitGroup("gemini", {
    weekly: { remaining: Number.POSITIVE_INFINITY, resetAt: NOW0 + 5 * 86_400_000, observedAt: NOW0 },
  })]));
  const nullRemaining = unitSample(unitQuota([unitGroup("gemini", {
    weekly: { remaining: null as any, resetAt: NOW0 + 5 * 86_400_000, observedAt: NOW0 },
  })]));
  const nanObservedAt = unitSample(unitQuota([unitGroup("gemini", {
    w5h: { remaining: 0.8, resetAt: NOW0 + 2 * 3_600_000, observedAt: Number.NaN },
  })]));
  const cases: Array<{ label: string; samples: StandbySample[]; groups: readonly string[]; now?: number }> = [
    { label: "missing weekly window", samples: [full, missingWeekly], groups: required },
    { label: "missing required group", samples: [full, missingGroup], groups: ["gemini", "claude-gpt"] },
    { label: "expired observedAt beyond 15min", samples: [expiredObserved], groups: required },
    { label: "expired at reset boundary", samples: [resetExpired], groups: required },
    { label: "NaN remainingFraction", samples: [nanRemaining], groups: required },
    { label: "Infinity remainingFraction", samples: [infinityRemaining], groups: required },
    { label: "null remainingFraction", samples: [nullRemaining], groups: required },
    { label: "NaN observedAt", samples: [nanObservedAt], groups: required },
    { label: "skipped/no-quota", samples: [full, { accountId: "b2", email: "b2@example.test", source: "skipped", skipReason: "no-quota" }], groups: required },
    { label: "unavailability marked", samples: [full, { ...unitSample(unitQuota([unitGroup("gemini")]), { accountId: "b2" }), source: "cache", unavailability: { kind: "needs-auth", reason: "needs reauth" } as any }], groups: required },
    { label: "missing quota", samples: [full, unitSample(undefined, { accountId: "b2" })], groups: required },
    { label: "forbidden quota", samples: [full, unitSample(unitQuota([unitGroup("gemini")], { forbidden: true }), { accountId: "b2" })], groups: required },
    { label: "restricted quota", samples: [full, unitSample(unitQuota([unitGroup("gemini")], { restricted: true }), { accountId: "b2" })], groups: required },
    { label: "empty requiredGroups fails closed", samples: [full], groups: [] },
    { label: "clock far in future expires reading", samples: [full], groups: required, now: NOW0 + TTL + 1 },
  ];
  for (const c of cases) {
    const now = c.now ?? NOW0;
    assert.equal(freshUntil(c.samples, c.groups, now), null, `${c.label}: shared validator must reject`);
    assert.equal(unsampled(c.samples, c.groups, now), true, `${c.label}: reuse-side hasUnsampledStandbyCandidate must reject`);
  }
});

test("R240 R2-M1 unit: record 侧复用同一 requiredGroups 完整性校验，缺 requiredGroup/部分快照不落缓存", async () => {
  const mod = await loadCacheModule();
  const cache = new mod.ColdReclaimNegativeCache();
  const fullGemini = unitSample(unitQuota([unitGroup("gemini")]));
  const base = {
    decision: negative(), accountId: "cur", rosterFingerprint: "roster-r2", now: NOW0,
    generation: cache.generation,
  };
  // Old record only checked the groups physically present and would cache this negative despite missing required claude-gpt.
  assert.equal(cache.record({ ...base, samples: [fullGemini], requiredGroups: ["gemini", "claude-gpt"] }), false, "record must reject when a required group is absent");
  assert.equal(cache.reuse({ now: NOW0 + 1, accountId: "cur", generation: cache.generation, rosterFingerprint: "roster-r2", decision: negative() }), null);
  // Reuse-side and record-side must agree on the same partial snapshot: missing weekly is incomplete on both sides.
  const missingWeekly = unitSample(unitQuota([unitGroup("gemini", { weekly: null })]));
  assert.equal(mod.hasUnsampledStandbyCandidate([missingWeekly], ["gemini"], NOW0), true);
  assert.equal(cache.record({ ...base, generation: cache.generation, samples: [missingWeekly], requiredGroups: ["gemini"] }), false);
  assert.equal(cache.record({ ...base, generation: cache.generation, samples: [fullGemini], requiredGroups: ["gemini"] }), true);
  assert.ok(cache.reuse({ now: NOW0 + 1, accountId: "cur", generation: cache.generation, rosterFingerprint: "roster-r2", decision: negative() }));
});

test("R240 R2-M1 wiring: record 与 reuse 两侧共用 coldReclaimStandbyFreshUntil，index 传入当前 requiredGroups/now，syncAccounts 统一跟踪名册指纹", () => {
  const cacheSource = readFileSync(fileURLToPath(new URL("../server/cold-reclaim-cache.ts", import.meta.url)), "utf8");
  assert.match(cacheSource, /import \{ STANDBY_CACHE_MAX_AGE_MS, isWindowUsable, type StandbySample \} from "\.\/quota-store\.ts";/);
  assert.match(cacheSource, /export function coldReclaimStandbyFreshUntil\(\s*samples: readonly StandbySample\[\],\s*requiredGroups: readonly string\[\],\s*now: number,\s*maxAgeMs: number = STANDBY_CACHE_MAX_AGE_MS,?\s*\): number \| null/, "single exported shared validator");
  assert.match(cacheSource, /export function hasUnsampledStandbyCandidate\(\s*samples: readonly StandbySample\[\],\s*requiredGroups: readonly string\[\],\s*now: number,\s*maxAgeMs: number = STANDBY_CACHE_MAX_AGE_MS,?\s*\): boolean \{\s*return coldReclaimStandbyFreshUntil\(samples, requiredGroups, now, maxAgeMs\) === null;/, "reuse side delegates to the shared validator");
  assert.match(cacheSource, /const validUntil = coldReclaimStandbyFreshUntil\(input\.samples, input\.requiredGroups, input\.now, ttlMs\);/, "record side delegates to the same shared validator");
  assert.doesNotMatch(cacheSource, /function supportingFreshUntil/, "old divergent record-only validator removed");
  const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.match(source, /!hasUnsampledStandbyCandidate\(cached, cachedCold\.requiredGroups, now\)/, "reuse passes current requiredGroups and evaluation now");
  assert.match(source, /coldReclaimNegativeCache\.record\(\{\s*decision: liveCold,\s*samples: sampled,\s*accountId: currentAccountId,\s*rosterFingerprint,\s*generation: coldCacheGeneration,\s*requiredGroups: liveCold\.requiredGroups,\s*now: probeNow,?\s*\}\);/, "record passes live decision requiredGroups");
  // R2-O1: every index syncAccounts call goes through one tracked wrapper that updates the roster fingerprint.
  assert.match(source, /const syncAccountsTracked = async \(timeoutMs\?: number, outerSignal\?: AbortSignal\) => \{\s*const synced = await quotaStore\.syncAccounts\(timeoutMs, outerSignal\);\s*const rosterFingerprint = coldReclaimRosterFingerprint\(synced\);\s*if \(lastAccountRosterFingerprint !== null && rosterFingerprint !== lastAccountRosterFingerprint\) \{\s*coldReclaimNegativeCache\.clear\(\);\s*\}\s*lastAccountRosterFingerprint = rosterFingerprint;\s*return synced;\s*\};/, "single tracked syncAccounts wrapper updates fingerprint and clears on roster change");
  const rawSyncCalls = source.match(/quotaStore\.syncAccounts\(/g) ?? [];
  assert.equal(rawSyncCalls.length, 1, "only the tracked wrapper may call quotaStore.syncAccounts directly");
  const trackedCalls = source.match(/syncAccountsTracked\(/g) ?? [];
  assert.ok(trackedCalls.length >= 8, `all 8 direct/periodic call sites use the wrapper, got ${trackedCalls.length}`);
  for (const site of [
    "await syncAccountsTracked().catch(() => undefined);", // electFallbackTarget
    "await syncAccountsTracked().catch((err) => {", // startup
    "await syncAccountsTracked().catch(() => undefined);", // periodic tick (also electFallback)
    "syncAccountsTracked(),", // buildSnapshot refreshMeta
    "await syncAccountsTracked(REFRESH_ACCOUNT_SYNC_TIMEOUT_MS).catch(() => undefined);", // manual refresh
    "await syncAccountsTracked();", // manual switch / remove / authorization
  ]) assert.ok(source.includes(site), `expected tracked call site: ${site}`);
  const tickStart = source.indexOf("async function runTick(");
  const tickSync = source.indexOf("if (!quotaStore.accounts().length || now - lastSyncedAccountsAt >= 60_000)", tickStart);
  const tickSyncEnd = source.indexOf("if (!exclusive && !authorization && !engine.inFlight)", tickSync);
  const tickRegion = source.slice(tickSync, tickSyncEnd);
  assert.match(tickRegion, /await syncAccountsTracked\(\)\.catch\(\(\) => undefined\);/, "periodic tick uses tracked sync");
  assert.doesNotMatch(tickRegion, /coldReclaimNegativeCache\.clear\(\)/, "periodic tick no longer duplicates roster invalidation outside the wrapper");
  assert.doesNotMatch(tickRegion, /coldReclaimRosterFingerprint/, "fingerprint update lives only in the wrapper");
});

type Level = "weak" | "moderate" | "boost";

function makeQuota(now: number, level: Level) {
  const fiveHour = level === "moderate" ? 0.2 : level === "boost" ? 1.0 : 0.05;
  const weekly = level === "moderate" ? 0.2 : level === "boost" ? 1.0 : 0.05;
  return {
    lastUpdated: Math.floor(now / 1000),
    subscriptionTier: "PRO",
    forbidden: false,
    groups: [{
      name: "Gemini Models",
      buckets: [
        { id: "5h", window: "5h", remainingFraction: fiveHour, resetTime: new Date(now + 2 * 3_600_000).toISOString(), observedAt: now },
        { id: "weekly", window: "weekly", remainingFraction: weekly, resetTime: new Date(now + 5 * 86_400_000).toISOString(), observedAt: now },
      ],
    }],
    models: [],
  };
}

type PartialSnapshotMode = "missing-weekly" | "missing-required-group" | "expired-reset" | "nan-remaining";

function partialStrongStoredQuota(now: number, mode: PartialSnapshotMode): any {
  const quota = makeQuota(now, "boost");
  const group = quota.groups[0]!;
  if (mode === "missing-weekly") {
    group.buckets = group.buckets.filter((b) => b.window !== "weekly");
  } else if (mode === "missing-required-group") {
    group.name = "Claude and GPT models";
  } else if (mode === "expired-reset") {
    const w5h = group.buckets.find((b) => b.window === "5h")!;
    w5h.observedAt = now - 10_000;
    w5h.resetTime = new Date(now - 5_000).toISOString();
    const weekly = group.buckets.find((b) => b.window === "weekly")!;
    weekly.observedAt = now - 10_000;
  } else {
    const weekly = group.buckets.find((b) => b.window === "weekly")!;
    weekly.remainingFraction = Number.NaN;
  }
  return quota;
}

interface Harness {
  readonly fakeClock: { now: number };
  readonly candidateFetches: Map<string, number>;
  readonly fetchOverrides: Map<string, (produce: () => any) => Promise<any>>;
  readonly levels: Map<string, Level>;
  readonly infos: string[];
  readonly errors: string[];
  readonly warnings: string[];
  readonly accounts: () => any[];
  readonly currentEmail: () => string;
  readonly invoke: (name: string, input: unknown) => Promise<any>;
  readonly electionLogs: () => any[];
  readonly coldLogs: () => any[];
  readonly sleep: (ms: number) => Promise<void>;
  readonly waitFor: (predicate: () => boolean, timeoutMs: number) => Promise<boolean>;
}

async function withColdHarness(
  initial: Array<{ id: string; email: string; level: Level }>,
  run: (h: Harness) => Promise<void>,
): Promise<void> {
  const fakeClock = { now: NOW0 };
  Date.now = () => fakeClock.now;
  const home = await mkdtemp(join(tmpdir(), "r240-r2-"));
  const dataDir = join(home, "plugin-data", "antigravity-accounts");
  await mkdir(dataDir, { recursive: true });
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const levels = new Map<string, Level>();
  let accounts: any[] = initial.map((a) => { levels.set(a.id, a.level); return { id: a.id, email: a.email, name: null, disabled: false, quota: null }; });
  const candidateFetches = new Map<string, number>();
  const fetchOverrides = new Map<string, (produce: () => any) => Promise<any>>();
  let currentEmail = initial[0]!.email;
  const infos: string[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const originalInfo = console.info;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.info = (...args: unknown[]) => { infos.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  const restore: Array<() => void> = [];
  const patch = (target: any, key: string, value: any) => {
    const original = target[key];
    target[key] = value;
    restore.push(() => { target[key] = original; });
  };
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const seed = new StateStore(dataDir);
    await seed.load();
    await seed.update((draft) => {
      draft.autoSwitchEnabled = true;
      draft.coldIdleReclaimEnabled = true;
      draft.lastRealAgTurnEndAt = NOW0 - 2 * 3_600_000;
      draft.lastManualSwitchAt = NOW0 - 3 * 3_600_000;
      draft.cooldown = { until: 0, departedAccountIds: [] };
      draft.pendingResumes = [];
    });
    seed.dispose();

    const agentDetail = (id: string) => ({
      id, provider: "antigravity", status: "idle", model: "gemini-4-neon",
      archivedAt: null, lastUserMessageAt: null, activeTurn: null, pendingPermissions: [],
    });
    let bridges: any[] = [{
      agentId: "s1", bridgePid: 2000, childPid: 3000, email: currentEmail,
      busy: false, ready: true, starting: false, sessionIds: ["native-s1"],
    }];
    const reloadLive = (id: string) => {
      const next = { agentId: id, bridgePid: 4000, childPid: 5000, email: currentEmail, busy: false, ready: true, starting: false, sessionIds: ["native-s1"] };
      const existing = bridges.find((b) => b.agentId === id);
      if (existing) Object.assign(existing, next);
      else bridges.push(next);
    };
    patch(RuntimeBroker.prototype, "start", async function () {});
    patch(RuntimeBroker.prototype, "dispose", async function () {});
    patch(RuntimeBroker.prototype, "snapshot", function () { return bridges; });
    patch(RuntimeBroker.prototype, "closeAll", async function () { const ids = bridges.map((b) => b.agentId); bridges = []; return ids; });
    patch(RuntimeBroker.prototype, "setGate", function () {});
    patch(RuntimeBroker.prototype, "isBlocked", function () { return false; });
    patch(AccountProvider.prototype, "start", async function () {});
    patch(AccountProvider.prototype, "dispose", async function () {});
    patch(ManagedBackend.prototype, "listAccounts", async function () { return accounts; });
    patch(ManagedBackend.prototype, "dispose", async function () {});
    patch(ManagedBackend.prototype, "removeAccount", async function (id: string) {
      accounts = accounts.filter((a) => a.id !== id);
      return undefined;
    });
    patch(ManagedBackend.prototype, "beginAuthorization", async function () {
      return { url: "https://example.test/authorize?state=r240-r2", state: "r240-r2-state", redirectUri: "http://localhost/r240-r2" };
    });
    patch(ManagedBackend.prototype, "submitAuthorizationCode", async function () {
      const account = accounts.find((a) => a.id !== "acct-active")!;
      account.quota = makeQuota(fakeClock.now, levels.get(account.id) ?? "weak");
      return { id: account.id, email: account.email, name: account.name, disabled: account.disabled, quota: null };
    });
    patch(ManagedBackend.prototype, "completeAuthorization", async function (this: any) {
      return (ManagedBackend.prototype as any).submitAuthorizationCode.call(this);
    });
    patch(ManagedBackend.prototype, "hasActiveAuthorization", function () { return false; });
    patch(ManagedBackend.prototype, "cancelAuthorization", async function () {});
    patch(ManagedBackend.prototype, "fetchQuota", async function (accountId: string) {
      if (accountId !== "acct-active") candidateFetches.set(accountId, (candidateFetches.get(accountId) ?? 0) + 1);
      const produce = () => makeQuota(fakeClock.now, levels.get(accountId) ?? "weak");
      const override = fetchOverrides.get(accountId);
      return override ? await override(produce) : produce();
    });
    patch(WinCredService.prototype, "readEmail", async function () { return currentEmail; });
    patch(WinCredService.prototype, "writeAccount", async function (_path: string, accountId: string) {
      const target = accounts.find((a) => a.id === accountId);
      if (!target) throw new Error("unknown test switch target");
      currentEmail = target.email;
    });
    patch(WinCredService.prototype, "listAgyPids", async function () { return []; });
    patch(PaseoLocalClient.prototype, "connect", async function () {
      return {
        fetchAgents: async () => ({
          entries: [{ agent: { id: "s1", title: "s1", status: "idle", provider: "antigravity/gemini-4-neon", model: "gemini-4-neon" } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        cancelAgent: async () => {},
        sendAgentMessage: async () => {},
        getDaemonConfig: async () => ({ config: { providers: {} } }),
        patchDaemonConfig: async () => ({ config: { providers: {} } }),
      };
    });
    patch(PaseoLocalClient.prototype, "prepareBridge", async function () { return join(dataDir, "runtime", "agy-bridge.mjs"); });
    patch(PaseoLocalClient.prototype, "resolveNodeExecutable", async function () { return "node"; });
    patch(PaseoLocalClient.prototype, "loadConfig", async function () {
      return { agents: { providers: { antigravity: { command: ["agy", "acp"] } } } };
    });
    patch(PaseoLocalClient.prototype, "dispose", async function () {});

    const handlers = new Map<string, (input: any, context: any) => any>();
    const hooks = new Map<string, (...args: any[]) => any>();
    const serviceBase: any = {
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "s1", title: "s1", status: "idle", provider: "antigravity/gemini-4-neon", model: "gemini-4-neon" } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
        ref: (id: string) => ({
          reload: async () => { reloadLive(id); return { agent: agentDetail(id), project: null }; },
          timeline: { pages: () => (async function* () {})() },
        }),
      },
      config: { get: async () => ({ config: { providers: {} } }), patch: async () => ({ config: { providers: {} } }) },
    };
    const server: any = {
      host: { id: "host-r240-r2", label: "host-r240-r2" },
      dataDir,
      paseo: serviceBase,
      notifications: { send: async () => ({ status: "suppressed", reason: "test" }) },
      registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: {} }), subscribe: () => () => {} }),
      handle: (contract: any, handler: any) => { handlers.set(contract.name, handler); },
      addHook: (name: string, handler: any) => { hooks.set(name, handler); },
      registerUsageSource: () => {},
      registerProvider: () => {},
      registerTunnelProvider: () => () => {},
      authentication: {},
    };
    const mod: any = await import("../index.server.ts");
    cleanup = (mod.default(server) as unknown as () => Promise<void>);
    const invoke = async (name: string, input: unknown): Promise<any> => {
      const handler = handlers.get(name);
      assert.ok(handler, `RPC not registered: ${name}`);
      return handler!(input, {});
    };
    const electionLogs = () => infos
      .filter((line) => line.includes("[antigravity-accounts] election "))
      .map((line) => { try { return JSON.parse(line.slice(line.indexOf("{"))); } catch { return null; } })
      .filter(Boolean);
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const waitFor = async (predicate: () => boolean, timeoutMs: number) => {
      const deadline = REAL_DATE_NOW() + timeoutMs;
      while (REAL_DATE_NOW() < deadline) {
        if (predicate()) return true;
        await sleep(25);
      }
      return predicate();
    };
    const h: Harness = {
      fakeClock, candidateFetches, fetchOverrides, levels, infos, errors, warnings,
      accounts: () => accounts,
      currentEmail: () => currentEmail,
      invoke, electionLogs,
      coldLogs: () => electionLogs().filter((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" || entry.reasonCode === "cold-idle-reclaim"),
      sleep, waitFor,
    };
    await run(h);
  } finally {
    try { await cleanup?.(); } catch { /* teardown best-effort */ }
    while (restore.length) restore.pop()!();
    console.info = originalInfo;
    console.error = originalError;
    console.warn = originalWarn;
    Date.now = REAL_DATE_NOW;
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function primeNegative(h: Harness): Promise<void> {
  await h.invoke(getSnapshot.name, {});
  const first = await h.waitFor(() => h.coldLogs().some((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined), 8_000);
  assert.ok(first, `首轮 live 冷归位应产出负向 keep；infos=${JSON.stringify(h.infos.slice(-6))} errors=${JSON.stringify(h.errors.slice(-4))}`);
  await h.sleep(1_800);
}

for (const mode of ["missing-weekly", "missing-required-group", "expired-reset", "nan-remaining"] as const) {
  test(`R240 R2-M1 behavior[${mode}]: 备用号缓存更新为不完整部分快照后绝不走 fast-path，新强号 live 返回完整配额时触发真实冷归位`, { timeout: 40_000 }, async () => {
    await withColdHarness([
      { id: "acct-active", email: "active@example.test", level: "moderate" },
      { id: "acct-standby-1", email: "standby1@example.test", level: "weak" },
      { id: "acct-standby-2", email: "standby2@example.test", level: "weak" },
      { id: "acct-standby-3", email: "standby3@example.test", level: "weak" },
    ], async (h) => {
      await primeNegative(h);
      const ids = ["acct-standby-1", "acct-standby-2", "acct-standby-3"];
      const target = "acct-standby-1";
      const baseline = new Map(ids.map((id) => [id, h.candidateFetches.get(id) ?? 0]));
      h.fakeClock.now += 600_000; // still inside 15min negative TTL, past 300s cooldown and 60s sync interval
      // The stored account roster now carries a newer partial strong quota snapshot for one existing standby.
      // Its roster metadata is unchanged; only quota completeness differs. Live fetchQuota would return a full boost quota.
      h.levels.set(target, "boost");
      h.accounts().find((a) => a.id === target)!.quota = partialStrongStoredQuota(h.fakeClock.now, mode);
      const logsBefore = h.electionLogs().length;
      await h.invoke(getSnapshot.name, {});
      const switchedDecision = await h.waitFor(() => h.electionLogs().slice(logsBefore).some((entry) => entry.reasonCode === "cold-idle-reclaim" && entry.sampling === undefined), 8_000);
      const newLogs = h.electionLogs().slice(logsBefore);
      const delta = ids.map((id) => [id, (h.candidateFetches.get(id) ?? 0) - baseline.get(id)!] as const);
      assert.ok(switchedDecision, `[${mode}] 部分快照绝不能被当作完整缓存走 fast-path，必须 live 探测并冷归位；newLogs=${JSON.stringify(newLogs)} delta=${JSON.stringify(delta)} errors=${JSON.stringify(h.errors.slice(-4))}`);
      assert.ok(delta.every(([, n]) => n >= 1), `[${mode}] 全部备用候选均须重新 live 采样；delta=${JSON.stringify(delta)}`);
      const decisionLog = newLogs.find((entry) => entry.reasonCode === "cold-idle-reclaim");
      assert.equal(decisionLog.live, ids.length, `[${mode}] live 采样覆盖全部备用候选：${JSON.stringify(decisionLog)}`);
      const switched = await h.waitFor(() => h.currentEmail() === "standby1@example.test", 6_000);
      assert.ok(switched, `[${mode}] 新强号必须以完整 live 配额触发冷归位落定；currentEmail=${h.currentEmail()} errors=${JSON.stringify(h.errors.slice(-4))}`);
    });
  });
}

test("R240 R2-S1 behavior: 真实 contribute 并发 refresh 与在飞冷归位 live 探测竞态——旧代际迟到结果绝不回填，下轮重新 live 采样", { timeout: 40_000 }, async () => {
  await withColdHarness([
    { id: "acct-active", email: "active@example.test", level: "moderate" },
    { id: "acct-standby-1", email: "standby1@example.test", level: "weak" },
    { id: "acct-standby-2", email: "standby2@example.test", level: "weak" },
    { id: "acct-standby-3", email: "standby3@example.test", level: "weak" },
  ], async (h) => {
    const ids = ["acct-standby-1", "acct-standby-2", "acct-standby-3"];
    await primeNegative(h);
    // Clear the first-round entry and let the manual refresh settle BEFORE arming the gate, so the only
    // blocked candidate fetch below belongs to the cold-idle live evaluation itself (not the startup refresh).
    await h.invoke(control.name, { action: "refresh" });
    await h.sleep(2_000);
    const entered = deferred();
    const release = deferred();
    let armed = true;
    h.fetchOverrides.set("acct-standby-1", async (produce) => {
      if (armed) {
        armed = false;
        entered.resolve();
        await release.promise;
      }
      return produce();
    });
    h.fakeClock.now += 600_000;
    const logsBeforeOld = h.electionLogs().length;
    await h.invoke(getSnapshot.name, {});
    const enteredProbe = await Promise.race([entered.promise.then(() => true), sleepReal(8_000).then(() => false)]);
    assert.ok(enteredProbe, `冷归位 live 探测应进入挂起 gate；errors=${JSON.stringify(h.errors.slice(-4))}`);
    await sleepReal(100); // the evaluation already captured its generation before the backend fetch was entered
    // Concurrent real manual refresh while the first cold live probe is still in flight.
    const refreshResponse = await h.invoke(control.name, { action: "refresh" });
    assert.ok(refreshResponse?.snapshot, "并发 control refresh 正常返回；refresh 清空负缓存并递增内部代际");
    // Let the old in-flight probe finish after the refresh invalidation. Its live negative completion must be rejected by generation.
    release.resolve();
    const firstLog = await h.waitFor(() => h.electionLogs().slice(logsBeforeOld).some((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined), 8_000);
    assert.ok(firstLog, `旧在飞探测应完成并尝试 record；errors=${JSON.stringify(h.errors.slice(-4))}`);
    // Allow the concurrent manual refresh to finish refreshing all accounts without a new cold evaluation.
    await h.sleep(2_000);
    // Still inside the 15min window of the old verdict, past the 300s cold probe cooldown from that old probe.
    const beforeNext = new Map(ids.map((id) => [id, h.candidateFetches.get(id) ?? 0]));
    const logsBeforeNext = h.electionLogs().length;
    h.fakeClock.now += 600_000; // past cooldown and still inside 15min of the stale probe's would-be verdict
    await h.invoke(getSnapshot.name, {});
    const nextLive = await h.waitFor(() => h.electionLogs().slice(logsBeforeNext).some((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined), 8_000);
    const nextLogs = h.electionLogs().slice(logsBeforeNext);
    const delta = ids.map((id) => [id, (h.candidateFetches.get(id) ?? 0) - beforeNext.get(id)!] as const);
    assert.ok(nextLive, `refresh 后下轮必须重新 live 采样而非命中旧在飞迟到回填的负缓存；nextLogs=${JSON.stringify(nextLogs)} delta=${JSON.stringify(delta)}`);
    assert.ok(delta.every(([, n]) => n >= 1), `下轮全部备用候选重新 live；delta=${JSON.stringify(delta)}`);
    const liveLog = nextLogs.find((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined);
    assert.equal(liveLog.live, ids.length, `旧代际探测迟到结果未回填，下轮为全量 live：${JSON.stringify(liveLog)}`);
  });
});

test("R240 R2-S1 behavior: 真实 contribute 并发 toggle 关闭/重开与在飞冷归位 live 探测竞态——旧代际迟到结果绝不回填，重开后下轮重新 live 采样", { timeout: 40_000 }, async () => {
  await withColdHarness([
    { id: "acct-active", email: "active@example.test", level: "moderate" },
    { id: "acct-standby-1", email: "standby1@example.test", level: "weak" },
    { id: "acct-standby-2", email: "standby2@example.test", level: "weak" },
    { id: "acct-standby-3", email: "standby3@example.test", level: "weak" },
  ], async (h) => {
    const ids = ["acct-standby-1", "acct-standby-2", "acct-standby-3"];
    await primeNegative(h);
    await h.invoke(control.name, { action: "refresh" });
    await h.sleep(2_000);
    const entered = deferred();
    const release = deferred();
    let armed = true;
    h.fetchOverrides.set("acct-standby-2", async (produce) => {
      if (armed) {
        armed = false;
        entered.resolve();
        await release.promise;
      }
      return produce();
    });
    h.fakeClock.now += 600_000;
    const logsBeforeOld = h.electionLogs().length;
    await h.invoke(getSnapshot.name, {});
    const enteredProbe = await Promise.race([entered.promise.then(() => true), sleepReal(8_000).then(() => false)]);
    assert.ok(enteredProbe, `冷归位 live 探测应进入挂起 gate；errors=${JSON.stringify(h.errors.slice(-4))}`);
    await sleepReal(100);
    // Concurrent real toggle OFF while the old live probe is still in flight: clearDecision -> cache.clear() advances generation.
    const offResponse = await h.invoke(control.name, { action: "set-cold-idle-reclaim", enabled: false });
    assert.equal(offResponse?.snapshot?.coldIdleReclaimEnabled, false, "并发 toggle off 持久化并返回快照");
    release.resolve();
    const oldLog = await h.waitFor(() => h.electionLogs().slice(logsBeforeOld).some((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined), 8_000);
    assert.ok(oldLog, `旧在飞探测应完成并尝试 record；errors=${JSON.stringify(h.errors.slice(-4))}`);
    await h.sleep(500);
    // Re-enable cold reclaim and advance beyond the 300s cold probe cooldown while still inside 15min of the old verdict.
    h.fakeClock.now += 600_000; // past cooldown and still inside 15min of the stale probe's would-be verdict
    const beforeNext = new Map(ids.map((id) => [id, h.candidateFetches.get(id) ?? 0]));
    const logsBeforeNext = h.electionLogs().length;
    const onResponse = await h.invoke(control.name, { action: "set-cold-idle-reclaim", enabled: true });
    assert.equal(onResponse?.snapshot?.coldIdleReclaimEnabled, true, "toggle on 重新启用并唤醒 tick");
    const nextLive = await h.waitFor(() => h.electionLogs().slice(logsBeforeNext).some((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined), 8_000);
    const nextLogs = h.electionLogs().slice(logsBeforeNext);
    const delta = ids.map((id) => [id, (h.candidateFetches.get(id) ?? 0) - beforeNext.get(id)!] as const);
    assert.ok(nextLive, `toggle 后旧在飞探测绝不能回填负缓存，重开首轮必须重新 live；nextLogs=${JSON.stringify(nextLogs)} delta=${JSON.stringify(delta)}`);
    assert.ok(delta.every(([, n]) => n >= 1), `重开后全部备用候选重新 live；delta=${JSON.stringify(delta)}`);
    const liveLog = nextLogs.find((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined);
    assert.equal(liveLog.live, ids.length, `旧代际探测迟到结果未回填，重开首轮为全量 live：${JSON.stringify(liveLog)}`);
  });
});

test("R240 R2-O1 behavior: 直接 syncAccounts 更新名册指纹后，下一次周期同步不重复清除仍新鲜负缓存（fast-path 零探测）", { timeout: 40_000 }, async () => {
  await withColdHarness([
    { id: "acct-active", email: "active@example.test", level: "moderate" },
    { id: "acct-standby-1", email: "standby1@example.test", level: "weak" },
    { id: "acct-standby-2", email: "standby2@example.test", level: "weak" },
    { id: "acct-standby-3", email: "standby3@example.test", level: "weak" },
  ], async (h) => {
    const ids = ["acct-standby-1", "acct-standby-2", "acct-standby-3"];
    await primeNegative(h);
    // A direct (non-tick) syncAccounts path, exactly like getSnapshot(refreshMeta=true) / control paths.
    const observedBefore = new Map(ids.map((id) => [id, h.candidateFetches.get(id) ?? 0]));
    h.fakeClock.now += 600_000;
    // Invoke direct sync through getSnapshot refreshMeta=true without letting the periodic evaluate consume the cache first?
    // buildSnapshot(true) itself runs syncAccountsTracked; R2-O1 requires it to record the same roster fingerprint as periodic sync.
    await h.invoke(getSnapshot.name, {});
    // The tick woken by getSnapshot may evaluate once and reuse fast-path (zero live probes). Wait for its election log if any.
    await h.sleep(400);
    const firstDelta = ids.map((id) => (h.candidateFetches.get(id) ?? 0) - observedBefore.get(id)!);
    assert.ok(firstDelta.every((n) => n === 0), `直接 sync 后第一次冷归位应命中仍新鲜负缓存（不因同步路径重清）；delta=${JSON.stringify(firstDelta)}`);
    // Force another periodic sync cycle without changing roster metadata; it must not clear a fresh negative cache again.
    // Advance only 61s? Cold probe cooldown irrelevant for reuse; keep within TTL and past sync interval.
    await h.sleep(200);
    const logsBefore = h.electionLogs().length;
    h.fakeClock.now += 61_000;
    await h.invoke(getSnapshot.name, {});
    // Wake tick evaluates; if fingerprint tracking was split between direct and periodic sync, cache would have been cleared -> live probes.
    const reusedAgain = await h.waitFor(() => h.candidateFetches.get("acct-standby-1")! > observedBefore.get("acct-standby-1")!, 1_500);
    const delta = ids.map((id) => [id, (h.candidateFetches.get(id) ?? 0) - observedBefore.get(id)!] as const);
    assert.equal(reusedAgain, false, `未变更名册的后续周期同步不得多清一次新鲜负缓存；delta=${JSON.stringify(delta)} logs=${JSON.stringify(h.electionLogs().slice(logsBefore))}`);
    const laterLogs = h.electionLogs().slice(logsBefore);
    assert.ok(laterLogs.every((entry) => entry.sampling !== undefined || entry.reasonCode !== "cold-idle-reclaim-not-worthwhile"), `后续周期评估不得是 live 冷采样：${JSON.stringify(laterLogs)}`);
  });
});
