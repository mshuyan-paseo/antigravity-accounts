import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sanitizeLogText } from "./error-log.ts";
import { renameAtomic } from "./runtime-paths.ts";

/**
 * R260: ACP bridge unexpected-exit diagnostic contract, server-side re-validation/redaction,
 * and bounded atomic JSONL persistence (`<dataDir>/bridge-exit-diagnostics.jsonl`).
 */

export const BRIDGE_EXIT_DIAGNOSTICS_FILE = "bridge-exit-diagnostics.jsonl";
export const BRIDGE_EXIT_DIAGNOSTICS_MAX_ENTRIES = 20;
export const BRIDGE_EXIT_LOG_TAIL_MAX_LINES = 20;
export const BRIDGE_EXIT_LOG_LINE_MAX_CHARS = 240;
export const BRIDGE_EXIT_LOG_TOTAL_MAX_CHARS = 3200;
export const BRIDGE_EXIT_SPAWN_ERROR_MAX_CHARS = 180;

const MAX_CHILD_GEN = 10_000;
const MAX_UPTIME_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_COUNTER = 100_000;
const MIN_EXIT_CODE = -2_147_483_648;
const MAX_EXIT_CODE = 4_294_967_295;
const AGENT_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const EXIT_SIGNAL_RE = /^SIG[A-Z0-9_]{1,24}$/;

export type BridgeTerminationSignal = "SIGINT" | "SIGTERM";

export interface BridgeExitDiagnosticEvent {
  agentId: string | null;
  bridgePid: number;
  childPid: number | null;
  childGen: number;
  uptimeMs: number;
  exitCode: number | null;
  childExitCode: number | null;
  childExitSignal: string | null;
  childSpawnError: string | null;
  signalReceived: boolean;
  receivedSignal: BridgeTerminationSignal | null;
  closing: boolean;
  parentEnded: boolean;
  wasBusy: boolean;
  pendingParentRequests: number;
  pendingChildRequests: number;
  activeTools: number;
  activeTerminals: number;
  sessionCount: number;
  logTailLines: string[];
  logTailTruncated: boolean;
  at: number;
}

function validAgentId(value: unknown): string | null {
  return typeof value === "string" && AGENT_ID_RE.test(value) ? value : null;
}

function validPid(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function clampNonNegativeInt(value: unknown, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const n = Math.trunc(value);
  if (n <= 0) return 0;
  return Math.min(max, n);
}

function validExitCode(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  if (value < MIN_EXIT_CODE || value > MAX_EXIT_CODE) return null;
  return value;
}

function validChildSignal(value: unknown): string | null {
  return typeof value === "string" && EXIT_SIGNAL_RE.test(value) ? value : null;
}

function validReceivedSignal(value: unknown): BridgeTerminationSignal | null {
  return value === "SIGINT" || value === "SIGTERM" ? value : null;
}

/**
 * Second-pass server-side funnel through `server/error-log.ts`'s `sanitizeLogText` (which
 * applies shared home-path, email, credential, and declarative IPv4 redaction while keeping
 * `127.0.0.1`). Collapses whitespace and applies a fixed-point pass to prevent multiline
 * breaks or post-fold mentions.
 */
function sanitizeDiagnosticLine(text: string, maxLength: number): string {
  const cleaned = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ");
  const folded = sanitizeLogText(cleaned, { maxLength, truncationMarker: "…" })
    .replace(/\s+/g, " ")
    .trim();
  return sanitizeLogText(folded, { maxLength, truncationMarker: "…" })
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strict server-side schema validation, numeric/enum bounding, and second-pass redaction for
 * bridge exit diagnostics received over the local control socket or loaded from disk.
 */
export function sanitizeBridgeExitDiagnostic(
  raw: unknown,
  fallbackAgentId: string | null = null,
): BridgeExitDiagnosticEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;

  const agentId = validAgentId(v.agentId) ?? validAgentId(fallbackAgentId);
  const bridgePid = validPid(v.bridgePid) ?? 0;
  const childPid = validPid(v.childPid);
  const childGen = clampNonNegativeInt(v.childGen, MAX_CHILD_GEN);
  const uptimeMs = clampNonNegativeInt(v.uptimeMs, MAX_UPTIME_MS);
  const exitCode = validExitCode(v.exitCode);
  const childExitCode = validExitCode(v.childExitCode);
  const childExitSignal = validChildSignal(v.childExitSignal);
  const rawSpawnError = typeof v.childSpawnError === "string" ? v.childSpawnError.trim() : "";
  const childSpawnError = rawSpawnError.length > 0
    ? sanitizeDiagnosticLine(rawSpawnError, BRIDGE_EXIT_SPAWN_ERROR_MAX_CHARS) || null
    : null;
  const signalReceived = v.signalReceived === true;
  const receivedSignal = validReceivedSignal(v.receivedSignal);
  const closing = v.closing === true;
  const parentEnded = v.parentEnded === true;
  const wasBusy = v.wasBusy === true;
  const pendingParentRequests = clampNonNegativeInt(v.pendingParentRequests, MAX_COUNTER);
  const pendingChildRequests = clampNonNegativeInt(v.pendingChildRequests, MAX_COUNTER);
  const activeTools = clampNonNegativeInt(v.activeTools, MAX_COUNTER);
  const activeTerminals = clampNonNegativeInt(v.activeTerminals, MAX_COUNTER);
  const sessionCount = clampNonNegativeInt(v.sessionCount, MAX_COUNTER);

  let logTailTruncated = v.logTailTruncated === true;
  const rawLines = Array.isArray(v.logTailLines)
    ? v.logTailLines.filter((item): item is string => typeof item === "string")
    : [];
  let selectedLines = rawLines;
  if (selectedLines.length > BRIDGE_EXIT_LOG_TAIL_MAX_LINES) {
    logTailTruncated = true;
    selectedLines = selectedLines.slice(-BRIDGE_EXIT_LOG_TAIL_MAX_LINES);
  }
  const sanitizedLines: string[] = [];
  for (const line of selectedLines) {
    const clean = sanitizeDiagnosticLine(line, BRIDGE_EXIT_LOG_LINE_MAX_CHARS);
    if (clean) sanitizedLines.push(clean);
  }
  const keptLines: string[] = [];
  let totalChars = 0;
  for (let i = sanitizedLines.length - 1; i >= 0; i -= 1) {
    const line = sanitizedLines[i]!;
    if (totalChars + line.length > BRIDGE_EXIT_LOG_TOTAL_MAX_CHARS) {
      logTailTruncated = true;
      break;
    }
    keptLines.push(line);
    totalChars += line.length;
  }
  keptLines.reverse();

  const at = typeof v.at === "number" && Number.isFinite(v.at) && v.at > 0
    ? Math.trunc(v.at)
    : Date.now();

  return {
    agentId,
    bridgePid,
    childPid,
    childGen,
    uptimeMs,
    exitCode,
    childExitCode,
    childExitSignal,
    childSpawnError,
    signalReceived,
    receivedSignal,
    closing,
    parentEnded,
    wasBusy,
    pendingParentRequests,
    pendingChildRequests,
    activeTools,
    activeTerminals,
    sessionCount,
    logTailLines: keptLines,
    logTailTruncated,
    at,
  };
}

/**
 * Serialized, atomic JSONL ring store keeping the latest 20 sanitized bridge exit diagnostics
 * under `<dataDir>/bridge-exit-diagnostics.jsonl`.
 */
export class BridgeExitDiagnosticStore {
  readonly filePath: string;
  readonly #maxEntries: number;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string, options: { maxEntries?: number } = {}) {
    this.filePath = join(dataDir, BRIDGE_EXIT_DIAGNOSTICS_FILE);
    this.#maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? BRIDGE_EXIT_DIAGNOSTICS_MAX_ENTRIES));
  }

  record(event: BridgeExitDiagnosticEvent): Promise<void> {
    const task = this.#writeChain.catch(() => undefined).then(async () => {
      const sanitized = sanitizeBridgeExitDiagnostic(event, event.agentId);
      if (!sanitized) return;
      const existing = await this.#readAll();
      const retained = [...existing, sanitized].slice(-this.#maxEntries);
      const body = retained.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      await this.#writeAtomic(body);
    });
    this.#writeChain = task.catch(() => undefined);
    return task;
  }

  async readRecent(limit = this.#maxEntries): Promise<BridgeExitDiagnosticEvent[]> {
    const capped = Math.trunc(limit);
    if (!Number.isFinite(capped) || capped <= 0) return [];
    const entries = await this.#readAll();
    const take = Math.min(capped, this.#maxEntries);
    return entries.slice(-take);
  }

  async #readAll(): Promise<BridgeExitDiagnosticEvent[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw error;
    }
    const entries: BridgeExitDiagnosticEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const sanitized = sanitizeBridgeExitDiagnostic(parsed);
        if (sanitized) entries.push(sanitized);
      } catch {
        // Skip malformed lines defensively so one torn/legacy line never blocks recovery.
      }
    }
    return entries.slice(-this.#maxEntries);
  }

  async #writeAtomic(body: string): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, body, { encoding: "utf8", mode: 0o600, flag: "wx", flush: true });
      await renameAtomic(tmp, this.filePath);
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }
}
