import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { createHostClient } from "@getpaseo/client/node";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { ensureStableBridgeFile } from "./runtime-paths.ts";

const execFileAsync = promisify(execFile);

export type HostApi = PluginHandlerContext["paseo"];
export type DaemonHostClient = ReturnType<typeof createHostClient>;

export interface ManagedSessionSummary {
  id: string;
  title: string;
  status: string;
  archived: boolean;
  modelId?: string;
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
  };
}

export interface TimelineTail {
  agent?: AgentDetail | null;
  entries: readonly TimelineEntry[];
}

const PROVIDER_ID = "antigravity";
const MANAGED_PROVIDER_IDS = ["antigravity", "antigravity-forms"] as const;

export function isAntigravityProvider(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return MANAGED_PROVIDER_IDS.some((id) => value === id || value.startsWith(`${id}/`));
}

/**
 * Cross-platform matcher for the official `agy` executable path:
 * Windows matches a trailing `agy.exe`, Linux matches a trailing `agy`.
 */
export function isAgyExecutablePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" ? /[\\/]agy\.exe$/i.test(value) : /\/agy$/.test(value);
}

function modelOf(provider: string, model: unknown): string | undefined {
  if (typeof model === "string" && model.trim()) return model.trim();
  for (const id of MANAGED_PROVIDER_IDS) {
    if (provider.startsWith(`${id}/`)) return provider.slice(id.length + 1) || undefined;
  }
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

export interface LoadedHostConfig {
  daemon?: { listen?: unknown };
  plugins?: Record<string, { enabled?: unknown }>;
  agents?: {
    providers?: Record<string, { command?: unknown }> & {
      antigravity?: { command?: unknown };
      "antigravity-forms"?: { command?: unknown };
    };
  };
}

export async function resolveDefaultAgyExecutable(options?: {
  env?: NodeJS.ProcessEnv;
  wherePaths?: readonly string[];
  platform?: NodeJS.Platform;
}): Promise<string | null> {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const candidates: string[] = [];

  if (options?.wherePaths) {
    candidates.push(...options.wherePaths);
  } else if (platform === "win32") {
    const systemRoot = env.SystemRoot || "C:\\Windows";
    const whereExe = join(systemRoot, "System32", "where.exe");
    try {
      const { stdout } = await execFileAsync(whereExe, ["agy.exe"], { cwd: systemRoot, env, windowsHide: true, timeout: 4_000 });
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    } catch {
      // Fall back to standard Antigravity install locations.
    }
  } else if (platform === "linux") {
    try {
      const { stdout } = await execFileAsync("which", ["agy"], { cwd: posix.sep, env, timeout: 4_000 });
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    } catch {
      // Fall back to PATH and standard Antigravity install locations.
    }
    if (env.PATH) {
      for (const dir of env.PATH.split(":")) {
        if (dir) candidates.push(posix.join(dir, "agy"));
      }
    }
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA;
    if (localAppData) {
      candidates.push(join(localAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.exe"));
      candidates.push(join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"));
    }
    const userHome = env.USERPROFILE || homedir();
    if (userHome) {
      candidates.push(join(userHome, ".local", "bin", "agy.exe"));
      candidates.push(join(userHome, ".antigravity", "bin", "agy.exe"));
    }
    const programFiles = env.ProgramFiles;
    if (programFiles) {
      candidates.push(join(programFiles, "Antigravity", "resources", "app", "bin", "agy.exe"));
    }
  } else if (platform === "linux") {
    const userHome = env.HOME || homedir();
    if (userHome) {
      candidates.push(posix.join(userHome, ".local", "bin", "agy"));
      candidates.push(posix.join(userHome, ".antigravity", "bin", "agy"));
    }
    candidates.push("/usr/local/bin/agy");
    candidates.push("/usr/bin/agy");
  }

  const isPathAbsolute = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  for (const cand of [...new Set(candidates)]) {
    if (!isPathAbsolute(cand) || !isAgyExecutablePath(cand, platform)) continue;
    try {
      if (platform === "win32") await access(cand);
      else await access(cand, constants.X_OK);
      return cand;
    } catch {
      // Try next candidate.
    }
  }
  return null;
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
        const { stdout } = await execFileAsync(whereExe, ["node.exe"], { cwd: systemRoot, env, windowsHide: true, timeout: 4_000 });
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
      const { stdout } = await execFileAsync("which", ["node"], { cwd: posix.sep, env, timeout: 4_000 });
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

function asCommandArray(cmd: unknown): string[] | null {
  return Array.isArray(cmd) && cmd.length > 0 && cmd.every((p) => typeof p === "string")
    ? (cmd as string[])
    : null;
}

function sameCommand(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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

export class PaseoLocalClient {
  readonly home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  readonly dataDir = join(this.home, "plugin-data", "antigravity-accounts");
  readonly #platform: NodeJS.Platform;
  readonly #execPath: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #whichNodePaths?: readonly string[];
  readonly #systemNodePaths?: readonly string[];
  #client: DaemonHostClient | null = null;
  #connecting: Promise<DaemonHostClient> | null = null;
  #preparingBridge: Promise<string> | null = null;
  #disposed = false;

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

  async reloadAgent(agentId: string, api?: HostApi, managedLaunch = true): Promise<void> {
    if (managedLaunch) await this.#prepareBridge();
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

  async getProviderCommand(): Promise<string[]> {
    const cfg = await this.loadConfig();
    const configured = asCommandArray(cfg.agents?.providers?.antigravity?.command);
    if (configured) return configured;

    const resolvedAgy = await resolveDefaultAgyExecutable({ platform: this.#platform });
    if (resolvedAgy) {
      return [resolvedAgy, "acp", "--disable-telemetry"];
    }
    throw new Error("无法读取现有 Antigravity 启动命令，且未在本机找到 agy 可执行文件。");
  }

  isManagedCommand(command: readonly string[]): boolean {
    return command.length >= 5 && /[\\/]runtime[\\/]agy-bridge\.mjs$/i.test(command[1] ?? "") && command[2] === this.dataDir;
  }

  async prepareManagedCommand(original: readonly string[]): Promise<string[]> {
    const platform = this.#platform;
    let resolvedExe = original[0] ?? "";
    if (!isAbsolute(resolvedExe) && /^agy(?:\.exe)?$/i.test(resolvedExe)) {
      resolvedExe = (await resolveDefaultAgyExecutable({ platform })) ?? resolvedExe;
    }
    const isPathAbsolute = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
    if (!isPathAbsolute(resolvedExe) || !isAgyExecutablePath(resolvedExe, platform) || original[1] !== "acp") {
      throw new Error("现有 Antigravity 命令有自定义适配，请先核对其登录范围。");
    }
    const nodeExe = await resolveDefaultNodeExecutable({
      env: this.#env,
      platform,
      execPath: this.#execPath,
      whichPaths: this.#whichNodePaths,
      systemNodePaths: this.#systemNodePaths,
    });
    if (!nodeExe) throw new Error("无法找到本机 node 可执行文件。");
    await Promise.all([access(nodeExe), access(resolvedExe)]);
    const bridgePath = await this.#prepareBridge();
    return [nodeExe, bridgePath, this.dataDir, resolvedExe, ...original.slice(1)];
  }

  async #hasAntigravityForms(
    config: { providers?: Record<string, unknown> },
    diskCfg: LoadedHostConfig,
  ): Promise<boolean> {
    if (config.providers?.["antigravity-forms"] !== undefined) return true;
    const formsPlugin = diskCfg.plugins?.["antigravity-forms-provider"];
    return Boolean(formsPlugin && formsPlugin.enabled !== false);
  }

  async patchProviderCommand(api: HostApi, previous: readonly string[], next: readonly string[]): Promise<void> {
    const { config } = await api.config.get();
    const diskCfg = await this.loadConfig().catch(() => ({} as LoadedHostConfig));
    const currentCmd = asCommandArray(config.providers?.antigravity?.command);
    const casOk = currentCmd
      ? sameCommand(currentCmd, previous)
      : !this.isManagedCommand(previous);
    if (!casOk) {
      throw new Error("Antigravity 启动命令已被其他操作修改。");
    }
    const providerPatch: Record<string, { command: string[] }> = {
      antigravity: { command: [...next] },
    };
    if (await this.#hasAntigravityForms(config, diskCfg)) {
      providerPatch["antigravity-forms"] = { command: [...next] };
    }
    const updated = await api.config.patch({ providers: providerPatch });
    if (!sameCommand(asCommandArray(updated.config.providers?.antigravity?.command) ?? undefined, next) ||
        !sameCommand(await this.getProviderCommand(), next)) {
      throw new Error("Paseo 未确认新的启动命令。");
    }
  }

  /**
   * Re-stages the stable `agy-bridge.mjs` inside `dataDir`, migrates any legacy checkout-scoped
   * bridge path onto the stable path, and ensures `antigravity-forms` shares the managed launch
   * regardless of plugin installation order.
   */
  async reconcileManagedProviders(api?: HostApi): Promise<boolean> {
    const cfg = await this.loadConfig();
    const currentCmd = asCommandArray(cfg.agents?.providers?.antigravity?.command);
    if (!currentCmd || !this.isManagedCommand(currentCmd)) return false;

    const stableBridge = await this.#prepareBridge();
    const desiredCmd = [currentCmd[0]!, stableBridge, this.dataDir, ...currentCmd.slice(3)];

    const norm = (p: string) => (this.#platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
    const antigravityNeedsUpdate = norm(currentCmd[1]!) !== norm(stableBridge);

    const formsEnabled = Boolean(
      cfg.plugins?.["antigravity-forms-provider"]?.enabled !== false &&
      (cfg.plugins?.["antigravity-forms-provider"] !== undefined ||
       cfg.agents?.providers?.["antigravity-forms"] !== undefined),
    );
    const currentFormsCmd = asCommandArray(cfg.agents?.providers?.["antigravity-forms"]?.command);
    const formsNeedsUpdate = formsEnabled && !sameCommand(currentFormsCmd ?? undefined, desiredCmd);

    if (!antigravityNeedsUpdate && !formsNeedsUpdate) return false;

    const providerPatch: Record<string, { command: string[] }> = {};
    if (antigravityNeedsUpdate) providerPatch.antigravity = { command: desiredCmd };
    if (formsNeedsUpdate) providerPatch["antigravity-forms"] = { command: desiredCmd };

    if (api) {
      await api.config.patch({ providers: providerPatch });
    } else {
      const client = await this.connect();
      await client.patchDaemonConfig({ providers: providerPatch } as never);
    }
    return true;
  }

  async loadConfig(): Promise<LoadedHostConfig> {
    try {
      const raw = await readFile(join(this.home, "config.json"), "utf8");
      return JSON.parse(raw.replace(/^\uFEFF/, "")) as LoadedHostConfig;
    } catch {
      throw new Error("无法读取 Paseo 主机配置。");
    }
  }

  async #connectInternal(): Promise<DaemonHostClient> {
    if (this.#client) {
      await this.#client.close().catch(() => undefined);
      this.#client = null;
    }
    const cfg = await this.loadConfig();
    const listen = selectLoopbackDaemonAddress(cfg.daemon?.listen ?? "127.0.0.1:6767");
    if (!listen) {
      throw new Error("仅允许连接本机 Paseo 守护进程。");
    }
    const client = createHostClient(listen, {
      clientId: "antigravity-accounts-v2",
      clientType: "cli",
      connectTimeoutMs: 4_000,
      reconnect: { enabled: true, baseDelayMs: 500, maxDelayMs: 5_000 },
      localCredential: async () => (await readFile(join(this.home, "local-credential"), "utf8")).trim(),
    });
    await client.connect();
    this.#client = client;
    return client;
  }
}
