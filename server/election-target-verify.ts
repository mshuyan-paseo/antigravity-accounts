/**
 * R198 v5 · 切前单目标活体核验防漂移：
 * 取得目标号新鲜读数后带入 scoreAndRankAccounts 原模式重排；若目标不再是最优/跌至 0 分/冷归位
 * 不达 1.5x，自动改选重排后的真赢家并继续对新赢家做单目标活体核验；全程有界，不死循环。
 */
import {
  electAccount, type ElectionDecision, type ElectionInput,
} from "./election.ts";
import { DEFAULT_K_RESOLVER, scoreQuotaPhysics } from "./election-scoring.ts";
import type { NormalizedAccountQuota, StandbySample } from "./quota-store.ts";

export interface VerifyAndReselectInput {
  decision: ElectionDecision;
  /** Baseline election input (candidates/now may be refreshed internally). */
  electionInput: ElectionInput;
  baseCandidates: readonly StandbySample[];
  fetchFresh: (accountId: string) => Promise<NormalizedAccountQuota | null | undefined>;
  /** R198 r1 suggestion-4: live read failures count as non-quota runtime faults (quota drift never calls this). */
  onVerificationFailure?: (accountId: string, reasonCode: string) => void | Promise<void>;
  now?: () => number;
  maxAttempts?: number;
}

export interface VerifyAndReselectResult {
  decision: ElectionDecision | null;
  attempts: number;
  changed: boolean;
  history: string[];
}

export async function verifyAndReselectSwitchTarget(input: VerifyAndReselectInput): Promise<VerifyAndReselectResult> {
  const initialTarget = input.decision.targetAccountId;
  if (input.decision.action !== "switch" || !initialTarget) {
    return { decision: input.decision.action === "keep" ? input.decision : null, attempts: 0, changed: false, history: [] };
  }
  const mode = input.decision.switchMode ?? "hard";
  const now = input.now ?? (() => Date.now());
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? 3));
  let current = input.decision;
  const carriedMetadata = {
    ...(input.decision.coldIdleGeneration !== undefined ? { coldIdleGeneration: input.decision.coldIdleGeneration } : {}),
    ...(input.decision.auditTriggerSource !== undefined ? { auditTriggerSource: input.decision.auditTriggerSource } : {}),
  };
  const samples = new Map<string, StandbySample>();
  for (const c of input.baseCandidates) samples.set(c.accountId, c);
  if (!samples.has(initialTarget)) {
    const audit = input.decision.audits.find((a) => a.accountId === initialTarget);
    samples.set(initialTarget, {
      accountId: initialTarget,
      email: audit?.email ?? initialTarget,
      source: audit?.source ?? "live",
      ...(audit?.physics ? {} : {}),
    });
  }
  const history: string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const targetId = current.targetAccountId!;
    const targetAudit = current.audits.find((a) => a.accountId === targetId);
    const originalPool = targetAudit?.pool;
    const fresh = await input.fetchFresh(targetId).catch(() => undefined);
    let replacement: StandbySample;
    if (fresh) {
      replacement = {
        accountId: targetId,
        email: targetAudit?.email ?? samples.get(targetId)?.email ?? targetId,
        source: "live",
        quota: fresh,
      };
      // A previously-started target whose real-time score collapsed to zero is a drifted target:
      // exclude it from this re-rank instead of letting residual fallback resurrect it.
      if (originalPool === "started" && mode !== "cold-idle-reclaim") {
        const physics = scoreQuotaPhysics(
          fresh, current.requiredGroups,
          now(), input.electionInput.kResolver ?? DEFAULT_K_RESOLVER,
        );
        if (physics.score <= 0) {
          replacement = { accountId: targetId, email: replacement.email, source: "skipped", skipReason: "target-freshness-dropped" };
        }
      }
    } else {
      replacement = {
        accountId: targetId,
        email: targetAudit?.email ?? samples.get(targetId)?.email ?? targetId,
        source: "skipped",
        skipReason: "target-verification-unavailable",
      };
      if (input.onVerificationFailure) {
        await Promise.resolve(input.onVerificationFailure(targetId, "target-verification-unavailable")).catch(() => undefined);
      }
    }
    samples.set(targetId, replacement);
    const nextInput: ElectionInput = {
      ...input.electionInput,
      now: now(),
      candidates: [...samples.values()],
      forcedSwitchMode: mode,
      ...(mode === "idle-soft" ? { idleSoftSwitchEligible: true } : {}),
      ...(mode === "cold-idle-reclaim" ? { coldIdleReclaimEligible: true } : {}),
    };
    const next: ElectionDecision = { ...electAccount(nextInput), ...carriedMetadata };
    history.push(next.targetAccountId ?? "none");
    if (next.action !== "switch" || !next.targetAccountId) {
      return { decision: null, attempts: attempt, changed: true, history };
    }
    if (next.targetAccountId === targetId) {
      return { decision: next, attempts: attempt, changed: targetId !== initialTarget, history };
    }
    current = next;
  }
  return { decision: null, attempts: maxAttempts, changed: true, history };
}
