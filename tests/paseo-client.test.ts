import assert from "node:assert/strict";
import { access, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isAgyExecutablePath, isAntigravityProvider, PaseoLocalClient, selectLoopbackDaemonAddress, resolveDefaultAgyExecutable, resolveDefaultNodeExecutable, type HostApi } from "../server/paseo-client.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";
import { AGY_BRIDGE } from "../server/runtime-assets.generated.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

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

test("recognizes both antigravity and antigravity-forms providers and lists their sessions", async () => {
  assert.equal(isAntigravityProvider("antigravity"), true);
  assert.equal(isAntigravityProvider("antigravity/gemini-2.5-pro"), true);
  assert.equal(isAntigravityProvider("antigravity-forms"), true);
  assert.equal(isAntigravityProvider("antigravity-forms/gemini-2.5-pro"), true);
  assert.equal(isAntigravityProvider("antigravity-other"), false);
  assert.equal(isAntigravityProvider("codex"), false);

  const client = new PaseoLocalClient();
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

  const sessions = await client.listAntigravitySessions(fakeApi);
  assert.deepEqual(sessions, [
    { id: "a1", title: "legacy", status: "idle", archived: false, modelId: "model-1" },
    { id: "a2", title: "forms", status: "running", archived: false, modelId: "model-2" },
    { id: "a3", title: "forms-model", status: "idle", archived: false, modelId: "model-3" },
  ]);
});

test("patchProviderCommand syncs both antigravity and antigravity-forms when antigravity-forms is configured", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-home-"));
  process.env.PASEO_HOME = fakeHome;
  const prevCmd = ["C:/agy/agy.exe", "acp", "--disable-telemetry"];
  const nextCmd = ["C:/node/node.exe", "C:/bridge/agy-bridge.mjs", "C:/data", ...prevCmd];

  try {
    await mkdir(fakeHome, { recursive: true });
    let diskProviders: Record<string, { command: string[] }> = {
      antigravity: { command: prevCmd },
      "antigravity-forms": { command: prevCmd },
    };
    const writeCfg = async () => {
      await writeFile(join(fakeHome, "config.json"), JSON.stringify({ agents: { providers: diskProviders } }), "utf8");
    };
    await writeCfg();

    let patchedPayload: unknown = null;
    const fakeApi = {
      config: {
        async get() {
          return { config: { providers: structuredClone(diskProviders) } };
        },
        async patch(patch: { providers: Record<string, { command: string[] }> }) {
          patchedPayload = patch;
          diskProviders = { ...diskProviders, ...patch.providers };
          await writeCfg();
          return { config: { providers: structuredClone(diskProviders) } };
        },
      },
    } as unknown as HostApi;

    const client = new PaseoLocalClient();
    await client.patchProviderCommand(fakeApi, prevCmd, nextCmd);

    assert.deepEqual(patchedPayload, {
      providers: {
        antigravity: { command: nextCmd },
        "antigravity-forms": { command: nextCmd },
      },
    });
    assert.deepEqual(diskProviders["antigravity-forms"]?.command, nextCmd);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("ensureStableBridgeFile stages runtime/agy-bridge.mjs under dataDir and resolveDefaultAgyExecutable finds fresh-machine binary", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-home-stable-"));
  process.env.PASEO_HOME = fakeHome;
  try {
    const pluginCheckout = join(fakeHome, "plugins", "antigravity-accounts", "uuid-1", "checkout");
    await mkdir(join(pluginCheckout, "runtime"), { recursive: true });
    await writeFile(join(pluginCheckout, "runtime", "agy-bridge.mjs"), "console.log('bridge-v1');\n", "utf8");
    await writeFile(
      join(fakeHome, "config.json"),
      JSON.stringify({ plugins: { "antigravity-accounts": { path: pluginCheckout } } }),
      "utf8",
    );

    const dataDir = join(fakeHome, "plugin-data", "antigravity-accounts");
    await rm(pluginCheckout, { recursive: true, force: true });
    const staged = await ensureStableBridgeFile(dataDir);
    assert.match(staged, /plugin-data[\\/]antigravity-accounts[\\/]runtime[\\/]agy-bridge\.mjs$/i);
    assert.equal(await readFile(staged, "utf8"), AGY_BRIDGE);

    // Simulate missing config override: resolveDefaultAgyExecutable locates agy.exe under LOCALAPPDATA.
    const fakeLocalAppData = join(fakeHome, "LocalAppData");
    const fakeAgy = join(fakeLocalAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.exe");
    await mkdir(join(fakeLocalAppData, "Programs", "Antigravity", "resources", "app", "bin"), { recursive: true });
    await writeFile(fakeAgy, "stub-exe", "utf8");
    const found = await resolveDefaultAgyExecutable({
      platform: "win32",
      env: { LOCALAPPDATA: fakeLocalAppData, USERPROFILE: fakeHome },
      wherePaths: [],
    });
    assert.equal(found, fakeAgy);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("reconcileManagedProviders migrates legacy checkout bridge path and syncs newly installed antigravity-forms", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-home-reconcile-"));
  process.env.PASEO_HOME = fakeHome;
  try {
    const checkoutDir = join(fakeHome, "plugins", "antigravity-accounts", "uuid-checkout");
    await mkdir(join(checkoutDir, "runtime"), { recursive: true });
    await writeFile(join(checkoutDir, "runtime", "agy-bridge.mjs"), "console.log('bridge-v2');\n", "utf8");

    const client = new PaseoLocalClient();
    const legacyBridge = join(checkoutDir, "runtime", "agy-bridge.mjs");
    const originalTail = ["C:/agy/agy.exe", "acp", "--disable-telemetry"];
    const legacyCmd = ["C:/node/node.exe", legacyBridge, client.dataDir, ...originalTail];

    await writeFile(
      join(fakeHome, "config.json"),
      JSON.stringify({
        plugins: {
          "antigravity-accounts": { enabled: true, path: checkoutDir },
          "antigravity-forms-provider": { enabled: true, path: join(fakeHome, "plugins", "antigravity-forms-provider") },
        },
        agents: {
          providers: {
            antigravity: { command: legacyCmd },
          },
        },
      }),
      "utf8",
    );

    await rm(checkoutDir, { recursive: true, force: true });
    let patched: unknown = null;
    const fakeApi = {
      config: {
        async patch(patch: { providers: Record<string, { command: string[] }> }) {
          patched = patch;
          return { config: { providers: patch.providers } };
        },
      },
    } as unknown as HostApi;

    const changed = await client.reconcileManagedProviders(fakeApi);
    assert.equal(changed, true);
    const p = patched as { providers: { antigravity: { command: string[] }; "antigravity-forms": { command: string[] } } };
    assert.match(p.providers.antigravity.command[1]!, /plugin-data[\\/]antigravity-accounts[\\/]runtime[\\/]agy-bridge\.mjs$/i);
    assert.deepEqual(p.providers["antigravity-forms"].command, p.providers.antigravity.command);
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

test("resolveDefaultAgyExecutable finds Linux agy under ~/.local/bin via HOME", async () => {
  const fakeHome = await posixTempDir("ag-linux-home-");
  try {
    const binDir = join(fakeHome, ".local", "bin");
    await mkdir(binDir, { recursive: true });
    const fakeAgy = join(binDir, "agy");
    await writeFile(fakeAgy, "stub-agy", "utf8");
    await chmod(fakeAgy, 0o755);
    const aliasHome = posixAlias(fakeHome);
    const found = await resolveDefaultAgyExecutable({
      platform: "linux",
      env: { HOME: aliasHome, PATH: "" },
      wherePaths: [],
    });
    assert.equal(found, `${aliasHome}/.local/bin/agy`);
  } finally {
    await removePosixTempDir(fakeHome);
  }
});

test("prepareManagedCommand on Linux ignores Electron Paseo.bin and wraps a real node", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await posixTempDir("ag-linux-cmd-");
  process.env.PASEO_HOME = fakeHome;
  try {
    const agyDir = join(fakeHome, "bin");
    await mkdir(agyDir, { recursive: true });
    const fakeAgyWin = join(agyDir, "agy");
    await writeFile(fakeAgyWin, "stub-agy", "utf8");
    await chmod(fakeAgyWin, 0o755);
    const resolvedExe = posixAlias(fakeAgyWin);
    const fakeNodeWin = join(agyDir, "node");
    await writeFile(fakeNodeWin, "stub-node", "utf8");
    await chmod(fakeNodeWin, 0o755);
    const nodeAlias = posixAlias(fakeNodeWin);
    await writeFile(
      join(fakeHome, "config.json"),
      JSON.stringify({ plugins: { "antigravity-accounts": { path: repoRoot } } }),
      "utf8",
    );

    const client = new PaseoLocalClient({
      platform: "linux",
      execPath: "/opt/Paseo/Paseo.bin",
      env: { PATH: "" },
      whichNodePaths: [nodeAlias],
    });
    const cmd = await client.prepareManagedCommand([resolvedExe, "acp", "--disable-telemetry"]);
    assert.equal(cmd[0], nodeAlias);
    assert.notEqual(cmd[0], "/opt/Paseo/Paseo.bin");
    assert.equal(cmd[2], client.dataDir);
    assert.equal(cmd[3], resolvedExe);
    assert.equal(cmd[4], "acp");
    assert.equal(cmd[5], "--disable-telemetry");
    assert.match(cmd[1]!, /runtime[\\/]agy-bridge\.mjs$/);
    assert.equal(client.isManagedCommand(cmd), true);
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await removePosixTempDir(fakeHome);
  }
});

test("prepareManagedCommand on Linux refuses when no genuine node exists (no Paseo.bin or bare node fallback)", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await posixTempDir("ag-linux-nonode-");
  process.env.PASEO_HOME = fakeHome;
  try {
    const agyDir = join(fakeHome, "bin");
    await mkdir(agyDir, { recursive: true });
    const fakeAgyWin = join(agyDir, "agy");
    await writeFile(fakeAgyWin, "stub-agy", "utf8");
    await chmod(fakeAgyWin, 0o755);
    const resolvedExe = posixAlias(fakeAgyWin);
    await writeFile(
      join(fakeHome, "config.json"),
      JSON.stringify({ plugins: { "antigravity-accounts": { path: repoRoot } } }),
      "utf8",
    );

    const client = new PaseoLocalClient({
      platform: "linux",
      execPath: "/opt/Paseo/Paseo.bin",
      env: { PATH: "" },
      whichNodePaths: [],
      systemNodePaths: [],
    });
    await assert.rejects(
      () => client.prepareManagedCommand([resolvedExe, "acp", "--disable-telemetry"]),
      /无法找到本机 node 可执行文件。/,
    );
  } finally {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await removePosixTempDir(fakeHome);
  }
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

test("managed session reload re-stages the bridge before the host starts it", async () => {
  const prevHome = process.env.PASEO_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-reload-bridge-"));
  process.env.PASEO_HOME = fakeHome;
  try {
    const client = new PaseoLocalClient();
    const bridge = await ensureStableBridgeFile(client.dataDir);
    await writeFile(bridge, "obsolete");
    let reloads = 0;
    const api = {
      agents: { ref: () => ({
        async reload() {
          reloads++;
          if (reloads <= 2) assert.ok(await readFile(bridge, "utf8") === AGY_BRIDGE, "bridge must be repaired before reload");
          else await assert.rejects(access(bridge), { code: "ENOENT" });
          return true;
        },
      }) },
    } as unknown as HostApi;
    await client.reloadAgent("managed-stale", api);
    await rm(bridge);
    await client.reloadAgent("managed-missing", api);
    await rm(bridge);
    await client.reloadAgent("management-removed", api, false);
    assert.equal(reloads, 3);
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
    const client = new PaseoLocalClient();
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

    // The exact same error instance must surface to callers (no wrapping/swallowing).
    await assert.rejects(() => client.reloadAgent("s1", api), (err) => err === rpcError);
    behavior = "plain";
    await assert.rejects(() => client.reloadAgent("s1", api), (err) => err === plainError);
    behavior = "null";
    await assert.rejects(() => client.reloadAgent("s1", api), /Paseo 未确认会话重载。/);
    behavior = "false";
    await assert.rejects(() => client.reloadAgent("s1", api), /Paseo 未确认会话重载。/);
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
