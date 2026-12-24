// 派单 140-A（AG-R1，audit-138-z1 立项）：主目录路径脱敏漏斗与全出口收口契约测试。
// 红基线：未修复代码上，漏斗/错误日志面板/switch-guard warn/bridge 诊断与 stderr 会泄漏
// 私有主目录路径；修复后全部转绿。store 内部保留原始错误（源证明用例）是设计边界，恒绿。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { maskEmails, readErrorLogTail, sanitizeLogText } from "../server/error-log.ts";
import { maskEmails as notificationMaskEmails } from "../server/notifications.ts";
import { isCancellationError, sanitizeRpcError } from "../server/rpc-boundary.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";
import { RuntimeBroker } from "../server/runtime-broker.ts";
import { StateStore } from "../server/state.ts";
import { SwitchGuardWriter } from "../server/switch-guard.ts";
import { readFileSync } from "node:fs";

const PROBE_USER = "leakprobe140a";
const WIN_MARKER_PATH = `C:\\Users\\${PROBE_USER}\\.antigravity\\state.json`;
const REAL_HOME_PATH = join(homedir(), ".antigravity", "accounts", "state.json");
const testDir = dirname(fileURLToPath(import.meta.url));
const fakeChildScript = join(testDir, "runtime-fake-acp.mjs");
const indexSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../index.server.ts"), "utf8");

function assertNoPrivatePath(text: string, label: string): void {
  assert.ok(!text.includes(PROBE_USER), `${label}: 探针用户名泄漏 -> ${text}`);
  assert.ok(!text.includes(homedir()), `${label}: 真实主目录泄漏 -> ${text}`);
}

async function tempRoot(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ag-140a-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("AG-R1 漏斗：sanitizeLogText 主目录变体归一为 ~（maskEmails 语义不变）", () => {
  const variants = [
    WIN_MARKER_PATH,
    `C:/Users/${PROBE_USER}/.antigravity/state.json`,
    `c:\\users\\${PROBE_USER.toUpperCase()}\\.antigravity\\state.json`,
    `/home/${PROBE_USER}/.antigravity/state.json`,
    `/Users/${PROBE_USER}/.antigravity/state.json`,
    REAL_HOME_PATH,
    REAL_HOME_PATH.replace(/\\/g, "/"),
  ];
  for (const path of variants) {
    const out = sanitizeLogText(`EACCES: permission denied, open '${path}'`);
    assertNoPrivatePath(out, `variant ${path}`);
    assert.match(out, /EACCES/, "错误码须保留可读");
  }
  // 非主目录路径不误伤。
  const functional = sanitizeLogText("ENOENT: no such file, open 'D:\\data\\workspace\\state.json'");
  assert.ok(functional.includes("D:\\data\\workspace\\state.json"), "非 home 功能路径保留");
  // 144-A：error-log 的公开 maskEmails 已升级为共享全路径+凭据+邮箱漏斗；邮箱占位保持 [email-redacted]。
  assert.equal(maskEmails("a@b.co and c@d.io"), "[email-redacted] and [email-redacted]");
  const safeMarker = maskEmails(WIN_MARKER_PATH);
  assert.ok(safeMarker === "~" || safeMarker === "[路径已隐藏]", `maskEmails 隐藏主目录/绝对路径: ${safeMarker}`);
  assert.ok(!maskEmails(`C:\\Users\\${PROBE_USER}\\secret.txt`).includes(PROBE_USER));
  // 229-1/U3：自由文本通知走新母版整段遮蔽；结构化账号字段仍由 notifications.maskEmail 部分打码。
  assert.equal(notificationMaskEmails("first.last+tag@sub.example.co.uk"), "[邮箱已隐藏]");
});

test("AG-R1 漏斗：先脱敏后截断——主目录跨 200/300/400 字截断边界不泄漏用户名残片", () => {
  for (const cap of [200, 300, 400]) {
    // 前缀略短于帽，使主目录路径恰好跨截断边界（先截断会漏出用户名残片）。
    const longPrefix = "x".repeat(cap - 20);
    const text = `${longPrefix} open '${REAL_HOME_PATH}' failed`;
    const capped = sanitizeLogText(text, { maxLength: cap, truncationMarker: "" });
    assertNoPrivatePath(capped, `cross-cap ${cap} home`);
    // 碎片级断言：先截断会漏出 home 前缀残片（如 C:\Users\leakpr），脱敏先行则只剩 ~。
    assert.ok(capped.length <= cap, `cross-cap ${cap} capped length ${capped.length}`);
    assert.ok(!capped.includes("Users") && !capped.includes(PROBE_USER.slice(0, 6)), `cross-cap ${cap} home 残片泄漏 -> ${capped}`);
    const probeText = `${longPrefix} open '${WIN_MARKER_PATH}' failed`;
    const probeCapped = sanitizeLogText(probeText, { maxLength: cap, truncationMarker: "" });
    assertNoPrivatePath(probeCapped, `cross-cap ${cap} probe`);
    assert.ok(!probeCapped.includes("Users") && !probeCapped.includes(PROBE_USER.slice(0, 6)), `cross-cap ${cap} probe 残片泄漏 -> ${probeCapped}`);
  }
});

test("AG-R1 readErrorLogTail：error.log 中的主目录路径不得进入面板展示行", async (t) => {
  const dir = await tempRoot(t);
  await mkdir(join(dir, "logs"), { recursive: true });
  await writeFile(
    join(dir, "logs", "error.log"),
    [
      `2026-12-22T10:00:00.000000000+08:00 ERROR antigravity_tools_lib: failed to read ${WIN_MARKER_PATH}`,
      `2026-12-22T10:00:01.000000000+08:00 ERROR antigravity_tools_lib: lock exhausted at ${REAL_HOME_PATH}`,
      "",
    ].join("\n"),
    "utf8",
  );
  const tail = await readErrorLogTail(dir);
  assert.equal(tail.present, true);
  assert.ok(tail.lines.length >= 2);
  for (const line of tail.lines) {
    assertNoPrivatePath(line, "error.log tail");
    assert.ok(line.length <= 401, "行限长保留");
  }
  assert.ok(tail.lines.some((l) => l.includes("failed to read")), "诊断内容保留");
});

test("AG-R1 switch-guard：写失败 warn 的主目录归一且错误码可读（节流保留）", async (t) => {
  const dir = await tempRoot(t);
  const logs: string[] = [];
  const guard = new SwitchGuardWriter(dir, {
    heartbeatThrottleMs: 0,
    log: (message) => logs.push(message),
    renameFn: async () => {
      throw Object.assign(new Error(`EACCES: permission denied, rename '${WIN_MARKER_PATH}'`), { code: "EACCES" });
    },
    sleepFn: async () => {},
    platform: "win32",
  });
  guard.update({ active: true, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
  await sleep(150);
  assert.ok(logs.some((l) => l.includes("switch-guard write failed")), `warn 应输出: ${JSON.stringify(logs)}`);
  for (const line of logs) {
    assertNoPrivatePath(line, "switch-guard warn");
  }
  assert.ok(logs.some((l) => l.includes("EACCES")), "错误码须保留可读");
  await guard.dispose();
});

test("AG-R1 RPC 边界结构性：全部 server.handle 注册经统一脱敏包装（新增未包装自动红）", () => {
  // 排除包装器定义自身（server.handle(contract as never, …）；其余直注契约名即未走包装。
  const rawRegistrations = [...indexSource.matchAll(/server\.handle\((?!contract\b)/g)].length;
  const wrappedRegistrations = [...indexSource.matchAll(/handleSanitized\(/g)].length;
  assert.equal(rawRegistrations, 0, `存在未走统一脱敏包装的 server.handle 注册: ${rawRegistrations} 处`);
  assert.ok(wrappedRegistrations >= 4, `包装注册数应覆盖全部 RPC，实得 ${wrappedRegistrations}`);
});

test("AG-R1 泄漏源证明：StateStore.update 原样重抛含主目录的 fs 错误（store 内部保留原始错误）", async (t) => {
  const dir = await tempRoot(t);
  const store = new StateStore(dir);
  await store.load();
  // 加载成功后把 state.json 替换为目录：rename 原子写必然失败且非瞬时码 → 原样重抛。
  await rm(store.filePath, { force: true });
  await mkdir(store.filePath);
  await assert.rejects(
    store.update((draft) => {
      draft.autoSwitchEnabled = !draft.autoSwitchEnabled;
    }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.ok(message.includes(dir), `源错误应携带真实路径（store 内部不改写）: ${message}`);
      return true;
    },
  );
});

// ---- 真实子进程 bridge 测试（沿用 quota-notice-bridge 忠实夹具模式） ----

async function waitFor(predicate: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(20);
  }
}

async function bridgeSetup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "ag-140a-bridge-"));
  const broker = new RuntimeBroker(dir, { onQuotaStop: () => {} });
  await broker.start();
  // 229-3：RuntimeBroker 构造即 fail-closed；真实生产由 SwitchPublisher 在账本加载后开闸，测试夹具显式模拟开闸。
  broker.setGate(false);
  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env: { ...process.env, AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-1", TEST_RUNTIME_EMAIL: "first@example.test", AGY_AUTO_CONTINUE_BACKOFF_MS: "20,30,40" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames: Array<Record<string, any>> = [];
  const stderr: string[] = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => { try { frames.push(JSON.parse(line)); } catch { /* non-JSON */ } });
  const rlErr = createInterface({ input: bridge.stderr! });
  rlErr.on("line", (line) => stderr.push(line));
  const send = (msg: Record<string, unknown>) => bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: number | string, timeoutMs = 8_000) => {
    await waitFor(() => frames.some((f) => f.id === id && (f.result !== undefined || f.error !== undefined)), timeoutMs);
    return frames.find((f) => f.id === id && (f.result !== undefined || f.error !== undefined))!;
  };
  t.after(async () => {
    rl.close();
    rlErr.close();
    if (bridge.exitCode === null) bridge.kill();
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, broker, bridge, frames, stderr, send, waitFrame };
}

test("AG-R1 bridge：软额度提示转译错误中的主目录路径归一（真实子进程 redactDiagnostic）", async (t) => {
  const h = await bridgeSetup(t);
  h.send({ id: 1, method: "initialize" });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/load", params: { sessionId: "native-1" } });
  await h.waitFrame(2);
  await waitFor(() => h.broker.snapshot().some((b) => b.agentId === "agent-1" && b.ready));
  // 主目录路径嵌入 NOTICE_RE 的 scope 名槽位（≤60 字符），保证仍被识别为软额度提示。
  const notice = `You've reached your C:\\Users\\${PROBE_USER}\\cache quota limit. Resets in 2h3m4s.`;
  h.send({
    id: 10, method: "session/prompt",
    params: {
      sessionId: "native-1",
      testFrames: [
        { method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `前置输出。\n\n${notice}` } } } },
        { id: 10, result: { stopReason: "end_turn" } },
      ],
    },
  });
  const res = await h.waitFrame(10);
  assert.equal(res.error?.code, -32042, "软额度提示仍转译为 -32042");
  assertNoPrivatePath(res.error?.message ?? "", "bridge quota-notice message");
  assert.ok(res.error.message.includes("quota limit"), "提示诊断内容保留");
  assert.ok(res.error.message.length <= 180, "redactDiagnostic 限长保留");
});

test("AG-R1 bridge：顶层 catch stderr 的主目录路径归一（真实子进程 sanitizeLogText）", async (t) => {
  const dir = await tempRoot(t);
  const bridgeScript = await ensureStableBridgeFile(dir);
  // directory 传一个普通文件：runAcp 首个 fs 操作即失败，错误文本携带该路径（temp ⊂ home）。
  const fakeDir = join(dir, "not-a-dir");
  await writeFile(fakeDir, "x", "utf8");
  const bridge = spawn(process.execPath, [bridgeScript, fakeDir, process.execPath, fakeChildScript, "acp"], {
    env: { ...process.env, AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr: string[] = [];
  const rlErr = createInterface({ input: bridge.stderr! });
  rlErr.on("line", (line) => stderr.push(line));
  const exited = new Promise<number | null>((resolve) => bridge.once("exit", (code) => resolve(code)));
  const code = await Promise.race([exited, sleep(15_000).then(() => null)]);
  rlErr.close();
  if (bridge.exitCode === null) bridge.kill();
  assert.notEqual(code, null, "bridge 应在预算内退出");
  assert.ok(stderr.length > 0, `顶层 catch 应输出诊断: ${JSON.stringify(stderr)}`);
  for (const line of stderr) {
    assertNoPrivatePath(line, "bridge stderr");
  }
});

test("AG-R1 sanitizeRpcError：主目录变体/类型码保留/固定文案不变/原对象不改", () => {
  const variants = [WIN_MARKER_PATH, `/home/${PROBE_USER}/x`, `/Users/${PROBE_USER}/x`, REAL_HOME_PATH, REAL_HOME_PATH.replace(/\\/g, "/")];
  for (const path of variants) {
    const original = Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
    const originalMessage = original.message;
    const cleaned = sanitizeRpcError(original) as Error;
    assertNoPrivatePath(cleaned.message, `rpc variant ${path}`);
    assert.match(cleaned.message, /EACCES/);
    assert.equal(cleaned.name, "Error");
    assert.equal((cleaned as NodeJS.ErrnoException).code, "EACCES");
    assert.equal(original.message, originalMessage, "store 内部原始错误不得被改写");
  }
  // 固定中文文案（control 守卫产物）原样返回，保留错误类身份。
  const fixed = new Error("操作未完成，请刷新状态后重试。");
  assert.equal(sanitizeRpcError(fixed), fixed);
  // 非 Error 抛出值。
  const fromString = sanitizeRpcError(`raw failure ${WIN_MARKER_PATH}`) as Error;
  assert.ok(fromString instanceof Error);
  assertNoPrivatePath(fromString.message, "rpc non-error");
});

test("AG-R1 取消类错误原样透传：AbortError/CanceledError/ABORT_ERR 不得变成普通失败", () => {
  const abort = Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  const canceled = Object.assign(new Error("request canceled"), { name: "CanceledError" });
  const abortCode = Object.assign(new Error("aborted"), { code: "ABORT_ERR" });
  for (const error of [abort, canceled, abortCode]) {
    assert.equal(isCancellationError(error), true);
    assert.equal(sanitizeRpcError(error), error, "取消类错误必须保留对象身份原样透传");
  }
  assert.equal(isCancellationError(new Error("EACCES")), false);
  assert.equal(isCancellationError(null), false);
});
