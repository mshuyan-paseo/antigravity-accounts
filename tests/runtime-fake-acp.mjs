import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logIndex = process.argv.indexOf('--log-file');
// v0.7.13: optional auth-failure modes for switch-attribution tests. The log shapes
// mirror the real agy markers captured in the 2026-12-17 incident evidence.
const authFailure = process.env.TEST_RUNTIME_AUTH_FAILURE;
const logText = authFailure === 'silent-signin'
  ? `W1217 04:49:18.119348      51 composite_token_storage.go:699] Failed to load stored token from keyring, falling back to file: failed to unlock correct collection '/org/freedesktop/secrets/aliases/default'\nI1217 04:49:18.130124      51 boot.go:103] Silent sign-in failed; session requests fail with auth_required until the client signs in.\n`
  : authFailure === 'account-error'
    ? `E1217 04:49:18.130124      51 oauth.go:100] token refresh failed: invalid_grant (token revoked)\n`
    : `I1124 22:11:52.723069      36 server_oauth.go:226] OAuth: authenticated successfully as ${process.env.TEST_RUNTIME_EMAIL}\nDUMMY text says OAuth: authenticated successfully as unrelated@example.com\n`;
writeFileSync(process.argv[logIndex + 1], logText);

const output = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const input = createInterface({ input: process.stdin });
if (process.env.TEST_RUNTIME_LINGER_AFTER_INPUT === 'true') {
  input.once('close', () => setTimeout(() => {}, 14_000));
}
let runningPrompt;
// v0.7.4 continuation tests: the bridge's inner "继续" carries a fixed marker; respond with a
// clean end_turn (or, for the first TEST_RUNTIME_INNER_ERROR_ROUNDS marked prompts, with the
// generation-retry-exhausted tail again to exercise multi-round continuation).
const AUTO_CONTINUE_MARKER = '<!-- paseo-agy-auto-continue:v1 -->';
const genErrorTail = (sessionId) => [
  { method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error\n' } } } },
  { method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Output retries exhausted after 4 attempts' } } } },
];
// R150: agy may surface an API validation error as ordinary assistant text with a normal
// end_turn. TEST_RUNTIME_INNER_ERROR_TAIL=invalid-argument-400 makes every failing inner
// "继续" round replay that real stream shape (leading blank line + warning emoji + exact tail).
const invalidArgumentTail = (sessionId) => [
  { method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n⚠️ INVALID_ARGUMENT (code 400): Request contains an invalid argument.' } } } },
];
const innerErrorTailKind = process.env.TEST_RUNTIME_INNER_ERROR_TAIL === 'invalid-argument-400' ? 'invalid-argument-400' : 'gen-retry-exhausted';
let markedPromptCount = 0;
const innerErrorRounds = Number(process.env.TEST_RUNTIME_INNER_ERROR_ROUNDS ?? '0') || 0;
const innerDelayMs = Number(process.env.TEST_RUNTIME_INNER_DELAY_MS ?? '0') || 0;
// R34 (dispatch 106-C): when set, the inner marked "continue" prompt ends with a soft-quota
// notice tail (assistant text + normal end_turn), exactly like agy 1.5.31/1.6.x on exhaustion.
const innerQuotaNotice = process.env.TEST_RUNTIME_INNER_QUOTA_NOTICE === '1';
const delayedResults = new Map();
// R263 test-only timing hooks: Paseo 0.23.1 steerPendingPrompt sends a NEW session/prompt while the
// previous one is still in flight; agy immediately ends the old prompt and the new one takes over.
// testSteerable holds a prompt until the next session/prompt arrives; testHoldPrompt keeps it in
// flight until a test/emit control frame releases it explicitly; test/emit injects arbitrary child
// frames in order (used to model ambiguous overlap output and deterministic release ordering).
const steerablePrompts = [];
const cancelPrompt = (id) => {
  const timer = delayedResults.get(id);
  if (timer) { clearTimeout(timer); delayedResults.delete(id); }
  output({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
  if (runningPrompt === id) runningPrompt = undefined;
};
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'test/emit') {
    for (const frame of Array.isArray(message.params?.frames) ? message.params.frames : []) {
      output({ jsonrpc: '2.0', ...frame });
    }
    output({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }
  if (message.method === 'session/prompt' && steerablePrompts.length > 0) {
    while (steerablePrompts.length > 0) {
      const previousId = steerablePrompts.shift();
      output({ jsonrpc: '2.0', id: previousId, result: { stopReason: 'end_turn' } });
      if (runningPrompt === previousId) runningPrompt = undefined;
    }
  }
  if (message.method === 'session/load' || message.method === 'initialize') {
    // v0.7.4 G6 tests: optional replay frames emitted before the load result.
    if (Array.isArray(message.params?.testReplayFrames)) {
      for (const frame of message.params.testReplayFrames) output({ jsonrpc: '2.0', ...frame });
    }
    if (authFailure && message.method === 'session/load') {
      output({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Authentication required' } });
    } else {
      output({ jsonrpc: '2.0', id: message.id, result: {} });
    }
  } else if (['session/prompt', 'session/cancel'].includes(message.method) && Array.isArray(message.params?.testFrames)) {
    for (const frame of message.params.testFrames) output({ jsonrpc: '2.0', ...frame });
    // v0.7.4 G2 tests: optionally settle this prompt with end_turn later (noticeExcluded shaping).
    const delay = Number(message.params?.testResultDelayMs ?? '0') || 0;
    if (delay > 0 && message.method === 'session/prompt') {
      runningPrompt = message.id;
      const timer = setTimeout(() => {
        delayedResults.delete(message.id);
        if (runningPrompt === message.id) runningPrompt = undefined;
        output({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      }, delay);
      timer.unref?.();
      delayedResults.set(message.id, timer);
    }
  } else if (message.method === 'session/prompt' && message.params?.testSteerable === true) {
    runningPrompt = message.id;
    steerablePrompts.push(message.id);
  } else if (message.method === 'session/prompt' && message.params?.testHoldPrompt === true) {
    runningPrompt = message.id;
    output({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: message.params?.sessionId ?? 'native-1',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: `hold-ack:${message.id}`, description: 'test hold acknowledged' }],
        },
      },
    });
  } else if (['session/steer', 'session/set_config_option', 'session/set_mode'].includes(message.method)) {
    if (message.id !== undefined) output({ jsonrpc: '2.0', id: message.id, result: {} });
  } else if (message.method === 'session/cancel' && message.id === undefined) {
    // v0.7.4 G4 tests: a cancel notification settles the running prompt as cancelled.
    if (runningPrompt !== undefined) cancelPrompt(runningPrompt);
  } else if (message.method === 'session/prompt' && JSON.stringify(message.params?.prompt ?? []).includes(AUTO_CONTINUE_MARKER)) {
    markedPromptCount += 1;
    const respond = () => {
      if (runningPrompt !== message.id) return; // cancelled meanwhile
      if (markedPromptCount <= innerErrorRounds) {
        const tailFrames = innerErrorTailKind === 'invalid-argument-400'
          ? invalidArgumentTail(message.params?.sessionId ?? 'preserved-native-id')
          : genErrorTail(message.params?.sessionId ?? 'preserved-native-id');
        for (const frame of tailFrames) output({ jsonrpc: '2.0', ...frame });
      } else if (innerQuotaNotice) {
        output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params?.sessionId ?? 'preserved-native-id', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "继续尝试。\n\nYou've reached your quota limit. Resets in 2h3m4s." } } } });
      } else {
        output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params?.sessionId ?? 'preserved-native-id', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已继续完成任务。' } } } });
      }
      output({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      runningPrompt = undefined;
    };
    if (innerDelayMs > 0) {
      runningPrompt = message.id;
      const timer = setTimeout(respond, innerDelayMs);
      timer.unref?.();
    } else {
      runningPrompt = message.id;
      respond();
    }
  } else if (message.method === 'session/prompt') {
    runningPrompt = message.id;
    output({ jsonrpc: '2.0', id: 'permission', method: 'session/request_permission', params: {} });
  } else if (message.id === 'permission' && runningPrompt !== undefined) {
    output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'preserved-native-id', update: { sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'in_progress' } } });
    output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'preserved-native-id', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' } } });
    output({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'preserved-native-id', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool', title: 'final label' } } });
    output({ jsonrpc: '2.0', id: runningPrompt, result: { stopReason: 'end_turn' } });
    runningPrompt = undefined;
  }
});
