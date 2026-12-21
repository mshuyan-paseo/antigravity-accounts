import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import * as serverModule from "../index.server.ts";
import { BackendError } from "../server/managed-backend.ts";

/**
 * 派单 120-B（AG-04，cage 慢失败专项）：
 * 1. 普通完成回合/常规主动轮询遵循 respectReadBackoff: true（仅确诊 quota-error、未确认
 *    quota-notice 或显式 bypass 才允许绕过退避）。
 * 2. runTick 主动轮询向 fetchAccountQuota 注入有界 AbortSignal（18s），避免 EMPTY_QUOTA 慢失败
 *    阻塞串行控制面 54.5–95s。
 * 3. 长轮询返回后进入 evaluateAutoSwitch 前刷新 sessionsCache。
 */

const mod = serverModule as unknown as Record<string, unknown>;
const indexSource = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");

test("AG-04-1: shouldRespectReadBackoffForActivePoll——仅确诊 quota-error/快速未确认 notice/bypass 绕过退避", () => {
  const fn = mod.shouldRespectReadBackoffForActivePoll as ((input: {
    forceBypassBackoff: boolean;
    hasConfirmedQuotaError: boolean;
    hasFastUnconfirmedNotice: boolean;
  }) => boolean) | undefined;
  assert.equal(typeof fn, "function", "必须导出 shouldRespectReadBackoffForActivePoll");
  assert.equal(fn!({ forceBypassBackoff: false, hasConfirmedQuotaError: false, hasFastUnconfirmedNotice: false }), true);
  assert.equal(fn!({ forceBypassBackoff: true, hasConfirmedQuotaError: false, hasFastUnconfirmedNotice: false }), false);
  assert.equal(fn!({ forceBypassBackoff: false, hasConfirmedQuotaError: true, hasFastUnconfirmedNotice: false }), false);
  assert.equal(fn!({ forceBypassBackoff: false, hasConfirmedQuotaError: false, hasFastUnconfirmedNotice: true }), false);
  assert.equal(mod.ACTIVE_POLL_TIMEOUT_MS, 18_000, "主动轮询有界超时应为 18_000ms");
});

test("AG-04-2: runBoundedActivePoll 有界 AbortSignal 取消慢失败并清理定时器，且区分 read backoff 跳过", { timeout: 5_000 }, async () => {
  const fn = mod.runBoundedActivePoll as ((
    fetchQuota: (signal: AbortSignal, respectReadBackoff: boolean) => Promise<unknown>,
    options: { timeoutMs?: number; respectReadBackoff: boolean; outerSignal?: AbortSignal },
  ) => Promise<{ ok: boolean; skippedByBackoff: boolean }>) | undefined;
  assert.equal(typeof fn, "function", "必须导出 runBoundedActivePoll");

  let observedAborted = false;
  let observedRespect: boolean | undefined;
  const started = performance.now();
  const slowRes = await fn!(
    (signal, respect) => {
      observedRespect = respect;
      return new Promise((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("late")), 2_000);
        signal.addEventListener("abort", () => {
          observedAborted = true;
          clearTimeout(timer);
          reject(new BackendError("TIMEOUT", { temporary: true }));
        }, { once: true });
      });
    },
    { timeoutMs: 120, respectReadBackoff: true },
  );
  const elapsed = performance.now() - started;
  assert.deepEqual(slowRes, { ok: false, skippedByBackoff: false });
  assert.equal(observedAborted, true, "超时必须触发 AbortSignal");
  assert.equal(observedRespect, true);
  assert.ok(elapsed < 450, `有界超时必须快速返回，实际 ${Math.round(elapsed)}ms`);

  const skippedRes = await fn!(
    async () => { throw new BackendError("UNAVAILABLE", { temporary: true, detail: "read backoff" }); },
    { timeoutMs: 500, respectReadBackoff: true },
  );
  assert.deepEqual(skippedRes, { ok: false, skippedByBackoff: true }, "命中 read backoff 应标记 skippedByBackoff 不虚增失败计数");

  const okRes = await fn!(async () => ({}), { timeoutMs: 500, respectReadBackoff: true });
  assert.deepEqual(okRes, { ok: true, skippedByBackoff: false });
});

test("AG-04-3 wiring: 普通回合遵循退避，runTick 使用有界 AbortSignal 并在长轮询后刷新 sessionsCache", () => {
  const hookStart = indexSource.indexOf('server.addHook("agent.turn.after"');
  const hookEnd = indexSource.indexOf("let launchReconcileCache", hookStart);
  assert.ok(hookStart >= 0 && hookEnd > hookStart);
  const hookBody = indexSource.slice(hookStart, hookEnd);
  assert.match(hookBody, /forceActivePollBypassBackoff\s*=\s*true/, "quota-error / quota-notice 显式置 bypass");
  const normalBranch = hookBody.slice(hookBody.indexOf("else if (stateStore.current.autoSwitchEnabled"));
  assert.ok(!normalBranch.includes("forceActivePollBypassBackoff = true"), "普通完成回合不得置 bypass");
  assert.match(normalBranch, /quotaStore\.readFailure\(/, "普通完成回合须尊重 readFailure 退避窗");

  const pollStart = indexSource.indexOf("if (dueForPoll)");
  assert.ok(pollStart >= 0);
  const evalCall = indexSource.indexOf("evaluateAutoSwitch(activeAccount.id", pollStart);
  assert.ok(evalCall > pollStart);
  const pollSlice = indexSource.slice(pollStart, evalCall);
  assert.match(pollSlice, /runBoundedActivePoll\(/, "runTick 须经 runBoundedActivePoll 注入有界 AbortSignal");
  assert.match(pollSlice, /ACTIVE_POLL_TIMEOUT_MS/, "runTick 须使用 ACTIVE_POLL_TIMEOUT_MS");
  assert.match(pollSlice, /respectReadBackoff/, "runTick 须传递 respectReadBackoff");
  assert.match(pollSlice, /if \(didActivePoll && !disposed\)[\s\S]*?listAntigravitySessions\(\)/, "长轮询返回后须在 evaluateAutoSwitch 前刷新 sessionsCache");
});
