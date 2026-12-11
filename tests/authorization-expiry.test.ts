// fix-r6 P4-5 (R3-05): the authorization expiry cleanup timer must never be dropped while a
// session exists. The old one-shot timer returned without rescheduling when a completion was in
// flight (`completing === true`) at the 4-minute deadline. These tests drive the single scheduler
// with a fake clock (no sleeps) and assert the index.server.ts wiring routes through it.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const AUTH_LIFETIME_MS = 4 * 60_000;
const RECHECK_MS = 5_000;

function createClock() {
  let current = 0;
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => current,
    setTimer: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { callback, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number);
    },
    advance: (ms: number) => {
      const target = current + ms;
      for (;;) {
        let earliest: { id: number; callback: () => void; at: number } | null = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        current = earliest.at;
        timers.delete(earliest.id);
        earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

interface Session {
  expires: number;
  completing: boolean;
}

async function makeScheduler(session: { current: Session | null }, onExpire: (s: Session) => void, clock = createClock()) {
  // Dynamic import so each test fails individually on a tree without the module (RED), instead of
  // one whole-file load error.
  const { createAuthorizationExpiry } = await import("../server/authorization-expiry.ts");
  const expiry = createAuthorizationExpiry<Session>({
    getSession: () => session.current,
    onExpire,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    recheckMs: RECHECK_MS,
  });
  return { expiry, clock };
}

test("P4-5: the expiry fires once at the deadline and stops after the session is cleared", async () => {
  const session: { current: Session | null } = { current: { expires: AUTH_LIFETIME_MS, completing: false } };
  const expired: Session[] = [];
  const { expiry, clock } = await makeScheduler(session, (s) => {
    expired.push(s);
    session.current = null; // clearAuthorization equivalent
    expiry.cancel();
  });
  expiry.schedule();
  assert.equal(clock.pending(), 1);
  clock.advance(AUTH_LIFETIME_MS - 1);
  assert.equal(expired.length, 0, "must not fire before the deadline");
  clock.advance(1);
  assert.equal(expired.length, 1);
  assert.equal(clock.pending(), 0, "cleared session leaves no timer");
  clock.advance(AUTH_LIFETIME_MS * 2);
  assert.equal(expired.length, 1, "no repeat fire");
});

test("P4-5: a completion in flight at the deadline keeps a cleanup timer armed (R3-05 invariant)", async () => {
  const session: { current: Session | null } = { current: { expires: AUTH_LIFETIME_MS, completing: false } };
  const expired: Session[] = [];
  const { expiry, clock } = await makeScheduler(session, (s) => {
    expired.push(s);
    session.current = null;
    expiry.cancel();
  });
  expiry.schedule();
  // submit-authorization / complete-authorization is in flight when the deadline passes.
  session.current!.completing = true;
  clock.advance(AUTH_LIFETIME_MS);
  assert.equal(expired.length, 0, "an in-flight completion must not be expired mid-call");
  assert.ok(clock.pending() > 0, "the cleanup timer must be re-armed, not dropped");
  clock.advance(RECHECK_MS - 1);
  assert.equal(expired.length, 0);
  assert.ok(clock.pending() > 0);
  clock.advance(1);
  assert.equal(expired.length, 0, "still completing: re-check again");
  assert.ok(clock.pending() > 0);
  // The completion settles and the session is kept un-completing (e.g. cleared by the failure
  // branch resetting completing); the next recheck must expire it.
  session.current!.completing = false;
  clock.advance(RECHECK_MS);
  assert.equal(expired.length, 1, "once completing clears, the recheck expires the session");
  assert.equal(clock.pending(), 0);
});

test("P4-5: rechecks while completing are spaced by the recheck interval (no tight loop)", async () => {
  const session: { current: Session | null } = { current: { expires: AUTH_LIFETIME_MS, completing: true } };
  let arms = 0;
  const clock = createClock();
  const countingClock = { ...clock, setTimer: (cb: () => void, ms: number) => { arms++; return clock.setTimer(cb, ms); } };
  const { expiry } = await makeScheduler(session, () => {}, countingClock);
  expiry.schedule();
  arms = 0;
  clock.advance(AUTH_LIFETIME_MS + RECHECK_MS * 3);
  assert.ok(arms <= 4, `at most one re-arm per interval boundary, got ${arms}`);
  assert.ok(clock.pending() > 0, "invariant: session exists ⇒ a cleanup timer is pending");
  expiry.cancel();
  assert.equal(clock.pending(), 0);
});

test("P4-5: an async backend cancel in flight keeps the invariant until the session clears", async () => {
  const session: { current: Session | null } = { current: { expires: AUTH_LIFETIME_MS, completing: false } };
  let cancelStarted = 0;
  const { expiry, clock } = await makeScheduler(session, (s) => {
    // index.server onExpire: mark completing, cancel the backend asynchronously, clear on settle.
    s.completing = true;
    cancelStarted++;
  });
  expiry.schedule();
  clock.advance(AUTH_LIFETIME_MS);
  assert.equal(cancelStarted, 1);
  assert.ok(clock.pending() > 0, "session not cleared yet ⇒ recheck stays armed");
  clock.advance(RECHECK_MS * 2);
  assert.equal(cancelStarted, 1, "completing guard prevents duplicate cancels");
  // backend.cancelAuthorization settles → clearAuthorization.
  session.current = null;
  expiry.cancel();
  assert.equal(clock.pending(), 0, "no timer leak after clear");
});

test("P4-5: retryable failure after expiry clears the session and leaves no timer (dispatch scenario)", async () => {
  // Mirrors index.server.ts: submit stalls past the 4-minute deadline (timer re-arms because
  // completing), then fails retryably; keepForRetry requires item.expires > now, which is false,
  // so the finally branch clears the authorization and cancels the timer. Snapshot → idle.
  const session: { current: Session | null } = { current: { expires: AUTH_LIFETIME_MS, completing: false } };
  const expired: Session[] = [];
  const { expiry, clock } = await makeScheduler(session, (s) => {
    expired.push(s);
    session.current = null;
    expiry.cancel();
  });
  expiry.schedule();
  session.current!.completing = true; // submit in flight
  clock.advance(AUTH_LIFETIME_MS + 30_000); // backend stalls 30s past the deadline
  assert.ok(clock.pending() > 0, "cleanup timer survives the in-flight completion");
  // Retryable failure settles: keepForRetry = retryable && hasActive && expires > now → false.
  const keepForRetry = session.current !== null && session.current.expires > clock.now();
  assert.equal(keepForRetry, false);
  session.current = null; // clearAuthorization()
  expiry.cancel();
  assert.equal(clock.pending(), 0);
  assert.equal(expired.length, 0, "the failure branch cleared it; the timer must not double-expire");
  clock.advance(AUTH_LIFETIME_MS * 2);
  assert.equal(expired.length, 0);
});

test("P4-5: cancel clears the pending timer; schedule without a session arms nothing", async () => {
  const session: { current: Session | null } = { current: null };
  const { expiry, clock } = await makeScheduler(session, () => {});
  expiry.schedule();
  assert.equal(clock.pending(), 0);
  session.current = { expires: AUTH_LIFETIME_MS, completing: false };
  expiry.schedule();
  assert.equal(clock.pending(), 1);
  expiry.cancel();
  assert.equal(clock.pending(), 0);
  clock.advance(AUTH_LIFETIME_MS * 2);
  assert.equal(clock.pending(), 0);
});

// ---- Wiring: index.server.ts must route expiry through the single scheduler ----

test("P4-5 wiring: index.server.ts uses the single expiry scheduler and keeps no inline timer", () => {
  const source = readFileSync(join(repoRoot, "index.server.ts"), "utf8");
  assert.match(source, /import \{ createAuthorizationExpiry \} from "\.\/server\/authorization-expiry\.ts";/,
    "the single scheduler module must be imported");
  assert.match(source, /const authorizationExpiry = createAuthorizationExpiry\(/,
    "one scheduler instance owns the authorization expiry timer");
  assert.match(source, /authorizationExpiry\.schedule\(\);/,
    "the authorize branch arms the timer through the scheduler");
  assert.match(source, /authorizationExpiry\.cancel\(\);/,
    "clearAuthorization cancels through the scheduler");
  assert.doesNotMatch(source, /authorizationTimer\s*=\s*setTimeout/,
    "no inline one-shot authorization timer may remain (it dropped the cleanup when completing)");
});
