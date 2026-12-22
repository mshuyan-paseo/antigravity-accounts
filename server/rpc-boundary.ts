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
