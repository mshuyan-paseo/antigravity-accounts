import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test from "node:test";
import { asCommandArray, gateBlockedAlreadyRedelivered, hasTurnInFlight, isAgyExecutablePath, isAntigravityProvider, isSessionBusy, isStandardAgyLaunchCommand, PaseoLocalClient, selectLoopbackDaemonAddress, resolveDefaultNodeExecutable, resolvePaseoHome, timelineTurnConsumed, type DaemonHostClient, type HostApi, type TimelineTail } from "../server/paseo-client.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";
import { AGY_BRIDGE } from "../server/runtime-assets.generated.ts";

// On a Windows host, a drive-less rooted path (e.g. "/ai-workspace/...") resolves against the
// process current drive, letting us exercise Linux POSIX-absolute path logic with real fixtures.
function posixAlias(winPath: string): string {
  return winPath.replace(/^[A-Za-z]:/, "").split(sep).join("/");
}

const initialCwd = process.cwd();

// Linux code paths receive POSIX-style aliases of real files. On Windows a
// drive-less path resolves against the current drive, so keep the temp
// directory's drive current while the test uses it.
async function posixTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  if (process.platform === "win32") process.chdir(dir);
  return dir;
}

async function removePosixTempDir(dir: string): Promise<void> {
  if (process.platform === "win32") process.chdir(initialCwd);
  await rm(dir, { recursive: true, force: true });
}

test("recognizes only the built-in antigravity provider and lists its sessions", async () => {
  assert.equal(isAntigravityProvider("antigravity"), true);
  assert.equal(isAntigravityProvider("antigravity/gemini-2.5-pro"), true);
  // The deprecated forms executor uses a connector that rejects launch wrap; it is excluded.
  assert.equal(isAntigravityProvider("antigravity-forms"), false);
  assert.equal(isAntigravityProvider("antigravity-forms/gemini-2.5-pro"), false);
  assert.equal(isAntigravityProvider("antigravity-other"), false);
  assert.equal(isAntigravityProvider("codex"), false);

  const fakeApi = {
    agents: {
      async list() {
        return {
          entries: [
            { agent: { id: "a1", title: "legacy", status: "idle", provider: "antigravity/model-1" } },
            { agent: { id: "a2", title: "forms", status: "running", provider: "antigravity-forms", model: "model-2" } },
            { agent: { id: "a3", title: "forms-model", status: "idle", provider: "antigravity-forms/model-3" } },
            { agent: { id: "a4", title: "other", status: "idle", provider: "codex" } },
          ],
          pageInfo: { nextCursor: null },
        };
      },
    },
  } as unknown as HostApi;
  const client = new PaseoLocalClient({ serviceApi: fakeApi });

  const sessions = await client.listAntigravitySessions();
  assert.deepEqual(sessions, [
    { id: "a1", title: "legacy", status: "idle", archived: false, modelId: "model-1", waitingOn: null, backgroundWorkCount: null, attentionReason: null },
  ]);
});

test("v0.7.1: session summaries pass the host's idle-guard fields through (waitingOn, backgroundWork.count, attentionReason)", async () => {
  const fakeApi = {
    agents: {
      async list() {
        return {
          entries: [
            // 0.21.4 shape: the turn is not `running`, but the session waits on work and needs a permission.
            { agent: { id: "w", title: "waiting", status: "idle", provider: "antigravity/model-1", waitingOn: 2, backgroundWork: { count: 2 }, attentionReason: "permission" } },
            // Only background work is reported (no waitingOn yet).
            { agent: { id: "b", title: "background", status: "idle", provider: "antigravity/model-1", backgroundWork: { count: 1, runningCount: 0 } } },
            // Nothing reported: the 0.21.3 daemon shape.
            { agent: { id: "i", title: "idle", status: "idle", provider: "antigravity/model-1" } },
            // Explicit nulls are kept as null, never as undefined.
            { agent: { id: "n", title: "nulls", status: "idle", provider: "antigravity/model-1", waitingOn: null, backgroundWork: null, attentionReason: null } },
          ],
          pageInfo: { nextCursor: null },
        };
      },
    },
  } as unknown as HostApi;
  const client = new PaseoLocalClient({ serviceApi: fakeApi });

  const sessions = await client.listAntigravitySessions();
  assert.deepEqual(sessions.map((s) => [s.id, s.waitingOn, s.backgroundWorkCount, s.attentionReason]), [
    ["w", 2, 2, "permission"],
    ["b", null, 1, null],
    ["i", null, null, null],
    ["n", null, null, null],
  ]);
});

test("v0.7.2: the bare-client session list keeps the idle-guard fields (api undefined path)", async () => {
  // Regression: the bare `client.fetchAgents` branch must expose the same guard fields as the
  // `api` branch, so callers without a handler API (including the idle-soft pre-switch gate)
  // cannot bypass isSessionBusy. Each busy signal alone must survive even with status "idle".
  const entries = [
    { agent: { id: "w", title: "waiting", status: "idle", provider: "antigravity/model-1", waitingOn: 1 } },
    { agent: { id: "b", title: "background", status: "idle", provider: "antigravity/model-1", backgroundWork: { count: 1 } } },
    { agent: { id: "p", title: "permission", status: "idle", provider: "antigravity/model-1", attentionReason: "permission" } },
    { agent: { id: "i", title: "idle", status: "idle", provider: "antigravity/model-1" } },
  ];
  const fakeClient = {
    async fetchAgents() {
      return { entries, pageInfo: { nextCursor: null } };
    },
  };
  class BareClient extends PaseoLocalClient {
    async connect(): Promise<DaemonHostClient> {
      return fakeClient as unknown as DaemonHostClient;
    }
  }
  const client = new BareClient();
  const sessions = await client.listAntigravitySessions();
  assert.deepEqual(sessions.map((s) => [s.id, s.waitingOn, s.backgroundWorkCount, s.attentionReason]), [
    ["w", 1, null, null],
    ["b", null, 1, null],
    ["p", null, null, "permission"],
    ["i", null, null, null],
  ]);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  assert.equal(isSessionBusy(byId.get("w")!), true, "waitingOn > 0 is busy even when status is idle");
  assert.equal(isSessionBusy(byId.get("b")!), true, "background work is busy even when status is idle");
  assert.equal(isSessionBusy(byId.get("p")!), true, "a pending permission is busy even when status is idle");
  assert.equal(isSessionBusy(byId.get("i")!), false, "a truly idle 0.21.3-shaped session stays idle");
});

test("v0.7.1: isSessionBusy treats running, waitingOn > 0, background work and a pending permission as not idle", () => {
  const base = { status: "idle", waitingOn: null, backgroundWorkCount: null, attentionReason: null } as const;
  assert.equal(isSessionBusy(base), false);
  assert.equal(isSessionBusy({ ...base, status: "running" }), true);
  assert.equal(isSessionBusy({ ...base, status: "closed" }), false);
  assert.equal(isSessionBusy({ ...base, status: "error" }), false);
  // The 0.21.4 waitingOn model: any positive count is work the session waits on.
  assert.equal(isSessionBusy({ ...base, waitingOn: 1 }), true);
  assert.equal(isSessionBusy({ ...base, waitingOn: 0 }), false);
  assert.equal(isSessionBusy({ ...base, backgroundWorkCount: 3 }), true);
  assert.equal(isSessionBusy({ ...base, backgroundWorkCount: 0 }), false);
  // A pending approval is reported as attentionReason "permission"; `waiting_permission` is no status.
  assert.equal(isSessionBusy({ ...base, attentionReason: "permission" }), true);
  assert.equal(isSessionBusy({ ...base, attentionReason: "finished" }), false);
  assert.equal(isSessionBusy({ ...base, attentionReason: "error" }), false);
  assert.equal(isSessionBusy({ ...base, status: "waiting_permission" }), false);
  // Fields the host did not send are read as absent, never as NaN-driven true.
  assert.equal(isSessionBusy({ status: "idle" }), false);
  assert.equal(isSessionBusy({ status: "idle", waitingOn: Number.NaN }), false);
});

test("v0.7.3: hasTurnInFlight covers running turns, pending approvals and in-flight bridge work, but never waitingOn/background guards", () => {
  const idle = { status: "idle", attentionReason: null } as const;
  assert.equal(hasTurnInFlight(idle), false);
  assert.equal(hasTurnInFlight({ ...idle, status: "running" }), true);
  // A pending approval keeps the turn active: it must be interrupted before a hard switch.
  assert.equal(hasTurnInFlight({ ...idle, attentionReason: "permission" }), true);
  assert.equal(hasTurnInFlight({ ...idle, attentionReason: "finished" }), false);
  assert.equal(hasTurnInFlight({ ...idle, attentionReason: "error" }), false);
  // The bridge sees the in-flight prompt before the host snapshot flips to running.
  assert.equal(hasTurnInFlight(idle, { busy: true }), true);
  assert.equal(hasTurnInFlight(idle, { busy: false }), false);
  assert.equal(hasTurnInFlight(idle, null), false);
  // Waiting on child sessions / background work is NOT an in-flight turn (defect A):
  // interrupting it is a no-op and it must never block the hard-switch drain.
  const waiting = { status: "idle", attentionReason: null, waitingOn: 3, backgroundWorkCount: 2 };
  assert.equal(hasTurnInFlight(waiting), false);
  assert.equal(hasTurnInFlight({ status: "error", attentionReason: null }), false);
  assert.equal(hasTurnInFlight({ status: "closed", attentionReason: null }), false);
});

test("v0.7.3: gateBlockedAlreadyRedelivered requires a consumed same-id or exact-text user_message newer than the rejected one", () => {
  const tail = (entries: TimelineTail["entries"], activeTurnId?: string): TimelineTail => ({
    agent: { id: "a", provider: "antigravity", status: "idle", activeTurn: activeTurnId ? { turnId: activeTurnId } : null },
    entries,
  });
  const resume = { text: "通知：子会话完成。", originalMessageId: "orig-id", timelineSeqEnd: 10 };
  // The rejected message itself (failed turn, no output) never counts as redelivery.
  assert.equal(gateBlockedAlreadyRedelivered(tail([
    { turnId: "t-rejected", seqEnd: 10, item: { type: "user_message", clientMessageId: "orig-id", text: resume.text } },
  ]), resume), false);
  // A human re-send with a NEW id and a completed turn: exact text match, newer seq → redelivered.
  assert.equal(gateBlockedAlreadyRedelivered(tail([
    { turnId: "t-rejected", seqEnd: 10, item: { type: "user_message", clientMessageId: "orig-id", text: resume.text } },
    { turnId: "t-human", seqEnd: 20, item: { type: "user_message", clientMessageId: "human-id", text: resume.text } },
    { turnId: "t-human", seqEnd: 21, item: { type: "assistant_message" } },
  ]), resume), true);
  // Same original id consumed by a later turn also counts.
  assert.equal(gateBlockedAlreadyRedelivered(tail([
    { turnId: "t-retry", seqEnd: 30, item: { type: "user_message", clientMessageId: "orig-id", text: "different text" } },
    { turnId: "t-retry", seqEnd: 31, item: { type: "turn_completed" } },
  ]), resume), true);
  // An unconsumed newer identical message (queued, no output yet) is NOT proof of redelivery.
  assert.equal(gateBlockedAlreadyRedelivered(tail([
    { turnId: "t-queued", seqEnd: 40, item: { type: "user_message", clientMessageId: "other-id", text: resume.text } },
  ]), resume), false);
  // ...unless its turn is the active turn right now.
  assert.equal(gateBlockedAlreadyRedelivered(tail([
    { turnId: "t-queued", seqEnd: 40, item: { type: "user_message", clientMessageId: "other-id", text: resume.text } },
  ], "t-queued"), resume), true);
  // Older identical consumed messages (before the rejection boundary) never count.
  assert.equal(gateBlockedAlreadyRedelivered(tail([
    { turnId: "t-old", seqEnd: 5, item: { type: "user_message", clientMessageId: "old-id", text: resume.text } },
    { turnId: "t-old", seqEnd: 6, item: { type: "assistant_message" } },
  ]), resume), false);
  // Similar-but-not-identical text is not a match (no fuzzy guessing).
  assert.equal(gateBlockedAlreadyRedelivered(tail([
    { turnId: "t-other", seqEnd: 50, item: { type: "user_message", clientMessageId: "x", text: resume.text + "（另一条）" } },
    { turnId: "t-other", seqEnd: 51, item: { type: "assistant_message" } },
  ]), resume), false);
  // timelineTurnConsumed: a failed turn without output is not consumed; agent_message echoes don't count.
  assert.equal(timelineTurnConsumed(tail([
    { turnId: "t", seqEnd: 1, item: { type: "user_message" } },
    { turnId: "t", seqEnd: 2, item: { type: "tool_call", name: "agent_message" } },
  ]), "t", 1), false);
  assert.equal(timelineTurnConsumed(tail([
    { turnId: "t", seqEnd: 1, item: { type: "user_message" } },
    { turnId: "t", seqEnd: 2, item: { type: "reasoning" } },
  ]), "t", 1), true);
});

test("isStandardAgyLaunchCommand accepts the built-in launch and rejects custom adaptations", () => {
  assert.equal(isStandardAgyLaunchCommand(["agy", "acp"], "win32"), true);
  assert.equal(isStandardAgyLaunchCommand(["agy", "acp", "--disable-telemetry"], "linux"), true);
  assert.equal(isStandardAgyLaunchCommand(["C:/agy/agy.exe", "acp"], "win32"), true);
  assert.equal(isStandardAgyLaunchCommand(["C:/agy/agy.cmd", "acp"], "win32"), true);
  assert.equal(isStandardAgyLaunchCommand(["/usr/bin/agy", "acp"], "linux"), true);
  assert.equal(isStandardAgyLaunchCommand(["C:/custom/wrapper.exe", "acp"], "win32"), false);
  assert.equal(isStandardAgyLaunchCommand(["agy", "run"], "win32"), false);
  assert.equal(isStandardAgyLaunchCommand(["agy"], "win32"), false);
  assert.equal(isStandardAgyLaunchCommand([], "win32"), false);
});

test("asCommandArray only accepts non-empty all-string arrays", () => {
  assert.deepEqual(asCommandArray(["agy", "acp"]), ["agy", "acp"]);
  assert.equal(asCommandArray([]), null);
  assert.equal(asCommandArray(["agy", 1]), null);
  assert.equal(asCommandArray("agy"), null);
  assert.equal(asCommandArray(undefined), null);
});

test("ensureStableBridgeFile stages runtime/agy-bridge.mjs under dataDir", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-home-stable-"));
  process.env.PASEO_HOME = fakeHome;
  try {
    const dataDir = join(fakeHome, "plugin-data", "antigravity-accounts");
    const staged = await ensureStableBridgeFile(dataDir);
    assert.match(staged, /plugin-data[\\/]antigravity-accounts[\\/]runtime[\\/]agy-bridge\.mjs$/i);
    assert.equal(await readFile(staged, "utf8"), AGY_BRIDGE);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("isAgyExecutablePath matches agy.exe on Windows and agy on Linux", () => {
  assert.equal(isAgyExecutablePath("C:\\Program Files\\Antigravity\\bin\\agy.exe", "win32"), true);
  assert.equal(isAgyExecutablePath("C:/agy/agy.exe", "win32"), true);
  assert.equal(isAgyExecutablePath("/usr/bin/agy", "win32"), false);
  assert.equal(isAgyExecutablePath("/home/u/.local/bin/agy", "linux"), true);
  assert.equal(isAgyExecutablePath("/usr/bin/agy", "linux"), true);
  assert.equal(isAgyExecutablePath("/usr/bin/agy.exe", "linux"), false);
  assert.equal(isAgyExecutablePath("C:\\agy\\agy.exe", "linux"), false);
  assert.equal(isAgyExecutablePath("/usr/bin/other", "linux"), false);
});

test("resolveDefaultNodeExecutable rejects Electron binaries and finds node via injected paths on Linux", async () => {
  const fakeDir = await posixTempDir("ag-linux-node-");
  try {
    const fakeNodeWin = join(fakeDir, "node");
    await writeFile(fakeNodeWin, "stub-node", "utf8");
    await chmod(fakeNodeWin, 0o755);
    const nodeAlias = posixAlias(fakeNodeWin);
    const found = await resolveDefaultNodeExecutable({
      platform: "linux",
      execPath: "/opt/Paseo/Paseo.bin",
      env: { PATH: "" },
      whichPaths: [nodeAlias],
    });
    assert.equal(found, nodeAlias);
    const none = await resolveDefaultNodeExecutable({
      platform: "linux",
      execPath: "/opt/Paseo/Paseo.bin",
      env: { PATH: "" },
      whichPaths: [],
      systemNodePaths: [],
    });
    assert.equal(none, null);
  } finally {
    await removePosixTempDir(fakeDir);
  }
});

test("resolveDefaultNodeExecutable on win32 prefers a node.exe execPath and fails closed otherwise", async () => {
  const fakeDir = await mkdtemp(join(tmpdir(), "ag-node-win-"));
  try {
    const fakeNodeExe = join(fakeDir, "node.exe");
    await writeFile(fakeNodeExe, "stub-node", "utf8");
    const found = await resolveDefaultNodeExecutable({
      platform: "win32",
      execPath: fakeNodeExe,
      env: { ProgramFiles: join(fakeDir, "empty"), PATH: "" },
      whichPaths: [],
    });
    assert.equal(found, fakeNodeExe);
    const none = await resolveDefaultNodeExecutable({
      platform: "win32",
      execPath: join(fakeDir, "Paseo.bin"),
      env: { ProgramFiles: join(fakeDir, "empty"), PATH: "" },
      whichPaths: [],
    });
    assert.equal(none, null);
  } finally {
    await rm(fakeDir, { recursive: true, force: true });
  }
});

test("resolveDefaultNodeExecutable on win32 resolves nvm-windows via whichPaths or PATH and skips non-node.exe", async () => {
  const fakeDir = await mkdtemp(join(tmpdir(), "ag-node-win-nvm-"));
  try {
    const nvmDir = join(fakeDir, "nvm4w", "nodejs");
    await mkdir(nvmDir, { recursive: true });
    const nvmNode = join(nvmDir, "node.exe");
    await writeFile(nvmNode, "stub-node", "utf8");

    const paseoExe = join(fakeDir, "Paseo.exe");
    await writeFile(paseoExe, "stub-paseo", "utf8");

    // 1. Resolves via injected whichPaths when execPath is Paseo.exe and ProgramFiles lacks node.exe.
    const fromWhich = await resolveDefaultNodeExecutable({
      platform: "win32",
      execPath: paseoExe,
      env: { ProgramFiles: join(fakeDir, "empty"), PATH: "" },
      whichPaths: [nvmNode],
    });
    assert.equal(fromWhich, nvmNode);

    // 2. Resolves via env.PATH (including quoted directories) when whichPaths is empty.
    const fromPath = await resolveDefaultNodeExecutable({
      platform: "win32",
      execPath: paseoExe,
      env: { ProgramFiles: join(fakeDir, "empty"), PATH: `;"${nvmDir}"` },
      whichPaths: [],
    });
    assert.equal(fromPath, nvmNode);

    // 3. Rejects non-node.exe entries like Paseo.exe in whichPaths and keeps searching PATH.
    const filtered = await resolveDefaultNodeExecutable({
      platform: "win32",
      execPath: paseoExe,
      env: { ProgramFiles: join(fakeDir, "empty"), PATH: nvmDir },
      whichPaths: [paseoExe],
    });
    assert.equal(filtered, nvmNode);

    // 4. Rejects non-node.exe entries when no valid fallback exists.
    const rejectedOnly = await resolveDefaultNodeExecutable({
      platform: "win32",
      execPath: paseoExe,
      env: { ProgramFiles: join(fakeDir, "empty"), PATH: "" },
      whichPaths: [paseoExe],
    });
    assert.equal(rejectedOnly, null);
  } finally {
    await rm(fakeDir, { recursive: true, force: true });
  }
});

test("every managed reload re-stages the bridge before the host starts it", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-reload-bridge-"));
  process.env.PASEO_HOME = fakeHome;
  try {
    let reloads = 0;
    const api = {
      agents: { ref: () => ({
        async reload() {
          reloads++;
          assert.ok(await readFile(bridge, "utf8") === AGY_BRIDGE, "bridge must be repaired before reload");
          return true;
        },
      }) },
    } as unknown as HostApi;
    const client = new PaseoLocalClient({ serviceApi: api });
    const bridge = await ensureStableBridgeFile(client.dataDir);
    await writeFile(bridge, "obsolete");
    await client.reloadAgent("managed-stale");
    await rm(bridge);
    await client.reloadAgent("managed-missing");
    assert.equal(reloads, 2);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("reloadAgent passes daemon RPC errors through untouched and rejects unconfirmed reloads", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-reload-errors-"));
  process.env.PASEO_HOME = fakeHome;
  try {
    // DaemonRpcError is not exported by @getpaseo/client; reproduce its observable shape.
    const rpcError = Object.assign(new Error("Request failed requestType=agent.reload"), {
      name: "DaemonRpcError",
      userMessage: "Working directory does not exist",
      code: "reload_failed",
    });
    const plainError = new Error("socket hang up");
    let behavior: "rpc" | "plain" | "null" | "false" = "rpc";
    const api = {
      agents: { ref: () => ({
        async reload() {
          if (behavior === "rpc") throw rpcError;
          if (behavior === "plain") throw plainError;
          if (behavior === "null") return null;
          return false;
        },
      }) },
    } as unknown as HostApi;
    const client = new PaseoLocalClient({ serviceApi: api });

    // The exact same error instance must surface to callers (no wrapping/swallowing).
    await assert.rejects(() => client.reloadAgent("s1"), (err) => err === rpcError);
    behavior = "plain";
    await assert.rejects(() => client.reloadAgent("s1"), (err) => err === plainError);
    behavior = "null";
    await assert.rejects(() => client.reloadAgent("s1"), /Paseo 未确认会话重载。/);
    behavior = "false";
    await assert.rejects(() => client.reloadAgent("s1"), /Paseo 未确认会话重载。/);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("daemon.listen selects the first valid loopback and never a remote or invalid port", () => {
  assert.equal(selectLoopbackDaemonAddress("127.0.0.1:6767"), "127.0.0.1:6767");
  assert.equal(selectLoopbackDaemonAddress("127.0.0.1:6767, 127.0.0.1:6768"), "127.0.0.1:6767");
  assert.equal(selectLoopbackDaemonAddress("0.0.0.0:6767, localhost:6768, [::1]:6769"), "localhost:6768");
  assert.equal(selectLoopbackDaemonAddress(" [::1]:65535 , 127.0.0.1:6768 "), "[::1]:65535");
  assert.equal(selectLoopbackDaemonAddress("127.0.0.1:0, 127.0.0.1:65536, 127.0.0.1:1"), "127.0.0.1:1");
  assert.equal(selectLoopbackDaemonAddress("0.0.0.0:6767, 192.0.2.1:6768, localhost.invalid:6769"), undefined);
  assert.equal(selectLoopbackDaemonAddress("https://127.0.0.1:6767, [::1]:0"), undefined);
});

// ---- S6: PASEO_HOME normalization parity with the agent-evolver client ----

// Read-only mirror of the authoritative client formula in agent-evolver
// src/evolve/account-provider.ts (expandTildeHome + providerDiscoveryPath). Kept
// byte-for-byte so this test proves cross-repo agreement without importing from
// (or writing to) the external repository.
function clientExpandTildeHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
  return value;
}
function clientProviderDiscoveryPath(env: NodeJS.ProcessEnv): string {
  const override = typeof env.PASEO_HOME === "string" ? env.PASEO_HOME.trim() : "";
  const home = override ? resolve(clientExpandTildeHome(override)) : join(homedir(), ".paseo");
  return join(home, "plugin-data", "antigravity-accounts", "account-provider.json");
}

test("S6: resolvePaseoHome matches the agent-evolver discovery formula byte-for-byte (4 scenarios)", () => {
  const spacedAbsolute = join(tmpdir(), "spaced paseo home");
  const scenarios: { name: string; value: string | undefined }[] = [
    { name: "tilde-prefixed", value: "~/custom-paseo" },
    { name: "whitespace-padded absolute path with spaces", value: `  ${spacedAbsolute}  ` },
    { name: "relative path", value: "rel-paseo" },
    { name: "whitespace-only", value: "   " },
    { name: "unset", value: undefined },
  ];
  for (const scenario of scenarios) {
    const env: NodeJS.ProcessEnv = scenario.value === undefined ? {} : { PASEO_HOME: scenario.value };
    const home = resolvePaseoHome(env);
    // Byte-identical discovery path against the client formula (no paseoDir override:
    // the plugin server has no sandbox-aware paseoDir, same as the client default).
    assert.equal(
      join(home, "plugin-data", "antigravity-accounts", "account-provider.json"),
      clientProviderDiscoveryPath(env),
      scenario.name,
    );
    // The constructor honors options.env injection (not just process.env).
    const client = new PaseoLocalClient({ env });
    assert.equal(client.home, home, scenario.name);
    assert.equal(client.dataDir, join(home, "plugin-data", "antigravity-accounts"), scenario.name);
  }
  // Explicit expectations for the dispatch scenarios (platform-compatible absolute path).
  assert.equal(resolvePaseoHome({ PASEO_HOME: "~/custom-paseo" }), join(homedir(), "custom-paseo"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: `  ${spacedAbsolute}  ` }), spacedAbsolute);
  assert.equal(resolvePaseoHome({ PASEO_HOME: "rel-paseo" }), resolve("rel-paseo"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "   " }), join(homedir(), ".paseo"));
  assert.equal(resolvePaseoHome({}), join(homedir(), ".paseo"));
  assert.equal(resolvePaseoHome({ PASEO_HOME: "~" }), homedir());
  assert.equal(resolvePaseoHome({ PASEO_HOME: "~\\custom-paseo" }), join(homedir(), "custom-paseo"));
});
