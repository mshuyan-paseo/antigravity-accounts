import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MANAGED_TOOLS_LINUX_PACKAGES,
  MANAGED_TOOLS_VERSION,
  ensureManagedToolsProvisioned,
} from "../server/bootstrap-tools.ts";
import { BackendError, managedToolsPaths } from "../server/managed-backend.ts";

test("ensureManagedToolsProvisioned rejects unsupported platforms and Linux architectures cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-boot-unsupported-"));
  try {
    for (const platform of ["darwin", "freebsd", "aix"] as NodeJS.Platform[]) {
      const paths = managedToolsPaths(dir, platform);
      await assert.rejects(
        () => ensureManagedToolsProvisioned(paths, { platform }),
        (err: unknown) => err instanceof BackendError && err.code === "CONFIGURATION",
      );
    }
    const linuxPaths = managedToolsPaths(dir, "linux");
    await assert.rejects(
      () => ensureManagedToolsProvisioned(linuxPaths, { platform: "linux", arch: "ia32" }),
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

async function provisionLinuxFixture(arch: "x64" | "arm64") {
  const dir = await mkdtemp(join(tmpdir(), `ag-boot-linux-${arch}-`));
  const paths = managedToolsPaths(dir, "linux");
  const fakeBin = Buffer.from(`mock-linux-antigravity-server-${arch}`);
  const binSha = createHash("sha256").update(fakeBin).digest("hex");
  const debBytes = Buffer.from(`mock-deb-package-${arch}`);
  const debSha = createHash("sha256").update(debBytes).digest("hex");
  let downloadedUrl = "";
  let downloads = 0;
  await ensureManagedToolsProvisioned(paths, {
    platform: "linux",
    arch,
    expectedDebSha256: debSha,
    expectedExeSha256: binSha,
    downloadDeb: async (url, dest) => {
      downloads += 1;
      downloadedUrl = url;
      await writeFile(dest, debBytes);
    },
    extractDeb: async (_deb, targetDir) => {
      const binDir = join(targetDir, "usr", "bin");
      await mkdir(binDir, { recursive: true });
      await writeFile(join(binDir, "antigravity-server"), fakeBin);
    },
    pickPort: async () => 18422,
  });
  return { dir, paths, fakeBin, binSha, debSha, downloadedUrl, downloads };
}

test("ensureManagedToolsProvisioned provisions Linux x64 binary, manifest, and strict loopback config from mocked .deb", async () => {
  const { dir, paths, fakeBin, binSha, downloadedUrl, downloads } = await provisionLinuxFixture("x64");
  try {
    assert.equal(downloads, 1);
    assert.equal(downloadedUrl, MANAGED_TOOLS_LINUX_PACKAGES.x64.url);
    assert.ok(paths.executable.endsWith("antigravity-server"));
    assert.ok(!paths.executable.endsWith(".exe"));
    assert.deepEqual(await readFile(paths.executable), fakeBin);

    const manifest = JSON.parse(await readFile(paths.manifest, "utf8")) as { version: string; sha256: string };
    assert.equal(manifest.version, MANAGED_TOOLS_VERSION);
    assert.equal(manifest.sha256, binSha);

    const cfg = JSON.parse(await readFile(paths.config, "utf8")) as {
      auto_refresh: boolean;
      proxy: { port: number; allow_lan_access: boolean; auth_mode: string; api_key: string; admin_password: string };
    };
    assert.equal(cfg.auto_refresh, false);
    assert.equal(cfg.proxy.port, 18422);
    assert.equal(cfg.proxy.allow_lan_access, false);
    assert.equal(cfg.proxy.auth_mode, "strict");
    assert.match(cfg.proxy.api_key, /^[a-f0-9]{64}$/);
    assert.match(cfg.proxy.admin_password, /^[a-f0-9]{64}$/);

    // Second invocation hits the fast-path and never re-downloads.
    await ensureManagedToolsProvisioned(paths, {
      platform: "linux",
      arch: "x64",
      downloadDeb: async () => {
        throw new Error("should not download when already provisioned");
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureManagedToolsProvisioned selects the arm64 .deb URL for Linux arm64 hosts", async () => {
  const { dir, paths, downloadedUrl } = await provisionLinuxFixture("arm64");
  try {
    assert.equal(downloadedUrl, MANAGED_TOOLS_LINUX_PACKAGES.arm64.url);
    assert.ok(paths.executable.endsWith("antigravity-server"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureManagedToolsProvisioned fails closed when the Linux .deb SHA-256 mismatches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-boot-linux-baddeb-"));
  try {
    const paths = managedToolsPaths(dir, "linux");
    await assert.rejects(
      () =>
        ensureManagedToolsProvisioned(paths, {
          platform: "linux",
          arch: "x64",
          expectedDebSha256: "f".repeat(64),
          downloadDeb: async (_url, dest) => {
            await writeFile(dest, Buffer.from("mock-deb"));
          },
          extractDeb: async () => {
            throw new Error("should not extract after SHA-256 mismatch");
          },
        }),
      (err: unknown) => err instanceof BackendError && err.code === "CONFIGURATION",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureManagedToolsProvisioned fails closed when the Linux .deb lacks antigravity-server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-boot-linux-nobin-"));
  try {
    const paths = managedToolsPaths(dir, "linux");
    const debBytes = Buffer.from("mock-deb");
    await assert.rejects(
      () =>
        ensureManagedToolsProvisioned(paths, {
          platform: "linux",
          arch: "x64",
          expectedDebSha256: createHash("sha256").update(debBytes).digest("hex"),
          downloadDeb: async (_url, dest) => {
            await writeFile(dest, debBytes);
          },
          extractDeb: async (_deb, targetDir) => {
            await mkdir(targetDir, { recursive: true });
          },
        }),
      (err: unknown) => err instanceof BackendError && err.code === "CONFIGURATION",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureManagedToolsProvisioned fails closed when the extracted Linux binary fails the exe SHA-256 override", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-boot-linux-badbin-"));
  try {
    const paths = managedToolsPaths(dir, "linux");
    const debBytes = Buffer.from("mock-deb");
    await assert.rejects(
      () =>
        ensureManagedToolsProvisioned(paths, {
          platform: "linux",
          arch: "arm64",
          expectedDebSha256: createHash("sha256").update(debBytes).digest("hex"),
          expectedExeSha256: "e".repeat(64),
          downloadDeb: async (_url, dest) => {
            await writeFile(dest, debBytes);
          },
          extractDeb: async (_deb, targetDir) => {
            const binDir = join(targetDir, "usr", "bin");
            await mkdir(binDir, { recursive: true });
            await writeFile(join(binDir, "antigravity-server"), Buffer.from("tampered"));
          },
        }),
      (err: unknown) => err instanceof BackendError && err.code === "CONFIGURATION",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
