/** R198 终审 r1 必修-2 红→绿：外部烧号必须是滚动 15 分钟窗口（每个账号+组保留观测序列，先淘汰 ≥15m 旧样本再比较）。 */
import assert from "node:assert/strict";
import test from "node:test";
import { ExternalBurnTracker } from "../server/election-state.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0);
const MIN = 60_000;
const WINDOW = 15 * MIN;

function q(s: number, at: number, resetAt = NOW + 2 * 60 * MIN): NormalizedAccountQuota {
  return {
    fetchedAt: at,
    tier: "PRO",
    isPro: true,
    forbidden: false,
    restricted: false,
    modelNames: new Set(),
    groups: [{
      groupId: "gemini",
      name: "Gemini Models",
      w5h: { remaining: s, resetAt, observedAt: at },
      weekly: { remaining: 0.6, resetAt: NOW + 48 * 60 * MIN, observedAt: at },
    }],
  };
}

test("R198-r1 必修-2: t0 0.90 → t+10m 0.90 → t+16m 0.84 的 6 点下降必须标记（旧实现整窗丢弃误判静止）", () => {
  const tracker = new ExternalBurnTracker();
  tracker.observe("b", q(0.90, NOW), NOW, "cur");
  tracker.observe("b", q(0.90, NOW + 10 * MIN), NOW + 10 * MIN, "cur");
  tracker.observe("b", q(0.84, NOW + 16 * MIN), NOW + 16 * MIN, "cur");
  assert.deepEqual(tracker.burningAccountIds(NOW + 16 * MIN), ["b"], "rolling window still contains the t+10m 0.90 peak");
  assert.equal(tracker.lastBurnAt("b"), NOW + 16 * MIN);
});

test("R198-r1 必修-2: 峰值恰好满 15 分钟先被淘汰；旧峰值滑出后的下降不误报", () => {
  const exact = new ExternalBurnTracker();
  exact.observe("b", q(0.90, NOW), NOW, "cur");
  exact.observe("b", q(0.84, NOW + WINDOW), NOW + WINDOW, "cur");
  assert.deepEqual(exact.burningAccountIds(NOW + WINDOW), [], ">=15m old sample is evicted before comparing; 0.84 is a new baseline");

  const rolledOut = new ExternalBurnTracker();
  rolledOut.observe("b", q(0.90, NOW), NOW, "cur");
  rolledOut.observe("b", q(0.88, NOW + 14 * MIN), NOW + 14 * MIN, "cur"); // <5 point drop, no mark
  rolledOut.observe("b", q(0.84, NOW + 16 * MIN), NOW + 16 * MIN, "cur");
  // t0 peak aged 16m is evicted; remaining t+14m 0.88 minus 0.84 is only 4 points => no false burn.
  assert.deepEqual(rolledOut.burningAccountIds(NOW + 16 * MIN), [], "only samples inside the rolling 15m window participate");
  // A fresh peak inside the window restores detection.
  rolledOut.observe("b", q(0.90, NOW + 20 * MIN), NOW + 20 * MIN, "cur");
  rolledOut.observe("b", q(0.84, NOW + 26 * MIN), NOW + 26 * MIN, "cur");
  assert.deepEqual(rolledOut.burningAccountIds(NOW + 26 * MIN), ["b"]);
});

test("R198-r1 必修-2: 静止重读不续期；gradual declines inside window still mark; old burn expires 15m after last real decline", () => {
  const tracker = new ExternalBurnTracker();
  tracker.observe("b", q(0.90, NOW), NOW, "cur");
  tracker.observe("b", q(0.84, NOW + 1 * MIN), NOW + 1 * MIN, "cur");
  assert.deepEqual(tracker.burningAccountIds(NOW + 1 * MIN), ["b"]);
  for (let i = 2; i <= 15; i++) {
    tracker.observe("b", q(0.84, NOW + i * MIN), NOW + i * MIN, "cur");
  }
  assert.deepEqual(tracker.burningAccountIds(NOW + 1 * MIN + WINDOW - 1), ["b"], "expiry is counted from last real decline, not stationary rereads");
  assert.deepEqual(tracker.burningAccountIds(NOW + 1 * MIN + WINDOW), [], "stationary rereads never extended the mark");

  const gradual = new ExternalBurnTracker();
  gradual.observe("g", q(0.90, NOW), NOW, "cur");
  gradual.observe("g", q(0.88, NOW + 5 * MIN), NOW + 5 * MIN, "cur");
  assert.deepEqual(gradual.burningAccountIds(NOW + 5 * MIN), [], "2 points alone is below the 5 point threshold");
  gradual.observe("g", q(0.85, NOW + 10 * MIN), NOW + 10 * MIN, "cur");
  assert.deepEqual(gradual.burningAccountIds(NOW + 10 * MIN), ["g"], "cumulative 5 point decline from peak inside window marks on the real decline");
  gradual.observe("g", q(0.85, NOW + 12 * MIN), NOW + 12 * MIN, "cur");
  assert.equal(gradual.lastBurnAt("g"), NOW + 10 * MIN, "stationary reread does not refresh timestamp");
});

test("R198-r1 必修-2: reset 变化清空该(账号,组)滚动序列；本机活跃号下降仍不标记外部烧号", () => {
  const tracker = new ExternalBurnTracker();
  const reset1 = NOW + 2 * 60 * MIN;
  const reset2 = reset1 + 5 * MIN;
  tracker.observe("b", q(0.90, NOW, reset1), NOW, "cur");
  tracker.observe("b", q(0.90, NOW + 10 * MIN, reset1), NOW + 10 * MIN, "cur");
  tracker.observe("b", q(0.84, NOW + 16 * MIN, reset2), NOW + 16 * MIN, "cur");
  assert.deepEqual(tracker.burningAccountIds(NOW + 16 * MIN), [], "reset change clears pre-reset samples instead of comparing across refill");

  const active = new ExternalBurnTracker();
  active.observe("cur", q(0.90, NOW), NOW, "cur");
  active.observe("cur", q(0.84, NOW + 16 * MIN), NOW + 16 * MIN, "cur");
  assert.deepEqual(active.burningAccountIds(NOW + 16 * MIN), [], "local active account is not external burn");
});
