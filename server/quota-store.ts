import { makeUnavailable, type AccountUnavailability, type ReadFailureKind } from "../shared/account-health.ts";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Account, QuotaMonitorView, QuotaRefreshView, RefreshReadingView } from "../shared/contracts.ts";
import { awaitWithAbort } from "./await-with-abort.ts";
import { HostHealth, type HostHealthTransition, type HostHealthView } from "./host-health.ts";
import { backendAccountUnavailability, BackendError, type BackendAccount, type BackendQuota } from "./managed-backend.ts";

export type CanonicalGroupId = "gemini" | "claude-gpt" | string;

export interface WindowReading {
  remaining: number | null; // 0..1 fraction
  resetAt: number | null;   // unix ms
  observedAt: number;       // unix ms
}

export interface NormalizedGroup {
  groupId: CanonicalGroupId;
  name: string;
  w5h: WindowReading | null;
  weekly: WindowReading | null;
}

export interface NormalizedAccountQuota {
  fetchedAt: number;
  tier: string | null;
  isPro: boolean;
  forbidden: boolean;
  restricted: boolean;
  groups: NormalizedGroup[];
  modelNames: Set<string>;
}

export interface StandbySample {
  accountId: string;
  email: string;
  source: "live" | "cache" | "skipped";
  skipReason?: string;
  unavailability?: AccountUnavailability;
  quota?: NormalizedAccountQuota;
}

/**
 * Account-free summary of one election sampling round, for a single structured daemon log line.
 * `retriedSucceeded` counts accounts whose attempt failed but a later retry succeeded — the exact
 * shape that attempt-level failure lines alone used to misreport as "election failed".
 */
export interface ElectionSampleSummary {
  candidates: number;
  live: number;
  cache: number;
  skipped: number;
  retriedSucceeded: number;
  budgetExceeded: boolean;
  durationMs: number;
  /**
   * Decision-exit source marker for the cache fast-path / cooldown-skip exits, which perform no
   * live sampling. Absent for live sampling rounds so their structured log line keeps its legacy
   * byte shape (the marker is only synthesized for the previously-silent decision exits).
   */
  sampling?: "fast-path" | "cooldown";
}

const PROBE_COOLDOWN_MS = 15 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;
export const STANDBY_CACHE_MAX_AGE_MS = 15 * 60_000;
export const ACTIVE_FRESH_MAX_AGE_MS = 3 * 60_000;
const REFRESH_CONCURRENCY = 7;
// 派单 100-C AG-1（audit-98-g2 高价值优化）：选举预取并发 2→5——慢时段单账号上游读 6–8s 时
// 5 候选一波完成（单轮 ≈ 最慢单账号时延），不再三波叠加 ~18–24s；耗尽硬切关键路径与预取新鲜度同步受益。
// 250ms stagger、35s 总预算、单飞共享读、缓存回退与取消语义全部保留；同端点 refreshAll 并发 7 已在产运行，
// 各账号为独立 Google 身份、配额端点按账号独立限流，提升并发不劣化（tests/election-budget.test.ts AG-1 波次回归锁定）。
const ELECTION_CONCURRENCY = 5;
const REFRESH_STAGGER_MS = 250;
const DEFAULT_FETCH_TIMEOUT_MS = 45_000;
const REFRESH_BUDGET_MS = 40_000;
export const REFRESH_ACCOUNT_SYNC_TIMEOUT_MS = 3_000;
/**
 * Retained for signature compatibility only. Since fix-r4 review B1 the election's per-attempt timeout
 * is store-owned (SHARED_READ_ATTEMPT_TIMEOUT_MS) and the election's own wait is bounded by its total
 * budget signal, so this parameter no longer configures the shared read.
 */
const ELECTION_FETCH_TIMEOUT_MS = 30_000;
/** Total wall-clock budget for one election sampling round (same scale as the 40s refresh budget). */
export const ELECTION_TOTAL_BUDGET_MS = 35_000;
/**
 * Store-owned per-attempt timeout for the shared read (fix-r4 review B1 / C2). It must NEVER be taken
 * from a caller's remaining budget: a truncated initiator budget would otherwise be inherited by every
 * joiner and mistaken for a real upstream timeout (readFailure + scheduledBackoff). 30s is >= the largest
 * nominal per-attempt cap of the budgeted callers (refresh 27s, election 25s) and matches the historical
 * election default, so a read can still complete inside those callers' own budgets. Callers without a
 * signal bound THEIR OWN wait separately in fetchAccountQuota, preserving their historical worst case.
 */
const SHARED_READ_ATTEMPT_TIMEOUT_MS = 30_000;
/**
 * AG-03: the shared read retries only genuinely transient transport reset/EOF or HTTP 409 BUSY,
 * exactly ONCE with a bounded jittered delay. 429/5xx/TIMEOUT/EMPTY_QUOTA fail fast and are paced
 * by the per-account exponential backoff (honouring Retry-After) / the next round instead.
 * SHARED_READ_RETRIES / RETRY_BACKOFF_MS remain only the legacy no-signal caller wait-cap shape:
 * callers no longer configure the shared read's lifecycle, they only decide how long they wait.
 */
const SHARED_READ_RETRIES = 1;
const RETRY_BACKOFF_MS = [1_500, 3_500, 5_000] as const;
/** Bounded jittered delay for the single whitelisted transient retry: [base, base + jitter]. */
export const TRANSIENT_RETRY_BASE_MS = 300;
export const TRANSIENT_RETRY_JITTER_MS = 400;
/** Scheduled rounds need at least this much remaining budget to start a new attempt. */
export const SCHEDULED_MIN_ATTEMPT_BUDGET_MS = 10_000;
const TRANSIENT_RETRY_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET", "ECONNABORTED", "EPIPE", "UND_ERR_CLOSED", "UND_ERR_SOCKET", "SocketError", "EOF",
]);
const SECOND_PASS_DELAY_MS = 1_500;
const LOW_THRESHOLD = 0.10;
const EXHAUSTED_THRESHOLD = 0;
const SCHEDULED_BACKOFF_BASE_MS = 60_000;
const SCHEDULED_BACKOFF_CAP_MS = 60 * 60_000;
const ACTIVE_READ_RETRY_BASE_MS = 15_000;
const ACTIVE_READ_RETRY_CAP_MS = 2 * 60_000;
/** AG-05：scheduled 刷新同波次 ≥3 不同账号 500 触发快失败降重试；选举退避带缓存候选短等与健康主力收尾宽限。 */
export const WAVE_5XX_FAST_FAIL_THRESHOLD = 3;
export const ELECTION_BACKOFF_CANDIDATE_WAIT_MS = 3_000;
export const ELECTION_TAIL_GRACE_MS = 8_000;
const ELECTION_PRIMARY_MIN_WEEKLY = 0.20;
const ELECTION_PRIMARY_MIN_5H = 0.15;

/**
 * Failures that make a scheduled (background) re-read pointless for a while: upstream 5xx /
 * transport UNAVAILABLE, empty quota groups, rate limits and timeouts. Real account health locks
 * (needs-auth / banned / validation / restricted) are NOT backoff — they are handled by the
 * unavailability state and must stay visible to manual recheck immediately. Read-failure kinds
 * are classified BEFORE the unavailability guard so the production EMPTY_QUOTA shape (which may
 * carry diagnostic context) can never fall through into a dead branch.
 */
export function isScheduledBackoffFailure(error: unknown): boolean {
  if (!(error instanceof BackendError)) return false;
  if (error.failureKind === "EMPTY_QUOTA" || error.failureKind === "RATE_LIMITED") return true;
  if (error.unavailability) return false;
  if (error.httpStatus === 429) return true;
  // Temporary UNAVAILABLE covers 5xx, transport failures and — since environmental 401/403
  // (HTML ACL pages) are observation failures too — temporary non-structured auth rejections.
  if (error.code === "UNAVAILABLE") return error.httpStatus === undefined || error.httpStatus >= 500 || error.temporary;
  return error.code === "TIMEOUT";
}

export function scheduledBackoffDelayMs(streak: number): number {
  return Math.min(SCHEDULED_BACKOFF_CAP_MS, SCHEDULED_BACKOFF_BASE_MS * (2 ** Math.max(0, streak - 1)));
}

/** Bounded active-account read retry: 15s doubling to a 2min cap (replaces the old 30s→30min). */
export function activeReadRetryDelayMs(streak: number): number {
  return Math.min(ACTIVE_READ_RETRY_CAP_MS, ACTIVE_READ_RETRY_BASE_MS * (2 ** Math.max(0, streak - 1)));
}

/**
 * AG-03 failure-class retry dispatch. Returns "transient-once" ONLY for a real transport
 * reset/EOF (whitelisted transportCode) or BUSY; every other failure (429/5xx, TIMEOUT, semantic
 * EMPTY_QUOTA, locks, auth/config/invalid response) returns "none" so the read settles at once.
 */
export function classifyQuotaReadRetry(error: unknown): "none" | "transient-once" {
  if (!(error instanceof BackendError)) return "none";
  if (error.unavailability) return "none";
  if (error.failureKind === "EMPTY_QUOTA" || error.failureKind === "RATE_LIMITED") return "none";
  if (error.httpStatus === 429) return "none";
  if (typeof error.httpStatus === "number" && error.httpStatus >= 500) return "none";
  if (error.code === "TIMEOUT") return "none";
  if (error.code === "BUSY") return "transient-once";
  if (error.code === "UNAVAILABLE" && error.transportCode && TRANSIENT_RETRY_TRANSPORT_CODES.has(error.transportCode)) {
    return "transient-once";
  }
  return "none";
}

export interface AccountReadFailure {
  kind: ReadFailureKind;
  at: number;
  streak: number;
  nextRetryAt: number;
}

function readFailureKindOf(error: BackendError): ReadFailureKind {
  if (error.failureKind === "EMPTY_QUOTA") return "empty-quota";
  if (error.failureKind === "RATE_LIMITED" || error.httpStatus === 429) return "rate-limited";
  if (error.code === "TIMEOUT") return "timeout";
  if (error.code === "UNAVAILABLE" || error.code === "BUSY" || error.temporary) return "temporary-network";
  return "read-failed";
}

function hasQuotaReadings(quota: NormalizedAccountQuota | undefined): boolean {
  return Boolean(quota?.groups.some((g) => g.w5h !== null || g.weekly !== null));
}

export function isPaidProTier(tier?: string | null): boolean {
  return /^(?:pro|google ai pro|ultra|google ai ultra)$/i.test(tier?.trim() ?? "");
}

export function canonicalGroupId(groupName: string): CanonicalGroupId {
  const lower = groupName.trim().toLowerCase();
  if (lower.includes("gemini") && !lower.includes("claude") && !lower.includes("gpt")) return "gemini";
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("3p")) return "claude-gpt";
  return lower.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "default";
}

/**
 * Dynamically maps any model ID (including future models like gemini-4-argon or claude-opus-5-6)
 * to its quota group without requiring hardcoded model catalogs.
 */
export function resolveGroupForModel(modelId: string | undefined, availableGroups: readonly NormalizedGroup[]): CanonicalGroupId | null {
  if (!modelId) return null;
  const lower = modelId.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("opus") || lower.includes("sonnet")) {
    return availableGroups.find((g) => g.groupId === "claude-gpt")?.groupId ?? "claude-gpt";
  }
  if (lower.includes("gemini") || lower.includes("orchestrator")) {
    return availableGroups.find((g) => g.groupId === "gemini")?.groupId ?? "gemini";
  }
  return availableGroups.length === 1 ? availableGroups[0]!.groupId : null;
}

export function parseResetMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const iso = /^(\d{4})-(\d\d)-(\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value.trim());
  if (!iso) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function isWindowUsable(reading: WindowReading | null | undefined, now: number, maxAgeMs: number): reading is WindowReading & { remaining: number } {
  if (!reading || reading.remaining === null || !Number.isFinite(reading.remaining)) return false;
  if (reading.observedAt > now + 5_000 || now - reading.observedAt > maxAgeMs) return false;
  // If a known reset boundary has passed since observation, the old sample is stale (do NOT assume it refilled).
  if (reading.resetAt !== null && reading.resetAt <= now && reading.observedAt < reading.resetAt) return false;
  return true;
}

export function normalizeQuota(quota: BackendQuota, observedAtFallback: number): NormalizedAccountQuota {
  let maxObserved = 0;
  const groups: NormalizedGroup[] = quota.groups.map((group) => {
    const groupId = canonicalGroupId(group.name);
    let w5h: WindowReading | null = null;
    let weekly: WindowReading | null = null;
    for (const bucket of group.buckets) {
      if (bucket.disabled) continue;
      const win = bucket.window.trim().toLowerCase();
      const observedAt = bucket.observedAt ?? (quota.lastUpdated ? quota.lastUpdated * 1000 : observedAtFallback);
      if ((win !== "5h" && win !== "weekly") || !Number.isFinite(bucket.remainingFraction)) continue;
      maxObserved = Math.max(maxObserved, observedAt);
      const reading: WindowReading = {
        remaining: Number.isFinite(bucket.remainingFraction) ? Math.min(1, Math.max(0, bucket.remainingFraction)) : null,
        resetAt: parseResetMs(bucket.resetTime),
        observedAt,
      };
      if (win === "5h") w5h = reading;
      else if (win === "weekly") weekly = reading;
    }
    return { groupId, name: group.name, w5h, weekly };
  });

  const fetchedAt = maxObserved;
  return {
    fetchedAt,
    tier: quota.subscriptionTier,
    isPro: isPaidProTier(quota.subscriptionTier),
    forbidden: quota.forbidden,
    restricted: Boolean(quota.automationRestricted),
    groups,
    modelNames: new Set(quota.models.map((m) => m.name.trim().toLowerCase())),
  };
}

export interface QuotaReadEvent {
  account: string;
  source: "manual" | "scheduled" | "election" | "direct";
  attempt: number;
  pass?: "initial" | "recovery" | "diagnostic";
  durationMs: number;
  result: "ok" | "empty" | "restricted" | "forbidden" | "failed" | "skipped";
  reason?: string;
  httpStatus?: number;
  transportCode?: string;
}

/**
 * Quota reads run for every account on every check cycle. Successful reads and
 * skips caused by an account's known lock state repeat each cycle and are
 * already visible in the UI, so only anomalies deserve a daemon log line.
 */
export function shouldLogQuotaRead(event: QuotaReadEvent): boolean {
  if (event.result === "ok") return false;
  if (event.result === "skipped") return event.reason === "DEADLINE";
  return true;
}

function maskedAccount(email: string | undefined): string {
  return email ? "email#" + createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 10) : "unknown";
}

export interface BackendLike {
  listAccounts(timeoutMs?: number, signal?: AbortSignal): Promise<BackendAccount[]>;
  fetchQuota(accountId: string, timeoutMs?: number, signal?: AbortSignal): Promise<BackendQuota>;
  probeAccount?(accountId: string, timeoutMs?: number, signal?: AbortSignal): Promise<AccountUnavailability | undefined>;
  clearAccountForbidden?(accountId: string, timeoutMs?: number, signal?: AbortSignal): Promise<void>;
}

/**
 * Options for a single quota read. Since fix-r4 review B1 the underlying shared read is configured by
 * the STORE alone (SHARED_READ_ATTEMPT_TIMEOUT_MS / SHARED_READ_RETRIES / RETRY_BACKOFF_MS); no caller
 * parameter decides its lifecycle. `source`/`pass`/`deferHealthConfirmation` of the first caller still
 * label the shared flight (legacy attribution, harmless). `retries`/`retryDelaysMs` no longer configure
 * the shared read: for a caller WITHOUT a signal they only size that caller's OWN wait cap
 * (timeoutMs × (retries+1) + backoff sum), preserving its historical worst-case wait.
 */
export interface QuotaReadOptions {
  /** Legacy retry shape; only sizes a no-signal caller's own wait cap, never the shared read's retries. */
  retries?: number;
  /** Legacy backoff ladder; only sizes a no-signal caller's own wait cap, never the shared read. */
  retryDelaysMs?: readonly number[];
  source?: QuotaReadEvent["source"];
  pass?: QuotaReadEvent["pass"];
  signal?: AbortSignal;
  deferHealthConfirmation?: boolean;
  /**
   * Respect the shared per-account read-failure backoff (readFailure.nextRetryAt) instead
   * of issuing a fresh read. Used by live verification reads (quota-notice reconciliation
   * and resume processing) so a failure period cannot amplify into per-tick retry bursts;
   * callers keep their cached verdict / pending notice while backed off.
   */
  respectReadBackoff?: boolean;
  /** Per-attempt instrumentation (same event as onRead); used by election sampling stats. */
  onAttempt?: (event: QuotaReadEvent) => void;
}

/** One registered caller waiting on a shared read. Cancelling a waiter never cancels the underlying read. */
interface SharedReadWaiter {
  onAttempt?: (event: QuotaReadEvent) => void;
}

/**
 * A read error carries the real upstream failure the shared read had already observed when the caller's
 * OWN wait was cancelled (fix-r4 rework2 R1). A budget-truncated scheduled refresh paces backoff on this
 * real failure, never on the internal cancellation itself (I5/I6).
 */
type QuotaReadError = BackendError & { observedRealError?: BackendError };

/**
 * Per-account single-flight shared read (state model: design/antigravity-accounts.md).
 * The underlying read owns an INTERNAL AbortController; callers only cancel their own wait.
 * The read is aborted only when the last waiter leaves or the store/account is disposed.
 * Accounting settles exactly once (`settled`); late results after cancellation are discarded.
 */
interface SharedRead {
  controller: AbortController;
  task: Promise<NormalizedAccountQuota>;
  waiters: Set<SharedReadWaiter>;
  /** Buffered attempt events, replayed to late joiners so retriedSucceeded matches the owner. */
  attemptEvents: QuotaReadEvent[];
  settled: boolean;
  cancelled: boolean;
  /** dispose / account-removal: suppress ALL accounting so nothing is written for a gone account. */
  suppressAccounting: boolean;
  /** Most recent REAL upstream failure (never a synthetic cancellation timeout, never a lock). */
  lastRealError: BackendError | undefined;
  /** Settle-once cancellation accounting; invoked synchronously by #cancelSharedRead (R1) and idempotently by the task catch. */
  settleCancelled: () => void;
}

/**
 * Single source of truth for account metadata & quota across UI, Monitor, Election, and Recovery.
 */
export class QuotaStore {
  readonly #backend: BackendLike;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #onProgress?: () => void;
  readonly #onRead?: (event: QuotaReadEvent) => void;
  readonly #onFreshQuota?: (accountId: string, quota: NormalizedAccountQuota, account: BackendAccount | undefined) => void;
  readonly #onHostHealthChange?: (event: HostHealthTransition) => void;
  readonly #refreshBudgetMs: number;
  readonly #random: () => number;
  readonly #scheduledMinAttemptBudgetMs: number;
  #accounts: BackendAccount[] = [];
  #liveQuotas = new Map<string, NormalizedAccountQuota>();
  #observedHealth = new Map<string, AccountUnavailability>();
  #readFailures = new Map<string, AccountReadFailure>();
  #lastProbeAt = new Map<string, number>();
  #scheduledBackoff = new Map<string, { streak: number; nextAllowedAt: number }>();
  #inFlight = new Map<string, SharedRead>();
  #disposed = false;
  #refreshView: QuotaRefreshView | undefined;
  #refreshPromise: Promise<void> | undefined;
  #lastRefreshAllAt = 0;
  #lastTransientFailureIds: string[] = [];
  #lastSyncError = "";
  readonly #hostHealth: HostHealth;
  #degradedProbeCursor = 0;

  constructor(
    backend: BackendLike,
    options: {
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
      onProgress?: () => void;
      onRead?: (event: QuotaReadEvent) => void;
      /** R198 v5: every successful fresh upstream quota read (never stored/replayed snapshots). */
      onFreshQuota?: (accountId: string, quota: NormalizedAccountQuota, account: BackendAccount | undefined) => void;
      /** Called once per host-level state transition (entering / leaving host-degraded). */
      onHostHealthChange?: (event: HostHealthTransition) => void;
      refreshBudgetMs?: number;
      /** Injectable jitter source for the single whitelisted transient retry (default Math.random). */
      random?: () => number;
      /** Minimum remaining budget for a scheduled round to start an attempt (default 10s). */
      scheduledMinAttemptBudgetMs?: number;
    } = {},
  ) {
    this.#backend = backend;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? sleep;
    this.#onProgress = options.onProgress;
    this.#onRead = options.onRead;
    this.#onFreshQuota = options.onFreshQuota;
    this.#onHostHealthChange = options.onHostHealthChange;
    this.#refreshBudgetMs = options.refreshBudgetMs ?? REFRESH_BUDGET_MS;
    this.#random = options.random ?? Math.random;
    this.#scheduledMinAttemptBudgetMs = options.scheduledMinAttemptBudgetMs ?? SCHEDULED_MIN_ATTEMPT_BUDGET_MS;
    this.#hostHealth = new HostHealth(this.#now, this.#onHostHealthChange);
  }

  accounts(): readonly BackendAccount[] {
    return this.#accounts;
  }

  lastSyncError(): string {
    return this.#lastSyncError;
  }

  lastRefreshAllAt(): number {
    return this.#lastRefreshAllAt;
  }

  lastTransientFailureIds(): readonly string[] {
    return this.#lastTransientFailureIds;
  }

  refreshView(): QuotaRefreshView | undefined {
    return this.#refreshView;
  }

  getAccount(accountId: string): BackendAccount | undefined {
    return this.#accounts.find((a) => a.id === accountId);
  }

  findAccountByEmail(email: string | null | undefined): BackendAccount | undefined {
    if (!email) return undefined;
    const lower = email.toLowerCase();
    return this.#accounts.find((a) => a.email.toLowerCase() === lower);
  }

  getQuota(accountId: string): NormalizedAccountQuota | undefined {
    const live = this.#liveQuotas.get(accountId);
    if (live) return live;
    const stored = this.getAccount(accountId)?.quota;
    // Fallback 0 (not now): a stored snapshot with unknown observation time stays stale/unknown
    // for every freshness consumer instead of masquerading as a fresh reading.
    return stored ? normalizeQuota(stored, 0) : undefined;
  }

  /** Real account locks only; transient read failures never appear here. */
  getUnavailability(accountId: string): AccountUnavailability | undefined {
    const backend = backendAccountUnavailability(this.getAccount(accountId));
    const observed = this.#observedHealth.get(accountId);
    if (backend?.kind === observed?.kind && backend && observed) {
      return { ...observed, ...backend };
    }
    return backend?.kind === "restricted" && observed ? observed : backend ?? observed;
  }

  /** Transient quota-read failure state (auto-retried; does not gate monitoring or election). */
  readFailure(accountId: string): AccountReadFailure | undefined {
    return this.#readFailures.get(accountId);
  }

  /** Host-level observation health (host-degraded aggregation); never an account conclusion. */
  hostHealth(): HostHealthView {
    return this.#hostHealth.view();
  }

  #rememberHealth(accountId: string, next: AccountUnavailability): void {
    // R2 (C4/C5/I10): never write health for a removed account or a disposed store.
    if (this.#disposed || !this.getAccount(accountId)) return;
    const old = this.#observedHealth.get(accountId);
    if (old && ["validation-required", "needs-auth", "banned"].includes(old.kind) && next.kind === "restricted") return;
    this.#observedHealth.set(accountId, old?.kind === next.kind ? { ...old, ...next } : next);
  }

  #recordReadFailure(accountId: string, error: BackendError): void {
    // R2 (C4/C5/I10): never record a failure for a removed account or a disposed store.
    if (this.#disposed || !this.getAccount(accountId)) return;
    const streak = (this.#readFailures.get(accountId)?.streak ?? 0) + 1;
    const at = this.#now();
    const retryAfterMs = typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs)
      ? Math.max(0, error.retryAfterMs)
      : 0;
    this.#readFailures.set(accountId, {
      kind: readFailureKindOf(error),
      at,
      streak,
      nextRetryAt: at + Math.max(activeReadRetryDelayMs(streak), retryAfterMs),
    });
  }

  /**
   * Unified "remove account" teardown (I10): abort any in-flight read (suppressing accounting so
   * nothing is written for a gone account) and clear EVERY per-account indexed structure. Adding a
   * new per-account Map only requires listing it here, so removal can never silently leak state.
   */
  #forgetAccount(accountId: string): void {
    const shared = this.#inFlight.get(accountId);
    if (shared) {
      this.#cancelSharedRead(shared, "removed");
      this.#inFlight.delete(accountId);
    }
    this.#liveQuotas.delete(accountId);
    this.#observedHealth.delete(accountId);
    this.#readFailures.delete(accountId);
    this.#lastProbeAt.delete(accountId);
    this.#scheduledBackoff.delete(accountId);
    // R2: lastTransientFailureIds is an array (not a per-account Map); drop the removed id too (I10).
    this.#lastTransientFailureIds = this.#lastTransientFailureIds.filter((id) => id !== accountId);
  }

  invalidateAccount(accountId: string): void {
    this.#forgetAccount(accountId);
  }

  /**
   * Store teardown: abort every in-flight shared read (internal cancellation, no failure/backoff
   * accounting) so nothing keeps running after plugin unload. New reads after dispose fail fast.
   */
  dispose(): void {
    this.#disposed = true;
    for (const shared of this.#inFlight.values()) this.#cancelSharedRead(shared, "dispose");
  }

  /** Abort a shared read's internal controller. Only the last waiter leaving / dispose / removal calls this. */
  #cancelSharedRead(shared: SharedRead, reason: "last-waiter" | "dispose" | "removed"): void {
    if (shared.settled || shared.cancelled) return;
    shared.cancelled = true;
    if (reason !== "last-waiter") shared.suppressAccounting = true;
    shared.controller.abort();
    // R1: settle synchronously (settle-once guarded) so a real failure observed before the cancellation
    // is recorded at the moment the last waiter leaves / dispose / removal — not in a later microtask.
    // This eliminates the race where a refresh reads readFailure before it lands. The task catch calls
    // settleCancelled again idempotently (no-op once settled).
    shared.settleCancelled();
  }

  /** Unix ms until which scheduled (background) reads of this account are backed off; 0 = none. */
  scheduledBackoffUntil(accountId: string): number {
    return this.#scheduledBackoff.get(accountId)?.nextAllowedAt ?? 0;
  }

  #bumpScheduledBackoff(accountId: string, retryAfterMs?: number): void {
    // S1/R2 (C4/C5): a refresh failure settling after the account was removed or the store disposed must
    // not write the gone account back into scheduledBackoff. Account presence is the authoritative signal.
    if (this.#disposed || !this.getAccount(accountId)) return;
    const streak = (this.#scheduledBackoff.get(accountId)?.streak ?? 0) + 1;
    const serverWait = typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs) : 0;
    this.#scheduledBackoff.set(accountId, {
      streak,
      nextAllowedAt: this.#now() + Math.max(scheduledBackoffDelayMs(streak), serverWait),
    });
  }

  /** Rotate exactly one probe account per host-degraded scheduled cycle; locked accounts never probe. */
  #nextDegradedProbeTarget(targets: readonly BackendAccount[]): string | undefined {
    const pool = targets.filter((a) => !backendAccountUnavailability(this.getAccount(a.id) ?? a));
    if (!pool.length) return undefined;
    const pick = pool[this.#degradedProbeCursor % pool.length]!;
    this.#degradedProbeCursor = (this.#degradedProbeCursor + 1) % pool.length;
    return pick.id;
  }

  async syncAccounts(timeoutMs?: number, outerSignal?: AbortSignal): Promise<readonly BackendAccount[]> {
    const controller = timeoutMs !== undefined || outerSignal ? new AbortController() : undefined;
    const abort = () => controller?.abort();
    if (outerSignal?.aborted) abort();
    else outerSignal?.addEventListener("abort", abort, { once: true });
    const timer = timeoutMs === undefined ? undefined : setTimeout(abort, timeoutMs);
    try {
      const signal = controller?.signal;
      const list = await awaitWithAbort(this.#backend.listAccounts(timeoutMs, signal), signal,
        new BackendError("TIMEOUT", { temporary: true }));
      this.#accounts = list;
      this.#lastSyncError = "";
      const validIds = new Set(list.map((a) => a.id));
      // Union of EVERY per-account indexed structure (plus in-flight reads) so a failure-only
      // account (no liveQuota/observedHealth/lastProbeAt) is still torn down on removal (I10).
      const trackedIds = new Set([
        ...this.#liveQuotas.keys(),
        ...this.#observedHealth.keys(),
        ...this.#lastProbeAt.keys(),
        ...this.#readFailures.keys(),
        ...this.#scheduledBackoff.keys(),
        ...this.#inFlight.keys(),
      ]);
      for (const id of trackedIds) {
        if (!validIds.has(id)) this.#forgetAccount(id);
      }
      for (const acct of list) {
        if (!acct.quota || backendAccountUnavailability(acct)) continue;
        // H1 guard: stored snapshots without last_updated/observed_at must NOT be laundered into
        // "now" (fallback 0 keeps them verifiably stale) and must never overwrite a newer live read.
        const parsed = normalizeQuota(acct.quota, 0);
        const prev = this.#liveQuotas.get(acct.id);
        if (hasQuotaReadings(parsed) && parsed.fetchedAt > 0 && (!prev || parsed.fetchedAt > prev.fetchedAt)) {
          this.#liveQuotas.set(acct.id, parsed);
        }
      }
      return list;
    } catch (error) {
      if (!outerSignal?.aborted) this.#lastSyncError = "本机账号管理服务暂不可用，当前显示上次读取状态。";
      throw error;
    } finally {
      outerSignal?.removeEventListener("abort", abort);
      clearTimeout(timer);
    }
  }

  recheckAccount(accountId: string, startedAt = performance.now()): Promise<void> | undefined {
    if (this.#refreshPromise || !this.getAccount(accountId)) return undefined;
    return this.refreshAll("manual", accountId, undefined, startedAt, true);
  }

  async fetchAccountQuota(
    accountId: string,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    options: QuotaReadOptions = {},
  ): Promise<NormalizedAccountQuota> {
    return this.#fetchAccountQuotaCore(accountId, timeoutMs, options);
  }

  /**
   * Private core of fetchAccountQuota (fix-r4 rework2 R1); public signature/behavior unchanged. When the
   * caller's OWN wait is cancelled, it passes the real upstream failure this shared read had already
   * observed (accounting not suppressed) to the caller via `observedRealError` on the thrown error, so a
   * budget-truncated scheduled refresh can pace backoff on the real failure, never on the cancellation.
   */
  async #fetchAccountQuotaCore(
    accountId: string,
    timeoutMs: number,
    options: QuotaReadOptions,
  ): Promise<NormalizedAccountQuota> {
    const deadlineError = new BackendError("TIMEOUT", { temporary: true });
    // A caller whose own signal already fired (or a disposed store) gets "cancelled" immediately.
    if (this.#disposed || options.signal?.aborted) throw deadlineError;
    let shared = this.#inFlight.get(accountId);
    if (!shared) {
      if (options.respectReadBackoff) {
        const failure = this.#readFailures.get(accountId);
        if (failure && this.#now() < failure.nextRetryAt) {
          // No observation happened: do not record a failure, do not extend the backoff.
          throw new BackendError("UNAVAILABLE", { temporary: true, detail: "read backoff" });
        }
      }
      shared = this.#startSharedRead(accountId, options);
      this.#inFlight.set(accountId, shared);
    }
    // Every caller (owner or joiner) is a waiter. Its signal/budget only cancels ITS OWN wait
    // via awaitWithAbort; the underlying read keeps running for the remaining waiters (I1/I2/I3).
    const waiter: SharedReadWaiter = { onAttempt: options.onAttempt };
    shared.waiters.add(waiter);
    // Replay buffered attempt events so a late joiner sees earlier failures (I7: retriedSucceeded
    // matches the owner). The owner also relies on this when attempt 1 failed synchronously.
    if (options.onAttempt) {
      for (const event of shared.attemptEvents) options.onAttempt(event);
    }
    // A caller WITHOUT its own signal bounds ITS OWN wait by its historical worst-case read duration
    // (timeoutMs × (retries+1) + backoff sum) using its OWN timer + awaitWithAbort. This cancels only
    // this caller's wait, never the shared read (whose lifetime is store-owned). Callers WITH a signal
    // (refreshAll / election) are already bounded by it and need no self cap. (fix-r4 review B1 / I11)
    let ownTimer: ReturnType<typeof setTimeout> | undefined;
    let waitSignal = options.signal;
    if (!waitSignal) {
      const retries = options.retries ?? SHARED_READ_RETRIES;
      const delays = options.retryDelaysMs ?? RETRY_BACKOFF_MS;
      let backoffSum = 0;
      for (let i = 0; i < retries; i++) backoffSum += delays[Math.min(i, delays.length - 1)] ?? 1_500;
      const waitCapMs = timeoutMs * (retries + 1) + backoffSum;
      const ownController = new AbortController();
      ownTimer = setTimeout(() => ownController.abort(), waitCapMs);
      waitSignal = ownController.signal;
    }
    try {
      return await awaitWithAbort(shared.task, waitSignal, deadlineError);
    } catch (error) {
      // R1: pass the real upstream failure THIS shared read already observed (when accounting is not
      // suppressed) to the caller before re-throwing. A budget-truncated scheduled refresh paces backoff
      // on this real failure, never on the internal cancellation itself (I5/I6).
      if (error instanceof BackendError && !shared.suppressAccounting && shared.lastRealError) {
        (error as QuotaReadError).observedRealError = shared.lastRealError;
      }
      throw error;
    } finally {
      if (ownTimer !== undefined) clearTimeout(ownTimer);
      shared.waiters.delete(waiter);
      // Only the LAST waiter leaving aborts the underlying read; a settled read is left alone.
      if (shared.waiters.size === 0 && !shared.settled) this.#cancelSharedRead(shared, "last-waiter");
    }
  }

  /**
   * Start the store-owned underlying shared read. Its INTERNAL controller (never a caller's signal)
   * is the only signal passed to backend.fetchQuota and the retry backoff. Accounting settles exactly
   * once: real success -> success accounting; real failure -> readFailure once; internal cancellation
   * -> the last REAL failure once (if any), never a synthetic timeout, never backoff/host penalty.
   */
  #startSharedRead(accountId: string, options: QuotaReadOptions): SharedRead {
    const controller = new AbortController();
    const deadlineError = new BackendError("TIMEOUT", { temporary: true });
    const shared: SharedRead = {
      controller,
      task: undefined!,
      waiters: new Set(),
      attemptEvents: [],
      settled: false,
      cancelled: false,
      suppressAccounting: false,
      lastRealError: undefined,
      settleCancelled: undefined!,
    };
    const account = maskedAccount(this.getAccount(accountId)?.email);
    // Store-owned retry policy and per-attempt timeout (fix-r4 review B1): no caller parameter decides
    // the underlying read's lifecycle. Waiters only bound their own wait.
    const maxRetries = SHARED_READ_RETRIES;
    // AG-04: per-attempt instrumentation (buffered replay + onAttempt observers such as election
    // retriedSucceeded / wave fast-fail) stays per attempt, but the #onRead LOG exit receives ONLY
    // the final outcome of the shared read: intermediate internal retries never each emit a warn.
    const buildEvent = (result: QuotaReadEvent["result"], attemptNo: number, started: number, error?: unknown): QuotaReadEvent => {
      const backendError = error instanceof BackendError ? error : undefined;
      return {
        account,
        source: options.source ?? "direct",
        attempt: attemptNo,
        pass: options.pass,
        durationMs: Math.round(performance.now() - started),
        result,
        reason: result === "failed" ? backendError?.failureKind ?? backendError?.unavailability?.kind ?? backendError?.code ?? "UNEXPECTED" : undefined,
        httpStatus: backendError?.httpStatus,
        transportCode: backendError?.transportCode,
      };
    };
    const publishAttempt = (event: QuotaReadEvent) => {
      shared.attemptEvents.push(event);
      for (const waiter of shared.waiters) waiter.onAttempt?.(event);
    };
    const settleSuccess = (normalized: NormalizedAccountQuota) => {
      if (shared.settled) return;
      shared.settled = true;
      // S1 (C3/C4): a real success racing account removal / dispose in the same microtask batch must
      // not write state for a gone account/store. The waiter still receives the real result; only the
      // accounting is suppressed (the abort cannot undo a race the success side already won).
      if (shared.cancelled && shared.suppressAccounting) return;
      // R2 (C4/C5/I10): never write state for a removed account or a disposed store.
      if (this.#disposed || !this.getAccount(accountId)) return;
      this.#liveQuotas.set(accountId, normalized);
      this.#readFailures.delete(accountId);
      // R1: any real success clears the scheduled backoff synchronously, so a refresh that left early
      // (budget) and paced backoff on a real failure cannot leave a stale backoff after another waiter's
      // later attempt succeeds.
      this.#scheduledBackoff.delete(accountId);
      // Any successful read recovers the host-level degraded state immediately.
      this.#hostHealth.recordSuccess();
      if (!options.deferHealthConfirmation) {
        this.#observedHealth.delete(accountId);
        this.#lastTransientFailureIds = this.#lastTransientFailureIds.filter((id) => id !== accountId);
        this.#clearStaleRefreshFailure(accountId, normalized.fetchedAt);
      }
      // R198 v5: feed clean fresh readings to k calibration + external burn tracking. Observers are
      // best-effort and must never break a quota read.
      if (this.#onFreshQuota) {
        try {
          this.#onFreshQuota(accountId, normalized, this.getAccount(accountId));
        } catch { /* observation only */ }
      }
    };
    const settleFailure = (error: unknown) => {
      if (shared.settled) return;
      shared.settled = true;
      // One read-failure record per failed call (not per internal retry attempt); locks are not failures.
      if (error instanceof BackendError && !error.unavailability) this.#recordReadFailure(accountId, error);
    };
    const settleCancelled = () => {
      if (shared.settled) return;
      shared.settled = true;
      // Internal cancellation never records a synthetic timeout. A REAL failure that already happened
      // before the cancellation is still settled once (truthful "one record per failed call"); dispose
      // and account-removal suppress even that so nothing is written for a gone account/store.
      if (!shared.suppressAccounting && shared.lastRealError) this.#recordReadFailure(accountId, shared.lastRealError);
    };
    // R1: expose the settle-once cancellation accounting so #cancelSharedRead can settle synchronously.
    shared.settleCancelled = settleCancelled;
    const task = (async () => {
      let attempt = 0;
      let normalized: NormalizedAccountQuota;
      while (true) {
        const started = performance.now();
        const attemptNo = attempt + 1;
        try {
          const raw = await awaitWithAbort(this.#backend.fetchQuota(accountId, SHARED_READ_ATTEMPT_TIMEOUT_MS, controller.signal), controller.signal, deadlineError);
          const now = this.#now();
          normalized = normalizeQuota(raw, now);
          if (normalized.forbidden || normalized.restricted) {
            const health = raw.forbiddenReason === "VALIDATION_REQUIRED" ? makeUnavailable("validation-required") :
              raw.forbiddenReason === "BANNED" ? makeUnavailable("banned") :
                raw.forbiddenReason === "AUTHORIZATION_REQUIRED" ? makeUnavailable("needs-auth") : makeUnavailable("restricted");
            throw new BackendError("INVALID_RESPONSE", { unavailability: health });
          }
          if (!hasQuotaReadings(normalized)) {
            // Read failure, NOT an account lock: no unavailability is attached, so monitoring,
            // notice confirmation and election keep running for this account.
            throw new BackendError("INVALID_RESPONSE", { temporary: true, detail: "empty quota groups",
              failureKind: "EMPTY_QUOTA" });
          }
          const currentLock = backendAccountUnavailability(this.getAccount(accountId));
          if (currentLock) throw new BackendError("INVALID_RESPONSE", { unavailability: currentLock });
          // Ensure live fetch timestamp reflects when the backend returned it if backend omitted per-bucket observedAt,
          // without masking windows that already crossed their reset boundary as fresh.
          if (normalized.fetchedAt < now - 5_000) {
            let bumped = false;
            for (const grp of normalized.groups) {
              for (const w of [grp.w5h, grp.weekly]) {
                if (!w) continue;
                const crossedReset = w.resetAt !== null && w.resetAt <= now && w.observedAt < w.resetAt;
                if (!crossedReset) {
                  w.observedAt = now;
                  bumped = true;
                }
              }
            }
            if (bumped) normalized.fetchedAt = now;
          }
          const okEvent = buildEvent(normalized.forbidden ? "forbidden" : normalized.restricted ? "restricted" : hasQuotaReadings(normalized) ? "ok" : "empty", attemptNo, started);
          publishAttempt(okEvent);
          this.#onRead?.(okEvent);
          break;
        } catch (error) {
          // Internal cancellation (last waiter left / dispose / removal): discard, settle once.
          // A late real result arriving after the abort is discarded too (I8/C3).
          if (shared.cancelled || controller.signal.aborted) {
            settleCancelled();
            throw deadlineError;
          }
          // Record the real error before emitting so onAttempt observers (AG-05 wave fast-fail) see it synchronously.
          if (error instanceof BackendError && !error.unavailability) shared.lastRealError = error;
          const failedEvent = buildEvent("failed", attemptNo, started, error);
          publishAttempt(failedEvent);
          // S1: never write health for an account/store already torn down (same-batch removal race).
          if (error instanceof BackendError && error.unavailability && !(shared.cancelled && shared.suppressAccounting)) this.#rememberHealth(accountId, error.unavailability);
          // AG-03: only whitelisted transport reset/EOF or BUSY gets one bounded jittered retry.
          if (classifyQuotaReadRetry(error) !== "transient-once" || attempt >= maxRetries) {
            // AG-04: this is the final outcome of the shared read -> one log event.
            this.#onRead?.(failedEvent);
            settleFailure(error);
            throw error;
          }
          const rawJitter = this.#random();
          const boundedJitter = Number.isFinite(rawJitter) ? Math.min(1, Math.max(0, rawJitter)) : 0.5;
          const delayMs = TRANSIENT_RETRY_BASE_MS + Math.floor(boundedJitter * TRANSIENT_RETRY_JITTER_MS);
          attempt++;
          try {
            await awaitWithAbort(this.#sleep(delayMs), controller.signal, deadlineError);
          } catch (waitError) {
            if (shared.cancelled || controller.signal.aborted) {
              // Cancelled during the retry backoff: no further attempt; the original REAL failure
              // stays the truthful record (one record per failed call), settled once.
              settleCancelled();
              throw deadlineError;
            }
            throw waitError;
          }
        }
      }
      settleSuccess(normalized);
      return normalized;
    })().finally(() => {
      if (this.#inFlight.get(accountId) === shared) this.#inFlight.delete(accountId);
    });
    shared.task = task;
    // Safety net: the shared task always has a handler, so a cancellation/late rejection can never
    // surface as an unhandled rejection even after every waiter has departed.
    void task.catch(() => undefined);
    return shared;
  }

  #clearStaleRefreshFailure(accountId: string, fetchedAt: number): void {
    const view = this.#refreshView;
    if (!view?.accounts) return;
    const idx = view.accounts.findIndex((r) => r.accountId === accountId);
    if (idx === -1) return;
    const row = view.accounts[idx]!;
    if (row.status !== "failed") return;
    const nextRows = view.accounts.slice();
    nextRows[idx] = { accountId, status: "updated", fetchedAt: new Date(fetchedAt).toISOString() };
    const updated = nextRows.filter((r) => r.status === "updated").length;
    const failed = nextRows.filter((r) => r.status === "failed").length;
    this.#refreshView = {
      ...view,
      ...(view.status !== "running" ? { status: updated > 0 ? (failed > 0 ? "partial" : "complete") : "failed" } : {}),
      accounts: nextRows,
    };
    this.#onProgress?.();
  }

  async #runConcurrent<T>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<void>,
    staggerMs = 0,
    signal?: AbortSignal,
  ): Promise<void> {
    let cursor = 0;
    const limit = Math.max(1, Math.min(concurrency, items.length));
    await Promise.all(Array.from({ length: limit }, async (_, workerIdx) => {
      if (staggerMs > 0 && workerIdx > 0) {
        await awaitWithAbort(this.#sleep(workerIdx * staggerMs), signal, new BackendError("TIMEOUT", { temporary: true })).catch((error) => {
          if (!signal?.aborted) throw error;
        });
      }
      while (cursor < items.length) {
        const idx = cursor++;
        await worker(items[idx]!, idx);
      }
    }));
  }

  /**
   * Bounded-concurrency refresh across all (or targeted) accounts for manual button / scheduled refresh.
   * Prioritizes the active account, staggers worker starts, and shares one deadline with the recovery pass.
   */
  refreshAll(
    origin: "manual" | "scheduled",
    onlyAccountId?: string | readonly string[],
    priorityAccountId?: string,
    startedAt = performance.now(),
    recheck = false,
  ): Promise<void> | undefined {
    if (this.#refreshPromise) {
      if (origin === "scheduled") return undefined;
      if (this.#refreshView && this.#refreshView.origin !== "manual") {
        this.#refreshView = { ...this.#refreshView, origin: "manual" };
        this.#onProgress?.();
      }
      return this.#refreshPromise;
    }
    const targetIds = onlyAccountId === undefined
      ? null
      : Array.isArray(onlyAccountId)
        ? new Set(onlyAccountId)
        : new Set([onlyAccountId]);
    const baseTargets = targetIds
      ? this.#accounts.filter((a) => targetIds.has(a.id))
      : this.#accounts;
    if (!baseTargets.length) return undefined;

    const targets = priorityAccountId && !targetIds
      ? [
          ...baseTargets.filter((a) => a.id === priorityAccountId),
          ...baseTargets.filter((a) => a.id !== priorityAccountId),
        ]
      : baseTargets;

    if (!targetIds) {
      this.#lastTransientFailureIds = [];
    }

    const requestedAt = this.#now();
    this.#refreshView = {
      status: "running",
      requestedAt,
      origin,
      accounts: targets.map((a) => ({ accountId: a.id, status: "waiting" })),
    };

    const mapFailureReason = (error: unknown): RefreshReadingView["reason"] => {
      const e = error instanceof BackendError ? error : undefined;
      return e?.unavailability?.kind ?? (e?.failureKind === "EMPTY_QUOTA" ? "empty-quota" :
        e?.httpStatus === 429 || e?.failureKind === "RATE_LIMITED" ? "rate-limited" : e?.code === "TIMEOUT" ? "timeout" :
        e?.code === "AUTHENTICATION" && !e.httpStatus ? "needs-auth" : e?.temporary ? "temporary-network" : "read-failed");
    };

    const deadline = startedAt + this.#refreshBudgetMs;
    const controller = new AbortController();
    const signal = controller.signal;
    const timer = setTimeout(
      () => controller.abort(),
      Math.max(0, Math.floor(deadline - performance.now())),
    );
    // Host-degraded scheduled rounds probe exactly one rotating account per cycle (P1-B);
    // manual refreshes keep full fan-out because they are explicit user diagnostics.
    const reducedProbing = origin === "scheduled" && this.#hostHealth.degraded;
    const probeTargetId = reducedProbing ? this.#nextDegradedProbeTarget(targets) : undefined;
    const cycleOutcome = new Map<number, "success" | "temporary" | "other" | "locked">();
    const run = (async () => {
      const updateRow = (index: number, reading: RefreshReadingView) => {
        if (!this.#refreshView?.accounts) return;
        const next = this.#refreshView.accounts.slice();
        next[index] = { accountId: next[index]!.accountId, ...reading };
        this.#refreshView = { ...this.#refreshView, accounts: next };
        this.#onProgress?.();
      };

      const retryQueue: { acct: BackendAccount; index: number }[] = [];
      const transientFailures = new Set<string>();
      const diagnose = new Map<number, { id: string; reason: RefreshReadingView["reason"]; probe: boolean }>();
      // AG-05：同波次 ≥3 个不同账号 500 触发波次级快失败降重试（仅 scheduled；manual 与健康账号不受影响）。
      const wave5xxAccounts = new Set<string>();
      const waveObserved5xx = new Set<string>();
      const waveAbortByAccount = new Map<string, AbortController>();
      let waveFastFail = false;
      const remainingMs = () => Math.max(0, Math.floor(deadline - performance.now()));
      const tryAccount = async (acct: BackendAccount, index: number, pass: "initial" | "recovery") => {
        // R2 (C4/C5/I10): a removed account or disposed store must not be read, queued for recovery,
        // written as updated, or paced. Guards the recovery pass re-reading an account removed mid-read.
        if (this.#disposed || !this.getAccount(acct.id)) return;
        const remaining = remainingMs();
        // AG-03: a scheduled round must not start a new attempt that the shared deadline would
        // deterministically truncate. Manual refreshes stay explicit user diagnostics.
        const minAttemptBudget = origin === "scheduled" ? this.#scheduledMinAttemptBudgetMs : 0;
        if (!remaining || signal.aborted || remaining < minAttemptBudget) {
          updateRow(index, { status: "failed", reason: "timeout" });
          this.#onRead?.({ account: maskedAccount(acct.email), source: origin, pass, attempt: 0, durationMs: 0, result: "skipped", reason: "DEADLINE" });
          transientFailures.add(acct.id);
          return;
        }
        // Host-degraded: only the rotating probe account is read this cycle; the rest are
        // deferred without any change to their availability conclusions.
        if (reducedProbing && acct.id !== probeTargetId) {
          updateRow(index, { status: "skipped", reason: "host-degraded" });
          this.#onRead?.({ account: maskedAccount(acct.email), source: origin, pass, attempt: 0, durationMs: 0, result: "skipped", reason: "HOST_DEGRADED" });
          transientFailures.add(acct.id);
          return;
        }
        // Per-account exponential backoff gates background rounds only (manual/election/direct
        // reads bypass it) and covers both the initial and the in-round recovery pass. The
        // degraded probe target bypasses it so every cycle keeps exactly one observation.
        if (origin === "scheduled" && acct.id !== probeTargetId && this.#now() < this.scheduledBackoffUntil(acct.id)) {
          updateRow(index, { status: "skipped", reason: "temporary-network" });
          this.#onRead?.({ account: maskedAccount(acct.email), source: origin, pass, attempt: 0, durationMs: 0, result: "skipped", reason: "BACKOFF" });
          transientFailures.add(acct.id);
          cycleOutcome.set(index, "temporary");
          return;
        }
        const current = this.getAccount(acct.id) ?? acct;
        let lock = backendAccountUnavailability(current);
        if (pass === "initial" && recheck && !current.disabled && !current.banned &&
            (current.validationBlocked || current.quota?.forbidden) && this.#backend.clearAccountForbidden) {
          if (lock) this.#rememberHealth(acct.id, lock);
          updateRow(index, { status: "checking" });
          try {
            await this.#backend.clearAccountForbidden(current.id, Math.min(remaining, PROBE_TIMEOUT_MS), signal);
            await this.syncAccounts(Math.min(remainingMs(), REFRESH_ACCOUNT_SYNC_TIMEOUT_MS), signal);
            lock = backendAccountUnavailability(this.getAccount(acct.id));
          } catch {
            // A failed or uncertain clear is not proof that the account recovered.
            await this.syncAccounts(Math.min(remainingMs(), REFRESH_ACCOUNT_SYNC_TIMEOUT_MS), signal).catch(() => undefined);
            lock = backendAccountUnavailability(this.getAccount(acct.id)) ?? lock;
          }
        }
        if (lock) {
          if ((lock.kind === "validation-required" && !lock.actionUrl) ||
              (lock.kind === "restricted" && !current.proxyDisabled)) {
            diagnose.set(index, { id: acct.id, reason: lock.kind, probe: true });
          }
          updateRow(index, { status: "failed", reason: lock.kind });
          this.#onRead?.({ account: maskedAccount(acct.email), source: origin, pass, attempt: 0, durationMs: 0, result: "skipped", reason: lock.kind });
          cycleOutcome.set(index, "locked");
          return;
        }
        updateRow(index, { status: "checking" });
        const acctController = origin === "scheduled" ? new AbortController() : undefined;
        const forwardOuterAbort = acctController ? () => acctController.abort() : undefined;
        if (acctController && forwardOuterAbort) {
          if (signal.aborted) acctController.abort();
          else signal.addEventListener("abort", forwardOuterAbort, { once: true });
          waveAbortByAccount.set(acct.id, acctController);
        }
        try {
          const quota = await this.fetchAccountQuota(acct.id, undefined, {
            source: origin,
            pass,
            signal: acctController?.signal ?? signal,
            deferHealthConfirmation: recheck,
            ...(acctController ? {
              onAttempt: (event: QuotaReadEvent) => {
                if (event.result === "failed" && typeof event.httpStatus === "number" && event.httpStatus >= 500) {
                  wave5xxAccounts.add(acct.id);
                  waveObserved5xx.add(acct.id);
                  if (!waveFastFail && wave5xxAccounts.size >= WAVE_5XX_FAST_FAIL_THRESHOLD) {
                    waveFastFail = true;
                    for (const seenId of waveObserved5xx) waveAbortByAccount.get(seenId)?.abort();
                  } else if (waveFastFail) {
                    acctController.abort();
                  }
                }
              },
            } : {}),
          });
          if (recheck) {
            await this.syncAccounts(Math.min(remainingMs(), REFRESH_ACCOUNT_SYNC_TIMEOUT_MS), signal);
            const remainingLock = backendAccountUnavailability(this.getAccount(acct.id));
            if (remainingLock) throw new BackendError("INVALID_RESPONSE", { unavailability: remainingLock });
            this.#observedHealth.delete(acct.id);
          }
          // R2: the account may have been removed/disposed during the read (or the recheck sync).
          if (this.#disposed || !this.getAccount(acct.id)) return;
          if (origin === "scheduled") this.#scheduledBackoff.delete(acct.id);
          updateRow(index, { status: "updated", fetchedAt: new Date(quota.fetchedAt).toISOString() });
          cycleOutcome.set(index, "success");
        } catch (error) {
          // R2: a removed/disposed account must not be paced, queued for recovery, or written.
          if (this.#disposed || !this.getAccount(acct.id)) return;
          // I6/R1: only a REAL upstream failure paces future scheduled reads. When this refresh's own
          // budget/dispose cancelled the wait (signal.aborted), pace backoff ONLY if the shared read had
          // already observed a real upstream failure before the truncation (observedRealError). A pure
          // internal cancellation with no real failure never penalizes the account (I5).
          const observedRealError = (error as QuotaReadError).observedRealError;
          const effectiveError = acctController?.signal.aborted && !signal.aborted && observedRealError !== undefined
            ? observedRealError
            : error;
          let bumpedScheduledBackoff = false;
          if (origin === "scheduled" && (
            (!signal.aborted && isScheduledBackoffFailure(effectiveError)) ||
            (signal.aborted && observedRealError !== undefined && isScheduledBackoffFailure(observedRealError))
          )) {
            this.#bumpScheduledBackoff(acct.id, effectiveError instanceof BackendError ? effectiveError.retryAfterMs : undefined);
            bumpedScheduledBackoff = true;
          }
          const reason = mapFailureReason(effectiveError);
          const transient = effectiveError instanceof BackendError && !effectiveError.unavailability && (effectiveError.temporary || effectiveError.code === "BUSY");
          // AG-05：已被推入 scheduled 退避的账号绝不再入 retryQueue（消除 1.5s 空等与冗余 BACKOFF 跳过）。
          if (pass === "initial" && transient && reason !== "rate-limited" && !signal.aborted && !reducedProbing && !bumpedScheduledBackoff) {
            retryQueue.push({ acct, index });
            updateRow(index, { status: "waiting" });
            cycleOutcome.set(index, "temporary");
          } else {
            if (transient) transientFailures.add(acct.id);
            cycleOutcome.set(index,
              effectiveError instanceof BackendError && effectiveError.unavailability ? "locked" : transient ? "temporary" : "other");
            // EMPTY_QUOTA is a read failure now; still probe once to discover a hidden real lock,
            // but the probe outcome alone decides whether any unavailability is recorded.
            const probe = effectiveError instanceof BackendError && (
              effectiveError.failureKind === "EMPTY_QUOTA" ||
              (Boolean(effectiveError.unavailability) &&
                (reason === "restricted" || reason === "needs-auth" ||
                  (reason === "validation-required" && !effectiveError.unavailability?.actionUrl))));
            diagnose.set(index, { id: acct.id, reason, probe });
            updateRow(index, { status: "failed", reason });
          }
        } finally {
          if (acctController && forwardOuterAbort) {
            signal.removeEventListener("abort", forwardOuterAbort);
            if (waveAbortByAccount.get(acct.id) === acctController) waveAbortByAccount.delete(acct.id);
          }
        }
      };

      await this.#runConcurrent(targets, REFRESH_CONCURRENCY, (acct, index) => tryAccount(acct, index, "initial"), REFRESH_STAGGER_MS, signal);
      if (retryQueue.length > 0) {
        retryQueue.sort((a, b) => a.index - b.index);
        const recoveryBudgetOk = origin !== "scheduled" || remainingMs() >= this.#scheduledMinAttemptBudgetMs;
        if (!signal.aborted && recoveryBudgetOk) {
          await awaitWithAbort(this.#sleep(SECOND_PASS_DELAY_MS), signal, new BackendError("TIMEOUT", { temporary: true })).catch((error) => {
            if (!signal.aborted) throw error;
          });
        }
        await this.#runConcurrent(retryQueue, REFRESH_CONCURRENCY,
          ({ acct, index }) => tryAccount(acct, index, "recovery"));
      }

      // A single account-list read per failed batch captures backend mutations without extra requests for healthy batches.
      if (diagnose.size > 0 && !signal.aborted && remainingMs() > 0) {
        const sync = () => this.syncAccounts(Math.min(REFRESH_ACCOUNT_SYNC_TIMEOUT_MS, remainingMs()), signal).catch(() => undefined);
        await sync();
        let probed = false;
        await this.#runConcurrent([...diagnose.values()], REFRESH_CONCURRENCY, async ({ id, probe }) => {
          if (!probe || !this.#backend.probeAccount || signal.aborted || remainingMs() <= REFRESH_ACCOUNT_SYNC_TIMEOUT_MS) return;
          const acct = this.getAccount(id);
          const known = this.getUnavailability(id);
          if (!acct || acct.banned || acct.disabled || (!recheck && known?.kind === "validation-required" && known.actionUrl)) return;
          const now = this.#now();
          if (!recheck && now - (this.#lastProbeAt.get(id) ?? -Infinity) < PROBE_COOLDOWN_MS) return;
          this.#lastProbeAt.set(id, now);
          probed = true;
          const limit = Math.min(PROBE_TIMEOUT_MS, remainingMs() - REFRESH_ACCOUNT_SYNC_TIMEOUT_MS);
          const began = performance.now();
          let probeHealth: AccountUnavailability | undefined;
          let probeFailed = false;
          const controller = new AbortController();
          const cancel = () => controller.abort();
          signal.addEventListener("abort", cancel, { once: true });
          const timer = setTimeout(cancel, limit);
          try {
            probeHealth = await awaitWithAbort(this.#backend.probeAccount(id, limit, controller.signal), controller.signal,
              new BackendError("TIMEOUT", { temporary: true }));
            if (probeHealth) this.#rememberHealth(id, probeHealth);
          } catch (error) {
            probeFailed = true;
            if (error instanceof BackendError && error.unavailability) {
              probeHealth = error.unavailability;
              this.#rememberHealth(id, probeHealth);
            }
          } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            this.#onRead?.({ account: maskedAccount(acct.email), source: origin, pass: "diagnostic", attempt: 1,
              durationMs: Math.round(performance.now() - began), result: probeHealth || probeFailed ? "failed" : "empty",
              reason: probeHealth?.kind ?? (controller.signal.aborted ? "TIMEOUT" : probeFailed ? "PROBE_FAILED" : "PROBE_INCONCLUSIVE") });
          }
        });
        if (probed && !signal.aborted && remainingMs() > 0) await sync();
        for (const [index, item] of diagnose) {
          const health = this.getUnavailability(item.id);
          if (health) {
            transientFailures.delete(item.id);
            cycleOutcome.set(index, "locked");
            if (item.reason !== "rate-limited" && item.reason !== "timeout" && item.reason !== "temporary-network") {
              updateRow(index, { status: "failed", reason: health.kind });
            }
          }
        }
      }

      if (targetIds) {
        const recoveredOrNonTransient = new Set(
          targets.map((a) => a.id).filter((id) => !transientFailures.has(id)),
        );
        const retained = this.#lastTransientFailureIds.filter((id) => !recoveredOrNonTransient.has(id));
        for (const id of transientFailures) {
          if (!retained.includes(id)) retained.push(id);
        }
        this.#lastTransientFailureIds = retained;
      } else {
        this.#lastTransientFailureIds = targets.map((a) => a.id).filter((id) => transientFailures.has(id));
      }

      // Feed the host-level aggregation: a cycle where every participating account ended in a
      // temporary observation failure counts toward host-degraded; any success recovers.
      let cycleParticipants = 0;
      let cycleTemporary = 0;
      let cycleSuccesses = 0;
      for (const outcome of cycleOutcome.values()) {
        if (outcome === "locked") continue;
        cycleParticipants++;
        if (outcome === "temporary") cycleTemporary++;
        else if (outcome === "success") cycleSuccesses++;
      }
      this.#hostHealth.recordCycle({ participants: cycleParticipants, temporary: cycleTemporary, successes: cycleSuccesses });

      if (!this.#refreshView) return;
      const rows = (this.#refreshView.accounts ?? []).map((row) => {
        const unavailable = row.status === "updated" ? this.getUnavailability(row.accountId) : undefined;
        return unavailable ? { accountId: row.accountId, status: "failed" as const, reason: unavailable.kind } : row;
      });
      const updated = rows.filter((r) => r.status === "updated").length;
      const failed = rows.filter((r) => r.status === "failed").length;
      this.#lastRefreshAllAt = this.#now();
      this.#refreshView = {
        ...this.#refreshView,
        accounts: rows,
        status: updated > 0 ? (failed > 0 ? "partial" : "complete") : "failed",
        finishedAt: this.#now(),
      };
      this.#onProgress?.();
    })().finally(() => {
      clearTimeout(timer);
      this.#refreshPromise = undefined;
    });

    this.#refreshPromise = run;
    return run;
  }

  /**
   * Refreshes standby accounts with bounded concurrency (5) for election; falls back to recent valid cache
   * on transient network/timeout errors so a single flaky fetch doesn't drop an earlier-reset candidate.
   *
   * The whole round is bounded by a total wall-clock budget (default ELECTION_TOTAL_BUDGET_MS) and an
   * optional external AbortSignal (plugin dispose). When the budget fires or the caller cancels, the
   * election stops waiting (its OWN wait is cancelled); queued accounts are never started, and every
   * unfinished account still gets the existing ≤15min valid-cache fallback or a `budget-exceeded` /
   * `timeout` skip. The underlying shared read is aborted only when its LAST waiter leaves (or the
   * store/account is disposed), never by the election's budget alone (fix-r4 review B1 / C2).
   * Cancellation never writes an account unavailability lock, so the live-verification safety chain
   * before a destructive switch (isTargetFreshForSwitch) is unchanged.
   *
   * `timeoutMs` is retained for signature compatibility only and no longer configures the shared read:
   * the per-attempt timeout is store-owned (SHARED_READ_ATTEMPT_TIMEOUT_MS).
   */
  async sampleCandidatesForElection(
    excludeAccountId: string,
    timeoutMs = ELECTION_FETCH_TIMEOUT_MS,
    skipAccountIds?: ReadonlySet<string>,
    options: {
      totalBudgetMs?: number;
      signal?: AbortSignal;
      onSummary?: (summary: ElectionSampleSummary) => void;
      /** AG-05：处于 readFailures 退避窗且存在可用缓存的候选缩短单账号等待上限。 */
      backoffCandidateWaitMs?: number;
      /** AG-05：健康第一梯队候选就绪后的有界收尾宽限（避免单颗慢故障候选拖满总预算）。 */
      tailGraceMs?: number;
    } = {},
  ): Promise<StandbySample[]> {
    const now = this.#now();
    const candidates = this.#accounts.filter((a) => a.id !== excludeAccountId);
    const samples: StandbySample[] = new Array(candidates.length);
    const totalBudgetMs = options.totalBudgetMs ?? ELECTION_TOTAL_BUDGET_MS;
    const backoffCandidateWaitMs = options.backoffCandidateWaitMs ?? ELECTION_BACKOFF_CANDIDATE_WAIT_MS;
    const tailGraceMs = options.tailGraceMs ?? ELECTION_TAIL_GRACE_MS;
    const started = performance.now();
    const deadline = started + totalBudgetMs;
    const controller = new AbortController();
    let budgetExceeded = false;
    let tailGraceTriggered = false;
    let tailGraceTimer: ReturnType<typeof setTimeout> | undefined;
    let completedCandidates = 0;
    let retriedSucceeded = 0;
    const isPrimaryHealthy = (q: NormalizedAccountQuota): boolean =>
      !q.forbidden && !q.restricted && q.groups.length > 0 && q.groups.every((g) =>
        (g.w5h?.remaining ?? 0) >= ELECTION_PRIMARY_MIN_5H &&
        (g.weekly?.remaining ?? 0) >= ELECTION_PRIMARY_MIN_WEEKLY,
      );
    const cancel = () => controller.abort();
    if (options.signal?.aborted) cancel();
    else options.signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => {
      budgetExceeded = true;
      controller.abort();
    }, Math.max(0, totalBudgetMs));
    const cacheOrSkip = (acct: BackendAccount, index: number, reason: string) => {
      const cached = this.getQuota(acct.id);
      if (cached && !cached.forbidden && !cached.restricted && now - cached.fetchedAt <= STANDBY_CACHE_MAX_AGE_MS) {
        samples[index] = { accountId: acct.id, email: acct.email, source: "cache", quota: cached };
      } else {
        samples[index] = { accountId: acct.id, email: acct.email, source: "skipped", skipReason: reason };
      }
    };
    const armTailGraceIfReady = () => {
      if (tailGraceTimer !== undefined || controller.signal.aborted || completedCandidates >= candidates.length) return;
      const remainingMs = Math.max(0, deadline - performance.now());
      if (remainingMs <= 0) return;
      const waitMs = Math.min(tailGraceMs, remainingMs);
      tailGraceTimer = setTimeout(() => {
        tailGraceTimer = undefined;
        if (!controller.signal.aborted) {
          tailGraceTriggered = true;
          controller.abort();
        }
      }, waitMs);
    };
    try {
      await this.#runConcurrent(candidates, ELECTION_CONCURRENCY, async (acct, index) => {
        if (skipAccountIds?.has(acct.id)) {
          samples[index] = { accountId: acct.id, email: acct.email, source: "skipped", skipReason: "excluded-target-failed" };
          completedCandidates += 1;
          return;
        }
        const excluded = this.getUnavailability(acct.id);
        if (excluded) {
          samples[index] = { accountId: acct.id, email: acct.email, source: "skipped", skipReason: excluded.kind, unavailability: excluded };
          completedCandidates += 1;
          return;
        }
        const remainingMs = Math.max(0, deadline - performance.now());
        if (controller.signal.aborted || remainingMs <= 0) {
          // Cancelled before this account started: no observation happens, so no read failure is
          // recorded; the existing cache fallback still applies.
          cacheOrSkip(acct, index, budgetExceeded ? "budget-exceeded" : tailGraceTriggered ? "tail-grace" : "timeout");
          completedCandidates += 1;
          return;
        }
        const rf = this.#readFailures.get(acct.id);
        const cachedForCap = this.getQuota(acct.id);
        const hasFreshCache = Boolean(
          cachedForCap && !cachedForCap.forbidden && !cachedForCap.restricted && now - cachedForCap.fetchedAt <= STANDBY_CACHE_MAX_AGE_MS,
        );
        const capMs = rf && now < rf.nextRetryAt && hasFreshCache && backoffCandidateWaitMs > 0
          ? Math.min(remainingMs, backoffCandidateWaitMs)
          : undefined;
        const candidateController = capMs !== undefined ? new AbortController() : undefined;
        const forwardCancel = candidateController ? () => candidateController.abort() : undefined;
        let candidateTimer: ReturnType<typeof setTimeout> | undefined;
        if (candidateController && forwardCancel && capMs !== undefined) {
          if (controller.signal.aborted) candidateController.abort();
          else controller.signal.addEventListener("abort", forwardCancel, { once: true });
          candidateTimer = setTimeout(() => candidateController.abort(), capMs);
        }
        let attemptFailures = 0;
        try {
          const quota = await this.fetchAccountQuota(acct.id, undefined, {
            source: "election",
            signal: candidateController?.signal ?? controller.signal,
            onAttempt: (event) => { if (event.result === "failed") attemptFailures++; },
          });
          const unavailable = this.getUnavailability(acct.id);
          if (unavailable || quota.forbidden || quota.restricted) {
            samples[index] = { accountId: acct.id, email: acct.email, source: "skipped", skipReason: unavailable?.kind ?? "restricted", unavailability: unavailable };
            return;
          }
          if (attemptFailures > 0) retriedSucceeded++;
          samples[index] = { accountId: acct.id, email: acct.email, source: "live", quota };
          if (isPrimaryHealthy(quota)) armTailGraceIfReady();
        } catch (error) {
          const transient = error instanceof BackendError && (error.code === "TIMEOUT" || error.temporary);
          const unavailable = this.getUnavailability(acct.id);
          if (unavailable) {
            samples[index] = { accountId: acct.id, email: acct.email, source: "skipped", skipReason: unavailable.kind, unavailability: unavailable };
            return;
          }
          const cached = transient || candidateController?.signal.aborted ? this.getQuota(acct.id) : undefined;
          if (cached && !cached.forbidden && !cached.restricted && now - cached.fetchedAt <= STANDBY_CACHE_MAX_AGE_MS) {
            samples[index] = { accountId: acct.id, email: acct.email, source: "cache", quota: cached };
            return;
          }
          // One shared failure vocabulary with the refresh view and readFailure tracking;
          // abort-induced cutoffs name their source instead of a backend error code.
          const skipReason = controller.signal.aborted
            ? (budgetExceeded ? "budget-exceeded" : tailGraceTriggered ? "tail-grace" : "timeout")
            : error instanceof BackendError ? readFailureKindOf(error) : "read-failed";
          samples[index] = { accountId: acct.id, email: acct.email, source: "skipped", skipReason };
        } finally {
          completedCandidates += 1;
          if (candidateTimer !== undefined) clearTimeout(candidateTimer);
          if (candidateController && forwardCancel) controller.signal.removeEventListener("abort", forwardCancel);
          if (completedCandidates >= candidates.length && tailGraceTimer !== undefined) {
            clearTimeout(tailGraceTimer);
            tailGraceTimer = undefined;
          }
        }
      }, REFRESH_STAGGER_MS, controller.signal);
      options.onSummary?.({
        candidates: candidates.length,
        live: samples.filter((s) => s.source === "live").length,
        cache: samples.filter((s) => s.source === "cache").length,
        skipped: samples.filter((s) => s.source === "skipped").length,
        retriedSucceeded,
        budgetExceeded,
        durationMs: Math.round(performance.now() - started),
      });
      return samples;
    } finally {
      clearTimeout(timer);
      if (tailGraceTimer !== undefined) clearTimeout(tailGraceTimer);
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  toUiAccounts(): Account[] {
    return this.#accounts.map((acct) => {
      const norm = this.getQuota(acct.id);
      const unavailability = this.getUnavailability(acct.id);
      const readFailure = this.#readFailures.get(acct.id);
      return {
        id: acct.id,
        email: acct.email,
        label: acct.name ?? undefined,
        subscriptionTier: norm?.tier ?? acct.quota?.subscriptionTier ?? undefined,
        needsAuth: Boolean(unavailability && ["needs-auth", "validation-required", "banned"].includes(unavailability.kind)),
        ...(unavailability ? { unavailability } : {}),
        ...(readFailure ? { readFailure } : {}),
        quota: norm && hasQuotaReadings(norm)
          ? {
              fetchedAt: new Date(norm.fetchedAt).toISOString(),
              windows: norm.groups.flatMap((g) => {
                const items: NonNullable<Account["quota"]>["windows"] = [];
                if (g.w5h) {
                  items.push({
                    label: `${g.name} · 5h`,
                    remaining: g.w5h.remaining === null ? null : g.w5h.remaining * 100,
                    resetAt: g.w5h.resetAt ? new Date(g.w5h.resetAt).toISOString() : null,
                  });
                }
                if (g.weekly) {
                  items.push({
                    label: `${g.name} · weekly`,
                    remaining: g.weekly.remaining === null ? null : g.weekly.remaining * 100,
                    resetAt: g.weekly.resetAt ? new Date(g.weekly.resetAt).toISOString() : null,
                  });
                }
                return items;
              }),
            }
          : undefined,
      };
    });
  }

  buildActiveMonitorView(activeEmail: string | null): QuotaMonitorView {
    const active = this.findAccountByEmail(activeEmail);
    if (!active) return { status: "idle", groups: [] };
    const unavailability = this.getUnavailability(active.id);
    if (unavailability) return { status: "unavailable", accountId: active.id, groups: [], reason: unavailability.kind };
    const norm = this.getQuota(active.id);
    if (!norm || !hasQuotaReadings(norm)) return { status: "unavailable", accountId: active.id, groups: [], reason: "no-quota" };
    const now = this.#now();
    if (now - norm.fetchedAt > ACTIVE_FRESH_MAX_AGE_MS) {
      return {
        status: "unavailable",
        accountId: active.id,
        groups: [],
        reason: "stale",
        previous: {
          checkedAt: new Date(norm.fetchedAt).toISOString(),
          groups: norm.groups.map((g) => ({
            name: g.name,
            windows: [
              ...(g.w5h ? [{ label: "5h", remaining: g.w5h.remaining === null ? null : g.w5h.remaining * 100, resetAt: g.w5h.resetAt ? new Date(g.w5h.resetAt).toISOString() : null }] : []),
              ...(g.weekly ? [{ label: "weekly", remaining: g.weekly.remaining === null ? null : g.weekly.remaining * 100, resetAt: g.weekly.resetAt ? new Date(g.weekly.resetAt).toISOString() : null }] : []),
            ],
          })),
        },
      };
    }

    return {
      status: "ready",
      accountId: active.id,
      checkedAt: new Date(norm.fetchedAt).toISOString(),
      groups: norm.groups.map((g) => {
        const w5 = g.w5h;
        const wk = g.weekly;
        const vals = [w5, wk].filter((w): w is WindowReading => w !== null);
        const zeroResets = vals.filter((w) => w.remaining === 0).map((w) => w.resetAt).filter((r): r is number => r !== null);
        const anyExhausted = vals.some((w) => w.remaining !== null && w.remaining <= EXHAUSTED_THRESHOLD);
        const anyLow = vals.some((w) => w.remaining !== null && w.remaining <= LOW_THRESHOLD);
        const allOk = vals.length > 0 && vals.every((w) => w.remaining !== null && w.remaining > LOW_THRESHOLD);
        const state = anyExhausted ? "exhausted" : anyLow ? "low" : allOk ? "ok" : "unknown";
        const recoverAt = state === "exhausted" && zeroResets.length ? new Date(Math.max(...zeroResets)).toISOString() : undefined;
        return {
          name: g.name,
          state,
          ...(recoverAt ? { recoverAt } : {}),
          windows: [
            ...(w5 ? [{ label: "5h", remaining: w5.remaining === null ? null : w5.remaining * 100, resetAt: w5.resetAt ? new Date(w5.resetAt).toISOString() : null }] : []),
            ...(wk ? [{ label: "weekly", remaining: wk.remaining === null ? null : wk.remaining * 100, resetAt: wk.resetAt ? new Date(wk.resetAt).toISOString() : null }] : []),
          ],
        };
      }),
    };
  }
}
