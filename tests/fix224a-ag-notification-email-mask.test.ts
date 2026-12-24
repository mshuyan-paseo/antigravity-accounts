/**
 * Dispatch 224-A / AG-01 阶段一（第 1 点）：系统通知保留可辨认的部分打码，但任何本地部都不得原样输出。
 *   - 本地部长度 ≤5：只留首字符 + "***"；更长：保持既有首 3 + "***" + 尾 2；普通域名原样保留。
 *   - 引号本地部（含内部 @ / 转义引号）、atext 标点、EAI 本地部同样不得原样输出。
 *   - 域字面量（IPv4/IPv6）不输出 IP。
 * 覆盖真实 AccountNotifier 三个推送出口：自动切号成功、自动切号失败（明确 detail / 回退 detail）、额度耗尽。
 * 自由文本内特殊形态地址的整封识别改由共享母版唯一扫描器回调完成（阶段二，等 224-M 母版就绪），此处不预写本地替代扫描器。
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { AccountNotifier, maskEmail, maskEmails } from "../server/notifications.ts";

function harness() {
  const sent: PluginNotificationSendInput[] = [];
  const notifier = new AccountNotifier({
    send: async (input): Promise<PluginNotificationSendResult> => {
      sent.push(input);
      return { status: "sent", notificationId: `n-${sent.length}` };
    },
  });
  return { notifier, sent };
}

test("224-A/AG-01(1) maskEmail: local parts of every length are masked; ≤5 keeps first character + ***, longer keeps the existing 3+2 shape, domain preserved", () => {
  assert.equal(maskEmail("a@example.com"), "a***@example.com");
  assert.equal(maskEmail("bob@example.org"), "b***@example.org");
  assert.equal(maskEmail("alice@example.com"), "a***@example.com", "the five-character local part from the incident is no longer in clear");
  assert.equal(maskEmail("abcde@example.com"), "a***@example.com", "length 5 is the inclusive short-local boundary");
  assert.equal(maskEmail("abcdef@example.com"), "abc***ef@example.com", "length 6 keeps the existing long-local format");
  assert.equal(maskEmail("backupaccount@example.test"), "bac***nt@example.test");
  assert.equal(maskEmail("first.last+tag@sub.example.co.uk"), "fir***ag@sub.example.co.uk");
  assert.equal(maskEmail("alice@example.com-please"), "a***@example.com-please", "plain domain text is preserved, including a hyphenated suffix");
  assert.equal(maskEmail("alice@example.中国"), "a***@example.中国", "IDN domain is preserved");
  assert.equal(maskEmail("alice"), "a***", "an isolated short local-style identifier without @ is not echoed verbatim either");
  assert.equal(maskEmail(""), "未知账号");
  assert.equal(maskEmail(null), "未知账号");
  assert.equal(maskEmail(undefined), "未知账号");
});

test("224-A/AG-01(1) maskEmail: quoted, escaped, atext and EAI local parts never come back verbatim; domains stay readable", () => {
  const cases: Array<{ input: string; domain: string; forbidden: string[] }> = [
    { input: "\"alice ops\"@example.com", domain: "@example.com", forbidden: ["alice ops", "\"alice ops\""] },
    { input: "\"a@b\"@example.com", domain: "@example.com", forbidden: ["\"a@b\"", "a@b"] },
    { input: "\"al\\\"ice\"@example.org", domain: "@example.org", forbidden: ["al\\\"ice", "\"al\\\"ice\""] },
    { input: "a&b@example.com", domain: "@example.com", forbidden: ["a&b"] },
    { input: "alice&bob@example.com", domain: "@example.com", forbidden: ["alice&bob"] },
    { input: "alice!@example.com", domain: "@example.com", forbidden: ["alice!"] },
    { input: "用户@example.com", domain: "@example.com", forbidden: ["用户"] },
    { input: "用户@example.中国", domain: "@example.中国", forbidden: ["用户"] },
    { input: "张三丰测试账号@例子.公司", domain: "@例子.公司", forbidden: ["张三丰测试账号"] },
    { input: "😀a@example.com", domain: "@example.com", forbidden: ["😀a"] },
  ];
  for (const { input, domain, forbidden } of cases) {
    const out = maskEmail(input);
    assert.ok(out.includes("***"), `masked output for ${input} keeps the *** marker`);
    assert.ok(out.endsWith(domain), `plain domain stays readable for ${input}: ${out}`);
    assert.ok(out.startsWith(out.includes('"') ? '"' : out[0]!), `masked local keeps its leading form for ${input}`);
    for (const leak of forbidden) assert.ok(!out.includes(leak), `maskEmail(${JSON.stringify(input)}) leaked ${JSON.stringify(leak)}: ${out}`);
    assert.notEqual(out, input);
  }
  assert.equal(maskEmail("\"alice ops\"@example.com"), "\"ali***ps\"@example.com", "long quoted content keeps a recognizable prefix/suffix inside balanced quotes");
  assert.equal(maskEmail("\"a@b\"@example.com"), "\"a***\"@example.com", "the internal @ never splits the quoted local part");
  assert.equal(maskEmail("用户@example.com"), "用***@example.com");
  assert.equal(maskEmail("😀a@example.com"), "😀***@example.com", "the first character is a whole Unicode code point");
  assert.equal(maskEmail("张三丰测试账号@例子.公司"), "张三丰***账号@例子.公司");
});

test("224-A/AG-01(1) maskEmail: domain literals never expose IPv4/IPv6 content", () => {
  const v4 = maskEmail("alice@[192.168.1.1]");
  assert.equal(v4, "a***@[域名已隐藏]");
  for (const fragment of ["192", "168", "1.1", "alice", "@["]) assert.ok(!v4.includes(fragment) || fragment === "@[", `IPv4 literal leaked ${fragment}: ${v4}`);
  assert.ok(!/\d/.test(v4), "the masked domain literal contains no address digits: " + v4);

  const v6 = maskEmail("bob@[IPv6:2001:db8::1]");
  assert.equal(v6, "b***@[域名已隐藏]");
  for (const fragment of ["2001", "db8", "IPv6", "bob"]) assert.ok(!v6.includes(fragment), `IPv6 literal leaked ${fragment}: ${v6}`);
  assert.ok(!/\d/.test(v6), "the masked domain literal contains no address digits: " + v6);
});

test("224-A/AG-01(1) AccountNotifier success push: short, quoted, EAI and domain-literal accounts stay partially recognizable with zero clear local part or IP", async () => {
  const { notifier, sent } = harness();
  await notifier.notifyAutoSwitchResult({ txId: "tx-224a-short", success: true, priorEmail: "alice@example.com", targetEmail: "bob@example.org" });
  assert.equal(sent[0]!.body, "已从 a***@example.com 切换到 b***@example.org，相关会话已恢复并核对登录。");
  assert.doesNotMatch(sent[0]!.body, /alice|bob/);

  // Every special form is masked when it is a settled account field (maskEmail), while surrounding prose is untouched.
  const forms = ["\"alice ops\"@example.com", "用户@example.org", "alice@[192.168.1.1]"];
  for (const prior of forms) {
    const { notifier: n, sent: s } = harness();
    await n.notifyAutoSwitchResult({ txId: "tx-prior-" + prior, success: true, priorEmail: prior, targetEmail: "bo@example.test" });
    const body = s[0]!.body;
    assert.ok(body.includes("b***@example.test"), "short target masked: " + body);
    assert.ok(body.startsWith("已从 ") && body.includes(" 切换到 b***@example.test，"), "prose preserved: " + body);
    assert.ok(!body.includes(prior), "prior account must not appear verbatim: " + body);
    for (const fragment of ["alice ops", "用户", "192.168", "168.1"]) assert.ok(!body.includes(fragment), `leaked ${fragment}: ${body}`);
  }
});

test("224-A/AG-01(1) AccountNotifier quota push: short and literal accounts keep a masked local part and never expose the raw address", async () => {
  const { notifier, sent } = harness();
  await notifier.notifyQuotaExhausted({ accountId: "acct-ag01-short", email: "alice@example.com", resetAt: null });
  assert.match(sent[0]!.body, /^a\*\*\*@example\.com 的额度已耗尽/);
  assert.ok(!sent[0]!.body.includes("alice@example.com"));

  await notifier.notifyQuotaExhausted({ accountId: "acct-ag01-literal", email: "bob@[192.168.1.1]", resetAt: null });
  assert.match(sent[1]!.body, /^b\*\*\*@\[域名已隐藏\] 的额度已耗尽/);
  for (const fragment of ["bob", "192.168", "168.1", "1.1]"]) assert.ok(!sent[1]!.body.includes(fragment), `quota push leaked ${fragment}: ${sent[1]!.body}`);

  await notifier.notifyQuotaExhausted({ accountId: "acct-ag01-quoted", email: "\"a@b\"@example.org", resetAt: null });
  assert.ok(!sent[2]!.body.includes("\"a@b\""), "quoted local part with an internal @ must not leak: " + sent[2]!.body);
  assert.match(sent[2]!.body, /^"a\*\*\*"@example\.org 的额度已耗尽/);
});

test("224-A/AG-01(1) AccountNotifier failure push: explicit detail whole-masks free text (229-1/U3) and the fallback detail masks the settled target; no account local part stays in clear", async () => {
  const { notifier, sent } = harness();
  const detail = "候选账号额度在切号前已变化或不可用。 已排除 bob@example.test，改为切换到 alice@example.org。";
  await notifier.notifyAutoSwitchResult({ txId: "tx-224a-fail-short", success: false, priorEmail: "alice@example.com", targetEmail: "bob@example.test", detail });
  const body = sent[0]!.body;
  assert.equal(body, "候选账号额度在切号前已变化或不可用。 已排除 [邮箱已隐藏]，改为切换到 [邮箱已隐藏]。");
  assert.doesNotMatch(body, /bob@|alice@|example\.test|example\.org|b\*\*\*|a\*\*\*/);

  await notifier.notifyAutoSwitchResult({ txId: "tx-224a-fail-fallback", success: false, priorEmail: null, targetEmail: "alice@example.org" });
  assert.match(sent[1]!.body, /切换到 a\*\*\*@example\.org 未完成/);
  assert.ok(!sent[1]!.body.includes("alice@example.org"));

  // Quoted/EAI targets still mask through the fallback template (maskEmail), before maskEmails sees the prose.
  await notifier.notifyAutoSwitchResult({ txId: "tx-224a-fail-fallback-quoted", success: false, priorEmail: null, targetEmail: "\"alice ops\"@example.com" });
  assert.ok(!sent[2]!.body.includes("alice ops"), "fallback detail must not echo a quoted local part: " + sent[2]!.body);
  assert.match(sent[2]!.body, /^切换到 "ali\*\*\*ps"@example\.com 未完成/);
});

test("224-A/AG-01(1) maskEmails free text whole-masks every address (229-1/U3) while structured maskEmail stays partial", () => {
  assert.equal(maskEmails("a@b.cc"), "[邮箱已隐藏]");
  assert.equal(maskEmails("alice@example.com"), "[邮箱已隐藏]");
  assert.equal(maskEmails("first.last+tag@sub.example.co.uk"), "[邮箱已隐藏]");
  assert.equal(maskEmails("见 alice@example.com 与 bob@example.org。"), "见 [邮箱已隐藏] 与 [邮箱已隐藏]。");
  for (const fragment of ["a***", "fir***", "alice", "bob", "example.com", "example.org", "b.cc"]) {
    assert.ok(!maskEmails("见 alice@example.com 与 bob@example.org。 first.last+tag@sub.example.co.uk a@b.cc").includes(fragment));
  }
  assert.equal(maskEmail("alice@example.com"), "a***@example.com", "结构化账号字段仍部分打码");
  assert.equal(maskEmail("first.last+tag@sub.example.co.uk"), "fir***ag@sub.example.co.uk");
  // Paths/credentials handled by the shared master before the local partial pass stay redacted as before.
  const mixed = maskEmails("token=not-for-view /home/alice/private.txt alice@example.com");
  assert.ok(!mixed.includes("not-for-view") && !mixed.includes("/home/alice") && !mixed.includes("alice@example.com"), mixed);
});
