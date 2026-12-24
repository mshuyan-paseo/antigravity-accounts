/**
 * 229-3 SwitchGuardWriter 对齐器单元测试（design-229-3.md §3.6、§6 W1–W5）。
 * 全部使用真实文件原子写（tmp+rename）；故障用注入 renameFn、时间/定时器用 fake scheduler。
 */
import assert from "node:assert/strict";
import { readFile, readdir, rename as fsRename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SwitchGuardWriter } from "../server/switch-guard.ts";
import type { SwitchGuardFile, SwitchGuardState } from "../server/switch-guard.ts";
import {
  createFakeScheduler, deferred, guardState, labelOfFile, makeTempDir, readGuardFile,
} from "./fix229-helpers.ts";

const BASE = Date.UTC(2026, 11, 24, 12, 0, 0);
const realRename = async (from: string, to: string): Promise<void> => { await fsRename(from, to); };
const enospc = (): NodeJS.ErrnoException => Object.assign(new Error("no space left on device (synthetic ENOSPC)"), { code: "ENOSPC" });

const DIRTY_DRAINING = guardState({
  active: true, phase: "draining", gateBlocked: true, allowedAgentIds: ["s2"], pendingResumeAgentIds: ["s1", "s3"], txId: "tx-1",
});
const DIRTY_SWITCHING = guardState({
  active: true, phase: "switching", gateBlocked: true, allowedAgentIds: [], txId: "tx-1",
});
const DIRTY_RELOADING = guardState({
  active: true, phase: "reloading", gateBlocked: true, allowedAgentIds: ["s1"], pendingResumeAgentIds: ["s1"], txId: "tx-1",
});
const IDLE = guardState({});

test("W1 首写契约：原子写完整字段、权限 0o600/目录 0o700、零敏感、无残留 tmp；既有旧文件也不假定已知，首写必写", async (t) => {
  const dir = await makeTempDir(t, "w1-");
  let now = BASE;
  const writer = new SwitchGuardWriter(dir, { epoch: "epoch-r37", pid: 4242, now: () => now });
  writer.update(DIRTY_DRAINING);
  await writer.flush();
  const raw = await readFile(writer.filePath, "utf8");
  const file = JSON.parse(raw) as SwitchGuardFile;
  assert.deepEqual(file, {
    version: 1, provider: "antigravity", pid: 4242, epoch: "epoch-r37",
    active: true, phase: "draining", gateBlocked: true,
    allowedAgentIds: ["s2"], pendingResumeAgentIds: ["s1", "s3"], txId: "tx-1",
    updatedAt: BASE, quotaWaiting: false,
  });
  assert.ok(!raw.includes("@"), "守卫文件绝不包含邮箱");
  assert.ok(!/[0-9a-f]{32,}/i.test(raw), "守卫文件不含令牌样长秘密串");
  assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith(".tmp")), [], "无残留 tmp");
  if (process.platform !== "win32") {
    assert.equal((await stat(writer.filePath)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
  }
  await writer.dispose();

  // confirmed 初值为 null：磁盘已存在同内容旧文件也必须真正写一次建立确认。
  let renames = 0;
  const dir2 = await makeTempDir(t, "w1-existing-");
  const seeded: SwitchGuardFile = { version: 1, provider: "antigravity", pid: 1, epoch: "old", ...guardState({}), updatedAt: 1 } as SwitchGuardFile;
  const seededPath = join(dir2, "switch-guard.json");
  await writeFile(seededPath, JSON.stringify(seeded));
  now = BASE + 10;
  const second = new SwitchGuardWriter(dir2, {
    epoch: "new", pid: 2, now: () => now, heartbeatThrottleMs: 1000, autoRetry: false,
    renameFn: async (from, to) => { renames += 1; await fsRename(from, to); },
  });
  assert.equal(second.status.confirmedKey, null);
  second.update(IDLE);
  await second.flush();
  assert.equal(renames, 1);
  const rewritten = await readGuardFile(seededPath);
  assert.equal(rewritten.epoch, "new");
  assert.equal(rewritten.updatedAt, BASE + 10);
  await second.dispose();
});

test("W5/G2 序列化保序与心跳：A→B→B 只写最新（2 次 rename）；窗内相同不写；超窗心跳刷新 updatedAt；状态变更不受节流", async (t) => {
  const dir = await makeTempDir(t, "g2-");
  const clock = createFakeScheduler(BASE);
  const labels: string[] = [];
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 1, now: clock.now, heartbeatThrottleMs: 1000,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => { labels.push(labelOfFile(JSON.parse(await readFile(from, "utf8")) as SwitchGuardFile)); await fsRename(from, to); },
  });
  const stateA = guardState({ active: true, phase: "draining", txId: "t", gateBlocked: true });
  const stateB = guardState({ active: true, phase: "switching", txId: "t", gateBlocked: true });
  writer.update(stateA);
  writer.update(stateB);
  writer.update(stateB);
  await writer.flush();
  assert.deepEqual(labels, ["draining:[]", "switching:[]"]);
  assert.equal((await readGuardFile(writer.filePath)).phase, "switching", "最后一次最新期望胜出");
  assert.equal(writer.status.pending, false);

  // 窗内相同内容：不落盘、不重写 updatedAt。
  clock.advance(500);
  writer.update(stateB);
  await writer.flush();
  assert.equal(labels.length, 2, "节流窗口内同内容不重复写盘");
  // 超窗心跳：刷新 updatedAt。
  clock.advance(1000);
  writer.update(stateB);
  await writer.flush();
  assert.equal(labels.length, 3, "超节流心跳刷新 updatedAt");
  assert.equal((await readGuardFile(writer.filePath)).updatedAt, BASE + 1500);
  // 窗内状态变更：立即写。
  clock.advance(100);
  writer.update(stateA);
  await writer.flush();
  assert.equal(labels.length, 4, "状态变更不受节流限制");
  assert.equal((await readGuardFile(writer.filePath)).phase, "draining");
  await writer.dispose();
});

test("W4 活动态心跳可由定时器自主刷新；非活动态对齐不安排任何心跳、绝不重写 updatedAt", async (t) => {
  const dir = await makeTempDir(t, "w4-heartbeat-");
  const clock = createFakeScheduler(BASE);
  let writes = 0;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e-ag01", pid: 4242, now: clock.now, heartbeatThrottleMs: 30_000,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => { writes += 1; await fsRename(from, to); },
  });
  const inactiveWithPending = guardState({ pendingResumeAgentIds: ["a"] });
  writer.update(inactiveWithPending);
  await writer.flush();
  assert.equal(writes, 1, "首次内容落盘一次");
  assert.equal((await readGuardFile(writer.filePath)).updatedAt, BASE);
  assert.deepEqual(clock.pending(), [], "非活动对齐态没有任何心跳/重试定时器");
  clock.advance(35_000);
  writer.update(inactiveWithPending);
  await writer.flush();
  clock.advance(65_000);
  writer.update(inactiveWithPending);
  await writer.flush();
  assert.equal(writes, 1, "非活动态相同内容超 30s/90s 也绝不重写 updatedAt");
  assert.equal((await readGuardFile(writer.filePath)).updatedAt, BASE);

  // quotaWaiting 计入活动类：内容变化立即写并安排 30s 心跳；到期无新 update 也自行刷新。
  const quotaWait = guardState({ pendingResumeAgentIds: ["a"], quotaWaiting: true });
  writer.update(quotaWait);
  await writer.flush();
  assert.equal(writes, 2, "quotaWaiting 状态变更立即落盘");
  assert.equal(clock.pending().length, 1);
  assert.equal(clock.pending()[0]!.ms, 30_000);
  clock.fireNext();
  await writer.flush();
  assert.equal(writes, 3, "活动态心跳定时器到点自主重写");
  assert.equal((await readGuardFile(writer.filePath)).updatedAt, BASE + 100_000 + 30_000);
  assert.equal((await readGuardFile(writer.filePath)).quotaWaiting, true);
  await writer.dispose();
  assert.deepEqual(clock.pending(), [], "dispose 后不遗留定时器");
});

test("G3/W5 首写失败降级脱敏 warn 不抛出，后续 update 驱动恢复；失败保留待写而非丢弃", async (t) => {
  const dir = await makeTempDir(t, "g3-");
  const logs: string[] = [];
  let failures = 2;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 1, now: () => BASE, autoRetry: false, platform: "linux", log: (m) => logs.push(m),
    renameFn: async (from, to) => {
      if (failures > 0) {
        failures -= 1;
        const err = new Error("disk full secret@example.test");
        (err as NodeJS.ErrnoException).code = "ENOSPC";
        throw err;
      }
      await fsRename(from, to);
    },
  });
  const state = guardState({ active: true, phase: "switching", txId: "t", gateBlocked: true });
  writer.update(state);
  await writer.flush(); // 绝不抛出
  assert.ok(logs.length >= 1, "失败记一条警告");
  assert.ok(!logs.some((line) => line.includes("secret@example.test")), "警告脱敏邮箱");
  assert.equal(writer.status.pending, true, "失败未推进 confirmed：desired 仍待写");
  assert.equal(writer.status.waitingRetry, true);
  writer.update(state); // 调用方再次驱动：立即以最新期望重试
  await writer.flush();
  writer.update(state);
  await writer.flush();
  assert.equal((await readGuardFile(writer.filePath)).phase, "switching", "后续写入恢复");
  assert.equal(writer.status.pending, false);
  assert.equal(writer.status.failures, 0);
  assert.ok(logs.some((line) => line.includes("switch-guard write recovered after 2 consecutive failure(s)")), "成功后记 recovered");
  await writer.dispose();
});

test("W3/U4 失败保留最新期望并按 250→500→1000→2000→4000→5000 ms 自动退避重试，恢复后落盘并清零", async (t) => {
  const dir = await makeTempDir(t, "w3-");
  const clock = createFakeScheduler(BASE);
  const logs: string[] = [];
  let fail = true;
  let attempts = 0;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 1, now: clock.now, heartbeatThrottleMs: 30_000, log: (m) => logs.push(m),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, retryBackoffMs: undefined,
    renameFn: async (from, to) => {
      attempts += 1;
      if (fail) throw enospc();
      await fsRename(from, to);
    },
  });
  const active = guardState({ active: true, phase: "draining", gateBlocked: true, txId: "tx-retry" });
  writer.update(active);
  await writer.flush();
  assert.equal(attempts, 1);
  assert.equal(writer.status.pending, true);
  assert.equal(writer.status.waitingRetry, true);
  assert.equal(writer.status.failures, 1);
  const delays: number[] = [];
  for (let i = 0; i < 6; i++) {
    const next = clock.pending()[0];
    assert.ok(next, `第 ${i + 1} 次失败后应排退避定时器`);
    delays.push(next.ms);
    clock.fire(next);
    await writer.flush();
    assert.equal(attempts, i + 2);
  }
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 5000], "退避序列与上限");
  assert.equal(writer.status.failures, 7);
  assert.equal(writer.status.pending, true);
  assert.equal(clock.pending()[0]!.ms, 5000, "继续失败保持 5s 上限");
  // 没有任何新 update，磁盘恢复后后台定时器自动收敛。
  fail = false;
  clock.fireNext();
  await writer.flush();
  assert.equal(attempts, 8);
  const file = await readGuardFile(writer.filePath);
  assert.equal(file.active, true);
  assert.equal(file.phase, "draining");
  assert.equal(file.updatedAt, clock.now());
  assert.equal(writer.status.pending, false);
  assert.equal(writer.status.waitingRetry, false);
  assert.equal(writer.status.failures, 0);
  assert.ok(logs.some((line) => line.includes("recovered after 7 consecutive failure(s)")));
  assert.equal(clock.pending().length, 1, "成功活动态仅剩心跳定时器");
  assert.equal(clock.pending()[0]!.ms, 30_000);
  await writer.dispose();
});

test("W2/AG-1（U6 行为回归）首写 ENOSPC + 排队 B/A + 回退 P：只写最新期望，终态 P，无过期 active", async (t) => {
  const dir = await makeTempDir(t, "w2a-");
  const clock = createFakeScheduler(BASE);
  const logs: string[] = [];
  const attempted: string[] = [];
  const aStarted = deferred();
  const aGate = deferred();
  let aSeen = false;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "epoch-228a", pid: 4242, now: clock.now, heartbeatThrottleMs: 30_000,
    autoRetry: false, log: (m) => logs.push(m), setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => {
      const label = labelOfFile(JSON.parse(await readFile(from, "utf8")) as SwitchGuardFile);
      attempted.push(label);
      if (label === "draining:[]" && !aSeen) {
        aSeen = true;
        aStarted.resolve();
        await aGate.promise;
        throw enospc();
      }
      await fsRename(from, to);
    },
  });
  const P = IDLE;
  const A = guardState({ active: true, phase: "draining", txId: "tx-1", gateBlocked: true, allowedAgentIds: [] });
  const B = guardState({ active: true, phase: "draining", txId: "tx-1", gateBlocked: true, allowedAgentIds: ["s2"] });
  writer.update(P);
  await writer.flush();
  const baseline = await readFile(writer.filePath, "utf8");
  writer.update(A);
  await aStarted.promise;
  writer.update(B);
  writer.update(A);
  aGate.resolve();
  await writer.flush(); // A 首写失败，当前最新期望仍是 A（等待重试）
  assert.equal(writer.status.pending, true);
  assert.equal(writer.status.waitingRetry, true);
  writer.update(P); // 回退到已写态 P
  await writer.flush();
  const finalRaw = await readFile(writer.filePath, "utf8");
  const final = JSON.parse(finalRaw) as SwitchGuardFile;
  assert.equal(final.active, false, "磁盘不得残留过期 active");
  assert.equal(final.phase, "idle");
  assert.deepEqual(final.allowedAgentIds, []);
  assert.equal(finalRaw, baseline, "终态与已确认 P 基线逐字节一致");
  assert.deepEqual(attempted, ["idle", "draining:[]"], "只尝试过 P 与 A；B 从未成为写候选，亦无多余回滚写");
  assert.equal(writer.status.pending, false);
  assert.equal(writer.status.waitingRetry, false);
  assert.equal(logs.filter((line) => line.includes("switch-guard write failed")).length, 1, "仅一条非致命 warn");
  await writer.dispose();
});

test("W2b/W3 回退发生在 A 成功落盘后：A 成为短暂在途窗口，回退 P 写失败保留待写，退避后自动收敛到 P（不残留 A）", async (t) => {
  const dir = await makeTempDir(t, "w2b-");
  const clock = createFakeScheduler(BASE);
  const logs: string[] = [];
  const attempted: string[] = [];
  const aStarted = deferred();
  const aGate = deferred();
  let aSeen = false;
  let armedRollbackFailure = false;
  let idleSeen = 0;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "epoch-p1", pid: 4242, now: clock.now, heartbeatThrottleMs: 30_000, log: (m) => logs.push(m),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => {
      const label = labelOfFile(JSON.parse(await readFile(from, "utf8")) as SwitchGuardFile);
      attempted.push(label);
      if (label === "idle") {
        idleSeen += 1;
        if (idleSeen > 1 && armedRollbackFailure) {
          armedRollbackFailure = false;
          throw enospc();
        }
        await fsRename(from, to);
        return;
      }
      if (label === "draining:[]" && !aSeen) {
        aSeen = true;
        aStarted.resolve();
        await aGate.promise;
        await fsRename(from, to); // A 成功落盘（过期快照覆盖了 P，窗口内可见）
        return;
      }
      await fsRename(from, to);
    },
  });
  const P = IDLE;
  const A = guardState({ active: true, phase: "draining", txId: "tx-p1", gateBlocked: true, allowedAgentIds: [] });
  writer.update(P);
  await writer.flush();
  writer.update(A);
  await aStarted.promise;
  writer.update(P); // 回退在 A 仍在途时到达
  armedRollbackFailure = true;
  aGate.resolve();
  await writer.flush(); // A 成功 → 立即对齐最新 P → P 写失败进入退避
  assert.deepEqual(attempted, ["idle", "draining:[]", "idle"]);
  const mid = await readGuardFile(writer.filePath);
  assert.equal(mid.active, true, "A 成功落盘是当时在途的真实结果；P 尚未成功前磁盘可为 A（已记录的有界窗口）");
  assert.equal(mid.phase, "draining");
  assert.equal(writer.status.pending, true, "P 仍是最新期望且待写");
  assert.equal(writer.status.waitingRetry, true);
  const pendingTimers = clock.pending();
  assert.equal(pendingTimers.length, 1);
  assert.equal(pendingTimers[0]!.ms, 250, "退避重试 250ms 起");
  clock.fireNext();
  await writer.flush();
  const final = await readGuardFile(writer.filePath);
  assert.equal(final.active, false, "恢复后必须收敛到 P，不停留过期 active");
  assert.equal(final.phase, "idle");
  assert.equal(final.gateBlocked, false);
  assert.deepEqual(final.allowedAgentIds, []);
  assert.equal(final.txId, null);
  assert.equal(final.updatedAt, BASE + 250, "updatedAt 取真正发起写尝试的时刻");
  assert.equal(writer.status.pending, false);
  assert.equal(writer.status.waitingRetry, false);
  assert.equal(writer.status.failures, 0);
  assert.deepEqual(attempted, ["idle", "draining:[]", "idle", "idle"], "回退 P 失败后由重试成功，不写任何过期中间态");
  assert.deepEqual(clock.pending(), [], "P 为非活动态，成功后无心跳定时器");
  await writer.dispose();
});

test("W4 写期间期望多次变化：A 在途时 update(B)、update(C)，只续写最新 C；B 永不落盘；updatedAt 取尝试开始时刻", async (t) => {
  const dir = await makeTempDir(t, "w4-inflight-");
  const clock = createFakeScheduler(BASE);
  const labels: string[] = [];
  const updatedAts: number[] = [];
  const aStarted = deferred();
  const aGate = deferred();
  let first = true;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 1, now: clock.now, heartbeatThrottleMs: 30_000, autoRetry: false,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => {
      const doc = JSON.parse(await readFile(from, "utf8")) as SwitchGuardFile;
      labels.push(`${labelOfFile(doc)}@${doc.updatedAt - BASE}`);
      updatedAts.push(doc.updatedAt);
      if (first) {
        first = false;
        aStarted.resolve();
        await aGate.promise;
      }
      await fsRename(from, to);
    },
  });
  const A = guardState({ active: true, phase: "draining", txId: "t", gateBlocked: true });
  const B = guardState({ active: true, phase: "switching", txId: "t", gateBlocked: true });
  const C = guardState({ active: true, phase: "reloading", txId: "t", gateBlocked: true, allowedAgentIds: ["s1"] });
  writer.update(A);
  await aStarted.promise;
  clock.advance(500); // A 已物化 updatedAt=BASE；之后到达的期望若开始写应使用新的当前时刻
  writer.update(B);
  writer.update(C);
  aGate.resolve();
  await writer.flush();
  assert.deepEqual(labels, ["draining:[]@0", "reloading:[\"s1\"]@500"], "B 被 C 覆盖，从未尝试落盘；C 的 updatedAt 为尝试开始时刻 BASE+500");
  assert.deepEqual(updatedAts, [BASE, BASE + 500]);
  const file = await readGuardFile(writer.filePath);
  assert.equal(file.phase, "reloading");
  assert.deepEqual(file.allowedAgentIds, ["s1"]);
  assert.equal(file.updatedAt, BASE + 500);
  assert.equal(writer.status.pending, false);
  await writer.dispose();
});

test("W4 时钟回拨：活动态对齐但 now<writtenAt 按到期处理，心跳不被负差冻结", async (t) => {
  const dir = await makeTempDir(t, "w4-clock-");
  const clock = createFakeScheduler(BASE);
  let writes = 0;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 1, now: clock.now, heartbeatThrottleMs: 30_000, autoRetry: false,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => { writes += 1; await fsRename(from, to); },
  });
  const active = guardState({ active: true, phase: "draining", txId: "t", gateBlocked: true });
  writer.update(active);
  await writer.flush();
  assert.equal(writes, 1);
  clock.setNow(BASE - 1000); // 时钟向后回拨 1s
  writer.update(active);
  await writer.flush();
  assert.equal(writes, 2, "负 elapsed 不得被当作“未到心跳窗口”而冻结重写");
  assert.equal((await readGuardFile(writer.filePath)).updatedAt, BASE - 1000);
  await writer.dispose();
});

test("G4 dispose：等待在途写结束后写 idle 释放态；字段契约、保留 lastSwitch、之后 update 被忽略且幂等", async (t) => {
  const dir = await makeTempDir(t, "g4-");
  const clock = createFakeScheduler(BASE);
  const labels: string[] = [];
  const aStarted = deferred();
  const aGate = deferred();
  let first = true;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 7, now: clock.now, autoRetry: false,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => {
      labels.push(labelOfFile(JSON.parse(await readFile(from, "utf8")) as SwitchGuardFile));
      if (first) {
        first = false;
        aStarted.resolve();
        await aGate.promise;
      }
      await fsRename(from, to);
    },
  });
  writer.update(guardState({ active: true, phase: "recovery", txId: "t", gateBlocked: true, allowedAgentIds: ["s1"], pendingResumeAgentIds: ["s1"] }));
  await aStarted.promise;
  clock.advance(5_000);
  let disposed = false;
  const disposePromise = writer.dispose().then(() => { disposed = true; });
  await Promise.resolve();
  assert.equal(disposed, false, "dispose 必须等待在途写结束，不能并发写释放文档");
  aGate.resolve();
  await disposePromise;
  assert.equal(disposed, true);
  const file = await readGuardFile(writer.filePath);
  assert.deepEqual(file, {
    version: 1, provider: "antigravity", pid: 7, epoch: "e",
    active: false, phase: "idle", gateBlocked: false,
    allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, updatedAt: BASE + 5_000, quotaWaiting: false,
  });
  assert.deepEqual(labels, ["recovery:[\"s1\"]", "idle"], "在途旧写结束后才写释放文档");
  const before = await readFile(writer.filePath, "utf8");
  writer.update(DIRTY_DRAINING);
  writer.recordSuccessfulSwitch("tx-after-dispose", BASE + 9);
  await writer.flush();
  assert.equal(await readFile(writer.filePath, "utf8"), before, "disposed 后 update/record 被忽略，不写盘");
  await writer.dispose(); // 幂等
  assert.equal(await readFile(writer.filePath, "utf8"), before);
  assert.deepEqual(clock.pending(), []);
});

test("W5 dispose 释放写失败：只 warn、不抛、不重试、清除全部定时器；旧代 dispose 遇新代 epoch 放弃覆盖", async (t) => {
  const dir = await makeTempDir(t, "w5-dispose-fail-");
  const clock = createFakeScheduler(BASE);
  const logs: string[] = [];
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e-fail", pid: 1, now: clock.now, autoRetry: true, log: (m) => logs.push(m),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async () => { throw enospc(); },
  });
  writer.update(guardState({ active: true, phase: "draining", txId: "t", gateBlocked: true }));
  await writer.flush();
  assert.equal(clock.pending()[0]!.ms, 250, "普通写失败已排退避");
  await writer.dispose(); // 绝不 reject
  assert.equal(logs.filter((line) => line.includes("switch-guard write failed")).length, 1, "第二、三次失败被现有节流（首条+每10条）抑制");
  assert.deepEqual(clock.pending(), [], "dispose 清退避/心跳，释放写失败也不得再排重试");
  await writer.flush();
  writer.update(guardState({ active: true, phase: "switching", txId: "t2", gateBlocked: true }));
  await writer.flush();
  assert.deepEqual(clock.pending(), [], "disposed 后任何 update 不再排定时器");

  // 跨代所有权：旧 writer 已写过 dirty；新 writer(epoch2) 写新态；旧 dispose 不得把新态覆盖为 idle。
  const dir2 = await makeTempDir(t, "w5-ownership-");
  let now = BASE;
  const oldGen = new SwitchGuardWriter(dir2, { epoch: "epoch-old", pid: 11, now: () => now, autoRetry: false });
  oldGen.update(DIRTY_DRAINING);
  await oldGen.flush();
  const newGen = new SwitchGuardWriter(dir2, { epoch: "epoch-new", pid: 12, now: () => now, autoRetry: false });
  newGen.update(DIRTY_SWITCHING);
  await newGen.flush();
  await oldGen.dispose(); // 看到磁盘 epoch-new → 放弃释放写
  const stillNew = await readGuardFile(join(dir2, "switch-guard.json"));
  assert.equal(stillNew.epoch, "epoch-new");
  assert.equal(stillNew.phase, "switching");
  assert.equal(stillNew.active, true, "旧代 dispose 不得覆盖新一代状态");
  await newGen.dispose();
  assert.equal((await readGuardFile(join(dir2, "switch-guard.json"))).epoch, "epoch-new");
  assert.equal((await readGuardFile(join(dir2, "switch-guard.json"))).phase, "idle");
});

test("W5 flush 语义：在途时等待、完成后 resolve；失败退避期间立即 resolve 不挂起、不 reject", async (t) => {
  const dir = await makeTempDir(t, "w5-flush-");
  const clock = createFakeScheduler(BASE);
  const gate = deferred();
  let first = true;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 1, now: clock.now, autoRetry: true,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => {
      if (first) { first = false; await gate.promise; }
      await fsRename(from, to);
    },
  });
  writer.update(IDLE);
  let flushed = false;
  const pendingFlush = writer.flush().then(() => { flushed = true; });
  await Promise.resolve();
  assert.equal(flushed, false, "在途写未结束，flush 必须等待");
  gate.resolve();
  await pendingFlush;
  assert.equal(flushed, true);
  await writer.dispose();

  // 持续 EACCES 且失败后进入退避：flush 不挂起（保持 GUARD-1(b) 语义）；无 desired 时立即 resolve。
  const dir2 = await makeTempDir(t, "w5-flush-fail-");
  const clock2 = createFakeScheduler(BASE);
  const failing = new SwitchGuardWriter(dir2, {
    epoch: "e2", pid: 1, now: clock2.now, autoRetry: true, log: () => {}, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer,
    renameFn: async () => { throw Object.assign(new Error("synthetic rename denied"), { code: "EACCES" }); },
  });
  await failing.flush();
  failing.update(DIRTY_SWITCHING);
  await failing.flush(); // 首写失败并进入退避：必须 resolve
  assert.equal(failing.status.waitingRetry, true);
  assert.equal(clock2.pending().length, 1);
  await failing.dispose();
});

test("W5 lastSwitch：构造不写空字段；记录后落盘/同 id 幂等不重置 at/后续 update 保留/dispose 保留/重启读回/新 id 覆盖/零账号信息", async (t) => {
  const dir = await makeTempDir(t, "w5-lastswitch-");
  const dir0 = await makeTempDir(t, "w5-lastswitch-nodesired-");
  const noDesired = new SwitchGuardWriter(dir0, { epoch: "epoch-0", pid: 1, now: () => BASE, autoRetry: false });
  noDesired.recordSuccessfulSwitch("ignored-without-desired", BASE + 1);
  await noDesired.flush();
  await assert.rejects(readFile(join(dir0, "switch-guard.json"), "utf8"), { code: "ENOENT" }, "无期望时不单独落盘，保持旧行为");
  noDesired.update(IDLE);
  await noDesired.flush();
  assert.deepEqual((await readGuardFile(join(dir0, "switch-guard.json"))).lastSwitch, { id: "ignored-without-desired", at: BASE + 1 }, "有期望后事实一并写出");
  await noDesired.dispose();

  let now = BASE;
  const writer = new SwitchGuardWriter(dir, { epoch: "epoch-145", pid: 1451, now: () => now, autoRetry: false });
  writer.update(DIRTY_RELOADING);
  await writer.flush();
  let file = await readGuardFile(join(dir, "switch-guard.json"));
  assert.equal(file.lastSwitch, undefined, "没有成功切号时不写空 lastSwitch");
  assert.deepEqual(file.lastSwitch ?? null, null);
  assert.equal(writer.status.pending, false);
  writer.recordSuccessfulSwitch("tx-145-success", BASE + 1234);
  await writer.flush();
  file = await readGuardFile(join(dir, "switch-guard.json"));
  assert.deepEqual(file.lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
  assert.equal(file.version, 1);
  assert.equal(file.provider, "antigravity");
  assert.equal(file.pid, 1451);
  assert.equal(file.epoch, "epoch-145");
  assert.equal(file.active, true);
  assert.equal(file.phase, "reloading");
  assert.equal(file.gateBlocked, true);
  assert.deepEqual(file.allowedAgentIds, ["s1"]);
  assert.equal(file.txId, "tx-1");
  const raw = await readFile(join(dir, "switch-guard.json"), "utf8");
  assert.ok(!raw.includes("@") && !raw.includes("acct-"), "lastSwitch 只含事务编号与时间，不含账号/邮箱");
  // 同一事务回调幂等：不重置原始 at。
  writer.recordSuccessfulSwitch("tx-145-success", BASE + 999999);
  await writer.flush();
  assert.deepEqual((await readGuardFile(join(dir, "switch-guard.json"))).lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
  // 后续普通更新（即使节流窗口内）也带持久字段；ready inactive 落盘为 idle。
  now += 100;
  writer.update(guardState({ txId: "tx-145-success" }));
  await writer.flush();
  file = await readGuardFile(join(dir, "switch-guard.json"));
  assert.deepEqual(file.lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
  assert.equal(file.active, false);
  assert.equal(file.phase, "idle");
  // dispose 写 idle 仍保留。
  now += 100;
  await writer.dispose();
  const idle = await readGuardFile(join(dir, "switch-guard.json"));
  assert.equal(idle.active, false);
  assert.equal(idle.phase, "idle");
  assert.deepEqual(idle.lastSwitch, { id: "tx-145-success", at: BASE + 1234 });

  // 重启：新 writer 读回旧事实，原样保留直到新的真实成功切号覆盖。
  now = BASE + 5000;
  const restarted = new SwitchGuardWriter(dir, { epoch: "epoch-145-new", pid: 1452, now: () => now, autoRetry: false });
  restarted.update(DIRTY_RELOADING);
  await restarted.flush();
  const afterRestart = await readGuardFile(join(dir, "switch-guard.json"));
  assert.deepEqual(afterRestart.lastSwitch, { id: "tx-145-success", at: BASE + 1234 });
  assert.equal(afterRestart.pid, 1452);
  assert.equal(afterRestart.epoch, "epoch-145-new");
  await restarted.dispose();
  assert.deepEqual((await readGuardFile(join(dir, "switch-guard.json"))).lastSwitch, { id: "tx-145-success", at: BASE + 1234 });

  const newer = new SwitchGuardWriter(dir, { epoch: "epoch-145-newer", pid: 1453, now: () => now, autoRetry: false });
  newer.update(DIRTY_RELOADING);
  await newer.flush();
  newer.recordSuccessfulSwitch("tx-145-second", BASE + 8888);
  await newer.flush();
  assert.deepEqual((await readGuardFile(join(dir, "switch-guard.json"))).lastSwitch, { id: "tx-145-second", at: BASE + 8888 });
  await newer.dispose();
  assert.deepEqual((await readGuardFile(join(dir, "switch-guard.json"))).lastSwitch, { id: "tx-145-second", at: BASE + 8888 });
});

test("W5 写失败日志节流与脱敏：首条+每 10 条、脱敏≤200、成功清零记 recovered、再次失败重新从 x1 计数", async (t) => {
  const dir = await makeTempDir(t, "w5-log-");
  const logs: string[] = [];
  let fail = true;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 1, now: () => BASE, autoRetry: false, platform: "linux", log: (m) => logs.push(m),
    renameFn: async (from, to) => {
      if (fail) throw Object.assign(new Error("denied for secret@example.test " + "x".repeat(400)), { code: "EACCES" });
      await fsRename(from, to);
    },
  });
  const state = guardState({ active: true, phase: "reloading", txId: "t", gateBlocked: true, allowedAgentIds: ["s1"] });
  for (let i = 0; i < 12; i++) {
    writer.update(state);
    await writer.flush();
  }
  const failedLogs = logs.filter((line) => line.includes("switch-guard write failed (non-fatal)"));
  assert.equal(writer.status.failures, 12);
  assert.equal(failedLogs.length, 2, "12 次连续失败只在第 1、10 次输出日志");
  assert.match(failedLogs[0]!, /\(x1\): /);
  assert.match(failedLogs[1]!, /\(x10\): /);
  assert.ok(!logs.some((line) => line.includes("secret@example.test")), "日志脱敏邮箱");
  for (const line of failedLogs) {
    const payload = line.slice(line.indexOf("): ") + 3);
    assert.ok(payload.length <= 200, `先脱敏后限长 ≤200，实际 ${payload.length}`);
  }
  fail = false;
  writer.update(state);
  await writer.flush();
  assert.equal(writer.status.failures, 0);
  assert.ok(logs.some((line) => line.includes("switch-guard write recovered after 12 consecutive failure(s)")));
  fail = true;
  writer.update(DIRTY_DRAINING); // 状态变化立即写，失败重新从 x1 计数
  await writer.flush();
  assert.equal(logs.filter((line) => line.includes("switch-guard write failed (non-fatal)")).length, 3);
  assert.match(logs.at(-1)!, /\(x1\): /);
  await writer.dispose();
});

test("W5 lastSwitch 更新遇写失败保留待写并自动/更新驱动重试，成功后含新事实；非成功来源无法写入", async (t) => {
  const dir = await makeTempDir(t, "w5-lastswitch-retry-");
  const clock = createFakeScheduler(BASE);
  let fail = false;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "e", pid: 1, now: clock.now, autoRetry: true, log: () => {}, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    renameFn: async (from, to) => {
      if (fail) throw enospc();
      await fsRename(from, to);
    },
  });
  writer.update(guardState({ txId: "tx-a" }));
  await writer.flush();
  const before = await readGuardFile(writer.filePath);
  assert.equal(before.lastSwitch, undefined);
  fail = true;
  writer.recordSuccessfulSwitch("tx-b", BASE + 55);
  await writer.flush(); // 失败：confirmed 仍为无事实的旧文档，desired 保留新事实待写
  assert.equal(writer.status.pending, true);
  const during = await readGuardFile(writer.filePath);
  assert.equal(during.lastSwitch, undefined, "写失败不得假装事实已持久：磁盘仍旧文档");
  fail = false;
  clock.fireNext();
  await writer.flush();
  const after = await readGuardFile(writer.filePath);
  assert.deepEqual(after.lastSwitch, { id: "tx-b", at: BASE + 55 });
  assert.equal(writer.status.pending, false);
  // 非法输入被拒绝且不改变事实。
  writer.recordSuccessfulSwitch("", BASE + 1);
  writer.recordSuccessfulSwitch("tx-c", Number.NaN);
  await writer.flush();
  assert.deepEqual((await readGuardFile(writer.filePath)).lastSwitch, { id: "tx-b", at: BASE + 55 });
  await writer.dispose();
});
