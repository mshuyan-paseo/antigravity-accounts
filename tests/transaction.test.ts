import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BlockedPromptSpoolEntry } from "../server/blocked-prompts.ts";
import type { AgentDetail, ManagedSessionSummary, TimelineEntry } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import type { BridgeSnapshot, RuntimeAuthEvidence } from "../server/runtime-broker.ts";
import { deterministicResumeMessageId, resumeDedupKey, StateStore } from "../server/state.ts";
import { classifyReloadError, CONTINUATION_PROMPT, SwitchEngine, type TransactionDeps } from "../server/transaction.ts";
import { SwitchPublisher } from "../server/switch-publisher.ts";
import { WinCredError } from "../server/wincred.ts";
import { DEFAULT_K_RESOLVER, scoreAndRankAccounts } from "../server/election-scoring.ts";

interface SimAgent extends AgentDetail {
  title: string;
  entries: TimelineEntry[];
}

function makeHarness(dir: string) {
  let now = Date.UTC(2026, 10, 26, 6, 0, 0);
  let currentEmail: string | null = "acct-a@example.test";
  let gateBlocked = false;
  let externalAgyPids: number[] = [];
  let closeBehavior: "succeed" | "fail" = "succeed";
  let closeFailRemaining = 0;
  let readEmailFailRemaining = 0;
  let failReadAfterWriteIds = new Set<string>();
  let writeBehavior: "succeed" | "fail-unchanged" | "fail-committed" | "definite-target-error" = "succeed";
  let writeFailIds = new Set<string>();
  let writeClearToNullIds = new Set<string>();
  let reloadFailIds = new Set<string>();
  // v0.7.13: simulated bridge auth evidence + reload error wording for attribution tests.
  let reloadAuthState: RuntimeAuthEvidence["state"] | null = null;
  let reloadFailMessage = "reload failed";
  const authEvidenceByAgent = new Map<string, RuntimeAuthEvidence>();
  let reloadHook: ((id: string, email: string | null) => void) | null = null;
  let reloadWorkspaceMissingIds = new Set<string>();
  let reloadSessionMissingIds = new Set<string>();
  let survivingBridgeIds = new Set<string>();
  let listSessionsFailRemaining = 0;
  let fetchAgentFailRemaining = 0;
  let fetchAgentNullIds = new Set<string>();
  let reloadEmailOverrides: Record<string, string | null> = {};
  let reloadUnreadyEmails = new Set<string>();
  let reloadNativeIdOverrides: Record<string, string[]> = {};
  let fallbackDelayMs = 0;
  let uncancelableIds = new Set<string>();
  let uncancelableCallsRemaining = new Map<string, number>();
  let tailErrorIds = new Set<string>();
  let targetFresh: boolean | "by-group" = true;
  let fallbackMode: "default" | "none" = "default";
  let sendBehavior: "deliver" | "zod-error" | "network-timeout" = "deliver";
  let listSessionsHook: ((callIndex: number) => void) | null = null;
  let listSessionsCallCount = 0;
  // v0.7.1 idle guard: per-session idle-guard fields the host snapshot reports (waitingOn etc.).
  let sessionGuard: Record<string, Partial<ManagedSessionSummary>> = {};
  let closeBridgesResultIds: string[] | null = null;
  // v0.7.3 defect B: in-memory mirror of the bridge's durable gate-rejection spool.
  let spoolEntries: BlockedPromptSpoolEntry[] = [];
  let spoolCounter = 0;
  const spoolAcked: string[] = [];
  const gateCalls: Array<{ blocked: boolean; allowAgentIds?: string[] }> = [];
  const writeCalls: string[] = [];
  const reloadCalls: string[] = [];
  const cancelCalls: string[] = [];
  const freshCheckArgs: Array<{ accountId: string; requiredGroups?: readonly string[]; softSwitch?: boolean }> = [];
  const fallbackCalls: Array<{ priorAccountId?: string; priorEmail: string | null; excludedAccountIds: readonly string[]; reason: string }> = [];
  const sentMessages: { agentId: string; messageId: string; text: string }[] = [];

  const quotas = new Map<string, NormalizedAccountQuota>();
  const setQuota = (id: string, gem5h: number, gemWk: number, claude5h = 1, claudeWk = 1) => {
    quotas.set(id, {
      fetchedAt: now,
      tier: "PRO",
      isPro: true,
      forbidden: false,
      restricted: false,
      modelNames: new Set(),
      groups: [
        {
          groupId: "gemini",
          name: "Gemini Models",
          w5h: { remaining: gem5h, resetAt: now + 3_600_000, observedAt: now },
          weekly: { remaining: gemWk, resetAt: now + 86_400_000, observedAt: now },
        },
        {
          groupId: "claude-gpt",
          name: "Claude and GPT models",
          w5h: { remaining: claude5h, resetAt: now + 3_600_000, observedAt: now },
          weekly: { remaining: claudeWk, resetAt: now + 86_400_000, observedAt: now },
        },
      ],
    });
  };
  setQuota("acct-a", 0, 0.5);
  setQuota("acct-b", 0.9, 0.9);
  setQuota("acct-c", 0.95, 0.95);

  const accounts = [
    { id: "acct-a", email: "acct-a@example.test", needsAuth: false },
    { id: "acct-b", email: "acct-b@example.test", needsAuth: false },
    { id: "acct-c", email: "acct-c@example.test", needsAuth: false },
  ];

  const agents = new Map<string, SimAgent>();
  const bridges = new Map<string, BridgeSnapshot>();

  const addAgent = (id: string, status: string, nativeId: string, model = "gemini-4-neon", turnId?: string) => {
    agents.set(id, {
      id,
      title: `Session ${id}`,
      provider: "antigravity",
      status,
      model,
      archivedAt: null,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
      activeTurn: turnId ? { turnId, startedAt: "2026-11-26T05:59:00.000Z" } : null,
      entries: turnId ? [{ turnId, seqEnd: 10, item: { type: "user_message" } }] : [],
    });
    bridges.set(id, {
      agentId: id,
      bridgePid: 2000 + bridges.size,
      childPid: 3000 + bridges.size,
      email: currentEmail,
      busy: status === "running",
      ready: true,
      starting: false,
      sessionIds: [nativeId],
    });
  };

  const state = new StateStore(dir, { now: () => now });
  let engineRef: SwitchEngine | null = null;
  const publisher = new SwitchPublisher({
    readCommitted: () => state.current.transaction,
    applyGate: (gate) => {
      gateBlocked = gate.blocked;
      gateCalls.push({ blocked: gate.blocked, ...(gate.allowAgentIds.length ? { allowAgentIds: [...gate.allowAgentIds] } : {}) });
    },
    writer: { update() {}, recordSuccessfulSwitch() {} },
    readDisplay: () => ({
      resuming: engineRef?.isResuming ?? false,
      pendingResumeAgentIds: engineRef?.pendingResumeAgentIds ?? [],
      quotaWaiting: false,
      suppressIdlePendingResumes: false,
    }),
    resolveAccountIdByEmail: (email) => accounts.find((a) => a.email.toLowerCase() === email?.toLowerCase())?.id,
  });
  const createEngine = (overrides?: Partial<TransactionDeps>) => {
    const engine = new SwitchEngine({
      state,
      now: () => now,
      sleep: async (ms) => { now += ms; },
      readCurrentEmail: async () => {
        if (readEmailFailRemaining > 0) {
          readEmailFailRemaining--;
          throw new Error("wincred timeout");
        }
        return currentEmail;
      },
      writeAccountCredential: async (accountId) => {
        writeCalls.push(accountId);
        if (writeClearToNullIds.has(accountId)) {
          currentEmail = null;
          return;
        }
        if (writeBehavior === "definite-target-error" || writeFailIds.has(accountId)) {
          throw new WinCredError("CONFIGURATION", "incompatible-account");
        }
        if (writeBehavior === "fail-unchanged") throw new Error("write failed");
        const acct = accounts.find((a) => a.id === accountId)!;
        currentEmail = acct.email;
        if (failReadAfterWriteIds.delete(accountId)) {
          readEmailFailRemaining++;
        }
        if (writeBehavior === "fail-committed") throw new Error("ambiguous timeout after write");
      },
      listAgyPids: async () => [...[...bridges.values()].map((b) => b.childPid).filter((p): p is number => p !== null), ...externalAgyPids],
      isManagedLaunch: async () => true,
      bridges: () => [...bridges.values()],
      closeBridges: async () => {
        if (closeFailRemaining > 0) {
          closeFailRemaining--;
          throw new Error("close failed transiently");
        }
        if (closeBehavior === "fail") throw new Error("close failed");
        const survivors = [...bridges.entries()].filter(([id]) => survivingBridgeIds.has(id));
        bridges.clear();
        for (const [id, b] of survivors) bridges.set(id, b);
        if (closeBridgesResultIds) return [...closeBridgesResultIds];
      },
      listSessions: async () => {
        listSessionsCallCount++;
        listSessionsHook?.(listSessionsCallCount);
        if (listSessionsFailRemaining > 0) {
          listSessionsFailRemaining--;
          throw new Error("daemon list timeout");
        }
        return [...agents.values()].map((a): ManagedSessionSummary => ({
          id: a.id, title: a.title, status: a.status, archived: Boolean(a.archivedAt), modelId: a.model ?? undefined,
          waitingOn: null, backgroundWorkCount: null, attentionReason: null, ...sessionGuard[a.id],
        }));
      },
      fetchAgent: async (id) => {
        if (fetchAgentFailRemaining > 0) {
          fetchAgentFailRemaining--;
          throw new Error("daemon fetch timeout");
        }
        if (fetchAgentNullIds.has(id)) return null;
        return agents.get(id) ?? null;
      },
      fetchTailTimeline: async (id) => {
        if (tailErrorIds.has(id)) throw new Error("daemon timeout");
        const a = agents.get(id);
        return { agent: a ?? null, entries: a?.entries ?? [] };
      },
      cancelAgent: async (id) => {
        cancelCalls.push(id);
        const rem = uncancelableCallsRemaining.get(id) ?? 0;
        if (rem > 0) {
          uncancelableCallsRemaining.set(id, rem - 1);
          return;
        }
        if (uncancelableIds.has(id)) return;
        const a = agents.get(id);
        if (a) {
          a.status = "idle";
          a.activeTurn = null;
        }
        const b = bridges.get(id);
        if (b) b.busy = false;
        // v0.7.3: cancelling resolves a pending approval; the host clears the attention signal.
        if (sessionGuard[id]?.attentionReason === "permission") {
          sessionGuard = { ...sessionGuard, [id]: { ...sessionGuard[id], attentionReason: null } };
        }
      },
      reloadAgent: async (id) => {
        reloadCalls.push(id);
        reloadHook?.(id, currentEmail);
        if (reloadAuthState) {
          authEvidenceByAgent.set(id, {
            state: reloadAuthState,
            email: reloadAuthState === "authenticated" ? currentEmail : null,
            at: now,
          });
        }
        if (reloadFailIds.has(id)) throw new Error(reloadFailMessage);
        if (reloadWorkspaceMissingIds.has(id)) throw new Error("Working directory does not exist (ENOENT)");
        if (reloadSessionMissingIds.has(id)) throw new Error("Agent not found: " + id);
        const a = agents.get(id)!;
        a.status = "idle";
        const bridgeEmail = currentEmail && Object.hasOwn(reloadEmailOverrides, currentEmail)
          ? reloadEmailOverrides[currentEmail]!
          : currentEmail;
        const unready = Boolean(currentEmail && reloadUnreadyEmails.has(currentEmail));
        const overrideNatives = currentEmail && Object.hasOwn(reloadNativeIdOverrides, currentEmail)
          ? reloadNativeIdOverrides[currentEmail]!
          : [`native-${id}`];
        bridges.set(id, {
          agentId: id,
          bridgePid: 4000,
          childPid: 5000,
          email: unready ? null : bridgeEmail,
          busy: false,
          ready: !unready,
          starting: unready,
          sessionIds: overrideNatives,
        });
      },
      sendResumeMessage: async (agentId, messageId, text) => {
        if (sendBehavior === "zod-error") {
          const e = new Error("bad field");
          e.name = "ZodError";
          throw e;
        }
        sentMessages.push({ agentId, messageId, text });
        if (sendBehavior === "network-timeout") throw new Error("socket timeout");
        const a = agents.get(agentId)!;
        a.entries.push({
          turnId: `resume-turn-${messageId}`,
          seqEnd: 99,
          item: { type: "user_message", clientMessageId: messageId },
        });
        a.entries.push({
          turnId: `resume-turn-${messageId}`,
          seqEnd: 100,
          item: { type: "assistant_message" },
        });
      },
      getAccountByEmail: (email) => accounts.find((a) => a.email.toLowerCase() === email?.toLowerCase()),
      getRuntimeAuthEvidence: (id, notBefore) => {
        const ev = authEvidenceByAgent.get(id);
        return ev && ev.at >= notBefore ? ev : undefined;
      },
      fetchFreshQuota: async (id) => quotas.get(id)!,
      getCachedQuota: (id) => quotas.get(id),
      isTargetFreshForSwitch: async (accountId, requiredGroups, options) => {
        freshCheckArgs.push({
          accountId,
          requiredGroups,
          ...(options?.softSwitch ? { softSwitch: true } : {}),
        });
        if (targetFresh !== "by-group") return targetFresh;
        const q = quotas.get(accountId);
        if (!q) return false;
        const groups = requiredGroups?.length ? requiredGroups : q.groups.map((g) => g.groupId);
        return groups.every((gid) => {
          const g = q.groups.find((x) => x.groupId === gid);
          if (!g) return false;
          return options?.softSwitch
            ? (g.w5h?.remaining ?? 0) >= 0.20 && (g.weekly?.remaining ?? 0) >= 0.05
            : (g.w5h?.remaining ?? 0) > 0 && (g.weekly?.remaining ?? 0) > 0;
        });
      },
      electFallbackTarget: async ({ priorAccountId, priorEmail, excludedAccountIds, requiredGroups, reason }) => {
        fallbackCalls.push({ priorAccountId, priorEmail, excludedAccountIds, reason });
        if (fallbackDelayMs > 0) await new Promise((r) => setTimeout(r, fallbackDelayMs));
        if (fallbackMode === "none") return null;
        const excludedSet = new Set(excludedAccountIds);
        const groups = requiredGroups?.length ? [...requiredGroups] : ["gemini"];
        for (const acct of accounts) {
          if (excludedSet.has(acct.id)) continue;
          if (priorAccountId && acct.id === priorAccountId) continue;
          if (priorEmail && acct.email.toLowerCase() === priorEmail.toLowerCase()) continue;
          const q = quotas.get(acct.id);
          const ok = q && groups.every((gid) => {
            const g = q.groups.find((x) => x.groupId === gid);
            return Boolean(g && (g.w5h?.remaining ?? 0) > 0 && (g.weekly?.remaining ?? 0) > 0);
          });
          if (ok) {
            return { accountId: acct.id, email: acct.email, requiredGroups: groups };
          }
        }
        return null;
      },
      blockedPromptSpool: {
        read: async () => [...spoolEntries].sort((a, b) =>
          a.record.at - b.record.at || a.record.seq - b.record.seq || a.record.blockedId.localeCompare(b.record.blockedId)),
        ack: async (files) => {
          spoolAcked.push(...files);
          spoolEntries = spoolEntries.filter((e) => !files.includes(e.file));
        },
      },
      onChanged: () => { publisher.republish(); },
      onCredentialTrust: (credential) => { publisher.setStartupCredential(credential); },
      ...overrides,
    });
    engineRef = engine;
    return engine;
  };

  return {
    get now() { return now; },
    set now(v: number) { now = v; },
    get currentEmail() { return currentEmail; },
    set currentEmail(v: string | null) { currentEmail = v; },
    get gateBlocked() { return gateBlocked; },
    set externalAgyPids(v: number[]) { externalAgyPids = v; },
    set closeBehavior(v: "succeed" | "fail") { closeBehavior = v; },
    set closeFailRemaining(v: number) { closeFailRemaining = v; },
    set readEmailFailRemaining(v: number) { readEmailFailRemaining = v; },
    set failReadAfterWriteIds(v: Set<string>) { failReadAfterWriteIds = v; },
    set writeBehavior(v: "succeed" | "fail-unchanged" | "fail-committed" | "definite-target-error") { writeBehavior = v; },
    set writeFailIds(v: Set<string>) { writeFailIds = v; },
    set writeClearToNullIds(v: Set<string>) { writeClearToNullIds = v; },
    set reloadFailIds(v: Set<string>) { reloadFailIds = v; },
    set reloadAuthState(v: RuntimeAuthEvidence["state"] | null) { reloadAuthState = v; },
    set reloadFailMessage(v: string) { reloadFailMessage = v; },
    set reloadHook(v: ((id: string, email: string | null) => void) | null) { reloadHook = v; },
    authEvidenceByAgent,
    set reloadWorkspaceMissingIds(v: Set<string>) { reloadWorkspaceMissingIds = v; },
    set reloadSessionMissingIds(v: Set<string>) { reloadSessionMissingIds = v; },
    set survivingBridgeIds(v: Set<string>) { survivingBridgeIds = v; },
    set listSessionsFailRemaining(v: number) { listSessionsFailRemaining = v; },
    set fetchAgentFailRemaining(v: number) { fetchAgentFailRemaining = v; },
    set fetchAgentNullIds(v: Set<string>) { fetchAgentNullIds = v; },
    set reloadEmailOverrides(v: Record<string, string | null>) { reloadEmailOverrides = v; },
    set reloadUnreadyEmails(v: Set<string>) { reloadUnreadyEmails = v; },
    set reloadNativeIdOverrides(v: Record<string, string[]>) { reloadNativeIdOverrides = v; },
    set fallbackDelayMs(v: number) { fallbackDelayMs = v; },
    get uncancelableCallsRemaining() { return uncancelableCallsRemaining; },
    set uncancelableIds(v: Set<string>) { uncancelableIds = v; },
    set uncancelableCallsRemaining(v: Map<string, number>) { uncancelableCallsRemaining = v; },
    set tailErrorIds(v: Set<string>) { tailErrorIds = v; },
    set targetFresh(v: boolean | "by-group") { targetFresh = v; },
    set fallbackMode(v: "default" | "none") { fallbackMode = v; },
    set sendBehavior(v: "deliver" | "zod-error" | "network-timeout") { sendBehavior = v; },
    set listSessionsHook(v: ((callIndex: number) => void) | null) { listSessionsHook = v; },
    get listSessionsCallCount() { return listSessionsCallCount; },
    set sessionGuard(v: Record<string, Partial<ManagedSessionSummary>>) { sessionGuard = v; },
    set closeBridgesResultIds(v: string[] | null) { closeBridgesResultIds = v; },
    gateCalls,
    writeCalls, reloadCalls, cancelCalls, freshCheckArgs, fallbackCalls, sentMessages,
    agents, bridges, state, setQuota, addAgent, createEngine,
    spoolAcked,
    get spoolEntries() { return spoolEntries; },
    /** Simulates the bridge spooling one gate-rejected prompt/steer at rejection time. */
    queueBlockedPrompt(input: {
      agentId: string; text: string; sessionId?: string; at?: number; seq?: number;
      method?: "session/prompt" | "session/steer"; blockedId?: string;
    }): BlockedPromptSpoolEntry {
      const seq = input.seq ?? ++spoolCounter;
      const record: BlockedPromptSpoolEntry["record"] = {
        version: 1,
        blockedId: input.blockedId ?? `blocked-${seq}-${input.agentId}`,
        agentId: input.agentId,
        sessionId: input.sessionId ?? null,
        method: input.method ?? "session/prompt",
        at: input.at ?? now,
        seq,
        text: input.text,
      };
      const entry: BlockedPromptSpoolEntry = {
        file: `${String(record.at).padStart(13, "0")}-${String(record.seq).padStart(6, "0")}-${record.blockedId}.json`,
        record,
      };
      spoolEntries.push(entry);
      return entry;
    },
  };
}

test("normal auto-switch interrupts running turn after 5s, persists cooldown, reloads, and resumes once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-normal-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "turn-1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready", JSON.stringify({ phase: tx?.phase, detail: tx?.detail, excluded: tx?.excludedAccountIds, outcomes: tx?.outcomes, calls: h.writeCalls }));
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, false);
    assert.deepEqual(h.cancelCalls, ["s1"]);
    assert.ok(h.state.current.cooldown.until > h.now);
    assert.deepEqual(h.state.current.cooldown.departedAccountIds, ["acct-a"]);

    // Wait for processResumes fired after ready to settle, or invoke explicitly.
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.agentId, "s1");
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Rule 1: pre-write close failure retries without rolling back to prior account, enters recovery when exhausted, and finishes forward", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-no-rollback-close-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "turn-1");
    h.closeFailRemaining = 2; // Succeeds on 3rd attempt (2 retries)
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.writeCalls.length, 1);
    assert.equal(h.gateBlocked, false);
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.agentId, "s1");

    // Now test persistent close failure -> enters recovery (NO rollback/resume on acct-a), then maybeAutoRecover succeeds forward!
    h.setQuota("acct-b", 0, 0.5);
    h.closeBehavior = "fail";
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    await engine.startSwitch({ accountId: "acct-c", targetEmail: "acct-c@example.test", auto: true });
    const recovering = await engine.waitSettled();
    assert.equal(recovering?.phase, "recovery");
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, true);
    assert.equal(h.sentMessages.length, 1); // Never resumed on prior account!

    h.closeBehavior = "succeed";
    await engine.maybeAutoRecover();
    const converged = await engine.waitSettled();
    assert.equal(converged?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.equal(h.gateBlocked, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("post-write partial reload failure enters recovery and retries ONLY failed sessions without rewriting credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-partial-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "recovery");
    assert.equal(h.writeCalls.length, 1);
    assert.equal(tx?.outcomes["s1"]?.verified, true);
    assert.equal(tx?.outcomes["s2"]?.verified, false);

    // Next auto recovery attempt fixes s2 without touching s1 or rewriting credential.
    h.reloadFailIds = new Set();
    h.reloadCalls.length = 0;
    await engine.maybeAutoRecover();
    assert.equal(engine.transaction?.phase, "ready");
    assert.equal(h.writeCalls.length, 1);
    assert.deepEqual(h.reloadCalls, ["s2"]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Rule 2: pre-write stale candidate excludes failed target and re-elects fallback without returning to prior account", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-stale-fallback-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-1");
    h.targetFresh = "by-group";
    h.setQuota("acct-b", 0, 0.5, 1, 1); // acct-b gemini depleted in-flight -> must switch straight to acct-c!
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      requiredGroups: ["gemini"],
    });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.deepEqual(h.writeCalls, ["acct-c"]);
    assert.deepEqual(tx?.excludedAccountIds, ["acct-b"]);
    assert.equal(h.fallbackCalls.length, 1);
    assert.equal(h.fallbackCalls[0]?.reason, "target-not-fresh");
    assert.ok(h.fallbackCalls[0]?.excludedAccountIds.includes("acct-b"));
    assert.ok(h.fallbackCalls[0]?.excludedAccountIds.includes("acct-a"));

    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.agentId, "s1");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("blocks resume when user or agent started a new turn, or when natural completion beat cancel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-guard-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s-user-moved", "idle", "native-1", "gemini-4-neon");
    const a1 = h.agents.get("s-user-moved")!;
    a1.entries = [
      { turnId: "t-failed", seqEnd: 10, item: { type: "user_message" } },
      { turnId: "t-subagent", seqEnd: 15, item: { type: "assistant_message" } },
    ];

    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s-user-moved",
      turnId: "t-failed",
      origin: "quota-error",
      nativeIds: ["native-1"],
      failedEmail: "acct-a@example.test",
      modelId: "gemini-4-neon",
      timelineSeqEnd: 10,
      lastUserMessageAt: a1.lastUserMessageAt ?? undefined, // Unchanged timestamp, yet t-subagent ran!
    });

    h.currentEmail = "acct-b@example.test";
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 0);
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("model change before resume validates new model's quota group, and ambiguous dispatch transitions to needs-user-check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-model-dispatch-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.setQuota("acct-b", 0.9, 0.9, 0, 0); // acct-b has gemini quota, ZERO claude quota!
    h.currentEmail = "acct-b@example.test";
    h.bridges.get("s1")!.email = "acct-b@example.test";

    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1",
      turnId: "t-1",
      origin: "quota-error",
      nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test",
      modelId: "gemini-4-neon",
      timelineSeqEnd: 10,
    });

    // User switched session model to Claude while on acct-b (which has 0 claude quota) -> MUST NOT resume!
    h.agents.get("s1")!.model = "claude-opus-5-5";
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 0);
    assert.equal(h.state.current.pendingResumes.length, 1);

    // Give acct-b claude quota, but simulate network timeout during send -> enters dispatched -> after 60s becomes needs-user-check -> manual retry succeeds!
    h.setQuota("acct-b", 0.9, 0.9, 0.8, 0.8);
    h.sendBehavior = "network-timeout";
    await engine.processResumes();
    assert.equal(h.state.current.pendingResumes[0]?.dispatchState, "dispatched");

    h.now += 65_000;
    h.setQuota("acct-b", 0.9, 0.9, 0.8, 0.8);
    await engine.processResumes();
    assert.equal(h.state.current.pendingResumes[0]?.dispatchState, "needs-user-check");

    h.sendBehavior = "deliver";
    await engine.retryNeedsUserCheck("s1");
    assert.equal(h.sentMessages.length, 2);
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reconciles startup crash states: prepared resets to pending, and return to recovered original account resumes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-crash-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    await h.state.load();
    await h.state.update((draft) => {
      draft.transaction = {
        id: "tx-prev",
        accountId: "acct-a",
        targetEmail: "acct-a@example.test",
        priorEmail: "acct-b@example.test",
        auto: true,
        allowInterrupt: true,
        phase: "ready",
        detail: "returned",
        ids: ["s1"],
        interruptedIds: [],
        originalNativeIds: { s1: ["native-s1"] },
        outcomes: { s1: { email: "acct-a@example.test", verified: true } },
        startedAt: h.now - 10_000,
        completedAt: h.now - 1_000,
      };
      draft.pendingResumes.push({
        agentId: "s1",
        turnId: "t-old",
        origin: "quota-error",
        nativeIds: ["native-s1"],
        failedEmail: "acct-a@example.test",
        modelId: "gemini-4-neon",
        timelineSeqEnd: 5,
        createdAt: h.now - 20_000,
        confirmed: true,
        dispatchState: "prepared",
        messageId: deterministicResumeMessageId("s1", "t-old"),
      });
    });

    h.setQuota("acct-a", 0.95, 0.95);
    const engine = h.createEngine();
    await engine.initialize();
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Rule 1: hardDeadline drain timeout retries switch flow without resuming on prior account, then completes and resumes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-harddeadline-retry-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-1");
    h.addAgent("s2", "running", "native-s2", "gemini-4-neon", "t-2");
    // s2 refuses its first cancel, then cancels cleanly on the second attempt of the switch flow.
    h.uncancelableCallsRemaining.set("s2", 1);
    h.setQuota("acct-a", 0.5, 0.5);

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      requiredGroups: ["gemini"],
    });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.deepEqual(h.writeCalls, ["acct-b"]);
    assert.ok((tx?.attemptCount ?? 0) >= 2);

    // Wait for post-job resume triggered on acct-b (NO explicit processResumes needed, or settle cleanly)
    for (let i = 0; i < 30 && h.sentMessages.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 2);
    assert.deepEqual(h.sentMessages.map((m) => m.agentId).sort(), ["s1", "s2"]);
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("chained switch within cooldown accumulates departedAccountIds and requiredGroups pre-check blocks partial exhaustion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-chain-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();

    // 1) acct-a -> acct-b
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    assert.equal((await engine.waitSettled())?.phase, "ready");
    assert.deepEqual(h.state.current.cooldown.departedAccountIds, ["acct-a"]);

    // 2) Within cooldown, acct-b hits 0% -> switch acct-b -> acct-c must keep BOTH acct-a and acct-b in departedAccountIds!
    h.now += 30_000;
    await engine.startSwitch({ accountId: "acct-c", targetEmail: "acct-c@example.test", auto: true, requiredGroups: ["gemini"] });
    assert.equal((await engine.waitSettled())?.phase, "ready");
    assert.deepEqual(h.state.current.cooldown.departedAccountIds.sort(), ["acct-a", "acct-b"]);

    // 3) Switching to an account whose required group (gemini) is 0% excludes acct-a and falls back when no other account exists -> enters recovery (no rollback to acct-c).
    h.targetFresh = "by-group";
    h.fallbackMode = "none";
    h.setQuota("acct-a", 0, 0.5, 1, 1);
    h.now += 30_000;
    await engine.startSwitch({ accountId: "acct-a", targetEmail: "acct-a@example.test", auto: true, requiredGroups: ["gemini"] });
    const recoveryTx = await engine.waitSettled();
    assert.equal(recoveryTx?.phase, "recovery");
    assert.ok(recoveryTx?.excludedAccountIds?.includes("acct-a"));
    assert.equal(h.writeCalls.length, 2);
    assert.deepEqual(h.freshCheckArgs.at(-1), { accountId: "acct-a", requiredGroups: ["gemini"] });

    // 4) Manual switch (auto: false) clears cooldown & departedAccountIds rather than starting a new 5m block.
    h.targetFresh = true;
    h.fallbackMode = "default";
    await engine.startSwitch({ accountId: "acct-a", targetEmail: "acct-a@example.test", auto: false });
    const manualDone = await engine.waitSettled();
    assert.equal(manualDone?.phase, "ready");
    assert.equal(h.state.current.cooldown.until, 0);
    assert.deepEqual(h.state.current.cooldown.departedAccountIds, []);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Rule 2: target credential write failure (including priorEmail === null) excludes failed target and falls back or enters recovery without rollback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-empty-cred-"));
  try {
    const h = makeHarness(dir);
    h.currentEmail = null;
    h.bridges.clear();
    h.writeBehavior = "definite-target-error";
    h.fallbackMode = "none";

    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    const inRecovery = await engine.waitSettled();
    assert.equal(inRecovery?.phase, "recovery");
    assert.deepEqual(inRecovery?.excludedAccountIds, ["acct-b"]);
    assert.equal(h.reloadCalls.length, 0);

    // When another account is eligible, credential write failure on acct-b falls back straight to acct-c!
    h.writeBehavior = "succeed";
    h.writeFailIds = new Set(["acct-b"]);
    h.fallbackMode = "default";
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const converged = await engine.waitSettled();
    assert.equal(converged?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.deepEqual(h.writeCalls, ["acct-b", "acct-b", "acct-c"]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("prunes dispatched and needs-user-check resumes when sessions are archived or superseded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-prune-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s-arch", "idle", "n-arch", "gemini-4-neon");
    h.agents.get("s-arch")!.archivedAt = "2026-11-26T06:00:00.000Z";
    h.addAgent("s-moved", "idle", "n-moved", "gemini-4-neon");
    h.agents.get("s-moved")!.entries = [
      { turnId: "t-old", seqEnd: 5, item: { type: "user_message" } },
      { turnId: "t-newer", seqEnd: 10, item: { type: "user_message" } },
      // R263 契约：真实推进的后续回合必须包含回合输出（assistant_message/reasoning/真实工具调用/turn_completed）；
      // 零输出裸 user_message 可能是切号闸门拒发的空壳回合，不得当作已推进证据。
      { turnId: "t-newer", seqEnd: 11, item: { type: "assistant_message" } },
    ];
    h.currentEmail = "acct-b@example.test";
    h.setQuota("acct-b", 0.9, 0.9);

    await h.state.load();
    await h.state.update((draft) => {
      draft.pendingResumes.push(
        {
          agentId: "s-arch",
          turnId: "t-arch",
          origin: "switch",
          nativeIds: ["n-arch"],
          failedEmail: "acct-a@example.test",
          modelId: "gemini-4-neon",
          timelineSeqEnd: 1,
          createdAt: h.now - 10_000,
          confirmed: true,
          dispatchState: "dispatched",
          dispatchedAt: h.now - 5_000,
          messageId: deterministicResumeMessageId("s-arch", "t-arch"),
        },
        {
          agentId: "s-moved",
          turnId: "t-old",
          origin: "quota-error",
          nativeIds: ["n-moved"],
          failedEmail: "acct-a@example.test",
          modelId: "gemini-4-neon",
          timelineSeqEnd: 5,
          createdAt: h.now - 10_000,
          confirmed: true,
          dispatchState: "needs-user-check",
          dispatchedAt: h.now - 70_000,
          lastError: "timed out",
          messageId: deterministicResumeMessageId("s-moved", "t-old"),
        },
      );
    });

    const engine = h.createEngine();
    await engine.initialize();
    await engine.processResumes();
    assert.equal(h.state.current.pendingResumes.some((r) => r.agentId === "s-arch"), false);

    // Transient RPC error must NOT wrongly drop needs-user-check rows:
    h.tailErrorIds = new Set(["s-moved"]);
    await engine.pruneStaleResumes();
    assert.equal(h.state.current.pendingResumes.some((r) => r.agentId === "s-moved"), true);

    // Once timeline confirms superseded activity, stale entry is pruned:
    h.tailErrorIds = new Set();
    await engine.pruneStaleResumes();
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Rule 1: external unmanaged AGY process retries without interrupting or closing bridges, then auto-recovers once closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-ext-agy-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-1");
    h.externalAgyPids = [9999];

    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "recovery");
    assert.match(settled?.detail ?? "", /外部/);
    assert.equal(h.cancelCalls.length, 0);
    assert.equal(h.writeCalls.length, 0);
    assert.equal(h.reloadCalls.length, 0);
    assert.equal(h.bridges.size, 1);
    assert.equal(h.gateBlocked, true);

    // Once external unmanaged process disappears, auto recovery completes forward switch!
    h.externalAgyPids = [];
    await engine.maybeAutoRecover();
    const converged = await engine.waitSettled();
    assert.equal(converged?.phase, "ready");
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, false);
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Rule 2: post-write login-mismatch across all sessions excludes failed target AND origin prior account, converging to acct-c", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-post-write-mismatch-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-1");
    h.reloadEmailOverrides = { "acct-b@example.test": "wrong@example.test" };

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      requiredGroups: ["gemini"],
    });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.deepEqual(h.writeCalls, ["acct-b", "acct-c"]);
    assert.deepEqual(tx?.excludedAccountIds, ["acct-b"]);
    assert.ok(h.fallbackCalls[0]?.excludedAccountIds.includes("acct-b"));
    assert.ok(h.fallbackCalls[0]?.excludedAccountIds.includes("acct-a"));

    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.agentId, "s1");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("explicit user cancelWaiting releases gate without resuming interrupted turn on prior exhausted account", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-user-cancel-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-1");
    h.setQuota("acct-a", 0.5, 0.5);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal(await engine.cancelWaiting(), true);
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "canceled");
    assert.equal(tx?.retryable, false);
    assert.equal(h.gateBlocked, false);
    assert.equal(h.writeCalls.length, 0);

    await engine.processResumes();
    assert.equal(h.sentMessages.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// 派单 207-C / AG-05：所有能启动/推进事务的入口在第一个 await 前同步预留唯一单飞 token。
// 最坏时序对抗：延迟 readCurrentEmail / 延迟 #saveTx，旧代码在检查 #job 与真正占槽之间隔着
// 多个 await，tick 自动恢复可与手动 retry/skip 并发重叠、覆盖 #job 并重复 reload。
// ---------------------------------------------------------------------------
function agDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const agSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function seedAgRecovery(h: ReturnType<typeof makeHarness>, id: string): Promise<void> {
  await h.state.update((draft) => {
    draft.transaction = {
      id,
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      priorEmail: "acct-a@example.test",
      originPriorAccountId: "acct-a",
      originPriorEmail: "acct-a@example.test",
      excludedAccountIds: [],
      attemptCount: 1,
      reloadFailureRounds: 0,
      partialRecoveryRounds: 0,
      auto: true,
      allowInterrupt: true,
      phase: "recovery",
      detail: "ag-207c seeded recovery",
      ids: ["s1"],
      interruptedIds: [],
      originalNativeIds: { s1: ["native-s1"] },
      outcomes: {},
      startedAt: h.now - 60_000,
    };
  });
}

test("AG-207C/AG-05: delayed manual retry save racing tick auto-recovery admits only one job and never overwrites #job", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-207c-tx-delayed-save-"));
  try {
    const h = makeHarness(dir);
    h.currentEmail = "acct-b@example.test";
    h.addAgent("s1", "idle", "native-s1");
    // The surviving bridge still belongs to the old account: recovery must really reload it.
    h.bridges.get("s1")!.email = "acct-a@example.test";
    const reads = [agDeferred<string | null>(), agDeferred<string | null>()];
    let readCalls = 0;
    const engine = h.createEngine({
      readCurrentEmail: async () => {
        const idx = readCalls++;
        return idx < reads.length ? reads[idx]!.promise : h.currentEmail;
      },
    });
    await engine.initialize();
    await seedAgRecovery(h, "tx-ag-delayed-save");

    const originalCommit = h.state.commitTransaction.bind(h.state);
    const saveGate = agDeferred<void>();
    let holdFirstSave = true;
    h.state.commitTransaction = async (req) => {
      if (holdFirstSave) {
        holdFirstSave = false;
        await saveGate.promise;
      }
      return originalCommit(req);
    };

    const manual = engine.retryRecovery();
    await agSleep(15);
    assert.equal(readCalls, 1, "manual retry owns the token and is awaiting its forced credential read");
    const auto = engine.maybeAutoRecover();
    await agSleep(15);
    assert.equal(engine.inFlight, true, "the synchronous reservation is visible as inFlight before any job exists");
    assert.equal(readCalls, 1, "tick auto-recovery must not start a second forced credential read while the token is reserved");

    let earlyError: unknown;
    try {
      // Let the manual entry pass its post-read checks and enter the delayed save. The tick entry
      // was started while the manual entry was still in its first await.
      reads[0]!.resolve("acct-b@example.test");
      await agSleep(15);
      assert.equal(holdFirstSave, false, "manual retry reached #commit and is paused inside state.commitTransaction");
      reads[1]!.resolve("acct-b@example.test");
      await agSleep(50);
      assert.equal(h.reloadCalls.length, 0, "no job or reload may run while the manual entry still owns the reservation and its save is pending");
    } catch (error) {
      earlyError = error;
    } finally {
      saveGate.resolve();
      reads[0]!.resolve("acct-b@example.test");
      reads[1]!.resolve("acct-b@example.test");
    }
    await manual.catch(() => undefined);
    await auto.catch(() => undefined);
    await engine.waitSettled();
    if (earlyError) throw earlyError;

    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.reloadCalls.length, 1, "exactly one recovery job reloaded the session; no second job overwrote #job");
    assert.equal(engine.inFlight, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("AG-207C/AG-05: manual skip during tick auto-recovery is rejected before its first await and cannot settle underneath the running job", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-207c-tx-skip-race-"));
  try {
    const h = makeHarness(dir);
    h.currentEmail = "acct-b@example.test";
    h.addAgent("s1", "idle", "native-s1");
    h.bridges.get("s1")!.email = "acct-a@example.test";
    const reads = [agDeferred<string | null>(), agDeferred<string | null>()];
    let readCalls = 0;
    const engine = h.createEngine({
      readCurrentEmail: async () => {
        const idx = readCalls++;
        return idx < reads.length ? reads[idx]!.promise : h.currentEmail;
      },
    });
    await engine.initialize();
    await seedAgRecovery(h, "tx-ag-skip-race");

    const auto = engine.maybeAutoRecover();
    await agSleep(15);
    const skip = engine.skipUnverifiedRecovery("tx-ag-skip-race");
    const outcome = await Promise.race([
      skip.then(() => ({ kind: "resolved" as const }), (error: unknown) => ({ kind: "rejected" as const, message: error instanceof Error ? error.message : String(error) })),
      agSleep(40).then(() => ({ kind: "pending" as const, message: "" })),
    ]);
    let earlyError: unknown;
    try {
      assert.equal(engine.inFlight, true, "tick auto-recovery reserves the token synchronously");
      assert.equal(readCalls, 1, "skip must not begin its own forced credential read while the tick owns the token");
      assert.equal(outcome.kind, "rejected", `manual skip must be explicitly rejected while tick owns the token, got ${outcome.kind}`);
      if (outcome.kind === "rejected") assert.match(outcome.message, /正在进行/);
    } catch (error) {
      earlyError = error;
    } finally {
      reads[0]!.resolve("acct-b@example.test");
      reads[1]!.resolve("acct-b@example.test");
    }
    await auto.catch(() => undefined);
    await skip.catch(() => undefined);
    const settled = await engine.waitSettled();
    if (earlyError) throw earlyError;
    assert.equal(settled?.phase, "ready");
    assert.equal(h.reloadCalls.length, 1, "only the tick-started recovery job reloaded the session");
    assert.equal(engine.inFlight, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("AG-207C/AG-05: startSwitch reserves the single-flight token before its first await so a concurrent switch is rejected immediately", { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-207c-tx-switch-race-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    const launchGate = agDeferred<void>();
    let managedCalls = 0;
    const engine = h.createEngine({
      isManagedLaunch: async () => {
        managedCalls++;
        if (managedCalls === 1) await launchGate.promise;
        return true;
      },
    });
    await engine.initialize();

    const first = engine.startSwitch({ id: "tx-ag-first", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    await agSleep(15);
    const second = engine.startSwitch({ id: "tx-ag-second", accountId: "acct-c", targetEmail: "acct-c@example.test", auto: false });
    const outcome = await Promise.race([
      second.then(() => ({ kind: "resolved" as const }), (error: unknown) => ({ kind: "rejected" as const, message: error instanceof Error ? error.message : String(error) })),
      agSleep(40).then(() => ({ kind: "pending" as const, message: "" })),
    ]);
    let earlyError: unknown;
    try {
      assert.equal(engine.inFlight, true, "first startSwitch reserved the token before awaiting isManagedLaunch");
      assert.equal(managedCalls, 1, "second startSwitch must be rejected before it reaches isManagedLaunch");
      assert.equal(outcome.kind, "rejected", `concurrent startSwitch must be rejected immediately, got ${outcome.kind}`);
      if (outcome.kind === "rejected") assert.match(outcome.message, /尚未完成/);
    } catch (error) {
      earlyError = error;
    } finally {
      launchGate.resolve();
    }
    await first.catch(() => undefined);
    await second.catch(() => undefined);
    await engine.waitSettled();
    if (earlyError) throw earlyError;

    const settled = await engine.waitSettled();
    assert.equal(settled?.id, "tx-ag-first");
    assert.equal(settled?.phase, "ready");
    assert.equal(settled?.targetEmail, "acct-b@example.test");
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(engine.inFlight, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("startup crash during pre-write switch enters recovery without rolling back and completes forward via maybeAutoRecover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-crash-forward-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    await h.state.load();
    await h.state.update((draft) => {
      draft.transaction = {
        id: "tx-crash-1",
        accountId: "acct-b",
        targetEmail: "acct-b@example.test",
        priorEmail: "acct-a@example.test",
        originPriorAccountId: "acct-a",
        originPriorEmail: "acct-a@example.test",
        auto: true,
        allowInterrupt: true,
        phase: "switching",
        detail: "interrupted before write",
        ids: ["s1"],
        interruptedIds: [],
        originalNativeIds: { s1: ["native-s1"] },
        outcomes: {},
        startedAt: h.now - 5_000,
      };
    });

    const engine = h.createEngine();
    await engine.initialize();
    await engine.waitSettled();
    assert.equal(engine.transaction?.phase, "recovery");
    assert.equal(h.gateBlocked, true);
    assert.equal(h.currentEmail, "acct-a@example.test");

    await engine.maybeAutoRecover();
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Rule 2 (v0.7.13 contract): runtime-not-ready WITHOUT account evidence stops recoverable, never excludes; native-id-mismatch does not exclude target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-unready-escalate-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-1");
    h.reloadUnreadyEmails = new Set(["acct-b@example.test"]);

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      requiredGroups: ["gemini"],
    });
    const round1 = await engine.waitSettled();
    assert.equal(round1?.phase, "recovery");
    assert.equal(round1?.reloadFailureRounds, 1);
    assert.deepEqual(round1?.excludedAccountIds, []);
    assert.equal(h.fallbackCalls.length, 0);

    // v0.7.13：第 2 轮仍 runtime-not-ready 且无账号级证据 -> 不再排除账号/换号，
    // 停在可恢复状态等待人工核对（旧契约在此排除 acct-b 并兜底 acct-c，已按需求废止）。
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "recovery");
    assert.equal(settled?.reloadFailureRounds, 2);
    assert.deepEqual(settled?.excludedAccountIds, []);
    assert.equal(h.fallbackCalls.length, 0);
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, true);
    assert.match(settled?.detail ?? "", /没有证据表明目标账号本身异常/);

    // 人工核对后运行时恢复（桥就绪于目标账号）-> 重试恢复成功，账号未被排除。
    h.reloadUnreadyEmails = new Set();
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const recovered = await engine.waitSettled();
    assert.equal(recovered?.phase, "ready");
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, false);

    // Native ID mismatch (email matches target, sessionIds differ) must NOT exclude the target account even across 2 rounds.
    h.reloadNativeIdOverrides = { "acct-a@example.test": ["different-native"] };
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    await engine.startSwitch({ accountId: "acct-a", targetEmail: "acct-a@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const afterNative2 = await engine.waitSettled();
    assert.equal(afterNative2?.phase, "recovery");
    assert.deepEqual(afterNative2?.excludedAccountIds ?? [], []);
    assert.equal(h.fallbackCalls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.13 incident replay: runtime-wide auth failure excludes nothing, never fallback-elects, and recovers once the runtime logs in", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-incident-replay-"));
  try {
    const h = makeHarness(dir);
    // 事故形态：切号后 3 个会话同时 "Authentication required"，agy 整体未登录。
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    h.addAgent("s3", "idle", "native-s3", "gemini-4-neon");
    h.reloadFailIds = new Set(["s1", "s2", "s3"]);
    h.reloadFailMessage = "Authentication required";
    h.reloadAuthState = "runtime-auth-failed";

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const stuck = await engine.waitSettled();

    // 停止换号：不排除任何账号、不触发兜底选举、只写了一次凭据。
    assert.equal(stuck?.phase, "recovery");
    assert.deepEqual(stuck?.excludedAccountIds, []);
    assert.equal(h.fallbackCalls.length, 0);
    assert.deepEqual(h.writeCalls, ["acct-b"]);
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, true);
    assert.match(stuck?.detail ?? "", /凭据存储或运行时故障/);
    for (const id of ["s1", "s2", "s3"]) {
      assert.equal(stuck?.outcomes[id]?.reason, "runtime-auth-failed");
      assert.equal(stuck?.outcomes[id]?.verified, false);
    }

    // 自动恢复再试一轮：运行时仍未登录 -> 依旧不排除、不换号。
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const again = await engine.waitSettled();
    assert.equal(again?.phase, "recovery");
    assert.deepEqual(again?.excludedAccountIds, []);
    assert.equal(h.fallbackCalls.length, 0);
    assert.deepEqual(h.writeCalls, ["acct-b"]);

    // 凭据存储修复后（桥能登录目标账号）-> 自动恢复收敛，账号从未被排除。
    h.reloadFailIds = new Set();
    h.reloadAuthState = null;
    h.authEvidenceByAgent.clear();
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const recovered = await engine.waitSettled();
    assert.equal(recovered?.phase, "ready");
    assert.equal(h.gateBlocked, false);
    assert.deepEqual(recovered?.excludedAccountIds, []);
    for (const id of ["s1", "s2", "s3"]) {
      assert.equal(recovered?.outcomes[id]?.verified, true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.13: account verified logged-in but sessions wedged -> isolate sessions only, never exclude the account", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-account-ok-sessions-wedged-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    h.reloadFailIds = new Set(["s1", "s2"]);
    h.reloadAuthState = "authenticated";

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const round1 = await engine.waitSettled();
    assert.equal(round1?.phase, "recovery");
    assert.equal(round1?.reloadFailureRounds, 1);
    assert.deepEqual(round1?.excludedAccountIds, []);

    h.now += 35_000;
    await engine.maybeAutoRecover();
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.equal(h.gateBlocked, false);
    assert.deepEqual(settled?.excludedAccountIds, []);
    assert.equal(h.fallbackCalls.length, 0);
    assert.equal(h.currentEmail, "acct-b@example.test");
    for (const id of ["s1", "s2"]) {
      assert.equal(settled?.outcomes[id]?.skipped, true);
      assert.equal(settled?.outcomes[id]?.reason, "session-reload-failed");
    }
    assert.match(settled?.detail ?? "", /新账号核验登录成功/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.13: same session failing with the same class under two targets stops the fallback chain (session/runtime problem)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-repeated-session-failure-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    // 两个目标账号下桥都报告同一个错误邮箱 -> 同类 login-mismatch 跨账号重复。
    h.reloadEmailOverrides = {
      "acct-b@example.test": "wrong@example.test",
      "acct-c@example.test": "wrong@example.test",
    };

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const settled = await engine.waitSettled();

    // acct-b 因账号级证据（登录邮箱不符）被排除并兜底到 acct-c；acct-c 下同类失败
    // 命中跨账号重复判定 -> 停止换号，acct-c 不再被排除。
    assert.equal(settled?.phase, "recovery");
    assert.deepEqual(settled?.excludedAccountIds, ["acct-b"]);
    assert.equal(h.fallbackCalls.length, 1);
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.match(settled?.detail ?? "", /重复出现同类恢复失败/);
    assert.deepEqual(settled?.sessionFailureLedger?.s1, [
      { target: "acct-b@example.test", reason: "login-mismatch" },
      { target: "acct-c@example.test", reason: "login-mismatch" },
    ]);

    // 自动恢复不再继续换号。
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const again = await engine.waitSettled();
    assert.equal(again?.phase, "recovery");
    assert.deepEqual(again?.excludedAccountIds, ["acct-b"]);
    assert.equal(h.fallbackCalls.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.13: account-level auth evidence (invalid_grant/banned/validation) still excludes the target and falls back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-account-auth-error-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.reloadFailIds = new Set(["s1"]);
    h.reloadAuthState = "account-auth-error";
    // 账号级证据只属于 acct-b：兜底切到 acct-c 后故障解除，验证排除+兜底链路收敛。
    h.reloadHook = (_id, email) => {
      if (email === "acct-c@example.test") {
        h.reloadFailIds = new Set();
        h.reloadAuthState = null;
        h.authEvidenceByAgent.clear();
      }
    };

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.deepEqual(settled?.excludedAccountIds, ["acct-b"]);
    assert.equal(h.fallbackCalls[0]?.reason, "target-auth-failed");
    assert.equal(settled?.exclusionReasons?.["acct-b"], "target-auth-failed");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Rule 2: post-write login-mismatch during maybeAutoRecover immediately excludes target and switches to fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-recover-mismatch-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-1");
    h.reloadFailIds = new Set(["s1"]);

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      requiredGroups: ["gemini"],
    });
    const round1 = await engine.waitSettled();
    assert.equal(round1?.phase, "recovery");
    assert.equal(round1?.reloadFailureRounds, 1);

    // Reload now connects to a mismatched email during maybeAutoRecover -> must immediately exclude acct-b and switch to acct-c!
    h.reloadFailIds = new Set();
    h.reloadEmailOverrides = { "acct-b@example.test": "stale-login@example.test" };
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.deepEqual(settled?.excludedAccountIds, ["acct-b"]);
    assert.equal(h.fallbackCalls[0]?.reason, "target-auth-failed");

    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("non-blocking retryRecovery, null-credential recovery, and manual switch auto-recovery all converge forward", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-retry-null-manual-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.writeClearToNullIds = new Set(["acct-b"]);
    const engine = h.createEngine();
    await engine.initialize();

    // 1) Write clears OS credential to null -> transient retry fails again -> excludes acct-b; fallbackMode="none" lands in recovery while current === null.
    h.fallbackMode = "none";
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    const stuckNull = await engine.waitSettled();
    assert.equal(stuckNull?.phase, "recovery");
    assert.equal(h.currentEmail, null);
    assert.ok(stuckNull?.excludedAccountIds?.includes("acct-b"));

    // 2) Manual retryRecovery returns non-blockingly while electFallbackTarget runs in background, then settles on acct-c!
    h.fallbackMode = "default";
    h.fallbackDelayMs = 40;
    await engine.retryRecovery();
    assert.equal(engine.inFlight, true);
    const recoveredByRetry = await engine.waitSettled();
    assert.equal(recoveredByRetry?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");

    // 3) Manual switch (auto: false) entering recovery from external close failure also auto-recovers via maybeAutoRecover!
    h.fallbackDelayMs = 0;
    h.closeBehavior = "fail";
    await engine.startSwitch({ accountId: "acct-a", targetEmail: "acct-a@example.test", auto: false });
    const manualRecovery = await engine.waitSettled();
    assert.equal(manualRecovery?.phase, "recovery");
    assert.equal(manualRecovery?.auto, false);

    h.closeBehavior = "succeed";
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const manualConverged = await engine.waitSettled();
    assert.equal(manualConverged?.phase, "ready");
    assert.equal(h.currentEmail, "acct-a@example.test");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("canCancel and cancelWaiting reject cancellation after turn interruption, retry, or fallback exclusion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-cancel-boundary-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-1");
    h.uncancelableCallsRemaining.set("s1", 1);

    const engine = h.createEngine();
    await engine.initialize();
    await h.state.update((draft) => {
      draft.transaction = {
        id: "tx-pre-interrupt",
        accountId: "acct-b",
        targetEmail: "acct-b@example.test",
        priorEmail: "acct-a@example.test",
        originPriorAccountId: "acct-a",
        originPriorEmail: "acct-a@example.test",
        excludedAccountIds: [],
        attemptCount: 1,
        reloadFailureRounds: 0,
        auto: true,
        allowInterrupt: true,
        phase: "draining",
        detail: "draining",
        ids: [],
        interruptedIds: [],
        originalNativeIds: {},
        outcomes: {},
        startedAt: h.now,
      };
    });
    assert.equal(engine.canCancel, true);

    await h.state.update((draft) => {
      draft.transaction!.interruptedIds = ["s1"];
    });
    assert.equal(engine.canCancel, false);
    assert.equal(await engine.cancelWaiting(), false);

    await h.state.update((draft) => {
      draft.transaction!.interruptedIds = [];
      draft.transaction!.attemptCount = 2;
    });
    assert.equal(engine.canCancel, false);
    assert.equal(await engine.cancelWaiting(), false);

    await h.state.update((draft) => {
      draft.transaction!.attemptCount = 1;
      draft.transaction!.excludedAccountIds = ["acct-b"];
    });
    assert.equal(engine.canCancel, false);
    assert.equal(await engine.cancelWaiting(), false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("maybeAutoRecover skips tick on transient readCurrentEmail error instead of treating it as null credential, and post-write verify read error does not wrongly exclude target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-read-err-guard-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadFailIds = new Set(["s2"]);

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");
    assert.equal(h.writeCalls.length, 1);

    // Part A: Transient readCurrentEmail throw during maybeAutoRecover must skip tick WITHOUT restarting switch or closing s1!
    h.readEmailFailRemaining = 1;
    await engine.maybeAutoRecover();
    assert.equal(engine.transaction?.phase, "recovery");
    assert.equal(h.writeCalls.length, 1);
    assert.equal(h.bridges.has("s1"), true);

    // Next attempt reads cleanly and reloads only s2 -> ready!
    h.reloadFailIds = new Set();
    h.reloadCalls.length = 0;
    h.now += 35_000;
    await engine.maybeAutoRecover();
    assert.equal((await engine.waitSettled())?.phase, "ready");
    assert.deepEqual(h.reloadCalls, ["s2"]);

    // Part B: Transient readCurrentEmail throw right after writing acct-c must retry non-target instead of excluding acct-c!
    h.failReadAfterWriteIds = new Set(["acct-c"]);
    await engine.startSwitch({ accountId: "acct-c", targetEmail: "acct-c@example.test", auto: true });
    const converged = await engine.waitSettled();
    assert.equal(converged?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.deepEqual(converged?.excludedAccountIds, []);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("maybeAutoRecover holds engine.inFlight while sampling fallback candidates in targetExcluded recovery and preserves detail when none available", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-recover-inflight-lock-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.writeBehavior = "definite-target-error";
    h.fallbackMode = "none";

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const stuck = await engine.waitSettled();
    assert.equal(stuck?.phase, "recovery");
    assert.deepEqual(stuck?.excludedAccountIds, ["acct-b"]);
    const initialDetail = stuck?.detail;

    // While electFallbackTarget is sleeping, engine.inFlight MUST be true so concurrent retryRecovery is rejected!
    h.fallbackDelayMs = 40;
    h.now += 35_000;
    const recoverPromise = engine.maybeAutoRecover();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(engine.inFlight, true);
    await assert.rejects(() => engine.retryRecovery(), /正在进行/);

    await recoverPromise;
    assert.equal(engine.transaction?.phase, "recovery");
    assert.equal(engine.transaction?.detail, initialDetail);

    // Once fallback becomes available, next auto-recovery converges forward to acct-c.
    h.writeBehavior = "succeed";
    h.fallbackMode = "default";
    h.fallbackDelayMs = 0;
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const converged = await engine.waitSettled();
    assert.equal(converged?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("softSwitch completes seamlessly when all sessions are idle and propagates softSwitch freshness option", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-soft-idle-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      softSwitch: true,
      requiredGroups: ["gemini"],
    });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(tx?.softSwitch, true);
    assert.equal(tx?.allowInterrupt, false);
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, false);
    assert.equal(h.cancelCalls.length, 0);
    assert.equal(h.state.current.pendingResumes.length, 0);
    assert.deepEqual(h.freshCheckArgs.at(-1), {
      accountId: "acct-b",
      requiredGroups: ["gemini"],
      softSwitch: true,
    });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.1: an idle-looking session that waits on work, runs background work or needs a permission blocks the idle pre-switch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-soft-guard-"));
  try {
    const h = makeHarness(dir);
    // The session's lifecycle status is `idle` on every host; only the 0.21.4 idle-guard fields differ.
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();

    for (const [label, guard] of [
      ["waitingOn > 0", { waitingOn: 2 }],
      ["backgroundWorkCount > 0", { backgroundWorkCount: 1 }],
      ["attentionReason === permission", { attentionReason: "permission" }],
    ] as const) {
      h.sessionGuard = { s2: guard };
      await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, softSwitch: true, requiredGroups: ["gemini"] });
      const tx = await engine.waitSettled();
      assert.equal(tx?.phase, "canceled", label);
      assert.match(tx?.detail ?? "", /已放弃本次空闲预切换/, label);
      // Aborted before anything was touched: no interrupt, no credential write, no gate lock, no fallback.
      assert.equal(h.cancelCalls.length, 0, label);
      assert.equal(h.writeCalls.length, 0, label);
      assert.equal(h.gateBlocked, false, label);
      assert.equal(h.fallbackCalls.length, 0, label);
      assert.equal(h.currentEmail, "acct-a@example.test", label);
    }

    // The final instantaneous idle check right before the bridges shut down honours the same guard:
    // the drain loop's first read sees idle sessions, the next read sees a pending approval.
    h.sessionGuard = {};
    const before = h.listSessionsCallCount;
    h.listSessionsHook = (callIndex) => {
      if (callIndex - before >= 2) h.sessionGuard = { s1: { attentionReason: "permission" } };
    };
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, softSwitch: true, requiredGroups: ["gemini"] });
    const lateAbort = await engine.waitSettled();
    assert.equal(lateAbort?.phase, "canceled");
    assert.match(lateAbort?.detail ?? "", /已放弃本次空闲预切换/);
    assert.equal(h.writeCalls.length, 0);
    assert.equal(h.currentEmail, "acct-a@example.test");

    // Control: with the guard fields clear the same switch completes.
    h.listSessionsHook = null;
    h.sessionGuard = {};
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, softSwitch: true, requiredGroups: ["gemini"] });
    const ready = await engine.waitSettled();
    assert.equal(ready?.phase, "ready");
    assert.equal(h.currentEmail, "acct-b@example.test");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("softSwitch aborts cleanly as canceled without interrupting, writing credentials, locking gate, or entering recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-soft-abort-"));
  try {
    const h = makeHarness(dir);
    const engine = h.createEngine();
    await engine.initialize();

    // 1) Running session -> immediate cancel without calling cancelAgent
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "turn-1");
    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      softSwitch: true,
      requiredGroups: ["gemini"],
    });
    const busyAbort = await engine.waitSettled();
    assert.equal(busyAbort?.phase, "canceled");
    assert.equal(h.gateBlocked, false);
    assert.equal(h.cancelCalls.length, 0);
    assert.equal(h.writeCalls.length, 0);
    assert.equal(h.currentEmail, "acct-a@example.test");

    // 2) External unmanaged AGY process -> immediate cancel
    h.agents.get("s1")!.status = "idle";
    h.agents.get("s1")!.activeTurn = null;
    h.bridges.get("s1")!.busy = false;
    h.externalAgyPids = [8888];
    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      softSwitch: true,
      requiredGroups: ["gemini"],
    });
    const extAbort = await engine.waitSettled();
    assert.equal(extAbort?.phase, "canceled");
    assert.equal(h.gateBlocked, false);
    assert.equal(h.writeCalls.length, 0);

    // 3) Target freshness fails -> immediate cancel without fallback or recovery
    h.externalAgyPids = [];
    h.targetFresh = false;
    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      softSwitch: true,
      requiredGroups: ["gemini"],
    });
    const staleAbort = await engine.waitSettled();
    assert.equal(staleAbort?.phase, "canceled");
    assert.equal(h.gateBlocked, false);
    assert.equal(h.writeCalls.length, 0);
    assert.equal(h.fallbackCalls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reconcileQuotaNotices confirms at <= 5% remaining and disproves with fresh healthy readings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-notice-reconcile-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();

    await engine.recordQuotaStop({
      agentId: "s1",
      turnId: "turn-notice-1",
      origin: "quota-notice",
      nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test",
      modelId: "gemini-4-neon",
      timelineSeqEnd: 10,
    });
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, false);

    // A fresh healthy 50% reading observed after the notice disproves it (removed, never confirmed).
    h.setQuota("acct-a", 0.50, 0.8);
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(h.state.current.pendingResumes.length, 0);

    // Low 3% reading confirms immediately (<= 5% threshold).
    await engine.recordQuotaStop({
      agentId: "s1",
      turnId: "turn-notice-2",
      origin: "quota-notice",
      nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test",
      modelId: "gemini-4-neon",
      timelineSeqEnd: 10,
    });
    h.setQuota("acct-a", 0.03, 0.8);
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reconcileQuotaNotices: stale cache forces a live verification; live failure keeps the notice; newer turns do not flush it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-notice-live-verify-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "turn-new");
    let freshCalls = 0;
    let liveQuota: NormalizedAccountQuota | undefined;
    let liveFails = false;
    const engine = h.createEngine({
      getCachedQuota: () => staleCache,
      fetchFreshQuota: async () => {
        freshCalls++;
        if (liveFails || !liveQuota) throw new Error("read failed");
        return liveQuota;
      },
    });
    await engine.initialize();

    const noticeAt = h.now;
    // Cache observed BEFORE the notice and older than 3 minutes: it can neither confirm nor veto.
    const staleCache: NormalizedAccountQuota = {
      fetchedAt: noticeAt - 10 * 60_000,
      tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
      groups: [{
        groupId: "gemini", name: "Gemini Models",
        w5h: { remaining: 0.6, resetAt: noticeAt + 3_600_000, observedAt: noticeAt - 10 * 60_000 },
        weekly: { remaining: 0.8, resetAt: noticeAt + 86_400_000, observedAt: noticeAt - 10 * 60_000 },
      }],
    };
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-notice-1", origin: "quota-notice", nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
    });

    // 1) Stale cache must trigger a live read; a failing live read keeps the notice unconfirmed.
    liveFails = true;
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(freshCalls, 1);
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, false);

    // 2) A newer turn in the same session must NOT flush the unconfirmed notice.
    h.agents.get("s1")!.entries.push({ turnId: "turn-newer", seqEnd: 20, item: { type: "user_message" } });
    liveFails = true;
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(h.state.current.pendingResumes.length, 1);
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, false);

    // 3) Live fresh zero reading confirms without any manual refresh.
    liveFails = false;
    liveQuota = {
      fetchedAt: h.now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
      groups: [{
        groupId: "gemini", name: "Gemini Models",
        w5h: { remaining: 0, resetAt: h.now + 3_600_000, observedAt: h.now },
        weekly: { remaining: 0.4, resetAt: h.now + 86_400_000, observedAt: h.now },
      }],
    };
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reconciles pre-commit softSwitch draining at startup as canceled instead of locking into recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-soft-startup-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    await h.state.load();
    await h.state.update((draft) => {
      draft.transaction = {
        id: "tx-soft-startup",
        accountId: "acct-b",
        targetEmail: "acct-b@example.test",
        priorEmail: "acct-a@example.test",
        originPriorAccountId: "acct-a",
        originPriorEmail: "acct-a@example.test",
        excludedAccountIds: [],
        attemptCount: 1,
        reloadFailureRounds: 0,
        auto: true,
        allowInterrupt: false,
        softSwitch: true,
        phase: "draining",
        detail: "soft switching",
        ids: [],
        interruptedIds: [],
        originalNativeIds: {},
        outcomes: {},
        startedAt: h.now - 1_000,
      };
    });

    const engine = h.createEngine();
    await engine.initialize();
    await engine.waitSettled();
    assert.equal(engine.transaction?.phase, "canceled");
    assert.equal(h.gateBlocked, false);
    assert.equal(h.currentEmail, "acct-a@example.test");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("softSwitch upgrades allowInterrupt to true after entering switching so post-commit retries finish forward", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-soft-upgrade-interrupt-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    let closeCalls = 0;
    let gateBlocked = false;
    const txEngine = new SwitchEngine({
      state: h.state,
      now: () => h.now,
      sleep: async (ms) => { h.now += ms; },
      readCurrentEmail: async () => h.currentEmail,
      writeAccountCredential: async (id) => {
        h.writeCalls.push(id);
        h.currentEmail = `${id}@example.test`;
      },
      listAgyPids: async () => [...h.bridges.values()].map((b) => b.childPid).filter((p): p is number => p !== null),
      isManagedLaunch: async () => true,
      bridges: () => [...h.bridges.values()],
      closeBridges: async () => {
        closeCalls++;
        if (closeCalls === 1) {
          // Make s1 busy before retry runs!
          const a = h.agents.get("s1")!;
          a.status = "running";
          a.activeTurn = { turnId: "t-mid", startedAt: "2026-11-26T06:00:00.000Z" };
          h.bridges.get("s1")!.busy = true;
          throw new Error("transient close failure");
        }
        h.bridges.clear();
      },
      listSessions: async () => [...h.agents.values()].map((a) => ({
        id: a.id, title: a.title, status: a.status, archived: Boolean(a.archivedAt), modelId: a.model ?? undefined,
      })),
      fetchAgent: async (id) => h.agents.get(id) ?? null,
      fetchTailTimeline: async (id) => {
        const a = h.agents.get(id);
        return { agent: a ?? null, entries: a?.entries ?? [] };
      },
      cancelAgent: async (id) => {
        h.cancelCalls.push(id);
        const a = h.agents.get(id);
        if (a) { a.status = "idle"; a.activeTurn = null; }
        const b = h.bridges.get(id);
        if (b) b.busy = false;
      },
      reloadAgent: async (id) => {
        h.reloadCalls.push(id);
        const a = h.agents.get(id)!;
        a.status = "idle";
        h.bridges.set(id, {
          agentId: id,
          bridgePid: 4000,
          childPid: 5000,
          email: h.currentEmail,
          busy: false,
          ready: true,
          starting: false,
          sessionIds: [`native-${id}`],
        });
      },
      sendResumeMessage: async (agentId, messageId, text) => {
        h.sentMessages.push({ agentId, messageId, text });
        const a = h.agents.get(agentId)!;
        a.entries.push({ turnId: "resume-1", seqEnd: 99, item: { type: "user_message", clientMessageId: messageId } });
        a.entries.push({ turnId: "resume-1", seqEnd: 100, item: { type: "assistant_message" } });
      },
      getAccountByEmail: (email) => [
        { id: "acct-a", email: "acct-a@example.test", needsAuth: false },
        { id: "acct-b", email: "acct-b@example.test", needsAuth: false },
      ].find((a) => a.email === email),
      fetchFreshQuota: async () => ({
        fetchedAt: h.now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
        groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining: 0.9, resetAt: h.now + 3_600_000, observedAt: h.now }, weekly: { remaining: 0.9, resetAt: h.now + 86_400_000, observedAt: h.now } }],
      }),
      getCachedQuota: () => ({
        fetchedAt: h.now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
        groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining: 0.9, resetAt: h.now + 3_600_000, observedAt: h.now }, weekly: { remaining: 0.9, resetAt: h.now + 86_400_000, observedAt: h.now } }],
      }),
      isTargetFreshForSwitch: async () => true,
    });

    await txEngine.initialize();
    await txEngine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      softSwitch: true,
      requiredGroups: ["gemini"],
    });
    const tx = await txEngine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(tx?.allowInterrupt, true);
    assert.equal(gateBlocked, false);
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.deepEqual(h.cancelCalls, ["s1"]);
    await txEngine.processResumes();
    assert.equal(h.sentMessages.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("softSwitch fallback uses hard > 0% freshness instead of 20% soft threshold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-soft-fallback-threshold-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.targetFresh = "by-group";
    h.writeFailIds = new Set(["acct-b"]);
    h.setQuota("acct-c", 0.15, 0.5); // 15% < 20% soft threshold, yet > 0% hard threshold!

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      auto: true,
      softSwitch: true,
      requiredGroups: ["gemini"],
    });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(h.currentEmail, "acct-c@example.test");
    assert.deepEqual(h.writeCalls, ["acct-b", "acct-c"]);
    assert.equal(h.freshCheckArgs[0]?.accountId, "acct-b");
    assert.equal(h.freshCheckArgs[0]?.softSwitch, true);
    assert.equal(h.freshCheckArgs[1]?.accountId, "acct-c");
    assert.equal(Boolean(h.freshCheckArgs[1]?.softSwitch), false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("classifyReloadError distinguishes workspace-missing, session-missing and transient reload failures", () => {
  // workspace-missing: explicit phrase (case-insensitive), ENOENT + directory context, ENOTDIR + cwd.
  assert.equal(classifyReloadError(new Error("Working directory does not exist (ENOENT)")), "workspace-missing");
  assert.equal(classifyReloadError(new Error("WORKING DIRECTORY DOES NOT EXIST")), "workspace-missing");
  assert.equal(classifyReloadError(new Error("ENOENT: no such file or directory, stat 'C:\\gone'")), "workspace-missing");
  assert.equal(classifyReloadError(new Error("spawn ENOENT while resolving cwd")), "workspace-missing");
  assert.equal(classifyReloadError(new Error("ENOTDIR: not a directory, cwd '/gone'")), "workspace-missing");
  // Bare ENOENT/ENOTDIR without directory context stays a transient reload failure.
  assert.equal(classifyReloadError(new Error("spawn ENOENT")), "reload-failed");
  assert.equal(classifyReloadError(new Error("ENOTDIR: not a directory")), "reload-failed");
  // session-missing phrases.
  assert.equal(classifyReloadError(new Error("Agent not found: s1")), "session-missing");
  assert.equal(classifyReloadError(new Error("session not found")), "session-missing");
  assert.equal(classifyReloadError(new Error("unknown agent")), "session-missing");
  assert.equal(classifyReloadError(new Error("no such agent")), "session-missing");
  assert.equal(classifyReloadError(new Error("Paseo 未确认会话重载。")), "session-missing");
  assert.equal(classifyReloadError(new Error("socket timeout")), "reload-failed");

  // DaemonRpcError shape: the human-facing userMessage carries the real reason.
  const rpcError = Object.assign(new Error("Request failed requestType=agent.reload"), {
    name: "DaemonRpcError",
    userMessage: "Working directory does not exist",
    code: "reload_failed",
  });
  assert.equal(classifyReloadError(rpcError), "workspace-missing");

  // code and one cause level are inspected too.
  assert.equal(classifyReloadError(Object.assign(new Error("request failed"), { code: "ENOENT", cause: new Error("stat working directory") })), "workspace-missing");
  assert.equal(classifyReloadError(Object.assign(new Error("outer"), { cause: new Error("Agent not found") })), "session-missing");
  assert.equal(classifyReloadError(Object.assign(new Error("outer"), { cause: { userMessage: "working directory does not exist" } })), "workspace-missing");

  // Circular cause, throwing getters, and non-object throws must not crash.
  const circular = new Error("boom");
  (circular as { cause?: unknown }).cause = circular;
  assert.equal(classifyReloadError(circular), "reload-failed");
  const hostile = { get message(): string { throw new Error("getter"); }, get cause(): unknown { throw new Error("getter"); } };
  assert.equal(classifyReloadError(hostile), "reload-failed");
  assert.equal(classifyReloadError("Working directory does not exist"), "workspace-missing");
  assert.equal(classifyReloadError(null), "reload-failed");
  assert.equal(classifyReloadError(undefined), "reload-failed");
  assert.equal(classifyReloadError(42), "reload-failed");
});

test("workspace-missing session without a live bridge is skipped, unlocks sending, and resumes healthy sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-ws-missing-partial-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "turn-1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    h.reloadWorkspaceMissingIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(h.gateBlocked, false);
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.deepEqual(tx?.excludedAccountIds, []);
    assert.equal(h.fallbackCalls.length, 0);
    assert.equal(tx?.outcomes["s1"]?.verified, true);
    assert.equal(tx?.outcomes["s2"]?.skipped, true);
    assert.equal(tx?.outcomes["s2"]?.verified, false);
    assert.equal(tx?.outcomes["s2"]?.reason, "workspace-missing");
    assert.equal(tx?.detail, "已切换账号并核对 1 个有效会话；1 个会话因工作目录不存在已跳过重载。");

    // The healthy interrupted session still resumes on the new account.
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.agentId, "s1");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("sole session reporting ENOENT auto-skips without ever excluding the target or switching accounts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-ws-missing-all-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.reloadWorkspaceMissingIds = new Set(["s1"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(tx?.outcomes["s1"]?.skipped, true);
    assert.equal(tx?.detail, "已切换账号；1 个会话因工作目录不存在已跳过重载。");
    assert.deepEqual(tx?.excludedAccountIds, []);
    assert.equal(tx?.reloadFailureRounds, 0);
    assert.equal(h.fallbackCalls.length, 0);
    assert.deepEqual(h.writeCalls, ["acct-b"]);
    assert.equal(h.currentEmail, "acct-b@example.test");
    assert.equal(h.gateBlocked, false);

    // Auto recovery has nothing left to do and must not rewrite credentials or exclude anyone.
    await engine.maybeAutoRecover();
    assert.equal(engine.transaction?.phase, "ready");
    assert.deepEqual(h.writeCalls, ["acct-b"]);
    assert.equal(h.fallbackCalls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("workspace-missing with a surviving old-account bridge keeps protection instead of auto-skipping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-ws-missing-bridge-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.reloadWorkspaceMissingIds = new Set(["s1"]);
    h.survivingBridgeIds = new Set(["s1"]);
    h.bridges.get("s1")!.childPid = null; // bridge process alive, agy child already exited
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "recovery");
    assert.equal(tx?.outcomes["s1"]?.skipped, undefined);
    assert.equal(tx?.outcomes["s1"]?.verified, false);
    assert.equal(tx?.outcomes["s1"]?.reason, "workspace-missing");
    assert.equal(tx?.outcomes["s1"]?.email, "acct-a@example.test");
    assert.deepEqual(tx?.excludedAccountIds, []);
    assert.equal(tx?.reloadFailureRounds, 0);
    assert.equal(h.fallbackCalls.length, 0);
    assert.equal(h.gateBlocked, true);

    // Even a second round must not exclude the target while the only failure is workspace-missing.
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const round2 = await engine.waitSettled();
    assert.equal(round2?.phase, "recovery");
    assert.deepEqual(round2?.excludedAccountIds ?? [], []);
    assert.equal(round2?.reloadFailureRounds, 0);
    assert.equal(h.fallbackCalls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("recovery prunes an archived failed session on the next maybeAutoRecover and unlocks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-prune-archived-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const stuck = await engine.waitSettled();
    assert.equal(stuck?.phase, "recovery");
    assert.deepEqual(stuck?.ids, ["s1", "s2"]);

    h.agents.get("s2")!.archivedAt = "2026-11-26T06:05:00.000Z";
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.deepEqual(settled?.ids, ["s1"]);
    assert.equal(settled?.outcomes["s2"], undefined);
    assert.equal(settled?.originalNativeIds["s2"], undefined);
    assert.equal(h.gateBlocked, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("retryRecovery prunes deleted failed sessions, while transient list/fetch failures never prune", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-prune-deleted-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");

    // Transient list failure: s2 stays in the transaction (no wrongful pruning).
    h.agents.delete("s2");
    h.listSessionsFailRemaining = 1;
    await engine.retryRecovery();
    const kept = await engine.waitSettled();
    assert.equal(kept?.phase, "recovery");
    assert.deepEqual(kept?.ids, ["s1", "s2"]);

    // Transient fetchAgent failure also keeps the ID.
    h.fetchAgentFailRemaining = 1;
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const kept2 = await engine.waitSettled();
    assert.equal(kept2?.phase, "recovery");
    assert.deepEqual(kept2?.ids, ["s1", "s2"]);

    // A clean read proves s2 is gone -> pruned and unlocked.
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.deepEqual(settled?.ids, ["s1"]);
    assert.equal(settled?.outcomes["s2"], undefined);
    assert.equal(h.gateBlocked, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reload reporting a missing session prunes the ID after fetchAgent confirms it is gone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-session-missing-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadSessionMissingIds = new Set(["s2"]);
    h.fetchAgentNullIds = new Set(["s2"]); // listed by daemon, but the agent record is gone
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.deepEqual(tx?.ids, ["s1"]);
    assert.equal(tx?.outcomes["s2"], undefined);
    assert.equal(tx?.originalNativeIds["s2"], undefined);
    assert.deepEqual(tx?.excludedAccountIds, []);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("startSwitch after recovery does not glue archived session IDs into the new transaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-no-dead-inherit-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const stuck = await engine.waitSettled();
    assert.equal(stuck?.phase, "recovery");
    assert.deepEqual(stuck?.ids, ["s1", "s2"]);

    // User archives the wedged session, then starts a fresh switch to acct-c.
    h.agents.get("s2")!.archivedAt = "2026-11-26T06:05:00.000Z";
    h.reloadFailIds = new Set();
    h.reloadCalls.length = 0;
    await engine.startSwitch({ accountId: "acct-c", targetEmail: "acct-c@example.test", auto: true });
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.equal(settled?.ids.includes("s2"), false);
    assert.equal(settled?.outcomes["s2"], undefined);
    assert.equal(settled?.originalNativeIds["s2"], undefined);
    assert.deepEqual(h.reloadCalls, ["s1"]);
    assert.equal(h.currentEmail, "acct-c@example.test");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("startSwitch drops previously skipped IDs and never re-inherits dead skipped sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-no-skipped-inherit-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.addAgent("s3", "idle", "native-s3");
    h.reloadWorkspaceMissingIds = new Set(["s2"]);
    h.reloadFailIds = new Set(["s3"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const stuck = await engine.waitSettled();
    assert.equal(stuck?.phase, "recovery");
    assert.equal(stuck?.outcomes["s2"]?.skipped, true);

    // The skipped session is deleted by the user; the failed one is fixed. A new switch must
    // neither inherit the skipped ID nor the dead session.
    h.agents.delete("s2");
    h.reloadFailIds = new Set();
    h.reloadCalls.length = 0;
    await engine.startSwitch({ accountId: "acct-c", targetEmail: "acct-c@example.test", auto: true });
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.deepEqual([...settled!.ids].sort(), ["s1", "s3"]);
    assert.equal(settled?.outcomes["s2"], undefined);
    assert.deepEqual([...h.reloadCalls].sort(), ["s1", "s3"]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("skipUnverifiedRecovery unlocks sending, marks remaining sessions skipped, and guards stale operations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-skip-success-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const stuck = await engine.waitSettled();
    assert.equal(stuck?.phase, "recovery");

    // Stale operationId is rejected without changing state.
    await assert.rejects(() => engine.skipUnverifiedRecovery("tx-other"), /切换操作已变化，请刷新后重试。/);
    assert.equal(engine.transaction?.phase, "recovery");

    await engine.skipUnverifiedRecovery(stuck!.id);
    const tx = engine.transaction;
    assert.equal(tx?.phase, "ready");
    assert.equal(h.gateBlocked, false);
    assert.equal(tx?.detail, "已跳过异常会话并恢复本机消息发送。");
    assert.equal(tx?.reloadFailureRounds, 0);
    assert.ok(tx?.completedAt);
    assert.equal(tx?.outcomes["s1"]?.verified, true);
    assert.equal(tx?.outcomes["s2"]?.skipped, true);
    assert.equal(tx?.outcomes["s2"]?.verified, false);
    assert.equal(tx?.outcomes["s2"]?.reason, "reload-failed");
    assert.deepEqual(tx?.excludedAccountIds, []);

    // No recovery left -> further skips are rejected.
    await assert.rejects(() => engine.skipUnverifiedRecovery(), /当前没有需要恢复的切换。/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("skipUnverifiedRecovery refuses when the machine is not on the target account or the target is excluded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-skip-refuse-login-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.reloadFailIds = new Set(["s1"]);
    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");

    // External login change away from the target -> refuse and stay locked.
    h.currentEmail = "acct-c@example.test";
    await assert.rejects(() => engine.skipUnverifiedRecovery(), /当前本机登录尚未切换到目标账号，无法直接跳过恢复。/);
    assert.equal(engine.transaction?.phase, "recovery");
    assert.equal(h.gateBlocked, true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("skipUnverifiedRecovery refuses when the target account was already excluded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-skip-refuse-excluded-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.reloadEmailOverrides = { "acct-b@example.test": "wrong@example.test" };
    h.fallbackMode = "none";
    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const stuck = await engine.waitSettled();
    assert.equal(stuck?.phase, "recovery");
    assert.ok(stuck?.excludedAccountIds?.includes("acct-b"));
    assert.equal(h.currentEmail, "acct-b@example.test");
    await assert.rejects(() => engine.skipUnverifiedRecovery(), /当前本机登录尚未切换到目标账号，无法直接跳过恢复。/);
    assert.equal(engine.transaction?.phase, "recovery");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("skipUnverifiedRecovery refuses while an anomalous session still runs in an old-account bridge", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-skip-refuse-bridge-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");

    // An old-account bridge reappears for the failed session.
    h.bridges.set("s2", {
      agentId: "s2", bridgePid: 9999, childPid: null,
      email: "acct-a@example.test", busy: false, ready: true, starting: false,
      sessionIds: ["native-s2"],
    });
    await assert.rejects(() => engine.skipUnverifiedRecovery(), /仍有异常会话运行在旧账号进程中，请先关闭或重启这些会话后再解锁。/);
    assert.equal(engine.transaction?.phase, "recovery");
    assert.equal(h.gateBlocked, true);

    // Once that bridge is gone the same call succeeds.
    h.bridges.delete("s2");
    await engine.skipUnverifiedRecovery();
    assert.equal(engine.transaction?.phase, "ready");
    assert.equal(h.gateBlocked, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("skipUnverifiedRecovery prunes archived sessions before deciding and unlocks cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-skip-prune-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.addAgent("s2", "idle", "native-s2");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");

    h.agents.get("s2")!.archivedAt = "2026-11-26T06:05:00.000Z";
    await engine.skipUnverifiedRecovery();
    const tx = engine.transaction;
    assert.equal(tx?.phase, "ready");
    assert.deepEqual(tx?.ids, ["s1"]);
    assert.equal(tx?.outcomes["s2"], undefined);
    assert.equal(tx?.detail, "已跳过异常会话并恢复本机消息发送。");
    assert.equal(h.gateBlocked, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("maybeAutoRecover backs off 10s/20s/30s then exponentially to a 5m cap while retryRecovery stays immediate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-recover-backoff-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1");
    h.writeBehavior = "definite-target-error";
    h.fallbackMode = "none";
    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const stuck = await engine.waitSettled();
    assert.equal(stuck?.phase, "recovery");
    assert.ok(stuck?.excludedAccountIds?.includes("acct-b"));

    const base = h.now;
    const tick = async (offsetMs: number, expectProceed: boolean) => {
      h.now = base + offsetMs;
      const before = h.fallbackCalls.length;
      await engine.maybeAutoRecover();
      await engine.waitSettled();
      assert.equal(h.fallbackCalls.length > before, expectProceed, `attempt at +${offsetMs}ms`);
    };

    await tick(0, true);        // count 1 -> next at +10s
    await tick(9_000, false);
    await tick(10_000, true);   // count 2 -> next at +30s
    await tick(29_000, false);
    await tick(30_000, true);   // count 3 -> next at +60s
    await tick(59_000, false);
    await tick(60_000, true);   // count 4 -> exponential 60s -> next at +120s
    await tick(119_000, false);
    await tick(120_000, true);  // count 5 -> 120s -> next at +240s
    await tick(239_000, false);
    await tick(240_000, true);  // count 6 -> 240s -> next at +480s
    await tick(479_000, false);
    await tick(480_000, true);  // count 7 -> capped 300s -> next at +780s
    await tick(779_000, false);
    await tick(780_000, true);  // count 8 -> capped 300s

    // Manual retry ignores the backoff window entirely.
    const before = h.fallbackCalls.length;
    await engine.retryRecovery();
    await engine.waitSettled();
    assert.ok(h.fallbackCalls.length > before);
    assert.equal(engine.transaction?.phase, "recovery");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("processResumes surfaces workspace-missing as needs-user-check with a Chinese error instead of spinning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-resume-ws-missing-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.currentEmail = "acct-b@example.test";
    h.setQuota("acct-b", 0.9, 0.9);
    h.bridges.delete("s1");
    h.reloadWorkspaceMissingIds = new Set(["s1"]);
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1",
      turnId: "t-1",
      origin: "quota-error",
      nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test",
      modelId: "gemini-4-neon",
      timelineSeqEnd: 10,
    });

    await engine.processResumes();
    const row = h.state.current.pendingResumes[0];
    assert.equal(row?.dispatchState, "needs-user-check");
    assert.equal(row?.lastError, "会话工作目录不存在，无法自动续跑，请修复目录后手动补发或归档会话。");
    assert.equal(h.sentMessages.length, 0);

    // Subsequent ticks must not keep retrying the wedged resume.
    h.reloadCalls.length = 0;
    await engine.processResumes();
    assert.deepEqual(h.reloadCalls, []);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("gate-rejected error session during draining is still reloaded via seenBridgedIds (orphan regression)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-drain-error-orphan-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "turn-1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    // Simulate the 18:15 incident: a healthy idle session receives a gate rejection mid-drain
    // and Paseo flips it to `error` while its bridge is still connected to the broker.
    h.listSessionsHook = (callIndex) => {
      if (callIndex >= 2) h.agents.get("s2")!.status = "error";
    };
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    // The live filter dropped s2 (error, not inherited), but closeAll() still killed its child:
    // it MUST enter tx.ids and come back verified instead of staying an error orphan.
    assert.ok(tx?.ids.includes("s2"));
    assert.equal(tx?.outcomes["s1"]?.verified, true);
    assert.equal(tx?.outcomes["s2"]?.verified, true);
    assert.ok(h.reloadCalls.includes("s2"));
    assert.equal(h.gateBlocked, false);
    assert.equal(h.currentEmail, "acct-b@example.test");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("closeBridges returned IDs are merged into tx.ids and reload-verified even when drain listing missed them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-closed-ids-merge-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    h.addAgent("s3", "error", "native-s3", "gemini-4-neon");
    // s3 has no bridge during draining (live filter drops the error session), then its bridge
    // connects right before closeAll() kills it: only the returned closed IDs can catch it.
    h.bridges.delete("s3");
    h.closeBridgesResultIds = ["s1", "s2", "s3"];
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.deepEqual([...tx!.ids].sort(), ["s1", "s2", "s3"]);
    assert.equal(tx?.outcomes["s3"]?.verified, true);
    assert.ok(h.reloadCalls.includes("s3"));
    assert.equal(h.gateBlocked, false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("verified sessions are allowed per-agent while recovery stays gated, and initialize restores the whitelist", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-per-agent-gate-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "recovery");
    assert.equal(h.gateBlocked, true);
    const allowCalls = h.gateCalls.filter((c) => c.blocked && c.allowAgentIds);
    assert.ok(allowCalls.length > 0);
    assert.deepEqual(allowCalls.at(-1)?.allowAgentIds, ["s1"]);

    // Plugin restart: initialize() must restore the same per-agent whitelist from the ledger.
    const engine2 = h.createEngine();
    await engine2.initialize();
    assert.equal(engine2.transaction?.phase, "recovery");
    assert.equal(h.gateBlocked, true);
    assert.deepEqual(h.gateCalls.at(-1), { blocked: true, allowAgentIds: ["s1"] });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("bounded partial recovery auto-isolates the wedged session after 2 rounds and never locks the machine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-bounded-isolation-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "turn-1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const initial = await engine.waitSettled();
    assert.equal(initial?.phase, "recovery");
    assert.equal(initial?.partialRecoveryRounds, 0);
    assert.equal(initial?.outcomes["s1"]?.verified, true);
    assert.equal(h.gateBlocked, true);
    assert.deepEqual(h.gateCalls.at(-1)?.allowAgentIds, ["s1"]);

    // Round 1 still gives the wedged session a self-heal chance; s1 stays allowed.
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const round1 = await engine.waitSettled();
    assert.equal(round1?.phase, "recovery");
    assert.equal(round1?.partialRecoveryRounds, 1);
    assert.equal(round1?.outcomes["s2"]?.skipped, undefined);
    assert.deepEqual(h.gateCalls.at(-1)?.allowAgentIds, ["s1"]);

    // Round 2 exhausts the bound: s2 is auto-isolated, the global gate opens, tx becomes ready.
    h.now += 35_000;
    await engine.maybeAutoRecover();
    const settled = await engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.equal(settled?.partialRecoveryRounds, 0);
    assert.equal(settled?.outcomes["s2"]?.skipped, true);
    assert.equal(settled?.outcomes["s2"]?.verified, false);
    assert.equal(settled?.outcomes["s2"]?.reason, "reload-failed");
    assert.equal(settled?.outcomes["s1"]?.verified, true);
    assert.equal(h.gateBlocked, false);
    assert.ok(settled?.completedAt);
    assert.equal(settled?.detail, "已切换账号并核对 1 个有效会话；1 个异常会话已自动隔离，不影响其他会话使用。");
    assert.deepEqual(settled?.excludedAccountIds, []);
    assert.equal(h.fallbackCalls.length, 0);

    // The healthy interrupted session auto-resumes once isolation unlocks the machine.
    for (let i = 0; i < 40 && h.sentMessages.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.agentId, "s1");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("bounded isolation keeps protection while a wedged session still runs in an old-account bridge", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-isolation-old-bridge-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    h.reloadFailIds = new Set(["s2"]);
    h.survivingBridgeIds = new Set(["s2"]);
    h.bridges.get("s2")!.childPid = null; // bridge process alive on the OLD account, agy child exited
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    const initial = await engine.waitSettled();
    assert.equal(initial?.phase, "recovery");
    assert.equal(initial?.partialRecoveryRounds, 0);

    h.now += 35_000;
    await engine.maybeAutoRecover();
    const round1 = await engine.waitSettled();
    assert.equal(round1?.phase, "recovery");
    assert.equal(round1?.partialRecoveryRounds, 1);

    h.now += 35_000;
    await engine.maybeAutoRecover();
    const settled = await engine.waitSettled();
    // Even at the bound, a live old-account bridge must NOT be auto-isolated or unlock globally.
    assert.equal(settled?.phase, "recovery");
    assert.equal(settled?.partialRecoveryRounds, 2);
    assert.equal(settled?.outcomes["s2"]?.skipped, undefined);
    assert.equal(settled?.outcomes["s1"]?.verified, true);
    assert.equal(h.gateBlocked, true);
    assert.deepEqual(h.gateCalls.at(-1)?.allowAgentIds, ["s1"]);
    assert.equal(settled?.detail, "部分会话仍运行在旧账号进程中，请关闭或手动重启这些会话；其余已核对会话可正常使用。");
    assert.deepEqual(settled?.excludedAccountIds ?? [], []);
    assert.equal(h.fallbackCalls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("markSessionReloaded flips an isolated session to verified only on matching target login", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-mark-reloaded-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    h.reloadFailIds = new Set(["s2"]);
    const engine = h.createEngine();
    await engine.initialize();

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
    assert.equal((await engine.waitSettled())?.phase, "recovery");
    await engine.skipUnverifiedRecovery();
    assert.equal(engine.transaction?.outcomes["s2"]?.skipped, true);

    // Wrong email or a machine login that is not the target must not flip the outcome.
    await engine.markSessionReloaded("s2", "wrong@example.test");
    assert.equal(engine.transaction?.outcomes["s2"]?.verified, false);
    h.currentEmail = "acct-c@example.test";
    await engine.markSessionReloaded("s2", "acct-b@example.test");
    assert.equal(engine.transaction?.outcomes["s2"]?.verified, false);
    h.currentEmail = "acct-b@example.test";

    await engine.markSessionReloaded("s2", "acct-b@example.test");
    const outcome = engine.transaction?.outcomes["s2"];
    assert.equal(outcome?.verified, true);
    assert.equal(outcome?.email, "acct-b@example.test");
    assert.equal(outcome?.skipped, undefined);
    assert.equal(outcome?.reason, undefined);

    // Already verified -> idempotent no-op; unknown sessions are ignored.
    await engine.markSessionReloaded("s2", "acct-b@example.test");
    assert.equal(engine.transaction?.outcomes["s2"]?.verified, true);
    await engine.markSessionReloaded("s-unknown", "acct-b@example.test");
    assert.equal(engine.transaction?.outcomes["s-unknown"], undefined);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.3 scenario 1: hard switch drains past an idle parent waiting on child sessions, and the parent still receives its notification after the switch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-hard-waitingon-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("parent", "idle", "native-parent", "gemini-4-neon");
    h.addAgent("worker", "running", "native-worker", "gemini-4-neon", "turn-w");
    // The 2026-12-15 incident shape: the parent is idle but waits on a remote child session.
    h.sessionGuard = { parent: { waitingOn: 1, backgroundWorkCount: 1 } };
    const engine = h.createEngine();
    await engine.initialize();

    // A child-completion notification arrives while the gate is closed: rejected and spooled.
    h.queueBlockedPrompt({ agentId: "parent", text: "子会话 worker 已完成：结果 OK。", sessionId: "native-parent" });

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, allowInterrupt: true, requiredGroups: ["gemini"] });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.equal(tx?.attemptCount ?? 1, 1, "drain must not enter the wait-timeout retry loop");
    assert.deepEqual(h.cancelCalls, ["worker"], "the waiting parent has no in-flight turn to interrupt");
    assert.equal(tx?.outcomes["parent"]?.verified, true);
    assert.equal(h.gateBlocked, false, "gate open after settlement: notifications can flow again");
    assert.equal(h.currentEmail, "acct-b@example.test");

    // After settlement the rejected notification redelivers verbatim to the parent, alongside
    // the normal continuation of the genuinely interrupted worker turn.
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 2);
    assert.equal(h.sentMessages[0]?.agentId, "worker");
    assert.equal(h.sentMessages[0]?.text, CONTINUATION_PROMPT);
    assert.equal(h.sentMessages[1]?.agentId, "parent");
    assert.equal(h.sentMessages[1]?.text, "子会话 worker 已完成：结果 OK。");
    assert.equal(h.state.current.pendingResumes.length, 0);

    // Contrast: the SAME waitingOn guard still blocks the opportunistic idle SOFT pre-switch.
    h.sessionGuard = { parent: { waitingOn: 1 } };
    await engine.startSwitch({ accountId: "acct-c", targetEmail: "acct-c@example.test", auto: true, softSwitch: true, requiredGroups: ["gemini"] });
    const soft = await engine.waitSettled();
    assert.equal(soft?.phase, "canceled");
    assert.match(soft?.detail ?? "", /已放弃本次空闲预切换/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.3 scenario 2: two gate-rejected notifications redeliver in order exactly once after settlement, and re-ingestion never duplicates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-gate-order-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("parent", "idle", "native-parent", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    const t0 = h.now;
    const first = h.queueBlockedPrompt({ agentId: "parent", text: "通知一：子会话 A 完成。", sessionId: "native-parent", at: t0, seq: 1 });
    // R263/R1-M2：注入时钟 t0 下不得构造晚于当前时间的拒发记录（负年龄即时时钟回拨 fail-closed）；
    // 两条同 at 记录仍由 seq 2 保持严格先后顺序。
    const second = h.queueBlockedPrompt({ agentId: "parent", text: "通知二：子会话 B 完成。", sessionId: "native-parent", at: t0, seq: 2 });

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    await engine.processResumes();

    assert.deepEqual(h.sentMessages.map((m) => m.text), ["通知一：子会话 A 完成。", "通知二：子会话 B 完成。"]);
    assert.equal(h.sentMessages.every((m) => m.agentId === "parent"), true);
    assert.equal(new Set(h.sentMessages.map((m) => m.messageId)).size, 2, "distinct deterministic message ids");
    assert.equal(h.state.current.pendingResumes.length, 0);
    assert.equal(h.state.current.sentKeys.length, 2);
    assert.deepEqual([...h.spoolAcked].sort(), [first.file, second.file].sort(), "spool files acked only after durable registration");

    // Crash-before-ack simulation: the same records reappear; dedup must prevent any re-send.
    h.queueBlockedPrompt({ agentId: "parent", text: "通知一：子会话 A 完成。", sessionId: "native-parent", at: t0, seq: 1, blockedId: first.record.blockedId });
    h.queueBlockedPrompt({ agentId: "parent", text: "通知二：子会话 B 完成。", sessionId: "native-parent", at: t0, seq: 2, blockedId: second.record.blockedId });
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 2, "no duplicate redelivery after re-ingestion");
    assert.equal(h.spoolEntries.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.3 scenario 2 restart: a dispatched-but-unconfirmed gate message never double-sends after plugin restart", async () => {
  // Part A: the send reached the timeline before the crash; restart reconciles to sent.
  const dirA = await mkdtemp(join(tmpdir(), "tx-gate-restart-a-"));
  try {
    const h = makeHarness(dirA);
    h.addAgent("parent", "idle", "native-parent", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    h.queueBlockedPrompt({ agentId: "parent", text: "通知：子会话完成。", sessionId: "native-parent" });
    await engine.ingestBlockedPrompts();
    const entry = h.state.current.pendingResumes[0]!;
    await h.state.update((draft) => {
      const r = draft.pendingResumes[0]!;
      r.dispatchState = "dispatched";
      r.dispatchedAt = h.now;
    });
    h.agents.get("parent")!.entries.push(
      { turnId: "t-lost-confirm", seqEnd: 50, item: { type: "user_message", clientMessageId: entry.messageId, text: entry.text } },
      { turnId: "t-lost-confirm", seqEnd: 51, item: { type: "assistant_message" } },
    );
    const engine2 = h.createEngine();
    await engine2.initialize();
    await engine2.processResumes();
    assert.equal(h.sentMessages.length, 0, "restart must not re-send an already delivered message");
    assert.equal(h.state.current.pendingResumes.length, 0);
    assert.ok(h.state.current.sentKeys.includes(resumeDedupKey("parent", entry.turnId)));
  } finally {
    await rm(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // Part B: no timeline evidence yet (queued behind other work): stays dispatched, then surfaces
  // as needs-user-check after the 60s window — never a silent re-send.
  const dirB = await mkdtemp(join(tmpdir(), "tx-gate-restart-b-"));
  try {
    const h = makeHarness(dirB);
    h.addAgent("parent", "idle", "native-parent", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    h.queueBlockedPrompt({ agentId: "parent", text: "通知：子会话完成。", sessionId: "native-parent" });
    await engine.ingestBlockedPrompts();
    const entry = h.state.current.pendingResumes[0]!;
    await h.state.update((draft) => {
      const r = draft.pendingResumes[0]!;
      r.dispatchState = "dispatched";
      r.dispatchedAt = h.now;
    });
    const engine2 = h.createEngine();
    await engine2.initialize();
    await engine2.processResumes();
    assert.equal(h.sentMessages.length, 0);
    assert.equal(h.state.current.pendingResumes[0]?.dispatchState, "dispatched");
    h.now += 61_000;
    await engine2.processResumes();
    assert.equal(h.sentMessages.length, 0, "timeout surfaces the entry instead of re-sending");
    assert.equal(h.state.current.pendingResumes[0]?.dispatchState, "needs-user-check");
    // Explicit user retry with healthy quota delivers the ORIGINAL text exactly once.
    h.setQuota("acct-a", 0.9, 0.9);
    await engine2.retryNeedsUserCheck("parent");
    assert.equal(h.sentMessages.length, 1);
    assert.equal(h.sentMessages[0]?.text, "通知：子会话完成。");
    assert.equal(h.sentMessages[0]?.messageId, entry.messageId);
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.3 scenario 2 superseded: a gate message already redelivered by a human is skipped without discarding the remaining queue", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-gate-superseded-"));
  try {
    const h = makeHarness(dir);
    h.setQuota("acct-a", 0.9, 0.9);
    h.addAgent("parent", "idle", "native-parent", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    h.queueBlockedPrompt({ agentId: "parent", text: "通知一：子会话 A 完成。", sessionId: "native-parent", seq: 1 });
    h.queueBlockedPrompt({ agentId: "parent", text: "通知二：子会话 B 完成。", sessionId: "native-parent", seq: 2 });
    // A human manually re-sent 通知一 with a NEW message id and the turn completed: authoritative
    // timeline proof. 通知二 was never redelivered and must still go out.
    h.agents.get("parent")!.entries.push(
      { turnId: "human-turn", seqEnd: 50, item: { type: "user_message", clientMessageId: "human-new-id", text: "通知一：子会话 A 完成。" } },
      { turnId: "human-turn", seqEnd: 51, item: { type: "assistant_message" } },
    );
    await engine.processResumes();
    assert.deepEqual(h.sentMessages.map((m) => m.text), ["通知二：子会话 B 完成。"]);
    assert.equal(h.state.current.pendingResumes.length, 0);
    assert.equal(h.state.current.sentKeys.length, 2, "the superseded message is dedup-keyed, not re-sent");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.3 scenario 2 ordering: a later gate message waits while the earlier one needs user check, and undeliverable heads are never auto-retried", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-gate-head-"));
  try {
    const h = makeHarness(dir);
    h.setQuota("acct-a", 0.9, 0.9);
    h.addAgent("parent", "idle", "native-parent", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    h.queueBlockedPrompt({ agentId: "parent", text: "x".repeat(262_145), sessionId: "native-parent", seq: 1 });
    h.queueBlockedPrompt({ agentId: "parent", text: "通知二", sessionId: "native-parent", seq: 2 });
    await engine.ingestBlockedPrompts();
    const head = h.state.current.pendingResumes[0]!;
    assert.equal(head.dispatchState, "needs-user-check");
    assert.equal(head.gateUndeliverable, true);

    await engine.processResumes();
    assert.equal(h.sentMessages.length, 0, "the queued second message must not overtake the unsettled head");
    assert.equal(h.state.current.pendingResumes.length, 2);

    // The explicit retry action must not reset an undeliverable head into an auto-send.
    await engine.retryNeedsUserCheck("parent");
    assert.equal(h.state.current.pendingResumes[0]?.dispatchState, "needs-user-check");
    assert.equal(h.sentMessages.length, 0);

    // Once the head is settled manually (removed with its dedup key), the queue advances in order.
    await h.state.update((draft) => {
      draft.pendingResumes = draft.pendingResumes.filter((r) => r.turnId !== head.turnId);
      draft.sentKeys.push(resumeDedupKey("parent", head.turnId));
    });
    await engine.processResumes();
    assert.deepEqual(h.sentMessages.map((m) => m.text), ["通知二"]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.3 scenario 3: hard switch still interrupts real in-flight turns (running status, bridge busy, pending permission) before switching", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-hard-inflight-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s-run", "running", "native-s-run", "gemini-4-neon", "t-run");
    // Idle host snapshot but the bridge still has the prompt in flight: a real in-flight turn.
    h.addAgent("s-busy", "idle", "native-s-busy", "gemini-4-neon");
    h.bridges.get("s-busy")!.busy = true;
    h.agents.get("s-busy")!.activeTurn = { turnId: "t-busy", startedAt: "2026-11-26T05:59:00.000Z" };
    h.agents.get("s-busy")!.entries = [{ turnId: "t-busy", seqEnd: 10, item: { type: "user_message" } }];
    // Pending approval on an idle-looking session: the turn is still active and interruptible.
    h.addAgent("s-perm", "idle", "native-s-perm", "gemini-4-neon");
    h.agents.get("s-perm")!.activeTurn = { turnId: "t-perm", startedAt: "2026-11-26T05:59:00.000Z" };
    h.agents.get("s-perm")!.entries = [{ turnId: "t-perm", seqEnd: 10, item: { type: "user_message" } }];
    // Waiting on children only: must NOT be interrupted nor block the drain.
    h.addAgent("s-wait", "idle", "native-s-wait", "gemini-4-neon");
    h.sessionGuard = { "s-perm": { attentionReason: "permission" }, "s-wait": { waitingOn: 2 } };

    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, allowInterrupt: true, requiredGroups: ["gemini"] });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.deepEqual([...h.cancelCalls].sort(), ["s-busy", "s-perm", "s-run"]);
    assert.deepEqual([...tx!.interruptedIds].sort(), ["s-busy", "s-perm", "s-run"]);
    assert.equal(tx?.outcomes["s-wait"]?.verified, true);
    assert.equal(h.gateBlocked, false);

    // Every interrupted turn continues exactly once after settlement; the waiting session gets none.
    await engine.processResumes();
    assert.deepEqual(h.sentMessages.map((m) => m.agentId).sort(), ["s-busy", "s-perm", "s-run"]);
    assert.equal(h.sentMessages.every((m) => m.text === CONTINUATION_PROMPT), true);
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("v0.7.5 R1 (engine): a held auto-continue turn is interrupted via the transaction path and its switch resume dispatches exactly once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-held-continue-"));
  try {
    const h = makeHarness(dir);
    // Paseo 侧被扣住回合的实测表现：status running + activeTurn 持续存在 + bridge busy
    //（v0.7.5 隔离实测 activeTurn 横跨退避+内层+结算 15.997s 不变）。
    h.addAgent("s1", "running", "native-s1", "gemini-4-neon", "t-held");
    const engine = h.createEngine();
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, allowInterrupt: true, requiredGroups: ["gemini"] });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.deepEqual(h.cancelCalls, ["s1"], "drain interrupts the held turn via cancelAgent");
    assert.deepEqual(tx?.interruptedIds, ["s1"], "interruptedIds registered by #interruptBusySessions");
    assert.equal(tx?.outcomes["s1"]?.verified, true);
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1, "switch resume dispatches exactly once");
    assert.equal(h.sentMessages[0]?.agentId, "s1");
    assert.equal(h.sentMessages[0]?.text, CONTINUATION_PROMPT);
    assert.equal(h.state.current.pendingResumes.length, 0);
    assert.equal(h.state.current.pendingResumes.filter((r) => r.origin === "gate-blocked").length, 0, "no gate-blocked entry for an interrupted held turn");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ===== R34（派单 106-C）：status="error" 软额度会话的五条切号/续跑路径与最坏时序竞态 =====
// 软额度通知经桥接同步转译为 -32042 turn_failed（Paseo 0.22.1 acp-agent.js:1582 →
// finalizeForegroundTurn lifecycle="error" + raiseErrorAttention），守护层登记为未确认
// quota-notice，实测确认后才切号续跑。以下用例锁定错误态会话在全部路径下的闭环。

/** error 态会话夹具：失败回合只留下未消费的 user_message（无输出），activeTurn 已结算清空。 */
function addErrorSession(h: ReturnType<typeof makeHarness>, id: string, turnId: string) {
  h.addAgent(id, "error", `native-${id}`, "gemini-4-neon");
  h.agents.get(id)!.entries = [{ turnId, seqEnd: 10, item: { type: "user_message" } }];
}

test("R34-T1 路径1+兜底去重：无切号时错误态保持，未确认通知不派发，IPC/钩子双登记幂等，硬错误原位升级", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-path1-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1");
    const engine = h.createEngine();
    await engine.initialize();
    const input = {
      agentId: "s1", turnId: "turn-q1", origin: "quota-notice" as const, nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    };
    await engine.recordQuotaStop(input);
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, false, "软额度通知绝不提前确认");
    // 兜底登记：IPC onQuotaStop 与 agent.turn.after 钩子同 agentId+turnId 双登记幂等去重。
    await engine.recordQuotaStop(input);
    assert.equal(h.state.current.pendingResumes.length, 1, "双登记不产生重复条目");
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, false);

    // 全池 0 额度：实测确认后也不派发续跑（同账号未 verified 返回 + 无正余额），错误态不被误清。
    h.setQuota("acct-a", 0, 0);
    h.setQuota("acct-b", 0, 0);
    h.setQuota("acct-c", 0, 0);
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, true, "0% 实测确认");
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 0, "无切号绝不盲目续跑");
    assert.equal(h.agents.get("s1")!.status, "error", "错误态保持，等待切号或用户手动发消息");
    assert.equal(h.writeCalls.length, 0, "通知本身不触发切号");
    assert.equal(h.state.current.pendingResumes.length, 1, "已确认条目保留等待切号后续跑");

    // 同回合后续硬额度错误：原位升级 quota-error 立即确认（既有语义不变）。
    await engine.recordQuotaStop({ ...input, origin: "quota-error" });
    assert.equal(h.state.current.pendingResumes.length, 1);
    assert.equal(h.state.current.pendingResumes[0]?.origin, "quota-error");
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R34-T2 路径2：实测确认 → 自动切号重载 error 会话 → 自动续跑恰好一次恢复运行态", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-path2-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-q1", origin: "quota-notice", nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    });
    h.setQuota("acct-a", 0, 0);
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, true);

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.ok(tx!.ids.includes("s1"), "已确认软额度 error 会话纳入重载集合");
    assert.ok(h.reloadCalls.includes("s1"), "error 会话被重载到新账号");
    assert.equal(tx?.outcomes["s1"]?.verified, true);
    assert.equal(h.agents.get("s1")!.status, "idle", "重载后 lifecycle=idle（注意力保留由宿主负责）");

    await engine.processResumes();
    assert.equal(h.sentMessages.length, 1, "自动续跑恰好一次");
    assert.equal(h.sentMessages[0]?.agentId, "s1");
    assert.equal(h.sentMessages[0]?.text, CONTINUATION_PROMPT);
    assert.equal(h.state.current.pendingResumes.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R34-T3 路径3竞态A：未确认 quota-notice 的 error 会话遇其他原因自动切号，连接桥接被 closeAll 关闭后纳入重载集合", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-race-a-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-q1", origin: "quota-notice", nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    });
    // 不调 reconcile：通知保持未确认（切号期间 tick 的实测确认被 engine.inFlight 阻塞）。
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.ok(tx!.ids.includes("s1"), "连接桥接的 error 会话经 seenBridgedIds 纳入重载集合");
    assert.ok(h.reloadCalls.includes("s1"));
    assert.equal(tx?.outcomes["s1"]?.verified, true);
    const notice = h.state.current.pendingResumes.find((r) => r.agentId === "s1");
    assert.equal(notice?.confirmed, false, "切号本身绝不确认软额度通知");
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 0, "未确认通知不派发续跑");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R34-T4 路径3竞态B（最坏时序）：重载失败落 closed 的未确认通知会话绝不被 prune 误裁剪，恢复轮重载核验", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-race-b-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-q1", origin: "quota-notice", nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    });
    // 最坏时序：s1 重载在关闭旧会话后失败（Paseo reopenAgentSession catch 分支 emitClosedAgent），
    // 宿主快照落 closed；通知仍未确认。恢复轮的 prune 不得把有待确认通知的会话裁掉。
    h.reloadFailIds = new Set(["s1"]);
    h.reloadHook = (id) => { if (id === "s1") h.agents.get("s1")!.status = "closed"; };
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const first = await engine.waitSettled();
    assert.equal(first?.phase, "recovery");
    assert.equal(first?.outcomes["s2"]?.verified, true);
    assert.equal(h.agents.get("s1")!.status, "closed");

    h.reloadFailIds = new Set();
    await engine.retryRecovery();
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.ok(tx!.ids.includes("s1"), "未确认 quota-notice 会话不得被 #pruneInactiveTxIds 误裁剪");
    assert.equal(tx?.outcomes["s1"]?.verified, true, "恢复轮重载并核验成功");
    assert.ok(h.reloadCalls.filter((id) => id === "s1").length >= 2, "s1 至少经历失败+恢复两次重载");
    assert.equal(h.state.current.pendingResumes.find((r) => r.agentId === "s1")?.confirmed, false, "实测确认仍待 reconcile，切号不越权确认");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R34-T5 路径3竞态C：桥接短暂脱离时 closeAll 的关闭清单仍是重载集合权威（迟到连接不逃逸）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-race-c-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-q1", origin: "quota-notice", nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    });
    // drain 列表里桥接暂时脱离，但 closeAll 实际杀掉了它：关闭清单合并进重载集合。
    h.bridges.delete("s1");
    h.closeBridgesResultIds = ["s1", "s2"];
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.ok(tx!.ids.includes("s1"), "closeAll 关闭的会话必须纳入重载集合");
    assert.ok(h.reloadCalls.includes("s1"));
    assert.equal(tx?.outcomes["s1"]?.verified, true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R34-T6 路径3竞态D：桥接已脱离且无关闭清单提示时，未确认通知的 error 会话仍纳入重载集合", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-race-d-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1");
    h.addAgent("s2", "idle", "native-s2", "gemini-4-neon");
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-q1", origin: "quota-notice", nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    });
    // 通知到达后桥接断开（agy 崩溃/控制 socket 掉线）：error 会话无桥接、无关闭清单提示，
    // 仍必须随切号重载到新账号，不得遗留死进程态。
    h.bridges.delete("s1");
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.ok(tx!.ids.includes("s1"), "未确认通知的 error 会话经保护集纳入 live/重载集合");
    assert.ok(h.reloadCalls.includes("s1"));
    assert.equal(tx?.outcomes["s1"]?.verified, true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R34-T7 路径4：手动切号重载全部 error 会话；有已确认待续跑则自动续跑，切到 0 额度号不误发，无待续跑等用户手动发消息", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-path4-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1"); // 无待续跑登记
    addErrorSession(h, "s2", "turn-q2"); // 有已确认待续跑
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s2", turnId: "turn-q2", origin: "quota-notice", nativeIds: ["native-s2"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    });
    h.setQuota("acct-a", 0, 0);
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(h.state.current.pendingResumes[0]?.confirmed, true);

    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.ok(h.reloadCalls.includes("s1"), "manualErrorIds 重载无登记的 error 会话");
    assert.ok(h.reloadCalls.includes("s2"));
    await engine.processResumes();
    assert.deepEqual(h.sentMessages.map((m) => m.agentId), ["s2"], "仅已确认待续跑自动续跑");
    assert.equal(h.state.current.pendingResumes.length, 0);
    // s1 无待续跑：重载后等用户手动发消息恢复（宿主 turn_started 清除错误注意力）。
    assert.equal(h.agents.get("s1")!.status, "idle");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R34-T8 路径4边界：手动切到 0 额度号，已确认待续跑不误发（正余额核验拦截）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-path4-zero-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1");
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-q1", origin: "quota-notice", nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    });
    h.setQuota("acct-a", 0, 0);
    await engine.reconcileQuotaNotices("acct-a@example.test");
    h.setQuota("acct-b", 0, 0); // 手动目标也是 0 额度
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
    const tx = await engine.waitSettled();
    assert.equal(tx?.phase, "ready");
    assert.ok(h.reloadCalls.includes("s1"));
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 0, "0 额度目标绝不盲目续跑");
    assert.equal(h.state.current.pendingResumes.length, 1, "待续跑保留，等额度恢复或用户处理");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R34-T9 路径5：假阳性软额度通知被实测证伪即删除，绝不触发误切号，错误态交由用户手动恢复", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r34-path5-"));
  try {
    const h = makeHarness(dir);
    addErrorSession(h, "s1", "turn-q1");
    const engine = h.createEngine();
    await engine.initialize();
    await engine.recordQuotaStop({
      agentId: "s1", turnId: "turn-q1", origin: "quota-notice", nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
      lastUserMessageAt: "2026-11-26T05:59:00.000Z",
    });
    // 新鲜健康读数（observedAt 晚于通知）证伪软额度提示。
    h.setQuota("acct-a", 0.5, 0.8);
    await engine.reconcileQuotaNotices("acct-a@example.test");
    assert.equal(h.state.current.pendingResumes.length, 0, "证伪即删除待续跑条目");
    assert.equal(h.writeCalls.length, 0, "绝不触发误切号");
    assert.equal(h.agents.get("s1")!.status, "error", "错误态保持，等用户手动发消息恢复");
    await engine.processResumes();
    assert.equal(h.sentMessages.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// R198 终审 r1 必修-3 集成级回归：transaction 兜底排除集显式标记 origin-prior-account（非失败），
// 真实 SwitchEngine 目标额度漂移 -> 带 origin 排除实际重排仍可切到残血第三池；真非额度失败仍否决兜底。
// ---------------------------------------------------------------------------
function r198ZeroQuota(now: number): NormalizedAccountQuota {
  return {
    fetchedAt: now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining: 0, resetAt: now + 60_000, observedAt: now }, weekly: { remaining: 0.5, resetAt: now + 86_400_000, observedAt: now } }],
  };
}
function r198ResidualQuota(now: number): NormalizedAccountQuota {
  return {
    fetchedAt: now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining: 0.05, resetAt: now + 3_600_000, observedAt: now }, weekly: { remaining: 0.5, resetAt: now + 86_400_000, observedAt: now } }],
  };
}

test("R198-r1 必修-3 集成：origin + 额度漂移排除 + 残血号 → 真实 SwitchEngine 兜底切到残血 res", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r198-origin-drift-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.targetFresh = "by-group"; // acct-b depleted (target-not-fresh), residual acct-c still has >0% quota
    h.setQuota("acct-b", 0, 0.5);
    h.setQuota("acct-c", 0.05, 0.5);
    const seen: Array<{ priorAccountId?: string; excluded: readonly string[]; reasons: Readonly<Record<string, string>> }> = [];
    const engine = h.createEngine({
      electFallbackTarget: async ({ priorAccountId, excludedAccountIds, exclusionReasons, requiredGroups }) => {
        seen.push({ priorAccountId, excluded: [...excludedAccountIds], reasons: { ...(exclusionReasons ?? {}) } });
        const groups = requiredGroups?.length ? [...requiredGroups] : ["gemini"];
        const ranked = scoreAndRankAccounts({
          now: h.now, mode: "hard", currentAccountId: priorAccountId ?? "acct-a",
          currentQuota: r198ZeroQuota(h.now), requiredGroups: groups,
          candidates: [{ accountId: "acct-c", email: "acct-c@example.test", source: "live", quota: r198ResidualQuota(h.now) }],
          excludedAccountIds, excludedAccountReasons: exclusionReasons, kResolver: DEFAULT_K_RESOLVER, hostId: "tx-r198",
        });
        return ranked.target ? { accountId: ranked.target.accountId, email: ranked.target.email, requiredGroups: groups } : null;
      },
    });
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const settled = await engine.waitSettled();
    assert.equal(seen.length, 1, "fallback election ran once");
    assert.ok(seen[0]!.excluded.includes("acct-a") && seen[0]!.excluded.includes("acct-b"), "both origin acct-a and failed acct-b are excluded from fallback");
    assert.equal(seen[0]!.reasons["acct-a"], "origin-prior-account", "anti-bounce origin exclusion carries explicit non-failure reason");
    assert.equal(seen[0]!.reasons["acct-b"], "target-not-fresh", "quota drift stays quota-driven");
    assert.equal(settled?.phase, "ready", JSON.stringify({ phase: settled?.phase, detail: settled?.detail, excluded: settled?.excludedAccountIds }));
    assert.equal(h.currentEmail, "acct-c@example.test", "residual third-pool acct-c actually became active");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("R198-r1 必修-3 集成：origin + 真非额度失败（账号级 auth evidence）→ 仍否决第三池并进入 recovery，不切残血", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tx-r198-origin-nonquota-"));
  try {
    const h = makeHarness(dir);
    h.addAgent("s1", "idle", "native-s1", "gemini-4-neon");
    h.reloadFailIds = new Set(["s1"]);
    h.reloadAuthState = "account-auth-error";
    h.setQuota("acct-c", 0.05, 0.5);
    const seen: Array<{ excluded: readonly string[]; reasons: Readonly<Record<string, string>> }> = [];
    const rankedOutcomes: Array<string | undefined> = [];
    const engine = h.createEngine({
      electFallbackTarget: async ({ priorAccountId, excludedAccountIds, exclusionReasons, requiredGroups }) => {
        seen.push({ excluded: [...excludedAccountIds], reasons: { ...(exclusionReasons ?? {}) } });
        const groups = requiredGroups?.length ? [...requiredGroups] : ["gemini"];
        const ranked = scoreAndRankAccounts({
          now: h.now, mode: "hard", currentAccountId: priorAccountId ?? "acct-a",
          currentQuota: r198ZeroQuota(h.now), requiredGroups: groups,
          candidates: [{ accountId: "acct-c", email: "acct-c@example.test", source: "live", quota: r198ResidualQuota(h.now) }],
          excludedAccountIds, excludedAccountReasons: exclusionReasons, kResolver: DEFAULT_K_RESOLVER, hostId: "tx-r198",
        });
        rankedOutcomes.push(ranked.target?.accountId);
        return ranked.target ? { accountId: ranked.target.accountId, email: ranked.target.email, requiredGroups: groups } : null;
      },
    });
    await engine.initialize();
    await engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true, requiredGroups: ["gemini"] });
    const settled = await engine.waitSettled();
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.reasons["acct-a"], "origin-prior-account");
    assert.ok(seen[0]!.reasons["acct-b"] && seen[0]!.reasons["acct-b"] !== "target-not-fresh", "target failed for a genuine non-quota runtime reason");
    assert.equal(rankedOutcomes[0], undefined, "genuine non-quota failure vetoes residual third-pool fallback");
    assert.equal(settled?.phase, "recovery", JSON.stringify({ phase: settled?.phase, detail: settled?.detail }));
    assert.notEqual(h.currentEmail, "acct-c@example.test", "residual account is never activated under a real non-quota failure exclusion");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
