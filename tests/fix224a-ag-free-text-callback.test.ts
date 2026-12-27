/**
 * 229-1/U3 更新（原 224-A/AG-01 阶段二回调测试）：
 * 新母版邮箱默认整段遮蔽且忽略回调；notifications.maskEmails 删除旧 emailPlaceholder 回调，
 * 自由文本详情改用母版默认 `[邮箱已隐藏]`（整段、不可辨认本地部/域名/IP）；结构化账号字段
 * priorEmail/targetEmail/quota.email 仍由独立 maskEmail 部分打码（见 notification-email-mask 测试）。
 * 旧“部分打码/长标签保留”正向断言已按新母版实际输出更新；隐私 mustNotContain 断言全部保留并加强。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import type { PluginNotificationSendInput, PluginNotificationSendResult } from "@getpaseo/plugin/server";
import { AccountNotifier, maskEmail, maskEmails } from "../server/notifications.ts";

const WHOLE = "[邮箱已隐藏]";

test("229-1/U3 free text via master whole-mask: short locals and sentence punctuation", () => {
  assert.equal(maskEmails("见 alice@example.com、bob@example.org。"), `见 ${WHOLE}、${WHOLE}。`);
  assert.equal(maskEmails("已排除 alice@example.com，改为切换到 bob@example.org。"), `已排除 ${WHOLE}，改为切换到 ${WHOLE}。`);
  assert.equal(
    maskEmails("a@b.cc / x.y@example.test. / first.last+tag@sub.example.co.uk / other@example.test"),
    `${WHOLE} / ${WHOLE} / ${WHOLE} / ${WHOLE}`,
  );
  assert.equal(maskEmails("no address here"), "no address here");
  for (const fragment of ["alice", "bob", "example.com", "example.org", "b.cc", "example.test", "example.co.uk"]) {
    assert.ok(!maskEmails("a@b.cc / x.y@example.test. / first.last+tag@sub.example.co.uk / other@example.test").includes(fragment));
  }
});

test("229-1/U3 free text via master whole-mask: quoted local with space, internal @ and escaped quote; atext punctuation", () => {
  assert.equal(
    maskEmails('引号一 "alice ops"@example.com 与 "a@b"@example.com 与 "al\\"ice"@example.org 结束。'),
    // R141 r15：连续的引号本地部/内嵌 @/转义引号提及按 fail-closed 合并为整段遮蔽，
    // 不再保留夹在提及之间的中文连接词；末尾句号仍保留，隐私零泄露断言不变。
    `${WHOLE} 结束。`,
  );
  assert.equal(
    maskEmails("atext: a&b@example.com / alice&bob@example.com / alice!@example.com"),
    `atext: ${WHOLE} / ${WHOLE} / ${WHOLE}`,
  );
  const out = maskEmails('引号一 "alice ops"@example.com 与 "a@b"@example.com 与 "al\\"ice"@example.org 结束。');
  for (const fragment of ["alice ops", '"a@b"', "alIce", "al\\\"ice", "example.com", "example.org"]) assert.ok(!out.includes(fragment), out);
});

test("229-1/U3 free text via master whole-mask: EAI, mixed-script IDN and version-prefixed real domains", () => {
  assert.equal(
    maskEmails("EAI: 用户@example.com；张三丰测试账号@例子.公司；alice@example.中国。"),
    `EAI: ${WHOLE}；${WHOLE}；${WHOLE}。`,
  );
  assert.equal(
    maskEmails("IDN: alice@vermögensberater.example.com 与 alice@example.vermögensberater 与 alice@例子.公司。"),
    `IDN: ${WHOLE} 与 ${WHOLE} 与 ${WHOLE}。`,
  );
  assert.equal(
    maskEmails("版本: 见 alice@v1.2.3-rc.example.com 与 v1.2.3-rc.example.com 与 bob@example.org。"),
    `版本: 见 ${WHOLE} 与 v1.2.3-rc.example.com 与 ${WHOLE}。`,
    "真实地址整段遮蔽；裸版本坐标不是邮箱仍原样可读",
  );
  for (const fragment of ["用户", "张三丰", "alice", "bob", "vermögensberater", "例子.公司", "example.中国", "example.org"]) {
    assert.ok(!maskEmails("EAI: 用户@example.com；张三丰测试账号@例子.公司；alice@example.中国。 IDN: alice@vermögensberater.example.com alice@example.vermögensberater alice@例子.公司。").includes(fragment));
  }
});

test("229-1/U3 free text via master whole-mask: IPv4/IPv6 domain literals never expose an IP", () => {
  const out = maskEmails("IP: 已排除 alice@[192.168.1.1]，改用 bob@[IPv6:2001:db8::1]。");
  assert.equal(out, `IP: 已排除 ${WHOLE}，改用 ${WHOLE}。`);
  for (const fragment of ["alice", "bob", "192.168", "168.1", "2001", "db8", "IPv6", "bob@"]) {
    assert.ok(!out.includes(fragment), `leaked ${fragment}: ${out}`);
  }
  assert.ok(!/\d/.test(out), "no digits from either literal survive: " + out);
});

test("229-1/U3 free text via master whole-mask: long locals and multi-label domains all masked whole (no local/domain fragments)", () => {
  const local32 = "a".repeat(32);
  const local40 = "a".repeat(40);
  const local64 = "a".repeat(64);
  const raw = `长本地: ${local32}@example.com 与 ${local40}@example.com 与 ${local64}@example.com 与 "${local40}"@example.com`;
  const out = maskEmails(raw);
  assert.equal(out, `长本地: ${WHOLE} 与 ${WHOLE} 与 ${WHOLE} 与 ${WHOLE}`);
  assert.ok(!out.includes("[REDACTED]") && !out.includes("***"));
  for (const fragment of [local32, local40, local64, "example.com", "aaa***"]) assert.ok(!out.includes(fragment), `leaked ${fragment}: ${out}`);

  assert.equal(maskEmails("多标签: alice@abcdefghij.klmnopqrst.uvwxyzabcd.example.com 完。"), `多标签: ${WHOLE} 完。`);
  const label31 = "b".repeat(31);
  assert.equal(maskEmails(`边界31: alice@${label31}.example.com 完。`), `边界31: ${WHOLE} 完。`);
  for (const fragment of ["abcdefghij", "klmnopqrst", "uvwxyzabcd", label31, "example.com"]) {
    assert.ok(!maskEmails(`多标签: alice@abcdefghij.klmnopqrst.uvwxyzabcd.example.com 完。 边界31: alice@${label31}.example.com 完。`).includes(fragment));
  }
});

test("229-1/U3 free text via master whole-mask: single contiguous long domain-label run is swallowed with the address", () => {
  const label32 = "b".repeat(32);
  const label40 = "b".repeat(40);
  const local40 = "a".repeat(40);
  assert.equal(maskEmails(`长标签32: alice@${label32}.example.com 完。`), `长标签32: ${WHOLE} 完。`);
  assert.equal(maskEmails(`长标签40: alice@${label40}.example.com 完。`), `长标签40: ${WHOLE} 完。`);
  assert.equal(maskEmails("连字符长标签: alice@long-hyphenated-domain-label-segment-xx.example.com 完。"), `连字符长标签: ${WHOLE} 完。`);
  assert.equal(maskEmails(`长本地+长标签: ${local40}@${label40}.example.com 完。`), `长本地+长标签: ${WHOLE} 完。`);
  for (const out of [
    maskEmails(`长标签32: alice@${label32}.example.com 完。`),
    maskEmails(`长标签40: alice@${label40}.example.com 完。`),
    maskEmails(`长本地+长标签: ${local40}@${label40}.example.com 完。`),
  ]) {
    for (const raw of [label32, label40, local40, "example.com", "alice"]) assert.ok(!out.includes(raw), `leaked ${raw}: ${out}`);
  }
});

test("229-1/U3 real AccountNotifier failure push: explicit detail free text is whole-masked; structured fields stay partial via maskEmail", async () => {
  const sent: PluginNotificationSendInput[] = [];
  const notifier = new AccountNotifier({
    send: async (input): Promise<PluginNotificationSendResult> => {
      sent.push(input);
      return { status: "sent", notificationId: "n-ag01-whole" };
    },
  });
  const detail = "复合失败: 已排除 \"alice ops\"@example.com、用户@example.org、a&b@example.test、alice@[192.168.1.1]、alice@v1.2.3-rc.example.com，改用 bob@example.net。";
  await notifier.notifyAutoSwitchResult({
    txId: "tx-224a-ag01-whole",
    success: false,
    priorEmail: "alice@example.com",
    targetEmail: "bob@example.net",
    detail,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.body, `复合失败: 已排除 ${WHOLE}、${WHOLE}、${WHOLE}、${WHOLE}、${WHOLE}，改用 ${WHOLE}。`);
  for (const fragment of ["alice ops", "用户", "a&b", "192.168", "168.1", "alice@example.com", "bob@example.net", "alice@v1.2.3", "a***@", "b***@"]) {
    assert.ok(!sent[0]!.body.includes(fragment), `leaked ${fragment}: ${sent[0]!.body}`);
  }

  // 结构化账号字段仍走 maskEmail 部分打码，不经 maskEmails 二次整段遮蔽。
  await notifier.notifyAutoSwitchResult({ txId: "tx-224a-ag01-structured", success: true, priorEmail: "alice@example.com", targetEmail: "bob@example.org" });
  assert.equal(sent[1]!.body, "已从 a***@example.com 切换到 b***@example.org，相关会话已恢复并核对登录。");
  assert.equal(maskEmail("first.last+tag@sub.example.co.uk"), "fir***ag@sub.example.co.uk");
});

test("229-1/U3 wiring: local EMAIL_IN_TEXT deleted and maskEmails delegates wholly to redactPrivateText default whole-mask (no callback)", () => {
  const source = readFileSync(fileURLToPath(new URL("../server/notifications.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /EMAIL_IN_TEXT/, "the local ASCII email regex must be gone");
  assert.doesNotMatch(source, /\.replace\(\s*EMAIL_IN_TEXT/, "no local replacement pass may remain");
  const block = source.slice(source.indexOf("export function maskEmails"), source.indexOf("export interface AccountNotifierOptions"));
  assert.match(block, /redactPrivateText\(/, "maskEmails must call the shared master");
  assert.match(block, /redactEmails:\s*true/, "master email scanning must be enabled");
  assert.ok(!block.includes("emailPlaceholder"), "legacy callback/placeholder override removed: master default whole-mask is authoritative");
  assert.ok(!block.includes("maskEmail(address)"), "partial per-address callback removed");
  assert.match(block, /maxLength:\s*limit\.maxLength/, "cap delegated to master maxLength");
  assert.doesNotMatch(block, /safe\.replace|\.replace\(/, "maskEmails performs no local post-processing after the master call");
});
