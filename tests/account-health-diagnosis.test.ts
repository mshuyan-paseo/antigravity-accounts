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

test("noLock / hostAuthentication markers keep their meaning", () => {
  assert.equal(diagnoseBackendResponse("Account has no active 403 or validation lock to clear", 400).noLock, true);
  assert.equal(diagnoseBackendResponse("invalid api key", 401).hostAuthentication, true);
  assert.equal(diagnoseBackendResponse(VALIDATION_JSON, 403, false).health, undefined);
});
