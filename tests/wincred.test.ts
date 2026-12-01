import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { resolveRuntimeFile } from "../server/runtime-paths.ts";
import { WinCredError, WinCredService } from "../server/wincred.ts";

const execFileAsync = promisify(execFile);

test("WinCredService caches readEmail, invalidates on write, and validates inputs", async () => {
  let now = 1_000;
  let readCalls = 0;
  let storedEmail: string | null = "first@example.test";
  const dir = await mkdtemp(join(tmpdir(), "wincred-mock-"));
  try {
    const svc = new WinCredService({
      dataDir: dir,
      now: () => now,
      runner: {
        async run(args, op) {
          if (op === "read") {
            readCalls++;
            return storedEmail ? JSON.stringify({ status: "ok", email: storedEmail }) : JSON.stringify({ status: "not-found" });
          }
          if (op === "write") {
            assert.equal(args[0], "write");
            storedEmail = "second@example.test";
            return JSON.stringify({ status: "verified" });
          }
          return JSON.stringify({ status: "ok", pids: [101, 202] });
        },
      },
    });

    assert.equal(await svc.readEmail(), "first@example.test");
    assert.equal(await svc.readEmail(), "first@example.test");
    assert.equal(readCalls, 1);

    now += 20_000;
    assert.equal(await svc.readEmail(), "first@example.test");
    assert.equal(readCalls, 2);

    await assert.rejects(() => svc.writeAccount("relative.json", "invalid-uuid"), WinCredError);
    await assert.rejects(() => svc.writeAccount("relative.json", "11111111-1111-1111-1111-111111111111"), WinCredError);

    await svc.writeAccount("C:\\temp\\acct.json", "11111111-1111-1111-1111-111111111111");
    assert.equal(await svc.readEmail(), "second@example.test");
    assert.deepEqual(await svc.listAgyPids(), [101, 202]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("WinCredService maps credential write errors accurately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wincred-err-"));
  try {
    let status = "unknown-result";
    const svc = new WinCredService({
      dataDir: dir,
      runner: {
        async run(_args, op) {
          if (op === "read") return JSON.stringify({ status: "not-found" });
          return JSON.stringify({ status });
        },
      },
    });
    assert.equal(await svc.readEmail({ force: true }), null);

    await assert.rejects(
      () => svc.writeAccount("C:\\temp\\a.json", "11111111-1111-1111-1111-111111111111"),
      (err: WinCredError) => err.code === "UNKNOWN_RESULT",
    );
    status = "incompatible-account";
    await assert.rejects(
      () => svc.writeAccount("C:\\temp\\a.json", "11111111-1111-1111-1111-111111111111"),
      (err: WinCredError) => err.code === "CONFIGURATION",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Real WinCredHelper.cs compiles once and rejects invalid CLI args without touching credentials", async () => {
  if (process.platform !== "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "wincred-real-"));
  try {
    const svc = new WinCredService({ dataDir: dir });
    const exe1 = await svc.ensureCompiled();
    const exe2 = await svc.ensureCompiled();
    assert.equal(exe1, exe2);
    assert.ok(exe1.endsWith(".exe"));

    // Invalid CLI arguments are rejected without reading or writing the real credential store.
    const { stdout: badOut } = await execFileAsync(exe1, ["write", "relative.json", "not-a-uuid"], {
      cwd: dirname(exe1),
      windowsHide: true,
    });
    assert.equal(JSON.parse(badOut.trim()).status, "invalid-input");
    const { stdout: badOut2 } = await execFileAsync(exe1, ["bogus-command"], {
      cwd: dirname(exe1),
      windowsHide: true,
    });
    assert.equal(JSON.parse(badOut2.trim()).status, "invalid-input");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveRuntimeFile resolves WinCredHelper.cs via Paseo config.json plugin path even under custom paseoHome", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "paseo-home-"));
  const dataDir = await mkdtemp(join(tmpdir(), "wincred-cfg-"));
  try {
    const repoPluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
    await mkdir(fakeHome, { recursive: true });
    await writeFile(join(fakeHome, "config.json"), `\uFEFF${JSON.stringify({
      plugins: { "antigravity-accounts": { path: repoPluginRoot, enabled: true } },
    })}`);

    const resolvedBridge = await resolveRuntimeFile("agy-bridge.mjs", fakeHome);
    assert.ok(resolvedBridge.toLowerCase().endsWith("agy-bridge.mjs"));

    // Simulate Paseo CJS plugin bundle where import.meta.url is undefined!
    const resolvedCjs = await resolveRuntimeFile("WinCredHelper.cs", { paseoHome: fakeHome, importMetaUrl: null });
    assert.ok(resolvedCjs.toLowerCase().endsWith("wincredhelper.cs"));

    if (process.platform === "win32") {
      const svc = new WinCredService({ dataDir, paseoHome: fakeHome });
      const exe = await svc.ensureCompiled();
      assert.ok(exe.endsWith(".exe"));
    }
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("WinCredService on Linux validates POSIX absolute paths and maps the helper protocol", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wincred-linux-"));
  const accountId = "11111111-1111-1111-1111-111111111111";
  const posixAccountPath = `/home/u/.paseo/plugin-data/antigravity-accounts/managed-tools/data/accounts/${accountId}.json`;
  try {
    let storedEmail: string | null = "linux@example.test";
    const svc = new WinCredService({
      dataDir: dir,
      platform: "linux",
      runner: {
        async run(args, op) {
          if (op === "read") {
            return storedEmail
              ? JSON.stringify({ status: "ok", email: storedEmail })
              : JSON.stringify({ status: "not-found" });
          }
          if (op === "write") {
            assert.equal(args[0], "write");
            assert.equal(args[1], posixAccountPath);
            assert.equal(args[2], accountId);
            storedEmail = "second@example.test";
            return JSON.stringify({ status: "verified" });
          }
          return JSON.stringify({ status: "ok", pids: [7, 42] });
        },
      },
    });

    assert.equal(await svc.readEmail({ force: true }), "linux@example.test");
    await assert.rejects(
      () => svc.writeAccount("relative.json", accountId),
      (err: WinCredError) => err.code === "INVALID_INPUT",
    );
    await assert.rejects(
      () => svc.writeAccount("C:\\temp\\a.json", accountId),
      (err: WinCredError) => err.code === "INVALID_INPUT",
    );
    await svc.writeAccount(posixAccountPath, accountId);
    assert.equal(await svc.readEmail({ force: true }), "second@example.test");
    assert.deepEqual(await svc.listAgyPids(), [7, 42]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("WinCredService on Linux fails closed when python3 is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wincred-linux-nopy-"));
  try {
    const repoHelper = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime", "linux-cred-helper.py");
    const svc = new WinCredService({
      dataDir: dir,
      platform: "linux",
      sourcePath: repoHelper,
      pythonPath: "definitely-not-a-real-python-binary-xyz",
    });
    await assert.rejects(
      () => svc.ensureCompiled(),
      (err: WinCredError) => err.code === "CONFIGURATION",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
