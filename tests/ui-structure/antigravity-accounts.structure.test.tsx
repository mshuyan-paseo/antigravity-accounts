/**
 * G2 运行时结构场景 — canonical-v3（node:test 运行器分支，与 rws/question-push 同一 harness）。
 *
 * 用 react-test-renderer 真实渲染组件树（真实 React 语义：effect 时序、状态更新与重渲染），
 * 宿主 SDK / react-native 由 scripts/ui-structure 的忠实替身经 node-test-adapter 重定向提供；
 * 对齐守卫在任何场景加载前先跑（installed SDK === package.json 声明 === 0.21.5）。
 *
 * 保护的用户硬约束（BASELINE §6 / 派单任务 1A）在 UI 渲染层的落点：
 *   ① PC 底部每客户端占一行、原生统一风格、点击直接进账号配置面板（不跳 usage）
 *      → AccountsItem 单 Pressable 行 + onPress 只调 openScreen({screenId:"accounts"})。
 *   ② 移动端顶部始终展示当前账号 5h + 全池周额度（刷新失败走缓存，任何时候不缺失）
 *      → ActiveHeroCard + WeeklySummaryHeroCard 在 live / 缓存降级 / 订阅推送态均渲染。
 *   ③ 设置页入口在 Settings → 移动端 contribute 必须调 addSettingsScreen(id=accounts)。
 *   ④ 排序仅用周额度 → 「剩余优先」排序下 5h 更低但周额度更高的账号必须排前。
 *   ⑤ 自动切号选举严格「周重置时间档→周额度→5h 额度」是服务端 election.ts 职责，
 *      已由 tests/election.test.ts 覆盖；本 UI 套件不重测服务端选举，只保护展示层。
 *
 * 结构卫生：每个渲染态都 assertCleanStructure（U1–U7）。antigravity 用自定义 View 卡片，
 * 属 N/A adopter（不使用宿主 SettingsCard/Settings* 行），结构天然 clean，仍逐态断言；
 * 另断言 Pressable 子树绝不嵌套 Pressable（RN Web 点击冒泡 / 读屏吞按钮的根治断言）。
 *
 * 夹具邮箱一律为 example.test 合成占位（与既有测试同惯例），不含任何真实凭据。
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { Platform } from "react-native";

import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
  type JsonNode,
} from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import contribute from "../../index.client";
import { AccountsScreen, AccountsSettingsScreen } from "../../client/accounts-screen";
import { control, getSnapshot, snapshotSchema, type Snapshot } from "../../shared/contracts";

// ---------------------------------------------------------------------------
// 主题 / props / 夹具
// ---------------------------------------------------------------------------

const theme = {
  colors: {
    surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
    foreground: "#eeeeee", foregroundMuted: "#999999", accent: "#00aaff", accentForeground: "#ffffff",
    statusSuccess: "#00cc00", statusWarning: "#cccc00", statusDanger: "#cc0000",
  },
  fontSize: { sm: 12, base: 14 },
} as any;

const host = { id: "host-1", label: "测试主机" };
const wideLayout = { compact: false, platform: "web" } as any;
const mobileLayout = { compact: true, platform: "ios" } as any;

const footerProps = (patch: Record<string, any> = {}) => ({
  theme, host, layout: wideLayout,
  currentScreen: null, openScreen: () => {}, openPopover: () => {},
  ...patch,
});
const screenProps = (patch: Record<string, any> = {}) => ({
  theme, host, layout: mobileLayout,
  ...patch,
});

/** 三账号活体快照：active(a1) + 备用低周额度(a2, 5h 高) + 备用高周额度(a3, 5h 低)。
 *  a2/a3 的 5h 与周额度故意倒挂，用于证明「剩余优先」排序只读周额度（硬约束④）。
 *  全池周额度均值 = (67+25+85)/3 = 59（整数，便于断言）。 */
function liveSnapshot(): Snapshot {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const checkedAt = iso(now - 60_000);
  const windows = (fiveHour: number, weekly: number) => [
    { label: "Gemini Models · 5h", remaining: fiveHour, resetAt: iso(now + 3_600_000) },
    { label: "Gemini Models · weekly", remaining: weekly, resetAt: iso(now + 86_400_000) },
  ];
  return snapshotSchema.parse({
    epoch: "e1", revision: 1,
    activeEmail: "active@example.test", targetEmail: null,
    phase: "idle", message: "",
    accounts: [
      { id: "a1", email: "active@example.test", label: "主账号", subscriptionTier: "PRO", quota: { fetchedAt: checkedAt, windows: windows(36, 67) } },
      { id: "a2", email: "standby-low@example.test", label: "备用低", subscriptionTier: "PRO", quota: { fetchedAt: checkedAt, windows: windows(90, 25) } },
      { id: "a3", email: "standby-high@example.test", label: "备用高", subscriptionTier: "PRO", quota: { fetchedAt: checkedAt, windows: windows(10, 85) } },
    ],
    sessions: [], operationId: null, ready: true, runtimeManaged: true,
    activeQuotaGroups: ["gemini"],
    quotaMonitor: {
      status: "ready", accountId: "a1", checkedAt,
      groups: [{
        name: "Gemini Models", state: "ok",
        windows: [
          { label: "5h", remaining: 36, resetAt: iso(now + 3_600_000) },
          { label: "weekly", remaining: 67, resetAt: iso(now + 86_400_000) },
        ],
      }],
    },
  });
}

function emptySnapshot(): Snapshot {
  return snapshotSchema.parse({
    epoch: "e1", revision: 1, activeEmail: null, targetEmail: null,
    phase: "idle", message: "", accounts: [], sessions: [],
    operationId: null, ready: true, runtimeManaged: true,
  });
}

/** 两小时前的缓存读数且无活体监控：侧栏与顶部仍须保留数字（缓存兜底）。 */
function staleSnapshot(): Snapshot {
  const snap = liveSnapshot() as any;
  const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
  for (const account of snap.accounts) account.quota.fetchedAt = old;
  delete snap.quotaMonitor;
  return snapshotSchema.parse(snap);
}

beforeEach(() => {
  resetHarness();
  Platform.OS = "web";
});

// ---------------------------------------------------------------------------
// 树遍历 / 结构卫生辅助
// ---------------------------------------------------------------------------

function textsOf(node: JsonNode | Array<JsonNode | string> | string | null, out: string[] = []): string[] {
  if (node == null) return out;
  if (typeof node === "string") { out.push(node); return out; }
  if (Array.isArray(node)) { for (const child of node) textsOf(child, out); return out; }
  for (const child of node.children ?? []) textsOf(child, out);
  return out;
}

/** 每个 Text 节点的后代字符串拼接为一个块（`剩余 {label}` 这类分段文本按整块断言）。 */
function textBlocksOf(node: any, out: string[] = []): string[] {
  if (node == null || typeof node === "string") return out;
  if (Array.isArray(node)) { for (const child of node) textBlocksOf(child, out); return out; }
  if (node.type === "Text") { out.push(textsOf(node).join("")); return out; }
  for (const child of node.children ?? []) textBlocksOf(child, out);
  return out;
}

function flattenStyle(style: any): any {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flattenStyle));
  return style;
}

/** 进度条填充宽度（height:"100%" 的百分比宽度 View）。 */
function fillWidths(tree: any): string[] {
  const out: string[] = [];
  const walk = (node: any) => {
    if (node == null || typeof node === "string") return;
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    if (node.type === "View") {
      const style = flattenStyle(node.props?.style);
      if (style.height === "100%" && typeof style.width === "string" && style.width.endsWith("%")) out.push(style.width);
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return out;
}

/** Pressable 子树绝不嵌套 Pressable。 */
function nestedPressableViolations(node: any, insidePressable: boolean, out: string[] = []): string[] {
  if (node == null || typeof node === "string") return out;
  if (Array.isArray(node)) { for (const child of node) nestedPressableViolations(child, insidePressable, out); return out; }
  const isPressable = node.type === "Pressable";
  if (isPressable && insidePressable) out.push(String(node.props?.accessibilityLabel ?? node.type));
  for (const child of node.children ?? []) nestedPressableViolations(child, insidePressable || isPressable, out);
  return out;
}

function assertNoNestedPressable(tree: any) {
  assert.deepEqual(nestedPressableViolations(tree, false), [], "Pressable 绝不嵌套 Pressable");
}

/** 每个渲染态的统一结构卫生断言（G2 U1–U7 + 无嵌套 Pressable）。 */
function assertHygiene(renderer: any) {
  const result = assertCleanStructure(renderer.toJSON());
  assertNoNestedPressable(renderer.toJSON());
  return result;
}

/** 记录型假 client：捕获 contribute 的全部注册。 */
function recordingClient() {
  const registrations: Array<{ api: string; def: any }> = [];
  const record = (api: string) => (def: any) => { registrations.push({ api, def }); return () => {}; };
  const client = {
    addScreen: record("addScreen"),
    addSidebarHeaderItem: record("addSidebarHeaderItem"),
    addSidebarFooterItem: record("addSidebarFooterItem"),
    addSettingsScreen: record("addSettingsScreen"),
    addCommandCenterItem: record("addCommandCenterItem"),
  };
  return { client, registrations };
}

/** 通过可见文本定位其所属 Pressable（Action / 排序 pill 均为 Pressable>Text）。 */
function pressableByText(renderer: any, text: string) {
  const node = renderer.root.findAll((n: any) => n.type === "Text" && n.props.children === text)[0];
  assert.ok(node, `未找到文本节点: ${text}`);
  let cur = node.parent;
  while (cur && cur.type !== "Pressable") cur = cur.parent;
  assert.ok(cur, `文本 ${text} 没有 Pressable 祖先`);
  return cur;
}

const pushSnapshot = async (snapshot: Snapshot) => {
  assert.ok(harness.subscriptionPush, "订阅尚未挂载");
  await act(async () => { harness.subscriptionPush!(snapshot); });
};

// ---------------------------------------------------------------------------
// ① PC 底部单行入口（AccountsItem，经 contribute 注册捕获）
// ---------------------------------------------------------------------------

test("PC 底栏：单 Pressable 行、点击直进账号配置面板（不跳 usage）、5h+wk 双计量", async () => {
  const { client, registrations } = recordingClient();
  contribute(client as any);
  const footer = registrations.find((r) => r.api === "addSidebarFooterItem");
  assert.ok(footer, "PC 必须注册 sidebar footer 入口");
  assert.equal(footer!.def.id, "accounts");
  assert.equal(footer!.def.Component.name, "AccountsItem");
  assert.equal(registrations.some((r) => r.api === "addSettingsScreen"), false, "PC 不注册 Settings 页（入口在底栏）");

  const opened: any[] = [];
  const renderer = await renderStructure(h(footer!.def.Component, footerProps({
    openScreen: (input: any) => opened.push(input),
  })));
  // 订阅未推送前：空池占位标题。
  assert.ok(textsOf(renderer.toJSON()).includes("Antigravity 账号"));
  assertHygiene(renderer);

  await pushSnapshot(liveSnapshot());
  const tree = renderer.toJSON() as JsonNode;
  assertHygiene(renderer);
  assert.equal(tree.type, "Pressable", "整行是单个 Pressable");
  assert.equal(renderer.root.findAll((n: any) => n.type === "Pressable").length, 1, "全行只有一个 Pressable");
  assert.equal(tree.props.accessibilityRole, "button");
  assert.match(String(tree.props.accessibilityLabel), /5h 剩余 36%/);
  assert.match(String(tree.props.accessibilityLabel), /wk 剩余 59%/);
  // 两个额度计量条：5h 36% 与全池周均值 59%。
  assert.deepEqual(fillWidths(tree).sort(), ["36%", "59%"]);
  // 行几何：原生统一风格的单行（宽 100%、横向、minHeight 28）。
  const rowStyle = flattenStyle(typeof tree.props.style === "function" ? tree.props.style({ pressed: false }) : tree.props.style);
  assert.equal(rowStyle.width, "100%");
  assert.equal(rowStyle.flexDirection, "row");
  assert.equal(rowStyle.minHeight, 28);

  await act(async () => { tree.props.onPress(); });
  assert.deepEqual(opened, [{ screenId: "accounts" }], "点击直接进账号配置面板，绝不跳 usage");
  await unmountStructure(renderer);
});

test("PC 底栏：空池显示标题文字、无计量条，点击仍进账号配置面板", async () => {
  const { client, registrations } = recordingClient();
  contribute(client as any);
  const footer = registrations.find((r) => r.api === "addSidebarFooterItem")!;
  const opened: any[] = [];
  const renderer = await renderStructure(h(footer.def.Component, footerProps({
    openScreen: (input: any) => opened.push(input),
  })));
  await pushSnapshot(emptySnapshot());
  const tree = renderer.toJSON() as JsonNode;
  assertHygiene(renderer);
  assert.equal(tree.type, "Pressable");
  assert.ok(textsOf(tree).includes("Antigravity 账号"), "空池保留可发现的标题文字");
  assert.deepEqual(fillWidths(tree), [], "空池不渲染进度条");
  assert.equal(String(tree.props.accessibilityLabel), "Antigravity 账号");
  await act(async () => { tree.props.onPress(); });
  assert.deepEqual(opened, [{ screenId: "accounts" }]);
  await unmountStructure(renderer);
});

test("PC 底栏：两小时前的缓存读数仍保留 5h+wk 数字（刷新失败走缓存）", async () => {
  const { client, registrations } = recordingClient();
  contribute(client as any);
  const footer = registrations.find((r) => r.api === "addSidebarFooterItem")!;
  const renderer = await renderStructure(h(footer.def.Component, footerProps()));
  await pushSnapshot(staleSnapshot());
  const tree = renderer.toJSON() as JsonNode;
  assertHygiene(renderer);
  assert.deepEqual(fillWidths(tree).sort(), ["36%", "59%"], "缓存读数不塌缩为占位符");
  const texts = textsOf(tree);
  assert.ok(texts.includes("36%"));
  assert.ok(texts.includes("59%"));
  assert.equal(texts.filter((t) => t === "--").length, 0, "不出现 -- 占位");
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// ③ 移动端注册：More 抽屉菜单行 + Settings 页入口（ios / android）
// ---------------------------------------------------------------------------

for (const platformOS of ["ios", "android"] as const) {
  test(`移动端 (${platformOS})：contribute 注册 addSettingsScreen(id=accounts) 与 More 抽屉原生菜单行`, async () => {
    Platform.OS = platformOS;
    const { client, registrations } = recordingClient();
    const cleanup = contribute(client as any);
    assert.deepEqual(
      registrations.map((r) => r.api),
      ["addScreen", "addSidebarFooterItem", "addSettingsScreen", "addCommandCenterItem"],
      "移动端注册顺序：屏幕路由 → More 菜单行 → Settings 页 → 命令中心",
    );
    assert.equal(registrations.some((r) => r.api === "addSidebarHeaderItem"), false);

    const settings = registrations.find((r) => r.api === "addSettingsScreen")!.def;
    assert.equal(settings.id, "accounts", "硬约束③：设置页入口在 Settings");
    assert.equal(settings.title, "Antigravity 账号");
    assert.equal(settings.icon, "KeyRound");
    // 派单 82-A（L1 根治）：设置入口必须用自动高度的 AccountsSettingsScreen——
    // 宿主 PageLayout 内容容器自动高度，复用 ScrollView flex:1 的全屏组件会在
    // Yoga 下塌陷为 0px 白屏。旧断言 settings.Component === AccountsScreen 锁定
    // 的正是该缺陷设计，按派单契约与 cleanup-screen 同型契约修正（非削弱）。
    assert.equal(settings.Component, AccountsSettingsScreen, "Settings 入口用自动高度设置组件（宿主 PageLayout 负责滚动）");
    assert.notEqual(settings.Component, AccountsScreen, "Settings 入口不得复用全屏 ScrollView flex:1 组件（L1 塌陷）");

    const screen = registrations.find((r) => r.api === "addScreen")!.def;
    assert.equal(screen.id, "accounts");
    assert.equal(screen.Component, AccountsScreen);

    // More 抽屉菜单行：官方 SidebarRow 原生菜单行，点击直进账号面板。
    const menu = registrations.find((r) => r.api === "addSidebarFooterItem")!.def;
    assert.equal(menu.Component.name, "MobileAccountsMenuItem");
    const opened: any[] = [];
    const renderer = await renderStructure(h(menu.Component, footerProps({
      layout: { compact: true, platform: platformOS },
      openScreen: (input: any) => opened.push(input),
    })));
    const tree = renderer.toJSON() as JsonNode;
    assertHygiene(renderer);
    assert.equal(tree.type, "SidebarRow", "菜单行是宿主原生 SidebarRow");
    assert.equal(tree.props.label, "Antigravity 账号");
    assert.equal(renderer.root.findAll((n: any) => n.type === "Pressable").length, 0, "菜单行不自绘 Pressable");
    await act(async () => { tree.props.onPress(); });
    assert.deepEqual(opened, [{ screenId: "accounts" }]);
    await unmountStructure(renderer);

    // 命令中心在移动端打开 Settings 页。
    const command = registrations.find((r) => r.api === "addCommandCenterItem")!.def;
    const nav: any[] = [];
    command.onSelect({
      openScreen: (input: any) => nav.push(["screen", input]),
      openSettings: (id: string) => nav.push(["settings", id]),
    });
    assert.deepEqual(nav, [["settings", "accounts"]]);

    cleanup();
    Platform.OS = "web";
  });
}

// ---------------------------------------------------------------------------
// ② 移动端屏幕：顶部当前账号 5h + 全池周额度始终展示
// ---------------------------------------------------------------------------

test("移动端屏幕：活体态顶部 ActiveHeroCard(5h) + WeeklySummaryHeroCard(全池周) 同时展示", async () => {
  harness.rpcImpls[getSnapshot.name] = async () => liveSnapshot();
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  const result = assertHygiene(renderer);
  // N/A adopter：自定义 View 卡片，不使用宿主 SettingsCard / Settings* 行。
  assert.equal(result.stats.cards, 0);
  assert.equal(result.stats.rows, 0);

  const texts = textsOf(renderer.toJSON());
  assert.ok(texts.includes("当前生效账号"), "顶部当前账号卡片必须在场");
  assert.ok(texts.includes("全账号周剩余额度汇总"), "顶部全池周额度卡片必须在场");
  assert.ok(texts.includes("active@example.test"), "展示当前生效账号");
  assert.ok(texts.includes("36%"), "当前账号 5h 读数展示");
  assert.ok(textBlocksOf(renderer.toJSON()).includes("剩余 59%"), "全池周额度均值 (67+25+85)/3=59%");
  assert.ok(texts.includes("3/3 账号"), "全池统计覆盖全部账号");
  assert.ok(texts.includes("备用账号 (2)"), "备用账号列表区在场");

  // 顶部 5h 进度条语义可访问（读屏可达）。
  const fiveHourBar = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "Gemini 5h")[0];
  assert.ok(fiveHourBar, "5h 进度条带可访问标签");
  assert.equal(fiveHourBar.props["aria-valuenow"], 36);
  const weeklyBar = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "Gemini Models 全账号周剩余额度")[0];
  assert.ok(weeklyBar, "全池周进度条带可访问标签");
  assert.equal(weeklyBar.props["aria-valuenow"], 59);
  await unmountStructure(renderer);
});

test("移动端屏幕：订阅推送实时更新顶部 5h（真实渲染消费）", async () => {
  harness.rpcImpls[getSnapshot.name] = async () => liveSnapshot();
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  const next = liveSnapshot() as any;
  next.revision = 2;
  next.quotaMonitor.groups[0].windows[0].remaining = 12;
  await pushSnapshot(snapshotSchema.parse(next));
  assertHygiene(renderer);
  const fiveHourBar = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "Gemini 5h")[0];
  assert.equal(fiveHourBar.props["aria-valuenow"], 12, "推送后 5h 立即更新");
  assert.ok(textsOf(renderer.toJSON()).includes("12%"));
  assert.ok(textsOf(renderer.toJSON()).includes("当前生效账号"));
  assert.ok(textsOf(renderer.toJSON()).includes("全账号周剩余额度汇总"));
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// ④ 排序仅用周额度（展示层保护；选举顺序⑤见 election.test.ts）
// ---------------------------------------------------------------------------

test("移动端屏幕：「剩余优先」排序只读周额度——5h 更低但周额度更高的账号排前", async () => {
  harness.rpcImpls[getSnapshot.name] = async () => liveSnapshot();
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);

  const orderOf = () => {
    const texts = textsOf(renderer.toJSON());
    return ["备用低", "备用高"].sort((a, b) => texts.indexOf(a) - texts.indexOf(b));
  };
  // 默认序 = 保存顺序：备用低(a2) 在前。
  assert.deepEqual(orderOf(), ["备用低", "备用高"]);

  // 切到「剩余优先」：a3 周 85% > a2 周 25%，尽管 a3 的 5h(10%) 远低于 a2(90%)。
  // 若排序掺入 5h，顺序不会翻转——本断言即硬约束④的渲染层守卫。
  await act(async () => { pressableByText(renderer, "剩余优先").props.onPress(); });
  assertHygiene(renderer);
  assert.deepEqual(orderOf(), ["备用高", "备用低"], "周额度高者在前，5h 不参与排序");

  // 「最早重置」：三个账号周重置时间相同 → 按周额度次序兜底，顺序不变。
  await act(async () => { pressableByText(renderer, "最早重置").props.onPress(); });
  assertHygiene(renderer);
  assert.deepEqual(orderOf(), ["备用高", "备用低"]);
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 空态 / 缓存降级态 / 错误态
// ---------------------------------------------------------------------------

test("移动端屏幕：空池——空态文案与未检测到登录提示，无周汇总卡片", async () => {
  harness.rpcImpls[getSnapshot.name] = async () => emptySnapshot();
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  const texts = textsOf(renderer.toJSON());
  assert.ok(texts.includes("当前还没有保存的 Antigravity 账号，点击右上角「添加账号」开始授权。"));
  assert.ok(texts.includes("尚未检测到生效中的本机登录账号"));
  assert.equal(texts.includes("全账号周剩余额度汇总"), false, "空池无可汇总对象，不渲染周卡片");
  await unmountStructure(renderer);
});

test("移动端屏幕：缓存降级——刷新失败+断连后顶部 5h+全池周仍展示缓存额度（硬约束②）", async () => {
  // 首读成功建立缓存，随后 control 与 snapshot 读取全部失败。
  let fail = false;
  harness.rpcImpls[getSnapshot.name] = async () => {
    if (fail) throw new Error("模拟主机断连");
    return liveSnapshot();
  };
  harness.rpcImpls[control.name] = async () => { throw new Error("模拟刷新失败"); };
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  assert.ok(textsOf(renderer.toJSON()).includes("36%"));

  fail = true;
  await act(async () => { pressableByText(renderer, "刷新额度").props.onPress(); });
  assertHygiene(renderer);
  const texts = textsOf(renderer.toJSON());
  const blocks = textBlocksOf(renderer.toJSON());
  // 错误态：操作错误横幅 + 断连横幅 + 离线徽标。
  assert.ok(texts.includes("模拟刷新失败"), "操作错误展示安全中文原文");
  assert.ok(texts.includes("暂时无法同步主机，当前展示最近缓存。"), "断连时明示展示缓存");
  assert.ok(texts.includes("离线"));
  // 硬约束②：顶部当前账号 5h 与全池周额度绝不缺失，走缓存。
  assert.ok(texts.includes("当前生效账号"), "当前账号卡片仍在顶部");
  assert.ok(texts.includes("全账号周剩余额度汇总"), "全池周卡片仍在顶部");
  assert.ok(texts.includes("36%"), "5h 缓存读数保留");
  assert.ok(blocks.includes("剩余 59%"), "全池周缓存均值保留");
  assert.ok(texts.includes("离线缓存"), "周卡片明示离线缓存口径");
  assert.ok(blocks.some((t) => t.startsWith("缓存 · ")), "当前账号卡片标注缓存时间");
  const fiveHourBar = renderer.root.findAll((n: any) => n.props?.accessibilityLabel === "Gemini 5h")[0];
  assert.ok(fiveHourBar, "降级态 5h 进度条仍在场");
  assert.equal(fiveHourBar.props["aria-valuenow"], 36);
  await unmountStructure(renderer);
});

test("移动端屏幕：冷启动读取失败——无缓存时明示无法读取，不伪造数据", async () => {
  harness.rpcImpls[getSnapshot.name] = async () => { throw new Error("模拟主机不可达"); };
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  const texts = textsOf(renderer.toJSON());
  assert.ok(texts.includes("无法读取主机状态，请检查本机服务。"));
  // 无快照时头部徽标为「读取中」（离线徽标仅在已有缓存快照时展示）。
  assert.ok(texts.includes("读取中"));
  assert.equal(texts.includes("当前生效账号"), false, "无快照不渲染账号卡片");
  assert.equal(texts.includes("36%"), false, "绝不伪造额度数字");
  await unmountStructure(renderer);
});

test("移动端屏幕：recovery 错误态——危险横幅+重试恢复动作，全池周卡片不缺失", async () => {
  const snap = liveSnapshot() as any;
  snap.phase = "recovery";
  snap.message = "会话核验失败，请重试恢复。";
  harness.rpcImpls[getSnapshot.name] = async () => snapshotSchema.parse(snap);
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  const texts = textsOf(renderer.toJSON());
  assert.ok(texts.includes("需要恢复"), "recovery 相位横幅标题");
  assert.ok(texts.includes("会话核验失败，请重试恢复。"));
  assert.ok(texts.includes("重试恢复"), "提供重试恢复动作");
  assert.ok(texts.includes("全账号周剩余额度汇总"), "错误态全池周卡片不缺失");
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 订阅断线自愈接入后的硬约束保护（closed / error 态渲染不塌缩）
// ---------------------------------------------------------------------------

test("PC 底栏：订阅 closed（守护进程重启）仍单行原生风格、缓存额度不塌缩（硬约束①②）", async () => {
  harness.subscriptionState = { status: "closed", error: null };
  const { client, registrations } = recordingClient();
  contribute(client as any);
  const footer = registrations.find((r) => r.api === "addSidebarFooterItem")!;
  assert.equal(footer.def.Component.name, "AccountsItem");
  const renderer = await renderStructure(h(footer.def.Component, footerProps()));
  await pushSnapshot(staleSnapshot());
  const tree = renderer.toJSON() as JsonNode;
  assertHygiene(renderer);
  assert.equal(tree.type, "Pressable", "断线态整行仍是单个 Pressable");
  assert.equal(renderer.root.findAll((n: any) => n.type === "Pressable").length, 1);
  assert.equal(renderer.root.findAll((n: any) => n.type === "SidebarRow").length, 0, "PC 底栏绝不渲染 SidebarRow");
  assert.deepEqual(fillWidths(tree).sort(), ["36%", "59%"], "断线态缓存读数保留");
  await unmountStructure(renderer);
});

test("PC 底栏：订阅 error 态空池仍保留可发现标题、点击直进账号面板（硬约束①）", async () => {
  harness.subscriptionState = { status: "error", error: new Error("模拟订阅错误") };
  const { client, registrations } = recordingClient();
  contribute(client as any);
  const footer = registrations.find((r) => r.api === "addSidebarFooterItem")!;
  const opened: any[] = [];
  const renderer = await renderStructure(h(footer.def.Component, footerProps({
    openScreen: (input: any) => opened.push(input),
  })));
  await pushSnapshot(emptySnapshot());
  const tree = renderer.toJSON() as JsonNode;
  assertHygiene(renderer);
  assert.ok(textsOf(tree).includes("Antigravity 账号"));
  await act(async () => { tree.props.onPress(); });
  assert.deepEqual(opened, [{ screenId: "accounts" }]);
  await unmountStructure(renderer);
});

test("移动端屏幕：订阅 closed 态顶部 5h+全池周缓存额度不缺失（硬约束②）", async () => {
  harness.subscriptionState = { status: "closed", error: null };
  harness.rpcImpls[getSnapshot.name] = async () => liveSnapshot();
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  const texts = textsOf(renderer.toJSON());
  const blocks = textBlocksOf(renderer.toJSON());
  assert.ok(texts.includes("当前生效账号"), "断线态当前账号卡片仍在顶部");
  assert.ok(texts.includes("全账号周剩余额度汇总"), "断线态全池周卡片仍在顶部");
  assert.ok(texts.includes("36%"), "5h 缓存读数保留");
  assert.ok(blocks.includes("剩余 59%"), "全池周缓存均值保留");
  await unmountStructure(renderer);
});

test("移动端屏幕：订阅 error 态首读缓存仍渲染双英雄卡（硬约束②）", async () => {
  harness.subscriptionState = { status: "error", error: new Error("模拟订阅错误") };
  harness.rpcImpls[getSnapshot.name] = async () => staleSnapshot();
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  const texts = textsOf(renderer.toJSON());
  assert.ok(texts.includes("当前生效账号"));
  assert.ok(texts.includes("全账号周剩余额度汇总"));
  assert.ok(texts.includes("36%"));
  await unmountStructure(renderer);
});

// ---------------------------------------------------------------------------
// 派单 82-A（L1 根治）：设置入口与全屏路由的容器契约
// 宿主设置详情 PageLayout 的 contentContainer 仅 paddingBottom（无 flexGrow）、
// 内容 View 自动高度 → 设置入口必须是自动高度普通 View，绝不嵌套 ScrollView
// flex:1（Yoga 塌陷 0px 白屏）；桌面全屏路由保留自身 ScrollView（有界容器）。
// 与 archived-session-cleanup/client/cleanup-screen.tsx 的舰队契约同型。
// ---------------------------------------------------------------------------

test("移动端设置入口：自动高度 View 渲染双英雄卡，绝不嵌套 ScrollView（L1 契约）", async () => {
  harness.rpcImpls[getSnapshot.name] = async () => liveSnapshot();
  const renderer = await renderStructure(h(AccountsSettingsScreen, screenProps()));
  assertHygiene(renderer);
  assert.equal(
    renderer.root.findAllByType("ScrollView" as any).length, 0,
    "设置入口不得嵌套 ScrollView：宿主 PageLayout 负责滚动（L1）",
  );
  const texts = textsOf(renderer.toJSON());
  assert.ok(texts.includes("当前生效账号"), "设置入口保留当前账号英雄卡");
  assert.ok(texts.includes("全账号周剩余额度汇总"), "设置入口保留全池周英雄卡");
  assert.ok(texts.includes("备用账号 (2)"), "设置入口保留完整账号管理内容");
  await unmountStructure(renderer);
});

test("桌面全屏路由：AccountsScreen 保留自身 ScrollView（有界路由容器内自行滚动）", async () => {
  harness.rpcImpls[getSnapshot.name] = async () => liveSnapshot();
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  const scrolls = renderer.root.findAllByType("ScrollView" as any);
  assert.equal(scrolls.length, 1, "全屏路由恰好一个自身 ScrollView");
  const rootStyle = flattenStyle(scrolls[0].props.style);
  assert.equal(rootStyle.flex, 1, "全屏路由 ScrollView 保持 flex:1（有界容器）");
  await unmountStructure(renderer);
});

test("R198 v5：账号页提供冷缓存空闲归位清晰开关，文案区分开关两态并真实派发 set-cold-idle-reclaim", async () => {
  const enabled = snapshotSchema.parse({
    ...liveSnapshot(),
    revision: 5,
    coldIdleReclaimEnabled: true,
    quotaAutomation: { enabled: true, status: "watching", checkedAt: new Date().toISOString() },
  });
  const controlCalls: any[] = [];
  harness.rpcImpls[getSnapshot.name] = async () => enabled;
  harness.rpcImpls[control.name] = async (input: any) => {
    controlCalls.push(input);
    return { snapshot: snapshotSchema.parse({ ...enabled, revision: 6, coldIdleReclaimEnabled: false }) };
  };
  const renderer = await renderStructure(h(AccountsScreen, screenProps()));
  assertHygiene(renderer);
  const enabledTexts = textsOf(renderer.toJSON());
  assert.ok(enabledTexts.includes("冷缓存空闲归位"), "冷缓存空闲归位开关标题像素可见");
  assert.ok(enabledTexts.some((t) => t.includes("满 60 分钟") && t.includes("未开封新号不抢占")), "开启态说明清晰可读");
  const titleNode = renderer.root.findAll((n: any) => n.type === "Text" && n.props.children === "冷缓存空闲归位")[0];
  let coldRow = titleNode.parent;
  while (coldRow && coldRow.findAll((n: any) => n.type === "Pressable").length === 0) coldRow = coldRow.parent;
  const coldToggle = coldRow?.findAll((n: any) => n.type === "Pressable" && typeof n.props.onPress === "function")[0];
  assert.ok(coldToggle, "冷缓存空闲归位行内含可点击开关");
  await act(async () => {
    coldToggle.props.onPress();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.equal(controlCalls.length, 1);
  assert.equal(controlCalls[0].action, "set-cold-idle-reclaim");
  assert.equal(controlCalls[0].enabled, false);
  await pushSnapshot(snapshotSchema.parse({ ...enabled, revision: 7, coldIdleReclaimEnabled: false }));
  assert.ok(textsOf(renderer.toJSON()).some((t) => t.includes("避免热缓存被白白冷却")));
  assert.ok(textsOf(renderer.toJSON()).includes("已关闭"), "关闭态文案与按钮状态可见");
  await unmountStructure(renderer);
});
