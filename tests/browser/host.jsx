/**
 * Faithful browser host doubles for the real-browser UI E2E (dispatch 82-A).
 *
 * esbuild aliases react-native and @getpaseo/plugin(/client)(/client/ui) to
 * this module, so the REAL plugin components render into REAL DOM with the
 * real CSS layout engine and receive REAL clicks. RN primitives carry their
 * RN base styles (View: flex column / alignItems stretch / flexShrink 0;
 * ScrollView: flexGrow 1 / flexShrink 1 / overflow auto + contentContainer).
 *
 * Host container contracts reproduce Paseo 0.22.1 (r26-test-audit report §〇.3):
 *  - PageLayout (settings detail): container flex:1 → ScrollView flex:1 whose
 *    contentContainerStyle ONLY has paddingBottom (no flexGrow) → auto-height
 *    content View. A plugin root with flex:1 (flexGrow>0 && flexBasis:0) inside
 *    that auto-height content collapses to 0px under Yoga (L1). CSS flexbox has
 *    a content-based automatic minimum size and does NOT reproduce the collapse
 *    in pixels, so the gate asserts the Yoga collapse INVARIANT on the rendered
 *    root's computed style plus pixel height > 0 (fix-79 assertNoStaticCollapse
 *    precedent, session-workbench tests/native-ui.mjs).
 *  - Desktop Screen route: bounded full-viewport container (the plugin screen
 *    keeps its own ScrollView flex:1 there).
 *  - SDK Modal.Content: desktop card maxWidth 520 / maxHeight 85% with a
 *    flexGrow:1 / flexShrink:1 / minHeight:0 scroll container (host scrolls).
 *
 * RPC/subscription doubles validate payloads through the REAL zod contracts
 * (shared/contracts.ts) exactly like the SDK validates both sides, and record
 * every call for zero-RPC / force / switch assertions.
 */
import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

// ---------------------------------------------------------------------------
// fixture state / controls
// ---------------------------------------------------------------------------
export const controls = window.fixture = {
  rpcCalls: [],
  controlCalls: [],
  toasts: [],
  copied: [],
  externalUrls: [],
  openedScreens: [],
  registrations: [],
  snapshot: null,
  snapshotError: null,
  controlError: null,
  subscriptionStatus: 'live',
  hosts: [{ serverId: 'host-1', label: '测试主机', status: 'online' }],
  revision: 0,
  listeners: new Set(),
  statusListeners: new Set(),
};
const bump = () => { controls.revision++; controls.listeners.forEach((listener) => listener()); };
const useFixtureRevision = () => useSyncExternalStore(
  (listener) => { controls.listeners.add(listener); return () => controls.listeners.delete(listener); },
  () => controls.revision,
);
controls.seedSnapshot = (snapshot) => { controls.snapshot = snapshot; controls.snapshotError = null; bump(); };
controls.failSnapshot = (message) => { controls.snapshotError = message; bump(); };
controls.failControl = (message) => { controls.controlError = message; };
controls.setSubscriptionStatus = (status) => { controls.subscriptionStatus = status; bump(); };
controls.pushStatus = (snapshot) => {
  controls.snapshot = snapshot;
  for (const listener of [...controls.statusListeners]) listener(snapshot);
  bump();
};

async function hostRpc(contract, input) {
  controls.rpcCalls.push({ name: contract.name, input });
  const parsedInput = contract.input ? contract.input.parse(input ?? {}) : input;
  if (contract.name === 'accounts.snapshot') {
    if (controls.snapshotError) throw new Error(controls.snapshotError);
    if (!controls.snapshot) throw new Error('no snapshot seeded');
    return contract.output.parse(controls.snapshot);
  }
  if (contract.name === 'accounts.control') {
    controls.controlCalls.push(parsedInput);
    if (controls.controlError) throw new Error(controls.controlError);
    if (!controls.snapshot) throw new Error('no snapshot seeded');
    const next = { ...controls.snapshot, revision: controls.snapshot.revision + 1 };
    if (parsedInput.action === 'switch' && parsedInput.accountId) {
      const target = next.accounts.find((account) => account.id === parsedInput.accountId);
      if (target) next.activeEmail = target.email;
    }
    if (parsedInput.action === 'set-cold-idle-reclaim' && typeof parsedInput.enabled === 'boolean') {
      next.coldIdleReclaimEnabled = parsedInput.enabled;
    }
    controls.snapshot = next;
    bump();
    return contract.output.parse({ snapshot: next });
  }
  throw new Error('unexpected rpc ' + contract.name);
}

// ---------------------------------------------------------------------------
// @getpaseo/plugin doubles
// ---------------------------------------------------------------------------
export const defineRpc = (contract) => contract;
export const defineSubscription = (contract) => contract;

// ---------------------------------------------------------------------------
// @getpaseo/plugin/client doubles
// ---------------------------------------------------------------------------
export function useRpc(contract) {
  return useCallback(async (input) => hostRpc(contract, input), [contract.name]);
}
export function useSubscription(contract, input, onEvent) {
  useFixtureRevision();
  const eventRef = useRef(onEvent);
  eventRef.current = onEvent;
  const inputKey = JSON.stringify(input ?? {});
  useEffect(() => {
    const listener = (event) => eventRef.current(contract.event ? contract.event.parse(event) : event);
    controls.statusListeners.add(listener);
    // The real host delivers the latest snapshot right after subscribing.
    if (controls.snapshot) {
      const initial = controls.snapshot;
      queueMicrotask(() => { if (controls.statusListeners.has(listener)) listener(initial); });
    }
    return () => controls.statusListeners.delete(listener);
  }, [contract.name, inputKey]);
  return { status: controls.subscriptionStatus, error: null };
}
export function useHosts() {
  useFixtureRevision();
  return controls.hosts;
}
export async function openExternalUrl(url) {
  controls.externalUrls.push(url);
}

// ---------------------------------------------------------------------------
// react-native primitives (RN base styles; testID → data-testid; onLayout via
// ResizeObserver; View ref exposes measureInWindow like the native handle)
// ---------------------------------------------------------------------------
export const flat = (style) => Array.isArray(style)
  ? Object.assign({}, ...style.filter(Boolean).map(flat))
  : typeof style === 'function' ? flat(style({ pressed: false, hovered: false }))
  : typeof style === 'object' && style !== null ? style : {};

function useOnLayout(nodeRef, onLayout) {
  useLayoutEffect(() => {
    const node = nodeRef.current;
    if (!node || typeof onLayout !== 'function') return undefined;
    const report = () => {
      const rect = node.getBoundingClientRect();
      onLayout({ nativeEvent: { layout: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } } });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(node);
    return () => observer.disconnect();
  }, [nodeRef, onLayout]);
}

export const View = forwardRef(function View({ children, style, testID, onLayout, accessibilityLabel, accessibilityRole, pointerEvents, ...rest }, ref) {
  const nodeRef = useRef(null);
  useImperativeHandle(ref, () => ({
    measureInWindow(callback) {
      const node = nodeRef.current;
      if (!node) return callback(0, 0, 0, 0);
      const rect = node.getBoundingClientRect();
      callback(rect.left, rect.top, rect.width, rect.height);
    },
  }), []);
  useOnLayout(nodeRef, onLayout);
  return (
    <div ref={nodeRef} data-testid={testID} role={accessibilityRole} aria-label={accessibilityLabel}
      style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, pointerEvents: pointerEvents === 'box-none' ? 'none' : (pointerEvents ?? 'auto'), ...flat(style) }}>
      {children}
    </div>
  );
});

export function Text({ children, style, numberOfLines, accessibilityRole, accessibilityLabel }) {
  const resolved = flat(style);
  // RN lineHeight is an absolute px value; React DOM treats a numeric
  // line-height as a unitless multiplier — convert to keep pixel fidelity.
  if (typeof resolved.lineHeight === 'number') resolved.lineHeight = `${resolved.lineHeight}px`;
  const clamp = numberOfLines
    ? { display: '-webkit-box', WebkitLineClamp: numberOfLines, WebkitBoxOrient: 'vertical', overflow: 'hidden' }
    : {};
  return <span role={accessibilityRole} aria-label={accessibilityLabel} style={{ whiteSpace: 'pre-wrap', ...resolved, ...clamp }}>{children}</span>;
}

export function Pressable({ children, style, onPress, onLongPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState, testID }) {
  const [pressed, setPressed] = useState(false);
  const isDisabled = Boolean(disabled || accessibilityState?.disabled);
  const resolved = typeof style === 'function' ? style({ pressed, hovered: false }) : style;
  return (
    <div role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} aria-disabled={isDisabled || undefined} data-testid={testID}
      onClick={isDisabled ? undefined : (event) => onPress?.(event)}
      onContextMenu={onLongPress ? (event) => { event.preventDefault(); if (!isDisabled) onLongPress(event); } : undefined}
      onPointerDown={() => setPressed(true)} onPointerUp={() => setPressed(false)} onPointerLeave={() => setPressed(false)}
      style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, pointerEvents: 'auto', cursor: isDisabled ? 'default' : 'pointer', ...flat(resolved) }}>
      {children}
    </div>
  );
}

export const ScrollView = forwardRef(function ScrollView({ children, style, contentContainerStyle, testID, onLayout }, ref) {
  const nodeRef = useRef(null);
  useImperativeHandle(ref, () => ({
    scrollTo({ y }) { if (nodeRef.current) nodeRef.current.scrollTop = y ?? 0; },
    scrollToEnd() { if (nodeRef.current) nodeRef.current.scrollTop = nodeRef.current.scrollHeight; },
  }), []);
  useOnLayout(nodeRef, onLayout);
  return (
    <div ref={nodeRef} data-scrollview="true" data-testid={testID}
      style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, overflowY: 'auto', pointerEvents: 'auto', ...flat(style) }}>
      <div data-scrollview-content="true" style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexShrink: 0, ...flat(contentContainerStyle) }}>
        {children}
      </div>
    </div>
  );
});

export function TextInput({ value, defaultValue, onChangeText, placeholder, accessibilityLabel, editable, style, secureTextEntry, onSubmitEditing }) {
  return (
    <input aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false} type={secureTextEntry ? 'password' : 'text'}
      style={{ boxSizing: 'border-box', ...flat(style) }}
      {...(value !== undefined ? { value } : { defaultValue })}
      onChange={(event) => onChangeText?.(event.target.value)}
      onKeyDown={(event) => { if (event.key === 'Enter') onSubmitEditing?.(); }} />
  );
}

export function ActivityIndicator({ size }) {
  return <span data-activity-indicator="true" role="progressbar" style={{ display: 'inline-block', width: size === 'small' ? 14 : 20, height: size === 'small' ? 14 : 20, flexShrink: 0 }} />;
}

export const AppState = {
  currentState: 'active',
  addEventListener() { return { remove() {} }; },
};

export const StyleSheet = {
  create: (styles) => styles,
  flatten: flat,
  absoluteFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  hairlineWidth: 1,
};

export const Platform = { OS: 'web', select(options) { return options[this.OS] ?? options.default; } };
export function useWindowDimensions() {
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight });
  useEffect(() => {
    const onResize = () => setSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return { ...size, scale: 1, fontScale: 1 };
}
export const Dimensions = { get: () => ({ width: window.innerWidth, height: window.innerHeight }) };

// ---------------------------------------------------------------------------
// @getpaseo/plugin/client/ui doubles
// ---------------------------------------------------------------------------
export function Icon({ name, size }) {
  return <span data-icon={name} style={{ display: 'inline-block', width: size ?? 16, height: size ?? 16, flexShrink: 0 }} />;
}
export function ProviderIcon({ provider, size }) {
  return <span data-provider-icon={provider} style={{ display: 'inline-block', width: size ?? 16, height: size ?? 16, flexShrink: 0 }} />;
}
export function SidebarRow({ label, onPress, active }) {
  return <div role="button" aria-label={label} aria-current={active || undefined} data-sidebar-row="true" onClick={onPress}
    style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'row', alignItems: 'center', minHeight: 32, padding: '6px 10px', cursor: 'pointer' }}>{label}</div>;
}
export function Modal({ open, title, onOpenChange, children }) {
  if (!open) return null;
  return createPortal(
    <div data-modal-overlay="true"
      style={{ position: 'fixed', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,0.4)', zIndex: 1000 }}
      onClick={(event) => { if (event.target === event.currentTarget) onOpenChange?.(false); }}>
      <div role="dialog" aria-label={title}
        style={{ boxSizing: 'border-box', maxWidth: 520, width: '92%', maxHeight: '85%', overflow: 'hidden', display: 'flex', flexDirection: 'column', background: '#ffffff', color: '#111111', borderRadius: 12, padding: 16 }}>
        <div data-modal-scroll="true" style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}
Modal.Content = ({ children }) => <>{children}</>;
export async function copyText(text) { controls.copied.push(text); }
export function useToast() {
  return {
    show(message, options) { controls.toasts.push({ kind: 'show', message, variant: options?.variant ?? 'default' }); },
    error(message) { controls.toasts.push({ kind: 'error', message }); },
  };
}

// ---------------------------------------------------------------------------
// Faithful Paseo 0.22.1 host shells
// ---------------------------------------------------------------------------
/** Settings detail PageLayout: ScrollView flex:1, contentContainer ONLY paddingBottom, auto-height content View. */
export function PageLayout({ children }) {
  return (
    <div data-testid="page-layout" style={{ height: '100vh', display: 'flex', flexDirection: 'column', background: '#f5f5f6' }}>
      <div data-testid="settings-detail-scroll-body" style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
        <div data-page-layout-content-container="true" style={{ paddingBottom: 34, display: 'flex', flexDirection: 'column' }}>
          <div data-testid="page-layout-content" style={{ display: 'flex', flexDirection: 'column' }}>
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
/** Desktop full-screen route: bounded viewport container; the plugin screen owns its scrolling. */
export function BoundedScreen({ children }) {
  return <div data-testid="screen-host" style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>{children}</div>;
}
/** PC sidebar footer slot: bounded-width column row host. */
export function SidebarFooterHost({ children }) {
  return <div data-testid="sidebar-footer-host" style={{ width: 260, flexShrink: 0, borderRight: '1px solid #d4d4d8', padding: 8, boxSizing: 'border-box' }}>{children}</div>;
}

export const theme = {
  colors: {
    surface0: '#ffffff', surface1: '#f4f4f5', surface2: '#e4e4e7', border: '#d4d4d8',
    foreground: '#09090b', foregroundMuted: '#71717a', accent: '#2563eb', accentForeground: '#ffffff',
    statusSuccess: '#22c55e', statusWarning: '#d97706', statusDanger: '#dc2626',
  },
  fontSize: { sm: 12, base: 14 },
};
export const host = { id: 'host-1', label: '测试主机' };
