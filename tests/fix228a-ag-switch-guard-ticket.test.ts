/**
 * Dispatch 228-A (AG-1): real SwitchGuardWriter with a controlled rename lane.
 * P (idle) is already on disk. The engine rapidly queues A -> B -> A while the first
 * write of A fails with ENOSPC, then rolls back to P before B / the second A drain.
 * The rollback to the last written state P must NOT be swallowed by the idle throttle:
 * once the disk recovers the final file must be P, never the stale active A snapshot.
 *
 * RED on the 220-A code: finally clears #queuedContent because the second A has the
 * same content string as the failed first A, update(P) is throttled away, and the
 * final on-disk snapshot is the stale active draining state.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SwitchGuardWriter, deriveSwitchGuardState, type SwitchGuardFile, type SwitchGuardState } from "../server/switch-guard.ts";

const BASE = Date.UTC(2026, 11, 24, 12, 0, 0);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function state(patch: Partial<Parameters<typeof deriveSwitchGuardState>[0]>): SwitchGuardState {
  return deriveSwitchGuardState({
    inFlight: false, txPhase: null, txId: null, gateBlocked: false,
    allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [], ...patch,
  });
}

test("228-A AG-1: first write ENOSPC + queued A/B/A + rollback to last written P -> disk drains to P", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ag228a-switch-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // P: idle release state already durable on disk (previous non-active write).
  const P = state({});
  // A: active draining with one allowed agent; B: a different active snapshot.
  const A = state({ inFlight: true, txPhase: "draining", txId: "tx-1", gateBlocked: true, allowedAgentIds: ["s1"] });
  const B = state({ inFlight: true, txPhase: "draining", txId: "tx-1", gateBlocked: true, allowedAgentIds: ["s2"] });
  const labelOf = (file: SwitchGuardFile) => file.active ? `${file.phase}:${JSON.stringify(file.allowedAgentIds)}` : "idle";
  const labelA = `${A.phase}:${JSON.stringify(A.allowedAgentIds)}`;
  const labelB = `${B.phase}:${JSON.stringify(B.allowedAgentIds)}`;

  const logs: string[] = [];
  const attempted: string[] = [];
  const a1Started = deferred();
  const bStarted = deferred();
  let a1Failed = false;
  let holdB = false;
  let releaseA1!: () => void;
  let releaseB!: () => void;
  const a1Gate = new Promise<void>((resolve) => { releaseA1 = resolve; });
  const bGate = new Promise<void>((resolve) => { releaseB = resolve; });

  const writer = new SwitchGuardWriter(dir, {
    epoch: "epoch-228a", pid: 4242, now: () => BASE, heartbeatThrottleMs: 30_000,
    log: (message) => logs.push(message),
    renameFn: async (from, to) => {
      const file = JSON.parse(await readFile(from, "utf8")) as SwitchGuardFile;
      const label = labelOf(file);
      attempted.push(label);
      if (label === labelA && !a1Failed) {
        // First write of A: fail with ENOSPC only after B and the second A are queued.
        a1Started.resolve();
        await a1Gate;
        a1Failed = true;
        const error = new Error("no space left on device (synthetic ENOSPC)") as NodeJS.ErrnoException;
        error.code = "ENOSPC";
        throw error;
      }
      if (label === labelB && holdB) {
        holdB = false;
        bStarted.resolve();
        await bGate;
      }
      await rename(from, to);
    },
  });

  // 1. Durable P baseline.
  writer.update(P);
  await writer.flush();
  const path = join(dir, "switch-guard.json");
  const baseline = await readFile(path, "utf8");
  assert.equal((JSON.parse(baseline) as SwitchGuardFile).phase, "idle");
  assert.deepEqual(attempted, ["idle"]);

  // 2. Rapid A -> B -> A queue while the first A write is held in flight.
  holdB = true;
  writer.update(A);
  await a1Started.promise;
  writer.update(B);
  writer.update(A);

  // 3. The first A write fails; the lane moves on to B (held so the rollback lands mid-drain).
  releaseA1();
  await bStarted.promise;

  // 4. Engine rolls back / releases to P while B and the second A are still pending.
  writer.update(P);
  releaseB();
  await writer.flush();

  // 5. Every queued state drained in order and the final durable snapshot is P again.
  assert.deepEqual(attempted, ["idle", labelA, labelB, labelA, "idle"], "ENOSPC attempt, queued B/A, then rollback P");
  const finalRaw = await readFile(path, "utf8");
  const final = JSON.parse(finalRaw) as SwitchGuardFile;
  assert.equal(final.active, false, `stale active snapshot won on disk: ${finalRaw}`);
  assert.equal(final.phase, "idle");
  assert.equal(final.gateBlocked, false);
  assert.deepEqual(final.allowedAgentIds, []);
  assert.deepEqual(final.pendingResumeAgentIds, []);
  assert.equal(final.txId, null);
  assert.equal(final.quotaWaiting, false);
  assert.equal(finalRaw, baseline, "disk is byte-identical to the previously durable P");
  assert.equal(logs.filter((line) => line.includes("switch-guard write failed")).length, 1, "ENOSPC warned once (non-fatal)");
});
