import { accountHealthLabels, accountUnavailabilityKinds, displayedUnavailability, READ_FAILURE_GUIDANCE, readFailureLabels, safeGoogleAccountUrl } from "../shared/account-health.ts";
import type { Snapshot } from "../shared/contracts";

type Versioned = { epoch: string; revision: number };

/**
 * Single authority for phase labels (transaction phases + Paseo session statuses).
 * Session statuses come from the public Paseo agent enum (0.20.3: initializing / idle /
 * running / error / closed); `waiting_permission` is kept as defensive coverage for hosts
 * that surface a permission-wait status. Unknown keys fall back to “待确认”.
 */
export const phaseLabels: Record<string, string> = {
  idle: "待命", ready: "就绪", waiting: "正在收尾", draining: "正在收尾",
  switching: "正在切号", reloading: "正在恢复会话", resuming: "正在自动续跑",
  restoring: "正在恢复会话", authorizing: "等待授权", recovery: "需要恢复",
  "external-login": "登录已变化", "timed-out": "切换超时",
  canceled: "已取消", unavailable: "暂不可用",
  running: "运行中", verifying: "核验中", closed: "已关闭", error: "异常",
  incomplete: "待核验", failed: "失败", loaded: "已加载", unmanaged: "未接入", paused: "已暂停",
  initializing: "初始化中", waiting_permission: "等待权限审批",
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

export function remainingPercent(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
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

const refreshFailureCopy: Record<string, string> = {
  "read-failed": "读取失败，请检查账号服务后重试",
  timeout: "读取超时，可稍后刷新",
  "rate-limited": "本次请求被限流，可稍后重试",
  "temporary-network": "网络暂时不可用，可稍后重试",
  "host-degraded": "主机降级中，本轮已降频跳过",
  "validation-required": "Google 要求人工验证",
  banned: "账号已封禁",
  restricted: "账号或额度读取受限",
  "empty-quota": "Google 未返回有效额度组",
  "needs-auth": "当前额度不可访问，请检查授权",
  "no-reading": "未取得新的可核验额度",
  "account-changed": "账号已变化，旧读数未采用",
  "not-new": "尚未取得新的官方额度",
};

type AccountRefresh = { status: "waiting" | "checking" | "updated" | "failed"; message: string; previousAt?: string };
export function accountQuotaRefreshPresentation(
  account: Snapshot["accounts"][number], report: QuotaRefreshReport | undefined, now: number,
): AccountRefresh | undefined {
  const reading = report?.accounts?.find(row => row.accountId === account.id);
  if (!reading) return undefined;
  if (reading.status === "waiting") return { status: "waiting", message: "等待刷新" };
  if (reading.status === "checking") return { status: "checking", message: "正在刷新" };
  if (reading.status === "updated" && reading.fetchedAt) return { status: "updated", message: "已更新" };
  if (reading.status !== "failed") return undefined;
  const quota = account.quota;
  const time = Date.parse(quota?.fetchedAt ?? "");
  const hasPreviousQuota = Boolean(quota?.windows.some(row => remainingPercent(row.remaining) !== null));
  const previousAt = reading.reason !== "account-changed" && displayedUnavailability(account)?.kind !== "needs-auth" &&
    hasPreviousQuota && Number.isFinite(time) ? quota!.fetchedAt : undefined;
  return { status: "failed", message: refreshFailureCopy[reading.reason ?? "read-failed"] ?? refreshFailureCopy["read-failed"]!,
    ...(previousAt ? { previousAt } : {}) };
}

type Monitor = NonNullable<Snapshot["quotaMonitor"]>;
type QuotaPresentation =
  | { state: "offline" | "suspended" | "unverified" | "checking" }
  | { state: "idle" | "unavailable"; reason?: string; previous?: Monitor["previous"] }
  | { state: "ready"; accountId: string; report: Monitor };

export function activeQuotaPresentation(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor">,
  { disconnected, suspended }: { disconnected?: boolean; suspended?: boolean } = {},
): QuotaPresentation | null {
  const report = snapshot.quotaMonitor;
  if (!report) return null;
  if (disconnected) return { state: "offline" };
  if (suspended) return { state: "suspended" };
  if (report.status === "checking") return { state: "checking" };
  if (report.status !== "ready") return {
    state: report.status, reason: report.reason,
    ...(report.previous ? { previous: report.previous } : {}),
  };

  const account = snapshot.accounts.find(item => item.id === report.accountId);
  if (!account || !snapshot.activeEmail || account.email.toLowerCase() !== snapshot.activeEmail.toLowerCase()) {
    return { state: "unverified" };
  }
  return { state: "ready", accountId: account.id, report };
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

export type WeeklyQuotaGroupSummary = {
  key: string;
  label: string;
  consumedPercent: number;
  remainingPercent: number;
  includedAccounts: number;
  excludedMissingOrStale: number;
  tiers: string[];
  hasMixedTiers: boolean;
  usesLiveActive: boolean;
  oldestFetchedAt?: string;
};

export type WeeklyQuotaSummary = {
  totalAccounts: number;
  excludedNeedsAuth: number;
  excludedUnavailable: number;
  groups: WeeklyQuotaGroupSummary[];
  disconnected: boolean;
};

function isWeeklyWindowToken(value: string): boolean {
  return /^(?:weekly|7d|周)$/i.test(value.trim());
}

function parseAccountWeeklyLabel(label: string): { key: string; label: string } | null {
  const trimmed = label.trim();
  if (!trimmed) return null;
  const sep = trimmed.lastIndexOf(" · ");
  if (sep !== -1) {
    const groupPart = trimmed.slice(0, sep).trim();
    const windowPart = trimmed.slice(sep + 3).trim();
    if (!isWeeklyWindowToken(windowPart)) return null;
    const display = groupPart || "周额度";
    return { key: display.toLowerCase(), label: display };
  }
  return isWeeklyWindowToken(trimmed) ? { key: "weekly", label: "周额度" } : null;
}

/** Panel weekly summary samples older than this are excluded (matches the 1h fallback + margin). */
export const WEEKLY_SUMMARY_MAX_AGE_MS = 90 * 60_000;

function knownTimeMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function isValidWeeklySample(
  remaining: number | null,
  resetAt: string | null,
  fetchedAt: string | undefined,
  now: number,
): remaining is number {
  if (remainingPercent(remaining) === null) return false;
  const fetchedMs = knownTimeMs(fetchedAt);
  if (fetchedMs === null || now - fetchedMs > WEEKLY_SUMMARY_MAX_AGE_MS) return false;
  if (!resetAt || !resetAt.trim()) return true;
  const resetMs = Date.parse(resetAt);
  if (!Number.isFinite(resetMs)) return false;
  if (resetMs <= 0 || resetMs > now) return true;
  return fetchedMs >= resetMs;
}

function normalizeTierLabel(tier?: string): string | undefined {
  const trimmed = tier?.trim();
  if (!trimmed) return undefined;
  if (/^free$/i.test(trimmed)) return "免费版";
  if (/^(?:pro|google ai pro)$/i.test(trimmed)) return "PRO";
  if (/^(?:ultra|google ai ultra)$/i.test(trimmed)) return "ULTRA";
  return trimmed;
}

function groupSortPriority(key: string): number {
  if (key === "gemini models") return 0;
  if (key === "claude and gpt models") return 1;
  return 2;
}

export function weeklyQuotaSummaryPresentation(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "quotaRefresh">,
  now: number,
  options: { disconnected?: boolean; suspended?: boolean } = {},
): WeeklyQuotaSummary | null {
  if (snapshot.accounts.length === 0) return null;
  const totalAccounts = snapshot.accounts.length;
  const excludedNeedsAuth = snapshot.accounts.filter(account => displayedUnavailability(account)?.kind === "needs-auth").length;
  const excludedUnavailable = snapshot.accounts.filter(account => displayedUnavailability(account)).length;
  const monitor = activeQuotaPresentation(snapshot, options);
  const liveMonitor = monitor?.state === "ready" ? monitor : null;

  type Sample = { remaining: number; fetchedAt?: string; tier?: string; live: boolean };
  const byGroup = new Map<string, { label: string; samples: Sample[] }>();
  const pushSample = (key: string, label: string, sample: Sample) => {
    let bucket = byGroup.get(key);
    if (!bucket) {
      bucket = { label, samples: [] };
      byGroup.set(key, bucket);
    }
    bucket.samples.push(sample);
  };

  for (const account of snapshot.accounts) {
    if (displayedUnavailability(account)) continue;
    const tier = normalizeTierLabel(account.subscriptionTier);
    if (liveMonitor && liveMonitor.accountId === account.id) {
      for (const group of liveMonitor.report.groups) {
        const matching = group.windows.filter(window => isWeeklyWindowToken(window.label));
        if (matching.length !== 1) continue;
        const window = matching[0]!;
        if (!isValidWeeklySample(window.remaining, window.resetAt, liveMonitor.report.checkedAt, now)) continue;
        const display = group.name.trim() || "周额度";
        pushSample(display.toLowerCase(), display, {
          remaining: window.remaining,
          fetchedAt: liveMonitor.report.checkedAt,
          tier,
          live: true,
        });
      }
      continue;
    }

    const refresh = options.disconnected ? undefined : accountQuotaRefreshPresentation(account, snapshot.quotaRefresh, now);
    if (refresh?.status === "failed" && !refresh.previousAt) continue;
    if (!account.quota?.windows.length) continue;

    type WindowReading = NonNullable<Snapshot["accounts"][number]["quota"]>["windows"][number];
    const perAccount = new Map<string, { label: string; windows: WindowReading[] }>();
    for (const window of account.quota.windows) {
      const parsed = parseAccountWeeklyLabel(window.label);
      if (!parsed) continue;
      let entry = perAccount.get(parsed.key);
      if (!entry) {
        entry = { label: parsed.label, windows: [] };
        perAccount.set(parsed.key, entry);
      }
      entry.windows.push(window);
    }
    for (const [key, entry] of perAccount) {
      if (entry.windows.length !== 1) continue;
      const window = entry.windows[0]!;
      if (!isValidWeeklySample(window.remaining, window.resetAt, account.quota.fetchedAt, now)) continue;
      pushSample(key, entry.label, {
        remaining: window.remaining,
        fetchedAt: account.quota.fetchedAt,
        tier,
        live: false,
      });
    }
  }

  const groups: WeeklyQuotaGroupSummary[] = [...byGroup.entries()]
    .filter(([, group]) => group.samples.length > 0)
    .sort(([keyA, groupA], [keyB, groupB]) => {
      const order = groupSortPriority(keyA) - groupSortPriority(keyB);
      return order !== 0 ? order : groupA.label.localeCompare(groupB.label);
    })
    .map(([key, group]) => {
      const count = group.samples.length;
      const remainingSum = group.samples.reduce((sum, sample) => sum + sample.remaining, 0);
      const consumedSum = group.samples.reduce((sum, sample) => sum + (100 - sample.remaining), 0);
      const remainingVal = Math.min(100, Math.max(0, remainingSum / count));
      const consumedVal = Math.min(100, Math.max(0, consumedSum / count));
      const tiers = [...new Set(group.samples.map(sample => sample.tier).filter((tier): tier is string => Boolean(tier)))]
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      let oldestFetchedAt: string | undefined;
      let oldestMs = Number.POSITIVE_INFINITY;
      for (const sample of group.samples) {
        if (!sample.fetchedAt) continue;
        const ms = Date.parse(sample.fetchedAt);
        if (Number.isFinite(ms) && ms < oldestMs) {
          oldestMs = ms;
          oldestFetchedAt = sample.fetchedAt;
        }
      }
      return {
        key,
        label: group.label,
        consumedPercent: consumedVal,
        remainingPercent: remainingVal,
        includedAccounts: count,
        excludedMissingOrStale: Math.max(0, totalAccounts - excludedUnavailable - count),
        tiers,
        hasMixedTiers: tiers.length > 1,
        usesLiveActive: group.samples.some(sample => sample.live),
        ...(oldestFetchedAt ? { oldestFetchedAt } : {}),
      };
    });

  return {
    totalAccounts,
    excludedNeedsAuth,
    excludedUnavailable,
    groups,
    disconnected: Boolean(options.disconnected),
  };
}

export type AccountSortMode = "default" | "remaining" | "reset";

export interface GroupedQuotaItem {
  key: string;
  shortName: string;
  fullName: string;
  w5h?: { remaining: number | null; resetAt: string | null };
  weekly?: { remaining: number | null; resetAt: string | null };
}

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

function shortGroupLabel(fullName: string): string {
  const lower = fullName.trim().toLowerCase();
  if (lower.includes("gemini") && !lower.includes("claude") && !lower.includes("gpt")) return "Gemini";
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("3p")) return "Claude / GPT";
  return fullName.trim() || "默认模型";
}

/**
 * Groups flat quota window readings into per-model-group 5h/weekly pairs for compact cards.
 */
export function groupAccountQuotaWindows(
  windows: readonly { label: string; remaining: number | null; resetAt: string | null }[],
): GroupedQuotaItem[] {
  const byKey = new Map<string, GroupedQuotaItem>();
  for (const w of windows) {
    const trimmed = w.label.trim();
    if (!trimmed) continue;
    const sep = trimmed.lastIndexOf(" · ");
    const fullName = sep !== -1 ? trimmed.slice(0, sep).trim() || "默认模型" : "默认模型";
    const winToken = (sep !== -1 ? trimmed.slice(sep + 3) : trimmed).trim().toLowerCase();
    const key = fullName.toLowerCase();
    let item = byKey.get(key);
    if (!item) {
      item = { key, shortName: shortGroupLabel(fullName), fullName };
      byKey.set(key, item);
    }
    const reading = { remaining: w.remaining, resetAt: w.resetAt };
    if (/^(?:5h|5小时)$/i.test(winToken)) item.w5h = reading;
    else if (isWeeklyWindowToken(winToken)) item.weekly = reading;
  }
  return [...byKey.values()].sort((a, b) => {
    const p = groupSortPriority(a.key) - groupSortPriority(b.key);
    return p !== 0 ? p : a.fullName.localeCompare(b.fullName);
  });
}

function bottleneckRemainingOf(account: Snapshot["accounts"][number], now: number): number {
  if (displayedUnavailability(account) || !account.quota?.windows.length) return -1;
  let minVal = Infinity;
  let saw = false;
  for (const w of account.quota.windows) {
    const val = remainingPercent(w.remaining);
    if (val === null) continue;
    if (w.resetAt && Date.parse(w.resetAt) > 0 && Date.parse(w.resetAt) <= now && Date.parse(account.quota.fetchedAt) < Date.parse(w.resetAt)) {
      continue;
    }
    saw = true;
    minVal = Math.min(minVal, val);
  }
  return saw ? minVal : -1;
}

function earliestShortResetOf(account: Snapshot["accounts"][number], now: number): number {
  if (displayedUnavailability(account) || !account.quota?.windows.length) return Infinity;
  let earliest = Infinity;
  for (const w of account.quota.windows) {
    if (!/(?:^|·\s*)5h$/i.test(w.label.trim())) continue;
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
      const diff = bottleneckRemainingOf(b, now) - bottleneckRemainingOf(a, now);
      if (diff !== 0) return diff;
    } else if (mode === "reset") {
      const resetDiff = earliestShortResetOf(a, now) - earliestShortResetOf(b, now);
      if (resetDiff !== 0) return resetDiff;
      const remDiff = bottleneckRemainingOf(b, now) - bottleneckRemainingOf(a, now);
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

const WEEKLY_BADGE_ALERT_THRESHOLD = 1;
/** Cached badge readings older than this (or reset-crossed) render a neutral placeholder, never a number. */
export const BADGE_CACHE_MAX_AGE_MS = 15 * 60_000;

function isFiveHourWindowToken(value: string): boolean {
  return /^(?:5h|5小时)$/i.test(value.trim());
}

function formatBadgePercent(value: number): string {
  return value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`;
}

type BadgeWindow = { label: string; remaining: number | null; resetAt?: string | null };
type BadgeQuotaGroups = readonly { name: string; windows: readonly BadgeWindow[] }[];

/** Mirrors the server canonicalGroupId rules so badge group selection follows active demand. */
function canonicalGroupKey(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower.includes("gemini") && !lower.includes("claude") && !lower.includes("gpt")) return "gemini";
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("3p")) return "claude-gpt";
  return lower.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "default";
}

function selectBadgeGroup<T extends { name: string }>(groups: readonly T[], preferredKeys?: readonly string[]): T | undefined {
  if (preferredKeys?.length) {
    const demanded = groups.find((g) => preferredKeys.includes(canonicalGroupKey(g.name)));
    if (demanded) return demanded;
  }
  return groups.find((g) => canonicalGroupKey(g.name) === "gemini") ?? groups[0];
}

/** isWindowUsable-equivalent for badge windows: known observation time, <=15min old, not reset-crossed. */
function badgeWindowUsable(window: BadgeWindow, observedMs: number | null, now: number): boolean {
  if (remainingPercent(window.remaining) === null || observedMs === null) return false;
  if (now - observedMs > BADGE_CACHE_MAX_AGE_MS) return false;
  const resetMs = knownTimeMs(window.resetAt);
  if (resetMs !== null && resetMs <= now && observedMs < resetMs) return false;
  return true;
}

function freshBadgeGroups(groups: BadgeQuotaGroups, observedMs: number | null, now: number): BadgeQuotaGroups {
  return groups
    .map((g) => ({ name: g.name, windows: g.windows.filter((w) => badgeWindowUsable(w, observedMs, now)) }))
    .filter((g) => g.windows.length > 0);
}

function fiveHourRemainingFromGroups(groups: BadgeQuotaGroups, preferredKeys?: readonly string[]): number | null {
  const targetGroup = selectBadgeGroup(groups, preferredKeys);
  if (!targetGroup) return null;
  let w5hVal: number | null = null;
  for (const w of targetGroup.windows) {
    if (!isFiveHourWindowToken(w.label)) continue;
    const val = remainingPercent(w.remaining);
    if (val === null) continue;
    w5hVal = w5hVal === null ? val : Math.min(w5hVal, val);
  }
  return w5hVal;
}

function weeklyRemainingFromGroups(groups: BadgeQuotaGroups, preferredKeys?: readonly string[]): number | null {
  const targetGroup = selectBadgeGroup(groups, preferredKeys);
  if (!targetGroup) return null;
  let weeklyVal: number | null = null;
  for (const w of targetGroup.windows) {
    if (!isWeeklyWindowToken(w.label)) continue;
    const val = remainingPercent(w.remaining);
    if (val === null) continue;
    weeklyVal = weeklyVal === null ? val : Math.min(weeklyVal, val);
  }
  return weeklyVal;
}

function deriveBadgeFromGroups(
  groups: BadgeQuotaGroups,
  preferredKeys?: readonly string[],
): { label: string; tone: "ok" | "low" | "exhausted" } | null {
  const targetGroup = selectBadgeGroup(groups, preferredKeys);
  if (!targetGroup) return null;

  const w5hVal = fiveHourRemainingFromGroups(groups, preferredKeys);
  let weeklyVal: number | null = null;
  let fallbackVal: number | null = null;

  for (const w of targetGroup.windows) {
    const val = remainingPercent(w.remaining);
    if (val === null) continue;
    fallbackVal = fallbackVal === null ? val : Math.min(fallbackVal, val);
    if (isWeeklyWindowToken(w.label)) {
      weeklyVal = weeklyVal === null ? val : Math.min(weeklyVal, val);
    }
  }

  if (weeklyVal !== null && weeklyVal <= 0) {
    return { label: "周 0%", tone: "exhausted" };
  }
  if (w5hVal !== null && w5hVal <= 0) {
    return { label: "0%", tone: "exhausted" };
  }
  if (weeklyVal !== null && weeklyVal <= WEEKLY_BADGE_ALERT_THRESHOLD) {
    return { label: `周 ${formatBadgePercent(weeklyVal)}`, tone: "low" };
  }
  if (w5hVal !== null) {
    return { label: formatBadgePercent(w5hVal), tone: w5hVal <= 20 ? "low" : "ok" };
  }
  if (weeklyVal !== null) {
    return { label: `周 ${formatBadgePercent(weeklyVal)}`, tone: "ok" };
  }
  if (fallbackVal !== null) {
    return {
      label: formatBadgePercent(fallbackVal),
      tone: fallbackVal <= 0 ? "exhausted" : fallbackVal <= 20 ? "low" : "ok",
    };
  }
  return null;
}

export type SidebarQuotaBadge = {
  label: string;
  tone: "ok" | "low" | "exhausted" | "stale";
  cached?: boolean;
  staleReason?: string;
};

/**
 * Derives a compact percentage badge for the sidebar navigation item from verified active quota,
 * showing 5-hour remaining quota by default and switching to a weekly alert only when weekly quota
 * is exhausted or within the <=1% alert threshold. Cached fallbacks are bounded by
 * BADGE_CACHE_MAX_AGE_MS and reset boundaries; beyond that a neutral placeholder is shown.
 */
export function activePrimaryQuotaBadge(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "activeQuotaGroups"> | null,
  now = Date.now(),
): SidebarQuotaBadge | null {
  if (!snapshot) return null;
  return deriveActiveQuotaBadge(snapshot, deriveBadgeFromGroups, {}, "--", now);
}

function accountQuotaBadgeGroups(
  windows: readonly { label: string; remaining: number | null; resetAt: string | null }[],
): { name: string; windows: BadgeWindow[] }[] {
  return groupAccountQuotaWindows(windows).map((g) => ({
    name: g.fullName,
    windows: [
      ...(g.w5h ? [{ label: "5h", remaining: g.w5h.remaining, resetAt: g.w5h.resetAt }] : []),
      ...(g.weekly ? [{ label: "weekly", remaining: g.weekly.remaining, resetAt: g.weekly.resetAt }] : []),
    ],
  }));
}

/**
 * Shared trust boundary for active-account sidebar badges: verified live readings first, then
 * identity-checked cached fallbacks (monitor.previous only when it belongs to the active account,
 * otherwise the active account's own stored quota). Never reads another account's data. Every
 * numeric rendering passes the same freshness/reset guard; stale or unverifiable states render a
 * neutral weakened placeholder instead of a misleading green percentage.
 */
function deriveActiveQuotaBadge<T extends { label: string; tone: string; cached?: boolean; staleReason?: string }>(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "activeQuotaGroups">,
  derive: (groups: BadgeQuotaGroups, preferredKeys?: readonly string[]) => T | null,
  options: { disconnected?: boolean; suspended?: boolean },
  neutralLabel: string,
  now: number,
): T | null {
  const activeAccount = snapshot.activeEmail
    ? snapshot.accounts.find((a) => a.email.toLowerCase() === snapshot.activeEmail!.toLowerCase())
    : undefined;
  if (!activeAccount) return null;
  const preferred = snapshot.activeQuotaGroups;
  const neutral = (staleReason: string): T =>
    ({ label: neutralLabel, tone: "stale", cached: true, staleReason }) as T;

  const live = activeQuotaPresentation(snapshot, options);
  if (live?.state === "ready") {
    // The server only reports "ready" for readings within its own freshness bound; when checkedAt
    // is present we still enforce the reset boundary against the real observation time. A missing
    // window in the live report falls through to the bounded cached fallbacks below.
    const observedMs = knownTimeMs(live.report.checkedAt) ?? now;
    const badge = derive(freshBadgeGroups(live.report.groups, observedMs, now), preferred);
    if (badge) return options.disconnected ? { ...badge, cached: true } : badge;
  }
  if (displayedUnavailability(activeAccount)) {
    return neutral("账号存在待处理限制，额度待核实");
  }
  if (live?.state === "unverified") {
    return neutral("额度读数与当前登录尚待核对");
  }

  if (live?.state === "unavailable" && live.previous?.groups.length) {
    const monitorMatches = !snapshot.quotaMonitor?.accountId || snapshot.quotaMonitor.accountId === activeAccount.id;
    if (monitorMatches) {
      const observedMs = knownTimeMs(live.previous.checkedAt);
      const prevBadge = derive(freshBadgeGroups(live.previous.groups, observedMs, now), preferred);
      if (prevBadge) return { ...prevBadge, cached: true };
    }
  }

  if (activeAccount.quota?.windows.length) {
    const observedMs = knownTimeMs(activeAccount.quota.fetchedAt);
    const acctBadge = derive(freshBadgeGroups(accountQuotaBadgeGroups(activeAccount.quota.windows), observedMs, now), preferred);
    if (acctBadge) return { ...acctBadge, cached: true };
  }

  return neutral("暂无 15 分钟内的有效缓存读数，待核实");
}

export type SidebarQuotaBadges = {
  fiveHour: SidebarQuotaBadge | null;
  overallWeekly: SidebarQuotaBadge | null;
};

function deriveFiveHourBadgeFromGroups(groups: BadgeQuotaGroups, preferredKeys?: readonly string[]): SidebarQuotaBadge | null {
  const w5hVal = fiveHourRemainingFromGroups(groups, preferredKeys);
  if (w5hVal === null) return null;
  return {
    label: `5h ${formatBadgePercent(w5hVal)}`,
    tone: w5hVal <= 0 ? "exhausted" : w5hVal <= 20 ? "low" : "ok",
  };
}

const WEEKLY_BADGE_STALE_REASON = "暂无 90 分钟内的全账号有效周读数，待核实";

/**
 * Derives the right-hand sidebar badge: the all-account arithmetic mean of weekly remaining
 * quota for the active model group, taken from `weeklyQuotaSummaryPresentation` — the same
 * figure as the accounts screen's「全账号周剩余额度汇总」card. Group selection mirrors the
 * left badge (active-model-group demand, then gemini, then the first group). Samples older than
 * WEEKLY_SUMMARY_MAX_AGE_MS (90min) or already reset-crossed are excluded there; when accounts
 * exist but none yields a valid weekly sample, a neutral stale badge replaces any number.
 * With no accounts at all there is nothing to summarise.
 */
function deriveOverallWeeklyBadge(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "quotaRefresh" | "activeQuotaGroups">,
  now: number,
  options: { disconnected?: boolean; suspended?: boolean },
): SidebarQuotaBadge | null {
  if (snapshot.accounts.length === 0) return null;
  const summary = weeklyQuotaSummaryPresentation(snapshot, now, options);
  if (!summary || summary.groups.length === 0) {
    return { label: "周 --", tone: "stale", cached: true, staleReason: WEEKLY_BADGE_STALE_REASON };
  }
  const primaryGroup = selectBadgeGroup(
    summary.groups.map((group) => ({ name: group.label, group })),
    snapshot.activeQuotaGroups,
  )?.group ?? summary.groups[0]!;
  const value = primaryGroup.remainingPercent;
  return {
    label: `周 ${formatBadgePercent(value)}`,
    tone: value <= 5 ? "exhausted" : value <= 20 ? "low" : "ok",
    ...(options.disconnected || !primaryGroup.usesLiveActive ? { cached: true } : {}),
  };
}

/**
 * Derives the paired sidebar trailing badges (plan A). The LEFT badge is the current active
 * account's 5-hour remaining quota, read through the active-account trust boundary (live
 * reading first, then identity-checked caches bounded by BADGE_CACHE_MAX_AGE_MS). The RIGHT
 * badge is the all-account arithmetic mean of weekly remaining quota for the active model
 * group — the same figure as the accounts screen's「全账号周剩余额度汇总」card — bounded by
 * the 90-minute weekly sample window. Both follow the active model-group demand
 * (`activeQuotaGroups`) for group selection, and neither renders a stale or reset-crossed
 * number.
 */
export function sidebarQuotaBadges(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "quotaRefresh" | "activeQuotaGroups"> | null,
  now = Date.now(),
  options: { disconnected?: boolean; suspended?: boolean } = {},
): SidebarQuotaBadges {
  if (!snapshot) return { fiveHour: null, overallWeekly: null };
  return {
    fiveHour: deriveActiveQuotaBadge(snapshot, deriveFiveHourBadgeFromGroups, options, "5h --", now),
    overallWeekly: deriveOverallWeeklyBadge(snapshot, now, options),
  };
}
