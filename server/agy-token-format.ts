/**
 * account-provider v1 (P11): convert a managed backend account JSON into the exact
 * `antigravity-oauth-token` file payload that agy consumes.
 *
 * This is a faithful TS port of the two existing credential helpers' shared conversion:
 *   - runtime/WinCredHelper.cs `FormatAccountBytes` (lines 410-467) + helpers (469-509);
 *   - runtime/linux-cred-helper.py `format_account_bytes` (lines 149-207) + helpers (75-104).
 * Both helpers are byte-mirrors of each other; tests/account-provider.test.ts pins this port
 * against the python helper live (same input → same parsed payload) and against golden vectors
 * derived from the C# source. Read-only: never writes any credential store.
 */

export interface AgyTokenFile {
  token: {
    access_token: string;
    token_type: "Bearer";
    refresh_token: string;
    expiry: string;
    expires_in: number;
  };
  auth_method: "consumer";
  id_token_email: string;
  id_token?: string;
}

// Identical in WinCredHelper.cs:19-22 and linux-cred-helper.py:39.
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+=?^_~-]+@[A-Za-z0-9.-]+\.[A-Za-z0-9-]+$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key];
  return typeof value === "string" ? value : null;
}

function asBool(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] === true;
}

/** Mirrors TryAsLong / _try_as_long: finite integral number within safe integer range. */
function tryAsLong(obj: Record<string, unknown>, key: string): number | null {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (Math.trunc(value) !== value) return null;
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

function isValidEmail(value: string | null): value is string {
  return value !== null && value.length > 0 && value.length <= 254 && EMAIL_RE.test(value);
}

/**
 * Returns the agy token-file payload, or null when the account is not issuable
 * (unknown/mismatched id, invalid email, disabled/banned/validation-blocked, missing or
 * inconsistent token material) — exactly the rejection set of both helpers.
 */
export function formatAgyTokenFile(rawJson: string, expectedId: string): AgyTokenFile | null {
  let account: Record<string, unknown> | null;
  try {
    account = asRecord(JSON.parse(rawJson.replace(/^\uFEFF/, "")));
  } catch {
    return null;
  }
  if (!account) return null;
  if (asString(account, "id") !== expectedId) return null;
  const email = asString(account, "email");
  if (!isValidEmail(email)) return null;
  if (asBool(account, "disabled") || asBool(account, "banned") || asBool(account, "validation_blocked")) return null;

  const token = asRecord(account.token);
  if (!token) return null;
  const tokenEmail = asString(token, "email");
  if (tokenEmail && tokenEmail.toLowerCase() !== email.toLowerCase()) return null;
  const accessToken = asString(token, "access_token");
  const refreshToken = asString(token, "refresh_token");
  if (!accessToken || !refreshToken) return null;

  let seconds = tryAsLong(token, "expiry_timestamp");
  if (seconds === null) return null;
  if (seconds > 10000000000) seconds = Math.floor(seconds / 1000);
  // O4 (R1 review): year-9999 upper bound applied AFTER the millisecond heuristic,
  // mirroring WinCredHelper.cs (DateTimeOffset.FromUnixTimeSeconds throws beyond
  // 253402300799 = 9999-12-31T23:59:59Z, caught -> null) and linux-cred-helper.py
  // (datetime.fromtimestamp OverflowError/OSError/ValueError -> None on Linux).
  // Without it, Date would emit "+010000-..." / "+011476-..." expiries both helpers
  // reject. On Windows the python CRT rejects even earlier (~year 3001); this port
  // follows the C# semantics there (see the platform note in the parity tests).
  if (seconds <= 0 || seconds > 253402300799) return null;
  let expiry: string;
  try {
    // C# "yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'" / python "%Y-%m-%dT%H:%M:%S.%fZ":
    // six fractional digits; the input is whole seconds, so the last three are always 0.
    expiry = new Date(seconds * 1000).toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
  } catch {
    return null;
  }

  const payload: AgyTokenFile = {
    token: {
      access_token: accessToken,
      token_type: "Bearer",
      refresh_token: refreshToken,
      expiry,
      expires_in: 3599,
    },
    auth_method: "consumer",
    id_token_email: email,
  };
  if ("id_token" in token && token.id_token !== null) {
    const idToken = asString(token, "id_token");
    if (idToken === null) return null;
    payload.id_token = idToken;
  }
  return payload;
}
