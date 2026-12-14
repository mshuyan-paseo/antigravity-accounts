import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useSubscription } from "@getpaseo/plugin/client";
import { ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AccountsScreen } from "./client/accounts-screen";
import { quotaSummaries, type QuotaSummaryTone } from "./shared/quota-summary";
import { statusUpdates, type Snapshot } from "./shared/contracts";

const screenId = "accounts";
const title = "Antigravity 账号";
const emptyInput = {};

type Theme = PluginSidebarItemProps["theme"];

/** Only public PluginTheme["colors"] keys are allowed here (no internal host key names). */
function barFillColor(tone: QuotaSummaryTone, theme: Theme): string {
  return tone === "exhausted"
    ? theme.colors.statusDanger
    : tone === "low"
      ? theme.colors.statusWarning
      : tone === "stale"
        ? theme.colors.foregroundMuted
        : theme.colors.statusSuccess;
}

function barPercentText(value: number | null): string {
  return value === null ? "--" : `${Math.round(value)}%`;
}

/** One native-style horizontal progress bar: rounded track + remaining-width fill + % + suffix. */
function QuotaBar({ value, tone, suffix, theme }: {
  value: number | null;
  tone: QuotaSummaryTone;
  suffix: "5h" | "wk";
  theme: Theme;
}) {
  const width = value === null ? 0 : Math.min(100, Math.max(0, value));
  return (
    <View style={styles.bar} accessibilityLabel={`${suffix} 剩余额度 ${barPercentText(value)}`}>
      <View style={[styles.track, { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border }]}>
        <View style={[styles.fill, { width: `${width}%`, backgroundColor: barFillColor(tone, theme) }]} />
      </View>
      <Text numberOfLines={1} style={[styles.barValue, { color: theme.colors.foreground }]}>{barPercentText(value)}</Text>
      <Text numberOfLines={1} style={[styles.barSuffix, { color: theme.colors.foregroundMuted }]}>{suffix}</Text>
    </View>
  );
}

/**
 * Plan A1 sidebar footer entry: the whole row is one pressable progress-bar line (native
 * sidebar-usage style) that opens the accounts screen directly — no extra text navigation row.
 * With no configured accounts and no reading, a compact text label keeps the entry discoverable.
 */
function AccountsItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  useSubscription(statusUpdates, emptyInput, setSnapshot);
  const { fiveHour, overallWeekly } = quotaSummaries(snapshot);
  const selected = currentScreen?.screenId === screenId;
  const hasPool = Boolean(snapshot && (snapshot.accounts.length > 0 || snapshot.activeEmail));
  const fiveHourValue = fiveHour?.remainingPercent ?? null;
  const weeklyValue = overallWeekly?.remainingPercent ?? null;
  const accessibilityLabel = hasPool
    ? `Antigravity 账号，5h 剩余 ${barPercentText(fiveHourValue)}，wk 剩余 ${barPercentText(weeklyValue)}`
    : "Antigravity 账号";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={() => openScreen({ screenId })}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        styles.row,
        (pressed || hovered || selected) && { backgroundColor: theme.colors.surface2 },
      ]}
    >
      <ProviderIcon provider="antigravity" size={14} />
      {hasPool ? (
        <View style={styles.bars}>
          <QuotaBar value={fiveHourValue} tone={fiveHour?.tone ?? "stale"} suffix="5h" theme={theme} />
          <QuotaBar value={weeklyValue} tone={overallWeekly?.tone ?? "stale"} suffix="wk" theme={theme} />
        </View>
      ) : (
        <Text numberOfLines={1} style={[styles.emptyLabel, { color: theme.colors.foregroundMuted }]}>{title}</Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 28,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  bars: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  bar: {
    flex: 1,
    minWidth: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  track: {
    flex: 1,
    minWidth: 16,
    height: 6,
    borderRadius: 999,
    borderWidth: 1,
    overflow: "hidden",
  },
  fill: {
    height: "100%",
    borderRadius: 999,
  },
  barValue: {
    fontSize: 10,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  barSuffix: {
    fontSize: 10,
  },
  emptyLabel: {
    flex: 1,
    fontSize: 12,
  },
});

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({ id: screenId, title, Component: AccountsScreen });
  const removeSidebar = client.addSidebarFooterItem({ id: screenId, title, Component: AccountsItem });
  const removeCommand = client.addCommandCenterItem({
    id: "open-accounts", title, icon: "KeyRound", context: "global",
    keywords: ["agy", "account", "quota", "切号", "额度", "授权"],
    onSelect({ openScreen }) { openScreen({ screenId }); },
  });
  return () => {
    removeCommand();
    removeSidebar();
    removeScreen();
  };
}