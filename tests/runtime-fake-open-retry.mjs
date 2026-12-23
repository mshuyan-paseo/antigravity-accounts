// A4 进程级测试专用 fake agy 子进程：可模拟 loadCodeAssist 瞬时失败导致的降级
// configOptions（只剩 [mode]）、日志失败原因、鉴权失败、recoveryConfig 回放补丁、
// 私有 initialize 挂起/出错、reopen 期间子进程退出等场景。
// 每个子进程实例通过 dataDir 下的计数文件得知自己是第几次尝试（bridge 顺序 spawn，无竞态）。
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const logIndex = process.argv.indexOf('--log-file');
const logPath = process.argv[logIndex + 1];
// logPath = <dataDir>/agy-runtime-logs/<pid>-<gen>-<uuid>.log
const dir = dirname(dirname(logPath));
const env = process.env;
const degradeAttempts = Number(env.TEST_OPEN_DEGRADE_ATTEMPTS ?? '0') || 0;
const failLogLine = env.TEST_OPEN_FAIL_LOG ?? '';
const noAuth = env.TEST_OPEN_NO_AUTH === 'true';
const recoveryUpdate = env.TEST_OPEN_RECOVERY_UPDATE === 'true';
const openDelayMs = Number(env.TEST_OPEN_DELAY_MS ?? '0') || 0;
// 仅延迟指定尝试编号的 open 响应（0=不限制，作用于全部尝试）。用于 reopen 卡死回归：
// 第 1 次立即降级、第 2 次 open 卡死，避免全局延迟把第 1 次也拖超预算。
const openDelayAttempt = Number(env.TEST_OPEN_DELAY_ATTEMPT ?? '0') || 0;
const exitOnOpenAttempt = Number(env.TEST_OPEN_EXIT_ON_OPEN_ATTEMPT ?? '0') || 0;
const initHangAttempt = Number(env.TEST_OPEN_INIT_HANG_ATTEMPT ?? '0') || 0;
const initErrorAttempt = Number(env.TEST_OPEN_INIT_ERROR_ATTEMPT ?? '0') || 0;
// 派单 152-A 前置：仅在显式配置的尝试响应前推进测试虚拟时钟（配合 virtual-clock-preload.mjs）。
const testClockFile = env.AGY_TEST_CLOCK_FILE ?? '';
const advanceClockAttempt = Number(env.TEST_ADVANCE_CLOCK_ON_OPEN_ATTEMPT ?? '0') || 0;
const advanceClockTo = env.TEST_ADVANCE_CLOCK_TO ?? '';

const counterFile = join(dir, '.test-open-attempt-counter');
let attempt = 1;
try { attempt = (Number(readFileSync(counterFile, 'utf8')) || 0) + 1; } catch { /* first attempt */ }
writeFileSync(counterFile, String(attempt));
const degraded = attempt <= degradeAttempts;

const modeOption = {
  id: 'mode', name: 'Mode', category: 'mode', type: 'select',
  options: [{ value: 'agent', name: 'Agent' }, { value: 'chat', name: 'Chat' }],
  currentValue: 'agent',
};
const modelOption = {
  id: 'model', name: 'Model', category: 'model', type: 'select',
  options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }, { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
  currentValue: 'gemini-3-pro',
};

let logText = '';
if (!noAuth) {
  logText += `I1124 22:11:52.723069      36 server_oauth.go:226] OAuth: authenticated successfully as ${env.TEST_RUNTIME_EMAIL ?? 'user@example.test'}\n`;
}
if (failLogLine && degraded) {
  logText += `E1124 22:11:53.000000      36 server_models.go:120] ${failLogLine}\n`;
  logText += `E1124 22:11:53.100000      36 server_models.go:121] failed to get model config: context canceled\n`;
}
writeFileSync(logPath, logText);

const output = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const input = createInterface({ input: process.stdin });
const SESSION_OPEN = new Set(['session/new', 'session/load', 'session/resume', 'session/fork']);

input.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (initHangAttempt === attempt) return; // 永不回复 → bridge initTimer 超时
    if (initErrorAttempt === attempt) {
      output({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'fake initialize failure' } });
      return;
    }
    output({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (message.method === 'test/ping') {
    // 记录收到的前置通知，供测试断言重试时被按序重放。
    appendFileSync(join(dir, '.test-pings.jsonl'), `${JSON.stringify({ attempt, params: message.params ?? null })}\n`);
    return;
  }
  if (SESSION_OPEN.has(message.method)) {
    const sid = typeof message.params?.sessionId === 'string' ? message.params.sessionId : `native-new-${attempt}`;
    const respond = () => {
      if (testClockFile && advanceClockTo !== '' && attempt === advanceClockAttempt) {
        writeFileSync(testClockFile, advanceClockTo);
      }
      if (exitOnOpenAttempt === attempt) {
        process.exit(3); // reopen 期间子进程意外退出
      }
      if (Array.isArray(message.params?.testReplayFrames)) {
        for (const frame of message.params.testReplayFrames) output({ jsonrpc: '2.0', ...frame });
      }
      if (recoveryUpdate) {
        // 回放期间送达含 model 的 config_option_update，但 load 结果仍缺 model：
        // bridge 应立即用 recoveryConfig 补丁而不是 respawn。
        output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'config_option_update', configOptions: [modeOption, modelOption] } } });
        output({ jsonrpc: '2.0', id: message.id, result: { sessionId: sid, configOptions: [modeOption] } });
        return;
      }
      if (degraded) {
        output({ jsonrpc: '2.0', id: message.id, result: { sessionId: sid, configOptions: [modeOption] } });
      } else {
        output({ jsonrpc: '2.0', id: message.id, result: { sessionId: sid, configOptions: [modeOption, modelOption] } });
      }
    };
    if (openDelayMs > 0 && (openDelayAttempt === 0 || openDelayAttempt === attempt)) {
      const timer = setTimeout(respond, openDelayMs);
      timer.unref?.();
    } else {
      respond();
    }
    return;
  }
  if (message.method === 'session/prompt') {
    output({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (message.id !== undefined) {
    output({ jsonrpc: '2.0', id: message.id, result: {} });
  }
});
