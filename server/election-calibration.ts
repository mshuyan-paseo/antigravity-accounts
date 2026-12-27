/**
 * R198 v5 / r2 · 抗噪自校准量纲比 k_g（纯内存状态机，持久化由 StateStore.kCalibration 承载）。
 *
 * 每个 key = (accountId, tier, groupId) 维护 segmentStart 与 lastObserved 双状态：
 * 1. 账号快照 forbidden/restricted 或本次快照中未出现的该账号旧组 key（含旧 tier）→ 删除。
 * 2. 对每个出现的组读数 r：
 *    - 不清洁（缺任一窗、非有限数、越界 s/w∉(0,1]、fetchedAt≤0、resetAt≤at）→ 删除该 key，r 不作基线；
 *    - 无状态 → segmentStart = lastObserved = r，不采样；
 *    - r.at <= lastObserved.at（乱序或重复时间戳）→ 保守断段：删除该 key，r 不作基线；
 *    - |r.resetS - lastObserved.resetS| > 60s 或 |r.resetW - lastObserved.resetW| > 60s → segmentStart = lastObserved = r，不采样；
 *    - r.s > lastObserved.s 或 r.w > lastObserved.w（相对最近一次观测任一回升）→ segmentStart = lastObserved = r，不采样；
 *    - 否则 lastObserved = r；若 segmentStart.s - r.s >= 0.15 且 segmentStart.w - r.w >= 0.005 →
 *      采样 Δs/Δw 写入该 (tier, groupId) 最近 5 条滚动窗口（滚动中位数 + [4,25] 钳位），然后 segmentStart = r。
 */
import type { NormalizedAccountQuota } from "./quota-store.ts";
import {
  K_MIN_SHORT_DECLINE, K_MIN_WEEKLY_DECLINE, K_RESET_TOLERANCE_MS, K_SAMPLE_WINDOW,
  calibrationKey, clampK, medianClampK, normalizeTier,
  type KCalibrationMap, type KResolver,
} from "./election-scoring.ts";

interface CalibrationReading {
  s: number;
  w: number;
  at: number;
  resetS: number;
  resetW: number;
}

interface CalibrationSegmentState {
  segmentStart: CalibrationReading;
  lastObserved: CalibrationReading;
}

interface CalibrationWindow {
  samples: number[];
}

export interface CalibrationSample {
  accountId: string;
  tier: string;
  groupId: string;
  sample: number;
  k: number;
}

export interface CalibrationObservationResult {
  changed: boolean;
  samples: CalibrationSample[];
}

export class KCalibrator {
  readonly #windows = new Map<string, CalibrationWindow>();
  readonly #segments = new Map<string, CalibrationSegmentState>();

  constructor(persisted?: KCalibrationMap) {
    for (const [key, entry] of Object.entries(persisted ?? {})) {
      const samples = Array.isArray(entry?.samples)
        ? entry.samples.filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0).slice(-K_SAMPLE_WINDOW)
        : [];
      if (samples.length) this.#windows.set(key, { samples });
    }
  }

  getK(tier: string | null | undefined, groupId: string): number {
    const win = this.#windows.get(calibrationKey(tier, groupId));
    return win ? medianClampK(win.samples) : medianClampK([]);
  }

  snapshot(): KCalibrationMap {
    const out: KCalibrationMap = {};
    for (const [key, win] of this.#windows) {
      if (!win.samples.length) continue;
      out[key] = { samples: [...win.samples], k: medianClampK(win.samples) };
    }
    return out;
  }

  /** Feed one freshly fetched quota snapshot. Returns changed=true only when a new sample was recorded. */
  observe(accountId: string, quota: NormalizedAccountQuota, fallbackTier?: string | null): CalibrationObservationResult {
    const acctPrefix = `${accountId}\0`;
    if (quota.forbidden || quota.restricted) {
      // Non-clean account snapshot: no trustworthy clean segment survives it.
      for (const key of [...this.#segments.keys()]) {
        if (key.startsWith(acctPrefix)) this.#segments.delete(key);
      }
      return { changed: false, samples: [] };
    }

    const tierRaw = quota.tier ?? fallbackTier ?? null;
    const tier = normalizeTier(tierRaw);
    const presentKeys = new Set<string>();
    for (const group of quota.groups) {
      presentKeys.add(`${accountId}\0${tier}\0${group.groupId}`);
    }
    // 1. Delete every stale key for this account not present in this snapshot (missing groups & old tiers).
    for (const key of [...this.#segments.keys()]) {
      if (key.startsWith(acctPrefix) && !presentKeys.has(key)) {
        this.#segments.delete(key);
      }
    }

    const at = quota.fetchedAt;
    const atValid = typeof at === "number" && Number.isFinite(at) && at > 0;
    const recorded: CalibrationSample[] = [];

    // 2. Process each group reading against its (segmentStart, lastObserved) state.
    for (const group of quota.groups) {
      const segKey = `${accountId}\0${tier}\0${group.groupId}`;
      const s = group.w5h?.remaining;
      const w = group.weekly?.remaining;
      const resetS = group.w5h?.resetAt;
      const resetW = group.weekly?.resetAt;
      const clean =
        atValid &&
        typeof s === "number" && Number.isFinite(s) && s > 0 && s <= 1 &&
        typeof w === "number" && Number.isFinite(w) && w > 0 && w <= 1 &&
        typeof resetS === "number" && Number.isFinite(resetS) && resetS > at &&
        typeof resetW === "number" && Number.isFinite(resetW) && resetW > at;

      if (!clean) {
        // Unclean reading (missing window / non-finite / out of range): delete key, do not use as baseline.
        this.#segments.delete(segKey);
        continue;
      }

      const r: CalibrationReading = { s, w, at, resetS, resetW };
      const state = this.#segments.get(segKey);
      if (!state) {
        this.#segments.set(segKey, { segmentStart: r, lastObserved: r });
        continue;
      }

      if (r.at <= state.lastObserved.at) {
        // Conservative out-of-order / duplicate-timestamp handling: drop segment and do not rebase on stale data.
        this.#segments.delete(segKey);
        continue;
      }

      const resetCrossed =
        Math.abs(r.resetS - state.lastObserved.resetS) > K_RESET_TOLERANCE_MS ||
        Math.abs(r.resetW - state.lastObserved.resetW) > K_RESET_TOLERANCE_MS;
      if (resetCrossed) {
        this.#segments.set(segKey, { segmentStart: r, lastObserved: r });
        continue;
      }

      if (r.s > state.lastObserved.s || r.w > state.lastObserved.w) {
        // Any rebound relative to lastObserved breaks the continuous-decline segment; start a new segment at r.
        this.#segments.set(segKey, { segmentStart: r, lastObserved: r });
        continue;
      }

      state.lastObserved = r;
      const ds = state.segmentStart.s - r.s;
      const dw = state.segmentStart.w - r.w;
      if (ds >= K_MIN_SHORT_DECLINE - 1e-12 && dw >= K_MIN_WEEKLY_DECLINE - 1e-12) {
        const sample = ds / dw;
        if (Number.isFinite(sample) && sample > 0) {
          const winKey = calibrationKey(tierRaw, group.groupId);
          const win = this.#windows.get(winKey) ?? { samples: [] };
          win.samples.push(sample);
          if (win.samples.length > K_SAMPLE_WINDOW) win.samples.splice(0, win.samples.length - K_SAMPLE_WINDOW);
          this.#windows.set(winKey, win);
          state.segmentStart = r;
          recorded.push({ accountId, tier, groupId: group.groupId, sample, k: clampK(medianClampK(win.samples)) });
        }
      }
    }

    return { changed: recorded.length > 0, samples: recorded };
  }
}

export function createCalibrationResolver(calibrator: KCalibrator): KResolver {
  return (tier, groupId) => calibrator.getK(tier, groupId);
}
