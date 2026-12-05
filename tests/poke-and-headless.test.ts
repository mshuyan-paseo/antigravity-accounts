import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { electAccount } from "../server/election.ts";
import type { NormalizedAccountQuota, StandbySample } from "../server/quota-store.ts";
import { RuntimeBroker, type PokeQuotaCheckEvent } from "../server/runtime-broker.ts";

function sendFrame(address: string, payload: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = createConnection(address);
    let data = "";
    client.setEncoding("utf8");
    client.once("error", reject);
    client.on("data", (chunk) => { data += chunk; });
    client.once("close", () => resolve(data));
    client.once("connect", () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
  });
}

test("RuntimeBroker handles authenticated poke-quota-check without polluting bridge snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "broker-poke-"));
  const pokes: PokeQuotaCheckEvent[] = [];
  const broker = new RuntimeBroker(dir, {
    onPokeQuotaCheck: (event) => pokes.push(event),
  });
  await broker.start();

  try {
    const endpoint = JSON.parse(await readFile(join(dir, "runtime-endpoint.json"), "utf8")) as {
      address: string;
      token: string;
    };

    const badReply = await sendFrame(endpoint.address, {
      type: "poke-quota-check",
      token: "0".repeat(endpoint.token.length),
      model: "gemini-4-neon",
    }).catch(() => "");
    assert.equal(badReply, "");
    assert.equal(pokes.length, 0);

    const okReply = await sendFrame(endpoint.address, {
      type: "poke-quota-check",
      token: endpoint.token,
      model: "  gemini-4-neon  ",
    });
    assert.deepEqual(JSON.parse(okReply.trim()), { type: "poke-ack", ok: true });
    assert.equal(pokes.length, 1);
    assert.equal(pokes[0]?.model, "gemini-4-neon");
    assert.deepEqual(broker.snapshot(), []);
    assert.equal(broker.isQuiescent(), true);
  } finally {
    await broker.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("electAccount switches automatically on exhausted or low idle quota even with zero active sessions", () => {
  const NOW = 1_800_000_000_000;
  const makeQuota = (w5h: number, weekly: number): NormalizedAccountQuota => ({
    fetchedAt: NOW,
    tier: "PRO",
    isPro: true,
    forbidden: false,
    restricted: false,
    groups: [
      {
        groupId: "gemini",
        name: "Gemini",
        w5h: { remaining: w5h, resetAt: NOW + 3_600_000, observedAt: NOW },
        weekly: { remaining: weekly, resetAt: NOW + 86_400_000, observedAt: NOW },
      },
    ],
    modelNames: new Set(["gemini-4-neon"]),
  });
  const candidates: StandbySample[] = [
    {
      accountId: "cand-1",
      email: "cand1@example.test",
      source: "live",
      quota: makeQuota(0.95, 0.8),
    },
  ];

  const exhaustedDecision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0, 0.5),
    requiredModelIds: [],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(exhaustedDecision.action, "switch");
  assert.equal(exhaustedDecision.switchMode, "hard");
  assert.equal(exhaustedDecision.targetAccountId, "cand-1");

  const lowIdleDecision = electAccount({
    now: NOW,
    currentAccountId: "cur",
    currentQuota: makeQuota(0.04, 0.5),
    requiredModelIds: [],
    candidates,
    cooldown: { until: 0, departedAccountIds: [] },
    lastUsedAt: {},
    idleSoftSwitchEligible: true,
  });
  assert.equal(lowIdleDecision.action, "switch");
  assert.equal(lowIdleDecision.switchMode, "idle-soft");
  assert.equal(lowIdleDecision.targetAccountId, "cand-1");
});
