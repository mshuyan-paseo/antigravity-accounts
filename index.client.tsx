import type { PluginIconProps } from "@getpaseo/plugin";
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ProviderIcon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { AccountsScreen, AccountsSettingsScreen } from "./client/accounts-screen";
import { useStatusSubscription } from "./client/use-status-subscription";
import { quotaSummaries } from "./shared/quota-summary";
import { statusUpdates, type Snapshot } from "./shared/contracts";

const screenId = "accounts";
const title = "Antigravity 账号";
const emptyInput = {};

type Theme = PluginSidebarItemProps["theme"];
type Rgb = [number, number, number];

/** Parse the color notations the host themes use; null when the value is not understood. */
function parseColor(value: string): Rgb | null {
  const input = value.trim();
  const shortHex = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(input);
  if (shortHex) {
    return [parseInt(shortHex[1] + shortHex[1], 16), parseInt(shortHex[2] + shortHex[2], 16), parseInt(shortHex[3] + shortHex[3], 16)];
  }
  const longHex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(input);
  if (longHex) {
    return [parseInt(longHex[1], 16), parseInt(longHex[2], 16), parseInt(longHex[3], 16)];
  }
  const functional = /^rgba?\(\s*([0-9]*\.?[0-9]+)\s*[, ]\s*([0-9]*\.?[0-9]+)\s*[, ]\s*([0-9]*\.?[0-9]+)\s*(?:[,/]\s*[0-9]*\.?[0-9]+%?)?\s*\)$/i.exec(input);
  if (!functional) return null;
  const channels = [Number(functional[1]), Number(functional[2]), Number(functional[3])];
  if (!channels.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 255)) return null;
  return [channels[0], channels[1], channels[2]];
}

function toHex(rgb: Rgb): string {
  const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0");
  return `#${channel(rgb[0])}${channel(rgb[1])}${channel(rgb[2])}`;
}

/** Linear blend of two colors; `fallback` wins when either input cannot be parsed. */
function blendHex(base: string, overlay: string, ratio: number, fallback: string): string {
  const baseRgb = parseColor(base);
  const overlayRgb = parseColor(overlay);
  if (!baseRgb || !overlayRgb) return fallback;
  const amount = Math.min(1, Math.max(0, ratio));
  return toHex([
    baseRgb[0] + (overlayRgb[0] - baseRgb[0]) * amount,
    baseRgb[1] + (overlayRgb[1] - baseRgb[1]) * amount,
    baseRgb[2] + (overlayRgb[2] - baseRgb[2]) * amount,
  ]);
}

function isDarkTheme(theme: Theme): boolean {
  const surface0 = parseColor(theme.colors.surface0);
  if (!surface0) return false;
  return 0.299 * surface0[0] + 0.587 * surface0[1] + 0.114 * surface0[2] < 128;
}

/** Native `sidebar-usage` quiet meter uses neutral host surface shades; derive them from public colors only. */
function quietTrackColor(theme: Theme): string {
  return blendHex(theme.colors.surface2, theme.colors.foregroundMuted, isDarkTheme(theme) ? 0.22 : 0.14, theme.colors.surface2);
}

function quietFillColor(theme: Theme): string {
  return blendHex(theme.colors.surface2, theme.colors.foregroundMuted, isDarkTheme(theme) ? 0.40 : 0.28, theme.colors.foregroundMuted);
}

function barPercentText(value: number | null): string {
  return value === null ? "--" : `${Math.round(value)}%`;
}

function meterWidth(value: number | null): number {
  return value === null ? 0 : Math.min(100, Math.max(0, value));
}

/**
 * Plan A1 sidebar footer entry (PC/web only): one flat pressable line (native sidebar-usage
 * style) that opens the accounts screen directly — icon, two quiet meters, and two tight
 * percent labels. With no configured accounts and no reading, a compact text label keeps the
 * entry discoverable. This PC footer row never renders `SidebarRow`; the mobile `...` More
 * drawer entry is `MobileAccountsMenuItem` below, which uses the native `SidebarRow`.
 */
function AccountsItem({ currentScreen, openScreen, theme, host }: PluginSidebarItemProps) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  // 断线自愈订阅：守护进程重启/插件热升级后按有界退避自动重连（host online / AppState 恢复沿兜底）。
  useStatusSubscription(statusUpdates, emptyInput, setSnapshot, host.id);
  const { fiveHour, overallWeekly } = quotaSummaries(snapshot);
  const selected = currentScreen?.screenId === screenId;
  const hasPool = Boolean(snapshot && (snapshot.accounts.length > 0 || snapshot.activeEmail));
  const fiveHourValue = fiveHour?.remainingPercent ?? null;
  const weeklyValue = overallWeekly?.remainingPercent ?? null;
  const accessibilityLabel = hasPool
    ? `Antigravity 账号，5h 剩余 ${barPercentText(fiveHourValue)}，wk 剩余 ${barPercentText(weeklyValue)}`
    : "Antigravity 账号";
  const fontSize = theme.fontSize?.sm ?? 12;
  const lineHeight = Math.max(16, Math.round(fontSize * 1.33));
  const trackColor = quietTrackColor(theme);
  const fillColor = quietFillColor(theme);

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
      <View style={styles.line}>
        <ProviderIcon provider="antigravity" size={14} color={theme.colors.foregroundMuted} />
        {hasPool && (
          <View style={[styles.meterSlot, styles.fiveHourSlot]}>
            <View style={[styles.track, { backgroundColor: trackColor }]}>
              <View style={[styles.fill, { width: `${meterWidth(fiveHourValue)}%`, backgroundColor: fillColor }]} />
            </View>
          </View>
        )}
        {hasPool && (
          <Text numberOfLines={1} style={[styles.value, { color: theme.colors.foreground, fontSize, lineHeight }]}>{barPercentText(fiveHourValue)}<Text style={{ color: theme.colors.foregroundMuted }}>{" 5h"}</Text></Text>
        )}
        {hasPool && (
          <View style={[styles.meterSlot, styles.weeklySlot]}>
            <View style={[styles.track, { backgroundColor: trackColor }]}>
              <View style={[styles.fill, { width: `${meterWidth(weeklyValue)}%`, backgroundColor: fillColor }]} />
            </View>
          </View>
        )}
        {hasPool && (
          <Text numberOfLines={1} style={[styles.value, { color: theme.colors.foreground, fontSize, lineHeight }]}>{barPercentText(weeklyValue)}<Text style={{ color: theme.colors.foregroundMuted }}>{" wk"}</Text></Text>
        )}
        {!hasPool && (
          <Text numberOfLines={1} style={[styles.emptyLabel, { color: theme.colors.foregroundMuted, fontSize, lineHeight }]}>{title}</Text>
        )}
      </View>
    </Pressable>
  );
}

/**
 * Mobile-only direct entry for the host `...` (More) drawer. The 0.21.2/0.21.3 mobile floating
 * capsule has no plugin slot, but the More drawer renders `addSidebarFooterItem` contributions
 * with `section="footer" presentation="menu"`, and the official `SidebarRow` is drawn by the
 * host as a native menu row in the same style as the built-in "Archived"/"Plans" entries;
 * pressing it runs `beforePluginNavigate`, which collapses the drawer and the sidebar. This
 * row is a plain navigation shortcut: no quota meters and no extra snapshot subscription.
 * The PC (web) footer row `AccountsItem` above keeps its native one-line progress meters and
 * does not render `SidebarRow`.
 */
function AntigravityMenuIcon({ size, color }: PluginIconProps) {
  return <ProviderIcon provider="antigravity" size={size} color={color} />;
}

function MobileAccountsMenuItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={AntigravityMenuIcon}
      label={title}
      active={currentScreen?.screenId === screenId}
      onPress={() => openScreen({ screenId })}
    />
  );
}

const styles = StyleSheet.create({
  row: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
    minHeight: 28,
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  line: {
    flex: 1,
    minWidth: 0,
    minHeight: 16,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
  },
  meterSlot: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 16,
  },
  fiveHourSlot: {
    marginLeft: 6,
    marginRight: 4,
  },
  weeklySlot: {
    marginLeft: 8,
    marginRight: 4,
  },
  track: {
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
  },
  fill: {
    height: "100%",
    borderRadius: 999,
  },
  value: {
    flexShrink: 0,
    fontVariant: ["tabular-nums"],
  },
  emptyLabel: {
    marginLeft: 8,
  },
});

export default function contribute(client: PluginClientContext) {
  const isMobile = Platform.OS === "ios" || Platform.OS === "android";
  const cleanups: Array<() => void> = [];
  // Keep the navigable screen route on both platforms so server notifications
  // (`open: { type: "screen", screenId: "accounts" }`) continue to open on tap.
  cleanups.push(client.addScreen({ id: screenId, title, Component: AccountsScreen }));
  if (isMobile) {
    // The More drawer renders this footer item as a native menu row (direct entry), while
    // the settings screen keeps the full account management page reachable from Settings.
    cleanups.push(
      client.addSidebarFooterItem({ id: screenId, title, Component: MobileAccountsMenuItem }),
    );
    cleanups.push(
      client.addSettingsScreen({
        id: screenId,
        title,
        icon: "KeyRound",
        // Auto-height settings entry: the host PageLayout owns scrolling.
        // Reusing the full-screen AccountsScreen (ScrollView flex:1) collapses
        // to 0px in PageLayout's auto-height content under Yoga (L1).
        Component: AccountsSettingsScreen,
      }),
    );
  } else {
    cleanups.push(
      client.addSidebarFooterItem({ id: screenId, title, Component: AccountsItem }),
    );
  }
  cleanups.push(
    client.addCommandCenterItem({
      id: "open-accounts",
      title,
      icon: "KeyRound",
      context: "global",
      keywords: ["agy", "account", "quota", "切号", "额度", "授权"],
      onSelect({ openScreen, openSettings }) {
        if (isMobile) openSettings(screenId);
        else openScreen({ screenId });
      },
    }),
  );
  return () => {
    for (let index = cleanups.length - 1; index >= 0; index -= 1) {
      cleanups[index]!();
    }
  };
}
