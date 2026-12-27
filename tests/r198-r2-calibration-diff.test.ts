/**
 * R198 复审 r2 红→绿回归 + 独立参考实现 25,000 序列随机差分：
 * - 必修-1：KCalibrator 同时维护 segmentStart 与 lastObserved，段内 s/w 回升与乱序立即断段；
 *   乱序/重复时间戳采用保守策略：删除该 key、r 不作基线。
 * - 必修-2：本次快照未出现的旧组 key（含旧 tier）立即删除；越界/缺窗/非有限数清理 key。
 * - 建议-1：ExternalBurnTracker 本机活跃期间不写滚动样本且清空旧样本/旧标记，切走后不借本地峰值误报。
 * - 建议-2：index.server.ts 回退路径 target-fallback 仅对非 switch 记 wait，switch 审计延迟到最终提交 ready 后记一次。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { KCalibrator } from "../server/election-calibration.ts";
import { calibrationKey } from "../server/election-scoring.ts";
import { ExternalBurnTracker } from "../server/election-state.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 11, 27, 10, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const KEY = calibrationKey("PRO", "gemini");

interface GroupSpec {
  groupId: string;
  s: number | null;
  w: number | null;
  r5h?: number | null;
  rWeekly?: number | null;
}

function makeSnapshot(
  fetchedAt: number,
  groups: readonly GroupSpec[],
  opts: { tier?: string | null; forbidden?: boolean; restricted?: boolean } = {},
): NormalizedAccountQuota {
  return {
    fetchedAt,
    tier: opts.tier === undefined ? "PRO" : opts.tier,
    isPro: (opts.tier ?? "PRO") === "PRO",
    forbidden: Boolean(opts.forbidden),
    restricted: Boolean(opts.restricted),
    modelNames: new Set(),
    groups: groups.map((g) => ({
      groupId: g.groupId,
      name: g.groupId,
      w5h: { remaining: g.s, resetAt: g.r5h === undefined ? fetchedAt + 2 * HOUR : g.r5h, observedAt: fetchedAt },
      weekly: { remaining: g.w, resetAt: g.rWeekly === undefined ? fetchedAt + 48 * HOUR : g.rWeekly, observedAt: fetchedAt },
    })),
  };
}

function q1(
  s: number | null,
  w: number | null,
  fetchedAt: number,
  opts: { r5h?: number | null; rWeekly?: number | null; tier?: string | null; forbidden?: boolean; restricted?: boolean } = {},
): NormalizedAccountQuota {
  return makeSnapshot(fetchedAt, [{ groupId: "gemini", s, w, r5h: opts.r5h, rWeekly: opts.rWeekly }], opts);
}

// ---------------------------------------------------------------------------
// 独立参考实现（不 import 生产校准/评分逻辑，直接按 r2 完整规格逐条翻译）
// ---------------------------------------------------------------------------
const REF_K_DEFAULT = 14;
const REF_K_MIN = 4;
const REF_K_MAX = 25;
const REF_K_WINDOW = 5;
const REF_MIN_DS = 0.15;
const REF_MIN_DW = 0.005;
const REF_RESET_TOL_MS = 60_000;

interface RefReading {
  s: number;
  w: number;
  at: number;
  resetS: number;
  resetW: number;
}

interface RefSegment {
  segmentStart: RefReading;
  lastObserved: RefReading;
}

interface RefSample {
  accountId: string;
  tier: string;
  groupId: string;
  sample: number;
  k: number;
}

function refNormalizeTier(tier: string | null | undefined): string {
  const cleaned = (tier ?? "").trim().toUpperCase();
  return cleaned || "UNKNOWN";
}

function refClampK(k: number): number {
  if (!Number.isFinite(k)) return REF_K_DEFAULT;
  return Math.max(REF_K_MIN, Math.min(REF_K_MAX, k));
}

function refMedianClampK(samples: readonly number[]): number {
  const clean = samples.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!clean.length) return REF_K_DEFAULT;
  const mid = Math.floor(clean.length / 2);
  const med = clean.length % 2 === 1 ? clean[mid]! : (clean[mid - 1]! + clean[mid]!) / 2;
  return refClampK(med);
}

class ReferenceKCalibrator {
  readonly windows = new Map<string, number[]>();
  readonly segments = new Map<string, RefSegment>();

  getK(tier: string | null | undefined, groupId: string): number {
    const win = this.windows.get(`${refNormalizeTier(tier)}:${groupId}`);
    return win ? refMedianClampK(win) : REF_K_DEFAULT;
  }

  observe(accountId: string, quota: NormalizedAccountQuota, fallbackTier?: string | null): { changed: boolean; samples: RefSample[] } {
    const acctPrefix = `${accountId}\0`;
    if (quota.forbidden || quota.restricted) {
      for (const k of [...this.segments.keys()]) {
        if (k.startsWith(acctPrefix)) this.segments.delete(k);
      }
      return { changed: false, samples: [] };
    }
    const tierRaw = quota.tier ?? fallbackTier ?? null;
    const tier = refNormalizeTier(tierRaw);
    const present = new Set<string>();
    for (const g of quota.groups) present.add(`${accountId}\0${tier}\0${g.groupId}`);
    // 规格 1：本次快照中未出现的该账号旧组 key（含旧 tier）→ 删除。
    for (const k of [...this.segments.keys()]) {
      if (k.startsWith(acctPrefix) && !present.has(k)) this.segments.delete(k);
    }

    const at = quota.fetchedAt;
    const atValid = typeof at === "number" && Number.isFinite(at) && at > 0;
    const recorded: RefSample[] = [];
    for (const group of quota.groups) {
      const key = `${accountId}\0${tier}\0${group.groupId}`;
      const s = group.w5h?.remaining;
      const w = group.weekly?.remaining;
      const resetS = group.w5h?.resetAt;
      const resetW = group.weekly?.resetAt;
      // 规格 2.1：不清洁（缺任一窗、非有限数、越界）→ 删除该 key，r 不作基线。
      const clean =
        atValid &&
        typeof s === "number" && Number.isFinite(s) && s > 0 && s <= 1 &&
        typeof w === "number" && Number.isFinite(w) && w > 0 && w <= 1 &&
        typeof resetS === "number" && Number.isFinite(resetS) && resetS > at &&
        typeof resetW === "number" && Number.isFinite(resetW) && resetW > at;
      if (!clean) {
        this.segments.delete(key);
        continue;
      }
      const r: RefReading = { s, w, at, resetS, resetW };
      const state = this.segments.get(key);
      // 规格 2.2：无状态 → segmentStart = lastObserved = r，不采样。
      if (!state) {
        this.segments.set(key, { segmentStart: r, lastObserved: r });
        continue;
      }
      // 规格 2.3：r.at <= lastObserved.at（乱序/重复时间戳）→ 选保守策略：断段删除该 key，r 不作基线。
      if (r.at <= state.lastObserved.at) {
        this.segments.delete(key);
        continue;
      }
      // 规格 2.4：短窗或周窗重置跳变 > 60s → segmentStart = lastObserved = r，不采样。
      if (
        Math.abs(r.resetS - state.lastObserved.resetS) > REF_RESET_TOL_MS ||
        Math.abs(r.resetW - state.lastObserved.resetW) > REF_RESET_TOL_MS
      ) {
        this.segments.set(key, { segmentStart: r, lastObserved: r });
        continue;
      }
      // 规格 2.5：相对最近一次观测任一回升 → segmentStart = lastObserved = r，不采样。
      if (r.s > state.lastObserved.s || r.w > state.lastObserved.w) {
        this.segments.set(key, { segmentStart: r, lastObserved: r });
        continue;
      }
      // 规格 2.6：否则更新 lastObserved；达到阈值则采样并推进 segmentStart = r。
      state.lastObserved = r;
      const ds = state.segmentStart.s - r.s;
      const dw = state.segmentStart.w - r.w;
      if (ds >= REF_MIN_DS - 1e-12 && dw >= REF_MIN_DW - 1e-12) {
        const sample = ds / dw;
        if (Number.isFinite(sample) && sample > 0) {
          const winKey = `${tier}:${group.groupId}`;
          const arr = this.windows.get(winKey) ?? [];
          arr.push(sample);
          if (arr.length > REF_K_WINDOW) arr.splice(0, arr.length - REF_K_WINDOW);
          this.windows.set(winKey, arr);
          state.segmentStart = r;
          recorded.push({ accountId, tier, groupId: group.groupId, sample, k: refMedianClampK(arr) });
        }
      }
    }
    return { changed: recorded.length > 0, samples: recorded };
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 必修-1 & 必修-2：4 个精确复现用例
// ---------------------------------------------------------------------------
test("R198-r2 必修-1 复现1: 段内 s 回升（仍低于段起点）.90/.80→.86/.77→.87/.76→.76/.75→.70/.73 必须自 .87/.76 起新段采 5.6667", () => {
  const cal = new KCalibrator();
  const r5h = NOW + 4 * HOUR;
  const rW = NOW + 48 * HOUR;
  assert.equal(cal.observe("a", q1(0.90, 0.80, NOW, { r5h, rWeekly: rW })).changed, false);
  assert.equal(cal.observe("a", q1(0.86, 0.77, NOW + 5 * MIN, { r5h, rWeekly: rW })).changed, false);
  // .86 -> .87 is a rebound relative to lastObserved (even though 0.87 < segmentStart 0.90).
  assert.equal(cal.observe("a", q1(0.87, 0.76, NOW + 10 * MIN, { r5h, rWeekly: rW })).changed, false);
  assert.equal(cal.observe("a", q1(0.76, 0.75, NOW + 15 * MIN, { r5h, rWeekly: rW })).changed, false);
  const hit = cal.observe("a", q1(0.70, 0.73, NOW + 20 * MIN, { r5h, rWeekly: rW }));
  assert.equal(hit.changed, true);
  assert.equal(hit.samples.length, 1);
  assert.ok(Math.abs(hit.samples[0]!.sample - (0.17 / 0.03)) < 1e-9, `expected 0.17/0.03=5.6667, got ${hit.samples[0]?.sample}`);
  assert.ok(Math.abs(cal.getK("PRO", "gemini") - (0.17 / 0.03)) < 1e-9);
});

test("R198-r2 必修-1 复现2: 段内 w 回升（仍低于段起点）.90/.80→.86/.76→.84/.77→.68/.74 必须自 .84/.77 起新段采 5.3333", () => {
  const cal = new KCalibrator();
  const r5h = NOW + 4 * HOUR;
  const rW = NOW + 48 * HOUR;
  assert.equal(cal.observe("a", q1(0.90, 0.80, NOW, { r5h, rWeekly: rW })).changed, false);
  assert.equal(cal.observe("a", q1(0.86, 0.76, NOW + 5 * MIN, { r5h, rWeekly: rW })).changed, false);
  // .76 -> .77 is a weekly rebound relative to lastObserved.
  assert.equal(cal.observe("a", q1(0.84, 0.77, NOW + 10 * MIN, { r5h, rWeekly: rW })).changed, false);
  const hit = cal.observe("a", q1(0.68, 0.74, NOW + 15 * MIN, { r5h, rWeekly: rW }));
  assert.equal(hit.changed, true);
  assert.equal(hit.samples.length, 1);
  assert.ok(Math.abs(hit.samples[0]!.sample - (0.16 / 0.03)) < 1e-9, `expected 0.16/0.03=5.3333, got ${hit.samples[0]?.sample}`);
});

test("R198-r2 必修-1 复现3: 乱序晚到（t0 .90/.80 → t+10m .86/.78 → t+5m .75/.77）必须相对 lastObserved 断段删除 key 且不采样、不作基线", () => {
  const cal = new KCalibrator();
  const r5h = NOW + 4 * HOUR;
  const rW = NOW + 48 * HOUR;
  assert.equal(cal.observe("a", q1(0.90, 0.80, NOW, { r5h, rWeekly: rW })).changed, false);
  assert.equal(cal.observe("a", q1(0.86, 0.78, NOW + 10 * MIN, { r5h, rWeekly: rW })).changed, false);
  // Late t+5m packet is > t0 (segmentStart) yet <= t+10m (lastObserved): must break & drop state, never sample 5.0!
  const late = cal.observe("a", q1(0.75, 0.77, NOW + 5 * MIN, { r5h, rWeekly: rW }));
  assert.equal(late.changed, false, "out-of-order relative to lastObserved must not sample");
  assert.equal(cal.snapshot()[KEY], undefined);
  // Conservative policy: the late reading is NOT kept as a new baseline; next fresh reading starts a new segment.
  const freshStart = cal.observe("a", q1(0.60, 0.75, NOW + 15 * MIN, { r5h, rWeekly: rW }));
  assert.equal(freshStart.changed, false, "first fresh reading after out-of-order drop only establishes new segmentStart");
  const next = cal.observe("a", q1(0.45, 0.74, NOW + 20 * MIN, { r5h, rWeekly: rW }));
  assert.equal(next.changed, true);
  assert.ok(Math.abs(next.samples[0]!.sample - 15) < 1e-9, "0.15/0.01=15 measured cleanly from freshStart 0.60/0.75");
});

test("R198-r2 必修-2 复现4: 整组缺失（gemini .90/.80 → 缺 gemini → .70/.74）与旧 tier 切换/越界读数均清除旧 key，重现首帧只作新起点", () => {
  const cal = new KCalibrator();
  const r5h = NOW + 4 * HOUR;
  const rW = NOW + 48 * HOUR;
  assert.equal(cal.observe("a", makeSnapshot(NOW, [{ groupId: "gemini", s: 0.90, w: 0.80, r5h, rWeekly: rW }])).changed, false);
  // Snapshot omits gemini completely (only claude-gpt present): old gemini key must be deleted.
  assert.equal(cal.observe("a", makeSnapshot(NOW + 2 * MIN, [{ groupId: "claude-gpt", s: 0.95, w: 0.90, r5h, rWeekly: rW }])).changed, false);
  // Gemini reappears at t+6m: must NOT pair across the missing-group gap with t0 to sample 3.3333.
  const reappear = cal.observe("a", makeSnapshot(NOW + 6 * MIN, [{ groupId: "gemini", s: 0.70, w: 0.74, r5h, rWeekly: rW }]));
  assert.equal(reappear.changed, false, "reappearing group after omission must only start a new segment");
  assert.equal(cal.snapshot()[KEY], undefined);
  const next = cal.observe("a", makeSnapshot(NOW + 10 * MIN, [{ groupId: "gemini", s: 0.55, w: 0.73, r5h, rWeekly: rW }]));
  assert.equal(next.changed, true);
  assert.ok(Math.abs(next.samples[0]!.sample - 15) < 1e-9);

  // Tier change deletes old-tier keys for the same account; out-of-range s>1 deletes key.
  const calTier = new KCalibrator();
  calTier.observe("a", makeSnapshot(NOW, [{ groupId: "gemini", s: 0.90, w: 0.80, r5h, rWeekly: rW }], { tier: "PRO" }));
  calTier.observe("a", makeSnapshot(NOW + 2 * MIN, [{ groupId: "gemini", s: 0.85, w: 0.79, r5h, rWeekly: rW }], { tier: "ULTRA" }));
  const backToPro = calTier.observe("a", makeSnapshot(NOW + 4 * MIN, [{ groupId: "gemini", s: 0.70, w: 0.77, r5h, rWeekly: rW }], { tier: "PRO" }));
  assert.equal(backToPro.changed, false, "switching away from PRO deleted the stale PRO segment");
  // Out-of-range s > 1 is unclean and deletes the segment.
  calTier.observe("a", makeSnapshot(NOW + 6 * MIN, [{ groupId: "gemini", s: 1.05, w: 0.76, r5h, rWeekly: rW }], { tier: "PRO" }));
  const afterOor = calTier.observe("a", makeSnapshot(NOW + 8 * MIN, [{ groupId: "gemini", s: 0.50, w: 0.75, r5h, rWeekly: rW }], { tier: "PRO" }));
  assert.equal(afterOor.changed, false, "out-of-range s>1 broke the segment");
});

// ---------------------------------------------------------------------------
// 独立参考实现 × 25,000 条随机序列逐步差分（0 不一致）
// ---------------------------------------------------------------------------
test("R198-r2 差分: 独立参考实现与生产 KCalibrator 在 25,000 条随机序列（回升/乱序/重时/重置跳变/缺窗/越界/缺组/多组多 tier）上 0 不一致", () => {
  const SEED = 0x20261227;
  const SEQUENCES = 25_000;
  const rng = mulberry32(SEED);
  const tiers: Array<string | null> = ["PRO", "FREE", "ULTRA", null];
  const groupPool = ["gemini", "claude-gpt", "extra"] as const;
  const accounts = ["acct-1", "acct-2"] as const;

  const stats = {
    seed: `0x${SEED.toString(16)}`,
    sequences: SEQUENCES,
    totalObservations: 0,
    totalSamples: 0,
    rebounds: 0,
    outOfOrderOrDup: 0,
    resetJumps: 0,
    uncleanReadings: 0,
    missingGroupDrops: 0,
    tierChanges: 0,
    forbiddenDrops: 0,
  };

  for (let seq = 0; seq < SEQUENCES; seq++) {
    const prod = new KCalibrator();
    const ref = new ReferenceKCalibrator();
    const steps = 6 + Math.floor(rng() * 10); // 6..15 observations per sequence
    const curState = new Map<string, { at: number; s: number; w: number; r5h: number; rW: number; tier: string | null }>();

    for (let step = 0; step < steps; step++) {
      stats.totalObservations++;
      const acct = accounts[rng() < 0.75 ? 0 : 1]!;
      let st = curState.get(acct);
      if (!st) {
        st = {
          at: NOW,
          s: 0.6 + Math.floor(rng() * 41) / 100,
          w: 0.5 + Math.floor(rng() * 51) / 100,
          r5h: NOW + 4 * HOUR,
          rW: NOW + 72 * HOUR,
          tier: tiers[Math.floor(rng() * 2)]!,
        };
        curState.set(acct, st);
      }

      // Advance or disrupt timestamp.
      let obsAt = st.at;
      const timeRoll = rng();
      if (timeRoll < 0.08) {
        // Out-of-order earlier timestamp
        obsAt = st.at - (1 + Math.floor(rng() * 5)) * MIN;
        stats.outOfOrderOrDup++;
      } else if (timeRoll < 0.13) {
        // Duplicate timestamp
        obsAt = st.at;
        stats.outOfOrderOrDup++;
      } else {
        obsAt = st.at + (1 + Math.floor(rng() * 8)) * MIN;
        st.at = obsAt;
      }

      // Occasionally change tier.
      let tier = st.tier;
      if (rng() < 0.07) {
        tier = tiers[Math.floor(rng() * tiers.length)]!;
        if (tier !== st.tier) stats.tierChanges++;
        st.tier = tier;
      }

      // Occasionally emit forbidden/restricted snapshot.
      const forbidden = rng() < 0.03;
      const restricted = !forbidden && rng() < 0.03;
      if (forbidden || restricted) stats.forbiddenDrops++;

      // Select subset of groups (intentionally omitting some to exercise missing-group cleanup).
      const groups: GroupSpec[] = [];
      for (const gid of groupPool) {
        const presentProb = gid === "gemini" ? 0.85 : gid === "claude-gpt" ? 0.45 : 0.15;
        if (rng() > presentProb) {
          if (gid === "gemini") stats.missingGroupDrops++;
          continue;
        }
        // Mutate s / w / resets.
        let s: number | null = st.s;
        let w: number | null = st.w;
        let r5h: number | null = st.r5h;
        let rW: number | null = st.rW;

        const kind = rng();
        if (kind < 0.10) {
          // Unclean: missing window, NaN, <=0, >1, or expired reset
          stats.uncleanReadings++;
          const uKind = Math.floor(rng() * 7);
          if (uKind === 0) s = null;
          else if (uKind === 1) w = null;
          else if (uKind === 2) s = 0;
          else if (uKind === 3) s = 1.05;
          else if (uKind === 4) w = Number.NaN;
          else if (uKind === 5) r5h = obsAt - 1000;
          else rW = null;
        } else if (kind < 0.24) {
          // Rebound in s or w (often still below segmentStart!)
          stats.rebounds++;
          if (rng() < 0.5) s = Math.min(1, Number((st.s + 0.01 + Math.floor(rng() * 8) / 100).toFixed(4)));
          else w = Math.min(1, Number((st.w + 0.002 + Math.floor(rng() * 20) / 1000).toFixed(4)));
          st.s = s;
          st.w = w;
        } else if (kind < 0.34) {
          // Reset jump (>60s or within <=60s tolerance)
          const jump = rng() < 0.7 ? (65_000 + Math.floor(rng() * 3_600_000)) : Math.floor(rng() * 55_000);
          if (jump > 60_000) stats.resetJumps++;
          if (rng() < 0.5) r5h = Math.max(obsAt + 10_000, st.r5h + jump);
          else rW = Math.max(obsAt + 10_000, st.rW + jump);
          st.r5h = r5h;
          st.rW = rW;
        } else {
          // Normal consumption decline (small or threshold-crossing)
          const ds = (1 + Math.floor(rng() * 22)) / 100;
          const dw = (1 + Math.floor(rng() * 35)) / 1000;
          s = Math.max(0.02, Number((st.s - ds).toFixed(4)));
          w = Math.max(0.01, Number((st.w - dw).toFixed(4)));
          st.s = s;
          st.w = w;
          if (st.r5h <= obsAt) st.r5h = obsAt + 4 * HOUR;
          if (st.rW <= obsAt) st.rW = obsAt + 72 * HOUR;
          r5h = st.r5h;
          rW = st.rW;
        }
        groups.push({ groupId: gid, s, w, r5h, rWeekly: rW });
      }

      // Occasionally inject invalid fetchedAt <= 0.
      const fetchedAt = rng() < 0.02 ? 0 : obsAt;
      const snap = makeSnapshot(fetchedAt, groups, { tier, forbidden, restricted });
      const pRes = prod.observe(acct, snap);
      const rRes = ref.observe(acct, snap);

      assert.equal(pRes.changed, rRes.changed, `seq=${seq} step=${step} changed mismatch`);
      assert.equal(pRes.samples.length, rRes.samples.length, `seq=${seq} step=${step} samples length mismatch`);
      for (let i = 0; i < rRes.samples.length; i++) {
        const ps = pRes.samples[i]!;
        const rs = rRes.samples[i]!;
        assert.equal(ps.accountId, rs.accountId);
        assert.equal(ps.tier, rs.tier);
        assert.equal(ps.groupId, rs.groupId);
        assert.ok(Math.abs(ps.sample - rs.sample) < 1e-12, `seq=${seq} step=${step} sample mismatch: ${ps.sample} vs ${rs.sample}`);
        assert.ok(Math.abs(ps.k - rs.k) < 1e-12, `seq=${seq} step=${step} k mismatch: ${ps.k} vs ${rs.k}`);
        stats.totalSamples++;
      }
    }

    // Final k and persisted window snapshot must match identically across all tier x group combinations.
    for (const t of tiers) {
      for (const gid of groupPool) {
        assert.ok(
          Math.abs(prod.getK(t, gid) - ref.getK(t, gid)) < 1e-12,
          `seq=${seq} final getK(${String(t)}, ${gid}) mismatch`,
        );
      }
    }
    const pSnap = prod.snapshot();
    assert.equal(Object.keys(pSnap).length, ref.windows.size, `seq=${seq} snapshot key count mismatch`);
    for (const [winKey, arr] of ref.windows) {
      const [t, gid] = winKey.split(":");
      const prodKey = calibrationKey(t, gid!);
      assert.ok(pSnap[prodKey], `seq=${seq} missing snapshot key ${prodKey}`);
      assert.equal(pSnap[prodKey]!.samples.length, arr.length);
      for (let i = 0; i < arr.length; i++) {
        assert.ok(Math.abs(pSnap[prodKey]!.samples[i]! - arr[i]!) < 1e-12);
      }
    }
  }

  assert.ok(stats.totalSamples > 1000, `expected rich sample coverage, got ${stats.totalSamples}`);
  console.log(`[r198-r2-diff] ${JSON.stringify(stats)}`);
});

// ---------------------------------------------------------------------------
// 建议-1：ExternalBurnTracker 本机活跃期间不写滚动样本，切走后不借本地峰值误报
// ---------------------------------------------------------------------------
test("R198-r2 建议-1: 本机活跃期间本地消耗（.90→.84）不写进滚动样本，切走后 .84→.82 绝不借本地 .90 峰值误标外部烧号", () => {
  const tracker = new ExternalBurnTracker();
  const r5h = NOW + 3 * HOUR;
  const rW = NOW + 48 * HOUR;
  // Local active account consumes 0.90 -> 0.84.
  tracker.observe("a", q1(0.90, 0.80, NOW, { r5h, rWeekly: rW }), NOW, "a");
  tracker.observe("a", q1(0.84, 0.79, NOW + 5 * MIN, { r5h, rWeekly: rW }), NOW + 5 * MIN, "a");
  assert.deepEqual(tracker.burningAccountIds(NOW + 5 * MIN), []);
  // Switch away to account "b": first standby read of "a" is 0.84, then small 2% drift to 0.82.
  tracker.observe("a", q1(0.84, 0.79, NOW + 6 * MIN, { r5h, rWeekly: rW }), NOW + 6 * MIN, "b");
  tracker.observe("a", q1(0.82, 0.79, NOW + 8 * MIN, { r5h, rWeekly: rW }), NOW + 8 * MIN, "b");
  assert.deepEqual(tracker.burningAccountIds(NOW + 8 * MIN), [], "must NOT borrow local-active 0.90 peak to flag 0.84->0.82 as external burn");
  // Even an immediate 0.82 right after switching away (without re-seeing 0.84) must not borrow local 0.90!
  const tracker2 = new ExternalBurnTracker();
  tracker2.observe("a", q1(0.90, 0.80, NOW, { r5h, rWeekly: rW }), NOW, "a");
  tracker2.observe("a", q1(0.84, 0.79, NOW + 5 * MIN, { r5h, rWeekly: rW }), NOW + 5 * MIN, "a");
  tracker2.observe("a", q1(0.82, 0.79, NOW + 6 * MIN, { r5h, rWeekly: rW }), NOW + 6 * MIN, "b");
  assert.deepEqual(tracker2.burningAccountIds(NOW + 6 * MIN), [], "first post-switch read is a fresh baseline, never paired with local-active 0.90");
  // Genuine >=5% external drop AFTER switching away still flags external burn.
  tracker2.observe("a", q1(0.77, 0.78, NOW + 10 * MIN, { r5h, rWeekly: rW }), NOW + 10 * MIN, "b");
  assert.deepEqual(tracker2.burningAccountIds(NOW + 10 * MIN), ["a"], "genuine post-switch 0.82->0.77 external drop still flags burn");
  // Switching back to "a" clears its old external burn mark and rolling samples.
  tracker2.observe("a", q1(0.76, 0.78, NOW + 11 * MIN, { r5h, rWeekly: rW }), NOW + 11 * MIN, "a");
  assert.deepEqual(tracker2.burningAccountIds(NOW + 11 * MIN), [], "becoming local active clears stale external burn mark");
});

// ---------------------------------------------------------------------------
// 建议-2：index.server.ts target-fallback 审计不在预选/可用性检查前记 switch，只在最终提交成功后记一次
// ---------------------------------------------------------------------------
test("R198-r2 建议-2: index.server.ts electFallbackTarget 不在预选阶段写 switch 审计，仅在最终提交 ready 后按目标记一次 target-fallback", async () => {
  const source = await readFile(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  const fbStart = source.indexOf("electFallbackTarget: async");
  const fbEnd = source.indexOf("blockedPromptSpool:", fbStart);
  assert.ok(fbStart >= 0 && fbEnd > fbStart, "electFallbackTarget block exists");
  const fbBody = source.slice(fbStart, fbEnd);
  // Preselection records audit ONLY inside the non-switch wait branch, never on switch preselection.
  assert.equal((fbBody.match(/recordElectionAudit\(/g) ?? []).length, 1, "electFallbackTarget has only the non-switch wait audit call");
  assert.match(fbBody, /if\s*\(decision\.action !== "switch"\s*\|\|\s*!decision\.targetAccountId\)\s*\{[\s\S]{0,160}await recordElectionAudit\(decision,\s*excludeBaseId,\s*priorAuditQuota,\s*"target-fallback",\s*excludedAccountIds\);[\s\S]{0,60}return null;/, "electFallbackTarget records wait-only audit before returning null");
  assert.match(fbBody, /pendingFallbackAudit\s*=\s*\{/, "switch fallback candidate is staged pending final commit after availability check");
  const availIdx = fbBody.indexOf("quotaStore.getUnavailability(target.id)");
  const stageIdx = fbBody.indexOf("pendingFallbackAudit = {");
  assert.ok(availIdx >= 0 && stageIdx > availIdx, "fallback audit is staged only AFTER availability check passes");
  // Final commit settles ready and records the staged target-fallback audit once.
  const onChangedStart = source.indexOf("onChanged: () =>", fbEnd);
  const onChangedEnd = source.indexOf("onCredentialTrust:", onChangedStart);
  assert.ok(onChangedStart >= 0 && onChangedEnd > onChangedStart);
  const onChangedBody = source.slice(onChangedStart, onChangedEnd);
  assert.match(onChangedBody, /phase === "ready"/, "onChanged checks settled ready phase");
  assert.match(onChangedBody, /recordElectionAudit\([\s\S]{0,160}"target-fallback"/, "staged target-fallback audit is written only once settled ready");
});
