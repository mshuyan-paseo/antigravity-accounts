import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { renameAtomic } from "./runtime-paths.ts";

export const QUOTA_NOTICE_TTL_MS = 30 * 60_000;
const MAX_NOTICES = 64;
const MAX_SENT_KEYS = 256;
const MAX_ELECTIONS = 15;
const MAX_BYTES = 8 * 1024 * 1024;
/** v0.7.3: upper bound of a gate-rejected message text kept in state.json (oversized -> needs-user-check). */
export const GATE_BLOCKED_TEXT_MAX = 262_144;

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
  triggerSource: z.enum(["quota-zero", "quota-error", "quota-notice", "target-fallback", "idle-low"]).optional(),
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

/**
 * Single atomic, crash-safe JSON state store replacing the 5 fragmented v1 journal files.
 */
export class StateStore {
  readonly filePath: string;
  readonly #legacyDir: string;
  readonly #now: () => number;
  #state: PluginState = emptyState();
  #loaded = false;
  #lane: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string, options: { now?: () => number } = {}) {
    this.#legacyDir = resolve(dataDir);
    this.filePath = resolve(dataDir, "state.json");
    this.#now = options.now ?? Date.now;
  }

  get current(): PluginState {
    return this.#state;
  }

  async load(): Promise<PluginState> {
    return this.#serialize(async () => {
      const { state: raw, migrated } = await this.#readOrMigrate();
      const { state, changed } = pruneState(raw, this.#now());
      this.#state = state;
      this.#loaded = true;
      if (migrated || changed) await this.#writeAtomic(state);
      return state;
    });
  }

  async update<T>(mutator: (draft: PluginState) => { next: PluginState; result: T } | void): Promise<T | undefined> {
    return this.#serialize(async () => {
      let migrated = false;
      if (!this.#loaded) {
        const res = await this.#readOrMigrate();
        migrated = res.migrated;
        this.#state = pruneState(res.state, this.#now()).state;
        this.#loaded = true;
      }
      const cloned = structuredClone(this.#state);
      const outcome = mutator(cloned);
      const candidate = outcome ? outcome.next : cloned;
      const { state } = pruneState(pluginStateSchema.parse(candidate), this.#now());
      if (migrated || JSON.stringify(state) !== JSON.stringify(this.#state)) {
        await this.#writeAtomic(state);
        this.#state = state;
      }
      return outcome ? outcome.result : undefined;
    });
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#lane.then(work);
    this.#lane = next.then(() => undefined, () => undefined);
    return next;
  }

  async #readOrMigrate(): Promise<{ state: PluginState; migrated: boolean }> {
    try {
      const handle = await open(this.filePath, "r");
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_BYTES) throw new Error("Invalid state.json size");
        const parsed = JSON.parse(await handle.readFile("utf8"));
        return { state: pluginStateSchema.parse(parsed), migrated: false };
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("无法读取插件状态账本 state.json");
      }
      return { state: await this.#migrateLegacyFiles(), migrated: true };
    }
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

  async #writeAtomic(data: PluginState): Promise<void> {
    const validated = pluginStateSchema.parse(data);
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await writeFile(tmp, JSON.stringify(validated), { mode: 0o600, flag: "wx", flush: true });
      await renameAtomic(tmp, this.filePath);
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }
}
