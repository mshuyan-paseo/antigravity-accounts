/**
 * R240 D-A1：WinCred 正向邮箱缓存 TTL 120s、readEmail 并发单飞、写入/失效后零陈旧、
 * 常规 tick 读取有界等待（显式切号/写路径仍保留默认 10s 助手超时）。
 * 先红后绿：旧实现 15s TTL、无单飞、tick 读取可被 10s 超时拖住。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTickReadEmailReader } from "../index.server.ts";
import { WinCredError, WinCredService } from "../server/wincred.ts";
import * as wincredExports from "../server/wincred.ts";

// Named export arrives with the fix; fallback lets this regression run on the old baseline and fail behaviorally.
const TICK_EMAIL_READ_TIMEOUT_MS: number = (wincredExports as any).TICK_EMAIL_READ_TIMEOUT_MS ?? 10_000;

const BASE = 5_000_000;
const ACCOUNT_ID = "11111111-1111-1111-1111-111111111111";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("R240 D-A1: readEmail 正向缓存 TTL=120s——30s/119_999ms 仍命中，>=120_000ms 必须真实探测", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r240-ttl-"));
  try {
    let now = BASE;
    let reads = 0;
    const svc = new WinCredService({
      dataDir: dir,
      now: () => now,
      runner: {
        async run(_args, op) {
          if (op === "read") {
            reads += 1;
            return JSON.stringify({ status: "ok", email: "user@example.test" });
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });
    assert.equal(await svc.readEmail(), "user@example.test");
    assert.equal(reads, 1);
    // Old 15s TTL expired here and launched the helper again on every 30s tick.
    now += 30_000;
    assert.equal(await svc.readEmail(), "user@example.test");
    assert.equal(reads, 1, "30s (one normal tick) must be served from the 120s positive cache");
    now = BASE + 119_999;
    assert.equal(await svc.readEmail(), "user@example.test");
    assert.equal(reads, 1, "119_999ms is still inside the 120s freshness window");
    now = BASE + 120_000;
    assert.equal(await svc.readEmail(), "user@example.test");
    assert.equal(reads, 2, ">=120_000ms must perform a real helper read");
    now += 30_000;
    assert.equal(await svc.readEmail(), "user@example.test");
    assert.equal(reads, 2, "TTL restarts from the completed real read");
    // force:true always penetrates the positive cache.
    now += 1;
    assert.equal(await svc.readEmail({ force: true }), "user@example.test");
    assert.equal(reads, 3, "force must bypass the positive cache");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R240 D-A1: 并发 readEmail（含 force）共享同一在途 Promise——只拉起一次助手且结果一致", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r240-singleflight-"));
  try {
    let reads = 0;
    const gate = deferred<void>();
    const svc = new WinCredService({
      dataDir: dir,
      now: () => BASE,
      runner: {
        async run(_args, op) {
          if (op === "read") {
            reads += 1;
            await gate.promise;
            return JSON.stringify({ status: "ok", email: "concurrent@example.test" });
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });
    const p1 = svc.readEmail();
    const p2 = svc.readEmail({ force: true });
    const p3 = svc.readEmail();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(reads, 1, "concurrent callers must share one in-flight helper process");
    gate.resolve();
    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results, ["concurrent@example.test", "concurrent@example.test", "concurrent@example.test"]);
    assert.equal(reads, 1);
    // In-flight cleared after settlement: cached reads stay zero-helper, later expiry reads start a new single flight.
    assert.equal(await svc.readEmail(), "concurrent@example.test");
    assert.equal(reads, 1, "settled result must populate the positive cache and clear the in-flight slot");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R240 D-A1: 并发失败共享同一拒绝并只记一次失败退避，退避窗内不重复拉起助手", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r240-singleflight-fail-"));
  try {
    let reads = 0;
    let now = BASE;
    const gate = deferred<void>();
    const svc = new WinCredService({
      dataDir: dir,
      now: () => now,
      runner: {
        async run(_args, op) {
          if (op === "read") {
            reads += 1;
            await gate.promise;
            return JSON.stringify({ status: "unavailable" });
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });
    const p1 = svc.readEmail();
    const p2 = svc.readEmail();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(reads, 1);
    gate.resolve();
    const settled = await Promise.allSettled([p1, p2]);
    assert.deepEqual(settled.map((s) => s.status), ["rejected", "rejected"]);
    for (const s of settled) {
      assert.ok(s.status === "rejected" && s.reason instanceof WinCredError);
      assert.equal((s.reason as WinCredError).code, "UNAVAILABLE");
      assert.equal((s.reason as WinCredError).fromFailureCache, false, "a real failed probe is not a failure-cache hit");
    }
    assert.equal(reads, 1, "concurrent failures must not launch duplicate helpers");
    await assert.rejects(() => svc.readEmail(), (err: WinCredError) => err.code === "UNAVAILABLE" && err.fromFailureCache === true);
    assert.equal(reads, 1, "single failure is recorded once and respected by the existing backoff window");
    now += 15_000;
    await assert.rejects(() => svc.readEmail(), (err: WinCredError) => err.fromFailureCache === false);
    assert.equal(reads, 2, "existing first backoff step 15s still retries for real");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R240 D-A1: writeAccount 立即失效并刷新邮箱缓存；写入前已发出的旧读取返回后也不得污染新缓存", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r240-write-invalidate-"));
  try {
    let storedEmail = "first@example.test";
    let reads = 0;
    const staleReadGate = deferred<void>();
    const svc = new WinCredService({
      dataDir: dir,
      now: () => BASE,
      runner: {
        async run(args, op) {
          if (op === "read") {
            reads += 1;
            return JSON.stringify({ status: "ok", email: storedEmail });
          }
          if (op === "write") {
            assert.equal(args[0], "write");
            storedEmail = "second@example.test";
            return JSON.stringify({ status: "verified" });
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });
    // Normal cached read then write: post-write forced refresh must surface the new account immediately.
    assert.equal(await svc.readEmail(), "first@example.test");
    assert.equal(reads, 1);
    await svc.writeAccount(join(dir, "acct.json"), ACCOUNT_ID);
    assert.equal(reads, 2, "writeAccount verified must force a fresh readEmail after invalidating");
    assert.equal(await svc.readEmail(), "second@example.test");
    assert.equal(reads, 2, "the post-write refresh populated the cache with the new email");

    // Stale in-flight read started before the write must not overwrite the post-write cache when it finally resolves.
    let svc2Reads = 0;
    const svc2 = new WinCredService({
      dataDir: dir,
      now: () => BASE,
      runner: {
        async run(_args, op) {
          if (op === "read") {
            svc2Reads += 1;
            const call = svc2Reads;
            const observed = storedEmail;
            if (call === 1) {
              await staleReadGate.promise;
              return JSON.stringify({ status: "ok", email: observed });
            }
            return JSON.stringify({ status: "ok", email: storedEmail });
          }
          if (op === "write") {
            storedEmail = "third@example.test";
            return JSON.stringify({ status: "verified" });
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });
    const stalePending = svc2.readEmail();
    await new Promise<void>((resolve) => setImmediate(resolve));
    // While the first read is still in flight, switch/write the credential.
    await svc2.writeAccount(join(dir, "acct.json"), ACCOUNT_ID);
    assert.equal(svc2Reads, 2, "writeAccount invalidates and performs its own fresh post-write read");
    assert.equal(await svc2.readEmail(), "third@example.test");
    assert.equal(svc2Reads, 2, "post-write cache serves the new account without touching the stale in-flight read");
    staleReadGate.resolve();
    assert.equal(await stalePending, "second@example.test", "the old caller receives its own completed observation");
    assert.equal(await svc2.readEmail(), "third@example.test", "a pre-write in-flight result must never repopulate the cache after invalidation");
    assert.equal(svc2Reads, 2);

    // A read started WHILE writeAccount is still writing the new credential must be detached when the write
    // completes, so the forced post-write refresh cannot join that old-credential observation.
    let current = "before@example.test";
    let svc3Reads = 0;
    const writeGate = deferred<void>();
    const writeStarted = deferred<void>();
    const duringReadGate = deferred<void>();
    const svc3 = new WinCredService({
      dataDir: dir,
      now: () => BASE,
      runner: {
        async run(_args, op) {
          if (op === "write") {
            writeStarted.resolve();
            await writeGate.promise;
            current = "after@example.test";
            return JSON.stringify({ status: "verified" });
          }
          if (op === "read") {
            svc3Reads += 1;
            const call = svc3Reads;
            const observed = current;
            if (call === 1) await duringReadGate.promise;
            return JSON.stringify({ status: "ok", email: observed });
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });
    const writePending = svc3.writeAccount(join(dir, "acct.json"), ACCOUNT_ID);
    await writeStarted.promise;
    const duringWriteRead = svc3.readEmail();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(svc3Reads, 1);
    writeGate.resolve();
    // Let writeAccount finish the helper write and reach its forced refresh; the old read is still pending.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    duringReadGate.resolve();
    await writePending;
    assert.equal(current, "after@example.test");
    assert.equal(svc3Reads, 2, "write completion rotates epoch again and the forced refresh launches its own probe against the new credential");
    assert.equal(await svc3.readEmail(), "after@example.test");
    assert.equal(await duringWriteRead, "before@example.test", "the during-write caller keeps its own completed observation");
    assert.equal(await svc3.readEmail(), "after@example.test", "a read raced during the write must never repopulate stale cache after completion");
    assert.equal(svc3Reads, 2, "late during-write observation leaves the post-write positive cache intact");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R240 D-A1: invalidateCache 立即脱离旧在途读取，新读取不被旧结果覆盖", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r240-invalidate-flight-"));
  try {
    let reads = 0;
    let value = "old@example.test";
    const gate = deferred<void>();
    const svc = new WinCredService({
      dataDir: dir,
      now: () => BASE,
      runner: {
        async run(_args, op) {
          if (op === "read") {
            reads += 1;
            const call = reads;
            const observed = value;
            if (call === 1) await gate.promise;
            return JSON.stringify({ status: "ok", email: observed });
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });
    const oldRead = svc.readEmail();
    await new Promise<void>((resolve) => setImmediate(resolve));
    value = "new@example.test";
    svc.invalidateCache();
    assert.equal(await svc.readEmail({ force: false }), "new@example.test", "invalidateCache detaches the stale in-flight read; next read starts fresh");
    assert.equal(reads, 2);
    gate.resolve();
    assert.equal(await oldRead, "old@example.test");
    assert.equal(await svc.readEmail(), "new@example.test", "late stale completion must not overwrite the newer cache");
    assert.equal(reads, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R240 D-A1: 常规 tick 等待上界收敛（3s）且超时不拖住调用方，显式 force 仍默认穿透实测", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r240-tick-timeout-"));
  try {
    const never = deferred<string>();
    let reads = 0;
    const svc = new WinCredService({
      dataDir: dir,
      now: () => BASE,
      runner: {
        async run(_args, op) {
          if (op === "read") {
            reads += 1;
            return never.promise;
          }
          return JSON.stringify({ status: "ok", pids: [] });
        },
      },
    });
    assert.ok(TICK_EMAIL_READ_TIMEOUT_MS > 0 && TICK_EMAIL_READ_TIMEOUT_MS < 10_000, "tick read bound must be strictly below the 10s helper timeout");
    // The REAL production tick reader wired to the same real WinCredService whose helper is hanging.
    const reader = createTickReadEmailReader((options) => svc.readEmail(options));
    const errors: string[] = [];
    const infos: string[] = [];
    const originalError = console.error;
    const originalInfo = console.info;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    console.info = (...args: unknown[]) => { infos.push(args.map(String).join(" ")); };
    try {
      const started = performance.now();
      // Actually await the hanging reader: it must return within the real 3s tick bound with the prior email.
      const kept = await reader("prior@example.test");
      const elapsedMs = performance.now() - started;
      assert.equal(kept, "prior@example.test", "a timed-out tick must keep the previous active email");
      assert.ok(elapsedMs >= TICK_EMAIL_READ_TIMEOUT_MS - 100, `tick must wait up to its real bound before giving up (elapsed=${Math.round(elapsedMs)}ms)`);
      assert.ok(elapsedMs < 5_000, `tick must not be stuck for the 10s helper timeout (elapsed=${Math.round(elapsedMs)}ms)`);
      assert.equal(errors.length, 1, "one timed-out tick logs exactly one timeout error");
      assert.ok(errors[0]!.includes("tick readEmail failed"), "keeps the actionable tick error prefix");
      assert.ok(errors[0]!.includes("stage=timeout action=read timeout=3000ms"), `error carries the converged timeout diagnostic: ${errors[0]}`);
      assert.equal(infos.length, 0, "a timeout is not a recovery");
      assert.equal(reads, 1, "the hanging helper was launched exactly once");
      // The timeout must not poison either cache: the underlying single flight is still pending (no positive cache),
      // and a direct caller with a tiny wait still gets a real wait timeout rather than a cached old email/failure-cache hit.
      await assert.rejects(() => svc.readEmail({ timeoutMs: 30 }), (err: WinCredError) => {
        assert.equal(err.code, "UNAVAILABLE");
        assert.equal(err.fromFailureCache, false, "tick wait timeout must not be recorded as a helper failure-cache hit");
        assert.match(err.message, /stage=timeout action=read timeout=30ms/);
        return true;
      });
      assert.equal(reads, 1, "bounded waits still share the same one in-flight helper process");
      // Explicit force joins the same in-flight probe and completes when the real helper finally answers.
      never.resolve(JSON.stringify({ status: "ok", email: "recovered@example.test" }));
      assert.equal(await svc.readEmail({ force: true }), "recovered@example.test");
      assert.equal(reads, 1, "tick timeout must not cause a duplicate helper launch; force joins the same in-flight result");
      // Only now is the positive cache populated from the real completion; the next tick recovers and logs exactly once.
      assert.equal(await reader("prior@example.test"), "recovered@example.test");
      assert.equal(reads, 1, "recovered email is served by the positive cache without another helper launch");
      assert.equal(errors.length, 1, "recovery adds no timeout error");
      assert.equal(infos.length, 1, "the next successful tick emits exactly one recovery log");
      assert.ok(infos[0]!.includes("tick readEmail recovered after 1 consecutive failure"));
    } finally {
      console.error = originalError;
      console.info = originalInfo;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
