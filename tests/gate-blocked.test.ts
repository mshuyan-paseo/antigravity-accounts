import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ackBlockedPromptSpool, blockedPromptSpoolDir, readBlockedPromptSpool } from "../server/blocked-prompts.ts";
import type { AgentDetail, TimelineEntry } from "../server/paseo-client.ts";
import type { NormalizedAccountQuota } from "../server/quota-store.ts";
import { RuntimeBroker, type BlockedPromptEvent } from "../server/runtime-broker.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";
import { StateStore } from "../server/state.ts";
import { SwitchEngine, type TransactionDeps } from "../server/transaction.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const fakeChildScript = join(testDir, "runtime-fake-acp.mjs");

async function waitFor(predicate: () => boolean, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await sleep(30);
  }
}

test("v0.7.3 scenario 2 (process-level): gate-rejected prompts/steers spool durably in order, survive plugin restart and the closing hold, and redeliver exactly once after settlement", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gate-blocked-e2e-"));
  const blockedEvents: BlockedPromptEvent[] = [];
  let broker1: RuntimeBroker | null = new RuntimeBroker(dir, {
    onBlockedPrompt: (ev) => blockedEvents.push(ev),
  });
  await broker1.start();

  const bridgeScript = await ensureStableBridgeFile(dir);
  const bridge = spawn(process.execPath, [bridgeScript, dir, process.execPath, fakeChildScript, "acp"], {
    env: { ...process.env, AGY_ACCOUNT_MANAGER_AGENT_ID: "agent-1", TEST_RUNTIME_EMAIL: "first@example.test" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const frames: Array<Record<string, unknown>> = [];
  const rl = createInterface({ input: bridge.stdout! });
  rl.on("line", (line) => { frames.push(JSON.parse(line)); });
  const send = (msg: Record<string, unknown>) => bridge.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const waitFrame = async (id: string | number) => {
    await waitFor(() => frames.some((f) => f.id === id));
    return frames.find((f) => f.id === id)!;
  };
  const spoolFiles = async () => (await readdir(blockedPromptSpoolDir(dir)).catch(() => [])).filter((n) => n.endsWith(".json")).sort();

  try {
    send({ id: 1, method: "initialize" });
    await waitFrame(1);
    send({ id: 2, method: "session/load", params: { sessionId: "native-1" } });
    await waitFrame(2);
    await waitFor(() => broker1!.snapshot().some((b) => b.agentId === "agent-1" && b.ready && b.email === "first@example.test"));

    // 1. Gate closed: two prompts and one steer are rejected AND durably registered in order.
    broker1.setGate(true);
    await sleep(80);
    send({ id: 3, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "通知一：子会话 A 完成。" }] } });
    send({ id: 4, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "通知二：子会话 B 完成。" }] } });
    send({ id: 5, method: "session/steer", params: { sessionId: "native-1", prompt: [{ type: "text", text: "通知三（steer）。" }] } });
    for (const id of [3, 4, 5]) {
      const res = await waitFrame(id);
      assert.equal((res.error as { code?: number })?.code, -32000);
    }
    let files = await spoolFiles();
    assert.equal(files.length, 3, "every rejected prompt/steer is spooled at the rejection site");
    const records = await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(blockedPromptSpoolDir(dir), f), "utf8"))));
    assert.deepEqual(records.map((r) => r.text), ["通知一：子会话 A 完成。", "通知二：子会话 B 完成。", "通知三（steer）。"]);
    assert.deepEqual(records.map((r) => r.method), ["session/prompt", "session/prompt", "session/steer"]);
    assert.ok(records.every((r) => r.agentId === "agent-1" && r.sessionId === "native-1" && r.version === 1));
    assert.ok(records[0].seq < records[1].seq && records[1].seq < records[2].seq, "per-bridge ordering counter");
    assert.ok(blockedEvents.length >= 3, "best-effort control notification while the socket is alive");

    // 2. closeAll: the bridge ends its control socket but keeps rejecting on the ACP stdio.
    //    The late prompt MUST still be registered — the file is the authority, not the socket.
    await broker1.closeAll(5_000);
    assert.equal(bridge.exitCode, null, "bridge holds the ACP stdio open during the handover");
    send({ id: 7, method: "session/prompt", params: { sessionId: "native-1", prompt: [{ type: "text", text: "通知四：closing 保持期拒绝。" }] } });
    assert.equal(((await waitFrame(7)).error as { code?: number })?.code, -32000);
    // Non-prompt protocol operations rejected during closing are NOT user messages: not spooled.
    send({ id: 8, method: "session/new", params: {} });
    assert.equal(((await waitFrame(8)).error as { code?: number })?.code, -32000);
    files = await spoolFiles();
    assert.equal(files.length, 4, "closing-hold prompt registered; session/new not registered");

    // 3. Plugin restart: spool files survive broker disposal untouched.
    await broker1.dispose();
    broker1 = null;
    const broker2 = new RuntimeBroker(dir);
    await broker2.start();
    try {
      assert.equal((await spoolFiles()).length, 4);

      // 4. Ingestion into the unified ledger + ordered exactly-once redelivery after settlement.
      const state = new StateStore(dir);
      const entries: TimelineEntry[] = [];
      const agent: AgentDetail = {
        id: "agent-1", provider: "antigravity", status: "idle", model: "gemini-4-neon",
        archivedAt: null, lastUserMessageAt: null, activeTurn: null, pendingPermissions: [],
      };
      const sent: { agentId: string; messageId: string; text: string }[] = [];
      const now = Date.now();
      const quota: NormalizedAccountQuota = {
        fetchedAt: now, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
        groups: [{
          groupId: "gemini", name: "Gemini Models",
          w5h: { remaining: 0.9, resetAt: now + 3_600_000, observedAt: now },
          weekly: { remaining: 0.9, resetAt: now + 86_400_000, observedAt: now },
        }],
      };
      const deps: TransactionDeps = {
        state,
        readCurrentEmail: async () => "first@example.test",
        writeAccountCredential: async () => {},
        listAgyPids: async () => [],
        isManagedLaunch: async () => true,
        bridges: () => [{ agentId: "agent-1", bridgePid: 1, childPid: 2, email: "first@example.test", busy: false, ready: true, starting: false, sessionIds: ["native-1"] }],
        setGate: () => {},
        closeBridges: async () => [],
        listSessions: async () => [{ id: "agent-1", title: "Agent 1", status: "idle", archived: false, modelId: "gemini-4-neon", waitingOn: null, backgroundWorkCount: null, attentionReason: null }],
        fetchAgent: async () => agent,
        fetchTailTimeline: async () => ({ agent, entries }),
        cancelAgent: async () => {},
        reloadAgent: async () => {},
        sendResumeMessage: async (agentId, messageId, text) => {
          sent.push({ agentId, messageId, text });
          entries.push(
            { turnId: `turn-${messageId}`, seqEnd: entries.length + 100, item: { type: "user_message", clientMessageId: messageId, text } },
            { turnId: `turn-${messageId}`, seqEnd: entries.length + 101, item: { type: "assistant_message" } },
          );
        },
        getAccountByEmail: (email) => email === "first@example.test" ? { id: "acct-1", email: "first@example.test" } : undefined,
        fetchFreshQuota: async () => quota,
        getCachedQuota: () => quota,
        blockedPromptSpool: {
          read: () => readBlockedPromptSpool(dir),
          ack: (files) => ackBlockedPromptSpool(dir, files),
        },
      };
      const engine = new SwitchEngine(deps);
      await engine.initialize(); // no transaction: settlement already happened (gate open)
      assert.equal(state.current.pendingResumes.length, 4, "all four rejections registered in the unified ledger");
      assert.deepEqual(state.current.pendingResumes.map((r) => r.text), [
        "通知一：子会话 A 完成。", "通知二：子会话 B 完成。", "通知三（steer）。", "通知四：closing 保持期拒绝。",
      ]);
      assert.ok(state.current.pendingResumes.every((r) => r.origin === "gate-blocked" && r.confirmed && r.dispatchState === "pending"));
      assert.equal((await spoolFiles()).length, 0, "spool acked only after durable registration");

      await engine.processResumes();
      assert.deepEqual(sent.map((m) => m.text), [
        "通知一：子会话 A 完成。", "通知二：子会话 B 完成。", "通知三（steer）。", "通知四：closing 保持期拒绝。",
      ], "verbatim, in original order");
      assert.equal(new Set(sent.map((m) => m.messageId)).size, 4);
      assert.equal(state.current.pendingResumes.length, 0);
      assert.equal(state.current.sentKeys.length, 4);

      // Exactly once: further rounds never re-send.
      await engine.processResumes();
      assert.equal(sent.length, 4);
      engine.dispose();
    } finally {
      await broker2.dispose();
    }

    bridge.stdin!.end();
    await waitFor(() => bridge.exitCode === 0);
  } finally {
    rl.close();
    if (bridge.exitCode === null) bridge.kill();
    if (broker1) await broker1.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("v0.7.3: spool reader orders records, skips corrupt files, cleans stale tmp, and ack deletes only named files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gate-spool-io-"));
  try {
    const spool = blockedPromptSpoolDir(dir);
    await mkdir(spool, { recursive: true });
    const record = (blockedId: string, at: number, seq: number) => ({
      version: 1, blockedId, agentId: "agent-1", sessionId: "native-1", method: "session/prompt", at, seq, text: `msg-${blockedId}`,
    });
    await writeFile(join(spool, "b.json"), JSON.stringify(record("b", 200, 1)));
    await writeFile(join(spool, "a.json"), JSON.stringify(record("a", 100, 2)));
    await writeFile(join(spool, "c.json"), JSON.stringify(record("c", 100, 1)));
    await writeFile(join(spool, "corrupt.json"), "{partial");
    await writeFile(join(spool, "fresh.json.tmp"), "{}");
    const entries = await readBlockedPromptSpool(dir);
    assert.deepEqual(entries.map((e) => e.record.blockedId), ["c", "a", "b"], "ordered by (at, seq)");
    assert.deepEqual(await readdir(spool).then((n) => n.sort()), ["a.json", "b.json", "c.json", "corrupt.json", "fresh.json.tmp"]);
    await ackBlockedPromptSpool(dir, ["a.json", "corrupt.json", "../escape.json"]);
    const remaining = await readBlockedPromptSpool(dir);
    assert.deepEqual(remaining.map((e) => e.record.blockedId), ["c", "b"]);
    assert.deepEqual(await readdir(spool).then((n) => n.sort()), ["b.json", "c.json", "fresh.json.tmp"], "ack never touches unnamed or escaping paths");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});