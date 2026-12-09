import type { PluginHookResult, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { awaitWithAbort } from "./await-with-abort.ts";
import { isAntigravityProvider } from "./paseo-client.ts";

/**
 * Bounded wait for launch readiness inside `agent.open.before`. The daemon fails any waiting hook
 * that runs longer than 30 s, so this cap stays well below it; on timeout the session opens
 * unmanaged (no wrap) instead of hanging or failing the open.
 */
export const LAUNCH_READY_TIMEOUT_MS = 10_000;

export interface OpenHookDeps {
  /** Resolves when the fast launch-init phase settles (never rejects; readiness is in wrapEnabled). */
  launchReady: Promise<void>;
  /** True only when the wrap may be returned: init succeeded, node resolved, legacy override gone. */
  wrapEnabled: () => boolean;
  /** The launch wrap `[node, bridge, dataDir]`, or null when unavailable. */
  wrap: () => readonly [string, string, string] | null;
  disposed: () => boolean;
  waitTimeoutMs?: number;
  /** Called when an antigravity open proceeds without wrap because readiness timed out. */
  onTimeout?: (agentId: string) => void;
}

/**
 * P0 contract:
 * - Non-antigravity providers return immediately with zero wait and never receive a wrap
 *   (a wrap on a provider without launchWrap support fails the open).
 * - The built-in antigravity executor (including `antigravity/<model>` variants) waits at most
 *   `waitTimeoutMs` for launch readiness, then receives `[node, bridge, dataDir]` so the process
 *   runs as `[node, agy-bridge.mjs, dataDir, <resolved agy>, "acp", ...]`.
 * - `purpose: "history"` opens use the same resolved launch (verified against the 0.20.3 daemon),
 *   so they need the wrap exactly like interactive opens; no purpose filtering is applied.
 */
export function createOpenBeforeHook(deps: OpenHookDeps) {
  return async ({ request }: { request: PluginSessionOpenRequest }): Promise<PluginHookResult<"agent.open.before">> => {
    if (!isAntigravityProvider(request.provider)) return undefined;

    const timeoutMs = deps.waitTimeoutMs ?? LAUNCH_READY_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let ready = true;
    try {
      await awaitWithAbort(deps.launchReady, controller.signal, new Error("launch-init-timeout"));
    } catch {
      ready = false;
    } finally {
      clearTimeout(timer);
    }
    if (!ready) {
      deps.onTimeout?.(request.agentId);
      return undefined;
    }
    if (deps.disposed() || !deps.wrapEnabled()) return undefined;
    const wrap = deps.wrap();
    if (!wrap) return undefined;
    return {
      ...request,
      env: { ...request.env, AGY_ACCOUNT_MANAGER_AGENT_ID: request.agentId },
      wrap,
    };
  };
}
