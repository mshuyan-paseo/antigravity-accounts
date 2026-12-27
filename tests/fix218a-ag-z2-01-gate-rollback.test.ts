/**
 * Dispatch 218-A / AG-Z2-01 + dispatch 220-A / AG-Z2-01-R1 regression: when startSwitch's FIRST
 * transaction write fails, the real RuntimeBroker must be rolled back to its pre-call gate +
 * allowedAgentIds state, the reservation must be released, and the REAL cross-plugin switch guard
 * (deriveSwitchGuardState -> SwitchGuardWriter on disk) must reflect the final released state:
 * active:false, phase:"idle", gateBlocked:false. Counting refreshes is not enough: the first
 * rollback refresh used to run while the reservation was still held, so it wrote a stale
 * active:true / phase:"switching" guard that survived until the next 30s tick.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentDetail, ManagedSessionSummary, TimelineTail } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import { RuntimeBroker, type BridgeSnapshot } from "../server/runtime-broker.ts";
import type { PluginState } from "../server/state.ts";
import { SwitchGuardWriter, deriveSwitchGuardState, type SwitchGuardFile } from "../server/switch-guard.ts";
import { SwitchPublisher } from "../server/switch-publisher.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";

const NOW = Date.UTC(2026, 11, 24, 6, 0, 0);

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

// In-memory StateStore double whose update() rejects on demand (ENOSPC / EPERM / corrupt ledger).
function makeFakeState(initial: PluginState = emptyState()) {
  let data = structuredClone(initial);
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

function readGuard(writer: SwitchGuardWriter): SwitchGuardFile {
  return JSON.parse(readFileSync(writer.filePath, "utf8")) as SwitchGuardFile;
}

// Mirrors the production index.server.ts wiring: one setGate dependency drives the real broker
// and the guard refresh, onChanged refreshes the guard on engine transitions, and the guard is
// persisted through the REAL SwitchGuardWriter + deriveSwitchGuardState.
function makeHarness(t: TestContext, options: { initialState?: PluginState; currentEmail?: string; publishInitial?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ag-220a-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = makeFakeState(options.initialState);
  const broker = new RuntimeBroker(join(dir, "unused-broker"));
  const writer = new SwitchGuardWriter(dir, { epoch: "epoch-220a", pid: 4242, now: () => NOW });
  let guardUpdates = 0;
  const accounts = [
    { id: "acct-a", email: "acct-a@example.test", needsAuth: false },
    { id: "acct-b", email: "acct-b@example.test", needsAuth: false },
  ];
  let engine!: SwitchEngine;
  const publisher = new SwitchPublisher({
    readCommitted: () => state.current.transaction,
    applyGate: (gate) => { broker.setGate(gate.blocked, { allowAgentIds: gate.allowAgentIds }); },
    writer: { update: (guard) => { guardUpdates += 1; writer.update(guard); }, recordSuccessfulSwitch: (id, at) => { writer.recordSuccessfulSwitch(id, at); } },
    readDisplay: () => ({
      resuming: engine?.isResuming ?? false,
      pendingResumeAgentIds: engine?.pendingResumeAgentIds ?? [],
      quotaWaiting: false,
      suppressIdlePendingResumes: false,
    }),
    resolveAccountIdByEmail: (email) => accounts.find((a) => a.email === (email ?? "").toLowerCase())?.id,
    now: () => NOW,
  });
  const deps = {
    state: state as unknown as TransactionDeps["state"],
    now: () => NOW,
    sleep: async () => {},
    readCurrentEmail: async () => options.currentEmail ?? "acct-a@example.test",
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
    getAccountByEmail: (email: string | null | undefined) => accounts.find((a) => a.email === (email ?? "").toLowerCase()),
    fetchFreshQuota: async (id: string) => quota(id),
    getCachedQuota: (id: string) => quota(id),
    onChanged: () => { publisher.republish(); },
    onCredentialTrust: (credential) => { publisher.setStartupCredential(credential); },
  } as TransactionDeps;
  engine = new SwitchEngine(deps);
  function refreshGuard(): void {
    publisher.republish();
  }
  // Publish the initial idle authority through the same real writer, as production does.
  if (options.publishInitial !== false) refreshGuard();
  return { state, broker, engine, writer, dir, guardUpdates: () => guardUpdates };
}

test("AG-Z2-01-R1: first startSwitch ledger write failure persists an idle released guard (real derive + writer) and can retry immediately", async (t) => {
  const h = makeHarness(t);
  await h.writer.flush();
  assert.equal(h.broker.isBlocked(), false, "precondition: gate starts open");
  assert.equal(readGuard(h.writer).active, false, "precondition: guard starts idle");

  // 229-3 第一类入口重试：持续 ENOSPC 到 3s 预算耗尽才失败。
  h.state.failNextUpdates(100);
  await assert.rejects(
    h.engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false }),
    /账本|ENOSPC/,
    "the ledger write failure must still be reported to the caller",
  );
  assert.equal(h.broker.isBlocked(), false, "AG-Z2-01: broker gate must be rolled back after the failed first write");
  assert.deepEqual(h.broker.allowedAgentIds(), [], "an open gate carries no allow-list residue");
  assert.equal(h.engine.inFlight, false, "reservation must still be released");
  assert.equal(h.state.current.transaction, null, "memory ledger never accepted the transaction");
  assert.ok(h.state.updateCount >= 4, "first-class entry retried with backoff until the 3s budget was exhausted");

  // Let the real writer's serialized lane drain WITHOUT waiting for any tick or heartbeat.
  await h.writer.flush();
  const persisted = readGuard(h.writer);
  assert.equal(persisted.active, false, "final persisted guard must not stay active after the failure");
  assert.equal(persisted.phase, "idle", "final persisted guard phase must be idle");
  assert.equal(persisted.gateBlocked, false, "final persisted guard gateBlocked must be false");
  assert.deepEqual(persisted.allowedAgentIds, [], "final guard carries no allow-list residue");
  assert.equal(persisted.txId, null, "final guard has no stale transaction id");
  // The file content must equal a fresh derivation from the REAL final authorities.
  assert.deepEqual(
    {
      active: persisted.active,
      phase: persisted.phase,
      gateBlocked: persisted.gateBlocked,
      allowedAgentIds: persisted.allowedAgentIds,
      pendingResumeAgentIds: persisted.pendingResumeAgentIds,
      txId: persisted.txId,
      quotaWaiting: Boolean(persisted.quotaWaiting),
    },
    deriveSwitchGuardState({
      txPhase: h.engine.transaction?.phase,
      txId: h.engine.transaction?.id ?? null,
      gateBlocked: h.broker.isBlocked(),
      allowedAgentIds: h.broker.allowedAgentIds(),
      isResuming: h.engine.isResuming,
      pendingResumeAgentIds: h.engine.pendingResumeAgentIds,
      quotaWaiting: false,
      suppressIdlePendingResumes: false,
    }),
    "persisted guard equals deriveSwitchGuardState over the final released broker/engine state",
  );

  // The engine is not wedged: a retry immediately after the failure (no tick awaited) is accepted
  // and closes the gate on purpose.
  h.state.failNextUpdates(0);
  const retry = h.engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
  await retry;
  assert.equal(h.broker.isBlocked(), true, "a successfully persisted switch still closes the gate");
  const persistedTx = (h.state.current as unknown as { transaction: { phase?: string } | null }).transaction;
  assert.equal(persistedTx?.phase, "draining");
  assert.ok(h.state.updateCount >= 2, "retry actually wrote the ledger instead of being rejected as busy");
  const deadline = Date.now() + 2_000;
  while (h.engine.inFlight && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  h.engine.dispose();
  // Drain the real SwitchGuardWriter lane before the test-owned temp dir is removed in t.after;
  // otherwise a queued async mkdir/write can recreate the fixture dir after cleanup (220-A residue).
  await h.writer.flush();
});

test("AG-Z2-01: rollback restores a pre-existing closed gate and its allowedAgentIds snapshot", async (t) => {
  const h = makeHarness(t);
  h.broker.setGate(true, { allowAgentIds: ["agent-keep"] });
  assert.equal(h.broker.isBlocked(), true);
  assert.deepEqual(h.broker.allowedAgentIds(), ["agent-keep"]);
  h.state.failNextUpdates(100);
  await assert.rejects(
    h.engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false }),
    /账本|ENOSPC/,
  );
  assert.equal(h.broker.isBlocked(), true, "a previously closed gate must stay closed after rollback");
  assert.deepEqual(h.broker.allowedAgentIds(), ["agent-keep"], "rollback must restore the exact allowedAgentIds snapshot");
  assert.equal(h.engine.inFlight, false);
  await h.writer.flush();
  const persisted = readGuard(h.writer);
  // 229-3：守卫只从已提交账本投影，不再读取/推导 broker 当前闸门；失败的第一类提交从不发布 active/recovery，
  // 因此上一次已提交 idle 快照保持原样，不会留下过期 switching 残留。外部未经 publisher 的 broker.setGate 不属于账本权威。
  assert.equal(persisted.active, false, "failed entry never publishes an active guard");
  assert.equal(persisted.gateBlocked, false);
  assert.equal(persisted.phase, "idle", "no stale switching/recovery guard from a failed first write");
  assert.deepEqual(persisted.allowedAgentIds, []);
});

test("AG-Z2-01-R1 sweep: every reservation-only exit refreshes the guard after release", async (t) => {
  // (a) A validation failure in retryRecovery releases the reservation without touching the gate;
  // the released state must still be published as idle through the real writer.
  const h = makeHarness(t, { publishInitial: false });
  await h.engine.initialize();
  await assert.rejects(h.engine.retryRecovery(), /没有需要恢复/);
  await h.writer.flush();
  assert.equal(existsSync(h.writer.filePath), true, "releasing the reservation publishes a guard snapshot");
  const idle = readGuard(h.writer);
  assert.equal(idle.active, false);
  assert.equal(idle.phase, "idle");
  assert.equal(idle.gateBlocked, false);

  // (b) markSessionReloaded mutates a ready transaction, notifies while the reservation is still
  // held, then releases it. The final persisted guard must be idle, not a stale switching state.
  const readyState = emptyState();
  readyState.transaction = {
    id: "tx-ready-220a",
    accountId: "acct-b",
    targetEmail: "acct-b@example.test",
    priorEmail: "acct-a@example.test",
    excludedAccountIds: [],
    attemptCount: 1,
    reloadFailureRounds: 0,
    partialRecoveryRounds: 0,
    auto: false,
    allowInterrupt: true,
    phase: "ready",
    detail: "settled",
    ids: ["agent-1"],
    interruptedIds: [],
    originalNativeIds: {},
    outcomes: { "agent-1": { email: "acct-a@example.test", verified: false, skipped: true, reason: "skipped-by-user" } },
    startedAt: NOW - 1_000,
    completedAt: NOW - 500,
  } as unknown as PluginState["transaction"];
  const m = makeHarness(t, { initialState: readyState, currentEmail: "acct-b@example.test" });
  await m.writer.flush();
  await m.engine.markSessionReloaded("agent-1", "acct-b@example.test");
  assert.equal(m.state.current.transaction?.outcomes["agent-1"]?.verified, true, "ready outcome was updated");
  await m.writer.flush();
  const after = readGuard(m.writer);
  assert.equal(after.active, false, "guard after markSessionReloaded release is inactive");
  assert.equal(after.phase, "idle", "guard after markSessionReloaded release is idle");
  assert.equal(after.gateBlocked, false);
});
