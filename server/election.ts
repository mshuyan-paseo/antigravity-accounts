/**
 * 自动切号/选号入口（R198 v5）：
 * - 唯一计算与排序真相全部在 server/election-scoring.ts 的 scoreAndRankAccounts；
 * - 本文件只负责：校验当前账号读数、判定压力/冷却/触发模式、把统一排序结果组装为 ElectionDecision；
 * - previewStandbyCandidate / idle-soft / hard / cold-idle-reclaim 四处入口共用同一纯函数。
 */
import {
  ACTIVE_FRESH_MAX_AGE_MS, isWindowUsable, resolveGroupForModel,
  type CanonicalGroupId, type NormalizedAccountQuota, type StandbySample,
} from "./quota-store.ts";
import {
  DEFAULT_K_RESOLVER, scoreAndRankAccounts, scoreQuotaPhysics,
  type CandidateAudit, type KResolver, type ScoreAndRankResult,
} from "./election-scoring.ts";
import type { ElectionTriggerSource } from "./election-audit.ts";

export const SWITCH_THRESHOLD = 0;
export const LOW_THRESHOLD = 0.10;
export const FAST_SWITCH_CACHE_MAX_AGE_MS = 5 * 60_000;
export const IDLE_SOFT_SWITCH_R_THRESHOLD = 0.05;
const FLOAT_EPS = 1e-12;

export type ElectionSwitchMode = "hard" | "idle-soft" | "cold-idle-reclaim";
export type ElectionCandidateAudit = CandidateAudit;

export interface ElectionInput {
  now: number;
  currentAccountId: string;
  currentQuota: NormalizedAccountQuota | undefined;
  requiredModelIds: readonly string[];
  /** Canonical quota groups required directly, bypassing model-id resolution. */
  requiredGroupIds?: readonly CanonicalGroupId[];
  candidates: readonly StandbySample[];
  cooldown: { until: number; departedAccountIds: readonly string[] };
  lastUsedAt: Readonly<Record<string, number>>;
  excludedAccountIds?: readonly string[];
  excludedAccountReasons?: Readonly<Record<string, string>>;
  forceZeroSwitch?: boolean;
  idleSoftSwitchEligible?: boolean;
  /** R198 v5：冷缓存空闲归位时钟/开关均已满足，允许按 1.5x 滞回静默归位。 */
  coldIdleReclaimEligible?: boolean;
  /** R198 v5：量纲 k_g 解析器（默认 14）。 */
  kResolver?: KResolver;
  /** R198 v5：本机稳定标识（与 accountId 哈希错峰）。 */
  hostId?: string;
  /** R198 v5：近 15 分钟被外部主机消耗的账号。 */
  burningAccountIds?: readonly string[];
  /** R198 v5：非额度连续故障退避表。 */
  failureBackoff?: Readonly<Record<string, { streak?: number; until: number }>>;
  /** 内部/验证用：强制按指定真实模式重排（仍走同一 scoreAndRankAccounts）。 */
  forcedSwitchMode?: ElectionSwitchMode;
}

export interface ElectionDecision {
  action: "keep" | "switch" | "wait";
  switchMode?: ElectionSwitchMode;
  pressure: "ok" | "low" | "exhausted";
  confirmedZero: boolean;
  requiredGroups: CanonicalGroupId[];
  targetAccountId?: string;
  standbyAccountId?: string;
  reasonCode: string;
  reasonText: string;
  nextRecoveryAt?: number;
  audits: ElectionCandidateAudit[];
  /** R198 r1 必修-4: generation epoch captured when a cold-idle decision was produced. */
  coldIdleGeneration?: number;
  /** R198 r1 建议-5: original quota trigger source carried to the final-commit audit. */
  auditTriggerSource?: ElectionTriggerSource;
}

function waitNoEligible(
  ranked: ScoreAndRankResult,
  pressure: ElectionDecision["pressure"],
  confirmedZero: boolean,
  requiredGroups: CanonicalGroupId[],
  currentBlockedResets: readonly number[],
  currentMissingBlockedReset: boolean,
): ElectionDecision {
  const currentBlockedUntil = !currentMissingBlockedReset && currentBlockedResets.length
    ? Math.max(...currentBlockedResets)
    : undefined;
  const resets = [
    ...(currentBlockedUntil !== undefined ? [currentBlockedUntil] : []),
    ...ranked.audits.flatMap((a) => (typeof a.blockedUntil === "number" ? [a.blockedUntil] : [])),
  ];
  return {
    action: "wait", pressure, confirmedZero, requiredGroups,
    reasonCode: "no-eligible-account",
    reasonText: "暂时没有可用且读数有效的备用账号。",
    ...(resets.length ? { nextRecoveryAt: Math.min(...resets) } : {}),
    audits: ranked.audits,
  };
}

export function electAccount(input: ElectionInput): ElectionDecision {
  const { now, currentAccountId, currentQuota, requiredModelIds, candidates, cooldown } = input;
  if (!currentQuota || currentQuota.forbidden || currentQuota.restricted) {
    return {
      action: "wait", pressure: "ok", confirmedZero: false, requiredGroups: [],
      reasonCode: "current-state-unverified", reasonText: "当前账号额度尚未核实。", audits: [],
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

  const kResolver = input.kResolver ?? DEFAULT_K_RESOLVER;
  const currentPhysics = scoreQuotaPhysics(currentQuota, requiredGroups, now, kResolver);
  const minRemaining = Math.min(min5hRemaining, minWeeklyRemaining);
  const pressure: ElectionDecision["pressure"] =
    confirmedZero || minRemaining <= SWITCH_THRESHOLD ? "exhausted" : minRemaining <= LOW_THRESHOLD ? "low" : "ok";
  const cooling = now < cooldown.until;
  if (cooling && !confirmedZero) {
    return {
      action: "wait", pressure, confirmedZero: false, requiredGroups,
      reasonCode: "cooldown", reasonText: "近期已切换账号，冷却期内等待下一次评估。",
      nextRecoveryAt: cooldown.until, audits: [],
    };
  }

  const rankingInput = {
    now,
    currentAccountId,
    currentQuota,
    requiredGroups,
    candidates,
    kResolver,
    ...(input.hostId !== undefined ? { hostId: input.hostId } : {}),
    ...(input.burningAccountIds ? { burningAccountIds: input.burningAccountIds } : {}),
    ...(input.failureBackoff ? { failureBackoff: input.failureBackoff } : {}),
    ...(input.excludedAccountIds ? { excludedAccountIds: input.excludedAccountIds } : {}),
    ...(input.excludedAccountReasons ? { excludedAccountReasons: input.excludedAccountReasons } : {}),
    cooldown,
  };

  let desiredMode: ElectionSwitchMode | undefined = input.forcedSwitchMode;
  if (!desiredMode) {
    if (pressure === "exhausted") desiredMode = "hard";
    else if (pressure === "low") {
      if (input.idleSoftSwitchEligible && currentPhysics.R <= IDLE_SOFT_SWITCH_R_THRESHOLD + FLOAT_EPS) desiredMode = "idle-soft";
      else if (input.coldIdleReclaimEligible) desiredMode = "cold-idle-reclaim";
    } else if (input.coldIdleReclaimEligible) desiredMode = "cold-idle-reclaim";
  }

  if (!desiredMode) {
    if (pressure === "ok") {
      return {
        action: "keep", pressure, confirmedZero: false, requiredGroups,
        reasonCode: "current-is-healthy", reasonText: "当前账号额度充足，继续使用。", audits: [],
      };
    }
    // Low pressure without an idle-soft / cold trigger: keep running, prefetch standby only.
    const auditsRanked = scoreAndRankAccounts({ ...rankingInput, mode: "idle-soft" });
    return {
      action: "keep", pressure, confirmedZero: false, requiredGroups,
      reasonCode: "prefetch-only",
      reasonText: "当前额度偏低，已预热备用账号；将在所有会话空闲且剩余续航降至 5% 及以下时静默预切，或耗尽（0%）时立即切换。",
      audits: auditsRanked.audits,
    };
  }

  if (desiredMode === "idle-soft") {
    const ranked = scoreAndRankAccounts({ ...rankingInput, mode: "idle-soft" });
    if (!ranked.target) {
      return {
        action: "keep", pressure, confirmedZero: false, requiredGroups,
        reasonCode: "soft-switch-no-headroom",
        reasonText: "当前剩余续航已偏低，但暂无更充裕的备用账号，将继续使用至额度耗尽。",
        audits: ranked.audits,
      };
    }
    return {
      action: "switch", switchMode: "idle-soft", pressure, confirmedZero: false, requiredGroups,
      targetAccountId: ranked.target.accountId,
      ...(ranked.standby ? { standbyAccountId: ranked.standby.accountId } : {}),
      reasonCode: "idle-soft-switch",
      reasonText: `所有会话均空闲且当前剩余续航已降至 5% 及以下，提前静默切换至更充裕的备用账号（${ranked.previewText}）。`,
      audits: ranked.audits,
    };
  }

  if (desiredMode === "cold-idle-reclaim") {
    const ranked = scoreAndRankAccounts({ ...rankingInput, mode: "cold-idle-reclaim" });
    if (!ranked.target) {
      return {
        action: "keep", pressure, confirmedZero: false, requiredGroups,
        reasonCode: ranked.reasonCode,
        reasonText: ranked.reasonText,
        audits: ranked.audits,
      };
    }
    return {
      action: "switch", switchMode: "cold-idle-reclaim", pressure, confirmedZero: false, requiredGroups,
      targetAccountId: ranked.target.accountId,
      ...(ranked.standby ? { standbyAccountId: ranked.standby.accountId } : {}),
      reasonCode: "cold-idle-reclaim",
      reasonText: `所有会话已连续空闲 60 分钟以上且无运行中回合，当前账号续航明显不如备用账号，静默归位至更充裕的备用账号（${ranked.previewText}）。`,
      audits: ranked.audits,
    };
  }

  const ranked = scoreAndRankAccounts({ ...rankingInput, mode: "hard" });
  if (!ranked.target) {
    return waitNoEligible(ranked, pressure, confirmedZero, requiredGroups, currentResets, currentMissingBlockedReset);
  }
  return {
    action: "switch", switchMode: "hard", pressure, confirmedZero, requiredGroups,
    targetAccountId: ranked.target.accountId,
    ...(ranked.standby ? { standbyAccountId: ranked.standby.accountId } : {}),
    reasonCode: ranked.reasonCode,
    reasonText: ranked.reasonText,
    audits: ranked.audits,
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
 * R198 v5：与硬切/空闲软切/冷归位共用 scoreAndRankAccounts 唯一真相（预览按硬切三池口径）。
 */
export function previewStandbyCandidate(input: {
  now: number;
  currentAccountId: string;
  currentQuota: NormalizedAccountQuota | undefined;
  requiredModelIds: readonly string[];
  requiredGroupIds?: readonly CanonicalGroupId[];
  candidates: readonly StandbySample[];
  cooldown: { until: number; departedAccountIds: readonly string[] };
  lastUsedAt: Readonly<Record<string, number>>;
  kResolver?: KResolver;
  hostId?: string;
  burningAccountIds?: readonly string[];
  failureBackoff?: Readonly<Record<string, { streak?: number; until: number }>>;
  excludedAccountIds?: readonly string[];
  excludedAccountReasons?: Readonly<Record<string, string>>;
}): { accountId: string; reasonCode: string; reasonText: string } | undefined {
  const { now, currentAccountId, currentQuota, requiredModelIds, candidates, cooldown } = input;
  let requiredGroups: CanonicalGroupId[];
  if (input.requiredGroupIds?.length) {
    requiredGroups = [...input.requiredGroupIds];
  } else {
    const availableGroups = currentQuota?.groups ?? candidates.find((c) => c.quota?.groups.length)?.quota?.groups ?? [];
    const groupSet = new Set<CanonicalGroupId>();
    for (const modelId of requiredModelIds) {
      const resolved = resolveGroupForModel(modelId, availableGroups);
      if (resolved) groupSet.add(resolved);
    }
    if (!groupSet.size && availableGroups.length) {
      for (const g of availableGroups) groupSet.add(g.groupId);
    }
    requiredGroups = groupSet.size ? [...groupSet] : ["gemini"];
  }
  const ranked = scoreAndRankAccounts({
    now,
    mode: "preview",
    currentAccountId,
    currentQuota,
    requiredGroups,
    candidates,
    cooldown,
    ...(input.kResolver ? { kResolver: input.kResolver } : {}),
    ...(input.hostId !== undefined ? { hostId: input.hostId } : {}),
    ...(input.burningAccountIds ? { burningAccountIds: input.burningAccountIds } : {}),
    ...(input.failureBackoff ? { failureBackoff: input.failureBackoff } : {}),
    ...(input.excludedAccountIds ? { excludedAccountIds: input.excludedAccountIds } : {}),
    ...(input.excludedAccountReasons ? { excludedAccountReasons: input.excludedAccountReasons } : {}),
  });
  if (!ranked.target) return undefined;
  return { accountId: ranked.target.accountId, reasonCode: ranked.reasonCode, reasonText: ranked.previewText };
}
