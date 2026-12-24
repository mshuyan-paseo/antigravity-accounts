// 派单 207-C / AG-01 / X-01：Paseo SDK 0.22.4 全量对齐与现时态文档回归。
// 纯静态事实断言（不启动宿主、不联网）：锁文件/清单/现时态文档必须与真实已安装宿主同代。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const readJson = (rel: string) => JSON.parse(read(rel).replace(/^\uFEFF/, ""));

const SDK_PACKAGES = ["client", "plugin", "protocol", "relay"] as const;

test("AG-207C/AG-01: package pins and lock align exactly 0.22.4 and production dependencies stay free of test-only packages", () => {
  const pkg = readJson("../package.json");
  const lock = readJson("../package-lock.json");
  assert.match(pkg.version, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/, "package.json version must be a stable semver");
  assert.equal(lock.version, pkg.version, "lock.version must mirror package.json version");
  assert.equal(lock.packages[""].version, pkg.version, "lock root package version must mirror package.json version");
  assert.equal(pkg.dependencies["@getpaseo/client"], "0.22.4");
  assert.equal(pkg.devDependencies["@getpaseo/plugin"], "0.22.4");
  // The root lock entries mirror the manifest (dependencies/devDependencies), no range drift.
  assert.equal(lock.packages[""].dependencies["@getpaseo/client"], "0.22.4");
  assert.equal(lock.packages[""].devDependencies["@getpaseo/plugin"], "0.22.4");
  for (const name of SDK_PACKAGES) {
    const entry = lock.packages[`node_modules/@getpaseo/${name}`];
    assert.ok(entry, `lock must carry node_modules/@getpaseo/${name}`);
    assert.equal(entry.version, "0.22.4", `lock ${name}`);
    assert.match(entry.resolved, new RegExp(`/@getpaseo/${name}/-/${name}-0\\.22\\.4\\.tgz$`), `resolved ${name}`);
    assert.match(entry.integrity, /^sha512-/, `integrity ${name}`);
  }
  // Production dependency surface: only the runtime client + ws. Test/dev tooling (plugin SDK,
  // typescript, playwright-core, react*, esbuild, zod-for-tests, @types/*) must never leak here.
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@getpaseo/client", "ws"]);
  assert.deepEqual(Object.keys(lock.packages[""].dependencies).sort(), ["@getpaseo/client", "ws"]);
  const devOnly = new Set(Object.keys(pkg.devDependencies));
  for (const [name, version] of Object.entries(lock.packages[""].dependencies as Record<string, string>)) {
    assert.ok(!name.startsWith("@types/"), `${name} is test-only tooling`);
    assert.ok(!["typescript", "playwright-core", "esbuild", "react", "react-dom", "react-native", "react-test-renderer", "@getpaseo/plugin", "zod"].includes(name), `${name} must not be a direct production dependency`);
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} pinned exact`);
  }
  for (const name of ["@getpaseo/client", "ws"]) assert.ok(!devOnly.has(name) || name === "@getpaseo/client", `${name} not duplicated as dev-only tooling`);
  assert.equal(lock.packages["node_modules/@getpaseo/plugin"].dev, true, "plugin SDK remains a devDependency");
});

test("AG-207C/AG-01/X-01: manifest requires Paseo >=0.22.4 and present-tense docs describe 0.22.4 with an Unreleased changelog section", () => {
  const pkg = readJson("../package.json");
  const manifest = readJson("../paseo-plugin.json");
  assert.equal(manifest.requirements.paseo, ">=0.22.4");
  assert.ok(manifest.description.startsWith(`v${pkg.version} `), `manifest description must start with v${pkg.version} `);
  const overview = read("../OVERVIEW.md");
  const current = overview.split(/\r?\n/).find((line) => line.includes("@getpaseo/plugin") && line.includes("@getpaseo/client"));
  assert.ok(current, "OVERVIEW present-tense SDK narrative must exist");
  assert.ok(current!.includes("`0.22.4`"), "OVERVIEW must name 0.22.4 as the current SDK alignment");
  assert.ok(!current!.includes("`0.22.3`") && !current!.includes("对齐 `0.22.3`"), "OVERVIEW must not describe 0.22.3 as current");
  assert.ok(current!.includes(">=0.22.4"), "OVERVIEW must state the raised manifest floor >=0.22.4");
  // Single version-history source rule (check-docs G1-MASTER-02): because root CHANGELOG.md exists,
  // the unreleased notes belong at the TOP of CHANGELOG.md, never as an OVERVIEW heading.
  const changelog = read("../CHANGELOG.md");
  assert.match(changelog, /^# 更新日志\r?\n/u, "CHANGELOG must open with # 更新日志");
  const historyEnd = changelog.indexOf("## v0.8.3");
  assert.ok(historyEnd > 0, "released v0.8.3 section stays below the Unreleased / v0.8.4 history");
  const recentHistory = changelog.slice(0, historyEnd);
  assert.match(recentHistory, /0\.22\.4|AG-0[1-7]/, "Unreleased or released v0.8.4 section must actually describe the 207-C change");
  assert.ok(!/^#{2,3}\s+Unreleased\b/im.test(overview), "OVERVIEW must not retain an Unreleased heading when CHANGELOG.md is the history source");
});
