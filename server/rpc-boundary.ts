// 派单 140-A（AG-R1，audit-138-z1）：RPC 注册边界的统一脱敏收口（与 dsh-orchestrator 同型）。
//
// 宿主透传契约（第一手源码：Paseo 0.22.2 app.asar 内
// node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js:19-21/:850）：
// describeError 只取 error.message 原样经 {type:"error"} 发往客户端。resumeQuotaTurns 等
// handler 内 stateStore.update 的原子写失败会原样重抛含主目录路径的 fs 错误（runtime-paths.ts
// renameAtomic 重试耗尽重抛），必须在离开注册边界前归一。control RPC 既有中文/路径守卫
// （index.server.ts 外层 catch）保留不动，包装对其为幂等无操作。
//
// 边界收口规则：取消类错误原样透传（不得变成普通失败）；保留错误 name/code 与固定文案；
// 绝不改写 store 内部原始错误对象（供程序判断）；功能数据不经本模块。
//
// 派单 143-A AG01（audit-142-z1 必修）：宿主 0.22.2 plugin-process.js:112-118 对含 `event`
// 的契约转 registerSubscription；subscription-handlers.js:64-94 收到 Promise 后会在微任务里
// 解析，非清理函数即 close/abort。故订阅必须用**同步**包装原样返回清理函数，不得套 async。

import { sanitizeDisplayText } from "./error-log.ts";

/** 标记已走统一脱敏包装的 handler；契约测试据此让「新增 RPC 未走包装」自动变红。 */
export const RPC_BOUNDARY_MARKER = Symbol("antigravity-accounts.rpc-boundary-sanitized");

const CANCELLATION_NAMES = new Set(["AbortError", "CanceledError", "CancelledError"]);
const CANCELLATION_CODES = new Set(["ABORT_ERR", "ERR_CANCELED", "ECANCELLED"]);

/** 取消类错误判定：name/code 任一命中即视为取消（对齐 SDK toRequestAbortError）。 */
export function isCancellationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  if (typeof candidate.name === "string" && CANCELLATION_NAMES.has(candidate.name)) return true;
  if (typeof candidate.code === "string" && CANCELLATION_CODES.has(candidate.code.toUpperCase())) return true;
  return false;
}

/**
 * 边界抛错收口：取消类错误原样返回（保留对象身份）；其余错误返回脱敏副本（仓库漏斗
 * sanitizeLogText：邮箱+主目录+凭据+公网 IP，不截断），保留 name/code；文本未变化时
 * 返回原对象（保留错误类身份与固定文案）。
 */
export function sanitizeRpcError(error: unknown): unknown {
  if (isCancellationError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  const clean = sanitizeDisplayText(message);
  if (!(error instanceof Error)) return new Error(clean);
  if (clean === message) return error;
  const wrapped = new Error(clean);
  wrapped.name = error.name;
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== undefined) (wrapped as NodeJS.ErrnoException).code = code;
  return wrapped;
}

type AnyHandler = (input: any, context: any) => any;

/**
 * 统一包装 RPC handler：抛错经 sanitizeRpcError 收口后重抛；成功值原样透传。
 * 包装函数携带 RPC_BOUNDARY_MARKER，契约测试断言全部注册标记在位。
 */
export function wrapPluginHandler<H extends AnyHandler>(handler: H): H {
  const wrapped = async (input: any, context: any): Promise<unknown> => {
    try {
      return await handler(input, context);
    } catch (error) {
      throw sanitizeRpcError(error);
    }
  };
  (wrapped as unknown as Record<symbol, boolean>)[RPC_BOUNDARY_MARKER] = true;
  return wrapped as unknown as H;
}

/**
 * 订阅契约专用同步包装（派单 143-A AG01）：原样同步返回 handler 的返回值（清理函数/undefined），
 * 让真实宿主走 `typeof result === "function"` 的 adoptCleanup 分支，而不是 Promise 解析后的 close。
 * 同步抛错仍经 sanitizeRpcError 脱敏后同步重抛（保留取消类身份与 name/code）；不做 await、恒不返回 Promise。
 */
export function wrapPluginSubscription<H extends AnyHandler>(handler: H): H {
  const wrapped = function (this: unknown, input: any, context: any): any {
    try {
      return handler.call(this, input, context);
    } catch (error) {
      throw sanitizeRpcError(error);
    }
  };
  (wrapped as unknown as Record<symbol, boolean>)[RPC_BOUNDARY_MARKER] = true;
  return wrapped as unknown as H;
}

/**
 * 按契约种类选择包装（与宿主 plugin-process.js:112-118 的 `"event" in contract` 判别一致）：
 * 订阅（含 event）→ 同步包装；RPC → 既有 async 包装。所有注册经此单一入口，避免再次误包。
 */
export function wrapPluginContractHandler<H extends AnyHandler>(contract: object, handler: H): H {
  return ("event" in contract ? wrapPluginSubscription(handler) : wrapPluginHandler(handler)) as H;
}
