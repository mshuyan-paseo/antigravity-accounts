// 0.21.3 sidebar redesign: the accounts entry must live in the sidebar FOOTER, not the header.
// The real index.client.tsx is transpiled with the declared `typescript` devDependency and run
// against a recording client stub, so this asserts the actual contribute(client) wiring and the
// reverse-order cleanup rather than matching source text alone.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entryFile = path.join(repoRoot, "index.client.tsx");

function loadEntry() {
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
  const externals = new Map([
    ["react", {
      useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
    }],
    ["react/jsx-runtime", { jsx: () => null, jsxs: () => null, Fragment: Symbol.for("react.fragment") }],
    ["react-native", {
      View: "View", Text: "Text",
      StyleSheet: { create: (styles) => styles },
    }],
    ["@getpaseo/plugin/client", { useSubscription: () => undefined }],
    ["@getpaseo/plugin/client/ui", { SidebarRow: "SidebarRow" }],
    ["./client/accounts-screen", { AccountsScreen }],
    ["./client/view-state", { sidebarQuotaBadges: () => ({ fiveHour: null, overallWeekly: null }) }],
    ["./shared/contracts", { statusUpdates: {} }],
  ]);

  const module = { exports: {} };
  const localRequire = (specifier) => {
    if (!externals.has(specifier)) throw new Error(`unexpected import in index.client.tsx: ${specifier}`);
    return externals.get(specifier);
  };
  new Function("require", "module", "exports", outputText)(localRequire, module, module.exports);
  return { contribute: module.exports.default, source, AccountsScreen };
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
