/**
 * R240 D-A2 单元：冷空闲归位负向 keep 的新鲜缓存（15 分钟，复用既有 STANDBY_CACHE_MAX_AGE_MS）。
 * 纯状态守卫，不触网、不触凭据、不读写真实账号。R240 R1 起 generation 由缓存实例统一持有并由 clear() 递增，
 * 条目同时绑定 rosterFingerprint；新增/失效/在飞回填回归见 tests/r240-r1-cold-regressions.test.ts。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { STANDBY_CACHE_MAX_AGE_MS, type NormalizedAccountQuota, type StandbySample } from "../server/quota-store.ts";

const NOW = 1_900_000_000_000;
const TTL = STANDBY_CACHE_MAX_AGE_MS;
const ROSTER = "roster-a";
const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");

async function loadCacheModule(): Promise<any> {
  return import("../server/cold-reclaim-cache.ts");
}

function quote(observedAt: number, remaining = 0.05, resetAt: number | null = observedAt + 2 * 3_600_000): NormalizedAccountQuota {
  return {
    fetchedAt: observedAt, tier: "PRO", isPro: true, forbidden: false, restricted: false, modelNames: new Set(),
    groups: [{
      groupId: "gemini", name: "Gemini Models",
      w5h: { remaining, resetAt, observedAt },
      weekly: { remaining, resetAt: observedAt + 5 * 86_400_000, observedAt },
    }],
  };
}

function sample(accountId: string, observedAt = NOW, extra: Partial<StandbySample> = {}): StandbySample {
  return { accountId, email: `${accountId}@example.test`, source: "live", quota: quote(observedAt), ...extra };
}

function negative(overrides: Record<string, unknown> = {}) {
  return {
    action: "keep", pressure: "ok", confirmedZero: false, requiredGroups: ["gemini"],
    reasonCode: "cold-idle-reclaim-not-worthwhile",
    reasonText: "当前账号续航仍够用，冷缓存归位暂不值得切换。", audits: [], ...overrides,
  } as any;
}

test("R240 D-A2 unit: TTL 常量复用既有 15 分钟 freshness 边界（不新增配置项）", async () => {
  const mod = await loadCacheModule();
  assert.equal(TTL, 15 * 60_000);
  assert.equal(mod.COLD_RECLAIM_NEGATIVE_CACHE_TTL_MS, STANDBY_CACHE_MAX_AGE_MS);
  assert.equal(typeof mod.ColdReclaimNegativeCache, "function");
  assert.equal(typeof mod.isColdReclaimNegativeKeep, "function");
});

test("R240 D-A2 unit: 仅负向 keep（cold-idle-reclaim-not-worthwhile）可缓存；正向 switch/wait/其他 keep 不缓存并清除旧负缓存", async () => {
  const mod = await loadCacheModule();
  assert.equal(mod.isColdReclaimNegativeKeep(negative()), true);
  assert.equal(mod.isColdReclaimNegativeKeep(negative({ reasonCode: "current-is-healthy" })), false);
  assert.equal(mod.isColdReclaimNegativeKeep(negative({ reasonCode: "cold-idle-reclaim" })), false);
  assert.equal(mod.isColdReclaimNegativeKeep(negative({ action: "switch", switchMode: "cold-idle-reclaim", reasonCode: "cold-idle-reclaim", targetAccountId: "b1" })), false);
  assert.equal(mod.isColdReclaimNegativeKeep({ action: "wait", reasonCode: "no-eligible-account" }), false);

  const cache = new mod.ColdReclaimNegativeCache();
  const samples = [sample("b1"), sample("b2")];
  const generation = cache.generation;
  cache.record({ decision: negative(), samples, accountId: "cur", rosterFingerprint: ROSTER, generation, requiredGroups: ["gemini"], now: NOW });
  assert.ok(cache.reuse({ now: NOW + 1000, accountId: "cur", rosterFingerprint: ROSTER, generation, decision: negative() }), "negative keep is cached");
  // A positive/hard decision must never be served from the negative cache.
  assert.equal(cache.reuse({ now: NOW + 1000, accountId: "cur", rosterFingerprint: ROSTER, generation, decision: negative({ action: "switch", reasonCode: "higher-score", switchMode: "cold-idle-reclaim" }) }), null);
  cache.record({ decision: negative({ action: "switch", switchMode: "cold-idle-reclaim", reasonCode: "cold-idle-reclaim" }), samples, accountId: "cur", rosterFingerprint: ROSTER, generation, requiredGroups: ["gemini"], now: NOW });
  assert.equal(cache.reuse({ now: NOW + 1000, accountId: "cur", rosterFingerprint: ROSTER, generation: cache.generation, decision: negative() }), null, "recording a non-negative verdict clears any prior negative entry");
  assert.ok(cache.generation > generation, "non-negative completion also advances invalidation generation");
});

test("R240 D-A2 unit: 负向结果在 [recordedAt, recordedAt+15min] 内复用；早于记录时刻（时钟回拨）或超过 15min 一律失效实测", async () => {
  const mod = await loadCacheModule();
  const cache = new mod.ColdReclaimNegativeCache();
  const recorded = negative({ audits: [{ accountId: "b1" }] });
  const generation = cache.generation;
  cache.record({ decision: recorded, samples: [sample("b1", NOW), sample("b2", NOW)], accountId: "cur", rosterFingerprint: ROSTER, generation, requiredGroups: ["gemini"], now: NOW });
  const at = (now: number) => cache.reuse({ now, accountId: "cur", rosterFingerprint: ROSTER, generation, decision: negative() });
  assert.ok(at(NOW), "recorded instant is reusable");
  assert.ok(at(NOW + 300_000), ">=300s probe cooldown still inside freshness -> reuse");
  assert.ok(at(NOW + 899_999), "just inside 15min boundary -> reuse");
  assert.ok(at(NOW + TTL), "existing freshness boundary is inclusive at exactly 15min");
  assert.equal(at(NOW + TTL + 1), null, "past 15min must force a live probe");
  assert.equal(at(NOW - 1), null, "clock rollback fails closed to live probe");
  cache.clear();
  assert.ok(cache.generation > generation, "clear advances generation");
  assert.equal(at(NOW + 1000), null, "explicit clear invalidates immediately");
});

test("R240 D-A2 unit: 当前账号变化或冷归位代际变化（真实回合结束/手动切号/toggle）立即失效", async () => {
  const mod = await loadCacheModule();
  const cache = new mod.ColdReclaimNegativeCache();
  const generation = cache.generation;
  cache.record({ decision: negative(), samples: [sample("b1", NOW)], accountId: "cur-a", rosterFingerprint: ROSTER, generation, requiredGroups: ["gemini"], now: NOW });
  assert.ok(cache.reuse({ now: NOW + 1000, accountId: "cur-a", rosterFingerprint: ROSTER, generation, decision: negative() }));
  assert.equal(cache.reuse({ now: NOW + 1000, accountId: "cur-b", rosterFingerprint: ROSTER, generation, decision: negative() }), null, "another active account must never reuse this negative verdict");
  assert.equal(cache.reuse({ now: NOW + 1000, accountId: "cur-a", rosterFingerprint: ROSTER, generation: generation + 1, decision: negative() }), null, "generation change (clear/refresh/turn end/manual switch/toggle) invalidates");
  assert.equal(cache.reuse({ now: NOW + 1000, accountId: "cur-a", rosterFingerprint: "roster-b", generation, decision: negative() }), null, "roster fingerprint change invalidates");
  assert.equal(cache.reuse({ now: NOW + 1000, accountId: "cur-a", rosterFingerprint: ROSTER, generation, decision: negative({ action: "keep", reasonCode: "current-is-healthy" }) }), null, "non-negative recomputation is not suppressed");
});

test("R240 D-A2 unit: 对应读数的新鲜窗口早于 verdict 时间到期时按读数 observedAt/resetAt 收紧；缺失或跳过的候选不缓存", async () => {
  const mod = await loadCacheModule();
  const cache = new mod.ColdReclaimNegativeCache();
  const recordAtCurrent = (samples: StandbySample[]) => cache.record({
    decision: negative(), samples, accountId: "cur", rosterFingerprint: ROSTER, generation: cache.generation, requiredGroups: ["gemini"], now: NOW,
  });
  const reuseAt = (now: number) => cache.reuse({ now, accountId: "cur", rosterFingerprint: ROSTER, generation: cache.generation, decision: negative() });
  // b2's observation is already 60s old: freshness ends at NOW+TTL-60s (inclusive, same as isWindowUsable), not NOW+TTL.
  recordAtCurrent([sample("b1", NOW), sample("b2", NOW - 60_000)]);
  assert.ok(reuseAt(NOW + TTL - 60_001));
  assert.ok(reuseAt(NOW + TTL - 60_000), "exactly at the oldest supporting reading's 15min boundary is still fresh (isWindowUsable semantics)");
  assert.equal(reuseAt(NOW + TTL - 59_999), null, "beyond that reading freshness it must live-probe");

  // A reading reset boundary before 15min also ends candidate freshness.
  const resetsSoon = sample("b1", NOW);
  resetsSoon.quota!.groups[0]!.w5h!.resetAt = NOW + 120_000;
  recordAtCurrent([resetsSoon]);
  assert.ok(reuseAt(NOW + 119_999));
  assert.equal(reuseAt(NOW + 120_000), null, "after the 5h reset boundary the cached reading is stale and must be re-probed");

  // Skipped / unavailable / no-quota candidates mean the negative verdict is not backed by a fresh complete cache.
  recordAtCurrent([sample("b1", NOW), { accountId: "b2", email: "b2@example.test", source: "skipped", skipReason: "read-failed" }]);
  assert.equal(reuseAt(NOW + 1000), null);
  recordAtCurrent([]);
  assert.equal(reuseAt(NOW + 1000), null);
});

test("R240 D-A2 wiring: evaluateAutoSwitch 在 live 探测前复用新鲜负向 keep，并在 live 负向后记录；硬切/软切路径不受影响", () => {
  const start = source.indexOf("async function evaluateAutoSwitch(");
  const end = source.indexOf("void initialized.then", start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.match(source, /import \{ ColdReclaimNegativeCache, coldReclaimRosterFingerprint, hasUnsampledStandbyCandidate \} from "\.\/server\/cold-reclaim-cache\.ts";/);
  assert.match(source, /const coldReclaimNegativeCache = new ColdReclaimNegativeCache\(\);/, "one instance-level negative cache");
  const coldStart = body.indexOf("if (preCheck.pressure === \"ok\")");
  const lowStart = body.indexOf("if (preCheck.pressure === \"low\")");
  const exhaustedStart = body.indexOf("const fastExhaustedDecision");
  assert.ok(coldStart >= 0 && lowStart > coldStart && exhaustedStart > lowStart);
  const coldBranch = body.slice(coldStart, lowStart);
  const cachedCall = coldBranch.indexOf("const cachedCold = electAccount({");
  const reuseCall = coldBranch.indexOf("coldReclaimNegativeCache.reuse({");
  const probeGate = coldBranch.indexOf("if (now - lastColdProbeAt >= COLD_PROBE_COOLDOWN_MS)");
  const liveSample = coldBranch.indexOf("await quotaStore.sampleCandidatesForElection(currentAccountId", probeGate);
  const recordCall = coldBranch.indexOf("coldReclaimNegativeCache.record({");
  assert.ok(cachedCall >= 0 && reuseCall > cachedCall, "negative cache reuse is evaluated from cachedCold before any live probe");
  assert.ok(probeGate > reuseCall && liveSample > probeGate, "fresh negative reuse returns before the full live probe gate");
  assert.ok(recordCall > liveSample, "only a completed live cold evaluation may record a fresh negative verdict");
  assert.match(coldBranch.slice(liveSample, probeGate + 3000), /coldReclaimNegativeCache\.record\(\{[\s\S]*?decision:\s*liveCold,[\s\S]*?samples:\s*sampled,[\s\S]*?accountId:\s*currentAccountId,[\s\S]*?rosterFingerprint,[\s\S]*?generation:\s*coldCacheGeneration,[\s\S]*?requiredGroups:\s*liveCold\.requiredGroups,[\s\S]*?now:\s*probeNow/, "record captures verdict, supporting samples, current account, captured roster fingerprint, cache generation and requiredGroups");
  // Hard / idle-soft paths (low / exhausted) never consult or suppress on the negative cache.
  const afterCold = body.slice(lowStart);
  assert.doesNotMatch(afterCold, /coldReclaimNegativeCache\.reuse/, "low/exhausted decision exits must keep their own live/cached semantics untouched");
  // Manual refresh/recheck explicitly invalidates before refreshing; clearing happens regardless of refresh result.
  const refreshStart = source.indexOf('if (input.action === "refresh" || input.action === "recheck")');
  const refreshEnd = source.indexOf('if (input.action === "set-auto-switch")', refreshStart);
  assert.ok(refreshStart >= 0 && refreshEnd > refreshStart);
  const refreshBranch = source.slice(refreshStart, refreshEnd);
  assert.match(refreshBranch, /coldReclaimNegativeCache\.clear\(\);/, "manual refresh/recheck always forces a fresh cold probe");
  // clearDecision (account change, completed switch, manual switch, disabling toggles) invalidates.
  const clearStart = source.indexOf("const clearDecision =");
  const clearEnd = source.indexOf("};", clearStart);
  assert.ok(clearStart >= 0 && clearEnd > clearStart);
  assert.match(source.slice(clearStart, clearEnd), /coldReclaimNegativeCache\.clear\(\);/, "account change/switch completion clears the negative cache");
  // pressure !== "ok" (low/exhausted) clears so a later cold evaluation starts live once pressure is ok again.
  // Hard exhausted/429/invalid bypasses the cold branch entirely (preCheck.pressure !== "ok"); raw upstream HTTP 429
  // is a quota read failure/backoff, not a pressure value nor something this cache reads or clears.
  const preCheckIdx = body.indexOf("const preCheck = electAccount({");
  const cachedIdx = body.indexOf("const cached = cachedStandbySamples(currentAccountId);", preCheckIdx);
  assert.ok(preCheckIdx >= 0 && cachedIdx > preCheckIdx);
  assert.match(body.slice(preCheckIdx, cachedIdx), /if \(preCheck\.pressure !== "ok"\)[\s\S]{0,200}coldReclaimNegativeCache\.clear\(\);/, "low or exhausted pressure clears the cold negative cache");
  assert.match(body.slice(preCheckIdx, cachedIdx), /if \(!coldIdleReclaimEligible\)[\s\S]{0,200}coldReclaimNegativeCache\.clear\(\);/, "leaving cold-idle eligibility clears the negative cache");
});
