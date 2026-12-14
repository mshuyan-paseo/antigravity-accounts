// 0.21.3 sidebar redesign + plan A1: the accounts entry must live in the sidebar FOOTER as one
// pressable native-style progress-bar row (ProviderIcon + 5h/wk bars), not the old SidebarRow +
// KeyRound capsule. The real index.client.tsx is transpiled with the declared `typescript`
// devDependency and run against a recording client stub, so this asserts the actual
// contribute(client) wiring, the reverse-order cleanup, and the rendered row behavior. The quota
// derivation is the REAL shared/quota-summary module (loaded via Node type stripping), not a stub.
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

function loadEntry({ snapshot = null } = {}) {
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
  };
  const jsx = (type, props) => ({ type, props: props ?? {} });
  const externals = new Map([
    ["react", reactStub],
    ["react/jsx-runtime", { jsx, jsxs: jsx, Fragment: Symbol.for("react.fragment") }],
    ["react-native", {
      Pressable: "Pressable", View: "View", Text: "Text",
      StyleSheet: { create: (styles) => styles },
    }],
    ["@getpaseo/plugin/client", {
      useSubscription: (_contract, _input, setSnapshot) => { setSnapshot(snapshot); },
    }],
    ["@getpaseo/plugin/client/ui", { ProviderIcon: "ProviderIcon" }],
    ["./client/accounts-screen", { AccountsScreen }],
    ["./shared/quota-summary", quotaSummaryModule],
    ["./shared/contracts", { statusUpdates: {} }],
  ]);

  const module = { exports: {} };
  const localRequire = (specifier) => {
    if (!externals.has(specifier)) throw new Error(`unexpected import in index.client.tsx: ${specifier}`);
    return externals.get(specifier);
  };
  new Function("require", "module", "exports", outputText)(localRequire, module, module.exports);
  const render = (Component, props) => {
    hookIndex = 0;
    Component(props); // prime the subscription (writes the hook cell)
    hookIndex = 0;
    return Component(props); // read the subscribed snapshot
  };
  return { contribute: module.exports.default, source, AccountsScreen, render };
}

function flattenStyle(style) {
  if (!style) return {};
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flattenStyle));
  return style;
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  // Render hook-free function components (QuotaBar) so their host elements are inspected too.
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

  assert.equal(typeof cleanup, "function");
  cleanup();
  assert.deepEqual(
    events.slice(3).map(([name]) => name),
    ["removeCommand", "removeFooter", "removeScreen"],
    "cleanup unregisters command, sidebar item, then screen",
  );
});

test("the old SidebarRow + KeyRound capsule is gone from the footer row", () => {
  const { contribute, source, render } = loadEntry({ snapshot: liveSnapshot() });
  assert.doesNotMatch(source, /SidebarRow/, "the footer row no longer renders SidebarRow");
  let footerComponent;
  const client = {
    addScreen: () => () => {},
    addSidebarFooterItem: (contribution) => { footerComponent = contribution.Component; return () => {}; },
    addCommandCenterItem: () => () => {},
  };
  contribute(client);
  const tree = render(footerComponent, { currentScreen: null, openScreen: () => {}, theme });
  assert.equal(findAll(tree, "SidebarRow").length, 0);
  walk(tree, (node) => {
    assert.notEqual(textContent(node), "KeyRound", "no KeyRound capsule text in the row");
  });
  // The command center entry keeps its own KeyRound icon registration.
  assert.match(source, /icon: "KeyRound"/);
});

test("the footer row is one pressable progress-bar line that opens the accounts screen", () => {
  const { contribute, render } = loadEntry({ snapshot: liveSnapshot() });
  let footerComponent;
  const client = {
    addScreen: () => () => {},
    addSidebarFooterItem: (contribution) => { footerComponent = contribution.Component; return () => {}; },
    addCommandCenterItem: () => () => {},
  };
  contribute(client);

  const opened = [];
  const tree = render(footerComponent, {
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
  assert.equal(rowStyle.minHeight, 28);
  assert.equal(rowStyle.paddingVertical, 4);
  assert.equal(rowStyle.paddingHorizontal, 8);
  assert.equal(rowStyle.borderRadius, 8);
  assert.equal(rowStyle.backgroundColor, undefined, "no hover/press/selection highlight at rest");
  for (const state of [{ pressed: true, hovered: false }, { pressed: false, hovered: true }]) {
    const highlighted = flattenStyle(tree.props.style(state));
    assert.equal(highlighted.backgroundColor, theme.colors.surface2, JSON.stringify(state));
  }
  const selectedTree = render(footerComponent, {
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

  // Two native-style tracks (surface2 + 1px border, height 6, pill radius) with remaining-width fills.
  const tracks = [];
  walk(tree, (node) => {
    if (node.type !== "View") return;
    const style = flattenStyle(node.props?.style);
    if (style.height === 6 && style.borderWidth === 1) tracks.push(style);
  });
  assert.equal(tracks.length, 2);
  for (const track of tracks) {
    assert.equal(track.borderRadius, 999);
    assert.equal(track.backgroundColor, theme.colors.surface2);
    assert.equal(track.borderColor, theme.colors.border);
    assert.equal(track.flex, 1);
    assert.equal(track.minWidth, 16);
  }
  const fills = fillStyles(tree);
  assert.deepEqual(fills.map((style) => style.width).sort(), ["36%", "67%"]);
  for (const fill of fills) {
    assert.equal(fill.backgroundColor, theme.colors.statusSuccess, "healthy remaining renders statusSuccess");
  }

  const texts = findAll(tree, "Text").map((node) => ({ text: textContent(node), style: flattenStyle(node.props?.style) }));
  const percent36 = texts.find((entry) => entry.text === "36%");
  const percent67 = texts.find((entry) => entry.text === "67%");
  assert.ok(percent36 && percent67, "both percent values render");
  assert.equal(percent36.style.color, theme.colors.foreground);
  assert.deepEqual(percent36.style.fontVariant, ["tabular-nums"]);
  const suffix5h = texts.find((entry) => entry.text === "5h");
  const suffixWk = texts.find((entry) => entry.text === "wk");
  assert.ok(suffix5h && suffixWk, "both window suffixes render");
  assert.equal(suffix5h.style.color, theme.colors.foregroundMuted);
  assert.equal(suffixWk.style.color, theme.colors.foregroundMuted);
});

test("with no configured accounts and no reading the row falls back to a compact text entry", () => {
  const { contribute, render } = loadEntry({ snapshot: emptySnapshot() });
  let footerComponent;
  const client = {
    addScreen: () => () => {},
    addSidebarFooterItem: (contribution) => { footerComponent = contribution.Component; return () => {}; },
    addCommandCenterItem: () => () => {},
  };
  contribute(client);
  const opened = [];
  const tree = render(footerComponent, {
    currentScreen: null,
    openScreen: (input) => opened.push(input),
    theme,
  });
  assert.equal(tree.type, "Pressable");
  assert.match(tree.props.accessibilityLabel, /Antigravity 账号/);
  const texts = findAll(tree, "Text").map(textContent);
  assert.ok(texts.includes("Antigravity 账号"), "new users see the entry name");
  assert.equal(fillStyles(tree).length, 0, "no progress bars without accounts or readings");
  assert.equal(findAll(tree, "ProviderIcon").length, 1);
  tree.props.onPress();
  assert.deepEqual(opened, [{ screenId: "accounts" }]);
});

test("stale or missing readings render zero-width bars with -- instead of a number", () => {
  const { contribute, render } = loadEntry({ snapshot: staleSnapshot() });
  let footerComponent;
  const client = {
    addScreen: () => () => {},
    addSidebarFooterItem: (contribution) => { footerComponent = contribution.Component; return () => {}; },
    addCommandCenterItem: () => () => {},
  };
  contribute(client);
  const tree = render(footerComponent, { currentScreen: null, openScreen: () => {}, theme });
  const fills = fillStyles(tree);
  assert.equal(fills.length, 2);
  for (const fill of fills) {
    assert.equal(fill.width, "0%");
    assert.equal(fill.backgroundColor, theme.colors.foregroundMuted, "stale bars use the muted tone");
  }
  const texts = findAll(tree, "Text").map(textContent);
  assert.equal(texts.filter((text) => text === "--").length, 2);
  assert.match(tree.props.accessibilityLabel, /5h 剩余 --/);
  assert.match(tree.props.accessibilityLabel, /wk 剩余 --/);
});

test("low and exhausted tones map to the public warning/danger theme colors", () => {
  const snapshot = liveSnapshot();
  snapshot.quotaMonitor.groups[0].windows[0].remaining = 15;   // 5h low
  snapshot.quotaMonitor.groups[0].windows[1].remaining = 3;    // weekly exhausted (<=5)
  snapshot.accounts[0].quota.windows[0].remaining = 15;
  snapshot.accounts[0].quota.windows[1].remaining = 3;
  const { contribute, render } = loadEntry({ snapshot });
  let footerComponent;
  const client = {
    addScreen: () => () => {},
    addSidebarFooterItem: (contribution) => { footerComponent = contribution.Component; return () => {}; },
    addCommandCenterItem: () => () => {},
  };
  contribute(client);
  const tree = render(footerComponent, { currentScreen: null, openScreen: () => {}, theme });
  const fills = fillStyles(tree);
  assert.deepEqual(fills.map((style) => style.width).sort(), ["15%", "3%"]);
  const byWidth = new Map(fills.map((style) => [style.width, style.backgroundColor]));
  assert.equal(byWidth.get("15%"), theme.colors.statusWarning);
  assert.equal(byWidth.get("3%"), theme.colors.statusDanger);
});