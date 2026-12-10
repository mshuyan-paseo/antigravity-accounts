import assert from "node:assert/strict";
import test from "node:test";
import { diagnoseAccountFieldText, diagnoseBackendResponse, safeBackendReason } from "../server/account-health.ts";

// Synthetic enterprise ACL rejection page (shape only; no real account data).
const UBERPROXY_HTML =
  "<!DOCTYPE html><html><head><title>ÜberProxy: Error 403</title></head>" +
  "<body><h1>ÜberProxy: Error 403</h1><p>You do not have access to the requested resource.</p>" +
  '<p>Denied by ACL. <a href="https://columbo403.corp.google.com/up403?acl_name=uberproxy&amp;srcip=203.0.113.7">details</a></p>' +
  "</body></html>";

const VALIDATION_JSON = JSON.stringify({
  error: { code: 403, details: [{ reason: "VALIDATION_REQUIRED", metadata: { validation_url: "https://accounts.google.com/verify" } }] },
});

test("P1-A: bare 403 without structured account evidence never locks", () => {
  assert.deepEqual(diagnoseBackendResponse(UBERPROXY_HTML, 403), {});
  assert.deepEqual(diagnoseBackendResponse("Forbidden", 403), {});
  assert.deepEqual(diagnoseBackendResponse("", 403), {});
  assert.deepEqual(diagnoseBackendResponse(JSON.stringify({ error: "Forbidden", banned: false }), 403), {});
  // Generic Google ACL wording is not an account-level conclusion.
  assert.deepEqual(diagnoseBackendResponse(JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED" } }), 403), {});
  assert.deepEqual(diagnoseBackendResponse(JSON.stringify({ error: { message: "permission denied" } }), 403), {});
  // A bare 401 without structured evidence is not an account conclusion either.
  assert.deepEqual(diagnoseBackendResponse("Unauthorized", 401), {});
});

test("P1-A: HTML bodies containing lock words are still not structured evidence", () => {
  assert.deepEqual(diagnoseBackendResponse("<html><body>VALIDATION_REQUIRED ACCOUNT_BANNED</body></html>", 403), {});
  // An HTML rejection page serialized into a JSON string field is rejected too.
  assert.deepEqual(diagnoseBackendResponse(JSON.stringify({ error: UBERPROXY_HTML }), 403), {});
});

test("P1-A: 5xx never produces a lock regardless of body text", () => {
  assert.deepEqual(diagnoseBackendResponse(VALIDATION_JSON, 500), {});
  assert.deepEqual(diagnoseBackendResponse(UBERPROXY_HTML, 503), {});
  assert.deepEqual(diagnoseBackendResponse(JSON.stringify({ banned: true }), 502), {});
});

test("P1-A: structured account-level evidence still locks (positive controls)", () => {
  const validation = diagnoseBackendResponse(VALIDATION_JSON, 403);
  assert.equal(validation.health?.kind, "validation-required");
  assert.equal(validation.health?.actionUrl, "https://accounts.google.com/verify");
  const banned = JSON.stringify({ error: { status: "PERMISSION_DENIED", details: [{ reason: "ACCOUNT_BANNED" }] } });
  const bannedDiag = diagnoseBackendResponse(banned, 403);
  assert.equal(bannedDiag.health?.kind, "banned");
  assert.equal(bannedDiag.health?.bannedCode, "ACCOUNT_BANNED");
  assert.equal(diagnoseBackendResponse(JSON.stringify({ banned: true }), 403).health?.kind, "banned");
  assert.equal(diagnoseBackendResponse(JSON.stringify({ error: "invalid_grant" }), 401).health?.kind, "needs-auth");
  assert.equal(diagnoseBackendResponse(JSON.stringify({ error: { details: [{ reason: "AUTHORIZATION_REQUIRED" }] } }), 403).health?.kind, "needs-auth");
  // Embedded JSON inside a probe diagnostic string is structured evidence.
  const embedded = "upstream diagnostic failed: " + VALIDATION_JSON;
  assert.equal(diagnoseBackendResponse(embedded, 403).health?.kind, "validation-required");
  // banned outranks validation when both appear.
  const mixed = JSON.stringify({ error: { details: [{ reason: "VALIDATION_REQUIRED" }, { reason: "BANNED" }] } });
  assert.equal(diagnoseBackendResponse(mixed, 403).health?.kind, "banned");
});

test("P1-A: 403 rate-limit shapes stay temporary, never a lock", () => {
  assert.equal(diagnoseBackendResponse(JSON.stringify({ error: "RESOURCE_EXHAUSTED" }), 403).rateLimited, true);
  assert.equal(diagnoseBackendResponse("cloud armor denial", 403).rateLimited, true);
  assert.equal(diagnoseBackendResponse("rate limit exceeded", 403).rateLimited, true);
  assert.equal(diagnoseBackendResponse(UBERPROXY_HTML, 403).rateLimited, undefined);
});

test("source (b): explicit account fields keep text-pattern diagnosis", () => {
  assert.equal(safeBackendReason("VALIDATION_REQUIRED owner@example.test", "restricted"), "VALIDATION_REQUIRED");
  assert.equal(safeBackendReason("permanently banned", "restricted"), "BANNED");
  assert.equal(safeBackendReason("invalid_grant", "restricted"), "AUTHORIZATION_REQUIRED");
  assert.equal(safeBackendReason("something unrecognized", "needs-auth"), "AUTHORIZATION_REQUIRED");
  assert.equal(safeBackendReason("something unrecognized", "restricted"), "RESTRICTED");
  assert.equal(diagnoseAccountFieldText("permission_denied").health?.kind, "restricted");
  assert.equal(safeBackendReason(undefined, "restricted"), undefined);
  assert.equal(safeBackendReason("   ", "restricted"), undefined);
});

test("P2-3: HTML fragments outside a tag allowlist are never structured evidence", () => {
  // Tag shapes absent from the old explicit allowlist (!doctype/html/head/body/div/span/title/a),
  // in each evidence-key position a serialized page can occupy.
  const fragments = [
    "<p>ACCOUNT_BANNED</p>",
    "<h1>ACCOUNT_BANNED</h1>",
    "<li>ACCOUNT_SUSPENDED</li>",
    "<script>alert('ACCOUNT_BANNED')</script>",
    "<br>VALIDATION_REQUIRED",
    "<TABLE><tr><td>ACCOUNT_BANNED</td></tr></TABLE>",
    "Account is banned<br/>",
    "</div>ACCOUNT_BANNED",
    "<!ENTITY ACCOUNT_BANNED>",
    "<!-- ACCOUNT_BANNED -->",
  ];
  for (const fragment of fragments) {
    for (const body of [JSON.stringify({ error: fragment }), JSON.stringify({ error: { reason: fragment, code: fragment } })]) {
      assert.deepEqual(diagnoseBackendResponse(body, 403), {}, fragment);
    }
  }
  // A JSON lock literal embedded in an HTML document is still an HTML page, not a JSON error.
  const page = '<html><body><script>var last = {"error":"ACCOUNT_BANNED"};</script></body></html>';
  assert.deepEqual(diagnoseBackendResponse(page, 403), {});
});

test("P2-3: negated wording never matches an account-level code", () => {
  const negated = [
    "account is not banned",
    "Account is not permanently banned by upstream",
    "not ACCOUNT_BANNED",
    "never banned",
    "no longer banned",
    "isn't banned",
    "has not been banned",
    "cannot be banned",
    "not currently ACCOUNT_SUSPENDED",
    "not VALIDATION_REQUIRED",
    "no longer AUTHORIZATION_REQUIRED",
    "never UNAUTHENTICATED",
  ];
  for (const text of negated) {
    for (const body of [JSON.stringify({ error: text }), JSON.stringify({ error: { reason: text } }), JSON.stringify({ status: text })]) {
      assert.deepEqual(diagnoseBackendResponse(body, 403), {}, text);
    }
  }
});

test("P2-3: affirmed wording that embeds a code keeps locking (no recall loss)", () => {
  // Wording shapes the managed server itself composes (codes embedded in sentences).
  const cases: Array<[string, string]> = [
    ["Account is banned by upstream (TOS violation)", "banned"],
    ["Account is permanently banned by upstream (TOS_VIOLATION)", "banned"],
    ["Account remains banned", "banned"],
    ["VALIDATION_REQUIRED detected on account", "validation-required"],
    ["Verify your account: VALIDATION_REQUIRED", "validation-required"],
    ["invalid_grant owner@example.test", "needs-auth"],
  ];
  for (const [text, kind] of cases) {
    const diagnosis = diagnoseBackendResponse(JSON.stringify({ error: text }), 403);
    assert.equal(diagnosis.health?.kind, kind, text);
  }
  // A negation that is not a prefix of the code does not suppress it.
  assert.equal(diagnoseBackendResponse(JSON.stringify({ error: "not detected: ACCOUNT_BANNED" }), 403).health?.kind, "banned");
});

test("noLock / hostAuthentication markers keep their meaning", () => {
  assert.equal(diagnoseBackendResponse("Account has no active 403 or validation lock to clear", 400).noLock, true);
  assert.equal(diagnoseBackendResponse("invalid api key", 401).hostAuthentication, true);
  assert.equal(diagnoseBackendResponse(VALIDATION_JSON, 403, false).health, undefined);
});
