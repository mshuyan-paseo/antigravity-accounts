import type { PluginNotifications } from "@getpaseo/plugin/server";
import { redactPrivateText } from "../shared/private-text-redaction.ts";

/** fix 224-A / AG-01: domain literals (`alice@[192.168.1.1]`, `bob@[IPv6:…]`) never echo their IP. */
const MASKED_DOMAIN_LITERAL = "[域名已隐藏]";

/**
 * Locates the local-part / domain boundary of one addr-spec. Quoted local parts may contain "@"
 * (and escaped quotes/backslashes): the boundary is the unescaped closing quote's following "@".
 * Every other form (dot-atom, RFC 5322 atext punctuation, EAI) has a single separator "@".
 */
function splitAddress(email: string): { local: string; quoted: boolean; domain: string } {
  let at = -1;
  if (email.startsWith("\"")) {
    let escaped = false;
    for (let i = 1; i < email.length; i += 1) {
      const ch = email[i]!;
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === "\"") {
        if (email[i + 1] === "@") at = i + 1;
        break;
      }
    }
  }
  if (at < 0) at = email.lastIndexOf("@");
  if (at < 0) return { local: email, quoted: false, domain: "" };
  if (at === 0) return { local: "", quoted: false, domain: email };
  const local = email.slice(0, at);
  return {
    local,
    quoted: local.length >= 2 && local.startsWith("\"") && local.endsWith("\""),
    domain: email.slice(at),
  };
}

/**
 * fix 224-A / AG-01: mask a local part of ANY length (code points, so EAI/astral characters are
 * never split): ≤5 keeps only the first character + "***"; longer keeps the existing 3 + "***" + 2.
 * Quoted-string content is masked as the local part itself (quotes are syntax and stay balanced).
 */
function maskLocalPart(local: string): string {
  const chars = Array.from(local);
  if (chars.length === 0) return "***";
  if (chars.length <= 5) return `${chars[0]}***`;
  return `${chars.slice(0, 3).join("")}***${chars.slice(-2).join("")}`;
}

/**
 * Partial masking for one account address shown in a user notification (never whole-address
 * hiding): local parts of every length and every syntax (quoted/escaped, atext punctuation, EAI)
 * are masked; plain domains are preserved for recognizability; domain literals are replaced so no
 * IP is ever printed. Serves both as the single-account formatter and as the per-address
 * replacement callback of the shared master's free-text scanner (fix 224-A / AG-01).
 */
export function maskEmail(email: string | null | undefined): string {
  if (!email) return "未知账号";
  const { local, quoted, domain } = splitAddress(String(email));
  const maskedLocal = quoted ? `"${maskLocalPart(local.slice(1, -1))}"` : maskLocalPart(local);
  if (!domain) return maskedLocal;
  const domainName = domain.startsWith("@") ? domain.slice(1) : domain;
  if (domainName.startsWith("[")) return `${maskedLocal}@${MASKED_DOMAIN_LITERAL}`;
  return `${maskedLocal}@${domainName}`;
}

/**
 * Masks every email address embedded in free text (v0.7.1). Switch failure details carry the
 * excluded and the newly elected account ("… 已排除 a@x.test，改为切换到 b@x.test。"), and a
 * system push must never show an address in clear; the masked form keeps the text readable.
 * fix 224-A / AG-01：自由文本的邮箱识别完全委托共享母版唯一扫描器；每个识别出的完整地址
 * （含引号本地部/转义、atext 标点、EAI、域字面量）恰好回调 maskEmail 一次生成可辨认的部分
 * 打码文本，本地不再保留第二套邮箱正则或后处理。母版在此之后仍照常执行长密钥启发式与截断：
 * 本地部的 `***` 会打断长 run（超长本地部安全），而保留的普通域名中单标签连续 ≥32 字符按
 * 224-M 安全契约回落 `[REDACTED]`，多标签且各标签 <32 的域名完整保留。
 */
export function maskEmails(text: string): string {
  // 144-A：推送正文也先经共享模块隐藏绝对路径/凭据；邮箱按回调返回值部分打码。
  return redactPrivateText(String(text ?? ""), {
    mode: "all",
    redactEmails: true,
    emailPlaceholder: (address) => maskEmail(address),
  });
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
      // fix 224-A / AG-01: a structured account field goes through maskEmail exactly once; only genuine
      // free text goes through maskEmails. Re-scanning the already partial token (`bac***nt@…`) would treat
      // its visible suffix (`nt@…`, length ≤5) as a fresh address and mask it a second time.
      : (input.detail
        ? maskEmails(input.detail)
        : `切换到 ${maskEmail(input.targetEmail)} 未完成，正在自动重试或重新选号。`).slice(0, 500);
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
