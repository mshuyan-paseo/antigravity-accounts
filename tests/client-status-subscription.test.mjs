// 状态订阅断线自愈（同类根因根治）确定性单测。
//
// 真实 client/use-status-subscription.ts 与 client/accounts-screen.tsx 用声明的 typescript
// devDependency 转译后，在受控 mock（迷你 hook 运行时 + 假定时器 + 可控订阅状态/hosts/AppState）
// 下执行。无 sleep、无真实定时器、无新依赖。覆盖派单要求的三类行为：
//   1. closed/error 有界退避重连（2s/5s/10s 递增 reconnectSeq，上限耗尽停表）；
//   2. 恢复 live 立即停止账号屏 4 秒兜底轮询（并清零退避计数）；
//   3. host online 恢复沿 / AppState active 重置退避并立即触发重连（避免永久僵死）。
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

// ---------------------------------------------------------------------------
// 假定时器：手动推进，绝不依赖真实时间
// ---------------------------------------------------------------------------
function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const api = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + (ms || 0), fn, kind: "timeout" });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + (ms || 0), fn, kind: "interval", every: ms || 0 });
      return id;
    },
    clearInterval(id) { timers.delete(id); },
    pending() { return [...timers.values()]; },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let due = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (!due || timer.at < due.timer.at || (timer.at === due.timer.at && id < due.id)) due = { id, timer };
        }
        if (!due) break;
        now = due.timer.at;
        if (due.timer.kind === "interval") {
          due.timer.at = now + due.timer.every;
          due.timer.fn();
        } else {
          timers.delete(due.id);
          due.timer.fn();
        }
      }
      now = target;
    },
  };
  return api;
}

// ---------------------------------------------------------------------------
// 受控 harness：迷你 hook 运行时 + 模块转译加载器 + SDK/RN 替身
// ---------------------------------------------------------------------------
function createHarness() {
  const timers = createFakeTimers();
  const ctl = {
    status: { status: "live" },
    hosts: [],
    inputs: [],
    appStateHandlers: new Set(),
    rpcCalls: [],
    rpcImpls: new Map(),
  };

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
    ScrollView: "ScrollView", TextInput: "TextInput",
    Platform: { OS: "web" },
    AppState: {
      addEventListener(_type, handler) {
        ctl.appStateHandlers.add(handler);
        return { remove() { ctl.appStateHandlers.delete(handler); } };
      },
    },
    StyleSheet: { create: (s) => s, flatten: (s) => s, hairlineWidth: 1 },
  };
  const clientMock = {
    useRpc: (token) => async (input) => {
      ctl.rpcCalls.push({ name: token.name, input });
      const impl = ctl.rpcImpls.get(token.name);
      if (!impl) return {};
      return impl(input);
    },
    useSubscription: (token, input, _onEvent) => {
      // 与真实 SDK 同口径：按输入浅比较决定是否重订阅；仅输入变化才记录一次重订阅。
      const last = ctl.inputs[ctl.inputs.length - 1];
      if (!last || last.name !== token.name || JSON.stringify(last.input) !== JSON.stringify(input)) {
        ctl.inputs.push({ name: token.name, input });
      }
      return ctl.status;
    },
    useHosts: () => ctl.hosts,
    openExternalUrl: async () => {},
  };
  const uiMock = {
    Icon: "Icon", Modal: "Modal", ScrollView: "ScrollView", TextInput: "TextInput",
    copyText: async () => {},
    useToast: () => ({ show() {}, error() {} }),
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
    // 假定时器以参数注入，遮蔽全局定时器：被测源码的每个 setTimeout/setInterval 都受控。
    new Function(
      "require", "module", "exports", "__dirname", "__filename",
      "setTimeout", "clearTimeout", "setInterval", "clearInterval",
      outputText,
    )(localRequire, module, module.exports, path.dirname(abs), abs,
      timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval);
    return module.exports;
  }

  let rootElement = null;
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

  return {
    timers, ctl, loadTs, flush,
    mount(element) { rootElement = element; dirty = true; flush(); },
    setStatus(next) { ctl.status = next; dirty = true; flush(); },
    setHosts(next) { ctl.hosts = next; dirty = true; flush(); },
    fireAppState(state) { for (const handler of [...ctl.appStateHandlers]) handler(state); dirty = true; flush(); },
    async settle() { for (let i = 0; i < 30; i++) { await new Promise((r) => setImmediate(r)); flush(); } },
    lastInput() { return ctl.inputs[ctl.inputs.length - 1]?.input; },
    snapshotReads() { return ctl.rpcCalls.filter((c) => c.name === "accounts.snapshot").length; },
    get tree() { return tree; },
  };
}

const statusContract = { name: "accounts.status" };

/** 探针组件：只调用真实 hook，暴露订阅状态。 */
function makeProbe(useStatusSubscription) {
  return function Probe() {
    const subscription = useStatusSubscription(statusContract, {}, () => {}, "host-1");
    return { type: "View", props: { status: subscription.status } };
  };
}

function loadHook(h) {
  const mod = h.loadTs(path.join(repoRoot, "client", "use-status-subscription.ts"));
  return mod.useStatusSubscription;
}

// ---------------------------------------------------------------------------
// 1. 有界退避重连
// ---------------------------------------------------------------------------

test("live 订阅不携带 reconnectSeq、不 arm 任何重连定时器", () => {
  const h = createHarness();
  const Probe = makeProbe(loadHook(h));
  h.mount({ type: Probe, props: {} });
  assert.deepEqual(h.lastInput(), {});
  assert.deepEqual(h.timers.pending(), []);
});

test("closed 按 2s/5s/10s 有界退避递增 reconnectSeq，上限耗尽后停表", () => {
  const h = createHarness();
  const Probe = makeProbe(loadHook(h));
  h.mount({ type: Probe, props: {} });
  h.setStatus({ status: "closed" });

  const timeoutDelays = () => h.timers.pending().filter((t) => t.kind === "timeout").map((t) => t.at - h.timers.now());
  assert.deepEqual(timeoutDelays(), [2000]);
  h.timers.advance(2000); h.flush();
  assert.equal(h.lastInput().reconnectSeq, 1);
  assert.deepEqual(timeoutDelays(), [5000]);
  h.timers.advance(5000); h.flush();
  assert.equal(h.lastInput().reconnectSeq, 2);
  assert.deepEqual(timeoutDelays(), [10000]);
  h.timers.advance(10000); h.flush();
  assert.equal(h.lastInput().reconnectSeq, 3);
  // 上限耗尽：不再 arm 新定时器，也不再递增。
  assert.deepEqual(h.timers.pending(), []);
  const inputCount = h.ctl.inputs.length;
  h.timers.advance(120000); h.flush();
  assert.equal(h.ctl.inputs.length, inputCount);
  assert.equal(h.lastInput().reconnectSeq, 3);
});

test("error 与 closed 同等触发有界退避", () => {
  const h = createHarness();
  const Probe = makeProbe(loadHook(h));
  h.mount({ type: Probe, props: {} });
  h.setStatus({ status: "error", error: new Error("daemon restarted") });
  const delays = h.timers.pending().filter((t) => t.kind === "timeout").map((t) => t.at - h.timers.now());
  assert.deepEqual(delays, [2000]);
  h.timers.advance(2000); h.flush();
  assert.equal(h.lastInput().reconnectSeq, 1);
});

test("恢复 live 清零退避计数：再次断线从 2s 重新开始", () => {
  const h = createHarness();
  const Probe = makeProbe(loadHook(h));
  h.mount({ type: Probe, props: {} });
  h.setStatus({ status: "closed" });
  h.timers.advance(2000); h.flush();
  assert.equal(h.lastInput().reconnectSeq, 1);
  h.setStatus({ status: "live" });
  assert.deepEqual(h.timers.pending(), []);
  h.setStatus({ status: "closed" });
  const delays = h.timers.pending().filter((t) => t.kind === "timeout").map((t) => t.at - h.timers.now());
  assert.deepEqual(delays, [2000], "退避计数已清零，不是 5s");
  h.timers.advance(2000); h.flush();
  assert.equal(h.lastInput().reconnectSeq, 2, "epoch 单调递增");
});

// ---------------------------------------------------------------------------
// 2. host online / AppState active 恢复沿
// ---------------------------------------------------------------------------

test("退避上限耗尽后 host online 上升沿立即重连并重置退避", () => {
  const h = createHarness();
  const Probe = makeProbe(loadHook(h));
  h.mount({ type: Probe, props: {} });
  h.setHosts([{ serverId: "host-1", label: "测试主机", status: "offline" }]);
  h.setStatus({ status: "closed" });
  h.timers.advance(2000); h.flush();
  h.timers.advance(5000); h.flush();
  h.timers.advance(10000); h.flush();
  assert.equal(h.lastInput().reconnectSeq, 3);
  assert.deepEqual(h.timers.pending(), []);

  // host 恢复 online：无需等待任何定时器，立即重订阅。
  h.setHosts([{ serverId: "host-1", label: "测试主机", status: "online" }]);
  assert.equal(h.lastInput().reconnectSeq, 4);
  // 退避已重置：仍 closed 时从 2s 重新起步。
  const delays = h.timers.pending().filter((t) => t.kind === "timeout").map((t) => t.at - h.timers.now());
  assert.deepEqual(delays, [2000]);
  h.setStatus({ status: "live" });
  assert.deepEqual(h.timers.pending(), []);
});

test("退避上限耗尽后 AppState active 立即重连（host 状态未变化的兜底）", () => {
  const h = createHarness();
  const Probe = makeProbe(loadHook(h));
  h.mount({ type: Probe, props: {} });
  h.setStatus({ status: "closed" });
  h.timers.advance(2000); h.flush();
  h.timers.advance(5000); h.flush();
  h.timers.advance(10000); h.flush();
  assert.deepEqual(h.timers.pending(), []);
  h.fireAppState("active");
  assert.equal(h.lastInput().reconnectSeq, 4);
  h.setStatus({ status: "live" });
  assert.deepEqual(h.timers.pending(), []);
});

test("live 时 host online 沿与 AppState active 绝不触发无谓重订阅", () => {
  const h = createHarness();
  const Probe = makeProbe(loadHook(h));
  h.mount({ type: Probe, props: {} });
  const before = h.ctl.inputs.length;
  h.setHosts([{ serverId: "host-1", label: "测试主机", status: "offline" }]);
  h.setHosts([{ serverId: "host-1", label: "测试主机", status: "online" }]);
  h.fireAppState("active");
  assert.equal(h.ctl.inputs.length, before);
  assert.deepEqual(h.lastInput(), {});
  assert.deepEqual(h.timers.pending(), []);
});

test("其他 host 的 online 变化不影响当前 host 的订阅", () => {
  const h = createHarness();
  const Probe = makeProbe(loadHook(h));
  h.mount({ type: Probe, props: {} });
  h.setStatus({ status: "closed" });
  h.timers.advance(2000); h.flush();
  h.timers.advance(5000); h.flush();
  h.timers.advance(10000); h.flush();
  const seq = h.lastInput().reconnectSeq;
  h.setHosts([{ serverId: "host-2", label: "别的主机", status: "online" }]);
  assert.equal(h.lastInput().reconnectSeq, seq, "非当前 host 不触发恢复");
});

// ---------------------------------------------------------------------------
// 3. 账号屏集成：恢复 live 立即停止 4 秒兜底轮询
// ---------------------------------------------------------------------------

function screenSnapshot() {
  return {
    epoch: "e1", revision: 1, activeEmail: null, targetEmail: null, phase: "idle", message: "",
    accounts: [], sessions: [], operationId: null, ready: true, runtimeManaged: true,
  };
}

test("账号屏：closed 时 4 秒兜底轮询运行，恢复 live 的瞬间立即停止", async () => {
  const h = createHarness();
  h.ctl.rpcImpls.set("accounts.snapshot", async () => screenSnapshot());
  const { AccountsScreen } = h.loadTs(path.join(repoRoot, "client", "accounts-screen.tsx"));
  const theme = { colors: new Proxy({}, { get: () => "#888888" }), fontSize: { sm: 12, base: 14 } };
  h.mount({
    type: AccountsScreen,
    props: {
      theme,
      host: { id: "host-1", label: "测试主机" },
      layout: { platform: "web", compact: false },
      navigation: { openAgent() {}, openScreen() {} },
    },
  });
  await h.settle();
  const initialReads = h.snapshotReads();
  assert.ok(initialReads >= 1, "挂载即首读");

  // 断线：4 秒兜底轮询 interval 在场。
  h.setStatus({ status: "closed" });
  await h.settle();
  const intervals = h.timers.pending().filter((t) => t.kind === "interval");
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].every, 4000);

  h.timers.advance(4000); await h.settle();
  h.timers.advance(4000); await h.settle();
  const readsWhileClosed = h.snapshotReads();
  assert.ok(readsWhileClosed >= initialReads + 2, "断线期间兜底轮询持续读取");

  // 恢复 live：interval 立即清理，后续长时间推进不再产生任何轮询读取。
  h.setStatus({ status: "live" });
  await h.settle();
  assert.deepEqual(h.timers.pending().filter((t) => t.kind === "interval"), [], "live 立即停止兜底轮询");
  const readsAtLive = h.snapshotReads();
  h.timers.advance(60000); await h.settle();
  assert.equal(h.snapshotReads(), readsAtLive, "live 后绝不继续轮询");
});

test("账号屏：订阅契约允许可选 reconnectSeq（向后兼容空输入）", () => {
  const { statusUpdates } = require(path.join(repoRoot, "shared", "contracts.ts"));
  assert.equal(statusUpdates.input.safeParse({}).success, true);
  assert.equal(statusUpdates.input.safeParse({ reconnectSeq: 3 }).success, true);
  assert.equal(statusUpdates.input.safeParse({ reconnectSeq: -1 }).success, false);
  assert.equal(statusUpdates.input.safeParse({ reconnectSeq: 1.5 }).success, false);
});