/** R198 终审 r1 建议-2 红→绿：冷归位持久时间戳必须 positive；谓词把 ≤0/NaN 视为缺失回退启动基线，防 1970 锚点启动即冷归位。 */
import assert from "node:assert/strict";
import test from "node:test";
import { isColdIdleReclaimDue } from "../server/election-state.ts";
import { emptyState, pluginStateSchema } from "../server/state.ts";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

function clock(overrides: Record<string, unknown> = {}) {
  return {
    now: NOW, enabled: true,
    lastRealTurnEndAt: NOW - 2 * HOUR, lastManualSwitchAt: NOW - 3 * HOUR,
    baselineAt: NOW - 5 * HOUR, allAgIdle: true, hasRunningTurn: false,
    ...overrides,
  };
}

test("R198-r1 建议-2: 持久化 schema 拒绝 0/负时间戳（positive），正数/null 仍合法", () => {
  const base = emptyState();
  for (const field of ["lastRealAgTurnEndAt", "lastManualSwitchAt"] as const) {
    assert.throws(() => pluginStateSchema.parse({ ...base, [field]: 0 }), `${field}=0 must be rejected by positive schema`);
    assert.throws(() => pluginStateSchema.parse({ ...base, [field]: -1 }), `${field}=-1 must be rejected by positive schema`);
    assert.doesNotThrow(() => pluginStateSchema.parse({ ...base, [field]: null }));
    const ok = pluginStateSchema.parse({ ...base, [field]: 1 });
    assert.equal(ok[field], 1);
  }
});

test("R198-r1 建议-2: 谓词把 0/负数/NaN 锚点视为缺失回退 baselineAt，不会把 0 当 1970 导致启动即冷归位", () => {
  // baseline observed only 59 minutes ago, zero anchors must NOT satisfy 60 minutes via 1970 epoch math.
  for (const bad of [0, -1, -1000, Number.NaN]) {
    assert.equal(isColdIdleReclaimDue(clock({
      lastRealTurnEndAt: bad, lastManualSwitchAt: null, baselineAt: NOW - 59 * MIN,
    })), false, `lastRealTurnEndAt=${String(bad)} treated as missing -> 59m baseline is not due`);
    assert.equal(isColdIdleReclaimDue(clock({
      lastRealTurnEndAt: null, lastManualSwitchAt: bad, baselineAt: NOW - 59 * MIN,
    })), false, `lastManualSwitchAt=${String(bad)} treated as missing -> 59m baseline is not due`);
    assert.equal(isColdIdleReclaimDue(clock({
      lastRealTurnEndAt: bad, lastManualSwitchAt: bad, baselineAt: NOW - 59 * MIN,
    })), false, `both ${String(bad)} treated as missing -> 59m baseline is not due`);
  }
  // Once baseline itself is ≥60m old, missing/zero anchors legitimately allow reclaim.
  assert.equal(isColdIdleReclaimDue(clock({ lastRealTurnEndAt: 0, lastManualSwitchAt: 0, baselineAt: NOW - 60 * MIN })), true);
  // A positive recent anchor still dominates (not treated as missing).
  assert.equal(isColdIdleReclaimDue(clock({ lastRealTurnEndAt: NOW - 59 * MIN, lastManualSwitchAt: 0, baselineAt: NOW - 5 * HOUR })), false);
});
