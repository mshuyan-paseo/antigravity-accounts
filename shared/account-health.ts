/**
 * Real account locks only. A failed quota READ (empty groups, timeout, 5xx, rate limit) is an
 * observation failure, NOT an account lock: it must never enter `unavailability`, never gate
 * monitoring/election, and never remove the account from candidates on its own.
 */
export const accountUnavailabilityKinds = ["validation-required", "needs-auth", "banned", "restricted"] as const;
export type AccountUnavailabilityKind = typeof accountUnavailabilityKinds[number];
export type AccountUnavailability = {
  kind: AccountUnavailabilityKind;
  reason: string;
  guidance?: string;
  actionUrl?: string;
  blockedUntil?: number;
  bannedCode?: string;
};

export const accountHealthLabels: Record<AccountUnavailabilityKind, string> = {
  "validation-required": "需人工验证", "needs-auth": "需重新授权", banned: "已封禁",
  restricted: "账号受限",
};
const reasons: Record<AccountUnavailabilityKind, string> = {
  "validation-required": "Google 要求人工验证此账号。",
  "needs-auth": "此账号登录授权失效或已被禁用。",
  banned: "Google 已封禁此账号。",
  restricted: "此账号或其额度读取受到限制。",
};
const guidance: Record<AccountUnavailabilityKind, string> = {
  "validation-required": "在 Google 完成人工验证后，重新检测此账号。",
  "needs-auth": "重新授权此账号后，再读取额度。",
  banned: "如可申诉，请先向 Google 申诉，再重新检测。",
  restricted: "可以重新检测，或者重新授权此账号。",
};

/** Transient quota-read failures: tracked separately, auto-retried, account stays monitored. */
export const readFailureKinds = ["empty-quota", "timeout", "rate-limited", "temporary-network", "read-failed"] as const;
export type ReadFailureKind = typeof readFailureKinds[number];
export const readFailureLabels: Record<ReadFailureKind, string> = {
  "empty-quota": "读取返回空额度组",
  timeout: "读取超时",
  "rate-limited": "读取被限流",
  "temporary-network": "账号服务暂时不可用",
  "read-failed": "读取失败",
};
export const READ_FAILURE_GUIDANCE = "读取暂时失败，自动重试中；账号仍参与监控与切号。";

/** Do not allow client/host parameters that directly contain credentials or control characters. */
export function safeGoogleAccountUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.length || raw.length > 4096 || !/^https:\/\//i.test(raw)) return;
  if (raw.slice(8).split(/[/?#]/, 1)[0]?.includes("@")) return;
  let decoded = raw;
  for (let depth = 0; depth < 3; depth++) {
    if (/[\u0000-\u0020\u007f\\]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(decoded) ||
        /[?&#;](?:access_token|refresh_token|id_token|token|oauth_token|client_secret|password|cookie|authorization|code)=/i.test(decoded)) return;
    // Spaces in an encoded continuation are harmless, but not literal whitespace in the URL.
    try {
      const next = decodeURIComponent(decoded).replace(/ /g, "%20");
      if (next === decoded) break;
      decoded = next;
    } catch {
      return;
    }
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*google\.com$/i.test(url.hostname)) return;
    return raw;
  } catch {
    return;
  }
}

export function makeUnavailable(kind: AccountUnavailabilityKind, extras: {
  actionUrl?: string; blockedUntil?: number; bannedCode?: string;
} = {}): AccountUnavailability {
  const actionUrl = safeGoogleAccountUrl(extras.actionUrl);
  return { kind, reason: reasons[kind], guidance: guidance[kind],
    ...(actionUrl ? { actionUrl } : {}),
    ...(extras.blockedUntil !== undefined ? { blockedUntil: extras.blockedUntil } : {}),
    ...(extras.bannedCode ? { bannedCode: extras.bannedCode } : {}) };
}

export function displayedUnavailability(account?: { needsAuth?: boolean; unavailability?: AccountUnavailability }): AccountUnavailability | undefined {
  return account?.unavailability ?? (account?.needsAuth ? makeUnavailable("needs-auth") : undefined);
}
