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
import { mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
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

test("R136 AG-2: OVERVIEW present-tense narrative reports v0.8.6, R98 560 shared vectors and host floor >=0.22.4 while unpublished notes live only in CHANGELOG Unreleased", async () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const overview = await readFile(join(repoRoot, "OVERVIEW.md"), "utf8");
  const changelog = await readFile(join(repoRoot, "CHANGELOG.md"), "utf8");
  const manifest = JSON.parse(await readFile(join(repoRoot, "paseo-plugin.json"), "utf8")) as { description: string; requirements: { paseo: string } };
  const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as { version: string };

  // Released/current state: version and host floor remain v0.8.6 / >=0.22.4.
  assert.equal(pkg.version, "0.8.6", "R136 never bumps the package version");
  assert.equal(manifest.requirements.paseo, ">=0.22.4");
  assert.match(manifest.description, /^v0\.8\.6\b/);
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

  // Single version-history source: root CHANGELOG owns the top Unreleased section; OVERVIEW has no such heading.
  const overviewLines = overview.split(/\r?\n/);
  assert.deepEqual(overviewLines.filter((line) => /^#{2,3}\s+Unreleased\b/i.test(line)), [], "OVERVIEW must not keep a heading-based Unreleased section");
  const changelogLines = changelog.split(/\r?\n/);
  const firstUnreleased = changelogLines.findIndex((line) => /^### Unreleased\s*$/.test(line));
  const firstReleased = changelogLines.findIndex((line) => /^### v\d+\.\d+\.\d+/.test(line));
  assert.ok(firstUnreleased >= 0, "CHANGELOG records R136 unpublished changes under ### Unreleased");
  assert.ok(firstReleased > firstUnreleased, "### Unreleased sits at the top of CHANGELOG before released sections");
  assert.ok(changelogLines.indexOf("# 更新日志") < firstUnreleased);
  const unreleasedSection = changelogLines.slice(firstUnreleased, firstReleased).join("\n");
  for (const tag of ["AG-1", "AG-2", "AG-3"]) assert.ok(unreleasedSection.includes(tag), `Unreleased section documents ${tag}`);
  assert.ok(unreleasedSection.includes("242-AG-r136"), "Unreleased section names this dispatch");
});
