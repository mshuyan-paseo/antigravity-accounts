/**
 * Dispatch 218-A (217-M master sync) — AG must carry the shared email master (353 vectors at
 * 217-M; 444 at 220-M; 475 at 224-M; 487 at 228-M; 560 at 229-1) in
 * every production exit: server maskEmails/sanitizeLogText/sanitizeDisplayText, the generated
 * runtime/private-text-redaction.mjs module, and the real runtime/agy-bridge.mjs
 * redactDiagnostic/sanitizeLogText functions executed against that generated module.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { maskEmails, sanitizeDisplayText, sanitizeLogText } from "../server/error-log.ts";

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

// [raw input, expected server funnel output with the AG [email-redacted] placeholder]
const CASES: Array<[string, string]> = [
  // 216-Z2 Z2-SHARED-01 regression: hyphen + letters/number glued after the TLD must never leak the address.
  // 229-1/U1：闭集连字符后缀与句末标点随地址整段吞并（旧“保留后缀”正向期望按新母版更新，隐私反断言不弱化）。
  ["SMTP rejected alice@example.com-please", "SMTP rejected [email-redacted]"],
  ["SMTP rejected alice@example.com-please.", "SMTP rejected [email-redacted]"],
  ["user@example.com-oncall", "[email-redacted]"],
  ["alice@example.com-2fa", "[email-redacted]"],
  ["contact alice@example.com--retry", "contact [email-redacted]"],
  ["contact alice@example.com-please-again", "contact [email-redacted]"],
  // 216-Z2 Z2-SHARED-02 regression: ASCII second-level label with a Unicode IDN TLD, and CJK prose right after it.
  ["contact alice@example.中国 now", "contact [email-redacted] now"],
  ["alice@example.中国移动", "[email-redacted]"],
  ["联系 alice@example.中国失败", "联系 [email-redacted]"],
  ["contact alice@sub.例子.公司 now", "contact [email-redacted] now"],
  ["联系 alice@例子.公司失败", "联系 [email-redacted]"],
  // 216-Z2 Z2-SHARED-03 regression: RFC 5322 atext punctuation and quoted-string local parts.
  ["alice&bob@example.com", "[email-redacted]"],
  ["alice#tag@example.com", "[email-redacted]"],
  ["alice/tag@example.com", "[email-redacted]"],
  ["alice=tag@example.com", "[email-redacted]"],
  ["alice~tag@example.com", "[email-redacted]"],
  ['"alice ops"@example.com', "[email-redacted]"],
  ["alice!!@example.com", "[email-redacted]"],
];

function assertNoLeak(out: string, label: string, raw: string): void {
  // The trailing `-please`/`-oncall`/`-2fa` suffix is surrounding log prose preserved after the
  // masked address; only the address itself (local part + domain) must never survive.
  for (const fragment of ["alice", "bob@", "example.com", "example.中国", "user@"]) {
    assert.ok(!out.includes(fragment), `${label}: leaked ${fragment} for ${raw} -> ${out}`);
  }
}

test("218-A (217-M master): AG every exit masks hyphen-suffix, ASCII+IDN, atext and quoted-string emails whole", () => {
  for (const [raw, expected] of CASES) {
    for (const [label, fn] of [["maskEmails", maskEmails], ["sanitizeLogText", sanitizeLogText], ["sanitizeDisplayText", sanitizeDisplayText]] as const) {
      const out = fn(raw);
      assert.equal(out, expected, `${label} exact masked output for ${raw}`);
      assert.equal(fn(out), out, `${label} idempotent for ${raw}`);
      assertNoLeak(out, `${label} ${raw}`, raw);
    }
    const expectedBridge = expected.replaceAll("[email-redacted]", "<email>");
    const display = bridgeDisplay(raw);
    assert.equal(display, expectedBridge, `bridge redactDiagnostic exact output for ${raw}`);
    assert.equal(bridgeDisplay(display), display, `bridge display idempotent for ${raw}`);
    const logged = bridgeLog(raw);
    assert.equal(logged, expectedBridge, `bridge sanitizeLogText exact output for ${raw}`);
    assert.equal(bridgeLog(logged), logged, `bridge log idempotent for ${raw}`);
  }
});

test("218-A (217-M master): generated runtime module carries the same 217-M email coverage", () => {
  const opts = { redactEmails: true };
  const expectations: Array<[string, string]> = [
    ["SMTP rejected alice@example.com-please", "SMTP rejected [邮箱已隐藏]"],
    ["contact alice@example.中国 now", "contact [邮箱已隐藏] now"],
    ["alice&bob@example.com", "[邮箱已隐藏]"],
    ['"alice ops"@example.com', "[邮箱已隐藏]"],
    ["联系 alice@example.com失败", "联系 [邮箱已隐藏]"],
  ];
  for (const [raw, expected] of expectations) {
    const out = runtime.redactPrivateText(raw, opts);
    assert.equal(out, expected, `runtime generated module for ${raw}`);
    assert.equal(runtime.redactPrivateText(out, opts), out, `runtime generated module idempotent for ${raw}`);
  }
  // 229-1/U2：资源倍率名不再保留可读，按邮箱形态整段遮蔽；P2 semver 坐标仍可读。
  const assets = "Cannot decode icon@2x.webp or sprite@3x.png";
  const maskedAssets = "Cannot decode [邮箱已隐藏] or [邮箱已隐藏]";
  assert.equal(runtime.redactPrivateText(assets, opts), maskedAssets, "runtime generated module masks asset multipliers per U2");
  assert.ok(!runtime.redactPrivateText(assets, opts).includes("webp"));
  assert.equal(bridgeDisplay(assets), "Cannot decode <email> or <email>", "bridge display masks asset multipliers per U2");
  const semver = "Cannot resolve package left-pad@1.3.0-rc from registry";
  assert.equal(runtime.redactPrivateText(semver, opts), semver, "runtime generated module keeps P2 semver coordinate readable");
  assert.equal(bridgeDisplay(semver), semver, "bridge display keeps P2 semver coordinate readable");
});

test("229-1/R141 r15 master sync: AG repo fixtures carry all 1892 vectors (217-M/220-M/224-M/228-M/229-1/R141 r15 groups)", () => {
  const fixture = JSON.parse(readFileSync(join(here, "fixtures", "path-redaction-vectors.json"), "utf8")) as { vectors: Array<{ id: string }> };
  const vectors = fixture.vectors;
  assert.equal(vectors.length, 1892, "synced shared vector fixture must hold all 1,892 entries of the R141 r15 master");
  assert.equal(new Set(vectors.map((v) => v.id)).size, 1892, "vector ids must be unique");
  for (const id of ["d217-email-hyphen-suffix-please", "d217-email-idn-ascii-label-cn", "d217-email-atext-ampersand", "d217-email-quoted-local-ops"]) {
    assert.ok(vectors.some((v) => v.id === id), `missing 217-M vector ${id}`);
  }
  assert.ok(vectors.some((v) => v.id === "d229-network-default-off"), "missing 229-1 network declarative vector");
  assert.ok(vectors.length > 560, "R141 r15 additions over the 229-1 560-entry set are present");
  for (const id of ["r141-matrix-https-space", "r141r15-fix14-w5"]) {
    assert.ok(vectors.some((v) => v.id === id), `missing R141 vector ${id}`);
  }
});

test("220-M regressions under the 560-vector 229-1 master: AG every exit masks quoted-@, domain-literal, Chinese-glued suffix and .mov/clip@2x.mov whole", () => {
  const cases220M: Array<[string, string]> = [
    ['"alice@example.com"@example.org', "[email-redacted]"],
    ["user@[192.168.1.1]", "[email-redacted]"],
    ["alice@example.网站优化", "[email-redacted]"],
    ["alice@example.mov", "[email-redacted]"],
    // 229-1/U2：旧“密度倍率资源保留可读”反断言已由母版明确反转（superseded），按真实遮蔽断言且不残留资产标识。
    ["clip@2x.mov", "[email-redacted]"],
  ];
  for (const [raw, expected] of cases220M) {
    for (const [label, fn] of [["maskEmails", maskEmails], ["sanitizeLogText", sanitizeLogText], ["sanitizeDisplayText", sanitizeDisplayText]] as const) {
      const out = fn(raw);
      assert.equal(out, expected, `220-M ${label} exact output for ${raw}`);
      assert.equal(fn(out), out, `220-M ${label} idempotent for ${raw}`);
    }
    const expectedBridge = expected.replaceAll("[email-redacted]", "<email>");
    const display = bridgeDisplay(raw);
    assert.equal(display, expectedBridge, `220-M bridge redactDiagnostic exact output for ${raw}`);
    assert.equal(bridgeDisplay(display), display, `220-M bridge display idempotent for ${raw}`);
    const logged = bridgeLog(raw);
    assert.equal(logged, expectedBridge, `220-M bridge sanitizeLogText exact output for ${raw}`);
    assert.equal(bridgeLog(logged), logged, `220-M bridge log idempotent for ${raw}`);
    const runtimeOut = runtime.redactPrivateText(raw, { redactEmails: true });
    assert.equal(runtimeOut, expected.replaceAll("[email-redacted]", "[邮箱已隐藏]"), `220-M generated runtime exact output for ${raw}`);
    assert.equal(runtime.redactPrivateText(runtimeOut, { redactEmails: true }), runtimeOut, `220-M generated runtime idempotent for ${raw}`);
  }
  for (const raw of ['"alice@example.com"@example.org', "user@[192.168.1.1]", "alice@example.网站优化", "alice@example.mov", "clip@2x.mov"]) {
    for (const out of [maskEmails(raw), sanitizeLogText(raw), sanitizeDisplayText(raw), bridgeDisplay(raw), bridgeLog(raw), runtime.redactPrivateText(raw, { redactEmails: true })]) {
      for (const fragment of ["alice@", "example.com", "example.org", "192.168.1.1", "example.网站", "example.mov", "clip@2x.mov", "clip", "2x.mov"]) {
        assert.ok(!out.includes(fragment), `220-M AG leaked ${fragment} from ${raw}: ${out}`);
      }
    }
  }
});
