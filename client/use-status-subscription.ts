/**
 * 状态订阅自愈 hook（同类根因根治：守护进程重启 / 插件热升级后 useSubscription 断线不自愈）。
 *
 * 参照 dsh-orchestrator client/settings-screen.tsx 已验证的 subscriptionEpoch + 有界退避模式：
 * - subscription.status 进入 "closed" / "error" 时，按有界退避表（2s/5s/10s）递增 reconnectSeq
 *   触发 useSubscription 重订阅（输入浅比较变化 → 重连）；恢复 "live" 立即清零退避计数。
 * - 退避上限耗尽后不再无限重试；此时监听 useHosts() 中当前 host 恢复 "online" 的上升沿，
 *   或 AppState 回到 "active"，重置退避计数并立即触发一次重连，避免永久僵死。
 * - 契约要求：订阅 input schema 必须允许可选 reconnectSeq（shared/contracts statusUpdates 已对齐）。
 *
 * 返回实时订阅状态，调用方据此决定降级行为（如账号屏的 4 秒兜底轮询：live 立即停止）。
 */
import { useHosts, useSubscription, type PluginSubscriptionState } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";

/** 有界退避表：与 dsh-orchestrator 设置屏同口径；耗尽后等待 host online / AppState active 恢复沿。 */
export const STATUS_SUBSCRIPTION_RECONNECT_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

export function useStatusSubscription<InputSchema extends ZodType, EventSchema extends ZodType>(
  contract: PluginSubscriptionContract<InputSchema, EventSchema>,
  baseInput: ZodInput<InputSchema>,
  onEvent: (event: ZodOutput<EventSchema>) => void,
  hostId: string,
): PluginSubscriptionState {
  const [subscriptionEpoch, setSubscriptionEpoch] = useState(0);
  const attemptsRef = useRef(0);

  // reconnectSeq 变化 → useSubscription 浅比较发现输入变化 → 重订阅。epoch 0 保持原始输入，
  // 与旧客户端行为完全一致（向后兼容）。
  const subscriptionInput = useMemo(
    () => (subscriptionEpoch === 0 ? baseInput : { ...(baseInput as object), reconnectSeq: subscriptionEpoch }),
    [subscriptionEpoch, baseInput],
  );
  const subscription = useSubscription(
    contract,
    // 契约前提：input schema 允许可选 reconnectSeq（statusUpdates 已对齐）。SDK 的 wire 输入
    // 类型对普通对象 schema 即 ZodInput，此处做一次受控转换以穿过泛型条件类型。
    subscriptionInput as unknown as Parameters<typeof useSubscription<InputSchema, EventSchema>>[1],
    onEvent,
  );

  const statusRef = useRef(subscription.status);
  statusRef.current = subscription.status;

  // 有界退避重连：closed/error 时按表递增 reconnectSeq；live 清零；上限耗尽后停表等待恢复沿。
  useEffect(() => {
    if (subscription.status === "live") {
      attemptsRef.current = 0;
      return;
    }
    if (subscription.status !== "closed" && subscription.status !== "error") return;
    if (attemptsRef.current >= STATUS_SUBSCRIPTION_RECONNECT_DELAYS_MS.length) return;
    const delayMs = STATUS_SUBSCRIPTION_RECONNECT_DELAYS_MS[attemptsRef.current]!;
    const timer = setTimeout(() => {
      attemptsRef.current += 1;
      setSubscriptionEpoch((n) => n + 1);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [subscription.status, subscriptionEpoch]);

  // 恢复沿触发的即时重连：仅在确实断线（closed/error）时生效，live 时绝不无谓重订阅。
  const recoverNow = useCallback(() => {
    const status = statusRef.current;
    if (status !== "closed" && status !== "error") return;
    attemptsRef.current = 0;
    setSubscriptionEpoch((n) => n + 1);
  }, []);

  // 当前 host 恢复 online 的上升沿（守护进程重启完成 / 网络恢复）→ 重置退避并立即重连。
  const hosts = useHosts();
  const hostOnline = hosts.some((host) => host.serverId === hostId && host.status === "online");
  const prevHostOnlineRef = useRef(hostOnline);
  useEffect(() => {
    const wasOnline = prevHostOnlineRef.current;
    prevHostOnlineRef.current = hostOnline;
    if (!wasOnline && hostOnline) recoverNow();
  }, [hostOnline, recoverNow]);

  // AppState 回到 active（用户切回应用）→ 同样重置退避并立即重连，兜住 host 状态未变化的场景。
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") recoverNow();
    });
    return () => listener.remove();
  }, [recoverNow]);

  return subscription;
}
