// G3-04 regression (dispatch 51-C): hostProblem must distinguish a PERMANENT unsupported platform
// (stop the 30s idle tick re-arm) from a TRANSIENT init failure (bounded-backoff retry via the tick).
// The pure backoff is unit-tested; the contribute() wiring is locked by source-structure assertions
// (repo pattern: contribute() cannot be safely instantiated in a unit test).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";
import { launchInitRetryDelayMs } from "../index.server.ts";

const source = readFileSync(fileURLToPath(new URL("../index.server.ts", import.meta.url)), "utf8");

test("G3-04: launch-init retry backoff is bounded, monotonic and caps at 60s", () => {
  const delays = Array.from({ length: 10 }, (_, i) => launchInitRetryDelayMs(i));
  for (const d of delays) {
    assert.ok(d >= 5_000 && d <= 60_000, `delay ${d} must stay within [5s, 60s]`);
  }
  for (let i = 1; i < delays.length; i++) {
    assert.ok(delays[i]! >= delays[i - 1]!, "backoff must be non-decreasing");
  }
  assert.equal(delays[0], 5_000);
  assert.equal(delays.at(-1), 60_000, "backoff must cap at 60s");
});

test("G3-04 wiring: the unsupported-platform branch marks hostProblem permanent", () => {
  const idx = source.indexOf("仅支持 Windows 与 Linux 主机");
  assert.ok(idx > 0, "platform guard not found");
  const window = source.slice(idx, idx + 200);
  assert.match(window, /hostProblemPermanent\s*=\s*true/, "the platform branch must set hostProblemPermanent = true");
});

test("G3-04 wiring: the tick stops re-arming for a permanent hostProblem (no idle spin)", () => {
  assert.match(source, /if\s*\(!disposed\s*&&\s*!hostProblemPermanent\)\s*\{/,
    "the tick finally must guard re-arm with !hostProblemPermanent");
  assert.match(source, /function wakeTick\(\)\s*\{\s*if\s*\(disposed\s*\|\|\s*hostProblemPermanent\)\s*return;/,
    "wakeTick must not restart the idle spin for a permanent hostProblem");
});

test("G3-04 wiring: a transient hostProblem is retried with bounded backoff from the tick", () => {
  assert.match(source, /async function retryLaunchInit\(\)/, "a transient retry function must exist");
  assert.match(source, /!hostProblemPermanent\s*&&\s*Date\.now\(\)\s*>=\s*nextInitRetryAt/,
    "the tick must gate the transient retry on the backoff deadline");
  assert.match(source, /nextInitRetryAt\s*=\s*Date\.now\(\)\s*\+\s*launchInitRetryDelayMs/,
    "a failed retry must schedule the next attempt via the bounded backoff");
});