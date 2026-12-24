import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as realSleep } from "node:timers/promises";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore, type QuotaReadEvent } from "../server/quota-store.ts";

/**
 * 派单 120-B（AG-05，cage 慢失败与选主专项）：
 * 1. refreshAll("scheduled") 被 #bumpScheduledBackoff 推入退避的账号不再入 retryQueue（消除 1.5s 空等与冗余 BACKOFF 跳过）。
 * 2. 同波次 ≥3 个不同账号 500 时触发波次级快失败降重试，压缩启动 500 风暴（manual 与健康账号不受影响）。
 * 3. sampleCandidatesForElection 对处于近期 readFailures 退避窗且存在可用缓存的候选缩短等待上限。
 * 4. sampleCandidatesForElection 在健康第一梯队候选就绪后施加有界收尾宽限，避免单颗慢故障候选拖满 35s。
 */

const now0 = Date.UTC(2026, 11, 21, 12, 0, 0);

const healthyQuota = (observedAt: number, w5h = 0.8, weekly = 0.9): BackendQuota => ({
  lastUpdated: observedAt / 1000, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [
      { id: "b", window: "5h", remainingFraction: w5h, resetTime: new Date(observedAt + 3_600_000).toISOString(), observedAt },
      { id: "w", window: "weekly", remainingFraction: weekly, resetTime: new Date(observedAt + 86_400_000).toISOString(), observedAt },
    ],
  }],
});

const accounts = (ids: string[]): BackendAccount[] =>
  ids.map((id) => ({ id, email: `${id}@example.test`, name: null, disabled: false, quota: null }));

test("AG-05-1: refreshAll(scheduled) 已推入退避的账号不再入 retryQueue，消除 1.5s 空等与冗余 BACKOFF 跳过", async () => {
  const sleepDelays: number[] = [];
  const events: QuotaReadEvent[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota() { throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true }); },
  }, {
    now: () => now0,
    sleep: async (ms) => { sleepDelays.push(ms); },
    onRead: (event) => events.push(event),
  });
  await store.syncAccounts();
  await store.refreshAll("scheduled");
  assert.ok(store.scheduledBackoffUntil("a") > now0, "应已推入退避");
  assert.ok(!sleepDelays.includes(1_500) || events.filter((e) => e.pass === "recovery").length === 0, "不得进入 recovery pass 空等");
  assert.equal(events.filter((e) => e.pass === "recovery" && e.reason === "BACKOFF").length, 0, "不得产生冗余 recovery BACKOFF 跳过");
});

test("AG-05-2: refreshAll(scheduled) ≥3 不同账号 500 触发波次级快失败降重试（≤8 次），manual 不受影响且健康账号正常更新", { timeout: 8_000 }, async () => {
  const ids = ["a1", "a2", "a3", "a4", "a5", "a6"];
  let calls = 0;
  const store = new QuotaStore({
    async listAccounts() { return accounts(ids); },
    async fetchQuota(_id, _timeoutMs, signal) {
      calls += 1;
      await realSleep(10);
      if (signal?.aborted) throw new BackendError("TIMEOUT", { temporary: true });
      throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
    },
  }, { now: () => now0, sleep: () => realSleep(20) });
  await store.syncAccounts();
  await store.refreshAll("scheduled");
  assert.ok(calls <= 8, `6 账号全 500 波次快失败后总尝试应 ≤8，实际 ${calls}`);
  for (const id of ids) {
    assert.ok(store.scheduledBackoffUntil(id) > now0, `${id} 必须落 scheduledBackoff`);
    assert.ok(store.readFailure(id), `${id} 必须记 readFailure`);
  }

  // manual 刷新不受波次快失败影响（仍走初始轮 + 恢复轮）。AG-03：500 不再在单次读内重试，
  // 3 个账号 ×（初始 fail-fast 1 次 + 恢复轮 1 次）= 6 次；scheduled 波次因已入退避为 6 次且不空等。
  let manualCalls = 0;
  const manualStore = new QuotaStore({
    async listAccounts() { return accounts(["m1", "m2", "m3"]); },
    async fetchQuota() {
      manualCalls += 1;
      throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
    },
  }, { now: () => now0, sleep: async () => {} });
  await manualStore.syncAccounts();
  await manualStore.refreshAll("manual");
  assert.equal(manualCalls, 6, "manual 刷新不走 scheduled 波次快失败/退避，每账号初始+恢复各一次 fail-fast 读取");

  // 混杂波次：3 账号 500 触发快失败，但健康账号仍成功更新。
  const mixedStore = new QuotaStore({
    async listAccounts() { return accounts(["f1", "f2", "f3", "ok"]); },
    async fetchQuota(id) {
      if (id === "ok") return healthyQuota(now0);
      throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
    },
  }, { now: () => now0, sleep: () => realSleep(20) });
  await mixedStore.syncAccounts();
  await mixedStore.refreshAll("scheduled");
  assert.equal(mixedStore.refreshView()?.accounts?.find((r) => r.accountId === "ok")?.status, "updated");
});

test("AG-05-3: sampleCandidatesForElection 对处于 readFailures 退避窗且有可用缓存的慢候选缩短等待上限并回退缓存", { timeout: 6_000 }, async () => {
  let slowMode = false;
  let useSeed = true;
  const seedList = accounts(["active", "good", "flaky"]).map((a) =>
    a.id === "flaky" ? { ...a, quota: healthyQuota(now0, 0.7, 0.8) } : a,
  );
  const store2 = new QuotaStore({
    async listAccounts() { return useSeed ? seedList : accounts(["active", "good", "flaky"]); },
    async fetchQuota(id, _timeoutMs, signal) {
      if (id === "flaky" && !slowMode) throw new BackendError("INVALID_RESPONSE", { temporary: true, failureKind: "EMPTY_QUOTA" });
      if (id === "flaky" && slowMode) {
        return new Promise<BackendQuota>((resolve, reject) => {
          const timer = setTimeout(() => resolve(healthyQuota(now0)), 2_000);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new BackendError("TIMEOUT", { temporary: true }));
          }, { once: true });
        });
      }
      await realSleep(30);
      return healthyQuota(now0);
    },
  }, { now: () => now0, sleep: async () => {} });
  await store2.syncAccounts();
  useSeed = false;
  await assert.rejects(() => store2.fetchAccountQuota("flaky"));
  assert.ok(store2.readFailure("flaky")!.nextRetryAt > now0, "flaky 应处于 readFailures 退避窗");
  slowMode = true;

  const started = performance.now();
  const samples = await store2.sampleCandidatesForElection("active", undefined, undefined, {
    totalBudgetMs: 1_500,
    backoffCandidateWaitMs: 120,
    tailGraceMs: 1_500,
  } as Parameters<typeof store2.sampleCandidatesForElection>[3]);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 600, `退避窗带缓存慢候选应缩短等待并快速回退缓存，实际 ${Math.round(elapsed)}ms`);
  const byId = new Map(samples.map((s) => [s.accountId, s]));
  assert.equal(byId.get("good")?.source, "live");
  assert.equal(byId.get("flaky")?.source, "cache");
  assert.equal(store2.getUnavailability("flaky"), undefined);
});

test("AG-05-4: sampleCandidatesForElection 健康第一梯队候选就绪后施加有界收尾宽限，不拖满总预算", { timeout: 6_000 }, async () => {
  let summaryBudgetExceeded: boolean | undefined;
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "h1", "h2", "h3", "h4", "slow"]); },
    async fetchQuota(id, _timeoutMs, signal) {
      if (id === "slow") {
        return new Promise<BackendQuota>((resolve, reject) => {
          const timer = setTimeout(() => resolve(healthyQuota(now0)), 2_000);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new BackendError("TIMEOUT", { temporary: true }));
          }, { once: true });
        });
      }
      await realSleep(30);
      return healthyQuota(now0, 0.8, 0.9);
    },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const started = performance.now();
  const samples = await store.sampleCandidatesForElection("active", undefined, undefined, {
    totalBudgetMs: 1_500,
    tailGraceMs: 150,
    onSummary: (s) => { summaryBudgetExceeded = s.budgetExceeded; },
  } as Parameters<typeof store.sampleCandidatesForElection>[3]);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_350, `健康主力就绪后收尾宽限应提前结束（<1350ms），实际 ${Math.round(elapsed)}ms`);
  assert.equal(summaryBudgetExceeded, false, "收尾宽限触发不应误标为总预算耗尽");
  const byId = new Map(samples.map((s) => [s.accountId, s]));
  for (const id of ["h1", "h2", "h3", "h4"]) assert.equal(byId.get(id)?.source, "live");
  assert.equal(byId.get("slow")?.source, "skipped");
  assert.equal(store.getUnavailability("slow"), undefined);
});
