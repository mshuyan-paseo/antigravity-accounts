/**
 * R198 v5 · 抗噪自校准量纲比 k_g（纯内存状态机，持久化由 StateStore.kCalibration 承载）。
 *
 * 仅当同一账号相邻两次清洁读数同时满足：
 *  ① shortResetAt 变化 <= 60s（未跨 5h 重置）；
 *  ② weeklyResetAt 变化 <= 60s（未跨周重置）；
 *  ③ 真实下降 Δs >= 0.15 且 Δw >= 0.005；
 * 才把 Δs / Δw 写入该 (tier, groupId) 最近 5 条滚动窗口，取滚动中位数并钳位 [4,25]。
 * 不足阈值的真实下降保留旧基线继续累积，避免高频小步刷新永远凑不满单次阈值；
 * 重置跨越/乱序/回升噪声只会重设或忽略基线，绝不污染窗口。
 */
import type { NormalizedAccountQuota } from "./quota-store.ts";
import {
  K_MIN_SHORT_DECLINE, K_MIN_WEEKLY_DECLINE, K_RESET_TOLERANCE_MS, K_SAMPLE_WINDOW,
  calibrationKey, clampK, medianClampK, normalizeTier,
  type KCalibrationMap, type KResolver,
} from "./election-scoring.ts";

interface CalibrationBaseline {
  s: number;
  w: number;
  shortResetAt: number;
  weeklyResetAt: number;
  observedAt: number;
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
  readonly #baselines = new Map<string, CalibrationBaseline>();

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
    if (quota.forbidden || quota.restricted) return { changed: false, samples: [] };
    const observedAt = typeof quota.fetchedAt === "number" && Number.isFinite(quota.fetchedAt) ? quota.fetchedAt : 0;
    const tierRaw = quota.tier ?? fallbackTier ?? null;
    const tier = normalizeTier(tierRaw);
    const recorded: CalibrationSample[] = [];
    for (const group of quota.groups) {
      const s = group.w5h?.remaining;
      const w = group.weekly?.remaining;
      const shortResetAt = group.w5h?.resetAt;
      const weeklyResetAt = group.weekly?.resetAt;
      const clean = typeof s === "number" && Number.isFinite(s) && s > 0
        && typeof w === "number" && Number.isFinite(w) && w > 0
        && typeof shortResetAt === "number" && Number.isFinite(shortResetAt) && shortResetAt > observedAt
        && typeof weeklyResetAt === "number" && Number.isFinite(weeklyResetAt) && weeklyResetAt > observedAt;
      if (!clean) continue;
      const baseKey = `${accountId}\0${tier}\0${group.groupId}`;
      const prev = this.#baselines.get(baseKey);
      const current: CalibrationBaseline = { s, w, shortResetAt, weeklyResetAt, observedAt };
      if (!prev) {
        this.#baselines.set(baseKey, current);
        continue;
      }
      if (observedAt <= prev.observedAt) continue;
      const resetCrossed = Math.abs(shortResetAt - prev.shortResetAt) > K_RESET_TOLERANCE_MS
        || Math.abs(weeklyResetAt - prev.weeklyResetAt) > K_RESET_TOLERANCE_MS;
      if (resetCrossed) {
        this.#baselines.set(baseKey, current);
        continue;
      }
      // Same reset cycle but readings went up: backend noise, ignore and keep the old baseline.
      if (s > prev.s + 1e-9 || w > prev.w + 1e-9) continue;
      const ds = prev.s - s;
      const dw = prev.w - w;
      if (ds >= K_MIN_SHORT_DECLINE - 1e-12 && dw >= K_MIN_WEEKLY_DECLINE - 1e-12) {
        const sample = ds / dw;
        if (Number.isFinite(sample) && sample > 0) {
          const key = calibrationKey(tierRaw, group.groupId);
          const win = this.#windows.get(key) ?? { samples: [] };
          win.samples.push(sample);
          if (win.samples.length > K_SAMPLE_WINDOW) win.samples.splice(0, win.samples.length - K_SAMPLE_WINDOW);
          this.#windows.set(key, win);
          this.#baselines.set(baseKey, current);
          recorded.push({ accountId, tier, groupId: group.groupId, sample, k: clampK(medianClampK(win.samples)) });
          continue;
        }
      }
      // Below thresholds: keep the earlier clean baseline so gradual real declines accumulate to one sample.
    }
    return { changed: recorded.length > 0, samples: recorded };
  }
}

export function createCalibrationResolver(calibrator: KCalibrator): KResolver {
  return (tier, groupId) => calibrator.getK(tier, groupId);
}
