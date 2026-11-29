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

test("Real WinCredHelper.cs compiles once and reads credential + agy pids quickly (read-only)", async () => {
  if (process.platform !== "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "wincred-real-"));
  try {
    const svc = new WinCredService({ dataDir: dir });
    const exe1 = await svc.ensureCompiled();
    const exe2 = await svc.ensureCompiled();
    assert.equal(exe1, exe2);

    const t0 = performance.now();
    const email = await svc.readEmail({ force: true });
    const pids = await svc.listAgyPids();
    const elapsed = performance.now() - t0;
    assert.ok(email === null || email.includes("@"));
    assert.ok(Array.isArray(pids));
    assert.ok(elapsed < 3_000, `Expected fast execution, got ${elapsed}ms`);

    // Verify WinCredHelper.exe also gracefully rejects invalid CLI arguments without touching credentials.
    const { stdout: badOut } = await execFileAsync(exe1, ["write", "relative.json", "not-a-uuid"], {
      cwd: dirname(exe1),
      windowsHide: true,
    });
    assert.equal(JSON.parse(badOut.trim()).status, "invalid-input");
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
      const email = await svc.readEmail({ force: true });
      assert.ok(email === null || email.includes("@"));
    }
  } finally {
    await rm(fakeHome, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});
