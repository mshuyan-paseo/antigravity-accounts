import assert from "node:assert/strict";
import test from "node:test";
import { inspectManagementChangeGuard } from "../server/management-guard.ts";
import type { ManagedSessionSummary } from "../server/paseo-client.ts";
import type { BridgeSnapshot } from "../server/runtime-broker.ts";

function session(id: string, status: string, archived = false): ManagedSessionSummary {
  return { id, title: `session-${id}`, status, archived };
}

function bridge(agentId: string, childPid: number, busy = false): BridgeSnapshot {
  return {
    agentId,
    bridgePid: 9000 + childPid,
    childPid,
    email: "user@example.test",
    busy,
    ready: true,
    starting: false,
    sessionIds: [`native-${agentId}`],
  };
}

test("blocks activate and deactivate when any session has an active turn or busy bridge", () => {
  for (const status of ["running", "initializing", "waiting_permission"]) {
    for (const mode of ["activate", "deactivate"] as const) {
      const result = inspectManagementChangeGuard({
        sessions: [session("s1", status), session("s2", "idle")],
        agyPids: [101],
        bridges: mode === "deactivate" ? [bridge("s1", 101)] : [],
        mode,
      });
      assert.deepEqual(result, {
        ok: false,
        reason: "还有正在运行中的 Antigravity 会话，请等待当前回合结束后再更改接管状态。",
      });
    }
  }

  const busyBridge = inspectManagementChangeGuard({
    sessions: [session("s1", "idle")],
    agyPids: [101],
    bridges: [bridge("s1", 101, true)],
    mode: "deactivate",
  });
  assert.deepEqual(busyBridge, {
    ok: false,
    reason: "还有正在运行中的 Antigravity 会话，请等待当前回合结束后再更改接管状态。",
  });
});

test("blocks activate and deactivate when external non-Paseo agy processes exceed idle sessions", () => {
  assert.deepEqual(
    inspectManagementChangeGuard({
      sessions: [],
      agyPids: [501],
      bridges: [],
      mode: "activate",
    }),
    {
      ok: false,
      reason: "检测到 Paseo 外部仍有运行中的 Antigravity 进程，请先退出后再更改接管状态。",
    },
  );

  assert.deepEqual(
    inspectManagementChangeGuard({
      sessions: [session("s1", "idle"), session("s2", "idle")],
      agyPids: [501, 502, 503],
      bridges: [bridge("s1", 501), bridge("s2", 502)],
      mode: "deactivate",
    }),
    {
      ok: false,
      reason: "检测到 Paseo 外部仍有运行中的 Antigravity 进程，请先退出后再更改接管状态。",
    },
  );
});

test("allows activate with idle Paseo sessions and live agy PIDs, returning them for hot reload", () => {
  const result = inspectManagementChangeGuard({
    sessions: [
      session("s1", "idle"),
      session("s2", "idle"),
      session("closed-1", "closed"),
      session("arch-1", "idle", true),
    ],
    agyPids: [236937, 280490],
    bridges: [],
    mode: "activate",
  });
  assert.deepEqual(result, {
    ok: true,
    reloadSessionIds: ["s1", "s2"],
  });
});

test("avoids waking hibernated idle sessions when zero agy processes are running", () => {
  for (const mode of ["activate", "deactivate"] as const) {
    const result = inspectManagementChangeGuard({
      sessions: [session("s1", "idle"), session("s2", "error")],
      agyPids: [],
      bridges: [],
      mode,
    });
    assert.deepEqual(result, { ok: true, reloadSessionIds: [] });
  }
});

test("on deactivate with partial hibernated idle sessions, reloads only sessions with matching live bridges", () => {
  const result = inspectManagementChangeGuard({
    sessions: [session("s1", "idle"), session("s2", "idle")],
    agyPids: [701],
    bridges: [bridge("s1", 701)],
    mode: "deactivate",
  });
  assert.deepEqual(result, {
    ok: true,
    reloadSessionIds: ["s1"],
  });
});

test("ignores archived and closed sessions when counting running or external agy processes", () => {
  assert.deepEqual(
    inspectManagementChangeGuard({
      sessions: [
        session("archived-running", "running", true),
        session("closed-old", "closed", false),
        session("s-idle", "idle", false),
      ],
      agyPids: [801],
      bridges: [],
      mode: "activate",
    }),
    { ok: true, reloadSessionIds: ["s-idle"] },
  );
});
