// G3-01 / G3-02 regressions (dispatch 51-C).
// G3-01: a state-write failure inside a switch job must NOT escape as an unhandledRejection
//        (the void #startJob entry used to let the job rejection crash the plugin worker);
//        the transaction must fall to a recoverable state and the engine stay usable.
// G3-02: processResumes must keep a strict single-run serialization even when several callers
//        await the same in-flight round (the old `if` check let two waiters create overlapping runs).
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentDetail, ManagedSessionSummary, TimelineTail } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import type { BridgeSnapshot } from "../server/runtime-broker.ts";
import type { PluginState } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";

const NOW = Date.UTC(2026, 10, 26, 6, 0, 0);

function emptyState(): PluginState {
  return {
    version: 2,
    autoSwitchEnabled: false,
    coldIdleReclaimEnabled: true,
    kCalibration: {},
    lastRealAgTurnEndAt: null,
    lastManualSwitchAt: null,
    failureBackoff: {},
    autoContinue: { enabled: true, maxPerTurn: 3, breakerMax: 6 },
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    pendingResumes: [],
    sentKeys: [],
    transaction: null,
    recentElections: [],
  } as PluginState;
}

// In-memory StateStore double whose update() can be made to reject on demand, mirroring the real
// fail-closed write path (corrupt ledger / ENOSPC / Windows rename EPERM).
function makeFakeState() {
  let data = emptyState();
  let failRemaining = 0;
  let updates = 0;
  return {
    get current() { return data; },
    async load() { return data; },
    get isAvailable() { return true; },
    get loadNotice() { return null; },
    setRecoveryHandler() {},
    async commitTransaction<T>(req: { id: string | null; from: readonly string[]; apply: (draft: PluginState, current: PluginState["transaction"]) => T }) {
      updates += 1;
      if (failRemaining > 0) {
        failRemaining -= 1;
        return { ok: false as const, reason: "io" as const, error: new Error("无法写入插件状态账本 state.json") };
      }
      const cloned = structuredClone(data);
      const current = cloned.transaction;
      const source = current ? current.phase : "none";
      if ((req.id !== null && current?.id !== req.id) || !req.from.includes(source)) return { ok: false as const, reason: "conflict" as const };
      const value = req.apply(cloned, current);
      data = cloned;
      return { ok: true as const, tx: data.transaction, value };
    },
    async update<T>(mutator: (draft: PluginState) => { next: PluginState; result: T } | void): Promise<T | undefined> {
      updates += 1;
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw new Error("无法读取插件状态账本 state.json");
      }
      const cloned = structuredClone(data);
      const outcome = mutator(cloned);
      data = outcome ? outcome.next : cloned;
      return outcome ? outcome.result : undefined;
    },
    failNextUpdates(n: number) { failRemaining = n; },
    get updateCount() { return updates; },
  };
}

const quota = (id: string): NormalizedAccountQuota => ({
  fetchedAt: NOW, tier: "PRO", isPro: true, forbidden: false, restricted: false,
  modelNames: new Set(),
  groups: [{
    groupId: "gemini", name: "Gemini Models",
    w5h: { remaining: 0.5, resetAt: NOW + 3_600_000, observedAt: NOW },
    weekly: { remaining: 0.5, resetAt: NOW + 86_400_000, observedAt: NOW },
  }],
});

function makeDeps(state: ReturnType<typeof makeFakeState>, overrides: Partial<TransactionDeps> = {}): TransactionDeps {
  const accounts = [
    { id: "acct-a", email: "acct-a@example.test", needsAuth: false },
    { id: "acct-b", email: "acct-b@example.test", needsAuth: false },
  ];
  const base: TransactionDeps = {
    state: state as unknown as TransactionDeps["state"],
    now: () => NOW,
    sleep: async () => { await new Promise<void>((resolve) => setImmediate(resolve)); },
    readCurrentEmail: async () => "acct-a@example.test",
    writeAccountCredential: async () => {},
    listAgyPids: async () => [],
    isManagedLaunch: async () => true,
    bridges: () => [] as BridgeSnapshot[],
    closeBridges: async () => [],
    listSessions: async () => [] as ManagedSessionSummary[],
    fetchAgent: async () => null as AgentDetail | null,
    fetchTailTimeline: async () => ({ agent: null, entries: [] }) as unknown as TimelineTail,
    cancelAgent: async () => {},
    reloadAgent: async () => {},
    sendResumeMessage: async () => {},
    getAccountByEmail: (email) => accounts.find((a) => a.email === (email ?? "").toLowerCase()),
    fetchFreshQuota: async (id) => quota(id),
    getCachedQuota: (id) => quota(id),
    onChanged: () => {},
  };
  return { ...base, ...overrides };
}

// Nobody awaits the job in the manual-switch path (control "switch" only awaits startSwitch, which
// returns right after the initial saveTx). Poll for settlement WITHOUT attaching a handler to the
// job, so an escaping rejection surfaces as a real unhandledRejection exactly like production.
async function waitForSettled(engine: SwitchEngine, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (engine.inFlight && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 40));
}

test("G3-01: a state-write failure inside the switch job never escapes as unhandledRejection and falls to recovery", async () => {
  const state = makeFakeState();
  // listAgyPids -> null drives #runSwitch into handleNonTargetFailure, whose #saveTx is the first
  // state write INSIDE the job. The initial startSwitch saveTx (update #1) succeeds; every later
  // update rejects, so both the job write and the recovery persist fail (in-memory recovery path).
  const engine = new SwitchEngine(makeDeps(state, {
    listAgyPids: async (): Promise<number[]> => { throw new Error("pid check unavailable"); },
  }));
  const unhandled: unknown[] = [];
  const handler = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", handler);
  try {
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    state.failNextUpdates(1000);
    // 229-3：磁盘持续失败时第三类 recovery 提交持续重试并保持“正在重试”提示，不丢事务/不崩溃。
    const deadline = Date.now() + 3000;
    while (engine.persistenceNotice?.kind !== "retrying" && Date.now() < deadline) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(engine.persistenceNotice?.kind, "retrying");
    state.failNextUpdates(0);
    await waitForSettled(engine);
    assert.equal(unhandled.length, 0, `switch job must not leak an unhandledRejection: ${unhandled.map(String).join("; ")}`);
    assert.equal(engine.transaction?.phase, "recovery", "transaction must fall to a recoverable state");
    assert.equal(engine.inFlight, false, "engine must be usable again after the job settles");
  } finally {
    process.off("unhandledRejection", handler);
  }
});

test("G3-01: when the recovery persist succeeds the recoverable transaction is durably saved", async () => {
  const state = makeFakeState();
  const engine = new SwitchEngine(makeDeps(state, {
    listAgyPids: async (): Promise<number[]> => { throw new Error("pid check unavailable"); },
  }));
  const unhandled: unknown[] = [];
  const handler = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", handler);
  try {
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    // 持续失败到第三类 recovery 重试，再恢复磁盘：同一 req 重试成功并持久化 recovery。
    state.failNextUpdates(1000);
    const deadline = Date.now() + 3000;
    while (engine.persistenceNotice?.kind !== "retrying" && Date.now() < deadline) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.equal(engine.persistenceNotice?.kind, "retrying");
    state.failNextUpdates(0);
    await waitForSettled(engine);
    assert.equal(unhandled.length, 0);
    assert.equal(engine.transaction?.phase, "recovery");
    assert.equal(state.current.transaction?.phase, "recovery", "recovery must be persisted when the write recovers");
  } finally {
    process.off("unhandledRejection", handler);
  }
});

test("G3-02: concurrent processResumes waiters never overlap rounds and dispatch a resume exactly once", async () => {
  const state = makeFakeState();
  // One confirmed gate-blocked resume; the agent is busy during round A (left pending) then idle.
  state.current.pendingResumes.push({
    agentId: "agent-1", turnId: "gate:b1", origin: "gate-blocked", nativeIds: [],
    timelineSeqEnd: 0, createdAt: NOW, confirmed: true, dispatchState: "pending",
    messageId: "mid-1", text: "hello", gateSeq: 1,
  } as PluginState["pendingResumes"][number]);

  let agentBusy = true;
  const roundWindows: Array<{ start: number; end: number }> = [];
  let sendCalls = 0;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const freshQuota = (): NormalizedAccountQuota => ({
    fetchedAt: Date.now(), tier: "PRO", isPro: true, forbidden: false, restricted: false,
    modelNames: new Set(),
    groups: [{
      groupId: "gemini", name: "Gemini Models",
      w5h: { remaining: 0.5, resetAt: Date.now() + 3_600_000, observedAt: Date.now() },
      weekly: { remaining: 0.5, resetAt: Date.now() + 86_400_000, observedAt: Date.now() },
    }],
  });
  const engine = new SwitchEngine(makeDeps(state, {
    now: () => Date.now(),
    sleep: async () => {},
    getCachedQuota: () => freshQuota(),
    fetchFreshQuota: async () => freshQuota(),
    bridges: () => [{
      agentId: "agent-1", bridgePid: 1, childPid: 2, email: "acct-a@example.test",
      busy: false, ready: true, starting: false, sessionIds: [],
    }] as BridgeSnapshot[],
    fetchTailTimeline: async () => {
      // Slow recheck widens the window where two overlapping runs could both dispatch.
      await sleep(25);
      return {
        agent: {
          id: "agent-1", provider: "antigravity", status: agentBusy ? "running" : "idle",
          model: "gemini-4-neon", archivedAt: null, activeTurn: agentBusy ? { turnId: "t" } : null,
        },
        entries: [],
      } as unknown as TimelineTail;
    },
    sendResumeMessage: async () => { sendCalls += 1; await sleep(20); },
    blockedPromptSpool: {
      read: async () => { const start = Date.now(); await sleep(15); roundWindows.push({ start, end: Date.now() }); return []; },
      ack: async () => {},
    },
  }));

  const pA = engine.processResumes();
  await sleep(5);
  const pB = engine.processResumes();
  const pC = engine.processResumes();
  await pA;
  agentBusy = false;
  await Promise.all([pB, pC]);
  await sleep(30);

  const overlap = roundWindows.some((a, i) =>
    roundWindows.some((b, j) => i < j && a.start < b.end && b.start < a.end));
  assert.equal(overlap, false, "processResumes rounds must never overlap (strict single-run serialization)");
  assert.equal(sendCalls, 1, "a confirmed resume must be dispatched exactly once across concurrent waiters");
});
