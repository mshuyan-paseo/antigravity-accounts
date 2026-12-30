/**
 * R228（`antigravity-accounts` Wave 2B）：纯 Paseo 0.23.0 收敛回归。
 *
 * 覆盖四类契约：
 * 1. `S-B6`：全部管理类 RPC 与状态订阅契约显式声明 `permissions: ["daemon.manage"]`；
 * 2. 后台宿主句柄：缺失或残缺的 `server.paseo` 一律 fail-closed，绝不回退自有环回连接；
 * 3. 尾页时间线：移除 0.22.4 单次 `fetchAgentTimeline` 回退，宿主服务句柄与外部 SDK 连接
 *    都只能经 `pages()` / `fetchAgentTimelinePages()` 分页读取（预算与截断保护沿用 R220）；
 * 4. `sdk-mock.ts` 的 `DirectoryFieldValueSchema` 与已安装 `@getpaseo/protocol` 0.23.1 逐字一致。
 *
 * 这些用例在未改动的 v0.9.2 基线代码上先失败（旧代码无显式权限、缺失 `server.paseo` 仍走
 * 自有长连接、无分页能力时回退单页 `fetchAgentTimeline`、sdk-mock 缺导出）。
 */
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { control, getSnapshot, resumeQuotaTurns, statusUpdates } from "../shared/contracts.ts";
import { PaseoLocalClient } from "../server/paseo-client.ts";
import { BoundedTimelineHost, hugeSingleTurnHistory } from "./r220-timeline-host.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const readRepoFile = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");
const unusedHome = (): NodeJS.ProcessEnv => ({ ...process.env, PASEO_HOME: join(tmpdir(), "r228-ag-unused-home") });

// ---------------------------------------------------------------------------
// S-B6: explicit daemon.manage permissions on every management contract
// ---------------------------------------------------------------------------

function assertExplicitManagePermission(contract: { name: string; permissions?: unknown }): void {
  assert.deepEqual(
    contract.permissions,
    ["daemon.manage"],
    `${contract.name} must explicitly declare permissions: ["daemon.manage"]`,
  );
}

test("R228 S-B6 permissions: accounts.snapshot explicitly declares daemon.manage", () => {
  assertExplicitManagePermission(getSnapshot as { name: string; permissions?: unknown });
});

test("R228 S-B6 permissions: accounts.resume-quota explicitly declares daemon.manage", () => {
  assertExplicitManagePermission(resumeQuotaTurns as { name: string; permissions?: unknown });
});

test("R228 S-B6 permissions: accounts.control explicitly declares daemon.manage", () => {
  assertExplicitManagePermission(control as { name: string; permissions?: unknown });
});

test("R228 S-B6 permissions: accounts.status subscription explicitly declares daemon.manage", () => {
  assertExplicitManagePermission(statusUpdates as { name: string; permissions?: unknown });
});

// ---------------------------------------------------------------------------
// Fail-closed hosted service handle (no own-loopback fallback)
// ---------------------------------------------------------------------------

test("R228 fail-closed: PaseoLocalClient.listAntigravitySessions without server.paseo rejects and never dials own loopback", async () => {
  let connects = 0;
  const client = new PaseoLocalClient({ env: unusedHome() });
  (client as any).connect = async () => {
    connects += 1;
    return {
      fetchAgents: async () => ({
        entries: [{ agent: { id: "a1", title: "legacy", status: "idle", provider: "antigravity/model-1" } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    };
  };
  await assert.rejects(
    () => client.listAntigravitySessions(),
    /server\.paseo/,
    "missing server.paseo must fail closed instead of listing through the own connection",
  );
  assert.equal(connects, 0, "own loopback connection must never be dialed as a 0.22.4 fallback");
});

test("R228 fail-closed: PaseoLocalClient.reloadAgent without server.paseo rejects before staging bridge or dialing", async () => {
  const home = await mkdtemp(join(tmpdir(), "r228-ag-reload-"));
  let connects = 0;
  try {
    const client = new PaseoLocalClient({ env: { ...process.env, PASEO_HOME: home } });
    (client as any).connect = async () => {
      connects += 1;
      return { refreshAgent: async () => ({ status: "idle" }) };
    };
    await assert.rejects(() => client.reloadAgent("a1"), /server\.paseo/);
    assert.equal(connects, 0, "reload must not fall back to the own connection's refreshAgent");
    await assert.rejects(
      () => access(join(client.dataDir, "runtime", "agy-bridge.mjs")),
      "service handle validation must happen before staging the bridge file",
    );
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("R228 fail-closed: PaseoLocalClient.patchConfigProviders without server.paseo rejects and never dials own loopback", async () => {
  let connects = 0;
  const client = new PaseoLocalClient({ env: unusedHome() });
  (client as any).connect = async () => {
    connects += 1;
    return { patchDaemonConfig: async () => ({ config: { providers: {} } }) };
  };
  await assert.rejects(() => client.patchConfigProviders({ antigravity: { command: ["agy", "acp"] } }), /server\.paseo/);
  assert.equal(connects, 0, "config patch must not fall back to the own connection's patchDaemonConfig");
});

test("R228 fail-closed: PaseoLocalClient.getDaemonConfig without server.paseo rejects and never dials own loopback", async () => {
  let connects = 0;
  const client = new PaseoLocalClient({ env: unusedHome() });
  (client as any).connect = async () => {
    connects += 1;
    return { getDaemonConfig: async () => ({ config: { providers: {} } }) };
  };
  await assert.rejects(() => client.getDaemonConfig(), /server\.paseo/);
  assert.equal(connects, 0, "config read must not fall back to the own connection's getDaemonConfig");
});

test("R228 fail-closed: a partial server.paseo handle missing required methods is rejected by hosted operations", async () => {
  const partial = { agents: {}, config: {} } as any;
  const client = new PaseoLocalClient({ serviceApi: partial, env: unusedHome() });
  (client as any).connect = async () => {
    throw new Error("own loopback connection must not be used for a malformed service handle");
  };
  await assert.rejects(() => client.listAntigravitySessions(), /server\.paseo/);
  await assert.rejects(() => client.patchConfigProviders({ antigravity: { command: ["agy", "acp"] } }), /server\.paseo/);
  await assert.rejects(() => client.getDaemonConfig(), /server\.paseo/);
});

// ---------------------------------------------------------------------------
// Timeline: 0.22.4 single-page fallback removed; only paged readers allowed
// ---------------------------------------------------------------------------

test("R228 timeline: fetchTailTimeline without any pages() API rejects instead of single-page fetchAgentTimeline fallback", async () => {
  const host = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
  const client = new PaseoLocalClient({ env: unusedHome() });
  (client as any).connect = async () => host.legacyClient();
  await assert.rejects(
    () => client.fetchTailTimeline("s1"),
    /fetchAgentTimelinePages|分页|server\.paseo/,
    "a client without a paged timeline API must fail closed instead of accepting a single bounded page as complete",
  );
  assert.equal(host.legacyCalls.length, 0, "the 0.22.4 single-page fetchAgentTimeline path must never be called");
});

test("R228 timeline: malformed server.paseo without timeline.pages rejects fail-closed without own-connection fallback", async () => {
  const host = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
  const client = new PaseoLocalClient({
    serviceApi: { agents: { ref: () => ({ timeline: {} }) } } as any,
    env: unusedHome(),
  });
  let connects = 0;
  (client as any).connect = async () => {
    connects += 1;
    return host.legacyClient();
  };
  await assert.rejects(
    () => client.fetchTailTimeline("s1"),
    /server\.paseo|timeline\.pages/,
    "a real server.paseo handle must expose timeline.pages; otherwise fail closed",
  );
  assert.equal(connects, 0, "malformed service handle must not silently fall back to the own connection");
  assert.equal(host.legacyCalls.length, 0);
});

test("R228 timeline: external own connection adapts through the 0.23.0 fetchAgentTimelinePages() paged iterator", async () => {
  const host = new BoundedTimelineHost().setHistory("s1", hugeSingleTurnHistory());
  let singleCalls = 0;
  let pagesCalls = 0;
  let yieldedPages = 0;
  const ownClient = {
    fetchAgentTimeline: async () => {
      singleCalls += 1;
      return host.boundedOwnClient().fetchAgentTimeline("s1", { direction: "tail", limit: 200, wholeTurns: true });
    },
    fetchAgentTimelinePages: (agentId: string, options: Record<string, any> = {}) => (async function* () {
      pagesCalls += 1;
      let direction = options.direction ?? "tail";
      let cursor = options.cursor;
      for (;;) {
        const page = host.fetchPage(agentId, { ...options, direction, cursor });
        yieldedPages += 1;
        yield page;
        if (!page.hasOlder) return;
        cursor = page.startCursor;
        direction = "before";
      }
    })(),
  };
  const client = new PaseoLocalClient({ env: unusedHome() });
  (client as any).connect = async () => ownClient;
  const result: any = await client.fetchTailTimeline("s1");
  assert.equal(singleCalls, 0, "single-page fetchAgentTimeline must stay unused");
  assert.equal(pagesCalls, 1, "the external connection must use the SDK paged iterator");
  assert.ok(yieldedPages >= 2, "the SDK paged iterator must walk older pages");
  assert.equal(result.complete, true);
  assert.equal(result.truncated, false);
  assert.equal(result.entries.length, 301);
  assert.equal(result.entries[0].seqEnd, 1);
});

// ---------------------------------------------------------------------------
// Whitelisted sdk-mock addition: DirectoryFieldValueSchema verbatim from protocol
// ---------------------------------------------------------------------------

test("R228 sdk-mock: DirectoryFieldValueSchema is verbatim faithful to installed @getpaseo/protocol 0.23.1 provider-config", async () => {
  const mock = await import("../scripts/ui-structure/sdk-mock.ts") as unknown as Record<string, any>;
  const protocol = await import("@getpaseo/protocol/provider-config") as unknown as Record<string, any>;
  assert.equal(typeof mock.DirectoryFieldValueSchema?.safeParse, "function", "sdk-mock must export DirectoryFieldValueSchema");
  assert.equal(typeof protocol.DirectoryFieldValueSchema?.safeParse, "function", "installed protocol must be 0.23.1 with DirectoryFieldValueSchema");

  const samples: unknown[] = [
    { mode: "managed" },
    { mode: "custom", path: "/tmp/project" },
    { mode: "custom", path: "  C:\\work\\project  " },
    { mode: "custom", path: "" },
    { mode: "custom", path: "   " },
    { mode: "custom" },
    { mode: "custom", path: 42 },
    { mode: "other" },
    { mode: "managed", path: "/tmp/ignored" },
    "managed",
    null,
  ];
  for (const sample of samples) {
    const actual = mock.DirectoryFieldValueSchema.safeParse(sample);
    const expected = protocol.DirectoryFieldValueSchema.safeParse(sample);
    assert.equal(actual.success, expected.success, `safeParse success mismatch for ${JSON.stringify(sample)}`);
    if (actual.success && expected.success) {
      assert.deepEqual(actual.data, expected.data, `safeParse output mismatch for ${JSON.stringify(sample)}`);
    }
  }

  const protocolSource = readFileSync(fileURLToPath(import.meta.resolve("@getpaseo/protocol/provider-config")), "utf8");
  const protocolLines = protocolSource.split(/\r?\n/);
  const verbatim = protocolLines.slice(45, 49).join("\n");
  assert.match(verbatim, /^export const DirectoryFieldValueSchema = z\.discriminatedUnion\("mode", \[/);
  const mockSource = readRepoFile("scripts/ui-structure/sdk-mock.ts").replace(/\r\n/g, "\n");
  assert.ok(mockSource.includes(verbatim), "sdk-mock.ts must carry the exact 4-line DirectoryFieldValueSchema definition from protocol 0.23.1");
});
