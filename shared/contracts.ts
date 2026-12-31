import { accountUnavailabilityKinds, readFailureKinds, safeGoogleAccountUrl } from "./account-health.ts";
import { CREDENTIAL_SESSION0_STATUS, CREDENTIAL_SESSION0_WIN32 } from "./credential-access.ts";
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const quotaReadingSchema = z.object({ label: z.string(), remaining: z.number().nullable(), resetAt: z.string().nullable() });
const quotaSchema = z.object({
  windows: z.array(quotaReadingSchema),
  fetchedAt: z.string(),
});

const quotaMonitorSchema = z.object({
  status: z.enum(["idle", "checking", "ready", "unavailable"]),
  accountId: z.string().optional(),
  checkedAt: z.string().optional(),
  reason: z.string().optional(),
  groups: z.array(z.object({
    name: z.string(),
    state: z.enum(["ok", "low", "exhausted", "unknown"]),
    recoverAt: z.string().optional(),
    windows: z.array(quotaReadingSchema),
  })),
  previous: z.object({
    checkedAt: z.string(),
    groups: z.array(z.object({ name: z.string(), windows: z.array(quotaReadingSchema) })),
  }).optional(),
});

const quotaAutomationSchema = z.object({
  enabled: z.boolean(),
  status: z.enum(["off", "watching", "blocked", "recommended", "switching", "cooldown", "paused-credentials"]),
  reason: z.string().optional(),
  recommendedAccountId: z.string().optional(),
  standbyAccountId: z.string().optional(),
  checkedAt: z.string().optional(),
  nextRecoveryAt: z.string().optional(),
  lastAutoAt: z.string().optional(),
  lastElectionSummary: z.string().optional(),
});

const unavailabilitySchema = z.object({
  kind: z.enum(accountUnavailabilityKinds),
  reason: z.string().max(240),
  guidance: z.string().max(240).optional(),
  actionUrl: z.string().max(4096).refine((url) => safeGoogleAccountUrl(url) !== undefined).optional(),
  blockedUntil: z.number().int().positive().optional(),
  bannedCode: z.string().max(48).optional(),
});

const refreshReadingSchema = z.object({
  status: z.enum(["waiting", "checking", "updated", "failed", "skipped"]),
  fetchedAt: z.string().optional(),
  reason: z.enum(["read-failed", "timeout", "rate-limited", "temporary-network", "empty-quota", "host-degraded", ...accountUnavailabilityKinds, "no-reading", "account-changed", "not-new"]).optional(),
});

const quotaRefreshSchema = z.object({
  status: z.enum(["running", "complete", "partial", "failed"]),
  requestedAt: z.number(),
  finishedAt: z.number().optional(),
  message: z.string().optional(),
  accounts: z.array(refreshReadingSchema.extend({ accountId: z.string() })).optional(),
  origin: z.enum(["manual", "scheduled"]).optional(),
});

const readFailureSchema = z.object({
  kind: z.enum(readFailureKinds),
  at: z.number(),
  streak: z.number().int().nonnegative(),
  nextRetryAt: z.number(),
});

/**
 * Host-level observation health (never an account conclusion). `errorLog` is the sanitized
 * tail of the managed server's own data/logs/error.log and is only attached while degraded.
 * The server's own log records (timestamp + level) come first; other lines of the tail
 * window fill the remaining slots.
 */
const hostHealthSchema = z.object({
  degraded: z.boolean(),
  since: z.string().optional(),
  consecutiveTemporaryCycles: z.number().int().nonnegative(),
  errorLog: z.object({
    present: z.boolean(),
    lines: z.array(z.string().max(480)).max(20),
  }).optional(),
});

/**
 * 派单 152-B（R59/R60）：Windows 凭据读取被环境阻塞的结构化状态。仅当 WinCred 助手明确返回
 * win32=1312 时出现；未登录、偶发读取失败或其他错误不输出该字段（旧快照缺省仍合法）。
 */
const credentialAccessSchema = z.object({
  status: z.literal(CREDENTIAL_SESSION0_STATUS),
  win32Code: z.literal(CREDENTIAL_SESSION0_WIN32),
});

export const accountSchema = z.object({
  id: z.string(),
  email: z.string(),
  label: z.string().optional(),
  subscriptionTier: z.string().optional(),
  needsAuth: z.boolean().optional(),
  unavailability: unavailabilitySchema.optional(),
  readFailure: readFailureSchema.optional(),
  quota: quotaSchema.optional(),
});

export const snapshotSchema = z.object({
  epoch: z.string(),
  revision: z.number(),
  activeEmail: z.string().nullable(),
  targetEmail: z.string().nullable(),
  phase: z.string(),
  message: z.string(),
  /** 229-3/r2-2：引擎易失保存提示（不写入账本/守卫）；仅重试或入口失败期间存在。 */
  persistenceNotice: z.object({
    kind: z.enum(["not-started", "retrying"]),
    message: z.string(),
  }).optional(),
  /** 229-3/U3：账本损坏备份重置/暂不可读降级告警（恢复后清除）。 */
  ledgerWarning: z.string().optional(),
  accounts: z.array(accountSchema),
  sessions: z.array(z.object({
    id: z.string(),
    title: z.string(),
    phase: z.string(),
    accountEmail: z.string().nullable(),
    detail: z.string().optional(),
    needsUserCheck: z.boolean().optional(),
    /** R263/R1-S4: true only when at least one needs-user-check row is not gateUndeliverable. */
    needsUserCheckRetryable: z.boolean().optional(),
    attention: z.boolean().optional(),
    canReload: z.boolean().optional(),
  })),
  operationId: z.string().nullable(),
  ready: z.boolean(),
  /** v0.7.4 G5：生成重试耗尽自动续跑配置（默认开启；数值配置经 set-auto-continue 调整）。 */
  autoContinue: z.object({
    enabled: z.boolean(),
    maxPerTurn: z.number().int(),
    breakerMax: z.number().int(),
  }).optional(),
  /** R198 v5：冷缓存空闲归位开关（默认开启；经 set-cold-idle-reclaim 持久化调整）。 */
  coldIdleReclaimEnabled: z.boolean().optional(),
  switchAllowed: z.boolean().optional(),
  cancelAllowed: z.boolean().optional(),
  skipRecoveryAllowed: z.boolean().optional(),
  runtimeManaged: z.boolean(),
  activeQuotaGroups: z.array(z.string()).optional(),
  quotaMonitor: quotaMonitorSchema.optional(),
  quotaAutomation: quotaAutomationSchema.optional(),
  quotaRefresh: quotaRefreshSchema.optional(),
  hostHealth: hostHealthSchema.optional(),
  credentialAccess: credentialAccessSchema.optional(),
});

const operationSchema = z.object({
  action: z.enum([
    "refresh", "recheck", "switch", "cancel", "retry", "authorize",
    "submit-authorization", "complete-authorization", "cancel-authorization",
    "remove", "set-auto-switch", "set-auto-continue", "set-cold-idle-reclaim", "retry-resume", "skip-recovery",
    "reload-session",
  ]),
  accountId: z.string().min(1).max(160).optional(),
  agentId: z.string().min(1).max(160).optional(),
  operationId: z.string().min(1).max(160).optional(),
  code: z.string().min(1).max(4096).optional(),
  authorizationClaim: z.string().min(1).max(160).optional(),
  enabled: z.boolean().optional(),
  /** v0.7.4 set-auto-continue：单外层回合续跑上限（0–10）。 */
  maxPerTurn: z.number().int().min(0).max(10).optional(),
  /** v0.7.4 set-auto-continue：每会话 10 分钟滑动窗口熔断阈值（1–100）。 */
  breakerMax: z.number().int().min(1).max(100).optional(),
});

export type Account = z.infer<typeof accountSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;
export type QuotaMonitorView = z.infer<typeof quotaMonitorSchema>;
export type QuotaRefreshView = z.infer<typeof quotaRefreshSchema>;
export type RefreshReadingView = z.infer<typeof refreshReadingSchema>;
export type OperationInput = z.infer<typeof operationSchema>;

/**
 * R228/S-B6: every management contract carries an explicit permission declaration instead of
 * relying on the SDK's implicit default. All four require `daemon.manage` exactly as before —
 * this is an explicit, narrower-or-equal declaration and never widens the permission boundary.
 */
const MANAGEMENT_PERMISSIONS = ["daemon.manage"] as const;

export const getSnapshot = defineRpc({
  name: "accounts.snapshot",
  input: z.object({}),
  output: snapshotSchema,
  permissions: MANAGEMENT_PERMISSIONS,
});
export const resumeQuotaTurns = defineRpc({
  name: "accounts.resume-quota",
  input: z.object({
    agentIds: z.array(z.uuid()).min(1).max(16),
    backfill: z.array(z.object({
      id: z.uuid(),
      expectedLastUserAt: z.iso.datetime({ offset: true }),
      basis: z.literal("user-confirmed"),
    })).max(16).optional(),
  }),
  output: z.object({ sessions: z.array(z.object({ id: z.uuid(), state: z.enum(["pending", "reserved", "sent", "unconfirmed"]) })) }),
  permissions: MANAGEMENT_PERMISSIONS,
});
export const control = defineRpc({
  name: "accounts.control",
  input: operationSchema,
  output: z.object({
    snapshot: snapshotSchema,
    authorizationUrl: z.string().optional(),
    authorizationClaim: z.string().optional(),
    /** R263/R1-S4: retry-resume reports how many needs-user-check rows were actually reset. */
    retriedCount: z.number().int().nonnegative().optional(),
  }),
  permissions: MANAGEMENT_PERMISSIONS,
});
export const statusUpdates = defineSubscription({
  name: "accounts.status",
  input: z.object({
    // 客户端重订阅令牌：useSubscription 按输入浅比较决定是否重订阅，断线自愈重连靠此字段
    // 变化触发（有界退避，见 client/use-status-subscription.ts）。服务端不消费该字段；
    // 可选以向后兼容不发送它的旧客户端。不得删除（对齐 dsh-orchestrator statusUpdates 契约）。
    reconnectSeq: z.number().int().nonnegative().optional(),
  }),
  event: snapshotSchema,
  permissions: MANAGEMENT_PERMISSIONS,
});
