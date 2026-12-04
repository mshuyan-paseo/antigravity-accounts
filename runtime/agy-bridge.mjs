import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { isAbsolute, join } from 'node:path';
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
const NOTICE_RE = /^\u26a0\uFE0F? Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?:\d{1,4}h)?(?:\d{1,2}m)?\d{1,2}s\.$/u;

const keyOf = (id) => `${typeof id}:${String(id)}`;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const upper = (v) => (typeof v === 'string' ? v.toUpperCase() : undefined);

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
        /^You have exhausted your capacity on this model\.\s+Your quota will (?:be )?reset (?:after|at|in)\s+\S/i.test(msg)) {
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

async function runPassthrough() {
  const allowed = (args.length === 1 && ['--version', '--help', 'version', 'models'].includes(args[0])) ||
    (args.includes('-p') && args.includes('/usage') && args.includes('--output-format'));
  if (!allowed) throw new Error('Unsupported agy helper command');
  const child = spawn(executable, args, { stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true });
  const exit = await new Promise((resolve) => {
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
  process.exitCode = exit;
}

async function runAcp() {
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

  const launchArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--log-file') i++;
    else if (!args[i].startsWith('--log-file=')) launchArgs.push(args[i]);
  }
  const child = spawn(executable, [...launchArgs, '--log-file', logPath], {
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
    if (!socket || socket.destroyed) return false;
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
      });
      reader.on('line', (line) => {
        try {
          if (line.length > 64 * 1024) { conn.destroy(); return; }
          const msg = JSON.parse(line);
          if (msg.type === 'gate') {
            blocked = msg.blocked === true;
          } else if (msg.type === 'close') {
            beginClose(msg.expiresAt);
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
      output({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: BLOCKED_MSG } });
      return;
    }
    if (closing) {
      output({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: BLOCKED_MSG } });
      return;
    }

    const reqKey = keyOf(frame.id);
    const sessionId = typeof frame.params?.sessionId === 'string' ? frame.params.sessionId : undefined;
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
  if (!directory || !executable || !isAbsolute(directory) || !isAbsolute(executable)) {
    throw new Error('Invalid launcher arguments');
  }
  if (isAcp) await runAcp();
  else await runPassthrough();
} catch {
  process.stderr.write(`${BLOCKED_MSG}\n`);
  process.exitCode = 1;
}
