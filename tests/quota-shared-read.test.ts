import assert from "node:assert/strict";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore, type ElectionSampleSummary } from "../server/quota-store.ts";

/**
 * fix-r4 / F2 回归：按账号单飞共享读的取消归属重设计（C2）、attempt 事件扇出（P2）、
 * 移除账号统一收尾（C4）、迟到结果丢弃（C3）。全部用可手动 resolve/reject 的 deferred
 * 确定性枚举交错，不用 sleep 赌时序。断言写成不变量。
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

/** 让出微任务队列，确保同步注册/注销已生效（确定性，非计时赌博）。 */
const flush = () => Promise.resolve();

/**
 * C2/P1（repro1 反向）：选举采样为 owner、refreshAll 为 joiner；选举用外部 signal 取消
 * （等价 dispose 的 electionSamplingAbort）只中止自己的等待。底层读必须继续，refreshAll
 * 拿到真实上游成功结果，且绝不记 readFailure / scheduledBackoff。
 * 旧代码：选举 owner 的 signal 直接终止共享底层读 → refresh 收到合成 TIMEOUT →  spurious backoff/readFailure（红）。
 */
test("C2: election owner external cancel does not abort the shared read; refresh joiner gets the real result with no penalty", { timeout: 8_000 }, async () => {
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const calls = new Map<string, number>();
  const backendSignals: AbortSignal[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a"]); },
    async fetchQuota(id, _timeoutMs, signal) {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      assert.equal(id, "a", "only the standby candidate is read");
      if (signal) backendSignals.push(signal);
      fetchStarted.resolve();
      return fetchGate.promise;
    },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const electionAbort = new AbortController();
  let summary: ElectionSampleSummary | undefined;
  const election = store.sampleCandidatesForElection("active", 25_000, undefined, {
    signal: electionAbort.signal, onSummary: (s) => { summary = s; },
  });
  await fetchStarted.promise; // election is the owner of a's shared read

  const refresh = store.refreshAll("scheduled", "a"); // joiner (synchronous registration)
  await flush();
  assert.equal(store.refreshView()?.accounts?.[0]?.status, "checking", "refresh joined the in-flight read");

  electionAbort.abort(); // cancel ONLY the election's wait (dispose-style external signal)
  const samples = await election;
  assert.equal(samples[0]?.source, "skipped");
  assert.equal(samples[0]?.skipReason, "timeout");
  assert.equal(summary?.budgetExceeded, false);

  // I1/I2/I3: the underlying read's internal signal must NOT be aborted while refresh still waits.
  assert.equal(backendSignals.length, 1);
  assert.equal(backendSignals[0]!.aborted, false, "election cancel must not abort the shared underlying read");

  fetchGate.resolve(quota(now0)); // real upstream success arrives after the election left
  await refresh;

  assert.equal(calls.get("a"), 1, "refresh never issued its own backend read (it joined)");
  assert.equal(store.refreshView()?.accounts?.[0]?.status, "updated", "refresh got the real upstream result");
  assert.equal(store.readFailure("a"), undefined, "I4: internal cancel never records readFailure");
  assert.equal(store.scheduledBackoffUntil("a"), 0, "I5: internal cancel never schedules backoff");
  assert.equal(store.getUnavailability("a"), undefined, "I9: cancel never locks the account");
  assert.equal(store.hostHealth().degraded, false);
});

/**
 * C2/P1：选举 35s 总预算到点（此处注入小预算）只中止选举自己的等待；refresh joiner 仍拿到真实结果。
 * 与上一用例互补：覆盖预算定时器路径而非外部 signal。
 */
test("C2: election total-budget expiry leaves the shared read alive for the refresh joiner", { timeout: 8_000 }, async () => {
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const backendSignals: AbortSignal[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a"]); },
    async fetchQuota(id, _t, signal) {
      if (signal) backendSignals.push(signal);
      fetchStarted.resolve();
      return fetchGate.promise;
    },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  let summary: ElectionSampleSummary | undefined;
  const election = store.sampleCandidatesForElection("active", 25_000, undefined, {
    totalBudgetMs: 20, onSummary: (s) => { summary = s; },
  });
  await fetchStarted.promise;
  const refresh = store.refreshAll("scheduled", "a");
  await flush();

  const samples = await election; // budget fires -> election wait cancelled
  assert.equal(summary?.budgetExceeded, true);
  assert.equal(samples[0]?.skipReason, "budget-exceeded");
  assert.equal(backendSignals[0]!.aborted, false, "budget expiry must not abort the shared read while refresh waits");

  fetchGate.resolve(quota(now0));
  await refresh;
  assert.equal(store.refreshView()?.accounts?.[0]?.status, "updated");
  assert.equal(store.readFailure("a"), undefined);
  assert.equal(store.scheduledBackoffUntil("a"), 0);
});

/**
 * C2（保全守卫）：refreshAll 为 owner、选举为 joiner；选举取消后底层读继续，refreshAll 正常拿到结果。
 * 此方向旧代码亦成立（joiner 取消不影响 owner），本用例确保重设计后不回归。
 */
test("C2: refresh owner survives an election joiner cancelling; underlying read continues", { timeout: 8_000 }, async () => {
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const calls = new Map<string, number>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a"]); },
    async fetchQuota(id) {
      calls.set(id, (calls.get(id) ?? 0) + 1);
      fetchStarted.resolve();
      return fetchGate.promise;
    },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const refresh = store.refreshAll("scheduled", "a"); // owner
  await fetchStarted.promise;
  const electionAbort = new AbortController();
  const election = store.sampleCandidatesForElection("active", 25_000, undefined, { signal: electionAbort.signal });
  await flush();
  electionAbort.abort(); // joiner cancels its own wait
  const samples = await election;
  assert.equal(samples[0]?.source, "skipped");

  fetchGate.resolve(quota(now0));
  await refresh;
  assert.equal(calls.get("a"), 1, "single shared flight");
  assert.equal(store.refreshView()?.accounts?.[0]?.status, "updated");
  assert.equal(store.readFailure("a"), undefined);
  assert.equal(store.scheduledBackoffUntil("a"), 0);
});

/**
 * C2：所有等待者都离开 → 底层读被中止，且不记失败/退避。
 * 关键中间不变量：第一个等待者离开时底层读仍存活；最后一个离开才中止。
 * 旧代码：owner（选举）离开即终止共享读并记 readFailure（红）。
 */
test("C2: underlying read is aborted only when the LAST waiter leaves, and records no failure", { timeout: 8_000 }, async () => {
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const backendSignals: AbortSignal[] = [];
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a"]); },
    async fetchQuota(id, _t, signal) {
      if (signal) backendSignals.push(signal);
      fetchStarted.resolve();
      return fetchGate.promise;
    },
  }, { now: () => now0, sleep: async () => {}, refreshBudgetMs: 40, scheduledMinAttemptBudgetMs: 0 });
  await store.syncAccounts();

  const electionAbort = new AbortController();
  const election = store.sampleCandidatesForElection("active", 25_000, undefined, { signal: electionAbort.signal });
  await fetchStarted.promise;
  const refresh = store.refreshAll("scheduled", "a"); // second waiter
  await flush();

  electionAbort.abort();
  await election;
  assert.equal(backendSignals[0]!.aborted, false, "first waiter leaving must NOT abort the shared read");

  await refresh; // refresh budget (40ms) fires -> last waiter leaves
  assert.equal(backendSignals[0]!.aborted, true, "last waiter leaving aborts the underlying read");
  assert.equal(store.readFailure("a"), undefined, "I4: no failure on internal cancellation");
  assert.equal(store.scheduledBackoffUntil("a"), 0, "I5: no backoff on internal cancellation");
  assert.equal(store.getUnavailability("a"), undefined);
  // 收尾：底层 promise 已被中止结算，迟到 resolve 不得产生未处理拒绝或状态写入。
  fetchGate.resolve(quota(now0));
  await flush();
  assert.equal(store.getQuota("a"), undefined, "late success after abandonment is discarded");
});

/**
 * C3：所有等待者离开后，迟到的上游成功到达 → 丢弃，不写 liveQuotas、不记 readFailure、不抛未处理异常。
 */
test("C3: late upstream SUCCESS after all waiters left is discarded without state mutation", { timeout: 8_000 }, async () => {
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota() { fetchStarted.resolve(); return fetchGate.promise; },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const abort = new AbortController();
  const read = store.fetchAccountQuota("a", 5_000, { retries: 0, signal: abort.signal });
  await fetchStarted.promise;
  abort.abort(); // sole waiter leaves -> underlying aborted
  await assert.rejects(read);
  await flush();

  fetchGate.resolve(quota(now0)); // late real success
  await flush();
  assert.equal(store.getQuota("a"), undefined, "late success must not populate liveQuotas after abandonment");
  assert.equal(store.readFailure("a"), undefined);
  assert.equal(store.hostHealth().degraded, false);
});

/**
 * C3：所有等待者离开后，迟到的上游失败到达 → 丢弃，不记 readFailure、不抛未处理异常。
 */
test("C3: late upstream FAILURE after all waiters left is discarded without recording readFailure", { timeout: 8_000 }, async () => {
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota() { fetchStarted.resolve(); return fetchGate.promise; },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();

  const abort = new AbortController();
  const read = store.fetchAccountQuota("a", 5_000, { retries: 0, signal: abort.signal });
  await fetchStarted.promise;
  abort.abort();
  await assert.rejects(read);
  await flush();

  fetchGate.reject(new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true })); // late real failure
  await flush();
  assert.equal(store.readFailure("a"), undefined, "late failure must not be recorded after abandonment");
  assert.equal(store.getUnavailability("a"), undefined);
});

/**
 * P2（repro2 反向）：并发选举轮共享「首试失败→重试成功」读；joiner 经重放+广播接住 attempt 事件，
 * retriedSucceeded 对 owner 与 joiner 一致（均=1）。旧代码 joiner 漏接 → 0（红）。
 */
test("P2: joiner replays buffered attempt events so retriedSucceeded matches the owner", { timeout: 8_000 }, async () => {
  const backoffEntered = deferred<void>();
  const retryGate = deferred<void>();
  const calls = new Map<string, number>();
  const store = new QuotaStore({
    async listAccounts() { return accounts(["active", "a"]); },
    async fetchQuota(id) {
      const nth = (calls.get(id) ?? 0) + 1;
      calls.set(id, nth);
      // AG-03: only a whitelisted transient transport reset enters the single bounded retry.
      if (id === "a" && nth === 1) throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" });
      return quota(now0);
    },
  }, { now: () => now0, sleep: () => { backoffEntered.resolve(); return retryGate.promise; } });
  await store.syncAccounts();

  let sumA: ElectionSampleSummary | undefined;
  const roundA = store.sampleCandidatesForElection("active", 25_000, undefined, {
    totalBudgetMs: 5_000, onSummary: (s) => { sumA = s; },
  });
  await backoffEntered.promise; // owner A: attempt1 failed, now in retry backoff

  let sumB: ElectionSampleSummary | undefined;
  const roundB = store.sampleCandidatesForElection("active", 25_000, undefined, {
    totalBudgetMs: 5_000, onSummary: (s) => { sumB = s; },
  });
  await flush(); // joiner B registered and replayed the buffered failed attempt

  retryGate.resolve(); // attempt2 succeeds
  const [samplesA, samplesB] = await Promise.all([roundA, roundB]);

  assert.equal(calls.get("a"), 2, "both attempts issued by the owner only");
  assert.equal(samplesA[0]?.source, "live");
  assert.equal(samplesB[0]?.source, "live");
  assert.equal(sumA?.live, 1);
  assert.equal(sumB?.live, 1);
  assert.equal(sumA?.retriedSucceeded, 1, "owner counts the retry success");
  assert.equal(sumB?.retriedSucceeded, 1, "I7: joiner counts the same retry success");
});

/**
 * P2/C4（repro3 反向）：仅失败过的账号被移除后，readFailure / scheduledBackoff 必须被统一收尾清理。
 * 旧代码 prune 只遍历三表 → 残留（红）。
 */
test("C4: removing a failure-only account clears readFailure and scheduledBackoff", { timeout: 8_000 }, async () => {
  let present = ["active", "a", "b"];
  const store = new QuotaStore({
    async listAccounts() { return accounts(present); },
    async fetchQuota(id) {
      if (id === "b") throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
      return quota(now0);
    },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();
  await store.refreshAll("scheduled");
  assert.ok(store.readFailure("b"), "b accumulated a read failure");
  assert.ok(store.scheduledBackoffUntil("b") > now0, "b accumulated a scheduled backoff");
  assert.equal(store.getQuota("b"), undefined, "b never succeeded (no liveQuota)");

  present = ["active", "a"];
  await store.syncAccounts();
  assert.equal(store.getAccount("b"), undefined);
  assert.equal(store.readFailure("b"), undefined, "I10: removed account's readFailure is cleared");
  assert.equal(store.scheduledBackoffUntil("b"), 0, "I10: removed account's scheduledBackoff is cleared");
});

/**
 * C2 自查新实例：scheduled refresh 自身预算到点取消属于内部取消，不得记 scheduledBackoff。
 * 旧代码 refresh catch 无 !signal.aborted 守卫 → 自身预算取消也 bump backoff（红）。
 */
test("C2: scheduled refresh's own budget cancellation does not bump scheduledBackoff", { timeout: 8_000 }, async () => {
  const store = new QuotaStore({
    async listAccounts() { return accounts(["a"]); },
    async fetchQuota() { return new Promise<BackendQuota>(() => {}); }, // never answers within the budget
  }, { now: () => now0, sleep: async () => {}, refreshBudgetMs: 30, scheduledMinAttemptBudgetMs: 0 });
  await store.syncAccounts();
  await store.refreshAll("scheduled");
  assert.equal(store.scheduledBackoffUntil("a"), 0, "I6: own-budget cancel must not pace future scheduled reads");
  assert.equal(store.readFailure("a"), undefined, "I4: synthetic cancel timeout is not a read failure");
});

/**
 * C4 自查：账号在飞读期间被移除 → 在飞读被中止且抑制记账，迟到结果不向已移除账号写入。
 */
test("C4: removing an account mid-read aborts its flight and suppresses late accounting", { timeout: 8_000 }, async () => {
  const fetchGate = deferred<BackendQuota>();
  const fetchStarted = deferred<void>();
  let present = ["a"];
  const store = new QuotaStore({
    async listAccounts() { return accounts(present); },
    async fetchQuota() { fetchStarted.resolve(); return fetchGate.promise; },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();
  const abort = new AbortController();
  const read = store.fetchAccountQuota("a", 5_000, { retries: 0, signal: abort.signal });
  await fetchStarted.promise;

  present = [];
  await store.syncAccounts(); // removes "a" while its read is in flight
  assert.equal(store.getAccount("a"), undefined);
  await assert.rejects(read); // the in-flight read is cancelled by removal
  fetchGate.reject(new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true })); // late failure
  await flush();
  assert.equal(store.readFailure("a"), undefined, "removed account must not accumulate late failure state");
  assert.equal(store.scheduledBackoffUntil("a"), 0);
});
