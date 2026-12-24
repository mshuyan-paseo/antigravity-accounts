/**
 * AG-07 (dispatch 207-C): telemetry severity routing for the plugin's own log lines.
 *
 * Neutral/success telemetry (election decisions/sampling summaries, auto-continue progress,
 * recovered/completed open retries, host-health recovery) is written with console.info -> stdout.
 * Only real failures, aborts and circuit-breaker events use console.warn / console.error -> stderr.
 * This helper only chooses the already-existing console channel: the line formats are unchanged
 * and runtime/agy-bridge.mjs (whose stdout is the ACP data plane) is never touched.
 */
import type { HostHealthTransition } from "./host-health.ts";
import type { AutoContinueEvent, OpenRetryEvent } from "./runtime-broker.ts";
import type { ElectionDecision } from "./election.ts";

export type PluginLogChannel = "info" | "warn" | "error";

/**
 * Election lines are decision/sampling telemetry: keep, switch, wait/cooldown, prefetch and
 * exhausted-wait are all expected neutral outcomes, never operational failures.
 */
export function electionLogChannel(_decision?: Pick<ElectionDecision, "action" | "pressure" | "targetAccountId"> | Record<string, unknown>): PluginLogChannel {
  return "info";
}

/** auto-continue bridge control events: only abort, breaker and error settlement are warnings/errors. */
export function autoContinueLogChannel(event: Pick<AutoContinueEvent, "event" | "reason" | "result">): PluginLogChannel {
  switch (event.event) {
    case "abort":
      return "warn";
    case "breaker":
      return "error";
    case "stop":
      return event.reason === "breaker" ? "error" : "info";
    case "settle":
      return event.result === "error" ? "warn" : "info";
    default:
      // inner / backoff / dock / recovered / completed and any future neutral progress event.
      return "info";
  }
}

/** open-retry bridge control events: recovered/completed/retry are neutral progress, only failed warns. */
export function openRetryLogChannel(event: Pick<OpenRetryEvent, "event">): PluginLogChannel {
  return event.event === "failed" ? "warn" : "info";
}

/** Host observation health: entering host-degraded is a warning, leaving it is recovery info. */
export function hostHealthLogChannel(event: Pick<HostHealthTransition, "transition">): PluginLogChannel {
  return event.transition === "enter-degraded" ? "warn" : "info";
}
