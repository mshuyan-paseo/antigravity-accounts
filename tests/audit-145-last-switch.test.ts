// 派单 145-A（design-goal-state-machine §4.5 第 9 条）：switch-guard.json 持久 lastSwitch。
// 写侧唯一触发点：切号事务成功（ready）且确实从原账号换到另一个账号；手动/自动均算。
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import type { AgentDetail, ManagedSessionSummary, TimelineEntry } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import type { BridgeSnapshot } from "../server/runtime-broker.ts";
import { StateStore } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";
import { SwitchGuardWriter, deriveSwitchGuardState, type SwitchGuardFile } from "../server/switch-guard.ts";

const BASE = Date.UTC(2026, 11, 23, 6, 0, 0);
const DIRTY_STATE = deriveSwitchGuardState({ inFlight: true, txPhase: "reloading", txId: "busy-tx", gateBlocked: true, allowedAgentIds: ["s1"], isResuming: false, pendingResumeAgentIds: ["s1"] });

interface HarnessOptions {
  failWrite?: boolean;
  reloadFailIds?: Set<string>;
}

function makeHarness(dir: string, opts: HarnessOptions = {}) {
  let now = BASE;
  let currentEmail: string | null = "acct-a@example.test";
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
      if (opts.failWrite) throw Object.assign(new Error("credential write denied"), { code: "EACCES" });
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
    ...extra,
  });
  return { state, gate, agents, bridges, sent, deps, getEmail: () => currentEmail };
}

async function readGuard(dir: string): Promise<SwitchGuardFile> {
  return JSON.parse(await readFile(join(dir, "switch-guard.json"), "utf8")) as SwitchGuardFile;
}

test("145-A/W1: writer 持久保存 lastSwitch，原字段与 version:1 不变，状态更新/心跳/dispose/重启写回均原样保留且零账号信息", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit145-writer-"));
  try {
    let now = BASE;
    const writer = new SwitchGuardWriter(dir, { epoch: "epoch-145", pid: 1451, now: () => now });
    writer.update(DIRTY_STATE);
    await writer.flush();
    assert.equal((await readGuard(dir)).lastSwitch, undefined, "没有成功切号时不写空 lastSwitch");
    writer.recordSuccessfulSwitch("tx-145-success", BASE + 1234);
    await writer.flush();
    const first = await readGuard(dir);
    assert.deepEqual(first.lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
    assert.equal(first.version, 1);
    assert.equal(first.provider, "antigravity");
    assert.equal(first.pid, 1451);
    assert.equal(first.epoch, "epoch-145");
    assert.equal(first.active, true);
    assert.equal(first.phase, "reloading");
    assert.equal(first.gateBlocked, true);
    assert.deepEqual(first.allowedAgentIds, ["s1"]);
    assert.equal(first.txId, "busy-tx");
    const raw = await readFile(join(dir, "switch-guard.json"), "utf8");
    assert.ok(!raw.includes("@") && !raw.includes("acct-"), "lastSwitch 只含事务编号与时间，不含账号/邮箱");
    // 同一事务回调幂等：不重置原始 at。
    writer.recordSuccessfulSwitch("tx-145-success", BASE + 999999);
    await writer.flush();
    assert.deepEqual((await readGuard(dir)).lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
    // 后续普通更新（即使节流窗口内）也带持久字段。
    now += 100;
    writer.update(deriveSwitchGuardState({ inFlight: false, txPhase: "ready", txId: "tx-145-success", gateBlocked: false, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [] }));
    await writer.flush();
    assert.deepEqual((await readGuard(dir)).lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
    assert.equal((await readGuard(dir)).active, false);
    // dispose 写 idle 仍保留 lastSwitch。
    now += 100;
    await writer.dispose();
    const idle = await readGuard(dir);
    assert.equal(idle.active, false);
    assert.equal(idle.phase, "idle");
    assert.deepEqual(idle.lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
    // 模拟插件重启：新 writer 读回旧文件，原样保留旧事实直到新的真实成功切号覆盖。
    const restarted = new SwitchGuardWriter(dir, { epoch: "epoch-145-new", pid: 1452, now: () => BASE + 5000 });
    restarted.update(DIRTY_STATE);
    await restarted.flush();
    const afterRestart = await readGuard(dir);
    assert.deepEqual(afterRestart.lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
    assert.equal(afterRestart.pid, 1452);
    assert.equal(afterRestart.epoch, "epoch-145-new");
    await restarted.dispose();
    assert.deepEqual((await readGuard(dir)).lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
    // 下一次真正成功的新事务以新编号/时间覆盖；普通更新不能改写它。
    const newer = new SwitchGuardWriter(dir, { epoch: "epoch-145-newer", pid: 1453, now: () => BASE + 9000 });
    newer.update(DIRTY_STATE);
    newer.recordSuccessfulSwitch("tx-145-second", BASE + 8888);
    await newer.flush();
    assert.deepEqual((await readGuard(dir)).lastSwitch, { id: "tx-145-second", at: BASE + 8888 });
    await newer.dispose();
    assert.deepEqual((await readGuard(dir)).lastSwitch, { id: "tx-145-second", at: BASE + 8888 });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function runSuccessCase(auto: boolean): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), `audit145-success-${auto ? "auto" : "manual"}-`));
    try {
      const h = makeHarness(dir);
      const writer = new SwitchGuardWriter(dir, { epoch: "ep", pid: 9, now: () => BASE });
      const facts: { id: string; at: number }[] = [];
      const engine = new SwitchEngine(h.deps({
        onChanged: () => {
          const tx = engine.transaction;
          writer.update(deriveSwitchGuardState({ inFlight: engine.inFlight, txPhase: tx?.phase, txId: tx?.id ?? null, gateBlocked: h.gate.blocked, allowedAgentIds: h.gate.allowed, isResuming: engine.isResuming, pendingResumeAgentIds: engine.pendingResumeAgentIds }));
        },
        onSwitchSucceeded: (fact) => { facts.push(fact); writer.recordSuccessfulSwitch(fact.id, fact.at); },
      }));
      await engine.initialize();
      await engine.startSwitch({ id: `tx-${auto ? "auto" : "manual"}-145`, accountId: "acct-b", targetEmail: "acct-b@example.test", auto });
      const tx = await engine.waitSettled();
      assert.equal(tx?.phase, "ready");
      assert.equal(h.getEmail(), "acct-b@example.test");
      assert.deepEqual(facts, [{ id: `tx-${auto ? "auto" : "manual"}-145`, at: tx!.completedAt! }]);
      await engine.processResumes();
      assert.equal(h.sent.length, 1, "切号后的续跑照常且只一条");
      await writer.flush();
      const file = await readGuard(dir);
      assert.deepEqual(file.lastSwitch, { id: `tx-${auto ? "auto" : "manual"}-145`, at: tx!.completedAt });
      assert.equal(facts.length, 1, "续跑落定/守卫刷新不再次更新 lastSwitch");
      assert.equal(file.version, 1);
      assert.ok(!JSON.stringify(file).includes("@"), "守卫文件无邮箱/账号名");
      engine.dispose();
      await writer.dispose();
      assert.deepEqual((await readGuard(dir)).lastSwitch, { id: `tx-${auto ? "auto" : "manual"}-145`, at: tx!.completedAt }, "dispose 写回原样 lastSwitch");
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
}

test("145-A/E1: 手动切号成功且 A→B 实际改变：ready 后写 lastSwitch{id=事务编号,at=completedAt}，续跑落定不重写", () => runSuccessCase(false));
test("145-A/E1: 自动切号成功且 A→B 实际改变：ready 后写 lastSwitch{id=事务编号,at=completedAt}，续跑落定不重写", () => runSuccessCase(true));

test("145-A/N1: 凭据写入失败不更新；重新登录/切到同一账号的事务即使 ready 也不更新", async () => {
  for (const mode of ["write-fail", "same-account", "same-account-case"] as const) {
    const dir = await mkdtemp(join(tmpdir(), `audit145-${mode}-`));
    try {
      const h = makeHarness(dir, { failWrite: mode === "write-fail" });
      const writer = new SwitchGuardWriter(dir, { epoch: "ep", pid: 9, now: () => BASE });
      const facts: { id: string; at: number }[] = [];
      const engine = new SwitchEngine(h.deps({
        onChanged: () => {
          const tx = engine.transaction;
          writer.update(deriveSwitchGuardState({ inFlight: engine.inFlight, txPhase: tx?.phase, txId: tx?.id ?? null, gateBlocked: h.gate.blocked, allowedAgentIds: h.gate.allowed, isResuming: engine.isResuming, pendingResumeAgentIds: engine.pendingResumeAgentIds }));
        },
        onSwitchSucceeded: (fact) => { facts.push(fact); writer.recordSuccessfulSwitch(fact.id, fact.at); },
      }));
      await engine.initialize();
      const targetEmail = mode === "write-fail" ? "acct-b@example.test" : mode === "same-account-case" ? "ACCT-A@EXAMPLE.TEST" : "acct-a@example.test";
      await engine.startSwitch({ id: `tx-${mode}`, accountId: mode === "write-fail" ? "acct-b" : "acct-a", targetEmail, auto: false });
      const tx = await engine.waitSettled();
      await writer.flush();
      assert.deepEqual(facts, [], `${mode}: 不触发成功事实`);
      assert.equal((await readGuard(dir)).lastSwitch, undefined, `${mode}: 不写 lastSwitch`);
      if (mode === "write-fail") assert.notEqual(tx?.phase, "ready");
      else assert.equal(tx?.phase, "ready", "同账号事务可以正常 ready，但没有换到另一个账号");
      engine.dispose();
      await writer.dispose();
      assert.equal((await readGuard(dir)).lastSwitch, undefined, `${mode}: dispose 也不凭空写入`);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

test("145-A/N2: 凭据已写但会话核验未完成进入 recovery（恢复关闸/未成功）不更新；恢复续跑也不更新", async () => {
  const dir = await mkdtemp(join(tmpdir(), "audit145-recovery-"));
  try {
    const h = makeHarness(dir, { reloadFailIds: new Set(["s2"]) });
    const writer = new SwitchGuardWriter(dir, { epoch: "ep", pid: 9, now: () => BASE });
    const facts: { id: string; at: number }[] = [];
    const engine = new SwitchEngine(h.deps({
      onChanged: () => {
        const tx = engine.transaction;
        writer.update(deriveSwitchGuardState({ inFlight: engine.inFlight, txPhase: tx?.phase, txId: tx?.id ?? null, gateBlocked: h.gate.blocked, allowedAgentIds: h.gate.allowed, isResuming: engine.isResuming, pendingResumeAgentIds: engine.pendingResumeAgentIds }));
      },
      onSwitchSucceeded: (fact) => { facts.push(fact); writer.recordSuccessfulSwitch(fact.id, fact.at); },
    }));
    await engine.initialize();
    await engine.startSwitch({ id: "tx-recovery-gated", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "recovery", "一个会话核验失败停在 recovery 关闸");
    await engine.processResumes();
    await writer.flush();
    assert.deepEqual(facts, [], "recovery 不是事务成功，不更新 lastSwitch");
    const file = await readGuard(dir);
    assert.equal(file.active, true);
    assert.equal(file.phase, "recovery");
    assert.equal(file.lastSwitch, undefined);
    engine.dispose();
    await writer.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("145-A/W2 wiring: index 生产接线把成功事实写入同一 SwitchGuardWriter；writer 保留字段并拒绝非成功来源", async () => {
  const src = await readFile(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.match(src, /onSwitchSucceeded:\s*\(fact\)\s*=>\s*\{\s*switchGuard\.recordSuccessfulSwitch\(fact\.id,\s*fact\.at\);/);
  const writerSrc = await readFile(fileURLToPath(new URL("../server/switch-guard.ts", import.meta.url)), "utf8");
  assert.ok(!/lastSwitch\s*[:=][^\n]*email/i.test(writerSrc), "lastSwitch 结构不含账号信息字段");
});
