import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { settledSwitchAccounts } from "../index.server.ts";
import { AccountNotifier, maskEmail, maskEmails } from "../server/notifications.ts";

function harness(options: { fail?: boolean; status?: PluginNotificationSendResult["status"] } = {}) {
  const sent: PluginNotificationSendInput[] = [];
  const results: string[] = [];
  const notifier = new AccountNotifier({
    send: async (input) => {
      sent.push(input);
      if (options.fail) throw new Error("transport down");
      return options.status === "suppressed"
        ? { status: "suppressed", reason: "focused" }
        : options.status === "deduplicated"
          ? { status: "deduplicated" }
          : options.status === "rate_limited"
            ? { status: "rate_limited" }
            : { status: "sent", notificationId: `n-${sent.length}` };
    },
    onResult: (kind, status, reason) => results.push(`${kind}:${status}${reason ? `:${reason}` : ""}`),
  });
  return { notifier, sent, results };
}

test("auto-switch alerts fire once per transaction with a stable key and masked emails", async () => {
  const { notifier, sent } = harness();
  await notifier.notifyAutoSwitchResult({
    txId: "tx-1", success: true,
    priorEmail: "longusername@example.test", targetEmail: "backupaccount@example.test",
  });
  await notifier.notifyAutoSwitchResult({ txId: "tx-1", success: true, priorEmail: "a@b.c", targetEmail: "d@e.f" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.key, "agy-switch:tx-1");
  assert.deepEqual(sent[0]!.open, { type: "screen", screenId: "accounts" });
  assert.ok(sent[0]!.title.length <= 160);
  assert.ok(sent[0]!.body.length <= 500);
  assert.doesNotMatch(sent[0]!.body, /longusername|backupaccount/, "emails must be masked");
  assert.match(sent[0]!.body, /lon\*\*\*me@example\.test/);

  await notifier.notifyAutoSwitchResult({ txId: "tx-2", success: false, priorEmail: null, targetEmail: "x@y.z", detail: "切号未完成，正在自动重试。" });
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.title, /待恢复/);
});

test("quota exhaustion alerts are episode-scoped and re-arm after recovery or a new reset boundary", async () => {
  const { notifier, sent } = harness();
  const base = { accountId: "acct-1", email: "someone@example.test", resetAt: 1_900_000_000_000 };
  await notifier.notifyQuotaExhausted(base);
  await notifier.notifyQuotaExhausted(base);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.key, `agy-exhausted:acct-1:${base.resetAt}`);
  assert.ok(sent[0]!.key!.length <= 128);

  // A new reset boundary is a new episode.
  await notifier.notifyQuotaExhausted({ ...base, resetAt: base.resetAt + 3_600_000 });
  assert.equal(sent.length, 2);

  // Recovery re-arms the same episode key.
  notifier.resetExhaustion("acct-1");
  await notifier.notifyQuotaExhausted(base);
  assert.equal(sent.length, 3);

  // Unknown reset uses a stable "unknown" episode.
  await notifier.notifyQuotaExhausted({ accountId: "acct-2", email: null, resetAt: null });
  await notifier.notifyQuotaExhausted({ accountId: "acct-2", email: null, resetAt: undefined });
  assert.equal(sent.length, 4);
  assert.equal(sent[3]!.key, "agy-exhausted:acct-2:unknown");
});

test("all-unavailable alerts fire once per continuous episode", async () => {
  const { notifier, sent } = harness();
  await notifier.notifyAllAccountsUnavailable();
  await notifier.notifyAllAccountsUnavailable();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.key, "agy-all-unavailable");
  notifier.resetAvailability();
  await notifier.notifyAllAccountsUnavailable();
  assert.equal(sent.length, 2);
});

test("transport failures and rate limits never throw into the caller", async () => {
  const failing = harness({ fail: true });
  await failing.notifier.notifyAllAccountsUnavailable();
  assert.deepEqual(failing.results, ["all-unavailable:error"]);

  const limited = harness({ status: "rate_limited" });
  await limited.notifier.notifyQuotaExhausted({ accountId: "a", email: "a@b.c", resetAt: 1 });
  assert.deepEqual(limited.results, ["quota-exhausted:rate_limited"]);

  const dedup = harness({ status: "deduplicated" });
  await dedup.notifier.notifyAutoSwitchResult({ txId: "t", success: true, priorEmail: null, targetEmail: "a@b.c" });
  assert.deepEqual(dedup.results, ["auto-switch:deduplicated"]);
});

test("0.21.3 suppressed/focused result is type-compatible and logs its reason", async () => {
  const suppressed = harness({ status: "suppressed" });
  await suppressed.notifier.notifyAutoSwitchResult({ txId: "t", success: true, priorEmail: null, targetEmail: "a@b.c" });
  assert.deepEqual(suppressed.sent.map((input) => input.key), ["agy-switch:t"]);
  assert.deepEqual(suppressed.results, ["auto-switch:suppressed:focused"]);
});

test("v0.7.1: a failure detail naming accounts in clear never reaches the push body unmasked", async () => {
  const { notifier, sent } = harness();
  // The exact detail the switch engine writes on a fallback re-election (transaction.ts).
  const detail = "候选账号额度在切号前已变化或不可用。 已排除 backupaccount@example.test，改为切换到 thirdaccount@example.test。";
  await notifier.notifyAutoSwitchResult({ txId: "tx-reject", success: false, priorEmail: "originaccount@example.test", targetEmail: "backupaccount@example.test", detail });
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.title, /待恢复/);
  assert.doesNotMatch(sent[0]!.body, /backupaccount|thirdaccount|originaccount/, "no local part in clear");
  assert.match(sent[0]!.body, /bac\*\*\*nt@example\.test/, "the excluded account stays recognizable, masked");
  assert.match(sent[0]!.body, /thi\*\*\*nt@example\.test/, "the newly elected account stays recognizable, masked");
  // Several addresses in one text are all masked, and the sentence around them is untouched.
  assert.match(sent[0]!.body, /已排除 bac\*\*\*nt@example\.test，改为切换到 thi\*\*\*nt@example\.test。/);
  // The fallback detail (no detail supplied) masks the target as before.
  await notifier.notifyAutoSwitchResult({ txId: "tx-nodetail", success: false, priorEmail: null, targetEmail: "backupaccount@example.test" });
  assert.match(sent[1]!.body, /切换到 bac\*\*\*nt@example\.test 未完成/);
  assert.ok(sent.every((input) => input.body.length <= 500));
});

test("v0.7.1: maskEmails masks every address in free text and leaves the rest alone", () => {
  // fix 224-A / AG-01（契约变更，按派单更新既有期望）：任何长度的本地部都必须打码，
  // 长度 ≤5 只留首字符 + ***，更长的保持首 3 + *** + 尾 2；域名保留。
  assert.equal(maskEmails("a@b.cc"), "a***@b.cc"); // was "a@b.cc" while short local parts leaked in clear
  assert.equal(maskEmails("first.last+tag@sub.example.co.uk"), "fir***ag@sub.example.co.uk");
  assert.equal(
    maskEmails("已排除 one@example.test，改为切换到 two.name@example.test。"),
    "已排除 o***@example.test，改为切换到 two***me@example.test。",
  );
  // A trailing sentence dot, a comma or a Chinese full stop is not part of the address.
  assert.equal(maskEmails("x.y@example.test."), "x***@example.test.");
  assert.equal(maskEmails("see longname@example.test, then other@example.test;"), "see lon\*\*\*me@example.test, then o***@example.test;");
  assert.equal(maskEmails("no address here"), "no address here");
  assert.equal(maskEmail(""), "未知账号");
  assert.equal(maskEmail(null), "未知账号");
});

test("v0.7.1: a fallback re-election reports the final target and the original prior account", () => {
  // What the engine saves after re-electing a new target (transaction.ts #handleTargetFailure):
  // `priorEmail` becomes the current account and `originPriorEmail` keeps the starting one.
  const reelected = {
    targetEmail: "third@example.test",
    priorEmail: "backup@example.test",
    originPriorEmail: "origin@example.test",
  };
  assert.deepEqual(settledSwitchAccounts(reelected, "backup@example.test"), { priorEmail: "origin@example.test", targetEmail: "third@example.test" });
  // Without a re-election the settled prior is the original prior and `originPriorEmail` may be absent.
  assert.deepEqual(settledSwitchAccounts({ targetEmail: "backup@example.test", priorEmail: "origin@example.test" }, "backup@example.test"), { priorEmail: "origin@example.test", targetEmail: "backup@example.test" });
  // A null origin (no account was active) is reported as null, never as the requested target.
  assert.deepEqual(settledSwitchAccounts({ targetEmail: "backup@example.test", priorEmail: null, originPriorEmail: null }, "backup@example.test"), { priorEmail: null, targetEmail: "backup@example.test" });
  // No settled record (the engine threw before settling): the requested target is the best known answer.
  assert.deepEqual(settledSwitchAccounts(null, "backup@example.test"), { priorEmail: null, targetEmail: "backup@example.test" });
  assert.deepEqual(settledSwitchAccounts(undefined, "backup@example.test"), { priorEmail: null, targetEmail: "backup@example.test" });
});

test("v0.7.1 wiring: both auto-switch notifications report the settled accounts, never the requested target", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  // The accounts are resolved once, from the settled transaction, before either outcome branches.
  assert.match(source, /const reported = settledSwitchAccounts\(settled, target\.email\);/);
  const calls = source.match(/notifyAutoSwitchResult\(\{[^}]*\}\)/g) ?? [];
  assert.equal(calls.length, 2, "one notification per outcome (success, recovery)");
  for (const call of calls) {
    assert.match(call, /\.\.\.reported/, call);
    assert.doesNotMatch(call, /targetEmail: target\.email/, "the requested target must not be reported directly: " + call);
    assert.doesNotMatch(call, /priorEmail: settled/, call);
  }
});
