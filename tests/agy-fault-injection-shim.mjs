// v0.7.4 仅测试用故障注入 shim：透明转发真实 agy acp 的全部 ACP 流量，仅在前 N 个
// session/prompt 以 end_turn 结束前追加两行“生成重试耗尽”错误文本（模拟闭源组件缺陷）。
// 绝不进入生产代码路径：生产启动包装解析的是真实 agy 可执行文件，本文件只在隔离验证中
// 以 agy.cmd 名义被 PATH 解析。用法：node agy-fault-injection-shim.mjs <real-agy> [acp args...]
// env：SHIM_FAULT_PROMPTS=N（默认 1）；SHIM_FAULT_FILE=<path> 时每次结算前从该文件读取 N
// （便于隔离验证中不重启 daemon 切换场景）。
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [realAgy, ...args] = process.argv.slice(2);
if (!realAgy) {
  process.stderr.write('fault-shim: missing real agy path argument\n');
  process.exit(1);
}
const faultFile = process.env.SHIM_FAULT_FILE;
const faultLimit = () => {
  if (faultFile) {
    try { return Number(readFileSync(faultFile, 'utf8').trim()) || 0; } catch { return 0; }
  }
  return Number(process.env.SHIM_FAULT_PROMPTS ?? '1') || 0;
};
let faulted = 0;
const child = spawn(realAgy, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
child.stdin.on('error', () => {});
const promptSessions = new Map();
const keyOf = (id) => `${typeof id}:${String(id)}`;

const parentRl = createInterface({ input: process.stdin, crlfDelay: Infinity });
parentRl.on('line', (line) => {
  try {
    const f = JSON.parse(line);
    if (f.method === 'session/prompt' && f.id !== undefined && typeof f.params?.sessionId === 'string') {
      promptSessions.set(keyOf(f.id), f.params.sessionId);
    }
  } catch { /* transparent */ }
  if (child.stdin.writable) child.stdin.write(`${line}\n`);
});
process.stdin.once('end', () => { try { child.stdin.end(); } catch {} });

const childRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
childRl.on('line', (line) => {
  let f;
  try { f = JSON.parse(line); } catch { process.stdout.write(`${line}\n`); return; }
  if (f.id !== undefined && !f.method) {
    const key = keyOf(f.id);
    const sid = promptSessions.get(key);
    if (sid && f.result?.stopReason === 'end_turn' && faulted < faultLimit()) {
      faulted += 1;
      const chunk = (text) => process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
      })}\n`);
      chunk('\n⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error\n');
      chunk('Output retries exhausted after 4 attempts');
      process.stderr.write(`[fault-shim] injected generation error #${faulted} before end_turn of prompt ${key}\n`);
    }
    if (sid) promptSessions.delete(key);
  }
  process.stdout.write(`${line}\n`);
});
child.once('exit', (code) => {
  process.exitCode = code ?? 0;
  // 子进程退出后必须释放 stdin/readline 句柄，否则调用方（如版本探测 execCommand）
  // 保持 stdin 打开时 shim 永不退出。
  parentRl.close();
  childRl.close();
  try { process.stdin.pause(); } catch {}
});
child.once('error', () => { process.exitCode = 1; });