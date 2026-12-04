import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { AGY_BRIDGE } from "./runtime-assets.generated.ts";

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Stage atomically; recover once if the data directory disappears during staging. */
export async function stageRuntimeFile(target: string, content: string): Promise<string> {
  const expectedHash = sha256Hex(content);
  const file = resolve(target);
  for (let attempt = 0; ; attempt++) {
    let temp: string | undefined;
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const existing = await readFile(file).catch((error) => {
        if (isMissingPath(error)) return null;
        throw error;
      });
      if (existing && sha256Hex(existing) === expectedHash) return file;
      temp = file + "." + randomUUID() + ".tmp";
      await writeFile(temp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temp, file);
      return file;
    } catch (error) {
      if (attempt !== 0 || !isMissingPath(error)) throw error;
    } finally {
      if (temp) await rm(temp, { force: true }).catch(() => undefined);
    }
  }
}

/** Provider commands retain this stable data-directory path across checkout rotations. */
export function ensureStableBridgeFile(dataDir: string): Promise<string> {
  return stageRuntimeFile(resolve(dataDir, "runtime", "agy-bridge.mjs"), AGY_BRIDGE);
}
