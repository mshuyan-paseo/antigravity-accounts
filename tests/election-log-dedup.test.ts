import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import type { ElectionDecision } from "../server/election.ts";
import type { ElectionSampleSummary } from "../server/quota-store.ts";

/**
 * fix-r5 / F1（deep-audit-r5 G2-A）回归：v0.2.6 起低压稳态选举出口（prefetch-only / low keep /
 * 耗尽冷却跳过采样）每个 tick 无条件 console.warn(electionLogLine(...))，形成约 30s 一条的
 * stderr 日志风暴。收口方案：单一纯门控 createElectionLogGate——真实 live 采样与切号动作永远
 * 放行；其中仅切号动作（及显式 reset() / 键变化）复位稳态去重键，live 采样只放行不复位
 * （R1-1：否则每 2–3 分钟的 prefetch/重采样 live 行会不断重启 10 分钟心跳）；稳态无采样出口按
 * (accountId, pressure, action, reasonCode, sampling, targetAccountId) 去重，仅键变化或距上次
 * 同键输出 >= 10 分钟心跳窗口时放行。
 * 旧代码无 server/election-log-gate.ts 导出 → 门控用例导入即失败（红）；接线用例断言当前
 * index.server.ts 仍存在绕过门控的 console.warn(electionLogLine(...)) → 断言失败（红）。
 */

const gateModule = () => import("../server/election-log-gate.ts");

type GateDecision = Pick<ElectionDecision, "action" | "pressure" | "reasonCode" | "targetAccountId">;

const steadySummary = (sampling: "fast-path" | "cooldown", over: Partial<ElectionSampleSummary> = {}): ElectionSampleSummary => ({
  candidates: 2, live: 0, cache: 2, skipped: 0, retriedSucceeded: 0, budgetExceeded: false, durationMs: 0, sampling, ...over,
});
const liveSummary = (over: Partial<ElectionSampleSummary> = {}): ElectionSampleSummary => ({
  candidates: 2, live: 2, cache: 0, skipped: 0, retriedSucceeded: 0, budgetExceeded: false, durationMs: 123, ...over,
});
const lowPrefetchOnly = (over: Partial<GateDecision> = {}): GateDecision => ({
  action: "keep", pressure: "low", reasonCode: "prefetch-only", ...over,
});
const exhaustedWait = (over: Partial<GateDecision> = {}): GateDecision => ({
  action: "wait", pressure: "exhausted", reasonCode: "no-eligible-account", ...over,
});

test("exported heartbeat constant is exactly 10 minutes", async () => {
  const { STEADY_ELECTION_LOG_HEARTBEAT_MS } = await gateModule();
  assert.equal(STEADY_ELECTION_LOG_HEARTBEAT_MS, 10 * 60_000);
});

test("10 consecutive identical low-pressure prefetch-only exits emit exactly one line", async () => {
  const { createElectionLogGate } = await gateModule();
  let clock = 0;
  const gate = createElectionLogGate({ now: () => clock });
  let emitted = 0;
  for (let i = 0; i < 10; i++) {
    // Counts/duration may drift between ticks; the decision state is unchanged, so still one line.
    const summary = steadySummary("fast-path", { durationMs: i, candidates: 2 + (i % 2) });
    if (gate.shouldEmit({ accountId: "acct-1", summary, reasonCode: "prefetch-only", decision: lowPrefetchOnly() })) emitted++;
    clock += 30_000; // TICK_NORMAL_MS cadence
  }
  assert.equal(emitted, 1, "steady prefetch-only state must not repeat every tick");
});

test("10 consecutive identical exhausted cooldown-skip wait exits emit exactly one line", async () => {
  const { createElectionLogGate } = await gateModule();
  let clock = 0;
  const gate = createElectionLogGate({ now: () => clock });
  let emitted = 0;
  for (let i = 0; i < 10; i++) {
    if (gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("cooldown"), reasonCode: "no-eligible-account", decision: exhaustedWait() })) emitted++;
    clock += 30_000;
  }
  assert.equal(emitted, 1, "steady cooldown-skip no-eligible-account state must not repeat every tick");
});

test("heartbeat window: second line at exactly 10 minutes, suppressed just before", async () => {
  const { createElectionLogGate, STEADY_ELECTION_LOG_HEARTBEAT_MS } = await gateModule();
  let clock = 0;
  const gate = createElectionLogGate({ now: () => clock });
  const call = () => gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: "prefetch-only", decision: lowPrefetchOnly() });
  assert.equal(call(), true, "first steady line emits immediately");
  clock = STEADY_ELECTION_LOG_HEARTBEAT_MS - 1;
  assert.equal(call(), false, "1ms before the window the duplicate is suppressed");
  clock = STEADY_ELECTION_LOG_HEARTBEAT_MS;
  assert.equal(call(), true, "at exactly the window the heartbeat line emits");
  clock = 2 * STEADY_ELECTION_LOG_HEARTBEAT_MS - 1;
  assert.equal(call(), false, "the window restarts from the last emitted line");
  clock = 2 * STEADY_ELECTION_LOG_HEARTBEAT_MS;
  assert.equal(call(), true);
});

test("heartbeatMs is injectable for deterministic tests", async () => {
  const { createElectionLogGate } = await gateModule();
  let clock = 0;
  const gate = createElectionLogGate({ heartbeatMs: 1_000, now: () => clock });
  const call = () => gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("cooldown"), reasonCode: "no-eligible-account", decision: exhaustedWait() });
  assert.equal(call(), true);
  clock = 999;
  assert.equal(call(), false);
  clock = 1_000;
  assert.equal(call(), true);
});

test("state transitions emit immediately even with no elapsed time", async () => {
  const { createElectionLogGate } = await gateModule();
  const gate = createElectionLogGate({ now: () => 0 });
  const call = (accountId: string, summary: ElectionSampleSummary, decision: GateDecision) =>
    gate.shouldEmit({ accountId, summary, reasonCode: decision.reasonCode, decision });
  assert.equal(call("acct-1", steadySummary("fast-path"), lowPrefetchOnly()), true);
  assert.equal(call("acct-1", steadySummary("fast-path"), lowPrefetchOnly()), false, "unchanged state suppressed");
  assert.equal(call("acct-1", steadySummary("fast-path"), lowPrefetchOnly({ reasonCode: "soft-switch-no-headroom" })), true, "reasonCode change");
  assert.equal(call("acct-1", steadySummary("fast-path"), exhaustedWait()), true, "pressure/action change");
  assert.equal(call("acct-1", steadySummary("fast-path"), exhaustedWait({ targetAccountId: "t1" })), true, "targetAccountId appears");
  assert.equal(call("acct-1", steadySummary("fast-path"), exhaustedWait({ targetAccountId: "t2" })), true, "targetAccountId change");
  assert.equal(call("acct-1", steadySummary("fast-path"), exhaustedWait()), true, "targetAccountId cleared");
  assert.equal(call("acct-2", steadySummary("fast-path"), exhaustedWait()), true, "accountId change");
  assert.equal(call("acct-2", steadySummary("cooldown"), exhaustedWait()), true, "sampling marker change");
  assert.equal(call("acct-2", steadySummary("cooldown"), exhaustedWait()), false, "new key now dedups too");
});

test("reset() makes the next identical steady exit emit immediately", async () => {
  const { createElectionLogGate } = await gateModule();
  const gate = createElectionLogGate({ now: () => 0 });
  const call = () => gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: "prefetch-only", decision: lowPrefetchOnly() });
  assert.equal(call(), true);
  assert.equal(call(), false);
  gate.reset();
  assert.equal(call(), true, "after reset the first steady line of the re-entered state emits");
  assert.equal(call(), false, "dedup resumes after the post-reset first line");
});

test("live sampling is never suppressed but does NOT reset the steady dedup key (R1-1)", async () => {
  const { createElectionLogGate } = await gateModule();
  const gate = createElectionLogGate({ now: () => 0 });
  const steady = () => gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: "prefetch-only", decision: lowPrefetchOnly() });
  const live = () => gate.shouldEmit({ accountId: "acct-1", summary: liveSummary(), reasonCode: "highest-5h-remaining" });
  assert.equal(steady(), true);
  assert.equal(steady(), false);
  for (let i = 0; i < 10; i++) {
    assert.equal(live(), true, `live sampling round ${i + 1} must always emit`);
  }
  assert.equal(steady(), false, "live rounds must not reset the steady key: the unchanged steady state stays deduped");
  gate.reset();
  assert.equal(steady(), true, "only an explicit reset (or a switch action / key change) re-opens the steady state");
  assert.equal(steady(), false);
});

test("switch action is never suppressed (even with a fast-path summary) and resets the steady key", async () => {
  const { createElectionLogGate } = await gateModule();
  const gate = createElectionLogGate({ now: () => 0 });
  const steady = () => gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: "prefetch-only", decision: lowPrefetchOnly() });
  const switchDecision: GateDecision = { action: "switch", pressure: "low", reasonCode: "idle-soft-switch", targetAccountId: "t1" };
  const switchCall = () => gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: switchDecision.reasonCode, decision: switchDecision });
  assert.equal(steady(), true);
  assert.equal(steady(), false);
  assert.equal(switchCall(), true, "a switch decision always emits");
  assert.equal(switchCall(), true, "even an identical repeated switch decision always emits");
  assert.equal(steady(), true, "the steady key was reset by the switch emission");
  assert.equal(steady(), false);
});

test("mixed cadence (R1-1): 3-minute live prefetch over one hour keeps the steady heartbeat at exactly 6 lines", async () => {
  const { createElectionLogGate } = await gateModule();
  let clock = 0;
  const gate = createElectionLogGate({ now: () => clock });
  let steadyEmitted = 0;
  let liveEmitted = 0;
  // One hour of the real low-pressure rhythm: a steady prefetch-only exit every 30s tick, plus a
  // background live prefetch summary every 180s (LOW_PREFETCH_SAMPLE_COOLDOWN_MS). Every live line
  // must emit WITHOUT restarting the 10-minute steady heartbeat.
  for (let t = 0; t < 3_600_000; t += 30_000) {
    clock = t;
    if (t % 180_000 === 0) {
      if (gate.shouldEmit({ accountId: "acct-1", summary: liveSummary(), reasonCode: "prefetch" })) liveEmitted++;
    }
    if (gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: "prefetch-only", decision: lowPrefetchOnly() })) steadyEmitted++;
  }
  assert.equal(steadyEmitted, 6, "steady prefetch-only lines follow the 10-minute heartbeat (t=0,10,...,50min), not the live cadence");
  assert.equal(liveEmitted, 20, "every live prefetch line still emits");
  // A real switch decision emits immediately and resets the steady key.
  clock = 3_600_000;
  const switchDecision: GateDecision = { action: "switch", pressure: "low", reasonCode: "idle-soft-switch", targetAccountId: "t1" };
  assert.equal(gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: switchDecision.reasonCode, decision: switchDecision }), true);
  assert.equal(gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: "prefetch-only", decision: lowPrefetchOnly() }), true, "after the switch reset, re-entering the steady state emits immediately");
  // A reasonCode change also emits immediately without any elapsed time.
  assert.equal(gate.shouldEmit({ accountId: "acct-1", summary: steadySummary("fast-path"), reasonCode: "soft-switch-no-headroom", decision: lowPrefetchOnly({ reasonCode: "soft-switch-no-headroom" }) }), true);
});

/**
 * 接线防回归：contribute() 无法在单测中安全实例化（沿用 election-exit-coverage.test.ts 的结论），
 * 因此对 index.server.ts 源码做确定性结构断言，锁定「全部选举日志出口经同一门控漏斗」。
 */
const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");

test("wiring: no ungated direct console line for electionLogLine remains anywhere in index.server.ts", () => {
  // AG-07: the single funnel emitElectionLog is gated and routes neutral telemetry through
  // emitPluginLog -> console.info. Any OTHER direct console call of electionLogLine would bypass
  // both the gate and the severity helper (and raw console.warn would mislabel stdout telemetry).
  const funnelStart = source.indexOf("function emitElectionLog(");
  assert.ok(funnelStart >= 0, "the gated funnel must exist");
  const funnelEnd = source.indexOf("\n  }", funnelStart) + "\n  }".length;
  const withoutFunnel = source.slice(0, funnelStart) + source.slice(funnelEnd);
  assert.doesNotMatch(withoutFunnel, /console\.(?:warn|info|error|log)\(\s*electionLogLine/);
});

test("wiring: evaluateAutoSwitch routes all seven exits through emitElectionLog and resets on early ok/cooldown/unverified return", () => {
  const start = source.indexOf("async function evaluateAutoSwitch(");
  assert.ok(start >= 0, "evaluateAutoSwitch must exist");
  const end = source.indexOf("void initialized.then", start);
  assert.ok(end > start);
  const body = source.slice(start, end);
  assert.doesNotMatch(body, /console\.warn/, "no direct console.warn may bypass the gate inside evaluateAutoSwitch");
  // R198 v5 adds two cold-idle-reclaim exits (cached probe + live probe) to the legacy five.
  assert.equal((body.match(/emitElectionLog\(/g) ?? []).length, 7, "all seven election exits use the single funnel");
  assert.match(body, /electionLogGate\.reset\(\)/, "the ok/cooldown/current-state-unverified early return resets the gate");
});

test("wiring: clearDecision resets the gate", () => {
  const start = source.indexOf("const clearDecision =");
  assert.ok(start >= 0);
  const end = source.indexOf("};", start);
  assert.ok(end > start);
  assert.match(source.slice(start, end), /electionLogGate\.reset\(\)/);
});

test("wiring: background live prefetch and target-fallback share the same funnel", () => {
  assert.match(source, /onSummary: \(summary\) => emitElectionLog\(excludeAccountId, summary, "prefetch"\)/, "background prefetch summary goes through the gate");
  assert.match(
    source,
    /emitElectionLog\(excludeBaseId, sampleSummary \?\? electionExitSummary\(cachedCandidates, "fast-path"\), decision\.reasonCode, decision\)/,
    "target-fallback exit goes through the gate with its decision (fast-path switch always emits)",
  );
});

test("wiring: emitElectionLog is the single gate-controlled funnel for all nine call sites", () => {
  assert.match(source, /import \{ createElectionLogGate \} from "\.\/server\/election-log-gate\.ts";/);
  const start = source.indexOf("function emitElectionLog(");
  assert.ok(start >= 0, "emitElectionLog must be defined");
  const end = source.indexOf("\n  }", start);
  assert.ok(end > start);
  const body = source.slice(start, end);
  assert.match(body, /electionLogGate\.shouldEmit\(/, "the funnel consults the gate");
  assert.match(body, /emitPluginLog\(electionLogChannel\(decision\), electionLogLine\(summary, reasonCode\)\)/, "the funnel keeps the legacy line format but routes it through the graded stdout/stderr helper");
  assert.doesNotMatch(body, /console\.warn\(/, "neutral election telemetry must not be sent to stderr");
  // 9 call sites (7 evaluateAutoSwitch exits incl. cold reclaim + prefetch + target-fallback) + 1 definition.
  assert.equal((source.match(/emitElectionLog\(/g) ?? []).length, 10);
});
