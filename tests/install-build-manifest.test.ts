// 派单 154-C（v0.8.2 公司-笔记本安装失败根因回归）：用户机安装/升级只允许安装生产依赖，
// 不得在安装期执行仓库内脚本或运行时生成步骤。运行时生成物已入库，由 runtime-assets 的 --check 守住。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

interface PluginManifest {
  build?: unknown;
}

test("154-C/INSTALL-1 清单 build 只含依赖安装步骤，安装期不得执行仓库内脚本或运行时生成", async () => {
  const manifest = JSON.parse(
    await readFile(fileURLToPath(new URL("../paseo-plugin.json", import.meta.url)), "utf8"),
  ) as PluginManifest;
  assert.ok(Array.isArray(manifest.build) && manifest.build.length > 0, "paseo-plugin.json build 必须是非空步骤数组");
  // 唯一允许的安装步骤：仅安装锁定的生产依赖。开发期生成用 npm run generate:runtime；入库产物由 --check 比对。
  assert.deepEqual(
    manifest.build,
    [["npm", "ci", "--omit=dev"]],
    "安装期 build 只允许 [\"npm\",\"ci\",\"--omit=dev\"]；不得执行 node scripts/embed-runtime.mjs 等仓库脚本或生成步骤（生成物已入库）",
  );
  for (const step of manifest.build as unknown[]) {
    assert.ok(Array.isArray(step) && step.every((arg) => typeof arg === "string"), "build 步骤必须是字符串 argv 数组");
    const [executable, subcommand, ...rest] = step as string[];
    assert.equal(executable, "npm", "安装步骤只允许包管理器 npm");
    assert.equal(subcommand, "ci", "安装步骤只允许可复现的 npm ci");
    assert.ok(!rest.some((arg) => /scripts[\\/]|embed-runtime|generate:runtime/i.test(arg)), "不得在安装期执行仓库内脚本或运行时生成");
  }
});
