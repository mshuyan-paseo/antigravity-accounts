import assert from "node:assert/strict";
import test from "node:test";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { AccountNotifier } from "../server/notifications.ts";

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
