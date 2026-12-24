// C2 convergence structural regression (dispatch 65-C closing commit): every runtime ERROR-text
// console output in this repo must go through the repo redaction funnel (sanitizeLogText:
// emails + home paths + credentials + public IPs, AG-R1 dispatch 140-A upgrade, + 300-char
// cap). Repo pattern: source-structure assertions (contribute() cannot be safely instantiated in
// a unit test — see unhandled-rejection-wiring.test.ts). Operational structured lines (election /
// quota / auto-continue / open-retry / audit) are account-free or pre-masked by construction and
// are covered by their own suites; this gate locks the free-text ERROR outputs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";

const indexSource = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");
const wincredSource = readFileSync(fileURLToPath(new URL("../server/wincred.ts", import.meta.url)), "utf8");
const transactionSource = readFileSync(fileURLToPath(new URL("../server/transaction.ts", import.meta.url)), "utf8");

/** Every console.error/warn call in the source, with its full (possibly multi-line) argument text. */
function consoleCalls(source: string, method: "error" | "warn"): string[] {
  const calls: string[] = [];
  const marker = `console.${method}(`;
  let idx = source.indexOf(marker);
  while (idx !== -1) {
    let depth = 1;
    let i = idx + marker.length;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      i += 1;
    }
    calls.push(source.slice(idx, i));
    idx = source.indexOf(marker, i);
  }
  return calls;
}

test("C2 wiring: every console.error in index.server.ts redacts emails and caps length", () => {
  const calls = consoleCalls(indexSource, "error");
  assert.ok(calls.length >= 3, "expected the startup/tick readEmail + syncAccounts error outputs");
  for (const call of calls) {
    assert.match(call, /sanitizeLogText\(/, `console.error must use the full redaction funnel: ${call.slice(0, 120)}`);
    assert.match(call, /maxLength:\s*300/, `console.error must cap length at 300 via master maxLength: ${call.slice(0, 120)}`);
    assert.ok(!/sanitizeLogText\([^\n]*\)\.slice\(/.test(call), `post-redaction manual slice is forbidden: ${call.slice(0, 120)}`);
  }
});

test("C2 wiring: the startup/tick failure outputs no longer print raw err.message", () => {
  assert.ok(!indexSource.includes('failed:", err instanceof Error ? err.message : String(err)'),
    "raw err.message must not reach console.error unredacted");
  assert.match(indexSource, /startup readEmail failed:", sanitizeLogText\(/);
  assert.match(indexSource, /startup syncAccounts failed:", sanitizeLogText\(/);
  assert.match(indexSource, /tick readEmail failed:", sanitizeLogText\(/);
});

test("C2 wiring: the legacy cleanup pending warning redacts and caps its error text", () => {
  const calls = consoleCalls(indexSource, "warn").filter((c) => c.includes("legacy launch cleanup pending"));
  assert.equal(calls.length, 1, "exactly one cleanup-pending warning");
  assert.match(calls[0]!, /sanitizeLogText\(cleanup\.error,\s*\{\s*maxLength:\s*300,\s*truncationMarker:\s*""\s*\}\)/);
});

test("C2 wiring: the wincred rebuild warning redacts and caps the helper error text", () => {
  const calls = consoleCalls(wincredSource, "warn").filter((c) => c.includes("WinCred helper will be rebuilt"));
  assert.equal(calls.length, 1, "exactly one rebuild warning");
  assert.match(calls[0]!, /sanitizeLogText\(error\.message,\s*\{\s*maxLength:\s*300,\s*truncationMarker:\s*""\s*\}\)/);
  assert.match(wincredSource, /import \{ sanitizeLogText \} from "\.\/error-log\.ts"/);
});

test("C2 wiring: the async failure funnel and job-failure texts keep the redaction authority", () => {
  // logAsyncFailure (fire-and-forget entries) and safeJobErrorMessage (job/spool failures) are the
  // two existing funnels; every console.error in transaction.ts must route through the latter.
  assert.match(indexSource, /function logAsyncFailure[\s\S]*?sanitizeLogText\(message,\s*\{\s*maxLength:\s*300,\s*truncationMarker:\s*""\s*\}\)/);
  assert.match(transactionSource, /function safeJobErrorMessage[\s\S]*?sanitizeLogText\(message,\s*\{\s*maxLength:\s*300,\s*truncationMarker:\s*""\s*\}\)/);
  const calls = consoleCalls(transactionSource, "error");
  assert.ok(calls.length >= 3, "expected job/recovery/spool failure outputs");
  for (const call of calls) {
    assert.match(call, /safeJobErrorMessage\(/, `transaction console.error must use the funnel: ${call.slice(0, 120)}`);
  }
});

test("AG-R1 wiring: the funnel redacts home paths and the bridge carries the same rule", () => {
  const errorLogSource = readFileSync(fileURLToPath(new URL("../server/error-log.ts", import.meta.url)), "utf8");
  const funnelBody = errorLogSource.slice(errorLogSource.indexOf("export function sanitizeLogText"), errorLogSource.indexOf("export interface ErrorLogTail"));
  assert.match(funnelBody, /redactPrivateText\([\s\S]*mode: "home"/, "sanitizeLogText delegates shared home-mode redaction (144-A)");
  assert.match(funnelBody, /network:\s*AG_NETWORK_REDACTION/, "sanitizeLogText opts into AG declarative ipv4:all network policy");
  assert.ok(!errorLogSource.includes("maskPublicIps"), "local maskPublicIps post-pass deleted");
  assert.match(errorLogSource, /export function redactHomePath/, "redactHomePath is exported for deterministic tests");
  // 144-A：声明的公开 maskEmails 也走共享全路径/凭据/邮箱漏斗；notifications 的部分打码保留独立语义。
  const maskBody = errorLogSource.slice(errorLogSource.indexOf("export function maskEmails"), errorLogSource.indexOf("export function redactHomePath"));
  assert.ok(maskBody.includes("redactPrivateText") && maskBody.includes("[email-redacted]"), "public maskEmails is shared-redaction safe");
  const notificationsSource = readFileSync(fileURLToPath(new URL("../server/notifications.ts", import.meta.url)), "utf8");
  // 229-1/U3：通知自由文本改走新母版默认整段遮蔽 [邮箱已隐藏]，删除旧 emailPlaceholder 回调；
  // 结构化账号字段仍由独立 maskEmail 部分打码。
  const notificationMailBody = notificationsSource.slice(notificationsSource.indexOf("export function maskEmails"), notificationsSource.indexOf("export interface AccountNotifierOptions"));
  assert.match(notificationMailBody, /redactPrivateText\([\s\S]*?redactEmails:\s*true/, "notifications delegates free-text email recognition to the shared master");
  assert.ok(!notificationMailBody.includes("emailPlaceholder"), "free-text whole masking uses master default, no partial callback/placeholder override");
  assert.ok(!notificationMailBody.includes("maskEmail(address)"), "partial callback removed from free text");
  assert.ok(!notificationsSource.includes("EMAIL_IN_TEXT"), "the local ASCII email regex copy is deleted");
  assert.match(notificationMailBody, /maxLength:\s*limit\.maxLength/, "notification free-text cap moves into master maxLength");
  assert.ok(!/maskEmails\(input\.detail\)\.slice\(0,\s*500\)/.test(notificationsSource), "no post-redaction manual slice in notifier");
  // 140-A 补充：显示级漏斗与面板出口接线。
  assert.match(errorLogSource, /export function redactAbsolutePaths/, "display-tier all-path redaction exported");
  assert.match(errorLogSource, /export function sanitizeDisplayText/, "display funnel exported");
  const tailBody = errorLogSource.slice(errorLogSource.indexOf("export async function readErrorLogTail"));
  assert.match(tailBody, /sanitizeDisplayText\(line,\s*\{\s*maxLength:\s*lineMaxChars,\s*truncationMarker:\s*"…"\s*\}\)/, "error.log panel lines use display funnel with master maxLength");
  const rpcBoundary = readFileSync(fileURLToPath(new URL("../server/rpc-boundary.ts", import.meta.url)), "utf8");
  assert.match(rpcBoundary, /sanitizeDisplayText\(message\)/, "RPC boundary uses the display funnel");
  const bridgeSource = readFileSync(fileURLToPath(new URL("../runtime/agy-bridge.mjs", import.meta.url)), "utf8");
  assert.match(bridgeSource, /import \{ redactPrivateText \} from '\.\/private-text-redaction\.mjs'/, "bridge imports generated shared module");
  assert.ok(!bridgeSource.includes("function redactHomePaths"), "bridge local path regex copy removed");
  const generated = readFileSync(fileURLToPath(new URL("../server/runtime-assets.generated.ts", import.meta.url)), "utf8");
  assert.ok(generated.includes("redactPrivateText") && generated.includes("forward-unc"), "regenerated runtime assets embed the shared redaction module");
  const switchGuardSource = readFileSync(fileURLToPath(new URL("../server/switch-guard.ts", import.meta.url)), "utf8");
  assert.match(switchGuardSource, /sanitizeLogText\(raw,\s*\{\s*maxLength:\s*MAX_LOG_MESSAGE_CHARS,\s*truncationMarker:\s*""\s*\}\)/, "switch-guard diagnostics use master maxLength");
  assert.match(bridgeSource, /maxLength,\s*\n\s*truncationMarker:\s*''/, "bridge redactDiagnostic delegates cap to master maxLength");
  assert.match(bridgeSource, /maxLength:\s*cap,\s*\n\s*truncationMarker:\s*'…'/, "bridge log funnel delegates cap to master maxLength");
});
