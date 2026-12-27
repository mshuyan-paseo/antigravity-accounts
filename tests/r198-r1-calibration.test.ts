/**
 * R198 终审 r1 必修-1 红→绿回归：k_g 自校准“同一连续清洁段自段起点累积到阈值采样一次”，
 * 段被打断（上升/重置变化/不清洁/乱序）立即以最新清洁读数为新基线；仅单窗达阈值保持基线。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { KCalibrator } from "../server/election-calibration.ts";
import { calibrationKey } from "../server/election-scoring.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

function q(s: number | null, w: number | null, fetchedAt: number, opts: { r5h?: number | null; rWeekly?: number | null; forbidden?: boolean } = {}): NormalizedAccountQuota {
  return {
    fetchedAt,
    tier: "PRO",
    isPro: true,
    forbidden: Boolean(opts.forbidden),
    restricted: false,
    modelNames: new Set(),
    groups: [{
      groupId: "gemini",
      name: "Gemini Models",
      w5h: { remaining: s, resetAt: opts.r5h === undefined ? NOW + 2 * HOUR : opts.r5h, observedAt: fetchedAt },
      weekly: { remaining: w, resetAt: opts.rWeekly === undefined ? NOW + 48 * HOUR : opts.rWeekly, observedAt: fetchedAt },
    }],
  };
}

const KEY = calibrationKey("PRO", "gemini");

test("R198-r1 必修-1: 清洁上升（s 或 w 任一回升）立即换基线，随后自上升读数的真实消耗采样（0.80/0.70→0.90/0.78→0.72/0.76 = 0.18/0.02 = 9.0）", () => {
  const cal = new KCalibrator();
  assert.equal(cal.observe("acct-a", q(0.80, 0.70, NOW)).changed, false);
  const rising = cal.observe("acct-a", q(0.90, 0.78, NOW + 5 * MIN));
  assert.equal(rising.changed, false, "rising clean reading never samples against the old baseline");
  assert.equal(cal.snapshot()[KEY], undefined);
  const sampled = cal.observe("acct-a", q(0.72, 0.76, NOW + 10 * MIN));
  assert.equal(sampled.changed, true, "decline after the rising reading is measured from the new baseline");
  assert.equal(sampled.samples.length, 1);
  assert.ok(Math.abs(sampled.samples[0]!.sample - 9.0) < 1e-9, `expected 0.18/0.02=9.0, got ${sampled.samples[0]?.sample}`);
  assert.ok(Math.abs(cal.getK("PRO", "gemini") - 9.0) < 1e-9);

  // Weekly-only rebound also restarts the segment at the latest clean reading.
  const calW = new KCalibrator();
  calW.observe("acct-b", q(0.80, 0.70, NOW));
  calW.observe("acct-b", q(0.78, 0.72, NOW + 5 * MIN));
  const afterW = calW.observe("acct-b", q(0.60, 0.68, NOW + 10 * MIN));
  assert.equal(afterW.changed, true);
  assert.ok(Math.abs(afterW.samples[0]!.sample - 4.5) < 1e-9, "0.18/0.04=4.5 from the weekly-rebound baseline, not 10.0 from the pre-rebound one");
});

test("R198-r1 必修-1: 重置时间戳变化超 60s 断段并以新读数起算，采样只覆盖新连续段", () => {
  const calS = new KCalibrator();
  calS.observe("acct", q(0.80, 0.70, NOW));
  const shortReset = NOW + 2 * HOUR + 61_000;
  assert.equal(calS.observe("acct", q(0.65, 0.68, NOW + 5 * MIN, { r5h: shortReset })).changed, false, "5h reset crossing breaks the segment without sampling");
  assert.equal(calS.snapshot()[KEY], undefined);
  const sampledS = calS.observe("acct", q(0.45, 0.66, NOW + 10 * MIN, { r5h: shortReset }));
  assert.equal(sampledS.changed, true);
  assert.ok(Math.abs(sampledS.samples[0]!.sample - 10) < 1e-9, "0.20/0.02=10 measured from the post-reset baseline 0.65/0.68");

  const calW = new KCalibrator();
  calW.observe("acct", q(0.80, 0.70, NOW));
  const weeklyReset = NOW + 48 * HOUR + 61_000;
  assert.equal(calW.observe("acct", q(0.70, 0.62, NOW + 5 * MIN, { rWeekly: weeklyReset })).changed, false, "weekly reset crossing breaks the segment without sampling");
  assert.equal(calW.snapshot()[KEY], undefined);
  const sampledW = calW.observe("acct", q(0.50, 0.60, NOW + 10 * MIN, { rWeekly: weeklyReset }));
  assert.equal(sampledW.changed, true);
  assert.ok(Math.abs(sampledW.samples[0]!.sample - 10) < 1e-9, "0.20/0.02=10 measured from the post-weekly-reset baseline 0.70/0.62");
});

test("R198-r1 必修-1: 不清洁读数断段并清除旧基线，下一清洁读数只成为新段起点", () => {
  const cal = new KCalibrator();
  cal.observe("acct", q(0.80, 0.70, NOW));
  // Missing 5h reset makes the reading unclean for this group; it must interrupt the segment.
  assert.equal(cal.observe("acct", q(0.79, 0.69, NOW + 5 * MIN, { r5h: null })).changed, false);
  const nextClean = cal.observe("acct", q(0.50, 0.68, NOW + 10 * MIN));
  assert.equal(nextClean.changed, false, "first clean reading after an unclean break is a fresh baseline, never paired with pre-break 0.80/0.70");
  assert.equal(cal.snapshot()[KEY], undefined);
  const sampled = cal.observe("acct", q(0.30, 0.66, NOW + 15 * MIN));
  assert.equal(sampled.changed, true);
  assert.ok(Math.abs(sampled.samples[0]!.sample - 10) < 1e-9, "0.20/0.02=10 measured only inside the new clean segment");

  // Forbidden snapshot is also a non-clean observation and clears account baselines.
  const calF = new KCalibrator();
  calF.observe("acct", q(0.80, 0.70, NOW));
  assert.equal(calF.observe("acct", q(0.70, 0.65, NOW + 5 * MIN, { forbidden: true })).changed, false);
  const afterForbidden = calF.observe("acct", q(0.50, 0.63, NOW + 10 * MIN));
  assert.equal(afterForbidden.changed, false, "forbidden read clears baseline; next clean reading starts a new segment");
  assert.equal(calF.snapshot()[KEY], undefined);
});

test("R198-r1 必修-1: 乱序（observedAt 不晚于 lastObserved）保守断段删除 key 且不作基线，后续新鲜读数起新段", () => {
  const cal = new KCalibrator();
  cal.observe("acct", q(0.80, 0.70, NOW + 10 * MIN));
  // Older clean reading arrives late: conservative policy drops segment key and does NOT use stale reading as baseline.
  const outOfOrder = cal.observe("acct", q(0.60, 0.66, NOW + 5 * MIN));
  assert.equal(outOfOrder.changed, false);
  assert.equal(cal.snapshot()[KEY], undefined);
  // First fresh reading after drop establishes new segmentStart (no sampling against the stale out-of-order reading).
  const freshStart = cal.observe("acct", q(0.55, 0.65, NOW + 15 * MIN));
  assert.equal(freshStart.changed, false);
  assert.equal(cal.snapshot()[KEY], undefined);
  // Next clean decline measures strictly from freshStart (0.55/0.65 -> 0.40/0.63 => 0.15/0.02 = 7.5).
  const next = cal.observe("acct", q(0.40, 0.63, NOW + 20 * MIN));
  assert.equal(next.changed, true, "subsequent clean decline measures from the fresh post-drop segmentStart");
  assert.ok(Math.abs(next.samples[0]!.sample - 7.5) < 1e-9, `expected 0.15/0.02=7.5 from 0.55/0.65, got ${next.samples[0]?.sample}`);
});

test("R198-r1 必修-1: 仅单窗达到阈值时不采样也不丢基线，两窗同段累计同时达阈值才采样一次", () => {
  const calDsOnly = new KCalibrator();
  calDsOnly.observe("acct", q(0.80, 0.70, NOW));
  // Δs=0.20≥0.15 but Δw=0.002<0.005: no sample, baseline retained.
  assert.equal(calDsOnly.observe("acct", q(0.60, 0.698, NOW + 5 * MIN)).changed, false);
  assert.equal(calDsOnly.snapshot()[KEY], undefined);
  // From original segment baseline: Δs=0.22, Δw=0.006 => sample 36.666… once; new baseline is current.
  const both = calDsOnly.observe("acct", q(0.58, 0.694, NOW + 10 * MIN));
  assert.equal(both.changed, true);
  assert.ok(Math.abs(both.samples[0]!.sample - (0.22 / 0.006)) < 1e-9);

  const calDwOnly = new KCalibrator();
  calDwOnly.observe("acct", q(0.80, 0.70, NOW));
  // Δw=0.020≥0.005 but Δs=0.14<0.15: no sample, baseline retained.
  assert.equal(calDwOnly.observe("acct", q(0.66, 0.68, NOW + 5 * MIN)).changed, false);
  assert.equal(calDwOnly.snapshot()[KEY], undefined);
  // From original segment baseline: Δs=0.16, Δw=0.025 => 6.4 once.
  const bothW = calDwOnly.observe("acct", q(0.64, 0.675, NOW + 10 * MIN));
  assert.equal(bothW.changed, true);
  assert.ok(Math.abs(bothW.samples[0]!.sample - 6.4) < 1e-9);

  // After a sample the current reading is the new baseline: next decline samples only its own delta.
  const calNext = new KCalibrator();
  calNext.observe("acct", q(0.80, 0.70, NOW));
  const first = calNext.observe("acct", q(0.60, 0.69, NOW + 5 * MIN));
  assert.equal(first.changed, true);
  assert.ok(Math.abs(first.samples[0]!.sample - 20) < 1e-9);
  const second = calNext.observe("acct", q(0.45, 0.675, NOW + 10 * MIN));
  assert.equal(second.changed, true);
  assert.ok(Math.abs(second.samples[0]!.sample - 10) < 1e-9);
  assert.equal(calNext.snapshot()[KEY]!.samples.length, 2);
});

test("R198-r1 必修-1: REQUIREMENTS/OVERVIEW 量纲口径改为同一连续清洁段自段起点基线累积，不再写“相邻”", async () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const req = await readFile(`${repoRoot}/REQUIREMENTS.md`, "utf8");
  const overview = await readFile(`${repoRoot}/OVERVIEW.md`, "utf8");
  for (const [name, text] of [["REQUIREMENTS.md", req], ["OVERVIEW.md", overview]] as const) {
    assert.ok(text.includes("同一连续清洁段内"), `${name} must describe the continuous clean-segment accumulation window`);
    assert.ok(text.includes("自段起点基线") || text.includes("段起点基线"), `${name} must anchor accumulation at the segment-start baseline`);
    assert.ok(!text.includes("相邻两次清洁读数"), `${name} must not keep the contradictory adjacent-pair wording`);
    assert.ok(!text.includes("相邻清洁读数"), `${name} must not keep the contradictory adjacent clean-reading wording`);
  }
});
