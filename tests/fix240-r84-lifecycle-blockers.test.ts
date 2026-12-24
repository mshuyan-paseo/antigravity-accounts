/**
 * 派单 240-R84 独立审查阻断回归（二）：4 项修复引入的生命周期/账本/取消登记/信任发布缺陷。
 * 真实 StateStore + RuntimeBroker + SwitchGuardWriter + SwitchPublisher + SwitchEngine；不触真实凭据/宿主。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { StateStore, type PluginState, type SwitchTransaction } from "../server/state.ts";
import { makeHarness, waitFor } from "./fix229-engine-harness.ts";
import { makeTempDir, readGuardFile } from "./fix229-helpers.ts";

const BASE = Date.UTC(2026, 11, 24, 12, 0, 0);
const here = dirname(fileURLToPath(import.meta.url));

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
    outcomes: { s1: { email: "acct-b@example.test", verified: false } },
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

/**
 * R84-r3 用例 C/D 共用故障注入：无用户取消，InterruptForDrain 的 progress 写持续 ENOSPC 超过
 * 第二类 30 s 后由第三类 recovery 提交落账（磁盘在该 recovery 提交前恢复）。
 * 返回时账本应为 recovery、carry 已落账但 pendingResumes 保持权威确认前的 confirmed:false。
 */
async function driveInterruptProgressFailureToRecovery(t: TestContext, dirPrefix: string, txId: string) {
  const dir = await makeTempDir(t, dirPrefix);
  const h = makeHarness({ dir, startNow: BASE });
  await h.engine.initialize();
  const stateApi = h.state as unknown as {
    commitTransaction: (req: { id: string | null; from: readonly string[]; apply: (draft: PluginState, current: SwitchTransaction | null) => unknown }) => Promise<{ ok: boolean; tx?: SwitchTransaction | null }>;
  };
  const original = stateApi.commitTransaction.bind(h.state);
  let interruptAttempts = 0;
  let recoverySeen = false;
  stateApi.commitTransaction = async (req) => {
    const currentPhase = h.state.current.transaction?.phase;
    const isInterruptProgress = req.id === txId && currentPhase === "draining" &&
      req.from.length === 4 &&
      req.from.includes("draining") && req.from.includes("switching") && req.from.includes("reloading") && req.from.includes("resuming");
    const isRecoveryCommit = req.id === txId && currentPhase === "draining" &&
      req.from.length > 1 && req.from.includes("draining") && req.from.includes("recovery") && interruptAttempts > 0;
    if (isInterruptProgress) {
      interruptAttempts += 1;
      if (interruptAttempts === 1) h.disk.failWrites = true;
    }
    if (isRecoveryCommit && !recoverySeen) {
      recoverySeen = true;
      h.disk.failWrites = false;
    }
    return await original(req as never) as { ok: boolean; tx?: SwitchTransaction | null };
  };
  await h.engine.startSwitch({ id: txId, accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
  await waitFor(() => h.engine.transaction?.phase === "recovery" && !h.engine.inFlight, `${dirPrefix} Interrupt progress 30s 耗尽落入 recovery`, 60_000);
  assert.deepEqual(h.cancelCalls, ["s1"]);
  assert.ok(interruptAttempts >= 5, `progress 应经历多轮第二类重试，实际 ${interruptAttempts}`);
  const recoveryTx = h.engine.transaction!;
  assert.equal(recoveryTx.id, txId);
  assert.equal(recoveryTx.phase, "recovery");
  assert.ok(recoveryTx.ids.includes("s1"));
  assert.deepEqual(recoveryTx.interruptedIds, ["s1"]);
  assert.deepEqual(recoveryTx.originalNativeIds["s1"], ["native-s1"]);
  assert.equal(h.engine.persistenceNotice, null);
  const rows = h.state.current.pendingResumes.filter((r) => r.origin === "switch" && r.switchId === txId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.agentId, "s1");
  assert.equal(rows[0]!.turnId, "turn-1");
  assert.equal(rows[0]!.confirmed, false, "无取消 progress 失败 carry 落账时保持待权威确认的 confirmed:false");
  assert.equal(rows[0]!.dispatchState, "pending");
  assert.deepEqual(rows[0]!.nativeIds, ["native-s1"]);
  assert.equal(h.sent.length, 0);
  return h;
}

function switchRows(h: ReturnType<typeof makeHarness>, txId: string) {
  return h.state.current.pendingResumes.filter((r) => r.origin === "switch" && r.switchId === txId);
}

/** R84-修复引入-1a：生产清理闭包必须调用 stateStore.dispose()，否则降级后台重读定时器跨代存活。 */
test("R84-修复引入-1a 生产清理闭包同步调用 stateStore.dispose()，与 engine.dispose 一并停止旧代读者/定时器", () => {
  const source = readFileSync(join(here, "..", "index.server.ts"), "utf8");
  const start = source.lastIndexOf("return async () => {");
  assert.ok(start > 0, "应找到 contribute() 返回的清理闭包");
  const block = source.slice(start);
  assert.match(block, /\bengine\.dispose\(\)\s*;/, "清理闭包先停止引擎");
  assert.match(block, /\bstateStore\.dispose\(\)\s*;/, "清理闭包必须调用 stateStore.dispose()，清除账本后台重读定时器/唤醒初始退避睡眠");
});

/** R84-修复引入-1b：StateStore.dispose 必须唤醒可取消的初始读取退避睡眠，并清除已排定的后台重读定时器。 */
test("R84-修复引入-1b StateStore.dispose 立即唤醒初始读取退避睡眠、清后台重读定时器且不再写盘", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-fi1-wake-");
  let sleepStarted = false;
  const neverSleep = (): Promise<void> => {
    sleepStarted = true;
    return new Promise<void>(() => { /* 永不自行结束，只应由 dispose 的唤醒结束 */ });
  };
  const ebStat = async (): Promise<{ isFile(): boolean; size: number }> => {
    throw Object.assign(new Error("synthetic EBUSY"), { code: "EBUSY" });
  };
  const state = new StateStore(dir, {
    now: () => BASE,
    maxUnavailableWaitMs: 30_000,
    autoReload: true,
    sleep: neverSleep,
    log: () => {},
    fs: { stat: ebStat },
  });
  let settled = false;
  const loadPromise = state.load().then(() => { settled = true; });
  await waitFor(() => sleepStarted, "初始 load 进入读取退避睡眠");
  assert.equal(settled, false);
  state.dispose();
  const awakened = await Promise.race([
    loadPromise.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250)),
  ]);
  assert.equal(awakened, true, "dispose 必须唤醒初始读取退避睡眠，不能把旧实例挂起到剩余 5s");
  assert.equal(settled, true);
  assert.equal(state.isAvailable, false, "旧代 dispose 后仍保持不可用，不发布给新代");

  // 后台重读定时器：降级后仅保留一个 timer，dispose 后必须清零且不再回调。
  const dir2 = await makeTempDir(t, "r84-fi1-timer-");
  let now = BASE;
  let nextId = 1;
  const timers: Array<{ id: number; cleared: boolean; cb: () => void }> = [];
  const degraded = new StateStore(dir2, {
    now: () => now,
    maxUnavailableWaitMs: 100,
    autoReload: true,
    log: () => {},
    sleep: async (ms) => { now += ms; },
    fs: { stat: ebStat },
    setTimer: (cb: () => void) => { const timer = { id: nextId++, cleared: false, cb }; timers.push(timer); return timer.id; },
    clearTimer: (handle: unknown) => { const found = timers.find((x) => x.id === handle); if (found) found.cleared = true; },
  });
  await degraded.load();
  assert.equal(degraded.isAvailable, false);
  assert.equal(timers.filter((x) => !x.cleared).length, 1, "降级后保留一个后台重读定时器");
  degraded.dispose();
  assert.equal(timers.filter((x) => !x.cleared).length, 0, "dispose 后后台重读定时器必须全部清除");
  timers[0]!.cb();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(degraded.isAvailable, false, "已清除的旧回调不得再恢复旧账本/触发回调");
});

/** R84-修复引入-2：reloading 提交保留 prune 掉的归档/关闭会话，已归档 s3 不得被 reloadAgent 或写回 reloading。 */
test("R84-修复引入-2 maybeAutoRecover 目标恢复先裁剪归档会话：s3 从未传入 reloadAgent 且不出现在任何 reloading 提交", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-fi2-");
  const base = tx({
    id: "tx-prune-r84",
    ids: ["s2", "s3"],
    originalNativeIds: { s2: ["native-s2"], s3: ["native-s3"] },
    outcomes: { s2: { email: "acct-b@example.test", verified: false }, s3: { email: "acct-b@example.test", verified: false } },
  });
  await seedLedger(dir, base);
  const h = makeHarness({
    dir,
    startNow: BASE,
    currentEmail: "acct-b@example.test",
    agents: [{ id: "s2", status: "idle" }, { id: "s3", status: "idle" }],
  });
  try {
    h.agents.get("s3")!.archivedAt = new Date(BASE - 500).toISOString();
    h.bridges.get("s2")!.email = "acct-a@example.test";
    h.bridges.delete("s3");
    await h.engine.initialize();
    assert.equal(h.broker.isBlocked(), true);
    const reloadingSnapshots: Array<{ ids: string[]; native: string[]; outcomes: string[] }> = [];
    const stateApi = h.state as unknown as {
      commitTransaction: (req: { id: string | null; from: readonly string[]; apply: (draft: PluginState, current: SwitchTransaction | null) => unknown }) => Promise<{ ok: boolean; tx?: SwitchTransaction | null }>;
    };
    const original = stateApi.commitTransaction.bind(h.state);
    stateApi.commitTransaction = async (req) => {
      const result = await original(req as never) as { ok: boolean; tx?: SwitchTransaction | null };
      if (result.ok && result.tx?.phase === "reloading") {
        reloadingSnapshots.push({
          ids: [...result.tx.ids],
          native: Object.keys(result.tx.originalNativeIds).sort(),
          outcomes: Object.keys(result.tx.outcomes ?? {}).sort(),
        });
      }
      return result;
    };

    await h.engine.maybeAutoRecover();
    const settled = await h.engine.waitSettled();
    assert.equal(settled?.phase, "ready");
    assert.deepEqual(h.reloadCalls, ["s2"], "归档 s3 绝不能传给 reloadAgent");
    assert.deepEqual(settled?.ids, ["s2"]);
    assert.equal(settled?.outcomes["s3"], undefined);
    assert.equal(settled?.originalNativeIds["s3"], undefined);
    assert.ok(reloadingSnapshots.length >= 1, "至少有一次 reloading 提交可观测");
    for (const snap of reloadingSnapshots) {
      assert.deepEqual(snap.ids, ["s2"], `reloading 提交 id 必须已裁剪 s3: ${JSON.stringify(snap)}`);
      assert.deepEqual(snap.native, ["s2"], "reloading originalNativeIds 不得包含 s3");
      assert.deepEqual(snap.outcomes, ["s2"], "reloading outcomes 快照只含仍存活的 s2，不得遗留已裁剪的 s3");
    }
  } finally {
    await h.dispose();
  }
});

/** R84-修复引入-3：InterruptForDrain 退避中取消不得丢弃已经 cancelAgent 的会话与 pendingResumes。 */
test("R84-修复引入-3 interrupt 提交退避中取消：canceled 原子保留 interruptedIds/pendingResume，开闸后续跑恰好一次", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-fi3-");
  let holding = false;
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  const h = makeHarness({
    dir,
    startNow: BASE,
    sleep: async (ms) => {
      h.advance(ms);
      if (h.cancelCalls.includes("s1") && h.engine.persistenceNotice?.kind === "retrying" && !holding) {
        holding = true;
        await hold;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  });
  try {
    // 当前原账号有正余额：取消切换后，被中断的回合可在原账号恢复（后续仍由既有正额度检查兜底）。
    const qa = h.quotas.get("acct-a")!;
    for (const group of qa.groups) {
      group.w5h!.remaining = 0.5;
      group.weekly!.remaining = 0.5;
    }
    await h.engine.initialize();
    const stateApi = h.state as unknown as {
      commitTransaction: (req: { id: string | null; from: readonly string[]; apply: (draft: PluginState, current: SwitchTransaction | null) => unknown }) => Promise<{ ok: boolean; tx?: SwitchTransaction | null }>;
    };
    const original = stateApi.commitTransaction.bind(h.state);
    let canceledSnapshot: { interruptedIds: string[]; txIds: string[]; native: Record<string, string[]>; rows: Array<{ agentId: string; turnId: string; confirmed: boolean; dispatchState: string }> } | null = null;
    stateApi.commitTransaction = async (req) => {
      const result = await original(req as never) as { ok: boolean; tx?: SwitchTransaction | null };
      if (result.ok && result.tx?.phase === "canceled" && result.tx.id === "tx-cancel-interrupt") {
        canceledSnapshot = {
          interruptedIds: [...result.tx.interruptedIds],
          txIds: [...result.tx.ids],
          native: structuredClone(result.tx.originalNativeIds),
          rows: h.state.current.pendingResumes.filter((r) => r.origin === "switch" && r.switchId === "tx-cancel-interrupt").map((r) => ({
            agentId: r.agentId, turnId: r.turnId, confirmed: r.confirmed, dispatchState: r.dispatchState,
          })),
        };
      }
      return result;
    };

    h.disk.failAtStateWrite = h.disk.stateRenames + 2; // Begin 成功；InterruptForDrain 合并提交首次 ENOSPC
    await h.engine.startSwitch({ id: "tx-cancel-interrupt", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    await waitFor(() => holding, "InterruptForDrain 首次写失败进入第二类退避等待");
    assert.equal(h.engine.transaction?.phase, "draining");
    assert.deepEqual(h.engine.transaction?.interruptedIds, [], "失败提交未落盘：账本仍是旧 draining");
    assert.deepEqual(h.cancelCalls, ["s1"], "cancelAgent 外部副作用已经发生");
    assert.equal(h.state.current.pendingResumes.length, 0, "失败提交未落盘：pendingResumes 尚未写入");

    assert.equal(await h.engine.cancelWaiting("tx-cancel-interrupt"), true, "退避中取消必须被接受");
    // 唤醒已使 #sleepRetryOnce 返回；此处释放被挂起的注入 sleep 以避免悬挂 Promise。
    releaseHold();
    const settled = await h.engine.waitSettled();
    assert.equal(settled?.phase, "canceled", "必须收敛到取消路径，不能继续执行 ready");
    assert.equal(settled?.detail, "已取消切换。");
    assert.notEqual(canceledSnapshot, null, "应有原子 canceled 提交快照");
    const snap = canceledSnapshot as unknown as { interruptedIds: string[]; txIds: string[]; native: Record<string, string[]>; rows: Array<{ agentId: string; turnId: string; confirmed: boolean; dispatchState: string }> };
    assert.deepEqual(snap.interruptedIds, ["s1"], "已 cancelAgent 的会话登记随 canceled 原子落账");
    assert.deepEqual(snap.txIds, ["s1"]);
    assert.deepEqual(snap.native["s1"], ["native-s1"]);
    assert.equal(snap.rows.length, 1, "每个已中断回合恰好一条 pendingResume（不丢失/不重复）");
    assert.equal(snap.rows[0]!.agentId, "s1");
    assert.equal(snap.rows[0]!.turnId, "turn-1");
    assert.equal(snap.rows[0]!.confirmed, true, "取消路径确认已实际发生的中断回合，可用于续跑");
    assert.equal(snap.rows[0]!.dispatchState, "pending");
    assert.equal(settled?.interruptedIds.length, 1);
    assert.equal(h.broker.isBlocked(), false, "取消落盘后开闸");

    await waitFor(() => h.sent.length >= 1, "开闸后调度被中断回合续跑", 30_000);
    await h.engine.processResumes();
    assert.equal(h.sent.length, 1, "被中断回合续跑恰好一次");
    assert.equal(h.sent[0]!.agentId, "s1");
    assert.equal(h.state.current.pendingResumes.filter((r) => r.origin === "switch").length, 0, "续跑确认后 pendingResume 收口");
  } finally {
    releaseHold();
    await h.dispose();
  }
});

/** R84-修复引入-4：startupCredential 只在入口提交成功后更新；失败重试触发 republish 不得改写旧 recovery 的闸门/守卫。 */
test("R84-修复引入-4 旧已提交 recovery 目标信任白名单 [s1]：新 startSwitch 入口持续 ENOSPC 失败，账本/闸门/守卫/信任逐项不变", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-fi4-");
  await seedLedger(dir, tx({
    id: "tx-old-recovery",
    ids: ["s1"],
    originalNativeIds: { s1: ["native-s1"] },
    outcomes: { s1: { email: "acct-b@example.test", verified: true } },
    detail: "已核对部分会话，等待恢复。",
  }));
  const h = makeHarness({
    dir,
    startNow: BASE,
    currentEmail: "acct-b@example.test",
    agents: [{ id: "s1", status: "idle" }],
  });
  try {
    await h.engine.initialize();
    await h.writer.flush();
    assert.equal(h.publisher.startupCredential, "target");
    assert.equal(h.broker.isBlocked(), true);
    assert.deepEqual(h.broker.allowedAgentIds(), ["s1"], "旧 recovery 目标信任下已核验 s1 在白名单");
    assert.deepEqual(h.gateCalls.at(-1), { blocked: true, allowAgentIds: ["s1"] });
    const gatesBefore = h.gateCalls.length;
    const guardBefore = await readGuardFile(join(dir, "switch-guard.json"));
    assert.deepEqual(guardBefore.allowedAgentIds, ["s1"]);
    const txBefore = structuredClone(h.state.current.transaction);

    h.disk.failWrites = true;
    const t0 = h.now();
    await assert.rejects(
      h.engine.startSwitch({ id: "tx-new-entry-fail", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true }),
      /ENOSPC|状态保存失败/,
    );
    const elapsed = h.now() - t0;
    assert.ok(elapsed >= 3_000 && elapsed <= 3_200, `第一类入口失败边界约 3s，实际 ${elapsed}`);
    assert.equal(h.publisher.startupCredential, "target", "入口提交失败不得提前把信任改成 other/unknown");
    assert.equal(h.broker.isBlocked(), true);
    assert.deepEqual(h.broker.allowedAgentIds(), ["s1"], "旧 recovery 白名单不得因失败重试触发的 republish 被清空");
    assert.equal(h.gateCalls.length, gatesBefore, "失败重试提示 republish 投影出的 gate 与之前完全一致，不应下发新 gate 命令");
    assert.deepEqual(h.state.current.transaction, txBefore, "账本逐字段保持旧已提交 recovery");
    assert.equal(h.state.current.transaction?.id, "tx-old-recovery");
    assert.equal(h.state.current.transaction?.phase, "recovery");
    assert.deepEqual(h.engine.persistenceNotice, { kind: "not-started", message: "状态保存失败，未开始切号" });
    assert.equal(h.engine.inFlight, false);
    await h.writer.flush();
    const guardAfter = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guardAfter.phase, guardBefore.phase);
    assert.equal(guardAfter.txId, guardBefore.txId);
    assert.equal(guardAfter.active, guardBefore.active);
    assert.equal(guardAfter.gateBlocked, guardBefore.gateBlocked);
    assert.deepEqual(guardAfter.allowedAgentIds, ["s1"], "守卫文件白名单保持旧 recovery 的 [s1]");
    assert.equal(guardAfter.lastSwitch, undefined);

    // 磁盘恢复后新入口成功提交才切换信任为 other，并从旧 recovery 进入新 draining。
    h.disk.failWrites = false;
    await h.engine.startSwitch({ id: "tx-new-entry-ok", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    assert.equal(h.engine.transaction?.id, "tx-new-entry-ok");
    assert.equal(h.publisher.startupCredential, "other", "提交成功后才切到非目标信任");
    const done = await h.engine.waitSettled();
    assert.equal(done?.phase, "ready");
    assert.equal(h.publisher.startupCredential, "target", "凭据写入并核验目标后 reloading 提交成功才切回 target");
  } finally {
    await h.dispose();
  }
});

/**
 * R84-r2 唯一阻断（首轮 FI-3 未闭环）用例 A：
 * interrupt 首次写失败退避中取消 → canceled 提交自身也持续 ENOSPC 超过第二类 30 s → 转第三类 recovery。
 * carry 的生命周期必须跟随真实 cancelAgent 副作用直到某个终局提交成功，而不是只在 canceled 成功时存在。
 */
test("R84-r2 修复引入-3A 退避中取消且 canceled 写持续 ENOSPC 超 30s：第三类 recovery 完整携带已中断会话与 confirmed 续跑登记，恢复后恰好续跑一次", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-r2-cancel-fail-");
  let holding = false;
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
  const h = makeHarness({
    dir,
    startNow: BASE,
    sleep: async (ms) => {
      h.advance(ms);
      if (h.cancelCalls.includes("s1") && h.engine.persistenceNotice?.kind === "retrying" && !holding) {
        holding = true;
        await hold;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  });
  try {
    await h.engine.initialize();
    const stateApi = h.state as unknown as {
      commitTransaction: (req: { id: string | null; from: readonly string[]; apply: (draft: PluginState, current: SwitchTransaction | null) => unknown }) => Promise<{ ok: boolean; tx?: SwitchTransaction | null }>;
    };
    const original = stateApi.commitTransaction.bind(h.state);
    let interruptAttempts = 0;
    let canceledAttempts = 0;
    let firstCanceledAt: number | null = null;
    let canceledElapsedAtExhaustion: number | null = null;
    let recoverySeen = false;
    stateApi.commitTransaction = async (req) => {
      const currentPhase = h.state.current.transaction?.phase;
      const isInterruptProgress = req.id === "tx-r84-cancel-fail" && currentPhase === "draining" &&
        req.from.length === 4 &&
        req.from.includes("draining") && req.from.includes("switching") && req.from.includes("reloading") && req.from.includes("resuming");
      const isCanceledCommit = req.id === "tx-r84-cancel-fail" && currentPhase === "draining" &&
        req.from.length === 1 && req.from[0] === "draining";
      const isRecoveryCommit = req.id === "tx-r84-cancel-fail" && currentPhase === "draining" &&
        req.from.length > 1 && req.from.includes("draining") && req.from.includes("recovery") && canceledAttempts > 0;
      if (isInterruptProgress) {
        interruptAttempts += 1;
        if (interruptAttempts === 1) h.disk.failWrites = true; // interrupt 首笔写开始即持续坏盘
      }
      if (isCanceledCommit && firstCanceledAt === null) firstCanceledAt = h.now();
      if (isRecoveryCommit && !recoverySeen) {
        recoverySeen = true;
        canceledElapsedAtExhaustion = h.now() - (firstCanceledAt ?? h.now());
        h.disk.failWrites = false; // canceled 第二类耗尽后磁盘恢复，放行第三类 recovery 提交
      }
      const result = await original(req as never) as { ok: boolean; tx?: SwitchTransaction | null };
      if (isCanceledCommit) canceledAttempts += 1;
      return result;
    };

    await h.engine.startSwitch({ id: "tx-r84-cancel-fail", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    await waitFor(() => holding, "InterruptForDrain progress 首次 ENOSPC 后退避等待");
    assert.deepEqual(h.cancelCalls, ["s1"]);
    assert.equal(await h.engine.cancelWaiting("tx-r84-cancel-fail"), true, "退避中取消必须被接受");
    releaseHold();
    await waitFor(() => h.engine.transaction?.phase === "recovery" && !h.engine.inFlight, "canceled 持续 ENOSPC 耗尽后落入第三类 recovery", 60_000);

    assert.ok(interruptAttempts >= 1);
    assert.ok(canceledAttempts >= 5, `canceled 提交应经历多轮第二类重试，实际 ${canceledAttempts}`);
    assert.notEqual(firstCanceledAt, null);
    assert.ok((canceledElapsedAtExhaustion ?? 0) >= 30_000, `canceled 写预算应超过 30 s 才转第三类，实际 ${canceledElapsedAtExhaustion}`);
    const rec = h.engine.transaction!;
    assert.equal(rec.id, "tx-r84-cancel-fail");
    assert.equal(rec.phase, "recovery");
    assert.ok(rec.ids.includes("s1"), `recovery ids 必须包含已 cancelAgent 的 s1: ${JSON.stringify(rec.ids)}`);
    assert.deepEqual(rec.interruptedIds, ["s1"], "recovery 必须携带 interruptedIds");
    assert.deepEqual(rec.originalNativeIds["s1"], ["native-s1"], "recovery 必须携带 originalNativeIds");
    const rows = h.state.current.pendingResumes.filter((r) => r.origin === "switch" && r.switchId === "tx-r84-cancel-fail");
    assert.equal(rows.length, 1, "每个已中断回合在 recovery 中恰好一条 pendingResume");
    assert.equal(rows[0]!.agentId, "s1");
    assert.equal(rows[0]!.turnId, "turn-1");
    assert.equal(rows[0]!.confirmed, true, "用户已取消路径在 recovery 中保留 confirmed=true，确保后续自动续跑");
    assert.equal(rows[0]!.dispatchState, "pending");
    assert.deepEqual(rows[0]!.nativeIds, ["native-s1"]);
    assert.equal(rows[0]!.failedEmail, "acct-a@example.test");
    assert.equal(h.engine.persistenceNotice, null, "recovery 提交成功后清除正在重试提示");

    // 后续自动恢复：第三类 recovery → reset/draining → ready，被中断回合恰好续跑一次（不漏发、不重复）。
    await h.engine.maybeAutoRecover();
    const settled = await h.engine.waitSettled();
    assert.equal(settled?.id, "tx-r84-cancel-fail");
    assert.equal(settled?.phase, "ready");
    assert.equal(settled?.interruptedIds.includes("s1"), true, "成功切号后的账本仍保留曾中断登记");
    await waitFor(() => h.sent.length >= 1, "recovery 恢复完成后续跑已中断回合", 30_000);
    await h.engine.processResumes();
    assert.equal(h.sent.length, 1, "恰好续跑一次，不漏发不重复");
    assert.equal(h.sent[0]!.agentId, "s1");
    assert.equal(h.state.current.pendingResumes.filter((r) => r.origin === "switch").length, 0, "续跑确认后 pendingResume 收口");
  } finally {
    releaseHold();
    await h.dispose();
  }
});

/**
 * R84-r2 唯一阻断用例 B：
 * 无用户取消；InterruptForDrain 自身的 progress 提交持续 ENOSPC 超过第二类 30 s → 第三类 recovery。
 * carry 必须跨 progress 失败保留到 recovery 原子落账，后续确认/恢复后恰好续跑一次。
 */
test("R84-r2 修复引入-3B 无用户取消但 InterruptForDrain progress 写持续 ENOSPC 超 30s：第三类 recovery 完整落账 interruptedIds/originalNativeIds/pendingResumes 并可恢复续跑一次", async (t: TestContext) => {
  const dir = await makeTempDir(t, "r84-r2-progress-fail-");
  const h = makeHarness({ dir, startNow: BASE });
  try {
    await h.engine.initialize();
    const stateApi = h.state as unknown as {
      commitTransaction: (req: { id: string | null; from: readonly string[]; apply: (draft: PluginState, current: SwitchTransaction | null) => unknown }) => Promise<{ ok: boolean; tx?: SwitchTransaction | null }>;
    };
    const original = stateApi.commitTransaction.bind(h.state);
    let interruptAttempts = 0;
    let firstInterruptAt: number | null = null;
    let progressElapsedAtExhaustion: number | null = null;
    let recoverySeen = false;
    stateApi.commitTransaction = async (req) => {
      const currentPhase = h.state.current.transaction?.phase;
      const isInterruptProgress = req.id === "tx-r84-progress-fail" && currentPhase === "draining" &&
        req.from.length === 4 &&
        req.from.includes("draining") && req.from.includes("switching") && req.from.includes("reloading") && req.from.includes("resuming");
      const isRecoveryCommit = req.id === "tx-r84-progress-fail" && currentPhase === "draining" &&
        req.from.length > 1 && req.from.includes("draining") && req.from.includes("recovery") && interruptAttempts > 0;
      if (isInterruptProgress) {
        if (firstInterruptAt === null) {
          firstInterruptAt = h.now();
          h.disk.failWrites = true; // InterruptForDrain progress 首次尝试起持续 ENOSPC
        }
        interruptAttempts += 1;
      }
      if (isRecoveryCommit && !recoverySeen) {
        recoverySeen = true;
        progressElapsedAtExhaustion = h.now() - (firstInterruptAt ?? h.now());
        h.disk.failWrites = false; // 第二类 progress 耗尽后磁盘恢复，放行第三类 recovery
      }
      return await original(req as never) as { ok: boolean; tx?: SwitchTransaction | null };
    };

    await h.engine.startSwitch({ id: "tx-r84-progress-fail", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    await waitFor(() => h.engine.transaction?.phase === "recovery" && !h.engine.inFlight, "Interrupt progress 持续 ENOSPC 耗尽后进入 recovery", 60_000);
    assert.deepEqual(h.cancelCalls, ["s1"], "无用户取消：drain 截止时真实 cancelAgent s1");
    assert.ok(interruptAttempts >= 5, `InterruptForDrain 应经历多轮第二类重试，实际 ${interruptAttempts}`);
    assert.notEqual(firstInterruptAt, null);
    assert.ok((progressElapsedAtExhaustion ?? 0) >= 30_000, `progress 写预算应超过 30 s 才转第三类，实际 ${progressElapsedAtExhaustion}`);
    const rec = h.engine.transaction!;
    assert.equal(rec.id, "tx-r84-progress-fail");
    assert.equal(rec.phase, "recovery");
    assert.ok(rec.ids.includes("s1"), `recovery ids 必须包含 s1: ${JSON.stringify(rec.ids)}`);
    assert.deepEqual(rec.interruptedIds, ["s1"], "progress 失败路径的 recovery 仍须携带 interruptedIds");
    assert.deepEqual(rec.originalNativeIds["s1"], ["native-s1"], "progress 失败路径的 recovery 仍须携带 originalNativeIds");
    const rows = h.state.current.pendingResumes.filter((r) => r.origin === "switch" && r.switchId === "tx-r84-progress-fail");
    assert.equal(rows.length, 1, "已 cancelAgent 的回合恰好一条 pendingResume，不丢失不重复");
    assert.equal(rows[0]!.agentId, "s1");
    assert.equal(rows[0]!.turnId, "turn-1");
    assert.equal(rows[0]!.confirmed, false, "无用户取消：recovery 先保留未确认，待后续权威确认链路核验");
    assert.equal(rows[0]!.dispatchState, "pending");
    assert.deepEqual(rows[0]!.nativeIds, ["native-s1"]);
    assert.equal(h.engine.persistenceNotice, null);

    // 后续自动恢复走既有确认链路：确认/移除未确认 switch resume，再完成切号并恰好续跑一次。
    await h.engine.maybeAutoRecover();
    const settled = await h.engine.waitSettled();
    assert.equal(settled?.id, "tx-r84-progress-fail");
    assert.equal(settled?.phase, "ready");
    await waitFor(() => h.sent.length >= 1, "确认链路后调度被中断回合续跑", 30_000);
    await h.engine.processResumes();
    assert.equal(h.sent.length, 1, "续跑恰好一次");
    assert.equal(h.sent[0]!.agentId, "s1");
    assert.equal(h.state.current.pendingResumes.filter((r) => r.origin === "switch").length, 0);
  } finally {
    await h.dispose();
  }
});

/**
 * R84-r3 用例 C：progress 持续 ENOSPC 转 recovery 的未确认 pendingResume，
 * 走「当前邮箱已匹配目标」自动恢复（maybeAutoRecover → #commitRecoveryReloadEntry → #reloadAndVerify → ready）时，
 * 必须在 ready 落定的同一 apply 内权威确认，然后正常开闸并恰好续跑一次。
 */
test("R84-r3 修复引入-3C progress 失败 recovery 的 confirmed:false 经目标邮箱已匹配自动恢复：ready 提交原子确认 pending，开闸后续跑恰好一次", async (t: TestContext) => {
  const txId = "tx-r84-target-recover";
  const h = await driveInterruptProgressFailureToRecovery(t, "r84-r3-c-", txId);
  try {
    // 模拟切号期间桌面端/其他进程已把本机登录切到目标账号：当前邮箱已匹配 target。
    h.setEmail("acct-b@example.test");
    await h.engine.maybeAutoRecover();
    const settled = await h.engine.waitSettled();
    assert.equal(settled?.id, txId);
    assert.equal(settled?.phase, "ready", "目标已匹配恢复必须结案 ready");
    assert.equal(settled?.outcomes["s1"]?.verified, true, "新账号核验目标成功，s1 完成 reload/verify");
    assert.ok(h.reloadCalls.includes("s1"));
    // ready 提交已原子确认；触发后的续跑轮与显式串行调用后，不得残留未确认 switch pending。
    await h.engine.processResumes();
    assert.equal(switchRows(h, txId).length, 0, "ready 后 pendingResume 必须已确认并派发收口，不得残留 confirmed:false");
    assert.equal(h.state.current.pendingResumes.filter((r) => r.origin === "switch" && !r.confirmed).length, 0);
    assert.equal(h.sent.length, 1, "被中断回合恰好续跑一次（不漏发、不重复）");
    assert.equal(h.sent[0]!.agentId, "s1");
    assert.equal(h.sent[0]!.text.includes("从中断处继续当前会话中最近的任务"), true);
    assert.equal(h.broker.isBlocked(), false, "ready 落定成功后正常开闸");
    // 再次驱动续跑不得重复补发。
    await h.engine.processResumes();
    assert.equal(h.sent.length, 1);
  } finally {
    await h.dispose();
  }
});

/**
 * R84-r3 用例 D：同一 confirmed:false recovery，改走手动 skipUnverifiedRecovery 结案 ready：
 * 原子确认未完成回合并恰好续跑一次；若权威 tail 已见该回合 turn_completed，则同一 apply 准确删除、不误重发。
 */
test("R84-r3 修复引入-3D progress 失败 recovery 经 skipUnverifiedRecovery 结案：ready 提交原子确认并续跑一次；turn_completed 回合准确删除不重发", async (t: TestContext) => {
  const txId = "tx-r84-skip-recover";
  const h = await driveInterruptProgressFailureToRecovery(t, "r84-r3-d-skip-", txId);
  try {
    h.setEmail("acct-b@example.test");
    h.bridges.delete("s1"); // 旧账号异常会话进程已关闭/不存在，满足手动 skip 的安全前提
    await h.engine.skipUnverifiedRecovery(txId);
    assert.equal(h.engine.transaction?.id, txId);
    assert.equal(h.engine.transaction?.phase, "ready", "手动 skip 必须结案 ready");
    assert.equal(h.engine.persistenceNotice, null);
    await h.engine.processResumes();
    assert.equal(switchRows(h, txId).length, 0, "skip 结案的 ready 提交必须原子确认并收口 pendingResume");
    assert.equal(h.state.current.pendingResumes.filter((r) => r.origin === "switch" && !r.confirmed).length, 0);
    assert.equal(h.sent.length, 1, "skip 恢复后已中断回合恰好续跑一次");
    assert.equal(h.sent[0]!.agentId, "s1");
    await h.engine.processResumes();
    assert.equal(h.sent.length, 1, "不重复补发");
    assert.equal(h.broker.isBlocked(), false);
  } finally {
    await h.dispose();
  }

  const completedTxId = "tx-r84-skip-completed";
  const h2 = await driveInterruptProgressFailureToRecovery(t, "r84-r3-d-completed-", completedTxId);
  try {
    // 权威时间线显示原回合在取消/中断前后已正常 turn_completed：绝不能将其当作中断未完成回合补发。
    h2.agents.get("s1")!.entries.push({ turnId: "turn-1", seqEnd: 20, item: { type: "turn_completed" } });
    h2.setEmail("acct-b@example.test");
    h2.bridges.delete("s1");
    await h2.engine.skipUnverifiedRecovery(completedTxId);
    assert.equal(h2.engine.transaction?.id, completedTxId);
    assert.equal(h2.engine.transaction?.phase, "ready");
    assert.equal(switchRows(h2, completedTxId).length, 0, "已 turn_completed 的回合必须由同一 ready apply 原子删除 pendingResume");
    await h2.engine.processResumes();
    assert.equal(h2.sent.length, 0, "已正常完成的回合不重发续跑");
    assert.equal(h2.state.current.pendingResumes.filter((r) => r.origin === "switch").length, 0);
    assert.equal(h2.broker.isBlocked(), false);
  } finally {
    await h2.dispose();
  }
});
