import {
  ACTIVE_FRESH_MAX_AGE_MS, isWindowUsable, resolveGroupForModel, STANDBY_CACHE_MAX_AGE_MS,
  type CanonicalGroupId, type NormalizedAccountQuota, type StandbySample,
} from "./quota-store.ts";

export const SWITCH_THRESHOLD = 0;
export const LOW_THRESHOLD = 0.10;
export const IDLE_SOFT_SWITCH_5H_THRESHOLD = 0.05;
export const IDLE_SOFT_SWITCH_WEEKLY_THRESHOLD = 0.01;
export const IDLE_SOFT_SWITCH_MIN_CANDIDATE_5H = 0.20;
export const IDLE_SOFT_SWITCH_MIN_CANDIDATE_WEEKLY = 0.05;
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
 * Pure deterministic quota election (anchored top-band selection, v0.7.0 批注 3 order):
 * 1) weekly reset time tier — a reset >24h earlier than the pool's earliest effective anchor
 *    wins outright; unstarted full accounts anchor at now + 7d (see effectiveWeeklyResetAt);
 * 2) weekly remaining highest within that tier (dynamic 2% tolerance, shrinking below 10%);
 * 3) 5h remaining highest within the weekly tier (same tolerance);
 * 4) tie-breaks: earlier weekly reset -> earlier 5h reset -> more weekly/5h remaining ->
 *    least recently used -> accountId.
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

    const softEligible = audits.filter((a) =>
      a.eligible &&
      (a.shortRemaining ?? 0) >= IDLE_SOFT_SWITCH_MIN_CANDIDATE_5H &&
      (a.weeklyRemaining ?? 0) >= IDLE_SOFT_SWITCH_MIN_CANDIDATE_WEEKLY,
    );
    if (!softEligible.length) {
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

    const { ordered } = rankEligibleCandidates(softEligible, lastUsedAt, now);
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
  if (!eligible.length) {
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
  }

  const { ordered, reasonCode, reasonText } = rankEligibleCandidates(eligible, lastUsedAt, now);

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

  const { ordered, reasonCode, previewText } = rankEligibleCandidates(eligible, lastUsedAt, now);
  return ordered[0] ? { accountId: ordered[0].accountId, reasonCode, reasonText: previewText } : undefined;
}
