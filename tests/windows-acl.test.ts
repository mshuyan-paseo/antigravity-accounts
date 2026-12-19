// G3-05 regression (dispatch 51-C): Windows token discovery files must be hardened with an explicit
// icacls grant to the current user BEFORE inheritance is stripped, best-effort and never blocking.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { currentUserAce, hardenWindowsTokenFile, type AclRunner } from "../server/windows-acl.ts";

test("G3-05: hardening grants the current user first, then strips inheritance, via explicit arg arrays", async () => {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const runner: AclRunner = async (file, args) => { calls.push({ file, args }); };
  await hardenWindowsTokenFile("C:\\some\\token.json", runner);
  if (process.platform !== "win32") {
    assert.equal(calls.length, 0, "non-Windows is a no-op");
    return;
  }
  const user = currentUserAce();
  assert.ok(user, "current user identity must resolve on Windows");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.file, "C:\\some\\token.json");
  assert.deepEqual(calls[0]!.args, ["/grant:r", `${user}:(F)`], "grant the current user explicit full control FIRST");
  assert.deepEqual(calls[1]!.args, ["/inheritance:r"], "strip inheritance only AFTER the explicit grant");
});

test("G3-05: a hardening failure is best-effort — it never throws and logs one sanitized warn", async () => {
  if (process.platform !== "win32") return;
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (msg: unknown) => { warnings.push(String(msg)); };
  try {
    const runner: AclRunner = async () => { throw Object.assign(new Error("icacls boom"), { code: "EACCES" }); };
    await hardenWindowsTokenFile("C:\\some\\token.json", runner); // must resolve, not reject
    assert.equal(warnings.length, 1, "exactly one sanitized warn");
    assert.match(warnings[0]!, /best-effort/);
    assert.match(warnings[0]!, /code=EACCES/);
    assert.ok(!warnings[0]!.includes("icacls boom"), "raw error text is not leaked");
  } finally {
    console.warn = original;
  }
});

test("G3-05: a hardened token file carries no broad principal (even under a broadly-inherited parent)", async (t) => {
  if (process.platform !== "win32") { t.skip("Windows-only ACL behavior"); return; }
  const dir = await mkdtemp(join(tmpdir(), "win-acl-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "token.json");
  await writeFile(file, JSON.stringify({ token: "x" }), "utf8");
  await hardenWindowsTokenFile(file);
  const acl = spawnSync("icacls", [file], { encoding: "utf8" });
  assert.equal(acl.status, 0);
  assert.ok(!/Everyone|BUILTIN\\Users|Authenticated Users|S-1-1-0|S-1-5-11|S-1-5-32-545/i.test(acl.stdout),
    `no broad principal may retain access after hardening: ${acl.stdout}`);
  const user = currentUserAce()!;
  const localPart = user.includes("\\") ? user.split("\\").pop()! : user;
  assert.ok(acl.stdout.includes(localPart), `the current user must retain access: ${acl.stdout}`);
});