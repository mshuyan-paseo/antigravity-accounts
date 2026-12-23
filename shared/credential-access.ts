/**
 * 派单 152-B（R59/R60）：Windows 凭据读取状态的结构化契约与固定用户文案。
 * 只有 WinCred 助手明确返回 status=unavailable 且白名单诊断 win32=1312（ERROR_NOT_FOUND 之外的
 * “无桌面会话无法访问凭据管理器”）时，服务端才产出这里的状态；未登录（null）与偶发读取失败
 * 均不得套用。文案是产品要求的唯一权威原文，服务端拒绝原因、客户端提示与测试共用同一常量。
 */
export const CREDENTIAL_SESSION0_MESSAGE = "Paseo 正运行在没有桌面的后台会话，Windows 不允许读取登录凭据。请在这台电脑的桌面上退出并重新打开 Paseo。";
export const CREDENTIAL_SESSION0_WIN32 = 1312 as const;
export const CREDENTIAL_SESSION0_STATUS = "session0-unavailable" as const;

export type CredentialAccessView = {
  status: typeof CREDENTIAL_SESSION0_STATUS;
  win32Code: typeof CREDENTIAL_SESSION0_WIN32;
};

export function isSession0CredentialAccess(value: unknown): value is CredentialAccessView {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { status?: unknown; win32Code?: unknown };
  return candidate.status === CREDENTIAL_SESSION0_STATUS && candidate.win32Code === CREDENTIAL_SESSION0_WIN32;
}
