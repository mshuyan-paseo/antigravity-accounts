import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { renameAtomic } from "./runtime-paths.ts";
import { sanitizeLogText } from "./error-log.ts";

/**
 * 229-3：跨插件守卫文件与写入器。
 *
 * - 文件仍是 `<dataDir>/switch-guard.json` 的 version:1 契约，零邮箱/零凭据；session-workbench 读取器不改。
 * - 所有相位/闸门/白名单来自已提交账本投影：`gateOf` / `projectGuard` 为纯函数，`SwitchPublisher` 是唯一发布者。
 * - `SwitchGuardWriter` 改为“最新期望 #desired / 磁盘已确认 #confirmed{key,writtenAt}”对齐器：
 *   无队列、无 ticket、无内容相等占位；写期间新期望只覆盖 #desired，结束后只对齐最新；
 *   失败保留待写并按 250 ms 起倍增上限 5 s 退避；dispose 清定时器且仅当仍拥有文件时写一次释放文档。
 * - 日志继续走仓库共享 sanitizeLogText：首条 + 每 10 条 `switch-guard write failed (non-fatal) (xN): <≤200>`，
 *   成功后记 `switch-guard write recovered after N consecutive failure(s)` 并清零。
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
  quotaWaiting?: boolean;
  lastSwitch?: SwitchGuardLastSwitch;
}

export type SwitchGuardPhase = SwitchGuardFile["phase"];

export interface SwitchGuardLastSwitch {
  id: string;
  at: number;
}

/** Transaction phases that constrain the goal engine while the switch is in flight. */
export const ACTIVE_TX_PHASES: readonly string[] = ["draining", "switching", "reloading", "resuming", "recovery"];

export type TxPhase = "draining" | "switching" | "reloading" | "resuming" | "recovery" | "canceled" | "ready";
export type StartupCredential = "target" | "other" | "unknown";

export interface TxOutcomeView {
  email: string | null;
  verified: boolean;
  skipped?: boolean;
  reason?: string;
}

/** 投影/发布只读取已提交事务的这些字段；仓库完整 SwitchTransaction 可直接结构化传入。 */
export interface CommittedTxView {
  id: string;
  phase: TxPhase;
  accountId?: string;
  targetEmail?: string;
  priorEmail?: string | null;
  originPriorAccountId?: string;
  originPriorEmail?: string | null;
  excludedAccountIds?: readonly string[];
  ids: readonly string[];
  outcomes: Readonly<Record<string, TxOutcomeView>>;
  completedAt?: number;
  startedAt?: number;
  detail?: string;
}

/** 投给闸门应用器的完整命令（生产：broker.setGate(blocked,{allowAgentIds})）。 */
export interface GateCommand {
  blocked: boolean;
  allowAgentIds: string[];
}

export interface GateViewInput {
  tx: CommittedTxView | null;
  /** 仅 recovery 白名单判定；缺省 "unknown"（严格无白名单）。 */
  startupCredential?: StartupCredential;
  /**
   * R114-r3 R3-R1: the ledger is capacity-quarantined, so the real switch state is unknown.
   * This is an explicit third state, never equivalent to "no transaction": force a closed gate
   * with no allow-list until an operator repairs the ledger and it reloads successfully.
   */
  ledgerQuarantined?: boolean;
}

export interface ProjectionView extends GateViewInput {
  resuming?: boolean;
  pendingResumeAgentIds?: readonly string[];
  quotaWaiting?: boolean;
  suppressIdlePendingResumes?: boolean;
}

export interface SwitchGuardState {
  active: boolean;
  phase: SwitchGuardPhase;
  gateBlocked: boolean;
  allowedAgentIds: string[];
  pendingResumeAgentIds: string[];
  txId: string | null;
  quotaWaiting: boolean;
}

/**
 * 修订后的派生输入：删除 inFlight（互斥锁/in-flight job 不参与忙碌判定）。
 * 保留该导出供纯投影单测/兼容调用；生产发布走 projectGuard（只读已提交事务与显示输入）。
 */
export interface SwitchGuardStateInput {
  txPhase?: string | null | undefined;
  txId?: string | null;
  gateBlocked?: boolean;
  allowedAgentIds?: readonly string[];
  isResuming?: boolean;
  pendingResumeAgentIds?: readonly string[];
  quotaWaiting?: boolean;
  suppressIdlePendingResumes?: boolean;
}

/** 已提交事务中“已验证且非跳过”的会话 id：去重并按字典序排序。 */
export function verifiedOf(tx: CommittedTxView | null): string[] {
  if (!tx) return [];
  const verified = new Set<string>();
  for (const id of tx.ids) {
    const outcome = tx.outcomes[id];
    if (outcome && outcome.verified === true && outcome.skipped !== true) verified.add(id);
  }
  return [...verified].sort();
}

function isActiveTx(tx: CommittedTxView | null): tx is CommittedTxView {
  return tx !== null && ACTIVE_TX_PHASES.includes(tx.phase);
}

function isRecoveryTrusted(tx: CommittedTxView, startupCredential: StartupCredential | undefined): boolean {
  if ((startupCredential ?? "unknown") !== "target") return false;
  const accountId = tx.accountId;
  if (typeof accountId === "string" && accountId.length > 0) {
    const excluded = tx.excludedAccountIds ?? [];
    if (excluded.includes(accountId)) return false;
  }
  return true;
}

/** 闸门纯函数：只有已提交事务相位（及 recovery 的已提交 verified 证据/凭据信任/排除标记）决定 blocked 与白名单。 */
export function gateOf(view: GateViewInput): GateCommand {
  if (view.ledgerQuarantined === true) return { blocked: true, allowAgentIds: [] };
  const tx = view.tx;
  if (!tx) return { blocked: false, allowAgentIds: [] };
  switch (tx.phase) {
    case "ready":
    case "canceled":
      return { blocked: false, allowAgentIds: [] };
    case "draining":
    case "switching":
      return { blocked: true, allowAgentIds: [] };
    case "reloading":
    case "resuming":
      return { blocked: true, allowAgentIds: verifiedOf(tx) };
    case "recovery":
      return { blocked: true, allowAgentIds: isRecoveryTrusted(tx, view.startupCredential) ? verifiedOf(tx) : [] };
    default: {
      const unexpected: never = tx.phase;
      throw new Error("unknown committed transaction phase: " + String(unexpected));
    }
  }
}

function composeGuardState(input: {
  txPhase: string | null | undefined;
  txId: string | null;
  gateBlocked: boolean;
  allowedAgentIds: readonly string[];
  resuming: boolean;
  pendingResumeAgentIds: readonly string[];
  quotaWaiting?: boolean;
  suppressIdlePendingResumes?: boolean;
}): SwitchGuardState {
  const txPhaseActive = typeof input.txPhase === "string" && ACTIVE_TX_PHASES.includes(input.txPhase);
  const gateBlocked = Boolean(input.gateBlocked);
  const resuming = Boolean(input.resuming);
  const active = txPhaseActive || gateBlocked || resuming;
  let phase: SwitchGuardPhase = "idle";
  if (active) {
    if (txPhaseActive) phase = input.txPhase as SwitchGuardPhase;
    else if (resuming) phase = "resuming";
    else if (gateBlocked) phase = "recovery";
    else phase = "switching";
  }
  const rawPending = [...new Set(input.pendingResumeAgentIds)].sort();
  const pendingResumeAgentIds = !active && !gateBlocked && input.suppressIdlePendingResumes ? [] : rawPending;
  const quotaWaiting = !active && !gateBlocked && Boolean(input.quotaWaiting) && pendingResumeAgentIds.length > 0;
  return {
    active,
    phase,
    gateBlocked,
    allowedAgentIds: [...input.allowedAgentIds].sort(),
    pendingResumeAgentIds,
    txId: input.txId,
    quotaWaiting,
  };
}

/** 修订后的通用派生（无 inFlight）：保留原导出名供纯投影测试；生产统一用 projectGuard。 */
export function deriveSwitchGuardState(input: SwitchGuardStateInput): SwitchGuardState {
  return composeGuardState({
    txPhase: input.txPhase ?? null,
    txId: input.txId ?? null,
    gateBlocked: Boolean(input.gateBlocked),
    allowedAgentIds: input.allowedAgentIds ?? [],
    resuming: Boolean(input.isResuming),
    pendingResumeAgentIds: input.pendingResumeAgentIds ?? [],
    quotaWaiting: input.quotaWaiting,
    suppressIdlePendingResumes: input.suppressIdlePendingResumes,
  });
}

/** 守卫纯投影：active 只由已提交活动事务 / 已提交闸门关闭 / 续跑轮决定；ready/canceled 无续跑轮一律 inactive idle。 */
export function projectGuard(view: ProjectionView): SwitchGuardState {
  if (view.ledgerQuarantined === true) {
    // Conservative fail-closed projection for diagnostics/return value. SwitchPublisher skips
    // writer.update in this state so an existing on-disk active guard from another generation is
    // never overwritten with idle; if ever materialized, this still keeps downstream avoidance on.
    return {
      active: true,
      phase: "recovery",
      gateBlocked: true,
      allowedAgentIds: [],
      pendingResumeAgentIds: [],
      txId: null,
      quotaWaiting: false,
    };
  }
  const tx = view.tx;
  const gate = gateOf({ tx, startupCredential: view.startupCredential });
  return composeGuardState({
    txPhase: isActiveTx(tx) ? tx.phase : null,
    txId: tx?.id ?? null,
    gateBlocked: gate.blocked,
    allowedAgentIds: gate.allowAgentIds,
    resuming: Boolean(view.resuming),
    pendingResumeAgentIds: view.pendingResumeAgentIds ?? [],
    quotaWaiting: view.quotaWaiting,
    suppressIdlePendingResumes: view.suppressIdlePendingResumes,
  });
}

export interface SwitchGuardWriterOptions {
  epoch?: string;
  pid?: number;
  now?: () => number;
  /** 相同内容心跳节流间隔，默认 30 s（与 tick 对齐）。 */
  heartbeatThrottleMs?: number;
  log?: (message: string) => void;
  renameFn?: (from: string, to: string) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  platform?: NodeJS.Platform;
  /** 写失败后的后台退避：第 n 次连续失败后的等待（默认 min(5000, 250·2^(n-1))）。 */
  retryBackoffMs?: (failureCount: number) => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** 默认 true；纯单测可关（此时仅由 update/recordSuccessfulSwitch 驱动重试）。 */
  autoRetry?: boolean;
}

export interface SwitchGuardWriterStatus {
  desiredKey: string | null;
  confirmedKey: string | null;
  pending: boolean;
  inFlight: boolean;
  waitingRetry: boolean;
  failures: number;
}

interface DesiredGuard extends SwitchGuardState {}
interface ConfirmedWrite {
  key: string;
  writtenAt: number;
}

const DEFAULT_HEARTBEAT_THROTTLE_MS = 30_000;
const MAX_LOG_MESSAGE_CHARS = 200;
const defaultSetTimer = (callback: () => void, ms: number): unknown => setTimeout(callback, ms);
const defaultClearTimer = (handle: unknown): void => { clearTimeout(handle as ReturnType<typeof setTimeout>); };
const defaultLog = (message: string): void => { console.warn("[antigravity-accounts] " + message); };
const defaultRetryBackoffMs = (failureCount: number): number =>
  Math.min(5_000, 250 * 2 ** Math.max(0, failureCount - 1));

/** 读取既有守卫文件中可选的持久成功事实；缺失/损坏/非法一律 absent（与旧行为一致）。 */
export function readPersistedLastSwitch(filePath: string): SwitchGuardLastSwitch | undefined {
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

function contentKey(state: SwitchGuardState, lastSwitch: SwitchGuardLastSwitch | undefined): string {
  return JSON.stringify([
    state.active,
    state.phase,
    state.gateBlocked,
    state.allowedAgentIds,
    state.pendingResumeAgentIds,
    state.txId,
    state.quotaWaiting,
    lastSwitch?.id ?? null,
    lastSwitch?.at ?? null,
  ]);
}

function needsHeartbeat(state: SwitchGuardState): boolean {
  return state.active || state.gateBlocked || state.quotaWaiting;
}

function copyState(state: SwitchGuardState): DesiredGuard {
  return {
    active: Boolean(state.active),
    phase: state.phase,
    gateBlocked: Boolean(state.gateBlocked),
    allowedAgentIds: [...state.allowedAgentIds],
    pendingResumeAgentIds: [...state.pendingResumeAgentIds],
    txId: state.txId ?? null,
    quotaWaiting: Boolean(state.quotaWaiting),
  };
}

function releaseState(): SwitchGuardState {
  return {
    active: false,
    phase: "idle",
    gateBlocked: false,
    allowedAgentIds: [],
    pendingResumeAgentIds: [],
    txId: null,
    quotaWaiting: false,
  };
}

export class SwitchGuardWriter {
  readonly filePath: string;
  readonly #epoch: string;
  readonly #pid: number;
  readonly #now: () => number;
  readonly #throttleMs: number;
  readonly #log: (message: string) => void;
  readonly #autoRetry: boolean;
  readonly #retryBackoffMs: (failureCount: number) => number;
  readonly #setTimer: (callback: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #renameOptions: {
    renameFn?: (from: string, to: string) => Promise<void>;
    sleepFn?: (ms: number) => Promise<void>;
    platform?: NodeJS.Platform;
  };

  #desired: DesiredGuard | null = null;
  #confirmed: ConfirmedWrite | null = null;
  #lastSwitch: SwitchGuardLastSwitch | undefined;
  #inFlight = false;
  #retryTimer: unknown = null;
  #heartbeatTimer: unknown = null;
  #waitingRetry = false;
  #failures = 0;
  #disposed = false;
  #releasing = false;
  #releasePromise: Promise<void> | null = null;
  #idleWaiters: Array<() => void> = [];
  #inFlightDoneWaiters: Array<() => void> = [];

  constructor(dataDir: string, options: SwitchGuardWriterOptions = {}) {
    this.filePath = resolve(dataDir, "switch-guard.json");
    this.#lastSwitch = readPersistedLastSwitch(this.filePath);
    this.#epoch = options.epoch ?? randomUUID();
    this.#pid = options.pid ?? process.pid;
    this.#now = options.now ?? Date.now;
    this.#throttleMs = options.heartbeatThrottleMs ?? DEFAULT_HEARTBEAT_THROTTLE_MS;
    this.#log = options.log ?? defaultLog;
    this.#autoRetry = options.autoRetry ?? true;
    this.#retryBackoffMs = options.retryBackoffMs ?? defaultRetryBackoffMs;
    this.#setTimer = options.setTimer ?? defaultSetTimer;
    this.#clearTimer = options.clearTimer ?? defaultClearTimer;
    this.#renameOptions = {
      ...(options.renameFn ? { renameFn: options.renameFn } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    };
  }

  /** 覆盖最新期望并立即尝试对齐；disposed 后忽略。无入队物化、无内容相等丢弃。 */
  update(state: SwitchGuardState): void {
    if (this.#disposed) return;
    this.#desired = copyState(state);
    this.#clearRetryTimer();
    this.#clearHeartbeatTimer();
    this.#pump();
  }

  /** 记录“事务成功且确实换到另一个账号”的持久事实；同 id 幂等不重置 at；事实变化立即对齐。 */
  recordSuccessfulSwitch(id: string, at: number = this.#now()): void {
    if (this.#disposed) return;
    if (typeof id !== "string" || id.trim().length === 0 || !Number.isFinite(at)) return;
    if (this.#lastSwitch?.id === id) return;
    this.#lastSwitch = { id, at };
    this.#clearRetryTimer();
    this.#clearHeartbeatTimer();
    if (this.#desired !== null) this.#pump();
  }

  /** 等待写入器静止（无在途写且已对齐 / 无期望 / 失败已进入退避 / 已释放）；从不 reject、不主动重试。 */
  flush(): Promise<void> {
    if (this.#isQuiescent()) return Promise.resolve();
    return new Promise<void>((done) => { this.#idleWaiters.push(done); });
  }

  /** 释放：清全部定时器、期望设为 idle；等在途结束后仅当仍拥有文件（磁盘 epoch 属于自己）时写一次释放文档。 */
  dispose(): Promise<void> {
    if (this.#releasePromise) return this.#releasePromise;
    this.#disposed = true;
    this.#clearRetryTimer();
    this.#clearHeartbeatTimer();
    this.#waitingRetry = false;
    this.#desired = copyState(releaseState());
    this.#releasing = true;
    const release = (async (): Promise<void> => {
      try {
        if (this.#inFlight) {
          await new Promise<void>((done) => { this.#inFlightDoneWaiters.push(done); });
        }
        await this.#writeReleaseOnce();
      } finally {
        this.#releasing = false;
        this.#settleWaitersIfIdle();
      }
    })();
    this.#releasePromise = release;
    return release;
  }

  /** 只读诊断（测试/遥测用）。 */
  get status(): SwitchGuardWriterStatus {
    const desiredKey = this.#desired === null ? null : contentKey(this.#desired, this.#lastSwitch);
    const confirmedKey = this.#confirmed?.key ?? null;
    return {
      desiredKey,
      confirmedKey,
      pending: desiredKey !== null && confirmedKey !== desiredKey,
      inFlight: this.#inFlight,
      waitingRetry: this.#waitingRetry,
      failures: this.#failures,
    };
  }

  #currentKey(): string | null {
    if (this.#desired === null) return null;
    return contentKey(this.#desired, this.#lastSwitch);
  }

  #isQuiescent(): boolean {
    if (this.#inFlight || this.#releasing) return false;
    if (this.#disposed) return true;
    if (this.#desired === null) return true;
    if (this.#confirmed !== null && this.#confirmed.key === this.#currentKey()) return true;
    if (this.#waitingRetry) return true;
    return false;
  }

  #settleWaitersIfIdle(): void {
    if (!this.#isQuiescent()) return;
    if (this.#idleWaiters.length === 0) return;
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const done of waiters) done();
  }

  #notifyInFlightDone(): void {
    if (this.#inFlightDoneWaiters.length === 0) return;
    const waiters = this.#inFlightDoneWaiters;
    this.#inFlightDoneWaiters = [];
    for (const done of waiters) done();
  }

  #pump(): void {
    if (this.#inFlight || this.#disposed) {
      this.#settleWaitersIfIdle();
      return;
    }
    const desired = this.#desired;
    if (desired === null) {
      this.#settleWaitersIfIdle();
      return;
    }
    const now = this.#now();
    const key = contentKey(desired, this.#lastSwitch);
    const heartbeat = needsHeartbeat(desired);
    if (this.#confirmed !== null && this.#confirmed.key === key) {
      if (!heartbeat) {
        this.#clearRetryTimer();
        this.#clearHeartbeatTimer();
        this.#waitingRetry = false;
        this.#settleWaitersIfIdle();
        return;
      }
      const elapsed = now - this.#confirmed.writtenAt;
      // elapsed<0（时钟回拨）按到期处理，不冻结心跳。
      if (elapsed >= 0 && elapsed < this.#throttleMs) {
        this.#clearRetryTimer();
        this.#waitingRetry = false;
        this.#armHeartbeat(this.#throttleMs - elapsed);
        this.#settleWaitersIfIdle();
        return;
      }
    }
    this.#clearRetryTimer();
    this.#clearHeartbeatTimer();
    this.#inFlight = true;
    this.#waitingRetry = false;
    const doc = this.#materialize(desired, this.#now());
    void this.#performAttempt(key, doc);
  }

  async #performAttempt(key: string, doc: SwitchGuardFile): Promise<void> {
    let failed = false;
    try {
      await this.#writeAtomic(doc);
      this.#confirmed = { key, writtenAt: this.#now() };
      this.#noteWriteSuccess();
    } catch (error) {
      failed = true;
      this.#warn(error);
    }
    this.#inFlight = false;
    this.#notifyInFlightDone();
    if (this.#disposed) {
      this.#settleWaitersIfIdle();
      return;
    }
    const desired = this.#desired;
    if (desired === null) {
      this.#settleWaitersIfIdle();
      return;
    }
    if (this.#currentKey() !== key) {
      // 写期间最新期望已变（含回退 P / 事实更新）：只对齐最新，不补写任何过期中间值。
      this.#pump();
      return;
    }
    if (failed) {
      this.#waitingRetry = true;
      if (this.#autoRetry) this.#armRetry(this.#retryBackoffMs(this.#failures));
      this.#settleWaitersIfIdle();
      return;
    }
    if (needsHeartbeat(desired) && this.#throttleMs > 0) this.#armHeartbeat(this.#throttleMs);
    this.#settleWaitersIfIdle();
  }

  #armRetry(ms: number): void {
    this.#clearRetryTimer();
    if (this.#disposed || !this.#autoRetry) return;
    const handle = this.#setTimer(() => {
      this.#retryTimer = null;
      if (this.#disposed) return;
      this.#pump();
    }, Math.max(0, ms));
    this.#retryTimer = handle;
    this.#unref(handle);
  }

  #armHeartbeat(ms: number): void {
    this.#clearHeartbeatTimer();
    if (this.#disposed) return;
    if (!Number.isFinite(ms)) return;
    const handle = this.#setTimer(() => {
      this.#heartbeatTimer = null;
      if (this.#disposed) return;
      this.#pump();
    }, Math.max(0, ms));
    this.#heartbeatTimer = handle;
    this.#unref(handle);
  }

  #clearRetryTimer(): void {
    if (this.#retryTimer === null) return;
    this.#clearTimer(this.#retryTimer);
    this.#retryTimer = null;
  }

  #clearHeartbeatTimer(): void {
    if (this.#heartbeatTimer === null) return;
    this.#clearTimer(this.#heartbeatTimer);
    this.#heartbeatTimer = null;
  }

  #unref(handle: unknown): void {
    if (handle && typeof handle === "object" && "unref" in handle) {
      const unref = (handle as { unref?: unknown }).unref;
      if (typeof unref === "function") unref.call(handle);
    }
  }

  async #writeReleaseOnce(): Promise<void> {
    try {
      if (!this.#ownedOnDisk()) return;
      const state = releaseState();
      const doc = this.#materialize(state, this.#now());
      await this.#writeAtomic(doc);
      this.#confirmed = { key: contentKey(state, this.#lastSwitch), writtenAt: this.#now() };
      this.#noteWriteSuccess();
    } catch (error) {
      this.#warn(error);
    }
  }

  /** 释放写所有权检查：磁盘上已是另一代 epoch 时放弃，绝不覆盖新实例。 */
  #ownedOnDisk(): boolean {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as { epoch?: unknown };
      if (typeof parsed?.epoch === "string" && parsed.epoch !== this.#epoch) return false;
      return true;
    } catch {
      return true;
    }
  }

  #warn(error: unknown): void {
    this.#failures += 1;
    if (this.#failures !== 1 && this.#failures % 10 !== 0) return;
    const raw = error instanceof Error ? error.message : String(error);
    const text = sanitizeLogText(raw, { maxLength: MAX_LOG_MESSAGE_CHARS, truncationMarker: "" });
    this.#log("switch-guard write failed (non-fatal) (x" + this.#failures + "): " + text);
  }

  #noteWriteSuccess(): void {
    if (this.#failures === 0) return;
    this.#log("switch-guard write recovered after " + this.#failures + " consecutive failure(s)");
    this.#failures = 0;
  }

  #materialize(state: SwitchGuardState, updatedAt: number): SwitchGuardFile {
    return {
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
      updatedAt,
      quotaWaiting: state.quotaWaiting,
      ...(this.#lastSwitch ? { lastSwitch: { ...this.#lastSwitch } } : {}),
    };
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
