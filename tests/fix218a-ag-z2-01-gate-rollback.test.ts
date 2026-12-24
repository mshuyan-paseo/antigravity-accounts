/**
 * Dispatch 218-A / AG-Z2-01 regression: when startSwitch's FIRST transaction write fails,
 * the reservation is released, but the synchronous setGate(true) that ran before the write
 * used to leak forever. The real RuntimeBroker (as wired in index.server.ts) must be rolled
 * back to its pre-call gate + allowedAgentIds state, and the switch guard must be refreshed.
 */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentDetail, ManagedSessionSummary, TimelineTail } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import { RuntimeBroker, type BridgeSnapshot } from "../server/runtime-broker.ts";
import type { PluginState } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";

const NOW = Date.UTC(2026, 11, 24, 6, 0, 0);

function emptyState(): PluginState {
  return {
    version: 2,
    autoSwitchEnabled: false,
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
function makeFakeState() {
  let data = emptyState();
  let failRemaining = 0;
  let updates = 0;
  return {
    get current() { return data; },
    async load() { return data; },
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

// Mirrors the production index.server.ts wiring: one setGate dependency drives the real broker
// AND refreshes the cross-plugin switch guard. getGate exposes the broker's live gate state so
// the engine can record the pre-call blocked/allowed snapshot before it closes the gate.
function makeHarness() {
  const state = makeFakeState();
  const broker = new RuntimeBroker(join(tmpdir(), "ag-218a-unused-broker"));
  let guardRefreshes = 0;
  const accounts = [
    { id: "acct-a", email: "acct-a@example.test", needsAuth: false },
    { id: "acct-b", email: "acct-b@example.test", needsAuth: false },
  ];
  const deps: TransactionDeps = {
    state: state as unknown as TransactionDeps["state"],
    now: () => NOW,
    sleep: async () => {},
    readCurrentEmail: async () => "acct-a@example.test",
    writeAccountCredential: async () => {},
    listAgyPids: async () => [],
    isManagedLaunch: async () => true,
    bridges: () => [] as BridgeSnapshot[],
    setGate: (blocked, options) => {
      broker.setGate(blocked, options);
      guardRefreshes += 1;
    },
    getGate: () => ({ blocked: broker.isBlocked(), allowAgentIds: broker.allowedAgentIds() }),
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
  } as TransactionDeps;
  const engine = new SwitchEngine(deps);
  return { state, broker, engine, guardRefreshes: () => guardRefreshes };
}

test("AG-Z2-01: first startSwitch ledger write failure rolls the broker gate open and refreshes the guard", async () => {
  const h = makeHarness();
  assert.equal(h.broker.isBlocked(), false, "precondition: gate starts open");
  h.state.failNextUpdates(1);
  await assert.rejects(
    h.engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false }),
    /账本/,
    "the ledger write failure must still be reported to the caller",
  );
  assert.equal(h.broker.isBlocked(), false, "AG-Z2-01: broker gate must be rolled back after the failed first write");
  assert.deepEqual(h.broker.allowedAgentIds(), [], "an open gate carries no allow-list residue");
  assert.equal(h.engine.inFlight, false, "reservation must still be released");
  assert.equal(h.state.current.transaction, null, "memory ledger never accepted the transaction");
  assert.equal(h.state.updateCount, 1, "only the rejected write was attempted");
  assert.equal(h.guardRefreshes(), 2, "guard refreshed once when closing the gate and once when rolling it back");

  // The engine is not wedged: a retry after the disk recovers is accepted and closes the gate on purpose.
  await h.engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
  assert.equal(h.broker.isBlocked(), true, "a successfully persisted switch still closes the gate");
  const persistedTx = (h.state.current as unknown as { transaction: { phase?: string } | null }).transaction;
  assert.equal(persistedTx?.phase, "draining");
  const deadline = Date.now() + 2_000;
  while (h.engine.inFlight && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  h.engine.dispose();
});

test("AG-Z2-01: rollback restores a pre-existing closed gate and its allowedAgentIds snapshot", async () => {
  const h = makeHarness();
  h.broker.setGate(true, { allowAgentIds: ["agent-keep"] });
  assert.equal(h.broker.isBlocked(), true);
  assert.deepEqual(h.broker.allowedAgentIds(), ["agent-keep"]);
  h.state.failNextUpdates(1);
  await assert.rejects(
    h.engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false }),
    /账本/,
  );
  assert.equal(h.broker.isBlocked(), true, "a previously closed gate must stay closed after rollback");
  assert.deepEqual(h.broker.allowedAgentIds(), ["agent-keep"], "rollback must restore the exact allowedAgentIds snapshot");
  assert.equal(h.engine.inFlight, false);
  assert.equal(h.guardRefreshes(), 2, "guard refreshed on close and on rollback");
});
