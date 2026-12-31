import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { WebSocket as NodeWebSocket } from "ws";
import { createWebSocketTransportFactory } from "@getpaseo/client/internal/daemon-client-websocket-transport";
// v0.7.2: the public lean node entry parses protocol envelopes without evaluating the
// 11.5 MB AOT validator, the full Zod message schemas or the relay E2EE code upfront.
// Everything this plugin calls lives on DaemonClientCore, so behavior is unchanged.
// v0.7.9 (#13415): createHostTransportFactory is the public per-attempt dialer (TCP loopback,
// Unix socket and Windows named pipe); DaemonTransport types the deferred attempt wrapper.
import { createLeanHostClient, createHostTransportFactory, type DaemonTransport } from "@getpaseo/client/node/lean";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { ensureStableBridgeFile } from "./runtime-paths.ts";
import {
  createSanitizedSdkLogger,
  DaemonNotReadyError,
  normalizeLocalIpcEndpoint,
  normalizeLoopbackListen,
  resolveLocalDaemonCandidates,
  resolvePaseoHome as sharedResolvePaseoHome,
  strictOwnerValidator,
  type LocalIpcEndpoint,
  type SanitizedSdkLogger,
} from "./local-daemon-connection.ts";

// Address resolution, IPC validation and PASEO_HOME expansion live in the shared
// local-daemon-connection module (sync-gates template, byte-identical across the
// five connector plugins). This file keeps the antigravity dialer (PaseoLocalClient).
export { normalizeLocalIpcEndpoint };
export type { LocalIpcEndpoint };

export type HostApi = PluginHandlerContext["paseo"];
/** Semantic alias: the long-lived `server.paseo` service handle (Paseo 0.23.0+) shares this PaseoApi surface. */
export type PaseoApi = HostApi;
export type DaemonHostClient = ReturnType<typeof createLeanHostClient>;

/**
 * R228/S-B1: Paseo 0.23.0 is the only supported host. Background work requires the real,
 * long-lived `server.paseo` service handle; a missing or structurally incomplete handle fails
 * closed and is never replaced by this client's own persistent loopback connection.
 */
export const SERVICE_PASEO_REQUIRED_MESSAGE =
  "Paseo 0.23.0+ 宿主必须提供真实的 server.paseo 服务句柄（缺少 agents.list/agents.ref/config.get/config.patch）。";

/**
 * R234/F-AG1: immutable keyset order for every `agents.list` page. Paseo 0.23.1 defaults to
 * `updated_at DESC, id ASC`; a running AG session updated between pages would move ahead of
 * the cursor and vanish from later pages, so an idle/required-group decision could miss it.
 * Pinning `created_at ASC` keeps each session's cursor position stable for the whole scan.
 */
export const AGENT_LIST_IMMUTABLE_SORT = [{ key: "created_at", direction: "asc" }] as const;

/** R234/F-AG1: hard ceiling for one session scan (100 per page); exceeding it fails closed. */
const AGENT_LIST_MAX_PAGES = 500;

/** Validates and returns the real `server.paseo` handle, throwing fail-closed otherwise. */
export function requireServicePaseo(server: unknown): PaseoApi {
  const candidate = (server as { paseo?: unknown } | null | undefined)?.paseo as {
    agents?: { list?: unknown; ref?: unknown };
    config?: { get?: unknown; patch?: unknown };
  } | null | undefined;
  if (!candidate || typeof candidate !== "object") throw new Error(SERVICE_PASEO_REQUIRED_MESSAGE);
  const { agents, config } = candidate;
  if (
    !agents || typeof agents !== "object" ||
    typeof agents.list !== "function" || typeof agents.ref !== "function" ||
    !config || typeof config !== "object" ||
    typeof config.get !== "function" || typeof config.patch !== "function"
  ) {
    throw new Error(SERVICE_PASEO_REQUIRED_MESSAGE);
  }
  return candidate as unknown as PaseoApi;
}

export interface ManagedSessionSummary {
  id: string;
  title: string;
  status: string;
  archived: boolean;
  modelId?: string;
  /** v0.7.1: the host's official waiting count (background tasks, PR monitors, child sessions). */
  waitingOn?: number | null;
  /** v0.7.1: `backgroundWork.count` of the host snapshot. */
  backgroundWorkCount?: number | null;
  /** v0.7.1: why the host says the session needs attention; `"permission"` is a pending approval. */
  attentionReason?: string | null;
}

/**
 * v0.7.1 idle guard. A session is NOT idle while its turn is running, while the host counts
 * anything it waits on (`waitingOn`), while background work is in flight, or while it waits for
 * the user's approval. `status === "waiting_permission"` was never a lifecycle status of the
 * 0.21.3 protocol (initializing / idle / running / error / closed); the approval state arrives as
 * `attentionReason === "permission"` in the 0.21.4 model, and reading it here makes the idle
 * pre-switch safe on both. Every idle check goes through this one function.
 */
export function isSessionBusy(
  session: Pick<ManagedSessionSummary, "status" | "waitingOn" | "backgroundWorkCount" | "attentionReason">,
): boolean {
  return session.status === "running"
    || (typeof session.waitingOn === "number" && session.waitingOn > 0)
    || (typeof session.backgroundWorkCount === "number" && session.backgroundWorkCount > 0)
    || session.attentionReason === "permission";
}

/**
 * v0.7.3 in-flight-turn predicate (hard-switch drain). Unlike the `isSessionBusy` idle guard,
 * this answers ONLY "does this session have a turn that has not ended":
 * - lifecycle `running` (the 0.21.3 protocol has no separate waiting status);
 * - a pending approval (`attentionReason === "permission"`): the turn stays active while the
 *   provider waits for the user, the bridge keeps the prompt request in flight, and cancel
 *   resolves it — so it is an in-flight turn, not an idle guard signal;
 * - any in-flight ACP work on its bridge (`busy`: pending parent/child requests, terminals,
 *   tools), which covers a running turn the host snapshot has not reflected yet.
 * Waiting on child sessions (`waitingOn`) and background work are NOT in-flight turns:
 * interrupting them is a no-op, their wait subscriptions survive an agy child restart, and
 * they must never block a hard-switch drain (the 2026-12-15 incident).
 */
export function hasTurnInFlight(
  session: Pick<ManagedSessionSummary, "status" | "attentionReason">,
  bridge?: { busy?: boolean } | null,
): boolean {
  return session.status === "running"
    || session.attentionReason === "permission"
    || Boolean(bridge?.busy);
}

/** Reads the three idle-guard fields of one host agent snapshot; absent fields become null. */
function idleGuardFields(agent: { waitingOn?: number | null; backgroundWork?: { count?: number } | null; attentionReason?: string | null }) {
  return {
    waitingOn: agent.waitingOn ?? null,
    backgroundWorkCount: agent.backgroundWork?.count ?? null,
    attentionReason: agent.attentionReason ?? null,
  };
}

export interface AgentDetail {
  id: string;
  provider: string;
  status: string;
  model?: string | null;
  archivedAt?: string | null;
  lastUserMessageAt?: string | null;
  activeTurn?: { turnId: string; startedAt?: string | null } | null;
  pendingPermissions?: readonly unknown[];
}

export interface TimelineEntry {
  /** 0.23.0 timeline entries carry seqStart alongside seqEnd; legacy fixtures may omit it. */
  seqStart?: number;
  turnId?: string | null;
  seqEnd: number;
  timestamp?: string;
  /**
   * R263 (Paseo 0.23.1): cross-session notification entries may also carry the provider message
   * identity and the full provider prompt text (including the trailing <paseo-message .../> tag).
   */
  providerMessageId?: string;
  providerPromptText?: string;
  item: {
    type: string;
    clientMessageId?: string;
    messageId?: string;
    callId?: string;
    name?: string;
    /** v0.7.3: user_message text — authoritative content comparison for gate-blocked redelivery. */
    text?: string;
    /** R263 (Paseo 0.23.1): paseo-agent-message tool_call detail payload. */
    detail?: { type?: string; text?: string; label?: string };
  };
}

export interface TimelineTail {
  agent?: AgentDetail | null;
  entries: readonly TimelineEntry[];
  /**
   * R220: whether the requested whole-turn/evidence window was read completely
   * (history start / target turn start / requested evidence reached). Real readers always set
   * this explicit flag; legacy test doubles without it are treated as complete.
   */
  complete?: boolean;
  /** R220: true when a safety budget stopped paging before the requested window was complete. */
  truncated?: boolean;
  /** R220: why the bounded reader stopped (diagnostics only; never contains message content). */
  stopReason?: TimelineStopReason;
  /** R220/R228: number of bounded timeline pages fetched through `pages()` / `fetchAgentTimelinePages()`. */
  pages?: number;
}

export type TimelineStopReason =
  | "history-start"
  | "turn-covered"
  | "seq-covered"
  | "evidence"
  | "max-entries"
  | "max-bytes"
  | "timeout"
  | "aborted"
  | "page-error";

/**
 * R220/S-B2 bounded timeline window options. The paged 0.23.0 reader walks bounded pages
 * (200 rows / small byte budget on the wire) until the requested whole-turn/evidence window is
 * covered, history ends, or one of these explicit safety budgets is reached.
 */
export interface TimelineTailOptions {
  /** Per-page row limit for the paged reader (default 200). */
  limit?: number;
  /** Hard cap on the number of accumulated entries (default 2000). */
  maxEntries?: number;
  /** Hard cap on the UTF-8 JSON byte size of accumulated entries (default 4 MiB). */
  maxBytes?: number;
  /** Overall wall-clock budget covering all pages (default 10 000 ms). */
  timeoutMs?: number;
  /** External abort signal; aborts between pages and cancels any in-flight page request. */
  signal?: AbortSignal;
  /**
   * Target turn whose start boundary must be covered (all entries from that turn through the
   * newest page are returned). When omitted and no evidence/seq boundary is given, the reader
   * covers the oldest turn touched by the tail page (whole-turn tail window).
   */
  targetTurnId?: string;
  /**
   * Cover every entry with seqEnd > this boundary. The reader completes once the oldest
   * accumulated entry reaches the boundary (or history starts), even when evidence is absent —
   * e.g. gate-blocked redelivery evidence can only exist newer than the rejected message seqEnd.
   */
  throughSeqEnd?: number;
  /**
   * Optional evidence predicate evaluated after every page over the accumulated window.
   * Returning true stops paging as complete. When neither targetTurnId nor throughSeqEnd is
   * supplied, the reader keeps searching older pages until the predicate holds, history ends,
   * or a protection budget stops it (never pretending absence is authoritative when truncated).
   */
  evidence?: (window: TimelineTail) => boolean;
}

export const TIMELINE_PAGED_LIMIT = 200;
export const TIMELINE_WINDOW_DEFAULT_MAX_ENTRIES = 2000;
export const TIMELINE_WINDOW_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
export const TIMELINE_WINDOW_DEFAULT_TIMEOUT_MS = 10_000;

/** R220/S-B2: explicit truncation test — legacy doubles without flags count as complete. */
export function isTimelineTruncated(tail: Pick<TimelineTail, "complete" | "truncated"> | null | undefined): boolean {
  return Boolean(tail && (tail.truncated === true || tail.complete === false));
}

/** UTF-8 JSON byte size of one timeline entry (R220 maxBytes budget accounting). */
function timelineEntryByteLength(entry: TimelineEntry): number {
  try {
    return Buffer.byteLength(JSON.stringify(entry), "utf8");
  } catch {
    return 0;
  }
}

const PROVIDER_ID = "antigravity";

/**
 * Only the built-in `antigravity` executor (and its `antigravity/<model>` variants) is managed.
 * The deprecated forms executor uses a connector that rejects launch wrap, so it is deliberately
 * excluded everywhere: session lists, hooks, switching and resume.
 */
export function isAntigravityProvider(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return value === PROVIDER_ID || value.startsWith(`${PROVIDER_ID}/`);
}

/**
 * Cross-platform matcher for the official `agy` executable path:
 * Windows matches a trailing `agy.exe`, Linux matches a trailing `agy`.
 */
export function isAgyExecutablePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" ? /[\\/]agy\.exe$/i.test(value) : /\/agy$/.test(value);
}

/**
 * True for the standard built-in antigravity ACP launch (`["agy","acp",...]` or an absolute agy
 * executable followed by "acp"). A user-customized command (different wrapper or subcommand) is
 * NOT standard: the plugin leaves it untouched and disables the launch wrap for it, preserving
 * the old "custom adaptation" safety boundary.
 */
export function isStandardAgyLaunchCommand(
  command: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (command.length < 2 || command[1] !== "acp") return false;
  const exe = command[0] ?? "";
  if (/^agy(?:\.exe|\.cmd|\.bat)?$/i.test(exe)) return true;
  return platform === "win32" ? /[\\/]agy\.(?:exe|cmd|bat)$/i.test(exe) : /\/agy$/.test(exe);
}

function modelOf(provider: string, model: unknown): string | undefined {
  if (typeof model === "string" && model.trim()) return model.trim();
  if (provider.startsWith(`${PROVIDER_ID}/`)) return provider.slice(PROVIDER_ID.length + 1) || undefined;
  return undefined;
}

/**
 * Checks whether any newer turn (initiated by human, subagent, or follow-up) appeared after `turnId`,
 * or whether the user sent a newer message than `lastUserMessageAt`. R263: a later turn only counts
 * when it actually produced output (assistant_message / reasoning / real tool_call / turn_completed).
 * A gate-rejected Paseo 0.23.x cross-session notification turn leaves only a zero-output tool_call
 * shell (`paseo-agent-message:*`) plus a turnId:null system error and must NOT discard a pending
 * quota-notice/quota-error resume.
 */
export function hasNewActivityAfterTurn(
  tail: TimelineTail,
  turnId: string,
  lastUserMessageAt?: string,
): boolean {
  const agent = tail.agent;
  if (agent?.activeTurn?.turnId && agent.activeTurn.turnId !== turnId) return true;
  if (lastUserMessageAt && agent?.lastUserMessageAt && agent.lastUserMessageAt !== lastUserMessageAt) {
    return true;
  }
  const idx = tail.entries.findIndex((entry) => entry.turnId === turnId);
  if (idx === -1) return false;
  for (let i = idx + 1; i < tail.entries.length; i++) {
    const entry = tail.entries[i]!;
    if (entry.turnId && entry.turnId !== turnId && isTurnOutputEntry(entry)) return true;
  }
  return false;
}

/** R263: shared identity prefix of Paseo 0.23.x cross-session notification tool_call entries. */
const PASEO_AGENT_MESSAGE_PREFIX = "paseo-agent-message:";
/** R263/O2: every cross-session notification name measured in Paseo 0.23.x (defends unprefixed legacy rows). */
const PASEO_AGENT_MESSAGE_TOOL_NAMES = new Set(["agent_message", "agent_finished", "agent_errored", "agent_closed"]);

/**
 * R263 single authority: Paseo 0.23.x records cross-session notifications (agent_message /
 * agent_finished / agent_errored / agent_closed) as tool_call items. All four measured names are
 * recognized even on unprefixed historical rows; the `paseo-agent-message:` callId prefix also
 * identifies notifications whose name is not in the measured set.
 */
export function isPaseoAgentMessageToolCall(item: TimelineEntry["item"] | null | undefined): boolean {
  if (!item || item.type !== "tool_call") return false;
  return (typeof item.callId === "string" && item.callId.startsWith(PASEO_AGENT_MESSAGE_PREFIX))
    || (typeof item.name === "string" && PASEO_AGENT_MESSAGE_TOOL_NAMES.has(item.name));
}

/**
 * R263 single authority: does this timeline entry prove a turn actually produced/consumed output?
 * Cross-session notification tool_call entries are inputs/echoes, never assistant output.
 */
export function isTurnOutputEntry(entry: TimelineEntry): boolean {
  const type = entry.item.type;
  if (type === "assistant_message" || type === "reasoning" || type === "turn_completed") return true;
  return type === "tool_call" && !isPaseoAgentMessageToolCall(entry.item);
}

export interface TrailingPaseoMessageMeta {
  /** The message-id attribute of the trailing <paseo-message .../> tag, when present and non-empty. */
  messageId?: string;
  /** The record text with the trailing tag (and its surrounding separator whitespace) stripped. */
  bodyText: string;
  /** True only when a strictly valid self-closing <paseo-message .../> tag was found at the end. */
  matched: boolean;
}

const PASEO_MESSAGE_TAG_NAME = "<paseo-message";

function isPaseoTagWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

interface ParsedPaseoOpeningTag {
  /** Index immediately after the closing `>` of the opening/self-closing tag. */
  end: number;
  selfClosing: boolean;
  /** Raw attribute region between the tag name and an optional trailing `/`. */
  attributes: string;
}

/**
 * Quote-aware scan of one `<paseo-message ...>` opening tag starting at `start`. The character
 * right after `<paseo-message` must be whitespace, `/` or `>` (so `<paseo-message-extra>` and
 * `<paseo-message.invalid>` are not tags). Returns null for malformed/unterminated tags.
 */
function scanPaseoOpeningTag(text: string, start: number, limit: number): ParsedPaseoOpeningTag | null {
  if (text.slice(start, start + PASEO_MESSAGE_TAG_NAME.length) !== PASEO_MESSAGE_TAG_NAME) return null;
  const nameEnd = start + PASEO_MESSAGE_TAG_NAME.length;
  if (nameEnd >= limit) return null;
  const boundary = text[nameEnd];
  if (!(isPaseoTagWhitespace(boundary) || boundary === "/" || boundary === ">")) return null;
  let quote: string | null = null;
  let i = nameEnd;
  for (; i < limit; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'") { quote = ch; continue; }
    if (ch === "<") return null;
    if (ch === ">") break;
  }
  if (i >= limit || quote) return null;
  const selfClosing = i > nameEnd && text[i - 1] === "/";
  return {
    end: i + 1,
    selfClosing,
    attributes: text.slice(nameEnd, selfClosing ? i - 1 : i),
  };
}

/** Parse quoted/unquoted attributes; only an exact `message-id` name at a whitespace boundary counts. */
function parsePaseoTagMessageId(attributes: string): { ok: boolean; messageId?: string } {
  let i = 0;
  let found: string | undefined;
  const n = attributes.length;
  while (i < n) {
    if (!isPaseoTagWhitespace(attributes[i])) return { ok: false };
    while (i < n && isPaseoTagWhitespace(attributes[i])) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !isPaseoTagWhitespace(attributes[i]) && attributes[i] !== "=") i++;
    const name = attributes.slice(nameStart, i);
    if (!name) return { ok: false };
    while (i < n && isPaseoTagWhitespace(attributes[i])) i++;
    if (attributes[i] !== "=") return { ok: false };
    i++;
    while (i < n && isPaseoTagWhitespace(attributes[i])) i++;
    if (i >= n) return { ok: false };
    let value: string;
    const quote = attributes[i];
    if (quote === "\"" || quote === "'") {
      i++;
      const valueStart = i;
      while (i < n && attributes[i] !== quote) i++;
      if (i >= n) return { ok: false };
      value = attributes.slice(valueStart, i);
      i++;
    } else {
      const valueStart = i;
      while (i < n && !isPaseoTagWhitespace(attributes[i])) i++;
      value = attributes.slice(valueStart, i);
    }
    if (name === "message-id") {
      // R263/R2-S1: duplicate message-id attributes make the tag malformed; never silently keep the first.
      if (found !== undefined) return { ok: false };
      found = value;
    }
  }
  return { ok: true, ...(found ? { messageId: found } : {}) };
}

/** True when prefix contains an unclosed outer `<paseo-message ...>` open tag (malformed nesting). */
function hasUnclosedPaseoMessageOuter(prefix: string): boolean {
  let depth = 0;
  let i = 0;
  const closing = "</paseo-message>";
  for (;;) {
    const openIdx = prefix.indexOf(PASEO_MESSAGE_TAG_NAME, i);
    const closeIdx = prefix.indexOf(closing, i);
    if (openIdx === -1 && closeIdx === -1) break;
    if (openIdx !== -1 && (closeIdx === -1 || openIdx < closeIdx)) {
      const tag = scanPaseoOpeningTag(prefix, openIdx, prefix.length);
      if (!tag) { i = openIdx + PASEO_MESSAGE_TAG_NAME.length; continue; }
      if (!tag.selfClosing) depth += 1;
      i = tag.end;
    } else {
      if (depth > 0) depth -= 1;
      i = closeIdx + closing.length;
    }
  }
  return depth > 0;
}

/**
 * R263/R1-S1: deterministic quote-aware scan for one strictly valid self-closing
 * `<paseo-message .../>` tag at the very end of `text` (optional whitespace before/after allowed).
 * Tag names with extra characters, attributes with `message-id` as a suffix of another name,
 * trailing junk, unquoted `>` in attributes, malformed outer nesting and unterminated quotes never
 * match. Only a matched tag strips preceding separator whitespace from bodyText.
 */
export function extractTrailingPaseoMessageMeta(text: string): TrailingPaseoMessageMeta {
  const unmatched = (bodyText: string): TrailingPaseoMessageMeta => ({ messageId: undefined, bodyText, matched: false });
  if (typeof text !== "string") return unmatched("");
  let end = text.length;
  while (end > 0 && isPaseoTagWhitespace(text[end - 1])) end -= 1;
  if (end < 2 || text.slice(end - 2, end) !== "/>") return unmatched(text);
  let searchEnd = end;
  while (searchEnd > 0) {
    const start = text.lastIndexOf(PASEO_MESSAGE_TAG_NAME, searchEnd - 1);
    if (start < 0) break;
    const nameEnd = start + PASEO_MESSAGE_TAG_NAME.length;
    const boundary = text[nameEnd];
    const validBoundary = isPaseoTagWhitespace(boundary) || (boundary === "/" && text[nameEnd + 1] === ">");
    if (validBoundary) {
      const tag = scanPaseoOpeningTag(text, start, end);
      if (tag && tag.selfClosing && tag.end === end) {
        const parsed = parsePaseoTagMessageId(tag.attributes);
        if (parsed.ok && !hasUnclosedPaseoMessageOuter(text.slice(0, start))) {
          let bodyEnd = start;
          while (bodyEnd > 0 && isPaseoTagWhitespace(text[bodyEnd - 1])) bodyEnd -= 1;
          return { messageId: parsed.messageId, bodyText: text.slice(0, bodyEnd), matched: true };
        }
      }
    }
    searchEnd = start;
  }
  return unmatched(text);
}

/**
 * R263 single authority for timeline message identity: user_message uses clientMessageId ?? messageId;
 * Paseo agent-message tool_call strips the authoritative prefix from callId, falling back to
 * providerMessageId when the callId carries no usable id.
 */
export function timelineEntryMessageId(entry: TimelineEntry): string | undefined {
  const item = entry.item;
  if (item.type === "user_message") return item.clientMessageId ?? item.messageId;
  if (isPaseoAgentMessageToolCall(item)) {
    if (typeof item.callId === "string" && item.callId.startsWith(PASEO_AGENT_MESSAGE_PREFIX)) {
      const stripped = item.callId.slice(PASEO_AGENT_MESSAGE_PREFIX.length);
      if (stripped) return stripped;
    }
    return typeof entry.providerMessageId === "string" && entry.providerMessageId ? entry.providerMessageId : undefined;
  }
  return undefined;
}

/**
 * R263/R1-S3 single authority for message-id membership across both timeline input shapes:
 * user_message accepts EITHER clientMessageId or messageId; cross-session notification tool_call
 * delegates to timelineEntryMessageId (callId prefix stripped, providerMessageId fallback).
 */
export function entryMatchesMessageId(entry: TimelineEntry, targetId: string): boolean {
  if (typeof targetId !== "string" || targetId.length === 0) return false;
  const item = entry.item;
  if (item.type === "user_message") return item.clientMessageId === targetId || item.messageId === targetId;
  if (isPaseoAgentMessageToolCall(item)) return timelineEntryMessageId(entry) === targetId;
  return false;
}

/**
 * R263 single authority: does a timeline entry describe the gate-rejected message recorded in a
 * blocked-prompts spool record? Supports both classic user_message entries and Paseo 0.23.x
 * cross-session notification tool_call entries using only deterministic, authoritative evidence:
 * ① originalMessageId equals the entry's timeline message id; ② the record's trailing
 * <paseo-message message-id="..."/> equals it; ③ providerPromptText equals the full record text;
 * ④ plain_text detail.text equals either the full record text or its tag-stripped body.
 */
export function matchesBlockedPromptTimelineEntry(
  entry: TimelineEntry,
  recordText: string,
  originalMessageId?: string,
): boolean {
  const item = entry.item;
  const text = typeof recordText === "string" ? recordText : "";
  if (item.type === "user_message") {
    const idMatch = Boolean(originalMessageId) && entryMatchesMessageId(entry, originalMessageId!);
    const textMatch = item.text === text || entry.providerPromptText === text;
    return idMatch || textMatch;
  }
  if (!isPaseoAgentMessageToolCall(item)) return false;
  const entryId = timelineEntryMessageId(entry);
  const meta = extractTrailingPaseoMessageMeta(text);
  // R263/R1-S2: two present, non-empty IDs are authoritative. A mismatch is a hard reject: never
  // fall back to body-only (or providerPromptText) comparison for the same-looking body.
  if (meta.messageId && entryId) return meta.messageId === entryId;
  if (originalMessageId && entryMatchesMessageId(entry, originalMessageId)) return true;
  if (typeof entry.providerPromptText === "string" && entry.providerPromptText === text) return true;
  const detail = item.detail;
  if (detail?.type === "plain_text" && typeof detail.text === "string") {
    if (detail.text === text || detail.text === meta.bodyText) return true;
  }
  return false;
}

export function timelineHasMessageId(tail: TimelineTail, messageId: string): boolean {
  const input = tail.entries.find((row) => entryMatchesMessageId(row, messageId));
  if (!input?.turnId) return false;
  if (tail.agent?.activeTurn?.turnId === input.turnId) return true;
  return tail.entries.some((row) =>
    row.turnId === input.turnId &&
    row.seqEnd > input.seqEnd &&
    !isPaseoAgentMessageToolCall(row.item) &&
    isTurnOutputEntry(row),
  );
}

/**
 * v0.7.3: whether the turn that owns the timeline input at `inputSeqEnd` has been consumed —
 * it is the agent's active turn, or it produced output after that input. Same authority as
 * `timelineHasMessageId`, generalized to any input entry (a failed turn is NOT consumed).
 */
export function timelineTurnConsumed(tail: TimelineTail, turnId: string, inputSeqEnd: number): boolean {
  if (tail.agent?.activeTurn?.turnId === turnId) return true;
  return tail.entries.some((row) =>
    row.turnId === turnId &&
    row.seqEnd > inputSeqEnd &&
    !isPaseoAgentMessageToolCall(row.item) &&
    isTurnOutputEntry(row),
  );
}

/**
 * v0.7.3 defect B4: a gate-rejected message counts as ALREADY REDELIVERED when the timeline
 * shows a consumed user_message that carries the same original messageId or the exact same
 * text and is newer than the rejected message itself (`timelineSeqEnd` boundary). This is
 * authoritative host data — a human or another session re-sending the message produces such
 * an entry; a failed (rejected) turn never consumes its input, so the rejected entry itself
 * never matches. Content comparison is exact full-text equality, never fuzzy guessing.
 */
export function gateBlockedAlreadyRedelivered(
  tail: TimelineTail,
  resume: { text?: string; originalMessageId?: string; timelineSeqEnd: number },
): boolean {
  for (const entry of tail.entries) {
    if (!entry.turnId) continue;
    if (entry.seqEnd <= resume.timelineSeqEnd) continue;
    if (entry.item.type !== "user_message" && !isPaseoAgentMessageToolCall(entry.item)) continue;
    if (!matchesBlockedPromptTimelineEntry(entry, resume.text ?? "", resume.originalMessageId)) continue;
    if (timelineTurnConsumed(tail, entry.turnId, entry.seqEnd)) return true;
  }
  return false;
}

export interface LoadedHostConfig {
  daemon?: { listen?: unknown };
  plugins?: Record<string, { enabled?: unknown }>;
  agents?: {
    providers?: Record<string, { command?: unknown }>;
  };
}

/**
 * Resolves a real `node` executable for wrapping `agy-bridge.mjs`. On Linux the Paseo daemon
 * may run under Electron (`/opt/Paseo/Paseo.bin`), which must never be used as `node`; only
 * genuine `node` binaries are accepted, and a bare `"node"` fallback is deliberately avoided.
 */
export async function resolveDefaultNodeExecutable(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  whichPaths?: readonly string[];
  systemNodePaths?: readonly string[];
}): Promise<string | null> {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const execPath = options?.execPath ?? process.execPath;

  if (platform === "win32") {
    const candidates: string[] = [];
    if (execPath && win32.isAbsolute(execPath) && /[\\/]node\.exe$/i.test(execPath)) {
      candidates.push(execPath);
    }
    if (options?.whichPaths) {
      candidates.push(...options.whichPaths);
    } else {
      const systemRoot = env.SystemRoot || "C:\\Windows";
      const whereExe = join(systemRoot, "System32", "where.exe");
      try {
        // v0.7.0: SDK execCommand keeps windowsHide/timeout semantics and adds safe Windows argv quoting.
        const { stdout } = await execCommand(whereExe, ["node.exe"], { cwd: systemRoot, env, timeout: 4_000 });
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) candidates.push(trimmed);
        }
      } catch {
        // Fall back to PATH and standard install locations.
      }
    }
    for (const rawDir of (env.PATH ?? env.Path ?? "").split(";")) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
      if (dir) candidates.push(join(dir, "node.exe"));
    }
    candidates.push(join(env.ProgramFiles || "C:\\Program Files", "nodejs", "node.exe"));

    for (const cand of [...new Set(candidates)]) {
      if (!win32.isAbsolute(cand) || !/[\\/]node\.exe$/i.test(cand)) continue;
      try {
        await access(cand);
        return cand;
      } catch {
        // Try next candidate.
      }
    }
    return null;
  }

  if (platform !== "linux") return null;

  const candidates: string[] = [];
  if (execPath && posix.isAbsolute(execPath) && /\/node$/.test(execPath)) {
    candidates.push(execPath);
  }
  if (options?.whichPaths) {
    candidates.push(...options.whichPaths);
  } else {
    try {
      const { stdout } = await execCommand("which", ["node"], { cwd: posix.sep, env, timeout: 4_000 });
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    } catch {
      // Fall back to PATH and standard install locations.
    }
  }
  if (env.PATH) {
    for (const dir of env.PATH.split(":")) {
      if (dir) candidates.push(posix.join(dir, "node"));
    }
  }
  candidates.push(...(options?.systemNodePaths ?? ["/usr/local/bin/node", "/usr/bin/node"]));

  for (const cand of [...new Set(candidates)]) {
    if (!posix.isAbsolute(cand) || !/\/node$/.test(cand)) continue;
    try {
      await access(cand, constants.X_OK);
      return cand;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export function asCommandArray(cmd: unknown): string[] | null {
  return Array.isArray(cmd) && cmd.length > 0 && cmd.every((p) => typeof p === "string")
    ? (cmd as string[])
    : null;
}

/**
 * Single persistent local daemon client replacing per-call PowerShell `paseo.cmd` spawns.
 * Multi-listen comma-split + wildcard mapping + loopback filtering are delegated to the
 * shared local-daemon-connection module (single source across the five connector plugins).
 */
export function selectLoopbackDaemonAddress(listen: unknown): string | undefined {
  // antigravity's legacy contract selects a literal loopback (127.0.0.1/localhost/[::1])
  // and does NOT map wildcard binds, so 0.0.0.0/[::] are skipped (behavior preserved).
  return normalizeLoopbackListen(listen, false) ?? undefined;
}

/**
 * S6 (R1 review): single normalization point for PASEO_HOME (trim -> leading `~`
 * expansion -> path.resolve), delegated to the shared module so every connector
 * plugin computes the same discovery directory.
 */
export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env): string {
  return sharedResolvePaseoHome(env);
}

// ---------------------------------------------------------------------------
// v0.7.9 (#13415): unified local daemon endpoint resolution (owner IPC first).
// Authority: artifacts/paseo-0214-full-fix-20261215/IPC-CONTRACT.md.
// LocalIpcEndpoint / normalizeLocalIpcEndpoint are re-exported from the shared
// local-daemon-connection module at the top of this file.
// ---------------------------------------------------------------------------

/** The dual-track resolution result consumed by the dialer and the hello-auth boundary. */
export interface ResolvedLocalDaemonEndpoint {
  /** Connection string for createLeanHostClient / createHostTransportFactory. */
  endpoint: string;
  /** True when dialing the daemon's private owner IPC: hello must NOT carry localCredential. */
  isOwnerIpc: boolean;
  /** Normalized OS socket path (IPC endpoints only). */
  socketPath?: string;
  /** Validated loopback TCP fallback used once when a stale ownerEndpoint is unreachable. */
  fallbackListen?: string;
}

/**
 * Dual-track local endpoint resolution (IPC-CONTRACT section 2), delegated to the shared
 * module: owner IPC → pid.listen → config daemon.listen → 127.0.0.1:6767, multi-listen
 * comma-split, wildcard mapping, local-only filtering. A valid ownerEndpoint exposes the
 * validated loopback fallback for the stale-endpoint downgrade. A non-local configured
 * address fails closed with the legacy boundary message; the transient restart window
 * (pid.listen null, no usable address) is classified not-ready.
 */
export async function resolveLocalDaemonEndpoint(home: string): Promise<ResolvedLocalDaemonEndpoint> {
  const resolution = resolveLocalDaemonCandidates(home, strictOwnerValidator, { mapWildcards: false });
  if (resolution.owner) {
    return {
      endpoint: resolution.owner.address,
      isOwnerIpc: true,
      socketPath: resolution.owner.socketPath,
      ...(resolution.fallbackListen ? { fallbackListen: resolution.fallbackListen } : {}),
    };
  }
  if (!resolution.fallbackListen) {
    if (resolution.readiness === "not-ready") throw new DaemonNotReadyError();
    throw new Error("仅允许连接本机 Paseo 守护进程。");
  }
  return { endpoint: resolution.fallbackListen as string, isOwnerIpc: false };
}

/**
 * One connection attempt whose endpoint resolution is async: handlers attach immediately,
 * the real dial starts after `paseo.pid` was re-read (mirrors the SDK's deferred transport).
 * `onOutcome` reports open/failure so the owner can arm the stale-endpoint fallback.
 */
function createDeferredEndpointTransport(
  resolution: Promise<ResolvedLocalDaemonEndpoint>,
  attemptOptions: { url: string; headers?: Record<string, string>; protocols?: string[] },
  onOutcome: (outcome: { endpoint: ResolvedLocalDaemonEndpoint | null; opened: boolean; errorCode?: string }) => void,
): DaemonTransport {
  const opens = new Set<() => void>();
  const closes = new Set<(event?: unknown) => void>();
  const errors = new Set<(event?: unknown) => void>();
  const messages = new Set<(data: unknown, isBinary: boolean) => void>();
  const cleanups: Array<() => void> = [];
  let inner: DaemonTransport | null = null;
  let closed = false;
  let closeEvent: unknown;
  const runCleanups = () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  };
  const close = (code?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    try {
      inner?.close(code, reason);
    } finally {
      runCleanups();
      for (const handler of closes) handler(closeEvent);
    }
  };
  void resolution
    .then((resolved) => {
      if (closed) return;
      // Owner IPC dials the upstream 21b2705 shape: fixed ws://localhost/ws URL plus
      // createConnection: () => net.connect(socketPath). Real named-pipe probing on this
      // host proved the ws `socketPath` option alone is unstable on Windows (ECONNREFUSED),
      // while createConnection handshakes reliably on both pipes and Unix sockets.
      // Loopback TCP keeps the SDK's default host transport factory.
      const socketPath = resolved.socketPath ?? resolved.endpoint;
      const transport = resolved.isOwnerIpc
        ? createWebSocketTransportFactory((_url, options) =>
            new NodeWebSocket("ws://localhost/ws", options?.protocols, {
              headers: options?.headers,
              createConnection: () => netConnect(socketPath),
              maxPayload: 100 * 1024 * 1024,
            }))(attemptOptions)
        : createHostTransportFactory(resolved.endpoint)(attemptOptions);
      inner = transport;
      cleanups.push(transport.onOpen(() => {
        onOutcome({ endpoint: resolved, opened: true });
        if (!closed) for (const handler of opens) handler();
      }));
      cleanups.push(transport.onClose((event) => {
        closeEvent = event;
        close();
      }));
      cleanups.push(transport.onError((error) => {
        if (closed) return;
        // The SDK binds ws handlers via WHATWG addEventListener, which wraps failures in
        // an ErrorEvent: the raw errno error (with .code ENOENT/ECONNREFUSED) is .error.
        const raw = (error as { error?: unknown } | null)?.error ?? error;
        const errorCode = (raw as NodeJS.ErrnoException | null)?.code;
        onOutcome({
          endpoint: resolved,
          opened: false,
          ...(typeof errorCode === "string" ? { errorCode } : {}),
        });
        for (const handler of errors) handler(error);
        close();
      }));
      cleanups.push(transport.onMessage((data, isBinary) => {
        if (!closed) for (const handler of messages) handler(data, isBinary);
      }));
    })
    .catch((error) => {
      if (closed) return;
      onOutcome({ endpoint: null, opened: false });
      for (const handler of errors) handler(error);
      close();
    });
  return {
    get supportsDrain() {
      return inner?.supportsDrain;
    },
    get maxFrameBytes() {
      return inner?.maxFrameBytes;
    },
    // Every endpoint this factory accepts is local by construction (IPC or loopback TCP).
    local: true,
    send(data) {
      if (closed || !inner) throw new Error("Host transport is unavailable");
      return inner.send(data);
    },
    close,
    onOpen(handler) {
      opens.add(handler);
      return () => opens.delete(handler);
    },
    onClose(handler) {
      closes.add(handler);
      return () => closes.delete(handler);
    },
    onError(handler) {
      errors.add(handler);
      return () => errors.delete(handler);
    },
    onMessage(handler) {
      messages.add(handler);
      return () => messages.delete(handler);
    },
  };
}

export class PaseoLocalClient {
  readonly home: string;
  readonly dataDir: string;
  readonly #platform: NodeJS.Platform;
  readonly #execPath: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #whichNodePaths?: readonly string[];
  readonly #systemNodePaths?: readonly string[];
  #client: DaemonHostClient | null = null;
  #connecting: Promise<DaemonHostClient> | null = null;
  #unsubscribeConnection: (() => void) | null = null;
  readonly #sdkLogger: SanitizedSdkLogger;
  #preparingBridge: Promise<string> | null = null;
  #disposed = false;
  /**
   * v0.7.9 (#13415): the endpoint resolution of the CURRENT connection attempt. The initial
   * resolution is shared with the first transportFactory call (one fresh `paseo.pid` read), and
   * every reconnect re-resolves through the factory, adapting to the rotating Windows owner pipe.
   */
  #attemptEndpoint: Promise<ResolvedLocalDaemonEndpoint> | null = null;
  /**
   * The ownerEndpoint value whose last attempt failed with ENOENT/ECONNREFUSED. The next
   * attempt downgrades once to the validated loopback fallback (IPC-CONTRACT section 2.4);
   * a successful open or a changed pipe name clears it.
   */
  #staleOwnerEndpoint: string | null = null;
  /**
   * R220/S-B1 + R228: the host's long-lived plugin service handle (`server.paseo`, 0.23.0+).
   * Every hosted operation requires it and fails closed when it is missing or incomplete; it is
   * never replaced by this client's own persistent loopback connection. A caller-scoped
   * `context.paseo` must never be stored here or passed into a background job.
   */
  readonly #serviceApi: PaseoApi | null;

  constructor(options: {
    platform?: NodeJS.Platform;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    whichNodePaths?: readonly string[];
    systemNodePaths?: readonly string[];
    /** Shared sanitized/throttled SDK logger (defaults to the shared factory). */
    sdkLogger?: SanitizedSdkLogger;
    /**
     * R228: long-lived host service handle (`server.paseo`). Required for hosted operations
     * (session list/reload, config read/patch, paged timeline); omit only for a standalone
     * external connection that never performs hosted work.
     */
    serviceApi?: PaseoApi | null;
  } = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#execPath = options.execPath ?? process.execPath;
    this.#env = options.env ?? process.env;
    this.home = resolvePaseoHome(this.#env);
    this.dataDir = join(this.home, "plugin-data", "antigravity-accounts");
    this.#whichNodePaths = options.whichNodePaths;
    this.#systemNodePaths = options.systemNodePaths;
    this.#sdkLogger = options.sdkLogger ?? createSanitizedSdkLogger();
    this.#serviceApi = options.serviceApi ?? null;
  }

  async connect(): Promise<DaemonHostClient> {
    if (this.#disposed) throw new Error("Paseo 客户端已释放。");
    if (this.#client && this.#client.getConnectionState().status === "connected") {
      return this.#client;
    }
    if (!this.#connecting) {
      this.#connecting = this.#connectInternal().finally(() => {
        this.#connecting = null;
      });
    }
    return this.#connecting;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    // AG-02: close the in-flight SDK client BEFORE any await. With reconnect enabled the SDK's
    // first connect() never rejects while the daemon is unreachable (it only arms reconnect
    // timers), so awaiting #connecting first would deadlock plugin teardown. close() rejects the
    // pending connect and clears every reconnect timer; connectInternal then observes #disposed.
    const client = this.#client;
    this.#client = null;
    this.#detachConnectionWatch();
    const closing = client ? client.close().catch(() => undefined) : Promise.resolve();
    const connecting = this.#connecting;
    await closing;
    await connecting?.catch(() => undefined);
  }

  #detachConnectionWatch(): void {
    const unsubscribe = this.#unsubscribeConnection;
    this.#unsubscribeConnection = null;
    try {
      unsubscribe?.();
    } catch {
      // Unsubscribing a client that is already closing must never fail teardown.
    }
  }

  /**
   * R228: returns the required `server.paseo` handle only when it exists and satisfies the
   * capability check for the hosted operation. There is no own-connection fallback.
   */
  #requireServiceApi(operation: string, usable: (api: PaseoApi) => boolean): PaseoApi {
    const api = this.#serviceApi;
    if (!api || !usable(api)) throw new Error(`${SERVICE_PASEO_REQUIRED_MESSAGE}（${operation}）`);
    return api;
  }

  async listAntigravitySessions(): Promise<ManagedSessionSummary[]> {
    const api = this.#requireServiceApi(
      "listAntigravitySessions",
      (candidate) => typeof (candidate as unknown as { agents?: { list?: unknown } }).agents?.list === "function",
    );
    const sessionsById = new Map<string, ManagedSessionSummary>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await api.agents.list({
        filter: { includeArchived: false, includeBackground: true },
        sort: [...AGENT_LIST_IMMUTABLE_SORT],
        page: { limit: 100, cursor },
        timeout: 3_000,
      });
      pages += 1;
      const pageInfo = page?.pageInfo;
      if (!page || typeof page !== "object" || Array.isArray(page) || !Array.isArray(page.entries)) {
        throw new Error("Paseo 会话分页异常。");
      }
      if (!pageInfo || typeof pageInfo !== "object" || Array.isArray(pageInfo) || typeof pageInfo.hasMore !== "boolean") {
        throw new Error("Paseo 会话分页异常。");
      }
      for (const { agent } of page.entries) {
        if (!isAntigravityProvider(agent.provider)) continue;
        // R234/F-AG1 + R2/S1: concurrent pagination may surface the same session twice. Keep
        // one entry in first-appearance order, but let the latest snapshot win so a later
        // running state overrides an earlier idle copy.
        sessionsById.set(agent.id, {
          id: agent.id,
          title: agent.title ?? agent.id,
          status: agent.status,
          archived: Boolean(agent.archivedAt),
          modelId: modelOf(agent.provider, agent.model),
          ...idleGuardFields(agent),
        });
      }
      const rawCursor = pageInfo.nextCursor;
      // R234/F-AG1 + R2/M1 + R3/M1-R2: reject cursors with no visible characters after stripping
      // every Unicode White_Space (incl. NEL), Cf format/zero-width control and U+180E, while
      // keeping a valid opaque cursor byte-for-byte intact.
      const nextCursor = typeof rawCursor === "string" && rawCursor.replace(/[\p{White_Space}\p{Cf}\u180E]+/gu, "").length > 0 ? rawCursor : undefined;
      // R234/F-AG1: never return a silently truncated snapshot; callers use this list as the
      // authority for idle/required-model-group decisions (soft switch, cold reclaim, fallback).
      if (!pageInfo.hasMore) break;
      if (!nextCursor) throw new Error("Paseo 会话分页异常。");
      if (seenCursors.has(nextCursor)) throw new Error("Paseo 会话分页异常。");
      seenCursors.add(nextCursor);
      if (pages >= AGENT_LIST_MAX_PAGES) throw new Error("Paseo 会话分页异常。");
      cursor = nextCursor;
    }
    return [...sessionsById.values()];
  }

  async fetchAgent(agentId: string): Promise<AgentDetail | null> {
    const client = await this.connect();
    const res = await client.fetchAgent({ agentId, timeout: 3_000 });
    return (res?.agent as AgentDetail | undefined) ?? null;
  }

  /**
   * R220/S-B2 unified tail-timeline reader, R228-pure 0.23.0.
   *
   * - Hosted: the long-lived service handle's `agents.ref(id).timeline.pages()` is walked page by
   *   page (`direction:"tail"`, `limit:200`, `wholeTurns:true`) until the requested
   *   whole-turn/evidence window is covered, history starts, or an explicit protection budget
   *   stops it. The result always carries explicit `complete` / `truncated` flags and `stopReason`.
   * - Standalone external connection: the 0.23.0 SDK's `fetchAgentTimelinePages()` paged iterator
   *   is used (never the single-page `fetchAgentTimeline`).
   *
   * R228 removed the 0.22.4 single-page fallback: a malformed/missing service handle or a client
   * without the paged API throws fail-closed, so no caller can mistake one bounded page for a
   * complete whole-turn/evidence window.
   */
  async fetchTailTimeline(agentId: string, optionsOrLimit?: TimelineTailOptions | number): Promise<TimelineTail> {
    const options: TimelineTailOptions = typeof optionsOrLimit === "number"
      ? { limit: optionsOrLimit }
      : (optionsOrLimit ?? {});
    if (this.#serviceApi) {
      return this.#readPagedTimeline(agentId, this.#requireServiceTimelinePages(agentId), options);
    }
    const client = await this.connect() as unknown as {
      fetchAgentTimelinePages?: (agentId: string, options: Record<string, unknown>) => AsyncIterable<unknown>;
    };
    if (typeof client.fetchAgentTimelinePages !== "function") {
      throw new Error("Paseo 客户端缺少分页时间线能力（fetchAgentTimelinePages）；R228 已移除 0.22.4 单次 fetchAgentTimeline 回退。");
    }
    const pages = client.fetchAgentTimelinePages.bind(client);
    return this.#readPagedTimeline(
      agentId,
      (pageOptions) => pages(agentId, pageOptions),
      options,
    );
  }

  /**
   * 0.23.0 service handle `agents.ref(id).timeline.pages`. A handle that exists but lacks the
   * paged timeline capability is fail-closed: the own loopback connection is never substituted.
   */
  #requireServiceTimelinePages(agentId: string): (options: Record<string, unknown>) => AsyncIterable<unknown> {
    const api = this.#serviceApi as unknown as {
      agents?: {
        ref?: (id: string) => { timeline?: { pages?: (options: Record<string, unknown>) => AsyncIterable<unknown> } } | null;
      };
    } | null;
    const handle = api?.agents?.ref?.(agentId);
    const timeline = handle?.timeline;
    const pages = timeline?.pages;
    if (typeof pages !== "function") throw new Error(`${SERVICE_PASEO_REQUIRED_MESSAGE}（timeline.pages）`);
    return (options) => pages.call(timeline, options);
  }

  /**
   * Walks bounded paged timeline payloads and accumulates them into one chronological window.
   * Budgets are hard caps: while paging older, a page that would exceed maxEntries/maxBytes is
   * discarded and the already accumulated newest pages are returned as truncated. The first
   * (newest) page is trimmed from its oldest side if it alone exceeds budget — newest entries
   * (and the agent snapshot) survive; completeness is then explicitly false.
   */
  async #readPagedTimeline(
    agentId: string,
    createIterable: (options: Record<string, unknown>) => AsyncIterable<unknown>,
    options: TimelineTailOptions,
  ): Promise<TimelineTail> {
    const limit = typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : TIMELINE_PAGED_LIMIT;
    const maxEntries = typeof options.maxEntries === "number" && Number.isFinite(options.maxEntries) && options.maxEntries > 0
      ? Math.floor(options.maxEntries)
      : TIMELINE_WINDOW_DEFAULT_MAX_ENTRIES;
    const maxBytes = typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : TIMELINE_WINDOW_DEFAULT_MAX_BYTES;
    const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.max(1, Math.floor(options.timeoutMs))
      : TIMELINE_WINDOW_DEFAULT_TIMEOUT_MS;
    const externalSignal = options.signal;

    let agent: AgentDetail | null = null;
    let entries: TimelineEntry[] = [];
    let bytes = 0;
    let pages = 0;
    if (externalSignal?.aborted) {
      return { agent: null, entries: [], complete: false, truncated: true, stopReason: "aborted", pages: 0 };
    }

    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    let abortReject: ((error: Error) => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => { abortReject = reject; });
    // Avoid unhandled rejections when the iteration finishes without racing the abort promise.
    abortPromise.catch(() => undefined);
    const onControllerAbort = () => abortReject?.(new Error(timedOut ? "timeline-window-timeout" : "timeline-window-aborted"));
    controller.signal.addEventListener("abort", onControllerAbort, { once: true });
    const onExternalAbort = () => {
      externallyAborted = true;
      controller.abort();
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const partial = (reason: TimelineStopReason): TimelineTail => ({
      agent,
      entries,
      complete: false,
      truncated: true,
      stopReason: reason,
      pages,
    });
    const complete = (reason: TimelineStopReason, resultEntries: readonly TimelineEntry[]): TimelineTail => ({
      agent,
      entries: resultEntries,
      complete: true,
      truncated: false,
      stopReason: reason,
      pages,
    });
    const entryKey = (entry: TimelineEntry): string =>
      `${entry.seqStart ?? ""}|${entry.seqEnd}|${entry.turnId ?? ""}|${entry.item?.type ?? ""}`;
    const sortChronological = (list: TimelineEntry[]): TimelineEntry[] =>
      list.sort((a, b) => (a.seqEnd - b.seqEnd) || ((a.seqStart ?? a.seqEnd) - (b.seqStart ?? b.seqEnd)));
    const windowHash = (): TimelineTail => ({ agent, entries, complete: true, truncated: false, pages });
    // Initial whole-turn target: the oldest turn touched by the (untrimmed) newest page.
    let defaultRequiredTurnId: string | null | undefined;

    let iterator: AsyncIterator<unknown> | null = null;
    try {
      const iterable = createIterable({
        direction: "tail",
        limit,
        wholeTurns: true,
        timeoutMs,
        signal: controller.signal,
      });
      iterator = iterable[Symbol.asyncIterator]();
      for (;;) {
        let step: IteratorResult<unknown>;
        try {
          step = await Promise.race([iterator.next(), abortPromise]);
        } catch (error) {
          if (timedOut || externallyAborted || controller.signal.aborted) {
            return partial(timedOut ? "timeout" : "aborted");
          }
          if (pages === 0) throw error;
          return partial("page-error");
        }
        if (step.done) {
          // The source ended without another page: history is exhausted; anything accumulated
          // is the complete tail from the beginning of history.
          return complete("history-start", entries);
        }
        const page = step.value as {
          agent?: unknown;
          entries?: unknown;
          hasOlder?: unknown;
        } | null;
        pages += 1;
        if (agent === null && page?.agent) agent = page.agent as AgentDetail;
        const rawEntries = Array.isArray(page?.entries) ? page!.entries as TimelineEntry[] : [];
        if (pages === 1) {
          const sized = rawEntries.map((item) => ({ item, size: timelineEntryByteLength(item) }));
          let total = 0;
          for (const row of sized) total += row.size;
          let firstPageBudgetStop: TimelineStopReason | null = null;
          if (sized.length > maxEntries || total > maxBytes) {
            const keptNewestFirst: TimelineEntry[] = [];
            let keptBytes = 0;
            for (let i = sized.length - 1; i >= 0; i--) {
              if (keptNewestFirst.length >= maxEntries) {
                firstPageBudgetStop = "max-entries";
                break;
              }
              if (keptBytes + sized[i]!.size > maxBytes) {
                firstPageBudgetStop = "max-bytes";
                break;
              }
              keptNewestFirst.push(sized[i]!.item);
              keptBytes += sized[i]!.size;
            }
            keptNewestFirst.reverse();
            entries = keptNewestFirst;
            bytes = keptBytes;
            if (!firstPageBudgetStop) firstPageBudgetStop = sized.length > maxEntries ? "max-entries" : "max-bytes";
          } else {
            entries = rawEntries;
            bytes = total;
          }
          if (defaultRequiredTurnId === undefined) {
            defaultRequiredTurnId = entries.find((e) => Boolean(e.turnId))?.turnId ?? null;
          }
          if (options.evidence && options.evidence(windowHash())) {
            return complete("evidence", entries);
          }
          if (firstPageBudgetStop) return partial(firstPageBudgetStop);
        } else {
          const existingKeys = new Set(entries.map(entryKey));
          const additions: TimelineEntry[] = [];
          let addedBytes = 0;
          for (const candidate of rawEntries) {
            const key = entryKey(candidate);
            if (existingKeys.has(key)) continue;
            existingKeys.add(key);
            additions.push(candidate);
            addedBytes += timelineEntryByteLength(candidate);
          }
          if (entries.length + additions.length > maxEntries) return partial("max-entries");
          if (bytes + addedBytes > maxBytes) return partial("max-bytes");
          if (additions.length) {
            entries = sortChronological([...additions, ...entries]);
            bytes += addedBytes;
          }
          if (options.evidence && options.evidence(windowHash())) {
            return complete("evidence", entries);
          }
        }

        const hasOlder = page?.hasOlder === true;
        const stop = this.#evaluateTimelineWindowStop(options, entries, hasOlder, defaultRequiredTurnId, agent, pages);
        if (stop) return stop;

        // Budget already at the cap: no older page can be added without exceeding it.
        if (entries.length >= maxEntries) return partial("max-entries");
        if (bytes >= maxBytes) return partial("max-bytes");
      }
    } catch (error) {
      if (timedOut || externallyAborted || controller.signal.aborted) {
        return partial(timedOut ? "timeout" : "aborted");
      }
      if (pages === 0) throw error;
      return partial("page-error");
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
      controller.signal.removeEventListener("abort", onControllerAbort);
      if (iterator && typeof iterator.return === "function") {
        // Fire-and-forget: a badly behaved iterator awaiting a hung RPC must not defeat timeoutMs.
        void Promise.resolve(iterator.return()).catch(() => undefined);
      }
    }
  }

  /**
   * Evaluates the requested window stop condition after a page was accepted. Returns a final
   * result when the window is complete for the caller's purpose; null means keep paging older.
   */
  #evaluateTimelineWindowStop(
    options: TimelineTailOptions,
    entries: TimelineEntry[],
    hasOlder: boolean,
    defaultRequiredTurnId: string | null | undefined,
    agent: AgentDetail | null,
    pages: number,
  ): TimelineTail | null {
    const finished = (reason: TimelineStopReason, resultEntries: readonly TimelineEntry[]): TimelineTail => ({
      agent,
      entries: resultEntries,
      complete: true,
      truncated: false,
      stopReason: reason,
      pages,
    });
    if (options.throughSeqEnd !== undefined) {
      // Entries are chronological: once the oldest accumulated entry is at/before the boundary,
      // every entry newer than the boundary is present (and no evidence can exist older).
      if (entries.length > 0 && entries[0]!.seqEnd <= options.throughSeqEnd) {
        return finished("seq-covered", entries);
      }
      if (!hasOlder) return finished("history-start", entries);
      return null;
    }
    if (options.targetTurnId !== undefined) {
      const target = options.targetTurnId;
      const idx = entries.findIndex((e) => e.turnId === target);
      if (idx >= 0) {
        // idx > 0 proves a preceding (older) entry exists in the accumulated window; !hasOlder
        // proves history starts at the target turn's first entry. Otherwise wholeTurns may have
        // truncated the target turn mid-way and an older page is needed.
        if (idx > 0 || !hasOlder) return finished("turn-covered", entries.slice(idx));
        return null;
      }
      if (!hasOlder) return finished("history-start", entries);
      return null;
    }
    if (options.evidence) {
      // Evidence-only search: absence is authoritative only at the start of history.
      if (!hasOlder) return finished("history-start", entries);
      return null;
    }
    // Default whole-turn tail: cover the oldest turn touched by the newest page.
    const required = defaultRequiredTurnId;
    if (!required) {
      if (!hasOlder) return finished("history-start", entries);
      return null;
    }
    const idx = entries.findIndex((e) => e.turnId === required);
    if (idx >= 0 && (idx > 0 || !hasOlder)) return finished("turn-covered", entries.slice(idx));
    if (!hasOlder) return finished("history-start", entries);
    return null;
  }

  async cancelAgent(agentId: string): Promise<void> {
    const client = await this.connect();
    await client.cancelAgent(agentId);
  }

  #prepareBridge(): Promise<string> {
    if (!this.#preparingBridge) {
      this.#preparingBridge = ensureStableBridgeFile(this.dataDir).finally(() => {
        this.#preparingBridge = null;
      });
    }
    return this.#preparingBridge;
  }

  /**
   * Every managed reload launches behind the wrap bridge, so the stable bridge file must exist
   * first. R228: the real `server.paseo` handle is validated before any bridge staging or RPC;
   * the own-connection `refreshAgent` fallback is removed.
   */
  async reloadAgent(agentId: string): Promise<void> {
    const api = this.#requireServiceApi(
      "reloadAgent",
      (candidate) => typeof (candidate as unknown as { agents?: { ref?: unknown } }).agents?.ref === "function",
    );
    const handle = api.agents.ref(agentId) as unknown as { reload?: () => Promise<unknown> } | null | undefined;
    if (!handle || typeof handle.reload !== "function") {
      throw new Error(`${SERVICE_PASEO_REQUIRED_MESSAGE}（reloadAgent）`);
    }
    await this.#prepareBridge();
    const res = await handle.reload();
    if (!res) throw new Error("Paseo 未确认会话重载。");
  }

  async sendResumeMessage(agentId: string, messageId: string, text: string): Promise<void> {
    const client = await this.connect();
    await client.sendAgentMessage(agentId, text, {
      messageId,
      sourceAgentId: agentId,
      activeTurnBehavior: "queue",
    });
  }

  /** Stage (or verify) the stable bridge file used by the launch wrap. */
  prepareBridge(): Promise<string> {
    return this.#prepareBridge();
  }

  /**
   * Resolve a genuine `node` executable for the launch wrap. `process.execPath` is preferred only
   * when it is a real node binary: the desktop daemon runs plugins under Electron with
   * ELECTRON_RUN_AS_NODE, and provider launches strip that variable, so an Electron binary in
   * wrap[0] would start the full GUI app instead of node.
   */
  resolveNodeExecutable(): Promise<string | null> {
    return resolveDefaultNodeExecutable({
      env: this.#env,
      platform: this.#platform,
      execPath: this.#execPath,
      whichPaths: this.#whichNodePaths,
      systemNodePaths: this.#systemNodePaths,
    });
  }

  /**
   * Official daemon config patch (persisted AND hot-applied by the daemon; no file watcher exists).
   * R228: requires the long-lived `server.paseo` handle; the own-connection `patchDaemonConfig`
   * fallback is removed and a missing/incomplete handle fails closed.
   */
  async patchConfigProviders(
    providers: Record<string, { command: string[] }>,
  ): Promise<void> {
    const api = this.#requireServiceApi(
      "patchConfigProviders",
      (candidate) => typeof (candidate as unknown as { config?: { patch?: unknown } }).config?.patch === "function",
    );
    await api.config.patch({ providers });
  }

  /** Reads the effective daemon config from the required long-lived `server.paseo` owner only. */
  async getDaemonConfig(): Promise<{ config: { providers?: Record<string, { command?: unknown }> } }> {
    const api = this.#requireServiceApi(
      "getDaemonConfig",
      (candidate) => typeof (candidate as unknown as { config?: { get?: unknown } }).config?.get === "function",
    );
    return (await api.config.get()) as { config: { providers?: Record<string, { command?: unknown }> } };
  }

  async loadConfig(): Promise<LoadedHostConfig> {
    try {
      const raw = await readFile(join(this.home, "config.json"), "utf8");
      return JSON.parse(raw.replace(/^\uFEFF/, "")) as LoadedHostConfig;
    } catch {
      throw new Error("无法读取 Paseo 主机配置。");
    }
  }

  /**
   * v0.7.9 (#13415): re-read `paseo.pid` for EVERY connection attempt (initial connect and
   * every SDK reconnect backoff). Windows daemons publish a NEW random named pipe on each
   * restart, so reusing a cached pipe name would reconnect into a dead endpoint forever.
   * When the previous owner-IPC attempt failed unreachable (ENOENT/ECONNREFUSED) and a
   * loopback fallback exists, this attempt downgrades to it exactly once.
   */
  #resolveAttempt(): Promise<ResolvedLocalDaemonEndpoint> {
    const pending = (async () => {
      const resolved = await resolveLocalDaemonEndpoint(this.home);
      if (
        resolved.isOwnerIpc &&
        resolved.fallbackListen &&
        this.#staleOwnerEndpoint === resolved.socketPath
      ) {
        this.#staleOwnerEndpoint = null;
        return { endpoint: resolved.fallbackListen, isOwnerIpc: false };
      }
      return resolved;
    })();
    this.#attemptEndpoint = pending;
    return pending;
  }

  async #connectInternal(): Promise<DaemonHostClient> {
    if (this.#disposed) throw new Error("Paseo 客户端已释放。");
    const previous = this.#client;
    if (previous) {
      this.#client = null;
      this.#detachConnectionWatch();
      await previous.close().catch(() => undefined);
      if (this.#disposed) throw new Error("Paseo 客户端已释放。");
    }
    const initial = await this.#resolveAttempt();
    // dispose() may have run while paseo.pid was being resolved: never create a fresh SDK client
    // (and its reconnect timers) after teardown started.
    if (this.#disposed) throw new Error("Paseo 客户端已释放。");
    const client = createLeanHostClient(initial.endpoint, {
      clientId: "antigravity-accounts-v2",
      clientType: "cli",
      connectTimeoutMs: 4_000,
      reconnect: { enabled: true, baseDelayMs: 500, maxDelayMs: 5_000 },
      // AG-02: real 0.23.0 createLeanHostClient passes `logger` straight into
      // DaemonClientCore (config.logger ?? consoleLogger). Keep every SDK diagnostic on the
      // shared sanitized/throttled funnel instead of raw console.warn/error.
      logger: this.#sdkLogger,
      // Every attempt (including reconnects) dials the freshly resolved endpoint (Windows
      // publishes a new random owner pipe on each restart).
      transportFactory: (attemptOptions) => {
        const pending = this.#attemptEndpoint ?? this.#resolveAttempt();
        this.#attemptEndpoint = null;
        return createDeferredEndpointTransport(pending, attemptOptions, (outcome) => {
          if (outcome.opened) {
            this.#staleOwnerEndpoint = null;
            return;
          }
          const endpoint = outcome.endpoint;
          if (
            endpoint?.isOwnerIpc &&
            endpoint.fallbackListen &&
            (outcome.errorCode === "ENOENT" || outcome.errorCode === "ECONNREFUSED")
          ) {
            this.#staleOwnerEndpoint = endpoint.socketPath ?? null;
          }
        });
      },
    });
    // Publish the in-flight client BEFORE awaiting connect: dispose() can now close/abort the
    // handshake or reconnect backoff immediately, and both sides re-check #disposed.
    this.#client = client;
    try {
      this.#unsubscribeConnection = client.subscribeConnectionStatus((status) => {
        if (this.#disposed) return;
        // A successful (re)connect is a healthy transition: clear throttled SDK diagnostics so
        // the next failure after recovery is logged immediately as a first line again.
        if (status.status === "connected") this.#sdkLogger.reset();
      });
      await client.connect();
      if (this.#disposed) throw new Error("Paseo 客户端已释放。");
      this.#sdkLogger.reset();
      return client;
    } catch (error) {
      if (this.#client === client) this.#client = null;
      this.#detachConnectionWatch();
      await client.close().catch(() => undefined);
      if (this.#disposed) throw new Error("Paseo 客户端已释放。");
      throw error;
    }
  }
}
