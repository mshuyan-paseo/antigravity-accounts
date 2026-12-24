import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactPaths, redactPrivateText } from "../shared/private-text-redaction.ts";

/**
 * Sanitized tail of the managed server's own `data/logs/error.log` (P1-B diagnostics).
 * The read is bounded: only the last ERROR_LOG_TAIL_MAX_BYTES bytes are ever read, never
 * the whole file. Lines are sanitized (emails, tokens, Authorization, cookies, public IPs)
 * before they can reach the UI or daemon logs.
 */
export const ERROR_LOG_TAIL_MAX_BYTES = 64 * 1024;
export const ERROR_LOG_TAIL_MAX_LINES = 20;
export const ERROR_LOG_LINE_MAX_CHARS = 400;

/**
 * Mask email addresses anywhere in a log/diagnostic text. This narrow legacy helper is kept
 * ONLY for notification/audit identifiers that intentionally mask emails without touching the
 * rest of the text; log/display exits use the shared redaction funnel below.
 */
export function maskEmails(text: string): string {
  // 144-A：声明为 sanitizer 的公开入口必须覆盖三类哨兵；交共享模块（路径/凭据/邮箱）后，
  // 邮箱仍保持本仓 [email-redacted] 占位。notifications.ts 的部分打码由独立函数保留。
  return redactPrivateText(String(text ?? ""), {
    mode: "all",
    homeDirs: [homedir()],
    redactEmails: true,
    emailPlaceholder: "[email-redacted]",
    credentialPlaceholder: "[redacted]",
  });
}

/**
 * 派单 144-A（AG02–AG04，audit-142-z1 §3.2）：路径/凭据/邮箱的唯一权威是
 * shared/private-text-redaction.ts，本仓不再自带路径或凭据正则。保留本仓既有特例：
 * - 日志级 mode="home"：主目录类整段归一 `~`，非主目录绝对路径保留排障；
 * - 显示级 mode="all"：全部绝对路径遮罩（主目录类 `~`，其余 `[路径已隐藏]`）；
 * - 邮箱 `[email-redacted]`、凭据 `[redacted]` 占位文字；
 * - 公网 IPv4 打码（127.0.0.1 保留）、Cookie/Authorization 整值隐藏由共享凭据规则完成，
 *   `email#<hash>` 审计标识与 UUID/ECONNREFUSED 等诊断形状保留。
 */
export function redactHomePath(text: string, homeDir?: string): string {
  return redactPaths(text, { mode: "home", homeDirs: [homeDir ?? homedir()] });
}

/** 显示级全路径脱敏：全部绝对路径整段遮罩（主目录类 `~`，其余 `[路径已隐藏]`）；幂等。 */
export function redactAbsolutePaths(text: string, homeDir?: string): string {
  return redactPaths(text, { mode: "all", homeDirs: [homeDir ?? homedir()] });
}

/**
 * 229-1/AG 声明式网络脱敏：日志级与显示级都遮所有合法 IPv4（母版只接受合法 0–255 octet，
 * 保留版本数/非 IP 数字串），精确 127.0.0.1 回环仍保留用于排障。maskEmails 不声明网络策略。
 */
const AG_NETWORK_REDACTION = {
  ipv4: "all",
  preserveLoopback: true,
  ipv4Placeholder: "[ip-redacted]",
} as const;

export interface TextRedactionLimit {
  maxLength?: number;
  truncationMarker?: string;
}

/** 日志级漏斗：主目录整段 `~` + 共享凭据/邮箱脱敏 + 声明式 IPv4 打码；可选 maxLength 由母版最后安全截断。 */
export function sanitizeLogText(text: string, limit: TextRedactionLimit = {}): string {
  return redactPrivateText(String(text ?? ""), {
    mode: "home",
    homeDirs: [homedir()],
    redactEmails: true,
    emailPlaceholder: "[email-redacted]",
    credentialPlaceholder: "[redacted]",
    network: AG_NETWORK_REDACTION,
    ...(limit.maxLength !== undefined ? { maxLength: limit.maxLength } : {}),
    ...(limit.truncationMarker !== undefined ? { truncationMarker: limit.truncationMarker } : {}),
  });
}

/** 显示级漏斗：全部绝对路径 + 凭据 + 邮箱 + 声明式 IPv4；用于界面/工具返回/RPC 抛错与展示字段。 */
export function sanitizeDisplayText(text: string, limit: TextRedactionLimit = {}): string {
  return redactPrivateText(String(text ?? ""), {
    mode: "all",
    homeDirs: [homedir()],
    redactEmails: true,
    emailPlaceholder: "[email-redacted]",
    credentialPlaceholder: "[redacted]",
    network: AG_NETWORK_REDACTION,
    ...(limit.maxLength !== undefined ? { maxLength: limit.maxLength } : {}),
    ...(limit.truncationMarker !== undefined ? { truncationMarker: limit.truncationMarker } : {}),
  });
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
        // 140-A 补充：面板展示行属界面出口，显示级全路径遮罩；229-1 起 400 限长由母版 maxLength 安全截断。
        return sanitizeDisplayText(line, { maxLength: lineMaxChars, truncationMarker: "…" });
      }),
    };
  } catch {
    return { present: false, lines: [] };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
