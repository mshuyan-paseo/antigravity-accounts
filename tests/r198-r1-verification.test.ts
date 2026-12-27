/** R198 终审 r1 建议-4 红→绿：切前活体读取失败记入非额度故障退避回调；额度漂移（跌至 0 分）仍不记。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { electAccount } from "../server/election.ts";
import { verifyAndReselectSwitchTarget } from "../server/election-target-verify.ts";
import { DEFAULT_K_RESOLVER, scoreQuotaPhysics } from "../server/election-scoring.ts";
import type { NormalizedAccountQuota, StandbySample } from "../server/quota-store.ts";

const NOW = Date.UTC(2026, 11, 27, 8, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeQuota(s: number, w: number, tHours = 24): NormalizedAccountQuota {
  return {
    fetchedAt: NOW, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{ groupId: "gemini", name: "Gemini Models", w5h: { remaining: s, resetAt: NOW + 2 * HOUR, observedAt: NOW }, weekly: { remaining: w, resetAt: NOW + tHours * HOUR, observedAt: NOW } }],
  };
}
function sample(id: string, quota: NormalizedAccountQuota): StandbySample {
  return { accountId: id, email: `${id}@example.test`, source: "live", quota };
}

function setup() {
  const curZero = makeQuota(0, 0.5, 24);
  const strongA = makeQuota(0.95, 0.9, 10);
  const mediumB = makeQuota(0.8, 0.8, 24);
  const base = [sample("a", strongA), sample("b", mediumB)];
  const input = {
    now: NOW, currentAccountId: "cur", currentQuota: curZero,
    requiredModelIds: [], requiredGroupIds: ["gemini"], candidates: base,
    cooldown: { until: 0, departedAccountIds: [] }, lastUsedAt: {}, kResolver: DEFAULT_K_RESOLVER,
  };
  const initial = electAccount({ ...input, forceZeroSwitch: true });
  assert.equal(initial.targetAccountId, "a");
  return { base, input, initial, mediumB };
}

test("R198-r1 建议-4: 单目标活体读取失败（undefined/抛错）→ 回调按非额度故障记 target-verification-unavailable，同时仍可重排改选 B", async () => {
  const { base, input, initial, mediumB } = setup();
  const failures: Array<{ accountId: string; reasonCode: string }> = [];
  const resultUndefined: any = await verifyAndReselectSwitchTarget({
    decision: initial, electionInput: input, baseCandidates: base, now: () => NOW, maxAttempts: 4,
    fetchFresh: async (id: string) => (id === "a" ? undefined : mediumB),
    onVerificationFailure: (accountId: string, reasonCode: string) => { failures.push({ accountId, reasonCode }); },
  });
  assert.equal(resultUndefined.decision?.targetAccountId, "b");
  assert.deepEqual(failures, [{ accountId: "a", reasonCode: "target-verification-unavailable" }], "A read failure is a non-quota runtime fault and must be recorded for 5m→15m→45m backoff");

  const thrownFailures: Array<{ accountId: string; reasonCode: string }> = [];
  const resultThrow: any = await verifyAndReselectSwitchTarget({
    decision: initial, electionInput: input, baseCandidates: base, now: () => NOW, maxAttempts: 4,
    fetchFresh: async (id: string) => { if (id === "a") throw new Error("upstream timeout"); return mediumB; },
    onVerificationFailure: (accountId: string, reasonCode: string) => { thrownFailures.push({ accountId, reasonCode }); },
  });
  assert.equal(resultThrow.decision?.targetAccountId, "b");
  assert.deepEqual(thrownFailures, [{ accountId: "a", reasonCode: "target-verification-unavailable" }], "thrown read failure also records unavailable fault");

  // Async callback rejection must never break bounded re-selection.
  const resultAsync = await verifyAndReselectSwitchTarget({
    decision: initial, electionInput: input, baseCandidates: base, now: () => NOW, maxAttempts: 4,
    fetchFresh: async (id: string) => (id === "a" ? undefined : mediumB),
    onVerificationFailure: async () => { throw new Error("ledger busy"); },
  } as any);
  assert.equal(resultAsync.decision?.targetAccountId, "b");
});

test("R198-r1 建议-4: 额度漂移（新鲜读数跌至 Score=0 被 target-freshness-dropped 排除）不记非额度故障退避", async () => {
  const { base, input, initial, mediumB } = setup();
  const zeroA = makeQuota(0.05, 0.005, 48);
  assert.equal(scoreQuotaPhysics(zeroA, ["gemini"], NOW, DEFAULT_K_RESOLVER).score, 0);
  const failures: Array<{ accountId: string; reasonCode: string }> = [];
  const result: any = await verifyAndReselectSwitchTarget({
    decision: initial, electionInput: input, baseCandidates: base, now: () => NOW, maxAttempts: 4,
    fetchFresh: async (id: string) => (id === "a" ? zeroA : mediumB),
    onVerificationFailure: (accountId: string, reasonCode: string) => { failures.push({ accountId, reasonCode }); },
  });
  assert.equal(result.decision?.targetAccountId, "b");
  assert.equal(result.decision?.audits.find((a: any) => a.accountId === "a")?.reason, "target-freshness-dropped");
  assert.deepEqual(failures, [], "quota drift is target-not-fresh class, never recorded as runtime failure");
});

test("R198-r1 建议-4: index.server.ts 把 onVerificationFailure 接到 recordAccountFailure（额度漂移仍由 recordAccountFailure 自过滤）", async () => {
  const source = await readFile(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.match(source, /onVerificationFailure:\s*\(?(accountId|id)\s*,\s*reasonCode\)?\s*=>\s*recordAccountFailure\((accountId|id),\s*reasonCode\)/, "production wiring records verification read failures through recordAccountFailure");
  const verifyStart = source.indexOf("verifyAndReselectSwitchTarget({");
  const verifyEnd = source.indexOf("});", verifyStart);
  assert.ok(verifyStart >= 0 && verifyEnd > verifyStart);
  assert.ok(source.slice(verifyStart, verifyEnd).includes("onVerificationFailure"), "verification call passes failure callback");
});
