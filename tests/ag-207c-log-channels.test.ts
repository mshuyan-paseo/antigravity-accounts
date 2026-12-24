// 派单 207-C / AG-07：成功/中性遥测走 console.info（stdout），仅失败/中止/熔断走 warn/error。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";

const loadTelemetry = () => import("../server/telemetry-channel.ts");

test("AG-207C/AG-07: election/prefetch/recovered/completed neutral telemetry maps to info while failed/abort/breaker map to warn/error", async () => {
  const mod = await loadTelemetry() as unknown as {
    electionLogChannel?: (decision?: Record<string, unknown>) => string;
    autoContinueLogChannel?: (event: Record<string, unknown>) => string;
    openRetryLogChannel?: (event: Record<string, unknown>) => string;
    hostHealthLogChannel?: (event: Record<string, unknown>) => string;
  };
  assert.equal(typeof mod.electionLogChannel, "function");
  assert.equal(typeof mod.autoContinueLogChannel, "function");
  assert.equal(typeof mod.openRetryLogChannel, "function");
  assert.equal(typeof mod.hostHealthLogChannel, "function");
  const { electionLogChannel, autoContinueLogChannel, openRetryLogChannel, hostHealthLogChannel } = mod as Required<typeof mod>;
  for (const action of ["keep", "switch", "wait"]) {
    assert.equal(electionLogChannel({ action, pressure: action === "wait" ? "exhausted" : "ok", reasonCode: action === "keep" ? "prefetch-only" : "highest-5h-among-max-weekly" }), "info", `election ${action} is neutral/success telemetry`);
  }
  assert.equal(electionLogChannel(), "info", "background prefetch/keep sampling summaries are info");

  // auto-continue: neutral progress/backoff/dock and successful completion are info.
  for (const event of ["inner", "backoff", "dock", "recovered", "completed"]) {
    assert.equal(autoContinueLogChannel({ event }), "info", `auto-continue ${event}`);
  }
  assert.equal(autoContinueLogChannel({ event: "stop", reason: "max-per-turn" }), "info");
  assert.equal(autoContinueLogChannel({ event: "settle", result: "end_turn" }), "info");
  // Only abort / circuit breaker / error settlement use warn/error.
  assert.equal(autoContinueLogChannel({ event: "abort", reason: "cancelled" }), "warn");
  assert.equal(autoContinueLogChannel({ event: "breaker" }), "error");
  assert.equal(autoContinueLogChannel({ event: "stop", reason: "breaker" }), "error");
  assert.equal(autoContinueLogChannel({ event: "settle", result: "error" }), "warn");

  // open-retry: recovery/completion are info, final failure is warn.
  for (const event of ["retry", "recovered", "completed"]) {
    assert.equal(openRetryLogChannel({ event }), "info", `open-retry ${event}`);
  }
  assert.equal(openRetryLogChannel({ event: "failed", retryable: true, reason: "timeout" }), "warn");
  assert.equal(openRetryLogChannel({ event: "failed", retryable: false, reason: "invalid-config" }), "warn");

  // host health: entering degraded is a warning, leaving degraded is a recovery info.
  assert.equal(hostHealthLogChannel({ transition: "enter-degraded" }), "warn");
  assert.equal(hostHealthLogChannel({ transition: "exit-degraded" }), "info");
});

test("AG-207C/AG-07 wiring: index.server emits neutral telemetry via console.info and only failures via warn/error", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
  const importLine = source.split(/\r?\n/).find((line) => line.includes('from "./server/telemetry-channel.ts"'));
  assert.ok(importLine, "index must import the shared telemetry channel classifiers");
  for (const symbol of ["autoContinueLogChannel", "electionLogChannel", "openRetryLogChannel", "hostHealthLogChannel"]) {
    assert.ok(importLine!.includes(symbol), `index import must include ${symbol}`);
  }

  const funnelStart = source.indexOf("function emitElectionLog(");
  assert.ok(funnelStart >= 0);
  const funnelEnd = source.indexOf("\n  }", funnelStart);
  const funnel = source.slice(funnelStart, funnelEnd);
  assert.match(funnel, /emitPluginLog\(electionLogChannel\(decision\), electionLogLine\(summary, reasonCode\)\)/, "election/prefetch lines are routed by the graded helper with the legacy byte format unchanged");
  assert.doesNotMatch(funnel, /console\.warn\(/, "no election line may call stderr warn directly anymore");

  const autoStart = source.indexOf("onAutoContinueEvent:");
  assert.ok(autoStart >= 0);
  const auto = source.slice(autoStart, source.indexOf("},", autoStart));
  assert.match(auto, /autoContinueLogChannel\(event\)/, "auto-continue event level is decided by the classifier");
  assert.doesNotMatch(auto, /console\.warn\(/, "auto-continue must not hard-code warn");

  const retryStart = source.indexOf("onOpenRetryEvent:");
  assert.ok(retryStart >= 0);
  const retry = source.slice(retryStart, source.indexOf("},", retryStart));
  assert.match(retry, /openRetryLogChannel\(event\)/, "open-retry event level is decided by the classifier");
  assert.doesNotMatch(retry, /console\.warn\(/, "open-retry must not hard-code warn");

  const healthStart = source.indexOf("onHostHealthChange:");
  assert.ok(healthStart >= 0);
  const health = source.slice(healthStart, healthStart + 220);
  assert.match(health, /hostHealthLogChannel\(event\)/, "host health exit recovery is info, enter degraded warn");
  assert.doesNotMatch(health, /console\.warn\(hostHealthLogLine/, "host health must not hard-code warn");

  assert.doesNotMatch(source, /console\.warn\("\[antigravity-accounts\] auto-continue "/, "no direct warn for neutral auto-continue events");
  assert.doesNotMatch(source, /console\.warn\("\[antigravity-accounts\] open-retry "/, "no direct warn for neutral open-retry events");
  // The shared logger helper maps info to console.info and never uses stdout for runtime/agy-bridge.mjs ACP data.
  assert.match(source, /function emitPluginLog\([\s\S]{0,400}?console\.info\(line\)/, "info channel must be console.info (stdout)");
});
