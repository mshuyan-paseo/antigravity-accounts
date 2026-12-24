/**
 * 229-3 投影纯函数回归（design §3.3 / §6 P1–P4）。
 * 旧基线 94d5f99 无 gateOf/projectGuard/verifiedOf 导出 → 红；接入后绿。
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as guard from "../server/switch-guard.ts";

const { verifiedOf, gateOf, projectGuard } = guard as unknown as {
  verifiedOf: (tx: unknown) => string[];
  gateOf: (view: unknown) => { blocked: boolean; allowAgentIds: string[] };
  projectGuard: (view: unknown) => {
    active: boolean; phase: string; gateBlocked: boolean; allowedAgentIds: string[];
    pendingResumeAgentIds: string[]; txId: string | null; quotaWaiting: boolean;
  };
};

type Phase = "draining" | "switching" | "reloading" | "resuming" | "recovery" | "canceled" | "ready";
function tx(phase: Phase, patch: Record<string, unknown> = {}) {
  return {
    id: "tx-1", phase, accountId: "acct-b", targetEmail: "b@example.test", priorEmail: "a@example.test",
    originPriorAccountId: "acct-a", originPriorEmail: "a@example.test", excludedAccountIds: [],
    ids: ["s1", "s2", "s3"],
    outcomes: {
      s1: { email: "b@example.test", verified: true },
      s2: { email: null, verified: false, skipped: true, reason: "workspace-missing" },
      s3: { email: "a@example.test", verified: false, reason: "reload-failed" },
    },
    ...patch,
  };
}
const display = { resuming: false, pendingResumeAgentIds: [] as string[], quotaWaiting: false, suppressIdlePendingResumes: false };

test("229-3/P1 verifiedOf：仅取 committed ids∩verified∧非 skipped，去重排序", () => {
  assert.equal(typeof verifiedOf, "function", "verifiedOf 必须导出");
  assert.deepEqual(verifiedOf(null), []);
  assert.deepEqual(verifiedOf(tx("reloading", { outcomes: {} })), []);
  assert.deepEqual(verifiedOf(tx("reloading")), ["s1"]);
  assert.deepEqual(verifiedOf(tx("recovery", {
    ids: ["z", "a", "z", "skipped", "ghost"],
    outcomes: {
      z: { email: null, verified: true }, a: { email: null, verified: true },
      skipped: { email: null, verified: true, skipped: true }, outside: { email: null, verified: true },
    },
  })), ["a", "z"]);
});

test("229-3/P1 gateOf 相位全表：draining/switching 无白名单；reloading 保留；recovery 需信任务目标且未排除；终态/无事务开闸", () => {
  assert.equal(typeof gateOf, "function", "gateOf 必须导出");
  assert.deepEqual(gateOf({ tx: null }), { blocked: false, allowAgentIds: [] });
  for (const phase of ["ready", "canceled"] as const) {
    assert.deepEqual(gateOf({ tx: tx(phase), startupCredential: "target" }), { blocked: false, allowAgentIds: [] });
  }
  for (const phase of ["draining", "switching"] as const) {
    assert.deepEqual(gateOf({ tx: tx(phase), startupCredential: "target" }), { blocked: true, allowAgentIds: [] });
  }
  for (const phase of ["reloading", "resuming"] as const) {
    for (const startupCredential of ["target", "other", "unknown", undefined] as const) {
      assert.deepEqual(gateOf({ tx: tx(phase), startupCredential }), { blocked: true, allowAgentIds: ["s1"] });
    }
  }
  assert.deepEqual(gateOf({ tx: tx("recovery"), startupCredential: "target" }), { blocked: true, allowAgentIds: ["s1"] });
  for (const startupCredential of ["other", "unknown", undefined] as const) {
    assert.deepEqual(gateOf({ tx: tx("recovery"), startupCredential }), { blocked: true, allowAgentIds: [] }, "启动凭据未知/不匹配绝不给 recovery 白名单");
  }
  assert.deepEqual(gateOf({ tx: tx("recovery", { excludedAccountIds: ["acct-b"] }), startupCredential: "target" }), { blocked: true, allowAgentIds: [] });
});

test("229-3/P1 projectGuard：null/ready/canceled 无续跑轮 inactive idle；resuming 仅切换输出相位；五活动相位 active", () => {
  assert.equal(typeof projectGuard, "function", "projectGuard 必须导出");
  assert.deepEqual(projectGuard({ tx: null, ...display }), {
    active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false,
  });
  for (const phase of [null, "ready", "canceled"] as const) {
    const value = phase === null ? null : tx(phase);
    const s = projectGuard({ tx: value, ...display });
    assert.equal(s.active, false, `${phase} 无 isResuming 必须 inactive`);
    assert.equal(s.phase, "idle");
    assert.equal(s.gateBlocked, false);
    const resuming = projectGuard({ tx: value, ...display, resuming: true });
    assert.equal(resuming.active, true);
    assert.equal(resuming.phase, "resuming");
    assert.equal(resuming.gateBlocked, false);
  }
  for (const phase of ["draining", "switching", "reloading", "resuming", "recovery"] as const) {
    const s = projectGuard({ tx: tx(phase), startupCredential: "target", ...display });
    assert.equal(s.active, true, phase);
    assert.equal(s.phase, phase);
    assert.equal(s.gateBlocked, true);
    assert.equal(s.txId, "tx-1");
    assert.deepEqual(s.allowedAgentIds, phase === "draining" || phase === "switching" ? [] : ["s1"]);
    assert.equal(s.quotaWaiting, false);
  }
});

test("229-3/P1/P4 pending/quotaWaiting/suppress：去重排序；仅非活动且非关闸时抑制；resuming 活动态透传", () => {
  const open = projectGuard({ tx: null, ...display, pendingResumeAgentIds: ["b", "a", "b"], quotaWaiting: true });
  assert.equal(open.active, false);
  assert.deepEqual(open.pendingResumeAgentIds, ["a", "b"]);
  assert.equal(open.quotaWaiting, true);
  assert.equal(projectGuard({ tx: null, ...display, pendingResumeAgentIds: [], quotaWaiting: true }).quotaWaiting, false);
  assert.equal(projectGuard({ tx: null, ...display, pendingResumeAgentIds: ["a"], quotaWaiting: false }).quotaWaiting, false);
  const suppressed = projectGuard({ tx: tx("ready", { outcomes: {} }), ...display, pendingResumeAgentIds: ["a"], quotaWaiting: true, suppressIdlePendingResumes: true });
  assert.equal(suppressed.active, false);
  assert.deepEqual(suppressed.pendingResumeAgentIds, []);
  assert.equal(suppressed.quotaWaiting, false);
  for (const patch of [
    { tx: tx("draining") }, { tx: tx("switching") }, { tx: tx("reloading") }, { tx: tx("recovery") },
    { tx: null, resuming: true }, { tx: tx("ready"), resuming: true },
  ]) {
    const s = projectGuard({ ...display, ...patch, startupCredential: "target", pendingResumeAgentIds: ["s1", "s1"], quotaWaiting: true, suppressIdlePendingResumes: true });
    assert.equal(s.active, true, JSON.stringify(patch));
    assert.deepEqual(s.pendingResumeAgentIds, ["s1"], "真实活动态忽略 suppress");
    assert.equal(s.quotaWaiting, false);
  }
  // 纯函数：不修改 frozen 输入，返回独立副本。
  const outcomes = Object.freeze({ s1: Object.freeze({ email: null, verified: true }) });
  const frozenTx = Object.freeze({ id: "tx-frozen", phase: "reloading" as const, accountId: "acct-b", ids: Object.freeze(["s1"]) as unknown as string[], outcomes: outcomes as unknown as Record<string, { email: string | null; verified: boolean }> });
  const view = Object.freeze({ tx: frozenTx, startupCredential: "target" as const, ...display });
  const first = projectGuard(view);
  const second = projectGuard(view);
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  first.allowedAgentIds.push("mutated");
  first.pendingResumeAgentIds.push("mutated");
  assert.deepEqual(projectGuard(view).allowedAgentIds, ["s1"]);
  assert.deepEqual(projectGuard(view).pendingResumeAgentIds, []);
});
