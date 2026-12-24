// 派单 144-A（AG02–AG04）：共享 private-text-redaction 为唯一出口权威；保留 AG 占位符/邮箱#hash/IP 特例。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { redactAbsolutePaths, redactHomePath, sanitizeDisplayText, sanitizeLogText } from "../server/error-log.ts";
import { safeJobErrorMessage } from "../server/transaction.ts";
import { safeAclFailure } from "../server/windows-acl.ts";

const shared = await import(new URL("../runtime/private-text-redaction.mjs", import.meta.url).href) as {
  redactPrivateText: (text: string, options: Record<string, unknown>) => string;
};
const here = dirname(fileURLToPath(import.meta.url));
const bridgeSource = readFileSync(join(here, "..", "runtime", "agy-bridge.mjs"), "utf8");
const start = bridgeSource.indexOf("function redactDiagnostic(");
const sanitizeStart = bridgeSource.indexOf("function sanitizeLogText(");
const bridgeFns = bridgeSource.slice(start, bridgeSource.indexOf("\n}", sanitizeStart) + 2);
const sandbox: { homedir: () => string; process: { platform: string }; redactPrivateText: typeof shared.redactPrivateText; result?: { redactDiagnostic: (t: string) => string; sanitizeLogText: (t: string, cap?: number) => string } } = {
  homedir, process: { platform: process.platform }, redactPrivateText: shared.redactPrivateText, result: undefined,
};
runInNewContext(`${bridgeFns}\nresult = { redactDiagnostic, sanitizeLogText };`, sandbox);

const SECRET = "paseoSecret144aValue9012345678901234567890";
const SAMPLES = [
  `failed opening C:\\Users\\Sentinel User\\Private Dir\\secret.txt`,
  "failed opening 'C:\\Users\\O'Brien\\My Documents now\\report.pdf'",
  `PGPASSWORD=${SECRET} 用户token：${SECRET} via //server/share/private/file.txt for sentinel.person@example.invalid`,
];

test("AG04: bridge redactDiagnostic/sanitizeLogText 真实生成模块入口输出零三类哨兵并保留原因", () => {
  const display = sandbox.result!.redactDiagnostic;
  const log = sandbox.result!.sanitizeLogText;
  for (const sample of SAMPLES) {
    for (const out of [display(sample), log(sample)]) {
      assert.ok(!out.includes("Sentinel User") && !out.includes("Private Dir") && !out.includes("secret.txt") && !out.includes("O'Brien") && !out.includes("My Documents") && !out.includes("report.pdf"), `bridge path leaked: ${out}`);
      assert.ok(!out.includes("PGPASSWORD=" + SECRET) && !out.includes(SECRET) && !out.includes("sentinel.person@example.invalid"), `bridge credential/email leaked: ${out}`);
      assert.ok(out.length <= 201, "bridge length caps retained");
    }
    assert.equal(display(display(sample)), display(sample), "display bridge idempotent");
    assert.equal(log(log(sample)), log(sample), "log bridge idempotent");
    // 显示级 mode=all 连非主目录 UNC 也遮；日志级 mode=home 按契约只遮主目录类、保留非主目录绝对路径排障。
    assert.ok(!display(sample).includes("//server/share"), `bridge display UNC leaked: ${display(sample)}`);
  }
  const credentialFirst = `TLS handshake timeout PGPASSWORD=${SECRET} account sentinel.person@example.invalid opening C:\\Users\\Sentinel User\\Private Dir\\secret.txt`;
  const shown = display(credentialFirst);
  assert.ok(shown.includes("TLS handshake timeout"), `failure reason retained: ${shown}`);
  assert.ok(shown.includes("<redacted>") && shown.includes("<email>"), `AG bridge placeholders retained: ${shown}`);
  const logged = log(credentialFirst);
  assert.ok(logged.includes("TLS handshake timeout") && logged.includes("[REDACTED]") && logged.includes("<email>"), `log placeholders/reason retained: ${logged}`);
});

test("AG02/AG04: 主日志/显示级/错误日志面板入口 output 零空格、撇号、UNC 路径与凭据/邮箱哨兵且保留原因", () => {
  for (const sample of SAMPLES) {
    for (const out of [sanitizeLogText(sample), sanitizeDisplayText(sample)]) {
      assert.ok(!out.includes("Sentinel User") && !out.includes("Private Dir") && !out.includes("secret.txt"), `path leaked: ${out}`);
      assert.ok(!out.includes("O'Brien") && !out.includes("My Documents") && !out.includes("report.pdf"), `apostrophe path leaked: ${out}`);
      assert.ok(!out.includes(SECRET) && !out.includes("sentinel.person@example.invalid"), `credential/email leaked: ${out}`);
    }
    // redactHomePath/redactAbsolutePaths 是仅路径的共享封装，不是凭据/邮箱出口；各自只验证路径面。
    for (const out of [redactHomePath(sample), redactAbsolutePaths(sample)]) {
      assert.ok(!out.includes("Sentinel User") && !out.includes("Private Dir") && !out.includes("secret.txt"), `path wrapper leaked: ${out}`);
      assert.ok(!out.includes("O'Brien") && !out.includes("My Documents") && !out.includes("report.pdf"), `path wrapper apostrophe leaked: ${out}`);
    }
    assert.ok(!sanitizeDisplayText(sample).includes("//server/share") && !redactAbsolutePaths(sample).includes("//server/share"), "display/absolute mode hides non-home UNC");
    assert.equal(sanitizeLogText(sanitizeLogText(sample)), sanitizeLogText(sample));
    assert.equal(sanitizeDisplayText(sanitizeDisplayText(sample)), sanitizeDisplayText(sample));
  }
  const display = sanitizeDisplayText(`TLS handshake timeout PGPASSWORD=${SECRET} sentinel.person@example.invalid at 'C:\\Users\\Sentinel User\\Private Dir\\secret.txt'`);
  assert.ok(display.includes("TLS handshake timeout") && display.includes("[redacted]") && display.includes("[email-redacted]") && display.includes("~"), display);
  const log = sanitizeLogText(`TLS handshake timeout PGPASSWORD=${SECRET} at C:\\Users\\Sentinel User\\Private Dir\\secret.txt`);
  assert.ok(log.includes("TLS handshake timeout") && log.includes("[redacted]") && log.includes("~"), log);
});

test("AG02/AG03/AG04 wiring: hostProblem/legacy 告警均经共享漏斗，安全错误摘要不携带哨兵", () => {
  const source = readFileSync(join(here, "..", "index.server.ts"), "utf8");
  assert.match(source, /hostProblem = sanitizeDisplayText\(error instanceof Error \? error\.message : "无法初始化本机 AGY 会话保护。",\s*\{\s*maxLength:\s*300,\s*truncationMarker:\s*""\s*\}\)/);
  assert.equal((source.match(/hostProblem = sanitizeDisplayText\(/g) ?? []).length, 2, "launchReady and retry catch both sanitized");
  assert.match(source, /console\.warn\(sanitizeLogText\(\s*`\[antigravity-accounts\] restored legacy launch override/);
  assert.ok(!/console\.warn\(\s*`\[antigravity-accounts\] restored legacy launch override/.test(source), "no raw backup warn");
  const err = Object.assign(new Error(`failed EACCES: permission denied, open 'C:\\Users\\Sentinel User\\Private Dir\\secret.txt' PGPASSWORD=${SECRET} for sentinel.person@example.invalid`), { code: "EACCES" });
  for (const out of [safeJobErrorMessage(err), safeJobErrorMessage(String(err)), safeJobErrorMessage(`failed C:\\Users\\O'Brien\\My Documents now\\report.pdf`)]) {
    assert.ok(!out.includes("Sentinel User") && !out.includes("Private Dir") && !out.includes(SECRET) && !out.includes("sentinel.person@example.invalid") && !out.includes("O'Brien") && !out.includes("My Documents"), `safeJobErrorMessage leaked: ${out}`);
    assert.ok(out.includes("failed"), `failure reason retained: ${out}`);
  }
  assert.ok(safeJobErrorMessage(`PGPASSWORD=${SECRET} sentinel.person@example.invalid`).includes("[redacted]"));
  for (const v of [err, new Error(`C:\\Users\\Sentinel User\\secret.txt ${SECRET} sentinel.person@example.invalid`), `C:\\Users\\O'Brien\\x ${SECRET}`]) {
    const safe = safeAclFailure(v);
    assert.ok(safe === "code=EACCES" || safe === "icacls-unavailable", `safeAclFailure fixed safe shape: ${safe}`);
    assert.ok(!safe.includes("Sentinel") && !safe.includes(SECRET));
  }
});
