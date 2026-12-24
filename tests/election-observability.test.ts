import assert from "node:assert/strict";
import test from "node:test";
import { electAccount } from "../server/election.ts";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore, type QuotaReadEvent } from "../server/quota-store.ts";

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

const account = (id: string, stored: BackendQuota | null = null): BackendAccount =>
  ({ id, email: `${id}@example.test`, name: null, disabled: false, quota: stored });

/**
 * F4 条目 2 回归：首试失败、重试成功的选举必须产出含 retriedSucceeded 的结构化摘要，
 * 与决策 reasonCode 合成一条脱敏单行日志——消除“attempt 级失败行被误读为选号失败”。
 * 修复前：采样无 onSummary 回调，摘要不存在（本用例断言失败即红）。
 */
test("retry-success election produces a sanitized summary line with live, retriedSucceeded and reasonCode", { timeout: 8_000 }, async () => {
  const calls = new Map<string, number>();
  const events: QuotaReadEvent[] = [];
  const store = new QuotaStore({
    async listAccounts() {
      return [account("active", quota(now0, 0, 0.4)), account("b"), account("c")];
    },
    async fetchQuota(id) {
      const nth = (calls.get(id) ?? 0) + 1;
      calls.set(id, nth);
      // AG-03: a whitelisted transient transport reset gets the single bounded retry.
      if (nth === 1) throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" });
      return quota(now0, id === "b" ? 0.6 : 0.5);
    },
  }, { now: () => now0, sleep: async () => {}, onRead: (event) => events.push(event) });
  await store.syncAccounts();

  let summary: Record<string, unknown> | undefined;
  const samples = await store.sampleCandidatesForElection("active", 25_000, undefined, {
    onSummary: (s) => { summary = { ...s }; },
  });
  assert.deepEqual(samples.map((s) => s.source), ["live", "live"]);
  assert.ok(summary, "sampling must report a summary through onSummary");
  assert.equal(summary!.candidates, 2);
  assert.equal(summary!.live, 2);
  assert.equal(summary!.cache, 0);
  assert.equal(summary!.skipped, 0);
  assert.equal(summary!.retriedSucceeded, 2, "both accounts failed attempt 1 and succeeded on retry");
  assert.equal(summary!.budgetExceeded, false);
  assert.equal(typeof summary!.durationMs, "number");
  assert.ok((summary!.durationMs as number) >= 0);
  // AG-04: onRead carries only the FINAL outcome of each shared read. The intermediate failed
  // attempts stay in onAttempt instrumentation (retriedSucceeded=2 above) and never each emit a
  // warn line; the final retry-success is visible once as an ok event with attempt=2.
  assert.equal(events.filter((e) => e.source === "election" && e.result === "failed").length, 0, "intermediate retry attempts do not surface as failed onRead log events");
  const completed = events.filter((e) => e.source === "election" && e.result === "ok");
  assert.equal(completed.length, 2);
  assert.ok(completed.every((e) => e.attempt === 2), "final summary carries the successful retry attempt number");

  const decision = electAccount({
    now: now0,
    currentAccountId: "active",
    currentQuota: store.getQuota("active"),
    requiredModelIds: ["gemini-3-pro-high"],
    candidates: samples,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    forceZeroSwitch: true,
  });
  assert.equal(decision.action, "switch");
  assert.equal(decision.targetAccountId, "b");
  assert.equal(decision.reasonCode, "highest-5h-among-max-weekly");

  const { electionLogLine } = await import("../index.server.ts");
  const line = electionLogLine(summary as never, decision.reasonCode);
  assert.ok(line.startsWith("[antigravity-accounts] election "), "structured election log prefix");
  assert.ok(!line.includes("\n"), "single line");
  const payload = JSON.parse(line.slice("[antigravity-accounts] election ".length));
  assert.equal(payload.candidates, 2);
  assert.equal(payload.live, 2);
  assert.equal(payload.retriedSucceeded, 2);
  assert.equal(payload.budgetExceeded, false);
  assert.equal(payload.reasonCode, "highest-5h-among-max-weekly");
  assert.doesNotMatch(line, /@example\.test|email#|"active"|"b"|"c"/, "no account identifiers or credentials");
});

/**
 * F4 条目 2 回归：选举 skipReason 必须复用统一读失败词汇（readFailureKindOf），
 * EMPTY_QUOTA → "empty-quota"，与 refresh 视图一致。
 * 修复前：code?.toLowerCase() 把 EMPTY_QUOTA 退化为 "invalid_response"、429/500 为 "unavailable"。
 */
test("election skipReason uses the shared read-failure vocabulary", { timeout: 8_000 }, async () => {
  const store = new QuotaStore({
    async listAccounts() { return [account("active"), account("b"), account("c"), account("d"), account("e")]; },
    async fetchQuota(id) {
      if (id === "b") return { ...quota(now0), groups: [] }; // production EMPTY_QUOTA shape
      if (id === "c") throw new BackendError("TIMEOUT", { temporary: true });
      if (id === "d") throw new BackendError("UNAVAILABLE", { httpStatus: 429, temporary: true });
      throw new BackendError("UNAVAILABLE", { httpStatus: 500, temporary: true });
    },
  }, { now: () => now0, sleep: async () => {} });
  await store.syncAccounts();
  const samples = await store.sampleCandidatesForElection("active", 25_000);
  const reasonOf = (id: string) => samples.find((s) => s.accountId === id)?.skipReason;
  assert.equal(reasonOf("b"), "empty-quota");
  assert.equal(reasonOf("c"), "timeout");
  assert.equal(reasonOf("d"), "rate-limited");
  assert.equal(reasonOf("e"), "temporary-network");
  for (const id of ["b", "c", "d", "e"]) {
    assert.equal(samples.find((s) => s.accountId === id)?.source, "skipped");
    assert.equal(store.getUnavailability(id), undefined, "read failures never lock accounts");
    assert.equal(store.readFailure(id)?.kind, reasonOf(id), "skipReason and readFailure share one vocabulary");
  }
});

/**
 * F4 条目 2 回归：预算耗尽必须在摘要中可见（budgetExceeded），且缓存兜底计数正确。
 */
test("budget exhaustion is flagged in the summary and cache fallback is counted", { timeout: 8_000 }, async () => {
  let slow = false;
  const store = new QuotaStore({
    async listAccounts() { return [account("active"), account("a"), account("b"), account("c"), account("d")]; },
    async fetchQuota(_id, _timeoutMs, signal) {
      if (!slow) return quota(now0);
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
  await store.fetchAccountQuota("a", 5_000, { retries: 0 }); // fresh cache for "a"
  slow = true;

  let summary: Record<string, unknown> | undefined;
  const started = performance.now();
  const samples = await store.sampleCandidatesForElection("active", 25_000, undefined, {
    totalBudgetMs: 120,
    onSummary: (s) => { summary = { ...s }; },
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `budget must bound sampling, took ${Math.round(elapsed)}ms`);
  assert.ok(summary, "onSummary must fire even when the budget fired");
  assert.equal(summary!.candidates, 4);
  assert.equal(summary!.live, 0);
  assert.equal(summary!.cache, 1, "the fresh-cache account falls back to cache");
  assert.equal(summary!.skipped, 3);
  assert.equal(summary!.retriedSucceeded, 0);
  assert.equal(summary!.budgetExceeded, true);
  assert.equal(samples.find((s) => s.accountId === "a")?.source, "cache");
});

/**
 * F4 条目 2 回归：日志行格式单一权威（纯函数），字段齐全、单行、无账号数据。
 */
test("electionLogLine renders one structured sanitized line", async () => {
  const { electionLogLine } = await import("../index.server.ts");
  const line = electionLogLine(
    { candidates: 2, live: 1, cache: 1, skipped: 0, retriedSucceeded: 1, budgetExceeded: false, durationMs: 123 },
    "highest-5h-remaining",
  );
  assert.equal(
    line,
    '[antigravity-accounts] election {"candidates":2,"live":1,"cache":1,"skipped":0,"retriedSucceeded":1,"budgetExceeded":false,"durationMs":123,"reasonCode":"highest-5h-remaining"}',
  );
});
