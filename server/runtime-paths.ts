import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type RuntimeResolveOptions =
  | string
  | { paseoHome?: string; importMetaUrl?: string | null };

/**
 * Resolves a file inside `runtime/` whether the plugin server is run directly from source
 * or bundled by Paseo to CommonJS where `import.meta.url` is `undefined`.
 */
export async function resolveRuntimeFile(fileName: string, options?: RuntimeResolveOptions): Promise<string> {
  const paseoHome = typeof options === "string"
    ? options
    : (options?.paseoHome ?? (process.env.PASEO_HOME || join(homedir(), ".paseo")));

  const rawUrl = typeof options === "object" && options !== null && "importMetaUrl" in options
    ? options.importMetaUrl
    : (typeof import.meta === "object" && import.meta !== null && typeof import.meta.url === "string"
      ? import.meta.url
      : null);

  const candidates: string[] = [];
  if (typeof rawUrl === "string" && rawUrl.startsWith("file:")) {
    try {
      const here = dirname(fileURLToPath(rawUrl));
      candidates.push(resolve(here, "..", "runtime", fileName), resolve(here, "runtime", fileName));
    } catch {
      // Ignore unparseable URL and fall through to Paseo config/home lookup.
    }
  }

  try {
    const raw = await readFile(join(paseoHome, "config.json"), "utf8");
    const cfg = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const configured = cfg.plugins?.["antigravity-accounts"]?.path;
    if (typeof configured === "string" && isAbsolute(configured)) {
      candidates.push(join(configured, "runtime", fileName));
    }
  } catch {
    // Ignore missing or unreadable config.json when falling back to standard plugin path.
  }

  candidates.push(join(paseoHome, "plugins", "antigravity-accounts", "runtime", fileName));

  for (const candidate of [...new Set(candidates)]) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }

  throw new Error(`找不到运行时组件 runtime/${fileName}。`);
}

function sha256Hex(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Stages `runtime/agy-bridge.mjs` into `<dataDir>/runtime/agy-bridge.mjs` so that plugin updates
 * (which rotate UUID checkout directories for Git plugins) never break configured provider commands.
 */
export async function ensureStableBridgeFile(
  dataDir: string,
  options?: RuntimeResolveOptions,
): Promise<string> {
  const sourcePath = await resolveRuntimeFile("agy-bridge.mjs", options);
  const sourceBytes = await readFile(sourcePath);
  const destPath = join(dataDir, "runtime", "agy-bridge.mjs");
  const destDir = dirname(destPath);
  await mkdir(destDir, { recursive: true });

  const existingBytes = await readFile(destPath).catch(() => null);
  if (!existingBytes || sha256Hex(existingBytes) !== sha256Hex(sourceBytes)) {
    const tmpPath = `${destPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, sourceBytes);
      await rename(tmpPath, destPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }
  return await realpath(destPath).catch(() => resolve(destPath));
}
