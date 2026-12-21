import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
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
      quotaWaiting: false,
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
      quotaWaiting: false,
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
  assert.deepEqual(derive(), { active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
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

// ---- 派单 109-B（F2）：合成目标消息文本特征兜底——最坏时序对抗与防误伤 ----
// 时间线未落定/读取失败/全部已消费时 originalMessageId=undefined，旧代码仅靠 messageId
// 前缀判别会漏放合成续跑入补发队列；文本双行精确前缀兜底必须 ack+skip，且绝不误伤
// 人工消息与 goal-set/update/pause/exit/complete-exit 五类权威通知。

const SYN_CONTINUE_TEXT = "【目标模式续跑 1/30】\n会话目标仍然有效且尚未完成。最新权威目标全文如下（以胶囊为准，高于任何历史文本）：\n<session-goal>\n目标正文\n</session-goal>\n请继续执行直至目标全部完成并经实测验证；不要提前停止。等待子会话/后台工作时正常挂起，不要误判完成。";
const SYN_RELAY_TEXT = "【目标模式接力 · 跨 Provider 续跑】\n本会话已切换 Provider，但会话目标仍然有效。你承接的最新权威目标全文如下（高于任何历史或旧提示文本）：\n<session-goal>\n目标正文\n</session-goal>\n请从当前进度继续朝该目标执行，不要重复已完成的工作，也不要询问目标是什么。";

function f2SpoolEntry(seq: number, text: string): BlockedPromptSpoolEntry {
  const blockedId = `blocked-f2-${seq}`;
  return {
    file: `${blockedId}.json`,
    record: { version: 1, blockedId, agentId: "a", sessionId: "native-a", method: "session/prompt", at: BASE, seq, text },
  };
}

async function f2Ingest(
  entries: TimelineEntry[],
  spool: BlockedPromptSpoolEntry[],
  tailImpl?: () => Promise<{ agent: AgentDetail | null; entries: TimelineEntry[] }>,
) {
  const dir = await mkdtemp(join(tmpdir(), "r37-f2-"));
  try {
    const state = new StateStore(dir, { now: () => BASE });
    await state.load();
    const agent: AgentDetail = { id: "a", provider: "antigravity", status: "idle", model: "gemini-4-neon", archivedAt: null, activeTurn: null, pendingPermissions: [] };
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
    const engine = new SwitchEngine(stubDeps(state, {
      fetchTailTimeline: tailImpl ?? (async () => ({ agent, entries })),
      blockedPromptSpool: {
        read: async () => [...spool],
        ack: async (files) => { for (const f of files) { const i = spool.findIndex((e) => e.file === f); if (i >= 0) spool.splice(i, 1); } },
      },
    }));
    try {
      await engine.ingestBlockedPrompts();
    } finally {
      console.warn = originalWarn;
      engine.dispose();
    }
    return { registered: state.current.pendingResumes, warnings, spool };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("R37-B3a: 真实续跑正文 + 空时间线（originalMessageId undefined）→ ack+skip 零入队", async () => {
  const spool = [f2SpoolEntry(1, SYN_CONTINUE_TEXT)];
  const { registered, spool: left, warnings } = await f2Ingest([], spool);
  assert.equal(registered.length, 0, "时间线未落定时合成续跑绝不入补发队列");
  assert.equal(left.length, 0, "spool 文件被 ack 消费");
  assert.ok(warnings.some((l) => l.includes("skipped synthetic goal continuation") && l.includes('"matchedBy":"text"')), "日志记录文本兜底判别且仅含脱敏 ID");
});

test("R37-B3b: 真实接力正文 + fetchTailTimeline 抛错 → ack+skip 零入队", async () => {
  const spool = [f2SpoolEntry(1, SYN_RELAY_TEXT)];
  const { registered, spool: left, warnings } = await f2Ingest([], spool, async () => { throw new Error("timeline read failed"); });
  assert.equal(registered.length, 0, "时间线读取失败时合成接力绝不入补发队列");
  assert.equal(left.length, 0);
  assert.ok(warnings.some((l) => l.includes('"matchedBy":"text"')));
});

test("R37-B3c: 真实续跑正文 + 时间线全部已消费（originalMessageId undefined）→ ack+skip 零入队", async () => {
  const entries: TimelineEntry[] = [
    { turnId: "t-1", seqEnd: 10, item: { type: "user_message", clientMessageId: "session-workbench:goal-continue:a:r1-c1:n1", text: SYN_CONTINUE_TEXT } },
    { turnId: "t-1", seqEnd: 20, item: { type: "assistant_message", text: "已输出" } },
  ];
  const spool = [f2SpoolEntry(1, SYN_CONTINUE_TEXT)];
  const { registered, spool: left } = await f2Ingest(entries, spool);
  assert.equal(registered.length, 0, "全部已消费（无未消费匹配）时合成续跑绝不入补发队列");
  assert.equal(left.length, 0);
});

test("R37-B3d: 防误伤——originalMessageId undefined 时人工消息与五类目标通知照常登记", async () => {
  const texts = [
    "普通人工消息正文",
    "【目标模式续跑 1/30】这是什么？",
    "【目标模式续跑 1/30】\n这是什么？",
    "【会话目标已设置 · 权威通知（revision 1）】\n用户为本次会话设置了目标。以下全文是唯一权威目标（高于任何历史消息或旧提示文本）：\n<session-goal>\n目标\n</session-goal>",
    "【会话目标变更 · 权威通知（revision 2）】\n用户已更新本次会话目标。以下最新全文是唯一权威目标，立即取代此前任何目标文本：\n<session-goal>\n目标\n</session-goal>",
    "【会话目标已暂停 · 停止自动续跑】\n用户已手动暂停本次会话的目标模式。请把当前回合收尾即停下：不要再继续执行目标、不再自动续跑，也不要催促。",
    "【会话目标已删除 · 立即退出目标模式】\n用户已删除本次会话目标并退出目标模式。请立即停止目标循环：不要再执行、续跑或催促。",
    "【会话目标已标记完成 · 立即退出目标模式】\n用户已将本次会话目标标记为完成并退出目标模式。请立即停止目标循环：不要再执行、续跑或催促。",
  ];
  const spool = texts.map((text, i) => f2SpoolEntry(i + 1, text));
  const { registered, spool: left } = await f2Ingest([], spool);
  assert.equal(registered.length, texts.length, "人工消息与五类通知绝不误删");
  for (const text of texts) {
    assert.ok(registered.some((r) => r.text === text && r.origin === "gate-blocked" && r.confirmed), `保留：${text.slice(0, 24)}`);
  }
  assert.equal(left.length, 0);
});

// ---- 派单 109-B（F4）：全耗尽 wait 诚实展示 quotaWaiting（写侧契约） ----

test("R37-S4: deriveSwitchGuardState quotaWaiting——仅全耗尽 wait + confirmed 待续跑为 true，真实切号/关闸/续跑自动 false", () => {
  const base = { inFlight: false, txPhase: null, txId: null, gateBlocked: false, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: ["a"] };
  const waiting = deriveSwitchGuardState({ ...base, quotaWaiting: true });
  assert.equal(waiting.quotaWaiting, true);
  assert.equal(waiting.active, false);
  assert.equal(waiting.phase, "idle");
  assert.deepEqual(waiting.pendingResumeAgentIds, ["a"]);
  assert.equal(deriveSwitchGuardState({ ...base, txPhase: "draining", quotaWaiting: true }).quotaWaiting, false);
  assert.equal(deriveSwitchGuardState({ ...base, gateBlocked: true, quotaWaiting: true }).quotaWaiting, false);
  assert.equal(deriveSwitchGuardState({ ...base, isResuming: true, quotaWaiting: true }).quotaWaiting, false);
  assert.equal(deriveSwitchGuardState({ ...base, inFlight: true, quotaWaiting: true }).quotaWaiting, false);
  assert.equal(deriveSwitchGuardState({ ...base, pendingResumeAgentIds: [], quotaWaiting: true }).quotaWaiting, false);
  assert.equal(deriveSwitchGuardState({ ...base }).quotaWaiting, false);
  assert.equal(deriveSwitchGuardState({ ...base, quotaWaiting: false }).quotaWaiting, false);
});

test("R37-G5: quotaWaiting 纳入写入去重签名、dispose 写 false，文件零邮箱零凭据", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r37-g5-"));
  try {
    const writer = new SwitchGuardWriter(dir, { now: () => BASE, epoch: "epoch-g5", pid: 4242 });
    const input = { inFlight: false, txPhase: null, txId: null, gateBlocked: false, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: ["a"] };
    writer.update(deriveSwitchGuardState({ ...input, quotaWaiting: true }));
    await writer.flush();
    const path = join(dir, "switch-guard.json");
    const file1 = JSON.parse(await readFile(path, "utf8")) as SwitchGuardFile;
    assert.equal(file1.quotaWaiting, true);
    assert.equal(file1.active, false);
    // 其余内容相同、仅 quotaWaiting 翻转：去重签名必须感知并立即落盘（不被心跳节流吞掉）。
    writer.update(deriveSwitchGuardState({ ...input, quotaWaiting: false }));
    await writer.flush();
    const file2 = JSON.parse(await readFile(path, "utf8")) as SwitchGuardFile;
    assert.equal(file2.quotaWaiting, false);
    await writer.dispose();
    const file3 = JSON.parse(await readFile(path, "utf8")) as SwitchGuardFile;
    assert.equal(file3.quotaWaiting, false);
    assert.equal(file3.active, false);
    assert.equal(file3.phase, "idle");
    const raw = await readFile(path, "utf8");
    assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(raw), "零邮箱");
    assert.ok(!/(password|token|secret|api[_-]?key)\s*[=:]/i.test(raw), "零凭据键值");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---- 派单 120-B（AG-01）：非活动态禁 30s 心跳保鲜 + 3 条路径禁误导 pendingResumeAgentIds ----

test("AG-01-W1: 非活动态（!active && !gateBlocked && !quotaWaiting）相同内容超心跳周期绝不重写 updatedAt，活动态仍心跳保鲜", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag01-w1-"));
  try {
    let now = BASE;
    let renames = 0;
    const writer = new SwitchGuardWriter(dir, {
      epoch: "e-ag01", pid: 4242, now: () => now, heartbeatThrottleMs: 30_000,
      renameFn: async (from, to) => { renames += 1; const { rename } = await import("node:fs/promises"); await rename(from, to); },
    });
    const inactiveWithPending = deriveSwitchGuardState({
      inFlight: false, txPhase: null, txId: null, gateBlocked: false,
      allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: ["a"], quotaWaiting: false,
    });
    writer.update(inactiveWithPending);
    await writer.flush();
    assert.equal(renames, 1, "首次内容落盘一次");
    const first = JSON.parse(await readFile(join(dir, "switch-guard.json"), "utf8")) as SwitchGuardFile;
    assert.equal(first.updatedAt, BASE);
    // 推进 35s 和 100s（超过 30s 心跳和 90s TTL）：非活动态相同内容绝不重写 updatedAt！
    now = BASE + 35_000;
    writer.update(inactiveWithPending);
    await writer.flush();
    now = BASE + 100_000;
    writer.update(inactiveWithPending);
    await writer.flush();
    assert.equal(renames, 1, "非活动态相同内容绝不心跳重写 updatedAt，使 90s TTL 真正生效");
    const unchanged = JSON.parse(await readFile(join(dir, "switch-guard.json"), "utf8")) as SwitchGuardFile;
    assert.equal(unchanged.updatedAt, BASE);
    // 进入 quotaWaiting 活动态 → 立即落盘，且超 30s 后允许心跳刷新。
    const quotaWait = deriveSwitchGuardState({
      inFlight: false, txPhase: null, txId: null, gateBlocked: false,
      allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: ["a"], quotaWaiting: true,
    });
    writer.update(quotaWait);
    await writer.flush();
    assert.equal(renames, 2, "状态变更立即落盘");
    now = BASE + 135_000;
    writer.update(quotaWait);
    await writer.flush();
    assert.equal(renames, 3, "quotaWaiting 活动态允许 30s 心跳保鲜");
    await writer.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("AG-01-S5: suppressIdlePendingResumes 在非活动态清空 pendingResumeAgentIds 与 quotaWaiting，真实活动态仍透传", () => {
  const base = { inFlight: false, txPhase: null, txId: null, gateBlocked: false, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: ["a"] };
  const suppressed = deriveSwitchGuardState({ ...base, quotaWaiting: true, suppressIdlePendingResumes: true });
  assert.deepEqual(suppressed.pendingResumeAgentIds, [], "非活动态抑制后不输出误导性等待名单");
  assert.equal(suppressed.quotaWaiting, false);
  // 真实切号/关闸/续跑进行中即使传 suppressIdlePendingResumes 也仍透传。
  for (const activePatch of [{ inFlight: true }, { txPhase: "switching" }, { gateBlocked: true }, { isResuming: true }]) {
    const active = deriveSwitchGuardState({ ...base, ...activePatch, suppressIdlePendingResumes: true });
    assert.deepEqual(active.pendingResumeAgentIds, ["a"], `真实活动态 ${JSON.stringify(activePatch)} 仍透传名单`);
  }
});

test("AG-01-W2 wiring: refreshSwitchGuard 对 autoSwitchEnabled=false、current-state-unverified、退避期三条路径均传 suppressIdlePendingResumes", async () => {
  const src = await readFile(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  const start = src.indexOf("const refreshSwitchGuard = () =>");
  assert.ok(start >= 0);
  const block = src.slice(start, src.indexOf("const notifier =", start));
  assert.match(block, /suppressIdlePendingResumes/, "refreshSwitchGuard 必须计算并传入 suppressIdlePendingResumes");
  assert.match(block, /!stateStore\.current\.autoSwitchEnabled/, "路径 A：关闭自动切号");
  assert.match(block, /current-state-unverified/, "路径 B：当前账号持续不可验");
  assert.match(block, /autoSwitchBackoffUntil/, "路径 C：自动切号失败退避期");
});
