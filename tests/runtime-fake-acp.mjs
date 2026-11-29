import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logIndex = process.argv.indexOf('--log-file');
writeFileSync(process.argv[logIndex + 1], `I1124 22:11:52.723069      36 server_oauth.go:226] OAuth: authenticated successfully as ${process.env.TEST_RUNTIME_EMAIL}\nDUMMY text says OAuth: authenticated successfully as unrelated@example.com\n`);

const output = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const input = createInterface({ input: process.stdin });
if (process.env.TEST_RUNTIME_LINGER_AFTER_INPUT === 'true') {
  input.once('close', () => setTimeout(() => {}, 14_000));
}
let runningPrompt;
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'session/load' || message.method === 'initialize') {
    output({ jsonrpc: '2.0', id: message.id, result: {} });
  } else if (['session/prompt', 'session/cancel'].includes(message.method) && Array.isArray(message.params?.testFrames)) {
    for (const frame of message.params.testFrames) output({ jsonrpc: '2.0', ...frame });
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
