// 派单 207-C / AG-02：PaseoLocalClient.dispose() 最坏时序 + 真实 0.22.4 SDK 脱敏/节流 logger 注入。
// 全部走真实 @getpaseo/client 0.22.4 createLeanHostClient + 真实 TCP/WS 守护进程替身（非 mock SDK）。
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { createSanitizedSdkLogger } from "../server/local-daemon-connection.ts";
import { PaseoLocalClient } from "../server/paseo-client.ts";

function delay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  return { promise, cancel: () => { if (timer !== undefined) clearTimeout(timer); } };
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

async function freeLoopbackPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface RawDaemon {
  port: number;
  connections: () => number;
  sendRaw: (obj: unknown) => void;
  dropClients: () => void;
  close: () => Promise<void>;
}

/** Real localhost WebSocket daemon that completes the lean SDK hello with server_info. */
async function startRawDaemon(port: number): Promise<RawDaemon> {
  const httpServer: Server = createHttpServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ server: httpServer });
  let connections = 0;
  wss.on("connection", (socket: WebSocket) => {
    connections += 1;
    socket.on("message", (data: unknown) => {
      const text = typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8");
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(text) as Record<string, unknown>; } catch { return; }
      if (msg.type !== "hello") return;
      socket.send(JSON.stringify({
        type: "session",
        message: {
          type: "status",
          payload: { status: "server_info", serverId: "ag-207c-daemon", version: "0.22.4-test", protocolVersion: 1, features: {} },
        },
      }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, "127.0.0.1", () => resolve());
  });
  const bound = httpServer.address();
  assert.ok(bound && typeof bound === "object");
  return {
    port: bound.port,
    connections: () => connections,
    sendRaw: (obj: unknown) => {
      const frame = typeof obj === "string" ? obj : JSON.stringify(obj);
      for (const client of wss.clients) client.send(frame);
    },
    dropClients: () => { for (const client of wss.clients) client.terminate(); },
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

test("AG-207C/AG-02: real SDK reconnect backoff dispose settles in milliseconds with zero residual timers", { timeout: 25_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ag-207c-sdk-home-"));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  const port = await freeLoopbackPort();
  // Nothing listens on this loopback port: the real SDK initial dial fails and arms its reconnect timer.
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ listen: `127.0.0.1:${port}` }), "utf8");
  const client = new PaseoLocalClient({ env: { PASEO_HOME: home } });
  const baselineTimers = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const pending = client.connect();
  pending.catch(() => undefined);
  // Give the real SDK time to fail the first dial and enter reconnect backoff (baseDelayMs 500).
  await new Promise((resolve) => setTimeout(resolve, 750));
  const duringTimers = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  assert.ok(duringTimers > baselineTimers, `real SDK reconnect backoff must have an armed timer (baseline ${baselineTimers}, during ${duringTimers})`);

  const budget = delay(1_500);
  const started = performance.now();
  let timedOut = false;
  try {
    await Promise.race([
      client.dispose().then(() => undefined),
      budget.promise.then(() => { timedOut = true; }),
    ]);
  } finally {
    budget.cancel();
  }
  const elapsedMs = performance.now() - started;

  // Red-baseline cleanup only: old dispose() awaited #connecting forever. Bring up a real daemon on
  // the same port so the old in-flight connect can finally resolve, then let it close.
  let recoveryDaemon: RawDaemon | null = null;
  if (timedOut) {
    recoveryDaemon = await startRawDaemon(port);
    await Promise.race([pending.then(() => undefined, () => undefined), delay(8_000).promise]);
    await Promise.race([client.dispose(), delay(2_000).promise]);
  }
  t.after(async () => {
    if (recoveryDaemon) await recoveryDaemon.close();
  });

  assert.equal(timedOut, false, `dispose() must settle during SDK reconnect backoff, not deadlock (waited ${Math.round(elapsedMs)}ms)`);
  assert.ok(elapsedMs < 500, `dispose() must settle in milliseconds during reconnect backoff, took ${Math.round(elapsedMs)}ms`);
  await pending.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const afterTimers = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  assert.ok(afterTimers <= baselineTimers, `no residual SDK reconnect timer after dispose (baseline ${baselineTimers}, after ${afterTimers})`);
  assert.equal(recoveryDaemon?.connections() ?? 0, 0, "no late reconnect may dial after dispose");
  await assert.rejects(() => client.connect(), /已释放/);
});

test("AG-207C/AG-02: real SDK diagnostics pass through the injected sanitized throttled logger and reset on recovery", { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ag-207c-sdk-logger-"));
  t.after(async () => { await rm(home, { recursive: true, force: true }); });
  const daemon = await startRawDaemon(0);
  t.after(async () => { await daemon.close(); });
  await writeFile(join(home, "paseo.pid"), JSON.stringify({ listen: `127.0.0.1:${daemon.port}` }), "utf8");

  let clock = 1_000_000;
  const lines: Array<{ line: string; level: string }> = [];
  const sdkLogger = createSanitizedSdkLogger({
    sink: (line, level) => { lines.push({ line, level }); },
    now: () => clock,
    everyN: 10,
    heartbeatMs: 10 * 60_000,
    minLevel: "warn",
  });
  // Pre-seed a suppressed counter: a successful real connect must reset() the shared logger.
  sdkLogger.warn({ marker: "preseed" }, "pre-connect stale diagnostic");
  sdkLogger.warn({ marker: "preseed" }, "pre-connect stale diagnostic");
  assert.equal(sdkLogger.stats().emitted, 1);
  assert.equal(sdkLogger.stats().suppressed, 1);
  assert.equal(sdkLogger.stats().trackedKeys, 1);

  const rawConsoleWarn = console.warn;
  const rawConsoleError = console.error;
  const defaultSdkOutput: string[] = [];
  console.warn = (...args: unknown[]) => { defaultSdkOutput.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { defaultSdkOutput.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = rawConsoleWarn; console.error = rawConsoleError; });

  const client = new PaseoLocalClient({ env: { PASEO_HOME: home }, sdkLogger });
  t.after(async () => { await client.dispose().catch(() => undefined); });
  await client.connect();
  assert.equal(daemon.connections(), 1);
  assert.equal(sdkLogger.stats().trackedKeys, 0, "successful connect resets the throttled key table");

  // Real SDK validation failure: the raw unknown envelope type carries fake sensitive markers.
  // Default consoleLogger would print msgType/error raw; the injected sanitized logger must not.
  const rawMarker = `leak-owner@example.test Bearer ya29.AG207C_SECRET_MARKER`;
  const malformed = { type: rawMarker, message: "invalid" };
  for (let i = 0; i < 12; i++) daemon.sendRaw(malformed);
  const throttled = await waitFor(() => sdkLogger.stats().emitted >= 2 && sdkLogger.stats().suppressed >= 10, 4_000);
  assert.ok(throttled, `real SDK diagnostics must flow through the injected logger (stats=${JSON.stringify(sdkLogger.stats())}, lines=${lines.length}, default=${defaultSdkOutput.length})`);
  assert.equal(defaultSdkOutput.length, 0, "SDK diagnostics must not fall back to raw console.warn/error");
  const sdkLines = lines.slice(1); // drop pre-seed line
  assert.equal(sdkLines.length, 2, "first line + every 10th occurrence only");
  assert.equal(sdkLines[0]!.level, "warn");
  assert.equal(sdkLines[1]!.level, "warn");
  for (const entry of sdkLines) {
    assert.ok(!entry.line.includes("leak-owner@example.test"), `raw email leaked: ${entry.line}`);
    assert.ok(!entry.line.includes("AG207C_SECRET_MARKER"), `raw bearer token leaked: ${entry.line}`);
    assert.ok(!entry.line.includes("ya29."), `raw token prefix leaked: ${entry.line}`);
    assert.ok(entry.line.length <= 800, "line stays bounded");
  }
  assert.match(sdkLines[1]!.line, /\[throttled: 8 suppressed, total 10\]/, "the 10th occurrence carries suppressed/total counters");

  // Real recovery: drop the live socket; the SDK reconnects to the still-listening daemon and the
  // connection-status listener resets the logger counters so the next failure logs immediately again.
  daemon.dropClients();
  const reconnected = await waitFor(() => daemon.connections() >= 2 && sdkLogger.stats().trackedKeys === 0, 8_000);
  assert.ok(reconnected, `recovery reconnect must reset the logger counters (connections=${daemon.connections()}, stats=${JSON.stringify(sdkLogger.stats())})`);
  const before = lines.length;
  daemon.sendRaw(malformed);
  const reEmitted = await waitFor(() => lines.length > before, 3_000);
  assert.ok(reEmitted, "after recovery the first occurrence must emit immediately again");
  assert.equal(lines.length, before + 1);
  assert.doesNotMatch(lines.at(-1)!.line, /throttled:/, "post-reset first line is not marked as throttled");
  assert.ok(!lines.at(-1)!.line.includes("leak-owner@example.test"));
  assert.equal(defaultSdkOutput.length, 0);
});
