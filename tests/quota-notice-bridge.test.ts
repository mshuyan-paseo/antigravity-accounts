// R34 (dispatch 106-C): soft-quota notices must be translated SYNCHRONOUSLY into a JSON-RPC
// error (code -32042, data.source='agy-bridge', data.kind='quota-notice') so Paseo settles the
// turn as turn_failed (lifecycle "error" + error attention) instead of a green "finished".
// Real subprocess bridge tests against the faithful fake agy ACP child (runtime-fake-acp.mjs),
// same harness pattern as auto-continue.test.ts. Red baseline: the unmodified bridge forwards
// the soft-quota end_turn verbatim (fake "completed"); green: -32042 error settlement.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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
const ERR_LINE1 = "⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error";
const ERR_LINE2 = "Output retries exhausted after 4 attempts";
const NOTICE_1531 = "You've reached your quota limit. Resets in 2h3m4s.";
const NOTICE_SCOPED = "You've reached your Gemini 2.5 Pro quota limit. Resets in 2h3m4s.";
const NOTICE_CREDITS = "Your AI credits balance is too low to continue.";
const NOTICE_LEGACY = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m4s.";

async function waitFor(predicate: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(20);
  }
}

function noticeFrames(id: number | string, noticeText: string, sessionId = "native-1") {
  return [
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `前置输出。\n\n${noticeText}` } } } },
    { id, result: { stopReason: "end_turn" } },
  ];
}

function errorTailFrames(id: number | string, sessionId = "native-1") {
  return [
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `前置输出。\n${ERR_LINE1}\n` } } } },
    { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ERR_LINE2 } } } },
    { id, result: { stopReason: "end_turn" } },
  ];
}

async function setup(t: TestContext, extraEnv: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "quota-notice-"));
  const quotaStops: BridgeQuotaStop[] = [];
  const broker = new RuntimeBroker(dir, { onQuotaStop: (ev) => quotaStops.push(ev) });
  await broker.start();
  // 229-3：RuntimeBroker 构造即 fail-closed；生产由 SwitchPublisher 加载账本后开闸，夹具显式模拟开闸。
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
    await waitFor(() => frames.some((f) => f.id === id && (f.result !== undefined || f.error !== undefined)), timeoutMs);
    return frames.find((f) => f.id === id && (f.result !== undefined || f.error !== undefined))!;
  };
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
  return { dir, broker, bridge, frames, stderr, send, waitFrame, quotaStops, ready };
}

function assertQuotaNoticeError(res: Record<string, any>, expectedMessage: string) {
  assert.equal(res.result, undefined, "soft-quota notice must NOT settle as a normal result");
  assert.equal(res.error?.code, -32042, "translated JSON-RPC error code");
  assert.equal(res.error?.message, expectedMessage);
  assert.deepEqual(res.error?.data, { source: "agy-bridge", kind: "quota-notice" });
}

test("R34-B1: outer soft-quota end_turn is translated to a synchronous -32042 JSON-RPC error (all agy wordings)", async (t) => {
  const h = await setup(t);
  await h.ready();
  const cases: Array<[string, string]> = [
    ["agy-1.5.31", NOTICE_1531],
    ["agy-1.6.x-scoped", NOTICE_SCOPED],
    ["credits-hard-stop-text", NOTICE_CREDITS],
    ["legacy-individual", NOTICE_LEGACY],
  ];
  let id = 10;
  for (const [label, notice] of cases) {
    const current = id++;
    h.send({ id: current, method: "session/prompt", params: { sessionId: "native-1", testFrames: noticeFrames(current, notice) } });
    const res = await h.waitFrame(current);
    assertQuotaNoticeError(res, notice);
    assert.equal(h.frames.filter((f) => f.id === current && (f.result !== undefined || f.error !== undefined)).length, 1, `${label}: exactly one settlement`);
    assert.equal(h.frames.some((f) => f.id === current && f.result?.stopReason === "end_turn"), false, `${label}: end_turn never reaches Paseo`);
  }
  // IPC quota-stop(notice) side channel is preserved for the daemon's ledger registration.
  await waitFor(() => h.quotaStops.filter((q) => q.kind === "notice").length >= cases.length);
  assert.equal(h.quotaStops.some((q) => q.kind === "error"), false, "soft notices stay kind=notice, never hard error");
  await waitFor(() => !h.broker.snapshot().some((b) => b.agentId === "agent-1" && b.busy));
});

test("R34-B2: inner auto-continue hitting a soft-quota notice settles the OUTER turn with the same -32042 error", async (t) => {
  const h = await setup(t, { TEST_RUNTIME_INNER_QUOTA_NOTICE: "1" });
  await h.ready();
  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", testFrames: errorTailFrames(3) } });
  const res = await h.waitFrame(3);
  assertQuotaNoticeError(res, NOTICE_1531);
  assert.equal(res.id, 3, "outer id is preserved (inner private id never leaks)");
  assert.equal(h.frames.some((f) => typeof f.id === "string" && f.id.startsWith("ac:")), false);
  assert.equal(h.frames.some((f) => f.id === 3 && f.result?.stopReason === "end_turn"), false, "no end_turn settlement for the outer turn");
  await waitFor(() => h.quotaStops.some((q) => q.kind === "notice"));
  assert.ok(h.stderr.some((l) => l.includes("auto-continue") && l.includes('"event":"inner"')), "inner continuation really ran");
  assert.ok(h.stderr.some((l) => l.includes('"result":"error"')), "inner settlement logged as error");
  await waitFor(() => !h.broker.snapshot().some((b) => b.agentId === "agent-1" && b.busy));
});

test("R34-B3: normal replies, fenced/quoted/mid-text quota references and noticeExcluded keep end_turn (no false kill)", async (t) => {
  const h = await setup(t);
  await h.ready();
  const cases: Array<[string, string]> = [
    ["normal-reply", "任务完成，一切正常。"],
    ["fenced", "```\n" + NOTICE_1531 + "\n```"],
    ["quoted", "> " + NOTICE_1531],
    ["trailing-text", NOTICE_1531 + "\n\n上面是额度提示的引用示例，并非真实耗尽。"],
    ["mid-text", "开头讨论：\n" + NOTICE_1531 + "\n后续还有正常输出内容。"],
    ["no-blank-before", "Done.\n" + NOTICE_1531],
  ];
  let id = 20;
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
    assert.equal(res.result?.stopReason, "end_turn", `${label}: normal end_turn preserved`);
    assert.equal(res.error, undefined, `${label}: no translated error`);
  }
  // noticeExcluded: a second prompt on the same session excludes the first from notice shaping.
  h.send({ id: 40, method: "session/prompt", params: { sessionId: "native-1", testFrames: noticeFrames(40, NOTICE_1531).slice(0, 1), testResultDelayMs: 200 } });
  await sleep(30);
  h.send({ id: 41, method: "session/prompt", params: { sessionId: "native-1", testFrames: [{ id: 41, result: { stopReason: "end_turn" } }] } });
  await h.waitFrame(41);
  const excluded = await h.waitFrame(40);
  assert.equal(excluded.result?.stopReason, "end_turn", "noticeExcluded outer keeps end_turn");
  assert.equal(excluded.error, undefined);
  await sleep(120);
  assert.equal(h.quotaStops.length, 0, "no quota-stop for any negative case");
});

test("R34-B4: translated error message is the redacted final notice line only (whitespace collapsed, bounded, no prefix leakage)", async (t) => {
  const h = await setup(t);
  await h.ready();
  h.send({
    id: 50, method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "敏感前置讨论 first@example.test 不应进入错误消息。\n\nYou've reached your quota limit.   Resets in 2h3m4s." } } } },
        { id: 50, result: { stopReason: "end_turn" } },
      ],
    },
  });
  const res = await h.waitFrame(50);
  assertQuotaNoticeError(res, "You've reached your quota limit. Resets in 2h3m4s.");
  assert.ok(!res.error.message.includes("first@example.test"), "prefix text never leaks into the error message");
  assert.ok(!res.error.message.includes("敏感前置讨论"), "only the final notice line is surfaced");
  assert.ok(res.error.message.length <= 180, "redactDiagnostic length cap preserved");
});

test("R34-B5: hard quota error frames keep their original code and are NOT retranslated to -32042", async (t) => {
  const h = await setup(t);
  await h.ready();
  h.send({
    id: 60, method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [{ id: 60, error: { code: 429, message: "Your model quota has been exhausted", data: { reason: "MODEL_QUOTA_EXHAUSTED" } } }],
    },
  });
  const res = await h.waitFrame(60);
  assert.equal(res.error?.code, 429, "hard quota error passes through unchanged");
  assert.equal(res.error?.data?.reason, "MODEL_QUOTA_EXHAUSTED");
  await waitFor(() => h.quotaStops.some((q) => q.kind === "error"));
  assert.equal(h.quotaStops.some((q) => q.kind === "notice"), false);
});
