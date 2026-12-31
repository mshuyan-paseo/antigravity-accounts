import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gateBlockedAlreadyRedelivered, hasNewActivityAfterTurn, hasTurnInFlight, isSessionBusy, isTimelineTruncated, isTurnOutputEntry, matchesBlockedPromptTimelineEntry, timelineEntryMessageId, timelineHasMessageId, timelineTurnConsumed, type AgentDetail, type ManagedSessionSummary, type TimelineTail, type TimelineTailOptions } from "./paseo-client.ts";
import { isWindowUsable, resolveGroupForModel, ACTIVE_FRESH_MAX_AGE_MS, type NormalizedAccountQuota, type WindowReading } from "./quota-store.ts";
import type { BridgeSnapshot, RuntimeAuthEvidence } from "./runtime-broker.ts";
import { gateBlockedTurnId, nextQuotaStopSeq, writeQuotaStopSpool, type BlockedPromptSpoolEntry, type BlockedPromptSpoolRecord, type QuotaStopSpoolEntry, type QuotaStopSpoolRecord } from "./blocked-prompts.ts";
import { deterministicResumeMessageId, isStateCapacityError, resumeDedupKey, GATE_BLOCKED_TEXT_MAX, PENDING_LEDGER_BUDGET_BYTES, PENDING_LEDGER_BUDGET_ENTRIES, type PendingResume, type PluginState, type StateStore, type SwitchTransaction, type TxCommitRequest, type TxCommitResult, type TxSource } from "./state.ts";
import { readLedgerTextPayload } from "./ledger-payloads.ts";
import type { StartupCredential } from "./switch-guard.ts";
import { WinCredError } from "./wincred.ts";
import { sanitizeLogText } from "./error-log.ts";
import { ORIGIN_PRIOR_ACCOUNT_EXCLUSION_REASON } from "./election-scoring.ts";

// G3-01: sanitized, length-capped error text for job-failure logs (never leaks emails/credentials).
export function safeJobErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // AG-R1（派单 140-A）：漏斗升级 sanitizeLogText（邮箱+主目录+凭据+公网 IP），先脱敏后限长。
  return sanitizeLogText(message, { maxLength: 300, truncationMarker: "" });
}

export const CONTINUATION_PROMPT =
  "请从中断处继续当前会话中最近的任务。先核对已有进度和实际结果，确认哪些步骤已完成。若已完成，直接报告结果。不要重复已完成的操作，尤其是会产生外部影响的操作。继续遵守原任务的范围和权限，需要额外授权时先等待确认。";

export const COOLDOWN_MS = 5 * 60_000;
/**
 * R263: blocked-prompts spool records older than this are stale. A stale record for an archived/gone
 * session or one that has since produced real consumed activity is acked and dropped; a stale record
 * for a session that stayed completely idle is surfaced as needs-user-check instead of cold-sending.
 */
export const GATE_BLOCKED_STALE_TTL_MS = 30 * 60_000;
const GATE_BLOCKED_STALE_IDLE_ERROR = "闸门拒绝消息滞留已超过 30 分钟，已转人工确认，未自动补发";
const GATE_BLOCKED_ROLLBACK_ERROR = "闸门拒绝消息时间戳晚于当前系统时间，已转人工确认，未自动补发";
const GATE_BLOCKED_ORIGINAL_ID_MAX = 256;
const QUOTA_NOTICE_CONFIRM_THRESHOLD = 0.05;

const SAFE_OPAQUE_LOG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * R263/R2-M4: every raw agentId/blockedId/turnId written to a gate-blocked log goes through a
 * strict opaque-id allowlist + domain-separated SHA-256 short digest. Plain UUIDs/short IDs stay
 * readable; anything containing path separators, dots, colons, '@', whitespace or other characters
 * (home/non-home/UNC/POSIX/relative paths, emails, URLs, prose) is irreversibly replaced by
 * `id#<12 hex>` so no original character can leak while same-id correlation is preserved.
 */
function gateBlockedLogId(value: string): string {
  if (SAFE_OPAQUE_LOG_ID_RE.test(value)) return value;
  return `id#${createHash("sha256").update("paseo.agy.log-id\0").update(value).digest("hex").slice(0, 12)}`;
}

const DISPATCH_CHECK_TIMEOUT_MS = 60_000;
const MAX_NON_TARGET_RETRIES = 3;
const MAX_TARGET_FALLBACKS = 12;
const MAX_POST_WRITE_RELOAD_ROUNDS = 2;
const MAX_PARTIAL_RECOVERY_ROUNDS = 2;
const PID_EXIT_POLL_ATTEMPTS = 25;
const PID_EXIT_POLL_INTERVAL_MS = 150;
/** 229-3/r2-1：三类提交重试边界。 */
const ENTRY_RETRY_BUDGET_MS = 3_000;
const PROGRESS_RETRY_BUDGET_MS = 30_000;
const COMMIT_RETRY_BASE_MS = 250;
const COMMIT_RETRY_CAP_MS = 5_000;
const NOTICE_NOT_STARTED = { kind: "not-started", message: "状态保存失败，未开始切号" } as const;
const NOTICE_RETRYING = { kind: "retrying", message: "状态保存失败，正在重试" } as const;
export interface PersistenceNotice {
  kind: "not-started" | "retrying";
  message: string;
}
type CommitKind = "entry" | "progress" | "recovery";
type RetryCommitResult<T = void> = TxCommitResult<T> | { ok: false; reason: "cancelled" | "disposed"; error?: unknown };
type CommittedTxResult<T = void> = { ok: true; tx: SwitchTransaction | null; value: T };
/** 修复引入-3：InterruptForDrain 已经调用 cancelAgent 后，重试等待中若被取消，必须把这些副作用随 canceled 原子落账。 */
interface InterruptCancelCarry {
  interruptedIds: string[];
  originalNativeIds: Record<string, string[]>;
  resumes: PendingResume[];
}
interface CommitFlowOptions {
  /** 修复引入-4：信任输入与实际提交成功绑定，在 onChanged/republish 之前原子切换；失败不改旧投影。 */
  trust?: StartupCredential;
}
/** 取消打断等待并已成功提交 canceled：已发布/已触发续跑，仅用于结束当前 job。 */
class SwitchCanceledAfterRetry extends Error {}

/**
 * 修复引入-3 全局根治：把 InterruptForDrain 已真实发生的副作用
 * （cancelAgent 后的 ids/interruptedIds/originalNativeIds 与续跑登记）原子合并到当前克隆草稿。
 * 纯内存确定性合并；每次提交/重试都在最新 StateStore 克隆上重算，pendingResumes 按 sentKeys 与
 * 同 agentId+turnId 去重，绝不重复追加、不覆盖本轮之前已落账的其它条目。
 */
function mergeInterruptCarryIntoDraft(
  draft: PluginState,
  current: SwitchTransaction,
  carry: InterruptCancelCarry,
  confirmResumes: boolean,
): SwitchTransaction {
  const interruptedIds = [...new Set(carry.interruptedIds)];
  const next: SwitchTransaction = {
    ...current,
    ...(interruptedIds.length > 0 ? {
      ids: [...new Set([...current.ids, ...interruptedIds])],
      interruptedIds: [...new Set([...current.interruptedIds, ...interruptedIds])],
    } : {}),
    originalNativeIds: { ...current.originalNativeIds, ...structuredClone(carry.originalNativeIds) },
  };
  for (const r of carry.resumes) {
    const existing = draft.pendingResumes.find((x) => x.agentId === r.agentId && x.turnId === r.turnId);
    if (existing) {
      if (confirmResumes && existing.origin === "switch" && existing.switchId === r.switchId) existing.confirmed = true;
      continue;
    }
    const dedup = resumeDedupKey(r.agentId, r.turnId);
    if (draft.sentKeys.includes(dedup)) continue;
    draft.pendingResumes.push({ ...structuredClone(r), confirmed: confirmResumes });
  }
  return next;
}

interface SwitchResumeConfirmation {
  confirmKeys: string[];
  dropKeys: string[];
}

/**
 * R84-r3：在事务提交的同一个 apply 中原子确认/清理未确认的 switch pendingResumes。
 * 只触及当前 txId 且仍 confirmed=false 的 switch 行：dropKeys 精确删除（权威 tail 已 turn_completed），
 * confirmKeys 置 confirmed=true；已确认/其它事务/其它 origin 的行一律不动。确定性内存操作，无 I/O。
 */
function applyConfirmedSwitchResumes(draft: PluginState, txId: string, classification: SwitchResumeConfirmation): void {
  const confirmKeys = new Set(classification.confirmKeys);
  const dropKeys = new Set(classification.dropKeys);
  if (confirmKeys.size === 0 && dropKeys.size === 0) return;
  for (let i = draft.pendingResumes.length - 1; i >= 0; i -= 1) {
    const row = draft.pendingResumes[i]!;
    if (row.origin !== "switch" || row.switchId !== txId || row.confirmed) continue;
    const key = resumeDedupKey(row.agentId, row.turnId);
    if (dropKeys.has(key)) {
      draft.pendingResumes.splice(i, 1);
      continue;
    }
    if (confirmKeys.has(key)) row.confirmed = true;
  }
}

// R37 (dispatch 107-C): synthetic goal-engine continuation/relay messageId prefixes owned by
// session-workbench (its shared/goal/contracts.ts GOAL_MESSAGE_PREFIX + sendGoal action segment).
// A gate-rejected message carrying one of these is the goal engine's own automatic continuation,
// never user content: registering it for blind verbatim redelivery after the switch would race
// the switch plugin's own resume and duplicate the continuation. Human messages and the
// goal-set/goal-update/goal-pause/goal-exit/goal-complete-exit notifications stay registered.
const SYNTHETIC_GOAL_RESUME_PREFIXES = ["session-workbench:goal-continue:", "session-workbench:goal-relay:"];

// 派单 109-B（F2）：合成目标续跑/接力消息的文本双行精确前缀兜底判别。
// 跨插件契约由 session-workbench tests/goal/prompt.test.ts（109-B 契约锁死）锁定：
// 时间线未落定/读取失败/无未消费匹配时 originalMessageId=undefined，messageId 前缀
// 主判别失效；若不做文本兜底，合成续跑会漏入闸门补发队列，切号落定后与目标引擎
// 的按需续跑重复/竞态。前导空白/BOM 剥离后严格匹配双行头部，人工消息与
// goal-set/update/pause/exit/complete-exit 五类权威通知头部不同，绝不误伤。
const SYNTHETIC_GOAL_CONTINUE_TEXT_RE = /^【目标模式续跑 \d+\/\d+】\r?\n会话目标仍然有效且尚未完成。/;
const SYNTHETIC_GOAL_RELAY_TEXT_RE = /^【目标模式接力 · 跨 Provider 续跑】\r?\n本会话已切换 Provider，但会话目标仍然有效。/;
export function isSyntheticGoalResumeText(text: string): boolean {
  const normalized = text.replace(/^[\s\uFEFF]+/, "");
  return SYNTHETIC_GOAL_CONTINUE_TEXT_RE.test(normalized) || SYNTHETIC_GOAL_RELAY_TEXT_RE.test(normalized);
}

const sameEmail = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && a.toLowerCase() === b.toLowerCase());

const sameLogin = (a: string | null | undefined, b: string | null | undefined) => {
  const na = a?.trim().toLowerCase() || null;
  const nb = b?.trim().toLowerCase() || null;
  return na === nb;
};

function isDefiniteTargetWriteError(error: unknown): boolean {
  return error instanceof WinCredError && ["CONFIGURATION", "INVALID_INPUT", "INVALID_RESPONSE"].includes(error.code);
}

/**
 * Classifies a reload failure so recovery can tell a vanished workspace or session apart
 * from a transient reload error. Safely reads message/userMessage/code plus one cause level,
 * tolerating circular references, throwing getters, and non-object thrown values.
 */
export function classifyReloadError(error: unknown): "workspace-missing" | "session-missing" | "reload-failed" {
  const parts: string[] = [];
  const readField = (value: unknown, key: "message" | "userMessage" | "code" | "cause"): unknown => {
    try {
      return (value as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  };
  const collect = (value: unknown, depth: number): void => {
    if (typeof value === "string") {
      parts.push(value);
      return;
    }
    if (depth > 1 || value === null || typeof value !== "object") return;
    for (const key of ["message", "userMessage", "code"] as const) {
      const field = readField(value, key);
      if (typeof field === "string") parts.push(field);
    }
    if (depth === 0) collect(readField(value, "cause"), 1);
  };
  collect(error, 0);
  const text = parts.join(" ");
  if (/working directory does not exist/i.test(text) ||
      (/\bENOENT\b/i.test(text) && /working directory|cwd|\bstat\b/i.test(text)) ||
      (/\bENOTDIR\b/i.test(text) && /working directory|cwd/i.test(text))) {
    return "workspace-missing";
  }
  if (/agent not found|session not found|unknown agent|no such agent|Paseo 未确认会话重载/i.test(text)) {
    return "session-missing";
  }
  return "reload-failed";
}

export interface TransactionDeps {
  state: StateStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  readCurrentEmail: (force?: boolean) => Promise<string | null>;
  writeAccountCredential: (accountId: string) => Promise<void>;
  listAgyPids: () => Promise<number[]>;
  isManagedLaunch: () => Promise<boolean>;
  bridges: () => BridgeSnapshot[];
  /**
   * v0.7.13: runtime auth evidence retained by the broker (bridge log markers).
   * `notBefore` filters out evidence from earlier attempts/accounts so only the
   * current verification pass can attribute a failure.
   */
  getRuntimeAuthEvidence?: (agentId: string, notBefore: number) => RuntimeAuthEvidence | undefined;
  closeBridges: (timeoutMs?: number) => Promise<string[] | void>;
  listSessions: () => Promise<ManagedSessionSummary[]>;
  fetchAgent: (agentId: string) => Promise<AgentDetail | null>;
  /** R220/S-B2: optional bounded-window request (target turn / evidence / budget). */
  fetchTailTimeline: (agentId: string, options?: TimelineTailOptions) => Promise<TimelineTail>;
  cancelAgent: (agentId: string) => Promise<void>;
  reloadAgent: (agentId: string) => Promise<void>;
  sendResumeMessage: (agentId: string, messageId: string, text: string) => Promise<void>;
  getAccountByEmail: (email: string | null | undefined) => { id: string; email: string; needsAuth?: boolean } | undefined;
  fetchFreshQuota: (accountId: string) => Promise<NormalizedAccountQuota>;
  getCachedQuota: (accountId: string) => NormalizedAccountQuota | undefined;
  isTargetFreshForSwitch?: (accountId: string, requiredGroups?: readonly string[], options?: { softSwitch?: boolean }) => Promise<boolean>;
  /** R198 v5: feed non-quota runtime/switch failures into the 5m→15m→45m exponential backoff. */
  recordAccountFailure?: (accountId: string, reasonCode: string) => void | Promise<void>;
  electFallbackTarget?: (input: {
    priorAccountId?: string;
    priorEmail: string | null;
    excludedAccountIds: readonly string[];
    /** v0.7.13: per-account exclusion reasonCodes; non-quota exclusions veto tier-3. */
    exclusionReasons?: Readonly<Record<string, string>>;
    requiredGroups?: readonly string[];
    reason: string;
  }) => Promise<{ accountId: string; email: string; requiredGroups?: string[] } | null>;
  /**
   * v0.7.3 defect B: durable spool of gate-rejected prompts written by the bridge at the
   * rejection site. `read` lists records in rejection order; `ack` deletes files whose records
   * are durably registered (or deduped) in state.json. Optional so pure engine tests can run
   * without a spool; production always wires it.
   */
  blockedPromptSpool?: {
    read: () => Promise<readonly BlockedPromptSpoolEntry[]>;
    ack: (files: readonly string[]) => Promise<void>;
  };
  /**
   * R2-G3-01: durable spool of quota-stop registrations whose ledger write failed. Same mechanism
   * as blockedPromptSpool (same directory, ack only after a durable state update). Optional so
   * pure engine tests keep the historical reject behavior; production always wires it.
   */
  quotaStopSpool?: {
    read: () => Promise<readonly QuotaStopSpoolEntry[]>;
    ack: (files: readonly string[]) => Promise<void>;
    write?: (record: QuotaStopSpoolRecord) => Promise<void>;
  };
  onChanged?: () => void;
  /**
   * 229-3/r3-2：只读报告当前本机凭据对切换目标的信任等级给唯一发布者（publisher.setStartupCredential）。
   * 凭据写入并核验为目标账号后必须先报 "target" 再触发发布；不确定/失败回 "unknown"，非目标回 "other"。
   */
  onCredentialTrust?: (credential: StartupCredential) => void;
}

export interface SwitchRequest {
  id?: string;
  accountId: string;
  targetEmail: string;
  auto: boolean;
  allowInterrupt?: boolean;
  softSwitch?: boolean;
  requiredGroups?: string[];
}

/**
 * Single linear transactional engine for forward-only switch, recovery, and automatic resume.
 * Eliminates fragmented state machines across v1 switch/runtime/continuation/autoswitch.
 */
export class SwitchEngine {
  readonly #deps: TransactionDeps;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #job: Promise<void> | null = null;
  /**
   * AG-05: synchronous single-flight reservation. Every transaction entry (startSwitch,
   * retryRecovery, skipUnverifiedRecovery, maybeAutoRecover, markSessionReloaded) claims this
   * token BEFORE its first await; concurrent entries are rejected/ignored immediately. On success
   * the reservation is handed to #startJob atomically (or released after a skip settlement); any
   * validation failure releases it in finally so transient errors never wedge the engine.
   */
  #reservation: symbol | null = null;
  #afterJobResume: string[] | "all" | null = null;
  #resumePromise: Promise<void> | null = null;
  #cancelRequested = false;
  #cancelWaiter: (() => void) | null = null;
  #disposed = false;
  #recoveryAttempts = { txId: "", count: 0, nextAt: 0 };
  /** 229-3/r2-2：唯一易失保存提示；由 #commit 三类边界设置/清除，绝不写入账本。 */
  #persistenceNotice: PersistenceNotice | null = null;
  /** 重试退避等待的可唤醒钩子（cancelWaiting 的 draining 打断 / dispose）。 */
  #retryWaitWake: (() => void) | null = null;
  /**
   * 必修-1（r2-4）：账本降级开闸期间放行的在飞回合。后台重读成功并迟到重关闸后，
   * 只对该 txId 的恢复路径生效：等待 activeTurn/status running 或 bridge.busy 自然清空后才允许 reload/verify。
   */
  #degradedRecoveryTxId: string | null = null;
  /**
   * R84-r2（首轮 FI-3 未闭环）：本 job 已真实 cancelAgent、但尚未随任一终局提交成功落账的
   * InterruptForDrain carry。生命周期只属于当前 job：#startJob 启动/finally 清理；progress 提交
   * 成功、canceled 提交成功或 recovery 提交成功时立即清空；canceled 自身失败时保留给 #handleJobFailure，
   * 由第三类 recovery 原子合并（confirmOnRecovery 决定 pendingResumes 是否直接 confirmed）。
   */
  #pendingInterruptCarry: { txId: string; carry: InterruptCancelCarry; confirmOnRecovery: boolean } | null = null;

  constructor(deps: TransactionDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? sleep;
    // 账本降级开闸后后台重读成功：只按恢复读到的账本重新发布/后台对账，不打断在飞会话（r2-4）。
    this.#deps.state.setRecoveryHandler?.((loaded) => { this.#onLedgerRecovered(loaded); });
  }

  get inFlight(): boolean {
    return this.#job !== null || this.#reservation !== null;
  }

  #reserve(disposedMessage: string, busyMessage: string): symbol {
    if (this.#disposed) throw new Error(disposedMessage);
    if (this.#job || this.#reservation) throw new Error(busyMessage);
    const token = Symbol("ag-switch-single-flight");
    this.#reservation = token;
    return token;
  }

  #ownsReservation(token: symbol): boolean {
    return this.#reservation === token;
  }

  #releaseReservation(token: symbol): void {
    if (this.#reservation !== token) return;
    this.#reservation = null;
    // 229-3：释放锁只是不可见的互斥变化，不参与守卫投影、不发布；对外状态只随已提交账本变化。
  }

  /** R37: a serialized processResumes round is in flight (guard file `resuming` authority). */
  get isResuming(): boolean {
    return this.#resumePromise !== null;
  }

  /**
   * R37: sessions whose confirmed, deliverable resume the switch plugin still owns — switch
   * interrupts, quota-error, confirmed quota-notice and deliverable gate-blocked entries.
   * Unconfirmed notices and needs-user-check entries never constrain the goal engine.
   */
  get pendingResumeAgentIds(): string[] {
    return [...new Set(
      this.#deps.state.current.pendingResumes
        .filter((r) => r.confirmed && r.dispatchState !== "needs-user-check")
        .map((r) => r.agentId),
    )].sort();
  }

  get transaction(): SwitchTransaction | null {
    return this.#deps.state.current.transaction;
  }

  /** 229-3/r2-2：界面提示只读易失状态；不参与账本/守卫投影。 */
  get persistenceNotice(): PersistenceNotice | null {
    return this.#persistenceNotice ? { ...this.#persistenceNotice } : null;
  }

  /** U3：StateStore 账本加载告警（损坏已备份重置 / 暂不可读降级；恢复后清空）。 */
  get ledgerWarning(): string | null {
    return this.#deps.state.loadNotice?.message ?? null;
  }

  get canCancel(): boolean {
    const tx = this.transaction;
    return Boolean(
      tx &&
      tx.phase === "draining" &&
      tx.interruptedIds.length === 0 &&
      !(tx.excludedAccountIds?.length) &&
      (tx.attemptCount ?? 1) <= 1 &&
      (!tx.originPriorEmail || sameLogin(tx.priorEmail, tx.originPriorEmail)),
    );
  }

  dispose(): void {
    this.#disposed = true;
    this.#wakeRetryWait();
  }

  async initialize(): Promise<void> {
    await this.#deps.state.load();
    // v0.7.3 defect B: register any gate-rejected prompts spooled before this plugin instance
    // started (survives plugin restarts and bridge deaths); dispatch waits for settlement.
    await this.ingestBlockedPrompts().catch(() => undefined);
    // R2-G3-01: replay quota-stop registrations spooled before this instance started (a ledger
    // write-failure window may have outlived the previous instance).
    await this.ingestQuotaStopSpool().catch(() => undefined);
    if (this.#disposed) return;
    if (this.#deps.state.isQuarantined) {
      // R114-r3 R3-R1: capacity quarantine is an explicit third state (real switch state unknown),
      // never "no transaction". The publisher reads StateStore.isQuarantined directly and forces
      // gate blocked + preserves any existing active guard; we only report unknown trust here.
      this.#reportCredentialTrust("unknown");
      this.#deps.onChanged?.();
      return;
    }
    if (!this.#deps.state.isAvailable) {
      // U3：暂不可读累计 30s 后降级开闸（无已提交事务）；只发布空账本 idle/开闸，后台由 StateStore 重读。
      this.#reportCredentialTrust("unknown");
      this.#deps.onChanged?.();
      return;
    }
    const tx = this.transaction;
    if (!tx) {
      this.#reportCredentialTrust("unknown");
      this.#deps.onChanged?.();
      return;
    }
    if (["draining", "switching", "reloading", "resuming"].includes(tx.phase)) {
      // 可读且确有未完成事务：保持保守闭闸；对账提交属第三类，后台持续重试不阻塞 launch。
      await this.#reportTrustFromCurrentEmail(tx);
      this.#deps.onChanged?.();
      this.#startBackgroundReconcile(tx);
    } else if (tx.phase === "recovery") {
      await this.#reportTrustFromCurrentEmail(tx);
      this.#deps.onChanged?.();
    } else {
      // ready/canceled：开闸；publisher 在投影 ready 且真实换号时幂等补写/保留 lastSwitch。
      this.#reportCredentialTrust("unknown");
      this.#deps.onChanged?.();
    }
  }

  #reportCredentialTrust(credential: StartupCredential): void {
    this.#deps.onCredentialTrust?.(credential);
  }

  async #reportTrustFromCurrentEmail(tx: SwitchTransaction): Promise<void> {
    const current = await this.#deps.readCurrentEmail(true).catch(() => null);
    const trust: StartupCredential = sameEmail(current, tx.targetEmail) && !tx.excludedAccountIds?.includes(tx.accountId)
      ? "target"
      : current === null ? "unknown" : "other";
    this.#reportCredentialTrust(trust);
  }

  /**
   * U3/r2-4：启动暂不可读降级开闸后，后台重读成功。只按读到的账本重新发布/后台对账：
   * 不调用 closeBridges/cancelAgent/reloadAgent，不打断在飞会话回合；恢复核验由现有流程随后进行。
   */
  #onLedgerRecovered(loaded: PluginState): void {
    if (this.#disposed) return;
    this.#deps.onChanged?.();
    const tx = loaded.transaction;
    if (!tx || tx.phase === "ready" || tx.phase === "canceled") {
      this.#degradedRecoveryTxId = null;
      this.#reportCredentialTrust("unknown");
      this.#deps.onChanged?.();
      return;
    }
    // 必修-1：从这一刻起记录 r2-4 恢复路径；后续恢复核验先等在飞回合自然结束，绝不打断。
    this.#degradedRecoveryTxId = tx.id;
    void (async () => {
      await this.#reportTrustFromCurrentEmail(tx);
      if (this.#disposed) return;
      this.#deps.onChanged?.();
      if (["draining", "switching", "reloading", "resuming"].includes(tx.phase)) {
        this.#startBackgroundReconcile(tx);
      }
    })();
  }

  /** 第三类启动对账在后台持续重试直到成功/停止，期间保持单飞与关闸，不阻塞 launch。 */
  #startBackgroundReconcile(tx: SwitchTransaction): void {
    if (this.#disposed || this.#job || this.#reservation) return;
    let token: symbol;
    try {
      token = this.#reserve("插件正在停止。", "当前有切换操作正在进行。");
    } catch {
      return;
    }
    const task = this.#reconcileInterruptedOnStartup(tx)
      .catch((error) => {
        console.error("[antigravity-accounts] startup reconcile failed: " + safeJobErrorMessage(error));
      })
      .finally(() => {
        this.#releaseReservation(token);
        if (this.#job === wrapped) this.#job = null;
        this.#deps.onChanged?.();
      });
    const wrapped = task;
    this.#job = wrapped;
  }

  #setSaveNotice(notice: PersistenceNotice): void {
    if (this.#persistenceNotice?.kind === notice.kind && this.#persistenceNotice.message === notice.message) return;
    this.#persistenceNotice = { ...notice };
    this.#deps.onChanged?.();
  }

  #clearSaveNotice(): boolean {
    if (this.#persistenceNotice === null) return false;
    this.#persistenceNotice = null;
    return true;
  }

  #wakeRetryWait(): void {
    const wake = this.#retryWaitWake;
    this.#retryWaitWake = null;
    wake?.();
  }

  #sleepRetryOnce(ms: number): Promise<"slept" | "woken"> {
    return new Promise<"slept" | "woken">((resolve) => {
      let settled = false;
      const wake = (): void => {
        if (settled) return;
        settled = true;
        if (this.#retryWaitWake === wake) this.#retryWaitWake = null;
        resolve("woken");
      };
      this.#retryWaitWake = wake;
      void this.#sleep(Math.max(0, ms)).then(() => {
        if (settled) return;
        settled = true;
        if (this.#retryWaitWake === wake) this.#retryWaitWake = null;
        resolve("slept");
      });
    });
  }

  #isDegradedRecoveryTx(txId: string | null | undefined): boolean {
    return Boolean(txId && this.#degradedRecoveryTxId === txId);
  }

  /**
   * 必修-1：判断是否仍有降级开闸窗口放行的在飞回合。只读观测，不调用 cancel/close/reload 加速。
   * 任一 bridge 报 busy，或任一未归档会话 activeTurn 非空 / status running，都视为仍需等待自然结束。
   */
  async #hasInflightNaturalTurns(): Promise<boolean> {
    const bridges = this.#deps.bridges();
    if (bridges.some((bridge) => bridge.busy)) return true;
    const sessions = await this.#deps.listSessions().catch(() => null);
    const ids = sessions
      ? sessions.filter((session) => !session.archived && session.status !== "closed").map((session) => session.id)
      : [...new Set([
          ...bridges.flatMap((bridge) => bridge.agentId ? [bridge.agentId] : []),
          ...(this.transaction?.ids ?? []),
        ])];
    for (const id of ids) {
      const session = sessions?.find((candidate) => candidate.id === id);
      if (session?.status === "running") return true;
      const bridge = bridges.find((candidate) => candidate.agentId === id);
      if (bridge?.busy) return true;
      const agent = await this.#deps.fetchAgent(id).catch(() => null);
      if (agent && !agent.archivedAt && (agent.status === "running" || Boolean(agent.activeTurn))) return true;
    }
    return false;
  }

  /** 仅 r2-4 恢复路径使用：在飞回合自然结束（或被 dispose 终止）前不选择 reload 目标。 */
  async #waitForDegradedNaturalIdle(txId: string): Promise<void> {
    while (!this.#disposed && this.#isDegradedRecoveryTx(txId)) {
      if (!(await this.#hasInflightNaturalTurns())) return;
      await this.#sleep(200);
    }
  }

  /**
   * 229-3 单一提交封装 + r2-1 三类重试边界：
   * - entry（第一类）：新操作入口；累计最多 3 s；耗尽保留“未开始切号”终态失败提示并返回 io（旧请求作废、无定时器）。
   * - progress（第二类）：进行中普通提交/落定；累计最多 30 s；耗尽返回 io 并交任务失败流程尝试第三类 recovery。
   * - recovery（第三类）：进入恢复状态的提交；250ms→5s 持续重试直到成功或 dispose，期间保持关闸与“正在重试”。
   * 只有 StateStore 返回 reason==="io" 才重试；program-error/conflict/unavailable 立即失败不重试。
   */
  async #commit<T>(req: TxCommitRequest<T>, kind: CommitKind, interruptible = true, options: CommitFlowOptions = {}): Promise<RetryCommitResult<T>> {
    const budget = kind === "entry" ? ENTRY_RETRY_BUDGET_MS : kind === "progress" ? PROGRESS_RETRY_BUDGET_MS : Number.POSITIVE_INFINITY;
    let firstFailureAt: number | null = null;
    let waitedTotal = 0;
    let retryIndex = 0;
    const cancelApplicable = (): boolean => kind === "progress" && interruptible && this.#cancelRequested && this.canCancel;
    for (;;) {
      if (this.#disposed) {
        if (this.#clearSaveNotice()) this.#deps.onChanged?.();
        return { ok: false, reason: "disposed" };
      }
      const result = await this.#deps.state.commitTransaction(req);
      if (result.ok) {
        // 修复引入-4：只在实际提交成功后、onChanged→republish 之前切换信任输入；
        // 写失败重试期间的提示发布仍读取旧 startupCredential，旧已提交 recovery 的闸门/守卫保持完全一致。
        if (options.trust !== undefined) this.#reportCredentialTrust(options.trust);
        if (result.tx && (result.tx.phase === "ready" || result.tx.phase === "canceled")) {
          if (this.#degradedRecoveryTxId === result.tx.id) this.#degradedRecoveryTxId = null;
        }
        this.#persistenceNotice = null;
        this.#deps.onChanged?.();
        return result as CommittedTxResult<T>;
      }
      if (result.reason === "program-error") {
        console.error("[antigravity-accounts] state commit failed (program/data error): " + safeJobErrorMessage(result.error));
        if (this.#clearSaveNotice()) this.#deps.onChanged?.();
        return result;
      }
      if (result.reason === "capacity") {
        // R114 F1: capacity is deterministic, not transient IO — never spin in the io retry budget.
        console.error("[antigravity-accounts] state commit rejected (capacity): " + safeJobErrorMessage(result.error));
        if (this.#clearSaveNotice()) this.#deps.onChanged?.();
        return result;
      }
      if (result.reason !== "io") {
        this.#clearSaveNotice();
        // 冲突/不可用/程序错误不改账本，但允许发布者按当前权威快照重新对齐（例如事务已被替换）。
        this.#deps.onChanged?.();
        return result;
      }
      const now = this.#now();
      if (firstFailureAt === null) {
        firstFailureAt = now;
        this.#setSaveNotice(kind === "entry" ? NOTICE_NOT_STARTED : NOTICE_RETRYING);
      }
      if (this.#disposed) {
        if (this.#clearSaveNotice()) this.#deps.onChanged?.();
        return { ok: false, reason: "disposed" };
      }
      // 必修-3：写尝试在飞期间 cancelWaiting 已置旗标并返回 true（当时尚无 retry 等待可唤醒）。
      // 该次写最终失败后、进入任何退避/耗尽返回之前必须立即消费取消，不能重试原请求或返回 io。
      if (cancelApplicable()) {
        return await this.#commitCanceledAfterInterrupt(result.error);
      }
      const elapsed = Math.max(now - firstFailureAt, waitedTotal);
      if (kind !== "recovery" && elapsed >= budget) {
        // entry：保留 not-started 终态失败提示；progress：保留 retrying 供任务失败转第三类继续（不残留由后续终局清理）。
        return { ok: false, reason: "io", error: result.error };
      }
      retryIndex += 1;
      let waitMs = Math.min(COMMIT_RETRY_CAP_MS, COMMIT_RETRY_BASE_MS * 2 ** (retryIndex - 1));
      if (kind !== "recovery") {
        const remaining = budget - elapsed;
        if (waitMs > remaining) waitMs = remaining;
      }
      let remainingWait = waitMs;
      for (;;) {
        if (cancelApplicable()) {
          return await this.#commitCanceledAfterInterrupt(result.error);
        }
        const sleepStartedAt = this.#now();
        const wake = await this.#sleepRetryOnce(remainingWait);
        if (this.#disposed) {
          if (this.#clearSaveNotice()) this.#deps.onChanged?.();
          return { ok: false, reason: "disposed" };
        }
        // 必修-3：任何唤醒/等待回合结束后都重新评估取消，不只依赖注册后的 wake 回调。
        if (cancelApplicable()) {
          return await this.#commitCanceledAfterInterrupt(result.error);
        }
        if (wake === "slept") break;
        // 无法消费的唤醒（例如 interruptible=false 时收到 cancel 旗标）：只补足剩余等待，不重睡完整周期。
        const slept = Math.max(0, this.#now() - sleepStartedAt);
        remainingWait -= slept;
        if (remainingWait <= 0) break;
        if (slept === 0) {
          await Promise.resolve();
        }
      }
      waitedTotal += waitMs;
    }
  }

  /** draining 用户取消打断第二类退避等待：放弃未落盘原请求，重新提交 canceled（仍第二类，预算重置）。 */
  async #commitCanceledAfterInterrupt<T>(cause: unknown): Promise<RetryCommitResult<T>> {
    const current = this.transaction;
    if (!current || current.phase !== "draining" || !this.canCancel) return { ok: false, reason: "io", error: cause };
    const pending = this.#pendingInterruptCarry?.txId === current.id ? this.#pendingInterruptCarry : null;
    if (pending) pending.confirmOnRecovery = true;
    const carry = pending?.carry;
    const detail = "已取消切换。";
    const canceled = await this.#commit<void>({
      id: current.id,
      from: ["draining"],
      apply: (draft, live) => {
        if (!live) return;
        const merged = carry ? mergeInterruptCarryIntoDraft(draft, live, carry, true) : live;
        const next: SwitchTransaction = {
          ...merged,
          phase: "canceled",
          retryable: false,
          detail,
          completedAt: this.#now(),
        };
        draft.transaction = next;
      },
    }, "progress", false);
    if (canceled.ok) {
      if (this.#pendingInterruptCarry?.txId === current.id) this.#pendingInterruptCarry = null;
      this.#triggerResumes("all");
      return { ok: false, reason: "cancelled" };
    }
    // canceled 自身失败：不清空 #pendingInterruptCarry（confirmOnRecovery 已置 true），让异常流向
    // #handleJobFailure 由第三类 recovery 原子携带已中断会话/续跑登记，绝不丢失。
    return canceled;
  }

  async #commitOrThrow<T>(req: TxCommitRequest<T>, kind: CommitKind, interruptible = true, options: CommitFlowOptions = {}): Promise<CommittedTxResult<T>> {
    const result = await this.#commit(req, kind, interruptible, options);
    if (result.ok) {
      // progress/canceled/recovery 任一成功落账后，本 job 的待落账中断 carry 已终结。
      if (this.#pendingInterruptCarry !== null) this.#pendingInterruptCarry = null;
      return result;
    }
    if (result.reason === "cancelled") throw new SwitchCanceledAfterRetry();
    if (result.error instanceof Error) throw result.error;
    throw new Error("状态保存失败，操作未完成。");
  }

  async #commitExisting(
    base: SwitchTransaction,
    from: readonly TxSource[],
    build: (current: SwitchTransaction, draft: PluginState) => SwitchTransaction,
    kind: CommitKind = "progress",
    options: CommitFlowOptions = {},
  ): Promise<SwitchTransaction> {
    const result = await this.#commitOrThrow<SwitchTransaction>({
      id: base.id,
      from,
      apply(draft, current) {
        if (!current) return base;
        const next = build(current, draft);
        draft.transaction = next;
        return next;
      },
    }, kind, true, options);
    return result.tx ?? base;
  }

  /** 目标 phase 为 recovery 的提交统一走第三类持续重试；dispose/冲突返回 false。 */
  async #persistRecoveryTx(base: SwitchTransaction, next: SwitchTransaction): Promise<boolean> {
    try {
      const result = await this.#commit<SwitchTransaction>({
        id: base.id,
        from: ["draining", "switching", "reloading", "resuming", "recovery"],
        apply(draft, current) {
          if (!current) return next;
          const merged: SwitchTransaction = { ...current, ...next, id: current.id };
          draft.transaction = merged;
          return merged;
        },
      }, "recovery");
      return result.ok;
    } catch (error) {
      if (this.#disposed) return false;
      throw error;
    }
  }

  /**
   * 154-C（§4.5 第 9 条 / REQ-10 第 6 条）：唯一“切换成功落定”出口；经单一提交入口先落盘 ready，
   * 成功发布后才触发续跑；lastSwitch 由 publisher 从 committed ready 幂等投影。
   * 失败：conflict/disposed 返回 null；io 耗尽/程序错误抛出，交调用方任务失败流程尝试第三类 recovery。
   */
  async #settleSwitchSuccess(
    tx: SwitchTransaction,
    outcomes: SwitchTransaction["outcomes"],
    detail: string,
    trust?: StartupCredential,
  ): Promise<SwitchTransaction | null> {
    // R84-r3：结案 ready 前只读查询权威时间线（不写盘、不污染第一类入口）；分类结果随本次 ready 提交
    // 在同一 apply 里原子确认/删除未确认 switch pendingResumes，随后 normal onChanged/开闸/#triggerResumes("all")。
    const resumeConfirmation = await this.#classifyUnconfirmedSwitchResumes(tx.id);
    const result = await this.#commit<SwitchTransaction>({
      id: tx.id,
      from: ["reloading", "recovery", "resuming"],
      apply: (draft, current) => {
        if (!current) return tx;
        applyConfirmedSwitchResumes(draft, current.id, resumeConfirmation);
        const settled: SwitchTransaction = {
          ...current,
          ...tx,
          id: current.id,
          phase: "ready",
          outcomes,
          reloadFailureRounds: 0,
          partialRecoveryRounds: 0,
          completedAt: this.#now(),
          detail,
        };
        draft.transaction = settled;
        return settled;
      },
    }, "progress", true, trust !== undefined ? { trust } : {});
    if (!result.ok) {
      if (result.reason === "conflict" || result.reason === "disposed" || result.reason === "cancelled") return null;
      if (result.error instanceof Error) throw result.error;
      throw new Error("状态保存失败，落定未完成。");
    }
    this.#triggerResumes("all");
    return result.tx;
  }

  async startSwitch(req: SwitchRequest): Promise<void> {
    const token = this.#reserve("插件正在停止。", "当前切换操作尚未完成。");
    let handedOff = false;
    try {
      if (!await this.#deps.isManagedLaunch()) throw new Error("本机接管未就绪（初始化未完成、缺少 node 或检测到自定义启动命令），暂不能切换账号。");
      if (this.#disposed || !this.#ownsReservation(token)) throw new Error("插件正在停止。");

      const priorEmail = await this.#deps.readCurrentEmail(true);
      if (this.#disposed || !this.#ownsReservation(token)) throw new Error("插件正在停止。");
      const txId = req.id ?? randomUUID();
      const prev = this.transaction;
      const preserveIds = prev?.phase === "recovery";
      const preservedIds = preserveIds ? prev.ids.filter((id) => !prev.outcomes[id]?.skipped) : [];
      const preservedIdSet = new Set(preservedIds);
      const resolvedPriorAccountId = priorEmail ? this.#deps.getAccountByEmail(priorEmail)?.id : undefined;
      const carryOrigin = preserveIds && sameLogin(priorEmail, prev.originPriorEmail ?? prev.priorEmail);
      const originPriorEmail = carryOrigin ? (prev.originPriorEmail ?? prev.priorEmail) : priorEmail;
      const originPriorAccountId = carryOrigin
        ? (prev.originPriorAccountId ?? resolvedPriorAccountId)
        : resolvedPriorAccountId;

      const tx: SwitchTransaction = {
        id: txId,
        accountId: req.accountId,
        targetEmail: req.targetEmail,
        priorEmail,
        originPriorEmail,
        ...(originPriorAccountId ? { originPriorAccountId } : {}),
        excludedAccountIds: [],
        ...(prev?.phase === "recovery" && prev.exclusionReasons ? { exclusionReasons: { ...prev.exclusionReasons } } : {}),
        ...(prev?.phase === "recovery" && prev.sessionFailureLedger ? { sessionFailureLedger: { ...prev.sessionFailureLedger } } : {}),
        attemptCount: 1,
        reloadFailureRounds: 0,
        partialRecoveryRounds: 0,
        auto: req.auto,
        allowInterrupt: req.softSwitch ? false : req.allowInterrupt !== false,
        ...(req.softSwitch ? { softSwitch: true } : {}),
        phase: "draining",
        detail: req.softSwitch
          ? "检测到会话空闲且当前额度较低，正在静默预切换账号。"
          : "正在核对会话，给正在运行的回合最多 5 秒自然结束。",
        ids: [...preservedIds],
        interruptedIds: preserveIds ? [...prev.interruptedIds] : [],
        ...(req.requiredGroups?.length ? { requiredGroups: [...req.requiredGroups] } : {}),
        originalNativeIds: preserveIds
          ? Object.fromEntries(Object.entries(prev.originalNativeIds).filter(([id]) => preservedIdSet.has(id)))
          : {},
        outcomes: {},
        startedAt: this.#now(),
      };

      this.#cancelRequested = false;
      // 229-3 第一类入口提交：磁盘失败最多重试约 3 s，失败则账本/闸门/守卫完全不变并释放锁；
      // 成功后在同一提交边界先切换保守信任再发布 draining；失败期间旧已提交 recovery 的白名单/守卫不变（R84 FI-4）。
      await this.#commitOrThrow({
        id: null,
        from: ["none", "ready", "canceled", "recovery"],
        apply(draft) {
          draft.transaction = tx;
          return tx;
        },
      }, "entry", true, { trust: priorEmail === null ? "unknown" : "other" });
      if (this.#disposed || !this.#ownsReservation(token)) throw new Error("插件正在停止。");
      this.#degradedRecoveryTxId = null;
      void this.#startJob(() => this.#runSwitch(tx), token);
      handedOff = true;
    } finally {
      if (!handedOff) this.#releaseReservation(token);
    }
  }

  async cancelWaiting(operationId?: string): Promise<boolean> {
    const tx = this.transaction;
    if (!tx || !this.canCancel || (operationId && tx.id !== operationId)) return false;
    this.#cancelRequested = true;
    const wake = this.#cancelWaiter;
    this.#cancelWaiter = null;
    wake?.();
    this.#wakeRetryWait();
    return true;
  }

  async #waitDrainStep(ms: number): Promise<void> {
    if (this.#cancelRequested || this.#disposed) return;
    await Promise.race([
      this.#sleep(ms),
      new Promise<void>((resolve) => { this.#cancelWaiter = resolve; }),
    ]);
    this.#cancelWaiter = null;
  }

  async #escalateTargetFailureFromRecovery(
    tx: SwitchTransaction,
    failedDetail: string,
    reasonCode: string,
    current: string | null,
    preserveIfAlreadyRecovery?: boolean,
    startKind: CommitKind = "progress",
  ): Promise<void> {
    if (this.#disposed) return;
    const originPriorEmail = tx.originPriorEmail ?? tx.priorEmail;
    const originPriorAccountId = tx.originPriorAccountId ??
      (originPriorEmail ? this.#deps.getAccountByEmail(originPriorEmail)?.id : undefined);
    const excluded = [...new Set([...(tx.excludedAccountIds ?? []), tx.accountId])];
    const allExcluded = [...new Set([...excluded, ...(originPriorAccountId ? [originPriorAccountId] : [])])];
    const exclusionReasons = {
      ...(tx.exclusionReasons ?? {}),
      // Prevent bounce-back to the origin account without misclassifying it as a runtime failure.
      ...(originPriorAccountId ? { [originPriorAccountId]: ORIGIN_PRIOR_ACCOUNT_EXCLUSION_REASON } : {}),
      [tx.accountId]: reasonCode,
    };
    if (reasonCode !== "target-not-fresh" && this.#deps.recordAccountFailure) {
      await Promise.resolve(this.#deps.recordAccountFailure(tx.accountId, reasonCode)).catch(() => undefined);
    }

    if (tx.interruptedIds.length) {
      await this.#confirmInterruptedResumes(tx);
    }

    const next = this.#deps.electFallbackTarget
      ? await this.#deps.electFallbackTarget({
          priorAccountId: originPriorAccountId,
          priorEmail: originPriorEmail,
          excludedAccountIds: allExcluded,
          exclusionReasons,
          requiredGroups: tx.requiredGroups,
          reason: reasonCode,
        }).catch(() => null)
      : null;

    const validNext = next &&
      next.accountId !== tx.accountId &&
      !excluded.includes(next.accountId) &&
      !(originPriorEmail && sameEmail(next.email, originPriorEmail)) &&
      next.accountId !== originPriorAccountId;

    if (validNext) {
      const reset: SwitchTransaction = {
        ...tx,
        accountId: next.accountId,
        targetEmail: next.email,
        priorEmail: current,
        originPriorEmail,
        ...(originPriorAccountId ? { originPriorAccountId } : {}),
        excludedAccountIds: excluded,
        exclusionReasons,
        ...(tx.softSwitch ? { allowInterrupt: true } : {}),
        ...(next.requiredGroups?.length ? { requiredGroups: [...next.requiredGroups] } : {}),
        outcomes: {},
        reloadFailureRounds: 0,
        partialRecoveryRounds: 0,
        phase: "draining",
        attemptCount: (tx.attemptCount ?? 1) + 1,
        detail: `${failedDetail} 已排除 ${tx.targetEmail}，改为切换到 ${next.email}。`,
      };
      this.#cancelRequested = false;
      const applyReset = (current: SwitchTransaction): SwitchTransaction => ({ ...current, ...reset, outcomes: reset.outcomes, ids: reset.ids });
      if (startKind === "entry") {
        // 必修-4：maybeAutoRecover 目标被排除但选出有效 fallback 时，启动恢复运行的首个 draining 提交属第一类 3 s；
        // 失败（io 预算耗尽/程序错误等）直接停在原 recovery，不抛给 #handleJobFailure 拖入第三类长期占锁。
        const entry = await this.#commit<SwitchTransaction>({
          id: tx.id,
          from: ["recovery", "reloading", "draining", "switching", "resuming"],
          apply(draft, current) {
            if (!current) return reset;
            const next = applyReset(current);
            draft.transaction = next;
            return next;
          },
        }, "entry", true, { trust: "other" });
        if (!entry.ok) return;
        await this.#runSwitch(entry.tx ?? reset);
        return;
      }
      await this.#commitExisting(tx, ["recovery", "reloading", "draining", "switching", "resuming"], applyReset, "progress", { trust: "other" });
      await this.#runSwitch(reset);
      return;
    }

    if (preserveIfAlreadyRecovery && tx.phase === "recovery" && tx.excludedAccountIds?.includes(tx.accountId)) {
      return;
    }
    await this.#commitExisting(
      tx,
      ["draining", "switching", "reloading", "resuming", "recovery"],
      (current) => ({
        ...current,
        phase: "recovery",
        excludedAccountIds: excluded,
        exclusionReasons,
        detail: `${failedDetail} 已排除 ${tx.targetEmail}，暂无其他可用候选账号，未回滚原账号。`,
      }),
      "recovery",
    );
  }

  async #recoverPostWriteReload(tx: SwitchTransaction, prepruned?: { uncertainIds: string[] }): Promise<void> {
    const verifyRes = await this.#reloadAndVerify(tx, prepruned);
    if (verifyRes.allVerified || this.#disposed) return;

    await this.#handleIncompleteReload(
      verifyRes,
      async ({ reasonCode, detail, nextRounds }) => {
        const current = await this.#deps.readCurrentEmail(true).catch(() => verifyRes.tx.targetEmail);
        await this.#escalateTargetFailureFromRecovery(
          { ...verifyRes.tx, outcomes: verifyRes.outcomes, reloadFailureRounds: nextRounds },
          detail,
          reasonCode,
          current,
        );
        return "stop";
      },
      (next) => this.#persistRecoveryTx(verifyRes.tx, next),
      true,
    );
  }

  /**
   * Single escalation decision for incomplete post-write reloads, shared by #runSwitch and
   * #recoverPostWriteReload. Only a fully unverified, non-native-mismatch, non-workspace-missing
   * remainder advances reloadFailureRounds and may exclude the target account.
   *
   * When at least one session is verified (target account proven healthy), individual wedged
   * sessions get a bounded number of recovery retries (MAX_PARTIAL_RECOVERY_ROUNDS) and are then
   * auto-isolated as skipped so they can never lock the whole machine. `isRecoveryRetry` marks
   * post-write recovery rounds (#recoverPostWriteReload); the initial switch pass passes false.
   *
   * v0.7.13 attribution ladder for the fully-unverified remainder (incident fix): an account
   * may be excluded ONLY on account-level evidence (login email mismatch, or runtime markers
   * such as invalid_grant/banned/validation). A runtime-wide login failure ("Silent sign-in
   * failed") or the same session failing with the same reason class under >=2 different targets
   * is a runtime/session problem: stop switching, exclude nothing, stay recoverable. When the
   * runtime proves the target account logged in but sessions still fail, isolate the sessions
   * after bounded retries instead of excluding the account. Without conclusive evidence, bounded
   * retries end in a recoverable stop, never in an exclusion.
   */
  async #handleIncompleteReload(
    verifyRes: { outcomes: SwitchTransaction["outcomes"]; tx: SwitchTransaction; uncertainIds: string[]; verifyStartedAt: number },
    escalate: (input: { reasonCode: string; detail: string; nextRounds: number }) => Promise<"retry" | "stop">,
    saveRecovery: (next: SwitchTransaction) => Promise<boolean>,
    isRecoveryRetry: boolean,
  ): Promise<"retry" | "stop"> {
    const verifyTx = verifyRes.tx;
    const outcomes = verifyRes.outcomes;
    const unsettled = verifyTx.ids.filter((id) => !outcomes[id]?.verified && !outcomes[id]?.skipped);
    const verifiedCount = verifyTx.ids.filter((id) => outcomes[id]?.verified).length;
    const hasLoginMismatch = unsettled.some((id) => outcomes[id]?.reason === "login-mismatch");
    const hasNativeMismatch = unsettled.some((id) => outcomes[id]?.reason === "native-id-mismatch");
    const unsettledAllWorkspaceMissing = unsettled.length > 0 &&
      unsettled.every((id) => outcomes[id]?.reason === "workspace-missing");

    if (verifiedCount === 0 && unsettled.length > 0 && !hasNativeMismatch && !unsettledAllWorkspaceMissing) {
      const nextRounds = (verifyTx.reloadFailureRounds ?? 0) + 1;
      const evidence = unsettled.map((id) => ({
        id,
        ev: this.#deps.getRuntimeAuthEvidence?.(id, verifyRes.verifyStartedAt),
      }));
      const runtimeFault = evidence.some(({ ev }) => ev?.state === "runtime-auth-failed");
      // Same session, same failure class under >=2 different targets: the common factor is
      // the session/runtime, not the accounts (ledger is maintained by #reloadAndVerify).
      const repeatedFailure = Object.values(verifyTx.sessionFailureLedger ?? {}).some((entries) => {
        const targetsByReason = new Map<string, Set<string>>();
        for (const entry of entries) {
          let targets = targetsByReason.get(entry.reason);
          if (!targets) { targets = new Set(); targetsByReason.set(entry.reason, targets); }
          targets.add(entry.target);
        }
        return [...targetsByReason.values()].some((targets) => targets.size >= 2);
      });

      // (a) Runtime/credential-storage fault: stop switching, exclude nothing, stay recoverable.
      if (runtimeFault || repeatedFailure) {
        for (const id of unsettled) {
          outcomes[id] = {
            email: outcomes[id]?.email ?? null,
            verified: false,
            reason: runtimeFault ? "runtime-auth-failed" : (outcomes[id]?.reason ?? "reload-failed"),
          };
        }
        await saveRecovery({
          ...verifyTx,
          phase: "recovery",
          outcomes,
          reloadFailureRounds: 0,
          partialRecoveryRounds: 0,
          detail: runtimeFault
            ? "运行时未能登录任何账号（凭据存储或运行时故障），已停止换号且未排除任何账号。请检查本机凭据存储后重试恢复。"
            : "同一会话在不同账号下重复出现同类恢复失败，判定为会话或运行时问题，已停止换号且不再排除账号。请重试恢复或跳过异常会话。",
        });
        return "stop";
      }

      // (b) Account-level evidence only: login email mismatch or structured account auth
      // errors (invalid_grant / banned / validation) may exclude the target account.
      const accountAuthError = evidence.some(({ ev }) => ev?.state === "account-auth-error");
      if (hasLoginMismatch || accountAuthError) {
        return escalate({
          reasonCode: "target-auth-failed",
          detail: hasLoginMismatch ? "新账号登录核验失败。" : "运行时报告目标账号级鉴权错误（invalid_grant/封禁/需验证），判定为目标账号异常。",
          nextRounds,
        });
      }

      // (c) Account verified healthy (runtime authenticated as the target) but sessions still
      // fail: bounded retries, then isolate the sessions — never exclude the account.
      const accountVerified = evidence.length > 0 &&
        evidence.every(({ ev }) => ev?.state === "authenticated" && sameEmail(ev.email, verifyTx.targetEmail));
      if (accountVerified) {
        if (nextRounds < MAX_POST_WRITE_RELOAD_ROUNDS) {
          await saveRecovery({
            ...verifyTx,
            phase: "recovery",
            outcomes,
            reloadFailureRounds: nextRounds,
            partialRecoveryRounds: 0,
            detail: "新账号本身已核验登录成功，会话恢复尚未完成，将自动重试一次；仍失败则仅隔离异常会话，不排除账号。",
          });
          return "stop";
        }
        for (const id of unsettled) {
          outcomes[id] = { email: verifyTx.targetEmail, verified: false, skipped: true, reason: "session-reload-failed" };
        }
        await this.#settleSwitchSuccess(
          verifyTx,
          outcomes,
          `新账号核验登录成功；${unsettled.length} 个会话恢复失败已自动隔离，不影响账号与其他会话使用。`,
        );
        return "stop";
      }

      // (d) No conclusive evidence: bounded retries, then a recoverable stop WITHOUT excluding
      // the account — exclusion requires account-level evidence (v0.7.13 incident contract).
      if (nextRounds < MAX_POST_WRITE_RELOAD_ROUNDS) {
        await saveRecovery({
          ...verifyTx,
          phase: "recovery",
          outcomes,
          reloadFailureRounds: nextRounds,
          partialRecoveryRounds: 0,
          detail: "新账号会话尚未就绪，将自动重试一次；若仍失败且无账号级证据，将停止换号等待核对，不排除账号。",
        });
        return "stop";
      }
      await saveRecovery({
        ...verifyTx,
        phase: "recovery",
        outcomes,
        reloadFailureRounds: nextRounds,
        partialRecoveryRounds: 0,
        detail: "会话连续多次未能就绪，且没有证据表明目标账号本身异常；已停止换号，未排除任何账号。请人工核对本机登录与凭据存储后重试恢复，或跳过异常会话。",
      });
      return "stop";
    }

    if (verifiedCount > 0 && unsettled.length > 0) {
      const nextPartialRounds = isRecoveryRetry ? (verifyTx.partialRecoveryRounds ?? 0) + 1 : 0;
      if (nextPartialRounds < MAX_PARTIAL_RECOVERY_ROUNDS) {
        await saveRecovery({
          ...verifyTx,
          phase: "recovery",
          outcomes,
          reloadFailureRounds: 0,
          partialRecoveryRounds: nextPartialRounds,
          detail: `已核对 ${verifiedCount} 个健康会话并恢复其消息发送；其余 ${unsettled.length} 个异常会话将自动重试恢复。`,
        });
        return "stop";
      }

      // Bounded retries exhausted: auto-isolate every wedged session that is NOT still running
      // inside a live old-account bridge. Sessions whose deletion could not be confirmed because
      // of a transient list/fetch failure stay unsettled so the prune path can remove them on a
      // clean read (transient failures must never prune or wedge recovery).
      const uncertain = new Set(verifyRes.uncertainIds);
      for (const id of unsettled) {
        if (uncertain.has(id)) continue;
        const b = this.#deps.bridges().find((bridge) => bridge.agentId === id);
        if (!(b && b.ready && b.email && !sameEmail(b.email, verifyTx.targetEmail))) {
          outcomes[id] = { email: outcomes[id]?.email ?? null, verified: false, skipped: true, reason: outcomes[id]?.reason ?? "reload-failed" };
        }
      }
      if (verifyTx.ids.every((id) => outcomes[id]?.verified || outcomes[id]?.skipped)) {
        const skippedCount = verifyTx.ids.filter((id) => outcomes[id]?.skipped).length;
        await this.#settleSwitchSuccess(
          verifyTx,
          outcomes,
          `已切换账号并核对 ${verifiedCount} 个有效会话；${skippedCount} 个异常会话已自动隔离，不影响其他会话使用。`,
        );
        return "stop";
      }
      const hasOldAccountBridge = unsettled.some((id) => {
        const b = this.#deps.bridges().find((bridge) => bridge.agentId === id);
        return Boolean(b && b.ready && b.email && !sameEmail(b.email, verifyTx.targetEmail));
      });
      await saveRecovery({
        ...verifyTx,
        phase: "recovery",
        outcomes,
        reloadFailureRounds: 0,
        partialRecoveryRounds: nextPartialRounds,
        detail: hasOldAccountBridge
          ? "部分会话仍运行在旧账号进程中，请关闭或手动重启这些会话；其余已核对会话可正常使用。"
          : "部分会话尚未完成新账号核验，将自动重试恢复。",
      });
      return "stop";
    }
    return "stop";
  }

  /**
   * R84 必修-4 + 修复引入-2 + 修复引入-4：
   * 启动恢复核验前先按 r2-4 等在飞回合自然结束，先裁剪归档/关闭会话，再把裁剪结果作为
   * 第一类 3 s 入口提交（reloading）的 apply 基础；信任 "target" 只在该入口提交成功后发布。
   * 入口失败抛错：调用方（maybeAutoRecover）捕获后保持原 recovery 账本/旧投影并释放锁。
   */
  async #commitRecoveryReloadEntry(tx: SwitchTransaction): Promise<{ tx: SwitchTransaction; uncertainIds: string[] }> {
    if (this.#isDegradedRecoveryTx(tx.id)) {
      await this.#waitForDegradedNaturalIdle(tx.id);
      if (this.#disposed) throw new Error("插件正在停止。");
    }
    const outcomes: SwitchTransaction["outcomes"] = structuredClone(tx.outcomes);
    const pruneRes = await this.#pruneInactiveTxIds(tx, outcomes);
    const prunedBase: SwitchTransaction = { ...pruneRes.tx, outcomes };
    if (this.#disposed) throw new Error("插件正在停止。");
    const committed = await this.#commitOrThrow<SwitchTransaction>({
      id: tx.id,
      from: ["recovery"],
      apply(draft, live) {
        if (!live) return prunedBase;
        const next: SwitchTransaction = {
          ...live,
          ...prunedBase,
          id: live.id,
          phase: "reloading",
          outcomes: structuredClone(outcomes),
          detail: "正在重新核对会话并恢复新账号。",
        };
        draft.transaction = next;
        return next;
      },
    }, "entry", true, { trust: "target" });
    return { tx: committed.tx ?? prunedBase, uncertainIds: [...pruneRes.uncertainIds] };
  }

  async retryRecovery(): Promise<void> {
    const token = this.#reserve("当前有切换操作正在进行。", "当前有切换操作正在进行。");
    let handedOff = false;
    try {
      const tx = this.transaction;
      if (!tx || tx.phase !== "recovery") throw new Error("当前没有需要恢复的切换。");

      const current = await this.#deps.readCurrentEmail(true);
      if (this.#disposed || !this.#ownsReservation(token) || this.transaction?.id !== tx.id || this.transaction.phase !== "recovery") {
        throw new Error("当前有切换操作正在进行。");
      }
      if (this.#isDegradedRecoveryTx(tx.id)) {
        await this.#waitForDegradedNaturalIdle(tx.id);
        if (this.#disposed) throw new Error("插件正在停止。");
      }
      const targetExcluded = Boolean(tx.excludedAccountIds?.includes(tx.accountId));
      if (sameEmail(current, tx.targetEmail) && !targetExcluded) {
        // 凭据/当前登录已核验为目标账号：先裁剪归档会话，再由第一类入口提交 reloading 并原子发布 target 信任/白名单。
        const preparedReload = await this.#commitRecoveryReloadEntry(tx);
        if (this.#disposed || !this.#ownsReservation(token)) throw new Error("当前有切换操作正在进行。");
        void this.#startJob(() => this.#recoverPostWriteReload(preparedReload.tx, { uncertainIds: preparedReload.uncertainIds }), token);
        handedOff = true;
        return;
      }

      if (targetExcluded) {
        this.#cancelRequested = false;
        const fallbackCommit = await this.#commitOrThrow<SwitchTransaction>({
          id: tx.id,
          from: ["recovery"],
          apply(draft, live) {
            if (!live) return tx;
            const next: SwitchTransaction = {
              ...live,
              ...(tx.softSwitch ? { allowInterrupt: true } : {}),
              phase: "draining",
              detail: "正在重新评估可用备用账号并继续切号。",
            };
            draft.transaction = next;
            return next;
          },
        }, "entry", true, { trust: current === null ? "unknown" : "other" });
        const resumingFallback = fallbackCommit.tx ?? tx;
        if (this.#disposed || !this.#ownsReservation(token)) throw new Error("当前有切换操作正在进行。");
        void this.#startJob(() =>
          this.#escalateTargetFailureFromRecovery(resumingFallback, "原目标账号切号失败。", "recovery-fallback", current),
          token,
        );
        handedOff = true;
        return;
      }

      if (sameLogin(current, tx.priorEmail) || current === null) {
        const reset: SwitchTransaction = {
          ...tx,
          priorEmail: current,
          ...(tx.softSwitch ? { allowInterrupt: true } : {}),
          phase: "draining",
          attemptCount: (tx.attemptCount ?? 1) + 1,
          detail: "正在重新核对会话并继续切号。",
        };
        this.#cancelRequested = false;
        const resetCommit = await this.#commitOrThrow<SwitchTransaction>({
          id: tx.id,
          from: ["recovery"],
          apply(draft, live) {
            if (!live) return reset;
            const next: SwitchTransaction = { ...live, ...reset, id: live.id };
            draft.transaction = next;
            return next;
          },
        }, "entry", true, { trust: current === null ? "unknown" : "other" });
        const committedReset = resetCommit.tx ?? reset;
        if (this.#disposed || !this.#ownsReservation(token)) throw new Error("当前有切换操作正在进行。");
        void this.#startJob(() => this.#runSwitch(committedReset), token);
        handedOff = true;
        return;
      }
      throw new Error("当前本机登录既不是原账号也不是目标账号，请重新选择目标账号。");
    } finally {
      if (!handedOff) this.#releaseReservation(token);
    }
  }

  /**
   * Manual safe escape hatch: marks still-unverified sessions as skipped and unlocks sending,
   * but only while the machine is genuinely logged into the target account and no anomalous
   * session is still running inside an old-account bridge process.
   */
  async skipUnverifiedRecovery(operationId?: string): Promise<void> {
    const token = this.#reserve("当前有切换操作正在进行。", "当前有切换操作正在进行。");
    try {
      const tx = this.transaction;
      if (!tx || tx.phase !== "recovery") throw new Error("当前没有需要恢复的切换。");
      if (operationId && tx.id !== operationId) throw new Error("切换操作已变化，请刷新后重试。");

      const current = await this.#deps.readCurrentEmail(true);
      if (this.#disposed || !this.#ownsReservation(token) || this.transaction?.id !== tx.id || this.transaction.phase !== "recovery") {
        throw new Error("当前有切换操作正在进行。");
      }
      if (this.#isDegradedRecoveryTx(tx.id)) {
        await this.#waitForDegradedNaturalIdle(tx.id);
        if (this.#disposed) throw new Error("插件正在停止。");
        if (!this.#ownsReservation(token) || this.transaction?.id !== tx.id || this.transaction.phase !== "recovery") {
          throw new Error("当前有切换操作正在进行。");
        }
      }
      if (!sameEmail(current, tx.targetEmail) || tx.excludedAccountIds?.includes(tx.accountId)) {
        throw new Error("当前本机登录尚未切换到目标账号，无法直接跳过恢复。");
      }

      const outcomes: SwitchTransaction["outcomes"] = { ...tx.outcomes };
      const pruneRes = await this.#pruneInactiveTxIds(tx, outcomes);
      const currentTx = pruneRes.tx;
      if (this.#disposed || !this.#ownsReservation(token) || this.transaction?.id !== tx.id || this.transaction.phase !== "recovery") {
        throw new Error("当前有切换操作正在进行。");
      }

      const unsettled = currentTx.ids.filter((id) => !outcomes[id]?.verified && !outcomes[id]?.skipped);
      for (const id of unsettled) {
        const b = this.#deps.bridges().find((bridge) => bridge.agentId === id);
        if (b && b.ready && b.email && !sameEmail(b.email, currentTx.targetEmail)) {
          throw new Error("仍有异常会话运行在旧账号进程中，请先关闭或重启这些会话后再解锁。");
        }
      }

      for (const id of unsettled) {
        const prev = outcomes[id];
        outcomes[id] = { email: prev?.email ?? null, verified: false, skipped: true, reason: prev?.reason ?? "skipped-by-user" };
      }

      // 恢复核验确认当前=目标：目标信任随 ready 落定提交成功原子发布；耗尽走任务失败 EnterRecovery。
      try {
        await this.#settleSwitchSuccess(currentTx, outcomes, "已跳过异常会话并恢复本机消息发送。", "target");
      } catch (error) {
        if (error instanceof SwitchCanceledAfterRetry) throw error;
        await this.#handleJobFailure(error);
      }
    } finally {
      this.#releaseReservation(token);
    }
  }

  /**
   * One-key manual reload confirmation: after the user reloads a skipped/isolated session via
   * the session panel and its bridge reports the target account, flip its outcome to verified
   * so the red badge and skip notice clear immediately. Never touches verified outcomes and
   * only runs while the transaction is ready and the machine is genuinely on the target account.
   */
  async markSessionReloaded(agentId: string, email: string): Promise<void> {
    if (this.#disposed || this.#job || this.#reservation) return;
    const tx = this.transaction;
    if (!tx || tx.phase !== "ready") return;
    const outcome = tx.outcomes[agentId];
    if (!outcome || outcome.verified) return;
    if (!sameEmail(email, tx.targetEmail)) return;
    const token = this.#reserve("当前有切换操作正在进行。", "当前有切换操作正在进行。");
    try {
      const current = await this.#deps.readCurrentEmail(false).catch(() => null);
      if (this.#disposed || !this.#ownsReservation(token)) return;
      if (!sameEmail(current, tx.targetEmail)) return;
      // 例外：ready 后人工重载核验回写失败即吞、不改状态、不进三类、不触发恢复；仅脱敏日志并清提示。
      try {
        const result = await this.#deps.state.commitTransaction({
          id: tx.id,
          from: ["ready"],
          apply(draft, live) {
            if (live && live.id === tx.id && live.phase === "ready" && live.outcomes[agentId] && !live.outcomes[agentId].verified) {
              draft.transaction = { ...live, outcomes: { ...live.outcomes, [agentId]: { email, verified: true } } };
            }
          },
        });
        if (!result.ok) {
          console.error("[antigravity-accounts] markSessionReloaded state write failed (ignored): " + safeJobErrorMessage(result.error ?? new Error(result.reason)));
        }
      } catch (error) {
        console.error("[antigravity-accounts] markSessionReloaded state write failed (ignored): " + safeJobErrorMessage(error));
      }
      this.#persistenceNotice = null;
      this.#deps.onChanged?.();
    } finally {
      this.#releaseReservation(token);
    }
  }

  async maybeAutoRecover(): Promise<void> {
    if (this.#disposed || this.#job || this.#reservation) return;
    const tx = this.transaction;
    if (!tx || tx.phase !== "recovery") return;
    const now = this.#now();
    if (this.#recoveryAttempts.txId !== tx.id) {
      this.#recoveryAttempts = { txId: tx.id, count: 0, nextAt: 0 };
    }
    if (now < this.#recoveryAttempts.nextAt) return;
    // 必修-1（r2-4）：仅对降级开闸后迟到重读的同一事务生效。在飞回合自然结束前只延后本轮自动恢复，
    // 不占单飞锁、不推进 recoveryAttempts 退避、不写账本，更不 cancel/reload 加速；下一轮 tick 再来。
    if (this.#isDegradedRecoveryTx(tx.id) && await this.#hasInflightNaturalTurns()) return;
    // Synchronous single-flight reservation BEFORE the first await (forced credential read).
    const token = this.#reserve("插件正在停止。", "当前切换操作正在进行。");
    let handedOff = false;
    try {
      let current: string | null;
      try {
        current = await this.#deps.readCurrentEmail(true);
      } catch {
        return;
      }
      if (this.#disposed || !this.#ownsReservation(token) || this.transaction?.id !== tx.id || this.transaction.phase !== "recovery") return;
      const targetExcluded = Boolean(tx.excludedAccountIds?.includes(tx.accountId));
      this.#recoveryAttempts.count++;
      const attempt = this.#recoveryAttempts.count;
      // Keep 10s/20s/30s for the first three attempts, then back off exponentially (60s/120s/240s,
      // capped at 5m) so a wedged recovery cannot spam daemon.log at a fixed high frequency.
      this.#recoveryAttempts.nextAt = now + (attempt <= 3
        ? 10_000 * attempt
        : Math.min(300_000, 30_000 * (2 ** (attempt - 3))));

      if (sameEmail(current, tx.targetEmail) && !targetExcluded) {
        // 必修-4 + 引入-2/4：先裁剪归档会话，再以第一类入口提交 reloading；target 信任仅随成功提交发布。
        let preparedReload: { tx: SwitchTransaction; uncertainIds: string[] };
        try {
          preparedReload = await this.#commitRecoveryReloadEntry(tx);
        } catch {
          return;
        }
        if (this.#disposed || !this.#ownsReservation(token)) return;
        const job = this.#startJob(() => this.#recoverPostWriteReload(preparedReload.tx, { uncertainIds: preparedReload.uncertainIds }), token);
        handedOff = true;
        await job;
        return;
      }

      if (targetExcluded) {
        if (!this.#deps.electFallbackTarget) return;
        this.#cancelRequested = false;
        // 必修-4：备用选举仍在单飞锁内采样；仅当确实选出有效 fallback 时，escalate 的首个 draining 提交才走第一类 3 s
        // 入口边界并随提交成功原子切换信任。没有 fallback 时保持原 recovery 账本/详情不变（不预写 draining）。
        const job = this.#startJob(() =>
          this.#escalateTargetFailureFromRecovery(
            tx,
            "原目标账号切号失败。",
            "auto-recovery-fallback",
            current,
            true,
            "entry",
          ),
          token,
        );
        handedOff = true;
        await job;
        return;
      }

      if (sameLogin(current, tx.priorEmail) || current === null) {
        const reset: SwitchTransaction = {
          ...tx,
          priorEmail: current,
          ...(tx.softSwitch ? { allowInterrupt: true } : {}),
          phase: "draining",
          attemptCount: (tx.attemptCount ?? 1) + 1,
          detail: "正在自动重新执行切号流程。",
        };
        this.#cancelRequested = false;
        // 自动恢复重开切号的首个提交属第一类：3 s 失败预算，失败保留 recovery 原账本/提示，不自动起跑。
        const resetCommit = await this.#commit<SwitchTransaction>({
          id: tx.id,
          from: ["recovery"],
          apply(draft, live) {
            if (!live) return reset;
            const next: SwitchTransaction = { ...live, ...reset, id: live.id };
            draft.transaction = next;
            return next;
          },
        }, "entry", true, { trust: current === null ? "unknown" : "other" });
        if (!resetCommit.ok || this.#disposed || !this.#ownsReservation(token)) return;
        const committedReset = resetCommit.tx ?? reset;
        const job = this.#startJob(() => this.#runSwitch(committedReset), token);
        handedOff = true;
        await job;
      }
    } finally {
      if (!handedOff) this.#releaseReservation(token);
    }
  }

  #startJob(fn: () => Promise<void>, token?: symbol): Promise<void> {
    // AG-05: an entry may only start a job while holding the single-flight reservation, and the
    // reservation is handed over to #job atomically in this synchronous section.
    if (token !== undefined && this.#reservation !== token) throw new Error("切换单飞令牌已失效。");
    this.#afterJobResume = null;
    // R84-r2：未落账中断 carry 只属于当前 job；新 job 启动时先从干净状态开始，绝不跨 job 残留。
    this.#pendingInterruptCarry = null;
    // G3-01: uniform top-level guard for #runSwitch and every recovery job. An unexpected failure
    // (e.g. a state-write rejection) must never escape through the `void #startJob(...)` entries as
    // an unhandledRejection that crashes the plugin worker; it falls to a recoverable transaction.
    // AG-05: start the body on a microtask so #job is already assigned before any job code runs.
    const job = Promise.resolve().then(fn)
      .catch((error) => error instanceof SwitchCanceledAfterRetry ? undefined : this.#handleJobFailure(error))
      .finally(() => {
        this.#pendingInterruptCarry = null;
        if (this.#job === job) this.#job = null;
        this.#deps.onChanged?.();
        const target = this.#afterJobResume;
        this.#afterJobResume = null;
        if (target && !this.#disposed) {
          void this.processResumes(target === "all" ? undefined : target).catch(() => undefined);
        }
      });
    this.#job = job;
    if (token !== undefined && this.#reservation === token) this.#reservation = null;
    // R37: job start is a guard-relevant transition (inFlight flips true) even before the first
    // phase save; refresh observers immediately.
    this.#deps.onChanged?.();
    return job;
  }

  // G3-01: settle a failed job into a recoverable state. Never rejects itself (it is the job's last
  // catch). If the recovery persist also fails, keep the recoverable transaction in memory and log.
  async #handleJobFailure(error: unknown): Promise<void> {
    try {
      if (error instanceof SwitchCanceledAfterRetry) return;
      console.error("[antigravity-accounts] switch job unexpected failure: " + safeJobErrorMessage(error));
      const tx = this.transaction;
      if (!tx || tx.phase === "ready" || tx.phase === "canceled") {
        if (this.#clearSaveNotice()) this.#deps.onChanged?.();
        return;
      }
      const detail = "切号任务意外中断，已转入可恢复态，将自动重试。";
      const pendingCarry = this.#pendingInterruptCarry;
      const result = await this.#commit<SwitchTransaction>({
        id: tx.id,
        from: ["draining", "switching", "reloading", "resuming", "recovery"],
        apply(draft, current) {
          if (!current) return tx;
          // canceled 自身失败或 InterruptForDrain progress 耗尽进入第三类：只要 carry 属于当前事务，
          // 必须把已真实 cancelAgent 的 ids/interruptedIds/originalNativeIds 与去重 pendingResumes 原子并入 recovery。
          const withCarry = pendingCarry && pendingCarry.txId === current.id
            ? mergeInterruptCarryIntoDraft(draft, current, pendingCarry.carry, pendingCarry.confirmOnRecovery)
            : current;
          const recovery: SwitchTransaction = { ...withCarry, phase: "recovery", detail };
          draft.transaction = recovery;
          return recovery;
        },
      }, "recovery");
      if (!result.ok) {
        console.error("[antigravity-accounts] recovery state persist failed: " + safeJobErrorMessage(result.error ?? new Error(result.reason)));
        if (this.#clearSaveNotice()) this.#deps.onChanged?.();
      } else {
        // 第三类 recovery 提交成功即已落账 carry；立即清空，后续恢复/取消只读已提交账本。
        this.#pendingInterruptCarry = null;
      }
    } catch (persistError) {
      console.error("[antigravity-accounts] recovery state persist failed: " + safeJobErrorMessage(persistError));
      if (this.#clearSaveNotice()) this.#deps.onChanged?.();
      // The failure handler must never become a new unhandledRejection source.
    }
  }

  #triggerResumes(target: string[] | "all"): void {
    if (this.#job) {
      if (this.#afterJobResume !== "all") {
        if (target === "all") this.#afterJobResume = "all";
        else this.#afterJobResume = [...new Set([...(this.#afterJobResume ?? []), ...target])];
      }
      return;
    }
    if (!this.#disposed) {
      void this.processResumes(target === "all" ? undefined : target).catch(() => undefined);
    }
  }

  async waitSettled(): Promise<SwitchTransaction | null> {
    await this.#job;
    return this.transaction;
  }

  async recordQuotaStop(input: {
    agentId: string;
    turnId: string;
    origin: "quota-error" | "quota-notice";
    nativeIds: string[];
    failedEmail?: string;
    modelId?: string;
    timelineSeqEnd: number;
    lastUserMessageAt?: string;
  }): Promise<void> {
    const createdAt = this.#now();
    try {
      await this.#deps.state.update((draft) => this.#applyQuotaStop(draft, input, createdAt));
    } catch (error) {
      // R2-G3-01: a ledger write failure (corrupt ledger / ENOSPC / Windows rename EPERM) must not
      // lose the registration — spool it durably with the SAME mechanism as gate-blocked prompts
      // and let ingestQuotaStopSpool replay it once the ledger recovers. Without a spool wired
      // (standalone/test use) the historical reject behavior is preserved.
      const spool = this.#deps.quotaStopSpool;
      if (!spool) throw error;
      const write = spool.write ?? ((record: QuotaStopSpoolRecord) => writeQuotaStopSpool(dirname(this.#deps.state.filePath), record));
      const record: QuotaStopSpoolRecord = {
        version: 1,
        kind: "quota-stop",
        agentId: input.agentId,
        turnId: input.turnId,
        origin: input.origin,
        nativeIds: [...new Set(input.nativeIds)],
        ...(input.failedEmail ? { failedEmail: input.failedEmail } : {}),
        ...(input.modelId ? { modelId: input.modelId } : {}),
        timelineSeqEnd: input.timelineSeqEnd,
        ...(input.lastUserMessageAt ? { lastUserMessageAt: input.lastUserMessageAt } : {}),
        createdAt,
        at: this.#now(),
        seq: nextQuotaStopSeq(),
      };
      try {
        await write(record);
      } catch (spoolError) {
        console.error("[antigravity-accounts] quota-stop spool persist failed: " + safeJobErrorMessage(spoolError));
        throw error;
      }
      console.warn("[antigravity-accounts] quota-stop spooled (ledger write failed) " + JSON.stringify({
        agentId: input.agentId, turnId: input.turnId, origin: input.origin,
      }));
      return;
    }
    this.#deps.onChanged?.();
  }

  /**
   * Single registration mutator shared by the live path and the spool replay: sentKeys/turn dedup
   * and the quota-notice → quota-error upgrade make every replay idempotent (R2-G3-01).
   */
  #applyQuotaStop(
    draft: PluginState,
    input: {
      agentId: string;
      turnId: string;
      origin: "quota-error" | "quota-notice";
      nativeIds: readonly string[];
      failedEmail?: string;
      modelId?: string;
      timelineSeqEnd: number;
      lastUserMessageAt?: string;
    },
    createdAt: number,
  ): void {
    const dedup = resumeDedupKey(input.agentId, input.turnId);
    if (draft.sentKeys.includes(dedup)) return;
    const existing = draft.pendingResumes.find((r) => r.agentId === input.agentId && r.turnId === input.turnId);
    if (existing) {
      if (input.origin === "quota-error" && existing.origin !== "quota-error") {
        existing.origin = "quota-error";
        existing.confirmed = true;
      }
      return;
    }
    draft.pendingResumes.push({
      agentId: input.agentId,
      turnId: input.turnId,
      origin: input.origin,
      nativeIds: [...new Set(input.nativeIds)],
      ...(input.failedEmail ? { failedEmail: input.failedEmail } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      timelineSeqEnd: input.timelineSeqEnd,
      ...(input.lastUserMessageAt ? { lastUserMessageAt: input.lastUserMessageAt } : {}),
      createdAt,
      confirmed: input.origin === "quota-error",
      dispatchState: "pending",
      messageId: deterministicResumeMessageId(input.agentId, input.turnId),
    });
  }

  /**
   * R2-G3-01: replay quota-stop registrations spooled during a ledger write-failure window.
   * Mirrors ingestBlockedPrompts: files are acked only after the state update succeeds (or the
   * record dedups against sentKeys/an existing entry); a still-failing ledger keeps the file for
   * the next round. Runs at startup and on every tick, so recovery never waits for a manual action.
   */
  async ingestQuotaStopSpool(): Promise<void> {
    const spool = this.#deps.quotaStopSpool;
    if (!spool || this.#disposed || this.#deps.state.isQuarantined) return;
    let entries: readonly QuotaStopSpoolEntry[];
    try {
      entries = await spool.read();
    } catch {
      return;
    }
    if (!entries.length) return;
    const acked: string[] = [];
    for (const { file, record } of entries) {
      try {
        await this.#deps.state.update((draft) => this.#applyQuotaStop(draft, record, record.createdAt));
        acked.push(file);
      } catch {
        // Ledger still failing: keep the file; the next round re-ingests it (dedup-safe).
      }
    }
    if (acked.length) await spool.ack(acked).catch(() => undefined);
    if (acked.length) this.#deps.onChanged?.();
  }

  /**
   * v0.7.3 defect B: ingest the bridge's durable spool of gate-rejected prompts into the
   * unified `pendingResumes` ledger (origin "gate-blocked"). Idempotent at every crash point:
   * dedup by sentKeys + existing entries, files acked only after the state update succeeds.
   * Runs at startup, on every tick, and before every dispatch round, so registration never
   * waits for settlement while dispatch always does.
   */
  async ingestBlockedPrompts(): Promise<void> {
    const spool = this.#deps.blockedPromptSpool;
    if (!spool || this.#disposed || this.#deps.state.isQuarantined) return;
    let entries: readonly BlockedPromptSpoolEntry[];
    try {
      entries = await spool.read();
    } catch {
      return;
    }
    if (!entries.length) return;
    const acked: string[] = [];
    for (const { file, record } of entries) {
      try {
        if (await this.#recordBlockedPrompt(record)) acked.push(file);
      } catch (error) {
        // R114 F1 backpressure: when merging this record would exceed the pending-ledger budget,
        // keep it (and every later spool file, preserving rejection order) in the durable spool.
        // Earlier acked successes already freed their source files; the tail is re-ingested in a
        // later round once delivery settles older entries and frees encoded ledger space.
        if (isStateCapacityError(error)) break;
        // Other state write failure: keep the file; the next round re-ingests it (dedup-safe).
      }
    }
    if (acked.length) await spool.ack(acked).catch(() => undefined);
  }

  /**
   * Registers one rejected message. Returns true when the record is fully handled (registered,
   * or deduped against sentKeys / an existing entry / the same rejected message already
   * registered under another blockedId). Enrichment from the timeline is best-effort and never
   * blocks registration.
   */
  async #recordBlockedPrompt(record: BlockedPromptSpoolRecord): Promise<boolean> {
    const turnId = gateBlockedTurnId(record.blockedId);
    const dedup = resumeDedupKey(record.agentId, turnId);
    const state = this.#deps.state.current;
    if (state.sentKeys.includes(dedup)) return true;
    if (state.pendingResumes.some((r) => r.agentId === record.agentId && r.turnId === turnId)) return true;
    // R263/R1-M1+M2: stale/clock-rollback judgement is independent of tail availability and always
    // uses the injected clock. TTL boundary is strict: age === TTL is still fresh; any negative age
    // (record timestamp in the future) is clock rollback, never fresh.
    const staleAgeMs = this.#now() - record.at;
    const isClockRollback = staleAgeMs < 0;
    const isStale = staleAgeMs > GATE_BLOCKED_STALE_TTL_MS;

    // R263: authoritative enrichment via the single timeline format authority. Classic
    // user_message entries and Paseo 0.23.x cross-session notification tool_call entries
    // (agent_errored/agent_finished/agent_message/agent_closed, detail plain_text, trailing
    // <paseo-message .../> tag) are located identically. We find the LAST match whose turn was
    // NOT consumed (a rejected turn fails without output). Its seqEnd is the "newer than"
    // boundary for redelivery detection; its timeline message id detects a same-id re-send.
    let timelineSeqEnd = 0;
    let originalMessageId: string | undefined;
    let matchedTurnId: string | undefined;
    let modelId: string | undefined;
    const tailOptions: TimelineTailOptions = record.text
      ? {
          // R220/S-B2: search back across bounded pages until the rejected message's own
          // unconsumed timeline entry is found (it may sit pages before a tool-heavy tail).
          evidence: (window) => window.entries.some((entry) =>
            Boolean(entry.turnId) &&
            matchesBlockedPromptTimelineEntry(entry, record.text) &&
            !timelineTurnConsumed(window, entry.turnId!, entry.seqEnd)),
        }
      : { evidence: () => true };
    const tail = await this.#deps.fetchTailTimeline(record.agentId, tailOptions).catch(() => null);
    if (tail?.agent && !tail.agent.archivedAt) {
      modelId = tail.agent.model ?? undefined;
      if (record.text) {
        for (let i = tail.entries.length - 1; i >= 0; i--) {
          const entry = tail.entries[i]!;
          if (!entry.turnId || !matchesBlockedPromptTimelineEntry(entry, record.text)) continue;
          if (timelineTurnConsumed(tail, entry.turnId, entry.seqEnd)) continue;
          timelineSeqEnd = entry.seqEnd;
          originalMessageId = timelineEntryMessageId(entry);
          matchedTurnId = entry.turnId;
          break;
        }
      }
    }

    // R263/R1-M1+M2 stale / clock-rollback blocked-prompts spool guard (injected clock only;
    // never Date.now()). It is evaluated before any synthetic skip or registration:
    // - stale or clock rollback with unavailable/truncated timeline: strict fail-closed, keep the
    //   durable spool (return false) so a later complete read decides; never register/ack/send;
    // - complete timeline: archived/gone or real consumed progress after the rejection -> one
    //   sanitized ids-only log + ack cleanup without sending; completely idle -> manual-review
    //   needs-user-check + gateUndeliverable with the stale or rollback-specific message.
    let manualReviewError: string | undefined;
    if (isStale || isClockRollback) {
      if (!tail || isTimelineTruncated(tail)) return false;
      const archivedOrGone = !tail.agent || Boolean(tail.agent.archivedAt);
      let progressed = false;
      if (!archivedOrGone) {
        if (matchedTurnId) progressed = hasNewActivityAfterTurn(tail, matchedTurnId);
        if (!progressed) {
          // Boundary not located (e.g. the rejected entry's turn was already consumed): any real
          // consumed turn output timestamped after the rejection proves the session moved on.
          for (const entry of tail.entries) {
            if (!entry.turnId || !isTurnOutputEntry(entry)) continue;
            const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
            if (Number.isFinite(timestamp) && timestamp > record.at) { progressed = true; break; }
          }
        }
      }
      if (archivedOrGone || progressed) {
        console.warn("[antigravity-accounts] gate-blocked stale dropped " + JSON.stringify({
          agentId: gateBlockedLogId(record.agentId), blockedId: gateBlockedLogId(record.blockedId), ageMs: staleAgeMs,
        }));
        this.#deps.onChanged?.();
        return true;
      }
      manualReviewError = isClockRollback ? GATE_BLOCKED_ROLLBACK_ERROR : GATE_BLOCKED_STALE_IDLE_ERROR;
    }

    // R37 (dispatch 107-C) defense in depth: a gate-rejected synthetic goal continuation/relay
    // (session-workbench's own automatic resume message) must NEVER enter the redelivery queue —
    // after the switch the goal engine re-evaluates the authoritative snapshot and resumes on
    // demand, so blind verbatim redelivery would duplicate or race the switch plugin's resume.
    // Ack the spool file (fully consumed) and log one sanitized line (ids only, no text/email).
    // 派单 109-B（F2）：messageId 前缀主判别 + 文本双行前缀兜底（时间线未落定/读取失败/
    // 无未消费匹配时 originalMessageId=undefined 的真实最坏时序），命中任一即 ack+skip。
    const matchedByMessageId = Boolean(originalMessageId) &&
      SYNTHETIC_GOAL_RESUME_PREFIXES.some((prefix) => originalMessageId!.startsWith(prefix));
    const matchedByText = !matchedByMessageId && isSyntheticGoalResumeText(record.text);
    if (matchedByMessageId || matchedByText) {
      console.warn("[antigravity-accounts] gate-blocked skipped synthetic goal continuation " + JSON.stringify({
        agentId: gateBlockedLogId(record.agentId), blockedId: gateBlockedLogId(record.blockedId), matchedBy: matchedByMessageId ? "messageId" : "text",
      }));
      this.#deps.onChanged?.();
      return true;
    }

    // R220/S-B2 fail-closed: a protection-budget-truncated window could not authoritatively
    // locate the rejected message boundary. Never fabricate timelineSeqEnd=0 / drop the
    // original messageId dedup boundary; keep the durable spool record for a later round
    // (ingestBlockedPrompts only acks when this returns true).
    if (record.text && isTimelineTruncated(tail) && timelineSeqEnd === 0 && originalMessageId === undefined) {
      return false;
    }

    // R263: pendingResumeSchema.originalMessageId is bounded at 256 (same as turnId). Only write
    // the id when it fits; an overlong provider id still registers via timelineSeqEnd + text.
    const safeOriginalMessageId = originalMessageId && originalMessageId.length <= GATE_BLOCKED_ORIGINAL_ID_MAX
      ? originalMessageId
      : undefined;

    // Two spool records describing the SAME rejected message (e.g. the host retried one send
    // while gated) are deduped by authoritative timeline identity inside the atomic state
    // update below, never by guesswork.

    const oversized = record.text.length > GATE_BLOCKED_TEXT_MAX;
    const undeliverable = oversized || record.text.length === 0 || manualReviewError !== undefined;
    const registered = await this.#deps.state.update((draft): { next: typeof draft; result: boolean } | void => {
      if (draft.sentKeys.includes(dedup)) return;
      if (draft.pendingResumes.some((r) => r.agentId === record.agentId && r.turnId === turnId)) return;
      const sameMessage = draft.pendingResumes.some((r) =>
        r.agentId === record.agentId && r.origin === "gate-blocked" && (
          (Boolean(safeOriginalMessageId) && r.originalMessageId === safeOriginalMessageId) ||
          (timelineSeqEnd > 0 && r.timelineSeqEnd === timelineSeqEnd && r.text === record.text)
        ));
      if (sameMessage) return;
      draft.pendingResumes.push({
        agentId: record.agentId,
        turnId,
        origin: "gate-blocked",
        nativeIds: record.sessionId ? [record.sessionId] : [],
        ...(modelId ? { modelId } : {}),
        timelineSeqEnd,
        createdAt: record.at,
        confirmed: true,
        dispatchState: undeliverable ? "needs-user-check" : "pending",
        messageId: deterministicResumeMessageId(record.agentId, turnId),
        text: record.text.slice(0, GATE_BLOCKED_TEXT_MAX),
        gateSeq: record.seq,
        ...(safeOriginalMessageId ? { originalMessageId: safeOriginalMessageId } : {}),
        ...(undeliverable ? {
          gateUndeliverable: true,
          lastError: oversized
            ? "闸门拒绝的消息超出自动补发长度上限，请人工核对原文后补发。"
            : record.text.length === 0
              ? "闸门拒绝的消息不含可补发的文本内容，请人工核对后补发。"
              : manualReviewError ?? GATE_BLOCKED_STALE_IDLE_ERROR,
        } : {}),
      });
      return { next: draft, result: true };
    }, { maxBytes: PENDING_LEDGER_BUDGET_BYTES, maxPendingResumes: PENDING_LEDGER_BUDGET_ENTRIES });
    if (registered && !undeliverable) {
      console.warn("[antigravity-accounts] gate-blocked registered " + JSON.stringify({
        agentId: gateBlockedLogId(record.agentId), blockedId: gateBlockedLogId(record.blockedId), method: record.method, bytes: record.text.length,
      }));
    }
    this.#deps.onChanged?.();
    return true;
  }

  /**
   * Confirms or discards unconfirmed `quota-notice` entries once a fresh quota reading proves or
   * disproves exhaustion. Notices are retained PER ACCOUNT: newer turns in a continuously running
   * session no longer flush them (expiry is handled by the state-store TTL, archived/deleted
   * agents and explicit disproof below). Turn-level resume dedup is unchanged.
   * A stale cache must never veto live verification: when the cache cannot decide, a bounded
   * live read runs; if that read fails the notice is kept for the next cycle.
   */
  async reconcileQuotaNotices(activeEmail: string | null): Promise<void> {
    const notices = this.#deps.state.current.pendingResumes.filter((r) => r.origin === "quota-notice" && !r.confirmed);
    if (!notices.length) return;
    for (const notice of notices) {
      // Only the live agent snapshot is consumed here; the first bounded page already carries it.
      const tail = await this.#deps.fetchTailTimeline(notice.agentId, { evidence: () => true }).catch(() => null);
      if (!tail?.agent) {
        // R220/S-B2 fail-closed: truncated window without a snapshot is unknown, not archived.
        if (tail && isTimelineTruncated(tail)) continue;
        await this.#removePending(notice.agentId, notice.turnId, true);
        continue;
      }
      if (tail.agent.archivedAt) {
        await this.#removePending(notice.agentId, notice.turnId, true);
        continue;
      }
      const sourceEmail = notice.failedEmail ?? activeEmail;
      const sourceAcct = this.#deps.getAccountByEmail(sourceEmail);
      if (!sourceAcct || sourceAcct.needsAuth) continue;
      const modelId = tail.agent.model ?? notice.modelId;
      const now = this.#now();
      const cached = this.#deps.getCachedQuota(sourceAcct.id);
      let verdict = cached ? this.#noticeVerdict(cached, modelId, notice.createdAt, now) : "unknown";
      let quota = cached;
      if (verdict === "unknown") {
        const fresh = await this.#deps.fetchFreshQuota(sourceAcct.id).catch(() => undefined);
        if (fresh) {
          quota = fresh;
          verdict = this.#noticeVerdict(fresh, modelId, notice.createdAt, now);
        }
      }
      if (!quota || verdict === "unknown") continue;
      if (verdict === "confirmed") {
        await this.#deps.state.update((draft) => {
          const item = draft.pendingResumes.find((r) => r.agentId === notice.agentId && r.turnId === notice.turnId);
          if (item) item.confirmed = true;
        });
        // R37: a freshly confirmed notice joins pendingResumeAgentIds — refresh the guard file.
        this.#deps.onChanged?.();
      } else {
        // A fresh healthy reading observed after the notice disproves it.
        await this.#removePending(notice.agentId, notice.turnId, true);
      }
    }
  }

  #noticeVerdict(quota: NormalizedAccountQuota, modelId: string | undefined, noticeCreatedAt: number, now: number): "confirmed" | "disproved" | "unknown" {
    const groupId = resolveGroupForModel(modelId, quota.groups);
    const grp = groupId ? quota.groups.find((g) => g.groupId === groupId) : undefined;
    if (!grp) return "unknown";
    const fresh = [grp.w5h, grp.weekly].filter((w): w is WindowReading & { remaining: number } =>
      w !== null && isWindowUsable(w, now, ACTIVE_FRESH_MAX_AGE_MS) && w.observedAt >= noticeCreatedAt - 10_000);
    if (!fresh.length) return "unknown";
    return fresh.some((w) => w.remaining <= QUOTA_NOTICE_CONFIRM_THRESHOLD) ? "confirmed" : "disproved";
  }

  /**
   * Processes eligible confirmed `pendingResumes` as well as reconciling `dispatched` / `prepared` resumes.
   * Serializes concurrent calls so explicit `processResumes()` callers settle deterministically.
   */
  async processResumes(onlyAgentIds?: readonly string[]): Promise<void> {
    // G3-02: loop-recheck so that several callers awaiting the SAME in-flight round resume strictly
    // one at a time. With a single `if`, two waiters queued on the same round both created their own
    // run after it settled (overlapping rounds). The while re-checks after every await: once a waiter
    // creates the next run, later waiters see it and queue behind it instead of starting a parallel run.
    while (this.#resumePromise) {
      await this.#resumePromise.catch(() => undefined);
    }
    // The check-and-set of #resumePromise MUST stay synchronous (no awaits between the loop exit
    // and the assignment below), or concurrent callers dispatch the same entry twice.
    // v0.7.3 defect B: ingestion runs INSIDE the serialized round — registration never waits
    // for settlement, and every dispatch path (tick, post-settlement trigger, manual RPC) sees
    // the same unified ledger.
    const run = (async () => {
      if (this.#disposed || this.#deps.state.isQuarantined) return;
      await this.ingestBlockedPrompts().catch(() => undefined);
      if (this.#disposed || this.#job) return;
      const tx = this.transaction;
      if (tx && !["ready", "canceled"].includes(tx.phase)) return;
      const pendingAll = this.#deps.state.current.pendingResumes.filter((r) =>
        (!onlyAgentIds || onlyAgentIds.includes(r.agentId)) &&
        r.confirmed &&
        r.dispatchState !== "needs-user-check",
      );
      if (!pendingAll.length) return;

      // v0.7.3 defect B2: per-agent ordering — a gate-blocked entry may dispatch only when no
      // EARLIER gate-blocked entry of the same session is still unsettled (a needs-user-check
      // head also holds the queue). Recomputed per entry so the next message dispatches in the
      // same round once its predecessor settles: "no loss, no duplicate, in order".
      const gateBlockedByEarlier = (resume: PendingResume): boolean => {
        const list = this.#deps.state.current.pendingResumes;
        const idx = list.findIndex((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
        if (idx === -1) return false;
        return list.some((r, i) => i < idx && r.agentId === resume.agentId && r.origin === "gate-blocked");
      };

      const currentEmail = await this.#deps.readCurrentEmail(false);
      if (!currentEmail) return;
      const activeAccount = this.#deps.getAccountByEmail(currentEmail);
      if (!activeAccount || activeAccount.needsAuth) return;

      // Ensure we have a fresh quota reading for the active account before resuming.
      let activeQuota = this.#deps.getCachedQuota(activeAccount.id);
      const now = this.#now();
      if (!activeQuota || now - activeQuota.fetchedAt > ACTIVE_FRESH_MAX_AGE_MS) {
        activeQuota = await this.#deps.fetchFreshQuota(activeAccount.id).catch(() => activeQuota);
      }

      for (const resume of pendingAll) {
        if (this.#disposed || this.#job) break;
        if (resume.origin === "gate-blocked" && gateBlockedByEarlier(resume)) continue;
        await this.#processOneResume(resume, currentEmail, activeAccount.id, activeQuota, tx);
      }
    })().finally(() => {
      if (this.#resumePromise === run) this.#resumePromise = null;
      // R37: resume round settled — isResuming flips false, refresh the guard file.
      this.#deps.onChanged?.();
    });
    this.#resumePromise = run;
    // R37: resume round started — isResuming flips true, refresh the guard file.
    this.#deps.onChanged?.();
    await run;
  }

  async retryNeedsUserCheck(agentId: string): Promise<{ retriedCount: number }> {
    let retriedCount = 0;
    await this.#deps.state.update((draft) => {
      for (const r of draft.pendingResumes) {
        if (r.agentId === agentId && r.dispatchState === "needs-user-check" && !r.gateUndeliverable) {
          r.dispatchState = "pending";
          r.dispatchedAt = undefined;
          r.lastError = undefined;
          retriedCount += 1;
        }
      }
    });
    await this.processResumes([agentId]);
    return { retriedCount };
  }

  /**
   * Drops stalled `needs-user-check` entries once the underlying session is archived or has progressed.
   */
  async pruneStaleResumes(): Promise<void> {
    const staleCandidates = this.#deps.state.current.pendingResumes.filter((r) => r.dispatchState === "needs-user-check");
    if (!staleCandidates.length) return;
    for (const r of staleCandidates) {
      // r2: an externalized textRef is hydrated for authoritative text matching; a missing
      // sidecar falls back to id-only evidence and never invents a match.
      const comparable = r.origin === "gate-blocked" && r.text === undefined && r.textRef
        ? await this.#hydrateResumeText(r)
        : r;
      const evidence = (window: TimelineTail): boolean => r.origin === "gate-blocked"
        ? timelineHasMessageId(window, r.messageId) || gateBlockedAlreadyRedelivered(window, comparable ?? r)
        : timelineHasMessageId(window, r.messageId) || hasNewActivityAfterTurn(window, r.turnId, r.lastUserMessageAt);
      // R220/S-B2: gate-blocked evidence can only exist newer than the rejected boundary;
      // regular resumes target their original turn. Both stop searching once covered.
      const syntheticTurnId = r.turnId.startsWith("snapshot:");
      const tailOptions: TimelineTailOptions = r.origin === "gate-blocked"
        ? { throughSeqEnd: r.timelineSeqEnd, evidence }
        : syntheticTurnId
          ? {}
          : { targetTurnId: r.turnId, evidence };
      const tail = await this.#deps.fetchTailTimeline(r.agentId, tailOptions).catch(() => null);
      if (!tail) continue;
      if (!tail.agent) {
        if (isTimelineTruncated(tail)) continue;
        await this.#removePending(r.agentId, r.turnId, true);
        continue;
      }
      if (tail.agent.archivedAt) {
        await this.#removePending(r.agentId, r.turnId, true);
        continue;
      }
      if (evidence(tail)) {
        await this.#removePending(r.agentId, r.turnId, true);
        continue;
      }
      // Absence of evidence is authoritative only for a complete window; a truncated window
      // (R220 fail-closed) keeps the needs-user-check entry untouched.
    }
  }

  async #reconcileInterruptedOnStartup(tx: SwitchTransaction): Promise<void> {
    const currentEmail = await this.#deps.readCurrentEmail(true).catch(() => null);
    if (tx.softSwitch && tx.phase === "draining" && tx.interruptedIds.length === 0 && sameLogin(currentEmail, tx.priorEmail)) {
      // 必修-2：启动对账内所有终局提交统一走第三类 recovery（持续 250ms→5s 重试直到成功/dispose），
      // 不能用第二类 30s 预算，否则耗尽后释放锁却把账本永久留在 draining 并残留“正在重试”。
      await this.#abortSoftSwitch(tx, "插件重启前空闲预切换尚未开始，已自动取消。", "recovery");
      return;
    }
    const recoveryBase = tx.softSwitch ? { ...tx, allowInterrupt: true } : tx;
    if (tx.phase === "draining" || tx.phase === "switching") {
      if (sameEmail(currentEmail, tx.targetEmail)) {
        await this.#persistRecoveryTx(tx, { ...recoveryBase, phase: "recovery", detail: "Paseo 重启前已写入新账号，待自动恢复原会话。" });
      } else {
        await this.#persistRecoveryTx(tx, { ...recoveryBase, phase: "recovery", detail: "Paseo 重启前切号未完成，未回滚到原账号，将自动继续切号。" });
      }
      return;
    }
    await this.#persistRecoveryTx(tx, { ...recoveryBase, phase: "recovery", detail: "Paseo 重启前切换未完成，未回滚到原账号，正在继续恢复。" });
  }

  /**
   * fix 224-A / AG-02 同类根因收口：取消落定与成功落定同守“先落盘、后放闸”。
   * 229-3：取消落定同样经单一提交入口（第二类）；成功提交后由 publisher 按 committed canceled 开闸，
   * 引擎再触发续跑；失败时闸门保持原状，不提前放闸、不触发续跑。
   */
  async #settleCanceled(tx: SwitchTransaction, detail: string, kind: CommitKind = "progress"): Promise<boolean> {
    const result = await this.#commit<SwitchTransaction>({
      id: tx.id,
      from: ["draining", "switching", "reloading", "resuming", "recovery"],
      apply: (draft, current) => {
        if (!current) return tx;
        const canceled: SwitchTransaction = {
          ...current,
          phase: "canceled",
          retryable: false,
          detail,
          completedAt: this.#now(),
        };
        draft.transaction = canceled;
        return canceled;
      },
    }, kind, false);
    if (!result.ok) {
      if (result.reason === "conflict" || result.reason === "disposed" || result.reason === "cancelled") return false;
      if (result.error instanceof Error) throw result.error;
      throw new Error("状态保存失败，取消未落定。");
    }
    this.#triggerResumes("all");
    return true;
  }

  async #abortByUserCancel(tx: SwitchTransaction): Promise<void> {
    // v0.7.3 defect B2: cancellation is a settlement too — redeliver gate-rejected messages
    // only after the canceled ledger entry is durable and the gate has been released.
    await this.#settleCanceled(tx, "已取消切换。");
  }

  async #abortSoftSwitch(tx: SwitchTransaction, detail: string, kind: CommitKind = "progress"): Promise<void> {
    await this.#settleCanceled(tx, detail, kind);
  }

  async #runSwitch(initialTx: SwitchTransaction): Promise<void> {
    let currentTx = initialTx;
    const originPriorEmail = currentTx.originPriorEmail ?? currentTx.priorEmail;
    const originPriorAccountId = currentTx.originPriorAccountId ??
      (originPriorEmail ? this.#deps.getAccountByEmail(originPriorEmail)?.id : undefined);
    const excluded = new Set<string>(currentTx.excludedAccountIds ?? []);
    let nonTargetRetries = 0;
    let targetFallbacks = 0;
    const writeTransientRetried = new Set<string>();
    const isCancelable = () =>
      currentTx.interruptedIds.length === 0 &&
      excluded.size === 0 &&
      (currentTx.attemptCount ?? 1) <= 1 &&
      (!originPriorEmail || sameLogin(currentTx.priorEmail, originPriorEmail));
    const isPreCommitSoftSwitch = () =>
      Boolean(currentTx.softSwitch && isCancelable());

    const handleNonTargetFailure = async (detail: string): Promise<"retry" | "stop"> => {
      if (this.#disposed) return "stop";
      if (this.#cancelRequested && isCancelable()) {
        await this.#abortByUserCancel(currentTx);
        return "stop";
      }
      if (nonTargetRetries < MAX_NON_TARGET_RETRIES) {
        nonTargetRetries++;
        const delayMs = nonTargetRetries * 1_000;
        currentTx = {
          ...currentTx,
          ...(currentTx.softSwitch ? { allowInterrupt: true } : {}),
          phase: "draining",
          attemptCount: (currentTx.attemptCount ?? 1) + 1,
          detail: `${detail} 正在第 ${nonTargetRetries} 次重新走切号流程...`,
        };
        currentTx = await this.#commitExisting(currentTx, ["draining", "switching", "reloading", "resuming", "recovery"], (current) => ({ ...current, ...currentTx, id: current.id }));
        await this.#waitDrainStep(delayMs);
        if (this.#disposed) return "stop";
        if (this.#cancelRequested && isCancelable()) {
          await this.#abortByUserCancel(currentTx);
          return "stop";
        }
        return "retry";
      }
      if (currentTx.interruptedIds.length) {
        await this.#confirmInterruptedResumes(currentTx);
      }
      currentTx = {
        ...currentTx,
        ...(currentTx.softSwitch ? { allowInterrupt: true } : {}),
        phase: "recovery",
        excludedAccountIds: [...excluded],
        detail: `${detail} 未回滚原账号，将自动继续重试切号。`,
      };
      currentTx = await this.#commitExisting(currentTx, ["draining", "switching", "reloading", "resuming", "recovery"], (current) => ({ ...current, ...currentTx, id: current.id }), "recovery");
      return "stop";
    };

    const handleTargetFailure = async (
      failedId: string,
      failedEmail: string,
      reasonCode: string,
      detail: string,
    ): Promise<"retry" | "stop"> => {
      if (this.#disposed) return "stop";
      excluded.add(failedId);
      const exclusionReasons = {
        ...(currentTx.exclusionReasons ?? {}),
        ...(originPriorAccountId ? { [originPriorAccountId]: ORIGIN_PRIOR_ACCOUNT_EXCLUSION_REASON } : {}),
        [failedId]: reasonCode,
      };
      if (reasonCode !== "target-not-fresh" && this.#deps.recordAccountFailure) {
        await Promise.resolve(this.#deps.recordAccountFailure(failedId, reasonCode)).catch(() => undefined);
      }
      if (currentTx.interruptedIds.length) {
        await this.#confirmInterruptedResumes(currentTx);
      }
      const allExcluded = [...new Set([...excluded, ...(originPriorAccountId ? [originPriorAccountId] : [])])];
      if (targetFallbacks < MAX_TARGET_FALLBACKS && this.#deps.electFallbackTarget) {
        const next = await this.#deps.electFallbackTarget({
          priorAccountId: originPriorAccountId,
          priorEmail: originPriorEmail,
          excludedAccountIds: allExcluded,
          exclusionReasons,
          requiredGroups: currentTx.requiredGroups,
          reason: reasonCode,
        }).catch(() => null);
        const validNext = next &&
          next.accountId !== failedId &&
          !excluded.has(next.accountId) &&
          !(originPriorEmail && sameEmail(next.email, originPriorEmail)) &&
          next.accountId !== originPriorAccountId;
        if (validNext) {
          targetFallbacks++;
          nonTargetRetries = 0;
          const incumbent = await this.#deps.readCurrentEmail(true).catch(() => currentTx.priorEmail);
          currentTx = {
            ...currentTx,
            accountId: next.accountId,
            targetEmail: next.email,
            priorEmail: incumbent,
            originPriorEmail,
            ...(originPriorAccountId ? { originPriorAccountId } : {}),
            excludedAccountIds: [...excluded],
            exclusionReasons,
            ...(currentTx.softSwitch ? { allowInterrupt: true } : {}),
            ...(next.requiredGroups?.length ? { requiredGroups: [...next.requiredGroups] } : {}),
            outcomes: {},
            reloadFailureRounds: 0,
            partialRecoveryRounds: 0,
            phase: "draining",
            attemptCount: (currentTx.attemptCount ?? 1) + 1,
            detail: `${detail} 已排除 ${failedEmail}，改为切换到 ${next.email}。`,
          };
          currentTx = await this.#commitExisting(currentTx, ["draining", "switching", "reloading", "resuming", "recovery"], (current) => ({ ...current, ...currentTx, id: current.id }), "progress", { trust: "other" });
          return "retry";
        }
      }

      currentTx = {
        ...currentTx,
        ...(currentTx.softSwitch ? { allowInterrupt: true } : {}),
        phase: "recovery",
        excludedAccountIds: [...excluded],
        exclusionReasons,
        detail: `${detail} 已排除 ${failedEmail}，暂无其他可用候选账号，未回滚原账号。`,
      };
      currentTx = await this.#commitExisting(currentTx, ["draining", "switching", "reloading", "resuming", "recovery"], (current) => ({ ...current, ...currentTx, id: current.id }), "recovery");
      return "stop";
    };

    // Single authority for "which sessions will lose their bridge child to closeAll()":
    // every bridge ever seen connected during draining, plus the freshest session listing.
    const seenBridgedIds = new Set<string>();
    let latestSessions: ManagedSessionSummary[] = [];

    while (!this.#disposed) {
      let externalBlocked = false;
      let pidCheckFailed = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const allPids = await this.#deps.listAgyPids().catch(() => null);
        if (allPids === null) {
          pidCheckFailed = true;
          break;
        }
        const managedPids = new Set(
          this.#deps.bridges().map((b) => b.childPid).filter((p): p is number => typeof p === "number" && p > 0),
        );
        externalBlocked = allPids.some((pid) => !managedPids.has(pid));
        if (!externalBlocked) break;
        if (attempt < 2) await this.#waitDrainStep(150);
      }
      if (pidCheckFailed) {
        if (isPreCommitSoftSwitch()) {
          await this.#abortSoftSwitch(currentTx, "无法检查本机 AGY 进程状态，已放弃本次空闲预切换。");
          return;
        }
        if (await handleNonTargetFailure("无法检查本机 AGY 进程状态。") === "retry") continue;
        return;
      }
      if (externalBlocked) {
        if (isPreCommitSoftSwitch()) {
          await this.#abortSoftSwitch(currentTx, "检测到 Paseo 外部仍有 AGY 进程运行，已放弃本次空闲预切换。");
          return;
        }
        if (await handleNonTargetFailure("检测到 Paseo 外部仍有正在运行的 AGY 进程。") === "retry") continue;
        return;
      }

      const drainDeadline = this.#now() + (currentTx.interruptedIds.length > 0 ? 0 : isPreCommitSoftSwitch() ? 2_000 : 5_000);
      let interruptAttempted = false;
      let hardDeadline = drainDeadline + 12_000;
      let verifiedSessions: ManagedSessionSummary[] = [];
      let verifiedNativeIds: Record<string, string[]> = { ...currentTx.originalNativeIds };
      let drainOutcome: "ready" | "retry" | "stop" = "stop";

      while (true) {
        if (this.#disposed) return;
        if (this.#cancelRequested && isCancelable()) {
          await this.#abortByUserCancel(currentTx);
          return;
        }

        const [sessions, bridges] = await Promise.all([
          this.#deps.listSessions().catch(() => null),
          Promise.resolve(this.#deps.bridges()),
        ]);
        if (!sessions) {
          if (isPreCommitSoftSwitch()) {
            await this.#abortSoftSwitch(currentTx, "无法读取 Paseo 会话列表，已放弃本次空闲预切换。");
            drainOutcome = "stop";
            break;
          }
          drainOutcome = await handleNonTargetFailure("无法读取 Paseo 会话列表。");
          break;
        }

        latestSessions = sessions;
        // Any connected bridge will be killed by closeAll() regardless of ready state, so its
        // session must enter the reload set even if the live filter dropped it (e.g. gate
        // rejection turned it into `error` mid-drain).
        for (const b of bridges) {
          if (b.agentId) seenBridgedIds.add(b.agentId);
        }

        const pendingQuotaIds = this.#quotaProtectedIds();
        const live = sessions.filter((s) =>
          !s.archived &&
          (pendingQuotaIds.has(s.id) ? true : s.status !== "closed" && (s.status !== "error" || currentTx.ids.includes(s.id))),
        );

        const bridgeByAgent = new Map(bridges.filter((b) => b.agentId).map((b) => [b.agentId!, b]));
        for (const b of bridges) {
          if (b.agentId && b.ready && b.sessionIds.length) verifiedNativeIds[b.agentId] = [...b.sessionIds];
        }
        // Also preserve nativeIds from pending resumes if bridge is temporarily detached.
        for (const r of this.#deps.state.current.pendingResumes) {
          if (r.nativeIds.length && !verifiedNativeIds[r.agentId]?.length) {
            verifiedNativeIds[r.agentId] = [...r.nativeIds];
          }
        }

        const busyAgents = live.filter((s) => {
          const b = bridgeByAgent.get(s.id);
          // v0.7.3 defect A: a HARD switch drains only real in-flight turns — waiting on child
          // sessions or background work never blocks it (interrupting such a session is a
          // no-op and its wait subscriptions survive the agy child restart). The pre-commit
          // idle SOFT pre-switch keeps the full idle guard: it is opportunistic and must stay
          // silent, and with defect B fixed a racing notification is delayed, never lost.
          return isPreCommitSoftSwitch()
            ? isSessionBusy(s) || Boolean(b?.busy)
            : hasTurnInFlight(s, b);
        });
        if (isPreCommitSoftSwitch() && busyAgents.length > 0) {
          await this.#abortSoftSwitch(currentTx, "检测到会话已开始运行，已放弃本次空闲预切换。");
          drainOutcome = "stop";
          break;
        }
        const unreadyAttached = live.some((s) => {
          const b = bridgeByAgent.get(s.id);
          if (!b) return false;
          const hasKnownNative = Boolean(verifiedNativeIds[s.id]?.length);
          if (excluded.size > 0 && !b.ready) return false;
          if (hasKnownNative && !b.ready) return false;
          return !b.ready || (!hasKnownNative && !b.sessionIds.length);
        });

        if (!busyAgents.length && !unreadyAttached) {
          if (currentTx.interruptedIds.length) {
            await this.#confirmInterruptedResumes(currentTx);
          }
          verifiedSessions = live;
          drainOutcome = "ready";
          break;
        }

        const now = this.#now();
        if (now >= hardDeadline) {
          if (isPreCommitSoftSwitch()) {
            await this.#abortSoftSwitch(currentTx, "会话尚未就绪，已放弃本次空闲预切换。");
            drainOutcome = "stop";
            break;
          }
          drainOutcome = await handleNonTargetFailure("等待运行中的回合结束超时。");
          break;
        }

        if (now >= drainDeadline && !interruptAttempted) {
          interruptAttempted = true;
          if (!currentTx.allowInterrupt) {
            if (isPreCommitSoftSwitch()) {
              await this.#abortSoftSwitch(currentTx, "会话尚未就绪，已放弃本次空闲预切换。");
              drainOutcome = "stop";
              break;
            }
            drainOutcome = await handleNonTargetFailure("仍有运行中的回合等待结束。");
            break;
          }
          if (this.#cancelRequested && isCancelable()) {
            await this.#abortByUserCancel(currentTx);
            drainOutcome = "stop";
            break;
          }
          this.#cancelRequested = false;
          currentTx = await this.#interruptBusySessions(currentTx, busyAgents, bridgeByAgent);
          hardDeadline = this.#now() + 10_000;
          continue;
        }

        await this.#waitDrainStep(200);
      }

      if (drainOutcome === "retry") continue;
      if (drainOutcome === "stop") return;

      // Re-check automatic target freshness before committing destructive bridge shutdown.
      if (currentTx.auto && this.#deps.isTargetFreshForSwitch) {
        const stillFresh = await this.#deps.isTargetFreshForSwitch(
          currentTx.accountId,
          currentTx.requiredGroups,
          { softSwitch: isPreCommitSoftSwitch() },
        ).catch(() => false);
        if (!stillFresh) {
          if (isPreCommitSoftSwitch()) {
            await this.#abortSoftSwitch(currentTx, "候选账号核验后不再满足预切换条件，已放弃本次空闲预切换。");
            return;
          }
          if (await handleTargetFailure(currentTx.accountId, currentTx.targetEmail, "target-not-fresh", "候选账号额度在切号前已变化或不可用。") === "retry") continue;
          return;
        }
      }

      // Final instantaneous idle check right before shutting down bridges on a soft switch.
      if (isPreCommitSoftSwitch()) {
        const bridgesBusy = this.#deps.bridges().some((b) => b.busy);
        const idleCheckSessions = bridgesBusy ? null : await this.#deps.listSessions().catch(() => null);
        if (idleCheckSessions) latestSessions = idleCheckSessions;
        const sessionsBusy = !idleCheckSessions || idleCheckSessions.some(
          (s) => !s.archived && isSessionBusy(s),
        );
        if (bridgesBusy || sessionsBusy || this.#deps.bridges().some((b) => b.busy)) {
          await this.#abortSoftSwitch(currentTx, "检测到会话已开始运行，已放弃本次空闲预切换。");
          return;
        }
      }

      // Never glue archived/deleted dead IDs back into the new transaction. The reload set is
      // the union of verified live sessions, every session whose bridge was seen connected
      // (closeAll will kill its child even if the live filter dropped it, e.g. a gate rejection
      // turned it into `error` mid-drain), and inherited IDs still covered by either source.
      const nonArchivedById = new Map(latestSessions.filter((s) => !s.archived).map((s) => [s.id, s]));
      const verifiedIdSet = new Set(verifiedSessions.map((s) => s.id));
      // Manual switches also restart every non-archived error session so none is left orphaned.
      const manualErrorIds = currentTx.auto
        ? []
        : latestSessions.filter((s) => !s.archived && s.status === "error").map((s) => s.id);
      const candidateIds = new Set<string>([
        ...verifiedIdSet,
        ...seenBridgedIds,
        ...manualErrorIds,
        ...currentTx.ids.filter((id) => verifiedIdSet.has(id) || seenBridgedIds.has(id)),
      ]);
      const allIds = [...candidateIds].filter((id) => nonArchivedById.has(id));
      const allIdSet = new Set(allIds);
      for (const id of currentTx.ids) {
        if (!allIdSet.has(id)) delete verifiedNativeIds[id];
      }
      currentTx = {
        ...currentTx,
        phase: "switching",
        ids: allIds,
        originalNativeIds: verifiedNativeIds,
        detail: "正在安全关闭旧会话进程并写入新登录。",
      };
      currentTx = await this.#commitExisting(currentTx, ["draining"], (current) => ({
        ...current,
        phase: "switching",
        ids: allIds,
        originalNativeIds: verifiedNativeIds,
        detail: "正在安全关闭旧会话进程并写入新登录。",
      }));

      let bridgeClosedOk = false;
      try {
        const closedRes = await this.#deps.closeBridges(8_000);
        // closeAll() is the single authority for what actually died: merge every closed
        // non-archived session into tx.ids BEFORE writing credentials so nothing it killed
        // can escape reload verification (no orphans), even if it connected after the last
        // drain listing.
        if (Array.isArray(closedRes)) {
          const extraIds = closedRes.filter((id) => nonArchivedById.has(id) && !currentTx.ids.includes(id));
          if (extraIds.length) {
            currentTx = { ...currentTx, ids: [...currentTx.ids, ...extraIds] };
            currentTx = await this.#commitExisting(currentTx, ["switching"], (current) => ({
              ...current,
              ids: [...new Set([...current.ids, ...extraIds.filter((id) => nonArchivedById.has(id))])],
            }));
          }
        }
        // Brief grace wait for OS process handle cleanup.
        for (let i = 0; i < PID_EXIT_POLL_ATTEMPTS; i++) {
          const pids = await this.#deps.listAgyPids();
          if (!pids.length) break;
          if (i === PID_EXIT_POLL_ATTEMPTS - 1) throw new Error("仍有 AGY 进程未完全退出。");
          await this.#sleep(PID_EXIT_POLL_INTERVAL_MS);
        }
        bridgeClosedOk = true;
      } catch {
        bridgeClosedOk = false;
      }
      if (!bridgeClosedOk) {
        if (await handleNonTargetFailure("旧会话进程退出未完成。") === "retry") continue;
        return;
      }

      let incumbent: string | null | undefined;
      try {
        incumbent = await this.#deps.readCurrentEmail(true);
      } catch {
        if (await handleNonTargetFailure("读取当前登录状态失败。") === "retry") continue;
        return;
      }

      const alreadyOnTarget = sameEmail(incumbent, currentTx.targetEmail);
      if (!alreadyOnTarget && incumbent !== null && !sameLogin(incumbent, currentTx.priorEmail)) {
        const uncertain = await this.#commitExisting(currentTx, ["switching", "reloading", "draining", "resuming"], (current) => ({
          ...current,
          phase: "recovery",
          excludedAccountIds: [...excluded],
          detail: "切换期间检测到本机登录已变化，请核对后重试。",
        }), "recovery", { trust: "other" });
        currentTx = uncertain;
        return;
      }

      // Write target credential (unless target is already committed) and verify deterministically.
      if (!alreadyOnTarget) {
        let writeError: unknown = null;
        try {
          await this.#deps.writeAccountCredential(currentTx.accountId);
        } catch (err) {
          writeError = err;
        }

        let actualEmail: string | null = null;
        let verifyReadFailed = false;
        try {
          actualEmail = await this.#deps.readCurrentEmail(true);
        } catch {
          verifyReadFailed = true;
        }
        if (verifyReadFailed) {
          if (isDefiniteTargetWriteError(writeError)) {
            if (await handleTargetFailure(currentTx.accountId, currentTx.targetEmail, "target-write-failed", "写入目标账号凭据失败。") === "retry") continue;
            return;
          }
          if (await handleNonTargetFailure("写入后核对当前登录状态失败。") === "retry") continue;
          return;
        }
        if (!sameEmail(actualEmail, currentTx.targetEmail)) {
          if (sameLogin(actualEmail, currentTx.priorEmail) || actualEmail === null) {
            if (isDefiniteTargetWriteError(writeError) || writeTransientRetried.has(currentTx.accountId)) {
              if (await handleTargetFailure(currentTx.accountId, currentTx.targetEmail, "target-write-failed", "写入目标账号凭据失败。") === "retry") continue;
              return;
            }
            writeTransientRetried.add(currentTx.accountId);
            if (await handleNonTargetFailure("写入新账号凭据遇到临时错误。") === "retry") continue;
            return;
          }
          currentTx = await this.#commitExisting(currentTx, ["switching", "reloading", "draining", "resuming"], (current) => ({
            ...current,
            phase: "recovery",
            excludedAccountIds: [...excluded],
            detail: "账号凭据状态不确定，请检查本机登录并点击重试恢复。",
          }), "recovery", { trust: "unknown" });
          return;
        }
      }

      // Credential committed! Only automatic switches trigger the 5m cooldown & departed list;
      // manual switches clear stale cooldown so automation remains unblocked on the user-chosen account.
      const priorAcct = this.#deps.getAccountByEmail(currentTx.priorEmail);
      // r3 第 2 条 + R84 FI-4：凭据已写入并核验为目标账号 → 仅当 reloading 提交成功时，在同一提交边界先切换 target 再发布守卫。
      const reloadCommit = await this.#commitOrThrow<SwitchTransaction>({
        id: currentTx.id,
        from: ["switching"],
        apply: (draft, current) => {
          if (!current) return currentTx;
          const committedAt = this.#now();
          if (currentTx.auto) {
            const prevDeparted = committedAt < draft.cooldown.until ? draft.cooldown.departedAccountIds : [];
            const departedSet = new Set(prevDeparted);
            if (originPriorAccountId && originPriorAccountId !== currentTx.accountId) departedSet.add(originPriorAccountId);
            if (priorAcct && priorAcct.id !== currentTx.accountId) departedSet.add(priorAcct.id);
            for (const ex of excluded) {
              if (ex !== currentTx.accountId) departedSet.add(ex);
            }
            departedSet.delete(currentTx.accountId);
            draft.cooldown = {
              until: committedAt + COOLDOWN_MS,
              departedAccountIds: [...departedSet],
              lastAutoSwitchAt: committedAt,
            };
          } else {
            draft.cooldown = {
              until: 0,
              departedAccountIds: [],
              ...(draft.cooldown.lastAutoSwitchAt ? { lastAutoSwitchAt: draft.cooldown.lastAutoSwitchAt } : {}),
            };
          }
          draft.lastUsedAt[currentTx.accountId] = committedAt;
          const next: SwitchTransaction = {
            ...current,
            ...currentTx,
            id: current.id,
            excludedAccountIds: [...excluded],
            phase: "reloading",
            detail: "已切换到目标账号，正在恢复原会话并核对登录。",
          };
          draft.transaction = next;
          return next;
        },
      }, "progress", true, { trust: "target" });
      currentTx = reloadCommit.tx ?? currentTx;

      const verifyRes = await this.#reloadAndVerify(currentTx);
      if (verifyRes.allVerified) return;
      currentTx = verifyRes.tx;
      const incomplete = await this.#handleIncompleteReload(
        verifyRes,
        ({ reasonCode, detail }) => handleTargetFailure(currentTx.accountId, currentTx.targetEmail, reasonCode, detail),
        async (next) => this.#persistRecoveryTx(verifyRes.tx, { ...next, excludedAccountIds: [...excluded] }),
        false,
      );
      if (incomplete === "retry") continue;
      return;
    }
  }

  async #interruptBusySessions(
    tx: SwitchTransaction,
    busyAgents: readonly ManagedSessionSummary[],
    bridgeByAgent: ReadonlyMap<string, BridgeSnapshot>,
  ): Promise<SwitchTransaction> {
    const interrupted: string[] = [...tx.interruptedIds];
    const nativeMap = { ...tx.originalNativeIds };
    const newResumes: PendingResume[] = [];

    await Promise.allSettled(busyAgents.map(async (session) => {
      const agent = await this.#deps.fetchAgent(session.id).catch(() => null);
      const bridge = bridgeByAgent.get(session.id);
      const turnId = agent?.activeTurn?.turnId;
      const nativeIds = bridge?.sessionIds.length ? [...bridge.sessionIds] : (nativeMap[session.id] ?? []);
      if (!agent || !turnId || !nativeIds.length) return;
      // R220/S-B2: only the newest snapshot's max seqEnd is needed here. The tail page always
      // carries the newest rows (even when paging would later truncate older pages), so one page
      // is authoritative for the boundary and the interrupt/drain critical path is never delayed
      // by walking a multi-megabyte running turn.
      const tail = await this.#deps.fetchTailTimeline(session.id, { evidence: () => true }).catch(() => null);
      const seqEnd = tail?.entries.reduce((max, e) => Math.max(max, e.seqEnd), 0) ?? 0;

      await this.#deps.cancelAgent(session.id);
      interrupted.push(session.id);
      nativeMap[session.id] = nativeIds;
      newResumes.push({
        agentId: session.id,
        turnId,
        origin: "switch",
        switchId: tx.id,
        nativeIds,
        failedEmail: bridge?.email ?? tx.priorEmail ?? undefined,
        modelId: agent.model ?? session.modelId,
        timelineSeqEnd: seqEnd,
        lastUserMessageAt: agent.lastUserMessageAt ?? undefined,
        createdAt: this.#now(),
        confirmed: false,
        dispatchState: "pending",
        messageId: deterministicResumeMessageId(session.id, turnId),
      });
    }));

    const fallbackTx: SwitchTransaction = {
      ...tx,
      ids: [...new Set([...tx.ids, ...interrupted])],
      interruptedIds: [...new Set(interrupted)],
      originalNativeIds: nativeMap,
      detail: "正在中止未结束的回合，准备安全切换。",
    };
    // 229-3/r2-5：重试时在最新账本上重算交易字段并重新按 sentKeys/pendingResumes 去重，绝不重复追加续跑登记。
    // R84-r2：carry 生命周期绑定真实副作用而非某一次提交成功。完成 cancelAgent/构造 carry 后、调用提交前
    // 立即存入 job 级 #pendingInterruptCarry；progress 成功/#commitOrThrow 清算、取消则 canceled 原子合并并确认，
    // 任何终局提交失败（canceled 耗尽或 progress 耗尽）都保留给 #handleJobFailure 的第三类 recovery 原子落账。
    const interruptCarry: InterruptCancelCarry = {
      interruptedIds: [...new Set(interrupted)],
      originalNativeIds: nativeMap,
      resumes: newResumes,
    };
    this.#pendingInterruptCarry = { txId: tx.id, carry: interruptCarry, confirmOnRecovery: false };
    const result = await this.#commitOrThrow<SwitchTransaction>({
      id: tx.id,
      from: ["draining", "switching", "reloading", "resuming"],
      apply(draft, current) {
        if (!current) return fallbackTx;
        const merged = mergeInterruptCarryIntoDraft(draft, current, interruptCarry, false);
        const next: SwitchTransaction = {
          ...merged,
          detail: "正在中止未结束的回合，准备安全切换。",
        };
        draft.transaction = next;
        return next;
      },
    }, "progress");
    return result.tx ?? fallbackTx;
  }

  async settleTurnOutcome(agentId: string, turnId: string, kind: "completed" | "failed" | "canceled"): Promise<void> {
    // R114-r3 Z2: turn.after is a routine per-turn hook; while the ledger is quarantined or
    // unavailable there is no readable pendingResumes entry to settle. Early-return silently
    // instead of rejecting every finished turn with STATE_LEDGER_QUARANTINED (explicit user RPCs
    // still surface the quarantine error unchanged).
    if (!this.#deps.state.isAvailable || this.#deps.state.isQuarantined) return;
    await this.#deps.state.update((draft) => {
      const idx = draft.pendingResumes.findIndex((r) => r.agentId === agentId && r.turnId === turnId && r.origin === "switch");
      if (idx === -1) return;
      if (kind === "canceled") {
        draft.pendingResumes[idx]!.confirmed = true;
      } else if (kind === "completed") {
        draft.pendingResumes.splice(idx, 1);
      }
    });
  }

  async #confirmInterruptedResumes(tx: SwitchTransaction): Promise<void> {
    const unconfirmed = this.#deps.state.current.pendingResumes.filter(
      (r) => r.origin === "switch" && r.switchId === tx.id && !r.confirmed,
    );
    if (!unconfirmed.length) return;
    for (const row of unconfirmed) {
      const completedEvidence = (window: TimelineTail): boolean =>
        window.entries.some((e) => e.turnId === row.turnId && e.item.type === "turn_completed");
      // R220/S-B2: cover the whole target turn through the newest page so an early
      // turn_completed is found even when a later huge turn fills the tail pages.
      const tail = await this.#deps.fetchTailTimeline(row.agentId, {
        targetTurnId: row.turnId,
        evidence: completedEvidence,
      }).catch(() => null);
      const completedNormally = Boolean(tail && completedEvidence(tail));
      const stillRunningOriginal = Boolean(
        tail?.agent && (tail.agent.activeTurn?.turnId === row.turnId || tail.agent.status === "running"),
      );
      // R220/S-B2 fail-closed: when a protection budget truncated the evidence window and we
      // neither saw turn_completed nor a live original turn, keep the row unconfirmed instead
      // of guessing completion or blindly resuming (avoids duplicate continuation). A null
      // fetch failure keeps the historical conservative-confirm behavior.
      if (isTimelineTruncated(tail) && !completedNormally && !stillRunningOriginal) continue;
      await this.#deps.state.update((draft) => {
        const idx = draft.pendingResumes.findIndex((r) => r.agentId === row.agentId && r.turnId === row.turnId);
        if (idx === -1) return;
        if (completedNormally || stillRunningOriginal) draft.pendingResumes.splice(idx, 1);
        else draft.pendingResumes[idx]!.confirmed = true;
      });
    }
  }

  /**
   * R84-r3：只读分类当前 origin=switch/switchId=txId/!confirmed 的 pendingResumes。
   * 复用权威 fetchTailTimeline：已见该 turnId 的 turn_completed → dropKeys（不得误续跑已正常完成回合）；
   * 否则（含 fetch 失败仍保守确认）→ confirmKeys。绝不在此写 state.update，调用方把结果并入同一终局提交。
   */
  async #classifyUnconfirmedSwitchResumes(txId: string): Promise<SwitchResumeConfirmation> {
    const unconfirmed = this.#deps.state.current.pendingResumes.filter(
      (r) => r.origin === "switch" && r.switchId === txId && !r.confirmed,
    );
    const confirmKeys = new Set<string>();
    const dropKeys = new Set<string>();
    for (const row of unconfirmed) {
      const key = resumeDedupKey(row.agentId, row.turnId);
      const completedEvidence = (window: TimelineTail): boolean =>
        window.entries.some((e) => e.turnId === row.turnId && e.item.type === "turn_completed");
      const tail = await this.#deps.fetchTailTimeline(row.agentId, {
        targetTurnId: row.turnId,
        evidence: completedEvidence,
      }).catch(() => null);
      const completedNormally = Boolean(tail && completedEvidence(tail));
      if (completedNormally) dropKeys.add(key);
      else if (isTimelineTruncated(tail)) continue; // R220/S-B2 fail-closed: hold unconfirmed, neither drop nor resume
      else confirmKeys.add(key);
    }
    return { confirmKeys: [...confirmKeys], dropKeys: [...dropKeys] };
  }

  /**
   * Drops archived/deleted/closed session IDs from a transaction before reloading, so dead
   * sessions cannot wedge recovery. A transient list/fetch failure never prunes anything.
   * Mutates `outcomes` in place and returns the (possibly rebuilt) transaction.
   * `uncertainIds` lists IDs kept only because a transient fetch failure left their deletion
   * unconfirmed; bounded auto-isolation must defer them to a later clean prune read.
   */
  async #pruneInactiveTxIds(
    tx: SwitchTransaction,
    outcomes: SwitchTransaction["outcomes"],
  ): Promise<{ tx: SwitchTransaction; pruned: boolean; uncertainIds: string[] }> {
    const sessions = await this.#deps.listSessions().catch(() => null);
    if (sessions === null) return { tx, pruned: false, uncertainIds: [] };
    const uncertainIds: string[] = [];
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const pendingQuotaIds = this.#quotaProtectedIds();
    const toPrune: string[] = [];
    for (const id of tx.ids) {
      if (outcomes[id]?.verified || outcomes[id]?.skipped) continue;
      const session = sessionById.get(id);
      if (session) {
        if (session.archived || (session.status === "closed" && !pendingQuotaIds.has(id))) toPrune.push(id);
        continue;
      }
      let agent: AgentDetail | null;
      try {
        agent = await this.#deps.fetchAgent(id);
      } catch {
        // Transient fetch failure: keep the ID instead of wrongly dropping a live session.
        uncertainIds.push(id);
        continue;
      }
      if (agent === null || Boolean(agent.archivedAt) || (agent.status === "closed" && !pendingQuotaIds.has(id))) {
        toPrune.push(id);
      }
    }
    if (!toPrune.length) return { tx, pruned: false, uncertainIds };
    const pruneSet = new Set(toPrune);
    for (const id of toPrune) delete outcomes[id];
    return {
      tx: {
        ...tx,
        ids: tx.ids.filter((id) => !pruneSet.has(id)),
        originalNativeIds: Object.fromEntries(Object.entries(tx.originalNativeIds).filter(([id]) => !pruneSet.has(id))),
      },
      pruned: true,
      uncertainIds,
    };
  }

  async #reloadAndVerify(
    tx: SwitchTransaction,
    prepruned?: { uncertainIds: string[] },
  ): Promise<{ allVerified: boolean; outcomes: SwitchTransaction["outcomes"]; tx: SwitchTransaction; uncertainIds: string[]; verifyStartedAt: number }> {
    const verifyStartedAt = this.#now();
    // 必修-1：r2-4 迟到重关闸后的恢复核验，在筛选未 settled 会话之前等待在飞回合自然结束。
    if (this.#isDegradedRecoveryTx(tx.id)) {
      await this.#waitForDegradedNaturalIdle(tx.id);
      if (this.#disposed) return { allVerified: false, outcomes: { ...tx.outcomes }, tx, uncertainIds: [], verifyStartedAt };
    }
    const outcomes: SwitchTransaction["outcomes"] = { ...tx.outcomes };
    let currentTx: SwitchTransaction;
    let uncertainIds: Set<string>;
    if (prepruned) {
      // 恢复入口提交前已完成一次权威裁剪（结果已写入 reloading 账本）；此处沿用同一次读取证据，
      // 不再二次 list/fetch（否则瞬时失败计数会被提前消费，且归档 ID 已不可能回流）。
      currentTx = tx;
      uncertainIds = new Set(prepruned.uncertainIds);
    } else {
      const pruneRes = await this.#pruneInactiveTxIds(tx, outcomes);
      currentTx = pruneRes.tx;
      uncertainIds = new Set(pruneRes.uncertainIds);
    }
    const pendingQuotaIds = this.#quotaProtectedIds();
    const isSettled = (id: string) => Boolean(outcomes[id]?.verified || outcomes[id]?.skipped);

    const settleSuccess = async (): Promise<{ allVerified: boolean; outcomes: SwitchTransaction["outcomes"]; tx: SwitchTransaction; uncertainIds: string[]; verifyStartedAt: number }> => {
      const verifiedCount = currentTx.ids.filter((id) => outcomes[id]?.verified).length;
      const skippedCount = currentTx.ids.filter((id) => outcomes[id]?.skipped).length;
      const detail = skippedCount === 0
        ? "已切换账号并核对全部会话。"
        : verifiedCount > 0
          ? `已切换账号并核对 ${verifiedCount} 个有效会话；${skippedCount} 个会话因工作目录不存在已跳过重载。`
          : `已切换账号；${skippedCount} 个会话因工作目录不存在已跳过重载。`;
      // 154-C：与其余 ready 出口共用唯一落定函数；保存成功后它负责写事实并触发续跑。
      const savedTx = await this.#settleSwitchSuccess(currentTx, outcomes, detail);
      return { allVerified: true, outcomes, tx: savedTx ?? currentTx, uncertainIds: [...uncertainIds], verifyStartedAt };
    };

    // Nothing left to reload after pruning (or everything already settled): release directly.
    if (currentTx.ids.length === 0 || currentTx.ids.every(isSettled)) {
      return settleSuccess();
    }

    currentTx = await this.#commitExisting(
      currentTx,
      ["recovery", "reloading"],
      // 修复引入-2：进入 reloading 的提交必须携带刚裁剪后的 ids/originalNativeIds/outcomes 快照，
      // 不能只用账本旧 current 的完整字段，否则归档/关闭会话会被重新写回并传给 reloadAgent。
      (current) => ({
        ...current,
        ids: [...currentTx.ids],
        originalNativeIds: structuredClone(currentTx.originalNativeIds),
        outcomes: structuredClone(outcomes),
        phase: "reloading",
        detail: "正在恢复原会话并核对新登录账号。",
      }),
      "progress",
    );

    // 229-3：每批 VerifyBatch 先把 outcomes 提交到已提交账本，再由 publisher 按 reloading 投影白名单；
    // 第二类失败耗尽交任务失败流程尝试第三类 recovery，未提交的内存验证结果不得被带入恢复落定。
    const persistOutcomes = async (): Promise<void> => {
      const committed = await this.#commitOrThrow<SwitchTransaction>({
        id: currentTx.id,
        from: ["reloading", "recovery"],
        apply(draft, current) {
          if (!current) return currentTx;
          const next: SwitchTransaction = {
            ...current,
            ids: [...currentTx.ids],
            originalNativeIds: structuredClone(currentTx.originalNativeIds),
            outcomes: structuredClone(outcomes),
          };
          draft.transaction = next;
          return next;
        },
      }, "progress");
      if (committed.tx) currentTx = committed.tx;
    };

    const runVerifyPass = async (): Promise<void> => {
      const targetsToReload = currentTx.ids.filter((id) => !isSettled(id));
      for (let offset = 0; offset < targetsToReload.length; offset += 4) {
        if (this.#disposed) return;
        const batch = targetsToReload.slice(offset, offset + 4);
        await Promise.all(batch.map(async (id) => {
          const expectedNatives = currentTx.originalNativeIds[id] ?? [];
          const existing = this.#deps.bridges().find((b) => b.agentId === id);
          if (existing?.ready && sameEmail(existing.email, currentTx.targetEmail) &&
              (!expectedNatives.length || expectedNatives.every((nid) => existing.sessionIds.includes(nid)))) {
            outcomes[id] = { email: existing.email, verified: true };
            return;
          }
          try {
            await this.#deps.reloadAgent(id);
            outcomes[id] = await this.#waitForBridge(id, currentTx.targetEmail, expectedNatives, 10_000);
          } catch (error) {
            const kind = classifyReloadError(error);
            if (kind === "session-missing") {
              let agent: AgentDetail | null = null;
              let fetchFailed = false;
              try {
                agent = await this.#deps.fetchAgent(id);
              } catch {
                fetchFailed = true;
              }
              if (!fetchFailed && (agent === null || Boolean(agent.archivedAt) || (agent.status === "closed" && !pendingQuotaIds.has(id)))) {
                delete outcomes[id];
                currentTx = {
                  ...currentTx,
                  ids: currentTx.ids.filter((x) => x !== id),
                  originalNativeIds: Object.fromEntries(Object.entries(currentTx.originalNativeIds).filter(([key]) => key !== id)),
                };
              } else {
                outcomes[id] = { email: null, verified: false, reason: "reload-failed" };
                if (fetchFailed) uncertainIds.add(id);
              }
            } else if (kind === "workspace-missing") {
              const bridge = this.#deps.bridges().find((b) => b.agentId === id);
              if (!bridge) {
                // Old processes were all closed before the switch and the directory is gone,
                // so this session can never reload: settle it as a non-blocking skip.
                outcomes[id] = { email: null, verified: false, skipped: true, reason: "workspace-missing" };
              } else {
                // A live bridge (typically still on the old account) must keep protection.
                outcomes[id] = { email: bridge.email, verified: false, reason: "workspace-missing" };
              }
            } else {
              outcomes[id] = { email: null, verified: false, reason: "reload-failed" };
            }
          }
        }));
        // 每批结束先提交 outcomes（即使有新核验的健康会话也不得在提交前放行白名单）。
        if (!this.#disposed) await persistOutcomes();
      }
    };

    await runVerifyPass();
    if (!this.#disposed && !currentTx.ids.every(isSettled)) {
      await this.#sleep(1_000);
      if (!this.#disposed) await runVerifyPass();
    }

    if (currentTx.ids.every(isSettled)) {
      return settleSuccess();
    }

    const unsettled = currentTx.ids.filter((id) => !isSettled(id));
    const reasonLabels: Record<string, string> = {
      "reload-failed": "会话重载失败",
      "workspace-missing": "工作目录不存在",
      "login-mismatch": "登录后账号不匹配",
      "native-id-mismatch": "底层记录不一致",
      "runtime-not-ready": "启动未就绪",
      "session-missing": "会话已归档或不存在",
      "runtime-auth-failed": "运行时未登录（凭据存储/运行时故障）",
      "session-reload-failed": "会话恢复失败（账号已核验）",
    };
    const reasons = [...new Set(unsettled.map((id) => reasonLabels[outcomes[id]?.reason ?? ""] ?? "恢复待核验"))];
    const savedTx: SwitchTransaction = {
      ...this.#withSessionFailureLedger(currentTx, outcomes),
      phase: "recovery",
      outcomes,
      detail: `${unsettled.length} 个会话尚未完成新账号核验（${reasons.join("、")}），将自动重试恢复；若该会话已失效可点击跳过异常并解锁。`,
    };
    const persisted = await this.#persistRecoveryTx(currentTx, savedTx);
    const committed = persisted ? (this.transaction ?? savedTx) : savedTx;
    return { allVerified: false, outcomes, tx: committed, uncertainIds: [...uncertainIds], verifyStartedAt };
  }

  /**
   * v0.7.13: records every unsettled session's failure (target + reason class) into the
   * transaction's bounded per-session ledger, so the same session failing with the same
   * reason class under two different targets can be recognized as a session/runtime problem.
   * Consecutive duplicates (same target + reason) are collapsed; the ledger survives fallback
   * resets because it lives on the transaction, not on the per-attempt outcomes.
   */
  #withSessionFailureLedger(tx: SwitchTransaction, outcomes: SwitchTransaction["outcomes"]): SwitchTransaction {
    const unsettled = tx.ids.filter((id) => !outcomes[id]?.verified && !outcomes[id]?.skipped);
    if (!unsettled.length) return tx;
    const ledger: NonNullable<SwitchTransaction["sessionFailureLedger"]> = { ...(tx.sessionFailureLedger ?? {}) };
    for (const id of unsettled) {
      const reason = outcomes[id]?.reason ?? "reload-failed";
      const entries = [...(ledger[id] ?? [])];
      const last = entries.at(-1);
      if (!last || last.target !== tx.targetEmail || last.reason !== reason) {
        entries.push({ target: tx.targetEmail, reason });
      }
      ledger[id] = entries.slice(-16);
    }
    return { ...tx, sessionFailureLedger: ledger };
  }

  async #waitForBridge(
    agentId: string,
    expectedEmail: string,
    expectedNatives: readonly string[],
    timeoutMs: number,
  ): Promise<{ email: string | null; verified: boolean; reason?: string }> {
    const deadline = this.#now() + timeoutMs;
    let lastReason = "runtime-not-ready";
    let lastEmail: string | null = null;
    while (this.#now() < deadline && !this.#disposed) {
      const bridge = this.#deps.bridges().find((b) => b.agentId === agentId);
      if (bridge && !bridge.busy && bridge.ready) {
        lastEmail = bridge.email;
        if (!sameEmail(bridge.email, expectedEmail)) {
          lastReason = "login-mismatch";
        } else if (expectedNatives.length && !expectedNatives.every((nid) => bridge.sessionIds.includes(nid))) {
          lastReason = "native-id-mismatch";
        } else {
          return { email: bridge.email, verified: true };
        }
      }
      await this.#sleep(200);
    }
    return { email: lastEmail, verified: false, reason: lastReason };
  }

  /**
   * R114-r2 F1: historical oversized entries externalized by StateStore keep their metadata in
   * pendingResumes and their verbatim prose in ledger-payloads behind textRef. Only gate-blocked
   * deliverable paths need the body, so hydrate lazily and fail closed (needs-user-check) when the
   * content-addressed payload is missing or fails its integrity check.
   */
  async #hydrateResumeText(resume: PendingResume): Promise<PendingResume | null> {
    if (resume.text !== undefined || !resume.textRef) return resume;
    const text = await readLedgerTextPayload(dirname(this.#deps.state.filePath), resume.textRef);
    return text === null ? null : { ...resume, text };
  }

  async #markResumeTextUnavailable(resume: PendingResume): Promise<void> {
    try {
      await this.#deps.state.update((draft) => {
        const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
        if (!item) return;
        item.dispatchState = "needs-user-check";
        item.dispatchedAt = undefined;
        item.lastError = "闸门拒绝消息的外部正文存储不可读或已损坏，请人工核对原文后补发。";
      });
    } catch {
      // Keep the original metadata untouched if the ledger itself is unavailable/quarantined.
    }
    this.#deps.onChanged?.();
  }

  async #processOneResume(
    resume: PendingResume,
    currentEmail: string,
    activeAccountId: string,
    activeQuota: NormalizedAccountQuota | undefined,
    tx: SwitchTransaction | null,
  ): Promise<void> {
    if (resume.origin === "gate-blocked" && !resume.gateUndeliverable && resume.text === undefined && resume.textRef) {
      const hydrated = await this.#hydrateResumeText(resume);
      if (hydrated === null) {
        await this.#markResumeTextUnavailable(resume);
        return;
      }
      resume = hydrated;
    }
    // Reconcile previously dispatched or prepared resumes first.
    if (resume.dispatchState === "prepared") {
      await this.#deps.state.update((draft) => {
        const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
        if (item && item.dispatchState === "prepared") item.dispatchState = "pending";
      });
      resume = { ...resume, dispatchState: "pending" };
    } else if (resume.dispatchState === "dispatched") {
      const gateOrigin = resume.origin === "gate-blocked";
      const dispatchedEvidence = (window: TimelineTail): boolean => {
        if (timelineHasMessageId(window, resume.messageId)) return true;
        if (gateOrigin) return gateBlockedAlreadyRedelivered(window, resume);
        return hasNewActivityAfterTurn(window, resume.turnId, resume.lastUserMessageAt);
      };
      // R220/S-B2: sent-message/redelivery evidence may sit pages before a tool-heavy tail.
      // Gate resumes only need entries newer than the rejected boundary (throughSeqEnd);
      // regular resumes cover their original target turn through the newest page.
      const syntheticTurnId = resume.turnId.startsWith("snapshot:");
      const dispatchedOptions: TimelineTailOptions = gateOrigin || syntheticTurnId
        ? { throughSeqEnd: resume.timelineSeqEnd, evidence: dispatchedEvidence }
        : { targetTurnId: resume.turnId, evidence: dispatchedEvidence };
      const tail = await this.#deps.fetchTailTimeline(resume.agentId, dispatchedOptions).catch(() => null);
      if (tail && timelineHasMessageId(tail, resume.messageId)) {
        await this.#markSent(resume);
        return;
      }
      if (tail) {
        const truncated = isTimelineTruncated(tail);
        const archivedOrGone = Boolean(tail.agent?.archivedAt) || (!tail.agent && !truncated);
        if (gateOrigin) {
          // A gate-blocked message is settled by authoritative redelivery evidence only — a new
          // unrelated turn does not invalidate it (synthetic turnId never appears in timeline).
          if (archivedOrGone || gateBlockedAlreadyRedelivered(tail, resume)) {
            await this.#removePending(resume.agentId, resume.turnId, true);
            return;
          }
        } else if (archivedOrGone || hasNewActivityAfterTurn(tail, resume.turnId, resume.lastUserMessageAt)) {
          await this.#removePending(resume.agentId, resume.turnId, true);
          return;
        }
        // Absence in a truncated window is not authoritative: keep the dispatched row (below may
        // still surface the bounded 60s needs-user-check hint) instead of falsely settling it.
      }
      if (resume.dispatchedAt && this.#now() - resume.dispatchedAt >= DISPATCH_CHECK_TIMEOUT_MS) {
        await this.#deps.state.update((draft) => {
          const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
          if (item && item.dispatchState === "dispatched") {
            item.dispatchState = "needs-user-check";
            item.lastError = "未在 60 秒内确认续跑消息已启动，请核对会话后决定是否手动补发。";
          }
        });
      }
      return;
    }

    // v0.7.3 defect B: gate-rejected messages redeliver their ORIGINAL text after settlement,
    // independent of which account is now active (the message content is account-agnostic).
    if (resume.origin === "gate-blocked") {
      return this.#processGateBlockedResume(resume, currentEmail, activeQuota);
    }

    // Eligibility checks for `pending` resumes: never resume a switch-interrupted turn on the original exhausted account.
    if (resume.origin === "switch" && resume.switchId) {
      const switchedAway = !sameEmail(resume.failedEmail, currentEmail) && (!tx || tx.phase === "ready");
      if (!switchedAway) {
        // Also allow if original account is reached after a verified intermediate handoff.
        const returnedAfterHandoff = tx?.phase === "ready" && sameEmail(tx.targetEmail, currentEmail) &&
          tx.priorEmail && !sameEmail(tx.priorEmail, currentEmail) && (tx.completedAt ?? 0) > resume.createdAt;
        // R84 修复引入-3：用户取消已经打断的切号（InterruptForDrain 已实际 cancelAgent）时，
        // canceled 落账保留了 confirmed pendingResume；在原账号仍通过下方正额度检查时允许续跑该被中断回合一次。
        // 若原账号额度仍不足，下方 hasPositive 会拒绝并保留登记，待后续核验换号/恢复后处理。
        const canceledInterruptOnSameAccount = tx?.phase === "canceled" && tx.id === resume.switchId &&
          sameEmail(resume.failedEmail, currentEmail);
        if (!returnedAfterHandoff && !canceledInterruptOnSameAccount) return;
      }
    } else if (resume.origin !== "switch" && sameEmail(resume.failedEmail, currentEmail)) {
      // Same-account quota recovery requires a real verified return after failure AND fresh positive quota.
      const returned = tx?.phase === "ready" && sameEmail(tx.targetEmail, currentEmail) &&
        tx.priorEmail && !sameEmail(tx.priorEmail, currentEmail) && (tx.completedAt ?? 0) > resume.createdAt;
      if (!returned) return;
    }

    const activityEvidence = (window: TimelineTail): boolean =>
      hasNewActivityAfterTurn(window, resume.turnId, resume.lastUserMessageAt);
    // Backfilled "snapshot:<timestamp>" rows have no real timeline turnId to page back to:
    // keep the historical whole-turn tail window for them (agent activity fields still decide).
    const resumeWindowOptions: TimelineTailOptions = resume.turnId.startsWith("snapshot:")
      ? {}
      : { targetTurnId: resume.turnId, evidence: activityEvidence };
    const tail = await this.#deps.fetchTailTimeline(resume.agentId, resumeWindowOptions).catch(() => null);
    const agent = tail?.agent;
    if (!tail) {
      await this.#removePending(resume.agentId, resume.turnId, true);
      return;
    }
    if (!agent) {
      // R220/S-B2 fail-closed: a truncated window without a live snapshot is unknown, not gone.
      if (isTimelineTruncated(tail)) return;
      await this.#removePending(resume.agentId, resume.turnId, true);
      return;
    }
    if (agent.archivedAt || hasNewActivityAfterTurn(tail, resume.turnId, resume.lastUserMessageAt)) {
      await this.#removePending(resume.agentId, resume.turnId, true);
      return;
    }
    // R220/S-B2 fail-closed: cannot rule out hidden newer activity in a truncated window;
    // keep the pending resume for a later complete read instead of sending/dropping it.
    if (isTimelineTruncated(tail)) return;
    if (agent.activeTurn || agent.pendingPermissions?.length || !["idle", "closed", "error"].includes(agent.status)) {
      return;
    }

    // Verify positive balance for the session's CURRENT model (handles model changes before resume).
    if (!activeQuota || activeQuota.forbidden || activeQuota.restricted) return;
    const modelId = agent.model ?? resume.modelId;
    const groupId = resolveGroupForModel(modelId, activeQuota.groups);
    const group = groupId ? activeQuota.groups.find((g) => g.groupId === groupId) : activeQuota.groups[0];
    if (!group) return;
    const now = this.#now();
    const hasPositive = [group.w5h, group.weekly].every((w) =>
      isWindowUsable(w, now, ACTIVE_FRESH_MAX_AGE_MS) && w.remaining > 0,
    );
    if (!hasPositive) return;

    // Ensure the bridge is actually reloaded on `currentEmail` and ready.
    let bridge = this.#deps.bridges().find((b) => b.agentId === resume.agentId);
    if (!bridge || !bridge.ready || !sameEmail(bridge.email, currentEmail) || agent.status !== "idle") {
      try {
        await this.#deps.reloadAgent(resume.agentId);
        const verified = await this.#waitForBridge(resume.agentId, currentEmail, resume.nativeIds, 8_000);
        if (!verified.verified) return;
      } catch (error) {
        if (classifyReloadError(error) === "workspace-missing") {
          // Surface the wedged resume to the user instead of silently retrying forever.
          await this.#deps.state.update((draft) => {
            const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
            if (item) {
              item.dispatchState = "needs-user-check";
              item.lastError = "会话工作目录不存在，无法自动续跑，请修复目录后手动补发或归档会话。";
            }
          });
        }
        return;
      }
      bridge = this.#deps.bridges().find((b) => b.agentId === resume.agentId);
      if (!bridge?.ready || bridge.busy || !sameEmail(bridge.email, currentEmail)) return;
    }

    // Two-phase dispatch: prepared -> recheck -> dispatched -> send -> confirm
    await this.#deps.state.update((draft) => {
      const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
      if (item && item.dispatchState === "pending") item.dispatchState = "prepared";
    });

    const latestTail = await this.#deps.fetchTailTimeline(resume.agentId, resumeWindowOptions).catch(() => null);
    if (!latestTail?.agent || latestTail.agent.status !== "idle" || latestTail.agent.activeTurn ||
        hasNewActivityAfterTurn(latestTail, resume.turnId, resume.lastUserMessageAt) ||
        isTimelineTruncated(latestTail)) {
      await this.#deps.state.update((draft) => {
        const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
        if (item && item.dispatchState === "prepared") item.dispatchState = "pending";
      });
      return;
    }

    const dispatchedAt = this.#now();
    await this.#deps.state.update((draft) => {
      const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
      if (item && item.dispatchState === "prepared") {
        item.dispatchState = "dispatched";
        item.dispatchedAt = dispatchedAt;
      }
    });

    try {
      await this.#deps.sendResumeMessage(resume.agentId, resume.messageId, CONTINUATION_PROMPT);
    } catch (error) {
      // Only roll back to pending on definite pre-send schema/client rejections.
      if (error instanceof Error && (error.name === "ZodError" || error.message.includes("Update the Paseo host"))) {
        await this.#deps.state.update((draft) => {
          const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
          if (item && item.dispatchState === "dispatched") {
            item.dispatchState = "pending";
            item.dispatchedAt = undefined;
          }
        });
      }
      return;
    }

    // Briefly wait for confirmation in timeline.
    for (let i = 0; i < 6; i++) {
      await this.#sleep(250);
      const checkTail = await this.#deps.fetchTailTimeline(resume.agentId).catch(() => null);
      if (checkTail && timelineHasMessageId(checkTail, resume.messageId)) {
        await this.#markSent(resume);
        return;
      }
    }
  }

  /**
   * v0.7.3 defect B: dispatch one gate-rejected message after settlement. Differences from
   * quota/switch continuation resumes:
   * - sends the ORIGINAL rejected text verbatim (never CONTINUATION_PROMPT);
   * - no account-history eligibility and no hasNewActivityAfterTurn drop — a notification is
   *   new information, the session moving on does not invalidate it, and a partial manual
   *   re-send must not discard the remaining queued messages;
   * - authoritative timeline proof of prior redelivery (B4) before every send;
   * - per-session ordering is enforced by the caller (processResumes).
   * Transport eligibility (idle agent, bridge ready on the current account, fresh positive
   * quota) and the two-phase prepared→dispatched→confirm exactly-once protocol are shared with
   * the existing resumes, so quota-notice continuation coexists without duplication (distinct
   * turnId/dedup keys; a redelivered notification that fails on quota becomes a normal
   * quota-error resume of its NEW turn).
   */
  async #processGateBlockedResume(
    resume: PendingResume,
    currentEmail: string,
    activeQuota: NormalizedAccountQuota | undefined,
  ): Promise<void> {
    // Undeliverable payloads (empty/oversized) are surfaced for manual handling, never auto-sent.
    if (resume.gateUndeliverable) return;
    const redeliveryEvidence = (window: TimelineTail): boolean =>
      timelineHasMessageId(window, resume.messageId) || gateBlockedAlreadyRedelivered(window, resume);
    // R220/S-B2: prior-redelivery evidence can only exist newer than the rejected message
    // boundary (timelineSeqEnd). Cover that whole range across bounded pages before deciding.
    const windowOptions: TimelineTailOptions = {
      throughSeqEnd: resume.timelineSeqEnd,
      evidence: redeliveryEvidence,
    };
    const tail = await this.#deps.fetchTailTimeline(resume.agentId, windowOptions).catch(() => null);
    const agent = tail?.agent;
    if (!tail) {
      // R263/R1-M1: a transient timeline read failure is UNKNOWN, not proof of deletion. Keep the
      // pending resume untouched and never write sentKeys as if it had been delivered.
      return;
    }
    if (!agent) {
      // R220/S-B2 fail-closed: truncated window without a live snapshot is unknown, not gone.
      if (isTimelineTruncated(tail)) return;
      await this.#removePending(resume.agentId, resume.turnId, true);
      return;
    }
    if (agent.archivedAt) {
      await this.#removePending(resume.agentId, resume.turnId, true);
      return;
    }
    if (redeliveryEvidence(tail)) {
      console.warn("[antigravity-accounts] gate-blocked superseded " + JSON.stringify({
        agentId: gateBlockedLogId(resume.agentId), turnId: gateBlockedLogId(resume.turnId),
      }));
      await this.#removePending(resume.agentId, resume.turnId, true);
      return;
    }
    // R220/S-B2 fail-closed: when the evidence window is truncated and no redelivery proof was
    // found, absence is not authoritative — keep pending and do not risk a duplicate send.
    if (isTimelineTruncated(tail)) return;
    if (agent.activeTurn || agent.pendingPermissions?.length || !["idle", "closed", "error"].includes(agent.status)) {
      return;
    }

    if (!activeQuota || activeQuota.forbidden || activeQuota.restricted) return;
    const modelId = agent.model ?? resume.modelId;
    const groupId = resolveGroupForModel(modelId, activeQuota.groups);
    const group = groupId ? activeQuota.groups.find((g) => g.groupId === groupId) : activeQuota.groups[0];
    if (!group) return;
    const now = this.#now();
    const hasPositive = [group.w5h, group.weekly].every((w) =>
      isWindowUsable(w, now, ACTIVE_FRESH_MAX_AGE_MS) && w.remaining > 0,
    );
    if (!hasPositive) return;

    let bridge = this.#deps.bridges().find((b) => b.agentId === resume.agentId);
    if (!bridge || !bridge.ready || !sameEmail(bridge.email, currentEmail) || agent.status !== "idle") {
      try {
        await this.#deps.reloadAgent(resume.agentId);
        const verified = await this.#waitForBridge(resume.agentId, currentEmail, resume.nativeIds, 8_000);
        if (!verified.verified) return;
      } catch (error) {
        if (classifyReloadError(error) === "workspace-missing") {
          await this.#deps.state.update((draft) => {
            const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
            if (item) {
              item.dispatchState = "needs-user-check";
              item.lastError = "会话工作目录不存在，无法自动补发闸门消息，请修复目录后手动补发或归档会话。";
            }
          });
        }
        return;
      }
      bridge = this.#deps.bridges().find((b) => b.agentId === resume.agentId);
      if (!bridge?.ready || bridge.busy || !sameEmail(bridge.email, currentEmail)) return;
    }

    await this.#deps.state.update((draft) => {
      const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
      if (item && item.dispatchState === "pending") item.dispatchState = "prepared";
    });

    const latestTail = await this.#deps.fetchTailTimeline(resume.agentId, windowOptions).catch(() => null);
    if (!latestTail?.agent || latestTail.agent.status !== "idle" || latestTail.agent.activeTurn ||
        redeliveryEvidence(latestTail) || isTimelineTruncated(latestTail)) {
      await this.#deps.state.update((draft) => {
        const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
        if (item && item.dispatchState === "prepared") item.dispatchState = "pending";
      });
      return;
    }

    const dispatchedAt = this.#now();
    await this.#deps.state.update((draft) => {
      const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
      if (item && item.dispatchState === "prepared") {
        item.dispatchState = "dispatched";
        item.dispatchedAt = dispatchedAt;
      }
    });

    try {
      await this.#deps.sendResumeMessage(resume.agentId, resume.messageId, resume.text ?? "");
    } catch (error) {
      // Only roll back to pending on definite pre-send schema/client rejections.
      if (error instanceof Error && (error.name === "ZodError" || error.message.includes("Update the Paseo host"))) {
        await this.#deps.state.update((draft) => {
          const item = draft.pendingResumes.find((r) => r.agentId === resume.agentId && r.turnId === resume.turnId);
          if (item && item.dispatchState === "dispatched") {
            item.dispatchState = "pending";
            item.dispatchedAt = undefined;
          }
        });
      }
      return;
    }

    for (let i = 0; i < 6; i++) {
      await this.#sleep(250);
      const checkTail = await this.#deps.fetchTailTimeline(resume.agentId).catch(() => null);
      if (checkTail && timelineHasMessageId(checkTail, resume.messageId)) {
        console.warn("[antigravity-accounts] gate-blocked redelivered " + JSON.stringify({
          agentId: gateBlockedLogId(resume.agentId), turnId: gateBlockedLogId(resume.turnId),
        }));
        await this.#markSent(resume);
        return;
      }
    }
  }

  async #markSent(resume: PendingResume): Promise<void> {
    await this.#removePending(resume.agentId, resume.turnId, true);
  }

  /**
   * R34（派单 106-C）：切号期间受保护的会话集合——live 过滤、#pruneInactiveTxIds 与
   * #reloadAndVerify 的 session-missing 判定共用同一权威口径：
   * - 已确认的非 switch 待续跑（历史语义不变）；
   * - 尚未实测确认的 quota-notice：桥接已把软额度提示转译为 -32042 turn_failed，会话落
   *   status="error"（重载失败时可能落 closed）。即使确认尚未完成，切号也必须把该会话
   *   纳入重载集合，且不得在恢复轮被当作死会话裁剪，否则会话被遗留在旧账号死进程态。
   *   通知本身的确认/证伪仍由 reconcileQuotaNotices 独立裁决，保护集不越权确认。
   */
  #quotaProtectedIds(): Set<string> {
    return new Set(
      this.#deps.state.current.pendingResumes
        .filter((r) => (r.confirmed && r.origin !== "switch") || (r.origin === "quota-notice" && !r.confirmed))
        .map((r) => r.agentId),
    );
  }

  async #removePending(agentId: string, turnId: string, addSentDedup: boolean): Promise<void> {
    const key = resumeDedupKey(agentId, turnId);
    await this.#deps.state.update((draft) => {
      draft.pendingResumes = draft.pendingResumes.filter((r) => !(r.agentId === agentId && r.turnId === turnId));
      if (addSentDedup && !draft.sentKeys.includes(key)) {
        draft.sentKeys.push(key);
      }
    });
    this.#deps.onChanged?.();
  }

}
