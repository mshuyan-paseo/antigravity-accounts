import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { execCommand } from "@getpaseo/plugin/server";
import { BackendError, managedToolsPaths } from "./managed-backend.ts";
import { renameAtomic } from "./runtime-paths.ts";

export const MANAGED_TOOLS_VERSION = "5.0.4";
export const MANAGED_TOOLS_MSI_URL =
  "https://github.com/lbjlaq/Antigravity-Manager/releases/download/v5.0.4/Antigravity.Tools_5.0.4_x64_en-US.msi";
export const MANAGED_TOOLS_EXE_SHA256 =
  "e07cb502df94933639c851c33e5db3e3509c5ab0fb9b40c41791a57fad679ba1";

/**
 * Official v5.0.4 Linux `.deb` packages (same release as the Windows MSI). The SHA-256 values
 * verify the downloaded package; the extracted `antigravity-server` binary hash is recorded in
 * `deployment.json` for runtime verification. `dpkg-deb -x` extracts without root privileges.
 */
export const MANAGED_TOOLS_LINUX_PACKAGES: Readonly<Record<"x64" | "arm64", { url: string; sha256: string }>> = {
  x64: {
    url: "https://github.com/lbjlaq/Antigravity-Manager/releases/download/v5.0.4/Antigravity.Tools_5.0.4_amd64.deb",
    sha256: "2914c8956df0be3c8238ef3dcbf5960b118c614ce3e17f2f1375673e25ed613f",
  },
  arm64: {
    url: "https://github.com/lbjlaq/Antigravity-Manager/releases/download/v5.0.4/Antigravity.Tools_5.0.4_arm64.deb",
    sha256: "62f06c003222e07da764cdf3a44ea34f2f0e0d605ae1539ed4b877a342616d03",
  },
};

const MAX_PACKAGE_BYTES = 150 * 1024 * 1024;
const BLOCKED_PORTS = new Set([7897]);

const inFlightProvision = new Map<string, Promise<void>>();

export interface BootstrapToolsOptions {
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  expectedExeSha256?: string;
  expectedDebSha256?: string;
  downloadMsi?: (url: string, destPath: string) => Promise<void>;
  extractMsi?: (msiPath: string, targetDir: string) => Promise<void>;
  downloadDeb?: (url: string, destPath: string) => Promise<void>;
  extractDeb?: (debPath: string, targetDir: string) => Promise<void>;
  pickPort?: () => Promise<number>;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex").toLowerCase();
}

export async function atomicWriteFile(destPath: string, content: string): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, "utf8");
    await renameAtomic(tmp, destPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function downloadPackage(url: string, destPath: string, kind: "MSI" | ".deb"): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  timer.unref?.();
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "paseo-antigravity-accounts" },
    });
    if (!response.ok || !response.body) {
      throw new BackendError("UNAVAILABLE", {
        temporary: response.status === 429 || response.status >= 500,
        detail: `Failed to download managed-tools ${kind} (HTTP ${response.status})`,
      });
    }
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_PACKAGE_BYTES) {
      throw new BackendError("CONFIGURATION", { detail: `managed-tools ${kind} exceeds size limit` });
    }
    let received = 0;
    const reader = Readable.fromWeb(response.body as never);
    const writer = createWriteStream(destPath);
    reader.on("data", (chunk: Buffer) => {
      received += chunk.byteLength;
      if (received > MAX_PACKAGE_BYTES) {
        reader.destroy(new BackendError("CONFIGURATION", { detail: `managed-tools ${kind} exceeds size limit` }));
      }
    });
    await pipeline(reader, writer);
  } finally {
    clearTimeout(timer);
  }
}

async function defaultDownloadMsi(url: string, destPath: string): Promise<void> {
  await downloadPackage(url, destPath, "MSI");
}

async function defaultDownloadDeb(url: string, destPath: string): Promise<void> {
  await downloadPackage(url, destPath, ".deb");
}

async function defaultExtractMsi(msiPath: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const msiexec = join(systemRoot, "System32", "msiexec.exe");
  // v0.7.0: SDK execCommand keeps windowsHide/timeout semantics and quotes the TARGETDIR argv safely.
  await execCommand(msiexec, ["/a", resolve(msiPath), "/qn", `TARGETDIR=${resolve(targetDir)}`], {
    cwd: resolve(targetDir),
    timeout: 120_000,
  });
}

async function defaultExtractDeb(debPath: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  // `dpkg-deb -x` extracts the package payload without root privileges or installation.
  await execCommand("dpkg-deb", ["-x", resolve(debPath), resolve(targetDir)], {
    cwd: resolve(targetDir),
    timeout: 120_000,
  });
}

export async function isLoopbackPortAvailable(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return await new Promise<boolean>((resolveAvailable) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolveAvailable(ok);
    };
    const srv = createServer();
    srv.unref();
    srv.once("error", () => finish(false));
    try {
      srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
        srv.close((closeErr) => finish(!closeErr));
      });
    } catch {
      finish(false);
    }
  });
}

export async function pickLoopbackPort(excludePorts?: Iterable<number>): Promise<number> {
  const excluded = new Set<number>(BLOCKED_PORTS);
  if (excludePorts) {
    for (const p of excludePorts) excluded.add(p);
  }
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const port = await new Promise<number>((resolvePort, rejectPort) => {
      const srv = createServer();
      srv.unref();
      srv.once("error", rejectPort);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const bound = typeof addr === "object" && addr ? addr.port : 0;
        srv.close((closeErr) => {
          if (closeErr) rejectPort(closeErr);
          else resolvePort(bound);
        });
      });
    });
    if (port >= 1024 && port <= 65535 && !excluded.has(port)) {
      return port;
    }
  }
  throw new BackendError("CONFIGURATION", { detail: "Unable to allocate valid loopback port" });
}

async function findVerifiedExecutable(dir: string, expectedSha256: string): Promise<string | null> {
  const entries = await readdir(dir, { withFileTypes: true });
  const prioritized: string[] = [];
  const otherExes: string[] = [];
  const subdirs: string[] = [];

  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      subdirs.push(full);
    } else if (entry.isFile() && /\.exe$/i.test(entry.name)) {
      if (basename(entry.name).toLowerCase() === "antigravity-server.exe") {
        prioritized.push(full);
      } else {
        otherExes.push(full);
      }
    }
  }

  for (const candidate of [...prioritized, ...otherExes]) {
    if ((await sha256OfFile(candidate)) === expectedSha256) {
      return candidate;
    }
  }
  for (const sub of subdirs) {
    const found = await findVerifiedExecutable(sub, expectedSha256);
    if (found) return found;
  }
  return null;
}

/**
 * Locates the extracted Linux `antigravity-server` binary (documented at `usr/bin/antigravity-server`).
 * Only regular files are accepted; symlinks are rejected so the staged binary cannot be redirected.
 */
async function findLinuxServerBinary(dir: string): Promise<string | null> {
  const preferred = join(dir, "usr", "bin", "antigravity-server");
  try {
    if ((await lstat(preferred)).isFile()) return preferred;
  } catch {
    // Fall through to a recursive search of the extracted payload.
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const subdirs: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      subdirs.push(full);
    } else if (entry.isFile() && entry.name === "antigravity-server") {
      return full;
    }
  }
  for (const sub of subdirs) {
    const found = await findLinuxServerBinary(sub);
    if (found) return found;
  }
  return null;
}

/**
 * Ensures `managed-tools` (`antigravity-server[.exe]`, `deployment.json`, `gui_config.json`)
 * is ready on a fresh Windows or Linux host. Windows downloads the official v5.0.4 MSI and verifies
 * the extracted `antigravity-server.exe` SHA-256; Linux (x64/arm64) downloads the matching `.deb`,
 * verifies the package SHA-256, extracts with `dpkg-deb -x`, and stages `antigravity-server` (0o755).
 * Both generate strict loopback-only configuration. Existing deployments are never overwritten.
 */
export async function ensureManagedToolsProvisioned(
  paths: ReturnType<typeof managedToolsPaths>,
  options?: BootstrapToolsOptions,
): Promise<void> {
  const [hasExe, hasManifest, hasConfig] = await Promise.all([
    exists(paths.executable),
    exists(paths.manifest),
    exists(paths.config),
  ]);
  if (hasExe && hasManifest && hasConfig) return;

  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  if (platform !== "win32" && platform !== "linux") {
    throw new BackendError("CONFIGURATION", {
      detail: "antigravity-accounts only supports Windows and Linux hosts",
    });
  }
  const linuxPackage = platform === "linux"
    ? MANAGED_TOOLS_LINUX_PACKAGES[arch as "x64" | "arm64"] ?? null
    : null;
  if (platform === "linux" && !linuxPackage) {
    throw new BackendError("CONFIGURATION", {
      detail: `antigravity-accounts on Linux requires x64 or arm64 (got ${arch})`,
    });
  }

  const key = paths.root;
  const existingTask = inFlightProvision.get(key);
  if (existingTask) return existingTask;

  const winExpectedSha = (options?.expectedExeSha256 ?? MANAGED_TOOLS_EXE_SHA256).toLowerCase();
  const exeShaOverride = options?.expectedExeSha256?.toLowerCase() ?? null;
  const task = (async () => {
    await Promise.all([
      mkdir(paths.root, { recursive: true }),
      mkdir(paths.dataDir, { recursive: true }),
      mkdir(paths.accountsDir, { recursive: true }),
    ]);

    const currentExeSha = (await exists(paths.executable))
      ? await sha256OfFile(paths.executable).catch(() => "")
      : "";
    let effectiveSha: string;
    let exeReady: boolean;
    if (platform === "win32") {
      effectiveSha = winExpectedSha;
      exeReady = currentExeSha !== "" && currentExeSha === winExpectedSha;
    } else {
      // Linux: the binary hash is only known after extraction, so an existing deployment is
      // trusted as-is unless an explicit override is supplied (used by tests).
      if (currentExeSha !== "" && (exeShaOverride === null || currentExeSha === exeShaOverride)) {
        effectiveSha = currentExeSha;
        exeReady = true;
      } else {
        effectiveSha = exeShaOverride ?? "";
        exeReady = false;
      }
    }

    if (!exeReady) {
      const stageDir = join(paths.root, `.bootstrap-${randomUUID()}`);
      const extractDir = join(stageDir, "extracted");
      try {
        await mkdir(stageDir, { recursive: true });
        let verifiedBinary: string;
        if (platform === "win32") {
          const msiPath = join(stageDir, "Antigravity.Tools.msi");
          const downloadMsi = options?.downloadMsi ?? defaultDownloadMsi;
          const extractMsi = options?.extractMsi ?? defaultExtractMsi;
          await downloadMsi(MANAGED_TOOLS_MSI_URL, msiPath);
          await extractMsi(msiPath, extractDir);
          const found = await findVerifiedExecutable(extractDir, winExpectedSha);
          if (!found) {
            throw new BackendError("CONFIGURATION", {
              detail: "verified antigravity-server.exe not found in MSI",
            });
          }
          verifiedBinary = found;
          effectiveSha = winExpectedSha;
        } else {
          const debPath = join(stageDir, "Antigravity.Tools.deb");
          const downloadDeb = options?.downloadDeb ?? defaultDownloadDeb;
          const extractDeb = options?.extractDeb ?? defaultExtractDeb;
          const expectedDebSha = (options?.expectedDebSha256 ?? linuxPackage!.sha256).toLowerCase();
          await downloadDeb(linuxPackage!.url, debPath);
          const actualDebSha = await sha256OfFile(debPath).catch(() => "");
          if (actualDebSha !== expectedDebSha) {
            throw new BackendError("CONFIGURATION", { detail: "managed-tools .deb SHA-256 mismatch" });
          }
          await extractDeb(debPath, extractDir);
          const found = await findLinuxServerBinary(extractDir);
          if (!found) {
            throw new BackendError("CONFIGURATION", {
              detail: "verified antigravity-server not found in .deb",
            });
          }
          const binarySha = await sha256OfFile(found);
          if (exeShaOverride !== null && binarySha !== exeShaOverride) {
            throw new BackendError("CONFIGURATION", { detail: "antigravity-server sha256 mismatch" });
          }
          verifiedBinary = found;
          effectiveSha = binarySha;
        }
        const tmpExe = `${paths.executable}.${randomUUID()}.tmp`;
        try {
          await copyFile(verifiedBinary, tmpExe);
          if (platform === "linux") await chmod(tmpExe, 0o755);
          await renameAtomic(tmpExe, paths.executable);
        } catch (err) {
          await rm(tmpExe, { force: true }).catch(() => undefined);
          throw err;
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (!(await exists(paths.manifest))) {
      await atomicWriteFile(
        paths.manifest,
        JSON.stringify({ version: MANAGED_TOOLS_VERSION, sha256: effectiveSha }, null, 2) + "\n",
      );
    }

    if (!(await exists(paths.config))) {
      const port = await (options?.pickPort ?? pickLoopbackPort)();
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || BLOCKED_PORTS.has(port)) {
        throw new BackendError("CONFIGURATION", { detail: "invalid allocated managed-tools port" });
      }
      const apiKey = randomBytes(32).toString("hex");
      const adminPassword = randomBytes(32).toString("hex");
      await atomicWriteFile(
        paths.config,
        JSON.stringify(
          {
            language: "en",
            theme: "system",
            auto_refresh: false,
            refresh_interval: 10,
            startup_refresh: false,
            auto_sync: false,
            sync_interval: 5,
            auto_launch: false,
            scheduled_warmup: { enabled: false, monitored_models: [] },
            quota_protection: { enabled: false, threshold_percentage: 10, monitored_models: [] },
            pinned_quota_models: { models: [] },
            proxy: {
              enabled: true,
              allow_lan_access: false,
              auth_mode: "strict",
              port,
              api_key: apiKey,
              admin_password: adminPassword,
              auto_start: false,
              custom_mapping: {},
              request_timeout: 120,
              enable_logging: false,
              upstream_proxy: { enabled: false, url: "" },
              scheduling: {
                mode: "Balance",
                max_wait_seconds: 60,
                request_429_grace_ms: 1500,
                max_spillover_accounts: 0,
                affinity_scope: "session",
                cache_settling_delay_ms: 1000,
              },
              experimental: {},
              security_monitor: {
                blacklist: { enabled: false, block_message: "Access denied" },
                whitelist: { enabled: false, whitelist_priority: true },
              },
              thinking_budget: {},
              global_system_prompt: { enabled: false, content: "" },
            },
          },
          null,
          2,
        ) + "\n",
      );
    }
  })().finally(() => {
    inFlightProvision.delete(key);
  });

  inFlightProvision.set(key, task);
  return task;
}
