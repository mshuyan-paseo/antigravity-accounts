// 派单 140-A 补充（统一验收样例）：错误文本路径脱敏按 path-redaction-vectors.json 20 条合成样例验收。
// 夹具为本仓 tests/fixtures 内副本（不运行时引用仓外文件）。双层策略：
// - 显示级（界面/工具返回/RPC 抛错与展示字段，含 error.log 面板与 bridge 转译错误）：全部绝对路径遮罩；
// - 日志级（daemon 日志/bridge stderr）：主目录类样例必须达标，非主目录绝对路径可保留用于排障。
// 每条断言 mustNotContain / mustContain / 幂等；另补长前缀使路径跨越本仓截断边界（180/200/300/400）。
// bridge 函数经 vm 提取真实源码执行（零依赖自包含，与生产生成体同源）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { sanitizeLogText } from "../server/error-log.ts";
import { sanitizeRpcError } from "../server/rpc-boundary.ts";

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
const bridgeSandbox: { homedir: () => string; process: { platform: string }; result?: { redactDiagnostic: (t: string) => string; sanitizeLogText: (t: string, cap?: number) => string } } = {
  homedir,
  process: { platform: process.platform },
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
function assertRequired(text: string, v: Vector, label: string): void {
  for (const good of v.mustContain) {
    assert.ok(text.includes(good), `${label} ${v.id}: 必须保留「${good}」 -> ${text}`);
  }
}

for (const v of vectors) {
  test(`140-A 样例 ${v.id}：显示级全路径遮罩 + mustContain + 幂等`, () => {
    const out = display(v.input);
    assertNoForbidden(out, v, "display");
    assertRequired(out, v, "display");
    assert.equal(display(out), out, `display ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：日志级主目录类达标 + mustContain + 幂等`, () => {
    const out = log(v.input);
    if (isHomeVector(v)) assertNoForbidden(out, v, "log(home-class)");
    assertRequired(out, v, "log");
    assert.equal(log(out), out, `log ${v.id}: 重复脱敏结果不变`);
  });

  test(`140-A 样例 ${v.id}：长前缀跨 ${CAPS.join("/")} 字截断边界仍不残留`, () => {
    for (const cap of CAPS) {
      const long = `${"x".repeat(cap - 20)} ${v.input}`;
      assertNoForbidden(display(long).slice(0, cap), v, `display cap=${cap}`);
      assertRequired(display(long), v, `display full cap=${cap}`);
      if (isHomeVector(v)) assertNoForbidden(log(long).slice(0, cap), v, `log cap=${cap}`);
    }
  });

  test(`140-A 样例 ${v.id}：bridge redactDiagnostic 显示级 + sanitizeLogText 日志级`, () => {
    const dOut = bridgeDisplay(v.input);
    assertNoForbidden(dOut, v, "bridge display");
    assertRequired(dOut, v, "bridge display");
    assert.equal(bridgeDisplay(dOut), dOut, `bridge display ${v.id}: 幂等`);
    const lOut = bridgeLog(v.input);
    if (isHomeVector(v)) assertNoForbidden(lOut, v, "bridge log(home-class)");
    assertRequired(lOut, v, "bridge log");
    assert.equal(bridgeLog(lOut), lOut, `bridge log ${v.id}: 幂等`);
  });
}