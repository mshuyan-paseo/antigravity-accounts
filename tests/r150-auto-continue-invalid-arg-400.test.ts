import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RuntimeBroker, type AutoContinueEvent, type BridgeQuotaStop } from "../server/runtime-broker.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, "..");
const fakeChildScript = join(testDir, "runtime-fake-acp.mjs");
// Spawn the maintained bridge itself (not a mock). After `npm run generate:runtime` this source is
// byte-identical to AGY_BRIDGE in server/runtime-assets.generated.ts (guarded by runtime-assets.test.ts).
const bridgeScript = join(repoRoot, "runtime", "agy-bridge.mjs");
const INVALID_ARGUMENT_TAIL = "⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
const LEGACY_LINE1 = "⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error";
const LEGACY_LINE2 = "Output retries exhausted after 4 attempts";
const INVALID_CATEGORY = "invalid-argument-400";
const LEGACY_CATEGORY = "gen-retry-exhausted";

async function waitFor(predicate: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(20);
  }
}

async function setup(t: TestContext, extraEnv: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "r150-auto-continue-"));
  const quotaStops: BridgeQuotaStop[] = [];
  const autoEvents: AutoContinueEvent[] = [];
  const broker = new RuntimeBroker(dir, {
    onQuotaStop: (ev) => quotaStops.push(ev),
    onAutoContinueEvent: (ev) => autoEvents.push(ev),
  });
  await broker.start();
  assert.equal(broker.isBlocked(), true, "U3 fail-closed: constructor starts with gate blocked");
  broker.setGate(false);
  assert.equal(broker.isBlocked(), false, "fixture explicitly opens the gate to model steady state");
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env: {
      ...process.env,
      AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-1",
      TEST_RUNTIME_EMAIL: "first@example.test",
      AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10",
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
  const innerCompletions = () => chunkTexts().filter((text) => text.includes("已继续完成任务。")).length;
  const spoolFiles = async () => (await readdir(join(dir, "blocked-prompts")).catch(() => [])).filter((n) => n.endsWith(".json"));
  const ensureReady = async () => {
    send({ id: 1, method: "initialize" });
    await waitFrame(1);
    send({ id: 2, method: "session/load", params: { sessionId: "native-1" } });
    await waitFrame(2);
    await waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-1" && b.ready));
  };
  const sendTextPrompt = (id: number, chunks: string[]) => send({
    id,
    method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        ...chunks.map((text) => ({
          method: "session/update",
          params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
        })),
        { id, result: { stopReason: "end_turn" } },
      ],
    },
  });
  const autoLines = () => stderr.filter((line) => line.includes("[agy-bridge] auto-continue "));
  const eventsNamed = (event: string) => autoEvents.filter((ev) => ev.event === event);
  t.after(async () => {
    rl.close();
    rlErr.close();
    if (bridge.exitCode === null) bridge.kill();
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir, broker, bridge, frames, stderr, autoEvents, send, waitFrame, chunkTexts, notices, innerCompletions,
    spoolFiles, quotaStops, ensureReady, sendTextPrompt, autoLines, eventsNamed,
  };
}

test("R150 G1/G2/G6: INVALID_ARGUMENT (code 400) tail variants and normal reply followed by blank line auto-continue in-turn, while legacy generation-retry signature stays compatible", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BREAKER_MAX: "100", AGY_AUTO_CONTINUE_BACKOFF_MS: "5,5,5" });
  await h.ensureReady();
  const positives: Array<{ label: string; chunks: string[]; category: string }> = [
    { label: "single-line warning emoji (VS16)", chunks: [INVALID_ARGUMENT_TAIL], category: INVALID_CATEGORY },
    { label: "bare warning sign with leading blank lines", chunks: ["\n\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument."], category: INVALID_CATEGORY },
    { label: "case-insensitive without trailing periods", chunks: ["invalid_argument (code 400): request contains an invalid argument"], category: INVALID_CATEGORY },
    { label: "spacing variants around parens and colon", chunks: ["INVALID_ARGUMENT(code 400):  Request contains an invalid argument."], category: INVALID_CATEGORY },
    { label: "folded two lines with colon", chunks: ["⚠️ INVALID_ARGUMENT (code 400):\nRequest contains an invalid argument."], category: INVALID_CATEGORY },
    { label: "folded two lines without colon and period", chunks: ["INVALID_ARGUMENT (code 400)\nRequest contains an invalid argument"], category: INVALID_CATEGORY },
    { label: "normal reply + blank line + warning in next streamed chunk", chunks: ["我已经分析了目录结构，结论如下。\n\n", INVALID_ARGUMENT_TAIL], category: INVALID_CATEGORY },
    { label: "normal multi-paragraph reply + blank line + folded warning split across chunks", chunks: ["先说明一下背景。\n\n第一段正常回复。\n\n", "⚠️ INVALID_ARGUMENT (code 400):\n", "Request contains an invalid argument."], category: INVALID_CATEGORY },
    { label: "closed code fence earlier in the reply followed by blank line + real tail outside fence", chunks: ["示例：\n```json\n{\"a\":1}\n```\n\n" + INVALID_ARGUMENT_TAIL], category: INVALID_CATEGORY },
    { label: "legacy two-line generation retry exhaustion unchanged", chunks: [`前置输出。\n${LEGACY_LINE1}\n`, LEGACY_LINE2], category: LEGACY_CATEGORY },
  ];
  let id = 100;
  for (const [index, item] of positives.entries()) {
    const current = id++;
    const beforeNotices = h.notices().length;
    const beforeInner = h.innerCompletions();
    h.sendTextPrompt(current, item.chunks);
    const res = await h.waitFrame(current);
    assert.equal(res.result?.stopReason, "end_turn", item.label);
    assert.equal(h.notices().length, beforeNotices + 1, `${item.label}: exactly one continuation notice`);
    assert.match(h.notices().at(-1)!, /自动续跑 1\/3/, item.label);
    assert.equal(h.innerCompletions(), beforeInner + 1, `${item.label}: inner continuation streamed into the same turn`);
    await waitFor(() => h.eventsNamed("backoff").length === index + 1);
    const backoff = h.eventsNamed("backoff").at(-1)!;
    assert.equal(backoff.category, item.category, `${item.label}: structured log carries only the static error category`);
    assert.equal(backoff.count, 1, item.label);
  }
  // Structured logs never echo the raw error text, email or credentials.
  const allAuto = h.autoLines().join("\n");
  assert.equal(allAuto.includes("Request contains"), false, "auto-continue logs never copy raw tail text");
  assert.equal(allAuto.includes("INVALID_ARGUMENT"), false, "auto-continue logs carry only the lowercase category id");
  assert.equal(allAuto.includes("@example.test"), false, "auto-continue logs never contain account emails");
  assert.equal((await h.spoolFiles()).length, 0);
});

test("R150 protocol replay: real agy-bridge.mjs holds the outer end_turn for a streamed normal reply + blank line + warning INVALID_ARGUMENT (code 400) tail, continues once in-turn and logs only the error category", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "300,300,300" });
  await h.ensureReady();
  // Real recorded shape: agy streams a normal assistant reply, a blank line, then the API error as
  // an ordinary agent_message_chunk, and finally answers the prompt with a normal end_turn.
  h.sendTextPrompt(3, ["已完成初步检查，下面是结论。\n\n", INVALID_ARGUMENT_TAIL]);
  await waitFor(() => h.notices().length >= 1, 1_500);
  assert.equal(h.frames.some((f) => f.id === 3 && (f.result || f.error)), false, "outer response held during backoff");
  assert.equal(h.broker.snapshot().some((b) => b.agentId === "agent-1" && b.busy), true, "held turn stays busy");
  const res = await h.waitFrame(3);
  assert.equal(res.result?.stopReason, "end_turn");
  assert.equal(h.notices().length, 1);
  assert.match(h.notices()[0]!, /自动续跑 1\/3/);
  assert.equal(h.innerCompletions(), 1, "inner output streamed into the same outer turn");
  const innerChunkIndex = h.frames.findIndex((f) => f.method === "session/update" && String(f.params?.update?.content?.text ?? "").includes("已继续完成任务。"));
  const outerResultIndex = h.frames.findIndex((f) => f.id === 3 && f.result !== undefined);
  assert.ok(innerChunkIndex >= 0 && innerChunkIndex < outerResultIndex, "inner output precedes the single outer settlement");
  assert.equal(h.frames.filter((f) => f.id === 3 && (f.result || f.error)).length, 1, "outer settles exactly once");
  assert.equal(h.frames.some((f) => typeof f.id === "string" && f.id.startsWith("ac:")), false, "private inner id never leaks");
  assert.equal(h.frames.some((f) => f.method === "session/update" && f.params?.update?.sessionUpdate === "user_message_chunk"), false, "no ghost user bubble");
  assert.equal((await h.spoolFiles()).length, 0, "continuation is not a gate rejection");
  await waitFor(() => h.eventsNamed("inner").length === 1 && h.eventsNamed("backoff").length === 1);
  assert.equal(h.eventsNamed("backoff")[0]!.category, INVALID_CATEGORY);
  assert.equal(h.eventsNamed("inner")[0]!.category, INVALID_CATEGORY);
  await waitFor(() => h.autoLines().some((line) => line.includes('"event":"inner"')));
  const innerLog = h.autoLines().find((line) => line.includes('"event":"inner"'))!;
  assert.ok(innerLog.includes(`"category":"${INVALID_CATEGORY}"`), "bridge stderr event carries the static category");
  assert.equal(h.autoLines().join("\n").includes("Request contains"), false, "no raw tail text is logged");
});

test("R150 G3: inner continuation rounds that keep ending with INVALID_ARGUMENT (code 400) stop at the default maxPerTurn=3 cap with a stop notice", async (t) => {
  const h = await setup(t, {
    TEST_RUNTIME_INNER_ERROR_ROUNDS: "5",
    TEST_RUNTIME_INNER_ERROR_TAIL: INVALID_CATEGORY,
    AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10",
  });
  await h.ensureReady();
  h.sendTextPrompt(3, ["正常回复。\n\n", INVALID_ARGUMENT_TAIL]);
  const res = await h.waitFrame(3);
  assert.equal(res.result?.stopReason, "end_turn", "exhausted cap releases the last real inner end_turn");
  const progress = h.notices().filter((n) => /自动续跑 \d\/3/.test(n));
  assert.equal(progress.length, 3, "exactly the default three continuation rounds");
  for (const n of [1, 2, 3]) assert.equal(progress.filter((p) => p.includes(`自动续跑 ${n}/3`)).length, 1, `round ${n} notice`);
  assert.equal(h.notices().filter((n) => n.includes("已达单回合上限 3 次")).length, 1, "stop notice explains the default cap");
  await waitFor(() => h.eventsNamed("stop").some((ev) => ev.reason === "max-per-turn"));
  const stop = h.eventsNamed("stop").find((ev) => ev.reason === "max-per-turn")!;
  assert.equal(stop.category, INVALID_CATEGORY);
  assert.equal(stop.count, 3);
  assert.equal(h.eventsNamed("inner").length, 3);
  await sleep(80);
  assert.equal(h.eventsNamed("inner").length, 3, "no fourth inner round is ever sent");
  assert.equal(h.frames.filter((f) => f.id === 3 && (f.result || f.error)).length, 1, "outer settles exactly once");
  assert.ok(h.autoLines().some((line) => line.includes('"reason":"max-per-turn"') && line.includes(`"category":"${INVALID_CATEGORY}"`)));
});

test("R150 G3: a session that keeps hitting INVALID_ARGUMENT (code 400) across inner rounds trips the default 10-minute breakerMax=6 circuit breaker", async (t) => {
  const h = await setup(t, {
    TEST_RUNTIME_INNER_ERROR_ROUNDS: "10",
    TEST_RUNTIME_INNER_ERROR_TAIL: INVALID_CATEGORY,
    AGY_AUTO_CONTINUE_MAX_PER_TURN: "10",
    AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10",
  });
  await h.ensureReady();
  h.sendTextPrompt(3, ["正常回复。\n\n", INVALID_ARGUMENT_TAIL]);
  const res = await h.waitFrame(3);
  assert.equal(res.result?.stopReason, "end_turn", "breaker releases the error turn for manual handling");
  const progress = h.notices().filter((n) => /自动续跑 \d+\/10/.test(n));
  assert.equal(progress.length, 6, "default breakerMax=6 allows six continuation starts in the sliding window");
  assert.ok(progress.at(-1)!.includes("自动续跑 6/10"));
  assert.equal(h.notices().filter((n) => n.includes("熔断阈值")).length, 1, "breaker stop notice is emitted");
  await waitFor(() => h.eventsNamed("stop").some((ev) => ev.reason === "breaker"));
  const stop = h.eventsNamed("stop").find((ev) => ev.reason === "breaker")!;
  assert.equal(stop.category, INVALID_CATEGORY);
  assert.equal(stop.count, 6);
  assert.equal(h.eventsNamed("inner").length, 6);
  await sleep(80);
  assert.equal(h.eventsNamed("inner").length, 6, "no seventh inner round after the breaker trips");
  assert.ok(h.autoLines().some((line) => line.includes('"reason":"breaker"') && line.includes(`"category":"${INVALID_CATEGORY}"`)));
});

test("R150 G5: disabling auto-continue suppresses INVALID_ARGUMENT (code 400) continuation and hot-enabling it restores the behavior", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_ENABLED: "false", AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10" });
  await h.ensureReady();
  h.sendTextPrompt(3, ["正常回复。\n\n", INVALID_ARGUMENT_TAIL]);
  const disabled = await h.waitFrame(3);
  assert.equal(disabled.result?.stopReason, "end_turn");
  await sleep(100);
  assert.equal(h.notices().length, 0, "disabled config releases the end_turn immediately");
  assert.equal(h.innerCompletions(), 0);
  assert.equal(h.eventsNamed("backoff").length, 0);
  assert.equal(h.eventsNamed("inner").length, 0);
  h.broker.setAutoContinueConfig({ enabled: true, maxPerTurn: 3, breakerMax: 6 });
  await sleep(120);
  h.sendTextPrompt(4, ["正常回复。\n\n", INVALID_ARGUMENT_TAIL]);
  const enabled = await h.waitFrame(4);
  assert.equal(enabled.result?.stopReason, "end_turn");
  assert.equal(h.notices().length, 1, "hot-enabled config continues the new 400 tail");
  assert.equal(h.innerCompletions(), 1);
  await waitFor(() => h.eventsNamed("backoff").length === 1);
  assert.equal(h.eventsNamed("backoff")[0]!.category, INVALID_CATEGORY);
});

test("R150 G2: quota errors, soft-quota notices and authentication errors take priority over an INVALID_ARGUMENT (code 400) tail and never continue", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "10,10,10" });
  await h.ensureReady();
  // a) hard quota error frame after a 400 tail: quota error wins and settles with the original error.
  h.send({
    id: 3,
    method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `正常回复。\n\n${INVALID_ARGUMENT_TAIL}` } } } },
        { id: 3, error: { code: 429, message: "Your model quota has been exhausted", data: { reason: "MODEL_QUOTA_EXHAUSTED" } } },
      ],
    },
  });
  const quotaError = await h.waitFrame(3);
  assert.equal(quotaError.error?.code, 429);
  await waitFor(() => h.quotaStops.some((q) => q.kind === "error"));
  // b) soft-quota notice tail after a 400 tail: notice path takes priority and translates to -32042.
  h.sendTextPrompt(4, [`先输出一段回复。\n\n${INVALID_ARGUMENT_TAIL}\n\nYou've reached your quota limit. Resets in 2h3m4s.`]);
  const quotaNotice = await h.waitFrame(4);
  assert.equal(quotaNotice.error?.code, -32042, "soft-quota notice is translated instead of auto-continued");
  assert.equal(quotaNotice.error?.data?.kind, "quota-notice");
  await waitFor(() => h.quotaStops.some((q) => q.kind === "notice"));
  // c) authentication error frame after a 400 tail: auth failure is surfaced, never continued.
  h.send({
    id: 5,
    method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `正常回复。\n\n${INVALID_ARGUMENT_TAIL}` } } } },
        { id: 5, error: { code: -32000, message: "UNAUTHENTICATED: invalid_grant token revoked" } },
      ],
    },
  });
  const authError = await h.waitFrame(5);
  assert.equal(authError.error?.code, -32000);
  assert.match(authError.error?.message ?? "", /UNAUTHENTICATED/);
  await sleep(150);
  assert.equal(h.notices().length, 0, "quota/auth paths never auto-continue");
  assert.equal(h.innerCompletions(), 0);
  assert.equal(h.eventsNamed("backoff").length, 0);
  assert.equal(h.eventsNamed("inner").length, 0);
});

test("R150 G1: fenced, quoted, mid-body, trailing-text, prose-glued and other 400 wordings never trigger continuation", async (t) => {
  const h = await setup(t, { AGY_AUTO_CONTINUE_BACKOFF_MS: "20,20,20" });
  await h.ensureReady();
  const cases: Array<[string, string]> = [
    ["closed backtick fence", "```text\n" + INVALID_ARGUMENT_TAIL + "\n```"],
    ["unclosed backtick fence with blank line before tail", "```\n\n" + INVALID_ARGUMENT_TAIL],
    ["closed tilde fence", "~~~\n" + INVALID_ARGUMENT_TAIL + "\n~~~"],
    ["closed fence after prose", "这是输出：\n\n```\n" + INVALID_ARGUMENT_TAIL + "\n```"],
    ["blockquote single line", "> " + INVALID_ARGUMENT_TAIL],
    ["blockquote folded both lines", "> ⚠️ INVALID_ARGUMENT (code 400):\n> Request contains an invalid argument."],
    ["blockquote head only prefixed", "> ⚠️ INVALID_ARGUMENT (code 400):\nRequest contains an invalid argument."],
    ["mid-body followed by more output", INVALID_ARGUMENT_TAIL + "\n后续还有正常输出内容。"],
    ["mid-body with blank lines around but text after", "讨论：\n\n" + INVALID_ARGUMENT_TAIL + "\n\n后续说明。"],
    ["trailing discussion paragraph", "前面的讨论。\n\n" + INVALID_ARGUMENT_TAIL + "\n\n上面是报错示例的讨论，并非真实错误。"],
    ["glued prose directly before single-line tail without blank line", "我刚刚看到一条报错：\n" + INVALID_ARGUMENT_TAIL],
    ["glued prose directly before folded tail without blank line", "我刚刚看到一条报错：\n⚠️ INVALID_ARGUMENT (code 400):\nRequest contains an invalid argument."],
    ["inline prose on the same line before warning", "日志里写着 ⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument."],
    ["inline prose on the same line without warning", "日志里写着 INVALID_ARGUMENT (code 400): Request contains an invalid argument."],
    ["inline code discussion with trailing explanation", "如果看到 `" + INVALID_ARGUMENT_TAIL + "` 说明参数无效。"],
    ["indented code block", "    " + INVALID_ARGUMENT_TAIL],
    ["bullet list item", "- " + INVALID_ARGUMENT_TAIL],
    ["leading space before warning", " " + INVALID_ARGUMENT_TAIL],
    ["other 400 wording: invalid JSON payload", "INVALID_ARGUMENT (code 400): Invalid JSON payload received. Unknown name \"foo\"."],
    ["other 400 wording: different status", "FAILED_PRECONDITION (code 400): Request contains an invalid argument."],
    ["same wording but code 403", "INVALID_ARGUMENT (code 403): Request contains an invalid argument."],
    ["same wording with extra sentence on the line", "INVALID_ARGUMENT (code 400): Request contains an invalid argument. Please check the request."],
    ["same wording with parenthetical suffix", "INVALID_ARGUMENT (code 400): Request contains an invalid argument. (request_id: abc)"],
    ["body only without INVALID_ARGUMENT head", "Request contains an invalid argument."],
    ["head only without body", "⚠️ INVALID_ARGUMENT (code 400):"],
    ["folded follow-up explanation after the body", "⚠️ INVALID_ARGUMENT (code 400):\nRequest contains an invalid argument.\n\n请稍后重试。"],
    ["different wording keeps the same body", "INVALID_ARGUMENT (code 400): Request contains an invalid argument, please retry."],
    ["different error with the same body", "PERMISSION_DENIED (code 400): Request contains an invalid argument."],
    ["legacy two-line signature quoted", "> " + LEGACY_LINE1 + "\n> " + LEGACY_LINE2],
  ];
  let id = 200;
  for (const [label, text] of cases) {
    const current = id++;
    h.sendTextPrompt(current, [text]);
    const res = await h.waitFrame(current);
    assert.equal(res.result?.stopReason, "end_turn", label);
  }
  await sleep(120); // longer than the backoff window: confirm no delayed continuation happened
  assert.equal(h.notices().length, 0, "no continuation for any negative case");
  assert.equal(h.innerCompletions(), 0, "no inner prompt for any negative case");
  assert.equal(h.eventsNamed("backoff").length, 0);
  assert.equal(h.eventsNamed("inner").length, 0);
  assert.equal(h.autoLines().length, 0);
  assert.equal((await h.spoolFiles()).length, 0);
});

test("R150 docs/copy contract: account screen copy names INVALID_ARGUMENT (code 400) retryable generation/request errors and the version record promotes from a bare Unreleased heading in the single history source", async () => {
  const client = await readFile(join(repoRoot, "client", "accounts-screen.tsx"), "utf8");
  const overview = await readFile(join(repoRoot, "OVERVIEW.md"), "utf8");
  const changelog = await readFile(join(repoRoot, "CHANGELOG.md"), "utf8");
  const requirements = await readFile(join(repoRoot, "REQUIREMENTS.md"), "utf8");
  assert.ok((client.match(/INVALID_ARGUMENT \(code 400\)/g) ?? []).length >= 2, "both enabled and disabled account-screen copy mention INVALID_ARGUMENT (code 400)");
  assert.ok((client.match(/可重试生成\/请求错误/g) ?? []).length >= 2, "both copy variants describe the broader retryable generation/request error family");
  assert.ok(client.includes("生成重试耗尽"), "existing generation-retry wording stays documented in the UI copy");
  assert.ok(overview.includes("INVALID_ARGUMENT (code 400)"), "OVERVIEW present-tense auto-continue narrative covers INVALID_ARGUMENT (code 400)");
  assert.ok(overview.includes("可重试生成/请求错误"), "OVERVIEW describes the unified retryable generation/request error detection");
  // Root CHANGELOG.md is the tracked single history source (release.mjs and check-docs.mjs both read it).
  // release.mjs promotes a bare `## Unreleased` or `### Unreleased` line preserving its level
  // (R228 requires the development top heading to be strictly `## Unreleased`); G1-MASTER-02
  // forbids any heading-based Unreleased section in OVERVIEW.md.
  const changelogLines = changelog.split(/\r?\n/);
  const documentTitleIndex = changelogLines.findIndex((line) => line === "# 更新日志");
  assert.equal(documentTitleIndex, 0, "CHANGELOG must start with the exact '# 更新日志' document title");
  // Anchor to the first non-blank line after the H1, never to the first line that happens to start with
  // "### ": malformed or missing top headings must fail instead of falling through to historical releases.
  const topHeadingIndex = changelogLines.findIndex((line, index) => index > documentTitleIndex && line.trim() !== "");
  assert.ok(topHeadingIndex > documentTitleIndex, "CHANGELOG must carry a top version heading after its document title");
  const topHeading = changelogLines[topHeadingIndex]!;
  const unreleasedHeadings = new Set(["## Unreleased", "### Unreleased"]);
  const releasedHeading = /^#{2,3} v(\d+\.\d+\.\d+)（(\d{4})-(\d{2})-(\d{2})）$/;
  // release.mjs promotes a bare Unreleased heading preserving its level to
  // `<level> v<package.json.version>（YYYY-MM-DD）` on the target tree. Development accepts only an
  // exact bare heading; a promoted/released heading must name the current package version exactly
  // and carry a real calendar date (not merely a matching shape).
  if (!unreleasedHeadings.has(topHeading)) {
    const released = releasedHeading.exec(topHeading);
    assert.ok(released, "released history must open with strict ##/### vX.Y.Z（YYYY-MM-DD） and no annotation or trailing text");
    const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as { version: string };
    assert.equal(released[1], pkg.version, "promoted release heading version must equal package.json.version exactly");
    const year = Number(released[2]);
    const month = Number(released[3]);
    const day = Number(released[4]);
    const date = new Date(Date.UTC(year, month - 1, day));
    assert.ok(
      date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day,
      `promoted release heading date must be a real calendar date, got ${released[2]}-${released[3]}-${released[4]}`,
    );
  }
  const versionBlocks = changelogLines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => unreleasedHeadings.has(line) || releasedHeading.test(line));
  assert.ok(versionBlocks.length > 0, "CHANGELOG carries version history sections");
  assert.equal(versionBlocks[0]!.index, topHeadingIndex, "the top heading must be the first strict version block");
  const unreleasedHead = versionBlocks.find(({ line }) => unreleasedHeadings.has(line));
  const releasedHeads = versionBlocks.filter(({ line }) => releasedHeading.test(line));
  assert.ok(releasedHeads.length > 0, "CHANGELOG carries released version sections");
  if (unreleasedHead) assert.ok(unreleasedHead.index < releasedHeads[0]!.index, "Unreleased sits before released version sections");
  // R150 shipped in v0.8.8. The change record must be inside one strict version block (a reopened
  // Unreleased block or a released block). A block ends at the earlier of the next strict version
  // heading and any next level 1-3 structural heading (`#`/`##`/`###` followed by whitespace or EOL):
  // #### subheadings remain inside their parent block, while old `##` releases, malformed `###`
  // headings and trailing text below them cannot be swallowed by the last strict block up to EOF.
  const structuralHeading = /^\s*#{1,3}(?:\s|$)/;
  const r150Block = versionBlocks.find(({ index }) => {
    const nextStrict = versionBlocks.find((block) => block.index > index)?.index ?? changelogLines.length;
    const nextStructural = changelogLines.findIndex((line, lineIndex) => lineIndex > index && structuralHeading.test(line));
    const blockEnd = Math.min(nextStrict, nextStructural >= 0 ? nextStructural : changelogLines.length);
    const body = changelogLines.slice(index + 1, blockEnd).join("\n");
    return body.includes("R150") && body.includes("INVALID_ARGUMENT (code 400)");
  });
  assert.ok(r150Block, "R150 and INVALID_ARGUMENT (code 400) must both be recorded inside one strict version block bounded by the next strict version heading or any next level 1-3 structural heading");
  const overviewHasNoUnreleased = overview.split(/\r?\n/).filter((line) => /^#{2,3}\s+Unreleased\b/i.test(line));
  assert.deepEqual(overviewHasNoUnreleased, [], "OVERVIEW keeps no heading-based Unreleased section");
  assert.ok(requirements.includes("### REQ-36："), "REQUIREMENTS records the R150 requirement entry");

  assert.ok(requirements.includes("INVALID_ARGUMENT (code 400)"), "REQUIREMENTS describes the new matched error");
});
