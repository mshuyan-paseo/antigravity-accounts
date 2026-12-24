/**
 * 228-A AG-1 行为映射（229-3/U6 整体替换 ticket 队列实现）：
 * 旧场景“首写 ENOSPC + 排队 B/A + 回退 P”在新对齐器下不再逐项物化 B/A；写期间新期望只覆盖 #desired，
 * 首写在途失败后只对齐最新期望 P，磁盘逐字节回到 P 基线（W2a）。
 * 旧 ticket/内容相等占位/finally 清队列断言随之删除；A 成功后在途窗口回退 P 且 P 写失败自动退避收敛见 fix229-ag-guard-writer W2b/W3。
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
  return deriveSwitchGuardState({ allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [], ...patch });
}

test("228-A AG-1 → W2a: first write ENOSPC while B/A arrive, rollback P before release -> only latest P is ever written after failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ag228a-switch-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const P = state({});
  const A = state({ txPhase: "draining", txId: "tx-1", gateBlocked: true, allowedAgentIds: ["s1"] });
  const B = state({ txPhase: "draining", txId: "tx-1", gateBlocked: true, allowedAgentIds: ["s2"] });
  const labelOf = (file: SwitchGuardFile) => file.active ? `${file.phase}:${JSON.stringify(file.allowedAgentIds)}` : "idle";
  const labelA = `${A.phase}:${JSON.stringify(A.allowedAgentIds)}`;

  const logs: string[] = [];
  const attempted: string[] = [];
  const a1Started = deferred();
  const releaseA1 = deferred();
  let a1Failed = false;
  const writer = new SwitchGuardWriter(dir, {
    epoch: "epoch-228a", pid: 4242, now: () => BASE, heartbeatThrottleMs: 30_000, autoRetry: false,
    log: (message) => logs.push(message),
    renameFn: async (from, to) => {
      const file = JSON.parse(await readFile(from, "utf8")) as SwitchGuardFile;
      const label = labelOf(file);
      attempted.push(label);
      if (label === labelA && !a1Failed) {
        a1Started.resolve();
        await releaseA1.promise;
        a1Failed = true;
        const error = new Error("no space left on device (synthetic ENOSPC)") as NodeJS.ErrnoException;
        error.code = "ENOSPC";
        throw error;
      }
      await rename(from, to);
    },
  });

  writer.update(P);
  await writer.flush();
  const path = join(dir, "switch-guard.json");
  const baseline = await readFile(path, "utf8");
  assert.equal((JSON.parse(baseline) as SwitchGuardFile).phase, "idle");
  assert.deepEqual(attempted, ["idle"]);

  // A 首写被阻塞；期间 B、再 A（内容相同）以及回退 P 只覆盖最新期望 #desired。
  writer.update(A);
  await a1Started.promise;
  writer.update(B);
  writer.update(A);
  writer.update(P);
  releaseA1.resolve();
  await writer.flush();

  // P 仍是被 confirmed 的磁盘基线；失败写未 rename，回退 P 无需再次写盘（无内容相等占位/无 ticket 补写）。
  assert.deepEqual(attempted, ["idle", labelA], "B 与第二份 A 从未落盘/尝试；失败写之后不重写已确认的 P 基线，无过期 active 残留");
  const finalRaw = await readFile(path, "utf8");
  assert.equal(finalRaw, baseline, "终态与之前持久 P 基线逐字节一致（无 ticket 占位/无过期中间态）");
  const final = JSON.parse(finalRaw) as SwitchGuardFile;
  assert.equal(final.active, false);
  assert.equal(final.phase, "idle");
  assert.equal(final.gateBlocked, false);
  assert.deepEqual(final.allowedAgentIds, []);
  assert.deepEqual(final.pendingResumeAgentIds, []);
  assert.equal(final.txId, null);
  assert.equal(final.quotaWaiting, false);
  assert.equal(logs.filter((line) => line.includes("switch-guard write failed")).length, 1, "ENOSPC warned once (non-fatal)");
  assert.equal(writer.status.failures, 1);
  await writer.dispose();
});
