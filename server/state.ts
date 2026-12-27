import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename as fsRename, stat as fsStat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { renameAtomic } from "./runtime-paths.ts";
import { sanitizeLogText } from "./error-log.ts";
import { gateBlockedTurnId, writeBlockedPromptSpoolRecord, type BlockedPromptSpoolRecord } from "./blocked-prompts.ts";
import {
  LEDGER_TEXT_REF_RE,
  collectCorruptLedgerBackupTextRefs,
  collectGarbageLedgerPayloads,
  ledgerTextRef,
  writeLedgerTextPayload,
} from "./ledger-payloads.ts";

export const QUOTA_NOTICE_TTL_MS = 30 * 60_000;
const MAX_NOTICES = 64;
const MAX_SENT_KEYS = 256;
const MAX_ELECTIONS = 15;
export const MAX_BYTES = 8 * 1024 * 1024;
/** R114 F1: reserve room for small critical ledger mutations (dispatch marks, sentKeys, tx progress). */
export const LEDGER_HEADROOM_BYTES = 256 * 1024;
/** Gate-blocked spool ingestion backpressures at this soft limit so the hard limit always keeps headroom. */
export const PENDING_LEDGER_BUDGET_BYTES = MAX_BYTES - LEDGER_HEADROOM_BYTES;
/** R114 F1: ingestion also caps queued resumes by count so a flood of tiny messages cannot starve the ledger. */
export const PENDING_LEDGER_BUDGET_ENTRIES = 2048;
/** Legacy ledgers persisted above MAX_BYTES by v0.8.5 are read/normalized up to this safety cap; above it they are quarantined, never reset. */
const LEGACY_RECOVERY_MAX_BYTES = 64 * 1024 * 1024;
/** v0.7.3: upper bound of a gate-rejected message text kept in state.json (oversized -> needs-user-check). */
export const GATE_BLOCKED_TEXT_MAX = 262_144;

/** R114 F1: recognizable capacity rejection; raised before mkdir/tmp/write, so memory/disk are untouched. */
export class StateCapacityError extends Error {
  readonly code = "STATE_CAPACITY_EXCEEDED";
  readonly actualBytes: number;
  readonly limitBytes: number;
  constructor(actualBytes: number, limitBytes: number, detail?: string) {
    super(detail ?? `状态账本容量超限（${actualBytes}/${limitBytes} 字节），未写入磁盘。`);
    this.name = "StateCapacityError";
    this.actualBytes = actualBytes;
    this.limitBytes = limitBytes;
  }
}

export function isStateCapacityError(error: unknown): error is StateCapacityError {
  return error instanceof StateCapacityError
    || (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "STATE_CAPACITY_EXCEEDED");
}

/** R114-r2 F1: explicit non-destructive quarantine for a valid-looking legacy file that cannot be normalized inside MAX_BYTES (or is above the safe parse cap). */
export class StateLedgerQuarantinedError extends Error {
  readonly code = "STATE_LEDGER_QUARANTINED";
  readonly originalBytes?: number;
  readonly limitBytes?: number;
  constructor(message: string, options?: { originalBytes?: number; limitBytes?: number }) {
    super(message);
    this.name = "StateLedgerQuarantinedError";
    this.originalBytes = options?.originalBytes;
    this.limitBytes = options?.limitBytes;
  }
}

export function isStateLedgerQuarantinedError(error: unknown): error is StateLedgerQuarantinedError {
  return error instanceof StateLedgerQuarantinedError
    || (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "STATE_LEDGER_QUARANTINED");
}

export const pendingResumeSchema = z.object({
  agentId: z.string().min(1).max(256),
  turnId: z.string().min(1).max(256),
  origin: z.enum(["switch", "quota-error", "quota-notice", "gate-blocked"]),
  switchId: z.string().min(1).max(256).optional(),
  nativeIds: z.array(z.string().min(1).max(256)).max(64),
  failedEmail: z.string().email().optional(),
  modelId: z.string().min(1).max(256).optional(),
  groupId: z.string().min(1).max(160).optional(),
  timelineSeqEnd: z.number().int().nonnegative(),
  lastUserMessageAt: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  confirmed: z.boolean(),
  dispatchState: z.enum(["pending", "prepared", "dispatched", "needs-user-check"]),
  messageId: z.string().min(1).max(128),
  dispatchedAt: z.number().int().nonnegative().optional(),
  lastError: z.string().max(300).optional(),
  /** v0.7.3 gate-blocked: the original rejected message text, redelivered verbatim after settlement. */
  text: z.string().max(GATE_BLOCKED_TEXT_MAX).optional(),
  /**
   * R114-r2: bounded SHA-256 reference to an immutable `ledger-payloads/<ref>.json` holding the
   * verbatim text of an oversized historical entry. Only one of text/textRef is needed; entry
   * semantics stay in the ledger while the large prose lives in the controlled external store.
   */
  textRef: z.string().regex(LEDGER_TEXT_REF_RE).optional(),
  /** v0.7.3 gate-blocked: per-bridge rejection counter — ordering tiebreak within the same millisecond. */
  gateSeq: z.number().int().nonnegative().optional(),
  /**
   * v0.7.3 gate-blocked: clientMessageId/messageId of the rejected turn's own user_message when
   * the timeline still shows it; authoritative same-message redelivery detection (defect B4).
   */
  originalMessageId: z.string().min(1).max(128).optional(),
  /**
   * v0.7.3 gate-blocked: the original payload cannot be redelivered verbatim (empty or over the
   * text limit). Surfaced as needs-user-check; never auto-sent, never reset by retry.
   */
  gateUndeliverable: z.boolean().optional(),
});
export type PendingResume = z.infer<typeof pendingResumeSchema>;

export const transactionSchema = z.object({
  id: z.string().min(1).max(256),
  accountId: z.string().min(1).max(160),
  targetEmail: z.string().min(1).max(254),
  priorEmail: z.string().nullable(),
  originPriorAccountId: z.string().min(1).max(160).optional(),
  originPriorEmail: z.string().nullable().optional(),
  excludedAccountIds: z.array(z.string()).optional(),
  /**
   * v0.7.13: why each excluded account was excluded (reasonCode per account). The
   * fallback election only lets the residual tier-3 pool win when every exclusion
   * is quota-driven; a non-quota switch-failure exclusion must never unlock it.
   */
  exclusionReasons: z.record(z.string(), z.string()).optional(),
  /**
   * v0.7.13: per-session reload-failure history across the targets of this switch
   * chain (bounded). The same session failing with the same reason class under two
   * different accounts identifies a session/runtime problem, not an account problem.
   */
  sessionFailureLedger: z.record(z.string(), z.array(z.object({
    target: z.string().min(1).max(254),
    reason: z.string().min(1).max(64),
  })).max(16)).optional(),
  attemptCount: z.number().int().nonnegative().optional(),
  reloadFailureRounds: z.number().int().nonnegative().optional(),
  partialRecoveryRounds: z.number().int().min(0).optional(),
  auto: z.boolean(),
  allowInterrupt: z.boolean(),
  softSwitch: z.boolean().optional(),
  phase: z.enum(["draining", "switching", "reloading", "resuming", "recovery", "canceled", "ready"]),
  detail: z.string(),
  ids: z.array(z.string()),
  interruptedIds: z.array(z.string()),
  requiredGroups: z.array(z.string()).optional(),
  originalNativeIds: z.record(z.string(), z.array(z.string())),
  outcomes: z.record(z.string(), z.object({
    email: z.string().nullable(),
    verified: z.boolean(),
    skipped: z.boolean().optional(),
    reason: z.string().optional(),
  })),
  retryable: z.boolean().optional(),
  startedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().optional(),
});
export type SwitchTransaction = z.infer<typeof transactionSchema>;

export const electionAuditSchema = z.object({
  at: z.number().int().nonnegative(),
  currentAccountId: z.string(),
  pressure: z.enum(["ok", "low", "exhausted"]),
  action: z.enum(["keep", "switch", "wait"]),
  targetAccountId: z.string().optional(),
  requiredGroups: z.array(z.string()).optional(),
  triggerSource: z.enum(["quota-zero", "quota-error", "quota-notice", "target-fallback", "idle-low", "cold-idle-reclaim"]).optional(),
  currentAccountQuota: z.array(z.object({
    groupId: z.string(),
    w5hRemaining: z.number().nullable(),
    weeklyRemaining: z.number().nullable(),
    w5hResetAt: z.number().nullable().optional(),
    weeklyResetAt: z.number().nullable().optional(),
  })).optional(),
  excludedAccountIds: z.array(z.string()).optional(),
  reasonCode: z.string(),
  reasonText: z.string(),
  candidates: z.array(z.object({
    accountId: z.string(),
    source: z.enum(["live", "cache", "skipped"]),
    eligible: z.boolean(),
    reason: z.string(),
    shortResetAt: z.number().optional(),
    weeklyResetAt: z.number().optional(),
    shortRemaining: z.number().optional(),
    weeklyRemaining: z.number().optional(),
  })),
});
export type ElectionAuditEntry = z.infer<typeof electionAuditSchema>;

export const pluginStateSchema = z.object({
  version: z.literal(2),
  autoSwitchEnabled: z.boolean(),
  /**
   * R198 v5：冷缓存空闲归位开关（默认开启）。仅真实 AG 回合结束/用户手动切号重置空闲计时。
   */
  coldIdleReclaimEnabled: z.boolean().default(true),
  /** R198 v5：按 (subscriptionTier, groupId) 持久化的 k_g 滚动 5 样本窗口与当前中位数（钳位 [4,25]）。 */
  kCalibration: z.record(z.string(), z.object({
    samples: z.array(z.number()).max(5),
    k: z.number(),
  })).default({}),
  /** R198 v5：上次真实 AG 对话回合结束时间（unix ms；从未观察为 null）。后台额度轮询绝不更新。 */
  lastRealAgTurnEndAt: z.number().nonnegative().nullable().default(null),
  /** R198 v5：上次用户手动切号时间（unix ms；从未手动切号为 null）。 */
  lastManualSwitchAt: z.number().nonnegative().nullable().default(null),
  /** R198 v5：非额度连续故障指数退避 5m→15m→45m。 */
  failureBackoff: z.record(z.string(), z.object({
    streak: z.number().int().positive(),
    until: z.number().nonnegative(),
  })).default({}),
  /**
   * v0.7.4 方案 A：生成重试耗尽自动续跑配置。默认开启；maxPerTurn 为单外层回合上限，
   * breakerMax 为每会话 10 分钟滑动窗口熔断阈值。旧 state 缺省该字段时按默认值解析。
   */
  autoContinue: z.object({
    enabled: z.boolean(),
    maxPerTurn: z.number().int().min(0).max(10),
    breakerMax: z.number().int().min(1).max(100),
  }).default({ enabled: true, maxPerTurn: 3, breakerMax: 6 }),
  cooldown: z.object({
    until: z.number().nonnegative(),
    departedAccountIds: z.array(z.string()),
    lastAutoSwitchAt: z.number().nonnegative().optional(),
  }),
  lastUsedAt: z.record(z.string(), z.number().nonnegative()),
  pendingResumes: z.array(pendingResumeSchema),
  sentKeys: z.array(z.string()),
  transaction: transactionSchema.nullable(),
  recentElections: z.array(electionAuditSchema),
});
export type PluginState = z.infer<typeof pluginStateSchema>;

export function emptyState(): PluginState {
  return {
    version: 2,
    autoSwitchEnabled: false,
    coldIdleReclaimEnabled: true,
    kCalibration: {},
    lastRealAgTurnEndAt: null,
    lastManualSwitchAt: null,
    failureBackoff: {},
    autoContinue: { enabled: true, maxPerTurn: 3, breakerMax: 6 },
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    pendingResumes: [],
    sentKeys: [],
    transaction: null,
    recentElections: [],
  };
}

export function resumeDedupKey(agentId: string, turnId: string): string {
  return createHash("sha256").update("paseo.agy.v2.resume\0").update(JSON.stringify([agentId, turnId])).digest("hex");
}

export function deterministicResumeMessageId(agentId: string, turnId: string): string {
  const digest = createHash("sha256").update("paseo.antigravity.continuation\0").update(JSON.stringify([agentId, turnId])).digest();
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString("hex", 0, 16);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function pruneState(state: PluginState, now: number): { state: PluginState; changed: boolean } {
  let changed = false;
  const kept: PendingResume[] = [];
  let unconfirmedNoticeCount = 0;

  // Keep latest valid resumes, immediately dropping expired unconfirmed quota-notices (> 30m).
  for (let i = state.pendingResumes.length - 1; i >= 0; i--) {
    const item = state.pendingResumes[i]!;
    if (item.origin === "quota-notice" && !item.confirmed) {
      if (now < item.createdAt || now - item.createdAt > QUOTA_NOTICE_TTL_MS || unconfirmedNoticeCount >= MAX_NOTICES) {
        changed = true;
        continue;
      }
      unconfirmedNoticeCount++;
    }
    kept.push(item);
  }
  kept.reverse();

  const sentKeys = state.sentKeys.length > MAX_SENT_KEYS
    ? (changed = true, state.sentKeys.slice(-MAX_SENT_KEYS))
    : state.sentKeys;
  const recentElections = state.recentElections.length > MAX_ELECTIONS
    ? (changed = true, state.recentElections.slice(-MAX_ELECTIONS))
    : state.recentElections;
  const departed = state.cooldown.until <= now && state.cooldown.departedAccountIds.length > 0
    ? (changed = true, [])
    : state.cooldown.departedAccountIds;

  return {
    changed,
    state: changed
      ? {
          ...state,
          pendingResumes: kept,
          sentKeys,
          recentElections,
          cooldown: { ...state.cooldown, departedAccountIds: departed },
        }
      : state,
  };
}

export type TxSource = SwitchTransaction["phase"] | "none";

export interface TxCommitRequest<T = void> {
  /** 既有事务写：当前账本事务 id；Begin 型新事务写 null（仅按 from 校验，由 apply 写入新事务）。 */
  id: string | null;
  /** 允许的当前源状态："none" = draft.transaction === null；其余为现有 phase。 */
  from: readonly TxSource[];
  /** 在 StateStore 串行区内、最新账本克隆上执行；重试会重复调用，必须基于 current/draft 重新计算且幂等。 */
  apply(draft: PluginState, current: SwitchTransaction | null): T;
}

export type TxCommitResult<T = void> =
  | { ok: true; tx: SwitchTransaction | null; value: T }
  | { ok: false; reason: "conflict" | "unavailable" | "quarantined" | "io" | "capacity" | "program-error"; error?: unknown };

export interface StateLoadNotice {
  kind: "corrupt-reset" | "unavailable-degraded" | "capacity-quarantine";
  message: string;
  backupPath?: string;
  /** R114-r2 capacity-quarantine diagnostics (never include ledger prose). */
  originalBytes?: number;
  limitBytes?: number;
  remainingBytes?: number;
}

export interface StateStoreOptions {
  now?: () => number;
  log?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** 暂不可读累计等待上限，默认 30_000 ms；到达后开闸降级并后台继续重读。 */
  maxUnavailableWaitMs?: number;
  autoReload?: boolean;
  platform?: NodeJS.Platform;
  /** 仅测试/受控环境注入；生产使用 Node fs。 */
  fs?: {
    readText?: (path: string) => Promise<string>;
    stat?: (path: string) => Promise<{ isFile(): boolean; size: number }>;
    rename?: (from: string, to: string) => Promise<void>;
  };
}

type LedgerRead =
  | { kind: "ok"; state: PluginState; oversized?: boolean }
  | { kind: "missing" }
  | { kind: "corrupt"; reason: string }
  | { kind: "quarantined"; reason: "irreducible" | "over-parse-limit"; originalBytes: number; remainingBytes?: number }
  | { kind: "unavailable"; error: unknown };

const DEFAULT_MAX_UNAVAILABLE_WAIT_MS = 30_000;
const READ_RETRY_BASE_MS = 250;
const READ_RETRY_CAP_MS = 5_000;
const defaultSleep = (ms: number): Promise<void> => delay(ms);
const defaultSetTimer = (callback: () => void, ms: number): unknown => setTimeout(callback, ms);
const defaultClearTimer = (handle: unknown): void => { clearTimeout(handle as ReturnType<typeof setTimeout>); };
const defaultLog = (message: string): void => { console.warn("[antigravity-accounts] " + sanitizeLogText(message, { maxLength: 300, truncationMarker: "" })); };
const errorCode = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : "UNKNOWN";
};

/**
 * Single atomic, crash-safe JSON state store replaced the 5 fragmented v1 journal files.
 * 229-3：唯一事务提交入口 + U3 启动账本策略（缺失→无事务；损坏→备份后重置；暂不可读→30s 退避后降级并后台重读）。
 */
export class StateStore {
  readonly filePath: string;
  readonly #legacyDir: string;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #setTimer: (callback: () => void, ms: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #maxUnavailableWaitMs: number;
  readonly #autoReload: boolean;
  readonly #platform?: NodeJS.Platform;
  readonly #readText: (path: string) => Promise<string>;
  readonly #stat: (path: string) => Promise<{ isFile(): boolean; size: number }>;
  readonly #rename: (from: string, to: string) => Promise<void>;

  #state: PluginState = emptyState();
  #loaded = false;
  #available = false;
  #loadAttempted = false;
  #disposed = false;
  #degraded = false;
  #quarantined = false;
  #loadNotice: StateLoadNotice | null = null;
  #recoveryHandler: ((state: PluginState) => void) | null = null;
  #reloadTimer: unknown = null;
  #reloadFailures = 0;
  /** 修复引入-1：初始读取退避睡眠的可唤醒钩子；dispose 立即唤醒旧代 load，不再挂起到剩余等待。 */
  #sleepWake: (() => void) | null = null;
  #pendingResetBackup: string | null = null;
  #lane: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string, options: StateStoreOptions = {}) {
    this.#legacyDir = resolve(dataDir);
    this.filePath = resolve(dataDir, "state.json");
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? defaultLog;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#setTimer = options.setTimer ?? defaultSetTimer;
    this.#clearTimer = options.clearTimer ?? defaultClearTimer;
    this.#maxUnavailableWaitMs = Math.max(0, options.maxUnavailableWaitMs ?? DEFAULT_MAX_UNAVAILABLE_WAIT_MS);
    this.#autoReload = options.autoReload ?? true;
    this.#platform = options.platform;
    this.#readText = options.fs?.readText ?? ((path) => readFile(path, "utf8"));
    this.#stat = options.fs?.stat ?? ((path) => fsStat(path));
    this.#rename = options.fs?.rename ?? fsRename;
  }

  get current(): PluginState {
    return this.#state;
  }

  get isAvailable(): boolean {
    return this.#loaded && this.#available;
  }

  get loadNotice(): StateLoadNotice | null {
    return this.#loadNotice;
  }

  /** R114-r2: true while the on-disk legacy ledger is intentionally left untouched in non-destructive capacity quarantine. */
  get isQuarantined(): boolean {
    return this.#quarantined;
  }

  /** 账本在降级开闸期间后台重读成功时回调（参数为刚加载并提交后的内存状态）。 */
  setRecoveryHandler(handler: (state: PluginState) => void): void {
    this.#recoveryHandler = handler;
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearReloadTimer();
    this.#recoveryHandler = null;
    const wake = this.#sleepWake;
    this.#sleepWake = null;
    wake?.();
  }

  async load(): Promise<PluginState> {
    return this.#serialize(async () => {
      if (this.#disposed) return this.#state;
      if (this.#loaded && this.#available) return this.#state;
      if (this.#degraded || this.#quarantined) return this.#state;
      this.#loadAttempted = true;
      await this.#loadWithRetryInLane();
      return this.#state;
    });
  }

  /**
   * R114 F1: optional `maxBytes` only lowers the hard writer ceiling for one update (e.g. spool
   * ingestion reserves critical-mutation headroom). The capacity check happens before any disk
   * write and before `#state` is replaced; rejection leaves both untouched.
   */
  async update<T>(
    mutator: (draft: PluginState) => { next: PluginState; result: T } | void,
    options?: { maxBytes?: number; maxPendingResumes?: number },
  ): Promise<T | undefined> {
    if (!this.#loadAttempted) await this.load();
    return this.#serialize(async () => {
      if (this.#disposed || !this.#loaded || !this.#available) {
        if (this.#loadNotice?.kind === "capacity-quarantine") {
          throw new StateLedgerQuarantinedError(this.#loadNotice.message, {
            originalBytes: this.#loadNotice.originalBytes,
            limitBytes: this.#loadNotice.limitBytes,
          });
        }
        throw Object.assign(new Error("状态账本暂时无法读取，请稍后重试。"), { code: "STATE_UNAVAILABLE" });
      }
      const cloned = structuredClone(this.#state);
      const outcome = mutator(cloned);
      const candidate = outcome ? outcome.next : cloned;
      const { state } = pruneState(pluginStateSchema.parse(candidate), this.#now());
      if (options?.maxPendingResumes !== undefined && state.pendingResumes.length > Math.max(0, Math.floor(options.maxPendingResumes))) {
        // Count budget is checked inside the serialized lane, before any write or memory replacement.
        throw new StateCapacityError(
          Buffer.byteLength(JSON.stringify(state), "utf8"),
          MAX_BYTES,
          `状态账本待补发条目容量超限（${state.pendingResumes.length}/${Math.floor(options.maxPendingResumes)} 条），未写入磁盘。`,
        );
      }
      if (JSON.stringify(state) !== JSON.stringify(this.#state)) {
        await this.#writeAtomic(state, options?.maxBytes);
        this.#state = state;
      }
      return outcome ? outcome.result : undefined;
    });
  }

  /**
   * 229-3 单一事务提交入口：在 #serialize 串行区内对最新账本校验 id + 源相位，仅文件 IO 错误返回 "io"。
   * apply 抛错/最终 schema 校验失败 → program-error（不写盘、不重试）；状态从不先于磁盘替换内存。
   */
  async commitTransaction<T>(req: TxCommitRequest<T>): Promise<TxCommitResult<T>> {
    if (!this.#loadAttempted) await this.load();
    return this.#serialize(async (): Promise<TxCommitResult<T>> => {
      if (this.#disposed || !this.#loaded || !this.#available) {
        if (this.#loadNotice?.kind === "capacity-quarantine") {
          return {
            ok: false,
            reason: "quarantined",
            error: new StateLedgerQuarantinedError(this.#loadNotice.message, {
              originalBytes: this.#loadNotice.originalBytes,
              limitBytes: this.#loadNotice.limitBytes,
            }),
          };
        }
        return { ok: false, reason: "unavailable" };
      }
      const cloned = structuredClone(this.#state);
      const current = cloned.transaction ?? null;
      if (req.id !== null && current?.id !== req.id) return { ok: false, reason: "conflict" };
      const source: TxSource = current ? current.phase : "none";
      if (!req.from.includes(source)) return { ok: false, reason: "conflict" };
      let value: T;
      let nextState: PluginState;
      try {
        value = req.apply(cloned, current);
        nextState = pruneState(pluginStateSchema.parse(cloned), this.#now()).state;
      } catch (error) {
        return { ok: false, reason: "program-error", error };
      }
      try {
        if (JSON.stringify(nextState) !== JSON.stringify(this.#state)) {
          await this.#writeAtomic(nextState);
          this.#state = nextState;
        }
      } catch (error) {
        if (isStateCapacityError(error)) return { ok: false, reason: "capacity", error };
        return { ok: false, reason: "io", error };
      }
      return { ok: true, tx: this.#state.transaction, value };
    });
  }

  /** 降级开闸后的后台重读入口（生产由 250→5s 定时器调用；测试可直接确定性地触发一次）。 */
  async retryLoadNow(): Promise<void> {
    return this.#serialize(async () => {
      if (this.#disposed || (this.#loaded && this.#available)) return;
      await this.#attemptReloadInLane();
    });
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#lane.then(work);
    this.#lane = next.then(() => undefined, () => undefined);
    return next;
  }

  #disposedReadError(): { error: unknown } {
    return { error: Object.assign(new Error("STATE_DISPOSED"), { code: "STATE_DISPOSED" }) };
  }

  #sleepReadRetry(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (this.#sleepWake === wake) this.#sleepWake = null;
        resolve();
      };
      const wake = (): void => finish();
      this.#sleepWake = wake;
      void this.#sleep(Math.max(0, ms)).then(finish, finish);
    });
  }

  async #loadWithRetryInLane(): Promise<void> {
    let firstFailureAt: number | null = null;
    let waitedTotal = 0;
    let attempts = 0;
    for (;;) {
      const result = await this.#tryLoadVariant();
      if (result === "loaded" || result === "quarantined") {
        this.#clearReloadTimer();
        this.#degraded = false;
        return;
      }
      if (this.#disposed) return;
      const now = this.#now();
      if (firstFailureAt === null) firstFailureAt = now;
      const elapsed = Math.max(now - firstFailureAt, waitedTotal);
      if (elapsed >= this.#maxUnavailableWaitMs) {
        this.#enterDegraded(result.error);
        return;
      }
      attempts += 1;
      let waitMs = Math.min(READ_RETRY_CAP_MS, READ_RETRY_BASE_MS * 2 ** (attempts - 1));
      const remaining = this.#maxUnavailableWaitMs - elapsed;
      if (waitMs > remaining) waitMs = remaining;
      await this.#sleepReadRetry(waitMs);
      waitedTotal += waitMs;
      if (this.#disposed) return;
    }
  }

  async #attemptReloadInLane(): Promise<void> {
    const wasDegraded = this.#degraded;
    const wasQuarantined = this.#quarantined;
    const result = await this.#tryLoadVariant();
    if (this.#disposed) return;
    if (result === "loaded") {
      this.#clearReloadTimer();
      this.#reloadFailures = 0;
      const recovered = wasDegraded || this.#degraded || wasQuarantined;
      this.#degraded = false;
      if (recovered) {
        if (this.#loadNotice?.kind === "unavailable-degraded" || this.#loadNotice?.kind === "capacity-quarantine") this.#loadNotice = null;
        try { this.#recoveryHandler?.(this.#state); } catch { /* handler must not break store */ }
      }
      return;
    }
    if (result === "quarantined") return;
    if (this.#disposed) return;
    this.#scheduleBackgroundReload();
  }

  async #tryLoadVariant(): Promise<"loaded" | "quarantined" | { error: unknown }> {
    if (this.#disposed) return this.#disposedReadError();
    const read = await this.#classifyLedger();
    if (this.#disposed) return this.#disposedReadError();
    if (read.kind === "ok") {
      let loaded = read.state;
      let migrated = false;
      if (read.oversized) {
        try {
          const recovered = await this.#recoverOversizedLedger(loaded);
          if (!recovered.ok) {
            return this.#enterQuarantine("irreducible", recovered.originalBytes, recovered.remainingBytes);
          }
          loaded = recovered.state;
          migrated = recovered.migrated;
        } catch (error) {
          this.#emitLog("历史超限状态账本迁移失败，保留原文件并重试: " + errorCode(error));
          return { error };
        }
      }
      const { state, changed } = pruneState(loaded, this.#now());
      this.#state = state;
      this.#loaded = true;
      this.#available = true;
      this.#loadNotice = null;
      this.#degraded = false;
      this.#quarantined = false;
      this.#pendingResetBackup = null;
      if (changed || migrated) {
        try { await this.#writeAtomic(state); } catch (error) { this.#emitLog("状态账本规范化回写失败（已按内存已读内容运行）: " + errorCode(error)); }
      }
      return "loaded";
    }
    if (read.kind === "missing") return await this.#handleMissing();
    if (read.kind === "corrupt") return await this.#handleCorrupt(read.reason);
    if (read.kind === "quarantined") return this.#enterQuarantine(read.reason, read.originalBytes, read.remainingBytes);
    return { error: read.error };
  }

  async #classifyLedger(): Promise<LedgerRead> {
    let info: { isFile(): boolean; size: number };
    try {
      info = await this.#stat(this.filePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { kind: "missing" };
      return { kind: "unavailable", error };
    }
    if (!info.isFile()) return { kind: "corrupt", reason: "size-or-nonfile" };
    if (info.size > LEGACY_RECOVERY_MAX_BYTES) {
      // R114-r2: an old writer could persist a valid ledger beyond the safe parse budget. Never
      // rename/reset it as corrupt; keep the file untouched and surface a non-destructive quarantine.
      return { kind: "quarantined", reason: "over-parse-limit", originalBytes: info.size };
    }
    let text: string;
    try {
      text = await this.#readText(this.filePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { kind: "missing" };
      return { kind: "unavailable", error };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: "corrupt", reason: "json-parse" };
    }
    try {
      return { kind: "ok", state: pluginStateSchema.parse(parsed), ...(info.size > MAX_BYTES ? { oversized: true } : {}) };
    } catch {
      return { kind: "corrupt", reason: "schema-validation" };
    }
  }

  async #handleMissing(): Promise<"loaded" | { error: unknown }> {
    if (this.#disposed) return this.#disposedReadError();
    if (this.#pendingResetBackup) {
      const fresh = emptyState();
      try {
        if (this.#disposed) return this.#disposedReadError();
        await this.#writeAtomic(fresh);
      } catch (error) {
        this.#emitLog("损坏账本已备份但重置写入失败，将继续重试: " + errorCode(error));
        return { error };
      }
      const backupPath = this.#pendingResetBackup;
      this.#pendingResetBackup = null;
      this.#state = fresh;
      this.#loaded = true;
      this.#available = true;
      this.#degraded = false;
      this.#quarantined = false;
      this.#loadNotice = {
        kind: "corrupt-reset",
        message: `状态账本损坏，已备份为 ${basename(backupPath)} 并重置为无事务账本。`,
        backupPath,
      };
      this.#emitLog(this.#loadNotice.message);
      return "loaded";
    }
    const legacy = await this.#migrateLegacyFiles();
    if (this.#disposed) return this.#disposedReadError();
    const { state } = pruneState(legacy, this.#now());
    this.#state = state;
    this.#loaded = true;
    this.#available = true;
    this.#degraded = false;
    this.#quarantined = false;
    this.#loadNotice = null;
    try {
      await this.#writeAtomic(state);
    } catch (error) {
      this.#emitLog("初始化状态账本写入失败，已按无事务继续运行并将重试: " + errorCode(error));
    }
    return "loaded";
  }

  async #handleCorrupt(reason: string): Promise<"loaded" | { error: unknown }> {
    if (this.#disposed) return this.#disposedReadError();
    const stamp = new Date(this.#now()).toISOString().replace(/[-:.]/g, "");
    const backupPath = resolve(dirname(this.filePath), `state.json.corrupt-${stamp}-${randomBytes(4).toString("hex")}`);
    try {
      await renameAtomic(this.filePath, backupPath, { renameFn: this.#rename, sleepFn: this.#sleep, ...(this.#platform ? { platform: this.#platform } : {}) });
    } catch (error) {
      this.#emitLog(`状态账本损坏（${reason}）但备份失败，保留原文件并按暂不可读重试: ` + errorCode(error));
      return { error };
    }
    try {
      if (this.#disposed) return this.#disposedReadError();
      await this.#stat(backupPath);
    } catch (error) {
      this.#emitLog("状态账本备份确认失败，将继续重试: " + errorCode(error));
      return { error };
    }
    this.#pendingResetBackup = backupPath;
    const fresh = emptyState();
    try {
      if (this.#disposed) return this.#disposedReadError();
      await this.#writeAtomic(fresh);
    } catch (error) {
      this.#emitLog("损坏账本已备份但重置写入失败，将继续重试: " + errorCode(error));
      return { error };
    }
    this.#pendingResetBackup = null;
    this.#state = fresh;
    this.#loaded = true;
    this.#available = true;
    this.#degraded = false;
    this.#quarantined = false;
    this.#loadNotice = {
      kind: "corrupt-reset",
      message: `状态账本损坏（${reason}），已备份为 ${basename(backupPath)} 并重置为无事务账本。`,
      backupPath,
    };
    this.#emitLog(this.#loadNotice.message);
    return "loaded";
  }

  #enterDegraded(error: unknown): void {
    this.#loaded = false;
    this.#available = false;
    this.#state = emptyState();
    this.#degraded = true;
    this.#quarantined = false;
    this.#loadNotice = {
      kind: "unavailable-degraded",
      message: "状态账本暂时无法读取，已先恢复消息发送并继续重试。",
    };
    this.#emitLog(`状态账本暂不可读（${errorCode(error)}），累计重试达到上限，已先恢复消息发送并继续后台重试。`);
    this.#scheduleBackgroundReload();
  }

  /**
   * R114-r2 F1: explicit, visible, non-destructive capacity quarantine. The original state.json
   * (valid legacy JSON that cannot be normalized <= MAX_BYTES, or a file above the 64 MiB safe
   * parse cap) is left exactly where it is; nothing is renamed, reset or overwritten. Writes are
   * rejected with STATE_LEDGER_QUARANTINED while `isAvailable` stays false and the UI shows the
   * loadNotice warning until the operator manually repairs/exports the ledger and retries.
   */
  #enterQuarantine(reason: "irreducible" | "over-parse-limit", originalBytes: number, remainingBytes?: number): "quarantined" {
    this.#loaded = false;
    this.#available = false;
    this.#degraded = false;
    this.#quarantined = true;
    this.#state = emptyState();
    this.#pendingResetBackup = null;
    this.#clearReloadTimer();
    const limitBytes = reason === "over-parse-limit" ? LEGACY_RECOVERY_MAX_BYTES : MAX_BYTES;
    const message = reason === "over-parse-limit"
      ? `状态账本文件体积 ${originalBytes} 字节，超过 ${limitBytes} 字节安全解析上限；原文件已完整保留，不会自动重置或覆盖，请人工备份/导出并修复账本后重试。`
      : `状态账本无法无损外置到 ${limitBytes} 字节安全上限以内（剩余 ${remainingBytes ?? originalBytes} 字节）；原文件已完整保留，不会自动重置或覆盖，请人工备份/导出并修复账本后重试。`;
    this.#loadNotice = {
      kind: "capacity-quarantine",
      message,
      originalBytes,
      limitBytes,
      ...(remainingBytes !== undefined ? { remainingBytes } : {}),
    };
    this.#emitLog(message);
    return "quarantined";
  }

  #scheduleBackgroundReload(): void {
    if (this.#disposed || !this.#autoReload) return;
    this.#clearReloadTimer();
    const delayMs = Math.min(READ_RETRY_CAP_MS, READ_RETRY_BASE_MS * 2 ** Math.min(this.#reloadFailures, 5));
    this.#reloadFailures += 1;
    const handle = this.#setTimer(() => {
      this.#reloadTimer = null;
      if (this.#disposed) return;
      void this.retryLoadNow().catch(() => undefined);
    }, delayMs);
    this.#reloadTimer = handle;
    if (handle && typeof handle === "object" && "unref" in handle) {
      const unref = (handle as { unref?: unknown }).unref;
      if (typeof unref === "function") unref.call(handle);
    }
  }

  #clearReloadTimer(): void {
    if (this.#reloadTimer === null) return;
    this.#clearTimer(this.#reloadTimer);
    this.#reloadTimer = null;
  }

  #emitLog(message: string): void {
    try { this.#log(sanitizeLogText(message, { maxLength: 300, truncationMarker: "" })); } catch { /* logging must not break load */ }
  }

  async #migrateLegacyFiles(): Promise<PluginState> {
    const base = emptyState();
    try {
      const policy = JSON.parse(await readFile(resolve(this.#legacyDir, "quota-policy.json"), "utf8")) as { enabled?: unknown };
      if (typeof policy?.enabled === "boolean") base.autoSwitchEnabled = policy.enabled;
    } catch {
      // No legacy policy.
    }
    try {
      const legacyCont = JSON.parse(await readFile(resolve(this.#legacyDir, "continuations.json"), "utf8")) as {
        receipts?: Array<Record<string, unknown>>;
      };
      if (Array.isArray(legacyCont?.receipts)) {
        for (const r of legacyCont.receipts) {
          if (r?.state === "pending" && typeof r.agentId === "string" && typeof r.turnId === "string" && Array.isArray(r.nativeIds)) {
            base.pendingResumes.push({
              agentId: r.agentId,
              turnId: r.turnId,
              origin: r.origin === "quota" ? "quota-error" : "switch",
              switchId: typeof r.switchId === "string" ? r.switchId : undefined,
              nativeIds: r.nativeIds.filter((s): s is string => typeof s === "string"),
              failedEmail: typeof r.failedEmail === "string" ? r.failedEmail : undefined,
              modelId: typeof r.modelId === "string" ? r.modelId : undefined,
              timelineSeqEnd: 0,
              lastUserMessageAt: typeof r.lastUserMessageAt === "string" ? r.lastUserMessageAt : undefined,
              createdAt: typeof r.createdAt === "number" ? r.createdAt : this.#now(),
              confirmed: true,
              dispatchState: "pending",
              messageId: deterministicResumeMessageId(r.agentId, r.turnId),
            });
          }
        }
      }
    } catch {
      // Ignore unparseable legacy continuations.
    }
    return base;
  }

  /**
   * R114-r2 F1 legacy recovery (extends R114): v0.8.5 writers could persist a schema-valid JSON
   * above MAX_BYTES. Two lossless, crash-idempotent moves run purely in memory first:
   *   1. spill the newest auto-deliverable pending gate-blocked tail back into the original
   *      controlled durable spool (re-ingested/delivered in order once space is available);
   *   2. externalize the verbatim `text` of every remaining oversized pendingResume — including
   *      gateUndeliverable / needs-user-check / prepared / dispatched / other origins — into the
   *      content-addressed `ledger-payloads` store behind a bounded `textRef`, while every
   *      semantic field (reason, dispatchState, gateUndeliverable, ids, timestamps) stays in the
   *      ledger and manual-confirmation behaviour is unchanged.
   * Only if the ledger still exceeds MAX_BYTES after exhausting both moves (irreducible non-text
   * bulk) does recovery fail non-destructively; nothing is written in that case and the caller
   * enters capacity quarantine with the original file intact. Side effects (spool/payload files)
   * happen only after the normalized candidate is proven to fit MAX_BYTES.
   */
  async #recoverOversizedLedger(state: PluginState): Promise<
    | { ok: true; state: PluginState; migrated: boolean; spilled: number; externalized: number }
    | { ok: false; originalBytes: number; remainingBytes: number }
  > {
    const originalBytes = Buffer.byteLength(JSON.stringify(state), "utf8");
    // On-disk formatting/whitespace may be what pushed stat.size over the cap; a minified rewrite
    // inside the invariant is then already the complete lossless recovery.
    if (originalBytes <= MAX_BYTES) return { ok: true, state, migrated: true, spilled: 0, externalized: 0 };
    const working: PluginState = { ...state, pendingResumes: [...state.pendingResumes] };
    const spilled: PendingResume[] = [];
    let bytes = originalBytes;

    // Phase 1: auto-deliverable pending gate-blocked tail -> original durable spool.
    for (let i = working.pendingResumes.length - 1; i >= 0 && bytes > PENDING_LEDGER_BUDGET_BYTES; i -= 1) {
      const entry = working.pendingResumes[i]!;
      if (entry.origin !== "gate-blocked" || entry.dispatchState !== "pending" || entry.gateUndeliverable) continue;
      if (!entry.text || !entry.turnId.startsWith("gate:")) continue;
      const blockedId = entry.turnId.slice("gate:".length);
      if (blockedId.length === 0 || blockedId.length > 128) continue;
      const candidate = working.pendingResumes.slice();
      candidate.splice(i, 1);
      const nextBytes = Buffer.byteLength(JSON.stringify({ ...working, pendingResumes: candidate }), "utf8");
      if (nextBytes >= bytes) continue;
      working.pendingResumes = candidate;
      bytes = nextBytes;
      spilled.unshift(entry);
    }

    // Phase 2: externalize verbatim text of any remaining entry (largest first) behind textRef.
    const externalized: Array<{ text: string; ref: string }> = [];
    if (bytes > PENDING_LEDGER_BUDGET_BYTES) {
      const candidates = working.pendingResumes
        .map((entry, index) => ({ entry, index, textBytes: entry.text ? Buffer.byteLength(entry.text, "utf8") : 0 }))
        .filter((candidate) => candidate.textBytes > 0 && candidate.entry.textRef === undefined)
        .sort((a, b) => b.textBytes - a.textBytes || a.index - b.index);
      for (const { index } of candidates) {
        if (bytes <= PENDING_LEDGER_BUDGET_BYTES) break;
        const current = working.pendingResumes[index]!;
        const text = current.text!;
        const ref = ledgerTextRef(text);
        const { text: _externalizedText, ...metadata } = current;
        working.pendingResumes[index] = { ...metadata, textRef: ref };
        externalized.push({ text, ref });
        bytes = Buffer.byteLength(JSON.stringify(working), "utf8");
      }
    }

    if (bytes > MAX_BYTES) {
      return { ok: false, originalBytes, remainingBytes: bytes };
    }

    const dataDir = dirname(this.filePath);
    for (const entry of spilled) {
      const blockedId = entry.turnId.slice("gate:".length);
      const record: BlockedPromptSpoolRecord = {
        version: 1,
        blockedId,
        agentId: entry.agentId,
        sessionId: entry.nativeIds[0] ?? null,
        method: "session/prompt",
        at: entry.createdAt,
        seq: entry.gateSeq ?? 0,
        text: entry.text ?? "",
      };
      await writeBlockedPromptSpoolRecord(dataDir, record);
    }
    const writtenRefs = new Set<string>();
    for (const { text, ref } of externalized) {
      if (writtenRefs.has(ref)) continue;
      const actualRef = await writeLedgerTextPayload(dataDir, text);
      if (actualRef !== ref) throw new Error("ledger payload reference mismatch");
      writtenRefs.add(ref);
    }
    this.#emitLog(
      `检测到历史超限状态账本（${originalBytes} 字节），已迁回持久 spool ${spilled.length} 条、`
      + `外置正文 ${writtenRefs.size} 份（${externalized.length} 条引用），账本已无损压缩至 ${bytes} 字节。`,
    );
    return { ok: true, state: working, migrated: true, spilled: spilled.length, externalized: externalized.length };
  }

  async #writeAtomic(data: PluginState, maxBytes: number = MAX_BYTES): Promise<void> {
    const validated = pluginStateSchema.parse(data);
    const serialized = JSON.stringify(validated);
    const actualBytes = Buffer.byteLength(serialized, "utf8");
    const requestedLimit = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : MAX_BYTES;
    const limitBytes = Math.max(0, Math.min(requestedLimit, MAX_BYTES));
    if (actualBytes > limitBytes) throw new StateCapacityError(actualBytes, limitBytes);
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(tmp, serialized, { mode: 0o600, flag: "wx", flush: true });
      await renameAtomic(tmp, this.filePath, { renameFn: this.#rename, sleepFn: this.#sleep, ...(this.#platform ? { platform: this.#platform } : {}) });
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
    // R114-r3 Z1 + R136 AG-1: the new ledger is now durably on disk — best-effort reclaim
    // unreferenced external payloads and expired tmp fragments against the COMPLETE protection set:
    // active ledger refs UNION every legal textRef still present in surviving `.corrupt-*` backups
    // next to state.json. During corrupt-reset the freshly renamed backup still holds the old
    // ledger's textRefs, so its externalized prose survives GC; after the backup is removed those
    // refs drop out of the set and a later commit reclaims the now-orphaned payloads naturally.
    // If any backup cannot be inspected we fail closed and skip payload collection this round.
    // GC never throws and a deletion failure never affects the commit.
    const dataDir = dirname(this.filePath);
    const protectedRefs = new Set<string>();
    for (const resume of validated.pendingResumes) {
      if (typeof resume.textRef === "string") protectedRefs.add(resume.textRef);
    }
    try {
      const backups = await collectCorruptLedgerBackupTextRefs(dataDir);
      if (!backups.complete) return;
      for (const ref of backups.refs) protectedRefs.add(ref);
      await collectGarbageLedgerPayloads(dataDir, protectedRefs);
    } catch {
      // Best-effort only: GC must never affect the already-committed ledger or delivery.
    }
  }
}
