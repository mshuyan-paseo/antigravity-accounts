import type { PluginNotifications } from "@getpaseo/plugin/server";
import { redactPrivateText } from "../shared/private-text-redaction.ts";

export function maskEmail(email: string | null | undefined): string {
  if (!email) return "未知账号";
  const at = email.indexOf("@");
  const local = at > 0 ? email.slice(0, at) : email;
  const domain = at > 0 ? email.slice(at) : "";
  const masked = local.length <= 5 ? local : `${local.slice(0, 3)}***${local.slice(-2)}`;
  return masked + domain;
}

/** Matches an email address inside free text: a local part of visible characters, "@", and a dotted domain. */
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

/**
 * Masks every email address embedded in free text (v0.7.1). Switch failure details carry the
 * excluded and the newly elected account ("… 已排除 a@x.test，改为切换到 b@x.test。"), and a
 * system push must never show an address in clear; the masked form keeps the text readable.
 */
export function maskEmails(text: string): string {
  // 144-A：推送正文也先经共享模块隐藏绝对路径/凭据；邮箱保留用户可读的局部部分打码。
  const safe = redactPrivateText(String(text ?? ""), { mode: "all", redactEmails: false });
  return safe.replace(EMAIL_IN_TEXT, (email) => maskEmail(email));
}

export interface AccountNotifierOptions {
  send: PluginNotifications["send"];
  /** Safe status logging (sent / suppressed / deduplicated / rate_limited / error); never receives credentials. */
  onResult?: (kind: string, status: string, reason?: string) => void;
}

/**
 * User-facing alerts through the official `server.notifications.send` (Paseo's own notification
 * plan and push service; no push tokens are read by this plugin). Keys are stable per episode and
 * the daemon additionally dedups identical keys within 60 s. Episode memory here prevents repeats
 * beyond that window while a condition persists; recovery resets the episode.
 */
export class AccountNotifier {
  readonly #send: PluginNotifications["send"];
  readonly #onResult?: (kind: string, status: string, reason?: string) => void;
  readonly #exhaustedEpisodes = new Map<string, string>();
  readonly #notifiedSwitches = new Set<string>();
  #allUnavailableNotified = false;

  constructor(options: AccountNotifierOptions) {
    this.#send = options.send;
    this.#onResult = options.onResult;
  }

  async #dispatch(kind: string, input: Parameters<PluginNotifications["send"]>[0]): Promise<void> {
    try {
      const result = await this.#send(input);
      // 0.21.3 adds "suppressed" (currently reason "focused"): nothing was raised, but the key
      // stays free. Keep the reason visible in the status log instead of dropping it.
      this.#onResult?.(kind, result.status, result.status === "suppressed" ? result.reason : undefined);
    } catch {
      this.#onResult?.(kind, "error");
    }
  }

  /** One alert per switch transaction (success or wedged recovery), keyed by the transaction id. */
  async notifyAutoSwitchResult(input: {
    txId: string;
    success: boolean;
    priorEmail: string | null;
    targetEmail: string;
    detail?: string;
  }): Promise<void> {
    if (this.#notifiedSwitches.has(input.txId)) return;
    this.#notifiedSwitches.add(input.txId);
    if (this.#notifiedSwitches.size > 64) {
      const oldest = this.#notifiedSwitches.values().next().value;
      if (oldest !== undefined) this.#notifiedSwitches.delete(oldest);
    }
    const title = input.success ? "Antigravity 已自动切换账号" : "Antigravity 自动切号待恢复";
    const body = input.success
      ? `已从 ${maskEmail(input.priorEmail)} 切换到 ${maskEmail(input.targetEmail)}，相关会话已恢复并核对登录。`
      // v0.7.1: the detail is free text from the switch engine and names accounts in clear; a push never may.
      : maskEmails(input.detail || `切换到 ${maskEmail(input.targetEmail)} 未完成，正在自动重试或重新选号。`).slice(0, 500);
    await this.#dispatch("auto-switch", {
      title,
      body,
      key: `agy-switch:${input.txId}`,
      open: { type: "screen", screenId: "accounts" },
    });
  }

  /** One alert per exhaustion episode (account + reset boundary); re-arms after recovery. */
  async notifyQuotaExhausted(input: {
    accountId: string;
    email: string | null;
    resetAt?: number | null;
  }): Promise<void> {
    const episode = input.resetAt ? String(input.resetAt) : "unknown";
    if (this.#exhaustedEpisodes.get(input.accountId) === episode) return;
    this.#exhaustedEpisodes.set(input.accountId, episode);
    const resetText = input.resetAt
      ? `，预计 ${new Date(input.resetAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} 重置`
      : "";
    await this.#dispatch("quota-exhausted", {
      title: "Antigravity 当前账号额度已耗尽",
      body: `${maskEmail(input.email)} 的额度已耗尽${resetText}。可在账号中心查看备用账号或手动切换。`.slice(0, 500),
      key: `agy-exhausted:${input.accountId}:${episode}`,
      open: { type: "screen", screenId: "accounts" },
    });
  }

  resetExhaustion(accountId: string): void {
    this.#exhaustedEpisodes.delete(accountId);
  }

  /** One alert per continuous all-unavailable episode; re-arms once any account becomes eligible. */
  async notifyAllAccountsUnavailable(): Promise<void> {
    if (this.#allUnavailableNotified) return;
    this.#allUnavailableNotified = true;
    await this.#dispatch("all-unavailable", {
      title: "Antigravity 所有账号暂不可用",
      body: "当前没有可用且额度有效的账号，自动切号已暂停。请检查账号授权状态，或等待额度重置后重试。",
      key: "agy-all-unavailable",
      open: { type: "screen", screenId: "accounts" },
    });
  }

  resetAvailability(): void {
    this.#allUnavailableNotified = false;
  }
}
