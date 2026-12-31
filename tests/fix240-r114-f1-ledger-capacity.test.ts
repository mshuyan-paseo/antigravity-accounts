/**
 * 派单 240-AA-fix / R114 F1：状态账本写入容量守卫、pendingResumes 反压保留 spool、
 * 重启后无损读取并按原顺序恰好一次补发。
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ackBlockedPromptSpool,
  blockedPromptSpoolDir,
  readBlockedPromptSpool,
} from "../server/blocked-prompts.ts";
import type { AgentDetail, TimelineEntry } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import {
  GATE_BLOCKED_TEXT_MAX,
  StateStore,
  emptyState,
  type PendingResume,
  type PluginState,
  type SwitchTransaction,
} from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";

const BASE = Date.UTC(2026, 11, 25, 4, 0, 0);
const LEDGER_LIMIT = 8 * 1024 * 1024;

function largeText(index: number): string {
  const prefix = `[r114-${String(index).padStart(2, "0")}]`;
  return prefix + "中".repeat(GATE_BLOCKED_TEXT_MAX - prefix.length);
}

function largePending(index: number, text = largeText(index)): PendingResume {
  const blockedId = `blocked-${String(index).padStart(2, "0")}`;
  const turnId = `gate:${blockedId}`;
  return {
    agentId: "agent-1",
    turnId,
    origin: "gate-blocked",
    nativeIds: ["native-1"],
    timelineSeqEnd: 0,
    createdAt: BASE + index,
    confirmed: true,
    dispatchState: "pending",
    messageId: `r114-message-${String(index).padStart(2, "0")}`,
    text,
    gateSeq: index + 1,
  };
}

function recoveryTx(id = "tx-r114"): SwitchTransaction {
  return {
    id,
    accountId: "acct-b",
    targetEmail: "acct-b@example.test",
    priorEmail: "acct-a@example.test",
    auto: true,
    allowInterrupt: true,
    phase: "draining",
    detail: "r114 capacity probe",
    ids: [],
    interruptedIds: [],
    originalNativeIds: {},
    outcomes: {},
    startedAt: BASE,
  };
}

async function tempDir(t: { after(fn: () => unknown): void }, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

test("R114 F1 writer guard: oversized StateStore.update rejects with STATE_CAPACITY_EXCEEDED and keeps memory, disk and tmp clean", async (t) => {
  const dir = await tempDir(t, "r114-f1-update-");
  const state = new StateStore(dir, { now: () => BASE });
  await state.load();
  await state.update((draft) => { draft.autoSwitchEnabled = true; });
  const before = state.current;
  const diskBefore = await readFile(join(dir, "state.json"));
  let caught: unknown;
  try {
    await state.update((draft) => {
      for (let i = 0; i < 11; i += 1) draft.pendingResumes.push(largePending(i));
    });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, "an update whose encoded ledger would exceed 8 MiB must be rejected");
  assert.equal((caught as { code?: string }).code, "STATE_CAPACITY_EXCEEDED");
  assert.equal((caught as { name?: string }).name, "StateCapacityError");
  assert.equal(state.current, before, "memory state is never replaced on a rejected capacity write");
  assert.equal(state.current.pendingResumes.length, 0);
  assert.equal(state.current.autoSwitchEnabled, true);
  assert.deepEqual(await readFile(join(dir, "state.json")), diskBefore, "on-disk ledger is byte-identical after rejection");
  assert.ok((await stat(join(dir, "state.json"))).size <= LEDGER_LIMIT);
  assert.ok(!(await readdir(dir)).some((name) => name.endsWith(".tmp")), "no temp file left behind");
  state.dispose();
});

test("R114 F1 writer guard: commitTransaction reports capacity without writing an oversized ledger or replacing memory", async (t) => {
  const dir = await tempDir(t, "r114-f1-commit-");
  const state = new StateStore(dir, { now: () => BASE });
  await state.load();
  await state.update((draft) => {
    draft.autoSwitchEnabled = true;
    for (let i = 0; i < 10; i += 1) draft.pendingResumes.push(largePending(i));
  });
  const before = state.current;
  const diskBefore = await readFile(join(dir, "state.json"));
  assert.ok((await stat(join(dir, "state.json"))).size <= LEDGER_LIMIT, "10 max-sized Chinese messages still fit");
  const result = await state.commitTransaction({
    id: null,
    from: ["none"],
    apply(draft) {
      draft.transaction = { ...recoveryTx(), detail: "中".repeat(400_000) };
    },
  });
  assert.equal(result.ok, false, "an oversized transaction commit must be rejected");
  const failed = result as { ok: false; reason: string; error?: { code?: string } };
  assert.equal(failed.reason, "capacity");
  assert.equal(failed.error?.code, "STATE_CAPACITY_EXCEEDED");
  assert.equal(state.current, before, "memory keeps the previous committed ledger");
  assert.equal(state.current.transaction, null);
  assert.equal(state.current.pendingResumes.length, 10);
  assert.deepEqual(await readFile(join(dir, "state.json")), diskBefore, "disk is untouched by the rejected commit");
  state.dispose();
});

test("R114 F1 e2e: 11 max-sized gate-blocked messages backpressure the spool, survive restart without corrupt-reset, and redeliver exactly once in order", async (t) => {
  const dir = await tempDir(t, "r114-f1-e2e-");
  const spoolDir = blockedPromptSpoolDir(dir);
  await mkdir(spoolDir, { recursive: true });
  const total = 11;
  const texts = Array.from({ length: total }, (_, i) => largeText(i));
  const spoolFiles: string[] = [];
  const rejectedAt: number[] = [];
  for (let i = 0; i < total; i += 1) {
    // R263/R1-M2：拒发记录时间戳不得晚于注入时钟 BASE（负年龄即时时钟回拨 fail-closed）。
    const at = BASE - 1000 + i;
    const seq = i + 1;
    const blockedId = `blocked-${String(i).padStart(2, "0")}`;
    const name = `${String(at).padStart(13, "0")}-${String(seq).padStart(6, "0")}-${blockedId}.json`;
    await writeFile(join(spoolDir, name), JSON.stringify({
      version: 1,
      blockedId,
      agentId: "agent-1",
      sessionId: "native-1",
      method: "session/prompt",
      at,
      seq,
      text: texts[i],
    }), { mode: 0o600 });
    spoolFiles.push(name);
    rejectedAt.push(at);
  }
  assert.ok(texts.every((text) => text.length === GATE_BLOCKED_TEXT_MAX));
  assert.ok(Buffer.byteLength(JSON.stringify({ version: 2, pending: texts.map((text) => ({ origin: "gate-blocked", text })) }), "utf8") > LEDGER_LIMIT,
    "fixture: 11 max-sized Chinese messages exceed 8 MiB once encoded as UTF-8");

  const agent: AgentDetail = {
    id: "agent-1",
    provider: "antigravity",
    status: "idle",
    model: "gemini-4-neon",
    archivedAt: null,
    lastUserMessageAt: null,
    activeTurn: null,
    pendingPermissions: [],
  };
  // R263: blocked-prompts stale TTL is evaluated with the engine's injected clock; keep this
  // fixture's quota freshness on the same virtual BASE as its StateStore and spool records.
  const now = BASE;
  const quota: NormalizedAccountQuota = {
    fetchedAt: now,
    tier: "PRO",
    isPro: true,
    forbidden: false,
    restricted: false,
    modelNames: new Set(),
    groups: [{
      groupId: "gemini",
      name: "Gemini Models",
      w5h: { remaining: 0.9, resetAt: now + 3_600_000, observedAt: now },
      weekly: { remaining: 0.9, resetAt: now + 86_400_000, observedAt: now },
    }],
  };
  const sent: Array<{ agentId: string; messageId: string; text: string }> = [];
  const entries: TimelineEntry[] = [];
  const depsFor = (state: StateStore): TransactionDeps => ({
    state,
    now: () => BASE,
    readCurrentEmail: async () => "first@example.test",
    writeAccountCredential: async () => {},
    listAgyPids: async () => [],
    isManagedLaunch: async () => true,
    bridges: () => [{
      agentId: "agent-1", bridgePid: 1, childPid: 2, email: "first@example.test",
      busy: false, ready: true, starting: false, sessionIds: ["native-1"],
    }],
    closeBridges: async () => [],
    listSessions: async () => [{
      id: "agent-1", title: "Agent 1", status: "idle", archived: false,
      modelId: "gemini-4-neon", waitingOn: null, backgroundWorkCount: null, attentionReason: null,
    }],
    fetchAgent: async () => agent,
    fetchTailTimeline: async () => ({ agent, entries }),
    cancelAgent: async () => {},
    reloadAgent: async () => {},
    sendResumeMessage: async (agentId, messageId, text) => {
      sent.push({ agentId, messageId, text });
      entries.push(
        { turnId: `turn-${messageId}`, seqEnd: entries.length + 100, item: { type: "user_message", clientMessageId: messageId, text } },
        { turnId: `turn-${messageId}`, seqEnd: entries.length + 101, item: { type: "assistant_message" } },
      );
    },
    getAccountByEmail: (email) => email === "first@example.test" ? { id: "acct-1", email: "first@example.test" } : undefined,
    fetchFreshQuota: async () => quota,
    getCachedQuota: () => quota,
    blockedPromptSpool: {
      read: () => readBlockedPromptSpool(dir),
      ack: (files) => ackBlockedPromptSpool(dir, files),
    },
  });
  const spoolLeft = async () => (await readdir(spoolDir)).filter((name) => name.endsWith(".json")).sort();

  const state = new StateStore(dir, { now: () => BASE });
  await state.load();
  await state.update((draft) => { draft.autoSwitchEnabled = true; });
  const engine = new SwitchEngine(depsFor(state));
  await engine.initialize();

  const firstBatch = state.current.pendingResumes.length;
  assert.ok(firstBatch > 0 && firstBatch < total, `expected partial ingestion, got ${firstBatch}/${total}`);
  assert.ok((await stat(join(dir, "state.json"))).size <= LEDGER_LIMIT, "writer never persists a file above the read limit");
  assert.deepEqual(state.current.pendingResumes.map((r) => r.text), texts.slice(0, firstBatch), "accepted prefix is intact verbatim");
  assert.deepEqual(await spoolLeft(), spoolFiles.slice(firstBatch), "unaccepted tail stays in the durable spool and was never acked");
  assert.equal(state.loadNotice, null);
  assert.equal(state.current.autoSwitchEnabled, true);
  engine.dispose();
  state.dispose();

  // Restart: a fresh StateStore + SwitchEngine must read the persisted ledger without corrupt-reset.
  const reopened = new StateStore(dir, { now: () => BASE });
  await reopened.load();
  assert.equal(reopened.isAvailable, true);
  assert.equal(reopened.loadNotice, null, "writer-legal ledger is never classified corrupt on restart");
  assert.equal(reopened.current.autoSwitchEnabled, true, "auto-switch flag survives restart");
  assert.deepEqual(reopened.current.pendingResumes.map((r) => r.text), texts.slice(0, firstBatch));
  assert.ok(!(await readdir(dir)).some((name) => name.startsWith("state.json.corrupt-")), "no corrupt backup/reset happened");
  const engine2 = new SwitchEngine(depsFor(reopened));
  await engine2.initialize();
  assert.equal(reopened.current.pendingResumes.length, firstBatch, "restart ingestion keeps backpressure while the ledger is full");
  assert.deepEqual(await spoolLeft(), spoolFiles.slice(firstBatch), "spool tail survives restart untouched");

  let rounds = 0;
  while (rounds < 8 && (reopened.current.pendingResumes.length > 0 || (await spoolLeft()).length > 0)) {
    await engine2.processResumes();
    rounds += 1;
  }
  assert.ok(rounds >= 2, "the tail is ingested in a later batch only after earlier messages freed ledger space");
  assert.deepEqual(sent.map((m) => m.text), texts, "all 11 rejected messages redelivered verbatim in original order");
  assert.equal(new Set(sent.map((m) => m.messageId)).size, total, "distinct deterministic messageIds");
  assert.equal(reopened.current.pendingResumes.length, 0);
  assert.deepEqual(await spoolLeft(), [], "every accepted delivery acked its spool file");
  assert.equal(reopened.current.sentKeys.length, total);
  assert.equal(reopened.current.autoSwitchEnabled, true);
  await engine2.processResumes();
  assert.equal(sent.length, total, "exactly once: another round sends nothing");
  engine2.dispose();
  reopened.dispose();

  const finalState = new StateStore(dir, { now: () => BASE });
  await finalState.load();
  assert.equal(finalState.loadNotice, null);
  assert.equal(finalState.current.pendingResumes.length, 0);
  assert.equal(finalState.current.sentKeys.length, total);
  assert.equal(finalState.current.autoSwitchEnabled, true);
  finalState.dispose();
});

test("R114 F1 legacy migration: an already-oversized but schema-valid v0.8.5 ledger is recovered without corrupt-reset and every queued payload stays ordered", async (t) => {
  const dir = await tempDir(t, "r114-f1-legacy-");
  const total = 11;
  const texts = Array.from({ length: total }, (_, i) => largeText(i));
  const legacy: PluginState = {
    ...emptyState(),
    autoSwitchEnabled: true,
    pendingResumes: texts.map((text, i) => largePending(i, text)),
  };
  const raw = JSON.stringify(legacy);
  assert.ok(Buffer.byteLength(raw, "utf8") > LEDGER_LIMIT, "fixture is the exact shape old writers happily persisted above 8 MiB");
  await writeFile(join(dir, "state.json"), raw, { mode: 0o600 });
  const logs: string[] = [];
  const state = new StateStore(dir, { now: () => BASE, log: (line) => logs.push(line) });
  await state.load();
  assert.equal(state.isAvailable, true);
  assert.equal(state.loadNotice, null, "valid legacy ledger is not reported as corrupt-reset");
  assert.equal(state.current.autoSwitchEnabled, true);
  assert.ok(!(await readdir(dir)).some((name) => name.startsWith("state.json.corrupt-")), "legacy bytes are not moved to corrupt backup");
  assert.ok(!logs.some((line) => line.includes("损坏")), "no corruption warning for a valid oversized ledger");
  assert.ok((await stat(join(dir, "state.json"))).size <= LEDGER_LIMIT, "normalized ledger is back inside the writer/read invariant");
  const spilledNames = (await readdir(blockedPromptSpoolDir(dir)).catch(() => [] as string[])).filter((name) => name.endsWith(".json"));
  const spilled = await readBlockedPromptSpool(dir);
  assert.ok(spilled.length > 0, "overflow tail is migrated into the controlled durable spool");
  assert.equal(state.current.pendingResumes.length + spilled.length, total, "no queued message is dropped during migration");
  assert.deepEqual(
    [...state.current.pendingResumes.map((r) => r.text), ...spilled.map((entry) => entry.record.text)],
    texts,
    "migrated ledger + spool preserve original order and verbatim payloads",
  );
  assert.equal(spilledNames.length, spilled.length);
  state.dispose();
});
