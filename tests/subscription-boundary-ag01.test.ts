// 派单 143-A AG01（audit-142-z1 必修，上轮 559b96b 引入）：
// statusUpdates 是订阅，不能用 async 包装。旧 handleSanitized 把同步处理器塞进
// wrapPluginHandler(async)，宿主 0.22.2 subscription-handlers.js 收到 Promise 后：
// 同步发 result/ack → 微任务解析 undefined → close(subscriptionId) 立即 abort，
// pushLoop 见 aborted 直接 return，实时快照 0 送达。
// 本文件按真实 0.22.2 PluginSubscriptionHandlers 生命周期执行（替身见 host-doubles/）。
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createStatusUpdatesHandler } from "../index.server.ts";
import { getSnapshot, statusUpdates, type Snapshot } from "../shared/contracts.ts";
import {
  RPC_BOUNDARY_MARKER,
  wrapPluginContractHandler,
  wrapPluginHandler,
  wrapPluginSubscription,
} from "../server/rpc-boundary.ts";
import { PluginSubscriptionHandlers0222, type SubscriptionChannelMessage } from "./host-doubles/plugin-subscription-handlers-0222.ts";

const PROBE_USER = "leakprobe143a";
const PROBE_PATH = `C:\\Users\\${PROBE_USER}\\private\\state.json`;
const SYNTHETIC_SECRET = "syntheticSecret143a0123456789abcdef";

function makeSnapshot(n: number): Snapshot {
  return {
    epoch: "ag01-test-epoch",
    revision: n,
    activeEmail: "active@example.test",
    targetEmail: null,
    phase: "idle",
    message: `snapshot #${n}`,
    accounts: [],
    sessions: [],
    operationId: null,
    ready: true,
    runtimeManaged: true,
  } as Snapshot;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(5);
  }
}

class RecordingChannel {
  sent: SubscriptionChannelMessage[] = [];
  send(message: SubscriptionChannelMessage): void {
    this.sent.push(message);
  }
  async sendAndWait(message: SubscriptionChannelMessage): Promise<void> {
    this.sent.push(message);
  }
}

function statusFixture(t: TestContext, options: {
  keepAlivePushMs?: number;
  buildSnapshot?: (state: { current: Snapshot }) => Promise<Snapshot>;
} = {}) {
  const channel = new RecordingChannel();
  const host = new PluginSubscriptionHandlers0222(channel);
  const pushSubscribers = new Set<() => void>();
  const failures: Array<{ where: string; message: string }> = [];
  const state = { current: makeSnapshot(1), disposed: false };
  const raw = createStatusUpdatesHandler({
    buildSnapshot: options.buildSnapshot ? (() => options.buildSnapshot!(state)) : (async () => state.current),
    pushSubscribers,
    isDisposed: () => state.disposed,
    logFailure: (where, error) => failures.push({ where, message: error instanceof Error ? error.message : String(error) }),
    keepAlivePushMs: options.keepAlivePushMs ?? 25,
  });
  const wrapped = wrapPluginContractHandler(statusUpdates, raw);
  host.register(statusUpdates, wrapped);
  t.after(async () => {
    state.disposed = true;
    await host.releaseAll();
  });
  const start = (subscriptionId = "sub-1", input: Record<string, unknown> = {}) => {
    host.start({ requestId: `req-${subscriptionId}`, subscriptionId, method: statusUpdates.name, input }, {});
  };
  const trigger = () => {
    for (const fn of [...pushSubscribers]) fn();
  };
  const events = (subscriptionId?: string): Snapshot[] => channel.sent
    .filter((m) => m.type === "subscription.event" && (!subscriptionId || m.subscriptionId === subscriptionId))
    .map((m) => m.event as Snapshot);
  const types = () => channel.sent.map((m) => m.type);
  return { channel, host, pushSubscribers, failures, state, raw, wrapped, start, trigger, events, types };
}

test("AG01: statusUpdates 经真实 0.22.2 生命周期持续送达快照，释放后停止推送", async (t) => {
  const h = statusFixture(t);
  h.start();
  // 真实宿主对同步处理器立即发 result；旧代码的 Promise 会在紧随其后的微任务触发 subscription.closed。
  assert.deepEqual(h.types(), ["result"], "同步处理器注册后只发 result，不得被 async 包装延迟或判为无效订阅");
  assert.equal((h.wrapped as unknown as Record<symbol, boolean>)[RPC_BOUNDARY_MARKER], true);
  assert.equal(h.host.active.has("sub-1"), true, "同步返回 undefined 的订阅必须留在 active（直到 release）");

  await waitFor(() => h.events().length >= 1, "initial snapshot");
  assert.equal(h.events()[0]!.message, "snapshot #1");

  // 显式触发（force）必须送达变化快照，即使内容签名未变也照常推送。
  h.state.current = makeSnapshot(2);
  h.trigger();
  await waitFor(() => h.events().some((e) => e.message === "snapshot #2"), "explicit trigger push");

  // 不触发时靠 keep-alive 定时器（注入 25ms）：内容签名变化才推送。
  h.state.current = makeSnapshot(3);
  await waitFor(() => h.events().some((e) => e.message === "snapshot #3"), "keep-alive push after content change");
  const settledCount = h.events().length;
  await sleep(90);
  assert.equal(h.events().length, settledCount, "内容签名不变时 keep-alive 不重复推送");
  assert.equal(h.failures.length, 0, `推流不应出现失败：${JSON.stringify(h.failures)}`);

  // 取消订阅（宿主 release）：abort → 清理定时器/订阅者，之后既无显式触发也无 keep-alive 推送。
  h.host.release("sub-1");
  assert.equal(h.host.active.has("sub-1"), false);
  assert.equal(h.pushSubscribers.size, 0, "释放后订阅者集合必须清空");
  h.state.current = makeSnapshot(4);
  h.trigger();
  await sleep(120);
  assert.equal(h.events().length, settledCount, "释放后不得再有任何快照推送");
  assert.equal(h.channel.sent.filter((m) => m.type === "subscription.closed").length, 0, "正常订阅不得出现 subscription.closed");
  await h.host.releaseAll();
  assert.equal(h.host.pendingSetups.size, 0);
  assert.equal(h.host.pendingCleanups.size, 0);
});

test("AG01: 同步包装原样保留返回值与清理函数，真实宿主释放时调用清理", async (t) => {
  let cleanupCalls = 0;
  const cleanup = () => { cleanupCalls += 1; };
  const raw = () => cleanup;
  const wrapped = wrapPluginSubscription(raw);
  assert.equal((wrapped as unknown as Record<symbol, boolean>)[RPC_BOUNDARY_MARKER], true);
  assert.equal(wrapped(), cleanup, "清理函数必须原样返回（同一引用），不得被 Promise 吞掉");
  assert.equal(wrapped() instanceof Promise, false);
  const undefinedWrapped = wrapPluginSubscription(() => undefined);
  assert.equal(undefinedWrapped(), undefined, "undefined 返回值同步原样返回");

  const channel = new RecordingChannel();
  const host = new PluginSubscriptionHandlers0222(channel);
  let observedSignal: AbortSignal | undefined;
  const contractWrapped = wrapPluginContractHandler(statusUpdates, (input: any, context: any) => {
    observedSignal = context.signal;
    return raw();
  });
  host.register(statusUpdates, contractWrapped);
  t.after(async () => { await host.releaseAll(); });
  host.start({ requestId: "req-cleanup", subscriptionId: "sub-cleanup", method: statusUpdates.name, input: {} }, {});
  assert.deepEqual(channel.sent.map((m) => m.type), ["result"]);
  assert.equal(host.active.get("sub-cleanup")?.cleanup, cleanup, "宿主必须采纳同步返回的清理函数");
  assert.equal(cleanupCalls, 0);
  host.release("sub-cleanup");
  assert.equal(cleanupCalls, 1);
  assert.equal(observedSignal?.aborted, true);
  host.release("sub-cleanup");
  await host.releaseAll();
  assert.equal(cleanupCalls, 1, "重复 release 不得重复调用清理");
});

test("AG01: 订阅处理器同步抛错仍脱敏并按真实宿主 catch 发 error、释放 active，不留未处理拒绝", async (t) => {
  const original = Object.assign(
    new Error(`EACCES: permission denied, open '${PROBE_PATH}' token=${SYNTHETIC_SECRET}`),
    { code: "EACCES" },
  );
  const wrapped = wrapPluginSubscription((_input: any, _context: any) => { throw original; });
  const directContext = { signal: new AbortController().signal, push: async () => {} };
  assert.throws(() => wrapped({}, directContext), (error: any) => {
    assert.ok(error instanceof Error, "必须是同步抛出的 Error");
    assert.equal((error as NodeJS.ErrnoException).code, "EACCES", "错误码保留");
    assert.match(error.message, /EACCES/, "错误类别可读");
    assert.ok(!error.message.includes(PROBE_USER), `主目录用户名泄漏: ${error.message}`);
    assert.ok(!error.message.includes(SYNTHETIC_SECRET), `凭据泄漏: ${error.message}`);
    return true;
  });

  const channel = new RecordingChannel();
  const host = new PluginSubscriptionHandlers0222(channel);
  host.register(statusUpdates, wrapPluginContractHandler(statusUpdates, (_input: any, _context: any) => { throw original; }));
  t.after(async () => { await host.releaseAll(); });
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  try {
    host.start({ requestId: "req-throw", subscriptionId: "sub-throw", method: statusUpdates.name, input: {} }, {});
    await sleep(30);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.equal(unhandled, 0, "同步抛错不得变成未处理 Promise 拒绝");
  assert.equal(channel.sent.length, 1, `宿主同步 catch 应只发一条 error: ${JSON.stringify(channel.sent)}`);
  const message = channel.sent[0]!;
  assert.equal(message.type, "error");
  assert.equal(message.requestId, "req-throw");
  assert.equal(typeof message.error, "string");
  assert.ok(!message.error.includes(PROBE_USER), `宿主 error 文本泄漏用户名: ${message.error}`);
  assert.ok(!message.error.includes(SYNTHETIC_SECRET), `宿主 error 文本泄漏凭据: ${message.error}`);
  assert.match(message.error, /EACCES/);
  assert.equal(host.active.size, 0, "同步抛错后 active 必须释放");
  assert.equal(host.pendingSetups.size, 0);
  assert.match(original.message, new RegExp(PROBE_USER), "原始错误对象不得被改写（store 保留真相）");
});

test("AG01: 取消类错误同步原样透传；RPC 包装保持异步与拒绝脱敏", async () => {
  const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  let caught: unknown;
  try {
    wrapPluginSubscription((_input: any, _context: any) => { throw abort; })({}, { signal: new AbortController().signal, push: async () => {} });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught, abort, "取消类错误必须保留对象身份同步透传");

  const original = Object.assign(new Error(`EACCES: permission denied, open '${PROBE_PATH}'`), { code: "EACCES" });
  const rpc = wrapPluginContractHandler(getSnapshot, async (_input: any, _context: any) => { throw original; });
  const pending = rpc({}, {});
  assert.equal(typeof (pending as any)?.then, "function", "RPC 契约仍走 async 包装并返回 Promise");
  await assert.rejects(pending as Promise<unknown>, (error: any) => {
    assert.equal(error.code, "EACCES");
    assert.match(error.message, /EACCES/);
    assert.ok(!error.message.includes(PROBE_USER));
    return true;
  });
  assert.match(original.message, new RegExp(PROBE_USER), "RPC 脱敏不得改写原错误对象");
  const direct = wrapPluginHandler(async (_input: any, _context: any) => "ok");
  assert.equal(await direct({}, {}), "ok");
});

test("AG01: 快照构建抛错不误关订阅，失败经日志出口后继续送达恢复快照", async (t) => {
  let fail = true;
  const h = statusFixture(t, {
    keepAlivePushMs: 25,
    buildSnapshot: async (state) => {
      if (fail) throw Object.assign(new Error(`EACCES: permission denied, open '${PROBE_PATH}'`), { code: "EACCES" });
      return state.current;
    },
  });
  h.start();
  await waitFor(() => h.failures.length >= 1, "push failure routed to logFailure");
  assert.equal(h.failures[0]!.where, "status push failed");
  assert.equal(h.host.active.has("sub-1"), true, "快照构建失败不得关闭订阅");
  assert.equal(h.types().includes("subscription.closed"), false);
  assert.equal(h.events().length, 0);
  fail = false;
  h.state.current = makeSnapshot(5);
  await waitFor(() => h.events().some((e) => e.message === "snapshot #5"), "recovered keep-alive snapshot");
  h.host.release("sub-1");
  assert.equal(h.pushSubscribers.size, 0);
});

test("AG01: 释放后重新订阅从新首帧开始，旧订阅零串扰零重复推送", async (t) => {
  const h = statusFixture(t);
  h.start("sub-A");
  await waitFor(() => h.events("sub-A").some((e) => e.message === "snapshot #1"), "sub-A first snapshot");
  h.host.release("sub-A");
  const aCount = h.events("sub-A").length;
  h.state.current = makeSnapshot(10);
  h.trigger();
  await sleep(60);
  assert.equal(h.events("sub-A").length, aCount, "已释放的 sub-A 不得再收到推送");

  h.start("sub-B");
  await waitFor(() => h.events("sub-B").some((e) => e.message === "snapshot #10"), "sub-B first snapshot");
  h.state.current = makeSnapshot(11);
  h.trigger();
  await waitFor(() => h.events("sub-B").some((e) => e.message === "snapshot #11"), "sub-B triggered snapshot");
  await sleep(70);
  assert.equal(h.events("sub-A").length, aCount, "新订阅活动期间旧订阅仍零事件");
  assert.deepEqual(
    h.events("sub-B").map((e) => e.message),
    ["snapshot #10", "snapshot #11"],
    "新订阅只收到自己的首帧与显式触发快照，同签名 keep-alive 不重复",
  );
  h.host.release("sub-B");
  assert.equal(h.pushSubscribers.size, 0);
});

test("AG01: in-flight 构建期间的连续触发合并为一次排队并送达最终状态（单飞不并发推送）", async (t) => {
  const channel = new RecordingChannel();
  const host = new PluginSubscriptionHandlers0222(channel);
  const pushSubscribers = new Set<() => void>();
  const state = { current: makeSnapshot(1) };
  let buildCalls = 0;
  let releaseFirstBuild: (() => void) | undefined;
  const firstBuildGate = new Promise<void>((resolve) => { releaseFirstBuild = resolve; });
  let concurrentBuilds = 0;
  let maxConcurrentBuilds = 0;
  const raw = createStatusUpdatesHandler({
    buildSnapshot: async () => {
      buildCalls += 1;
      concurrentBuilds += 1;
      maxConcurrentBuilds = Math.max(maxConcurrentBuilds, concurrentBuilds);
      try {
        const captured = state.current;
        if (buildCalls === 1) await firstBuildGate;
        return captured;
      } finally {
        concurrentBuilds -= 1;
      }
    },
    pushSubscribers,
    isDisposed: () => false,
    logFailure: () => {},
    keepAlivePushMs: 60_000,
  });
  host.register(statusUpdates, wrapPluginContractHandler(statusUpdates, raw));
  t.after(async () => { await host.releaseAll(); });
  host.start({ requestId: "req-coalesce", subscriptionId: "sub-coalesce", method: statusUpdates.name, input: {} }, {});
  await waitFor(() => buildCalls === 1, "first build started");
  // 构建挂起期间连续触发两次：只置 queued，不并发启动第二个 build/push。
  state.current = makeSnapshot(2);
  for (const fn of [...pushSubscribers]) fn();
  state.current = makeSnapshot(3);
  for (const fn of [...pushSubscribers]) fn();
  assert.equal(buildCalls, 1, "in-flight 期间触发不得并发启动第二个构建");
  releaseFirstBuild!();
  await waitFor(() => channel.sent.filter((m) => m.type === "subscription.event").length >= 2, "coalesced final snapshot");
  assert.equal(buildCalls, 2, "连续触发合并为恰好一次排队重跑");
  assert.equal(maxConcurrentBuilds, 1, "单飞：任意时刻最多一个 pushLoop 构建在飞");
  const messages = channel.sent.filter((m) => m.type === "subscription.event").map((m) => m.event.message);
  assert.deepEqual(messages, ["snapshot #1", "snapshot #3"], "排队期间多次变化只补发最终状态，不丢最新、不发中间态");
  host.release("sub-coalesce");
  assert.equal(pushSubscribers.size, 0);
});
