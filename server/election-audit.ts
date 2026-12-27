/**
 * R198 v5 · 脱敏结构化决策审计：仅匿名 accountId 与 Score / R_eff / T_eff / u / k / reasonCode。
 * 绝不包含 email、token、cookie、Bearer 或任何凭据明文。
 */
import { createHash } from "node:crypto";
import type { AccountPhysics } from "./election-scoring.ts";

export type ElectionTriggerSource = "quota-zero" | "quota-error" | "quota-notice" | "target-fallback" | "idle-low" | "cold-idle-reclaim";
const ACCOUNT_PSEUDONYM_RE = /^account#[0-9a-f]{10}$/;

/** Stable short-hash pseudonym in the existing maskedAccount style (`email#<10hex>` → `account#<10hex>`). */
export function pseudonymizeAccountId(accountId: string): string {
  return "account#" + createHash("sha256").update(String(accountId ?? "")).digest("hex").slice(0, 10);
}

function logPseudonym(accountId: string): string {
  const raw = String(accountId ?? "");
  return ACCOUNT_PSEUDONYM_RE.test(raw) ? raw : pseudonymizeAccountId(raw);
}

/** R198 r1 suggestion-5: map final switchMode to the persisted election audit triggerSource. */
export function electionAuditTriggerSource(switchMode: string | undefined, fallback: ElectionTriggerSource): ElectionTriggerSource {
  if (switchMode === "cold-idle-reclaim") return "cold-idle-reclaim";
  if (switchMode === "idle-soft") return "idle-low";
  return fallback;
}

export interface DecisionAuditRecord {
  accountId: string;
  score: number;
  R_eff: number;
  T_eff: number;
  u: number;
  k: number | Record<string, number>;
  reasonCode: string;
}

function round8(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1e8) / 1e8;
}

export function decisionAuditRecord(input: {
  accountId: string;
  physics: Pick<AccountPhysics, "score" | "R_eff" | "T_eff" | "u" | "groups">;
  reasonCode: string;
}): DecisionAuditRecord {
  const groups = input.physics.groups;
  const k: number | Record<string, number> = groups.length === 1
    ? round8(groups[0]!.k)
    : Object.fromEntries(groups.map((g) => [g.groupId, round8(g.k)]));
  return {
    accountId: logPseudonym(input.accountId),
    score: round8(input.physics.score),
    R_eff: round8(input.physics.R_eff),
    T_eff: round8(input.physics.T_eff),
    u: round8(input.physics.u),
    k,
    reasonCode: input.reasonCode,
  };
}

export function decisionAuditLine(record: DecisionAuditRecord): string {
  // Explicit whitelist construction: callers cannot smuggle email/token fields into the log line.
  const safe: DecisionAuditRecord = {
    accountId: logPseudonym(record.accountId),
    score: round8(record.score),
    R_eff: round8(record.R_eff),
    T_eff: round8(record.T_eff),
    u: round8(record.u),
    k: typeof record.k === "number"
      ? round8(record.k)
      : Object.fromEntries(Object.entries(record.k).map(([gid, value]) => [String(gid), round8(value)])),
    reasonCode: String(record.reasonCode),
  };
  return "[antigravity-accounts] decision-audit " + JSON.stringify(safe);
}
