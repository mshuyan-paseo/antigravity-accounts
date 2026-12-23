// 派单 152-B（R59/R60）接线级回归：contribute() 无法在单测安全实例化（沿用本仓 source-structure
// wiring 惯例）。行为由 credential-session0.test.ts + 真实浏览器 ui.test.mjs 覆盖，本文件锁定
// 服务端真正把结构化状态接到快照、自动切号门控、手动动作守卫与错误映射，防止纯模块孤岛。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";

const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");

test("R60-E3/R60-S3 wiring: 1312 阻塞优先于 inFlight/决策，自动切号状态为 paused-credentials，且不发起 maybeAutoRecover 或 startSwitch(auto:true)", () => {
  assert.match(source, /import \{[\s\S]*?credentialSession0Error[\s\S]*?guardCredentialDependentAction[\s\S]*?isCredentialSession0Blocked[\s\S]*?\} from "\.\/server\/credential-access\.ts"/, "index 使用共享凭据门控模块");
  // 快照读取同一权威实例 getter，并输出结构化字段；缺省不输出。
  assert.match(source, /const credentialAccess = wincred\.credentialAccess;/, "快照读取 WinCredService 的单一权威状态");
  assert.match(source, /const credentialBlocked = isCredentialSession0Blocked\(credentialAccess\);/, "阻塞判定走共享谓词");
  assert.match(source, /\.\.\.\(credentialBlocked \? \{ credentialAccess \} : \{\}\),/, "仅阻塞时输出结构化 credentialAccess");
  // autoStatus 顺序：off → 凭据阻塞 paused-credentials → 其余旧逻辑。
  assert.match(source, /!autoEnabled \? "off"\s*\n\s*: credentialBlocked \? "paused-credentials"/, "凭据阻塞优先于 switching/blocked/recommended/watching");
  assert.match(source, /: credentialBlocked\s*\n?\s*\? "Windows 登录凭据当前不可读，自动切换已暂停；恢复可读后自动继续。"/, "暂停时给出明确原因，不沿用监控/推荐理由");
  // 自动恢复与自动切换两处入口都必须在进入引擎前显式门控。
  assert.match(source, /if \(launchManaged\(\) && !isCredentialSession0Blocked\(wincred\.credentialAccess\)\) \{\s*\n\s*await engine\.maybeAutoRecover\(\)/, "maybeAutoRecover 在 1312 阻塞时不发起");
  assert.match(source, /if \(stateStore\.current\.autoSwitchEnabled && !isCredentialSession0Blocked\(wincred\.credentialAccess\) && !engine\.inFlight &&/, "自动切号评估/发起前显式检查阻塞（即使 activeEmail 缓存仍存在）");
  // 自动 startSwitch 仍唯一位于被门控的分支内，没有绕过的新入口。
  assert.equal((source.match(/await engine\.startSwitch\(\{/g) ?? []).length, 2, "仅保留自动/手动两处 startSwitch 调用");
  const autoBranchStart = source.indexOf("if (stateStore.current.autoSwitchEnabled && !isCredentialSession0Blocked(wincred.credentialAccess)");
  const autoStart = source.indexOf("await engine.startSwitch({", source.indexOf("const decision = await evaluateAutoSwitch"));
  assert.ok(autoBranchStart > 0 && autoStart > autoBranchStart, "自动 startSwitch 位于 1312 门控分支内");
});

test("R60-E1/E2 wiring: control 凭据动作在唯一主 try 内先过 guard，且 catch 将任何竞态 1312 错误统一映射为固定原因（其他错误不映射）", () => {
  assert.match(source, /await guardCredentialDependentAction\(input\.action, wincred\.credentialAccess, \(\) => wincred\.readEmail\(\{ force: true \}\)\);/, "control 主 try 调共享动作守卫并强制实测");
  const controlStart = source.indexOf("handleSanitized(control, async (input, context) => {");
  assert.ok(controlStart > 0);
  const guardAt = source.indexOf("await guardCredentialDependentAction(", controlStart);
  const exclusiveAt = source.indexOf("exclusive = true;", controlStart);
  const firstActionAt = source.indexOf('if (input.action === "switch")', controlStart);
  assert.ok(exclusiveAt > controlStart && guardAt > exclusiveAt && guardAt < firstActionAt, "守卫位于所有需凭据分支之前的主 try 内（refresh/set-auto 等安全分支返回之后）");
  assert.ok(!/handleSanitized\(control[^]*?refresh[\s\S]{0,120}guardCredentialDependentAction/.test(source), "refresh 分支在守卫之外，不被凭据问题阻断");
  const catchAt = source.indexOf("} catch (error) {", firstActionAt);
  assert.ok(catchAt > firstActionAt);
  const catchRegion = source.slice(catchAt, source.indexOf("} finally {", catchAt));
  assert.match(catchRegion, /const session0 = credentialSession0Error\(error\);\s*\n\s*if \(session0\) throw session0;/, "catch 优先映射竞态 1312，其他错误继续走原 BackendError/中文守卫/兜底逻辑");
  assert.ok(catchRegion.indexOf("credentialSession0Error") < catchRegion.indexOf("if (error instanceof BackendError)"), "映射先于 BackendError 泛化");
});

test("R59-P2 wiring: buildSnapshot 返回的 quotaAutomation/credentialAccess 经共享口径，不把普通读取失败或未登录当 1312", () => {
  const buildAt = source.indexOf("async function buildSnapshot(");
  const endAt = source.indexOf("function clearAuthorization()", buildAt);
  const region = source.slice(buildAt, endAt);
  assert.match(region, /credentialAccess: credentialBlocked \? credentialAccess : undefined|\.\.\.\(credentialBlocked \? \{ credentialAccess \} : \{\}\)/);
  assert.match(region, /recommendedAccountId: credentialBlocked \? undefined : eligibleId\(/);
  // 阻塞判定只有一个来源：必须由共享谓词从 WinCredService 结构化状态得出，不得自行匹配错误文本。
  const assignments = [...region.matchAll(/credentialBlocked\s*=\s*([^;]+);/g)].map((match) => match[1]!.trim());
  assert.ok(assignments.length >= 1, "存在阻塞判定赋值");
  assert.ok(assignments.every((rhs) => rhs.startsWith("isCredentialSession0Blocked(")), `阻塞判定不得自行猜测错误文本: ${assignments.join(" | ")}`);
});
