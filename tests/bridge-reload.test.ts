import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RuntimeBroker, type BridgeQuotaStop } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const fakeChildScript = join(testDir, "runtime-fake-acp.mjs");

async function waitFor(predicate: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(30);
  }
}

test("agy-bridge survives RuntimeBroker restart (plugin reload), gates prompts, detects quota stops, and cleans logs on close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-reload-"));
  const quotaStops: BridgeQuotaStop[] = [];
  let broker1: RuntimeBroker | null = new RuntimeBroker(dir, {
    onQuotaStop: (ev) => quotaStops.push(ev),
  });
  await broker1.start();
  // 229-3：RuntimeBroker 构造即 fail-closed；生产由 SwitchPublisher 开闸，测试夹具显式模拟开闸。
  broker1.setGate(false);

  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env: { ...process.env, AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-1", TEST_RUNTIME_EMAIL: "first@example.test" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const frames: Array<Record<string, unknown>> = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => { frames.push(JSON.parse(line)); });

  const send = (msg: Record<string, unknown>) => bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: string | number) => {
    await waitFor(() => frames.some((f) => f.id === id));
    return frames.find((f) => f.id === id)!;
  };

  try {
    send({ id: 1, method: "initialize" });
    await waitFrame(1);
    send({ id: 2, method: "session/load", params: { sessionId: "native-1" } });
    const loadRes = await waitFrame(2);
    assert.ok(loadRes.result);

    await waitFor(() => broker1!.snapshot().some((b) => b.agentId === "agent-1" && b.ready && b.email === "first@example.test"));
    const originalChildPid = broker1!.snapshot()[0]!.childPid;

    // 1. Simulate plugin reload: dispose broker1, start broker2. Child PID MUST stay alive!
    await broker1.dispose();
    broker1 = null;
    const broker2 = new RuntimeBroker(dir, {
      onQuotaStop: (ev) => quotaStops.push(ev),
    });
    await broker2.start();

    try {
      await waitFor(() => broker2.snapshot().some((b) => b.agentId === "agent-1" && b.ready && b.childPid === originalChildPid));

      // 2. Push gate blocks prompts immediately and unblocks cleanly.
      broker2.setGate(true);
      await sleep(80);
      send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "hi" }] } });
      const blockedRes = await waitFrame(3);
      assert.equal((blockedRes.error as { code?: number })?.code, -32000);

      broker2.setGate(false);
      await sleep(80);

      // 3. Structured quota error triggers quota-stop.
      send({
        id: 4,
        method: "session/prompt",
        params: {
          sessionId: "native-1",
          testFrames: [{ id: 4, error: { code: 429, message: "Your model quota has been exhausted", data: { reason: "MODEL_QUOTA_EXHAUSTED" } } }],
        },
      });
      await waitFrame(4);
      await waitFor(() => quotaStops.some((q) => q.kind === "error"));

      // 4. Terminal quota notice outside code fences triggers notice quota-stop.
      send({
        id: 5,
        method: "session/prompt",
        params: {
          sessionId: "native-1",
          testFrames: [
            { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done.\n\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m4s." } } } },
            { id: 5, result: { stopReason: "end_turn" } },
          ],
        },
      });
      await waitFrame(5);
      await waitFor(() => quotaStops.some((q) => q.kind === "notice"));

      // 4b. Quoted notice inside markdown code fence must NOT trigger quota-stop; elicitation cancel clears busy.
      const priorCount = quotaStops.length;
      send({
        id: 6,
        method: "session/prompt",
        params: {
          sessionId: "native-1",
          testFrames: [
            { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Example:\n```text\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m4s.\n```" } } } },
            { id: 6, result: { stopReason: "end_turn" } },
          ],
        },
      });
      await waitFrame(6);
      await sleep(80);
      assert.equal(quotaStops.length, priorCount);

      send({
        id: 7,
        method: "session/prompt",
        params: {
          sessionId: "native-1",
          testFrames: [
            { id: "elic-1", method: "elicitation/create", params: {} },
            { method: "$/cancel_request", params: { requestId: "elic-1" } },
            { id: 7, result: { stopReason: "end_turn" } },
          ],
        },
      });
      await waitFrame(7);
      await waitFor(() => broker2.isQuiescent());

      // 5. Explicit close shuts down child and cleans log file while holding ACP stdio open
      //    until Paseo intentionally ends stdin on reload (preventing unexpected EOF errors).
      await broker2.closeAll(5_000);
      await waitFor(() => {
        const snap = frames;
        return snap.length > 0 && bridge.exitCode === null;
      });
      const logs = await readdir(join(dir, "agy-runtime-logs"));
      assert.equal(logs.length, 0);
      assert.equal(bridge.exitCode, null, "bridge must stay alive awaiting intentional parent stdin end");

      // Late prompt during planned handover receives deterministic JSON-RPC error instead of EOF.
      send({ id: 8, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "late" }] } });
      const holdRes = await waitFrame(8);
      assert.equal((holdRes.error as { code?: number })?.code, -32000);

      // Simulate Paseo reloadAgent() closing stdin -> bridge exits 0 cleanly!
      bridge.stdin!.end();
      await waitFor(() => bridge.exitCode === 0);
    } finally {
      await broker2.dispose();
    }
  } finally {
    rl.close();
    if (bridge.exitCode === null) bridge.kill();
    if (broker1) await broker1.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("RuntimeBroker per-agent gate allows whitelisted sessions, blocks others, and closeAll returns closed agentIds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-per-agent-gate-"));
  const broker = new RuntimeBroker(dir);
  await broker.start();
  const bridgeScript = await ensureStableBridgeFile(dir);

  const spawnBridge = (agentId: string, email: string) => {
    const child = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
      env: { ...process.env, AGY_ACCOUNT_MANAGER_AGENT_ID: agentId, TEST_RUNTIME_EMAIL: email },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const frames: Array<Record<string, unknown>> = [];
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => { frames.push(JSON.parse(line)); });
    const send = (msg: Record<string, unknown>) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    const waitFrame = async (id: string | number) => {
      await waitFor(() => frames.some((f) => f.id === id));
      return frames.find((f) => f.id === id)!;
    };
    return { child, frames, rl, send, waitFrame };
  };

  const b1 = spawnBridge("agent-1", "gate-one@example.test");
  const b2 = spawnBridge("agent-2", "gate-two@example.test");
  try {
    for (const [b, nativeId] of [[b1, "native-g1"], [b2, "native-g2"]] as const) {
      b.send({ id: 1, method: "initialize" });
      await b.waitFrame(1);
      b.send({ id: 2, method: "session/load", params: { sessionId: nativeId } });
      await b.waitFrame(2);
    }
    await waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-1" && b.ready));
    await waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-2" && b.ready));

    // Per-agent whitelist: agent-1 passes, agent-2 stays blocked while the global gate is on.
    broker.setGate(true, { allowAgentIds: ["agent-1"] });
    assert.equal(broker.isBlocked(), true);
    assert.equal(broker.isAgentBlocked("agent-1"), false);
    assert.equal(broker.isAgentBlocked("agent-2"), true);
    await sleep(80);

    b1.send({ id: 10, method: "session/prompt", params: { sessionId: "native-g1", testFrames: [{ id: 10, result: { stopReason: "end_turn" } }] } });
    const allowedRes = await b1.waitFrame(10);
    assert.ok(allowedRes.result, "whitelisted agent-1 prompt must reach the child");
    assert.equal(allowedRes.error, undefined);

    b2.send({ id: 20, method: "session/prompt", params: { sessionId: "native-g2", testFrames: [{ id: 20, result: { stopReason: "end_turn" } }] } });
    const blockedRes = await b2.waitFrame(20);
    assert.equal((blockedRes.error as { code?: number })?.code, -32000);

    // Plain setGate(true) keeps the strict machine-wide block (no whitelist).
    broker.setGate(true);
    assert.equal(broker.isAgentBlocked("agent-1"), true);
    await sleep(80);
    b1.send({ id: 11, method: "session/prompt", params: { sessionId: "native-g1", testFrames: [{ id: 11, result: { stopReason: "end_turn" } }] } });
    assert.equal(((await b1.waitFrame(11)).error as { code?: number })?.code, -32000);

    // Full unlock lets agent-2 send again.
    broker.setGate(false);
    assert.equal(broker.isAgentBlocked("agent-2"), false);
    await sleep(80);
    b2.send({ id: 21, method: "session/prompt", params: { sessionId: "native-g2", testFrames: [{ id: 21, result: { stopReason: "end_turn" } }] } });
    const unblockedRes = await b2.waitFrame(21);
    assert.ok(unblockedRes.result);
    assert.equal(unblockedRes.error, undefined);

    // closeAll reports every closed agentId; a follow-up call with no active bridges returns [].
    const closedIds = await broker.closeAll(5_000);
    assert.deepEqual([...closedIds].sort(), ["agent-1", "agent-2"]);
    assert.deepEqual(await broker.closeAll(1_000), []);
  } finally {
    for (const b of [b1, b2]) {
      b.rl.close();
      if (b.child.exitCode === null) {
        b.child.stdin!.end();
        await waitFor(() => b.child.exitCode !== null).catch(() => b.child.kill());
      }
    }
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-bridge detects nested structured quota errors in error.data and error.data.error without false positives", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-nested-quota-"));
  const quotaStops: BridgeQuotaStop[] = [];
  const broker = new RuntimeBroker(dir, {
    onQuotaStop: (ev) => quotaStops.push(ev),
  });
  await broker.start();
  broker.setGate(false);

  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env: { ...process.env, AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-nested", TEST_RUNTIME_EMAIL: "nested@example.test" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const frames: Array<Record<string, unknown>> = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => { frames.push(JSON.parse(line)); });

  const send = (msg: Record<string, unknown>) => bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: string | number) => {
    await waitFor(() => frames.some((f) => f.id === id));
    return frames.find((f) => f.id === id)!;
  };

  try {
    send({ id: 1, method: "initialize" });
    await waitFrame(1);
    send({ id: 2, method: "session/load", params: { sessionId: "native-nested" } });
    await waitFrame(2);
    await waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-nested" && b.ready));

    // 1. Generic top-level message + error.data.reason
    send({
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "native-nested",
        testFrames: [{ id: 3, error: { code: 429, message: "Request failed", data: { reason: "MODEL_QUOTA_EXHAUSTED" } } }],
      },
    });
    await waitFrame(3);
    await waitFor(() => quotaStops.length === 1);
    assert.equal(quotaStops[0]!.kind, "error");

    // 2. Generic top-level message + error.data.error with google.rpc.ErrorInfo
    send({
      id: 4,
      method: "session/prompt",
      params: {
        sessionId: "native-nested",
        testFrames: [{
          id: 4,
          error: {
            code: -32603,
            message: "Upstream error",
            data: {
              error: {
                status: "RESOURCE_EXHAUSTED",
                details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED" }],
              },
            },
          },
        }],
      },
    });
    await waitFrame(4);
    await waitFor(() => quotaStops.length === 2);
    assert.equal(quotaStops[1]!.kind, "error");

    // 3. Non-quota nested error must NOT trigger quota-stop
    send({
      id: 5,
      method: "session/prompt",
      params: {
        sessionId: "native-nested",
        testFrames: [{
          id: 5,
          error: {
            code: 503,
            message: "Request failed",
            data: { error: { status: "UNAVAILABLE", message: "Service temporarily overloaded" } },
          },
        }],
      },
    });
    await waitFrame(5);
    await sleep(100);
    assert.equal(quotaStops.length, 2);
  } finally {
    rl.close();
    if (bridge.exitCode === null) bridge.kill();
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("agy-bridge tolerates notice wording/duration variants and Google generic exhaustion text, keeping guards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-notice-variants-"));
  const quotaStops: BridgeQuotaStop[] = [];
  const broker = new RuntimeBroker(dir, { onQuotaStop: (ev) => quotaStops.push(ev) });
  await broker.start();
  broker.setGate(false);

  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env: { ...process.env, AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-variants", TEST_RUNTIME_EMAIL: "variants@example.test" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames: Array<Record<string, unknown>> = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => { frames.push(JSON.parse(line)); });
  const send = (msg: Record<string, unknown>) => bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: string | number) => {
    await waitFor(() => frames.some((f) => f.id === id));
    return frames.find((f) => f.id === id)!;
  };

  const promptWithNotice = async (id: number, text: string) => {
    send({
      id, method: "session/prompt",
      params: {
        sessionId: "native-v",
        testFrames: [
          { method: "session/update", params: { sessionId: "native-v", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } },
          { id, result: { stopReason: "end_turn" } },
        ],
      },
    });
    await waitFrame(id);
  };

  try {
    send({ id: 1, method: "initialize" });
    await waitFrame(1);
    send({ id: 2, method: "session/load", params: { sessionId: "native-v" } });
    await waitFrame(2);
    await waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-variants" && b.ready));

    const variants = [
      "Done.\n\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m.",
      "Done.\n\n⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h 3m 4s.",
      "Done.\n\n⚠️ Individual quota reached. Resets in 45s.",
      "Done.\n\nIndividual quota reached.",
      // agy 1.5.31 新增软配额措辞（B-P2-1）：裸句、⚠ 前缀、in/无 in 时长、at 时刻与日期变体。
      "Done.\n\nYou've reached your quota limit.",
      "Done.\n\n⚠️ You've reached your quota limit. Resets in 2h3m4s.",
      "Done.\n\nYou've reached your quota limit. Resets in 45s.",
      "Done.\n\nYou've reached your quota limit. Resets 2h3m.",
      "Done.\n\nYou've reached your quota limit. Resets at 10:30.",
      "Done.\n\nYou've reached your quota limit. Resets 2026-12-17T10:00.",
      // agy 1.6.x SCOPED soft-quota variant (binary @102094462 / @102482983: "You've reached your
      // %s quota limit. Resets %s." — a model/scope name fills %s; "Gemini 2.5 Pro" is a real agy
      // model string, used here as a representative multi-word scope). Bare / ⚠ / in / at forms.
      "Done.\n\nYou've reached your Gemini 2.5 Pro quota limit.",
      "Done.\n\n⚠️ You've reached your Gemini 2.5 Pro quota limit. Resets in 2h3m4s.",
      "Done.\n\nYou've reached your model quota limit. Resets in 45s.",
      "Done.\n\nYou've reached your account quota limit. Resets at 10:30.",
      // agy credits hard stop (binary @102512250; changelog 1.2.15: the CLI's immediate turn
      // message when plan quota is used up and the AI-credit balance cannot cover it).
      "Done.\n\nYour AI credits balance is too low to continue.",
    ];
    let expected = 0;
    for (const [index, text] of variants.entries()) {
      await promptWithNotice(10 + index, text);
      expected++;
      await waitFor(() => quotaStops.filter((q) => q.kind === "notice").length === expected);
    }

    // Google generic exhaustion text in an error frame is a quota error stop.
    send({
      id: 20, method: "session/prompt",
      params: {
        sessionId: "native-v",
        testFrames: [{ id: 20, error: { code: 429, message: "Resource has been exhausted (e.g. check quota)." } }],
      },
    });
    await waitFrame(20);
    await waitFor(() => quotaStops.some((q) => q.kind === "error"));

    // agy 1.5.31 wording in an error frame message is a quota error stop (isQuotaError branch).
    const beforeErr1531 = quotaStops.length;
    send({
      id: 22, method: "session/prompt",
      params: {
        sessionId: "native-v",
        testFrames: [{ id: 22, error: { code: 429, message: "You've reached your quota limit. Resets in 2h." } }],
      },
    });
    await waitFrame(22);
    await waitFor(() => quotaStops.length === beforeErr1531 + 1);
    assert.equal(quotaStops.at(-1)!.kind, "error");

    // agy 1.6.x scoped soft-quota wording in an error frame is a quota error stop (binary @102482983).
    const beforeErrScoped = quotaStops.length;
    send({
      id: 27, method: "session/prompt",
      params: {
        sessionId: "native-v",
        testFrames: [{ id: 27, error: { code: 429, message: "You've reached your Gemini 2.5 Pro quota limit. Resets in 2h." } }],
      },
    });
    await waitFrame(27);
    await waitFor(() => quotaStops.length === beforeErrScoped + 1);
    assert.equal(quotaStops.at(-1)!.kind, "error");

    // agy credits hard stop in an error frame is a quota error stop (binary @102512250).
    const beforeErrCredits = quotaStops.length;
    send({
      id: 28, method: "session/prompt",
      params: {
        sessionId: "native-v",
        testFrames: [{ id: 28, error: { code: 429, message: "Your AI credits balance is too low to continue." } }],
      },
    });
    await waitFrame(28);
    await waitFor(() => quotaStops.length === beforeErrCredits + 1);
    assert.equal(quotaStops.at(-1)!.kind, "error");

    // Guard: notice followed by another non-empty line is NOT a terminal notice.
    const prior = quotaStops.length;
    await promptWithNotice(21, "Done.\n\n⚠️ Individual quota reached. Resets in 45s.\nHere is more output after the notice.");
    await sleep(100);
    assert.equal(quotaStops.length, prior);

    // Guard: agy 1.5.31 wording quoted inside a closed code fence is an example, not a notice.
    await promptWithNotice(23, "Example:\n```text\nYou've reached your quota limit. Resets in 2h.\n```");
    await sleep(100);
    assert.equal(quotaStops.length, prior);

    // Guard: agy 1.5.31 wording as the final line INSIDE an unclosed fence must not trigger
    // (exercises the fence-state scan itself, not just the final-line rule).
    await promptWithNotice(24, "```text\n\nYou've reached your quota limit. Resets in 2h.");
    await sleep(100);
    assert.equal(quotaStops.length, prior);

    // Guard: agy 1.5.31 wording followed by another non-empty line is NOT terminal.
    await promptWithNotice(25, "Done.\n\nYou've reached your quota limit. Resets in 45s.\nHere is more output after the notice.");
    await sleep(100);
    assert.equal(quotaStops.length, prior);

    // Guard: agy 1.6.x scoped wording inside a closed code fence is an example, not a notice.
    await promptWithNotice(29, "Example:\n```text\nYou've reached your Gemini 2.5 Pro quota limit. Resets in 2h.\n```");
    await sleep(100);
    assert.equal(quotaStops.length, prior);

    // Guard: agy credits hard stop followed by another non-empty line is NOT terminal.
    await promptWithNotice(30, "Done.\n\nYour AI credits balance is too low to continue.\nHere is more output after the notice.");
    await sleep(100);
    assert.equal(quotaStops.length, prior);

    // Guard: the notice path requires end_turn — the same wording on another stop reason is inert.
    send({
      id: 26, method: "session/prompt",
      params: {
        sessionId: "native-v",
        testFrames: [
          { method: "session/update", params: { sessionId: "native-v", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done.\n\nYou've reached your quota limit. Resets in 45s." } } } },
          { id: 26, result: { stopReason: "max_tokens" } },
        ],
      },
    });
    await waitFrame(26);
    await sleep(100);
    assert.equal(quotaStops.length, prior);
  } finally {
    rl.close();
    if (bridge.exitCode === null) bridge.kill();
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
