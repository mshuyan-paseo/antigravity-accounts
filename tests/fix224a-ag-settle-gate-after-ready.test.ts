/**
 * Dispatch 224-A / AG-02: the broker gate may only open after the ready transaction is durable.
 *
 * These regressions drive the REAL SwitchEngine + StateStore + RuntimeBroker + SwitchGuardWriter
 * (same wiring as index.server.ts) and inject a real rejection from the ready ledger write:
 *   - manual skipUnverifiedRecovery (the rejection surfaces to the caller)
 *   - automatic maybeAutoRecover (the job supervisor swallows it into #handleJobFailure)
 * In both cases the closed gate, its verified-session allow-list, the in-memory/on-disk recovery
 * ledger, the success-fact sink and the persisted switch guard must stay mutually consistent:
 * no message release, no lastSwitch, no resume dispatch, and a later healthy write still settles.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import type { AgentDetail, ManagedSessionSummary, TimelineEntry } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import { RuntimeBroker, type BridgeSnapshot } from "../server/runtime-broker.ts";
import { StateStore, type PluginState, type SwitchTransaction } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";
import { SwitchGuardWriter, type SwitchGuardFile } from "../server/switch-guard.ts";
import { SwitchPublisher } from "../server/switch-publisher.ts";

const BASE = Date.UTC(2026, 11, 24, 8, 0, 0);

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

async function cleanupTempDir(dir: string): Promise<void> {
  const realTmp = await realpath(tmpdir());
  const realDir = await realpath(dir);
  assert.ok(realDir.startsWith(realTmp + sep), "refuse to remove a directory outside the system temp dir: " + realDir);
  await rm(realDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function readGuard(writer: SwitchGuardWriter): Promise<SwitchGuardFile> {
  return JSON.parse(await readFile(writer.filePath, "utf8")) as SwitchGuardFile;
}

function makeHarness(dir: string, options: { reloadFailIds?: Set<string> } = {}) {
  let now = BASE;
  let currentEmail: string | null = "acct-a@example.test";
  const state = new StateStore(dir, { now: () => now });
  // Real broker gate/listener state: setGate drives isBlocked()/allowedAgentIds() exactly as in production.
  const broker = new RuntimeBroker(join(dir, "unused-broker"));
  const writer = new SwitchGuardWriter(dir, { epoch: "epoch-224a-settle", pid: 4242, now: () => now });
  const facts: { id: string; at: number }[] = [];
  const sent: { agentId: string; messageId: string; text: string }[] = [];
  const agents = new Map<string, AgentDetail & { entries: TimelineEntry[] }>();
  const bridges = new Map<string, BridgeSnapshot>();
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
  let engine!: SwitchEngine;
  const publisher = new SwitchPublisher({
    readCommitted: () => state.current.transaction,
    applyGate: (gate) => { broker.setGate(gate.blocked, { allowAgentIds: gate.allowAgentIds }); },
    writer: {
      update: (state) => { writer.update(state); },
      recordSuccessfulSwitch: (id, at) => {
        if (!facts.some((fact) => fact.id === id)) facts.push({ id, at: at ?? now });
        writer.recordSuccessfulSwitch(id, at);
      },
    },
    readDisplay: () => ({
      resuming: engine?.isResuming ?? false,
      pendingResumeAgentIds: engine?.pendingResumeAgentIds ?? [],
      quotaWaiting: false,
      suppressIdlePendingResumes: false,
    }),
    resolveAccountIdByEmail: (email) => accounts.find((a) => a.email.toLowerCase() === email?.toLowerCase())?.id,
    now: () => now,
  });
  const deps: TransactionDeps = {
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
    closeBridges: async () => { const ids = [...bridges.keys()]; bridges.clear(); return ids; },
    listSessions: async () => [...agents.values()].map((a): ManagedSessionSummary => ({ id: a.id, title: a.id, status: a.status, archived: false, modelId: a.model ?? undefined, waitingOn: null, backgroundWorkCount: null, attentionReason: null })),
    fetchAgent: async (id) => agents.get(id) ?? null,
    fetchTailTimeline: async (id) => { const a = agents.get(id); return { agent: a ?? null, entries: a?.entries ?? [] }; },
    cancelAgent: async (id) => { const a = agents.get(id); if (a) { a.status = "idle"; a.activeTurn = null; } const b = bridges.get(id); if (b) b.busy = false; },
    reloadAgent: async (id) => {
      if (options.reloadFailIds?.has(id)) throw new Error("reload failed");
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
    onChanged: () => { publisher.republish(); },
    onCredentialTrust: (credential) => { publisher.setStartupCredential(credential); },
  };
  engine = new SwitchEngine(deps);
  // 测试通过 onChanged 驱动的 publisher 观察事实；writer.recordSuccessfulSwitch 由 publisher 调用，测试另经 guard 文件断言。
  return { state, broker, writer, engine, facts, sent, advance: (ms: number) => { now += ms; } };
}

type Harness = ReturnType<typeof makeHarness>;

function interceptPhaseWrites(h: Harness, phase: SwitchTransaction["phase"], message: string) {
  const policy = { armed: false, hits: 0, error: message };
  const stateAny = h.state as unknown as { commitTransaction: (req: { id: string | null; from: readonly string[]; apply: (draft: PluginState, current: SwitchTransaction | null) => unknown }) => Promise<unknown> };
  const original = stateAny.commitTransaction.bind(h.state);
  stateAny.commitTransaction = async (req) => {
    if (policy.armed) {
      const probe: PluginState = structuredClone(h.state.current);
      try { req.apply(probe, probe.transaction); } catch { /* probe only */ }
      if (probe.transaction?.phase === phase) {
        policy.hits += 1;
        return { ok: false, reason: "io", error: Object.assign(new Error(policy.error), { code: "ENOSPC" }) };
      }
    }
    return await original(req);
  };
  return policy;
}

function interceptReadyWrites(h: Harness) {
  return interceptPhaseWrites(h, "ready", "ENOSPC: no space left on device, write ready state.json");
}

function assertRecoveryAuthorities(h: Harness, txId: string, allowed: string[]) {
  assert.equal(h.engine.transaction?.id, txId, "the recovery transaction is still the current ledger entry");
  assert.equal(h.engine.transaction?.phase, "recovery", "the ledger stays in recovery after the failed ready write");
  assert.equal(h.broker.isBlocked(), true, "broker gate must remain closed when the settlement was not persisted");
  assert.deepEqual(h.broker.allowedAgentIds(), allowed, "the pre-existing closed-gate allow-list is preserved unchanged");
  assert.deepEqual(h.facts, [], "no successful-switch fact is emitted");
  assert.equal(h.sent.length, 0, "no resume message is dispatched");
}

test("224-A/AG-02 manual skip: ENOSPC on the ready write keeps the real broker gate closed with its allow-list, then a healthy retry settles", async () => {
  const dir = await tempDir("fix224a-ag-skip-write-fails-");
  const h = makeHarness(dir, { reloadFailIds: new Set(["s2"]) });
  try {
    await h.engine.initialize();
    const txId = "tx-224a-manual-skip-enospc";
    await h.engine.startSwitch({ id: txId, accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    assert.equal((await h.engine.waitSettled())?.phase, "recovery");
    await h.writer.flush();
    assert.equal(h.broker.isBlocked(), true, "precondition: recovery holds the gate closed");
    assert.deepEqual(h.broker.allowedAgentIds(), ["s1"], "precondition: the verified s1 session is allowed through the closed gate");
    const before = await readGuard(h.writer);
    assert.equal(before.gateBlocked, true);
    assert.deepEqual(before.allowedAgentIds, ["s1"]);

    const policy = interceptReadyWrites(h);
    policy.armed = true;
    // 229-3/r2-3：第二类落定重试 30s 耗尽后交任务失败流程进入 recovery（第三类持续重试成功即止），不再直接 reject。
    await h.engine.skipUnverifiedRecovery(txId);
    assert.ok(policy.hits >= 10, `the manual skip retried ready writes for the 30s budget before EnterRecovery, hits=${policy.hits}`);
    assertRecoveryAuthorities(h, txId, ["s1"]);
    await h.writer.flush();
    const blocked = await readGuard(h.writer);
    assert.equal(blocked.gateBlocked, true, "persisted guard reflects the still-closed gate");
    assert.deepEqual(blocked.allowedAgentIds, ["s1"], "persisted guard keeps the allow-list of the closed gate");
    assert.equal(blocked.active, true);
    assert.equal(blocked.phase, "recovery");
    assert.equal(blocked.txId, txId);
    assert.equal(blocked.lastSwitch, undefined, "no lastSwitch fact on a failed settlement");

    // The failure is not sticky: once the disk accepts writes the same manual skip settles normally.
    policy.armed = false;
    await h.engine.skipUnverifiedRecovery(txId);
    await h.engine.processResumes().catch(() => undefined);
    await h.writer.flush();
    const settled = h.engine.transaction!;
    assert.equal(settled.phase, "ready");
    assert.equal(h.broker.isBlocked(), false, "a durable ready write finally opens the gate");
    assert.deepEqual(h.broker.allowedAgentIds(), [], "an open gate carries no allow-list");
    assert.deepEqual(h.facts, [{ id: txId, at: settled.completedAt }]);
    assert.equal(h.sent.length, 1, "resume is dispatched only after the successful settlement");
    const open = await readGuard(h.writer);
    assert.equal(open.gateBlocked, false);
    assert.equal(open.active, false);
    assert.equal(open.phase, "idle");
    assert.deepEqual(open.lastSwitch, { id: txId, at: settled.completedAt });
  } finally {
    h.engine.dispose();
    await h.writer.flush().catch(() => undefined);
    await h.writer.dispose().catch(() => undefined);
    await cleanupTempDir(dir);
  }
});

test("224-A/AG-02 automatic recovery: ENOSPC on the auto-isolation ready write keeps the real broker gate closed, ledger recovery and guard consistent", async () => {
  const dir = await tempDir("fix224a-ag-auto-write-fails-");
  const h = makeHarness(dir, { reloadFailIds: new Set(["s2"]) });
  try {
    await h.engine.initialize();
    const txId = "tx-224a-auto-recover-enospc";
    await h.engine.startSwitch({ id: txId, accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await h.engine.waitSettled())?.phase, "recovery");
    await h.writer.flush();
    assert.equal(h.broker.isBlocked(), true, "precondition: recovery holds the gate closed");
    assert.deepEqual(h.broker.allowedAgentIds(), ["s1"], "precondition: verified s1 is allowed through the closed gate");

    const policy = interceptReadyWrites(h);
    policy.armed = true;
    // Attempt 1 is still a bounded partial-recovery round; it persists only a recovery entry.
    h.advance(10_000);
    await h.engine.maybeAutoRecover();
    assert.equal(h.engine.transaction?.phase, "recovery");
    assert.equal(policy.hits, 0, "no ready write was attempted yet");
    // Attempt 2 auto-isolates the wedged session and tries to settle ready — the disk rejects it.
    h.advance(120_000);
    await h.engine.maybeAutoRecover();
    assert.ok(policy.hits >= 10, `automatic recovery retried ready writes for the 30s budget then entered recovery, hits=${policy.hits}`);
    assertRecoveryAuthorities(h, txId, ["s1"]);
    await h.writer.flush();
    const blocked = await readGuard(h.writer);
    assert.equal(blocked.gateBlocked, true, "persisted guard reflects the still-closed gate after #handleJobFailure");
    assert.deepEqual(blocked.allowedAgentIds, ["s1"], "persisted guard keeps the closed-gate allow-list");
    assert.equal(blocked.active, true);
    assert.equal(blocked.phase, "recovery");
    assert.equal(blocked.txId, txId);
    assert.equal(blocked.lastSwitch, undefined, "no lastSwitch fact on a failed automatic settlement");
  } finally {
    h.engine.dispose();
    await h.writer.flush().catch(() => undefined);
    await h.writer.dispose().catch(() => undefined);
    await cleanupTempDir(dir);
  }
});

test("224-A/AG-02 cancellation: ENOSPC on the user-cancel canceled write keeps the real broker gate closed and never resumes", async () => {
  const dir = await tempDir("fix224a-ag-user-cancel-write-fails-");
  const h = makeHarness(dir);
  try {
    await h.engine.initialize();
    const txId = "tx-224a-user-cancel-enospc";
    const policy = interceptPhaseWrites(h, "canceled", "ENOSPC: no space left on device, write canceled state.json");
    policy.armed = true;
    await h.engine.startSwitch({ id: txId, accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal(await h.engine.cancelWaiting(), true, "precondition: the draining hard switch accepted the user cancel request");
    const settled = await h.engine.waitSettled();
    assert.ok(policy.hits >= 10, `user-cancel retried canceled writes for the 30s budget before recovery, hits=${policy.hits}`);
    assert.equal(settled?.id, txId);
    assert.equal(settled?.phase, "recovery", "a failed canceled write falls to the existing job-failure recovery instead of pretending canceled");
    // Old code called #setGate(false) before await #saveTx: broker became open while ledger stayed non-canceled.
    assertRecoveryAuthorities(h, txId, []);
    await h.writer.flush();
    const blocked = await readGuard(h.writer);
    assert.equal(blocked.gateBlocked, true, "persisted guard reflects the still-closed gate after the failed canceled write");
    assert.deepEqual(blocked.allowedAgentIds, [], "hard-switch cancellation carries no allow-list");
    assert.equal(blocked.active, true);
    assert.equal(blocked.phase, "recovery");
    assert.equal(blocked.txId, txId);
    assert.equal(blocked.lastSwitch, undefined, "a canceled or failed-cancel attempt never emits a success fact");
  } finally {
    h.engine.dispose();
    await h.writer.flush().catch(() => undefined);
    await h.writer.dispose().catch(() => undefined);
    await cleanupTempDir(dir);
  }
});

test("224-A/AG-02 cancellation: ENOSPC on the soft-switch abort canceled write keeps the real broker gate closed and never resumes", async () => {
  const dir = await tempDir("fix224a-ag-soft-abort-write-fails-");
  const h = makeHarness(dir);
  try {
    await h.engine.initialize();
    const txId = "tx-224a-soft-abort-enospc";
    const policy = interceptPhaseWrites(h, "canceled", "ENOSPC: no space left on device, write canceled state.json");
    policy.armed = true;
    await h.engine.startSwitch({
      id: txId, accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, softSwitch: true, requiredGroups: ["gemini"],
    });
    const settled = await h.engine.waitSettled();
    assert.ok(policy.hits >= 10, `soft-abort retried canceled writes for the 30s budget before recovery, hits=${policy.hits}`);
    assert.equal(settled?.id, txId);
    assert.equal(settled?.phase, "recovery", "the failed soft-switch abort is surfaced through the existing job-failure recovery");
    // Old code opened the gate before awaiting the canceled write; the busy-session abort must not unlock sending on ENOSPC.
    assertRecoveryAuthorities(h, txId, []);
    await h.writer.flush();
    const blocked = await readGuard(h.writer);
    assert.equal(blocked.gateBlocked, true, "persisted guard reflects the still-closed gate after the failed soft-abort write");
    assert.deepEqual(blocked.allowedAgentIds, [], "pre-commit soft-switch abort carries no allow-list");
    assert.equal(blocked.active, true);
    assert.equal(blocked.phase, "recovery");
    assert.equal(blocked.txId, txId);
    assert.equal(blocked.lastSwitch, undefined, "a soft-switch abort never emits a success fact");
  } finally {
    h.engine.dispose();
    await h.writer.flush().catch(() => undefined);
    await h.writer.dispose().catch(() => undefined);
    await cleanupTempDir(dir);
  }
});
