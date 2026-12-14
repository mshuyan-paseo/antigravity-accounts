import assert from "node:assert/strict";
import test from "node:test";
import { snapshotContentSignature } from "../index.server.ts";
import type { Snapshot } from "../shared/contracts.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

function makeSnapshot(partial: Partial<Snapshot> = {}): Snapshot {
  return {
    epoch: "test-epoch", revision: 1,
    activeEmail: "active@example.test", targetEmail: null,
    phase: "idle", message: "",
    accounts: [{
      id: "a1", email: "active@example.test", subscriptionTier: "PRO",
      quota: {
        fetchedAt: iso(NOW - 60_000),
        windows: [
          { label: "Gemini Models · 5h", remaining: 36, resetAt: iso(NOW + 3_600_000) },
          { label: "Gemini Models · weekly", remaining: 67, resetAt: iso(NOW + 86_400_000) },
        ],
      },
    }],
    sessions: [], operationId: null,
    ready: true, runtimeManaged: true,
    quotaMonitor: {
      status: "ready", accountId: "a1", checkedAt: iso(NOW - 60_000),
      groups: [{
        name: "Gemini Models", state: "ok",
        windows: [
          { label: "5h", remaining: 36, resetAt: iso(NOW + 3_600_000) },
          { label: "weekly", remaining: 67, resetAt: iso(NOW + 86_400_000) },
        ],
      }],
    },
    quotaAutomation: {
      enabled: true, status: "watching", checkedAt: iso(NOW - 60_000),
    },
    ...partial,
  } as Snapshot;
}

test("signature ignores revision bumps, checkedAt heartbeats and transient quotaRefresh progress", () => {
  const base = makeSnapshot();
  const volatileOnly = makeSnapshot({
    revision: 999,
    quotaMonitor: { ...base.quotaMonitor!, checkedAt: iso(NOW) },
    quotaAutomation: { ...base.quotaAutomation!, checkedAt: iso(NOW) },
    quotaRefresh: { status: "running", requestedAt: NOW, accounts: [] },
  } as Partial<Snapshot>);
  assert.equal(snapshotContentSignature(volatileOnly), snapshotContentSignature(base));
});

test("signature changes for every UI-visible content field", () => {
  const base = makeSnapshot();
  const sig = snapshotContentSignature(base);

  const quotaChanged = makeSnapshot();
  quotaChanged.accounts[0]!.quota!.windows[0]!.remaining = 35;
  assert.notEqual(snapshotContentSignature(quotaChanged), sig, "quota remaining is UI content");

  const resetChanged = makeSnapshot();
  resetChanged.accounts[0]!.quota!.windows[1]!.resetAt = iso(NOW + 2 * 86_400_000);
  assert.notEqual(snapshotContentSignature(resetChanged), sig, "reset time is UI content");

  assert.notEqual(snapshotContentSignature(makeSnapshot({ phase: "switching" })), sig);
  assert.notEqual(snapshotContentSignature(makeSnapshot({ message: "新的提示" })), sig);
  assert.notEqual(snapshotContentSignature(makeSnapshot({ activeEmail: "other@example.test" })), sig);
  assert.notEqual(snapshotContentSignature(makeSnapshot({ ready: false })), sig);
  assert.notEqual(
    snapshotContentSignature(makeSnapshot({ quotaAutomation: { ...base.quotaAutomation!, status: "recommended" } })),
    sig,
  );
  assert.notEqual(
    snapshotContentSignature(makeSnapshot({ sessions: [{ id: "s1", title: "会话", phase: "running", accountEmail: null }] } as Partial<Snapshot>)),
    sig,
  );
  const monitorStateChanged = makeSnapshot();
  monitorStateChanged.quotaMonitor!.groups[0]!.state = "low";
  assert.notEqual(snapshotContentSignature(monitorStateChanged), sig, "monitor group state is UI content");
});
