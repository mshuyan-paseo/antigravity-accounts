import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AGY_BRIDGE, PRIVATE_TEXT_REDACTION } from "./runtime-assets.generated.ts";

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Windows Defender / NTFS transient file locks surface on rename as EPERM/EACCES/EBUSY. */
const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Bounded backoff: 1 initial attempt + 5 retries = 6 attempts, 775ms total wait cap. */
const RENAME_RETRY_BACKOFF_MS = [25, 50, 100, 200, 400];

/**
 * Atomic rename with bounded retry ONLY for win32 transient lock codes (dispatch 104-Rel-B).
 * Non-win32 platforms keep the historical single-call behavior (zero extra overhead);
 * non-lock errors (ENOENT/ENOTDIR/EXDEV/ENOSPC...) throw immediately so callers'
 * isMissingPath directory-rebuild logic stays intact; after the retry cap the last
 * original error object is rethrown unchanged (original code and message preserved).
 */
export async function renameAtomic(
  from: string,
  to: string,
  options?: {
    platform?: NodeJS.Platform;
    renameFn?: (from: string, to: string) => Promise<void>;
    sleepFn?: (ms: number) => Promise<void>;
  },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const renameFn = options?.renameFn ?? rename;
  const sleepFn = options?.sleepFn ?? delay;
  if (platform !== "win32") {
    await renameFn(from, to);
    return;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFn(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      const backoff = RENAME_RETRY_BACKOFF_MS[attempt];
      if (backoff === undefined || !TRANSIENT_RENAME_CODES.has(code ?? "")) throw error;
      await sleepFn(backoff);
    }
  }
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
      await renameAtomic(temp, file);
      return file;
    } catch (error) {
      if (attempt !== 0 || !isMissingPath(error)) throw error;
    } finally {
      if (temp) await rm(temp, { force: true }).catch(() => undefined);
    }
  }
}

/**
 * Provider commands retain this stable data-directory path across checkout rotations.
 * 派单 144-A AG04：agy-bridge.mjs 的脱敏唯一权威是共享生成的 private-text-redaction.mjs，
 * 两者必须同目录原子 staging；返回给宿主的仍是 agy-bridge.mjs 稳定路径。
 */
export async function ensureStableBridgeFile(dataDir: string): Promise<string> {
  await stageRuntimeFile(resolve(dataDir, "runtime", "private-text-redaction.mjs"), PRIVATE_TEXT_REDACTION);
  return stageRuntimeFile(resolve(dataDir, "runtime", "agy-bridge.mjs"), AGY_BRIDGE);
}
