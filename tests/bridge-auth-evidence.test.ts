import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RuntimeBroker } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const fakeChildScript = join(testDir, "runtime-fake-acp.mjs");

async function waitFor(predicate: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(30);
  }
}

function spawnBridge(bridgeScript: string, dir: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames: Array<Record<string, unknown>> = [];
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => { stderr += chunk; });
  const rl = createInterface({ input: child.stdout! });
  rl.on("line", (line: string) => { frames.push(JSON.parse(line)); });
  const send = (msg: Record<string, unknown>) => child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: string | number) => {
    await waitFor(() => frames.some((f) => f.id === id));
    return frames.find((f) => f.id === id)!;
  };
  return { child, frames, rl, send, waitFrame, stderr: () => stderr };
}

test("v0.7.13: bridge reports runtime-auth-failed from 'Silent sign-in failed' and the broker retains it after exit", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-auth-fail-"));
  const broker = new RuntimeBroker(dir);
  await broker.start();
  t.after(async () => {
    await broker.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const bridgeScript = await ensureStableBridgeFile(dir);
  const b = spawnBridge(bridgeScript, dir, {
    ...process.env,
    AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-auth-fail",
    TEST_RUNTIME_AUTH_FAILURE: "silent-signin",
  });
  try {
    b.send({ id: 1, method: "initialize" });
    await b.waitFrame(1);
    b.send({ id: 2, method: "session/load", params: { sessionId: "native-fail" } });
    const loadRes = await b.waitFrame(2);
    assert.ok(loadRes.error, "session/load must fail with the runtime auth error");
    assert.match(String((loadRes.error as { message?: unknown }).message), /Authentication required/);

    await waitFor(() => broker.authEvidence("agent-auth-fail")?.state === "runtime-auth-failed");
    const snap = broker.snapshot().find((s) => s.agentId === "agent-auth-fail");
    assert.equal(snap?.auth?.state, "runtime-auth-failed");
    assert.equal(snap?.email, null);
    assert.equal(snap?.ready, false);
    // Freshness filter: evidence older than a later verification start is not returned.
    assert.equal(broker.authEvidence("agent-auth-fail", Date.now() + 60_000), undefined);

    // The bridge deletes its log on exit; the broker must retain the last evidence so
    // the switch engine can still attribute the failure after the provider is gone.
    await broker.closeAll(5_000);
    b.child.stdin!.end();
    await waitFor(() => b.child.exitCode !== null);
    const retained = broker.authEvidence("agent-auth-fail");
    assert.equal(retained?.state, "runtime-auth-failed");
    assert.ok(typeof retained?.at === "number" && retained.at > 0);
  } finally {
    b.rl.close();
    if (b.child.exitCode === null) b.child.kill();
  }
});

test("v0.7.13: bridge reports authenticated evidence with the signed-in email", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-auth-ok-"));
  const broker = new RuntimeBroker(dir);
  await broker.start();
  t.after(async () => {
    await broker.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const bridgeScript = await ensureStableBridgeFile(dir);
  const b = spawnBridge(bridgeScript, dir, {
    ...process.env,
    AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-auth-ok",
    TEST_RUNTIME_EMAIL: "ok@example.test",
  });
  try {
    b.send({ id: 1, method: "initialize" });
    await b.waitFrame(1);
    b.send({ id: 2, method: "session/load", params: { sessionId: "native-ok" } });
    await b.waitFrame(2);
    await waitFor(() => broker.snapshot().some((s) => s.agentId === "agent-auth-ok" && s.ready && s.email === "ok@example.test"));
    const evidence = broker.authEvidence("agent-auth-ok");
    assert.equal(evidence?.state, "authenticated");
    assert.equal(evidence?.email, "ok@example.test");
    await broker.closeAll(5_000);
    b.child.stdin!.end();
    await waitFor(() => b.child.exitCode === 0);
  } finally {
    b.rl.close();
    if (b.child.exitCode === null) b.child.kill();
  }
});

test("v0.7.13: bridge reports account-auth-error from structured account markers (invalid_grant)", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-auth-account-"));
  const broker = new RuntimeBroker(dir);
  await broker.start();
  t.after(async () => {
    await broker.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const bridgeScript = await ensureStableBridgeFile(dir);
  const b = spawnBridge(bridgeScript, dir, {
    ...process.env,
    AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-auth-account",
    TEST_RUNTIME_AUTH_FAILURE: "account-error",
  });
  try {
    b.send({ id: 1, method: "initialize" });
    await b.waitFrame(1);
    b.send({ id: 2, method: "session/load", params: { sessionId: "native-account" } });
    await b.waitFrame(2);
    await waitFor(() => broker.authEvidence("agent-auth-account")?.state === "account-auth-error");
    const snap = broker.snapshot().find((s) => s.agentId === "agent-auth-account");
    assert.equal(snap?.auth?.state, "account-auth-error");
    assert.equal(snap?.email, null);
    await broker.closeAll(5_000);
    b.child.stdin!.end();
    await waitFor(() => b.child.exitCode !== null);
  } finally {
    b.rl.close();
    if (b.child.exitCode === null) b.child.kill();
  }
});
