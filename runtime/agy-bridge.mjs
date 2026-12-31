import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { redactPrivateText } from './private-text-redaction.mjs';
import { setTimeout as delay } from 'node:timers/promises';

// R34（派单 106-C）：软额度提示（助手文本 + 正常 end_turn）必须同步转译为 JSON-RPC 错误，
// 让 Paseo 以 turn_failed 结算（lifecycle 落 error 并 raiseErrorAttention），灵动岛立即报
// 出错而非假已完成。-32042 为 JSON-RPC 服务端自定义码；data.source/kind 供守护层区分
// 转译的软额度通知与真实硬额度错误（后者保持原码直接确认）。消息只取 noticeText 末尾
// 提示行并经 redactDiagnostic 脱敏限长，绝不携带前置正文。
// 放置于文件头部且注释不含增补平面字符：check-log-sanitize 的朴素 masker 以 UTF-16 索引
// 操作 Array.from 结果，emoji 会造成索引错位；头部区域解析正确，不干扰其配对。
const QUOTA_NOTICE_ERROR_CODE = -32042;
function toQuotaNoticeErrorFrame(id, req) {
  const lines = String(req?.noticeText ?? '').trimEnd().split(/\r?\n/u);
  const rawNotice = lines.at(-1) ?? '';
  const redacted = redactDiagnostic(rawNotice);
  // 派单 144-A：共享路径扫描器对“无引号路径后直接跟散文”宁多遮不漏，可能连同 "quota limit"
  // 尾句一起隐藏；此时补回固定原因前缀，保证用户仍知道是额度上限而不是笼统错误。
  const prefix = redacted && /quota limit/i.test(rawNotice) && !/quota limit/i.test(redacted)
    ? 'Account quota limit reached. '
    : '';
  const limited = prefix ? redactDiagnostic(rawNotice, Math.max(0, 180 - prefix.length)) : redacted;
  const message = limited ? `${prefix}${limited}` : 'Account quota limit reached.';
  return {
    jsonrpc: '2.0',
    id,
    error: { code: QUOTA_NOTICE_ERROR_CODE, message, data: { source: 'agy-bridge', kind: 'quota-notice' } },
  };
}

const [directory, executable, ...args] = process.argv.slice(2);
const agentId = process.env.AGY_ACCOUNT_MANAGER_AGENT_ID || process.env.PASEO_AGENT_ID || null;
const isAcp = args.includes('acp');
const isWindows = process.platform === 'win32';
const BLOCKED_MSG = 'Antigravity 登录正在切换，消息未发送。';
const MAX_FRAME = 16 * 1024 * 1024;
const TOOL_DONE = new Set(['completed', 'failed', 'canceled', 'cancelled']);
const SESSION_OPEN = new Set(['session/new', 'session/load', 'session/resume', 'session/fork']);
const RECOVERY_METHODS = new Set(['session/load', 'session/resume']);
const SCOPED_QUOTA_CODES = new Set([
  'ACCOUNT_QUOTA_EXCEEDED', 'ACCOUNT_QUOTA_EXHAUSTED', 'MODEL_QUOTA_EXCEEDED', 'MODEL_QUOTA_EXHAUSTED',
]);
const ERROR_INFO_REASONS = new Set([...SCOPED_QUOTA_CODES, 'QUOTA_EXCEEDED', 'QUOTA_EXHAUSTED']);
const PASSIVE_UPDATES = new Set([
  'usage_update', 'config_option_update', 'available_commands_update', 'current_mode_update', 'session_info_update',
]);
// Tolerates wording/spacing variants and hour/minute-only reset durations (seconds optional).
// Covers the legacy "Individual quota reached" notice, the agy 1.5.31 soft-quota wording
// "You've reached your quota limit. Resets %s.", and the agy 1.6.x SCOPED variant
// "You've reached your %s quota limit. Resets %s." (a model/scope name fills %s; the optional
// bounded scope below matches both the unscoped and scoped forms). Reset spec may be a duration,
// a clock time or a date, with optional "in"/"at". Also covers the agy credits hard stop
// "Your AI credits balance is too low to continue." — the CLI's immediate turn message when plan
// quota is used up and the AI-credit balance cannot cover it (replaces the generic turn error).
// Binary evidence (agy 1.6.1, %LOCALAPPDATA%\agy\bin\agy.EXE, `agy --version` = 1.6.1):
//   "You've reached your quota limit. Resets %s."     @102388482
//   "You've reached your %s quota limit."             @102094462
//   "You've reached your %s quota limit. Resets %s."  @102482983
//   "Your AI credits balance is too low to continue." @102512250
// The TUI recovery-menu labels ("Quota limit reached", "Out of AI credits", "Upgrade to keep
// going") are interactive-only and never reach the ACP notice path, so they are deliberately
// NOT matched here. The final-line, blank-preceding-line and code-fence guards in isQuotaNotice
// still apply unchanged.
const NOTICE_RE = /^(?:\u26a0\uFE0F?\s*)?(?:Individual quota reached\.?(?:\s+Please upgrade your subscription to increase your limits\.?)?(?:\s+Resets in (?:\d{1,4}\s*h(?:\s*\d{1,2}\s*m)?(?:\s*\d{1,2}\s*s)?|\d{1,2}\s*m(?:\s*\d{1,2}\s*s)?|\d{1,2}\s*s)\.?)?|You['\u2019]ve reached your (?:[^\n]{1,60}? )?quota limit\.?(?:\s+Resets (?:in |at )?(?:\d{1,4}\s*h(?:\s*\d{1,2}\s*m)?(?:\s*\d{1,2}\s*s)?|\d{1,2}\s*m(?:\s*\d{1,2}\s*s)?|\d{1,2}\s*s|\d{1,2}:\d{2}(?::\d{2})?(?:\s*[APap]\.?[Mm]\.?)?|\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?)\.?)?|Your AI credits balance is too low to continue\.?)\s*$/iu;

const keyOf = (id) => `${typeof id}:${String(id)}`;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const upper = (v) => (typeof v === 'string' ? v.toUpperCase() : undefined);

// Windows env names are case-insensitive; a copied env keeps whatever case it had.
function readEnvIgnoreCase(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key] || undefined;
}

/**
 * Resolve the launcher executable. Paseo 0.20.3 passes the daemon-resolved absolute path in
 * both wrap mode and legacy config-override mode; a bare name (e.g. "agy") is still accepted
 * as a defensive fallback for older hosts and direct invocations. Bare names are found on
 * PATH the way cmd.exe / which would find them; the current directory is never searched.
 */
function resolveExecutablePath(name) {
  if (isAbsolute(name)) return name;
  if (name.includes('/') || name.includes('\\')) return resolve(name);
  if (isWindows) {
    const extensions = extname(name)
      ? ['']
      : (readEnvIgnoreCase(process.env, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    for (const dir of (readEnvIgnoreCase(process.env, 'PATH') ?? '').split(';').filter(Boolean)) {
      for (const extension of extensions) {
        const candidate = join(dir, name + extension);
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
      }
    }
  } else {
    for (const dir of (process.env.PATH ?? '').split(':').filter(Boolean)) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // Try next PATH entry.
      }
    }
  }
  throw new Error(`在 PATH 中找不到可执行文件 ${name}，请确认 Antigravity CLI 已安装并可在终端直接运行 agy。`);
}

// The cmd.exe metacharacters, as cross-spawn's lib/util/escape.js lists them.
const CMD_METACHARACTERS = /([()\][%!^"`<>&|;, *?])/g;
// A batch script also splits its arguments at `=` and tab.
const CMD_NEEDS_ESCAPE = /[()\][%!^"`<>&|;, *?=\t]/u;

// Mirrors @getpaseo/plugin server/process-internal/windows-command (qntm algorithm):
// quote for the program's own argv parser, then caret-escape every cmd.exe metacharacter.
function escapeCmdArgument(argument, twice) {
  const quoted = `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  const escaped = quoted.replace(CMD_METACHARACTERS, '^$1');
  return twice ? escaped.replace(CMD_METACHARACTERS, '^$1') : escaped;
}

function quoteWindowsCommand(command) {
  if (command.startsWith('"') && command.endsWith('"')) return command;
  if (command === '' || /[\s()!^"<>&|%;,=]/u.test(command)) return `"${command}"`;
  return command;
}

function windowsCommandLine(command, commandArgs, commandScript) {
  const escaped = commandArgs.map((argument) => {
    if (/[\r\n]/u.test(argument)) {
      throw new Error(`cmd.exe 无法传递含换行的参数给 ${command}`);
    }
    if (argument !== '' && !CMD_NEEDS_ESCAPE.test(argument)) return argument;
    return escapeCmdArgument(argument, commandScript && argument.includes('"'));
  });
  return `"${[quoteWindowsCommand(command), ...escaped].join(' ')}"`;
}

/**
 * Start the resolved executable. A Windows `.cmd`/`.bat` launcher (e.g. an npm-style agy
 * shim) cannot be spawned directly by Node; it runs through `cmd.exe /d /s /c "<line>"`
 * with the line passed verbatim, the same dialect Paseo itself uses.
 */
function spawnExecutable(resolvedPath, spawnArgs, options) {
  if (isWindows && /\.(cmd|bat)$/i.test(resolvedPath)) {
    const shell = readEnvIgnoreCase(process.env, 'ComSpec') ?? 'cmd.exe';
    const line = windowsCommandLine(resolvedPath, spawnArgs, true);
    return spawn(shell, ['/d', '/s', '/c', line], { ...options, windowsVerbatimArguments: true });
  }
  return spawn(resolvedPath, spawnArgs, options);
}

/** Fail fast with a clear error when wrap and a legacy config override stack two bridges. */
function assertNotNestedBridge() {
  const executableName = basename(executable ?? '').toLowerCase();
  const firstArg = typeof args[0] === 'string' ? args[0] : '';
  if (/^node(?:\.exe)?$/.test(executableName) && /agy-bridge\.mjs$/i.test(firstArg)) {
    throw new Error('检测到嵌套的 agy-bridge 启动（官方 wrap 与旧版 config.json 覆写叠加）。插件启动时会通过官方 config.patch 自动还原旧覆写；若仍出现，请检查 config.json 中 agents.providers 下是否残留旧 bridge 命令并查看插件日志（仅重启 daemon 不会清除已落盘的覆写）。');
  }
}

function output(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function readFrame(line) {
  if (line.length > MAX_FRAME) throw new Error('ACP frame too large');
  const frame = JSON.parse(line);
  if (!isObj(frame) || frame.jsonrpc !== '2.0') throw new Error('Unexpected ACP frame');
  return frame;
}

function isQuotaError(frame) {
  if (!isObj(frame) || Object.hasOwn(frame, 'method') || Object.hasOwn(frame, 'result')) return false;
  const err = isObj(frame.error) ? frame.error : null;
  if (!err || !Number.isInteger(err.code) || typeof err.message !== 'string') return false;
  const data = isObj(err.data) ? err.data : null;
  const nestedError = isObj(data?.error) ? data.error : null;
  for (const cand of [err, data, nestedError]) {
    if (!cand) continue;
    if ([cand.reason, cand.status, cand.code].some((v) => SCOPED_QUOTA_CODES.has(upper(v)))) return true;
    const msg = typeof cand.message === 'string'
      ? cand.message.trim().replace(/^(?:(?:429(?:\s+RESOURCE_EXHAUSTED)?|RESOURCE_EXHAUSTED)\s*:\s*)/i, '')
      : '';
    if (/^(?:Your (?:account|model) quota (?:has been |is )?(?:exhausted|exceeded)|You have exhausted your (?:account quota|model quota|quota on this model))\b/i.test(msg) ||
        /^You have exhausted your capacity on this model\.\s+Your quota will (?:be )?reset (?:after|at|in)\s+\S/i.test(msg) ||
        // agy 1.5.31 soft-quota wording + 1.6.x scoped variant (binary @102388482 / @102094462 /
        // @102482983: "You've reached your quota limit. Resets %s." and "You've reached your %s
        // quota limit. Resets %s." — a model/scope name fills %s).
        /^You['\u2019]ve reached your (?:[^\n]{1,60}? )?quota limit\b/i.test(msg) ||
        // agy credits hard stops (binary @102512250 personal balance; @103263493 org prepaid).
        /^Your AI credits balance is too low to continue\b/i.test(msg) ||
        /^Your organization is out of prepaid AI credits\b/i.test(msg) ||
        // Google's generic quota rejection, e.g. "Resource has been exhausted (e.g. check quota)."
        (/^Resource has been exhausted\b/i.test(msg) && /\bquota\b/i.test(msg)) ||
        /^Quota (?:exceeded|exhausted)\b/i.test(msg)) {
      return true;
    }
    if ([cand.status, cand.code].some((v) => upper(v) === 'RESOURCE_EXHAUSTED') && Array.isArray(cand.details)) {
      for (const detail of cand.details) {
        if (!isObj(detail)) continue;
        if (detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' && ERROR_INFO_REASONS.has(upper(detail.reason))) {
          return true;
        }
        if (detail['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure' && Array.isArray(detail.violations) &&
            detail.violations.some((v) => isObj(v) && ['subject', 'description', 'quotaMetric', 'quotaId'].some((k) => typeof v[k] === 'string' && v[k].trim()))) {
          return true;
        }
      }
    }
  }
  return false;
}

function isQuotaNotice(frame, req) {
  const text = req?.noticeText;
  if (!text || req.noticeExcluded || req.noticeOverflow || frame?.result?.stopReason !== 'end_turn') return false;
  const lines = text.trimEnd().split(/\r?\n/u);
  const last = lines.pop() ?? '';
  if (!NOTICE_RE.test(last) || (lines.length && lines.at(-1)?.trim())) return false;
  let fence = null;
  for (const line of lines) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (!match) continue;
    if (!fence) fence = match[1];
    else if (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = null;
  }
  return !fence;
}

function validConfigOptions(options) {
  if (!Array.isArray(options) || !options.length || options.length > 64) return undefined;
  let models = 0;
  const ids = new Set();
  for (const opt of options) {
    if (!isObj(opt) || typeof opt.id !== 'string' || !opt.id || typeof opt.name !== 'string' || ids.has(opt.id)) return undefined;
    ids.add(opt.id);
    if (opt.type === 'select') {
      if (!Array.isArray(opt.options) || !opt.options.length) return undefined;
      if (opt.category === 'model') models++;
    } else if (opt.type !== 'boolean' || typeof opt.currentValue !== 'boolean') {
      return undefined;
    }
  }
  return models === 1 && JSON.stringify(options).length <= 256 * 1024 ? options : undefined;
}

// A1: a session open/load response is only healthy when it exposes a non-empty model select.
// agy caches transient loadCodeAssist failures and answers with configOptions: [mode] only.
function hasModelConfig(options) {
  return Array.isArray(options) && options.some(
    (opt) => isObj(opt) && opt.category === 'model' && opt.type === 'select' && Array.isArray(opt.options) && opt.options.length > 0,
  );
}

// v0.7.13: runtime auth evidence for switch-failure attribution. agy logs
// "OAuth: authenticated successfully as <email>" (server_oauth.go) when the CLI
// backend signs in, and "Silent sign-in failed" (boot.go) when the runtime could
// not log in AT ALL (e.g. unreadable credential storage -> every session fails
// with auth_required regardless of the account). Structured account-level markers
// (invalid_grant / ACCOUNT_BANNED / validation_required) instead point at the
// account itself. Bounded to the last 64 KiB like the other log diagnostics.
const AUTH_RUNTIME_FAILURE_RE = /Silent sign-in failed/;
const AUTH_ACCOUNT_ERROR_RE = /invalid_grant|ACCOUNT_BANNED|validation_required/i;
async function scanRuntimeAuthFromLog(logPath) {
  if (!logPath) return null;
  let handle;
  try {
    handle = await open(logPath, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - 64 * 1024);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const matches = [...text.matchAll(/^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+\s+server_oauth\.go:\d+\] OAuth: authenticated successfully as ([^\s,=]+@[^\s,=]+)[ \t]*\r?$/gm)];
    const email = matches.at(-1)?.[1]?.toLowerCase() ?? null;
    if (email) return { state: 'authenticated', email };
    if (AUTH_RUNTIME_FAILURE_RE.test(text)) return { state: 'runtime-auth-failed', email: null };
    if (AUTH_ACCOUNT_ERROR_RE.test(text)) return { state: 'account-auth-error', email: null };
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// 派单 144-A AG04：bridge 不再自带路径/凭据/邮箱正则；唯一权威是生成的共享模块
// runtime/private-text-redaction.mjs（由 shared/private-text-redaction.ts 生成并随 bridge staging）。
// A2: strict redaction for any diagnostic text surfaced to Paseo or the plugin log.
function redactDiagnostic(text, maxLength = 180) {
  // 显示级：全部绝对路径整段遮罩（主目录 ~、其余 [路径已隐藏]）、凭据/Google/JWT 令牌、
  // 邮箱（占位 <email>/<redacted>）均交共享漏斗；保留折行折叠与严格 180 字上限。
  // 213-M 母版（dispatch 215-A 重新生成 runtime/private-text-redaction.mjs）：邮箱线性
  // 扫描先裁出尾部 `.`/`-` 再做 TLD 校验，整封邮箱先于长秘密串遮罩，资产倍率/版本坐标
  // （icon@2x.webp、left-pad@1.3.0-rc）不被误伤；桥接层不再保留任何本地邮箱补偿正则。
  const options = {
    mode: 'all',
    homeDirs: [homedir()],
    homePlaceholder: '~',
    placeholder: '[路径已隐藏]',
    redactEmails: true,
    emailPlaceholder: '<email>',
    credentialPlaceholder: '<redacted>',
    maxLength,
    truncationMarker: '',
  };
  // R141 r15: 折行折叠可能把原本跨行的引号提及变成单行新形态（`"@host"`），首遍（看到换行）
  // 按母版保留、折叠后却应遮蔽。对折叠后的单行结果再走同一幂等共享漏斗一次，使显示级输出
  // 成为固定点（幂等、fail-closed），不再出现二次脱敏继续变化。
  const folded = redactPrivateText(String(text ?? ''), options).replace(/\s+/g, ' ').trim();
  return redactPrivateText(folded, options).replace(/\s+/g, ' ').trim();
}

// 派单 100-C AG-2 / AG-R1：bridge 顶层 catch stderr 日志级漏斗，委托同一共享模块：
// mode='home' 仅主目录类整段归一 ~（非主目录保留排障）；凭据 [REDACTED]、邮箱 <email>；
// 先脱敏后限长，由母版 maxLength 在最后安全截断（省略号计入 cap，不劈开占位）。
function sanitizeLogText(text, cap = 200) {
  // 与 redactDiagnostic 同一 213-M 生成模块；先完整脱敏（含句末标点邮箱、长本地部/
  // 长域名标签）再按既有 200 字+省略号契约截断，绝不先截断后补救。
  const options = {
    mode: 'home',
    homeDirs: [homedir()],
    homePlaceholder: '~',
    redactEmails: true,
    emailPlaceholder: '<email>',
    credentialPlaceholder: '[REDACTED]',
    maxLength: cap,
    truncationMarker: '…',
  };
  // R141 r15: 与显示级同一折行固定点处理——折叠后的单行结果再过一次幂等共享漏斗。
  const folded = redactPrivateText(String(text ?? ''), options).replace(/\s+/g, ' ').trim();
  return redactPrivateText(folded, options).replace(/\s+/g, ' ').trim();
}

// R260 (R2-M1/M1/O1)：专用于异常退出诊断（临终日志尾段与 childSpawnError）的独立漏斗，
// 保持既有 sanitizeLogText 契约与 9,421 条共享向量逐字兼容不变；在此独立承担不可打印控制
// 字符清理与截断前公网 IPv4 脱敏（保留 127.0.0.1），防止 240/180 字截断劈开公网 IPv4。
function sanitizeExitDiagnosticText(text, cap = 240) {
  const options = {
    mode: 'home',
    homeDirs: [homedir()],
    homePlaceholder: '~',
    redactEmails: true,
    emailPlaceholder: '<email>',
    credentialPlaceholder: '[REDACTED]',
    network: { ipv4: 'all', preserveLoopback: true, ipv4Placeholder: '[ip-redacted]' },
    maxLength: cap,
    truncationMarker: '…',
  };
  const cleaned = String(text ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
  const folded = redactPrivateText(cleaned, options).replace(/\s+/g, ' ').trim();
  return redactPrivateText(folded, options).replace(/\s+/g, ' ').trim();
}
const EXIT_DIAGNOSTIC_LOG_MAX_BYTES = 16 * 1024;
const EXIT_DIAGNOSTIC_LOG_MAX_LINES = 20;
const EXIT_DIAGNOSTIC_LOG_LINE_MAX_CHARS = 240;
const EXIT_DIAGNOSTIC_LOG_TOTAL_MAX_CHARS = 3200;

/**
 * R260: bounded tail reader for the dying agy runtime log before unlink. Reads at most
 * the last 16 KiB via open/stat/read (never the whole file), drops a partial leading line
 * when truncated, keeps up to the last 20 non-empty lines redacted/capped via the shared
 * sanitizeExitDiagnosticText funnel, and enforces a 3200-char total budget preferring the newest lines.
 */
async function readLogTailForDiagnostic(targetLogPath) {
  if (!targetLogPath) return { logTailLines: [], logTailTruncated: false };
  let handle;
  try {
    handle = await open(targetLogPath, 'r');
    const { size } = await handle.stat();
    if (size <= 0) return { logTailLines: [], logTailTruncated: false };
    const start = Math.max(0, size - EXIT_DIAGNOSTIC_LOG_MAX_BYTES);
    const byteTruncated = start > 0;
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    let rawLines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
    if (byteTruncated && rawLines.length > 1) {
      rawLines = rawLines.slice(1);
    }
    const nonEmpty = rawLines.map((l) => l.trim()).filter((l) => l.length > 0);
    let truncated = byteTruncated;
    let selected = nonEmpty;
    if (selected.length > EXIT_DIAGNOSTIC_LOG_MAX_LINES) {
      truncated = true;
      selected = selected.slice(-EXIT_DIAGNOSTIC_LOG_MAX_LINES);
    }
    const sanitized = [];
    for (const line of selected) {
      const clean = sanitizeExitDiagnosticText(line, EXIT_DIAGNOSTIC_LOG_LINE_MAX_CHARS);
      if (clean) sanitized.push(clean);
    }
    const kept = [];
    let totalChars = 0;
    for (let i = sanitized.length - 1; i >= 0; i--) {
      const line = sanitized[i];
      if (totalChars + line.length > EXIT_DIAGNOSTIC_LOG_TOTAL_MAX_CHARS) {
        truncated = true;
        break;
      }
      kept.push(line);
      totalChars += line.length;
    }
    kept.reverse();
    return { logTailLines: kept, logTailTruncated: truncated };
  } catch {
    return { logTailLines: [], logTailTruncated: false };
  } finally {
    await handle?.close().catch(() => {});
  }
}

const MODEL_CONFIG_FAILURE_PATTERNS = [
  /failed to get model config:\s*(.+)/,
  /Failed to poll FetchAvailableModels:\s*(.+)/,
  /Cache\((?:availableModels|loadCodeAssistResponse)\): Singleflight refresh failed:\s*(.+)/,
];

/**
 * A2: bounded (last 64 KiB) diagnostic reader for the agy runtime log. Returns the most
 * specific model-config/upstream failure reason (last non-"context canceled" match),
 * redacted and length-capped, plus a retryable classification. null when nothing matched.
 */
async function readModelConfigFailureFromLog(logPath) {
  if (!logPath) return null;
  let handle;
  try {
    handle = await open(logPath, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - 64 * 1024);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const authenticated = /OAuth: authenticated successfully as /m.test(text);
    let reason = null;
    for (const line of text.split(/\r?\n/)) {
      for (const pattern of MODEL_CONFIG_FAILURE_PATTERNS) {
        const match = pattern.exec(line);
        if (match && !/context canceled/i.test(match[1])) {
          reason = match[1];
          break;
        }
      }
    }
    if (reason === null) return null;
    const redacted = redactDiagnostic(reason);
    const retryable = !(
      (!authenticated && /not logged into Antigravity|not logged in|UNAUTHENTICATED|invalid_grant|unauthorized|\b401\b|\b403\b|forbidden|ACCOUNT_BANNED|validation_required/i.test(reason)) ||
      /invalid_grant|UNAUTHENTICATED|\b401\b|\b403\b|PERMISSION_DENIED|ACCOUNT_BANNED/i.test(reason)
    );
    return { reason: redacted, retryable };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// A3: liveness probe for stale-log ownership; EPERM means the PID exists but is owned by
// another user, so it must NOT be treated as dead.
function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function runPassthrough(resolvedPath) {
  const allowed = (args.length === 1 && ['--version', '--help', 'version', 'models'].includes(args[0])) ||
    (args.includes('-p') && args.includes('/usage') && args.includes('--output-format'));
  if (!allowed) throw new Error('Unsupported agy helper command');
  const child = spawnExecutable(resolvedPath, args, { stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true });
  const exit = await new Promise((resolve) => {
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
  process.exitCode = exit;
}

async function runAcp(resolvedPath) {
  const bridgeStartedAt = Date.now();
  let ended = false;
  let closing = false;
  let controlCloseRequested = false;
  let parentEnded = false;
  let blocked = false;
  let initializing = true;
  let email = null;
  // v0.7.13: last conclusive auth evidence for the CURRENT child, reported to the
  // broker so the switch engine can tell an account failure from a runtime failure.
  let authEvidence = null;
  // Declared up front: spawnAgyChild() runs before the poll definition site and
  // restarts the scan through ensureAuthPoll() (function declarations hoist).
  let pollTimer = null;
  let lastStateJson = '';
  let socket = null;
  let reconnectTimer = null;
  let reconnectDelay = 400;
  let pendingQuotaStop = null;
  let forceKillTimer = null;
  let signalReceived = false;
  let receivedSignal = null;
  let childExitCode = null;
  let childExitSignal = null;
  let childSpawnError = null;
  let lastChildPid = null;
  let exitSnapshot = null;

  const parentRequests = new Map();
  const childRequests = new Map();
  const terminals = new Set();
  const tools = new Set();
  const sessions = new Set();

  const isBusy = () => parentRequests.size > 0 || childRequests.size > 0 || terminals.size > 0 || tools.size > 0;
  function snapshotActiveState() {
    return {
      wasBusy: isBusy(),
      pendingParentRequests: parentRequests.size,
      pendingChildRequests: childRequests.size,
      activeTools: tools.size,
      activeTerminals: terminals.size,
      sessionCount: sessions.size,
      parentEnded,
    };
  }
  function captureExitSnapshot(preCaptured) {
    if (exitSnapshot) return;
    exitSnapshot = preCaptured ?? snapshotActiveState();
  }

  const logDir = join(directory, 'agy-runtime-logs');
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  // A3: the active child/log are respawnable; logPath always names the CURRENT child's log.
  let logPath = null;
  let childGen = 0;
  let child = null;
  let childReader = null;
  let childGoneHandled = false;
  let childLineQueue = Promise.resolve();

  // v0.7.3 defect B: durable spool of gate-rejected prompts/steers. The control socket is NOT
  // reliable for registration (after closeAll the bridge ends it while the ACP stdio keeps
  // rejecting for up to 120s), so every rejection is written to disk BEFORE the error reply.
  // The plugin server ingests these files into its unified pendingResumes ledger and deletes
  // them only after the state update succeeds; dedup makes re-ingestion idempotent.
  const spoolDir = join(directory, 'blocked-prompts');
  await mkdir(spoolDir, { recursive: true, mode: 0o700 });
  let blockedSeq = 0;
  const pendingSpoolWrites = [];

  function blockedPromptText(params) {
    if (typeof params?.text === 'string' && params.text) return params.text;
    const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
    let text = '';
    for (const block of blocks) {
      if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
    }
    return text;
  }

  function persistBlockedPrompt(record) {
    const file = join(spoolDir, `${String(record.at).padStart(13, '0')}-${String(record.seq).padStart(6, '0')}-${record.blockedId}.json`);
    const tmp = `${file}.tmp`;
    try {
      mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
      renameSync(tmp, file);
      return true;
    } catch {
      try { unlinkSync(tmp); } catch {}
      return false;
    }
  }

  function flushPendingSpoolWrites() {
    const retry = pendingSpoolWrites.splice(0, pendingSpoolWrites.length);
    for (const record of retry) {
      if (!persistBlockedPrompt(record)) pendingSpoolWrites.push(record);
    }
  }

  function registerBlockedPrompt(frame) {
    if (frame.method !== 'session/prompt' && frame.method !== 'session/steer') return;
    // Without an agentId there is no redelivery target; nothing durable can be recorded.
    if (!agentId) return;
    if (pendingSpoolWrites.length) flushPendingSpoolWrites();
    const params = frame.params ?? {};
    const record = {
      version: 1,
      blockedId: randomUUID(),
      agentId,
      sessionId: typeof params.sessionId === 'string' ? params.sessionId : null,
      method: frame.method,
      at: Date.now(),
      seq: ++blockedSeq,
      text: blockedPromptText(params),
      prompt: Array.isArray(params.prompt) ? params.prompt : undefined,
    };
    if (!persistBlockedPrompt(record)) pendingSpoolWrites.push(record);
    // Best-effort immediacy notification; the spool file remains the authority when the
    // socket is down (closing hold, plugin reload).
    sendControl({ type: 'blocked-prompt', agentId, blockedId: record.blockedId, at: record.at });
  }

  // ===== v0.7.4 方案 A：生成重试耗尽时，在回合内透明自动续跑 =====
  // 这是对外部闭源组件（agy）缺陷的受控缓解，不是根治：agy 把 executor 错误当作普通
  // agent_message_chunk 文本输出并以 stopReason end_turn 正常结算 session/prompt，Paseo
  // 因此认为回合已结束。bridge 检测到精确的两行尾文本特征后扣住外层响应，退避后用私有
  // JSON-RPC id 向同一 sessionId 发内层 session/prompt（"继续"+固定标记）；内层 update
  // 透传进同一外层回合，内层结果结算外层请求。额度/鉴权优先级始终高于续跑；切号闸门
  // 关闭时续跑停靠（不结算、不发内层），中断与续上统一走事务 interrupt 权威路径（v0.7.5）。
  // R150（预发布 v0.8.8）：同一状态机同时覆盖 agy 把 API 校验错误当作普通助手文本输出的
  // 情形——`INVALID_ARGUMENT (code 400): Request contains an invalid argument.` 单行尾文本，
  // 或上游折成“INVALID_ARGUMENT (code 400):” + “Request contains an invalid argument.”
  // 两行尾文本。判定统一收敛到 classifyAutoContinueError，只返回固定类别标识用于结构化观测。
  const AUTO_CONTINUE_MARKER = '<!-- paseo-agy-auto-continue:v1 -->';
  const AUTO_CONTINUE_INNER_TEXT = `继续\n${AUTO_CONTINUE_MARKER}`;
  const GEN_RETRY_LINE1 = /^(?:\u26a0\uFE0F?\s*)?agent executor error: generating and executing: A response attempt was discarded due to a generation error\.?$/i;
  const GEN_RETRY_LINE2 = /^Output retries exhausted after \d+ attempts\.?$/i;
  const AUTO_CONTINUE_CATEGORY_GEN_RETRY = 'gen-retry-exhausted';
  const AUTO_CONTINUE_CATEGORY_INVALID_ARGUMENT = 'invalid-argument-400';
  // R150 新增尾文本特征（均锚定整行、大小写不敏感、可选 ⚠/⚠️ 与紧随空白）：
  // 单行：INVALID_ARGUMENT (code 400): Request contains an invalid argument.
  // 折行：上一非空行 INVALID_ARGUMENT (code 400):? + 末非空行 Request contains an invalid argument.?
  const INVALID_ARGUMENT_LINE_400 = /^(?:\u26a0\uFE0F?\s*)?INVALID_ARGUMENT\s*\(code\s+400\)\s*:\s*Request contains an invalid argument\.?$/iu;
  const INVALID_ARGUMENT_HEAD_400 = /^(?:\u26a0\uFE0F?\s*)?INVALID_ARGUMENT\s*\(code\s+400\)\s*:?$/iu;
  const INVALID_ARGUMENT_BODY_400 = /^Request contains an invalid argument\.?$/iu;
  function clampInt(raw, fallback, min, max) {
    // 空值/空白串先回退：Number('') === 0、Number(null) === 0 会把所有 min === 0 的
    // 整数环境变量误解析为 0（与退避空串过滤同一纪律）。
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
    const n = Number(raw);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  }
  const autoContinueConfig = {
    enabled: readEnvIgnoreCase(process.env, 'AGY_AUTO_CONTINUE_ENABLED') !== 'false',
    maxPerTurn: clampInt(readEnvIgnoreCase(process.env, 'AGY_AUTO_CONTINUE_MAX_PER_TURN'), 3, 0, 10),
    breakerMax: clampInt(readEnvIgnoreCase(process.env, 'AGY_AUTO_CONTINUE_BREAKER_MAX'), 6, 1, 100),
    // 生产默认 3s→8s→15s；env 覆盖仅供进程级测试加速（生产启动包装不设置该变量）。
    // 注意：空串必须先过滤，Number('') === 0 会把默认退避误置为 0。
    backoffMs: (() => {
      const env = (readEnvIgnoreCase(process.env, 'AGY_AUTO_CONTINUE_BACKOFF_MS') ?? '')
        .split(',').map((s) => s.trim()).filter((s) => s.length > 0)
        .map((s) => Number(s)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 60_000);
      return env.length ? env : [3_000, 8_000, 15_000];
    })(),
    breakerWindowMs: 600_000,
  };
  const continuations = new Map(); // sessionId -> 续跑上下文（每会话至多一个）
  const continuationWindow = new Map(); // sessionId -> 滑动窗口内的续跑起始时间戳
  let innerIdSeq = 0;

  function autoContinueLog(event, fields) {
    // 结构化日志：仅 agentId/native sessionId/次数/退避/结果，不含凭据与邮箱。
    // provider stderr 不被宿主捕获，同时经控制通道转发给插件服务端写入插件日志。
    const payload = { agentId, event, ...fields };
    try {
      process.stderr.write(`[agy-bridge] auto-continue ${JSON.stringify(payload)}\n`);
    } catch {}
    sendControl({ type: 'auto-continue-event', ...payload });
  }

  // G1：统一的“可自动续跑的生成/API 尾文本错误”判定。返回固定类别标识
  // （AUTO_CONTINUE_CATEGORY_*）或 null；绝不返回或记录原文。
  // 护栏与 isQuotaNotice 相同：未闭合代码块围栏内引用、"> " 前缀、正文中部讨论、其后还有
  // 任何非空文本，一律不触发。
  //  - 原两行 GEN_RETRY_LINE1 + GEN_RETRY_LINE2 语义完整保留：最后两个非空行依次匹配即命中
  //    （与重构前一致，不受中间空行影响）。
  //  - 新增 INVALID_ARGUMENT (code 400)：必须位于文本最末尾；单行形态的整行必须是最后
  //    非空行，折行形态的最后两个非空行必须依次为 head + body；且该错误块之前必须是文本
  //    开头或一个空行——正常回复后空行紧跟错误（真机形态）命中，与前文同段无空行粘连的
  //    普通散文、正文中引用讨论一律不误触发。
  function classifyAutoContinueError(text) {
    if (!text) return null;
    const lines = text.trimEnd().split(/\r?\n/u);
    // G1 代码块围栏纪律（与 isQuotaNotice 相同）：结尾仍处于未闭合围栏内则整段不判定。
    let fence = null;
    for (const line of lines) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (!match) continue;
      if (!fence) fence = match[1];
      else if (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = null;
    }
    if (fence) return null;
    // 取最后两个非空行（保留物理行号，供空行边界检查）。
    let lastIdx = -1;
    let prevIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      if (lastIdx === -1) { lastIdx = i; continue; }
      prevIdx = i;
      break;
    }
    if (lastIdx === -1) return null;
    const last = lines[lastIdx];
    const prev = prevIdx === -1 ? null : lines[prevIdx];
    // 既有两行特征：匹配语义逐字保持。
    if (prev !== null && GEN_RETRY_LINE2.test(last) && GEN_RETRY_LINE1.test(prev)) return AUTO_CONTINUE_CATEGORY_GEN_RETRY;
    // 错误块起始行之前必须是文本开头或空行，拒绝与前文同段无空行粘连的散文。
    const startsAtBlankBoundary = (index) => index === 0 || !lines[index - 1].trim();
    if (INVALID_ARGUMENT_LINE_400.test(last) && startsAtBlankBoundary(lastIdx)) return AUTO_CONTINUE_CATEGORY_INVALID_ARGUMENT;
    if (prev !== null && INVALID_ARGUMENT_HEAD_400.test(prev) && INVALID_ARGUMENT_BODY_400.test(last) && startsAtBlankBoundary(prevIdx)) {
      return AUTO_CONTINUE_CATEGORY_INVALID_ARGUMENT;
    }
    return null;
  }

  // 兼容既有内部命名/调用语义：命中任一可自动续跑的生成/API 尾文本特征即返回 true。
  function isGenRetryExhausted(text) {
    return classifyAutoContinueError(text) !== null;
  }

  function injectNotice(sessionId, text) {
    output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  }

  function windowAllows(sid, now) {
    const arr = (continuationWindow.get(sid) ?? []).filter((t) => now - t < autoContinueConfig.breakerWindowMs);
    continuationWindow.set(sid, arr);
    return arr.length < autoContinueConfig.breakerMax;
  }

  function settleOuter(ctx, frame) {
    if (ctx.settled) return;
    ctx.settled = true;
    if (ctx.timer) { clearTimeout(ctx.timer); ctx.timer = null; }
    if (ctx.abortTimer) { clearTimeout(ctx.abortTimer); ctx.abortTimer = null; }
    parentRequests.delete(ctx.outerKey);
    if (ctx.innerKey) parentRequests.delete(ctx.innerKey);
    continuations.delete(ctx.sessionId);
    output({ jsonrpc: '2.0', id: ctx.outerId, ...(frame.error ? { error: frame.error } : { result: frame.result }) });
    publish();
  }

  // G4（v0.7.5 契约）：中断事件 = Paseo cancel、新 prompt/steer、closing、父断开；
  // 闸门关闭不是中断事件（改为停靠，中断权威属于事务 interrupt 路径）。
  // 退避/停靠中直接按 cancelled 结算外层；内层在途时先向 agy 发 session/cancel，
  // 由内层 cancelled 回包结算外层（3 秒兜底防 agy 不回包）。
  // 按 cancelled 结算（而非 BLOCKED_MSG）：消息已送达 agy，不是闸门拒绝，v0.7.3 spool
  // 不登记、不补发；Paseo 记 turn_canceled，switch 续跑由 settleTurnOutcome(canceled) 确认。
  function abortContinuation(sid, reason) {
    const ctx = continuations.get(sid);
    if (!ctx || ctx.settled) return;
    autoContinueLog('abort', { sessionId: sid, count: ctx.count, phase: ctx.phase, reason, category: ctx.category });
    if (ctx.phase === 'inner' && !ended && !closing) {
      ctx.aborted = true;
      writeChild(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } })}\n`);
      ctx.abortTimer = setTimeout(() => settleOuter(ctx, { result: { stopReason: 'cancelled' } }), 3_000);
      ctx.abortTimer.unref?.();
      return;
    }
    settleOuter(ctx, { result: { stopReason: 'cancelled' } });
  }

  function abortAllContinuations(reason) {
    for (const sid of [...continuations.keys()]) abortContinuation(sid, reason);
  }

  function startBackoff(ctx, sid) {
    ctx.phase = 'backoff';
    const delay = autoContinueConfig.backoffMs[Math.min(ctx.count - 1, autoContinueConfig.backoffMs.length - 1)];
    injectNotice(sid, `\n\n> [自动续跑 ${ctx.count}/${autoContinueConfig.maxPerTurn}] 检测到生成重试耗尽，${Math.round(delay / 1000)} 秒后自动继续…\n`);
    autoContinueLog('backoff', { sessionId: sid, count: ctx.count, backoffMs: delay, category: ctx.category });
    ctx.timer = setTimeout(() => {
      ctx.timer = null;
      if (ctx.settled) return;
      if (ended || closing) {
        settleOuter(ctx, { result: { stopReason: 'cancelled' } });
        return;
      }
      // v0.7.5：闸门关闭时不发内层 prompt，进入停靠；中断权威属于事务 interrupt 路径。
      if (blocked) {
        enterDocked(ctx);
        return;
      }
      sendInnerPrompt(ctx);
    }, delay);
    ctx.timer.unref?.();
  }

  // v0.7.5：停靠态——外层继续扣住（busy=true），不发内层；drain 看到在途回合后经
  // cancelAgent → user-cancel 路径中断并登记 switch resume；闸门重开则从停靠处继续。
  function enterDocked(ctx) {
    ctx.phase = 'docked';
    injectNotice(ctx.sessionId, `\n\n> [自动续跑 ${ctx.count}/${autoContinueConfig.maxPerTurn}] 检测到生成重试耗尽，切号闸门关闭中，已停靠等待事务中断或闸门重开…\n`);
    autoContinueLog('dock', { sessionId: ctx.sessionId, count: ctx.count, reason: 'gate-blocked', category: ctx.category });
  }

  function resumeDockedContinuations() {
    for (const ctx of [...continuations.values()]) {
      if (ctx.phase === 'docked' && !ctx.settled && !ended && !closing) {
        sendInnerPrompt(ctx);
      }
    }
  }

  function sendInnerPrompt(ctx) {
    const sid = ctx.sessionId;
    ctx.phase = 'inner';
    // 私有字符串 id：keyOf 按类型区分，永远不会与 Paseo 的数字 id 冲突。
    ctx.innerId = `ac:${++innerIdSeq}:${randomUUID()}`;
    ctx.innerKey = keyOf(ctx.innerId);
    parentRequests.set(ctx.innerKey, {
      method: 'session/prompt',
      sessionId: sid,
      quotaSessionId: sid,
      noticeText: '',
      noticeOverflow: false,
      noticeExcluded: false,
      recoveryConfig: undefined,
      isInner: true,
    });
    writeChild(`${JSON.stringify({ jsonrpc: '2.0', id: ctx.innerId, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: AUTO_CONTINUE_INNER_TEXT }] } })}\n`);
    autoContinueLog('inner', { sessionId: sid, count: ctx.count, category: ctx.category });
    publish();
  }

  // 外层 end_turn 到达时的续跑判定。返回 true 表示响应被扣住（由续跑状态机负责结算）。
  function maybeContinueOnEndTurn(req, frame, reqKey) {
    const sid = req.quotaSessionId;
    if (!sid || req.isInner) return false;
    // G2：额度/鉴权/用户 cancel/closing 任一命中都不续跑（额度检测已先于本函数执行）。
    // v0.7.5：blocked 不再放行错误回合——同样扣住并停靠，交给事务 interrupt 或闸门重开。
    if (!autoContinueConfig.enabled || closing || ended) return false;
    if (req.noticeExcluded || req.noticeOverflow) return false;
    if (isQuotaError(frame) || isQuotaNotice(frame, req)) return false;
    const category = classifyAutoContinueError(req.noticeText);
    if (!category) return false;
    if (continuations.has(sid)) return false;
    const now = Date.now();
    if (!windowAllows(sid, now)) {
      injectNotice(sid, '\n\n> [自动续跑] 已停止自动续跑（10 分钟内续跑次数超过熔断阈值），请手动处理。\n');
      autoContinueLog('breaker', { sessionId: sid, category });
      return false;
    }
    const ctx = {
      sessionId: sid, outerKey: reqKey, outerId: frame.id,
      count: 1, phase: 'backoff', timer: null, abortTimer: null, category,
      innerKey: null, innerId: null, settled: false, aborted: false,
    };
    continuationWindow.get(sid).push(now);
    continuations.set(sid, ctx);
    // G4(a)：响应分支已把外层请求摘除；扣住期间必须放回，保持 busy=true，
    // 让 hasTurnInFlight/drain 视为在途回合，并让 cancel 的 noticeExcluded 标记可达。
    // R263：扣住的外层不是仍在 agy 子进程在途的 prompt，而是 bridge 续跑状态机的占位；
    // 输出归属只统计真实在途 prompt，因此内层"继续"在途时不被这个占位误判为双 prompt 重叠。
    req.heldContinuationOuter = true;
    parentRequests.set(reqKey, req);
    if (blocked) enterDocked(ctx);
    else startBackoff(ctx, sid);
    return true;
  }

  function handleInnerResponse(ctx, req, frame) {
    if (ctx.settled) return;
    if (ctx.aborted) {
      settleOuter(ctx, { result: { stopReason: 'cancelled' } });
      return;
    }
    if (frame.error) {
      // 内层额度/鉴权错误：原样以错误结算外层，额度机制（v0.7.3）接管。
      autoContinueLog('settle', { sessionId: ctx.sessionId, count: ctx.count, result: 'error', category: ctx.category });
      settleOuter(ctx, frame);
      return;
    }
    const stopReason = frame.result?.stopReason;
    const innerCategory = classifyAutoContinueError(req.noticeText);
    if (stopReason === 'end_turn' && !req.noticeExcluded && !blocked && !closing &&
        innerCategory) {
      if (ctx.count >= autoContinueConfig.maxPerTurn) {
        injectNotice(ctx.sessionId, `\n\n> [自动续跑] 已停止自动续跑（已达单回合上限 ${autoContinueConfig.maxPerTurn} 次），请手动处理。\n`);
        autoContinueLog('stop', { sessionId: ctx.sessionId, count: ctx.count, reason: 'max-per-turn', category: innerCategory });
        settleOuter(ctx, frame);
        return;
      }
      if (!windowAllows(ctx.sessionId, Date.now())) {
        injectNotice(ctx.sessionId, '\n\n> [自动续跑] 已停止自动续跑（10 分钟内续跑次数超过熔断阈值），请手动处理。\n');
        autoContinueLog('stop', { sessionId: ctx.sessionId, count: ctx.count, reason: 'breaker', category: innerCategory });
        settleOuter(ctx, frame);
        return;
      }
      ctx.category = innerCategory;
      ctx.count += 1;
      continuationWindow.get(ctx.sessionId).push(Date.now());
      if (blocked) enterDocked(ctx);
      else startBackoff(ctx, ctx.sessionId);
      return;
    }
    autoContinueLog('settle', { sessionId: ctx.sessionId, count: ctx.count, result: stopReason ?? 'unknown', category: ctx.category });
    settleOuter(ctx, frame);
  }

  // ===== A4：初始 SESSION_OPEN 降级（缺失 model 配置）时的透明换新子进程重试 =====
  // agy 把 loadCodeAssist 的瞬时失败缓存在进程内，session/new|load 仍"成功"返回但
  // configOptions 只剩 [mode]，Paseo applyInitialConfig 因此抛 "ACP session does not
  // expose model configuration"。bridge 扣住外层 open 响应，按有界退避重启全新 agy
  // 子进程并重放 initialize/前置通知/open；成功则以原始外层 id 结算健康响应，失败则
  // 转译为清晰、脱敏的 JSON-RPC 错误。预算上限低于 Paseo 60s 会话 RPC 超时。
  const OPEN_BUFFER_MAX_BYTES = 16 * 1024 * 1024;
  const openRetryConfig = {
    enabled: readEnvIgnoreCase(process.env, 'AGY_OPEN_RETRY_ENABLED') !== 'false',
    maxRetries: clampInt(readEnvIgnoreCase(process.env, 'AGY_OPEN_RETRY_MAX'), 2, 0, 5),
    budgetMs: clampInt(readEnvIgnoreCase(process.env, 'AGY_OPEN_RETRY_BUDGET_MS'), 40_000, 1_000, 55_000),
    // 空串必须先过滤：Number('') === 0 会把默认退避误置为 0（与自动续跑同一纪律）。
    backoffMs: (() => {
      const env = (readEnvIgnoreCase(process.env, 'AGY_OPEN_RETRY_BACKOFF_MS') ?? '')
        .split(',').map((s) => s.trim()).filter((s) => s.length > 0)
        .map((s) => Number(s)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 30_000);
      return env.length ? env : [1_000, 2_000];
    })(),
    initTimeoutMs: clampInt(readEnvIgnoreCase(process.env, 'AGY_OPEN_RETRY_INIT_TIMEOUT_MS'), 10_000, 500, 30_000),
    // W1：一次有效握手（initialize+open 往返）所需的最小时间。默认 40s 预算下为 5s；
    // 小预算（进程级单测）按 budget/4 缩放并钳制在 [0, budget/2]，避免误杀正常重试。
    minAttemptMs: (() => {
      const budget = clampInt(readEnvIgnoreCase(process.env, 'AGY_OPEN_RETRY_BUDGET_MS'), 40_000, 1_000, 55_000);
      const half = Math.floor(budget / 2);
      const fallback = Math.min(5_000, Math.floor(budget / 4));
      return clampInt(readEnvIgnoreCase(process.env, 'AGY_OPEN_RETRY_MIN_ATTEMPT_MS'), fallback, 0, half);
    })(),
  };
  let openRetryState = null;
  let savedInitParams = null;
  let savedInitSeen = false;
  const savedPreOpenNotifications = [];
  // 取消/放弃后迟到的私有或外层响应按 key 丢弃，避免二次结算或泄漏私有 id。
  const droppedResponseKeys = new Set();

  function openRetryLog(event, fields) {
    // 结构化日志：仅 agentId/event/method/attempt/maxAttempts/backoffMs/elapsedMs/retryable/reason，
    // reason 已经过严格脱敏与长度截断，不含邮箱与凭据。
    const payload = { agentId, event, ...fields };
    try {
      process.stderr.write(`[agy-bridge] open-retry ${JSON.stringify(payload)}\n`);
    } catch {}
    sendControl({ type: 'open-retry-event', ...payload });
  }

  function openFailureMessage(retryable, attempts, detail) {
    return retryable
      ? `Antigravity 启动会话时未能获取模型列表（已尝试 ${attempts} 次）：${detail}。请检查网络或代理节点后重试。`
      : `Antigravity 未能加载模型配置（登录无效或已过期）：${detail}`;
  }

  function flushOpenRetryBuffer() {
    const st = openRetryState;
    if (!st) return;
    for (const buffered of st.bufferedLines) process.stdout.write(`${buffered}\n`);
    st.bufferedLines = [];
    st.bufferedBytes = 0;
  }

  function clearOpenRetryState() {
    const st = openRetryState;
    if (!st) return;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    if (st.initTimer) { clearTimeout(st.initTimer); st.initTimer = null; }
    if (st.openTimer) { clearTimeout(st.openTimer); st.openTimer = null; }
    parentRequests.delete(st.outerKey);
    if (st.innerInitKey) parentRequests.delete(st.innerInitKey);
    if (st.innerOpenKey) parentRequests.delete(st.innerOpenKey);
    openRetryState = null;
  }

  // 放弃在途私有请求时登记丢弃 key：迟到的私有响应绝不能透传给 Paseo。
  function abandonPrivateKeys(st) {
    if (st.innerInitKey) { droppedResponseKeys.add(st.innerInitKey); parentRequests.delete(st.innerInitKey); st.innerInitKey = null; }
    if (st.innerOpenKey) { droppedResponseKeys.add(st.innerOpenKey); parentRequests.delete(st.innerOpenKey); st.innerOpenKey = null; }
  }

  // W1：剩余总预算与本次退避等待。预算守卫统一经这两个辅助函数，覆盖 backoff/reinit/reopen。
  function openRetryRemainingMs(st) {
    return (st.startedAt + openRetryConfig.budgetMs) - Date.now();
  }

  function openRetryBackoffWaitMs(st) {
    return openRetryConfig.backoffMs[Math.min(st.attempt - 1, openRetryConfig.backoffMs.length - 1)];
  }

  function openRetryCanRetry(st, retryable) {
    // W1：剩余预算扣除退避后仍须够一次有效握手，否则直接失败结算，不再重启子进程。
    return openRetryConfig.enabled && st.eligible && retryable && !closing && !ended && !parentEnded &&
      st.attempt <= openRetryConfig.maxRetries &&
      openRetryRemainingMs(st) - openRetryBackoffWaitMs(st) >= openRetryConfig.minAttemptMs;
  }

  function startOpenRetryBackoff(st, reason) {
    const waitMs = openRetryBackoffWaitMs(st);
    openRetryLog('retry', {
      method: st.method, attempt: st.attempt, maxAttempts: openRetryConfig.maxRetries + 1,
      backoffMs: waitMs, reason,
    });
    const oldChild = child;
    const oldLogPath = logPath;
    // 先推进代号再终止旧子进程：旧子进程的 close/ stdout 一律按过期代号忽略。
    childGen += 1;
    terminateChild(oldChild, oldLogPath);
    st.phase = 'backoff';
    st.bufferedLines = [];
    st.bufferedBytes = 0;
    // 外层请求保持 busy=true（drain/hasTurnInFlight 视为在途），但退出 recoveryConfig 捕获，
    // 让重试期间的 config_option_update 唯一落到新的私有 open 请求上。
    const outerReq = parentRequests.get(st.outerKey);
    if (outerReq) outerReq.openRetryHeld = true;
    st.timer = setTimeout(() => {
      st.timer = null;
      if (ended || closing || parentEnded || !openRetryState || openRetryState !== st) return;
      // W1：退避醒来先核预算——已耗尽则直接失败结算并终止子进程，不再拉起新尝试。
      const rem = openRetryRemainingMs(st);
      if (rem <= 0) {
        captureExitSnapshot();
        settleOpenRetryFailure(st, true, 'open-retry-budget-exhausted');
        terminateChild(child, null);
        bridgeDone(1);
        return;
      }
      spawnAgyChild();
      // 154-C：只有真正调用 spawnAgyChild() 拉起下一子进程时才计入新尝试；退避中预算耗尽不递增，
      // 结算文案/失败事件只反映实际拉起过的尝试次数。首次尝试在进入本函数前已计为 1。
      st.attempt += 1;
      st.phase = 'reinit';
      const initId = `or-init:${childGen}:${randomUUID()}`;
      st.innerInitKey = keyOf(initId);
      parentRequests.set(st.innerInitKey, {
        method: 'initialize',
        sessionId: undefined,
        quotaSessionId: undefined,
        noticeText: '',
        noticeOverflow: false,
        noticeExcluded: false,
        recoveryConfig: undefined,
        isOpenRetryPrivate: true,
      });
      writeChild(`${JSON.stringify({ jsonrpc: '2.0', id: initId, method: 'initialize', params: savedInitParams ?? {} })}\n`);
      st.initTimer = setTimeout(() => {
        st.initTimer = null;
        void failOpenRetryAttempt('initialize-timeout');
      // W1：reinit 的 initialize 超时被剩余预算上限钳制，绝不越过总预算。
      }, Math.min(openRetryConfig.initTimeoutMs, rem));
      st.initTimer.unref?.();
      publish();
    }, waitMs);
    st.timer.unref?.();
    publish();
  }

  function settleOpenRetryFailure(st, retryable, reason) {
    openRetryLog('failed', {
      method: st.method, attempt: st.attempt, maxAttempts: openRetryConfig.maxRetries + 1,
      elapsedMs: Date.now() - st.startedAt, retryable, reason,
    });
    const outerId = st.outerId;
    const attempts = st.attempt;
    clearOpenRetryState();
    output({ jsonrpc: '2.0', id: outerId, error: { code: -32000, message: openFailureMessage(retryable, attempts, reason) } });
    publish();
  }

  // 初始 open 响应（第 1 次经 outerKey，重试经 innerOpenKey）的统一处理。
  async function handleOpenRetryResponse(frame, req) {
    const st = openRetryState;
    if (!st) return;
    // A1：先应用升级后的 recoveryConfig 补丁，补丁后的响应参与健康判定。
    let healthyFrame = frame;
    if (req && RECOVERY_METHODS.has(req.method) && req.recoveryConfig && !frame.error && isObj(frame.result) &&
        !hasModelConfig(frame.result.configOptions)) {
      const patched = { ...frame, result: { ...frame.result, configOptions: req.recoveryConfig } };
      if (JSON.stringify(patched).length <= MAX_FRAME) healthyFrame = patched;
    }
    if (isObj(healthyFrame.result) && typeof healthyFrame.result.sessionId === 'string' && healthyFrame.result.sessionId) {
      st.sessionId = healthyFrame.result.sessionId;
    }
    if (healthyFrame.error) {
      flushOpenRetryBuffer();
      const outerId = st.outerId;
      clearOpenRetryState();
      output({ jsonrpc: '2.0', id: outerId, error: healthyFrame.error });
      publish();
      return;
    }
    if (!isObj(healthyFrame.result) || hasModelConfig(healthyFrame.result.configOptions)) {
      // 健康（或无法判定的非对象结果）：按到达顺序回放缓冲，再以原始外层 id 结算。
      flushOpenRetryBuffer();
      const sid = isObj(healthyFrame.result) ? (healthyFrame.result.sessionId ?? st.sessionId) : st.sessionId;
      if (typeof sid === 'string' && sid) sessions.add(sid);
      const outerId = st.outerId;
      const attempt = st.attempt;
      const method = st.method;
      const startedAt = st.startedAt;
      clearOpenRetryState();
      output({ jsonrpc: '2.0', id: outerId, result: healthyFrame.result });
      if (attempt > 1) {
        openRetryLog('recovered', { method, attempt, maxAttempts: openRetryConfig.maxRetries + 1, elapsedMs: Date.now() - startedAt });
      }
      publish();
      return;
    }
    const logFailure = await readModelConfigFailureFromLog(logPath);
    // await 之后必须复查：期间可能 closing / 父断开 / 用户取消 / bridge 已结束。
    if (closing || ended || parentEnded || !openRetryState || openRetryState !== st) return;
    const isDegraded = Array.isArray(healthyFrame.result.configOptions) || Boolean(logFailure);
    if (!isDegraded) {
      // 向后兼容：result 无 configOptions 且日志无失败（如 runtime-fake-acp.mjs 的 {}），原样放行。
      flushOpenRetryBuffer();
      const sid = healthyFrame.result.sessionId ?? st.sessionId;
      if (typeof sid === 'string' && sid) sessions.add(sid);
      const outerId = st.outerId;
      clearOpenRetryState();
      output({ jsonrpc: '2.0', id: outerId, result: healthyFrame.result });
      publish();
      return;
    }
    // 降级：失败尝试的回放更新绝不能泄漏给 Paseo（避免历史 diverged/重复回放）。
    st.bufferedLines = [];
    st.bufferedBytes = 0;
    const retryable = logFailure ? logFailure.retryable : true;
    const reason = logFailure?.reason ?? 'missing-model-config';
    if (openRetryCanRetry(st, retryable)) {
      startOpenRetryBackoff(st, reason);
      return;
    }
    settleOpenRetryFailure(st, retryable, reason);
  }

  // 私有 initialize 出错/超时、或 reinit/reopen 期间子进程退出：按瞬时失败处理，
  // 余量允许则再试一次，否则以清晰错误结算外层。
  async function failOpenRetryAttempt(detail) {
    const st = openRetryState;
    if (!st || (st.phase !== 'reinit' && st.phase !== 'reopen')) return;
    const preAbandonSnapshot = snapshotActiveState();
    st.phase = 'failed-attempt';
    if (st.initTimer) { clearTimeout(st.initTimer); st.initTimer = null; }
    if (st.openTimer) { clearTimeout(st.openTimer); st.openTimer = null; }
    abandonPrivateKeys(st);
    st.bufferedLines = [];
    st.bufferedBytes = 0;
    const logFailure = await readModelConfigFailureFromLog(logPath);
    if (!openRetryState || openRetryState !== st) return;
    if (closing || ended || parentEnded) {
      captureExitSnapshot(preAbandonSnapshot);
      bridgeDone(1);
      return;
    }
    const reason = logFailure?.reason ?? detail;
    if (openRetryCanRetry(st, true)) {
      startOpenRetryBackoff(st, reason);
      return;
    }
    captureExitSnapshot(preAbandonSnapshot);
    settleOpenRetryFailure(st, true, reason);
    terminateChild(child, null);
    bridgeDone(1);
  }

  async function handleOpenRetryChildExit() {
    const st = openRetryState;
    if (!st || (st.phase !== 'reinit' && st.phase !== 'reopen')) return;
    const preAbandonSnapshot = snapshotActiveState();
    st.phase = 'failed-attempt';
    if (st.initTimer) { clearTimeout(st.initTimer); st.initTimer = null; }
    if (st.openTimer) { clearTimeout(st.openTimer); st.openTimer = null; }
    abandonPrivateKeys(st);
    st.bufferedLines = [];
    st.bufferedBytes = 0;
    const exitedLogPath = logPath;
    const logFailure = await readModelConfigFailureFromLog(exitedLogPath);
    if (!openRetryState || openRetryState !== st || closing || ended || parentEnded) {
      captureExitSnapshot(preAbandonSnapshot);
      bridgeDone(1);
      return;
    }
    const reason = logFailure?.reason ?? 'child-exited-during-retry';
    if (openRetryCanRetry(st, true)) {
      try { if (exitedLogPath) await unlink(exitedLogPath); } catch {}
      startOpenRetryBackoff(st, reason);
      return;
    }
    captureExitSnapshot(preAbandonSnapshot);
    settleOpenRetryFailure(st, true, reason);
    bridgeDone(1);
  }

  // closing / 父断开 / 用户取消时中止 open 重试：清定时器、终止重试子进程、干净结算外层。
  function cancelOpenRetry(reason) {
    const st = openRetryState;
    if (!st) return;
    const retryPhase = st.phase === 'backoff' || st.phase === 'reinit' || st.phase === 'reopen' || st.phase === 'failed-attempt';
    droppedResponseKeys.add(st.outerKey);
    if (st.innerInitKey) droppedResponseKeys.add(st.innerInitKey);
    if (st.innerOpenKey) droppedResponseKeys.add(st.innerOpenKey);
    const outerId = st.outerId;
    const wasBackoff = st.phase === 'backoff';
    clearOpenRetryState();
    if (retryPhase) terminateChild(child, signalReceived ? null : logPath);
    output({ jsonrpc: '2.0', id: outerId, error: { code: -32000, message: reason === 'closing' ? BLOCKED_MSG : '会话打开已取消。' } });
    publish();
    // backoff 期间旧子进程已终止且代号过期（close 被忽略），必须显式结束 bridge，
    // 否则留下无子进程的僵死桥接。reinit/reopen 由 terminateChild 的 close 收尾。
    if (wasBackoff) bridgeDone(1);
  }

  const launchArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--log-file') i++;
    else if (!args[i].startsWith('--log-file=')) launchArgs.push(args[i]);
  }

  // A3: best-effort, non-blocking cleanup of logs left by dead bridge PIDs (e.g. a Windows
  // teardown that killed the bridge before its handlers ran). Fresh logs (<10s) and logs of
  // live owners are never touched.
  async function cleanupStaleRuntimeLogs() {
    const entries = await readdir(logDir).catch(() => []);
    for (const name of entries) {
      const match = /^(\d+)-.*\.log$/.exec(name);
      if (!match) continue;
      const ownerPid = Number(match[1]);
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid || pidExists(ownerPid)) continue;
      const fullPath = join(logDir, name);
      try {
        const info = await stat(fullPath);
        if (info.isFile() && Date.now() - info.mtimeMs > 10_000) await unlink(fullPath).catch(() => {});
      } catch {
        // Ignore locked/racing logs.
      }
    }
  }
  void cleanupStaleRuntimeLogs().catch(() => {});

  let resolveBridgeExit;
  const bridgeExit = new Promise((resolve) => { resolveBridgeExit = resolve; });
  const bridgeDone = (code) => resolveBridgeExit(code);

  // A3: terminate a (possibly already dead) child with a 2s SIGKILL fallback and clean its log.
  function terminateChild(proc, oldLogPath) {
    if (!proc) return;
    try { proc.stdin?.end(); } catch {}
    try { proc.kill(); } catch {}
    const killTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGKILL'); } catch {}
      }
    }, 2_000);
    killTimer.unref?.();
    proc.once('close', () => {
      clearTimeout(killTimer);
      if (oldLogPath) void unlink(oldLogPath).catch(() => {});
    });
  }

  // A3: every agy spawn goes through here. childGen invalidates old stdout/close handlers;
  // the email poll and state always follow the CURRENT (myGen, myLogPath).
  function spawnAgyChild() {
    childGen += 1;
    const myGen = childGen;
    const myLogPath = join(logDir, `${process.pid}-${childGen}-${randomUUID()}.log`);
    logPath = myLogPath;
    childGoneHandled = false;
    childExitCode = null;
    childExitSignal = null;
    childSpawnError = null;
    lastChildPid = null;
    // v0.7.13: a fresh child/log invalidates prior auth evidence; resume scanning.
    authEvidence = null;
    ensureAuthPoll();
    const proc = spawnExecutable(resolvedPath, [...launchArgs, '--log-file', myLogPath], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    child = proc;
    if (typeof proc.pid === 'number' && Number.isSafeInteger(proc.pid) && proc.pid > 0) {
      lastChildPid = proc.pid;
    }
    proc.stdin.on('error', () => {});
    if (childReader) childReader.close();
    childReader = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    childReader.on('line', (line) => {
      if (myGen !== childGen) return;
      childLineQueue = childLineQueue.then(() => {
        if (myGen !== childGen) return;
        return handleChildLine(line);
      }).catch(() => {});
    });
    const onGone = (code, signal, err) => {
      if (myGen !== childGen) {
        void unlink(myLogPath).catch(() => {});
        return;
      }
      if (childGoneHandled) return;
      childGoneHandled = true;
      if (err) {
        childExitCode = null;
        childExitSignal = null;
        childSpawnError = sanitizeExitDiagnosticText(err instanceof Error ? err.message : String(err), 180);
      } else {
        childExitCode = typeof code === 'number' ? code : null;
        childExitSignal = typeof signal === 'string' && signal ? signal : null;
      }
      if (openRetryState && (openRetryState.phase === 'reinit' || openRetryState.phase === 'reopen')) {
        void handleOpenRetryChildExit();
        return;
      }
      captureExitSnapshot();
      bridgeDone(code ?? 1);
    };
    proc.once('error', (err) => onGone(1, null, err));
    proc.once('close', (code, signal) => onGone(code, signal, null));
    return proc;
  }

  spawnAgyChild();

  const writeChild = (text) => {
    if (!ended && child && child.stdin.writable) child.stdin.write(text);
  };

  const currentState = () => ({
    type: 'state',
    agentId,
    bridgePid: process.pid,
    childPid: child?.pid ?? null,
    email,
    auth: authEvidence,
    starting: initializing,
    busy: isBusy(),
    ready: Boolean(email && sessions.size > 0),
    sessionIds: [...sessions],
  });

  function sendControl(payload) {
    // After closeAll the bridge ends its control socket but keeps serving the ACP stdio;
    // writing to an ended socket emits an unhandled stream error and kills the bridge.
    if (!socket || socket.destroyed || socket.writableEnded || !socket.writable) return false;
    try {
      socket.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function publish(force = false) {
    if (ended) return;
    const state = currentState();
    const json = JSON.stringify(state);
    if (!force && json === lastStateJson) return;
    lastStateJson = json;
    sendControl(state);
  }

  function emitQuotaStop(sessionId, kind) {
    const msg = { type: 'quota-stop', agentId, sessionId, email, kind, at: Date.now() };
    if (!sendControl(msg)) pendingQuotaStop = msg;
  }

  function beginClose(expiresAt) {
    if (ended || closing) return;
    if (typeof expiresAt === 'number' && Date.now() >= expiresAt) return;
    controlCloseRequested = true;
    closing = true;
    blocked = true;
    // v0.7.5：closing 保留自行中止作为兜底（正常流程 drain 就绪后才 closing，不应还有
    // 扣住的回合）；万一出现按 cancelled 结算并输出 warn 级结构化日志便于发现竞态。
    abortAllContinuations('closing-while-held');
    cancelOpenRetry('closing');
    sendControl({ type: 'closing' });
    const closingChild = child;
    try { closingChild?.stdin.end(); } catch {}
    forceKillTimer = setTimeout(() => {
      if (!ended && closingChild && closingChild.exitCode === null && closingChild.signalCode === null) {
        try { closingChild.kill(); } catch {}
      }
    }, 3_000);
    forceKillTimer.unref();
  }

  function scheduleReconnect() {
    if (ended || closing || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectGuard();
    }, reconnectDelay);
    reconnectTimer.unref();
    reconnectDelay = Math.min(2_000, Math.round(reconnectDelay * 1.5));
  }

  async function connectGuard() {
    if (ended || closing || socket) return;
    try {
      const endpoint = JSON.parse(await readFile(join(directory, 'runtime-endpoint.json'), 'utf8'));
      if (endpoint?.version !== 1 || typeof endpoint.token !== 'string' || !/^[a-f0-9]{64}$/.test(endpoint.token)) {
        return scheduleReconnect();
      }
      if (typeof endpoint.address !== 'string' ||
          (isWindows ? !endpoint.address.startsWith('\\\\.\\pipe\\paseo-agy-') : !endpoint.address.startsWith(`${directory}/agy-`))) {
        return scheduleReconnect();
      }
      const conn = createConnection(endpoint.address);
      const reader = createInterface({ input: conn, crlfDelay: Infinity });
      conn.once('connect', () => {
        if (ended || closing) { conn.destroy(); return; }
        socket = conn;
        reconnectDelay = 400;
        sendControl({
          type: 'hello',
          token: endpoint.token,
          agentId,
          bridgePid: process.pid,
          childPid: child?.pid ?? null,
          email,
          auth: authEvidence,
          starting: initializing,
          busy: isBusy(),
          ready: Boolean(email && sessions.size > 0),
          sessionIds: [...sessions],
        });
        if (pendingQuotaStop && sendControl(pendingQuotaStop)) {
          pendingQuotaStop = null;
        }
        if (pendingSpoolWrites.length) flushPendingSpoolWrites();
      });
      reader.on('line', (line) => {
        try {
          if (line.length > 64 * 1024) { conn.destroy(); return; }
          const msg = JSON.parse(line);
          if (msg.type === 'gate') {
            blocked = msg.blocked === true;
            // v0.7.5：闸门关闭不中止续跑——中断权威属于事务 interrupt 路径（drain 看到
            // busy → cancelAgent → user-cancel 结算并登记 switch resume）。闸门重开时
            // 从停靠态恢复内层续跑（软切提交前放弃/回滚等场景）。
            if (!blocked) resumeDockedContinuations();
          } else if (msg.type === 'close') {
            beginClose(msg.expiresAt);
          } else if (msg.type === 'auto-continue-config') {
            if (typeof msg.enabled === 'boolean') autoContinueConfig.enabled = msg.enabled;
            autoContinueConfig.maxPerTurn = clampInt(msg.maxPerTurn, autoContinueConfig.maxPerTurn, 0, 10);
            autoContinueConfig.breakerMax = clampInt(msg.breakerMax, autoContinueConfig.breakerMax, 1, 100);
          }
        } catch {
          conn.destroy();
        }
      });
      conn.on('error', () => {});
      conn.once('close', () => {
        if (socket === conn) {
          socket = null;
          // Survive plugin reload: never kill child or permanently jam sends when daemon reloads plugin.
          if (!closing) blocked = false;
        }
        reader.close();
        scheduleReconnect();
      });
    } catch {
      scheduleReconnect();
    }
  }

  void connectGuard();

  async function ensureControlSocketForExit(timeoutMs = 1_500) {
    if (socket && !socket.destroyed && !socket.writableEnded && socket.writable) return true;
    let endpoint;
    try {
      endpoint = JSON.parse(await readFile(join(directory, 'runtime-endpoint.json'), 'utf8'));
    } catch {
      return false;
    }
    if (endpoint?.version !== 1 || typeof endpoint.token !== 'string' || !/^[a-f0-9]{64}$/.test(endpoint.token)) {
      return false;
    }
    if (typeof endpoint.address !== 'string' ||
        (isWindows ? !endpoint.address.startsWith('\\\\.\\pipe\\paseo-agy-') : !endpoint.address.startsWith(`${directory}/agy-`))) {
      return false;
    }
    return await new Promise((resolve) => {
      let settled = false;
      const conn = createConnection(endpoint.address);
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) {
          try { conn.destroy(); } catch {}
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      conn.on('error', () => finish(false));
      conn.once('connect', () => {
        conn.resume();
        socket = conn;
        sendControl({
          type: 'hello',
          token: endpoint.token,
          agentId,
          bridgePid: process.pid,
          childPid: lastChildPid,
          email,
          auth: authEvidence,
          starting: initializing,
          busy: Boolean(exitSnapshot?.wasBusy),
          ready: Boolean(email && sessions.size > 0),
          sessionIds: [...sessions],
        });
        finish(true);
      });
    });
  }

  const parentReader = createInterface({ input: process.stdin, crlfDelay: Infinity });

  let resolveParentClosed;
  const parentClosed = new Promise((resolve) => { resolveParentClosed = resolve; });
  const markParentClosed = () => {
    if (parentEnded) return;
    parentEnded = true;
    if (!ended && !controlCloseRequested && isBusy()) {
      captureExitSnapshot();
    }
    resolveParentClosed();
    // v0.7.4 G4：父进程断开时清理续跑（外层传输已不可用，仅清定时器与状态）。
    abortAllContinuations('parent-disconnected');
    cancelOpenRetry('parent-disconnected');
    if (!ended) {
      try { child?.stdin.end(); } catch {}
    }
  };
  parentReader.once('close', markParentClosed);
  process.stdin.once('end', markParentClosed);

  // A3 + R260: SIGTERM/SIGINT 清洁退出——记录信号与退出前快照，中止续跑与 open 重试、
  // 终止子进程；不在此抢先 unlinkSync(logPath)，改为由 runAcp 统一先读有界临终日志尾段再
  // 清理 logPath，避免销毁现场日志。独立具名监听器在退出前精准 removeListener。
  function handleTerminationSignal(sig) {
    if (!receivedSignal) receivedSignal = sig;
    signalReceived = true;
    captureExitSnapshot();
    if (!closing && !ended) {
      closing = true;
      blocked = true;
      abortAllContinuations('closing-while-held');
      cancelOpenRetry('closing');
      sendControl({ type: 'closing' });
    }
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (child) terminateChild(child, null);
    resolveParentClosed();
    process.removeListener('SIGTERM', onSigTerm);
    process.removeListener('SIGINT', onSigInt);
  }
  const onSigTerm = () => handleTerminationSignal('SIGTERM');
  const onSigInt = () => handleTerminationSignal('SIGINT');
  process.on('SIGTERM', onSigTerm);
  process.on('SIGINT', onSigInt);

  parentReader.on('line', (line) => {
    let frame;
    try { frame = readFrame(line); } catch { return; }
    if (ended) {
      if (closing && frame.method && frame.id !== undefined) {
        registerBlockedPrompt(frame);
        output({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: BLOCKED_MSG } });
      }
      return;
    }

    if (!frame.method) {
      if (frame.id !== undefined) {
        const req = childRequests.get(keyOf(frame.id));
        if (req?.method === 'terminal/create' && frame.result?.terminalId) terminals.add(frame.result.terminalId);
        if ((req?.method === 'terminal/release' || req?.method === 'terminal/wait_for_exit') && !frame.error) terminals.delete(req.terminal);
        childRequests.delete(keyOf(frame.id));
      }
      writeChild(`${line}\n`);
      publish();
      return;
    }

    if (frame.method === 'session/cancel') {
      const sid = frame.params?.sessionId;
      for (const req of parentRequests.values()) {
        if (!sid || req.sessionId === sid) req.noticeExcluded = true;
      }
      // v0.7.4 G4：用户取消立即中止续跑并按 cancelled 结算外层。
      if (sid) abortContinuation(sid, 'user-cancel');
      // A4：初始 open 重试期间的用户取消同样干净中止（匹配会话或无会话定向）。
      if (openRetryState && (!sid || sid === openRetryState.sessionId)) cancelOpenRetry('user-cancel');
      if (frame.id === undefined) {
        if (!closing) writeChild(`${line}\n`);
        return;
      }
    }

    if (frame.id === undefined) {
      // A4：记录 initialize 之后、首个 SESSION_OPEN 之前的父→子通知（至多 16 条），
      // 供换新子进程重试时按原顺序重放。
      if (savedInitSeen && sessions.size === 0 && !openRetryState && savedPreOpenNotifications.length < 16) {
        savedPreOpenNotifications.push({ method: frame.method, params: frame.params });
      }
      writeChild(`${line}\n`);
      return;
    }

    const isPrompt = frame.method === 'session/prompt' || frame.method === 'session/steer';
    if (isPrompt && (closing || blocked)) {
      registerBlockedPrompt(frame);
      output({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: BLOCKED_MSG } });
      return;
    }
    if (closing) {
      registerBlockedPrompt(frame);
      output({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: BLOCKED_MSG } });
      return;
    }

    // A4：记录父进程 initialize 参数，作为重试时私有 initialize 的载荷。
    if (frame.method === 'initialize') {
      savedInitParams = frame.params ?? {};
      savedInitSeen = true;
    }

    const reqKey = keyOf(frame.id);
    const sessionId = typeof frame.params?.sessionId === 'string' ? frame.params.sessionId : undefined;
    // v0.7.4 G4：同会话的新 prompt/steer 或会话打开/重载到达时，先中止续跑让出。
    if (sessionId && (isPrompt || SESSION_OPEN.has(frame.method)) && continuations.has(sessionId)) {
      abortContinuation(sessionId, isPrompt ? 'new-prompt' : 'session-open');
    }
    const req = {
      method: frame.method,
      sessionId,
      quotaSessionId: frame.method === 'session/prompt' ? sessionId : undefined,
      noticeText: '',
      noticeOverflow: false,
      noticeExcluded: false,
      recoveryConfig: undefined,
    };
    // R263：只有新的 session/prompt 才参与同会话 prompt 并发排他；session/steer、
    // session/set_config_option、session/set_mode 等非 prompt 请求绝不得毒化在途 prompt。
    // Paseo 0.23.1 的 steerPendingPrompt 会立刻结束旧 session/prompt 并由新 session/prompt
    // 接管输出：只排除更早被接替的旧 prompt，新接管的 req 保持可判定（绝不永久置 excluded）。
    if (frame.method === 'session/prompt' && sessionId) {
      for (const existing of parentRequests.values()) {
        if (existing.quotaSessionId === sessionId) existing.noticeExcluded = true;
      }
    }
    parentRequests.set(reqKey, req);
    // A4：初始 SESSION_OPEN 进入透明重试跟踪（健康/向后兼容响应会原样放行）。
    if (SESSION_OPEN.has(frame.method) && sessions.size === 0 && !openRetryState && savedInitParams) {
      openRetryState = {
        outerId: frame.id,
        outerKey: reqKey,
        method: frame.method,
        params: frame.params,
        sessionId,
        startedAt: Date.now(),
        attempt: 1,
        phase: 'open',
        eligible: true,
        bufferedLines: [],
        bufferedBytes: 0,
        timer: null,
        initTimer: null,
        openTimer: null,
        innerInitKey: null,
        innerOpenKey: null,
      };
    }
    writeChild(`${line}\n`);
    publish();
  });

  // 子进程帧处理串行化：open 重试路径含 await（日志诊断），必须保持逐帧到达顺序。
  async function handleChildLine(line) {
    let frame;
    try { frame = readFrame(line); } catch { process.stdout.write(`${line}\n`); return; }

    if (frame.method) {
      if (frame.id !== undefined) {
        childRequests.set(keyOf(frame.id), { method: frame.method, terminal: frame.params?.terminalId });
        // A4：子→父请求到达即失去透明重试资格（无法安全重放交互式请求），立即回放缓冲。
        if (openRetryState) {
          flushOpenRetryBuffer();
          openRetryState.eligible = false;
        }
      } else if (frame.method === '$/cancel_request') {
        const rid = frame.params?.requestId;
        if (typeof rid === 'string' || Number.isFinite(rid)) {
          const rk = keyOf(rid);
          if (childRequests.get(rk)?.method === 'elicitation/create') childRequests.delete(rk);
        }
      } else if (frame.method === 'session/update') {
        const sid = frame.params?.sessionId;
        const update = frame.params?.update;
        // v0.7.4 G6：bridge 自己的内层"继续"带固定标记；实时回显与 session/load 回放
        // 中凡含该标记的 user_message_chunk 整条丢弃，避免幽灵气泡与历史 diverged。
        // 用户自发消息不含标记，不受影响（确定性识别，不做内容猜测）。
        if (update?.sessionUpdate === 'user_message_chunk' &&
            typeof update.content?.text === 'string' &&
            update.content.text.includes(AUTO_CONTINUE_MARKER)) {
          return;
        }
        if (typeof sid === 'string' && isObj(update)) {
          if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
            const tid = update.toolCallId;
            if (typeof tid === 'string') {
              if (TOOL_DONE.has(update.status)) tools.delete(`${sid}:${tid}`);
              else if (typeof update.status === 'string' || update.sessionUpdate === 'tool_call') tools.add(`${sid}:${tid}`);
            }
          } else if (update.sessionUpdate === 'config_option_update') {
            // openRetryHeld 的外层占位请求不参与捕获：重试期间唯一活跃的是私有 open 请求。
            const loading = [...parentRequests.values()].filter((r) => RECOVERY_METHODS.has(r.method) && r.sessionId === sid && !r.openRetryHeld);
            if (loading.length === 1) loading[0].recoveryConfig = validConfigOptions(update.configOptions);
          }
          if (!PASSIVE_UPDATES.has(update.sessionUpdate)) {
            // R263：按同会话真实在途 session/prompt 数量判定输出归属。桥接自动续跑扣住的外层
            // 占位（heldContinuationOuter）不在子进程执行，不参与归属计数；两个真实 prompt
            // 同时在途重叠期间输出归属歧义，清空所有重叠方 noticeText 不归属任何一方。
            const activePrompts = [...parentRequests.values()].filter((r) => r.quotaSessionId === sid && !r.heldContinuationOuter);
            if (activePrompts.length === 1) {
              const activeReq = activePrompts[0];
              if (!activeReq.noticeExcluded) {
                if (update.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' || typeof update.content.text !== 'string') {
                  activeReq.noticeText = '';
                  activeReq.noticeOverflow = false;
                } else if (!activeReq.noticeOverflow) {
                  if (activeReq.noticeText.length + update.content.text.length <= 4096) activeReq.noticeText += update.content.text;
                  else { activeReq.noticeText = ''; activeReq.noticeOverflow = true; }
                }
              }
            } else if (activePrompts.length > 1) {
              for (const activeReq of activePrompts) {
                activeReq.noticeText = '';
                activeReq.noticeOverflow = false;
              }
            }
          }
        }
      }
      // A4：初始 open 重试期间缓冲 session/update（先经标记过滤与 recoveryConfig 捕获），
      // 健康结算时按到达顺序回放；溢出则立即回放并失去重试资格。
      if (openRetryState && openRetryState.eligible && frame.method === 'session/update' &&
          frame.id === undefined && sessions.size === 0) {
        const st = openRetryState;
        if (st.bufferedBytes + line.length <= OPEN_BUFFER_MAX_BYTES) {
          st.bufferedLines.push(line);
          st.bufferedBytes += line.length;
          return;
        }
        flushOpenRetryBuffer();
        st.eligible = false;
      }
      process.stdout.write(`${line}\n`);
      publish();
      return;
    }

    const reqKey = keyOf(frame.id);
    if (droppedResponseKeys.has(reqKey)) {
      droppedResponseKeys.delete(reqKey);
      return;
    }
    const req = parentRequests.get(reqKey);
    parentRequests.delete(reqKey);

    if (req?.method === 'initialize') initializing = false;

    // A4：私有 initialize 响应——干净则重放前置通知并发私有 open；出错/超时按瞬时失败。
    if (openRetryState && reqKey === openRetryState.innerInitKey) {
      const st = openRetryState;
      st.innerInitKey = null;
      if (st.initTimer) { clearTimeout(st.initTimer); st.initTimer = null; }
      if (frame.error || !isObj(frame.result)) {
        void failOpenRetryAttempt('initialize-failed');
      } else if (st.phase === 'reinit') {
        for (const note of savedPreOpenNotifications) {
          writeChild(`${JSON.stringify({ jsonrpc: '2.0', method: note.method, ...(note.params !== undefined ? { params: note.params } : {}) })}\n`);
        }
        // W1：reopen 前核预算——剩余耗尽立即失败结算，不再发私有 open。
        const rem = openRetryRemainingMs(st);
        if (rem <= 0) {
          void failOpenRetryAttempt('reopen-budget-exhausted');
          return;
        }
        st.phase = 'reopen';
        const openId = `or-open:${childGen}:${randomUUID()}`;
        st.innerOpenKey = keyOf(openId);
        parentRequests.set(st.innerOpenKey, {
          method: st.method,
          sessionId: st.sessionId,
          quotaSessionId: undefined,
          noticeText: '',
          noticeOverflow: false,
          noticeExcluded: false,
          recoveryConfig: undefined,
          isOpenRetryPrivate: true,
        });
        writeChild(`${JSON.stringify({ jsonrpc: '2.0', id: openId, method: st.method, params: st.params })}\n`);
        // W1：reopen 阶段的私有 open 响应卡死时，在剩余预算到达时精准中断。
        st.openTimer = setTimeout(() => {
          st.openTimer = null;
          void failOpenRetryAttempt('reopen-timeout');
        }, rem);
        st.openTimer.unref?.();
        publish();
      }
      return;
    }
    // A4：重试的私有 open 响应与第 1 次的外层 open 响应走统一判定。
    if (openRetryState && reqKey === openRetryState.innerOpenKey) {
      openRetryState.innerOpenKey = null;
      // W1：响应已到达，先解除 reopen 超时守卫再进入统一判定。
      if (openRetryState.openTimer) { clearTimeout(openRetryState.openTimer); openRetryState.openTimer = null; }
      await handleOpenRetryResponse(frame, req);
      return;
    }
    if (openRetryState && reqKey === openRetryState.outerKey) {
      await handleOpenRetryResponse(frame, req);
      return;
    }

    if (req?.method === 'session/close' && !frame.error && req.sessionId) {
      sessions.delete(req.sessionId);
    }

    // R34：命中软额度通知时，用同步 JSON-RPC 错误帧替代原 end_turn 帧进入后续全部分支——
    // 外层跳过 maybeContinueOnEndTurn 直接输出错误；内层经 frame.error 分支以结构化错误
    // 结算外层（settleOuter 完整保留 code/message/data 并替换为 ctx.outerId）。IPC 通知照发。
    let effectiveFrame = frame;
    if (req?.quotaSessionId) {
      if (isQuotaError(frame)) emitQuotaStop(req.quotaSessionId, 'error');
      else if (isQuotaNotice(frame, req)) {
        emitQuotaStop(req.quotaSessionId, 'notice');
        effectiveFrame = toQuotaNoticeErrorFrame(frame.id, req);
      }
    }

    // v0.7.4：内层续跑响应由续跑状态机结算外层；外层 end_turn 命中特征时扣住响应。
    if (req?.isInner) {
      const ctx = continuations.get(req.sessionId);
      if (ctx && ctx.innerKey === reqKey) handleInnerResponse(ctx, req, effectiveFrame);
      // ctx 已结算（中止兜底先到）时丢弃迟到的内层响应：私有 id 从未暴露给 Paseo。
      publish();
      return;
    }
    if (req?.method === 'session/prompt' && !effectiveFrame.error && effectiveFrame.result?.stopReason === 'end_turn' &&
        maybeContinueOnEndTurn(req, effectiveFrame, reqKey)) {
      publish();
      return;
    }

    let outLine = effectiveFrame === frame ? line : JSON.stringify(effectiveFrame);
    let outFrame = effectiveFrame;
    if (req && SESSION_OPEN.has(req.method) && !frame.error && isObj(frame.result)) {
      // A1：recoveryConfig 补丁条件升级为 !hasModelConfig——非空但缺 model 的 [mode] 同样补齐。
      if (RECOVERY_METHODS.has(req.method) && req.recoveryConfig && !hasModelConfig(frame.result.configOptions)) {
        const patched = { ...frame, result: { ...frame.result, configOptions: req.recoveryConfig } };
        const patchedLine = JSON.stringify(patched);
        if (patchedLine.length <= MAX_FRAME) {
          outFrame = patched;
          outLine = patchedLine;
        }
      }
      // A4：非初始 open 仍降级（[mode] 或日志失败）时转译为清晰错误，但不杀共享子进程。
      if (!hasModelConfig(outFrame.result.configOptions)) {
        const logFailure = await readModelConfigFailureFromLog(logPath);
        if (Array.isArray(outFrame.result.configOptions) || logFailure) {
          const retryable = logFailure ? logFailure.retryable : true;
          const detail = logFailure?.reason ?? 'missing-model-config';
          openRetryLog('failed', { method: req.method, attempt: 1, maxAttempts: 1, elapsedMs: 0, retryable, reason: detail });
          outFrame = { jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: openFailureMessage(retryable, 1, detail) } };
          outLine = JSON.stringify(outFrame);
        }
      }
    }
    if (req && SESSION_OPEN.has(req.method) && !outFrame.error) {
      const sid = outFrame.result?.sessionId ?? req.sessionId;
      if (typeof sid === 'string' && sid) sessions.add(sid);
    }
    process.stdout.write(`${outLine}\n`);
    publish();
  }

  // A3：始终轮询当前活跃子进程的日志，respawn 后 email 探测自动跟随。
  // v0.7.13：同一轮扫描同时产出鉴权证据——成功行优先（与 email 探测同口径），
  // 否则报告运行时整体未登录 / 账号级鉴权错误，供切号失败归因使用。
  function ensureAuthPoll() {
    if (pollTimer || ended) return;
    pollTimer = setInterval(async () => {
      if (ended || email) {
        clearInterval(pollTimer);
        pollTimer = null;
        return;
      }
      const found = logPath ? await scanRuntimeAuthFromLog(logPath) : null;
      if (ended || !found) return;
      if (found.state === 'authenticated' && found.email) {
        email = found.email;
        authEvidence = { state: 'authenticated', email: found.email, at: Date.now() };
        clearInterval(pollTimer);
        pollTimer = null;
        publish(true);
        return;
      }
      if (!authEvidence || authEvidence.state !== found.state) {
        authEvidence = { state: found.state, email: null, at: Date.now() };
        publish(true);
      }
    }, 250);
    pollTimer.unref();
  }
  ensureAuthPoll();

  const exitCode = await bridgeExit;
  captureExitSnapshot();
  ended = true;
  if (pollTimer) clearInterval(pollTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (forceKillTimer) clearTimeout(forceKillTimer);
  // v0.7.4 G4：子进程退出时清理续跑定时器并按 cancelled 结算仍挂起的外层。
  abortAllContinuations('child-exited');
  if (openRetryState) clearOpenRetryState();
  if (childReader) childReader.close();

  const closingBeforeExit = controlCloseRequested;
  const parentEndedAtExit = exitSnapshot.parentEnded;
  const wasBusy = exitSnapshot.wasBusy;
  const unexpectedExit = !closingBeforeExit && !(
    parentEndedAtExit &&
    !wasBusy &&
    childExitCode === 0 &&
    !childExitSignal &&
    !receivedSignal &&
    !childSpawnError
  );

  if (unexpectedExit) {
    await ensureControlSocketForExit();
    const { logTailLines, logTailTruncated } = await readLogTailForDiagnostic(logPath);
    sendControl({
      type: 'bridge-exit-diagnostic',
      agentId,
      bridgePid: process.pid,
      childPid: lastChildPid,
      childGen,
      uptimeMs: Math.max(0, Date.now() - bridgeStartedAt),
      exitCode: signalReceived ? 0 : exitCode,
      childExitCode,
      childExitSignal,
      childSpawnError,
      signalReceived,
      receivedSignal,
      closing: closingBeforeExit,
      parentEnded: parentEndedAtExit,
      wasBusy,
      pendingParentRequests: exitSnapshot.pendingParentRequests,
      pendingChildRequests: exitSnapshot.pendingChildRequests,
      activeTools: exitSnapshot.activeTools,
      activeTerminals: exitSnapshot.activeTerminals,
      sessionCount: exitSnapshot.sessionCount,
      logTailLines,
      logTailTruncated,
      at: Date.now(),
    });
  }

  if (logPath) {
    for (let i = 0; i < 3; i++) {
      try { await unlink(logPath); break; } catch (error) {
        if (error?.code === 'ENOENT') break;
        if (i < 2) await delay(50);
      }
    }
  }
  // closeAll() treats this receipt as completion. Finish log cleanup before acknowledging.
  sendControl({ type: 'exited', agentId, bridgePid: process.pid });
  const closingSocket = socket;
  try {
    if (closingSocket && !closingSocket.destroyed) {
      if (closingSocket.writableEnded) closingSocket.unref?.();
      else closingSocket.end(() => { try { closingSocket.unref?.(); } catch {} });
    }
  } catch {}
  process.removeListener('SIGTERM', onSigTerm);
  process.removeListener('SIGINT', onSigInt);
  if (closing && !parentEnded && !signalReceived) {
    // Keep the outer ACP stdio transport open until Paseo's intentional reload/session.close
    // closes stdin, preventing `[System Error] ACP transport closed unexpectedly`.
    let holdTimer;
    try {
      await Promise.race([
        parentClosed,
        new Promise((resolve) => {
          holdTimer = setTimeout(resolve, 120_000);
          holdTimer.unref();
        }),
      ]);
    } finally {
      if (holdTimer) clearTimeout(holdTimer);
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);
    try { socket?.destroy(); } catch {}
    parentReader.close();
    process.stdin.pause();
    process.exitCode = 0;
    return;
  }
  parentReader.close();
  process.stdin.pause();
  process.exitCode = signalReceived ? 0 : exitCode;
}

try {
  if (!directory || !executable || !isAbsolute(directory)) {
    throw new Error('Invalid launcher arguments: 需要绝对路径的 dataDir 与可执行文件参数。');
  }
  assertNotNestedBridge();
  const resolvedPath = resolveExecutablePath(executable);
  if (isAcp) await runAcp(resolvedPath);
  else await runPassthrough(resolvedPath);
} catch (error) {
  process.stderr.write(`${sanitizeLogText(error instanceof Error ? error.message : String(error))}\n`);
  process.exitCode = 1;
}
