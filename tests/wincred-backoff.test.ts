// AG-01（派单 134-C，audit-133-g1 必修）：WinCred 读取持续失败的有界指数退避 + switch-guard
// 连续写失败节流。先红后绿：旧代码 readEmail 失败无负缓存（25 tick 拉起 25 次助手）、
// switch-guard 每次写失败都刷 warn（25 连败 25 条）。替身忠实于真实 WinCredRunner JSON 协议
// （status=unavailable → WinCredError UNAVAILABLE，模拟公司-笔记本 Session 0 win32=1312）。
// 断言消息一律静态文案，绝不回显原始主目录/凭据样文本。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deriveSwitchGuardState, SwitchGuardWriter } from "../server/switch-guard.ts";
import { WinCredError, WinCredService } from "../server/wincred.ts";

const BASE = 1_000_000;

test("AG-01-B1: readEmail 持续 UNAVAILABLE——25 次 30s 间隔内助手拉起有界（≤8），force 穿透，成功与 invalidateCache 重置退避", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag01-wincred-backoff-"));
  try {
    let now = BASE;
    let probes = 0;
    let mode: "fail" | "ok" = "fail";
    const svc = new WinCredService({
      dataDir: dir,
      now: () => now,
      runner: {
        async run(_args, op) {
          if (op === "read") {
            probes += 1;
            return mode === "fail"
              ? JSON.stringify({ status: "unavailable" })
              : JSON.stringify({ status: "ok", email: "user@example.test" });
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });

    // 25 个 tick（30s 间隔）持续 UNAVAILABLE：旧代码每 tick 必拉起助手（25 次）→ 红。
    let cacheHits = 0;
    for (let i = 0; i < 25; i += 1) {
      const before = probes;
      await assert.rejects(
        () => svc.readEmail({ force: false }),
        (err: WinCredError) => {
          assert.ok(err instanceof WinCredError, "失败仍为 WinCredError 实例");
          assert.equal(err.code, "UNAVAILABLE", "保留原错误类型 code");
          if (probes === before) {
            cacheHits += 1;
            assert.equal(err.fromFailureCache, true, "退避窗内命中必须带只读 fromFailureCache 标记");
          }
          return true;
        },
      );
      now += 30_000;
    }
    assert.ok(probes <= 8, "持续失败时助手拉起次数必须有界（默认退避表下 25 tick 至多 8 次）");
    assert.ok(probes >= 2, "退避不是永久熔断：窗口到期仍真实探测");
    assert.ok(cacheHits >= 15, "多数 tick 应命中失败负缓存而非拉起助手");

    // force:true 始终穿透退避窗实测。
    const beforeForce = probes;
    await assert.rejects(() => svc.readEmail({ force: true }), (err: WinCredError) => err.code === "UNAVAILABLE");
    assert.equal(probes, beforeForce + 1, "force 必须穿透退避窗真实拉起");

    // 首次恢复成功：清零退避；随后再失败从退避表首档重新开始。
    mode = "ok";
    now = BASE + 1_200_000; // 越过任何 nextRetryAt（force 探测失败也计入退避，窗口已延长）
    assert.equal(await svc.readEmail({ force: false }), "user@example.test");
    mode = "fail";
    // R240 D-A1: successful positive cache TTL is 120s. Still cached at 119_999ms, real probe only at >=120_000ms.
    now += 119_999;
    const afterRecovery = probes;
    assert.equal(await svc.readEmail({ force: false }), "user@example.test");
    assert.equal(probes, afterRecovery, "120s TTL 内成功缓存仍命中，不得拉起助手");
    now += 1; // 累计 120_000ms：成功缓存 TTL 到期，必须真实探测
    await assert.rejects(() => svc.readEmail({ force: false }), (err: WinCredError) => err.code === "UNAVAILABLE");
    assert.equal(probes, afterRecovery + 1);
    const immediate = probes;
    await assert.rejects(
      () => svc.readEmail({ force: false }),
      (err: WinCredError) => err.fromFailureCache === true,
    );
    assert.equal(probes, immediate, "恢复后再失败必须重新进入退避（首档 15s 内不拉起）");

    // invalidateCache() 立即清空失败退避状态。
    svc.invalidateCache();
    const beforeInvalidate = probes;
    await assert.rejects(() => svc.readEmail({ force: false }), (err: WinCredError) => err.code === "UNAVAILABLE");
    assert.equal(probes, beforeInvalidate + 1, "invalidateCache 后必须立即重新探测");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AG-01-W3: switch-guard 连续 25 次写失败仅首条+每第 10 条 warn，写入成功清零并输出 1 条恢复提示", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag01-guard-throttle-"));
  try {
    const logs: string[] = [];
    let failRemaining = 25;
    const writer = new SwitchGuardWriter(dir, {
      epoch: "e", pid: 1, now: () => BASE, log: (m) => logs.push(m), autoRetry: false,
      renameFn: async (from, to) => {
        if (failRemaining > 0) {
          failRemaining -= 1;
          const err = new Error("disk full secret@example.test");
          (err as NodeJS.ErrnoException).code = "ENOSPC";
          throw err;
        }
        const { rename } = await import("node:fs/promises");
        await rename(from, to);
      },
    });
    const state = (txId: string) => deriveSwitchGuardState({
      txId, allowedAgentIds: [], isResuming: false, pendingResumeAgentIds: [],
    });

    // 25 次内容各异的真实写失败：旧代码每次一条 warn（25 条）→ 红。
    for (let i = 0; i < 25; i += 1) {
      writer.update(state(`t${i}`));
      await writer.flush(); // 绝不抛出
    }
    const warns = () => logs.filter((l) => l.includes("switch-guard write failed"));
    assert.equal(warns().length, 3, "25 连败仅首条+第 10+第 20 条 warn");
    assert.ok(warns().every((l) => !l.includes("secret@example.test")), "warn 保持脱敏");
    assert.ok(warns()[0]!.includes("x1") || warns()[0]!.includes(": 1"), "首条附累计失败次数");

    // 写入成功：清零计数并输出 1 条恢复提示。
    writer.update(state("t-ok"));
    await writer.flush();
    const recoveries = logs.filter((l) => l.includes("switch-guard write recovered"));
    assert.equal(recoveries.length, 1, "成功后恰好 1 条恢复提示");
    assert.equal(warns().length, 3, "成功不追加失败 warn");

    // 再次失败：重新从首条开始。
    failRemaining = 1;
    writer.update(state("t-again"));
    await writer.flush();
    assert.equal(warns().length, 4, "恢复后再失败重新输出首条 warn");
    await writer.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
