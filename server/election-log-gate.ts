import type { ElectionDecision } from "./election.ts";
import type { ElectionSampleSummary } from "./quota-store.ts";

/**
 * Heartbeat window for steady-state election exits (fix-r5 F1 / deep-audit-r5 G2-A). A decision
 * exit that performs no live sampling and does not switch accounts describes an unchanged state;
 * repeating it every tick (30s normal / 15s pressure) flooded the daemon log buffer with identical
 * lines. Such exits emit only when their dedup key changes or this window has elapsed since the
 * last same-key emission.
 */
export const STEADY_ELECTION_LOG_HEARTBEAT_MS = 10 * 60_000;

export interface ElectionLogGateInput {
  accountId: string;
  summary: ElectionSampleSummary;
  reasonCode: string;
  /** Present for decision exits; absent for pure sampling rounds (e.g. background live prefetch). */
  decision?: Pick<ElectionDecision, "action" | "pressure" | "targetAccountId">;
}

export interface ElectionLogGate {
  /** True when the line must be emitted; false when suppressed as an unchanged steady-state duplicate. */
  shouldEmit(input: ElectionLogGateInput): boolean;
  /** Forget the steady dedup key so the next steady exit emits its first line immediately. */
  reset(): void;
}

/**
 * Single pure gate behind every election log line. Rules:
 * - A switch action (a real account-switch decision): ALWAYS emit, and reset the steady dedup key
 *   so re-entering the same steady state logs its first line immediately.
 * - Real live sampling (`summary.sampling === undefined`): ALWAYS emit, but KEEP the steady dedup
 *   key — the 2-3 minute background prefetch / exhausted resample cadence must not restart the
 *   10-minute steady heartbeat (R1-1).
 * - Steady no-sampling exits (sampling marker present and action !== "switch"): dedup by
 *   (accountId, pressure, action, reasonCode, sampling, targetAccountId ?? ""); emit only when the
 *   key changes or >= heartbeatMs elapsed since the last same-key emission.
 * Besides a switch emission, the steady key is reset only by reset() (wired to clearDecision and
 * the ok/cooldown/current-state-unverified early return in index.server.ts).
 * `heartbeatMs` / `now` are injectable for deterministic tests; production uses the defaults.
 * The gate never alters the log line itself — electionLogLine keeps its legacy byte format.
 */
export function createElectionLogGate(options: { heartbeatMs?: number; now?: () => number } = {}): ElectionLogGate {
  const heartbeatMs = options.heartbeatMs ?? STEADY_ELECTION_LOG_HEARTBEAT_MS;
  const now = options.now ?? Date.now;
  let lastKey: string | null = null;
  let lastEmittedAt = 0;
  const forgetSteadyKey = () => {
    lastKey = null;
    lastEmittedAt = 0;
  };
  return {
    shouldEmit({ accountId, summary, reasonCode, decision }) {
      // A real switch action is a state transition: always emit and re-open the steady state.
      if (decision?.action === "switch") {
        forgetSteadyKey();
        return true;
      }
      // Pure live sampling (background prefetch / exhausted resample) always emits, but must NOT
      // reset the steady key: its 2-3 minute cadence would otherwise restart the 10-minute steady
      // heartbeat forever (R1-1).
      if (summary.sampling === undefined) {
        return true;
      }
      const key = JSON.stringify([
        accountId,
        decision?.pressure ?? "",
        decision?.action ?? "",
        reasonCode,
        summary.sampling,
        decision?.targetAccountId ?? "",
      ]);
      const at = now();
      if (key !== lastKey || at - lastEmittedAt >= heartbeatMs) {
        lastKey = key;
        lastEmittedAt = at;
        return true;
      }
      return false;
    },
    reset: forgetSteadyKey,
  };
}
