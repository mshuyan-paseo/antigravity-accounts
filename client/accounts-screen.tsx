import { displayedUnavailability, safeGoogleAccountUrl } from "../shared/account-health";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ActivityIndicator, AppState, Pressable, StyleSheet, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { control, getSnapshot, statusUpdates, type Account, type OperationInput, type Snapshot } from "../shared/contracts";
import { useStatusSubscription } from "./use-status-subscription";
import {
  accountGridSlots, accountHealthPresentation, accountQuotaRefreshPresentation, accountReadFailurePresentation,
  activeQuotaPresentation, authorizationCompletion,
  credentialAccessNotice,
  extractSafeControlError, formatConsumed, formatRelativeReset, formatRemaining,
  groupAccountQuotaWindows, hostHealthPresentation, isGoogleAuthorizationUrl,
  phaseLabel, quotaAutomationPresentation, quotaRefreshPresentation, remainingPercent, selectNewestSnapshot,
  standbyAccountsForDisplay, weeklyQuotaSummaryPresentation,
  type AccountSortMode, type AuthorizationMode, type WeeklyQuotaSummary,
} from "./view-state";

const noInput = {};

function timeLabel(value: string | null) {
  if (!value) return "未知";
  const ms = Date.parse(value);
  // Epoch 0 marks a stored reading with unknown observation time (never laundered into "now").
  if (!Number.isFinite(ms) || ms <= 0) return "未知";
  return new Date(ms).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function sameEmail(left: string | null | undefined, right: string | null | undefined) {
  return Boolean(left && right && left.toLowerCase() === right.toLowerCase());
}

function operationId() {
  const crypto = (globalThis as { crypto?: { randomUUID?(): string } }).crypto;
  return crypto?.randomUUID?.() ?? `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

type Theme = PluginSurfaceProps["theme"];
type Navigation = PluginSurfaceProps["navigation"];
type Styles = ReturnType<typeof makeStyles>;
type Confirmation = { action: "switch" | "remove"; account: Account } | { action: "enable-auto-switch" | "skip-recovery" };
type Authorization = { epoch: string; operationId: string; url?: string; claim?: string };
type ScreenSection = "accounts" | "sessions";

export function AccountsScreen(props: PluginSurfaceProps) {
  return <HostAccounts key={props.host.id} {...props} mode="screen" />;
}

/**
 * Mobile Settings entry (Settings → Antigravity 账号 / Command Center).
 * The host renders plugin settings screens inside PageLayout, whose ScrollView
 * contentContainerStyle only carries paddingBottom (no flexGrow) and whose
 * content View is auto-height. A nested ScrollView with flex:1 (flexBasis:0)
 * collapses to 0px under Yoga in that auto-height container (L1 white screen,
 * dispatch 82-A). This entry therefore renders a plain auto-height View and
 * lets the host PageLayout own scrolling — same contract as
 * archived-session-cleanup/client/cleanup-screen.tsx. The desktop full-screen
 * route (AccountsScreen above) keeps its own bounded ScrollView. Both entries
 * share HostAccounts: one set of content components and state logic, zero
 * duplication.
 */
export function AccountsSettingsScreen(props: PluginSurfaceProps) {
  return <HostAccounts key={props.host.id} {...props} mode="settings" />;
}

function HostAccounts({ theme, host, layout, navigation, mode = "screen" }: PluginSurfaceProps & { mode?: "screen" | "settings" }) {
  const toast = useToast();
  const readSnapshot = useRpc(getSnapshot);
  const invokeControl = useRpc(control);
  const readRef = useRef(readSnapshot);
  readRef.current = readSnapshot;
  const latest = useRef<Snapshot | null>(null);
  const retiredEpochs = useRef(new Set<string>());
  const alive = useRef(true);
  const reading = useRef(false);
  const sending = useRef(false);
  const lastFeedbackAt = useRef<number>(0);

  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [connectionError, setConnectionError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<OperationInput["action"] | null>(null);
  const pending = pendingAction !== null;
  const [, updateQuotaFeedback] = useReducer((revision: number) => revision + 1, 0);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [authorization, setAuthorization] = useState<Authorization | null>(null);
  const [authorizationMode, setAuthorizationMode] = useState<AuthorizationMode>("callback");
  const [completionKey, setCompletionKey] = useState<string | null>(null);
  const [openedAuthorizationKey, setOpenedAuthorizationKey] = useState<string | null>(null);
  const completion = useRef<string | null>(null);
  const [code, setCode] = useState("");
  const scroll = useRef<NativeScrollView>(null);
  const [section, setSection] = useState<ScreenSection>("accounts");
  const [sortMode, setSortMode] = useState<AccountSortMode>("default");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [width, setWidth] = useState(0);

  const native = layout.platform === "ios" || layout.platform === "android";
  const compact = layout.compact || (width > 0 ? width < 780 : native);
  const styles = useMemo(() => makeStyles(theme, compact), [theme, compact]);

  const applySnapshot = useCallback((next: Snapshot, requestEpoch?: string | null) => {
    if (!alive.current) return;
    const current = latest.current;
    const accepted = selectNewestSnapshot(current, next, {
      requestEpoch, retiredEpochs: retiredEpochs.current,
    });
    if (accepted === current) return;
    if (current && current.epoch !== accepted.epoch) retiredEpochs.current.add(current.epoch);
    latest.current = accepted;
    setSnapshot(accepted);
  }, []);

  const read = useCallback(async () => {
    if (!alive.current || reading.current) return;
    reading.current = true;
    const startEpoch = latest.current?.epoch ?? null;
    try {
      const next = await readRef.current(noInput);
      if (alive.current) {
        applySnapshot(next, startEpoch);
        setConnectionError(false);
      }
    } catch {
      if (alive.current) setConnectionError(true);
    } finally {
      reading.current = false;
    }
  }, [applySnapshot]);

  // 断线自愈订阅：closed/error 按有界退避重连，host online / AppState active 恢复沿重置退避。
  const subscription = useStatusSubscription(statusUpdates, noInput, (next) => {
    applySnapshot(next);
    if (alive.current) setConnectionError(false);
  }, host.id);

  useEffect(() => {
    alive.current = true;
    void read();
    const foreground = AppState.addEventListener("change", (state) => {
      if (state === "active") void read();
    });
    return () => {
      alive.current = false;
      foreground.remove();
    };
  }, [read]);

  // 4 秒兜底轮询仅在非 live 时运行；订阅恢复 live 的瞬间 effect 重跑并清理 interval，立即停轮询。
  useEffect(() => {
    if (subscription.status === "live") return;
    const timer = setInterval(() => { void read(); }, 4000);
    return () => clearInterval(timer);
  }, [read, subscription.status]);

  const ownsAuthorization = authorization !== null && snapshot?.phase === "authorizing" &&
    snapshot.epoch === authorization.epoch && snapshot.operationId === authorization.operationId;
  const authorizationKey = authorization ? `${authorization.epoch}:${authorization.operationId}` : null;
  const completingAuthorization = authorizationKey !== null && authorizationKey === completionKey;
  const openedAuthorizationPage = authorizationKey !== null && authorizationKey === openedAuthorizationKey;

  useEffect(() => {
    if (authorization && !ownsAuthorization) {
      setAuthorization(null);
      setCode("");
      completion.current = null;
      setCompletionKey(null);
      setOpenedAuthorizationKey(null);
    }
  }, [authorization, ownsAuthorization]);

  async function run(input: OperationInput) {
    if (!alive.current || sending.current) return;
    sending.current = true;
    setPendingAction(input.action);
    setActionError(null);
    if (compact && (input.action === "authorize" || input.action === "switch")) {
      scroll.current?.scrollTo({ y: 0, animated: true });
    }
    const startEpoch = latest.current?.epoch ?? null;
    try {
      const reply = await invokeControl({ ...input, operationId: input.operationId ?? operationId() });
      if (!alive.current) return;
      applySnapshot(reply.snapshot, startEpoch);
      setConnectionError(false);
      if (input.action === "complete-authorization" || input.action === "submit-authorization") {
        // Only a confirmed success consumes the typed callback link / authorization code.
        setCode("");
      }
      if (input.action === "set-auto-switch") {
        toast.show(input.enabled ? "已开启自动切号" : "已关闭自动切号", { variant: "info" });
      } else if (input.action === "set-auto-continue") {
        toast.show(input.enabled ? "已开启生成错误自动续跑" : "已关闭生成错误自动续跑", { variant: "info" });
      } else if (input.action === "set-cold-idle-reclaim") {
        toast.show(input.enabled ? "已开启冷缓存空闲归位" : "已关闭冷缓存空闲归位", { variant: "info" });
      } else if (input.action === "cancel") {
        toast.show("已请求取消切换", { variant: "info" });
      } else if (input.action === "retry-resume") {
        // R263/R1-S4: never claim a retry was triggered when only gateUndeliverable manual rows remain.
        if ((reply.retriedCount ?? 0) > 0) toast.show("已触发补发续跑", { variant: "info" });
      } else if (input.action === "remove") {
        toast.show("已移除该账号授权", { variant: "success" });
      } else if (input.action === "skip-recovery") {
        toast.show("已跳过异常会话并解除发送锁定", { variant: "success" });
      } else if (input.action === "reload-session") {
        toast.show("已重新加载该会话", { variant: "success" });
      }
      if (input.action === "authorize" && reply.snapshot.operationId &&
          latest.current?.epoch === reply.snapshot.epoch &&
          latest.current.operationId === reply.snapshot.operationId &&
          latest.current.phase === "authorizing") {
        const url = reply.authorizationUrl;
        setAuthorizationMode(native || compact ? "code" : "callback");
        // A new authorization session starts clean: no stale code, completion lock or opened-page flag.
        completion.current = null;
        setCompletionKey(null);
        setOpenedAuthorizationKey(null);
        setCode("");
        setAuthorization({
          epoch: reply.snapshot.epoch, operationId: reply.snapshot.operationId,
          url: url && isGoogleAuthorizationUrl(url) ? url : undefined,
          ...(reply.authorizationClaim ? { claim: reply.authorizationClaim } : {}),
        });
        if (url && !isGoogleAuthorizationUrl(url)) setActionError("未能验证 Google 授权地址，请取消后重试。");
      }
    } catch (error) {
      if (alive.current) {
        const isAuthorizationCompletion = input.action === "complete-authorization" || input.action === "submit-authorization";
        if (isAuthorizationCompletion) {
          // The server keeps the authorization session alive on retryable failures (keepForRetry),
          // so release the completion lock immediately: the refreshed snapshot decides whether the
          // user can submit again (still authorizing) or returns to idle (authorization cleared).
          completion.current = null;
          setCompletionKey(null);
        }
        const message = extractSafeControlError(error, isAuthorizationCompletion);
        setActionError(message);
        toast.error(message);
        await read();
      }
    } finally {
      sending.current = false;
      if (alive.current) setPendingAction(null);
    }
  }

  function finishAuthorization() {
    if (!authorization || !authorizationKey || !ownsAuthorization || connectionError || sending.current ||
        completion.current === authorizationKey || (authorizationMode === "callback" && !openedAuthorizationPage)) return;
    const input = authorizationCompletion(authorizationMode, authorization, code);
    if (!input) return;
    completion.current = authorizationKey;
    setCompletionKey(authorizationKey);
    // Keep `code` until the submission resolves (or the session is cancelled / replaced),
    // so a retryable failure can be re-submitted without re-typing the callback link / code.
    void run(input);
  }

  function openAuthorizationPage() {
    if (!authorization?.url || !authorizationKey || !ownsAuthorization) return;
    const key = authorizationKey;
    void openExternalUrl(authorization.url).then(() => {
      if (alive.current) setOpenedAuthorizationKey(key);
    }, () => {
      if (alive.current) setActionError("无法打开 Google 授权页，请重试。");
    });
  }

  function handleCopyEmail(email: string) {
    void copyText(email).then(
      () => toast.show(`已复制 ${email}`, { variant: "success", durationMs: 2200 }),
      () => toast.error("复制邮箱失败"),
    );
  }

  const now = Date.now();
  const stable = snapshot !== null && ["idle", "ready", "canceled", "external-login"].includes(snapshot.phase);
  const unavailable = snapshot?.phase === "unavailable";
  const canManage = stable && !connectionError && !pending;
  const canSwitch = !pending && !connectionError
    && Boolean(snapshot?.switchAllowed ?? (canManage && snapshot?.runtimeManaged && snapshot.ready));
  const hasVerifiedDrift = Boolean(snapshot?.activeEmail && (["external-login", "recovery"].includes(snapshot.phase)
    || snapshot.sessions.some(session => session.phase !== "closed" && session.accountEmail
      && !sameEmail(snapshot.activeEmail, session.accountEmail))));
  const operationBusy = snapshot !== null && ["waiting", "draining", "switching", "reloading", "resuming", "restoring", "authorizing", "timed-out"].includes(snapshot.phase);

  const quotaRefresh = quotaRefreshPresentation(snapshot?.quotaRefresh, now, {
    disconnected: connectionError, requesting: pendingAction === "refresh" || pendingAction === "recheck", accounts: snapshot?.accounts,
  });
  const quotaFeedbackExpiresAt = quotaRefresh.feedback?.expiresAt;
  useEffect(() => {
    if (quotaFeedbackExpiresAt === undefined) return;
    const timeout = setTimeout(updateQuotaFeedback, Math.max(0, quotaFeedbackExpiresAt - Date.now()) + 1);
    return () => clearTimeout(timeout);
  }, [quotaFeedbackExpiresAt]);

  useEffect(() => {
    const reqAt = snapshot?.quotaRefresh?.requestedAt;
    if (!quotaRefresh.feedback || !reqAt || lastFeedbackAt.current === reqAt) return;
    lastFeedbackAt.current = reqAt;
    toast.show(quotaRefresh.feedback.message, {
      variant: quotaRefresh.feedback.status === "failed" ? "error"
        : quotaRefresh.feedback.status === "partial" ? "warning" : "success",
      durationMs: 2600,
    });
  }, [quotaRefresh.feedback, snapshot?.quotaRefresh?.requestedAt, toast]);

  const quotaSuspended = operationBusy || (snapshot !== null && ["recovery", "external-login"].includes(snapshot.phase));
  const quotaMonitor = snapshot && activeQuotaPresentation(snapshot, {
    disconnected: connectionError, suspended: quotaSuspended,
  });
  const weeklySummary = snapshot && weeklyQuotaSummaryPresentation(snapshot, now, {
    disconnected: connectionError, suspended: quotaSuspended,
  });
  const quotaAutomation = snapshot && quotaAutomationPresentation(snapshot, { disconnected: connectionError, pending });
  const hostDegraded = snapshot ? hostHealthPresentation(snapshot) : undefined;
  const credentialNotice = snapshot ? credentialAccessNotice(snapshot) : undefined;

  const activeAccount = useMemo(() => {
    if (!snapshot?.activeEmail) return undefined;
    return snapshot.accounts.find((a) => sameEmail(a.email, snapshot.activeEmail));
  }, [snapshot?.accounts, snapshot?.activeEmail]);

  // `now` is Date.now() recomputed on every render, so a useMemo keyed on it never caches.
  // The sort is cheap (a handful of accounts); compute it directly instead of a pointless memo.
  const standbyAccounts = snapshot
    ? standbyAccountsForDisplay(snapshot.accounts, snapshot.activeEmail, sortMode, now)
    : [];

  const attentionSessionCount = useMemo(
    () => snapshot?.sessions.filter((s) => s.phase === "error" || s.needsUserCheck || Boolean(s.attention)).length ?? 0,
    [snapshot?.sessions],
  );

  const selectedAccount = confirmation && "account" in confirmation
    ? snapshot?.accounts.find((account) => account.id === confirmation.account.id && account.email === confirmation.account.email)
    : undefined;
  const selectedAccountActive = Boolean(selectedAccount && snapshot && sameEmail(snapshot.activeEmail, selectedAccount.email));
  const canConfirm = confirmation?.action === "skip-recovery"
    ? Boolean(snapshot?.phase === "recovery" && snapshot.skipRecoveryAllowed && !pending && !connectionError)
    : confirmation?.action === "enable-auto-switch"
    ? Boolean(quotaAutomation?.canToggle && !quotaAutomation.enabled)
    : Boolean(selectedAccount && (confirmation?.action === "switch"
      ? canSwitch && !displayedUnavailability(selectedAccount) && (!selectedAccountActive || hasVerifiedDrift)
      : canManage && !selectedAccountActive));

  function confirm() {
    if (!confirmation || !canConfirm) return;
    const input: OperationInput = "account" in confirmation
      ? { action: confirmation.action, accountId: confirmation.account.id }
      : confirmation.action === "enable-auto-switch" ? { action: "set-auto-switch", enabled: true }
      : confirmation.action === "skip-recovery" ? { action: "skip-recovery", operationId: snapshot?.operationId ?? undefined }
      : { action: confirmation.action };
    setConfirmation(null);
    void run(input);
  }

  const showBanner = Boolean(
    snapshot && (
      connectionError || actionError || unavailable || !snapshot.runtimeManaged ||
      operationBusy || snapshot.phase === "recovery" || snapshot.phase === "external-login" ||
      Boolean(snapshot.persistenceNotice) || Boolean(snapshot.ledgerWarning)
    ),
  );

  const headerDotColor = !snapshot || connectionError ? theme.colors.foregroundMuted
    : unavailable || snapshot.phase === "recovery" ? theme.colors.statusDanger
    : !snapshot.runtimeManaged || snapshot.phase === "external-login" ? theme.colors.statusWarning
    : operationBusy ? theme.colors.accent
    : theme.colors.statusSuccess;

  const headerBadgeText = !snapshot ? "读取中"
    : connectionError ? "离线"
    : !snapshot.runtimeManaged ? "未接入"
    : phaseLabel(snapshot.phase);

  const body = (
    <>
      <View style={styles.content}>
        {/* Top Bar */}
        <View style={styles.topBar}>
          <View style={styles.titleBlock}>
            <View style={styles.titleRow}>
              <View style={styles.titleIconWrap}>
                <Icon name="KeyRound" size={18} color={theme.colors.accent} />
              </View>
              <Text accessibilityRole="header" style={styles.title}>Antigravity 账号</Text>
              <View style={styles.hostPill}>
                <Text style={styles.hostPillText}>{host.label}</Text>
              </View>
              <View style={styles.liveBadge}>
                <View style={[styles.dot, { backgroundColor: headerDotColor }]} />
                <Text style={styles.liveBadgeText}>{headerBadgeText}</Text>
              </View>
            </View>
            {quotaRefresh.progress && <Text accessibilityLiveRegion="polite" style={styles.muted}>{quotaRefresh.progress}</Text>}
          </View>
          <View style={styles.actions}>
            <Action styles={styles} theme={theme} icon="RefreshCw" label={quotaRefresh.refreshing ? "刷新中" : "刷新额度"}
              busy={quotaRefresh.refreshing} disabled={pending || !snapshot || operationBusy || connectionError || quotaRefresh.refreshing}
              onPress={() => void run({ action: "refresh" })} />
            <Action styles={styles} theme={theme} icon="Plus" label="添加账号" primary disabled={!canManage}
              onPress={() => void run({ action: "authorize" })} />
          </View>
        </View>

        {connectionError && (
          <View style={[styles.banner, styles.bannerWarning]} accessibilityLiveRegion="polite">
            <View style={styles.bannerBody}>
              <Icon name="WifiOff" size={16} color={theme.colors.statusWarning} />
              <Text style={[styles.body, styles.bannerText]}>{snapshot ? "暂时无法同步主机，当前展示最近缓存。" : "无法读取主机状态，请检查本机服务。"}</Text>
            </View>
            <Action styles={styles} theme={theme} icon="RotateCw" label="重新连接" onPress={() => void read()} />
          </View>
        )}

        {actionError && (
          <View style={[styles.banner, styles.bannerDanger]} accessibilityLiveRegion="polite">
            <View style={styles.bannerBody}>
              <Icon name="AlertCircle" size={16} color={theme.colors.statusDanger} />
              <Text style={[styles.body, styles.dangerText, styles.bannerText]}>{actionError}</Text>
            </View>
          </View>
        )}

        {snapshot?.persistenceNotice && (
          <View testID="persistence-notice" style={[styles.banner, snapshot.persistenceNotice.kind === "not-started" ? styles.bannerDanger : styles.bannerWarning]} accessibilityLiveRegion="polite">
            <View style={styles.bannerBody}>
              <Icon name="AlertCircle" size={16} color={snapshot.persistenceNotice.kind === "not-started" ? theme.colors.statusDanger : theme.colors.statusWarning} />
              <View style={styles.bannerCopy}>
                <Text style={[styles.body, styles.bannerText, snapshot.persistenceNotice.kind === "not-started" ? styles.dangerText : undefined]}>{snapshot.persistenceNotice.message}</Text>
              </View>
            </View>
          </View>
        )}

        {snapshot?.ledgerWarning && (
          <View testID="ledger-warning" style={[styles.banner, styles.bannerWarning]} accessibilityLiveRegion="polite">
            <View style={styles.bannerBody}>
              <Icon name="AlertCircle" size={16} color={theme.colors.statusWarning} />
              <View style={styles.bannerCopy}>
                <Text style={[styles.body, styles.bannerText]}>{snapshot.ledgerWarning}</Text>
              </View>
            </View>
          </View>
        )}

        {credentialNotice && (
          <View testID="credential-access-notice" style={[styles.banner, styles.bannerWarning]} accessibilityLiveRegion="polite">
            <View style={styles.bannerBody}>
              <Icon name="KeyRound" size={16} color={theme.colors.statusWarning} />
              <View style={styles.bannerCopy}>
                <Text style={[styles.body, styles.bannerText]}>{credentialNotice.message}</Text>
              </View>
            </View>
          </View>
        )}

        {!snapshot && !connectionError && (
          <View style={styles.loadingCard}>
            <ActivityIndicator color={theme.colors.accent} />
            <Text style={styles.muted}>正在读取本机账号与额度状态...</Text>
          </View>
        )}

        {snapshot && (
          <>
            {showBanner && !connectionError && (
              <View style={[
                styles.banner,
                snapshot.phase === "recovery" || unavailable ? styles.bannerDanger
                  : !snapshot.runtimeManaged || snapshot.phase === "external-login" ? styles.bannerWarning
                  : styles.bannerAccent,
              ]} accessibilityLiveRegion="polite">
                <View style={styles.bannerBody}>
                  {operationBusy && snapshot.phase !== "timed-out"
                    ? <ActivityIndicator size="small" color={theme.colors.accent} />
                    : <Icon name={snapshot.phase === "recovery" || unavailable ? "AlertTriangle" : "Info"} size={16}
                        color={snapshot.phase === "recovery" || unavailable ? theme.colors.statusDanger : theme.colors.accent} />}
                  <View style={styles.bannerCopy}>
                    <Text style={styles.bannerTitle}>
                      {phaseLabel(snapshot.phase)}
                      {snapshot.targetEmail ? ` → ${snapshot.targetEmail}` : ""}
                    </Text>
                    {snapshot.message !== "" && <Text style={styles.muted}>{snapshot.message}</Text>}
                  </View>
                </View>
                <View style={styles.actions}>
                  {(snapshot.cancelAllowed ?? (snapshot.phase === "waiting" || snapshot.phase === "draining")) && (
                    <Action styles={styles} theme={theme} icon="X" label="取消切换" disabled={pending || connectionError}
                      onPress={() => void run({ action: "cancel", operationId: snapshot.operationId ?? undefined })} />
                  )}
                  {snapshot.phase === "recovery" && (
                    <Action styles={styles} theme={theme} icon="RotateCw" label="重试恢复" primary disabled={pending || connectionError}
                      onPress={() => void run({ action: "retry", operationId: snapshot.operationId ?? undefined })} />
                  )}
                  {snapshot.phase === "recovery" && snapshot.skipRecoveryAllowed && (
                    <Action styles={styles} theme={theme} icon="AlertTriangle" label="跳过异常并解锁" disabled={pending || connectionError}
                      onPress={() => setConfirmation({ action: "skip-recovery" })} />
                  )}
                  {unavailable && (
                    <Action styles={styles} theme={theme} icon="RefreshCw" label="重新检查" disabled={pending || quotaRefresh.refreshing}
                      onPress={() => void run({ action: "refresh" })} />
                  )}
                </View>
              </View>
            )}

            {hostDegraded && !connectionError && (
              <View style={[styles.banner, styles.bannerWarning]} accessibilityLiveRegion="polite">
                <View style={styles.bannerBody}>
                  <Icon name="ServerCrash" size={16} color={theme.colors.statusWarning} />
                  <View style={styles.bannerCopy}>
                    <Text style={styles.bannerTitle}>{hostDegraded.title}</Text>
                    <Text style={styles.muted}>{hostDegraded.detail}</Text>
                    <Text style={styles.muted}>服务端错误日志（脱敏尾部）：</Text>
                    {hostDegraded.errorLogPresent ? (
                      hostDegraded.errorLogLines.length > 0 ? hostDegraded.errorLogLines.map((line, index) => (
                        <Text key={index} selectable style={styles.muted}>{line}</Text>
                      )) : <Text style={styles.muted}>（日志为空）</Text>
                    ) : (
                      <Text style={styles.muted}>无</Text>
                    )}
                  </View>
                </View>
              </View>
            )}

            {snapshot.phase === "authorizing" && (
              <View style={[styles.card, styles.authCard]}>
                <View style={styles.cardHeader}>
                  <View style={styles.cardTitleGroup}>
                    <Icon name="ShieldCheck" size={17} color={theme.colors.accent} />
                    <Text accessibilityRole="header" style={styles.cardTitle}>Google 账号授权</Text>
                  </View>
                </View>
                {ownsAuthorization && authorization ? (
                  <>
                    {authorization.url && (
                      <Action styles={styles} theme={theme} icon="ExternalLink" label="打开 Google 授权页"
                        disabled={pending || completingAuthorization} onPress={openAuthorizationPage} />
                    )}
                    {completingAuthorization ? (
                      <>
                        <Text style={styles.body} accessibilityLiveRegion="polite">正在核对这次授权结果，确认前无需重复提交。</Text>
                        <View style={styles.actions}>
                          <Action styles={styles} theme={theme} icon="RefreshCw" label="重新检查授权状态" onPress={() => void read()} />
                          <Action styles={styles} theme={theme} label="取消授权" disabled={pending || connectionError || !authorization.claim}
                            onPress={() => {
                              completion.current = null;
                              setCompletionKey(null);
                              setCode("");
                              void run({
                                action: "cancel-authorization",
                                operationId: authorization.operationId,
                                authorizationClaim: authorization.claim,
                              });
                            }} />
                        </View>
                      </>
                    ) : (
                      <>
                        <Text style={styles.muted}>
                          {authorizationMode === "callback"
                            ? "浏览器显示授权完成后，点击下方确认即可。"
                            : "完成 Google 授权后若无法自动回调，请复制地址栏完整链接或授权码粘贴到下方。"}
                        </Text>
                        {authorizationMode === "code" && (
                          <TextInput value={code} onChangeText={setCode} accessibilityLabel="回调地址或授权码" placeholder="粘贴回调地址或授权码"
                            placeholderTextColor={theme.colors.foregroundMuted} style={styles.input} autoCapitalize="none"
                            autoCorrect={false} spellCheck={false} autoComplete="off" textContentType="none" importantForAutofill="no"
                            secureTextEntry maxLength={4096} returnKeyType="done" onSubmitEditing={finishAuthorization}
                            editable={!pending && Boolean(authorization.claim)} />
                        )}
                        <View style={styles.actions}>
                          <Action styles={styles} theme={theme} icon="Check"
                            label={authorizationMode === "callback" ? "我已完成授权" : "提交授权结果"}
                            primary disabled={pending || connectionError || !authorization.claim ||
                              (authorizationMode === "code" ? !code.trim() : !openedAuthorizationPage)}
                            onPress={finishAuthorization} />
                          {!native && (
                            <Action styles={styles} theme={theme}
                              label={authorizationMode === "callback" ? "改为粘贴链接/授权码" : "改用浏览器回调"}
                              disabled={pending} onPress={() => {
                                setCode("");
                                setAuthorizationMode(authorizationMode === "callback" ? "code" : "callback");
                              }} />
                          )}
                          <Action styles={styles} theme={theme} label="取消授权" disabled={pending || connectionError || !authorization.claim}
                            onPress={() => {
                              setCode("");
                              void run({
                                action: "cancel-authorization",
                                operationId: authorization.operationId,
                                authorizationClaim: authorization.claim,
                              });
                            }} />
                        </View>
                      </>
                    )}
                  </>
                ) : (
                  <Text style={styles.body}>请在发起授权的窗口完成授权，完成后状态会自动更新。</Text>
                )}
              </View>
            )}

            {/* Unified Segmented Tabs */}
            <View accessibilityRole="tablist" style={styles.tabs}>
              <Pressable accessibilityRole="tab" aria-selected={section === "accounts"}
                onPress={() => setSection("accounts")}
                style={({ pressed }) => [styles.tab, section === "accounts" && styles.tabActive, pressed && styles.pressed]}>
                <Icon name="Layers" size={14} color={section === "accounts" ? theme.colors.accentForeground : theme.colors.foregroundMuted} />
                <Text style={[styles.tabText, section === "accounts" && styles.tabTextActive]}>
                  账号总览 ({snapshot.accounts.length})
                </Text>
              </Pressable>
              <Pressable accessibilityRole="tab" aria-selected={section === "sessions"}
                onPress={() => setSection("sessions")}
                style={({ pressed }) => [styles.tab, section === "sessions" && styles.tabActive, pressed && styles.pressed]}>
                <Icon name="Terminal" size={14} color={section === "sessions" ? theme.colors.accentForeground : theme.colors.foregroundMuted} />
                <Text style={[styles.tabText, section === "sessions" && styles.tabTextActive]}>
                  会话状态 ({snapshot.sessions.length})
                </Text>
                {attentionSessionCount > 0 && (
                  <View style={[styles.countPill, section === "sessions" ? styles.countPillOnAccent : styles.countPillDanger]}>
                    <Text style={[styles.countPillText, section === "sessions" ? { color: theme.colors.accent } : null]}>
                      {attentionSessionCount} 需关注
                    </Text>
                  </View>
                )}
              </Pressable>
            </View>

            {section === "accounts" ? (
              <>
                {/* Top 2-Column Bento Hero */}
                <View style={styles.bentoRow}>
                  <ActiveHeroCard
                    styles={styles}
                    theme={theme}
                    now={now}
                    activeEmail={snapshot.activeEmail}
                    activeAccount={activeAccount}
                    monitor={quotaMonitor}
                    automation={quotaAutomation}
                    activeRefresh={!connectionError && activeAccount ? accountQuotaRefreshPresentation(activeAccount, snapshot.quotaRefresh, now) : undefined}
                    canManage={canManage}
                    canSwitch={canSwitch}
                    hasVerifiedDrift={hasVerifiedDrift}
                    onCopyEmail={handleCopyEmail}
                    onToggleAuto={() => {
                      if (!quotaAutomation?.canToggle) return;
                      if (quotaAutomation.enabled) void run({ action: "set-auto-switch", enabled: false });
                      else setConfirmation({ action: "enable-auto-switch" });
                    }}
                    autoContinue={snapshot.autoContinue}
                    onToggleAutoContinue={() => {
                      void run({ action: "set-auto-continue", enabled: !(snapshot.autoContinue?.enabled ?? true) });
                    }}
                    coldIdleReclaimEnabled={snapshot.coldIdleReclaimEnabled ?? true}
                    onToggleColdIdleReclaim={() => {
                      void run({ action: "set-cold-idle-reclaim", enabled: !(snapshot.coldIdleReclaimEnabled ?? true) });
                    }}
                    onAuthorize={() => { if (activeAccount) void run({ action: "authorize", accountId: activeAccount.id }); }}
                    onRecheck={() => { if (activeAccount && !quotaRefresh.refreshing) void run({ action: "recheck", accountId: activeAccount.id }); }}
                    recheckDisabled={quotaRefresh.refreshing}
                    onSwitch={() => { if (activeAccount) setConfirmation({ action: "switch", account: activeAccount }); }}
                  />
                  {weeklySummary && (
                    <WeeklySummaryHeroCard
                      styles={styles}
                      theme={theme}
                      summary={weeklySummary}
                      automation={quotaAutomation}
                    />
                  )}
                </View>

                {/* Accounts Section Toolbar */}
                <View style={styles.sectionToolbar}>
                  <Text accessibilityRole="header" style={styles.sectionHeading}>
                    {activeAccount ? `备用账号 (${standbyAccounts.length})` : `全部账号 (${snapshot.accounts.length})`}
                  </Text>
                  <View style={styles.sortGroup}>
                    {([
                      { id: "default", label: "默认" },
                      { id: "remaining", label: "剩余优先" },
                      { id: "reset", label: "最早重置" },
                    ] as const).map((item) => {
                      const active = sortMode === item.id;
                      return (
                        <Pressable key={item.id} onPress={() => setSortMode(item.id)}
                          style={({ pressed }) => [styles.sortPill, active && styles.sortPillActive, pressed && styles.pressed]}>
                          <Text style={[styles.sortText, active && styles.sortTextActive]}>{item.label}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                {standbyAccounts.length === 0 ? (
                  <View style={styles.card}>
                    <Text style={styles.muted}>
                      {activeAccount ? "当前暂无其他备用账号，可点击右上角「添加账号」。" : "当前还没有保存的 Antigravity 账号，点击右上角「添加账号」开始授权。"}
                    </Text>
                  </View>
                ) : (
                  <View style={styles.grid}>
                    {accountGridSlots(standbyAccounts, compact).map((account) => account === null ? (
                      <View key="empty-desktop-column" style={[styles.accountCard, styles.emptyAccountSlot]}
                        pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
                    ) : (
                      <CompactAccountCard
                        key={account.id}
                        styles={styles}
                        theme={theme}
                        now={now}
                        account={account}
                        active={sameEmail(snapshot.activeEmail, account.email)}
                        isNextCandidate={Boolean(
                          !sameEmail(snapshot.activeEmail, account.email) &&
                          quotaAutomation?.nextCandidateAccountId === account.id,
                        )}
                        liveGroups={sameEmail(snapshot.activeEmail, account.email) && quotaMonitor?.state === "ready"
                          ? quotaMonitor.report.groups : undefined}
                        refresh={connectionError ? undefined : accountQuotaRefreshPresentation(account, snapshot.quotaRefresh, now)}
                        canManage={canManage}
                        canSwitch={canSwitch}
                        hasVerifiedDrift={hasVerifiedDrift}
                        onCopyEmail={handleCopyEmail}
                        onSwitch={() => setConfirmation({ action: "switch", account })}
                        onRemove={() => setConfirmation({ action: "remove", account })}
                        onAuthorize={() => void run({ action: "authorize", accountId: account.id })}
                        onRecheck={() => { if (!quotaRefresh.refreshing) void run({ action: "recheck", accountId: account.id }); }}
                        recheckDisabled={quotaRefresh.refreshing}
                      />
                    ))}
                  </View>
                )}

                {/* Collapsible Low-Frequency Settings */}
                <View style={styles.advancedBox}>
                  <Pressable onPress={() => setShowAdvanced((v) => !v)} style={styles.advancedToggle}>
                    <View style={styles.cardTitleGroup}>
                      <Icon name={showAdvanced ? "ChevronDown" : "ChevronRight"} size={15} color={theme.colors.foregroundMuted} />
                      <Text style={styles.muted}>高级设置与本机接管详情</Text>
                    </View>
                    <Text style={styles.muted}>{snapshot.runtimeManaged ? "已接管" : "官方直连"}</Text>
                  </Pressable>
                  {showAdvanced && (
                    <View style={styles.advancedBody}>
                      <Text style={styles.muted}>状态：{phaseLabel(snapshot.phase)} · {snapshot.message}</Text>
                      <Text style={styles.muted}>
                        启动方式：官方 agent.open.before 启动包装（wrap）。插件运行时自动接管内置 antigravity 会话，无需手动接入；停用本插件即恢复官方直连。
                      </Text>
                    </View>
                  )}
                </View>
              </>
            ) : (
              <SessionsPanel
                styles={styles}
                theme={theme}
                sessions={snapshot.sessions}
                pending={pending}
                connectionError={connectionError}
                hostId={host.id}
                navigation={navigation}
                onRetryResume={(agentId) => void run({ action: "retry-resume", agentId })}
                onReloadSession={(agentId) => void run({ action: "reload-session", agentId })}
              />
            )}
          </>
        )}
      </View>

      <Modal open={confirmation !== null}
        title={
          confirmation?.action === "enable-auto-switch" ? "启用自动切换账号"
            : confirmation?.action === "remove" ? "移除账号授权"
            : confirmation?.action === "skip-recovery" ? "跳过异常会话并解锁"
            : "确认切换账号"
        }
        onOpenChange={(open) => { if (!open) setConfirmation(null); }}>
        <Modal.Content>
          {confirmation?.action === "enable-auto-switch" && (
            <Text style={styles.body}>
对当前主机生效（桌面和手机共用）。低额度（≤ 10%）后台预热备用账号；所有会话空闲且统一剩余续航 ≤ 5% 时在回合间隙静默预切；长时间无真实对话时仅在备用账号续航明显更优且不会抢占未开封新号的前提下静默归位；耗尽（0%）或明确限额时立即切至最优备用账号。切号期间最多等待 5 秒后中止未完成回合，切号失败时不回滚原账号（自动重试或排除故障目标重新选号），在新账号就绪后自动续跑。
            </Text>
          )}
          {confirmation?.action === "switch" && (
            <>
              <Text selectable style={styles.cardTitle}>{confirmation.account.email}</Text>
              <Text style={styles.body}>切换开始后，运行中的回合最多一起等待 5 秒后中止并切换，原会话会自动恢复并在新账号下接续执行。</Text>
            </>
          )}
          {confirmation?.action === "remove" && (
            <>
              <Text selectable style={styles.cardTitle}>{confirmation.account.email}</Text>
              <Text style={styles.body}>确认从本机账号中心移除这个已保存的授权。</Text>
            </>
          )}
          {confirmation?.action === "skip-recovery" && (
            <Text style={styles.body}>
              将跳过当前未通过核验的异常会话并解除本机消息发送锁定。正常会话会继续使用新账号，被跳过的会话需你稍后修复工作目录、重启或归档。
            </Text>
          )}
          <View style={styles.actions}>
            <Action styles={styles} theme={theme} label="取消" onPress={() => setConfirmation(null)} />
            <Action styles={styles} theme={theme}
              label={confirmation?.action === "enable-auto-switch" ? "确认启用" : confirmation?.action === "remove" ? "确认移除" : confirmation?.action === "switch" ? "确认切换" : confirmation?.action === "skip-recovery" ? "确认跳过并解锁" : "确认"}
              primary disabled={!canConfirm} onPress={confirm} />
          </View>
        </Modal.Content>
      </Modal>
    </>
  );

  if (mode === "settings") {
    // Auto-height root: the host PageLayout's ScrollView owns scrolling. The
    // scroll ref stays null in this mode, so run()'s scrollTo is a safe no-op.
    return (
      <View style={[styles.settingsScreen, styles.scroll]}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
        {body}
      </View>
    );
  }
  return (
    <ScrollView ref={scroll} style={styles.screen} contentContainerStyle={styles.scroll}
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets={layout.platform === "ios"}>
      {body}
    </ScrollView>
  );
}

function AccountHealthNotice({
  styles, theme, now, health, canManage, recheckDisabled, onRecheck, onAuthorize,
}: {
  styles: Styles; theme: Theme; now: number; health: NonNullable<ReturnType<typeof accountHealthPresentation>>;
  canManage: boolean; recheckDisabled: boolean; onRecheck(): void; onAuthorize(): void;
}) {
  const toast = useToast();
  const actionUrl = safeGoogleAccountUrl(health.actionUrl);
  const withLink = (copy: boolean) => {
    if (!actionUrl) return;
    const action = copy ? copyText(actionUrl) : openExternalUrl(actionUrl);
    void action.then(() => {
      if (copy) toast.show("已复制链接", { variant: "success", durationMs: 2200 });
    }, () => toast.error(copy ? "复制链接失败" : "无法打开 Google 页面"));
  };
  return (
    <View style={styles.monitorFallback}>
      <View style={styles.pillRow}>
        <View style={[styles.badgePill, styles.badgePillDanger]}>
          <Text style={styles.badgePillDangerText}>{health.badge}</Text>
        </View>
      </View>
      <Text style={styles.error}>{health.reason}{health.bannedCode ? " · " + health.bannedCode : ""}</Text>
      {health.guidance && <Text style={styles.muted}>{health.guidance}</Text>}
      {health.blockedUntil && health.blockedUntil > now ? (
        <Text style={styles.muted}>后台限制到期 · {formatRelativeReset(new Date(health.blockedUntil).toISOString(), now)}</Text>
      ) : null}
      <View style={styles.actions}>
        {actionUrl && health.openLabel && <Action styles={styles} theme={theme} icon="ExternalLink" label={health.openLabel} primary onPress={() => withLink(false)} />}
        {actionUrl && health.copyLabel && <Action styles={styles} theme={theme} icon="Copy" label={health.copyLabel} onPress={() => withLink(true)} />}
        {health.recheckLabel && <Action styles={styles} theme={theme} icon="RefreshCw" label={health.recheckLabel} disabled={!canManage || recheckDisabled} onPress={onRecheck} />}
        {health.authorizeLabel && <Action styles={styles} theme={theme} icon="KeyRound" label={health.authorizeLabel}
          primary={health.kind === "needs-auth"} disabled={!canManage} onPress={onAuthorize} />}
      </View>
    </View>
  );
}

function ActiveHeroCard({
  styles, theme, now, activeEmail, activeAccount, monitor, automation, activeRefresh,
  canManage, canSwitch, hasVerifiedDrift, onCopyEmail, onToggleAuto, autoContinue, onToggleAutoContinue, coldIdleReclaimEnabled, onToggleColdIdleReclaim, onAuthorize, onRecheck, recheckDisabled, onSwitch,
}: {
  styles: Styles;
  theme: Theme;
  now: number;
  activeEmail: string | null;
  activeAccount?: Account;
  monitor: ReturnType<typeof activeQuotaPresentation>;
  automation: ReturnType<typeof quotaAutomationPresentation>;
  activeRefresh?: ReturnType<typeof accountQuotaRefreshPresentation>;
  canManage: boolean;
  canSwitch: boolean;
  hasVerifiedDrift: boolean;
  onCopyEmail(email: string): void;
  onToggleAuto(): void;
  autoContinue?: { enabled: boolean; maxPerTurn: number; breakerMax: number };
  onToggleAutoContinue(): void;
  coldIdleReclaimEnabled: boolean;
  onToggleColdIdleReclaim(): void;
  onAuthorize(): void;
  onRecheck(): void;
  recheckDisabled: boolean;
  onSwitch(): void;
}) {
  const health = accountHealthPresentation(activeAccount);
  const readFailure = accountReadFailurePresentation(activeAccount);
  const liveReport = monitor?.state === "ready" && monitor.report.groups.length > 0 ? monitor.report : null;
  const prevReport = !liveReport && monitor?.state === "unavailable" && monitor.previous?.groups.length ? monitor.previous : null;
  const cachedQuota = !liveReport && !prevReport && activeAccount?.quota?.windows.length ? activeAccount.quota : null;
  const groupedFromAccount = useMemo(
    () => (cachedQuota ? groupAccountQuotaWindows(cachedQuota.windows) : []),
    [cachedQuota],
  );

  const displayName = activeAccount?.label && activeAccount.label !== activeEmail ? activeAccount.label : null;
  const tierLabel = activeAccount?.subscriptionTier === "FREE" ? "免费版" : activeAccount?.subscriptionTier;

  const autoLabels: Record<NonNullable<typeof automation>["status"], string> = {
    off: "已关闭", offline: "离线", watching: "监控中",
    blocked: "等待中", recommended: "准备切号", switching: "切号中", cooldown: "冷却中",
    "paused-credentials": "已暂停 · 无法读取凭据",
  };
  const autoDotColor = !automation || automation.status === "off" || automation.status === "offline" ? theme.colors.foregroundMuted
    : automation.status === "blocked" || automation.status === "paused-credentials" ? theme.colors.statusWarning
    : automation.status === "recommended" || automation.status === "switching" ? theme.colors.accent
    : theme.colors.statusSuccess;

  const refreshText = activeRefresh && activeRefresh.status !== "updated" ? activeRefresh.message : undefined;
  const activeRefreshFailed = activeRefresh?.status === "failed";
  const showingAnyQuota = Boolean(liveReport || prevReport || groupedFromAccount.length > 0);

  return (
    <View style={[styles.bentoCard, styles.heroPrimaryCard]}>
      <View style={styles.cardHeader}>
        <View style={styles.cardTitleGroup}>
          <Icon name="Sparkles" size={16} color={theme.colors.accent} />
          <Text accessibilityRole="header" style={styles.cardTitle}>当前生效账号</Text>
        </View>
        <View style={styles.pillRow}>
          {tierLabel && <View style={styles.tierPill}><Text style={styles.tierPillText}>{tierLabel}</Text></View>}
          {liveReport?.checkedAt && (activeRefreshFailed ? (
            <View style={styles.tierPill}>
              <Text style={[styles.tierPillText, styles.lowQuota]}>缓存 · {timeLabel(liveReport.checkedAt)}</Text>
            </View>
          ) : (
            <Text style={styles.muted}>{timeLabel(liveReport.checkedAt)}</Text>
          ))}
          {!liveReport && prevReport && (
            <View style={styles.tierPill}>
              <Text style={[styles.tierPillText, styles.lowQuota]}>缓存 · {timeLabel(prevReport.checkedAt)}</Text>
            </View>
          )}
          {!liveReport && !prevReport && cachedQuota && (
            <View style={styles.tierPill}>
              <Text style={styles.tierPillText}>缓存 · {timeLabel(cachedQuota.fetchedAt)}</Text>
            </View>
          )}
        </View>
      </View>

      {activeEmail ? (
        <View style={styles.emailActionRow}>
          <Pressable onPress={() => onCopyEmail(activeEmail)} style={styles.emailCopyRow}>
            <View style={styles.emailTextWrap}>
              {displayName && <Text style={styles.activeDisplayName}>{displayName}</Text>}
              <Text selectable style={styles.activeEmailText}>{activeEmail}</Text>
            </View>
            <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
          {activeAccount && !health && (
            <Action
              styles={styles}
              theme={theme}
              icon="KeyRound"
              label="授权"
              disabled={!canManage}
              onPress={onAuthorize}
            />
          )}
        </View>
      ) : (
        <Text style={styles.muted}>尚未检测到生效中的本机登录账号</Text>
      )}

      {health && <AccountHealthNotice styles={styles} theme={theme} now={now} health={health} canManage={canManage}
        recheckDisabled={recheckDisabled} onRecheck={onRecheck} onAuthorize={onAuthorize} />}
      {readFailure && (
        <Text style={[styles.muted, styles.lowQuota]}>
          {readFailure.badge} · {readFailure.detail}（仍参与监控与切号）
        </Text>
      )}
      {refreshText && (
        <Text style={[styles.muted, activeRefreshFailed ? styles.lowQuota : null]}>
          {refreshText}{activeRefreshFailed && showingAnyQuota ? " · 保留上次额度" : ""}
        </Text>
      )}
      {activeAccount && hasVerifiedDrift && (
        <View style={styles.actions}>
          <Action styles={styles} theme={theme} icon="ArrowRightLeft" label="同步会话到此账号" primary disabled={!canSwitch || Boolean(health)} onPress={onSwitch} />
        </View>
      )}

      {liveReport ? (
        <View style={styles.microGrid}>
          {liveReport.groups.map((grp) => {
            const w5h = grp.windows.find((w) => /^(?:5h|5小时)$/i.test(w.label.trim()));
            const wk = grp.windows.find((w) => /^(?:weekly|7d|周)$/i.test(w.label.trim()));
            return (
              <QuotaMiniPanel
                key={grp.name}
                styles={styles}
                now={now}
                shortName={grp.name.toLowerCase().includes("gemini") ? "Gemini" : grp.name.toLowerCase().includes("claude") ? "Claude / GPT" : grp.name}
                stateTag={grp.state === "exhausted" ? "已用尽" : grp.state === "low" ? "偏低" : undefined}
                stateTone={grp.state === "exhausted" ? "exhausted" : grp.state === "low" ? "low" : undefined}
                w5h={w5h}
                weekly={wk}
              />
            );
          })}
        </View>
      ) : prevReport ? (
        <View style={styles.microGrid}>
          {prevReport.groups.map((grp) => {
            const w5h = grp.windows.find((w) => /^(?:5h|5小时)$/i.test(w.label.trim()));
            const wk = grp.windows.find((w) => /^(?:weekly|7d|周)$/i.test(w.label.trim()));
            return (
              <QuotaMiniPanel
                key={grp.name}
                styles={styles}
                now={now}
                shortName={grp.name.toLowerCase().includes("gemini") ? "Gemini" : grp.name.toLowerCase().includes("claude") ? "Claude / GPT" : grp.name}
                w5h={w5h}
                weekly={wk}
              />
            );
          })}
        </View>
      ) : groupedFromAccount.length > 0 ? (
        <View style={styles.microGrid}>
          {groupedFromAccount.map((grp) => (
            <QuotaMiniPanel
              key={grp.key}
              styles={styles}
              now={now}
              shortName={grp.shortName}
              w5h={grp.w5h}
              weekly={grp.weekly}
            />
          ))}
        </View>
      ) : (
        <View style={styles.monitorFallback}>
          <Text style={styles.muted}>
            {monitor?.state === "checking" ? "正在同步官方额度读数..."
              : monitor?.state === "offline" ? "主机离线，暂无法读取实时额度。"
              : monitor?.state === "suspended" ? "状态变更确认中，稍后自动恢复显示。"
              : monitor?.state === "unverified" ? "额度读数与当前登录尚待核对。"
              : "等待下一次读取官方实时额度。"}
          </Text>
        </View>
      )}

      {automation && (
        <View style={styles.bentoFooter}>
          <View style={styles.autoRow}>
            <View style={styles.autoInfo}>
              <View style={styles.cardTitleGroup}>
                <View style={[styles.dot, { backgroundColor: autoDotColor }]} />
                <Text style={styles.autoTitle}>自动切号 · {autoLabels[automation.status]}</Text>
              </View>
              <Text style={styles.muted} numberOfLines={2}>
                {automation.reason ?? (
                  automation.status === "offline"
                    ? "主机离线，重连后可调整自动切号"
                    : automation.enabled
                      ? "空闲低额度静默预切，耗尽或限额时立即切换续跑"
                      : "开启后额度不足自动切号"
                )}
              </Text>
              {automation.nextRecoveryAt && (
                <Text style={styles.muted}>预计可查 · {formatRelativeReset(automation.nextRecoveryAt, now)}</Text>
              )}
            </View>
            <Pressable
              disabled={!automation.canToggle}
              onPress={onToggleAuto}
              style={({ pressed }) => [
                styles.autoSwitchBtn,
                automation.enabled ? styles.autoSwitchBtnOn : styles.autoSwitchBtnOff,
                !automation.canToggle && styles.disabled,
                pressed && styles.pressed,
              ]}>
              <Text style={automation.enabled ? styles.autoSwitchTextOn : styles.autoSwitchTextOff}>
                {automation.enabled ? "已开启" : "已关闭"}
              </Text>
            </Pressable>
          </View>
          {autoContinue && (
            <View style={styles.autoRow}>
              <View style={styles.autoInfo}>
                <View style={styles.cardTitleGroup}>
                  <View style={[styles.dot, { backgroundColor: autoContinue.enabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted }]} />
                  <Text style={styles.autoTitle}>生成错误自动续跑</Text>
                </View>
                <Text style={styles.muted} numberOfLines={4}>
                  {autoContinue.enabled
                    ? `生成重试耗尽、INVALID_ARGUMENT (code 400) 等可重试生成/请求错误时在回合内自动继续（每回合最多 ${autoContinue.maxPerTurn} 次，10 分钟超 ${autoContinue.breakerMax} 次熔断）`
                    : "开启后生成重试耗尽、INVALID_ARGUMENT (code 400) 等可重试生成/请求错误会自动继续，无需手动发“继续”"}
                </Text>
              </View>
              <Pressable
                onPress={onToggleAutoContinue}
                style={({ pressed }) => [
                  styles.autoSwitchBtn,
                  autoContinue.enabled ? styles.autoSwitchBtnOn : styles.autoSwitchBtnOff,
                  pressed && styles.pressed,
                ]}>
                <Text style={autoContinue.enabled ? styles.autoSwitchTextOn : styles.autoSwitchTextOff}>
                  {autoContinue.enabled ? "已开启" : "已关闭"}
                </Text>
              </Pressable>
            </View>
          )}
          <View style={styles.autoRow}>
            <View style={styles.autoInfo}>
              <View style={styles.cardTitleGroup}>
                <View style={[styles.dot, { backgroundColor: coldIdleReclaimEnabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted }]} />
                <Text style={styles.autoTitle}>冷缓存空闲归位</Text>
              </View>
              <Text style={styles.muted} numberOfLines={4}>
                {coldIdleReclaimEnabled
                  ? "所有会话空闲且距离上次真实对话或手动切号满 60 分钟后，备用账号续航明显更优时静默归位（未开封新号不抢占已有余量号）"
                  : "开启后长时间空闲且备用账号续航明显更优时自动静默归位，避免热缓存被白白冷却"}
              </Text>
            </View>
            <Pressable
              onPress={onToggleColdIdleReclaim}
              style={({ pressed }) => [
                styles.autoSwitchBtn,
                coldIdleReclaimEnabled ? styles.autoSwitchBtnOn : styles.autoSwitchBtnOff,
                pressed && styles.pressed,
              ]}>
              <Text style={coldIdleReclaimEnabled ? styles.autoSwitchTextOn : styles.autoSwitchTextOff}>
                {coldIdleReclaimEnabled ? "已开启" : "已关闭"}
              </Text>
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

function WeeklySummaryHeroCard({
  styles, theme, summary, automation,
}: {
  styles: Styles;
  theme: Theme;
  summary: WeeklyQuotaSummary;
  automation: ReturnType<typeof quotaAutomationPresentation>;
}) {
  const counts = summary.groups.map((g) => g.includedAccounts);
  const minCount = counts.length ? Math.min(...counts) : 0;
  const maxCount = counts.length ? Math.max(...counts) : 0;
  const countLabel = minCount === maxCount
    ? `${minCount}/${summary.totalAccounts} 账号`
    : `${minCount}-${maxCount}/${summary.totalAccounts} 账号`;

  return (
    <View style={styles.bentoCard}>
      <View style={styles.cardHeader}>
        <View style={styles.cardTitleGroup}>
          <Icon name="PieChart" size={16} color={theme.colors.accent} />
          <Text accessibilityRole="header" style={styles.cardTitle}>全账号周剩余额度汇总</Text>
        </View>
        <View style={styles.tierPill}>
          <Text style={styles.tierPillText}>
            {summary.disconnected ? "离线缓存" : countLabel}
          </Text>
        </View>
      </View>

      {summary.excludedUnavailable > 0 && (
        <Text style={styles.muted}>已排除 {summary.excludedUnavailable} 个不可用账号</Text>
      )}
      {summary.groups.length === 0 ? (
        <View style={styles.monitorFallback}>
          <Text style={styles.muted}>暂无可汇总的有效周额度，可点击右上角「刷新额度」。</Text>
        </View>
      ) : (
        <View style={styles.weeklyList}>
          {summary.groups.map((group) => {
            const remainingLabel = formatRemaining(group.remainingPercent);
            const tone = group.remainingPercent <= 5 ? styles.emptyQuota
              : group.remainingPercent <= 20 ? styles.lowQuota : null;
            const fillTone = group.remainingPercent <= 5 ? styles.emptyQuotaFill
              : group.remainingPercent <= 20 ? styles.lowQuotaFill : null;
            return (
              <View style={styles.weeklyItem} key={group.key}>
                <View style={styles.quotaHeading}>
                  <Text style={styles.quotaLabel}>
                    {group.key.includes("gemini") ? "Gemini Models" : group.key.includes("claude") ? "Claude & GPT" : group.label}
                  </Text>
                  <Text style={[styles.weeklyAmount, tone]}>剩余 {remainingLabel}</Text>
                </View>
                <View accessible accessibilityRole="progressbar" accessibilityLabel={`${group.label} 全账号周剩余额度`}
                  aria-valuemin={0} aria-valuemax={100} aria-valuenow={group.remainingPercent} aria-valuetext={`剩余 ${remainingLabel}`}
                  style={styles.quotaTrack}>
                  {group.remainingPercent > 0 && <View style={[styles.quotaFill, fillTone, { width: `${group.remainingPercent}%` }]} />}
                </View>
                <Text style={styles.muted}>
                  已消耗 {formatConsumed(group.consumedPercent)}
                  {group.oldestFetchedAt ? ` · 最早读数 ${timeLabel(group.oldestFetchedAt)}` : ""}
                  {group.excludedMissingOrStale > 0 ? ` · 已统计 ${group.includedAccounts} 账号` : ""}
                  {group.hasMixedTiers ? ` · 含 ${group.tiers.join("/")}` : ""}
                </Text>
              </View>
            );
          })}
        </View>
      )}

      {(automation?.standbyLabel || automation?.recommendedLabel || automation?.lastElectionSummary) && (
        <View style={styles.bentoFooter}>
          {(automation.recommendedLabel || automation.standbyLabel) && (
            <View style={styles.candidateRow}>
              <Icon name="ArrowRightCircle" size={14} color={theme.colors.accent} />
              <Text style={styles.body}>
                {automation.recommendedLabel
                  ? `${automation.status === "switching" ? "正在切向" : "建议下一号"}：${automation.recommendedLabel}`
                  : `下一顺位候选：${automation.standbyLabel}`}
              </Text>
            </View>
          )}
          {automation.lastElectionSummary && (
            <Text style={styles.muted} numberOfLines={2}>最近选号：{automation.lastElectionSummary}</Text>
          )}
        </View>
      )}
    </View>
  );
}

function CompactAccountCard({
  styles, theme, now, account, active, isNextCandidate, liveGroups, refresh,
  canManage, canSwitch, hasVerifiedDrift, onCopyEmail, onSwitch, onRemove, onAuthorize, onRecheck, recheckDisabled,
}: {
  styles: Styles;
  theme: Theme;
  now: number;
  account: Account;
  active: boolean;
  isNextCandidate: boolean;
  liveGroups?: NonNullable<Snapshot["quotaMonitor"]>["groups"];
  refresh?: ReturnType<typeof accountQuotaRefreshPresentation>;
  canManage: boolean;
  canSwitch: boolean;
  hasVerifiedDrift: boolean;
  onCopyEmail(email: string): void;
  onSwitch(): void;
  onRemove(): void;
  onAuthorize(): void;
  onRecheck(): void;
  recheckDisabled: boolean;
}) {
  const health = accountHealthPresentation(account);
  const readFailure = accountReadFailurePresentation(account);
  const cachedFailed = refresh?.status === "failed";
  const quota = health || !cachedFailed || refresh?.previousAt ? account.quota : undefined;

  const grouped = useMemo(() => {
    if (liveGroups?.length) {
      return liveGroups.map((g) => ({
        key: g.name.toLowerCase(),
        shortName: g.name.toLowerCase().includes("gemini") ? "Gemini"
          : g.name.toLowerCase().includes("claude") ? "Claude / GPT" : g.name,
        fullName: g.name,
        w5h: g.windows.find((w) => /^(?:5h|5小时)$/i.test(w.label.trim())),
        weekly: g.windows.find((w) => /^(?:weekly|7d|周)$/i.test(w.label.trim())),
      }));
    }
    return quota?.windows.length ? groupAccountQuotaWindows(quota.windows) : [];
  }, [liveGroups, quota?.windows]);

  const subscription = account.subscriptionTier === "FREE" ? "免费版" : account.subscriptionTier;
  const showTitle = account.label && account.label !== account.email;

  return (
    <View style={[styles.accountCard, active && styles.activeAccountCard]}>
      {/* Card Header */}
      <View style={styles.accountTop}>
        <Pressable onPress={() => onCopyEmail(account.email)} style={styles.accountIdentity}>
          <View style={styles.accountTitleLine}>
            {active && <View style={[styles.dot, { backgroundColor: theme.colors.accent }]} />}
            <Text style={styles.cardTitle} numberOfLines={1}>
              {showTitle ? account.label : account.email}
            </Text>
          </View>
          {showTitle && <Text selectable style={styles.muted} numberOfLines={1}>{account.email}</Text>}
        </Pressable>
        <View style={styles.pillRow}>
          {subscription && <View style={styles.tierPill}><Text style={styles.tierPillText}>{subscription}</Text></View>}
          {active && (
            <View style={[styles.badgePill, styles.badgePillAccent]}>
              <Text style={styles.badgePillAccentText}>当前</Text>
            </View>
          )}
          {!active && isNextCandidate && !health && (
            <View style={[styles.badgePill, styles.badgePillSuccess]}>
              <Text style={styles.badgePillSuccessText}>下一候选</Text>
            </View>
          )}
        </View>
      </View>

      {health && <AccountHealthNotice styles={styles} theme={theme} now={now} health={health} canManage={canManage}
        recheckDisabled={recheckDisabled} onRecheck={onRecheck} onAuthorize={onAuthorize} />}
      {health && quota?.fetchedAt && <Text style={styles.muted}>上次有效读数 · {timeLabel(quota.fetchedAt)}</Text>}
      {readFailure && (
        <Text style={[styles.muted, styles.lowQuota]}>
          {readFailure.badge} · {readFailure.detail}（仍参与监控与切号）
        </Text>
      )}
      {refresh && (
        <Text style={cachedFailed ? [styles.muted, styles.lowQuota] : styles.muted}>
          {refresh.message}
          {refresh.status === "updated" && quota?.fetchedAt ? ` · ${timeLabel(quota.fetchedAt)}` : ""}
          {cachedFailed && refresh.previousAt ? ` · 保留上次额度 (${timeLabel(refresh.previousAt)})` : ""}
        </Text>
      )}

      {/* Dual Group Micro Cards */}
      {grouped.length > 0 ? (
        <View style={styles.microGrid}>
          {grouped.map((g) => (
            <QuotaMiniPanel
              key={g.key}
              styles={styles}
              now={now}
              shortName={g.shortName}
              w5h={g.w5h}
              weekly={g.weekly}
            />
          ))}
        </View>
      ) : (
        <View style={styles.monitorFallback}>
          <Text style={styles.muted}>暂无有效额度读数</Text>
        </View>
      )}

      {/* Card Footer Actions */}
      <View style={styles.accountFooter}>
        <View style={styles.accountPrimaryAction}>
          {(!active || hasVerifiedDrift) && (
            <Action styles={styles} theme={theme} icon="ArrowRightLeft"
              label={active ? "同步到此账号" : "切换账号"} primary stretch disabled={!canSwitch || Boolean(health)} onPress={onSwitch} />
          )}

        </View>
        <View style={styles.accountSecondaryActions}>
          {!health && (
            <Action styles={styles} theme={theme} icon="KeyRound" label="重授权" disabled={!canManage} onPress={onAuthorize} />
          )}
          <Action styles={styles} theme={theme} icon="Trash2" label="移除" disabled={!canManage || active} onPress={onRemove} />
        </View>
      </View>
    </View>
  );
}

function QuotaMiniPanel({
  styles, now, shortName, stateTag, stateTone, w5h, weekly,
}: {
  styles: Styles;
  now: number;
  shortName: string;
  stateTag?: string;
  stateTone?: "low" | "exhausted";
  w5h?: { remaining: number | null; resetAt: string | null };
  weekly?: { remaining: number | null; resetAt: string | null };
}) {
  const rows = [
    ...(w5h ? [{ label: "5h", data: w5h }] : []),
    ...(weekly ? [{ label: "周", data: weekly }] : []),
  ];
  return (
    <View style={styles.microBox}>
      <View style={styles.microHeader}>
        <Text style={styles.microTitle} numberOfLines={1}>{shortName}</Text>
        {stateTag && (
          <Text style={[styles.microTag, stateTone === "exhausted" ? styles.emptyQuota : styles.lowQuota]}>
            {stateTag}
          </Text>
        )}
      </View>
      {rows.map(({ label, data }) => {
        const pct = remainingPercent(data.remaining);
        const pctText = formatRemaining(pct);
        const resetText = formatRelativeReset(data.resetAt, now);
        const fillStyle = pct === null ? null
          : pct <= 5 ? styles.emptyQuotaFill
          : pct <= 20 ? styles.lowQuotaFill
          : null;
        const textTone = pct === null ? styles.unknownQuota
          : pct === 0 ? styles.emptyQuota
          : pct <= 20 ? styles.lowQuota
          : null;
        return (
          <View key={label} style={styles.microMetric}>
            <View style={styles.microMetricTop}>
              <Text style={styles.microMetricLabel}>{label}</Text>
              <Text style={[styles.microMetricValue, textTone]}>{pctText}</Text>
              {resetText !== "—" && <Text style={styles.microResetText}>{resetText}</Text>}
            </View>
            <View accessible accessibilityRole="progressbar" accessibilityLabel={`${shortName} ${label}`}
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? 0} aria-valuetext={pctText}
              style={styles.microTrack}>
              {pct !== null && pct > 0 && <View style={[styles.quotaFill, fillStyle, { width: `${pct}%` }]} />}
            </View>
          </View>
        );
      })}
    </View>
  );
}

function SessionsPanel({
  styles, theme, sessions, pending, connectionError, hostId, navigation, onRetryResume, onReloadSession,
}: {
  styles: Styles;
  theme: Theme;
  sessions: Snapshot["sessions"];
  pending: boolean;
  connectionError: boolean;
  hostId: string;
  navigation?: Navigation;
  onRetryResume(agentId: string): void;
  onReloadSession(agentId: string): void;
}) {
  if (sessions.length === 0) {
    return (
      <View style={styles.card}>
        <Text style={styles.muted}>当前没有活跃的本机 Antigravity 会话。</Text>
      </View>
    );
  }

  return (
    <View style={styles.sessionList}>
      {sessions.map((session) => {
        const isErr = session.phase === "error" || session.needsUserCheck || Boolean(session.attention);
        const isRun = session.phase === "running";
        const canRetryResume = session.needsUserCheck === true && session.needsUserCheckRetryable === true;
        const dotColor = isErr ? theme.colors.statusDanger
          : isRun ? theme.colors.accent
          : session.phase === "idle" ? theme.colors.statusSuccess
          : theme.colors.foregroundMuted;
        return (
          <View key={session.id} style={styles.sessionCard}>
            <View style={styles.sessionHeading}>
              <View style={styles.cardTitleGroup}>
                <View style={[styles.dot, { backgroundColor: dotColor }]} />
                <Text style={styles.sessionTitle} numberOfLines={1}>{session.title || session.id}</Text>
              </View>
              <View style={[styles.badgePill, isErr ? styles.badgePillDanger : isRun ? styles.badgePillAccent : styles.tierPill]}>
                <Text style={isErr ? styles.badgePillDangerText : isRun ? styles.badgePillAccentText : styles.tierPillText}>
                  {phaseLabel(session.phase)}
                </Text>
              </View>
            </View>
            <Text selectable style={styles.muted}>{session.accountEmail ?? "实际登录尚未核验"}</Text>
            {session.detail && <Text style={styles.body}>{session.detail}</Text>}
            {(session.needsUserCheck || session.canReload || navigation?.openAgent) && (
              <View style={styles.actions}>
                {navigation?.openAgent && (
                  <Action
                    styles={styles}
                    theme={theme}
                    icon="ArrowUpRight"
                    label="打开会话"
                    onPress={() => navigation.openAgent({ agentId: session.id, serverId: hostId })}
                  />
                )}
                {canRetryResume && (
                  <Action
                    styles={styles}
                    theme={theme}
                    icon="Play"
                    label="补发续跑"
                    primary
                    disabled={pending || connectionError}
                    onPress={() => onRetryResume(session.id)}
                  />
                )}
                {session.needsUserCheck && !canRetryResume && (
                  <Text selectable style={styles.muted}>请在会话中人工处理</Text>
                )}
                {session.canReload && (
                  <Action
                    styles={styles}
                    theme={theme}
                    icon="RotateCw"
                    label="重新加载"
                    disabled={pending || connectionError}
                    onPress={() => onReloadSession(session.id)}
                  />
                )}
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}

function Action({
  styles, theme, label, icon, disabled = false, primary = false, stretch = false, busy = false, onPress,
}: {
  styles: Styles; theme: Theme; label: string; icon?: string;
  disabled?: boolean; primary?: boolean; stretch?: boolean; busy?: boolean; onPress(): void;
}) {
  const iconColor = primary ? theme.colors.accentForeground : theme.colors.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled, busy }} disabled={disabled}
      onPress={onPress} style={({ pressed }) => [
        styles.button, stretch && styles.stretchButton, primary && styles.primaryButton,
        busy && styles.busyButton, disabled && !busy ? styles.disabled : pressed ? styles.pressed : null,
      ]}>
      {busy ? <ActivityIndicator size="small" color={iconColor} />
        : icon ? <Icon name={icon} size={14} color={iconColor} /> : null}
      <Text style={primary ? styles.primaryText : styles.buttonText}>{label}</Text>
    </Pressable>
  );
}

function makeStyles({ colors }: Theme, compact: boolean) {
  const card = {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    padding: compact ? 13 : 16,
    gap: 10,
    backgroundColor: colors.surface1,
  } as const;

  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.surface0 },
    // Settings entry root: auto height (no flex), host PageLayout scrolls.
    settingsScreen: { backgroundColor: colors.surface0 },
    scroll: { padding: compact ? 12 : 24, paddingBottom: compact ? 32 : 28 },
    content: { width: "100%", maxWidth: 1120, alignSelf: "center", gap: 14 },

    topBar: {
      flexDirection: compact ? "column" : "row",
      justifyContent: "space-between",
      alignItems: compact ? "flex-start" : "center",
      gap: 12,
    },
    titleBlock: { gap: 4, flex: 1, minWidth: 0 },
    titleRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
    titleIconWrap: {
      width: 32, height: 32, borderRadius: 8,
      backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border,
      alignItems: "center", justifyContent: "center",
    },
    title: { fontSize: compact ? 20 : 24, fontWeight: "700", letterSpacing: -0.4, color: colors.foreground },
    hostPill: {
      backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border,
      borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2,
    },
    hostPillText: { fontSize: 11, fontWeight: "600", color: colors.foregroundMuted },
    liveBadge: {
      flexDirection: "row", alignItems: "center", gap: 5,
      backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border,
      borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3,
    },
    liveBadgeText: { fontSize: 11, fontWeight: "600", color: colors.foreground },
    dot: { width: 7, height: 7, borderRadius: 4 },

    banner: {
      ...card,
      flexDirection: compact ? "column" : "row",
      alignItems: compact ? "flex-start" : "center",
      justifyContent: "space-between",
      paddingVertical: 11,
    },
    bannerAccent: { borderColor: colors.accent },
    bannerWarning: { borderColor: colors.statusWarning },
    bannerDanger: { borderColor: colors.statusDanger },
    bannerBody: {
      flexDirection: "row",
      alignItems: "center",
      gap: 9,
      ...(compact ? { alignSelf: "stretch" as const } : { flex: 1 }),
      minWidth: 0,
    },
    bannerCopy: { flex: 1, minWidth: 0, gap: 2 },
    bannerText: { flex: 1, flexShrink: 1 },
    bannerTitle: { fontSize: 13, fontWeight: "700", color: colors.foreground },
    dangerText: { color: colors.statusDanger },

    loadingCard: { ...card, flexDirection: "row", alignItems: "center", gap: 10 },
    authCard: { borderColor: colors.accent },

    tabs: {
      flexDirection: "row", gap: 6, padding: 4,
      borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surface1,
    },
    tab: {
      flex: 1, minHeight: compact ? 40 : 36, borderRadius: 7, paddingHorizontal: 10,
      flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
    },
    tabActive: { backgroundColor: colors.accent },
    tabText: { fontSize: 13, fontWeight: "600", color: colors.foregroundMuted },
    tabTextActive: { color: colors.accentForeground, fontWeight: "700" },
    countPill: { borderRadius: 999, paddingHorizontal: 6, paddingVertical: 1 },
    countPillDanger: { backgroundColor: colors.surface2 },
    countPillOnAccent: { backgroundColor: colors.accentForeground },
    countPillText: { fontSize: 10, fontWeight: "700", color: colors.statusDanger },

    bentoRow: {
      flexDirection: compact ? "column" : "row",
      gap: 12,
      alignItems: "stretch",
    },
    bentoCard: {
      ...card,
      flex: 1,
      minWidth: 0,
      justifyContent: "space-between",
    },
    heroPrimaryCard: {
      borderColor: colors.accent,
    },
    card,
    cardHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
    cardTitleGroup: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 },
    cardTitle: { fontSize: 14, fontWeight: "700", color: colors.foreground },
    pillRow: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 },
    tierPill: {
      backgroundColor: colors.surface2, borderRadius: 6, paddingHorizontal: 7, paddingVertical: 2,
    },
    tierPillText: { fontSize: 11, fontWeight: "600", color: colors.foregroundMuted },
    badgePill: { borderRadius: 6, paddingHorizontal: 7, paddingVertical: 2 },
    badgePillAccent: { backgroundColor: colors.accent },
    badgePillAccentText: { fontSize: 11, fontWeight: "700", color: colors.accentForeground },
    badgePillSuccess: { backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.statusSuccess },
    badgePillSuccessText: { fontSize: 11, fontWeight: "700", color: colors.statusSuccess },
    badgePillDanger: { backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.statusDanger },
    badgePillDangerText: { fontSize: 11, fontWeight: "700", color: colors.statusDanger },

    emailActionRow: {
      flexDirection: "row", alignItems: "center", gap: 8,
    },
    emailCopyRow: {
      flex: 1, minWidth: 0,
      flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8,
      backgroundColor: colors.surface2, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 7,
    },
    emailTextWrap: { flex: 1, minWidth: 0, gap: 1 },
    activeDisplayName: { fontSize: 13, fontWeight: "700", color: colors.foreground },
    activeEmailText: { fontSize: 13, fontWeight: "600", color: colors.foreground },

    monitorFallback: {
      backgroundColor: colors.surface2, borderRadius: 8, padding: 10, alignItems: "flex-start",
    },
    bentoFooter: {
      borderTopWidth: 1, borderColor: colors.border, paddingTop: 9, gap: 5,
    },
    autoRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
    autoInfo: { flex: 1, minWidth: 0, gap: 2 },
    autoTitle: { fontSize: 13, fontWeight: "600", color: colors.foreground },
    autoSwitchBtn: {
      borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6, minWidth: 68, alignItems: "center", borderWidth: 1,
    },
    autoSwitchBtnOn: { backgroundColor: colors.accent, borderColor: colors.accent },
    autoSwitchBtnOff: { backgroundColor: colors.surface2, borderColor: colors.border },
    autoSwitchTextOn: { fontSize: 12, fontWeight: "700", color: colors.accentForeground },
    autoSwitchTextOff: { fontSize: 12, fontWeight: "600", color: colors.foregroundMuted },

    weeklyList: { gap: 10 },
    weeklyItem: { gap: 5 },
    quotaHeading: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8 },
    quotaLabel: { fontSize: 13, fontWeight: "600", color: colors.foreground, flexShrink: 1 },
    weeklyAmount: { fontSize: 15, fontWeight: "700", fontVariant: ["tabular-nums"], color: colors.foreground },
    quotaTrack: { height: 7, borderRadius: 4, backgroundColor: colors.border, overflow: "hidden" },
    quotaFill: { height: "100%", borderRadius: 4, backgroundColor: colors.statusSuccess },
    lowQuotaFill: { backgroundColor: colors.statusWarning },
    emptyQuotaFill: { backgroundColor: colors.statusDanger },
    lowQuota: { color: colors.statusWarning },
    emptyQuota: { color: colors.statusDanger },
    unknownQuota: { color: colors.foregroundMuted },
    candidateRow: { flexDirection: "row", alignItems: "center", gap: 6 },

    sectionToolbar: {
      flexDirection: compact ? "column" : "row",
      alignItems: compact ? "flex-start" : "center",
      justifyContent: "space-between",
      gap: 8,
      marginTop: 2,
    },
    sectionHeading: { fontSize: 15, fontWeight: "700", color: colors.foreground },
    sortGroup: { flexDirection: "row", alignItems: "center", gap: 6 },
    sortPill: {
      borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1,
      borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4,
    },
    sortPillActive: { backgroundColor: colors.accent, borderColor: colors.accent },
    sortText: { fontSize: 12, fontWeight: "600", color: colors.foregroundMuted },
    sortTextActive: { color: colors.accentForeground, fontWeight: "700" },

    grid: { flexDirection: compact ? "column" : "row", flexWrap: compact ? "nowrap" : "wrap", gap: 12 },
    accountCard: { ...card, flexGrow: compact ? 0 : 1, flexBasis: compact ? "auto" : "47%", minWidth: 0 },
    emptyAccountSlot: { opacity: 0 },
    activeAccountCard: { borderColor: colors.accent },
    accountTop: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 },
    accountIdentity: { flex: 1, minWidth: 0, gap: 2 },
    accountTitleLine: { flexDirection: "row", alignItems: "center", gap: 6 },

    microGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    microBox: {
      flex: 1, minWidth: 132,
      backgroundColor: colors.surface2, borderRadius: 9, padding: 9, gap: 6,
      borderWidth: 1, borderColor: colors.border,
    },
    microHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 },
    microTitle: { fontSize: 12, fontWeight: "700", color: colors.foreground, flexShrink: 1 },
    microTag: { fontSize: 10, fontWeight: "700" },
    microMetric: { gap: 3 },
    microMetricTop: { flexDirection: "row", alignItems: "baseline", gap: 4 },
    microMetricLabel: { fontSize: 11, color: colors.foregroundMuted, minWidth: 18 },
    microMetricValue: { fontSize: 12, fontWeight: "700", fontVariant: ["tabular-nums"], color: colors.foreground },
    microResetText: { fontSize: 10, color: colors.foregroundMuted, flex: 1, textAlign: "right", fontVariant: ["tabular-nums"] },
    microTrack: { height: 5, borderRadius: 3, backgroundColor: colors.border, overflow: "hidden" },

    accountFooter: {
      flexDirection: compact ? "column" : "row",
      alignItems: compact ? "stretch" : "center",
      justifyContent: "space-between",
      gap: 8,
      paddingTop: 4,
    },
    accountPrimaryAction: { flex: compact ? undefined : 1 },
    accountSecondaryActions: { flexDirection: "row", gap: 6, flexWrap: "wrap" },

    advancedBox: {
      borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surface1,
      overflow: "hidden",
    },
    advancedToggle: {
      flexDirection: "row", alignItems: "center", justifyContent: "space-between",
      paddingHorizontal: 13, paddingVertical: 10,
    },
    advancedBody: {
      borderTopWidth: 1, borderColor: colors.border, paddingHorizontal: 13, paddingVertical: 10, gap: 8,
    },

    sessionList: { gap: 10 },
    sessionCard: { ...card, gap: 6 },
    sessionHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
    sessionTitle: { flex: 1, color: colors.foreground, fontSize: 14, fontWeight: "600" },

    body: { color: colors.foreground, fontSize: 13, lineHeight: 19 },
    muted: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 },
    error: { color: colors.statusDanger, fontSize: 12, lineHeight: 17 },

    actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7 },
    button: {
      flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5,
      borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2,
      paddingHorizontal: 11, paddingVertical: 7, minHeight: compact ? 42 : 34, maxWidth: "100%",
    },
    busyButton: { gap: 6 },
    stretchButton: { width: "100%" },
    primaryButton: { backgroundColor: colors.accent, borderColor: colors.accent },
    buttonText: { color: colors.foreground, fontSize: 12, fontWeight: "600", textAlign: "center" },
    primaryText: { color: colors.accentForeground, fontSize: 12, fontWeight: "700", textAlign: "center" },
    pressed: { opacity: 0.78 },
    disabled: { opacity: 0.42 },
    input: {
      padding: 10, minHeight: compact ? 46 : 40, color: colors.foreground,
      borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface2,
    },
  });
}
