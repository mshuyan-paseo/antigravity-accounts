import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, readFile, unlink } from "node:fs/promises";
import { join, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { safeStderrTail, subprocessFailure } from "./credential-diagnostics.ts";
import { sanitizeLogText } from "./error-log.ts";
import { LINUX_CRED_HELPER, WIN_CRED_HELPER } from "./runtime-assets.generated.ts";
import { isMissingPath, renameAtomic, stageRuntimeFile } from "./runtime-paths.ts";
import { CREDENTIAL_SESSION0_STATUS, CREDENTIAL_SESSION0_WIN32, type CredentialAccessView } from "../shared/credential-access.ts";

const execFileAsync = promisify(execFile);
const winCredHash = createHash("sha256").update(WIN_CRED_HELPER).digest("hex").slice(0, 12);
const helperTimeoutMs = 10_000;
const compilerTimeoutMs = 25_000;
/**
 * R240 D-A1：常规 tick 读取只等待至多 3s，不再让周期控制面被单次 10s 助手超时同步拖住。
 * 这是调用方等待上界；真实助手进程仍由 service 拥有并共享同一在途 Promise（至多 helperTimeoutMs），
 * 显式切号/写入等 force 路径继续等待完整默认超时。
 */
export const TICK_EMAIL_READ_TIMEOUT_MS = 3_000;

type Operation = "read" | "write" | "agy-pids";

class CredentialProcessError extends Error {
  readonly stage: "start" | "timeout" | "exit";
  readonly missing: boolean;

  constructor(error: unknown, started: boolean, action: string, timeoutMs: number) {
    const failure = error as { killed?: boolean; code?: unknown } | null;
    const stage = !started ? "start"
      : failure?.killed && failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "timeout" : "exit";
    const location = action === "compile" ? "stage=compile processStage=" + stage : "stage=" + stage + " action=" + action;
    super(subprocessFailure(error, location, timeoutMs, action === "compile"));
    this.stage = stage;
    this.missing = isMissingPath(error);
  }
}

/**
 * v0.7.0 SDK-migration boundary (explicitly retained): the SDK `execCommand` does NOT expose the
 * ChildProcess handle, and this runner's write-replay safety depends on observing `child.pid`
 * (started vs never-started) plus execFile's `killed`/`code` error fields to classify
 * start/timeout/exit failures. Rebuilding those semantics on `spawnProcess` would re-implement
 * execFile's buffering/maxBuffer/timeout contract around credential writes — a regression risk
 * the dispatch forbids. Short-lived helper invocations therefore keep promisify(execFile).
 */
async function runCredentialProcess(
  action: Operation | "compile",
  executable: string,
  args: string[],
  options: { cwd: string; windowsHide?: boolean; timeout: number; maxBuffer: number },
): Promise<{ stdout: string; stderr: string }> {
  let child: ChildProcess | undefined;
  try {
    const execution = execFileAsync(executable, args, { ...options, encoding: "utf8" });
    child = execution.child;
    return await execution;
  } catch (error) {
    // Node assigns pid only after spawning. Do not infer this from an error
    // string, because post-start failures must never trigger a write replay.
    throw new CredentialProcessError(error, child?.pid !== undefined, action, options.timeout);
  }
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}


export type WinCredFailureCode =
  | "CONFIGURATION"
  | "INVALID_INPUT"
  | "INVALID_RESPONSE"
  | "UNAVAILABLE"
  | "SESSION0_UNAVAILABLE"
  | "UNKNOWN_RESULT";

export class WinCredError extends Error {
  readonly code: WinCredFailureCode;
  /**
   * AG-01（派单 134-C）：true 表示本错误来自失败负缓存（退避窗内未拉起凭据助手），
   * 调用方据此静默沿用上次结果、不重复刷日志。真实探测失败恒为 false。
   */
  readonly fromFailureCache: boolean;
  /** 仅结构化识别到的原生 Win32 错误码（目前为无桌面会话的 1312）；普通 UNAVAILABLE 不携带。 */
  readonly win32Code?: number;

  constructor(code: WinCredFailureCode, detail?: string, options?: { fromFailureCache?: boolean; win32Code?: number }) {
    super(detail ? `WinCred error (${code}): ${detail}` : `WinCred error (${code})`);
    this.name = "WinCredError";
    this.code = code;
    this.fromFailureCache = options?.fromFailureCache ?? false;
    this.win32Code = options?.win32Code;
  }
}

/**
 * 注入替身可返回纯 stdout（既有单测全部兼容），或与真实子进程一致同时给出 stderr 诊断；
 * 真实执行路径始终从 #runWindows/#runCredentialProcess 取得二者。
 */
export type WinCredRunnerResult = string | { stdout: string; stderr?: string };

export interface WinCredRunner {
  run(args: readonly string[], operation: Operation): Promise<WinCredRunnerResult>;
}

/**
 * 派单 152-B（R59）：只认本仓助手在白名单诊断里的原生 win32=1312，且由调用方保证
 * 仅 status=unavailable 时使用；普通超时/其他 win32 码/畸形或噪声 stderr 一律不命中。
 */
export function isSession0CredentialDiagnostic(diagnostic: string): boolean {
  return diagnostic.split(" | ").some((part) => /^credential-helper win32 [A-Za-z][A-Za-z0-9.]{0,79} win32=1312$/i.test(part.trim()));
}

/**
 * R240 D-A1：正向邮箱缓存 TTL 从 15s 放宽至 120s（> 30s 常规 tick 周期）。
 * writeAccount/invalidateCache 仍立即失效并脱离旧在途读取，任何迟到结果都不得回填缓存。
 */
const emailCacheTtlMs = 120_000;

/**
 * AG-01（派单 134-C，audit-133-g1 必修）：readEmail 持续失败（如公司-笔记本 Session 0
 * WinCred win32=1312 恒 UNAVAILABLE）时的有界指数退避表。旧代码失败不写缓存、无退避，
 * 每 30s tick 必拉起 credential-helper 并刷一条 error，约 4.2h 冲爆宿主 500 行日志缓冲。
 * 退避窗内 !force 读取直接抛带 fromFailureCache 标记的缓存错误（不拉起助手）；
 * force:true 始终穿透实测；任一次成功或 invalidateCache() 立即清零。
 */
const DEFAULT_READ_FAILURE_BACKOFF_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000];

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
  readonly #readFailureBackoffMs: readonly number[];
  #compiling: Promise<string> | null = null;
  #repairRequired = false;
  #emailCache: { email: string | null; at: number } | null = null;
  #readFailure: { count: number; nextRetryAt: number; lastError: WinCredError } | null = null;
  #credentialAccess: CredentialAccessView | undefined;
  /** Monotonic cache generation bumped by invalidateCache(); stale in-flight probes may not write shared state. */
  #cacheEpoch = 0;
  #readInFlight: { epoch: number; promise: Promise<string | null> } | null = null;

  constructor(options: {
    dataDir: string;
    compilerPath?: string;
    platform?: NodeJS.Platform;
    pythonPath?: string;
    runner?: WinCredRunner;
    now?: () => number;
    /** AG-01：注入失败退避表供确定性单测（生产默认 15s→30s→60s→120s→300s 封顶）。 */
    readFailureBackoffMs?: readonly number[];
  }) {
    this.#binDir = resolve(options.dataDir, "bin");
    this.#compilerPath = options.compilerPath ?? defaultCompilerPath();
    this.#platform = options.platform ?? process.platform;
    this.#pythonPath = options.pythonPath ?? "python3";
    this.#injectedRunner = options.runner;
    this.#now = options.now ?? Date.now;
    this.#readFailureBackoffMs = options.readFailureBackoffMs ?? DEFAULT_READ_FAILURE_BACKOFF_MS;
  }

  /**
   * 派单 152-B（R59/R60）：最近一次真实凭据读取的结构化结论。成功/明确未登录（null）或其他
   * 实际错误均清空；仅真实探测得到 status=unavailable + win32=1312 时置为
   * `{status:"session0-unavailable",win32Code:1312}`。退避/成功缓存命中不改变该状态。
   */
  get credentialAccess(): CredentialAccessView | undefined {
    return this.#credentialAccess;
  }

  invalidateCache(): void {
    this.#cacheEpoch += 1;
    this.#emailCache = null;
    this.#readFailure = null;
    // Detach any in-flight probe: a read started before the write/invalidation must neither be joined
    // by later callers nor repopulate the cache with its (possibly stale) observation.
    this.#readInFlight = null;
  }

  async ensureCompiled(): Promise<string> {
    if (this.#platform !== "win32") throw new WinCredError("CONFIGURATION", "Windows compiler only");
    if (this.#compiling) return this.#compiling;
    this.#compiling = this.#prepareWindowsHelper().finally(() => {
      this.#compiling = null;
    });
    return this.#compiling;
  }

  async readEmail(options: { force?: boolean; timeoutMs?: number } = {}): Promise<string | null> {
    const force = options.force === true;
    const now = this.#now();
    if (!force && this.#emailCache && now - this.#emailCache.at < emailCacheTtlMs) {
      return this.#emailCache.email;
    }
    // AG-01：退避窗内不拉起凭据助手，直接抛带只读标记的缓存错误（保留原错误类型与 code）。
    if (!force && this.#readFailure && now < this.#readFailure.nextRetryAt) {
      const cached = this.#readFailure.lastError;
      const retryInMs = Math.max(0, this.#readFailure.nextRetryAt - now);
      throw new WinCredError(cached.code, `failure-cache hit; retry in ${retryInMs}ms; last: ${cached.message}`, {
        fromFailureCache: true,
        ...(cached.win32Code !== undefined ? { win32Code: cached.win32Code } : {}),
      });
    }
    // R240 D-A1 single-flight: every concurrent caller (normal or force) shares the one real helper probe.
    let inFlight = this.#readInFlight;
    if (!inFlight || inFlight.epoch !== this.#cacheEpoch) {
      const epoch = this.#cacheEpoch;
      const entry: { epoch: number; promise: Promise<string | null> } = { epoch, promise: Promise.resolve(null) };
      entry.promise = (async () => {
        try {
          return await this.#probeEmail(epoch);
        } finally {
          if (this.#readInFlight === entry) this.#readInFlight = null;
        }
      })();
      this.#readInFlight = entry;
      inFlight = entry;
    }
    const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
      ? Math.min(helperTimeoutMs, Math.max(1, Math.floor(options.timeoutMs)))
      : undefined;
    return timeoutMs === undefined ? inFlight.promise : this.#awaitWithin(inFlight.promise, timeoutMs);
  }

  /**
   * Bounded caller wait for a shared in-flight read. The underlying probe keeps running under the
   * service's normal 10s helper timeout and still records real failures/positive cache normally.
   */
  async #awaitWithin(promise: Promise<string | null>, timeoutMs: number): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new WinCredError("UNAVAILABLE", `stage=timeout action=read timeout=${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #probeEmail(epoch: number): Promise<string | null> {
    try {
      const result = await this.#invoke(["read"], "read", epoch);
      let email: string | null;
      if (result.status === "not-found") {
        email = null;
      } else if (result.status === "ok" && isValidEmail(result.email)) {
        email = result.email.toLowerCase();
      } else {
        throw new WinCredError("INVALID_RESPONSE", result.status === "unknown-format" ? "stage=parse action=read exit=0 status=unknown-format" : "stage=parse action=read exit=0 invalid read result");
      }
      if (epoch === this.#cacheEpoch) {
        this.#emailCache = { email, at: this.#now() };
        this.#readFailure = null;
        this.#credentialAccess = undefined;
      }
      return email;
    } catch (error) {
      // A probe detached by invalidateCache()/writeAccount() reports to its own callers only; it must
      // never overwrite the newer cache epoch's failure/session state.
      if (epoch === this.#cacheEpoch) {
        // 实际探测失败：1312 在 #invoke 已置结构化阻塞；其他真实错误不得继续冒用 1312 提示。
        if (!(error instanceof WinCredError && error.code === "SESSION0_UNAVAILABLE")) {
          this.#credentialAccess = undefined;
        }
        // 真实探测失败：记录负缓存并按退避表排定下次重试（封顶末档）；成功即清零。
        if (error instanceof WinCredError && this.#readFailureBackoffMs.length > 0) {
          const count = (this.#readFailure?.count ?? 0) + 1;
          const delay = this.#readFailureBackoffMs[Math.min(count - 1, this.#readFailureBackoffMs.length - 1)] ?? 300_000;
          this.#readFailure = { count, nextRetryAt: this.#now() + delay, lastError: error };
        }
      }
      throw error;
    }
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
    let result: Record<string, unknown>;
    try {
      result = await this.#invoke(["write", accountJsonPath, accountId], "write");
    } catch (error) {
      // Detach any read that raced with the failed/uncertain write so its observation cannot become cache truth.
      this.invalidateCache();
      if (error instanceof WinCredError && error.code === "SESSION0_UNAVAILABLE") {
        this.#credentialAccess = { status: CREDENTIAL_SESSION0_STATUS, win32Code: CREDENTIAL_SESSION0_WIN32 };
      } else {
        this.#credentialAccess = undefined;
      }
      throw error;
    }
    // The credential changed (or its write completed) while other readEmail callers may have started a
    // probe against the old credential. Rotate the epoch again so the forced refresh below can never join
    // such a during-write probe and late results cannot repopulate the stale email.
    this.invalidateCache();
    this.#credentialAccess = undefined;
    if (result.status === "verified") {
      await this.readEmail({ force: true }).catch(() => undefined);
      return;
    }
    if (result.status === "incompatible-account") throw new WinCredError("CONFIGURATION", "incompatible-account");
    if (result.status === "unknown-format" || result.status === "not-found") {
      throw new WinCredError("INVALID_RESPONSE", String(result.status));
    }
    if (result.status === "invalid-input") throw new WinCredError("INVALID_INPUT");
    throw new WinCredError("UNKNOWN_RESULT", "stage=parse action=write exit=0 invalid write result");
  }

  async listAgyPids(): Promise<number[]> {
    const result = await this.#invoke(["agy-pids"], "agy-pids");
    if (result.status !== "ok" || !Array.isArray(result.pids)) {
      throw new WinCredError("INVALID_RESPONSE", "stage=parse action=agy-pids exit=0 invalid response");
    }
    const pids = result.pids.filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0);
    if (pids.length !== result.pids.length) throw new WinCredError("INVALID_RESPONSE", "stage=parse action=agy-pids exit=0 invalid pid");
    return pids;
  }

  async #prepareWindowsHelper(): Promise<string> {
    const exeName = "wincred-helper-" + winCredHash + ".exe";
    const targetExe = join(this.#binDir, exeName);
    const receipt = targetExe + ".sha256";
    let tempExe: string | undefined;
    try {
      if (!this.#repairRequired && await this.#matchesReceipt(targetExe, receipt)) return targetExe;
      await access(this.#compilerPath).catch((error) => {
        throw new WinCredError("CONFIGURATION", subprocessFailure(error, "stage=prepare action=compiler", 0));
      });
      tempExe = join(this.#binDir, exeName + "." + randomUUID() + ".tmp.exe");
      const sourcePath = await stageRuntimeFile(join(this.#binDir, "WinCredHelper-" + winCredHash + ".cs"), WIN_CRED_HELPER);
      await runCredentialProcess("compile",
        this.#compilerPath,
        ["/nologo", "/optimize+", "/target:exe", "/r:System.Web.Extensions.dll", "/r:System.Management.dll", "/out:" + tempExe, sourcePath],
        { cwd: this.#binDir, windowsHide: true, timeout: compilerTimeoutMs, maxBuffer: 1024 * 1024 },
      );
      const hash = await sha256File(tempExe);
      await renameAtomic(tempExe, targetExe);
      // Each file is published atomically. If interrupted between the EXE and
      // receipt, a missing/mismatched checksum fails closed on the next use.
      await stageRuntimeFile(receipt, hash);
      this.#repairRequired = false;
      return targetExe;
    } catch (error) {
      if (error instanceof WinCredError) throw error;
      const detail = error instanceof CredentialProcessError
        ? error.message
        : subprocessFailure(error, "stage=prepare action=wincred-asset", 0);
      throw new WinCredError("CONFIGURATION", detail);
    } finally {
      if (tempExe) await unlink(tempExe).catch(() => undefined);
    }
  }

  async #matchesReceipt(exe: string, receipt: string): Promise<boolean> {
    try {
      const expected = (await readFile(receipt, "utf8")).trim();
      return /^[0-9a-f]{64}$/.test(expected) && await sha256File(exe) === expected;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (isMissingPath(error) || code === "EACCES" || code === "EPERM") return false;
      throw error;
    }
  }

  async #runWindows(args: readonly string[], operation: Operation): Promise<{ stdout: string; stderr: string }> {
    for (let attempt = 0; ; attempt++) {
      const helper = await this.ensureCompiled();
      try {
        return await runCredentialProcess(operation, helper, [...args], {
          cwd: this.#binDir, windowsHide: true, timeout: helperTimeoutMs, maxBuffer: 64 * 1024,
        });
      } catch (error) {
        if (!(error instanceof CredentialProcessError) || error.stage !== "start") throw error;
        this.#repairRequired = true;
        if (attempt !== 0 || operation === "write") throw error;
        // C2: error text goes through the repo redaction funnel (maskEmails + 300-char cap).
      console.warn("[antigravity-accounts] WinCred helper will be rebuilt after start failure: " + sanitizeLogText(error.message, { maxLength: 300, truncationMarker: "" }));
      }
    }
  }

  async #invoke(args: readonly string[], operation: Operation, stateEpoch: number = this.#cacheEpoch): Promise<Record<string, unknown>> {
    let raw: string;
    let stderr = "";
    try {
      if (this.#injectedRunner) {
        const injected = await this.#injectedRunner.run(args, operation);
        if (typeof injected === "string") {
          raw = injected;
        } else {
          raw = injected?.stdout ?? "";
          stderr = injected?.stderr ?? "";
        }
      } else if (this.#platform === "win32") {
        ({ stdout: raw, stderr } = await this.#runWindows(args, operation));
      } else if (this.#platform === "linux") {
        // -c takes a small, fixed source argument, keeps stdin free, and needs no staged .py or checkout cwd.
        ({ stdout: raw, stderr } = await runCredentialProcess(operation, this.#pythonPath, ["-c", LINUX_CRED_HELPER, ...args], {
          cwd: posix.sep, timeout: helperTimeoutMs, maxBuffer: 64 * 1024,
        }));
      } else {
        throw new WinCredError("CONFIGURATION", "Windows or Linux required");
      }
    } catch (error) {
      if (error instanceof WinCredError) throw error;
      const processError = error instanceof CredentialProcessError ? error : null;
      const code = processError?.missing && this.#platform === "linux"
        ? "CONFIGURATION"
        : operation === "write" ? "UNKNOWN_RESULT" : "UNAVAILABLE";
      throw new WinCredError(code, processError?.message ?? "stage=start action=" + operation + " helper invocation failed");
    }
    const safeStderr = safeStderrTail(stderr);
    const detail = (stage: "parse" | "exit", text: string) => "stage=" + stage + " action=" + operation +
      " exit=0 " + text + (safeStderr ? " diagnostic=" + safeStderr : "");
    let result: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.trim());
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid JSON object");
      result = parsed as Record<string, unknown>;
    } catch {
      throw new WinCredError(operation === "write" ? "UNKNOWN_RESULT" : "INVALID_RESPONSE", detail("parse", "invalid JSON"));
    }
    if (result.status === "unavailable") {
      if (isSession0CredentialDiagnostic(safeStderr)) {
        if (stateEpoch === this.#cacheEpoch) {
          this.#credentialAccess = { status: CREDENTIAL_SESSION0_STATUS, win32Code: CREDENTIAL_SESSION0_WIN32 };
        }
        throw new WinCredError("SESSION0_UNAVAILABLE", detail("exit", "status=unavailable"), { win32Code: CREDENTIAL_SESSION0_WIN32 });
      }
      throw new WinCredError("UNAVAILABLE", detail("exit", "status=unavailable"));
    }
    if (result.status === "unknown-result" && operation === "write") {
      throw new WinCredError("UNKNOWN_RESULT", detail("exit", "status=unknown-result"));
    }
    return result;
  }
}
