/**
 * R198 v5 · 抗噪自校准量纲比 k_g（纯内存状态机，持久化由 StateStore.kCalibration 承载）。
 *
 * 同一连续清洁段内，自段起点基线累计达到 Δs >= 0.15 且 Δw >= 0.005 时采样一次
 * （Δs/Δw 写入该 (tier, groupId) 最近 5 条滚动窗口，取滚动中位数并钳位 [4,25]），
 * 并以当前清洁读数为新基线开启下一段。活跃轮询约 10–12 分钟一次，只取相邻对会让 k 长期无法校准，
 * 因此段内不足阈值的真实下降保留段起点基线继续累积；任一段中断信号
 * （s 或 w 任一回升、shortResetAt/weeklyResetAt 变化 > 60s、不清洁读数、乱序读数）
 * 都会立即结束旧段并换为最新清洁读数作为新段起点基线（不清洁读数无可信基线则清除，下一条清洁读数为准）。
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
    if (quota.forbidden || quota.restricted) {
      // Non-clean account snapshot: no trustworthy clean segment survives it.
      const prefix = `${accountId}\0`;
      for (const key of [...this.#baselines.keys()]) {
        if (key.startsWith(prefix)) this.#baselines.delete(key);
      }
      return { changed: false, samples: [] };
    }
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
      const baseKey = `${accountId}\0${tier}\0${group.groupId}`;
      const prev = this.#baselines.get(baseKey);
      if (!clean) {
        // Unclean reading breaks the segment; no clean baseline can be derived from it.
        this.#baselines.delete(baseKey);
        continue;
      }
      const current: CalibrationBaseline = { s, w, shortResetAt, weeklyResetAt, observedAt };
      if (!prev) {
        this.#baselines.set(baseKey, current);
        continue;
      }
      if (observedAt <= prev.observedAt) {
        // Out-of-order / duplicate timestamp breaks the old segment and rebases on this clean reading.
        this.#baselines.set(baseKey, current);
        continue;
      }
      const resetCrossed = Math.abs(shortResetAt - prev.shortResetAt) > K_RESET_TOLERANCE_MS
        || Math.abs(weeklyResetAt - prev.weeklyResetAt) > K_RESET_TOLERANCE_MS;
      if (resetCrossed) {
        this.#baselines.set(baseKey, current);
        continue;
      }
      // Any rebound in either window breaks the continuous-decline segment: restart from this clean reading.
      if (s > prev.s + 1e-9 || w > prev.w + 1e-9) {
        this.#baselines.set(baseKey, current);
        continue;
      }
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
      // Below thresholds with no interruption: keep the segment-start baseline so gradual real declines accumulate.
    }
    return { changed: recorded.length > 0, samples: recorded };
  }
}

export function createCalibrationResolver(calibrator: KCalibrator): KResolver {
  return (tier, groupId) => calibrator.getK(tier, groupId);
}
