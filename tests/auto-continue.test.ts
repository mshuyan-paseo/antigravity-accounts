import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RuntimeBroker, type BridgeQuotaStop } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const fakeChildScript = join(testDir, "runtime-fake-acp.mjs");
const MARKER = "<!-- paseo-agy-auto-continue:v1 -->";
// agy 1.6.1 binary confirms the generation-retry exhaustion signature is UNCHANGED from 1.5.31:
//   "agent executor error"                                       @101219533
//   "A response attempt was discarded due to a generation error" @102800633
//   "Output retries exhausted after %d attempts"                 @102467979
// 1.6.x adds other discard reasons (unspecified provider stop reason / improperly formatted
// function call / output-token-limit) — different failure modes, intentionally NOT auto-continued.
const ERR_LINE1 = "⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error";
const ERR_LINE2 = "Output retries exhausted after 4 attempts";

async function waitFor(predicate: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(20);
  }
}

function errorTailFrames(id: number | string, sessionId = "native-1") {
  return [
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `前置输出。\n${ERR_LINE1}\n` } } } },
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ERR_LINE2 } } } },
    { id, result: { stopReason: "end_turn" } },
  ];
}

async function setup(t: TestContext, extraEnv: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "auto-continue-"));
  const quotaStops: BridgeQuotaStop[] = [];
  const broker = new RuntimeBroker(dir, { onQuotaStop: (ev) => quotaStops.push(ev) });
  await broker.start();
  // 229-3/U3：RuntimeBroker 构造即 fail-closed；本文件验证“开闸稳态”下的自动续跑行为，
  // 需先确认初始关闸，再像生产 SwitchPublisher 加载账本后那样显式开闸。各闸门用例随后自行 setGate(true/false)。
  assert.equal(broker.isBlocked(), true, "U3 fail-closed: constructor starts with gate blocked");
  broker.setGate(false);
  assert.equal(broker.isBlocked(), false, "steady-state auto-continue fixture explicitly opens the gate");
  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env: {
      ...process.env,
      AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-1",
      TEST_RUNTIME_EMAIL: "first@example.test",
      AGY_AUTO_CONTINUE_BACKOFF_MS: "30,40,50",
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
  const waitFrame = async (id: number | string, timeoutMs = 8_000) => {
    await waitFor(() => frames.some((f) => f.id === id && (f.result !== undefined || f.error !== undefined)), timeoutMs);
    return frames.find((f) => f.id === id && (f.result !== undefined || f.error !== undefined))!;
  };
  const chunkTexts = () => frames
    .filter((f) => f.method === "session/update" && f.params?.update?.sessionUpdate === "agent_message_chunk")
    .map((f) => String(f.params.update.content?.text ?? ""));
  const notices = () => chunkTexts().filter((text) => text.includes("自动续跑"));
  const spoolFiles = async () => (await readdir(join(dir, "blocked-prompts")).catch(() => [])).filter((n) => n.endsWith(".json"));
  const ready = async () => {
    send({ id: 1, method: "initialize" });
    await waitFrame(1);
    send({ id: 2, method: "session/load", params: { sessionId: "native-1" } });
    await waitFrame(2);
    await waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-1" && b.ready));
  };
  t.after(async () => {
    rl.close();
    rlErr.close();
    if (bridge.exitCode === null) bridge.kill();
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, broker, bridge, frames, stderr, send, waitFrame, chunkTexts, notices, spoolFiles, quotaStops, ready };
}

test("v0.7.4 G1/G2/G4(a): generation-retry tail holds the outer end_turn, continues in-turn once, and keeps the bridge busy until settlement", async (t) => {
  const h = await setup(t);
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  // 外层响应被扣住：退避期间 bridge 仍 busy（hasTurnInFlight 视为在途回合，drain 可中断让出）。
  await waitFor(() => h.notices().length >= 1);
  assert.equal(h.frames.some((f) => f.id === 3 && f.result), false, "outer response held during backoff");
  assert.equal(h.broker.snapshot().some((b) => b.agentId === "agent-1" && b.busy), true);
  const res = await h.waitFrame(3);
  assert.equal(res.result?.stopReason, "end_turn");
  assert.ok(h.chunkTexts().some((text) => text.includes("已继续完成任务。")), "inner output streamed into the same turn");
  assert.equal(h.notices().length, 1);
  assert.match(h.notices()[0]!, /自动续跑 1\/3/);
  // 私有内层 id 不暴露给 Paseo；没有用户气泡；spool 零登记。
  assert.equal(h.frames.some((f) => typeof f.id === "string" && f.id.startsWith("ac:")), false);
  assert.equal(h.frames.some((f) => f.method === "session/update" && f.params?.update?.sessionUpdate === "user_message_chunk"), false);
  assert.equal((await h.spoolFiles()).length, 0);
  await waitFor(() => !h.broker.snapshot().some((b) => b.agentId === "agent-1" && b.busy));
  assert.ok(h.stderr.some((l) => l.includes("auto-continue") && l.includes('"event":"inner"')));
});

test("v0.7.4 G1: fenced, quoted, trailing-text, partial and mid-text signatures never trigger continuation", async (t) => {
  const h = await setup(t);
  await h.ready();
  const cases: Array<[string, string]> = [
    ["fenced", "```\n" + ERR_LINE1 + "\n" + ERR_LINE2 + "\n```"],
    ["quoted", "> " + ERR_LINE1 + "\n> " + ERR_LINE2],
    ["trailing-text", ERR_LINE1 + "\n" + ERR_LINE2 + "\n\n上面是报错示例的讨论，并非真实错误。"],
    ["partial", ERR_LINE2],
    ["mid-text", "开头讨论：\n" + ERR_LINE1 + "\n" + ERR_LINE2 + "\n后续还有正常输出内容。"],
  ];
  let id = 10;
  for (const [label, text] of cases) {
    const current = id++;
    h.send({
      id: current, method: "session/prompt",
      params: {
        sessionId: "native-1",
        testFrames: [
          { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } },
          { id: current, result: { stopReason: "end_turn" } },
        ],
      },
    });
    const res = await h.waitFrame(current);
    assert.equal(res.result?.stopReason, "end_turn", label);
  }
  await sleep(120); // 超过退避窗口，确认没有任何续跑发生
  assert.equal(h.notices().length, 0, "no continuation for any negative case");
  assert.equal((await h.spoolFiles()).length, 0);
});

test("v0.7.4 G2: quota error, quota notice and noticeExcluded all take priority over continuation", async (t) => {
  const h = await setup(t);
  await h.ready();
  // a) 生成错误尾文本 + 额度错误同时出现：额度优先，按错误结算，不续跑。
  h.send({
    id: 3, method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        ...errorTailFrames(3).slice(0, 2),
        { id: 3, error: { code: 429, message: "Your model quota has been exhausted", data: { reason: "MODEL_QUOTA_EXHAUSTED" } } },
      ],
    },
  });
  const errRes = await h.waitFrame(3);
  assert.equal(errRes.error?.code, 429);
  await waitFor(() => h.quotaStops.some((q) => q.kind === "error"));
  // b) 额度 notice 尾文本：走 notice 机制，不续跑。
  h.send({
    id: 4, method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done.\n\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m4s." } } } },
        { id: 4, result: { stopReason: "end_turn" } },
      ],
    },
  });
  await h.waitFrame(4);
  await waitFor(() => h.quotaStops.some((q) => q.kind === "notice"));
  // b2) agy 1.5.31 新措辞（B-P2-1）notice 尾文本：同样走 notice 机制，额度优先不续跑。
  h.send({
    id: 7, method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done.\n\nYou've reached your quota limit. Resets in 2h3m4s." } } } },
        { id: 7, result: { stopReason: "end_turn" } },
      ],
    },
  });
  await h.waitFrame(7);
  await waitFor(() => h.quotaStops.filter((q) => q.kind === "notice").length >= 2);
  // b3) agy 1.6.x scoped soft-quota notice（binary @102482983 "You've reached your %s quota limit.
  // Resets %s."）：同样走 notice 机制，额度优先不续跑。
  h.send({
    id: 8, method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done.\n\nYou've reached your Gemini 2.5 Pro quota limit. Resets in 2h3m4s." } } } },
        { id: 8, result: { stopReason: "end_turn" } },
      ],
    },
  });
  await h.waitFrame(8);
  await waitFor(() => h.quotaStops.filter((q) => q.kind === "notice").length >= 3);
  // b4) agy credits 硬停（binary @102512250）作为错误帧：额度错误优先于续跑。
  h.send({
    id: 9, method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        ...errorTailFrames(9).slice(0, 2),
        { id: 9, error: { code: 429, message: "Your AI credits balance is too low to continue." } },
      ],
    },
  });
  const creditsRes = await h.waitFrame(9);
  assert.equal(creditsRes.error?.code, 429);
  await waitFor(() => h.quotaStops.filter((q) => q.kind === "error").length >= 2);
  // c) noticeExcluded：同会话第二个 prompt 使外层被排除，即使尾文本命中也不续跑。
  h.send({ id: 5, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(5).slice(0, 2), testResultDelayMs: 200 } });
  await sleep(30);
  h.send({ id: 6, method: "session/prompt", params: { sessionId: "native-1", testFrames: [{ id: 6, result: { stopReason: "end_turn" } }] } });
  await h.waitFrame(6);
  const excluded = await h.waitFrame(5);
  assert.equal(excluded.result?.stopReason, "end_turn");
  await sleep(120);
  assert.equal(h.notices().length, 0, "quota paths and noticeExcluded never continue");
});

test("v0.7.4 G3: per-turn cap and sliding-window breaker release the outer end_turn with a stop notice", async (t) => {
  const h = await setup(t, { TEST_RUNTIME_INNER_ERROR_ROUNDS: "5", AGY_AUTO_CONTINUE_MAX_PER_TURN: "3", AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  const res = await h.waitFrame(3);
  assert.equal(res.result?.stopReason, "end_turn");
  assert.equal(h.notices().filter((n) => /自动续跑 \d\/3/.test(n)).length, 3, "exactly 3 continuations");
  assert.ok(h.notices().some((n) => n.includes("已达单回合上限 3 次")), "stop notice explains the cap");
  assert.ok(h.stderr.some((l) => l.includes('"reason":"max-per-turn"')));

  // 熔断：新回合，窗口阈值 2，内层持续报错 → 第 3 次检测即熔断放行。
  const h2 = await setup(t, { TEST_RUNTIME_INNER_ERROR_ROUNDS: "10", AGY_AUTO_CONTINUE_MAX_PER_TURN: "10", AGY_AUTO_CONTINUE_BREAKER_MAX: "2", AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10" });
  await h2.ready();
  h2.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  const res2 = await h2.waitFrame(3);
  assert.equal(res2.result?.stopReason, "end_turn");
  assert.ok(h2.notices().some((n) => n.includes("熔断阈值")), "breaker stop notice");
  assert.ok(h2.stderr.some((l) => l.includes('"reason":"breaker"')));
});

test("v0.7.4 G4: cancel during backoff settles the outer cancelled without sending the inner prompt", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "600,600,600" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await waitFor(() => h.notices().length >= 1);
  assert.equal(h.broker.snapshot().some((b) => b.busy), true, "G4(a): in-flight during backoff");
  h.send({ method: "session/cancel", params: { sessionId: "native-1" } });
  const res = await h.waitFrame(3, 2_000);
  assert.equal(res.result?.stopReason, "cancelled", "outer settles cancelled, not BLOCKED_MSG");
  assert.equal(h.chunkTexts().some((text) => text.includes("已继续完成任务。")), false, "inner prompt never sent");
  await waitFor(() => !h.broker.snapshot().some((b) => b.busy));
  assert.equal((await h.spoolFiles()).length, 0, "aborted continuation is not a gate rejection");
});

test("v0.7.4 G4: cancel during the inner prompt cancels agy and settles the outer cancelled exactly once", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10", TEST_RUNTIME_INNER_DELAY_MS: "600" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await waitFor(() => h.stderr.some((l) => l.includes('"event":"inner"')));
  h.send({ method: "session/cancel", params: { sessionId: "native-1" } });
  const res = await h.waitFrame(3, 3_000);
  assert.equal(res.result?.stopReason, "cancelled");
  await sleep(150);
  assert.equal(h.frames.filter((f) => f.id === 3 && (f.result || f.error)).length, 1, "exactly one settlement");
  assert.equal(h.chunkTexts().some((text) => text.includes("已继续完成任务。")), false);
  await waitFor(() => !h.broker.snapshot().some((b) => b.busy));
});

test("v0.7.4 G4: new prompt during backoff aborts the continuation and proceeds normally", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "600,600,600" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await waitFor(() => h.notices().length >= 1);
  h.send({ id: 5, method: "session/prompt", params: { sessionId: "native-1", testFrames: [{ id: 5, result: { stopReason: "end_turn" } }] } });
  const outer = await h.waitFrame(3, 2_000);
  assert.equal(outer.result?.stopReason, "cancelled");
  const next = await h.waitFrame(5);
  assert.equal(next.result?.stopReason, "end_turn");
  assert.ok(h.frames.indexOf(outer) < h.frames.indexOf(next), "outer settles before the new turn results");
});

test("v0.7.5 R1: gate block docks the held turn (no settlement, no inner); transaction-style cancel settles cancelled; spool stays clean", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "600,600,600" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await waitFor(() => h.notices().length >= 1);
  h.broker.setGate(true);
  // 停靠发生在退避定时器到期时（闸门关闭不立即结算）。
  await waitFor(() => h.stderr.some((l) => l.includes('"event":"dock"')));
  // 新契约：闸门不结算外层、不发内层；外层仍扣住（busy=true），等事务 interrupt。
  assert.equal(h.frames.some((f) => f.id === 3 && (f.result || f.error)), false, "outer still held under gate");
  assert.equal(h.broker.snapshot().some((b) => b.agentId === "agent-1" && b.busy), true);
  assert.equal(h.chunkTexts().some((text) => text.includes("已继续完成任务。")), false, "no inner prompt under gate");
  // drain 的 cancelAgent 等价物：Paseo cancel → user-cancel 路径 cancelled 结算。
  h.send({ method: "session/cancel", params: { sessionId: "native-1" } });
  const res = await h.waitFrame(3, 2_000);
  assert.equal(res.result?.stopReason, "cancelled");
  await waitFor(() => !h.broker.snapshot().some((b) => b.busy));
  // 闸门期间真正的 Paseo prompt 仍按 v0.7.3 拒绝并登记。
  h.send({ id: 9, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "真实用户消息" }] } });
  const blocked = await h.waitFrame(9);
  assert.equal(blocked.error?.code, -32000);
  const files = await h.spoolFiles();
  assert.equal(files.length, 1, "only the genuine rejection is spooled");
  const record = JSON.parse(await readFile(join(h.dir, "blocked-prompts", files[0]!), "utf8"));
  assert.equal(record.text, "真实用户消息");
  h.broker.setGate(false);
});

test("v0.7.5 R2: gate block during the inner prompt does not cancel it; drain-style cancel settles cancelled exactly once", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10", TEST_RUNTIME_INNER_DELAY_MS: "1500" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await waitFor(() => h.stderr.some((l) => l.includes('"event":"inner"')));
  h.broker.setGate(true);
  await sleep(200);
  assert.equal(h.frames.some((f) => f.id === 3 && (f.result || f.error)), false, "inner continues under gate, bridge does not cancel");
  assert.equal(h.broker.snapshot().some((b) => b.busy), true);
  h.send({ method: "session/cancel", params: { sessionId: "native-1" } });
  const res = await h.waitFrame(3, 3_000);
  assert.equal(res.result?.stopReason, "cancelled");
  await sleep(150);
  assert.equal(h.frames.filter((f) => f.id === 3 && (f.result || f.error)).length, 1, "exactly one settlement");
  assert.equal(h.chunkTexts().some((text) => text.includes("已继续完成任务。")), false);
  await waitFor(() => !h.broker.snapshot().some((b) => b.busy));
});

test("v0.7.5 R3: detection while the gate is already closed holds and docks instead of releasing the error turn", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "600,600,600" });
  await h.ready();
  // prompt 在闸门关闭前送达 agy；其 end_turn 在闸门关闭后到达。用 chunk 到达事件同步
  // 关闸门时机（固定 sleep 在负载下会与延迟结算倒置），延迟结算留足裕量。
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3).slice(0, 2), testResultDelayMs: 1500 } });
  await waitFor(() => h.frames.some((f) => f.method === "session/update" && f.params?.update?.sessionUpdate === "agent_message_chunk"));
  h.broker.setGate(true);
  await waitFor(() => h.notices().length >= 1, 5_000);
  assert.match(h.notices()[0]!, /已停靠/, "dock notice injected");
  assert.equal(h.frames.some((f) => f.id === 3 && (f.result || f.error)), false, "error turn not released under gate");
  assert.equal(h.broker.snapshot().some((b) => b.busy), true);
  // dock 日志与提示背靠背写入，stderr readline 投递可能晚一个 tick，用 waitFor 观测。
  await waitFor(() => h.stderr.some((l) => l.includes('"event":"dock"')));
  h.send({ method: "session/cancel", params: { sessionId: "native-1" } });
  const res = await h.waitFrame(3, 2_000);
  assert.equal(res.result?.stopReason, "cancelled");
});

test("v0.7.5 R4: gate reopen resumes a docked continuation from where it stopped, with correct counting", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "600,600,600" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await waitFor(() => h.notices().length >= 1);
  h.broker.setGate(true);
  await waitFor(() => h.stderr.some((l) => l.includes('"event":"dock"')));
  await sleep(200);
  assert.equal(h.frames.some((f) => f.id === 3 && (f.result || f.error)), false);
  assert.equal(h.stderr.some((l) => l.includes('"event":"inner"')), false, "no inner while docked");
  h.broker.setGate(false);
  const res = await h.waitFrame(3, 3_000);
  assert.equal(res.result?.stopReason, "end_turn", "docked continuation completes after reopen");
  assert.ok(h.chunkTexts().some((text) => text.includes("已继续完成任务。")));
  assert.equal(h.notices().filter((n) => /自动续跑 1\/3/.test(n)).length, 2, "backoff notice + dock notice, count stays 1");
  assert.ok(h.stderr.some((l) => l.includes('"event":"inner"')));
  assert.equal((await h.spoolFiles()).length, 0);
});

test("v0.7.4 G4: closing aborts continuation and the bridge survives for the reload handover", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "600,600,600" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await waitFor(() => h.notices().length >= 1);
  await h.broker.closeAll(5_000);
  const res = await h.waitFrame(3, 2_000);
  assert.equal(res.result?.stopReason, "cancelled");
  // v0.7.5：closing 兜底中止输出 warn 级结构化日志 reason=closing-while-held。
  assert.ok(h.stderr.some((l) => l.includes('"reason":"closing-while-held"')));
  assert.equal(h.bridge.exitCode, null, "bridge holds stdio for intentional reload");
  h.bridge.stdin!.end();
  await waitFor(() => h.bridge.exitCode === 0);
});

test("v0.7.4 G6: session/load replay drops marked inner user messages and keeps genuine user messages", async (t) => {
  const h = await setup(t);
  await h.ready();
  h.send({
    id: 4, method: "session/load",
    params: {
      sessionId: "native-1",
      testReplayFrames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "继续" } } } },
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: `继续\n${MARKER}` } } } },
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "历史回复" } } } },
      ],
    },
  });
  await h.waitFrame(4);
  const userChunks = h.frames.filter((f) => f.method === "session/update" && f.params?.update?.sessionUpdate === "user_message_chunk");
  assert.equal(userChunks.length, 1, "marked ghost filtered, genuine user message kept");
  assert.equal(userChunks[0].params.update.content.text, "继续");
  assert.ok(h.chunkTexts().some((text) => text === "历史回复"));
});

test("v0.7.4 G3 regression: an empty backoff env falls back to the 3s production default, never 0", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await waitFor(() => h.notices().length >= 1);
  assert.match(h.notices()[0]!, /3 秒后自动继续/, "Number('') === 0 must not collapse the default backoff");
  h.send({ method: "session/cancel", params: { sessionId: "native-1" } });
  const res = await h.waitFrame(3, 2_000);
  assert.equal(res.result?.stopReason, "cancelled");
});

test("v0.7.4 G5: config hot-push disables continuation and updates the per-turn cap", async (t) => {
  const h = await setup(t, { TEST_RUNTIME_INNER_ERROR_ROUNDS: "3", AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10" });
  await h.ready();
  h.broker.setAutoContinueConfig({ enabled: false, maxPerTurn: 3, breakerMax: 6 });
  await sleep(60);
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  await h.waitFrame(3);
  await sleep(80);
  assert.equal(h.notices().length, 0, "disabled config releases end_turn immediately");
  h.broker.setAutoContinueConfig({ enabled: true, maxPerTurn: 1, breakerMax: 6 });
  await sleep(60);
  h.send({ id: 4, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(4) } });
  const res = await h.waitFrame(4);
  assert.equal(res.result?.stopReason, "end_turn");
  assert.ok(h.notices().some((n) => n.includes("已达单回合上限 1 次")), "hot-updated cap honored");
});
