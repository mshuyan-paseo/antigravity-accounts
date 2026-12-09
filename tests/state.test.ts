import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deterministicResumeMessageId, QUOTA_NOTICE_TTL_MS, resumeDedupKey, StateStore } from "../server/state.ts";

test("persists cooldown & departed accounts across restart and prunes expired unconfirmed notices", async () => {
  const dir = await mkdtemp(join(tmpdir(), "state-test-"));
  let now = Date.UTC(2026, 10, 26, 5, 0, 0);
  try {
    const store1 = new StateStore(dir, { now: () => now });
    await store1.load();
    await store1.update((draft) => {
      draft.autoSwitchEnabled = true;
      draft.cooldown = { until: now + 300_000, departedAccountIds: ["acct-a"], lastAutoSwitchAt: now };
      draft.pendingResumes.push(
        {
          agentId: "agent-old",
          turnId: "turn-old",
          origin: "quota-notice",
          nativeIds: ["n1"],
          timelineSeqEnd: 5,
          createdAt: now - QUOTA_NOTICE_TTL_MS - 1_000,
          confirmed: false,
          dispatchState: "pending",
          messageId: deterministicResumeMessageId("agent-old", "turn-old"),
        },
        {
          agentId: "agent-fresh",
          turnId: "turn-fresh",
          origin: "quota-notice",
          nativeIds: ["n2"],
          timelineSeqEnd: 7,
          createdAt: now - 1_000,
          confirmed: false,
          dispatchState: "pending",
          messageId: deterministicResumeMessageId("agent-fresh", "turn-fresh"),
        },
      );
    });

    // Simulate daemon/plugin restart with new StateStore instance.
    const store2 = new StateStore(dir, { now: () => now });
    const loaded = await store2.load();
    assert.equal(loaded.autoSwitchEnabled, true);
    assert.equal(loaded.cooldown.until, now + 300_000);
    assert.deepEqual(loaded.cooldown.departedAccountIds, ["acct-a"]);
    // Expired notice was immediately pruned and never clogs the queue!
    assert.equal(loaded.pendingResumes.length, 1);
    assert.equal(loaded.pendingResumes[0]?.agentId, "agent-fresh");

    // Advance past cooldown & TTL -> expired notice and departedAccountIds both clear cleanly.
    now += QUOTA_NOTICE_TTL_MS + 5_000;
    const store3 = new StateStore(dir, { now: () => now });
    const afterTtl = await store3.load();
    assert.equal(afterTtl.pendingResumes.length, 0);
    assert.deepEqual(afterTtl.cooldown.departedAccountIds, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("migrates legacy quota-policy.json and pending continuations.json cleanly while dropping wedged reserved rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "state-mig-"));
  try {
    await writeFile(join(dir, "quota-policy.json"), JSON.stringify({ enabled: true }), "utf8");
    await writeFile(join(dir, "continuations.json"), JSON.stringify({
      version: 1,
      receipts: [
        { agentId: "a1", turnId: "t-reserved", origin: "switch", nativeIds: ["n1"], state: "reserved", createdAt: 100 },
        { agentId: "a2", turnId: "t-pending", origin: "quota", nativeIds: ["n2"], modelId: "gemini-4-neon", state: "pending", createdAt: 200 },
      ],
      discarded: [],
    }), "utf8");

    const store = new StateStore(dir, { now: () => 500 });
    const state = await store.load();
    assert.equal(state.autoSwitchEnabled, true);
    assert.equal(state.pendingResumes.length, 1);
    assert.equal(state.pendingResumes[0]?.agentId, "a2");
    assert.equal(state.pendingResumes[0]?.origin, "quota-error");
    assert.equal(resumeDedupKey("a2", "t-pending").length, 64);

    // Migrated state.json MUST be persisted to disk immediately even when no pruning occurred.
    await access(join(dir, "state.json"));
    const onDisk = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as { version: number; autoSwitchEnabled: boolean };
    assert.equal(onDisk.version, 2);
    assert.equal(onDisk.autoSwitchEnabled, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("round-trips new transaction and election audit fields and loads legacy v2 state without optional fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "state-compat-"));
  const now = Date.UTC(2026, 10, 26, 10, 0, 0);
  try {
    // Legacy v2 state.json missing newly added optional fields
    await writeFile(join(dir, "state.json"), JSON.stringify({
      version: 2,
      autoSwitchEnabled: true,
      cooldown: { until: 0, departedAccountIds: [] },
      lastUsedAt: {},
      pendingResumes: [],
      sentKeys: [],
      transaction: {
        id: "tx-legacy",
        accountId: "acct-b",
        targetEmail: "b@example.test",
        priorEmail: "a@example.test",
        auto: true,
        allowInterrupt: true,
        phase: "ready",
        detail: "ok",
        ids: [],
        interruptedIds: [],
        originalNativeIds: {},
        outcomes: {},
        startedAt: now - 10_000,
        completedAt: now - 5_000,
      },
      recentElections: [
        {
          at: now - 10_000,
          currentAccountId: "acct-a",
          pressure: "exhausted",
          action: "switch",
          targetAccountId: "acct-b",
          reasonCode: "earliest-safe-reset",
          reasonText: "ok",
          candidates: [],
        },
      ],
    }), "utf8");

    const store = new StateStore(dir, { now: () => now });
    const loaded = await store.load();
    assert.equal(loaded.transaction?.id, "tx-legacy");
    assert.equal(loaded.recentElections.length, 1);

    await store.update((draft) => {
      draft.transaction = {
        ...draft.transaction!,
        originPriorAccountId: "acct-a",
        originPriorEmail: "a@example.test",
        excludedAccountIds: ["acct-b"],
        attemptCount: 3,
        softSwitch: true,
      };
      draft.recentElections.push({
        at: now,
        currentAccountId: "acct-a",
        pressure: "low",
        action: "switch",
        targetAccountId: "acct-c",
        requiredGroups: ["gemini"],
        triggerSource: "idle-low",
        currentAccountQuota: [
          { groupId: "gemini", w5hRemaining: 0.04, weeklyRemaining: 0.74, w5hResetAt: now + 3_600_000, weeklyResetAt: now + 86_400_000 },
        ],
        excludedAccountIds: ["acct-b"],
        reasonCode: "idle-soft-switch",
        reasonText: "ok",
        candidates: [],
      });
    });

    const reloaded = await new StateStore(dir, { now: () => now }).load();
    assert.equal(reloaded.transaction?.originPriorAccountId, "acct-a");
    assert.equal(reloaded.transaction?.originPriorEmail, "a@example.test");
    assert.deepEqual(reloaded.transaction?.excludedAccountIds, ["acct-b"]);
    assert.equal(reloaded.transaction?.attemptCount, 3);
    assert.equal(reloaded.transaction?.softSwitch, true);
    const audit = reloaded.recentElections.at(-1);
    assert.equal(audit?.triggerSource, "idle-low");
    assert.deepEqual(audit?.requiredGroups, ["gemini"]);
    assert.deepEqual(audit?.excludedAccountIds, ["acct-b"]);
    assert.equal(audit?.currentAccountQuota?.[0]?.w5hRemaining, 0.04);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("persists outcome skipped flag and loads legacy v2 outcomes without it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "state-skipped-"));
  const now = Date.UTC(2026, 10, 26, 11, 0, 0);
  try {
    // Legacy v2 ledger: outcomes carry no skipped field at all.
    await writeFile(join(dir, "state.json"), JSON.stringify({
      version: 2,
      autoSwitchEnabled: false,
      cooldown: { until: 0, departedAccountIds: [] },
      lastUsedAt: {},
      pendingResumes: [],
      sentKeys: [],
      transaction: {
        id: "tx-legacy-outcomes",
        accountId: "acct-b",
        targetEmail: "b@example.test",
        priorEmail: "a@example.test",
        auto: true,
        allowInterrupt: true,
        phase: "recovery",
        detail: "legacy",
        ids: ["s1", "s2"],
        interruptedIds: [],
        originalNativeIds: { s1: ["n1"], s2: ["n2"] },
        outcomes: {
          s1: { email: "b@example.test", verified: true },
          s2: { email: null, verified: false, reason: "reload-failed" },
        },
        startedAt: now - 10_000,
      },
      recentElections: [],
    }), "utf8");

    const store = new StateStore(dir, { now: () => now });
    const loaded = await store.load();
    assert.equal(loaded.transaction?.outcomes["s1"]?.verified, true);
    assert.equal(loaded.transaction?.outcomes["s1"]?.skipped, undefined);
    assert.equal(loaded.transaction?.outcomes["s2"]?.reason, "reload-failed");

    // Mark s2 skipped and persist; a fresh instance must read the flag back.
    await store.update((draft) => {
      draft.transaction!.outcomes["s2"] = { email: null, verified: false, skipped: true, reason: "workspace-missing" };
      draft.transaction!.phase = "ready";
      draft.transaction!.completedAt = now;
    });
    const reloaded = await new StateStore(dir, { now: () => now }).load();
    assert.equal(reloaded.transaction?.outcomes["s2"]?.skipped, true);
    assert.equal(reloaded.transaction?.outcomes["s2"]?.verified, false);
    assert.equal(reloaded.transaction?.outcomes["s2"]?.reason, "workspace-missing");
    assert.equal(reloaded.transaction?.phase, "ready");

    const onDisk = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as {
      version: number;
      transaction: { outcomes: Record<string, { skipped?: boolean }> };
    };
    assert.equal(onDisk.version, 2);
    assert.equal(onDisk.transaction.outcomes["s2"]?.skipped, true);
    assert.equal(onDisk.transaction.outcomes["s1"]?.skipped, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("round-trips partialRecoveryRounds and loads legacy v2 transactions without it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "state-partial-rounds-"));
  const now = Date.UTC(2026, 10, 26, 12, 0, 0);
  try {
    // Legacy v2 ledger written before partialRecoveryRounds existed.
    await writeFile(join(dir, "state.json"), JSON.stringify({
      version: 2,
      autoSwitchEnabled: false,
      cooldown: { until: 0, departedAccountIds: [] },
      lastUsedAt: {},
      pendingResumes: [],
      sentKeys: [],
      transaction: {
        id: "tx-legacy-partial",
        accountId: "acct-b",
        targetEmail: "b@example.test",
        priorEmail: "a@example.test",
        auto: true,
        allowInterrupt: true,
        phase: "recovery",
        detail: "legacy partial",
        ids: ["s1", "s2"],
        interruptedIds: [],
        originalNativeIds: { s1: ["n1"], s2: ["n2"] },
        outcomes: {
          s1: { email: "b@example.test", verified: true },
          s2: { email: null, verified: false, reason: "reload-failed" },
        },
        startedAt: now - 10_000,
      },
      recentElections: [],
    }), "utf8");

    const store = new StateStore(dir, { now: () => now });
    const loaded = await store.load();
    assert.equal(loaded.transaction?.id, "tx-legacy-partial");
    assert.equal(loaded.transaction?.partialRecoveryRounds, undefined);

    // Persist a bounded-recovery round counter; a fresh instance must read it back.
    await store.update((draft) => {
      draft.transaction!.partialRecoveryRounds = 1;
    });
    const reloaded = await new StateStore(dir, { now: () => now }).load();
    assert.equal(reloaded.transaction?.partialRecoveryRounds, 1);

    const onDisk = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as {
      version: number;
      transaction: { partialRecoveryRounds?: number };
    };
    assert.equal(onDisk.version, 2);
    assert.equal(onDisk.transaction.partialRecoveryRounds, 1);

    // Reset to 0 on ready persists too, and negative values are rejected by the schema.
    await store.update((draft) => {
      draft.transaction!.partialRecoveryRounds = 0;
      draft.transaction!.phase = "ready";
      draft.transaction!.completedAt = now;
    });
    const ready = await new StateStore(dir, { now: () => now }).load();
    assert.equal(ready.transaction?.partialRecoveryRounds, 0);
    await assert.rejects(() => store.update((draft) => {
      draft.transaction!.partialRecoveryRounds = -1;
    }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
