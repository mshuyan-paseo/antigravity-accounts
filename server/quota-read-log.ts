/**
 * AG-04 (dispatch 207-C): throttled quota-read log exit.
 *
 * The QuotaStore's onRead callback delivers only the FINAL outcome of each shared read (internal
 * retry attempts stay in onAttempt instrumentation / election summaries). This logger is the
 * single log exit for those events:
 *  - failure/skip anomalies are grouped by a stable state key (masked account hash + source + pass +
 *    result + reason + httpStatus). The FIRST occurrence emits immediately, then only every Nth
 *    occurrence (default 10) or a heartbeat (default 10 minutes) emits, carrying `suppressed`
 *    (folded since the previous line) and `total` (cumulative occurrences for this key);
 *  - a REAL success emits exactly ONE info summary and clears the failure counters for that account
 *    (so the next failure logs immediately as a first line again). A plain healthy read that had
 *    no prior logged failures and succeeded on its first attempt stays silent; a retry-success
 *    (attempt > 1) is summarized once as info.
 * Lines keep the legacy `[antigravity-accounts] quota ` prefix and are passed through the shared
 * sanitizeLogText funnel; events already carry only the masked account hash, never a plaintext email.
 */
import { sanitizeLogText } from "./error-log.ts";
import { shouldLogQuotaRead, type QuotaReadEvent } from "./quota-store.ts";

export const QUOTA_READ_LOG_PREFIX = "[antigravity-accounts] quota ";
export const QUOTA_FAILURE_LOG_EVERY_N = 10;
export const QUOTA_FAILURE_LOG_HEARTBEAT_MS = 10 * 60_000;

export interface QuotaReadLoggerOptions {
  now?: () => number;
  warn?: (line: string) => void;
  info?: (line: string) => void;
  everyN?: number;
  heartbeatMs?: number;
}

export interface QuotaReadLoggerStats {
  emitted: number;
  suppressed: number;
  trackedKeys: number;
}

export interface QuotaReadLogger {
  record(event: QuotaReadEvent): void;
  reset(): void;
  stats(): QuotaReadLoggerStats;
}

interface FailureState {
  account: string;
  count: number;
  suppressed: number;
  logged: number;
  lastEmittedAt: number;
}

export function createQuotaReadLogger(options: QuotaReadLoggerOptions = {}): QuotaReadLogger {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((line: string) => console.warn(line));
  const info = options.info ?? ((line: string) => console.info(line));
  const everyN = typeof options.everyN === "number" && Number.isFinite(options.everyN)
    ? Math.max(0, Math.floor(options.everyN))
    : QUOTA_FAILURE_LOG_EVERY_N;
  const heartbeatMs = typeof options.heartbeatMs === "number" && Number.isFinite(options.heartbeatMs)
    ? Math.max(0, options.heartbeatMs)
    : QUOTA_FAILURE_LOG_HEARTBEAT_MS;
  const failures = new Map<string, FailureState>();
  let emittedTotal = 0;
  let suppressedTotal = 0;

  const emit = (sink: (line: string) => void, payload: Record<string, unknown>): void => {
    try {
      sink(sanitizeLogText(QUOTA_READ_LOG_PREFIX + JSON.stringify(payload)));
      emittedTotal += 1;
    } catch {
      // Logging must never break quota accounting.
    }
  };

  const recordSuccess = (event: QuotaReadEvent): void => {
    let failuresCount = 0;
    let suppressed = 0;
    let logged = 0;
    for (const [key, state] of failures) {
      if (state.account !== event.account) continue;
      failures.delete(key);
      failuresCount += state.count;
      suppressed += state.suppressed;
      logged += state.logged;
    }
    // A first-try healthy read with no preceding logged failure is routine and stays silent.
    if (failuresCount === 0 && event.attempt <= 1) return;
    emit(info, {
      account: event.account,
      source: event.source,
      ...(event.pass !== undefined ? { pass: event.pass } : {}),
      event: "recovered",
      recovered: true,
      attempts: event.attempt,
      failures: failuresCount,
      suppressed,
      logged,
    });
  };

  return {
    record(event: QuotaReadEvent): void {
      if (event.result === "ok") {
        recordSuccess(event);
        return;
      }
      if (!shouldLogQuotaRead(event)) return;
      const key = JSON.stringify([
        event.account,
        event.source,
        event.pass ?? "",
        event.result,
        event.reason ?? "",
        event.httpStatus ?? null,
      ]);
      const at = now();
      let state = failures.get(key);
      if (!state) {
        state = { account: event.account, count: 0, suppressed: 0, logged: 0, lastEmittedAt: 0 };
        failures.set(key, state);
      }
      state.count += 1;
      const isFirst = state.count === 1;
      const dueByCount = everyN > 0 && state.count % everyN === 0;
      const dueByHeartbeat = !isFirst && heartbeatMs > 0 && state.lastEmittedAt > 0 && at - state.lastEmittedAt >= heartbeatMs;
      if (!isFirst && !dueByCount && !dueByHeartbeat) {
        state.suppressed += 1;
        suppressedTotal += 1;
        return;
      }
      const suppressedSinceLast = state.suppressed;
      state.suppressed = 0;
      state.logged += 1;
      state.lastEmittedAt = at;
      emit(warn, { ...event, suppressed: suppressedSinceLast, total: state.count });
    },
    reset(): void {
      failures.clear();
    },
    stats(): QuotaReadLoggerStats {
      return { emitted: emittedTotal, suppressed: suppressedTotal, trackedKeys: failures.size };
    },
  };
}
