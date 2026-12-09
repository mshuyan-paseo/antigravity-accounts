import { copyFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { awaitWithAbort } from "./await-with-abort.ts";
import { asCommandArray, isAgyExecutablePath, type HostApi, type PaseoLocalClient } from "./paseo-client.ts";

// The loopback client reconnects internally; bound every RPC so a temporarily unreachable daemon
// can never hang plugin initialization (the open hook has its own 10 s readiness cap).
const RPC_DETECT_TIMEOUT_MS = 5_000;
const RPC_PATCH_TIMEOUT_MS = 8_000;

async function withRpcTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await awaitWithAbort(task, controller.signal, new Error("config-rpc-timeout"));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Recognizes ONLY the launch command shape that v0.1.x of this plugin wrote into
 * `agents.providers.<id>.command`:
 *
 *   [node, <...>/runtime/agy-bridge.mjs, <dataDir>, <agy executable>, "acp", ...]
 *
 * Every element is checked so a user-customized command (a different wrapper, a different
 * data directory, a non-agy executable, or a non-ACP subcommand) is never treated as ours.
 * Both the stable plugin-data bridge path and the legacy checkout-scoped bridge path end in
 * `runtime/agy-bridge.mjs`, so both historical shapes are recognized.
 */
export function isLegacyBridgeCommand(
  command: readonly string[],
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (command.length < 5) return false;
  const [node, bridge, dir, agy, subcommand] = command;
  if (typeof node !== "string" || !/[\\/]node(?:\.exe)?$/i.test(node)) return false;
  if (typeof bridge !== "string" || !/[\\/]runtime[\\/]agy-bridge\.mjs$/i.test(bridge)) return false;
  if (typeof dir !== "string") return false;
  const norm = (p: string) => (platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  if (norm(dir) !== norm(dataDir)) return false;
  if (typeof agy !== "string" || !isAgyExecutablePath(agy, platform)) return false;
  return subcommand === "acp";
}

/**
 * Finds every provider entry whose command is a legacy bridge override written by v0.1.x.
 * Scanning by shape (instead of a fixed provider-id list) covers every entry the old version
 * ever wrote — including the deprecated forms executor — without adapting to any of them:
 * a user-customized command never matches the full bridge shape and is never touched.
 */
export function findLegacyOverrideProviders(
  providers: Record<string, { command?: unknown }> | undefined,
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!providers || typeof providers !== "object") return [];
  const matched: string[] = [];
  for (const [id, entry] of Object.entries(providers)) {
    const command = entry?.command;
    if (Array.isArray(command) && command.every((part) => typeof part === "string") &&
        isLegacyBridgeCommand(command as string[], dataDir, platform)) {
      matched.push(id);
    }
  }
  return matched;
}

export interface LegacyCleanupResult {
  /** True when no legacy bridge override remains effective (none found, or all restored+verified). */
  clean: boolean;
  /** Provider ids whose override was restored to the original agy command in this run. */
  restored: string[];
  /** Backup of the original config.json, written before any change. */
  backupPath?: string;
  /** Safe diagnostic when cleanup could not complete; wrap must stay disabled while set. */
  error?: string;
}

/**
 * One-time, idempotent, reversible cleanup of the launch-command overrides v0.1.x wrote.
 *
 * Mechanism (verified against the 0.20.3 daemon): there is NO config.json file watcher; only the
 * official `config.patch` RPC persists AND hot-applies (discarding cached provider clients so the
 * next open uses the restored command). The patch schema cannot delete a single `command` field
 * (no null semantics), so "removal" is expressed as restoring the original agy command that the
 * bridge override embedded as its tail — exactly what the old deactivate flow restored. A direct
 * file edit alone would NOT hot-apply and would leave the daemon on the old override until an
 * explicit reload/restart, risking a double bridge once wrap is returned.
 *
 * Safety: only commands matching the full legacy bridge shape are touched; the original file is
 * backed up under dataDir before any write; every failure only logs and leaves the plugin running
 * (wrap stays disabled and the old override keeps managing sessions until a later retry succeeds).
 */
export async function cleanupLegacyOverrides(
  client: PaseoLocalClient,
  options: { api?: HostApi; now?: () => number; platform?: NodeJS.Platform } = {},
): Promise<LegacyCleanupResult> {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  const dataDir = client.dataDir;

  let providers: Record<string, { command?: unknown }> | undefined;
  try {
    if (options.api) {
      const { config } = await options.api.config.get();
      providers = config.providers as Record<string, { command?: unknown }> | undefined;
    } else {
      const { config } = await withRpcTimeout(
        (async () => {
          const daemonClient = await client.connect();
          return daemonClient.getDaemonConfig();
        })(),
        RPC_DETECT_TIMEOUT_MS,
      );
      providers = config.providers as Record<string, { command?: unknown }> | undefined;
    }
  } catch {
    // RPC unavailable: fall back to the persisted file (the daemon loads it at startup).
    try {
      const cfg = await client.loadConfig();
      providers = cfg.agents?.providers;
    } catch {
      return { clean: false, restored: [], error: "无法读取主机配置，旧启动覆写状态未知。" };
    }
  }

  const matched = findLegacyOverrideProviders(providers, dataDir, platform);
  if (!matched.length) return { clean: true, restored: [] };

  // Back up the original file before any write; without a backup we do not modify anything.
  const configPath = join(client.home, "config.json");
  let backupPath: string;
  try {
    const backupDir = join(dataDir, "config-backups");
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    backupPath = join(backupDir, `config-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.json`);
    await copyFile(configPath, backupPath);
  } catch {
    return { clean: false, restored: [], error: "无法备份主机配置，已跳过旧启动覆写清理。" };
  }

  const patch: Record<string, { command: string[] }> = {};
  for (const id of matched) {
    const command = asCommandArray(providers?.[id]?.command)!;
    const original = command.slice(3);
    if (!isAgyExecutablePath(original[0] ?? "", platform) || original[1] !== "acp") {
      return { clean: false, restored: [], backupPath, error: "旧覆写尾部不是可还原的官方 agy 命令。" };
    }
    patch[id] = { command: original };
  }

  try {
    if (options.api) {
      await client.patchConfigProviders(patch, options.api);
    } else {
      await withRpcTimeout(client.patchConfigProviders(patch), RPC_PATCH_TIMEOUT_MS);
    }
  } catch {
    return { clean: false, restored: [], backupPath, error: "官方配置接口未确认旧启动覆写还原。" };
  }

  // Verify the override is gone from the effective config before enabling wrap.
  try {
    const cfg = await client.loadConfig();
    const remaining = findLegacyOverrideProviders(cfg.agents?.providers, dataDir, platform);
    if (remaining.length) {
      return { clean: false, restored: [], backupPath, error: "配置回读仍检测到旧启动覆写。" };
    }
  } catch {
    return { clean: false, restored: [], backupPath, error: "清理后无法回读主机配置。" };
  }
  return { clean: true, restored: matched, backupPath };
}
