/**
 * 派单 240-R84 独立审查阻断回归（一）：事务恢复路径 4 项必修。
 * 全部使用真实 StateStore + RuntimeBroker + SwitchGuardWriter + SwitchPublisher + SwitchEngine；
 * 磁盘故障由真实 rename 注入，时间由夹具虚拟时钟推进，不触真实凭据/宿主。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { StateStore, type PluginState, type SwitchTransaction } from "../server/state.ts";
import { makeHarness, waitFor } from "./fix229-engine-harness.ts";
import { makeTempDir, readGuardFile } from "./fix229-helpers.ts";

const BASE = Date.UTC(2026, 11, 24, 12, 0, 0);

function tx(overrides: Partial<SwitchTransaction> = {}): SwitchTransaction {
  return {
    id: "tx-r84",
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
    phase: "recovery",
    detail: "恢复待核验。",
    ids: ["s1"],
    interruptedIds: [],
    originalNativeIds: { s1: ["native-s1"] },
    outcomes: {},
    startedAt: BASE - 1_000,
    ...overrides,
  };
}

async function seedLedger(dir: string, transaction: SwitchTransaction): Promise<void> {
  const seed = new StateStore(dir, { now: () => BASE });
  await seed.load();
  await seed.update((draft) => { draft.transaction = transaction; });
  seed.dispose();
}

/** R84-必修-1：降级窗口迟到重关闸后，恢复核验必须等降级期间在飞回合自然结束，不能立即 reloadAgent。 */
test("R84-必修-1 降级窗口在飞回合自然结束前 maybeAutoRecover 不得 reloadAgent；结束后才核验并开闸", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-must1-");
  await seedLedger(dir, tx({ id: "tx-late-r84", outcomes: { s1: { email: "acct-a@example.test", verified: false, reason: "reload-failed" } } }));
  const timers: Array<{ id: number; ms: number; cb: () => void; cleared: boolean }> = [];
  let nextTimer = 1;
  let failReads = true;
  const h = makeHarness({
    dir,
    startNow: BASE,
    currentEmail: "acct-b@example.test",
    agents: [{ id: "s1", status: "running", turnId: "new-turn" }],
    stateOptions: {
      maxUnavailableWaitMs: 30_000,
      autoReload: true,
      setTimer: (cb: () => void, ms: number) => { const timer = { id: nextTimer++, ms, cb, cleared: false }; timers.push(timer); return timer.id; },
      clearTimer: (handle: unknown) => { const found = timers.find((x) => x.id === handle); if (found) found.cleared = true; },
      fs: { readText: async (path: string) => { if (failReads) throw Object.assign(new Error("synthetic EBUSY"), { code: "EBUSY" }); return await readFile(path, "utf8"); } },
    },
  });
  try {
    // 降级开闸期间放行的新回合仍在旧账号进程 acct-a 中运行；目标凭据已是 acct-b。
    h.bridges.get("s1")!.email = "acct-a@example.test";
    h.bridges.get("s1")!.busy = true;
    await h.engine.initialize();
    assert.equal(h.state.isAvailable, false);
    assert.equal(h.broker.isBlocked(), false, "30s 暂不可读先降级开闸");

    failReads = false;
    const due = timers.filter((x) => !x.cleared).sort((a, b) => a.ms - b.ms)[0]!;
    due.cleared = true;
    due.cb();
    await waitFor(() => h.state.isAvailable && h.engine.transaction?.id === "tx-late-r84", "后台重读恢复账本");
    await waitFor(() => h.broker.isBlocked() === true, "迟到重关闸");
    await waitFor(() => h.publisher.startupCredential === "target", "恢复后按当前邮箱报告目标信任");
    assert.equal(h.reloadCalls.length, 0, "迟到重关闸当下不 reload");
    assert.equal(h.cancelCalls.length, 0, "迟到重关闸当下不 cancel");

    await h.engine.maybeAutoRecover();
    assert.equal(h.reloadCalls.length, 0, "在飞回合自然结束前不得 reloadAgent");
    assert.equal(h.cancelCalls.length, 0, "不得用 cancelAgent 加速核验");
    assert.equal(h.closeCalls.length, 0, "不得 closeBridges");
    assert.equal(h.engine.transaction?.phase, "recovery", "在飞期间账本仍停在恢复态");
    assert.equal(h.engine.inFlight, false, "延后核验不占用恢复作业");

    // 在飞回合自然完成：agent 变 idle、activeTurn 清空、bridge busy=false（仍暂时是旧账号）。
    const turnEndedAt = h.now();
    h.advance(125);
    const agent = h.agents.get("s1")!;
    agent.status = "idle";
    agent.activeTurn = null;
    h.bridges.get("s1")!.busy = false;

    await h.engine.maybeAutoRecover();
    const settled = await h.engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.equal(settled?.outcomes["s1"]?.verified, true);
    assert.deepEqual(h.reloadCalls, ["s1"], "自然结束后才执行一次真实 reload 核验");
    assert.ok(h.reloadTimes[0]! > turnEndedAt, `reload 必须发生在回合自然结束之后: ended=${turnEndedAt}, reload=${h.reloadTimes[0]}`);
    assert.equal(h.cancelCalls.length, 0);
    assert.equal(h.closeCalls.length, 0);
    assert.equal(h.broker.isBlocked(), false);
  } finally {
    await h.dispose();
  }
});

/** R84-必修-2：启动对账软切终局提交统一走第三类持续重试，30s 后仍保持重试与锁，恢复后自动 canceled。 */
test("R84-必修-2 启动软切 draining + 持续 ENOSPC 超过 30s 仍持续重试，磁盘恢复后自动 canceled 并开闸清提示", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-must2-");
  await seedLedger(dir, tx({
    id: "tx-soft-r84", softSwitch: true, allowInterrupt: false, phase: "draining",
    detail: "静默预切换", ids: [], originalNativeIds: {}, outcomes: {},
  }));
  const h = makeHarness({ dir, startNow: BASE });
  try {
    h.disk.failWrites = true;
    const t0 = h.now();
    await h.engine.initialize();
    assert.equal(h.engine.transaction?.phase, "draining");
    assert.equal(h.broker.isBlocked(), true);
    await waitFor(
      () => h.now() - t0 >= 31_000 || (!h.engine.inFlight && h.now() - t0 >= 30_000),
      "虚拟时间跨过第二类 30s 边界",
      60_000,
    );
    assert.ok(h.now() - t0 >= 30_000);
    assert.equal(h.engine.inFlight, true, "启动对账属第三类：30s 后仍须持有单飞并持续重试，不能放弃");
    assert.equal(h.engine.transaction?.phase, "draining");
    assert.deepEqual(h.engine.persistenceNotice, { kind: "retrying", message: "状态保存失败，正在重试" });
    assert.equal(h.broker.isBlocked(), true, "持续坏盘期间保持闭闸");
    assert.ok(h.disk.writeFailures >= 5, "确实经历多轮提交重试");

    h.disk.failWrites = false;
    await waitFor(() => !h.engine.inFlight && h.engine.transaction?.phase === "canceled", "恢复后自动 canceled 且释放单飞");
    assert.equal(h.engine.persistenceNotice, null, "成功后不得残留正在重试提示");
    assert.equal(h.engine.transaction?.detail, "插件重启前空闲预切换尚未开始，已自动取消。");
    assert.equal(h.broker.isBlocked(), false, "取消落盘后才开闸");
    await h.writer.flush();
    const guard = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guard.active, false);
    assert.equal(guard.phase, "idle");
    assert.equal(guard.gateBlocked, false);
  } finally {
    await h.dispose();
  }
});

test("R84-必修-2b 启动软切持续坏盘时 dispose 唤醒等待、清除重试提示并停止任何后续提交/定时器", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-must2-dispose-");
  await seedLedger(dir, tx({
    id: "tx-soft-dispose", softSwitch: true, allowInterrupt: false, phase: "draining",
    detail: "静默预切换", ids: [], originalNativeIds: {}, outcomes: {},
  }));
  const h = makeHarness({ dir, startNow: BASE });
  try {
    h.disk.failWrites = true;
    await h.engine.initialize();
    await waitFor(() => h.engine.persistenceNotice?.kind === "retrying" && h.disk.writeFailures >= 2, "启动对账进入持续重试", 30_000);
    h.engine.dispose();
    await waitFor(() => !h.engine.inFlight, "dispose 立即结束第三类重试并释放单飞", 1_000);
    assert.equal(h.engine.persistenceNotice, null, "dispose 清除重试提示");
    const failuresAtDispose = h.disk.writeFailures;
    const commitsAtDispose = h.disk.writeAttempts;
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    assert.equal(h.disk.writeFailures, failuresAtDispose, "dispose 后不得再有失败重试写盘");
    assert.equal(h.disk.writeAttempts, commitsAtDispose, "dispose 后不得再有提交尝试");
  } finally {
    await h.dispose();
  }
});

/** R84-必修-3：取消到达“第二类写尝试在飞、随后失败”的窗口也不得丢失。 */
test("R84-必修-3 switching 提交在飞时接受取消，随后该次写 ENOSPC：放弃原请求并按取消路径落定 canceled，不得到 ready", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-must3-");
  const h = makeHarness({
    dir,
    startNow: BASE,
    agents: [{ id: "s1", status: "idle" }, { id: "s2", status: "idle" }],
  });
  try {
    await h.engine.initialize();
    const stateApi = h.state as unknown as {
      commitTransaction: (req: { id: string | null; from: readonly string[]; apply: (draft: PluginState, current: SwitchTransaction | null) => unknown }) => Promise<{ ok: boolean }>;
    };
    const original = stateApi.commitTransaction.bind(h.state);
    let intercepted = false;
    let signalInFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => { signalInFlight = resolve; });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    stateApi.commitTransaction = async (req) => {
      if (!intercepted && req.id === "tx-cancel-inflight" && h.state.current.transaction?.phase === "draining") {
        const clone = structuredClone(h.state.current);
        req.apply(clone, clone.transaction);
        if (clone.transaction?.phase === "switching") {
          intercepted = true;
          signalInFlight();
          await hold;
        }
      }
      return await original(req as never) as { ok: boolean };
    };

    await h.engine.startSwitch({ id: "tx-cancel-inflight", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    await inFlight;
    assert.equal(intercepted, true, "已精确命中 draining→switching 的 progress 写在飞窗口");
    assert.equal(h.engine.transaction?.phase, "draining");
    assert.equal(await h.engine.cancelWaiting("tx-cancel-inflight"), true, "写尝试在飞但尚未落盘：取消必须被接受");
    h.disk.failAtStateWrite = h.disk.stateRenames + 1; // 放行后的这一次写实际按 ENOSPC 失败
    release();
    const settled = await h.engine.waitSettled();
    assert.equal(settled?.id, "tx-cancel-inflight");
    assert.equal(settled?.phase, "canceled", "写失败窗口内的取消必须生效，绝不能继续到 ready");
    assert.equal(settled?.detail, "已取消切换。");
    assert.equal(h.engine.persistenceNotice, null, "取消落定成功后不残留正在重试");
    assert.equal(h.broker.isBlocked(), false);
    assert.deepEqual(h.reloadCalls, [], "不得进入 reload/verify");
  } finally {
    await h.dispose();
  }
});

/** R84-必修-4：maybeAutoRecover 启动恢复运行的首个提交必须受第一类 3s 边界约束；retryRecovery 同边界。 */
test("R84-必修-4 maybeAutoRecover 目标已匹配分支：持续 ENOSPC 在约 3s 第一类边界返回、账本仍 recovery、释放锁并给终态提示", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-must4-");
  await seedLedger(dir, tx({ id: "tx-auto-r84", outcomes: { s1: { email: "acct-b@example.test", verified: false, reason: "reload-failed" } } }));
  const h = makeHarness({ dir, startNow: BASE, currentEmail: "acct-b@example.test", agents: [{ id: "s1", status: "idle" }] });
  try {
    await h.engine.initialize();
    assert.equal(h.engine.transaction?.phase, "recovery");
    h.disk.failWrites = true;
    const t0 = h.now();
    let settledAt: number | null = null;
    const run = h.engine.maybeAutoRecover().then(() => { settledAt = h.now(); });
    await waitFor(() => settledAt !== null || h.now() - t0 >= 3_200, "等待 maybeAutoRecover 第一类边界返回", 60_000);
    if (settledAt === null) {
      // 旧实现仍卡在第二/三类持续重试：恢复磁盘让探针 job 收敛，随后断言实际越界。
      h.disk.failWrites = false;
      await run;
    } else {
      await run;
    }
    assert.notEqual(settledAt, null, "maybeAutoRecover 必须在有限预算内返回，不能长期占锁拖住 tick");
    if (settledAt === null) return;
    const elapsed = settledAt - t0;
    assert.ok(elapsed >= 3_000 && elapsed <= 3_200, `maybeAutoRecover 入口应为第一类约 3s 边界，实际 ${elapsed} ms`);
    assert.equal(h.engine.inFlight, false, "入口失败后必须释放单飞锁");
    assert.equal(h.engine.transaction?.id, "tx-auto-r84");
    assert.equal(h.engine.transaction?.phase, "recovery", "入口写失败：仍停留原已提交 recovery 账本");
    assert.deepEqual(h.engine.persistenceNotice, { kind: "not-started", message: "状态保存失败，未开始切号" });
    assert.equal(h.reloadCalls.length, 0, "入口提交未成功前不得 reloadAgent");
    assert.equal(h.broker.isBlocked(), true, "恢复未完成保持闭闸");
    assert.ok(h.disk.writeFailures >= 4, "第一类内确实进行了多次提交重试");
  } finally {
    await h.dispose();
  }
});

test("R84-必修-4b retryRecovery 目标已匹配分支：入口提交 ENOSPC 约 3s 明确报错、账本/闸门不变并释放锁", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-must4-retry-");
  await seedLedger(dir, tx({ id: "tx-retry-r84", outcomes: { s1: { email: "acct-b@example.test", verified: false, reason: "reload-failed" } } }));
  const h = makeHarness({ dir, startNow: BASE, currentEmail: "acct-b@example.test", agents: [{ id: "s1", status: "idle" }] });
  try {
    await h.engine.initialize();
    await h.writer.flush();
    const guardBefore = await readGuardFile(join(dir, "switch-guard.json"));
    h.disk.failWrites = true;
    const t0 = h.now();
    await assert.rejects(h.engine.retryRecovery(), /ENOSPC|状态保存失败/);
    const elapsed = h.now() - t0;
    assert.ok(elapsed >= 3_000 && elapsed <= 3_200, `retryRecovery 入口应为第一类约 3s 边界，实际 ${elapsed} ms`);
    assert.equal(h.engine.inFlight, false);
    assert.equal(h.engine.transaction?.id, "tx-retry-r84");
    assert.equal(h.engine.transaction?.phase, "recovery");
    assert.deepEqual(h.engine.persistenceNotice, { kind: "not-started", message: "状态保存失败，未开始切号" });
    assert.equal(h.reloadCalls.length, 0);
    assert.equal(h.broker.isBlocked(), true);
    await h.writer.flush();
    const guardAfter = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guardAfter.phase, guardBefore.phase);
    assert.deepEqual(guardAfter.allowedAgentIds, guardBefore.allowedAgentIds);
    assert.equal(guardAfter.txId, guardBefore.txId);
  } finally {
    await h.dispose();
  }
});

test("R84-必修-4c maybeAutoRecover 目标已排除但选出有效 fallback：启动恢复的首个 draining 提交同样受 3s 第一类边界约束，不拖入第三类长期占锁", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-must4-fallback-");
  await seedLedger(dir, tx({
    id: "tx-auto-fallback-r84",
    excludedAccountIds: ["acct-b"],
    detail: "目标账号已排除，待自动选择备用账号。",
    outcomes: {},
  }));
  const h = makeHarness({
    dir,
    startNow: BASE,
    currentEmail: "acct-a@example.test",
    agents: [{ id: "s1", status: "idle" }],
    electFallbackTarget: async () => ({ accountId: "acct-c", email: "acct-c@example.test" }),
  });
  try {
    await h.engine.initialize();
    await h.writer.flush();
    const guardBefore = await readGuardFile(join(dir, "switch-guard.json"));
    h.disk.failWrites = true;
    const t0 = h.now();
    let settledAt: number | null = null;
    const run = h.engine.maybeAutoRecover().then(() => { settledAt = h.now(); });
    await waitFor(() => settledAt !== null || h.now() - t0 >= 3_200, "等待 fallback 自动恢复第一类边界返回", 60_000);
    if (settledAt === null) {
      h.disk.failWrites = false;
      await run;
    } else {
      await run;
    }
    assert.notEqual(settledAt, null, "fallback 自动恢复入口必须在有限预算内返回");
    if (settledAt === null) return;
    const elapsed = settledAt - t0;
    assert.ok(elapsed >= 3_000 && elapsed <= 3_200, `fallback 入口应为第一类约 3s 边界，实际 ${elapsed} ms`);
    assert.equal(h.engine.inFlight, false, "失败后释放单飞锁");
    assert.equal(h.engine.transaction?.id, "tx-auto-fallback-r84");
    assert.equal(h.engine.transaction?.phase, "recovery", "入口失败保持原 recovery 账本，不预写 draining");
    assert.deepEqual(h.engine.transaction?.excludedAccountIds, ["acct-b"]);
    assert.equal(h.engine.transaction?.detail, "目标账号已排除，待自动选择备用账号。");
    assert.deepEqual(h.engine.persistenceNotice, { kind: "not-started", message: "状态保存失败，未开始切号" });
    assert.equal(h.reloadCalls.length, 0);
    assert.equal(h.broker.isBlocked(), true);
    await h.writer.flush();
    const guardAfter = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guardAfter.phase, guardBefore.phase);
    assert.equal(guardAfter.txId, guardBefore.txId);
    assert.deepEqual(guardAfter.allowedAgentIds, guardBefore.allowedAgentIds);
  } finally {
    await h.dispose();
  }
});
