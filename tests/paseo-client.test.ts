import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isAntigravityProvider, PaseoLocalClient, resolveDefaultAgyExecutable, type HostApi } from "../server/paseo-client.ts";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";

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
    const staged = await ensureStableBridgeFile(dataDir, { paseoHome: fakeHome, importMetaUrl: null });
    assert.match(staged, /plugin-data[\\/]antigravity-accounts[\\/]runtime[\\/]agy-bridge\.mjs$/i);
    assert.equal(await readFile(staged, "utf8"), "console.log('bridge-v1');\n");

    // Simulate missing config override: resolveDefaultAgyExecutable locates agy.exe under LOCALAPPDATA.
    const fakeLocalAppData = join(fakeHome, "LocalAppData");
    const fakeAgy = join(fakeLocalAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.exe");
    await mkdir(join(fakeLocalAppData, "Programs", "Antigravity", "resources", "app", "bin"), { recursive: true });
    await writeFile(fakeAgy, "stub-exe", "utf8");
    const found = await resolveDefaultAgyExecutable({ env: { LOCALAPPDATA: fakeLocalAppData }, wherePaths: [] });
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
