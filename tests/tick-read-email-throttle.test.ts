// AG-01（派单 134-C）：tick readEmail 失败日志节流门回归。
// 行为级：createTickReadEmailReader 驱动真实 WinCredService（持续 UNAVAILABLE 替身 + 可控时钟），
// 模拟连续 25 个 tick 失败 + 恢复成功 + 再次失败；断言仅首条与每第 10 条实际探测失败输出
// console.error（退避缓存命中静默沿用 activeEmail），恢复输出 1 条 console.info 并清零计数。
// 接线级：runTick 必须经该节流门读取 activeEmail（contribute() 无法在单测安全实例化，
// 沿用本仓 source-structure wiring 惯例，见 unhandled-rejection-wiring.test.ts）。
// 旧代码：导出缺失（行为红）+ tick 裸 console.error 每 tick 刷屏（接线红）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import { WinCredService } from "../server/wincred.ts";

const BASE = 1_000_000;

function makeFailingService(dir: string, clock: { now: number }, backoffMs?: readonly number[]) {
  const state = { probes: 0, mode: "fail" as "fail" | "ok" };
  const svc = new WinCredService({
    dataDir: dir,
    now: () => clock.now,
    ...(backoffMs ? { readFailureBackoffMs: backoffMs } : {}),
    runner: {
      async run(_args, op) {
        if (op === "read") {
          state.probes += 1;
          return state.mode === "fail"
            ? JSON.stringify({ status: "unavailable" })
            : JSON.stringify({ status: "ok", email: "user@example.test" });
        }
        return JSON.stringify({ status: "ok", pids: [] });
      },
    },
  });
  return { svc, state };
}

test("AG-01-B2 wiring: runTick 经节流门读取 activeEmail，退避缓存命中静默、首条+每第10条 error、恢复 1 条 info", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  assert.ok(/export function createTickReadEmailReader/.test(source), "节流门工厂必须导出供确定性回归");
  const tickStart = source.indexOf("async function runTick");
  assert.ok(tickStart >= 0);
  const tickEnd = source.indexOf("const liveSessions", tickStart);
  const tickRegion = source.slice(tickStart, tickEnd);
  assert.ok(/readActiveEmailForTick\(activeEmail\)/.test(tickRegion), "tick 必须经节流门读取而非裸 readEmail+console.error");
  assert.ok(!tickRegion.includes('tick readEmail failed:'), "tick 区域不再保留每 tick 刷屏的裸 console.error");
  const factoryStart = source.indexOf("export function createTickReadEmailReader");
  const factoryRegion = source.slice(factoryStart, source.indexOf("\nexport ", factoryStart + 10));
  assert.ok(/fromFailureCache/.test(factoryRegion), "缓存命中必须静默沿用 activeEmail");
  assert.ok(/% 10/.test(factoryRegion), "实际探测失败仅首条+每第 10 条输出");
  assert.ok(/tick readEmail recovered/.test(factoryRegion), "恢复必须输出 1 条脱敏 info 并清零计数");
});

test("AG-01-B2 behavior: 默认退避下 25 tick 仅首条 error、缓存命中零日志，恢复 1 条 info 清零后再败重新首条", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ag01-tick-throttle-"));
  try {
    const { createTickReadEmailReader } = await import("../index.server.ts");
    const clock = { now: BASE };
    const { svc, state } = makeFailingService(dir, clock);
    const reader = createTickReadEmailReader((options) => svc.readEmail(options));
    const errors: string[] = [];
    const infos: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    t.mock.method(console, "info", (...args: unknown[]) => { infos.push(args.map(String).join(" ")); });

    for (let i = 0; i < 25; i += 1) {
      const probesBefore = state.probes;
      const errorsBefore = errors.length;
      const kept = await reader("prior@example.test");
      assert.equal(kept, "prior@example.test", "失败 tick 沿用既有 activeEmail");
      if (state.probes === probesBefore) {
        assert.equal(errors.length, errorsBefore, "退避缓存命中期间绝不刷日志");
      }
      clock.now += 30_000;
    }
    assert.ok(state.probes <= 8, "实际探测次数有界");
    assert.equal(errors.length, 1, "25 tick（6 次实际探测失败）仅首条 error");
    assert.equal(infos.length, 0, "持续失败期间零恢复日志");
    assert.ok(errors[0]!.includes("tick readEmail failed"), "保留可行动诊断前缀");

    // 恢复：越过退避窗后探测成功 → 恰好 1 条恢复 info，计数清零。
    state.mode = "ok";
    clock.now = BASE + 900_000;
    assert.equal(await reader("prior@example.test"), "user@example.test");
    assert.equal(infos.length, 1, "恢复输出恰好 1 条 info");
    assert.ok(infos[0]!.includes("tick readEmail recovered"), "恢复日志前缀");
    assert.equal(errors.length, 1, "恢复不追加 error");

    // 再次失败：重新从首条开始。
    state.mode = "fail";
    // R240 D-A1: positive cache TTL is 120s; still cached at 119_999ms, real failure only at >=120_000ms.
    clock.now += 119_999;
    assert.equal(await reader("user@example.test"), "user@example.test");
    assert.equal(errors.length, 1, "120s 成功缓存内不重复探测、不新增 error");
    clock.now += 1; // 累计 120_000ms：TTL 到期真实探测失败
    assert.equal(await reader("user@example.test"), "user@example.test");
    assert.equal(errors.length, 2, "恢复后再失败重新输出首条 error");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AG-01-B2 threshold: 零退避注入下 25 次实际探测失败仅第 1/10/20 条 error 且附累计次数，恢复清零", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ag01-tick-threshold-"));
  try {
    const { createTickReadEmailReader } = await import("../index.server.ts");
    const clock = { now: BASE };
    // readFailureBackoffMs:[0] → 每 tick 真实探测（确定性触发第 10/20 条阈值）。
    const { svc, state } = makeFailingService(dir, clock, [0]);
    const reader = createTickReadEmailReader((options) => svc.readEmail(options));
    const errors: string[] = [];
    const infos: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    t.mock.method(console, "info", (...args: unknown[]) => { infos.push(args.map(String).join(" ")); });

    for (let i = 0; i < 25; i += 1) {
      await reader("prior@example.test");
      clock.now += 30_000;
    }
    assert.equal(state.probes, 25, "零退避注入下每 tick 真实探测");
    assert.equal(errors.length, 3, "25 连败仅首条+第 10+第 20 条 error");
    assert.ok(errors[0]!.includes("consecutive failures: 1"), "首条附累计次数 1");
    assert.ok(errors[1]!.includes("consecutive failures: 10"), "第 10 条附累计次数 10");
    assert.ok(errors[2]!.includes("consecutive failures: 20"), "第 20 条附累计次数 20");

    state.mode = "ok";
    clock.now += 16_000;
    await reader("prior@example.test");
    assert.equal(infos.length, 1, "恢复恰好 1 条 info");
    assert.ok(infos[0]!.includes("25"), "恢复日志携带此前连续失败次数");

    state.mode = "fail";
    // R240 D-A1: 120s positive cache; 119_999ms remains cached without a probe, >=120_000ms probes and fails.
    clock.now += 119_999;
    assert.equal(await reader("user@example.test"), "user@example.test");
    assert.equal(errors.length, 3, "120s 成功缓存内不追加 error");
    clock.now += 1;
    await reader("user@example.test");
    assert.equal(errors.length, 4, "清零后再失败重新首条");
    assert.ok(errors[3]!.includes("consecutive failures: 1"), "新失败 streak 从 1 重新计数");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
