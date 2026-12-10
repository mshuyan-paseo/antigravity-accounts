import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useSubscription } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { AccountsScreen } from "./client/accounts-screen";
import { sidebarQuotaBadges, type SidebarQuotaBadge } from "./client/view-state";
import { statusUpdates, type Snapshot } from "./shared/contracts";

const screenId = "accounts";
const title = "Antigravity 账号";
const emptyInput = {};

function badgeToneColor(tone: SidebarQuotaBadge["tone"], theme: PluginSidebarItemProps["theme"]) {
  return tone === "exhausted"
    ? theme.colors.statusDanger
    : tone === "low"
      ? theme.colors.statusWarning
      : tone === "stale"
        ? theme.colors.foregroundMuted
        : theme.colors.statusSuccess;
}

function badgeSuffix(badge: SidebarQuotaBadge): string {
  if (badge.tone === "stale") return `（${badge.staleReason ?? "读数过期或待核实"}）`;
  return badge.cached ? "（缓存读数）" : "";
}

function AccountsItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  useSubscription(statusUpdates, emptyInput, setSnapshot);
  const { fiveHour, overallWeekly } = sidebarQuotaBadges(snapshot);

  return (
    <SidebarRow
      icon="KeyRound"
      active={currentScreen?.screenId === screenId}
      onPress={() => openScreen({ screenId })}
      trailing={fiveHour || overallWeekly ? (
        <View style={styles.badgeRow}>
          {fiveHour ? (
            <View
              accessibilityLabel={`当前账号 5 小时剩余额度 ${fiveHour.label}${badgeSuffix(fiveHour)}`}
              style={[styles.badge, { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border }, fiveHour.cached && styles.badgeCached]}
            >
              <Text numberOfLines={1} style={[styles.badgeText, { color: badgeToneColor(fiveHour.tone, theme) }]}>{fiveHour.label}</Text>
            </View>
          ) : null}
          {overallWeekly ? (
            <View
              accessibilityLabel={`当前账号周剩余额度 ${overallWeekly.label}${badgeSuffix(overallWeekly)}`}
              style={[styles.badge, { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border }, overallWeekly.cached && styles.badgeCached]}
            >
              <Text numberOfLines={1} style={[styles.badgeText, { color: badgeToneColor(overallWeekly.tone, theme) }]}>{overallWeekly.label}</Text>
            </View>
          ) : null}
        </View>
      ) : undefined}
    />
  );
}

const styles = StyleSheet.create({
  badgeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  badge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  badgeCached: {
    opacity: 0.78,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
});

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({ id: screenId, title, Component: AccountsScreen });
  const removeSidebar = client.addSidebarHeaderItem({ id: screenId, title, Component: AccountsItem });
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
