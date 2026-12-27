/**
 * R198 v5 · 唯一通用物理评分与三池排序（纯计算，无 I/O、无状态）。
 *
 * 单位统一：
 *  - 5h 窗口剩余 s、周剩余 w 为 0..1 比例；
 *  - k_g = 100% 周额度折算成「管满血 5h」的数量（默认 14，钳位 [4,25]）；
 *  - W = k_g * w（管）、R = min(s, W)、R_eff 为含物理续杯后的有效续航（管）；
 *  - T_eff 为有效周截止时间（小时）。
 *
 * Score(i) = max(0, 1 - c / R_eff) * (1 / (T_eff + T0)) * (1 + beta * u)，R_eff <= c 时严格为 0。
 * preview / idle-soft / hard / cold-idle-reclaim 四个入口只调用本文件的 scoreAndRankAccounts。
 */
import { createHash } from "node:crypto";
import {
  ACTIVE_FRESH_MAX_AGE_MS, isWindowUsable, STANDBY_CACHE_MAX_AGE_MS,
  type CanonicalGroupId, type NormalizedAccountQuota, type StandbySample,
} from "./quota-store.ts";

export const K_DEFAULT = 14;
export const K_MIN = 4;
export const K_MAX = 25;
export const K_SAMPLE_WINDOW = 5;
export const K_RESET_TOLERANCE_MS = 60_000;
export const K_MIN_SHORT_DECLINE = 0.15;
export const K_MIN_WEEKLY_DECLINE = 0.005;

export const SCORE_C = 0.10;
export const SCORE_T0_HOURS = 5;
export const SCORE_BETA = 0.5;
export const CONSERVATIVE_WEEKLY_HORIZON_HOURS = 168;
export const IMMINENT_RESET_KNEE_HOURS = 0.25;

/** 第一池内与最高分差距严格小于 15% 视为同一档，才允许避让/主机槽位错开。 */
export const TOP_BAND_GAP_RATIO = 0.15;
export const EXTERNAL_BURN_WINDOW_MS = 15 * 60_000;
export const EXTERNAL_BURN_SHORT_DROP = 0.05;
export const RESIDUAL_MIN_R = 0.01;
export const COLD_IDLE_RECLAIM_IDLE_MS = 60 * 60_000;
export const COLD_RECLAIM_HYSTERESIS_RATIO = 1.5;
const FLOAT_EPS = 1e-12;

/** Exclusion reasons that do NOT represent a non-quota failure (third pool may still be used). */
export const QUOTA_DRIFT_EXCLUSION_REASON = "target-not-fresh";
/** Anti-bounce marker for the original prior account: excluded from fallback, but never a failure exclusion. */
export const ORIGIN_PRIOR_ACCOUNT_EXCLUSION_REASON = "origin-prior-account";
function isNonFailureExclusionReason(reason: string | undefined): boolean {
  const normalized = reason ?? "unknown";
  return normalized === QUOTA_DRIFT_EXCLUSION_REASON || normalized === ORIGIN_PRIOR_ACCOUNT_EXCLUSION_REASON;
}

export type ElectionMode = "preview" | "idle-soft" | "hard" | "cold-idle-reclaim";

export interface KCalibrationEntry {
  samples: number[];
  k: number;
}
export type KCalibrationMap = Record<string, KCalibrationEntry>;
export type KResolver = (tier: string | null | undefined, groupId: CanonicalGroupId) => number;

export function normalizeTier(tier: string | null | undefined): string {
  const normalized = (tier ?? "").trim().toUpperCase();
  return normalized || "UNKNOWN";
}

export function calibrationKey(tier: string | null | undefined, groupId: CanonicalGroupId): string {
  return `${normalizeTier(tier)}::${groupId}`;
}

export function clampK(value: number): number {
  if (!Number.isFinite(value)) return K_DEFAULT;
  return Math.min(K_MAX, Math.max(K_MIN, value));
}

/** Rolling median over the last K_SAMPLE_WINDOW samples (even count averages the middle pair), clamped to [4,25]. */
export function medianClampK(samples: readonly number[]): number {
  const clean = samples.filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0).slice(-K_SAMPLE_WINDOW);
  if (!clean.length) return K_DEFAULT;
  const sorted = [...clean].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return clampK(median);
}

export function kFromCalibration(
  map: KCalibrationMap | undefined,
  tier: string | null | undefined,
  groupId: CanonicalGroupId,
): number {
  const entry = map?.[calibrationKey(tier, groupId)];
  if (!entry) return K_DEFAULT;
  return medianClampK(entry.samples);
}

export function resolveK(map: KCalibrationMap | undefined): KResolver {
  return (tier, groupId) => kFromCalibration(map, tier, groupId);
}

export const DEFAULT_K_RESOLVER: KResolver = () => K_DEFAULT;

export interface GroupPhysics {
  groupId: CanonicalGroupId;
  k: number;
  shortRemaining: number;
  weeklyRemaining: number;
  shortResetAt: number | null;
  weeklyResetAt: number | null;
  W: number;
  R: number;
  R_eff: number;
  T_eff: number;
  u: number;
  t5hHours: number;
  crossed5h: boolean;
  sealed: boolean;
  score: number;
}

export interface AccountPhysics {
  score: number;
  R: number;
  R_eff: number;
  T_eff: number;
  u: number;
  sealed: boolean;
  groups: GroupPhysics[];
}

export interface GroupPhysicsInput {
  groupId: CanonicalGroupId;
  k: number;
  shortRemaining: number;
  weeklyRemaining: number;
  shortResetAt?: number | null;
  weeklyResetAt?: number | null;
  now: number;
}

/** No-singularity continuous score from the already barrel-aggregated quantities. */
export function scoreFromAggregate(input: { R_eff: number; T_eff: number; u: number }): number {
  const { R_eff, T_eff, u } = input;
  if (!Number.isFinite(R_eff) || R_eff <= SCORE_C) return 0;
  if (!Number.isFinite(T_eff) || T_eff <= 0 || !Number.isFinite(u)) return 0;
  const base = Math.max(0, 1 - SCORE_C / R_eff);
  const horizon = T_eff + SCORE_T0_HOURS;
  const pressure = 1 + SCORE_BETA * Math.min(1, Math.max(0, u));
  const score = base * (1 / horizon) * pressure;
  return Number.isFinite(score) && score > 0 ? score : 0;
}

export function computeGroupPhysics(input: GroupPhysicsInput): GroupPhysics {
  const k = clampK(input.k);
  const s = Math.max(0, Number.isFinite(input.shortRemaining) ? input.shortRemaining : 0);
  const w = Math.max(0, Number.isFinite(input.weeklyRemaining) ? input.weeklyRemaining : 0);
  const shortResetAt = typeof input.shortResetAt === "number" && Number.isFinite(input.shortResetAt) ? input.shortResetAt : null;
  const weeklyResetAt = typeof input.weeklyResetAt === "number" && Number.isFinite(input.weeklyResetAt) ? input.weeklyResetAt : null;
  const W = k * w;
  const R = Math.min(s, W);
  const t5hHours = shortResetAt !== null && shortResetAt > input.now ? (shortResetAt - input.now) / 3_600_000 : 0;
  // 保守峰值耗速 1 管/h：只有剩余管数足以撑到 5h 刷新、且周余量严格大于当前 5h 余量时才承认续杯。
  const crossed5h = t5hHours > 0 && s >= t5hHours && W > s;
  const R_eff = crossed5h ? Math.min(W, s + 1.0) : R;
  let T_eff: number;
  if (weeklyResetAt !== null) {
    const hours = (weeklyResetAt - input.now) / 3_600_000;
    T_eff = hours >= IMMINENT_RESET_KNEE_HOURS ? hours : CONSERVATIVE_WEEKLY_HORIZON_HOURS;
  } else {
    T_eff = CONSERVATIVE_WEEKLY_HORIZON_HOURS;
  }
  const u = Math.min(1, W / (Math.max(5, T_eff) / 5));
  const score = scoreFromAggregate({ R_eff, T_eff, u });
  const sealed = w >= 1 - 1e-9 && weeklyResetAt === null;
  return {
    groupId: input.groupId, k, shortRemaining: s, weeklyRemaining: w, shortResetAt, weeklyResetAt,
    W, R, R_eff, T_eff, u, t5hHours, crossed5h, sealed, score,
  };
}

export function scoreQuotaPhysics(
  quota: NormalizedAccountQuota,
  requiredGroups: readonly CanonicalGroupId[],
  now: number,
  kResolver: KResolver = DEFAULT_K_RESOLVER,
): AccountPhysics {
  const groups: GroupPhysics[] = requiredGroups.map((groupId) => {
    const group = quota.groups.find((g) => g.groupId === groupId);
    const w5h = group?.w5h;
    const weekly = group?.weekly;
    const k = kResolver(quota.tier, groupId);
    return computeGroupPhysics({
      groupId, k,
      shortRemaining: typeof w5h?.remaining === "number" ? w5h.remaining : 0,
      weeklyRemaining: typeof weekly?.remaining === "number" ? weekly.remaining : 0,
      shortResetAt: w5h?.resetAt ?? null,
      weeklyResetAt: weekly?.resetAt ?? null,
      now,
    });
  });
  const R = groups.length ? Math.min(...groups.map((g) => g.R)) : 0;
  const R_eff = groups.length ? Math.min(...groups.map((g) => g.R_eff)) : 0;
  const T_eff = groups.length ? Math.min(...groups.map((g) => g.T_eff)) : CONSERVATIVE_WEEKLY_HORIZON_HOURS;
  const u = groups.length ? Math.max(...groups.map((g) => g.u)) : 0;
  const sealed = groups.length > 0 && groups.every((g) => g.sealed);
  const score = scoreFromAggregate({ R_eff, T_eff, u });
  return { score, R, R_eff, T_eff, u, sealed, groups };
}

// ---------------------------------------------------------------------------
// Candidate audits + three-pool ranking
// ---------------------------------------------------------------------------
export type CandidatePool = "started" | "reserved" | "residual" | "below-return-line";

export interface CandidateAudit {
  accountId: string;
  email: string;
  source: "live" | "cache" | "skipped";
  eligible: boolean;
  reason: string;
  shortResetAt?: number;
  weeklyResetAt?: number;
  weeklyRemaining?: number;
  shortRemaining?: number;
  blockedUntil?: number;
  pool?: CandidatePool;
  physics?: AccountPhysics;
}

export interface ScoredCandidate extends CandidateAudit {
  eligible: true;
  pool: "started" | "reserved" | "residual";
  physics: AccountPhysics;
}

export interface FailureBackoffView {
  until: number;
  streak?: number;
}

export interface ScoreAndRankInput {
  now: number;
  mode: ElectionMode;
  currentAccountId: string;
  currentQuota: NormalizedAccountQuota | undefined;
  requiredGroups: readonly CanonicalGroupId[];
  candidates: readonly StandbySample[];
  kResolver?: KResolver;
  hostId?: string;
  burningAccountIds?: readonly string[];
  failureBackoff?: Readonly<Record<string, FailureBackoffView>>;
  excludedAccountIds?: readonly string[];
  excludedAccountReasons?: Readonly<Record<string, string>>;
  cooldown?: { until: number; departedAccountIds: readonly string[] };
  preferProOnly?: boolean;
}

export interface ScoreAndRankResult {
  mode: ElectionMode;
  current?: AccountPhysics;
  audits: CandidateAudit[];
  starter: ScoredCandidate[];
  reserved: ScoredCandidate[];
  residual: ScoredCandidate[];
  ordered: ScoredCandidate[];
  target?: ScoredCandidate;
  standby?: ScoredCandidate;
  reasonCode: string;
  reasonText: string;
  previewText: string;
  bandSize: number;
  nonQuotaFailureExclusion: boolean;
}

export function stableHostSlotHash(hostId: string, accountId: string): string {
  return createHash("sha256").update(`${hostId}\0${accountId}`).digest("hex");
}

function hashOrder(a: ScoredCandidate, b: ScoredCandidate, hostId: string): number {
  const ha = stableHostSlotHash(hostId, a.accountId);
  const hb = stableHostSlotHash(hostId, b.accountId);
  if (ha !== hb) return ha < hb ? -1 : 1;
  return a.accountId.localeCompare(b.accountId);
}

export function hasNonQuotaFailureExclusion(
  input: Pick<ScoreAndRankInput, "now" | "excludedAccountIds" | "excludedAccountReasons" | "failureBackoff"> & {
    currentAccountId?: string;
    candidates?: readonly { accountId: string }[];
  },
): boolean {
  const excluded = input.excludedAccountIds ?? [];
  // Explicit failure exclusions: missing/unknown reason stays fail-closed for candidates;
  // anti-bounce exclusion of currentAccountId (explicit origin-prior-account or untagged) and quota drift are non-failures.
  if (excluded.some((id) => {
    const recorded = input.excludedAccountReasons?.[id];
    if (id === input.currentAccountId && recorded === undefined) return false;
    return !isNonFailureExclusionReason(recorded);
  })) return true;
  // Runtime-failure backoff only vetoes third-pool fallback for accounts that are part of THIS round's
  // candidate set. Removed/stale ghost entries outside candidates are ignored (and are GC'd on account removal).
  const backoff = input.failureBackoff ?? {};
  const candidates = input.candidates ?? [];
  return candidates.some((candidate) => {
    if (candidate.accountId === input.currentAccountId) return false;
    const entry = backoff[candidate.accountId];
    return Boolean(entry && entry.until > input.now);
  });
}

function summarizeCandidate(
  cand: StandbySample,
  input: ScoreAndRankInput,
  preferProOnly: boolean,
  kResolver: KResolver,
): CandidateAudit {
  const { accountId, email, source } = cand;
  const base = { accountId, email, source };
  if (source === "skipped" || !cand.quota) {
    return { ...base, eligible: false, reason: cand.skipReason ?? "unavailable" };
  }
  const quota = cand.quota;
  if (quota.forbidden || quota.restricted) return { ...base, eligible: false, reason: "account-restricted" };
  if (preferProOnly && !quota.isPro) return { ...base, eligible: false, reason: "non-pro-tier" };

  const maxAge = source === "cache" ? STANDBY_CACHE_MAX_AGE_MS : ACTIVE_FRESH_MAX_AGE_MS;
  let shortResetAt: number | undefined;
  let weeklyResetAt: number | undefined;
  let weeklyRemaining: number | undefined;
  let shortRemaining: number | undefined;
  let missingShortReset = false;
  let missingWeeklyReset = false;
  let firstExhaustedReason: string | undefined;
  let missingBlockedReset = false;
  const blockedResets: number[] = [];
  for (const groupId of input.requiredGroups) {
    const group = quota.groups.find((g) => g.groupId === groupId);
    if (!group) return { ...base, eligible: false, reason: `missing-group:${groupId}` };
    for (const [winName, reading] of [["5h", group.w5h], ["weekly", group.weekly]] as const) {
      if (!isWindowUsable(reading, input.now, maxAge)) {
        return { ...base, eligible: false, reason: `stale-or-missing:${groupId}:${winName}` };
      }
      if (reading.remaining <= 0) {
        firstExhaustedReason ??= `exhausted:${groupId}:${winName}`;
        if (reading.resetAt && reading.resetAt > input.now) blockedResets.push(reading.resetAt);
        else missingBlockedReset = true;
        continue;
      }
      const futureReset = reading.resetAt && reading.resetAt > input.now ? reading.resetAt : undefined;
      const unstartedFull = futureReset === undefined && reading.remaining >= 1 && reading.resetAt === null;
      if (winName === "5h") {
        shortRemaining = Math.min(shortRemaining ?? 1, reading.remaining);
        if (futureReset !== undefined) shortResetAt = Math.min(shortResetAt ?? Infinity, futureReset);
        else if (!unstartedFull) missingShortReset = true;
      } else {
        weeklyRemaining = Math.min(weeklyRemaining ?? 1, reading.remaining);
        if (futureReset !== undefined) weeklyResetAt = Math.min(weeklyResetAt ?? Infinity, futureReset);
        else if (!unstartedFull) missingWeeklyReset = true;
      }
    }
  }
  if (firstExhaustedReason) {
    return {
      ...base, eligible: false, reason: firstExhaustedReason,
      ...(!missingBlockedReset && blockedResets.length ? { blockedUntil: Math.max(...blockedResets) } : {}),
    };
  }
  const physics = scoreQuotaPhysics(quota, input.requiredGroups, input.now, kResolver);
  let pool: CandidatePool;
  if (physics.sealed) pool = "reserved";
  else if (physics.score > 0) pool = "started";
  else if (physics.R >= RESIDUAL_MIN_R - FLOAT_EPS) pool = "residual";
  else pool = "below-return-line";
  return {
    ...base,
    eligible: true,
    reason: pool === "below-return-line" ? "below-return-line" : "eligible",
    ...(shortRemaining !== undefined ? { shortRemaining } : {}),
    ...(weeklyRemaining !== undefined ? { weeklyRemaining } : {}),
    ...(shortResetAt !== undefined && !missingShortReset ? { shortResetAt } : {}),
    ...(weeklyResetAt !== undefined && !missingWeeklyReset ? { weeklyResetAt } : {}),
    pool,
    physics,
  };
}

function rankPools(
  starterRaw: ScoredCandidate[],
  reservedRaw: ScoredCandidate[],
  residualRaw: ScoredCandidate[],
  hostId: string,
  burning: ReadonlySet<string>,
): { starter: ScoredCandidate[]; reserved: ScoredCandidate[]; residual: ScoredCandidate[]; bandSize: number; band: ScoredCandidate[]; topScore: ScoredCandidate | undefined } {
  const byScore = [...starterRaw].sort((a, b) => (b.physics.score - a.physics.score) || hashOrder(a, b, hostId));
  let starter: ScoredCandidate[] = byScore;
  let band: ScoredCandidate[] = [];
  const topScore = byScore[0];
  if (topScore) {
    band = byScore.filter((c) => (topScore.physics.score - c.physics.score) < TOP_BAND_GAP_RATIO * topScore.physics.score - 1e-15);
    if (band.length >= 2) {
      const bandIds = new Set(band.map((c) => c.accountId));
      const nonBurningBand = band.filter((c) => !burning.has(c.accountId));
      const preferred = nonBurningBand.length ? nonBurningBand : band;
      const preferredIds = new Set(preferred.map((c) => c.accountId));
      const otherBand = band.filter((c) => !preferredIds.has(c.accountId));
      const rest = byScore.filter((c) => !bandIds.has(c.accountId));
      starter = [
        ...[...preferred].sort((a, b) => hashOrder(a, b, hostId)),
        ...[...otherBand].sort((a, b) => hashOrder(a, b, hostId)),
        ...rest,
      ];
    } else {
      band = [];
    }
  }
  const reserved = [...reservedRaw].sort((a, b) => (b.physics.score - a.physics.score) || hashOrder(a, b, hostId));
  const residual = [...residualRaw].sort((a, b) => (b.physics.R - a.physics.R) || (b.physics.score - a.physics.score) || hashOrder(a, b, hostId));
  return { starter, reserved, residual, bandSize: band.length, band, topScore };
}

function chooseRankingReason(
  targetPool: ScoredCandidate["pool"],
  target: ScoredCandidate,
  mode: ElectionMode,
  meta: { bandSize: number; band: ScoredCandidate[]; topScore: ScoredCandidate | undefined },
  burning: ReadonlySet<string>,
): { reasonCode: string; reasonText: string; previewText: string } {
  if (targetPool === "reserved") {
    return {
      reasonCode: "unopened-full-reserve",
      reasonText: "已启动的备用账号暂不可用，启用未开封的满血保鲜账号。",
      previewText: "未开封满血保鲜启用",
    };
  }
  if (targetPool === "residual") {
    return {
      reasonCode: "residual-fallback",
      reasonText: "已跳过不足缓存回本线的残血号，兜底切换至剩余续航仍在回本线以上的备用账号。",
      previewText: "残血兜底 · 回本线以上",
    };
  }
  const physics = target.physics;
  if (physics.groups.some((g) => g.crossed5h)) {
    return {
      reasonCode: "cross-5h-refill",
      reasonText: "优先选择剩余续航可无缝跨过 5 小时刷新、整体更耐跑的账号。",
      previewText: "可无缝跨过 5h 刷新",
    };
  }
  const top = meta.topScore;
  if (meta.bandSize >= 2 && top) {
    if (burning.has(top.accountId) && !burning.has(target.accountId)) {
      return {
        reasonCode: "external-burn-avoided",
        reasonText: "同等续航档内避开近 15 分钟被其他主机消耗的账号，优先选择安静的备用账号。",
        previewText: "避开他机占用 · 稳定错峰",
      };
    }
    if (target.physics.u > top.physics.u + 0.05) {
      return {
        reasonCode: "same-urgency-higher-weekly-pressure",
        reasonText: "同为相近续航档，优先选择每周重置更近、周清理压力更高的账号。",
        previewText: "同紧迫档 · 周清理压力更高",
      };
    }
    return {
      reasonCode: "stable-host-slot-stagger",
      reasonText: "同等续航档内按本机稳定槽位错峰，避免多台主机同时争用同一个账号。",
      previewText: "同档续航 · 稳定主机错峰",
    };
  }
  if (physics.R_eff >= 1 - 1e-9) {
    return {
      reasonCode: "earlier-weekly-reset-full-run",
      reasonText: "优先选择周重置更早、可用 5 小时续航更完整的长跑账号。",
      previewText: "更早周重置 · 满血 5h 长跑",
    };
  }
  if (physics.score <= 0) {
    return {
      reasonCode: "cold-idle-reclaim-not-worthwhile",
      reasonText: "当前账号续航仍够用，冷缓存归位暂不值得切换。",
      previewText: "当前续航够用",
    };
  }
  return {
    reasonCode: "higher-continuation-score",
    reasonText: "优先选择综合剩余续航更长、回血更早的备用账号。",
    previewText: "续航更充裕 · 更早回血",
  };
}

export function scoreAndRankAccounts(input: ScoreAndRankInput): ScoreAndRankResult {
  const kResolver = input.kResolver ?? DEFAULT_K_RESOLVER;
  const hostId = input.hostId ?? "local-host";
  const burning = new Set(input.burningAccountIds ?? []);
  const cooling = Boolean(input.cooldown && input.now < input.cooldown.until);
  const preferProOnly = input.preferProOnly ?? Boolean(
    input.currentQuota?.isPro ||
    input.candidates.some((c) => c.source !== "skipped" && !c.unavailability && !c.quota?.forbidden && !c.quota?.restricted && c.quota?.isPro),
  );
  const current = input.currentQuota && !input.currentQuota.forbidden && !input.currentQuota.restricted
    ? scoreQuotaPhysics(input.currentQuota, input.requiredGroups, input.now, kResolver)
    : undefined;

  const excludedSet = new Set(input.excludedAccountIds ?? []);
  const backoff = input.failureBackoff ?? {};
  const audits: CandidateAudit[] = input.candidates.map((cand) => {
    const base = { accountId: cand.accountId, email: cand.email, source: cand.source };
    if (cand.accountId === input.currentAccountId) return { ...base, eligible: false, reason: "current-account" };
    if (excludedSet.has(cand.accountId)) return { ...base, eligible: false, reason: "excluded-target-failed" };
    if (cooling && input.cooldown!.departedAccountIds.includes(cand.accountId)) {
      return { ...base, eligible: false, reason: "departed-in-cooldown" };
    }
    if (cand.unavailability) return { ...base, source: "skipped", eligible: false, reason: cand.unavailability.kind };
    if (backoff[cand.accountId] && backoff[cand.accountId]!.until > input.now) {
      return { ...base, eligible: false, reason: "runtime-failure-backoff" };
    }
    return summarizeCandidate(cand, input, preferProOnly, kResolver);
  });

  const scored = audits.filter((a): a is ScoredCandidate => Boolean(a.eligible && a.physics && (a.pool === "started" || a.pool === "reserved" || a.pool === "residual")));
  const starterRaw = scored.filter((a) => a.pool === "started");
  const reservedRaw = scored.filter((a) => a.pool === "reserved");
  const residualRaw = scored.filter((a) => a.pool === "residual");
  const meta = rankPools(starterRaw, reservedRaw, residualRaw, hostId, burning);
  const nonQuotaFailureExclusion = hasNonQuotaFailureExclusion(input);

  let ordered: ScoredCandidate[];
  let targetPool: ScoredCandidate["pool"] | undefined;
  switch (input.mode) {
    case "cold-idle-reclaim": {
      const curScore = current?.score ?? 0;
      const qualifies = current && !current.sealed
        ? meta.starter.filter((c) => c.physics.score >= COLD_RECLAIM_HYSTERESIS_RATIO * curScore - 1e-15)
        : [];
      ordered = qualifies;
      targetPool = ordered.length ? "started" : undefined;
      break;
    }
    case "idle-soft":
      ordered = [...meta.starter, ...meta.reserved];
      targetPool = meta.starter.length ? "started" : meta.reserved.length ? "reserved" : undefined;
      break;
    case "hard":
    case "preview":
    default:
      ordered = [
        ...meta.starter,
        ...meta.reserved,
        ...(nonQuotaFailureExclusion ? [] : meta.residual),
      ];
      targetPool = meta.starter.length ? "started" : meta.reserved.length ? "reserved" : (!nonQuotaFailureExclusion && meta.residual.length ? "residual" : undefined);
      break;
  }
  const target = targetPool ? ordered[0] : undefined;
  const standby = target ? ordered.find((c) => c.accountId !== target.accountId && c.accountId !== input.currentAccountId) : undefined;
  if (target && targetPool) {
    const reason = chooseRankingReason(targetPool, target, input.mode, { bandSize: meta.bandSize, band: meta.band, topScore: meta.topScore }, burning);
    return {
      mode: input.mode, ...(current ? { current } : {}), audits,
      starter: meta.starter, reserved: meta.reserved, residual: meta.residual,
      ordered, target, ...(standby ? { standby } : {}),
      ...reason, bandSize: meta.bandSize, nonQuotaFailureExclusion,
    };
  }
  if (input.mode === "cold-idle-reclaim") {
    return {
      mode: input.mode, ...(current ? { current } : {}), audits,
      starter: meta.starter, reserved: meta.reserved, residual: meta.residual,
      ordered: [], reasonCode: "cold-idle-reclaim-not-worthwhile",
      reasonText: "当前账号续航仍够用，冷缓存归位暂不值得切换。",
      previewText: "当前续航够用", bandSize: meta.bandSize, nonQuotaFailureExclusion,
    };
  }
  return {
    mode: input.mode, ...(current ? { current } : {}), audits,
    starter: meta.starter, reserved: meta.reserved, residual: meta.residual,
    ordered: [], reasonCode: "no-eligible-account",
    reasonText: "暂时没有可用且读数有效的备用账号。",
    previewText: "暂无可用备用账号", bandSize: meta.bandSize, nonQuotaFailureExclusion,
  };
}
