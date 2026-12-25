/**
 * 派单 240-F2 r3 / R114-r3：
 * - R3-R1：capacity-quarantine 必须 fail-closed，禁止开闸与发布 idle guard 覆盖旧 active 守卫；
 * - Z1：ledger-payloads 外置载荷按活跃 textRef 引用 best-effort GC；
 * - Z2：隔离态下 agent.turn.after / settleTurnOutcome 静默早退，不持续抛隔离错误。
 */
import assert from "node:assert/strict";
import { access, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SwitchGuardWriter, gateOf, projectGuard, type GateViewInput, type SwitchGuardFile } from "../server/switch-guard.ts";
import { SwitchPublisher } from "../server/switch-publisher.ts";
import { RuntimeBroker } from "../server/runtime-broker.ts";
import { StateStore, emptyState, type PendingResume, type PluginState } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";
import { ledgerPayloadDir, writeLedgerTextPayload } from "../server/ledger-payloads.ts";
import type { AgentDetail, TimelineTail } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";

const BASE = Date.UTC(2026, 11, 25, 6, 0, 0);
const LEDGER_LIMIT = 8 * 1024 * 1024;

function irreducibleActiveState(): PluginState {
  return {
    ...emptyState(),
    autoSwitchEnabled: true,
    lastUsedAt: { "acct-a": BASE - 10 },
    transaction: {
      id: "tx-active-r3",
      accountId: "acct-b",
      targetEmail: "acct-b@example.test",
      priorEmail: "acct-a@example.test",
      originPriorAccountId: "acct-a",
      originPriorEmail: "acct-a@example.test",
      excludedAccountIds: [],
      auto: true,
      allowInterrupt: true,
      phase: "draining",
      // 8,400,000 UTF-8 bytes of non-text-metadata prose: not spillable/externalizable.
      detail: "中".repeat(2_800_000),
      ids: ["s1"],
      interruptedIds: [],
      originalNativeIds: { s1: ["native-s1"] },
      outcomes: { s1: { email: "acct-b@example.test", verified: false } },
      startedAt: BASE - 5_000,
    },
  };
}

async function makeTempDir(t: { after(fn: () => unknown): void }, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return dir;
}

function engineDeps(state: StateStore, onChanged?: () => void): TransactionDeps {
  const agent: AgentDetail = {
    id: "s1", provider: "antigravity", status: "idle", model: "gemini-4-neon",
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
  const tail: TimelineTail = { agent, entries: [] };
  return {
    state,
    now: () => BASE,
    readCurrentEmail: async () => "acct-a@example.test",
    writeAccountCredential: async () => {},
    listAgyPids: async () => [],
    isManagedLaunch: async () => true,
    bridges: () => [],
    closeBridges: async () => [],
    listSessions: async () => [],
    fetchAgent: async () => agent,
    fetchTailTimeline: async () => tail,
    cancelAgent: async () => {},
    reloadAgent: async () => {},
    sendResumeMessage: async () => {},
    getAccountByEmail: (email) => email === "acct-a@example.test" ? { id: "acct-a", email } : email === "acct-b@example.test" ? { id: "acct-b", email } : undefined,
    fetchFreshQuota: async () => quota,
    getCachedQuota: () => quota,
    ...(onChanged ? { onChanged } : {}),
  };
}

test("R114-r3 R3-R1: active draining transaction in an irreducible quarantined ledger boot stays fail-closed and never overwrites the pre-existing active switch-guard with idle", async (t) => {
  const dir = await makeTempDir(t, "r114r3-guard-quarantine-");
  const legacy = irreducibleActiveState();
  const raw = JSON.stringify(legacy);
  const originalBytes = Buffer.byteLength(raw, "utf8");
  assert.ok(originalBytes > LEDGER_LIMIT && originalBytes < 64 * 1024 * 1024, `fixture must be irreducible below 64 MiB, got ${originalBytes}`);
  const statePath = join(dir, "state.json");
  await writeFile(statePath, raw, { mode: 0o600 });

  // Pre-existing guard written by the previous/real active generation: must remain byte-for-byte intact.
  const oldGuard: SwitchGuardFile = {
    version: 1,
    provider: "antigravity",
    pid: 424242,
    epoch: "old-epoch-active-r3",
    active: true,
    phase: "draining",
    gateBlocked: true,
    allowedAgentIds: [],
    pendingResumeAgentIds: ["s1"],
    txId: "tx-active-r3-guard",
    updatedAt: BASE - 2_500,
    quotaWaiting: false,
    lastSwitch: { id: "tx-previous-success", at: BASE - 90_000 },
  };
  const guardPath = join(dir, "switch-guard.json");
  const oldGuardRaw = JSON.stringify(oldGuard, null, 2) + "\n";
  await writeFile(guardPath, oldGuardRaw, { mode: 0o600 });

  const logs: string[] = [];
  const store = new StateStore(dir, { now: () => BASE, log: (line) => logs.push(line) });
  await store.load();
  assert.equal(store.isAvailable, false);
  assert.equal(store.isQuarantined, true);
  assert.equal(store.loadNotice?.kind, "capacity-quarantine");
  assert.equal(await readFile(statePath, "utf8"), raw, "quarantine leaves the old ledger untouched");

  // Real RuntimeBroker is explicitly open first, proving republish actually closes it under quarantine.
  const broker = new RuntimeBroker(dir);
  broker.setGate(false);
  assert.equal(broker.isBlocked(), false);
  assert.deepEqual(broker.allowedAgentIds(), []);

  const writer = new SwitchGuardWriter(dir, {
    epoch: "new-epoch-after-restart",
    now: () => BASE + 1_000,
    autoRetry: false,
    log: (line) => logs.push(line),
  });
  let publisher: SwitchPublisher | null = null;
  const engine = new SwitchEngine(engineDeps(store, () => { publisher?.republish(); }));
  publisher = new SwitchPublisher({
    readCommitted: () => store.isAvailable ? store.current.transaction : null,
    ledgerQuarantined: () => store.isQuarantined,
    applyGate: (gate) => { broker.setGate(gate.blocked, { allowAgentIds: gate.allowAgentIds }); },
    writer,
    readDisplay: () => ({
      resuming: engine.isResuming,
      pendingResumeAgentIds: engine.pendingResumeAgentIds,
      quotaWaiting: false,
      suppressIdlePendingResumes: true,
    }),
    now: () => BASE + 1_000,
  });
  try {
    await engine.initialize();
    await writer.flush();
    assert.equal(broker.isBlocked(), true, "quarantined unknown ledger must force the real broker gate closed");
    assert.deepEqual(broker.allowedAgentIds(), [], "quarantine never allows any agent through");
    assert.deepEqual(publisher.lastAppliedGate, { blocked: true, allowAgentIds: [] });
    assert.equal(await readFile(guardPath, "utf8"), oldGuardRaw, "pre-existing active guard must not be overwritten by idle while quarantined");
    const diskGuard = JSON.parse(await readFile(guardPath, "utf8")) as SwitchGuardFile;
    assert.equal(diskGuard.active, true);
    assert.equal(diskGuard.phase, "draining");
    assert.equal(diskGuard.gateBlocked, true);
    assert.equal(diskGuard.txId, "tx-active-r3-guard");
    assert.equal(diskGuard.epoch, "old-epoch-active-r3");
    // Repeated republish (e.g. tick/onChanged) remains fail-closed and still never touches the guard.
    const second = publisher.republish();
    await writer.flush();
    assert.deepEqual(second.gate, { blocked: true, allowAgentIds: [] });
    assert.equal(second.guard.active, true);
    assert.equal(second.guard.gateBlocked, true);
    assert.equal(await readFile(guardPath, "utf8"), oldGuardRaw);
    assert.equal(broker.isBlocked(), true);
    assert.ok(!logs.some((line) => line.includes("中中中中中")), "quarantine logs never include ledger prose");

    // Pure projection also treats quarantine as an explicit third state, never as "no transaction => idle/open".
    const quarantineView: GateViewInput = { tx: null, ledgerQuarantined: true };
    assert.deepEqual(gateOf(quarantineView), { blocked: true, allowAgentIds: [] });
    const projected = projectGuard({ ...quarantineView, resuming: false, pendingResumeAgentIds: [] });
    assert.equal(projected.active, true);
    assert.equal(projected.gateBlocked, true);
    assert.deepEqual(projected.allowedAgentIds, []);
  } finally {
    engine.dispose();
    store.dispose();
    await writer.dispose().catch(() => undefined);
  }
  // Disposing the new-generation writer must also never overwrite the old epoch's active guard.
  assert.equal(await readFile(guardPath, "utf8"), oldGuardRaw);
});

test("R114-r3 Z1: ledger-payloads GC removes orphans and stale tmp only after the last reference is durably removed, keeping shared refs", async (t) => {
  const dir = await makeTempDir(t, "r114r3-payload-gc-");
  const state = new StateStore(dir, { now: () => BASE });
  await state.load();
  const payloadDir = ledgerPayloadDir(dir);
  const textA = "共享正文A：同一个 ref 被两条待处理记录引用。";
  const textB = "正文B：仍被账本引用，必须保留。";
  const textC = "孤儿正文C：没有任何 pendingResumes[*].textRef 引用。";
  const refA = await writeLedgerTextPayload(dir, textA);
  const refB = await writeLedgerTextPayload(dir, textB);
  assert.equal(await writeLedgerTextPayload(dir, textA), refA, "same text shares one content-addressed ref");
  const fileA = join(payloadDir, `${refA}.json`);
  const fileB = join(payloadDir, `${refB}.json`);
  const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);
  const entry = (agentId: string, turnId: string, textRef: string): PendingResume => ({
    agentId, turnId, origin: "gate-blocked", nativeIds: [], timelineSeqEnd: 0, createdAt: BASE,
    confirmed: true, dispatchState: "needs-user-check", messageId: `msg-${turnId}`, textRef,
    gateSeq: 1, originalMessageId: `orig-${turnId}`, gateUndeliverable: true,
    lastError: "闸门拒绝的消息超出自动补发长度上限，请人工核对原文后补发。",
  });
  await state.update((draft) => {
    draft.pendingResumes.push(
      entry("agent-a1", "turn-a1", refA),
      entry("agent-a2", "turn-a2", refA),
      entry("agent-b", "turn-b", refB),
    );
  });
  assert.equal(await exists(fileA), true);
  assert.equal(await exists(fileB), true);

  // Remove ONE of two shared references: the last active reference still protects the payload.
  await state.update((draft) => { draft.pendingResumes = draft.pendingResumes.filter((r) => r.turnId !== "turn-a1"); });
  assert.equal(state.current.pendingResumes.some((r) => r.textRef === refA), true);
  assert.equal(await exists(fileA), true, "a still-shared payload must never be garbage collected");
  assert.equal(JSON.parse(await readFile(fileA, "utf8")).text, textA);
  assert.equal(await exists(fileB), true);

  // Create an unreferenced orphan and both an expired and a fresh tmp fragment, then remove A's last ref.
  const refC = await writeLedgerTextPayload(dir, textC);
  const orphanC = join(payloadDir, `${refC}.json`);
  const staleTmp = join(payloadDir, `${refB}.json.deadbeef.tmp`);
  const freshTmp = join(payloadDir, `${refB}.json.feedface.tmp`);
  await writeFile(staleTmp, "{\"partial\":", { mode: 0o600 });
  const old = new Date(Date.now() - 2 * 60 * 60_000);
  await utimes(staleTmp, old, old);
  await writeFile(freshTmp, "{\"inProgress\":true}", { mode: 0o600 });
  assert.equal(await exists(orphanC), true);
  // Successful ledger commit triggers best-effort reclamation against the new active ref set.
  await state.update((draft) => {
    draft.pendingResumes = draft.pendingResumes.filter((r) => r.turnId !== "turn-a2");
    draft.sentKeys.push("r114-r3-gc-trigger");
  });
  assert.equal(state.current.pendingResumes.some((r) => r.textRef === refA), false);
  assert.equal(await exists(fileA), false, "payload is reclaimed once its last ledger reference is durably removed");
  assert.equal(await exists(orphanC), false, "any unreferenced orphan payload is reclaimed after a successful commit");
  assert.equal(await exists(staleTmp), false, "expired tmp fragments are cleaned");
  assert.equal(await exists(freshTmp), true, "fresh tmp fragments within the grace window are left for their writer");
  assert.equal(await exists(fileB), true, "payload B remains while referenced");
  assert.equal(JSON.parse(await readFile(fileB, "utf8")).text, textB);
  assert.deepEqual((await readdir(payloadDir)).filter((n) => n.endsWith(".json")).sort(), [`${refB}.json`]);

  // Removing B's last reference reclaims B as well.
  await state.update((draft) => { draft.pendingResumes = draft.pendingResumes.filter((r) => r.turnId !== "turn-b"); });
  assert.equal(state.current.pendingResumes.length, 0);
  assert.equal(await exists(fileB), false, "the final remaining payload is reclaimed after its last reference disappears");
  state.dispose();
});

test("R114-r3 Z2: quarantined state makes the turn.after hook and settleTurnOutcome early-return silently instead of rejecting every turn", async (t) => {
  const dir = await makeTempDir(t, "r114r3-z2-hook-");
  const raw = JSON.stringify(irreducibleActiveState());
  assert.ok(Buffer.byteLength(raw, "utf8") > LEDGER_LIMIT);
  await writeFile(join(dir, "state.json"), raw, { mode: 0o600 });
  const store = new StateStore(dir, { now: () => BASE, log: () => {} });
  await store.load();
  assert.equal(store.isQuarantined, true);
  const engine = new SwitchEngine(engineDeps(store));
  await engine.initialize();
  await assert.doesNotReject(
    () => engine.settleTurnOutcome("s1", "turn-after-quarantine", "completed"),
    "engine-level settlement is a no-op while the ledger is quarantined/unavailable",
  );
  assert.equal(await readFile(join(dir, "state.json"), "utf8"), raw);
  engine.dispose();
  store.dispose();

  const indexPath = join(dirname(fileURLToPath(import.meta.url)), "..", "index.server.ts");
  const source = await readFile(indexPath, "utf8");
  const hookStart = source.indexOf('server.addHook("agent.turn.after"');
  assert.ok(hookStart > 0, "agent.turn.after hook must exist");
  const nextHook = source.indexOf("server.addHook(", hookStart + 20);
  const hookBody = source.slice(hookStart, nextHook > 0 ? nextHook : hookStart + 5_000);
  assert.match(hookBody, /stateStore\.isQuarantined|state\.isQuarantined/);
  assert.ok(hookBody.indexOf("isQuarantined") < hookBody.indexOf("settleTurnOutcome"), "hook checks quarantine before attempting settlement");
});
