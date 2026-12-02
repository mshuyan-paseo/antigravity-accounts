import type { ManagedSessionSummary } from "./paseo-client.ts";
import type { BridgeSnapshot } from "./runtime-broker.ts";

export const BUSY_SESSION_STATUSES = new Set(["running", "initializing", "waiting_permission"]);

export type ManagementChangeMode = "activate" | "deactivate";

export type ManagementChangeGuardResult =
  | { ok: true; reloadSessionIds: string[] }
  | { ok: false; reason: string };

/**
 * Verifies whether activating or deactivating managed Antigravity mode is safe,
 * blocking only active turns or external non-Paseo `agy` processes while identifying
 * idle Paseo sessions that should be seamlessly reloaded onto the updated command.
 */
export function inspectManagementChangeGuard(input: {
  sessions: readonly ManagedSessionSummary[];
  agyPids: readonly number[];
  bridges: readonly BridgeSnapshot[];
  mode: ManagementChangeMode;
}): ManagementChangeGuardResult {
  const liveSessions = input.sessions.filter((s) => !s.archived && s.status !== "closed");
  const busySessions = liveSessions.filter((s) => BUSY_SESSION_STATUSES.has(s.status));
  if (busySessions.length > 0 || (input.mode === "deactivate" && input.bridges.some((b) => b.busy))) {
    return {
      ok: false,
      reason: "还有正在运行中的 Antigravity 会话，请等待当前回合结束后再更改接管状态。",
    };
  }

  const idleSessions = liveSessions.filter((s) => s.status === "idle");
  if (input.agyPids.length > idleSessions.length) {
    return {
      ok: false,
      reason: "检测到 Paseo 外部仍有运行中的 Antigravity 进程，请先退出后再更改接管状态。",
    };
  }

  if (input.agyPids.length === 0) {
    return { ok: true, reloadSessionIds: [] };
  }

  if (input.mode === "deactivate") {
    const managedPids = new Set(
      input.bridges.map((b) => b.childPid).filter((p): p is number => typeof p === "number" && p > 0),
    );
    const idleIdSet = new Set(idleSessions.map((s) => s.id));
    if (
      input.bridges.length > 0 &&
      input.agyPids.every((pid) => managedPids.has(pid)) &&
      input.bridges.every((b) => Boolean(b.agentId && idleIdSet.has(b.agentId)))
    ) {
      return {
        ok: true,
        reloadSessionIds: [...new Set(input.bridges.map((b) => b.agentId!))],
      };
    }
  }

  return {
    ok: true,
    reloadSessionIds: idleSessions.map((s) => s.id),
  };
}
