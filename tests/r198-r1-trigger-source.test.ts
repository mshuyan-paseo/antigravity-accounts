/** R198 终审 r1 建议-5 红→绿：按 switchMode 映射审计触发源，只在最终提交成功后记一次；预选/核验阶段不再重复写审计。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";

test("R198-r1 建议-5: electionAuditTriggerSource 按 switchMode 映射 cold→cold-idle-reclaim / idle-soft→idle-low / hard 保留原额度触发源", async () => {
  const mod: any = await import("../server/election-audit.ts");
  assert.equal(typeof mod.electionAuditTriggerSource, "function", "election-audit.ts must export electionAuditTriggerSource");
  const map = mod.electionAuditTriggerSource;
  assert.equal(map("cold-idle-reclaim", "quota-zero"), "cold-idle-reclaim");
  assert.equal(map("cold-idle-reclaim", "quota-error"), "cold-idle-reclaim");
  assert.equal(map("idle-soft", "quota-zero"), "idle-low");
  assert.equal(map("idle-soft", "quota-error"), "idle-low");
  assert.equal(map("hard", "quota-zero"), "quota-zero");
  assert.equal(map("hard", "quota-error"), "quota-error");
  assert.equal(map("hard", "quota-notice"), "quota-notice");
  assert.equal(map("hard", "target-fallback"), "target-fallback");
  assert.equal(map(undefined, "quota-zero"), "quota-zero");
});

test("R198-r1 建议-5: index.server.ts 预选/核验阶段零 switch 审计写入，仅最终 commit 成功后按映射记一次", async () => {
  const source = await readFile(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  const evalStart = source.indexOf("async function evaluateAutoSwitch(");
  const evalEnd = source.indexOf("void initialized.then", evalStart);
  assert.ok(evalStart >= 0 && evalEnd > evalStart);
  const evaluateBody = source.slice(evalStart, evalEnd);
  // Only the non-switch exhausted wait audit remains inside evaluateAutoSwitch; switch decisions are audited after commit.
  assert.equal((evaluateBody.match(/recordElectionAudit\(/g) ?? []).length, 1, "evaluateAutoSwitch has exactly one audit call (non-switch wait only)");
  assert.match(evaluateBody, /if\s*\(decision\.action !== "switch"\)\s*await recordElectionAudit\(/, "evaluateAutoSwitch records only non-switch wait decisions");
  assert.ok(!/await recordElectionAudit\((?:cachedCold|liveCold|fastExhaustedDecision|cachedDecision)/.test(evaluateBody), "no preselect switch decision is audited before final commit");
  const runStart = source.indexOf("async function runTick(");
  const runBody = source.slice(runStart, evalStart);
  assert.equal((runBody.match(/recordElectionAudit\(/g) ?? []).length, 1, "runTick has exactly one final-commit audit call");
  assert.match(runBody, /electionAuditTriggerSource\(decision\.switchMode,\s*decision\.auditTriggerSource \?\? "quota-zero"\)/, "final commit maps trigger source by switchMode with original quota trigger fallback");
  assert.match(runBody, /if\s*\(switchSucceeded\)\s*\{[\s\S]{0,500}?await recordElectionAudit\(decision,\s*activeAccount\.id,\s*priorActiveQuota,\s*auditSource\)/, "only the successful final commit records one audit with mapped source");
  assert.ok(!runBody.includes('priorActiveQuota, "idle-low"'), "cold reclaim is no longer mislabeled as legacy idle-low");
  assert.match(source, /import\s*\{[^}]*electionAuditTriggerSource[^}]*\}\s*from\s*"\.\/server\/election-audit\.ts"/, "index imports mapping helper");
});
