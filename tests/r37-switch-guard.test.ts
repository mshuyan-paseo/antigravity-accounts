import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ackBlockedPromptSpool, readBlockedPromptSpool, type BlockedPromptSpoolEntry } from "../server/blocked-prompts.ts";
import type { AgentDetail, ManagedSessionSummary, TimelineEntry } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import type { BridgeSnapshot } from "../server/runtime-broker.ts";
import { deterministicResumeMessageId, StateStore, type PendingResume } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";
import { SwitchGuardWriter, deriveSwitchGuardState, type SwitchGuardFile } from "../server/switch-guard.ts";

/**
 * R37（派单 107-C）：切号权威侧守卫文件与合成续跑消息过滤。
 * 覆盖 switch-guard.json 原子写入契约、序列化/节流/失败降级/dispose 释放、
 * 引擎 isResuming/pendingResumeAgentIds 口径、全切号相位采样（含 recovery 放行与
 * wait 全耗尽不卡死），以及 #recordBlockedPrompt 跳过 goal-continue/goal-relay
 * 合成消息但完整保留人工消息与其余目标动作消息。
 */

const BASE = Date.UTC(2026, 11, 21, 12, 0, 0);

function mkResume(input: {
  agentId: string;
  turnId: string;
  origin: PendingResume["origin"];
  confirmed: boolean;
  dispatchState?: PendingResume["dispatchState"];
  gateUndeliverable?: boolean;
}): PendingResume {
  return {
    agentId: input.agentId,
    turnId: input.turnId,
    origin: input.origin,
    nativeIds: [],
    timelineSeqEnd: 0,
    createdAt: BASE,
    confirmed: input.confirmed,
    dispatchState: input.dispatchState ?? "pending",
    messageId: deterministicResumeMessageId(input.agentId, input.turnId),
    ...(input.gateUndeliverable ? { gateUndeliverable: true } : {}),
  };
}

function stubDeps(state: StateStore, overrides?: Partial<TransactionDeps>): TransactionDeps {
  return {
    state,
    now: () => BASE,
    sleep: async () => {},
    readCurrentEmail: async () => "acct-a@example.test",
    writeAccountCredential: async () => {},
    listAgyPids: async () => [],
    isManagedLaunch: async () => true,
    bridges: () => [],
    setGate: () => {},
    closeBridges: async () => [],
    listSessions: async () => [],
    fetchAgent: async () => null,
    fetchTailTimeline: async () => ({ agent: null, entries: [] }),
    cancelAgent: async () => {},
    reloadAgent: async () => {},
    sendResumeMessage: async () => {},
    getAccountByEmail: () => undefined,
    fetchFreshQuota: async () => { throw new Error("unused"); },
    getCachedQuota: () => undefined,
    ...overrides,
  };
}

// ---- G1：原子写入与字段完整性（零邮箱零令牌零凭据） ----

test("R37-G1: switch-guard.json 原子写入完整字段契约，零邮箱零令牌，无残留 tmp", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-guard-write-"));
  try {
    let now = BASE;
    const writer = new SwitchGuardWriter(dir, { epoch: "epoch-r37", pid: 4242, now: () => now });
    writer.update(deriveSwitchGuardState({
      inFlight: true,
      txPhase: "draining",
      txId: "tx-1",
      gateBlocked: true,
      allowedAgentIds: ["s2"],
      isResuming: false,
      pendingResumeAgentIds: ["s1", "s1", "s3"],
    }));
    await writer.flush();
    const raw = await readFile(join(dir, "switch-guard.json"), "utf8");
    const file = JSON.parse(raw) as SwitchGuardFile;
    assert.deepEqual(file, {
      version: 1,
      provider: "antigravity",
      pid: 4242,
      epoch: "epoch-r37",
      active: true,
      phase: "draining",
      gateBlocked: true,
      allowedAgentIds: ["s2"],
      pendingResumeAgentIds: ["s1", "s3"],
      txId: "tx-1",
      updatedAt: BASE,
    });
    assert.ok(!raw.includes("@"), "守卫文件绝不包含邮箱");
    assert.ok(!/[0-9a-f]{32,}/i.test(raw), "守卫文件绝不包含令牌样长秘密串");
    assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith(".tmp")), [], "原子写无残留 tmp");
    if (process.platform !== "win32") {
      const info = await stat(join(dir, "switch-guard.json"));
      assert.equal(info.mode & 0o777, 0o600, "权限 0o600");
    }
    await writer.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- G2：序列化写队列保序；相同内容节流，状态变更立即落盘 ----

test("R37-G2: 并发更新序列化保序；相同内容按心跳节流，状态变更与超节流心跳立即落盘", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-guard-queue-"));
  try {
    let now = BASE;
    let renames = 0;
    const writer = new SwitchGuardWriter(dir, {
      epoch: "e", pid: 1, now: () => now, heartbeatThrottleMs: 1_000,
      renameFn: async (from, to) => { renames += 1; const { rename } = await import("node:fs/promises"); await rename(from, to); },
    });
    const stateA = deriveSwitchGuardState({ inFlight: true, txPhase: "draining", txId: "t", gateBlocked: true, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [] });
    const stateB = deriveSwitchGuardState({ inFlight: true, txPhase: "switching", txId: "t", gateBlocked: true, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [] });
    writer.update(stateA);
    writer.update(stateB);
    writer.update(stateB);
    await writer.flush();
    const file = JSON.parse(await readFile(join(dir, "switch-guard.json"), "utf8")) as SwitchGuardFile;
    assert.equal(file.phase, "switching", "最后一次状态胜出（序列化保序）");
    assert.equal(renames, 2, "相同内容的在途重复请求被合并");
    // 节流窗口内相同内容：不落盘。
    now += 500;
    writer.update(stateB);
    await writer.flush();
    assert.equal(renames, 2, "节流窗口内相同内容不重复写盘");
    // 超过节流间隔的心跳：刷新 updatedAt 落盘。
    now += 1_000;
    writer.update(stateB);
    await writer.flush();
    assert.equal(renames, 3, "超节流心跳刷新 updatedAt");
    const heartbeat = JSON.parse(await readFile(join(dir, "switch-guard.json"), "utf8")) as SwitchGuardFile;
    assert.equal(heartbeat.updatedAt, now);
    // 节流窗口内状态变更：立即落盘。
    now += 100;
    writer.update(stateA);
    await writer.flush();
    assert.equal(renames, 4, "状态变更不受节流限制");
    await writer.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- G3：写盘失败降级脱敏 warn，绝不崩主流程，后续写入可恢复 ----

test("R37-G3: 写盘失败降级为脱敏 warn 且不抛出，后续写入恢复", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-guard-fail-"));
  try {
    const logs: string[] = [];
    let failures = 2;
    const writer = new SwitchGuardWriter(dir, {
      epoch: "e", pid: 1, now: () => BASE, log: (m) => logs.push(m),
      renameFn: async (from, to) => {
        if (failures > 0) { failures -= 1; const err = new Error("disk full secret@example.test"); (err as NodeJS.ErrnoException).code = "ENOSPC"; throw err; }
        const { rename } = await import("node:fs/promises"); await rename(from, to);
      },
    });
    const state = deriveSwitchGuardState({ inFlight: true, txPhase: "switching", txId: "t", gateBlocked: true, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [] });
    writer.update(state);
    await writer.flush(); // 绝不抛出
    assert.ok(logs.length >= 1, "失败记一条警告");
    assert.ok(!logs.some((l) => l.includes("secret@example.test")), "警告脱敏邮箱");
    writer.update(state);
    await writer.flush();
    writer.update(state);
    await writer.flush();
    const file = JSON.parse(await readFile(join(dir, "switch-guard.json"), "utf8")) as SwitchGuardFile;
    assert.equal(file.phase, "switching", "失败后后续写入恢复");
    await writer.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- G4：dispose 写回 idle 释放态，防止锁死下游目标引擎 ----

test("R37-G4: dispose 写回 active:false/phase:idle 的释放态", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-guard-dispose-"));
  try {
    let now = BASE;
    const writer = new SwitchGuardWriter(dir, { epoch: "e", pid: 7, now: () => now });
    writer.update(deriveSwitchGuardState({ inFlight: true, txPhase: "recovery", txId: "t", gateBlocked: true, allowedAgentIds: ["s1"], isResuming: true, pendingResumeAgentIds: ["s1"] }));
    await writer.flush();
    now += 5_000;
    await writer.dispose();
    const file = JSON.parse(await readFile(join(dir, "switch-guard.json"), "utf8")) as SwitchGuardFile;
    assert.deepEqual(file, {
      version: 1, provider: "antigravity", pid: 7, epoch: "e",
      active: false, phase: "idle", gateBlocked: false,
      allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, updatedAt: now,
    });
    // dispose 后的更新被忽略（不再写盘）。
    const before = await readFile(join(dir, "switch-guard.json"), "utf8");
    writer.update(deriveSwitchGuardState({ inFlight: true, txPhase: "draining", txId: "t2", gateBlocked: true, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [] }));
    await writer.flush();
    assert.equal(await readFile(join(dir, "switch-guard.json"), "utf8"), before);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- S1：active/phase 判定表（含 wait 全耗尽与未确认通知不卡死） ----

test("R37-S1: deriveSwitchGuardState 相位判定——真实切号/关闸/恢复/待续跑才约束，wait 全耗尽与未确认通知不卡死", () => {
  const derive = (patch: Partial<Parameters<typeof deriveSwitchGuardState>[0]> = {}) =>
    deriveSwitchGuardState({
      inFlight: false, txPhase: null, txId: null, gateBlocked: false,
      allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [], ...patch,
    });
  // wait 全耗尽：无事务、闸门开、无在跑续跑 → active false（绝不卡死目标模式）。
  assert.deepEqual(derive(), { active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null });
  // 闲置 ready + 未确认 quota-notice（getter 已排除未确认）→ active false phase idle。
  assert.equal(derive({ txPhase: "ready", txId: "t" }).active, false);
  assert.equal(derive({ txPhase: "ready", txId: "t" }).phase, "idle");
  // 五个活动相位逐一约束。
  for (const phase of ["draining", "switching", "reloading", "resuming", "recovery"] as const) {
    const s = derive({ txPhase: phase, txId: "t" });
    assert.equal(s.active, true, `${phase} 必须 active`);
    assert.equal(s.phase, phase);
    assert.equal(s.txId, "t");
  }
  // 关闸（无事务相位）→ active，recovery 口径。
  const gated = derive({ gateBlocked: true, allowedAgentIds: ["s1"] });
  assert.equal(gated.active, true);
  assert.equal(gated.gateBlocked, true);
  assert.deepEqual(gated.allowedAgentIds, ["s1"]);
  // processResumes 在跑 → active resuming。
  const resuming = derive({ txPhase: "ready", isResuming: true });
  assert.equal(resuming.active, true);
  assert.equal(resuming.phase, "resuming");
  // job 在飞（事务已 ready 的收尾瞬间）→ active。
  assert.equal(derive({ txPhase: "ready", inFlight: true }).active, true);
  // 已确认待续跑（闸门开、无事务）→ active false 但 pendingResumeAgentIds 透传（条件 3 约束该会话）。
  const pending = derive({ pendingResumeAgentIds: ["s2", "s1", "s2"] });
  assert.equal(pending.active, false);
  assert.deepEqual(pending.pendingResumeAgentIds, ["s1", "s2"], "去重排序");
});

// ---- S2：引擎 isResuming / pendingResumeAgentIds 口径 ----

test("R37-S2: pendingResumeAgentIds 覆盖 switch/quota-error/已确认 notice/可投递 gate-blocked，排除未确认与 needs-user-check；isResuming 随 processResumes 起落", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-engine-getters-"));
  try {
    const state = new StateStore(dir, { now: () => BASE });
    await state.load();
    await state.update((draft) => {
      draft.pendingResumes.push(
        mkResume({ agentId: "s-switch", turnId: "t1", origin: "switch", confirmed: true }),
        mkResume({ agentId: "s-qerr", turnId: "t2", origin: "quota-error", confirmed: true }),
        mkResume({ agentId: "s-notice-ok", turnId: "t3", origin: "quota-notice", confirmed: true }),
        mkResume({ agentId: "s-notice-pending", turnId: "t4", origin: "quota-notice", confirmed: false }),
        mkResume({ agentId: "s-gate", turnId: "t5", origin: "gate-blocked", confirmed: true }),
        mkResume({ agentId: "s-gate-check", turnId: "t6", origin: "gate-blocked", confirmed: true, dispatchState: "needs-user-check" }),
        mkResume({ agentId: "s-gate-undeliverable", turnId: "t7", origin: "gate-blocked", confirmed: true, dispatchState: "needs-user-check", gateUndeliverable: true }),
        mkResume({ agentId: "s-switch", turnId: "t8", origin: "switch", confirmed: true }),
      );
    });
    let resumingDuringSend: boolean | null = null;
    let pendingDuringSend: string[] | null = null;
    const agent: AgentDetail = { id: "s-switch", provider: "antigravity", status: "idle", model: "gemini-4-neon", archivedAt: null, activeTurn: null, pendingPermissions: [] };
    const entries: TimelineEntry[] = [];
    const quota: NormalizedAccountQuota = {
      fetchedAt: BASE, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
      groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining: 0.9, resetAt: BASE + 3_600_000, observedAt: BASE }, weekly: { remaining: 0.9, resetAt: BASE + 86_400_000, observedAt: BASE } }],
    };
    const engine = new SwitchEngine(stubDeps(state, {
      now: () => BASE,
      sleep: async () => {},
      readCurrentEmail: async () => "acct-b@example.test",
      bridges: () => [{ agentId: "s-switch", bridgePid: 1, childPid: 2, email: "acct-b@example.test", busy: false, ready: true, starting: false, sessionIds: ["native-1"] }],
      fetchTailTimeline: async () => ({ agent, entries }),
      getAccountByEmail: (email) => email === "acct-b@example.test" ? { id: "acct-b", email: "acct-b@example.test" } : undefined,
      fetchFreshQuota: async () => quota,
      getCachedQuota: () => quota,
      sendResumeMessage: async (_agentId, messageId, text) => {
        resumingDuringSend = engine.isResuming;
        pendingDuringSend = engine.pendingResumeAgentIds;
        entries.push({ turnId: `turn-${messageId}`, seqEnd: entries.length + 100, item: { type: "user_message", clientMessageId: messageId, text } });
      },
    }));
    assert.equal(engine.isResuming, false);
    assert.deepEqual(engine.pendingResumeAgentIds, ["s-gate", "s-notice-ok", "s-qerr", "s-switch"], "去重排序，排除未确认 notice 与 needs-user-check");
    await engine.processResumes(["s-switch"]);
    assert.equal(resumingDuringSend, true, "processResumes 在跑时 isResuming true");
    assert.ok(pendingDuringSend!.includes("s-switch"));
    assert.equal(engine.isResuming, false, "落定后 isResuming false");
    engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- S3：完整切号相位采样 + recovery 放行 + ready 释放 ----

interface SwitchHarness {
  state: StateStore;
  gateBlocked: boolean;
  allowedIds: string[];
  agents: Map<string, AgentDetail & { entries: TimelineEntry[] }>;
  bridges: Map<string, BridgeSnapshot>;
  sent: { agentId: string; messageId: string; text: string }[];
  createEngine: (hooks?: { onClose?: () => void; onReload?: (id: string) => void; onSend?: () => void; reloadFailIds?: Set<string> }) => SwitchEngine;
}

function makeSwitchHarness(dir: string): SwitchHarness {
  let now = BASE;
  let currentEmail: string | null = "acct-a@example.test";
  const h: SwitchHarness = {
    state: new StateStore(dir, { now: () => now }),
    gateBlocked: false,
    allowedIds: [],
    agents: new Map(),
    bridges: new Map(),
    sent: [],
    createEngine: () => { throw new Error("replaced below"); },
  };
  const addAgent = (id: string, status: string, turnId?: string) => {
    h.agents.set(id, {
      id, provider: "antigravity", status, model: "gemini-4-neon", archivedAt: null,
      lastUserMessageAt: null, activeTurn: turnId ? { turnId } : null, pendingPermissions: [],
      entries: turnId ? [{ turnId, seqEnd: 10, item: { type: "user_message" } }] : [],
    });
    h.bridges.set(id, { agentId: id, bridgePid: 2000, childPid: 3000, email: currentEmail, busy: status === "running", ready: true, starting: false, sessionIds: [`native-${id}`] });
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
  h.createEngine = (hooks = {}) => new SwitchEngine({
    state: h.state,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    readCurrentEmail: async () => currentEmail,
    writeAccountCredential: async (accountId) => { currentEmail = accounts.find((a) => a.id === accountId)!.email; },
    listAgyPids: async () => [...h.bridges.values()].map((b) => b.childPid).filter((p): p is number => p !== null),
    isManagedLaunch: async () => true,
    bridges: () => [...h.bridges.values()],
    setGate: (blocked, options) => { h.gateBlocked = blocked; h.allowedIds = blocked ? [...(options?.allowAgentIds ?? [])] : []; },
    closeBridges: async () => { hooks.onClose?.(); const ids = [...h.bridges.keys()]; h.bridges.clear(); return ids; },
    listSessions: async () => [...h.agents.values()].map((a): ManagedSessionSummary => ({ id: a.id, title: a.id, status: a.status, archived: false, modelId: a.model ?? undefined, waitingOn: null, backgroundWorkCount: null, attentionReason: null })),
    fetchAgent: async (id) => h.agents.get(id) ?? null,
    fetchTailTimeline: async (id) => { const a = h.agents.get(id); return { agent: a ?? null, entries: a?.entries ?? [] }; },
    cancelAgent: async (id) => { const a = h.agents.get(id); if (a) { a.status = "idle"; a.activeTurn = null; } const b = h.bridges.get(id); if (b) b.busy = false; },
    reloadAgent: async (id) => {
      hooks.onReload?.(id);
      if (hooks.reloadFailIds?.has(id)) throw new Error("reload failed");
      const a = h.agents.get(id)!;
      a.status = "idle";
      h.bridges.set(id, { agentId: id, bridgePid: 4000, childPid: 5000, email: currentEmail, busy: false, ready: true, starting: false, sessionIds: [`native-${id}`] });
    },
    sendResumeMessage: async (agentId, messageId, text) => {
      hooks.onSend?.();
      h.sent.push({ agentId, messageId, text });
      const a = h.agents.get(agentId)!;
      a.entries.push({ turnId: `resume-${messageId}`, seqEnd: 900, item: { type: "user_message", clientMessageId: messageId, text } });
      a.entries.push({ turnId: `resume-${messageId}`, seqEnd: 901, item: { type: "assistant_message" } });
    },
    getAccountByEmail: (email) => accounts.find((a) => a.email.toLowerCase() === email?.toLowerCase()),
    fetchFreshQuota: async (id) => quotas.get(id)!,
    getCachedQuota: (id) => quotas.get(id),
    isTargetFreshForSwitch: async () => true,
    electFallbackTarget: async () => null,
  });
  return h;
}

test("R37-S3: 全切号相位采样驱动守卫状态——draining/switching/reloading 约束，recovery 放行已核验会话，ready 释放，wait 不卡死", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-switch-phases-"));
  try {
    const h = makeSwitchHarness(dir);
    const samples: { label: string; active: boolean; phase: string; gateBlocked: boolean; allowedAgentIds: string[]; pendingResumeAgentIds: string[] }[] = [];
    let engine: SwitchEngine;
    let resumingDuringSend: boolean | null = null;
    let pendingDuringSend: string[] | null = null;
    const sample = (label: string) => {
      const tx = engine.transaction;
      const s = deriveSwitchGuardState({
        inFlight: engine.inFlight, txPhase: tx?.phase, txId: tx?.id ?? null,
        gateBlocked: h.gateBlocked, allowedAgentIds: h.allowedIds,
        isResuming: engine.isResuming, pendingResumeAgentIds: engine.pendingResumeAgentIds,
      });
      samples.push({ label, active: s.active, phase: s.phase, gateBlocked: s.gateBlocked, allowedAgentIds: s.allowedAgentIds, pendingResumeAgentIds: s.pendingResumeAgentIds });
    };
    engine = h.createEngine({
      onClose: () => sample("switching"),
      onReload: () => sample("reloading"),
      onSend: () => { resumingDuringSend = engine.isResuming; pendingDuringSend = engine.pendingResumeAgentIds; },
    });
    await engine.initialize();
    sample("idle");
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    sample("draining");
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    // ready 瞬间自动续跑轮可能已在飞（isResuming）——等其落定后再采样释放态。
    await engine.processResumes();
    sample("ready");

    const byLabel = (label: string) => samples.filter((s) => s.label === label);
    assert.equal(byLabel("idle")[0]!.active, false, "初始闲置不约束");
    assert.equal(byLabel("draining")[0]!.active, true);
    assert.equal(byLabel("draining")[0]!.phase, "draining");
    assert.equal(byLabel("draining")[0]!.gateBlocked, true);
    assert.ok(byLabel("switching").length >= 1, "switching 相位被采样");
    assert.ok(byLabel("switching").every((s) => s.active && s.phase === "switching"));
    assert.ok(byLabel("reloading").length >= 1, "reloading 相位被采样");
    assert.ok(byLabel("reloading").every((s) => s.active && s.phase === "reloading"));
    const ready = byLabel("ready")[0]!;
    assert.equal(ready.active, false, "ready 且闸门开 → 释放");
    assert.equal(ready.gateBlocked, false);
    assert.deepEqual(ready.pendingResumeAgentIds, [], "续跑落定后不再约束");
    assert.equal(resumingDuringSend, true, "派发续跑时 isResuming true");
    assert.ok(pendingDuringSend!.includes("s1"), "被中止回合的已确认待续跑在派发前仍约束该会话自身");
    assert.equal(h.sent.length, 1);
    engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R37-S3b: recovery 相位守卫放行已核验健康会话（allowedAgentIds），未核验会话仍被关闸约束", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-recovery-allow-"));
  try {
    const h = makeSwitchHarness(dir);
    const engine = h.createEngine({ reloadFailIds: new Set(["s2"]) });
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "recovery");
    assert.equal(tx?.outcomes["s1"]?.verified, true);
    const s = deriveSwitchGuardState({
      inFlight: engine.inFlight, txPhase: tx?.phase, txId: tx?.id ?? null,
      gateBlocked: h.gateBlocked, allowedAgentIds: h.allowedIds,
      isResuming: engine.isResuming, pendingResumeAgentIds: engine.pendingResumeAgentIds,
    });
    assert.equal(s.active, true);
    assert.equal(s.phase, "recovery");
    assert.equal(s.gateBlocked, true);
    assert.deepEqual(s.allowedAgentIds, ["s1"], "已核验会话经闸门放行名单透传");
    engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- B1：#recordBlockedPrompt 合成目标续跑过滤（纵深防御） ----

test("R37-B1: gate-blocked 跳过 goal-continue/goal-relay 合成续跑并 ack spool，完整保留人工消息与 goal-set/update/pause/exit/complete-exit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-synthetic-skip-"));
  try {
    const state = new StateStore(dir, { now: () => BASE });
    await state.load();
    const agent: AgentDetail = { id: "a", provider: "antigravity", status: "idle", model: "gemini-4-neon", archivedAt: null, activeTurn: null, pendingPermissions: [] };
    const entries: TimelineEntry[] = [];
    const spool: BlockedPromptSpoolEntry[] = [];
    let seq = 0;
    const queue = (text: string, clientMessageId: string | null) => {
      seq += 1;
      const blockedId = `blocked-${seq}`;
      if (clientMessageId !== null) {
        entries.push({ turnId: `t-${seq}`, seqEnd: seq * 10, item: { type: "user_message", clientMessageId, text } });
      }
      spool.push({
        file: `${blockedId}.json`,
        record: { version: 1, blockedId, agentId: "a", sessionId: "native-a", method: "session/prompt", at: BASE, seq, text },
      });
      return blockedId;
    };
    const skippedContinue = queue("合成续跑消息正文", "session-workbench:goal-continue:a:r1-c1:n1");
    const skippedRelay = queue("合成接力消息正文", "session-workbench:goal-relay:a:1:n2");
    queue("人工消息正文", "human-uuid-1");
    queue("目标启动通知", "session-workbench:goal-set:a:1:n3");
    queue("目标变更通知", "session-workbench:goal-update:a:2:n4");
    queue("目标暂停通知", "session-workbench:goal-pause:a:2:n5");
    queue("目标退出指令", "session-workbench:goal-exit:a:2:n6");
    queue("目标完成通知", "session-workbench:goal-complete-exit:a:2:n7");
    // 边界：时间线找不到匹配（无法认定合成来源）→ 保守照常登记。
    queue("无时间线匹配的消息", null);

    const engine = new SwitchEngine(stubDeps(state, {
      fetchTailTimeline: async () => ({ agent, entries }),
      blockedPromptSpool: {
        read: async () => [...spool],
        ack: async (files) => { for (const f of files) { const i = spool.findIndex((e) => e.file === f); if (i >= 0) spool.splice(i, 1); } },
      },
    }));
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
    try {
      await engine.ingestBlockedPrompts();
    } finally {
      console.warn = originalWarn;
    }
    const registered = state.current.pendingResumes;
    assert.equal(registered.length, 7, "2 条合成续跑被跳过，其余 7 条（含无匹配保守登记）完整保留");
    assert.ok(!registered.some((r) => r.text === "合成续跑消息正文" || r.text === "合成接力消息正文"), "合成续跑绝不入补发队列");
    for (const text of ["人工消息正文", "目标启动通知", "目标变更通知", "目标暂停通知", "目标退出指令", "目标完成通知", "无时间线匹配的消息"]) {
      assert.ok(registered.some((r) => r.text === text && r.origin === "gate-blocked" && r.confirmed), `保留：${text}`);
    }
    assert.equal(spool.length, 0, "跳过的合成消息同样 ack spool（确认消费）");
    const skipLogs = warnings.filter((l) => l.includes("gate-blocked skipped synthetic goal continuation"));
    assert.equal(skipLogs.length, 2, "每条跳过记一条脱敏日志");
    assert.ok(skipLogs.every((l) => l.includes('"agentId":"a"') && !l.includes("合成续跑消息正文") && !l.includes("@"), "日志仅含 agentId/blockedId，不含原文与邮箱"));
    assert.ok(skipLogs.some((l) => l.includes(skippedContinue)) && skipLogs.some((l) => l.includes(skippedRelay)));
    engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- B2：真实 spool 目录端到端——合成续跑被消费，人工消息照常补发 ----

test("R37-B2: 真实 spool 文件摄取——合成 goal-continue 被跳过且文件删除，人工消息登记后可补发", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-synthetic-spool-"));
  try {
    const state = new StateStore(dir, { now: () => BASE });
    await state.load();
    const agent: AgentDetail = { id: "a", provider: "antigravity", status: "idle", model: "gemini-4-neon", archivedAt: null, activeTurn: null, pendingPermissions: [] };
    const entries: TimelineEntry[] = [
      { turnId: "t-syn", seqEnd: 10, item: { type: "user_message", clientMessageId: "session-workbench:goal-continue:a:r1-c1:n1", text: "合成续跑" } },
      { turnId: "t-human", seqEnd: 20, item: { type: "user_message", clientMessageId: "human-1", text: "人工通知" } },
    ];
    const spoolDir = join(dir, "blocked-prompts");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(spoolDir, { recursive: true });
    await writeFile(join(spoolDir, "0000000000001-000001-syn.json"), JSON.stringify({ version: 1, blockedId: "syn", agentId: "a", sessionId: "native-a", method: "session/prompt", at: 1, seq: 1, text: "合成续跑" }));
    await writeFile(join(spoolDir, "0000000000002-000002-human.json"), JSON.stringify({ version: 1, blockedId: "human", agentId: "a", sessionId: "native-a", method: "session/prompt", at: 2, seq: 2, text: "人工通知" }));
    const engine = new SwitchEngine(stubDeps(state, {
      fetchTailTimeline: async () => ({ agent, entries }),
      blockedPromptSpool: { read: () => readBlockedPromptSpool(dir), ack: (files) => ackBlockedPromptSpool(dir, files) },
    }));
    await engine.ingestBlockedPrompts();
    assert.deepEqual(state.current.pendingResumes.map((r) => r.text), ["人工通知"]);
    assert.deepEqual(await readdir(spoolDir), [], "两类文件均被消费删除");
    engine.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
