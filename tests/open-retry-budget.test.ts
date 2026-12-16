// W1 进程级回归：open-retry 预算守卫补齐 reopen / reinit / backoff 三阶段。
// (a) reopen 阶段私有 open 响应卡死 → 剩余预算到达时被 reopen-timeout 精准中断，
//     以 -32000 清晰失败结算，迟到响应被丢弃（无二次结算、无私有 id 泄漏、无 recovered）。
// (b) 第 1 次尝试耗时接近预算（剩余不足 backoff + minAttemptMs）→ 直接快失败，
//     不再拉起第 2 次子进程。
// (c) reinit 阶段 initTimer 被剩余预算上限钳制（默认 initTimeoutMs=10s 不得越过总预算）。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RuntimeBroker, type OpenRetryEvent } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const fakeOpenRetry = join(testDir, "runtime-fake-open-retry.mjs");
const TLS_FAILURE =
  'failed to get model config: Get "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": net/http: TLS handshake timeout (account leak@example.test token ya29.SECRET-TOKEN-123 Bearer abc.def.ghi)';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(20);
  }
}

async function setup(t: TestContext, extraEnv: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "open-retry-budget-"));
  const openRetryEvents: OpenRetryEvent[] = [];
  const broker = new RuntimeBroker(dir, { onOpenRetryEvent: (ev) => openRetryEvents.push(ev) });
  await broker.start();
  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeOpenRetry, "acp"], {
    env: {
      ...process.env,
      AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-budget",
      TEST_RUNTIME_EMAIL: "first@example.test",
      AGY_OPEN_RETRY_BACKOFF_MS: "30",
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
  return { dir, broker, bridge, frames, stderr, send, waitFrame, openRetryEvents, logs, attemptCount };
}

test("W1(a): reopen 响应卡死在剩余预算到达时被 reopen-timeout 精准中断，-32000 结算且迟到响应被丢弃", async (t) => {
  // budget=2000ms；第 1 次立即降级，退避 30ms 后第 2 次 open 延迟 3500ms 才响应（远超剩余预算）。
  const h = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "1", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    AGY_OPEN_RETRY_BUDGET_MS: "2000", TEST_OPEN_DELAY_MS: "3500", TEST_OPEN_DELAY_ATTEMPT: "2",
  });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2, 6_000);
  assert.equal(res.error?.code, -32000, "以清晰 JSON-RPC 错误结算");
  const failed = h.openRetryEvents.find((e) => e.event === "failed")!;
  assert.ok(failed, "存在 failed 事件");
  assert.equal(failed.reason, "reopen-timeout", "reopen 阶段超时精准命中");
  assert.equal(failed.attempt, 2);
  assert.ok(typeof failed.elapsedMs === "number" && failed.elapsedMs >= 1_700 && failed.elapsedMs <= 2_600,
    `在剩余预算到达时中断（elapsedMs=${failed.elapsedMs}）`);
  assert.equal(await h.attemptCount(), 2, "恰好两次子进程，无第三次");
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 1);
  assert.equal(h.openRetryEvents.some((e) => e.event === "recovered"), false, "未恢复");
  // bridge 失败结算后清洁退出（terminateChild + bridgeDone(1)）。
  await waitFor(() => h.bridge.exitCode !== null, 5_000);
  assert.equal(h.bridge.exitCode, 1);
  // 迟到响应被丢弃：fake 在 3500ms 才输出 open 响应，此时 bridge 已退出；
  // 再等待覆盖迟到窗口，确认外层 id 恰好结算一次、无私有 id 泄漏、无 recovered。
  await sleep(2_000);
  const outerFrames = h.frames.filter((f) => f.id === 2);
  assert.equal(outerFrames.length, 1, "外层 id 仅结算一次，迟到响应未二次结算");
  assert.ok(outerFrames[0]!.error, "唯一结算为错误");
  assert.equal(h.frames.some((f) => typeof f.id === "string" && (f.id.startsWith("or-init:") || f.id.startsWith("or-open:"))), false,
    "私有 id 从未暴露给 Paseo");
  const serialized = JSON.stringify(h.openRetryEvents) + "\n" + h.stderr.join("\n");
  assert.ok(!serialized.includes("leak@example.test"), "零邮箱泄漏");
  assert.ok(!serialized.includes("ya29.SECRET"), "零令牌泄漏");
  await waitFor(async () => (await h.logs()).length === 0, 5_000);
});

test("W1(b): 第 1 次尝试耗时接近预算（剩余不足 backoff+minAttemptMs）直接快失败，不拉起第 2 次子进程", async (t) => {
  // budget=1500ms → minAttemptMs 默认 floor(1500/4)=375；第 1 次 open 延迟 1200ms 后降级，
  // 剩余约 300ms < backoff(30)+minAttempt(375)=405 → 直接失败结算。
  const h = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "9", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    AGY_OPEN_RETRY_BUDGET_MS: "1500", TEST_OPEN_DELAY_MS: "1200", TEST_OPEN_DELAY_ATTEMPT: "1",
  });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2, 6_000);
  assert.equal(res.error?.code, -32000);
  assert.ok(res.error.message.includes("已尝试 1 次"), "仅一次尝试即失败");
  assert.equal(await h.attemptCount(), 1, "绝不拉起第 2 次子进程");
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 0, "无退避重试");
  const failed = h.openRetryEvents.find((e) => e.event === "failed")!;
  assert.equal(failed.attempt, 1);
  assert.equal(failed.retryable, true);
});

test("W1(c): reinit 阶段 initTimer 被剩余预算上限钳制，initialize 挂起不越过总预算", async (t) => {
  // budget=2000ms → minAttemptMs=500；第 1 次 open 延迟 1000ms 后降级，剩余约 1000ms，
  // canRetry: 1000-30=970>=500 通过 → 退避 30ms 后 reinit。第 2 次 initialize 挂起，
  // initTimeoutMs 显式设为 10000ms，但 initTimer 必须被剩余预算(~970ms)钳制。
  const h = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "9", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    AGY_OPEN_RETRY_BUDGET_MS: "2000", TEST_OPEN_DELAY_MS: "1000", TEST_OPEN_DELAY_ATTEMPT: "1",
    TEST_OPEN_INIT_HANG_ATTEMPT: "2", AGY_OPEN_RETRY_INIT_TIMEOUT_MS: "10000",
  });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2, 6_000);
  assert.equal(res.error?.code, -32000);
  assert.equal(await h.attemptCount(), 2, "恰好两次子进程");
  const failed = h.openRetryEvents.find((e) => e.event === "failed")!;
  assert.ok(failed, "存在 failed 事件");
  // 若 initTimer 未被钳制（10s），elapsedMs 将 >=10000；钳制后应在总预算附近结算。
  assert.ok(typeof failed.elapsedMs === "number" && failed.elapsedMs >= 1_500 && failed.elapsedMs <= 3_500,
    `initTimer 被剩余预算钳制，在总预算附近结算（elapsedMs=${failed.elapsedMs}）`);
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 1);
  assert.equal(h.openRetryEvents.some((e) => e.event === "recovered"), false);
  await waitFor(() => h.bridge.exitCode !== null, 5_000);
});

test("W1(d): AGY_OPEN_RETRY_MIN_ATTEMPT_MS 空串仍按默认 minAttemptMs 快失败，绝不退化为 0", async (t) => {
  // 与 W1(b) 同夹具：budget=1500 → 默认 minAttemptMs=floor(1500/4)=375；第 1 次 open 延迟
  // 1200ms 后降级，剩余约 300ms < backoff(30)+375=405 → 快失败。若空串被 Number('')===0
  // 误解析为 minAttemptMs=0，则 rem-backoff≈270>=0 会放行第 2 次子进程；故 attemptCount=1
  // 且零 retry 事件即证明空串回退到默认 375（clampInt 入口空值过滤生效）。
  const h = await setup(t, {
    TEST_OPEN_DEGRADE_ATTEMPTS: "9", TEST_OPEN_FAIL_LOG: TLS_FAILURE,
    AGY_OPEN_RETRY_BUDGET_MS: "1500", TEST_OPEN_DELAY_MS: "1200", TEST_OPEN_DELAY_ATTEMPT: "1",
    AGY_OPEN_RETRY_MIN_ATTEMPT_MS: "",
  });
  h.send({ id: 1, method: "initialize", params: {} });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/new", params: {} });
  const res = await h.waitFrame(2, 6_000);
  assert.equal(res.error?.code, -32000);
  assert.ok(res.error.message.includes("已尝试 1 次"), "空串不退化为 0，仍按默认 minAttemptMs 快失败");
  assert.equal(await h.attemptCount(), 1, "绝不拉起第 2 次子进程（minAttemptMs 未塌缩为 0）");
  assert.equal(h.openRetryEvents.filter((e) => e.event === "retry").length, 0, "无退避重试");
  const failed = h.openRetryEvents.find((e) => e.event === "failed")!;
  assert.equal(failed.attempt, 1);
});
