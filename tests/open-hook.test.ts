import assert from "node:assert/strict";
import test from "node:test";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { createOpenBeforeHook, LAUNCH_READY_TIMEOUT_MS } from "../server/open-hook.ts";

function request(overrides: Partial<PluginSessionOpenRequest> = {}): PluginSessionOpenRequest {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "antigravity",
    cwd: "C:/work",
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    // 0.21.3 makes the effective open capabilities required on the request. The hook only reads
    // provider/agentId/env, so an explicit all-false capability set is the neutral fixture.
    capabilities: { tools: false, disabledTools: [], appendSystemPrompt: false, mcpServers: false },
    tools: [],
    env: { EXISTING: "1" },
    mcpServers: {},
    ...overrides,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const WRAP = ["C:/node/node.exe", "C:/data/runtime/agy-bridge.mjs", "C:/data"] as const;

function harness(options: {
  launchReady?: Promise<void>;
  wrapEnabled?: boolean;
  disposed?: boolean;
  waitTimeoutMs?: number;
} = {}) {
  const timeouts: string[] = [];
  const hook = createOpenBeforeHook({
    launchReady: options.launchReady ?? Promise.resolve(),
    wrapEnabled: () => options.wrapEnabled ?? true,
    wrap: () => [...WRAP],
    disposed: () => options.disposed ?? false,
    waitTimeoutMs: options.waitTimeoutMs,
    onTimeout: (agentId) => timeouts.push(agentId),
  });
  return { hook, timeouts };
}

test("P0: non-antigravity providers return immediately with zero wait and never receive a wrap", async () => {
  const never = deferred(); // launch init never settles
  const { hook } = harness({ launchReady: never.promise, waitTimeoutMs: 60_000 });
  for (const provider of ["codex", "claude", "antigravity-forms", "antigravity-forms/model-x", "antigravity-other", ""]) {
    const started = Date.now();
    const result = await hook({ request: request({ provider }) });
    assert.equal(result, undefined, provider);
    assert.ok(Date.now() - started < 1_000, `${provider} must not wait for launch init`);
  }
});

test("antigravity sessions receive the [node, bridge, dataDir] wrap and the agent-id env", async () => {
  const { hook } = harness();
  for (const provider of ["antigravity", "antigravity/gemini-2.5-pro"]) {
    const result = await hook({ request: request({ provider, agentId: "agent-42" }) });
    assert.ok(result);
    assert.deepEqual(result.wrap, [...WRAP]);
    assert.equal(result.env.AGY_ACCOUNT_MANAGER_AGENT_ID, "agent-42");
    assert.equal(result.env.EXISTING, "1");
    assert.equal(result.agentId, "agent-42");
    assert.equal(result.provider, provider);
  }
});

test("history opens receive the same wrap (same resolved launch as interactive)", async () => {
  const { hook } = harness();
  const result = await hook({ request: request({ purpose: "history", reason: "resume" }) });
  assert.ok(result);
  assert.deepEqual(result.wrap, [...WRAP]);
});

test("initialization timeout opens the session without wrap, logs, and never hangs", async () => {
  const never = deferred();
  const { hook, timeouts } = harness({ launchReady: never.promise, waitTimeoutMs: 80 });
  const started = Date.now();
  const result = await hook({ request: request({ agentId: "slow-agent" }) });
  const elapsed = Date.now() - started;
  assert.equal(result, undefined);
  assert.ok(elapsed < 2_000, `must return near the cap, took ${elapsed}ms`);
  assert.deepEqual(timeouts, ["slow-agent"]);
  assert.ok(LAUNCH_READY_TIMEOUT_MS < 30_000, "cap must stay below the daemon 30s hook limit");
});

test("late readiness after a timeout does not retroactively wrap; the next open does", async () => {
  const ready = deferred();
  const { hook } = harness({ launchReady: ready.promise, waitTimeoutMs: 60 });
  assert.equal(await hook({ request: request() }), undefined);
  ready.resolve();
  const result = await hook({ request: request() });
  assert.ok(result);
  assert.deepEqual(result.wrap, [...WRAP]);
});

test("wrap is withheld while legacy cleanup is pending or the plugin is disposed", async () => {
  const pending = harness({ wrapEnabled: false });
  assert.equal(await pending.hook({ request: request() }), undefined);
  const disposed = harness({ disposed: true });
  assert.equal(await disposed.hook({ request: request() }), undefined);
});
