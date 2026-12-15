import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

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
// The final-line, blank-preceding-line and code-fence guards in isQuotaNotice still apply.
const NOTICE_RE = /^(?:\u26a0\uFE0F?\s*)?Individual quota reached\.?(?:\s+Please upgrade your subscription to increase your limits\.?)?(?:\s+Resets in (?:\d{1,4}\s*h(?:\s*\d{1,2}\s*m)?(?:\s*\d{1,2}\s*s)?|\d{1,2}\s*m(?:\s*\d{1,2}\s*s)?|\d{1,2}\s*s)\.?)?\s*$/iu;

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

async function readEmailFromLog(logPath, previous) {
  if (previous) return previous;
  let handle;
  try {
    handle = await open(logPath, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - 64 * 1024);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const matches = [...text.matchAll(/^[IWEF]\d{4} \d\d:\d\d:\d\d\.\d+\s+\d+\s+server_oauth\.go:\d+\] OAuth: authenticated successfully as ([^\s,=]+@[^\s,=]+)[ \t]*\r?$/gm)];
    return matches.at(-1)?.[1]?.toLowerCase() ?? null;
  } catch {
    return previous;
  } finally {
    await handle?.close().catch(() => {});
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
  let ended = false;
  let closing = false;
  let blocked = false;
  let initializing = true;
  let email = null;
  let lastStateJson = '';
  let socket = null;
  let reconnectTimer = null;
  let reconnectDelay = 400;
  let pendingQuotaStop = null;
  let forceKillTimer = null;

  const parentRequests = new Map();
  const childRequests = new Map();
  const terminals = new Set();
  const tools = new Set();
  const sessions = new Set();

  const logDir = join(directory, 'agy-runtime-logs');
  await mkdir(logDir, { recursive: true, mode: 0o700 });
  const logPath = join(logDir, `${process.pid}-${randomUUID()}.log`);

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
  const AUTO_CONTINUE_MARKER = '<!-- paseo-agy-auto-continue:v1 -->';
  const AUTO_CONTINUE_INNER_TEXT = `继续\n${AUTO_CONTINUE_MARKER}`;
  const GEN_RETRY_LINE1 = /^(?:\u26a0\uFE0F?\s*)?agent executor error: generating and executing: A response attempt was discarded due to a generation error\.?$/i;
  const GEN_RETRY_LINE2 = /^Output retries exhausted after \d+ attempts\.?$/i;
  function clampInt(raw, fallback, min, max) {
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

  // G1：与 isQuotaNotice 相同的代码块围栏纪律。末尾两个非空行（围栏外、原文精确匹配）
  // 必须依次为 executor 错误行与重试耗尽行；围栏内引用、"> " 前缀、正文中部讨论、
  // 其后还有任何文本，一律不触发。
  function isGenRetryExhausted(text) {
    if (!text) return false;
    const lines = text.trimEnd().split(/\r?\n/u);
    let fence = null;
    for (const line of lines) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (!match) continue;
      if (!fence) fence = match[1];
      else if (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = null;
    }
    if (fence) return false;
    let last = null;
    let prev = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      if (last === null) { last = lines[i]; continue; }
      prev = lines[i];
      break;
    }
    return last !== null && prev !== null && GEN_RETRY_LINE2.test(last) && GEN_RETRY_LINE1.test(prev);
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
    autoContinueLog('abort', { sessionId: sid, count: ctx.count, phase: ctx.phase, reason });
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
    autoContinueLog('backoff', { sessionId: sid, count: ctx.count, backoffMs: delay });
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
    autoContinueLog('dock', { sessionId: ctx.sessionId, count: ctx.count, reason: 'gate-blocked' });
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
    autoContinueLog('inner', { sessionId: sid, count: ctx.count });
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
    if (!isGenRetryExhausted(req.noticeText)) return false;
    if (continuations.has(sid)) return false;
    const now = Date.now();
    if (!windowAllows(sid, now)) {
      injectNotice(sid, '\n\n> [自动续跑] 已停止自动续跑（10 分钟内续跑次数超过熔断阈值），请手动处理。\n');
      autoContinueLog('breaker', { sessionId: sid });
      return false;
    }
    const ctx = {
      sessionId: sid, outerKey: reqKey, outerId: frame.id,
      count: 1, phase: 'backoff', timer: null, abortTimer: null,
      innerKey: null, innerId: null, settled: false, aborted: false,
    };
    continuationWindow.get(sid).push(now);
    continuations.set(sid, ctx);
    // G4(a)：响应分支已把外层请求摘除；扣住期间必须放回，保持 busy=true，
    // 让 hasTurnInFlight/drain 视为在途回合，并让 cancel 的 noticeExcluded 标记可达。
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
      autoContinueLog('settle', { sessionId: ctx.sessionId, count: ctx.count, result: 'error' });
      settleOuter(ctx, frame);
      return;
    }
    const stopReason = frame.result?.stopReason;
    if (stopReason === 'end_turn' && !req.noticeExcluded && !blocked && !closing &&
        isGenRetryExhausted(req.noticeText)) {
      if (ctx.count >= autoContinueConfig.maxPerTurn) {
        injectNotice(ctx.sessionId, `\n\n> [自动续跑] 已停止自动续跑（已达单回合上限 ${autoContinueConfig.maxPerTurn} 次），请手动处理。\n`);
        autoContinueLog('stop', { sessionId: ctx.sessionId, count: ctx.count, reason: 'max-per-turn' });
        settleOuter(ctx, frame);
        return;
      }
      if (!windowAllows(ctx.sessionId, Date.now())) {
        injectNotice(ctx.sessionId, '\n\n> [自动续跑] 已停止自动续跑（10 分钟内续跑次数超过熔断阈值），请手动处理。\n');
        autoContinueLog('stop', { sessionId: ctx.sessionId, count: ctx.count, reason: 'breaker' });
        settleOuter(ctx, frame);
        return;
      }
      ctx.count += 1;
      continuationWindow.get(ctx.sessionId).push(Date.now());
      if (blocked) enterDocked(ctx);
      else startBackoff(ctx, ctx.sessionId);
      return;
    }
    autoContinueLog('settle', { sessionId: ctx.sessionId, count: ctx.count, result: stopReason ?? 'unknown' });
    settleOuter(ctx, frame);
  }

  const launchArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--log-file') i++;
    else if (!args[i].startsWith('--log-file=')) launchArgs.push(args[i]);
  }
  const child = spawnExecutable(resolvedPath, [...launchArgs, '--log-file', logPath], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  child.stdin.on('error', () => {});
  const childExit = new Promise((resolve) => {
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
  const writeChild = (text) => {
    if (!ended && child.stdin.writable) child.stdin.write(text);
  };

  const isBusy = () => parentRequests.size > 0 || childRequests.size > 0 || terminals.size > 0 || tools.size > 0;
  const currentState = () => ({
    type: 'state',
    agentId,
    bridgePid: process.pid,
    childPid: child.pid ?? null,
    email,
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
    closing = true;
    blocked = true;
    // v0.7.5：closing 保留自行中止作为兜底（正常流程 drain 就绪后才 closing，不应还有
    // 扣住的回合）；万一出现按 cancelled 结算并输出 warn 级结构化日志便于发现竞态。
    abortAllContinuations('closing-while-held');
    sendControl({ type: 'closing' });
    try { child.stdin.end(); } catch {}
    forceKillTimer = setTimeout(() => {
      if (!ended && child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch {}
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
          childPid: child.pid ?? null,
          email,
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

  const parentReader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const childReader = createInterface({ input: child.stdout, crlfDelay: Infinity });

  let parentEnded = false;
  let resolveParentClosed;
  const parentClosed = new Promise((resolve) => { resolveParentClosed = resolve; });
  const markParentClosed = () => {
    if (parentEnded) return;
    parentEnded = true;
    resolveParentClosed();
    // v0.7.4 G4：父进程断开时清理续跑（外层传输已不可用，仅清定时器与状态）。
    abortAllContinuations('parent-disconnected');
    if (!ended) {
      try { child.stdin.end(); } catch {}
    }
  };
  parentReader.once('close', markParentClosed);
  process.stdin.once('end', markParentClosed);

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
      if (frame.id === undefined) {
        if (!closing) writeChild(`${line}\n`);
        return;
      }
    }

    if (frame.id === undefined) {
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
    if (sessionId) {
      for (const existing of parentRequests.values()) {
        if (existing.sessionId === sessionId) {
          existing.noticeExcluded = true;
          req.noticeExcluded = true;
        }
      }
    }
    parentRequests.set(reqKey, req);
    writeChild(`${line}\n`);
    publish();
  });

  childReader.on('line', (line) => {
    let frame;
    try { frame = readFrame(line); } catch { process.stdout.write(`${line}\n`); return; }

    if (frame.method) {
      if (frame.id !== undefined) {
        childRequests.set(keyOf(frame.id), { method: frame.method, terminal: frame.params?.terminalId });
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
            const loading = [...parentRequests.values()].filter((r) => RECOVERY_METHODS.has(r.method) && r.sessionId === sid);
            if (loading.length === 1) loading[0].recoveryConfig = validConfigOptions(update.configOptions);
          }
          if (!PASSIVE_UPDATES.has(update.sessionUpdate)) {
            for (const req of parentRequests.values()) {
              if (req.quotaSessionId !== sid || req.noticeExcluded) continue;
              if (update.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text' || typeof update.content.text !== 'string') {
                req.noticeText = '';
                req.noticeOverflow = false;
              } else if (!req.noticeOverflow) {
                if (req.noticeText.length + update.content.text.length <= 4096) req.noticeText += update.content.text;
                else { req.noticeText = ''; req.noticeOverflow = true; }
              }
            }
          }
        }
      }
      process.stdout.write(`${line}\n`);
      publish();
      return;
    }

    const reqKey = keyOf(frame.id);
    const req = parentRequests.get(reqKey);
    parentRequests.delete(reqKey);

    if (req?.method === 'initialize') initializing = false;
    if (req && SESSION_OPEN.has(req.method) && !frame.error) {
      const sid = frame.result?.sessionId ?? req.sessionId;
      if (typeof sid === 'string' && sid) sessions.add(sid);
    }
    if (req?.method === 'session/close' && !frame.error && req.sessionId) {
      sessions.delete(req.sessionId);
    }

    if (req?.quotaSessionId) {
      if (isQuotaError(frame)) emitQuotaStop(req.quotaSessionId, 'error');
      else if (isQuotaNotice(frame, req)) emitQuotaStop(req.quotaSessionId, 'notice');
    }

    // v0.7.4：内层续跑响应由续跑状态机结算外层；外层 end_turn 命中特征时扣住响应。
    if (req?.isInner) {
      const ctx = continuations.get(req.sessionId);
      if (ctx && ctx.innerKey === reqKey) handleInnerResponse(ctx, req, frame);
      // ctx 已结算（中止兜底先到）时丢弃迟到的内层响应：私有 id 从未暴露给 Paseo。
      publish();
      return;
    }
    if (req?.method === 'session/prompt' && !frame.error && frame.result?.stopReason === 'end_turn' &&
        maybeContinueOnEndTurn(req, frame, reqKey)) {
      publish();
      return;
    }

    let outLine = line;
    if (req && RECOVERY_METHODS.has(req.method) && req.recoveryConfig && !frame.error && isObj(frame.result)) {
      const cfg = frame.result.configOptions;
      if (cfg == null || (Array.isArray(cfg) && cfg.length === 0)) {
        const patched = JSON.stringify({ ...frame, result: { ...frame.result, configOptions: req.recoveryConfig } });
        if (patched.length <= MAX_FRAME) outLine = patched;
      }
    }
    process.stdout.write(`${outLine}\n`);
    publish();
  });

  const pollTimer = setInterval(async () => {
    if (ended || email) {
      clearInterval(pollTimer);
      return;
    }
    const found = await readEmailFromLog(logPath, null);
    if (found && !ended) {
      email = found;
      clearInterval(pollTimer);
      publish(true);
    }
  }, 250);
  pollTimer.unref();

  const exitCode = await childExit;
  ended = true;
  clearInterval(pollTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (forceKillTimer) clearTimeout(forceKillTimer);
  // v0.7.4 G4：子进程退出时清理续跑定时器并按 cancelled 结算仍挂起的外层。
  abortAllContinuations('child-exited');
  for (let i = 0; i < 3; i++) {
    try { await unlink(logPath); break; } catch { if (i < 2) await delay(50); }
  }
  // closeAll() treats this receipt as completion. Finish log cleanup before acknowledging.
  sendControl({ type: 'exited', agentId, bridgePid: process.pid });
  try { socket?.end(); } catch {}
  if (closing && !parentEnded) {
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
  process.exitCode = exitCode;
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
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
