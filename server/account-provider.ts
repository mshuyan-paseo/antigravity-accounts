/**
 * account-provider v1 (P11, ACCOUNT-PROVIDER-V1.md §2): a general, read-only, authenticated,
 * versioned local endpoint answering two questions only — which accounts exist with their
 * status/quota, and handing the agy login credential of one account to an authenticated local
 * caller. It knows nothing about evolution/print-mode/marks; it never switches the global
 * account, writes accounts, or touches any credential store.
 *
 * Independent endpoint + independent discovery file (`account-provider.json`); the frame shape
 * mirrors RuntimeBroker (one JSON line per frame) but the protocol is NOT shared with agy-bridge.
 * Discovery path for external callers: `<normalized PASEO_HOME else ~/.paseo>/plugin-data/antigravity-accounts/`
 * (same derivation as resolvePaseoHome in server/paseo-client.ts: trim + leading `~` expansion + resolve).
 *
 * Security: credentials exist only in memory and in the single response; the audit log records
 * op / email / result code / time and NEVER any token material.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { formatAgyTokenFile, type AgyTokenFile } from "./agy-token-format.ts";
import { maskEmails } from "./error-log.ts";
import { hardenWindowsTokenFile } from "./windows-acl.ts";
import type { BackendAccount, BackendQuota } from "./managed-backend.ts";
import type { NormalizedAccountQuota } from "./quota-store.ts";

export const ACCOUNT_PROVIDER_CONTRACT_VERSION = 1;
const MAX_FRAME = 64 * 1024;
const DEFAULT_PER_ACCOUNT_BUDGET_MS = 8_000;
const DEFAULT_TOTAL_BUDGET_MS = 20_000;
/** AG-06: bounded fan-out for refreshQuota (same scale as election/quota refresh concurrency). */
const REFRESH_QUOTA_CONCURRENCY = 5;
// Backend account ids are lowercase UUIDs (WinCredHelper.cs UuidPattern:23-26).
const ACCOUNT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Audit integrity: only these op names may ever reach the audit log. Caller-supplied op strings
// can be arbitrarily long or contain newlines (audit-line forgery), so anything else is "unknown".
const AUDITED_OPS = new Set(["listAccounts", "refreshQuota", "issueAgyCredential"]);

export type AccountProviderErrorCode =
  | "UNAUTHORIZED" | "VERSION_MISMATCH" | "NOT_FOUND"
  | "BACKEND_UNAVAILABLE" | "INVALID_REQUEST" | "INTERNAL";

export interface AccountProviderBackend {
  listAccountsWithCurrent(timeoutMs?: number): Promise<{ accounts: BackendAccount[]; currentAccountId: string | null }>;
  fetchQuota(accountId: string, timeoutMs?: number): Promise<BackendQuota>;
  accountJsonPath(accountId: string): string;
}

/**
 * R136 AG-3: injectable time source for refreshQuota budgets. Production defaults to the real
 * system clock and timers; tests inject a manual clock so "each account times out at its own
 * budget, concurrently" is asserted deterministically without load-sensitive wall-clock bounds.
 */
export interface AccountProviderClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const SYSTEM_CLOCK: AccountProviderClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>); },
};

export interface AccountProviderOptions {
  dataDir: string;
  backend: AccountProviderBackend;
  /** Success audit sink (stdout); defaults to console.log. Never receives token material or plaintext emails. */
  log?: (line: string) => void;
  /** Failure audit sink (stderr); defaults to console.warn. Dispatch 27: only failures use warn. */
  warn?: (line: string) => void;
  perAccountBudgetMs?: number;
  totalBudgetMs?: number;
  /** R136 AG-3: optional controllable clock/timer source; omitted in production (real timers). */
  clock?: AccountProviderClock;
  /**
   * v0.7.0 single-flight refresh delegate, wired to QuotaStore.fetchAccountQuota by the plugin
   * entry. When present, refreshQuota joins the store's shared read (in-flight dedup, per-account
   * read backoff and HostHealth accounting) instead of issuing a raw backend fetch that bypasses
   * all three. Absent (standalone/test use): the historical direct backend fetch is kept.
   */
  refreshQuotaShared?: (accountId: string, timeoutMs: number, signal?: AbortSignal) => Promise<NormalizedAccountQuota>;
}

interface ProviderQuotaWindow { window: string; remainingFraction: number; resetTime: string }
interface ProviderQuota {
  lastUpdated: string | null;
  groups: { name: string; windows: ProviderQuotaWindow[] }[];
  stale?: true;
}
interface ProviderAccount {
  id: string;
  email: string;
  priority: number;
  isCurrent: boolean;
  status: { disabled: boolean; banned: boolean; validationBlocked: boolean; forbidden: boolean };
  quota: ProviderQuota | null;
}

function quotaView(quota: BackendQuota | null | undefined): ProviderQuota | null {
  if (!quota) return null;
  return {
    lastUpdated: quota.lastUpdated == null ? null : new Date(quota.lastUpdated * 1000).toISOString(),
    groups: quota.groups.map((group) => ({
      name: group.name,
      windows: group.buckets.map((bucket) => ({
        window: bucket.window,
        remainingFraction: bucket.remainingFraction,
        resetTime: bucket.resetTime,
      })),
    })),
  };
}

function accountView(account: BackendAccount, currentAccountId: string | null): ProviderAccount {
  return {
    id: account.id,
    email: account.email,
    priority: account.priority ?? 0,
    isCurrent: account.isCurrent ?? account.id === currentAccountId,
    status: {
      disabled: account.disabled,
      banned: account.banned === true,
      validationBlocked: account.validationBlocked === true,
      forbidden: account.quota?.forbidden === true,
    },
    quota: quotaView(account.quota),
  };
}

function errorBody(code: AccountProviderErrorCode, message: string) {
  return { error: { code, message } };
}

/**
 * Renders a store-normalized quota through the SAME provider window shape as quotaView, so
 * refreshQuota responses stay byte-compatible whether they came from the shared store read or
 * the legacy direct backend fetch. Null reset readings serialize as "" (the backend's own
 * "no reset time" spelling), null remaining as 0.
 */
function providerQuotaFromNormalized(quota: NormalizedAccountQuota): ProviderQuota {
  const windowView = (window: string, reading: { remaining: number | null; resetAt: number | null } | null) =>
    reading
      ? [{
          window,
          remainingFraction: reading.remaining ?? 0,
          resetTime: reading.resetAt !== null ? new Date(reading.resetAt).toISOString() : "",
        }]
      : [];
  return {
    lastUpdated: quota.fetchedAt > 0 ? new Date(quota.fetchedAt).toISOString() : null,
    groups: quota.groups.map((group) => ({
      name: group.name,
      windows: [...windowView("5h", group.w5h), ...windowView("weekly", group.weekly)],
    })),
  };
}

function pidExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, clock: AccountProviderClock, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = clock.setTimeout(() => {
      onTimeout?.();
      reject(new Error("budget exceeded"));
    }, ms);
    promise.then(
      (value) => { clock.clearTimeout(timer); resolve(value); },
      (error) => { clock.clearTimeout(timer); reject(error); },
    );
  });
}

export class AccountProvider {
  readonly dataDir: string;
  readonly token = randomBytes(32).toString("hex");
  readonly address: string;
  readonly transport: "unix" | "pipe";
  readonly #backend: AccountProviderBackend;
  readonly #log: (line: string) => void;
  readonly #warn: (line: string) => void;
  readonly #refreshQuotaShared: AccountProviderOptions["refreshQuotaShared"];
  readonly #perAccountBudgetMs: number;
  readonly #totalBudgetMs: number;
  readonly #clock: AccountProviderClock;
  readonly #endpointFile: string;
  readonly #sockets = new Set<Socket>();
  #server: Server | null = null;
  #disposed = false;
  /** R114-r2 Z1: bumped by every dispose(); an in-flight start from an older generation must never publish. */
  #generation = 0;

  constructor(options: AccountProviderOptions) {
    this.dataDir = options.dataDir;
    this.#backend = options.backend;
    // Dispatch 27: by default successful ops go to stdout (console.log) and only
    // failures to stderr (console.warn). A caller that injects a single `log` sink
    // (tests / structured collectors) keeps receiving BOTH levels through it unless
    // it also injects a distinct `warn` sink.
    this.#log = options.log ?? ((line) => console.log(line));
    this.#warn = options.warn ?? options.log ?? ((line) => console.warn(line));
    this.#refreshQuotaShared = options.refreshQuotaShared;
    this.#perAccountBudgetMs = options.perAccountBudgetMs ?? DEFAULT_PER_ACCOUNT_BUDGET_MS;
    this.#totalBudgetMs = options.totalBudgetMs ?? DEFAULT_TOTAL_BUDGET_MS;
    this.#clock = options.clock ?? SYSTEM_CLOCK;
    const suffix = `${process.pid}-${randomBytes(8).toString("hex")}`;
    if (process.platform === "win32") {
      this.transport = "pipe";
      this.address = `\\\\.\\pipe\\paseo-agy-provider-${suffix}`;
    } else {
      this.transport = "unix";
      this.address = join(this.dataDir, `provider-${suffix}.sock`);
    }
    this.#endpointFile = join(this.dataDir, "account-provider.json");
  }

  async start(): Promise<void> {
    if (this.#server) throw new Error("account provider already started");
    const generation = this.#generation;
    this.#disposed = false;
    const ownsStart = (): boolean => this.#generation === generation && !this.#disposed;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    if (!ownsStart()) return;
    await this.#clearStaleEndpoint();
    if (!ownsStart()) return;
    await this.#cleanupStaleSockets();
    if (!ownsStart()) return;
    const server = createServer((socket) => this.#accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.address, () => { server.off("error", reject); resolve(); });
    });
    if (!ownsStart()) {
      // dispose() happened while listen was in flight: reclaim the just-bound listener/socket/endpoint.
      await this.#rollbackFailedStart(server);
      return;
    }
    this.#server = server;
    try {
      if (this.transport === "unix") {
        const { chmod } = await import("node:fs/promises");
        await chmod(this.address, 0o600).catch(() => undefined);
        if (!ownsStart()) {
          await this.#rollbackFailedStart(server);
          return;
        }
      }
      await this.#writeEndpoint();
      if (!ownsStart()) {
        // dispose() raced the discovery-file write: remove the file this instance just published.
        await this.#rollbackFailedStart(server);
        return;
      }
    } catch (error) {
      // R114 Z1: any failure after bind (e.g. discovery file blocked by a directory) must not
      // leave a live listener or `#server` set, otherwise the bounded auto-retry forever hits
      // "account provider already started". Fully roll back before rethrowing the original error.
      await this.#rollbackFailedStart(server);
      throw error;
    }
  }

  async #rollbackFailedStart(server: Server): Promise<void> {
    if (this.#server === server) this.#server = null;
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    await new Promise<void>((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
    if (this.transport === "unix") await unlink(this.address).catch(() => undefined);
    try {
      const raw = JSON.parse(await readFile(this.#endpointFile, "utf8")) as Record<string, unknown>;
      if (raw.token === this.token) await unlink(this.#endpointFile).catch(() => undefined);
    } catch {
      // A failed write can leave a partial (unparseable) regular file owned by this instance;
      // remove that too, while never touching a foreign valid file or an obstacle directory.
      const partial = await lstat(this.#endpointFile).catch(() => null);
      if (partial?.isFile()) await unlink(this.#endpointFile).catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.#generation += 1;
    this.#disposed = true;
    const server = this.#server;
    this.#server = null;
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (this.transport === "unix") await unlink(this.address).catch(() => undefined);
    try {
      const raw = JSON.parse(await readFile(this.#endpointFile, "utf8")) as Record<string, unknown>;
      if (raw.token === this.token) await unlink(this.#endpointFile);
    } catch {
      // Already removed or replaced by a newer instance.
    }
  }

  /** A killed plugin process never reaches dispose(): remove Unix sockets whose owner pid is gone. */
  async #cleanupStaleSockets(): Promise<void> {
    if (this.transport !== "unix") return;
    const entries = await readdir(this.dataDir).catch(() => [] as string[]);
    for (const name of entries) {
      const match = /^provider-(\d+)-[0-9a-f]+\.sock$/.exec(name);
      if (!match) continue;
      const ownerPid = Number(match[1]);
      if (Number.isSafeInteger(ownerPid) && ownerPid > 0 && ownerPid !== process.pid && !pidExists(ownerPid)) {
        await unlink(join(this.dataDir, name)).catch(() => undefined);
      }
    }
  }

  /** Crash/reload recovery: a previous live instance gets a brief grace, then we overwrite. */
  async #clearStaleEndpoint(): Promise<void> {
    try {
      const current = JSON.parse(await readFile(this.#endpointFile, "utf8")) as Record<string, unknown>;
      const previousPid = typeof current.pid === "number" ? current.pid : null;
      if (previousPid && previousPid !== process.pid && pidExists(previousPid)) {
        for (let i = 0; i < 20; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          try { await readFile(this.#endpointFile, "utf8"); } catch { return; }
        }
      }
    } catch {
      // Missing or corrupt discovery file: overwrite below.
    }
    await unlink(this.#endpointFile).catch(() => undefined);
  }

  async #writeEndpoint(): Promise<void> {
    const payload = JSON.stringify({
      contractVersion: ACCOUNT_PROVIDER_CONTRACT_VERSION,
      transport: this.transport,
      address: this.address,
      token: this.token,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
    for (let attempt = 0; ; attempt++) {
      try {
        const handle = await open(this.#endpointFile, "wx", 0o600);
        try { await handle.writeFile(payload); } finally { await handle.close(); }
        // G3-05: best-effort Windows DACL hardening (grant current user, then strip inheritance).
        await hardenWindowsTokenFile(this.#endpointFile);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST" && attempt === 0) {
          await unlink(this.#endpointFile).catch(() => undefined);
          continue;
        }
        throw error;
      }
    }
  }

  #audit(op: string, email: string | null, result: string): void {
    // Never log frames, tokens, or credential material — op / result / time only, and the email
    // is masked through the repo's shared redaction (v0.7.0: no plaintext email in audit lines).
    // Dispatch 27: successful ops are normal stdout logs; only failures go to stderr (warn), so
    // health collectors no longer count routine result=ok audit lines as errors.
    const line = `[antigravity-accounts] account-provider op=${op} email=${email ? maskEmails(email) : "-"} result=${result} at=${new Date().toISOString()}`;
    if (result === "ok") this.#log(line);
    else this.#warn(line);
  }

  #accept(socket: Socket): void {
    this.#sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let authenticated = false;
    // O5 (R1 review): frames on one connection are handled strictly in arrival order
    // (F3 §3.1(5)): a slow request must never be overtaken by a later fast one when
    // both coalesce into a single data chunk. Rejections are swallowed so an unexpected
    // handler failure can never stall the chain (#handle already maps failures to responses).
    let pending = Promise.resolve();
    socket.on("error", () => {});
    socket.once("close", () => this.#sockets.delete(socket));
    const send = (value: unknown) => { if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`); };
    const fail = (code: AccountProviderErrorCode, message: string, op = "hello") => {
      this.#audit(op, null, code);
      send(errorBody(code, message));
      socket.destroy();
    };
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        if (nl > MAX_FRAME) { socket.destroy(); return; }
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        let frame: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { socket.destroy(); return; }
          frame = parsed as Record<string, unknown>;
        } catch {
          socket.destroy();
          return;
        }
        if (!authenticated) {
          const supplied = typeof frame.token === "string" ? Buffer.from(frame.token, "utf8") : null;
          const expected = Buffer.from(this.token, "utf8");
          if (frame.op !== "hello" || !supplied || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
            fail("UNAUTHORIZED", "鉴权失败");
            return;
          }
          if (frame.contractVersion !== ACCOUNT_PROVIDER_CONTRACT_VERSION) {
            fail("VERSION_MISMATCH", "契约主版本不符");
            return;
          }
          authenticated = true;
          this.#audit("hello", null, "ok");
          send({ ok: true, contractVersion: ACCOUNT_PROVIDER_CONTRACT_VERSION });
          continue;
        }
        pending = pending.then(() => this.#handle(socket, frame, send)).catch(() => {});
      }
      if (buffer.length > MAX_FRAME) socket.destroy();
    });
  }

  async #handle(socket: Socket, frame: Record<string, unknown>, send: (value: unknown) => void): Promise<void> {
    const op = typeof frame.op === "string" ? frame.op : "";
    let email: string | null = null;
    let result: AccountProviderErrorCode | "ok" = "ok";
    try {
      if (op === "listAccounts") {
        const { accounts, currentAccountId } = await this.#backend.listAccountsWithCurrent();
        send({ currentAccountId, accounts: accounts.map((account) => accountView(account, currentAccountId)) });
      } else if (op === "refreshQuota") {
        const ids = frame.ids;
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !ACCOUNT_ID_RE.test(id))) {
          result = "INVALID_REQUEST";
          send(errorBody("INVALID_REQUEST", "ids 必须为账号 UUID 数组"));
          return;
        }
        const { accounts, currentAccountId } = await this.#backend.listAccountsWithCurrent();
        const byId = new Map(accounts.map((account) => [account.id, account]));
        const unknown = (ids as string[]).find((id) => !byId.has(id));
        if (unknown) {
          result = "NOT_FOUND";
          send(errorBody("NOT_FOUND", "账号不存在"));
          return;
        }
        const deadline = this.#clock.now() + this.#totalBudgetMs;
        const requestedIds = ids as string[];
        const refreshed: ProviderAccount[] = new Array(requestedIds.length);
        // AG-06: bounded concurrent fan-out instead of serial await. A slow head can no longer
        // starve later accounts out of the shared total budget; each account still gets its own
        // AbortController whose budget is trimmed to min(perAccountBudgetMs, deadline - now),
        // failures/timeouts stay independently stale, and results are placed by original index.
        const refreshOne = async (id: string): Promise<ProviderAccount> => {
          const account = byId.get(id)!;
          let quota = account.quota ?? null;
          let stale = false;
          const budget = Math.min(this.#perAccountBudgetMs, deadline - this.#clock.now());
          let sharedQuota: NormalizedAccountQuota | null = null;
          if (budget <= 0) {
            stale = true;
          } else {
            try {
              if (this.#refreshQuotaShared) {
                // v0.7.0 / AG-06: join the store's single-flight shared read and pass a per-call
                // AbortSignal so timing out cancels this waiter immediately instead of running idle.
                const readController = new AbortController();
                try {
                  sharedQuota = await withTimeout(
                    this.#refreshQuotaShared(id, budget, readController.signal),
                    budget,
                    this.#clock,
                    () => readController.abort(),
                  );
                } catch (error) {
                  readController.abort();
                  throw error;
                }
              } else {
                quota = await withTimeout(this.#backend.fetchQuota(id, budget), budget, this.#clock);
              }
            } catch {
              stale = true;
            }
          }
          const view = accountView(account, currentAccountId);
          const quotaViewValue = sharedQuota ? providerQuotaFromNormalized(sharedQuota) : quotaView(quota);
          return {
            ...view,
            quota: quotaViewValue && stale ? { ...quotaViewValue, stale: true } : quotaViewValue,
          };
        };
        let cursor = 0;
        const workers = Math.min(REFRESH_QUOTA_CONCURRENCY, requestedIds.length);
        await Promise.all(Array.from({ length: workers }, async () => {
          while (true) {
            const index = cursor++;
            if (index >= requestedIds.length) return;
            const id = requestedIds[index]!;
            refreshed[index] = await refreshOne(id);
          }
        }));
        send({ currentAccountId, accounts: refreshed });
      } else if (op === "issueAgyCredential") {
        const id = frame.id;
        if (typeof id !== "string" || !ACCOUNT_ID_RE.test(id)) {
          result = "INVALID_REQUEST";
          send(errorBody("INVALID_REQUEST", "id 必须为账号 UUID"));
          return;
        }
        let raw: string;
        try {
          raw = await readFile(this.#backend.accountJsonPath(id), "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            result = "NOT_FOUND";
            send(errorBody("NOT_FOUND", "账号不存在"));
            return;
          }
          throw error;
        }
        const payload: AgyTokenFile | null = formatAgyTokenFile(raw, id);
        if (!payload) {
          result = "NOT_FOUND";
          send(errorBody("NOT_FOUND", "账号不存在或当前不可颁发凭据"));
          return;
        }
        email = payload.id_token_email;
        send({ id, email, agyTokenFile: payload });
      } else {
        result = "INVALID_REQUEST";
        send(errorBody("INVALID_REQUEST", "未知操作"));
      }
    } catch (error) {
      // Backend transport/availability failures map to BACKEND_UNAVAILABLE; anything else is
      // INTERNAL. Messages never include credential material or raw backend bodies.
      const isBackend = op === "listAccounts" || op === "refreshQuota";
      result = isBackend ? "BACKEND_UNAVAILABLE" : "INTERNAL";
      send(errorBody(result, isBackend ? "账号后台不可用" : "内部错误"));
    } finally {
      this.#audit(AUDITED_OPS.has(op) ? op : "unknown", email, result);
    }
  }
}
