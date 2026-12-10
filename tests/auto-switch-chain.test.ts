import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { electAccount } from "../server/election.ts";
import type { BackendAccount, BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore } from "../server/quota-store.ts";
import { StateStore } from "../server/state.ts";
import { SwitchEngine } from "../server/transaction.ts";

const now0 = Date.UTC(2026, 11, 10, 4, 0, 0);

const quota = (observedAt: number, w5h: number, weekly: number): BackendQuota => ({
  lastUpdated: observedAt / 1000, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [
      { id: "b", window: "5h", remainingFraction: w5h, resetTime: new Date(observedAt + 3_600_000).toISOString(), observedAt },
      { id: "w", window: "weekly", remainingFraction: weekly, resetTime: new Date(observedAt + 86_400_000).toISOString(), observedAt },
    ],
  }],
});

/**
 * Core gating regression (DIAGNOSIS R3-a): a production-shape EMPTY_QUOTA on the active account
 * must NOT blind the automation pipeline. With the real QuotaStore + SwitchEngine + election wired
 * together, a recorded quota notice is confirmed and the switch is elected within <= 2 bounded
 * retry cycles — no manual refresh anywhere in the chain.
 */
test("EMPTY_QUOTA never gates automation: notice confirms and switch elects within two retry cycles", async () => {
  const dir = await mkdtemp(join(tmpdir(), "auto-switch-chain-"));
  try {
    let now = now0;
    let activeCalls = 0;
    const accountList: BackendAccount[] = [
      { id: "a", email: "a@example.test", name: null, disabled: false, quota: null },
      { id: "b", email: "b@example.test", name: null, disabled: false, quota: quota(now0, 0.9, 0.9) },
    ];
    const store = new QuotaStore({
      async listAccounts() { return accountList; },
      async fetchQuota(id) {
        if (id === "a") {
          activeCalls++;
          // First two reads fail with empty groups (production EMPTY_QUOTA), then exhaustion is visible.
          return activeCalls <= 2 ? { ...quota(now, 0.6, 0.8), groups: [] } : quota(now, 0, 0.4);
        }
        return quota(now, 0.9, 0.9);
      },
    }, { now: () => now, sleep: async () => {} });
    await store.syncAccounts();

    const state = new StateStore(dir, { now: () => now });
    const agent = {
      id: "s1", provider: "antigravity/gemini-pro-orchestrator-neon", status: "running",
      model: "gemini-pro-orchestrator-neon", archivedAt: null,
      lastUserMessageAt: "2026-12-10T03:59:00.000Z", activeTurn: { turnId: "turn-1" },
    };
    const engine = new SwitchEngine({
      state,
      now: () => now,
      sleep: async (ms) => { now += ms; },
      readCurrentEmail: async () => "a@example.test",
      writeAccountCredential: async () => {},
      listAgyPids: async () => [],
      isManagedLaunch: async () => true,
      bridges: () => [],
      setGate: () => {},
      closeBridges: async () => [],
      listSessions: async () => [{ id: "s1", title: "s1", status: "running", archived: false, modelId: agent.model }],
      fetchAgent: async () => agent,
      fetchTailTimeline: async () => ({ agent, entries: [{ turnId: "turn-1", seqEnd: 10, item: { type: "user_message" } }] }),
      cancelAgent: async () => {},
      reloadAgent: async () => {},
      sendResumeMessage: async () => {},
      getAccountByEmail: (email) => {
        const acct = store.findAccountByEmail(email);
        return acct ? { id: acct.id, email: acct.email, needsAuth: Boolean(store.getUnavailability(acct.id)) } : undefined;
      },
      fetchFreshQuota: (id) => store.fetchAccountQuota(id, 45_000, { retries: 0 }),
      getCachedQuota: (id) => store.getQuota(id),
    });

    // The bridge observed an "Individual quota reached" notice during the running turn.
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-1", origin: "quota-notice", nativeIds: ["native-1"],
      failedEmail: "a@example.test", modelId: agent.model, timelineSeqEnd: 10,
    });

    const tick = async () => {
      const active = store.findAccountByEmail("a@example.test")!;
      // The refactored gate: REAL locks only. A read failure must pass straight through.
      if (store.getUnavailability(active.id)) return null;
      const failure = store.readFailure(active.id);
      if (!failure || now >= failure.nextRetryAt) {
        await store.fetchAccountQuota(active.id, 45_000, { retries: 0 }).catch(() => undefined);
      }
      await engine.reconcileQuotaNotices("a@example.test");
      const confirmed = state.current.pendingResumes.filter((r) => r.confirmed && r.origin !== "switch");
      const candidates = store.accounts().filter((x) => x.id !== active.id).map((x) => ({
        accountId: x.id, email: x.email, source: "cache" as const, quota: store.getQuota(x.id),
      }));
      return electAccount({
        now,
        currentAccountId: active.id,
        currentQuota: store.getQuota(active.id),
        requiredModelIds: [agent.model],
        candidates,
        cooldown: state.current.cooldown,
        lastUsedAt: state.current.lastUsedAt,
        forceZeroSwitch: confirmed.length > 0,
      });
    };

    // Cycle 1: both the poll and the notice verification read fail; nothing may lock the account.
    const first = await tick();
    assert.equal(activeCalls, 2);
    assert.equal(store.getUnavailability("a"), undefined, "read failure must not become an account lock");
    assert.equal(store.readFailure("a")?.kind, "empty-quota");
    assert.equal(state.current.pendingResumes[0]?.confirmed, false, "notice kept for the next cycle");
    assert.notEqual(first?.action, "switch");

    // Cycle 2 (15s later, within the bounded retry): fresh zero confirms the notice and elects the switch.
    now += 15_000;
    const second = await tick();
    assert.equal(second?.action, "switch");
    assert.equal(second?.targetAccountId, "b");
    assert.equal(second?.pressure, "exhausted");
    assert.equal(state.current.pendingResumes[0]?.confirmed, true);
    assert.equal(store.readFailure("a"), undefined, "success clears the read-failure state");
    assert.ok(now - now0 <= 2 * 15_000, "switch elected within two bounded retry cycles without manual refresh");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
