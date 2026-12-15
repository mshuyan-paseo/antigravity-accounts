import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/**
 * v0.7.3 defect B: durable spool of gate-rejected prompts/steers, written synchronously by
 * `runtime/agy-bridge.mjs` at the rejection site (BEFORE the JSON-RPC error reply). The control
 * socket cannot carry this registration reliably — after closeAll the bridge ends it while the
 * ACP stdio keeps rejecting for up to 120s — so the file is the authority. The server ingests
 * records into the unified `pendingResumes` ledger (origin "gate-blocked") and deletes files
 * only after the state update succeeds; sentKeys/turn dedup makes re-ingestion idempotent, so
 * a crash at any point neither loses nor duplicates a message.
 */
export const blockedPromptSpoolRecordSchema = z.object({
  version: z.literal(1),
  blockedId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(256).nullable().optional(),
  method: z.enum(["session/prompt", "session/steer"]),
  at: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
  text: z.string().max(16 * 1024 * 1024),
  prompt: z.unknown().optional(),
});
export type BlockedPromptSpoolRecord = z.infer<typeof blockedPromptSpoolRecordSchema>;

export interface BlockedPromptSpoolEntry {
  /** File name inside the spool directory (identity for the ack step). */
  file: string;
  record: BlockedPromptSpoolRecord;
}

/** Stable synthetic turn identity of one rejected message inside pendingResumes/sentKeys. */
export function gateBlockedTurnId(blockedId: string): string {
  return `gate:${blockedId}`;
}

export function blockedPromptSpoolDir(dataDir: string): string {
  return join(dataDir, "blocked-prompts");
}

const STALE_TMP_AGE_MS = 60 * 60_000;

/**
 * Reads every valid spool record in rejection order (at, per-bridge seq, blockedId). Corrupt or
 * partial files are skipped, never thrown; orphaned `.tmp` files from a crashed bridge write
 * are cleaned once they are older than an hour.
 */
export async function readBlockedPromptSpool(dataDir: string): Promise<readonly BlockedPromptSpoolEntry[]> {
  const dir = blockedPromptSpoolDir(dataDir);
  const names = await readdir(dir).catch(() => [] as string[]);
  const entries: BlockedPromptSpoolEntry[] = [];
  const now = Date.now();
  for (const name of names) {
    const full = join(dir, name);
    if (name.endsWith(".tmp")) {
      const info = await stat(full).catch(() => null);
      if (info && now - info.mtimeMs > STALE_TMP_AGE_MS) await unlink(full).catch(() => undefined);
      continue;
    }
    if (!name.endsWith(".json")) continue;
    try {
      const record = blockedPromptSpoolRecordSchema.parse(JSON.parse(await readFile(full, "utf8")));
      entries.push({ file: name, record });
    } catch {
      // Unparseable record: leave the file for manual inspection; ingestion must not crash.
    }
  }
  entries.sort((a, b) =>
    a.record.at - b.record.at ||
    a.record.seq - b.record.seq ||
    a.record.blockedId.localeCompare(b.record.blockedId));
  return entries;
}

/** Deletes spool files whose records are durably registered (or deduped) in state.json. */
export async function ackBlockedPromptSpool(dataDir: string, files: readonly string[]): Promise<void> {
  const dir = blockedPromptSpoolDir(dataDir);
  for (const file of files) {
    if (!file.endsWith(".json") || file.includes("/") || file.includes("\\") || file.includes("..")) continue;
    await unlink(join(dir, file)).catch(() => undefined);
  }
}