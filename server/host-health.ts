/**
 * Host-level health aggregation (P1-B).
 *
 * When EVERY account participating in a check cycle ends the cycle in a temporary
 * observation failure (5xx / connection failure / timeout / empty quota / rate limit —
 * anything that does not change account availability), the host's observation path is
 * suspect. After HOST_DEGRADED_CYCLES consecutive such cycles the host enters
 * `host-degraded`; ANY successful quota read (scheduled, direct, election or manual)
 * recovers it immediately.
 *
 * The state never changes per-account availability conclusions; it only paces polling
 * (one probe account per scheduled cycle while degraded) and surfaces diagnostics.
 * Accounts skipped by their temporary-failure backoff count as temporary participants:
 * their last observation was a temporary failure and the backoff is bounded.
 * Accounts with real locks do not participate (their conclusion is account-level).
 */
export const HOST_DEGRADED_CYCLES = 3;

export interface HostCycleResult {
  /** Accounts that produced evidence this cycle (reads attempted or temporary-backoff skips). */
  participants: number;
  /** Participants whose outcome was a temporary observation failure. */
  temporary: number;
  /** Successful reads observed this cycle. */
  successes: number;
}

export interface HostHealthView {
  degraded: boolean;
  /** Unix ms when the host entered host-degraded; null when healthy. */
  since: number | null;
  consecutiveTemporaryCycles: number;
}

export class HostHealth {
  readonly #now: () => number;
  #streak = 0;
  #since: number | null = null;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  get degraded(): boolean {
    return this.#since !== null;
  }

  /** Any successful read recovers the host immediately. */
  recordSuccess(): void {
    this.#streak = 0;
    this.#since = null;
  }

  recordCycle(result: HostCycleResult): void {
    if (result.successes > 0) {
      this.recordSuccess();
      return;
    }
    if (result.participants > 0 && result.temporary >= result.participants) {
      this.#streak += 1;
      if (this.#streak >= HOST_DEGRADED_CYCLES && this.#since === null) {
        this.#since = this.#now();
      }
      return;
    }
    // A cycle without all-temporary evidence breaks the entry streak, but an already
    // degraded host stays degraded until a real success (recovery is success-only).
    if (this.#since === null) this.#streak = 0;
  }

  view(): HostHealthView {
    return { degraded: this.degraded, since: this.#since, consecutiveTemporaryCycles: this.#streak };
  }
}
