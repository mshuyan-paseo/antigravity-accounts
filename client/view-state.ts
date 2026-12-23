import { accountHealthLabels, accountUnavailabilityKinds, displayedUnavailability, READ_FAILURE_GUIDANCE, readFailureLabels, safeGoogleAccountUrl } from "../shared/account-health.ts";
import { CREDENTIAL_SESSION0_MESSAGE, isSession0CredentialAccess } from "../shared/credential-access.ts";
import type { Snapshot } from "../shared/contracts";
import { isWeeklyAccountWindowLabel, remainingPercent } from "../shared/quota-summary.ts";

// Plan A1: the pure quota-summary derivation chain (active-account trust boundary, weekly pool
// summary, grouped windows, sidebar badges) now lives in shared/quota-summary.ts so the server
// UsageSource and the client sidebar share one authority. Every original export below keeps its
// signature and behavior; the moved symbols are re-exported verbatim.
export {
  activePrimaryQuotaBadge, activeQuotaPresentation, accountQuotaRefreshPresentation,
  groupAccountQuotaWindows, remainingPercent, sidebarQuotaBadges, weeklyQuotaSummaryPresentation,
  BADGE_CACHE_MAX_AGE_MS, WEEKLY_SUMMARY_MAX_AGE_MS,
} from "../shared/quota-summary.ts";
export type {
  GroupedQuotaItem, SidebarQuotaBadge, SidebarQuotaBadges, WeeklyQuotaGroupSummary, WeeklyQuotaSummary,
} from "../shared/quota-summary.ts";

type Versioned = { epoch: string; revision: number };

/**
 * Single authority for phase labels (transaction phases + Paseo session statuses).
 * Session statuses come from the public Paseo agent enum (initializing / idle / running /
 * error / closed). v0.7.9: the dead `waiting_permission` label was removed — it never was a
 * lifecycle status; on the 0.21.4 baseline a pending approval arrives as
 * `attentionReason === "permission"` (handled by isSessionBusy), never as a status string.
 * Unknown keys fall back to “待确认”.
 */
export const phaseLabels: Record<string, string> = {
  idle: "待命", ready: "就绪", waiting: "正在收尾", draining: "正在收尾",
  switching: "正在切号", reloading: "正在恢复会话", resuming: "正在自动续跑",
  restoring: "正在恢复会话", authorizing: "等待授权", recovery: "需要恢复",
  "external-login": "登录已变化", "timed-out": "切换超时",
  canceled: "已取消", unavailable: "暂不可用",
  running: "运行中", verifying: "核验中", closed: "已关闭", error: "异常",
  incomplete: "待核验", failed: "失败", loaded: "已加载", unmanaged: "未接入", paused: "已暂停",
  initializing: "初始化中",
};

export function phaseLabel(phase: string): string {
  return Object.hasOwn(phaseLabels, phase) ? phaseLabels[phase]! : "待确认";
}

/** Host-level degraded banner (P1-B); undefined when the host observation path is healthy. */
export function hostHealthPresentation(snapshot: Pick<Snapshot, "hostHealth">) {
  const health = snapshot.hostHealth;
  if (!health?.degraded) return undefined;
  return {
    title: "主机级降级 · 账号服务上游不可达",
    detail: `全部账号连续 ${health.consecutiveTemporaryCycles} 轮读取临时失败，已降频为每轮单账号探测；任一账号读取成功即自动恢复。账号可用性结论不受影响。`,
    since: health.since,
    errorLogPresent: health.errorLog?.present === true,
    errorLogLines: health.errorLog?.present ? health.errorLog.lines : [],
  };
}

export function accountGridSlots<T>(accounts: readonly T[], compact: boolean): readonly (T | null)[] {
  return !compact && accounts.length % 2 === 1 ? [...accounts, null] : accounts;
}

export function selectNewestSnapshot<T extends Versioned>(
  current: T | null,
  next: T,
  options: { retiredEpochs?: ReadonlySet<string>; requestEpoch?: string | null } = {},
): T {
  if (!current) return next;
  if (next.epoch === current.epoch) return next.revision > current.revision ? next : current;
  if (options.retiredEpochs?.has(next.epoch)) return current;
  if (options.requestEpoch !== undefined && options.requestEpoch !== current.epoch) return current;
  return next;
}

export function isGoogleAuthorizationUrl(url: string): boolean {
  return url.length <= 16_384 && /^https:\/\/accounts\.google\.com\/o\/oauth2(?:\/v2)?\/auth\?[^\s#\u0000-\u001f\u007f-\u009f]+$/u.test(url);
}

export function formatRemaining(value: number | null): string {
  value = remainingPercent(value);
  if (value === null) return "未知";
  if (value > 0 && value < 0.1) return "<0.1%";
  return `${Math.round(value * 10) / 10}%`;
}

export function formatConsumed(value: number | null): string {
  value = remainingPercent(value);
  if (value === null) return "未知";
  if (value === 0) return "0%";
  if (value === 100) return "100%";
  if (value < 0.1) return "<0.1%";
  if (value > 99.9) return ">99.9%";
  return `${Math.round(value * 10) / 10}%`;
}

type QuotaRefreshResult = "complete" | "partial" | "failed";
type QuotaRefreshReport = NonNullable<Snapshot["quotaRefresh"]>;
type QuotaRefreshPresentation = {
  refreshing: boolean;
  feedback?: { status: QuotaRefreshResult; message: string; expiresAt: number };
  progress?: string;
};

const refreshMessages: Record<QuotaRefreshResult, string> = {
  complete: "额度已更新",
  partial: "部分账号额度未能更新",
  failed: "额度刷新失败",
};

export function accountHealthPresentation(account?: Snapshot["accounts"][number]) {
  const health = displayedUnavailability(account);
  if (!health) return undefined;
  const actionUrl = safeGoogleAccountUrl(health.actionUrl);
  const validation = health.kind === "validation-required";
  const banned = health.kind === "banned";
  return {
    ...health,
    badge: accountHealthLabels[health.kind] + " · 已移出候选",
    ...(actionUrl && (validation || banned) ? {
      actionUrl,
      openLabel: validation ? "打开验证页" : "打开申诉页",
      copyLabel: validation ? "复制验证链接" : "复制链接",
    } : { actionUrl: undefined, openLabel: undefined, copyLabel: undefined }),
    recheckLabel: health.kind === "needs-auth" ? undefined : validation && actionUrl ? "验证后重新检测" : "重新检测",
    authorizeLabel: health.kind === "needs-auth" ? "立即重新授权" :
      health.kind === "restricted" ? "重授权" : undefined,
  };
}

/**
 * Transient read-failure presentation, clearly distinct from real account locks: the account
 * stays in monitoring/election and the client auto-retries; no "已移出候选" wording here.
 */
export function accountReadFailurePresentation(account?: Snapshot["accounts"][number]) {
  const failure = account?.readFailure;
  if (!failure || displayedUnavailability(account)) return undefined;
  return {
    badge: "读取暂时失败 · 自动重试中",
    detail: readFailureLabels[failure.kind],
    guidance: READ_FAILURE_GUIDANCE,
    nextRetryAt: failure.nextRetryAt,
  };
}

/**
 * 派单 152-B（R59/R60）：仅当服务端快照携带结构化 `{status:"session0-unavailable",win32Code:1312}`
 * 时展示固定原因；未登录、偶发读取失败、缺省旧快照或其他状态一律不显示该提示。
 */
export function credentialAccessNotice(snapshot?: Pick<Snapshot, "credentialAccess"> | null) {
  return isSession0CredentialAccess(snapshot?.credentialAccess)
    ? { message: CREDENTIAL_SESSION0_MESSAGE }
    : undefined;
}

function refreshAccountSummary(report: QuotaRefreshReport, accounts: readonly Snapshot["accounts"][number][]): string {
  const byId = new Map(accounts.map(account => [account.id, account]));
  const counts = new Map<string, number>();
  const add = (reason: string) => counts.set(reason, (counts.get(reason) ?? 0) + 1);
  for (const row of report.accounts ?? []) {
    if (row.status !== "failed") continue;
    const health = displayedUnavailability(byId.get(row.accountId));
    if (health) add(health.kind);
    const reason = row.reason;
    const temporary = reason === "timeout" || reason === "rate-limited" || reason === "temporary-network";
    if (temporary || !health) add(reason ?? "read-failed");
  }
  if (accounts.length === 0) return "";
  const text = accountUnavailabilityKinds.flatMap(kind => counts.has(kind)
    ? [counts.get(kind) + " 个账号" + accountHealthLabels[kind] + "（已移出候选）"] : []);
  for (const [reason, label] of [["timeout", "超时"], ["rate-limited", "限流"], ["temporary-network", "网络暂时不可用"], ["read-failed", "读取失败"]] as const) {
    if (counts.has(reason)) text.push(counts.get(reason) + " 个账号本次" + label);
  }
  return text.join("，");
}

export function quotaRefreshPresentation(
  report: QuotaRefreshReport | undefined,
  now: number,
  { disconnected, requesting, accounts = [] }: { disconnected?: boolean; requesting?: boolean; accounts?: readonly Snapshot["accounts"][number][] } = {},
): QuotaRefreshPresentation {
  if (disconnected) return { refreshing: false };
  if (requesting || (report?.status === "running" && report.origin !== "scheduled")) {
    const rows = report?.accounts;
    if (!rows?.length || report?.status !== "running") return { refreshing: true };
    const updated = rows.filter(row => row.status === "updated").length;
    const failed = rows.filter(row => row.status === "failed").length;
    const waiting = rows.length - updated - failed;
    return { refreshing: true, progress: [
      updated ? "已更新 " + updated : undefined, failed ? "失败 " + failed : undefined,
      waiting ? "待完成 " + waiting : undefined,
    ].filter(Boolean).join(" · ") };
  }
  if (!report) return { refreshing: false };
  if (report.origin === "scheduled" || report.status === "running") return { refreshing: false };

  const finishedAt = report.finishedAt ?? report.requestedAt;
  const expiresAt = finishedAt + (report.status === "complete" ? 10_000 : 20_000);
  if (!Number.isFinite(finishedAt) || finishedAt > now || expiresAt <= now) return { refreshing: false };

  return {
    refreshing: false,
    feedback: { status: report.status, message: refreshAccountSummary(report, accounts) || report.message?.trim() || refreshMessages[report.status], expiresAt },
  };
}

type Automation = NonNullable<Snapshot["quotaAutomation"]>;
type AutomationPresentation = {
  enabled: boolean;
  status: Automation["status"] | "offline";
  canToggle: boolean;
  reason?: string;
  recommendedLabel?: string;
  standbyLabel?: string;
  nextCandidateAccountId?: string;
  checkedAt?: string;
  nextRecoveryAt?: string;
  lastAutoAt?: string;
  lastElectionSummary?: string;
};

function knownAccountLabel(accounts: Snapshot["accounts"], id?: string): string | undefined {
  if (!id) return undefined;
  const account = accounts.find(row => row.id === id);
  if (!account) return undefined;
  const label = account.label?.trim();
  if (label && !label.includes("@")) {
    const duplicate = accounts.some(
      (other) => other.id !== account.id && other.label?.trim().toLowerCase() === label.toLowerCase(),
    );
    if (!duplicate) return label;
    const atIdx = account.email.indexOf("@");
    const local = atIdx > 0 ? account.email.slice(0, atIdx) : account.email;
    return local ? `${label} (${local.length > 4 ? `…${local.slice(-3)}` : local})` : label;
  }
  const at = account.email.lastIndexOf("@");
  if (at < 1 || at === account.email.length - 1) return "已保存账号";
  const prefix = account.email.slice(0, at <= 3 ? 1 : 2);
  return `${prefix}***${account.email.slice(at)}`;
}

export function quotaAutomationPresentation(
  snapshot: Pick<Snapshot, "accounts" | "quotaAutomation" | "phase" | "runtimeManaged">,
  { disconnected, pending }: { disconnected?: boolean; pending?: boolean } = {},
): AutomationPresentation | null {
  const automation = snapshot.quotaAutomation;
  if (!automation) return null;
  const { enabled, status: reportStatus } = automation;
  if (disconnected) return { enabled, status: "offline", canToggle: false };
  const settled = snapshot.runtimeManaged && ["idle", "ready", "canceled"].includes(snapshot.phase);
  const staleCandidate = enabled && reportStatus === "recommended" && !settled;
  const status = staleCandidate ? "blocked" : enabled || reportStatus === "switching" ? reportStatus : "off";
  const canEnable = settled && status !== "switching";
  const disabledOffReason = !canEnable
    ? !snapshot.runtimeManaged
      ? "本机接管未就绪（初始化未完成或检测到自定义启动命令），就绪后可开启自动切号"
      : snapshot.phase === "external-login"
        ? "检测到桌面登录已变化，请先核对或切换目标账号后再开启"
        : "请等待当前操作完成后再开启自动切号"
    : undefined;
  const hasRecommended = status === "recommended" || status === "switching";
  const hasStandby = !staleCandidate && (status === "switching" || (settled && (status === "watching" || status === "recommended")));
  const recommendedAccount = hasRecommended && automation.recommendedAccountId
    ? snapshot.accounts.find((row) => row.id === automation.recommendedAccountId && !displayedUnavailability(row))
    : undefined;
  const standbyAccount = hasStandby && automation.standbyAccountId
    ? snapshot.accounts.find((row) => row.id === automation.standbyAccountId && !displayedUnavailability(row))
    : undefined;
  const nextCandidateAccountId = recommendedAccount?.id ?? standbyAccount?.id;
  return {
    enabled, status, canToggle: !pending && (enabled || canEnable),
    reason: staleCandidate
      ? "主机会话状态已变化，等待重新评估。"
      : status === "off"
        ? disabledOffReason
        : automation.reason,
    recommendedLabel: recommendedAccount ? knownAccountLabel(snapshot.accounts, recommendedAccount.id) : undefined,
    standbyLabel: standbyAccount ? knownAccountLabel(snapshot.accounts, standbyAccount.id) : undefined,
    ...(nextCandidateAccountId ? { nextCandidateAccountId } : {}),
    checkedAt: status === "off" ? undefined : automation.checkedAt,
    nextRecoveryAt: !staleCandidate && (status === "blocked" || status === "cooldown") ? automation.nextRecoveryAt : undefined,
    lastAutoAt: automation.lastAutoAt,
    lastElectionSummary: status === "off" ? undefined : automation.lastElectionSummary,
  };
}

export type AuthorizationMode = "callback" | "code";

export function authorizationCompletion(
  mode: AuthorizationMode,
  operation: { operationId: string; claim?: string },
  code: string,
) {
  if (!operation.claim) return null;
  const reference = { operationId: operation.operationId, authorizationClaim: operation.claim };
  if (mode === "callback") return { action: "complete-authorization" as const, ...reference };
  const trimmed = code.trim();
  return trimmed ? { action: "submit-authorization" as const, ...reference, code: trimmed } : null;
}

export type AccountSortMode = "default" | "remaining" | "reset";

/**
 * Formats an ISO reset timestamp as a compact human-friendly relative countdown.
 */
export function formatRelativeReset(iso: string | null | undefined, now: number): string {
  if (!iso || !iso.trim()) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const diff = ms - now;
  if (diff <= 0) return "已到期";
  if (diff < 60_000) return "<1m后";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m后`;
  if (diff < 86_400_000) {
    const hours = Math.floor(diff / 3_600_000);
    const mins = Math.floor((diff % 3_600_000) / 60_000);
    return mins > 0 ? `${hours}h${mins}m后` : `${hours}h后`;
  }
  const days = Math.floor(diff / 86_400_000);
  const hours = Math.floor((diff % 86_400_000) / 3_600_000);
  return hours > 0 ? `${days}天${hours}h后` : `${days}天后`;
}

/**
 * Weekly-only remaining quota used by the accounts screen「剩余优先」sort. The account list reads
 * weekly windows exclusively: 5-hour readings never participate and never act as a fallback, so a
 * depleted 5-hour window cannot reorder accounts by week. Returns the weekly bottleneck (minimum
 * remaining across model groups), or -1 when the account has no usable weekly reading.
 */
function weeklyRemainingOf(account: Snapshot["accounts"][number], now: number): number {
  if (displayedUnavailability(account) || !account.quota?.windows.length) return -1;
  const fetchedMs = Date.parse(account.quota.fetchedAt);
  let minVal = Infinity;
  let saw = false;
  for (const w of account.quota.windows) {
    if (!isWeeklyAccountWindowLabel(w.label)) continue;
    const val = remainingPercent(w.remaining);
    if (val === null) continue;
    const resetMs = w.resetAt ? Date.parse(w.resetAt) : NaN;
    if (Number.isFinite(resetMs) && resetMs > 0 && resetMs <= now &&
      (!Number.isFinite(fetchedMs) || fetchedMs < resetMs)) {
      continue;
    }
    saw = true;
    minVal = Math.min(minVal, val);
  }
  return saw ? minVal : -1;
}

/**
 * Earliest future weekly reset used by the accounts screen「最早重置」sort. Like the remaining
 * sort above it reads weekly windows only (never 5-hour), and invalid / epoch-0 / already-past
 * reset stamps do not count as a future reset, so such accounts sink to the bottom.
 */
function earliestWeeklyResetOf(account: Snapshot["accounts"][number], now: number): number {
  if (displayedUnavailability(account) || !account.quota?.windows.length) return Infinity;
  let earliest = Infinity;
  for (const w of account.quota.windows) {
    if (!isWeeklyAccountWindowLabel(w.label)) continue;
    const ms = w.resetAt ? Date.parse(w.resetAt) : NaN;
    if (Number.isFinite(ms) && ms > now) earliest = Math.min(earliest, ms);
  }
  return earliest;
}

/**
 * Pins the currently active account first and orders standby accounts by the selected display mode.
 */
export function sortAccountsForDisplay<T extends Snapshot["accounts"][number]>(
  accounts: readonly T[],
  activeEmail: string | null,
  mode: AccountSortMode,
  now: number,
): T[] {
  const indexMap = new Map(accounts.map((a, i) => [a.id, i]));
  const isActive = (a: T) => Boolean(activeEmail && a.email.toLowerCase() === activeEmail.toLowerCase());
  return [...accounts].sort((a, b) => {
    const aAct = isActive(a) ? 0 : 1;
    const bAct = isActive(b) ? 0 : 1;
    if (aAct !== bAct) return aAct - bAct;
    const aUnavailable = Number(Boolean(displayedUnavailability(a)));
    const bUnavailable = Number(Boolean(displayedUnavailability(b)));
    if (aUnavailable !== bUnavailable) return aUnavailable - bUnavailable;
    if (mode === "remaining") {
      const diff = weeklyRemainingOf(b, now) - weeklyRemainingOf(a, now);
      if (diff !== 0) return diff;
    } else if (mode === "reset") {
      const resetDiff = earliestWeeklyResetOf(a, now) - earliestWeeklyResetOf(b, now);
      if (resetDiff !== 0) return resetDiff;
      const remDiff = weeklyRemainingOf(b, now) - weeklyRemainingOf(a, now);
      if (remDiff !== 0) return remDiff;
    }
    return (indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0);
  });
}

/**
 * Returns only standby accounts sorted for the grid when the active account is already displayed
 * in the top Hero card, falling back to the full list if no active login is matched.
 */
export function standbyAccountsForDisplay<T extends Snapshot["accounts"][number]>(
  accounts: readonly T[],
  activeEmail: string | null,
  mode: AccountSortMode,
  now: number,
): T[] {
  const hasMatchedActive = Boolean(activeEmail && accounts.some((a) => a.email.toLowerCase() === activeEmail.toLowerCase()));
  const filtered = hasMatchedActive
    ? accounts.filter((a) => a.email.toLowerCase() !== activeEmail!.toLowerCase())
    : accounts;
  return sortAccountsForDisplay(filtered, activeEmail, mode, now);
}

/**
 * Surfaces safe Chinese validation/action errors returned by the plugin server while hiding transport internals.
 */
export function extractSafeControlError(error: unknown, isAuthorizationCompletion: boolean): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error && typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : "";
  const msg = raw
    .trim()
    .replace(/^(?:Request failed:\s*)+/i, "")
    .replace(/(?:\s+(?:requestType|code|requestId|status)=[^\s]+)+\s*$/i, "")
    .trim();
  if (msg && msg.length <= 160 && /[\u4e00-\u9fff]/.test(msg) && !/[\\/:]|https?/i.test(msg)) {
    return msg;
  }
  return isAuthorizationCompletion
    ? "主机尚未确认授权结果。请核对账号列表和授权状态。"
    : "没有收到操作回执。正在重新读取主机状态，请核对结果后再操作。";
}
