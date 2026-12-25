import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isLoopbackPortAvailable, pickLoopbackPort } from "../server/bootstrap-tools.ts";
import { BackendError, backendAccountUnavailability, isCanonicalWin32Spelling, ManagedBackend, managedToolsPaths } from "../server/managed-backend.ts";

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

  // v0.7.0: fake children are EventEmitters without exitCode/pid semantics; inject a kill-based
  // terminate so production's SDK terminateProcess (real taskkill) never runs against fake pids.
  const terminate = async (child: { kill: () => boolean }) => {
    child.kill();
  };

  return { spawnProcess, terminate, cleanup };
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
    terminateProcess: fake.terminate,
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
    terminateProcess: fake.terminate,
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
    terminateProcess: fake.terminate,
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
    terminateProcess: fake.terminate,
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
    terminateProcess: fake.terminate,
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

test("5.0.4 probe, clear and health errors stay scoped and redact bodies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "backend-health-contract-"));
  const port = await pickLoopbackPort();
  await seedManagedDeployment(dir, port);
  const id = "11111111-1111-4111-8111-111111111111";
  const url = "https://accounts.google.com/account-verification";
  // Synthetic enterprise ACL rejection page (shape only; no real account data).
  const uberProxyHtml =
    "<!DOCTYPE html><html><head><title>ÜberProxy: Error 403</title></head>" +
    "<body><h1>ÜberProxy: Error 403</h1><p>You do not have access to the requested resource.</p>" +
    '<p>Denied by ACL. <a href="https://columbo403.corp.google.com/up403?acl_name=uberproxy&amp;srcip=203.0.113.7">details</a></p>' +
    "</body></html>";
  const structuredBan = JSON.stringify({
    error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "ACCOUNT_BANNED" }] },
  });
  const raw = {
    id, email: "owner@example.test", name: null, disabled: false, disabled_reason: null,
    disabled_at: null, proxy_disabled: true, proxy_disabled_reason: "VALIDATION_REQUIRED",
    validation_blocked: true, validation_blocked_reason: "VALIDATION_REQUIRED owner@example.test",
    validation_blocked_until: 1_800_000_000, validation_url: url,
    banned: false, ban_appeal_url: "https://support.google.com/accounts",
    quota: { is_forbidden: true, forbidden_reason: "VALIDATION_REQUIRED owner@example.test", quota_groups: null, models: [] },
  };
  let mode = "account_401";
  let clears = 0;
  let probes = 0;
  const backend = new ManagedBackend(dir, {
    adoptExisting: true, autoProvision: false,
    fetch: async (input, opts) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/accounts") return Response.json({ accounts: [raw] });
      if (path === "/api/proxy/test-model") {
        probes++;
        assert.equal(opts?.method, "POST");
        assert.deepEqual(JSON.parse(String(opts?.body)), { model: "gemini-3.8-flash-low", targetAccountId: id });
        if (mode === "uberproxy_html") {
          return Response.json({ success: false, account_id: id, status: 403, error: uberProxyHtml });
        }
        if (mode === "structured_ban") {
          return Response.json({ success: false, account_id: id, status: 403, error: structuredBan });
        }
        return Response.json({
          success: false, account_id: mode === "wrong_account" ? "another" : id, status: 403,
          error: JSON.stringify({ error: { details: [{ reason: "VALIDATION_REQUIRED", metadata: { validation_url: url } }] } }),
        });
      }
      if (path === "/api/accounts/" + id + "/clear-forbidden") {
        assert.equal(opts?.method, "POST");
        assert.equal(opts?.body, undefined);
        clears++;
        return clears === 1 ? new Response(null,{status:200})
          : Response.json({error:"Account has no active 403 or validation lock to clear"},{status:400});
      }
      assert.equal(path, "/api/accounts/" + id + "/quota");
      if (mode === "host_401") return new Response(null,{status:401});
      if (mode === "rate") return Response.json({ error: "VALIDATION_REQUIRED" },{status:429});
      if (mode === "rate_403") return Response.json({error:"RESOURCE_EXHAUSTED"},{status:403});
      if (mode === "oversize") return new Response("x".repeat(8192) + " VALIDATION_REQUIRED " + url,{status:403});
      if (mode === "negative_ban") return Response.json({ error: "Forbidden", banned:false },{status:403});
      if (mode === "uberproxy_html") return new Response(uberProxyHtml,{status:403});
      if (mode === "structured_ban") return new Response(structuredBan,{status:403});
      if (mode === "html_500") return new Response("<html><body>VALIDATION_REQUIRED</body></html>",{status:500});
      return Response.json({ error: "invalid_grant owner@example.test opaque-example-value" }, {status:401});
    },
    spawnProcess() { throw new Error("test fixture must not spawn"); },
  });
  try {
    const account = (await backend.listAccounts())[0]!;
    assert.equal(account.disabled, false);
    assert.equal(account.validationBlocked, true);
    assert.equal(account.validationBlockedUntil, 1_800_000_000_000);
    assert.equal(account.validationUrl, url);
    assert.equal(account.proxyDisabled, true);
    assert.equal(account.proxyDisabledReason, "VALIDATION_REQUIRED");
    assert.equal(account.quota?.automationRestricted, true);
    assert.equal(account.quota?.forbiddenReason, "VALIDATION_REQUIRED");
    assert.equal(backendAccountUnavailability(account)?.kind, "validation-required");
    const probe = await backend.probeAccount(id);
    assert.equal(probe?.kind, "validation-required");
    assert.equal(probe?.actionUrl, url);
    assert.equal(probes,1);
    await backend.clearAccountForbidden(id);
    await backend.clearAccountForbidden(id);
    assert.equal(clears,2);
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.unavailability?.kind === "needs-auth" && !/example\.test|opaque-example-value/.test(e.message));
    mode = "host_401";
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.httpStatus === 401 && e.unavailability === undefined);
    mode = "rate";
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.httpStatus === 429 && e.temporary && e.unavailability === undefined);
    mode = "rate_403";
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.httpStatus === 403 && e.temporary && e.failureKind === "RATE_LIMITED" && e.unavailability === undefined);
    // Contract fix (P1-A): a truncated non-structured 403 body is an observation failure,
    // never an account lock — the old "restricted" expectation fossilized the misdiagnosis.
    mode = "oversize";
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.code === "UNAVAILABLE" && e.httpStatus === 403 && e.temporary && e.unavailability === undefined);
    // Contract fix (P1-A): a bare 403 with a generic JSON error ("Forbidden", banned:false)
    // carries no account-level evidence and must not lock the account.
    mode = "negative_ban";
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.code === "UNAVAILABLE" && e.httpStatus === 403 && e.temporary && e.unavailability === undefined);
    // Regression (P1-A): the enterprise UberProxy 403 HTML page is a temporary observation
    // failure on both the quota read path and the diagnostic probe path.
    mode = "uberproxy_html";
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.code === "UNAVAILABLE" && e.httpStatus === 403 && e.temporary && e.unavailability === undefined);
    await assert.rejects(backend.probeAccount(id), (e: BackendError) =>
      e.code === "UNAVAILABLE" && e.httpStatus === 403 && e.temporary && e.unavailability === undefined);
    // Positive control (P1-A): structured account-level 403 evidence still locks.
    mode = "structured_ban";
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.code === "AUTHENTICATION" && e.httpStatus === 403 && e.unavailability?.kind === "banned");
    assert.equal((await backend.probeAccount(id))?.kind, "banned");
    // 5xx never locks, even when the body text mentions lock words.
    mode = "html_500";
    await assert.rejects(backend.fetchQuota(id), (e: BackendError) =>
      e.code === "UNAVAILABLE" && e.httpStatus === 500 && e.temporary && e.unavailability === undefined);
    mode = "wrong_account";
    await assert.rejects(backend.probeAccount(id), (e: BackendError) => e.code === "INVALID_RESPONSE");
  } finally {
    await backend.dispose();
    await rm(dir,{recursive:true,force:true});
  }
});

test("probe sandbox lockdown, 5xx and timeouts never attach an account lock; only explicit lock diagnoses do", async () => {
  const dir = await mkdtemp(join(tmpdir(), "managed-probe-invariant-"));
  const port = 43119;
  await seedManagedDeployment(dir, port);
  const id = "probe-invariant";
  let mode = "sandbox";
  const backend = new ManagedBackend(dir, {
    adoptExisting: true, autoProvision: false,
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/accounts") {
        return Response.json({ accounts: [{ id, email: "owner@example.test", name: null, disabled: false, quota: null }] });
      }
      assert.equal(path, "/api/proxy/test-model");
      if (mode === "sandbox") {
        return Response.json({ success: false, account_id: id, status: 403, error: "403 Sandbox Service Lockdown: diagnostic path restricted" });
      }
      if (mode === "server_error") {
        return Response.json({ success: false, account_id: id, status: 503, error: "upstream unavailable" });
      }
      if (mode === "validation") {
        return Response.json({
          success: false, account_id: id, status: 403,
          error: JSON.stringify({ error: { details: [{ reason: "VALIDATION_REQUIRED", metadata: { validation_url: "https://accounts.google.com/verify" } }] } }),
        });
      }
      return Response.json({ success: true, account_id: id });
    },
    spawnProcess() { throw new Error("test fixture must not spawn"); },
  });
  try {
    // Sandbox lockdown on the diagnostic path is inconclusive, never a lock.
    assert.equal(await backend.probeAccount(id), undefined);
    // 5xx surfaces as a temporary read failure without unavailability.
    mode = "server_error";
    await assert.rejects(backend.probeAccount(id), (e: BackendError) =>
      e.temporary && e.unavailability === undefined);
    // A timeout (aborted signal) is likewise lock-free.
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(backend.probeAccount(id, 15_000, controller.signal), (e: BackendError) =>
      e.code === "TIMEOUT" && e.unavailability === undefined);
    // Only an explicit real-lock diagnosis may mark the account.
    mode = "validation";
    const health = await backend.probeAccount(id);
    assert.equal(health?.kind, "validation-required");
    assert.equal(health?.actionUrl, "https://accounts.google.com/verify");
    mode = "success";
    assert.equal(await backend.probeAccount(id), undefined);
  } finally {
    await backend.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a crashed managed-server child is respawned on the next request (P2-F blind spot)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-mb-respawn-"));
  const preferredPort = await pickLoopbackPort();
  const { adminPassword } = await seedManagedDeployment(dir, preferredPort);
  const spawnedPorts: number[] = [];
  const children: Array<{ kill: () => boolean }> = [];
  const fake = createFakeSpawn({
    expectedToken: adminPassword,
    accounts: [{ id: "acct-respawn", email: "respawn@example.test" }],
    onSpawnPort: (p) => spawnedPorts.push(p),
  });
  const spawnProcess = ((cmd: string, args: readonly string[]) => {
    const child = (fake.spawnProcess as unknown as (c: string, a: readonly string[]) => { kill: () => boolean })(cmd, args);
    children.push(child);
    return child;
  }) as unknown as NonNullable<ConstructorParameters<typeof ManagedBackend>[1]>["spawnProcess"];
  const backend = new ManagedBackend(dir, { autoProvision: false, spawnProcess, terminateProcess: fake.terminate });
  try {
    const first = await backend.listAccounts();
    assert.equal(first[0]?.id, "acct-respawn");
    assert.deepEqual(spawnedPorts, [preferredPort]);
    // Simulate a crash: the child exits and releases the port. The existing close handler
    // must clear the cached config so the next request starts a fresh child (no manual reload).
    children[0]!.kill();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = await backend.listAccounts();
    assert.equal(second[0]?.id, "acct-respawn");
    assert.deepEqual(spawnedPorts, [preferredPort, preferredPort], "the next request respawns the child");
  } finally {
    await backend.dispose();
    await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("R114 F2: deployed data dir passes safe path validation and ManagedBackend starts (real 8.3 alias when the volume provides one, otherwise normal long path)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-r114-short-"));
  let backend: ManagedBackend | null = null;
  let fake: ReturnType<typeof createFakeSpawn> | null = null;
  try {
    if (process.platform === "win32") {
      const normalized = resolve(dir);
      const canonical = await realpath(dir);
      // W1 portability: never require a volume to generate 8.3 aliases. When the inherited TEMP
      // really is short (as on the main test PC), this same end-to-end start exercises the alias;
      // on volumes with 8.3 generation disabled it stays a valid ordinary-long-path start test.
      if (normalized.toLowerCase() !== canonical.toLowerCase()) {
        assert.match(normalized.toLowerCase(), /~\d/, "a differing realpath here must be a DOS 8.3 short alias");
      }
    }
    const preferredPort = await pickLoopbackPort();
    const { adminPassword } = await seedManagedDeployment(dir, preferredPort);
    fake = createFakeSpawn({
      expectedToken: adminPassword,
      accounts: [{ id: "acct-short-path", email: "short.path@example.test" }],
    });
    backend = new ManagedBackend(dir, {
      autoProvision: false,
      spawnProcess: fake.spawnProcess,
      terminateProcess: fake.terminate,
    });
    const accounts = await backend.listAccounts();
    assert.equal(accounts[0]?.id, "acct-short-path");
  } finally {
    if (backend) await backend.dispose();
    if (fake) await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("R114-r2 F2 W1: canonical spelling predicate covers DOS 8.3 aliases deterministically without relying on host TEMP", () => {
  const win = "win32" as const;
  assert.equal(isCanonicalWin32Spelling("C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\ag", "C:\\Users\\Administrator\\AppData\\Local\\Temp\\ag", win), true);
  assert.equal(isCanonicalWin32Spelling("c:\\users\\administrator\\temp\\AG", "C:\\Users\\ADMINISTRATOR\\Temp\\ag", win), true);
  assert.equal(isCanonicalWin32Spelling("C:\\PROGRA~1\\Common Files\\TOOL~1.EXE", "C:\\Program Files\\Common Files\\Tool Name.exe", win), true);
  assert.equal(isCanonicalWin32Spelling("\\\\?\\C:\\Users\\ADMINI~1\\ag", "C:\\Users\\Administrator\\ag", win), true);
  assert.equal(isCanonicalWin32Spelling("\\\\.\\C:\\Users\\Administrator\\ag", "C:\\Users\\Administrator\\ag", win), true);
  assert.equal(isCanonicalWin32Spelling("\\\\?\\UNC\\server\\share\\PROGRA~1\\ag", "\\\\server\\share\\Program Files\\ag", win), true);
  assert.equal(isCanonicalWin32Spelling("C:\\Users\\ADMINI~1\\Evil", "C:\\Users\\Administrator\\Other", win), false);
  assert.equal(isCanonicalWin32Spelling("C:\\data\\alpha", "D:\\data\\alpha", win), false);
  assert.equal(isCanonicalWin32Spelling("C:\\data\\alpha", "C:\\data\\beta", win), false);
  assert.equal(isCanonicalWin32Spelling("/tmp/alpha", "/tmp/ALPHA", "linux"), false);
  assert.equal(isCanonicalWin32Spelling("/tmp/alpha", "/tmp/alpha", "linux"), true);
});

test("R114 F2 security: symlinked/junction ancestors and reparse managed-tools dirs are still rejected", async () => {
  const base = await mkdtemp(join(tmpdir(), "ag-r114-reparse-"));
  let first: ManagedBackend | null = null;
  let second: ManagedBackend | null = null;
  try {
    const port = await pickLoopbackPort();
    const realPlugin = join(base, "real-plugin");
    await seedManagedDeployment(realPlugin, port);
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(realPlugin, join(base, "alias-plugin"), linkType);
    let spawned = false;
    const neverSpawn = (() => {
      spawned = true;
      throw new Error("managed backend must never spawn through a reparse point");
    }) as unknown as NonNullable<ConstructorParameters<typeof ManagedBackend>[1]>["spawnProcess"];

    first = new ManagedBackend(join(base, "alias-plugin"), { autoProvision: false, spawnProcess: neverSpawn });
    const aliasError = await first.ensureReady().then(() => null, (error: unknown) => error);
    assert.ok(aliasError instanceof BackendError, "a junction ancestor must be rejected with BackendError");
    assert.equal(aliasError.code, "CONFIGURATION");
    assert.match(aliasError.message, /unsafe managed-tools path/);
    assert.equal(spawned, false);
    await first.dispose();
    first = null;

    const nestedPlugin = join(base, "nested-plugin");
    await mkdir(nestedPlugin, { recursive: true });
    await symlink(join(realPlugin, "managed-tools"), join(nestedPlugin, "managed-tools"), linkType);
    second = new ManagedBackend(nestedPlugin, { autoProvision: false, spawnProcess: neverSpawn });
    const rootError = await second.ensureReady().then(() => null, (error: unknown) => error);
    assert.ok(rootError instanceof BackendError, "a junction at managed-tools itself must be rejected");
    assert.equal(rootError.code, "CONFIGURATION");
    assert.match(rootError.message, /unsafe managed-tools path/);
    assert.equal(spawned, false);
  } finally {
    if (first) await first.dispose();
    if (second) await second.dispose();
    await rm(base, { recursive: true, force: true });
  }
});

test("R114 F2 security: hard-linked deployment files remain rejected (nlink stays exactly 1)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-r114-hardlink-"));
  let backend: ManagedBackend | null = null;
  try {
    const port = await pickLoopbackPort();
    await seedManagedDeployment(dir, port);
    const paths = managedToolsPaths(dir);
    await link(paths.config, join(dir, "hardlinked-gui-config.json"));
    let spawned = false;
    const neverSpawn = (() => {
      spawned = true;
      throw new Error("managed backend must never spawn with a hard-linked config");
    }) as unknown as NonNullable<ConstructorParameters<typeof ManagedBackend>[1]>["spawnProcess"];
    backend = new ManagedBackend(dir, { autoProvision: false, spawnProcess: neverSpawn });
    const error = await backend.ensureReady().then(() => null, (reason: unknown) => reason);
    assert.ok(error instanceof BackendError, "nlink > 1 must still be rejected");
    assert.equal(error.code, "CONFIGURATION");
    assert.match(error.message, /unsafe managed-tools path/);
    assert.equal(spawned, false);
  } finally {
    if (backend) await backend.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
