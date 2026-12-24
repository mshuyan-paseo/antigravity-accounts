import assert from "node:assert/strict";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore } from "../server/quota-store.ts";

/**
 * fix-r4 / F2 二轮返工回归（R1 阻断 + R2 建议修）。
 * R1：挂起型超时（真实尝试超时发生在刷新预算截断之前）必须仍排定时刷新退避；纯内部取消（截断前无真实
 * 上游失败）绝不排退避（I5）；共享等待者交错下刷新截断排退避后另一等待者成功须清除退避；dispose 不排退避。
 * R2：读期间移除账号且读以临时失败结束 → 恢复通道不再重读、无任何按账号状态残留。
 * 全部用可手动 resolve/reject 的 deferred + 注入 sleep 确定性构造，不用 sleep 赌时序。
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
 * R1①：慢上游——第 1 次尝试得到真实的白名单瞬时传输失败（reset），刷新预算（生产 40s）在单次
 * 有界带抖动重试退避期间截断。AG-03 起 TIMEOUT/5xx 等不再读内重试（见 ag-207c-quota-retry），
 * 此处以「attempt1 真实 ECONNRESET + attempt2 挂起 + 注入退避门 + 50ms 刷新预算（禁用可行预算门槛
 * 仅用于该压缩夹具）」确定性缩放同一“截断前已真实失败”时序。
 * 不变量：截断前已观测真实失败 → 排 60s 退避；下一轮定时刷新跳过、不发请求。
 * 旧代码（c985a78）：signal.aborted 即跳过退避 → 退避为 0（红）。
 */
test("R1: a real whitelisted attempt-1 transport failure before budget truncation still paces scheduled backoff", { timeout: 8_000 }, async () => {
  const calls = new Map<string, number>();
  const backoffEntered = deferred<void>();
  const retryGate = deferred<void>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota(id) {
      const nth = (calls.get(id) ?? 0) + 1;
      calls.set(id, nth);
      if (nth === 1) throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" }); // 真实瞬时传输失败已发生
      return new Promise<BackendQuota>(() => {}); // attempt2 挂起，预算在退避期间截断
    },
  }, { now: () => now0, sleep: () => { backoffEntered.resolve(); return retryGate.promise; }, refreshBudgetMs: 50, scheduledMinAttemptBudgetMs: 0 });
  await store.syncAccounts();

  const refresh = store.refreshAll("scheduled", "a");
  await backoffEntered.promise; // attempt1 真实失败已观测，进入重试退避
  await refresh; // 刷新预算截断自身等待

  assert.equal(store.readFailure("a")?.kind, "temporary-network", "真实瞬时传输失败记一次 readFailure");
  assert.equal(store.scheduledBackoffUntil("a"), now0 + 60_000, "R1: 截断前的真实失败必须排 60s 退避");
  const before = calls.get("a");
  await store.refreshAll("scheduled", "a"); // 下一轮在退避窗口内
  assert.equal(calls.get("a"), before, "下一轮定时刷新必须跳过、不发请求");
});

/**
 * R1②（保全守卫，I5）：短预算早取消，截断前无任何真实上游失败 → 绝不排退避、不记 readFailure。
 */
test("R1: budget truncation with NO real upstream failure never paces backoff (I5)", { timeout: 8_000 }, async () => {
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota() { return new Promise<BackendQuota>(() => {}); }, // 永不应答，无真实失败
  }, { now: () => now0, sleep: async () => {}, refreshBudgetMs: 30, scheduledMinAttemptBudgetMs: 0 });
  await store.syncAccounts();
  await store.refreshAll("scheduled");
  assert.equal(store.scheduledBackoffUntil("a"), 0, "I5: 纯内部取消不排退避");
  assert.equal(store.readFailure("a"), undefined);
});

/**
 * R1③：共享等待者交错——刷新（owner）小预算截断并因真实失败排退避；选举（joiner）随后第 2 次尝试成功。
 * 不变量：截断后排退避（+60s）；另一等待者真实成功后退避被同步清除、拿到新额度。
 * 旧代码：截断不排退避（第一断言红）；且成功不清退避。
 */
test("R1: refresh truncation paces backoff, then another waiter's success clears it", { timeout: 8_000 }, async () => {
  const calls = new Map<string, number>();
  const backoffEntered = deferred<void>();
  const retryGate = deferred<void>();
  const attempt2Gate = deferred<BackendQuota>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a"]); },
    async fetchQuota(id) {
      const nth = (calls.get(id) ?? 0) + 1;
      calls.set(id, nth);
      if (nth === 1) throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" });
      return attempt2Gate.promise;
    },
  }, { now: () => now0, sleep: () => { backoffEntered.resolve(); return retryGate.promise; }, refreshBudgetMs: 50, scheduledMinAttemptBudgetMs: 0 });
  await store.syncAccounts();

  const refresh = store.refreshAll("scheduled", "a"); // owner
  await backoffEntered.promise;
  const election = store.sampleCandidatesForElection("active", undefined, undefined, { totalBudgetMs: 10_000 }); // joiner
  await flush();
  await refresh; // 预算截断刷新；截断前已观测真实失败 → 排退避

  assert.equal(store.scheduledBackoffUntil("a"), now0 + 60_000, "R1: 截断前真实失败须排退避");
  retryGate.resolve();
  attempt2Gate.resolve(quota(now0)); // 选举 joiner 的第 2 次尝试成功
  const samples = await election;
  assert.equal(samples[0]?.source, "live");
  assert.equal(store.scheduledBackoffUntil("a"), 0, "R1: 另一等待者真实成功须同步清除退避");
  assert.ok(store.getQuota("a"), "拿到新额度");
});

/**
 * R1④/R2：dispose() 中止进行中的定时刷新共享读 → 不排退避、不记 readFailure、不进恢复队列（无第 2 次读）。
 * 旧代码：catch 无 disposed 守卫 → signal 未中止时按合成 TIMEOUT 排退避并进恢复队列（红）。
 */
test("R1/R2: dispose aborting an in-flight scheduled refresh read paces no backoff and queues no recovery", { timeout: 8_000 }, async () => {
  const calls = new Map<string, number>();
  const fetchStarted = deferred<void>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota(id) { calls.set(id, (calls.get(id) ?? 0) + 1); fetchStarted.resolve(); return new Promise<BackendQuota>(() => {}); },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const refresh = store.refreshAll("scheduled", "a");
  await fetchStarted.promise;
  store.dispose();
  await refresh;

  assert.equal(store.scheduledBackoffUntil("a"), 0, "dispose 不排退避");
  assert.equal(store.readFailure("a"), undefined);
  assert.equal(calls.get("a"), 1, "dispose 后无恢复重读");
});

/**
 * R2：定时刷新读期间 syncAccounts 移除账号，读以临时失败结束 → 恢复通道不再发起第 2 次 backend 调用，
 * 且 getQuota / readFailure / scheduledBackoff / lastTransientFailureIds 均无残留。
 * 旧代码：catch 无账号存在性守卫 → 进恢复队列重读已移除账号并写 readFailure（红）。
 */
test("R2: removal during a scheduled refresh read leaves no residue and no recovery re-read", { timeout: 8_000 }, async () => {
  let present = ["a"];
  const calls = new Map<string, number>();
  const fetchStarted = deferred<void>();
  const failGate = deferred<BackendQuota>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(present); },
    async fetchQuota(id) { calls.set(id, (calls.get(id) ?? 0) + 1); fetchStarted.resolve(); return failGate.promise; },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const refresh = store.refreshAll("scheduled", "a");
  await fetchStarted.promise;
  present = [];
  await store.syncAccounts(); // 读期间移除 a（中止在飞读、抑制记账）
  failGate.reject(new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true })); // 迟到真实失败
  await refresh;

  assert.equal(calls.get("a"), 1, "R2: 恢复通道不得重读已移除账号");
  assert.equal(store.getAccount("a"), undefined);
  assert.equal(store.getQuota("a"), undefined, "R2: 无 liveQuotas 残留");
  assert.equal(store.readFailure("a"), undefined, "R2: 无 readFailure 残留");
  assert.equal(store.scheduledBackoffUntil("a"), 0, "R2: 无 scheduledBackoff 残留");
  assert.ok(!store.lastTransientFailureIds().includes("a"), "R2: 无 lastTransientFailureIds 残留");
});
