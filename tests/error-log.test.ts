import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ERROR_LOG_LINE_MAX_CHARS, ERROR_LOG_TAIL_MAX_BYTES, ERROR_LOG_TAIL_MAX_LINES,
  maskEmails, readErrorLogTail, sanitizeLogText,
} from "../server/error-log.ts";

test("sanitizeLogText redacts emails, Authorization, cookies and key-value secrets", () => {
  const line =
    "2026-12-10T16:28:36+08:00 ERROR [owner@example.test] loadCodeAssist network error " +
    "Authorization: Bearer abcdef1234567890abcdef token=ya29.a0AfB_byC-example " +
    "cookie: sessionid=abc123; csrftoken=xyz789";
  const out = sanitizeLogText(line);
  assert.doesNotMatch(out, /owner@example\.test/);
  assert.doesNotMatch(out, /abcdef1234567890abcdef/);
  assert.doesNotMatch(out, /ya29\./);
  assert.doesNotMatch(out, /sessionid=abc123/);
  assert.doesNotMatch(out, /csrftoken=xyz789/);
  assert.match(out, /\[email-redacted\]/);
  assert.match(out, /Authorization: \[redacted\]/);
  assert.match(out, /cookie: \[redacted\]/);
  // Diagnostic shape survives.
  assert.match(out, /2026-12-10T16:28:36\+08:00 ERROR/);
  assert.match(out, /loadCodeAssist network error/);
});

test("sanitizeLogText covers JSON-style secrets, JWTs, OAuth tokens and public IPs", () => {
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const samples: Array<[string, RegExp]> = [
    [`"access_token": "ya29.secret-value"`, /ya29\.secret-value/],
    [`"refresh_token":"1//0gEXAMPLE-refresh"`, /1\/\/0gEXAMPLE-refresh/],
    [`api_key=AIzaSyD-abc123DEF456`, /AIzaSyD-abc123DEF456/],
    [`password: hunter2secret`, /hunter2secret/],
    [`client_secret=GOCSPX-exampleSecret`, /GOCSPX-exampleSecret/],
    [`upstream rejected bearer abcdefgh12345678`, /abcdefgh12345678/],
    [`token=${jwt}`, new RegExp(jwt.replace(/[.]/g, "\\."))],
    [`srcip=203.0.113.7 acl denied`, /203\.0\.113\.7/],
  ];
  for (const [input, secret] of samples) {
    const out = sanitizeLogText(input);
    assert.doesNotMatch(out, secret, `secret leaked: ${input}`);
    assert.match(out, /\[redacted\]|\[token-redacted\]|\[jwt-redacted\]|\[ip-redacted\]/);
  }
});

test("sanitizeLogText keeps non-sensitive diagnostics intact", () => {
  const line =
    "connect ECONNREFUSED 127.0.0.1:43119 account 11111111-1111-4111-8111-111111111111 " +
    "email#c647d9baea status=500 version 5.0.4 client error (Connect)";
  const out = sanitizeLogText(line);
  assert.match(out, /127\.0\.0\.1:43119/);
  assert.match(out, /11111111-1111-4111-8111-111111111111/);
  assert.match(out, /email#c647d9baea/);
  assert.match(out, /status=500/);
  assert.match(out, /version 5\.0\.4/);
  assert.match(out, /client error \(Connect\)/);
  assert.equal(maskEmails("a@b.co and c@d.io"), "[email-redacted] and [email-redacted]");
});

test("readErrorLogTail: missing file yields present=false (panel shows 无)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-errlog-missing-"));
  try {
    assert.deepEqual(await readErrorLogTail(dir), { present: false, lines: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readErrorLogTail: small files return all lines sanitized; empty file is present but empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-errlog-small-"));
  try {
    await mkdir(join(dir, "logs"), { recursive: true });
    const path = join(dir, "logs", "error.log");
    await writeFile(path, "line one owner@example.test\nline two token=abc123secret\n\nline three\n");
    const tail = await readErrorLogTail(dir);
    assert.equal(tail.present, true);
    assert.equal(tail.lines.length, 3);
    assert.match(tail.lines[0]!, /line one \[email-redacted\]/);
    assert.doesNotMatch(tail.lines.join("\n"), /owner@example\.test|abc123secret/);
    await writeFile(path, "");
    assert.deepEqual(await readErrorLogTail(dir), { present: true, lines: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readErrorLogTail: oversized files are read bounded to the tail window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-errlog-huge-"));
  try {
    await mkdir(join(dir, "logs"), { recursive: true });
    // ~3000 lines * ~90 bytes ≈ 270KB, far above the 64KB window.
    const lines = Array.from({ length: 3000 }, (_, i) =>
      `2026-12-10T00:00:${String(i % 60).padStart(2, "0")}Z ERROR line-${i} owner@example.test token=secret-${i}`);
    await writeFile(join(dir, "logs", "error.log"), lines.join("\n") + "\n");
    const tail = await readErrorLogTail(dir);
    assert.equal(tail.present, true);
    assert.equal(tail.lines.length, ERROR_LOG_TAIL_MAX_LINES);
    assert.match(tail.lines.at(-1)!, /line-2999/);
    const joined = tail.lines.join("\n");
    assert.doesNotMatch(joined, /owner@example\.test|secret-/);
    assert.doesNotMatch(joined, /line-1\b/, "early lines outside the tail window must never appear");
    assert.ok(ERROR_LOG_TAIL_MAX_BYTES < 270_000);
    // A custom smaller window still returns only the last lines.
    const small = await readErrorLogTail(dir, { maxBytes: 400, maxLines: 3 });
    assert.equal(small.lines.length, 3);
    assert.match(small.lines.at(-1)!, /line-2999/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Real shape (managed server 5.0.4 `data/logs/error.log`, company-pc 2026-12-10, sanitized):
// Rust env_logger lines (timestamp + level + module), then a multi-line upstream rejection page
// whose lines are indented JavaScript, bare punctuation and markup, then more logger lines.
// Most page lines carry no HTML tag at all, so "skip tag lines" alone cannot recover the tail.
const loggerLine = (n: number) =>
  `2026-12-10T16:28:${String(n % 60).padStart(2, "0")}.866584900+08:00 ` +
  `ERROR antigravity_tools_lib::modules::logger: loadCodeAssist network error owner${n}@example.test status=403 seq=${n} client error (Connect)`;

const REJECTION_PAGE = [
  "<!DOCTYPE html>",
  "<html lang=en>",
  "  <head>",
  '<title>ÜberProxy: Error 403</title>',
  "  </head>",
  "  <body>",
  '    <div id="clipboard-tooltip">',
  '      <span class="check-mark">&#10004;</span>',
  "      Debugging text copied to clipboard",
  "    </div>",
  "    <script>",
  "    (function init() {",
  "      let copyTextButton = document.getElementById('copy-text');",
  "      if (navigator.clipboard ||",
  "          (document.queryCommandSupported &&",
  "           document.queryCommandSupported('copy'))) {",
  "        copyTextButton.style.display = 'block';",
  "      }",
  "      let columbo403 = document.getElementById('columbo403-link');",
  "      if (!columbo403) {",
  "        return;",
  "      }",
  "      let fixThisContainer = document.getElementById('fix-this-container');",
  "      fixThisContainer.hidden = false;",
  "      function fallbackCopyText(text) {",
  "        const textarea = document.createElement('textarea');",
  "        try {",
  "          copied = document.execCommand('copy');",
  "        } catch (err) {",
  "          copied = false;",
  "        }",
  "      }",
  '      <a href="https://columbo403.corp.example/up403?acl_name=uberproxy&srcip=203.0.113.7">details</a>',
  "    </script>",
  "  </body>",
  "</html>",
];

test("P2-1: a multi-line HTML/JS page never crowds logger lines out of the tail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-errlog-page-"));
  try {
    await mkdir(join(dir, "logs"), { recursive: true });
    // 30 logger lines, the 40-line page, then 6 logger lines: the old reader returned the last
    // 20 non-empty lines, i.e. 14 page fragments and only 6 logger lines.
    const content = [
      ...Array.from({ length: 30 }, (_, i) => loggerLine(i)),
      ...REJECTION_PAGE,
      ...Array.from({ length: 6 }, (_, i) => loggerLine(100 + i)),
    ].join("\n") + "\n";
    await writeFile(join(dir, "logs", "error.log"), content);
    const tail = await readErrorLogTail(dir);
    assert.equal(tail.present, true);
    assert.equal(tail.lines.length, ERROR_LOG_TAIL_MAX_LINES);
    const loggerShaped = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+\+08:00 ERROR /;
    for (const line of tail.lines) assert.match(line, loggerShaped, "non-logger line leaked into a full tail: " + line);
    // The most recent logger lines win: the 6 after the page plus the last 14 before it.
    assert.match(tail.lines.at(-1)!, /seq=105 /);
    assert.match(tail.lines[0]!, /seq=16 /);
    assert.doesNotMatch(tail.lines.join("\n"), /navigator\.clipboard|<\/script>|example\.test/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("P2-1: spare slots keep the most recent non-logger lines in file order, still sanitized and bounded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-errlog-mixed-"));
  try {
    await mkdir(join(dir, "logs"), { recursive: true });
    const page = REJECTION_PAGE.slice(0, 5).concat([
      '<a href="https://columbo403.corp.example/up403?acl_name=uberproxy&srcip=203.0.113.7">details</a>',
    ]);
    await writeFile(join(dir, "logs", "error.log"),
      [loggerLine(1), loggerLine(2), loggerLine(3), ...page].join("\n") + "\n");
    const tail = await readErrorLogTail(dir);
    assert.equal(tail.lines.length, 3 + page.length, "nothing is dropped while slots are free");
    assert.match(tail.lines[0]!, /seq=1 /);
    assert.match(tail.lines[2]!, /seq=3 /);
    // 派单 144-A：共享凭据规则对 URL 查询串整段脱敏（比旧仅 IP 打码更强）；仍验证末尾页行按文件顺序保留且查询串无原始哨兵。
    assert.match(tail.lines.at(-1)!, /up403\?\[redacted\]/, "file order is preserved and URL query credential redacted");
    assert.doesNotMatch(tail.lines.at(-1)!, /acl_name=uberproxy|srcip=203\.0\.113\.7/);
    // Every line, logger-shaped or not, is sanitized before it can leave the reader.
    const joined = tail.lines.join("\n");
    assert.doesNotMatch(joined, /203\.0\.113\.7|example\.test/);
    assert.match(joined, /\[email-redacted\]/);

    // A page larger than the whole read window pushes older logger lines out of the 64KB tail:
    // the read stays bounded and only the logger lines inside the window are returned.
    const hugePage = Array.from({ length: 1500 }, (_, i) => `      document.getElementById('row-${i}').style.display = 'none';`);
    await writeFile(join(dir, "logs", "error.log"),
      [...Array.from({ length: 30 }, (_, i) => loggerLine(i)), ...hugePage, loggerLine(200), loggerLine(201)].join("\n") + "\n");
    const bounded = await readErrorLogTail(dir);
    assert.equal(bounded.lines.length, ERROR_LOG_TAIL_MAX_LINES);
    const loggerLines = bounded.lines.filter((line) => /^\d{4}-/.test(line));
    assert.equal(loggerLines.length, 2, "logger lines outside the 64KB window are never read");
    assert.match(loggerLines.at(-1)!, /seq=201 /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readErrorLogTail: long lines are capped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-errlog-long-"));
  try {
    await mkdir(join(dir, "logs"), { recursive: true });
    // 用普通诊断文本构造超长行：连续 5000 个同一字母会被共享长秘密串规则先遮成 [redacted]，
    // 那测的是凭据脱敏而非行上限；这里要验证 readErrorLogTail 对真实长诊断仍限长 400。
    await writeFile(join(dir, "logs", "error.log"), "long diagnostic detail ".repeat(300) + "\n");
    const tail = await readErrorLogTail(dir);
    assert.equal(tail.lines.length, 1);
    // 229-1：截断迁入母版 maxLength，省略号计入上限（安全回退可更短，但绝不超过）。
    assert.ok(tail.lines[0]!.length <= ERROR_LOG_LINE_MAX_CHARS);
    assert.equal(tail.lines[0]!.length, ERROR_LOG_LINE_MAX_CHARS);
    assert.ok(tail.lines[0]!.endsWith("…"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
