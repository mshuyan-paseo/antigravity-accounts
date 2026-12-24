import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as realSleep } from "node:timers/promises";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore } from "../server/quota-store.ts";

const now0 = Date.UTC(2026, 11, 11, 4, 0, 0);

const quota = (observedAt: number, w5h = 0.6, weekly = 0.8): BackendQuota => ({
  lastUpdated: observedAt / 1000, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [
      { id: "b", window: "5h", remainingFraction: w5h, resetTime: new Date(observedAt + 3_600_000).toISOString(), observedAt },
      { id: "w", window: "weekly", remainingFraction: weekly, resetTime: new Date(observedAt + 86_400_000).toISOString(), observedAt },
    ],
  }],
});

const accounts = (ids: string[], stored: BackendQuota | null = null): BackendAccount[] =>
  ids.map((id) => ({ id, email: `${id}@example.test`, name: null, disabled: false, quota: stored }));

/**
 * F4 条目 1 回归：选举采样必须有总时间预算。上游抖动（单读 400ms 远超 150ms 预算）时，
 * 采样应在预算尺度内结束；未完成候选按既有临时失败规则落 ≤15min 有效缓存或 skipped，
 * 绝不写入账号不可用锁。修复前：无预算参数，4 候选并发 2 需两轮 ≈650ms 且全部 live。
 */
test("election sampling ends within the total budget; unfinished candidates fall back to cache or skipped without locks", { timeout: 8_000 }, async () => {
  let slow = false;
  const calls = new Map<string, number>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a", "b", "c", "d"]); },
    async fetchQuota(id, _timeoutMs, signal) {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      if (!slow) return quota(now0);
      // Slow upstream: resolves far beyond the budget; a real abort cancels the pending read.
      return new Promise<BackendQuota>((resolve, reject) => {
        const timer = setTimeout(() => resolve(quota(now0)), 400);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new BackendError("TIMEOUT", { temporary: true }));
        }, { once: true });
      });
    },
  }, { now: () => now0 });
  await store.syncAccounts();
  // Seed a fresh valid cache for "a" (fast phase), then make every read slow.
  await store.fetchAccountQuota("a", 5_000, { retries: 0 });
  slow = true;
  calls.clear();

  const started = performance.now();
  const samples = await store.sampleCandidatesForElection("active", 25_000, undefined, { totalBudgetMs: 150 });
  const elapsed = performance.now() - started;

  assert.ok(elapsed < 500, `sampling must end near the 150ms budget, took ${Math.round(elapsed)}ms`);
  const byId = new Map(samples.map((s) => [s.accountId, s]));
  assert.equal(byId.get("a")?.source, "cache", "fresh cache must survive the budget cutoff");
  for (const id of ["b", "c", "d"]) {
    assert.equal(byId.get(id)?.source, "skipped", `${id} has no cache and must be skipped`);
    assert.equal(byId.get(id)?.skipReason, "budget-exceeded", `${id} skipReason must name the budget`);
  }
  for (const id of ["a", "b", "c", "d"]) {
    assert.equal(store.getUnavailability(id), undefined, "budget cutoff must never lock an account");
  }
  // Concurrency 5 (派单 100-C AG-1) with a 250ms stagger: the 150ms budget fires before the
  // second worker starts, so the queued accounts are never read at all.
  assert.equal(calls.get("c"), undefined, "queued accounts must not start after the budget fired");
  assert.equal(calls.get("d"), undefined, "queued accounts must not start after the budget fired");
  assert.ok((calls.get("a") ?? 0) <= 1 && (calls.get("b") ?? 0) <= 1, "no retry may start after the abort");
});

/**
 * fix-r4 review B1（取代旧「每尝试超时受剩余总预算约束」契约）：每次尝试超时归 store 所有，绝不取自
 * 选举的剩余预算；选举只用总预算约束「自己的等待」。预算到点 → 选举离开 → 作为最后等待者中止底层读，
 * 内部取消绝不记 readFailure / scheduledBackoff。旧契约（backend 收到 ≤150ms）正是 B1 阻断的同类缺陷：
 * 加入者会继承被截断的超时并误判为真实上游失败。
 */
test("per-attempt timeout is store-owned; the election's own wait is bounded by its total budget", { timeout: 8_000 }, async () => {
  const timeouts: number[] = [];
  const signals: AbortSignal[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a"]); },
    async fetchQuota(_id, timeoutMs, signal) {
      timeouts.push(timeoutMs ?? Infinity);
      if (signal) signals.push(signal);
      return new Promise<BackendQuota>((resolve, reject) => {
        const timer = setTimeout(() => resolve(quota(now0)), 400);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new BackendError("TIMEOUT", { temporary: true }));
        }, { once: true });
      });
    },
  }, { now: () => now0 });
  await store.syncAccounts();
  const started = performance.now();
  const samples = await store.sampleCandidatesForElection("active", undefined, undefined, { totalBudgetMs: 150 });
  const elapsed = performance.now() - started;
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0], 30_000, "per-attempt timeout is the store-owned constant, not the remaining budget");
  assert.ok(elapsed < 500, `the election's own wait must end near its 150ms budget, took ${Math.round(elapsed)}ms`);
  assert.equal(samples[0]?.source, "skipped");
  assert.equal(samples[0]?.skipReason, "budget-exceeded");
  assert.ok(signals[0]?.aborted, "the election leaving as the last waiter aborts the underlying read");
  assert.equal(store.readFailure("a"), undefined, "internal cancellation records no readFailure");
  assert.equal(store.scheduledBackoffUntil("a"), 0);
  assert.equal(store.getUnavailability("a"), undefined);
});

/**
 * F4 条目 1 回归：重试等待间隙被取消时不得再发起下一次尝试。
 * attempt 1 立即失败（500），外部 signal 在 1s 重试等待中 abort：
 * 修复前无 signal 接线，等满 1000ms 后 attempt 2 成功（calls=2、source=live）。
 */
test("abort during the retry backoff issues no further attempt", { timeout: 8_000 }, async () => {
  const calls = new Map<string, number>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a"]); },
    async fetchQuota(id) {
      const nth = (calls.get(id) ?? 0) + 1;
      calls.set(id, nth);
      // AG-03: a whitelisted transient transport reset enters the single bounded retry backoff.
      if (nth === 1) throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" });
      return quota(now0);
    },
  }, { now: () => now0 });
  await store.syncAccounts();

  const external = new AbortController();
  const started = performance.now();
  const sampling = store.sampleCandidatesForElection("active", 25_000, undefined, { signal: external.signal });
  await realSleep(30);
  external.abort();
  const samples = await sampling;
  const elapsed = performance.now() - started;

  assert.equal(calls.get("a"), 1, "the cancelled retry must not issue attempt 2");
  assert.ok(elapsed < 800, `cancelled sampling must settle promptly, took ${Math.round(elapsed)}ms`);
  assert.equal(samples[0]?.source, "skipped");
  assert.equal(samples[0]?.skipReason, "timeout");
  assert.equal(store.getUnavailability("a"), undefined);
  assert.equal(store.readFailure("a")?.streak, 1, "one read-failure record per failed call");
  assert.equal(store.readFailure("a")?.kind, "temporary-network");
});

/**
 * F4 条目 1 回归：外部 AbortSignal（插件卸载 dispose 的接线机制）必须立即中止在飞采样，
 * 且采样创建的预算定时器在结束后全部清理（无泄漏句柄）。
 * 修复前：signal 选项被忽略，backend 永不返回 → 采样挂死（本用例超时即红）。
 * 本用例临时包裹全局 setTimeout/clearTimeout 以核对定时器清理，放在文件最后避免影响其他用例。
 */
test("external abort cancels in-flight sampling immediately and clears every timer it created", { timeout: 6_000 }, async () => {
  const created = new Set<ReturnType<typeof setTimeout>>();
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const id = origSet(fn, ms);
    created.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) created.delete(id);
    return origClear(id);
  }) as typeof clearTimeout;
  try {
    const abortedSignals: AbortSignal[] = [];
    const store = new QuotaStore({
      async listAccounts() { return accounts(["active", "a", "b"]); },
      async fetchQuota(_id, _timeoutMs, signal) {
        if (signal) {
          abortedSignals.push(signal);
          signal.addEventListener("abort", () => {}, { once: true });
        }
        return new Promise<BackendQuota>(() => {}); // upstream never answers within this test
      },
    }, { now: () => now0 });
    await store.syncAccounts();

    const external = new AbortController();
    const started = performance.now();
    const sampling = store.sampleCandidatesForElection("active", 25_000, undefined, {
      totalBudgetMs: 30_000, // large budget: the external abort must win
      signal: external.signal,
    });
    await realSleep(30);
    external.abort();
    const samples = await sampling;
    const elapsed = performance.now() - started;

    assert.ok(elapsed < 1_000, `external abort must settle sampling promptly, took ${Math.round(elapsed)}ms`);
    assert.ok(abortedSignals.length >= 1 && abortedSignals.every((s) => s.aborted), "in-flight reads must see the abort");
    for (const s of samples) {
      assert.equal(s.source, "skipped");
      assert.equal(s.skipReason, "timeout", "external cancellation is a timeout, not a budget exceedance");
    }
    assert.equal(store.getUnavailability("a"), undefined);
    assert.equal(store.getUnavailability("b"), undefined);
    assert.equal(created.size, 0, "every timer created by sampling must be cleared in finally");
  } finally {
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClear;
  }
});

/**
 * 派单 100-C AG-1（audit-98-g2 高价值优化）：选举预取并发 2→5，慢时段单轮 ~20s→约 6–8s。
 * 本用例以 1000ms 单账号上游读放大波次差异：并发 5 + 250ms stagger 时 5 个候选的读取全部在
 * 0/250/500/750/1000ms 的 stagger 日程内启动（一波），总耗时 ≈ 1000+1000=2000ms；
 * 旧并发 2 需三波——第 5 个候选要等前两波读完（~2000ms）才启动，总耗时 ~3000ms → 本用例红。
 * 250ms stagger、35s 总预算、单飞共享读、缓存回退与取消语义全部保留（本文件其余用例锁定）。
 */
test("AG-1: election sampling starts all 5 candidates within one concurrency-5 wave", { timeout: 12_000 }, async () => {
  const starts: number[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a", "b", "c", "d", "e"]); },
    async fetchQuota() {
      starts.push(performance.now());
      await realSleep(1_000);
      return quota(now0);
    },
  }, { now: () => now0 });
  await store.syncAccounts();
  const started = performance.now();
  const samples = await store.sampleCandidatesForElection("active");
  const elapsed = performance.now() - started;
  assert.equal(samples.length, 5);
  assert.ok(samples.every((s) => s.source === "live"), "all five candidates must be sampled live in one wave");
  assert.equal(starts.length, 5);
  // 一波：全部读取在 stagger 日程内启动（4×250ms=1000ms + 250ms 抖动余量）；
  // 并发 2 时第 5 个候选须等前两波（~2000ms）→ 红。
  const offsets = starts.map((s) => s - started);
  assert.ok(Math.max(...offsets) <= 1_250, `all five reads must start within one stagger wave, offsets=${offsets.map((o) => Math.round(o)).join(",")}ms`);
  // 总耗时 ≈ stagger 1000ms + 单读 1000ms（+余量）；并发 2 三波 ≈ 3000ms → 红。
  assert.ok(elapsed < 2_600, `one wave must finish near 2000ms, took ${Math.round(elapsed)}ms`);
});
