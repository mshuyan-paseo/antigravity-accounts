import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { WebSocket as NodeWebSocket } from "ws";
import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
// v0.7.2: the public lean node entry parses protocol envelopes without evaluating the
// 11.5 MB AOT validator, the full Zod message schemas or the relay E2EE code upfront.
// Everything this plugin calls lives on DaemonClientCore, so behavior is unchanged.
// v0.7.9 (#13415): createHostTransportFactory is the public per-attempt dialer (TCP loopback,
// Unix socket and Windows named pipe); DaemonTransport types the deferred attempt wrapper.
import { createLeanHostClient, createHostTransportFactory, type DaemonTransport } from "@getpaseo/client/node/lean";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { ensureStableBridgeFile } from "./runtime-paths.ts";

export type HostApi = PluginHandlerContext["paseo"];
export type DaemonHostClient = ReturnType<typeof createLeanHostClient>;

export interface ManagedSessionSummary {
  id: string;
  title: string;
  status: string;
  archived: boolean;
  modelId?: string;
  /** v0.7.1: the host's official waiting count (background tasks, PR monitors, child sessions). */
  waitingOn?: number | null;
  /** v0.7.1: `backgroundWork.count` of the host snapshot. */
  backgroundWorkCount?: number | null;
  /** v0.7.1: why the host says the session needs attention; `"permission"` is a pending approval. */
  attentionReason?: string | null;
}

/**
 * v0.7.1 idle guard. A session is NOT idle while its turn is running, while the host counts
 * anything it waits on (`waitingOn`), while background work is in flight, or while it waits for
 * the user's approval. `status === "waiting_permission"` was never a lifecycle status of the
 * 0.21.3 protocol (initializing / idle / running / error / closed); the approval state arrives as
 * `attentionReason === "permission"` in the 0.21.4 model, and reading it here makes the idle
 * pre-switch safe on both. Every idle check goes through this one function.
 */
export function isSessionBusy(
  session: Pick<ManagedSessionSummary, "status" | "waitingOn" | "backgroundWorkCount" | "attentionReason">,
): boolean {
  return session.status === "running"
    || (typeof session.waitingOn === "number" && session.waitingOn > 0)
    || (typeof session.backgroundWorkCount === "number" && session.backgroundWorkCount > 0)
    || session.attentionReason === "permission";
}

/**
 * v0.7.3 in-flight-turn predicate (hard-switch drain). Unlike the `isSessionBusy` idle guard,
 * this answers ONLY "does this session have a turn that has not ended":
 * - lifecycle `running` (the 0.21.3 protocol has no separate waiting status);
 * - a pending approval (`attentionReason === "permission"`): the turn stays active while the
 *   provider waits for the user, the bridge keeps the prompt request in flight, and cancel
 *   resolves it — so it is an in-flight turn, not an idle guard signal;
 * - any in-flight ACP work on its bridge (`busy`: pending parent/child requests, terminals,
 *   tools), which covers a running turn the host snapshot has not reflected yet.
 * Waiting on child sessions (`waitingOn`) and background work are NOT in-flight turns:
 * interrupting them is a no-op, their wait subscriptions survive an agy child restart, and
 * they must never block a hard-switch drain (the 2026-12-15 incident).
 */
export function hasTurnInFlight(
  session: Pick<ManagedSessionSummary, "status" | "attentionReason">,
  bridge?: { busy?: boolean } | null,
): boolean {
  return session.status === "running"
    || session.attentionReason === "permission"
    || Boolean(bridge?.busy);
}

/** Reads the three idle-guard fields of one host agent snapshot; absent fields become null. */
function idleGuardFields(agent: { waitingOn?: number | null; backgroundWork?: { count?: number } | null; attentionReason?: string | null }) {
  return {
    waitingOn: agent.waitingOn ?? null,
    backgroundWorkCount: agent.backgroundWork?.count ?? null,
    attentionReason: agent.attentionReason ?? null,
  };
}

export interface AgentDetail {
  id: string;
  provider: string;
  status: string;
  model?: string | null;
  archivedAt?: string | null;
  lastUserMessageAt?: string | null;
  activeTurn?: { turnId: string; startedAt?: string | null } | null;
  pendingPermissions?: readonly unknown[];
}

export interface TimelineEntry {
  turnId?: string | null;
  seqEnd: number;
  item: {
    type: string;
    clientMessageId?: string;
    messageId?: string;
    callId?: string;
    name?: string;
    /** v0.7.3: user_message text — authoritative content comparison for gate-blocked redelivery. */
    text?: string;
  };
}

export interface TimelineTail {
  agent?: AgentDetail | null;
  entries: readonly TimelineEntry[];
}

const PROVIDER_ID = "antigravity";

/**
 * Only the built-in `antigravity` executor (and its `antigravity/<model>` variants) is managed.
 * The deprecated forms executor uses a connector that rejects launch wrap, so it is deliberately
 * excluded everywhere: session lists, hooks, switching and resume.
 */
export function isAntigravityProvider(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return value === PROVIDER_ID || value.startsWith(`${PROVIDER_ID}/`);
}

/**
 * Cross-platform matcher for the official `agy` executable path:
 * Windows matches a trailing `agy.exe`, Linux matches a trailing `agy`.
 */
export function isAgyExecutablePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" ? /[\\/]agy\.exe$/i.test(value) : /\/agy$/.test(value);
}

/**
 * True for the standard built-in antigravity ACP launch (`["agy","acp",...]` or an absolute agy
 * executable followed by "acp"). A user-customized command (different wrapper or subcommand) is
 * NOT standard: the plugin leaves it untouched and disables the launch wrap for it, preserving
 * the old "custom adaptation" safety boundary.
 */
export function isStandardAgyLaunchCommand(
  command: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (command.length < 2 || command[1] !== "acp") return false;
  const exe = command[0] ?? "";
  if (/^agy(?:\.exe|\.cmd|\.bat)?$/i.test(exe)) return true;
  return platform === "win32" ? /[\\/]agy\.(?:exe|cmd|bat)$/i.test(exe) : /\/agy$/.test(exe);
}

function modelOf(provider: string, model: unknown): string | undefined {
  if (typeof model === "string" && model.trim()) return model.trim();
  if (provider.startsWith(`${PROVIDER_ID}/`)) return provider.slice(PROVIDER_ID.length + 1) || undefined;
  return undefined;
}

/**
 * Checks whether any newer turn (initiated by human, subagent, or follow-up) appeared after `turnId`,
 * or whether the user sent a newer message than `lastUserMessageAt`.
 */
export function hasNewActivityAfterTurn(
  tail: TimelineTail,
  turnId: string,
  lastUserMessageAt?: string,
): boolean {
  const agent = tail.agent;
  if (agent?.activeTurn?.turnId && agent.activeTurn.turnId !== turnId) return true;
  if (lastUserMessageAt && agent?.lastUserMessageAt && agent.lastUserMessageAt !== lastUserMessageAt) {
    return true;
  }
  const idx = tail.entries.findIndex((entry) => entry.turnId === turnId);
  if (idx === -1) return false;
  for (let i = idx + 1; i < tail.entries.length; i++) {
    const entry = tail.entries[i]!;
    if (entry.turnId && entry.turnId !== turnId) return true;
  }
  return false;
}

export function timelineHasMessageId(tail: TimelineTail, messageId: string): boolean {
  const input = tail.entries.find((row) =>
    (row.item.type === "user_message" && (row.item.clientMessageId === messageId || row.item.messageId === messageId)) ||
    (row.item.type === "tool_call" && row.item.name === "agent_message" && row.item.callId === `paseo-agent-message:${messageId}`),
  );
  if (!input?.turnId) return false;
  if (tail.agent?.activeTurn?.turnId === input.turnId) return true;
  return tail.entries.some((row) =>
    row.turnId === input.turnId &&
    row.seqEnd > input.seqEnd &&
    row.item.name !== "agent_message" &&
    ["assistant_message", "reasoning", "tool_call", "turn_completed"].includes(row.item.type),
  );
}

/**
 * v0.7.3: whether the turn that owns the timeline input at `inputSeqEnd` has been consumed —
 * it is the agent's active turn, or it produced output after that input. Same authority as
 * `timelineHasMessageId`, generalized to any input entry (a failed turn is NOT consumed).
 */
export function timelineTurnConsumed(tail: TimelineTail, turnId: string, inputSeqEnd: number): boolean {
  if (tail.agent?.activeTurn?.turnId === turnId) return true;
  return tail.entries.some((row) =>
    row.turnId === turnId &&
    row.seqEnd > inputSeqEnd &&
    row.item.name !== "agent_message" &&
    ["assistant_message", "reasoning", "tool_call", "turn_completed"].includes(row.item.type),
  );
}

/**
 * v0.7.3 defect B4: a gate-rejected message counts as ALREADY REDELIVERED when the timeline
 * shows a consumed user_message that carries the same original messageId or the exact same
 * text and is newer than the rejected message itself (`timelineSeqEnd` boundary). This is
 * authoritative host data — a human or another session re-sending the message produces such
 * an entry; a failed (rejected) turn never consumes its input, so the rejected entry itself
 * never matches. Content comparison is exact full-text equality, never fuzzy guessing.
 */
export function gateBlockedAlreadyRedelivered(
  tail: TimelineTail,
  resume: { text?: string; originalMessageId?: string; timelineSeqEnd: number },
): boolean {
  for (const entry of tail.entries) {
    if (entry.item.type !== "user_message" || !entry.turnId) continue;
    if (entry.seqEnd <= resume.timelineSeqEnd) continue;
    const idMatch = Boolean(resume.originalMessageId) &&
      (entry.item.clientMessageId === resume.originalMessageId || entry.item.messageId === resume.originalMessageId);
    const textMatch = Boolean(resume.text) && entry.item.text === resume.text;
    if (!idMatch && !textMatch) continue;
    if (timelineTurnConsumed(tail, entry.turnId, entry.seqEnd)) return true;
  }
  return false;
}

export interface LoadedHostConfig {
  daemon?: { listen?: unknown };
  plugins?: Record<string, { enabled?: unknown }>;
  agents?: {
    providers?: Record<string, { command?: unknown }>;
  };
}

/**
 * Resolves a real `node` executable for wrapping `agy-bridge.mjs`. On Linux the Paseo daemon
 * may run under Electron (`/opt/Paseo/Paseo.bin`), which must never be used as `node`; only
 * genuine `node` binaries are accepted, and a bare `"node"` fallback is deliberately avoided.
 */
export async function resolveDefaultNodeExecutable(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  whichPaths?: readonly string[];
  systemNodePaths?: readonly string[];
}): Promise<string | null> {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const execPath = options?.execPath ?? process.execPath;

  if (platform === "win32") {
    const candidates: string[] = [];
    if (execPath && win32.isAbsolute(execPath) && /[\\/]node\.exe$/i.test(execPath)) {
      candidates.push(execPath);
    }
    if (options?.whichPaths) {
      candidates.push(...options.whichPaths);
    } else {
      const systemRoot = env.SystemRoot || "C:\\Windows";
      const whereExe = join(systemRoot, "System32", "where.exe");
      try {
        // v0.7.0: SDK execCommand keeps windowsHide/timeout semantics and adds safe Windows argv quoting.
        const { stdout } = await execCommand(whereExe, ["node.exe"], { cwd: systemRoot, env, timeout: 4_000 });
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) candidates.push(trimmed);
        }
      } catch {
        // Fall back to PATH and standard install locations.
      }
    }
    for (const rawDir of (env.PATH ?? env.Path ?? "").split(";")) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
      if (dir) candidates.push(join(dir, "node.exe"));
    }
    candidates.push(join(env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"));

    for (const cand of [...new Set(candidates)]) {
      if (!win32.isAbsolute(cand) || !/[\\/]node\.exe$/i.test(cand)) continue;
      try {
        await access(cand);
        return cand;
      } catch {
        // Try next candidate.
      }
    }
    return null;
  }

  if (platform !== "linux") return null;

  const candidates: string[] = [];
  if (execPath && posix.isAbsolute(execPath) && /\/node$/.test(execPath)) {
    candidates.push(execPath);
  }
  if (options?.whichPaths) {
    candidates.push(...options.whichPaths);
  } else {
    try {
      const { stdout } = await execCommand("which", ["node"], { cwd: posix.sep, env, timeout: 4_000 });
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    } catch {
      // Fall back to PATH and standard install locations.
    }
  }
  if (env.PATH) {
    for (const dir of env.PATH.split(":")) {
      if (dir) candidates.push(posix.join(dir, "node"));
    }
  }
  candidates.push(...(options?.systemNodePaths ?? ["/usr/local/bin/node", "/usr/bin/node"]));

  for (const cand of [...new Set(candidates)]) {
    if (!posix.isAbsolute(cand) || !/\/node$/.test(cand)) continue;
    try {
      await access(cand, constants.X_OK);
      return cand;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export function asCommandArray(cmd: unknown): string[] | null {
  return Array.isArray(cmd) && cmd.length > 0 && cmd.every((p) => typeof p === "string")
    ? (cmd as string[])
    : null;
}

/**
 * Single persistent local daemon client replacing per-call PowerShell `paseo.cmd` spawns.
 */
export function selectLoopbackDaemonAddress(listen: unknown): string | undefined {
  if (typeof listen !== "string") return;
  for (const entry of listen.split(",")) {
    const value = entry.trim();
    const match = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(value);
    if (!match) continue;
    const port = Number(match[2]);
    if (port >= 1 && port <= 65535) return value;
  }
}

/**
 * S6 (R1 review): single normalization point for PASEO_HOME, byte-identical to the
 * agent-evolver client's providerDiscoveryPath formula (trim -> leading `~` expansion
 * -> path.resolve). Empty or whitespace-only values fall back to the real user home
 * default so both ends always compute the same discovery directory.
 */
export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.PASEO_HOME === "string" ? env.PASEO_HOME.trim() : "";
  if (!override) return join(homedir(), ".paseo");
  let expanded = override;
  if (override === "~") expanded = homedir();
  else if (override.startsWith("~/") || override.startsWith("~\\")) expanded = join(homedir(), override.slice(2));
  return resolve(expanded);
}

// ---------------------------------------------------------------------------
// v0.7.9 (#13415): unified local daemon endpoint resolution (owner IPC first).
// Authority: artifacts/paseo-0214-full-fix-20261215/IPC-CONTRACT.md.
// ---------------------------------------------------------------------------

/** A validated local IPC endpoint: Windows named pipe or absolute POSIX Unix socket. */
export interface LocalIpcEndpoint {
  kind: "pipe" | "unix";
  /** Normalized OS socket path dialable by net.connect (pipe: `\\.\pipe\<name>`). */
  socketPath: string;
}

/**
 * Strict local-IPC validation (security boundary, never relaxed):
 * - Windows pipe: `\\.\pipe\<name>` or `pipe://\\.\pipe\<name>`; the name must be a single
 *   non-empty segment (no `\`/`/`, no `.`/`..` traversal). Remote UNC hosts such as
 *   `\\other-host\pipe\...` are rejected because only the local `\\.\pipe\` namespace matches.
 * - Unix socket: absolute POSIX path `/...` or `unix:///...`; `..` segments are rejected.
 * Control characters, empty values and every other form (relative paths, `~`, drive paths,
 * TCP/URL forms) return null. TCP loopback validation stays in selectLoopbackDaemonAddress.
 */
export function normalizeLocalIpcEndpoint(value: unknown): LocalIpcEndpoint | null {
  if (typeof value !== "string") return null;
  let raw = value.trim();
  if (!raw) return null;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  if (raw.startsWith("pipe://")) raw = raw.slice("pipe://".length);
  else if (raw.startsWith("unix://")) raw = raw.slice("unix://".length);
  // Local pipe namespace prefix (two backslashes, dot, backslash, "pipe", backslash),
  // built from char codes so no escape-sequence ambiguity exists in this source file.
  const bs = String.fromCharCode(92);
  const pipePrefix = bs + bs + "." + bs + "pipe" + bs;
  if (raw.toLowerCase().startsWith(pipePrefix)) {
    const name = raw.slice(pipePrefix.length);
    if (!name || name === "." || name === "..") return null;
    if (name.includes("\\") || name.includes("/")) return null;
    return { kind: "pipe", socketPath: pipePrefix + name };
  }
  if (raw.startsWith("/")) {
    if (raw === "/" || raw.split("/").some((segment) => segment === "..")) return null;
    return { kind: "unix", socketPath: raw };
  }
  return null;
}

/** The dual-track resolution result consumed by the dialer and the hello-auth boundary. */
export interface ResolvedLocalDaemonEndpoint {
  /** Connection string for createLeanHostClient / createHostTransportFactory. */
  endpoint: string;
  /** True when dialing the daemon's private owner IPC: hello must NOT carry localCredential. */
  isOwnerIpc: boolean;
  /** Normalized OS socket path (IPC endpoints only). */
  socketPath?: string;
  /** Validated loopback TCP fallback used once when a stale ownerEndpoint is unreachable. */
  fallbackListen?: string;
}

/** JSON file read that never throws: missing, unreadable or malformed files become null. */
async function readJsonFileSafe(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path, "utf8");
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * v0.7.9 (#13415): the ONLY place that reads `local-credential`, and only for the non-owner
 * TCP fallback track. Missing file (ENOENT), empty or unreadable content returns undefined —
 * never throws — so hello simply omits `auth` on credential-less old daemons.
 * MIGRATION(#13415): on the next @getpaseo/client, DaemonClientConfig.localCredential becomes
 * `legacyLocalCredential`; this reader stays unchanged and only the config field name at the
 * single dial boundary in #connectInternal moves. HostTransportOptions.localCredential must
 * never be used.
 */
export async function readLocalCredentialSafe(home: string): Promise<string | undefined> {
  try {
    const token = (await readFile(join(home, "local-credential"), "utf8")).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Dual-track local endpoint resolution (IPC-CONTRACT section 2):
 * 1. `<home>/paseo.pid` `ownerEndpoint` when it is a valid local IPC endpoint → owner IPC
 *    (no local-credential read, no localCredential hello);
 * 2. otherwise `paseo.pid.listen` → `config.json daemon.listen` → `127.0.0.1:6767`, each
 *    validated as loopback TCP. Remote addresses are never accepted.
 * A valid ownerEndpoint also exposes the validated loopback fallback (when present) so a
 * stale pipe/socket can downgrade once without relaxing the local-only boundary.
 */
export async function resolveLocalDaemonEndpoint(home: string): Promise<ResolvedLocalDaemonEndpoint> {
  const pid = await readJsonFileSafe(join(home, "paseo.pid"));
  const cfg = (await readJsonFileSafe(join(home, "config.json"))) as LoadedHostConfig | null;
  const fallbackListen =
    selectLoopbackDaemonAddress(pid?.listen) ??
    selectLoopbackDaemonAddress(cfg?.daemon?.listen ?? "127.0.0.1:6767");
  const owner = normalizeLocalIpcEndpoint(pid?.ownerEndpoint);
  if (owner) {
    return {
      endpoint: owner.socketPath,
      isOwnerIpc: true,
      socketPath: owner.socketPath,
      ...(fallbackListen ? { fallbackListen } : {}),
    };
  }
  if (!fallbackListen) throw new Error("仅允许连接本机 Paseo 守护进程。");
  return { endpoint: fallbackListen, isOwnerIpc: false };
}

/**
 * One connection attempt whose endpoint resolution is async: handlers attach immediately,
 * the real dial starts after `paseo.pid` was re-read (mirrors the SDK's deferred transport).
 * `onOutcome` reports open/failure so the owner can arm the stale-endpoint fallback.
 */
function createDeferredEndpointTransport(
  resolution: Promise<ResolvedLocalDaemonEndpoint>,
  attemptOptions: { url: string; headers?: Record<string, string>; protocols?: string[] },
  onOutcome: (outcome: { endpoint: ResolvedLocalDaemonEndpoint | null; opened: boolean; errorCode?: string }) => void,
): DaemonTransport {
  const opens = new Set<() => void>();
  const closes = new Set<(event?: unknown) => void>();
  const errors = new Set<(event?: unknown) => void>();
  const messages = new Set<(data: unknown, isBinary: boolean) => void>();
  const cleanups: Array<() => void> = [];
  let inner: DaemonTransport | null = null;
  let closed = false;
  let closeEvent: unknown;
  const runCleanups = () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  };
  const close = (code?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    try {
      inner?.close(code, reason);
    } finally {
      runCleanups();
      for (const handler of closes) handler(closeEvent);
    }
  };
  void resolution
    .then((resolved) => {
      if (closed) return;
      // Owner IPC dials the upstream 21b2705 shape: fixed ws://localhost/ws URL plus
      // createConnection: () => net.connect(socketPath). Real named-pipe probing on this
      // host proved the ws `socketPath` option alone is unstable on Windows (ECONNREFUSED),
      // while createConnection handshakes reliably on both pipes and Unix sockets.
      // Loopback TCP keeps the SDK's default host transport factory.
      const socketPath = resolved.socketPath ?? resolved.endpoint;
      const transport = resolved.isOwnerIpc
        ? createWebSocketTransportFactory((_url, options) =>
            new NodeWebSocket("ws://localhost/ws", options?.protocols, {
              headers: options?.headers,
              createConnection: () => netConnect(socketPath),
              maxPayload: 100 * 1024 * 1024,
            }))(attemptOptions)
        : createHostTransportFactory(resolved.endpoint)(attemptOptions);
      inner = transport;
      cleanups.push(transport.onOpen(() => {
        onOutcome({ endpoint: resolved, opened: true });
        if (!closed) for (const handler of opens) handler();
      }));
      cleanups.push(transport.onClose((event) => {
        closeEvent = event;
        close();
      }));
      cleanups.push(transport.onError((error) => {
        if (closed) return;
        // The SDK binds ws handlers via WHATWG addEventListener, which wraps failures in
        // an ErrorEvent: the raw errno error (with .code ENOENT/ECONNREFUSED) is .error.
        const raw = (error as { error?: unknown } | null)?.error ?? error;
        const errorCode = (raw as NodeJS.ErrnoException | null)?.code;
        onOutcome({
          endpoint: resolved,
          opened: false,
          ...(typeof errorCode === "string" ? { errorCode } : {}),
        });
        for (const handler of errors) handler(error);
        close();
      }));
      cleanups.push(transport.onMessage((data, isBinary) => {
        if (!closed) for (const handler of messages) handler(data, isBinary);
      }));
    })
    .catch((error) => {
      if (closed) return;
      onOutcome({ endpoint: null, opened: false });
      for (const handler of errors) handler(error);
      close();
    });
  return {
    get supportsDrain() {
      return inner?.supportsDrain;
    },
    get maxFrameBytes() {
      return inner?.maxFrameBytes;
    },
    // Every endpoint this factory accepts is local by construction (IPC or loopback TCP).
    local: true,
    send(data) {
      if (closed || !inner) throw new Error("Host transport is unavailable");
      return inner.send(data);
    },
    close,
    onOpen(handler) {
      opens.add(handler);
      return () => opens.delete(handler);
    },
    onClose(handler) {
      closes.add(handler);
      return () => closes.delete(handler);
    },
    onError(handler) {
      errors.add(handler);
      return () => errors.delete(handler);
    },
    onMessage(handler) {
      messages.add(handler);
      return () => messages.delete(handler);
    },
  };
}

export class PaseoLocalClient {
  readonly home: string;
  readonly dataDir: string;
  readonly #platform: NodeJS.Platform;
  readonly #execPath: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #whichNodePaths?: readonly string[];
  readonly #systemNodePaths?: readonly string[];
  #client: DaemonHostClient | null = null;
  #connecting: Promise<DaemonHostClient> | null = null;
  #preparingBridge: Promise<string> | null = null;
  #disposed = false;
  /**
   * v0.7.9 (#13415): the endpoint resolution of the CURRENT connection attempt. The SDK
   * resolves hello auth (localCredential) first and then calls transportFactory within the
   * same attempt, so both share one fresh `paseo.pid` read — hello auth and dial can never
   * disagree about owner IPC vs TCP fallback.
   */
  #attemptEndpoint: Promise<ResolvedLocalDaemonEndpoint> | null = null;
  /**
   * The ownerEndpoint value whose last attempt failed with ENOENT/ECONNREFUSED. The next
   * attempt downgrades once to the validated loopback fallback (IPC-CONTRACT section 2.4);
   * a successful open or a changed pipe name clears it.
   */
  #staleOwnerEndpoint: string | null = null;

  constructor(options: {
    platform?: NodeJS.Platform;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    whichNodePaths?: readonly string[];
    systemNodePaths?: readonly string[];
  } = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#execPath = options.execPath ?? process.execPath;
    this.#env = options.env ?? process.env;
    this.home = resolvePaseoHome(this.#env);
    this.dataDir = join(this.home, "plugin-data", "antigravity-accounts");
    this.#whichNodePaths = options.whichNodePaths;
    this.#systemNodePaths = options.systemNodePaths;
  }

  async connect(): Promise<DaemonHostClient> {
    if (this.#disposed) throw new Error("Paseo 客户端已释放。");
    if (this.#client && this.#client.getConnectionState().status === "connected") {
      return this.#client;
    }
    if (!this.#connecting) {
      this.#connecting = this.#connectInternal().finally(() => {
        this.#connecting = null;
      });
    }
    return this.#connecting;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    await this.#connecting?.catch(() => undefined);
    const client = this.#client;
    this.#client = null;
    if (client) await client.close().catch(() => undefined);
  }

  async listAntigravitySessions(api?: HostApi): Promise<ManagedSessionSummary[]> {
    if (api) {
      const sessions: ManagedSessionSummary[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await api.agents.list({
          filter: { includeArchived: false, includeBackground: true },
          page: { limit: 100, cursor },
          timeout: 3_000,
        });
        for (const { agent } of page.entries) {
          if (isAntigravityProvider(agent.provider)) {
            sessions.push({
              id: agent.id,
              title: agent.title ?? agent.id,
              status: agent.status,
              archived: Boolean(agent.archivedAt),
              modelId: modelOf(agent.provider, agent.model),
              ...idleGuardFields(agent),
            });
          }
        }
        cursor = page.pageInfo?.nextCursor ?? undefined;
        if (cursor) {
          if (seenCursors.has(cursor)) throw new Error("Paseo 会话分页异常。");
          seenCursors.add(cursor);
        }
      } while (cursor);
      return sessions;
    }

    const client = await this.connect();
    const sessions: ManagedSessionSummary[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.fetchAgents({
        filter: { includeArchived: false, includeBackground: true },
        page: { limit: 100, cursor },
        timeout: 4_000,
      });
      for (const { agent } of page.entries) {
        if (isAntigravityProvider(agent.provider)) {
          sessions.push({
            id: agent.id,
            title: agent.title ?? agent.id,
            status: agent.status,
            archived: Boolean(agent.archivedAt),
            modelId: modelOf(agent.provider, agent.model),
            // v0.7.2: identical to the `api` branch above — the bare-client path must expose
            // the same idle-guard fields, or callers without a handler API (including the
            // idle-soft pre-switch gate) would bypass isSessionBusy.
            ...idleGuardFields(agent),
          });
        }
      }
      cursor = page.pageInfo?.nextCursor ?? undefined;
      if (cursor) {
        if (seenCursors.has(cursor)) throw new Error("Paseo 会话分页异常。");
        seenCursors.add(cursor);
      }
    } while (cursor);
    return sessions;
  }

  async fetchAgent(agentId: string): Promise<AgentDetail | null> {
    const client = await this.connect();
    const res = await client.fetchAgent({ agentId, timeout: 3_000 });
    return (res?.agent as AgentDetail | undefined) ?? null;
  }

  async fetchTailTimeline(agentId: string, limit = 24): Promise<TimelineTail> {
    const client = await this.connect();
    const page = await client.fetchAgentTimeline(agentId, { direction: "tail", limit, wholeTurns: true });
    return {
      agent: (page.agent as AgentDetail | undefined) ?? null,
      entries: page.entries as readonly TimelineEntry[],
    };
  }

  async cancelAgent(agentId: string): Promise<void> {
    const client = await this.connect();
    await client.cancelAgent(agentId);
  }

  #prepareBridge(): Promise<string> {
    if (!this.#preparingBridge) {
      this.#preparingBridge = ensureStableBridgeFile(this.dataDir).finally(() => {
        this.#preparingBridge = null;
      });
    }
    return this.#preparingBridge;
  }

  /** Every managed reload launches behind the wrap bridge, so the stable bridge file must exist first. */
  async reloadAgent(agentId: string, api?: HostApi): Promise<void> {
    await this.#prepareBridge();
    if (api) {
      const res = await api.agents.ref(agentId).reload();
      if (!res) throw new Error("Paseo 未确认会话重载。");
      return;
    }
    const client = await this.connect();
    await client.refreshAgent(agentId);
  }

  async sendResumeMessage(agentId: string, messageId: string, text: string): Promise<void> {
    const client = await this.connect();
    await client.sendAgentMessage(agentId, text, {
      messageId,
      sourceAgentId: agentId,
      activeTurnBehavior: "queue",
    });
  }

  /** Stage (or verify) the stable bridge file used by the launch wrap. */
  prepareBridge(): Promise<string> {
    return this.#prepareBridge();
  }

  /**
   * Resolve a genuine `node` executable for the launch wrap. `process.execPath` is preferred only
   * when it is a real node binary: the desktop daemon runs plugins under Electron with
   * ELECTRON_RUN_AS_NODE, and provider launches strip that variable, so an Electron binary in
   * wrap[0] would start the full GUI app instead of node.
   */
  resolveNodeExecutable(): Promise<string | null> {
    return resolveDefaultNodeExecutable({
      env: this.#env,
      platform: this.#platform,
      execPath: this.#execPath,
      whichPaths: this.#whichNodePaths,
      systemNodePaths: this.#systemNodePaths,
    });
  }

  /**
   * Official daemon config patch (persisted AND hot-applied by the daemon; no file watcher exists).
   * Uses the handler-scoped API when available, otherwise the persistent loopback client.
   */
  async patchConfigProviders(
    providers: Record<string, { command: string[] }>,
    api?: HostApi,
  ): Promise<void> {
    if (api) {
      await api.config.patch({ providers });
      return;
    }
    const client = await this.connect();
    await client.patchDaemonConfig({ providers } as never);
  }

  async loadConfig(): Promise<LoadedHostConfig> {
    try {
      const raw = await readFile(join(this.home, "config.json"), "utf8");
      return JSON.parse(raw.replace(/^\uFEFF/, "")) as LoadedHostConfig;
    } catch {
      throw new Error("无法读取 Paseo 主机配置。");
    }
  }

  /**
   * v0.7.9 (#13415): re-read `paseo.pid` for EVERY connection attempt (initial connect and
   * every SDK reconnect backoff). Windows daemons publish a NEW random named pipe on each
   * restart, so reusing a cached pipe name would reconnect into a dead endpoint forever.
   * When the previous owner-IPC attempt failed unreachable (ENOENT/ECONNREFUSED) and a
   * loopback fallback exists, this attempt downgrades to it exactly once.
   */
  #resolveAttempt(): Promise<ResolvedLocalDaemonEndpoint> {
    const pending = (async () => {
      const resolved = await resolveLocalDaemonEndpoint(this.home);
      if (
        resolved.isOwnerIpc &&
        resolved.fallbackListen &&
        this.#staleOwnerEndpoint === resolved.socketPath
      ) {
        this.#staleOwnerEndpoint = null;
        return { endpoint: resolved.fallbackListen, isOwnerIpc: false };
      }
      return resolved;
    })();
    this.#attemptEndpoint = pending;
    return pending;
  }

  async #connectInternal(): Promise<DaemonHostClient> {
    if (this.#client) {
      await this.#client.close().catch(() => undefined);
      this.#client = null;
    }
    const initial = await this.#resolveAttempt();
    const client = createLeanHostClient(initial.endpoint, {
      clientId: "antigravity-accounts-v2",
      clientType: "cli",
      connectTimeoutMs: 4_000,
      reconnect: { enabled: true, baseDelayMs: 500, maxDelayMs: 5_000 },
      // MIGRATION(#13415): single localCredential boundary. On the next @getpaseo/client this
      // DaemonClientConfig field becomes `legacyLocalCredential`; the owner-IPC track always
      // resolves undefined so hello never carries a file token to the private owner socket.
      // HostTransportOptions.localCredential (removed upstream) must never be used.
      localCredential: async () => {
        const resolved = await this.#resolveAttempt();
        if (resolved.isOwnerIpc) return undefined;
        return readLocalCredentialSafe(this.home);
      },
      // Every attempt (including reconnects) dials the freshly resolved endpoint. The SDK
      // calls localCredential first, so the factory consumes that same attempt resolution.
      transportFactory: (attemptOptions) => {
        const pending = this.#attemptEndpoint ?? this.#resolveAttempt();
        this.#attemptEndpoint = null;
        return createDeferredEndpointTransport(pending, attemptOptions, (outcome) => {
          if (outcome.opened) {
            this.#staleOwnerEndpoint = null;
            return;
          }
          const endpoint = outcome.endpoint;
          if (
            endpoint?.isOwnerIpc &&
            endpoint.fallbackListen &&
            (outcome.errorCode === "ENOENT" || outcome.errorCode === "ECONNREFUSED")
          ) {
            this.#staleOwnerEndpoint = endpoint.socketPath ?? null;
          }
        });
      },
    });
    await client.connect();
    this.#client = client;
    return client;
  }
}
