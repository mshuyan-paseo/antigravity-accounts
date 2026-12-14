import assert from "node:assert/strict";
import test from "node:test";
import { activePrimaryQuotaBadge, quotaSummaries, sidebarQuotaBadges } from "../shared/quota-summary.ts";
import type { Snapshot } from "../shared/contracts.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

function makeSnapshot(partial: Partial<Snapshot> = {}): Snapshot {
  return {
    epoch: "test-epoch", revision: 1,
    activeEmail: null, targetEmail: null,
    phase: "idle", message: "",
    accounts: [], sessions: [], operationId: null,
    ready: true, runtimeManaged: true,
    ...partial,
  } as Snapshot;
}

function liveMonitorSnapshot(remaining5h = 36, remainingWeekly = 67, reset5h: string | null = iso(NOW + 3_600_000)): Snapshot {
  const checkedAt = iso(NOW - 60_000);
  return makeSnapshot({
    activeEmail: "active@example.test",
    activeQuotaGroups: ["gemini"],
    accounts: [{
      id: "a1", email: "active@example.test", subscriptionTier: "PRO",
      quota: {
        fetchedAt: checkedAt,
        windows: [
          { label: "Gemini Models · 5h", remaining: remaining5h, resetAt: reset5h },
          { label: "Gemini Models · weekly", remaining: remainingWeekly, resetAt: iso(NOW + 86_400_000) },
        ],
      },
    }],
    quotaMonitor: {
      status: "ready", accountId: "a1", checkedAt,
      groups: [{
        name: "Gemini Models", state: "ok",
        windows: [
          { label: "5h", remaining: remaining5h, resetAt: reset5h },
          { label: "weekly", remaining: remainingWeekly, resetAt: iso(NOW + 86_400_000) },
        ],
      }],
    },
  });
}

function cachedAccountSnapshot(fetchedAtMs: number, options: { reset5h?: string | null; weekly?: number | null } = {}): Snapshot {
  return makeSnapshot({
    activeEmail: "active@example.test",
    activeQuotaGroups: ["gemini"],
    accounts: [{
      id: "a1", email: "active@example.test", subscriptionTier: "PRO",
      quota: {
        fetchedAt: iso(fetchedAtMs),
        windows: [
          { label: "Gemini Models · 5h", remaining: 36, resetAt: options.reset5h === undefined ? iso(NOW + 3_600_000) : options.reset5h },
          { label: "Gemini Models · weekly", remaining: options.weekly === undefined ? 67 : options.weekly, resetAt: iso(NOW + 86_400_000) },
        ],
      },
    }],
  });
}

test("quotaSummaries: null snapshot yields no summaries", () => {
  assert.deepEqual(quotaSummaries(null, NOW), { fiveHour: null, overallWeekly: null });
});

test("quotaSummaries: live active reading exposes structured fiveHour and overallWeekly", () => {
  const { fiveHour, overallWeekly } = quotaSummaries(liveMonitorSnapshot(), NOW);
  assert.ok(fiveHour);
  assert.equal(fiveHour.remainingPercent, 36);
  assert.equal(fiveHour.resetsAt, iso(NOW + 3_600_000));
  assert.equal(fiveHour.observedAt, iso(NOW - 60_000));
  assert.equal(fiveHour.groupLabel, "Gemini Models");
  assert.equal(fiveHour.tone, "ok");
  assert.equal(fiveHour.cached, false);
  assert.equal("staleReason" in fiveHour, false);
  assert.ok(overallWeekly);
  assert.equal(overallWeekly.remainingPercent, 67);
  assert.equal(overallWeekly.validCount, 1);
  assert.equal(overallWeekly.totalCount, 1);
  assert.equal(overallWeekly.observedAt, iso(NOW - 60_000));
  assert.equal(overallWeekly.groupLabel, "Gemini Models");
  assert.equal(overallWeekly.tone, "ok");
  assert.equal(overallWeekly.cached, false);
});

test("quotaSummaries: fiveHour tone thresholds match the badge scale (0 exhausted, <=20 low)", () => {
  assert.equal(quotaSummaries(liveMonitorSnapshot(0), NOW).fiveHour?.tone, "exhausted");
  assert.equal(quotaSummaries(liveMonitorSnapshot(20), NOW).fiveHour?.tone, "low");
  assert.equal(quotaSummaries(liveMonitorSnapshot(20.5), NOW).fiveHour?.tone, "ok");
});

test("quotaSummaries: weekly tone thresholds match the badge scale (<=5 exhausted, <=20 low)", () => {
  assert.equal(quotaSummaries(liveMonitorSnapshot(36, 5), NOW).overallWeekly?.tone, "exhausted");
  assert.equal(quotaSummaries(liveMonitorSnapshot(36, 20), NOW).overallWeekly?.tone, "low");
  assert.equal(quotaSummaries(liveMonitorSnapshot(36, 21), NOW).overallWeekly?.tone, "ok");
});

test("quotaSummaries: Unix-epoch (<= 0) reset times are normalized to null", () => {
  for (const epoch of ["1970-01-01T00:00:00.000Z", "1969-12-31T23:59:59.000Z"]) {
    const { fiveHour } = quotaSummaries(liveMonitorSnapshot(36, 67, epoch), NOW);
    assert.equal(fiveHour?.remainingPercent, 36, epoch);
    assert.equal(fiveHour?.resetsAt, null, epoch);
  }
});

test("quotaSummaries: bounded cached fallback keeps the number but marks cached with observedAt", () => {
  const { fiveHour, overallWeekly } = quotaSummaries(cachedAccountSnapshot(NOW - 5 * 60_000), NOW);
  assert.equal(fiveHour?.remainingPercent, 36);
  assert.equal(fiveHour?.cached, true);
  assert.equal(fiveHour?.observedAt, iso(NOW - 5 * 60_000));
  assert.equal(overallWeekly?.remainingPercent, 67);
  assert.equal(overallWeekly?.cached, true);
  assert.equal(overallWeekly?.validCount, 1);
});

test("quotaSummaries: fiveHour cache beyond 15 minutes keeps cached percent with staleReason for self-heal", () => {
  const { fiveHour, overallWeekly } = quotaSummaries(cachedAccountSnapshot(NOW - 20 * 60_000), NOW);
  assert.equal(fiveHour?.remainingPercent, 36);
  assert.equal(fiveHour?.cached, true);
  assert.equal(fiveHour?.observedAt, iso(NOW - 20 * 60_000));
  assert.equal(fiveHour?.tone, "ok");
  assert.equal(fiveHour?.staleReason, "暂无 15 分钟内的有效缓存读数，待核实");
  // The weekly pool window keeps every known sample regardless of its age.
  assert.equal(overallWeekly?.remainingPercent, 67);
});

test("quotaSummaries: weekly pool beyond 90 minutes keeps cached pool percent with staleReason", () => {
  const { overallWeekly } = quotaSummaries(cachedAccountSnapshot(NOW - 2 * 3_600_000), NOW);
  assert.equal(overallWeekly?.remainingPercent, 67);
  assert.equal(overallWeekly?.cached, true);
  assert.equal(overallWeekly?.validCount, 1);
  assert.equal(overallWeekly?.totalCount, 1);
  assert.equal(overallWeekly?.staleReason, "暂无 90 分钟内的全账号有效周读数，待核实");
});

test("quotaSummaries: reset-crossed cached 5h window keeps cached percent but clears stale resetAt", () => {
  const snapshot = cachedAccountSnapshot(NOW - 10 * 60_000, { reset5h: iso(NOW - 5 * 60_000) });
  const { fiveHour } = quotaSummaries(snapshot, NOW);
  assert.equal(fiveHour?.remainingPercent, 36);
  assert.equal(fiveHour?.resetsAt, null);
  assert.equal(fiveHour?.cached, true);
  assert.equal(fiveHour?.staleReason, "暂无 15 分钟内的有效缓存读数，待核实");
});

test("quotaSummaries: locked active account preserves cached percent while marking staleReason", () => {
  const snapshot = liveMonitorSnapshot();
  snapshot.accounts[0]!.needsAuth = true;
  // The real server reports "unavailable" (never "ready") for a locked active account.
  snapshot.quotaMonitor = { status: "unavailable", accountId: "a1", groups: [], reason: "needs-auth" };
  const { fiveHour, overallWeekly } = quotaSummaries(snapshot, NOW);
  assert.equal(fiveHour?.remainingPercent, 36);
  assert.equal(fiveHour?.cached, true);
  assert.equal(fiveHour?.staleReason, "账号存在待处理限制，额度待核实");
  assert.equal(overallWeekly?.remainingPercent, 67);
  assert.equal(overallWeekly?.validCount, 1);
  assert.equal(overallWeekly?.totalCount, 1);
  assert.equal(overallWeekly?.staleReason, "暂无 90 分钟内的全账号有效周读数，待核实");
});

test("quotaSummaries: weekly pool counts fresh and stale-cached accounts in the same mean", () => {
  const snapshot = cachedAccountSnapshot(NOW - 60_000);
  snapshot.accounts[0]!.quota!.windows = [{ label: "Gemini Models · weekly", remaining: 67, resetAt: iso(NOW + 86_400_000) }];
  snapshot.quotaMonitor = {
    status: "ready", accountId: "a1", checkedAt: iso(NOW - 60_000),
    groups: [{ name: "Gemini Models", state: "ok", windows: [{ label: "weekly", remaining: 67, resetAt: iso(NOW + 86_400_000) }] }],
  };
  snapshot.accounts.push({
    id: "a2", email: "second@example.test",
    quota: {
      // Two hours old: no longer a fresh weekly sample, but still the account's last known number.
      fetchedAt: iso(NOW - 2 * 3_600_000),
      windows: [{ label: "Gemini Models · weekly", remaining: 80, resetAt: iso(NOW + 86_400_000) }],
    },
  } as Snapshot["accounts"][number]);

  const { overallWeekly } = quotaSummaries(snapshot, NOW);
  assert.equal(overallWeekly?.remainingPercent, 73.5);
  assert.equal(overallWeekly?.validCount, 2);
  assert.equal(overallWeekly?.totalCount, 2);
  assert.equal(overallWeekly?.cached, true);
  assert.equal("staleReason" in (overallWeekly ?? {}), false, "a fresh sample in the primary group suppresses the stale reason");
});

test("quotaSummaries: one account never double-counts the same weekly group across cache sources", () => {
  const snapshot = makeSnapshot({
    activeEmail: "active@example.test",
    activeQuotaGroups: ["gemini"],
    accounts: [{
      id: "a1", email: "active@example.test", subscriptionTier: "PRO",
      quota: {
        fetchedAt: iso(NOW - 2 * 3_600_000),
        windows: [{ label: "Gemini Models · weekly", remaining: 80, resetAt: iso(NOW + 86_400_000) }],
      },
    }],
    quotaMonitor: {
      status: "unavailable", accountId: "a1", groups: [], reason: "timeout",
      previous: {
        checkedAt: iso(NOW - 2 * 3_600_000),
        groups: [{ name: "Gemini Models", windows: [{ label: "weekly", remaining: 40, resetAt: iso(NOW + 86_400_000) }] }],
      },
    },
  });
  const { overallWeekly } = quotaSummaries(snapshot, NOW);
  assert.equal(overallWeekly?.validCount, 1);
  assert.equal(overallWeekly?.totalCount, 1);
  assert.equal(overallWeekly?.remainingPercent, 40, "monitor.previous wins over the stored quota; no (40+80)/2 average");
  assert.equal(overallWeekly?.cached, true);

  // Locked account: the whole-pool fallback branch must dedupe exactly the same way.
  snapshot.accounts[0]!.needsAuth = true;
  const locked = quotaSummaries(snapshot, NOW).overallWeekly;
  assert.equal(locked?.validCount, 1);
  assert.equal(locked?.totalCount, 1);
  assert.equal(locked?.remainingPercent, 40);
  assert.equal(locked?.cached, true);
});

test("quotaSummaries: a monitor previous without accountId never leaks onto standby accounts", () => {
  const snapshot = makeSnapshot({
    activeEmail: "active@example.test",
    activeQuotaGroups: ["gemini"],
    accounts: [
      { id: "a1", email: "active@example.test", subscriptionTier: "PRO" },
      { id: "a2", email: "standby@example.test", subscriptionTier: "PRO" },
    ],
    quotaMonitor: {
      status: "unavailable", groups: [], reason: "timeout",
      previous: {
        checkedAt: iso(NOW - 60_000),
        groups: [{ name: "Gemini Models", windows: [{ label: "weekly", remaining: 20, resetAt: iso(NOW + 86_400_000) }] }],
      },
    },
  });
  const { overallWeekly } = quotaSummaries(snapshot, NOW);
  assert.equal(overallWeekly?.validCount, 1, "only the active account owns an unlabelled previous report");
  assert.equal(overallWeekly?.totalCount, 2);
  assert.equal(overallWeekly?.remainingPercent, 20);
});

test("quotaSummaries: only an account with no quota history at all yields null figures", () => {
  const snapshot = makeSnapshot({
    activeEmail: "active@example.test",
    accounts: [{ id: "a1", email: "active@example.test", subscriptionTier: "PRO" }],
  });
  const { fiveHour, overallWeekly } = quotaSummaries(snapshot, NOW);
  assert.equal(fiveHour?.remainingPercent, null);
  assert.equal(overallWeekly?.remainingPercent, null);
});

test("quotaSummaries: empty pool yields nulls; accounts without active login still summarize weekly", () => {
  assert.deepEqual(quotaSummaries(makeSnapshot(), NOW), { fiveHour: null, overallWeekly: null });
  const snapshot = cachedAccountSnapshot(NOW - 60_000);
  snapshot.activeEmail = null;
  const { fiveHour, overallWeekly } = quotaSummaries(snapshot, NOW);
  assert.equal(fiveHour, null);
  assert.equal(overallWeekly?.remainingPercent, 67);
});

test("quotaSummaries: weekly pool averages valid samples across accounts", () => {
  const base = cachedAccountSnapshot(NOW - 60_000);
  const second = {
    id: "a2", email: "second@example.test",
    quota: {
      fetchedAt: iso(NOW - 60_000),
      windows: [{ label: "Gemini Models · weekly", remaining: 80, resetAt: iso(NOW + 86_400_000) }],
    },
  } as Snapshot["accounts"][number];
  base.accounts[0]!.quota!.windows = [{ label: "Gemini Models · weekly", remaining: 50, resetAt: iso(NOW + 86_400_000) }];
  base.accounts.push(second);
  const { overallWeekly } = quotaSummaries(base, NOW);
  assert.equal(overallWeekly?.remainingPercent, 65);
  assert.equal(overallWeekly?.validCount, 2);
  assert.equal(overallWeekly?.totalCount, 2);
});

test("quotaSummaries: disconnected marks live readings cached", () => {
  const { fiveHour, overallWeekly } = quotaSummaries(liveMonitorSnapshot(), NOW, { disconnected: true });
  assert.equal(fiveHour?.remainingPercent, 36);
  assert.equal(fiveHour?.cached, true);
  assert.equal(overallWeekly?.cached, true);
});

test("sidebarQuotaBadges stays byte-compatible with the structured summaries", () => {
  const snapshot = liveMonitorSnapshot();
  const badges = sidebarQuotaBadges(snapshot, NOW);
  assert.deepEqual(badges.fiveHour, { label: "5h 36%", tone: "ok" });
  assert.deepEqual(badges.overallWeekly, { label: "周 67%", tone: "ok" });
  assert.deepEqual(activePrimaryQuotaBadge(snapshot, NOW), { label: "36%", tone: "ok" });

  const stale = sidebarQuotaBadges(cachedAccountSnapshot(NOW - 2 * 3_600_000), NOW);
  assert.equal(stale.fiveHour?.label, "5h --");
  assert.equal(stale.fiveHour?.tone, "stale");
  assert.equal(stale.fiveHour?.cached, true);
  assert.equal(stale.fiveHour?.staleReason, "暂无 15 分钟内的有效缓存读数，待核实");
  assert.equal(stale.overallWeekly?.label, "周 --");
  assert.equal(stale.overallWeekly?.tone, "stale");
  assert.equal(stale.overallWeekly?.staleReason, "暂无 90 分钟内的全账号有效周读数，待核实");

  assert.deepEqual(sidebarQuotaBadges(null, NOW), { fiveHour: null, overallWeekly: null });
});

test("badge percentages and structured remainingPercent agree across tones", () => {
  for (const value of [0, 0.4, 15, 20, 36, 67, 100]) {
    const snapshot = liveMonitorSnapshot(value, value);
    const { fiveHour, overallWeekly } = quotaSummaries(snapshot, NOW);
    const badges = sidebarQuotaBadges(snapshot, NOW);
    const expected = value > 0 && value < 1 ? "<1%" : `${Math.round(value)}%`;
    assert.equal(badges.fiveHour?.label, `5h ${expected}`, String(value));
    assert.equal(badges.overallWeekly?.label, `周 ${expected}`, String(value));
    assert.equal(fiveHour?.remainingPercent, value);
    assert.equal(overallWeekly?.remainingPercent, value);
  }
});