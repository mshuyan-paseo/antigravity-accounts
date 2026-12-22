import { open } from "node:fs/promises";
import { homedir } from "node:os";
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

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * AG-R1（派单 140-A，audit-138-z1）：主目录前缀归一为 `~`——与本仓已同步母版
 * `local-daemon-connection.ts` 的 `redactHomePaths`（S9，派单 137-M）同构复用，不改母版同步文件。
 * 当前用户 home（os.homedir()，可注入供确定性单测）Windows 风格大小写不敏感、`\`/`/` 互通、
 * 仅匹配完整前缀（后随分隔符或结尾，不误伤相似用户名）；其他用户 `X:\Users\<name>`、
 * `/home/<name>`、`/Users/<name>` 段同样安全脱敏。非 home 文本原样保留。
 * 注意：`maskEmails` 语义保持不变（notifications 的部分掩码与 account-provider 的审计标识
 * 依赖原语义）；主目录脱敏经本函数在漏斗内叠加，绝不改写 maskEmails 本身。
 */
export function redactHomePath(text: string, homeDir?: string): string {
  const home = (homeDir ?? homedir()).replace(/[\\/]+$/, "");
  let out = text;
  if (home) {
    const winStyle = /^[A-Za-z]:[\\/]/.test(home) || process.platform === "win32";
    const pattern = home.split(/[\\/]/).map(escapeRegExp).join("[\\\\/]");
    out = out.replace(new RegExp(pattern + "(?=[\\\\/]|$)", winStyle ? "gi" : "g"), "~");
  }
  return out
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s"'<>|]+(?=[\\/]|$)/gi, "~")
    .replace(/\/home\/[^/\s"'<>|]+(?=\/|$)/g, "~")
    .replace(/\/Users\/[^/\s"'<>|]+(?=\/|$)/g, "~");
}

const SECRET_KEY_PATTERN =
  /\b(access_token|refresh_token|id_token|token|api_key|apikey|api-key|client_secret|password|passwd|secret|session_key|sessionkey|key)\b(["']?\s*[:=]\s*["']?)[^\s,;"'&<>}]+/gi;

/**
 * Redact credential-shaped content from server log lines while keeping timestamps,
 * error categories, codes, account UUIDs and the plugin's own `email#<hash>` identifiers.
 */
export function sanitizeLogText(text: string): string {
  let out = maskEmails(text);
  // AG-R1：主目录脱敏并入漏斗（先脱敏，调用方再限长——readErrorLogTail 400 / 各出口 200/300）。
  out = redactHomePath(out);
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
 * Shape of a record written by the managed server's own logger, e.g.
 * `2026-12-10T16:28:36.866584900+08:00 ERROR antigravity_tools_lib::...: message`.
 * These records carry the error summary, the status code and the time.
 */
const LOG_RECORD_SHAPE =
  /^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?(?:\d{2})?)?\]?\s+\[?(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|FATAL|CRITICAL)\b/i;

export function isLogRecordLine(line: string): boolean {
  return LOG_RECORD_SHAPE.test(line);
}

/**
 * Choose at most `maxLines` lines worth showing out of the non-empty lines of the tail window.
 *
 * The managed server writes an upstream rejection page into error.log as a whole multi-line
 * HTML/JS document. Most of its lines carry no tag at all (indented script, bare braces), so
 * a plain "last N lines" window fills with page fragments and pushes out the logger records
 * that explain the failure. Logger records are therefore kept first; whatever slots remain go
 * to the most recent other lines (stack traces, page fragments). File order is preserved and
 * every chosen line is sanitized by the caller like before.
 */
export function selectErrorLogLines(lines: readonly string[], maxLines: number): string[] {
  if (lines.length <= maxLines) return lines.slice();
  const recordIndexes: number[] = [];
  lines.forEach((line, index) => {
    if (isLogRecordLine(line)) recordIndexes.push(index);
  });
  const keep = new Set<number>(recordIndexes.slice(-maxLines));
  for (let index = lines.length - 1; index >= 0 && keep.size < maxLines; index--) keep.add(index);
  return lines.filter((_, index) => keep.has(index));
}

/**
 * Read at most the last `maxBytes` bytes of `<dataDir>/logs/error.log`, keep at most
 * `maxLines` non-empty lines (logger records first, see selectErrorLogLines), sanitize each
 * and cap its length. A missing or unreadable file yields `{ present: false, lines: [] }`
 * (the panel shows “无”).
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
    lines = selectErrorLogLines(lines.filter((line) => line.trim() !== ""), maxLines);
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
