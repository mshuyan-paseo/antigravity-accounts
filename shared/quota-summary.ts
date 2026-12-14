/**
 * Single authority for quota summary derivation (plan A1). Zero React/Node dependencies: only
 * pure functions over the shared snapshot contract, so the server UsageSource and the client
 * sidebar render the exact same figures. `client/view-state.ts` re-exports the moved symbols
 * and keeps every original export signature and behavior unchanged.
 */
import { displayedUnavailability } from "./account-health.ts";
import type { Snapshot } from "./contracts.ts";

export function remainingPercent(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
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
  account: Snapshot["accounts"][number], report: NonNullable<Snapshot["quotaRefresh"]> | undefined, now: number,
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

/**
 * Account-list weekly window recognition: the single authority shared by the accounts screen
 * sorting logic and the weekly samples above. Accepts `Group · weekly` style labels as well as
 * bare `weekly` / `周` window tokens; the window part after the last `·` decides recognition.
 */
export function isWeeklyAccountWindowLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  const sep = trimmed.lastIndexOf("·");
  const windowPart = (sep !== -1 ? trimmed.slice(sep + 1) : trimmed).trim();
  return isWeeklyWindowToken(windowPart);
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

export function normalizeTierLabel(tier?: string): string | undefined {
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

type ReadingWindow = { label: string; remaining: number | null; resetAt: string | null };
type ReadingGroups = readonly { name: string; windows: readonly ReadingWindow[] }[];

/** One accepted weekly reading; `stale` marks a cache fallback that outlived the freshness window. */
type WeeklySampleRow = {
  key: string;
  label: string;
  remaining: number;
  fetchedAt?: string;
  tier?: string;
  live: boolean;
  stale: boolean;
};

type WeeklyGroupBucket = { key: string; label: string; samples: WeeklySampleRow[] };

function weeklyRow(
  key: string, label: string, remaining: number, fetchedAt: string | null | undefined,
  tier: string | undefined, live: boolean, stale: boolean,
): WeeklySampleRow {
  return {
    key, label, remaining,
    ...(fetchedAt ? { fetchedAt } : {}),
    ...(tier ? { tier } : {}),
    live, stale,
  };
}

/** Fresh weekly rows from monitor groups: exactly one weekly window, inside the age/reset guard. */
function freshWeeklyRowsFromGroups(
  groups: ReadingGroups, checkedAt: string | undefined, tier: string | undefined, now: number,
): WeeklySampleRow[] {
  const rows: WeeklySampleRow[] = [];
  for (const group of groups) {
    const matching = group.windows.filter((window) => isWeeklyWindowToken(window.label));
    if (matching.length !== 1) continue;
    const window = matching[0]!;
    if (!isValidWeeklySample(window.remaining, window.resetAt, checkedAt, now)) continue;
    const display = group.name.trim() || "周额度";
    rows.push(weeklyRow(display.toLowerCase(), display, window.remaining, checkedAt, tier, true, false));
  }
  return rows;
}

/** Fresh weekly rows from an account's flat windows, grouped exactly like the accounts screen does. */
function freshWeeklyRowsFromAccountWindows(
  windows: readonly ReadingWindow[], fetchedAt: string | undefined, tier: string | undefined, now: number,
): WeeklySampleRow[] {
  const perAccount = new Map<string, { label: string; windows: ReadingWindow[] }>();
  for (const window of windows) {
    const parsed = parseAccountWeeklyLabel(window.label);
    if (!parsed) continue;
    let entry = perAccount.get(parsed.key);
    if (!entry) {
      entry = { label: parsed.label, windows: [] };
      perAccount.set(parsed.key, entry);
    }
    entry.windows.push(window);
  }
  const rows: WeeklySampleRow[] = [];
  for (const [key, entry] of perAccount) {
    if (entry.windows.length !== 1) continue;
    const window = entry.windows[0]!;
    if (!isValidWeeklySample(window.remaining, window.resetAt, fetchedAt, now)) continue;
    rows.push(weeklyRow(key, entry.label, window.remaining, fetchedAt, tier, false, false));
  }
  return rows;
}

/** Cache weekly rows from monitor groups: any valid percentage survives, lowest reading is the bottleneck. */
function cachedWeeklyRowsFromGroups(
  groups: ReadingGroups, checkedAt: string | undefined, tier: string | undefined,
): WeeklySampleRow[] {
  const rows: WeeklySampleRow[] = [];
  for (const group of groups) {
    let value: number | null = null;
    for (const window of group.windows) {
      if (!isWeeklyWindowToken(window.label)) continue;
      const val = remainingPercent(window.remaining);
      if (val !== null && (value === null || val < value)) value = val;
    }
    if (value === null) continue;
    const display = group.name.trim() || "周额度";
    rows.push(weeklyRow(display.toLowerCase(), display, value, checkedAt, tier, false, true));
  }
  return rows;
}

/** Cache weekly rows from an account's flat windows; still grouped by the same label parser. */
function cachedWeeklyRowsFromAccountWindows(
  windows: readonly ReadingWindow[], fetchedAt: string | undefined, tier: string | undefined,
): WeeklySampleRow[] {
  const perAccount = new Map<string, { label: string; lowest: number }>();
  for (const window of windows) {
    const parsed = parseAccountWeeklyLabel(window.label);
    if (!parsed) continue;
    const val = remainingPercent(window.remaining);
    if (val === null) continue;
    const entry = perAccount.get(parsed.key);
    if (!entry) perAccount.set(parsed.key, { label: parsed.label, lowest: val });
    else entry.lowest = Math.min(entry.lowest, val);
  }
  return [...perAccount].map(([key, entry]) =>
    weeklyRow(key, entry.label, entry.lowest, fetchedAt, tier, false, true));
}

function bucketWeeklyRows(rows: readonly WeeklySampleRow[]): WeeklyGroupBucket[] {
  const byGroup = new Map<string, WeeklyGroupBucket>();
  for (const row of rows) {
    let bucket = byGroup.get(row.key);
    if (!bucket) {
      bucket = { key: row.key, label: row.label, samples: [] };
      byGroup.set(row.key, bucket);
    }
    bucket.samples.push(row);
  }
  return [...byGroup.values()].sort((a, b) => {
    const order = groupSortPriority(a.key) - groupSortPriority(b.key);
    return order !== 0 ? order : a.label.localeCompare(b.label);
  });
}

function summarizeWeeklyBuckets(
  buckets: readonly WeeklyGroupBucket[], totalAccounts: number, excludedUnavailable: number,
): WeeklyQuotaGroupSummary[] {
  return buckets.map((bucket) => {
    const count = bucket.samples.length;
    const remainingSum = bucket.samples.reduce((sum, sample) => sum + sample.remaining, 0);
    const consumedSum = bucket.samples.reduce((sum, sample) => sum + (100 - sample.remaining), 0);
    const remainingVal = Math.min(100, Math.max(0, remainingSum / count));
    const consumedVal = Math.min(100, Math.max(0, consumedSum / count));
    const tiers = [...new Set(bucket.samples.map((sample) => sample.tier).filter((tier): tier is string => Boolean(tier)))]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let oldestFetchedAt: string | undefined;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const sample of bucket.samples) {
      if (!sample.fetchedAt) continue;
      const ms = Date.parse(sample.fetchedAt);
      if (Number.isFinite(ms) && ms < oldestMs) {
        oldestMs = ms;
        oldestFetchedAt = sample.fetchedAt;
      }
    }
    return {
      key: bucket.key,
      label: bucket.label,
      consumedPercent: consumedVal,
      remainingPercent: remainingVal,
      includedAccounts: count,
      excludedMissingOrStale: Math.max(0, totalAccounts - excludedUnavailable - count),
      tiers,
      hasMixedTiers: tiers.length > 1,
      usesLiveActive: bucket.samples.some((sample) => sample.live),
      ...(oldestFetchedAt ? { oldestFetchedAt } : {}),
    };
  });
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

  const rows: WeeklySampleRow[] = [];
  for (const account of snapshot.accounts) {
    if (displayedUnavailability(account)) continue;
    const tier = normalizeTierLabel(account.subscriptionTier);
    if (liveMonitor && liveMonitor.accountId === account.id) {
      rows.push(...freshWeeklyRowsFromGroups(liveMonitor.report.groups, liveMonitor.report.checkedAt, tier, now));
      continue;
    }

    const refresh = options.disconnected ? undefined : accountQuotaRefreshPresentation(account, snapshot.quotaRefresh, now);
    if (refresh?.status === "failed" && !refresh.previousAt) continue;
    if (!account.quota?.windows.length) continue;
    rows.push(...freshWeeklyRowsFromAccountWindows(account.quota.windows, account.quota.fetchedAt, tier, now));
  }

  const groups = summarizeWeeklyBuckets(bucketWeeklyRows(rows), totalAccounts, excludedUnavailable);

  return {
    totalAccounts,
    excludedNeedsAuth,
    excludedUnavailable,
    groups,
    disconnected: Boolean(options.disconnected),
  };
}

export interface GroupedQuotaItem {
  key: string;
  shortName: string;
  fullName: string;
  w5h?: { remaining: number | null; resetAt: string | null };
  weekly?: { remaining: number | null; resetAt: string | null };
}

function shortGroupLabel(fullName: string): string {
  const lower = fullName.trim().toLowerCase();
  if (lower.includes("gemini") && !lower.includes("claude") && !lower.includes("gpt")) return "Gemini";
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("3p")) return "Claude / GPT";
  return fullName.trim() || "默认模型";
}

function isFiveHourWindowToken(value: string): boolean {
  return /^(?:5h|5小时)$/i.test(value.trim());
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

const WEEKLY_BADGE_ALERT_THRESHOLD = 1;
/** Cached badge readings older than this (or reset-crossed) render a neutral placeholder, never a number. */
export const BADGE_CACHE_MAX_AGE_MS = 15 * 60_000;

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

/**
 * Cache fallback for badges: unlike freshBadgeGroups it never drops a window for age (15min) or a
 * crossed reset boundary, so a number that was once observed stays visible. Only a crossed/unknown
 * reset time is cleared, preventing an already-elapsed countdown from being rendered as upcoming.
 */
function cachedBadgeGroups(groups: BadgeQuotaGroups, now: number): BadgeQuotaGroups {
  return groups
    .map((g) => ({
      name: g.name,
      windows: g.windows
        .filter((w) => remainingPercent(w.remaining) !== null)
        .map((w) => {
          const resetMs = knownTimeMs(w.resetAt);
          return {
            ...w,
            resetAt: resetMs !== null && resetMs > now ? (w.resetAt ?? null) : null,
          };
        }),
    }))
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

/** Observation context handed to derive callbacks so structured summaries can report observedAt. */
type ActiveQuotaMeta = { observedAt: string | null };

/**
 * Shared trust boundary for active-account quota derivation: verified live readings first, then
 * identity-checked cached fallbacks (monitor.previous only when it belongs to the active account,
 * otherwise the active account's own stored quota). Never reads another account's data. Every
 * numeric rendering passes the same freshness/reset guard; stale or unverifiable states render a
 * neutral weakened placeholder instead of a misleading green percentage.
 */
function deriveActiveQuota<T extends { tone: string; cached?: boolean; staleReason?: string }>(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "activeQuotaGroups">,
  derive: (groups: BadgeQuotaGroups, preferredKeys?: readonly string[], meta?: ActiveQuotaMeta) => T | null,
  options: { disconnected?: boolean; suspended?: boolean },
  neutral: (staleReason: string) => T,
  now: number,
): T | null {
  const activeAccount = snapshot.activeEmail
    ? snapshot.accounts.find((a) => a.email.toLowerCase() === snapshot.activeEmail!.toLowerCase())
    : undefined;
  if (!activeAccount) return null;
  const preferred = snapshot.activeQuotaGroups;

  const live = activeQuotaPresentation(snapshot, options);
  if (live?.state === "ready") {
    // The server only reports "ready" for readings within its own freshness bound; when checkedAt
    // is present we still enforce the reset boundary against the real observation time. A missing
    // window in the live report falls through to the bounded cached fallbacks below.
    const observedMs = knownTimeMs(live.report.checkedAt) ?? now;
    const badge = derive(freshBadgeGroups(live.report.groups, observedMs, now), preferred, { observedAt: live.report.checkedAt ?? null });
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
      const prevBadge = derive(freshBadgeGroups(live.previous.groups, observedMs, now), preferred, { observedAt: live.previous.checkedAt });
      if (prevBadge) return { ...prevBadge, cached: true };
    }
  }

  if (activeAccount.quota?.windows.length) {
    const observedMs = knownTimeMs(activeAccount.quota.fetchedAt);
    const acctBadge = derive(freshBadgeGroups(accountQuotaBadgeGroups(activeAccount.quota.windows), observedMs, now), preferred, { observedAt: activeAccount.quota.fetchedAt });
    if (acctBadge) return { ...acctBadge, cached: true };
  }

  return neutral("暂无 15 分钟内的有效缓存读数，待核实");
}

function deriveActiveQuotaBadge<T extends { label: string; tone: string; cached?: boolean; staleReason?: string }>(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "activeQuotaGroups">,
  derive: (groups: BadgeQuotaGroups, preferredKeys?: readonly string[]) => T | null,
  options: { disconnected?: boolean; suspended?: boolean },
  neutralLabel: string,
  now: number,
): T | null {
  return deriveActiveQuota(
    snapshot,
    derive,
    options,
    (staleReason): T => ({ label: neutralLabel, tone: "stale", cached: true, staleReason }) as T,
    now,
  );
}

export type SidebarQuotaBadges = {
  fiveHour: SidebarQuotaBadge | null;
  overallWeekly: SidebarQuotaBadge | null;
};

const WEEKLY_BADGE_STALE_REASON = "暂无 90 分钟内的全账号有效周读数，待核实";

/* ------------------------------------------------------------------ */
/* Structured summaries (plan A1): one authority for the native usage  */
/* source and the sidebar progress-bar entry.                          */
/* ------------------------------------------------------------------ */

export type QuotaSummaryTone = "ok" | "low" | "exhausted" | "stale";

export type FiveHourQuotaSummary = {
  remainingPercent: number | null;
  /** ISO reset time; invalid Unix-epoch (<= 0) readings are normalized to null. */
  resetsAt: string | null;
  observedAt: string | null;
  groupLabel: string | null;
  tone: QuotaSummaryTone;
  cached: boolean;
  staleReason?: string;
};

export type OverallWeeklyQuotaSummary = {
  remainingPercent: number | null;
  validCount: number;
  totalCount: number;
  observedAt: string | null;
  groupLabel: string | null;
  tone: QuotaSummaryTone;
  cached: boolean;
  staleReason?: string;
};

export type QuotaSummaries = {
  fiveHour: FiveHourQuotaSummary | null;
  overallWeekly: OverallWeeklyQuotaSummary | null;
};

function deriveFiveHourSummaryFromGroups(
  groups: BadgeQuotaGroups,
  preferredKeys?: readonly string[],
  meta?: ActiveQuotaMeta,
): FiveHourQuotaSummary | null {
  const targetGroup = selectBadgeGroup(groups, preferredKeys);
  if (!targetGroup) return null;
  let value: number | null = null;
  let resetAt: string | null = null;
  for (const w of targetGroup.windows) {
    if (!isFiveHourWindowToken(w.label)) continue;
    const val = remainingPercent(w.remaining);
    if (val === null) continue;
    if (value === null || val < value) {
      value = val;
      resetAt = knownTimeMs(w.resetAt) !== null ? (w.resetAt ?? null) : null;
    }
  }
  if (value === null) return null;
  return {
    remainingPercent: value,
    resetsAt: resetAt,
    observedAt: meta?.observedAt ?? null,
    groupLabel: targetGroup.name.trim() || null,
    tone: value <= 0 ? "exhausted" : value <= 20 ? "low" : "ok",
    cached: false,
  };
}

function deriveFiveHourBadgeFromGroups(groups: BadgeQuotaGroups, preferredKeys?: readonly string[]): SidebarQuotaBadge | null {
  const summary = deriveFiveHourSummaryFromGroups(groups, preferredKeys);
  if (!summary || summary.remainingPercent === null) return null;
  return {
    label: `5h ${formatBadgePercent(summary.remainingPercent)}`,
    tone: summary.tone,
  };
}

/**
 * Five-hour summary for the structured quotaSummaries contract: fresh readings first (unchanged
 * trust boundary), then — only for the SAME active account — the last observed number when the
 * fresh path yielded none (refresh failure, offline, >15min idle, or a just-crossed reset point).
 * The cached figure keeps `primary.staleReason` so the server can tell "showing stale cache" from
 * "fresh" and run a bounded self-heal, while the UI never loses the 5h entry.
 */
function deriveFiveHourSummaryWithCacheFallback(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "activeQuotaGroups">,
  options: { disconnected?: boolean; suspended?: boolean },
  now: number,
): FiveHourQuotaSummary | null {
  const primary = deriveActiveQuota(
    snapshot,
    deriveFiveHourSummaryFromGroups,
    options,
    (staleReason): FiveHourQuotaSummary => ({
      remainingPercent: null, resetsAt: null, observedAt: null, groupLabel: null,
      tone: "stale", cached: true, staleReason,
    }),
    now,
  );
  if (!primary || primary.remainingPercent !== null) return primary;

  const activeAccount = snapshot.activeEmail
    ? snapshot.accounts.find((a) => a.email.toLowerCase() === snapshot.activeEmail!.toLowerCase())
    : undefined;
  if (!activeAccount) return primary;

  const live = activeQuotaPresentation(snapshot, options);
  const preferred = snapshot.activeQuotaGroups;
  const derive = (groups: BadgeQuotaGroups, observedAt: string | null): FiveHourQuotaSummary | null =>
    deriveFiveHourSummaryFromGroups(cachedBadgeGroups(groups, now), preferred, { observedAt });

  let fallback: FiveHourQuotaSummary | null = null;
  if (live?.state === "ready" && live.report.groups.length > 0) {
    fallback = derive(live.report.groups, live.report.checkedAt ?? null);
  }
  if ((!fallback || fallback.remainingPercent === null) && live?.state === "unavailable" && live.previous?.groups.length) {
    const monitorMatches = !snapshot.quotaMonitor?.accountId || snapshot.quotaMonitor.accountId === activeAccount.id;
    if (monitorMatches) fallback = derive(live.previous.groups, live.previous.checkedAt ?? null);
  }
  if ((!fallback || fallback.remainingPercent === null) && activeAccount.quota?.windows.length) {
    fallback = derive(accountQuotaBadgeGroups(activeAccount.quota.windows), activeAccount.quota.fetchedAt ?? null);
  }

  if (!fallback || fallback.remainingPercent === null) return primary;
  return {
    ...fallback,
    cached: true,
    ...(primary.staleReason ? { staleReason: primary.staleReason } : {}),
  };
}

type CachedWeeklyPool = {
  totalAccounts: number;
  excludedUnavailable: number;
  buckets: WeeklyGroupBucket[];
  groups: WeeklyQuotaGroupSummary[];
};

/**
 * Collects one account's weekly samples from sources already ordered by priority (fresh, live
 * monitor cache, matching monitor.previous, stored quota). A group key is taken at most once per
 * account, so one account can never contribute two samples to the same weekly group.
 */
function collectAccountWeeklyRows(sources: readonly (readonly WeeklySampleRow[])[]): WeeklySampleRow[] {
  const seen = new Set<string>();
  const rows: WeeklySampleRow[] = [];
  for (const source of sources) {
    for (const row of source) {
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      rows.push(row);
    }
  }
  return rows;
}

/**
 * All-account weekly pool with cache fallback: each usable account contributes its fresh weekly
 * samples when available and otherwise its own last observed numbers (never another account's).
 * When every account is currently unavailable, cached readings from the monitor's previous report
 * or each account's stored quota still keep the weekly figure visible.
 */
function deriveCachedWeeklyPool(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "quotaRefresh" | "activeQuotaGroups">,
  now: number,
  options: { disconnected?: boolean; suspended?: boolean },
): CachedWeeklyPool {
  const totalAccounts = snapshot.accounts.length;
  const excludedUnavailable = snapshot.accounts.filter((account) => displayedUnavailability(account)).length;
  const monitor = activeQuotaPresentation(snapshot, options);
  const liveMonitor = monitor?.state === "ready" ? monitor : null;
  const previous = snapshot.quotaMonitor?.previous;
  // Without a monitor accountId the previous report belongs to the active login only; it must
  // never be attributed to standby accounts.
  const activeAccount = snapshot.activeEmail
    ? snapshot.accounts.find((a) => a.email.toLowerCase() === snapshot.activeEmail!.toLowerCase())
    : undefined;
  const previousMatches = (accountId: string) =>
    Boolean(previous) &&
    (snapshot.quotaMonitor?.accountId
      ? snapshot.quotaMonitor.accountId === accountId
      : accountId === activeAccount?.id);
  const rows: WeeklySampleRow[] = [];

  for (const account of snapshot.accounts) {
    if (displayedUnavailability(account)) continue;
    const tier = normalizeTierLabel(account.subscriptionTier);
    const fresh: WeeklySampleRow[] = [];
    const monitorCached: WeeklySampleRow[] = [];
    if (liveMonitor && liveMonitor.accountId === account.id) {
      fresh.push(...freshWeeklyRowsFromGroups(liveMonitor.report.groups, liveMonitor.report.checkedAt, tier, now));
      monitorCached.push(...cachedWeeklyRowsFromGroups(liveMonitor.report.groups, liveMonitor.report.checkedAt, tier));
    } else {
      const refresh = options.disconnected ? undefined : accountQuotaRefreshPresentation(account, snapshot.quotaRefresh, now);
      const failedWithoutPrevious = refresh?.status === "failed" && !refresh.previousAt;
      if (!failedWithoutPrevious && account.quota?.windows.length) {
        fresh.push(...freshWeeklyRowsFromAccountWindows(account.quota.windows, account.quota.fetchedAt, tier, now));
      }
    }

    const previousCached = previous && previousMatches(account.id)
      ? cachedWeeklyRowsFromGroups(previous.groups, previous.checkedAt, tier)
      : [];
    const quotaCached = account.quota?.windows.length
      ? cachedWeeklyRowsFromAccountWindows(account.quota.windows, account.quota.fetchedAt, tier)
      : [];

    rows.push(...collectAccountWeeklyRows([fresh, monitorCached, previousCached, quotaCached]));
  }

  if (rows.length === 0) {
    for (const account of snapshot.accounts) {
      const tier = normalizeTierLabel(account.subscriptionTier);
      const previousCached = previous && previousMatches(account.id)
        ? cachedWeeklyRowsFromGroups(previous.groups, previous.checkedAt, tier)
        : [];
      const quotaCached = account.quota?.windows.length
        ? cachedWeeklyRowsFromAccountWindows(account.quota.windows, account.quota.fetchedAt, tier)
        : [];
      rows.push(...collectAccountWeeklyRows([previousCached, quotaCached]));
    }
  }

  const buckets = bucketWeeklyRows(rows);
  return {
    totalAccounts,
    excludedUnavailable,
    buckets,
    groups: summarizeWeeklyBuckets(buckets, totalAccounts, excludedUnavailable),
  };
}

/**
 * Structured all-account weekly summary: the same primary-group figure as the accounts screen's
 *「全账号周剩余额度汇总」card, with sample counts for the usage panel details. `allowStaleCache`
 * is used by the structured contract that must never hide a known number; the legacy badge path
 * keeps the strict 90-minute window. When accounts exist but no sample exists at all, a neutral
 * stale summary replaces any number.
 */
function deriveOverallWeeklySummary(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "quotaRefresh" | "activeQuotaGroups">,
  now: number,
  options: { disconnected?: boolean; suspended?: boolean },
  allowStaleCache = false,
): OverallWeeklyQuotaSummary | null {
  if (snapshot.accounts.length === 0) return null;
  if (allowStaleCache) {
    const pool = deriveCachedWeeklyPool(snapshot, now, options);
    const neutral = (total: number): OverallWeeklyQuotaSummary => ({
      remainingPercent: null,
      validCount: 0,
      totalCount: total,
      observedAt: null,
      groupLabel: null,
      tone: "stale",
      cached: true,
      staleReason: WEEKLY_BADGE_STALE_REASON,
    });
    if (pool.groups.length === 0) return neutral(pool.totalAccounts);
    const primaryGroup = selectBadgeGroup(
      pool.groups.map((group) => ({ name: group.label, group })),
      snapshot.activeQuotaGroups,
    )?.group ?? pool.groups[0]!;
    const bucket = pool.buckets.find((item) => item.key === primaryGroup.key);
    const anyStale = Boolean(bucket?.samples.some((sample) => sample.stale));
    const hasFresh = Boolean(bucket?.samples.some((sample) => !sample.stale));
    const value = primaryGroup.remainingPercent;
    return {
      remainingPercent: value,
      validCount: primaryGroup.includedAccounts,
      totalCount: pool.totalAccounts,
      observedAt: primaryGroup.oldestFetchedAt ?? null,
      groupLabel: primaryGroup.label,
      tone: value <= 5 ? "exhausted" : value <= 20 ? "low" : "ok",
      cached: Boolean(options.disconnected) || !primaryGroup.usesLiveActive || anyStale,
      ...(hasFresh ? {} : { staleReason: WEEKLY_BADGE_STALE_REASON }),
    };
  }

  const summary = weeklyQuotaSummaryPresentation(snapshot, now, options);
  if (!summary || summary.groups.length === 0) {
    return {
      remainingPercent: null,
      validCount: 0,
      totalCount: summary?.totalAccounts ?? snapshot.accounts.length,
      observedAt: null,
      groupLabel: null,
      tone: "stale",
      cached: true,
      staleReason: WEEKLY_BADGE_STALE_REASON,
    };
  }
  const primaryGroup = selectBadgeGroup(
    summary.groups.map((group) => ({ name: group.label, group })),
    snapshot.activeQuotaGroups,
  )?.group ?? summary.groups[0]!;
  const value = primaryGroup.remainingPercent;
  return {
    remainingPercent: value,
    validCount: primaryGroup.includedAccounts,
    totalCount: summary.totalAccounts,
    observedAt: primaryGroup.oldestFetchedAt ?? null,
    groupLabel: primaryGroup.label,
    tone: value <= 5 ? "exhausted" : value <= 20 ? "low" : "ok",
    cached: Boolean(options.disconnected) || !primaryGroup.usesLiveActive,
  };
}

function deriveOverallWeeklyBadge(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "quotaRefresh" | "activeQuotaGroups">,
  now: number,
  options: { disconnected?: boolean; suspended?: boolean },
): SidebarQuotaBadge | null {
  const summary = deriveOverallWeeklySummary(snapshot, now, options);
  if (!summary) return null;
  if (summary.remainingPercent === null || summary.tone === "stale") {
    return { label: "周 --", tone: "stale", cached: true, staleReason: summary.staleReason ?? WEEKLY_BADGE_STALE_REASON };
  }
  return {
    label: `周 ${formatBadgePercent(summary.remainingPercent)}`,
    tone: summary.tone,
    ...(summary.cached ? { cached: true } : {}),
  };
}

/**
 * Structured quota summaries shared by the native UsageSource (server) and the sidebar
 * progress-bar entry (client). Fresh readings are preferred, then the last known numbers act as an
 * unbounded cache fallback: the five-hour figure stays bound to the active account's own identity
 * (live, monitor.previous, or stored quota) and the weekly figure keeps every account's cached
 * weekly sample. A fallback keeps `staleReason` when the fresh path could not produce a reading, so
 * the server can still run a bounded self-heal while the UI never loses an entry.
 */
export function quotaSummaries(
  snapshot: Pick<Snapshot, "accounts" | "activeEmail" | "quotaMonitor" | "quotaRefresh" | "activeQuotaGroups"> | null,
  now = Date.now(),
  options: { disconnected?: boolean; suspended?: boolean } = {},
): QuotaSummaries {
  if (!snapshot) return { fiveHour: null, overallWeekly: null };
  return {
    fiveHour: deriveFiveHourSummaryWithCacheFallback(snapshot, options, now),
    overallWeekly: deriveOverallWeeklySummary(snapshot, now, options, true),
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