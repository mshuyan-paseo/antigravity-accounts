import { makeUnavailable, safeGoogleAccountUrl, type AccountUnavailability, type AccountUnavailabilityKind } from "../shared/account-health.ts";

type Diagnosis = { health?: AccountUnavailability; noLock?: boolean; hostAuthentication?: boolean; rateLimited?: boolean };
const codes: Record<AccountUnavailabilityKind, string> = {
  "validation-required": "VALIDATION_REQUIRED", "needs-auth": "AUTHORIZATION_REQUIRED", banned: "BANNED",
  restricted: "RESTRICTED", "empty-quota": "EMPTY_QUOTA",
};

const bannedPattern = /\b(?:ACCOUNT_BANNED|ACCOUNT_SUSPENDED|PERMANENTLY_BANNED)\b|permanently banned|"banned"\s*:\s*true|^\s*"?BANNED"?\s*$/i;
export function safeBanCode(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const code = value.toUpperCase();
  return ["BANNED", "ACCOUNT_BANNED", "ACCOUNT_SUSPENDED", "PERMANENTLY_BANNED", "ACCOUNT_DISABLED"].includes(code) ? code : undefined;
}

function extractUrl(text: string, kind: AccountUnavailabilityKind): string | undefined {
  const normalized = text.replace(/\\(["/])/g, "$1");
  const key = kind === "banned" ? "ban_appeal_url|banAppealUrl|appeal_url" : "validation_url|validationUrl";
  const explicit = new RegExp('(?:' + key + ')["\\s]*[:=]["\\s]*([^"\\s<>]+)', "gi");
  for (const match of normalized.matchAll(explicit)) {
    const safe = safeGoogleAccountUrl(match[1]);
    if (safe) return safe;
  }
  if (kind !== "validation-required") return;
  for (const match of normalized.matchAll(/https:\/\/(?:accounts|myaccount)\.google\.com\/[^"'\s<>\\]+/gi)) {
    const safe = safeGoogleAccountUrl(match[0]);
    if (safe) return safe;
  }
}

/** Only return fixed labels and validated URLs; never forward arbitrary backend strings. */
export function diagnoseBackendResponse(text: string, status?: number, accountScoped = true): Diagnosis {
  const noLock = /no active 403 or validation lock to clear/i.test(text);
  const hostAuthentication = /invalid api key|missing api key|invalid bearer|authentication required for admin/i.test(text);
  if (!accountScoped || hostAuthentication || noLock || status === 429 || status === 408 || status === 504) {
    return { noLock, hostAuthentication };
  }
  const bannedCode = bannedPattern.exec(text)?.[0];
  const validation = /(?:\bVALIDATION_REQUIRED\b|verify your account|requires validation|validation_url[\s"]*:[\s"]*https:)/i.test(text);
  if (status === 403 && !bannedCode && !validation && /\bRESOURCE_EXHAUSTED\b|rate limit exceeded|cloud armor/i.test(text)) return { rateLimited: true };
  const kind = bannedCode ? "banned"
    : validation ? "validation-required"
    : /\binvalid_grant\b|\bUNAUTHENTICATED\b|reauthoriz(?:e|ation)|authorization expired/i.test(text) || status === 401 ? "needs-auth"
    : status === 403 || /permission_denied|\bforbidden\b/i.test(text) ? "restricted"
    : undefined;
  if (!kind) return {};
  return { health: makeUnavailable(kind, { actionUrl: extractUrl(text, kind), bannedCode: safeBanCode(bannedCode) }) };
}

export function safeBackendReason(value: unknown, fallback: AccountUnavailabilityKind): string | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  const diagnosed = diagnoseBackendResponse(value.slice(0, 8192)).health;
  return codes[diagnosed?.kind ?? fallback];
}

export function normalizedEpoch(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return;
  const epoch = value < 100_000_000_000 ? value * 1000 : value;
  return epoch <= 8_640_000_000_000_000 ? epoch : undefined;
}
