// R141 r15 最终母版共享向量（1,892 条）在 AG 的适配：
// 1) 每条向量先直接核验共享母版精确 expectedOutput / mustNotContain / mustContain / 幂等（显式 options 的向量只测母版）；
// 2) 无自定义 options（或仅历史 redactEmails:true，新母版缺省即开）的向量再经 AG 真实 server 漏斗与 bridge 真实源码（vm 提取）：
//    AG display/log 声明 network:{ipv4:"all",preserveLoopback:true,ipv4Placeholder:"[ip-redacted]"}，
//    email/credential 历史占位 [email-redacted]/[redacted]，bridge <email>/<redacted> 且仅由母版 maxLength 安全截断。
//    AG 固定网络策略与“母版默认关闭”的 d229-network-default-off 冲突，该条只直测母版并由独立 AG 网络锚点覆盖声明行为。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { sanitizeDisplayText, sanitizeLogText } from "../server/error-log.ts";
import { sanitizeRpcError } from "../server/rpc-boundary.ts";
import { redactPrivateText } from "../shared/private-text-redaction.ts";

const bridgeShared = await import(new URL("../runtime/private-text-redaction.mjs", import.meta.url).href) as {
  redactPrivateText: (text: string, options: Record<string, unknown>) => string;
};

interface Vector {
  id: string;
  input: string;
  options?: Record<string, unknown>;
  mustNotContain: string[];
  mustContain: string[];
  expectedOutput?: string;
}
const { vectors } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "path-redaction-vectors.json"), "utf8"),
) as { vectors: Vector[] };
assert.equal(vectors.length, 1892, "R141 r15 共享夹具必须为 1,892 条（R141 r15 追加后；含全部既有分组）");

const AG_NETWORK = { ipv4: "all", preserveLoopback: true, ipv4Placeholder: "[ip-redacted]" } as const;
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
const bridgeSandbox: { homedir: () => string; process: { platform: string }; redactPrivateText: typeof bridgeShared.redactPrivateText; result?: { redactDiagnostic: (t: string, maxLength?: number) => string; sanitizeLogText: (t: string, cap?: number) => string } } = {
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

const AG_COMPATIBLE = (v: Vector): boolean => {
  const keys = v.options ? Object.keys(v.options) : [];
  // redactEmails:true 在新母版中无条件生效，AG 漏斗使用不同但惰性的字符串占位，可继续以本仓出口核验。
  if (!keys.every((key) => key === "redactEmails")) return false;
  // 该向量断言母版默认 network off；AG 主动声明 IPv4 all，由独立锚点覆盖其更强策略。
  return v.id !== "d229-network-default-off";
};

function mapForAg(text: string): string {
  return text.replaceAll("[REDACTED]", "[redacted]").replaceAll("[邮箱已隐藏]", "[email-redacted]");
}
function mapForBridge(text: string, mode: "all" | "home"): string {
  return text
    .replaceAll("[REDACTED]", mode === "all" ? "<redacted>" : "[REDACTED]")
    .replaceAll("[邮箱已隐藏]", "<email>");
}

function agExpected(input: string, mode: "all" | "home"): string {
  return redactPrivateText(input, {
    mode,
    homeDirs: [homedir()],
    emailPlaceholder: "[email-redacted]",
    credentialPlaceholder: "[redacted]",
    network: AG_NETWORK,
  });
}

function bridgeOracle(input: string, mode: "all" | "home", capped: boolean): string {
  const opts: Record<string, unknown> = {
    mode,
    homeDirs: [homedir()],
    homePlaceholder: "~",
    placeholder: "[路径已隐藏]",
    emailPlaceholder: "<email>",
    credentialPlaceholder: mode === "all" ? "<redacted>" : "[REDACTED]",
  };
  if (capped) {
    if (mode === "all") {
      opts.maxLength = 180;
      opts.truncationMarker = "";
    } else {
      opts.maxLength = 200;
      opts.truncationMarker = "…";
    }
  }
  // R141 r15：与 runtime/agy-bridge.mjs 的固定点处理一致——先按母版脱敏并折叠为单行，再对折叠后的
  // 单行结果走一次同一共享漏斗（折行可能形成首遍未见的新提及），保证显示/日志输出幂等且 fail-closed。
  const folded = bridgeShared.redactPrivateText(String(input ?? ""), opts).replace(/\s+/g, " ").trim();
  return bridgeShared.redactPrivateText(folded, opts).replace(/\s+/g, " ").trim();
}

function assertRequired(text: string, v: Vector, label: string, map: (s: string) => string): void {
  for (const good of v.mustContain) {
    const expected = map(good);
    assert.ok(text.includes(expected), `${label} ${v.id}: 必须保留「${expected}」 -> ${text}`);
  }
}

// R141 r15：桥接显示/日志在脱敏后把物理换行折叠为单行（见 runtime/agy-bridge.mjs）；折叠可能让原本跨行、
// 母版按 raw 文本保留的 `"@alice"` 成为新单行提及并被第二遍 fail-closed 遮蔽。仅对这两条向量的该
// mustContain token 以“必须不再保留”的更强反断言替代；母版 raw 层的 mustContain 断言语义不变。
const BRIDGE_FOLDED_SUPERSEDED_MUST_CONTAIN: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["r141r13-x-c04", new Set(["@alice"])],
  ["r141r14-req3-keep-newline", new Set(["@alice"])],
]);

for (const v of vectors) {
  test(`229-1 master vector ${v.id}：母版精确 expectedOutput + mustNotContain + mustContain + 幂等`, () => {
    const opts = v.options ?? {};
    const out = redactPrivateText(v.input, opts);
    assertNoForbidden(out, v, "master");
    if (v.expectedOutput !== undefined) assert.equal(out, v.expectedOutput, `${v.id}: 母版逐字期望`);
    for (const good of v.mustContain) assert.ok(out.includes(good), `${labelPrefix(v)} 必须保留「${good}」 -> ${out}`);
    assert.equal(redactPrivateText(out, opts), out, `${v.id}: 母版同 options 幂等`);
  });

  if (!AG_COMPATIBLE(v)) continue;

  test(`140-A 样例 ${v.id}：显示级全路径遮罩 + mustContain + 幂等`, () => {
    const out = display(v.input);
    assertNoForbidden(out, v, "display");
    assertRequired(out, v, "display", mapForAg);
    assert.equal(out, agExpected(v.input, "all"), `display ${v.id}: 与 AG 声明式漏斗（all + network IPv4 all）逐字一致`);
    assert.equal(display(out), out, `display ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：日志级主目录类达标 + mustContain + 幂等`, () => {
    const out = log(v.input);
    if (isHomeVector(v)) assertNoForbidden(out, v, "log(home-class)");
    assertRequired(out, v, "log", mapForAg);
    assert.equal(out, agExpected(v.input, "home"), `log ${v.id}: 与 AG 声明式漏斗（home + network IPv4 all）逐字一致`);
    assert.equal(log(out), out, `log ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：长前缀跨 ${CAPS.join("/")} 字截断边界仍不残留`, () => {
    for (const cap of CAPS) {
      const prefix = "pad ".repeat(Math.ceil((cap - 10) / 4)).slice(0, cap - 10) + " ";
      const long = `${prefix}${v.input}`;
      const displayCapped = sanitizeDisplayText(long, { maxLength: cap, truncationMarker: "…" });
      assertNoForbidden(displayCapped, v, `display cap=${cap}`);
      assert.ok(displayCapped.length <= cap, `display cap=${cap} length=${displayCapped.length}`);
      assert.equal(sanitizeDisplayText(displayCapped, { maxLength: cap, truncationMarker: "…" }), displayCapped, `display cap=${cap} 幂等`);
      assertRequired(display(long), v, "display full", mapForAg);
      const logCapped = sanitizeLogText(long, { maxLength: cap, truncationMarker: "…" });
      if (isHomeVector(v)) assertNoForbidden(logCapped, v, `log cap=${cap}`);
      assert.ok(logCapped.length <= cap, `log cap=${cap} length=${logCapped.length}`);
      assert.equal(sanitizeLogText(logCapped, { maxLength: cap, truncationMarker: "…" }), logCapped, `log cap=${cap} 幂等`);
    }
  });

  test(`140-A 样例 ${v.id}：bridge redactDiagnostic 显示级 + sanitizeLogText 日志级`, () => {
    const dOut = bridgeDisplay(v.input);
    assertNoForbidden(dOut, v, "bridge display");
    assert.equal(dOut, bridgeOracle(v.input, "all", true), `bridge display ${v.id}: 母版 maxLength=180（marker 空）后折行逐字一致`);
    const foldedSuperseded = BRIDGE_FOLDED_SUPERSEDED_MUST_CONTAIN.get(v.id);
    for (const good of v.mustContain) {
      const mapped = mapForBridge(good, "all").replace(/\s+/g, " ").trim();
      if (foldedSuperseded?.has(good)) {
        assert.ok(!bridgeOracle(v.input, "all", false).includes(mapped), `bridge display ${v.id}: 折行后更强遮蔽不得保留「${mapped}」`);
        continue;
      }
      assert.ok(bridgeOracle(v.input, "all", false).includes(mapped), `bridge display ${v.id}: 未截断脱敏全文必须保留「${mapped}」`);
    }
    assert.equal(bridgeDisplay(dOut), dOut, `bridge display ${v.id}: 幂等`);

    const lOut = bridgeLog(v.input);
    if (isHomeVector(v)) assertNoForbidden(lOut, v, "bridge log(home-class)");
    assert.equal(lOut, bridgeOracle(v.input, "home", true), `bridge log ${v.id}: 母版 maxLength=200（marker …）后折行逐字一致`);
    for (const good of v.mustContain) {
      const mapped = mapForBridge(good, "home").replace(/\s+/g, " ").trim();
      if (foldedSuperseded?.has(good)) {
        assert.ok(!bridgeOracle(v.input, "home", false).includes(mapped), `bridge log ${v.id}: 折行后更强遮蔽不得保留「${mapped}」`);
        continue;
      }
      assert.ok(bridgeOracle(v.input, "home", false).includes(mapped), `bridge log ${v.id}: 未截断脱敏全文必须保留「${mapped}」`);
    }
    assert.equal(bridgeLog(lOut), lOut, `bridge log ${v.id}: 幂等`);
  });
}

function labelPrefix(v: Vector): string {
  return `master ${v.id}:`;
}

test("229-1 AG 网络声明锚点：error-log display/log 按母版遮 IPv4 all、保留 127.0.0.1 与版本数，且不遮 IPv6/内网主机（本次未声明）", () => {
  const sample = "public 203.0.113.5 private 10.0.0.7 loopback 127.0.0.1 version v1.2.3.4 bad 999.1.1.1 ipv6 fe80::1 host db.corp.internal";
  for (const out of [sanitizeDisplayText(sample), sanitizeLogText(sample)]) {
    assert.ok(out.includes("[ip-redacted]"), out);
    assert.ok(!out.includes("203.0.113.5") && !out.includes("10.0.0.7"), out);
    assert.ok(out.includes("127.0.0.1"), "精确回环保留");
    assert.ok(out.includes("v1.2.3.4"), "版本数不误遮");
    assert.ok(out.includes("999.1.1.1"), "非法 octet 不按 IPv4 遮（仅合法 0–255）");
    assert.ok(out.includes("fe80::1") && out.includes("db.corp.internal"), "AG 只声明 ipv4 all，不声明 IPv6/内网主机");
  }
  // 母版默认 network off 的 d229-network-default-off 向量仍逐项验证（不因 AG 主动声明而删除或弱化）。
  const defaultOff = vectors.find((v) => v.id === "d229-network-default-off")!;
  const masterDefault = redactPrivateText(defaultOff.input);
  assertNoForbidden(masterDefault, defaultOff, "master default");
  assertRequired(masterDefault, defaultOff, "master default", (s) => s);
  assert.equal(masterDefault, defaultOff.expectedOutput);
  // AG 显式声明向量 options 与生产 AG 漏斗输出一致。
  const agVector = vectors.find((v) => v.id === "d229-network-ag-public-ipv4-preserve-loopback")!;
  const expected = agVector.expectedOutput!;
  assert.equal(sanitizeDisplayText(agVector.input), expected);
  assert.equal(sanitizeLogText(agVector.input), expected);
});
