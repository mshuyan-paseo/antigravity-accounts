// A2-4.1 regression: after a retryable submit-authorization / complete-authorization failure the
// server keeps the authorization session alive (index.server.ts keepForRetry), so the client must
// return to a submittable state with the user's callback link / code still filled in.
//
// Deterministic harness: the real client/accounts-screen.tsx (and its real local dependencies) is
// transpiled with the declared `typescript` devDependency and evaluated against controlled mocks
// (mini hook runtime, deferred RPCs). No sleeps, no real timers, no new dependencies.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const require = createRequire(import.meta.url);
const zod = require("zod");
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CALLBACK_CODE = "https://accounts.google.com/o/oauth2/auth?code=4/test-authorization-code";
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test";

function snapshot(overrides = {}) {
  return {
    epoch: "e1", revision: 1, activeEmail: null, targetEmail: null, phase: "ready", message: "",
    accounts: [], sessions: [], operationId: null, ready: true, runtimeManaged: true,
    ...overrides,
  };
}

function createHarness() {
  // ---- controlled mocks -------------------------------------------------
  const controlCalls = [];
  const toastShows = [];
  const toastErrors = [];
  const openExternalCalls = [];
  const subscriptionCallbacks = [];
  let currentSnapshot = snapshot();
  let revisionCounter = 1;
  let controlImpl = async () => { throw new Error("control handler not configured"); };
  let openExternalImpl = async () => {};

  const rpcHandlers = new Map([
    ["accounts.snapshot", async () => currentSnapshot],
    ["accounts.control", async (input) => { controlCalls.push(input); return controlImpl(input); }],
  ]);

  const Fragment = Symbol.for("react.fragment");
  function createElement(type, props, key) {
    const merged = { ...(props ?? {}) };
    if (key !== undefined && key !== null) merged.key = key;
    if ("children" in merged) {
      const flat = [merged.children].flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      merged.children = flat.length === 0 ? undefined : flat.length === 1 ? flat[0] : flat;
    }
    return { type, props: merged };
  }

  // ---- mini hook runtime (single synchronous render loop) ---------------
  let currentFiber = null;
  let hookIndex = 0;
  let dirty = false;
  const fibers = new Map();
  const pendingEffects = [];

  function fiberFor(key) {
    let fiber = fibers.get(key);
    if (!fiber) { fiber = { hooks: [], effects: [] }; fibers.set(key, fiber); }
    return fiber;
  }
  function slot(init) {
    const i = hookIndex++;
    if (!(i in currentFiber.hooks)) currentFiber.hooks[i] = init();
    return currentFiber.hooks[i];
  }
  function depsChanged(prev, next) {
    return !prev || prev.length !== next.length || next.some((d, i) => !Object.is(d, prev[i]));
  }
  const reactMock = {
    Fragment,
    createElement,
    useState(initial) {
      const h = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
      const set = (next) => {
        const value = typeof next === "function" ? next(h.value) : next;
        if (!Object.is(value, h.value)) { h.value = value; dirty = true; }
      };
      return [h.value, set];
    },
    useReducer(reducer, initial) {
      const h = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
      const dispatch = (action) => { h.value = reducer(h.value, action); dirty = true; };
      return [h.value, dispatch];
    },
    useRef(initial) { return slot(() => ({ current: initial })); },
    useMemo(factory, deps) {
      const h = slot(() => ({ deps: null, value: undefined }));
      if (depsChanged(h.deps, deps)) { h.value = factory(); h.deps = deps; }
      return h.value;
    },
    useCallback(fn, deps) {
      const h = slot(() => ({ deps: null, value: undefined }));
      if (depsChanged(h.deps, deps)) { h.value = fn; h.deps = deps; }
      return h.value;
    },
    useEffect(effect, deps) {
      const fiber = currentFiber;
      const i = hookIndex++;
      const prev = fiber.effects[i];
      if (depsChanged(prev?.deps, deps ?? [])) {
        pendingEffects.push({ fiber, index: i, effect, deps: deps ?? [], cleanup: prev?.cleanup });
      }
      fiber.effects[i] = { deps: deps ?? [], cleanup: prev?.cleanup };
    },
  };

  const rnMock = {
    View: "View", Text: "Text", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator",
    AppState: { addEventListener: () => ({ remove() {} }) },
    StyleSheet: { create: (s) => s, flatten: (s) => s, hairlineWidth: 1 },
  };
  const clientMock = {
    useRpc: (token) => async (input) => {
      const handler = rpcHandlers.get(token.name);
      if (!handler) throw new Error(`no RPC handler for ${token.name}`);
      return handler(input);
    },
    useSubscription: (token, _input, callback) => {
      subscriptionCallbacks.push(callback);
      return { status: "live" };
    },
    // use-status-subscription 自愈 hook 的 host 恢复沿监听所需；本套件订阅恒 live，空列表即可。
    useHosts: () => [],
    openExternalUrl: async (url) => { openExternalCalls.push(url); return openExternalImpl(url); },
  };
  const uiMock = {
    Icon: "Icon", Modal: "Modal", ScrollView: "ScrollView", TextInput: "TextInput",
    copyText: async () => {},
    useToast: () => ({
      show: (message, opts) => { toastShows.push({ message, opts }); },
      error: (message) => { toastErrors.push(message); },
    }),
  };
  const pluginMock = {
    defineRpc: (def) => ({ kind: "rpc", ...def }),
    defineSubscription: (def) => ({ kind: "subscription", ...def }),
  };
  const externals = new Map([
    ["react", reactMock], ["react/jsx-runtime", { jsx: createElement, jsxs: createElement, Fragment }],
    ["react-native", rnMock],
    ["@getpaseo/plugin", pluginMock], ["@getpaseo/plugin/client", clientMock],
    ["@getpaseo/plugin/client/ui", uiMock], ["zod", zod],
  ]);

  // ---- transpiling CJS loader for the real source files ------------------
  const moduleCache = new Map();
  function resolveFile(base) {
    const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`,
      path.join(base, "index.ts"), path.join(base, "index.tsx")];
    for (const candidate of candidates) {
      if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
        try { readFileSync(candidate); return candidate; } catch { /* keep trying */ }
      }
    }
    throw new Error(`cannot resolve module: ${base}`);
  }
  function loadTs(file) {
    const abs = path.resolve(file);
    if (moduleCache.has(abs)) return moduleCache.get(abs).exports;
    const source = readFileSync(abs, "utf8");
    const { outputText } = ts.transpileModule(source, {
      fileName: abs,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
      },
    });
    const module = { exports: {} };
    moduleCache.set(abs, module);
    const localRequire = (spec) => {
      if (externals.has(spec)) return externals.get(spec);
      if (spec.startsWith(".")) return loadTs(resolveFile(path.resolve(path.dirname(abs), spec)));
      throw new Error(`unexpected import in ${abs}: ${spec}`);
    };
    new Function("require", "module", "exports", "__dirname", "__filename", outputText)(
      localRequire, module, module.exports, path.dirname(abs), abs);
    return module.exports;
  }

  const { AccountsScreen } = loadTs(path.join(repoRoot, "client", "accounts-screen.tsx"));

  // ---- renderer -----------------------------------------------------------
  const theme = { colors: new Proxy({}, { get: () => "#888888" }) };
  const props = {
    theme,
    host: { id: "host-1", name: "test-host" },
    layout: { platform: "web", compact: false },
    navigation: { openAgent() {}, openScreen() {} },
  };
  const rootElement = createElement(AccountsScreen, props);
  let tree = null;

  function renderElement(element, keyPath) {
    if (element === null || element === undefined || typeof element !== "object") return element;
    if (Array.isArray(element)) return element.map((child, i) => renderElement(child, `${keyPath}[${i}]`));
    const { type, props: elProps } = element;
    if (type === Fragment) return renderElement(elProps?.children, keyPath);
    if (typeof type === "function") {
      const fiber = fiberFor(`${type.name || "anon"}@${elProps?.key ?? keyPath}`);
      const prevFiber = currentFiber;
      const prevIndex = hookIndex;
      currentFiber = fiber; hookIndex = 0;
      let out;
      try { out = type(elProps ?? {}); } finally { currentFiber = prevFiber; hookIndex = prevIndex; }
      return renderElement(out, `${keyPath}>`);
    }
    return { type, props: { ...elProps, children: renderElement(elProps?.children, keyPath) } };
  }
  function flush() {
    let guard = 0;
    while (dirty && guard++ < 200) {
      dirty = false;
      tree = renderElement(rootElement, "root");
      const effects = pendingEffects.splice(0);
      for (const { fiber, index, effect, deps, cleanup } of effects) {
        if (typeof cleanup === "function") cleanup();
        const nextCleanup = effect();
        fiber.effects[index] = { deps, cleanup: typeof nextCleanup === "function" ? nextCleanup : undefined };
      }
    }
    if (guard >= 200) throw new Error("render loop did not settle");
  }

  function* walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const child of node) yield* walk(child); return; }
    yield node;
    yield* walk(node.props?.children);
  }
  function collectText(node) {
    let out = "";
    for (const n of walk(node)) {
      const children = n.props?.children;
      if (typeof children === "string") out += children;
      else if (typeof children === "number") out += String(children);
    }
    return out;
  }
  function findButton(label) {
    for (const node of walk(tree)) {
      if (node.type === "Pressable" && node.props?.accessibilityRole === "button" &&
          collectText(node).trim() === label) return node;
    }
    return null;
  }

  return {
    get tree() { return tree; },
    controlCalls, toastErrors, toastShows, openExternalCalls,
    setSnapshot(next) { currentSnapshot = next; },
    // selectNewestSnapshot rejects older revisions of the same epoch, so every snapshot the
    // harness hands out must carry a strictly increasing revision.
    nextSnapshot(overrides = {}) { revisionCounter += 1; return snapshot({ revision: revisionCounter, ...overrides }); },
    setControlImpl(fn) { controlImpl = fn; },
    setOpenExternalImpl(fn) { openExternalImpl = fn; },
    pushSubscription(next) { for (const cb of subscriptionCallbacks) cb(next); },
    mount() { dirty = true; flush(); },
    async settle() {
      for (let i = 0; i < 30; i++) { await new Promise((r) => setImmediate(r)); flush(); }
    },
    flush,
    text() { return collectText(tree); },
    findButton,
    press(label) {
      const button = findButton(label);
      assert.ok(button, `expected button «${label}» to exist`);
      if (button.props.disabled) return false;
      button.props.onPress();
      return true;
    },
    findTextInput() {
      for (const node of walk(tree)) if (node.type === "TextInput") return node;
      return null;
    },
    typeText(value) {
      const input = this.findTextInput();
      assert.ok(input, "expected a TextInput to be present");
      input.props.onChangeText(value);
    },
  };
}

async function startAuthorization(h, { mode = "code" } = {}) {
  h.setSnapshot(h.nextSnapshot());
  h.setControlImpl(async (input) => {
    if (input.action === "authorize") {
      const next = h.nextSnapshot({ phase: "authorizing", operationId: "op1" });
      h.setSnapshot(next);
      return { snapshot: next, authorizationUrl: GOOGLE_AUTH_URL, authorizationClaim: "claim1" };
    }
    throw new Error(`unexpected action ${input.action}`);
  });
  h.mount();
  await h.settle();
  assert.ok(h.press("添加账号"), "添加账号 should be enabled on a ready host");
  await h.settle();
  assert.ok(h.text().includes("Google 账号授权"), "authorization card should be visible");
  if (mode === "code") {
    assert.ok(h.press("改为粘贴链接/授权码"), "mode switch should be enabled");
    await h.settle();
  } else {
    assert.ok(h.press("打开 Google 授权页"), "open authorization page should be enabled");
    await h.settle();
  }
}

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("harness renders the idle accounts screen with the add-account action", async () => {
  const h = createHarness();
  h.mount();
  await h.settle();
  assert.ok(h.findButton("添加账号"), "idle screen must offer 添加账号");
});

test("A2-4.1 submit-authorization: retryable failure keeps the code and re-enables submission", async () => {
  const h = createHarness();
  await startAuthorization(h, { mode: "code" });
  h.typeText(CALLBACK_CODE);
  await h.settle();

  const submit = deferred();
  h.setControlImpl(async (input) => {
    if (input.action === "submit-authorization") return submit.promise;
    throw new Error(`unexpected action ${input.action}`);
  });
  assert.ok(h.press("提交授权结果"), "submit should be enabled with a filled code");
  await h.settle();
  assert.equal(h.controlCalls.filter((c) => c.action === "submit-authorization").length, 1);
  assert.ok(h.text().includes("正在核对这次授权结果"), "pending completion shows the checking state");

  // Server kept the authorization for retry (keepForRetry=true): same epoch/operationId, still authorizing.
  h.setSnapshot(h.nextSnapshot({ phase: "authorizing", operationId: "op1" }));
  submit.reject(new Error("本机账号服务请求未完成。"));
  await h.settle();

  assert.equal(h.toastErrors.length, 1, "failure must surface a toast");
  assert.ok(!h.text().includes("正在核对这次授权结果"),
    "after a retryable failure the UI must leave the checking state");
  const retryButton = h.findButton("提交授权结果");
  assert.ok(retryButton, "submit button must be available again after a retryable failure");
  assert.ok(!retryButton.props.disabled, "submit button must be enabled after a retryable failure");
  const input = h.findTextInput();
  assert.ok(input, "code input must remain visible after a retryable failure");
  assert.equal(input.props.value, CALLBACK_CODE, "the user's callback link must not be cleared before success");

  // Second attempt succeeds with the very same code.
  const success = h.nextSnapshot({ accounts: [{ id: "a1", email: "user@example.com" }] });
  h.setSnapshot(success);
  h.setControlImpl(async (input) => {
    if (input.action === "submit-authorization") return { snapshot: success };
    throw new Error(`unexpected action ${input.action}`);
  });
  assert.ok(h.press("提交授权结果"), "retry submit must be pressable");
  await h.settle();
  const submits = h.controlCalls.filter((c) => c.action === "submit-authorization");
  assert.equal(submits.length, 2, "the retry must actually re-send submit-authorization");
  assert.equal(submits[1].code, CALLBACK_CODE.trim(), "retry must carry the preserved code");
  assert.equal(submits[1].operationId, "op1");
  assert.ok(!h.text().includes("Google 账号授权"), "successful authorization closes the auth card");

  // A brand-new authorization session starts with an empty input (code cleared on success).
  await startAuthorization(h, { mode: "code" });
  assert.equal(h.findTextInput().props.value, "", "new authorization session must start with an empty code");
});

test("A2-4.1 complete-authorization: retryable failure re-enables the callback confirmation", async () => {
  const h = createHarness();
  await startAuthorization(h, { mode: "callback" });
  assert.equal(h.openExternalCalls.length, 1);

  const complete = deferred();
  h.setControlImpl(async (input) => {
    if (input.action === "complete-authorization") return complete.promise;
    throw new Error(`unexpected action ${input.action}`);
  });
  assert.ok(h.press("我已完成授权"), "callback confirmation should be enabled after opening the page");
  await h.settle();
  assert.ok(h.text().includes("正在核对这次授权结果"), "pending completion shows the checking state");

  h.setSnapshot(h.nextSnapshot({ phase: "authorizing", operationId: "op1" }));
  complete.reject(new Error("本机账号服务请求未完成。"));
  await h.settle();

  assert.ok(!h.text().includes("正在核对这次授权结果"),
    "after a retryable failure the UI must leave the checking state");
  const retryButton = h.findButton("我已完成授权");
  assert.ok(retryButton, "callback confirmation must be available again after a retryable failure");
  assert.ok(!retryButton.props.disabled, "callback confirmation must be enabled after a retryable failure");

  const success = h.nextSnapshot({ accounts: [{ id: "a1", email: "user@example.com" }] });
  h.setSnapshot(success);
  h.setControlImpl(async (input) => {
    if (input.action === "complete-authorization") return { snapshot: success };
    throw new Error(`unexpected action ${input.action}`);
  });
  assert.ok(h.press("我已完成授权"), "retry confirmation must be pressable");
  await h.settle();
  assert.equal(h.controlCalls.filter((c) => c.action === "complete-authorization").length, 2);
  assert.ok(!h.text().includes("Google 账号授权"), "successful authorization closes the auth card");
});

test("A2-4.1 non-retryable failure: cleared server authorization returns the UI to idle without dirty state", async () => {
  const h = createHarness();
  await startAuthorization(h, { mode: "code" });
  h.typeText(CALLBACK_CODE);
  await h.settle();

  const submit = deferred();
  h.setControlImpl(async (input) => {
    if (input.action === "submit-authorization") return submit.promise;
    throw new Error(`unexpected action ${input.action}`);
  });
  assert.ok(h.press("提交授权结果"));
  await h.settle();

  // Server cleared #authorization (not retryable / expired): snapshot no longer authorizing.
  h.setSnapshot(h.nextSnapshot());
  submit.reject(new Error("这次授权已过期或由另一个客户端发起。"));
  await h.settle();

  assert.ok(!h.text().includes("Google 账号授权"), "auth card must disappear once the server cleared it");
  assert.ok(!h.text().includes("正在核对这次授权结果"), "no stale checking state may remain");
  assert.equal(h.findTextInput(), null, "no stale code input may remain");
  assert.ok(h.findButton("添加账号"), "idle actions must be available again");
});

test("A2-4.1 cancelling authorization clears the typed code", async () => {
  const h = createHarness();
  await startAuthorization(h, { mode: "code" });
  h.typeText(CALLBACK_CODE);
  await h.settle();

  const idle = h.nextSnapshot();
  h.setSnapshot(idle);
  h.setControlImpl(async (input) => {
    if (input.action === "cancel-authorization") return { snapshot: idle };
    throw new Error(`unexpected action ${input.action}`);
  });
  assert.ok(h.press("取消授权"));
  await h.settle();
  assert.equal(h.controlCalls.at(-1).action, "cancel-authorization");
  assert.ok(!h.text().includes("Google 账号授权"));

  await startAuthorization(h, { mode: "code" });
  assert.equal(h.findTextInput().props.value, "", "cancel must clear the previously typed code");
});

test("A2-4.1 authorization session change clears the typed code and completion state", async () => {
  const h = createHarness();
  await startAuthorization(h, { mode: "code" });
  h.typeText(CALLBACK_CODE);
  await h.settle();

  // Another client / a new session replaced the authorization on the server.
  h.pushSubscription(h.nextSnapshot({ phase: "authorizing", operationId: "op2" }));
  await h.settle();
  assert.ok(h.text().includes("请在发起授权的窗口完成授权"),
    "the stale session must fall back to the passive authorization hint");
  assert.equal(h.findTextInput(), null, "code input of the stale session must be gone");
  assert.ok(!h.text().includes("正在核对这次授权结果"));
});
