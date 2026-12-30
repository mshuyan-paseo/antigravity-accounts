/**
 * R240 R1（独立终审 1 必修 + 3 建议）回归：
 * - R1-M1：冷归位负缓存必须感知候选名册指纹（新增/删除/重授权/元数据变化），任何未命中缓存的备用候选
 *   存在时严禁复用旧负向 keep；remove、授权提交/完成与周期 syncAccounts 名册变化均显式失效。
 * - R1-S1：clear() 统一递增失效代际；并发/在飞旧 live 探测结束后因代际不匹配绝不回填负缓存。
 * - R1-S2 的真实挂起 tick 超时纠偏位于 tests/r240-ag-wincred-cache.test.ts。
 *
 * 先红后绿：以下 unit 与真实 contribute+QuotaStore 行为测试均针对未改生产码的 a80c4f4 编写。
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
import { STANDBY_CACHE_MAX_AGE_MS, type NormalizedAccountQuota, type StandbySample } from "../server/quota-store.ts";

const NOW0 = 2_000_000_000_000;
const REAL_DATE_NOW = Date.now;
const TTL = STANDBY_CACHE_MAX_AGE_MS;

async function loadCacheModule(): Promise<any> {
  return import("../server/cold-reclaim-cache.ts");
}

function quote(observedAt: number, remaining = 0.05, resetAt: number | null = observedAt + 2 * 3_600_000): NormalizedAccountQuota {
  return {
    fetchedAt: observedAt, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{
      groupId: "gemini", name: "Gemini Models",
      w5h: { remaining, resetAt, observedAt },
      weekly: { remaining, resetAt: observedAt + 5 * 86_400_000, observedAt },
    }],
  };
}

function sample(accountId: string, observedAt = NOW0, extra: Partial<StandbySample> = {}): StandbySample {
  return { accountId, email: `${accountId}@example.test`, source: "live", quota: quote(observedAt), ...extra };
}

function negative(overrides: Record<string, unknown> = {}) {
  return {
    action: "keep", pressure: "ok", confirmedZero: false, requiredGroups: ["gemini"],
    reasonCode: "cold-idle-reclaim-not-worthwhile",
    reasonText: "当前账号续航仍够用，冷缓存归位暂不值得切换。", audits: [], ...overrides,
  } as any;
}

function rosterAccount(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, email: `${id}@example.test`, name: null, disabled: false, quota: null, ...extra };
}

test("R240 R1-M1 unit: rosterFingerprint 对排序稳定、忽略配额读数变化，但区分新增/删除/重授权元数据变化", async () => {
  const mod = await loadCacheModule();
  assert.equal(typeof mod.coldReclaimRosterFingerprint, "function", "must export coldReclaimRosterFingerprint");
  const fp = mod.coldReclaimRosterFingerprint as (accounts: readonly unknown[]) => string;
  const a = rosterAccount("acct-a");
  const b = rosterAccount("acct-b", { email: "old-b@example.test", updatedAt: 111, authFingerprint: "auth-v1" });
  const base = fp([a, b]);
  assert.match(base, /^[a-f0-9]{64}$/, "stable SHA-256 digest");
  assert.equal(fp([b, a]), base, "account input order does not change the fingerprint");
  assert.notEqual(fp([a, b, rosterAccount("acct-new")]), base, "added standby changes fingerprint");
  assert.notEqual(fp([a]), base, "removed standby changes fingerprint");
  for (const [label, mutated] of [
    ["email changed / re-authorized identity", { ...b, email: "new-b@example.test" }],
    ["name changed", { ...b, name: "Renewed Account" }],
    ["enabled/disabled status", { ...b, disabled: true, disabledAt: 999 }],
    ["validation status metadata", { ...b, validationBlocked: true, validationBlockedReason: "reauth", validationBlockedUntil: NOW0 + 60_000 }],
    ["authFingerprint/updatedAt metadata", { ...b, authFingerprint: "auth-v2", updatedAt: 222 }],
    ["unknown future authorization metadata", { ...b, reauthorizedAt: 333 }],
  ] as Array<[string, Record<string, unknown>]>) {
    assert.notEqual(fp([a, mutated]), base, `${label} must change fingerprint`);
  }
  const quotaA = { lastUpdated: 1, groups: [], models: [] };
  const quotaB = { lastUpdated: 2, groups: [{ name: "Gemini Models", buckets: [] }], models: [] };
  assert.equal(fp([{ ...a, quota: quotaA }, b]), base, "volatile quota snapshot must not invalidate the roster fingerprint");
  assert.equal(fp([{ ...a, quota: quotaB }, b]), base, "quota refresh alone never changes the roster fingerprint");
  assert.equal(fp([]), fp([]), "empty roster deterministic");
  assert.notEqual(fp([]), base);
});

test("R240 R1-M1 unit: reuse 必须同时匹配当前内部 generation、accountId 与 rosterFingerprint；未缓存备用候选禁止复用", async () => {
  const mod = await loadCacheModule();
  const cache = new mod.ColdReclaimNegativeCache();
  assert.equal(typeof cache.generation, "number", "cache exposes monotonic invalidation generation");
  const generation = cache.generation;
  const roster = "roster-a";
  cache.record({ decision: negative(), samples: [sample("b1"), sample("b2")], accountId: "cur", rosterFingerprint: roster, generation, requiredGroups: ["gemini"], now: NOW0 });
  const ask = (over: Record<string, unknown> = {}) => cache.reuse({ now: NOW0 + 1000, accountId: "cur", rosterFingerprint: roster, generation, decision: negative(), ...over });
  assert.ok(ask());
  assert.equal(ask({ rosterFingerprint: "roster-b" }), null, "changed roster fingerprint must never reuse");
  assert.equal(ask({ accountId: "other" }), null);
  assert.equal(ask({ generation: generation + 1 }), null);
  // Missing/unsampled standby candidates block reuse even when the old entry itself is still fresh.
  const helper = (samples: readonly StandbySample[]) => mod.hasUnsampledStandbyCandidate(samples, ["gemini"], NOW0) as boolean;
  assert.equal(helper([sample("b1"), sample("b2")]), false);
  assert.equal(helper([sample("b1"), { accountId: "new", email: "new@example.test", source: "skipped", skipReason: "no-quota" }]), true, "new no-quota candidate blocks");
  assert.equal(helper([sample("b1"), sample("b2", NOW0, { quota: undefined, source: "skipped", skipReason: "no-quota" })]), true);
  assert.equal(helper([sample("b1"), sample("b2", NOW0, { quota: undefined })]), true);
  assert.equal(helper([{ accountId: "b1", email: "b1@example.test", source: "cache" }]), true);
  assert.equal(helper([{ accountId: "b1", email: "b1@example.test", source: "cache", quota: { ...quote(NOW0), restricted: true } }]), true);
});

test("R240 R1-S1 unit: clear() 递增失效代际，在飞旧 live 探测结束后因代际不匹配绝不回填负缓存", async () => {
  const mod = await loadCacheModule();
  const cache = new mod.ColdReclaimNegativeCache();
  const flightGeneration = cache.generation;
  assert.equal(typeof flightGeneration, "number", "clear() must be backed by an observable invalidation generation");
  const recordAt = (generation: number) => cache.record({
    decision: negative(), samples: [sample("b1", NOW0), sample("b2", NOW0)], accountId: "cur",
    rosterFingerprint: "roster-a", generation, requiredGroups: ["gemini"], now: NOW0,
  });
  recordAt(flightGeneration);
  assert.ok(cache.reuse({ now: NOW0 + 1, accountId: "cur", rosterFingerprint: "roster-a", generation: flightGeneration, decision: negative() }));
  // Manual refresh / toggle / roster event calls clear() while the old live probe is still in flight.
  cache.clear();
  const afterClear = cache.generation;
  assert.ok(afterClear > flightGeneration, "clear must advance the invalidation generation");
  assert.equal(cache.reuse({ now: NOW0 + 2, accountId: "cur", rosterFingerprint: "roster-a", generation: afterClear, decision: negative() }), null, "clear empties the entry immediately");
  // The old in-flight probe finally returns and tries to record with the generation captured at its start.
  recordAt(flightGeneration);
  assert.equal(cache.reuse({ now: NOW0 + 3, accountId: "cur", rosterFingerprint: "roster-a", generation: afterClear, decision: negative() }), null, "stale in-flight record must never repopulate after clear");
  // A new probe started after clear captures the new generation and may seed the cache normally.
  recordAt(afterClear);
  assert.ok(cache.reuse({ now: NOW0 + 4, accountId: "cur", rosterFingerprint: "roster-a", generation: afterClear, decision: negative() }));
  // A non-negative completion is itself an invalidation event and advances the generation as well.
  cache.record({ decision: negative({ action: "switch", switchMode: "cold-idle-reclaim", reasonCode: "cold-idle-reclaim" }), samples: [sample("b1", NOW0)], accountId: "cur", rosterFingerprint: "roster-a", generation: afterClear, requiredGroups: ["gemini"], now: NOW0 });
  assert.ok(cache.generation > afterClear);
  assert.equal(cache.reuse({ now: NOW0 + 5, accountId: "cur", rosterFingerprint: "roster-a", generation: cache.generation, decision: negative() }), null);
});

test("R240 R1 wiring: 周期 syncAccounts 检测名册变化显式 clear，remove 与授权提交/完成显式 clear，冷分支复用同时核对指纹与未缓存候选", async () => {
  const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.match(source, /import \{ ColdReclaimNegativeCache, coldReclaimRosterFingerprint, hasUnsampledStandbyCandidate \} from "\.\/server\/cold-reclaim-cache\.ts";/);
  assert.match(source, /let lastAccountRosterFingerprint: string \| null = null;/, "tracks last observed account roster metadata");
  const tickStart = source.indexOf("async function runTick(");
  const syncStart = source.indexOf("if (!quotaStore.accounts().length || now - lastSyncedAccountsAt >= 60_000)", tickStart);
  const syncEnd = source.indexOf("if (!exclusive && !authorization && !engine.inFlight)", syncStart);
  assert.ok(tickStart >= 0 && syncStart > tickStart && syncEnd > syncStart);
  const syncRegion = source.slice(syncStart, syncEnd);
  assert.match(syncRegion, /await syncAccountsTracked\(\)\.catch\(\(\) => undefined\);/, "periodic sync goes through the single tracked wrapper (R2-O1)");
  const trackedStart = source.indexOf("const syncAccountsTracked = async");
  const trackedRegion = source.slice(trackedStart, source.indexOf("};", trackedStart) + 2);
  assert.match(trackedRegion, /const synced = await quotaStore\.syncAccounts\(timeoutMs, outerSignal\);/, "tracked wrapper owns the real sync calls");
  assert.match(trackedRegion, /const rosterFingerprint = coldReclaimRosterFingerprint\(synced\);/, "sync computes roster fingerprint");
  assert.match(trackedRegion, /if \(lastAccountRosterFingerprint !== null && rosterFingerprint !== lastAccountRosterFingerprint\)\s*\{?\s*coldReclaimNegativeCache\.clear\(\);/, "changed roster/auth metadata explicitly invalidates and advances generation");
  assert.match(trackedRegion, /lastAccountRosterFingerprint = rosterFingerprint;/, "observed roster snapshot updated");
  const removeStart = source.indexOf('} else if (input.action === "remove") {');
  const authorizeStart = source.indexOf('} else if (input.action === "authorize") {', removeStart);
  const removeRegion = source.slice(removeStart, authorizeStart);
  assert.ok(removeStart >= 0 && authorizeStart > removeStart);
  assert.match(removeRegion, /await backend\.removeAccount\(target\.id\);[\s\S]{0,400}coldReclaimNegativeCache\.clear\(\);/, "successful remove explicitly clears negative cache");
  const authStart = source.indexOf('} else if (input.action === "submit-authorization" || input.action === "complete-authorization") {');
  const cancelStart = source.indexOf('} else if (input.action === "cancel-authorization") {', authStart);
  assert.ok(authStart >= 0 && cancelStart > authStart);
  const authRegion = source.slice(authStart, cancelStart);
  assert.match(authRegion, /const result = input\.action === "submit-authorization"[\s\S]{0,300}coldReclaimNegativeCache\.clear\(\);[\s\S]{0,200}quotaStore\.invalidateAccount\(result\.id\);/, "submit/complete authorization explicitly clears negative cache after a confirmed result");
  const evalStart = source.indexOf("async function evaluateAutoSwitch(");
  const evalEnd = source.indexOf("void initialized.then", evalStart);
  const evalBody = source.slice(evalStart, evalEnd);
  assert.match(evalBody, /const rosterFingerprint = coldReclaimRosterFingerprint\(quotaStore\.accounts\(\)\);/, "evaluation snapshots roster fingerprint");
  assert.match(evalBody, /const coldCacheGeneration = coldReclaimNegativeCache\.generation;/, "evaluation captures cache invalidation generation");
  assert.match(evalBody, /!hasUnsampledStandbyCandidate\(cached, cachedCold\.requiredGroups, now\)/, "any skipped/no-quota/partial required-group standby candidate blocks negative-cache reuse");
  assert.match(evalBody, /reusedCold = coldReclaimNegativeCache\.reuse\(\{\s*now, accountId: currentAccountId, generation: coldCacheGeneration, rosterFingerprint, decision: cachedCold,?\s*\}\);/, "reuse checks account+generation+roster+temporal freshness");
  assert.match(evalBody, /coldReclaimNegativeCache\.record\(\{\s*decision: liveCold,\s*samples: sampled,\s*accountId: currentAccountId,\s*rosterFingerprint,\s*generation: coldCacheGeneration,\s*requiredGroups: liveCold\.requiredGroups,\s*now: probeNow,?\s*\}\);/, "live record is bound to the captured roster+generation+requiredGroups so stale in-flight completions cannot seed");
});

type Level = "weak" | "moderate" | "boost" | "strong" | "exhausted";

function makeQuota(now: number, level: Level) {
  const fiveHour = level === "strong" ? 0.92 : level === "moderate" ? 0.2 : level === "boost" ? 1.0 : level === "exhausted" ? 0 : 0.05;
  const weekly = level === "strong" ? 0.90 : level === "moderate" ? 0.2 : level === "boost" ? 1.0 : level === "exhausted" ? 0 : 0.05;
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

interface Harness {
  readonly fakeClock: { now: number };
  readonly candidateFetches: Map<string, number>;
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
  readonly addAccount: (id: string, email: string, level: Level) => any;
  readonly authorizationTarget: { value: string };
  readonly reauthorizeWithStoredQuota: { value: boolean };
}

async function withColdHarness(
  initial: Array<{ id: string; email: string; level: Level }>,
  run: (h: Harness) => Promise<void>,
): Promise<void> {
  const fakeClock = { now: NOW0 };
  Date.now = () => fakeClock.now;
  const home = await mkdtemp(join(tmpdir(), "r240-r1-"));
  const dataDir = join(home, "plugin-data", "antigravity-accounts");
  await mkdir(dataDir, { recursive: true });
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const levels = new Map<string, Level>();
  let accounts: any[] = initial.map((a) => { levels.set(a.id, a.level); return { id: a.id, email: a.email, name: null, disabled: false, quota: null }; });
  const candidateFetches = new Map<string, number>();
  const authorizationTarget = { value: initial.find((a) => a.id !== "acct-active")!.id };
  const reauthorizeWithStoredQuota = { value: true };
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
      return { url: "https://example.test/authorize?state=r240", state: "r240-state", redirectUri: "http://localhost/r240" };
    });
    patch(ManagedBackend.prototype, "submitAuthorizationCode", async function () {
      const id = authorizationTarget.value;
      const account = accounts.find((a) => a.id === id);
      if (!account) throw new Error("test authorization target missing");
      if (reauthorizeWithStoredQuota.value) {
        // Simulates the backend returning freshly persisted quota metadata for the re-authorized account.
        // Metadata stays byte-identical to the previous roster snapshot so only the explicit auth event can invalidate.
        account.quota = makeQuota(fakeClock.now, levels.get(id) ?? "weak");
      }
      return { id, email: account.email, name: account.name, disabled: account.disabled, quota: null };
    });
    patch(ManagedBackend.prototype, "completeAuthorization", async function (this: any) {
      return (ManagedBackend.prototype as any).submitAuthorizationCode.call(this);
    });
    patch(ManagedBackend.prototype, "hasActiveAuthorization", function () { return false; });
    patch(ManagedBackend.prototype, "cancelAuthorization", async function () {});
    patch(ManagedBackend.prototype, "fetchQuota", async function (accountId: string) {
      if (accountId !== "acct-active") candidateFetches.set(accountId, (candidateFetches.get(accountId) ?? 0) + 1);
      return makeQuota(fakeClock.now, levels.get(accountId) ?? "weak");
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
      host: { id: "host-r240-r1", label: "host-r240-r1" },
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
      fakeClock, candidateFetches, levels, infos, errors, warnings,
      accounts: () => accounts,
      currentEmail: () => currentEmail,
      invoke, electionLogs,
      coldLogs: () => electionLogs().filter((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" || entry.reasonCode === "cold-idle-reclaim"),
      sleep, waitFor,
      addAccount: (id, email, level) => {
        levels.set(id, level);
        const account = { id, email, name: null, disabled: false, quota: null };
        accounts.push(account);
        return account;
      },
      authorizationTarget, reauthorizeWithStoredQuota,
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
  // Let the startup tick's scheduled refresh settle before baselining.
  await h.sleep(1_800);
}

test("R240 R1-M1 behavior: 新增高配额备用号进入后 15min 窗口内不得复用旧负缓存，必须 live 探测并冷归位至新号", { timeout: 40_000 }, async () => {
  await withColdHarness([
    { id: "acct-active", email: "active@example.test", level: "moderate" },
    { id: "acct-standby-1", email: "standby1@example.test", level: "weak" },
    { id: "acct-standby-2", email: "standby2@example.test", level: "weak" },
    { id: "acct-standby-3", email: "standby3@example.test", level: "weak" },
  ], async (h) => {
    await primeNegative(h);
    const oldIds = ["acct-standby-1", "acct-standby-2", "acct-standby-3"];
    const baseline = new Map(oldIds.map((id) => [id, h.candidateFetches.get(id) ?? 0]));
    assert.ok(oldIds.every((id) => baseline.get(id)! >= 1), "first round live-sampled the original weak standbys");
    // A new high-quota standby appears inside the 15min negative-cache window.
    h.addAccount("acct-standby-new", "new-strong@example.test", "boost");
    assert.equal(h.candidateFetches.get("acct-standby-new") ?? 0, 0, "new account has no quota cache and was never sampled before");
    const logsBefore = h.electionLogs().length;
    h.fakeClock.now += 600_000; // >=300s probe cooldown, >=60s sync interval, <15min negative TTL
    await h.invoke(getSnapshot.name, {});
    const switchedDecision = await h.waitFor(() => h.electionLogs().slice(logsBefore).some((entry) => entry.reasonCode === "cold-idle-reclaim" && entry.sampling === undefined), 8_000);
    const newLogs = h.electionLogs().slice(logsBefore);
    const delta = oldIds.map((id) => [id, (h.candidateFetches.get(id) ?? 0) - baseline.get(id)!] as const);
    const newFetches = h.candidateFetches.get("acct-standby-new") ?? 0;
    assert.ok(switchedDecision, `新增高配额备用号必须触发 live 冷归位决策而非复用旧负缓存；newLogs=${JSON.stringify(newLogs)} delta=${JSON.stringify(delta)} newFetches=${newFetches} errors=${JSON.stringify(h.errors.slice(-4))}`);
    assert.ok(newFetches >= 1, `新增备用号必须被实际 live 探测；newFetches=${newFetches}`);
    assert.ok(delta.every(([, n]) => n >= 1), `原有候选也已重新 live 采样；delta=${JSON.stringify(delta)}`);
    const decisionLog = newLogs.find((entry) => entry.reasonCode === "cold-idle-reclaim");
    assert.equal(decisionLog.sampling, undefined, "cold-idle-reclaim switch originates from a real live sample");
    assert.ok(decisionLog.live >= 4, `live sample count covers old standbys plus new strong account: ${JSON.stringify(decisionLog)}`);
    const switched = await h.waitFor(() => h.currentEmail() === "new-strong@example.test", 6_000);
    assert.ok(switched, `冷归位应实际落定到新增高配额账号；currentEmail=${h.currentEmail()} errors=${JSON.stringify(h.errors.slice(-4))} warnings=${JSON.stringify(h.warnings.slice(-4))}`);
  });
});

test("R240 R1-M1 behavior: remove 删除备用号后负缓存立即失效（显式 clear + 名册指纹），下一轮必须重新 live 采样剩余候选", { timeout: 40_000 }, async () => {
  await withColdHarness([
    { id: "acct-active", email: "active@example.test", level: "moderate" },
    { id: "acct-standby-1", email: "standby1@example.test", level: "weak" },
    { id: "acct-standby-2", email: "standby2@example.test", level: "weak" },
    { id: "acct-standby-3", email: "standby3@example.test", level: "weak" },
  ], async (h) => {
    await primeNegative(h);
    const removed = "acct-standby-3";
    const remaining = ["acct-standby-1", "acct-standby-2"];
    const baseline = new Map(remaining.map((id) => [id, h.candidateFetches.get(id) ?? 0]));
    const response = await h.invoke(control.name, { action: "remove", accountId: removed });
    assert.ok(response?.snapshot, "remove control returns snapshot");
    assert.equal(h.accounts().some((a) => a.id === removed), false, "test backend removed the standby");
    const logsBefore = h.electionLogs().length;
    // Still inside 15min of the original negative verdict, >=300s after the cold probe and past the
    // 10min steady-log heartbeat so the old implementation's fast-path reuse is visible in the baseline.
    h.fakeClock.now += 600_001;
    await h.invoke(getSnapshot.name, {});
    const liveAgain = await h.waitFor(() => h.electionLogs().slice(logsBefore).some((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined), 8_000);
    const newLogs = h.electionLogs().slice(logsBefore);
    const delta = remaining.map((id) => [id, (h.candidateFetches.get(id) ?? 0) - baseline.get(id)!] as const);
    assert.ok(liveAgain, `删除备用号后旧负缓存不得复用，必须重新 live 采样；newLogs=${JSON.stringify(newLogs)} delta=${JSON.stringify(delta)} errors=${JSON.stringify(h.errors.slice(-4))}`);
    assert.ok(delta.every(([, n]) => n >= 1), `remaining standbys must be live-probed after roster removal; delta=${JSON.stringify(delta)}`);
    const liveLog = newLogs.find((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined);
    assert.equal(liveLog.live, remaining.length, `live count equals remaining standbys: ${JSON.stringify(liveLog)}`);
    assert.ok((h.candidateFetches.get(removed) ?? 0) >= 1, "removed account was only probed in the first round");
  });
});

test("R240 R1-M1 behavior: 授权提交/完成（重授权）成功后旧负缓存失效，即使名册元数据不变且配额快照仍新鲜也必须重新 live 采样", { timeout: 40_000 }, async () => {
  await withColdHarness([
    { id: "acct-active", email: "active@example.test", level: "moderate" },
    { id: "acct-standby-1", email: "standby1@example.test", level: "weak" },
    { id: "acct-standby-2", email: "standby2@example.test", level: "weak" },
    { id: "acct-standby-3", email: "standby3@example.test", level: "weak" },
  ], async (h) => {
    await primeNegative(h);
    const ids = ["acct-standby-1", "acct-standby-2", "acct-standby-3"];
    h.authorizationTarget.value = "acct-standby-1";
    h.reauthorizeWithStoredQuota.value = true;
    const auth = await h.invoke(control.name, { action: "authorize", accountId: "acct-standby-1", operationId: "op-r240-reauth" });
    assert.ok(auth?.authorizationUrl && auth?.authorizationClaim, `authorize begins flow; resp=${JSON.stringify({ url: auth?.authorizationUrl, claim: Boolean(auth?.authorizationClaim) })}`);
    const baseline = new Map(ids.map((id) => [id, h.candidateFetches.get(id) ?? 0]));
    const submitted = await h.invoke(control.name, {
      action: "submit-authorization", operationId: "op-r240-reauth", authorizationClaim: auth.authorizationClaim, code: "synthetic-code",
    });
    assert.ok(submitted?.snapshot, "submit-authorization returns snapshot after confirmed backend result");
    // Re-authorized standby now carries a fresh cached quota snapshot; metadata/roster fingerprint is unchanged.
    assert.ok(h.accounts().find((a) => a.id === "acct-standby-1")?.quota, "backend returned fresh stored quota for re-authorized account");
    const logsBefore = h.electionLogs().length;
    h.fakeClock.now += 600_001;
    await h.invoke(getSnapshot.name, {});
    const liveAgain = await h.waitFor(() => h.electionLogs().slice(logsBefore).some((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined), 8_000);
    const newLogs = h.electionLogs().slice(logsBefore);
    const delta = ids.map((id) => [id, (h.candidateFetches.get(id) ?? 0) - baseline.get(id)!] as const);
    assert.ok(liveAgain, `重授权成功后旧负缓存必须立即失效并重新 live 采样；newLogs=${JSON.stringify(newLogs)} delta=${JSON.stringify(delta)} errors=${JSON.stringify(h.errors.slice(-4))}`);
    assert.ok(delta.every(([, n]) => n >= 1), `all standbys including re-authorized one must be live-probed; delta=${JSON.stringify(delta)}`);
    const liveLog = newLogs.find((entry) => entry.reasonCode === "cold-idle-reclaim-not-worthwhile" && entry.sampling === undefined);
    assert.equal(liveLog.live, ids.length, `live count covers all standbys: ${JSON.stringify(liveLog)}`);
  });
});
