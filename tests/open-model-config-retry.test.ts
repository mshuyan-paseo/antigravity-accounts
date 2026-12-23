// A1-A4 进程级 + 单元级测试：初始 SESSION_OPEN 降级（configOptions 缺 model）的透明
// 换新子进程重试、recoveryConfig 补丁升级、有界日志诊断与严格脱敏、清洁生命周期。
// 覆盖派单说明书的全部 9 个场景，另补充 reopen 期间子进程退出、私有 initialize 超时、
// 前置通知重放三条 A4 路径。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RuntimeBroker, type OpenRetryEvent } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const fakeOpenRetry = join(testDir, "runtime-fake-open-retry.mjs");
const fakeLegacy = join(testDir, "runtime-fake-acp.mjs");
// 含邮箱与两类令牌的失败原因：用于断言严格脱敏（<email>/<redacted>）与零泄漏。
const TLS_FAILURE =
  'failed to get model config: Get "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": net/http: TLS handshake timeout (account leak@example.test token ya29.SECRET-TOKEN-123 Bearer abc.def.ghi)';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(20);
  }
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// 契约依据（runtime/agy-bridge.mjs terminateChild）：先立即 proc.kill()，最多 2000ms 后若仍无退出
// 结果再发 SIGKILL 兜底；close/退出事件与 OS 回收是异步的，桥接并不承诺“新进程就绪时旧进程已同步消失”。
// 因此进程表可见性用有界等待：2s SIGKILL 兜底 + 1s 回收余量，超时仍是硬失败（真实孤儿会抓到）。
const PROCESS_EXIT_WAIT_MS = 3_000;
async function waitForPidExit(pid: number, message: string): Promise<void> {
  const deadline = Date.now() + PROCESS_EXIT_WAIT_MS;
  while (pidExists(pid)) {
    if (Date.now() >= deadline) {
      assert.fail(`${message}：PID ${pid} 在 ${PROCESS_EXIT_WAIT_MS}ms 内仍存活（桥接契约：立即终止 + 2000ms SIGKILL 兜底 + 1000ms 回收余量）`);
    }
    await sleep(25);
  }
}

function hasModel(options: unknown): boolean {
  return Array.isArray(options) && options.some(
    (opt) => opt && typeof opt === "object" && (opt as Record<string, unknown>).category === "model" &&
      Array.isArray((opt as Record<string, unknown>).options) && ((opt as Record<string, unknown>).options as unknown[]).length > 0,
  );
}

async function setup(
  t: TestContext,
  extraEnv: Record<string, string> = {},
  fake: string = fakeOpenRetry,
  options: { virtualClockStart?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "open-model-retry-"));
  const openRetryEvents: OpenRetryEvent[] = [];
  const broker = new RuntimeBroker(dir, { onOpenRetryEvent: (ev) => openRetryEvents.push(ev) });
  await broker.start();
  const bridgeScript = await ensureStableBridgeFile(dir);
  // 派单 152-A 前置：仅显式请求时给 bridge 及其 fake 子进程注入测试虚拟时钟（未请求零改动）。
  let clockEnv: Record<string, string> = {};
  if (options.virtualClockStart !== undefined) {
    const clockFile = join(dir, ".test-virtual-clock");
    await writeFile(clockFile, String(options.virtualClockStart));
    const preload = pathToFileURL(join(testDir, "helpers", "virtual-clock-preload.mjs")).href;
    clockEnv = {
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(" "),
      AGY_TEST_CLOCK_FILE: clockFile,
    };
  }
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fake, "acp"], {
    env: {
      ...process.env,
      ...clockEnv,
      AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-1",
      TEST_RUNTIME_EMAIL: "first@example.test",
      AGY_OPEN_RETRY_BACKOFF_MS: "30,40",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames: Array<Record<string, any>> = [];
  const stderr: string[] = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => { try { frames.push(JSON.parse(line)); } catch { /* non-JSON */ } });
  const rlErr = createInterface({ input: bridge.stderr! });
  rlErr.on("line", (line) => stderr.push(line));
  const send = (msg: Record<string, unknown>) => bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: number | string, timeoutMs = 10_000) => {
    await waitFor(() => frames.some((f) => f.id === id && (f.result !== undefined || f.error !== undefined)), timeoutMs);
    return frames.find((f) => f.id === id && (f.result !== undefined || f.error !== undefined))!;
  };
  const logs = async () => (await readdir(join(dir, "agy-runtime-logs")).catch(() => [] as string[]));
  const attemptCount = async () => Number(await readFile(join(dir, ".test-open-attempt-counter"), "utf8").catch(() => "0"));
  const snapshot = () => broker.snapshot().find((b) => b.agentId === "agent-1");
  const childPid = async () => {
    await waitFor(() => snapshot()?.childPid != null);
    return snapshot()!.childPid!;
  };
  t.after(async () => {
    rl.close();
    rlErr.close();
    if (bridge.exitCode === null) {
      bridge.kill();
      await waitFor(() => bridge.exitCode !== null, 3_000).catch(() => undefined);
    }
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, broker, bridge, frames, stderr, send, waitFrame, openRetryEvents, logs, attemptCount, snapshot, childPid };
}

test("A4 场景1: 降级 session/new 透明换新子进程重试，第2次/第3次恢复健康响应，旧子进程退出且日志清理，事件零泄漏", async (t) => {
  for (const degrade of ["1", "2"]) {
    const h = await setup(t, { TEST_OPEN_DEGRADE_ATTEMPTS: degrade, TEST_OPEN_FAIL_LOG: TLS_FAILURE });
    h.send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await h.waitFrame(1);
    const firstPid = await h.childPid();
    h.send({ id: 2, method: "session/new", params: {} });
    const res = await h.waitFrame(2);
    assert.equal(res.id, 2, "原始外层 id 结算");
    assert.ok(res.result, "健康响应而非错误");
    assert.ok(hasModel(res.result.configOptions), "model configOption 存在");
    const expectedAttempt = Number(degrade) + 1;
    await waitFor(() => h.openRetryEvents.some((e) => e.event === "recovered"));
    const retries = h.openRetryEvents.filter((e) => e.event === "retry");
    assert.equal(retries.length, Number(degrade));
    assert.equal(retries[0]!.attempt, 1);
    assert.equal(retries[0]!.maxAttempts, 3);
    assert.equal(retries[0]!.backoffMs, 30);
    assert.equal(retries[0]!.method, "session/new");
    const recovered = h.openRetryEvents.find((e) => e.event === "recovered")!;
    assert.equal(recovered.attempt, expectedAttempt);
    assert.equal(recovered.method, "session/new");
    // 严格脱敏：reason 含 TLS 原因与占位符，不含邮箱/令牌原文。
    assert.ok(retries[0]!.reason!.includes("TLS handshake timeout"));
    assert.ok(retries[0]!.reason!.includes("<email>"));
    assert.ok(retries[0]!.reason!.includes("<redacted>"));
    assert.ok(retries[0]!.reason!.length <= 180);
    const serialized = JSON.stringify(h.openRetryEvents) + "\n" + h.stderr.join("\n");
    assert.ok(!serialized.includes("leak@example.test"), "事件/日志零邮箱泄漏");
    assert.ok(!serialized.includes("ya29.SECRET"), "事件/日志零 OAuth 令牌泄漏");
    assert.ok(!serialized.includes("abc.def.ghi"), "事件/日志零 Bearer 泄漏");
    // 私有 id 从未暴露给 Paseo。
    assert.equal(h.frames.some((f) => typeof f.id === "string" && (f.id.startsWith("or-init:") || f.id.startsWith("or-open:"))), false);
    // 旧子进程已退出，旧日志已清理，仅剩当前子进程日志。
    await waitFor(() => { const s = h.snapshot(); return s != null && s.childPid != null && s.childPid !== firstPid; });
    const newPid = h.snapshot()!.childPid!;
    await waitForPidExit(firstPid, "旧 agy 子进程已退出");
    await waitFor(async () => (await h.logs()).length === 1);
    const remaining = await h.logs();
    assert.ok(remaining[0]!.startsWith(`${h.bridge.pid}-`), "剩余日志属于当前 bridge");
    await waitFor(() => h.snapshot()?.ready === true);
    assert.ok(newPid > 0);
  }
});

test("A4 场景2: 失败尝试的 session/load 回放更新被丢弃，仅成功尝试的回放按序先于响应到达（无重复）", async (t) => {
  const h = await setup(t, { TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  const replay = [
    { method: "session/update", params: { sessionId: "native-load-1", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "历史用户消息" } } } },
    { method: "session/update", params: { sessionId: "native-load-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "历史回复A" } } } },
    { method: "session/update", params: { sessionId: "native-load-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "历史回复B" } } } },
  ];
  h.send({ id: 2, method: "session/load", params: { sessionId: "native-load-1", testReplayFrames: replay } });
  const res = await h.waitFrame(2);
  assert.ok(hasModel(res.result?.configOptions));
  const updates = h.frames.filter((f) => f.method === "session/update" && f.params?.sessionId === "native-load-1");
  assert.deepEqual(updates.map((f) => f.params.update.content?.text), ["历史用户消息", "历史回复A", "历史回复B"], "每条回放恰好一次且按序");
  const resIndex = h.frames.indexOf(res);
  assert.ok(updates.every((u) => h.frames.indexOf(u) < resIndex), "回放全部先于 session/load 响应");
  await waitFor(() => h.openRetryEvents.some((e) => e.event === "recovered"));
});

test("A1/A4 场景3: 非空但缺 model 的 [mode] load 响应由回放 config_option_update 立即补丁，无需 respawn（初始与非初始）", async (t) => {
  const h = await setup(t, { TEST_OPEN_RECOVERY_UPDATE: "true" });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  const firstPid = await h.childPid();
  h.send({ id: 2, method: "session/load", params: { sessionId: "native-load-1" } });
  const res = await h.waitFrame(2);
  assert.ok(res.result, "补丁后按健康响应结算");
  assert.equal(res.result.configOptions.length, 2);
  assert.ok(hasModel(res.result.configOptions));
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 0, "无重试");
  assert.equal(await h.attemptCount(), 1, "仅一个子进程");
  assert.equal(h.snapshot()?.childPid, firstPid, "子进程未更换");
  // 非初始 load（sessions.size > 0）走通用补丁路径，同样立即补齐。
  h.send({ id: 3, method: "session/load", params: { sessionId: "native-load-1" } });
  const res2 = await h.waitFrame(3);
  assert.ok(hasModel(res2.result?.configOptions));
  assert.equal(await h.attemptCount(), 1);
  assert.equal(h.openRetryEvents.length, 0);
});

test("A2/A4 场景4: 确定性鉴权失败不重试（仅1个子进程），立即返回脱敏的清晰 JSON-RPC 错误", async (t) => {
  const h = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "5",
    TEST_OPEN_NO_AUTH: "true",
    TEST_OPEN_FAIL_LOG: "failed to get model config: You are not logged into Antigravity",
  });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  const firstPid = await h.childPid();
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2);
  assert.equal(res.error?.code, -32000);
  assert.ok(res.error.message.includes("登录无效或已过期"));
  assert.ok(res.error.message.includes("not logged into Antigravity"));
  assert.equal(await h.attemptCount(), 1, "恰好一个子进程，无重试");
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 0);
  const failed = h.openRetryEvents.find((e) => e.event === "failed")!;
  assert.equal(failed.retryable, false);
  assert.equal(failed.attempt, 1);
  assert.equal(failed.maxAttempts, 3);
  assert.equal(h.snapshot()?.childPid, firstPid, "不杀共享子进程");
});

test("A4 场景5: 重试耗尽/预算超限以清晰脱敏错误结算，附尝试次数", async (t) => {
  // a) 重试耗尽：默认 maxRetries=2 → 共 3 次尝试。
  const h = await setup(t, { TEST_OPEN_DEGRADE_ATTEMPTS: "9", TEST_OPEN_FAIL_LOG: TLS_FAILURE });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2);
  assert.equal(res.error?.code, -32000);
  assert.ok(res.error.message.includes("已尝试 3 次"));
  assert.ok(res.error.message.includes("请检查网络或代理节点后重试"));
  assert.ok(res.error.message.includes("<email>"));
  assert.ok(res.error.message.includes("<redacted>"));
  assert.ok(!res.error.message.includes("leak@example.test"));
  assert.ok(!res.error.message.includes("ya29.SECRET"));
  assert.equal(await h.attemptCount(), 3);
  const failed = h.openRetryEvents.find((e) => e.event === "failed")!;
  assert.equal(failed.attempt, 3);
  assert.equal(failed.maxAttempts, 3);
  assert.equal(failed.retryable, true);
  assert.ok(typeof failed.elapsedMs === "number" && failed.elapsedMs >= 0);

  // b) 预算超限（派单 152-A 前置去抖动）：原夹具依赖真实墙钟与真实子进程冷启动耗时——
  //    budget=1000ms、open 延迟 400ms，在全套并行/E 盘机械盘负载下第 2 个子进程可能尚未跑到
  //    fake 顶层计数写入就被预算钳制的 initTimer/openTimer 结算，出现“bridge 已计 2 次、fake
  //    计数文件仍为 1”的测试假红。这里改用测试专用可控虚拟时钟（tests/helpers/virtual-clock-preload.mjs，
  //    仅 AGY_TEST_CLOCK_FILE 存在时生效）：budget 取环境钳制上限 55000ms，退避真实 30ms 仅用于
  //    驱动桥接定时器，fake 在第 2 次尝试已启动/完成计数并收到私有 open 后、响应降级前显式把
  //    共享虚拟时钟推进到 startedAt+budget，桥接据此看到剩余预算恰为 0 → 不足 backoff+minAttemptMs
  //    快失败，不再拉起第 3 次。预算判定不再依赖真实墙钟或进程启动快慢；断言全部保留。
  const virtualStart = 2_000_000;
  const virtualBudget = 55_000;
  const h2 = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "9", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    AGY_OPEN_RETRY_BUDGET_MS: String(virtualBudget), AGY_OPEN_RETRY_BACKOFF_MS: "30",
    TEST_OPEN_DELAY_MS: "50", TEST_OPEN_DELAY_ATTEMPT: "2",
    TEST_ADVANCE_CLOCK_ON_OPEN_ATTEMPT: "2", TEST_ADVANCE_CLOCK_TO: String(virtualStart + virtualBudget),
  }, fakeOpenRetry, { virtualClockStart: virtualStart });
  h2.send({ id: 1, method: "initialize", params: {} });
  await h2.waitFrame(1);
  h2.send({ id: 2, method: "session/new", params: {} });
  const res2 = await h2.waitFrame(2, 12_000);
  assert.equal(res2.error?.code, -32000);
  assert.ok(res2.error.message.includes("已尝试 2 次"), "预算在第2次尝试后耗尽");
  assert.equal(await h2.attemptCount(), 2);
});

test("A4 场景5c（154-C）: 退避中预算耗尽只计已实际拉起的子进程；正常重试仍报实际尝试次数", async (t) => {
  // a) 退避期间预算耗尽：虚拟时钟只在初始（第 1 次）尝试已降级、退避定时器已挂起后推进到预算终点。
  //    定时器醒来 rem<=0，不调用 spawnAgyChild、不拉起第 2 个子进程，因此结算只能是“已尝试 1 次”。
  const virtualStart = 3_000_000;
  const virtualBudget = 10_000;
  const h = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "9", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    AGY_OPEN_RETRY_BUDGET_MS: String(virtualBudget), AGY_OPEN_RETRY_BACKOFF_MS: "3000",
  }, fakeOpenRetry, { virtualClockStart: virtualStart });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  await waitFor(() => h.openRetryEvents.some((e) => e.event === "retry"), 5_000);
  const retry = h.openRetryEvents.find((e) => e.event === "retry")!;
  assert.equal(retry.attempt, 1, "首个降级尝试之后才安排重试");
  assert.equal(retry.backoffMs, 3000, "退避时长取第一档配置");
  assert.equal(retry.maxAttempts, 3);
  assert.equal(await h.attemptCount(), 1, "退避期间尚未拉起第二个子进程");
  // 在真实退避窗口内把共享虚拟时钟推进到 startedAt+budget：下一次定时器醒来 rem<=0。
  await writeFile(join(h.dir, ".test-virtual-clock"), String(virtualStart + virtualBudget));
  const res = await h.waitFrame(2, 12_000);
  assert.equal(res.error?.code, -32000);
  assert.ok(res.error.message.includes("已尝试 1 次"), "未拉起新子进程时文案必须是已尝试 1 次");
  assert.ok(!res.error.message.includes("已尝试 2 次"), "不得把未发生的重试计入尝试次数");
  assert.equal(await h.attemptCount(), 1, "只拉起过初始 1 个子进程");
  const failed = h.openRetryEvents.find((e) => e.event === "failed")!;
  assert.equal(failed.attempt, 1, "失败事件同样只记已实际尝试的 1 次");
  assert.equal(failed.maxAttempts, 3);
  assert.equal(failed.retryable, true);
  assert.equal(failed.reason, "open-retry-budget-exhausted");
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 1);

  // b) 正常重试不受影响：maxRetries=1 → 实际拉起第 2 个子进程并再次降级，重试上限耗尽后报“已尝试 2 次”。
  const h2 = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "9", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    AGY_OPEN_RETRY_MAX: "1", AGY_OPEN_RETRY_BACKOFF_MS: "30",
  });
  h2.send({ id: 1, method: "initialize", params: {} });
  await h2.waitFrame(1);
  h2.send({ id: 2, method: "session/new", params: {} });
  const res2 = await h2.waitFrame(2, 12_000);
  assert.equal(res2.error?.code, -32000);
  assert.ok(res2.error.message.includes("已尝试 2 次"), "正常重试仍按实际拉起的 2 次尝试结算");
  assert.equal(await h2.attemptCount(), 2, "初始 1 次 + 正常重试 1 次");
  const failed2 = h2.openRetryEvents.find((e) => e.event === "failed")!;
  assert.equal(failed2.attempt, 2);
  assert.equal(failed2.maxAttempts, 2);
  const retries2 = h2.openRetryEvents.filter((e) => e.event === "retry");
  assert.equal(retries2.length, 1);
  assert.equal(retries2[0]!.attempt, 1);
  assert.equal(retries2[0]!.backoffMs, 30);
  assert.equal(retries2[0]!.maxAttempts, 2);
});

test("A4 场景6a: 退避期间用户取消干净中止——结算 cancelled、终止子进程、清理定时器/日志、不再重试", async (t) => {
  const h = await setup(t, { TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE, AGY_OPEN_RETRY_BACKOFF_MS: "1500" });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  await waitFor(() => h.openRetryEvents.some((e) => e.event === "retry"));
  h.send({ method: "session/cancel", params: { sessionId: "native-new-1" } });
  const res = await h.waitFrame(2, 3_000);
  assert.equal(res.error?.code, -32000);
  assert.ok(res.error.message.includes("已取消"));
  await waitFor(() => h.bridge.exitCode !== null, 5_000);
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 1, "无后续重试");
  assert.equal(h.openRetryEvents.some((e) => e.event === "recovered"), false);
  await waitFor(async () => (await h.logs()).length === 0);
  assert.equal(await h.attemptCount(), 1);
});

test("A4 场景6b: 退避期间 closing 以 BLOCKED_MSG 结算，保持 stdio 交接，无孤儿日志", async (t) => {
  const h = await setup(t, { TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE, AGY_OPEN_RETRY_BACKOFF_MS: "1500" });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  await waitFor(() => h.openRetryEvents.some((e) => e.event === "retry"));
  await h.broker.closeAll(5_000);
  const res = await h.waitFrame(2, 3_000);
  assert.equal(res.error?.code, -32000);
  assert.ok(res.error.message.includes("登录正在切换"));
  assert.equal(h.bridge.exitCode, null, "closing hold 保持 ACP stdio 打开");
  await waitFor(async () => (await h.logs()).length === 0);
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 1);
  h.bridge.stdin!.end();
  await waitFor(() => h.bridge.exitCode === 0);
});

test("A4 场景6c: reopen 期间用户取消终止新子进程并结算 cancelled，日志清理", async (t) => {
  const h = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    AGY_OPEN_RETRY_BACKOFF_MS: "30", TEST_OPEN_DELAY_MS: "1500",
  });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  const firstPid = await h.childPid();
  h.send({ id: 2, method: "session/new", params: {} });
  await waitFor(() => h.openRetryEvents.some((e) => e.event === "retry"));
  await waitFor(() => { const s = h.snapshot(); return s != null && s.childPid != null && s.childPid !== firstPid; });
  const retryPid = h.snapshot()!.childPid!;
  await sleep(250); // backoff 30ms + initialize 往返已完成，open 响应延迟 1500ms → 处于 reopen
  h.send({ method: "session/cancel", params: { sessionId: "native-new-1" } });
  const res = await h.waitFrame(2, 3_000);
  assert.equal(res.error?.code, -32000);
  assert.ok(res.error.message.includes("已取消"));
  await waitFor(() => h.bridge.exitCode !== null, 5_000);
  await waitForPidExit(retryPid, "重试子进程已终止");
  await waitFor(async () => (await h.logs()).length === 0);
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 1);
});

test("A4 场景7: 向后兼容——result 无 configOptions 且日志无失败时原样放行，不重试", async (t) => {
  const h = await setup(t, {}, fakeLegacy);
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/load", params: { sessionId: "native-1" } });
  const res = await h.waitFrame(2);
  assert.deepEqual(res.result, {}, "legacy {} 结果原样透传");
  assert.equal(h.openRetryEvents.length, 0, "零重试事件");
  await waitFor(() => h.snapshot()?.ready === true);
});

test("A4 场景8: 空串 AGY_OPEN_RETRY_BACKOFF_MS 回归默认 [1000,2000]，绝不塌缩为 0", async (t) => {
  const h = await setup(t, { TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE, AGY_OPEN_RETRY_BACKOFF_MS: "" });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  const start = Date.now();
  h.send({ id: 2, method: "session/new", params: {} });
  await waitFor(() => h.openRetryEvents.some((e) => e.event === "retry"));
  const retry = h.openRetryEvents.find((e) => e.event === "retry")!;
  assert.equal(retry.backoffMs, 1_000, "Number('') === 0 不得把默认退避置 0");
  const res = await h.waitFrame(2);
  assert.ok(hasModel(res.result?.configOptions));
  assert.ok(Date.now() - start >= 950, "默认 1s 退避真实等待");
});

test("A3 场景9a: 启动时清理 >10s 的死 PID 孤儿日志，保留新日志与活属主日志", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "open-retry-stale-"));
  const logDir = join(dir, "agy-runtime-logs");
  await mkdir(logDir, { recursive: true });
  // 取一个真实已死亡的 PID（短命子进程退出后复用其 pid 号）。
  const shortLived = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const deadPid = shortLived.pid!;
  await new Promise<void>((resolve) => shortLived.once("exit", () => resolve()));
  const staleName = `${deadPid}-1-stale.log`;
  const freshName = `${deadPid}-2-fresh.log`;
  const liveName = `${process.pid}-9-live.log`;
  await writeFile(join(logDir, staleName), "old");
  await writeFile(join(logDir, freshName), "new");
  await writeFile(join(logDir, liveName), "live");
  const past = new Date(Date.now() - 30_000);
  await utimes(join(logDir, staleName), past, past);
  await utimes(join(logDir, liveName), past, past); // 属主仍存活 → 即使陈旧也不得清理
  const broker = new RuntimeBroker(dir);
  await broker.start();
  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeOpenRetry, "acp"], {
    env: { ...process.env, AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-stale", TEST_RUNTIME_EMAIL: "first@example.test" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames: Array<Record<string, any>> = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => { try { frames.push(JSON.parse(line)); } catch { /* non-JSON */ } });
  try {
    bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    await waitFor(() => frames.some((f) => f.id === 1 && f.result !== undefined));
    await waitFor(async () => !(await readdir(logDir)).includes(staleName));
    const remaining = await readdir(logDir);
    assert.ok(remaining.includes(freshName), "<10s 的死 PID 日志保留");
    assert.ok(remaining.includes(liveName), "活属主日志保留");
    bridge.stdin!.end();
    await waitFor(() => bridge.exitCode !== null, 5_000);
  } finally {
    rl.close();
    if (bridge.exitCode === null) bridge.kill();
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("A3 场景9b: SIGTERM 终止活跃子进程并同步清理活跃日志，bridge 清洁退出 0", { skip: process.platform === "win32" ? "Windows terminates processes unconditionally on external SIGTERM" : false }, async (t) => {
  // Windows 上外部 SIGTERM 会无条件终止进程（handler 无法运行），本用例仅在 POSIX
  // 用真实 OS 信号覆盖清洁退出路径（Linux Cage 实测）。
  const h = await setup(t);
  const pid = await h.childPid();
  await waitFor(async () => (await h.logs()).length >= 1);
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.bridge.kill("SIGTERM");
  await waitFor(() => h.bridge.exitCode !== null, 8_000);
  assert.equal(h.bridge.exitCode, 0, "清洁退出码 0");
  await waitForPidExit(pid, "活跃 agy 子进程已终止，无孤儿");
  await waitFor(async () => (await h.logs()).length === 0);
});

test("A4 补充: reopen 期间子进程意外退出按瞬时失败处理，下一次换新子进程恢复", async (t) => {
  const h = await setup(t, { TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE, TEST_OPEN_EXIT_ON_OPEN_ATTEMPT: "2" });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2);
  assert.ok(hasModel(res.result?.configOptions));
  await waitFor(() => h.openRetryEvents.some((e) => e.event === "recovered"));
  const recovered = h.openRetryEvents.find((e) => e.event === "recovered")!;
  assert.equal(recovered.attempt, 3);
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 2);
  assert.equal(await h.attemptCount(), 3);
  await waitFor(async () => (await h.logs()).length === 1);
});

test("A4 补充: 私有 initialize 超时按瞬时失败处理，下一次尝试恢复", async (t) => {
  const h = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    // AG-02（派单 134-C）：500→2000ms。生产默认 10s 不变；第 2 次挂起永不响应仍稳定触发
    // initialize-timeout，第 3 次恢复在全套件并行负载下获得充足余量（消除假红）。
    TEST_OPEN_INIT_HANG_ATTEMPT: "2", AGY_OPEN_RETRY_INIT_TIMEOUT_MS: "2000",
  });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2);
  assert.ok(hasModel(res.result?.configOptions));
  await waitFor(() => h.openRetryEvents.some((e) => e.event === "recovered"));
  const recovered = h.openRetryEvents.find((e) => e.event === "recovered")!;
  assert.equal(recovered.attempt, 3);
  const retry2 = h.openRetryEvents.filter((e) => e.event === "retry")[1]!;
  assert.equal(retry2.reason, "initialize-timeout");
  assert.equal(await h.attemptCount(), 3);
});

test("A4 补充: initialize 之后、open 之前的父→子通知在换新子进程时按序重放", async (t) => {
  const h = await setup(t, { TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE });
  h.send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
  await h.waitFrame(1);
  h.send({ method: "test/ping", params: { n: 1 } });
  h.send({ method: "test/ping", params: { n: 2 } });
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2);
  assert.ok(hasModel(res.result?.configOptions));
  const pingFile = join(h.dir, ".test-pings.jsonl");
  await waitFor(async () => {
    const lines = (await readFile(pingFile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
    return lines.length >= 4;
  });
  const pings = (await readFile(pingFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(pings.map((p) => p.params.n), [1, 2, 1, 2], "原始送达 + 重试重放，各按序");
  assert.deepEqual(pings.map((p) => p.attempt), [1, 1, 2, 2]);
});
