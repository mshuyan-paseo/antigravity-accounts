/**
 * Single owner of the authorization expiry cleanup timer (fix-r6 P4-5 / R3-05).
 *
 * Invariant: while an authorization session exists, a cleanup timer is always pending. The old
 * one-shot timer in index.server.ts returned without rescheduling when a completion was in flight
 * (`completing === true`) at the 4-minute deadline, so a submission that crossed the deadline
 * could leave the session without any cleanup timer. Here:
 * - a deadline reached during a completion re-arms on a short recheck interval;
 * - an `onExpire` whose async backend cancel has not cleared the session yet also keeps a recheck
 *   armed until the session is gone;
 * - `cancel()` (called by clearAuthorization) removes the timer, so nothing leaks.
 *
 * Clock and timers are injectable for deterministic fake-clock tests; production uses the real
 * ones. The retryable-failure branch in index.server.ts already refuses keepForRetry once
 * `expires <= now`, so an expired session is cleared by the failure path as well.
 */
export interface ExpiringAuthorization {
  expires: number;
  completing: boolean;
}

export interface AuthorizationExpiryDeps<Session extends ExpiringAuthorization> {
  getSession: () => Session | null;
  /** Called once the deadline is reached and no completion is in flight. */
  onExpire: (session: Session) => void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Recheck interval while a completion (or an async backend cancel) is still in flight. */
  recheckMs?: number;
}

export const AUTH_EXPIRY_RECHECK_MS = 5_000;

export function createAuthorizationExpiry<Session extends ExpiringAuthorization>(
  deps: AuthorizationExpiryDeps<Session>,
) {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const recheckMs = deps.recheckMs ?? AUTH_EXPIRY_RECHECK_MS;
  let timer: unknown = null;

  function cancel(): void {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function fire(): void {
    timer = null;
    const session = deps.getSession();
    if (!session) return;
    const remaining = session.expires - now();
    if (remaining > 0) {
      // Defensive: an early fire (clock skew) reschedules for the remaining lifetime.
      timer = setTimer(fire, remaining);
      return;
    }
    if (session.completing) {
      // A completion is in flight: never drop the cleanup invariant — re-check shortly.
      timer = setTimer(fire, recheckMs);
      return;
    }
    deps.onExpire(session);
    // onExpire may cancel the backend asynchronously; keep the invariant until it clears.
    if (deps.getSession()) timer = setTimer(fire, recheckMs);
  }

  function schedule(): void {
    cancel();
    const session = deps.getSession();
    if (!session) return;
    timer = setTimer(fire, Math.max(0, session.expires - now()));
  }

  return { schedule, cancel, pending: () => timer !== null };
}
