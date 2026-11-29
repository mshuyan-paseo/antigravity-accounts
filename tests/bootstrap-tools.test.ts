import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MANAGED_TOOLS_VERSION,
  ensureManagedToolsProvisioned,
} from "../server/bootstrap-tools.ts";
import { BackendError, managedToolsPaths } from "../server/managed-backend.ts";

test("ensureManagedToolsProvisioned rejects non-Windows hosts cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-boot-nonwin-"));
  try {
    const paths = managedToolsPaths(dir);
    await assert.rejects(
      () => ensureManagedToolsProvisioned(paths, { platform: "linux" }),
      (err: unknown) => err instanceof BackendError && err.code === "CONFIGURATION",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureManagedToolsProvisioned provisions exe, manifest, and strict loopback config from mocked MSI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-boot-ok-"));
  try {
    const paths = managedToolsPaths(dir);
    const fakeExeBytes = Buffer.from("mock-antigravity-server-binary-content");
    const expectedSha = createHash("sha256").update(fakeExeBytes).digest("hex");

    let downloads = 0;
    await ensureManagedToolsProvisioned(paths, {
      platform: "win32",
      expectedExeSha256: expectedSha,
      downloadMsi: async (_url, dest) => {
        downloads += 1;
        await writeFile(dest, Buffer.from("msi-stub"));
      },
      extractMsi: async (_msi, targetDir) => {
        const nested = join(targetDir, "PFiles", "Antigravity Tools");
        await mkdir(nested, { recursive: true });
        await writeFile(join(nested, "antigravity-server.exe"), fakeExeBytes);
      },
      pickPort: async () => 18421,
    });

    assert.equal(downloads, 1);
    assert.deepEqual(await readFile(paths.executable), fakeExeBytes);

    const manifest = JSON.parse(await readFile(paths.manifest, "utf8")) as { version: string; sha256: string };
    assert.equal(manifest.version, MANAGED_TOOLS_VERSION);
    assert.equal(manifest.sha256, expectedSha);

    const cfg = JSON.parse(await readFile(paths.config, "utf8")) as {
      auto_refresh: boolean;
      startup_refresh: boolean;
      scheduled_warmup: { enabled: boolean };
      proxy: { port: number; api_key: string; admin_password: string; allow_lan_access: boolean; auth_mode: string };
    };
    assert.equal(cfg.auto_refresh, false);
    assert.equal(cfg.startup_refresh, false);
    assert.equal(cfg.scheduled_warmup.enabled, false);
    assert.equal(cfg.proxy.port, 18421);
    assert.equal(cfg.proxy.allow_lan_access, false);
    assert.equal(cfg.proxy.auth_mode, "strict");
    assert.match(cfg.proxy.api_key, /^[a-f0-9]{64}$/);
    assert.match(cfg.proxy.admin_password, /^[a-f0-9]{64}$/);
    assert.notEqual(cfg.proxy.admin_password, cfg.proxy.api_key);

    // Second invocation hits fast-path and never downloads or overwrites config.
    await ensureManagedToolsProvisioned(paths, {
      platform: "win32",
      expectedExeSha256: expectedSha,
      downloadMsi: async () => {
        throw new Error("should not download when already provisioned");
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureManagedToolsProvisioned fails closed when extracted binary fails SHA-256 check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-boot-badsha-"));
  try {
    const paths = managedToolsPaths(dir);
    await assert.rejects(
      () =>
        ensureManagedToolsProvisioned(paths, {
          platform: "win32",
          expectedExeSha256: "f".repeat(64),
          downloadMsi: async (_url, dest) => {
            await writeFile(dest, Buffer.from("msi-stub"));
          },
          extractMsi: async (_msi, targetDir) => {
            await mkdir(targetDir, { recursive: true });
            await writeFile(join(targetDir, "antigravity-server.exe"), Buffer.from("tampered"));
          },
        }),
      (err: unknown) => err instanceof BackendError && err.code === "CONFIGURATION",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
