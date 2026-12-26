/**
 * 派单 242-AG-r136 / R136 AG-1（高优先数据保全）：
 * 损坏账本 state.json 被改名为 state.json.corrupt-* 后，重置空账本触发的载荷 GC 不得删除
 * .corrupt-* 备份里仍引用的 ledger-payloads/<sha256>.json 外置正文；备份移除后孤儿载荷
 * 仍须由后续成功落盘正常回收（不能永久泄漏）。
 *
 * 两个损坏形态都真实经过旧超限账本外置 → 账本损坏 → 重载备份重置：
 *   A. schema 损坏：JSON 语法仍合法（version 非法），全部 textRef 原样存在于备份；
 *   B. 半截 JSON 语法损坏：写盘字节被截断，完整 textRef 仍可从损坏备份容错提取。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  GATE_BLOCKED_TEXT_MAX,
  StateStore,
  emptyState,
  type PendingResume,
  type PluginState,
} from "../server/state.ts";
import {
  collectCorruptLedgerBackupTextRefs,
  extractLedgerTextRefsFromCorruptBackup,
  ledgerPayloadDir,
  ledgerTextRef,
  readLedgerTextPayload,
  writeLedgerTextPayload,
} from "../server/ledger-payloads.ts";

const BASE = Date.UTC(2026, 11, 26, 3, 0, 0);
const LEDGER_LIMIT = 8 * 1024 * 1024;
/** R136-r2 REV-06: default per-backup scan ceiling exposed by server/ledger-payloads.ts. */
const REV06_BACKUP_SCAN_LIMIT_BYTES = 64 * 1024 * 1024;
const OVERLONG_ERROR = "闸门拒绝的消息超出自动补发长度上限，请人工核对原文后补发。";

function largeText(index: number): string {
  const prefix = `[r136-ag1-${String(index).padStart(2, "0")}]`;
  return prefix + "中".repeat(GATE_BLOCKED_TEXT_MAX - prefix.length);
}

function undeliverableEntry(index: number, text: string): PendingResume {
  const blockedId = `r136-blocked-${String(index).padStart(2, "0")}`;
  return {
    agentId: "agent-r136",
    turnId: `gate:${blockedId}`,
    origin: "gate-blocked",
    nativeIds: ["native-r136"],
    timelineSeqEnd: 0,
    createdAt: BASE + index,
    confirmed: true,
    dispatchState: "needs-user-check",
    messageId: `r136-message-${String(index).padStart(2, "0")}`,
    text,
    gateSeq: index + 1,
    originalMessageId: `r136-orig-${String(index).padStart(2, "0")}`,
    gateUndeliverable: true,
    lastError: OVERLONG_ERROR,
  };
}

async function tempDir(t: { after(fn: () => unknown): void }, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drives the real production externalization path: an old-writer oversized but schema-legal
 * v0.8.5-style ledger (11 max-sized gateUndeliverable entries) is loaded by StateStore, which
 * spills the verbatim prose into ledger-payloads/<sha256>.json and rewrites state.json with
 * bounded textRef fields. Returns ref -> verbatim original text for every externalized entry.
 */
async function createExternalizedLedger(dir: string): Promise<Map<string, string>> {
  const texts = Array.from({ length: 11 }, (_, index) => largeText(index));
  const originals = texts.map((text, index) => undeliverableEntry(index, text));
  const legacy: PluginState = {
    ...emptyState(),
    autoSwitchEnabled: true,
    pendingResumes: originals,
  };
  const raw = JSON.stringify(legacy);
  const legacyBytes = Buffer.byteLength(raw, "utf8");
  assert.ok(legacyBytes > LEDGER_LIMIT, `fixture must exceed the 8 MiB writer ceiling before externalization, got ${legacyBytes}`);
  const statePath = join(dir, "state.json");
  await writeFile(statePath, raw, { mode: 0o600 });

  const state = new StateStore(dir, { now: () => BASE });
  await state.load();
  try {
    assert.equal(state.isAvailable, true, "legacy oversized ledger must load via lossless externalization");
    assert.equal(state.loadNotice, null, "valid legacy ledger must not be misclassified as corrupt");
    assert.equal(state.current.pendingResumes.length, originals.length);
    const expectedByTurn = new Map(originals.map((entry, index) => [entry.turnId, texts[index]!]));
    const refs = new Map<string, string>();
    for (const entry of state.current.pendingResumes) {
      if (!entry.textRef) continue;
      const expected = expectedByTurn.get(entry.turnId);
      assert.ok(expected, `unexpected ledger entry ${entry.turnId}`);
      assert.equal(entry.textRef, ledgerTextRef(expected), "textRef is the content address of the verbatim prose");
      refs.set(entry.textRef, expected);
    }
    assert.ok(refs.size >= 1, "at least one oversized entry must have been externalized into ledger-payloads");
    for (const [ref, expected] of refs) {
      assert.equal(await readLedgerTextPayload(dir, ref), expected, `externalized payload ${ref} is readable before corruption`);
    }
    return refs;
  } finally {
    state.dispose();
  }
}

function refLiteral(ref: string): string {
  return `"textRef":"${ref}"`;
}

test("R136 AG-1: schema-corrupt ledger reset keeps every payload referenced by the .corrupt-* backup readable, then GC reclaims them after the backup is removed", async (t) => {
  const dir = await tempDir(t, "r136-ag1-schema-corrupt-");
  const refs = await createExternalizedLedger(dir);
  const statePath = join(dir, "state.json");
  const payloadDir = ledgerPayloadDir(dir);

  // Shape A: syntactically valid JSON that fails schema validation (version literal no longer 2).
  // Every textRef stays verbatim in the corrupt bytes that will become the .corrupt-* backup.
  const normalized = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
  const corruptRaw = JSON.stringify({ ...normalized, version: 999 });
  assert.doesNotThrow(() => JSON.parse(corruptRaw), "schema-corrupt fixture remains syntactically valid JSON");
  for (const ref of refs.keys()) {
    assert.ok(corruptRaw.includes(refLiteral(ref)), "schema-corrupt ledger bytes still carry the complete textRef");
  }
  await writeFile(statePath, corruptRaw, { mode: 0o600 });

  // An unrelated orphan written before the reset must still be reclaimed by the reset's GC pass.
  const orphanRef = await writeLedgerTextPayload(dir, "R136 AG-1 与损坏备份无关的孤儿正文，重置 GC 应正常回收。");
  const orphanPath = join(payloadDir, `${orphanRef}.json`);
  assert.equal(await exists(orphanPath), true);

  const logs: string[] = [];
  const reopened = new StateStore(dir, { now: () => BASE + 1_000, log: (line) => logs.push(line) });
  try {
    const fresh = await reopened.load();
    assert.equal(reopened.isAvailable, true, "corrupt ledger resets to an available empty ledger");
    assert.equal(reopened.loadNotice?.kind, "corrupt-reset");
    const backupPath = reopened.loadNotice?.backupPath;
    assert.ok(backupPath, "corrupt reset records the .corrupt-* backup path");
    assert.ok(basename(backupPath).startsWith("state.json.corrupt-"), `unexpected backup name ${basename(backupPath)}`);
    assert.ok((await readdir(dir)).some((name) => name === basename(backupPath)));
    assert.equal(await readFile(backupPath, "utf8"), corruptRaw, "backup keeps the original corrupt bytes verbatim");
    assert.equal(fresh.pendingResumes.length, 0, "reset ledger itself starts empty");
    assert.equal(await exists(orphanPath), false, "reset GC still reclaims payloads not referenced by any active ledger or corrupt backup");

    // Every payload referenced by the .corrupt-* backup must still exist and decode to the exact original prose.
    for (const [ref, expected] of refs) {
      const payloadPath = join(payloadDir, `${ref}.json`);
      assert.equal(await exists(payloadPath), true, `payload ${ref} referenced by ${basename(backupPath)} must survive the reset GC`);
      assert.equal(await readLedgerTextPayload(dir, ref), expected, `payload ${ref} must round-trip verbatim after corrupt reset`);
    }

    // A later ordinary successful write while the backup still exists must keep protecting it.
    await reopened.update((draft) => { draft.autoSwitchEnabled = true; });
    for (const [ref, expected] of refs) {
      assert.equal(await exists(join(payloadDir, `${ref}.json`)), true, `payload ${ref} stays protected while the backup exists`);
      assert.equal(await readLedgerTextPayload(dir, ref), expected);
    }

    // Removing the backup drops the protection: the next successful commit's GC reclaims all now-orphaned payloads.
    await unlink(backupPath);
    await reopened.update((draft) => { draft.sentKeys.push("r136-ag1-gc-after-schema-backup-removed"); });
    for (const ref of refs.keys()) {
      assert.equal(await exists(join(payloadDir, `${ref}.json`)), false, `payload ${ref} is reclaimed once no ledger or backup references it`);
      assert.equal(await readLedgerTextPayload(dir, ref), null, `reclaimed payload ${ref} is no longer readable`);
    }
    const remaining = (await readdir(payloadDir)).filter((name) => name.endsWith(".json"));
    assert.deepEqual(remaining, [], "no permanent payload leak remains after backup cleanup");
  } finally {
    reopened.dispose();
  }
});

test("R136 AG-1: half-written JSON corrupt backup still protects every complete textRef it carries, and GC reclaims after backup removal", async (t) => {
  const dir = await tempDir(t, "r136-ag1-truncated-json-");
  const refs = await createExternalizedLedger(dir);
  const statePath = join(dir, "state.json");
  const payloadDir = ledgerPayloadDir(dir);

  // Shape B: half-written file — cut the tail so JSON.parse fails while every complete textRef survives.
  const normalizedRaw = await readFile(statePath, "utf8");
  const truncatedRaw = normalizedRaw.slice(0, -24);
  assert.throws(() => JSON.parse(truncatedRaw), "truncated backup must be syntactically invalid JSON");
  assert.ok(truncatedRaw.length > 0);
  for (const ref of refs.keys()) {
    assert.ok(truncatedRaw.includes(refLiteral(ref)), "truncated corrupt bytes still carry the complete textRef shape");
  }
  await writeFile(statePath, truncatedRaw, { mode: 0o600 });

  const logs: string[] = [];
  const reopened = new StateStore(dir, { now: () => BASE + 2_000, log: (line) => logs.push(line) });
  try {
    const fresh = await reopened.load();
    assert.equal(reopened.isAvailable, true, "half-written ledger resets to an available empty ledger");
    assert.equal(reopened.loadNotice?.kind, "corrupt-reset");
    const backupPath = reopened.loadNotice?.backupPath;
    assert.ok(backupPath);
    assert.ok(basename(backupPath).startsWith("state.json.corrupt-"));
    assert.equal(await readFile(backupPath, "utf8"), truncatedRaw, "backup keeps the truncated corrupt bytes verbatim");
    assert.equal(fresh.pendingResumes.length, 0);

    for (const [ref, expected] of refs) {
      const payloadPath = join(payloadDir, `${ref}.json`);
      assert.equal(await exists(payloadPath), true, `payload ${ref} referenced by a truncated corrupt backup must survive`);
      assert.equal(await readLedgerTextPayload(dir, ref), expected, `payload ${ref} must stay verbatim readable from a truncated backup`);
    }

    // Additional successful commits keep protecting as long as the corrupt backup remains on disk.
    await reopened.update((draft) => { draft.autoSwitchEnabled = true; });
    for (const ref of refs.keys()) {
      assert.equal(await exists(join(payloadDir, `${ref}.json`)), true, `payload ${ref} stays protected during later commits`);
    }

    // Once the corrupt backup is cleaned up, the next successful commit reclaims the orphaned payloads.
    await unlink(backupPath);
    await reopened.update((draft) => { draft.sentKeys.push("r136-ag1-gc-after-truncated-backup-removed"); });
    for (const ref of refs.keys()) {
      assert.equal(await exists(join(payloadDir, `${ref}.json`)), false, `payload ${ref} is naturally reclaimed after its corrupt backup is removed`);
    }
    assert.deepEqual((await readdir(payloadDir)).filter((name) => name.endsWith(".json")), []);
  } finally {
    reopened.dispose();
  }
});

test("R136 AG-1: tolerant textRef extraction scans legal sha256 forms in schema-broken, truncated and pretty-printed backups without throwing", async (t) => {
  const dir = await tempDir(t, "r136-ag1-tolerant-scan-");
  const refA = ledgerTextRef("R136 容错扫描 A：schema 损坏但 JSON 合法。");
  const refB = ledgerTextRef("R136 容错扫描 B：半截 JSON 语法损坏。");
  const refC = ledgerTextRef("R136 容错扫描 C：带空白换行的美化备份。");
  const refD = ledgerTextRef("R136 容错扫描 D：截断在值后面的字段中间。");
  assert.deepEqual([...extractLedgerTextRefsFromCorruptBackup("not json at all")], [], "garbage without a textRef shape yields no refs and never throws");
  assert.deepEqual([...extractLedgerTextRefsFromCorruptBackup(JSON.stringify({ version: 999, pendingResumes: [{ textRef: refA }, { textRef: refB }] }))].sort(), [refA, refB].sort());
  assert.deepEqual([...extractLedgerTextRefsFromCorruptBackup(`{\n  "pendingResumes": [\n    { "textRef" : "${refC}" },\n    { "text":"半截`)], [refC], "pretty-printed/truncated raw JSON is scanned tolerantly");
  assert.deepEqual([...extractLedgerTextRefsFromCorruptBackup(`{"pendingResumes":[{"textRef":"${refD}","text":"cut mid-prose`)], [refD], "truncation after a complete textRef still protects it");
  const malformed = [
    `"textRef":"${refA.toUpperCase()}"`,
    `"textRef":"${refA.slice(0, 63)}"`,
    `"textRef":"${refA}0"`,
    `"textRef":"${"g".repeat(64)}"`,
    `"textRef":"${refA.slice(0, 32)}\\"`,
    `"otherKey":"${refB}"`,
  ].join(",");
  assert.deepEqual([...extractLedgerTextRefsFromCorruptBackup(`{${malformed}}`)], [], "only legal lowercase 64-hex textRef values are protected");

  // Directory-level collection: only surviving regular `state.json.corrupt-*` files count.
  await writeFile(join(dir, "state.json.corrupt-20261226T000000000Z-aaaaaaaa"), `{"version":2,"pendingResumes":[{"textRef":"${refA}"}],broken`, { mode: 0o600 });
  await writeFile(join(dir, "state.json.corrupt-20261226T000001000Z-bbbbbbbb"), JSON.stringify({ version: 1, pendingResumes: [{ textRef: refB }] }), { mode: 0o600 });
  await writeFile(join(dir, "state.json.bak"), JSON.stringify({ pendingResumes: [{ textRef: refC }] }), { mode: 0o600 });
  await writeFile(join(dir, "unrelated.corrupt-file"), JSON.stringify({ pendingResumes: [{ textRef: refC }] }), { mode: 0o600 });
  const collected = await collectCorruptLedgerBackupTextRefs(dir);
  assert.equal(collected.complete, true);
  assert.deepEqual([...collected.refs].sort(), [refA, refB].sort(), "only real state.json.corrupt-* backups contribute protection refs");

  // A missing/uninspectable directory is reported as incomplete instead of throwing; the caller
  // then fails closed and skips payload deletion for that GC round.
  const missing = await collectCorruptLedgerBackupTextRefs(join(dir, "does-not-exist"));
  assert.equal(missing.complete, false);
  assert.deepEqual([...missing.refs], []);
});

test("R136-r2 REV-01: tolerant extraction protects a complete 64-hex textRef truncated at EOF or a non-hex boundary before the closing quote, while still rejecting longer hex runs", () => {
  const refA = ledgerTextRef("R136-r2 REV-01：完整 64hex 落盘后、闭合引号前截断的正文 A。");
  const refB = ledgerTextRef("R136-r2 REV-01：完整 64hex 落盘后、闭合引号前截断的正文 B。");
  const refsOf = (raw: string): string[] => [...extractLedgerTextRefsFromCorruptBackup(raw)].sort();

  assert.deepEqual(refsOf(`{"pendingResumes":[{"textRef":"${refA}"}]}`), [refA], "normal quoted textRef still extracts");
  assert.deepEqual(refsOf(`{"pendingResumes":[{"textRef":"${refA}`), [refA], "complete 64-hex value followed by EOF before its closing quote must be protected");
  assert.deepEqual(refsOf(`"textRef":"${refA}`), [refA], "bare truncated field at EOF must be protected");
  assert.deepEqual(refsOf(`{"pendingResumes":[{"textRef":"${refA}\n"text":"half-written`), [refA], "newline non-hex truncation boundary must be protected");
  assert.deepEqual(refsOf(`"textRef":"${refA}}garbage`), [refA], "non-hex brace truncation boundary must be protected");
  assert.deepEqual(refsOf(`"textRef":"${refA}Z"`), [refA], "non-hex ASCII boundary must be protected");
  assert.deepEqual(refsOf(`{"pendingResumes":[{"textRef":"${refB}"},{"textRef":"${refA}`), [refA, refB].sort(), "every complete ref including the EOF-truncated last one is protected");

  assert.deepEqual(refsOf(`"textRef":"${refA.slice(0, 63)}`), [], "only 63 hex digits written is not a complete ref");
  for (const suffix of ["0", "a", "f", "A", "F"]) {
    assert.deepEqual(refsOf(`"textRef":"${refA}${suffix}`), [], `65-hex run ending in ${suffix} at EOF is not a legal 64-hex ref`);
    assert.deepEqual(refsOf(`"textRef":"${refA}${suffix}"`), [], `65-hex run ending in ${suffix} before a quote is not a legal 64-hex ref`);
    assert.deepEqual(refsOf(`"textRef":"${refA}${suffix} trailing`), [], `65-hex run ending in ${suffix} before a non-hex boundary is not a legal 64-hex ref`);
  }
});

test("R136-r2 REV-02: collectCorruptLedgerBackupTextRefs fails closed on symlinked or non-regular entries named state.json.corrupt-* and never follows them", async (t) => {
  const dir = await tempDir(t, "r136-r2-rev02-");
  const ref = ledgerTextRef("R136-r2 REV-02：符号链接目标里的正文引用绝不能被跟随读取。");
  const target = join(dir, "symlink-target.json");
  await writeFile(target, JSON.stringify({ version: 2, pendingResumes: [{ textRef: ref }] }), { mode: 0o600 });
  const link = join(dir, "state.json.corrupt-rev02-symlink");
  await symlink(target, link, "file");

  const viaSymlink = await collectCorruptLedgerBackupTextRefs(dir);
  assert.equal(viaSymlink.complete, false, "a symlink named state.json.corrupt-* must fail closed instead of being silently skipped");
  assert.deepEqual([...viaSymlink.refs], [], "the symlink target must not be followed or read for protection refs");

  await unlink(link);
  const anomalousDirectory = join(dir, "state.json.corrupt-rev02-directory");
  await mkdir(anomalousDirectory);
  const viaDirectory = await collectCorruptLedgerBackupTextRefs(dir);
  assert.equal(viaDirectory.complete, false, "a non-regular directory entry named state.json.corrupt-* must fail closed");
  assert.deepEqual([...viaDirectory.refs], []);

  await rm(anomalousDirectory, { recursive: true, force: true });
  const restored = await collectCorruptLedgerBackupTextRefs(dir);
  assert.equal(restored.complete, true, "removing anomalous matching entries restores a complete scan");
  assert.deepEqual([...restored.refs], [], "the non-backup target file itself is ignored");
});

test("R136-r2 REV-03: real StateStore.#writeAtomic never garbage-collects payloads while a corrupt backup entry makes protection scanning incomplete (M2 kill)", async (t) => {
  const dir = await tempDir(t, "r136-r2-rev03-");
  const state = new StateStore(dir, { now: () => BASE });
  try {
    await state.load();
    const text = "R136-r2 REV-03 外置正文：只要损坏备份保护扫描不完整，真实落盘后的 GC 必须整体跳过删除。";
    const ref = await writeLedgerTextPayload(dir, text);
    const payloadPath = join(ledgerPayloadDir(dir), `${ref}.json`);
    assert.equal(await exists(payloadPath), true);

    // An anomalous matching entry makes collectCorruptLedgerBackupTextRefs return complete:false.
    // This is the real trigger for the caller's fail-closed short-circuit in #writeAtomic.
    const incompleteTrigger = join(dir, "state.json.corrupt-rev03-incomplete");
    await mkdir(incompleteTrigger);

    // Real #writeAtomic runs after this ordinary update. Under the M2 mutation (the complete:false
    // short-circuit deleted from server/state.ts) the empty active set would delete payloadPath.
    await state.update((draft) => { draft.autoSwitchEnabled = true; });
    assert.equal(state.current.autoSwitchEnabled, true, "the ledger commit itself still succeeds");
    assert.equal(await exists(payloadPath), true, "payload must never be GC-deleted while backup protection scanning is incomplete (M2)");
    assert.equal(await readLedgerTextPayload(dir, ref), text, "the protected payload stays verbatim readable");

    // A second distinct commit must keep failing closed too.
    await state.update((draft) => { draft.sentKeys.push("r136-r2-rev03-while-incomplete"); });
    assert.equal(await exists(payloadPath), true);
    assert.equal(await readLedgerTextPayload(dir, ref), text);

    // Once the obstacle is removed the scan is complete again and the orphan is normally reclaimed.
    await rm(incompleteTrigger, { recursive: true, force: true });
    const completeScan = await collectCorruptLedgerBackupTextRefs(dir);
    assert.equal(completeScan.complete, true);
    await state.update((draft) => { draft.sentKeys.push("r136-r2-rev03-after-obstacle-removed"); });
    assert.equal(await exists(payloadPath), false, "orphan payload is naturally reclaimed once the protection scan is complete");
    assert.equal(await readLedgerTextPayload(dir, ref), null);
  } finally {
    state.dispose();
  }
});

test("R136-r2 REV-06: corrupt backup scan caps per-file bytes, fails closed on oversized backups without reading them, and still extracts refs from normal multi-MB backups", async (t) => {
  const dir = await tempDir(t, "r136-r2-rev06-");
  const ref = ledgerTextRef("R136-r2 REV-06：正常数 MB 备份末尾的引用仍须完整提取。");
  const normalName = "state.json.corrupt-rev06-normal-multimb";
  const normalPath = join(dir, normalName);
  const filler = "x".repeat(6 * 1024 * 1024);
  await writeFile(normalPath, `{"padding":"${filler}","pendingResumes":[{"textRef":"${ref}"}]}`, { mode: 0o600 });
  assert.ok((await stat(normalPath)).size > 6 * 1024 * 1024);
  const normal = await collectCorruptLedgerBackupTextRefs(dir);
  assert.equal(normal.complete, true, "a normal multi-MB corrupt backup is read and scanned completely");
  assert.deepEqual([...normal.refs], [ref], "a textRef near the end of a multi-MB backup is extracted");
  await unlink(normalPath);

  const hugePath = join(dir, "state.json.corrupt-rev06-oversized");
  await writeFile(hugePath, "", { mode: 0o600 });
  await truncate(hugePath, REV06_BACKUP_SCAN_LIMIT_BYTES + 1);
  assert.equal((await stat(hugePath)).size, REV06_BACKUP_SCAN_LIMIT_BYTES + 1, "oversized sparse backup exceeds the 64 MiB per-file ceiling");
  const oversized = await collectCorruptLedgerBackupTextRefs(dir);
  assert.equal(oversized.complete, false, "an oversized corrupt backup must fail closed so payloads are never GC-deleted from an unscanned backup");
  assert.deepEqual([...oversized.refs], [], "an oversized backup is rejected as a whole and never yields partial protection refs");
});

test("R136 AG-2 / REV-05: OVERVIEW full text is free of stale 0.8.3 / 487 / 353 / unreleased delivery rollups and older delivery notes are explicitly historical", async () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const overview = await readFile(join(repoRoot, "OVERVIEW.md"), "utf8");

  // Full-document guard: these legacy rollups must not survive anywhere in OVERVIEW.md, not only
  // in the paragraphs audited previously. Match whole numeric tokens to avoid coincidental hashes.
  const checks: Array<{ label: string; pattern: RegExp }> = [
    { label: "legacy 0.8.3 version rollup", pattern: /(?<![\d.])0\.8\.3(?![\d.])/g },
    { label: "legacy 487-vector rollup", pattern: /(?<!\d)487(?!\d)/g },
    { label: "legacy 353-vector rollup", pattern: /(?<!\d)353(?!\d)/g },
    { label: "legacy 未发版 delivery wording", pattern: /未发版/g },
  ];
  const hits: string[] = [];
  for (const { label, pattern } of checks) {
    for (const match of overview.matchAll(pattern)) {
      const at = match.index ?? 0;
      const snippet = overview.slice(Math.max(0, at - 36), at + 48).replace(/\s+/g, " ");
      hits.push(`${label} @${at}: …${snippet}…`);
    }
  }
  assert.deepEqual(hits, [], `OVERVIEW.md full text still carries stale legacy delivery rollups:\n${hits.join("\n")}`);

  // Previously audited stale tokens remain forbidden across the whole document as well.
  for (const stale of ["475 条", "224-M", ">=0.21.5", "版本保持 `0.8.5`", "版本仍 `0.8.5`"]) {
    assert.equal(overview.includes(stale), false, `OVERVIEW.md full text still carries stale token: ${stale}`);
  }
  // The old delivery notes stay present but are explicitly marked as historical, pointing at the
  // current released state instead of claiming their then-current version/vector counts.
  assert.ok((overview.match(/历史交付记录/g) ?? []).length >= 5, "older delivery notes are explicitly labelled as historical records");
  assert.ok(overview.includes("当前发布 `v0.8.6`") && overview.includes("与 560 条共享向量"), "current released version and 560-vector count remain the present-tense source of truth");
  assert.ok(overview.includes("派单 228-A 阶段二") && overview.includes("派单 207-C") && overview.includes("派单 218-A"), "the historical delivery notes are retained rather than silently dropped");
});

test("R136 AG-2: OVERVIEW present-tense narrative reports v0.8.6, R98 560 shared vectors and host floor >=0.22.4 while unpublished notes live only in CHANGELOG Unreleased", async () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const overview = await readFile(join(repoRoot, "OVERVIEW.md"), "utf8");
  const changelog = await readFile(join(repoRoot, "CHANGELOG.md"), "utf8");
  const manifest = JSON.parse(await readFile(join(repoRoot, "paseo-plugin.json"), "utf8")) as { description: string; requirements: { paseo: string } };
  const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as { version: string };

  // Released/current state: package.json is the released-version authority and the manifest
  // description tracks it. v0.8.7 shipped after R136, so pinning the literal 0.8.6 here drifted;
  // keep the released-version contract without hard-coding a superseded release number.
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, "package version is a stable released version");
  assert.equal(manifest.requirements.paseo, ">=0.22.4");
  assert.ok(manifest.description.startsWith(`v${pkg.version} `), "manifest description tracks the released package version");
  assert.ok(overview.includes("当前发布 `v0.8.6`"), "OVERVIEW opens with the present released version");
  assert.ok(overview.includes("`requirements.paseo` 现时态底线为 `>=0.22.4`"), "OVERVIEW current host floor is >=0.22.4");

  // R98 shared redaction narrative: 560 vectors, authoritative master hash, no historical 475/224-M drift.
  assert.ok(overview.includes("R98 终审权威母版 `28e5cc78…` 与 560 条共享向量"), "OVERVIEW states R98 master with 560 shared vectors");
  assert.ok(overview.includes("完全委托同步后的 R98 共享母版唯一扫描器"), "OVERVIEW attributes free-text scanning to current R98 master");
  assert.ok(overview.includes("与 560 条共享向量夹具（`dcb110af…`）"), "OVERVIEW present-tense quota/notification paragraph carries 560 vectors");
  assert.equal(overview.includes("475 条"), false, "stale 475-vector count is gone from OVERVIEW");
  assert.equal(overview.includes("224-M"), false, "stale 224-M master is gone from OVERVIEW current narrative");
  assert.equal(overview.includes(">=0.21.5"), false, "obsolete host floor >=0.21.5 is gone from OVERVIEW");
  assert.equal(overview.includes("版本保持 `0.8.5`"), false, "OVERVIEW no longer claims the current version stays 0.8.5");
  assert.equal(overview.includes("版本仍 `0.8.5`"), false, "OVERVIEW no longer claims the current version is still 0.8.5");
  assert.ok(overview.includes("历史交付记录：交付时版本为 `0.8.5`，相关修复已随 `v0.8.6` 发布"), "R114 paragraphs are explicitly historical and released in v0.8.6");

  // Single version-history source: root CHANGELOG owns the version history; OVERVIEW has no such heading.
  const overviewLines = overview.split(/\r?\n/);
  assert.deepEqual(overviewLines.filter((line) => /^#{2,3}\s+Unreleased\b/i.test(line)), [], "OVERVIEW must not keep a heading-based Unreleased section");
  const changelogLines = changelog.split(/\r?\n/);
  const isVersionHeading = (line: string) => /^### (?:Unreleased\s*$|v\d+\.\d+\.\d+)/.test(line);
  const firstVersionSection = changelogLines.findIndex(isVersionHeading);
  assert.ok(firstVersionSection > 0, "CHANGELOG keeps its version sections after the title");
  assert.ok(changelogLines.indexOf("# 更新日志") < firstVersionSection);
  // R136 originally landed under ### Unreleased; release v0.8.7 promoted that heading to v0.8.7.
  // Look up the R136 section by content so the regression stays valid in either pre- or post-release state.
  const r136Start = changelogLines.findIndex((line) => line.includes("派单 242-AG-r136 / R136"));
  assert.ok(r136Start >= 0, "CHANGELOG retains the R136 delivery section");
  const nextSection = changelogLines.findIndex((line, index) => index > r136Start && isVersionHeading(line));
  const r136Section = changelogLines.slice(r136Start, nextSection === -1 ? undefined : nextSection).join("\n");
  for (const tag of ["AG-1", "AG-2", "AG-3"]) assert.ok(r136Section.includes(tag), `R136 section documents ${tag}`);
  assert.ok(r136Section.includes("242-AG-r136"), "R136 section names this dispatch");
});
