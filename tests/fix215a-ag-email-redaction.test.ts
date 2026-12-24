/**
 * Dispatch 215-A (EMAIL-01) — AG email redaction coverage after syncing the
 * 213-M shared master / regenerating the runtime copy. Covers the server
 * `maskEmails` / `sanitizeLogText` / `sanitizeDisplayText` funnels, the injected
 * SDK logger at its 200-char cap, and the real `runtime/agy-bridge.mjs`
 * `redactDiagnostic` / `sanitizeLogText` functions executed in a VM sandbox
 * against the generated runtime module.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { maskEmails, sanitizeDisplayText, sanitizeLogText } from "../server/error-log.ts";
import { createSanitizedSdkLogger } from "../server/local-daemon-connection.ts";

const ALICE = "alice@example.com";
const BOB = "bob@example.org";
const LONG_LOCAL = `${"a".repeat(36)}@example.com`;
const LONG_LOCAL64 = `${"a".repeat(64)}@example.com`;
const LONG_LABEL = `alice@${"d".repeat(40)}.example.com`;

const runtime = await import(new URL("../runtime/private-text-redaction.mjs", import.meta.url).href) as {
  redactPrivateText: (text: string, options: Record<string, unknown>) => string;
};
const here = dirname(fileURLToPath(import.meta.url));
const bridgeSource = readFileSync(join(here, "..", "runtime", "agy-bridge.mjs"), "utf8");
const start = bridgeSource.indexOf("function redactDiagnostic(");
const sanitizeStart = bridgeSource.indexOf("function sanitizeLogText(");
const bridgeFns = bridgeSource.slice(start, bridgeSource.indexOf("\n}", sanitizeStart) + 2);
const sandbox: {
  homedir: () => string;
  process: { platform: string };
  redactPrivateText: typeof runtime.redactPrivateText;
  result?: { redactDiagnostic: (t: string) => string; sanitizeLogText: (t: string, cap?: number) => string };
} = { homedir, process: { platform: process.platform }, redactPrivateText: runtime.redactPrivateText, result: undefined };
runInNewContext(`${bridgeFns}\nresult = { redactDiagnostic, sanitizeLogText };`, sandbox);
const bridgeDisplay = (text: string): string => sandbox.result!.redactDiagnostic(text);
const bridgeLog = (text: string): string => sandbox.result!.sanitizeLogText(text);

// 229-1/U1 闭集标点语义更新：句末句点/连字符/省略号与粘连中文尾部随地址整段吞并（旧正向期望按新母版精确输出更新，
// 隐私 fragments 断言保持）。模板内 [email-redacted] 为 AG 服务端占位，bridge 出口映射为 <email>。
const MASKED_CASES: Array<[string, string]> = [
  [`SMTP rejected ${ALICE}.`, "SMTP rejected [email-redacted]"],
  [`SMTP rejected ${ALICE}-`, "SMTP rejected [email-redacted]"],
  [`SMTP rejected ${ALICE}...`, "SMTP rejected [email-redacted]"],
  [`**${ALICE}.**`, "[email-redacted]"],
  ["`" + ALICE + ".`", "[email-redacted]`"],
  [`联系 ${ALICE}.谢谢`, "联系 [email-redacted]"],
  [`“${ALICE}.”`, "“[email-redacted]”"],
  [`first ${ALICE}. second ${BOB}- done`, "first [email-redacted] second [email-redacted] done"],
  [`o'brien@example.com.`, "[email-redacted]"],
  [`alice!@example.com.`, "[email-redacted]"],
  [`contact ${LONG_LOCAL}.`, "contact [email-redacted]"],
  [`contact ${LONG_LOCAL64}.`, "contact [email-redacted]"],
  [`contact ${LONG_LABEL}.`, "contact [email-redacted]"],
  [`user@163.com.`, "[email-redacted]"],
];

function assertMasked(out: string, label: string, placeholder: string): void {
  assert.ok(out.includes(placeholder), `${label}: missing ${placeholder} -> ${out}`);
  for (const fragment of ["alice", "bob@", "example.com", "example.org", "163.com", "aaaa", "dddddddd", "o'brien"]) {
    assert.ok(!out.includes(fragment), `${label}: leaked ${fragment} -> ${out}`);
  }
  assert.ok(!out.includes("[REDACTED]@") && !out.includes("<redacted>@") && !out.includes("[redacted]@"), `${label}: half-masked credential placeholder before domain -> ${out}`);
}

test("EMAIL-01 (215-A): AG maskEmails/sanitizeLogText/sanitizeDisplayText mask sentence-final/dash/ellipsis/Markdown/CJK and long-label emails whole", () => {
  for (const [raw, expected] of MASKED_CASES) {
    for (const [label, fn] of [["maskEmails", maskEmails], ["sanitizeLogText", sanitizeLogText], ["sanitizeDisplayText", sanitizeDisplayText]] as const) {
      const out = fn(raw);
      assert.equal(out, expected, `${label} exact masked output for ${raw}`);
      assert.equal(fn(out), out, `${label} idempotent for ${raw}`);
      assertMasked(out, `${label} ${raw}`, "[email-redacted]");
    }
    const display = bridgeDisplay(raw);
    assert.equal(display, expected.replaceAll("[email-redacted]", "<email>"), `bridge redactDiagnostic exact output for ${raw}`);
    assert.equal(bridgeDisplay(display), display, `bridge display idempotent for ${raw}`);
    assertMasked(display, `bridge display ${raw}`, "<email>");
    const logged = bridgeLog(raw);
    assert.equal(logged, expected.replaceAll("[email-redacted]", "<email>"), `bridge sanitizeLogText exact output for ${raw}`);
    assert.equal(bridgeLog(logged), logged, `bridge log idempotent for ${raw}`);
    assertMasked(logged, `bridge log ${raw}`, "<email>");
  }
});

test("EMAIL-01 (215-A): AG funnels keep semver package coordinates readable; 229-1/U2 masks asset multipliers whole", () => {
  const maskedAssets: Array<[string, string]> = [
    ["Cannot decode icon@2x.webp or sprite@3x.png", "Cannot decode [email-redacted] or [email-redacted]"],
    ["Cannot decode assets/icon@2x.png", "Cannot decode [email-redacted]"],
  ];
  for (const [raw, expected] of maskedAssets) {
    for (const [label, fn] of [["maskEmails", maskEmails], ["sanitizeLogText", sanitizeLogText], ["sanitizeDisplayText", sanitizeDisplayText]] as const) {
      const out = fn(raw);
      assert.equal(out, expected, `${label} masks asset email-shape per U2: ${raw}`);
      assert.ok(!out.includes("icon") && !out.includes("sprite") && !out.includes("@2x") && !out.includes("@3x") && !out.includes(".webp") && !out.includes(".png"), `${label} no asset fragment: ${out}`);
      assert.equal(fn(out), out, `${label} idempotent for asset case`);
    }
    for (const [label, fn] of [["bridge redactDiagnostic", bridgeDisplay], ["bridge sanitizeLogText", bridgeLog]] as const) {
      const out = fn(raw);
      assert.equal(out, expected.replaceAll("[email-redacted]", "<email>"), `${label} masks asset email-shape per U2: ${raw}`);
      assert.ok(!out.includes("icon") && !out.includes("sprite") && !out.includes("@2x") && !out.includes("@3x"), `${label} no asset fragment: ${out}`);
      assert.equal(fn(out), out, `${label} idempotent for asset case`);
    }
  }
  const readable = [
    "Cannot resolve package left-pad@1.3.0-rc from registry",
    "mypkg@1.2.3-rc.1",
  ];
  for (const raw of readable) {
    for (const [label, fn] of [["maskEmails", maskEmails], ["sanitizeLogText", sanitizeLogText], ["sanitizeDisplayText", sanitizeDisplayText], ["bridge redactDiagnostic", bridgeDisplay], ["bridge sanitizeLogText", bridgeLog]] as const) {
      const out = fn(raw);
      assert.equal(out, raw, `${label} must keep readable: ${raw}`);
    }
  }
});

test("EMAIL-01 (215-A): AG injected SDK logger redacts before its 200-char cap at every straddling boundary", () => {
  const filler = "neutral ".repeat(40);
  let maskedPlaceholderSeen = 0;
  for (let prefixLength = 0; prefixLength <= 260; prefixLength += 1) {
    const raw = `${filler.slice(0, prefixLength)}${ALICE}.`;
    const lines: string[] = [];
    const logger = createSanitizedSdkLogger({ maxLength: 200, minLevel: "info", sink: (line) => lines.push(line) });
    logger.error({ err: new Error(raw) }, `notify-${prefixLength}`);
    assert.equal(lines.length, 1, `prefixLength=${prefixLength} emitted one line`);
    const line = lines[0]!;
    assert.ok(line.length <= 200, `prefixLength=${prefixLength} bounded: ${line.length}`);
    for (const fragment of ["alice", "example.com", "example.co", "@ex", "lice@", "e.com"]) {
      assert.ok(!line.includes(fragment), `prefixLength=${prefixLength} SDK log leaked ${fragment}: ${line}`);
    }
    if (line.includes("[邮箱已隐藏]")) maskedPlaceholderSeen += 1;
  }
  assert.ok(maskedPlaceholderSeen > 80, `ordinary lengths carry the full email placeholder (${maskedPlaceholderSeen} cases)`);
});

test("EMAIL-01 (215-A): AG runtime bridge caps stay 180/200 and keep trailing punctuation outside the masked span", () => {
  const filler = "neutral ".repeat(40);
  for (let prefixLength = 0; prefixLength <= 220; prefixLength += 1) {
    const raw = `${filler.slice(0, prefixLength)}${ALICE}.`;
    const display = bridgeDisplay(raw);
    assert.ok(display.length <= 180, `bridge display bounded at ${prefixLength}: ${display.length}`);
    const logged = bridgeLog(raw);
    assert.ok(logged.length <= 200, `bridge log bounded at ${prefixLength}: ${logged.length}`);
    for (const [label, out] of [["display", display], ["log", logged]] as const) {
      for (const fragment of ["alice", "example.com", "example.co", "@ex", "lice@", "e.com"]) {
        assert.ok(!out.includes(fragment), `bridge ${label} prefixLength=${prefixLength} leaked ${fragment}: ${out}`);
      }
    }
  }
  assert.equal(bridgeDisplay(`SMTP rejected ${ALICE}.`), "SMTP rejected <email>");
  assert.equal(bridgeLog(`SMTP rejected ${ALICE}.`), "SMTP rejected <email>");
});
