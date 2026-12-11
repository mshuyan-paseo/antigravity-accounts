import assert from "node:assert/strict";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore, type BackendLike, type ElectionSampleSummary } from "../server/quota-store.ts";

/**
 * fix-r4 / F2 评审返工回归（接替会话）。覆盖评审 B1（C2 同类：发起者剩余预算决定共享读每次尝试超时）、
 * S1（C3/C4：成功与移除同批次到达仍写入已移除账号 / refreshAll 把已移除账号写回 scheduledBackoff）、
 * S3（测试替身必须严格执行 timeoutMs）。
 *
 * B1 用「严格执行 timeoutMs 的 backend 替身」（贴合 managed-backend.#send：到点以 BackendError("TIMEOUT")
 * 拒绝）+ 宽裕时间余量确定性复现：上游应答落在「发起者剩余预算 < 应答时间 < 加入者预算」区间。
 * S1 用可手动 resolve 的 deferred + syncAccounts 移除，确定性枚举两种 resolve 顺序，不用 sleep 赌时序。
 */

const now0 = Date.UTC(2026, 11, 11, 4, 0, 0);

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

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

const accounts = (ids: string[]): BackendAccount[] =>
  ids.map((id) => ({ id, email: `${id}@example.test`, name: null, disabled: false, quota: null }));

const flush = () => Promise.resolve();

/**
 * S3：严格执行 timeoutMs 的 backend 替身。镜像 managed-backend.#send 的真实契约：
 * 每次 fetchQuota 起一个 timeoutMs 定时器，到点以 BackendError("TIMEOUT", { temporary: true }) 拒绝；
 * 上游在 respondAfterMs 后应答（真实成功）；signal abort 亦以 TIMEOUT 拒绝。绝不忽略 timeoutMs。
 */
function strictTimeoutBackend(opts: {
  ids: string[];
  respondAfterMs: number;
  onCall?: (id: string, timeoutMs: number | undefined, attempt: number) => void;
}): { backend: BackendLike; calls: Array<{ id: string; timeoutMs?: number }> } {
  const calls: Array<{ id: string; timeoutMs?: number }> = [];
  const perId = new Map<string, number>();
  const backend: BackendLike = {
    async listAccounts() { return accounts(opts.ids); },
    fetchQuota(id, timeoutMs, signal) {
      const attempt = (perId.get(id) ?? 0) + 1;
      perId.set(id, attempt);
      calls.push({ id, timeoutMs });
      opts.onCall?.(id, timeoutMs, attempt);
      return new Promise<BackendQuota>((resolve, reject) => {
        let settled = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let upstreamTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (upstreamTimer) clearTimeout(upstreamTimer);
          signal?.removeEventListener("abort", onAbort);
          fn();
        };
        const onAbort = () => finish(() => reject(new BackendError("TIMEOUT", { temporary: true })));
        // 真实契约：到点硬超时（managed-backend.ts:812/825）。
        timeoutTimer = setTimeout(() => finish(() => reject(new BackendError("TIMEOUT", { temporary: true }))), timeoutMs ?? 30_000);
        upstreamTimer = setTimeout(() => finish(() => resolve(quota(now0))), opts.respondAfterMs);
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
  return { backend, calls };
}

/**
 * S3 替身自检：上游应答晚于 timeoutMs 时，替身必须到点以 BackendError("TIMEOUT") 拒绝（不忽略 timeoutMs）。
 * 这是 B1 回归得以成立的前提（旧替身一律返回可控 promise、忽略 timeoutMs，导致 B1 无任何覆盖）。
 */
test("S3: the backend double strictly enforces timeoutMs and rejects with BackendError(TIMEOUT)", { timeout: 8_000 }, async () => {
  const { backend } = strictTimeoutBackend({ ids: ["a"], respondAfterMs: 5_000 });
  const started = performance.now();
  await assert.rejects(
    backend.fetchQuota("a", 200, undefined),
    (e: unknown) => e instanceof BackendError && e.code === "TIMEOUT" && e.temporary === true,
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2_000, `the double must time out near 200ms, took ${Math.round(elapsed)}ms`);
});

/**
 * B1 正向：选举以小剩余预算发起共享读（owner），refreshAll 作为 joiner 加入；上游应答落在
 * 「选举剩余预算 < 应答时间 < refresh 预算」区间。修复前：每次尝试超时取自选举剩余预算 → 被截断 →
 * 合成/真实 TIMEOUT 被当成上游失败 → refresh 记 readFailure + scheduledBackoff（红）。
 * 修复后：每次尝试超时为 store 级固定值，选举只取消自己的等待，refresh 拿到真实成功（绿）。
 */
test("B1: election owner with a small remaining budget must not truncate the shared read for the refresh joiner", { timeout: 12_000 }, async () => {
  // 选举总预算 400ms（发起时剩余≈400ms）；上游 2000ms 应答；refresh 预算 40s。
  const { backend, calls } = strictTimeoutBackend({ ids: ["active", "a"], respondAfterMs: 2_000 });
  const store = new QuotaStore(backend, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  let summary: ElectionSampleSummary | undefined;
  const election = store.sampleCandidatesForElection("active", undefined, undefined, {
    totalBudgetMs: 400, onSummary: (s) => { summary = s; },
  });
  // 等选举真正发起底层读后再让 refresh 加入（joiner）。
  await new Promise<void>((r) => { const t = setInterval(() => { if (calls.length > 0) { clearInterval(t); r(); } }, 5); });
  const refresh = store.refreshAll("scheduled", "a");
  await flush();

  await election; // 选举预算到点，只取消自己的等待
  assert.equal(summary?.budgetExceeded, true);
  await refresh; // refresh 仍等待，应拿到真实上游成功

  assert.equal(store.refreshView()?.accounts?.[0]?.status, "updated", "refresh joiner gets the real upstream success");
  assert.equal(store.readFailure("a"), undefined, "B1: a truncated initiator budget must not record readFailure");
  assert.equal(store.scheduledBackoffUntil("a"), 0, "B1: a truncated initiator budget must not schedule backoff");
  assert.equal(store.getUnavailability("a"), undefined);
  // 每次尝试超时不得取自发起者剩余预算（旧代码会收到 ≈400ms）。
  assert.ok(calls.every((c) => (c.timeoutMs ?? 0) >= 27_000), `per-attempt timeout must be store-owned, got ${JSON.stringify(calls.map((c) => c.timeoutMs))}`);
});

/**
 * B1 反方向：refreshAll 在预算末段以小剩余预算发起（owner），选举作为 joiner 加入；上游应答落在
 * 「refresh 剩余预算 < 应答时间 < 选举预算」区间。修复前选举继承被截断的超时 → 误判失败（红）；
 * 修复后选举拿到真实成功、无 readFailure/backoff（绿）。
 */
test("B1: refresh owner with a small remaining budget must not truncate the shared read for the election joiner", { timeout: 12_000 }, async () => {
  const { backend, calls } = strictTimeoutBackend({ ids: ["active", "a"], respondAfterMs: 2_000 });
  const store = new QuotaStore(backend, { now: () => now0, sleep: async () => {}, refreshBudgetMs: 600 });
  await store.syncAccounts();

  const refresh = store.refreshAll("scheduled", "a"); // owner，剩余预算≈600ms
  await new Promise<void>((r) => { const t = setInterval(() => { if (calls.length > 0) { clearInterval(t); r(); } }, 5); });
  const election = store.sampleCandidatesForElection("active", undefined, undefined, { totalBudgetMs: 10_000 });
  await flush();

  await refresh; // refresh 预算到点，只取消自己的等待
  const samples = await election; // 选举仍等待，应拿到真实成功
  assert.equal(samples[0]?.source, "live", "election joiner gets the real upstream success");
  assert.equal(store.readFailure("a"), undefined, "B1 reverse: no readFailure from a truncated initiator budget");
  assert.equal(store.scheduledBackoffUntil("a"), 0);
  assert.ok(calls.every((c) => (c.timeoutMs ?? 0) >= 27_000), `per-attempt timeout must be store-owned, got ${JSON.stringify(calls.map((c) => c.timeoutMs))}`);
});

/**
 * S1-A（红）：真实成功与「账号列表同步移除该账号」在同一微任务批次到达，且成功续体在移除清理之后运行。
 * 修复前 settleSuccess 无 cancelled/suppressAccounting 守卫 → 向已移除账号写入 liveQuotas（红）。
 * 修复后：等待者仍拿到真实结果，但绝不向已移除账号写任何状态（绿）。
 */
test("S1: a success racing account removal in the same batch must not write state for the removed account (resolve first)", { timeout: 8_000 }, async () => {
  let present = ["a"];
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(present); },
    async fetchQuota() { fetchStarted.resolve(); return fetchGate.promise; },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const abort = new AbortController();
  const read = store.fetchAccountQuota("a", undefined, { signal: abort.signal });
  await fetchStarted.promise;

  // 同一批次：先 resolve 成功（排入成功续体），再同步移除账号（清理全部按账号表）。
  fetchGate.resolve(quota(now0));
  present = [];
  await store.syncAccounts(); // prune 移除 a；成功续体将在其后运行
  await flush();

  const result = await read; // 等待者拿到真实结果（竞赛由成功方赢得）
  assert.ok(result.groups.length > 0);
  assert.equal(store.getAccount("a"), undefined);
  assert.equal(store.getQuota("a"), undefined, "S1: removed account must not receive a late liveQuota write");
  assert.equal(store.readFailure("a"), undefined);
  assert.equal(store.scheduledBackoffUntil("a"), 0);
});

/**
 * S1-B（另一种 resolve 顺序）：移除同步先发起、成功后 resolve（同批次）。无论等待者最终拿到
 * 真实结果还是被取消，不变量都成立：已移除账号绝不残留任何状态、绝不产生未处理拒绝。
 * 修复前成功续体在移除清理之后写入 liveQuotas（红）；修复后抑制写入（绿）。
 */
test("S1: removal initiated before a same-batch success leaves no state for the removed account (remove first)", { timeout: 8_000 }, async () => {
  let present = ["a"];
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(present); },
    async fetchQuota() { fetchStarted.resolve(); return fetchGate.promise; },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const abort = new AbortController();
  const read = store.fetchAccountQuota("a", undefined, { signal: abort.signal });
  await fetchStarted.promise;

  present = [];
  const sync = store.syncAccounts(); // 先发起移除（中止在飞读、抑制记账）
  fetchGate.resolve(quota(now0));    // 同批次后到的真实成功
  await sync;
  await flush();

  // 等待者可能拿到真实结果或被取消；两种结算都不允许向已移除账号写状态。
  await read.then(() => undefined, () => undefined);
  assert.equal(store.getAccount("a"), undefined);
  assert.equal(store.getQuota("a"), undefined, "S1: no liveQuota may survive removal in either resolve order");
  assert.equal(store.readFailure("a"), undefined);
  assert.equal(store.scheduledBackoffUntil("a"), 0);
});

/**
 * S1（红）：账号在 scheduled refresh 在飞期间被移除，refresh 的失败收尾不得把该已移除账号
 * 重新写回 #scheduledBackoff。修复前 :909 无账号存在性守卫 → 写回（红）；修复后守卫跳过（绿）。
 */
test("S1: refreshAll must not write a removed account back into scheduledBackoff", { timeout: 8_000 }, async () => {
  let present = ["a"];
  const failGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(present); },
    async fetchQuota() { fetchStarted.resolve(); return failGate.promise; },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const refresh = store.refreshAll("scheduled", "a");
  await fetchStarted.promise;
  present = [];
  await store.syncAccounts(); // 移除 a，中止其在飞读（抑制记账）
  failGate.reject(new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true })); // 迟到真实失败
  await refresh;

  assert.equal(store.getAccount("a"), undefined);
  assert.equal(store.scheduledBackoffUntil("a"), 0, "S1: a removed account must not be written back into scheduledBackoff");
});