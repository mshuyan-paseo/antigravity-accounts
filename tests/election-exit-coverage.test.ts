import assert from "node:assert/strict";
import test from "node:test";
import type { StandbySample } from "../server/quota-store.ts";

/**
 * fix-r4 / F2 [优化-中] 回归：选举决策的 5min 缓存快路径与冷却跳过出口此前静默
 * （sampleSummary=undefined → 不发 electionLogLine）。重设计后这些出口由纯函数
 * electionExitSummary 合成带来源标记的摘要，保证每次决策恰好一条脱敏单行日志。
 * 旧代码无 electionExitSummary 导出 → 导入即失败（红）。
 */

const cachedCandidates: StandbySample[] = [
  { accountId: "b", email: "b@example.test", source: "cache", quota: { fetchedAt: 1, tier: "PRO", isPro: true, forbidden: false, restricted: false, groups: [], modelNames: new Set() } },
  { accountId: "c", email: "c@example.test", source: "cache", quota: { fetchedAt: 1, tier: "PRO", isPro: true, forbidden: false, restricted: false, groups: [], modelNames: new Set() } },
  { accountId: "d", email: "d@example.test", source: "skipped", skipReason: "no-quota" },
];

test("fast-path exit synthesizes one sanitized election summary with the decision reasonCode", async () => {
  const { electionExitSummary, electionLogLine } = await import("../index.server.ts");
  const summary = electionExitSummary(cachedCandidates, "fast-path");
  assert.equal(summary.candidates, 3);
  assert.equal(summary.live, 0, "a cache fast path performs no live sampling");
  assert.equal(summary.cache, 2);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.retriedSucceeded, 0);
  assert.equal(summary.budgetExceeded, false);
  assert.equal(summary.sampling, "fast-path");

  const line = electionLogLine(summary, "highest-5h-remaining");
  assert.ok(line.startsWith("[antigravity-accounts] election "));
  assert.ok(!line.includes("\n"), "single line");
  const payload = JSON.parse(line.slice("[antigravity-accounts] election ".length));
  assert.equal(payload.reasonCode, "highest-5h-remaining", "reasonCode equals the decision reasonCode");
  assert.equal(payload.sampling, "fast-path");
  assert.equal(payload.candidates, 3);
  assert.doesNotMatch(line, /@example\.test|email#|"b"|"c"|"d"/, "no account identifiers or credentials");
});

test("cooldown-skip exit synthesizes one sanitized election summary marked cooldown", async () => {
  const { electionExitSummary, electionLogLine } = await import("../index.server.ts");
  const summary = electionExitSummary(cachedCandidates, "cooldown");
  assert.equal(summary.sampling, "cooldown");
  assert.equal(summary.live, 0);
  assert.equal(summary.cache, 2);
  assert.equal(summary.skipped, 1);
  const line = electionLogLine(summary, "no-eligible-account");
  const payload = JSON.parse(line.slice("[antigravity-accounts] election ".length));
  assert.equal(payload.reasonCode, "no-eligible-account");
  assert.equal(payload.sampling, "cooldown");
  assert.doesNotMatch(line, /@example\.test|email#|"b"|"c"|"d"/);
});

test("live sampling summary keeps its legacy byte shape (no sampling marker added)", async () => {
  const { electionLogLine } = await import("../index.server.ts");
  const line = electionLogLine(
    { candidates: 2, live: 1, cache: 1, skipped: 0, retriedSucceeded: 1, budgetExceeded: false, durationMs: 123 },
    "highest-5h-remaining",
  );
  assert.equal(
    line,
    '[antigravity-accounts] election {"candidates":2,"live":1,"cache":1,"skipped":0,"retriedSucceeded":1,"budgetExceeded":false,"durationMs":123,"reasonCode":"highest-5h-remaining"}',
    "the live sampling exit must remain byte-identical (sampling marker only on fast-path/cooldown)",
  );
});

/**
 * fix-r4 review S2：低压分支两个此前静默的决策出口（prefetch-only keep、缓存 low keep）复用同一
 * fast-path 摘要合成，保证「每个决策出口恰好一条脱敏单行」。出口接线本身由代码评审保证（contribute()
 * 无法在单测中安全实例化）；本用例锁定其所述格式与脱敏不变量。
 */
test("S2: low-pressure prefetch-only and keep exits synthesize one sanitized fast-path summary", async () => {
  const { electionExitSummary, electionLogLine } = await import("../index.server.ts");
  for (const reasonCode of ["prefetch-only", "no-eligible-account"]) {
    const summary = electionExitSummary(cachedCandidates, "fast-path");
    const line = electionLogLine(summary, reasonCode);
    assert.ok(line.startsWith("[antigravity-accounts] election "), "structured election log prefix");
    assert.ok(!line.includes("\n"), "single line");
    const payload = JSON.parse(line.slice("[antigravity-accounts] election ".length));
    assert.equal(payload.reasonCode, reasonCode, "reasonCode equals the decision reasonCode");
    assert.equal(payload.sampling, "fast-path");
    assert.equal(payload.live, 0, "a cache-based low exit performs no live sampling");
    assert.equal(payload.candidates, 3);
    assert.doesNotMatch(line, /@example\.test|email#|"b"|"c"|"d"/, "no account identifiers or credentials");
  }
});
