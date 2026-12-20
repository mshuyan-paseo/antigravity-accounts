import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { renameAtomic } from "./runtime-paths.ts";
import { maskEmails } from "./error-log.ts";

/**
 * R37 (dispatch 107-C): cross-plugin switch guard file, the single authority the
 * session-workbench goal engine reads to defer its synthetic continuations while a real
 * account switch is in flight. The file carries ONLY coordination state (phase, gate,
 * agent id lists) — never emails, tokens, or credentials. Atomic tmp+rename writes reuse
 * renameAtomic (win32 transient-lock retry); a serialized lane keeps concurrent updates
 * ordered; identical content is throttled to the heartbeat interval while state changes
 * land immediately; write failures degrade to one sanitized warning and never crash the
 * switch flow. dispose() writes the idle release state so a plugin reload/stop can never
 * wedge the downstream goal engine (readers additionally fail open on stale/dead files).
 */

export interface SwitchGuardFile {
  version: 1;
  provider: "antigravity";
  pid: number;
  epoch: string;
  active: boolean;
  phase: "idle" | "draining" | "switching" | "reloading" | "resuming" | "recovery";
  gateBlocked: boolean;
  allowedAgentIds: string[];
  pendingResumeAgentIds: string[];
  txId: string | null;
  updatedAt: number;
}

export type SwitchGuardPhase = SwitchGuardFile["phase"];

/** Transaction phases that constrain the goal engine while the switch is in flight. */
const ACTIVE_TX_PHASES: readonly string[] = ["draining", "switching", "reloading", "resuming", "recovery"];

export interface SwitchGuardStateInput {
  inFlight: boolean;
  txPhase: string | null | undefined;
  txId: string | null;
  gateBlocked: boolean;
  allowedAgentIds: readonly string[];
  isResuming: boolean;
  pendingResumeAgentIds: readonly string[];
}

export interface SwitchGuardState {
  active: boolean;
  phase: SwitchGuardPhase;
  gateBlocked: boolean;
  allowedAgentIds: string[];
  pendingResumeAgentIds: string[];
  txId: string | null;
}

/**
 * Pure derivation of the guard state from the switch engine/broker authority.
 * Anti-wedge boundary: an election `wait` (every account exhausted, no switch transaction,
 * gate open) and idle unconfirmed quota-notices keep active=false — only a real switch
 * transaction, a closed gate, an in-flight job, a running resume round, or confirmed
 * pending resumes constrain the goal engine.
 */
export function deriveSwitchGuardState(input: SwitchGuardStateInput): SwitchGuardState {
  const txPhaseActive = typeof input.txPhase === "string" && ACTIVE_TX_PHASES.includes(input.txPhase);
  const active = input.inFlight || txPhaseActive || input.gateBlocked || input.isResuming;
  let phase: SwitchGuardPhase = "idle";
  if (active) {
    if (txPhaseActive) phase = input.txPhase as SwitchGuardPhase;
    else if (input.isResuming) phase = "resuming";
    else if (input.gateBlocked) phase = "recovery";
    else phase = "switching";
  }
  return {
    active,
    phase,
    gateBlocked: input.gateBlocked,
    allowedAgentIds: [...input.allowedAgentIds].sort(),
    pendingResumeAgentIds: [...new Set(input.pendingResumeAgentIds)].sort(),
    txId: input.txId,
  };
}

export interface SwitchGuardWriterOptions {
  epoch?: string;
  pid?: number;
  now?: () => number;
  /** Identical-content heartbeat throttle (default 30s, aligned with the idle tick). */
  heartbeatThrottleMs?: number;
  log?: (message: string) => void;
  renameFn?: (from: string, to: string) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  platform?: NodeJS.Platform;
}

export class SwitchGuardWriter {
  readonly filePath: string;
  readonly #epoch: string;
  readonly #pid: number;
  readonly #now: () => number;
  readonly #throttleMs: number;
  readonly #log: (message: string) => void;
  readonly #renameOptions: { renameFn?: (from: string, to: string) => Promise<void>; sleepFn?: (ms: number) => Promise<void>; platform?: NodeJS.Platform };
  #lane: Promise<void> = Promise.resolve();
  #lastWrittenContent: string | null = null;
  #lastWriteAt = 0;
  #queuedContent: string | null = null;
  #disposed = false;

  constructor(dataDir: string, options: SwitchGuardWriterOptions = {}) {
    this.filePath = resolve(dataDir, "switch-guard.json");
    this.#epoch = options.epoch ?? randomUUID();
    this.#pid = options.pid ?? process.pid;
    this.#now = options.now ?? Date.now;
    this.#throttleMs = options.heartbeatThrottleMs ?? 30_000;
    this.#log = options.log ?? ((message) => console.warn("[antigravity-accounts] " + message));
    this.#renameOptions = {
      ...(options.renameFn ? { renameFn: options.renameFn } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    };
  }

  /**
   * Enqueues one guard refresh. Identical content within the heartbeat throttle is dropped;
   * an identical request already queued/in flight is coalesced; state changes always land.
   * Never throws and never blocks the caller (the serialized lane absorbs failures).
   */
  update(state: SwitchGuardState): void {
    if (this.#disposed) return;
    const content = JSON.stringify([state.active, state.phase, state.gateBlocked, state.allowedAgentIds, state.pendingResumeAgentIds, state.txId]);
    const now = this.#now();
    if (content === this.#lastWrittenContent && now - this.#lastWriteAt < this.#throttleMs) return;
    if (content === this.#queuedContent) return;
    this.#queuedContent = content;
    const file: SwitchGuardFile = {
      version: 1,
      provider: "antigravity",
      pid: this.#pid,
      epoch: this.#epoch,
      active: state.active,
      phase: state.phase,
      gateBlocked: state.gateBlocked,
      allowedAgentIds: [...state.allowedAgentIds],
      pendingResumeAgentIds: [...state.pendingResumeAgentIds],
      txId: state.txId,
      updatedAt: now,
    };
    this.#lane = this.#lane.then(async () => {
      try {
        await this.#writeAtomic(file);
        this.#lastWrittenContent = content;
        this.#lastWriteAt = this.#now();
      } catch (error) {
        this.#warn(error);
      } finally {
        if (this.#queuedContent === content) this.#queuedContent = null;
      }
    });
  }

  /** Awaits the serialized write lane (test/diagnostic helper; never rejects). */
  flush(): Promise<void> {
    return this.#lane;
  }

  /**
   * Writes the idle release state after the pending lane settles, so a plugin reload/stop
   * never leaves the goal engine locked. Best-effort: a failing final write degrades to one
   * sanitized warning (readers fail open on the dead pid / stale heartbeat anyway).
   */
  dispose(): Promise<void> {
    if (this.#disposed) return this.#lane;
    this.#disposed = true;
    const idle: SwitchGuardFile = {
      version: 1,
      provider: "antigravity",
      pid: this.#pid,
      epoch: this.#epoch,
      active: false,
      phase: "idle",
      gateBlocked: false,
      allowedAgentIds: [],
      pendingResumeAgentIds: [],
      txId: null,
      updatedAt: this.#now(),
    };
    this.#lane = this.#lane.then(() => this.#writeAtomic(idle)).catch((error) => { this.#warn(error); });
    return this.#lane;
  }

  #warn(error: unknown): void {
    const text = maskEmails(error instanceof Error ? error.message : String(error)).slice(0, 200);
    this.#log("switch-guard write failed (non-fatal): " + text);
  }

  async #writeAtomic(file: SwitchGuardFile): Promise<void> {
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(tmp, JSON.stringify(file), { mode: 0o600, flag: "wx", flush: true });
      await renameAtomic(tmp, this.filePath, this.#renameOptions);
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }
}
