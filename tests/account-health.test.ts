import assert from "node:assert/strict";
import test from "node:test";
import { BackendError, type BackendAccount, type BackendQuota } from "../server/managed-backend.ts";
import { normalizeQuota, QuotaStore } from "../server/quota-store.ts";
import { previewStandbyCandidate, electAccount } from "../server/election.ts";

const now0 = Date.UTC(2026, 11, 4);
const q: BackendQuota = {
  lastUpdated: (now0 - 9 * 3600_000) / 1000, subscriptionTier: "PRO", forbidden: false, models: [],
  groups: [{
    name: "Gemini",
    buckets: [
      {id:"short", window:"5h", remainingFraction:0.9, resetTime:new Date(now0 + 3600_000).toISOString(), observedAt:now0},
      {id:"week", window:"weekly", remainingFraction:0.9, resetTime:new Date(now0 + 86400_000).toISOString(), observedAt:now0},
    ],
  }],
};
const list = (ids: string[]): BackendAccount[] => ids.map(id=>({ id, email:id+"@example.test", name:null, disabled:false, quota:q }));
const empty = { ...q, groups: [], lastUpdated: now0 / 1000 };

test("empty quota reads are transient read failures: no account lock, cache kept, candidates still participate", async () => {
  assert.equal(normalizeQuota({ ...empty, models:[{name:"gemini",percentage:100,resetTime:""}] }, now0).fetchedAt, 0);
  let probes = 0;
  let lists = 0;
  let issue = true;
  let now = now0;
  const store = new QuotaStore({
    async listAccounts() { lists++; return list(["active","good","bad"]); },
    async fetchQuota(id) { return id === "bad" && issue ? empty : q; },
    async probeAccount(id, limit) { assert.equal(id,"bad"); assert.ok(limit! > 0 && limit! <= 15_000); probes++; return undefined; },
  }, {now:()=>now,sleep:async()=>{}});
  await store.syncAccounts();
  const cached = store.getQuota("bad")?.fetchedAt;
  await store.refreshAll("manual");
  // Read failure must NOT become an account lock; it is tracked separately and auto-retried.
  assert.equal(store.getUnavailability("bad"),undefined);
  assert.equal(store.readFailure("bad")?.kind,"empty-quota");
  assert.equal(store.getQuota("bad")?.fetchedAt,cached);
  assert.equal(store.refreshView()?.accounts?.find(x=>x.accountId==="bad")?.status,"failed");
  assert.equal(store.refreshView()?.accounts?.find(x=>x.accountId==="bad")?.reason,"empty-quota");
  assert.equal(probes,1);
  assert.equal(lists,3);
  // Election sampling no longer pre-skips the account: it retries live, then falls back to fresh cache.
  assert.equal((await store.sampleCandidatesForElection("active")).find(x=>x.accountId==="bad")?.source,"cache");
  await store.refreshAll("manual");
  assert.equal(probes,1);
  now += 15 * 60_000;
  await store.refreshAll("manual");
  assert.equal(probes,2);
  issue = false;
  const listsBeforeHealthyRound = lists;
  await store.refreshAll("manual");
  assert.equal(lists, listsBeforeHealthyRound, "healthy reads do not request extra diagnostics");
  assert.equal(store.getUnavailability("bad"),undefined);
  assert.equal(store.readFailure("bad"),undefined);
  assert.equal(store.refreshView()?.accounts?.find(x=>x.accountId==="bad")?.status,"updated");
});

test("manual recheck clears only the target lock and bypasses probe cooldown", async () => {
  let locked = true, stillBlocked = true, probes = 0, clears = 0;
  const makeAccounts = () => list(["active","bad"]).map(a=>a.id!=="bad"||!locked ? a : {
    ...a, validationBlocked:true, validationUrl:"https://accounts.google.com/verify", quota:{...q,forbidden:true},
  });
  const store = new QuotaStore({
    async listAccounts(){ return makeAccounts(); },
    async fetchQuota(id){ assert.equal(id,"bad"); return stillBlocked ? empty : q; },
    async probeAccount(id){ assert.equal(id,"bad"); probes++; locked=true; return {kind:"validation-required",reason:"verification needed"}; },
    async clearAccountForbidden(id){ assert.equal(id,"bad"); clears++; locked=false; },
  }, {now:()=>now0,sleep:async()=>{}});
  await store.syncAccounts();
  await store.recheckAccount("bad");
  assert.equal(store.getUnavailability("bad")?.kind,"validation-required");
  await store.recheckAccount("bad");
  assert.equal(probes,2);
  stillBlocked=false;
  await store.recheckAccount("bad");
  assert.equal(clears,3);
  assert.equal(store.getUnavailability("bad"),undefined);
});

test("both election paths exclude unavailable candidates even with healthy cached quota", () => {
  const healthy = normalizeQuota(q,now0);
  const candidate = {accountId:"bad", email:"bad@example.test", source:"cache" as const, quota:healthy,
    unavailability:{kind:"validation-required" as const,reason:"verification needed"}};
  const common = {now:now0,currentAccountId:"active",currentQuota:healthy,candidates:[candidate],
    requiredModelIds:["gemini"],cooldown:{until:0,departedAccountIds:[]},lastUsedAt:{}};
  assert.equal(previewStandbyCandidate(common),undefined);
  const decision=electAccount({...common,forceZeroSwitch:true});
  assert.equal(decision.audits.find(a=>a.accountId==="bad")?.eligible,false);
  assert.equal(decision.audits.find(a=>a.accountId==="bad")?.reason,"validation-required");
});

test("transient throttling never excludes an otherwise verified account", async () => {
  const store = new QuotaStore({
    async listAccounts(){return list(["active","limited"]);},
    async fetchQuota(){throw new BackendError("UNAVAILABLE",{temporary:true,httpStatus:429});},
    async probeAccount(){assert.fail("429 must never trigger a probe");},
  },{now:()=>now0,sleep:async()=>{}});
  await store.syncAccounts();
  await store.refreshAll("manual","limited");
  assert.equal(store.getUnavailability("limited"),undefined);
  assert.equal((await store.sampleCandidatesForElection("active"))[0]?.source,"cache");
});

test("403 quota and a late backend lock are never reported as updated", async () => {
  let round = 0;
  const store = new QuotaStore({
    async listAccounts() {
      round++;
      return list(["restricted","racing"]).map(a=>round > 1 && a.id==="racing" ? {...a,banned:true} : a);
    },
    async fetchQuota(id) { return id==="restricted" ? {...q,forbidden:true} : q; },
  }, {now:()=>now0,sleep:async()=>{}});
  await store.syncAccounts();
  await store.refreshAll("manual");
  assert.equal(round,2);
  assert.deepEqual(store.refreshView()?.accounts?.map(r=>[r.status,r.reason]), [
    ["failed","restricted"],["failed","banned"],
  ]);
  assert.equal(store.refreshView()?.status,"failed");
  assert.deepEqual((await store.sampleCandidatesForElection("none")).map(r=>r.skipReason),["restricted","banned"]);
});

test("manual recheck confirms the account remains unlocked after a valid quota read", async () => {
  let locked = true;
  const store = new QuotaStore({
    async listAccounts() {return list(["bad"]).map(a=>({...a,validationBlocked:locked,
      validationUrl:locked ? "https://accounts.google.com/verify" : undefined}));},
    async clearAccountForbidden() {locked = false;},
    async fetchQuota() {locked = true; return q;},
    async probeAccount() {assert.fail("a recaptured known validation lock needs no extra probe");},
  }, {now:()=>now0,sleep:async()=>{}});
  await store.syncAccounts();
  await store.recheckAccount("bad");
  assert.equal(store.getUnavailability("bad")?.kind,"validation-required");
  assert.equal(store.refreshView()?.accounts?.[0]?.status,"failed");
  assert.equal(store.refreshView()?.accounts?.[0]?.reason,"validation-required");
});
