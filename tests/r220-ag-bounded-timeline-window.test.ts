/**
 * R220（Wave 2A）D-B2/S-B2 先红后绿回归：
 * 0.23.0 尾页被 200 行 / 512 KiB 有界页截断时，统一的整轮/证据窗口读取器必须续页
 * 直到覆盖目标回合起点 / 命中证据 / 历史到底，并在触发显式保护预算时返回
 * complete=false / truncated=true；所有消费点在 truncated 时 fail-closed，不误判
 * completedNormally、不误丢原始 user_message 去重边界、不重复投递、不阻塞关键路径。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  gateBlockedAlreadyRedelivered,
  hasNewActivityAfterTurn,
  timelineHasMessageId,
  timelineTurnConsumed,
} from "../server/paseo-client.ts";
import { deterministicResumeMessageId, resumeDedupKey } from "../server/state.ts";
import { makeHarness, BASE } from "./fix229-engine-harness.ts";
import {
  BoundedTimelineHost,
  entry,
  hugeByteTurnHistory,
  hugeSingleTurnHistory,
  makeTimelineClient,
  oldCompletedThenHugeNewHistory,
  rejectedAcrossTurnsHistory,
  truncatedTail,
} from "./r220-timeline-host.ts";

async function withDir(prefix: string, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), `r220-ag-${prefix}-`));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function positiveQuotaForActive(harness: ReturnType<typeof makeHarness>): void {
  const good = harness.quotas.get("acct-b");
  assert.ok(good, "acct-b positive quota fixture");
  harness.quotas.set("acct-a", good);
}

// ---------------------------------------------------------------------------
// S-B2 读取器本体：版本感知、有界续页、完整性标记与保护预算
// ---------------------------------------------------------------------------

test("R220 D-B2/S-B2 ①: 0.23.0 timeline.pages 以 direction=tail/limit=200/wholeTurns=true 续页，覆盖 >250 行且 >600 KiB 大回合的早期 user_message", async () => {
  const host = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
  const client = makeTimelineClient(host, "0.23.0");
  const result = await client.fetchTailTimeline("s1") as any;

  assert.ok(host.servicePagesCalls.length >= 2, "必须续页，而不是停在单页尾窗");
  assert.equal(host.servicePagesCalls[0].direction, "tail");
  assert.equal(host.servicePagesCalls[0].limit, 200);
  assert.equal(host.servicePagesCalls[0].wholeTurns, true);
  assert.equal(host.servicePagesCalls[0].hasSignal, true, "读取器必须带上可中止信号");
  assert.equal(typeof host.servicePagesCalls[0].timeoutMs, "number");
  assert.equal(host.servicePagesCalls[1].direction, "before", "第二页必须沿 startCursor 向更早历史续页");

  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.agent?.id, "s1");
  assert.equal(result.entries.length, 301);
  assert.equal(result.entries[0].seqEnd, 1, "最早一页的 user_message 不能丢失");
  assert.equal(result.entries[0].item.type, "user_message");
  assert.equal(result.entries[0].item.text, "原始用户消息");
  assert.equal(result.entries[result.entries.length - 1].seqEnd, 301, "最新一页的尾行必须保留");
  for (let i = 1; i < result.entries.length; i++) {
    assert.ok(result.entries[i].seqEnd > result.entries[i - 1].seqEnd, "合并后的条目必须严格按时间线顺序排列");
  }
  assert.ok(Buffer.byteLength(JSON.stringify(result.entries), "utf8") > 600 * 1024, "夹具应超过 600 KiB");
});

test("R220 D-B2/S-B2 ②: >600 KiB 回合按 512 KiB 页字节预算跨页补齐早期 user_message（行数很少也会被字节截断）", async () => {
  const host = new BoundedTimelineHost().setHistory("s1", hugeByteTurnHistory());
  const client = makeTimelineClient(host, "0.23.0");
  const result = await client.fetchTailTimeline("s1") as any;

  assert.ok(host.servicePagesCalls.length >= 2, "尾页被 512 KiB 截断后必须续页");
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.entries.length, 5);
  assert.equal(result.entries[0].seqEnd, 1);
  assert.equal(result.entries[0].item.type, "user_message");
  assert.equal(result.entries[0].item.text, "turn start marker");
  assert.equal(result.entries[4].seqEnd, 5);
  assert.ok(Buffer.byteLength(JSON.stringify(result.entries), "utf8") > 600 * 1024);
});

test("R220 D-B2/S-B2 ③: 0.22.4 无 timeline.pages/fetchAgentTimelinePages 时平滑回退原 fetchAgentTimeline，完整窗口语义不变", async () => {
  const host = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
  const client = makeTimelineClient(host, "0.22.4");
  const result = await client.fetchTailTimeline("s1") as any;

  assert.equal(host.legacyCalls.length, 1, "旧宿主只调用一次原 fetchAgentTimeline");
  assert.equal(host.servicePagesCalls.length, 0);
  assert.equal(host.legacyCalls[0].direction, "tail");
  assert.equal(host.legacyCalls[0].limit, 24, "兼容旧默认 limit=24");
  assert.equal(host.legacyCalls[0].wholeTurns, true);
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.entries.length, 301);
  assert.equal(result.entries[0].seqEnd, 1);
});

test("R220 D-B2/S-B2 ④: maxEntries / maxBytes / timeoutMs / signal 显式保护上限触发时返回 truncated，绝不超过预算", async () => {
  // maxEntries
  {
    const host = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
    const client = makeTimelineClient(host, "0.23.0");
    const result = await client.fetchTailTimeline("s1", { maxEntries: 250 } as any) as any;
    assert.equal(result.complete, false);
    assert.equal(result.truncated, true);
    assert.ok(result.entries.length <= 250, `maxEntries 必须是硬上限，实际 ${result.entries.length}`);
    assert.equal(result.entries[result.entries.length - 1].seqEnd, 301, "保留最新条目");
    assert.equal(result.stopReason, "max-entries");
  }
  // maxBytes
  {
    const host = new BoundedTimelineHost().setHistory("s1", hugeByteTurnHistory());
    const client = makeTimelineClient(host, "0.23.0");
    const result = await client.fetchTailTimeline("s1", { maxBytes: 500 * 1024 } as any) as any;
    assert.equal(result.complete, false);
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result.entries), "utf8") <= 500 * 1024, "maxBytes 必须是硬上限");
    assert.equal(result.entries[result.entries.length - 1].seqEnd, 5);
    assert.equal(result.stopReason, "max-bytes");
  }
  // timeoutMs：第二页永不返回，也必须在预算内收口为 truncated，不得挂死。
  {
    const host = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
    const baseOverride = host.pagesOverride;
    void baseOverride;
    host.pagesOverride = async (agentId, options) => {
      if ((options.direction ?? "tail") === "tail") {
        return host.fetchPage(agentId, { direction: "tail", limit: 200, wholeTurns: true });
      }
      return await new Promise(() => {});
    };
    const client = makeTimelineClient(host, "0.23.0");
    const startedAt = Date.now();
    const result = await client.fetchTailTimeline("s1", { timeoutMs: 40 } as any) as any;
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 3_000, `timeoutMs 必须有界返回，实际 ${elapsed}ms`);
    assert.equal(result.complete, false);
    assert.equal(result.truncated, true);
    assert.equal(result.stopReason, "timeout");
    assert.equal(result.entries[result.entries.length - 1].seqEnd, 301, "超时仍保留已取得的最新页");
  }
  // 外部 signal 预先中止 / 中途中止
  {
    const host = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
    const client = makeTimelineClient(host, "0.23.0");
    const pre = new AbortController();
    pre.abort();
    const result = await client.fetchTailTimeline("s1", { signal: pre.signal } as any) as any;
    assert.equal(result.complete, false);
    assert.equal(result.truncated, true);
    assert.equal(result.stopReason, "aborted");
    assert.equal(host.servicePagesCalls.length, 0, "已中止的 signal 不应再发分页 RPC");

    const mid = new AbortController();
    host.pagesOverride = async (agentId, options) => {
      if ((options.direction ?? "tail") === "tail") {
        return host.fetchPage(agentId, { direction: "tail", limit: 200, wholeTurns: true });
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      return host.fetchPage(agentId, options);
    };
    const pending = client.fetchTailTimeline("s1", { signal: mid.signal } as any) as Promise<any>;
    setTimeout(() => mid.abort(), 5);
    const aborted = await pending;
    assert.equal(aborted.complete, false);
    assert.equal(aborted.truncated, true);
    assert.equal(aborted.stopReason, "aborted");
  }
});

// ---------------------------------------------------------------------------
// 消费点 1：原始 user_message 定位与去重边界（#recordBlockedPrompt）
// ---------------------------------------------------------------------------

test("R220 D-B2/S-B2 ⑤: 原始被拒 user_message 在较早页、尾页满载后续回合 tool 行——仍准确记录 timelineSeqEnd/originalMessageId 去重边界", async () => {
  await withDir("blocked-locate", async (dir) => {
    const host = new BoundedTimelineHost().setHistory("s1", rejectedAcrossTurnsHistory());
    const client = makeTimelineClient(host, "0.23.0");
    const acked: string[] = [];
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      depsOverrides: {
        fetchTailTimeline: (id, options) => client.fetchTailTimeline(id, options as any),
        blockedPromptSpool: {
          read: async () => [{
            file: "spool-r220.json",
            record: {
              version: 1,
              blockedId: "b-r220-locate",
              agentId: "s1",
              sessionId: "native-s1",
              method: "session/prompt",
              at: BASE,
              seq: 1,
              text: "被拒原始消息",
            },
          }],
          ack: async (files) => { acked.push(...files); },
        },
      },
    });
    try {
      await h.engine.initialize();
      const rows = h.state.current.pendingResumes;
      assert.equal(rows.length, 1, "必须登记待补发");
      assert.equal(rows[0]!.origin, "gate-blocked");
      assert.equal(rows[0]!.timelineSeqEnd, 1, "原始 user_message 的 seqEnd 必须被准确定位（不能因截断丢失为 0）");
      assert.equal(rows[0]!.originalMessageId, "orig-rejected", "原始 messageId 去重边界必须保留");
      assert.equal(rows[0]!.modelId, "gemini-4-neon");
      assert.deepEqual(acked, ["spool-r220.json"], "仅在权威登记后 ack spool");
      assert.ok(host.servicePagesCalls.length >= 2, "必须跨页回读早期 user_message");
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 消费点 2：gate-blocked 重投递去重（已重投递且消费 -> superseded，不得重复发送）
// ---------------------------------------------------------------------------

test("R220 D-B2/S-B2 ⑥: >250 行且 >600 KiB 回合中较早页的已消费同文 user_message 被权威识别——gate-blocked 不重复投递", async () => {
  await withDir("gate-redelivered", async (dir) => {
    const entries = hugeSingleTurnHistory();
    entries[0] = entry(1, "turn-big", { type: "user_message", text: "通知原文", clientMessageId: "orig-delivered" });
    const host = new BoundedTimelineHost().setHistory("s1", entries);
    const client = makeTimelineClient(host, "0.23.0");
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      depsOverrides: { fetchTailTimeline: (id, options) => client.fetchTailTimeline(id, options as any) },
    });
    positiveQuotaForActive(h);
    const turnId = "gate:b-r220-redelivered";
    try {
      await h.state.load();
      await h.state.update((draft) => {
        draft.pendingResumes.push({
          agentId: "s1",
          turnId,
          origin: "gate-blocked",
          nativeIds: ["native-s1"],
          timelineSeqEnd: 0,
          createdAt: BASE,
          confirmed: true,
          dispatchState: "pending",
          messageId: deterministicResumeMessageId("s1", turnId),
          text: "通知原文",
          originalMessageId: "orig-delivered",
          gateSeq: 1,
        });
      });
      // 自检夹具：旧单页尾窗确实看不到早期 user_message；完整窗口能证明已消费。
      const singleTail = host.fetchPage("s1", { direction: "tail", limit: 200, wholeTurns: true });
      assert.equal(singleTail.entries.some((e: any) => e.item.type === "user_message"), false);
      const fullWindow: any = { agent: host.histories.get("s1")!.agent, entries };
      assert.equal(timelineTurnConsumed(fullWindow, "turn-big", 1), true);
      assert.equal(gateBlockedAlreadyRedelivered(fullWindow, { text: "通知原文", originalMessageId: "orig-delivered", timelineSeqEnd: 0 }), true);

      await h.engine.processResumes();
      assert.equal(h.sent.length, 0, "已重投递并消费的消息绝不能再次自动补发");
      assert.equal(h.state.current.pendingResumes.length, 0, "superseded 待补发必须清理");
      assert.ok(h.state.current.sentKeys.includes(resumeDedupKey("s1", turnId)));
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 消费点 3：completedNormally（目标回合完成标记在早期页、后续大回合占满尾页）
// ---------------------------------------------------------------------------

test("R220 D-B2/S-B2 ⑦: 目标回合 turn_completed 在较早页、后续 >250 行大回合占满尾页——准确判 completedNormally 并丢弃续跑登记", async () => {
  await withDir("completed-normally", async (dir) => {
    const host = new BoundedTimelineHost().setHistory("s1", oldCompletedThenHugeNewHistory());
    const client = makeTimelineClient(host, "0.23.0");
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      depsOverrides: { fetchTailTimeline: (id, options) => client.fetchTailTimeline(id, options as any) },
    });
    const txId = "tx-r220-completed";
    const row = {
      agentId: "s1",
      turnId: "turn-old",
      origin: "switch" as const,
      switchId: txId,
      nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test",
      timelineSeqEnd: 3,
      createdAt: BASE,
      confirmed: false,
      dispatchState: "pending" as const,
      messageId: deterministicResumeMessageId("s1", "turn-old"),
    };
    try {
      await h.state.load();
      await h.state.update((draft) => { draft.pendingResumes.push(row); });
      await h.engine.startSwitch({ id: txId, accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
      const settled = await h.engine.waitSettled();
      assert.equal(settled?.phase, "ready");
      assert.equal(h.sent.length, 0, "已 completedNormally 的回合不得被重复续跑");
      assert.equal(h.state.current.pendingResumes.some((r) => r.agentId === "s1" && r.turnId === "turn-old"), false, "完成回合的待续跑登记必须精确丢弃");
      assert.ok(host.servicePagesCalls.length >= 2, "必须回读到较早页的 turn_completed");
    } finally {
      await h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 消费点 4：truncated fail-closed（不误丢原始去重边界 / 不重复投递 / 不误判完成）
// ---------------------------------------------------------------------------

test("R220 D-B2/S-B2 ⑧: timeline 窗口 truncated 时 #recordBlockedPrompt 不伪造边界 0，保留 spool 待下轮权威登记", async () => {
  await withDir("truncated-blocked", async (dir) => {
    const acked: string[] = [];
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      depsOverrides: {
        fetchTailTimeline: async () => truncatedTail(),
        blockedPromptSpool: {
          read: async () => [{
            file: "spool-truncated.json",
            record: {
              version: 1,
              blockedId: "b-r220-truncated",
              agentId: "s1",
              sessionId: "native-s1",
              method: "session/prompt",
              at: BASE,
              seq: 1,
              text: "被拒原始消息",
            },
          }],
          ack: async (files) => { acked.push(...files); },
        },
      },
    });
    try {
      await h.engine.initialize();
      assert.equal(h.state.current.pendingResumes.length, 0, "truncated 无法定位原始边界时不得登记伪造 timelineSeqEnd=0 的待补发");
      assert.deepEqual(acked, [], "spool 文件必须保留，等待后续权威窗口重读");
    } finally {
      await h.dispose();
    }
  });
});

test("R220 D-B2/S-B2 ⑨: truncated 窗口下 gate-blocked 重投递证据不足时 fail-closed 保留待补发且不重复发送", async () => {
  await withDir("truncated-gate", async (dir) => {
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      depsOverrides: { fetchTailTimeline: async () => truncatedTail() },
    });
    positiveQuotaForActive(h);
    const turnId = "gate:b-r220-truncated-hold";
    try {
      await h.state.load();
      await h.state.update((draft) => {
        draft.pendingResumes.push({
          agentId: "s1",
          turnId,
          origin: "gate-blocked",
          nativeIds: ["native-s1"],
          timelineSeqEnd: 5,
          createdAt: BASE,
          confirmed: true,
          dispatchState: "pending",
          messageId: deterministicResumeMessageId("s1", turnId),
          text: "通知原文",
          originalMessageId: "orig-truncated",
          gateSeq: 1,
        });
      });
      await h.engine.processResumes();
      assert.equal(h.sent.length, 0, "无法排除已重投递时不得发送可能重复的补发");
      assert.equal(h.state.current.pendingResumes.length, 1, "待补发登记必须保留");
      assert.equal(h.state.current.pendingResumes[0]!.dispatchState, "pending");
    } finally {
      await h.dispose();
    }
  });
});

test("R220 D-B2/S-B2 ⑩: truncated 窗口缺失 turn_completed 证据时不误判 completedNormally，也不确认/发送续跑", async () => {
  await withDir("truncated-completed", async (dir) => {
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      depsOverrides: { fetchTailTimeline: async () => truncatedTail() },
    });
    const txId = "tx-r220-truncated-old";
    const row = {
      agentId: "s1",
      turnId: "turn-old",
      origin: "switch" as const,
      switchId: txId,
      nativeIds: ["native-s1"],
      failedEmail: "acct-a@example.test",
      timelineSeqEnd: 5,
      createdAt: BASE,
      confirmed: false,
      dispatchState: "pending" as const,
      messageId: deterministicResumeMessageId("s1", "turn-old"),
    };
    try {
      await h.state.load();
      await h.state.update((draft) => { draft.pendingResumes.push(row); });
      await h.engine.startSwitch({ id: txId, accountId: "acct-b", targetEmail: "acct-b@example.test", auto: false });
      const settled = await h.engine.waitSettled();
      assert.equal(settled?.phase, "ready", "切号关键路径仍应落定 ready，不被时间线窗口预算阻塞");
      const held = h.state.current.pendingResumes.find((r) => r.agentId === "s1" && r.turnId === "turn-old");
      assert.ok(held, "truncated 缺证据时不得把未确认续跑当作 completedNormally 丢弃");
      assert.equal(held!.confirmed, false, "truncated 缺证据时不得确认续跑（避免重复续跑）");
      assert.equal(h.sent.length, 0, "不得发送续跑");
    } finally {
      await h.dispose();
    }
  });
});

test("R220 D-B2/S-B2 ⑪: truncated 窗口下普通待续跑 pre-dispatch 无法排除新活动时 fail-closed 保留 pending 不发送", async () => {
  await withDir("truncated-predispatch", async (dir) => {
    const h = makeHarness({
      dir,
      agents: [{ id: "s1", status: "idle" }],
      depsOverrides: { fetchTailTimeline: async () => truncatedTail() },
    });
    const turnId = "turn-old-pending";
    try {
      h.setEmail("acct-b@example.test");
      h.bridges.get("s1")!.email = "acct-b@example.test";
      await h.state.load();
      await h.state.update((draft) => {
        draft.pendingResumes.push({
          agentId: "s1",
          turnId,
          origin: "switch",
          switchId: "tx-old",
          nativeIds: ["native-s1"],
          failedEmail: "acct-a@example.test",
          timelineSeqEnd: 5,
          createdAt: BASE,
          confirmed: true,
          dispatchState: "pending",
          messageId: deterministicResumeMessageId("s1", turnId),
        });
      });
      // 自检夹具：该截断窗口确实没有目标回合/新活动证据。
      const tail: any = truncatedTail();
      assert.equal(hasNewActivityAfterTurn(tail, turnId, undefined), false);
      assert.equal(timelineHasMessageId(tail, deterministicResumeMessageId("s1", turnId)), false);

      await h.engine.processResumes();
      assert.equal(h.sent.length, 0, "截断窗口无法排除新活动时不得发送续跑");
      assert.equal(h.state.current.pendingResumes.length, 1);
      assert.equal(h.state.current.pendingResumes[0]!.dispatchState, "pending");
    } finally {
      await h.dispose();
    }
  });
});
