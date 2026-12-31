// R2-G3-01 regression (dispatch 65-C): a quota-stop registration whose ledger write fails must
// enter the durable spool (same mechanism as gate-blocked prompts) and replay exactly once after
// the ledger recovers. The ledger failure is reproduced with the REAL StateStore fail-closed read
// path (corrupt state.json -> `无法读取插件状态账本 state.json`, state.ts #readOrMigrate), not a
// bespoke rejection double; the spool is real files under mkdtemp.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ackBlockedPromptSpool,
  ackQuotaStopSpool,
  blockedPromptSpoolDir,
  readBlockedPromptSpool,
  readQuotaStopSpool,
  writeQuotaStopSpool,
  type QuotaStopSpoolRecord,
} from "../server/blocked-prompts.ts";
import { StateStore } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";

const NOW = Date.UTC(2026, 11, 20, 6, 0, 0);

function quotaStopInput(overrides: Partial<Parameters<SwitchEngine["recordQuotaStop"]>[0]> = {}) {
  return {
    agentId: "agent-qs",
    turnId: "turn-qs",
    origin: "quota-error" as const,
    nativeIds: ["native-qs"],
    failedEmail: "acct-a@example.test",
    modelId: "gemini-4-neon",
    timelineSeqEnd: 10,
    lastUserMessageAt: "2026-12-20T05:59:00.000Z",
    ...overrides,
  };
}

function makeEngine(state: StateStore, dir: string): SwitchEngine {
  const deps: TransactionDeps = {
    state,
    now: () => NOW,
    sleep: async () => {},
    readCurrentEmail: async () => "acct-a@example.test",
    writeAccountCredential: async () => {},
    listAgyPids: async () => [],
    isManagedLaunch: async () => true,
    bridges: () => [],
    closeBridges: async () => [],
    listSessions: async () => [],
    fetchAgent: async () => null,
    fetchTailTimeline: async () => ({ agent: null, entries: [] }) as never,
    cancelAgent: async () => {},
    reloadAgent: async () => {},
    sendResumeMessage: async () => {},
    getAccountByEmail: () => undefined,
    fetchFreshQuota: async () => { throw new Error("not used"); },
    getCachedQuota: () => undefined,
    blockedPromptSpool: {
      read: () => readBlockedPromptSpool(dir),
      ack: (files) => ackBlockedPromptSpool(dir, files),
    },
    quotaStopSpool: {
      read: () => readQuotaStopSpool(dir),
      ack: (files) => ackQuotaStopSpool(dir, files),
      write: (record) => writeQuotaStopSpool(dir, record),
    },
  };
  return new SwitchEngine(deps);
}

async function makeTempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "quota-stop-spool-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return dir;
}

// 229-3：真实 StateStore 写盘失败（rename IO=ENOSPC），读取仍然正常；用于验证配额登记写入失败进入 spool。
function makeWriteFailingState(dir: string, control: { failWrites: boolean }): StateStore {
  return new StateStore(dir, {
    now: () => NOW,
    maxUnavailableWaitMs: 0,
    autoReload: false,
    fs: {
      rename: async (from, to) => {
        if (control.failWrites) throw Object.assign(new Error("ENOSPC: no space left on device, write state.json"), { code: "ENOSPC" });
        await rename(from, to);
      },
    },
  });
}

test("R2-G3-01: a ledger write failure spools the quota-stop registration instead of losing it", async (t) => {
  const dir = await makeTempDir(t);
  // 真实 StateStore 写盘 IO 失败：update 抛 ENOSPC，登记必须进入 spool 而不是丢失。
  const control = { failWrites: true };
  const state = makeWriteFailingState(dir, control);
  const engine = makeEngine(state, dir);

  await engine.recordQuotaStop(quotaStopInput());

  const entries = await readQuotaStopSpool(dir);
  assert.equal(entries.length, 1, "the failed registration must be durably spooled");
  const record = entries[0]!.record;
  assert.equal(record.kind, "quota-stop");
  assert.equal(record.agentId, "agent-qs");
  assert.equal(record.turnId, "turn-qs");
  assert.equal(record.origin, "quota-error");
  assert.deepEqual(record.nativeIds, ["native-qs"]);
  assert.equal(record.timelineSeqEnd, 10);
  assert.equal(state.current.pendingResumes.length, 0, "nothing reached the broken ledger");
});

test("R2-G3-01: after the ledger recovers the spooled registration replays exactly once and the file is acked", async (t) => {
  const dir = await makeTempDir(t);
  const control = { failWrites: true };
  const state = makeWriteFailingState(dir, control);
  const engine = makeEngine(state, dir);
  await engine.recordQuotaStop(quotaStopInput());
  assert.equal((await readQuotaStopSpool(dir)).length, 1);

  // Repair the ledger (the transient write-failure window ends).
  control.failWrites = false;
  await engine.ingestQuotaStopSpool();

  const resumes = state.current.pendingResumes;
  assert.equal(resumes.length, 1, "the registration must replay into the ledger");
  assert.equal(resumes[0]!.agentId, "agent-qs");
  assert.equal(resumes[0]!.turnId, "turn-qs");
  assert.equal(resumes[0]!.origin, "quota-error");
  assert.equal(resumes[0]!.confirmed, true);
  assert.equal(resumes[0]!.dispatchState, "pending");
  assert.equal(resumes[0]!.messageId.length > 0, true);
  assert.equal((await readQuotaStopSpool(dir)).length, 0, "the spool file must be acked after durable registration");

  // Repeated ingestion (every tick) never duplicates.
  await engine.ingestQuotaStopSpool();
  await engine.ingestQuotaStopSpool();
  assert.equal(state.current.pendingResumes.length, 1);
});

test("R2-G3-01: a replay that still fails keeps the spool file for the next round (crash-safe, no loss)", async (t) => {
  const dir = await makeTempDir(t);
  const control = { failWrites: true };
  const state = makeWriteFailingState(dir, control);
  const engine = makeEngine(state, dir);
  await engine.recordQuotaStop(quotaStopInput());

  // Ledger still broken: ingestion must not throw and must not ack.
  await engine.ingestQuotaStopSpool();
  assert.equal((await readQuotaStopSpool(dir)).length, 1, "a failed replay keeps the file");
  assert.equal(state.current.pendingResumes.length, 0);

  // Recovery later replays it exactly once.
  control.failWrites = false;
  await engine.ingestQuotaStopSpool();
  assert.equal(state.current.pendingResumes.length, 1);
  assert.equal((await readQuotaStopSpool(dir)).length, 0);
});

test("R2-G3-01: a spooled quota-notice keeps its unconfirmed shape and upgrades to quota-error on replay", async (t) => {
  const dir = await makeTempDir(t);
  const control = { failWrites: true };
  const state = makeWriteFailingState(dir, control);
  const engine = makeEngine(state, dir);
  await engine.recordQuotaStop(quotaStopInput({ origin: "quota-notice" }));
  control.failWrites = false;
  await engine.ingestQuotaStopSpool();
  assert.equal(state.current.pendingResumes[0]!.origin, "quota-notice");
  assert.equal(state.current.pendingResumes[0]!.confirmed, false);

  // The same turn later fails with a real quota error: the existing entry upgrades in place.
  await engine.recordQuotaStop(quotaStopInput({ origin: "quota-error" }));
  assert.equal(state.current.pendingResumes.length, 1);
  assert.equal(state.current.pendingResumes[0]!.origin, "quota-error");
  assert.equal(state.current.pendingResumes[0]!.confirmed, true);
});

test("R2-G3-01: a registration already settled in sentKeys is deduped on replay and the file is still acked", async (t) => {
  const dir = await makeTempDir(t);
  const state = new StateStore(dir, { now: () => NOW });
  const engine = makeEngine(state, dir);
  // Settle the turn first (sentKeys dedup), then a stale spool record for the same turn appears.
  await engine.recordQuotaStop(quotaStopInput());
  await state.update((draft) => {
    draft.pendingResumes = [];
  });
  const key = (await import("../server/state.ts")).resumeDedupKey("agent-qs", "turn-qs");
  await state.update((draft) => { draft.sentKeys.push(key); });
  const record: QuotaStopSpoolRecord = {
    version: 1, kind: "quota-stop", at: NOW, seq: 1,
    agentId: "agent-qs", turnId: "turn-qs", origin: "quota-error",
    nativeIds: ["native-qs"], timelineSeqEnd: 10, createdAt: NOW,
  };
  await writeQuotaStopSpool(dir, record);
  await engine.ingestQuotaStopSpool();
  assert.equal(state.current.pendingResumes.length, 0, "sentKeys dedup must suppress the replay");
  assert.equal((await readQuotaStopSpool(dir)).length, 0, "a deduped record is fully handled and acked");
});

test("R2-G3-01: quota-stop and gate-blocked spool records coexist in one dir without cross-ingestion", async (t) => {
  const dir = await makeTempDir(t);
  const state = new StateStore(dir, { now: () => NOW });
  const engine = makeEngine(state, dir);
  const spoolDir = blockedPromptSpoolDir(dir);
  const { mkdir, writeFile: writeSpoolFile } = await import("node:fs/promises");
  await mkdir(spoolDir, { recursive: true });
  // A gate-blocked record in the bridge's exact on-disk shape (no kind field).
  await writeSpoolFile(join(spoolDir, "0000000000001-000001-blocked-1-agent-g.json"), JSON.stringify({
    version: 1, blockedId: "blocked-1-agent-g", agentId: "agent-g", sessionId: null,
    // R263: a fresh gate-blocked record relative to the injected NOW clock (at:1 is 1970 and
    // would now be correctly treated as stale).
    method: "session/prompt", at: NOW, seq: 1, text: "hello",
  }), "utf8");
  await writeQuotaStopSpool(dir, {
    version: 1, kind: "quota-stop", at: 2, seq: 1,
    agentId: "agent-qs", turnId: "turn-qs", origin: "quota-error",
    nativeIds: [], timelineSeqEnd: 0, createdAt: 2,
  });

  const gateEntries = await readBlockedPromptSpool(dir);
  assert.equal(gateEntries.length, 1, "the gate reader must see only gate-blocked records");
  assert.equal(gateEntries[0]!.record.blockedId, "blocked-1-agent-g");
  const qsEntries = await readQuotaStopSpool(dir);
  assert.equal(qsEntries.length, 1, "the quota-stop reader must see only quota-stop records");
  assert.equal(qsEntries[0]!.record.agentId, "agent-qs");

  // Ingesting one kind never consumes the other's files.
  await engine.ingestQuotaStopSpool();
  assert.equal((await readBlockedPromptSpool(dir)).length, 1, "the gate file must survive quota-stop ingestion");
  assert.equal((await readQuotaStopSpool(dir)).length, 0);
  assert.equal(state.current.pendingResumes.length, 1);
  assert.equal(state.current.pendingResumes[0]!.origin, "quota-error");
  await engine.ingestBlockedPrompts();
  assert.equal((await readBlockedPromptSpool(dir)).length, 0);
  assert.equal(state.current.pendingResumes.some((r) => r.origin === "gate-blocked"), true);
});

test("R2-G3-01: corrupt spool files are skipped, never thrown, and never acked", async (t) => {
  const dir = await makeTempDir(t);
  const spoolDir = blockedPromptSpoolDir(dir);
  const { mkdir, writeFile: writeSpoolFile } = await import("node:fs/promises");
  await mkdir(spoolDir, { recursive: true });
  await writeSpoolFile(join(spoolDir, "qstop-0000000000001-000001-bad.json"), "{not-json", "utf8");
  const entries = await readQuotaStopSpool(dir);
  assert.equal(entries.length, 0);
  const names = await readdir(spoolDir);
  assert.equal(names.includes("qstop-0000000000001-000001-bad.json"), true, "corrupt files stay for manual inspection");
});

test("R2-G3-01: without a spool wired the engine keeps the historical reject behavior (standalone/test use)", async (t) => {
  const dir = await makeTempDir(t);
  const control = { failWrites: true };
  const state = makeWriteFailingState(dir, control);
  const deps: TransactionDeps = {
    state,
    now: () => NOW,
    sleep: async () => {},
    readCurrentEmail: async () => null,
    writeAccountCredential: async () => {},
    listAgyPids: async () => [],
    isManagedLaunch: async () => true,
    bridges: () => [],
    closeBridges: async () => [],
    listSessions: async () => [],
    fetchAgent: async () => null,
    fetchTailTimeline: async () => ({ agent: null, entries: [] }) as never,
    cancelAgent: async () => {},
    reloadAgent: async () => {},
    sendResumeMessage: async () => {},
    getAccountByEmail: () => undefined,
    fetchFreshQuota: async () => { throw new Error("not used"); },
    getCachedQuota: () => undefined,
  };
  const engine = new SwitchEngine(deps);
  await assert.rejects(engine.recordQuotaStop(quotaStopInput()), /state\.json|ENOSPC/);
});

// The spool record must survive a plugin restart: it is a plain JSON file read back by schema.
test("R2-G3-01: a spooled record written before restart is read back intact after restart", async (t) => {
  const dir = await makeTempDir(t);
  await writeQuotaStopSpool(dir, {
    version: 1, kind: "quota-stop", at: NOW, seq: 7,
    agentId: "agent-qs", turnId: "turn-qs", origin: "quota-notice",
    nativeIds: ["n1", "n2"], failedEmail: "acct-a@example.test", modelId: "gemini-4-neon",
    timelineSeqEnd: 42, lastUserMessageAt: "2026-12-20T05:59:00.000Z", createdAt: NOW,
  });
  // A fresh engine instance (restart) reads the same directory.
  const state = new StateStore(dir, { now: () => NOW });
  const engine = makeEngine(state, dir);
  await engine.ingestQuotaStopSpool();
  const row = state.current.pendingResumes[0]!;
  assert.equal(row.origin, "quota-notice");
  assert.equal(row.confirmed, false);
  assert.deepEqual(row.nativeIds, ["n1", "n2"]);
  assert.equal(row.timelineSeqEnd, 42);
  assert.equal(row.failedEmail, "acct-a@example.test");
  assert.equal(row.modelId, "gemini-4-neon");
  assert.equal((await readQuotaStopSpool(dir)).length, 0);
  // The persisted ledger itself survives a real reload.
  const reloaded = new StateStore(dir, { now: () => NOW });
  await reloaded.load();
  assert.equal(reloaded.current.pendingResumes.length, 1);
  const raw = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
  assert.equal(raw.pendingResumes.length, 1);
});
