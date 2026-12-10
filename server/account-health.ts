import { makeUnavailable, safeGoogleAccountUrl, type AccountUnavailability, type AccountUnavailabilityKind } from "../shared/account-health.ts";

type Diagnosis = { health?: AccountUnavailability; noLock?: boolean; hostAuthentication?: boolean; rateLimited?: boolean };
const codes: Record<AccountUnavailabilityKind, string> = {
  "validation-required": "VALIDATION_REQUIRED", "needs-auth": "AUTHORIZATION_REQUIRED", banned: "BANNED",
  restricted: "RESTRICTED",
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

/**
 * Source (b): explicit server-side account fields (accounts.json reason annotations such as
 * `disabled_reason` / `validation_blocked_reason` / `banned_reason` / `proxy_disabled_reason` /
 * `forbidden_reason`). These are trusted account-level annotations written by the managed
 * server, so text-pattern diagnosis stays appropriate here. HTTP status never participates.
 */
export function diagnoseAccountFieldText(text: string): Diagnosis {
  const bannedCode = bannedPattern.exec(text)?.[0];
  const validation = /(?:\bVALIDATION_REQUIRED\b|verify your account|requires validation|validation_url[\s"]*:[\s"]*https:)/i.test(text);
  const kind = bannedCode ? "banned"
    : validation ? "validation-required"
    : /\binvalid_grant\b|\bUNAUTHENTICATED\b|reauthoriz(?:e|ation)|authorization expired/i.test(text) ? "needs-auth"
    : /permission_denied|\bforbidden\b/i.test(text) ? "restricted"
    : undefined;
  if (!kind) return {};
  return { health: makeUnavailable(kind, { actionUrl: extractUrl(text, kind), bannedCode: safeBanCode(bannedCode) }) };
}

/**
 * Source (a): account-level conclusions from HTTP bodies / probe diagnostics require a
 * parseable structured error (Google API JSON or an embedded JSON object) carrying an
 * explicit account-level reason. Generic transport words ("forbidden", "permission_denied"),
 * HTML rejection pages (e.g. an enterprise UberProxy 403 page) and bare status codes are
 * observation failures, never account locks.
 */
const ACCOUNT_LEVEL_CODES: ReadonlyArray<{ kind: AccountUnavailabilityKind; pattern: RegExp }> = [
  { kind: "banned", pattern: /\b(?:ACCOUNT_BANNED|ACCOUNT_SUSPENDED|PERMANENTLY_BANNED|ACCOUNT_DISABLED|BANNED)\b/gi },
  { kind: "validation-required", pattern: /\bVALIDATION_REQUIRED\b/gi },
  { kind: "needs-auth", pattern: /\b(?:AUTHORIZATION_REQUIRED|UNAUTHENTICATED|invalid_grant)\b/gi },
];
const EVIDENCE_KEYS = new Set(["reason", "status", "code", "error"]);
const EVIDENCE_PRIORITY: readonly AccountUnavailabilityKind[] = ["banned", "validation-required", "needs-auth"];
/**
 * Markup by shape rather than by an allowlist of tag names (`<p>`, `</div>`, `<br/>`,
 * `<!doctype`, `<!--`, …). A tag that is missing from a name list would let a serialized
 * HTML/JS page pass as structured evidence; any tag shape rejects the value.
 */
const HTML_MARKUP = /<\/?[a-z][a-z0-9-]*(?:\s|\/?>)|<!/i;

/**
 * A code that directly follows a negation ("account is not banned", "no longer
 * ACCOUNT_SUSPENDED", "not permanently banned") states that the condition is absent and is
 * never evidence for it. Word boundaries already exclude prefixed forms such as "unbanned".
 */
const NEGATED_PREFIX =
  /\b(?:not|never|no\s+longer|isn'?t|wasn'?t|aren'?t|weren'?t|cannot|can'?t)\b(?:\s+(?:be|been|being|currently|ever|yet|permanently|temporarily))*\s*$/i;

/** First match of `pattern` in `text` that is not preceded by a negation. */
function firstAffirmedMatch(pattern: RegExp, text: string): RegExpExecArray | undefined {
  for (const match of text.matchAll(pattern)) {
    if (!NEGATED_PREFIX.test(text.slice(0, match.index ?? 0))) return match;
  }
  return undefined;
}

/** Bounded scan of JSON object candidates: the whole body plus embedded balanced objects. */
function* jsonCandidates(text: string): Generator<string> {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) yield trimmed;
  // A JSON literal embedded in an HTML document is still part of an HTML page, not a JSON error.
  if (trimmed.startsWith("<")) return;
  let attempts = 0;
  for (let i = 0; i < text.length && attempts < 32; i++) {
    if (text[i] !== "{") continue;
    attempts++;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(i, j + 1);
          if (candidate !== trimmed) yield candidate;
          break;
        }
      }
    }
  }
}

type StructuredEvidence = { kind: AccountUnavailabilityKind; bannedCode?: string };

function collectEvidence(value: unknown, depth: number, out: StructuredEvidence[]): void {
  if (depth > 6 || out.length >= 8 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectEvidence(item, depth + 1, out);
    return;
  }
  const record = value as Record<string, unknown>;
  if (record.banned === true) out.push({ kind: "banned" });
  for (const [key, val] of Object.entries(record)) {
    if (typeof val === "string" && EVIDENCE_KEYS.has(key.toLowerCase())) {
      // An HTML rejection page serialized into a JSON string field is still not structured evidence.
      if (HTML_MARKUP.test(val)) continue;
      for (const { kind, pattern } of ACCOUNT_LEVEL_CODES) {
        const match = firstAffirmedMatch(pattern, val);
        if (match) out.push({ kind, ...(kind === "banned" ? { bannedCode: safeBanCode(match[0]) } : {}) });
      }
    } else if (val && typeof val === "object") {
      collectEvidence(val, depth + 1, out);
    }
  }
}

function structuredAccountEvidence(text: string): StructuredEvidence | undefined {
  for (const candidate of jsonCandidates(text)) {
    let parsed: unknown;
    try { parsed = JSON.parse(candidate); } catch { continue; }
    const out: StructuredEvidence[] = [];
    collectEvidence(parsed, 0, out);
    for (const kind of EVIDENCE_PRIORITY) {
      const found = out.find((e) => e.kind === kind);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Only return fixed labels and validated URLs; never forward arbitrary backend strings.
 * Account locks require structured account-level evidence (see structuredAccountEvidence);
 * HTML / non-JSON bodies and 5xx never produce a lock.
 */
export function diagnoseBackendResponse(text: string, status?: number, accountScoped = true): Diagnosis {
  const noLock = /no active 403 or validation lock to clear/i.test(text);
  const hostAuthentication = /invalid api key|missing api key|invalid bearer|authentication required for admin/i.test(text);
  if (!accountScoped || hostAuthentication || noLock || status === 429 || status === 408 || status === 504) {
    return { noLock, hostAuthentication };
  }
  // A 5xx is an observation failure regardless of any text in the body.
  if (status !== undefined && status >= 500) return {};
  const evidence = structuredAccountEvidence(text);
  if (status === 403 && !evidence && /\bRESOURCE_EXHAUSTED\b|rate limit exceeded|cloud armor/i.test(text)) return { rateLimited: true };
  if (!evidence) return {};
  return { health: makeUnavailable(evidence.kind, { actionUrl: extractUrl(text, evidence.kind), bannedCode: evidence.bannedCode }) };
}

export function safeBackendReason(value: unknown, fallback: AccountUnavailabilityKind): string | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  const diagnosed = diagnoseAccountFieldText(value.slice(0, 8192)).health;
  return codes[diagnosed?.kind ?? fallback];
}

export function normalizedEpoch(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return;
  const epoch = value < 100_000_000_000 ? value * 1000 : value;
  return epoch <= 8_640_000_000_000_000 ? epoch : undefined;
}
