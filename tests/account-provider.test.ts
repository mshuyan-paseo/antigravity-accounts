// account-provider v1 (P11) — real socket/pipe transport tests (no transport mocking).
// Backend is faked at the module boundary; every frame travels over a real net connection.
// Credentials in fixtures are fake marker strings; tests assert they never reach the audit log.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { connect as netConnect, type Socket } from "node:net";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AccountProvider } from "../server/account-provider.ts";
import { formatAgyTokenFile } from "../server/agy-token-format.ts";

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

test("audit log: op/email/result recorded; fake token markers never appear", async (t) => {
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
  assert.match(joined, /op=issueAgyCredential email=user@example\.test result=ok/);
  assert.match(joined, /op=listAccounts email=- result=ok/);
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
];

test("conversion: TS port matches golden vectors derived from WinCredHelper.FormatAccountBytes", () => {
  const expected: Record<string, unknown> = {
    "valid-with-id-token": GOLDEN_PAYLOAD,
    "millisecond-expiry": { ...GOLDEN_PAYLOAD, id_token: undefined, token: { ...GOLDEN_PAYLOAD.token } },
    "no-id-token-key": { token: GOLDEN_PAYLOAD.token, auth_method: "consumer", id_token_email: "user@example.test" },
    "null-id-token-key": { token: GOLDEN_PAYLOAD.token, auth_method: "consumer", id_token_email: "user@example.test" },
    "bom-prefixed": GOLDEN_PAYLOAD,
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
    input: JSON.stringify(PARITY_VECTORS), encoding: "utf8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  assert.equal(result.status, 0, result.stderr);
  const pythonOutputs = JSON.parse(result.stdout);
  PARITY_VECTORS.forEach((vector, index) => {
    assert.deepEqual(formatAgyTokenFile(vector.raw, vector.id), pythonOutputs[index], vector.name);
  });
});
