/**
 * R198 终审 r1 必修-4（异步窗口后冷归位资格复核 + generation）与必修-5（关闭开关挡住在途冷归位）红→绿。
 * 纯守卫 canCommitColdReclaim + index.server.ts 源码接线断言；未做真实宿主时序 E2E。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const BASELINE = NOW - 5 * HOUR;

async function loadGuard(): Promise<(input: Record<string, unknown>) => boolean> {
  const mod: any = await import("../server/election-state.ts");
  assert.equal(typeof mod.canCommitColdReclaim, "function", "election-state.ts must export pure canCommitColdReclaim guard");
  return mod.canCommitColdReclaim;
}

function allowed(overrides: Record<string, unknown> = {}) {
  return {
    switchMode: "cold-idle-reclaim" as string | undefined,
    now: NOW,
    enabled: true,
    allAgIdle: true,
    hasRunningTurn: false,
    lastRealTurnEndAt: NOW - 2 * HOUR,
    lastManualSwitchAt: NOW - 3 * HOUR,
    baselineAt: BASELINE,
    decisionGeneration: 7,
    currentGeneration: 7,
    ...overrides,
  };
}

test("R198-r1 必修-4: canCommitColdReclaim 在提交点用最新 now/最新锚点复核 ≥60 分钟、无运行回合、开关开启与 generation 一致", async () => {
  const canCommit = await loadGuard();
  assert.equal(canCommit(allowed()), true, "cold decision with unchanged generation and 60m idle is committable");
  // Non-cold modes are not this guard's concern.
  assert.equal(canCommit(allowed({ switchMode: "idle-soft", enabled: false, currentGeneration: 99 })), true, "idle-soft / hard are unaffected by cold guard");
  assert.equal(canCommit(allowed({ switchMode: "hard", enabled: false, currentGeneration: 99 })), true);
  // A real AG turn ended during the async probe window: latest anchor is only 59m59s old and generation bumped.
  assert.equal(canCommit(allowed({ now: NOW, lastRealTurnEndAt: NOW - 60 * MIN + 1, decisionGeneration: 7, currentGeneration: 8 })), false, "fresh turn end + generation mismatch aborts");
  assert.equal(canCommit(allowed({ now: NOW, lastRealTurnEndAt: NOW - 60 * MIN + 1, decisionGeneration: 8, currentGeneration: 8 })), false, "even matching generation must still recheck latest anchor at commit time");
  assert.equal(canCommit(allowed({ now: NOW, lastRealTurnEndAt: NOW - 60 * MIN, decisionGeneration: 8, currentGeneration: 8 })), true, "exact 60m and matching generation allowed");
  // Manual switch during the window resets the other anchor and bumps generation.
  assert.equal(canCommit(allowed({ lastManualSwitchAt: NOW - 59 * MIN, decisionGeneration: 7, currentGeneration: 8 })), false);
  assert.equal(canCommit(allowed({ lastManualSwitchAt: NOW - 60 * MIN, decisionGeneration: 8, currentGeneration: 8 })), true);
  // Generation is mandatory for cold: missing/stale generation fails closed even if timestamps look old.
  assert.equal(canCommit(allowed({ decisionGeneration: undefined })), false, "missing decision generation fails closed");
  assert.equal(canCommit(allowed({ decisionGeneration: 6, currentGeneration: 7 })), false, "stale generation fails closed");
  // Current running turn / non-idle blocks regardless of anchors.
  assert.equal(canCommit(allowed({ hasRunningTurn: true })), false);
  assert.equal(canCommit(allowed({ allAgIdle: false })), false);
});

test("R198-r1 必修-5: 冷归位开关在在途窗口被关闭，canCommitColdReclaim 立即拒绝提交", async () => {
  const canCommit = await loadGuard();
  assert.equal(canCommit(allowed({ enabled: false })), false, "toggle off must block in-flight cold commit even when generation/timestamps otherwise match");
  assert.equal(canCommit(allowed({ enabled: false, decisionGeneration: 8, currentGeneration: 8 })), false);
  // Toggle epoch/generation bump also invalidates the in-flight decision.
  assert.equal(canCommit(allowed({ enabled: true, decisionGeneration: 7, currentGeneration: 8 })), false, "toggle epoch bump alone also invalidates the stale decision");
  // Other switch modes remain unaffected by cold toggle.
  assert.equal(canCommit(allowed({ switchMode: "idle-soft", enabled: false, decisionGeneration: 7, currentGeneration: 8 })), true);
});

test("R198-r1 必修-4/5: index.server.ts 接线锁住 generation 递增、决策携带、提交前最新时刻/锚点复核与 autoSwitchEnabled/coldIdleReclaimEnabled 双守卫", async () => {
  const source = await readFile(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.match(source, /import\s*\{[^}]*canCommitColdReclaim[^}]*\}\s*from\s*"\.\/server\/election-state\.ts"/, "index imports pure guard from election-state");
  assert.match(source, /let\s+coldIdleGeneration\s*=\s*0\s*;/, "runtime cold-idle generation counter exists");
  // markRealTurnEnded / markManualSwitch must bump generation synchronously before/with updating anchors.
  const markReal = source.slice(source.indexOf("function markRealTurnEnded"), source.indexOf("function markManualSwitch"));
  assert.match(markReal, /coldIdleGeneration\s*\+=\s*1\s*;/, "markRealTurnEnded bumps generation");
  const markManual = source.slice(source.indexOf("function markManualSwitch"), source.indexOf("const rankingExtras"));
  assert.match(markManual, /coldIdleGeneration\s*\+=\s*1\s*;/, "markManualSwitch bumps generation");
  // Toggle branch bumps epoch-like generation so any in-flight cold decision is invalidated.
  const toggleStart = source.indexOf('if (input.action === "set-cold-idle-reclaim")');
  const toggleEnd = source.indexOf('if (input.action === "retry-resume")', toggleStart);
  assert.ok(toggleStart >= 0 && toggleEnd > toggleStart);
  assert.match(source.slice(toggleStart, toggleEnd), /coldIdleGeneration\s*\+=\s*1\s*;/, "cold toggle bumps generation epoch");
  // Decisions produced for cold mode carry the generation captured at eligibility evaluation; verification propagates it.
  assert.match(source, /coldIdleGeneration\s*:/, "cold decision is tagged with captured generation");
  // Commit guard uses latest Date.now + latest anchors and generation.
  const evaluateToTickTail = source.slice(source.indexOf("async function evaluateAutoSwitch("), source.indexOf("async function buildSnapshot("));
  const runTickBody = source.slice(source.indexOf("async function runTick("), source.indexOf("async function evaluateAutoSwitch("));
  assert.ok(runTickBody.includes("canCommitColdReclaim("), "runTick commit path calls pure canCommitColdReclaim");
  assert.match(runTickBody, /canCommitColdReclaim\(\{[\s\S]{0,900}?now:\s*Date\.now\(\)/, "commit guard recheck uses latest Date.now()");
  assert.match(runTickBody, /canCommitColdReclaim\(\{[\s\S]{0,900}?lastRealTurnEndAt:\s*lastRealTurnEndRuntime\s*\?\?\s*stateStore\.current\.lastRealAgTurnEndAt/, "commit guard reads latest real-turn anchor");
  assert.match(runTickBody, /canCommitColdReclaim\(\{[\s\S]{0,900}?lastManualSwitchAt:\s*lastManualSwitchRuntime\s*\?\?\s*stateStore\.current\.lastManualSwitchAt/, "commit guard reads latest manual-switch anchor");
  assert.match(runTickBody, /canCommitColdReclaim\(\{[\s\S]{0,900}?decisionGeneration:\s*decision\.coldIdleGeneration/, "commit guard compares decision generation");
  assert.match(runTickBody, /canCommitColdReclaim\(\{[\s\S]{0,900}?currentGeneration:\s*coldIdleGeneration/, "commit guard compares current generation");
  // Commit path explicitly rechecks cold toggle in canCommitAutoSwitch and aborts without commit when guard fails.
  assert.match(runTickBody, /decision\.switchMode !== "cold-idle-reclaim"\s*\|\|\s*stateStore\.current\.coldIdleReclaimEnabled !== false/, "canCommitAutoSwitch rechecks coldIdleReclaimEnabled for cold mode");
  assert.match(runTickBody, /!coldCommitAllowed|!coldCommitOk/, "failed cold guard aborts before exclusive commit");
  assert.ok(evaluateToTickTail.length > 0);
});
