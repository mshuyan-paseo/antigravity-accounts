// 0.21.3 sidebar redesign + plan A1 + v0.5.1 native 1:1 alignment: on PC (platform "web") the
// accounts entry lives in the sidebar FOOTER as one flat pressable native-`sidebar-usage` line
// (ProviderIcon + two quiet neutral meters + tight percent labels), not the old SidebarRow +
// KeyRound capsule. v0.7.2 keeps that desktop experience byte-for-byte while mobile hosts
// ("ios"/"android") register BOTH a native More-drawer menu row (addSidebarFooterItem rendering
// the official SidebarRow — the host draws it like the built-in "Archived"/"Plans" rows, with no
// quota meters) AND the settings screen. The real index.client.tsx is transpiled with the
// declared `typescript` devDependency and run against a recording client stub, so this asserts
// the actual contribute(client) wiring, the reverse-order cleanup, the rendered row behavior,
// and the zero-dependency quiet-color math. The quota derivation is the REAL
// shared/quota-summary module (loaded via Node type stripping), not a stub.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entryFile = path.join(repoRoot, "index.client.tsx");
const quotaSummaryModule = await import("../shared/quota-summary.ts");

const theme = {
  colors: {
    surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
    foreground: "#eeeeee", foregroundMuted: "#999999", accent: "#00aaff", accentForeground: "#ffffff",
    statusSuccess: "#00cc00", statusWarning: "#cccc00", statusDanger: "#cc0000",
  },
};

// Native quiet meters: surface2 blended toward foregroundMuted (dark 22%/40%, light 14%/28%).
const darkTrack = "#3c3c3c";
const darkFill = "#525252";
const lightTrack = "#e1e1e1";
const lightFill = "#cdcdcd";

const scaledTheme = { ...theme, fontSize: { sm: 13 } };

// Light theme intentionally uses rgb()/rgba() notation to exercise the parser as well.
const lightTheme = {
  colors: {
    surface0: "rgb(255, 255, 255)", surface1: "rgb(250, 250, 250)", surface2: "rgba(245, 245, 245, 1)",
    border: "#e0e0e0", foreground: "#111111", foregroundMuted: "#666666",
    accent: "#0066dd", accentForeground: "#ffffff",
    statusSuccess: "#008800", statusWarning: "#999900", statusDanger: "#aa0000",
  },
  fontSize: { sm: 13 },
};

function liveSnapshot() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const checkedAt = iso(now - 60_000);
  return {
    epoch: "e", revision: 1,
    activeEmail: "active@example.test", targetEmail: null,
    phase: "idle", message: "",
    accounts: [{
      id: "a1", email: "active@example.test", subscriptionTier: "PRO",
      quota: {
        fetchedAt: checkedAt,
        windows: [
          { label: "Gemini Models · 5h", remaining: 36, resetAt: iso(now + 3_600_000) },
          { label: "Gemini Models · weekly", remaining: 67, resetAt: iso(now + 86_400_000) },
        ],
      },
    }],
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
  };
}

function emptySnapshot() {
  return {
    epoch: "e", revision: 1, activeEmail: null, targetEmail: null,
    phase: "idle", message: "", accounts: [], sessions: [], operationId: null,
    ready: true, runtimeManaged: true,
  };
}

function staleSnapshot() {
  const snapshot = liveSnapshot();
  const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
  snapshot.accounts[0].quota.fetchedAt = old;
  delete snapshot.quotaMonitor;
  return snapshot;
}

/** The account exists and is logged in, but no quota has ever been observed for it. */
function noReadingSnapshot() {
  const snapshot = liveSnapshot();
  delete snapshot.accounts[0].quota;
  delete snapshot.quotaMonitor;
  return snapshot;
}

function loadEntry({ snapshot = null, platformOS = "web" } = {}) {
  const source = readFileSync(entryFile, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: entryFile,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });

  const AccountsScreen = function AccountsScreenStub() {};
  const AccountsSettingsScreen = function AccountsSettingsScreenStub() {};
  // Minimal hook runtime: useState cells persist across the two render passes below, so the
  // subscription priming pass writes the snapshot and the second pass reads it (like a re-render).
  const hookState = [];
  let hookIndex = 0;
  const reactStub = {
    useState(initial) {
      const index = hookIndex++;
      if (!(index in hookState)) hookState[index] = typeof initial === "function" ? initial() : initial;
      const setState = (value) => {
        hookState[index] = typeof value === "function" ? value(hookState[index]) : value;
      };
      return [hookState[index], setState];
    },
    // use-status-subscription 自愈 hook 所需的其余 hook 表面。本套件只保护侧栏行的 UI 契约
    // （订阅状态恒 live），重连时序由 tests/client-status-subscription.test.mjs 确定性覆盖，
    // 因此 effect 在此记录但不执行，ref/memo/callback 提供真实持久语义。
    useRef(initial) {
      const index = hookIndex++;
      if (!(index in hookState)) hookState[index] = { current: initial };
      return hookState[index];
    },
    useMemo(factory) {
      hookIndex++;
      return factory();
    },
    useCallback(fn) {
      hookIndex++;
      return fn;
    },
    useEffect() {
      hookIndex++;
    },
  };
  const jsx = (type, props) => ({ type, props: props ?? {} });
  const externals = new Map([
    ["react", reactStub],
    ["react/jsx-runtime", { jsx, jsxs: jsx, Fragment: Symbol.for("react.fragment") }],
    ["react-native", {
      Platform: { OS: platformOS },
      Pressable: "Pressable", View: "View", Text: "Text",
      StyleSheet: { create: (styles) => styles },
      AppState: { addEventListener: () => ({ remove() {} }) },
    }],
    ["@getpaseo/plugin/client", {
      useSubscription: (_contract, _input, setSnapshot) => { setSnapshot(snapshot); return { status: "live" }; },
      useHosts: () => [],
    }],
    ["@getpaseo/plugin/client/ui", { ProviderIcon: "ProviderIcon", SidebarRow: "SidebarRow" }],
    ["./client/accounts-screen", { AccountsScreen, AccountsSettingsScreen }],
    ["./shared/quota-summary", quotaSummaryModule],
    ["./shared/contracts", { statusUpdates: {} }],
  ]);

  const module = { exports: {} };
  const localRequire = (specifier) => {
    if (!externals.has(specifier)) throw new Error(`unexpected import in index.client.tsx: ${specifier}`);
    return externals.get(specifier);
  };
  // 加载真实的 use-status-subscription hook（同一套替身表面），保证 contribute 接线被真实执行。
  const hookFile = path.join(repoRoot, "client", "use-status-subscription.ts");
  const { outputText: hookOutput } = ts.transpileModule(readFileSync(hookFile, "utf8"), {
    fileName: hookFile,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const hookModule = { exports: {} };
  new Function("require", "module", "exports", hookOutput)(localRequire, hookModule, hookModule.exports);
  externals.set("./client/use-status-subscription", hookModule.exports);
  new Function("require", "module", "exports", outputText)(localRequire, module, module.exports);
  const render = (Component, props) => {
    // 真实宿主的 PluginSidebarItemProps 恒带 host（PluginHostProps）；夹具缺省时补上，
    // 供 use-status-subscription 自愈 hook 识别当前 host。
    const merged = { host: { id: "host-1", label: "测试主机" }, ...props };
    hookIndex = 0;
    Component(merged); // prime the subscription (writes the hook cell)
    hookIndex = 0;
    return Component(merged); // read the subscribed snapshot
  };
  return { contribute: module.exports.default, source, AccountsScreen, AccountsSettingsScreen, render };
}

/** Load the footer component and expose a one-call render helper for a given snapshot. */
function loadFooter(snapshot) {
  const loaded = loadEntry({ snapshot });
  let footerComponent;
  loaded.contribute({
    addScreen: () => () => {},
    addSidebarFooterItem: (contribution) => { footerComponent = contribution.Component; return () => {}; },
    addCommandCenterItem: () => () => {},
  });
  return {
    ...loaded,
    renderFooter: (props) => loaded.render(footerComponent, props),
  };
}

function flattenStyle(style) {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flattenStyle));
  return style;
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  // Render hook-free function components so their host elements are inspected too.
  if (typeof node.type === "function") {
    walk(node.type(node.props ?? {}), visit);
    return;
  }
  visit(node);
  const children = node.props?.children;
  const list = children == null ? [] : Array.isArray(children) ? children : [children];
  for (const child of list.flat(Infinity)) walk(child, visit);
}

function findAll(tree, type) {
  const out = [];
  walk(tree, (node) => { if (node.type === type) out.push(node); });
  return out;
}

function directChildren(node) {
  const children = node.props?.children;
  const list = children == null ? [] : Array.isArray(children) ? children : [children];
  return list.filter((child) => child != null && child !== false);
}

function textContent(node) {
  const children = node.props?.children;
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.filter((c) => typeof c === "string").join("");
  return "";
}

function fillStyles(tree) {
  const out = [];
  walk(tree, (node) => {
    if (node.type !== "View") return;
    const style = flattenStyle(node.props?.style);
    if (typeof style.width === "string" && style.width.endsWith("%")) out.push(style);
  });
  return out;
}

/** Track backgrounds (height 6) and fill backgrounds (percent width) of the rendered meters. */
function meterColors(tree) {
  const tracks = [];
  walk(tree, (node) => {
    if (node.type !== "View") return;
    const style = flattenStyle(node.props?.style);
    if (style.height === 6) tracks.push(style.backgroundColor);
  });
  return { tracks, fills: fillStyles(tree).map((style) => style.backgroundColor) };
}

function assertNeutralHex(color) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  assert.ok(match, `expected a 6-digit hex color, got ${color}`);
  assert.equal(match[1], match[2], `${color} must be neutral gray (R=G)`);
  assert.equal(match[2], match[3], `${color} must be neutral gray (G=B)`);
}

test("contribute registers the accounts entry in the sidebar footer and cleans up in reverse order", () => {
  const { contribute, source, AccountsScreen } = loadEntry();
  assert.equal(typeof contribute, "function");

  const events = [];
  const client = {
    addScreen(contribution) {
      events.push(["addScreen", contribution]);
      return () => events.push(["removeScreen"]);
    },
    addSidebarHeaderItem(contribution) {
      events.push(["addSidebarHeaderItem", contribution]);
      return () => events.push(["removeHeader"]);
    },
    addSidebarFooterItem(contribution) {
      events.push(["addSidebarFooterItem", contribution]);
      return () => events.push(["removeFooter"]);
    },
    addCommandCenterItem(contribution) {
      events.push(["addCommandCenterItem", contribution]);
      return () => events.push(["removeCommand"]);
    },
  };

  const cleanup = contribute(client);

  assert.deepEqual(
    events.map(([name]) => name),
    ["addScreen", "addSidebarFooterItem", "addCommandCenterItem"],
    "the sidebar entry must use the footer API; the header API must not be called",
  );
  const footer = events[1][1];
  assert.equal(footer.id, "accounts");
  assert.equal(footer.title, "Antigravity 账号");
  assert.equal(typeof footer.Component, "function");
  assert.notEqual(footer.Component, AccountsScreen, "the footer row is AccountsItem, not the screen");
  assert.equal(footer.Component.name, "AccountsItem");
  assert.match(source, /client\.addSidebarFooterItem\(/);
  assert.doesNotMatch(source, /addSidebarHeaderItem/);

  const command = events[2][1];
  const opened = [];
  command.onSelect({
    openScreen: (input) => opened.push(["screen", input]),
    openSettings: (id) => opened.push(["settings", id]),
  });
  assert.deepEqual(opened, [["screen", { screenId: "accounts" }]], "desktop Command Center opens the screen route");

  assert.equal(typeof cleanup, "function");
  cleanup();
  assert.deepEqual(
    events.slice(3).map(([name]) => name),
    ["removeCommand", "removeFooter", "removeScreen"],
    "cleanup unregisters command, sidebar item, then screen",
  );
});

test("the old SidebarRow + KeyRound capsule is gone from the PC footer row", () => {
  const { source, renderFooter } = loadFooter(liveSnapshot());
  // PC footer row `AccountsItem` does not render `SidebarRow`; the mobile `...` More-menu
  // entry `MobileAccountsMenuItem` is the only component using the native `SidebarRow`.
  // Assert on the rendered desktop tree instead of the whole file source, which now legally
  // contains the mobile menu component.
  const tree = renderFooter({ currentScreen: null, openScreen: () => {}, theme });
  assert.equal(findAll(tree, "SidebarRow").length, 0, "the PC footer row no longer renders SidebarRow");
  walk(tree, (node) => {
    assert.notEqual(textContent(node), "KeyRound", "no KeyRound capsule text in the row");
  });
  // The command center entry keeps its own KeyRound icon registration.
  assert.match(source, /icon: "KeyRound"/);
});

test("the footer row is one pressable line that opens the accounts screen", () => {
  const { renderFooter } = loadFooter(liveSnapshot());
  const opened = [];
  const tree = renderFooter({
    currentScreen: null,
    openScreen: (input) => opened.push(input),
    theme,
  });

  assert.equal(tree.type, "Pressable", "the whole row is a single Pressable");
  assert.equal(tree.props.accessibilityRole, "button");
  assert.match(tree.props.accessibilityLabel, /Antigravity 账号/);
  assert.match(tree.props.accessibilityLabel, /5h/);
  assert.match(tree.props.accessibilityLabel, /wk/);
  assert.match(tree.props.accessibilityLabel, /36%/);
  assert.match(tree.props.accessibilityLabel, /67%/);

  const rowStyle = flattenStyle(tree.props.style({ pressed: false, hovered: false }));
  assert.equal(rowStyle.width, "100%");
  assert.equal(rowStyle.flexDirection, "row");
  assert.equal(rowStyle.alignItems, "center");
  assert.equal(rowStyle.overflow, "hidden");
  assert.equal(rowStyle.minHeight, 28);
  assert.equal(rowStyle.paddingVertical, 4);
  assert.equal(rowStyle.paddingHorizontal, 8);
  assert.equal(rowStyle.borderRadius, 8);
  assert.equal(rowStyle.backgroundColor, undefined, "no hover/press/selection highlight at rest");
  for (const state of [{ pressed: true, hovered: false }, { pressed: false, hovered: true }]) {
    const highlighted = flattenStyle(tree.props.style(state));
    assert.equal(highlighted.backgroundColor, theme.colors.surface2, JSON.stringify(state));
  }
  const selectedTree = renderFooter({
    currentScreen: { screenId: "accounts" },
    openScreen: () => {},
    theme,
  });
  assert.equal(flattenStyle(selectedTree.props.style({ pressed: false, hovered: false })).backgroundColor, theme.colors.surface2);

  tree.props.onPress();
  assert.deepEqual(opened, [{ screenId: "accounts" }], "clicking the row opens the accounts screen");

  const icons = findAll(tree, "ProviderIcon");
  assert.equal(icons.length, 1);
  assert.equal(icons[0].props.provider, "antigravity");
  assert.equal(icons[0].props.size, 14);
  assert.equal(icons[0].props.color, theme.colors.foregroundMuted, "icon must use the muted foreground, never the default black");
});

test("the row is a flat line: icon, two quiet meter slots, and two tight percent labels", () => {
  const { renderFooter } = loadFooter(liveSnapshot());
  const tree = renderFooter({ currentScreen: null, openScreen: () => {}, theme });

  const rowChildren = directChildren(tree);
  assert.equal(rowChildren.length, 1, "the Pressable holds exactly one line container");
  const line = rowChildren[0];
  assert.equal(line.type, "View");

  const lineStyle = flattenStyle(line.props.style);
  assert.equal(lineStyle.flex, 1);
  assert.equal(lineStyle.minWidth, 0);
  assert.equal(lineStyle.minHeight, 16);
  assert.equal(lineStyle.flexDirection, "row");
  assert.equal(lineStyle.alignItems, "center");
  assert.equal(lineStyle.overflow, "hidden");

  const children = directChildren(line);
  assert.deepEqual(
    children.map((child) => child.type),
    ["ProviderIcon", "View", "Text", "View", "Text"],
    "the line is flat: icon, 5h meter, 5h text, wk meter, wk text",
  );

  const fiveSlot = flattenStyle(children[1].props.style);
  const weeklySlot = flattenStyle(children[3].props.style);
  for (const slot of [fiveSlot, weeklySlot]) {
    assert.equal(slot.flexGrow, 1);
    assert.equal(slot.flexShrink, 1);
    assert.equal(slot.flexBasis, 0);
    assert.equal(slot.minWidth, 16);
  }
  assert.equal(fiveSlot.marginLeft, 6);
  assert.equal(fiveSlot.marginRight, 4);
  assert.equal(weeklySlot.marginLeft, 8);
  assert.equal(weeklySlot.marginRight, 4);

  const fiveTrack = directChildren(children[1]);
  const weeklyTrack = directChildren(children[3]);
  assert.equal(fiveTrack.length, 1);
  assert.equal(weeklyTrack.length, 1);
  assert.equal(fiveTrack[0].type, "View");
  assert.equal(weeklyTrack[0].type, "View");
  for (const track of [fiveTrack[0], weeklyTrack[0]]) {
    const trackStyle = flattenStyle(track.props.style);
    assert.equal(trackStyle.height, 6);
    assert.equal(trackStyle.borderRadius, 3);
    assert.equal(trackStyle.overflow, "hidden");
    assert.equal(trackStyle.backgroundColor, darkTrack);
    assert.equal(trackStyle.borderWidth, undefined, "quiet native meters have no outer border");
    assert.equal(trackStyle.borderColor, undefined);
  }

  const fills = fillStyles(tree);
  assert.deepEqual(fills.map((style) => style.width).sort(), ["36%", "67%"]);
  assert.equal(fills.length, 2);
  for (const fill of fills) {
    assert.equal(fill.height, "100%");
    assert.equal(fill.borderRadius, 999);
    assert.equal(fill.backgroundColor, darkFill, "all quota states share the quiet neutral fill");
  }
});

test("numbers follow theme.fontSize.sm with normal weight and a nested suffix", () => {
  const { renderFooter, source } = loadFooter(liveSnapshot());
  const tree = renderFooter({ currentScreen: null, openScreen: () => {}, theme });

  const texts = findAll(tree, "Text");
  const percentTexts = texts.filter((node) => /^\d+%$/.test(textContent(node)));
  assert.deepEqual(percentTexts.map(textContent).sort(), ["36%", "67%"]);
  assert.equal(texts.filter((node) => /^\d+%$/.test(textContent(node))).length, 2, "one numeric Text per window");

  for (const [index, percentNode] of percentTexts.entries()) {
    const style = flattenStyle(percentNode.props.style);
    assert.equal(style.color, theme.colors.foreground);
    assert.equal(style.fontSize, 12, "missing theme.fontSize falls back to 12");
    assert.equal(style.lineHeight, 16);
    assert.equal(style.flexShrink, 0);
    assert.deepEqual(style.fontVariant, ["tabular-nums"]);
    assert.equal(style.fontWeight, undefined, "native sidebar-usage uses the normal weight");

    const nested = percentNode.props.children;
    assert.ok(Array.isArray(nested), "the percent and suffix live in one Text");
    assert.equal(nested.length, 2);
    assert.equal(nested[0], index === 0 ? "36%" : "67%");
    assert.equal(nested[1].type, "Text");
    assert.equal(nested[1].props.children, index === 0 ? " 5h" : " wk");
    assert.equal(flattenStyle(nested[1].props.style).color, theme.colors.foregroundMuted);
  }

  const scaled = renderFooter({ currentScreen: null, openScreen: () => {}, theme: scaledTheme });
  const scaledPercent = findAll(scaled, "Text").find((node) => textContent(node) === "36%");
  assert.ok(scaledPercent);
  const scaledStyle = flattenStyle(scaledPercent.props.style);
  assert.equal(scaledStyle.fontSize, 13);
  assert.equal(scaledStyle.lineHeight, 17);
  assert.equal(scaledStyle.fontWeight, undefined);
  assert.deepEqual(scaledStyle.fontVariant, ["tabular-nums"]);

  assert.doesNotMatch(source, /fontWeight/, "no hard-coded weight in the footer row");
});

test("quiet meter colors derive from public theme colors in dark and light themes", () => {
  const dark = loadFooter(liveSnapshot()).renderFooter({ currentScreen: null, openScreen: () => {}, theme });
  const darkColors = meterColors(dark);
  assert.deepEqual(darkColors.tracks, [darkTrack, darkTrack]);
  assert.deepEqual(darkColors.fills, [darkFill, darkFill]);
  assertNeutralHex(darkTrack);
  assertNeutralHex(darkFill);

  const light = loadFooter(liveSnapshot()).renderFooter({ currentScreen: null, openScreen: () => {}, theme: lightTheme });
  const lightColors = meterColors(light);
  assert.deepEqual(lightColors.tracks, [lightTrack, lightTrack]);
  assert.deepEqual(lightColors.fills, [lightFill, lightFill]);
  assertNeutralHex(lightTrack);
  assertNeutralHex(lightFill);

  // Alternate public notations (#rgb, #rrggbbaa, rgb()) produce the same neutral results.
  const shortHex = loadFooter(liveSnapshot()).renderFooter({
    currentScreen: null, openScreen: () => {},
    theme: { colors: { ...theme.colors, surface0: "#000", surface2: "#222", foregroundMuted: "#999" } },
  });
  assert.deepEqual(meterColors(shortHex), { tracks: [darkTrack, darkTrack], fills: [darkFill, darkFill] });

  const alphaHex = loadFooter(liveSnapshot()).renderFooter({
    currentScreen: null, openScreen: () => {},
    theme: { colors: { ...theme.colors, surface0: "#000000ff", surface2: "#222222ff", foregroundMuted: "#999999ff" } },
  });
  assert.deepEqual(meterColors(alphaHex), { tracks: [darkTrack, darkTrack], fills: [darkFill, darkFill] });

  const rgb = loadFooter(liveSnapshot()).renderFooter({
    currentScreen: null, openScreen: () => {},
    theme: { colors: { ...theme.colors, surface0: "rgb(0, 0, 0)", surface2: "rgb(34 34 34)", foregroundMuted: "rgb(153, 153, 153)" } },
  });
  assert.deepEqual(meterColors(rgb), { tracks: [darkTrack, darkTrack], fills: [darkFill, darkFill] });

  // Parsing failures fall back to the declared public colors instead of throwing.
  const unparsable = loadFooter(liveSnapshot()).renderFooter({
    currentScreen: null, openScreen: () => {},
    theme: { colors: { ...theme.colors, surface2: "hsl(0 0% 13%)" } },
  });
  assert.deepEqual(meterColors(unparsable), {
    tracks: ["hsl(0 0% 13%)", "hsl(0 0% 13%)"],
    fills: [theme.colors.foregroundMuted, theme.colors.foregroundMuted],
  });

  const { source } = loadEntry();
  assert.doesNotMatch(source, /statusSuccess|statusWarning|statusDanger/, "no colored quota bar is rendered");
  assert.doesNotMatch(source, /surface3|surface4|surfaceSidebarHover|surfaceSidebarSelected|borderRadius\.lg/, "public theme keys only");
});

test("with no configured accounts and no reading the row falls back to a compact text entry", () => {
  const { renderFooter } = loadFooter(emptySnapshot());
  const opened = [];
  const tree = renderFooter({
    currentScreen: null,
    openScreen: (input) => opened.push(input),
    theme,
  });
  assert.equal(tree.type, "Pressable");
  assert.match(tree.props.accessibilityLabel, /Antigravity 账号/);

  const line = directChildren(tree)[0];
  const children = directChildren(line);
  assert.deepEqual(children.map((child) => child.type), ["ProviderIcon", "Text"]);
  const label = children[1];
  assert.equal(textContent(label), "Antigravity 账号");
  const labelStyle = flattenStyle(label.props.style);
  assert.equal(labelStyle.marginLeft, 8);
  assert.equal(labelStyle.color, theme.colors.foregroundMuted);
  assert.equal(labelStyle.fontSize, 12);
  assert.equal(labelStyle.lineHeight, 16);
  assert.equal(labelStyle.fontWeight, undefined);

  assert.equal(fillStyles(tree).length, 0, "no progress bars without accounts or readings");
  assert.equal(findAll(tree, "ProviderIcon").length, 1);
  assert.equal(findAll(tree, "ProviderIcon")[0].props.color, theme.colors.foregroundMuted);
  tree.props.onPress();
  assert.deepEqual(opened, [{ screenId: "accounts" }]);
});

test("cached readings keep their progress bars and numbers even two hours after the last refresh", () => {
  const { renderFooter } = loadFooter(staleSnapshot());
  const tree = renderFooter({ currentScreen: null, openScreen: () => {}, theme });
  const fills = fillStyles(tree);
  assert.equal(fills.length, 2);
  assert.deepEqual(fills.map((fill) => fill.width), ["36%", "67%"]);
  for (const fill of fills) {
    assert.equal(fill.backgroundColor, darkFill, "cached readings keep the same quiet fill");
  }
  const texts = findAll(tree, "Text").map(textContent);
  assert.equal(texts.filter((text) => text === "36%").length, 1);
  assert.equal(texts.filter((text) => text === "67%").length, 1);
  assert.equal(texts.filter((text) => text === "--").length, 0);
  assert.match(tree.props.accessibilityLabel, /5h 剩余 36%/);
  assert.match(tree.props.accessibilityLabel, /wk 剩余 67%/);
});

test("an account with no quota history at all renders zero-width bars with -- placeholders", () => {
  const { renderFooter } = loadFooter(noReadingSnapshot());
  const tree = renderFooter({ currentScreen: null, openScreen: () => {}, theme });
  const fills = fillStyles(tree);
  assert.equal(fills.length, 2);
  for (const fill of fills) {
    assert.equal(fill.width, "0%");
    assert.equal(fill.backgroundColor, darkFill);
  }
  const texts = findAll(tree, "Text").map(textContent);
  assert.equal(texts.filter((text) => text === "--").length, 2);
  assert.match(tree.props.accessibilityLabel, /5h 剩余 --/);
  assert.match(tree.props.accessibilityLabel, /wk 剩余 --/);
});

test("low and exhausted readings keep the quiet neutral fill instead of warning/danger colors", () => {
  const snapshot = liveSnapshot();
  snapshot.quotaMonitor.groups[0].windows[0].remaining = 15;   // 5h low
  snapshot.quotaMonitor.groups[0].windows[1].remaining = 3;    // weekly exhausted (<=5)
  snapshot.accounts[0].quota.windows[0].remaining = 15;
  snapshot.accounts[0].quota.windows[1].remaining = 3;
  const { renderFooter } = loadFooter(snapshot);
  const tree = renderFooter({ currentScreen: null, openScreen: () => {}, theme });
  const fills = fillStyles(tree);
  assert.deepEqual(fills.map((style) => style.width).sort(), ["15%", "3%"]);
  for (const fill of fills) {
    assert.equal(fill.backgroundColor, darkFill);
    assert.notEqual(fill.backgroundColor, theme.colors.statusWarning);
    assert.notEqual(fill.backgroundColor, theme.colors.statusDanger);
    assert.notEqual(fill.backgroundColor, theme.colors.statusSuccess);
  }
});

for (const platformOS of ["ios", "android"]) {
  test(`mobile (${platformOS}) registers a native More-menu row plus the settings screen`, () => {
    const { contribute, AccountsScreen, AccountsSettingsScreen, render } = loadEntry({ platformOS });
    assert.equal(typeof contribute, "function");

    const events = [];
    const client = {
      addScreen(contribution) {
        events.push(["addScreen", contribution]);
        return () => events.push(["removeScreen"]);
      },
      addSettingsScreen(contribution) {
        events.push(["addSettingsScreen", contribution]);
        return () => events.push(["removeSettings"]);
      },
      addCommandCenterItem(contribution) {
        events.push(["addCommandCenterItem", contribution]);
        return () => events.push(["removeCommand"]);
      },
      addSidebarHeaderItem() {
        events.push(["addSidebarHeaderItem"]);
        return () => events.push(["removeHeader"]);
      },
      addSidebarFooterItem(contribution) {
        events.push(["addSidebarFooterItem", contribution]);
        return () => events.push(["removeFooter"]);
      },
    };

    const cleanup = contribute(client);

    assert.deepEqual(
      events.map(([name]) => name),
      ["addScreen", "addSidebarFooterItem", "addSettingsScreen", "addCommandCenterItem"],
      "mobile registers the screen route, the More-menu footer row, the settings screen, then the command center item",
    );
    assert.equal(events.some(([name]) => name === "addSidebarHeaderItem"), false,
      "the sidebar header API must not be called");

    const screen = events[0][1];
    assert.equal(screen.id, "accounts");
    assert.equal(screen.title, "Antigravity 账号");
    assert.equal(screen.Component, AccountsScreen);

    const footer = events[1][1];
    assert.equal(footer.id, "accounts");
    assert.equal(footer.title, "Antigravity 账号");
    assert.equal(typeof footer.Component, "function");
    assert.equal(footer.Component.name, "MobileAccountsMenuItem");
    assert.notEqual(footer.Component, AccountsScreen, "the More-menu row is the dedicated menu component, not the screen");

    const settings = events[2][1];
    assert.equal(settings.id, "accounts");
    assert.equal(settings.title, "Antigravity 账号");
    assert.equal(settings.icon, "KeyRound");
    // Dispatch 82-A (L1): the settings entry must use the auto-height settings
    // component — reusing the full-screen ScrollView flex:1 screen collapses to
    // 0px inside the host PageLayout's auto-height content (Yoga white screen).
    assert.equal(settings.Component, AccountsSettingsScreen);
    assert.notEqual(settings.Component, AccountsScreen, "settings entry must not reuse the full-screen ScrollView flex:1 screen");

    const opened = [];
    events[3][1].onSelect({
      openScreen: (input) => opened.push(["screen", input]),
      openSettings: (id) => opened.push(["settings", id]),
    });
    assert.deepEqual(opened, [["settings", "accounts"]], "mobile Command Center opens the settings screen only");

    // The More-menu row renders the official SidebarRow as a plain direct entry:
    // no quota progress bars, no extra subscription, active follows currentScreen.
    const menuOpened = [];
    const menuProps = {
      currentScreen: null,
      openScreen: (input) => menuOpened.push(input),
      theme,
    };
    const tree = render(footer.Component, menuProps);
    assert.equal(tree.type, "SidebarRow", "the menu row is the native SidebarRow");
    assert.equal(tree.props.label, "Antigravity 账号");
    assert.equal(tree.props.active, false, "inactive when another screen is open");
    assert.equal(findAll(tree, "View").length, 0, "the menu row draws no progress-bar View");
    assert.equal(findAll(tree, "Pressable").length, 0, "the host SidebarRow owns the pressable");
    tree.props.onPress();
    assert.deepEqual(menuOpened, [{ screenId: "accounts" }], "pressing the row opens the accounts screen");

    const activeTree = render(footer.Component, { ...menuProps, currentScreen: { screenId: "accounts" } });
    assert.equal(activeTree.props.active, true, "active follows currentScreen");
    const otherTree = render(footer.Component, { ...menuProps, currentScreen: { screenId: "other" } });
    assert.equal(otherTree.props.active, false);

    // The stable icon component renders the host antigravity provider icon with the
    // size/color the drawing surface passes in.
    assert.equal(typeof tree.props.icon, "function");
    assert.equal(tree.props.icon.name, "AntigravityMenuIcon");
    const iconTree = tree.props.icon({ size: 16, color: "#123456" });
    assert.equal(iconTree.type, "ProviderIcon");
    assert.equal(iconTree.props.provider, "antigravity");
    assert.equal(iconTree.props.size, 16);
    assert.equal(iconTree.props.color, "#123456");

    cleanup();
    assert.deepEqual(
      events.slice(4).map(([name]) => name),
      ["removeCommand", "removeSettings", "removeFooter", "removeScreen"],
      "cleanup unregisters command, settings screen, footer menu row, then screen",
    );
  });
}
