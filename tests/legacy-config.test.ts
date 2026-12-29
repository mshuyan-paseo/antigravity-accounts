import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cleanupLegacyOverrides, findLegacyOverrideProviders, isLegacyBridgeCommand } from "../server/legacy-config.ts";
import { PaseoLocalClient, type HostApi } from "../server/paseo-client.ts";

const DATA_DIR_SUFFIX = join("plugin-data", "antigravity-accounts");

// Windows-shaped fixture for the explicit `platform: "win32"` branch assertions below;
// these pure-function tests pass the platform explicitly and run on any host.
function bridgeCommand(dataDir: string, bridgePath: string, tail: string[] = ["C:/agy/agy.exe", "acp", "--disable-telemetry"]): string[] {
  return ["C:/node/node.exe", bridgePath, dataDir, ...tail];
}

// Host-platform fixture for the end-to-end cleanup tests: cleanupLegacyOverrides defaults to
// process.platform, so the embedded node/agy paths must be valid on the CURRENT platform to
// exercise its real branch (Windows agy.exe vs Linux agy) instead of a hardcoded Windows shape.
const HOST_IS_WIN = process.platform === "win32";
const HOST_NODE = HOST_IS_WIN ? "C:/node/node.exe" : "/usr/bin/node";
const HOST_AGY = HOST_IS_WIN ? "C:/agy/agy.exe" : "/usr/bin/agy";
function hostBridgeCommand(dataDir: string, bridgePath: string, tail: string[] = [HOST_AGY, "acp", "--disable-telemetry"]): string[] {
  return [HOST_NODE, bridgePath, dataDir, ...tail];
}

async function fakeHome(prefix: string) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const prevHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const client = new PaseoLocalClient();
  const restore = async () => {
    await client.dispose().catch(() => undefined);
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  };
  return { home, client, restore };
}

async function writeConfig(home: string, providers: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  // daemon.listen points at a dead port so any accidental real-client connect fails fast.
  await writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:1" }, agents: { providers }, ...extra }), "utf8");
}

function fakeApi(home: string, options: { failGet?: boolean; failPatch?: boolean } = {}) {
  const calls: { patched: unknown }[] = [];
  const api = {
    config: {
      async get() {
        if (options.failGet) throw new Error("rpc unavailable");
        const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
        return { config: { providers: raw.agents?.providers ?? {} } };
      },
      async patch(patch: { providers: Record<string, { command: string[] }> }) {
        if (options.failPatch) throw new Error("patch rejected");
        calls.push({ patched: patch });
        const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
        raw.agents = raw.agents ?? {};
        // The daemon deep-merges provider entries: unrelated fields (enabled, shownModels...) survive.
        const merged: Record<string, unknown> = { ...(raw.agents.providers ?? {}) };
        for (const [id, entry] of Object.entries(patch.providers)) {
          merged[id] = { ...((merged[id] as Record<string, unknown>) ?? {}), ...entry };
        }
        raw.agents.providers = merged;
        await writeFile(join(home, "config.json"), JSON.stringify(raw), "utf8");
        return { config: { providers: raw.agents.providers } };
      },
    },
  } as unknown as HostApi;
  return { api, calls };
}

test("isLegacyBridgeCommand recognizes only the exact v0.1.x bridge shape", () => {
  const dataDir = "C:/Users/u/.paseo/plugin-data/antigravity-accounts";
  const stable = bridgeCommand(dataDir, join(dataDir, "runtime", "agy-bridge.mjs"));
  assert.equal(isLegacyBridgeCommand(stable, dataDir, "win32"), true);
  // Legacy checkout-scoped bridge path is also ours.
  const checkout = bridgeCommand(dataDir, "C:/Users/u/.paseo/plugins/antigravity-accounts/uuid/checkout/runtime/agy-bridge.mjs");
  assert.equal(isLegacyBridgeCommand(checkout, dataDir, "win32"), true);
  // Windows dataDir comparison is case-insensitive.
  assert.equal(isLegacyBridgeCommand(stable, dataDir.toUpperCase(), "win32"), true);
  // User-custom values must never match.
  assert.equal(isLegacyBridgeCommand(["C:/custom/wrapper.exe", "acp"], dataDir, "win32"), false);
  assert.equal(isLegacyBridgeCommand(["agy", "acp"], dataDir, "win32"), false);
  assert.equal(isLegacyBridgeCommand(bridgeCommand("C:/other/data", join(dataDir, "runtime", "agy-bridge.mjs")), dataDir, "win32"), false);
  assert.equal(isLegacyBridgeCommand(["C:/node/node.exe", join(dataDir, "runtime", "other.mjs"), dataDir, "C:/agy/agy.exe", "acp"], dataDir, "win32"), false);
  assert.equal(isLegacyBridgeCommand(["C:/node/node.exe", join(dataDir, "runtime", "agy-bridge.mjs"), dataDir, "C:/other/tool.exe", "acp"], dataDir, "win32"), false);
  assert.equal(isLegacyBridgeCommand(["C:/node/node.exe", join(dataDir, "runtime", "agy-bridge.mjs"), dataDir, "C:/agy/agy.exe", "run"], dataDir, "win32"), false);
  assert.equal(isLegacyBridgeCommand(["C:/node/node.exe", join(dataDir, "runtime", "agy-bridge.mjs"), dataDir], dataDir, "win32"), false);
  assert.equal(isLegacyBridgeCommand(["C:/electron/Paseo.exe", join(dataDir, "runtime", "agy-bridge.mjs"), dataDir, "C:/agy/agy.exe", "acp"], dataDir, "win32"), false);
  // Linux shape.
  const linuxDir = "/home/u/.paseo/plugin-data/antigravity-accounts";
  assert.equal(isLegacyBridgeCommand(["/usr/bin/node", join(linuxDir, "runtime", "agy-bridge.mjs"), linuxDir, "/usr/bin/agy", "acp"], linuxDir, "linux"), true);
  assert.equal(isLegacyBridgeCommand(["/usr/bin/node", join(linuxDir, "runtime", "agy-bridge.mjs"), linuxDir, "/usr/bin/agy.exe", "acp"], linuxDir, "linux"), false);
});

test("findLegacyOverrideProviders scans every provider by shape without naming any executor", () => {
  const dataDir = "C:/data";
  const bridge = join(dataDir, "runtime", "agy-bridge.mjs");
  const providers: Record<string, { command?: unknown; enabled?: boolean }> = {
    antigravity: { command: bridgeCommand(dataDir, bridge), enabled: false },
    "another-executor": { command: bridgeCommand(dataDir, bridge) },
    codex: { command: ["codex", "--acp"] },
    custom: { command: ["C:/my/wrapper.exe", "acp"] },
    nocommand: { enabled: true },
  };
  assert.deepEqual(findLegacyOverrideProviders(providers, dataDir, "win32").sort(), ["another-executor", "antigravity"]);
  assert.deepEqual(findLegacyOverrideProviders(undefined, dataDir), []);
});

test("cleanup restores the original agy command, backs up the file first, and verifies the result", async () => {
  const { home, client, restore } = await fakeHome("legacy-clean-");
  try {
    const tail = [HOST_AGY, "acp", "--disable-telemetry"];
    const providers = {
      antigravity: { command: hostBridgeCommand(client.dataDir, join(client.dataDir, "runtime", "agy-bridge.mjs"), tail), enabled: false },
      "forms-executor": { command: hostBridgeCommand(client.dataDir, join(client.dataDir, "runtime", "agy-bridge.mjs"), tail), enabled: true },
    };
    await writeConfig(home, providers);
    const original = await readFile(join(home, "config.json"), "utf8");
    const { api, calls } = fakeApi(home);
    const hosted = new PaseoLocalClient({ serviceApi: api, env: { ...process.env, PASEO_HOME: home } });

    const result = await cleanupLegacyOverrides(hosted, { now: () => Date.UTC(2026, 11, 9, 1, 2, 3) });
    assert.equal(result.clean, true);
    assert.deepEqual(result.restored.sort(), ["antigravity", "forms-executor"]);
    assert.ok(result.backupPath);
    assert.equal(await readFile(result.backupPath!, "utf8"), original, "backup must hold the pre-cleanup file");
    assert.equal(calls.length, 1);
    const after = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    assert.deepEqual(after.agents.providers.antigravity.command, tail);
    assert.deepEqual(after.agents.providers["forms-executor"].command, tail);
    assert.equal(after.agents.providers.antigravity.enabled, false, "unrelated provider settings are preserved");
    assert.equal(after.agents.providers["forms-executor"].enabled, true);
    assert.equal(after.daemon.listen, "127.0.0.1:1");

    // Idempotent: a second run finds nothing and writes nothing new.
    const again = await cleanupLegacyOverrides(hosted);
    assert.equal(again.clean, true);
    assert.deepEqual(again.restored, []);
    assert.equal(again.backupPath, undefined);
    const backups = await readdir(join(client.dataDir, "config-backups"));
    assert.equal(backups.length, 1);
  } finally {
    await restore();
  }
});

test("cleanup never touches user-customized commands", async () => {
  const { home, client, restore } = await fakeHome("legacy-custom-");
  try {
    const custom = HOST_IS_WIN ? ["C:/my/wrapper.exe", "acp", "--flag"] : ["/opt/my/wrapper", "acp", "--flag"];
    await writeConfig(home, { antigravity: { command: custom } });
    const before = await readFile(join(home, "config.json"), "utf8");
    const { api, calls } = fakeApi(home);
    const hosted = new PaseoLocalClient({ serviceApi: api, env: { ...process.env, PASEO_HOME: home } });
    const result = await cleanupLegacyOverrides(hosted);
    assert.equal(result.clean, true);
    assert.deepEqual(result.restored, []);
    assert.equal(calls.length, 0);
    assert.equal(await readFile(join(home, "config.json"), "utf8"), before);
  } finally {
    await restore();
  }
});

test("cleanup falls back to the persisted file when the config RPC is unavailable", async () => {
  const { home, client, restore } = await fakeHome("legacy-fallback-");
  try {
    const tail = [HOST_AGY, "acp"];
    await writeConfig(home, { antigravity: { command: hostBridgeCommand(client.dataDir, join(client.dataDir, "runtime", "agy-bridge.mjs"), tail) } });
    const { api, calls } = fakeApi(home, { failGet: true });
    const hosted = new PaseoLocalClient({ serviceApi: api, env: { ...process.env, PASEO_HOME: home } });
    const result = await cleanupLegacyOverrides(hosted);
    assert.equal(result.clean, true);
    assert.deepEqual(result.restored, ["antigravity"]);
    assert.equal(calls.length, 1);
  } finally {
    await restore();
  }
});

test("missing or corrupt config never crashes and leaves wrap disabled", async () => {
  const { home, client, restore } = await fakeHome("legacy-missing-");
  try {
    const { api } = fakeApi(home, { failGet: true });
    const hosted = new PaseoLocalClient({ serviceApi: api, env: { ...process.env, PASEO_HOME: home } });
    const missing = await cleanupLegacyOverrides(hosted);
    assert.equal(missing.clean, false);
    assert.ok(missing.error);

    await mkdir(home, { recursive: true });
    await writeFile(join(home, "config.json"), "{corrupt", "utf8");
    const corrupt = await cleanupLegacyOverrides(hosted);
    assert.equal(corrupt.clean, false);
    assert.ok(corrupt.error);
  } finally {
    await restore();
  }
});

test("a rejected patch keeps the override effective and reports not-clean", async () => {
  const { home, client, restore } = await fakeHome("legacy-patchfail-");
  try {
    await writeConfig(home, { antigravity: { command: hostBridgeCommand(client.dataDir, join(client.dataDir, "runtime", "agy-bridge.mjs")) } });
    const before = await readFile(join(home, "config.json"), "utf8");
    const { api } = fakeApi(home, { failPatch: true });
    const hosted = new PaseoLocalClient({ serviceApi: api, env: { ...process.env, PASEO_HOME: home } });
    const result = await cleanupLegacyOverrides(hosted);
    assert.equal(result.clean, false);
    assert.ok(result.error);
    assert.ok(result.backupPath, "backup is still taken before the attempted write");
    assert.equal(await readFile(join(home, "config.json"), "utf8"), before);
  } finally {
    await restore();
  }
});

test("R228 fail-closed: without server.paseo config RPCs are unavailable; cleanup backs up and fails closed", { timeout: 20_000 }, async () => {
  const { home, restore } = await fakeHome("legacy-norpc-");
  try {
    // R228 removes the 0.22.4 own-loopback fallback: without `server.paseo` the config RPCs
    // reject before dialing. The unreachable override proves cleanup never tries to connect.
    class UnreachableClient extends PaseoLocalClient {
      async connect(): Promise<never> { throw new Error("daemon unreachable"); }
    }
    const unreachable = new UnreachableClient();
    await writeConfig(home, { antigravity: { command: hostBridgeCommand(unreachable.dataDir, join(unreachable.dataDir, "runtime", "agy-bridge.mjs")) } });
    // Detection falls back to the persisted file; the patch RPC is unavailable and must fail closed.
    const result = await cleanupLegacyOverrides(unreachable, {});
    assert.equal(result.clean, false);
    assert.ok(result.error);
    assert.ok(result.backupPath);
  } finally {
    await restore();
  }
});
