// 派单 154-C / 145-A 补强：切号成功落定的唯一出口回归。
// 覆盖此前漏写 lastSwitch 的三条 recovery→ready 出口（账号健康自动隔离、部分恢复自动隔离、手动跳过）、
// 同账号恢复不写、保存失败/事务被替换不写、回调异常或守卫写盘失败不影响成功、重启按 id 幂等不重复。
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import type { AgentDetail, ManagedSessionSummary, TimelineEntry } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import type { BridgeSnapshot } from "../server/runtime-broker.ts";
import { StateStore, type PluginState, type SwitchTransaction } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";
import { SwitchGuardWriter, deriveSwitchGuardState, type SwitchGuardFile } from "../server/switch-guard.ts";

const BASE = Date.UTC(2026, 11, 23, 6, 0, 0);
const DIRTY_STATE = deriveSwitchGuardState({ inFlight: true, txPhase: "reloading", txId: "busy-tx", gateBlocked: true, allowedAgentIds: ["s1"], isResuming: false, pendingResumeAgentIds: ["s1"] });

interface HarnessOptions {
  initialEmail?: string;
  reloadFailIds?: Set<string>;
  runtimeAuthEmail?: string;
  onSendResume?: () => void;
}

function makeHarness(dir: string, opts: HarnessOptions = {}) {
  let now = BASE;
  let currentEmail: string | null = opts.initialEmail ?? "acct-a@example.test";
  const state = new StateStore(dir, { now: () => now });
  const gate = { blocked: false, allowed: [] as string[] };
  const agents = new Map<string, AgentDetail & { entries: TimelineEntry[] }>();
  const bridges = new Map<string, BridgeSnapshot>();
  const sent: { agentId: string; messageId: string; text: string }[] = [];
  const addAgent = (id: string, status: string, turnId?: string) => {
    agents.set(id, {
      id, provider: "antigravity", status, model: "gemini-4-neon", archivedAt: null, lastUserMessageAt: null,
      activeTurn: turnId ? { turnId } : null, pendingPermissions: [],
      entries: turnId ? [{ turnId, seqEnd: 10, item: { type: "user_message" } }] : [],
    });
    bridges.set(id, { agentId: id, bridgePid: 2000, childPid: 3000, email: currentEmail, busy: status === "running", ready: true, starting: false, sessionIds: [`native-${id}`] });
  };
  addAgent("s1", "running", "turn-1");
  addAgent("s2", "idle");
  const quota = (remaining: number): NormalizedAccountQuota => ({
    fetchedAt: now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining, resetAt: now + 3_600_000, observedAt: now }, weekly: { remaining, resetAt: now + 86_400_000, observedAt: now } }],
  });
  const quotas = new Map([["acct-a", quota(0)], ["acct-b", quota(0.9)]]);
  const accounts = [
    { id: "acct-a", email: "acct-a@example.test" },
    { id: "acct-b", email: "acct-b@example.test" },
  ];
  const deps = (extra?: Partial<TransactionDeps>): TransactionDeps => ({
    state,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    readCurrentEmail: async () => currentEmail,
    writeAccountCredential: async (accountId) => {
      currentEmail = accounts.find((a) => a.id === accountId)!.email;
    },
    listAgyPids: async () => [...bridges.values()].map((b) => b.childPid).filter((p): p is number => p !== null),
    isManagedLaunch: async () => true,
    bridges: () => [...bridges.values()],
    setGate: (blocked, options) => { gate.blocked = blocked; gate.allowed = blocked ? [...(options?.allowAgentIds ?? [])] : []; },
    closeBridges: async () => { const ids = [...bridges.keys()]; bridges.clear(); return ids; },
    listSessions: async () => [...agents.values()].map((a): ManagedSessionSummary => ({ id: a.id, title: a.id, status: a.status, archived: false, modelId: a.model ?? undefined, waitingOn: null, backgroundWorkCount: null, attentionReason: null })),
    fetchAgent: async (id) => agents.get(id) ?? null,
    fetchTailTimeline: async (id) => { const a = agents.get(id); return { agent: a ?? null, entries: a?.entries ?? [] }; },
    cancelAgent: async (id) => { const a = agents.get(id); if (a) { a.status = "idle"; a.activeTurn = null; } const b = bridges.get(id); if (b) b.busy = false; },
    reloadAgent: async (id) => {
      if (opts.reloadFailIds?.has(id)) throw new Error("reload failed");
      const a = agents.get(id)!;
      a.status = "idle";
      bridges.set(id, { agentId: id, bridgePid: 4000, childPid: 5000, email: currentEmail, busy: false, ready: true, starting: false, sessionIds: [`native-${id}`] });
    },
    sendResumeMessage: async (agentId, messageId, text) => {
      opts.onSendResume?.();
      sent.push({ agentId, messageId, text });
      const a = agents.get(agentId)!;
      a.entries.push({ turnId: `resume-${messageId}`, seqEnd: 900, item: { type: "user_message", clientMessageId: messageId, text } });
      a.entries.push({ turnId: `resume-${messageId}`, seqEnd: 901, item: { type: "assistant_message" } });
    },
    getAccountByEmail: (email) => accounts.find((a) => a.email.toLowerCase() === email?.toLowerCase()),
    fetchFreshQuota: async (id) => quotas.get(id)!,
    getCachedQuota: (id) => quotas.get(id),
    isTargetFreshForSwitch: async () => true,
    electFallbackTarget: async () => null,
    ...(opts.runtimeAuthEmail
      ? { getRuntimeAuthEvidence: (_id: string, at: number) => ({ state: "authenticated" as const, email: opts.runtimeAuthEmail!, at }) }
      : {}),
    ...extra,
  });
  return { state, gate, agents, bridges, sent, deps, getEmail: () => currentEmail, advance: (ms: number) => { now += ms; }, now: () => now };
}

type Harness = ReturnType<typeof makeHarness>;

async function readGuard(dir: string): Promise<SwitchGuardFile> {
  return JSON.parse(await readFile(join(dir, "switch-guard.json"), "utf8")) as SwitchGuardFile;
}

function wire(dir: string, h: Harness, sink: { id: string; at: number }[], opts: { timeline?: string[]; throwOnFact?: boolean; writer?: SwitchGuardWriter } = {}) {
  const writer = opts.writer ?? new SwitchGuardWriter(dir, { epoch: "epoch-145-settle", pid: 1452, now: () => h.now() });
  const engine = new SwitchEngine(h.deps({
    onChanged: () => {
      const tx = engine.transaction;
      writer.update(deriveSwitchGuardState({ inFlight: engine.inFlight, txPhase: tx?.phase, txId: tx?.id ?? null, gateBlocked: h.gate.blocked, allowedAgentIds: h.gate.allowed, isResuming: engine.isResuming, pendingResumeAgentIds: engine.pendingResumeAgentIds }));
    },
    onSwitchSucceeded: (fact) => {
      opts.timeline?.push("fact");
      sink.push(fact);
      if (opts.throwOnFact) throw new Error("synthetic guard callback failure");
      writer.recordSuccessfulSwitch(fact.id, fact.at);
    },
  }));
  return { writer, engine };
}

async function recoverUntilReady(h: Harness, engine: SwitchEngine, maxAttempts = 4): Promise<string[]> {
  const trail: string[] = [engine.transaction?.phase ?? "none"];
  for (let attempt = 0; attempt < maxAttempts && engine.transaction?.phase === "recovery"; attempt++) {
    h.advance(10_000);
    await engine.maybeAutoRecover();
    await engine.processResumes().catch(() => undefined);
    trail.push(engine.transaction?.phase ?? "none");
  }
  return trail;
}

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  return dir;
}

async function cleanupTempDir(dir: string): Promise<void> {
  const realTmp = await realpath(tmpdir());
  const realDir = await realpath(dir);
  assert.ok(realDir.startsWith(realTmp + sep), "refuse to remove a directory outside the system temp dir: " + realDir);
  await rm(realDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

// 三个漏写出口各一条：与报告 evidence-c/runs 中 auto-isolate / manual-skip 的同型轨迹。
test("154-C/OUT-1 账号健康自动隔离落定 ready：写 lastSwitch 且事实先于续跑", async () => {
  const dir = await tempDir("audit145-settle-account-healthy-");
  try {
    const timeline: string[] = [];
    const h = makeHarness(dir, { reloadFailIds: new Set(["s1", "s2"]), runtimeAuthEmail: "acct-b@example.test", onSendResume: () => timeline.push("resume") });
    const facts: { id: string; at: number }[] = [];
    const { writer, engine } = wire(dir, h, facts, { timeline });
    await engine.initialize();
    await engine.startSwitch({ id: "tx-account-healthy-isolate", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "recovery", "首轮未达轮数上限，先进入可恢复态而非成功");
    await writer.flush();
    assert.equal((await readGuard(dir)).lastSwitch, undefined, "recovery 阶段不写 lastSwitch");
    const trail = await recoverUntilReady(h, engine);
    assert.deepEqual(trail, ["recovery", "ready"], "第二轮达到上限后自动隔离并落定 ready");
    await writer.flush();
    const settled = engine.transaction!;
    assert.equal(settled.phase, "ready");
    assert.equal(settled.outcomes.s1?.skipped, true);
    assert.equal(settled.outcomes.s1?.reason, "session-reload-failed");
    assert.equal(settled.outcomes.s2?.skipped, true);
    assert.equal(h.getEmail(), "acct-b@example.test");
    assert.deepEqual(facts, [{ id: "tx-account-healthy-isolate", at: settled.completedAt }]);
    const file = await readGuard(dir);
    assert.deepEqual(file.lastSwitch, { id: "tx-account-healthy-isolate", at: settled.completedAt });
    assert.match(settled.detail, /新账号核验登录成功；2 个会话恢复失败已自动隔离/);
    assert.ok(timeline.includes("fact"), "成功事实已回调");
    assert.ok(timeline.indexOf("resume") === -1 || timeline.indexOf("fact") < timeline.indexOf("resume"), "成功事实必须先于任何续跑发送（全部隔离时无实际发送）");
    assert.equal(h.sent.length, 0, "两会话均被自动隔离，没有可发送的续跑目标（原行为不变）");
    engine.dispose();
    await writer.dispose();
  } finally {
    await cleanupTempDir(dir);
  }
});

test("154-C/OUT-2 部分恢复自动隔离落定 ready：写 lastSwitch 且原返回/细节不变", async () => {
  const dir = await tempDir("audit145-settle-partial-isolate-");
  try {
    const timeline: string[] = [];
    const h = makeHarness(dir, { reloadFailIds: new Set(["s2"]), onSendResume: () => timeline.push("resume") });
    const facts: { id: string; at: number }[] = [];
    const { writer, engine } = wire(dir, h, facts, { timeline });
    await engine.initialize();
    await engine.startSwitch({ id: "tx-partial-isolate", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");
    await writer.flush();
    assert.equal((await readGuard(dir)).lastSwitch, undefined);
    const trail = await recoverUntilReady(h, engine);
    assert.deepEqual(trail, ["recovery", "recovery", "ready"], "与现有轨迹一致：部分轮次 1 后自动隔离");
    await writer.flush();
    const settled = engine.transaction!;
    assert.equal(settled.phase, "ready");
    assert.equal(settled.outcomes.s1?.verified, true);
    assert.equal(settled.outcomes.s2?.skipped, true);
    assert.equal(h.getEmail(), "acct-b@example.test");
    assert.deepEqual(facts, [{ id: "tx-partial-isolate", at: settled.completedAt }]);
    const file = await readGuard(dir);
    assert.deepEqual(file.lastSwitch, { id: "tx-partial-isolate", at: settled.completedAt });
    assert.match(settled.detail, /已切换账号并核对 1 个有效会话；1 个异常会话已自动隔离/);
    assert.ok(timeline.indexOf("fact") >= 0 && timeline.indexOf("fact") < timeline.indexOf("resume"), "成功事实必须先于任何续跑发送");
    engine.dispose();
    await writer.dispose();
  } finally {
    await cleanupTempDir(dir);
  }
});

test("154-C/OUT-3 手动跳过异常会话落定 ready：写 lastSwitch 且续跑仍正常触发", async () => {
  const dir = await tempDir("audit145-settle-manual-skip-");
  try {
    const timeline: string[] = [];
    const h = makeHarness(dir, { reloadFailIds: new Set(["s2"]), onSendResume: () => timeline.push("resume") });
    const facts: { id: string; at: number }[] = [];
    const { writer, engine } = wire(dir, h, facts, { timeline });
    await engine.initialize();
    await engine.startSwitch({ id: "tx-manual-skip", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    const recovery = await engine.waitSettled();
    assert.equal(recovery?.phase, "recovery");
    await writer.flush();
    assert.equal((await readGuard(dir)).lastSwitch, undefined);
    await engine.skipUnverifiedRecovery(recovery!.id);
    await engine.processResumes().catch(() => undefined);
    await writer.flush();
    const settled = engine.transaction!;
    assert.equal(settled.phase, "ready");
    assert.equal(settled.outcomes.s1?.verified, true);
    assert.equal(settled.outcomes.s2?.skipped, true);
    assert.equal(settled.outcomes.s2?.reason, "reload-failed", "跳过时保留原有失败原因，不改写既有 outcomes 语义");
    assert.equal(h.sent.length, 1, "既有续跑发送保持");
    assert.deepEqual(facts, [{ id: "tx-manual-skip", at: settled.completedAt }]);
    const file = await readGuard(dir);
    assert.deepEqual(file.lastSwitch, { id: "tx-manual-skip", at: settled.completedAt });
    assert.equal(file.active, false);
    assert.equal(file.phase, "idle");
    assert.match(settled.detail, /^已跳过异常会话并恢复本机消息发送。$/);
    assert.ok(timeline.indexOf("fact") >= 0 && timeline.indexOf("fact") < timeline.indexOf("resume"));
    engine.dispose();
    await writer.dispose();
  } finally {
    await cleanupTempDir(dir);
  }
});

test("154-C/SAME-1 同账号恢复经由新落定出口到达 ready：不写 lastSwitch", async () => {
  const dir = await tempDir("audit145-settle-same-account-");
  try {
    const h = makeHarness(dir, { initialEmail: "acct-a@example.test", reloadFailIds: new Set(["s2"]) });
    const facts: { id: string; at: number }[] = [];
    const { writer, engine } = wire(dir, h, facts);
    await engine.initialize();
    await engine.startSwitch({ id: "tx-same-account-recovery", accountId: "acct-a", targetEmail: "acct-a@example.test", auto: false });
    assert.equal((await engine.waitSettled())?.phase, "recovery");
    await writer.flush();
    assert.equal((await readGuard(dir)).lastSwitch, undefined);
    // 走自动隔离出口（与 OUT-2 同一落定函数），原始账号 == 最终账号。
    const trail = await recoverUntilReady(h, engine);
    assert.deepEqual(trail, ["recovery", "recovery", "ready"]);
    await writer.flush();
    const settled = engine.transaction!;
    assert.equal(settled.phase, "ready");
    assert.equal(settled.originPriorAccountId, "acct-a");
    assert.equal(settled.accountId, "acct-a");
    assert.equal(h.getEmail(), "acct-a@example.test");
    assert.deepEqual(facts, [], "同账号恢复即使落定 ready 也不产生切号事实");
    const file = await readGuard(dir);
    assert.equal(file.lastSwitch, undefined);
    assert.ok(!JSON.stringify(file).includes("lastSwitch"));
    engine.dispose();
    await writer.dispose();
  } finally {
    await cleanupTempDir(dir);
  }
});

type UpdatePolicy =
  | { mode: "fail-ready"; armed: boolean; hits: number }
  | { mode: "replace-on-ready"; armed: boolean; hits: number; replacement: (current: SwitchTransaction) => SwitchTransaction };

function interceptStateUpdates(h: Harness, policy: UpdatePolicy): void {
  const stateAny = h.state as unknown as { update: (mutator: (draft: PluginState) => unknown) => Promise<unknown> };
  const original = stateAny.update.bind(stateAny);
  stateAny.update = async (mutator) => {
    if (policy.armed) {
      const probe: PluginState = structuredClone(h.state.current);
      mutator(probe);
      const candidate = probe.transaction;
      if (candidate?.phase === "ready") {
        policy.hits += 1;
        if (policy.mode === "fail-ready") {
          throw new Error("synthetic state.json write failure");
        }
        policy.armed = false;
        const replacement = policy.replacement(candidate);
        await original((draft) => { draft.transaction = replacement; });
        // 模拟被替换后，原先排队等待的 ready 写入才执行；新的唯一落定函数必须在原子写内复核事务身份后放弃。
        return await original(mutator);
      }
    }
    return await original(mutator);
  };
}

test("154-C/FAIL-1 ready 持久化失败：不写切号事实、不触发续跑、事务留在恢复态", async () => {
  const dir = await tempDir("audit145-settle-save-failure-");
  try {
    const h = makeHarness(dir, { reloadFailIds: new Set(["s2"]) });
    const facts: { id: string; at: number }[] = [];
    const { writer, engine } = wire(dir, h, facts);
    const policy: UpdatePolicy = { mode: "fail-ready", armed: true, hits: 0 };
    interceptStateUpdates(h, policy);
    await engine.initialize();
    await engine.startSwitch({ id: "tx-ready-save-fails", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");
    const trail = await recoverUntilReady(h, engine, 5);
    await writer.flush();
    assert.ok(policy.hits >= 1, "ready 写入确实被注入失败");
    assert.ok(trail.length >= 3 && trail.every((phase) => phase === "recovery"), "每次写失败后都不得成为 ready");
    const tx = engine.transaction!;
    assert.equal(tx.phase, "recovery");
    assert.equal(tx.id, "tx-ready-save-fails");
    assert.deepEqual(facts, [], "保存失败不得写切号事实");
    assert.equal(h.sent.length, 0, "保存失败不得触发续跑发送");
    // fix 224-A / AG-02：自动恢复路径的 ready 写盘失败不得提前放闸，原关闭闸门与已核验白名单原样保留。
    assert.equal(h.gate.blocked, true, "保存失败后闸门必须保持关闭（自动恢复路径）");
    assert.deepEqual(h.gate.allowed, ["s1"], "保存失败后已核验会话的闭闸白名单保持不变");
    const file = await readGuard(dir);
    assert.equal(file.lastSwitch, undefined);
    engine.dispose();
    await writer.dispose();
  } finally {
    await cleanupTempDir(dir);
  }
});

test("154-C/STALE-1 事务已被替换：放弃 ready 写入，不覆盖新事务、不写事实、不触发续跑", async () => {
  const dir = await tempDir("audit145-settle-replaced-");
  try {
    const h = makeHarness(dir, { reloadFailIds: new Set(["s2"]) });
    const facts: { id: string; at: number }[] = [];
    const { writer, engine } = wire(dir, h, facts);
    const policy: UpdatePolicy = {
      mode: "replace-on-ready", armed: true, hits: 0,
      replacement: (candidate) => ({
        ...candidate,
        id: "tx-replacement-owner",
        phase: "recovery",
        outcomes: {},
        detail: "另一事务已接管账本。",
        startedAt: candidate.startedAt + 1,
        completedAt: undefined,
      }),
    };
    interceptStateUpdates(h, policy);
    await engine.initialize();
    await engine.startSwitch({ id: "tx-stale-settlement", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");
    for (let attempt = 0; attempt < 4 && engine.transaction?.phase === "recovery" && policy.hits === 0; attempt++) {
      h.advance(10_000);
      await engine.maybeAutoRecover();
      await engine.processResumes().catch(() => undefined);
    }
    await writer.flush();
    assert.equal(policy.hits, 1, "替换注入确实发生在 ready 落定窗口");
    const stateNow = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as { transaction: SwitchTransaction };
    assert.equal(stateNow.transaction.id, "tx-replacement-owner", "新事务不得被旧落定覆盖");
    assert.equal(stateNow.transaction.phase, "recovery");
    assert.equal(stateNow.transaction.detail, "另一事务已接管账本。");
    assert.deepEqual(facts, [], "事务已被替换不得写切号事实");
    assert.equal(h.sent.length, 0, "事务已被替换不得触发续跑发送");
    // fix 224-A / AG-02：保存返回 false（事务已被替换）同样不得放闸，闸门维持恢复期的关闭态与白名单。
    assert.equal(h.gate.blocked, true, "落定被放弃时闸门必须保持关闭");
    assert.deepEqual(h.gate.allowed, ["s1"], "落定被放弃时闭闸白名单原样保留");
    const file = await readGuard(dir);
    assert.equal(file.lastSwitch, undefined);
    assert.equal(file.txId, "tx-replacement-owner", "守卫刷新看到的是新事务");
    engine.dispose();
    await writer.dispose();
  } finally {
    await cleanupTempDir(dir);
  }
});

test("154-C/GUARD-1 onSwitchSucceeded 抛错或守卫写盘失败：已成功切号仍 ready 并续跑", async () => {
  // (a) 回调抛错：唯一落定函数/通知漏斗必须吞掉协作失败，不影响 ready 与续跑。
  const dirA = await tempDir("audit145-settle-callback-throws-");
  try {
    const timeline: string[] = [];
    const h = makeHarness(dirA, { onSendResume: () => timeline.push("resume") });
    const facts: { id: string; at: number }[] = [];
    let sawReadyWhenNotified = false;
    const writer = new SwitchGuardWriter(dirA, { epoch: "epoch-throw", pid: 1453, now: () => h.now() });
    const engine = new SwitchEngine(h.deps({
      onChanged: () => {
        const tx = engine.transaction;
        writer.update(deriveSwitchGuardState({ inFlight: engine.inFlight, txPhase: tx?.phase, txId: tx?.id ?? null, gateBlocked: h.gate.blocked, allowedAgentIds: h.gate.allowed, isResuming: engine.isResuming, pendingResumeAgentIds: engine.pendingResumeAgentIds }));
      },
      onSwitchSucceeded: (fact) => {
        timeline.push("fact");
        facts.push(fact);
        sawReadyWhenNotified = h.state.current.transaction?.phase === "ready";
        throw new Error("synthetic guard callback failure");
      },
    }));
    await engine.initialize();
    await engine.startSwitch({ id: "tx-callback-throws", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    const tx = await engine.waitSettled();
    await engine.processResumes().catch(() => undefined);
    await writer.flush();
    assert.equal(tx?.phase, "ready", "通知回调抛错不得把成功切号变成失败");
    assert.equal(sawReadyWhenNotified, true, "事实通知发生在 ready 已保存之后");
    assert.deepEqual(facts, [{ id: "tx-callback-throws", at: tx!.completedAt }]);
    assert.equal(h.getEmail(), "acct-b@example.test");
    assert.equal(h.sent.length, 1, "续跑仍按原范围触发");
    assert.ok(timeline.indexOf("fact") >= 0 && timeline.indexOf("fact") < timeline.indexOf("resume"));
    engine.dispose();
    await writer.dispose();
  } finally {
    await cleanupTempDir(dirA);
  }

  // (b) 守卫真实写盘失败（renameAtomic 持续 EACCES）：writer 自行降级，不抛给引擎。
  const dirB = await tempDir("audit145-settle-guard-write-fails-");
  try {
    const h = makeHarness(dirB);
    const facts: { id: string; at: number }[] = [];
    const logs: string[] = [];
    const failingWriter = new SwitchGuardWriter(dirB, {
      epoch: "epoch-write-fail", pid: 1454, now: () => h.now(), log: (message) => logs.push(message),
      renameFn: async () => { throw Object.assign(new Error("synthetic rename denied"), { code: "EACCES" }); },
      sleepFn: async () => undefined,
    });
    const { engine } = wire(dirB, h, facts, { writer: failingWriter });
    await engine.initialize();
    await engine.startSwitch({ id: "tx-guard-write-fails", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    await engine.processResumes().catch(() => undefined);
    await failingWriter.flush();
    assert.equal(tx?.phase, "ready", "守卫文件写失败不得把成功切号变成失败");
    assert.equal(h.getEmail(), "acct-b@example.test");
    assert.deepEqual(facts, [{ id: "tx-guard-write-fails", at: tx!.completedAt }], "内存事实仍交给幂等 writer");
    assert.equal(h.sent.length, 1);
    assert.ok(logs.some((line) => line.includes("switch-guard write failed (non-fatal)")), "写失败仅降级为脱敏 warn");
    engine.dispose();
    await failingWriter.dispose();
  } finally {
    await cleanupTempDir(dirB);
  }
});

test("154-C/RESTART-1 重启 initialize 兜底补写按 id 幂等：at 不被刷新、续跑不重复触发", async () => {
  const dir = await tempDir("audit145-settle-restart-");
  try {
    const h = makeHarness(dir, { reloadFailIds: new Set(["s2"]) });
    const facts: { id: string; at: number }[] = [];
    const { writer, engine } = wire(dir, h, facts);
    await engine.initialize();
    await engine.startSwitch({ id: "tx-restart-idempotent", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");
    await recoverUntilReady(h, engine);
    await writer.flush();
    const originalTx = engine.transaction!;
    assert.equal(originalTx.phase, "ready");
    const first = await readGuard(dir);
    assert.deepEqual(first.lastSwitch, { id: "tx-restart-idempotent", at: originalTx.completedAt });
    const sentBeforeRestart = h.sent.length;
    engine.dispose();
    await writer.dispose();
    const afterDispose = await readGuard(dir);
    assert.deepEqual(afterDispose.lastSwitch, first.lastSwitch);

    // 重启：新 writer 从既有守卫文件读回事实；新 engine.initialize 对持久化 ready 幂等补写回调。
    const factsAfterRestart: { id: string; at: number }[] = [];
    const h2 = makeHarness(dir, { initialEmail: "acct-b@example.test" });
    const second = wire(dir, h2, factsAfterRestart);
    // 让时钟明显晚于首次完成时间，若幂等失效会把 at 重置为新时间。
    h2.advance(123_456);
    await second.engine.initialize();
    second.writer.update(deriveSwitchGuardState({ inFlight: false, txPhase: "ready", txId: originalTx.id, gateBlocked: false, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [] }));
    await second.writer.flush();
    const restarted = await readGuard(dir);
    assert.deepEqual(restarted.lastSwitch, { id: "tx-restart-idempotent", at: originalTx.completedAt }, "同一事务编号不重置 at");
    assert.deepEqual(factsAfterRestart, [{ id: "tx-restart-idempotent", at: originalTx.completedAt }], "initialize 兜底只按原事实幂等补写");
    assert.equal(h2.sent.length, 0, "重启本身不重复触发续跑发送");
    assert.equal(h.sent.length, sentBeforeRestart);
    second.engine.dispose();
    await second.writer.dispose();
  } finally {
    await cleanupTempDir(dir);
  }
});

test("154-C/READY-1 源码约束：transaction.ts 只有唯一落定函数一处写 phase ready 对象属性", async () => {
  const raw = await readFile(fileURLToPath(new URL("../server/transaction.ts", import.meta.url)), "utf8");
  // 去掉块注释与整行行注释后，只统计对象字面量属性写入；===/!== 类型比较、类型注解与测试注释均不计。
  const withoutBlockComments = raw.replace(/\/\*[\s\S]*?\*\//g, "");
  const code = withoutBlockComments.split(/\r?\n/).filter((line) => !line.trim().startsWith("//")).join("\n");
  const writes = [...code.matchAll(/\bphase\s*:\s*["']ready["']/g)];
  assert.equal(writes.length, 1, `transaction.ts 必须只有一处把事务写成 ready，实际匹配 ${writes.length} 处`);
  // 唯一落定函数必须包住闸门释放、持久化、成功事实通知、续跑触发，且四类出口都调用它。
  const settleCalls = [...code.matchAll(/this\.#settleSwitchSuccess\(/g)];
  assert.ok(settleCalls.length >= 4, `四类成功出口应全部经 #settleSwitchSuccess，实际调用 ${settleCalls.length} 次`);
  const fnStart = code.indexOf("async #settleSwitchSuccess(");
  assert.ok(fnStart >= 0, "唯一落定函数 #settleSwitchSuccess 必须存在");
  const fnEnd = code.indexOf("\n  /**", fnStart + 1);
  const fnBody = code.slice(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 2600);
  // fix 224-A / AG-02（按新契约更新 154-C/READY-1）：顺序固定为
  // 确认当前事务 → 持久化 ready → 再次确认仍是当前 ready 事务 → 放开闸门 → 写成功事实 → 续跑。
  // 旧断言“setGate(false) 先于 phase:ready”正是缺陷本身，已按派单改为“持久化成功后才放闸”。
  const gateAt = fnBody.indexOf("this.#deps.setGate(false)");
  const persistAt = fnBody.indexOf("await persist(");
  const savedAt = fnBody.indexOf("if (!saved) return null;");
  const notifyAt = fnBody.indexOf("this.#notifySwitchSucceeded(");
  const resumeAt = fnBody.indexOf("this.#triggerResumes(\"all\")");
  assert.ok(gateAt >= 0, "唯一落定函数仍直接调用 this.#deps.setGate(false) 放开闸门");
  assert.ok(fnBody.indexOf("phase: \"ready\"") >= 0 && fnBody.indexOf("phase: \"ready\"") < persistAt, "ready 事务对象只在此构造");
  assert.ok(persistAt >= 0 && savedAt > persistAt, "保存结果先落到 saved 判定");
  assert.ok(gateAt > savedAt, "保存返回 false 时提前返回，闸门保持原状，绝不在持久化成功前放闸");
  assert.ok(persistAt < gateAt, "ready 持久化成功之后才允许 setGate(false)");
  const afterSave = fnBody.slice(savedAt, gateAt);
  assert.match(afterSave, /const current = this\.transaction;/, "放闸前再次读取当前账本事务");
  assert.match(afterSave, /current\.id !== settled\.id/, "再次确认仍是同一事务编号");
  assert.match(afterSave, /current\.phase !== "ready"/, "再次确认账本当前确实是 ready");
  assert.match(afterSave, /return null;/, "不再是当前 ready 事务时放弃放闸/事实/续跑");
  assert.ok(gateAt < notifyAt, "放开闸门成功后才写切号事实");
  assert.ok(notifyAt < resumeAt, "事实必须先于触发续跑");
  assert.ok(!/setGate\(false\)[\s\S]*#triggerResumes/.test(code.slice(code.indexOf("#handleIncompleteReload"), fnStart)), "漏写出口不得保留旧的无事实路径");
});
