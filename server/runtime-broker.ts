import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { sanitizeBridgeExitDiagnostic, type BridgeExitDiagnosticEvent } from "./bridge-exit-diagnostics.ts";
import { hardenWindowsTokenFile } from "./windows-acl.ts";

export type { BridgeExitDiagnosticEvent };

export interface BridgeSnapshot {
  agentId: string | null;
  bridgePid: number;
  childPid: number | null;
  email: string | null;
  busy: boolean;
  ready: boolean;
  starting: boolean;
  sessionIds: string[];
  /** v0.7.13: runtime auth evidence reported by the bridge (absent = unknown). */
  auth?: RuntimeAuthEvidence;
}

/**
 * v0.7.13: runtime-level auth evidence parsed by the bridge from the agy log.
 * - authenticated: agy signed in as `email` (account itself is usable);
 * - runtime-auth-failed: agy could not log in AT ALL ("Silent sign-in failed") —
 *   a credential-storage/runtime fault that hits every account;
 * - account-auth-error: structured account-level markers (invalid_grant / banned /
 *   validation_required) — evidence about the account itself.
 */
export interface RuntimeAuthEvidence {
  state: "authenticated" | "runtime-auth-failed" | "account-auth-error";
  email: string | null;
  at: number;
}

export interface BridgeQuotaStop {
  agentId: string;
  sessionId: string;
  email: string | null;
  kind: "error" | "notice";
  at: number;
}

export interface PokeQuotaCheckEvent {
  model?: string;
  at: number;
}

/** v0.7.3: best-effort immediacy notification that the bridge spooled a gate-rejected prompt. */
export interface BlockedPromptEvent {
  agentId: string;
  blockedId: string;
  at: number;
}

/** v0.7.4 G5: structured auto-continue observability event forwarded from the bridge. */
export interface AutoContinueEvent {
  agentId: string | null;
  event: string;
  sessionId?: string;
  count?: number;
  backoffMs?: number;
  phase?: string;
  reason?: string;
  result?: string;
  /** R150: static error-family id (e.g. "invalid-argument-400"), never raw assistant text. */
  category?: string;
}

/**
 * A4: structured open-retry observability event forwarded from the bridge. Fields are
 * strictly validated and length-capped; `reason` is redacted by the bridge (no emails/tokens).
 */
export interface OpenRetryEvent {
  agentId: string | null;
  event: string;
  method?: string;
  attempt?: number;
  maxAttempts?: number;
  backoffMs?: number;
  elapsedMs?: number;
  retryable?: boolean;
  reason?: string;
}

interface ConnectionState extends BridgeSnapshot {
  socket: Socket;
  authenticated: boolean;
  exited: boolean;
}

const MAX_FRAME = 64 * 1024;
const STALE_LOG_AGE_MS = 60 * 60_000;
/** v0.7.13: retained auth evidence older than this is discarded (switch attribution
 * only trusts evidence from the current verification attempt anyway). */
const AUTH_EVIDENCE_TTL_MS = 60 * 60_000;
const AUTH_EVIDENCE_MAX_AGENTS = 256;
const AUTH_STATES = new Set(["authenticated", "runtime-auth-failed", "account-auth-error"]);

function emailOf(value: unknown): string | null {
  return typeof value === "string" && value.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)
    ? value.toLowerCase()
    : null;
}

function authOf(value: unknown): RuntimeAuthEvidence | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.state !== "string" || !AUTH_STATES.has(v.state)) return undefined;
  if (typeof v.at !== "number" || !Number.isFinite(v.at) || v.at <= 0) return undefined;
  return { state: v.state as RuntimeAuthEvidence["state"], email: emailOf(v.email), at: v.at };
}

function pidOf(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function writeJson(socket: Socket, value: Record<string, unknown>): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
}

/**
 * Lightweight Named Pipe / Unix Socket broker for `runtime/agy-bridge.mjs`.
 * Bridges survive plugin reloads without losing child processes and reconnect
 * automatically once a new RuntimeBroker publishes `runtime-endpoint.json`.
 */
export class RuntimeBroker {
  readonly dataDir: string;
  readonly address: string;
  readonly token = randomBytes(32).toString("hex");
  readonly #endpointFile: string;
  readonly #connections = new Map<Socket, ConnectionState>();
  readonly #sockets = new Set<Socket>();
  /**
   * v0.7.13: last auth evidence per agent, retained after the bridge disconnects or
   * exits so a reload failure can still be attributed (the bridge deletes its log on
   * exit). In-memory only; pruned by TTL and bounded in size.
   */
  readonly #lastAuthByAgent = new Map<string, RuntimeAuthEvidence>();
  readonly #onChanged?: () => void;
  readonly #onQuotaStop?: (event: BridgeQuotaStop) => void;
  readonly #onPokeQuotaCheck?: (event: PokeQuotaCheckEvent) => void;
  readonly #onBlockedPrompt?: (event: BlockedPromptEvent) => void;
  readonly #onAutoContinueEvent?: (event: AutoContinueEvent) => void;
  readonly #onOpenRetryEvent?: (event: OpenRetryEvent) => void;
  readonly #onBridgeExitDiagnostic?: (event: BridgeExitDiagnosticEvent) => void;
  #server: Server | null = null;
  /**
   * 229-3/U3：构造即关闸（fail-closed），在 StateStore 完成加载分类前不向任何桥接放行；
   * 加载为缺失/损坏重置/30s 降级后由 SwitchPublisher.applyGate 显式下发开闸。
   */
  #blocked = true;
  readonly #allowedAgentIds = new Set<string>();
  #autoContinueConfig: { enabled: boolean; maxPerTurn: number; breakerMax: number } | null = null;
  #disposed = false;

  constructor(
    dataDir: string,
    options: {
      onChanged?: () => void;
      onQuotaStop?: (event: BridgeQuotaStop) => void;
      onPokeQuotaCheck?: (event: PokeQuotaCheckEvent) => void;
      onBlockedPrompt?: (event: BlockedPromptEvent) => void;
      onAutoContinueEvent?: (event: AutoContinueEvent) => void;
      onOpenRetryEvent?: (event: OpenRetryEvent) => void;
      onBridgeExitDiagnostic?: (event: BridgeExitDiagnosticEvent) => void;
    } = {},
  ) {
    this.dataDir = dataDir;
    this.#onChanged = options.onChanged;
    this.#onQuotaStop = options.onQuotaStop;
    this.#onPokeQuotaCheck = options.onPokeQuotaCheck;
    this.#onBlockedPrompt = options.onBlockedPrompt;
    this.#onAutoContinueEvent = options.onAutoContinueEvent;
    this.#onOpenRetryEvent = options.onOpenRetryEvent;
    this.#onBridgeExitDiagnostic = options.onBridgeExitDiagnostic;
    const suffix = `${process.pid}-${randomBytes(8).toString("hex")}`;
    this.address = process.platform === "win32"
      ? `\\\\.\\pipe\\paseo-agy-${suffix}`
      : join(dataDir, `agy-${suffix}.sock`);
    this.#endpointFile = join(dataDir, "runtime-endpoint.json");
  }

  async start(): Promise<void> {
    if (this.#server) throw new Error("运行守卫已启动");
    this.#disposed = false;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await this.#cleanupStaleEndpoint();
    await this.#cleanupStaleSockets();
    void this.#cleanupStaleLogs().catch(() => undefined);

    const server = createServer((socket) => this.#accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.address, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      // Restrict the Unix socket to the owning user (the data dir is already 0o700).
      await chmod(this.address, 0o600).catch(() => undefined);
    }

    try {
      const handle = await open(this.#endpointFile, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({
          version: 1,
          address: this.address,
          token: this.token,
          pid: process.pid,
        }));
      } finally {
        await handle.close();
      }
    } catch (error) {
      for (const sock of this.#sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw error;
    }

    this.#server = server;
    // G3-05: best-effort Windows DACL hardening of the broker token discovery file.
    await hardenWindowsTokenFile(this.#endpointFile);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#lastAuthByAgent.clear();
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    // Close our endpoint & sockets WITHOUT sending `close` to bridges so running sessions survive plugin reload!
    for (const sock of this.#sockets) sock.destroy();
    this.#connections.clear();
    this.#sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== "win32") {
      // Node does not remove Unix socket files on close; clean up our own endpoint socket.
      await unlink(this.address).catch(() => undefined);
    }
    try {
      const raw = JSON.parse(await readFile(this.#endpointFile, "utf8")) as Record<string, unknown>;
      if (raw.token === this.token) await unlink(this.#endpointFile);
    } catch {
      // Already removed or replaced.
    }
  }

  #isConnectionBlocked(entry: { agentId: string | null }): boolean {
    return this.#blocked && !(entry.agentId !== null && this.#allowedAgentIds.has(entry.agentId));
  }

  setGate(blocked: boolean, options?: { allowAgentIds?: readonly string[] }): void {
    this.#blocked = blocked;
    this.#allowedAgentIds.clear();
    if (blocked && options?.allowAgentIds?.length) {
      for (const id of options.allowAgentIds) this.#allowedAgentIds.add(id);
    }
    for (const entry of this.#connections.values()) {
      if (entry.authenticated && !entry.exited) {
        writeJson(entry.socket, { type: "gate", blocked: this.#isConnectionBlocked(entry) });
      }
    }
  }

  isBlocked(): boolean {
    return this.#blocked;
  }

  /** R37 (dispatch 107-C): verified healthy sessions currently allowed through the closed gate. */
  allowedAgentIds(): string[] {
    return [...this.#allowedAgentIds];
  }

  /**
   * v0.7.4 G5: hot-push the auto-continue configuration to every connected bridge; bridges
   * also receive it right after hello, so a reconnecting bridge never runs stale settings.
   */
  setAutoContinueConfig(config: { enabled: boolean; maxPerTurn: number; breakerMax: number }): void {
    this.#autoContinueConfig = { ...config };
    for (const entry of this.#connections.values()) {
      if (entry.authenticated && !entry.exited) {
        writeJson(entry.socket, { type: "auto-continue-config", ...this.#autoContinueConfig });
      }
    }
  }

  isAgentBlocked(agentId: string): boolean {
    return this.#blocked && !this.#allowedAgentIds.has(agentId);
  }

  snapshot(): BridgeSnapshot[] {
    return [...this.#connections.values()]
      .filter((entry) => entry.authenticated && !entry.exited)
      .map(({ socket: _s, authenticated: _a, exited: _e, ...rest }) => ({
        ...rest,
        sessionIds: [...rest.sessionIds],
      }));
  }

  /**
   * v0.7.13: retained runtime auth evidence for an agent. `notBefore` filters out
   * stale evidence from earlier attempts/accounts: only evidence observed at or
   * after the current verification start may attribute a failure.
   */
  authEvidence(agentId: string, notBefore = 0): RuntimeAuthEvidence | undefined {
    const evidence = this.#lastAuthByAgent.get(agentId);
    return evidence && evidence.at >= notBefore ? evidence : undefined;
  }

  #rememberAuth(agentId: string | null, auth: RuntimeAuthEvidence | undefined): void {
    if (!agentId || !auth) return;
    this.#lastAuthByAgent.set(agentId, auth);
    const cutoff = Date.now() - AUTH_EVIDENCE_TTL_MS;
    for (const [id, entry] of this.#lastAuthByAgent) {
      if (entry.at < cutoff) this.#lastAuthByAgent.delete(id);
    }
    while (this.#lastAuthByAgent.size > AUTH_EVIDENCE_MAX_AGENTS) {
      const oldest = this.#lastAuthByAgent.keys().next().value;
      if (oldest === undefined) break;
      this.#lastAuthByAgent.delete(oldest);
    }
  }

  isQuiescent(): boolean {
    return [...this.#connections.values()].every((entry) => !entry.authenticated || entry.exited || !entry.busy);
  }

  async closeAll(timeoutMs = 8_000): Promise<string[]> {
    const active = [...this.#connections.values()].filter((entry) => entry.authenticated && !entry.exited);
    const closedAgentIds = [...new Set(active.map((e) => e.agentId).filter((id): id is string => Boolean(id)))];
    if (!active.length) return [];
    const expiresAt = Date.now() + timeoutMs;
    const closeId = randomBytes(8).toString("hex");
    for (const entry of active) {
      writeJson(entry.socket, { type: "close", closeId, expiresAt });
    }
    while (Date.now() < expiresAt) {
      const remaining = [...this.#connections.values()].some((entry) => entry.authenticated && !entry.exited);
      if (!remaining) return closedAgentIds;
      await sleep(30);
    }
    throw new Error("仍有旧 AGY 进程尚未在时限内退出。");
  }

  async #cleanupStaleEndpoint(): Promise<void> {
    try {
      const current = JSON.parse(await readFile(this.#endpointFile, "utf8")) as Record<string, unknown>;
      const previousPid = pidOf(current.pid);
      if (previousPid && previousPid !== process.pid && pidExists(previousPid)) {
        // Wait briefly for previous plugin instance to finish teardown during reload.
        for (let i = 0; i < 20; i++) {
          await sleep(100);
          try {
            await readFile(this.#endpointFile, "utf8");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
          }
        }
      }
      await unlink(this.#endpointFile).catch(() => undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        await unlink(this.#endpointFile).catch(() => undefined);
      }
    }
  }

  async #cleanupStaleSockets(): Promise<void> {
    if (process.platform === "win32") return;
    const entries = await readdir(this.dataDir).catch(() => []);
    for (const name of entries) {
      const match = /^agy-(\d+)-[0-9a-f]+\.sock$/.exec(name);
      if (!match) continue;
      const ownerPid = Number(match[1]);
      if (Number.isSafeInteger(ownerPid) && ownerPid > 0 && !pidExists(ownerPid)) {
        await unlink(join(this.dataDir, name)).catch(() => undefined);
      }
    }
  }

  async #cleanupStaleLogs(): Promise<void> {
    const logDir = join(this.dataDir, "agy-runtime-logs");
    const files = await readdir(logDir).catch(() => []);
    const cutoff = Date.now() - STALE_LOG_AGE_MS;
    for (const name of files) {
      if (!name.endsWith(".log")) continue;
      const fullPath = join(logDir, name);
      try {
        const info = await stat(fullPath);
        if (info.isFile() && info.mtimeMs < cutoff) {
          await unlink(fullPath).catch(() => undefined);
        }
      } catch {
        // Ignore locked/active logs.
      }
    }
  }

  #accept(socket: Socket): void {
    this.#sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("error", () => {});
    socket.once("close", () => {
      const existed = this.#connections.delete(socket);
      this.#sockets.delete(socket);
      if (existed && !this.#disposed) this.#onChanged?.();
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        if (nl > MAX_FRAME) { socket.destroy(); return; }
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        try {
          const frame = JSON.parse(line) as Record<string, unknown>;
          if (!frame || typeof frame !== "object" || Array.isArray(frame)) { socket.destroy(); return; }
          this.#receive(socket, frame);
        } catch {
          socket.destroy();
          return;
        }
      }
      if (buffer.length > MAX_FRAME) socket.destroy();
    });
  }

  #receive(socket: Socket, msg: Record<string, unknown>): void {
    const existing = this.#connections.get(socket);
    if (!existing) {
      if (typeof msg.token !== "string" || msg.token.length !== this.token.length) {
        socket.destroy();
        return;
      }
      const supplied = Buffer.from(msg.token, "utf8");
      const expected = Buffer.from(this.token, "utf8");
      if (!timingSafeEqual(supplied, expected)) {
        socket.destroy();
        return;
      }
      if (msg.type === "poke-quota-check") {
        const rawModel = typeof msg.model === "string" ? msg.model.trim() : "";
        const model = rawModel.length > 0 && rawModel.length <= 128 ? rawModel : undefined;
        this.#onPokeQuotaCheck?.({ ...(model ? { model } : {}), at: Date.now() });
        writeJson(socket, { type: "poke-ack", ok: true });
        socket.end();
        return;
      }
      if (msg.type !== "hello") {
        socket.destroy();
        return;
      }
      const bridgePid = pidOf(msg.bridgePid);
      if (!bridgePid) { socket.destroy(); return; }
      const state: ConnectionState = {
        socket,
        authenticated: true,
        exited: false,
        agentId: typeof msg.agentId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(msg.agentId) ? msg.agentId : null,
        bridgePid,
        childPid: pidOf(msg.childPid),
        email: emailOf(msg.email),
        busy: msg.busy === true,
        ready: msg.ready === true,
        starting: msg.starting === true,
        sessionIds: Array.isArray(msg.sessionIds)
          ? msg.sessionIds.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 128).slice(0, 128)
          : [],
        auth: authOf(msg.auth),
      };
      this.#rememberAuth(state.agentId, state.auth);
      this.#connections.set(socket, state);
      writeJson(socket, { type: "gate", blocked: this.#isConnectionBlocked(state) });
      if (this.#autoContinueConfig) {
        writeJson(socket, { type: "auto-continue-config", ...this.#autoContinueConfig });
      }
      this.#onChanged?.();
      return;
    }

    switch (msg.type) {
      case "state": {
        const prevAgentId = existing.agentId;
        existing.agentId = typeof msg.agentId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(msg.agentId) ? msg.agentId : existing.agentId;
        existing.childPid = pidOf(msg.childPid) ?? existing.childPid;
        existing.email = emailOf(msg.email);
        existing.busy = msg.busy === true;
        existing.ready = msg.ready === true;
        existing.starting = msg.starting === true;
        existing.sessionIds = Array.isArray(msg.sessionIds)
          ? msg.sessionIds.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 128).slice(0, 128)
          : [];
        existing.auth = authOf(msg.auth);
        this.#rememberAuth(existing.agentId, existing.auth);
        if (existing.agentId !== prevAgentId && this.#blocked) {
          writeJson(existing.socket, { type: "gate", blocked: this.#isConnectionBlocked(existing) });
        }
        this.#onChanged?.();
        return;
      }
      case "quota-stop": {
        if (existing.agentId && typeof msg.sessionId === "string" &&
            (msg.kind === "error" || msg.kind === "notice")) {
          this.#onQuotaStop?.({
            agentId: existing.agentId,
            sessionId: msg.sessionId,
            email: emailOf(msg.email) ?? existing.email,
            kind: msg.kind,
            at: typeof msg.at === "number" && Number.isFinite(msg.at) ? msg.at : Date.now(),
          });
        }
        return;
      }
      case "blocked-prompt": {
        // The durable spool file is the authority; this notification only speeds up ingestion
        // and UI visibility. It is lost whenever the socket is down (closing hold, reload).
        if (existing.agentId && typeof msg.blockedId === "string" && msg.blockedId.length <= 128) {
          this.#onBlockedPrompt?.({
            agentId: existing.agentId,
            blockedId: msg.blockedId,
            at: typeof msg.at === "number" && Number.isFinite(msg.at) ? msg.at : Date.now(),
          });
        }
        return;
      }
      case "auto-continue-event": {
        if (typeof msg.event === "string" && msg.event.length <= 32) {
          this.#onAutoContinueEvent?.({
            agentId: existing.agentId,
            event: msg.event,
            ...(typeof msg.sessionId === "string" && msg.sessionId.length <= 128 ? { sessionId: msg.sessionId } : {}),
            ...(typeof msg.count === "number" && Number.isFinite(msg.count) ? { count: msg.count } : {}),
            ...(typeof msg.backoffMs === "number" && Number.isFinite(msg.backoffMs) ? { backoffMs: msg.backoffMs } : {}),
            ...(typeof msg.phase === "string" && msg.phase.length <= 16 ? { phase: msg.phase } : {}),
            ...(typeof msg.reason === "string" && msg.reason.length <= 64 ? { reason: msg.reason } : {}),
            ...(typeof msg.result === "string" && msg.result.length <= 32 ? { result: msg.result } : {}),
            ...(typeof msg.category === "string" && /^[a-z0-9-]{1,32}$/.test(msg.category) ? { category: msg.category } : {}),
          });
        }
        return;
      }
      case "open-retry-event": {
        if (typeof msg.event === "string" && msg.event.length <= 32) {
          this.#onOpenRetryEvent?.({
            agentId: existing.agentId,
            event: msg.event,
            ...(typeof msg.method === "string" && msg.method.length <= 32 ? { method: msg.method } : {}),
            ...(typeof msg.attempt === "number" && Number.isFinite(msg.attempt) ? { attempt: msg.attempt } : {}),
            ...(typeof msg.maxAttempts === "number" && Number.isFinite(msg.maxAttempts) ? { maxAttempts: msg.maxAttempts } : {}),
            ...(typeof msg.backoffMs === "number" && Number.isFinite(msg.backoffMs) ? { backoffMs: msg.backoffMs } : {}),
            ...(typeof msg.elapsedMs === "number" && Number.isFinite(msg.elapsedMs) ? { elapsedMs: msg.elapsedMs } : {}),
            ...(typeof msg.retryable === "boolean" ? { retryable: msg.retryable } : {}),
            ...(typeof msg.reason === "string" && msg.reason.length <= 180 ? { reason: msg.reason } : {}),
          });
        }
        return;
      }
      case "bridge-exit-diagnostic": {
        const event = sanitizeBridgeExitDiagnostic(
          {
            ...msg,
            ...(existing.agentId !== null ? { agentId: existing.agentId } : {}),
            bridgePid: existing.bridgePid,
          },
          existing.agentId,
        );
        if (event) this.#onBridgeExitDiagnostic?.(event);
        return;
      }
      case "exited": {
        existing.exited = true;
        existing.busy = false;
        existing.childPid = null;
        this.#onChanged?.();
        return;
      }
      default:
        return;
    }
  }
}
