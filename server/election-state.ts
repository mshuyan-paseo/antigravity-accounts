/**
 * R198 v5 · 轻量选举状态辅助（纯计算/内存追踪）：外部烧号 15 分钟避让、非额度故障退避、
 * 冷缓存归位空闲计时与稳定主机标识。不接触网络与凭据。
 */
import os from "node:os";
import {
  COLD_IDLE_RECLAIM_IDLE_MS, EXTERNAL_BURN_SHORT_DROP, EXTERNAL_BURN_WINDOW_MS, K_RESET_TOLERANCE_MS,
} from "./election-scoring.ts";
import type { NormalizedAccountQuota } from "./quota-store.ts";

// ---------------------------------------------------------------------------
// External burn tracker: another host/machine is consuming a standby account.
// ---------------------------------------------------------------------------
interface ShortSample {
  at: number;
  short: number;
}

interface ShortWindow {
  resetAt: number;
  samples: ShortSample[];
}

export class ExternalBurnTracker {
  readonly #windows = new Map<string, ShortWindow>();
  readonly #lastBurn = new Map<string, number>();

  observe(accountId: string, quota: NormalizedAccountQuota, now: number, activeAccountId: string | null | undefined): void {
    if (activeAccountId && accountId === activeAccountId) {
      // R198 r2 建议-1：本机活跃期间不把本地消耗写进滚动样本，并清空该账号旧滚动样本与旧外部烧号标记，
      // 避免切走后小幅变化借本地活跃期峰值被误标为外部烧号。
      const prefix = `${accountId}\0`;
      for (const key of [...this.#windows.keys()]) {
        if (key.startsWith(prefix)) this.#windows.delete(key);
      }
      this.#lastBurn.delete(accountId);
      return;
    }
    if (quota.forbidden || quota.restricted) return;
    for (const group of quota.groups) {
      const s = group.w5h?.remaining;
      const resetAt = group.w5h?.resetAt;
      if (typeof s !== "number" || !Number.isFinite(s)) continue;
      if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= now) continue;
      const key = `${accountId}\0${group.groupId}`;
      const prev = this.#windows.get(key);
      const sameReset = prev && Math.abs(prev.resetAt - resetAt) <= K_RESET_TOLERANCE_MS;
      if (!prev || !sameReset) {
        this.#windows.set(key, { resetAt, samples: [{ at: now, short: s }] });
        continue;
      }
      // Rolling 15-minute window: evict every sample whose age is >= 15m BEFORE comparing the current reading.
      const samples = prev.samples.filter((sample) => now - sample.at < EXTERNAL_BURN_WINDOW_MS && sample.at <= now);
      const lastShort = samples.length ? samples[samples.length - 1]!.short : undefined;
      const maxShort = samples.reduce((max, sample) => Math.max(max, sample.short), -Infinity);
      const dropFromRecentMax = samples.length ? maxShort - s : 0;
      const realDecline = lastShort !== undefined && s < lastShort - 1e-9;
      if (realDecline && dropFromRecentMax >= EXTERNAL_BURN_SHORT_DROP - 1e-12) {
        this.#lastBurn.set(accountId, now);
      }
      samples.push({ at: now, short: s });
      prev.samples = samples;
    }
  }

  burningAccountIds(now: number): string[] {
    const out: string[] = [];
    for (const [accountId, at] of this.#lastBurn) {
      if (now - at >= EXTERNAL_BURN_WINDOW_MS) {
        this.#lastBurn.delete(accountId);
        continue;
      }
      out.push(accountId);
    }
    return out.sort();
  }

  lastBurnAt(accountId: string): number | undefined {
    return this.#lastBurn.get(accountId);
  }
}

// ---------------------------------------------------------------------------
// Non-quota consecutive failure exponential backoff: 5m -> 15m -> 45m (capped).
// ---------------------------------------------------------------------------
export interface FailureBackoffEntry {
  streak: number;
  until: number;
}

export const FAILURE_BACKOFF_DELAYS_MS = [5 * 60_000, 15 * 60_000, 45 * 60_000] as const;

export function failureBackoffDelayMs(streak: number): number {
  if (!Number.isFinite(streak) || streak <= 0) return 0;
  const index = Math.min(FAILURE_BACKOFF_DELAYS_MS.length - 1, Math.max(0, Math.floor(streak) - 1));
  return FAILURE_BACKOFF_DELAYS_MS[index]!;
}

export function nextFailureBackoff(prev: FailureBackoffEntry | undefined, now: number): FailureBackoffEntry {
  const streak = Math.max(0, Math.floor(prev?.streak ?? 0)) + 1;
  return { streak, until: now + failureBackoffDelayMs(streak) };
}

export function isFailureBackoffActive(entry: FailureBackoffEntry | undefined, now: number): boolean {
  return Boolean(entry && entry.until > now);
}

// ---------------------------------------------------------------------------
// Cold-idle reclaim clock: only real AG turn end / user manual switch move the anchor;
// background quota polling never calls this module, so it cannot reset the idle timer.
// ---------------------------------------------------------------------------
export interface ColdIdleReclaimClockInput {
  now: number;
  enabled: boolean;
  lastRealTurnEndAt: number | null | undefined;
  lastManualSwitchAt: number | null | undefined;
  baselineAt: number;
  allAgIdle: boolean;
  hasRunningTurn: boolean;
}

export function isColdIdleReclaimDue(input: ColdIdleReclaimClockInput): boolean {
  if (!input.enabled || !input.allAgIdle || input.hasRunningTurn) return false;
  // Timestamps <= 0 or non-finite are corrupted/legacy sentinels (e.g. 0 would masquerade as 1970): treat as missing.
  const turnAnchor = typeof input.lastRealTurnEndAt === "number" && Number.isFinite(input.lastRealTurnEndAt) && input.lastRealTurnEndAt > 0
    ? input.lastRealTurnEndAt
    : input.baselineAt;
  const manualAnchor = typeof input.lastManualSwitchAt === "number" && Number.isFinite(input.lastManualSwitchAt) && input.lastManualSwitchAt > 0
    ? input.lastManualSwitchAt
    : -Infinity;
  const anchor = Math.max(turnAnchor, manualAnchor);
  return input.now - anchor >= COLD_IDLE_RECLAIM_IDLE_MS;
}

export interface ColdReclaimCommitGuardInput extends ColdIdleReclaimClockInput {
  switchMode?: string;
  /** Generation captured when the cold-idle decision was produced; must equal the live generation at commit. */
  decisionGeneration?: number;
  currentGeneration: number;
}

/**
 * R198 r1 必修-4/5：final commit-point guard for cold-idle reclaim.
 * - non-cold switch modes are unaffected (returns true);
 * - cold requires the toggle still enabled, matching generation epoch (turn end / manual switch / toggle bump it),
 *   and a fresh ≥60m idle-window evaluation against the latest anchors.
 */
export function canCommitColdReclaim(input: ColdReclaimCommitGuardInput): boolean {
  if (input.switchMode !== "cold-idle-reclaim") return true;
  if (!input.enabled) return false;
  if (typeof input.decisionGeneration !== "number" || !Number.isFinite(input.decisionGeneration)) return false;
  if (input.decisionGeneration !== input.currentGeneration) return false;
  return isColdIdleReclaimDue(input);
}

/** Stable per-machine identity for host-slot staggering (hostname+platform+arch; env override for controlled hosts). */
export function stableHostIdentity(
  env: Readonly<Record<string, string | undefined>> = process.env,
  hostname: string = os.hostname(),
  platform: string = os.platform(),
  arch: string = os.arch(),
): string {
  const override = env.ANTIGRAVITY_ACCOUNTS_HOST_ID?.trim();
  if (override) return override;
  return `${hostname}:${platform}:${arch}`;
}
