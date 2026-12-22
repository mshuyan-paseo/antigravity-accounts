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

/**
 * 路径遮罩统一扫描器（派单 140-A 补充，与 MFO/RWS/SW 139 横扫及 dsh-orchestrator 同语义，
 * 自包含零依赖；母版 local-daemon-connection.ts 同步文件不改）：
 * - 绝对路径起点：file://、UNC/\\?\（双反斜杠）、盘符（正反斜杠，排除 URL 协议头）、
 *   POSIX 绝对路径（至少两段，排除 MIME/相对斜杠/URL）。
 * - 引号内整段遮罩（fs 错误形状 `open '<path>'`，路径可含空格/中文）。
 * - 无引号路径跨空格延伸：后续段含路径分隔符/带扩展名文件名/中文目录名即连同空格一并遮掉，
 *   遇普通词（now/failed/ENOENT 等）、明确分隔符、URL 协议头或行尾停止；宁多遮不漏。
 * - 全角标点（，。；：！？、）与 ASCII 逗号/分号/引号/尖括号/竖线为硬边界，路径后引导散文保留。
 * - 先脱敏后截断；占位符不可能再次匹配（幂等）。
 * mode="home"：仅遮主目录类（当前 home + 其他用户 X:\Users\<name>、/home/<name>、/Users/<name>，
 *   含 file:// 与 \\?\ 形态），非主目录绝对路径保留用于排障（日志级）。
 * mode="all"：全部绝对路径遮罩（显示级）。主目录类占位 `~`，其余 `[路径已隐藏]`。
 * `maskEmails` 语义保持不变（notifications 部分掩码与 account-provider 审计标识依赖原语义）。
 */
const PATH_PLACEHOLDER = "[路径已隐藏]";
const PATH_BOUNDARY = String.raw`\s'"<>|，。；：！？、`;
const ABS_PATH_SOURCE = String.raw`file:\/\/[^${PATH_BOUNDARY}]+|\\\\[^${PATH_BOUNDARY}]+|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^${PATH_BOUNDARY}]*|(?<![\/:\w])\/[A-Za-z0-9._~\-一-鿿]+(?:\/[^${PATH_BOUNDARY}]*)+`;
const QUOTED_ABS_PATH_RE = /(['"])(file:\/\/[^'"]*|\\\\[^'"]*|[A-Za-z]:[\\/][^'"]*|\/[^'"]*)\1/g;
const PATH_SEGMENT_RE = /^[^\s,;:!?()[\]{}"'<>|，。；：！？、（）【】《》]+/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

function looksLikePathContinuation(segment: string): boolean {
  if (URL_SCHEME_RE.test(segment)) return false;
  return /[\\/]/.test(segment) || /\.[A-Za-z0-9]{1,10}/.test(segment) || /[一-鿿]/.test(segment);
}

function isHomeClassPath(span: string, home: string): boolean {
  const normalizedHome = home.replace(/[\\/]+$/, "").replace(/\//g, "\\");
  const normalizedSpan = span.replace(/\//g, "\\");
  if (normalizedHome) {
    const winStyle = /^[A-Za-z]:\\/.test(normalizedHome) || process.platform === "win32";
    const a = winStyle ? normalizedSpan.toLowerCase() : normalizedSpan;
    const b = winStyle ? normalizedHome.toLowerCase() : normalizedHome;
    if (a === b || a.startsWith(b + "\\")) return true;
  }
  return /[\\/]Users[\\/]/i.test(span) || /\/home\//.test(span) || /\/Users\//.test(span);
}

function redactPathsCore(text: string, homeDir: string | undefined, mode: "home" | "all"): string {
  const home = (homeDir ?? homedir()).replace(/[\\/]+$/, "");
  let out = text.replace(QUOTED_ABS_PATH_RE, (match, quote: string, content: string) => {
    const homeClass = isHomeClassPath(content, home);
    if (mode === "home" && !homeClass) return match;
    return quote + (homeClass ? "~" : PATH_PLACEHOLDER) + quote;
  });
  const startRe = new RegExp(ABS_PATH_SOURCE, "g");
  let result = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = startRe.exec(out)) !== null) {
    const start = match.index;
    let end = start + match[0].length;
    for (;;) {
      const rest = out.slice(end);
      const spaces = /^ +/.exec(rest);
      if (!spaces) break;
      const segment = PATH_SEGMENT_RE.exec(rest.slice(spaces[0].length));
      if (!segment || !looksLikePathContinuation(segment[0])) break;
      end += spaces[0].length + segment[0].length;
    }
    const span = out.slice(start, end);
    const homeClass = isHomeClassPath(span, home);
    if (mode === "home" && !homeClass) {
      startRe.lastIndex = end;
      continue;
    }
    result += out.slice(last, start) + (homeClass ? "~" : PATH_PLACEHOLDER);
    last = end;
    startRe.lastIndex = end;
  }
  return result + out.slice(last);
}

/** 日志级主目录脱敏（AG-R1 起，140-A 补充升级整段遮罩）：主目录类整段归一 ~，非主目录保留排障。 */
export function redactHomePath(text: string, homeDir?: string): string {
  return redactPathsCore(text, homeDir, "home");
}

/** 显示级全路径脱敏（140-A 补充）：全部绝对路径整段遮罩（主目录类 ~，其余 [路径已隐藏]）；幂等。 */
export function redactAbsolutePaths(text: string, homeDir?: string): string {
  return redactPathsCore(text, homeDir, "all");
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
  return redactCredentialsAndIp(out);
}

/**
 * 显示级漏斗（140-A 补充）：邮箱 + 全部绝对路径 + 凭据 + 公网 IP，先脱敏后由调用方限长。
 * 用于界面/工具返回/RPC 抛错与展示字段（含 error.log 面板展示行）。
 */
export function sanitizeDisplayText(text: string): string {
  return redactCredentialsAndIp(redactAbsolutePaths(maskEmails(text)));
}

function redactCredentialsAndIp(text: string): string {
  let out = text;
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
        // 140-A 补充：面板展示行属界面出口，显示级全路径遮罩（先脱敏后 400 限长）。
        const sanitized = sanitizeDisplayText(line);
        return sanitized.length > lineMaxChars ? sanitized.slice(0, lineMaxChars) + "…" : sanitized;
      }),
    };
  } catch {
    return { present: false, lines: [] };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
