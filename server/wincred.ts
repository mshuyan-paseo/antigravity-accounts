import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { promisify } from "node:util";
import { resolveRuntimeFile } from "./runtime-paths.ts";

const execFileAsync = promisify(execFile);

export type WinCredFailureCode =
  | "CONFIGURATION"
  | "INVALID_INPUT"
  | "INVALID_RESPONSE"
  | "UNAVAILABLE"
  | "UNKNOWN_RESULT";

export class WinCredError extends Error {
  readonly code: WinCredFailureCode;

  constructor(code: WinCredFailureCode, detail?: string) {
    super(detail ? `WinCred error (${code}): ${detail}` : `WinCred error (${code})`);
    this.name = "WinCredError";
    this.code = code;
  }
}

export interface WinCredRunner {
  run(args: readonly string[], operation: "read" | "write" | "agy-pids"): Promise<string>;
}

const emailCacheTtlMs = 15_000;

function isValidEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
}

function defaultCompilerPath(): string {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  return win32.join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
}

/**
 * Cross-platform native credential service. On Windows it compiles `runtime/WinCredHelper.cs`
 * once per source hash into `<dataDir>/bin/` and executes lightweight Win32
 * CredReadW/CredWriteW/Process lookups. On Linux it runs `runtime/linux-cred-helper.py`
 * with `python3` (GNOME Keyring / fallback file), preserving the identical JSON protocol.
 */
export class WinCredService {
  readonly #binDir: string;
  readonly #sourcePath?: string;
  readonly #paseoHome: string;
  readonly #compilerPath: string;
  readonly #platform: NodeJS.Platform;
  readonly #pythonPath: string;
  readonly #injectedRunner?: WinCredRunner;
  readonly #now: () => number;
  #compiledExe: string | null = null;
  #compiling: Promise<string> | null = null;
  #emailCache: { email: string | null; at: number } | null = null;

  constructor(options: {
    dataDir: string;
    sourcePath?: string;
    paseoHome?: string;
    compilerPath?: string;
    platform?: NodeJS.Platform;
    pythonPath?: string;
    runner?: WinCredRunner;
    now?: () => number;
  }) {
    this.#binDir = join(options.dataDir, "bin");
    this.#sourcePath = options.sourcePath;
    this.#paseoHome = options.paseoHome ?? (process.env.PASEO_HOME || join(homedir(), ".paseo"));
    this.#compilerPath = options.compilerPath ?? defaultCompilerPath();
    this.#platform = options.platform ?? process.platform;
    this.#pythonPath = options.pythonPath ?? "python3";
    this.#injectedRunner = options.runner;
    this.#now = options.now ?? Date.now;
  }

  invalidateCache(): void {
    this.#emailCache = null;
  }

  async ensureCompiled(): Promise<string> {
    if (this.#compiledExe) return this.#compiledExe;
    if (this.#compiling) return this.#compiling;
    this.#compiling = this.#compileOnce().finally(() => {
      this.#compiling = null;
    });
    return this.#compiling;
  }

  async readEmail(options: { force?: boolean } = {}): Promise<string | null> {
    const now = this.#now();
    if (!options.force && this.#emailCache && now - this.#emailCache.at < emailCacheTtlMs) {
      return this.#emailCache.email;
    }
    const result = await this.#invoke(["read"], "read");
    let email: string | null;
    if (result.status === "not-found") {
      email = null;
    } else if (result.status === "ok" && isValidEmail(result.email)) {
      email = result.email.toLowerCase();
    } else if (result.status === "unavailable") {
      throw new WinCredError("UNAVAILABLE");
    } else {
      throw new WinCredError("INVALID_RESPONSE", String(result.status ?? "unknown"));
    }
    this.#emailCache = { email, at: this.#now() };
    return email;
  }

  async writeAccount(accountJsonPath: string, accountId: string): Promise<void> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(accountId)) {
      throw new WinCredError("INVALID_INPUT");
    }
    const isPathAbsolute = this.#platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
    if (!accountJsonPath || !isPathAbsolute(accountJsonPath)) {
      throw new WinCredError("INVALID_INPUT");
    }
    this.invalidateCache();
    const result = await this.#invoke(["write", accountJsonPath, accountId], "write");
    if (result.status === "verified") {
      await this.readEmail({ force: true }).catch(() => undefined);
      return;
    }
    if (result.status === "incompatible-account") throw new WinCredError("CONFIGURATION", "incompatible-account");
    if (result.status === "unknown-format" || result.status === "not-found") {
      throw new WinCredError("INVALID_RESPONSE", String(result.status));
    }
    if (result.status === "unavailable") throw new WinCredError("UNAVAILABLE");
    if (result.status === "invalid-input") throw new WinCredError("INVALID_INPUT");
    throw new WinCredError("UNKNOWN_RESULT", String(result.status ?? "unknown"));
  }

  async listAgyPids(): Promise<number[]> {
    const result = await this.#invoke(["agy-pids"], "agy-pids");
    if (result.status !== "ok" || !Array.isArray(result.pids)) {
      throw new WinCredError("INVALID_RESPONSE", "agy-pids");
    }
    const pids = result.pids.filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0);
    if (pids.length !== result.pids.length) throw new WinCredError("INVALID_RESPONSE", "invalid pid");
    return pids;
  }

  async #compileOnce(): Promise<string> {
    if (this.#platform === "linux") return this.#resolveLinuxHelper();
    if (this.#platform !== "win32") throw new WinCredError("CONFIGURATION", "Windows or Linux required");
    let sourcePath: string;
    if (this.#sourcePath) {
      sourcePath = this.#sourcePath;
    } else {
      try {
        sourcePath = await resolveRuntimeFile("WinCredHelper.cs", this.#paseoHome);
      } catch {
        throw new WinCredError("CONFIGURATION", "WinCredHelper.cs not found");
      }
    }
    const source = await readFile(sourcePath, "utf8");
    const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
    const exeName = `wincred-helper-${hash}.exe`;
    const targetExe = join(this.#binDir, exeName);
    await mkdir(this.#binDir, { recursive: true, mode: 0o700 });
    try {
      await access(targetExe);
      this.#compiledExe = targetExe;
      return targetExe;
    } catch {
      // Compile fresh helper when missing or source hash changed.
    }
    await access(this.#compilerPath).catch(() => {
      throw new WinCredError("CONFIGURATION", "csc.exe not found");
    });
    const tempExe = join(this.#binDir, `${exeName}.${process.pid}.${Date.now()}.tmp.exe`);
    try {
      await execFileAsync(
        this.#compilerPath,
        ["/nologo", "/optimize+", "/target:exe", "/r:System.Web.Extensions.dll", "/r:System.Management.dll", `/out:${tempExe}`, sourcePath],
        { windowsHide: true, timeout: 25_000, maxBuffer: 1024 * 1024 },
      );
      await rename(tempExe, targetExe);
      this.#compiledExe = targetExe;
      const entries = await readdir(this.#binDir).catch(() => []);
      for (const entry of entries) {
        if (entry !== exeName && /^wincred-helper-.*\.exe$/i.test(entry)) {
          await unlink(join(this.#binDir, entry)).catch(() => undefined);
        }
      }
      return targetExe;
    } catch (error) {
      await unlink(tempExe).catch(() => undefined);
      if (error instanceof WinCredError) throw error;
      throw new WinCredError("CONFIGURATION", "compile failed");
    }
  }

  async #resolveLinuxHelper(): Promise<string> {
    let scriptPath: string;
    if (this.#sourcePath) {
      scriptPath = this.#sourcePath;
    } else {
      try {
        scriptPath = await resolveRuntimeFile("linux-cred-helper.py", this.#paseoHome);
      } catch {
        throw new WinCredError("CONFIGURATION", "linux-cred-helper.py not found");
      }
    }
    await access(scriptPath).catch(() => {
      throw new WinCredError("CONFIGURATION", "linux-cred-helper.py not found");
    });
    try {
      await execFileAsync(this.#pythonPath, ["--version"], { timeout: 5_000, maxBuffer: 64 * 1024 });
    } catch {
      throw new WinCredError("CONFIGURATION", "python3 not found");
    }
    this.#compiledExe = scriptPath;
    return scriptPath;
  }

  async #invoke(args: readonly string[], operation: "read" | "write" | "agy-pids"): Promise<Record<string, unknown>> {
    let raw: string;
    try {
      if (this.#injectedRunner) {
        raw = await this.#injectedRunner.run(args, operation);
      } else {
        const helper = await this.ensureCompiled();
        const { stdout } = this.#platform === "win32"
          ? await execFileAsync(helper, [...args], {
            cwd: dirname(helper),
            windowsHide: true,
            timeout: 10_000,
            maxBuffer: 64 * 1024,
          })
          : await execFileAsync(this.#pythonPath, [helper, ...args], {
            cwd: dirname(helper),
            timeout: 10_000,
            maxBuffer: 64 * 1024,
          });
        raw = stdout;
      }
    } catch (error) {
      if (error instanceof WinCredError) throw error;
      throw new WinCredError(operation === "write" ? "UNKNOWN_RESULT" : "UNAVAILABLE");
    }
    try {
      const parsed: unknown = JSON.parse(raw.trim());
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Invalid JSON object");
      }
      return parsed as Record<string, unknown>;
    } catch {
      throw new WinCredError(operation === "write" ? "UNKNOWN_RESULT" : "INVALID_RESPONSE");
    }
  }
}
