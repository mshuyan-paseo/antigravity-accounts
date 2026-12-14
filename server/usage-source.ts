/**
 * Native Paseo usage source for the Antigravity account pool (plan A1).
 *
 * Pure logic + a thin injectable adapter so the whole source is unit-testable without the real
 * backend. One fixed account key ("antigravity-pool") survives automatic/manual account switches,
 * keeping the user's pinned usage state stable. Automatic fetch cycles NEVER add vendor requests:
 * they read the in-memory quota snapshot. Only a user-triggered manual refresh (a fetch arriving
 * sooner than the automatic cadence) may trigger ONE gentle single-account recheck, guarded by
 * observation freshness, plugin busy state, a 30s cooldown and an 8s wait cap; busy/timeout/failure
 * all fall back silently to the current snapshot so the usage panel is never blocked.
 */
import { z } from "zod";
import {
  toneFromUsedPct, unavailable, windowFromUsedPct,
  type UsageAccount, type UsageDetail, type UsageReport, type UsageScope,
  type UsageSourceRegistration, type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import type { Snapshot } from "../shared/contracts.ts";
import { normalizeTierLabel, quotaSummaries } from "../shared/quota-summary.ts";

export const USAGE_SOURCE_ID = "antigravity-accounts";
/** Constant across account switches so pinned/focused usage state is never lost. */
export const POOL_ACCOUNT_KEY = "antigravity-pool";

/** Fetches at least this far apart are automatic cycles (cacheTtlMs is 60s): zero external reads. */
export const AUTO_FETCH_MIN_GAP_MS = 55_000;
/** A manual refresh only rechecks the active account when its observation is older than this. */
export const ACTIVE_OBSERVATION_STALE_MS = 30_000;
/** Minimum spacing between two usage-source-triggered gentle rechecks. */
export const GENTLE_RECHECK_COOLDOWN_MS = 30_000;
/** Upper bound for waiting on the gentle recheck; on timeout the current snapshot is used. */
export const GENTLE_RECHECK_TIMEOUT_MS = 8_000;

const usageInputSchema = z.object({ mode: z.literal("pool") }).strict();

export interface AntigravityUsageSourceDeps {
  /** Resolves once plugin startup finished (account sync + login read). */
  initialized: Promise<unknown>;
  /** In-memory snapshot read; must not perform vendor network requests. */
  readSnapshot: () => Promise<Snapshot>;
  /** Currently active pool account, if the desktop login matches a saved account. */
  activeAccount: () => { id: string } | undefined;
  /** Active account's last quota observation (unix ms); 0 when there is no valid observation. */
  activeObservedAt: () => number;
  /** True while an exclusive operation / authorization / switch transaction is running. */
  isBusy: () => boolean;
  /** Gentle single-account refresh; undefined when the store already has a refresh in flight. */
  recheckAccount: (accountId: string) => Promise<void> | undefined;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}

const defaultDelay = (ms: number): Promise<void> => new Promise<void>((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref();
});

const clamp0_100 = (value: number): number => Math.min(100, Math.max(0, value));

function activeAccountOf(snapshot: Snapshot): Snapshot["accounts"][number] | undefined {
  if (!snapshot.activeEmail) return undefined;
  const lower = snapshot.activeEmail.toLowerCase();
  return snapshot.accounts.find((a) => a.email.toLowerCase() === lower);
}

/** Privacy-safe display label: custom labels verbatim, emails masked (never the raw address). */
function accountDisplayLabel(account: Snapshot["accounts"][number]): string {
  const label = account.label?.trim();
  if (label && !label.includes("@")) return label;
  const at = account.email.lastIndexOf("@");
  if (at < 1 || at === account.email.length - 1) return "已保存账号";
  const prefix = account.email.slice(0, at <= 3 ? 1 : 2);
  return `${prefix}***${account.email.slice(at)}`;
}

function poolAccountLabel(snapshot: Snapshot): string {
  const active = activeAccountOf(snapshot);
  return active ? accountDisplayLabel(active) : "Antigravity 账号池";
}

function planLabelOf(snapshot: Snapshot): string {
  const active = activeAccountOf(snapshot);
  return normalizeTierLabel(active?.subscriptionTier) ?? "Antigravity 账号池";
}

/**
 * Builds the UsageReport from one in-memory snapshot through the shared quota-summary authority.
 * Both windows stay out of the native summary bar (summary: false) so the pool never crowds the
 * built-in Claude row; the usage panel still shows them with reset countdown and used/remaining.
 */
export function buildUsageReport(snapshot: Snapshot, now = Date.now()): UsageReport {
  const { fiveHour, overallWeekly } = quotaSummaries(snapshot, now);
  const windows: UsageWindow[] = [];
  if (fiveHour && fiveHour.remainingPercent !== null) {
    const usedPct = clamp0_100(100 - fiveHour.remainingPercent);
    windows.push({
      ...windowFromUsedPct({
        id: "active_five_hour",
        label: "当前账号 5 小时",
        shortLabel: "5h",
        summary: false,
        utilizationPct: usedPct,
        durationSeconds: 5 * 3600,
        resetsAt: fiveHour.resetsAt,
        tone: toneFromUsedPct(usedPct),
      }),
      // windowFromUsedPct omits falsy summary; keep the opt-out explicit for every host version.
      summary: false,
    });
  }
  if (overallWeekly && overallWeekly.remainingPercent !== null) {
    const usedPct = clamp0_100(100 - overallWeekly.remainingPercent);
    windows.push({
      ...windowFromUsedPct({
        id: "pool_weekly",
        label: "所有账号周额度",
        shortLabel: "wk",
        summary: false,
        utilizationPct: usedPct,
        durationSeconds: 7 * 86400,
        resetsAt: null,
        tone: toneFromUsedPct(usedPct),
      }),
      summary: false,
    });
  }
  if (windows.length === 0) {
    return unavailable({
      kind: "no_quota",
      detail: fiveHour?.staleReason ?? overallWeekly?.staleReason ?? "暂无有效额度读数，可在 Antigravity 账号页刷新",
    });
  }

  const details: UsageDetail[] = [];
  const active = activeAccountOf(snapshot);
  if (active) details.push({ id: "active_account", label: "当前账号", value: accountDisplayLabel(active) });
  const groupLabel = fiveHour?.groupLabel ?? overallWeekly?.groupLabel;
  if (groupLabel) details.push({ id: "quota_group", label: "统计分组", value: groupLabel });
  if (overallWeekly) {
    details.push({ id: "pool_weekly_samples", label: "账号池有效周样本", value: `${overallWeekly.validCount}/${overallWeekly.totalCount}` });
  }
  const observedAt = fiveHour?.observedAt ?? overallWeekly?.observedAt;
  return {
    status: "available",
    planLabel: planLabelOf(snapshot),
    ...(observedAt ? { observedAt } : {}),
    windows,
    details,
  };
}

export function createAntigravityUsageSource(deps: AntigravityUsageSourceDeps): UsageSourceRegistration {
  const now = () => deps.now?.() ?? Date.now();
  const delay = deps.delay ?? defaultDelay;
  let lastFetchAt = 0;
  let lastGentleRecheckAt = 0;

  /** One bounded, silent gentle recheck of the active account for user-triggered refreshes. */
  async function gentleRecheck(current: number): Promise<void> {
    const active = deps.activeAccount();
    if (!active || deps.isBusy()) return;
    const observedAt = deps.activeObservedAt();
    if (observedAt > 0 && current - observedAt <= ACTIVE_OBSERVATION_STALE_MS) return;
    if (current - lastGentleRecheckAt < GENTLE_RECHECK_COOLDOWN_MS) return;
    const task = deps.recheckAccount(active.id);
    if (!task) return;
    lastGentleRecheckAt = current;
    // Timeout/failure never propagate: the report is always built from the current snapshot.
    await Promise.race([
      task.then(() => undefined, () => undefined),
      delay(GENTLE_RECHECK_TIMEOUT_MS),
    ]);
  }

  return {
    id: USAGE_SOURCE_ID,
    label: "Antigravity 账号池",
    icon: "icon.svg",
    // `provider` is intentionally omitted: non-built-in plugins must not reference the built-in
    // provider launch; `providers` only hints default visibility.
    providers: ["antigravity"],
    refresh: "automatic",
    cacheTtlMs: 60_000,
    input: usageInputSchema,

    async discover(scope: UsageScope): Promise<UsageAccount[]> {
      await deps.initialized;
      if (scope.kind === "session" && scope.provider !== "antigravity") return [];
      const snapshot = await deps.readSnapshot();
      if (snapshot.accounts.length === 0 && !snapshot.activeEmail) return [];
      return [{
        key: POOL_ACCOUNT_KEY,
        label: poolAccountLabel(snapshot),
        provider: "antigravity",
        input: { mode: "pool" },
      }];
    },

    async fetch(input: unknown): Promise<UsageReport> {
      try {
        if (!usageInputSchema.safeParse(input).success) {
          return unavailable({ kind: "no_quota", detail: "用量输入无效，请刷新使用情况面板。" });
        }
        const current = now();
        // A fetch sooner than the automatic cadence means the user pressed Refresh.
        const manual = current - lastFetchAt < AUTO_FETCH_MIN_GAP_MS;
        lastFetchAt = current;
        if (manual) await gentleRecheck(current);
        const snapshot = await deps.readSnapshot();
        return buildUsageReport(snapshot, current);
      } catch {
        // The usage panel must never be blocked by an unexpected read failure.
        return unavailable({ kind: "no_quota", detail: "额度读取暂时不可用，可在 Antigravity 账号页刷新。" });
      }
    },
  };
}