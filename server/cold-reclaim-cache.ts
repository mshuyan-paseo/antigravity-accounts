/**
 * R240 D-A2：冷缓存空闲归位（cold-idle reclaim）的负向 keep 新鲜缓存。
 *
 * 冷归位只在当前账号压力 ok、全部 AG 会话连续空闲 ≥60 分钟时运行。首轮实时采样可能得出
 * “当前账号续航仍够用，暂不值得切”（keep / cold-idle-reclaim-not-worthwhile）；旧实现下一轮
 * 仍只看 5 分钟探测冷却就再次对全部备用账号发起 live 采样，6 小时级空闲期反复付 7s+/轮的代价。
 *
 * 本模块只保存一个进程内、非持久化的负向 verdict：
 * - 仅缓存负向 keep；正向 switch / wait / 其他 keep 一律不缓存并清除旧条目；
 * - 新鲜窗口复用既有 STANDBY_CACHE_MAX_AGE_MS（15 分钟），不新增用户配置项；
 * - 有效截止 = min(判定时刻 + 15 分钟, 每个支撑读数 observedAt + 15 分钟, 读数 resetAt 边界 - 1ms)，
 *   即“对应缓存仍新鲜”才可复用；读数缺失/被跳过/不可用/时钟回拨一律不缓存或失效；
 * - 绑定当前账号与冷归位代际（真实回合结束/手动切号/开关变更都会递增代际），换号或代际变化即失效；
 * - 硬切/软切/手动刷新/切号等失效由 index.server.ts 的显式 clear() 与调用位置保证。
 */
import type { ElectionDecision } from "./election.ts";
import { STANDBY_CACHE_MAX_AGE_MS, type StandbySample } from "./quota-store.ts";

/** 负向缓存复用既有的 15 分钟选号新鲜度边界（与候选缓存 fresh 窗口同源）。 */
export const COLD_RECLAIM_NEGATIVE_CACHE_TTL_MS = STANDBY_CACHE_MAX_AGE_MS;

/** 只把明确的“冷归位不值得切”负向 keep 视为可复用负结果。 */
export function isColdReclaimNegativeKeep(decision: Pick<ElectionDecision, "action" | "reasonCode">): boolean {
  return decision.action === "keep" && decision.reasonCode === "cold-idle-reclaim-not-worthwhile";
}

export interface ColdReclaimNegativeEntry {
  readonly accountId: string;
  readonly generation: number;
  readonly reasonCode: string;
  readonly recordedAt: number;
  /** Inclusive last timestamp at which the supporting readings are still fresh. */
  readonly validUntil: number;
}

/**
 * Freshness deadline supported by the readings behind a live cold verdict.
 * Returns null when any standby sample is skipped/unavailable/incomplete, or its readings are not usable.
 */
function supportingFreshUntil(samples: readonly StandbySample[], now: number, ttlMs: number): number | null {
  if (!samples.length) return null;
  let validUntil = now + ttlMs;
  let sawReading = false;
  for (const sample of samples) {
    if (sample.source === "skipped" || sample.unavailability || !sample.quota) return null;
    const quota = sample.quota;
    if (quota.forbidden || quota.restricted || !quota.groups.length) return null;
    for (const group of quota.groups) {
      for (const reading of [group.w5h, group.weekly]) {
        if (!reading || reading.remaining === null || !Number.isFinite(reading.remaining)) return null;
        if (!Number.isFinite(reading.observedAt) || reading.observedAt > now + 5_000) return null;
        sawReading = true;
        // Same inclusive freshness semantics as isWindowUsable(): now - observedAt <= ttlMs.
        validUntil = Math.min(validUntil, reading.observedAt + ttlMs);
        if (reading.resetAt !== null && Number.isFinite(reading.resetAt) && reading.resetAt > reading.observedAt) {
          // isWindowUsable() rejects a reading once its reset boundary passed since observation.
          if (reading.resetAt <= now) return null;
          validUntil = Math.min(validUntil, reading.resetAt - 1);
        }
      }
    }
  }
  return sawReading ? Math.floor(validUntil) : null;
}

export class ColdReclaimNegativeCache {
  #entry: ColdReclaimNegativeEntry | null = null;

  clear(): void {
    this.#entry = null;
  }

  /**
   * Record the outcome of a completed live cold-idle evaluation. Only a negative keep backed by fresh,
   * complete readings is retained; every other verdict clears the cache.
   */
  record(input: {
    decision: Pick<ElectionDecision, "action" | "reasonCode">;
    samples: readonly StandbySample[];
    accountId: string;
    generation: number;
    now: number;
    ttlMs?: number;
  }): void {
    if (!isColdReclaimNegativeKeep(input.decision)) {
      this.#entry = null;
      return;
    }
    const ttlMs = input.ttlMs ?? COLD_RECLAIM_NEGATIVE_CACHE_TTL_MS;
    const validUntil = supportingFreshUntil(input.samples, input.now, ttlMs);
    if (validUntil === null || validUntil < input.now) {
      this.#entry = null;
      return;
    }
    this.#entry = {
      accountId: input.accountId,
      generation: input.generation,
      reasonCode: input.decision.reasonCode,
      recordedAt: input.now,
      validUntil,
    };
  }

  /**
   * Return the cached negative decision only when it is still valid for this account/generation/time.
   * A non-negative freshly-computed decision is never suppressed by this cache.
   */
  reuse<T extends Pick<ElectionDecision, "action" | "reasonCode">>(input: {
    now: number;
    accountId: string;
    generation: number;
    decision: T;
  }): T | null {
    if (!isColdReclaimNegativeKeep(input.decision)) return null;
    const entry = this.#entry;
    if (!entry) return null;
    if (entry.accountId !== input.accountId || entry.generation !== input.generation) return null;
    // recordedAt <= now <= validUntil: clock rollback and past-freshness both fail closed to a live probe.
    if (input.now < entry.recordedAt || input.now > entry.validUntil) return null;
    return input.decision;
  }
}
