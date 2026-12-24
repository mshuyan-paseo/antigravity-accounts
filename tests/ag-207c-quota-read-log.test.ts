// 派单 207-C / AG-04：额度失败日志在 onRead 出口按稳定状态键节流 + 恢复成功 info 汇总并清零。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { QuotaStore, type QuotaReadEvent } from "../server/quota-store.ts";

const loadLoggerModule = () => import("../server/quota-read-log.ts");
const PREFIX = "[antigravity-accounts] quota ";

function parseLine(line: string): Record<string, unknown> {
  assert.ok(line.startsWith(PREFIX), `unexpected quota log prefix: ${line}`);
  assert.ok(!line.includes("\n"), "quota log must stay one line");
  return JSON.parse(line.slice(PREFIX.length)) as Record<string, unknown>;
}

const failure = (over: Partial<QuotaReadEvent> = {}): QuotaReadEvent => ({
  account: "email#0123456789",
  source: "scheduled",
  pass: "initial",
  attempt: 1,
  durationMs: 5,
  result: "failed",
  reason: "UNAVAILABLE",
  httpStatus: 500,
  ...over,
});

test("AG-207C/AG-04: quota failure log emits first line then every 10th occurrence and 10-minute heartbeat with suppressed and total counts", async () => {
  const mod = await loadLoggerModule() as unknown as {
    createQuotaReadLogger: (options?: Record<string, unknown>) => { record: (event: QuotaReadEvent) => void; stats?: () => Record<string, number> };
  };
  assert.equal(typeof mod.createQuotaReadLogger, "function");
  let clock = 1_000_000;
  const warnings: string[] = [];
  const infos: string[] = [];
  const logger = mod.createQuotaReadLogger({ now: () => clock, warn: (line: string) => warnings.push(line), info: (line: string) => infos.push(line) });
  for (let i = 0; i < 20; i++) logger.record(failure({ attempt: (i % 2) + 1, durationMs: 5 + i }));
  assert.equal(warnings.length, 3, "occurrences 1, 10 and 20 emit; 2-9 and 11-19 are suppressed");
  assert.deepEqual(parseLine(warnings[0]!), { ...failure(), attempt: 1, durationMs: 5, suppressed: 0, total: 1 });
  const tenth = parseLine(warnings[1]!);
  assert.equal(tenth.total, 10);
  assert.equal(tenth.suppressed, 8, "occurrences 2-9 were suppressed between the first and the 10th line");
  assert.equal(tenth.account, "email#0123456789", "masked account hash is preserved");
  assert.equal(tenth.reason, "UNAVAILABLE");
  assert.equal(tenth.httpStatus, 500);
  const twentieth = parseLine(warnings[2]!);
  assert.equal(twentieth.total, 20);
  assert.equal(twentieth.suppressed, 9);
  assert.equal(infos.length, 0);

  // Heartbeat: no emission 1ms before 10 minutes; at exactly 10 minutes since the last emitted line
  // the suppressed occurrences (21 only) are flushed with cumulative counters.
  clock += 10 * 60_000 - 1;
  logger.record(failure());
  assert.equal(warnings.length, 3, "9m59.999s is still inside the heartbeat window");
  clock += 1;
  logger.record(failure());
  assert.equal(warnings.length, 4, "the 10-minute heartbeat emits the suppressed backlog");
  const heartbeat = parseLine(warnings[3]!);
  assert.equal(heartbeat.total, 22);
  assert.equal(heartbeat.suppressed, 1);
  assert.equal(infos.length, 0);

  // A different stable key (status/reason/source/pass/account) is independent and logs its first line now.
  logger.record(failure({ httpStatus: 429, reason: "RATE_LIMITED" }));
  assert.equal(warnings.length, 5);
  const otherKey = parseLine(warnings[4]!);
  assert.equal(otherKey.httpStatus, 429);
  assert.equal(otherKey.total, 1);
  assert.equal(otherKey.suppressed, 0);
  logger.record(failure({ source: "manual" }));
  assert.equal(warnings.length, 6, "source is part of the stable key");
  logger.record(failure({ pass: "recovery" }));
  assert.equal(warnings.length, 7, "pass is part of the stable key");
});

test("AG-207C/AG-04: a real recovery success emits one info summary and resets failure counters per account", async () => {
  const mod = await loadLoggerModule() as unknown as {
    createQuotaReadLogger: (options?: Record<string, unknown>) => { record: (event: QuotaReadEvent) => void };
  };
  let clock = 2_000_000;
  const warnings: string[] = [];
  const infos: string[] = [];
  const logger = mod.createQuotaReadLogger({ now: () => clock, warn: (line: string) => warnings.push(line), info: (line: string) => infos.push(line) });
  const accountA = "email#aaaaaaaaaa";
  const accountB = "email#bbbbbbbbbb";
  for (let i = 0; i < 5; i++) logger.record(failure({ account: accountA }));
  for (let i = 0; i < 3; i++) logger.record(failure({ account: accountB, reason: "TIMEOUT", httpStatus: 504 }));
  assert.equal(warnings.length, 2, "first line per account only");

  // Account A truly succeeds: exactly one info summary with cumulative/suppressed counts, then silent.
  logger.record({ account: accountA, source: "scheduled", pass: "recovery", attempt: 1, durationMs: 9, result: "ok" });
  assert.equal(infos.length, 1);
  const recovered = parseLine(infos[0]!);
  assert.equal(recovered.event, "recovered");
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.account, accountA);
  assert.equal(recovered.attempts, 1);
  assert.equal(recovered.failures, 5);
  assert.equal(recovered.suppressed, 4);
  assert.equal(recovered.logged, 1);
  assert.ok(!infos[0]!.includes("@example.test"), "recovery info keeps the masked hash only");
  logger.record({ account: accountA, source: "scheduled", pass: "recovery", attempt: 1, durationMs: 4, result: "ok" });
  assert.equal(infos.length, 1, "routine successes stay silent");

  // Account B's counters were not reset by A's recovery: its next occurrence is still #4 (suppressed).
  logger.record(failure({ account: accountB, reason: "TIMEOUT", httpStatus: 504 }));
  assert.equal(warnings.length, 2, "account B remains throttled after account A recovered");
  // Account A's counters were cleared: the next failure logs immediately as a new first line.
  logger.record(failure({ account: accountA }));
  assert.equal(warnings.length, 3);
  const again = parseLine(warnings[2]!);
  assert.equal(again.account, accountA);
  assert.equal(again.total, 1);
  assert.equal(again.suppressed, 0);
  assert.equal(again.attempt, 1);
});

test("AG-207C/AG-04: intermediate internal retry attempts never emit warn; only the final outcome is logged and retry-success reports a recovery info summary", async () => {
  const mod = await loadLoggerModule() as unknown as {
    createQuotaReadLogger: (options?: Record<string, unknown>) => { record: (event: QuotaReadEvent) => void };
  };
  const now0 = Date.UTC(2026, 11, 23, 9, 0, 0);
  const quota = (observedAt: number): BackendQuota => ({
    lastUpdated: observedAt / 1000, subscriptionTier: "PRO", forbidden: false, models: [],
    groups: [{ name: "Gemini", buckets: [{ id: "b", window: "5h", remainingFraction: 0.8, resetTime: new Date(observedAt + 3_600_000).toISOString(), observedAt }] }],
  });
  const accounts: BackendAccount[] = ["flaky", "down"].map((id) => ({ id, email: `${id}@example.test`, name: null, disabled: false, quota: null }));
  const calls = new Map<string, number>();
  const warnings: string[] = [];
  const infos: string[] = [];
  const logger = mod.createQuotaReadLogger({ now: () => now0, warn: (line: string) => warnings.push(line), info: (line: string) => infos.push(line) });
  const store = new QuotaStore({
    async listAccounts() { return accounts; },
    async fetchQuota(id) {
      const nth = (calls.get(id) ?? 0) + 1;
      calls.set(id, nth);
      if (id === "flaky" && nth === 1) throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" });
      if (id === "down") throw new BackendError("UNAVAILABLE", { temporary: true, transportCode: "ECONNRESET" });
      return quota(now0);
    },
  }, { now: () => now0, sleep: async () => {}, random: () => 0.5, onRead: (event: QuotaReadEvent) => logger.record(event) } as never);
  await store.syncAccounts();
  const [flaky, down] = await Promise.allSettled([
    store.fetchAccountQuota("flaky", 5_000, { retries: 0, source: "scheduled", pass: "initial" }),
    store.fetchAccountQuota("down", 5_000, { retries: 0, source: "scheduled", pass: "initial" }),
  ]);
  assert.equal(flaky.status, "fulfilled");
  assert.equal(down.status, "rejected");
  assert.equal(calls.get("flaky"), 2, "flaky failed attempt 1 then succeeded on its single whitelisted retry");
  assert.equal(calls.get("down"), 2, "down failed both attempts");

  assert.equal(warnings.length, 1, "only down's FINAL failure warns; the intermediate attempt 1 never logs");
  const warn = parseLine(warnings[0]!);
  assert.equal(warn.account, "email#" + (await import("node:crypto")).createHash("sha256").update("down@example.test").digest("hex").slice(0, 10));
  assert.equal(warn.attempt, 2, "final summary carries the final attempt number, not a per-attempt line");
  assert.equal(warn.total, 1, "one final failure occurrence, not two attempt lines");
  assert.equal(warn.reason, "UNAVAILABLE");
  assert.ok(!warnings[0]!.includes("down@example.test"));

  assert.equal(infos.length, 1, "retry-success emits exactly one recovery info summary");
  const info = parseLine(infos[0]!);
  assert.equal(info.event, "recovered");
  assert.equal(info.recovered, true);
  assert.equal(info.attempts, 2, "the retry is visible only in the final summary");
  assert.equal(info.failures, 0, "no intermediate failure was individually counted/logged");
  assert.equal(info.suppressed, 0);
  assert.ok(!infos[0]!.includes("flaky@example.test"));
});

test("AG-207C/AG-04 wiring: index onRead routes through the throttled logger instead of per-attempt console.warn", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.match(source, /import \{ createQuotaReadLogger \} from "\.\/server\/quota-read-log\.ts";/);
  assert.match(source, /const quotaReadLogger = createQuotaReadLogger\(\);/);
  assert.match(source, /onRead: \(event\) => quotaReadLogger\.record\(event\)/, "the single onRead exit uses the throttled logger");
  assert.doesNotMatch(source, /shouldLogQuotaRead\(event\)\)\s*console\.warn\("\[antigravity-accounts\] quota "/, "no raw per-event quota warn may remain");
  assert.doesNotMatch(source, /console\.warn\("\[antigravity-accounts\] quota "\s*\+\s*JSON\.stringify\(event\)\)/);
});
