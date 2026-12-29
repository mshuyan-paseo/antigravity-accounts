/**
 * R220（Wave 2A）D-B2/S-B2 测试替身：忠实模拟 0.23.0 的有界时间线页
 * （200 行 / 512 KiB，wholeTurns 只能在页预算内向前回退到最旧被触及回合的起点），
 * 并提供 `timeline.pages()`（0.23.0 服务句柄/SDK）与单页 `fetchAgentTimeline`
 * （旧 SDK 经 own connection 单次读取 0.23.0 守护进程时只能拿到最新有界页）两种入口；
 * 以及 0.22.4 旧宿主无界整窗 fallback 入口。
 */
import { PaseoLocalClient, type AgentDetail, type DaemonHostClient, type TimelineEntry } from "../server/paseo-client.ts";

export const EPOCH = "epoch-r220";
export const PAGE_MAX_ROWS = 200;
export const PAGE_MAX_BYTES = 512 * 1024;

export interface HistoryEntry extends TimelineEntry {
  seqStart: number;
  seqEnd: number;
  turnId?: string | null;
  timestamp?: string;
}

export interface AgentHistory {
  agent: AgentDetail;
  entries: HistoryEntry[];
}

export function makeAgentDetail(id = "s1", overrides: Partial<AgentDetail> = {}): AgentDetail {
  return {
    id,
    provider: "antigravity",
    status: "idle",
    model: "gemini-4-neon",
    archivedAt: null,
    lastUserMessageAt: null,
    activeTurn: null,
    pendingPermissions: [],
    ...overrides,
  };
}

export function entry(seq: number, turnId: string | null, item: TimelineEntry["item"]): HistoryEntry {
  return {
    turnId,
    seqStart: seq,
    seqEnd: seq,
    timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    item,
  };
}

export function entryBytes(e: HistoryEntry): number {
  return Buffer.byteLength(JSON.stringify(e), "utf8");
}

export class BoundedTimelineHost {
  readonly histories = new Map<string, AgentHistory>();
  readonly servicePagesCalls: Array<Record<string, any>> = [];
  readonly ownSingleCalls: Array<Record<string, any>> = [];
  readonly legacyCalls: Array<Record<string, any>> = [];
  pagesOverride: ((agentId: string, options: Record<string, any>) => Promise<any>) | null = null;

  setHistory(agentId: string, entries: HistoryEntry[], agent: AgentDetail = makeAgentDetail(agentId)): this {
    this.histories.set(agentId, { agent, entries });
    return this;
  }

  fetchPage(agentId: string, options: Record<string, any> = {}): any {
    const history = this.histories.get(agentId);
    if (!history) throw new Error("agent not found");
    const entries = history.entries;
    const requested = typeof options.limit === "number" && Number.isFinite(options.limit) ? options.limit : PAGE_MAX_ROWS;
    const limit = Math.max(1, Math.min(PAGE_MAX_ROWS, Math.floor(requested)));
    const direction = options.direction ?? "tail";
    let endExclusive = entries.length;
    if (direction === "before") {
      const cursorSeq = options.cursor?.seq;
      if (typeof cursorSeq !== "number") throw new Error("before cursor required");
      const found = entries.findIndex((e) => (e.seqStart ?? e.seqEnd) >= cursorSeq);
      endExclusive = found === -1 ? entries.length : found;
    }
    let start = Math.max(0, endExclusive - limit);
    // wholeTurns 仅能在页预算内（<=200 行且 <=512 KiB）向回合起点扩展；超大回合仍从中间截断。
    if (options.wholeTurns && start > 0 && start < endExclusive) {
      const oldestTurn = entries[start]!.turnId;
      if (oldestTurn) {
        while (start > 0 && entries[start - 1]!.turnId === oldestTurn && (endExclusive - (start - 1)) <= PAGE_MAX_ROWS) {
          let total = 0;
          for (let i = start - 1; i < endExclusive; i++) total += entryBytes(entries[i]!);
          if (total > PAGE_MAX_BYTES) break;
          start -= 1;
        }
      }
    }
    let slice = entries.slice(start, endExclusive);
    while (slice.length > 1) {
      let total = 0;
      for (const e of slice) total += entryBytes(e);
      if (total <= PAGE_MAX_BYTES && slice.length <= PAGE_MAX_ROWS) break;
      slice = slice.slice(1);
    }
    const first = slice[0];
    const last = slice[slice.length - 1];
    const startIndex = first ? entries.indexOf(first) : start;
    const endIndex = last ? entries.indexOf(last) + 1 : start;
    const hasOlder = startIndex > 0;
    const hasNewer = endIndex < entries.length;
    const maxSeq = entries.length ? entries[entries.length - 1]!.seqEnd : 0;
    return {
      requestId: "req-r220",
      agentId,
      agent: history.agent,
      direction,
      projection: "projected",
      epoch: EPOCH,
      reset: false,
      staleCursor: false,
      gap: false,
      window: {
        minSeq: entries[0]?.seqStart ?? 0,
        maxSeq,
        nextSeq: maxSeq + 1,
      },
      startCursor: first ? { epoch: EPOCH, seq: first.seqStart ?? first.seqEnd } : null,
      endCursor: last ? { epoch: EPOCH, seq: last.seqEnd } : null,
      hasOlder,
      hasNewer,
      entries: slice,
    };
  }

  private makeIterable(agentId: string, options: Record<string, any> = {}): AsyncIterable<any> {
    const host = this;
    return (async function* () {
      let direction = options.direction ?? (options.cursor ? "after" : "tail");
      let cursor = options.cursor;
      for (;;) {
        if (options.signal?.aborted) {
          const error = new Error("aborted");
          error.name = "AbortError";
          throw error;
        }
        const callOptions = { ...options, direction, cursor };
        host.servicePagesCalls.push({
          agentId,
          direction,
          cursor,
          limit: options.limit,
          wholeTurns: options.wholeTurns,
          hasSignal: Boolean(options.signal),
          timeoutMs: options.timeoutMs,
        });
        const page = host.pagesOverride ? await host.pagesOverride(agentId, callOptions) : host.fetchPage(agentId, callOptions);
        yield page;
        const hasMore = direction === "after" ? Boolean(page.hasNewer) : Boolean(page.hasOlder);
        if (!hasMore) return;
        cursor = direction === "after" ? page.endCursor : page.startCursor;
        direction = direction === "after" ? "after" : "before";
      }
    })();
  }

  serviceApi(): any {
    const host = this;
    return {
      agents: {
        ref(agentId: string) {
          return {
            timeline: {
              pages: (options: Record<string, any> = {}) => host.makeIterable(agentId, options),
            },
          };
        },
      },
    };
  }

  boundedOwnClient(): DaemonHostClient {
    const host = this;
    return {
      fetchAgentTimeline: async (agentId: string, options: Record<string, any> = {}) => {
        host.ownSingleCalls.push({ agentId, ...options });
        // 0.23.0 守护进程对单次 tail 请求只返回最新一页有界窗口（200 行 / 512 KiB），无续页。
        return host.fetchPage(agentId, { direction: "tail", limit: PAGE_MAX_ROWS, wholeTurns: true });
      },
    } as unknown as DaemonHostClient;
  }

  legacyClient(): DaemonHostClient {
    const host = this;
    return {
      fetchAgentTimeline: async (agentId: string, options: Record<string, any> = {}) => {
        host.legacyCalls.push({ agentId, ...options });
        const history = host.histories.get(agentId);
        if (!history) throw new Error("agent not found");
        const entries = history.entries;
        const maxSeq = entries.length ? entries[entries.length - 1]!.seqEnd : 0;
        return {
          requestId: "legacy-req-r220",
          agentId,
          agent: history.agent,
          direction: "tail",
          projection: "projected",
          epoch: EPOCH,
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: entries[0]?.seqStart ?? 0, maxSeq, nextSeq: maxSeq + 1 },
          startCursor: null,
          endCursor: null,
          hasOlder: false,
          hasNewer: false,
          entries,
        };
      },
    } as unknown as DaemonHostClient;
  }
}

export function makeTimelineClient(
  host: BoundedTimelineHost,
  mode: "0.23.0" | "0.22.4",
): PaseoLocalClient {
  const options: Record<string, any> = {
    env: { ...process.env, PASEO_HOME: "C:\\r220-ag-unused-home" },
  };
  if (mode === "0.23.0") options.serviceApi = host.serviceApi();
  const client = new PaseoLocalClient(options as any);
  (client as any).connect = async () => (mode === "0.23.0" ? host.boundedOwnClient() : host.legacyClient());
  return client;
}

export function hugeSingleTurnHistory(rows = 300, textSize = 2048): HistoryEntry[] {
  const entries: HistoryEntry[] = [
    entry(1, "turn-big", { type: "user_message", text: "原始用户消息", clientMessageId: "orig-msg-1" }),
  ];
  const toolText = "x".repeat(textSize);
  for (let i = 0; i < rows; i++) {
    entries.push(entry(2 + i, "turn-big", { type: "tool_call", name: "tool", callId: `call-${i}`, text: toolText }));
  }
  return entries;
}

export function hugeByteTurnHistory(): HistoryEntry[] {
  const entries: HistoryEntry[] = [
    entry(1, "turn-huge", { type: "user_message", text: "turn start marker", clientMessageId: "orig-huge" }),
  ];
  const hugeText = "y".repeat(160 * 1024);
  for (let i = 0; i < 4; i++) {
    entries.push(entry(2 + i, "turn-huge", { type: "tool_call", name: "tool", callId: `huge-${i}`, text: hugeText }));
  }
  return entries;
}

export function rejectedAcrossTurnsHistory(rows = 300): HistoryEntry[] {
  const entries: HistoryEntry[] = [
    entry(1, "turn-rejected", { type: "user_message", text: "被拒原始消息", clientMessageId: "orig-rejected" }),
    entry(2, "turn-later", { type: "user_message", text: "later message", clientMessageId: "later-1" }),
  ];
  const text = "q".repeat(512);
  for (let i = 0; i < rows; i++) {
    entries.push(entry(3 + i, "turn-later", { type: "tool_call", name: "tool", callId: `later-${i}`, text }));
  }
  return entries;
}

export function oldCompletedThenHugeNewHistory(rows = 300): HistoryEntry[] {
  const entries: HistoryEntry[] = [
    entry(1, "turn-old", { type: "user_message", text: "old question", clientMessageId: "old-1" }),
    entry(2, "turn-old", { type: "assistant_message", text: "old answer" }),
    entry(3, "turn-old", { type: "turn_completed" }),
  ];
  const text = "z".repeat(2048);
  for (let i = 0; i < rows; i++) {
    entries.push(entry(4 + i, "turn-new", { type: "tool_call", name: "tool", callId: `new-${i}`, text }));
  }
  return entries;
}

export function truncatedTail(): any {
  return {
    agent: makeAgentDetail("s1"),
    entries: [entry(102, "turn-new", { type: "tool_call", name: "tool", callId: "truncated-1", text: "partial" })],
    complete: false,
    truncated: true,
  };
}
