import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const helperPath = join(repoRoot, "runtime", "linux-cred-helper.py");

async function findPython() {
  const candidates = [process.env.AGY_TEST_PYTHON, "python3", "python"].filter(Boolean);
  for (const candidate of candidates) {
    try {
      await execFileAsync(candidate, ["--version"], { timeout: 5_000 });
      return candidate;
    } catch {
      // Try the next interpreter name.
    }
  }
  return null;
}

// Pure-logic fixture driver: imports the helper, redirects all storage to a temp
// workspace, and asserts parity with WinCredHelper.cs. Never touches real credentials.
const DRIVER = String.raw`
import base64
import importlib.util
import json
import os
import stat
import sys

helper_path, work = sys.argv[1], sys.argv[2]
spec = importlib.util.spec_from_file_location("linux_cred_helper", helper_path)
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)
real_read_keyring = h.read_keyring
real_write_keyring = h.write_keyring

def check(cond, msg):
    if not cond:
        raise AssertionError(msg)

fallback = os.path.join(work, "fallback-token")
h.fallback_token_path = lambda: fallback

UUID = "11111111-1111-1111-1111-111111111111"
account = {"id": UUID, "email": "User@Example.com",
           "token": {"access_token": "at", "refresh_token": "rt", "expiry_timestamp": 1700000000}}
expected = ('{"token":{"access_token":"at","token_type":"Bearer","refresh_token":"rt",'
            '"expiry":"2023-11-14T22:13:20.000000Z","expires_in":3599},'
            '"auth_method":"consumer","id_token_email":"User@Example.com"}')

# 1. Byte-level JSON assembly + roundtrip email extraction.
payload = h.format_account_bytes(json.dumps(account), UUID)
check(payload == expected.encode("utf-8"), "assembly mismatch: %r" % payload)
check(h.extract_native_email(payload) == "user@example.com", "roundtrip email")

acct_ms = json.loads(json.dumps(account)); acct_ms["token"]["expiry_timestamp"] = 1700000000123
check(h.format_account_bytes(json.dumps(acct_ms), UUID) == payload, "ms expiry normalization")

acct_id = json.loads(json.dumps(account)); acct_id["token"]["id_token"] = "abc.def.ghi"
check(b'"id_token":"abc.def.ghi"' in h.format_account_bytes(json.dumps(acct_id), UUID), "id_token included")
acct_null = json.loads(json.dumps(account)); acct_null["token"]["id_token"] = None
check(h.format_account_bytes(json.dumps(acct_null), UUID) == payload, "null id_token omitted")
acct_bad = json.loads(json.dumps(account)); acct_bad["token"]["id_token"] = 123
check(h.format_account_bytes(json.dumps(acct_bad), UUID) is None, "non-string id_token rejected")

# 2. Input-validation rejections.
def rej(mut, msg):
    a = json.loads(json.dumps(account)); mut(a)
    check(h.format_account_bytes(json.dumps(a), UUID) is None, msg)
rej(lambda a: a.update(id="22222222-2222-2222-2222-222222222222"), "id mismatch")
rej(lambda a: a.update(email="not-an-email"), "bad email")
rej(lambda a: a.update(disabled=True), "disabled")
rej(lambda a: a.update(banned=True), "banned")
rej(lambda a: a.update(validation_blocked=True), "validation_blocked")
rej(lambda a: a["token"].update(email="other@example.com"), "token email mismatch")
rej(lambda a: a["token"].pop("access_token"), "missing access_token")
rej(lambda a: a["token"].pop("refresh_token"), "missing refresh_token")
rej(lambda a: a["token"].update(expiry_timestamp=0), "zero expiry")
rej(lambda a: a["token"].update(expiry_timestamp=-5), "negative expiry")
rej(lambda a: a["token"].update(expiry_timestamp="1700000000"), "string expiry")
rej(lambda a: a["token"].update(expiry_timestamp=1.5), "fractional expiry")
rej(lambda a: a.pop("token"), "missing token")
a = json.loads(json.dumps(account)); a["token"]["email"] = "user@example.com"
check(h.format_account_bytes(json.dumps(a), UUID) == payload, "case-insensitive token email")
check(h.format_account_bytes("\ufeff" + json.dumps(account), UUID) == payload, "BOM stripped")
check(h.format_account_bytes("[1,2]", UUID) is None, "array rejected")
check(h.format_account_bytes("not json", UUID) is None, "invalid json rejected")

# 3. extract_native_email variants.
def native(id_token_email=None, id_token=None, **kw):
    d = {"auth_method": "consumer", "token": {"refresh_token": "rt"}}
    if id_token_email is not None: d["id_token_email"] = id_token_email
    if id_token is not None: d["id_token"] = id_token
    d.update(kw)
    return json.dumps(d).encode("utf-8")
check(h.extract_native_email(native(id_token_email="Mixed@Example.COM")) == "mixed@example.com", "id_token_email lower")
check(h.extract_native_email(native(id_token_email="bad")) is None, "invalid id_token_email no fallback")
claims = {"email": "Jwt@Example.com", "email_verified": True, "iss": "https://accounts.google.com"}
seg = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
check(h.extract_native_email(native(id_token="eyJhbGciOiJSUzI1NiJ9." + seg + ".sig")) == "jwt@example.com", "jwt email")
seg2 = base64.urlsafe_b64encode(json.dumps(dict(claims, iss="https://evil.example.com")).encode()).decode().rstrip("=")
check(h.extract_native_email(native(id_token="h." + seg2 + ".s")) is None, "wrong iss")
seg3 = base64.urlsafe_b64encode(json.dumps(dict(claims, email_verified=False)).encode()).decode().rstrip("=")
check(h.extract_native_email(native(id_token="h." + seg3 + ".s")) is None, "unverified email")
check(h.extract_native_email(json.dumps({"auth_method": "other", "token": {"refresh_token": "rt"}, "id_token_email": "a@b.com"}).encode()) is None, "non-consumer")
check(h.extract_native_email(json.dumps({"auth_method": "consumer", "token": {}, "id_token_email": "a@b.com"}).encode()) is None, "missing refresh_token")
check(h.extract_native_email(b"\xff\xfe") is None, "invalid utf-8")
check(h.extract_native_email(("\ufeff" + json.dumps({"auth_method": "consumer", "token": {"refresh_token": "rt"}, "id_token_email": "bom@example.com"})).encode()) == "bom@example.com", "BOM extract")

# 4. 2560-byte blob limit.
big = {"id": UUID, "email": "User@Example.com",
       "token": {"access_token": "x" * 3000, "refresh_token": "rt", "expiry_timestamp": 1700000000}}
bigpayload = h.format_account_bytes(json.dumps(big), UUID)
check(bigpayload is not None and len(bigpayload) > h.MAX_BLOB, "big payload formed")
check(h.write_credential(bigpayload) is False, "oversize write rejected")
check(h.write_credential(b"") is False, "empty write rejected")

# 5. Path safety (symlink checks skipped when the host cannot create symlinks).
regular = os.path.join(work, "acct.json")
with open(regular, "w") as f: f.write("{}")
check(h.is_safe_account_file(regular) is True, "regular file safe")
check(h.is_safe_account_file(work) is False, "directory rejected")
check(h.is_safe_account_file(os.path.join(work, "missing.json")) is False, "missing rejected")
try:
    link = os.path.join(work, "link.json")
    os.symlink(regular, link)
    check(h.is_safe_account_file(link) is False, "symlink file rejected")
    linkdir = os.path.join(work, "linkdir")
    os.symlink(work, linkdir, target_is_directory=True)
    check(h.is_safe_account_file(os.path.join(linkdir, "acct.json")) is False, "symlinked ancestor rejected")
except OSError:
    pass

# 6. Fallback file write/read verification.
check(h.write_fallback(payload) is True, "fallback write verified")
check(h.read_fallback() == payload, "fallback readback")
if os.name == "posix":
    check(stat.S_IMODE(os.stat(fallback).st_mode) == 0o600, "fallback mode 0600")
with open(fallback, "wb") as f: f.write(b"")
check(h.read_fallback() == b"", "empty fallback -> empty bytes")
with open(fallback, "wb") as f: f.write(b"y" * 3000)
check(h.read_fallback() == b"", "oversize fallback -> empty bytes")
os.unlink(fallback)
try:
    h.read_fallback(); raise AssertionError("expected FileNotFoundError")
except FileNotFoundError:
    pass

# 7. Keyring unavailable -> fallback for both read and write.
def raise_unavail(*a, **k):
    raise h.KeyringUnavailable("test")
h.read_keyring = raise_unavail
h.write_keyring = raise_unavail
check(h.read_credential() is None, "no credential anywhere -> None")
check(h.write_credential(payload) is True, "write falls back to file")
check(h.read_credential() == payload, "read falls back to file")

# 8. /proc parsing fixture.
proc = os.path.join(work, "proc")
os.makedirs(proc)
def mkpid(pid, argv, uid=1000):
    d = os.path.join(proc, str(pid)); os.makedirs(d)
    with open(os.path.join(d, "cmdline"), "wb") as f:
        f.write(b"\x00".join(argv) + b"\x00")
    with open(os.path.join(d, "status"), "w") as f:
        f.write("Name:\tagy\nUid:\t%d\t%d\t%d\t%d\n" % (uid, uid, uid, uid))
mkpid(100, [b"/usr/bin/agy", b"acp"])
mkpid(200, [b"agy", b"--bg-updater"])
mkpid(300, [b"agy", b"--bg-updater", b"acp"])
mkpid(400, [b"/usr/bin/agy", b"acp"], uid=1001)
mkpid(500, [b"/usr/bin/other"])
mkpid(600, [b"agy"])
check(h.scan_agy_pids(proc_root=proc, uid=1000) == [100, 300, 600], "proc scan")

# 9. D-Bus session close + CreateItem prompt validation (stubs only, no real keyring).
h.read_keyring = real_read_keyring
h.write_keyring = real_write_keyring

SESSION = "/org/freedesktop/secrets/session/s1"
ITEM = "/org/freedesktop/secrets/collection/login/1"

class Tracker:
    def __init__(self):
        self.close = 0
        self.create = 0

class FakeDbus:
    @staticmethod
    def Interface(obj, name):
        return obj
    @staticmethod
    def Dictionary(d, signature=None):
        return d
    @staticmethod
    def Struct(t, signature=None):
        return t
    @staticmethod
    def ObjectPath(p):
        return str(p)
    @staticmethod
    def ByteArray(b):
        return bytes(b)

class FakeSession:
    def __init__(self, tr):
        self.tr = tr
    def Close(self):
        self.tr.close += 1

class FakeItem:
    def __init__(self, value):
        self.value = value
    def GetSecret(self, session):
        return (session, b"", self.value, "text/plain")

class FakeCollection:
    def __init__(self, tr, create_result, items):
        self.tr = tr
        self.create_result = create_result
        self.items = items
    def SearchItems(self, attrs):
        return (self.items, [])
    def CreateItem(self, props, secret, replace):
        self.tr.create += 1
        return self.create_result

class FakeBus:
    def __init__(self, tr, item):
        self.tr = tr
        self.item = item
        self.session = FakeSession(tr)
    def get_object(self, name, path):
        if path == SESSION:
            return self.session
        return self.item

def install_keyring(tr, create_result, item_value, items):
    item = FakeItem(item_value)
    bus = FakeBus(tr, item)
    collection = FakeCollection(tr, create_result, items)
    h._open_keyring = lambda: (FakeDbus(), bus, None, collection, SESSION)

tr = Tracker()
install_keyring(tr, (ITEM, "/"), payload, [ITEM])
check(h.read_keyring() == payload, "stub read returns value")
check(tr.close == 1, "read_keyring closed session")

tr = Tracker()
install_keyring(tr, (ITEM, "/"), payload, [ITEM])
with open(fallback, "wb") as f: f.write(b"stale")
check(h.write_keyring(payload) is True, "stub write succeeds")
check(tr.create == 1, "CreateItem called once")
check(tr.close == 2, "write + readback sessions closed")
check(not os.path.exists(fallback), "stale fallback removed on success")

tr = Tracker()
install_keyring(tr, (ITEM, "/"), b"different", [ITEM])
with open(fallback, "wb") as f: f.write(b"keep")
check(h.write_keyring(payload) is False, "write fails on readback mismatch")
check(tr.close == 2, "failed write closed sessions")
check(os.path.exists(fallback), "fallback preserved on readback failure")

tr = Tracker()
install_keyring(tr, (ITEM, "/org/freedesktop/secrets/prompt/p1"), payload, [ITEM])
with open(fallback, "wb") as f: f.write(b"keep")
check(h.write_keyring(payload) is False, "prompt path rejects write")
check(tr.close == 1, "session closed on prompt rejection")
check(tr.create == 1, "CreateItem attempted")
check(os.path.exists(fallback), "fallback preserved on prompt")

tr = Tracker()
install_keyring(tr, ("/", "/"), payload, [ITEM])
check(h.write_keyring(payload) is False, "empty item path rejects")
tr = Tracker()
install_keyring(tr, ITEM, payload, [ITEM])
check(h.write_keyring(payload) is False, "non-tuple CreateItem result rejects")

print("ALL_OK")
`;

test("linux-cred-helper.py mirrors WinCredHelper.cs logic on temporary fixtures", async () => {
  const python = await findPython();
  assert.ok(python, "a python3 interpreter is required for linux-cred-helper tests");
  const work = await mkdtemp(join(tmpdir(), "linux-cred-"));
  const driverPath = join(work, "driver.py");
  await writeFile(driverPath, DRIVER, "utf8");
  try {
    const { stdout } = await execFileAsync(python, [driverPath, helperPath, work], {
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    assert.match(stdout, /ALL_OK/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("linux-cred-helper.py CLI rejects invalid input without touching credentials", async () => {
  const python = await findPython();
  assert.ok(python, "a python3 interpreter is required for linux-cred-helper tests");
  for (const args of [[], ["bogus"], ["write", "relative.json", "not-a-uuid"], ["read", "extra"]]) {
    const { stdout } = await execFileAsync(python, [helperPath, ...args], { timeout: 15_000 });
    assert.equal(JSON.parse(stdout.trim()).status, "invalid-input");
  }
});
