import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore } from "../server/quota-store.ts";
import { StateStore } from "../server/state.ts";
import { SwitchEngine } from "../server/transaction.ts";

const quota: BackendQuota = {
  lastUpdated: null, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [
      { id: "b", window: "5h", remainingFraction: 0.6, resetTime: "" },
      { id: "w", window: "weekly", remainingFraction: 0.8, resetTime: "" },
    ],
  }],
};
const accountList: BackendAccount[] = [
  { id: "a", email: "a@example.test", name: null, disabled: false, quota: null },
];

test("P2-A: respectReadBackoff skips verification reads inside the shared failure backoff", async () => {
  let now = 1_000_000;
  let calls = 0;
  let failing = true;
  const store = new QuotaStore({
    async listAccounts() { return accountList; },
    async fetchQuota() {
      calls++;
      if (failing) throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
      return quota;
    },
  }, { now: () => now, sleep: async () => {} });
  await store.syncAccounts();

  // fix-r4 review B1: retries are store-owned (SHARED_READ_RETRIES=2 → 3 attempts per failing read).
  // The caller's `retries: 0` now only sizes its own wait cap, not the shared read's retry count.
  await assert.rejects(store.fetchAccountQuota("a", 5_000, { retries: 0 }));
  assert.equal(calls, 3);
  assert.equal(store.readFailure("a")?.nextRetryAt, now + 15_000);

  // Inside the window: a verification read must not hit the backend, must not extend the
  // backoff and must surface as a temporary failure so callers keep their cached verdict.
  now += 5_000;
  await assert.rejects(
    store.fetchAccountQuota("a", 5_000, { retries: 2, respectReadBackoff: true }),
    (e: BackendError) => e.code === "UNAVAILABLE" && e.temporary && e.unavailability === undefined,
  );
  assert.equal(calls, 3, "no backend read inside the backoff window");
  assert.equal(store.readFailure("a")?.streak, 1, "a skipped verification is not a new observation");
  assert.equal(store.readFailure("a")?.nextRetryAt, 1_015_000);

  // After the window the verification read runs again and success clears the state.
  now += 10_001;
  failing = false;
  await store.fetchAccountQuota("a", 5_000, { retries: 0, respectReadBackoff: true });
  assert.equal(calls, 4);
  assert.equal(store.readFailure("a"), undefined);
});

test("P2-A: quota-notice reconciliation cannot amplify into per-tick retry bursts during an outage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-verify-backoff-"));
  let now = Date.UTC(2026, 11, 10, 4, 0, 0);
  let calls = 0;
  const store = new QuotaStore({
    async listAccounts() { return accountList; },
    async fetchQuota() {
      calls++;
      throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
    },
  }, { now: () => now, sleep: async () => {} });
  await store.syncAccounts();

  const state = new StateStore(dir, { now: () => now });
  await state.load();
  await state.update((draft) => {
    draft.pendingResumes.push({
      agentId: "agent-1", turnId: "turn-1", origin: "quota-notice",
      nativeIds: ["native-1"], failedEmail: "a@example.test", modelId: "gemini-3-pro",
      timelineSeqEnd: 10, createdAt: now, confirmed: false, dispatchState: "pending",
      messageId: "msg-1",
    });
  });

  const unused = (): never => { throw new Error("unexpected dependency call"); };
  const engine = new SwitchEngine({
    state,
    now: () => now,
    sleep: async () => {},
    readCurrentEmail: async () => "a@example.test",
    writeAccountCredential: unused,
    listAgyPids: async () => [],
    isManagedLaunch: async () => true,
    bridges: () => [],
    setGate: () => {},
    closeBridges: async () => [],
    listSessions: async () => [],
    fetchAgent: async () => null,
    fetchTailTimeline: async () => ({
      agent: { id: "agent-1", provider: "antigravity", status: "idle", model: "gemini-3-pro", archivedAt: null },
      entries: [],
    }),
    cancelAgent: unused,
    reloadAgent: unused,
    sendResumeMessage: unused,
    getAccountByEmail: (email) =>
      email?.toLowerCase() === "a@example.test" ? { id: "a", email: "a@example.test", needsAuth: false } : undefined,
    // The production wiring (index.server.ts): verification shares the read-failure backoff.
    fetchFreshQuota: (id) => store.fetchAccountQuota(id, 45_000, { respectReadBackoff: true }),
    getCachedQuota: (id) => store.getQuota(id),
  });
  try {
    // Five ticks inside the first 15s backoff window: only the first tick may read
    // (one bounded 3-attempt burst). Before the fix every tick issued a fresh burst.
    for (let tick = 0; tick < 5; tick++) {
      await engine.reconcileQuotaNotices("a@example.test");
      now += 1_000;
    }
    assert.equal(calls, 3, "verification reads must respect the shared backoff, not re-read every tick");
    assert.equal(state.current.pendingResumes.length, 1, "the unconfirmed notice is kept during backoff");
    assert.equal(state.current.pendingResumes[0]?.confirmed, false);

    // After the window expires exactly one more bounded burst runs, then backoff again.
    now += 15_000;
    await engine.reconcileQuotaNotices("a@example.test");
    assert.equal(calls, 6);
    now += 1_000;
    await engine.reconcileQuotaNotices("a@example.test");
    assert.equal(calls, 6, "the second window is gated again");
    assert.equal(state.current.pendingResumes.length, 1);
  } finally {
    engine.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
