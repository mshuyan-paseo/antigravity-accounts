import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isLoopbackPortAvailable, pickLoopbackPort } from "../server/bootstrap-tools.ts";
import { ManagedBackend, managedToolsPaths } from "../server/managed-backend.ts";

async function seedManagedDeployment(
  pluginDataDir: string,
  port: number,
): Promise<{ apiKey: string; adminPassword: string }> {
  const paths = managedToolsPaths(pluginDataDir);
  await mkdir(paths.accountsDir, { recursive: true });
  const fakeBinary = Buffer.from("fake-antigravity-server-binary");
  const sha256 = createHash("sha256").update(fakeBinary).digest("hex");
  await writeFile(paths.executable, fakeBinary);
  await writeFile(paths.manifest, JSON.stringify({ version: "5.0.4", sha256 }, null, 2), "utf8");

  const apiKey = randomBytes(32).toString("hex");
  const adminPassword = randomBytes(32).toString("hex");
  await writeFile(
    paths.config,
    JSON.stringify(
      {
        auto_refresh: false,
        startup_refresh: false,
        scheduled_warmup: { enabled: false },
        proxy: {
          enabled: true,
          allow_lan_access: false,
          auth_mode: "strict",
          port,
          api_key: apiKey,
          admin_password: adminPassword,
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  return { apiKey, adminPassword };
}

function createFakeSpawn(options: {
  expectedToken: string;
  accounts?: Array<{ id: string; email: string }>;
  onSpawnPort?: (port: number) => void;
}) {
  const servers: HttpServer[] = [];
  const spawnProcess = ((_cmd: string, args: readonly string[]) => {
    const portIdx = args.indexOf("--port");
    const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0;
    options.onSpawnPort?.(port);

    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      kill: () => boolean;
    };
    child.pid = 42000 + (servers.length + 1);

    const srv = createHttpServer((req, res) => {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${options.expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.url === "/api/accounts") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accounts: (options.accounts ?? []).map((a) => ({
              id: a.id,
              email: a.email,
              name: a.id,
              disabled: false,
              quota: null,
            })),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(srv);

    srv.once("error", () => {
      child.emit("error", new Error("listen failed"));
      child.emit("close", 1, null);
    });
    srv.listen(port, "127.0.0.1");

    child.kill = () => {
      srv.closeAllConnections?.();
      srv.close(() => {
        child.emit("close", 0, null);
      });
      return true;
    };

    return child as never;
  }) as unknown as NonNullable<ConstructorParameters<typeof ManagedBackend>[1]>["spawnProcess"];

  const cleanup = async () => {
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolveClose) => {
            if (!srv.listening) return resolveClose();
            srv.closeAllConnections?.();
            srv.close(() => resolveClose());
          }),
      ),
    );
  };

  return { spawnProcess, cleanup };
}

test("ManagedBackend starts on preferred port when free and keeps gui_config.json intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-mb-free-"));
  const preferredPort = await pickLoopbackPort();
  const { apiKey, adminPassword } = await seedManagedDeployment(dir, preferredPort);
  const spawnedPorts: number[] = [];
  const fake = createFakeSpawn({
    expectedToken: adminPassword,
    accounts: [{ id: "acct-1", email: "user1@example.test" }],
    onSpawnPort: (p) => spawnedPorts.push(p),
  });
  const backend = new ManagedBackend(dir, {
    autoProvision: false,
    spawnProcess: fake.spawnProcess,
  });

  try {
    const accounts = await backend.listAccounts();
    assert.deepEqual(spawnedPorts, [preferredPort]);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.email, "user1@example.test");

    const cfg = JSON.parse(await readFile(managedToolsPaths(dir).config, "utf8")) as {
      proxy: { port: number; api_key: string; admin_password: string };
    };
    assert.equal(cfg.proxy.port, preferredPort);
    assert.equal(cfg.proxy.api_key, apiKey);
    assert.equal(cfg.proxy.admin_password, adminPassword);
  } finally {
    await backend.dispose();
    await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("ManagedBackend falls back to a free port and updates gui_config.json when external HTTP 401 occupies preferred port", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-mb-http401-"));
  const blocker = createHttpServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolveListen) => blocker.listen(0, "127.0.0.1", () => resolveListen()));
  const occupiedPort = (blocker.address() as { port: number }).port;
  assert.equal(await isLoopbackPortAvailable(occupiedPort), false);

  const { apiKey, adminPassword } = await seedManagedDeployment(dir, occupiedPort);
  const spawnedPorts: number[] = [];
  const fake = createFakeSpawn({
    expectedToken: adminPassword,
    accounts: [
      { id: "acct-1", email: "user1@example.test" },
      { id: "acct-2", email: "user2@example.test" },
    ],
    onSpawnPort: (p) => spawnedPorts.push(p),
  });
  const backend = new ManagedBackend(dir, {
    autoProvision: false,
    portWaitAttempts: 2,
    portWaitIntervalMs: 15,
    spawnProcess: fake.spawnProcess,
  });

  try {
    const accounts = await backend.listAccounts();
    assert.equal(spawnedPorts.length, 1);
    const fallbackPort = spawnedPorts[0]!;
    assert.notEqual(fallbackPort, occupiedPort);
    assert.notEqual(fallbackPort, 7897);
    assert.equal(accounts.length, 2);

    const cfg = JSON.parse(await readFile(managedToolsPaths(dir).config, "utf8")) as {
      proxy: {
        port: number;
        api_key: string;
        admin_password: string;
        allow_lan_access: boolean;
        auth_mode: string;
      };
    };
    assert.equal(cfg.proxy.port, fallbackPort);
    assert.equal(cfg.proxy.api_key, apiKey);
    assert.equal(cfg.proxy.admin_password, adminPassword);
    assert.equal(cfg.proxy.allow_lan_access, false);
    assert.equal(cfg.proxy.auth_mode, "strict");
  } finally {
    await backend.dispose();
    await fake.cleanup();
    await new Promise<void>((resolveClose) => {
      blocker.closeAllConnections?.();
      blocker.close(() => resolveClose());
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("ManagedBackend detects silent non-HTTP TCP listener on preferred port and switches to a free port", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-mb-tcp-"));
  const tcpBlocker: NetServer = createNetServer((socket) => {
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolveListen) => tcpBlocker.listen(0, "127.0.0.1", () => resolveListen()));
  const occupiedPort = (tcpBlocker.address() as { port: number }).port;

  const { adminPassword } = await seedManagedDeployment(dir, occupiedPort);
  const spawnedPorts: number[] = [];
  const fake = createFakeSpawn({
    expectedToken: adminPassword,
    accounts: [{ id: "acct-tcp", email: "tcp@example.test" }],
    onSpawnPort: (p) => spawnedPorts.push(p),
  });
  const backend = new ManagedBackend(dir, {
    autoProvision: false,
    portWaitAttempts: 2,
    portWaitIntervalMs: 15,
    spawnProcess: fake.spawnProcess,
  });

  try {
    const accounts = await backend.listAccounts();
    assert.equal(spawnedPorts.length, 1);
    assert.notEqual(spawnedPorts[0], occupiedPort);
    assert.equal(accounts[0]?.id, "acct-tcp");
  } finally {
    await backend.dispose();
    await fake.cleanup();
    await new Promise<void>((resolveClose) => tcpBlocker.close(() => resolveClose()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("ManagedBackend reuses preferred port if transient reload holder releases within grace window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-mb-grace-"));
  const transientBlocker = createNetServer();
  await new Promise<void>((resolveListen) => transientBlocker.listen(0, "127.0.0.1", () => resolveListen()));
  const preferredPort = (transientBlocker.address() as { port: number }).port;

  const { adminPassword } = await seedManagedDeployment(dir, preferredPort);
  const spawnedPorts: number[] = [];
  let pickPortCalls = 0;
  const fake = createFakeSpawn({
    expectedToken: adminPassword,
    accounts: [{ id: "acct-grace", email: "grace@example.test" }],
    onSpawnPort: (p) => spawnedPorts.push(p),
  });
  const backend = new ManagedBackend(dir, {
    autoProvision: false,
    portWaitAttempts: 20,
    portWaitIntervalMs: 30,
    pickPort: async () => {
      pickPortCalls += 1;
      return await pickLoopbackPort([preferredPort]);
    },
    spawnProcess: fake.spawnProcess,
  });

  const releaseTimer = setTimeout(() => {
    transientBlocker.close();
  }, 80);

  try {
    const accounts = await backend.listAccounts();
    assert.equal(pickPortCalls, 0);
    assert.deepEqual(spawnedPorts, [preferredPort]);
    assert.equal(accounts[0]?.id, "acct-grace");
  } finally {
    clearTimeout(releaseTimer);
    await backend.dispose();
    await fake.cleanup();
    await new Promise<void>((resolveClose) => {
      if (!transientBlocker.listening) return resolveClose();
      transientBlocker.close(() => resolveClose());
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("ManagedBackend adopts existing authenticated backend on preferred port without spawning or rotating port", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-mb-adopt-"));
  const preferredPort = await pickLoopbackPort();
  const { adminPassword } = await seedManagedDeployment(dir, preferredPort);

  const existingServer = createHttpServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${adminPassword}`) {
      res.writeHead(401);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accounts: [{ id: "acct-adopted", email: "adopted@example.test", disabled: false, quota: null }] }));
  });
  await new Promise<void>((resolveListen) => existingServer.listen(preferredPort, "127.0.0.1", () => resolveListen()));

  let spawnCount = 0;
  const backend = new ManagedBackend(dir, {
    adoptExisting: true,
    autoProvision: false,
    spawnProcess: (() => {
      spawnCount += 1;
      throw new Error("should not spawn when adoptExisting succeeds");
    }) as never,
  });

  try {
    const accounts = await backend.listAccounts();
    assert.equal(spawnCount, 0);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.id, "acct-adopted");
  } finally {
    await backend.dispose();
    await new Promise<void>((resolveClose) => {
      existingServer.closeAllConnections?.();
      existingServer.close(() => resolveClose());
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test("managedToolsPaths selects the platform-specific server executable name", () => {
  const dir = join(tmpdir(), "ag-paths-probe");
  assert.ok(managedToolsPaths(dir, "win32").executable.endsWith("antigravity-server.exe"));
  const linuxExe = managedToolsPaths(dir, "linux").executable;
  assert.ok(linuxExe.endsWith("antigravity-server"));
  assert.ok(!linuxExe.endsWith(".exe"));
});

test("ManagedBackend starts a Linux-named deployment via injected spawn and keeps strict loopback config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-mb-linux-"));
  const paths = managedToolsPaths(dir, "linux");
  const preferredPort = await pickLoopbackPort();
  await mkdir(paths.accountsDir, { recursive: true });
  const fakeBinary = Buffer.from("fake-linux-antigravity-server");
  const sha256 = createHash("sha256").update(fakeBinary).digest("hex");
  await writeFile(paths.executable, fakeBinary);
  await writeFile(paths.manifest, JSON.stringify({ version: "5.0.4", sha256 }, null, 2), "utf8");
  const apiKey = randomBytes(32).toString("hex");
  const adminPassword = randomBytes(32).toString("hex");
  await writeFile(
    paths.config,
    JSON.stringify(
      {
        auto_refresh: false,
        startup_refresh: false,
        scheduled_warmup: { enabled: false },
        proxy: {
          enabled: true,
          allow_lan_access: false,
          auth_mode: "strict",
          port: preferredPort,
          api_key: apiKey,
          admin_password: adminPassword,
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  const spawnedPorts: number[] = [];
  const fake = createFakeSpawn({
    expectedToken: adminPassword,
    accounts: [{ id: "acct-linux", email: "linux@example.test" }],
    onSpawnPort: (p) => spawnedPorts.push(p),
  });
  const backend = new ManagedBackend(dir, {
    platform: "linux",
    autoProvision: false,
    spawnProcess: fake.spawnProcess,
  });

  try {
    assert.ok(backend.paths.executable.endsWith("antigravity-server"));
    assert.ok(!backend.paths.executable.endsWith(".exe"));
    const accounts = await backend.listAccounts();
    assert.deepEqual(spawnedPorts, [preferredPort]);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.email, "linux@example.test");
  } finally {
    await backend.dispose();
    await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});
