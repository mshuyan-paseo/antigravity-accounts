import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RuntimeBroker } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";

// G3-06: cmd.exe reads .cmd shims in the OEM code page, so a non-ASCII temp path (e.g. a Chinese
// Windows user profile) cannot be resolved inside the shim and the test would time out misleadingly.
// Prefer an ASCII temp base; if none is writable, skip the .cmd-shim test with an explicit reason.
function isAsciiPath(value: string): boolean {
  return /^[\x00-\x7F]*$/.test(value);
}
function asciiTempBase(): string | null {
  const base = tmpdir();
  if (isAsciiPath(base)) return base;
  const candidate = join(process.env.SystemRoot || "C:\\Windows", "Temp");
  try {
    accessSync(candidate, fsConstants.W_OK);
    return isAsciiPath(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

const testDir = dirname(fileURLToPath(import.meta.url));
const fakeChildScript = join(testDir, "runtime-fake-acp.mjs");

async function waitFor(predicate: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(30);
  }
}

function spawnBridge(bridgeScript: string, dir: string, launcherArgs: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [bridgeScript, dir, ...launcherArgs], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames: Array<Record<string, unknown>> = [];
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => { stderr += chunk; });
  const rl = createInterface({ input: child.stdout! });
  rl.on("line", (line) => { frames.push(JSON.parse(line)); });
  const send = (msg: Record<string, unknown>) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: string | number) => {
    await waitFor(() => frames.some((f) => f.id === id));
    return frames.find((f) => f.id === id)!;
  };
  return { child, frames, rl, send, waitFrame, stderr: () => stderr };
}

test("wrap-mode bare executable name resolves via PATH and a Windows .cmd shim runs through cmd.exe", { timeout: 20_000 }, async (t) => {
  const base = process.platform === "win32" ? asciiTempBase() : tmpdir();
  if (process.platform === "win32" && !base) {
    t.skip("非 ASCII 临时目录且无可用 ASCII 回退：cmd.exe OEM 代码页无法解析 shim 内路径，跳过以避免超时误报");
    return;
  }
  const dir = await mkdtemp(join(base!, "bridge-launch-"));
  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  // cmd.exe reads .cmd files in the OEM code page: keep every path inside the shim ASCII
  // by copying the fake child next to the temp dir instead of referencing the repo path.
  const localChild = join(dir, "fake-acp.mjs");
  await copyFile(fakeChildScript, localChild);
  const broker = new RuntimeBroker(dir);
  await broker.start();
  t.after(async () => {
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  if (process.platform === "win32") {
    // npm-style agy.cmd shim: forwards every argument to the fake ACP child.
    await writeFile(join(binDir, "agy.cmd"), `@echo off\r\n"${process.execPath}" "${localChild}" %*\r\n`, "utf8");
  } else {
    const shim = join(binDir, "agy");
    await writeFile(shim, `#!/bin/sh\nexec "${process.execPath}" "${localChild}" "$@"\n`, "utf8");
    await chmod(shim, 0o755);
  }

  const bridgeScript = await ensureStableBridgeFile(dir);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const b = spawnBridge(bridgeScript, dir, ["agy", "acp"], {
    ...process.env,
    [pathKey]: binDir,
    AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-bare",
    TEST_RUNTIME_EMAIL: "bare@example.test",
  });

  try {
    b.send({ id: 1, method: "initialize" });
    await b.waitFrame(1);
    b.send({ id: 2, method: "session/load", params: { sessionId: "native-bare" } });
    const loadRes = await b.waitFrame(2);
    assert.ok(loadRes.result, "session/load must reach the fake child through the resolved launcher");
    await waitFor(() => broker.snapshot().some((s) => s.agentId === "agent-bare" && s.ready && s.email === "bare@example.test"));

    await broker.closeAll(5_000);
    b.child.stdin!.end();
    await waitFor(() => b.child.exitCode === 0);
  } finally {
    b.rl.close();
    if (b.child.exitCode === null) b.child.kill();
  }
});

test("nested bridge invocation (wrap stacked on legacy config override) fails fast with a clear error", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-nested-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const bridgeScript = await ensureStableBridgeFile(dir);
  // Double-wrapped argv: [dataDir, node, agy-bridge.mjs, dataDir, agy, acp]
  const b = spawnBridge(bridgeScript, dir, [process.execPath, bridgeScript, dir, "agy", "acp"], { ...process.env });
  try {
    await waitFor(() => b.child.exitCode !== null);
    assert.equal(b.child.exitCode, 1);
    assert.match(b.stderr(), /嵌套的 agy-bridge/);
  } finally {
    b.rl.close();
    if (b.child.exitCode === null) b.child.kill();
  }
});

test("unresolvable bare executable exits 1 with a PATH diagnostic instead of a misleading blocked message", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-missing-"));
  const emptyBin = join(dir, "empty-bin");
  await mkdir(emptyBin, { recursive: true });
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const bridgeScript = await ensureStableBridgeFile(dir);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const b = spawnBridge(bridgeScript, dir, ["agy-not-installed-xyz", "acp"], {
    ...process.env,
    [pathKey]: emptyBin,
  });
  try {
    await waitFor(() => b.child.exitCode !== null);
    assert.equal(b.child.exitCode, 1);
    assert.match(b.stderr(), /PATH/);
    assert.doesNotMatch(b.stderr(), /登录正在切换/);
  } finally {
    b.rl.close();
    if (b.child.exitCode === null) b.child.kill();
  }
});

/**
 * 派单 100-C AG-2（新门禁 G1-12 检出的真实未脱敏 process.stderr.write 根治）：
 * 顶层 catch 的 stderr 诊断必须经 sanitizeLogText 脱敏限长。PATH 未找到错误把可执行文件名
 * 原样带入顶层 catch——注入邮箱/Bearer 令牌/密钥参数/长秘密串，真实进程级验证脱敏漏斗。
 * 修复前：stderr 原样输出注入的敏感串 → 本用例红。
 */
test("AG-2: top-level catch stderr is sanitized — email/Bearer/secret params redacted and length-capped", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-sanitize-"));
  const emptyBin = join(dir, "empty-bin");
  await mkdir(emptyBin, { recursive: true });
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const bridgeScript = await ensureStableBridgeFile(dir);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const secretName = "agy-missing user@example.test Bearer shorttok123 api_key=KEYVALUE999 " + "Z".repeat(40);
  const b = spawnBridge(bridgeScript, dir, [secretName, "acp"], {
    ...process.env,
    [pathKey]: emptyBin,
  });
  try {
    await waitFor(() => b.child.exitCode !== null);
    assert.equal(b.child.exitCode, 1);
    const err = b.stderr();
    assert.match(err, /PATH/, "the actionable diagnostic must survive sanitization");
    assert.doesNotMatch(err, /user@example\.test/, "email must be redacted");
    assert.doesNotMatch(err, /shorttok123/, "Bearer token must be redacted");
    assert.doesNotMatch(err, /KEYVALUE999/, "secret param value must be redacted");
    assert.doesNotMatch(err, /Z{40}/, "long secret-like run must be redacted");
    assert.match(err, /REDACTED|<email>/, "redaction markers must be present");
    assert.ok(err.trim().length <= 201, `sanitized diagnostic must be length-capped, got ${err.trim().length}`);
  } finally {
    b.rl.close();
    if (b.child.exitCode === null) b.child.kill();
  }
});
