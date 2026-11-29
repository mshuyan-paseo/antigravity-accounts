import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, copyFile, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { BackendError, managedToolsPaths } from "./managed-backend.ts";

const execFileAsync = promisify(execFile);

export const MANAGED_TOOLS_VERSION = "5.0.4";
export const MANAGED_TOOLS_MSI_URL =
  "https://github.com/lbjlaq/Antigravity-Manager/releases/download/v5.0.4/Antigravity.Tools_5.0.4_x64_en-US.msi";
export const MANAGED_TOOLS_EXE_SHA256 =
  "e07cb502df94933639c851c33e5db3e3509c5ab0fb9b40c41791a57fad679ba1";

const MAX_MSI_BYTES = 150 * 1024 * 1024;
const BLOCKED_PORTS = new Set([7897]);

const inFlightProvision = new Map<string, Promise<void>>();

export interface BootstrapToolsOptions {
  platform?: NodeJS.Platform;
  expectedExeSha256?: string;
  downloadMsi?: (url: string, destPath: string) => Promise<void>;
  extractMsi?: (msiPath: string, targetDir: string) => Promise<void>;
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
    await rename(tmp, destPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function defaultDownloadMsi(url: string, destPath: string): Promise<void> {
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
        detail: `Failed to download managed-tools MSI (HTTP ${response.status})`,
      });
    }
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_MSI_BYTES) {
      throw new BackendError("CONFIGURATION", { detail: "managed-tools MSI exceeds size limit" });
    }
    let received = 0;
    const reader = Readable.fromWeb(response.body as never);
    const writer = createWriteStream(destPath);
    reader.on("data", (chunk: Buffer) => {
      received += chunk.byteLength;
      if (received > MAX_MSI_BYTES) {
        reader.destroy(new BackendError("CONFIGURATION", { detail: "managed-tools MSI exceeds size limit" }));
      }
    });
    await pipeline(reader, writer);
  } finally {
    clearTimeout(timer);
  }
}

async function defaultExtractMsi(msiPath: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const msiexec = join(systemRoot, "System32", "msiexec.exe");
  await execFileAsync(msiexec, ["/a", resolve(msiPath), "/qn", `TARGETDIR=${resolve(targetDir)}`], {
    windowsHide: true,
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
 * Ensures `managed-tools` (`antigravity-server.exe`, `deployment.json`, `gui_config.json`)
 * is ready on a fresh Windows host by downloading the official v5.0.4 MSI, verifying the
 * extracted binary's SHA-256, and generating strict loopback-only configuration.
 * Existing deployments are never overwritten.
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
  if (platform !== "win32") {
    throw new BackendError("CONFIGURATION", {
      detail: "antigravity-accounts only supports Windows hosts",
    });
  }

  const key = paths.root;
  const existingTask = inFlightProvision.get(key);
  if (existingTask) return existingTask;

  const expectedSha = (options?.expectedExeSha256 ?? MANAGED_TOOLS_EXE_SHA256).toLowerCase();
  const task = (async () => {
    await Promise.all([
      mkdir(paths.root, { recursive: true }),
      mkdir(paths.dataDir, { recursive: true }),
      mkdir(paths.accountsDir, { recursive: true }),
    ]);

    const exeReady =
      (await exists(paths.executable)) &&
      (await sha256OfFile(paths.executable).catch(() => "")) === expectedSha;

    if (!exeReady) {
      const stageDir = join(paths.root, `.bootstrap-${randomUUID()}`);
      const msiPath = join(stageDir, "Antigravity.Tools.msi");
      const extractDir = join(stageDir, "extracted");
      const downloadMsi = options?.downloadMsi ?? defaultDownloadMsi;
      const extractMsi = options?.extractMsi ?? defaultExtractMsi;
      try {
        await mkdir(stageDir, { recursive: true });
        await downloadMsi(MANAGED_TOOLS_MSI_URL, msiPath);
        await extractMsi(msiPath, extractDir);
        const verifiedExe = await findVerifiedExecutable(extractDir, expectedSha);
        if (!verifiedExe) {
          throw new BackendError("CONFIGURATION", {
            detail: "verified antigravity-server.exe not found in MSI",
          });
        }
        const tmpExe = `${paths.executable}.${randomUUID()}.tmp`;
        try {
          await copyFile(verifiedExe, tmpExe);
          await rename(tmpExe, paths.executable);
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
        JSON.stringify({ version: MANAGED_TOOLS_VERSION, sha256: expectedSha }, null, 2) + "\n",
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
