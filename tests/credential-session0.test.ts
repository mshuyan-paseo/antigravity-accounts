// 派单 152-B（R59/R60）：Windows Session 0 无桌面会话下 WinCred win32=1312 的结构化识别。
// 先红后绿：旧实现丢弃助手 stderr 中的 win32 诊断，把 1312 与普通 UNAVAILABLE 一样处理，
// 没有结构化状态/快照字段，也没有凭据动作守卫。全部替身只返回合成协议文本，不接触真实凭据。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTickReadEmailReader } from "../index.server.ts";
import { snapshotSchema } from "../shared/contracts.ts";
import { WinCredError, WinCredService } from "../server/wincred.ts";

const BASE = 1_000_000;
const WIN32_1312_STDERR = "credential-helper win32 Win32Exception win32=1312";
const EXPECTED_MESSAGE = "Paseo 正运行在没有桌面的后台会话，Windows 不允许读取登录凭据。请在这台电脑的桌面上退出并重新打开 Paseo。";

type Mode = "session0" | "unavailable" | "win32-5" | "win32-13120" | "win32-leading-zero" | "unstructured-1312" | "ok" | "not-found" | "noise-ok" | "write-unknown";

function makeFake(dir: string, initial: { now?: number; mode?: Mode } = {}) {
  const clock = { now: initial.now ?? BASE };
  const state = { probes: 0, writes: 0, mode: (initial.mode ?? "session0") as Mode };
  const reply = (status: string, extra: Record<string, unknown> = {}) => JSON.stringify({ status, ...extra });
  const svc = new WinCredService({
    dataDir: dir,
    now: () => clock.now,
    runner: {
      async run(args, op) {
        if (op === "write" || args[0] === "write") {
          state.writes += 1;
          if (state.mode === "write-unknown") {
            return { stdout: reply("unknown-result"), stderr: WIN32_1312_STDERR };
          }
          if (state.mode === "session0") return { stdout: reply("unavailable"), stderr: WIN32_1312_STDERR };
          return reply("verified");
        }
        if (op !== "read") return reply("ok", { pids: [] });
        state.probes += 1;
        switch (state.mode) {
          case "session0":
            return { stdout: reply("unavailable"), stderr: WIN32_1312_STDERR };
          case "unavailable":
            return reply("unavailable");
          case "win32-5":
            return { stdout: reply("unavailable"), stderr: "credential-helper win32 Win32Exception win32=5" };
          case "win32-13120":
            return { stdout: reply("unavailable"), stderr: "credential-helper win32 Win32Exception win32=13120" };
          case "win32-leading-zero":
            return { stdout: reply("unavailable"), stderr: "credential-helper win32 Win32Exception win32=01312" };
          case "unstructured-1312":
            return { stdout: reply("unavailable"), stderr: "random text win32=1312 with a token syntheticBearer123" };
          case "noise-ok":
            return { stdout: reply("ok", { email: "user@example.test" }), stderr: WIN32_1312_STDERR };
          case "not-found":
            return reply("not-found");
          default:
            return reply("ok", { email: "user@example.test" });
        }
      },
    },
  });
  return { svc, state, clock };
}

function accessOf(svc: WinCredService): any {
  return (svc as any).credentialAccess;
}

test("R59-P1/R59-S1: 真实助手 stderr win32=1312 + status=unavailable 被识别为独立结构化错误，重启新实例同样识别", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r59-session0-"));
  try {
    const first = makeFake(dir);
    await assert.rejects(() => first.svc.readEmail({ force: true }), (err: any) => {
      assert.ok(err instanceof WinCredError, "仍是 WinCredError");
      assert.equal(err.code, "SESSION0_UNAVAILABLE", "1312 是独立结构化错误码而非普通 UNAVAILABLE");
      assert.equal(err.win32Code, 1312, "保留结构化 win32 错误码");
      assert.match(err.message, /win32=1312/);
      return true;
    });
    assert.deepEqual(accessOf(first.svc), { status: "session0-unavailable", win32Code: 1312 });
    // 重启（全新实例、全新 dataDir 状态）首次强制读取仍为 1312：立刻结构化阻塞。
    const second = makeFake(dir);
    await assert.rejects(() => second.svc.readEmail({ force: true }), (err: any) => err.code === "SESSION0_UNAVAILABLE" && err.win32Code === 1312);
    assert.deepEqual(accessOf(second.svc), { status: "session0-unavailable", win32Code: 1312 });
    // 可读后新实例在首档退避到期自动探测并解除（无需 invalidate/force 或用户操作）。
    second.state.mode = "ok";
    second.clock.now += 15_000;
    assert.equal(await second.svc.readEmail({ force: false }), "user@example.test");
    assert.equal(accessOf(second.svc), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R59-E1/E2/B2: 未登录、偶发读取失败、其他 win32/畸形诊断/status=ok 噪声均不得套用 1312 状态", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r59-distinct-"));
  try {
    const { svc, state } = makeFake(dir, { mode: "not-found" });
    assert.equal(await svc.readEmail({ force: true }), null, "not-found 是未登录而非错误");
    assert.equal(accessOf(svc), undefined, "未登录不进入结构化阻塞");

    for (const mode of ["unavailable", "win32-5", "win32-13120", "win32-leading-zero", "unstructured-1312"] as const) {
      state.mode = mode;
      await assert.rejects(() => svc.readEmail({ force: true }), (err: any) => {
        assert.ok(err instanceof WinCredError);
        assert.equal(err.code, "UNAVAILABLE", `${mode} 仍为普通 UNAVAILABLE`);
        assert.notEqual(err.code, "SESSION0_UNAVAILABLE");
        assert.equal(err.win32Code, undefined, `${mode} 不携带 1312 结构化码`);
        assert.ok(!err.message.includes("syntheticBearer123"), "原始 stderr 噪声不得进入错误文本");
        return true;
      });
      assert.equal(accessOf(svc), undefined, `${mode} 不得标记为 session0 阻塞`);
    }

    state.mode = "noise-ok";
    assert.equal(await svc.readEmail({ force: true }), "user@example.test", "成功读取不受 stderr 噪声影响");
    assert.equal(accessOf(svc), undefined, "成功结果绝不标记阻塞");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R60-E1/E2/S2 + R59-P1 write: 动作守卫只拦凭据依赖动作；阻塞时强制探测成功即放行，仍 1312 给同一中文原因，其他错误原样透传", async () => {
  const mod: any = await import("../server/credential-access.ts");
  assert.equal(mod.CREDENTIAL_SESSION0_MESSAGE, EXPECTED_MESSAGE, "固定提示文案逐字一致");
  const credentialActions = ["switch", "retry", "remove", "authorize", "submit-authorization", "complete-authorization", "skip-recovery", "reload-session"];
  const safeActions = ["refresh", "recheck", "cancel", "cancel-authorization", "set-auto-switch", "set-auto-continue", "retry-resume"];
  for (const action of credentialActions) assert.equal(mod.requiresCredentialAccess(action), true, `${action} 需要凭据`);
  for (const action of safeActions) assert.equal(mod.requiresCredentialAccess(action), false, `${action} 不应被凭据守卫拦截`);

  const blocked = { status: "session0-unavailable", win32Code: 1312 };
  assert.equal(mod.isCredentialSession0Blocked(blocked), true);
  assert.equal(mod.isCredentialSession0Blocked(undefined), false);
  assert.equal(mod.isCredentialSession0Blocked({ status: "read-failed" }), false);

  let probes = 0;
  await mod.guardCredentialDependentAction("refresh", blocked, async () => { probes += 1; });
  assert.equal(probes, 0, "非凭据动作不触发探测");
  await mod.guardCredentialDependentAction("switch", undefined, async () => { probes += 1; });
  assert.equal(probes, 0, "未处于 1312 阻塞时不额外探测");

  await assert.rejects(
    () => mod.guardCredentialDependentAction("switch", blocked, async () => {
      probes += 1;
      throw new WinCredError("SESSION0_UNAVAILABLE", "stage=parse action=read exit=0 status=unavailable diagnostic=" + WIN32_1312_STDERR, { win32Code: 1312 });
    }),
    (err: any) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, EXPECTED_MESSAGE, "手动切换等服务端给出同一固定原因");
      assert.ok(!err.message.includes("stage=parse") && !err.message.includes("WinCred error"), "不暴露底层诊断");
      return true;
    },
  );
  assert.equal(probes, 1);
  await assert.rejects(
    () => mod.guardCredentialDependentAction("authorize", blocked, async () => { throw new WinCredError("UNAVAILABLE", "stage=exit action=read timeout=10000ms"); }),
    (err: any) => err instanceof WinCredError && err.code === "UNAVAILABLE" && err.message.includes("timeout=10000ms"),
    "其他真实错误不得被映射成 1312 提示",
  );
  const mapped: any = mod.credentialSession0Error(new WinCredError("SESSION0_UNAVAILABLE", "diagnostic=" + WIN32_1312_STDERR, { win32Code: 1312 }));
  assert.equal(mapped?.message, EXPECTED_MESSAGE);
  assert.equal(mod.credentialSession0Error(new WinCredError("UNAVAILABLE", "timeout")), undefined);
  assert.equal(mod.credentialSession0Error(new Error("ENOENT")), undefined);

  // 与真实 WinCredService 状态机串联：阻塞状态下的强制探测仍失败→中文原因；凭据恢复后同一守卫自动放行并清状态。
  const dir = await mkdtemp(join(tmpdir(), "r59-guard-"));
  try {
    const { svc, state } = makeFake(dir, { mode: "session0" });
    await assert.rejects(() => svc.readEmail({ force: true }), (e: any) => e.code === "SESSION0_UNAVAILABLE");
    assert.deepEqual(svc.credentialAccess, blocked);
    await assert.rejects(
      () => mod.guardCredentialDependentAction("switch", svc.credentialAccess, () => svc.readEmail({ force: true })),
      (err: any) => err.message === EXPECTED_MESSAGE,
    );
    state.mode = "ok";
    await mod.guardCredentialDependentAction("switch", svc.credentialAccess, () => svc.readEmail({ force: true }));
    assert.equal(svc.credentialAccess, undefined, "强制探测成功自动解除阻塞，陈旧的阻塞标记不再卡死操作");

    // 写入路径命中 1312 同样结构化；unknown-result 这种写入结果不确定错误不得冒用“无法读取凭据”。
    const accountPath = process.platform === "win32" ? "C:\\temp\\account.json" : "/tmp/account.json";
    state.mode = "session0";
    await assert.rejects(
      () => svc.writeAccount(accountPath, "11111111-1111-1111-1111-111111111111"),
      (err: any) => err instanceof WinCredError && err.code === "SESSION0_UNAVAILABLE" && err.win32Code === 1312,
    );
    assert.deepEqual(svc.credentialAccess, blocked);
    svc.invalidateCache();
    state.mode = "write-unknown";
    await assert.rejects(() => svc.writeAccount(accountPath, "11111111-1111-1111-1111-111111111111"), (err: any) => err.code === "UNKNOWN_RESULT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R59-B1: 结构化 1312 沿用现有退避与日志节流——25 tick 有界探测、缓存命中保留结构化码且静默、恢复 1 条 info 清零后再败首条", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "r59-backoff-"));
  try {
    const { svc, state, clock } = makeFake(dir, { mode: "session0" });
    const reader = createTickReadEmailReader((options) => svc.readEmail(options));
    const errors: string[] = [];
    const infos: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
    t.mock.method(console, "info", (...args: unknown[]) => { infos.push(args.map(String).join(" ")); });

    let cacheHits = 0;
    for (let i = 0; i < 25; i += 1) {
      const before = state.probes;
      const kept = await reader("prior@example.test");
      assert.equal(kept, "prior@example.test", "失败 tick 沿用既有 activeEmail 缓存");
      if (state.probes === before) cacheHits += 1;
      assert.deepEqual(accessOf(svc), { status: "session0-unavailable", win32Code: 1312 }, "每次 tick 后仍保持结构化阻塞");
      clock.now += 30_000;
    }
    assert.ok(state.probes <= 8, `25 tick 实际探测有界（实为 ${state.probes}）`);
    assert.ok(state.probes >= 2, "退避不是永久熔断");
    assert.ok(cacheHits >= 15, `多数 tick 命中失败负缓存（实为 ${cacheHits}）`);
    assert.equal(errors.length, 1, "25 tick 仅首条实际探测失败输出 error");
    assert.ok(errors[0]!.includes("tick readEmail failed") && errors[0]!.includes("SESSION0_UNAVAILABLE") && errors[0]!.includes("win32=1312"));
    assert.equal(infos.length, 0);

    // 缓存命中错误必须仍是带 fromFailureCache 的 SESSION0_UNAVAILABLE（结构化状态不被缓存降级成普通失败）。
    const beforeCacheProbe = state.probes;
    await assert.rejects(() => svc.readEmail({ force: false }), (err: any) => {
      assert.ok(err instanceof WinCredError);
      assert.equal(err.code, "SESSION0_UNAVAILABLE");
      assert.equal(err.win32Code, 1312);
      assert.equal(err.fromFailureCache, true);
      return true;
    });
    assert.equal(state.probes, beforeCacheProbe, "退避窗内缓存命中不拉起助手");
    assert.deepEqual(accessOf(svc), { status: "session0-unavailable", win32Code: 1312 });

    // 自动恢复：时间推进后下一次真实探测成功 → 状态自动清空 + 恰好 1 条恢复 info，无需用户操作。
    state.mode = "ok";
    clock.now = BASE + 1_200_000;
    assert.equal(await reader("prior@example.test"), "user@example.test");
    assert.equal(accessOf(svc), undefined);
    assert.equal(infos.length, 1);
    assert.ok(infos[0]!.includes("tick readEmail recovered"));
    assert.equal(errors.length, 1);

    // 恢复后再失败：重新从首条开始并再次结构化阻塞。
    state.mode = "session0";
    // R240 D-A1: 120s positive cache. 119_999ms still serves the recovered email without probing.
    clock.now += 119_999;
    assert.equal(await reader("user@example.test"), "user@example.test");
    assert.equal(errors.length, 1, "120s 成功缓存内不探测、不新增错误日志");
    assert.equal(infos.length, 1, "缓存命中不是新的恢复事件");
    assert.equal(accessOf(svc), undefined);
    clock.now += 1; // 累计 120_000ms：TTL 到期后的真实探测失败才重新进入结构化阻塞
    assert.equal(await reader("user@example.test"), "user@example.test");
    assert.equal(errors.length, 2);
    assert.deepEqual(accessOf(svc), { status: "session0-unavailable", win32Code: 1312 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R240/R59-S2/R59-E3: 可读→1312→可读——120s 成功缓存内不误报，TTL 到期实际失败才阻塞，实际成功自动清除，非 1312 实际错误不冒用提示", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r59-transition-"));
  try {
    const { svc, state, clock } = makeFake(dir, { mode: "ok" });
    assert.equal(await svc.readEmail({ force: false }), "user@example.test");
    assert.equal(accessOf(svc), undefined);

    state.mode = "session0";
    clock.now += 119_999; // R240 D-A1：成功缓存 TTL(120s) 内：不探测、不误报。
    assert.equal(await svc.readEmail({ force: false }), "user@example.test");
    assert.equal(state.probes, 1);
    assert.equal(accessOf(svc), undefined);

    clock.now += 1; // 累计 120_000ms：TTL 到期，实际探测失败 → 结构化阻塞。
    await assert.rejects(() => svc.readEmail({ force: false }), (err: any) => err.code === "SESSION0_UNAVAILABLE" && err.win32Code === 1312);
    assert.equal(state.probes, 2);
    assert.deepEqual(accessOf(svc), { status: "session0-unavailable", win32Code: 1312 });

    // 下一次真实探测遇到其他错误（如超时）：不得继续套用 1312 提示。
    state.mode = "unavailable";
    clock.now += 20_000; // 越过首档退避窗，实际调用助手。
    const beforeOther = state.probes;
    await assert.rejects(() => svc.readEmail({ force: false }), (err: any) => err.code === "UNAVAILABLE" && err.win32Code === undefined);
    assert.equal(state.probes, beforeOther + 1, "退避窗到期必须真实探测");
    assert.equal(accessOf(svc), undefined, "非 1312 实际错误清除 session0 提示");

    // 再次 1312 后实际成功：自动清除。
    clock.now += 400_000;
    state.mode = "session0";
    await assert.rejects(() => svc.readEmail({ force: false }), (err: any) => err.code === "SESSION0_UNAVAILABLE");
    assert.deepEqual(accessOf(svc), { status: "session0-unavailable", win32Code: 1312 });
    state.mode = "ok";
    assert.equal(await svc.readEmail({ force: true }), "user@example.test");
    assert.equal(accessOf(svc), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("R59-P2/R60-B2: snapshotSchema 携带结构化凭据状态，只接受 1312 枚举；旧快照缺省仍合法", () => {
  const base: any = {
    epoch: "e", revision: 1, activeEmail: null, targetEmail: null, phase: "idle", message: "",
    accounts: [], sessions: [], operationId: null, ready: true, runtimeManaged: true,
  };
  assert.equal(snapshotSchema.parse(base).credentialAccess, undefined, "旧快照缺省仍合法（未检测到凭据问题）");
  const parsed = snapshotSchema.parse({ ...base, credentialAccess: { status: "session0-unavailable", win32Code: 1312 } });
  assert.deepEqual(parsed.credentialAccess, { status: "session0-unavailable", win32Code: 1312 });
  assert.throws(() => snapshotSchema.parse({ ...base, credentialAccess: { status: "other", win32Code: 1312 } }), "未知状态拒绝");
  assert.throws(() => snapshotSchema.parse({ ...base, credentialAccess: { status: "session0-unavailable", win32Code: 5 } }), "其他 win32 码不得套用 1312 状态");
  assert.throws(() => snapshotSchema.parse({ ...base, credentialAccess: { status: "session0-unavailable" } }), "缺少 win32Code 拒绝");
  const auto = snapshotSchema.parse({ ...base, quotaAutomation: { enabled: true, status: "paused-credentials", reason: "凭据暂不可读" } });
  assert.equal(auto.quotaAutomation?.status, "paused-credentials", "自动切号新增独立暂停状态");
});
