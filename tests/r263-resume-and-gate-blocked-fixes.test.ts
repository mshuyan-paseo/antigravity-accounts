/**
 * R263（antigravity-accounts v0.10.4 切号后未自动恢复额度耗尽会话 3 项根因统一根治）先红后绿回归。
 *
 * 1) runtime/agy-bridge.mjs：Paseo 0.23.1 内置 antigravity-provider 开启 steerPendingPrompt，
 *    中途插话会发送新的 session/prompt 并立刻结束旧 session/prompt；只有被接替的旧 prompt 应
 *    noticeExcluded，新接管 prompt 不得被永久毒化；非 session/prompt 请求不参与排他；真正两个
 *    session/prompt 同时在途重叠期间输出归属歧义不得计入任何一方，旧 prompt 退出后唯一新 prompt
 *    的后续输出必须恢复软额度转译/自动续跑判定。
 * 2) hasNewActivityAfterTurn/timelineTurnConsumed：闸门拒发失败（-32000）的跨会话通知回合只留下
 *    带新 turnId 的零输出空壳输入（tool_call paseo-agent-message:* 后跟 turnId:null 系统错误），
 *    不得被误判成“已有新活动”而删掉 quota-notice/quota-error 续跑并误写 sentKeys。
 * 3) Paseo 0.23.x 把跨会话通知落盘为 tool_call（agent_message/agent_finished/agent_errored/
 *    agent_closed，callId=paseo-agent-message:<messageId>，detail={type:"plain_text",text,label}）；
 *    统一时间线格式匹配、长 ID 守卫与 blocked-prompts 30 分钟陈旧滞留防护。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as paseoClient from "../server/paseo-client.ts";
import type { AgentDetail, TimelineEntry, TimelineTail } from "../server/paseo-client.ts";
import { RuntimeBroker, type BridgeQuotaStop } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";
import { deterministicResumeMessageId, resumeDedupKey } from "../server/state.ts";
import { CONTINUATION_PROMPT, SwitchEngine, type TransactionDeps } from "../server/transaction.ts";
import { snapshotSchema } from "../shared/contracts.ts";
import { BASE, makeHarness } from "./fix229-engine-harness.ts";
import { BoundedTimelineHost, entry, makeAgentDetail, makeTimelineClient, type HistoryEntry } from "./r220-timeline-host.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const fakeChildScript = join(testDir, "runtime-fake-acp.mjs");
const pc = paseoClient as any;

const NOTICE_LEGACY = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m4s.";
const NOTICE_QUOTA_LIMIT = "You've reached your quota limit. Resets in 2h3m4s.";
const ERR_GEN_1 = "⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error";
const ERR_GEN_2 = "Output retries exhausted after 4 attempts";
const ERR_400 = "⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
const PASEO_PREFIX = "paseo-agent-message:";
const TOOL_FRAME_FIRST = { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "tool_call", toolCallId: "tool-r263", status: "in_progress" } } };
const TOOL_FRAME_DONE = { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "tool_call_update", toolCallId: "tool-r263", status: "completed" } } };

async function waitFor(predicate: () => boolean, label = "condition", timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(20);
  }
}

async function withDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
}

function noticeFrames(id: number | string, noticeText: string, sessionId = "native-1") {
  return [
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `已完成前置检查。\n\n${noticeText}` } } } },
    { id, result: { stopReason: "end_turn" } },
  ];
}

function genRetryFrames(id: number | string, sessionId = "native-1") {
  return [
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `前置输出。\n${ERR_GEN_1}\n` } } } },
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ERR_GEN_2 } } } },
    { id, result: { stopReason: "end_turn" } },
  ];
}

function invalid400Frames(id: number | string, sessionId = "native-1") {
  return [
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `前置输出。\n\n${ERR_400}` } } } },
    { id, result: { stopReason: "end_turn" } },
  ];
}

async function setupBridge(t: TestContext, extraEnv: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "r263-bridge-"));
  const quotaStops: BridgeQuotaStop[] = [];
  const broker = new RuntimeBroker(dir, { onQuotaStop: (ev) => quotaStops.push(ev) });
  await broker.start();
  broker.setGate(false);
  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env: {
      ...process.env,
      AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-1",
      TEST_RUNTIME_EMAIL: "first@example.test",
      AGY_AUTO_CONTINUE_BACKOFF_MS: "20,30,40",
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
    await waitFor(() => frames.some((f) => f.id === id && (f.result !== undefined || f.error !== undefined)), `frame ${String(id)}`, timeoutMs);
    return frames.find((f) => f.id === id && (f.result !== undefined || f.error !== undefined))!;
  };
  const chunkTexts = () => frames
    .filter((f) => f.method === "session/update" && f.params?.update?.sessionUpdate === "agent_message_chunk")
    .map((f) => String(f.params.update.content?.text ?? ""));
  const notices = () => chunkTexts().filter((text) => text.includes("自动续跑"));
  const waitBusy = () => waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-1" && b.busy), "bridge busy");
  const waitHoldAck = (id: number | string) => waitFor(
    () => frames.some((f) => f.method === "session/update" && f.params?.update?.sessionUpdate === "available_commands_update" &&
      Array.isArray(f.params.update.availableCommands) && f.params.update.availableCommands.some((c: any) => c?.name === `hold-ack:${String(id)}`)),
    `hold ack ${String(id)}`,
  );
  const ready = async () => {
    send({ id: 1, method: "initialize" });
    await waitFrame(1);
    send({ id: 2, method: "session/load", params: { sessionId: "native-1" } });
    await waitFrame(2);
    await waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-1" && b.ready), "bridge ready");
  };
  t.after(async () => {
    rl.close();
    rlErr.close();
    if (bridge.exitCode === null) bridge.kill();
    await broker.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  });
  return { dir, broker, bridge, frames, stderr, send, waitFrame, chunkTexts, notices, waitBusy, waitHoldAck, quotaStops, ready };
}

// ---------------------------------------------------------------------------
// 根治 1：runtime/agy-bridge.mjs（真实进程 + runtime-fake-acp）
// ---------------------------------------------------------------------------

test("R263-B1: steerPendingPrompt 接管的新 session/prompt 不再被 noticeExcluded 毒化，软额度末行转译 -32042 并触发 quota-stop", async (t) => {
  const h = await setupBridge(t);
  await h.ready();
  h.send({ id: 10, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "长任务第一段" }], testSteerable: true } });
  await h.waitBusy();
  h.send({
    id: 11, method: "session/prompt",
    params: {
      sessionId: "native-1",
      prompt: [{ type: "text", text: "用户中途插话接管" }],
      testFrames: [TOOL_FRAME_FIRST, TOOL_FRAME_DONE, ...noticeFrames(11, NOTICE_LEGACY)],
    },
  });
  const p1 = await h.waitFrame(10);
  assert.equal(p1.error, undefined, "被接替的 P1 保持 excluded，不触发软额度转译");
  assert.equal(p1.result?.stopReason, "end_turn");
  const p2 = await h.waitFrame(11);
  assert.equal(p2.result, undefined, "P2 接管后成为唯一在途 prompt，软额度不得按普通 end_turn 放行");
  assert.equal(p2.error?.code, -32042, "软额度提示必须同步转译为 -32042");
  assert.deepEqual(p2.error?.data, { source: "agy-bridge", kind: "quota-notice" });
  assert.equal(p2.error?.message, NOTICE_LEGACY);
  await waitFor(() => h.quotaStops.some((q) => q.kind === "notice"), "quota-stop notice for P2");
  await sleep(80);
  assert.equal(h.quotaStops.filter((q) => q.kind === "notice").length, 1, "只有 P2 触发一次 quota-stop(notice)");
  assert.equal(h.quotaStops.some((q) => q.kind === "error"), false);
  assert.equal(h.quotaStops[0]?.sessionId, "native-1");
});

test("R263-B1b: 连续两次 steerPendingPrompt（P1→P2→P3）仅 P3 触发软额度转译，被接替的 P1/P2 保持 excluded", async (t) => {
  const h = await setupBridge(t);
  await h.ready();
  h.send({ id: 10, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P1" }], testSteerable: true } });
  await h.waitBusy();
  h.send({ id: 11, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P2" }], testSteerable: true } });
  const p1 = await h.waitFrame(10);
  assert.equal(p1.result?.stopReason, "end_turn");
  h.send({
    id: 12, method: "session/prompt",
    params: {
      sessionId: "native-1",
      prompt: [{ type: "text", text: "P3" }],
      testFrames: [TOOL_FRAME_FIRST, TOOL_FRAME_DONE, ...noticeFrames(12, NOTICE_QUOTA_LIMIT)],
    },
  });
  const p2 = await h.waitFrame(11);
  assert.equal(p2.error, undefined, "被 P3 接替的 P2 保持 excluded");
  assert.equal(p2.result?.stopReason, "end_turn");
  const p3 = await h.waitFrame(12);
  assert.equal(p3.result, undefined);
  assert.equal(p3.error?.code, -32042);
  assert.equal(p3.error?.message, NOTICE_QUOTA_LIMIT);
  assert.deepEqual(p3.error?.data, { source: "agy-bridge", kind: "quota-notice" });
  await waitFor(() => h.quotaStops.some((q) => q.kind === "notice"), "quota-stop notice for P3");
  await sleep(80);
  assert.equal(h.quotaStops.filter((q) => q.kind === "notice").length, 1, "仅最终接管的 P3 触发额度中断");
});

test("R263-B2: steerPendingPrompt 接管后生成重试耗尽尾文本仍触发回合内自动续跑", async (t) => {
  const h = await setupBridge(t);
  await h.ready();
  h.send({ id: 20, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P1" }], testSteerable: true } });
  await h.waitBusy();
  h.send({ id: 21, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P2" }], testFrames: genRetryFrames(21) } });
  const p1 = await h.waitFrame(20);
  assert.equal(p1.result?.stopReason, "end_turn");
  const res = await h.waitFrame(21);
  assert.equal(res.error, undefined);
  assert.equal(res.result?.stopReason, "end_turn");
  assert.ok(h.notices().length >= 1, "接管后的新 prompt 必须进入自动续跑状态机");
  assert.match(h.notices()[0]!, /自动续跑 1\/3/);
  assert.ok(h.chunkTexts().some((text) => text.includes("已继续完成任务。")), "内层继续输出必须流回同一回合");
  assert.ok(h.stderr.some((line) => line.includes("auto-continue") && line.includes('"event":"inner"')));
  assert.equal(h.quotaStops.length, 0);
});

test("R263-B2b: steerPendingPrompt 接管后 INVALID_ARGUMENT 400 尾文本仍触发回合内自动续跑", async (t) => {
  const h = await setupBridge(t);
  await h.ready();
  h.send({ id: 22, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P1" }], testSteerable: true } });
  await h.waitBusy();
  h.send({ id: 23, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P2" }], testFrames: invalid400Frames(23) } });
  const p1 = await h.waitFrame(22);
  assert.equal(p1.result?.stopReason, "end_turn");
  const res = await h.waitFrame(23);
  assert.equal(res.error, undefined);
  assert.equal(res.result?.stopReason, "end_turn");
  assert.ok(h.notices().length >= 1, "接管后的 400 尾文本必须自动续跑");
  assert.match(h.notices()[0]!, /自动续跑 1\/3/);
  assert.ok(h.chunkTexts().some((text) => text.includes("已继续完成任务。")));
  assert.ok(h.stderr.some((line) => line.includes("auto-continue") && line.includes('"category":"invalid-argument-400"')));
});

test("R263-B3: session/steer、session/set_config_option、session/set_mode 不修改在途 session/prompt 的 noticeExcluded", async (t) => {
  const h = await setupBridge(t);
  await h.ready();
  h.send({ id: 30, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "长任务运行中" }], testHoldPrompt: true } });
  await h.waitHoldAck(30);
  const sideRequests: Array<[number, string, Record<string, unknown>]> = [
    [31, "session/steer", { prompt: [{ type: "text", text: "旁路 steer 请求" }] }],
    [32, "session/set_config_option", { configId: "model", value: "gemini-4-neon" }],
    [33, "session/set_mode", { modeId: "default" }],
  ];
  for (const [id, method, params] of sideRequests) {
    h.send({ id, method, params: { sessionId: "native-1", ...params } });
    const r = await h.waitFrame(id);
    assert.equal(r.error, undefined, `${method} 正常透传`);
  }
  h.send({
    id: 90, method: "test/emit",
    params: {
      frames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `已完成前置检查。\n\n${NOTICE_LEGACY}` } } } },
        { id: 30, result: { stopReason: "end_turn" } },
      ],
    },
  });
  const res = await h.waitFrame(30);
  assert.equal(res.result, undefined, "非 prompt 旁路请求不得毒化在途 prompt 的软额度判定");
  assert.equal(res.error?.code, -32042);
  assert.equal(res.error?.message, NOTICE_LEGACY);
  await waitFor(() => h.quotaStops.some((q) => q.kind === "notice"), "quota-stop notice after side requests");
  assert.equal(h.quotaStops.filter((q) => q.kind === "notice").length, 1);
});

test("R263-B4: 真正双 session/prompt 重叠期输出不归属任何一方，旧 prompt 退出后新 prompt 独占输出可触发软额度", async (t) => {
  const h = await setupBridge(t);
  await h.ready();

  // 第一阶段：P1、P2 真正同时在途。重叠期出现软额度文本不得归属给尚未被接替完成的 P2。
  h.send({ id: 40, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P1" }], testHoldPrompt: true } });
  await h.waitHoldAck(40);
  h.send({ id: 41, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P2" }], testHoldPrompt: true } });
  await h.waitHoldAck(41);
  h.send({
    id: 91, method: "test/emit",
    params: {
      frames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `重叠期模糊输出。\n\n${NOTICE_LEGACY}` } } } },
      ],
    },
  });
  await h.waitFrame(91);
  assert.equal(h.quotaStops.length, 0, "两个 prompt 真正重叠期的输出归属歧义，不得触发任何额度事件");
  h.send({
    id: 92, method: "test/emit",
    params: {
      frames: [
        { id: 40, result: { stopReason: "end_turn" } },
        { id: 41, result: { stopReason: "end_turn" } },
      ],
    },
  });
  const p1 = await h.waitFrame(40);
  const p2 = await h.waitFrame(41);
  await h.waitFrame(92);
  assert.equal(p1.error, undefined, "旧 P1 仍被 excluded");
  assert.equal(p1.result?.stopReason, "end_turn");
  assert.equal(p2.error, undefined, "重叠期模糊输出已在重叠时清空，P2 立即结束后不得被事后归属");
  assert.equal(p2.result?.stopReason, "end_turn");
  assert.equal(h.quotaStops.length, 0);

  // 第二阶段：P4、P5 重叠同样不归属；P4 退出后 P5 成为唯一在途 prompt，后续输出无歧义归属 P5。
  h.send({ id: 50, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P4" }], testHoldPrompt: true } });
  await h.waitHoldAck(50);
  h.send({ id: 51, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "P5" }], testHoldPrompt: true } });
  await h.waitHoldAck(51);
  h.send({
    id: 93, method: "test/emit",
    params: {
      frames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `重叠期模糊输出二。\n\n${NOTICE_LEGACY}` } } } },
      ],
    },
  });
  await h.waitFrame(93);
  assert.equal(h.quotaStops.length, 0, "重叠期输出不归属 P5");
  h.send({ id: 94, method: "test/emit", params: { frames: [{ id: 50, result: { stopReason: "end_turn" } }] } });
  const p4 = await h.waitFrame(50);
  await h.waitFrame(94);
  assert.equal(p4.error, undefined, "被接替的 P4 保持 excluded");
  assert.equal(p4.result?.stopReason, "end_turn");
  h.send({
    id: 95, method: "test/emit",
    params: {
      frames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `P5 独占输出。\n\n${NOTICE_LEGACY}` } } } },
        { id: 51, result: { stopReason: "end_turn" } },
      ],
    },
  });
  const p5 = await h.waitFrame(51);
  await h.waitFrame(95);
  assert.equal(p5.result, undefined, "P4 退出后 P5 成为唯一在途 prompt，后续软额度输出必须转译");
  assert.equal(p5.error?.code, -32042);
  assert.equal(p5.error?.message, NOTICE_LEGACY);
  await waitFor(() => h.quotaStops.some((q) => q.kind === "notice"), "quota-stop notice for P5 after P4 retired");
  await sleep(60);
  assert.equal(h.quotaStops.filter((q) => q.kind === "notice").length, 1);
  assert.equal(h.quotaStops[0]?.sessionId, "native-1");
});

// ---------------------------------------------------------------------------
// 根治 2：hasNewActivityAfterTurn / timelineTurnConsumed 单一权威口径
// ---------------------------------------------------------------------------

function tailOf(entries: TimelineEntry[], agent: Partial<AgentDetail> = {}): TimelineTail {
  return {
    agent: {
      id: "a", provider: "antigravity", status: "idle", archivedAt: null, activeTurn: null, pendingPermissions: [],
      ...agent,
    },
    entries,
  };
}

function shellNotificationEntry(turnId: string | null, seq: number, messageId: string, text = "[System Error] Antigravity 登录正在切换，消息未发送。"): TimelineEntry {
  return {
    turnId,
    seqEnd: seq,
    timestamp: new Date(BASE - 60_000 + seq * 1000).toISOString(),
    item: {
      type: "tool_call",
      name: "agent_errored",
      callId: `${PASEO_PREFIX}${messageId}`,
      detail: { type: "plain_text", text, label: "子会话通知" },
    },
  };
}

test("R263-E1: 闸门拒发零输出空壳回合不算新活动，hasNewActivityAfterTurn 返回 false", () => {
  const lastUserMessageAt = "2026-12-24T11:59:00.000Z";
  const tail = tailOf([
    { turnId: "turn-goal", seqEnd: 10, timestamp: new Date(BASE - 120_000).toISOString(), item: { type: "user_message", clientMessageId: "goal-wake-1", text: "<goal-requirement-wake />" } },
    shellNotificationEntry("turn-paseo-shell", 11, "4b95ee67-gate-shell"),
    { turnId: null, seqEnd: 12, timestamp: new Date(BASE - 50_000).toISOString(), item: { type: "user_message", text: "[System Error] Antigravity 登录正在切换，消息未发送。" } },
  ], { lastUserMessageAt });
  assert.equal(pc.hasNewActivityAfterTurn(tail, "turn-goal"), false, "仅有新 turnId 的零输出通知空壳不得算作新活动");
  assert.equal(pc.hasNewActivityAfterTurn(tail, "turn-goal", lastUserMessageAt), false, "lastUserMessageAt 未变且无真实输出时必须为 false");
});

test("R263-E2: quota-notice/quota-error 登记后遇闸门拒发空壳工具通知，切号落定仍成功续跑且不误写 sentKeys", async () => {
  for (const origin of ["quota-notice", "quota-error"] as const) {
    await withDir(`r263-e2-${origin}-`, async (dir) => {
      const h = makeHarness({ dir, agents: [{ id: "s1", status: "idle" }], currentEmail: "acct-a@example.test" });
      const a = h.agents.get("s1")!;
      a.lastUserMessageAt = "2026-12-24T11:59:00.000Z";
      a.entries = [
        { turnId: "turn-goal", seqEnd: 10, timestamp: new Date(BASE - 120_000).toISOString(), item: { type: "user_message", clientMessageId: "goal-wake-1", text: "<goal-requirement-wake />" } },
      ];
      try {
        await h.engine.initialize();
        await h.engine.recordQuotaStop({
          agentId: "s1", turnId: "turn-goal", origin, nativeIds: ["native-s1"],
          failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
          lastUserMessageAt: a.lastUserMessageAt ?? undefined,
        });
        if (origin === "quota-notice") {
          await h.state.update((draft) => {
            for (const r of draft.pendingResumes) if (r.agentId === "s1" && r.turnId === "turn-goal") r.confirmed = true;
          });
        }
        // 0.8s 后子会话通知撞上切号闸门被拒发（-32000）：时间线只多出带新 turnId 的空壳工具通知与系统错误。
        a.entries.push(
          {
            turnId: "turn-paseo-shell", seqEnd: 20, timestamp: new Date(BASE - 50_000).toISOString(),
            item: { type: "tool_call", name: "agent_errored", callId: `${PASEO_PREFIX}4b95ee67-gate-shell`, detail: { type: "plain_text", text: "[System Error] Antigravity 登录正在切换，消息未发送。" } },
          },
          { turnId: null, seqEnd: 21, timestamp: new Date(BASE - 49_000).toISOString(), item: { type: "user_message", text: "[System Error] Antigravity 登录正在切换，消息未发送。" } },
        );
        assert.equal(pc.hasNewActivityAfterTurn(tailOf(a.entries, { lastUserMessageAt: a.lastUserMessageAt ?? null }), "turn-goal", a.lastUserMessageAt ?? undefined), false, `${origin}: 空壳无输出`);

        await h.engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
        const tx = await h.engine.waitSettled();
        assert.equal(tx?.phase, "ready", `${origin}: switch ready`);
        await h.engine.processResumes();
        assert.equal(h.sent.length, 1, `${origin}: 切号完成后必须成功发出续跑消息，不得删单销账`);
        assert.equal(h.sent[0]?.agentId, "s1");
        assert.equal(h.sent[0]?.text, CONTINUATION_PROMPT);
        assert.equal(h.sent[0]?.messageId, deterministicResumeMessageId("s1", "turn-goal"));
        assert.equal(h.state.current.pendingResumes.some((r) => r.agentId === "s1" && r.turnId === "turn-goal"), false);
        assert.ok(h.state.current.sentKeys.includes(resumeDedupKey("s1", "turn-goal")), `${origin}: 仅在真实发送确认后销账`);
      } finally {
        await h.dispose();
      }
    });
  }
});

test("R263-F1: 真实已消费回合输出/activeTurn/lastUserMessageAt 仍判为新活动并跳过续跑", async () => {
  const lastUserMessageAt = "2026-12-24T11:59:00.000Z";
  const target: TimelineEntry = { turnId: "turn-target", seqEnd: 10, item: { type: "user_message", text: "target" } };
  const scenarios: Array<[string, TimelineTail]> = [
    ["assistant_message", tailOf([target, { turnId: "turn-later", seqEnd: 20, item: { type: "assistant_message" } }], { lastUserMessageAt })],
    ["reasoning", tailOf([target, { turnId: "turn-later", seqEnd: 20, item: { type: "reasoning" } }], { lastUserMessageAt })],
    ["non-message tool_call", tailOf([target, { turnId: "turn-later", seqEnd: 20, item: { type: "tool_call", name: "read_file", callId: "real-tool-1" } }], { lastUserMessageAt })],
    ["turn_completed", tailOf([target, { turnId: "turn-later", seqEnd: 20, item: { type: "turn_completed" } }], { lastUserMessageAt })],
    ["activeTurn changed", tailOf([target], { lastUserMessageAt, activeTurn: { turnId: "turn-other" } })],
    ["lastUserMessageAt changed", tailOf([target], { lastUserMessageAt: "2026-12-24T12:00:30.000Z" })],
  ];
  for (const [label, tail] of scenarios) {
    assert.equal(pc.hasNewActivityAfterTurn(tail, "turn-target", lastUserMessageAt), true, `${label}: 真实后续活动必须返回 true`);
  }
  await withDir("r263-f1-skip-", async (dir) => {
    const h = makeHarness({ dir, agents: [{ id: "s1", status: "idle" }], currentEmail: "acct-a@example.test" });
    const a = h.agents.get("s1")!;
    a.lastUserMessageAt = lastUserMessageAt;
    a.entries = [
      { turnId: "turn-target", seqEnd: 10, item: { type: "user_message", clientMessageId: "target-1", text: "目标消息" } },
      { turnId: "turn-later", seqEnd: 20, item: { type: "assistant_message", text: "已经真实回复" } },
    ];
    try {
      await h.engine.initialize();
      await h.engine.recordQuotaStop({
        agentId: "s1", turnId: "turn-target", origin: "quota-error", nativeIds: ["native-s1"],
        failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10, lastUserMessageAt,
      });
      await h.engine.startSwitch({ accountId: "acct-b", targetEmail: "acct-b@example.test", auto: true });
      const tx = await h.engine.waitSettled();
      assert.equal(tx?.phase, "ready");
      await h.engine.processResumes();
      assert.equal(h.sent.length, 0, "真实已推进的回合不得再自动续跑");
      assert.equal(h.state.current.pendingResumes.some((r) => r.agentId === "s1" && r.turnId === "turn-target"), false);
      assert.ok(h.state.current.sentKeys.includes(resumeDedupKey("s1", "turn-target")));
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 根治 3：Paseo 0.23.x 跨会话通知时间线格式 + blocked-prompts 陈旧滞留防护
// ---------------------------------------------------------------------------

const NOTIFICATION_NAMES = ["agent_errored", "agent_finished", "agent_message", "agent_closed"] as const;

function paseoMessageTag(name: string, messageId: string, extra = `length="12"`): string {
  return `<paseo-message kind="${name}" from-agent="child-agent" message-id="${messageId}" ${extra}/>`;
}

function notificationRecordText(body: string, name: string, messageId: string): string {
  return `${body}\n\n${paseoMessageTag(name, messageId)}`;
}

function notificationToolEntry(
  name: string,
  messageId: string,
  seq: number,
  turnId: string | null,
  detailText: string,
  extra: Partial<TimelineEntry> = {},
): TimelineEntry {
  return {
    turnId,
    seqEnd: seq,
    timestamp: new Date(BASE - 60_000 + seq * 1000).toISOString(),
    ...extra,
    item: {
      type: "tool_call",
      name,
      callId: `${PASEO_PREFIX}${messageId}`,
      detail: { type: "plain_text", text: detailText, label: `来自子会话的 ${name}` },
    },
  };
}

test("R263-G1: Paseo 0.23.x 跨会话通知时间线格式的单一权威辅助函数（尾标签锚定/消息 ID/正文匹配/消费判定）", () => {
  for (const fn of [
    "extractTrailingPaseoMessageMeta", "timelineEntryMessageId", "matchesBlockedPromptTimelineEntry",
    "isPaseoAgentMessageToolCall", "isTurnOutputEntry",
  ]) {
    assert.equal(typeof pc[fn], "function", `必须导出单一权威辅助函数 ${fn}`);
  }
  // extractTrailingPaseoMessageMeta: 仅严格锚定文本末尾的自闭合标签，正文中间引用绝不误匹配。
  const body = "子会话正文：任务完成。";
  const mid = `正文中引用 ${paseoMessageTag("agent_message", "mid-1")} 之后还有正常文字。`;
  assert.equal(pc.extractTrailingPaseoMessageMeta(mid).messageId, undefined, "正文中间标签不得误匹配");
  assert.equal(pc.extractTrailingPaseoMessageMeta(mid).bodyText, mid, "未命中时正文原样返回");
  assert.equal(pc.extractTrailingPaseoMessageMeta(mid).matched, false);
  const noSelfClose = `${body}\n\n<paseo-message kind="agent_message" message-id="bad-1">`;
  assert.equal(pc.extractTrailingPaseoMessageMeta(noSelfClose).messageId, undefined);
  assert.equal(pc.extractTrailingPaseoMessageMeta(noSelfClose).matched, false);
  const wrongName = `${body}\n\n<paseo-messagex kind="agent_message" message-id="bad-2"/>`;
  assert.equal(pc.extractTrailingPaseoMessageMeta(wrongName).messageId, undefined);
  assert.equal(pc.extractTrailingPaseoMessageMeta(wrongName).matched, false);
  for (const trailing of ["", "\n", "\r\n  \n"]) {
    const full = `${body}\n\n${paseoMessageTag("agent_errored", "tail-1")}${trailing}`;
    const meta = pc.extractTrailingPaseoMessageMeta(full);
    assert.equal(meta.matched, true);
    assert.equal(meta.messageId, "tail-1");
    assert.equal(meta.bodyText, body, "剥离尾部标签（含分隔空白）后的正文精确等于 detail.text");
  }
  // 无 message-id 属性的尾部标签也剥离正文，但不得凭空给出 ID。
  const noId = `${body}\n\n<paseo-message kind="agent_message" from-agent="x"/>`;
  assert.equal(pc.extractTrailingPaseoMessageMeta(noId).matched, true);
  assert.equal(pc.extractTrailingPaseoMessageMeta(noId).messageId, undefined);
  assert.equal(pc.extractTrailingPaseoMessageMeta(noId).bodyText, body);

  // timelineEntryMessageId：user_message 取 clientMessageId ?? messageId；通知工具取 callId 去掉前缀，空时兜底 providerMessageId。
  assert.equal(pc.timelineEntryMessageId({ seqEnd: 1, item: { type: "user_message", clientMessageId: "client-1", messageId: "server-1", text: "x" } }), "client-1");
  assert.equal(pc.timelineEntryMessageId({ seqEnd: 1, item: { type: "user_message", messageId: "server-1", text: "x" } }), "server-1");
  for (const name of NOTIFICATION_NAMES) {
    const e = notificationToolEntry(name, `id-${name}`, 2, "t", body);
    assert.equal(pc.isPaseoAgentMessageToolCall(e.item), true, name);
    assert.equal(pc.timelineEntryMessageId(e), `id-${name}`, name);
    assert.equal(pc.matchesBlockedPromptTimelineEntry(e, notificationRecordText(body, name, `id-${name}`)), true, `${name}: 尾标签 message-id 与 detail 正文双证据匹配`);
  }
  // R1/O2：四类实测通知名均按名称白名单识别（无前缀历史行也防御）；非通知名仅 callId 前缀识别。
  for (const name of NOTIFICATION_NAMES) {
    assert.equal(pc.isPaseoAgentMessageToolCall({ type: "tool_call", name, callId: "plain-call" }), true, `${name} 名称白名单`);
  }
  assert.equal(pc.timelineEntryMessageId({ seqEnd: 1, providerMessageId: "prov-fallback", item: { type: "tool_call", name: "agent_message", callId: "not-prefixed" } }), "prov-fallback");
  assert.equal(pc.timelineEntryMessageId({ seqEnd: 1, providerMessageId: "prov-fallback", item: { type: "tool_call", name: "agent_finished", callId: `${PASEO_PREFIX}` } }), "prov-fallback");
  assert.equal(pc.timelineEntryMessageId({ seqEnd: 1, item: { type: "tool_call", name: "read_file", callId: "call-1" } }), undefined);
  assert.equal(pc.isPaseoAgentMessageToolCall({ type: "assistant_message", name: "agent_message" }), false);
  // 运行期真实 providerMessageId 兜底 + originalMessageId 精确匹配（即使 callId 前缀后为空/正文不同）。
  const providerOnly = { turnId: "t", seqEnd: 5, providerMessageId: "prov-1", item: { type: "tool_call", name: "agent_closed", callId: `${PASEO_PREFIX}`, detail: { type: "plain_text", text: "different" } } };
  assert.equal(pc.timelineEntryMessageId(providerOnly), "prov-1");
  assert.equal(pc.matchesBlockedPromptTimelineEntry(providerOnly, "unrelated record text", "prov-1"), true, "① originalMessageId 精确匹配");
  assert.equal(pc.matchesBlockedPromptTimelineEntry(providerOnly, "unrelated record text", "prov-2"), false);
  // ③ providerPromptText 精确相等。④ plain_text 的 text 精确等于 recordText 或剥离尾标签后的 bodyText；非 plain_text 不凭正文匹配。
  const byProviderPrompt = { ...notificationToolEntry("agent_finished", "different-call-id", 6, "t", "ignored detail"), providerPromptText: body };
  assert.equal(pc.matchesBlockedPromptTimelineEntry(byProviderPrompt, body), true, "③ providerPromptText 精确相等（record 无 ID 时不冲突）");
  assert.equal(pc.matchesBlockedPromptTimelineEntry({ ...notificationToolEntry("agent_errored", "id", 7, "t", body) }, body), true, "④ detail.text 精确等于 recordText");
  const nonPlain = { turnId: "t", seqEnd: 8, item: { type: "tool_call", name: "agent_message", callId: `${PASEO_PREFIX}other-id`, detail: { type: "markdown", text: body } } };
  assert.equal(pc.matchesBlockedPromptTimelineEntry(nonPlain, body), false, "非 plain_text 不得凭 detail.text 匹配");
  // user_message 保持精确文本/providerPromptText/originalMessageId 匹配。
  const userEntry: TimelineEntry = { turnId: "t", seqEnd: 9, item: { type: "user_message", clientMessageId: "orig-1", text: "通知原文" } };
  assert.equal(pc.matchesBlockedPromptTimelineEntry(userEntry, "通知原文"), true);
  assert.equal(pc.matchesBlockedPromptTimelineEntry(userEntry, "通知原文（另一条）"), false);
  assert.equal(pc.matchesBlockedPromptTimelineEntry(userEntry, "完全不同", "orig-1"), true);
  assert.equal(pc.matchesBlockedPromptTimelineEntry({ ...userEntry, providerPromptText: "带尾标签全文" }, "带尾标签全文"), true);

  // isTurnOutputEntry / timelineTurnConsumed / timelineHasMessageId / gateBlockedAlreadyRedelivered。
  assert.equal(pc.isTurnOutputEntry({ seqEnd: 1, item: { type: "assistant_message" } }), true);
  assert.equal(pc.isTurnOutputEntry({ seqEnd: 1, item: { type: "reasoning" } }), true);
  assert.equal(pc.isTurnOutputEntry({ seqEnd: 1, item: { type: "turn_completed" } }), true);
  assert.equal(pc.isTurnOutputEntry({ seqEnd: 1, item: { type: "tool_call", name: "read_file", callId: "c1" } }), true);
  for (const name of NOTIFICATION_NAMES) {
    assert.equal(pc.isTurnOutputEntry({ seqEnd: 1, item: { type: "tool_call", name, callId: `${PASEO_PREFIX}x` } }), false, `${name} 是跨会话通知输入不是助手输出`);
    const messageId = `consumed-${name}`;
    const note = notificationToolEntry(name, messageId, 10, "turn-note", body);
    const consumedTail = tailOf([note, { turnId: "turn-note", seqEnd: 11, item: { type: "assistant_message", text: "真实回复" } }]);
    assert.equal(pc.timelineTurnConsumed(consumedTail, "turn-note", 10), true, `${name}: turn consumed by real output`);
    assert.equal(pc.timelineHasMessageId(consumedTail, messageId), true, `${name}: timelineHasMessageId 兼容全部通知名`);
    assert.equal(pc.gateBlockedAlreadyRedelivered(consumedTail, { text: notificationRecordText(body, name, messageId), originalMessageId: messageId, timelineSeqEnd: 9 }), true, `${name}: gateBlockedAlreadyRedelivered 兼容通知工具`);
    assert.equal(pc.gateBlockedAlreadyRedelivered(consumedTail, { text: notificationRecordText(body, name, messageId), originalMessageId: messageId, timelineSeqEnd: 10 }), false, `${name}: 不早于拒发边界`);
    const unconsumedTail = tailOf([note]);
    assert.equal(pc.timelineTurnConsumed(unconsumedTail, "turn-note", 10), false, `${name}: 零输出空壳未消费`);
    assert.equal(pc.timelineHasMessageId(unconsumedTail, messageId), false, `${name}: 空壳不算已发送确认`);
    assert.equal(pc.gateBlockedAlreadyRedelivered(unconsumedTail, { text: notificationRecordText(body, name, messageId), originalMessageId: messageId, timelineSeqEnd: 9 }), false, `${name}: 空壳不算已重投递`);
    assert.equal(pc.timelineHasMessageId(tailOf([note], { activeTurn: { turnId: "turn-note" } }), messageId), true, `${name}: activeTurn 同回合视为在途`);
  }
});

test("R263-G2: 四类跨会话通知在超过 2500 行长会话中第 1 页精准定位，长 ID 安全写入，切号后补发且防重", async () => {
  for (const name of NOTIFICATION_NAMES) {
    await withDir(`r263-g2-${name}-`, async (dir) => {
      const messageId = `paseo-notify-${name}-${"a".repeat(140)}`;
      assert.ok(messageId.length > 128 && messageId.length <= 256, "测试 ID >128 且 <=256");
      const body = `子会话通知正文（${name}）：请继续处理。`;
      const recordText = notificationRecordText(body, name, messageId);
      const entries: HistoryEntry[] = [];
      let seq = 0;
      for (let i = 0; i < 1300; i++) {
        entries.push(entry(++seq, `turn-old-${i}`, { type: "user_message", text: `历史消息 ${i}`, clientMessageId: `old-${i}` }));
        entries.push(entry(++seq, `turn-old-${i}`, { type: "assistant_message", text: `历史回复 ${i}` }));
      }
      assert.ok(entries.length > 2500, "夹具必须超过 2500 行");
      const notifySeq = ++seq;
      entries.push({
        ...entry(notifySeq, `turn-notify-${name}`, {
          type: "tool_call",
          name,
          callId: `${PASEO_PREFIX}${messageId}`,
          detail: { type: "plain_text", text: body, label: `来自子会话的 ${name}` },
        }),
        providerMessageId: messageId,
      });
      entries.push({
        turnId: null,
        seqStart: ++seq,
        seqEnd: seq,
        timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
        item: { type: "user_message", text: "[System Error] Antigravity 登录正在切换，消息未发送。" },
      });
      const host = new BoundedTimelineHost().setHistory("s1", entries, makeAgentDetail("s1", { status: "idle" }));
      const client = makeTimelineClient(host, "0.23.0");
      const acked: string[] = [];
      const sent: Array<{ agentId: string; messageId: string; text: string }> = [];
      let nextSeq = seq;
      const h = makeHarness({
        dir,
        agents: [{ id: "s1", status: "idle" }],
        currentEmail: "acct-a@example.test",
        depsOverrides: {
          fetchTailTimeline: (id, options) => client.fetchTailTimeline(id, options as any),
          sendResumeMessage: async (agentId, messageIdOut, text) => {
            sent.push({ agentId, messageId: messageIdOut, text });
            const turnId = `turn-resume-${messageIdOut}`;
            entries.push({ ...entry(++nextSeq, turnId, { type: "user_message", clientMessageId: messageIdOut, text }) });
            entries.push({ ...entry(++nextSeq, turnId, { type: "assistant_message", text: "闸门消息已补发完成" }) });
          },
          blockedPromptSpool: {
            read: async () => [{
              file: `spool-${name}.json`,
              record: {
                version: 1, blockedId: `blocked-${name}`, agentId: "s1", sessionId: "native-s1",
                method: "session/prompt", at: BASE, seq: 1, text: recordText,
              },
            }],
            ack: async (files) => { acked.push(...files); },
          },
        },
      });
      const good = h.quotas.get("acct-b")!;
      assert.ok(good, "acct-b positive quota fixture");
      h.quotas.set("acct-a", good);
      try {
        await h.engine.initialize();
        const row = h.state.current.pendingResumes[0];
        assert.ok(row, `${name}: 必须成功入账而非被截断卡死`);
        assert.equal(row.origin, "gate-blocked");
        assert.equal(row.dispatchState, "pending");
        assert.equal(row.timelineSeqEnd, notifySeq, `${name}: 精准定位 timelineSeqEnd`);
        assert.equal(row.originalMessageId, messageId, `${name}: >128 字符长 ID 完整写入`);
        assert.equal(row.modelId, "gemini-4-neon");
        assert.deepEqual(acked, [`spool-${name}.json`], `${name}: 入账后 ack 清理 spool`);
        assert.equal(host.servicePagesCalls.length, 1, `${name}: 第 1 页 evidence 即命中，不得扫爆 2000 行截断保护`);
        await h.engine.processResumes();
        assert.equal(sent.length, 1, `${name}: 切号后必须成功补发一次`);
        assert.equal(sent[0]?.agentId, "s1");
        assert.equal(sent[0]?.text, recordText, `${name}: 原样补发完整 record.text`);
        assert.equal(h.state.current.pendingResumes.length, 0);
        assert.ok(h.state.current.sentKeys.includes(resumeDedupKey("s1", `gate:blocked-${name}`)));
        const fullTail: TimelineTail = { agent: host.histories.get("s1")!.agent, entries };
        assert.equal(pc.timelineHasMessageId(fullTail, sent[0]!.messageId), true, `${name}: 已补发消息被 timelineHasMessageId 确认`);
        assert.equal(pc.gateBlockedAlreadyRedelivered(fullTail, { text: recordText, originalMessageId: messageId, timelineSeqEnd: notifySeq }), true, `${name}: 已补发消息被 gateBlockedAlreadyRedelivered 防重`);
        await h.engine.processResumes();
        assert.equal(sent.length, 1, `${name}: 后续轮次绝不重复补发`);
      } finally {
        await h.dispose();
      }
    });
  }
});

test("R263-G3: 超过 256 字符的跨会话通知 ID 被安全守卫省略 originalMessageId，不触发 Zod 校验失败卡死入账", async () => {
  await withDir("r263-g3-overlong-", async (dir) => {
    const messageId = `paseo-overlong-${"b".repeat(300)}`;
    assert.ok(messageId.length > 256);
    const body = "超长 ID 的子会话通知正文。";
    const recordText = notificationRecordText(body, "agent_closed", messageId);
  const acked: string[] = [];
  const sent: Array<{ agentId: string; messageId: string; text: string }> = [];
  let a: AgentDetail & { entries: TimelineEntry[] };
  const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      currentEmail: "acct-a@example.test",
      depsOverrides: {
        blockedPromptSpool: {
          read: async () => [{
            file: "spool-overlong.json",
            record: { version: 1, blockedId: "blocked-overlong", agentId: "s1", sessionId: "native-s1", method: "session/prompt", at: BASE, seq: 1, text: recordText },
          }],
          ack: async (files) => { acked.push(...files); },
        },
        sendResumeMessage: async (agentId, messageIdOut, text) => {
          sent.push({ agentId, messageId: messageIdOut, text });
          const turnId = `turn-resume-${messageIdOut}`;
          a.entries.push(
            { turnId, seqEnd: 11, item: { type: "user_message", clientMessageId: messageIdOut, text } },
            { turnId, seqEnd: 12, item: { type: "assistant_message" } },
          );
        },
      },
    });
    const good = h.quotas.get("acct-b")!;
    h.quotas.set("acct-a", good);
    a = h.agents.get("s1")!;
    a.entries = [
      notificationToolEntry("agent_closed", messageId, 10, "turn-overlong", body),
    ];
    try {
      await h.engine.initialize();
      const row = h.state.current.pendingResumes[0];
      assert.ok(row, "超长 ID 通知仍应正常入账，不得因 Zod 校验失败永久滞留 spool");
      assert.equal(row.timelineSeqEnd, 10);
      assert.equal(row.originalMessageId, undefined, "仅长度 <=256 才写入 originalMessageId");
      assert.equal(row.origin, "gate-blocked");
      assert.deepEqual(acked, ["spool-overlong.json"]);
      await h.engine.processResumes();
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.text, recordText);
      assert.equal(h.state.current.pendingResumes.length, 0);
    } finally {
      await h.dispose();
    }
  });
});

function staleFixture(options: {
  blockedId: string;
  recordAt: number;
  name?: string;
  messageId?: string;
  body?: string;
  entries: TimelineEntry[];
  agent?: AgentDetail | null;
}): { recordText: string; file: string; record: any } {
  const name = options.name ?? "agent_errored";
  const messageId = options.messageId ?? `stale-msg-${options.blockedId}`;
  const body = options.body ?? "子会话历史通知正文：绝不应轰炸已推进会话";
  const recordText = notificationRecordText(body, name, messageId);
  return {
    recordText,
    file: `spool-${options.blockedId}.json`,
    record: {
      version: 1, blockedId: options.blockedId, agentId: "s1", sessionId: "native-s1",
      method: "session/prompt", at: options.recordAt, seq: 1, text: recordText,
    },
  };
}

test("R263-H1: 超过 30 分钟的陈旧 spool 在有后续真实消费活动或会话已归档/不存在时被 ack 清理并仅记脱敏日志", async () => {
  const ageMs = 31 * 60_000;
  for (const scenario of ["progressed", "archived", "gone"] as const) {
    await withDir(`r263-h1-${scenario}-`, async (dir) => {
      const messageId = `stale-${scenario}-msg`;
      const body = "子会话历史通知正文：已推进会话绝不应被陈旧 spool 轰炸。";
      const recordAt = BASE - ageMs;
      const notified = notificationToolEntry("agent_errored", messageId, 10, "turn-rejected", body, { timestamp: new Date(BASE - 40 * 60_000).toISOString() });
      const entries: TimelineEntry[] = scenario === "progressed"
        ? [
            notified,
            { turnId: "turn-later", seqEnd: 20, timestamp: new Date(BASE - 10 * 60_000).toISOString(), item: { type: "user_message", clientMessageId: "later-user", text: "后来的人工消息" } },
            { turnId: "turn-later", seqEnd: 21, timestamp: new Date(BASE - 10 * 60_000 + 500).toISOString(), item: { type: "assistant_message", text: "后来的真实回复" } },
          ]
        : [notified];
      const fixture = staleFixture({ blockedId: `blocked-stale-${scenario}`, recordAt, messageId, body, entries });
      const acked: string[] = [];
      let spoolEntries = [{ file: fixture.file, record: fixture.record }];
      const warnings: string[] = [];
      const originalWarn = console.warn;
      let h: ReturnType<typeof makeHarness> | null = null;
      try {
        h = makeHarness({
          dir,
          agents: [{ id: "s1", status: "idle" }],
          currentEmail: "acct-a@example.test",
          depsOverrides: {
            fetchTailTimeline: async () => {
              if (scenario === "archived") {
                return { agent: { ...h!.agents.get("s1")!, archivedAt: new Date(BASE - 5 * 60_000).toISOString() }, entries, complete: true, truncated: false };
              }
              if (scenario === "gone") return { agent: null, entries: [], complete: true, truncated: false };
              return { agent: h!.agents.get("s1")!, entries, complete: true, truncated: false };
            },
            blockedPromptSpool: {
              read: async () => [...spoolEntries],
              ack: async (files) => {
                acked.push(...files);
                spoolEntries = spoolEntries.filter((entry) => !files.includes(entry.file));
              },
            },
          },
        });
        const good = h.quotas.get("acct-b")!;
        h.quotas.set("acct-a", good);
        console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
        await h.engine.initialize();
        assert.equal(h.state.current.pendingResumes.length, 0, `${scenario}: 陈旧且有后续进展/归档/不存在不得入队补发`);
        assert.equal(h.state.current.sentKeys.length, 0, `${scenario}: 不得误写 sentKeys`);
        assert.deepEqual(acked, [fixture.file], `${scenario}: 立即 ack 清理陈旧 spool 文件`);
        await h.engine.processResumes();
        assert.equal(h.sent.length, 0, `${scenario}: 绝不补发打扰已经推进/归档/不存在的会话`);
        const staleLogs = warnings.filter((line) => line.includes("gate-blocked stale dropped"));
        assert.equal(staleLogs.length, 1, `${scenario}: 记录一条脱敏陈旧清理日志`);
        const payload = JSON.parse(staleLogs[0]!.slice(staleLogs[0]!.indexOf("{")));
        assert.deepEqual(Object.keys(payload).sort(), ["ageMs", "agentId", "blockedId"], `${scenario}: 日志仅 agentId/blockedId/ageMs`);
        assert.equal(payload.agentId, "s1");
        assert.equal(payload.blockedId, `blocked-stale-${scenario}`);
        assert.equal(payload.ageMs, ageMs);
        assert.ok(!staleLogs[0]!.includes(body) && !staleLogs[0]!.includes("@") && !staleLogs[0]!.includes("first@example"), `${scenario}: 日志零正文零邮箱`);
      } finally {
        console.warn = originalWarn;
        await h?.dispose();
      }
    });
  }
});

test("R263-H2: 超过 30 分钟但会话一直闲置未推进的 spool 转 needs-user-check，不静默丢弃也不自动补发", async () => {
  await withDir("r263-h2-idle-", async (dir) => {
    const ageMs = 31 * 60_000;
    const recordAt = BASE - ageMs;
    const messageId = "stale-idle-msg";
    const body = "子会话历史通知正文：会话一直闲置，不得突然冷启动轰炸。";
    const notified = notificationToolEntry("agent_finished", messageId, 10, "turn-rejected", body, { timestamp: new Date(BASE - 40 * 60_000).toISOString() });
    const fixture = staleFixture({ blockedId: "blocked-stale-idle", recordAt, name: "agent_finished", messageId, body, entries: [notified] });
    const acked: string[] = [];
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      currentEmail: "acct-a@example.test",
      depsOverrides: {
        blockedPromptSpool: {
          read: async () => [{ file: fixture.file, record: fixture.record }],
          ack: async (files) => { acked.push(...files); },
        },
      },
    });
    const good = h.quotas.get("acct-b")!;
    h.quotas.set("acct-a", good);
    h.agents.get("s1")!.entries = [notified];
    try {
      await h.engine.initialize();
      const row = h.state.current.pendingResumes[0];
      assert.ok(row, "超时闲置消息必须登记保留，不得静默丢弃");
      assert.equal(row.origin, "gate-blocked");
      assert.equal(row.dispatchState, "needs-user-check");
      assert.equal(row.gateUndeliverable, true);
      assert.equal(row.lastError, "闸门拒绝消息滞留已超过 30 分钟，已转人工确认，未自动补发");
      assert.equal(row.text, fixture.recordText);
      assert.equal(row.timelineSeqEnd, 10);
      assert.equal(row.originalMessageId, messageId);
      assert.deepEqual(acked, [fixture.file], "登记 needs-user-check 后 ack 清理 spool");
      await h.engine.processResumes();
      assert.equal(h.sent.length, 0, "不得自动补发冷启动轰炸闲置会话");
      assert.equal(h.state.current.pendingResumes.length, 1, "人工确认前条目保留");
      assert.equal(h.state.current.pendingResumes[0]?.dispatchState, "needs-user-check");
      await h.engine.retryNeedsUserCheck("s1");
      assert.equal(h.sent.length, 0, "gateUndeliverable 条目不得被自动重试重置为补发");
      assert.equal(h.state.current.pendingResumes[0]?.dispatchState, "needs-user-check");
    } finally {
      await h.dispose();
    }
  });
});

test("R263-H3: 30 分钟内的新鲜 spool 照常登记补发", async () => {
  await withDir("r263-h3-fresh-", async (dir) => {
    const ageMs = 5 * 60_000;
    const recordAt = BASE - ageMs;
    const messageId = "fresh-msg";
    const body = "子会话新鲜通知正文：照常补发。";
    const notified = notificationToolEntry("agent_errored", messageId, 10, "turn-fresh", body, { timestamp: new Date(BASE - ageMs - 1000).toISOString() });
    const fixture = staleFixture({ blockedId: "blocked-fresh", recordAt, messageId, body, entries: [notified] });
    const acked: string[] = [];
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      currentEmail: "acct-a@example.test",
      depsOverrides: {
        blockedPromptSpool: {
          read: async () => [{ file: fixture.file, record: fixture.record }],
          ack: async (files) => { acked.push(...files); },
        },
      },
    });
    const good = h.quotas.get("acct-b")!;
    h.quotas.set("acct-a", good);
    h.agents.get("s1")!.entries = [notified];
    try {
      await h.engine.initialize();
      const row = h.state.current.pendingResumes[0];
      assert.ok(row, "新鲜拒绝消息正常登记");
      assert.equal(row.dispatchState, "pending");
      assert.equal(row.gateUndeliverable, undefined);
      assert.equal(row.lastError, undefined);
      assert.equal(row.timelineSeqEnd, 10);
      assert.equal(row.originalMessageId, messageId);
      assert.deepEqual(acked, [fixture.file]);
      await h.engine.processResumes();
      assert.equal(h.sent.length, 1, "新鲜 spool 完全照常补发");
      assert.equal(h.sent[0]?.agentId, "s1");
      assert.equal(h.sent[0]?.text, fixture.recordText);
      assert.equal(h.state.current.pendingResumes.length, 0);
      assert.ok(h.state.current.sentKeys.includes(resumeDedupKey("s1", "gate:blocked-fresh")));
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// R263 R1 跨机独立终审收口：M1–M4 / S1–S4 / O2 集中根治回归
// ---------------------------------------------------------------------------

const GATE_TTL_MS = 30 * 60_000;
const ROLLBACK_ERROR = "闸门拒绝消息时间戳晚于当前系统时间，已转人工确认，未自动补发";

test("R263-R1-M1: 陈旧记录在时间线读取失败或窗口截断（含 truncated_with_match）时严格 fail-closed 保留 spool，不登记 pending 不 ack 不写 sentKeys", async () => {
  for (const variant of ["tail-null", "truncated_with_match", "truncated_without_match"] as const) {
    await withDir(`r263-r1-m1-${variant}-`, async (dir) => {
      const recordAt = BASE - GATE_TTL_MS - 60_000;
      const messageId = `m1-${variant}-msg`;
      const body = "M1 陈旧通知正文：时间线不可用时必须 fail-closed。";
      const notified = notificationToolEntry("agent_errored", messageId, 10, "turn-rejected", body, { timestamp: new Date(BASE - GATE_TTL_MS - 120_000).toISOString() });
      const fixture = staleFixture({ blockedId: `blocked-m1-${variant}`, recordAt, messageId, body, entries: [notified] });
      let spoolEntries = [{ file: fixture.file, record: fixture.record }];
      const theFile = fixture.file;
      const acked: string[] = [];
      let h: ReturnType<typeof makeHarness> | null = null;
      try {
        h = makeHarness({
          dir,
          agents: [{ id: "s1", status: "idle" }],
          currentEmail: "acct-a@example.test",
          depsOverrides: {
            fetchTailTimeline: async () => {
              if (variant === "tail-null") throw new Error("timeline read failed");
              return {
                agent: h!.agents.get("s1")!,
                entries: variant === "truncated_with_match" ? [notified] : [],
                complete: false,
                truncated: true,
                stopReason: "max-entries" as const,
              };
            },
            blockedPromptSpool: {
              read: async () => [...spoolEntries],
              ack: async (files) => {
                acked.push(...files);
                spoolEntries = spoolEntries.filter((entry) => !files.includes(entry.file));
              },
            },
          },
        });
        const good = h.quotas.get("acct-b")!;
        h.quotas.set("acct-a", good);
        await h.engine.initialize();
        assert.equal(h.state.current.pendingResumes.length, 0, `${variant}: 不得登记可投递 pending 或人工项`);
        assert.equal(h.state.current.sentKeys.length, 0, `${variant}: 不得写 sentKeys`);
        assert.deepEqual(acked, [], `${variant}: 不得 ack spool`);
        assert.deepEqual(spoolEntries.map((entry) => entry.file), [theFile], `${variant}: 持久 spool 原样保留等待后续完整读`);
        await h.engine.processResumes();
        assert.equal(h.sent.length, 0, `${variant}: 不得补发`);
        assert.equal(h.state.current.pendingResumes.length, 0);
        assert.deepEqual(acked, [], `${variant}: 后续轮次读取仍失败时继续保留 spool`);
        assert.equal(spoolEntries.length, 1);
      } finally {
        await h?.dispose();
      }
    });
  }
});

test("R263-R1-M1b: #processGateBlockedResume 时间线读取失败时保留待补发，绝不误写 sentKeys 冒充已送达", async () => {
  await withDir("r263-r1-m1b-", async (dir) => {
    let fail = true;
    let h: ReturnType<typeof makeHarness> | null = null;
    h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      currentEmail: "acct-a@example.test",
      depsOverrides: {
        fetchTailTimeline: async () => {
          if (fail) throw new Error("transient timeline read failure");
          const agent = h!.agents.get("s1")!;
          return { agent, entries: agent.entries };
        },
      },
    });
    const good = h.quotas.get("acct-b")!;
    h.quotas.set("acct-a", good);
    const turnId = "gate:blocked-m1b";
    const messageId = deterministicResumeMessageId("s1", turnId);
    try {
      await h.state.load();
      await h.state.update((draft) => {
        draft.pendingResumes.push({
          agentId: "s1",
          turnId,
          origin: "gate-blocked",
          nativeIds: ["native-s1"],
          timelineSeqEnd: 10,
          createdAt: BASE,
          confirmed: true,
          dispatchState: "pending",
          messageId,
          text: "闸门拒绝待补发的真实消息",
          gateSeq: 1,
        });
      });
      await h.engine.initialize();
      await h.engine.processResumes();
      const retained = h.state.current.pendingResumes.find((r) => r.agentId === "s1" && r.turnId === turnId);
      assert.ok(retained, "读取失败必须保留待补发条目");
      assert.equal(retained.dispatchState, "pending", "不得因读取失败改写为已送达/人工项");
      assert.equal(h.sent.length, 0, "读取失败不得发送");
      assert.equal(h.state.current.sentKeys.includes(resumeDedupKey("s1", turnId)), false, "绝不能写 sentKeys 冒充已送达");
      await h.engine.processResumes();
      assert.ok(h.state.current.pendingResumes.some((r) => r.turnId === turnId), "持续读取失败仍保留待补发");
      assert.equal(h.sent.length, 0);
      // 后续读取恢复：保留的待补发仍可按原两阶段协议恰好发送一次。
      fail = false;
      await h.engine.processResumes();
      assert.equal(h.sent.length, 1, "读取恢复后待补发仍可正常发送");
      assert.equal(h.sent[0]?.text, "闸门拒绝待补发的真实消息");
      assert.equal(h.state.current.pendingResumes.some((r) => r.turnId === turnId), false);
      assert.ok(h.state.current.sentKeys.includes(resumeDedupKey("s1", turnId)), "仅在真实发送确认后写 sentKeys");
    } finally {
      await h.dispose();
    }
  });
});

test("R263-R1-M2a: TTL 边界——now === record.at（新鲜）与 now === record.at + TTL（边界仍新鲜）均照常登记并补发", async () => {
  assert.equal(GATE_TTL_MS, 30 * 60_000);
  for (const ageMs of [0, GATE_TTL_MS]) {
    await withDir(`r263-r1-m2a-${ageMs}-`, async (dir) => {
      const recordAt = BASE - ageMs;
      const messageId = `m2a-${ageMs}-msg`;
      const body = `M2a 边界通知正文（age=${ageMs}）`;
      const notified = notificationToolEntry("agent_errored", messageId, 10, "turn-boundary", body, { timestamp: new Date(BASE - ageMs - 1000).toISOString() });
      const fixture = staleFixture({ blockedId: `blocked-m2a-${ageMs}`, recordAt, messageId, body, entries: [notified] });
      let spoolEntries = [{ file: fixture.file, record: fixture.record }];
      const acked: string[] = [];
      const sent: Array<{ agentId: string; messageId: string; text: string }> = [];
      let h: ReturnType<typeof makeHarness> | null = null;
      h = makeHarness({
        dir,
        agents: [{ id: "s1", status: "idle" }],
        currentEmail: "acct-a@example.test",
        depsOverrides: {
          fetchTailTimeline: async () => {
            const agent = h!.agents.get("s1")!;
            return { agent, entries: agent.entries, complete: true, truncated: false };
          },
          sendResumeMessage: async (agentId, messageId, text) => {
            sent.push({ agentId, messageId, text });
            const agent = h!.agents.get("s1")!;
            const turnId = `turn-resume-${messageId}`;
            const base = agent.entries.length >= 2 ? 900 + agent.entries.length : 900;
            agent.entries.push(
              { turnId, seqEnd: base, item: { type: "user_message", clientMessageId: messageId, text } },
              { turnId, seqEnd: base + 1, item: { type: "assistant_message" } },
            );
          },
          blockedPromptSpool: {
            read: async () => [...spoolEntries],
            ack: async (files) => {
              acked.push(...files);
              spoolEntries = spoolEntries.filter((entry) => !files.includes(entry.file));
            },
          },
        },
      });
      const good = h.quotas.get("acct-b")!;
      h.quotas.set("acct-a", good);
      h.agents.get("s1")!.entries = [notified];
      try {
        await h.engine.initialize();
        const row = h.state.current.pendingResumes[0];
        assert.ok(row, `age=${ageMs}: 边界内必须正常登记`);
        assert.equal(row.dispatchState, "pending", `age=${ageMs}: 仍为可投递 pending`);
        assert.equal(row.gateUndeliverable, undefined);
        assert.deepEqual(acked, [fixture.file]);
        await h.engine.processResumes();
        assert.equal(sent.length, 1, `age=${ageMs}: 边界内照常补发`);
        assert.equal(sent[0]?.text, fixture.recordText);
        assert.equal(h.state.current.pendingResumes.length, 0);
      } finally {
        await h.dispose();
      }
    });
  }
});

test("R263-R1-M2b: TTL 边界——now === record.at + TTL + 1（超时）且会话闲置时转 needs-user-check，不自动补发", async () => {
  await withDir("r263-r1-m2b-", async (dir) => {
    const recordAt = BASE - GATE_TTL_MS - 1;
    const messageId = "m2b-timeout-msg";
    const body = "M2b 刚好超过 TTL 的闲置通知正文";
    const notified = notificationToolEntry("agent_finished", messageId, 10, "turn-idle", body, { timestamp: new Date(recordAt - 1000).toISOString() });
    const fixture = staleFixture({ blockedId: "blocked-m2b-timeout", recordAt, name: "agent_finished", messageId, body, entries: [notified] });
    const acked: string[] = [];
    let h: ReturnType<typeof makeHarness> | null = null;
    h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      currentEmail: "acct-a@example.test",
      depsOverrides: {
        fetchTailTimeline: async () => ({ agent: h!.agents.get("s1")!, entries: [notified], complete: true, truncated: false }),
        blockedPromptSpool: {
          read: async () => [{ file: fixture.file, record: fixture.record }],
          ack: async (files) => { acked.push(...files); },
        },
      },
    });
    const good = h.quotas.get("acct-b")!;
    h.quotas.set("acct-a", good);
    try {
      await h.engine.initialize();
      const row = h.state.current.pendingResumes[0];
      assert.ok(row, "超时 1ms 即进入人工确认，不得静默丢弃");
      assert.equal(row.dispatchState, "needs-user-check");
      assert.equal(row.gateUndeliverable, true);
      assert.equal(row.lastError, "闸门拒绝消息滞留已超过 30 分钟，已转人工确认，未自动补发");
      assert.deepEqual(acked, [fixture.file]);
      await h.engine.processResumes();
      assert.equal(h.sent.length, 0, "超时闲置条目绝不自动补发");
      assert.equal(h.state.current.sentKeys.length, 0);
      assert.equal(h.state.current.pendingResumes[0]?.dispatchState, "needs-user-check");
    } finally {
      await h.dispose();
    }
  });
});

test("R263-R1-M2c: 时钟回拨（now < record.at）走同一守卫——读取失败保留 spool、完整闲置转人工（专属提示）、完整已推进/归档 ack 清理", async () => {
  const futureRecordAt = BASE + 60_000;
  for (const scenario of ["tail-null", "idle", "progressed", "archived"] as const) {
    await withDir(`r263-r1-m2c-${scenario}-`, async (dir) => {
      const messageId = `m2c-${scenario}-msg`;
      const body = `M2c 时钟回拨场景 ${scenario} 的通知正文`;
      const notified = notificationToolEntry("agent_errored", messageId, 10, "turn-rejected", body, { timestamp: new Date(BASE - 30_000).toISOString() });
      const entries: TimelineEntry[] = scenario === "progressed"
        ? [notified, { turnId: "turn-progressed", seqEnd: 21, timestamp: new Date(BASE - 10_000).toISOString(), item: { type: "assistant_message", text: "真实后续输出" } }]
        : [notified];
      const fixture = staleFixture({ blockedId: `blocked-m2c-${scenario}`, recordAt: futureRecordAt, messageId, body, entries });
      let spoolEntries = [{ file: fixture.file, record: fixture.record }];
      const acked: string[] = [];
      const warnings: string[] = [];
      const originalWarn = console.warn;
      let h: ReturnType<typeof makeHarness> | null = null;
      try {
        h = makeHarness({
          dir,
          agents: [{ id: "s1", status: "idle" }],
          currentEmail: "acct-a@example.test",
          depsOverrides: {
            fetchTailTimeline: async () => {
              if (scenario === "tail-null") throw new Error("timeline unavailable during clock rollback");
              const baseAgent = h!.agents.get("s1")!;
              if (scenario === "archived") return { agent: { ...baseAgent, archivedAt: new Date(BASE - 1000).toISOString() }, entries, complete: true, truncated: false };
              return { agent: baseAgent, entries, complete: true, truncated: false };
            },
            blockedPromptSpool: {
              read: async () => [...spoolEntries],
              ack: async (files) => {
                acked.push(...files);
                spoolEntries = spoolEntries.filter((entry) => !files.includes(entry.file));
              },
            },
          },
        });
        const good = h.quotas.get("acct-b")!;
        h.quotas.set("acct-a", good);
        console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
        await h.engine.initialize();
        if (scenario === "tail-null") {
          assert.equal(h.state.current.pendingResumes.length, 0, "回拨+时间线读取失败必须 fail-closed 不登记 pending");
          assert.equal(h.state.current.sentKeys.length, 0);
          assert.deepEqual(acked, [], "不得 ack spool");
          assert.equal(spoolEntries.length, 1, "保留持久 spool 等待时钟/时间线恢复");
          await h.engine.processResumes();
          assert.equal(h.sent.length, 0);
          assert.equal(spoolEntries.length, 1);
        } else if (scenario === "idle") {
          const row = h.state.current.pendingResumes[0];
          assert.ok(row, "回拨+完整闲置必须转人工登记，不得按负年龄新鲜 pending 放行");
          assert.equal(row.dispatchState, "needs-user-check");
          assert.equal(row.gateUndeliverable, true);
          assert.equal(row.lastError, ROLLBACK_ERROR);
          assert.equal(row.text, fixture.recordText);
          assert.deepEqual(acked, [fixture.file]);
          await h.engine.processResumes();
          assert.equal(h.sent.length, 0, "时钟回拨条目绝不自动补发");
          assert.equal(h.state.current.sentKeys.length, 0);
          assert.equal(h.sent.length, 0);
        } else {
          assert.equal(h.state.current.pendingResumes.length, 0, `${scenario}: 回拨+完整已推进/归档应 ack 清理不补发`);
          assert.equal(h.state.current.sentKeys.length, 0);
          assert.deepEqual(acked, [fixture.file]);
          await h.engine.processResumes();
          assert.equal(h.sent.length, 0);
          const staleLogs = warnings.filter((line) => line.includes("gate-blocked stale dropped"));
          assert.equal(staleLogs.length, 1, `${scenario}: 记录脱敏清理日志`);
          const payload = JSON.parse(staleLogs[0]!.slice(staleLogs[0]!.indexOf("{")));
          assert.deepEqual(Object.keys(payload).sort(), ["ageMs", "agentId", "blockedId"]);
          assert.equal(payload.agentId, "s1");
          assert.equal(payload.blockedId, `blocked-m2c-${scenario}`);
          assert.equal(payload.ageMs, -60_000);
        }
      } finally {
        console.warn = originalWarn;
        await h?.dispose();
      }
    });
  }
});

test("R263-R1-M3: pruneStaleResumes 单一权威——闸门拒发零输出裸 user_message 与更早无关旧 user_message（snapshot:）绝不误删、绝不误写 sentKeys", async () => {
  await withDir("r263-r1-m3-prune-", async (dir) => {
    const h = makeHarness({ dir, agents: [{ id: "s1", status: "idle" }], currentEmail: "acct-a@example.test" });
    const a = h.agents.get("s1")!;
    const lastUserMessageAt = "2026-12-24T11:59:00.000Z";
    a.lastUserMessageAt = lastUserMessageAt;
    a.entries = [
      { turnId: "turn-ancient", seqEnd: 5, timestamp: new Date(BASE - 120_000).toISOString(), item: { type: "user_message", clientMessageId: "ancient-user", text: "更早无关旧消息" } },
      { turnId: "turn-quota", seqEnd: 10, timestamp: new Date(BASE - 110_000).toISOString(), item: { type: "user_message", clientMessageId: "quota-user", text: "额度失败回合输入" } },
      { turnId: "turn-notice", seqEnd: 15, timestamp: new Date(BASE - 100_000).toISOString(), item: { type: "user_message", clientMessageId: "notice-user", text: "额度通知回合输入" } },
      // 闸门拒发失败留下的零输出空壳裸 user_message（新 turnId 但无 assistant/reasoning/真实工具/turn_completed）。
      { turnId: "turn-gate-shell", seqEnd: 20, timestamp: new Date(BASE - 90_000).toISOString(), item: { type: "user_message", clientMessageId: "shell-user", text: "[System Error] Antigravity 登录正在切换，消息未发送。" } },
    ];
    const rows = [
      {
        agentId: "s1", turnId: "turn-quota", origin: "quota-error" as const, nativeIds: ["native-s1"],
        failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
        lastUserMessageAt, createdAt: BASE - 60_000, confirmed: true, dispatchState: "needs-user-check" as const,
        lastError: "timed out", messageId: deterministicResumeMessageId("s1", "turn-quota"),
      },
      {
        agentId: "s1", turnId: "turn-notice", origin: "quota-notice" as const, nativeIds: ["native-s1"],
        failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 15,
        lastUserMessageAt, createdAt: BASE - 60_000, confirmed: true, dispatchState: "needs-user-check" as const,
        lastError: "notice check", messageId: deterministicResumeMessageId("s1", "turn-notice"),
      },
      {
        agentId: "s1", turnId: "snapshot:1700000000000", origin: "quota-error" as const, nativeIds: ["native-s1"],
        failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 5,
        lastUserMessageAt, createdAt: BASE - 60_000, confirmed: true, dispatchState: "needs-user-check" as const,
        lastError: "snapshot stale hint", messageId: deterministicResumeMessageId("s1", "snapshot:1700000000000"),
      },
    ];
    try {
      await h.state.load();
      await h.state.update((draft) => { draft.pendingResumes.push(...rows); });
      await h.engine.initialize();
      await h.engine.pruneStaleResumes();
      const remaining = h.state.current.pendingResumes.map((r) => r.turnId).sort();
      assert.deepEqual(remaining, ["snapshot:1700000000000", "turn-notice", "turn-quota"].sort(), "零输出空壳与更早无关旧 user_message 均不得被当作真实新活动误删待人工确认项");
      assert.equal(h.state.current.sentKeys.length, 0, "pruneStaleResumes 绝不误写 sentKeys");
      assert.equal(h.sent.length, 0);
      for (const row of h.state.current.pendingResumes) assert.equal(row.dispatchState, "needs-user-check");
    } finally {
      await h.dispose();
    }
  });
});

test("R263-R1-M4: 新增陈旧清理与相邻 gate-blocked 日志的 agentId/blockedId 一律不透明标识白名单或域分离摘要（六类路径/邮箱零原文回显）", async () => {
  const expectedLogId = (value: string): string =>
    `id#${createHash("sha256").update("paseo.agy.log-id\0").update(value).digest("hex").slice(0, 12)}`;
  const identities = [
    { label: "win-home", agentId: "C:\\Users\\alice\\project\\agent-1", blockedId: "alice@example.test", tokens: ["alice", "Users", "project"] },
    { label: "posix-home", agentId: "/home/alice/project/agent-1", blockedId: "leak.user@example.test", tokens: ["alice", "home", "project", "leak.user", "example.test"] },
    { label: "win-drive", agentId: "D:\\work\\alice\\agent-1", blockedId: "ops.user@example.test", tokens: ["work", "alice", "ops.user", "example.test"] },
    { label: "unc", agentId: "\\\\server\\share\\alice\\agent-1", blockedId: "unc.user@example.test", tokens: ["server", "share", "alice", "unc.user", "example.test"] },
    { label: "posix-opt", agentId: "/opt/agents/alice/worker-1", blockedId: "opt.user@example.test", tokens: ["opt", "agents", "alice", "opt.user", "example.test"] },
    { label: "relative", agentId: "relative/path/alice-agent", blockedId: "rel.user@example.test", tokens: ["relative", "path", "alice-agent", "rel.user", "example.test"] },
  ];
  const markers: Record<string, string> = {
    stale: "gate-blocked stale dropped",
    registered: "gate-blocked registered",
    synthetic: "gate-blocked skipped synthetic goal continuation",
  };
  for (const scenario of ["stale", "registered", "synthetic"] as const) {
    for (const identity of identities) {
      await withDir(`r263-r1-m4-${scenario}-${identity.label}-`, async (dir) => {
        const record = {
          version: 1 as const,
          blockedId: identity.blockedId,
          agentId: identity.agentId,
          sessionId: "native-s1",
          method: "session/prompt" as const,
          at: scenario === "stale" ? BASE - GATE_TTL_MS - 1 : BASE,
          seq: 1,
          text: scenario === "stale"
            ? notificationRecordText("历史通知正文", "agent_errored", "msg-m4-stale")
            : scenario === "registered"
              ? "需登记的普通消息正文"
              : "【目标模式续跑 1/10】\n会话目标仍然有效且尚未完成。\n后续说明",
        };
        const file = `spool-m4-${scenario}-${identity.label}.json`;
        let spoolEntries = [{ file, record }];
        const acked: string[] = [];
        const warnings: string[] = [];
        const originalWarn = console.warn;
        let h: ReturnType<typeof makeHarness> | null = null;
        try {
          h = makeHarness({
            dir,
            agents: [{ id: "s1", status: "idle" }],
            currentEmail: "acct-a@example.test",
            depsOverrides: {
              fetchTailTimeline: async () => {
                if (scenario === "stale") return { agent: null, entries: [], complete: true, truncated: false };
                return { agent: h!.agents.get("s1")!, entries: [], complete: true, truncated: false };
              },
              blockedPromptSpool: {
                read: async () => [...spoolEntries],
                ack: async (files) => {
                  acked.push(...files);
                  spoolEntries = spoolEntries.filter((entry) => !files.includes(entry.file));
                },
              },
            },
          });
          console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
          await h.engine.initialize();
          const logs = warnings.filter((line) => line.includes(markers[scenario]!));
          assert.equal(logs.length, 1, `${scenario}/${identity.label}: 应记录一条对应 gate-blocked 日志`);
          const log = logs[0]!;
          const payload = JSON.parse(log.slice(log.indexOf("{")));
          const expectedAgent = expectedLogId(identity.agentId);
          const expectedBlocked = expectedLogId(identity.blockedId);
          assert.match(expectedAgent, /^id#[0-9a-f]{12}$/);
          assert.match(expectedBlocked, /^id#[0-9a-f]{12}$/);
          assert.equal(payload.agentId, expectedAgent, `${scenario}/${identity.label}: 路径形态 agentId 必须输出域分离 12 位摘要`);
          assert.equal(payload.blockedId, expectedBlocked, `${scenario}/${identity.label}: 邮箱形态 blockedId 必须输出域分离 12 位摘要`);
          assert.equal(log.includes(identity.agentId), false, `${scenario}/${identity.label}: 原始 agentId 全文绝不能回显`);
          assert.equal(log.includes(identity.blockedId), false, `${scenario}/${identity.label}: 原始 blockedId 全文绝不能回显`);
          for (const token of identity.tokens) {
            assert.equal(log.includes(token), false, `${scenario}/${identity.label}: 原始片段 ${token} 绝不能在日志任何位置回显`);
          }
          assert.equal(/[\\/:@\s.]/.test(String(payload.agentId)), false, `${scenario}/${identity.label}: 摘要标识不得保留路径/空白/点号原文字符`);
          assert.equal(/[\\/:@\s.]/.test(String(payload.blockedId)), false, `${scenario}/${identity.label}: 摘要标识不得保留邮箱原文字符`);
          assert.deepEqual(acked, [file], `${scenario}/${identity.label}: 处理完成后 ack 清理`);
        } finally {
          console.warn = originalWarn;
          await h?.dispose();
        }
      });
    }
  }
});

test("R263-R1-S1: extractTrailingPaseoMessageMeta 引号感知严格尾标签扫描，拒绝畸形名称/属性/嵌套外层", () => {
  const extract = pc.extractTrailingPaseoMessageMeta;
  assert.equal(typeof extract, "function");
  const body = "严格扫描正文";
  const quoted = extract(`${body}\n\n<paseo-message kind="agent_message" label="a > b" data-label='x > y' message-id="q>id-1"/>`);
  assert.equal(quoted.matched, true);
  assert.equal(quoted.messageId, "q>id-1", "引号内 > 不得被当成结束符，message-id 值可含 >");
  assert.equal(quoted.bodyText, body);

  const attrPrefix = extract(`${body}\n\n<paseo-message data-message-id="wrong" xmessage-id="wrong2" message-id="right"/>`);
  assert.equal(attrPrefix.matched, true);
  assert.equal(attrPrefix.messageId, "right", "属性名左侧必须是空白，data-message-id/xmessage-id 不得抢匹配");

  const spaced = extract(`${body}\n\n<paseo-message   kind = "agent_closed"  message-id = "spaced-id" />  \n`);
  assert.equal(spaced.matched, true);
  assert.equal(spaced.messageId, "spaced-id");
  assert.equal(spaced.bodyText, body);

  const noId = extract(`${body}\n\n<paseo-message kind="agent_message"/>`);
  assert.equal(noId.matched, true);
  assert.equal(noId.messageId, undefined);
  assert.equal(noId.bodyText, body);

  const bare = extract(`${body}\n\n<paseo-message/>`);
  assert.equal(bare.matched, true);
  assert.equal(bare.messageId, undefined);
  assert.equal(bare.bodyText, body);

  for (const badTag of [
    '<paseo-message-extra kind="agent_message" message-id="bad"/>',
    '<paseo-message.invalid kind="agent_message" message-id="bad"/>',
    '<paseo-message_extra kind="agent_message" message-id="bad"/>',
  ]) {
    const input = `${body}\n\n${badTag}`;
    const meta = extract(input);
    assert.equal(meta.matched, false, `标签名后仅允许空白或 />：${badTag}`);
    assert.equal(meta.messageId, undefined);
    assert.equal(meta.bodyText, input, "未命中时原样返回全文");
  }
  for (const [label, bad] of [
    ["尾随非空白", `${body}\n\n<paseo-message message-id="x"/> trailing`],
    ["非自闭合", `${body}\n\n<paseo-message message-id="x">`],
    ["引号未闭合", `${body}\n\n<paseo-message message-id="unterminated/>`],
    ["未加引号的 >", `${body}\n\n<paseo-message label=a>b message-id="x"/>`],
    ["已闭合嵌套但外层非自闭合", `${body}\n\n<paseo-message kind="outer"><paseo-message message-id="inner"/></paseo-message>`],
  ] as const) {
    const meta = extract(bad);
    assert.equal(meta.matched, false, label);
    assert.equal(meta.messageId, undefined, label);
    assert.equal(meta.bodyText, bad, `${label}: 未命中保持原文`);
  }
  const malformedOuter = '<paseo-message kind="outer"><paseo-message message-id="inner"/>';
  const nested = extract(malformedOuter);
  assert.equal(nested.matched, false, "文本结尾存在未闭合畸形外层嵌套标签必须未命中");
  assert.equal(nested.messageId, undefined);
  assert.equal(nested.bodyText, malformedOuter);

  const midSelf = `前文引用 <paseo-message message-id="mid"/> 后文\n\n<paseo-message message-id="final"/>`;
  const midMeta = extract(midSelf);
  assert.equal(midMeta.matched, true);
  assert.equal(midMeta.messageId, "final");
  assert.equal(midMeta.bodyText, `前文引用 <paseo-message message-id="mid"/> 后文`);
  const pairedMention = `示例 <paseo-message kind="x">inner</paseo-message> 结束\n\n<paseo-message message-id="real"/>`;
  const pairedMeta = extract(pairedMention);
  assert.equal(pairedMeta.matched, true);
  assert.equal(pairedMeta.messageId, "real");
  assert.equal(pairedMeta.bodyText, `示例 <paseo-message kind="x">inner</paseo-message> 结束`);
});

test("R263-R2-S1: 同一 <paseo-message/> 标签出现多个 message-id 属性时严格按畸形拒绝", () => {
  const extract = pc.extractTrailingPaseoMessageMeta;
  const body = "重复 message-id 畸形标签正文";
  for (const [label, tag] of [
    ["双引号重复", '<paseo-message kind="agent_errored" message-id="first" message-id="second"/>'],
    ["单双引号重复", "<paseo-message message-id='one' kind=\"agent_message\" message-id=\"two\"/>"],
    ["含空值重复", '<paseo-message message-id="" message-id="second"/>'],
    ["空值后重复空值", '<paseo-message message-id="" message-id=""/>'],
  ] as const) {
    const input = `${body}\n\n${tag}`;
    const meta = extract(input);
    assert.equal(meta.matched, false, `${label}: 重复 message-id 必须拒绝，不得静默取第一个`);
    assert.equal(meta.messageId, undefined, `${label}: 畸形标签不得返回任何 ID`);
    assert.equal(meta.bodyText, input, `${label}: 未命中时原文保持不变`);
  }
  // 引号值内部出现 message-id 文本不算属性重复；单个真实 message-id 仍正常解析。
  const control = `${body}\n\n<paseo-message label="message-id='fake' inside" message-id="real"/>`;
  const controlMeta = extract(control);
  assert.equal(controlMeta.matched, true);
  assert.equal(controlMeta.messageId, "real");
  assert.equal(controlMeta.bodyText, body);
});

test("R263-R1-S2: matchesBlockedPromptTimelineEntry 通知 ID 冲突直接拒绝，仅任一方缺 ID 时才回退正文精确比对", () => {
  const matches = pc.matchesBlockedPromptTimelineEntry;
  assert.equal(typeof matches, "function");
  const body = "同正文通知内容";
  const record = notificationRecordText(body, "agent_errored", "record-id");
  const conflicting = notificationToolEntry("agent_errored", "timeline-id", 20, "t", body);
  assert.equal(matches(conflicting, record), false, "record 尾标签 ID 与时间线条目 ID 冲突时即使正文相同也必须拒绝");
  assert.equal(matches(conflicting, record, "timeline-id"), false, "ID 冲突直接拒绝，不因 originalMessageId 回退正文兜底");
  const conflictingProviderText = { ...notificationToolEntry("agent_finished", "timeline-id", 21, "t", "ignored"), providerPromptText: record };
  assert.equal(matches(conflictingProviderText, record), false, "ID 冲突时 providerPromptText 全文相等也不得兜底");
  const sameIdDifferentBody = notificationToolEntry("agent_errored", "record-id", 22, "t", "不同正文");
  assert.equal(matches(sameIdDifferentBody, record), true, "ID 一致即权威命中，不依赖正文");
  // 任一方缺 ID 才回退 detail.text 精确比对。
  const entryWithoutId = {
    turnId: "t", seqEnd: 23,
    item: { type: "tool_call", name: "agent_errored", callId: `${PASEO_PREFIX}`, detail: { type: "plain_text", text: body } },
  };
  assert.equal(pc.timelineEntryMessageId(entryWithoutId), undefined);
  assert.equal(matches(entryWithoutId, record), true, "条目缺 ID 时回退 detail.text===bodyText");
  const entryWithoutIdWrongBody = { ...entryWithoutId, item: { ...entryWithoutId.item, detail: { type: "plain_text", text: "不同正文" } } };
  assert.equal(matches(entryWithoutIdWrongBody, record), false);
  const entryWithId = notificationToolEntry("agent_errored", "timeline-id", 24, "t", body);
  assert.equal(matches(entryWithId, body), true, "record 无尾标签 ID 时回退 detail.text===recordText");
  const recordNoIdTag = `${body}\n\n<paseo-message kind="agent_errored"/>`;
  assert.equal(matches(entryWithId, recordNoIdTag), true, "record 尾标签无 message-id 时回退正文比对");
  assert.equal(matches(entryWithoutId, recordNoIdTag), true);
});

test("R263-R1-S3: entryMatchesMessageId 统一 user_message 双 ID，timelineHasMessageId 与 matchesBlockedPromptTimelineEntry 同口径", () => {
  const entryMatches = pc.entryMatchesMessageId;
  assert.equal(typeof entryMatches, "function", "必须导出唯一权威 entryMatchesMessageId");
  const userBoth: TimelineEntry = { turnId: "t-user", seqEnd: 1, item: { type: "user_message", clientMessageId: "client-1", messageId: "server-1", text: "原文" } };
  const userMessageOnly: TimelineEntry = { turnId: "t-user2", seqEnd: 2, item: { type: "user_message", messageId: "server-2", text: "原文2" } };
  assert.equal(entryMatches(userBoth, "client-1"), true);
  assert.equal(entryMatches(userBoth, "server-1"), true, "user_message 同时接受 clientMessageId 与 messageId");
  assert.equal(entryMatches(userBoth, "other"), false);
  assert.equal(entryMatches(userMessageOnly, "server-2"), true);
  const note = notificationToolEntry("agent_closed", "note-1", 3, "t-note", "通知正文");
  assert.equal(entryMatches(note, "note-1"), true);
  assert.equal(entryMatches(note, "note-2"), false);
  const providerOnly: TimelineEntry = { turnId: "t-prov", seqEnd: 4, providerMessageId: "prov-1", item: { type: "tool_call", name: "agent_closed", callId: "legacy-no-prefix" } };
  assert.equal(entryMatches(providerOnly, "prov-1"), true, "通知工具按 timelineEntryMessageId 含 providerMessageId 兜底匹配");
  assert.equal(entryMatches({ turnId: "t-tool", seqEnd: 5, item: { type: "tool_call", name: "read_file", callId: "call-1" } }, "call-1"), false, "真实工具调用不是通知消息");
  assert.equal(entryMatches(userBoth, ""), false);

  const tail = tailOf([
    userBoth,
    { turnId: "t-user", seqEnd: 6, item: { type: "assistant_message" } },
    note,
    { turnId: "t-note", seqEnd: 7, item: { type: "assistant_message" } },
  ]);
  assert.equal(pc.timelineHasMessageId(tail, "client-1"), true);
  assert.equal(pc.timelineHasMessageId(tail, "server-1"), true, "timelineHasMessageId 必须同时接受 user_message 的第二 ID");
  assert.equal(pc.timelineHasMessageId(tail, "note-1"), true);
  assert.equal(pc.timelineHasMessageId(tail, "missing"), false);
  assert.equal(pc.matchesBlockedPromptTimelineEntry(userBoth, "完全不同文本", "server-1"), true, "matchesBlockedPromptTimelineEntry 复用双 ID 谓词");
  assert.equal(pc.matchesBlockedPromptTimelineEntry(userBoth, "完全不同文本", "client-1"), true);
  assert.equal(pc.matchesBlockedPromptTimelineEntry(userBoth, "完全不同文本", "other"), false);
  assert.equal(pc.gateBlockedAlreadyRedelivered(tail, { text: "完全不同文本", originalMessageId: "server-1", timelineSeqEnd: 0 }), true);
});

test("R263-R1-O2: isPaseoAgentMessageToolCall 四类通知名称白名单防御无前缀历史行，真实工具输出仍为 true", () => {
  const isPaseo = pc.isPaseoAgentMessageToolCall;
  assert.equal(typeof isPaseo, "function");
  for (const name of NOTIFICATION_NAMES) {
    const legacyItem = { type: "tool_call", name, callId: "legacy-unprefixed-call" };
    assert.equal(isPaseo(legacyItem), true, `${name} 无前缀历史行仍按名称白名单识别为跨会话通知`);
    assert.equal(pc.isTurnOutputEntry({ seqEnd: 1, item: legacyItem }), false, `${name} 无前缀历史行不得被误判为真实工具输出`);
    assert.equal(pc.isTurnOutputEntry({ seqEnd: 1, item: { ...legacyItem, name: "read_file" } }), true, "非通知名真实工具仍是输出");
  }
  assert.equal(isPaseo({ type: "tool_call", name: "custom_tool", callId: `${PASEO_PREFIX}custom-1` }), true, "callId 前缀仍独立识别通知");
  for (const name of ["agent_message_extra", "agent_finished_v2", "read_file", ""]) {
    assert.equal(isPaseo({ type: "tool_call", name, callId: "plain-call" }), false, `${name || "(空名)"} 不在白名单`);
  }
  assert.equal(isPaseo({ type: "assistant_message", name: "agent_errored" }), false, "非 tool_call 即使同名也不识别");
});

test("R263-R1-S4: retryNeedsUserCheck 返回真实 retriedCount 且仅重置 !gateUndeliverable；快照/控制契约与 UI 对纯 gateUndeliverable 不展示补发按钮也不弹成功 toast", async () => {
  await withDir("r263-r1-s4-retry-", async (dir) => {
    const h = makeHarness({ dir, agents: [{ id: "s1", status: "idle" }], currentEmail: "acct-a@example.test" });
    const retryTurn = "t-retryable";
    const gateTurn = "gate:blocked-undeliverable";
    try {
      await h.state.load();
      await h.state.update((draft) => {
        draft.pendingResumes.push(
          {
            agentId: "s1", turnId: retryTurn, origin: "quota-error", nativeIds: ["native-s1"],
            failedEmail: "acct-a@example.test", modelId: "gemini-4-neon", timelineSeqEnd: 10,
            createdAt: BASE - 60_000, confirmed: true, dispatchState: "needs-user-check",
            lastError: "timed out", messageId: deterministicResumeMessageId("s1", retryTurn),
          },
          {
            agentId: "s1", turnId: gateTurn, origin: "gate-blocked", nativeIds: ["native-s1"],
            timelineSeqEnd: 5, createdAt: BASE - 60_000, confirmed: true, dispatchState: "needs-user-check",
            messageId: deterministicResumeMessageId("s1", gateTurn), text: "历史闸门消息", gateSeq: 1,
            gateUndeliverable: true, lastError: "闸门拒绝消息滞留已超过 30 分钟，已转人工确认，未自动补发",
          },
        );
      });
      await h.engine.initialize();
      // acct-a 默认 0 额度：pending 不会被实际发送，便于只观察状态机与返回值。
      const first = await h.engine.retryNeedsUserCheck("s1");
      assert.deepEqual(first, { retriedCount: 1 }, "仅真实重置一条 !gateUndeliverable 的 needs-user-check 条目");
      assert.equal(h.state.current.pendingResumes.find((r) => r.turnId === retryTurn)?.dispatchState, "pending");
      const gateRow = h.state.current.pendingResumes.find((r) => r.turnId === gateTurn);
      assert.equal(gateRow?.dispatchState, "needs-user-check", "gateUndeliverable 纯人工项绝不被重置");
      assert.equal(gateRow?.gateUndeliverable, true);
      assert.equal(h.sent.length, 0);
      const second = await h.engine.retryNeedsUserCheck("s1");
      assert.deepEqual(second, { retriedCount: 0 }, "没有可重试项时返回 0，前端不得据此弹成功 toast");
    } finally {
      await h.dispose();
    }
  });

  const baseSnapshot = {
    epoch: "e1", revision: 1, activeEmail: null, targetEmail: null, phase: "idle", message: "",
    accounts: [], operationId: null, ready: true, runtimeManaged: true,
  };
  const manualOnly = snapshotSchema.parse({
    ...baseSnapshot,
    sessions: [{ id: "s1", title: "S1", phase: "error", accountEmail: null, needsUserCheck: true, needsUserCheckRetryable: false }],
  });
  assert.equal(manualOnly.sessions[0]?.needsUserCheck, true);
  assert.equal(manualOnly.sessions[0]?.needsUserCheckRetryable, false, "纯 gateUndeliverable 快照必须明确标记不可自动重试");
  const retryableSnapshot = snapshotSchema.parse({
    ...baseSnapshot,
    sessions: [{ id: "s1", title: "S1", phase: "error", accountEmail: null, needsUserCheck: true, needsUserCheckRetryable: true }],
  });
  assert.equal(retryableSnapshot.sessions[0]?.needsUserCheckRetryable, true);

  const indexSrc = await readFile(join(testDir, "..", "index.server.ts"), "utf8");
  assert.match(indexSrc, /needsUserCheckRetryable/, "index.server.ts 必须生成会话快照可重试标记");
  assert.match(indexSrc, /r\.dispatchState === "needs-user-check" && !r\.gateUndeliverable/, "仅存在 !gateUndeliverable 待人工项时可自动重试");
  assert.match(indexSrc, /const\s*\{\s*retriedCount\s*\}\s*=\s*await\s*engine\.retryNeedsUserCheck\(input\.agentId\)/, "retry-resume 控制入口返回真实 retriedCount");
  const contractsSrc = await readFile(join(testDir, "..", "shared", "contracts.ts"), "utf8");
  assert.match(contractsSrc, /needsUserCheckRetryable:\s*z\.boolean\(\)\.optional\(\)/);
  assert.match(contractsSrc, /retriedCount:\s*z\.number\(\)\.int\(\)\.nonnegative\(\)\.optional\(\)/);
  const clientSrc = await readFile(join(testDir, "..", "client", "accounts-screen.tsx"), "utf8");
  assert.match(clientSrc, /session\.needsUserCheckRetryable/, "前端按快照可重试标记区分按钮");
  assert.match(clientSrc, /请在会话中人工处理/, "纯 gateUndeliverable 项直接展示人工处理提示");
  assert.match(clientSrc, /input\.action === "retry-resume"[\s\S]{0,220}reply\.retriedCount[\s\S]{0,160}已触发补发续跑/, "仅真实触发可重试项时才弹已触发补发续跑 toast");
});
