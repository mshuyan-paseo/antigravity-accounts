import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useSubscription } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { AccountsScreen } from "./client/accounts-screen";
import { activePrimaryQuotaBadge } from "./client/view-state";
import { statusUpdates, type Snapshot } from "./shared/contracts";

const screenId = "accounts";
const title = "Antigravity 账号";
const emptyInput = {};

function AccountsItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  useSubscription(statusUpdates, emptyInput, setSnapshot);
  const badge = activePrimaryQuotaBadge(snapshot);
  const toneColor = badge?.tone === "exhausted"
    ? theme.colors.statusDanger
    : badge?.tone === "low"
      ? theme.colors.statusWarning
      : theme.colors.statusSuccess;

  return (
    <SidebarRow
      icon="KeyRound"
      active={currentScreen?.screenId === screenId}
      onPress={() => openScreen({ screenId })}
      trailing={badge ? (
        <View style={[styles.badge, { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border }, badge.cached && styles.badgeCached]}>
          <Text style={[styles.badgeText, { color: toneColor }]}>{badge.label}</Text>
        </View>
      ) : undefined}
    />
  );
}

const styles = StyleSheet.create({
  badge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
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
