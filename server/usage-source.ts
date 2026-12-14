/**
 * Native Paseo usage source for the Antigravity account pool (plan A1).
 *
 * Pure logic + a thin injectable adapter so the whole source is unit-testable without the real
 * backend. One fixed account key ("antigravity-pool") survives automatic/manual account switches,
 * keeping the user's pinned usage state stable. Automatic fetch cycles NEVER add vendor requests:
 * they read the in-memory quota snapshot. A fetch arriving sooner than the automatic cadence is a
 * user-triggered manual refresh and may run ONE gentle single-account recheck, guarded by
 * observation freshness, plugin busy state, a 30s cooldown and an 8s wait cap. Separately, when the
 * first fetch / an automatic cycle sees a missing or cache-only five-hour reading (startup race,
 * >15min idle, crossed reset, earlier refresh failure), it runs ONE bounded stale-five-hour
 * self-heal through the shared per-account read (55s+ cadence, its own 120s cooldown, 8s cap,
 * abort on timeout). Busy/timeout/failure all fall back silently to the current snapshot, and
 * `quotaSummaries` keeps serving the last known numbers, so the usage panel is never blocked and
 * never loses the 5h/weekly entries.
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
/** Minimum spacing between automatic stale-5h self-healing reads (bounds idle vendor polls). */
export const STALE_FIVE_HOUR_HEAL_COOLDOWN_MS = 120_000;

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
  /** Gentle single-account refresh; undefined when no read could be started (locked/backoff/in-flight). */
  recheckAccount: (accountId: string, signal?: AbortSignal) => Promise<void> | undefined;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
}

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
 * Both windows set `summary: true`, so the host's native top `UsageSidebarItem` shows the current
 * account's five-hour quota (`5h`) and the all-accounts weekly quota (`wk`) by default; the usage
 * panel still shows them with reset countdown and used/remaining.
 */
export function buildUsageReport(snapshot: Snapshot, now = Date.now()): UsageReport {
  const { fiveHour, overallWeekly } = quotaSummaries(snapshot, now);
  const windows: UsageWindow[] = [];
  if (fiveHour && fiveHour.remainingPercent !== null) {
    const usedPct = clamp0_100(100 - fiveHour.remainingPercent);
    windows.push(windowFromUsedPct({
      id: "active_five_hour",
      label: "当前账号 5 小时",
      shortLabel: "5h",
      summary: true,
      utilizationPct: usedPct,
      durationSeconds: 5 * 3600,
      resetsAt: fiveHour.resetsAt,
      tone: toneFromUsedPct(usedPct),
    }));
  }
  if (overallWeekly && overallWeekly.remainingPercent !== null) {
    const usedPct = clamp0_100(100 - overallWeekly.remainingPercent);
    windows.push(windowFromUsedPct({
      id: "pool_weekly",
      label: "所有账号周额度",
      shortLabel: "wk",
      summary: true,
      utilizationPct: usedPct,
      durationSeconds: 7 * 86400,
      resetsAt: null,
      tone: toneFromUsedPct(usedPct),
    }));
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
  let lastFetchAt = 0;
  let lastGentleRecheckAt = 0;
  let lastStaleHealAt = 0;

  /**
   * Waits for a started read up to the gentle cap. The injected `delay` keeps the original test
   * fixtures observing exactly one 8s delay; without it a real unref'd timer is always cleared so
   * no handle outlives the wait. Returns true when the cap won (the caller aborts the read).
   */
  async function awaitWithTimeout(task: Promise<void>): Promise<boolean> {
    const settled = task.then(() => "done" as const, () => "done" as const);
    if (deps.delay) {
      const timedOut = deps.delay(GENTLE_RECHECK_TIMEOUT_MS).then(() => "timeout" as const);
      return (await Promise.race([settled, timedOut])) === "timeout";
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), GENTLE_RECHECK_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return (await Promise.race([settled, timedOut])) === "timeout";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * One bounded, silent gentle recheck of the active account. `manual` keeps the observation
   * freshness guard; `stale-five-hour` instead runs the first fetch / automatic cycle that found no
   * fresh 5h reading, with its own longer cooldown so idle hosts cannot poll the vendor.
   */
  async function gentleRecheck(current: number, mode: "manual" | "stale-five-hour"): Promise<boolean> {
    const active = deps.activeAccount();
    if (!active || deps.isBusy()) return false;
    if (current - lastGentleRecheckAt < GENTLE_RECHECK_COOLDOWN_MS) return false;
    if (mode === "manual") {
      const observedAt = deps.activeObservedAt();
      if (observedAt > 0 && current - observedAt <= ACTIVE_OBSERVATION_STALE_MS) return false;
    } else if (lastStaleHealAt > 0 && current - lastStaleHealAt < STALE_FIVE_HOUR_HEAL_COOLDOWN_MS) {
      // `lastStaleHealAt === 0` must not block: the very first fetch may run on a low test clock.
      return false;
    }
    const controller = new AbortController();
    const task = deps.recheckAccount(active.id, controller.signal);
    if (!task) return false;
    lastGentleRecheckAt = current;
    if (mode === "stale-five-hour") lastStaleHealAt = current;
    const timedOut = await awaitWithTimeout(task);
    if (timedOut) controller.abort();
    return true;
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
        const manual = lastFetchAt > 0 && current - lastFetchAt < AUTO_FETCH_MIN_GAP_MS;
        lastFetchAt = current;
        let rechecked = false;
        if (manual) rechecked = await gentleRecheck(current, "manual");
        let snapshot = await deps.readSnapshot();
        // First fetch and automatic cycles: when the active 5h reading is missing or only served
        // from cache (startup race, >15min idle, crossed reset, earlier failure), heal once.
        const checkedAt = now();
        if (!rechecked) {
          const initial = quotaSummaries(snapshot, checkedAt);
          if (initial.fiveHour && (initial.fiveHour.remainingPercent === null || Boolean(initial.fiveHour.staleReason))) {
            if (await gentleRecheck(checkedAt, "stale-five-hour")) snapshot = await deps.readSnapshot();
          }
        }
        return buildUsageReport(snapshot, now());
      } catch {
        // The usage panel must never be blocked by an unexpected read failure.
        return unavailable({ kind: "no_quota", detail: "额度读取暂时不可用，可在 Antigravity 账号页刷新。" });
      }
    },
  };
}