/**
 * R234 / F-AG1 R2（公司-pc 跨机只读终审 072b722a 的 2 必修 + 1 建议）：
 * - M1：hasMore:true 时 nextCursor 必须是 trim 后非空字符串；全部 Unicode 空白游标
 *   （空格/制表/换行/CRLF 混合/NBSP/全角空格/BOM/行段分隔等）一律 fail-closed 抛
 *   “Paseo 会话分页异常。”；合法不透明游标原样透传，绝不做 trim 篡改；hasMore:false 正常终止。
 * - M2：page / page.entries / pageInfo / pageInfo.hasMore 严格校验；pageInfo 缺失、null、
 *   undefined、{}、[]、原始值或 hasMore 非布尔（缺失/"true"/1/null/0/undefined/""）时，
 *   不论是否携带 nextCursor 一律 fail-closed，绝不静默返回截断列表或继续翻页。
 * - S1：同一 agent.id 重复出现时以最后出现的新快照覆盖旧快照（后页 running 覆盖前页 idle），
 *   去重且顺序保持首次出现。
 *
 * 先红后绿：在未改生产码的 4959d357 基线上运行本文件，M1 空白游标、M2 全部非法形状与 S1
 * 应行为性失败；合法不透明游标透传与 hasMore:false 终止为基线即绿的回归守卫。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PaseoLocalClient, type HostApi } from "../server/paseo-client.ts";

const PAGINATION_ERROR = "Paseo 会话分页异常。";

function antigravityAgent(id: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: id,
    status: "idle",
    provider: "antigravity/gemini-2.5-pro",
    model: "gemini-2.5-pro",
    ...patch,
  };
}

function serviceApi(list: (options?: any) => unknown): HostApi {
  return { agents: { list } } as unknown as HostApi;
}

async function rejectsPagination(run: () => Promise<unknown>): Promise<void> {
  await assert.rejects(
    run,
    (error: unknown) => error instanceof Error && error.message === PAGINATION_ERROR,
  );
}

// ---------------------------------------------------------------------------
// M1：全空白 nextCursor 必须 fail-closed；合法不透明游标原样透传；false 正常终止
// ---------------------------------------------------------------------------

const BLANK_CURSORS: { label: string; value: string }[] = [
  { label: "单个空格 U+0020", value: " " },
  { label: "三个空格 U+0020", value: "   " },
  { label: "制表符 U+0009", value: "\t" },
  { label: "换行 U+000A", value: "\n" },
  { label: "空格制表回车换行混合", value: " \t\r\n " },
  { label: "NBSP U+00A0", value: "\u00A0" },
  { label: "全角空格 U+3000", value: "\u3000" },
  { label: "BOM U+FEFF", value: "\uFEFF" },
  { label: "NBSP 全角空格 BOM 混合", value: "\u00A0\u3000\uFEFF" },
  { label: "垂直制表与换页 U+000B/U+000C", value: "\v\f" },
  { label: "行分隔与段分隔 U+2028/U+2029", value: "\u2028\u2029" },
  { label: "NEL U+0085", value: "\u0085" },
  { label: "零宽空格 ZWSP U+200B", value: "\u200B" },
  { label: "零宽非连接符 ZWNJ U+200C", value: "\u200C" },
  { label: "零宽连接符 ZWJ U+200D", value: "\u200D" },
  { label: "词连接符 WORD JOINER U+2060", value: "\u2060" },
  { label: "蒙古文元音分隔符 U+180E", value: "\u180E" },
  { label: "软连字符 U+00AD", value: "\u00AD" },
  { label: "空格 ZWSP 空格混合", value: " \u200B " },
  { label: "NBSP ZWSP NBSP 混合", value: "\u00A0\u200B\u00A0" },
  { label: "NEL 与全部新增格式字符混合", value: "\u0085\u200B\u200C\u200D\u2060\u180E\u00AD" },
];

for (const { label, value } of BLANK_CURSORS) {
  test(`R234 R2 M1: hasMore:true 时全空白 nextCursor（${label}）必须 fail-closed 抛 Paseo 会话分页异常`, async () => {
    let calls = 0;
    const api = serviceApi(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          entries: [{ agent: antigravityAgent("busy-ag", { status: "running" }) }],
          pageInfo: { hasMore: true, nextCursor: value },
        };
      }
      return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
    });
    const client = new PaseoLocalClient({ serviceApi: api });
    await rejectsPagination(() => client.listAntigravitySessions());
    assert.equal(calls, 1, "a whitespace-only cursor must be rejected before any follow-up request");
  });
}

const VALID_OPAQUE_CURSORS: { label: string; value: string }[] = [
  { label: "首尾空格制表包裹", value: "  opaque:cursor/+=?&%20\t" },
  { label: "首尾 NBSP 全角空格 BOM 包裹", value: "\u00A0\u3000\uFEFFopaque-cursor\uFEFF\u3000\u00A0" },
  { label: "内部含空白且首尾混合空白", value: " \t opaque cursor \u00A0/\u3000keep \r\n" },
  { label: "含可见字符与零宽/软连字符/词连接符/蒙古文分隔符", value: "vis\u200Bible\u00ADcursor\u2060keep\u180Etail" },
];

for (const { label, value } of VALID_OPAQUE_CURSORS) {
  test(`R234 R2 M1: 合法不透明游标（${label}）原样透传，不 trim 篡改`, async () => {
    const seen: (string | undefined)[] = [];
    let calls = 0;
    const api = serviceApi(async (options?: any) => {
      calls += 1;
      seen.push(options?.page?.cursor);
      if (calls === 1) {
        return {
          entries: [{ agent: antigravityAgent("a1") }],
          pageInfo: { hasMore: true, nextCursor: value },
        };
      }
      return {
        entries: [{ agent: antigravityAgent("a2") }],
        pageInfo: { hasMore: false, nextCursor: null },
      };
    });
    const client = new PaseoLocalClient({ serviceApi: api });
    const sessions = await client.listAntigravitySessions();
    assert.deepEqual(sessions.map((session) => session.id), ["a1", "a2"]);
    assert.equal(calls, 2);
    assert.equal(seen[0], undefined, "first page starts without a cursor");
    assert.equal(seen[1], value, "opaque cursor must arrive byte-for-byte unchanged, never trimmed");
    assert.ok(seen[1]!.trim().length > 0);
  });
}

test("R234 R2 M1: hasMore:false 时 nextCursor 为 null、undefined、空白、非法或残留有效值均正常终止且不再翻页", async () => {
  const terminalCursors: { label: string; include: boolean; value?: unknown }[] = [
    { label: "nextCursor:null", include: true, value: null },
    { label: "nextCursor 缺失", include: false },
    { label: "nextCursor:空白", include: true, value: " \t\u00A0\u3000\uFEFF " },
    { label: "nextCursor:非法数字", include: true, value: 42 },
    { label: "nextCursor:残留非空字符串", include: true, value: "unused-cursor" },
  ];
  for (const { label, include, value } of terminalCursors) {
    let calls = 0;
    const pageInfo: Record<string, unknown> = { hasMore: false };
    if (include) pageInfo.nextCursor = value;
    const api = serviceApi(async () => {
      calls += 1;
      return {
        entries: [{ agent: antigravityAgent("a1", { status: "running" }) }],
        pageInfo,
      };
    });
    const client = new PaseoLocalClient({ serviceApi: api });
    const sessions = await client.listAntigravitySessions();
    assert.deepEqual(sessions.map((session) => session.id), ["a1"], `${label}: terminal page is returned as-is`);
    assert.equal(sessions[0]!.status, "running", `${label}: running state stays visible`);
    assert.equal(calls, 1, `${label}: hasMore:false must never trigger a follow-up request`);
  }
});

// ---------------------------------------------------------------------------
// M2：pageInfo / hasMore 严格校验（含带游标与不带游标）
// ---------------------------------------------------------------------------

const INVALID_PAGE_INFO_SHAPES: { label: string; omit: boolean; value?: unknown }[] = [
  { label: "pageInfo 字段缺失", omit: true },
  { label: "pageInfo:null", omit: false, value: null },
  { label: "pageInfo:undefined", omit: false, value: undefined },
  { label: "pageInfo:{}", omit: false, value: {} },
  { label: "pageInfo:[] 空数组", omit: false, value: [] },
  {
    label: "携带 hasMore 与 nextCursor 的数组",
    omit: false,
    value: Object.assign([], { hasMore: true, nextCursor: "cursor-in-array" }),
  },
  { label: "字符串原始值", omit: false, value: "pageInfo" },
  { label: "数字原始值", omit: false, value: 1 },
  { label: "布尔原始值 true", omit: false, value: true },
];

for (const { label, omit, value } of INVALID_PAGE_INFO_SHAPES) {
  test(`R234 R2 M2: pageInfo 形状非法（${label}）必须 fail-closed 抛 Paseo 会话分页异常`, async () => {
    let calls = 0;
    const firstPage: any = { entries: [{ agent: antigravityAgent("busy-ag", { status: "running" }) }] };
    if (!omit) firstPage.pageInfo = value;
    const api = serviceApi(async () => {
      calls += 1;
      if (calls === 1) return firstPage;
      return {
        entries: [{ agent: antigravityAgent("unexpected-second-page") }],
        pageInfo: { hasMore: false, nextCursor: null },
      };
    });
    const client = new PaseoLocalClient({ serviceApi: api });
    await rejectsPagination(() => client.listAntigravitySessions());
    assert.equal(calls, 1, "a malformed pageInfo must fail on the first response");
  });
}

const INVALID_HAS_MORE_VALUES: { label: string; value: Record<string, unknown> }[] = [
  { label: "缺失且不带游标", value: { nextCursor: null } },
  { label: "缺失且携带非空游标", value: { nextCursor: "cursor-valid" } },
  { label: '字符串 "true" 且不带游标', value: { hasMore: "true", nextCursor: null } },
  { label: '字符串 "true" 且携带非空游标', value: { hasMore: "true", nextCursor: "cursor-valid" } },
  { label: "数字 1 且不带游标", value: { hasMore: 1, nextCursor: null } },
  { label: "数字 1 且携带非空游标", value: { hasMore: 1, nextCursor: "cursor-valid" } },
  { label: "null 且不带游标", value: { hasMore: null, nextCursor: null } },
  { label: "null 且携带非空游标", value: { hasMore: null, nextCursor: "cursor-valid" } },
  { label: "数字 0 且不带游标", value: { hasMore: 0, nextCursor: null } },
  { label: "数字 0 且携带非空游标", value: { hasMore: 0, nextCursor: "cursor-valid" } },
  { label: "显式 undefined 且携带非空游标", value: { hasMore: undefined, nextCursor: "cursor-valid" } },
  { label: "空字符串且携带非空游标", value: { hasMore: "", nextCursor: "cursor-valid" } },
];

for (const { label, value } of INVALID_HAS_MORE_VALUES) {
  test(`R234 R2 M2: hasMore 非布尔（${label}）必须 fail-closed 抛 Paseo 会话分页异常`, async () => {
    let calls = 0;
    const api = serviceApi(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          entries: [{ agent: antigravityAgent("busy-ag", { status: "running" }) }],
          pageInfo: value,
        };
      }
      return {
        entries: [{ agent: antigravityAgent("unexpected-second-page") }],
        pageInfo: { hasMore: false, nextCursor: null },
      };
    });
    const client = new PaseoLocalClient({ serviceApi: api });
    await rejectsPagination(() => client.listAntigravitySessions());
    assert.equal(calls, 1, "a non-boolean hasMore must fail closed instead of stopping or paging on");
  });
}

// ---------------------------------------------------------------------------
// M2：page / page.entries 非数组或形状非法同样 fail-closed
// ---------------------------------------------------------------------------

const VALID_TERMINAL_PAGE_INFO = { hasMore: false, nextCursor: null };

const INVALID_PAGE_CASES: { label: string; page: unknown }[] = [
  { label: "page 为 undefined", page: undefined },
  { label: "page 为 null", page: null },
  { label: "page 为字符串原始值", page: "not-a-page" },
  { label: "page 为数字原始值", page: 42 },
  { label: "page 为布尔原始值 true", page: true },
  { label: "page 为空数组", page: [] },
  {
    label: "page 为携带合法 entries 与 pageInfo 的数组",
    page: Object.assign([], {
      entries: [{ agent: antigravityAgent("a1") }],
      pageInfo: VALID_TERMINAL_PAGE_INFO,
    }),
  },
  { label: "page 缺少 entries", page: { pageInfo: VALID_TERMINAL_PAGE_INFO } },
  { label: "page.entries 为 null", page: { entries: null, pageInfo: VALID_TERMINAL_PAGE_INFO } },
  { label: "page.entries 为 undefined", page: { entries: undefined, pageInfo: VALID_TERMINAL_PAGE_INFO } },
  { label: "page.entries 为空对象", page: { entries: {}, pageInfo: VALID_TERMINAL_PAGE_INFO } },
  { label: "page.entries 为数字", page: { entries: 42, pageInfo: VALID_TERMINAL_PAGE_INFO } },
  { label: "page.entries 为字符串", page: { entries: "not-array", pageInfo: VALID_TERMINAL_PAGE_INFO } },
  {
    label: "page.entries 为 Set 可迭代对象但非数组",
    page: { entries: new Set([{ agent: antigravityAgent("a1") }]), pageInfo: VALID_TERMINAL_PAGE_INFO },
  },
  {
    label: "page.entries 为类数组对象但非数组",
    page: { entries: { length: 1, 0: { agent: antigravityAgent("a1") } }, pageInfo: VALID_TERMINAL_PAGE_INFO },
  },
];

for (const { label, page } of INVALID_PAGE_CASES) {
  test(`R234 R2 M2: page/page.entries 非法（${label}）必须 fail-closed 抛 Paseo 会话分页异常`, async () => {
    let calls = 0;
    const api = serviceApi(async () => {
      calls += 1;
      if (calls === 1) return page;
      return { entries: [], pageInfo: VALID_TERMINAL_PAGE_INFO };
    });
    const client = new PaseoLocalClient({ serviceApi: api });
    await rejectsPagination(() => client.listAntigravitySessions());
    assert.equal(calls, 1, "a malformed page must fail on the first response");
  });
}

// ---------------------------------------------------------------------------
// S1：重复 agent.id 保留最后出现的新快照；顺序保持首次出现且去重
// ---------------------------------------------------------------------------

test("R234 R2 S1: 重复 agent.id 以后页最新快照覆盖旧快照（idle→running），顺序保持首次出现且只计一次", async () => {
  const pages = [
    {
      entries: [
        {
          agent: antigravityAgent("id-a", {
            title: "agent-a old",
            status: "idle",
            model: "model-old",
            waitingOn: null,
            backgroundWork: null,
            attentionReason: null,
          }),
        },
        { agent: antigravityAgent("id-b", { title: "agent-b old", status: "idle" }) },
        { agent: antigravityAgent("cross-page", { title: "cross old", status: "idle", provider: "antigravity" }) },
        { agent: { id: "non-ag", title: "codex", status: "running", provider: "codex" } },
      ],
      pageInfo: { hasMore: true, nextCursor: "cursor-1" },
    },
    {
      entries: [
        {
          agent: antigravityAgent("id-b", {
            title: "agent-b latest",
            status: "running",
            model: "model-new",
            waitingOn: 2,
            backgroundWork: { count: 1 },
            attentionReason: "permission",
          }),
        },
        { agent: antigravityAgent("cross-page", { title: "cross new", status: "running", provider: "antigravity" }) },
        { agent: antigravityAgent("id-a", { title: "agent-a latest", status: "idle", model: "model-latest" }) },
        { agent: antigravityAgent("id-c", { title: "agent-c", status: "idle", provider: "antigravity" }) },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    },
  ];
  let calls = 0;
  const api = serviceApi(async () => pages[Math.min(calls++, pages.length - 1)]!);
  const client = new PaseoLocalClient({ serviceApi: api });
  const sessions = await client.listAntigravitySessions();

  assert.equal(calls, 2);
  assert.deepEqual(
    sessions.map((session) => session.id),
    ["id-a", "id-b", "cross-page", "id-c"],
    "each agent.id appears once in first-appearance order",
  );

  const latestB = sessions.find((session) => session.id === "id-b")!;
  assert.equal(latestB.title, "agent-b latest", "later page snapshot must replace the old title");
  assert.equal(latestB.status, "running", "later running state must replace the earlier idle snapshot");
  assert.equal(latestB.modelId, "model-new", "later model snapshot wins");
  assert.equal(latestB.waitingOn, 2, "later idle-guard fields win");
  assert.equal(latestB.backgroundWorkCount, 1, "later backgroundWork.count wins");
  assert.equal(latestB.attentionReason, "permission", "later attentionReason wins");
  assert.equal(latestB.archived, false);

  const latestA = sessions.find((session) => session.id === "id-a")!;
  assert.equal(latestA.title, "agent-a latest", "a later duplicate snapshot replaces the earlier one even when still idle");
  assert.equal(latestA.modelId, "model-latest");
  assert.equal(latestA.status, "idle");

  const latestCrossPage = sessions.find((session) => session.id === "cross-page")!;
  assert.equal(latestCrossPage.title, "cross new", "a later page snapshot for cross-page overrides the old one");
  assert.equal(latestCrossPage.status, "running");
});

test("R234 R3 S1-R2: 真正同一页 entries 内重复 agent.id（前 idle 后 running）仅返回 1 条且保留后者 running 状态", async () => {
  let calls = 0;
  const api = serviceApi(async () => {
    calls += 1;
    return {
      entries: [
        {
          agent: antigravityAgent("duplicate-in-page", {
            title: "first-idle",
            status: "idle",
            model: "model-idle",
            waitingOn: null,
            backgroundWork: null,
            attentionReason: null,
          }),
        },
        {
          agent: antigravityAgent("duplicate-in-page", {
            title: "second-running",
            status: "running",
            model: "model-running",
            waitingOn: 2,
            backgroundWork: { count: 1 },
            attentionReason: "permission",
          }),
        },
      ],
      pageInfo: { hasMore: false, nextCursor: null },
    };
  });
  const client = new PaseoLocalClient({ serviceApi: api });
  const sessions = await client.listAntigravitySessions();

  assert.equal(calls, 1, "a terminal page with an in-page duplicate must stay a single request");
  assert.equal(sessions.length, 1, "the same agent.id twice inside one page yields exactly one summary");
  assert.equal(sessions[0]!.id, "duplicate-in-page", "insertion order follows first appearance");
  assert.equal(sessions[0]!.status, "running", "the later in-page running snapshot must override the earlier idle one");
  assert.equal(sessions[0]!.title, "second-running");
  assert.equal(sessions[0]!.modelId, "model-running");
  assert.equal(sessions[0]!.waitingOn, 2);
  assert.equal(sessions[0]!.backgroundWorkCount, 1);
  assert.equal(sessions[0]!.attentionReason, "permission");
});
