/**
 * R234 / F-AG1：Paseo 0.23.1 agents.list 默认按易变的 updated_at DESC, id ASC 做键集分页。
 * 活跃会话 >100 时，翻页期间被更新的 AG 忙会话会前移到游标之前并被静默漏掉，进而让
 * 软切/冷归位误判空闲。修复契约：每页显式 sort created_at ASC；hasMore:true 却缺少
 * 有效 nextCursor（或超过 500 页上限）必须 fail-closed 抛“Paseo 会话分页异常。”；
 * hasMore:false 正常结束；保留重复游标检测；按 agent.id 去重。
 *
 * 先红后绿：在未改生产码的 7bc4f492 基线上，本文件应行为性失败（缺导出常量、未传
 * sort、hasMore 截断静默返回、重复 id 重复计数、超过 500 页不设防）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PaseoLocalClient, type HostApi } from "../server/paseo-client.ts";
import * as paseoClientExports from "../server/paseo-client.ts";

// Named export arrives with the fix; namespace + fallback keeps this regression importable
// on the old baseline so every failure is behavioral rather than a module-link error.
const AGENT_LIST_IMMUTABLE_SORT: unknown = (paseoClientExports as any).AGENT_LIST_IMMUTABLE_SORT;
const EXPECTED_SORT = [{ key: "created_at", direction: "asc" }] as const;
const PAGINATION_ERROR = "Paseo 会话分页异常。";

type SortKey = "created_at" | "updated_at";
type SortDirection = "asc" | "desc";
interface SortRule {
  key: SortKey;
  direction: SortDirection;
}

interface SessionSeed {
  id: string;
  title: string;
  provider: string;
  status: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
  waitingOn?: number | null;
  backgroundWork?: { count?: number } | null;
  attentionReason?: string | null;
}

interface ListOptions {
  filter?: Record<string, unknown>;
  sort?: SortRule[];
  page?: { limit: number; cursor?: string };
  timeout?: number;
}

interface RecordedListCall {
  filter?: { includeArchived?: boolean; includeBackground?: boolean };
  sort?: SortRule[];
  page?: { limit: number; cursor?: string };
  timeout?: number;
}

interface CursorPayload {
  values: { key: SortKey; value: number }[];
  id: string;
}

function valueOf(row: SessionSeed, key: SortKey): number {
  return key === "created_at" ? row.createdAt : row.updatedAt;
}

/**
 * Faithful double of the real Paseo 0.23.1 directory/pager behavior:
 * - no explicit `sort` defaults to `updated_at DESC` with `id ASC` as the tie-breaker;
 * - keyset cursor carries the previous page's last sort values + id;
 * - the next page filters the live, mutable directory against that cursor;
 * - `pageInfo.hasMore` / `nextCursor` follow the real protocol payload shape.
 */
function compareRows(a: SessionSeed, b: SessionSeed, sort: readonly SortRule[]): number {
  for (const rule of sort) {
    const av = valueOf(a, rule.key);
    const bv = valueOf(b, rule.key);
    if (av !== bv) return rule.direction === "asc" ? av - bv : bv - av;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function encodeCursor(row: SessionSeed, sort: readonly SortRule[]): string {
  const payload: CursorPayload = {
    values: sort.map((rule) => ({ key: rule.key, value: valueOf(row, rule.key) })),
    id: row.id,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): CursorPayload {
  return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as CursorPayload;
}

function isAfterCursor(row: SessionSeed, cursor: CursorPayload, sort: readonly SortRule[]): boolean {
  for (const rule of sort) {
    const rowValue = valueOf(row, rule.key);
    const cursorValue = cursor.values.find((entry) => entry.key === rule.key)?.value;
    if (cursorValue === undefined) throw new Error(`cursor is missing ${rule.key}`);
    if (rowValue !== cursorValue) return rule.direction === "asc" ? rowValue > cursorValue : rowValue < cursorValue;
  }
  return row.id > cursor.id;
}

function publicAgent(row: SessionSeed) {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    provider: row.provider,
    model: row.model,
    waitingOn: row.waitingOn,
    backgroundWork: row.backgroundWork,
    attentionReason: row.attentionReason,
  };
}

function createPager(seeds: readonly SessionSeed[]) {
  const rows = seeds.map((seed) => ({ ...seed }));
  const calls: RecordedListCall[] = [];
  const issuedCursors: string[] = [];

  const list = (options: ListOptions = {}) => {
    const call: RecordedListCall = {
      filter: options.filter
        ? {
            includeArchived: options.filter.includeArchived as boolean | undefined,
            includeBackground: options.filter.includeBackground as boolean | undefined,
          }
        : undefined,
      sort: options.sort ? options.sort.map((rule) => ({ ...rule })) : undefined,
      page: options.page ? { limit: options.page.limit, cursor: options.page.cursor } : undefined,
      timeout: options.timeout,
    };
    calls.push(call);

    const sort: readonly SortRule[] = options.sort && options.sort.length > 0
      ? options.sort
      : [{ key: "updated_at", direction: "desc" }];
    let candidates = [...rows].sort((a, b) => compareRows(a, b, sort));
    if (call.page?.cursor) {
      const cursor = decodeCursor(call.page.cursor);
      candidates = candidates.filter((row) => isAfterCursor(row, cursor, sort));
    }
    const limit = call.page?.limit ?? 50;
    const pageRows = candidates.slice(0, limit);
    const hasMore = candidates.length > pageRows.length;
    const last = pageRows[pageRows.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(last, sort) : null;
    if (nextCursor) issuedCursors.push(nextCursor);
    return {
      entries: pageRows.map((row) => ({ agent: publicAgent(row) })),
      pageInfo: { nextCursor, hasMore },
    };
  };

  const update = (id: string, patch: Partial<Pick<SessionSeed, "updatedAt" | "status">>) => {
    const row = rows.find((candidate) => candidate.id === id);
    if (!row) throw new Error(`unknown session ${id}`);
    Object.assign(row, patch);
  };

  return { list, update, calls, issuedCursors };
}

function serviceApi(list: (options?: ListOptions) => unknown): HostApi {
  return { agents: { list } } as unknown as HostApi;
}

const BASE = Date.UTC(2026, 0, 1, 0, 0, 0);
const MINUTE = 60_000;

function mixedActiveSeeds(): SessionSeed[] {
  // 205 active sessions (175 antigravity + 30 codex); created_at rises with the index while the
  // initial updated_at order is the reverse, so the default order puts s150 on page 2.
  return Array.from({ length: 205 }, (_, index) => {
    const id = `s${String(index).padStart(3, "0")}`;
    const antigravity = index % 7 !== 0;
    return {
      id,
      title: `session ${id}`,
      provider: antigravity ? (index % 2 === 0 ? "antigravity/gemini-2.5-pro" : "antigravity") : "codex",
      status: index === 150 ? "running" : "idle",
      model: antigravity ? "gemini-2.5-pro" : undefined,
      waitingOn: null,
      backgroundWork: null,
      attentionReason: null,
      createdAt: BASE + index * MINUTE,
      updatedAt: BASE + (204 - index) * MINUTE,
    };
  });
}

function isAntigravitySeed(seed: SessionSeed): boolean {
  return seed.provider === "antigravity" || seed.provider.startsWith("antigravity/");
}

test("R234 F-AG1: 导出不可变排序常量 AGENT_LIST_IMMUTABLE_SORT（created_at ASC）", () => {
  assert.deepEqual(AGENT_LIST_IMMUTABLE_SORT, EXPECTED_SORT);
});

test("R234 F-AG1: >100 活跃会话翻页中 AG 忙会话 updated_at 前移——显式 created_at ASC 收齐全部 205 会话且不丢 s150", async () => {
  const seeds = mixedActiveSeeds();

  // Fidelity self-check of the double: the real default ordering loses the updated s150.
  const defaultPager = createPager(seeds);
  const defaultFirst = defaultPager.list({ filter: { includeArchived: false, includeBackground: true }, page: { limit: 100 } });
  defaultPager.update("s150", { updatedAt: BASE + 1000 * MINUTE });
  const defaultIds = defaultFirst.entries.map((entry) => entry.agent.id);
  let defaultCursor: string | null = defaultFirst.pageInfo.nextCursor;
  while (defaultCursor) {
    const page = defaultPager.list({ page: { limit: 100, cursor: defaultCursor } });
    defaultIds.push(...page.entries.map((entry) => entry.agent.id));
    defaultCursor = page.pageInfo.nextCursor;
  }
  assert.equal(defaultIds.length, 204, "double: default updated_at DESC keyset paging must reproduce the 204/205 loss");
  assert.equal(defaultIds.filter((id) => id === "s150").length, 0, "double: updated running session s150 moved before the cursor");

  // Real production reader against the same live directory.
  const livePager = createPager(seeds);
  const api = serviceApi(async (options) => {
    const page = livePager.list(options);
    if (livePager.calls.length === 1) livePager.update("s150", { updatedAt: BASE + 1000 * MINUTE });
    return page;
  });
  const client = new PaseoLocalClient({ serviceApi: api });
  const sessions = await client.listAntigravitySessions();
  const expectedIds = seeds.filter(isAntigravitySeed).map((seed) => seed.id);

  assert.equal(sessions.length, expectedIds.length, "all 175 active antigravity sessions must be returned");
  assert.deepEqual(sessions.map((session) => session.id), expectedIds, "created_at ASC keeps every session at its original cursor position");
  const busy = sessions.find((session) => session.id === "s150");
  assert.ok(busy, "running AG session s150 must not be dropped when it updates during pagination");
  assert.equal(busy!.status, "running");
  assert.equal(busy!.modelId, "gemini-2.5-pro");
  assert.equal(livePager.calls.length, 3, "205 sessions at limit 100 span exactly 3 pages");
});

test("R234 F-AG1: 每一页 agents.list 都显式携带 sort created_at ASC，并保持 filter/page/timeout 契约", async () => {
  const seeds: SessionSeed[] = Array.from({ length: 250 }, (_, index) => ({
    id: `ag-${String(index).padStart(3, "0")}`,
    title: `ag ${index}`,
    provider: "antigravity/gemini-2.5-pro",
    status: "idle",
    model: "gemini-2.5-pro",
    createdAt: BASE + index * MINUTE,
    updatedAt: BASE + (250 - index) * MINUTE,
  }));
  const pager = createPager(seeds);
  const client = new PaseoLocalClient({ serviceApi: serviceApi(async (options) => pager.list(options)) });

  const sessions = await client.listAntigravitySessions();
  assert.equal(sessions.length, 250);
  assert.deepEqual(sessions.map((session) => session.id), seeds.map((seed) => seed.id));
  assert.equal(pager.calls.length, 3, "250 sessions at limit 100 span exactly 3 pages");
  for (const [index, call] of pager.calls.entries()) {
    assert.deepEqual(call.sort, EXPECTED_SORT, `page ${index + 1} must request immutable created_at ASC ordering`);
    assert.deepEqual(call.filter, { includeArchived: false, includeBackground: true }, `page ${index + 1} filter unchanged`);
    assert.equal(call.page?.limit, 100, `page ${index + 1} keeps limit 100`);
    assert.equal(call.timeout, 3000, `page ${index + 1} keeps the 3s timeout`);
  }
  assert.equal(pager.calls[0]!.page?.cursor, undefined, "first page starts without a cursor");
  assert.deepEqual(
    pager.calls.slice(1).map((call) => call.page?.cursor),
    pager.issuedCursors,
    "subsequent pages carry the exact opaque cursor issued by the previous page",
  );
});

const MISSING_CURSOR_VARIANTS: { label: string; pageInfo: unknown }[] = [
  { label: "nextCursor:null", pageInfo: { hasMore: true, nextCursor: null } },
  { label: "nextCursor:undefined", pageInfo: { hasMore: true, nextCursor: undefined } },
  { label: "nextCursor:空字符串", pageInfo: { hasMore: true, nextCursor: "" } },
  { label: "缺少 nextCursor 字段", pageInfo: { hasMore: true } },
  { label: "nextCursor:非字符串", pageInfo: { hasMore: true, nextCursor: 42 } },
];

for (const { label, pageInfo } of MISSING_CURSOR_VARIANTS) {
  test(`R234 F-AG1: hasMore:true 但 nextCursor 无效（${label}）必须 fail-closed 抛 Paseo 会话分页异常`, async () => {
    let calls = 0;
    const api = serviceApi(async () => {
      calls += 1;
      return {
        entries: [{ agent: { id: "busy-ag", title: "busy", status: "running", provider: "antigravity/gemini-2.5-pro" } }],
        pageInfo,
      };
    });
    const client = new PaseoLocalClient({ serviceApi: api });
    await assert.rejects(
      () => client.listAntigravitySessions(),
      (error: unknown) => error instanceof Error && error.message === PAGINATION_ERROR,
      "hasMore:true without a usable nextCursor must throw instead of returning a truncated snapshot",
    );
    assert.equal(calls, 1);
  });
}

test("R234 F-AG1: hasMore:false 且 nextCursor:null 时正常结束并返回当页 AG 会话", async () => {
  let calls = 0;
  const api = serviceApi(async () => {
    calls += 1;
    return {
      entries: [
        { agent: { id: "a1", title: "idle-ag", status: "idle", provider: "antigravity/gemini-2.5-pro" } },
        { agent: { id: "x1", title: "codex", status: "running", provider: "codex" } },
        { agent: { id: "a2", title: "busy-ag", status: "running", provider: "antigravity" } },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    };
  });
  const client = new PaseoLocalClient({ serviceApi: api });
  const sessions = await client.listAntigravitySessions();
  assert.equal(calls, 1, "terminal page must not trigger another request");
  assert.deepEqual(sessions.map((session) => session.id), ["a1", "a2"]);
  assert.equal(sessions[1]!.status, "running");
});

test("R234 F-AG1/R2 S1: 跨页重复的 agent.id 去重后仅计一次，顺序保持首次出现", async () => {
  const pages = [
    {
      entries: [
        { agent: { id: "dup", title: "first", status: "running", provider: "antigravity/gemini-2.5-pro" } },
        { agent: { id: "other", title: "other", status: "idle", provider: "antigravity" } },
        { agent: { id: "non-ag", title: "codex", status: "running", provider: "codex" } },
        { agent: { id: "dup", title: "same-page-dup", status: "running", provider: "antigravity/gemini-2.5-pro" } },
      ],
      pageInfo: { hasMore: true, nextCursor: "cursor-1" },
    },
    {
      entries: [
        { agent: { id: "dup", title: "second", status: "running", provider: "antigravity/gemini-2.5-pro" } },
        { agent: { id: "tail", title: "tail", status: "idle", provider: "antigravity" } },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    },
  ];
  let calls = 0;
  const api = serviceApi(async () => pages[Math.min(calls++, pages.length - 1)]!);
  const client = new PaseoLocalClient({ serviceApi: api });
  const sessions = await client.listAntigravitySessions();
  assert.equal(calls, 2);
  assert.deepEqual(sessions.map((session) => session.id), ["dup", "other", "tail"]);
});

test("R234 F-AG1: 保留重复游标检测——宿主重复下发同一 nextCursor 时 fail-closed 抛 Paseo 会话分页异常", async () => {
  let calls = 0;
  const api = serviceApi(async () => {
    calls += 1;
    return {
      entries: [{ agent: { id: `idle-${calls}`, title: "idle", status: "idle", provider: "antigravity/model-1" } }],
      pageInfo: { hasMore: true, nextCursor: "cursor-repeat" },
    };
  });
  const client = new PaseoLocalClient({ serviceApi: api });
  await assert.rejects(
    () => client.listAntigravitySessions(),
    (error: unknown) => error instanceof Error && error.message === PAGINATION_ERROR,
  );
  assert.equal(calls, 2, "the repeated cursor must be rejected before a third request");
});

function scriptedSequentialPages(totalPages: number) {
  let calls = 0;
  const api = serviceApi(async () => {
    calls += 1;
    const last = calls === totalPages;
    return {
      entries: [{ agent: { id: `p${String(calls).padStart(3, "0")}`, title: "page", status: "idle", provider: "antigravity/model-1" } }],
      pageInfo: last
        ? { hasMore: false, nextCursor: null }
        : { hasMore: true, nextCursor: `cursor-${calls}` },
    };
  });
  return { api, calls: () => calls };
}

test("R234 F-AG1: 翻页上限 500 页——恰好 500 页且末页 hasMore:false 正常完成，不误伤合法上界", async () => {
  const sequence = scriptedSequentialPages(500);
  const client = new PaseoLocalClient({ serviceApi: sequence.api });
  const sessions = await client.listAntigravitySessions();
  assert.equal(sessions.length, 500);
  assert.equal(sequence.calls(), 500);
});

test("R234 F-AG1: 第 500 页仍 hasMore:true 且携带有效 nextCursor 时 fail-closed 抛 Paseo 会话分页异常，不请求第 501 页", async () => {
  const sequence = scriptedSequentialPages(501);
  const client = new PaseoLocalClient({ serviceApi: sequence.api });
  await assert.rejects(
    () => client.listAntigravitySessions(),
    (error: unknown) => error instanceof Error && error.message === PAGINATION_ERROR,
  );
  assert.equal(sequence.calls(), 500, "the page budget must stop before issuing a 501st request");
});
