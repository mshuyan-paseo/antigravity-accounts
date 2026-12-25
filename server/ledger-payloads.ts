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

/**
 * R114-r3 Z1: best-effort garbage collection for the controlled external text store. Runs only
 * after a ledger candidate has been durably committed, using the new ledger's complete active
 * `textRef` set. A content-addressed payload is deleted only when NO remaining pendingResume
 * references it (shared references are kept until the last one disappears). Expired random
 * `.tmp` fragments from interrupted writes are removed after a grace period; fresh tmp files are
 * left alone. Foreign names/non-regular entries are ignored; every failure is swallowed so GC can
 * never fail or delay delivery/ledger correctness.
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
