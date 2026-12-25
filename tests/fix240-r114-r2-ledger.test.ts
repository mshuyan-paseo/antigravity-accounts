/**
 * 派单 240-F2 r2 / R114-r2 F1-r2-A：
 * 旧 v0.8.5 合法超限账本中的 gateUndeliverable / needs-user-check 大条目必须无损外置，
 * 规范化后恢复普通写入；不可缩减或超过安全解析上限时进入非破坏容量隔离态，绝不静默重置。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  GATE_BLOCKED_TEXT_MAX,
  StateStore,
  deterministicResumeMessageId,
  emptyState,
  resumeDedupKey,
  type PendingResume,
  type PluginState,
  type SwitchTransaction,
} from "../server/state.ts";
import type { AgentDetail, TimelineEntry } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import { ackBlockedPromptSpool, blockedPromptSpoolDir, readBlockedPromptSpool } from "../server/blocked-prompts.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";

const BASE = Date.UTC(2026, 11, 25, 5, 0, 0);
const LEDGER_LIMIT = 8 * 1024 * 1024;
const LEGACY_PARSE_LIMIT = 64 * 1024 * 1024;
const OVERLONG_ERROR = "闸门拒绝的消息超出自动补发长度上限，请人工核对原文后补发。";

function largeText(index: number): string {
  const prefix = `[r114r2-${String(index).padStart(2, "0")}]`;
  return prefix + "中".repeat(GATE_BLOCKED_TEXT_MAX - prefix.length);
}

function undefinedGateEntry(index: number, text: string): PendingResume {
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
    dispatchState: "needs-user-check",
    messageId: `r114r2-message-${String(index).padStart(2, "0")}`,
    text,
    gateSeq: index + 1,
    originalMessageId: `r114r2-orig-${String(index).padStart(2, "0")}`,
    gateUndeliverable: true,
    lastError: OVERLONG_ERROR,
  };
}

function recoveryTx(id: string, detail: string): SwitchTransaction {
  return {
    id,
    accountId: "acct-b",
    targetEmail: "acct-b@example.test",
    priorEmail: "acct-a@example.test",
    auto: true,
    allowInterrupt: true,
    phase: "draining",
    detail,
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

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

function assertUndeliverableSemantics(entry: PendingResume, original: PendingResume): void {
  assert.equal(entry.agentId, original.agentId);
  assert.equal(entry.turnId, original.turnId);
  assert.equal(entry.origin, "gate-blocked");
  assert.deepEqual(entry.nativeIds, original.nativeIds);
  assert.equal(entry.dispatchState, "needs-user-check");
  assert.equal(entry.gateUndeliverable, true);
  assert.equal(entry.lastError, OVERLONG_ERROR);
  assert.equal(entry.confirmed, true);
  assert.equal(entry.createdAt, original.createdAt);
  assert.equal(entry.gateSeq, original.gateSeq);
  assert.equal(entry.messageId, original.messageId);
  assert.equal(entry.originalMessageId, original.originalMessageId);
  assert.equal(entry.timelineSeqEnd, 0);
}

async function resolveTextFromDiskOrLedger(dir: string, entry: PendingResume): Promise<string | undefined> {
  if (entry.text !== undefined) return entry.text;
  if (!entry.textRef) return undefined;
  const payload = JSON.parse(await readFile(join(dir, "ledger-payloads", `${entry.textRef}.json`), "utf8")) as Record<string, unknown>;
  assert.equal(payload.version, 1);
  assert.equal(payload.kind, "pending-resume-text");
  assert.equal(payload.sha256, entry.textRef);
  assert.match(entry.textRef, /^[a-f0-9]{64}$/);
  assert.equal(createHash("sha256").update(String(payload.text), "utf8").digest("hex"), entry.textRef);
  return String(payload.text);
}

test("R114-r2 F1: legacy 11 max-sized gateUndeliverable needs-user-check entries are externalized losslessly and ordinary ledger writes recover", async (t) => {
  const dir = await tempDir(t, "r114r2-f1-undeliverable-");
  const total = 11;
  const texts = Array.from({ length: total }, (_, i) => largeText(i));
  const originals = texts.map((text, i) => undefinedGateEntry(i, text));
  const legacy: PluginState = {
    ...emptyState(),
    autoSwitchEnabled: true,
    lastUsedAt: { "acct-a": BASE - 50 },
    pendingResumes: originals,
  };
  const raw = JSON.stringify(legacy);
  const legacyBytes = Buffer.byteLength(raw, "utf8");
  assert.ok(legacyBytes > LEDGER_LIMIT && legacyBytes < LEGACY_PARSE_LIMIT, `fixture must be the old-writer natural 8..64 MiB shape, got ${legacyBytes}`);
  const file = join(dir, "state.json");
  await writeFile(file, raw, { mode: 0o600 });

  const logs: string[] = [];
  const state = new StateStore(dir, { now: () => BASE, log: (line) => logs.push(line) });
  await state.load();
  assert.equal(state.isAvailable, true, "recoverable legacy ledger should load as usable after normalization");
  assert.equal(state.loadNotice, null);
  const diskAfterLoad = await readFile(file);
  assert.ok(diskAfterLoad.length <= LEDGER_LIMIT, `normalized state.json must fit the 8 MiB hard limit, got ${diskAfterLoad.length}`);
  assert.ok(!(await readdir(dir)).some((name) => name.startsWith("state.json.corrupt-")), "a valid old ledger must not be backed up as corrupt/reset");
  assert.equal(state.current.pendingResumes.length, total, "all 11 manually-handled entries remain visible in the ledger");
  assert.equal(state.current.autoSwitchEnabled, true);
  assert.equal(state.current.lastUsedAt["acct-a"], BASE - 50);

  let externalized = 0;
  for (let i = 0; i < total; i += 1) {
    const entry = state.current.pendingResumes[i]!;
    assertUndeliverableSemantics(entry, originals[i]!);
    if (entry.text === undefined) {
      externalized += 1;
      assert.ok(entry.textRef, "externalized entry must carry a bounded text reference");
    } else {
      assert.equal(entry.text, texts[i]);
    }
    assert.equal(await resolveTextFromDiskOrLedger(dir, entry), texts[i], `truncated text #${i} must be preserved verbatim`);
  }
  assert.ok(externalized >= 1, "at least one oversized text must be moved into the controlled external payload store");
  assert.equal((await readFile(file, "utf8")).includes(texts[0]!), false, "externalized giant prose must not remain inline on disk");

  // Ordinary ledger mutations after load must work again (before the r2 fix every write threw STATE_CAPACITY_EXCEEDED).
  await state.update((draft) => {
    draft.autoSwitchEnabled = false;
    draft.sentKeys.push(resumeDedupKey("agent-manual", "turn-manual"));
    draft.lastUsedAt["acct-b"] = BASE + 100;
  });
  assert.equal(state.current.autoSwitchEnabled, false);
  assert.equal(state.current.lastUsedAt["acct-b"], BASE + 100);
  assert.equal(state.current.sentKeys.length, 1);
  const tx = recoveryTx("tx-r114r2-fits", "short ordinary transaction after recovery");
  const committed = await state.commitTransaction({
    id: null,
    from: ["none"],
    apply(draft) { draft.transaction = tx; },
  });
  assert.equal(committed.ok, true, "ordinary commitTransaction must also succeed after normalization");
  assert.equal(state.current.transaction?.id, tx.id);
  assert.equal(state.current.pendingResumes.length, total, "normal writes never drop manually-handled entries");
  for (let i = 0; i < total; i += 1) {
    assertUndeliverableSemantics(state.current.pendingResumes[i]!, originals[i]!);
  }
  assert.ok((await stat(file)).size <= LEDGER_LIMIT);
  state.dispose();

  const reopened = new StateStore(dir, { now: () => BASE });
  await reopened.load();
  assert.equal(reopened.isAvailable, true);
  assert.equal(reopened.loadNotice, null);
  assert.equal(reopened.current.autoSwitchEnabled, false);
  assert.equal(reopened.current.lastUsedAt["acct-b"], BASE + 100);
  assert.equal(reopened.current.sentKeys.length, 1);
  assert.equal(reopened.current.transaction?.id, tx.id);
  assert.equal(reopened.current.pendingResumes.length, total);
  for (let i = 0; i < total; i += 1) {
    const entry = reopened.current.pendingResumes[i]!;
    assertUndeliverableSemantics(entry, originals[i]!);
    assert.equal(await resolveTextFromDiskOrLedger(dir, entry), texts[i], `restart keeps text #${i} verbatim`);
  }
  assert.ok(!logs.some((line) => line.includes("损坏")), "recoverable normalization never emits a corruption warning");
  reopened.dispose();
});

test("R114-r2 F1: irreducible oversized legacy ledger enters explicit non-destructive capacity quarantine, never healthy or corrupt-reset", async (t) => {
  const dir = await tempDir(t, "r114r2-f1-irreducible-");
  const hugeDetail = "中".repeat(2_800_000); // 8,400,000 UTF-8 bytes alone, schema-legal legacy transaction detail
  const legacy: PluginState = {
    ...emptyState(),
    autoSwitchEnabled: true,
    lastUsedAt: { "acct-a": BASE - 25 },
    // One externalizable entry is present so recovery must actually exhaust text externalization before quarantining.
    pendingResumes: [undefinedGateEntry(0, largeText(0))],
    transaction: recoveryTx("tx-r114r2-irreducible", hugeDetail),
  };
  const raw = JSON.stringify(legacy);
  const bytes = Buffer.byteLength(raw, "utf8");
  assert.ok(bytes > LEDGER_LIMIT && bytes < LEGACY_PARSE_LIMIT, `fixture must be irreducible inside the old recovery range, got ${bytes}`);
  const file = join(dir, "state.json");
  await writeFile(file, raw, { mode: 0o600 });

  const logs: string[] = [];
  const state = new StateStore(dir, { now: () => BASE, log: (line) => logs.push(line) });
  await state.load();
  assert.equal(state.isAvailable, false, "an irreducible oversized ledger must never report available=true");
  assert.equal(state.loadNotice?.kind, "capacity-quarantine");
  assert.match(state.loadNotice?.message ?? "", /保留|不会.*(覆盖|重置)|未.*(覆盖|重置)/);
  assert.equal("backupPath" in (state.loadNotice ?? {}), false);
  assert.equal(await readFile(file, "utf8"), raw, "quarantine keeps the original state.json byte-for-byte");
  const entries = await readdir(dir);
  assert.ok(!entries.some((name) => name.startsWith("state.json.corrupt-")), "quarantine never performs corrupt-reset backup/rename");
  assert.ok(!entries.includes("ledger-payloads"), "quarantine decision must not leave partially externalized side effects");
  assert.ok(logs.some((line) => /容量|超限|保留/.test(line)), "the degraded capacity state is logged visibly without prose");
  assert.ok(!logs.join("\n").includes(hugeDetail.slice(0, 20)), "diagnostic logs must not include ledger prose");

  const error = await state.update((draft) => { draft.autoSwitchEnabled = false; }).then(() => null, (reason: unknown) => reason);
  assert.ok(error instanceof Error, "ordinary update must reject while quarantined");
  assert.equal((error as { code?: string }).code, "STATE_LEDGER_QUARANTINED");
  assert.match(error.message, /保留|人工|容量|账本/);
  const commit = await state.commitTransaction({ id: null, from: ["none"], apply() { return "must-not-run"; } });
  assert.equal(commit.ok, false);
  assert.equal((commit as { reason: string }).reason, "quarantined");
  assert.equal((commit as { error?: { code?: string } }).error?.code, "STATE_LEDGER_QUARANTINED");
  assert.equal(await readFile(file, "utf8"), raw, "rejected writes while quarantined never modify or truncate the original file");
  state.dispose();

  // Restarting while the irreducible ledger is still there must yield the same non-destructive quarantine.
  const restarted = new StateStore(dir, { now: () => BASE, log: (line) => logs.push(line) });
  await restarted.load();
  assert.equal(restarted.isAvailable, false);
  assert.equal(restarted.loadNotice?.kind, "capacity-quarantine");
  assert.equal(await readFile(file, "utf8"), raw);
  assert.ok(!(await readdir(dir)).some((name) => name.startsWith("state.json.corrupt-")));
  restarted.dispose();
});

test("R114-r2 F1: disk ledger above the 64 MiB safe-parse limit is quarantined without reading, overwriting or corrupt-reset", async (t) => {
  const dir = await tempDir(t, "r114r2-f1-over64-");
  const total = 86;
  const sharedText = largeText(0); // repeated giant payloads are exactly what the old unbounded writer could persist
  const pending: PendingResume[] = Array.from({ length: total }, (_, i) => ({
    agentId: "agent-1",
    turnId: `gate:blocked-over64-${String(i).padStart(2, "0")}`,
    origin: "gate-blocked",
    nativeIds: ["native-1"],
    timelineSeqEnd: 0,
    createdAt: BASE + i,
    confirmed: true,
    dispatchState: "pending",
    messageId: `r114r2-over64-${String(i).padStart(3, "0")}`,
    text: sharedText,
    gateSeq: i + 1,
  }));
  let raw = JSON.stringify({ ...emptyState(), autoSwitchEnabled: true, pendingResumes: pending } satisfies PluginState);
  const bytes = Buffer.byteLength(raw, "utf8");
  assert.ok(bytes > LEGACY_PARSE_LIMIT, `fixture must exceed 64 MiB, got ${bytes}`);
  const file = join(dir, "state.json");
  await writeFile(file, raw, { mode: 0o600 });
  const originalHash = await hashFile(file);
  assert.equal(await hashFile(file), originalHash);
  raw = "";

  const logs: string[] = [];
  const state = new StateStore(dir, { now: () => BASE, log: (line) => logs.push(line) });
  await state.load();
  assert.equal(state.isAvailable, false, ">64 MiB legacy file must not be silently reset into an available empty ledger");
  assert.equal(state.loadNotice?.kind, "capacity-quarantine");
  assert.match(state.loadNotice?.message ?? "", /64|安全解析|保留|容量/);
  assert.equal(state.loadNotice?.originalBytes, bytes);
  assert.equal("backupPath" in (state.loadNotice ?? {}), false);
  assert.equal(await hashFile(file), originalHash, "the >64 MiB original file is preserved byte-for-byte");
  assert.ok(!(await readdir(dir)).some((name) => name.startsWith("state.json.corrupt-")), "no corrupt backup/rename or empty reset");
  assert.ok(logs.some((line) => /容量|解析|保留/.test(line)));
  const updateError = await state.update((draft) => { draft.autoSwitchEnabled = false; }).then(() => null, (reason: unknown) => reason);
  assert.equal((updateError as { code?: string })?.code, "STATE_LEDGER_QUARANTINED");
  await state.retryLoadNow();
  assert.equal(state.isAvailable, false, "explicit retry keeps quarantining the untouched oversized file");
  assert.equal(state.loadNotice?.kind, "capacity-quarantine");
  assert.equal(await hashFile(file), originalHash);
  state.dispose();
});

test("R114-r2 F1: an externalized needs-user-check deliverable entry hydrates its verbatim text on manual retry and redelivers exactly once", async (t) => {
  const dir = await tempDir(t, "r114r2-f1-retry-hydrate-");
  const total = 11;
  const texts = Array.from({ length: total }, (_, i) => largeText(i));
  const retryable: PendingResume = {
    agentId: "agent-1",
    turnId: "gate:blocked-00",
    origin: "gate-blocked",
    nativeIds: ["native-1"],
    timelineSeqEnd: 0,
    createdAt: BASE,
    confirmed: true,
    dispatchState: "needs-user-check",
    messageId: deterministicResumeMessageId("agent-1", "gate:blocked-00"),
    text: texts[0],
    gateSeq: 1,
    lastError: "上次补发未在 60 秒内确认启动，请核对会话后决定是否手动补发。",
  };
  const undeliverable = texts.slice(1).map((text, i) => undefinedGateEntry(i + 1, text));
  const legacy: PluginState = {
    ...emptyState(),
    autoSwitchEnabled: true,
    pendingResumes: [retryable, ...undeliverable],
  };
  const raw = JSON.stringify(legacy);
  assert.ok(Buffer.byteLength(raw, "utf8") > LEDGER_LIMIT);
  await writeFile(join(dir, "state.json"), raw, { mode: 0o600 });

  const state = new StateStore(dir, { now: () => BASE });
  await state.load();
  assert.equal(state.isAvailable, true);
  assert.equal(state.loadNotice, null);
  assert.equal(state.current.pendingResumes.length, total);
  const external = state.current.pendingResumes[0]!;
  assert.equal(external.dispatchState, "needs-user-check");
  assert.equal(external.gateUndeliverable, undefined, "manual-confirmation retryability must stay unchanged");
  assert.equal(external.text, undefined);
  assert.ok(external.textRef);
  assert.equal(await resolveTextFromDiskOrLedger(dir, external), texts[0]);
  for (let i = 1; i < total; i += 1) assertUndeliverableSemantics(state.current.pendingResumes[i]!, undeliverable[i - 1]!);

  const agent: AgentDetail = {
    id: "agent-1", provider: "antigravity", status: "idle", model: "gemini-4-neon",
    archivedAt: null, lastUserMessageAt: null, activeTurn: null, pendingPermissions: [],
  };
  const now = Date.now();
  const quota: NormalizedAccountQuota = {
    fetchedAt: now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{
      groupId: "gemini", name: "Gemini Models",
      w5h: { remaining: 0.9, resetAt: now + 3_600_000, observedAt: now },
      weekly: { remaining: 0.9, resetAt: now + 86_400_000, observedAt: now },
    }],
  };
  const entries: TimelineEntry[] = [];
  const sent: Array<{ agentId: string; messageId: string; text: string }> = [];
  const deps: TransactionDeps = {
    state,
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
  };
  const engine = new SwitchEngine(deps);
  await engine.initialize();
  await engine.retryNeedsUserCheck("agent-1");
  assert.equal(sent.length, 1, "manual retry dispatches the hydrated entry exactly once");
  assert.equal(sent[0]!.text, texts[0], "the externalized original text is sent verbatim, never an empty replacement");
  assert.equal(sent[0]!.messageId, retryable.messageId);
  assert.equal(state.current.pendingResumes.length, total - 1, "only the delivered entry settles; undeliverables remain visible");
  for (let i = 1; i < total; i += 1) assertUndeliverableSemantics(state.current.pendingResumes[i - 1]!, undeliverable[i - 1]!);
  await engine.processResumes();
  assert.equal(sent.length, 1, "no duplicate redelivery on the next resume round");
  assert.equal(state.current.sentKeys.length, 1);
  engine.dispose();
  state.dispose();
  // No spool files are involved in pure text externalization.
  assert.deepEqual(await readdir(blockedPromptSpoolDir(dir)).catch(() => [] as string[]), []);
});
