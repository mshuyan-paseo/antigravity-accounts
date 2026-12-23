/**
 * 派单 152-B（R59/R60）：凭据依赖动作的统一守卫（服务端唯一接线于 index.server.ts control）。
 *
 * - Windows Session 0 / WinCred win32=1312 是环境阻塞，不是“操作失败”或普通偶发读取失败：
 *   只有服务端结构化状态 `session0-unavailable` 才触发本守卫；未登录/其他错误不套用固定提示。
 * - 守卫只在动作本身需要本机凭据且当前状态阻塞时，先以 force:true 实测一次（沿用 WinCredService
 *   原有读取路径；手动用户动作允许穿透退避，不需要用户重启或额外操作），成功则状态在服务内
 *   自动清零并放行；仍为 1312 才以同一中文原因拒绝；其他真实错误原样透传，由既有错误出口处理。
 * - 自动切号不经过本守卫的“实测放行”：调用方在 state 阻塞时直接跳过自动路径（见 index.server.ts）。
 */
import type { OperationInput } from "../shared/contracts.ts";
import { CREDENTIAL_SESSION0_MESSAGE, isSession0CredentialAccess, type CredentialAccessView } from "../shared/credential-access.ts";
import { WinCredError, type WinCredFailureCode } from "./wincred.ts";

export { CREDENTIAL_SESSION0_MESSAGE };

/** 需要读取/写入本机登录凭据或依赖其完成账号接入的 control 动作；其余动作不受 1312 阻塞。 */
const CREDENTIAL_DEPENDENT_ACTIONS: ReadonlySet<OperationInput["action"]> = new Set([
  "switch", // 写目标凭据并回读核验
  "retry", // 恢复事务先强制读取本机登录
  "remove", // 强制回读当前凭据以保护生效账号
  "authorize", // 添加账号：新授权最终必须写入 Windows 凭据库
  "submit-authorization", // 完成添加账号
  "complete-authorization", // 完成添加账号
  "skip-recovery", // 强制读取凭据核验后才允许解锁
  "reload-session", // 重载依赖凭据的会话并强制回读核验
]);

/** 仅凭据相关动作可能被守卫拦截；关闭自动切号、刷新额度、取消授权/切换、重试续跑始终允许。 */
export function requiresCredentialAccess(action: OperationInput["action"]): boolean {
  return CREDENTIAL_DEPENDENT_ACTIONS.has(action);
}

export function isCredentialSession0Blocked(view: CredentialAccessView | undefined | null): boolean {
  return isSession0CredentialAccess(view);
}

function isSession0WinCredError(error: unknown): boolean {
  return error instanceof WinCredError &&
    error.code === ("SESSION0_UNAVAILABLE" as WinCredFailureCode) &&
    error.win32Code === 1312;
}

/**
 * 服务端动作守卫：阻塞状态下对凭据动作强制实测；成功自动解除并返回，仍为 1312 抛固定原文，
 * 其他错误保持原对象/原消息抛出（绝不套用 1312 提示）。非凭据动作或未阻塞时零探测直接放行。
 */
export async function guardCredentialDependentAction(
  action: OperationInput["action"],
  state: CredentialAccessView | undefined | null,
  probe: () => Promise<unknown>,
): Promise<void> {
  if (!requiresCredentialAccess(action) || !isCredentialSession0Blocked(state)) return;
  try {
    await probe();
  } catch (error) {
    if (isSession0WinCredError(error)) throw new Error(CREDENTIAL_SESSION0_MESSAGE);
    throw error;
  }
}

/** control 外层 catch 的统一映射：任何竞态下冒出的结构化 1312 都变成固定中文原因；其他错误返回 undefined。 */
export function credentialSession0Error(error: unknown): Error | undefined {
  return isSession0WinCredError(error) ? new Error(CREDENTIAL_SESSION0_MESSAGE) : undefined;
}
