// 派单 140-A 补充（统一验收样例）：错误文本路径脱敏按 path-redaction-vectors.json 20 条合成样例验收。
// 夹具为本仓 tests/fixtures 内副本（不运行时引用仓外文件）。双层策略：
// - 显示级（界面/工具返回/RPC 抛错与展示字段，含 error.log 面板与 bridge 转译错误）：全部绝对路径遮罩；
// - 日志级（daemon 日志/bridge stderr）：主目录类样例必须达标，非主目录绝对路径可保留用于排障。
// 每条断言 mustNotContain / mustContain / 幂等；另补长前缀使路径跨越本仓截断边界（180/200/300/400）。
// bridge 函数经 vm 提取真实源码执行；其唯一脱敏权威 runtime/private-text-redaction.mjs
// 由共享母版生成（派单 144-A AG04，不再内嵌本地路径/凭据正则），沙箱注入同一生成模块。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { sanitizeLogText } from "../server/error-log.ts";
import { sanitizeRpcError } from "../server/rpc-boundary.ts";

const bridgeShared = await import(new URL("../runtime/private-text-redaction.mjs", import.meta.url).href) as {
  redactPrivateText: (text: string, options: Record<string, unknown>) => string;
};

interface Vector {
  id: string;
  input: string;
  mustNotContain: string[];
  mustContain: string[];
}
const { vectors } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "path-redaction-vectors.json"), "utf8"),
) as { vectors: Vector[] };

const display = (text: string): string => (sanitizeRpcError(text) as Error).message;
const log = (text: string): string => sanitizeLogText(text);
const isHomeVector = (v: Vector): boolean => /Users[\\/]|\/home\/|\/Users\//.test(v.input);
const CAPS = [180, 200, 300, 400];

// bridge 真实源码提取（redactDiagnostic 显示级 / sanitizeLogText 日志级），vm 沙箱执行。
const bridgeSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "runtime", "agy-bridge.mjs"), "utf8");
const bridgeStart = bridgeSource.indexOf("function redactDiagnostic(");
const bridgeSanitizeStart = bridgeSource.indexOf("function sanitizeLogText(");
const bridgeSanitizeEnd = bridgeSource.indexOf("\n}", bridgeSanitizeStart);
const bridgeFns = bridgeSource.slice(bridgeStart, bridgeSanitizeEnd + 2);
const bridgeSandbox: { homedir: () => string; process: { platform: string }; redactPrivateText: typeof bridgeShared.redactPrivateText; result?: { redactDiagnostic: (t: string) => string; sanitizeLogText: (t: string, cap?: number) => string } } = {
  homedir,
  process: { platform: process.platform },
  redactPrivateText: bridgeShared.redactPrivateText,
  result: undefined,
};
runInNewContext(`${bridgeFns}\nresult = { redactDiagnostic, sanitizeLogText };`, bridgeSandbox);
const bridgeDisplay = (text: string): string => bridgeSandbox.result!.redactDiagnostic(text);
const bridgeLog = (text: string): string => bridgeSandbox.result!.sanitizeLogText(text);

function assertNoForbidden(text: string, v: Vector, label: string): void {
  for (const bad of v.mustNotContain) {
    assert.ok(!text.includes(bad), `${label} ${v.id}: 不得残留「${bad}」 -> ${text}`);
  }
}
// AG 既有公网 IPv4 打码（server/error-log.ts maskPublicIps，127.0.0.1 保留）在共享母版之后运行。
// 220-M 母版对畸形/未闭合域字面量按 RFC 边界选择保留（mustContain），而 AG 显示/日志出口会把这些
// 数字串按本仓更严的 IP 隐私策略遮为 [ip-redacted]；这里用与生产完全相同的表达式映射期望，仍逐条
// mustContain 强断言（不跳过、不删减），bridge 出口不经过 server maskPublicIps 保持母版期望。
function applyAgPublicIpPolicy(text: string): string {
  return text.replace(/\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip-redacted]");
}
// 统一母版 444 条向量（220-M 母版，dispatch 220-A 阶段二同步）用默认占位符书写；各出口保留本仓既有占位文字（派单 144-A 要求），
// 因此按出口把期望占位符映射为 AG 实际占位符后再做 mustContain，强度不变。
function assertRequired(text: string, v: Vector, label: string, credential = "[redacted]", email = "[email-redacted]", ipMasked = false): void {
  for (const good of v.mustContain) {
    // AG 日志/显示一直遮邮箱（比母版默认关邮箱更严）；默认保留样例的期望按本仓占位符适配。
    const mapped = good.replaceAll("[REDACTED]", credential).replaceAll("[邮箱已隐藏]", email).replaceAll("sentinel.person@example.invalid", email);
    const expected = ipMasked ? applyAgPublicIpPolicy(mapped) : mapped;
    assert.ok(text.includes(expected), `${label} ${v.id}: 必须保留「${expected}」 -> ${text}`);
  }
}

// AG bridge 的诊断显示/sanitizeLogText 额外有既有的单行折叠与 180/200 字硬上限
// （redactDiagnostic: 折叠后 slice(0,180)；sanitizeLogText: 折叠后超过 cap 追加「…」）。
// 228-M 负对照向量 d228m-pem-public-keys-preserved 的 mustContain 是总长 390 字的三个完整
// 公钥块；bridge 截断不是脱敏，但 capped 输出不可能同时包含超帽的后续块。因此用同一权威
// runtime 模块按 bridge 的完全相同选项先算“未截断折叠脱敏全文”，断言实际 bridge 输出逐字
// 等于该全文的文档化截断；每条 mustContain 必须在全文命中，且凡落在 cap 内的期望还必须
// 原样出现在实际输出中（超帽部分仅允许因既有长度契约不可见，绝不放宽 mustNotContain）。
const bridgeOracleFull = (text: string, mode: "all" | "home"): string => bridgeShared.redactPrivateText(String(text ?? ""), {
  mode,
  homeDirs: [homedir()],
  homePlaceholder: "~",
  placeholder: "[路径已隐藏]",
  redactEmails: true,
  emailPlaceholder: "<email>",
  credentialPlaceholder: mode === "all" ? "<redacted>" : "[REDACTED]",
}).replace(/\s+/g, " ").trim();

function assertPreservedUnderBridgeCap(text: string, full: string, v: Vector, label: string, credential: string, email: string, cap: number, ellipsis = false): void {
  // redactDiagnostic: 折叠后直接 slice(0,180) 无省略号；sanitizeLogText: 超 200 字时截 200 字再加「…」。
  const documented = full.length > cap ? (ellipsis ? `${full.slice(0, cap)}…` : full.slice(0, cap)) : full;
  assert.equal(text, documented, `${label} ${v.id}: 实际输出必须逐字等于权威 runtime 折叠脱敏后的文档化截断`);
  for (const good of v.mustContain) {
    const mapped = good.replaceAll("[REDACTED]", credential).replaceAll("[邮箱已隐藏]", email).replaceAll("sentinel.person@example.invalid", email);
    const expected = mapped.replace(/\s+/g, " ").trim();
    const index = full.indexOf(expected);
    assert.ok(index >= 0, `${label} ${v.id}: 未截断脱敏全文必须保留「${expected}」 -> ${full}`);
    if (index + expected.length <= cap) {
      assert.ok(text.includes(expected), `${label} ${v.id}: cap=${cap} 内的期望必须原样出现在实际输出「${expected}」 -> ${text}`);
    }
  }
}

for (const v of vectors) {
  test(`140-A 样例 ${v.id}：显示级全路径遮罩 + mustContain + 幂等`, () => {
    const out = display(v.input);
    assertNoForbidden(out, v, "display");
    assertRequired(out, v, "display", "[redacted]", "[email-redacted]", true);
    assert.equal(display(out), out, `display ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：日志级主目录类达标 + mustContain + 幂等`, () => {
    const out = log(v.input);
    if (isHomeVector(v)) assertNoForbidden(out, v, "log(home-class)");
    assertRequired(out, v, "log", "[redacted]", "[email-redacted]", true);
    assert.equal(log(out), out, `log ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：长前缀跨 ${CAPS.join("/")} 字截断边界仍不残留`, () => {
    for (const cap of CAPS) {
      const long = `${"x".repeat(cap - 20)} ${v.input}`;
      assertNoForbidden(display(long).slice(0, cap), v, `display cap=${cap}`);
      assertRequired(display(long), v, `display full cap=${cap}`, "[redacted]", "[email-redacted]", true);
      if (isHomeVector(v)) assertNoForbidden(log(long).slice(0, cap), v, `log cap=${cap}`);
    }
  });

  test(`140-A 样例 ${v.id}：bridge redactDiagnostic 显示级 + sanitizeLogText 日志级`, () => {
    const dOut = bridgeDisplay(v.input);
    assertNoForbidden(dOut, v, "bridge display");
    const dFull = bridgeOracleFull(v.input, "all");
    assert.equal(dOut, dFull.slice(0, 180), `bridge display ${v.id}: 180 字硬上限逐字截断`);
    assertPreservedUnderBridgeCap(dOut, dFull, v, "bridge display", "<redacted>", "<email>", 180);
    assert.equal(bridgeDisplay(dOut), dOut, `bridge display ${v.id}: 幂等`);
    const lOut = bridgeLog(v.input);
    if (isHomeVector(v)) assertNoForbidden(lOut, v, "bridge log(home-class)");
    const lFull = bridgeOracleFull(v.input, "home");
    assertPreservedUnderBridgeCap(lOut, lFull, v, "bridge log", "[REDACTED]", "<email>", 200, true);
    assert.equal(bridgeLog(lOut), lOut, `bridge log ${v.id}: 幂等`);
  });
}
