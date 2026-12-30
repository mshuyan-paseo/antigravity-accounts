/**
 * R240 D-A2：冷空闲归位（cold-idle reclaim）负向 keep 的新鲜缓存复用。
 *
 * 行为级（真实 contribute + 真实 QuotaStore + 合成账号/额度后端）：冷归位首轮对全部备用账号做 live 采样，
 * 得出负向 keep（cold-idle-reclaim-not-worthwhile）后，在 300s 冷却已到但仍处 15 分钟新鲜窗内再次进入
 * 冷归位评估，新实现必须直接复用该负向结果、零备用账号 live 读取；旧实现会再次对全部备用账号发起 live 探测。
 * 同时锁定负缓存边界/失效条件与 index.server.ts 接线（硬切/软切/手动刷新/换号/超窗必须照常实测）。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { AccountProvider } from "../server/account-provider.ts";
import { ManagedBackend } from "../server/managed-backend.ts";
import { PaseoLocalClient } from "../server/paseo-client.ts";
import { RuntimeBroker } from "../server/runtime-broker.ts";
import { StateStore } from "../server/state.ts";
import { WinCredService } from "../server/wincred.ts";
import { getSnapshot, control } from "../shared/contracts.ts";

const NOW0 = 2_000_000_000_000;
const REAL_DATE_NOW = Date.now;

function makeQuota(id: string, now: number, level: "strong" | "weak" | "exhausted") {
  const fiveHour = level === "strong" ? 0.92 : level === "exhausted" ? 0 : 0.05;
  const weekly = level === "strong" ? 0.90 : level === "exhausted" ? 0 : 0.05;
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

test("R240 D-A2 behavior: 冷归位首轮负向 keep 后，≥300s 且 <15min 内再次评估复用负向缓存且零备用账号 live 读取", { timeout: 30_000 }, async (t) => {
  const fakeClock = { now: NOW0 };
  Date.now = () => fakeClock.now;
  const home = await mkdtemp(join(tmpdir(), "r240-cold-cache-"));
  const dataDir = join(home, "plugin-data", "antigravity-accounts");
  await mkdir(dataDir, { recursive: true });
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const ACCOUNTS = [
    { id: "acct-active", email: "active@example.test", name: null, disabled: false, quota: null },
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `acct-standby-${i + 1}`, email: `standby${i + 1}@example.test`, name: null, disabled: false, quota: null,
    })),
  ];
  const candidateFetches = new Map<string, number>();
  const activeLevel = { value: "strong" as "strong" | "exhausted" };
  const infos: string[] = [];
  const originalInfo = console.info;
  console.info = (...args: unknown[]) => { infos.push(args.map(String).join(" ")); };
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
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

    const bridges = [{
      agentId: "s1", bridgePid: 2000, childPid: 3000, email: "active@example.test",
      busy: false, ready: true, starting: false, sessionIds: ["native-s1"],
    }];
    patch(RuntimeBroker.prototype, "start", async function () {});
    patch(RuntimeBroker.prototype, "dispose", async function () {});
    patch(RuntimeBroker.prototype, "snapshot", function () { return bridges; });
    patch(RuntimeBroker.prototype, "closeAll", async function () { return []; });
    patch(RuntimeBroker.prototype, "setGate", function () {});
    patch(RuntimeBroker.prototype, "isBlocked", function () { return false; });
    patch(AccountProvider.prototype, "start", async function () {});
    patch(AccountProvider.prototype, "dispose", async function () {});
    patch(ManagedBackend.prototype, "listAccounts", async function () { return ACCOUNTS; });
    patch(ManagedBackend.prototype, "dispose", async function () {});
    patch(ManagedBackend.prototype, "fetchQuota", async function (accountId: string) {
      if (accountId !== "acct-active") candidateFetches.set(accountId, (candidateFetches.get(accountId) ?? 0) + 1);
      return makeQuota(accountId, fakeClock.now, accountId === "acct-active" ? activeLevel.value : "weak");
    });
    patch(WinCredService.prototype, "readEmail", async function () { return "active@example.test"; });
    patch(WinCredService.prototype, "dispose" as any, async function () {});
    patch(PaseoLocalClient.prototype, "connect", async function () {
      return {
        fetchAgents: async () => ({
          entries: [{ agent: { id: "s1", title: "s1", status: "idle", provider: "antigravity/gemini-4-neon", model: "gemini-4-neon" } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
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
    const server: any = {
      host: { id: "host-r240", label: "host-r240" },
      dataDir,
      paseo: {
        agents: {
          list: async () => ({
            entries: [{ agent: { id: "s1", title: "s1", status: "idle", provider: "antigravity/gemini-4-neon", model: "gemini-4-neon" } }],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
          ref: () => ({ reload: async () => ({}), timeline: { pages: () => (async function* () {})() } }),
        },
        config: { get: async () => ({ config: { providers: {} } }), patch: async () => ({ config: { providers: {} } }) },
      },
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
    const coldLines = () => infos
      .filter((line) => line.includes("[antigravity-accounts] election "))
      .map((line) => { try { return JSON.parse(line.slice(line.indexOf("{"))); } catch { return null; } })
      .filter((entry) => entry && entry.reasonCode === "cold-idle-reclaim-not-worthwhile");
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const waitFor = async (predicate: () => boolean, timeoutMs: number) => {
      const deadline = REAL_DATE_NOW() + timeoutMs;
      while (REAL_DATE_NOW() < deadline) {
        if (predicate()) return true;
        await sleep(25);
      }
      return predicate();
    };
    await invoke(getSnapshot.name, {});
    const firstRound = await waitFor(() => coldLines().length >= 1, 8_000);
    assert.ok(firstRound, `冷归位首轮应产出负向 keep；infos=${JSON.stringify(infos.slice(-8))} errors=${JSON.stringify(errors.slice(-4))}`);
    // Let the initial tick's auxiliary scheduled refresh settle before taking the baseline.
    await sleep(1_800);
    const standbyIds = ACCOUNTS.filter((a) => a.id !== "acct-active").map((a) => a.id);
    const before = new Map(standbyIds.map((id) => [id, candidateFetches.get(id) ?? 0]));
    const totalBefore = [...before.values()].reduce((a, b) => a + b, 0);
    assert.ok(totalBefore >= standbyIds.length, `首轮 live 采样应实际探测全部备用账号；before=${JSON.stringify([...before])}`);
    const linesBefore = coldLines().length;

    // ≥300s probe cooldown and ≥10min steady-log heartbeat, still <15min negative-cache freshness boundary.
    fakeClock.now += 600_000;
    await invoke(getSnapshot.name, {});
    const secondRound = await waitFor(() => coldLines().length > linesBefore, 6_000);
    const parsed = coldLines();
    const secondLine = parsed[parsed.length - 1];
    const delta = standbyIds.map((id) => [id, (candidateFetches.get(id) ?? 0) - before.get(id)!] as const);
    const totalDelta = delta.reduce((sum, [, n]) => sum + n, 0);
    assert.ok(secondRound, `第二轮冷归位评估必须实际发生并产出日志；lines=${JSON.stringify(parsed)} errors=${JSON.stringify(errors.slice(-4))}`);
    assert.equal(totalDelta, 0, `在 ≥300s 且 <15min 窗口内复用负向 keep，不得再次 live 探测备用账号；delta=${JSON.stringify(delta)} second=${JSON.stringify(secondLine)}`);
    assert.equal(secondLine.sampling, "fast-path", `复用负向缓存应走 fast-path 摘要而非 live 采样；second=${JSON.stringify(secondLine)}`);
    assert.equal(secondLine.live, 0, `复用轮 live 采样数必须为 0；second=${JSON.stringify(secondLine)}`);

    // >15min freshness boundary: the cached negative verdict must expire and force a real live probe.
    const beforeExpiry = new Map(standbyIds.map((id) => [id, candidateFetches.get(id) ?? 0]));
    const linesBeforeExpiry = coldLines().length;
    fakeClock.now = NOW0 + 900_001;
    await invoke(getSnapshot.name, {});
    const expiryEvaluated = await waitFor(() => coldLines().length > linesBeforeExpiry, 6_000);
    const expiryLine = coldLines()[coldLines().length - 1];
    const expiryDelta = standbyIds.map((id) => (candidateFetches.get(id) ?? 0) - beforeExpiry.get(id)!);
    assert.ok(expiryEvaluated, `超过 15min 边界必须重新评估并产出日志；errors=${JSON.stringify(errors.slice(-4))}`);
    assert.ok(expiryDelta.every((n) => n >= 1), `超过 15min 必须照常强制实测全部备用账号；delta=${JSON.stringify(expiryDelta)} line=${JSON.stringify(expiryLine)}`);
    assert.equal(expiryLine.live, standbyIds.length, `超窗轮必须为真实 live 采样；line=${JSON.stringify(expiryLine)}`);
    assert.equal(expiryLine.sampling, undefined, `超窗轮不得标记为 fast-path；line=${JSON.stringify(expiryLine)}`);

    // Manual refresh/recheck explicitly invalidates the negative cache even if the verdict was still fresh.
    fakeClock.now += 10_000;
    const beforeRefresh = new Map(standbyIds.map((id) => [id, candidateFetches.get(id) ?? 0]));
    await invoke(control.name, { action: "refresh" });
    const refreshFetched = await waitFor(
      () => standbyIds.every((id) => (candidateFetches.get(id) ?? 0) > beforeRefresh.get(id)!),
      5_000,
    );
    assert.ok(refreshFetched, `手动刷新必须真实读取备用账号；before=${JSON.stringify([...beforeRefresh])}`);
    await sleep(1_500);
    const beforeManualTick = new Map(standbyIds.map((id) => [id, candidateFetches.get(id) ?? 0]));
    const linesBeforeManualTick = coldLines().length;
    // Past the 300s cold-probe cooldown from the expiry round, but if the cache had survived the refresh
    // it would still be valid here (≈190s old, <15min); clearing on manual refresh is what forces live probes.
    fakeClock.now += 300_001;
    await invoke(getSnapshot.name, {});
    const manualEvaluated = await waitFor(() => coldLines().length > linesBeforeManualTick, 6_000);
    const manualLine = coldLines()[coldLines().length - 1];
    const manualDelta = standbyIds.map((id) => (candidateFetches.get(id) ?? 0) - beforeManualTick.get(id)!);
    assert.ok(manualEvaluated, `手动刷新后的下一次冷归位评估必须实际发生；errors=${JSON.stringify(errors.slice(-4))}`);
    assert.ok(manualDelta.every((n) => n >= 1), `手动刷新必须立刻作废负向缓存、照常强制实测；delta=${JSON.stringify(manualDelta)} line=${JSON.stringify(manualLine)}`);
    assert.equal(manualLine.live, standbyIds.length, `手动刷新后必须为 live 采样；line=${JSON.stringify(manualLine)}`);
    assert.equal(manualLine.sampling, undefined);

    // Hard pressure (exhausted) takes the hard path only: negative cold cache is cleared and never suppresses it.
    activeLevel.value = "exhausted";
    const beforeHard = new Map(standbyIds.map((id) => [id, candidateFetches.get(id) ?? 0]));
    fakeClock.now += 180_001;
    await invoke(getSnapshot.name, {});
    const hardSampled = await waitFor(
      () => standbyIds.every((id) => (candidateFetches.get(id) ?? 0) > beforeHard.get(id)!),
      6_000,
    );
    const hardDelta = standbyIds.map((id) => (candidateFetches.get(id) ?? 0) - beforeHard.get(id)!);
    assert.ok(hardSampled, `硬切（额度耗尽）必须照常实测全部备用账号，绝不能复用冷归位负向缓存；delta=${JSON.stringify(hardDelta)} errors=${JSON.stringify(errors.slice(-4))}`);
  } finally {
    try { await cleanup?.(); } catch { /* teardown best-effort */ }
    while (restore.length) restore.pop()!();
    console.info = originalInfo;
    console.error = originalError;
    Date.now = REAL_DATE_NOW;
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
});
