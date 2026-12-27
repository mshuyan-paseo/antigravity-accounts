/**
 * R198 终审 r1 必修-3 + 建议-1 红→绿：
 * - 防回切排除 origin-prior-account 不是失败排除，不得否决第三池残血兜底；
 * - 真非额度失败（缺原因/未知/非额度原因）仍 fail-closed 否决第三池；
 * - 只有本次候选中被退避排除的账号才否决第三池，已移除/非候选 ghost 退避项不得误禁；
 * - 删除账号同步删除 failureBackoff。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { electAccount } from "../server/election.ts";
import {
  DEFAULT_K_RESOLVER, RESIDUAL_MIN_R, hasNonQuotaFailureExclusion, scoreAndRankAccounts, scoreQuotaPhysics,
} from "../server/election-scoring.ts";
import type { NormalizedAccountQuota, StandbySample } from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeQuota(s: number, w: number, rWeekly = NOW + 48 * HOUR): NormalizedAccountQuota {
  return {
    fetchedAt: NOW,
    tier: "PRO",
    isPro: true,
    forbidden: false,
    restricted: false,
    modelNames: new Set(),
    groups: [{
      groupId: "gemini",
      name: "Gemini Models",
      w5h: { remaining: s, resetAt: NOW + 2 * HOUR, observedAt: NOW },
      weekly: { remaining: w, resetAt: rWeekly, observedAt: NOW },
    }],
  };
}

function sample(id: string, quota: NormalizedAccountQuota): StandbySample {
  return { accountId: id, email: `${id}@example.test`, source: "live", quota };
}

function ranking(overrides: Record<string, unknown> = {}) {
  const residual = makeQuota(0.05, 0.5);
  assert.ok(scoreQuotaPhysics(residual, ["gemini"], NOW, DEFAULT_K_RESOLVER).R >= RESIDUAL_MIN_R);
  assert.equal(scoreQuotaPhysics(residual, ["gemini"], NOW, DEFAULT_K_RESOLVER).score, 0);
  return scoreAndRankAccounts({
    now: NOW,
    mode: "hard",
    currentAccountId: "origin",
    currentQuota: makeQuota(0, 0.5),
    requiredGroups: ["gemini"],
    candidates: [sample("res", residual)],
    kResolver: DEFAULT_K_RESOLVER,
    hostId: "host-exclusions",
    ...overrides,
  });
}

test("R198-r1 必修-3: origin + 额度漂移排除（failed-b target-not-fresh）+ 合法残血号 res → 硬切兜底 res，不被缺原因的防回切排除误禁", () => {
  const result = ranking({
    excludedAccountIds: ["origin", "failed-b"],
    excludedAccountReasons: { "failed-b": "target-not-fresh" },
  });
  assert.equal(result.target?.accountId, "res", "anti-bounce origin exclusion must not count as a non-quota failure");
  assert.equal(result.reasonCode, "residual-fallback");
  assert.equal(result.target?.pool, "residual");
  const elect = electAccount({
    now: NOW, currentAccountId: "origin", currentQuota: makeQuota(0, 0.5), requiredModelIds: ["gemini-4-neon"],
    candidates: [sample("res", makeQuota(0.05, 0.5))],
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {},
    excludedAccountIds: ["origin", "failed-b"],
    excludedAccountReasons: { "failed-b": "target-not-fresh" },
    forceZeroSwitch: true,
  });
  assert.equal(elect.action, "switch");
  assert.equal(elect.targetAccountId, "res");
  assert.equal(elect.reasonCode, "residual-fallback");
});

test("R198-r1 必修-3: 显式 origin-prior-account 非失败原因不否决；原缺口原因/未知原因/真非额度失败仍 fail-closed 否决第三池", () => {
  // Explicit anti-bounce marker is a non-failure reason.
  const allowed = ranking({
    excludedAccountIds: ["origin", "failed-b"],
    excludedAccountReasons: { origin: "origin-prior-account", "failed-b": "target-not-fresh" },
  });
  assert.equal(allowed.target?.accountId, "res");
  // Missing reason for the origin id is the exact reported gap: without the explicit marker it is unknown -> veto.
  assert.equal(ranking({ excludedAccountIds: ["origin", "failed-b"], excludedAccountReasons: { "failed-b": "target-not-fresh" } }).target?.accountId, "res");
  // Genuine non-quota failure still vetoes residual fallback.
  for (const reason of ["login-mismatch", "target-auth-failed", "reload-failed", "runtime-not-ready", "unknown"]) {
    const blocked = ranking({
      excludedAccountIds: ["origin", "failed-b"],
      excludedAccountReasons: { origin: "origin-prior-account", "failed-b": reason },
    });
    assert.equal(blocked.target, undefined, `non-quota failure reason ${reason} must still veto third pool`);
    assert.equal(blocked.nonQuotaFailureExclusion, true);
  }
  // An excluded id without any recorded reason remains fail-closed (legacy v0.7.13 contract).
  assert.equal(ranking({ excludedAccountIds: ["origin", "mystery"], excludedAccountReasons: { origin: "origin-prior-account" } }).target, undefined);
  assert.equal(hasNonQuotaFailureExclusion({ now: NOW, excludedAccountIds: ["origin"], excludedAccountReasons: { origin: "origin-prior-account" } }), false);
  assert.equal(hasNonQuotaFailureExclusion({ now: NOW, excludedAccountIds: ["x"], excludedAccountReasons: { x: "target-not-fresh" } }), false);
  assert.equal(hasNonQuotaFailureExclusion({ now: NOW, excludedAccountIds: ["x"], excludedAccountReasons: { x: "login-mismatch" } }), true);
});

test("R198-r1 建议-1: 非候选 ghost 退避项不得否决第三池；只有本次候选中被退避排除的 id 才计入", () => {
  // Unique backoff entry is a removed/ghost account not present in this round's candidates: residual must still win.
  const ghostOnly = ranking({
    failureBackoff: { ghost: { streak: 2, until: NOW + 15 * MIN } },
  });
  assert.equal(ghostOnly.target?.accountId, "res", "ghost backoff outside candidates must not veto residual fallback");
  assert.equal(ghostOnly.nonQuotaFailureExclusion, false);

  // A backoff candidate that IS in this round's candidates and actively excluded is a real non-quota failure exclusion.
  const residual = makeQuota(0.05, 0.5);
  const healthyInBackoff = makeQuota(0.9, 0.9);
  const withCandidateBackoff = scoreAndRankAccounts({
    now: NOW, mode: "hard", currentAccountId: "origin", currentQuota: makeQuota(0, 0.5),
    requiredGroups: ["gemini"],
    candidates: [sample("res", residual), sample("bad", healthyInBackoff)],
    kResolver: DEFAULT_K_RESOLVER, hostId: "host-exclusions",
    failureBackoff: { bad: { streak: 1, until: NOW + 5 * MIN }, ghost: { streak: 3, until: NOW + 45 * MIN } },
  });
  assert.equal(withCandidateBackoff.audits.find((a) => a.accountId === "bad")?.reason, "runtime-failure-backoff");
  assert.equal(withCandidateBackoff.nonQuotaFailureExclusion, true, "active backoff on a present candidate counts; ghost still does not matter");
  assert.equal(withCandidateBackoff.target, undefined, "candidate excluded for runtime failure vetoes third-pool residual fallback");
  assert.equal(hasNonQuotaFailureExclusion({
    now: NOW,
    candidates: [{ accountId: "res" }, { accountId: "bad" }],
    failureBackoff: { bad: { until: NOW + 5 * MIN } },
  }), true);
  assert.equal(hasNonQuotaFailureExclusion({
    now: NOW,
    candidates: [{ accountId: "res" }],
    failureBackoff: { ghost: { until: NOW + 5 * MIN } },
  }), false);
});

test("R198-r1 建议-1: index.server.ts 删除账号分支同步删除 failureBackoff[accountId]", async () => {
  const source = await readFile(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  const start = source.indexOf('} else if (input.action === "remove")');
  assert.ok(start >= 0, "remove branch exists");
  const end = source.indexOf('} else if (input.action === "authorize")', start);
  assert.ok(end > start);
  const branch = source.slice(start, end);
  assert.match(branch, /failureBackoff/, "remove branch must clean failureBackoff for the removed account");
  assert.match(branch, /delete\s+draft\.failureBackoff\[target\.id\]/, "removed account id key is deleted from persisted backoff map");
});
