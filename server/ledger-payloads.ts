import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { renameAtomic } from "./runtime-paths.ts";

/**
 * R114-r2 F1: controlled, content-addressed external store for oversized pendingResume texts
 * recovered from historical v0.8.5 ledgers. Keeping the prose here lets state.json return under
 * its 8 MiB hard limit while the ledger entry keeps every semantic field (origin, agentId,
 * dispatchState, gateUndeliverable, lastError, timestamps, ids) in place.
 */
export const LEDGER_PAYLOAD_DIR = "ledger-payloads";
export const LEDGER_TEXT_REF_RE = /^[a-f0-9]{64}$/;
/** R136 AG-1: corrupt-ledger backups live next to state.json and are named with this prefix. */
export const CORRUPT_LEDGER_BACKUP_PREFIX = "state.json.corrupt-";
/**
 * R136-r2 REV-06: per-backup byte ceiling for protection scanning. Corrupt backups come from
 * ledgers under the 64 MiB legacy parse cap, so any normal multi-MB backup is scanned in full;
 * larger or anomalous files fail closed without ever being loaded into memory by readFile.
 */
export const CORRUPT_LEDGER_BACKUP_SCAN_MAX_BYTES = 64 * 1024 * 1024;

const ledgerTextPayloadSchema = z.object({
  version: z.literal(1),
  kind: z.literal("pending-resume-text"),
  sha256: z.string().regex(LEDGER_TEXT_REF_RE),
  text: z.string(),
});

export function ledgerPayloadDir(dataDir: string): string {
  return resolve(dataDir, LEDGER_PAYLOAD_DIR);
}

export function ledgerTextRef(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Idempotently persists `text` (tmp + atomic rename, 0600). The file name is the SHA-256 of
 * the exact UTF-8 text, so retries/restarts overwrite the same deterministic payload and
 * identical texts share one immutable file.
 */
export async function writeLedgerTextPayload(dataDir: string, text: string): Promise<string> {
  const ref = ledgerTextRef(text);
  const dir = ledgerPayloadDir(dataDir);
  const full = join(dir, `${ref}.json`);
  const tmp = `${full}.${randomBytes(4).toString("hex")}.tmp`;
  const body = JSON.stringify({ version: 1, kind: "pending-resume-text", sha256: ref, text } satisfies z.infer<typeof ledgerTextPayloadSchema>);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, body, { mode: 0o600, flush: true });
    await renameAtomic(tmp, full);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return ref;
}

/**
 * Fail-closed read used before redelivering a hydrated entry. Returns null for an invalid ref,
 * missing/corrupt file, schema mismatch, or hash mismatch — callers surface needs-user-check
 * instead of ever sending an empty or tampered replacement body.
 */
export async function readLedgerTextPayload(dataDir: string, ref: string): Promise<string | null> {
  if (!LEDGER_TEXT_REF_RE.test(ref)) return null;
  try {
    const parsed = ledgerTextPayloadSchema.parse(JSON.parse(await readFile(join(ledgerPayloadDir(dataDir), `${ref}.json`), "utf8")));
    if (parsed.sha256 !== ref || ledgerTextRef(parsed.text) !== ref) return null;
    return parsed.text;
  } catch {
    return null;
  }
}

/** R114-r3 Z1: crash-left tmp fragments older than this grace period are reclaimed. */
export const LEDGER_PAYLOAD_STALE_TMP_AGE_MS = 60 * 60_000;

export interface LedgerPayloadGcResult {
  removedPayloads: number;
  removedTmp: number;
}

export interface CorruptLedgerBackupTextRefs {
  /** Every legal textRef shape extracted from surviving `.corrupt-*` backups in `dataDir`. */
  refs: Set<string>;
  /**
   * False when the directory or any matching backup could not be read. Callers must then treat
   * the protection set as incomplete and skip payload deletion for this round instead of risking
   * data loss; GC is best-effort and a later commit retries.
   */
  complete: boolean;
}

export interface CollectCorruptLedgerBackupOptions {
  /** Per-file scan ceiling; defaults to CORRUPT_LEDGER_BACKUP_SCAN_MAX_BYTES. */
  maxBackupBytes?: number;
}

/**
 * R136 AG-1: tolerant extraction of legal `textRef` values from a possibly damaged corrupt-ledger
 * backup. It deliberately scans the raw JSON text instead of calling JSON.parse/zod: schema-invalid
 * backups, half-written/truncated JSON (as long as the complete 64-hex value is present), pretty
 * printed fragments and extra garbage are all handled without throwing. Only exact lowercase
 * 64-hex values in a `"textRef":"..."` field are protected; everything else is ignored.
 * R136-r2 REV-01: a complete 64-hex value written just before truncation (EOF or any non-hex
 * boundary, even when the closing quote was never persisted) is protected as well. The negative
 * lookahead for any following hex digit keeps longer 65+-hex runs from being partially accepted.
 */
export function extractLedgerTextRefsFromCorruptBackup(raw: string): Set<string> {
  const refs = new Set<string>();
  for (const match of raw.matchAll(/"textRef"\s*:\s*"([a-f0-9]{64})(?![0-9a-fA-F])/g)) refs.add(match[1]!);
  return refs;
}

/**
 * R136 AG-1: scans surviving `state.json.corrupt-*` backups next to the ledger for external
 * payload references. Never throws for missing/unreadable entries: instead `complete:false` tells
 * the caller to fail closed and keep every payload for this GC round. Backups are immutable once
 * renamed, so no lock is needed; a backup removed concurrently simply stops being protected on the
 * next commit.
 * R136-r2 REV-02/REV-06: any matching name that is a symlink or any other non-regular entry
 * (directory, junction, socket, ...) fails closed immediately and is never opened or followed.
 * Regular backups are lstat-checked before reading: a non-regular swapped entry, unreadable file
 * or one larger than the per-file byte ceiling also returns `complete:false` without readFile.
 */
export async function collectCorruptLedgerBackupTextRefs(
  dataDir: string,
  options?: CollectCorruptLedgerBackupOptions,
): Promise<CorruptLedgerBackupTextRefs> {
  const refs = new Set<string>();
  const dir = resolve(dataDir);
  const requestedLimit = options?.maxBackupBytes;
  const maxBackupBytes = typeof requestedLimit === "number" && Number.isFinite(requestedLimit) && requestedLimit >= 0
    ? Math.floor(requestedLimit)
    : CORRUPT_LEDGER_BACKUP_SCAN_MAX_BYTES;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { refs, complete: false };
  }
  for (const entry of entries) {
    if (!entry.name.startsWith(CORRUPT_LEDGER_BACKUP_PREFIX)) continue;
    // A matching name must be a regular file. Symlinks are never followed; directories/junctions
    // and unknown dirent types are anomalous protection state -> fail closed instead of skipping.
    if (entry.isSymbolicLink() || !entry.isFile()) return { refs, complete: false };
    const full = join(dir, entry.name);
    let info;
    try {
      info = await lstat(full);
    } catch {
      return { refs, complete: false };
    }
    if (info.isSymbolicLink() || !info.isFile()) return { refs, complete: false };
    if (info.size > maxBackupBytes) return { refs, complete: false };
    let raw: string;
    try {
      raw = await readFile(full, "utf8");
    } catch {
      // A backup we cannot inspect may reference any payload: fail closed (skip payload deletion).
      return { refs, complete: false };
    }
    for (const ref of extractLedgerTextRefsFromCorruptBackup(raw)) refs.add(ref);
  }
  return { refs, complete: true };
}

/**
 * R114-r3 Z1: best-effort garbage collection for the controlled external text store. Runs only
 * after a ledger candidate has been durably committed, using the new ledger's complete active
 * `textRef` set. A content-addressed payload is deleted only when NO remaining pendingResume
 * references it (shared references are kept until the last one disappears). Expired random
 * `.tmp` fragments from interrupted writes are removed after a grace period; fresh tmp files are
 * left alone. Foreign names/non-regular entries are ignored; every failure is swallowed so GC can
 * never fail or delay delivery/ledger correctness.
 * R136 AG-1: `StateStore.#writeAtomic` passes the union of active ledger refs and refs still
 * referenced by surviving `.corrupt-*` backups, so a corrupt-reset can never delete recoverable
 * prose; once the backup is removed those refs leave the set and later commits reclaim them.
 */
export async function collectGarbageLedgerPayloads(
  dataDir: string,
  activeRefs: Iterable<string>,
  options?: { now?: number; staleTmpAgeMs?: number },
): Promise<LedgerPayloadGcResult> {
  const result: LedgerPayloadGcResult = { removedPayloads: 0, removedTmp: 0 };
  const dir = ledgerPayloadDir(dataDir);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return result;
  }
  const active = new Set(activeRefs);
  const now = options?.now ?? Date.now();
  const staleTmpAgeMs = Math.max(0, options?.staleTmpAgeMs ?? LEDGER_PAYLOAD_STALE_TMP_AGE_MS);
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const full = join(dir, name);
    if (name.endsWith(".tmp")) {
      try {
        const info = await lstat(full);
        if (now - info.mtimeMs >= staleTmpAgeMs) {
          await unlink(full);
          result.removedTmp += 1;
        }
      } catch {
        // Already gone or transiently locked: harmless leftover, retry on a later commit.
      }
      continue;
    }
    const match = /^([a-f0-9]{64})\.json$/.exec(name);
    if (!match || active.has(match[1]!)) continue;
    try {
      await unlink(full);
      result.removedPayloads += 1;
    } catch {
      // Best-effort only: a failed delete must never break the ledger commit or delivery.
    }
  }
  return result;
}
