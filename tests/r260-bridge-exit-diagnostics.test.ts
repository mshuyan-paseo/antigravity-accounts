import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { RuntimeBroker } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testDir, "..");

interface DiagnosticLike {
  agentId: string | null;
  bridgePid: number;
  childPid: number | null;
  childGen: number;
  uptimeMs: number;
  exitCode: number | null;
  childExitCode: number | null;
  childExitSignal: string | null;
  childSpawnError: string | null;
  signalReceived: boolean;
  receivedSignal: "SIGINT" | "SIGTERM" | null;
  closing: boolean;
  parentEnded: boolean;
  wasBusy: boolean;
  pendingParentRequests: number;
  pendingChildRequests: number;
  activeTools: number;
  activeTerminals: number;
  sessionCount: number;
  logTailLines: string[];
  logTailTruncated: boolean;
  at: number;
}

interface DiagnosticsModule {
  BRIDGE_EXIT_DIAGNOSTICS_FILE?: string;
  BRIDGE_EXIT_DIAGNOSTICS_MAX_ENTRIES?: number;
  sanitizeBridgeExitDiagnostic?: (raw: unknown, fallbackAgentId?: string | null) => DiagnosticLike | null;
  BridgeExitDiagnosticStore?: new (dataDir: string) => {
    readonly filePath: string;
    record(event: DiagnosticLike): Promise<void>;
    readRecent(limit?: number): Promise<DiagnosticLike[]>;
  };
}

const loadDiagnosticsModule = async (): Promise<DiagnosticsModule> =>
  import("../server/bridge-exit-diagnostics.ts") as unknown as Promise<DiagnosticsModule>;

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(25);
  }
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

/**
 * Dedicated configurable fake `agy` ACP child written into each test's isolated temp directory.
 * Writes controlled `--log-file` content and exits according to `FAKE_EXIT_MODE`.
 */
const FAKE_CHILD_SOURCE = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logIndex = process.argv.indexOf('--log-file');
const logFile = logIndex >= 0 ? process.argv[logIndex + 1] : null;
const email = process.env.TEST_RUNTIME_EMAIL || 'r260@example.test';
if (logFile) {
  const initial = 'I1231 12:00:00.000001 42 server_oauth.go:226] OAuth: authenticated successfully as ' + email + '\\n';
  writeFileSync(logFile, initial, 'utf8');
  if (process.env.FAKE_LOG_SOURCE_FILE) {
    appendFileSync(logFile, readFileSync(process.env.FAKE_LOG_SOURCE_FILE, 'utf8'), 'utf8');
  } else if (process.env.FAKE_LOG_APPEND) {
    appendFileSync(logFile, process.env.FAKE_LOG_APPEND, 'utf8');
  }
}

const output = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
const mode = process.env.FAKE_EXIT_MODE || 'stay-alive';
const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize' || msg.method === 'session/load') {
    output({ jsonrpc: '2.0', id: msg.id, result: {} });
    if (msg.method === 'session/load' && mode === 'exit-1-after-load') {
      if (logFile && process.env.FAKE_DYING_LOG) {
        appendFileSync(logFile, process.env.FAKE_DYING_LOG, 'utf8');
      }
      setTimeout(() => process.exit(1), 60);
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId || 'native-r260';
    if (mode === 'busy-exit-0') {
      output({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tool-r260-1', status: 'in_progress' },
        },
      });
      if (logFile && process.env.FAKE_DYING_LOG) {
        appendFileSync(logFile, process.env.FAKE_DYING_LOG, 'utf8');
      }
      setTimeout(() => process.exit(0), 60);
      return;
    }
    if (mode === 'busy-hold') {
      output({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tool-r260-hold', status: 'in_progress' },
        },
      });
      if (logFile && process.env.FAKE_DYING_LOG) {
        appendFileSync(logFile, process.env.FAKE_DYING_LOG, 'utf8');
      }
      return;
    }
    output({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});

rl.once('close', () => {
  if (mode === 'stay-alive' || mode === 'busy-hold') {
    process.exit(0);
  }
});
`;

const SIGNAL_PRELOAD_SOURCE = `
process.on('message', (msg) => {
  if (msg && (msg.emitSignal === 'SIGTERM' || msg.emitSignal === 'SIGINT')) {
    process.emit(msg.emitSignal, msg.emitSignal);
    if (process.connected) process.disconnect();
  }
});
`;

async function createBridgeHarness(
  t: TestContext,
  options: {
    agentId: string;
    exitMode?: string;
    logAppend?: string;
    logSourceFile?: string;
    dyingLog?: string;
    customExecutable?: string;
    enableSignalPreload?: boolean;
    withStore?: boolean;
  },
) {
  const dir = await mkdtemp(join(tmpdir(), "r260-exit-diag-"));
  const fakeChildPath = join(dir, "fake-agy.mjs");
  await writeFile(fakeChildPath, FAKE_CHILD_SOURCE, "utf8");
  const signalPreloadPath = join(dir, "signal-preload.mjs");
  if (options.enableSignalPreload) {
    await writeFile(signalPreloadPath, SIGNAL_PRELOAD_SOURCE, "utf8");
  }

  const diagnostics: DiagnosticLike[] = [];
  const warnLines: string[] = [];
  let store: InstanceType<NonNullable<DiagnosticsModule["BridgeExitDiagnosticStore"]>> | null = null;
  let persistPromises: Promise<void>[] = [];

  if (options.withStore) {
    const mod = await loadDiagnosticsModule();
    assert.equal(typeof mod.BridgeExitDiagnosticStore, "function", "BridgeExitDiagnosticStore must be exported");
    store = new mod.BridgeExitDiagnosticStore!(dir);
  }

  const brokerOptions = {
    onBridgeExitDiagnostic: (event: DiagnosticLike) => {
      diagnostics.push(event);
      warnLines.push("[antigravity-accounts] bridge-exit-diagnostic " + JSON.stringify(event));
      if (store) {
        persistPromises.push(store.record(event));
      }
    },
  };
  const broker = new RuntimeBroker(dir, brokerOptions as ConstructorParameters<typeof RuntimeBroker>[1]);
  await broker.start();
  broker.setGate(false);

  const bridgeScript = await ensureStableBridgeFile(dir);
  const nodeArgs = options.enableSignalPreload && process.platform === "win32"
    ? ["--import", pathToFileURL(signalPreloadPath).href, bridgeScript, dir]
    : [bridgeScript, dir];
  const launchTarget = options.customExecutable
    ? [options.customExecutable, "acp"]
    : [process.execPath, fakeChildPath, "acp"];

  const bridge = spawn(process.execPath, [...nodeArgs, ...launchTarget], {
    env: {
      ...process.env,
      AGY_ACCOUNT_MANAGER_AGENT_ID: options.agentId,
      TEST_RUNTIME_EMAIL: "r260-user@example.test",
      FAKE_EXIT_MODE: options.exitMode ?? "stay-alive",
      ...(options.logAppend !== undefined ? { FAKE_LOG_APPEND: options.logAppend } : {}),
      ...(options.logSourceFile !== undefined ? { FAKE_LOG_SOURCE_FILE: options.logSourceFile } : {}),
      ...(options.dyingLog !== undefined ? { FAKE_DYING_LOG: options.dyingLog } : {}),
    },
    stdio: options.enableSignalPreload && process.platform === "win32"
      ? ["pipe", "pipe", "pipe", "ipc"]
      : ["pipe", "pipe", "pipe"],
  });

  const frames: Array<Record<string, unknown>> = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => {
    try { frames.push(JSON.parse(line)); } catch { /* ignore */ }
  });
  let stderr = "";
  bridge.stderr!.setEncoding("utf8");
  bridge.stderr!.on("data", (chunk: string) => { stderr += chunk; });

  const send = (msg: Record<string, unknown>) => {
    bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  };
  const waitFrame = async (id: number | string) => {
    await waitFor(() => frames.some((f) => f.id === id));
    return frames.find((f) => f.id === id)!;
  };
  const openSession = async (sessionId = "native-r260-1") => {
    send({ id: 1, method: "initialize" });
    await waitFrame(1);
    send({ id: 2, method: "session/load", params: { sessionId } });
    await waitFrame(2);
    await waitFor(() => broker.snapshot().some((b) => b.agentId === options.agentId && b.ready));
  };
  const runtimeLogFiles = async () =>
    (await readdir(join(dir, "agy-runtime-logs")).catch(() => [])).filter((n) => n.endsWith(".log"));

  const triggerSignal = (sig: "SIGTERM" | "SIGINT") => {
    if (process.platform === "win32") {
      assert.ok(options.enableSignalPreload, "Windows signal test requires enableSignalPreload");
      bridge.send!({ emitSignal: sig });
    } else {
      bridge.kill(sig);
    }
  };

  t.after(async () => {
    rl.close();
    if (bridge.exitCode === null) bridge.kill();
    await Promise.allSettled(persistPromises);
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    broker,
    bridge,
    diagnostics,
    warnLines,
    store,
    flushPersists: () => Promise.all(persistPromises),
    frames,
    stderr: () => stderr,
    send,
    waitFrame,
    openSession,
    runtimeLogFiles,
    triggerSignal,
  };
}

test("R260: 活跃回合中假 agy 意外 exit(0) 触发 bridge-exit-diagnostic（wasBusy/childExitCode/脱敏尾日志/logPath 清理/JSONL 落盘与 warn 日志）", { timeout: 20_000 }, async (t) => {
  const h = await createBridgeHarness(t, {
    agentId: "agent-r260-busy0",
    exitMode: "busy-exit-0",
    dyingLog: "W1231 12:00:01.000001 42 acp.go:99] shutting down unexpectedly after tool exec\n",
    withStore: true,
  });
  await h.openSession("native-busy0");
  const childPid = h.broker.snapshot().find((b) => b.agentId === "agent-r260-busy0")?.childPid ?? null;
  assert.ok(childPid && childPid > 0, "active childPid must be known before exit");

  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-busy0", prompt: [{ type: "text", text: "run command" }] } });
  await waitFor(() => h.bridge.exitCode !== null);
  assert.equal(h.bridge.exitCode, 0, "bridge preserves child exit code 0");

  await waitFor(() => h.diagnostics.length === 1);
  await h.flushPersists();
  await waitFor(() => !h.broker.snapshot().some((b) => b.agentId === "agent-r260-busy0"));

  const ev = h.diagnostics[0]!;
  assert.equal(ev.agentId, "agent-r260-busy0");
  assert.equal(ev.bridgePid, h.bridge.pid);
  assert.equal(ev.childPid, childPid);
  assert.equal(ev.childGen, 1);
  assert.ok(ev.uptimeMs >= 0);
  assert.equal(ev.exitCode, 0);
  assert.equal(ev.childExitCode, 0);
  assert.equal(ev.childExitSignal, null);
  assert.equal(ev.childSpawnError, null);
  assert.equal(ev.signalReceived, false);
  assert.equal(ev.receivedSignal, null);
  assert.equal(ev.closing, false);
  assert.equal(ev.parentEnded, false);
  assert.equal(ev.wasBusy, true);
  assert.ok(ev.pendingParentRequests >= 1, "active prompt must be reflected in pendingParentRequests");
  assert.ok(ev.activeTools >= 1, "in-progress tool call must be reflected in activeTools");
  assert.equal(ev.sessionCount, 1);
  assert.equal(ev.logTailTruncated, false);
  assert.ok(ev.logTailLines.some((l) => l.includes("shutting down unexpectedly after tool exec")), "dying log tail must be captured");
  assert.ok(ev.logTailLines.every((l) => !l.includes("r260-user@example.test")), "oauth email in log must be redacted");

  assert.deepEqual(await h.runtimeLogFiles(), [], "logPath must still be cleaned up with zero residue");
  assert.equal(h.warnLines.length, 1);
  assert.ok(h.warnLines[0]!.startsWith("[antigravity-accounts] bridge-exit-diagnostic "));

  const persistedPath = join(h.dir, "bridge-exit-diagnostics.jsonl");
  const persistedRaw = await readFile(persistedPath, "utf8");
  const persistedLines = persistedRaw.trim().split(/\r?\n/);
  assert.equal(persistedLines.length, 1);
  assert.equal(JSON.parse(persistedLines[0]!).agentId, "agent-r260-busy0");
  const recent = await h.store!.readRecent();
  assert.equal(recent.length, 1);
  assert.equal(recent[0]!.childExitCode, 0);
});

test("R260: 假 agy 非 0 退出（exit(1)）上报 childExitCode=1 与临终日志并清理 logPath", { timeout: 20_000 }, async (t) => {
  const h = await createBridgeHarness(t, {
    agentId: "agent-r260-exit1",
    exitMode: "exit-1-after-load",
    dyingLog: "E1231 12:00:02.000001 42 main.go:77] fatal crash code=1 reason=stream-broken\n",
  });
  h.send({ id: 1, method: "initialize" });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/load", params: { sessionId: "native-exit1" } });
  await h.waitFrame(2);

  await waitFor(() => h.bridge.exitCode !== null);
  assert.equal(h.bridge.exitCode, 1);
  await waitFor(() => h.diagnostics.length === 1);

  const ev = h.diagnostics[0]!;
  assert.equal(ev.agentId, "agent-r260-exit1");
  assert.equal(ev.exitCode, 1);
  assert.equal(ev.childExitCode, 1);
  assert.equal(ev.childExitSignal, null);
  assert.equal(ev.childSpawnError, null);
  assert.equal(ev.closing, false);
  assert.equal(ev.signalReceived, false);
  assert.ok(ev.logTailLines.some((l) => l.includes("fatal crash code=1 reason=stream-broken")));
  assert.deepEqual(await h.runtimeLogFiles(), [], "logPath must be cleaned up on non-zero exit");
});

test("R260: 子进程 spawn 失败上报脱敏后的 childSpawnError 且 exitCode=1", { timeout: 20_000 }, async (t) => {
  const missingBinary = join(homedir(), ".r260-nonexistent-dir", "missing-agy-user@corp.example.com.exe");
  const h = await createBridgeHarness(t, {
    agentId: "agent-r260-spawn-err",
    customExecutable: missingBinary,
  });

  await waitFor(() => h.bridge.exitCode !== null);
  assert.equal(h.bridge.exitCode, 1);
  await waitFor(() => h.diagnostics.length === 1);

  const ev = h.diagnostics[0]!;
  assert.equal(ev.agentId, "agent-r260-spawn-err");
  assert.equal(ev.exitCode, 1);
  assert.equal(ev.childExitCode, null);
  assert.equal(ev.childExitSignal, null);
  assert.equal(ev.closing, false);
  assert.ok(typeof ev.childSpawnError === "string" && ev.childSpawnError.length > 0, "childSpawnError must be populated");
  assert.match(ev.childSpawnError!, /ENOENT|spawn/i);
  assert.ok(!ev.childSpawnError!.includes("user@corp.example.com"), "email in spawn error must be redacted");
  assert.ok(!ev.childSpawnError!.includes(homedir()), "home dir in spawn error must be redacted");
  assert.deepEqual(await h.runtimeLogFiles(), [], "no orphan runtime log left after spawn error");
});

test("R260: SIGTERM 信号退出记录 signalReceived=true、receivedSignal=SIGTERM、closing=false、保留临终日志尾段且清理 logPath", { timeout: 20_000 }, async (t) => {
  const h = await createBridgeHarness(t, {
    agentId: "agent-r260-sigterm",
    exitMode: "busy-hold",
    dyingLog: "I1231 12:00:03.000001 42 worker.go:55] last line before sigterm teardown\n",
    enableSignalPreload: true,
  });
  await h.openSession("native-sigterm");
  const childPid = h.broker.snapshot().find((b) => b.agentId === "agent-r260-sigterm")?.childPid ?? null;
  assert.ok(childPid && childPid > 0);

  h.send({ id: 3, method: "session/prompt", params: { sessionId: "native-sigterm", prompt: [{ type: "text", text: "hold" }] } });
  await waitFor(() => h.broker.snapshot().some((b) => b.agentId === "agent-r260-sigterm" && b.busy));

  h.triggerSignal("SIGTERM");
  await waitFor(() => h.bridge.exitCode !== null);
  assert.equal(h.bridge.exitCode, 0, "signal exit preserves clean exit code 0");
  await waitFor(() => h.diagnostics.length === 1);

  const ev = h.diagnostics[0]!;
  assert.equal(ev.signalReceived, true);
  assert.equal(ev.receivedSignal, "SIGTERM");
  assert.equal(ev.closing, false, "signal must NOT be misrecorded as closing:true");
  assert.equal(ev.exitCode, 0);
  assert.equal(ev.wasBusy, true);
  assert.ok(ev.pendingParentRequests >= 1);
  assert.ok(ev.logTailLines.some((l) => l.includes("last line before sigterm teardown")), "dying log must be read before unlink");
  assert.deepEqual(await h.runtimeLogFiles(), [], "logPath must be deleted after reading tail");
  await waitFor(() => !pidExists(childPid), 5_000);
});

test("R260: SIGINT 信号退出记录 receivedSignal=SIGINT、closing=false 且读尾段后清理 logPath", { timeout: 20_000 }, async (t) => {
  const h = await createBridgeHarness(t, {
    agentId: "agent-r260-sigint",
    exitMode: "stay-alive",
    logAppend: "I1231 12:00:04.000001 42 worker.go:88] last line before sigint teardown\n",
    enableSignalPreload: true,
  });
  await h.openSession("native-sigint");
  const childPid = h.broker.snapshot().find((b) => b.agentId === "agent-r260-sigint")?.childPid ?? null;
  assert.ok(childPid && childPid > 0);

  h.triggerSignal("SIGINT");
  await waitFor(() => h.bridge.exitCode !== null);
  assert.equal(h.bridge.exitCode, 0);
  await waitFor(() => h.diagnostics.length === 1);

  const ev = h.diagnostics[0]!;
  assert.equal(ev.signalReceived, true);
  assert.equal(ev.receivedSignal, "SIGINT");
  assert.equal(ev.closing, false);
  assert.equal(ev.exitCode, 0);
  assert.ok(ev.logTailLines.some((l) => l.includes("last line before sigint teardown")));
  assert.deepEqual(await h.runtimeLogFiles(), [], "logPath must be cleaned up after SIGINT");
  await waitFor(() => !pidExists(childPid), 5_000);
});

test("R260: 正常 closeAll 关闭与空闲父进程 stdin EOF 关闭不误发 bridge-exit-diagnostic 且 closeAll 握手不变", { timeout: 20_000 }, async (t) => {
  // Part A: closeAll normal handshake + closing hold
  const hClose = await createBridgeHarness(t, {
    agentId: "agent-r260-closeall",
    exitMode: "stay-alive",
  });
  await hClose.openSession("native-closeall");
  const closedIds = await hClose.broker.closeAll(5_000);
  assert.deepEqual(closedIds, ["agent-r260-closeall"]);
  assert.equal(hClose.bridge.exitCode, null, "closing hold must remain unchanged until parent ends stdin");
  assert.deepEqual(await hClose.runtimeLogFiles(), []);
  hClose.bridge.stdin!.end();
  await waitFor(() => hClose.bridge.exitCode === 0);
  await sleep(120);
  assert.equal(hClose.diagnostics.length, 0, "normal closeAll must NOT emit bridge-exit-diagnostic");

  // Part B: idle parent stdin EOF
  const hIdle = await createBridgeHarness(t, {
    agentId: "agent-r260-idle-eof",
    exitMode: "stay-alive",
  });
  await hIdle.openSession("native-idle-eof");
  await waitFor(() => hIdle.broker.isQuiescent());
  hIdle.bridge.stdin!.end();
  await waitFor(() => hIdle.bridge.exitCode === 0);
  await sleep(120);
  assert.equal(hIdle.diagnostics.length, 0, "idle parent stdin EOF with exit 0 must NOT emit bridge-exit-diagnostic");
  assert.deepEqual(await hIdle.runtimeLogFiles(), []);
});

test("R260: 超大日志（>16 KiB）有界尾读丢弃截断首半行、限制 20 行与 3200 字符并标记 logTailTruncated=true", { timeout: 20_000 }, async (t) => {
  const scratchDir = await mkdtemp(join(tmpdir(), "r260-huge-log-"));
  t.after(() => rm(scratchDir, { recursive: true, force: true }));

  // Build a >28 KiB log with old prefix lines, a long boundary line that gets split at the 16 KiB window,
  // and 25 long tail lines (~230 chars each -> >3200 chars total) so byte, line, and total-char bounds all trigger.
  const parts: string[] = [];
  for (let i = 1; i <= 120; i++) {
    parts.push(`OLD_HEAD_LINE_${String(i).padStart(4, "0")} ${"A".repeat(160)}`);
  }
  parts.push(`BOUNDARY_CUT_PREFIX_${"B".repeat(200)}_BOUNDARY_CUT_SUFFIX`);
  for (let i = 1; i <= 25; i++) {
    parts.push(`TAIL_LINE_${String(i).padStart(2, "0")} ${"C".repeat(210)} END_${String(i).padStart(2, "0")}`);
  }
  const hugeLogFile = join(scratchDir, "huge.log");
  const fullContent = parts.join("\n") + "\n";
  assert.ok(Buffer.byteLength(fullContent, "utf8") > 24 * 1024, "test fixture must exceed 16 KiB");
  await writeFile(hugeLogFile, fullContent, "utf8");

  const h = await createBridgeHarness(t, {
    agentId: "agent-r260-huge",
    exitMode: "exit-1-after-load",
    logSourceFile: hugeLogFile,
  });
  h.send({ id: 1, method: "initialize" });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/load", params: { sessionId: "native-huge" } });
  await h.waitFrame(2);

  await waitFor(() => h.bridge.exitCode !== null);
  await waitFor(() => h.diagnostics.length === 1);

  const ev = h.diagnostics[0]!;
  assert.equal(ev.logTailTruncated, true);
  assert.ok(ev.logTailLines.length > 0 && ev.logTailLines.length <= 20, `expected 1..20 lines, got ${ev.logTailLines.length}`);
  const totalChars = ev.logTailLines.reduce((sum, l) => sum + l.length, 0);
  assert.ok(totalChars <= 3200, `total chars must be <= 3200, got ${totalChars}`);
  for (const line of ev.logTailLines) {
    assert.ok(line.length <= 240, `each line must be <= 240 chars, got ${line.length}`);
    assert.ok(!line.includes("OLD_HEAD_LINE_"), "old head outside 16 KiB window must not appear");
    assert.ok(!line.includes("BOUNDARY_CUT_"), "partial first line at 16 KiB boundary must be dropped");
  }
  assert.ok(ev.logTailLines.at(-1)!.includes("TAIL_LINE_25"), "newest dying line must be preserved");
  assert.deepEqual(await h.runtimeLogFiles(), []);
});

test("R260: 对抗脱敏测试——假 agy 日志含邮箱、sk-sp- 密钥、Bearer 令牌、Windows/POSIX 家目录路径、公网 IPv4 与 127.0.0.1，插件 warn 日志与 JSONL 零泄漏且保留 127.0.0.1", { timeout: 20_000 }, async (t) => {
  const realHomePath = join(homedir(), "r260-secret-dir", "credentials.json");
  const adversarialLog = [
    "E1231 12:00:05.000001 42 auth.go:10] login failed for alice.secret@corp.example.com using sk-sp-9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d",
    "E1231 12:00:05.000002 42 http.go:20] Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.superSecretPayload123456.signaturePart789",
    `E1231 12:00:05.000003 42 fs.go:30] failed reading ${realHomePath} and C:\\Users\\VictimWin\\Documents\\secret.txt and /home/victimlinux/.config/secret.json`,
    "E1231 12:00:05.000004 42 net.go:40] upstream 203.0.113.42:443 unreachable via local proxy 127.0.0.1:17870",
  ].join("\n") + "\n";

  const h = await createBridgeHarness(t, {
    agentId: "agent-r260-redact",
    exitMode: "exit-1-after-load",
    dyingLog: adversarialLog,
    withStore: true,
  });
  h.send({ id: 1, method: "initialize" });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/load", params: { sessionId: "native-redact" } });
  await h.waitFrame(2);

  await waitFor(() => h.bridge.exitCode !== null);
  await waitFor(() => h.diagnostics.length === 1);
  await h.flushPersists();

  const warnText = h.warnLines.join("\n");
  const persistedText = await readFile(join(h.dir, "bridge-exit-diagnostics.jsonl"), "utf8");

  const forbidden = [
    "alice.secret@corp.example.com",
    "alice.secret",
    "r260-user@example.test",
    "sk-sp-9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d",
    "9a8b7c6d5e4f3a2b",
    "superSecretPayload123456",
    "signaturePart789",
    "r260-secret-dir",
    "VictimWin",
    "victimlinux",
    "203.0.113.42",
  ];

  for (const [label, surface] of [["warn log", warnText], ["persisted JSONL", persistedText]] as const) {
    for (const secret of forbidden) {
      assert.equal(surface.includes(secret), false, `${label} must NOT leak ${secret}`);
    }
    assert.ok(surface.includes("127.0.0.1:17870"), `${label} must preserve loopback 127.0.0.1 for local proxy diagnostics`);
    assert.ok(surface.includes("[ip-redacted]"), `${label} must mask public IPv4`);
  }
});

test("R260: BridgeExitDiagnosticStore 串行写队列、20 条上限裁剪、原子落盘与并发写入安全性及服务端二次校验", { timeout: 20_000 }, async (t) => {
  const mod = await loadDiagnosticsModule();
  assert.equal(typeof mod.BridgeExitDiagnosticStore, "function");
  assert.equal(typeof mod.sanitizeBridgeExitDiagnostic, "function");

  // 1. Sanitizer validation & bounding
  assert.equal(mod.sanitizeBridgeExitDiagnostic!(null, "fallback-1"), null);
  assert.equal(mod.sanitizeBridgeExitDiagnostic!([], "fallback-1"), null);
  assert.equal(mod.sanitizeBridgeExitDiagnostic!("invalid", "fallback-1"), null);

  const sanitized = mod.sanitizeBridgeExitDiagnostic!({
    agentId: "bad agent id with spaces!",
    bridgePid: 4321,
    childPid: -99,
    childGen: 999_999,
    uptimeMs: -50,
    exitCode: 1,
    childExitCode: 0,
    childExitSignal: "not-a-signal!",
    childSpawnError: "spawn EACCES C:\\Users\\AliceWin\\bin\\agy for leak@example.com 198.51.100.7",
    signalReceived: true,
    receivedSignal: "SIGKILL",
    closing: "yes",
    parentEnded: 1,
    wasBusy: true,
    pendingParentRequests: -5,
    pendingChildRequests: Number.NaN,
    activeTools: 3,
    activeTerminals: 2,
    sessionCount: 1,
    logTailLines: Array.from({ length: 25 }, (_, idx) => `line-${idx + 1} leak@example.com 198.51.100.7 127.0.0.1`),
    logTailTruncated: false,
    at: -1,
  }, "fallback-agent");

  assert.ok(sanitized);
  assert.equal(sanitized!.agentId, "fallback-agent");
  assert.equal(sanitized!.bridgePid, 4321);
  assert.equal(sanitized!.childPid, null);
  assert.equal(sanitized!.childGen, 10_000);
  assert.equal(sanitized!.uptimeMs, 0);
  assert.equal(sanitized!.childExitSignal, null);
  assert.equal(sanitized!.receivedSignal, null);
  assert.equal(sanitized!.closing, false);
  assert.equal(sanitized!.parentEnded, false);
  assert.equal(sanitized!.wasBusy, true);
  assert.equal(sanitized!.pendingParentRequests, 0);
  assert.equal(sanitized!.pendingChildRequests, 0);
  assert.equal(sanitized!.logTailLines.length, 20);
  assert.equal(sanitized!.logTailTruncated, true);
  assert.ok(sanitized!.at > 0);
  assert.ok(!sanitized!.childSpawnError!.includes("AliceWin"));
  assert.ok(!sanitized!.childSpawnError!.includes("leak@example.com"));
  assert.ok(!sanitized!.childSpawnError!.includes("198.51.100.7"));
  for (const line of sanitized!.logTailLines) {
    assert.ok(!line.includes("leak@example.com"));
    assert.ok(!line.includes("198.51.100.7"));
    assert.ok(line.includes("127.0.0.1"));
  }

  // 2. Concurrent store writes: 30 parallel records -> strictly latest 20 kept, valid JSONL, no .tmp residue
  const dir = await mkdtemp(join(tmpdir(), "r260-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new mod.BridgeExitDiagnosticStore!(dir);
  assert.equal(store.filePath, join(dir, "bridge-exit-diagnostics.jsonl"));
  assert.deepEqual(await store.readRecent(), [], "missing file reads as empty array");

  const baseEvent = (seq: number): DiagnosticLike => ({
    agentId: `agent-${seq}`,
    bridgePid: 1000 + seq,
    childPid: 2000 + seq,
    childGen: 1,
    uptimeMs: seq * 100,
    exitCode: 0,
    childExitCode: 0,
    childExitSignal: null,
    childSpawnError: null,
    signalReceived: false,
    receivedSignal: null,
    closing: false,
    parentEnded: false,
    wasBusy: true,
    pendingParentRequests: 1,
    pendingChildRequests: 0,
    activeTools: 0,
    activeTerminals: 0,
    sessionCount: 1,
    logTailLines: [`seq-${seq} token=sk-sp-1234567890abcdef1234567890abcdef`],
    logTailTruncated: false,
    at: 1_700_000_000_000 + seq,
  });

  await Promise.all(Array.from({ length: 30 }, (_, i) => store.record(baseEvent(i + 1))));

  const raw = await readFile(store.filePath, "utf8");
  const lines = raw.trim().split(/\r?\n/);
  assert.equal(lines.length, 20, "JSONL file must cap at 20 entries");
  const parsed = lines.map((l) => JSON.parse(l) as DiagnosticLike);
  assert.deepEqual(
    parsed.map((e) => e.uptimeMs),
    Array.from({ length: 20 }, (_, i) => (i + 11) * 100),
    "concurrent writes must serialize and retain the latest 20 entries in order",
  );
  assert.equal(raw.includes("1234567890abcdef"), false, "store.record must defensively redact credentials");

  const allRecent = await store.readRecent();
  assert.equal(allRecent.length, 20);
  const top5 = await store.readRecent(5);
  assert.equal(top5.length, 5);
  assert.deepEqual(top5.map((e) => e.agentId), ["agent-26", "agent-27", "agent-28", "agent-29", "agent-30"]);

  const dirFiles = await readdir(dir);
  assert.deepEqual(dirFiles.filter((f) => f.endsWith(".tmp")), [], "atomic write must leave zero .tmp files");
});

test("R260 wiring: index.server.ts 实例化 BridgeExitDiagnosticStore 并在 onBridgeExitDiagnostic 中输出 warn 日志与异步落盘", async () => {
  const indexSource = await readFile(join(repoRoot, "index.server.ts"), "utf8");
  assert.match(indexSource, /import\s*\{[^}]*\bBridgeExitDiagnosticStore\b[^}]*\}\s*from\s*"\.\/server\/bridge-exit-diagnostics\.ts"/);
  assert.match(indexSource, /new\s+BridgeExitDiagnosticStore\(\s*dataDir\s*\)/);
  assert.match(indexSource, /onBridgeExitDiagnostic\s*:\s*\(\s*event\s*\)\s*=>/);
  assert.match(indexSource, /emitPluginLog\(\s*"warn"\s*,\s*"\[antigravity-accounts\] bridge-exit-diagnostic "\s*\+\s*JSON\.stringify\(event\)\s*\)/);
  assert.match(indexSource, /void\s+bridgeExitDiagnostics\.record\(event\)\.catch\(\(error\)\s*=>\s*logAsyncFailure\(/);
});

test("R260 R2 M1: 桥接层 sanitizeLogText 在 240/180 字符截断边界前完成公网 IPv4 脱敏（保留 127.0.0.1），截断落在 IPv4 中间零片段泄漏", { timeout: 20_000 }, async (t) => {
  // 1. Direct bridge sanitizeExitDiagnosticText verification across both 240-char and 180-char truncation boundaries.
  const shared = await import(pathToFileURL(join(repoRoot, "runtime", "private-text-redaction.mjs")).href) as {
    redactPrivateText: (text: string, options: Record<string, unknown>) => string;
  };
  const bridgeSource = await readFile(join(repoRoot, "runtime", "agy-bridge.mjs"), "utf8");
  const start = bridgeSource.indexOf("function sanitizeExitDiagnosticText(");
  assert.ok(start >= 0, "sanitizeExitDiagnosticText must be defined in runtime/agy-bridge.mjs");
  const bridgeFn = bridgeSource.slice(start, bridgeSource.indexOf("\n}", start) + 2);
  const sandbox: {
    homedir: () => string;
    process: { platform: string };
    redactPrivateText: typeof shared.redactPrivateText;
    result?: { sanitizeExitDiagnosticText: (text: string, cap?: number) => string };
  } = {
    homedir,
    process: { platform: process.platform },
    redactPrivateText: shared.redactPrivateText,
    result: undefined,
  };
  runInNewContext(`${bridgeFn}\nresult = { sanitizeExitDiagnosticText };`, sandbox);
  const bridgeSanitize = sandbox.result!.sanitizeExitDiagnosticText;

  for (const cap of [240, 180]) {
    const padUnit = "log ";
    const head = "via 127.0.0.1:17870 ";
    const targetPrefixLen = cap - 6; // forces 203.0.113.199 to straddle the exact cap boundary with leading space
    const rawFiller = padUnit.repeat(Math.ceil((targetPrefixLen - head.length) / padUnit.length)).slice(0, targetPrefixLen - head.length - 1);
    const raw = `${head}${rawFiller} 203.0.113.199:443 refused`;
    const out = bridgeSanitize(raw, cap);
    assert.ok(out.length <= cap, `cap=${cap} output must stay within limit, got ${out.length}`);
    assert.ok(out.includes("127.0.0.1:17870"), `cap=${cap} loopback 127.0.0.1 must be preserved`);
    assert.ok(!out.includes("203.0"), `cap=${cap} truncated public IPv4 prefix must NOT leak: ${out}`);
    assert.ok(!out.includes("113.199"), `cap=${cap} truncated public IPv4 suffix must NOT leak: ${out}`);
  }

  // 2. End-to-end real bridge process: dying log line puts public IPv4 right across the 240-char cutoff.
  const e2eHead = "E1231 12:00:08 via 127.0.0.1:17870 ";
  const e2eFiller = "msg ".repeat(60).slice(0, 233 - e2eHead.length);
  const boundaryLine = `${e2eHead}${e2eFiller} 198.51.100.244:443 timeout\n`;
  const h = await createBridgeHarness(t, {
    agentId: "agent-r260-m1",
    exitMode: "exit-1-after-load",
    dyingLog: boundaryLine,
    withStore: true,
  });
  h.send({ id: 1, method: "initialize" });
  await h.waitFrame(1);
  h.send({ id: 2, method: "session/load", params: { sessionId: "native-m1" } });
  await h.waitFrame(2);

  await waitFor(() => h.bridge.exitCode !== null);
  await waitFor(() => h.diagnostics.length === 1);
  await h.flushPersists();

  const ev = h.diagnostics[0]!;
  const combined = `${h.warnLines.join("\n")}\n${await readFile(join(h.dir, "bridge-exit-diagnostics.jsonl"), "utf8")}`;
  assert.ok(ev.logTailLines.some((l) => l.includes("127.0.0.1:17870")), "loopback 127.0.0.1 must survive");
  assert.equal(combined.includes("198.51"), false, `public IPv4 prefix must NOT leak across 240-char cut: ${combined}`);
  assert.equal(combined.includes("100.244"), false, `public IPv4 suffix must NOT leak across 240-char cut: ${combined}`);
});

test("R260 R2 M2: open-retry 耗尽后末次子进程 exit(42) 完整保留 childExitCode=42 与临终日志且清理无残留", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "r260-m2-openretry-"));
  const attemptFile = join(dir, "attempt.txt");
  const fakeRetryChild = join(dir, "fake-open-retry-exit42.mjs");
  await writeFile(
    fakeRetryChild,
    `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const attemptFile = process.env.R260_ATTEMPT_FILE;
let attempt = 0;
try { attempt = Number(readFileSync(attemptFile, 'utf8')) || 0; } catch {}
attempt += 1;
writeFileSync(attemptFile, String(attempt), 'utf8');

const logIndex = process.argv.indexOf('--log-file');
const logFile = logIndex >= 0 ? process.argv[logIndex + 1] : null;
if (logFile) {
  writeFileSync(
    logFile,
    'I1231 12:00:00.000001 42 server_oauth.go:226] OAuth: authenticated successfully as retry@example.test\\n',
    'utf8',
  );
  if (attempt === 1) {
    appendFileSync(logFile, 'W1231 12:00:01.000001 42 models.go:10] failed to get model config: TLS handshake timeout\\n', 'utf8');
  } else {
    appendFileSync(logFile, 'E1231 12:00:02.000001 42 retry.go:77] final retry attempt crashed with exit42 before open\\n', 'utf8');
  }
}

const output = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    if (attempt >= 2) {
      setTimeout(() => process.exit(42), 40);
      return;
    }
    output({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/new') {
    output({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'native-m2',
        configOptions: [{ id: 'mode', name: 'Mode', type: 'select', category: 'mode', options: [{ value: 'default', name: 'Default' }] }],
      },
    });
  }
});
`,
    "utf8",
  );

  const diagnostics: DiagnosticLike[] = [];
  const broker = new RuntimeBroker(dir, {
    onBridgeExitDiagnostic: (ev) => diagnostics.push(ev),
  });
  await broker.start();
  broker.setGate(false);

  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeRetryChild, "acp"], {
    env: {
      ...process.env,
      AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-r260-m2",
      R260_ATTEMPT_FILE: attemptFile,
      AGY_OPEN_RETRY_MAX: "1",
      AGY_OPEN_RETRY_BACKOFF_MS: "10",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const frames: Array<Record<string, unknown>> = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => { try { frames.push(JSON.parse(line)); } catch { /* ignore */ } });
  const send = (msg: Record<string, unknown>) => bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: number | string) => {
    await waitFor(() => frames.some((f) => f.id === id));
    return frames.find((f) => f.id === id)!;
  };

  t.after(async () => {
    rl.close();
    if (bridge.exitCode === null) bridge.kill();
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  send({ id: 1, method: "initialize", params: {} });
  await waitFrame(1);
  await waitFor(() => broker.snapshot().some((b) => b.agentId === "agent-r260-m2"));

  send({ id: 2, method: "session/new", params: {} });
  const openRes = await waitFrame(2);
  assert.equal((openRes.error as { code?: number })?.code, -32000, "exhausted open-retry must settle outer open with -32000");

  await waitFor(() => bridge.exitCode !== null);
  assert.equal(bridge.exitCode, 1);
  await waitFor(() => diagnostics.length === 1);

  const ev = diagnostics[0]!;
  assert.equal(ev.agentId, "agent-r260-m2");
  assert.equal(ev.childExitCode, 42, "final child exit code 42 must be preserved through handleOpenRetryChildExit");
  assert.equal(ev.childExitSignal, null);
  assert.equal(ev.childSpawnError, null);
  assert.equal(ev.wasBusy, true, "snapshot must be captured before outer open request is cleared");
  assert.ok(ev.pendingParentRequests >= 1);
  assert.ok(
    ev.logTailLines.some((l) => l.includes("final retry attempt crashed with exit42 before open")),
    `dying log from final retry attempt must survive until runAcp tail read, got: ${JSON.stringify(ev.logTailLines)}`,
  );

  const remainingLogs = (await readdir(join(dir, "agy-runtime-logs")).catch(() => [])).filter((n) => n.endsWith(".log"));
  assert.deepEqual(remainingLogs, [], "all runtime logs including final retry attempt must be cleaned up with zero residue");
});

test("R260 R2 S1: RuntimeBroker 已鉴权连接禁止 msg.agentId 伪造覆盖 existing.agentId，未绑定时才回退 msg.agentId", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "r260-s1-spoof-"));
  const diagnostics: DiagnosticLike[] = [];
  const broker = new RuntimeBroker(dir, {
    onBridgeExitDiagnostic: (ev) => diagnostics.push(ev),
  });
  await broker.start();
  t.after(async () => {
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  const sendOverSocket = async (helloAgentId: string | null, diagAgentId: string) => {
    await new Promise<void>((resolve, reject) => {
      const sock = createConnection(broker.address);
      sock.on("error", reject);
      sock.once("connect", () => {
        sock.resume();
        sock.write(`${JSON.stringify({
          type: "hello",
          token: broker.token,
          agentId: helloAgentId,
          bridgePid: process.pid,
          childPid: null,
          email: null,
          busy: false,
          ready: false,
          starting: false,
          sessionIds: [],
        })}\n`);
        sock.write(`${JSON.stringify({
          type: "bridge-exit-diagnostic",
          agentId: diagAgentId,
          bridgePid: 999999,
          childPid: 12345,
          childGen: 1,
          uptimeMs: 100,
          exitCode: 1,
          childExitCode: 1,
          childExitSignal: null,
          childSpawnError: null,
          signalReceived: false,
          receivedSignal: null,
          closing: false,
          parentEnded: false,
          wasBusy: true,
          pendingParentRequests: 1,
          pendingChildRequests: 0,
          activeTools: 0,
          activeTerminals: 0,
          sessionCount: 1,
          logTailLines: ["sample"],
          logTailTruncated: false,
          at: Date.now(),
        })}\n`);
        sock.end(() => resolve());
      });
    });
  };

  // Case 1: authenticated connection bound to agent-legit cannot be spoofed to agent-spoofed.
  await sendOverSocket("agent-legit", "agent-spoofed");
  await waitFor(() => diagnostics.length === 1);
  assert.equal(diagnostics[0]!.agentId, "agent-legit", "existing authenticated agentId must take precedence over msg.agentId");
  assert.equal(diagnostics[0]!.bridgePid, process.pid, "existing authenticated bridgePid must take precedence");

  // Case 2: authenticated connection with null agentId may fall back to validated msg.agentId.
  await sendOverSocket(null, "agent-fallback-ok");
  await waitFor(() => diagnostics.length === 2);
  assert.equal(diagnostics[1]!.agentId, "agent-fallback-ok", "unbound connection falls back to validated msg.agentId");
});

test("R260 R2 O1/S2: 桥接层与服务端脱敏前清理不可打印控制字符，且 ensureControlSocketForExit 持续监听 error 并 resume", { timeout: 20_000 }, async (t) => {
  const mod = await loadDiagnosticsModule();
  const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

  // 1. Server-side sanitizer strips control characters from both childSpawnError and logTailLines.
  const sanitized = mod.sanitizeBridgeExitDiagnostic!({
    agentId: "agent-ctrl",
    bridgePid: 1234,
    childPid: 5678,
    childGen: 1,
    uptimeMs: 50,
    exitCode: 1,
    childExitCode: 1,
    childExitSignal: null,
    childSpawnError: "spawn\x00failed\x07\x1b[31mred\x1b[0m\x7f",
    signalReceived: false,
    receivedSignal: null,
    closing: false,
    parentEnded: false,
    wasBusy: false,
    pendingParentRequests: 0,
    pendingChildRequests: 0,
    activeTools: 0,
    activeTerminals: 0,
    sessionCount: 0,
    logTailLines: ["E1231 \x00NUL\x07BEL\x1b[31mANSI\x1fUS\x7fDEL clean-tail"],
    logTailTruncated: false,
    at: Date.now(),
  });
  assert.ok(sanitized);
  assert.equal(CONTROL_RE.test(sanitized!.childSpawnError ?? ""), false, `server childSpawnError leaked control chars: ${JSON.stringify(sanitized!.childSpawnError)}`);
  assert.equal(CONTROL_RE.test(sanitized!.logTailLines.join("\n")), false, `server logTailLines leaked control chars: ${JSON.stringify(sanitized!.logTailLines)}`);
  assert.ok(sanitized!.logTailLines[0]!.includes("clean-tail"));

  // 2. Bridge-side sanitizeExitDiagnosticText also strips control characters before redaction/capping.
  const shared = await import(pathToFileURL(join(repoRoot, "runtime", "private-text-redaction.mjs")).href) as {
    redactPrivateText: (text: string, options: Record<string, unknown>) => string;
  };
  const bridgeSource = await readFile(join(repoRoot, "runtime", "agy-bridge.mjs"), "utf8");
  const start = bridgeSource.indexOf("function sanitizeExitDiagnosticText(");
  assert.ok(start >= 0, "sanitizeExitDiagnosticText must be defined in runtime/agy-bridge.mjs");
  const bridgeFn = bridgeSource.slice(start, bridgeSource.indexOf("\n}", start) + 2);
  const sandbox: {
    homedir: () => string;
    process: { platform: string };
    redactPrivateText: typeof shared.redactPrivateText;
    result?: { sanitizeExitDiagnosticText: (text: string, cap?: number) => string };
  } = {
    homedir,
    process: { platform: process.platform },
    redactPrivateText: shared.redactPrivateText,
    result: undefined,
  };
  runInNewContext(`${bridgeFn}\nresult = { sanitizeExitDiagnosticText };`, sandbox);
  const bridgeClean = sandbox.result!.sanitizeExitDiagnosticText("line\x00with\x07ansi\x1b[31m\x1f\x7fend", 240);
  assert.equal(CONTROL_RE.test(bridgeClean), false, `bridge sanitizeExitDiagnosticText leaked control chars: ${JSON.stringify(bridgeClean)}`);
  assert.ok(bridgeClean.includes("line") && bridgeClean.includes("end"));

  // 3. S2 structural contract on ensureControlSocketForExit: persistent error listener + conn.resume().
  const ensureStart = bridgeSource.indexOf("async function ensureControlSocketForExit(");
  assert.ok(ensureStart >= 0);
  const ensureBody = bridgeSource.slice(ensureStart, bridgeSource.indexOf("const parentReader =", ensureStart));
  assert.match(ensureBody, /conn\.on\('error',/, "ensureControlSocketForExit must register persistent conn.on('error', ...)");
  assert.doesNotMatch(ensureBody, /conn\.once\('error',/, "ensureControlSocketForExit must not use one-shot conn.once('error', ...)");
  assert.match(ensureBody, /conn\.resume\(\)/, "ensureControlSocketForExit must call conn.resume() after connect");
});
