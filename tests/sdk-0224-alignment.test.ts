// R228（Wave 2B）+ R240：Paseo SDK 精确版本对齐与现时态文档回归（R240 升至 0.23.1）。
// 由派单 207-C / AG-01 / X-01 的 0.22.4 对齐回归升级而来；纯静态事实断言（不启动宿主、不联网）：
// 锁文件/清单/现时态文档必须与真实已安装宿主 0.23.1 同代，且本分支只收敛功能、不发版。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import test from "node:test";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const readJson = (rel: string) => JSON.parse(read(rel).replace(/^\uFEFF/, ""));

const SDK_PACKAGES = ["client", "plugin", "protocol", "relay"] as const;

test("R240/AG-01: package pins and lock align exactly 0.23.1 and production dependencies stay free of test-only packages", () => {
  const pkg = readJson("../package.json");
  const lock = readJson("../package-lock.json");
  assert.match(pkg.version, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/, "package.json version must be a stable semver");
  assert.equal(lock.version, pkg.version, "lock.version must mirror package.json version");
  assert.equal(lock.packages[""].version, pkg.version, "lock root package version must mirror package.json version");
  assert.equal(pkg.dependencies["@getpaseo/client"], "0.23.1");
  assert.equal(pkg.devDependencies["@getpaseo/plugin"], "0.23.1");
  // The root lock entries mirror the manifest (dependencies/devDependencies), no range drift.
  assert.equal(lock.packages[""].dependencies["@getpaseo/client"], "0.23.1");
  assert.equal(lock.packages[""].devDependencies["@getpaseo/plugin"], "0.23.1");
  for (const name of SDK_PACKAGES) {
    const entry = lock.packages[`node_modules/@getpaseo/${name}`];
    assert.ok(entry, `lock must carry node_modules/@getpaseo/${name}`);
    assert.equal(entry.version, "0.23.1", `lock ${name}`);
    assert.match(entry.resolved, new RegExp(`/@getpaseo/${name}/-/${name}-0\\.23\\.1\\.tgz$`), `resolved ${name}`);
    assert.match(entry.integrity, /^sha512-/, `integrity ${name}`);
  }
  // Dependency closure of the 0.23.1 SDK: protocol must be exact and never drift to an older range.
  assert.equal(lock.packages["node_modules/@getpaseo/client"].dependencies["@getpaseo/protocol"], "0.23.1");
  assert.equal(lock.packages["node_modules/@getpaseo/client"].dependencies["@getpaseo/relay"], "0.23.1");
  assert.equal(lock.packages["node_modules/@getpaseo/plugin"].peerDependencies["@getpaseo/client"], "0.23.1");
  assert.equal(lock.packages["node_modules/@getpaseo/plugin"].peerDependencies["@getpaseo/protocol"], "0.23.1");
  const requireFromTest = createRequire(import.meta.url);
  const installed = (name: string): string => {
    const specifier = `@getpaseo/${name}`;
    const readManifest = (path: string): Record<string, unknown> | undefined => {
      try {
        const manifest = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
        return manifest?.name === specifier ? manifest : undefined;
      } catch {
        return undefined;
      }
    };
    try {
      const manifestPath = requireFromTest.resolve(`${specifier}/package.json`);
      const manifest = readManifest(manifestPath);
      if (manifest) return String(manifest.version);
    } catch {
      // Package exports may hide package.json; resolve the installed entry instead.
    }
    try {
      let dir = dirname(requireFromTest.resolve(specifier));
      for (;;) {
        const manifest = readManifest(join(dir, "package.json"));
        if (manifest) return String(manifest.version);
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {
      // Some packages (e.g. wildcard-only exports) expose no root entry; use Node's search paths.
    }
    for (const searchPath of requireFromTest.resolve.paths(specifier) ?? []) {
      const manifest = readManifest(join(searchPath, specifier, "package.json"));
      if (manifest) return String(manifest.version);
    }
    throw new Error(`Cannot resolve installed ${specifier}/package.json`);
  };
  for (const name of SDK_PACKAGES) assert.equal(installed(name), "0.23.1", `installed @getpaseo/${name} must be exactly 0.23.1`);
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

test("R240/AG-01: manifest requires Paseo >=0.23.0 and present-tense docs describe 0.23.1 with a top-level ## Unreleased changelog section", () => {
  const pkg = readJson("../package.json");
  const manifest = readJson("../paseo-plugin.json");
  assert.equal(manifest.requirements.paseo, ">=0.23.0");
  assert.ok(manifest.description.startsWith(`v${pkg.version} `), `manifest description must start with v${pkg.version} `);
  const overview = read("../OVERVIEW.md");
  const current = overview.split(/\r?\n/).find((line) => line.includes("@getpaseo/plugin") && line.includes("@getpaseo/client"));
  assert.ok(current, "OVERVIEW present-tense SDK narrative must exist");
  assert.ok(current!.includes("`0.23.1`"), "OVERVIEW must name 0.23.1 as the current SDK alignment");
  assert.ok(!current!.includes("对齐 `0.22.4`") && !current!.includes(">=0.22.4"), "OVERVIEW must not describe 0.22.4 as current");
  assert.ok(current!.includes(">=0.23.0"), "OVERVIEW must state the raised manifest floor >=0.23.0");
  // Single version-history source rule (check-docs G1-MASTER-02): because root CHANGELOG.md exists,
  // the unreleased notes belong at the TOP of CHANGELOG.md as the strict `## Unreleased` heading,
  // never as an OVERVIEW heading.
  const changelog = read("../CHANGELOG.md");
  const changelogLines = changelog.split(/\r?\n/);
  assert.equal(changelogLines[0], "# 更新日志", "CHANGELOG must open with # 更新日志");
  const firstSection = changelogLines.find((line, index) => index > 0 && line.trim() !== "");
  assert.ok(firstSection === "## Unreleased" || firstSection!.startsWith(`## v${pkg.version}`), "CHANGELOG top section heading must be strictly `## Unreleased` or the released `## v<package.json.version>…` heading");
  const unreleasedBody = changelog.slice(0, changelog.indexOf("### v0.9.2"));
  assert.match(unreleasedBody, /R228/, "top ## Unreleased section must record R228");
  assert.match(unreleasedBody, /0\.23\.0/, "top ## Unreleased section must record the 0.23.0 convergence");
  assert.match(unreleasedBody, /R240/, "top ## Unreleased section must record R240");
  assert.match(unreleasedBody, /0\.23\.1/, "top ## Unreleased section must record the 0.23.1 SDK upgrade");
  const historyEnd = changelog.indexOf("## v0.8.3");
  assert.ok(historyEnd > 0, "released v0.8.3 section stays below the Unreleased / v0.8.4 history");
  assert.ok(!/^#{2,3}\s+Unreleased\b/im.test(overview), "OVERVIEW must not retain an Unreleased heading when CHANGELOG.md is the history source");
});
