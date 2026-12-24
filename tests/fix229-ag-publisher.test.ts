/**
 * 229-3 SwitchPublisher 单元测试（design-229-3.md §3.3/§3.7、§6 P1–P4/C3/W5）。
 * 覆盖：唯一发布者只从 committed 事务 + 显示输入投影；闸门去重缓存；lastSwitch 条件与顺序；
 * 投影像素与真实 SwitchGuardWriter 的落盘联动；不修改入参/返回副本隔离。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { SwitchGuardWriter } from "../server/switch-guard.ts";
import { SwitchPublisher, didAccountActuallyChange, type SwitchPublisherDisplay, type SwitchPublisherWriter } from "../server/switch-publisher.ts";
import type { CommittedTxView, GateCommand, StartupCredential, SwitchGuardState, TxPhase } from "../server/switch-guard.ts";
import { createFakeScheduler, guardState, makeTempDir, readGuardFile } from "./fix229-helpers.ts";

const BASE = Date.UTC(2026, 11, 24, 12, 0, 0);

function tx(phase: TxPhase, patch: Partial<CommittedTxView> = {}): CommittedTxView {
  return {
    id: "tx-1",
    phase,
    accountId: "acct-b",
    targetEmail: "b@example.test",
    priorEmail: "a@example.test",
    originPriorAccountId: "acct-a",
    originPriorEmail: "a@example.test",
    excludedAccountIds: [],
    ids: ["s1", "s2"],
    outcomes: { s1: { email: "b@example.test", verified: true }, s2: { email: null, verified: false, skipped: true } },
    startedAt: BASE - 10_000,
    completedAt: BASE - 1_000,
    ...patch,
  };
}

function defaultDisplay(): SwitchPublisherDisplay {
  return { resuming: false, pendingResumeAgentIds: [], quotaWaiting: false, suppressIdlePendingResumes: false };
}

function makeHarness(initial: { tx?: CommittedTxView | null; startupCredential?: StartupCredential; resolveAccountIdByEmail?: (email: string | null | undefined) => string | undefined } = {}) {
  let committed: CommittedTxView | null = initial.tx ?? null;
  let now = BASE + 500_000;
  const display = defaultDisplay();
  const gates: GateCommand[] = [];
  const guardUpdates: SwitchGuardState[] = [];
  const facts: Array<{ id: string; at: number }> = [];
  const order: string[] = [];
  const writer: SwitchPublisherWriter = {
    update(state) { order.push("writer.update"); guardUpdates.push({ ...state, allowedAgentIds: [...state.allowedAgentIds], pendingResumeAgentIds: [...state.pendingResumeAgentIds] }); },
    recordSuccessfulSwitch(id, at) { order.push("fact"); facts.push({ id, at: at as number }); },
  };
  const publisher = new SwitchPublisher({
    readCommitted: () => committed,
    applyGate: (gate) => { order.push("gate"); gates.push({ blocked: gate.blocked, allowAgentIds: [...gate.allowAgentIds] }); },
    writer,
    readDisplay: () => ({ ...display, pendingResumeAgentIds: [...display.pendingResumeAgentIds] }),
    startupCredential: initial.startupCredential,
    resolveAccountIdByEmail: initial.resolveAccountIdByEmail,
    now: () => now,
  });
  return {
    publisher, display, gates, guardUpdates, facts, order,
    setCommitted(next: CommittedTxView | null) { committed = next; },
    setNow(next: number) { now = next; },
  };
}

test("P1/P4 Publisher 基础：无事务开闸+idle；重复 republish 不重复广播 gate；pending/quotaWaiting/suppress/resuming 显示输入透传", () => {
  const h = makeHarness();
  const first = h.publisher.republish();
  assert.deepEqual(first.gate, { blocked: false, allowAgentIds: [] });
  assert.deepEqual(first.guard, guardState());
  assert.deepEqual(h.gates, [{ blocked: false, allowAgentIds: [] }]);
  assert.equal(h.guardUpdates.length, 1);
  assert.deepEqual(h.order, ["gate", "writer.update"]);
  assert.deepEqual(h.facts, []);

  h.publisher.republish();
  assert.equal(h.gates.length, 1, "同一 gate 不重复 applyGate（缓存去重）");
  assert.equal(h.guardUpdates.length, 2, "每次 republish 仍向 writer 提交最新期望，由 writer 对齐/节流");

  h.display.pendingResumeAgentIds = ["b", "a", "b"];
  h.display.quotaWaiting = true;
  let pub = h.publisher.republish();
  assert.deepEqual(pub.guard.pendingResumeAgentIds, ["a", "b"]);
  assert.equal(pub.guard.quotaWaiting, true);
  assert.equal(pub.guard.active, false);
  assert.equal(h.gates.length, 1);

  h.display.suppressIdlePendingResumes = true;
  pub = h.publisher.republish();
  assert.deepEqual(pub.guard.pendingResumeAgentIds, []);
  assert.equal(pub.guard.quotaWaiting, false);

  // resuming 是真实续跑轮：active resuming、gate 仍开、pending 透传且 quotaWaiting 压掉。
  h.display.resuming = true;
  pub = h.publisher.republish();
  assert.equal(pub.guard.active, true);
  assert.equal(pub.guard.phase, "resuming");
  assert.equal(pub.guard.gateBlocked, false);
  assert.deepEqual(pub.guard.pendingResumeAgentIds, ["a", "b"]);
  assert.equal(pub.guard.quotaWaiting, false);
  assert.equal(h.gates.length, 1);
});

test("P1/P3 Publisher 相位与 recovery 白名单：gate 只在命令变化时应用；startupCredential 保守默认 unknown→target→other；排除目标不放行", () => {
  const h = makeHarness();
  h.setCommitted(tx("draining"));
  let pub = h.publisher.republish();
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: [] });
  assert.equal(pub.guard.phase, "draining");
  assert.equal(pub.guard.active, true);
  assert.deepEqual(pub.guard.allowedAgentIds, [], "draining 即使账本有 verified 也不放行");
  assert.deepEqual(h.gates, [{ blocked: true, allowAgentIds: [] }]);

  h.setCommitted(tx("switching"));
  pub = h.publisher.republish();
  assert.equal(pub.guard.phase, "switching");
  assert.deepEqual(pub.guard.allowedAgentIds, []);
  assert.equal(h.gates.length, 1, "gate 命令仍 blocked+[]，不重复应用");

  h.setCommitted(tx("reloading"));
  pub = h.publisher.republish();
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: ["s1"] }, "reloading 保留已核验白名单（U2）");
  assert.deepEqual(pub.guard.allowedAgentIds, ["s1"]);
  assert.equal(pub.guard.phase, "reloading");
  assert.equal(h.gates.length, 2);

  // 缺省 startupCredential 为 unknown：recovery 严格不给白名单。
  h.setCommitted(tx("recovery"));
  pub = h.publisher.republish();
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: [] });
  assert.equal(pub.guard.phase, "recovery");
  assert.equal(pub.guard.active, true);
  assert.deepEqual(pub.guard.allowedAgentIds, []);
  assert.equal(h.gates.length, 3);
  assert.equal(h.gates.at(-1)!.blocked, true, "绝不因白名单为空而开闸");

  h.publisher.setStartupCredential("target");
  pub = h.publisher.republish();
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: ["s1"] });
  assert.deepEqual(pub.guard.allowedAgentIds, ["s1"]);
  assert.equal(h.gates.length, 4);

  h.publisher.setStartupCredential("other");
  pub = h.publisher.republish();
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: [] });
  assert.equal(h.gates.length, 5);

  h.publisher.setStartupCredential("target");
  h.setCommitted(tx("recovery", { excludedAccountIds: ["acct-b"] }));
  pub = h.publisher.republish();
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: [] }, "目标账号被排除时白名单为空");
  assert.equal(pub.guard.active, true);
  assert.equal(pub.guard.phase, "recovery");
  assert.equal(h.gates.length, 5, "other 与 target-but-excluded 的 gate 命令同为 blocked+[]，去重不再广播");
  assert.equal(h.publisher.startupCredential, "target");
});

test("C3 lastSwitch 投影：仅 committed ready 且真实换号才记录，先 applyGate 再事实再 writer.update；同账号/重登不写", () => {
  const changed = tx("ready", { completedAt: BASE - 100 });
  const h = makeHarness({ tx: changed });
  const pub = h.publisher.republish();
  assert.deepEqual(pub.gate, { blocked: false, allowAgentIds: [] });
  assert.equal(pub.guard.active, false);
  assert.equal(pub.guard.phase, "idle");
  assert.equal(pub.guard.txId, "tx-1");
  assert.deepEqual(h.order, ["gate", "fact", "writer.update"], "落定成功后：先放闸，再写成功事实，再更新守卫期望");
  assert.deepEqual(h.facts, [{ id: "tx-1", at: BASE - 100 }]);

  // 同账号（originPriorAccountId === accountId）：即使邮箱字段不同也不产生事实（旧逻辑优先 id）。
  const same = tx("ready", { originPriorAccountId: "acct-b", accountId: "acct-b", originPriorEmail: "old@example.test", targetEmail: "new@example.test" });
  const h2 = makeHarness({ tx: same });
  h2.publisher.republish();
  assert.deepEqual(h2.facts, [], "凭据重新登录/同账号 ready 不写 lastSwitch");

  // 无 id 时按原始前邮箱与目标邮箱比较（trim/大小写归一）。
  const emailChanged = tx("ready", { accountId: undefined, originPriorAccountId: undefined, originPriorEmail: "old@example.test", priorEmail: "old@example.test", targetEmail: "new@example.test" });
  const h3 = makeHarness({ tx: emailChanged });
  h3.publisher.republish();
  assert.deepEqual(h3.facts, [{ id: "tx-1", at: BASE - 1000 }]);
  const emailSame = tx("ready", { accountId: undefined, originPriorAccountId: undefined, originPriorEmail: " A@Example.test ", priorEmail: null, targetEmail: "a@example.test" });
  const h4 = makeHarness({ tx: emailSame });
  h4.publisher.republish();
  assert.deepEqual(h4.facts, [], "sameLogin 忽略大小写与首尾空白");
  // 原始账号 id 缺失时允许通过注入解析器按原始邮箱反查。
  const resolvedSame = tx("ready", { originPriorAccountId: undefined, originPriorEmail: "a@example.test", accountId: "acct-a", targetEmail: "b@example.test" });
  const h5 = makeHarness({ tx: resolvedSame, resolveAccountIdByEmail: (email) => email === "a@example.test" ? "acct-a" : undefined });
  h5.publisher.republish();
  assert.deepEqual(h5.facts, [], "反查 id 相同 → 未换号");
  const resolvedChanged = tx("ready", { originPriorAccountId: undefined, originPriorEmail: "a@example.test", accountId: "acct-b", targetEmail: "b@example.test" });
  const h6 = makeHarness({ tx: resolvedChanged, resolveAccountIdByEmail: (email) => email === "a@example.test" ? "acct-a" : undefined });
  h6.publisher.republish();
  assert.deepEqual(h6.facts, [{ id: "tx-1", at: BASE - 1000 }], "反查 id 不同 → 真实换号");

  // 非 ready 相位永不记录事实（recovery/reloading/canceled 等）。
  for (const phase of ["draining", "switching", "reloading", "resuming", "recovery", "canceled"] as const) {
    const hx = makeHarness({ tx: tx(phase) });
    hx.publisher.republish();
    assert.deepEqual(hx.facts, [], `${phase} 不得写 lastSwitch`);
  }
});

test("C3 lastSwitch.completedAt 缺失时回退注入时钟；didAccountActuallyChange 纯函数边界", () => {
  const h = makeHarness({ tx: tx("ready", { completedAt: undefined }) });
  h.setNow(BASE + 777);
  h.publisher.republish();
  assert.deepEqual(h.facts, [{ id: "tx-1", at: BASE + 777 }]);
  assert.equal(didAccountActuallyChange(tx("ready")), true);
  assert.equal(didAccountActuallyChange(tx("ready", { originPriorAccountId: "acct-b" })), false);
  assert.equal(didAccountActuallyChange(tx("ready", { accountId: undefined, originPriorAccountId: undefined, originPriorEmail: null, priorEmail: null })), false);
  assert.equal(didAccountActuallyChange(tx("ready", { accountId: undefined, originPriorAccountId: undefined, originPriorEmail: "a@example.test", targetEmail: undefined })), false);
});

test("P1 纯发布者：不修改 frozen 事务/显示输入；返回与缓存均为独立副本，调用方修改输出不影响去重与后续投影", () => {
  const outcomes = { s1: Object.freeze({ email: null, verified: true }) };
  const frozenTx = Object.freeze({
    id: "tx-frozen", phase: "reloading" as const, accountId: "acct-b", excludedAccountIds: Object.freeze([]) as unknown as string[],
    ids: Object.freeze(["s1"]) as unknown as string[], outcomes: Object.freeze(outcomes) as Readonly<Record<string, { email: string | null; verified: boolean }>>,
  });
  const h = makeHarness();
  h.setCommitted(frozenTx);
  h.display.pendingResumeAgentIds = Object.freeze(["a"]) as unknown as string[];
  let pub = h.publisher.republish();
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: ["s1"] });
  assert.deepEqual(pub.guard.allowedAgentIds, ["s1"]);
  pub.gate.allowAgentIds.push("mutated");
  pub.guard.pendingResumeAgentIds.push("mutated");
  const last = h.publisher.lastAppliedGate!;
  last.allowAgentIds.push("mutated");
  pub = h.publisher.republish();
  assert.equal(h.gates.length, 1, "修改返回对象/缓存副本不得破坏 gate 去重");
  assert.deepEqual(h.gates[0], { blocked: true, allowAgentIds: ["s1"] });
  assert.deepEqual(h.guardUpdates.at(-1)!.allowedAgentIds, ["s1"]);
  assert.deepEqual(h.guardUpdates.at(-1)!.pendingResumeAgentIds, ["a"]);
});

test("P1/SW 联动：发布者驱动真实 SwitchGuardWriter 落盘（idle/关闸/recovery 白名单/ready+lastSwitch），SW 契约字段完整", async (t) => {
  const dir = await makeTempDir(t, "publisher-writer-");
  const clock = createFakeScheduler(BASE);
  const logs: string[] = [];
  const writer = new SwitchGuardWriter(dir, {
    epoch: "epoch-pub", pid: 4242, now: clock.now, autoRetry: false, log: (m) => logs.push(m),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  let committed: CommittedTxView | null = null;
  const display = defaultDisplay();
  const gates: GateCommand[] = [];
  const publisher = new SwitchPublisher({
    readCommitted: () => committed,
    applyGate: (gate) => { gates.push({ blocked: gate.blocked, allowAgentIds: [...gate.allowAgentIds] }); },
    writer,
    readDisplay: () => ({ ...display }),
    now: clock.now,
  });

  // 1) 初始加载后无事务：开闸 + idle 落盘。
  let pub = publisher.republish();
  await writer.flush();
  let file = await readGuardFile(writer.filePath);
  assert.deepEqual(pub.gate, { blocked: false, allowAgentIds: [] });
  assert.equal(file.version, 1);
  assert.equal(file.provider, "antigravity");
  assert.equal(file.pid, 4242);
  assert.equal(file.epoch, "epoch-pub");
  assert.equal(file.active, false);
  assert.equal(file.phase, "idle");
  assert.equal(file.gateBlocked, false);
  assert.deepEqual(file.pendingResumeAgentIds, []);
  assert.equal(file.quotaWaiting, false);
  assert.equal(file.lastSwitch, undefined);
  assert.equal(gates.length, 1);

  // 2) 切号中：关闸，守卫 active/draining，pending 仍透传。
  display.pendingResumeAgentIds = ["s2"];
  committed = tx("draining", { outcomes: {} });
  pub = publisher.republish();
  await writer.flush();
  file = await readGuardFile(writer.filePath);
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: [] });
  assert.equal(file.active, true);
  assert.equal(file.phase, "draining");
  assert.equal(file.gateBlocked, true);
  assert.deepEqual(file.pendingResumeAgentIds, ["s2"]);
  assert.equal(file.txId, "tx-1");
  assert.deepEqual(file.allowedAgentIds, []);

  // 3) recovery：默认 unknown 白名单空；置 target 后白名单来自已提交 verified。
  display.pendingResumeAgentIds = [];
  committed = tx("recovery", { ids: ["s1", "s2"], outcomes: { s1: { email: "b@example.test", verified: true }, s2: { email: null, verified: false, skipped: true } } });
  pub = publisher.republish();
  await writer.flush();
  file = await readGuardFile(writer.filePath);
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: [] });
  assert.equal(file.phase, "recovery");
  assert.deepEqual(file.allowedAgentIds, []);
  publisher.setStartupCredential("target");
  pub = publisher.republish();
  await writer.flush();
  file = await readGuardFile(writer.filePath);
  assert.deepEqual(pub.gate, { blocked: true, allowAgentIds: ["s1"] });
  assert.equal(file.phase, "recovery");
  assert.equal(file.gateBlocked, true);
  assert.equal(file.active, true);
  assert.deepEqual(file.allowedAgentIds, ["s1"]);
  assert.deepEqual(gates.slice(-2), [{ blocked: true, allowAgentIds: [] }, { blocked: true, allowAgentIds: ["s1"] }]);

  // 4) ready 且真实换号：开闸、lastSwitch 与 idle 同一次期望对齐落盘。
  committed = tx("ready", { completedAt: BASE - 250, outcomes: { s1: { email: "b@example.test", verified: true } } });
  pub = publisher.republish();
  await writer.flush();
  file = await readGuardFile(writer.filePath);
  assert.deepEqual(pub.gate, { blocked: false, allowAgentIds: [] });
  assert.equal(file.active, false);
  assert.equal(file.phase, "idle");
  assert.equal(file.gateBlocked, false);
  assert.equal(file.txId, "tx-1");
  assert.equal(file.updatedAt, BASE);
  assert.deepEqual(file.allowedAgentIds, []);
  assert.deepEqual(file.pendingResumeAgentIds, []);
  assert.deepEqual(file.lastSwitch, { id: "tx-1", at: BASE - 250 });
  const rawAfterReady = await import("node:fs/promises").then((fs) => fs.readFile(writer.filePath, "utf8"));
  // 再次 republish 同一 ready 事务：gate 不重复应用；writer 幂等（同 id 不重置 at，非活动对齐不重写）。
  clock.advance(10_000);
  publisher.republish();
  await writer.flush();
  assert.equal(await import("node:fs/promises").then((fs) => fs.readFile(writer.filePath, "utf8")), rawAfterReady);
  assert.deepEqual(gates, [
    { blocked: false, allowAgentIds: [] },
    { blocked: true, allowAgentIds: [] }, // draining 首次关闸
    { blocked: true, allowAgentIds: ["s1"] }, // recovery + target 才放行白名单；unknown/[] 与上一命令相同不重复广播
    { blocked: false, allowAgentIds: [] }, // ready 开闸
  ]);
  assert.ok(!rawAfterReady.includes("@") && !rawAfterReady.includes("acct-"), "守卫文件零账号邮箱");
  assert.deepEqual(logs, []);
  await writer.dispose();
});

test("229-3/r3-2 漏置 startupCredential：默认 unknown 时 recovery 即使有 verified outcomes 也绝不放行白名单；target 才放行", () => {
  const recovery: CommittedTxView = {
    id: "tx-recovery-cred", phase: "recovery", accountId: "acct-b", targetEmail: "b@example.test", priorEmail: "a@example.test",
    excludedAccountIds: [], ids: ["s1", "s2"], outcomes: { s1: { email: "b@example.test", verified: true }, s2: { email: null, verified: false } },
  };
  const gates: GateCommand[] = [];
  const states: SwitchGuardState[] = [];
  const writer: SwitchPublisherWriter = { update: (state) => { states.push(state); }, recordSuccessfulSwitch: () => { throw new Error("recovery must not record switch fact"); } };
  const publisher = new SwitchPublisher({
    readCommitted: () => recovery,
    applyGate: (gate) => { gates.push({ blocked: gate.blocked, allowAgentIds: [...gate.allowAgentIds] }); },
    writer,
    readDisplay: () => ({ resuming: false, pendingResumeAgentIds: [], quotaWaiting: false, suppressIdlePendingResumes: false }),
  });
  assert.equal(publisher.startupCredential, "unknown");
  const first = publisher.republish();
  assert.deepEqual(first.gate, { blocked: true, allowAgentIds: [] }, "漏置凭据时严格无白名单");
  assert.deepEqual(first.guard.allowedAgentIds, []);
  assert.deepEqual(gates.at(-1), { blocked: true, allowAgentIds: [] });
  assert.deepEqual(states.at(-1)?.allowedAgentIds, []);
  // 若实现漏掉 setStartupCredential("target")，下面模拟凭据已切换但 publisher 仍 unknown：仍不得放行。
  const stillUnknown = publisher.republish();
  assert.deepEqual(stillUnknown.gate.allowAgentIds, []);
  publisher.setStartupCredential("target");
  const trusted = publisher.republish();
  assert.deepEqual(trusted.gate, { blocked: true, allowAgentIds: ["s1"] });
  assert.deepEqual(gates.at(-1), { blocked: true, allowAgentIds: ["s1"] });
  assert.deepEqual(states.at(-1)?.allowedAgentIds, ["s1"]);
  // 凭据不确定/变化回 unknown/other 后必须收紧白名单。
  publisher.setStartupCredential("other");
  assert.deepEqual(publisher.republish().gate, { blocked: true, allowAgentIds: [] });
  publisher.setStartupCredential("target");
  assert.deepEqual(publisher.republish().gate.allowAgentIds, ["s1"]);
  publisher.setStartupCredential("unknown");
  assert.deepEqual(publisher.republish().gate.allowAgentIds, []);
});

test("229-3/r3-3 applyGate 同步抛错：仍执行 lastSwitch 记录与 writer.update(guard)，不推进 lastAppliedGate，下次 republish 重试闸门；错误脱敏上报", () => {
  const ready: CommittedTxView = {
    id: "tx-ready-gate-error", phase: "ready", accountId: "acct-b", targetEmail: "b@example.test", priorEmail: "a@example.test",
    originPriorAccountId: "acct-a", originPriorEmail: "a@example.test", excludedAccountIds: [],
    ids: ["s1"], outcomes: { s1: { email: "b@example.test", verified: true } }, completedAt: 1234,
  };
  const gates: GateCommand[] = [];
  const updates: SwitchGuardState[] = [];
  const facts: Array<{ id: string; at: number }> = [];
  const errors: unknown[] = [];
  let throwOnce = true;
  const publisher = new SwitchPublisher({
    readCommitted: () => ready,
    applyGate: (gate) => {
      gates.push({ blocked: gate.blocked, allowAgentIds: [...gate.allowAgentIds] });
      if (throwOnce) { throwOnce = false; throw new Error("synthetic socket write failed for secret@example.test"); }
    },
    writer: {
      update: (state) => { updates.push(state); },
      recordSuccessfulSwitch: (id, at) => { facts.push({ id, at: at ?? -1 }); },
    },
    readDisplay: () => ({ resuming: false, pendingResumeAgentIds: [], quotaWaiting: false, suppressIdlePendingResumes: false }),
    onError: (error) => { errors.push(error); },
    now: () => 9999,
  });
  const published = publisher.republish();
  assert.equal(gates.length, 1);
  assert.deepEqual(published.guard, { active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: "tx-ready-gate-error", quotaWaiting: false });
  assert.deepEqual(facts, [{ id: "tx-ready-gate-error", at: 1234 }], "applyGate 抛错不得跳过成功事实记录");
  assert.equal(updates.length, 1, "applyGate 抛错仍必须调用 writer.update(guard)");
  assert.equal(updates[0]?.active, false);
  assert.equal(updates[0]?.txId, "tx-ready-gate-error");
  assert.equal(publisher.lastAppliedGate, null, "失败的命令不得记为已应用");
  assert.equal(errors.length, 1);
  // 下次 republish：完整闸门命令重试成功并推进 lastAppliedGate；guard 仍同步更新。
  const retried = publisher.republish();
  assert.equal(gates.length, 2);
  assert.deepEqual(publisher.lastAppliedGate, { blocked: false, allowAgentIds: [] });
  assert.deepEqual(retried.gate, { blocked: false, allowAgentIds: [] });
  assert.equal(updates.length, 2);
  assert.equal(publisher.republish().gate.blocked, false);
  assert.equal(gates.length, 2, "命令相同时不再重复应用闸门");
});
