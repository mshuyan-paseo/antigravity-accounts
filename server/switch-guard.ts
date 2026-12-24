import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { renameAtomic } from "./runtime-paths.ts";
import { sanitizeLogText } from "./error-log.ts";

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
  /**
   * 派单 109-B（F4）：全账号耗尽进入选举 wait（无切号事务、闸门开）且存在已确认待续跑时
   * 为 true——读侧据此诚实展示「等待账号额度恢复」而非假黄「接力中」。可选字段，保持
   * version 1 向后兼容（旧读侧忽略未知字段，旧文件缺省按 false）。零凭据零邮箱。
   */
  quotaWaiting?: boolean;
  /**
   * 派单 145-A（design-goal-state-machine §4.5 第 9 条）：最近一次确实换到另一个账号且切号事务
   * 成功的持久事实。id 只用事务编号、at 为事务成功时间；绝不含账号名/邮箱。可选字段，
   * version 1 与既有字段不变；只在成功切号时更新，失败/恢复关闸/续跑/dispose/重启均原样保留。
   */
  lastSwitch?: SwitchGuardLastSwitch;
}

export type SwitchGuardPhase = SwitchGuardFile["phase"];

export interface SwitchGuardLastSwitch {
  id: string;
  at: number;
}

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
  /** 派单 109-B（F4）：选举 decision.action==="wait" 且 pressure==="exhausted"（全账号耗尽）。 */
  quotaWaiting?: boolean;
  /**
   * 派单 120-B（AG-01）：非活动态（关闭自动切号 / current-state-unverified / 自动切号退避期）下
   * 抑制误导性的 pendingResumeAgentIds，避免下游目标引擎长期锁在等待态。真实活动态下忽略。
   */
  suppressIdlePendingResumes?: boolean;
}

export interface SwitchGuardState {
  active: boolean;
  phase: SwitchGuardPhase;
  gateBlocked: boolean;
  allowedAgentIds: string[];
  pendingResumeAgentIds: string[];
  txId: string | null;
  /** 派单 109-B（F4）：仅全耗尽 wait + 已确认待续跑且无任何真实切号/关闸/续跑进行中为 true。 */
  quotaWaiting: boolean;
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
  const rawPending = [...new Set(input.pendingResumeAgentIds)].sort();
  // AG-01：仅非活动态且明确抑制时清空等待名单；真实切号/关闸/续跑进行中始终透传。
  const pendingResumeAgentIds = !active && !input.gateBlocked && input.suppressIdlePendingResumes ? [] : rawPending;
  // 派单 109-B（F4）：任何真实切号/关闸/恢复/续跑进行中（active 或 gateBlocked）自动 false，
  // 仅「全耗尽 wait + 闸门开 + 已确认待续跑」诚实标记 quotaWaiting。
  const quotaWaiting = !active && !input.gateBlocked && Boolean(input.quotaWaiting) && pendingResumeAgentIds.length > 0;
  return {
    active,
    phase,
    gateBlocked: input.gateBlocked,
    allowedAgentIds: [...input.allowedAgentIds].sort(),
    pendingResumeAgentIds,
    txId: input.txId,
    quotaWaiting,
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

/** Reads only the optional persisted fact from an existing guard file; missing/corrupt/invalid → absent. */
function readPersistedLastSwitch(filePath: string): SwitchGuardLastSwitch | undefined {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { lastSwitch?: unknown };
    const value = parsed?.lastSwitch;
    if (value && typeof value === "object") {
      const fact = value as { id?: unknown; at?: unknown };
      if (typeof fact.id === "string" && fact.id.trim().length > 0 && typeof fact.at === "number" && Number.isFinite(fact.at)) {
        return { id: fact.id, at: fact.at };
      }
    }
  } catch {
    // No previous file yet / unreadable / malformed: start with no persisted switch fact.
  }
  return undefined;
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
  /**
   * AG-1（派单 228-A）：每次真正入队分配单调递增 ticket。`#queuedContent` 只代表“最新一次入队”
   * 的内容；只有该次写入（ticket === #latestTicket）在 finally 收尾时才可清空，早先失败的
   * A1（同内容但旧 ticket）绝不能把后来排队中的 A2 的占位误清，从而使回退 P 被节流吞掉。
   */
  #latestTicket = 0;
  #disposed = false;
  /** AG-01（派单 134-C）：连续写失败计数——首条+每第 10 条 warn，写入成功清零并记 1 条恢复提示。 */
  #writeFailures = 0;
  /** 145-A：唯一成功切号事实；从既有守卫文件读回，供所有后续状态/idle 写入原样带回。 */
  #lastSwitch: SwitchGuardLastSwitch | undefined;
  #lastState: SwitchGuardState | null = null;

  constructor(dataDir: string, options: SwitchGuardWriterOptions = {}) {
    this.filePath = resolve(dataDir, "switch-guard.json");
    this.#lastSwitch = readPersistedLastSwitch(this.filePath);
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
    this.#lastState = state;
    const content = JSON.stringify([state.active, state.phase, state.gateBlocked, state.allowedAgentIds, state.pendingResumeAgentIds, state.txId, state.quotaWaiting, this.#lastSwitch?.id ?? null, this.#lastSwitch?.at ?? null]);
    const now = this.#now();
    // AG-01：仅真实活动态（active / gateBlocked / quotaWaiting）允许 30s 心跳保鲜 updatedAt；
    // 非活动态相同内容绝不重写，使下游 90s resume-only TTL 真正生效。
    const needsHeartbeat = state.active || state.gateBlocked || state.quotaWaiting;
    // 220-A / AG-Z2-01-R1: a return to the last written state (e.g. rollback -> idle) must still
    // be enqueued when a newer state was queued/in-flight after that write; otherwise dropping it
    // as an identical/idle throttle would let the stale active snapshot win on disk.
    if (content === this.#lastWrittenContent && this.#queuedContent === null &&
        (!needsHeartbeat || now - this.#lastWriteAt < this.#throttleMs)) return;
    if (content === this.#queuedContent) return;
    const ticket = ++this.#latestTicket;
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
      quotaWaiting: state.quotaWaiting,
      ...(this.#lastSwitch ? { lastSwitch: { ...this.#lastSwitch } } : {}),
    };
    this.#lane = this.#lane.then(async () => {
      try {
        await this.#writeAtomic(file);
        this.#lastWrittenContent = content;
        this.#lastWriteAt = this.#now();
        this.#noteWriteSuccess();
      } catch (error) {
        this.#warn(error);
      } finally {
        // Only the newest enqueued write owns the #queuedContent slot. A failed earlier write
        // with identical content must leave it set while later writes are still pending, so the
        // throttle above refuses to swallow a rollback to #lastWrittenContent (P).
        if (ticket === this.#latestTicket) this.#queuedContent = null;
      }
    });
  }

  /**
   * 145-A：记录一次“事务成功且确实换到另一个账号”的切号事实。只允许 transaction 引擎的成功
   * 落定回调调用（index.server.ts 唯一接线）；普通 update/心跳/续跑/dispose 只负责原样保留。
   * 同一事务编号幂等（不重置原 at）；新事务成功覆盖为新事实，内容签名变化立即落盘。
   */
  recordSuccessfulSwitch(id: string, at: number = this.#now()): void {
    if (this.#disposed) return;
    if (typeof id !== "string" || id.trim().length === 0 || !Number.isFinite(at)) return;
    if (this.#lastSwitch?.id === id) return;
    this.#lastSwitch = { id, at };
    if (this.#lastState) this.update(this.#lastState);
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
      quotaWaiting: false,
      ...(this.#lastSwitch ? { lastSwitch: { ...this.#lastSwitch } } : {}),
    };
    this.#lane = this.#lane.then(async () => {
      await this.#writeAtomic(idle);
      this.#noteWriteSuccess();
    }).catch((error) => { this.#warn(error); });
    return this.#lane;
  }

  #warn(error: unknown): void {
    // AG-01：与 tick readEmail / dsh createFailureThrottle 同型节流——持续写失败不再每次刷 warn。
    this.#writeFailures += 1;
    if (this.#writeFailures !== 1 && this.#writeFailures % 10 !== 0) return;
    // AG-R1（派单 140-A）：漏斗升级 sanitizeLogText（含主目录归一），先脱敏后限长。
    const text = sanitizeLogText(error instanceof Error ? error.message : String(error)).slice(0, 200);
    this.#log("switch-guard write failed (non-fatal) (x" + this.#writeFailures + "): " + text);
  }

  #noteWriteSuccess(): void {
    if (this.#writeFailures === 0) return;
    this.#log("switch-guard write recovered after " + this.#writeFailures + " consecutive failure(s)");
    this.#writeFailures = 0;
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
