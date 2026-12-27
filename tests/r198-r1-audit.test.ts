/** R198 终审 r1 建议-3 红→绿：决策审计日志层把 accountId 转为稳定短哈希假名 account#<10 hex>（沿用 maskedAccount 风格），绝不原样输出。 */
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_K_RESOLVER, scoreQuotaPhysics } from "../server/election-scoring.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0);
const HOUR = 3_600_000;

function physics() {
  const q: NormalizedAccountQuota = {
    fetchedAt: NOW, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining: 0.93, resetAt: NOW + 2 * HOUR, observedAt: NOW }, weekly: { remaining: 0.9, resetAt: NOW + 10 * HOUR, observedAt: NOW } }],
  };
  return scoreQuotaPhysics(q, ["gemini"], NOW, DEFAULT_K_RESOLVER);
}

test("R198-r1 建议-3: 审计日志 accountId 是稳定短哈希假名 account#<10 hex>，record 与 line 双层都不原样输出任何 id/邮箱样式输入", async () => {
  const mod: any = await import("../server/election-audit.ts");
  assert.equal(typeof mod.pseudonymizeAccountId, "function", "election-audit.ts must export pseudonymizeAccountId");
  const raw = "acct-person-7f3a";
  const p1 = mod.pseudonymizeAccountId(raw);
  const p2 = mod.pseudonymizeAccountId(raw);
  assert.match(p1, /^account#[0-9a-f]{10}$/, "stable short hash pseudonym matches existing maskedAccount style");
  assert.equal(p1, p2, "pseudonym must be stable across calls");
  assert.ok(!p1.includes(raw));
  assert.notEqual(p1, mod.pseudonymizeAccountId(raw + "-other"));
  const record = mod.decisionAuditRecord({ accountId: raw, physics: physics(), reasonCode: "higher-continuation-score" });
  assert.equal(record.accountId, p1, "record itself only carries pseudonym");
  const line = mod.decisionAuditLine(record);
  assert.ok(line.startsWith("[antigravity-accounts] decision-audit "));
  const payload = JSON.parse(line.slice("[antigravity-accounts] decision-audit ".length));
  assert.equal(payload.accountId, p1);
  assert.ok(!line.includes(raw), "raw accountId never appears in log line");
  assert.deepEqual(Object.keys(payload).sort(), ["R_eff", "T_eff", "accountId", "k", "reasonCode", "score", "u"]);
  // Passing an unhashed record directly into the log layer is still pseudonymized (log-layer enforcement).
  const rawLine = mod.decisionAuditLine({ ...record, accountId: raw });
  const rawPayload = JSON.parse(rawLine.slice("[antigravity-accounts] decision-audit ".length));
  assert.equal(rawPayload.accountId, p1, "log layer hashes raw accountId even when caller bypassed record helper");
  assert.ok(!rawLine.includes(raw));
  // Email-like raw value can never leak plaintext or local part.
  const emailLike = "secret.user@example.test";
  const emailLine = mod.decisionAuditLine({ ...record, accountId: emailLike });
  assert.ok(!emailLine.includes("secret.user") && !emailLine.includes("@example.test"), "email-like input is hashed, never echoed");
  assert.equal(JSON.parse(emailLine.slice("[antigravity-accounts] decision-audit ".length)).accountId, mod.pseudonymizeAccountId(emailLike));
});
