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

test("readErrorLogTail: long lines are capped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ag-errlog-long-"));
  try {
    await mkdir(join(dir, "logs"), { recursive: true });
    await writeFile(join(dir, "logs", "error.log"), "x".repeat(5000) + "\n");
    const tail = await readErrorLogTail(dir);
    assert.equal(tail.lines.length, 1);
    assert.equal(tail.lines[0]!.length, ERROR_LOG_LINE_MAX_CHARS + 1); // + the ellipsis
    assert.ok(tail.lines[0]!.endsWith("…"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
