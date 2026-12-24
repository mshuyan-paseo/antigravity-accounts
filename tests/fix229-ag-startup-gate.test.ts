/**
 * 229-3 启动闸门与账本异常策略接入（U3 / r2-4 / §6 S1–S7 关键端到端）：
 * 构造即关闸；缺失无事务开闸；损坏备份重置后开闸；暂不可读 30s 降级开闸 + 后台恢复后按账本重新关闸，
 * 且迟到重关闸不调用任何中断在飞回合的方法，只拦新消息（applyGate→broker.setGate）。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { StateStore, emptyState, type PluginState, type SwitchTransaction } from "../server/state.ts";
import { makeHarness, waitFor } from "./fix229-engine-harness.ts";
import { readGuardFile } from "./fix229-helpers.ts";

const BASE = Date.UTC(2026, 11, 24, 12, 0, 0);

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fix229-startup-"));
  t.after(async () => {
    const realTmp = await realpath(tmpdir());
    const realDir = await realpath(dir);
    assert.ok(realDir.startsWith(realTmp + sep));
    await rm(realDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

function recoveryTx(id = "tx-late"): SwitchTransaction {
  return {
    id, accountId: "acct-b", targetEmail: "acct-b@example.test", priorEmail: "acct-a@example.test",
    originPriorAccountId: "acct-a", originPriorEmail: "acct-a@example.test", excludedAccountIds: [],
    auto: true, allowInterrupt: true, phase: "recovery", detail: "重启前切号未完成，正在继续恢复。",
    ids: ["s1"], interruptedIds: [], originalNativeIds: { s1: ["native-s1"] },
    outcomes: { s1: { email: "acct-b@example.test", verified: false } },
    startedAt: BASE - 1000,
  };
}

test("229-3/S1 启动先关闸：RuntimeBroker 构造即 blocked；账本缺失按无事务处理后开闸并发布 idle 守卫", async (t) => {
  const dir = await tempDir(t);
  const h = makeHarness({ dir });
  try {
    assert.equal(h.broker.isBlocked(), true, "broker 构造即关闸（fail-closed）");
    assert.deepEqual(h.broker.allowedAgentIds(), []);
    await h.engine.initialize();
    assert.equal(h.state.isAvailable, true);
    assert.equal(h.engine.transaction, null);
    assert.equal(h.broker.isBlocked(), false, "缺失→无事务→开闸");
    assert.equal(h.engine.persistenceNotice, null);
    assert.equal(h.engine.ledgerWarning, null);
    await h.writer.flush();
    const guard = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guard.active, false);
    assert.equal(guard.phase, "idle");
    assert.equal(guard.gateBlocked, false);
    assert.deepEqual(guard.allowedAgentIds, []);
  } finally {
    await h.dispose();
  }
});

test("229-3/S2 损坏账本：先备份原始字节再重置为空账本（无事务）开闸并告警；不要求人工介入；告警/日志脱敏且不含原文", async (t) => {
  const dir = await tempDir(t);
  const corruptRaw = '{"version":2,"autoSwitchEnabled":false,"note":"secret@example.test","transaction":{"broken"';
  await writeFile(join(dir, "state.json"), corruptRaw, { mode: 0o600 });
  const h = makeHarness({ dir });
  try {
    await h.engine.initialize();
    assert.equal(h.state.isAvailable, true);
    assert.equal(h.engine.transaction, null);
    assert.equal(h.broker.isBlocked(), false, "损坏已备份重置→开闸");
    assert.equal(h.broker.isBlocked(), false);
    const entries = await readdir(dir);
    const backups = entries.filter((name) => name.startsWith("state.json.corrupt-"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(dir, backups[0]!), "utf8"), corruptRaw, "原始损坏字节完整备份");
    if (process.platform !== "win32") assert.equal((await stat(join(dir, backups[0]!))).mode & 0o777, 0o600);
    const reset = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as PluginState;
    assert.equal(reset.transaction, null);
    assert.ok(h.engine.ledgerWarning?.includes(backups[0]!) || h.engine.ledgerWarning?.includes("损坏"), "界面可见告警");
    const allLogs = [h.engine.ledgerWarning ?? "", ...h.logs].join("\n");
    assert.ok(!allLogs.includes("secret@example.test") && !allLogs.includes("broken"), "告警/日志不得包含原文或邮箱");
    await h.writer.flush();
    const guard = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guard.active, false);
    assert.equal(guard.phase, "idle");
  } finally {
    await h.dispose();
  }
});

test("229-3/S3+S7 暂不可读 ≥30s：降级开闸并告警，后台重读恢复后按账本重新关闸；迟到重关闸只拦新消息，不调用 cancel/close/reload/中断在飞会话", async (t) => {
  const dir = await tempDir(t);
  // 预置一个含未完成 recovery 事务的真实账本。
  const seed = new StateStore(dir, { now: () => BASE });
  await seed.load();
  await seed.update((draft) => { draft.transaction = recoveryTx("tx-late"); });
  seed.dispose();
  const timers: Array<{ id: number; ms: number; cb: () => void; cleared: boolean }> = [];
  let nextTimer = 1;
  let failReads = true;
  const h = makeHarness({
    dir,
    stateOptions: {
      maxUnavailableWaitMs: 30_000,
      autoReload: true,
      setTimer: (cb: () => void, ms: number) => { const timer = { id: nextTimer++, ms, cb, cleared: false }; timers.push(timer); return timer.id; },
      clearTimer: (handle: unknown) => { const found = timers.find((x) => x.id === handle); if (found) found.cleared = true; },
      fs: { readText: async (path: string) => { if (failReads) throw Object.assign(new Error("synthetic EBUSY"), { code: "EBUSY" }); return await readFile(path, "utf8"); } },
    },
  });
  try {
    assert.equal(h.broker.isBlocked(), true);
    await h.engine.initialize();
    // 初始读取累计 30s 均失败 → 降级开闸、告警、无事务可发布；不提前加载到账本。
    assert.equal(h.state.isAvailable, false);
    assert.equal(h.engine.transaction, null);
    assert.equal(h.broker.isBlocked(), false, "30s 仍不可读：开闸降级，不无限期关闭");
    assert.equal(h.engine.persistenceNotice, null, "读取降级不是保存重试提示");
    assert.match(h.engine.ledgerWarning ?? "", /暂时无法读取|继续重试|已先恢复/);
    const pendingTimers = timers.filter((x) => !x.cleared);
    assert.equal(pendingTimers.length, 1, "后台保留一个重读定时器");
    assert.ok(h.now() >= BASE + 30_000);
    assert.equal(h.closeCalls.length, 0);
    assert.equal(h.cancelCalls.length, 0);
    assert.equal(h.reloadCalls.length, 0);
    await h.writer.flush();
    let guard = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guard.active, false);
    assert.equal(guard.phase, "idle");
    assert.equal(guard.gateBlocked, false);

    // 恢复可读：后台重读拿到含 recovery 事务的账本 → 重新关闸并按账本发布；不得打断在飞会话。
    failReads = false;
    const due = timers.filter((x) => !x.cleared).sort((a, b) => a.ms - b.ms)[0]!;
    due.cleared = true;
    due.cb();
    await waitFor(() => h.state.isAvailable && h.engine.transaction?.id === "tx-late", "后台账本恢复并加载");
    await waitFor(() => h.broker.isBlocked() === true, "按恢复账本重新关闸");
    assert.equal(h.engine.transaction!.phase, "recovery");
    assert.equal(h.broker.isBlocked(), true);
    assert.deepEqual(h.broker.allowedAgentIds(), [], "启动凭据为旧账号 acct-a，不等于目标 acct-b → 严格无白名单");
    assert.equal(h.closeCalls.length, 0, "迟到重关闸不得 closeBridges");
    assert.equal(h.cancelCalls.length, 0, "迟到重关闸不得 cancelAgent 打断在飞回合");
    assert.equal(h.reloadCalls.length, 0, "迟到重关闸不得 reloadAgent 打断在飞回合");
    assert.deepEqual(h.gateCalls.at(-1), { blocked: true, allowAgentIds: [] }, "只通过完整 gate 命令拦截新消息");
    await h.writer.flush();
    guard = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guard.active, true);
    assert.equal(guard.phase, "recovery");
    assert.equal(guard.gateBlocked, true);
    assert.equal(guard.txId, "tx-late");
    assert.deepEqual(guard.allowedAgentIds, []);
    assert.equal(h.engine.ledgerWarning, null, "恢复读取后清除账本告警");
    assert.equal(h.engine.persistenceNotice, null);
  } finally {
    await h.dispose();
  }
});
