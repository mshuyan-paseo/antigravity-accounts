import {
  ACTIVE_FRESH_MAX_AGE_MS, isWindowUsable, resolveGroupForModel, STANDBY_CACHE_MAX_AGE_MS,
  type CanonicalGroupId, type NormalizedAccountQuota, type StandbySample,
} from "./quota-store.ts";

export const SWITCH_THRESHOLD = 0;
export const LOW_THRESHOLD = 0.10;
export const IDLE_SOFT_SWITCH_5H_THRESHOLD = 0.05;
export const IDLE_SOFT_SWITCH_WEEKLY_THRESHOLD = 0.01;
export const IDLE_SOFT_SWITCH_MIN_CANDIDATE_5H = 0.20;
/**
 * R10 方案 2 健康候选门槛：周剩余必须严格 > 5%（weekly <= 5% 绝不进入健康池，早重置也不能抢赢），
 * 5h 剩余至少 >= 10%（防 5h 残血号借早重置抢赢并触发乒乓切换）。FLOAT_EPS 守卫边界浮点误差。
 */
export const CANDIDATE_MIN_WEEKLY = 0.05;
export const CANDIDATE_MIN_5H = 0.10;
/** R10 方案 2 主力健康号门槛（第一梯队）。 */
export const PRIMARY_MIN_WEEKLY = 0.20;
export const PRIMARY_MIN_5H = 0.15;
/**
 * v0.7.13 残血兜底可用门槛：第三梯队候选必须 weekly >= 1% 且 5h >= 1%。
 * 低于任一门槛的号一次回合即可能耗尽，切号打断成本高于收益（"无实际收益"），
 * 不得作为兜底目标（2026-12-17 事故：周剩 0.97% 的号被残血兜底选中）。
 */
export const LOW_HEADROOM_MIN_WEEKLY = 0.01;
export const LOW_HEADROOM_MIN_5H = 0.01;
/** R10 方案 2：48 小时临期收尾窗口——健康且有效周重置落在窗口内的号进入第一梯队优先消耗。 */
export const EXPIRING_SOON_WINDOW_MS = 48 * 60 * 60_000;
/** 静默预切周剩余准入与健康门槛同源（R10 方案 2 收紧为严格大于）。 */
export const IDLE_SOFT_SWITCH_MIN_CANDIDATE_WEEKLY = CANDIDATE_MIN_WEEKLY;
export const FAST_SWITCH_CACHE_MAX_AGE_MS = 5 * 60_000;
export const QUOTA_TIER_TOLERANCE = 0.02;
/** Full weekly window length: an unstarted 100% account resets at most one full window away. */
export const WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** Weekly-reset tier tolerance: resets within 24h of the earliest count as the same tier. */
export const WEEKLY_RESET_TIER_TOLERANCE_MS = 24 * 60 * 60_000;
const LOW_QUOTA_TIER_RATIO = 0.2;
const MIN_TIER_TOLERANCE = 1e-6;
const FLOAT_EPS = 1e-9;

function tierTolerance(maxRemaining: number): number {
  return Math.max(MIN_TIER_TOLERANCE, Math.min(QUOTA_TIER_TOLERANCE, maxRemaining * LOW_QUOTA_TIER_RATIO));
}

function compareNullableAsc(a?: number, b?: number): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  return a - b;
}

/**
 * Effective weekly reset anchor for tiering (v0.7.0):
 * - a finite reported weeklyResetAt is authoritative;
 * - an unstarted full account (weeklyRemaining >= 100%, no reported reset) cannot reset for
 *   up to one full weekly window, so it anchors at now + WEEKLY_WINDOW_MS;
 * - anything else (partial quota without a reset reading) has no trustworthy anchor.
 */
export function effectiveWeeklyResetAt(
  c: Pick<ElectionCandidateAudit, "weeklyResetAt" | "weeklyRemaining">,
  now: number,
): number | undefined {
  if (typeof c.weeklyResetAt === "number" && Number.isFinite(c.weeklyResetAt)) return c.weeklyResetAt;
  if ((c.weeklyRemaining ?? 0) >= 1 - FLOAT_EPS) return now + WEEKLY_WINDOW_MS;
  return undefined;
}

/**
 * Anchored top-band selection, v0.7.0 priority order (批注 3):
 * 1) weekly reset time tier — resets "明显比其他号早很多" (> 24h earlier than the pool's
 *    earliest effective anchor) win first; anchors within 24h share one tier so accounts
 *    resetting minutes/hours apart never block a full-quota account;
 * 2) weekly remaining highest within that tier (dynamic 2% tolerance, shrinking below 10%);
 * 3) 5h remaining highest within the weekly tier (same tolerance);
 * 4) tie-breaks: earlier weekly reset -> earlier 5h reset -> more weekly remaining ->
 *    more 5h remaining -> least recently used -> accountId.
 */
function pickTopCandidate(
  pool: readonly ElectionCandidateAudit[],
  lastUsedAt: Readonly<Record<string, number>>,
  now: number,
): {
  winner: ElectionCandidateAudit;
  weeklyResetBandCount: number;
  weeklyBandCount: number;
  shortBandCount: number;
} {
  let earliestWeeklyReset = Infinity;
  for (const c of pool) {
    const eff = effectiveWeeklyResetAt(c, now);
    if (eff !== undefined && eff < earliestWeeklyReset) earliestWeeklyReset = eff;
  }
  const weeklyResetBand = Number.isFinite(earliestWeeklyReset)
    ? pool.filter((c) => {
        const eff = effectiveWeeklyResetAt(c, now);
        return eff !== undefined && eff - earliestWeeklyReset <= WEEKLY_RESET_TIER_TOLERANCE_MS + FLOAT_EPS;
      })
    : [...pool];

  let maxWeekly = -Infinity;
  for (const c of weeklyResetBand) {
    const wr = c.weeklyRemaining ?? 0;
    if (wr > maxWeekly) maxWeekly = wr;
  }
  const weeklyTol = tierTolerance(Math.max(0, maxWeekly));
  const weeklyBand = weeklyResetBand.filter((c) => maxWeekly - (c.weeklyRemaining ?? 0) <= weeklyTol + FLOAT_EPS);

  let maxShort = -Infinity;
  for (const c of weeklyBand) {
    const sr = c.shortRemaining ?? 0;
    if (sr > maxShort) maxShort = sr;
  }
  const shortTol = tierTolerance(Math.max(0, maxShort));
  const shortBand = weeklyBand.filter((c) => maxShort - (c.shortRemaining ?? 0) <= shortTol + FLOAT_EPS);

  const tiedOrdered = [...shortBand].sort((a, b) => {
    const wr = compareNullableAsc(a.weeklyResetAt, b.weeklyResetAt);
    if (wr !== 0) return wr;
    const sr = compareNullableAsc(a.shortResetAt, b.shortResetAt);
    if (sr !== 0) return sr;
    const weeklyDiff = (b.weeklyRemaining ?? 0) - (a.weeklyRemaining ?? 0);
    if (weeklyDiff !== 0) return weeklyDiff;
    const shortDiff = (b.shortRemaining ?? 0) - (a.shortRemaining ?? 0);
    if (shortDiff !== 0) return shortDiff;
    const lu = (lastUsedAt[a.accountId] ?? 0) - (lastUsedAt[b.accountId] ?? 0);
    if (lu !== 0) return lu;
    return a.accountId.localeCompare(b.accountId);
  });

  return {
    winner: tiedOrdered[0]!,
    weeklyResetBandCount: weeklyResetBand.length,
    weeklyBandCount: weeklyBand.length,
    shortBandCount: shortBand.length,
  };
}

function rankEligibleCandidates(
  eligible: readonly ElectionCandidateAudit[],
  lastUsedAt: Readonly<Record<string, number>>,
  now: number,
): {
  ordered: ElectionCandidateAudit[];
  reasonCode: string;
  reasonText: string;
  previewText: string;
} {
  const remaining = [...eligible];
  const ordered: ElectionCandidateAudit[] = [];
  let firstWeeklyResetBandCount = 0;
  let firstWeeklyBandCount = 0;
  let firstShortBandCount = 0;

  while (remaining.length > 0) {
    const { winner, weeklyResetBandCount, weeklyBandCount, shortBandCount } = pickTopCandidate(remaining, lastUsedAt, now);
    if (ordered.length === 0) {
      firstWeeklyResetBandCount = weeklyResetBandCount;
      firstWeeklyBandCount = weeklyBandCount;
      firstShortBandCount = shortBandCount;
    }
    ordered.push(winner);
    const idx = remaining.indexOf(winner);
    remaining.splice(idx, 1);
  }

  if (firstWeeklyResetBandCount === 1) {
    return {
      ordered,
      reasonCode: "earliest-weekly-reset",
      reasonText: "优先选择周额度重置时间明显更早的可用账号。",
      previewText: "周重置明显更早",
    };
  }
  if (firstWeeklyBandCount === 1) {
    return {
      ordered,
      reasonCode: "highest-weekly-among-earliest-reset",
      reasonText: "周重置时间同为最早档，优先选择周剩余额度最多的可用账号。",
      previewText: "周重置同档，周剩余最多",
    };
  }
  if (firstShortBandCount === 1) {
    return {
      ordered,
      reasonCode: "highest-5h-among-max-weekly",
      reasonText: "周重置与周剩余额度均同为最高档，优先选择 5 小时剩余额度最多的可用账号。",
      previewText: "周档相同，5h 剩余最多",
    };
  }
  return {
    ordered,
    reasonCode: "weekly-reset-and-quota-tiebreak",
    reasonText: "周重置、周剩余与 5 小时剩余均同档，按更早重置与最久未用选出可用账号。",
    previewText: "周重置与额度均同档",
  };
}

/**
 * R10 方案 2 健康候选判定：weekly 严格 > CANDIDATE_MIN_WEEKLY 且 5h >= CANDIDATE_MIN_5H。
 * weekly <= 5% 或 5h < 10% 的 eligible 号一律归入第三梯队残血兜底池。
 */
function isHealthyCandidate(c: ElectionCandidateAudit): boolean {
  return (c.weeklyRemaining ?? 0) > CANDIDATE_MIN_WEEKLY + FLOAT_EPS &&
    (c.shortRemaining ?? 0) >= CANDIDATE_MIN_5H - FLOAT_EPS;
}

/** 第一梯队主力健康号：weekly >= 20% 且 5h >= 15%。 */
function isPrimaryCandidate(c: ElectionCandidateAudit): boolean {
  return (c.weeklyRemaining ?? 0) >= PRIMARY_MIN_WEEKLY - FLOAT_EPS &&
    (c.shortRemaining ?? 0) >= PRIMARY_MIN_5H - FLOAT_EPS;
}

/** 第一梯队 48h 临期收尾号：健康且有效周重置锚点落在 48h 窗口内（含边界）。 */
function isExpiringSoonCandidate(c: ElectionCandidateAudit, now: number): boolean {
  if (!isHealthyCandidate(c)) return false;
  const effReset = effectiveWeeklyResetAt(c, now);
  return effReset !== undefined && effReset - now <= EXPIRING_SOON_WINDOW_MS + FLOAT_EPS;
}

/**
 * R10 方案 2 第三梯队残血兜底排序：按剩余瓶颈能力降序选最能多跑几轮的号，不再走早重置抢位。
 * 键序：min(weekly, 5h) 降序 → weekly 降序 → 5h 降序 → 更早有效周重置 → 更早 5h 重置 →
 * 最久未用 → accountId。
 */
function rankLowHeadroomCandidates(
  pool: readonly ElectionCandidateAudit[],
  lastUsedAt: Readonly<Record<string, number>>,
  now: number,
): ElectionCandidateAudit[] {
  return [...pool].sort((a, b) => {
    const bottleneckA = Math.min(a.weeklyRemaining ?? 0, a.shortRemaining ?? 0);
    const bottleneckB = Math.min(b.weeklyRemaining ?? 0, b.shortRemaining ?? 0);
    if (bottleneckA !== bottleneckB) return bottleneckB - bottleneckA;
    const weeklyDiff = (b.weeklyRemaining ?? 0) - (a.weeklyRemaining ?? 0);
    if (weeklyDiff !== 0) return weeklyDiff;
    const shortDiff = (b.shortRemaining ?? 0) - (a.shortRemaining ?? 0);
    if (shortDiff !== 0) return shortDiff;
    const wr = compareNullableAsc(effectiveWeeklyResetAt(a, now), effectiveWeeklyResetAt(b, now));
    if (wr !== 0) return wr;
    const sr = compareNullableAsc(a.shortResetAt, b.shortResetAt);
    if (sr !== 0) return sr;
    const lu = (lastUsedAt[a.accountId] ?? 0) - (lastUsedAt[b.accountId] ?? 0);
    if (lu !== 0) return lu;
    return a.accountId.localeCompare(b.accountId);
  });
}

/** v0.7.13: 残血兜底可用门槛（双窗口均须达标）。 */
function isUsableLowHeadroom(c: ElectionCandidateAudit): boolean {
  return (c.weeklyRemaining ?? 0) >= LOW_HEADROOM_MIN_WEEKLY - FLOAT_EPS &&
    (c.shortRemaining ?? 0) >= LOW_HEADROOM_MIN_5H - FLOAT_EPS;
}

/**
 * v0.7.13: 非额度原因的切号失败排除绝不允许解锁第三梯队残血兜底。
 * 排除原因中只有 "target-not-fresh"（切号前额度已变化/不可用）属于额度原因；
 * 缺失原因按失败排除处理（fail-closed）。健康号因运行时/会话故障被排除时，
 * 问题不在额度稀缺，切到残血号无助于恢复，只会烧掉最后的备用容量。
 */
function hasNonQuotaFailureExclusion(input: ElectionInput): boolean {
  const excluded = input.excludedAccountIds ?? [];
  if (!excluded.length) return false;
  return excluded.some((id) => (input.excludedAccountReasons?.[id] ?? "unknown") !== "target-not-fresh");
}

interface TieredCandidateRanking {
  ordered: ElectionCandidateAudit[];
  reasonCode: string;
  reasonText: string;
  previewText: string;
}

/**
 * R10 方案 2 唯一权威梯队划分与排序核心：electAccount 硬切、electAccount 软切与
 * previewStandbyCandidate 三者共同调用，确保面板预览与实际切号 100% 一致。
 * - 第一梯队：主力健康号（weekly >= 20% 且 5h >= 15%）∪ 48h 临期收尾健康号；
 *   池内严格按锚定核心顺序：24h 周重置档 → 周剩余档 → 5h 档 → tie-breaks。
 * - 第二梯队：其余健康号（weekly > 5% 且 5h >= 10%），同核心顺序；仅当第一梯队为空时启用，
 *   避免远期才重置的小尾料抢在主力号前频繁打断会话。
 * - 第三梯队：eligible 残血号（0 < weekly <= 5% 或 0 < 5h < 10%），按剩余瓶颈能力降序；
 *   仅当 allowLowHeadroomFallback（硬切 pressure === "exhausted" 与对应预览）且前两梯队均空时启用。
 *   静默预切（idle-soft）永不切入第三梯队。
 * - v0.7.13 兜底约束：第三梯队候选还须满足可用门槛（weekly >= 1% 且 5h >= 1%），
 *   且瓶颈剩余 min(weekly, 5h) 严格大于当前账号瓶颈剩余（硬切/兜底选举的当前账号
 *   按定义已耗尽，瓶颈为 0；预览以硬切时刻为锚，同样传 0）。调用方另以
 *   hasNonQuotaFailureExclusion 否决非额度失败排除场景下的第三梯队。
 */
function rankTieredCandidates(
  eligible: readonly ElectionCandidateAudit[],
  lastUsedAt: Readonly<Record<string, number>>,
  now: number,
  allowLowHeadroomFallback: boolean,
  currentBottleneckRemaining: number,
): TieredCandidateRanking | undefined {
  const tier1: ElectionCandidateAudit[] = [];
  const tier2: ElectionCandidateAudit[] = [];
  const tier3: ElectionCandidateAudit[] = [];
  for (const c of eligible) {
    if (isPrimaryCandidate(c) || isExpiringSoonCandidate(c, now)) tier1.push(c);
    else if (isHealthyCandidate(c)) tier2.push(c);
    else if (allowLowHeadroomFallback && isUsableLowHeadroom(c) &&
        Math.min(c.weeklyRemaining ?? 0, c.shortRemaining ?? 0) > currentBottleneckRemaining + FLOAT_EPS) {
      tier3.push(c);
    }
  }
  const ranked1 = tier1.length ? rankEligibleCandidates(tier1, lastUsedAt, now) : undefined;
  const ranked2 = tier2.length ? rankEligibleCandidates(tier2, lastUsedAt, now) : undefined;
  const ranked3 = allowLowHeadroomFallback && tier3.length ? rankLowHeadroomCandidates(tier3, lastUsedAt, now) : undefined;
  const ordered = [...(ranked1?.ordered ?? []), ...(ranked2?.ordered ?? []), ...(ranked3 ?? [])];
  if (!ordered.length) return undefined;
  const winnerRanking = ranked1 ?? ranked2;
  if (winnerRanking) {
    return {
      ordered,
      reasonCode: winnerRanking.reasonCode,
      reasonText: winnerRanking.reasonText,
      previewText: winnerRanking.previewText,
    };
  }
  return {
    ordered,
    reasonCode: "low-headroom-fallback",
    reasonText: "健康备用号均不足，兜底切换至剩余额度最多的备用账号。",
    previewText: "残血兜底（无 >5% 健康号）",
  };
}

/**
 * 静默预切候选余量唯一权威（R10 方案 2）：5h >= 20% 且 weekly 严格 > 5%。
 * 选举软切过滤与切号前目标活体核验共用，杜绝两处口径漂移。
 */
export function hasSoftSwitchCandidateHeadroom(
  shortRemaining: number | undefined,
  weeklyRemaining: number | undefined,
): boolean {
  return (shortRemaining ?? 0) >= IDLE_SOFT_SWITCH_MIN_CANDIDATE_5H - FLOAT_EPS &&
    (weeklyRemaining ?? 0) > IDLE_SOFT_SWITCH_MIN_CANDIDATE_WEEKLY + FLOAT_EPS;
}

export interface ElectionCandidateAudit {
  accountId: string;
  email: string;
  source: "live" | "cache" | "skipped";
  eligible: boolean;
  reason: string;
  shortResetAt?: number;
  weeklyResetAt?: number;
  weeklyRemaining?: number;
  shortRemaining?: number;
}

export interface ElectionInput {
  now: number;
  currentAccountId: string;
  currentQuota: NormalizedAccountQuota | undefined;
  requiredModelIds: readonly string[];
  /**
   * Canonical quota groups required directly, bypassing model-id resolution. Callers that already
   * know the groups (e.g. a switch transaction carrying requiredGroups) pass them here instead of
   * fabricating representative model ids from a hardcoded catalog.
   */
  requiredGroupIds?: readonly CanonicalGroupId[];
  candidates: readonly StandbySample[];
  cooldown: { until: number; departedAccountIds: readonly string[] };
  lastUsedAt: Readonly<Record<string, number>>;
  excludedAccountIds?: readonly string[];
  /**
   * v0.7.13: reasonCode per excluded account (from the switch transaction). Only
   * quota-driven exclusions ("target-not-fresh") may leave the tier-3 residual pool
   * enabled; any non-quota switch-failure exclusion disables it for this election.
   */
  excludedAccountReasons?: Readonly<Record<string, string>>;
  forceZeroSwitch?: boolean;
  idleSoftSwitchEligible?: boolean;
}

export interface ElectionDecision {
  action: "keep" | "switch" | "wait";
  switchMode?: "hard" | "idle-soft";
  pressure: "ok" | "low" | "exhausted";
  confirmedZero: boolean;
  requiredGroups: CanonicalGroupId[];
  targetAccountId?: string;
  standbyAccountId?: string;
  reasonCode: string;
  reasonText: string;
  nextRecoveryAt?: number;
  audits: ElectionCandidateAudit[];
}

function summarizeAccount(
  accountId: string,
  email: string,
  source: "live" | "cache" | "skipped",
  skipReason: string | undefined,
  quota: NormalizedAccountQuota | undefined,
  requiredGroups: readonly CanonicalGroupId[],
  now: number,
  maxAgeMs: number,
  preferProOnly: boolean,
): ElectionCandidateAudit & { bottleneckRemaining?: number; blockedUntil?: number } {
  if (source === "skipped" || !quota) {
    return { accountId, email, source, eligible: false, reason: skipReason ?? "unavailable" };
  }
  if (quota.forbidden || quota.restricted) {
    return { accountId, email, source, eligible: false, reason: "account-restricted" };
  }
  if (preferProOnly && !quota.isPro) {
    return { accountId, email, source, eligible: false, reason: "non-pro-tier" };
  }

  let shortResetAt: number | undefined;
  let weeklyResetAt: number | undefined;
  let weeklyRemaining: number | undefined;
  let shortRemaining: number | undefined;
  let bottleneckRemaining = 1;
  let missingShortReset = false;
  let missingWeeklyReset = false;
  let firstExhaustedReason: string | undefined;
  let missingBlockedReset = false;
  const blockedResets: number[] = [];

  for (const groupId of requiredGroups) {
    const group = quota.groups.find((g) => g.groupId === groupId);
    if (!group) return { accountId, email, source, eligible: false, reason: `missing-group:${groupId}` };

    for (const [winName, reading] of [["5h", group.w5h], ["weekly", group.weekly]] as const) {
      if (!isWindowUsable(reading, now, maxAgeMs)) {
        return { accountId, email, source, eligible: false, reason: `stale-or-missing:${groupId}:${winName}` };
      }
      if (reading.remaining <= 0) {
        firstExhaustedReason ??= `exhausted:${groupId}:${winName}`;
        if (reading.resetAt && reading.resetAt > now) blockedResets.push(reading.resetAt);
        else missingBlockedReset = true;
        continue;
      }
      bottleneckRemaining = Math.min(bottleneckRemaining, reading.remaining);
      const futureReset = reading.resetAt && reading.resetAt > now ? reading.resetAt : undefined;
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
      accountId,
      email,
      source,
      eligible: false,
      reason: firstExhaustedReason,
      ...(!missingBlockedReset && blockedResets.length ? { blockedUntil: Math.max(...blockedResets) } : {}),
    };
  }

  return {
    accountId,
    email,
    source,
    eligible: true,
    reason: "eligible",
    bottleneckRemaining,
    ...(shortRemaining !== undefined ? { shortRemaining } : {}),
    ...(weeklyRemaining !== undefined ? { weeklyRemaining } : {}),
    ...(shortResetAt !== undefined && !missingShortReset ? { shortResetAt } : {}),
    ...(weeklyResetAt !== undefined && !missingWeeklyReset ? { weeklyResetAt } : {}),
  };
}

/**
 * Pure deterministic quota election (R10 方案 2 tiered selection, v0.7.0 anchored core order
 * preserved inside each healthy tier):
 * - tier 1: primary healthy accounts (weekly >= 20%, 5h >= 15%) ∪ healthy accounts expiring
 *   within 48h; tier 2: remaining healthy accounts (weekly > 5%, 5h >= 10%); tier 3: residual
 *   fallback (eligible but weekly <= 5% or 5h < 10%), hard switch / preview only.
 * - inside tiers 1/2 the anchored core order applies: 24h weekly-reset band -> weekly remaining
 *   band (dynamic 2% tolerance, shrinking below 10%) -> 5h band -> tie-breaks (earlier weekly
 *   reset -> earlier 5h reset -> more weekly/5h remaining -> least recently used -> accountId).
 * - idle-soft additionally requires 5h >= 20% and weekly strictly > 5%, and never enters tier 3.
 */
export function electAccount(input: ElectionInput): ElectionDecision {
  const { now, currentAccountId, currentQuota, requiredModelIds, candidates, cooldown, lastUsedAt } = input;
  if (!currentQuota || currentQuota.forbidden || currentQuota.restricted) {
    return {
      action: "wait",
      pressure: "ok",
      confirmedZero: false,
      requiredGroups: [],
      reasonCode: "current-state-unverified",
      reasonText: "当前账号额度尚未核实。",
      audits: [],
    };
  }

  const groupSet = new Set<CanonicalGroupId>();
  if (input.requiredGroupIds?.length) {
    for (const groupId of input.requiredGroupIds) groupSet.add(groupId);
  } else {
    for (const modelId of requiredModelIds) {
      const resolved = resolveGroupForModel(modelId, currentQuota.groups);
      if (resolved) groupSet.add(resolved);
    }
    if (!groupSet.size && currentQuota.groups.length) {
      // Fallback to monitoring all active groups if model name is unknown.
      for (const g of currentQuota.groups) groupSet.add(g.groupId);
    }
  }
  const requiredGroups = [...groupSet];
  if (!requiredGroups.length) {
    return {
      action: "wait", pressure: "ok", confirmedZero: false, requiredGroups: [],
      reasonCode: "no-demand", reasonText: "无法识别当前会话所需额度组。", audits: [],
    };
  }

  let min5hRemaining = 1;
  let minWeeklyRemaining = 1;
  let confirmedZero = Boolean(input.forceZeroSwitch);
  const currentResets: number[] = [];
  let currentMissingBlockedReset = false;

  for (const groupId of requiredGroups) {
    const grp = currentQuota.groups.find((g) => g.groupId === groupId);
    if (!grp) {
      return {
        action: "wait", pressure: "ok", confirmedZero: false, requiredGroups,
        reasonCode: "current-state-unverified", reasonText: `当前账号缺少 ${groupId} 额度分组读数。`, audits: [],
      };
    }
    for (const [winName, reading] of [["5h", grp.w5h], ["weekly", grp.weekly]] as const) {
      if (!isWindowUsable(reading, now, ACTIVE_FRESH_MAX_AGE_MS)) {
        return {
          action: "wait", pressure: "ok", confirmedZero: false, requiredGroups,
          reasonCode: "current-state-unverified", reasonText: "当前账号额度读数已过期，等待新读数。", audits: [],
        };
      }
      if (winName === "5h") min5hRemaining = Math.min(min5hRemaining, reading.remaining);
      else minWeeklyRemaining = Math.min(minWeeklyRemaining, reading.remaining);
      if (reading.remaining <= 0) {
        confirmedZero = true;
        if (reading.resetAt && reading.resetAt > now) currentResets.push(reading.resetAt);
        else currentMissingBlockedReset = true;
      }
    }
  }

  const minRemaining = Math.min(min5hRemaining, minWeeklyRemaining);
  const inSoftZone =
    min5hRemaining <= IDLE_SOFT_SWITCH_5H_THRESHOLD ||
    minWeeklyRemaining <= IDLE_SOFT_SWITCH_WEEKLY_THRESHOLD;

  const pressure: ElectionDecision["pressure"] =
    confirmedZero || minRemaining <= SWITCH_THRESHOLD ? "exhausted" : minRemaining <= LOW_THRESHOLD ? "low" : "ok";

  if (pressure === "ok") {
    return {
      action: "keep", pressure, confirmedZero: false, requiredGroups,
      reasonCode: "current-is-healthy", reasonText: "当前账号额度充足，继续使用。", audits: [],
    };
  }

  const cooling = now < cooldown.until;
  if (cooling && !confirmedZero) {
    return {
      action: "wait", pressure, confirmedZero: false, requiredGroups,
      reasonCode: "cooldown", reasonText: "近期已切换账号，冷却期内等待下一次评估。",
      nextRecoveryAt: cooldown.until, audits: [],
    };
  }

  const preferProOnly = currentQuota.isPro || candidates.some((c) => c.source !== "skipped" && !c.unavailability && !c.quota?.forbidden && !c.quota?.restricted && c.quota?.isPro);
  const audits = candidates.map((cand) => {
    if (cand.accountId === currentAccountId) {
      return { accountId: cand.accountId, email: cand.email, source: cand.source, eligible: false, reason: "current-account" };
    }
    if (input.excludedAccountIds?.includes(cand.accountId)) {
      return { accountId: cand.accountId, email: cand.email, source: cand.source, eligible: false, reason: "excluded-target-failed" };
    }
    if (cooling && confirmedZero && cooldown.departedAccountIds.includes(cand.accountId)) {
      return { accountId: cand.accountId, email: cand.email, source: cand.source, eligible: false, reason: "departed-in-cooldown" };
    }
    if (cand.unavailability) return { accountId: cand.accountId, email: cand.email, source: "skipped" as const, eligible: false, reason: cand.unavailability.kind };
    const maxAge = cand.source === "cache" ? STANDBY_CACHE_MAX_AGE_MS : ACTIVE_FRESH_MAX_AGE_MS;
    return summarizeAccount(cand.accountId, cand.email, cand.source, cand.skipReason, cand.quota, requiredGroups, now, maxAge, preferProOnly);
  });

  if (pressure === "low") {
    if (!input.idleSoftSwitchEligible || !inSoftZone) {
      return {
        action: "keep",
        pressure,
        confirmedZero: false,
        requiredGroups,
        reasonCode: "prefetch-only",
        reasonText: inSoftZone
          ? "当前额度偏低，待运行中的回合结束后将静默切换，若中途耗尽将立即切换。"
          : "当前额度偏低，已预热备用账号；将在会话空闲且 5h ≤ 5% 时静默预切，或耗尽（0%）时立即切换。",
        audits,
      };
    }

    // R10 方案 2：软切准入收紧为 5h >= 20% 且 weekly 严格 > 5%（共享唯一权威谓词）；
    // 排序走统一梯队核心且永不启用第三梯队残血兜底（allowLowHeadroomFallback = false）。
    const softEligible = audits.filter((a) => a.eligible && hasSoftSwitchCandidateHeadroom(a.shortRemaining, a.weeklyRemaining));
    const softRanked = rankTieredCandidates(softEligible, lastUsedAt, now, false, 0);
    if (!softRanked) {
      return {
        action: "keep",
        pressure,
        confirmedZero: false,
        requiredGroups,
        reasonCode: "soft-switch-no-headroom",
        reasonText: "当前额度偏低，暂无更充裕的备用账号，将继续使用至额度耗尽。",
        audits,
      };
    }

    const { ordered } = softRanked;
    const target = ordered[0]!;
    const standby = ordered.find((a) => a.accountId !== target.accountId && a.accountId !== currentAccountId);
    return {
      action: "switch",
      switchMode: "idle-soft",
      pressure,
      confirmedZero: false,
      requiredGroups,
      targetAccountId: target.accountId,
      ...(standby ? { standbyAccountId: standby.accountId } : {}),
      reasonCode: "idle-soft-switch",
      reasonText: "所有会话均空闲且当前额度较低，提前静默切换至更充裕的备用账号。",
      audits,
    };
  }

  const eligible = audits.filter((a): a is ElectionCandidateAudit & { bottleneckRemaining?: number } => a.eligible);
  const waitNoEligible = (): ElectionDecision => {
    const currentBlockedUntil = !currentMissingBlockedReset && currentResets.length
      ? Math.max(...currentResets)
      : undefined;
    const resets = [
      ...(currentBlockedUntil !== undefined ? [currentBlockedUntil] : []),
      ...audits.flatMap((a) => ("blockedUntil" in a && typeof a.blockedUntil === "number" ? [a.blockedUntil] : [])),
    ];
    return {
      action: "wait", pressure, confirmedZero, requiredGroups,
      reasonCode: "no-eligible-account",
      reasonText: "暂时没有可用且读数有效的备用账号。",
      ...(resets.length ? { nextRecoveryAt: Math.min(...resets) } : {}),
      audits,
    };
  };
  if (!eligible.length) return waitNoEligible();

  // R10 方案 2 硬切（pressure === "exhausted"）：第一梯队 → 第二梯队 → 均空时第三梯队残血兜底。
  // v0.7.13：非额度失败排除否决第三梯队；兜底目标须过可用门槛且不劣于当前账号瓶颈。
  // 硬切路径当前账号必已耗尽（minRemaining === 0），无降级约束在此恒成立，门槛是实际守卫。
  const ranked = rankTieredCandidates(eligible, lastUsedAt, now, !hasNonQuotaFailureExclusion(input), minRemaining);
  if (!ranked) return waitNoEligible();
  const { ordered, reasonCode, reasonText } = ranked;

  const target = ordered[0]!;
  const standby = ordered.find((a) => a.accountId !== target.accountId && a.accountId !== currentAccountId);
  return {
    action: "switch",
    switchMode: "hard",
    pressure,
    confirmedZero,
    requiredGroups,
    targetAccountId: target.accountId,
    ...(standby ? { standbyAccountId: standby.accountId } : {}),
    reasonCode,
    reasonText,
    audits,
  };
}

/**
 * Checks whether the chosen target has fresh, non-reset-crossed cached readings so switch execution
 * can skip blocking full-pool sampling and verify only the single chosen target.
 */
export function canUseFastPathSwitch(
  decision: ElectionDecision,
  candidates: readonly StandbySample[],
  now: number,
  maxAgeMs = FAST_SWITCH_CACHE_MAX_AGE_MS,
): boolean {
  if (decision.action !== "switch" || !decision.targetAccountId || !decision.requiredGroups.length) {
    return false;
  }
  const candidate = candidates.find((c) => c.accountId === decision.targetAccountId);
  const quota = candidate?.quota;
  if (!candidate || candidate.source === "skipped" || candidate.unavailability || !quota || quota.forbidden || quota.restricted) {
    return false;
  }
  if (quota.fetchedAt > now + 5_000 || now - quota.fetchedAt > maxAgeMs) {
    return false;
  }
  return decision.requiredGroups.every((groupId) => {
    const grp = quota.groups.find((g) => g.groupId === groupId);
    return Boolean(
      grp &&
      isWindowUsable(grp.w5h, now, maxAgeMs) &&
      grp.w5h.remaining > 0 &&
      isWindowUsable(grp.weekly, now, maxAgeMs) &&
      grp.weekly.remaining > 0,
    );
  });
}

/**
 * Computes the next standby candidate purely from existing quota readings (zero network calls)
 * so the dashboard can preview the next automatic switch target at all times.
 * R10 方案 2：与硬切共用同一梯队核心（第一梯队 → 第二梯队 → 均空时第三梯队兜底），
 * 绝不出现“面板预告 A、实际硬切却选 B”。
 */
export function previewStandbyCandidate(input: {
  now: number;
  currentAccountId: string;
  currentQuota: NormalizedAccountQuota | undefined;
  requiredModelIds: readonly string[];
  candidates: readonly StandbySample[];
  cooldown: { until: number; departedAccountIds: readonly string[] };
  lastUsedAt: Readonly<Record<string, number>>;
}): { accountId: string; reasonCode: string; reasonText: string } | undefined {
  const { now, currentAccountId, currentQuota, requiredModelIds, candidates, cooldown, lastUsedAt } = input;
  if (!candidates.length) return undefined;

  const availableGroups = currentQuota?.groups ?? candidates.find((c) => c.quota?.groups.length)?.quota?.groups ?? [];
  const groupSet = new Set<CanonicalGroupId>();
  for (const modelId of requiredModelIds) {
    const resolved = resolveGroupForModel(modelId, availableGroups);
    if (resolved) groupSet.add(resolved);
  }
  if (!groupSet.size && availableGroups.length) {
    for (const g of availableGroups) groupSet.add(g.groupId);
  }
  const requiredGroups: CanonicalGroupId[] = groupSet.size ? [...groupSet] : ["gemini"];

  const cooling = now < cooldown.until;
  const preferProOnly = Boolean(currentQuota?.isPro || candidates.some((c) => c.source !== "skipped" && !c.unavailability && !c.quota?.forbidden && !c.quota?.restricted && c.quota?.isPro));
  const audits = candidates
    .filter((c) => c.accountId !== currentAccountId)
    .map((cand) => {
      if (cooling && cooldown.departedAccountIds.includes(cand.accountId)) {
        return { accountId: cand.accountId, email: cand.email, source: cand.source, eligible: false, reason: "departed-in-cooldown" };
      }
      if (cand.unavailability) return { accountId: cand.accountId, email: cand.email, source: "skipped" as const, eligible: false, reason: cand.unavailability.kind };
      const maxAge = cand.source === "cache" ? STANDBY_CACHE_MAX_AGE_MS : ACTIVE_FRESH_MAX_AGE_MS;
      return summarizeAccount(cand.accountId, cand.email, cand.source, cand.skipReason, cand.quota, requiredGroups, now, maxAge, preferProOnly);
    });

  const eligible = audits.filter((a): a is ElectionCandidateAudit & { bottleneckRemaining?: number } => a.eligible);
  if (!eligible.length) return undefined;

  // 预览以硬切时刻为锚（当前账号视为已耗尽，瓶颈 0），与实际硬切选举 100% 一致；
  // 预览不携带事务排除列表。v0.7.13 可用门槛同样生效。
  const ranked = rankTieredCandidates(eligible, lastUsedAt, now, true, 0);
  if (!ranked) return undefined;
  return { accountId: ranked.ordered[0]!.accountId, reasonCode: ranked.reasonCode, reasonText: ranked.previewText };
}
