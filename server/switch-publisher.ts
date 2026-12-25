/**
 * 229-3 `SwitchPublisher`：唯一发布者。
 *
 * - 只从已提交账本快照（state.current.transaction 仅在 #writeAtomic 成功后替换）+ 明确显示输入投影；
 *   不读取内存局部 outcomes / inFlight / reservation。
 * - `republish()` 同步幂等：gate 仅在实际命令变化时 applyGate；committed ready 且真实换号才幂等记录 lastSwitch；
 *   最后 writer.update(guard)。
 * - r3 第 3 条：真实 RuntimeBroker.setGate 的写入路径为同步遍历已认证连接 → writeJson（仅 !socket.destroyed 时
 *   socket.write(JSON 字符串)；流错误经 socket 'error' 事件异步处理，正常不会同步 throw）。即使未来/注入的
 *   applyGate 同步抛错，本实现也保证：catch 后不推进 #lastAppliedGate（下次 republish 重试闸门），仍继续
 *   lastSwitch 与 writer.update(guaranteed guard 更新)，并通过 onError 上报（不把异常抛回已成功提交的业务流程）。
 */
import { sanitizeLogText } from "./error-log.ts";
import { gateOf, projectGuard } from "./switch-guard.ts";
import type { CommittedTxView, GateCommand, StartupCredential, SwitchGuardState } from "./switch-guard.ts";

export interface SwitchPublisherWriter {
  update(state: SwitchGuardState): void;
  recordSuccessfulSwitch(id: string, at?: number): void;
}

export interface SwitchPublisherDisplay {
  resuming: boolean;
  pendingResumeAgentIds: readonly string[];
  quotaWaiting: boolean;
  suppressIdlePendingResumes: boolean;
}

export interface SwitchPublisherOptions {
  readCommitted: () => CommittedTxView | null;
  /**
   * R114-r3 R3-R1: true when StateStore is in non-destructive capacity quarantine and the real
   * committed transaction is unknown. Distinct from readCommitted()===null ("definitely no tx").
   */
  ledgerQuarantined?: () => boolean;
  applyGate: (gate: GateCommand) => void;
  writer: SwitchPublisherWriter;
  readDisplay: () => SwitchPublisherDisplay;
  startupCredential?: StartupCredential;
  resolveAccountIdByEmail?: (email: string | null | undefined) => string | undefined;
  now?: () => number;
  /** applyGate 抛错时的上报钩子（默认脱敏 console.warn）。 */
  onError?: (error: unknown) => void;
}

export interface Publication {
  gate: GateCommand;
  guard: SwitchGuardState;
}

function sameLogin(a: string | null | undefined, b: string | null | undefined): boolean {
  const normalizedA = a?.trim().toLowerCase() || null;
  const normalizedB = b?.trim().toLowerCase() || null;
  return normalizedA === normalizedB;
}

/** 旧 transaction.ts #accountActuallyChanged 语义：只认真实换到另一个账号。 */
export function didAccountActuallyChange(
  tx: CommittedTxView,
  resolveAccountIdByEmail?: (email: string | null | undefined) => string | undefined,
): boolean {
  const beforeEmail = tx.originPriorEmail ?? tx.priorEmail ?? null;
  const resolvedBeforeId = beforeEmail && resolveAccountIdByEmail ? resolveAccountIdByEmail(beforeEmail) : undefined;
  const beforeAccountId = tx.originPriorAccountId ?? resolvedBeforeId;
  if (beforeAccountId && tx.accountId) return beforeAccountId !== tx.accountId;
  return Boolean(beforeEmail && tx.targetEmail && !sameLogin(beforeEmail, tx.targetEmail));
}

function sameGate(a: GateCommand, b: GateCommand): boolean {
  if (a.blocked !== b.blocked || a.allowAgentIds.length !== b.allowAgentIds.length) return false;
  for (let i = 0; i < a.allowAgentIds.length; i++) {
    if (a.allowAgentIds[i] !== b.allowAgentIds[i]) return false;
  }
  return true;
}

function cloneGate(gate: GateCommand): GateCommand {
  return { blocked: gate.blocked, allowAgentIds: [...gate.allowAgentIds] };
}

export class SwitchPublisher {
  readonly #readCommitted: () => CommittedTxView | null;
  readonly #ledgerQuarantined?: () => boolean;
  readonly #applyGate: (gate: GateCommand) => void;
  readonly #writer: SwitchPublisherWriter;
  readonly #readDisplay: () => SwitchPublisherDisplay;
  readonly #resolveAccountIdByEmail?: (email: string | null | undefined) => string | undefined;
  readonly #now: () => number;
  readonly #onError?: (error: unknown) => void;
  #startupCredential: StartupCredential;
  #lastAppliedGate: GateCommand | null = null;

  constructor(options: SwitchPublisherOptions) {
    this.#readCommitted = options.readCommitted;
    this.#ledgerQuarantined = options.ledgerQuarantined;
    this.#applyGate = options.applyGate;
    this.#writer = options.writer;
    this.#readDisplay = options.readDisplay;
    this.#startupCredential = options.startupCredential ?? "unknown";
    this.#resolveAccountIdByEmail = options.resolveAccountIdByEmail;
    this.#now = options.now ?? Date.now;
    this.#onError = options.onError;
  }

  /**
   * 启动按 readCurrentEmail 判定后设置；运行期每次凭据写入并核验为目标账号后，必须先
   * setStartupCredential("target") 再 republish()；不确定/非目标回 "unknown"/"other"。
   */
  setStartupCredential(credential: StartupCredential): void {
    this.#startupCredential = credential;
  }

  get startupCredential(): StartupCredential {
    return this.#startupCredential;
  }

  /** 最近一次实际成功应用过的 gate（只读副本，仅诊断；非权威）。 */
  get lastAppliedGate(): GateCommand | null {
    return this.#lastAppliedGate ? cloneGate(this.#lastAppliedGate) : null;
  }

  republish(): Publication {
    if (this.#ledgerQuarantined?.() === true) return this.#republishQuarantined();
    const tx = this.#readCommitted();
    const display = this.#readDisplay();
    const startupCredential = this.#startupCredential;
    const guard = projectGuard({
      tx,
      startupCredential,
      resuming: Boolean(display.resuming),
      pendingResumeAgentIds: display.pendingResumeAgentIds,
      quotaWaiting: Boolean(display.quotaWaiting),
      suppressIdlePendingResumes: Boolean(display.suppressIdlePendingResumes),
    });
    const gate = gateOf({ tx, startupCredential });
    let gateFailure: { error: unknown } | null = null;
    if (this.#lastAppliedGate === null || !sameGate(this.#lastAppliedGate, gate)) {
      const command = cloneGate(gate);
      try {
        this.#applyGate(command);
        this.#lastAppliedGate = cloneGate(command);
      } catch (error) {
        gateFailure = { error };
        // 不推进 #lastAppliedGate：下次 republish 会再次尝试应用完整闸门命令。
      }
    }
    let hookFailure: { error: unknown } | null = null;
    try {
      if (tx && tx.phase === "ready" && didAccountActuallyChange(tx, this.#resolveAccountIdByEmail)) {
        const completedAt = tx.completedAt;
        const at = typeof completedAt === "number" && Number.isFinite(completedAt) ? completedAt : this.#now();
        this.#writer.recordSuccessfulSwitch(tx.id, at);
      }
    } catch (error) {
      // 成功事实记录/守卫写盘异常不得把已成功提交的切号改判为失败；守卫 update 仍在 finally 中执行。
      hookFailure = { error };
    } finally {
      // r3 第 3 条：无论 applyGate 是否抛错、事实记录是否异常，最新守卫期望必须更新。
      this.#writer.update(guard);
    }
    const reported = gateFailure ?? hookFailure;
    if (reported !== null) {
      this.#report(reported.error);
    }
    return { gate: cloneGate(gate), guard };
  }

  /**
   * R114-r3 R3-R1: while capacity-quarantined the ledger's real switch state is unknown. Force
   * the gate closed with an empty allow-list, but never publish idle/gateBlocked:false and never
   * call writer.update: the pre-existing on-disk guard (possibly another generation's active
   * draining/recovery record) must stay intact so downstream goal engines keep deferring. Once
   * the ledger is repaired and retryLoadNow recovers, the normal path above recomputes both gate
   * and guard from the real committed transaction.
   */
  #republishQuarantined(): Publication {
    const guard = projectGuard({ tx: null, ledgerQuarantined: true });
    const gate = gateOf({ tx: null, ledgerQuarantined: true, startupCredential: this.#startupCredential });
    let gateFailure: { error: unknown } | null = null;
    if (this.#lastAppliedGate === null || !sameGate(this.#lastAppliedGate, gate)) {
      const command = cloneGate(gate);
      try {
        this.#applyGate(command);
        this.#lastAppliedGate = cloneGate(command);
      } catch (error) {
        gateFailure = { error };
      }
    }
    if (gateFailure !== null) this.#report(gateFailure.error);
    return { gate: cloneGate(gate), guard };
  }

  #report(error: unknown): void {
    if (this.#onError) {
      try { this.#onError(error); } catch { /* reporting must never break publish */ }
    } else {
      const raw = error instanceof Error ? error.message : String(error);
      console.warn("[antigravity-accounts] switch gate apply failed (non-fatal, guard still updated): " + sanitizeLogText(raw, { maxLength: 200, truncationMarker: "" }));
    }
  }
}
