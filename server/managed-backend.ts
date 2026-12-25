import { makeUnavailable, safeGoogleAccountUrl, type AccountUnavailability } from "../shared/account-health.ts";
import { diagnoseAccountFieldText, diagnoseBackendResponse, normalizedEpoch, safeBackendReason, safeBanCode } from "./account-health.ts";
import type { ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, join, parse, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { spawnProcess as sdkSpawnProcess, terminateProcess as sdkTerminateProcess } from "@getpaseo/plugin/server";
import { awaitWithAbort } from "./await-with-abort.ts";
import {
  atomicWriteFile,
  ensureManagedToolsProvisioned,
  isLoopbackPortAvailable,
  pickLoopbackPort,
} from "./bootstrap-tools.ts";

const VERSION = "5.0.4";
const LOOPBACK = "127.0.0.1";
/** Flash-tier diagnostic model accepted by managed-tools 5.0.4 test-model endpoint. */
const PROBE_MODEL = "gemini-3.8-flash-low";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const START_TIMEOUT_MS = 10_000;
const RETRY_COOLDOWN_MS = 3_000;

export type BackendErrorCode =
  | "AUTHENTICATION"
  | "BUSY"
  | "CONFIGURATION"
  | "INVALID_INPUT"
  | "INVALID_RESPONSE"
  | "TIMEOUT"
  | "UNAVAILABLE"
  | "UNKNOWN_RESULT";

const TRANSIENT_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH",
  "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED", "UND_ERR_SOCKET",
]);

const TRANSIENT_ERROR_NAMES = new Set([
  "ConnectTimeoutError", "HeadersTimeoutError", "BodyTimeoutError", "SocketError",
]);

export class BackendError extends Error {
  readonly code: BackendErrorCode;
  readonly temporary: boolean;
  readonly httpStatus?: number;
  readonly failureKind?: "EMPTY_QUOTA" | "NO_LOCK" | "RATE_LIMITED";
  readonly unavailability?: AccountUnavailability;
  readonly transportCode?: string;
  /** AG-03: server-requested Retry-After wait in milliseconds (429/503/408/504), when provided. */
  readonly retryAfterMs?: number;

  constructor(code: BackendErrorCode, options?: { temporary?: boolean; detail?: string; httpStatus?: number; transportCode?: string; failureKind?: "EMPTY_QUOTA" | "NO_LOCK" | "RATE_LIMITED"; unavailability?: AccountUnavailability; retryAfterMs?: number }) {
    super(options?.detail ? `Backend error (${code}): ${options.detail}` : `Backend error (${code})`);
    this.name = "BackendError";
    this.code = code;
    this.temporary = options?.temporary === true;
    this.httpStatus = options?.httpStatus;
    this.failureKind = options?.failureKind;
    this.unavailability = options?.unavailability;
    this.transportCode = options?.transportCode;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;

/**
 * AG-03: parse an HTTP Retry-After header (delta-seconds or HTTP-date) into a bounded wait in ms.
 * Missing/malformed/negative values yield undefined (callers keep their own exponential backoff).
 */
export function parseRetryAfterMs(value: string | null | undefined, nowMs: number = Date.now()): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  if (/^-\d+$/.test(trimmed)) return undefined;
  if (!/[a-z]/i.test(trimmed)) return undefined;
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  return Math.min(Math.max(0, at - nowMs), MAX_RETRY_AFTER_MS);
}

export interface BackendBucket {
  id: string;
  window: string;
  remainingFraction: number;
  resetTime: string;
  observedAt?: number;
  disabled?: boolean;
}

export interface BackendQuotaGroup {
  name: string;
  buckets: BackendBucket[];
}

export interface BackendQuota {
  lastUpdated: number | null;
  subscriptionTier: string | null;
  forbidden: boolean;
  forbiddenReason?: string;
  automationRestricted?: boolean;
  groups: BackendQuotaGroup[];
  models: { name: string; percentage: number; resetTime: string }[];
}

export interface BackendAccount {
  id: string;
  email: string;
  name: string | null;
  /** account-provider v1 (P11): backend ordering priority; absent on older responses. */
  priority?: number;
  /** account-provider v1 (P11): backend is_current flag; absent on older responses. */
  isCurrent?: boolean;
  disabled: boolean;
  disabledReason?: string;
  disabledAt?: number;
  validationBlocked?: boolean;
  validationBlockedReason?: string;
  validationBlockedUntil?: number;
  validationUrl?: string;
  banned?: boolean;
  bannedCode?: string;
  bannedReason?: string;
  banAppealUrl?: string;
  proxyDisabled?: boolean;
  proxyDisabledReason?: string;
  quota: BackendQuota | null;
}

export interface BackendAuthorization {
  url: string;
  state: string;
  redirectUri: string;
}

export interface ManagedToolsConfig {
  port: number;
  token: string;
  sha256: string;
}

export function managedToolsPaths(pluginDataDir: string, platform: NodeJS.Platform = process.platform) {
  const root = join(pluginDataDir, "managed-tools");
  const dataDir = join(root, "data");
  return {
    root,
    dataDir,
    executable: join(root, platform === "win32" ? "antigravity-server.exe" : "antigravity-server"),
    manifest: join(root, "deployment.json"),
    config: join(dataDir, "gui_config.json"),
    accountsDir: join(dataDir, "accounts"),
  };
}

function asRecord(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new BackendError("INVALID_RESPONSE");
  return v as Record<string, unknown>;
}

function asStr(v: unknown): string {
  if (typeof v !== "string" || !v) throw new BackendError("INVALID_RESPONSE");
  return v;
}

function asOptStr(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function asBoundedNum(v: unknown, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) {
    throw new BackendError("INVALID_RESPONSE");
  }
  return v;
}

function isAccountId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function isLoopbackCallback(url: URL): boolean {
  return url.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    url.pathname === "/oauth-callback" &&
    url.port !== "" &&
    !url.username &&
    !url.password;
}

function parseQuota(value: unknown): BackendQuota {
  const d = asRecord(value);
  const rawGroups = Array.isArray(d.quota_groups) ? d.quota_groups : [];
  const rawModels = Array.isArray(d.models) ? d.models : [];
  const forbiddenReason = safeBackendReason(d.forbidden_reason, "restricted");
  return {
    lastUpdated: typeof d.last_updated === "number" && Number.isSafeInteger(d.last_updated) ? d.last_updated : null,
    subscriptionTier: asOptStr(d.subscription_tier),
    forbidden: d.is_forbidden === true || d.forbidden === true,
    ...(forbiddenReason ? { forbiddenReason } : {}),
    ...(d.automation_restricted === true || d.automationRestricted === true || forbiddenReason ? { automationRestricted: true } : {}),
    groups: rawGroups.map((g) => {
      const grp = asRecord(g);
      const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
      return {
        name: asStr(grp.display_name),
        buckets: buckets.map((b) => {
          const bkt = asRecord(b);
          const observedAt = typeof bkt.observed_at === "number" && Number.isSafeInteger(bkt.observed_at) && bkt.observed_at > 0
            ? bkt.observed_at
            : undefined;
          return {
            id: asStr(bkt.bucket_id),
            window: asStr(bkt.window),
            remainingFraction: asBoundedNum(bkt.remaining_fraction, 1),
            resetTime: asOptStr(bkt.reset_time) ?? "",
            ...(observedAt !== undefined ? { observedAt } : {}),
            ...(bkt.disabled === true ? { disabled: true } : {}),
          };
        }),
      };
    }),
    models: rawModels.map((m) => {
      const mdl = asRecord(m);
      return {
        name: asStr(mdl.name),
        percentage: asBoundedNum(mdl.percentage, 100),
        resetTime: asOptStr(mdl.reset_time) ?? "",
      };
    }),
  };
}

function parseAccount(value: unknown): BackendAccount {
  const d = asRecord(value);
  const id = asStr(d.id);
  if (!isAccountId(id)) throw new BackendError("INVALID_RESPONSE");
  const email = asStr(d.email).trim().toLowerCase();
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new BackendError("INVALID_RESPONSE");
  }
  return {
    id,
    email,
    name: asOptStr(d.name),
    ...(typeof d.priority === "number" && Number.isFinite(d.priority) ? { priority: d.priority } : {}),
    ...(d.is_current === true ? { isCurrent: true } : {}),
    disabled: d.disabled === true,
    disabledReason: safeBackendReason(d.disabled_reason, "needs-auth"),
    disabledAt: normalizedEpoch(d.disabled_at),
    validationBlocked: d.validation_blocked === true,
    validationBlockedReason: safeBackendReason(d.validation_blocked_reason, "validation-required"),
    validationBlockedUntil: normalizedEpoch(d.validation_blocked_until),
    validationUrl: safeGoogleAccountUrl(d.validation_url) ?? diagnoseAccountFieldText(typeof d.validation_blocked_reason === "string" ? d.validation_blocked_reason.slice(0, 8192) : "").health?.actionUrl,
    banned: d.banned === true,
    bannedCode: safeBanCode(d.banned_code),
    bannedReason: safeBackendReason(d.banned_reason, "banned"),
    banAppealUrl: safeGoogleAccountUrl(d.ban_appeal_url),
    proxyDisabled: d.proxy_disabled === true,
    proxyDisabledReason: safeBackendReason(d.proxy_disabled_reason, "restricted"),
    quota: d.quota == null ? null : parseQuota(d.quota),
  };
}

export function backendAccountUnavailability(account?: BackendAccount): AccountUnavailability | undefined {
  if (!account) return;
  if (account.banned) return makeUnavailable("banned", { actionUrl: account.banAppealUrl, bannedCode: account.bannedCode });
  if (account.disabled || account.disabledReason === "AUTHORIZATION_REQUIRED") return makeUnavailable("needs-auth");
  if (account.validationBlocked || account.validationBlockedReason === "VALIDATION_REQUIRED") {
    return makeUnavailable("validation-required", { actionUrl: account.validationUrl, blockedUntil: account.validationBlockedUntil });
  }
  const reason = account.quota?.forbiddenReason;
  if (reason === "BANNED") return makeUnavailable("banned", { actionUrl: account.banAppealUrl, bannedCode: account.bannedCode });
  if (reason === "VALIDATION_REQUIRED") return makeUnavailable("validation-required", { actionUrl: account.validationUrl, blockedUntil: account.validationBlockedUntil });
  if (reason === "AUTHORIZATION_REQUIRED") return makeUnavailable("needs-auth");
  if (account.proxyDisabled || account.quota?.forbidden || account.quota?.automationRestricted) return makeUnavailable("restricted");
}

type BackendRequestOptions = {
  method: "GET" | "POST" | "DELETE";
  timeoutMs: number;
  json?: boolean;
  mutates?: boolean;
  signal?: AbortSignal;
  accountScoped?: boolean;
  body?: Record<string, unknown>;
};

const MAX_DIAGNOSTIC_BYTES = 8 * 1024;
async function readDiagnostic(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let remaining = MAX_DIAGNOSTIC_BYTES;
  let text = "";
  const abort = () => { void reader.cancel().catch(() => undefined); };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    while (remaining > 0) {
      const part = await reader.read();
      if (part.done) break;
      const bytes = part.value.subarray(0, remaining);
      remaining -= bytes.length;
      text += decoder.decode(bytes, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", abort);
    abort();
    reader.releaseLock();
  }
}

function parseAuthorization(value: unknown): BackendAuthorization {
  try {
    const url = new URL(asStr(asRecord(value).url));
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (
      url.origin !== "https://accounts.google.com" ||
      url.pathname !== "/o/oauth2/v2/auth" ||
      url.username ||
      url.password ||
      !state ||
      !redirectUri ||
      !isLoopbackCallback(new URL(redirectUri))
    ) {
      throw new BackendError("INVALID_RESPONSE");
    }
    return { url: url.href, state, redirectUri };
  } catch {
    throw new BackendError("INVALID_RESPONSE");
  }
}

function parseCallbackCode(input: string, grant: BackendAuthorization): string {
  const text = input.trim();
  if (text.length > 8192) throw new BackendError("INVALID_INPUT");
  if (text.startsWith("http")) {
    let url: URL | null = null;
    try { url = new URL(text); } catch { url = null; }
    const code = url?.searchParams.get("code");
    if (
      !url ||
      !isLoopbackCallback(url) ||
      url.origin !== new URL(grant.redirectUri).origin ||
      url.searchParams.get("state") !== grant.state ||
      !code
    ) {
      throw new BackendError("INVALID_INPUT");
    }
    return parseCallbackCode(code, grant);
  }
  if (!/^[A-Za-z0-9_/+.-]{1,2048}$/.test(text)) throw new BackendError("INVALID_INPUT");
  return text;
}

type SafePathStat = { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean; nlink: number; size: number };

interface SafePathOps {
  lstat(path: string): Promise<SafePathStat>;
  realpath(path: string): Promise<string>;
}

const SAFE_PATH_OPS: SafePathOps = { lstat, realpath };

function unsafeManagedToolsPath(): BackendError {
  return new BackendError("CONFIGURATION", { detail: "unsafe managed-tools path" });
}

/** Strip Win32 extended-length/device namespaces so `\\?\C:\x` compares equal to `C:\x`. */
function stripWin32Namespace(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return "\\\\" + value.slice(8);
  if (value.startsWith("\\\\?\\") || value.startsWith("\\\\.\\")) return value.slice(4);
  return value;
}

function win32PathSegments(value: string): string[] {
  return stripWin32Namespace(value).replace(/\//g, "\\").replace(/\\+$/g, "").split("\\").filter((segment) => segment.length > 0);
}

/** True only for a syntactically valid DOS 8.3 short component (e.g. `ADMINI~1`, `PROGRA~1.EXE`). */
function isWin32ShortAliasSegment(segment: string): boolean {
  const match = /^([^~]{1,6})~(\d+)(?:\.[^.]{1,3})?$/.exec(segment);
  if (!match) return false;
  return match[1]!.length + 1 + match[2]!.length <= 8;
}

/**
 * R114 F2: decide whether a realpath result is the canonical long-path spelling of the target.
 * POSIX stays byte-exact. On Windows, every segment must be either case-insensitively equal or
 * an 8.3 short alias on the target side mapped to its single long-name expansion. This is only
 * consulted AFTER every component of the target was lstat-verified to be a real (non-reparse)
 * directory/file, so an alias can never mask a symlink/junction redirect.
 */
export function isCanonicalWin32Spelling(target: string, resolved: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return target === resolved;
  const targetSegments = win32PathSegments(target);
  const resolvedSegments = win32PathSegments(resolved);
  if (targetSegments.length !== resolvedSegments.length) return false;
  for (let i = 0; i < targetSegments.length; i += 1) {
    const expected = targetSegments[i]!;
    const actual = resolvedSegments[i]!;
    if (expected.toLowerCase() === actual.toLowerCase()) continue;
    if (actual.length > 0 && isWin32ShortAliasSegment(expected)) continue;
    return false;
  }
  return true;
}

/**
 * Walk root → target with lstat, rejecting any symlink/junction/reparse-point component. Node's
 * lstat reports name-surrogate reparse points (symlinks, junctions, mounted-folder links) as
 * symbolic links; checking each prefix closes the ancestor hole a final-component-only lstat has.
 */
async function lstatWin32PathWithoutReparse(norm: string, ops: SafePathOps): Promise<SafePathStat> {
  const root = parse(norm).root;
  if (!root) throw unsafeManagedToolsPath();
  let current = root;
  let info = await ops.lstat(current);
  if (info.isSymbolicLink()) throw unsafeManagedToolsPath();
  for (const segment of norm.slice(root.length).split("\\").filter((part) => part.length > 0)) {
    current = current.endsWith("\\") ? current + segment : current + "\\" + segment;
    info = await ops.lstat(current);
    if (info.isSymbolicLink()) throw unsafeManagedToolsPath();
  }
  return info;
}

async function requireSafePath(path: string, directory: boolean, ops: SafePathOps = SAFE_PATH_OPS) {
  const norm = resolve(path);
  const info = process.platform === "win32" ? await lstatWin32PathWithoutReparse(norm, ops) : await ops.lstat(norm);
  const real = await ops.realpath(norm);
  if (!isCanonicalWin32Spelling(norm, real, process.platform)) throw unsafeManagedToolsPath();
  if ((directory ? !info.isDirectory() : !info.isFile()) || (!directory && info.nlink !== 1)) {
    throw unsafeManagedToolsPath();
  }
  return info;
}

async function loadValidatedConfig(paths: ReturnType<typeof managedToolsPaths>): Promise<ManagedToolsConfig> {
  await Promise.all([requireSafePath(paths.root, true), requireSafePath(paths.dataDir, true)]);
  const [manifestStat, configStat] = await Promise.all([
    requireSafePath(paths.manifest, false),
    requireSafePath(paths.config, false),
  ]);
  if (manifestStat.size > 64 * 1024 || configStat.size > 2 * 1024 * 1024) {
    throw new BackendError("CONFIGURATION", { detail: "config size limit exceeded" });
  }
  const manifest = JSON.parse((await readFile(paths.manifest, "utf8")).replace(/^\uFEFF/, "")) as Record<string, unknown>;
  const settings = JSON.parse((await readFile(paths.config, "utf8")).replace(/^\uFEFF/, "")) as Record<string, unknown>;
  if (manifest?.version !== VERSION || typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(manifest.sha256)) {
    throw new BackendError("CONFIGURATION", { detail: "invalid deployment manifest" });
  }
  const proxy = (settings?.proxy && typeof settings.proxy === "object" ? settings.proxy : {}) as Record<string, unknown>;
  const warmup = (settings?.scheduled_warmup && typeof settings.scheduled_warmup === "object" ? settings.scheduled_warmup : {}) as Record<string, unknown>;
  if (settings?.auto_refresh !== false || settings?.startup_refresh !== false ||
      warmup.enabled !== false || proxy.allow_lan_access !== false || proxy.auth_mode !== "strict") {
    throw new BackendError("CONFIGURATION", { detail: "unsafe managed-tools settings" });
  }
  const port = proxy.port;
  const apiKey = proxy.api_key;
  const adminKey = proxy.admin_password;
  const validKey = (k: unknown): k is string => typeof k === "string" && /^[!-~]{32,256}$/.test(k);
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535 || port === 7897 ||
      !validKey(apiKey) || (adminKey != null && adminKey !== "" && !validKey(adminKey))) {
    throw new BackendError("CONFIGURATION", { detail: "invalid port or auth token" });
  }
  return {
    port,
    token: validKey(adminKey) ? adminKey : apiKey,
    sha256: manifest.sha256.toLowerCase(),
  };
}

async function computeSha256(filePath: string): Promise<string> {
  await requireSafePath(filePath, false);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function controlledEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(ABV_.*|API_KEY|WEB_PASSWORD|AUTH_MODE|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(k)) {
      env[k] = v;
    }
  }
  return { ...env, ABV_DATA_DIR: resolve(dataDir), ABV_BIND_LOCAL_ONLY: "1", ABV_AUTH_MODE: "strict" };
}

function knownTransportCode(error: unknown): string | undefined {
  let cur: unknown = error;
  for (let depth = 0; depth < 3 && cur && typeof cur === "object"; depth++) {
    const { code, name, cause } = cur as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof code === "string" && TRANSIENT_CODES.has(code)) return code;
    if (typeof name === "string" && TRANSIENT_ERROR_NAMES.has(name)) return name;
    cur = cause;
  }
  return undefined;
}

async function readJsonLimited(response: Response, signal: AbortSignal, readOnly: boolean): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new BackendError("INVALID_RESPONSE");
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new BackendError("INVALID_RESPONSE");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    abort();
    if (error instanceof BackendError) throw error;
    if (signal.aborted) {
      throw new BackendError(readOnly ? "TIMEOUT" : "UNKNOWN_RESULT", { temporary: readOnly });
    }
    const transportCode = knownTransportCode(error);
    if (readOnly && transportCode) throw new BackendError("UNAVAILABLE", { temporary: true, transportCode });
    throw new BackendError("INVALID_RESPONSE");
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

async function persistManagedPort(configPath: string, nextPort: number): Promise<void> {
  await requireSafePath(configPath, false);
  const raw = (await readFile(configPath, "utf8")).replace(/^\uFEFF/, "");
  const settings = JSON.parse(raw) as Record<string, unknown>;
  if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
      !settings.proxy || typeof settings.proxy !== "object" || Array.isArray(settings.proxy)) {
    throw new BackendError("CONFIGURATION", { detail: "invalid gui_config.json structure" });
  }
  (settings.proxy as Record<string, unknown>).port = nextPort;
  await atomicWriteFile(configPath, JSON.stringify(settings, null, 2) + "\n");
}

/**
 * Manages the local loopback `antigravity-server` daemon (`antigravity-server.exe` on Windows)
 * and exposes typed account/quota/OAuth operations.
 * Supports `adoptExisting` for read-only diagnostics when another instance already owns the loopback port.
 */
export class ManagedBackend {
  readonly paths: ReturnType<typeof managedToolsPaths>;
  readonly #fetch: typeof fetch;
  readonly #adoptExisting: boolean;
  readonly #autoProvision: boolean;
  readonly #pickPort: (excludePorts?: Iterable<number>) => Promise<number>;
  readonly #portWaitAttempts: number;
  readonly #portWaitIntervalMs: number;
  readonly #spawnProcess: typeof spawn;
  /**
   * v0.7.0: production termination goes through the SDK terminateProcess (Windows process-tree
   * taskkill /T /F, POSIX SIGKILL) so a managed server behind a launcher can never leave orphan
   * descendants. Injectable because test fakes are EventEmitter children without exitCode/pid
   * semantics; they supply a kill-based fake instead of running real taskkill against fake pids.
   */
  readonly #terminateProcess: (child: ChildProcess) => Promise<void>;
  #config: ManagedToolsConfig | null = null;
  #child: ReturnType<typeof spawn> | null = null;
  #childRunning = false;
  #starting: Promise<ManagedToolsConfig> | null = null;
  #disposed = false;
  #retryAt = 0;
  #authorization: BackendAuthorization | null = null;
  #authLock = false;

  constructor(
    pluginDataDir: string,
    options: {
      fetch?: typeof fetch;
      adoptExisting?: boolean;
      autoProvision?: boolean;
      platform?: NodeJS.Platform;
      pickPort?: (excludePorts?: Iterable<number>) => Promise<number>;
      portWaitAttempts?: number;
      portWaitIntervalMs?: number;
      spawnProcess?: typeof spawn;
      terminateProcess?: (child: ChildProcess) => Promise<void>;
    } = {},
  ) {
    this.paths = managedToolsPaths(pluginDataDir, options.platform);
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#adoptExisting = options.adoptExisting === true;
    this.#autoProvision = options.autoProvision !== false;
    this.#pickPort = options.pickPort ?? pickLoopbackPort;
    this.#portWaitAttempts = Math.max(1, options.portWaitAttempts ?? 15);
    this.#portWaitIntervalMs = Math.max(10, options.portWaitIntervalMs ?? 200);
    // v0.7.0: the SDK spawnProcess adds Windows command-script handling + safe argv quoting and
    // always hides the window; the resident-service contract (stdio ignore, close/error events,
    // pid tracking) is unchanged.
    this.#spawnProcess = options.spawnProcess ?? (sdkSpawnProcess as unknown as typeof spawn);
    this.#terminateProcess = options.terminateProcess ?? ((child) => sdkTerminateProcess(child));
  }

  accountJsonPath(accountId: string): string {
    if (!isAccountId(accountId)) throw new BackendError("INVALID_INPUT");
    return join(this.paths.accountsDir, `${accountId}.json`);
  }

  hasActiveAuthorization(): boolean {
    return this.#authorization !== null;
  }

  async ensureReady(): Promise<ManagedToolsConfig> {
    if (this.#disposed) throw new BackendError("UNAVAILABLE", { detail: "disposed" });
    if (this.#config && (this.#childRunning || this.#adoptExisting)) return this.#config;
    if (!this.#starting) {
      if (Date.now() < this.#retryAt) throw new BackendError("UNAVAILABLE", { temporary: true });
      this.#starting = this.#startOnce()
        .catch((error) => {
          this.#retryAt = Date.now() + RETRY_COOLDOWN_MS;
          throw error;
        })
        .finally(() => {
          this.#starting = null;
        });
    }
    return this.#starting;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#starting?.catch(() => undefined);
    const child = this.#child;
    this.#child = null;
    this.#config = null;
    if (!child || !this.#childRunning) return;
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    void this.#terminateProcess(child).catch(() => {});
    await Promise.race([closed, sleep(3_000)]);
  }

  async listAccounts(timeoutMs = 15_000, signal?: AbortSignal): Promise<BackendAccount[]> {
    return (await this.listAccountsWithCurrent(timeoutMs, signal)).accounts;
  }

  /** account-provider v1 (P11): same read-only GET, also exposing the backend's current account. */
  async listAccountsWithCurrent(timeoutMs = 15_000, signal?: AbortSignal): Promise<{ accounts: BackendAccount[]; currentAccountId: string | null }> {
    const data = asRecord(await this.#request("/api/accounts", { method: "GET", timeoutMs, signal }));
    if (!Array.isArray(data.accounts)) throw new BackendError("INVALID_RESPONSE");
    const currentAccountId = typeof data.current_account_id === "string" && isAccountId(data.current_account_id)
      ? data.current_account_id
      : null;
    return { accounts: data.accounts.map(parseAccount), currentAccountId };
  }

  async fetchQuota(accountId: string, timeoutMs = 15_000, signal?: AbortSignal): Promise<BackendQuota> {
    if (!isAccountId(accountId)) throw new BackendError("INVALID_INPUT");
    return parseQuota(await this.#request(`/api/accounts/${accountId}/quota`, { method: "GET", timeoutMs, signal, accountScoped: true }));
  }

  /**
   * 5.0.4 returns HTTP 200 even where the targeted upstream diagnostic was a 403.
   * Hard invariant (enforced by diagnoseBackendResponse): a probe timeout, a 403 Sandbox
   * Service Lockdown, an HTML / non-JSON rejection body (e.g. an enterprise UberProxy 403
   * page), or any 5xx is an observation failure and NEVER attaches an account lock; only
   * structured account-level evidence (banned / validation / needs-auth) may return
   * unavailability. The diagnostic model stays pinned to the flash tier the managed server
   * accepts; callers may override it once a newer verified catalog model is available.
   */
  async probeAccount(accountId: string, timeoutMs = 15_000, signal?: AbortSignal, model = PROBE_MODEL): Promise<AccountUnavailability | undefined> {
    if (!isAccountId(accountId)) throw new BackendError("INVALID_INPUT");
    const d = asRecord(await this.#request("/api/proxy/test-model", {
      method: "POST", timeoutMs: Math.min(timeoutMs, 15_000), signal, accountScoped: true,
      body: { model, targetAccountId: accountId },
    }));
    if (typeof d.success !== "boolean" || (d.account_id != null && d.account_id !== accountId)) {
      throw new BackendError("INVALID_RESPONSE");
    }
    if (d.success) return;
    const status = typeof d.status === "number" ? d.status : undefined;
    const text = [d.error, d.message].filter((v): v is string => typeof v === "string").join("\n");
    // Sandbox lockdown is an environment restriction on the diagnostic path, not an account lock.
    if (/sandbox(?:\s+service)?\s+lockdown/i.test(text)) return;
    const diagnostic = diagnoseBackendResponse(text.slice(0, MAX_DIAGNOSTIC_BYTES), status);
    if (diagnostic.health) return diagnostic.health;
    if (diagnostic.rateLimited) throw new BackendError("UNAVAILABLE", { httpStatus: status, temporary: true, failureKind: "RATE_LIMITED" });
    if (status === 429 || status === 408 || status === 504 || (status !== undefined && status >= 500)) {
      throw new BackendError(status === 408 || status === 504 ? "TIMEOUT" : "UNAVAILABLE", { httpStatus: status, temporary: true });
    }
    // An upstream 401/403 without structured account evidence (HTML ACL page, plain text) is a
    // temporary observation failure on the diagnostic path, not an account conclusion.
    if (status === 401 || status === 403) {
      throw new BackendError("UNAVAILABLE", { httpStatus: status, temporary: true });
    }
  }

  async clearAccountForbidden(accountId: string, timeoutMs = 15_000, signal?: AbortSignal): Promise<void> {
    if (!isAccountId(accountId)) throw new BackendError("INVALID_INPUT");
    try {
      await this.#request("/api/accounts/" + accountId + "/clear-forbidden", {
        method: "POST", json: false, mutates: true, timeoutMs: Math.min(timeoutMs, 15_000), signal, accountScoped: true,
      });
    } catch (error) {
      if (!(error instanceof BackendError) || error.failureKind !== "NO_LOCK") throw error;
    }
  }

  async beginAuthorization(): Promise<BackendAuthorization> {
    if (this.#authorization || this.#authLock) throw new BackendError("BUSY");
    this.#authLock = true;
    try {
      const grant = parseAuthorization(await this.#request("/api/accounts/oauth/prepare", {
        method: "POST", timeoutMs: 20_000, mutates: true,
      }));
      this.#authorization = grant;
      return { ...grant };
    } finally {
      this.#authLock = false;
    }
  }

  async submitAuthorizationCode(code: string, state: string): Promise<BackendAccount> {
    const grant = this.#authorization;
    if (!grant || grant.state !== state || this.#authLock) throw new BackendError("INVALID_INPUT");
    const callback = new URL(grant.redirectUri);
    if (callback.hostname === "localhost") callback.hostname = "127.0.0.1";
    callback.searchParams.set("code", parseCallbackCode(code, grant));
    callback.searchParams.set("state", state);
    this.#authLock = true;
    try {
      await this.#send(callback.href, { method: "GET", json: false, mutates: true, timeoutMs: 20_000 }, {});
      const account = parseAccount(await this.#request("/api/accounts/oauth/complete", {
        method: "POST", timeoutMs: 5 * 60_000, mutates: true,
      }));
      this.#authorization = null;
      return account;
    } catch (error) {
      const retryable = error instanceof BackendError && (error.temporary || error.code === "TIMEOUT" || error.code === "UNKNOWN_RESULT");
      if (!retryable) this.#authorization = null;
      throw error;
    } finally {
      this.#authLock = false;
    }
  }

  async completeAuthorization(): Promise<BackendAccount> {
    if (!this.#authorization || this.#authLock) throw new BackendError("INVALID_INPUT");
    this.#authLock = true;
    try {
      const account = parseAccount(await this.#request("/api/accounts/oauth/complete", {
        method: "POST", timeoutMs: 5 * 60_000, mutates: true,
      }));
      this.#authorization = null;
      return account;
    } catch (error) {
      const retryable = error instanceof BackendError && (error.temporary || error.code === "TIMEOUT" || error.code === "UNKNOWN_RESULT");
      if (!retryable) this.#authorization = null;
      throw error;
    } finally {
      this.#authLock = false;
    }
  }

  async cancelAuthorization(): Promise<void> {
    if (this.#authLock) throw new BackendError("BUSY");
    try {
      await this.#request("/api/accounts/oauth/cancel", { method: "POST", json: false, mutates: true, timeoutMs: 15_000 });
    } finally {
      this.#authorization = null;
    }
  }

  async removeAccount(accountId: string): Promise<void> {
    if (!isAccountId(accountId)) throw new BackendError("INVALID_INPUT");
    await this.#request(`/api/accounts/${accountId}`, { method: "DELETE", json: false, mutates: true, timeoutMs: 15_000 });
  }

  async #startOnce(): Promise<ManagedToolsConfig> {
    if (this.#adoptExisting) {
      const adopted = await loadValidatedConfig(this.paths).catch(() => null);
      if (adopted) {
        const adoptedEndpoint = `http://${LOOPBACK}:${adopted.port}/api/accounts`;
        const status = await this.#probe(adoptedEndpoint, adopted.token).catch(() => 0);
        if (status === 200) {
          this.#config = adopted;
          return adopted;
        }
      }
    }

    if (this.#autoProvision) {
      await ensureManagedToolsProvisioned(this.paths);
    }

    const cfg = await loadValidatedConfig(this.paths);
    const endpoint = `http://${LOOPBACK}:${cfg.port}/api/accounts`;

    if (this.#adoptExisting) {
      const status = await this.#probe(endpoint, cfg.token).catch(() => 0);
      if (status === 200) {
        this.#config = cfg;
        return cfg;
      }
    }

    const actualHash = await computeSha256(this.paths.executable).catch(() => "");
    if (actualHash !== cfg.sha256) {
      throw new BackendError("CONFIGURATION", { detail: `${basename(this.paths.executable)} sha256 mismatch` });
    }

    const isPortOccupied = async (port: number): Promise<boolean> =>
      !(await isLoopbackPortAvailable(port)) ||
      (await this.#probe(`http://${LOOPBACK}:${port}/api/accounts`).then(() => true, () => false));

    // Wait briefly if a previous plugin instance is still releasing the port during reload.
    let portInUse = true;
    for (let i = 0; i < this.#portWaitAttempts; i++) {
      portInUse = await isPortOccupied(cfg.port);
      if (!portInUse) break;
      if (i < this.#portWaitAttempts - 1) {
        await sleep(this.#portWaitIntervalMs);
      }
    }

    let effectiveCfg = cfg;
    let effectiveEndpoint = endpoint;
    if (portInUse) {
      const fallbackPort = await this.#pickPort([cfg.port]);
      if (!Number.isInteger(fallbackPort) || fallbackPort < 1024 || fallbackPort > 65535 ||
          fallbackPort === 7897 || fallbackPort === cfg.port) {
        throw new BackendError("CONFIGURATION", { detail: "invalid allocated fallback managed-tools port" });
      }
      await persistManagedPort(this.paths.config, fallbackPort).catch(() => undefined);
      console.warn(
        `[antigravity-accounts] managed-tools port ${cfg.port} is in use; switched to loopback port ${fallbackPort}`,
      );
      effectiveCfg = { ...cfg, port: fallbackPort };
      effectiveEndpoint = `http://${LOOPBACK}:${effectiveCfg.port}/api/accounts`;
    }

    if (this.#disposed) throw new BackendError("UNAVAILABLE");
    const child = this.#spawnProcess(
      this.paths.executable,
      ["--host", LOOPBACK, "--port", String(effectiveCfg.port), "--no-web"],
      {
        cwd: this.paths.root,
        env: controlledEnv(this.paths.dataDir),
        stdio: "ignore",
        windowsHide: true,
      },
    );
    this.#child = child;
    this.#childRunning = Boolean(child.pid);
    child.once("close", () => {
      this.#childRunning = false;
      if (this.#child === child) {
        this.#child = null;
        this.#config = null;
      }
    });
    child.on("error", () => {
      this.#childRunning = false;
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    try {
      while (Date.now() < deadline) {
        if (this.#disposed || !this.#childRunning) throw new BackendError("UNAVAILABLE");
        const anonStatus = await this.#probe(effectiveEndpoint).catch(() => 0);
        if (anonStatus === 401 || anonStatus === 403) {
          const authStatus = await this.#probe(effectiveEndpoint, effectiveCfg.token).catch(() => 0);
          if (authStatus === 200) {
            this.#config = effectiveCfg;
            return effectiveCfg;
          }
          throw new BackendError("AUTHENTICATION");
        }
        await sleep(125);
      }
      throw new BackendError("TIMEOUT");
    } catch (error) {
      void this.#terminateProcess(child).catch(() => {});
      this.#childRunning = false;
      this.#child = null;
      throw error;
    }
  }

  async #probe(url: string, token?: string): Promise<number> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_200);
    try {
      const res = await this.#fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        redirect: "error",
        signal: controller.signal,
      });
      void res.body?.cancel().catch(() => undefined);
      return res.status;
    } finally {
      clearTimeout(timer);
    }
  }

  async #request(path: string, opts: BackendRequestOptions): Promise<unknown> {
    const deadlineError = new BackendError("TIMEOUT", { temporary: true });
    if (opts.signal?.aborted) throw deadlineError;
    const cfg = await awaitWithAbort(this.ensureReady(), opts.signal, deadlineError);
    if (opts.signal?.aborted) throw deadlineError;
    return this.#send(`http://${LOOPBACK}:${cfg.port}${path}`, opts, { Authorization: `Bearer ${cfg.token}` });
  }

  async #send(
    url: string,
    opts: BackendRequestOptions,
    headers: Record<string, string>,
  ): Promise<unknown> {
    const controller = new AbortController();
    const signal = controller.signal;
    const abort = () => controller.abort();
    if (opts.signal?.aborted) abort();
    else opts.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, opts.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: opts.method,
          headers: opts.body ? { ...headers, "Content-Type": "application/json" } : headers,
          body: opts.body ? JSON.stringify(opts.body) : undefined,
          redirect: "error",
          signal,
        });
      } catch (error) {
        if (signal.aborted) {
          throw new BackendError(opts.mutates ? "UNKNOWN_RESULT" : "TIMEOUT", { temporary: !opts.mutates });
        }
        const transportCode = knownTransportCode(error);
        throw new BackendError(opts.mutates ? "UNKNOWN_RESULT" : "UNAVAILABLE", {
          temporary: !opts.mutates && transportCode !== undefined,
          transportCode,
        });
      }
      if (!response.ok) {
        const httpStatus = response.status;
        const raw = await readDiagnostic(response, signal).catch(() => "");
        if (signal.aborted) throw new BackendError(opts.mutates ? "UNKNOWN_RESULT" : "TIMEOUT", { temporary: !opts.mutates });
        // AG-03: honour the server's Retry-After on rate limits / transient statuses. The store
        // turns it into the per-account exponential backoff instead of hammering the upstream.
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), Date.now());
        // The local strict-auth middleware itself returns an empty 401; it is not evidence about an account.
        const diagnostic = diagnoseBackendResponse(raw, httpStatus,
          opts.accountScoped === true && !(httpStatus === 401 && !raw.trim()));
        // Account locks come ONLY from structured account-level evidence in the body, never
        // from a bare status code: HTML / non-JSON 401/403 (e.g. an enterprise UberProxy ACL
        // page) and 5xx are temporary observation failures that keep the account available.
        const unavailability = opts.accountScoped ? diagnostic.health : undefined;
        if (diagnostic.noLock) throw new BackendError("INVALID_RESPONSE", { httpStatus, failureKind: "NO_LOCK" });
        if (httpStatus === 429 || diagnostic.rateLimited) throw new BackendError("UNAVAILABLE", { httpStatus, temporary: !opts.mutates, failureKind: "RATE_LIMITED", detail: "rate-limited", ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
        if (unavailability) throw new BackendError("AUTHENTICATION", { httpStatus, unavailability });
        if (httpStatus === 401 && !raw.trim()) throw new BackendError("AUTHENTICATION", { httpStatus });
        if (httpStatus === 409) throw new BackendError("BUSY", { httpStatus });
        if (opts.mutates && (httpStatus === 408 || httpStatus >= 500)) throw new BackendError("UNKNOWN_RESULT", { httpStatus });
        if (httpStatus === 408 || httpStatus === 504) throw new BackendError("TIMEOUT", { httpStatus, temporary: true, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
        const observationFailure = httpStatus >= 500 || httpStatus === 401 || httpStatus === 403;
        throw new BackendError("UNAVAILABLE", { httpStatus, temporary: !opts.mutates && observationFailure, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
      }
      if (opts.json === false) {
        void response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      return await readJsonLimited(response, signal, !opts.mutates);
    } finally {
      opts.signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
    }
  }
}
