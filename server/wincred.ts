import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, rename, unlink } from "node:fs/promises";
import { join, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { safeStderrTail, subprocessFailure } from "./credential-diagnostics.ts";
import { LINUX_CRED_HELPER, WIN_CRED_HELPER } from "./runtime-assets.generated.ts";
import { isMissingPath, stageRuntimeFile } from "./runtime-paths.ts";

const execFileAsync = promisify(execFile);
const winCredHash = createHash("sha256").update(WIN_CRED_HELPER).digest("hex").slice(0, 12);
const helperTimeoutMs = 10_000;
const compilerTimeoutMs = 25_000;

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
  readonly #compilerPath: string;
  readonly #platform: NodeJS.Platform;
  readonly #pythonPath: string;
  readonly #injectedRunner?: WinCredRunner;
  readonly #now: () => number;
  #compiling: Promise<string> | null = null;
  #emailCache: { email: string | null; at: number } | null = null;

  constructor(options: {
    dataDir: string;
    compilerPath?: string;
    platform?: NodeJS.Platform;
    pythonPath?: string;
    runner?: WinCredRunner;
    now?: () => number;
  }) {
    this.#binDir = resolve(options.dataDir, "bin");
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
    if (this.#platform !== "win32") throw new WinCredError("CONFIGURATION", "Windows compiler only");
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
    } else {
      throw new WinCredError("INVALID_RESPONSE", result.status === "unknown-format" ? "unknown-format" : "invalid read result");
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
    if (result.status === "invalid-input") throw new WinCredError("INVALID_INPUT");
    throw new WinCredError("UNKNOWN_RESULT", "invalid write result");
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
    const exeName = "wincred-helper-" + winCredHash + ".exe";
    const targetExe = join(this.#binDir, exeName);
    try {
      await access(targetExe);
      return targetExe;
    } catch (error) {
      if (!isMissingPath(error)) {
        throw new WinCredError("CONFIGURATION", subprocessFailure(error, "access WinCred helper", 0));
      }
    }
    await access(this.#compilerPath).catch((error) => {
      throw new WinCredError("CONFIGURATION", subprocessFailure(error, "access csc.exe", 0));
    });
    const tempExe = join(this.#binDir, exeName + "." + randomUUID() + ".tmp.exe");
    try {
      const sourcePath = await stageRuntimeFile(join(this.#binDir, "WinCredHelper-" + winCredHash + ".cs"), WIN_CRED_HELPER);
      await execFileAsync(
        this.#compilerPath,
        ["/nologo", "/optimize+", "/target:exe", "/r:System.Web.Extensions.dll", "/r:System.Management.dll", "/out:" + tempExe, sourcePath],
        { cwd: this.#binDir, windowsHide: true, timeout: compilerTimeoutMs, maxBuffer: 1024 * 1024 },
      );
      try {
        await rename(tempExe, targetExe);
      } catch (error) {
        // Another compiler may have published (and opened) the same hash first on Windows.
        if ((error as NodeJS.ErrnoException).code !== "EPERM" && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await access(targetExe);
      }
      return targetExe;
    } finally {
      await unlink(tempExe).catch(() => undefined);
    }
  }

  async #runWindows(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    for (let attempt = 0; ; attempt++) {
      let helper: string;
      try {
        helper = await this.ensureCompiled();
      } catch (error) {
        if (attempt === 0 && isMissingPath(error)) continue;
        if (error instanceof WinCredError) throw error;
        throw new WinCredError("CONFIGURATION", subprocessFailure(error, "compile WinCred helper", compilerTimeoutMs, true));
      }
      try {
        return await execFileAsync(helper, [...args], {
          cwd: this.#binDir, windowsHide: true, timeout: helperTimeoutMs, maxBuffer: 64 * 1024,
        });
      } catch (error) {
        // ENOENT/ENOTDIR are pre-spawn errors: even a write has not touched credentials yet.
        if (attempt !== 0 || !isMissingPath(error)) throw error;
      }
    }
  }

  async #invoke(args: readonly string[], operation: "read" | "write" | "agy-pids"): Promise<Record<string, unknown>> {
    let raw: string;
    let stderr = "";
    try {
      if (this.#injectedRunner) {
        raw = await this.#injectedRunner.run(args, operation);
      } else if (this.#platform === "win32") {
        ({ stdout: raw, stderr } = await this.#runWindows(args));
      } else if (this.#platform === "linux") {
        // -c takes a small, fixed source argument, keeps stdin free, and needs no staged .py or checkout cwd.
        ({ stdout: raw, stderr } = await execFileAsync(this.#pythonPath, ["-c", LINUX_CRED_HELPER, ...args], {
          cwd: posix.sep, timeout: helperTimeoutMs, maxBuffer: 64 * 1024,
        }));
      } else {
        throw new WinCredError("CONFIGURATION", "Windows or Linux required");
      }
    } catch (error) {
      if (error instanceof WinCredError) throw error;
      const code = isMissingPath(error) && this.#platform === "linux"
        ? "CONFIGURATION"
        : operation === "write" ? "UNKNOWN_RESULT" : "UNAVAILABLE";
      throw new WinCredError(code, subprocessFailure(error, operation + " helper", helperTimeoutMs));
    }
    const safeStderr = safeStderrTail(stderr);
    const detail = (text: string) => operation + " helper " + text + (safeStderr ? " stderr=" + safeStderr : "");
    let result: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.trim());
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid JSON object");
      result = parsed as Record<string, unknown>;
    } catch {
      throw new WinCredError(operation === "write" ? "UNKNOWN_RESULT" : "INVALID_RESPONSE", detail("exit=0 invalid JSON"));
    }
    if (result.status === "unavailable") throw new WinCredError("UNAVAILABLE", detail("exit=0 status=unavailable"));
    if (result.status === "unknown-result" && operation === "write") {
      throw new WinCredError("UNKNOWN_RESULT", detail("exit=0 status=unknown-result"));
    }
    return result;
  }
}
