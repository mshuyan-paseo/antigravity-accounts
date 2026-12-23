import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { promisify } from "node:util";
import { ensureStableBridgeFile } from "../server/runtime-paths.ts";
import { AGY_BRIDGE, LINUX_CRED_HELPER, PRIVATE_TEXT_REDACTION, WIN_CRED_HELPER } from "../server/runtime-assets.generated.ts";

const exec = promisify(execFile);

test("generated runtime source matches all three maintained assets", async () => {
  for (const [name, embedded] of [
    ["linux-cred-helper.py", LINUX_CRED_HELPER],
    ["WinCredHelper.cs", WIN_CRED_HELPER],
    ["agy-bridge.mjs", AGY_BRIDGE],
    ["private-text-redaction.mjs", PRIVATE_TEXT_REDACTION],
  ] as const) {
    const file = await readFile(new URL("../runtime/" + name, import.meta.url), "utf8");
    assert.equal(embedded, file.replace(/\r\n/g, "\n"), name);
  }
  await exec(process.execPath, [fileURLToPath(new URL("../scripts/embed-runtime.mjs", import.meta.url)), "--check"]);
});

test("stable bridge replaces old content, skips unchanged content, and recovers removed data directory", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "accounts-stage-"));
  try {
    const dir = join(tmp, "runtime");
    await mkdir(dir);
    const path = join(dir, "agy-bridge.mjs");
    await writeFile(path, "obsolete bridge");
    assert.equal(await ensureStableBridgeFile(tmp), path);
    assert.equal(await readFile(path, "utf8"), AGY_BRIDGE);
    assert.equal(await readFile(join(dir, "private-text-redaction.mjs"), "utf8"), PRIVATE_TEXT_REDACTION);
    const knownTime = new Date("2025-01-01T00:00:00Z");
    await utimes(path, knownTime, knownTime);
    await ensureStableBridgeFile(tmp);
    assert.equal((await stat(path)).mtimeMs, knownTime.getTime());
    await rm(dir, { recursive: true });
    assert.equal(await ensureStableBridgeFile(tmp), path);
    assert.equal(await readFile(path, "utf8"), AGY_BRIDGE);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("loaded runtime ignores the stale config after deleting its checkout", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "accounts-removed-checkout-"));
  try {
    const checkout = join(tmp, "checkout");
    const server = join(checkout, "server");
    const sharedDir = join(checkout, "shared");
    const runtime = join(checkout, "runtime");
    const dataDir = join(tmp, "plugin-data", "antigravity-accounts");
    await mkdir(server, { recursive: true });
    await mkdir(sharedDir, { recursive: true });
    await mkdir(runtime);
    // error-log.ts is wincred's redaction-funnel dependency (C2 convergence); the minimal
    // checkout must carry every module wincred.ts imports at load time.
    for (const name of ["wincred.ts", "credential-diagnostics.ts", "error-log.ts", "runtime-paths.ts", "runtime-assets.generated.ts"]) {
      await copyFile(new URL("../server/" + name, import.meta.url), join(server, name));
    }
    // 派单 144-A AG04：error-log 的脱敏权威改为共享模块，最小 checkout 必须同时携带它。
    await copyFile(new URL("../shared/private-text-redaction.ts", import.meta.url), join(sharedDir, "private-text-redaction.ts"));
    // 派单 152-B R59：wincred.ts 读取结构化凭据状态常量/类型的共享权威模块。
    await copyFile(new URL("../shared/credential-access.ts", import.meta.url), join(sharedDir, "credential-access.ts"));
    for (const name of ["linux-cred-helper.py", "WinCredHelper.cs", "agy-bridge.mjs", "private-text-redaction.mjs"]) {
      await writeFile(join(runtime, name), "obsolete checkout asset");
    }
    await writeFile(join(tmp, "config.json"), JSON.stringify({ plugins: { "antigravity-accounts": { path: checkout } } }));
    if (process.platform === "linux") {
      const home = join(tmp, ".gemini", "antigravity-cli");
      await mkdir(home, { recursive: true });
      await writeFile(join(home, "antigravity-oauth-token"), JSON.stringify({
        auth_method: "consumer", id_token_email: "fixture@example.test", token: { refresh_token: "fixture" },
      }), { mode: 0o600 });
    }

    const script = [
      'import assert from "node:assert/strict";',
      'import { access, readFile, rm } from "node:fs/promises";',
      "import {WinCredService} from " + JSON.stringify(pathToFileURL(join(server, "wincred.ts")).href) + ";",
      "import {ensureStableBridgeFile} from " + JSON.stringify(pathToFileURL(join(server, "runtime-paths.ts")).href) + ";",
      "import {AGY_BRIDGE, WIN_CRED_HELPER} from " + JSON.stringify(pathToFileURL(join(server, "runtime-assets.generated.ts")).href) + ";",
      "const dataDir = " + JSON.stringify(dataDir) + ";",
      "const checkout = " + JSON.stringify(checkout) + ";",
      "if (process.platform === 'linux') process.chdir(checkout);",
      "const creds = new WinCredService({dataDir});",
      "if (process.platform === 'linux') assert.equal(await creds.readEmail({force:true}), 'fixture@example.test');",
      "await rm(checkout, {recursive:true});",
      "await assert.rejects(access(checkout), {code:'ENOENT'});",
      "if (process.platform === 'linux') assert.equal(await creds.readEmail({force:true}), 'fixture@example.test');",
      `if (process.platform === "win32") {
        const exe = await creds.ensureCompiled();
        const source = exe.replace("wincred-helper-", "WinCredHelper-").slice(0, -4) + ".cs";
        assert.equal(await readFile(source, "utf8"), WIN_CRED_HELPER);
        assert.ok(Array.isArray(await creds.listAgyPids()));
      }`,
      "assert.equal(await readFile(await ensureStableBridgeFile(dataDir), 'utf8'), AGY_BRIDGE);",
    ].join("\n");
    await exec(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: tmp,
      env: {
        ...process.env, HOME: tmp, PASEO_HOME: tmp,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=" + join(tmp, "no-session-bus.sock"),
      },
    });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
