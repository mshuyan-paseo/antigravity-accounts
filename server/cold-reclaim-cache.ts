/**
 * R240 D-A2 / R1：冷缓存空闲归位（cold-idle reclaim）的负向 keep 新鲜缓存。
 *
 * 冷归位只在当前账号压力 ok、全部 AG 会话连续空闲 ≥60 分钟时运行。首轮实时采样可能得出
 * “当前账号续航仍够用，暂不值得切”（keep / cold-idle-reclaim-not-worthwhile）；旧实现下一轮
 * 仍只看 5 分钟探测冷却就再次对全部备用账号发起 live 采样，6 小时级空闲期反复付 7s+/轮的代价。
 *
 * 本模块只保存一个进程内、非持久化的负向 verdict：
 * - 仅缓存负向 keep；正向 switch / wait / 其他 keep 一律不缓存并清空旧条目；
 * - 新鲜窗口复用既有 STANDBY_CACHE_MAX_AGE_MS（15 分钟），不新增用户配置项；
 * - 有效截止 = min(判定时刻 + 15 分钟, 每个支撑读数 observedAt + 15 分钟, 读数 resetAt 边界 - 1ms)，
 *   即“对应缓存仍新鲜”才可复用；读数缺失/被跳过/不可用/时钟回拨一律不缓存或失效；
 * - 绑定当前账号、内部失效代际（generation）与完整候选名册指纹 rosterFingerprint：
 *   R1-M1 新增/删除/重授权/状态或元数据变化都会改变指纹；任何未命中配额缓存的 skipped/无配额候选
 *   由 hasUnsampledStandbyCandidate 单独阻断复用；
 * - R1-S1 clear() 是唯一失效入口：递增内部 generation 并清空条目。所有调用方在评估开始时捕获
 *   generation，record() 只接受仍等于当前代际的在途结果——并发 refresh / 开关切换 / remove /
 *   重授权 / 名册变化触发 clear() 后，旧 live 探测迟到结束也绝不回填负缓存。
 * - index.server.ts 的冷分支只在 pressure === "ok" 运行：pressure !== "ok" 仅由当前必选额度读数派生为
 *   low（最低余量≤10%，既有软切/低压路径）或 exhausted（确认归零/≤0 或确认额度错误，既有硬切/耗尽路径），
 *   两者均绕过冷分支、不查询本缓存；原始配额读取 HTTP 429 属 QuotaStore 读失败/退避，不是 pressure 取值，
 *   也不会进入或绕过冷归位负缓存。
 */
import { createHash } from "node:crypto";
import type { ElectionDecision } from "./election.ts";
import { STANDBY_CACHE_MAX_AGE_MS, type StandbySample } from "./quota-store.ts";

/** 负向缓存复用既有的 15 分钟选号新鲜度边界（与候选缓存 fresh 窗口同源）。 */
export const COLD_RECLAIM_NEGATIVE_CACHE_TTL_MS = STANDBY_CACHE_MAX_AGE_MS;

/** 只把明确的“冷归位不值得切”负向 keep 视为可复用负结果。 */
export function isColdReclaimNegativeKeep(decision: Pick<ElectionDecision, "action" | "reasonCode">): boolean {
  return decision.action === "keep" && decision.reasonCode === "cold-idle-reclaim-not-worthwhile";
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string": return JSON.stringify(value);
    case "number": return Number.isFinite(value) ? JSON.stringify(value) : "null";
    case "boolean": return value ? "true" : "false";
    case "bigint": return JSON.stringify(value.toString());
    case "undefined": return "null";
    case "object": break;
    default: return JSON.stringify(String(value));
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

/**
 * Stable SHA-256 fingerprint of the complete account roster metadata.
 * - Input order does not matter (rows are sorted canonically by their full serialized metadata).
 * - `quota` snapshots are excluded: normal quota polling refreshes them without changing account identity/auth state.
 * - Every other own field participates (id, email, name, priority, isCurrent, disabled, disabledReason,
 *   disabledAt, all validation and banned metadata, proxyDisabled flags, and any future
 *   updatedAt/authFingerprint-style authorization metadata), so added, removed, re-authorized or
 *   status-changed accounts always produce a new fingerprint.
 */
export function coldReclaimRosterFingerprint(accounts: readonly unknown[]): string {
  const rows = accounts.map((account) => {
    const record = account && typeof account === "object" ? account as Record<string, unknown> : {};
    const metadata: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (key === "quota") continue;
      const value = record[key];
      if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
      metadata[key] = value;
    }
    return canonicalJson(metadata);
  }).sort();
  const hash = createHash("sha256");
  hash.update("r240-cold-reclaim-roster-v1\n");
  for (const row of rows) {
    hash.update(row);
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * True when any standby candidate lacks a complete usable quota cache entry (new account / no-quota /
 * unavailable / restricted …). Such a candidate cannot be represented by cachedCold; reusing an older
 * negative keep would skip the live probe that could discover its fresh headroom.
 */
export function hasUnsampledStandbyCandidate(samples: readonly StandbySample[]): boolean {
  return samples.some((sample) =>
    sample.source === "skipped" ||
    sample.unavailability !== undefined ||
    !sample.quota ||
    sample.quota.forbidden ||
    sample.quota.restricted ||
    !sample.quota.groups.length,
  );
}

export interface ColdReclaimNegativeEntry {
  readonly accountId: string;
  readonly generation: number;
  readonly rosterFingerprint: string;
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
  #generation = 0;

  /** Monotonic invalidation generation: advanced by every clear()/non-negative or unusable record(). */
  get generation(): number {
    return this.#generation;
  }

  /**
   * R1-S1 unified invalidation: advance generation and drop the entry. Any live probe already in flight
   * captured an older generation and therefore cannot repopulate the cache when it finishes.
   */
  clear(): void {
    this.#generation += 1;
    this.#entry = null;
  }

  /**
   * Record the outcome of a completed live cold-idle evaluation. Only a verdict from the current
   * generation and backed by fresh, complete readings is retained; every other verdict invalidates.
   */
  record(input: {
    decision: Pick<ElectionDecision, "action" | "reasonCode">;
    samples: readonly StandbySample[];
    accountId: string;
    generation: number;
    rosterFingerprint: string;
    now: number;
    ttlMs?: number;
  }): boolean {
    // Stale in-flight completion (clear()/refresh/toggle/roster change happened meanwhile): never refill.
    if (input.generation !== this.#generation) return false;
    if (!isColdReclaimNegativeKeep(input.decision)) {
      this.clear();
      return false;
    }
    const ttlMs = input.ttlMs ?? COLD_RECLAIM_NEGATIVE_CACHE_TTL_MS;
    const validUntil = supportingFreshUntil(input.samples, input.now, ttlMs);
    if (!input.rosterFingerprint || validUntil === null || validUntil < input.now) {
      this.clear();
      return false;
    }
    this.#entry = {
      accountId: input.accountId,
      generation: input.generation,
      rosterFingerprint: input.rosterFingerprint,
      reasonCode: input.decision.reasonCode,
      recordedAt: input.now,
      validUntil,
    };
    return true;
  }

  /**
   * Return the cached negative decision only when it is still valid for this account, invalidation
   * generation, roster fingerprint and freshness window. A non-negative freshly-computed decision is
   * never suppressed by this cache.
   */
  reuse<T extends Pick<ElectionDecision, "action" | "reasonCode">>(input: {
    now: number;
    accountId: string;
    generation: number;
    rosterFingerprint: string;
    decision: T;
  }): T | null {
    if (!isColdReclaimNegativeKeep(input.decision)) return null;
    if (input.generation !== this.#generation) return null;
    const entry = this.#entry;
    if (!entry) return null;
    if (entry.accountId !== input.accountId || entry.generation !== input.generation) return null;
    if (!input.rosterFingerprint || entry.rosterFingerprint !== input.rosterFingerprint) return null;
    // recordedAt <= now <= validUntil: clock rollback and past-freshness both fail closed to a live probe.
    if (input.now < entry.recordedAt || input.now > entry.validUntil) return null;
    return input.decision;
  }
}
