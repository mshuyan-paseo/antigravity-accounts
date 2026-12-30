/**
 * R220（Wave 2A）D-B1/S-B1 回归，R228 收敛为纯 0.23.0：
 * 忠实模拟 0.23.0 宿主的调用者作用域 `context.paseo`——RPC handler 返回后立即销毁，
 * 之后任何使用都会抛出宿主原文错误。手动切号（control.switch）与手动重试恢复
 * （control.retry）的后台 job 必须改用长期所有者 `server.paseo`，绝不把 `context.paseo`
 * 透传给后台任务或模块字段。R228 起 0.22.4 无 `server.paseo` 的回退路径已删除：
 * 缺失、null 或空壳 `server.paseo` 在 `contribute(server)` 入口即 fail-closed。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import contribute from "../index.server.ts";
import { AccountProvider } from "../server/account-provider.ts";
import { ManagedBackend } from "../server/managed-backend.ts";
import { PaseoLocalClient } from "../server/paseo-client.ts";
import { RuntimeBroker } from "../server/runtime-broker.ts";
import { StateStore } from "../server/state.ts";
import { WinCredService } from "../server/wincred.ts";
import { control, getSnapshot } from "../shared/contracts.ts";
import { BoundedTimelineHost, hugeSingleTurnHistory } from "./r220-timeline-host.ts";

const DESTROYED_ERROR = "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";
const ACCOUNTS = [
  { id: "acct-a", email: "acct-a@example.test", name: null, disabled: false, quota: null },
  { id: "acct-b", email: "acct-b@example.test", name: null, disabled: false, quota: null },
];

type Mode = "0.23.0" | "missing-paseo";
type Scenario = "switch" | "retry";

interface Host {
  readonly mode: Mode;
  readonly scenario: Scenario;
  readonly home: string;
  readonly dataDir: string;
  readonly calls: {
    serviceList: number;
    serviceReload: number;
    clientFetchAgents: number;
    clientRefreshAgent: number;
    clientFetchAgentTimeline: number;
    serviceTimelinePages: number;
    destroyedContextErrors: number;
  };
  readonly activeEmail: () => string;
  readonly setActiveEmail: (email: string) => void;
  readonly accounts: () => typeof ACCOUNTS;
  readonly readEmail: (options?: { force?: boolean }) => Promise<string | null>;
  readonly writeAccount: (accountId: string) => Promise<void>;
  readonly snapshotBridges: () => any[];
  readonly closeAllBridges: () => Promise<string[]>;
  readonly agentDetail: (id: string) => any;
  readonly legacyTailPage: () => any;
  readonly reloadLive: (id: string) => void;
}

let ACTIVE: Host | null = null;
const restorePatches: Array<() => void> = [];

function patch(target: any, key: string, value: any): void {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  if (desc && "value" in desc) {
    const original = desc.value;
    target[key] = value;
    restorePatches.push(() => { target[key] = original; });
    return;
  }
  Object.defineProperty(target, key, { value, writable: true, configurable: true });
  restorePatches.push(() => { delete target[key]; });
}

function installStubs(): void {
  patch(RuntimeBroker.prototype, "start", async function () {});
  patch(RuntimeBroker.prototype, "dispose", async function () {});
  patch(RuntimeBroker.prototype, "snapshot", function () { return ACTIVE!.snapshotBridges(); });
  patch(RuntimeBroker.prototype, "closeAll", async function () { return ACTIVE!.closeAllBridges(); });
  patch(RuntimeBroker.prototype, "setGate", function () {});
  patch(RuntimeBroker.prototype, "isBlocked", function () { return false; });
  patch(AccountProvider.prototype, "start", async function () {});
  patch(AccountProvider.prototype, "dispose", async function () {});
  patch(ManagedBackend.prototype, "listAccounts", async function () { return ACTIVE!.accounts(); });
  patch(ManagedBackend.prototype, "dispose", async function () {});
  patch(WinCredService.prototype, "readEmail", async function (options?: { force?: boolean }) {
    return ACTIVE!.readEmail(options);
  });
  patch(WinCredService.prototype, "writeAccount", async function (_path: string, accountId: string) {
    return ACTIVE!.writeAccount(accountId);
  });
  patch(WinCredService.prototype, "listAgyPids", async function () { return []; });
  patch(PaseoLocalClient.prototype, "connect", async function () { return (ACTIVE as any).client; });
  patch(PaseoLocalClient.prototype, "prepareBridge", async function () {
    return join(ACTIVE!.dataDir, "runtime", "agy-bridge.mjs");
  });
  patch(PaseoLocalClient.prototype, "resolveNodeExecutable", async function () { return "node"; });
  patch(PaseoLocalClient.prototype, "loadConfig", async function () {
    return { agents: { providers: { antigravity: { command: ["agy", "acp"] } } } };
  });
  patch(PaseoLocalClient.prototype, "dispose", async function () {});
}

function uninstallStubs(): void {
  while (restorePatches.length) restorePatches.pop()!();
}

async function createHost(mode: Mode, scenario: Scenario, timelineHost?: BoundedTimelineHost): Promise<Host & { client: any; serviceBase: any }> {
  const home = await mkdtemp(join(tmpdir(), `r220-ag-${mode}-${scenario}-`));
  const dataDir = join(home, "plugin-data", "antigravity-accounts");
  await mkdir(dataDir, { recursive: true });
  let currentEmail = scenario === "retry" ? "acct-b@example.test" : "acct-a@example.test";
  let bridges: any[] = [{
    agentId: "s1", bridgePid: 2000, childPid: 3000,
    email: scenario === "retry" ? "acct-a@example.test" : "acct-a@example.test",
    busy: false, ready: true, starting: false, sessionIds: ["native-s1"],
  }];
  const calls = {
    serviceList: 0,
    serviceReload: 0,
    clientFetchAgents: 0,
    clientRefreshAgent: 0,
    clientFetchAgentTimeline: 0,
    serviceTimelinePages: 0,
    destroyedContextErrors: 0,
  };
  const agentDetail = (id: string) => ({
    id, provider: "antigravity", status: "idle", model: "gemini-4-neon",
    archivedAt: null, lastUserMessageAt: null, activeTurn: null, pendingPermissions: [],
  });
  const legacyTailPage = () => ({
    requestId: "req-r220",
    agentId: "s1",
    agent: agentDetail("s1"),
    direction: "tail",
    projection: "projected",
    epoch: "epoch-r220",
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 1, maxSeq: 10, nextSeq: 11 },
    startCursor: { epoch: "epoch-r220", seq: 10 },
    endCursor: { epoch: "epoch-r220", seq: 10 },
    hasOlder: false,
    hasNewer: false,
    entries: [{ turnId: "turn-1", seqStart: 10, seqEnd: 10, item: { type: "user_message", text: "hello" } }],
  });
  const reloadLive = (id: string) => {
    const existing = bridges.find((b) => b.agentId === id);
    const next = {
      agentId: id, bridgePid: 4000, childPid: 5000, email: currentEmail,
      busy: false, ready: true, starting: false, sessionIds: ["native-s1"],
    };
    if (existing) Object.assign(existing, next);
    else bridges.push(next);
  };

  const serviceBase: any = {
    agents: {
      list: async () => {
        calls.serviceList += 1;
        return {
          entries: [{ agent: { id: "s1", title: "s1", status: "idle", provider: "antigravity/gemini-4-neon", model: "gemini-4-neon" } }],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref: (id: string) => ({
        reload: async () => {
          calls.serviceReload += 1;
          reloadLive(id);
          return { agent: agentDetail(id), project: null };
        },
        timeline: {
          pages: (options: any) => {
            calls.serviceTimelinePages += 1;
            void options;
            return (async function* () { yield legacyTailPage(); })();
          },
        },
      }),
    },
    config: {
      get: async () => ({ config: { providers: {} } }),
      patch: async () => ({ config: { providers: {} } }),
    },
  };

  const client: any = {
    fetchAgents: async () => {
      calls.clientFetchAgents += 1;
      if (mode === "0.23.0") throw new Error("R220: 0.23.0 background session list must use server.paseo");
      return {
        entries: [{ agent: { id: "s1", title: "s1", status: "idle", provider: "antigravity/gemini-4-neon", model: "gemini-4-neon" } }],
        pageInfo: { hasMore: false, nextCursor: null },
      };
    },
    refreshAgent: async (id: string) => {
      calls.clientRefreshAgent += 1;
      if (mode === "0.23.0") throw new Error("R220: 0.23.0 background reload must use server.paseo");
      reloadLive(id);
      return { requestId: "refresh-r220", status: "idle" };
    },
    fetchAgent: async ({ agentId }: { agentId: string }) => ({ agent: agentDetail(agentId) }),
    fetchAgentTimeline: async () => {
      calls.clientFetchAgentTimeline += 1;
      return legacyTailPage();
    },
    cancelAgent: async () => {},
    sendAgentMessage: async () => {},
    getDaemonConfig: async () => ({ config: { providers: {} } }),
    patchDaemonConfig: async () => ({ config: { providers: {} } }),
  };

  const host: Host & { client: any; serviceBase: any } = {
    mode, scenario, home, dataDir, calls,
    client, serviceBase,
    activeEmail: () => currentEmail,
    setActiveEmail: (email: string) => { currentEmail = email; },
    accounts: () => ACCOUNTS,
    readEmail: async () => currentEmail,
    writeAccount: async (accountId: string) => {
      const target = ACCOUNTS.find((a) => a.id === accountId);
      if (!target) throw new Error("unknown account");
      currentEmail = target.email;
    },
    snapshotBridges: () => bridges,
    closeAllBridges: async () => {
      const ids = bridges.map((b) => b.agentId);
      bridges = [];
      return ids;
    },
    agentDetail,
    legacyTailPage,
    reloadLive,
  };
  if (timelineHost) {
    const realService = timelineHost.serviceApi();
    serviceBase.agents.ref = (id: string) => {
      const handle = realService.agents.ref(id);
      return {
        reload: async () => {
          calls.serviceReload += 1;
          reloadLive(id);
          return { agent: timelineHost.histories.get(id)?.agent ?? agentDetail(id), project: null };
        },
        timeline: {
          pages: (options: any) => {
            calls.serviceTimelinePages += 1;
            return handle.timeline.pages(options);
          },
        },
      };
    };
    client.fetchAgentTimeline = async (agentId: string, options: any) => {
      calls.clientFetchAgentTimeline += 1;
      return timelineHost.boundedOwnClient().fetchAgentTimeline(agentId, options);
    };
  }
  return host;
}

function createScopedPaseo(host: Host & { serviceBase: any }, state: { destroyed: boolean }): any {
  const guard = (fn: (...args: any[]) => any) => (...args: any[]) => {
    if (state.destroyed) {
      host.calls.destroyedContextErrors += 1;
      throw new Error(DESTROYED_ERROR);
    }
    return fn(...args);
  };
  const base = host.serviceBase;
  return {
    config: { get: guard(base.config.get), patch: guard(base.config.patch) },
    agents: {
      list: guard(base.agents.list),
      ref: (id: string) => {
        if (state.destroyed) {
          host.calls.destroyedContextErrors += 1;
          throw new Error(DESTROYED_ERROR);
        }
        const handle = base.agents.ref(id);
        return {
          reload: guard(handle.reload),
          timeline: {
            pages: (...args: any[]) => {
              if (state.destroyed) {
                host.calls.destroyedContextErrors += 1;
                throw new Error(DESTROYED_ERROR);
              }
              return handle.timeline.pages(...args);
            },
          },
        };
      },
    },
  };
}

async function runScenario(
  mode: Mode,
  scenario: Scenario,
  options: { timelineHost?: BoundedTimelineHost; quotaStopHook?: boolean } = {},
): Promise<void> {
  const host = await createHost(mode, scenario, options.timelineHost);
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = host.home;
  ACTIVE = host;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    if (scenario === "retry") {
      const seed = new StateStore(host.dataDir);
      await seed.load();
      await seed.update((draft) => {
        draft.transaction = {
          id: "tx-r220-retry",
          accountId: "acct-b",
          targetEmail: "acct-b@example.test",
          priorEmail: "acct-a@example.test",
          originPriorEmail: "acct-a@example.test",
          originPriorAccountId: "acct-a",
          auto: false,
          allowInterrupt: true,
          phase: "recovery",
          detail: "等待人工重试恢复核验。",
          ids: ["s1"],
          interruptedIds: [],
          originalNativeIds: { s1: ["native-s1"] },
          outcomes: {},
          startedAt: Date.now() - 5_000,
        };
      });
      seed.dispose?.();
    }

    installStubs();
    const handlers = new Map<string, (input: any, context: any) => any>();
    const hooks = new Map<string, (...args: any[]) => any>();
    const server: any = {
      host: { id: "host-r220", label: "host-r220" },
      dataDir: host.dataDir,
      ...(mode === "0.23.0" ? { paseo: host.serviceBase } : {}),
      notifications: { send: async () => ({ status: "suppressed", reason: "test" }) },
      registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: {} }), subscribe: () => () => {} }),
      handle: (contract: any, handler: any) => { handlers.set(contract.name, handler); },
      addHook: (name: string, handler: any) => { hooks.set(name, handler); },
      registerUsageSource: () => {},
      registerProvider: () => {},
      registerTunnelProvider: () => () => {},
      authentication: {},
    };
    const cleanupFn = contribute(server);
    cleanup = cleanupFn as unknown as () => Promise<void>;

    const invoke = async (name: string, input: unknown): Promise<any> => {
      const registered = handlers.get(name);
      assert.ok(registered, `RPC not registered: ${name}`);
      const state = { destroyed: false };
      const context = { paseo: createScopedPaseo(host as any, state) };
      try {
        return await registered!(input, context);
      } finally {
        // 忠实 0.23.0 宿主：RPC 返回 finally 立即销毁调用者作用域上下文。
        state.destroyed = true;
      }
    };

    if (options.quotaStopHook) {
      // 配额中断钩子：真实 agent.turn.after 消费尾页时间线并登记 quota-error。
      await invoke(getSnapshot.name, {});
      const hook = hooks.get("agent.turn.after");
      assert.ok(hook, "agent.turn.after hook 已注册");
      await hook!({
        agent: { id: "s1", provider: "antigravity" },
        turnId: "turn-quota",
        outcome: { kind: "failed", error: { code: "quota_exhausted", message: "quota exhausted" } },
      });
      const probe = new StateStore(host.dataDir);
      await probe.load();
      const row = probe.current.pendingResumes.find((r) => r.agentId === "s1" && r.turnId === "turn-quota");
      probe.dispose?.();
      assert.ok(row, "quota-stop 必须登记为待续跑");
      assert.equal(row!.origin, "quota-error");
      assert.equal(row!.confirmed, true);
      assert.equal(row!.timelineSeqEnd, 301, "大回合的 timelineSeqEnd 必须覆盖完整有界窗口的最大 seqEnd");
      assert.equal(row!.modelId, "gemini-4-neon");
      assert.ok(
        host.calls.serviceTimelinePages >= 1 && (options.timelineHost?.servicePagesCalls.length ?? 0) >= 2,
        `0.23.0 quota-stop 时间线读取必须走长命服务句柄并续页覆盖大回合（pagesHandleCalls=${host.calls.serviceTimelinePages}, clientFetchAgentTimeline=${host.calls.clientFetchAgentTimeline}, yieldedPages=${options.timelineHost?.servicePagesCalls.length ?? 0}）`,
      );
      assert.equal(host.calls.clientFetchAgentTimeline, 0, "0.23.0 有 timeline.pages 时不应回退到单页自有连接读取");
    } else {
      const operation = scenario === "switch"
        ? { action: "switch" as const, operationId: "op-r220", accountId: "acct-b" }
        : { action: "retry" as const, operationId: "op-r220" };
      const response = await invoke(control.name, operation);
      assert.ok(response?.snapshot, "control 返回快照");

      const deadline = Date.now() + 15_000;
      let snapshot: any = null;
      while (Date.now() < deadline) {
        snapshot = await invoke(getSnapshot.name, {});
        const settled = snapshot && snapshot.switchAllowed === true && ["ready", "recovery", "canceled"].includes(snapshot.phase);
        if (settled) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      }
      assert.ok(snapshot, "能读取快照");
      assert.equal(
        snapshot.phase,
        "ready",
        `${mode} ${scenario} 后台任务必须完整走通到 ready，不卡在 recovery（实际 phase=${snapshot.phase}, message=${snapshot.message}）`,
      );
      assert.equal(snapshot.activeEmail, "acct-b@example.test");
      assert.equal(host.activeEmail(), "acct-b@example.test");
      assert.equal(host.calls.destroyedContextErrors, 0, "后台路径绝不触碰已销毁的调用者作用域 context.paseo");
      if (mode === "0.23.0") {
        if (scenario === "switch") assert.ok(host.calls.serviceList > 0, "0.23.0 切号必须使用长命 server.paseo 列会话");
        assert.ok(host.calls.serviceReload > 0, "0.23.0 切号/恢复必须使用长命 server.paseo 重载会话");
      }
    }
  } finally {
    try { await cleanup?.(); } catch { /* teardown best-effort */ }
    ACTIVE = null;
    uninstallStubs();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(host.home, { recursive: true, force: true }).catch(() => undefined);
  }
}

test("R220 D-B1/S-B1: 0.23.0 scoped context.paseo is destroyed after RPC return — manual switch completes via long-lived server.paseo", { timeout: 25_000 }, async () => {
  await runScenario("0.23.0", "switch");
});

test("R220 D-B1/S-B1: 0.23.0 scoped context.paseo is destroyed after RPC return — manual retry recovery completes via long-lived server.paseo", { timeout: 25_000 }, async () => {
  await runScenario("0.23.0", "retry");
});

async function expectContributeFailClosed(variant: "missing" | "null" | "empty"): Promise<void> {
  const host = await createHost("missing-paseo", "switch");
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = host.home;
  ACTIVE = host;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    installStubs();
    const handlers = new Map<string, (input: any, context: any) => any>();
    const hooks = new Map<string, (...args: any[]) => any>();
    const server: any = {
      host: { id: "host-r228", label: "host-r228" },
      dataDir: host.dataDir,
      notifications: { send: async () => ({ status: "suppressed", reason: "test" }) },
      registerSettings: () => ({ read: async () => ({ status: "ready", revision: "1", values: {} }), subscribe: () => () => {} }),
      handle: (contract: any, handler: any) => { handlers.set(contract.name, handler); },
      addHook: (name: string, handler: any) => { hooks.set(name, handler); },
      registerUsageSource: () => {},
      registerProvider: () => {},
      registerTunnelProvider: () => () => {},
      authentication: {},
    };
    if (variant === "null") server.paseo = null;
    if (variant === "empty") server.paseo = {};

    let thrown: unknown;
    try {
      cleanup = contribute(server) as unknown as () => Promise<void>;
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof Error, `contribute(server) must fail closed when server.paseo is ${variant}`);
    assert.match((thrown as Error).message, /server\.paseo/);
    assert.equal(handlers.size, 0, "no RPC/subscription handler may be registered before the service-handle check");
    assert.equal(hooks.size, 0, "no lifecycle hook may be registered before the service-handle check");
    assert.equal(host.calls.clientFetchAgents + host.calls.clientRefreshAgent, 0, "no own-loopback fallback may be attempted");
  } finally {
    try { await cleanup?.(); } catch { /* teardown best-effort */ }
    ACTIVE = null;
    uninstallStubs();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(host.home, { recursive: true, force: true }).catch(() => undefined);
  }
}

test("R228 fail-closed: contribute(server) without server.paseo throws before registering handlers or dialing own loopback", { timeout: 25_000 }, async () => {
  await expectContributeFailClosed("missing");
});

test("R228 fail-closed: contribute(server) rejects null or empty server.paseo handles", { timeout: 25_000 }, async () => {
  await expectContributeFailClosed("null");
  await expectContributeFailClosed("empty");
});

test("R220 D-B2/S-B2 ⑫: 0.23.0 quota-stop hook 在 >250 行且 >600 KiB 回合上经长命服务句柄续页读取并准确登记最大 seqEnd", { timeout: 25_000 }, async () => {
  const timelineHost = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
  await runScenario("0.23.0", "switch", { timelineHost, quotaStopHook: true });
});
