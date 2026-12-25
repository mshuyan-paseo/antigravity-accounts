import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { renameAtomic } from "./runtime-paths.ts";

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
 * R2-G3-01: durable spool of quota-stop registrations whose ledger write failed. SAME mechanism
 * as the gate-blocked spool (same directory, same ordered scan, same ack-after-durable-register,
 * same stale-tmp cleanup) — only the record shape and a `qstop-` file prefix differ, so the two
 * readers never consume each other's files. Written by the engine when `state.update` rejects
 * (corrupt ledger / ENOSPC / Windows rename EPERM); replayed by `ingestQuotaStopSpool` once the
 * ledger recovers. sentKeys/turn dedup in the shared registration mutator makes replay idempotent,
 * so a crash at any point neither loses nor duplicates a registration.
 */
export const quotaStopSpoolRecordSchema = z.object({
  version: z.literal(1),
  kind: z.literal("quota-stop"),
  agentId: z.string().min(1).max(256),
  turnId: z.string().min(1).max(256),
  origin: z.enum(["quota-error", "quota-notice"]),
  nativeIds: z.array(z.string().min(1).max(256)).max(64),
  failedEmail: z.string().email().optional(),
  modelId: z.string().min(1).max(256).optional(),
  timelineSeqEnd: z.number().int().nonnegative(),
  lastUserMessageAt: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  at: z.number().int().nonnegative(),
  seq: z.number().int().nonnegative(),
});
export type QuotaStopSpoolRecord = z.infer<typeof quotaStopSpoolRecordSchema>;

export interface QuotaStopSpoolEntry {
  /** File name inside the spool directory (identity for the ack step). */
  file: string;
  record: QuotaStopSpoolRecord;
}

/** File prefix separating quota-stop records from gate-blocked records in the shared directory. */
export const QUOTA_STOP_FILE_PREFIX = "qstop-";

let quotaStopSeq = 0;
/** Per-process ordering counter within the same millisecond (mirrors the bridge's blockedSeq). */
export function nextQuotaStopSeq(): number {
  quotaStopSeq += 1;
  return quotaStopSeq;
}

/**
 * Writes one quota-stop record atomically (tmp + rename, 0o600), mirroring the bridge's
 * persistBlockedPrompt shape. The final name is deterministic per (agentId, turnId, at, seq);
 * a repeated write of the same record simply overwrites itself, never duplicates.
 */
export async function writeQuotaStopSpool(dataDir: string, record: QuotaStopSpoolRecord): Promise<void> {
  const dir = blockedPromptSpoolDir(dataDir);
  const identity = createHash("sha256").update(record.agentId).update("\0").update(record.turnId).digest("hex").slice(0, 16);
  const file = `${QUOTA_STOP_FILE_PREFIX}${String(record.at).padStart(13, "0")}-${String(record.seq).padStart(6, "0")}-${identity}.json`;
  const full = join(dir, file);
  const tmp = `${full}.tmp`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
    await renameAtomic(tmp, full);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/**
 * R114 F1: writes one gate-blocked record back into the same controlled durable spool.
 * Used only when recovering a legacy state ledger that was persisted above the hard byte
 * limit by older writers: the overflow tail is spilled here BEFORE state.json is rewritten
 * smaller, using a deterministic per-(agentId,turnId) name so a crash at any point is idempotent.
 */
export async function writeBlockedPromptSpoolRecord(dataDir: string, input: BlockedPromptSpoolRecord): Promise<void> {
  const record = blockedPromptSpoolRecordSchema.parse(input);
  const dir = blockedPromptSpoolDir(dataDir);
  const identity = createHash("sha256").update(record.agentId).update("\0").update(gateBlockedTurnId(record.blockedId)).digest("hex").slice(0, 16);
  const file = `${String(record.at).padStart(13, "0")}-${String(record.seq).padStart(6, "0")}-recovered-${identity}.json`;
  const full = join(dir, file);
  const tmp = `${full}.${randomBytes(4).toString("hex")}.tmp`;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify(record), { mode: 0o600, flush: true });
    await renameAtomic(tmp, full);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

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
    // Quota-stop records share this directory but belong to the other reader (R2-G3-01).
    if (name.startsWith(QUOTA_STOP_FILE_PREFIX)) continue;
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

/**
 * Reads every valid quota-stop spool record in registration order (at, seq, agentId, turnId).
 * Same scan/cleanup semantics as readBlockedPromptSpool; only `qstop-` files are considered.
 */
export async function readQuotaStopSpool(dataDir: string): Promise<readonly QuotaStopSpoolEntry[]> {
  const dir = blockedPromptSpoolDir(dataDir);
  const names = await readdir(dir).catch(() => [] as string[]);
  const entries: QuotaStopSpoolEntry[] = [];
  const now = Date.now();
  for (const name of names) {
    const full = join(dir, name);
    if (name.endsWith(".tmp")) {
      const info = await stat(full).catch(() => null);
      if (info && now - info.mtimeMs > STALE_TMP_AGE_MS) await unlink(full).catch(() => undefined);
      continue;
    }
    if (!name.endsWith(".json") || !name.startsWith(QUOTA_STOP_FILE_PREFIX)) continue;
    try {
      const record = quotaStopSpoolRecordSchema.parse(JSON.parse(await readFile(full, "utf8")));
      entries.push({ file: name, record });
    } catch {
      // Unparseable record: leave the file for manual inspection; ingestion must not crash.
    }
  }
  entries.sort((a, b) =>
    a.record.at - b.record.at ||
    a.record.seq - b.record.seq ||
    a.record.agentId.localeCompare(b.record.agentId) ||
    a.record.turnId.localeCompare(b.record.turnId));
  return entries;
}

/** Shared ack guard: only plain .json file names inside the spool directory are ever deleted. */
async function ackSpoolFiles(dir: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    if (!file.endsWith(".json") || file.includes("/") || file.includes("\\") || file.includes("..")) continue;
    await unlink(join(dir, file)).catch(() => undefined);
  }
}

/** Deletes spool files whose records are durably registered (or deduped) in state.json. */
export async function ackBlockedPromptSpool(dataDir: string, files: readonly string[]): Promise<void> {
  await ackSpoolFiles(blockedPromptSpoolDir(dataDir), files);
}

/** Deletes quota-stop spool files whose registrations are durably registered (or deduped). */
export async function ackQuotaStopSpool(dataDir: string, files: readonly string[]): Promise<void> {
  await ackSpoolFiles(blockedPromptSpoolDir(dataDir), files);
}
