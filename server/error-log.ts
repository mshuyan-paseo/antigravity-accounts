import { open } from "node:fs/promises";
import { join } from "node:path";

/**
 * Sanitized tail of the managed server's own `data/logs/error.log` (P1-B diagnostics).
 * The read is bounded: only the last ERROR_LOG_TAIL_MAX_BYTES bytes are ever read, never
 * the whole file. Lines are sanitized (emails, tokens, Authorization, cookies, public IPs)
 * before they can reach the UI or daemon logs.
 */
export const ERROR_LOG_TAIL_MAX_BYTES = 64 * 1024;
export const ERROR_LOG_TAIL_MAX_LINES = 20;
export const ERROR_LOG_LINE_MAX_CHARS = 400;

/** Mask email addresses anywhere in a log/diagnostic text. */
export function maskEmails(text: string): string {
  return text.replace(/[^\s<>"',;]+@[^\s<>"',;]+\.[^\s<>"',;]+/g, "[email-redacted]");
}

const SECRET_KEY_PATTERN =
  /\b(access_token|refresh_token|id_token|token|api_key|apikey|api-key|client_secret|password|passwd|secret|session_key|sessionkey|key)\b(["']?\s*[:=]\s*["']?)[^\s,;"'&<>}]+/gi;

/**
 * Redact credential-shaped content from server log lines while keeping timestamps,
 * error categories, codes, account UUIDs and the plugin's own `email#<hash>` identifiers.
 */
export function sanitizeLogText(text: string): string {
  let out = maskEmails(text);
  // Authorization header (with or without a Bearer scheme) and standalone Bearer tokens.
  out = out.replace(/\b(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;"']+/gi, "$1[redacted]");
  out = out.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]");
  // Cookie headers: the whole value is credential material.
  out = out.replace(/\b(cookie|set-cookie)\s*[:=]\s*[^\r\n]*/gi, "$1: [redacted]");
  // key=value / key: value / "key": "value" secret assignments.
  out = out.replace(SECRET_KEY_PATTERN, "$1$2[redacted]");
  // Google OAuth access tokens and JWTs.
  out = out.replace(/\bya29\.[A-Za-z0-9._-]+/g, "[token-redacted]");
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[jwt-redacted]");
  // Public IPv4 addresses (exit IPs in ACL pages); loopback stays useful for diagnostics.
  out = out.replace(/\b(?!127\.0\.0\.1\b)(?:\d{1,3}\.){3}\d{1,3}\b/g, "[ip-redacted]");
  return out;
}

export interface ErrorLogTail {
  present: boolean;
  lines: string[];
}

/**
 * Read at most the last `maxBytes` bytes of `<dataDir>/logs/error.log`, keep the last
 * `maxLines` non-empty lines, sanitize each and cap its length. A missing or unreadable
 * file yields `{ present: false, lines: [] }` (the panel shows “无”).
 */
export async function readErrorLogTail(
  dataDir: string,
  options: { maxBytes?: number; maxLines?: number; lineMaxChars?: number } = {},
): Promise<ErrorLogTail> {
  const maxBytes = Math.max(1, options.maxBytes ?? ERROR_LOG_TAIL_MAX_BYTES);
  const maxLines = Math.max(1, options.maxLines ?? ERROR_LOG_TAIL_MAX_LINES);
  const lineMaxChars = Math.max(1, options.lineMaxChars ?? ERROR_LOG_LINE_MAX_CHARS);
  let handle;
  try {
    handle = await open(join(dataDir, "logs", "error.log"), "r");
  } catch {
    return { present: false, lines: [] };
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(Math.min(size - start, maxBytes));
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    let lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
    // A tail window that starts mid-file begins with a partial line: drop it.
    if (start > 0 && lines.length > 1) lines = lines.slice(1);
    lines = lines.filter((line) => line.trim() !== "").slice(-maxLines);
    return {
      present: true,
      lines: lines.map((line) => {
        const sanitized = sanitizeLogText(line);
        return sanitized.length > lineMaxChars ? sanitized.slice(0, lineMaxChars) + "…" : sanitized;
      }),
    };
  } catch {
    return { present: false, lines: [] };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
