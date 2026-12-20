import assert from "node:assert/strict";
import test from "node:test";
import { renameAtomic } from "../server/runtime-paths.ts";

/** Dispatch 104-Rel-B follow-up: bounded backoff authority for Windows transient rename locks. */
const BACKOFF_MS = [25, 50, 100, 200, 400];
const LOCK_CODES = ["EPERM", "EACCES", "EBUSY"] as const;

function lockError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`simulated transient ${code}`), { code });
}

function harness(failures: number, code: string) {
  const calls: Array<[string, string]> = [];
  const sleeps: number[] = [];
  let attempts = 0;
  const renameFn = async (from: string, to: string): Promise<void> => {
    calls.push([from, to]);
    attempts += 1;
    if (attempts <= failures) throw lockError(code);
  };
  const sleepFn = async (ms: number): Promise<void> => {
    sleeps.push(ms);
  };
  return { calls, sleeps, renameFn, sleepFn, attempts: () => attempts };
}

test("renameAtomic win32 transient EPERM/EACCES/EBUSY retries with bounded backoff then succeeds", async () => {
  for (const code of LOCK_CODES) {
    const h = harness(2, code);
    await renameAtomic("a.tmp", "a", { platform: "win32", renameFn: h.renameFn, sleepFn: h.sleepFn });
    assert.equal(h.attempts(), 3, `${code}: initial attempt + 2 retries`);
    assert.deepEqual(h.sleeps, [25, 50], `${code}: backoff sequence prefix`);
    assert.deepEqual(h.calls, [["a.tmp", "a"], ["a.tmp", "a"], ["a.tmp", "a"]]);
  }
  const full = harness(5, "EBUSY");
  await renameAtomic("b.tmp", "b", { platform: "win32", renameFn: full.renameFn, sleepFn: full.sleepFn });
  assert.equal(full.attempts(), 6, "max 6 attempts (1 initial + 5 retries)");
  assert.deepEqual(full.sleeps, BACKOFF_MS, "full bounded backoff [25,50,100,200,400]");
});

test("renameAtomic win32 persistent EPERM exhausts retries and rethrows the original error object", async () => {
  const original = lockError("EPERM");
  const sleeps: number[] = [];
  let attempts = 0;
  const renameFn = async (): Promise<void> => {
    attempts += 1;
    throw original;
  };
  const sleepFn = async (ms: number): Promise<void> => {
    sleeps.push(ms);
  };
  await assert.rejects(
    renameAtomic("c.tmp", "c", { platform: "win32", renameFn, sleepFn }),
    (error: unknown) => error === original && (error as NodeJS.ErrnoException).code === "EPERM",
  );
  assert.equal(attempts, 6);
  assert.deepEqual(sleeps, BACKOFF_MS);
});

test("renameAtomic win32 ENOENT fails immediately without retry", async () => {
  const h = harness(Infinity, "ENOENT");
  await assert.rejects(
    renameAtomic("missing.tmp", "missing", { platform: "win32", renameFn: h.renameFn, sleepFn: h.sleepFn }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT",
  );
  assert.equal(h.attempts(), 1);
  assert.deepEqual(h.sleeps, []);
});

test("renameAtomic win32 EXDEV fails immediately without retry", async () => {
  const h = harness(Infinity, "EXDEV");
  await assert.rejects(
    renameAtomic("x.tmp", "x", { platform: "win32", renameFn: h.renameFn, sleepFn: h.sleepFn }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EXDEV",
  );
  assert.equal(h.attempts(), 1);
  assert.deepEqual(h.sleeps, []);
});

test("renameAtomic linux EPERM fails immediately without retry", async () => {
  const h = harness(Infinity, "EPERM");
  await assert.rejects(
    renameAtomic("d.tmp", "d", { platform: "linux", renameFn: h.renameFn, sleepFn: h.sleepFn }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EPERM",
  );
  assert.equal(h.attempts(), 1);
  assert.deepEqual(h.sleeps, []);
});

test("renameAtomic success paths stay single-call with zero sleeps", async () => {
  const win = harness(0, "EPERM");
  await renameAtomic("e.tmp", "e", { platform: "win32", renameFn: win.renameFn, sleepFn: win.sleepFn });
  assert.equal(win.attempts(), 1);
  assert.deepEqual(win.sleeps, []);
  const linux = harness(0, "EPERM");
  await renameAtomic("f.tmp", "f", { platform: "linux", renameFn: linux.renameFn, sleepFn: linux.sleepFn });
  assert.equal(linux.attempts(), 1);
  assert.deepEqual(linux.sleeps, []);
});
