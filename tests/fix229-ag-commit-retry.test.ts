/**
 * 229-3 三类提交重试边界、提示生命周期、取消打断、重算不重复与程序错误不重试（design §3.2/§3.4、review r2-1..r2-3）。
 * 全部走真实 StateStore + RuntimeBroker + SwitchGuardWriter + SwitchPublisher + SwitchEngine，IO 故障由 renameFn 注入。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { makeHarness, waitFor } from "./fix229-engine-harness.ts";
import { makeTempDir, readGuardFile } from "./fix229-helpers.ts";

test("R2-1 第一类入口：开始切号磁盘持续失败约 3 s 后明确报错、状态不变、释放锁；磁盘恢复后不自动开始；新点击可正常执行", async (t: TestContext) => {
  const dir = await makeTempDir(t, "fix229-r2-1-");
  const h = makeHarness({ dir });
  try {
    await h.engine.initialize();
    assert.equal(h.broker.isBlocked(), false);
    h.disk.failWrites = true;
    const t0 = h.now();
    await assert.rejects(h.engine.startSwitch({ id: "tx-entry-fail", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true }));
    const elapsed = h.now() - t0;
    assert.ok(elapsed >= 3000 && elapsed <= 3200, `第一类累计重试应到约 3 s 上限，实际 ${elapsed} ms`);
    assert.equal(h.engine.transaction, null, "首次提交失败：账本/内存无事务");
    assert.equal(h.state.current.transaction, null);
    assert.equal(h.engine.inFlight, false, "必须释放单飞锁");
    assert.equal(h.broker.isBlocked(), false, "闸门从未关闭");
    assert.deepEqual(h.engine.persistenceNotice, { kind: "not-started", message: "状态保存失败，未开始切号" });
    await h.writer.flush();
    const guard = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guard.active, false);
    assert.equal(guard.phase, "idle");
    assert.equal(guard.gateBlocked, false);
    assert.equal(h.disk.writeFailures >= 4, true, "应有多次 IO 重试");
    // 磁盘恢复、长时间静置：旧请求已作废，绝不能自动开始切号。
    h.disk.failWrites = false;
    const afterFail = h.now();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(h.now(), afterFail, "不得保留任何延迟重试定时器/虚拟时钟推进");
    assert.equal(h.engine.transaction, null, "旧请求不得在磁盘恢复后自行开始");
    assert.equal(h.state.current.transaction, null);
    assert.equal(h.engine.inFlight, false);
    assert.equal(h.broker.isBlocked(), false);
    assert.equal(h.closeCalls.length, 0, "未开始切号不得关闭任何桥接");
    assert.deepEqual(h.gateCalls.filter((g) => g.blocked), [], "闸门从未下发 blocked");
    // 新的点击是全新请求，正常开始并最终完成。
    await h.engine.startSwitch({ id: "tx-entry-new", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    const settled = await h.engine.waitSettled();
    assert.equal(settled?.id, "tx-entry-new");
    assert.equal(settled?.phase, "ready");
    assert.equal(h.engine.persistenceNotice, null, "新操作成功后旧终态失败提示必须清除");
    assert.equal(h.engine.transaction!.id, "tx-entry-new");
  } finally {
    await h.dispose();
  }
});

test("R2-2a 第二类普通提交：draining 退避等待中 cancelWaiting 立即打断，放弃原待提交并转为提交 canceled（第二类），能及时结束且不迟到写原请求", async (t: TestContext) => {
  const dir = await makeTempDir(t, "fix229-r2-2-");
  const h = makeHarness({
    dir,
    agents: [{ id: "s1", status: "idle" }, { id: "s2", status: "idle" }],
    sleep: async (ms) => { h.advance(ms); await new Promise<void>((resolve) => setTimeout(resolve, 4)); },
  });
  try {
    await h.engine.initialize();
    h.disk.failAfterStateRenames = h.disk.stateRenames + 1; // Begin 成功，其后普通提交失败
    await h.engine.startSwitch({ id: "tx-cancel-retry", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    await waitFor(() => h.engine.persistenceNotice?.kind === "retrying" && h.engine.transaction?.phase === "draining" && h.engine.inFlight, "第二类退避等待出现");
    assert.equal(h.engine.persistenceNotice?.message, "状态保存失败，正在重试");
    assert.equal(h.engine.transaction?.phase, "draining", "失败提交未改变已提交状态");
    const cancelAt = h.now();
    const cancelPromise = h.engine.cancelWaiting("tx-cancel-retry");
    // cancelWaiting 同步置旗并唤醒等待；随后立即恢复磁盘，验证不会等到 30s 预算耗尽。
    h.disk.failAfterStateRenames = null;
    assert.equal(await cancelPromise, true, "draining 阶段取消必须可接受");
    const settled = await h.engine.waitSettled();
    const cancelElapsed = h.now() - cancelAt;
    assert.equal(settled?.id, "tx-cancel-retry");
    assert.equal(settled?.phase, "canceled", "等待中的普通提交被打断后转为提交已取消");
    assert.equal(settled?.detail, "已取消切换。");
    assert.ok(cancelElapsed < 5000, `取消应及时结束而非等满 30s 预算，实际 ${cancelElapsed} ms`);
    assert.equal(h.engine.persistenceNotice, null, "取消落定成功后不得残留“正在重试”提示");
    assert.equal(h.broker.isBlocked(), false, "取消落定成功后开闸");
    await h.writer.flush();
    const guard = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guard.active, false);
    assert.equal(guard.phase, "idle");
    assert.equal(guard.gateBlocked, false);
    assert.deepEqual(h.cancelCalls, [], "普通第二类退避取消发生在 InterruptForDrain 之前，不应中断任何会话");
    assert.equal(h.sent.length, 0, "未被中断的会话没有 switch pendingResume，不得产生续跑");
  } finally {
    await h.dispose();
  }
});

test("R2-3 第二类耗尽→第三类持续重试：落定提交失败超过 30 s 后磁盘恢复，先提交 recovery 并重新核验当前账号，不直接宣布完成", async (t: TestContext) => {
  const dir = await makeTempDir(t, "fix229-r2-3-");
  const h = makeHarness({
    dir,
    reloadFailIds: new Set(["s2"]),
    sleep: async (ms) => { h.advance(ms); await new Promise<void>((resolve) => setTimeout(resolve, 2)); },
  });
  try {
    await h.engine.initialize();
    await h.engine.startSwitch({ id: "tx-settle-late", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    const first = await h.engine.waitSettled();
    assert.equal(first?.phase, "recovery", "初始切号在 s2 重载失败后进入 recovery");
    assert.equal(first?.outcomes["s1"]?.verified, true);
    await h.writer.flush();
    const reloadsBefore = h.reloadCalls.length;
    const guardBefore = await readGuardFile(join(dir, "switch-guard.json"));
    assert.equal(guardBefore.lastSwitch, undefined);
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    // 落定提交（第二类）阶段磁盘持续失败。
    h.disk.failWrites = true;
    let skipOutcome: "pending" | "resolved" | "rejected" = "pending";
    let skipError: unknown;
    const skipPromise = h.engine.skipUnverifiedRecovery("tx-settle-late").then(
      () => { skipOutcome = "resolved"; },
      (error) => { skipOutcome = "rejected"; skipError = error; },
    );
    const failStart = h.now();
    try {
      try {
        await waitFor(() => h.now() - failStart >= 31_000 && h.engine.persistenceNotice?.kind === "retrying" && skipOutcome === "pending", "第二类耗尽转入第三类持续重试", 30_000);
      } catch {
        throw new Error(`第二类耗尽转入第三类失败：elapsed=${h.now() - failStart} notice=${JSON.stringify(h.engine.persistenceNotice)} skipOutcome=${skipOutcome} skipError=${String(skipError)} phase=${h.engine.transaction?.phase} failWrites=${h.disk.failWrites} writeFailures=${h.disk.writeFailures}`);
      }
      assert.equal(h.engine.transaction?.phase, "recovery", "等待期间账本停留上一已提交 recovery");
      assert.equal(h.engine.persistenceNotice?.message, "状态保存失败，正在重试");
      assert.notEqual(h.engine.transaction?.outcomes["s2"]?.verified, true, "不得把等待前未提交的验证结果带入");
      assert.notEqual(h.engine.transaction?.outcomes["s2"]?.skipped, true, "等待期间未提交的 skip 标记不得进入已提交账本");
      assert.equal(h.reloadCalls.length, reloadsBefore, "第三类提交成功前不得直接核验/完成");
      assert.equal(skipOutcome, "pending", "落定等待重试中，不得提前返回成功");
      // 磁盘恢复：第三类 EnterRecovery 重试成功后只进入 recovery，绝不直接 ready。
      h.disk.failWrites = false;
      await skipPromise;
      assert.equal(skipOutcome, "resolved", `第三类提交成功后收口，实际 ${skipOutcome} ${String(skipError ?? "")}`);
      await waitFor(() => h.engine.persistenceNotice === null, "提示清除");
      const afterRecoveryCommit = h.engine.transaction!;
      assert.equal(afterRecoveryCommit.id, "tx-settle-late");
      assert.equal(afterRecoveryCommit.phase, "recovery", "磁盘恢复后先进入恢复状态，不沿用旧验证直接宣布 ready");
      assert.notEqual(afterRecoveryCommit.outcomes["s2"]?.verified, true);
      assert.notEqual(afterRecoveryCommit.outcomes["s2"]?.skipped, true);
      assert.equal(h.reloadCalls.length, reloadsBefore, "仅提交 recovery 成功，尚未自动重新核验");
      const guardMid = await readGuardFile(join(dir, "switch-guard.json"));
      assert.equal(guardMid.lastSwitch, undefined, "未真正落定前不得写成功事实");
      // 现有恢复流程重新核验当前账号（s2 重载成功后）才允许最终 ready。
      h.advance(10_000);
      h.reloadFailIds.clear();
      await h.engine.maybeAutoRecover();
      const finalTx = h.engine.transaction!;
      assert.equal(finalTx.phase, "ready");
      assert.equal(finalTx.outcomes["s2"]?.verified, true);
      assert.ok(h.reloadCalls.length > reloadsBefore, "必须实际重新 reloadAgent 核验，而不是直接落定");
      assert.equal(h.reloadCalls.at(-1), "s2", "只重新 reload 尚未 verified 的 s2；已提交 verified 的 s1 沿用已提交证据");
      assert.equal(finalTx.outcomes["s1"]?.verified, true);
      assert.equal(finalTx.ids.length, 2);
    } finally {
      console.error = originalError;
    }
    assert.ok(!logs.some((line) => line.includes("acct-")), "失败日志经脱敏不含账号邮箱");
  } finally {
    await h.dispose();
  }
});

test("R2-4 账本数据校验失败/apply 抛错：立即 program-error 不重试、不发布、不进入退避；日志脱敏；释放锁", async (t: TestContext) => {
  const dir = await makeTempDir(t, "fix229-r2-4-");
  const h = makeHarness({ dir });
  try {
    await h.engine.initialize();
    const stateAny = h.state as unknown as { commitTransaction: (req: unknown) => Promise<unknown> };
    const original = stateAny.commitTransaction.bind(h.state);
    let calls = 0;
    stateAny.commitTransaction = async (req: unknown) => {
      calls += 1;
      return { ok: false, reason: "program-error", error: new Error("ZodError: invalid phase for secret@example.test") };
    };
    const logs: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    try {
      const t0 = h.now();
      await assert.rejects(h.engine.startSwitch({ id: "tx-program-error", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true }));
      assert.equal(calls, 1, "数据校验/程序错误只尝试一次，绝不重试");
      assert.equal(h.now(), t0, "不得进入任何退避等待");
      assert.equal(h.engine.transaction, null);
      assert.equal(h.engine.inFlight, false);
      assert.equal(h.engine.persistenceNotice, null, "程序错误不得显示“正在重试/未开始切号”保存重试提示");
      assert.equal(h.broker.isBlocked(), false);
      assert.ok(logs.length >= 1);
      assert.ok(logs.some((line) => line.includes("program/data error")));
      assert.ok(!logs.join("\n").includes("secret@example.test"), "脱敏日志不得泄露邮箱");
    } finally {
      console.error = originalError;
      stateAny.commitTransaction = original;
    }
  } finally {
    await h.dispose();
  }
});

test("R2-5 重试重算不重复：InterruptForDrain 追加续跑名单首次 ENOSPC、重试成功后名单每条恰好一项", async (t: TestContext) => {
  const dir = await makeTempDir(t, "fix229-r2-5-");
  const h = makeHarness({ dir, reloadFailIds: new Set(["s2"]) });
  try {
    await h.engine.initialize();
    // 允许 Begin 成功并失败紧随其后的那一次状态写（即中断会话的合并提交）；之后重试允许成功。
    h.disk.failAtStateWrite = h.disk.stateRenames + 2;
    await h.engine.startSwitch({ id: "tx-dedupe", accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false, allowInterrupt: true });
    const settled = await h.engine.waitSettled();
    assert.equal(h.disk.failAtStateWrite, null, "一次性注入的失败已被消费");
    assert.ok(h.disk.writeFailures >= 1, "确实经历了一次写失败重试");
    assert.equal(settled?.phase, "recovery");
    const switchRows = h.state.current.pendingResumes.filter((r) => r.agentId === "s1" && r.origin === "switch");
    assert.equal(switchRows.length, 1, "s1 的重试续跑登记不得重复追加");
    assert.equal(switchRows[0]?.turnId, "turn-1");
    assert.equal(new Set(h.state.current.pendingResumes.map((r) => `${r.agentId}|${r.turnId}|${r.origin}`)).size, h.state.current.pendingResumes.length);
    const onDisk = JSON.parse(await readFile(join(dir, "state.json"), "utf8")) as { pendingResumes: Array<{ agentId: string; origin: string }>; transaction: { id: string; phase: string } };
    assert.equal(onDisk.transaction.id, "tx-dedupe");
    assert.equal(onDisk.pendingResumes.filter((r) => r.agentId === "s1" && r.origin === "switch").length, 1);
  } finally {
    await h.dispose();
  }
});
