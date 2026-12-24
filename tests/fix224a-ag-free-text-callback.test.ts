/**
 * Dispatch 224-A / AG-01 stage 2 (after 224-M master callback):
 * `maskEmails` must delegate free-text email recognition to the shared master's unique scanner
 * with `emailPlaceholder: (address) => maskEmail(address)`; the local ASCII EMAIL_IN_TEXT regex
 * is deleted. Structured single-account fields keep using maskEmail exactly once (stage-1 boundary).
 *
 * Contract assertions below distinguish:
 *   - every recognized address is replaced by the partial mask returned by maskEmail, punctuation
 *     and surrounding prose preserved (short, quoted/escaped, atext, EAI, IDN/version-like domains,
 *     IPv4/IPv6 literals -> no IP);
 *   - long local parts stay intact as `aaa***aa@…` because `***` breaks the long-secret run;
 *   - a multi-label domain with total length ≥32 but every label <32 survives whole;
 *   - per the finalized 224-M contract, a single contiguous domain-label run ≥32 characters is
 *     deliberately still handled by the subsequent long-secret heuristic → `[REDACTED]` in that
 *     label only, while the masked local part and remaining labels are preserved. This is expected
 *     safety behavior, not a defect and not an exception for callback output.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { AccountNotifier, maskEmails } from "../server/notifications.ts";

test("224-A/AG-01(2) free text via master callback: short locals and sentence punctuation", () => {
  assert.equal(maskEmails("见 alice@example.com、bob@example.org。"), "见 a***@example.com、b***@example.org。");
  assert.equal(
    maskEmails("已排除 alice@example.com，改为切换到 bob@example.org。"),
    "已排除 a***@example.com，改为切换到 b***@example.org。",
  );
  assert.equal(
    maskEmails("a@b.cc / x.y@example.test. / first.last+tag@sub.example.co.uk / other@example.test"),
    "a***@b.cc / x***@example.test. / fir***ag@sub.example.co.uk / o***@example.test",
    "short/long ASCII locals all masked; trailing sentence dot stays outside the address",
  );
  assert.equal(maskEmails("no address here"), "no address here");
});

test("224-A/AG-01(2) free text via master callback: quoted local with space, internal @ and escaped quote; atext punctuation", () => {
  assert.equal(
    maskEmails('引号一 "alice ops"@example.com 与 "a@b"@example.com 与 "al\\"ice"@example.org 结束。'),
    '引号一 "ali***ps"@example.com 与 "a***"@example.com 与 "al\\***ce"@example.org 结束。',
    "quoted local parts are one address each (internal @ never splits), masked inside balanced quotes, prose untouched",
  );
  assert.equal(
    maskEmails("atext: a&b@example.com / alice&bob@example.com / alice!@example.com"),
    "atext: a***@example.com / ali***ob@example.com / ali***e!@example.com",
    "RFC 5322 atext punctuation is recognized as part of the local part by the master scanner",
  );
});

test("224-A/AG-01(2) free text via master callback: EAI, mixed-script IDN and version-prefixed real domains", () => {
  assert.equal(
    maskEmails("EAI: 用户@example.com；张三丰测试账号@例子.公司；alice@example.中国。"),
    "EAI: 用***@example.com；张三丰***账号@例子.公司；a***@example.中国。",
  );
  assert.equal(
    maskEmails("IDN: alice@vermögensberater.example.com 与 alice@example.vermögensberater 与 alice@例子.公司。"),
    "IDN: a***@vermögensberater.example.com 与 a***@example.vermögensberater 与 a***@例子.公司。",
    "mixed-script IDN labels stay readable as the preserved domain",
  );
  assert.equal(
    maskEmails("版本: 见 alice@v1.2.3-rc.example.com 与 v1.2.3-rc.example.com 与 bob@example.org。"),
    "版本: 见 a***@v1.2.3-rc.example.com 与 v1.2.3-rc.example.com 与 b***@example.org。",
    "a real address under a version-like prefix is recognized whole and masked; the bare version string is untouched",
  );
});

test("224-A/AG-01(2) free text via master callback: IPv4/IPv6 domain literals never expose an IP", () => {
  const out = maskEmails("IP: 已排除 alice@[192.168.1.1]，改用 bob@[IPv6:2001:db8::1]。");
  assert.equal(out, "IP: 已排除 a***@[域名已隐藏]，改用 b***@[域名已隐藏]。");
  for (const fragment of ["alice", "bob", "192.168", "168.1", "2001", "db8", "IPv6"]) {
    assert.ok(!out.includes(fragment), `leaked ${fragment}: ${out}`);
  }
  assert.ok(!/\d/.test(out), "no digits from either literal survive: " + out);
});

test("224-A/AG-01(2) free text via master callback: long local parts ≥32 and multi-label domains with each label <32 stay intact", () => {
  const local32 = "a".repeat(32);
  const local40 = "a".repeat(40);
  const local64 = "a".repeat(64);
  const longLocals = maskEmails(
    `长本地: ${local32}@example.com 与 ${local40}@example.com 与 ${local64}@example.com 与 "${local40}"@example.com`,
  );
  assert.equal(
    longLocals,
    '长本地: aaa***aa@example.com 与 aaa***aa@example.com 与 aaa***aa@example.com 与 "aaa***aa"@example.com',
    "*** breaks the long-secret run so maskEmail's own partial mask is not mangled by the follow-up heuristic",
  );
  assert.ok(!longLocals.includes("[REDACTED]"));
  for (const raw of [local32, local40, local64]) assert.ok(!longLocals.includes(raw));

  assert.equal(
    maskEmails("多标签: alice@abcdefghij.klmnopqrst.uvwxyzabcd.example.com 完。"),
    "多标签: a***@abcdefghij.klmnopqrst.uvwxyzabcd.example.com 完。",
    "total domain length is ≥32 but each dot-separated label is <32: the preserved domain is complete",
  );
  const label31 = "b".repeat(31);
  assert.equal(
    maskEmails(`边界31: alice@${label31}.example.com 完。`),
    `边界31: a***@${label31}.example.com 完。`,
    "31-character label is below the long-secret threshold and stays complete",
  );
});

test("224-A/AG-01(2) free text via master callback: single contiguous domain-label run ≥32 follows the finalized long-secret contract → [REDACTED]", () => {
  const label32 = "b".repeat(32);
  const label40 = "b".repeat(40);
  const local40 = "a".repeat(40);
  assert.equal(
    maskEmails(`长标签32: alice@${label32}.example.com 完。`),
    "长标签32: a***@[REDACTED].example.com 完。",
    "32-char single label is a long-secret run per 224-M contract",
  );
  assert.equal(
    maskEmails(`长标签40: alice@${label40}.example.com 完。`),
    "长标签40: a***@[REDACTED].example.com 完。",
  );
  assert.equal(
    maskEmails("连字符长标签: alice@long-hyphenated-domain-label-segment-xx.example.com 完。"),
    "连字符长标签: a***@[REDACTED].example.com 完。",
    "hyphen is inside the master long-secret character class, so the contiguous run is covered",
  );
  assert.equal(
    maskEmails(`长本地+长标签: ${local40}@${label40}.example.com 完。`),
    "长本地+长标签: aaa***aa@[REDACTED].example.com 完。",
    "the callback-masked local part is preserved; only the ≥32 domain run is handled by the safety heuristic",
  );
  for (const [raw, out] of [
    [label32, `长标签32: a***@[REDACTED].example.com 完。`],
    [label40, `长标签40: a***@[REDACTED].example.com 完。`],
    [local40, `长标签40: a***@[REDACTED].example.com 完。`],
  ] as const) {
    assert.ok(!out.includes(raw), "original long run must never appear in clear");
  }
});

test("224-A/AG-01(2) real AccountNotifier failure push: explicit detail free text with mixed special forms is masked by the master callback, structured fields stay single-masked", async () => {
  const sent: PluginNotificationSendInput[] = [];
  const notifier = new AccountNotifier({
    send: async (input): Promise<PluginNotificationSendResult> => {
      sent.push(input);
      return { status: "sent", notificationId: "n-ag01-callback" };
    },
  });
  const detail = "复合失败: 已排除 \"alice ops\"@example.com、用户@example.org、a&b@example.test、alice@[192.168.1.1]、alice@v1.2.3-rc.example.com，改用 bob@example.net。";
  await notifier.notifyAutoSwitchResult({
    txId: "tx-224a-ag01-callback",
    success: false,
    priorEmail: "alice@example.com",
    targetEmail: "bob@example.net",
    detail,
  });
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0]!.body,
    "复合失败: 已排除 \"ali***ps\"@example.com、用***@example.org、a***@example.test、a***@[域名已隐藏]、a***@v1.2.3-rc.example.com，改用 b***@example.net。",
  );
  for (const fragment of ["alice ops", "用户", "a&b", "192.168", "168.1", "alice@example.com", "bob@example.net"]) {
    assert.ok(!sent[0]!.body.includes(fragment), `leaked ${fragment}: ${sent[0]!.body}`);
  }
  assert.ok(sent[0]!.body.includes("a***@v1.2.3-rc.example.com，"), "version-like real domain retains masked local + readable domain");
});

test("224-A/AG-01(2) wiring: local EMAIL_IN_TEXT is deleted and maskEmails delegates wholly to redactPrivateText's master callback", () => {
  const source = readFileSync(fileURLToPath(new URL("../server/notifications.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /EMAIL_IN_TEXT/, "the local ASCII email regex must be gone");
  assert.doesNotMatch(source, /\.replace\(\s*EMAIL_IN_TEXT/, "no local replacement pass may remain");
  const block = source.slice(source.indexOf("export function maskEmails"), source.indexOf("export interface AccountNotifierOptions"));
  assert.match(block, /redactPrivateText\(/, "maskEmails must call the shared master");
  assert.match(block, /redactEmails:\s*true/, "master email scanning must be enabled");
  assert.match(block, /emailPlaceholder:\s*\(address\)\s*=>\s*maskEmail\(address\)/, "per-address partial mask must be produced by the master callback");
  assert.doesNotMatch(block, /safe\.replace|\.replace\(/, "maskEmails performs no local post-processing after the master call");
});
