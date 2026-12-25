import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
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
