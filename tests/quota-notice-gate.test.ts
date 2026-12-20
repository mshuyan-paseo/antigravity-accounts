// R34 (dispatch 106-C): daemon-side gate for the bridge-translated soft-quota failure.
// The -32042 turn failure must register an UNCONFIRMED quota-notice (live quota verification
// via reconcileQuotaNotices decides), never a pre-confirmed quota-error, and must not spam the
// quota-suspect unmatched warning. contribute() cannot be safely instantiated in a unit test
// (repo pattern, see unhandled-rejection-wiring.test.ts), so the hook wiring is locked with
// deterministic source-structure assertions; the behavioral ledger proof lives at SwitchEngine
// level in transaction.test.ts (R34-T* tests).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import * as serverModule from "../index.server.ts";

const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
const mod = serverModule as unknown as Record<string, unknown>;

function region(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `end marker not found after ${startMarker}: ${endMarker}`);
  return source.slice(start, end);
}

const bridgeNoticeFailure = { code: "-32042", message: "You've reached your quota limit. Resets in 2h3m4s." };

test("R34-G1: BRIDGE_QUOTA_NOTICE_ERROR_CODE and isBridgeQuotaNoticeFailure are exported and match only the trimmed -32042 code", () => {
  assert.equal(mod.BRIDGE_QUOTA_NOTICE_ERROR_CODE, "-32042");
  const fn = mod.isBridgeQuotaNoticeFailure as ((e: { message: string; code?: string }) => boolean) | undefined;
  assert.equal(typeof fn, "function", "isBridgeQuotaNoticeFailure must be exported");
  assert.equal(fn!(bridgeNoticeFailure), true);
  assert.equal(fn!({ code: "  -32042  ", message: "x" }), true, "code is trimmed before comparison");
  assert.equal(fn!({ code: "-32043", message: "x" }), false);
  assert.equal(fn!({ code: "429", message: "quota exhausted" }), false);
  assert.equal(fn!({ message: "You've reached your quota limit." }), false, "message text alone never matches");
});

test("R34-G2: isExplicitQuotaFailure excludes the bridge notice code even with quota-shaped message text", () => {
  const fn = mod.isExplicitQuotaFailure as (e: { message: string; code?: string }) => boolean;
  // Without the exclusion the message text would match the quota patterns — the code must veto.
  assert.equal(fn(bridgeNoticeFailure), false, "translated soft notice is NOT an explicit hard quota failure");
  assert.equal(fn({ code: "-32042", message: "Your AI credits balance is too low to continue." }), false);
  // Hard quota errors keep immediate confirmation semantics.
  assert.equal(fn({ code: "account_quota_exhausted", message: "Your account quota has been exhausted" }), true);
  assert.equal(fn({ message: "Your model quota has been exhausted" }), true);
  assert.equal(fn({ message: "额度已耗尽，请稍后再试" }), true);
});

test("R34-G3: isQuotaSuspectFailure excludes the bridge notice code (no unmatched-warning spam)", () => {
  const fn = mod.isQuotaSuspectFailure as (e: { message: string; code?: string }) => boolean;
  assert.equal(fn(bridgeNoticeFailure), false, "translated soft notice never logs quota-suspect unmatched");
  assert.equal(fn({ code: "-32042", message: "Your AI credits balance is too low to continue." }), false);
  assert.equal(fn({ message: "weird quota-ish rejection text" }), true, "other suspects still logged for coverage tuning");
});

test("R34-G4 wiring: agent.turn.after prioritizes the bridge notice as UNCONFIRMED quota-notice with forced live polling", () => {
  const body = region('server.addHook("agent.turn.after"', "let launchReconcileCache");
  const noticeBranchStart = body.indexOf("isBridgeQuotaNoticeFailure(outcome.error)");
  assert.ok(noticeBranchStart >= 0, "turn.after must branch on isBridgeQuotaNoticeFailure(outcome.error)");
  const hardBranchStart = body.indexOf('origin: "quota-error"');
  assert.ok(hardBranchStart > noticeBranchStart, "the bridge-notice branch must come BEFORE the hard quota-error branch");
  const noticeBranch = body.slice(noticeBranchStart, hardBranchStart);
  assert.match(noticeBranch, /origin:\s*"quota-notice"/, "registers origin quota-notice");
  assert.ok(!noticeBranch.includes('"quota-error"'), "never writes quota-error for a soft notice");
  assert.ok(!noticeBranch.includes("confirmed"), "never pre-confirms; reconcileQuotaNotices decides");
  assert.match(noticeBranch, /recordQuotaStop\(/, "fallback registration even if the IPC quota-stop was lost during a hot reload");
  assert.match(noticeBranch, /forceActivePoll = true/, "forces a live quota poll");
  assert.match(noticeBranch, /activePollRequiredAfter = Math\.max\(/, "arms the poll demand deadline");
  assert.match(noticeBranch, /wakeTick\(\)/, "wakes the tick immediately");
});

test("R34-G5 wiring: isExplicitQuotaFailure and isQuotaSuspectFailure both exclude the bridge notice code at the root", () => {
  const explicitBody = region("export function isExplicitQuotaFailure", "export function isQuotaSuspectFailure");
  assert.match(explicitBody, /isBridgeQuotaNoticeFailure\(error\)/, "isExplicitQuotaFailure must exclude the bridge notice");
  const suspectBody = region("export function isQuotaSuspectFailure", "function summarizeCurrentQuota");
  assert.match(suspectBody, /isBridgeQuotaNoticeFailure\(error\)/, "isQuotaSuspectFailure must exclude the bridge notice");
  const hardBranch = region('if (outcome.kind === "failed" && isExplicitQuotaFailure(outcome.error))', "});");
  assert.match(hardBranch, /origin:\s*"quota-error"/, "hard quota errors keep origin quota-error (immediate confirmation)");
});
