import assert from "node:assert/strict";
import test from "node:test";
import {
  COLD_IDLE_RECLAIM_IDLE_MS,
  COLD_RECLAIM_HYSTERESIS_RATIO,
  EXTERNAL_BURN_SHORT_DROP,
  EXTERNAL_BURN_WINDOW_MS,
  K_DEFAULT,
  K_MAX,
  K_MIN,
  K_SAMPLE_WINDOW,
  RESIDUAL_MIN_R,
  SCORE_BETA,
  SCORE_C,
  SCORE_T0_HOURS,
  TOP_BAND_GAP_RATIO,
  calibrationKey,
  computeGroupPhysics,
  kFromCalibration,
  medianClampK,
  resolveK,
  scoreAndRankAccounts,
  scoreFromAggregate,
  scoreQuotaPhysics,
  type AccountPhysics,
  type CandidateAudit,
  type ScoredCandidate,
} from "../server/election-scoring.ts";
import { KCalibrator } from "../server/election-calibration.ts";
import {
  ExternalBurnTracker,
  failureBackoffDelayMs,
  isColdIdleReclaimDue,
  isFailureBackoffActive,
  nextFailureBackoff,
} from "../server/election-state.ts";
import {
  electAccount,
  previewStandbyCandidate,
  type ElectionDecision,
} from "../server/election.ts";
import {
  verifyAndReselectSwitchTarget,
} from "../server/election-target-verify.ts";
import {
  decisionAuditLine,
  decisionAuditRecord,
  pseudonymizeAccountId,
} from "../server/election-audit.ts";
import {
  emptyState,
  pluginStateSchema,
} from "../server/state.ts";
import type {
  NormalizedAccountQuota,
  NormalizedGroup,
  StandbySample,
} from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function makeGroup(
  groupId: string,
  s: number,
  w: number,
  opts: { r5h?: number | null; rWeekly?: number | null; observedAt?: number } = {},
): NormalizedGroup {
  const observedAt = opts.observedAt ?? NOW;
  return {
    groupId,
    name: groupId,
    w5h: { remaining: s, resetAt: opts.r5h === undefined ? NOW + 2 * HOUR : opts.r5h, observedAt },
    weekly: { remaining: w, resetAt: opts.rWeekly === undefined ? NOW + 48 * HOUR : opts.rWeekly, observedAt },
  };
}

function makeQuota(
  s: number,
  w: number,
  opts: {
    tier?: string | null;
    pro?: boolean;
    r5h?: number | null;
    rWeekly?: number | null;
    groups?: NormalizedGroup[];
    fetchedAt?: number;
    forbidden?: boolean;
    restricted?: boolean;
  } = {},
): NormalizedAccountQuota {
  const fetchedAt = opts.fetchedAt ?? NOW;
  return {
    fetchedAt,
    tier: opts.tier === undefined ? "PRO" : opts.tier,
    isPro: opts.pro !== false,
    forbidden: Boolean(opts.forbidden),
    restricted: Boolean(opts.restricted),
    modelNames: new Set(),
    groups: opts.groups ?? [makeGroup("gemini", s, w, { r5h: opts.r5h, rWeekly: opts.rWeekly, observedAt: fetchedAt })],
  };
}

function sample(id: string, quota: NormalizedAccountQuota | undefined, source: StandbySample["source"] = "live"): StandbySample {
  return { accountId: id, email: `${id}@example.test`, source, quota };
}

function baseRankingInput(overrides: Record<string, unknown> = {}) {
  return {
    now: NOW,
    mode: "hard" as const,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5, { rWeekly: NOW + 48 * HOUR }),
    requiredGroups: ["gemini"],
    candidates: [] as StandbySample[],
    kResolver: () => K_DEFAULT,
    hostId: "host-A",
    burningAccountIds: [] as string[],
    ...overrides,
  };
}

function quotaScore(quota: NormalizedAccountQuota, groups: readonly string[] = ["gemini"], now = NOW): AccountPhysics {
  return scoreQuotaPhysics(quota, groups, now, () => K_DEFAULT);
}

// ---------------------------------------------------------------------------
// ① 100,000+ 组合穷举不变量
// ---------------------------------------------------------------------------
test("R198-v5 ①: 104,832 组合穷举锁定 5h/周余量/截止期单调、踩点无奇点、续杯无虚报、未开封保鲜", () => {
  const sVals = [0.02, 0.05, 0.08, 0.1, 0.11, 0.15, 0.25, 0.4, 0.6, 0.8, 0.9, 0.95, 0.99, 1];
  const wVals = [0, 0.001, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.4, 0.6, 0.8, 1];
  const tVals = [0.01, 0.1, 0.24, 0.249, 0.25, 0.26, 0.5, 1, 6, 24, 72, 167, 168];
  const t5Vals = [0, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 2];
  const kVals = [K_MIN, K_DEFAULT, K_MAX];
  let combos = 0;
  let crossingCount = 0;
  let zeroScoreCount = 0;
  let sealedCount = 0;

  for (const missReset of [false, true]) {
    for (const k of kVals) {
      for (const t5h of t5Vals) {
        for (const tHours of tVals) {
          for (const w of wVals) {
            for (const s of sVals) {
              combos++;
              const shortResetAt = t5h <= 0 ? null : NOW + t5h * HOUR;
              const weeklyResetAt = missReset ? null : NOW + tHours * HOUR;
              const p = computeGroupPhysics({
                groupId: "gemini",
                k,
                shortRemaining: s,
                weeklyRemaining: w,
                shortResetAt,
                weeklyResetAt,
                now: NOW,
              });
              for (const [name, value] of Object.entries({
                W: p.W, R: p.R, R_eff: p.R_eff, T_eff: p.T_eff, u: p.u, score: p.score,
              })) {
                assert.ok(Number.isFinite(value), `${name} finite for s=${s} w=${w} t=${tHours} t5=${t5h} k=${k}`);
              }
              const expectedW = k * w;
              const expectedR = Math.min(s, expectedW);
              const canCross = t5h > 0 && s >= t5h && expectedW > s;
              const expectedReff = canCross ? Math.min(expectedW, s + 1.0) : expectedR;
              assert.ok(Math.abs(p.W - expectedW) < 1e-12, "W = k * w");
              assert.ok(Math.abs(p.R - expectedR) < 1e-12, "R = min(s, W)");
              assert.ok(Math.abs(p.R_eff - expectedReff) < 1e-12, `R_eff exact (no false cross) s=${s} w=${w} t5=${t5h} k=${k}`);
              if (canCross) {
                crossingCount++;
                assert.ok(p.R_eff > p.R + 1e-12, "physical crossing strictly boosts R_eff over R");
                assert.ok(p.R_eff <= expectedW + 1e-12, "crossing boost capped by weekly W");
              } else if (t5h > 0 && s >= t5h && expectedW <= s) {
                assert.ok(Math.abs(p.R_eff - p.R) < 1e-12, "W <= s never fabricates a crossing boost");
              }
              const expectedTeff = weeklyResetAt !== null && tHours >= 0.25 ? tHours : 168;
              assert.ok(Math.abs(p.T_eff - expectedTeff) < 1e-9, "T_eff: started >=15min uses actual deadline; imminent/missing uses conservative 168h");
              assert.ok(p.T_eff >= 0.25, "T_eff never singular");
              const expectedU = Math.min(1, expectedW / (Math.max(5, expectedTeff) / 5));
              assert.ok(Math.abs(p.u - expectedU) < 1e-12, "u exact");
              assert.ok(p.u >= 0 && p.u <= 1, "pressure clamped [0,1]");
              const expectedSealed = w >= 1 - 1e-9 && weeklyResetAt === null;
              assert.equal(p.sealed, expectedSealed, "unopened 100% weekly seal predicate");
              if (expectedSealed) sealedCount++;
              if (p.R_eff <= SCORE_C + 1e-15) {
                zeroScoreCount++;
                assert.equal(p.score, 0, "R_eff <= c => strict zero score");
              } else {
                const expectedScore = Math.max(0, 1 - SCORE_C / p.R_eff) * (1 / (p.T_eff + SCORE_T0_HOURS)) * (1 + SCORE_BETA * p.u);
                assert.ok(Math.abs(p.score - expectedScore) <= 1e-12 * Math.max(1, expectedScore), "score formula exact");
                assert.ok(p.score > 0, "positive when R_eff > c");
              }
            }
          }
        }
      }
    }
  }
  assert.ok(combos >= 100_000, `exhaustive combinations >= 100000, got ${combos}`);
  assert.equal(combos, 104_832);
  assert.ok(crossingCount > 0 && zeroScoreCount > 0 && sealedCount > 0, "grid exercises crossing, zero-score and sealed corners");

  // Monotonic sweeps (each point is a configuration pair comparison).
  let comparisons = 0;
  for (const k of kVals) {
    for (const t5h of [0, 0.1, 0.5]) {
      for (const tHours of [0.25, 1, 24, 168]) {
        for (const missReset of [false, true]) {
          const reset = (s: number, w: number) => computeGroupPhysics({
            groupId: "gemini", k, shortRemaining: s, weeklyRemaining: w,
            shortResetAt: t5h > 0 ? NOW + t5h * HOUR : null,
            weeklyResetAt: missReset ? null : NOW + tHours * HOUR, now: NOW,
          });
          // 5h remaining monotonic: increasing s never lowers R_eff or score.
          for (const w of wVals) {
            for (let i = 1; i < sVals.length; i++) {
              const lo = reset(sVals[i - 1]!, w);
              const hi = reset(sVals[i]!, w);
              comparisons++;
              assert.ok(hi.R_eff >= lo.R_eff - 1e-12, "R_eff monotone non-decreasing in 5h remaining");
              assert.ok(hi.score >= lo.score - 1e-15, `score monotone in 5h remaining s ${sVals[i - 1]}->${sVals[i]} w=${w}`);
            }
          }
          // weekly remaining monotonic: increasing w never lowers R_eff or score.
          for (const s of sVals) {
            for (let i = 1; i < wVals.length; i++) {
              const lo = reset(s, wVals[i - 1]!);
              const hi = reset(s, wVals[i]!);
              comparisons++;
              assert.ok(hi.R_eff >= lo.R_eff - 1e-12, "R_eff monotone non-decreasing in weekly remaining");
              assert.ok(hi.score >= lo.score - 1e-15, `score monotone in weekly remaining s=${s} w ${wVals[i - 1]}->${wVals[i]}`);
            }
          }
        }
      }
    }
  }
  // Effective deadline monotonic for genuinely started windows (T >= 0.25h): later reset => non-increasing score.
  const startedT = [0.25, 0.26, 0.5, 1, 6, 24, 72, 167, 168];
  for (const k of kVals) {
    for (const s of sVals) {
      for (const w of wVals) {
        let prev: ReturnType<typeof computeGroupPhysics> | undefined;
        for (const t of startedT) {
          const cur = computeGroupPhysics({
            groupId: "gemini", k, shortRemaining: s, weeklyRemaining: w,
            shortResetAt: NOW + 2 * HOUR, weeklyResetAt: NOW + t * HOUR, now: NOW,
          });
          comparisons++;
          if (prev) {
            assert.ok(cur.T_eff >= prev.T_eff - 1e-12, "effective weekly deadline monotone non-decreasing");
            assert.ok(cur.score <= prev.score + 1e-15, `later weekly reset never raises score (s=${s} w=${w} T=${t})`);
          }
          prev = cur;
        }
      }
    }
  }
  // No singularity at the R_eff = c boundary nor around the 15-minute reset knee.
  const kneeBelow = computeGroupPhysics({ groupId: "gemini", k: 14, shortRemaining: 0.9, weeklyRemaining: 0.9, shortResetAt: NOW + 0.5 * HOUR, weeklyResetAt: NOW + 0.249 * HOUR, now: NOW });
  const kneeAt = computeGroupPhysics({ groupId: "gemini", k: 14, shortRemaining: 0.9, weeklyRemaining: 0.9, shortResetAt: NOW + 0.5 * HOUR, weeklyResetAt: NOW + 0.25 * HOUR, now: NOW });
  const kneeOver = computeGroupPhysics({ groupId: "gemini", k: 14, shortRemaining: 0.9, weeklyRemaining: 0.9, shortResetAt: NOW + 0.5 * HOUR, weeklyResetAt: NOW + 0.2501 * HOUR, now: NOW });
  assert.equal(kneeBelow.T_eff, 168);
  assert.ok(Math.abs(kneeAt.T_eff - 0.25) < 1e-12);
  assert.ok(Math.abs(kneeOver.T_eff - 0.2501) < 1e-12);
  for (const p of [kneeBelow, kneeAt, kneeOver]) {
    assert.ok(Number.isFinite(p.score) && p.score >= 0 && p.score < 1, "imminent reset knee yields finite bounded score, no blow-up");
  }
  const atC = computeGroupPhysics({ groupId: "gemini", k: 4, shortRemaining: 0.1, weeklyRemaining: 0.025, shortResetAt: NOW + 2 * HOUR, weeklyResetAt: NOW + 48 * HOUR, now: NOW });
  const belowC = computeGroupPhysics({ groupId: "gemini", k: 4, shortRemaining: 0.0999, weeklyRemaining: 0.025, shortResetAt: NOW + 2 * HOUR, weeklyResetAt: NOW + 48 * HOUR, now: NOW });
  const aboveC = computeGroupPhysics({ groupId: "gemini", k: 4, shortRemaining: 0.1001, weeklyRemaining: 0.0251, shortResetAt: NOW + 2 * HOUR, weeklyResetAt: NOW + 48 * HOUR, now: NOW });
  assert.equal(atC.score, 0);
  assert.equal(belowC.score, 0);
  assert.ok(aboveC.score > 0 && aboveC.score < 0.0001, "continuous from the right at c without singularity");
  console.log(`[r198-v5] exhaustiveGridCombos=${combos} monotonicComparisons=${comparisons} crossing=${crossingCount} zeroScore=${zeroScoreCount} sealed=${sealedCount}`);
});

// ---------------------------------------------------------------------------
// ② 量纲 k 自校准：双重置不变 + 最近 5 条滚动中位数抗离群 + 钳位持久化
// ---------------------------------------------------------------------------
test("R198-v5 ②: k 默认 14、钳位 [4,25]，同一连续清洁段内自段起点基线累计达阈值时采样", () => {
  assert.equal(K_DEFAULT, 14);
  assert.equal(K_MIN, 4);
  assert.equal(K_MAX, 25);
  assert.equal(K_SAMPLE_WINDOW, 5);
  const cal = new KCalibrator();
  const q = (s: number, w: number, at: number, r5h = NOW + 2 * HOUR, rWeekly = NOW + 48 * HOUR) =>
    makeQuota(s, w, { fetchedAt: at, r5h, rWeekly });
  assert.equal(cal.getK("PRO", "gemini"), 14, "initial default k=14");
  assert.equal(cal.getK(null, "gemini"), 14);

  const t0 = NOW;
  cal.observe("acct-a", q(0.9, 0.8, t0));
  // Δs = 0.149 < 0.15: no sample, baseline is kept so the next cumulative decline can still qualify.
  const belowDs = cal.observe("acct-a", q(0.751, 0.795, t0 + 5 * MINUTE));
  assert.equal(belowDs.changed, false);
  assert.equal(cal.getK("PRO", "gemini"), 14);
  // A different account never pairs with acct-a's baseline.
  cal.observe("acct-b", q(0.7, 0.7, t0 + 6 * MINUTE));
  assert.equal(cal.snapshot()[calibrationKey("PRO", "gemini")], undefined);
  // Cumulative decline Δs=0.3 Δw=0.02 => ratio 15 written for acct-a.
  const sampled = cal.observe("acct-a", q(0.6, 0.78, t0 + 10 * MINUTE));
  assert.equal(sampled.changed, true);
  assert.equal(sampled.samples.length, 1);
  assert.ok(Math.abs(sampled.samples[0]!.sample - 15) < 1e-9);
  assert.ok(Math.abs(cal.getK("PRO", "gemini") - 15) < 1e-9);
  assert.deepEqual(cal.snapshot()[calibrationKey("PRO", "gemini")]!.samples.map((n) => Number(n.toFixed(6))), [15]);

  // Short-window reset crossed by >60s: no sample, window untouched, baseline rebased.
  const afterShortReset = cal.observe("acct-a", q(0.3, 0.75, t0 + 15 * MINUTE, NOW + 2 * HOUR + 61_000, NOW + 48 * HOUR));
  assert.equal(afterShortReset.changed, false);
  assert.equal(cal.snapshot()[calibrationKey("PRO", "gemini")]!.samples.length, 1);
  // Same reset within 60s tolerance is still clean: Δs=.15 Δw=.01 => ratio15 (second sample).
  const toleranced = cal.observe("acct-a", q(0.15, 0.74, t0 + 20 * MINUTE, NOW + 2 * HOUR + 61_000 + 59_000, NOW + 48 * HOUR));
  assert.equal(toleranced.changed, true);
  assert.equal(cal.snapshot()[calibrationKey("PRO", "gemini")]!.samples.length, 2);

  // Weekly-reset crossing by >60s: no sample / no contamination (fresh account baseline).
  const cal2 = new KCalibrator();
  cal2.observe("acct-w", q(0.9, 0.8, t0, NOW + 2 * HOUR, NOW + 48 * HOUR));
  const crossWeek = cal2.observe("acct-w", q(0.7, 0.75, t0 + 5 * MINUTE, NOW + 2 * HOUR, NOW + 48 * HOUR + 61_000));
  assert.equal(crossWeek.changed, false);
  assert.equal(cal2.getK("PRO", "gemini"), 14);
  assert.equal(cal2.snapshot()[calibrationKey("PRO", "gemini")], undefined);
  // After rebasing on the new weekly cycle, a clean decline records normally.
  const afterRebase = cal2.observe("acct-w", q(0.5, 0.74, t0 + 10 * MINUTE, NOW + 2 * HOUR, NOW + 48 * HOUR + 61_000));
  assert.equal(afterRebase.changed, true);
  assert.ok(Math.abs(afterRebase.samples[0]!.sample - 20) < 1e-9);

  // Δw below 0.005 never samples even when Δs is huge, and keeps the segment baseline.
  const cal3 = new KCalibrator();
  cal3.observe("acct-c", q(0.9, 0.5, t0));
  const tinyWeekly = cal3.observe("acct-c", q(0.1, 0.4959, t0 + 5 * MINUTE));
  assert.equal(tinyWeekly.changed, false);
  assert.equal(cal3.snapshot()[calibrationKey("PRO", "gemini")], undefined);

  // R198 r1 必修-1: clean rebound immediately rebases so subsequent decline measures from the new baseline.
  const calRebound = new KCalibrator();
  calRebound.observe("acct-r", q(0.80, 0.70, t0));
  assert.equal(calRebound.observe("acct-r", q(0.90, 0.78, t0 + 5 * MINUTE)).changed, false);
  const afterRebound = calRebound.observe("acct-r", q(0.72, 0.76, t0 + 10 * MINUTE));
  assert.equal(afterRebound.changed, true);
  assert.ok(Math.abs(afterRebound.samples[0]!.sample - 9.0) < 1e-9, "0.18/0.02=9.0 from rebased 0.90/0.78");

  // Unclean reading breaks the segment; out-of-order reading drops key conservatively (next fresh reading starts new segment).
  const calBreak = new KCalibrator();
  calBreak.observe("acct-u", q(0.80, 0.70, t0));
  assert.equal(calBreak.observe("acct-u", makeQuota(0.79, 0.69, { fetchedAt: t0 + 5 * MINUTE, r5h: null, rWeekly: NOW + 48 * HOUR })).changed, false);
  assert.equal(calBreak.observe("acct-u", q(0.50, 0.68, t0 + 10 * MINUTE)).changed, false, "first clean reading after unclean break becomes baseline");
  assert.equal(calBreak.observe("acct-u", q(0.60, 0.66, t0 + 8 * MINUTE)).changed, false, "out-of-order reading drops segment key");
  assert.equal(calBreak.observe("acct-u", q(0.45, 0.64, t0 + 15 * MINUTE)).changed, false, "first fresh reading after out-of-order drop becomes new segmentStart");
  const afterOOO = calBreak.observe("acct-u", q(0.30, 0.62, t0 + 20 * MINUTE));
  assert.equal(afterOOO.changed, true);
  assert.ok(Math.abs(afterOOO.samples[0]!.sample - 7.5) < 1e-9);

  // Tier and group are distinct calibration keys.
  const cal4 = new KCalibrator();
  cal4.observe("pro-a", q(0.9, 0.8, t0));
  cal4.observe("pro-a", q(0.7, 0.75, t0 + 5 * MINUTE));
  assert.ok(Math.abs(cal4.getK("PRO", "gemini") - 4) < 1e-9, "ratio 4");
  assert.equal(cal4.getK("PRO", "claude-gpt"), 14);
  assert.equal(cal4.getK("FREE", "gemini"), 14);
  assert.equal(kFromCalibration(cal4.snapshot(), "PRO", "gemini") > 0, true);
  assert.equal(resolveK(cal4.snapshot())("PRO", "gemini"), cal4.getK("PRO", "gemini"));
});

test("R198-v5 ②: 最近 5 条滚动中位数抗单个离群噪，结果钳位 [4,25] 并可持久化 round-trip", () => {
  assert.equal(medianClampK([]), 14);
  assert.equal(medianClampK([1, 2, 3]), 4, "lower clamp");
  assert.equal(medianClampK([100, 200, 300]), 25, "upper clamp");
  assert.equal(medianClampK([14, 30, 14, 14, 14]), 14, "single outlier ignored by median");
  assert.equal(medianClampK([12, 13, 14, 15, 29]), 14);

  const cal = new KCalibrator();
  let s = 0.99;
  let w = 0.99;
  let at = NOW;
  cal.observe("acct", makeQuota(s, w, { fetchedAt: at }));
  const ratios = [12, 14, 13, 15, 14, 29];
  for (const ratio of ratios) {
    s -= 0.15;
    w -= 0.15 / ratio;
    at += 5 * MINUTE;
    const res = cal.observe("acct", makeQuota(s, w, { fetchedAt: at }));
    assert.equal(res.changed, true);
  }
  const entry = cal.snapshot()[calibrationKey("PRO", "gemini")]!;
  assert.equal(entry.samples.length, K_SAMPLE_WINDOW, "rolling window keeps only the latest 5 samples");
  assert.ok(Math.abs(entry.samples.at(-1)! - 29) < 1e-9, "latest outlier is inside the window");
  assert.ok(entry.samples.every((n) => Math.abs(n - 12) > 1e-9), "oldest sample rolled out");
  assert.ok(Math.abs(cal.getK("PRO", "gemini") - 14) < 1e-9, "outlier 29 rolled out / median remains 14");
  // Corrupt persisted outlier list is still bounded/clamped on rehydrate.
  const rehydrated = new KCalibrator({ [calibrationKey("PRO", "gemini")]: { samples: [14, 2000, 14, 14, 14], k: 2000 } });
  assert.equal(rehydrated.getK("PRO", "gemini"), 14);
  const clamped = new KCalibrator({ [calibrationKey("PRO", "gemini")]: { samples: [-5, 0.1, 0.2], k: 0.2 } });
  assert.equal(clamped.getK("PRO", "gemini"), K_MIN);

  // State schema defaults to enabled cold reclaim and accepts persisted calibration.
  const initial = emptyState();
  assert.equal(initial.coldIdleReclaimEnabled, true);
  assert.equal(initial.kCalibration && Object.keys(initial.kCalibration).length, 0);
  const parsed = pluginStateSchema.parse({
    ...initial,
    coldIdleReclaimEnabled: false,
    kCalibration: cal.snapshot(),
  });
  assert.equal(parsed.coldIdleReclaimEnabled, false);
  assert.equal(parsed.kCalibration[calibrationKey("PRO", "gemini")]!.samples.length, 5);
  const legacy = pluginStateSchema.parse({
    version: 2, autoSwitchEnabled: false, cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {}, pendingResumes: [], sentKeys: [], transaction: null, recentElections: [],
  });
  assert.equal(legacy.coldIdleReclaimEnabled, true, "legacy ledger missing toggle defaults to enabled");
  assert.deepEqual(legacy.kCalibration, {});
});

// ---------------------------------------------------------------------------
// ③ 多组木桶合成
// ---------------------------------------------------------------------------
test("R198-v5 ③: 多组木桶取 R_eff/R/T_eff 最小值与 u 最大值，并由聚合量唯一评分", () => {
  const groups: NormalizedGroup[] = [
    makeGroup("gemini", 0.9, 0.8, { r5h: NOW + 2 * HOUR, rWeekly: NOW + 10 * HOUR }),
    makeGroup("claude-gpt", 0.4, 0.2, { r5h: NOW + 2 * HOUR, rWeekly: NOW + 2 * HOUR }),
  ];
  const quota = makeQuota(0.9, 0.8, { groups });
  const kMap: Record<string, number> = { "PRO::gemini": 14, "PRO::claude-gpt": 14 };
  const physics = scoreQuotaPhysics(quota, ["gemini", "claude-gpt"], NOW, (tier, gid) => kMap[`${tier}::${gid}`] ?? 14);
  const g1 = physics.groups.find((g) => g.groupId === "gemini")!;
  const g2 = physics.groups.find((g) => g.groupId === "claude-gpt")!;
  assert.ok(Math.abs(g1.W - 14 * 0.8) < 1e-12);
  assert.ok(Math.abs(g1.R_eff - 0.9) < 1e-12);
  assert.ok(Math.abs(g2.W - 14 * 0.2) < 1e-12);
  assert.ok(Math.abs(g2.R - 0.4) < 1e-12 && Math.abs(g2.R_eff - 0.4) < 1e-12);
  assert.ok(Math.abs(physics.R_eff - 0.4) < 1e-12, "R_eff barrel min");
  assert.ok(Math.abs(physics.R - 0.4) < 1e-12, "R barrel min");
  assert.ok(Math.abs(physics.T_eff - 2) < 1e-12, "T_eff barrel min");
  assert.ok(Math.abs(physics.u - Math.max(g1.u, g2.u)) < 1e-12, "u barrel max");
  assert.ok(Math.abs(physics.u - 1) < 1e-12);
  assert.ok(Math.abs(physics.score - scoreFromAggregate({ R_eff: physics.R_eff, T_eff: physics.T_eff, u: physics.u })) < 1e-15);
  assert.ok(Math.abs(physics.score - (1 - 0.1 / 0.4) * (1 / 7) * 1.5) < 1e-12);

  // Per-group k: a larger k for the bottleneck group lifts its R/W and changes only that group's physics.
  const physicsK = scoreQuotaPhysics(quota, ["gemini", "claude-gpt"], NOW, (_tier, gid) => (gid === "gemini" ? 4 : 25));
  const g2k = physicsK.groups.find((g) => g.groupId === "claude-gpt")!;
  assert.ok(Math.abs(g2k.W - 25 * 0.2) < 1e-12);
  assert.ok(Math.abs(physicsK.R_eff - 0.4) < 1e-12);
  assert.ok(physicsK.u >= physics.u);

  // A second group with imminent reset falls back to conservative T_eff=168h; barrel keeps earlier real T.
  const imminent = makeQuota(0.9, 0.8, {
    groups: [
      makeGroup("gemini", 0.9, 0.8, { r5h: NOW + 2 * HOUR, rWeekly: NOW + 10 * HOUR }),
      makeGroup("claude-gpt", 0.5, 0.5, { r5h: NOW + 2 * HOUR, rWeekly: NOW + 10 * MINUTE }),
    ],
  });
  const p2 = scoreQuotaPhysics(imminent, ["gemini", "claude-gpt"], NOW, () => 14);
  assert.equal(p2.groups.find((g) => g.groupId === "claude-gpt")!.T_eff, 168);
  assert.ok(Math.abs(p2.T_eff - 10) < 1e-12, "barrel min over effective deadlines");

  // All required groups unstarted-full => sealed; one started group breaks the seal.
  const sealedQuota = makeQuota(1, 1, {
    groups: [
      makeGroup("gemini", 1, 1, { r5h: null, rWeekly: null }),
      makeGroup("claude-gpt", 1, 1, { r5h: null, rWeekly: null }),
    ],
  });
  assert.equal(scoreQuotaPhysics(sealedQuota, ["gemini", "claude-gpt"], NOW, () => 14).sealed, true);
  const halfSealed = makeQuota(1, 1, {
    groups: [
      makeGroup("gemini", 1, 1, { r5h: null, rWeekly: null }),
      makeGroup("claude-gpt", 1, 0.99, { r5h: null, rWeekly: null }),
    ],
  });
  assert.equal(scoreQuotaPhysics(halfSealed, ["gemini", "claude-gpt"], NOW, () => 14).sealed, false);
});

function stateQuota(s: number, w: number, tHours: number, tier: string = "PRO"): NormalizedAccountQuota {
  return makeQuota(s, w, { tier, r5h: NOW + 2 * HOUR, rWeekly: NOW + tHours * HOUR });
}

test("R198-v5 ①/铁律2: 1.5x 冷归位滞回 + <15% 避让 + 稳定主机哈希组合永不乒乓", () => {
  const states: Array<{ s: number; w: number; T: number }> = [];
  for (const s of [0.12, 0.25, 0.5, 0.9]) {
    for (const w of [0.05, 0.2, 0.5, 0.9]) {
      for (const T of [0.5, 2, 6, 12, 24, 100]) states.push({ s, w, T });
    }
  }
  const quotas = states.map((x) => stateQuota(x.s, x.w, x.T));
  const scores = quotas.map((q) => quotaScore(q).score);
  let forwarded = 0;
  let pairs = 0;
  for (let i = 0; i < quotas.length; i++) {
    for (let j = 0; j < quotas.length; j++) {
      if (i === j) continue;
      pairs++;
      const forward = scoreAndRankAccounts(baseRankingInput({
        mode: "cold-idle-reclaim",
        currentAccountId: "a",
        currentQuota: quotas[i],
        requiredGroups: ["gemini"],
        candidates: [sample("b", quotas[j]!)],
      }));
      if (forward.target?.accountId === "b") {
        forwarded++;
        assert.ok(scores[j]! >= COLD_RECLAIM_HYSTERESIS_RATIO * scores[i]! - 1e-12, "cold target must clear 1.5x hysteresis");
        const reverse = scoreAndRankAccounts(baseRankingInput({
          mode: "cold-idle-reclaim",
          currentAccountId: "b",
          currentQuota: quotas[j],
          requiredGroups: ["gemini"],
          candidates: [sample("a", quotas[i]!)],
        }));
        assert.notEqual(reverse.target?.accountId, "a", "cold hysteresis must never bounce straight back");
      }
    }
  }
  assert.ok(forwarded > 0, "grid contains real cold-reclaim pairs");
  assert.ok(pairs >= 9000);

  // Avoidance band: top A is slightly ahead of B (<15% gap). A external-burning => B wins.
  const a = stateQuota(1, 0.9, 24);
  const b = stateQuota(0.9, 0.9, 24);
  const scoreA = quotaScore(a).score;
  const scoreB = quotaScore(b).score;
  assert.ok(scoreA > scoreB);
  const gap = (scoreA - scoreB) / scoreA;
  assert.ok(gap < TOP_BAND_GAP_RATIO, `fixture gap ${gap} is inside the 15% band`);
  const rank = (hostId: string, burning: string[]) => scoreAndRankAccounts(baseRankingInput({
    mode: "hard",
    currentAccountId: "cur",
    currentQuota: stateQuota(0, 0.5, 24),
    requiredGroups: ["gemini"],
    candidates: [sample("a", a), sample("b", b)],
    hostId,
    burningAccountIds: burning,
  }));
  let staticHostPicksA = "";
  for (let i = 0; i < 64 && !staticHostPicksA; i++) {
    const host = `host-${i}`;
    if (rank(host, []).target?.accountId === "a") staticHostPicksA = host;
  }
  assert.ok(staticHostPicksA, "some stable host slot selects the slightly higher score A when both are quiescent");
  assert.equal(rank(staticHostPicksA, []).target?.accountId, "a");
  const avoided = rank(staticHostPicksA, ["a"]);
  assert.equal(avoided.target?.accountId, "b", "external burn on A within 15% band prefers quiescent B");
  assert.equal(avoided.target?.pool, "started");
  assert.equal(avoided.reasonCode, "external-burn-avoided");
  const bothBurning = rank(staticHostPicksA, ["a", "b"]);
  assert.equal(bothBurning.target?.accountId, "a", "all burning => same deterministic stable host hash, no flapping");
  assert.equal(rank(staticHostPicksA, ["a", "b"]).target?.accountId, "a");
  assert.equal(rank("host-B", []).target?.accountId, rank("host-B", []).target?.accountId, "host slot hash is stable");
  // Burn mark on the local active account is ignored by the tracker (tested separately); rank only receives external marks.

  // Outside the <15% band the higher score still wins even when burning externally.
  const strong = stateQuota(1, 0.9, 0.5);
  const weak = stateQuota(0.6, 0.9, 50);
  const strongScore = quotaScore(strong).score;
  const weakScore = quotaScore(weak).score;
  assert.ok((strongScore - weakScore) / strongScore > TOP_BAND_GAP_RATIO);
  const outBand = scoreAndRankAccounts(baseRankingInput({
    requiredGroups: ["gemini"], candidates: [sample("strong", strong), sample("weak", weak)], burningAccountIds: ["strong"],
  }));
  assert.equal(outBand.target?.accountId, "strong");
  assert.notEqual(outBand.reasonCode, "external-burn-avoided");
});

test("R198-v5 ①/铁律2: 未开封 100% 满血保鲜池仅第一池为空时开封，冷归位绝不开封也不抢占", () => {
  const sealed = makeQuota(1, 1, { r5h: null, rWeekly: null });
  const weakStarter = stateQuota(0.25, 0.05, 48);
  const goodStarter = stateQuota(0.9, 0.9, 24);
  const curLow = stateQuota(0.2, 0.05, 48);
  assert.equal(quotaScore(sealed).sealed, true);
  assert.ok(quotaScore(sealed).score > 0, "sealed score may be positive but it is still conservatively reserved");
  assert.ok(quotaScore(weakStarter).score > 0);

  // First pool non-empty: sealed never wins even if its raw score is higher than starter.
  const hard = scoreAndRankAccounts(baseRankingInput({
    mode: "hard", currentAccountId: "cur", currentQuota: curLow,
    requiredGroups: ["gemini"], candidates: [sample("new", sealed), sample("old", weakStarter)],
  }));
  assert.equal(hard.target?.accountId, "old");
  assert.equal(hard.target?.pool, "started");
  assert.equal(hard.reserved.length, 1);

  // First pool empty: hard and idle-soft may open the sealed reserve with human wording.
  const onlySealed = [sample("new", sealed)];
  const hardReserve = scoreAndRankAccounts(baseRankingInput({
    mode: "hard", currentAccountId: "cur", currentQuota: curLow, requiredGroups: ["gemini"], candidates: onlySealed,
  }));
  assert.equal(hardReserve.target?.accountId, "new");
  assert.equal(hardReserve.reasonCode, "unopened-full-reserve");
  assert.equal(hardReserve.previewText, "未开封满血保鲜启用");
  const softReserve = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: stateQuota(0.04, 0.9, 48),
    requiredModelIds: [], requiredGroupIds: ["gemini"], candidates: onlySealed,
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, idleSoftSwitchEligible: true,
  });
  assert.equal(softReserve.action, "switch");
  assert.equal(softReserve.switchMode, "idle-soft");
  assert.equal(softReserve.targetAccountId, "new");
  const previewReserve = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: curLow, requiredModelIds: ["gemini-pro"],
    candidates: onlySealed, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(previewReserve?.accountId, "new");
  assert.equal(previewReserve?.reasonText, "未开封满血保鲜启用");

  // Cold reclaim never opens the sealed pool, even though it is the only candidate.
  const coldOnlySealed = scoreAndRankAccounts(baseRankingInput({
    mode: "cold-idle-reclaim", currentAccountId: "cur", currentQuota: curLow,
    requiredGroups: ["gemini"], candidates: onlySealed,
  }));
  assert.equal(coldOnlySealed.target, undefined);
  const coldElect = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: curLow, requiredModelIds: [],
    requiredGroupIds: ["gemini"], candidates: onlySealed,
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    coldIdleReclaimEligible: true,
  });
  assert.notEqual(coldElect.action, "switch");
  // Sealed current account is never cold-reclaimed away to grab a started balance.
  const coldFromSealed = scoreAndRankAccounts(baseRankingInput({
    mode: "cold-idle-reclaim", currentAccountId: "cur", currentQuota: sealed,
    requiredGroups: ["gemini"], candidates: [sample("old", weakStarter)],
  }));
  assert.equal(coldFromSealed.target, undefined);
});

test("R198-v5 ④: idle-soft 统一按 R_cur <= 0.05（不再 weekly<=1% 提前软切），且不启用残血兜底", () => {
  const good = stateQuota(0.9, 0.9, 24);
  const elect = (current: NormalizedAccountQuota, idle = true, candidates = [sample("good", good)]) => electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: current, requiredModelIds: [],
    requiredGroupIds: ["gemini"], candidates, cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {}, idleSoftSwitchEligible: idle,
  });
  // Weekly=1% with high 5h: W=0.14, R=min(s,0.14)=0.14 > 0.05 => preserve hot cache, no early soft switch.
  const weeklyOnePercent = stateQuota(0.9, 0.01, 24);
  assert.ok(Math.abs(quotaScore(weeklyOnePercent).R - 0.14) < 1e-12);
  const preserved = elect(weeklyOnePercent);
  assert.equal(preserved.action, "keep");
  assert.equal(preserved.reasonCode, "prefetch-only");
  // R_cur = 0.05 exact triggers; 0.0501 does not.
  const atThreshold = elect(stateQuota(0.05, 0.9, 24));
  assert.equal(atThreshold.action, "switch");
  assert.equal(atThreshold.switchMode, "idle-soft");
  assert.equal(atThreshold.targetAccountId, "good");
  assert.equal(atThreshold.reasonCode, "idle-soft-switch");
  const aboveThreshold = elect(stateQuota(0.0501, 0.9, 24));
  assert.equal(aboveThreshold.action, "keep");
  // Weekly-limited R: w such that k*w = 0.05 => triggers; slightly above stays.
  assert.equal(elect(stateQuota(0.9, 0.05 / 14, 24)).action, "switch");
  assert.equal(elect(stateQuota(0.9, 0.0505 / 14, 24)).action, "keep");
  // Busy / not idle never idle-soft switches even at R <= 0.05.
  assert.equal(elect(stateQuota(0.04, 0.9, 24), false).action, "keep");
  // R uses conservative R (not boosted R_eff): crossing-capable 0.04 tube still meets R<=0.05.
  const crossingLow = makeQuota(0.04, 0.9, { r5h: NOW + 0.02 * HOUR, rWeekly: NOW + 24 * HOUR });
  assert.ok(quotaScore(crossingLow).R_eff > quotaScore(crossingLow).R);
  assert.equal(elect(crossingLow).action, "switch");
  // Residual (Score === 0) candidate is never used by idle-soft.
  const residual = stateQuota(0.08, 0.005, 24);
  assert.equal(quotaScore(residual).score, 0);
  assert.ok(quotaScore(residual).R >= RESIDUAL_MIN_R);
  const noSoft = elect(stateQuota(0.04, 0.9, 24), true, [sample("residual", residual)]);
  assert.equal(noSoft.action, "keep");
  assert.equal(noSoft.reasonCode, "soft-switch-no-headroom");
});

test("R198-v5 ④: 60 分钟冷缓存归位需真实回合结束与手动切号均连续空闲、无运行回合、开关开启；后台额度刷新不重置", () => {
  const base = {
    now: NOW + COLD_IDLE_RECLAIM_IDLE_MS, enabled: true,
    lastRealTurnEndAt: NOW, lastManualSwitchAt: NOW - 10 * HOUR,
    baselineAt: NOW - 10 * HOUR, allAgIdle: true, hasRunningTurn: false,
  };
  assert.equal(COLD_IDLE_RECLAIM_IDLE_MS, 60 * MINUTE);
  assert.equal(isColdIdleReclaimDue(base), true);
  assert.equal(isColdIdleReclaimDue({ ...base, now: NOW + COLD_IDLE_RECLAIM_IDLE_MS - 1 }), false, "59:59.999 not enough");
  assert.equal(isColdIdleReclaimDue({ ...base, now: NOW + COLD_IDLE_RECLAIM_IDLE_MS }), true, "exact 60min boundary");
  assert.equal(isColdIdleReclaimDue({ ...base, enabled: false }), false, "toggle off disables");
  assert.equal(isColdIdleReclaimDue({ ...base, allAgIdle: false }), false, "busy AG session blocks");
  assert.equal(isColdIdleReclaimDue({ ...base, allAgIdle: true, hasRunningTurn: true }), false, "running AG turn blocks");
  // Manual switch protection: 60 minutes counted from the later of real turn end and manual switch.
  const manualAt = NOW + 30 * MINUTE;
  assert.equal(isColdIdleReclaimDue({ ...base, now: manualAt + COLD_IDLE_RECLAIM_IDLE_MS - 1, lastManualSwitchAt: manualAt }), false);
  assert.equal(isColdIdleReclaimDue({ ...base, now: manualAt + COLD_IDLE_RECLAIM_IDLE_MS, lastManualSwitchAt: manualAt }), true);
  // Turn that ended later dominates old manual switch.
  assert.equal(isColdIdleReclaimDue({ ...base, now: NOW + 59 * MINUTE, lastRealTurnEndAt: NOW, lastManualSwitchAt: NOW - 10 * HOUR }), false);
  // Never-observed timestamps degrade to conservative startup baseline, not immediate reclaim.
  assert.equal(isColdIdleReclaimDue({ ...base, lastRealTurnEndAt: null, lastManualSwitchAt: null, baselineAt: NOW, now: NOW + 59 * MINUTE }), false);
  assert.equal(isColdIdleReclaimDue({ ...base, lastRealTurnEndAt: null, lastManualSwitchAt: null, baselineAt: NOW, now: NOW + 60 * MINUTE }), true);

  // End-to-end pure election: 1.5x met => cold-idle-reclaim target; not met => keep; fresh polling irrelevant.
  const cur = stateQuota(0.5, 0.5, 24);
  const muchBetter = stateQuota(0.95, 0.9, 10);
  const slightlyBetter = stateQuota(0.55, 0.5, 22);
  assert.ok(quotaScore(muchBetter).score >= 1.5 * quotaScore(cur).score);
  assert.ok(quotaScore(slightlyBetter).score < 1.5 * quotaScore(cur).score);
  assert.ok(quotaScore(slightlyBetter).score > quotaScore(cur).score);
  const electCold = (current: NormalizedAccountQuota, cands: StandbySample[], eligible = true) => electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: current, requiredModelIds: [],
    requiredGroupIds: ["gemini"], candidates: cands, cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {}, coldIdleReclaimEligible: eligible,
  });
  const cold = electCold(cur, [sample("better", muchBetter), sample("slight", slightlyBetter)]);
  assert.equal(cold.action, "switch");
  assert.equal(cold.switchMode, "cold-idle-reclaim");
  assert.equal(cold.targetAccountId, "better");
  assert.equal(cold.reasonCode, "cold-idle-reclaim");
  const notEnough = electCold(cur, [sample("slight", slightlyBetter)]);
  assert.notEqual(notEnough.action, "switch", "actual target must clear 1.5x current score");
  const disabled = electCold(cur, [sample("better", muchBetter)], false);
  assert.notEqual(disabled.action, "switch");
  // Even if the top hash-picked band candidate is not 1.5x, cold mode filters to qualifying candidates only.
  const ranked = scoreAndRankAccounts(baseRankingInput({
    mode: "cold-idle-reclaim", currentAccountId: "cur", currentQuota: cur,
    requiredGroups: ["gemini"], candidates: [sample("better", muchBetter), sample("slight", slightlyBetter)],
  }));
  assert.equal(ranked.target?.accountId, "better");
  assert.ok(ranked.target!.physics.score >= COLD_RECLAIM_HYSTERESIS_RATIO * quotaScore(cur).score);
});

// ---------------------------------------------------------------------------
// ⑤ 15 分钟外部 Δs>=5% 避让 + 退避 + 切前活体跌落重排
// ---------------------------------------------------------------------------
test("R198-v5 ⑤: 外部烧号追踪只记录非本机活跃号、同 5h 重置且 Δs>=5% 的真实下降，15 分钟过期", () => {
  const tracker = new ExternalBurnTracker();
  const q = (s: number, at: number, r5h = NOW + 2 * HOUR) => makeQuota(s, 0.6, { r5h, fetchedAt: at });
  // Local active account declines a lot: never marked external.
  tracker.observe("cur", q(0.9, NOW), NOW, "cur");
  tracker.observe("cur", q(0.7, NOW + MINUTE), NOW + MINUTE, "cur");
  assert.deepEqual(tracker.burningAccountIds(NOW + MINUTE), []);
  // Standby quiescent baseline then small drop <5%: not burning.
  tracker.observe("b", q(0.9, NOW), NOW, "cur");
  tracker.observe("b", q(0.86, NOW + MINUTE), NOW + MINUTE, "cur");
  assert.deepEqual(tracker.burningAccountIds(NOW + MINUTE), []);
  // Real 6-point drop against recent max with same reset => external burn timestamp now.
  tracker.observe("b", q(0.84, NOW + 2 * MINUTE), NOW + 2 * MINUTE, "cur");
  assert.deepEqual(tracker.burningAccountIds(NOW + 2 * MINUTE), ["b"]);
  assert.deepEqual(tracker.burningAccountIds(NOW + 2 * MINUTE + EXTERNAL_BURN_WINDOW_MS - 1), ["b"]);
  assert.deepEqual(tracker.burningAccountIds(NOW + 2 * MINUTE + EXTERNAL_BURN_WINDOW_MS), [], "expires at 15 minutes");
  assert.equal(EXTERNAL_BURN_SHORT_DROP, 0.05);
  assert.equal(EXTERNAL_BURN_WINDOW_MS, 15 * MINUTE);

  // Stationary rereads do not refresh the burn timestamp.
  const stationary = new ExternalBurnTracker();
  stationary.observe("b", q(0.9, NOW), NOW, "cur");
  stationary.observe("b", q(0.84, NOW + MINUTE), NOW + MINUTE, "cur");
  for (let i = 2; i <= 10; i++) stationary.observe("b", q(0.84, NOW + i * MINUTE), NOW + i * MINUTE, "cur");
  assert.deepEqual(stationary.burningAccountIds(NOW + MINUTE + EXTERNAL_BURN_WINDOW_MS), [], "polling a static account does not extend the 15m mark");

  // Reset crossed: decline is expected refill boundary, not external burn.
  const resetTracker = new ExternalBurnTracker();
  resetTracker.observe("b", q(0.9, NOW, NOW + 2 * HOUR), NOW, "cur");
  resetTracker.observe("b", q(0.5, NOW + MINUTE, NOW + 2 * HOUR + 5 * MINUTE), NOW + MINUTE, "cur");
  assert.deepEqual(resetTracker.burningAccountIds(NOW + MINUTE), []);

  // Once the local account becomes active, its subsequent decline is not external.
  const switchTracker = new ExternalBurnTracker();
  switchTracker.observe("x", q(0.9, NOW), NOW, "cur");
  switchTracker.observe("x", q(0.82, NOW + MINUTE), NOW + MINUTE, "cur");
  assert.deepEqual(switchTracker.burningAccountIds(NOW + MINUTE), ["x"]);
  const later = new ExternalBurnTracker();
  later.observe("x", q(0.9, NOW), NOW, "cur");
  later.observe("x", q(0.82, NOW + MINUTE), NOW + MINUTE, "x");
  assert.deepEqual(later.burningAccountIds(NOW + MINUTE), [], "active local account decline ignored");
});

test("R198-v5 ⑤: 非额度连续故障 5m→15m→45m 指数退避，退避期内跳过候选，过期后恢复且连续成功清零", () => {
  assert.equal(failureBackoffDelayMs(1), 5 * MINUTE);
  assert.equal(failureBackoffDelayMs(2), 15 * MINUTE);
  assert.equal(failureBackoffDelayMs(3), 45 * MINUTE);
  assert.equal(failureBackoffDelayMs(4), 45 * MINUTE);
  let entry = nextFailureBackoff(undefined, NOW);
  assert.deepEqual(entry, { streak: 1, until: NOW + 5 * MINUTE });
  assert.equal(isFailureBackoffActive(entry, NOW + 5 * MINUTE - 1), true);
  assert.equal(isFailureBackoffActive(entry, NOW + 5 * MINUTE), false);
  entry = nextFailureBackoff(entry, NOW + 5 * MINUTE);
  assert.deepEqual(entry, { streak: 2, until: NOW + 5 * MINUTE + 15 * MINUTE });
  entry = nextFailureBackoff(entry, NOW + 20 * MINUTE);
  assert.deepEqual(entry, { streak: 3, until: NOW + 65 * MINUTE });
  entry = nextFailureBackoff(entry, NOW + 65 * MINUTE);
  assert.deepEqual(entry, { streak: 4, until: NOW + 110 * MINUTE });

  // Ranking sees failureBackoff map: higher-scoring A is skipped while in backoff, B wins.
  const a = stateQuota(1, 0.9, 24);
  const b = stateQuota(0.9, 0.9, 24);
  assert.ok(quotaScore(a).score > quotaScore(b).score);
  const active = scoreAndRankAccounts(baseRankingInput({
    mode: "hard", requiredGroups: ["gemini"], candidates: [sample("a", a), sample("b", b)],
    failureBackoff: { a: { streak: 2, until: NOW + 15 * MINUTE } },
  }));
  assert.equal(active.target?.accountId, "b");
  const auditA = active.audits.find((x) => x.accountId === "a")!;
  assert.equal(auditA.eligible, false);
  assert.equal(auditA.reason, "runtime-failure-backoff");
  const expired = scoreAndRankAccounts(baseRankingInput({
    mode: "hard", requiredGroups: ["gemini"], candidates: [sample("a", a), sample("b", b)],
    failureBackoff: { a: { streak: 2, until: NOW } },
  }));
  assert.equal(expired.target?.accountId, "a", "backoff window ended => candidate eligible again");
  // Third pool (residual) only when no non-quota failure exclusion; quota-driven target-not-fresh is allowed.
  const residual = stateQuota(0.05, 0.5, 24);
  assert.equal(quotaScore(residual).score, 0);
  assert.ok(quotaScore(residual).R >= RESIDUAL_MIN_R);
  const hardResidual = (excluded: string[], reasons: Record<string, string>) => electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: stateQuota(0, 0.5, 24),
    requiredModelIds: [], requiredGroupIds: ["gemini"], candidates: [sample("res", residual)],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, forceZeroSwitch: true,
    excludedAccountIds: excluded, excludedAccountReasons: reasons,
  });
  assert.equal(hardResidual([], {}).targetAccountId, "res");
  assert.equal(hardResidual([], {}).switchMode, "hard");
  assert.equal(hardResidual([], {}).reasonCode, "residual-fallback");
  assert.equal(hardResidual(["failed-a"], { "failed-a": "target-not-fresh" }).targetAccountId, "res");
  const nonQuota = hardResidual(["failed-a"], { "failed-a": "login-mismatch" });
  assert.equal(nonQuota.action, "wait");
  assert.equal(nonQuota.targetAccountId, undefined, "non-quota failure exclusion vetoes third pool");
  // Hard residual floor unified at R >= 0.01 (each window still positive).
  const belowFloor = stateQuota(0.009, 0.5, 24);
  assert.equal(quotaScore(belowFloor).score, 0);
  assert.ok(quotaScore(belowFloor).R < RESIDUAL_MIN_R);
  const below = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: stateQuota(0, 0.5, 24),
    requiredModelIds: [], requiredGroupIds: ["gemini"], candidates: [sample("tiny", belowFloor)],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, forceZeroSwitch: true,
  });
  assert.equal(below.action, "wait");
  assert.equal(below.reasonCode, "no-eligible-account");
  // Preview shares residual fallback (hard preview only), idle-soft never does.
  const prev = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: stateQuota(0.04, 0.9, 24),
    requiredModelIds: ["gemini-pro"], candidates: [sample("res", residual)],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  });
  assert.equal(prev?.accountId, "res");
  assert.equal(prev?.reasonCode, "residual-fallback");
  assert.match(prev?.reasonText ?? "", /残血/);
});

test("R198-v5 ⑤: 切前活体核验拿到新鲜读数后带入重排改选真赢家，跌至 0 分/冷归位不达标则放弃，重排有界", async () => {
  const curZero = stateQuota(0, 0.5, 24);
  const strongA = stateQuota(0.95, 0.9, 10);
  const mediumB = stateQuota(0.8, 0.8, 24);
  const base = [sample("a", strongA), sample("b", mediumB)];
  const input = {
    now: NOW, currentAccountId: "cur", currentQuota: curZero,
    requiredModelIds: [], requiredGroupIds: ["gemini"], candidates: base,
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
  };
  const initial = electAccount({ ...input, forceZeroSwitch: true });
  assert.equal(initial.targetAccountId, "a");
  assert.ok(quotaScore(strongA).score > quotaScore(mediumB).score);

  // Fresh A reading arrives: real-time score drops below B (not necessarily zero) => B wins.
  const droppedA = stateQuota(0.5, 0.5, 24);
  assert.ok(quotaScore(mediumB).score > quotaScore(droppedA).score);
  let calls: string[] = [];
  const result = await verifyAndReselectSwitchTarget({
    decision: initial,
    electionInput: input,
    baseCandidates: base,
    now: () => NOW,
    maxAttempts: 4,
    fetchFresh: async (id) => {
      calls.push(id);
      if (id === "a") return droppedA;
      if (id === "b") return mediumB;
      return undefined;
    },
  });
  assert.equal(result.decision?.targetAccountId, "b");
  assert.equal(result.attempts, 2);
  assert.equal(result.changed, true);
  assert.deepEqual(calls, ["a", "b"], "new winner B is also live-verified before commit");
  const freshB = result.decision?.audits.find((x) => x.accountId === "b");
  assert.equal(freshB?.source, "live");
  assert.ok(freshB?.physics);

  // Fresh A falls to Score === 0 => rerank picks B.
  const zeroA = stateQuota(0.05, 0.005, 48);
  assert.equal(quotaScore(zeroA).score, 0);
  const zeroResult = await verifyAndReselectSwitchTarget({
    decision: initial, electionInput: input, baseCandidates: base, now: () => NOW, maxAttempts: 4,
    fetchFresh: async (id) => (id === "a" ? zeroA : id === "b" ? mediumB : undefined),
  });
  assert.equal(zeroResult.decision?.targetAccountId, "b");
  // All candidates collapse => no switch decision returned.
  const noneResult = await verifyAndReselectSwitchTarget({
    decision: initial, electionInput: input, baseCandidates: base, now: () => NOW, maxAttempts: 4,
    fetchFresh: async () => zeroA,
  });
  assert.equal(noneResult.decision, null);

  // Stable fresh winner: one fetch, unchanged decision.
  const stable = await verifyAndReselectSwitchTarget({
    decision: initial, electionInput: input, baseCandidates: base, now: () => NOW, maxAttempts: 4,
    fetchFresh: async (id) => (id === "a" ? strongA : mediumB),
  });
  assert.equal(stable.decision?.targetAccountId, "a");
  assert.equal(stable.attempts, 1);
  assert.equal(stable.changed, false);

  // Adversarial oscillation A<->B: bounded retries stop, never infinite loop.
  const weakA = stateQuota(0.3, 0.5, 24);
  const weakB = stateQuota(0.2, 0.5, 24);
  const weakerA = stateQuota(0.12, 0.5, 24);
  assert.ok(quotaScore(mediumB).score > quotaScore(weakA).score);
  assert.ok(quotaScore(weakA).score > quotaScore(weakB).score);
  assert.ok(quotaScore(weakB).score > quotaScore(weakerA).score);
  const seqA = [weakA, weakerA];
  const seqB = [weakB];
  let ia = 0;
  let ib = 0;
  const bounded = await verifyAndReselectSwitchTarget({
    decision: initial, electionInput: input, baseCandidates: base, now: () => NOW, maxAttempts: 3,
    fetchFresh: async (id) => (id === "a" ? seqA[Math.min(ia++, seqA.length - 1)]! : seqB[Math.min(ib++, seqB.length - 1)]!),
  });
  assert.equal(bounded.decision, null, "unstable rerank stops at bounded attempt budget");
  assert.equal(bounded.attempts, 3);
  assert.ok(ia + ib <= 3, "fresh verification fetches are bounded");

  // Cold-idle reclaim: fresh target no longer clears 1.5x current => abort (keep), never switch stale.
  const cur = stateQuota(0.5, 0.5, 24);
  const curScore = quotaScore(cur).score;
  const coldInitial = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: cur, requiredModelIds: [],
    requiredGroupIds: ["gemini"], candidates: [sample("a", strongA)],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, coldIdleReclaimEligible: true,
  });
  assert.equal(coldInitial.switchMode, "cold-idle-reclaim");
  const coldDropped = stateQuota(0.5, 0.5, 24); // same score as current -> far below 1.5x
  assert.ok(quotaScore(coldDropped).score < 1.5 * curScore);
  const coldVerify = await verifyAndReselectSwitchTarget({
    decision: coldInitial,
    electionInput: {
      now: NOW, currentAccountId: "cur", currentQuota: cur, requiredModelIds: [],
      requiredGroupIds: ["gemini"], candidates: [sample("a", strongA)],
      cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, coldIdleReclaimEligible: true,
    },
    baseCandidates: [sample("a", strongA)], now: () => NOW, maxAttempts: 3,
    fetchFresh: async () => coldDropped,
  });
  assert.equal(coldVerify.decision, null, "cold hysteresis rechecked against actual fresh target");
});

// ---------------------------------------------------------------------------
// ⑥ 4 处入口单一真相一致 + 决策审计零敏感信息
// ---------------------------------------------------------------------------
test("R198-v5 ⑥: preview / idle-soft / hard / cold-idle-reclaim 四处入口目标与 scoreAndRankAccounts 唯一真相一致", () => {
  const starterA = stateQuota(0.93, 0.9, 10);
  const starterB = stateQuota(0.92, 0.9, 10);
  const sealed = makeQuota(1, 1, { r5h: null, rWeekly: null });
  const residual = stateQuota(0.05, 0.5, 24);
  const candidates = [sample("a", starterA), sample("b", starterB), sample("new", sealed), sample("res", residual)];
  const kResolver = () => K_DEFAULT;
  const hostId = "truth-host";
  const exhaustedCur = stateQuota(0, 0.5, 24);
  const rankHard = scoreAndRankAccounts(baseRankingInput({
    mode: "hard", currentAccountId: "cur", currentQuota: exhaustedCur, requiredGroups: ["gemini"],
    candidates, kResolver, hostId,
  }));
  const rankPreview = scoreAndRankAccounts(baseRankingInput({
    mode: "preview", currentAccountId: "cur", currentQuota: exhaustedCur, requiredGroups: ["gemini"],
    candidates, kResolver, hostId,
  }));
  const hard = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: exhaustedCur, requiredModelIds: [],
    requiredGroupIds: ["gemini"], candidates, cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {}, forceZeroSwitch: true, kResolver, hostId,
  });
  assert.equal(hard.action, "switch");
  assert.equal(hard.targetAccountId, rankHard.target?.accountId);
  assert.equal(rankPreview.target?.accountId, rankHard.target?.accountId);
  assert.ok(rankHard.target?.accountId === "a" || rankHard.target?.accountId === "b", "first pool starter wins, sealed/residual never preempt");

  const preview = previewStandbyCandidate({
    now: NOW, currentAccountId: "cur", currentQuota: exhaustedCur, requiredModelIds: ["gemini-pro"],
    candidates, cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, kResolver, hostId,
  });
  assert.equal(preview?.accountId, hard.targetAccountId);
  assert.equal(preview?.reasonCode, rankPreview.reasonCode);
  assert.equal(preview?.reasonText, rankPreview.previewText);

  const idleCur = stateQuota(0.04, 0.9, 24);
  const rankIdle = scoreAndRankAccounts(baseRankingInput({
    mode: "idle-soft", currentAccountId: "cur", currentQuota: idleCur, requiredGroups: ["gemini"],
    candidates, kResolver, hostId,
  }));
  const idle = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: idleCur, requiredModelIds: [],
    requiredGroupIds: ["gemini"], candidates, cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {}, idleSoftSwitchEligible: true, kResolver, hostId,
  });
  assert.equal(idle.switchMode, "idle-soft");
  assert.equal(idle.targetAccountId, rankIdle.target?.accountId);
  assert.equal(idle.targetAccountId, hard.targetAccountId, "same pool winner across entries");

  const coldCur = stateQuota(0.45, 0.5, 24);
  const rankCold = scoreAndRankAccounts(baseRankingInput({
    mode: "cold-idle-reclaim", currentAccountId: "cur", currentQuota: coldCur, requiredGroups: ["gemini"],
    candidates, kResolver, hostId,
  }));
  const cold = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: coldCur, requiredModelIds: [],
    requiredGroupIds: ["gemini"], candidates, cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {}, coldIdleReclaimEligible: true, kResolver, hostId,
  });
  assert.equal(cold.switchMode, "cold-idle-reclaim");
  assert.equal(cold.targetAccountId, rankCold.target?.accountId);
  assert.equal(cold.targetAccountId, rankIdle.target?.accountId);
  assert.ok(cold.reasonText.length > 0 && !/[=<>×≤≥]/.test(cold.reasonText), "human readable reason without math symbols");
});

test("R198-v5 ⑥: 决策审计行仅含匿名 accountId/Score/R_eff/T_eff/u/k/reasonCode，零邮箱零令牌零凭据", () => {
  const quota = stateQuota(0.93, 0.9, 10);
  const physics = quotaScore(quota);
  const record = decisionAuditRecord({ accountId: "acct-anon-7f3a", physics, reasonCode: "higher-continuation-score" });
  const line = decisionAuditLine(record);
  assert.ok(line.startsWith("[antigravity-accounts] decision-audit "));
  assert.ok(!line.includes("\n"));
  const payload = JSON.parse(line.slice("[antigravity-accounts] decision-audit ".length));
  assert.deepEqual(Object.keys(payload).sort(), ["R_eff", "T_eff", "accountId", "k", "reasonCode", "score", "u"]);
  const expectedPseudonym = pseudonymizeAccountId("acct-anon-7f3a");
  assert.match(expectedPseudonym, /^account#[0-9a-f]{10}$/);
  assert.equal(payload.accountId, expectedPseudonym);
  assert.ok(!line.includes("acct-anon-7f3a"), "raw accountId is pseudonymized at log layer");
  assert.equal(payload.reasonCode, "higher-continuation-score");
  assert.equal(typeof payload.score, "number");
  assert.equal(typeof payload.R_eff, "number");
  assert.equal(typeof payload.T_eff, "number");
  assert.equal(typeof payload.u, "number");
  assert.equal(payload.k, 14);
  assert.ok(Math.abs(payload.score - physics.score) < 1e-5);
  assert.ok(Math.abs(payload.R_eff - physics.R_eff) < 1e-5);
  assert.ok(Math.abs(payload.T_eff - physics.T_eff) < 1e-5);
  assert.ok(Math.abs(payload.u - physics.u) < 1e-5);
  assert.doesNotMatch(line, /@|secret|Bearer|token|password|credential|example\.com|email/i);

  // Actual election audits carry physics internally but the audit line never serializes email fields.
  const decision = electAccount({
    now: NOW, currentAccountId: "cur", currentQuota: stateQuota(0, 0.5, 24), requiredModelIds: [],
    requiredGroupIds: ["gemini"],
    candidates: [{ accountId: "acct-anon-9", email: "secret.user@example.test", source: "live", quota: quota }],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, forceZeroSwitch: true,
  });
  assert.equal(decision.action, "switch");
  const target = decision.audits.find((a) => a.accountId === decision.targetAccountId)!;
  assert.ok(target.physics, "candidate audit exposes metrics for structured decision audit");
  const actualLine = decisionAuditLine(decisionAuditRecord({
    accountId: decision.targetAccountId!, physics: target.physics!, reasonCode: decision.reasonCode,
  }));
  assert.doesNotMatch(actualLine, /secret\.user@example\.test|Bearer|token=|@/i);

  // Multi-group k is reported per required group.
  const multi = makeQuota(0.9, 0.8, {
    groups: [
      makeGroup("gemini", 0.9, 0.8, { rWeekly: NOW + 10 * HOUR }),
      makeGroup("claude-gpt", 0.5, 0.4, { rWeekly: NOW + 5 * HOUR }),
    ],
  });
  const multiPhysics = scoreQuotaPhysics(multi, ["gemini", "claude-gpt"], NOW, () => 14);
  const multiPayload = JSON.parse(decisionAuditLine(decisionAuditRecord({
    accountId: "acct-multi", physics: multiPhysics, reasonCode: "earlier-weekly-reset-full-run",
  })).slice("[antigravity-accounts] decision-audit ".length));
  assert.deepEqual(multiPayload.k, { gemini: 14, "claude-gpt": 14 });
  assert.deepEqual(Object.keys(multiPayload).sort(), ["R_eff", "T_eff", "accountId", "k", "reasonCode", "score", "u"]);
});
