import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  canUseFastPathSwitch, electAccount, FAST_SWITCH_CACHE_MAX_AGE_MS,
  previewStandbyCandidate, type ElectionDecision,
} from "./server/election.ts";
import { KCalibrator } from "./server/election-calibration.ts";
import { ExternalBurnTracker, canCommitColdReclaim, isColdIdleReclaimDue, nextFailureBackoff, stableHostIdentity } from "./server/election-state.ts";
import { decisionAuditLine, decisionAuditRecord, electionAuditTriggerSource } from "./server/election-audit.ts";
import { verifyAndReselectSwitchTarget } from "./server/election-target-verify.ts";
import { scoreQuotaPhysics, type KResolver } from "./server/election-scoring.ts";
import { AccountProvider } from "./server/account-provider.ts";
import { createAuthorizationExpiry } from "./server/authorization-expiry.ts";
import { ackBlockedPromptSpool, ackQuotaStopSpool, readBlockedPromptSpool, readQuotaStopSpool, writeQuotaStopSpool } from "./server/blocked-prompts.ts";
import { BridgeExitDiagnosticStore } from "./server/bridge-exit-diagnostics.ts";
import { ColdReclaimNegativeCache, coldReclaimRosterFingerprint, hasUnsampledStandbyCandidate } from "./server/cold-reclaim-cache.ts";
import { createElectionLogGate } from "./server/election-log-gate.ts";
import { awaitWithAbort } from "./server/await-with-abort.ts";
import { cleanupLegacyOverrides, isLegacyBridgeCommand } from "./server/legacy-config.ts";
import { credentialSession0Error, guardCredentialDependentAction, isCredentialSession0Blocked } from "./server/credential-access.ts";
import { readErrorLogTail, sanitizeDisplayText, sanitizeLogText } from "./server/error-log.ts";
import { wrapPluginContractHandler } from "./server/rpc-boundary.ts";
import { hostHealthLogLine } from "./server/host-health.ts";
import { BackendError, ManagedBackend } from "./server/managed-backend.ts";
import { AccountNotifier } from "./server/notifications.ts";
import { createOpenBeforeHook, LAUNCH_READY_TIMEOUT_MS } from "./server/open-hook.ts";
import { asCommandArray, isAntigravityProvider, isSessionBusy, isStandardAgyLaunchCommand, isTimelineTruncated, PaseoLocalClient, requireServicePaseo } from "./server/paseo-client.ts";
import { createQuotaReadLogger } from "./server/quota-read-log.ts";
import { ACTIVE_FRESH_MAX_AGE_MS, activeReadRetryDelayMs, isWindowUsable, QuotaStore, REFRESH_ACCOUNT_SYNC_TIMEOUT_MS, resolveGroupForModel, type ElectionSampleSummary, type NormalizedAccountQuota, type NormalizedGroup, type StandbySample } from "./server/quota-store.ts";
import { RuntimeBroker } from "./server/runtime-broker.ts";
import { deterministicResumeMessageId, resumeDedupKey, StateStore, type ElectionAuditEntry, type SwitchTransaction } from "./server/state.ts";
import { SwitchGuardWriter } from "./server/switch-guard.ts";
import { SwitchPublisher } from "./server/switch-publisher.ts";
import { autoContinueLogChannel, electionLogChannel, hostHealthLogChannel, openRetryLogChannel, type PluginLogChannel } from "./server/telemetry-channel.ts";
import { CONTINUATION_PROMPT, SwitchEngine } from "./server/transaction.ts";
import { createAntigravityUsageSource, GENTLE_RECHECK_TIMEOUT_MS } from "./server/usage-source.ts";
import { TICK_EMAIL_READ_TIMEOUT_MS, WinCredError, WinCredService } from "./server/wincred.ts";
import { control, getSnapshot, resumeQuotaTurns, statusUpdates, type Snapshot } from "./shared/contracts.ts";

const AUTH_LIFETIME_MS = 4 * 60_000;
const TICK_NORMAL_MS = 30_000;
const TICK_PRESSURE_MS = 15_000;
// Event-driven sampling (turn end, quota errors/notifications, election, manual refresh) carries
// the normal load; one hour-scale fallback round keeps caches from going arbitrarily stale.
// When any account has a pending read failure or an unconfirmed quota notice, the safety net
// tightens to 5 minutes so a failed observation can never blind automation for an hour.
const FALLBACK_REFRESH_MS = 60 * 60_000;
const DEGRADED_FALLBACK_REFRESH_MS = 5 * 60_000;

/** Safety-net interval: degraded (read failure / unconfirmed notice) → 5min; healthy idle → 1h. */
export function fallbackRefreshIntervalMs(degraded: boolean): number {
  return degraded ? DEGRADED_FALLBACK_REFRESH_MS : FALLBACK_REFRESH_MS;
}
const ACTIVE_POLL_IDLE_SESSIONS_MS = 10 * 60_000;
// Must stay below BADGE_CACHE_MAX_AGE_MS (15min) with margin so idle hosts keep 5h readings fresh.
const ACTIVE_POLL_NO_SESSIONS_MS = 12 * 60_000;
const LOW_PREFETCH_SAMPLE_COOLDOWN_MS = 3 * 60_000;
const WAIT_RESAMPLE_COOLDOWN_MS = 2 * 60_000;
const KEEP_ALIVE_PUSH_MS = 15_000;
const UNCONFIRMED_NOTICE_POLL_MS = 3_000;
const UNCONFIRMED_NOTICE_FAST_WINDOW_MS = 45_000;
const POST_TURN_CHECK_THRESHOLD = 0.15;
const SOFT_SWITCH_ABORT_COOLDOWN_MS = 30_000;
const COLD_PROBE_COOLDOWN_MS = 5 * 60_000;
const TARGET_FRESH_FETCH_TIMEOUT_MS = 12_000;
/** AG-04：runTick 主动轮询有界超时（避免 EMPTY_QUOTA 慢失败阻塞串行控制面 54.5–95s）。 */
export const ACTIVE_POLL_TIMEOUT_MS = 18_000;
/**
 * AG-03：事务内确认性 fetchFreshQuota（quota-notice 实测 / 续跑前核验）只允许占用 tick 串行链
 * 一个小预算；显式 AbortSignal 到期即结束调用方等待，不再把整轮 tick 拖到旧共享读最坏 ~95s。
 */
export const FRESH_QUOTA_VERIFY_TIMEOUT_MS = 8_000;

/** AG-03：带显式小预算 AbortSignal 的确认性额度读取（注入 store 便于确定性测试）。 */
export function createBoundedFreshQuotaFetcher(
  store: Pick<QuotaStore, "fetchAccountQuota">,
  timeoutMs: number = FRESH_QUOTA_VERIFY_TIMEOUT_MS,
): (accountId: string) => Promise<NormalizedAccountQuota> {
  return async (accountId) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    try {
      const task = store.fetchAccountQuota(accountId, timeoutMs, {
        respectReadBackoff: true,
        signal: controller.signal,
      });
      // The explicit signal cancels the shared-read waiter; awaitWithAbort also guarantees this
      // caller's own bound even if an injected store ignores the signal.
      return await awaitWithAbort(task, controller.signal, new Error("fresh quota verification budget exceeded"));
    } finally {
      clearTimeout(timer);
    }
  };
}

/** AG-07：单一分级出口——info 走 stdout，warn/error 才走 stderr。行格式由调用方原样提供。 */
function emitPluginLog(channel: PluginLogChannel, line: string): void {
    if (channel === "error") console.error(sanitizeLogText(line, { maxLength: 300, truncationMarker: "" }));
  else if (channel === "warn") console.warn(line);
  else console.info(line);
}

/** AG-04：仅确诊 quota-error / 快速未确认 quota-notice / 显式 bypass 允许绕过 readFailure 退避窗。 */
export function shouldRespectReadBackoffForActivePoll(input: {
  forceBypassBackoff: boolean;
  hasConfirmedQuotaError: boolean;
  hasFastUnconfirmedNotice: boolean;
}): boolean {
  return !(input.forceBypassBackoff || input.hasConfirmedQuotaError || input.hasFastUnconfirmedNotice);
}

/** AG-04：带独立有界 AbortSignal 的主动轮询助手，区分 read backoff 跳过以免虚增失败计数。 */
export async function runBoundedActivePoll(
  fetchQuota: (signal: AbortSignal, respectReadBackoff: boolean) => Promise<unknown>,
  options: { timeoutMs?: number; respectReadBackoff: boolean; outerSignal?: AbortSignal },
): Promise<{ ok: boolean; skippedByBackoff: boolean }> {
  const timeoutMs = options.timeoutMs ?? ACTIVE_POLL_TIMEOUT_MS;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  if (options.outerSignal?.aborted) controller.abort();
  else options.outerSignal?.addEventListener("abort", forwardAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    await fetchQuota(controller.signal, options.respectReadBackoff);
    return { ok: true, skippedByBackoff: false };
  } catch (error) {
    const skippedByBackoff = error instanceof BackendError
      && error.code === "UNAVAILABLE"
      && error.temporary
      && error.message.endsWith(": read backoff");
    return { ok: false, skippedByBackoff };
  } finally {
    clearTimeout(timer);
    options.outerSignal?.removeEventListener("abort", forwardAbort);
  }
}

/**
 * G3-01: single sanitized funnel for unexpected async failures on fire-and-forget entries
 * (runTick / pushLoop / bootstrap). A rejection here must never escape as an unhandledRejection
 * that crashes the plugin worker; it is masked (emails) and length-capped, then logged as a warn.
 */
function logAsyncFailure(where: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  // AG-R1（派单 140-A）：漏斗升级 sanitizeLogText（邮箱+主目录+凭据+公网 IP），先脱敏后限长。
      console.warn("[antigravity-accounts] " + where + ": " + sanitizeLogText(message, { maxLength: 300, truncationMarker: "" }));
}

/**
 * G3-04: bounded exponential backoff for transient launch-init retries (5s → 10s → 20s → 40s → 60s
 * cap). Pure and exported so the retry cadence is unit-testable without instantiating contribute().
 */
export function launchInitRetryDelayMs(attempt: number): number {
  const step = Math.max(0, Math.min(attempt, 4));
  return Math.min(60_000, 5_000 * 2 ** step);
}

/**
 * R2-G3-02: independent retry state for the auxiliary account-provider endpoint. A start failure
 * never degrades launch management (no hostProblem), but is no longer swallowed forever either:
 * the tick retries on this bounded deadline until the endpoint is up.
 */
export interface ProviderStartRetryState {
  started: boolean;
  attempts: number;
  nextRetryAt: number;
}

/** Retry gate: only an unstarted provider past its deadline is retried (stage flag guards double-start). */
export function shouldRetryProviderStart(state: ProviderStartRetryState, now: number): boolean {
  return !state.started && now >= state.nextRetryAt;
}

/**
 * One provider start attempt. Success sets the stage flag and clears the retry state; failure
 * schedules the next bounded backoff (same cadence authority as launch-init retries) and reports
 * one sanitized warning. NEVER throws and never touches hostProblem — the endpoint is auxiliary,
 * so launch management proceeds regardless (account-provider start() itself throws if re-run
 * after success, which the stage flag prevents).
 */
export async function attemptAccountProviderStart(
  state: ProviderStartRetryState,
  start: () => Promise<void>,
  now: number,
  warn: (message: string) => void,
): Promise<void> {
  if (state.started) return;
  try {
    await start();
    state.started = true;
    state.attempts = 0;
    state.nextRetryAt = 0;
  } catch (error) {
    state.attempts += 1;
    state.nextRetryAt = now + launchInitRetryDelayMs(state.attempts);
    const message = error instanceof Error ? error.message : String(error);
    warn(sanitizeLogText(message, { maxLength: 300, truncationMarker: "" }));
  }
}

/**
 * AG-01（派单 134-C，audit-133-g1 必修）：tick readEmail 失败的有界节流门。
 * 失败负缓存命中（WinCredError.fromFailureCache，退避窗内未拉起助手）静默沿用 activeEmail；
 * 实际探测失败仅首条与每第 10 条输出脱敏 console.error（附累计失败次数）；随后探测成功时
 * 若此前处于连续失败态，输出 1 条脱敏 console.info 恢复日志并归零计数。退避本身在
 * WinCredService（readFailureBackoffMs），本门只约束日志出口，与 election-log-gate 同类根因
 * （每 tick 重复相同行冲爆宿主 500 行日志缓冲）的 readEmail 出口根治。
 */
export function createTickReadEmailReader(readEmail: (options: { force?: boolean; timeoutMs?: number }) => Promise<string | null>) {
  let consecutiveFailures = 0;
  return async function readActiveEmailForTick(currentEmail: string | null): Promise<string | null> {
    try {
      // R240 D-A1：周期 tick 只等待收敛后的 3s 上界；显式切号/写入仍走默认完整助手超时。
      const email = await readEmail({ force: false, timeoutMs: TICK_EMAIL_READ_TIMEOUT_MS });
      if (consecutiveFailures > 0) {
        console.info("[antigravity-accounts] tick readEmail recovered after " + consecutiveFailures + " consecutive failure(s)");
        consecutiveFailures = 0;
      }
      return email;
    } catch (err) {
      if (err instanceof WinCredError && err.fromFailureCache) return currentEmail;
      consecutiveFailures += 1;
      if (consecutiveFailures === 1 || consecutiveFailures % 10 === 0) {
      console.error("[antigravity-accounts] tick readEmail failed:", sanitizeLogText(err instanceof Error ? err.message : String(err), { maxLength: 300, truncationMarker: "" }), "(consecutive failures: " + consecutiveFailures + ")");
      }
      return currentEmail;
    }
  };
}

/** Canonical groups of the synthetic prior quota used by fallback election (stable group ids, not model versions). */
const FALLBACK_ELECTION_GROUPS: NormalizedGroup[] = [
  { groupId: "gemini", name: "Gemini Models", w5h: null, weekly: null },
  { groupId: "claude-gpt", name: "Claude and GPT models", w5h: null, weekly: null },
];

const sameEmail = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && a.toLowerCase() === b.toLowerCase());

const QUOTA_ERROR_CODES = new Set([
  "account_quota_exhausted", "model_quota_exhausted", "quota_exhausted",
  "quota_exceeded", "insufficient_quota", "usage_limit_exceeded", "billing_hard_limit_reached",
]);
const OVERLOAD_ERROR_CODES = new Set(["503", "529", "overloaded", "overloaded_error", "service_unavailable"]);

/**
 * R34（派单 106-C）：桥接把软额度提示（助手文本 + 正常 end_turn）同步转译为该码的
 * JSON-RPC 错误（runtime/agy-bridge.mjs toQuotaNoticeErrorFrame，data.kind="quota-notice"）。
 * Paseo 0.22.1 以 turn_failed 结算（acp-agent.js summarizeACPRequestError 保留 String(code)），
 * 会话落 status="error" + 错误注意力。守护层据此登记「未确认 quota-notice」，仍强制经
 * reconcileQuotaNotices 实时额度 API 实测确认，绝不按硬额度错误直接确认。
 */
export const BRIDGE_QUOTA_NOTICE_ERROR_CODE = "-32042";
export function isBridgeQuotaNoticeFailure(error: { message: string; code?: string }): boolean {
  return error.code?.trim() === BRIDGE_QUOTA_NOTICE_ERROR_CODE;
}

export function isExplicitQuotaFailure(error: { message: string; code?: string }): boolean {
  // 转译的软额度通知不是硬额度错误：消息文本虽命中额度模式，仍须走实测确认，不得直接确认。
  if (isBridgeQuotaNoticeFailure(error)) return false;
  const code = error.code?.trim().toLowerCase().replace(/[\s-]+/g, "_") ?? "";
  const text = error.message.slice(0, 32_768);
  if (QUOTA_ERROR_CODES.has(code)) return true;
  if (OVERLOAD_ERROR_CODES.has(code) ||
      /\b(?:overloaded(?:_error)?|(?:server|provider|model|service)\s+(?:is\s+)?(?:temporarily\s+)?at capacity|per.request token|context length|not\s+(?:an?\s+)?quota|quota\s+(?:is\s+)?not)\b/i.test(text)) {
    return false;
  }
  return [
    /\b(?:quota[_-]exhausted|quota[_-]exceeded|insufficient[_ -]quota|billing[_ -]hard[_ -]limit[_ -]reached)\b/i,
    /\b(?:quota|usage limit|usage quota|credit balance)\s+(?:(?:has|have|is|was|been|already)\s+){0,4}(?:exceeded|exhausted|depleted|used up|reached)\b/i,
    /\b(?:exceeded|exhausted|reached|hit|used up)\s+(?:(?:your|the|this|current|account|available|allowed|daily|weekly|monthly|API)\s+){0,6}(?:quota|usage limit|usage quota|credit balance)\b/i,
    /\byour quota (?:will reset|is scheduled to reset|is set to reset)\b/i,
    // Google's generic quota rejection, e.g. "Resource has been exhausted (e.g. check quota)."
    /\bresource\s+(?:has\s+been\s+)?exhausted\b/i,
    /(?:额度|配额)(?:已经|已|被|已经被)?(?:用尽|耗尽|用完|超限|不足)|(?:已达|已达到|超过)(?:用量|使用|额度|配额)上限/u,
  ].some((re) => re.test(text));
}

/** Quota-suspect failure texts that no pattern matched: logged (masked) to tune detection coverage. */
export function isQuotaSuspectFailure(error: { message: string; code?: string }): boolean {
  // 软额度转译码已有专门登记路径，不属于「未匹配疑似」，避免 quota-suspect 日志刷屏。
  if (isBridgeQuotaNoticeFailure(error)) return false;
  const code = error.code?.trim().toLowerCase() ?? "";
  return /quota|exhausted|resource_exhausted|429|限额|额度|配额/i.test(error.message.slice(0, 4096)) ||
    /quota|exhausted|429/.test(code);
}

function summarizeCurrentQuota(
  quota: NormalizedAccountQuota | undefined,
  requiredGroups: readonly string[],
): ElectionAuditEntry["currentAccountQuota"] {
  if (!quota) return undefined;
  const targetGroups = requiredGroups.length
    ? quota.groups.filter((g) => requiredGroups.includes(g.groupId))
    : quota.groups;
  if (!targetGroups.length) return undefined;
  return targetGroups.map((g) => ({
    groupId: g.groupId,
    w5hRemaining: g.w5h?.remaining ?? null,
    weeklyRemaining: g.weekly?.remaining ?? null,
    w5hResetAt: g.w5h?.resetAt ?? null,
    weeklyResetAt: g.weekly?.resetAt ?? null,
  }));
}

/**
 * Reset boundary of the exhausted windows: undefined = nothing exhausted, null = exhausted with
 * no known future reset, number = the latest future reset (used as the notification episode key).
 */
function exhaustedWindowResetAt(quota: NormalizedAccountQuota | undefined, now: number): number | null | undefined {
  if (!quota) return undefined;
  let exhausted = false;
  const resets: number[] = [];
  for (const g of quota.groups) {
    for (const w of [g.w5h, g.weekly]) {
      if (w && w.remaining !== null && w.remaining <= 0) {
        exhausted = true;
        if (w.resetAt && w.resetAt > now) resets.push(w.resetAt);
      }
    }
  }
  if (!exhausted) return undefined;
  return resets.length ? Math.max(...resets) : null;
}

function formatElectionSummary(audit: ElectionAuditEntry | undefined, accounts: readonly { id: string; email: string }[]): string | undefined {
  if (!audit) return undefined;
  const labelOf = (id: string) => {
    const email = accounts.find((a) => a.id === id)?.email;
    if (!email) return id.slice(0, 6);
    const at = email.indexOf("@");
    const local = at > 0 ? email.slice(0, at) : email;
    return local.length <= 5 ? local : `${local.slice(0, 3)}***${local.slice(-2)}`;
  };
  const reasonDisplay = (reason: string) =>
    reason === "excluded-target-failed" ? "切号失败已排除" : reason;
  const chosen = audit.targetAccountId ? `选中 ${labelOf(audit.targetAccountId)}` : audit.reasonText;
  const prefix = audit.triggerSource === "idle-low" ? "空闲预切 · " : "";
  const top = audit.candidates
    .slice(0, 4)
    .map((c) => `${labelOf(c.accountId)}(${c.eligible ? (c.source === "cache" ? "缓存" : "就绪") : reasonDisplay(c.reason)})`)
    .join("、");
  return top ? `${prefix}${chosen}；候选：${top}` : `${prefix}${chosen}`;
}

/**
 * One structured, account-free daemon log line per election sampling + decision. Attempt-level
 * failure lines alone used to misreport "first attempt failed, retry succeeded" as an election
 * failure; this summary makes the final outcome (live/cache/skipped, retry successes, budget,
 * decision reasonCode, duration) reconstructable from the daemon log. Steady no-sampling exits are
 * deduped by createElectionLogGate (state-change + 10-minute heartbeat); live sampling rounds and
 * switch actions always emit, keeping their legacy line frequency and byte format. Live rounds do
 * not reset the steady heartbeat (R1-1) — only switch actions and explicit resets do.
 */
export function electionLogLine(summary: ElectionSampleSummary, reasonCode: string): string {
  return "[antigravity-accounts] election " + JSON.stringify({ ...summary, reasonCode });
}

/**
 * v0.7.0 keep-alive push dedup: stable content signature of a snapshot. Excludes only volatile
 * bookkeeping — the per-build `revision` counter, `checkedAt` heartbeat timestamps and the
 * transient `quotaRefresh` progress view (refresh progress still reaches the UI through explicit
 * notifySubscribers triggers). Every field the UI actually renders (accounts, statuses, quota
 * windows, resets, titles, errors, automation state, sessions) participates, so any real content
 * change produces a different signature.
 */
const SNAPSHOT_SIGNATURE_VOLATILE_KEYS = new Set(["revision", "checkedAt", "quotaRefresh"]);
export function snapshotContentSignature(snapshot: Snapshot): string {
  return JSON.stringify(snapshot, (key, value) => (SNAPSHOT_SIGNATURE_VOLATILE_KEYS.has(key) ? undefined : value));
}

/** 派单 143-A AG01：订阅 handler 的最小上下文（与 SDK 订阅处理器上下文同型）。 */
export interface StatusUpdatesSubscriptionContext {
  signal: AbortSignal;
  push: (event: Snapshot) => Promise<void> | void;
}

/** 派单 143-A AG01：可注入依赖，供纯测试驱动真实推流状态机（不构造完整插件/不触碰凭据）。 */
export interface StatusUpdatesHandlerDeps {
  buildSnapshot: (refreshMeta: boolean) => Promise<Snapshot>;
  pushSubscribers: Set<() => void>;
  isDisposed: () => boolean;
  logFailure?: (where: string, error: unknown) => void;
  /** 默认生产 KEEP_ALIVE_PUSH_MS（15s）；仅确定性测试注入更短周期。 */
  keepAlivePushMs?: number;
}

/**
 * 派单 143-A AG01：`accounts.status` 订阅处理器（原 index.server.ts 内联实现抽出为可注入工厂）。
 * 同步返回幂等清理函数：真实宿主 0.22.2 subscription-handlers.js 经 adoptOrInvokeCleanup 保管，
 * release 时先 abort 信号（触发监听清理）再 invokeCleanup，两者都只释放同一订阅的
 * 订阅者与 keep-alive 定时器；返回函数本身不返回 Promise，绝不被 async 包装吞掉清理契约。
 * 推流语义保持：首个订阅/显式触发无条件推送；keep-alive 仅在内容签名变化时推送；
 * 同订阅单飞（in-flight 期间只排队一次，循环内取最新快照）；dispose/abort 后不再排定时器。
 */
export function createStatusUpdatesHandler(
  deps: StatusUpdatesHandlerDeps,
): (input: unknown, context: StatusUpdatesSubscriptionContext) => () => void {
  const { buildSnapshot, pushSubscribers, isDisposed } = deps;
  const reportFailure = deps.logFailure ?? logAsyncFailure;
  const keepAlivePushMs = deps.keepAlivePushMs ?? KEEP_ALIVE_PUSH_MS;
  return (_input, context) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pushing = false;
    let queued = false;
    let queuedForce = false;
    // v0.7.0: the first connection and every explicit trigger() push unconditionally; the
    // KEEP_ALIVE_PUSH_MS heartbeat only pushes when the snapshot content signature actually
    // changed, so an idle dashboard no longer receives an identical full snapshot every 15s.
    let lastSignature: string | null = null;
    const pushLoop = async (force: boolean): Promise<void> => {
      if (pushing) {
        queued = true;
        queuedForce = queuedForce || force;
        return;
      }
      pushing = true;
      try {
        do {
          queued = false;
          const forcePush = force || queuedForce;
          queuedForce = false;
          if (context.signal.aborted || isDisposed()) return;
          const snapshot = await buildSnapshot(false);
          const signature = snapshotContentSignature(snapshot);
          if (forcePush || signature !== lastSignature) {
            lastSignature = signature;
            try { await context.push(snapshot); } catch { /* disconnected */ }
          }
        } while (queued && !context.signal.aborted && !isDisposed());
      } finally {
        pushing = false;
        if (timer) { clearTimeout(timer); timer = undefined; }
        if (!context.signal.aborted && !isDisposed()) {
          timer = setTimeout(() => { void pushLoop(false).catch((error) => reportFailure("status push failed", error)); }, keepAlivePushMs);
        }
      }
    };
    const trigger = () => {
      if (timer) { clearTimeout(timer); timer = undefined; }
      void pushLoop(true).catch((error) => reportFailure("status push failed", error));
    };
    const cleanup = () => {
      pushSubscribers.delete(trigger);
      if (timer) { clearTimeout(timer); timer = undefined; }
    };
    pushSubscribers.add(trigger);
    context.signal.addEventListener("abort", cleanup, { once: true });
    void pushLoop(true).catch((error) => reportFailure("status push failed", error));
    return cleanup;
  };
}

/**
 * v0.7.1: the two accounts an auto-switch notification reports, taken from the SETTLED transaction.
 * A fallback re-election replaces `targetEmail` with the newly elected account and rewrites
 * `priorEmail` to whatever is current at that moment, while `originPriorEmail` keeps the account
 * the switch started from. So the settled record — never the original request — names the account
 * finally switched to (or tried last) and the one originally switched away from. Without a settled
 * record (the engine threw before settling) the requested target is the best known answer.
 */
export function settledSwitchAccounts(
  settled: Pick<SwitchTransaction, "targetEmail" | "priorEmail" | "originPriorEmail"> | null | undefined,
  requestedTargetEmail: string,
): { priorEmail: string | null; targetEmail: string } {
  return {
    priorEmail: settled?.originPriorEmail ?? settled?.priorEmail ?? null,
    targetEmail: settled?.targetEmail ?? requestedTargetEmail,
  };
}

/**
 * Synthesize an account-free election summary for a decision exit that performs NO live sampling
 * (the 5min cache fast path or the cooldown-skip of live sampling). Counts come from the cached
 * candidates actually considered; `sampling` marks the exit source so the daemon log can reconstruct
 * every election decision (previously these exits were silent). Live sampling rounds keep their own
 * real summary and never carry this marker, preserving their legacy log byte shape.
 */
export function electionExitSummary(
  candidates: readonly StandbySample[],
  sampling: "fast-path" | "cooldown",
  durationMs = 0,
): ElectionSampleSummary {
  return {
    candidates: candidates.length,
    live: 0,
    cache: candidates.filter((c) => c.source === "cache").length,
    skipped: candidates.filter((c) => c.source === "skipped").length,
    retriedSucceeded: 0,
    budgetExceeded: false,
    durationMs,
    sampling,
  };
}

function recoveryOutcomeDetail(outcome: { reason?: string; skipped?: boolean }): string {
  if (outcome.skipped &&
      outcome.reason !== "workspace-missing" && outcome.reason !== "session-missing" && outcome.reason !== "skipped-by-user") {
    return "会话重载连续失败，切号时已自动隔离（不影响其他会话）；可点击「重新加载」单独恢复。";
  }
  switch (outcome.reason) {
    case "workspace-missing":
      return outcome.skipped
        ? "工作目录不存在，切号时已跳过重载；请修复目录或归档该会话。"
        : "工作目录不存在，无法重载该会话；请修复目录或归档。";
    case "session-missing":
      return "会话已归档或不存在。";
    case "skipped-by-user":
      return "已按你的确认跳过本次切号核验。";
    case "reload-failed":
      return "会话重载失败，等待恢复核验。";
    case "login-mismatch":
      return "会话登录后账号不匹配，等待恢复核验。";
    case "native-id-mismatch":
      return "会话底层记录不一致，等待恢复核验。";
    case "runtime-not-ready":
      return "会话启动未就绪，等待恢复核验。";
    default:
      return `恢复待核验（${outcome.reason}）。`;
  }
}

export default function contribute(server: PluginServerContext) {
  const pushSubscribers = new Set<() => void>();
  let disposed = false;
  let notifyScheduled: ReturnType<typeof setTimeout> | undefined;
  const notifySubscribers = () => {
    if (disposed || notifyScheduled || !pushSubscribers.size) return;
    notifyScheduled = setTimeout(() => {
      notifyScheduled = undefined;
      for (const fn of pushSubscribers) fn();
    }, 180);
  };

  // R220/S-B1 + R228: the one long-lived host owner for background jobs is the real 0.23.0
  // `server.paseo` service handle. R228 removed the 0.22.4 fallback: a missing or incomplete
  // handle throws here, before any handler, hook, timer or background job is registered. A
  // caller-scoped `context.paseo` is never stored or handed to any background job / module field
  // (it dies when that RPC handler returns).
  const servicePaseo = requireServicePaseo(server);
  const paseoClient = new PaseoLocalClient({ serviceApi: servicePaseo });
  const dataDir = paseoClient.dataDir;
  const wincred = new WinCredService({ dataDir });
  // AG-01：tick 读取经节流门（退避缓存命中静默、实际失败首条+每第10条、恢复 1 条 info）。
  const readActiveEmailForTick = createTickReadEmailReader((options) => wincred.readEmail(options));
  const backend = new ManagedBackend(dataDir);
  const quotaReadLogger = createQuotaReadLogger();
  const stateStore = new StateStore(dataDir);
  const pluginStartedAt = Date.now();
  const stableHostId = stableHostIdentity();
  const externalBurnTracker = new ExternalBurnTracker();
  let kCalibrator: KCalibrator | null = null;
  const calibratorFor = (): KCalibrator => (kCalibrator ??= new KCalibrator(stateStore.current.kCalibration));
  const currentKResolver = (): KResolver => {
    const calibrator = calibratorFor();
    return (tier, groupId) => calibrator.getK(tier, groupId);
  };
  const quotaStore = new QuotaStore(backend, {
    onProgress: notifySubscribers,
    onRead: (event) => quotaReadLogger.record(event),
    onFreshQuota: (accountId, quota, account) => {
      // R198 v5: calibrate k_g from clean fresh readings (persisted rolling window) and track external burn.
      try {
        const calibrator = calibratorFor();
        const observed = calibrator.observe(accountId, quota, (account as { subscriptionTier?: string | null } | undefined)?.subscriptionTier ?? null);
        if (observed.changed && stateStore.isAvailable && !stateStore.isQuarantined) {
          const snapshot = calibrator.snapshot();
          void stateStore.update((draft) => { draft.kCalibration = snapshot; })
            .catch((error) => logAsyncFailure("k calibration persist failed", error));
        }
        const activeId = activeEmail ? quotaStore.findAccountByEmail(activeEmail)?.id ?? null : null;
        externalBurnTracker.observe(accountId, quota, Date.now(), activeId);
      } catch (error) {
        logAsyncFailure("fresh quota observation failed", error);
      }
    },
    // One daemon log line when the host enters / leaves host-degraded (state change only).
    onHostHealthChange: (event) => emitPluginLog(hostHealthLogChannel(event), hostHealthLogLine(event)),
  });
  const epoch = randomUUID();
  // Instance-level cancellation for election sampling: dispose aborts in-flight rounds immediately
  // instead of waiting for the backend subprocess teardown to fail the pending requests.
  const electionSamplingAbort = new AbortController();

  let revision = 0;
  // Launch management: the official wrap is primary; a legacy config override that has not been
  // cleaned yet keeps sessions managed the old way. Never both at once (that would stack bridges).
  let wrapNodeExe: string | null = null;
  let wrapBridgePath: string | null = null;
  let wrapEnabled = false;
  let legacyOverrideActive = false;
  let hostProblem = "";
  // G3-04: a permanent hostProblem (unsupported platform) stops the idle tick re-arm; a transient
  // one (fast-phase init failure) is retried by the tick with bounded backoff. Stage flags make the
  // fast phase resumable: broker/provider start() throw if already started, so only retry what failed.
  let hostProblemPermanent = false;
  let brokerStarted = false;
  // R2-G3-02: provider start failures retry independently of hostProblem (auxiliary endpoint).
  const providerRetry: ProviderStartRetryState = { started: false, attempts: 0, nextRetryAt: 0 };
  let initRetryAttempts = 0;
  let nextInitRetryAt = 0;
  const launchManaged = () => !hostProblem && (wrapEnabled || legacyOverrideActive);
  let activeEmail: string | null = null;
  let sessionsCache: Awaited<ReturnType<PaseoLocalClient["listAntigravitySessions"]>> = [];
  let lastDecision: ElectionDecision | null = null;
  let lastDecisionAccountId: string | null = null;
  // R198 v5 cold-idle reclaim clock anchors: only real AG turn end / user manual switch (persisted).
  let lastRealTurnEndRuntime: number | null = null;
  let lastManualSwitchRuntime: number | null = null;
  // Monotonic epoch bumped by real turn end / manual switch / cold toggle; in-flight cold decisions carry it.
  let coldIdleGeneration = 0;
  // R198 r2 建议-2：回退路径 target-fallback 的 switch 审计暂存，仅在最终提交 ready 后记一次。
  let pendingFallbackAudit: {
    targetAccountId: string;
    decision: ElectionDecision;
    currentAccountId: string;
    currentQuota: NormalizedAccountQuota | undefined;
    excludedAccountIds: string[];
  } | null = null;
  let lastAuditedFallbackTxId: string | null = null;
  let lastColdProbeAt = 0;
  // R240 D-A2：冷空闲归位负向 keep 的 15 分钟新鲜缓存；失效点见 record/reuse 与下方显式 clear()。
  const coldReclaimNegativeCache = new ColdReclaimNegativeCache();
  // R1-M1 / R2-O1：所有直接与周期 syncAccounts 都经此唯一跟踪器更新名册/授权元数据指纹；
  // 指纹变化即显式失效负缓存（内部代际递增），同一变化只清一次，后续无变化同步不重复多清新鲜负缓存。
  let lastAccountRosterFingerprint: string | null = null;
  const syncAccountsTracked = async (timeoutMs?: number, outerSignal?: AbortSignal) => {
    const synced = await quotaStore.syncAccounts(timeoutMs, outerSignal);
    const rosterFingerprint = coldReclaimRosterFingerprint(synced);
    if (lastAccountRosterFingerprint !== null && rosterFingerprint !== lastAccountRosterFingerprint) {
      coldReclaimNegativeCache.clear();
    }
    lastAccountRosterFingerprint = rosterFingerprint;
    return synced;
  };
  let lastCandidateSampleAt = 0;
  let lastActivePollAt = 0;
  let lastActivePollAccountId: string | null = null;
  let activePollFailStreak = 0;
  let activePollRetryAt = 0;
  let scheduledRecoveryAt = 0;
  let scheduledRecoveryAttemptedForRefreshAt = 0;
  let forceActivePoll = false;
  let forceActivePollBypassBackoff = false;
  let activePollRequiredAfter = 0;
  let pokedDemand: { model?: string; expiresAt: number } | null = null;
  let softSwitchCooldownUntil = 0;
  let softSwitchAbortStreak = 0;
  let standbyPrefetchPromise: Promise<void> | null = null;
  let autoSwitchFailStreak = 0;
  let autoSwitchBackoffUntil = 0;
  let autoSwitchBackoffAccountId: string | null = null;
  let lastAutoSwitchError = "";
  let lastSyncedAccountsAt = 0;
  let lastBridgeFailureAt = -Infinity;
  let exclusive = false;
  let authorization: { id: string; claim: string; state: string; targetId?: string; expires: number; completing: boolean } | null = null;
  // fix-r6 P4-5 (R3-05): single owner of the expiry cleanup timer. While a session exists a
  // cleanup timer is always pending — a completion in flight at the deadline re-arms a recheck
  // instead of dropping the timer (the old one-shot callback returned without rescheduling).
  const authorizationExpiry = createAuthorizationExpiry({
    getSession: () => authorization,
    onExpire: (pending) => {
      pending.completing = true;
      void backend.cancelAuthorization().catch(() => undefined).finally(() => {
        if (authorization === pending) clearAuthorization();
      });
    },
  });
  let tickTimer: ReturnType<typeof setTimeout> | undefined;
  let tickRunning = false;
  let wakeRequested = false;

  // fix-r5 F1 (G2-A) + R1-1: single gate behind every election log line. Steady no-sampling exits
  // (low prefetch-only / low keep / exhausted cooldown-skip) repeat an unchanged decision every
  // tick; the gate dedups them by state key with a 10-minute heartbeat. Live sampling rounds and
  // switch actions always emit, but only switch actions reset the steady key — the 2-3 minute
  // live prefetch/resample cadence must not restart the heartbeat. clearDecision and the
  // ok/cooldown/unverified early return also reset it so re-entering a steady state logs its first
  // line immediately.
  const electionLogGate = createElectionLogGate();

  /** Single funnel for election log lines: gate first, then the legacy byte-identical format. */
  function emitElectionLog(
    accountId: string,
    summary: ElectionSampleSummary,
    reasonCode: string,
    decision?: Pick<ElectionDecision, "action" | "pressure" | "targetAccountId">,
  ): void {
    if (electionLogGate.shouldEmit({ accountId, summary, reasonCode, decision })) {
      emitPluginLog(electionLogChannel(decision), electionLogLine(summary, reasonCode));
    }
  }

  const clearDecision = (resetSampleAt = false) => {
    lastDecision = null;
    lastDecisionAccountId = null;
    electionLogGate.reset();
    coldReclaimNegativeCache.clear();
    if (resetSampleAt) lastCandidateSampleAt = 0;
    // 派单 109-B（F4）：离开全耗尽等待零延迟同步守卫文件（runTick finally 兜底保留）。
    refreshSwitchGuard();
  };

  const resetAutoSwitchBackoff = () => {
    autoSwitchFailStreak = 0;
    autoSwitchBackoffUntil = 0;
    autoSwitchBackoffAccountId = null;
    lastAutoSwitchError = "";
  };

  const resetSoftSwitchCooldown = () => {
    softSwitchAbortStreak = 0;
    softSwitchCooldownUntil = 0;
  };

  const bumpSoftSwitchCooldown = () => {
    softSwitchAbortStreak = Math.min(4, softSwitchAbortStreak + 1);
    softSwitchCooldownUntil =
      Date.now() + Math.min(5 * 60_000, SOFT_SWITCH_ABORT_COOLDOWN_MS * (2 ** (softSwitchAbortStreak - 1)));
  };

  // R198 v5: non-quota consecutive failure backoff (5m → 15m → 45m), persisted in the ledger.
  async function recordAccountFailure(accountId: string, reasonCode: string): Promise<void> {
    if (reasonCode === "target-not-fresh" || reasonCode === "target-freshness-dropped") return; // quota drift is not a runtime fault
    try {
      if (!stateStore.isAvailable || stateStore.isQuarantined) return;
      const now = Date.now();
      await stateStore.update((draft) => {
        draft.failureBackoff[accountId] = nextFailureBackoff(draft.failureBackoff[accountId], now);
      });
    } catch (error) {
      logAsyncFailure("account failure backoff persist failed", error);
    }
  }

  async function clearAccountFailure(accountId: string): Promise<void> {
    try {
      if (!stateStore.isAvailable || stateStore.isQuarantined) return;
      if (!stateStore.current.failureBackoff[accountId]) return;
      await stateStore.update((draft) => { delete draft.failureBackoff[accountId]; });
    } catch (error) {
      logAsyncFailure("account failure backoff clear failed", error);
    }
  }

  function markRealTurnEnded(now = Date.now()): void {
    coldIdleGeneration += 1;
    lastRealTurnEndRuntime = now;
    if (stateStore.isAvailable && !stateStore.isQuarantined) {
      void stateStore.update((draft) => { draft.lastRealAgTurnEndAt = now; })
        .catch((error) => logAsyncFailure("turn idle timestamp persist failed", error));
    }
  }

  function markManualSwitch(now = Date.now()): void {
    coldIdleGeneration += 1;
    lastManualSwitchRuntime = now;
    if (stateStore.isAvailable && !stateStore.isQuarantined) {
      void stateStore.update((draft) => { draft.lastManualSwitchAt = now; })
        .catch((error) => logAsyncFailure("manual switch timestamp persist failed", error));
    }
  }

  const rankingExtras = (now: number) => ({
    kResolver: currentKResolver(),
    hostId: stableHostId,
    burningAccountIds: externalBurnTracker.burningAccountIds(now),
    failureBackoff: stateStore.current.failureBackoff ?? {},
  });

  /** R198 v5: one sanitized structured decision audit line per actual election/reclaim (no emails/tokens). */
  function emitDecisionAudit(decision: ElectionDecision | null | undefined, currentAccountId: string, currentQuota: NormalizedAccountQuota | undefined): void {
    if (!decision) return;
    const isActualDecision = decision.action === "switch" || (decision.action === "wait" && decision.pressure === "exhausted");
    if (!isActualDecision) return;
    const targetAudit = decision.targetAccountId
      ? decision.audits.find((a) => a.accountId === decision.targetAccountId)
      : undefined;
    let accountId = targetAudit?.accountId ?? currentAccountId;
    let physics = targetAudit?.physics;
    if (!physics && currentQuota && decision.requiredGroups.length) {
      physics = scoreQuotaPhysics(currentQuota, decision.requiredGroups, Date.now(), currentKResolver());
    }
    if (!physics) return;
    emitPluginLog("info", decisionAuditLine(decisionAuditRecord({ accountId, physics, reasonCode: decision.reasonCode })));
  }

  const cachedStandbySamples = (excludeAccountId: string): StandbySample[] =>
    quotaStore.accounts()
      .filter((a) => a.id !== excludeAccountId)
      .map((a): StandbySample => {
        const unavailability = quotaStore.getUnavailability(a.id);
        if (unavailability) return { accountId: a.id, email: a.email, source: "skipped", skipReason: unavailability.kind, unavailability };
        const quota = quotaStore.getQuota(a.id);
        if (!quota) return { accountId: a.id, email: a.email, source: "skipped", skipReason: "no-quota" };
        if (quota.forbidden || quota.restricted) return { accountId: a.id, email: a.email, source: "skipped", skipReason: "account-not-ready" };
        return { accountId: a.id, email: a.email, source: "cache", quota };
      });

  // account-provider v1 (P11): independent read-only endpoint + discovery file for local
  // authenticated callers (e.g. agent-evolver). Auxiliary: its failure never degrades the plugin.
  // v0.7.0: refreshQuota joins the QuotaStore single-flight shared read (dedup + per-account
  // read backoff + HostHealth accounting) instead of bypassing it with a raw backend fetch.
  const accountProvider = new AccountProvider({
    dataDir,
    backend,
    refreshQuotaShared: (accountId, timeoutMs, signal) =>
      quotaStore.fetchAccountQuota(accountId, timeoutMs, { respectReadBackoff: true, signal }),
  });

  const bridgeExitDiagnostics = new BridgeExitDiagnosticStore(dataDir);

  const broker = new RuntimeBroker(dataDir, {
    onChanged: notifySubscribers,
    onBlockedPrompt: () => {
      // v0.7.3 defect B: the bridge spooled a gate-rejected prompt. The file is the authority;
      // wake the tick so ingestion (and the "已登记待补发" UI line) does not wait a full round.
      if (disposed) return;
      notifySubscribers();
      wakeTick();
    },
    onAutoContinueEvent: (event) => {
      // v0.7.4 G5：provider stderr 不被宿主捕获，续跑可观测性经控制通道落到插件日志。
      // 字段仅 agentId/native sessionId/次数/退避/结果/原因，以及 R150 的固定错误类别 category
      // （gen-retry-exhausted / invalid-argument-400），不含助手原文、凭据与邮箱。
      // AG-07：成功/中性进度走 stdout info，仅 abort/breaker/error 走 warn/error。
      emitPluginLog(autoContinueLogChannel(event), "[antigravity-accounts] auto-continue " + JSON.stringify(event));
    },
    onOpenRetryEvent: (event) => {
      // A4：初始 open 降级重试的可观测性经控制通道落到插件日志。
      // 字段仅 agentId/event/method/attempt/maxAttempts/backoffMs/elapsedMs/retryable/reason，
      // reason 已由桥接层严格脱敏，不含凭据与邮箱。
      // AG-07：recovered/completed/retry 走 stdout info，仅 failed 走 warn。
      emitPluginLog(openRetryLogChannel(event), "[antigravity-accounts] open-retry " + JSON.stringify(event));
    },
    onBridgeExitDiagnostic: (event) => {
      // R260：异常退出诊断实时写入 warn 级插件日志并异步持久化最近 20 条脱敏 JSONL 供重启后回查。
      emitPluginLog("warn", "[antigravity-accounts] bridge-exit-diagnostic " + JSON.stringify(event));
      void bridgeExitDiagnostics.record(event).catch((error) => logAsyncFailure("bridge exit diagnostic persist failed", error));
    },
    onPokeQuotaCheck: (event) => {
      if (disposed || !launchManaged()) return;
      const now = Date.now();
      pokedDemand = event.model ? { model: event.model, expiresAt: now + 2 * 60_000 } : null;
      forceActivePoll = true;
      activePollRequiredAfter = Math.max(activePollRequiredAfter, now);
      wakeTick();
    },
    onQuotaStop: (event) => {
      void (async () => {
        if (disposed || !launchManaged()) return;
        const tail = await paseoClient.fetchTailTimeline(event.agentId).catch(() => null);
        const agent = tail?.agent;
        if (!agent || agent.archivedAt || !isAntigravityProvider(agent.provider)) return;
        const turnId = agent.activeTurn?.turnId ??
          tail.entries.filter((e) => e.turnId).at(-1)?.turnId;
        if (!turnId) return;
        const seqEnd = tail.entries.reduce((max, e) => Math.max(max, e.seqEnd), 0);
        const bridge = broker.snapshot().find((b) => b.agentId === event.agentId);
        await engine.recordQuotaStop({
          agentId: event.agentId,
          turnId,
          origin: event.kind === "error" ? "quota-error" : "quota-notice",
          nativeIds: bridge?.sessionIds.length ? bridge.sessionIds : [event.sessionId],
          failedEmail: event.email ?? bridge?.email ?? activeEmail ?? undefined,
          modelId: agent.model ?? undefined,
          timelineSeqEnd: seqEnd,
          lastUserMessageAt: agent.lastUserMessageAt ?? undefined,
        });
        forceActivePoll = true;
        forceActivePollBypassBackoff = true;
        activePollRequiredAfter = Math.max(activePollRequiredAfter, Date.now() - 1_000);
        wakeTick();
      })().catch((error) => logAsyncFailure("quota-stop recording failed", error));
    },
  });

  async function recordElectionAudit(
    decision: ElectionDecision,
    currentAccountId: string,
    currentQuota: NormalizedAccountQuota | undefined,
    triggerSource: ElectionAuditEntry["triggerSource"],
    excludedAccountIds?: readonly string[],
  ): Promise<void> {
    if (decision.pressure !== "exhausted" && decision.action !== "switch") return;
    const now = Date.now();
    const prevAudit = stateStore.current.recentElections.at(-1);
    const duplicateWaitAudit = Boolean(
      decision.action === "wait" &&
      prevAudit &&
      prevAudit.currentAccountId === currentAccountId &&
      prevAudit.action === decision.action &&
      prevAudit.reasonCode === decision.reasonCode &&
      prevAudit.targetAccountId === decision.targetAccountId &&
      now - prevAudit.at < 5 * 60_000,
    );
    if (duplicateWaitAudit) return;
    const currentSnapshot = summarizeCurrentQuota(currentQuota, decision.requiredGroups);
    // G3-01: the audit ledger write is best-effort observability. A write failure (corrupt ledger,
    // ENOSPC, Windows rename EPERM) must degrade to one sanitized warn and keep the in-memory
    // decision — it must never reject out of evaluateAutoSwitch into the void runTick() entry.
    try {
      await stateStore.update((draft) => {
        draft.recentElections.push({
          at: Date.now(),
          currentAccountId,
          pressure: decision.pressure,
          action: decision.action,
          targetAccountId: decision.targetAccountId,
          ...(decision.requiredGroups.length ? { requiredGroups: [...decision.requiredGroups] } : {}),
          ...(triggerSource ? { triggerSource } : {}),
          ...(currentSnapshot ? { currentAccountQuota: currentSnapshot } : {}),
          ...(excludedAccountIds?.length ? { excludedAccountIds: [...excludedAccountIds] } : {}),
          reasonCode: decision.reasonCode,
          reasonText: decision.reasonText,
          candidates: decision.audits.map((a) => ({
            accountId: a.accountId,
            source: a.source,
            eligible: a.eligible,
            reason: a.reason,
            shortResetAt: a.shortResetAt,
            weeklyResetAt: a.weeklyResetAt,
            shortRemaining: a.shortRemaining,
            weeklyRemaining: a.weeklyRemaining,
          })),
        });
      });
    } catch (error) {
      logAsyncFailure("election audit write failed (decision kept in memory)", error);
    }
  }

  function startBackgroundStandbyPrefetch(excludeAccountId: string): void {
    if (disposed || standbyPrefetchPromise) return;
    lastCandidateSampleAt = Date.now();
    const task = quotaStore.sampleCandidatesForElection(excludeAccountId, undefined, undefined, {
      signal: electionSamplingAbort.signal,
      onSummary: (summary) => emitElectionLog(excludeAccountId, summary, "prefetch"),
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (standbyPrefetchPromise === task) standbyPrefetchPromise = null;
        lastCandidateSampleAt = Date.now();
        notifySubscribers();
        if (!disposed && stateStore.current.autoSwitchEnabled &&
            (lastDecision?.pressure === "low" || lastDecision?.pressure === "exhausted")) {
          wakeTick();
        }
      });
    standbyPrefetchPromise = task;
  }

  async function checkTargetFreshForSwitch(
    accountId: string,
    requiredGroups?: readonly string[],
    options?: { softSwitch?: boolean },
  ): Promise<boolean> {
    if (quotaStore.getUnavailability(accountId)) return false;
    const cached = quotaStore.getQuota(accountId);
    const q = cached && Date.now() - cached.fetchedAt <= 60_000
      ? cached
      : await quotaStore.fetchAccountQuota(accountId, TARGET_FRESH_FETCH_TIMEOUT_MS, { retries: 1, retryDelaysMs: [1_000] }).catch(() => cached);
    if (!q || q.forbidden || q.restricted || quotaStore.getUnavailability(accountId)) return false;
    const now = Date.now();
    const groupsToCheck = requiredGroups?.length ? requiredGroups : q.groups.map((g) => g.groupId);
    const windowsOk = groupsToCheck.length > 0 && groupsToCheck.every((gid) => {
      const g = q.groups.find((x) => x.groupId === gid);
      if (!g || !isWindowUsable(g.w5h, now, ACTIVE_FRESH_MAX_AGE_MS) || !isWindowUsable(g.weekly, now, ACTIVE_FRESH_MAX_AGE_MS)) {
        return false;
      }
      return g.w5h.remaining > 0 && g.weekly.remaining > 0;
    });
    if (!windowsOk) return false;
    if (options?.softSwitch) {
      // R198 v5 quiet switch target: still in first pool (Score > 0) or an unopened sealed reserve
      // (only idle-soft may open it). Residual score-0 accounts are never quiet-switch targets.
      const physics = scoreQuotaPhysics(q, groupsToCheck, now, currentKResolver());
      return physics.sealed || physics.score > 0;
    }
    return true;
  }

  const engine = new SwitchEngine({
    state: stateStore,
    readCurrentEmail: async (force = false) => {
      activeEmail = await wincred.readEmail({ force });
      return activeEmail;
    },
    writeAccountCredential: (accountId) => wincred.writeAccount(backend.accountJsonPath(accountId), accountId),
    listAgyPids: () => wincred.listAgyPids(),
    isManagedLaunch: async () => launchManaged(),
    bridges: () => broker.snapshot(),
    getRuntimeAuthEvidence: (agentId, notBefore) => broker.authEvidence(agentId, notBefore),
    closeBridges: (timeoutMs) => broker.closeAll(timeoutMs),
    listSessions: () => paseoClient.listAntigravitySessions(),
    fetchAgent: (id) => paseoClient.fetchAgent(id),
    fetchTailTimeline: (id, options) => paseoClient.fetchTailTimeline(id, options),
    cancelAgent: (id) => paseoClient.cancelAgent(id),
    reloadAgent: (id) => paseoClient.reloadAgent(id),
    sendResumeMessage: (agentId, messageId, text) => paseoClient.sendResumeMessage(agentId, messageId, text),
    getAccountByEmail: (email) => {
      const acct = quotaStore.findAccountByEmail(email);
      return acct ? { id: acct.id, email: acct.email, needsAuth: Boolean(quotaStore.getUnavailability(acct.id)) } : undefined;
    },
    // Live verification reads share the per-account read-failure backoff (P2-A): during a
    // failure period they keep the cached verdict / pending notice instead of re-reading
    // every tick, so they cannot amplify into retry bursts.
    fetchFreshQuota: createBoundedFreshQuotaFetcher(quotaStore),
    getCachedQuota: (accountId) => quotaStore.getQuota(accountId),
    isTargetFreshForSwitch: (accountId, requiredGroups, options) =>
      checkTargetFreshForSwitch(accountId, requiredGroups, options),
    recordAccountFailure: (accountId, reasonCode) => recordAccountFailure(accountId, reasonCode),
    electFallbackTarget: async ({ priorAccountId, excludedAccountIds, exclusionReasons, requiredGroups }) => {
      await syncAccountsTracked().catch(() => undefined);
      const excludeBaseId = priorAccountId ?? "__none__";
      const skipSet = new Set(excludedAccountIds);

      const now = Date.now();
      // Pass canonical quota groups directly to the election; no hardcoded model catalog.
      let requiredGroupIds: string[];
      if (requiredGroups?.length) {
        requiredGroupIds = [...requiredGroups];
      } else {
        const liveSessions = await paseoClient.listAntigravitySessions().catch(() => sessionsCache);
        const activeSessions = liveSessions.filter((s) => !s.archived && s.status !== "closed");
        const running = activeSessions.filter((s) => isSessionBusy(s));
        const demandSessions = running.length > 0 ? running : activeSessions;
        requiredGroupIds = [...new Set(demandSessions.flatMap((s) => {
          const resolved = resolveGroupForModel(s.modelId, FALLBACK_ELECTION_GROUPS);
          return resolved ? [resolved] : [];
        }))];
      }
      if (!requiredGroupIds.length) requiredGroupIds = ["gemini"];

      const realPriorQuota = priorAccountId ? quotaStore.getQuota(priorAccountId) : undefined;
      const buildSyntheticPriorQuota = (ts: number, candidatesList: readonly StandbySample[]): NormalizedAccountQuota => {
        const anyPro = Boolean(realPriorQuota?.isPro || candidatesList.some((c) => c.quota?.isPro));
        return {
          fetchedAt: ts,
          tier: realPriorQuota?.tier ?? (anyPro ? "PRO" : null),
          isPro: anyPro,
          forbidden: false,
          restricted: false,
          modelNames: new Set(),
          groups: [
            {
              groupId: "gemini",
              name: "Gemini Models",
              w5h: { remaining: 0, resetAt: ts + 60_000, observedAt: ts },
              weekly: { remaining: 0, resetAt: ts + 60_000, observedAt: ts },
            },
            {
              groupId: "claude-gpt",
              name: "Claude and GPT models",
              w5h: { remaining: 0, resetAt: ts + 60_000, observedAt: ts },
              weekly: { remaining: 0, resetAt: ts + 60_000, observedAt: ts },
            },
          ],
        };
      };
      const priorAuditQuota = realPriorQuota && !realPriorQuota.forbidden && !realPriorQuota.restricted
        ? realPriorQuota
        : undefined;

      const cachedCandidates = cachedStandbySamples(excludeBaseId).map((c): StandbySample =>
        skipSet.has(c.accountId)
          ? { accountId: c.accountId, email: c.email, source: "skipped", skipReason: "excluded-target-failed" }
          : c,
      );
      const cachedDecision = electAccount({
        now,
        currentAccountId: excludeBaseId,
        currentQuota: buildSyntheticPriorQuota(now, cachedCandidates),
        requiredModelIds: [],
        requiredGroupIds,
        candidates: cachedCandidates,
        cooldown: stateStore.current.cooldown,
        lastUsedAt: stateStore.current.lastUsedAt,
        excludedAccountIds,
        ...(exclusionReasons ? { excludedAccountReasons: exclusionReasons } : {}),
        ...rankingExtras(now),
        forceZeroSwitch: true,
      });

      let decision = cachedDecision;
      let sampleSummary: ElectionSampleSummary | undefined;
      if (!canUseFastPathSwitch(cachedDecision, cachedCandidates, now, FAST_SWITCH_CACHE_MAX_AGE_MS)) {
        const candidates = await quotaStore.sampleCandidatesForElection(excludeBaseId, undefined, skipSet, {
          signal: electionSamplingAbort.signal,
          onSummary: (s) => { sampleSummary = s; },
        });
        const sampleNow = Date.now();
        lastCandidateSampleAt = sampleNow;
        decision = electAccount({
          now: sampleNow,
          currentAccountId: excludeBaseId,
          currentQuota: buildSyntheticPriorQuota(sampleNow, candidates),
          requiredModelIds: [],
          requiredGroupIds,
          candidates,
          cooldown: stateStore.current.cooldown,
          lastUsedAt: stateStore.current.lastUsedAt,
          excludedAccountIds,
          ...(exclusionReasons ? { excludedAccountReasons: exclusionReasons } : {}),
          ...rankingExtras(sampleNow),
          forceZeroSwitch: true,
        });
      }
      // One structured line per decision (steady duplicates suppressed by the gate): the live
      // sampling summary, or a synthesized fast-path summary when the 5min cache fast path skipped
      // sampling. A confirmed fast-path switch always emits.
      emitElectionLog(excludeBaseId, sampleSummary ?? electionExitSummary(cachedCandidates, "fast-path"), decision.reasonCode, decision);
      emitDecisionAudit(decision, excludeBaseId, priorAuditQuota);

      if (decision.action !== "switch" || !decision.targetAccountId) {
        pendingFallbackAudit = null;
        await recordElectionAudit(decision, excludeBaseId, priorAuditQuota, "target-fallback", excludedAccountIds);
        return null;
      }
      const target = quotaStore.getAccount(decision.targetAccountId);
      if (!target || quotaStore.getUnavailability(target.id)) {
        pendingFallbackAudit = null;
        return null;
      }
      // R198 r2 建议-2：可用性检查通过后仅暂存，待事务最终提交 ready 后再记一次 target-fallback 审计。
      pendingFallbackAudit = {
        targetAccountId: target.id,
        decision,
        currentAccountId: excludeBaseId,
        currentQuota: priorAuditQuota,
        excludedAccountIds: [...excludedAccountIds],
      };
      return {
        accountId: target.id,
        email: target.email,
        requiredGroups: decision.requiredGroups,
      };
    },
    // v0.7.3 defect B: durable rejection spool written by the bridge under the plugin data dir.
    blockedPromptSpool: {
      read: () => readBlockedPromptSpool(dataDir),
      ack: (files) => ackBlockedPromptSpool(dataDir, files),
    },
    // R2-G3-01: quota-stop registrations spool through the SAME mechanism when the ledger write
    // fails; the engine replays them via ingestQuotaStopSpool once the ledger recovers.
    quotaStopSpool: {
      read: () => readQuotaStopSpool(dataDir),
      ack: (files) => ackQuotaStopSpool(dataDir, files),
      write: (record) => writeQuotaStopSpool(dataDir, record),
    },
    onChanged: () => {
      notifySubscribers();
      // 229-3：唯一发布者从已提交账本投影闸门/守卫/lastSwitch。
      publisher.republish();
      const settledTx = engine.transaction;
      if (
        settledTx &&
        settledTx.phase === "ready" &&
        pendingFallbackAudit &&
        settledTx.accountId === pendingFallbackAudit.targetAccountId &&
        settledTx.id !== lastAuditedFallbackTxId
      ) {
        const staged = pendingFallbackAudit;
        pendingFallbackAudit = null;
        lastAuditedFallbackTxId = settledTx.id;
        void recordElectionAudit(staged.decision, staged.currentAccountId, staged.currentQuota, "target-fallback", staged.excludedAccountIds)
          .catch((error) => logAsyncFailure("fallback audit failed", error));
      } else if (settledTx && settledTx.phase === "canceled") {
        pendingFallbackAudit = null;
      }
    },
    onCredentialTrust: (credential) => { publisher.setStartupCredential(credential); },
  });

  // R37 (dispatch 107-C): cross-plugin switch guard file. session-workbench's goal engine reads
  // it to defer synthetic continuations while a real switch is in flight and to resume on demand
  // after settlement. Only coordination state is written (never emails/tokens); atomic serialized
  // writes with heartbeat throttling; dispose writes the idle release state on reload/stop.
  const switchGuard = new SwitchGuardWriter(dataDir, { epoch });
  // 229-3：唯一发布者。只读已提交账本 + 明确显示输入；闸门仅在完整命令变化时应用，writer.update 永远执行。
  const publisher = new SwitchPublisher({
    readCommitted: () => stateStore.isAvailable ? stateStore.current.transaction : null,
    // R114-r3 R3-R1: quarantine is unknown switch state, not "no transaction"; force closed gate
    // and never let republish overwrite an active on-disk switch-guard with idle.
    ledgerQuarantined: () => stateStore.isQuarantined,
    applyGate: (gate) => { broker.setGate(gate.blocked, { allowAgentIds: gate.allowAgentIds }); },
    writer: switchGuard,
    readDisplay: () => ({
      resuming: engine.isResuming,
      pendingResumeAgentIds: engine.pendingResumeAgentIds,
      // 派单 109-B（F4）：全账号耗尽进入选举 wait 时诚实标记，读侧展示等待额度恢复。
      quotaWaiting: lastDecision?.action === "wait" && lastDecision?.pressure === "exhausted",
      // AG-01：关闭自动切号、当前账号持续不可验或处于自动切号退避期时，非活动态不输出误导性等待名单。
      suppressIdlePendingResumes:
        !stateStore.current.autoSwitchEnabled ||
        lastDecision?.reasonCode === "current-state-unverified" ||
        Date.now() < autoSwitchBackoffUntil,
    }),
    resolveAccountIdByEmail: (email) => quotaStore.findAccountByEmail(email)?.id,
    now: () => Date.now(),
  });
  const refreshSwitchGuard = () => {
    if (disposed) return;
    publisher.republish();
  };

  const notifier = new AccountNotifier({
    send: (input) => server.notifications.send(input),
    onResult: (kind, status, reason) => {
      if (status !== "sent") {
        console.warn(`[antigravity-accounts] notification ${kind}: ${status}${reason ? ` (reason=${reason})` : ""}`);
      }
    },
  });

  let resolveLaunchReady!: () => void;
  const launchReadyPromise = new Promise<void>((resolve) => { resolveLaunchReady = resolve; });

  let hooksRegistered = false;
  function registerHooks() {
    if (hooksRegistered) return;
    hooksRegistered = true;
    server.addHook("agent.open.before", createOpenBeforeHook({
      launchReady: launchReadyPromise,
      wrapEnabled: () => wrapEnabled,
      wrap: () => (wrapNodeExe && wrapBridgePath ? [wrapNodeExe, wrapBridgePath, dataDir] : null),
      disposed: () => disposed,
      onTimeout: (agentId) => console.warn(
        `[antigravity-accounts] launch init not ready within ${LAUNCH_READY_TIMEOUT_MS}ms; agent ${agentId} opens without wrap this time.`,
      ),
    }));
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }) => {
      if (disposed || !launchManaged() || !isAntigravityProvider(agent.provider) || !turnId) return;
      // R198 v5: only a real AG turn ending moves the cold-idle clock; quota polling never does.
      markRealTurnEnded(Date.now());
      // R114-r3 Z2: routine turn settlement needs a readable ledger. While capacity-quarantined
      // (or otherwise unavailable) skip it silently; failed quota turns below still fall through
      // to the durable quota-stop spool, so no operational safety event is dropped.
      if (stateStore.isAvailable && !stateStore.isQuarantined) {
        await engine.settleTurnOutcome(agent.id, turnId, outcome.kind);
        resetSoftSwitchCooldown();
      }
      if (outcome.kind === "completed") {
        // R198 v5: the first healthy completed turn clears non-quota failure backoff for this account.
        const activeId = quotaStore.findAccountByEmail(activeEmail)?.id;
        if (activeId) await clearAccountFailure(activeId);
      }
      if (outcome.kind === "failed" && !isExplicitQuotaFailure(outcome.error) && isQuotaSuspectFailure(outcome.error)) {
        console.warn("[antigravity-accounts] quota-suspect turn failure unmatched " + JSON.stringify({
          code: outcome.error.code?.slice(0, 64),
          // AG-R1：先脱敏（含主目录）后限长，修复原 slice 先于掩码的顺序缺陷。
        message: sanitizeLogText(outcome.error.message, { maxLength: 200, truncationMarker: "" }),
        }));
      }
      // R34（派单 106-C）：桥接转译的软额度通知（-32042）优先登记为 quota-notice，交由
      // reconcileQuotaNotices 实时额度 API 实测裁决；即使 IPC onQuotaStop 在热重载瞬间丢失，
      // 本钩子也兜底登记（同 agentId+turnId 在 #applyQuotaStop 幂等去重）。强制活体 polling。
      if (outcome.kind === "failed" && isBridgeQuotaNoticeFailure(outcome.error)) {
        const tail = await paseoClient.fetchTailTimeline(agent.id).catch(() => null);
        const seqEnd = tail?.entries.reduce((max, e) => Math.max(max, e.seqEnd), 0) ?? 0;
        const bridge = broker.snapshot().find((b) => b.agentId === agent.id);
        await engine.recordQuotaStop({
          agentId: agent.id,
          turnId,
          origin: "quota-notice",
          nativeIds: bridge?.sessionIds.length ? bridge.sessionIds : [],
          failedEmail: bridge?.email ?? activeEmail ?? undefined,
          modelId: tail?.agent?.model ?? undefined,
          timelineSeqEnd: seqEnd,
          lastUserMessageAt: tail?.agent?.lastUserMessageAt ?? undefined,
        });
        forceActivePoll = true;
        forceActivePollBypassBackoff = true;
        activePollRequiredAfter = Math.max(activePollRequiredAfter, Date.now() - 1_000);
        wakeTick();
      } else if (outcome.kind === "failed" && isExplicitQuotaFailure(outcome.error)) {
        const tail = await paseoClient.fetchTailTimeline(agent.id).catch(() => null);
        const seqEnd = tail?.entries.reduce((max, e) => Math.max(max, e.seqEnd), 0) ?? 0;
        const bridge = broker.snapshot().find((b) => b.agentId === agent.id);
        await engine.recordQuotaStop({
          agentId: agent.id,
          turnId,
          origin: "quota-error",
          nativeIds: bridge?.sessionIds ?? [],
          failedEmail: bridge?.email ?? activeEmail ?? undefined,
          modelId: tail?.agent?.model ?? undefined,
          timelineSeqEnd: seqEnd,
          lastUserMessageAt: tail?.agent?.lastUserMessageAt ?? undefined,
        });
        forceActivePoll = true;
        forceActivePollBypassBackoff = true;
        activePollRequiredAfter = Math.max(activePollRequiredAfter, Date.now() - 1_000);
        wakeTick();
      } else if (stateStore.current.autoSwitchEnabled && !exclusive && !authorization && !engine.inFlight) {
        const activeAcct = quotaStore.findAccountByEmail(activeEmail);
        if (activeAcct && !quotaStore.getUnavailability(activeAcct.id)) {
          const q = quotaStore.getQuota(activeAcct.id);
          const now = Date.now();
          // AG-04：普通完成回合遵守 readFailure 退避窗，不每 30s 强打故障上游。
          const rf = quotaStore.readFailure(activeAcct.id);
          const needsPostTurnCheck = !q ||
            now - q.fetchedAt >= 30_000 ||
            q.groups.some((g) =>
              (g.w5h?.remaining ?? 1) <= POST_TURN_CHECK_THRESHOLD ||
              (g.weekly?.remaining ?? 1) <= POST_TURN_CHECK_THRESHOLD,
            );
          if (needsPostTurnCheck && !(rf && now < rf.nextRetryAt)) {
            forceActivePoll = true;
            activePollRequiredAfter = Math.max(activePollRequiredAfter, now - 1_000);
            wakeTick();
          }
        }
      }
    });
  }

  /**
   * v0.7.0 steady-state cache: once a reconcile fully settles (config readable, no pending legacy
   * cleanup), remember the bridge file and config.json identities (mtime + size). Later ticks only
   * stat both files; the full read + SHA-256 + config parse + legacy scan runs again only when a
   * file changed/went missing, at startup, or on an explicit manual operation (force). Failed or
   * pending reconciles never populate the cache, so their tick retry semantics are unchanged.
   */
  let launchReconcileCache: {
    bridgeMtimeMs: number; bridgeSize: number; configMtimeMs: number; configSize: number;
  } | null = null;

  /**
   * Keeps launch management coherent: stage the stable bridge, resolve a genuine node executable,
   * clean any legacy config override through the official hot-applying patch, and enable the wrap
   * only for the standard agy ACP launch. Idempotent; retried by the tick until it succeeds.
   */
  async function reconcileLaunchMode(force = false): Promise<void> {
    try {
      const configPath = join(paseoClient.home, "config.json");
      if (!force && launchReconcileCache && wrapBridgePath) {
        const [bridgeStat, configStat] = await Promise.all([
          stat(wrapBridgePath).catch(() => null),
          stat(configPath).catch(() => null),
        ]);
        if (
          bridgeStat && configStat &&
          bridgeStat.mtimeMs === launchReconcileCache.bridgeMtimeMs &&
          bridgeStat.size === launchReconcileCache.bridgeSize &&
          configStat.mtimeMs === launchReconcileCache.configMtimeMs &&
          configStat.size === launchReconcileCache.configSize
        ) {
          return; // steady state: nothing changed, keep the cached wrap decision
        }
      }
      wrapBridgePath = await paseoClient.prepareBridge();
      wrapNodeExe ??= await paseoClient.resolveNodeExecutable();
      let command: string[] | null = null;
      let configReadable = true;
      try {
        const cfg = await paseoClient.loadConfig();
        command = asCommandArray(cfg.agents?.providers?.antigravity?.command);
      } catch {
        configReadable = false;
      }
      if (command && isLegacyBridgeCommand(command, dataDir)) {
        const cleanup = await cleanupLegacyOverrides(paseoClient);
        if (cleanup.restored.length) {
          // 派单 144-A AG03：整条告警经共享日志漏斗（主目录整段 ~，凭据/邮箱隐藏），备份绝对路径不再裸打。
          console.warn(sanitizeLogText(
            `[antigravity-accounts] restored legacy launch override (${cleanup.restored.join(", ")}); backup: ${cleanup.backupPath ?? "n/a"}`,
          ));
        }
        if (!cleanup.clean) {
          // The old override still manages sessions; returning wrap now would stack two bridges.
          legacyOverrideActive = true;
          wrapEnabled = false;
          launchReconcileCache = null; // pending cleanup must keep its tick retry
        if (cleanup.error) console.warn("[antigravity-accounts] legacy launch cleanup pending: " + sanitizeLogText(cleanup.error, { maxLength: 300, truncationMarker: "" }));
          return;
        }
        legacyOverrideActive = false;
        try {
          const cfg = await paseoClient.loadConfig();
          command = asCommandArray(cfg.agents?.providers?.antigravity?.command);
        } catch {
          command = null;
          configReadable = false;
        }
      } else {
        legacyOverrideActive = false;
      }
      if (!configReadable) {
        wrapEnabled = false;
        launchReconcileCache = null; // unreadable config must be retried, never cached as settled
        return;
      }
      const custom = Boolean(command) && !isStandardAgyLaunchCommand(command!, process.platform);
      wrapEnabled = Boolean(wrapNodeExe && wrapBridgePath) && !custom;
      if (!wrapNodeExe) console.warn("[antigravity-accounts] no genuine node executable found; launch wrap disabled.");
      if (custom) console.warn("[antigravity-accounts] custom antigravity command detected; launch wrap disabled to preserve it.");
      lastBridgeFailureAt = -Infinity;
      // Fully settled: record file identities so steady-state ticks skip read/hash/parse/scan.
      const [bridgeStat, configStat] = await Promise.all([
        stat(wrapBridgePath).catch(() => null),
        stat(configPath).catch(() => null),
      ]);
      launchReconcileCache = bridgeStat && configStat
        ? {
            bridgeMtimeMs: bridgeStat.mtimeMs, bridgeSize: bridgeStat.size,
            configMtimeMs: configStat.mtimeMs, configSize: configStat.size,
          }
        : null;
    } catch (error) {
      launchReconcileCache = null;
      const now = Date.now();
      if (now - lastBridgeFailureAt < 5 * 60_000) return;
      lastBridgeFailureAt = now;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const detail = typeof code === "string" && /^E[A-Z0-9_]{1,30}$/.test(code) ? " code=" + code : "";
      console.warn("[antigravity-accounts] reconcile launch mode failed" + detail);
    }
  }

  // Fast phase: everything the launch wrap needs. The open hook waits only for this (bounded).
  // G3-04: resumable — stage flags skip an already-started broker/provider (start() throws if re-run),
  // so a transient failure can be retried without double-starting the listeners.
  async function runLaunchInit(): Promise<void> {
    if (process.platform !== "win32" && process.platform !== "linux") {
      hostProblem = "antigravity-accounts 仅支持 Windows 与 Linux 主机。";
      hostProblemPermanent = true;
      return;
    }
    if (!brokerStarted) {
      await broker.start();
      brokerStarted = true;
    }
    // R2-G3-02: auxiliary endpoint — a failure never degrades launch management, but schedules an
    // independent bounded retry (the tick picks it up) instead of being swallowed forever.
    await attemptAccountProviderStart(providerRetry, () => accountProvider.start(), Date.now(), warnProviderStartFailure);
    await engine.initialize();
    // R198 v5: restore persisted calibration / cold-idle clock anchors after the ledger is loaded.
    kCalibrator = new KCalibrator(stateStore.current.kCalibration);
    if (lastRealTurnEndRuntime === null) lastRealTurnEndRuntime = stateStore.current.lastRealAgTurnEndAt;
    if (lastManualSwitchRuntime === null) lastManualSwitchRuntime = stateStore.current.lastManualSwitchAt;
    // v0.7.4 G5：把持久化的自动续跑配置同步给已连接/将重连的桥接层。
    broker.setAutoContinueConfig(stateStore.current.autoContinue);
    await reconcileLaunchMode();
  }

  const warnProviderStartFailure = (message: string) =>
    console.warn("[antigravity-accounts] account-provider start failed (bounded retry scheduled): " + message);

  // Slow phase: account state. Its failure must not disable launch management; the tick retries.
  async function runAccountInit(): Promise<void> {
    activeEmail = await wincred.readEmail({ force: true }).catch((err) => {
      // C2: error text goes through the repo redaction funnel (maskEmails + 300-char cap).
      console.error("[antigravity-accounts] startup readEmail failed:", sanitizeLogText(err instanceof Error ? err.message : String(err), { maxLength: 300, truncationMarker: "" }));
      return null;
    });
    await syncAccountsTracked().catch((err) => {
      console.error("[antigravity-accounts] startup syncAccounts failed:", sanitizeLogText(err instanceof Error ? err.message : String(err), { maxLength: 300, truncationMarker: "" }));
    });
    lastSyncedAccountsAt = Date.now();
    sessionsCache = await paseoClient.listAntigravitySessions().catch(() => []);
  }

  const launchReady = (async () => {
    try {
      await runLaunchInit();
    } catch (error) {
      // 派单 144-A AG02：hostProblem 会进入 accounts.snapshot/control 成功返回与状态推送直至 UI，
      // 必须先经显示级共享漏斗再限长（保留失败原因，隐藏路径/凭据/邮箱/公网 IP）。
      hostProblem = sanitizeDisplayText(error instanceof Error ? error.message : "无法初始化本机 AGY 会话保护。", { maxLength: 300, truncationMarker: "" });
    } finally {
      resolveLaunchReady();
    }
  })();

  const initialized = (async () => {
    await launchReady;
    if (hostProblem) return;
    await runAccountInit();
  })();

  // G3-04: transient fast-phase failure → bounded-backoff retry from the tick. On success clear
  // hostProblem and re-run the slow phase; on failure keep hostProblem and schedule the next attempt.
  async function retryLaunchInit(): Promise<void> {
    try {
      await runLaunchInit();
      if (hostProblemPermanent) return;
      hostProblem = "";
      initRetryAttempts = 0;
      nextInitRetryAt = 0;
      await runAccountInit();
    } catch (error) {
      hostProblem = sanitizeDisplayText(error instanceof Error ? error.message : "无法初始化本机 AGY 会话保护。", { maxLength: 300, truncationMarker: "" });
      initRetryAttempts += 1;
      nextInitRetryAt = Date.now() + launchInitRetryDelayMs(initRetryAttempts);
      logAsyncFailure("launch init retry failed", error);
    }
  }
  registerHooks();

  // Native usage panel source (plan A1): one fixed pool account backed by the in-memory quota
  // snapshot. Automatic cycles add zero vendor requests; a user-triggered manual refresh and the
  // first/stale-5h self-heal share one bounded single-account read (never blocking the panel).
  server.registerUsageSource(createAntigravityUsageSource({
    initialized,
    readSnapshot: () => buildSnapshot(false),
    activeAccount: () => {
      const acct = quotaStore.findAccountByEmail(activeEmail);
      return acct && !quotaStore.getUnavailability(acct.id) ? { id: acct.id } : undefined;
    },
    activeObservedAt: () => {
      const acct = quotaStore.findAccountByEmail(activeEmail);
      const quota = acct ? quotaStore.getQuota(acct.id) : undefined;
      return quota && quota.fetchedAt > 0 ? quota.fetchedAt : 0;
    },
    isBusy: () => exclusive || Boolean(authorization) || engine.inFlight,
    // Shared-read path: dedupes with refreshAll (so an in-flight refresh no longer yields
    // `undefined` and a manual refresh bar), respects per-account read backoff, and aborts this
    // caller's own wait on the usage-source timeout without cancelling the underlying read.
    recheckAccount: (accountId, signal) => {
      if (!quotaStore.getAccount(accountId) || quotaStore.getUnavailability(accountId)) return undefined;
      return quotaStore.fetchAccountQuota(accountId, GENTLE_RECHECK_TIMEOUT_MS, {
        signal,
        respectReadBackoff: true,
      }).then(() => {
        notifySubscribers();
      });
    },
  }));

  function wakeTick() {
    if (disposed || hostProblemPermanent) return;
    if (tickRunning) { wakeRequested = true; return; }
    if (tickTimer) { clearTimeout(tickTimer); tickTimer = undefined; }
    tickTimer = setTimeout(() => { void runTick().catch((error) => logAsyncFailure("tick failed", error)); }, 50);
  }

  async function runTick() {
    if (disposed || tickRunning) return;
    tickRunning = true;
    wakeRequested = false;
    let nextDelay = TICK_NORMAL_MS;
    try {
      await initialized;
      if (disposed) return;
      if (hostProblem) {
        // G3-04: transient init failure → bounded-backoff retry from the tick; permanent unsupported
        // platform → no retry and (in finally) no idle re-arm.
        if (!hostProblemPermanent && Date.now() >= nextInitRetryAt) {
          await retryLaunchInit();
        }
        if (hostProblem) {
          nextDelay = hostProblemPermanent
            ? TICK_NORMAL_MS
            : Math.min(60_000, Math.max(5_000, nextInitRetryAt - Date.now()));
          return;
        }
      }

      // R2-G3-02: retry a failed auxiliary provider start on its own bounded deadline. This never
      // sets hostProblem and never blocks launch management; success clears the retry state.
      if (shouldRetryProviderStart(providerRetry, Date.now())) {
        await attemptAccountProviderStart(providerRetry, () => accountProvider.start(), Date.now(), warnProviderStartFailure);
      }

      // v0.7.3 defect B: ingest gate-rejected prompt registrations even mid-transaction, so
      // the ledger and UI stay current while the gate is closed; dispatch waits for settlement.
      await engine.ingestBlockedPrompts().catch(() => undefined);
      // R2-G3-01: replay quota-stop registrations spooled during a ledger write-failure window.
      await engine.ingestQuotaStopSpool().catch(() => undefined);

      const now = Date.now();
      if (!quotaStore.accounts().length || now - lastSyncedAccountsAt >= 60_000) {
        await syncAccountsTracked().catch(() => undefined);
        lastSyncedAccountsAt = now;
      }

      if (!exclusive && !authorization && !engine.inFlight) {
        await reconcileLaunchMode();
        // 派单 152-B（R60）：WinCred win32=1312 是环境阻塞，自动恢复/自动切号不得发起；
        // 仅真实成功探测（自动退避到期或用户手动凭据动作）清空该状态后才恢复自动路径。
        if (launchManaged() && !isCredentialSession0Blocked(wincred.credentialAccess)) {
          await engine.maybeAutoRecover().catch(() => undefined);
        }
        activeEmail = await readActiveEmailForTick(activeEmail);
        sessionsCache = await paseoClient.listAntigravitySessions().catch(() => sessionsCache);
        if (stateStore.current.pendingResumes.some((r) => r.dispatchState === "needs-user-check")) {
          await engine.pruneStaleResumes().catch(() => undefined);
        }
      }

      const liveSessions = sessionsCache.filter((s) => !s.archived && s.status !== "closed");
      const runningSessions = liveSessions.filter((s) => isSessionBusy(s));
      const hasActiveResumes = stateStore.current.pendingResumes.some((r) => r.dispatchState !== "needs-user-check");

      if (!exclusive && !authorization && !engine.inFlight) {
        const priorityId = quotaStore.findAccountByEmail(activeEmail)?.id;
        // Safety net: pending read failures or unconfirmed notices tighten the fallback to 5min;
        // fully healthy idle hosts keep the hour-scale round. Per-account backoff still gates retries.
        const needsSafetyNet = quotaStore.accounts().some((a) => quotaStore.readFailure(a.id)) ||
          stateStore.current.pendingResumes.some((r) => r.origin === "quota-notice" && !r.confirmed);
        if (now - quotaStore.lastRefreshAllAt() >= fallbackRefreshIntervalMs(needsSafetyNet)) {
          scheduledRecoveryAt = 0;
          void quotaStore.refreshAll("scheduled", undefined, priorityId)?.then(notifySubscribers).catch(() => undefined);
        } else {
          const transientIds = quotaStore.lastTransientFailureIds();
          if (transientIds.length > 0 && quotaStore.lastRefreshAllAt() > scheduledRecoveryAttemptedForRefreshAt) {
            if (scheduledRecoveryAt === 0) {
              scheduledRecoveryAt = now + 60_000;
            }
            if (now >= scheduledRecoveryAt) {
              scheduledRecoveryAttemptedForRefreshAt = quotaStore.lastRefreshAllAt();
              scheduledRecoveryAt = 0;
              void quotaStore.refreshAll("scheduled", [...transientIds], priorityId)?.then(notifySubscribers).catch(() => undefined);
            }
          }
        }
      }

      if (!exclusive && !authorization && !engine.inFlight) {
        const activeAccount = quotaStore.findAccountByEmail(activeEmail);
        if (lastDecisionAccountId !== null && activeAccount?.id !== lastDecisionAccountId) {
          clearDecision(true);
        } else if (!stateStore.current.autoSwitchEnabled && liveSessions.length === 0 && !hasActiveResumes) {
          clearDecision();
        }
        if (autoSwitchBackoffAccountId !== null && activeAccount?.id !== autoSwitchBackoffAccountId) {
          resetAutoSwitchBackoff();
          resetSoftSwitchCooldown();
        }
        const shouldMonitorActive = stateStore.current.autoSwitchEnabled || liveSessions.length > 0 || hasActiveResumes;

        // Health-based availability alert, independent of the auto-switch setting.
        const knownAccounts = quotaStore.accounts();
        if (knownAccounts.length > 0) {
          if (knownAccounts.every((a) => quotaStore.getUnavailability(a.id))) {
            void notifier.notifyAllAccountsUnavailable();
          } else {
            notifier.resetAvailability();
          }
        }

        // Gate on REAL account locks only. A transient quota-read failure (empty groups/timeout/5xx)
        // never enters getUnavailability, so polling, notice confirmation, resumes and election keep
        // running in degraded-confidence mode instead of blinding the whole automation pipeline.
        if (launchManaged() && activeAccount && !quotaStore.getUnavailability(activeAccount.id) && (shouldMonitorActive || forceActivePoll)) {
          const lowPressureRunning =
            lastDecision?.pressure === "low" &&
            lastDecisionAccountId === activeAccount.id &&
            runningSessions.length > 0;
          const activeQuota = quotaStore.getQuota(activeAccount.id);
          if (activeAccount.id !== lastActivePollAccountId) {
            activePollFailStreak = 0;
            activePollRetryAt = 0;
            resetSoftSwitchCooldown();
          }
          const hasPendingQuotaStop = stateStore.current.pendingResumes.some(
            (r) => r.origin !== "switch" && r.dispatchState !== "needs-user-check" && sameEmail(r.failedEmail, activeEmail),
          );
          const hasConfirmedQuotaError = stateStore.current.pendingResumes.some(
            (r) => r.origin === "quota-error" && r.dispatchState !== "needs-user-check" && sameEmail(r.failedEmail, activeEmail),
          );
          const hasFastUnconfirmedNotice = stateStore.current.pendingResumes.some(
            (r) =>
              r.origin === "quota-notice" &&
              !r.confirmed &&
              now - r.createdAt <= UNCONFIRMED_NOTICE_FAST_WINDOW_MS &&
              sameEmail(r.failedEmail ?? activeEmail, activeEmail),
          );
          const respectReadBackoff = shouldRespectReadBackoffForActivePoll({
            forceBypassBackoff: forceActivePollBypassBackoff,
            hasConfirmedQuotaError,
            hasFastUnconfirmedNotice,
          });
          const activePollInterval =
            hasFastUnconfirmedNotice ? UNCONFIRMED_NOTICE_POLL_MS
            : lowPressureRunning ? TICK_PRESSURE_MS
            : runningSessions.length > 0 || hasActiveResumes ? TICK_NORMAL_MS
            : liveSessions.length > 0 ? ACTIVE_POLL_IDLE_SESSIONS_MS
            : ACTIVE_POLL_NO_SESSIONS_MS;
          const lastFreshOrPollAt = activeAccount.id === lastActivePollAccountId
            ? Math.max(lastActivePollAt, activeQuota?.fetchedAt ?? 0)
            : 0;
          const freshLimit = hasPendingQuotaStop ? 5_000 : ACTIVE_FRESH_MAX_AGE_MS;
          const pollRequiredAfter = activePollRequiredAfter;
          const backoffHolding = respectReadBackoff && activePollRetryAt > 0 && now < activePollRetryAt;
          const staleForDemand = forceActivePoll && !backoffHolding && (
            pollRequiredAfter > 0
              ? (!activeQuota || lastFreshOrPollAt < pollRequiredAfter)
              : (!activeQuota || now - activeQuota.fetchedAt > freshLimit)
          );
          const dueForPoll = staleForDemand || activeAccount.id !== lastActivePollAccountId ||
            (activePollRetryAt > 0 ? now >= activePollRetryAt : now - lastFreshOrPollAt >= activePollInterval);
          let didActivePoll = false;
          if (dueForPoll) {
            const pollResult = await runBoundedActivePoll(
              (signal, respect) => quotaStore.fetchAccountQuota(activeAccount.id, ACTIVE_POLL_TIMEOUT_MS, { signal, respectReadBackoff: respect }),
              { timeoutMs: ACTIVE_POLL_TIMEOUT_MS, respectReadBackoff, outerSignal: electionSamplingAbort.signal },
            );
            lastActivePollAccountId = activeAccount.id;
            didActivePoll = !pollResult.skippedByBackoff;
            if (pollResult.ok) {
              lastActivePollAt = Date.now();
              activePollFailStreak = 0;
              activePollRetryAt = 0;
            } else if (pollResult.skippedByBackoff) {
              const rfRetryAt = quotaStore.readFailure(activeAccount.id)?.nextRetryAt ?? 0;
              activePollRetryAt = Math.max(activePollRetryAt, rfRetryAt);
            } else {
              activePollFailStreak = Math.min(6, activePollFailStreak + 1);
              activePollRetryAt = Date.now() + activeReadRetryDelayMs(activePollFailStreak);
            }
          }
          if (activePollRequiredAfter <= pollRequiredAfter) {
            forceActivePoll = false;
            forceActivePollBypassBackoff = false;
            activePollRequiredAfter = 0;
          }
          await engine.reconcileQuotaNotices(activeEmail).catch(() => undefined);
          await engine.processResumes().catch(() => undefined);

          // Exhaustion alert even when auto-switch is off (the election path below covers the on case).
          if (!stateStore.current.autoSwitchEnabled) {
            const resetAt = exhaustedWindowResetAt(quotaStore.getQuota(activeAccount.id), Date.now());
            if (resetAt !== undefined) {
              void notifier.notifyQuotaExhausted({ accountId: activeAccount.id, email: activeEmail, resetAt });
            } else {
              notifier.resetExhaustion(activeAccount.id);
            }
          }

          const stillFastUnconfirmedNotice = stateStore.current.pendingResumes.some(
            (r) =>
              r.origin === "quota-notice" &&
              !r.confirmed &&
              Date.now() - r.createdAt <= UNCONFIRMED_NOTICE_FAST_WINDOW_MS &&
              sameEmail(r.failedEmail ?? activeEmail, activeEmail),
          );
          if (stillFastUnconfirmedNotice) {
            nextDelay = Math.min(nextDelay, UNCONFIRMED_NOTICE_POLL_MS);
          }

          // 派单 152-B（R60）：即使 activeEmail 仍有上一次成功缓存，只要凭据读取被 1312 阻塞，
          // 就不得评估或发起任何自动切号；恢复可读清除状态后下一轮 tick 自动继续。
          if (stateStore.current.autoSwitchEnabled && !isCredentialSession0Blocked(wincred.credentialAccess) && !engine.inFlight &&
              (!engine.transaction || ["ready", "canceled"].includes(engine.transaction.phase))) {
            if (Date.now() < autoSwitchBackoffUntil) {
              nextDelay = Math.min(nextDelay, TICK_NORMAL_MS);
            } else {
              // AG-04：长轮询返回后刷新会话快照，避免 evaluateAutoSwitch 复用陈旧 liveSessions。
              if (didActivePoll && !disposed) {
                sessionsCache = await paseoClient.listAntigravitySessions().catch(() => sessionsCache);
              }
              const currentLiveSessions = sessionsCache.filter((s) => !s.archived && s.status !== "closed");
              const currentRunningSessions = currentLiveSessions.filter((s) => isSessionBusy(s));
              let decision = await evaluateAutoSwitch(activeAccount.id, currentLiveSessions);
              if (decision?.action === "switch" && decision.targetAccountId) {
                // R198 v5: single-target live verification before commit. Fresh reading is fed back
                // into scoreAndRankAccounts; a drifted target is replaced by the true fresh winner
                // with bounded re-verification (never an infinite loop, never a stale commit).
                const baseCandidates = cachedStandbySamples(activeAccount.id);
                const verifyNow = Date.now();
                const verification = await verifyAndReselectSwitchTarget({
                  decision,
                  electionInput: {
                    now: verifyNow,
                    currentAccountId: activeAccount.id,
                    currentQuota: quotaStore.getQuota(activeAccount.id),
                    requiredModelIds: [],
                    requiredGroupIds: decision.requiredGroups,
                    candidates: baseCandidates,
                    cooldown: stateStore.current.cooldown,
                    lastUsedAt: stateStore.current.lastUsedAt,
                    forceZeroSwitch: decision.confirmedZero,
                    idleSoftSwitchEligible: decision.switchMode === "idle-soft",
                    coldIdleReclaimEligible: decision.switchMode === "cold-idle-reclaim",
                    ...rankingExtras(verifyNow),
                  },
                  baseCandidates,
                  fetchFresh: async (accountId) => quotaStore.fetchAccountQuota(accountId, TARGET_FRESH_FETCH_TIMEOUT_MS, { retries: 1, retryDelaysMs: [1_000] }).catch(() => undefined),
                  onVerificationFailure: (accountId, reasonCode) => recordAccountFailure(accountId, reasonCode),
                  now: () => Date.now(),
                  maxAttempts: 3,
                });
                if (verification.decision) {
                  decision = verification.decision;
                } else {
                  const failedMode = decision.switchMode ?? "hard";
                  const previous = decision;
                  if (failedMode === "hard") {
                    decision = {
                      ...previous, action: "wait", switchMode: undefined, targetAccountId: undefined, standbyAccountId: undefined,
                      reasonCode: "target-verification-failed",
                      reasonText: "候选账号活体核验时额度已变化或不再值得切换，暂不切换，等待下一次评估。",
                    };
                  } else {
                    decision = {
                      ...previous, action: "keep", switchMode: undefined, targetAccountId: undefined, standbyAccountId: undefined,
                      reasonCode: failedMode === "cold-idle-reclaim" ? "cold-idle-reclaim-not-worthwhile" : "soft-switch-no-headroom",
                      reasonText: failedMode === "cold-idle-reclaim"
                        ? "候选账号实时续航已不再明显优于当前账号，放弃本次冷缓存归位。"
                        : "候选账号实时续航已不再适合静默预切，放弃本次空闲切换。",
                    };
                    bumpSoftSwitchCooldown();
                  }
                }
              }
              emitDecisionAudit(decision, activeAccount.id, quotaStore.getQuota(activeAccount.id));
              lastDecision = decision;
              lastDecisionAccountId = decision ? activeAccount.id : null;
              // 派单 109-B（F4）：进入/离开全耗尽等待零延迟同步（runTick finally 兜底保留）。
              refreshSwitchGuard();
              if (decision?.pressure === "exhausted" && decision.action === "wait") {
                if (decision.reasonCode === "no-eligible-account") {
                  void notifier.notifyAllAccountsUnavailable();
                } else {
                  void notifier.notifyQuotaExhausted({
                    accountId: activeAccount.id,
                    email: activeEmail,
                    resetAt: exhaustedWindowResetAt(quotaStore.getQuota(activeAccount.id), Date.now()),
                  });
                }
              } else if (decision?.pressure === "ok") {
                notifier.resetAvailability();
                notifier.resetExhaustion(activeAccount.id);
              }
              if ((decision?.pressure === "low" && currentRunningSessions.length > 0) || decision?.action === "switch") {
                nextDelay = Math.min(nextDelay, TICK_PRESSURE_MS);
              }
              if (decision?.action === "switch" && decision.targetAccountId) {
                const target = quotaStore.getAccount(decision.targetAccountId);
                if (target && !quotaStore.getUnavailability(target.id)) {
                  const isSoftSwitch = decision.switchMode === "idle-soft" || decision.switchMode === "cold-idle-reclaim";
                  let softAbortBeforeLock = false;
                  if (isSoftSwitch) {
                    const freshOk = await checkTargetFreshForSwitch(target.id, decision.requiredGroups, { softSwitch: true }).catch(() => false);
                    if (!freshOk) {
                      bumpSoftSwitchCooldown();
                      clearDecision();
                      startBackgroundStandbyPrefetch(activeAccount.id);
                      nextDelay = Math.min(nextDelay, TICK_PRESSURE_MS);
                      softAbortBeforeLock = true;
                    } else {
                      const latestSessions = await paseoClient.listAntigravitySessions().catch(() => null);
                      if (latestSessions) sessionsCache = latestSessions;
                      const stillIdle = Boolean(
                        latestSessions &&
                        !latestSessions.some((s) => !s.archived && isSessionBusy(s)) &&
                        !broker.snapshot().some((b) => b.busy) &&
                        !stateStore.current.pendingResumes.some((r) => r.dispatchState !== "needs-user-check"),
                      );
                      // r1 必修-4/5：异步取新鲜读数/会话期间真实回合可能已结束、手动切号或开关被关；
                      // 提交前用最新 Date.now()/最新锚点/开关/toggle epoch 再复核冷归位资格。
                      const coldCommitAllowed = canCommitColdReclaim({
                        switchMode: decision.switchMode,
                        now: Date.now(),
                        enabled: stateStore.current.coldIdleReclaimEnabled !== false,
                        allAgIdle: stillIdle,
                        hasRunningTurn: !stillIdle,
                        lastRealTurnEndAt: lastRealTurnEndRuntime ?? stateStore.current.lastRealAgTurnEndAt,
                        lastManualSwitchAt: lastManualSwitchRuntime ?? stateStore.current.lastManualSwitchAt,
                        baselineAt: pluginStartedAt,
                        decisionGeneration: decision.coldIdleGeneration,
                        currentGeneration: coldIdleGeneration,
                      });
                      if (!stillIdle || !coldCommitAllowed) {
                        clearDecision();
                        nextDelay = Math.min(nextDelay, TICK_PRESSURE_MS);
                        softAbortBeforeLock = true;
                      }
                    }
                  }

                  if (!softAbortBeforeLock) {
                    const latestActiveAccount = quotaStore.findAccountByEmail(activeEmail);
                    const latestTarget = quotaStore.getAccount(target.id);
                    const canCommitAutoSwitch =
                      !disposed &&
                      !exclusive &&
                      !authorization &&
                      !engine.inFlight &&
                      stateStore.current.autoSwitchEnabled &&
                      (decision.switchMode !== "cold-idle-reclaim" || stateStore.current.coldIdleReclaimEnabled !== false) &&
                      (!engine.transaction || ["ready", "canceled"].includes(engine.transaction.phase)) &&
                      latestActiveAccount?.id === activeAccount.id &&
                      Boolean(latestTarget && !quotaStore.getUnavailability(latestTarget.id));

                    if (canCommitAutoSwitch) {
                      const priorActiveQuota = quotaStore.getQuota(activeAccount.id);
                      exclusive = true;
                      let switchSucceeded = false;
                      let settledPhase: string | undefined;
                      let switchDetail = "";
                      let settledTxId = "";
                      let settled: SwitchTransaction | null = null;
                      try {
                        await engine.startSwitch({
                          accountId: target.id,
                          targetEmail: target.email,
                          auto: true,
                          allowInterrupt: !isSoftSwitch,
                          softSwitch: isSoftSwitch,
                          requiredGroups: decision.requiredGroups,
                        });
                        settled = await engine.waitSettled();
                        settledPhase = settled?.phase;
                        switchSucceeded = settledPhase === "ready";
                        switchDetail = settled?.detail ?? "";
                        settledTxId = settled?.id ?? "";
                        if (switchSucceeded) {
                          // r1 建议-5：最终提交成功后按 switchMode 映射触发源记一次审计；事务内 fallback 已有独立审计。
                          const auditSource = electionAuditTriggerSource(decision.switchMode, decision.auditTriggerSource ?? "quota-zero");
                          if (!settled?.accountId || settled.accountId === decision.targetAccountId) {
                            await recordElectionAudit(decision, activeAccount.id, priorActiveQuota, auditSource);
                          }
                        }
                      } catch (err) {
                        switchDetail = err instanceof Error && /[\u4e00-\u9fff]/.test(err.message) ? err.message : "";
                      } finally {
                        exclusive = false;
                        clearDecision(switchSucceeded);
                        // v0.7.1: the notification reports the accounts of the SETTLED transaction,
                        // not of the request: a fallback re-election replaces the target and rewrites
                        // the prior, so only the settled record names what actually happened.
                        const reported = settledSwitchAccounts(settled, target.email);
                        if (switchSucceeded) {
                          resetAutoSwitchBackoff();
                          resetSoftSwitchCooldown();
                          notifier.resetAvailability();
                          if (settledTxId) {
                            void notifier.notifyAutoSwitchResult({ txId: settledTxId, success: true, ...reported });
                          }
                          nextDelay = Math.min(nextDelay, TICK_NORMAL_MS);
                        } else if (isSoftSwitch && settledPhase === "canceled") {
                          bumpSoftSwitchCooldown();
                          nextDelay = Math.min(nextDelay, TICK_PRESSURE_MS);
                        } else if (settledPhase === "recovery") {
                          resetAutoSwitchBackoff();
                          lastAutoSwitchError = switchDetail || "切号未完成，正在自动重试或重新选号。";
                          if (settledTxId) {
                            void notifier.notifyAutoSwitchResult({ txId: settledTxId, success: false, ...reported, detail: lastAutoSwitchError });
                          }
                          nextDelay = Math.min(nextDelay, TICK_PRESSURE_MS);
                        } else {
                          autoSwitchFailStreak++;
                          autoSwitchBackoffUntil = Date.now() + Math.min(180_000, autoSwitchFailStreak * 60_000);
                          autoSwitchBackoffAccountId = activeAccount.id;
                          lastAutoSwitchError = switchDetail || "自动切换暂未完成，稍后将自动重试。";
                          refreshSwitchGuard();
                          nextDelay = Math.min(nextDelay, TICK_NORMAL_MS);
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        } else {
          forceActivePoll = false;
          forceActivePollBypassBackoff = false;
          activePollRequiredAfter = 0;
        }
      }
      if (engine.transaction?.phase === "recovery") {
        nextDelay = Math.min(nextDelay, TICK_PRESSURE_MS);
      }
      notifySubscribers();
    } finally {
      tickRunning = false;
      // R37: heartbeat refresh keeps updatedAt fresh so a long recovery is never misjudged stale
      // by the goal engine (identical content is throttled to the heartbeat interval).
      refreshSwitchGuard();
      if (!disposed && !hostProblemPermanent) {
        tickTimer = setTimeout(() => { void runTick().catch((error) => logAsyncFailure("tick failed", error)); }, wakeRequested ? 250 : nextDelay);
      }
    }
  }

  async function evaluateAutoSwitch(
    currentAccountId: string,
    liveSessions: readonly Awaited<ReturnType<PaseoLocalClient["listAntigravitySessions"]>>[number][],
  ): Promise<ElectionDecision | null> {
    const now = Date.now();
    const state = stateStore.current;
    const confirmedQuotaStops = state.pendingResumes.filter(
      (r) => r.confirmed && r.origin !== "switch" && sameEmail(r.failedEmail, activeEmail),
    );
    const activeRunningSessions = liveSessions.filter((s) => isSessionBusy(s));
    const demandSessions = activeRunningSessions.length > 0 || confirmedQuotaStops.length > 0
      ? activeRunningSessions
      : liveSessions;
    const activePoked = pokedDemand && pokedDemand.expiresAt > now ? pokedDemand : null;
    if (pokedDemand && pokedDemand.expiresAt <= now) pokedDemand = null;
    const modelIds = liveSessions.length > 0 || confirmedQuotaStops.length > 0
      ? [
          ...demandSessions.flatMap((s) => (s.modelId ? [s.modelId] : [])),
          ...confirmedQuotaStops.flatMap((r) => (r.modelId ? [r.modelId] : [])),
        ]
      : activePoked?.model ? [activePoked.model] : [];
    if ((liveSessions.length > 0 || confirmedQuotaStops.length > 0) && !modelIds.length) return null;

    const triggerSource: ElectionAuditEntry["triggerSource"] =
      confirmedQuotaStops.some((r) => r.origin === "quota-error") ? "quota-error"
      : confirmedQuotaStops.length > 0 ? "quota-notice"
      : "quota-zero";

    const idleSoftSwitchEligible =
      activeRunningSessions.length === 0 &&
      !broker.snapshot().some((b) => b.busy) &&
      !state.pendingResumes.some((r) => r.dispatchState !== "needs-user-check") &&
      now >= softSwitchCooldownUntil;
    const allAgIdle = idleSoftSwitchEligible;
    const coldEnabled = state.coldIdleReclaimEnabled !== false;
    // Capture the generation epoch at eligibility evaluation; any later real turn end / manual switch / toggle bumps it.
    const coldEligibilityGeneration = coldIdleGeneration;
    // R1-M1/S1：负缓存独立绑定内部失效代际与当前完整账号名册指纹；clear() 后旧在途探测自动失配。
    const coldCacheGeneration = coldReclaimNegativeCache.generation;
    const rosterFingerprint = coldReclaimRosterFingerprint(quotaStore.accounts());
    const withColdReclaimMeta = (decision: ElectionDecision): ElectionDecision => (
      decision.switchMode === "cold-idle-reclaim"
        ? { ...decision, coldIdleGeneration: coldEligibilityGeneration, auditTriggerSource: "cold-idle-reclaim" }
        : decision
    );
    const coldIdleReclaimEligible = coldEnabled && allAgIdle && isColdIdleReclaimDue({
      now,
      enabled: coldEnabled,
      lastRealTurnEndAt: lastRealTurnEndRuntime ?? state.lastRealAgTurnEndAt,
      lastManualSwitchAt: lastManualSwitchRuntime ?? state.lastManualSwitchAt,
      baselineAt: pluginStartedAt,
      allAgIdle,
      hasRunningTurn: activeRunningSessions.length > 0 || broker.snapshot().some((b) => b.busy),
    });

    const currentQuota = quotaStore.getQuota(currentAccountId);
    const preCheck = electAccount({
      now,
      currentAccountId,
      currentQuota,
      requiredModelIds: modelIds,
      candidates: [],
      cooldown: state.cooldown,
      lastUsedAt: state.lastUsedAt,
      forceZeroSwitch: confirmedQuotaStops.length > 0,
      idleSoftSwitchEligible,
      coldIdleReclaimEligible,
      ...rankingExtras(now),
    });
    if (preCheck.reasonCode === "cooldown" || preCheck.reasonCode === "current-state-unverified") {
      coldReclaimNegativeCache.clear();
      // Back to a healthy/unverified state: end any steady episode so the next steady exit logs immediately.
      electionLogGate.reset();
      return preCheck;
    }
    // R1-S3 precise pressure contract: `pressure` is derived only from current required quota readings —
    // "low" = min remaining <=10%, "exhausted" = confirmed zero/<=0 or confirmed quota error. Therefore
    // pressure !== "ok" selects the existing low-pressure soft path or exhausted hard/wait path; both
    // bypass the cold-idle branch entirely and never consult this cache. A raw quota-read HTTP 429 is a
    // QuotaStore read failure/backoff, not a pressure value and not a cold-cache bypass. Clear here so a
    // later evaluation that returns to pressure === "ok" must start from a live cold probe.
    if (preCheck.pressure !== "ok") coldReclaimNegativeCache.clear();
    if (!coldIdleReclaimEligible) coldReclaimNegativeCache.clear();

    const cached = cachedStandbySamples(currentAccountId);
    if (preCheck.pressure === "ok") {
      if (coldIdleReclaimEligible) {
        const cachedCold = electAccount({
          now, currentAccountId, currentQuota, requiredModelIds: modelIds, candidates: cached,
          cooldown: state.cooldown, lastUsedAt: state.lastUsedAt, forceZeroSwitch: false,
          idleSoftSwitchEligible: false, coldIdleReclaimEligible: true, ...rankingExtras(now),
        });
        let reusedCold: ElectionDecision | null = null;
        if (cachedCold.action === "switch" && cachedCold.switchMode === "cold-idle-reclaim") {
          coldReclaimNegativeCache.clear();
          reusedCold = withColdReclaimMeta(cachedCold);
        } else if (!hasUnsampledStandbyCandidate(cached, cachedCold.requiredGroups, now)) {
          // R240 D-A2：仍新鲜的缓存已判负向 keep 时直接复用该结论，跳过无收益的全量 live 探测。
          // R1-M1：新增/缺配额候选（skipped/no-quota）或名册指纹变化时严禁复用。
          // R2-M1：与 record 共用完整性校验——缺 weekly/缺 requiredGroup/过期/NaN 部分快照同样视为未命中缓存。
          reusedCold = coldReclaimNegativeCache.reuse({
            now, accountId: currentAccountId, generation: coldCacheGeneration, rosterFingerprint, decision: cachedCold,
          });
        }
        if (reusedCold) {
          emitElectionLog(currentAccountId, electionExitSummary(cached, "fast-path"), reusedCold.reasonCode, reusedCold);
          return reusedCold;
        }
        if (now - lastColdProbeAt >= COLD_PROBE_COOLDOWN_MS) {
          lastColdProbeAt = now;
          let coldSampleSummary: ElectionSampleSummary | undefined;
          const sampled = await quotaStore.sampleCandidatesForElection(currentAccountId, undefined, undefined, {
            signal: electionSamplingAbort.signal,
            onSummary: (s) => { coldSampleSummary = s; },
          });
          lastCandidateSampleAt = Date.now();
          const probeNow = Date.now();
          const probeQuota = quotaStore.getQuota(currentAccountId);
          const liveCold = electAccount({
            now: probeNow, currentAccountId, currentQuota: probeQuota, requiredModelIds: modelIds, candidates: sampled,
            cooldown: stateStore.current.cooldown, lastUsedAt: stateStore.current.lastUsedAt, forceZeroSwitch: false,
            idleSoftSwitchEligible: false, coldIdleReclaimEligible: true, ...rankingExtras(probeNow),
          });
          // Only a completed live evaluation may seed the negative cache; its freshness is bounded
          // by both the verdict time and every supporting reading's existing 15-minute freshness.
          coldReclaimNegativeCache.record({
            decision: liveCold,
            samples: sampled,
            accountId: currentAccountId,
            rosterFingerprint,
            generation: coldCacheGeneration,
            requiredGroups: liveCold.requiredGroups,
            now: probeNow,
          });
          const finalizedLiveCold = withColdReclaimMeta(liveCold);
          emitElectionLog(currentAccountId, coldSampleSummary ?? electionExitSummary(sampled, "fast-path"), finalizedLiveCold.reasonCode, finalizedLiveCold);
          return finalizedLiveCold;
        }
      }
      // Back to a healthy state: end any steady episode so the next steady exit logs immediately.
      electionLogGate.reset();
      return preCheck;
    }

    if (preCheck.pressure === "low") {
      const cachedDecision = electAccount({
        now,
        currentAccountId,
        currentQuota,
        requiredModelIds: modelIds,
        candidates: cached,
        cooldown: state.cooldown,
        lastUsedAt: state.lastUsedAt,
        forceZeroSwitch: false,
        idleSoftSwitchEligible,
        coldIdleReclaimEligible,
        ...rankingExtras(now),
      });
      if (cachedDecision.action === "switch") {
        const finalizedCached = withColdReclaimMeta({ ...cachedDecision, auditTriggerSource: triggerSource });
        if (canUseFastPathSwitch(cachedDecision, cached, now, FAST_SWITCH_CACHE_MAX_AGE_MS)) {
          emitElectionLog(currentAccountId, electionExitSummary(cached, "fast-path"), finalizedCached.reasonCode, finalizedCached);
          // r1 建议-5：低压/空闲/冷归位的 switch 审计统一延后到最终提交成功后只记一次。
          return finalizedCached;
        }
        if (now - lastCandidateSampleAt >= LOW_PREFETCH_SAMPLE_COOLDOWN_MS) {
          startBackgroundStandbyPrefetch(currentAccountId);
        }
        const prefetchDecision: ElectionDecision = {
          ...cachedDecision,
          action: "keep",
          switchMode: undefined,
          targetAccountId: undefined,
          standbyAccountId: undefined,
          reasonCode: "prefetch-only",
          reasonText: "正在后台刷新备用账号额度，待就绪后静默预切换。",
        };
        // S2/F1: previously-silent low-pressure prefetch-only exit — one sanitized summary line;
        // the gate suppresses repeats of the unchanged steady state (10-minute heartbeat).
        emitElectionLog(currentAccountId, electionExitSummary(cached, "fast-path"), prefetchDecision.reasonCode, prefetchDecision);
        return prefetchDecision;
      }
      if (now - lastCandidateSampleAt >= LOW_PREFETCH_SAMPLE_COOLDOWN_MS) {
        startBackgroundStandbyPrefetch(currentAccountId);
      }
      // S2/F1: previously-silent low-pressure keep exit — one sanitized summary line; steady
      // duplicates are gated (state-change + 10-minute heartbeat).
      emitElectionLog(currentAccountId, electionExitSummary(cached, "fast-path"), cachedDecision.reasonCode, cachedDecision);
      return cachedDecision;
    }

    const fastExhaustedDecision = electAccount({
      now,
      currentAccountId,
      currentQuota,
      requiredModelIds: modelIds,
      candidates: cached,
      cooldown: state.cooldown,
      lastUsedAt: state.lastUsedAt,
      forceZeroSwitch: confirmedQuotaStops.length > 0,
      coldIdleReclaimEligible: false,
      ...rankingExtras(now),
    });
    if (canUseFastPathSwitch(fastExhaustedDecision, cached, now, FAST_SWITCH_CACHE_MAX_AGE_MS)) {
      const finalizedFast = { ...fastExhaustedDecision, auditTriggerSource: triggerSource };
      emitElectionLog(currentAccountId, electionExitSummary(cached, "fast-path"), finalizedFast.reasonCode, finalizedFast);
      return finalizedFast;
    }

    const sameAccountPrev = lastDecisionAccountId === currentAccountId ? lastDecision : null;
    const recoveryPassed = Boolean(sameAccountPrev?.nextRecoveryAt && now >= sameAccountPrev.nextRecoveryAt);
    const skipLiveSampleForWait = preCheck.pressure === "exhausted" &&
      sameAccountPrev?.reasonCode === "no-eligible-account" &&
      !recoveryPassed &&
      now - lastCandidateSampleAt < WAIT_RESAMPLE_COOLDOWN_MS;

    let candidates: StandbySample[];
    let sampleSummary: ElectionSampleSummary | undefined;
    if (skipLiveSampleForWait) {
      candidates = cached;
    } else {
      candidates = await quotaStore.sampleCandidatesForElection(currentAccountId, undefined, undefined, {
        signal: electionSamplingAbort.signal,
        onSummary: (s) => { sampleSummary = s; },
      });
      lastCandidateSampleAt = Date.now();
    }

    const latestCurrentQuota = quotaStore.getQuota(currentAccountId);
    let decision = electAccount({
      now: Date.now(),
      currentAccountId,
      currentQuota: latestCurrentQuota,
      requiredModelIds: modelIds,
      candidates,
      cooldown: stateStore.current.cooldown,
      lastUsedAt: stateStore.current.lastUsedAt,
      forceZeroSwitch: confirmedQuotaStops.length > 0,
      coldIdleReclaimEligible: false,
      ...rankingExtras(Date.now()),
    });
    if (decision.action === "switch") decision = { ...decision, auditTriggerSource: triggerSource };

    // One structured line per decision (steady duplicates suppressed by the gate): the live sampling
    // summary, or a synthesized cooldown summary when live sampling was skipped (skipLiveSampleForWait).
    emitElectionLog(currentAccountId, sampleSummary ?? electionExitSummary(candidates, "cooldown"), decision.reasonCode, decision);
    // r1 建议-5：switch 决策只在最终提交成功后记一次；此处仅保留非 switch（耗尽等待）审计。
    if (decision.action !== "switch") await recordElectionAudit(decision, currentAccountId, latestCurrentQuota, triggerSource);
    return decision;
  }

  void initialized.then(() => {
    if (!disposed) void runTick().catch((error) => logAsyncFailure("tick failed", error));
  }).catch((error) => logAsyncFailure("startup bootstrap failed", error));

  async function buildSnapshot(refreshMeta = false): Promise<Snapshot> {
    await initialized;
    const runtimeManaged = launchManaged();
    if (refreshMeta && !engine.inFlight) {
      await Promise.allSettled([
        wincred.readEmail({ force: false }).then((e) => { activeEmail = e; }),
        syncAccountsTracked(),
        paseoClient.listAntigravitySessions().then((rows) => { sessionsCache = rows; }),
      ]);
    }
    const state = stateStore.current;
    const ledgerQuarantined = stateStore.isQuarantined;
    const tx = state.transaction;
    const bridges = broker.snapshot();
    const bridgeByAgent = new Map(bridges.filter((b) => b.agentId).map((b) => [b.agentId!, b]));

    const staleReceipt = tx?.phase === "ready" && !sameEmail(activeEmail, tx.targetEmail);
    const silentSoftCancel = Boolean(tx?.softSwitch && tx.phase === "canceled");
    const hideTxReceipt = staleReceipt || silentSoftCancel;
    const externalLogin = runtimeManaged && !engine.inFlight && tx?.phase !== "recovery" &&
      Boolean(activeEmail) && bridges.some((b) => b.ready && b.email && !sameEmail(b.email, activeEmail));

    const phase = ledgerQuarantined ? "unavailable"
      : hostProblem ? "unavailable"
      : authorization ? "authorizing"
      : externalLogin ? "external-login"
      : hideTxReceipt ? "idle"
      : tx?.phase ?? "idle";

    const hostHealthView = quotaStore.hostHealth();
    const hostDegradedMessage = hostHealthView.degraded
      ? "本机账号服务上游不可达：全部账号连续多轮读取临时失败，已降频为每轮单账号探测；任一账号读取成功即自动恢复，账号可用性结论不受影响。"
      : "";

    const message = (ledgerQuarantined ? stateStore.loadNotice?.message ?? "状态账本处于容量隔离态，原文件已保留；请人工修复账本后重试。" : "") ||
      hostProblem ||
      (authorization ? "等待在 Google 完成授权。" : "") ||
      (externalLogin ? "检测到桌面登录已变化，可重新选择目标账号以同步会话。" : "") ||
      (!hideTxReceipt ? tx?.detail : "") ||
      quotaStore.lastSyncError() ||
      hostDegradedMessage ||
      (runtimeManaged ? "本机 Antigravity 已由官方启动包装接管。" : "本机接管未就绪（初始化未完成、缺少 node 或检测到自定义启动命令），会话暂以官方直连运行。");

    // Host-level diagnostics: the sanitized error.log tail is only read while degraded, and
    // the reader itself is bounded to the last 64KB (never the whole file).
    const hostHealth: NonNullable<Snapshot["hostHealth"]> = {
      degraded: hostHealthView.degraded,
      consecutiveTemporaryCycles: hostHealthView.consecutiveTemporaryCycles,
      ...(hostHealthView.since !== null ? { since: new Date(hostHealthView.since).toISOString() } : {}),
      ...(hostHealthView.degraded ? { errorLog: await readErrorLogTail(backend.paths.dataDir) } : {}),
    };

    const activeMonitor = quotaStore.buildActiveMonitorView(activeEmail);
    const autoEnabled = state.autoSwitchEnabled;
    const cooling = Date.now() < state.cooldown.until;
    const lastAudit = state.recentElections.at(-1);

    const activeAccount = quotaStore.findAccountByEmail(activeEmail);
    const activeLiveSessions = sessionsCache.filter((s) => !s.archived && s.status !== "closed");
    const runningLiveSessions = activeLiveSessions.filter((s) => isSessionBusy(s));
    const demandLiveSessions = runningLiveSessions.length > 0 ? runningLiveSessions : activeLiveSessions;
    const liveModels = demandLiveSessions.filter((s) => s.modelId).map((s) => s.modelId!);
    const activeQuotaGroups = [...new Set(liveModels.flatMap((model) => {
      const resolved = resolveGroupForModel(model, quotaStore.getQuota(activeAccount?.id ?? "")?.groups ?? []);
      return resolved ? [resolved] : [];
    }))];
    const liveSessionsCount = activeLiveSessions.length;
    const hasPendingResumesForSnapshot = state.pendingResumes.some((r) => r.dispatchState !== "needs-user-check");
    const eligibleId = (id?: string) =>
      id && quotaStore.getAccount(id) && !quotaStore.getUnavailability(id) ? id : undefined;
    const decisionForActive =
      lastDecision && activeAccount && lastDecisionAccountId === activeAccount.id && (autoEnabled || liveSessionsCount > 0 || hasPendingResumesForSnapshot)
        ? lastDecision
        : null;
    const autoBackingOff = autoEnabled && !engine.inFlight && Date.now() < autoSwitchBackoffUntil;
    // 派单 152-B（R59/R60）：结构化凭据状态来自 WinCredService 单一权威；仅 1312 存在该字段。
    // 凭据阻塞不是“操作失败”：自动切号单列 paused-credentials（优先于推荐/冷却/监控中），
    // 页面显示固定原因；未登录/普通读取失败不会进入此分支。
    const credentialAccess = wincred.credentialAccess;
    const credentialBlocked = isCredentialSession0Blocked(credentialAccess);

    const autoRecovering = Boolean(autoEnabled && !engine.inFlight && tx?.phase === "recovery");
    const autoStatus: NonNullable<Snapshot["quotaAutomation"]>["status"] =
      !autoEnabled ? "off"
      : credentialBlocked ? "paused-credentials"
      : engine.inFlight && tx?.auto ? "switching"
      : autoRecovering ? "blocked"
      : cooling && decisionForActive?.reasonCode === "cooldown" ? "cooldown"
      : autoBackingOff ? "blocked"
      : decisionForActive?.action === "wait" ? "blocked"
      : decisionForActive?.action === "switch" ? "recommended"
      : "watching";

    const previewStandby = activeAccount && !(tx?.auto && engine.inFlight) && !eligibleId(decisionForActive?.standbyAccountId)
      ? previewStandbyCandidate({
          now: Date.now(),
          currentAccountId: activeAccount.id,
          currentQuota: quotaStore.getQuota(activeAccount.id),
          requiredModelIds: liveModels,
          candidates: cachedStandbySamples(activeAccount.id),
          cooldown: state.cooldown,
          lastUsedAt: state.lastUsedAt,
          ...rankingExtras(Date.now()),
        })
      : undefined;

    return {
      epoch,
      revision: ++revision,
      activeEmail,
      targetEmail: hideTxReceipt ? null : tx?.targetEmail ?? null,
      phase,
      message,
      ...(engine.persistenceNotice ? { persistenceNotice: engine.persistenceNotice } : {}),
      ...(engine.ledgerWarning ? { ledgerWarning: engine.ledgerWarning } : {}),
      accounts: quotaStore.toUiAccounts(),
      runtimeManaged,
      activeQuotaGroups,
      ready: runtimeManaged && !hostProblem && !broker.isBlocked() && !ledgerQuarantined,
      switchAllowed: runtimeManaged && !hostProblem && !authorization && !engine.inFlight && !ledgerQuarantined,
      cancelAllowed: engine.canCancel,
      skipRecoveryAllowed: Boolean(tx?.phase === "recovery" && !engine.inFlight && sameEmail(activeEmail, tx.targetEmail) && !tx.excludedAccountIds?.includes(tx.accountId)),
      operationId: authorization?.id ?? tx?.id ?? null,
      quotaMonitor: activeMonitor,
      autoContinue: state.autoContinue,
      coldIdleReclaimEnabled: state.coldIdleReclaimEnabled !== false,
      quotaAutomation: {
        enabled: autoEnabled,
        status: autoStatus,
        reason: credentialBlocked
          ? "Windows 登录凭据当前不可读，自动切换已暂停；恢复可读后自动继续。"
          : autoRecovering
          ? (tx?.detail || "切号未完成，正在自动重试或重新选号。")
          : autoBackingOff
          ? (lastAutoSwitchError || "自动切换暂未完成，稍后将自动重试。")
          : decisionForActive?.reasonText,
        recommendedAccountId: credentialBlocked ? undefined : eligibleId(tx?.auto && engine.inFlight ? tx.accountId : decisionForActive?.targetAccountId),
        standbyAccountId: eligibleId(decisionForActive?.standbyAccountId) ?? eligibleId(previewStandby?.accountId),
        checkedAt: activeMonitor.checkedAt,
        nextRecoveryAt: decisionForActive?.nextRecoveryAt
          ? new Date(decisionForActive.nextRecoveryAt).toISOString()
          : (autoStatus === "cooldown" && cooling ? new Date(state.cooldown.until).toISOString()
            : autoBackingOff ? new Date(autoSwitchBackoffUntil).toISOString() : undefined),
        lastAutoAt: state.cooldown.lastAutoSwitchAt ? new Date(state.cooldown.lastAutoSwitchAt).toISOString() : undefined,
        lastElectionSummary: formatElectionSummary(lastAudit, quotaStore.accounts()),
      },
      quotaRefresh: quotaStore.refreshView(),
      hostHealth,
      ...(credentialBlocked ? { credentialAccess } : {}),
      sessions: sessionsCache.filter((s) => !s.archived).map((s) => {
        const b = bridgeByAgent.get(s.id);
        const sessionResumes = state.pendingResumes.filter((r) => r.agentId === s.id);
        const resume = sessionResumes[0];
        const gateBlocked = sessionResumes.filter((r) => r.origin === "gate-blocked");
        const needsUserCheckRows = sessionResumes.filter((r) => r.dispatchState === "needs-user-check");
        // R263/R1-S4: only rows without gateUndeliverable can actually be retried by retry-resume.
        const needsUserCheckRetryable = sessionResumes.some((r) => r.dispatchState === "needs-user-check" && !r.gateUndeliverable);
        const outcome = tx?.outcomes[s.id];
        const canReload = Boolean(runtimeManaged && !hostProblem && !authorization && !engine.inFlight &&
          (s.status === "error" || outcome?.skipped || !b?.ready || (b?.email && activeEmail && !sameEmail(b.email, activeEmail))));
        const detailParts: string[] = [];
        if (tx?.ids.includes(s.id)) {
          if (b?.ready && sameEmail(b.email, activeEmail) && outcome?.verified) {
            detailParts.push("已核对登录账号。");
          } else if (outcome?.reason) {
            detailParts.push(recoveryOutcomeDetail(outcome));
          }
        }
        if (resume) {
          if (resume.dispatchState === "needs-user-check") {
            detailParts.push(resume.lastError ?? (resume.gateUndeliverable ? "请在会话中人工处理。" : "续跑待人工确认，可点击补发。"));
          }
          else if (resume.origin === "gate-blocked") {
            detailParts.push(resume.dispatchState === "dispatched"
              ? "切号闸门拒绝的消息已补发，正在确认回复。"
              : "切号闸门拒绝的消息已登记待补发，事务结算后按原顺序自动补发。");
          }
          else if (!resume.confirmed) detailParts.push("已记录限额提示，等待核实额度。");
          else if (resume.dispatchState === "dispatched") detailParts.push("已发送续跑，正在确认回复。");
          else detailParts.push("已记录中断，等待切号并核验后自动续跑。");
        }
        if (gateBlocked.length > 1) detailParts.push(`另有 ${gateBlocked.length - 1} 条闸门拒绝消息按序排队待补发。`);
        return {
          id: s.id,
          title: s.title,
          phase: s.status,
          accountEmail: b?.email ?? null,
          ...(detailParts.length ? { detail: detailParts.join(" ") } : {}),
          ...(needsUserCheckRows.length > 0 ? { needsUserCheck: true, needsUserCheckRetryable } : {}),
          ...(s.status === "error" || outcome?.skipped || (tx?.phase === "recovery" && outcome && !outcome.verified) ? { attention: true } : {}),
          ...(canReload ? { canReload: true } : {}),
        };
      }),
    };
  }

  function clearAuthorization() {
    authorizationExpiry.cancel();
    authorization = null;
  }

  // AG-R1（派单 140-A）+ 派单 143-A AG01：与 SDK server.handle 同型的注册入口——契约上下文
  // 类型原样保留；按契约种类选包装：RPC 走 async wrapPluginHandler（resumeQuotaTurns 的
  // stateStore.update 原子写失败会原样重抛含主目录的 fs 错误），订阅（含 event）走同步
  // wrapPluginSubscription 原样返回清理函数——真实宿主 0.22.2 收到 Promise 非清理函数即
  // close/abort，会把 statusUpdates 立即关闭导致实时快照 0 送达。control 既有中文/路径守卫
  // 保留，包装对其幂等。
  const handleSanitized: PluginServerContext["handle"] = (contract, handler) =>
    server.handle(contract as never, wrapPluginContractHandler(contract as object, handler as (input: any, context: any) => any) as never);

  handleSanitized(getSnapshot, async () => {
    await initialized;
    const acct = quotaStore.findAccountByEmail(activeEmail);
    if (launchManaged() && acct && !quotaStore.getUnavailability(acct.id) && !exclusive && !authorization && !engine.inFlight) {
      const q = quotaStore.getQuota(acct.id);
      if (!q || Date.now() - q.fetchedAt > ACTIVE_FRESH_MAX_AGE_MS) {
        forceActivePoll = true;
        wakeTick();
      }
    }
    return buildSnapshot(true);
  });

  // AG01：同步处理器返回清理函数（不再隐式 undefined）；注册边界按订阅契约走同步包装。
  handleSanitized(statusUpdates, createStatusUpdatesHandler({
    buildSnapshot,
    pushSubscribers,
    isDisposed: () => disposed,
  }));

  handleSanitized(resumeQuotaTurns, async ({ agentIds, backfill }) => {
    await initialized;
    const checkedTurnByAgent = new Map<string, string>();
    for (const id of agentIds) {
      const existing = stateStore.current.pendingResumes.find((r) => r.agentId === id);
      if (existing) checkedTurnByAgent.set(id, existing.turnId);
    }
    if (backfill?.length) {
      for (const entry of backfill) {
        if (!agentIds.includes(entry.id)) continue;
        const tail = await paseoClient.fetchTailTimeline(entry.id).catch(() => null);
        const agent = tail?.agent;
        if (!agent || agent.archivedAt || !isAntigravityProvider(agent.provider) ||
            agent.status !== "idle" || agent.activeTurn || agent.lastUserMessageAt !== entry.expectedLastUserAt) {
          continue;
        }
        // R220/S-B2: a protection-budget-truncated window cannot authoritatively establish the
        // last turn boundary / seqEnd; leave this backfill entry unconfirmed instead of guessing.
        if (isTimelineTruncated(tail)) continue;
        const turnId = tail.entries.filter((e) => e.turnId).at(-1)?.turnId ?? `snapshot:${entry.expectedLastUserAt}`;
        checkedTurnByAgent.set(entry.id, turnId);
        const seqEnd = tail.entries.reduce((max, e) => Math.max(max, e.seqEnd), 0);
        const bridge = broker.snapshot().find((b) => b.agentId === entry.id);
        await stateStore.update((draft) => {
          if (draft.pendingResumes.some((r) => r.agentId === entry.id && r.turnId === turnId)) return;
          draft.pendingResumes.push({
            agentId: entry.id,
            turnId,
            origin: "quota-error",
            nativeIds: bridge?.sessionIds ?? [],
            modelId: agent.model ?? undefined,
            timelineSeqEnd: seqEnd,
            lastUserMessageAt: entry.expectedLastUserAt,
            createdAt: Date.now(),
            confirmed: true,
            dispatchState: "pending",
            messageId: deterministicResumeMessageId(entry.id, turnId),
          });
        });
      }
    }
    await engine.processResumes(agentIds);
    const pending = stateStore.current.pendingResumes;
    const sent = stateStore.current.sentKeys;
    return {
      sessions: agentIds.map((id) => {
        const row = pending.find((r) => r.agentId === id);
        if (row) {
          return {
            id,
            state: (row.dispatchState === "dispatched" ? "reserved" : row.confirmed ? "pending" : "unconfirmed") as "pending" | "reserved" | "sent" | "unconfirmed",
          };
        }
        const turnId = checkedTurnByAgent.get(id);
        const wasSent = turnId ? sent.includes(resumeDedupKey(id, turnId)) : false;
        return { id, state: (wasSent ? "sent" : "unconfirmed") as "pending" | "reserved" | "sent" | "unconfirmed" };
      }),
    };
  });

  handleSanitized(control, async (input, context) => {
    void context; // R220: handler-scoped context.paseo is never used or stored; background work uses the long-lived service owner.
    await initialized;
    if (input.action === "refresh" || input.action === "recheck") {
      if (exclusive || authorization || engine.inFlight) throw new Error("请在当前操作完成后刷新额度。");
      // R240 D-A2：手动刷新/复查是显式强制实测点，立即作废冷归位负向缓存（即使随后刷新失败也不复用旧结论）。
      coldReclaimNegativeCache.clear();
      const startedAt = performance.now();
      // v0.7.0: an explicit manual refresh is one of the sanctioned full re-reconcile points
      // (startup / config change / bridge anomaly / manual operation).
      await reconcileLaunchMode(true).catch(() => undefined);
      await syncAccountsTracked(REFRESH_ACCOUNT_SYNC_TIMEOUT_MS).catch(() => undefined);
      const priorityId = quotaStore.findAccountByEmail(activeEmail)?.id;
      const task = input.action === "recheck"
        ? input.accountId && quotaStore.recheckAccount(input.accountId, startedAt)
        : quotaStore.refreshAll("manual", input.accountId, priorityId, startedAt);
      if (!task) throw new Error("已有刷新操作正在进行。");
      void task.then(notifySubscribers).catch(() => undefined);
      return { snapshot: await buildSnapshot(false) };
    }

    if (input.action === "set-auto-switch") {
      if (typeof input.enabled !== "boolean") throw new Error("请明确选择是否开启自动切换。");
      if (input.enabled && (exclusive || !launchManaged() || hostProblem || authorization || engine.inFlight)) {
        throw new Error("请先完成接管或当前操作后再开启自动切换。");
      }
      await stateStore.update((draft) => { draft.autoSwitchEnabled = Boolean(input.enabled); });
      resetAutoSwitchBackoff();
      resetSoftSwitchCooldown();
      if (!input.enabled) clearDecision(true);
      else refreshSwitchGuard();
      notifySubscribers();
      if (input.enabled) wakeTick();
      return { snapshot: await buildSnapshot(false) };
    }

    if (input.action === "set-auto-continue") {
      // v0.7.4 G5：开关与阈值热更新（无需重启会话）；数值越界由契约 zod 校验拒绝。
      await stateStore.update((draft) => {
        if (typeof input.enabled === "boolean") draft.autoContinue.enabled = input.enabled;
        if (typeof input.maxPerTurn === "number") draft.autoContinue.maxPerTurn = input.maxPerTurn;
        if (typeof input.breakerMax === "number") draft.autoContinue.breakerMax = input.breakerMax;
      });
      broker.setAutoContinueConfig(stateStore.current.autoContinue);
      notifySubscribers();
      return { snapshot: await buildSnapshot(false) };
    }

    if (input.action === "set-cold-idle-reclaim") {
      // R198 v5：冷缓存空闲归位开关持久化（默认开启）。
      if (typeof input.enabled !== "boolean") throw new Error("请明确选择是否开启冷缓存空闲归位。");
      // r1 必修-5：toggle epoch 立即失效任何在途冷归位决策（即使持久化写入尚在进行）。
      coldIdleGeneration += 1;
      await stateStore.update((draft) => { draft.coldIdleReclaimEnabled = Boolean(input.enabled); });
      if (!input.enabled) clearDecision(true);
      else wakeTick();
      notifySubscribers();
      return { snapshot: await buildSnapshot(false) };
    }

    if (input.action === "retry-resume") {
      if (!input.agentId) throw new Error("缺少需要补发续跑的会话编号。");
      const { retriedCount } = await engine.retryNeedsUserCheck(input.agentId);
      notifySubscribers();
      return { snapshot: await buildSnapshot(false), retriedCount };
    }

    // Cancel must work even while auto-switch holds `exclusive` waiting for active turns to drain.
    if (input.action === "cancel") {
      if (!await engine.cancelWaiting(input.operationId)) throw new Error("当前阶段已不能取消等待。");
      notifySubscribers();
      return { snapshot: await buildSnapshot(false) };
    }

    if (exclusive) throw new Error("已有账号管理操作正在运行。");
    exclusive = true;
    try {
      // 派单 152-B（R60）：需要本机凭据的手动操作（切换/添加账号/恢复/移除等）在阻塞时先强制
      // 实测；仍为 1312 统一给出固定原因，恢复可读则自动解除并放行。非凭据动作不进入守卫。
      await guardCredentialDependentAction(input.action, wincred.credentialAccess, () => wincred.readEmail({ force: true }));
      let authorizationUrl: string | undefined;
      let authorizationClaim: string | undefined;
      const pickAccount = () => {
        const acct = quotaStore.accounts().find((a) => a.id === input.accountId);
        if (!acct) throw new Error("请刷新后选择一个已保存的账号。");
        return acct;
      };
      const busy = Boolean(authorization || engine.inFlight || engine.transaction?.phase === "recovery");

      if (input.action === "switch") {
        if (authorization) throw new Error("请先完成账号授权。");
        if (engine.inFlight) throw new Error("请先完成当前切换步骤。");
        await syncAccountsTracked();
        const target = pickAccount();
        const blocked = quotaStore.getUnavailability(target.id);
        if (blocked) throw new Error(blocked.reason);
        clearDecision(true);
        resetAutoSwitchBackoff();
        resetSoftSwitchCooldown();
        markManualSwitch(Date.now());
        await engine.startSwitch({
          id: input.operationId,
          accountId: target.id,
          targetEmail: target.email,
          auto: false,
          allowInterrupt: true,
        });
        void engine.waitSettled().then((settled) => {
          if (settled?.phase === "ready") return clearAccountFailure(settled.accountId);
        }).catch(() => undefined);
      } else if (input.action === "retry") {
        clearDecision(true);
        resetAutoSwitchBackoff();
        resetSoftSwitchCooldown();
        await engine.retryRecovery();
      } else if (input.action === "skip-recovery") {
        clearDecision(true);
        resetAutoSwitchBackoff();
        resetSoftSwitchCooldown();
        await engine.skipUnverifiedRecovery(input.operationId);
      } else if (input.action === "reload-session") {
        if (!input.agentId) throw new Error("缺少需要重新加载的会话编号。");
        const agentId = input.agentId;
        if (hostProblem) throw new Error(hostProblem);
        if (!launchManaged()) throw new Error("本机接管未就绪，暂不能重新加载会话。");
        if (authorization || engine.inFlight) throw new Error("请先完成当前操作。");
        await paseoClient.reloadAgent(agentId);
        // Briefly wait (<= 3s) for the fresh bridge to report ready + email, then clear the
        // skipped/isolated outcome so the red badge disappears immediately.
        const deadline = Date.now() + 3_000;
        let reloadedBridge = broker.snapshot().find((b) => b.agentId === agentId);
        while (!(reloadedBridge?.ready && reloadedBridge.email) && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 150));
          reloadedBridge = broker.snapshot().find((b) => b.agentId === agentId);
        }
        if (reloadedBridge?.ready && reloadedBridge.email && sameEmail(reloadedBridge.email, activeEmail)) {
          await engine.markSessionReloaded(agentId, reloadedBridge.email).catch(() => undefined);
        }
        sessionsCache = await paseoClient.listAntigravitySessions().catch(() => sessionsCache);
      } else if (input.action === "remove") {
        if (busy) throw new Error("请先完成当前操作。");
        const target = pickAccount();
        const current = await wincred.readEmail({ force: true });
        if (sameEmail(current, target.email) || broker.snapshot().some((b) => sameEmail(b.email, target.email))) {
          throw new Error("不能移除当前正在使用或有运行会话的账号。");
        }
        quotaStore.invalidateAccount(target.id);
        await backend.removeAccount(target.id);
        // R1-M1：账号移除成功后立刻失效冷归位负缓存（clear 递增内部代际，旧在飞探测不得回填）。
        coldReclaimNegativeCache.clear();
        // R198 r1: removed accounts must never leave a ghost failureBackoff entry behind.
        if (stateStore.isAvailable && !stateStore.isQuarantined) {
          await stateStore.update((draft) => { delete draft.failureBackoff[target.id]; }).catch(() => undefined);
        }
        await syncAccountsTracked();
      } else if (input.action === "authorize") {
        if (busy) throw new Error("请先完成当前操作。");
        const targetId = input.accountId ? pickAccount().id : undefined;
        const auth = await backend.beginAuthorization();
        authorization = {
          id: input.operationId ?? randomUUID(),
          claim: randomUUID(),
          state: auth.state,
          targetId,
          expires: Date.now() + AUTH_LIFETIME_MS,
          completing: false,
        };
        authorizationUrl = auth.url;
        authorizationClaim = authorization.claim;
        authorizationExpiry.schedule();
      } else if (input.action === "submit-authorization" || input.action === "complete-authorization") {
        const item = authorization;
        if (!item || item.id !== input.operationId || item.claim !== input.authorizationClaim || item.expires < Date.now() || item.completing) {
          throw new Error("这次授权已过期或由另一个客户端发起。");
        }
        if (input.action === "submit-authorization" && !input.code) throw new Error("请输入授权结果。");
        item.completing = true;
        let keepForRetry = false;
        try {
          const result = input.action === "submit-authorization"
            ? await backend.submitAuthorizationCode(input.code!, item.state)
            : await backend.completeAuthorization();
          // R1-M1：确认的授权提交/完成（含重授权）是显式账号状态变更事件，立即失效并递增代际。
          coldReclaimNegativeCache.clear();
          quotaStore.invalidateAccount(result.id);
          await syncAccountsTracked();
          if (item.targetId && result.id !== item.targetId) {
            throw new Error("Google 返回了另一个账号，原账号授权未更新。");
          }
        } catch (err) {
          const retryable = err instanceof BackendError &&
            (err.temporary || err.code === "TIMEOUT" || err.code === "UNKNOWN_RESULT");
          if (retryable && backend.hasActiveAuthorization() && item.expires > Date.now() && authorization === item) {
            keepForRetry = true;
            item.completing = false;
          }
          throw err;
        } finally {
          if (!keepForRetry) {
            clearAuthorization();
            if (backend.hasActiveAuthorization()) {
              await backend.cancelAuthorization().catch(() => undefined);
            }
          }
        }
      } else if (input.action === "cancel-authorization") {
        const item = authorization;
        if (item && input.operationId && (item.id !== input.operationId || (input.authorizationClaim && item.claim !== input.authorizationClaim))) {
          throw new Error("这次授权已过期或由另一个客户端发起。");
        }
        try {
          await backend.cancelAuthorization();
        } finally {
          clearAuthorization();
        }
      }

      notifySubscribers();
      const switching = input.action === "switch" || input.action === "retry";
      return { snapshot: await buildSnapshot(!switching), authorizationUrl, authorizationClaim };
    } catch (error) {
      // 竞态兜底：任何路径冒出的结构化 1312 都归一为固定中文原因；其他错误不套用此提示。
      const session0 = credentialSession0Error(error);
      if (session0) throw session0;
      if (error instanceof BackendError) {
        throw new Error(error.code === "UNKNOWN_RESULT" ? "账号服务未确认结果，请核对后重试。" : "本机账号服务请求未完成。");
      }
      throw error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) && !/[\\/:]|https?/i.test(error.message)
        ? error
        : new Error("操作未完成，请刷新状态后重试。");
    } finally {
      exclusive = false;
    }
  });

  return async () => {
    disposed = true;
    // Abort in-flight election sampling first; each round clears its budget timer and removes
    // its listener on this signal in finally, so nothing keeps running after unload.
    electionSamplingAbort.abort();
    // Abort the store-owned underlying shared reads (internal cancellation: no failure/backoff
    // accounting) so a long upstream read cannot keep the tick blocked after unload.
    quotaStore.dispose();
    if (tickTimer) clearTimeout(tickTimer);
    if (notifyScheduled) clearTimeout(notifyScheduled);
    clearAuthorization();
    engine.dispose();
    // R84 修复引入-1：引擎停止后立即释放账本后台重读定时器并唤醒初始读取退避睡眠，
    // 防止插件卸载/重载后旧 StateStore 实例继续重读、规范化甚至回写同一 dataDir。
    stateStore.dispose();
    await Promise.all([
      switchGuard.dispose(),
      accountProvider.dispose(),
      broker.dispose(),
      backend.dispose(),
      paseoClient.dispose(),
    ]);
  };
}
