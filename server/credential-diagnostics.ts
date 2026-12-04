import type { ExecFileException } from "node:child_process";

// Keep only structured diagnostics emitted by the bundled helpers and known tool
// diagnostics. Arbitrary subprocess text can contain tokens even without a key label.
export function safeStderrTail(value: unknown): string {
  if (typeof value !== "string") return "";
  const safe = value.split(/\r?\n/).flatMap((line) => {
    const helper = /^credential-helper (?:python|win32) (?:[A-Za-z][A-Za-z0-9.]{0,79}) (?:errno=(?:-?\d{1,10}|none)|win32=\d{1,10}|hresult=0x[0-9a-f]{8})$/i.exec(line.trim());
    if (helper) return [helper[0]];
    const compiler = /\b(error|warning) (CS\d{4})\b/i.exec(line);
    if (compiler) return [compiler[1] + " " + compiler[2]];
    const os = /\b(?:Permission denied|Access is denied|No such file or directory|Operation not permitted|File not found)\b/i.exec(line);
    return os ? [os[0]] : [];
  });
  return safe.join(" | ").slice(-500);
}

export function subprocessFailure(error: unknown, stage: string, timeoutMs: number, includeCompilerStdout = false): string {
  const failure = error as (ExecFileException & { stderr?: string; stdout?: string }) | null;
  const fields = [stage];
  if (typeof failure?.code === "number") fields.push("exit=" + failure.code);
  else if (typeof failure?.code === "string" && /^(?:E[A-Z0-9_]{1,30}|UNKNOWN)$/.test(failure.code)) {
    fields.push("code=" + failure.code);
  }
  if (failure?.signal && /^SIG[A-Z0-9]+$/.test(failure.signal)) fields.push("signal=" + failure.signal);
  // execFile only calls kill here on timeout or maxBuffer overflow; the latter has its own code.
  if (failure?.killed && failure.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") fields.push("timeout=" + timeoutMs + "ms");
  const stderr = safeStderrTail([includeCompilerStdout ? failure?.stdout : "", failure?.stderr].filter(Boolean).join("\n"));
  if (stderr) fields.push("diagnostic=" + stderr);
  if (fields.length === 1) fields.push("unexpected subprocess failure");
  return fields.join(" ");
}
