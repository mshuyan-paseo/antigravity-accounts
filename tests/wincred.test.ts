import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { safeStderrTail, subprocessFailure } from "../server/credential-diagnostics.ts";
import { WinCredError, WinCredService } from "../server/wincred.ts";
import { renameAtomic } from "../server/runtime-paths.ts";

/**
 * Dispatch 104-Rel-B follow-up: test provisioning overwrites the helper EXE through the same
 * bounded-retry atomic rename the server uses, so a transient Windows lock on a just-spawned
 * executable is retried instead of failing the test (tmp in same dir, rename, finally clean).
 */
async function replaceFileAtomic(target: string, content: Buffer): Promise<void> {
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content);
    await renameAtomic(tmp, target);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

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

    // R240 D-A1: positive TTL is 120s; one normal 30s tick no longer penetrates the cache.
    now += 30_000;
    assert.equal(await svc.readEmail(), "first@example.test");
    assert.equal(readCalls, 1);
    now = 1_000 + 119_999;
    assert.equal(await svc.readEmail(), "first@example.test");
    assert.equal(readCalls, 1);
    now = 1_000 + 120_000;
    assert.equal(await svc.readEmail(), "first@example.test");
    assert.equal(readCalls, 2);

    await assert.rejects(() => svc.writeAccount("relative.json", "invalid-uuid"), WinCredError);
    await assert.rejects(() => svc.writeAccount("relative.json", "11111111-1111-1111-1111-111111111111"), WinCredError);

    await svc.writeAccount(join(dir, "acct.json"), "11111111-1111-1111-1111-111111111111");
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
      () => svc.writeAccount(join(dir, "a.json"), "11111111-1111-1111-1111-111111111111"),
      (err: WinCredError) => err.code === "UNKNOWN_RESULT",
    );
    status = "incompatible-account";
    await assert.rejects(
      () => svc.writeAccount(join(dir, "a.json"), "11111111-1111-1111-1111-111111111111"),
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
    await rm(dirname(exe1), { recursive: true, force: true });
    await assert.rejects(access(exe1), { code: "ENOENT" });
    assert.ok(Array.isArray(await svc.listAgyPids()));
    await access(exe1);
  } finally {
    await rm(dir, { recursive: true, force: true });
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
    const svc = new WinCredService({
      dataDir: dir,
      platform: "linux",
      pythonPath: "definitely-not-a-real-python-binary-xyz",
    });
    await assert.rejects(
      () => svc.readEmail(),
      (err: WinCredError) => err.code === "CONFIGURATION" && /code=ENOENT/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("credential process diagnostics preserve only safe stderr and real failure metadata", () => {
  const unsafe = "test@example.com Bearer token_should_never_log refresh_token=fake-secret";
  const nativeLine = "credential-helper win32 Win32Exception win32=5";
  const stderr = (nativeLine + "\n").repeat(25) + unsafe + "\nPermission denied: " + unsafe;
  const tail = safeStderrTail(stderr);
  assert.ok(tail.length <= 500);
  assert.match(tail, /Win32Exception win32=5.*Permission denied/);
  assert.doesNotMatch(tail, /example|token_should|fake-secret/);
  assert.match(subprocessFailure({ code: "EACCES", stderr }, "read helper", 10_000), /code=EACCES/);
  assert.match(subprocessFailure({ code: 23, stderr }, "read helper", 10_000), /exit=23/);
  assert.match(subprocessFailure({ signal: "SIGTERM", killed: true }, "read helper", 10_000), /signal=SIGTERM timeout=10000ms/);
  assert.match(subprocessFailure({ signal: "SIGKILL" }, "read helper", 10_000), /signal=SIGKILL$/);
});

test("Windows helper replaces an unverified EXE and repairs one confirmed start failure", async () => {
  if (process.platform !== "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "wincred-repair-"));
  try {
    const svc = new WinCredService({ dataDir: dir });
    const exe = await svc.ensureCompiled();
    // Leave the original receipt in place and replace on disk with another valid executable.
    await replaceFileAtomic(exe, await readFile(process.execPath));
    assert.equal(await svc.ensureCompiled(), exe);
    const native = await readFile(exe);
    assert.notEqual(createHash("sha256").update(native).digest("hex"), createHash("sha256").update(await readFile(process.execPath)).digest("hex"));
    assert.ok(Array.isArray(await svc.listAgyPids()));

    // Simulate a file which passes the receipt check but Windows cannot spawn.
    const invalid = Buffer.from("not a Windows executable");
    await replaceFileAtomic(exe, invalid);
    await writeFile(exe + ".sha256", createHash("sha256").update(invalid).digest("hex"));
    assert.ok(Array.isArray(await svc.listAgyPids()), "read-only start failure must regenerate and retry");
    assert.ok((await readFile(exe)).length > invalid.length);

    // A write is never replayed, including a confirmed pre-spawn error.
    await replaceFileAtomic(exe, invalid);
    await writeFile(exe + ".sha256", createHash("sha256").update(invalid).digest("hex"));
    await assert.rejects(
      () => svc.writeAccount(join(dir, "nonexistent.json"), "11111111-1111-1111-1111-111111111111"),
      /stage=start action=write/,
    );
    assert.deepEqual(await readFile(exe), invalid);
    assert.ok(Array.isArray(await svc.listAgyPids()), "a later independent operation must repair the suspect helper");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Windows helper does not replay a write after a child exits with unknown outcome", async () => {
  if (process.platform !== "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "wincred-unknown-write-"));
  try {
    const svc = new WinCredService({ dataDir: dir });
    const exe = await svc.ensureCompiled();
    const fakeSource = join(dir, "write-exit.cs");
    const fakeExe = join(dir, "write-exit.exe");
    await writeFile(fakeSource, [
      "using System;", "using System.IO;", "class Program { static int Main(string[] args) {",
      'File.AppendAllText("attempts.txt", args[0] + "\\n");',
      'Console.Error.WriteLine("credential-helper win32 Win32Exception win32=5");',
      'Console.Error.WriteLine("Bearer synthetic-token sensitive@example.test"); return 17; } }',
    ].join("\n"));
    const csc = win32.join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await execFileAsync(csc, ["/nologo", "/out:" + fakeExe, fakeSource], { cwd: dir, windowsHide: true });
    const fakeContent = await readFile(fakeExe);
    await replaceFileAtomic(exe, fakeContent);
    await writeFile(exe + ".sha256", createHash("sha256").update(fakeContent).digest("hex"));
    const accountPath = join(dir, "private-argument-never-print.json");
    await assert.rejects(
      () => svc.writeAccount(accountPath, "11111111-1111-1111-1111-111111111111"),
      (err: WinCredError) => {
        assert.equal(err.code, "UNKNOWN_RESULT");
        assert.match(err.message, /stage=exit.*exit=17.*win32=5/);
        assert.doesNotMatch(err.message, /synthetic-token|sensitive@example.test|private-argument|11111111/i);
        return true;
      },
    );
    assert.equal(await readFile(join(dirname(exe), "attempts.txt"), "utf8"), "write\n");
    assert.deepEqual(await readFile(exe), fakeContent);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Windows helper distinguishes unavailable compiler from a compiled process exiting", async () => {
  if (process.platform !== "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "wincred-compiler-stage-"));
  try {
    const unavailable = new WinCredService({ dataDir: dir, compilerPath: join(dir, "missing.exe") });
    await assert.rejects(unavailable.ensureCompiled(), /stage=prepare action=compiler code=ENOENT/);
    const badCompiler = new WinCredService({ dataDir: dir, compilerPath: process.execPath });
    await assert.rejects(badCompiler.ensureCompiled(), (err: WinCredError) => {
      assert.equal(err.code, "CONFIGURATION");
      assert.match(err.message, /stage=compile processStage=exit exit=1/);
      assert.doesNotMatch(err.message, /nologo|CSHelper|WinCredHelper[.-]|tmp\.exe/);
      return true;
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R3: real csc.exe compiles WinCredHelper.cs and IsIsolatedApiProviderProcess excludes only antigravity-api processes", async () => {
  if (process.platform !== "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "wincred-r3-isolated-api-"));
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const helperSource = join(repoRoot, "runtime", "WinCredHelper.cs");
  const driverSource = join(dir, "TestDriver.cs");
  const vectorsPath = join(dir, "vectors.json");
  const driverExe = join(dir, "TestDriver.exe");
  try {
    const driverCode = [
      "using System;",
      "using System.Collections.Generic;",
      "using System.IO;",
      "using System.Reflection;",
      "using System.Text;",
      "using System.Web.Script.Serialization;",
      "",
      "internal static class TestDriver",
      "{",
      "  private static int Main(string[] args)",
      "  {",
      "    if (args.Length != 1)",
      "    {",
      "      Console.Error.WriteLine(\"missing vectors path\");",
      "      return 2;",
      "    }",
      "    var helperType = typeof(WinCredHelper);",
      "    var method = helperType.GetMethod(",
      "      \"IsIsolatedApiProviderProcess\",",
      "      BindingFlags.Static | BindingFlags.NonPublic",
      "    );",
      "    if (method == null)",
      "    {",
      "      Console.Error.WriteLine(\"missing WinCredHelper.IsIsolatedApiProviderProcess\");",
      "      return 3;",
      "    }",
      "    var serializer = new JavaScriptSerializer();",
      "    var raw = File.ReadAllText(args[0], Encoding.UTF8);",
      "    var items = serializer.DeserializeObject(raw) as object[];",
      "    if (items == null || items.Length == 0)",
      "    {",
      "      Console.Error.WriteLine(\"empty vectors\");",
      "      return 4;",
      "    }",
      "    var failures = new List<string>();",
      "    for (var i = 0; i < items.Length; i++)",
      "    {",
      "      var item = items[i] as Dictionary<string, object>;",
      "      var label = item[\"label\"] as string;",
      "      var cmd = item[\"commandLine\"] as string;",
      "      var expected = (bool)item[\"expected\"];",
      "      var actual = (bool)method.Invoke(null, new object[] { cmd });",
      "      if (actual != expected)",
      "      {",
      "        failures.Add(label + \": expected=\" + expected + \", actual=\" + actual);",
      "      }",
      "    }",
      "    if (failures.Count > 0)",
      "    {",
      "      Console.Error.WriteLine(string.Join(\"\\n\", failures.ToArray()));",
      "      return 5;",
      "    }",
      "    Console.Out.WriteLine(\"R3_WIN_OK:\" + items.Length);",
      "    return 0;",
      "  }",
      "}",
    ].join("\r\n");

    const vectors = [
      {
        label: "two-arg --app-data-dir antigravity-api",
        commandLine: "\"C:\\Program Files\\agy\\agy.exe\" acp --app-data-dir antigravity-api",
        expected: true,
      },
      {
        label: "two-arg --app_data_dir antigravity-api",
        commandLine: "agy.exe acp --app_data_dir antigravity-api",
        expected: true,
      },
      {
        label: "equals --app-data-dir=antigravity-api",
        commandLine: "agy.exe acp --app-data-dir=antigravity-api",
        expected: true,
      },
      {
        label: "equals --app_data_dir=antigravity-api",
        commandLine: "agy.exe acp --app_data_dir=antigravity-api",
        expected: true,
      },
      {
        label: "quoted value --app-data-dir \"antigravity-api\"",
        commandLine: "\"C:\\Program Files\\agy\\agy.exe\" --app-data-dir \"antigravity-api\"",
        expected: true,
      },
      {
        label: "equals quoted value --app-data-dir=\"antigravity-api\"",
        commandLine: "agy.exe --app-data-dir=\"antigravity-api\"",
        expected: true,
      },
      {
        label: "whole quoted equals token \"--app_data_dir=antigravity-api\"",
        commandLine: "agy.exe \"--app_data_dir=antigravity-api\"",
        expected: true,
      },
      {
        label: "case-insensitive flag and value",
        commandLine: "agy.exe --APP-DATA-DIR \"ANTIGRAVITY-API\"",
        expected: true,
      },
      {
        label: "case-insensitive equals form",
        commandLine: "agy.exe --App_Data_Dir=Antigravity-Api",
        expected: true,
      },
      {
        label: "default antigravity-cli protected",
        commandLine: "\"C:\\Program Files\\agy\\agy.exe\" acp --app-data-dir antigravity-cli",
        expected: false,
      },
      {
        label: "no --app-data-dir protected",
        commandLine: "\"C:\\Program Files\\agy\\agy.exe\" acp",
        expected: false,
      },
      {
        label: "empty command line protected",
        commandLine: "",
        expected: false,
      },
      {
        label: "null command line protected",
        commandLine: null,
        expected: false,
      },
      {
        label: "last value wins: api -> cli protected",
        commandLine: "agy.exe --app-data-dir antigravity-api --app-data-dir antigravity-cli",
        expected: false,
      },
      {
        label: "last value wins equals: api -> cli protected",
        commandLine: "agy.exe --app-data-dir=antigravity-api --app_data_dir=antigravity-cli",
        expected: false,
      },
      {
        label: "last value wins: cli -> api excluded",
        commandLine: "agy.exe --app-data-dir antigravity-cli --app-data-dir antigravity-api",
        expected: true,
      },
      {
        label: "last value wins mixed: cli -> api excluded",
        commandLine: "agy.exe --app-data-dir=antigravity-cli --app_data_dir \"antigravity-api\"",
        expected: true,
      },
      {
        label: "quoted path containing identical flag text protected",
        commandLine: "agy.exe --add-dir \"C:\\tmp\\--app-data-dir antigravity-api\"",
        expected: false,
      },
      {
        label: "escaped quotes inside quoted path protected",
        commandLine: "agy.exe --add-dir \"C:\\tmp\\foo \\\"--app-data-dir\\\" antigravity-api\"",
        expected: false,
      },
      {
        label: "even backslashes close quote before real flag",
        commandLine: "agy.exe --add-dir \"C:\\tmp\\\\\" --app-data-dir antigravity-api",
        expected: true,
      },
      {
        label: "prefix-similar value antigravity-api-other protected",
        commandLine: "agy.exe --app-data-dir antigravity-api-other",
        expected: false,
      },
      {
        label: "prefix-similar equals value protected",
        commandLine: "agy.exe --app-data-dir=antigravity-api-other",
        expected: false,
      },
      {
        label: "dangling trailing flag fails closed",
        commandLine: "agy.exe --app-data-dir antigravity-api --app-data-dir",
        expected: false,
      },
    ];

    await writeFile(driverSource, driverCode, "utf8");
    await writeFile(vectorsPath, JSON.stringify(vectors), "utf8");
    const csc = win32.join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await execFileAsync(
      csc,
      [
        "/nologo",
        "/target:exe",
        "/main:TestDriver",
        "/r:System.Web.Extensions.dll",
        "/r:System.Management.dll",
        "/out:" + driverExe,
        helperSource,
        driverSource,
      ],
      { cwd: dir, windowsHide: true, timeout: 25_000 },
    );
    const { stdout } = await execFileAsync(driverExe, [vectorsPath], {
      cwd: dir,
      windowsHide: true,
      timeout: 15_000,
    });
    assert.equal(stdout.trim(), `R3_WIN_OK:${vectors.length}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
