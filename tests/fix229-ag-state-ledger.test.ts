/**
 * 229-3 StateStore：单一提交入口、错误分类、启动账本策略（U3/r2-4 基础）。
 * 旧基线 94d5f99 没有 commitTransaction / 加载分类 / 备份重置 / 退避 → 红。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { readFile as readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { StateStore, emptyState, type PluginState, type SwitchTransaction } from "../server/state.ts";

const BASE = Date.UTC(2026, 11, 24, 12, 0, 0);
const err = (code: string, message = "synthetic " + code): NodeJS.ErrnoException => Object.assign(new Error(message), { code });

async function tempDir(t: { after(fn: () => unknown): void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fix229-state-"));
  t.after(async () => {
    const realTmp = await realpath(tmpdir());
    const realDir = await realpath(dir);
    assert.ok(realDir.startsWith(realTmp + sep));
    await rm(realDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

function recoveryTx(id = "tx-recovery"): SwitchTransaction {
  return {
    id, accountId: "acct-b", targetEmail: "acct-b@example.test", priorEmail: "acct-a@example.test",
    originPriorAccountId: "acct-a", originPriorEmail: "acct-a@example.test", excludedAccountIds: [],
    auto: true, allowInterrupt: true, phase: "recovery", detail: "等待恢复核验。",
    ids: ["s1"], interruptedIds: [], originalNativeIds: { s1: ["native-s1"] },
    outcomes: { s1: { email: "acct-b@example.test", verified: false } },
    startedAt: BASE - 1000,
  };
}

function seededState(tx: SwitchTransaction | null): PluginState {
  return { ...emptyState(), transaction: tx };
}

function fakeTimers(start: number) {
  let now = start;
  let seq = 1;
  const timers: Array<{ id: number; at: number; ms: number; cleared: boolean; cb: () => void }> = [];
  return {
    now: () => now,
    setTimer: (cb: () => void, ms: number) => { const timer = { id: seq++, at: now + ms, ms, cleared: false, cb }; timers.push(timer); return timer.id; },
    clearTimer: (h: unknown) => { const found = timers.find((x) => x.id === h); if (found) found.cleared = true; },
    pending: () => timers.filter((x) => !x.cleared),
    advance: (ms: number) => { now += ms; },
    fireNext: () => { const next = timers.filter((x) => !x.cleared).sort((a, b) => a.at - b.at)[0]; if (!next) return null; next.cleared = true; now = Math.max(now, next.at); next.cb(); return next; },
  };
}

test("229-3/state 单一提交入口：串行区校验 id+源相位，成功返回已提交快照；apply 同次改 cooldown/lastUsedAt 原子；冲突不调用 apply 不写盘", async (t) => {
  const dir = await tempDir(t);
  let writes = 0;
  const state = new StateStore(dir, {
    now: () => BASE,
    fs: { rename: async (from, to) => { writes += 1; await rename(from, to); } },
  });
  await state.load();
  assert.equal(typeof state.commitTransaction, "function", "commitTransaction 必须存在");
  const created: SwitchTransaction = { ...recoveryTx("tx-created"), phase: "draining", detail: "开始" };
  const begin = await state.commitTransaction({
    id: null, from: ["none", "ready", "canceled", "recovery"],
    apply(draft) { draft.transaction = created; draft.lastUsedAt["acct-b"] = BASE; draft.cooldown.until = BASE + 100; return "ok-begin"; },
  });
  assert.equal(begin.ok, true);
  assert.equal((begin as { value: string }).value, "ok-begin");
  assert.equal((begin as { tx: SwitchTransaction }).tx.id, "tx-created");
  assert.equal(state.current.transaction?.id, "tx-created");
  assert.equal(state.current.lastUsedAt["acct-b"], BASE);
  assert.equal(state.current.cooldown.until, BASE + 100);
  const onDisk = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as PluginState;
  assert.equal(onDisk.transaction?.id, "tx-created");
  assert.equal(onDisk.lastUsedAt["acct-b"], BASE);

  // id 冲突：不调用 apply、不写盘、返回 conflict。
  let applied = 0;
  const writesBefore = writes;
  const conflictId = await state.commitTransaction({
    id: "tx-other", from: ["draining"], apply() { applied += 1; return "should-not"; },
  });
  assert.equal(conflictId.ok, false);
  assert.equal((conflictId as { reason: string }).reason, "conflict");
  // 源相位不允许：同样 conflict 不 apply。
  const conflictPhase = await state.commitTransaction({
    id: "tx-created", from: ["reloading"], apply() { applied += 1; return "should-not"; },
  });
  assert.equal(conflictPhase.ok, false);
  assert.equal((conflictPhase as { reason: string }).reason, "conflict");
  assert.equal(applied, 0);
  assert.equal(writes, writesBefore);

  // Begin 源校验：当前已有 draining，from 只允许 none/ready/canceled/recovery → conflict。
  const beginAgain = await state.commitTransaction({ id: null, from: ["none", "ready", "canceled", "recovery"], apply() { applied += 1; return 1; } });
  assert.equal(beginAgain.ok, false);
  assert.equal((beginAgain as { reason: string }).reason, "conflict");
});

test("229-3/state 错误分类：apply 抛错/schema 校验失败=program-error 不写盘不重试；rename IO=io 且内存/磁盘保持上一提交", async (t) => {
  const dir = await tempDir(t);
  let failRename = false;
  let writes = 0;
  const state = new StateStore(dir, { now: () => BASE, fs: { rename: async (from, to) => { writes += 1; if (failRename) throw err("ENOSPC"); await rename(from, to); } } });
  await state.load();
  const tx = recoveryTx("tx-base");
  const begin = await state.commitTransaction({ id: null, from: ["none"], apply(draft) { draft.transaction = tx; } });
  assert.equal(begin.ok, true);
  const writesAfterBegin = writes;
  const snapshot = state.current;

  let applyCalls = 0;
  const thrown = await state.commitTransaction({
    id: tx.id, from: ["recovery"], apply() { applyCalls += 1; throw new Error("apply bug for secret@example.test"); },
  });
  assert.equal(thrown.ok, false);
  assert.equal((thrown as { reason: string }).reason, "program-error");
  assert.equal(applyCalls, 1, "程序错误不重试");
  // 写出非法 schema（phase 非法）：program-error，不落盘。
  const invalid = await state.commitTransaction({
    id: tx.id, from: ["recovery"], apply(draft) { (draft.transaction as unknown as { phase: string }).phase = "bogus"; },
  });
  assert.equal(invalid.ok, false);
  assert.equal((invalid as { reason: string }).reason, "program-error");
  assert.equal(writes, writesAfterBegin, "program-error 不写盘");
  assert.equal(state.current, snapshot, "program-error 不替换内存");

  // 只有文件 IO 错误返回可重试的 io；内存与磁盘保持上一提交。
  failRename = true;
  const io = await state.commitTransaction({
    id: tx.id, from: ["recovery"], apply(draft, current) { draft.transaction = { ...current!, phase: "ready", completedAt: BASE + 1 }; },
  });
  assert.equal(io.ok, false);
  assert.equal((io as { reason: string }).reason, "io");
  assert.equal((io as { error: NodeJS.ErrnoException }).error.code, "ENOSPC");
  assert.equal(state.current, snapshot, "io 失败内存保持上一提交");
  assert.equal(state.current.transaction?.phase, "recovery");
  const disk = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as PluginState;
  assert.equal(disk.transaction?.phase, "recovery", "io 失败磁盘保持上一提交");
  failRename = false;
  const retry = await state.commitTransaction({
    id: tx.id, from: ["recovery"], apply(draft, current) { draft.transaction = { ...current!, phase: "ready", completedAt: BASE + 2 }; },
  });
  assert.equal(retry.ok, true);
  assert.equal(state.current.transaction?.phase, "ready");
});

test("229-3/state U3 缺失：按无事务加载（迁移/新文件写失败只告警不据此关闸）", async (t) => {
  const dir = await tempDir(t);
  const state = new StateStore(dir, { now: () => BASE });
  await state.load();
  assert.equal(state.current.transaction, null);
  assert.equal(state.isAvailable, true);
  assert.equal(state.loadNotice, null);
  const disk = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as PluginState;
  assert.equal(disk.transaction, null);
});

test("229-3/state U3 损坏：先原子备份原始字节（0600）再重置为空账本并告警；告警不含原文/邮箱", async (t) => {
  const dir = await tempDir(t);
  const corruptRaw = '{"version":2,"secret":"secret@example.test","transaction":{BROKEN';
  await writeFile(join(dir, "state.json"), corruptRaw, { mode: 0o600 });
  const logs: string[] = [];
  const state = new StateStore(dir, { now: () => BASE, log: (line) => logs.push(line), maxUnavailableWaitMs: 0 });
  await state.load();
  assert.equal(typeof state.loadNotice, "object");
  assert.equal(state.isAvailable, true);
  assert.equal(state.current.transaction, null);
  assert.deepEqual(state.current.pendingResumes, []);
  const files = await import("node:fs/promises").then((fs) => fs.readdir(dir));
  const backups = files.filter((name) => name.startsWith("state.json.corrupt-"));
  assert.equal(backups.length, 1, "必须留下恰好一个损坏备份: " + files.join(","));
  assert.equal(await readFile(join(dir, backups[0]!), "utf8"), corruptRaw, "备份逐字节保留原始损坏内容");
  if (process.platform !== "win32") assert.equal((await stat(join(dir, backups[0]!))).mode & 0o777, 0o600);
  const reset = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as PluginState;
  assert.equal(reset.transaction, null);
  const notice = state.loadNotice;
  assert.ok(notice);
  assert.equal(notice.kind, "corrupt-reset");
  const warning = notice.message;
  assert.match(warning, /state\.json\.corrupt-/);
  assert.ok(!warning.includes("secret@example.test") && !warning.includes("BROKEN"), "告警不含内容/邮箱");
  assert.ok(logs.length >= 1);
  assert.ok(!logs.join("\n").includes("secret@example.test"), "日志脱敏");
});

test("229-3/state U3 损坏但备份失败：不破坏原文件、不重置，按暂不可读降级并告警", async (t) => {
  const dir = await tempDir(t);
  const corruptRaw = "{ not valid json secret@example.test";
  await writeFile(join(dir, "state.json"), corruptRaw, { mode: 0o600 });
  const logs: string[] = [];
  const state = new StateStore(dir, {
    now: () => BASE, log: (line) => logs.push(line), maxUnavailableWaitMs: 0, autoReload: false,
    fs: { rename: async (from, to) => { if (to.includes(".corrupt-")) throw err("EACCES"); await rename(from, to); } },
  });
  await state.load();
  assert.equal(state.isAvailable, false);
  assert.equal(state.loadNotice?.kind, "unavailable-degraded");
  assert.equal(await readFile(join(dir, "state.json"), "utf8"), corruptRaw, "备份失败不得破坏/移动原损坏文件");
  assert.equal(state.current.transaction, null);
  assert.ok(!logs.join("\n").includes("secret@example.test"));
  state.dispose();
});

test("229-3/state U3 暂不可读 <30s：退避 250→500→…重试，成功后加载真实账本并清除告警", async (t) => {
  const dir = await tempDir(t);
  const seed = new StateStore(dir, { now: () => BASE });
  await seed.load();
  await seed.update((draft) => { draft.transaction = recoveryTx("tx-ledger"); });
  seed.dispose?.();
  let now = BASE;
  let reads = 0;
  const state = new StateStore(dir, {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    maxUnavailableWaitMs: 30_000,
    autoReload: false,
    fs: { readText: async (path) => { reads += 1; if (reads <= 3) throw err("EACCES"); return await readFile(path, "utf8"); } },
  });
  await state.load();
  assert.equal(reads, 4, "应经历 3 次失败 + 第 4 次成功");
  assert.equal(state.isAvailable, true);
  assert.equal(state.loadNotice, null);
  assert.equal(state.current.transaction?.id, "tx-ledger");
  assert.equal(now, BASE + 250 + 500 + 1000, "退避间隔 250/500/1000 ms");
  state.dispose();
});

test("229-3/state U3 暂不可读 ≥30s：累计 30s 边界后开闸降级并告警，后台继续重试；恢复后重读账本并通知发布", async (t) => {
  const dir = await tempDir(t);
  const seed = new StateStore(dir, { now: () => BASE });
  await seed.load();
  await seed.update((draft) => { draft.transaction = recoveryTx("tx-waiting"); });
  seed.dispose();
  const clock = fakeTimers(BASE);
  let failReads = true;
  let reads = 0;
  const logs: string[] = [];
  const recovered: Array<SwitchTransaction | null> = [];
  const sleepDurations: number[] = [];
  let settleRecovered: (() => void) | undefined;
  const recoveredSettled = new Promise<void>((resolve) => { settleRecovered = resolve; });
  const state = new StateStore(dir, {
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    log: (line) => logs.push(line),
    sleep: async (ms) => { sleepDurations.push(ms); clock.advance(ms); await Promise.resolve(); },
    maxUnavailableWaitMs: 30_000, autoReload: true,
    fs: { readText: async (path) => { reads += 1; if (failReads) throw err("EBUSY"); return await readFile(path, "utf8"); } },
  });
  state.setRecoveryHandler((value) => {
    recovered.push(value.transaction);
    settleRecovered?.();
  });
  await state.load();
  assert.equal(state.isAvailable, false, "30s 仍不可读：不无限期等待，降级开闸");
  assert.equal(state.loadNotice?.kind, "unavailable-degraded");
  assert.equal(state.current.transaction, null);
  assert.ok(sleepDurations.reduce((a, b) => a + b, 0) >= 30_000, "累计等待到 30s 上限");
  assert.ok(sleepDurations.every((ms) => ms <= 5000), "单次退避上限 5s");
  assert.ok(clock.now() >= BASE + 30_000);
  assert.ok(!logs.join("\n").includes("acct-"), "告警脱敏不含账号邮箱");
  assert.equal(clock.pending().length, 1, "降级后后台仍保留一个重读定时器");
  // 恢复可读：触发后台重读（下一次定时器），加载真实账本并通知发布。
  failReads = false;
  clock.fireNext();
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      recoveredSettled,
      new Promise<never>((_, reject) => {
        guardTimer = setTimeout(() => reject(new Error("恢复回调未在 3000ms 内落定")), 3000);
      }),
    ]);
  } finally {
    if (guardTimer !== undefined) clearTimeout(guardTimer);
  }
  await Promise.resolve();
  assert.equal(state.isAvailable, true);
  assert.equal(state.loadNotice, null);
  assert.equal(state.current.transaction!.id, "tx-waiting");
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]?.id, "tx-waiting");
  assert.equal(clock.pending().length, 0, "恢复后清除后台重读定时器");
  state.dispose();
});
