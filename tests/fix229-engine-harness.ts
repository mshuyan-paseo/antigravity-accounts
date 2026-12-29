/**
 * 229-3 集成测试夹具：真实 StateStore（可注入 rename/read IO 故障与虚拟时钟）+ 真实 RuntimeBroker +
 * 真实 SwitchGuardWriter + 真实 SwitchPublisher + 真实 SwitchEngine。不连接真实 Paseo/凭据/账号。
 */
import { rename as fsRename } from "node:fs/promises";
import { join } from "node:path";
import type { AgentDetail, ManagedSessionSummary, TimelineEntry } from "../server/paseo-client.ts";
import { RuntimeBroker, type BridgeSnapshot } from "../server/runtime-broker.ts";
import { StateStore, type PluginState, type SwitchTransaction } from "../server/state.ts";
import { SwitchGuardWriter } from "../server/switch-guard.ts";
import { SwitchPublisher } from "../server/switch-publisher.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";

export const BASE = Date.UTC(2026, 11, 24, 12, 0, 0);

export interface HarnessOptions {
  dir: string;
  startNow?: number;
  reloadFailIds?: Set<string>;
  agents?: Array<{ id: string; status: string; turnId?: string }>;
  currentEmail?: string;
  /** StateStore 额外注入（readText/stat/setTimer/clearTimer/sleep/maxUnavailableWaitMs/autoReload）。 */
  stateOptions?: Record<string, unknown>;
  /** 引擎 sleep；缺省虚拟推进 now 并让出一个宏任务，保证第三类持续重试可被测试及时翻转磁盘后打断。 */
  sleep?: (ms: number) => Promise<void>;
  /** 可选备用选举替身（默认无候选）；用于验证 targetExcluded 自动恢复入口边界。 */
  electFallbackTarget?: TransactionDeps["electFallbackTarget"];
  /** R220：按测试需要覆盖个别依赖（例如接入真实 timeline 窗口读取器 / 注入 spool）。 */
  depsOverrides?: Partial<TransactionDeps>;
}

export function makeHarness(options: HarnessOptions) {
  let now = options.startNow ?? BASE;
  let currentEmail: string | null = options.currentEmail ?? "acct-a@example.test";
  const logs: string[] = [];
  const disk = {
    failWrites: false, failBackup: false, writeAttempts: 0, writeFailures: 0,
    stateRenames: 0, failAfterStateRenames: null as number | null, failAtStateWrite: null as number | null,
  };
  const stateSleep = (options.stateOptions?.sleep as ((ms: number) => Promise<void>) | undefined) ?? (async (ms: number) => { now += ms; });
  const state = new StateStore(options.dir, {
    now: () => now,
    log: (line: string) => logs.push("state: " + line),
    sleep: stateSleep,
    ...(options.stateOptions ?? {}),
    fs: {
      rename: async (from: string, to: string) => {
        disk.writeAttempts += 1;
        if (to.includes(".corrupt-")) {
          if (disk.failBackup) { disk.writeFailures += 1; throw Object.assign(new Error("synthetic backup EACCES"), { code: "EACCES" }); }
          await fsRename(from, to);
          return;
        }
        if (to.endsWith("state.json")) {
          const nextWrite = disk.stateRenames + 1;
          const oneShot = disk.failAtStateWrite === nextWrite;
          if (oneShot) disk.failAtStateWrite = null;
          if (oneShot || disk.failWrites || (disk.failAfterStateRenames !== null && nextWrite > disk.failAfterStateRenames)) {
            disk.writeFailures += 1;
            throw Object.assign(new Error("ENOSPC: no space left on device, write state.json"), { code: "ENOSPC" });
          }
          disk.stateRenames = nextWrite;
        }
        await fsRename(from, to);
      },
      ...((options.stateOptions?.fs as Record<string, unknown> | undefined) ?? {}),
    },
  } as never);
  const broker = new RuntimeBroker(join(options.dir, "unused-broker"));
  const writer = new SwitchGuardWriter(options.dir, { epoch: "epoch-229-3", pid: 4242, now: () => now, log: (line) => logs.push("guard: " + line) });
  const sent: Array<{ agentId: string; messageId: string; text: string }> = [];
  const reloadCalls: string[] = [];
  const reloadTimes: number[] = [];
  const cancelCalls: string[] = [];
  const closeCalls: string[] = [];
  const gateCalls: Array<{ blocked: boolean; allowAgentIds: string[] }> = [];
  const agents = new Map<string, AgentDetail & { entries: TimelineEntry[] }>();
  const bridges = new Map<string, BridgeSnapshot>();
  const reloadFailIds = options.reloadFailIds ?? new Set<string>();
  const addAgent = (id: string, status: string, turnId?: string) => {
    agents.set(id, {
      id, provider: "antigravity", status, model: "gemini-4-neon", archivedAt: null, lastUserMessageAt: null,
      activeTurn: turnId ? { turnId } : null, pendingPermissions: [],
      entries: turnId ? [{ turnId, seqEnd: 10, item: { type: "user_message" } }] : [],
    });
    bridges.set(id, { agentId: id, bridgePid: 2000, childPid: 3000, email: currentEmail, busy: status === "running", ready: true, starting: false, sessionIds: [`native-${id}`] });
  };
  for (const agent of options.agents ?? [{ id: "s1", status: "running", turnId: "turn-1" }, { id: "s2", status: "idle" }]) addAgent(agent.id, agent.status, agent.turnId);

  const quota = (remaining: number): NormalizedAccountQuota => ({
    fetchedAt: now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining, resetAt: now + 3_600_000, observedAt: now }, weekly: { remaining, resetAt: now + 86_400_000, observedAt: now } }],
  });
  const quotas = new Map([["acct-a", quota(0)], ["acct-b", quota(0.9)]]);
  const accounts = [
    { id: "acct-a", email: "acct-a@example.test" },
    { id: "acct-b", email: "acct-b@example.test" },
  ];

  let engine!: SwitchEngine;
  const publisher = new SwitchPublisher({
    readCommitted: () => state.current.transaction,
    applyGate: (gate) => {
      gateCalls.push({ blocked: gate.blocked, allowAgentIds: [...gate.allowAgentIds] });
      broker.setGate(gate.blocked, { allowAgentIds: gate.allowAgentIds });
    },
    writer,
    readDisplay: () => ({
      resuming: engine?.isResuming ?? false,
      pendingResumeAgentIds: engine?.pendingResumeAgentIds ?? [],
      quotaWaiting: false,
      suppressIdlePendingResumes: false,
    }),
    resolveAccountIdByEmail: (email) => accounts.find((a) => a.email.toLowerCase() === email?.toLowerCase())?.id,
    now: () => now,
  });
  const engineSleep = options.sleep ?? (async (ms: number) => { now += ms; await new Promise<void>((resolve) => setImmediate(resolve)); });
  const deps: TransactionDeps = {
    state,
    now: () => now,
    sleep: engineSleep,
    readCurrentEmail: async () => currentEmail,
    writeAccountCredential: async (accountId) => {
      currentEmail = accounts.find((a) => a.id === accountId)!.email;
    },
    listAgyPids: async () => [...bridges.values()].map((b) => b.childPid).filter((p): p is number => p !== null),
    isManagedLaunch: async () => true,
    bridges: () => [...bridges.values()],
    closeBridges: async () => { const ids = [...bridges.keys()]; bridges.clear(); closeCalls.push(...ids); return ids; },
    listSessions: async () => [...agents.values()].map((a): ManagedSessionSummary => ({ id: a.id, title: a.id, status: a.status, archived: Boolean(a.archivedAt), modelId: a.model ?? undefined, waitingOn: null, backgroundWorkCount: null, attentionReason: null })),
    fetchAgent: async (id) => agents.get(id) ?? null,
    fetchTailTimeline: async (id) => { const a = agents.get(id); return { agent: a ?? null, entries: a?.entries ?? [] }; },
    cancelAgent: async (id) => {
      cancelCalls.push(id);
      const a = agents.get(id); if (a) { a.status = "idle"; a.activeTurn = null; }
      const b = bridges.get(id); if (b) b.busy = false;
    },
    reloadAgent: async (id) => {
      reloadCalls.push(id);
      reloadTimes.push(now);
      if (reloadFailIds.has(id)) throw new Error("reload failed");
      const a = agents.get(id)!;
      if (a.archivedAt) throw new Error("agent not found");
      a.status = "idle";
      bridges.set(id, { agentId: id, bridgePid: 4000, childPid: 5000, email: currentEmail, busy: false, ready: true, starting: false, sessionIds: [`native-${id}`] });
    },
    sendResumeMessage: async (agentId, messageId, text) => {
      sent.push({ agentId, messageId, text });
      const a = agents.get(agentId)!;
      a.entries.push({ turnId: `resume-${messageId}`, seqEnd: 900, item: { type: "user_message", clientMessageId: messageId, text } });
      a.entries.push({ turnId: `resume-${messageId}`, seqEnd: 901, item: { type: "assistant_message" } });
    },
    getRuntimeAuthEvidence: () => undefined,
    getAccountByEmail: (email) => accounts.find((a) => a.email.toLowerCase() === email?.toLowerCase()),
    fetchFreshQuota: async (id) => quotas.get(id)!,
    getCachedQuota: (id) => quotas.get(id),
    isTargetFreshForSwitch: async () => true,
    electFallbackTarget: options.electFallbackTarget ?? (async () => null),
    onChanged: () => { publisher.republish(); },
    onCredentialTrust: (credential) => { publisher.setStartupCredential(credential); },
    ...(options.depsOverrides ?? {}),
  } as TransactionDeps;
  engine = new SwitchEngine(deps);
  return {
    state, broker, writer, publisher, engine, logs, disk, sent, reloadCalls, reloadTimes, cancelCalls, closeCalls, gateCalls,
    agents, bridges, reloadFailIds, quotas, accounts,
    now: () => now,
    advance: (ms: number) => { now += ms; },
    setNow: (value: number) => { now = value; },
    getEmail: () => currentEmail,
    setEmail: (value: string | null) => { currentEmail = value; },
    async dispose() {
      engine.dispose();
      state.dispose?.();
      await writer.flush().catch(() => undefined);
      await writer.dispose().catch(() => undefined);
    },
  };
}
export type Harness = ReturnType<typeof makeHarness>;

export async function waitFor(cond: () => boolean, label = "condition", timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout: " + label);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function seedTransaction(state: PluginState, tx: SwitchTransaction): PluginState {
  const next = structuredClone(state);
  next.transaction = tx;
  return next;
}
