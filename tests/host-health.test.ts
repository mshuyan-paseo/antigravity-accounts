import assert from "node:assert/strict";
import test from "node:test";
import { HOST_DEGRADED_CYCLES, HostHealth } from "../server/host-health.ts";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore } from "../server/quota-store.ts";

test("host enters degraded only after N consecutive all-temporary cycles; success recovers", () => {
  let now = 1_000_000;
  const health = new HostHealth(() => now);
  const allTemporary = { participants: 3, temporary: 3, successes: 0 };
  assert.equal(HOST_DEGRADED_CYCLES, 3);
  health.recordCycle(allTemporary);
  health.recordCycle(allTemporary);
  assert.equal(health.degraded, false);
  now += 60_000;
  health.recordCycle(allTemporary);
  assert.equal(health.degraded, true);
  assert.equal(health.view().since, now);
  assert.equal(health.view().consecutiveTemporaryCycles, 3);
  // Recovery is success-only: inconclusive cycles keep the degraded state.
  health.recordCycle({ participants: 0, temporary: 0, successes: 0 });
  health.recordCycle({ participants: 2, temporary: 1, successes: 0 });
  assert.equal(health.degraded, true);
  health.recordSuccess();
  assert.equal(health.degraded, false);
  assert.equal(health.view().since, null);
  assert.equal(health.view().consecutiveTemporaryCycles, 0);
});

test("a non-temporary cycle breaks the entry streak before degradation", () => {
  const health = new HostHealth(() => 1_000_000);
  const allTemporary = { participants: 2, temporary: 2, successes: 0 };
  health.recordCycle(allTemporary);
  health.recordCycle(allTemporary);
  health.recordCycle({ participants: 2, temporary: 1, successes: 0 });
  health.recordCycle(allTemporary);
  health.recordCycle(allTemporary);
  assert.equal(health.degraded, false, "streak restarted after the mixed cycle");
  health.recordCycle(allTemporary);
  assert.equal(health.degraded, true);
});

test("a success inside a cycle recovers the host immediately", () => {
  const health = new HostHealth(() => 1_000_000);
  const allTemporary = { participants: 2, temporary: 2, successes: 0 };
  health.recordCycle(allTemporary);
  health.recordCycle(allTemporary);
  health.recordCycle(allTemporary);
  assert.equal(health.degraded, true);
  health.recordCycle({ participants: 3, temporary: 2, successes: 1 });
  assert.equal(health.degraded, false);
});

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
const accounts = (ids: string[]): BackendAccount[] => ids.map((id) => ({
  id, email: `${id}@example.test`, name: null, disabled: false, quota: null,
}));

function harness(ids: string[], failing: () => boolean) {
  let now = 1_000_000;
  const calls: string[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(ids); },
    async fetchQuota(id) {
      calls.push(id);
      if (failing()) throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
      return quota;
    },
  }, { now: () => now, sleep: async () => {} });
  return { store, calls, advance: (ms: number) => { now += ms; } };
}

/** Drive three all-failing scheduled cycles (backoff windows respected) into host-degraded. */
async function degrade(h: ReturnType<typeof harness>, ids: string[]) {
  await h.store.syncAccounts();
  await h.store.refreshAll("scheduled");
  h.advance(60_001);
  await h.store.refreshAll("scheduled");
  h.advance(120_001);
  await h.store.refreshAll("scheduled");
  assert.equal(h.store.hostHealth().degraded, true, "three all-temporary cycles must enter host-degraded");
  for (const id of ids) {
    assert.equal(h.store.getUnavailability(id), undefined, "host degradation never locks accounts");
  }
}

test("P1-B: persistent all-account 5xx enters host-degraded; scheduled rounds probe one rotating account", async () => {
  const h = harness(["a", "b", "c"], () => true);
  await degrade(h, ["a", "b", "c"]);
  // Degraded cycle: exactly one read (no in-round recovery pass), the rest deferred.
  h.calls.length = 0;
  h.advance(240_001);
  await h.store.refreshAll("scheduled");
  assert.equal(h.calls.length, 1, "degraded scheduled cycle must probe exactly one account");
  const firstProbe = h.calls[0];
  const rows = h.store.refreshView()?.accounts ?? [];
  assert.equal(rows.filter((r) => r.status === "skipped" && r.reason === "host-degraded").length, 2);
  // Next cycle rotates to a different account.
  h.calls.length = 0;
  h.advance(480_001);
  await h.store.refreshAll("scheduled");
  assert.equal(h.calls.length, 1);
  assert.notEqual(h.calls[0], firstProbe, "probe target rotates across cycles");
  for (const id of ["a", "b", "c"]) {
    assert.equal(h.store.getUnavailability(id), undefined);
  }
});

test("P1-B: any successful read recovers the host and full fan-out resumes next cycle", async () => {
  let failing = true;
  const h = harness(["a", "b"], () => failing);
  await degrade(h, ["a", "b"]);
  // A direct (non-scheduled) successful read recovers immediately.
  failing = false;
  await h.store.fetchAccountQuota("b", 5_000, { retries: 0 });
  assert.equal(h.store.hostHealth().degraded, false);
  h.calls.length = 0;
  h.advance(240_001); // let the remaining scheduled backoff expire too
  await h.store.refreshAll("scheduled");
  assert.equal(h.calls.length, 2, "healthy scheduled rounds read every account again");
});

test("P1-B: a degraded scheduled cycle still recovers when its single probe succeeds", async () => {
  let failing = true;
  const h = harness(["a", "b"], () => failing);
  await degrade(h, ["a", "b"]);
  failing = false;
  h.calls.length = 0;
  h.advance(240_001);
  await h.store.refreshAll("scheduled");
  assert.equal(h.calls.length, 1, "the recovery cycle itself stays reduced to one probe");
  assert.equal(h.store.hostHealth().degraded, false);
});

test("P1-B: manual refresh keeps full fan-out while degraded (explicit user diagnostics)", async () => {
  const h = harness(["a", "b"], () => true);
  await degrade(h, ["a", "b"]);
  h.calls.length = 0;
  await h.store.refreshAll("manual");
  assert.equal(h.calls.length, 4, "manual rounds read all accounts (initial + recovery pass)");
  assert.equal(h.store.hostHealth().degraded, true);
});

test("P1-B: backoff-skipped accounts keep counting as temporary participants", async () => {
  const h = harness(["a"], () => true);
  await h.store.syncAccounts();
  await h.store.refreshAll("scheduled"); // cycle 1: initial read (the in-round recovery pass is backoff-skipped)
  assert.equal(h.calls.length, 1);
  h.advance(1_000);
  await h.store.refreshAll("scheduled"); // cycle 2: inside backoff -> skipped, still temporary evidence
  assert.equal(h.calls.length, 1, "no new reads inside the backoff window");
  h.advance(1_000);
  await h.store.refreshAll("scheduled"); // cycle 3: skipped again -> third consecutive temporary cycle
  assert.equal(h.store.hostHealth().degraded, true);
  assert.equal(h.calls.length, 1);
});

test("P1-B: real account locks do not participate; remaining accounts still aggregate", async () => {
  let now = 1_000_000;
  const calls: string[] = [];
  const store = new QuotaStore({
    async listAccounts() {
      return [
        { ...accounts(["locked"])[0]!, banned: true },
        ...accounts(["b", "c"]),
      ];
    },
    async fetchQuota(id) {
      calls.push(id);
      throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
    },
  }, { now: () => now, sleep: async () => {} });
  await store.syncAccounts();
  assert.equal(store.getUnavailability("locked")?.kind, "banned");
  for (let cycle = 0; cycle < 3; cycle++) {
    await store.refreshAll("scheduled");
    now += 60_001 * (cycle + 1);
  }
  assert.equal(store.hostHealth().degraded, true);
  assert.equal(store.getUnavailability("locked")?.kind, "banned", "the real lock is untouched");
  assert.ok(calls.every((id) => id !== "locked"), "locked accounts are never read");
});
