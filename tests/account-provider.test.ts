// account-provider v1 (P11) — real socket/pipe transport tests (no transport mocking).
// Backend is faked at the module boundary; every frame travels over a real net connection.
// Credentials in fixtures are fake marker strings; tests assert they never reach the audit log.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { connect as netConnect, type Socket } from "node:net";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AccountProvider } from "../server/account-provider.ts";
import { formatAgyTokenFile } from "../server/agy-token-format.ts";
import { QuotaStore } from "../server/quota-store.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const ID = "11111111-1111-1111-1111-111111111111";
const ID2 = "22222222-2222-2222-2222-222222222222";
const ACCESS = "FAKE_ACCESS_MARKER_9f3e2d1c";
const REFRESH = "FAKE_REFRESH_MARKER_7c2a4b6e";
// 1700000000 = 2023-11-14T22:13:20Z (well-known epoch; golden value independent of the impl).
const EXPIRY_ISO = "2023-11-14T22:13:20.000000Z";

function accountFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: ID, email: "user@example.test", name: null, priority: 50, isCurrent: true,
    disabled: false, banned: false, validationBlocked: false,
    quota: {
      lastUpdated: 1700000000, subscriptionTier: "PRO", forbidden: false,
      groups: [{ name: "Gemini Models", buckets: [{ id: "b1", window: "5h", remainingFraction: 0.9, resetTime: "2026-12-12T23:50:40Z" }] }],
      models: [],
    },
    ...overrides,
  };
}

function accountFileFixture(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: ID, email: "user@example.test", disabled: false, banned: false, validation_blocked: false,
    token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 1700000000, email: "user@example.test", id_token: "fake.jwt.token" },
    ...overrides,
  });
}

const GOLDEN_PAYLOAD = {
  token: { access_token: ACCESS, token_type: "Bearer", refresh_token: REFRESH, expiry: EXPIRY_ISO, expires_in: 3599 },
  auth_method: "consumer",
  id_token_email: "user@example.test",
  id_token: "fake.jwt.token",
};

function makeBackend(accountsDir: string, opts: any = {}) {
  const state = {
    accounts: opts.accounts ?? [accountFixture()],
    currentAccountId: opts.currentAccountId ?? ID,
    failList: false,
    quotaImpl: null as null | ((id: string) => Promise<any>),
  };
  return {
    state,
    listAccountsWithCurrent: async () => {
      if (state.failList) throw new Error("backend down");
      return { accounts: state.accounts, currentAccountId: state.currentAccountId };
    },
    fetchQuota: async (id: string) => {
      if (state.quotaImpl) return state.quotaImpl(id);
      const account = state.accounts.find((a: any) => a.id === id);
      if (!account?.quota) throw new Error("no quota");
      return account.quota;
    },
    accountJsonPath: (id: string) => join(accountsDir, `${id}.json`),
  };
}

async function startProvider(t: any, opts: any = {}) {
  const dir = await mkdtemp(join(tmpdir(), "account-provider-test-"));
  const accountsDir = join(dir, "accounts");
  await mkdir(accountsDir, { recursive: true });
  const logs: string[] = [];
  const backend = makeBackend(accountsDir, opts);
  const provider = new AccountProvider({
    dataDir: dir, backend, log: (line) => logs.push(line),
    perAccountBudgetMs: opts.perAccountBudgetMs ?? 8000,
    totalBudgetMs: opts.totalBudgetMs ?? 20000,
    refreshQuotaShared: opts.refreshQuotaShared,
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  await provider.start();
  t.after(async () => { await provider.dispose(); await rm(dir, { recursive: true, force: true }); });
  return { provider, dir, backend, logs, accountsDir };
}

function dial(address: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(address);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

function reader(socket: Socket) {
  let buffer = "";
  const queue: any[] = [];
  const waiters: ((value: any) => void)[] = [];
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const value = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(value); else queue.push(value);
    }
  });
  socket.on("close", () => { for (const waiter of waiters.splice(0)) waiter(null); });
  return {
    next: (): Promise<any> => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => waiters.push(resolve)),
  };
}

async function hello(socket: Socket, r: ReturnType<typeof reader>, token: string, contractVersion = 1) {
  socket.write(JSON.stringify({ op: "hello", token, contractVersion }) + "\n");
  return r.next();
}

async function call(socket: Socket, r: ReturnType<typeof reader>, frame: Record<string, unknown>) {
  socket.write(JSON.stringify(frame) + "\n");
  return r.next();
}

function closed(socket: Socket): Promise<void> {
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

function walkKeys(value: unknown, visit: (key: string) => void): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const item of value) walkKeys(item, visit); return; }
  for (const [key, item] of Object.entries(value)) { visit(key); walkKeys(item, visit); }
}

test("auth: wrong token is rejected with UNAUTHORIZED and the connection closes", async (t) => {
  const { provider } = await startProvider(t);
  const socket = await dial(provider.address);
  const r = reader(socket);
  const response = await hello(socket, r, "f".repeat(64));
  assert.equal(response.error.code, "UNAUTHORIZED");
  await closed(socket);
});

test("auth: contract major version mismatch is rejected with VERSION_MISMATCH", async (t) => {
  const { provider } = await startProvider(t);
  const socket = await dial(provider.address);
  const r = reader(socket);
  const response = await hello(socket, r, provider.token, 2);
  assert.equal(response.error.code, "VERSION_MISMATCH");
  await closed(socket);
});

test("auth: any op before hello is UNAUTHORIZED", async (t) => {
  const { provider } = await startProvider(t);
  const socket = await dial(provider.address);
  const r = reader(socket);
  const response = await call(socket, r, { op: "listAccounts" });
  assert.equal(response.error.code, "UNAUTHORIZED");
  await closed(socket);
});

test("listAccounts: complete contract shape and no token-like keys anywhere", async (t) => {
  const { provider } = await startProvider(t);
  const socket = await dial(provider.address);
  const r = reader(socket);
  assert.deepEqual(await hello(socket, r, provider.token), { ok: true, contractVersion: 1 });
  const response = await call(socket, r, { op: "listAccounts" });
  assert.equal(response.currentAccountId, ID);
  assert.equal(response.accounts.length, 1);
  const account = response.accounts[0];
  assert.deepEqual(account, {
    id: ID, email: "user@example.test", priority: 50, isCurrent: true,
    status: { disabled: false, banned: false, validationBlocked: false, forbidden: false },
    quota: {
      lastUpdated: "2023-11-14T22:13:20.000Z",
      groups: [{ name: "Gemini Models", windows: [{ window: "5h", remainingFraction: 0.9, resetTime: "2026-12-12T23:50:40Z" }] }],
    },
  });
  walkKeys(response, (key) => assert.ok(!/token|secret|credential|password|api_key/i.test(key), `forbidden key ${key}`));
  socket.destroy();
});

test("listAccounts: backend failure maps to BACKEND_UNAVAILABLE", async (t) => {
  const { provider, backend } = await startProvider(t);
  backend.state.failList = true;
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const response = await call(socket, r, { op: "listAccounts" });
  assert.equal(response.error.code, "BACKEND_UNAVAILABLE");
  socket.destroy();
});

test("issueAgyCredential: unknown id is NOT_FOUND", async (t) => {
  const { provider } = await startProvider(t);
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const response = await call(socket, r, { op: "issueAgyCredential", id: ID2 });
  assert.equal(response.error.code, "NOT_FOUND");
  socket.destroy();
});

test("issueAgyCredential: malformed id is INVALID_REQUEST", async (t) => {
  const { provider } = await startProvider(t);
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const response = await call(socket, r, { op: "issueAgyCredential", id: "../evil" });
  assert.equal(response.error.code, "INVALID_REQUEST");
  socket.destroy();
});

test("issueAgyCredential: payload equals the helper golden vector; disabled account is NOT_FOUND", async (t) => {
  const { provider, accountsDir } = await startProvider(t);
  await writeFile(join(accountsDir, `${ID}.json`), accountFileFixture());
  await writeFile(join(accountsDir, `${ID2}.json`), accountFileFixture({ id: ID2, disabled: true }));
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const response = await call(socket, r, { op: "issueAgyCredential", id: ID });
  assert.deepEqual(response, { id: ID, email: "user@example.test", agyTokenFile: GOLDEN_PAYLOAD });
  const disabled = await call(socket, r, { op: "issueAgyCredential", id: ID2 });
  assert.equal(disabled.error.code, "NOT_FOUND");
  socket.destroy();
});

test("refreshQuota: unknown id NOT_FOUND; success refreshes; timeout keeps old quota with stale:true", async (t) => {
  const { provider, backend } = await startProvider(t, {
    accounts: [accountFixture(), accountFixture({ id: ID2, isCurrent: false, priority: 10 })],
    perAccountBudgetMs: 40, totalBudgetMs: 500,
  });
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const unknown = await call(socket, r, { op: "refreshQuota", ids: ["99999999-9999-9999-9999-999999999999"] });
  assert.equal(unknown.error.code, "NOT_FOUND");

  const freshQuota = { lastUpdated: 1700000100, subscriptionTier: "PRO", forbidden: false, groups: [{ name: "Gemini Models", buckets: [{ id: "b1", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-13T00:00:00Z" }] }], models: [] };
  backend.state.quotaImpl = (id: string) => id === ID ? Promise.resolve(freshQuota) : new Promise(() => {});
  const response = await call(socket, r, { op: "refreshQuota", ids: [ID, ID2] });
  assert.equal(response.accounts.length, 2);
  const fast = response.accounts.find((a: any) => a.id === ID);
  const slow = response.accounts.find((a: any) => a.id === ID2);
  assert.equal(fast.quota.stale, undefined);
  assert.equal(fast.quota.groups[0].windows[0].remainingFraction, 0.5);
  assert.equal(slow.quota.stale, true);
  assert.equal(slow.quota.groups[0].windows[0].remainingFraction, 0.9, "timed-out account keeps its old quota");
  socket.destroy();
});

test("audit log: op/result recorded with masked email; fake token markers and plaintext emails never appear", async (t) => {
  const { provider, accountsDir, logs } = await startProvider(t);
  await writeFile(join(accountsDir, `${ID}.json`), accountFileFixture());
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  await call(socket, r, { op: "issueAgyCredential", id: ID });
  await call(socket, r, { op: "listAccounts" });
  socket.destroy();
  const joined = logs.join("\n");
  assert.ok(!joined.includes(ACCESS), "access token marker must never be logged");
  assert.ok(!joined.includes(REFRESH), "refresh token marker must never be logged");
  assert.ok(!joined.includes(provider.token), "endpoint token must never be logged");
  // v0.7.0: the audit email is redacted through the shared maskEmails redaction.
  assert.ok(!joined.includes("user@example.test"), "plaintext email must never reach the audit log");
  assert.match(joined, /op=issueAgyCredential email=\[email-redacted\] result=ok/);
  assert.match(joined, /op=listAccounts email=- result=ok/);
});

test("v0.7.0: refreshQuota joins the QuotaStore single-flight shared read and renders the normalized quota", async (t) => {
  let fetchCalls = 0;
  const backendQuota = {
    lastUpdated: 1700000100, subscriptionTier: "PRO", forbidden: false,
    groups: [{ name: "Gemini Models", buckets: [
      { id: "b1", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-13T00:00:00Z" },
      { id: "b2", window: "weekly", remainingFraction: 0.7, resetTime: "2026-12-15T00:00:00Z" },
    ] }],
    models: [],
  };
  const store = new QuotaStore({
    async listAccounts() {
      return [{ id: ID, email: "user@example.test", name: null, disabled: false, quota: null }];
    },
    async fetchQuota() {
      fetchCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return backendQuota;
    },
  }, { sleep: async () => {} });
  await store.syncAccounts();
  fetchCalls = 0;
  const { provider } = await startProvider(t, {
    refreshQuotaShared: (id: string, ms: number) => store.fetchAccountQuota(id, ms, { retries: 0 }),
  });
  // Two concurrent connections refresh the SAME account: the store must dedup them into ONE
  // underlying backend read (single-flight), and both responses render the normalized quota.
  const s1 = await dial(provider.address);
  const r1 = reader(s1);
  await hello(s1, r1, provider.token);
  const s2 = await dial(provider.address);
  const r2 = reader(s2);
  await hello(s2, r2, provider.token);
  const [resp1, resp2] = await Promise.all([
    call(s1, r1, { op: "refreshQuota", ids: [ID] }),
    call(s2, r2, { op: "refreshQuota", ids: [ID] }),
  ]);
  assert.equal(fetchCalls, 1, "concurrent refreshQuota requests must join one shared backend read");
  for (const resp of [resp1, resp2]) {
    const acct = resp.accounts.find((a: any) => a.id === ID);
    assert.equal(acct.quota.stale, undefined);
    assert.equal(acct.quota.groups[0].windows[0].window, "5h");
    assert.equal(acct.quota.groups[0].windows[0].remainingFraction, 0.5);
    assert.equal(acct.quota.groups[0].windows[1].window, "weekly");
    assert.equal(acct.quota.groups[0].windows[1].remainingFraction, 0.7);
    assert.ok(!Number.isNaN(Date.parse(acct.quota.lastUpdated)));
  }
  s1.destroy();
  s2.destroy();
});

test("discovery file: contract fields, permissions, and deletion on dispose", async (t) => {
  const { provider, dir } = await startProvider(t);
  const file = join(dir, "account-provider.json");
  const discovery = JSON.parse(await readFile(file, "utf8"));
  assert.equal(discovery.contractVersion, 1);
  assert.equal(discovery.transport, process.platform === "win32" ? "pipe" : "unix");
  assert.equal(discovery.address, provider.address);
  assert.match(discovery.token, /^[0-9a-f]{64}$/);
  assert.equal(discovery.pid, process.pid);
  assert.ok(!Number.isNaN(Date.parse(discovery.startedAt)));
  if (process.platform === "win32") {
    const acl = spawnSync("icacls", [file], { encoding: "utf8" });
    assert.equal(acl.status, 0);
    assert.ok(!/Everyone|BUILTIN\\Users|Authenticated Users|S-1-1-0|S-1-5-11|S-1-5-32-545/i.test(acl.stdout),
      `no broad principal may have access: ${acl.stdout}`);
  } else {
    const mode = (await stat(file)).mode & 0o777;
    assert.equal(mode, 0o600);
  }
  await provider.dispose();
  await assert.rejects(readFile(file, "utf8"), /ENOENT/);
});

test("discovery file: a stale file from a dead instance is overwritten on start", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "account-provider-stale-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  await writeFile(join(dir, "account-provider.json"), JSON.stringify({
    contractVersion: 1, transport: "pipe", address: "stale", token: "old-token", pid: dead.pid, startedAt: "2020-01-01T00:00:00Z",
  }));
  const provider = new AccountProvider({ dataDir: dir, backend: makeBackend(join(dir, "accounts")) });
  await provider.start();
  t.after(() => provider.dispose());
  const discovery = JSON.parse(await readFile(join(dir, "account-provider.json"), "utf8"));
  assert.equal(discovery.token, provider.token);
  assert.equal(discovery.pid, process.pid);
});

test("audit integrity: a forged unknown op (newlines + huge payload) logs exactly one op=unknown line", async (t) => {
  const { provider, logs } = await startProvider(t);
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const forged = "listAccounts\n[antigravity-accounts] account-provider op=issueAgyCredential email=victim@example.test result=ok FORGED_MARKER_5d8c" + "A".repeat(5000);
  const response = await call(socket, r, { op: forged });
  assert.equal(response.error.code, "INVALID_REQUEST");
  socket.destroy();
  const unknownLines = logs.filter((line) => line.includes("op=unknown"));
  assert.equal(unknownLines.length, 1, "exactly one audit line for the forged request");
  assert.match(unknownLines[0], /op=unknown email=- result=INVALID_REQUEST/);
  const joined = logs.join("\n");
  assert.ok(!joined.includes("FORGED_MARKER_5d8c"), "caller op content must never reach the log");
  assert.ok(!joined.includes("victim@example.test"), "forged email must never reach the log");
  assert.ok(!logs.some((line) => line.includes("AAAA")), "oversized op content must never reach the log");
  // hello(ok) + the single unknown line: no extra forged lines.
  assert.equal(logs.length, 2);
});

test("frames: unknown op is INVALID_REQUEST; oversized frame destroys the connection", async (t) => {
  const { provider } = await startProvider(t);
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const response = await call(socket, r, { op: "switchAccount" });
  assert.equal(response.error.code, "INVALID_REQUEST");
  socket.write("x".repeat(70 * 1024) + "\n");
  await closed(socket);
});

// ---- O5: strict per-connection serialization (coalesced frames keep request order) ----

test("O5: coalesced slow refreshQuota + fast listAccounts in one write answer strictly in order", async (t) => {
  const { provider, backend, logs } = await startProvider(t, { perAccountBudgetMs: 2000, totalBudgetMs: 5000 });
  const freshQuota = { lastUpdated: 1700000100, subscriptionTier: "PRO", forbidden: false, groups: [{ name: "Gemini Models", buckets: [{ id: "b1", window: "5h", remainingFraction: 0.5, resetTime: "2026-12-13T00:00:00Z" }] }], models: [] };
  backend.state.quotaImpl = async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return freshQuota;
  };
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  // Both frames travel in ONE socket.write, i.e. one coalesced data chunk server-side.
  socket.write(JSON.stringify({ op: "refreshQuota", ids: [ID] }) + "\n" + JSON.stringify({ op: "listAccounts" }) + "\n");
  const first = await r.next();
  const second = await r.next();
  // Frame 1 must be the SLOW refreshQuota result (refreshed fraction 0.5, not stale)...
  assert.equal(first.accounts.length, 1);
  assert.equal(first.accounts[0].quota.groups[0].windows[0].remainingFraction, 0.5);
  assert.equal(first.accounts[0].quota.stale, undefined);
  // ...frame 2 the FAST listAccounts result (original cached fraction 0.9).
  assert.equal(second.accounts.length, 1);
  assert.equal(second.accounts[0].quota.groups[0].windows[0].remainingFraction, 0.9);
  const refreshAudit = logs.findIndex((line) => line.includes("op=refreshQuota"));
  const listAudit = logs.findIndex((line) => line.includes("op=listAccounts"));
  assert.ok(refreshAudit !== -1 && listAudit !== -1 && refreshAudit < listAudit, "audit order must match request order");
  socket.destroy();
});

test("O5: error frames never stall the serial chain for later frames", async (t) => {
  const { provider, backend } = await startProvider(t);
  backend.state.failList = true;
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  // One coalesced write: a thrown backend failure followed by an invalid-request frame.
  socket.write(JSON.stringify({ op: "listAccounts" }) + "\n" + JSON.stringify({ op: "refreshQuota", ids: ["not-a-uuid"] }) + "\n");
  const first = await r.next();
  const second = await r.next();
  assert.equal(first.error.code, "BACKEND_UNAVAILABLE");
  assert.equal(second.error.code, "INVALID_REQUEST");
  // The chain survives: a later successful request still gets its response.
  backend.state.failList = false;
  const third = await call(socket, r, { op: "listAccounts" });
  assert.equal(third.currentAccountId, ID);
  socket.destroy();
});

// ---- conversion parity: TS port vs the two existing helpers ----

const PARITY_VECTORS: { name: string; raw: string; id: string }[] = [
  { name: "valid-with-id-token", raw: accountFileFixture(), id: ID },
  { name: "millisecond-expiry", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 1700000000123, email: "user@example.test" } }), id: ID },
  { name: "no-id-token-key", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 1700000000 } }), id: ID },
  { name: "null-id-token-key", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 1700000000, id_token: null } }), id: ID },
  { name: "non-string-id-token", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 1700000000, id_token: 42 } }), id: ID },
  { name: "disabled", raw: accountFileFixture({ disabled: true }), id: ID },
  { name: "banned", raw: accountFileFixture({ banned: true }), id: ID },
  { name: "validation-blocked", raw: accountFileFixture({ validation_blocked: true }), id: ID },
  { name: "email-mismatch", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 1700000000, email: "other@example.test" } }), id: ID },
  { name: "id-mismatch", raw: accountFileFixture(), id: ID2 },
  { name: "zero-expiry", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 0 } }), id: ID },
  { name: "fractional-expiry", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 1700000000.5 } }), id: ID },
  { name: "string-expiry", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: "1700000000" } }), id: ID },
  { name: "missing-refresh", raw: accountFileFixture({ token: { access_token: ACCESS, expiry_timestamp: 1700000000 } }), id: ID },
  { name: "bom-prefixed", raw: "\uFEFF" + accountFileFixture(), id: ID },
  // O4: millisecond-heuristic pins. These large "seconds-looking" raw values exceed
  // 10000000000, so ALL THREE implementations treat them as milliseconds (÷1000) and
  // accept them (1978/1979 dates). Pinning them prevents a future raw-value upper bound
  // from breaking the heuristic (and the existing millisecond-expiry vector).
  { name: "ms-heuristic-253402300799", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 253402300799 } }), id: ID },
  { name: "ms-heuristic-253402300800", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 253402300800 } }), id: ID },
  { name: "ms-heuristic-300000000000", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 300000000000 } }), id: ID },
  // O4: the REAL year-9999 boundary, expressed as millisecond encodings so the
  // normalized seconds land exactly on / beyond 253402300799 (9999-12-31T23:59:59Z).
  { name: "year9999-max-ms", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 253402300799000 } }), id: ID },
  { name: "year9999-plus-one-ms", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 253402300800000 } }), id: ID },
  { name: "year11476-ms", raw: accountFileFixture({ token: { access_token: ACCESS, refresh_token: REFRESH, expiry_timestamp: 300000000000000 } }), id: ID },
];

function payloadNoIdToken(expiry: string) {
  return {
    token: { access_token: ACCESS, token_type: "Bearer", refresh_token: REFRESH, expiry, expires_in: 3599 },
    auth_method: "consumer",
    id_token_email: "user@example.test",
  };
}

test("conversion: TS port matches golden vectors derived from WinCredHelper.FormatAccountBytes", () => {
  const expected: Record<string, unknown> = {
    "valid-with-id-token": GOLDEN_PAYLOAD,
    "millisecond-expiry": { ...GOLDEN_PAYLOAD, id_token: undefined, token: { ...GOLDEN_PAYLOAD.token } },
    "no-id-token-key": { token: GOLDEN_PAYLOAD.token, auth_method: "consumer", id_token_email: "user@example.test" },
    "null-id-token-key": { token: GOLDEN_PAYLOAD.token, auth_method: "consumer", id_token_email: "user@example.test" },
    "bom-prefixed": GOLDEN_PAYLOAD,
    // O4: millisecond-heuristic pins (raw > 10000000000 -> ÷1000 -> 1978/1979 dates).
    "ms-heuristic-253402300799": payloadNoIdToken("1978-01-11T21:31:40.000000Z"),
    "ms-heuristic-253402300800": payloadNoIdToken("1978-01-11T21:31:40.000000Z"),
    "ms-heuristic-300000000000": payloadNoIdToken("1979-07-05T05:20:00.000000Z"),
    // O4: year-9999 max is VALID per WinCredHelper.cs (FromUnixTimeSeconds accepts
    // 253402300799). On win32 the live python helper rejects this single vector
    // (CRT ~year-3001 limit) — see the platform note in the live-parity test below.
    "year9999-max-ms": payloadNoIdToken("9999-12-31T23:59:59.000000Z"),
    // year9999-plus-one-ms / year11476-ms fall through to the null branch below.
  };
  for (const vector of PARITY_VECTORS) {
    const actual = formatAgyTokenFile(vector.raw, vector.id);
    if (vector.name in expected) {
      const want = expected[vector.name] as any;
      if (want.id_token === undefined) delete want.id_token;
      assert.deepEqual(actual, want, vector.name);
    } else {
      assert.equal(actual, null, vector.name);
    }
  }
});

function resolvePython(): string | null {
  for (const candidate of ["python3", "python", "D:\\software\\python\\bin\\python.exe"]) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

test("conversion: TS port matches linux-cred-helper.format_account_bytes live on identical inputs", async (t) => {
  const python = resolvePython();
  if (!python) { t.skip("python not available on this host"); return; }
  // O4 platform note (Windows CRT): on win32, datetime.fromtimestamp rejects normalized
  // seconds >= 32536850400 (~3001-01-19T22:00:00Z), so "year9999-max-ms"
  // (253402300799000 -> 253402300799s) is null in the python helper on Windows, while
  // WinCredHelper.cs (pure arithmetic) and this TS port accept it. On win32 that single
  // vector is asserted against the C# golden vector above; on other platforms it joins
  // the live comparison. All other vectors (including both beyond-year-9999 nulls)
  // are compared live on every platform.
  const vectors = process.platform === "win32"
    ? PARITY_VECTORS.filter((vector) => vector.name !== "year9999-max-ms")
    : PARITY_VECTORS;
  const helperPath = join(repoRoot, "runtime", "linux-cred-helper.py");
  const script = [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location('cred_helper', r'${helperPath.replace(/\\/g, "/")}')`,
    "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)",
    "vectors = json.loads(sys.stdin.buffer.read().decode('utf-8'))",
    "out = []",
    "for v in vectors:",
    "    payload = mod.format_account_bytes(v['raw'], v['id'])",
    "    out.append(None if payload is None else json.loads(payload.decode('utf-8')))",
    "print(json.dumps(out))",
  ].join("\n");
  const result = spawnSync(python, ["-c", script], {
    input: JSON.stringify(vectors), encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  assert.equal(result.status, 0, result.stderr);
  const pythonOutputs = JSON.parse(result.stdout);
  vectors.forEach((vector, index) => {
    assert.deepEqual(formatAgyTokenFile(vector.raw, vector.id), pythonOutputs[index], vector.name);
  });
});

test("stale sockets: provider sockets of dead processes are removed on start, live ones are kept", { skip: process.platform === "win32" && "named pipes leave no files" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "account-provider-sock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  const deadSock = `provider-${dead.pid}-0123456789abcdef.sock`;
  const liveSock = `provider-${process.ppid}-fedcba9876543210.sock`;
  const unrelated = `agy-${dead.pid}-0123456789abcdef.sock`;
  for (const name of [deadSock, liveSock, unrelated]) await writeFile(join(dir, name), "");
  const provider = new AccountProvider({ dataDir: dir, backend: makeBackend(join(dir, "accounts")) });
  await provider.start();
  t.after(() => provider.dispose());
  const names = await readdir(dir);
  assert.ok(!names.includes(deadSock), "dead owner socket removed");
  assert.ok(names.includes(liveSock), "live owner socket kept");
  assert.ok(names.includes(unrelated), "the runtime broker owns agy-* sockets");
});

test("dispatch 27: result=ok audit goes to the stdout sink, failures to the warn sink", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agy-log-level-"));
  const accountsDir = join(dir, "accounts");
  await mkdir(accountsDir, { recursive: true });
  const info: string[] = [];
  const warn: string[] = [];
  const provider = new AccountProvider({
    dataDir: dir,
    backend: makeBackend(accountsDir),
    log: (line) => info.push(line),
    warn: (line) => warn.push(line),
  });
  await provider.start();
  t.after(async () => { await provider.dispose(); await rm(dir, { recursive: true, force: true }); });

  // Failure: a wrong-token hello is rejected with UNAUTHORIZED and audited to the warn sink.
  const bad = await dial(provider.address);
  const br = reader(bad);
  await hello(bad, br, "f".repeat(64));
  await closed(bad);

  // Success: hello + listAccounts are audited as result=ok to the stdout sink.
  const ok = await dial(provider.address);
  const or = reader(ok);
  await hello(ok, or, provider.token);
  await call(ok, or, { op: "listAccounts" });
  ok.destroy();

  assert.ok(info.some((l) => /op=hello email=- result=ok/.test(l)), "ok hello on stdout sink");
  assert.ok(info.some((l) => /op=listAccounts email=- result=ok/.test(l)), "ok listAccounts on stdout sink");
  assert.ok(warn.some((l) => /op=hello email=- result=UNAUTHORIZED/.test(l)), "failure on warn sink");
  assert.ok(!info.some((l) => /result=UNAUTHORIZED/.test(l)), "failure must not reach the stdout sink");
});

test("AG-06: refreshQuota timeout aborts the shared-read signal immediately instead of leaving waiter running", { timeout: 5_000 }, async (t) => {
  let backendSignal: AbortSignal | undefined;
  const store = new QuotaStore({
    async listAccounts() {
      return [{ id: ID, email: "user@example.test", name: null, disabled: false, quota: null }];
    },
    async fetchQuota(_id, _timeoutMs, signal) {
      backendSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  }, { sleep: async () => {} });
  await store.syncAccounts();
  const { provider } = await startProvider(t, {
    perAccountBudgetMs: 60,
    totalBudgetMs: 500,
    refreshQuotaShared: (id: string, ms: number, signal?: AbortSignal) =>
      store.fetchAccountQuota(id, ms, { respectReadBackoff: true, signal }),
  });
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const resp = await call(socket, r, { op: "refreshQuota", ids: [ID] });
  socket.destroy();
  const acct = resp.accounts.find((a: any) => a.id === ID);
  assert.equal(acct.quota.stale, true, "timeout returns stale quota");
  assert.equal(backendSignal?.aborted, true, "timeout must abort the underlying shared read when sole waiter leaves");
});

// ---------------------------------------------------------------------------
// 派单 207-C / AG-06：refreshQuota 多账号从串行 await 改为有界并发（上限 5），每账号独立
// AbortSignal 并受共同 deadline 裁剪；按原 ids 顺序稳定返回，失败/超时各自 stale 不互相拖累。
// ---------------------------------------------------------------------------
const AG_IDS = [
  "11111111-1111-1111-1111-111111111111",
  "22222222-2222-2222-2222-222222222222",
  "33333333-3333-3333-3333-333333333333",
  "44444444-4444-4444-4444-444444444444",
  "55555555-5555-5555-5555-555555555555",
  "66666666-6666-6666-6666-666666666666",
] as const;

function agNormalizedQuota(remaining: number) {
  const at = 1_800_000_000_000;
  return {
    fetchedAt: at,
    tier: "PRO",
    isPro: true,
    forbidden: false,
    restricted: false,
    modelNames: new Set<string>(),
    groups: [{
      groupId: "gemini",
      name: "Gemini Models",
      w5h: { remaining, resetAt: at + 3_600_000, observedAt: at },
      weekly: { remaining: 0.9, resetAt: at + 86_400_000, observedAt: at },
    }],
  };
}

test("AG-207C/AG-06: refreshQuota fans out concurrently (cap 5) so a slow head never starves later accounts and original id order is preserved", { timeout: 8_000 }, async (t) => {
  const ids: string[] = [...AG_IDS];
  const delayMs: Record<string, number> = { [ids[0]!]: 500 };
  for (const id of ids.slice(1)) delayMs[id] = 100;
  let active = 0;
  let maxActive = 0;
  const startedAt = new Map<string, number>();
  let began = 0;
  const { provider } = await startProvider(t, {
    accounts: ids.map((id, i) => accountFixture({ id, isCurrent: i === 0, email: `ag${i}@example.test` })),
    perAccountBudgetMs: 650,
    totalBudgetMs: 900,
    refreshQuotaShared: (id: string, _ms: number, signal?: AbortSignal) => {
      startedAt.set(id, Date.now() - began);
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          active--;
          resolve(agNormalizedQuota(0.11 + ids.indexOf(id) * 0.01));
        }, delayMs[id]!);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          active--;
          reject(new Error("aborted"));
        }, { once: true });
      });
    },
  });
  began = Date.now();
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const resp = await call(socket, r, { op: "refreshQuota", ids });
  socket.destroy();

  assert.equal(resp.accounts.length, ids.length);
  assert.deepEqual(resp.accounts.map((a: any) => a.id), ids, "response order must follow the original ids exactly");
  assert.equal(maxActive, 5, "fan-out is bounded at 5 concurrent account reads");
  assert.ok(Math.max(...ids.slice(1, 5).map((id) => startedAt.get(id) ?? Infinity)) < 200, `the four later accounts in the first wave start immediately instead of waiting behind the slow head: ${JSON.stringify([...startedAt])}`);
  assert.ok((startedAt.get(ids[5]!) ?? Infinity) < 450, "the sixth account starts as soon as a fast lane frees, well before the 500ms slow head completes");
  assert.ok((startedAt.get(ids[5]!) ?? Infinity) < (startedAt.get(ids[0]!) ?? 0) + delayMs[ids[0]!]! - 80, "later accounts are not starved behind the slow head");
  for (let i = 0; i < ids.length; i++) {
    const account = resp.accounts[i];
    assert.equal(account.quota.stale, undefined, `account ${i} should complete live, not be starved into stale`);
    const remaining = account.quota.groups[0].windows[0].remainingFraction;
    assert.ok(Math.abs(remaining - (0.11 + i * 0.01)) < 1e-9, `account ${i} keeps its own quota value in order`);
  }
});

/**
 * R136 AG-3: deterministic manual clock injected into AccountProvider. The old test asserted
 * real wall-clock elapsed < 190ms while three accounts each injected an 80ms budget; under full
 * parallel load the event loop could delay timer callbacks past 190ms and produce a false red
 * (observed ~210ms) that also blocked verify:ui via `&&`. This clock advances only when the test
 * says so, so the exact per-account budget truncation and parallel completion are deterministic.
 */
class ManualProviderClock {
  #now = 1_000_000;
  #nextId = 1;
  readonly #timers = new Map<number, { at: number; callback: () => void }>();
  readonly now = (): number => this.#now;
  readonly setTimeout = (callback: () => void, ms: number): unknown => {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + Math.max(0, ms), callback });
    return id;
  };
  readonly clearTimeout = (handle: unknown): void => {
    this.#timers.delete(handle as number);
  };
  pendingTimers(): number {
    return this.#timers.size;
  }
  advance(ms: number): void {
    const target = this.#now + ms;
    for (;;) {
      let dueId: number | null = null;
      let due: { at: number; callback: () => void } | null = null;
      for (const [id, timer] of this.#timers) {
        if (timer.at > target) continue;
        if (due === null || timer.at < due.at || (timer.at === due.at && id < (dueId ?? Infinity))) {
          due = timer;
          dueId = id;
        }
      }
      if (due === null || dueId === null) break;
      this.#timers.delete(dueId);
      this.#now = due.at;
      due.callback();
    }
    this.#now = target;
  }
}

test("AG-207C/AG-06: refreshQuota gives each account an independent AbortSignal trimmed by the shared deadline; failures and timeouts stay stale independently", { timeout: 8_000 }, async (t) => {
  const ids = [...AG_IDS.slice(0, 5)];
  const [hang1, hang2, hang3, fail, ok] = ids;
  const signals = new Map<string, AbortSignal | undefined>();
  const clock = new ManualProviderClock();
  // Deferreds make every ordering deterministic: no real timer or wall-clock reading is involved
  // in deciding when the provider's per-account budgets expire.
  let resolveHealthy!: (quota: ReturnType<typeof agNormalizedQuota>) => void;
  const healthy = new Promise<ReturnType<typeof agNormalizedQuota>>((resolve) => { resolveHealthy = resolve; });
  let markAllStarted!: () => void;
  const allStarted = new Promise<void>((resolve) => { markAllStarted = resolve; });
  let startedCount = 0;
  const { provider } = await startProvider(t, {
    accounts: ids.map((id, i) => accountFixture({ id, isCurrent: i === 0, email: `ag${i}@example.test` })),
    perAccountBudgetMs: 80,
    totalBudgetMs: 220,
    clock,
    refreshQuotaShared: (id: string, _ms: number, signal?: AbortSignal) => {
      signals.set(id, signal);
      startedCount += 1;
      if (startedCount === ids.length) markAllStarted();
      if (id === ok) return healthy;
      if (id === fail) return Promise.reject(new Error("backend failure"));
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const started = clock.now();
  const pendingResponse = call(socket, r, { op: "refreshQuota", ids });
  await allStarted;
  assert.equal(signals.size, ids.length, "every account received its own signal and was attempted concurrently");
  const distinct = new Set(ids.map((id) => signals.get(id)));
  assert.equal(distinct.size, ids.length, "each account has an independent AbortSignal instance");
  assert.equal(clock.now(), started, "virtual time does not advance on its own while the RPC is in flight");

  // The healthy account finishes inside its budget (well before the 80ms deadline), freeing its
  // own timeout and confirming a healthy signal is not aborted by the other accounts' budgets.
  resolveHealthy(agNormalizedQuota(0.55));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(signals.get(ok)?.aborted, false, "healthy account completes inside its budget without being aborted");
  assert.equal(clock.pendingTimers(), 3, "only the three hanging accounts still own a pending timeout");

  // 79ms of virtual time: nobody may have been cut off before the injected 80ms budget.
  clock.advance(79);
  for (const id of [hang1!, hang2!, hang3!]) {
    assert.equal(signals.get(id)?.aborted, false, `timed-out account ${id} must still be inside its 80ms budget at virtual t=79ms`);
  }
  assert.equal(clock.now(), started + 79);

  // Exactly one more virtual millisecond reaches every hanging account's own deadline; all three
  // abort at the same instant rather than waiting for serial 80ms windows (3 * 80 = 240ms).
  clock.advance(1);
  assert.equal(clock.now(), started + 80);
  for (const id of [hang1!, hang2!, hang3!]) {
    assert.equal(signals.get(id)?.aborted, true, `timed-out account ${id} signal is aborted exactly at its 80ms budget`);
  }
  assert.equal(signals.get(ok)?.aborted, false, "the already-completed healthy signal stays un-aborted");
  assert.equal(clock.pendingTimers(), 0, "no hanging timeout remains scheduled after the shared 80ms deadline");

  const resp = await pendingResponse;
  const elapsedVirtualMs = clock.now() - started;
  socket.destroy();
  assert.equal(elapsedVirtualMs, 80, `parallel timeouts finish in exactly one per-account budget on the injected clock, not the serial sum (virtual elapsed ${elapsedVirtualMs}ms)`);

  assert.deepEqual(resp.accounts.map((a: any) => a.id), ids, "original ids order is stable even when failures finish in a different order");
  const byId = new Map(resp.accounts.map((a: any) => [a.id, a]));
  const okView: any = byId.get(ok);
  assert.equal(okView.quota.stale, undefined);
  assert.equal(okView.quota.groups[0].windows[0].remainingFraction, 0.55, "healthy account refreshes despite earlier hangs/failure");
  const failView: any = byId.get(fail);
  assert.equal(failView.quota.stale, true, "failed account is marked stale independently");
  assert.equal(failView.quota.groups[0].windows[0].remainingFraction, 0.9, "failed account keeps its old quota");
  for (const id of [hang1!, hang2!, hang3!]) {
    const view: any = byId.get(id);
    assert.equal(view.quota.stale, true, `timed-out account ${id} is stale`);
    assert.equal(view.quota.groups[0].windows[0].remainingFraction, 0.9, `timed-out account ${id} keeps its old quota`);
  }
});

test("R136-r2 REV-04: refreshQuota total deadline uses the injected clock epoch, trims per-account budgets to 60ms, and gives later lanes only the remaining virtual budget", { timeout: 8_000 }, async (t) => {
  const ids = [...AG_IDS];
  const [early, ...others] = ids;
  const late = ids[5]!;
  const clock = new ManualProviderClock();
  // The manual clock starts at virtual epoch 1_000_000, far away from the real Date.now() epoch.
  // A deadline accidentally derived from Date.now() would therefore produce huge remaining
  // budgets (per-account 100ms instead of the 60ms shared total), which this test rejects.
  assert.ok(Math.abs(Date.now() - clock.now()) > 1_000_000, "injected epoch must be far from the real wall-clock epoch");
  const signals = new Map<string, AbortSignal | undefined>();
  const budgetsMs = new Map<string, number>();
  const callOrder: string[] = [];
  const seenMsArgs = new Map<string, number>();
  let releaseEarly!: (quota: ReturnType<typeof agNormalizedQuota>) => void;
  const earlyResult = new Promise<ReturnType<typeof agNormalizedQuota>>((resolve) => { releaseEarly = resolve; });
  let markFirstWave!: () => void;
  const firstWaveStarted = new Promise<void>((resolve) => { markFirstWave = resolve; });
  let markLateLane!: () => void;
  const lateLaneStarted = new Promise<void>((resolve) => { markLateLane = resolve; });
  const { provider } = await startProvider(t, {
    accounts: ids.map((id, i) => accountFixture({ id, isCurrent: i === 0, email: `rev04-${i}@example.test` })),
    perAccountBudgetMs: 100,
    totalBudgetMs: 60,
    clock,
    refreshQuotaShared: (id: string, ms: number, signal?: AbortSignal) => {
      signals.set(id, signal);
      budgetsMs.set(id, ms);
      seenMsArgs.set(id, ms);
      callOrder.push(id);
      if (callOrder.length === 5) markFirstWave();
      if (id === early) return earlyResult;
      if (callOrder.length === ids.length) markLateLane();
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  });
  const socket = await dial(provider.address);
  const r = reader(socket);
  await hello(socket, r, provider.token);
  const started = clock.now();
  assert.equal(started, 1_000_000, "manual virtual epoch is the provider's only time source");
  const pendingResponse = call(socket, r, { op: "refreshQuota", ids });
  await firstWaveStarted;

  // Five concurrent lanes start at virtual t=0. Both perAccountBudgetMs=100 and totalBudgetMs=60
  // were injected, so the shared total must trim every first-wave budget down to exactly 60ms;
  // using real Date.now() for the deadline would instead leave the budget at 100ms.
  assert.equal(callOrder.length, 5, "bounded fan-out starts exactly five lanes");
  for (const id of ids.slice(0, 5)) {
    assert.equal(budgetsMs.get(id), 60, `first-wave account ${id} must be trimmed by the 60ms total deadline computed from the injected epoch`);
    assert.equal(seenMsArgs.get(id), 60, `timeoutMs argument passed to the shared reader is the trimmed 60ms budget for ${id}`);
    assert.equal(signals.get(id)?.aborted, false);
  }
  assert.equal(clock.pendingTimers(), 5, "each of the five in-flight lanes owns one virtual budget timer");
  assert.equal(clock.now(), started);

  // Advance partway: virtual t=35ms. No lane may expire yet (per-account ceiling is 100ms, shared
  // deadline is 60ms). Then the early lane completes and frees a slot for the sixth account.
  clock.advance(35);
  assert.equal(clock.now(), started + 35);
  for (const id of ids.slice(0, 5)) {
    assert.equal(signals.get(id)?.aborted, false, `first-wave account ${id} must still be live at virtual t=35ms`);
  }
  releaseEarly(agNormalizedQuota(0.75));
  await lateLaneStarted;
  await new Promise<void>((resolve) => setImmediate(resolve));

  // The sixth lane enters at virtual t=35ms and gets only the remaining 25ms of the shared 60ms
  // deadline (min(100, deadline - clock.now())), never a fresh 100ms or 60ms budget.
  assert.equal(callOrder.length, ids.length);
  assert.equal(callOrder[5], late);
  assert.equal(clock.now(), started + 35, "completing the early lane does not advance virtual time");
  assert.equal(budgetsMs.get(late), 25, "late lane budget is trimmed to the virtual remaining time until the shared deadline");
  assert.equal(seenMsArgs.get(late), 25);
  assert.equal(signals.get(late)?.aborted, false);
  assert.equal(signals.get(early)?.aborted, false, "early completed lane is not aborted");
  assert.equal(clock.pendingTimers(), 5, "four first-wave hangs plus the late lane remain scheduled; the early lane's timer was cleared");

  // Advance to virtual t=59ms: the late lane (due at t=60) and first-wave hangs (due at t=60) are
  // all still inside the shared deadline.
  clock.advance(24);
  assert.equal(clock.now(), started + 59);
  for (const id of ids.slice(1)) {
    assert.equal(signals.get(id)?.aborted, false, `account ${id} must remain live at virtual t=59ms`);
  }
  assert.equal(clock.pendingTimers(), 5);

  // One more virtual millisecond reaches the shared total deadline: every remaining lane aborts
  // together, including the late lane that only had 25ms left when it started.
  clock.advance(1);
  assert.equal(clock.now(), started + 60);
  for (const id of ids.slice(1)) {
    assert.equal(signals.get(id)?.aborted, true, `account ${id} must be aborted at the shared 60ms virtual deadline`);
  }
  assert.equal(signals.get(early)?.aborted, false);
  assert.equal(clock.pendingTimers(), 0, "no budget timer remains after the shared deadline");

  const resp = await pendingResponse;
  const elapsedVirtualMs = clock.now() - started;
  socket.destroy();
  assert.equal(elapsedVirtualMs, 60, `total refreshQuota budget finishes at exactly 60 virtual ms, not the 100ms per-account ceiling (virtual elapsed ${elapsedVirtualMs}ms)`);
  assert.deepEqual(resp.accounts.map((a: any) => a.id), ids, "response keeps original ids order across the early lane and late lane");
  const byId = new Map(resp.accounts.map((a: any) => [a.id, a]));
  const earlyView: any = byId.get(early);
  assert.equal(earlyView.quota.stale, undefined);
  assert.equal(earlyView.quota.groups[0].windows[0].remainingFraction, 0.75, "early lane keeps its refreshed quota");
  for (const id of ids.slice(1)) {
    const view: any = byId.get(id);
    assert.equal(view.quota.stale, true, `timed-out account ${id} is independently stale at the shared total deadline`);
    assert.equal(view.quota.groups[0].windows[0].remainingFraction, 0.9, `timed-out account ${id} keeps its old quota`);
  }
});

test("R114 Z1: a failed post-listen start rolls back its listener and the same provider starts again once the obstacle is removed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "account-provider-r114-z1-"));
  const accountsDir = join(dir, "accounts");
  await mkdir(accountsDir, { recursive: true });
  const logs: string[] = [];
  const provider = new AccountProvider({
    dataDir: dir,
    backend: makeBackend(accountsDir),
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
  });
  t.after(async () => {
    await provider.dispose().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  const endpointFile = join(dir, "account-provider.json");
  await mkdir(endpointFile); // pre-created directory makes the discovery-file open("wx") fail after listen
  const first = await provider.start().then(() => null, (error: unknown) => error);
  assert.ok(first instanceof Error, "first start must surface the discovery-file write failure");
  assert.notEqual(first.message, "account provider already started");
  assert.doesNotMatch(first.message, new RegExp(provider.token));

  // Remove the obstacle: the retry must not hit a stale "already started" reservation or a leaked listener.
  await rm(endpointFile, { recursive: true, force: true });
  await provider.start();
  const discovery = JSON.parse(await readFile(endpointFile, "utf8")) as Record<string, unknown>;
  assert.equal(discovery.token, provider.token);
  assert.equal(discovery.address, provider.address);
  assert.equal(discovery.pid, process.pid);

  const socket = await dial(provider.address);
  const r = reader(socket);
  const welcomed = await hello(socket, r, provider.token);
  assert.equal(welcomed.ok, true, "the restarted provider serves requests on its original address");
  socket.destroy();
  await provider.dispose();
  await assert.rejects(stat(endpointFile), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
});

test("R114-r2 Z1: synchronous dispose immediately after start leaves zero live listener or discovery file and the same instance can restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "account-provider-r114-r2-z1-"));
  const accountsDir = join(dir, "accounts");
  await mkdir(accountsDir, { recursive: true });
  const logs: string[] = [];
  const provider = new AccountProvider({
    dataDir: dir,
    backend: makeBackend(accountsDir),
    log: (line) => logs.push(line),
    warn: (line) => logs.push(line),
  });
  t.after(async () => {
    await provider.dispose().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });
  const endpointFile = join(dir, "account-provider.json");
  const [startOutcome, disposeOutcome] = await Promise.allSettled([provider.start(), provider.dispose()]);
  assert.equal(disposeOutcome.status, "fulfilled", "dispose itself must settle cleanly");
  assert.ok(startOutcome.status === "fulfilled" || startOutcome.status === "rejected");
  // Give any late listen callback/microtask continuation ample time to leak a listener or discovery file.
  await new Promise((resolve) => setTimeout(resolve, 120));
  await assert.rejects(stat(endpointFile), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  const connected = await new Promise<boolean>((resolve) => {
    const socket = netConnect(provider.address);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
  assert.equal(connected, false, "a start cancelled by synchronous dispose must not leave a live listener");
  assert.ok(!logs.join("\n").includes(provider.token), "lifecycle logs never contain the discovery token");

  // Cancellation must not wedge the same instance: a later start publishes and serves normally.
  await provider.start();
  const discovery = JSON.parse(await readFile(endpointFile, "utf8")) as Record<string, unknown>;
  assert.equal(discovery.token, provider.token);
  assert.equal(discovery.address, provider.address);
  const socket = await dial(provider.address);
  const r = reader(socket);
  const welcomed = await hello(socket, r, provider.token);
  assert.equal(welcomed.ok, true, "restart after cancelled start serves on the original address");
  socket.destroy();
  await provider.dispose();
  await assert.rejects(stat(endpointFile), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
});
