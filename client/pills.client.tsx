import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginButtonContentProps,
  type PluginButton,
  type PluginButtonIconProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  useRpc,
  usePaseo,
} from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ComponentType,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Image,
  type ImageStyle,
  Platform,
  Pressable,
  Text,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";
import { formatUsageAmount } from "../shared/amount.shared";
import { requestProviderEditor } from "./editor-request.client";
import {
  EM_DASH,
  formatUpdatedLabel,
  formatWhenHint,
  isShowingStaleReadings,
  limitsPollInterval,
  LIMITS_POLL_MS,
  LIVE_LIMITS_POLL_MS,
  quotaPacePercent,
  useTickingClock,
} from "./limits.client";
import {
  readUsageLimits,
  USAGE_LIMITS_QUERY_KEY,
  type UsageIcon,
  type UsageProviderSnapshot,
  type UsageWindow,
} from "../shared/limits.shared";
import { CodexBankedResetAction } from "./codex-reset.client";
import { clampPercent, UsageMeter, usageTone } from "./meter.client";
import {
  composerPillId,
  type ComposerPillEntry,
  matchesPillSelection,
  type PillMetrics,
  pillMetrics,
  type PillRingCell,
  type PillRingPair,
  pillRingCells,
  pillRingPair,
  type ResolvedPillSettings,
  resolvePillSettings,
  selectComposerPills,
  selectPillReading,
  usageWindowRows,
  withPairedReadout,
} from "../shared/pills.shared";
import { railTrackColor, seriesColor } from "../shared/palette.shared";

/**
 * Usage on the composer rail: the mark the host draws inside each pill, and
 * the usage card that opens when one is pressed. The host draws the button
 * and the dialog. Every rule about which reading a pill tracks lives in
 * `pills.shared.ts`.
 *
 * The label is not a component: the host renders one text line from the
 * contribution, so `contributeComposerPills` publishes it through the
 * registration the host hands back.
 */

const SETTINGS_SURFACE_ID = "settings";
/** The card is wide enough for a bar, and a bar states progress plainly. */
const CARD_METER_STYLE = "bar" as const;
/** The rail has room for one 14px shape, and a dial reads as a level there. */
const RAIL_METER_STYLE = "ring" as const;
/**
 * The slot the host hands a custom icon. `UsageMeter`'s rail ring is 14px too,
 * so a ring fills the slot exactly; the marks drawn inside the other styles
 * scale from the same number.
 */
const MARK_SLOT = 14;
/** The mark inside the ring, and the one above the bar, at the 14px slot. */
const RING_MARK_SIZE = 8;
const BAR_MARK_SIZE = 10;
const MARK_RADIUS = 4;
const MARK_TEXT_SIZE = 8;
/** The bar pinned under the pill's mark. */
const MARK_BAR_HEIGHT = 3;
/**
 * Concentric rings at the 14px slot: the outer ring's 2px stroke leaves a 10px
 * hole, and an 8px inner ring sits in it with a 1px gap either side. There is
 * no room left for the provider mark; the label beside it names the pill.
 */
const PAIR_STROKE = 2;
const PAIR_INNER_SIZE = 8;
/**
 * The pill the plugin draws itself (Paseo 0.20+) is 32px tall, as the host's
 * own pill is, because the composer reserves that much room for the rail. A
 * 26px ring then fills the pill's rounded left cap with a 2px margin, and its
 * hole is wide enough to hold the provider mark.
 */
const RAIL_PILL_HEIGHT = 32;
const RAIL_RING_SIZE = 26;
/** A bar or a bare mark has no hole to fill, so it stays closer to text height. */
const RAIL_MARK_SIZE = 18;
/**
 * A pool name is a word or two; past this it ellipsizes, so one provider with
 * a long pool name cannot stretch its pill across the rail.
 */
const RING_NAME_MAX_WIDTH = 88;
/** At this size a ring has room for a stroke the eye reads as a gauge. */
const LARGE_RING_SIZE = 20;
const LARGE_RING_STROKE = 3;

/**
 * Where the two rings of a pair sit. At the host's 14px slot there is no room
 * for a mark; at the plugin's own 26px the inner ring's hole holds one.
 */
function pairGeometry(size: number): { stroke: number; inner: number; mark: number } {
  if (size >= LARGE_RING_SIZE) {
    const stroke = PAIR_STROKE;
    // A 1px gap between the rings, and 2px around the mark.
    const inner = size - 2 * stroke - 2;
    return { stroke, inner, mark: inner - 2 * stroke - 4 };
  }
  return {
    stroke: Math.max(1, Math.round((size * PAIR_STROKE) / MARK_SLOT)),
    inner: Math.max(4, Math.round((size * PAIR_INNER_SIZE) / MARK_SLOT)),
    mark: 0,
  };
}
/** Below this a mark is a smudge, so the pair draws without one. */
const MIN_PAIR_MARK = 8;

/**
 * Both rings of a paired pill, coloured as the dashboard colours them: the
 * outer in the accent, the inner in the second series colour, either one
 * turning amber or red on its own usage.
 */
function PairedPillRings({
  pair,
  size,
  failed,
  theme,
  mark,
}: {
  pair: PillRingPair;
  size: number;
  failed: boolean;
  theme: PluginTheme;
  mark: { icon: UsageIcon | null; label: string; color: string };
}) {
  const { stroke, inner: innerSize, mark: markSize } = pairGeometry(size);
  const box = useMemo<{ outer: ViewStyle; inner: ViewStyle; mark: ViewStyle }>(
    () => ({
      outer: {
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      },
      inner: { position: "absolute" },
      mark: { position: "absolute" },
    }),
    [size],
  );
  const markStyles = useMemo(
    () =>
      markSize >= MIN_PAIR_MARK
        ? createMarkStyles(markSize, theme.colors.surface2, theme.colors.foreground)
        : null,
    [markSize, theme],
  );
  const danger = theme.colors.statusDanger;
  const rings = [
    {
      ring: pair.outer,
      ringSize: size,
      color: failed ? danger : usageTone(pair.outer.percentUsed, theme),
      name: "Outer 5h",
    },
    {
      ring: pair.inner,
      ringSize: innerSize,
      color: failed ? danger : usageTone(pair.inner.percentUsed, theme, seriesColor(theme, 1, 3)),
      name: "Inner weekly",
    },
  ];
  return (
    <View style={box.outer}>
      {rings.map(({ ring, ringSize, color, name }, index) => (
        <View key={ring.readingId} style={index === 0 ? undefined : box.inner}>
          <UsageMeter
            percentUsed={ring.percentUsed}
            percentFilled={ring.percentFilled}
            pacePercent={null}
            style={RAIL_METER_STYLE}
            scale="rail"
            ringSize={ringSize}
            ringStroke={stroke}
            trackColor={railTrackColor(theme)}
            toneColor={color}
            accessibilityLabel={`${name}: ${Math.round(ring.percentFilled)}%`}
            theme={theme}
            compact
          />
        </View>
      ))}
      {markStyles === null ? null : (
        <View style={box.mark}>
          <PillMark {...mark} styles={markStyles} />
        </View>
      )}
    </View>
  );
}

interface MarkStyles {
  /** The slot this mark draws in, so an icon can size itself to it. */
  size: number;
  box: ViewStyle;
  text: TextStyle;
  image: ImageStyle;
}

/**
 * A balance is green while it can still be spent, amber as it runs low, red at
 * nothing left. It is not a subscription window, so the quota thresholds would
 * paint a healthy credit balance in the accent colour and tell a reader nothing.
 */
function pillTone(metrics: PillMetrics | null, theme: PluginTheme): string {
  if (metrics?.readingKind === "balance") {
    const remaining = metrics.percentUsed === null ? 100 : 100 - metrics.percentUsed;
    if (remaining <= 10) return theme.colors.statusDanger;
    if (remaining <= 30) return theme.colors.statusWarning;
    return theme.colors.statusSuccess;
  }
  return usageTone(metrics?.percentUsed ?? 0, theme);
}

/** The provider mark at one of the pill's three sizes. */
function createMarkStyles(size: number, plate: string, foreground: string): MarkStyles {
  const radius = Math.max(2, Math.round((size * MARK_RADIUS) / MARK_SLOT));
  return {
    size,
    box: {
      width: size,
      height: size,
      borderRadius: radius,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: plate,
      flexShrink: 0,
    },
    // Two initials still have to read in the smallest slot the host hands out.
    text: {
      fontSize: Math.max(5, Math.round((size * MARK_TEXT_SIZE) / MARK_SLOT)),
      fontWeight: "600",
      color: foreground,
    },
    image: { width: size, height: size, borderRadius: radius, flexShrink: 0 },
  };
}

interface PillStyles {
  mark: MarkStyles;
  ringMark: MarkStyles;
  barMark: MarkStyles;
  ring: ViewStyle;
  ringMarkBox: ViewStyle;
  bar: ViewStyle;
  barTrack: ViewStyle;
  barFill: ViewStyle;
  cardBody: ViewStyle;
  cardTitle: TextStyle;
  cardHeadline: TextStyle;
  cardDetail: TextStyle;
  cardMeter: ViewStyle;
  cardRefresh: ViewStyle;
  cardWindow: ViewStyle;
  cardIconAction: ViewStyle;
  cardRow: ViewStyle;
  cardRule: ViewStyle;
  cardAction: TextStyle;
  terminalOutput: ViewStyle;
  terminalLine: TextStyle;
  terminalActions: ViewStyle;
}

function createPillStyles(theme: PluginTheme, plate: string, size: number): PillStyles {
  const muted = theme.colors.foregroundMuted;
  const foreground = theme.colors.foreground;
  // Stated at the 14px slot, so a host that hands a smaller one still gets a
  // mark that leaves the gauge around it readable.
  const ringMarkSize = Math.max(4, Math.round((size * RING_MARK_SIZE) / MARK_SLOT));
  const barMarkSize = Math.max(4, Math.round((size * BAR_MARK_SIZE) / MARK_SLOT));
  return {
    mark: createMarkStyles(size, plate, foreground),
    ringMark: createMarkStyles(ringMarkSize, plate, foreground),
    barMark: createMarkStyles(barMarkSize, plate, foreground),
    /**
     * `UsageMeter`'s rail ring is 14px and the host's slot is 14px, so the
     * gauge is the whole box; the mark sits on the hole in its middle.
     */
    ring: {
      width: size,
      height: size,
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
    },
    ringMarkBox: {
      position: "absolute",
      left: (size - ringMarkSize) / 2,
      top: (size - ringMarkSize) / 2,
    },
    /** Mark on top, its own progress bar pinned to the foot of the same box. */
    bar: {
      width: size,
      height: size,
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "space-between",
      flexShrink: 0,
    },
    // Darker than the meter's own default track: the host paints the pill
    // `surface2` while it is hovered, which would swallow the empty part.
    barTrack: {
      width: "100%",
      height: MARK_BAR_HEIGHT,
      borderRadius: MARK_BAR_HEIGHT / 2,
      backgroundColor: theme.colors.surface0,
      overflow: "hidden",
      flexShrink: 0,
    },
    barFill: {
      height: MARK_BAR_HEIGHT,
      borderRadius: MARK_BAR_HEIGHT / 2,
      backgroundColor: plate,
    },
    // The dialog supplies its own padding around these rows.
    cardBody: { gap: 2 },
    cardTitle: { fontSize: 14, fontWeight: "600", color: foreground },
    cardHeadline: { fontSize: 14, fontWeight: "600", color: foreground },
    cardDetail: { fontSize: 12, color: muted },
    cardMeter: { marginTop: 4, marginBottom: 6 },
    // A 24px target on a 13px glyph: small enough not to compete with the
    // title, big enough to press without aiming.
    cardRefresh: {
      width: 24,
      height: 24,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: 6,
      flexShrink: 0,
    },
    cardWindow: { gap: 4, marginTop: 6 },
    cardIconAction: {
      width: 24,
      height: 24,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: 6,
      flexShrink: 0,
    },
    cardRow: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
    },
    cardRule: {
      height: 1,
      marginVertical: 6,
      backgroundColor: theme.colors.border,
    },
    cardAction: { fontSize: 12, color: theme.colors.accent, flexShrink: 0 },
    /**
     * The live capture of the CLI the reader launched. A fixed ceiling rather
     * than a flowing height, so a chatty CLI cannot push the rest of the body
     * out of the dialog; the tail is what matters, and it stays in
     * view.
     */
    terminalOutput: {
      marginTop: 4,
      marginBottom: 2,
      padding: 8,
      borderRadius: 8,
      backgroundColor: theme.colors.surface0,
      gap: 2,
    },
    terminalLine: {
      fontSize: 10,
      lineHeight: 13,
      fontFamily: Platform.OS === "web" ? "monospace" : undefined,
      color: theme.colors.foregroundMuted,
    },
    terminalActions: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      marginTop: 2,
    },
  };
}

/**
 * A rail-sized provider mark. `ProviderMark` in `limits.client.tsx` draws the
 * card's 24-28px mark and needs that surface's whole stylesheet to do it, which
 * a 14px pill has no use for.
 */
function PillMark({
  icon,
  label,
  styles,
  color,
}: {
  icon: UsageIcon | null;
  label: string;
  styles: MarkStyles;
  color: string;
}) {
  if (icon?.kind === "image") {
    return (
      <Image accessibilityIgnoresInvertColors source={imageSource(icon.uri)} style={styles.image} />
    );
  }
  if (icon?.kind === "lucide") {
    return <Icon name={icon.name} size={styles.size} color={color} />;
  }
  const text = icon?.kind === "monogram" ? icon.text : label;
  return (
    <View style={styles.box}>
      <Text style={styles.text}>{text.slice(0, 2).toUpperCase()}</Text>
    </View>
  );
}

const imageSources = new Map<string, { uri: string }>();
function imageSource(uri: string): { uri: string } {
  const existing = imageSources.get(uri);
  if (existing !== undefined) {
    return existing;
  }
  const source = { uri };
  imageSources.set(uri, source);
  return source;
}

function findProvider(
  providers: readonly UsageProviderSnapshot[] | undefined,
  providerId: string,
): UsageProviderSnapshot | null {
  return providers?.find((provider) => provider.providerId === providerId) ?? null;
}

function directionalPacePercent(
  window: UsageWindow | null,
  now: number,
  valueMode: ResolvedPillSettings["value"],
): number | null {
  const pace = quotaPacePercent(window, now);
  return pace === null || valueMode === "used" ? pace : 100 - pace;
}

/**
 * The body a pill's dialog shows: the tracked reading in full, then one row
 * per other window so a weekly allowance is one glance away from a session
 * figure. The dialog supplies the surface and dismissal controls.
 */
function PillCard({
  provider,
  settings,
  metrics,
  styles,
  tone,
  theme,
  workspaceId,
  close,
}: {
  provider: UsageProviderSnapshot;
  settings: ResolvedPillSettings | null;
  metrics: PillMetrics | null;
  styles: PillStyles;
  tone: string;
  theme: PluginTheme;
  workspaceId: string;
  close: () => void;
}) {
  const now = useTickingClock();
  const { refreshing, refresh } = useProviderRefresh(provider.fetchedAt);
  const terminalRefresh = useTerminalRefresh(
    workspaceId,
    provider.authRefreshCommand ?? "",
    provider.label,
  );
  const valueMode = settings?.value ?? provider.display.value ?? "used";
  const headline = useMemo(() => {
    if (metrics === null || metrics.readout === null) {
      return null;
    }
    const suffix = valueMode === "remaining" ? "left" : "used";
    return metrics.percentUsed === null ? metrics.readout : `${metrics.readout} ${suffix}`;
  }, [metrics, valueMode]);
  const amounts = useMemo(
    () => (metrics === null ? null : trackedAmounts(provider, metrics)),
    [metrics, provider],
  );
  const resets = formatWhenHint("Resets", metrics?.resetsAt ?? null, now);
  const updated = formatUpdatedLabel(provider.fetchedAt, now, isShowingStaleReadings(provider));
  const others = useMemo(
    () => usageWindowRows(provider.readings, trackedReadingId(provider, metrics), valueMode),
    [metrics, provider, valueMode],
  );
  const headlineStyle = useMemo(() => [styles.cardHeadline, { color: tone }], [styles, tone]);
  const trackedWindow = useMemo(() => trackedReadingWindow(provider, metrics), [metrics, provider]);
  /**
   * Opens this provider's own editor and closes the dialog: once the settings
   * surface is what the reader is looking at, the card has said its piece.
   */
  const openProviderSettings = useCallback(() => {
    requestProviderEditor(provider.providerId);
    clientContext?.openScreen({ screenId: SETTINGS_SURFACE_ID });
    close();
  }, [close, provider.providerId]);

  return (
    <View style={styles.cardBody}>
      <View style={styles.cardRow}>
        <Text numberOfLines={1} style={styles.cardTitle}>
          {metrics === null || metrics.readingName === ""
            ? provider.label
            : `${provider.label} · ${metrics.readingName}`}
        </Text>
        <Pressable
          accessibilityLabel={`Refresh ${provider.label} usage`}
          accessibilityRole="button"
          accessibilityState={refreshing ? CARD_BUSY : CARD_IDLE}
          disabled={refreshing}
          onPress={refresh}
          style={styles.cardRefresh}
        >
          <Icon
            name="RefreshCw"
            size={13}
            color={refreshing ? theme.colors.foregroundMuted : theme.colors.foreground}
          />
        </Pressable>
      </View>
      {headline === null ? null : <Text style={headlineStyle}>{headline}</Text>}
      {metrics === null || metrics.percentFilled === null ? null : (
        <View style={styles.cardMeter}>
          <UsageMeter
            percentUsed={metrics.percentUsed ?? 0}
            percentFilled={metrics.percentFilled}
            pacePercent={directionalPacePercent(trackedWindow, now, valueMode)}
            style={CARD_METER_STYLE}
            trackColor={theme.colors.surface0}
            theme={theme}
            compact
          />
        </View>
      )}
      {amounts === null ? null : <Text style={styles.cardDetail}>{amounts}</Text>}
      {resets === null ? null : <Text style={styles.cardDetail}>{resets}</Text>}
      {provider.notice === null ? null : <Text style={styles.cardDetail}>{provider.notice}</Text>}
      {provider.error === null ? null : <Text style={styles.cardDetail}>{provider.error}</Text>}
      <CodexBankedResetAction provider={provider} theme={theme} compact />
      {provider.authRefreshCommand === null ? null : terminalRefresh.status === "idle" ? (
        <Pressable
          accessibilityLabel={`Refresh ${provider.label} credentials by running ${provider.authRefreshCommand}`}
          accessibilityRole="button"
          onPress={terminalRefresh.start}
        >
          <Text style={styles.cardAction}>Refresh via terminal</Text>
        </Pressable>
      ) : (
        <>
          <View style={styles.terminalOutput}>
            <Text style={styles.terminalLine}>
              {terminalRefresh.lines.length === 0
                ? `Starting \`${provider.authRefreshCommand}\`…`
                : terminalRefresh.lines.join("\n")}
            </Text>
          </View>
          <View style={styles.terminalActions}>
            <Text style={styles.cardDetail}>
              {terminalRefresh.status === "running" ? "Running…" : "Done."}
            </Text>
            {terminalRefresh.status === "running" ? (
              <Pressable
                accessibilityLabel={`Stop refreshing ${provider.label} credentials`}
                accessibilityRole="button"
                onPress={terminalRefresh.stop}
              >
                <Text style={styles.cardAction}>Stop</Text>
              </Pressable>
            ) : null}
          </View>
        </>
      )}
      {others.length === 0 ? null : (
        <>
          <View style={styles.cardRule} />
          {others.map((row) => (
            <View key={row.id} style={styles.cardWindow}>
              <View style={styles.cardRow}>
                <Text numberOfLines={1} style={styles.cardDetail}>
                  {row.name}
                </Text>
                <Text style={styles.cardDetail}>{row.readout}</Text>
              </View>
              {row.percentFilled === null ? null : (
                <UsageMeter
                  percentUsed={row.percentUsed ?? 0}
                  percentFilled={row.percentFilled}
                  pacePercent={directionalPacePercent(row.window, now, valueMode)}
                  style={CARD_METER_STYLE}
                  trackColor={theme.colors.surface0}
                  theme={theme}
                  compact
                />
              )}
            </View>
          ))}
        </>
      )}
      <View style={styles.cardRule} />
      <View style={styles.cardRow}>
        <Text numberOfLines={1} style={styles.cardDetail}>
          {refreshing ? "Refreshing…" : (updated ?? provider.label)}
        </Text>
        <Pressable
          accessibilityLabel={`${provider.label} settings`}
          accessibilityRole="button"
          onPress={openProviderSettings}
          style={styles.cardIconAction}
        >
          <Icon name="Settings2" size={13} color={theme.colors.accent} />
        </Pressable>
      </View>
    </View>
  );
}

const CARD_BUSY = { busy: true, disabled: true };
const CARD_IDLE = { busy: false, disabled: false };
/**
 * How stale a reading has to be before opening a card is worth a vendor call.
 * Anthropic throttles its own quota endpoint after very few requests, so a
 * refresh on every press would spend that budget on numbers that just arrived.
 */
const REFRESH_ON_OPEN_AFTER_MS = 60_000;

/**
 * Forces a vendor read and publishes it to the shared snapshot. Opening the
 * card refreshes on its own when the numbers have aged; the button always
 * refreshes, because a reader who presses it is asking about now.
 */
function useProviderRefresh(fetchedAt: string | null): {
  refreshing: boolean;
  refresh: () => void;
} {
  const readSnapshot = useRpc(readUsageLimits);
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const runRefresh = useCallback(() => {
    setRefreshing(true);
    void (async () => {
      try {
        const snapshot = await readSnapshot({ refresh: true });
        queryClient.setQueryData(USAGE_LIMITS_QUERY_KEY, snapshot);
      } catch (error: unknown) {
        // The last good numbers stay on the card, and the provider's own
        // notice explains why they did not move.
        console.warn("[usage-monitor] refresh failed", error);
      } finally {
        setRefreshing(false);
      }
    })();
  }, [queryClient, readSnapshot]);
  const aged =
    fetchedAt === null || Date.now() - new Date(fetchedAt).getTime() > REFRESH_ON_OPEN_AFTER_MS;
  useEffect(() => {
    if (aged) {
      runRefresh();
    }
    // Runs once per open: the card mounts on press and unmounts on close.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return { refreshing, refresh: runRefresh };
}

/**
 * Derived rather than imported: `PaseoApi`/`PaseoTerminalHandle` live in
 * `@getpaseo/client`, and the compiler rejects a client bundle that imports
 * that specifier directly — only `usePaseo()`'s own return type is reachable
 * from here.
 */
type TerminalRefreshApi = ReturnType<typeof usePaseo>;
type TerminalHandle = Awaited<ReturnType<TerminalRefreshApi["terminals"]["create"]>>;

/** How often the CLI's own output is re-read while a refresh terminal runs. */
const TERMINAL_REFRESH_POLL_MS = 1_000;
/**
 * Starting the CLI is enough to refresh its token (see docs/CREDENTIALS.md);
 * nothing here waits for it to exit. A fixed ceiling always ends the run, so a
 * CLI that hangs at an interactive prompt this plugin never drives cannot
 * leave a process running unattended.
 */
const TERMINAL_REFRESH_TIMEOUT_MS = 20_000;
/** Compact card, compact tail: the reader watches the CLI start, not its history. */
const TERMINAL_OUTPUT_MAX_LINES = 6;

export type TerminalRefreshStatus = "idle" | "running" | "done";

export interface TerminalRefreshState {
  status: TerminalRefreshStatus;
  lines: string[];
}

export const TERMINAL_REFRESH_IDLE: TerminalRefreshState = { status: "idle", lines: [] };

export type TerminalRefreshEvent =
  | { type: "start" }
  | { type: "output"; lines: string[] }
  | { type: "finish" }
  | { type: "failed"; message: string };

/**
 * The pure state transition, kept apart from the hook so it is testable
 * without rendering: `start` always resets, `output`/`finish` are no-ops once
 * the run has already ended, and `failed` moves straight to `done` carrying
 * the one line that explains why.
 */
export function terminalRefreshReducer(
  state: TerminalRefreshState,
  event: TerminalRefreshEvent,
): TerminalRefreshState {
  switch (event.type) {
    case "start":
      return { status: "running", lines: [] };
    case "output":
      return state.status === "running"
        ? { status: "running", lines: event.lines.slice(-TERMINAL_OUTPUT_MAX_LINES) }
        : state;
    case "finish":
      return state.status === "running" ? { status: "done", lines: state.lines } : state;
    case "failed":
      return { status: "done", lines: [event.message] };
    default:
      return state;
  }
}

/**
 * Runs the CLI that owns a stale credential, visibly, so the reader watches
 * their own tool refresh its own token rather than this plugin guessing at an
 * OAuth flow it does not own — the same trap CodexBar's direct-refresh path
 * fell into by minting a token from a CLI's own refresh token and desyncing
 * it. Only ever runs from an explicit press: never on a poll, never retried
 * automatically, and never sent a keystroke, because starting the CLI is the
 * whole remedy.
 */
function useTerminalRefresh(
  workspaceId: string,
  command: string,
  providerLabel: string,
): {
  status: TerminalRefreshStatus;
  lines: string[];
  start: () => void;
  stop: () => void;
} {
  const paseo = usePaseo();
  const readSnapshot = useRpc(readUsageLimits);
  const queryClient = useQueryClient();
  const [state, dispatch] = useReducer(terminalRefreshReducer, TERMINAL_REFRESH_IDLE);
  const statusRef = useRef<TerminalRefreshStatus>(state.status);
  statusRef.current = state.status;
  const handleRef = useRef<TerminalHandle | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const teardown = useCallback(async () => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    const handle = handleRef.current;
    handleRef.current = null;
    if (handle === null) return;
    try {
      await handle.kill();
    } catch {
      // Already gone; nothing left to clean up.
    }
  }, []);

  const finish = useCallback(() => {
    void teardown();
    dispatch({ type: "finish" });
    void (async () => {
      try {
        const snapshot = await readSnapshot({ refresh: true });
        queryClient.setQueryData(USAGE_LIMITS_QUERY_KEY, snapshot);
      } catch (error: unknown) {
        console.warn("[usage-monitor] post-terminal-refresh read failed", error);
      }
    })();
  }, [queryClient, readSnapshot, teardown]);

  const start = useCallback(() => {
    if (statusRef.current === "running") {
      return;
    }
    dispatch({ type: "start" });
    void (async () => {
      try {
        const handle = await paseo.terminals.create({
          workspaceId,
          command,
          name: `Refresh ${providerLabel} credentials`,
        });
        handleRef.current = handle;
        pollRef.current = setInterval(() => {
          void (async () => {
            try {
              const result = await handle.capture({ stripAnsi: true });
              dispatch({ type: "output", lines: result.lines });
            } catch {
              // The terminal may have already exited; the timeout settles state.
            }
          })();
        }, TERMINAL_REFRESH_POLL_MS);
        timeoutRef.current = setTimeout(finish, TERMINAL_REFRESH_TIMEOUT_MS);
      } catch (error: unknown) {
        dispatch({
          type: "failed",
          message: `Could not start \`${command}\`: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    })();
  }, [command, finish, paseo, providerLabel, workspaceId]);

  useEffect(() => () => void teardown(), [teardown]);

  return { status: state.status, lines: state.lines, start, stop: finish };
}

/** The tracked reading's window, so the card's bar can carry a pace marker. */
function trackedReadingWindow(
  provider: UsageProviderSnapshot,
  metrics: PillMetrics | null,
): UsageWindow | null {
  if (metrics === null) {
    return null;
  }
  const reading = provider.readings.find((candidate) => candidate.id === metrics.readingId);
  return reading !== undefined && reading.kind === "quota" ? reading.window : null;
}

function trackedReadingId(
  _provider: UsageProviderSnapshot,
  metrics: PillMetrics | null,
): string | null {
  return metrics?.readingId ?? null;
}

/** "498k / 1m tokens" for the tracked reading, when the vendor states both sides. */
function trackedAmounts(provider: UsageProviderSnapshot, metrics: PillMetrics): string | null {
  const reading = provider.readings.find((candidate) => candidate.id === metrics.readingId);
  if (reading === undefined || reading.kind === "rate") {
    return null;
  }
  if (reading.kind === "balance") {
    if (reading.remaining === null) {
      return null;
    }
    const total =
      reading.total === null
        ? null
        : formatUsageAmount(reading.total, reading.unit, reading.currency);
    const left = formatUsageAmount(reading.remaining, reading.unit, reading.currency);
    return total === null ? `${left} left` : `${left} of ${total} left`;
  }
  if (reading.used === null) {
    return reading.remaining === null
      ? null
      : `${formatUsageAmount(reading.remaining, reading.unit)} ${reading.unit} left`;
  }
  const used = formatUsageAmount(reading.used, reading.unit);
  if (reading.limit === null) {
    return `${used} ${reading.unit}`;
  }
  return `${used} / ${formatUsageAmount(reading.limit, reading.unit)} ${reading.unit}`;
}

/**
 * One icon per provider, cached: the host remounts a button when its icon
 * component identity changes, so building a new one on every poll would reset
 * the pill on a one-minute cycle.
 */
const pillIcons = new Map<string, ComponentType<PluginButtonIconProps>>();

/** One cached component per provider and agent model, so a poll reuses it. */
function pillVariantKey(
  providerId: string,
  model: string | null,
  modelLabel: string | null,
  readingId: string | null,
): string {
  return `${providerId}\u0000${model ?? ""}\u0000${modelLabel ?? ""}\u0000${readingId ?? ""}`;
}

/**
 * A ring pill on the self-drawn rail stands for one ring, so it pins that
 * ring's reading over whatever the provider's settings would pick.
 */
function pillSettingsFor(
  provider: UsageProviderSnapshot | null,
  readingId: string | null,
): ResolvedPillSettings | null {
  const settings = provider === null ? null : resolvePillSettings(provider.display);
  if (settings === null || readingId === null) return settings;
  return { ...settings, reading: readingId };
}

export function pillIconFor(
  providerId: string,
  model: string | null = null,
  modelLabel: string | null = null,
  readingId: string | null = null,
): ComponentType<PluginButtonIconProps> {
  const key = pillVariantKey(providerId, model, modelLabel, readingId);
  const existing = pillIcons.get(key);
  if (existing !== undefined) {
    return existing;
  }
  function UsagePillIcon({ theme, size }: PluginButtonIconProps) {
    const readSnapshot = useRpc(readUsageLimits);
    // Shares the panel's key, so the rail costs no extra request and both
    // surfaces always agree on the numbers.
    const { data } = useQuery({
      queryKey: USAGE_LIMITS_QUERY_KEY,
      queryFn: () => readSnapshot({ refresh: false }),
      refetchInterval: (query) => limitsPollInterval(query.state.data),
      refetchOnWindowFocus: Platform.OS === "web",
    });
    const provider = findProvider(data?.providers, providerId);
    const settings = pillSettingsFor(provider, readingId);
    const reading =
      provider === null || settings === null
        ? null
        : selectPillReading(
            provider.readings,
            settings.reading,
            model,
            provider.fallbackModel,
            modelLabel,
          );
    const metrics = reading === null || settings === null ? null : pillMetrics(reading, settings);
    const pair =
      provider === null || settings === null
        ? null
        : pillRingPair(provider.readings, metrics?.readingId ?? null, settings);
    // The tone carries the provider's own health, so a failed fetch reads as
    // danger whatever the last number said.
    const tone =
      provider?.status === "error" ? theme.colors.statusDanger : pillTone(metrics, theme);
    const styles = useMemo(() => createPillStyles(theme, tone, size), [theme, tone, size]);
    const markIcon = provider?.icon ?? null;
    const markLabel = provider?.label ?? providerId;
    const mark = useMemo(
      () => ({ icon: markIcon, label: markLabel, color: tone }),
      [markIcon, markLabel, tone],
    );
    /**
     * A provider that has not opted onto the rail, one set to no gauge, or a
     * reading with no ceiling to draw: the mark alone still says which
     * provider the pill belongs to.
     */
    if (
      settings === null ||
      settings.style === "none" ||
      metrics === null ||
      metrics.percentFilled === null
    ) {
      return <PillMark {...mark} styles={styles.mark} />;
    }
    if (pair !== null) {
      return (
        <PairedPillRings
          pair={pair}
          size={size}
          failed={provider?.status === "error"}
          theme={theme}
          mark={mark}
        />
      );
    }
    if (settings.style === "ring") {
      return (
        <View style={styles.ring}>
          <UsageMeter
            percentUsed={metrics.percentUsed ?? 0}
            percentFilled={metrics.percentFilled}
            pacePercent={null}
            style={RAIL_METER_STYLE}
            scale="rail"
            ringSize={size}
            ringStroke={size >= LARGE_RING_SIZE ? LARGE_RING_STROKE : undefined}
            trackColor={railTrackColor(theme)}
            theme={theme}
            compact
          />
          <View style={styles.ringMarkBox}>
            <PillMark {...mark} styles={styles.ringMark} />
          </View>
        </View>
      );
    }
    return (
      <View style={styles.bar}>
        <PillMark {...mark} styles={styles.barMark} />
        <View style={styles.barTrack}>
          <View style={[styles.barFill, { width: `${clampPercent(metrics.percentFilled)}%` }]} />
        </View>
      </View>
    );
  }
  UsagePillIcon.displayName = `UsagePillIcon(${providerId})`;
  pillIcons.set(key, UsagePillIcon);
  return UsagePillIcon;
}

/**
 * One card body per provider, cached for the same reason its icon is.
 */
const pillContents = new Map<string, ComponentType<PluginButtonContentProps>>();

export function pillContentFor(
  providerId: string,
  model: string | null = null,
  modelLabel: string | null = null,
  readingId: string | null = null,
): ComponentType<PluginButtonContentProps> {
  const key = pillVariantKey(providerId, model, modelLabel, readingId);
  const existing = pillContents.get(key);
  if (existing !== undefined) {
    return existing;
  }
  function UsagePillCard({ theme, workspaceId, close }: PluginButtonContentProps) {
    const readSnapshot = useRpc(readUsageLimits);
    const { data } = useQuery({
      queryKey: USAGE_LIMITS_QUERY_KEY,
      queryFn: () => readSnapshot({ refresh: false }),
      refetchInterval: (query) => limitsPollInterval(query.state.data),
      refetchOnWindowFocus: Platform.OS === "web",
    });
    const provider = findProvider(data?.providers, providerId);
    const settings = pillSettingsFor(provider, readingId);
    const reading =
      provider === null || settings === null
        ? null
        : selectPillReading(
            provider.readings,
            settings.reading,
            model,
            provider.fallbackModel,
            modelLabel,
          );
    const metrics = reading === null || settings === null ? null : pillMetrics(reading, settings);
    const tone =
      provider?.status === "error" ? theme.colors.statusDanger : pillTone(metrics, theme);
    // The card draws no mark, but it shares the stylesheet, and the rail slot
    // is what its mark sizes are stated at.
    const styles = useMemo(() => createPillStyles(theme, tone, MARK_SLOT), [theme, tone]);
    // Nothing to draw before the first snapshot lands, and nothing to draw if
    // the provider has since left it.
    if (provider === null) {
      return null;
    }
    return (
      <PillCard
        provider={provider}
        settings={settings}
        metrics={metrics}
        styles={styles}
        tone={tone}
        theme={theme}
        workspaceId={workspaceId}
        close={close}
      />
    );
  }
  UsagePillCard.displayName = `UsagePillCard(${providerId})`;
  pillContents.set(key, UsagePillCard);
  return UsagePillCard;
}

/**
 * The host renders exactly one text line per pill, so the three things the old
 * two-slot pill drew separately are joined here. The host always renders text —
 * an omitted label falls back to the title — so an empty join falls back to the
 * provider's own name.
 */
export function composerPillLabel(
  provider: UsageProviderSnapshot,
  settings: ResolvedPillSettings,
  metrics: PillMetrics | null,
): string {
  const parts: string[] = [];
  if (settings.label === "provider") {
    parts.push(provider.label);
  }
  if (settings.label === "reading" && metrics !== null) {
    parts.push(metrics.readingName);
  }
  if (settings.readout === "percent" || settings.readout === "amount") {
    // A stale reading keeps its number: the last good one beats a dash, and
    // the card says why it did not move.
    parts.push(metrics?.readout ?? EM_DASH);
  }
  const joined = parts.filter((part) => part !== "").join(" · ");
  return joined === "" ? provider.label : joined;
}

/** The label for one entry, from the snapshot the poll last published. */
function entryLabel(
  provider: UsageProviderSnapshot | null,
  entry: ComposerPillEntry,
  model: string | null,
  modelLabel: string | null,
): string {
  if (provider === null) {
    return entry.providerLabel;
  }
  const reading = selectPillReading(
    provider.readings,
    entry.settings.reading,
    model,
    provider.fallbackModel,
    modelLabel,
  );
  const metrics = reading === null ? null : pillMetrics(reading, entry.settings);
  const paired =
    metrics === null
      ? null
      : withPairedReadout(
          metrics,
          pillRingPair(provider.readings, metrics.readingId, entry.settings),
          entry.settings,
        );
  return composerPillLabel(provider, entry.settings, paired);
}

function pillAction(target: WantedPill): Pick<PluginButton, "icon" | "behavior"> {
  const { entry, model, modelLabel, title } = target;
  const Mark = pillIconFor(entry.providerId, model, modelLabel);
  const Card = pillContentFor(entry.providerId, model, modelLabel);
  const listeners = new Set<() => void>();
  let open = false;
  const getOpen = () => open;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  function setOpen(next: boolean): void {
    if (open === next) return;
    open = next;
    for (const listener of listeners) listener();
  }
  const dialog = { onOpenChange: setOpen, close: () => setOpen(false) };

  // The host omits the chevron for actions. Mount its dialog alongside the
  // mark so the action can still show the provider's full usage card.
  function UsagePillActionIcon(props: PluginButtonIconProps) {
    const showDetails = useSyncExternalStore(subscribe, getOpen);
    return (
      <>
        <Mark {...props} />
        {showDetails && (
          <Modal title={title} open onOpenChange={dialog.onOpenChange}>
            <Modal.Content>
              <Card {...props} close={dialog.close} />
            </Modal.Content>
          </Modal>
        )}
      </>
    );
  }

  return { icon: UsagePillActionIcon, behavior: { kind: "action", onPress: () => setOpen(true) } };
}

/**
 * A pill's live registration with the host. The handle updates the button in
 * place, so a pill whose text changes keeps its identity and its place on the
 * rail; only a pill that is no longer wanted is removed and re-added.
 */
interface Registration {
  handle: PluginButtonRegistration;
  /** The one contribution field `update` cannot change, so a change here re-registers. */
  workspaceId: string;
  title: string;
  label: string;
  /** The agent model the icon and detail card were built for. */
  model: string | null;
  /** The catalog label that named its primary pool. */
  modelLabel: string | null;
}

interface AgentSelection {
  workspaceId: string;
  /** The harness a rule matches on `harness`. */
  provider: string | null;
  /** Qualified `vendor/model` id a rule matches on `provider` and `model`. */
  model: string | null;
}

interface AgentUpsert {
  kind: "upsert";
  agent: {
    id: string;
    workspaceId?: string | null;
    provider?: string | null;
    model?: string | null;
  };
}
interface AgentRemoval {
  kind: "remove";
  agentId: string;
}
type AgentUpdate = AgentUpsert | AgentRemoval;
type PaseoAgents = ReturnType<typeof usePaseo>["agents"];
type PaseoAgentListOptions = NonNullable<Parameters<PaseoAgents["list"]>[0]>;
type PaseoAgentListResult = Awaited<ReturnType<PaseoAgents["list"]>>;
type AgentDirectory = PaseoAgentListResult;
/**
 * The host hands back an untyped subscription, so this names only what the loop
 * reads. Typing it from `@getpaseo/protocol` would need that package installed
 * locally, which a plugin with no build step does not have.
 */
type AgentObservation = {
  subscribe(observer: {
    snapshot(directory: AgentDirectory): void;
    update(message: { type: string; payload?: unknown }): void;
  }): () => void;
  release(): Promise<void>;
};

function registrationKey(agentId: string, providerId: string): string {
  return `${agentId}\u0000${providerId}`;
}

interface WantedPill {
  agentId: string;
  workspaceId: string;
  entry: ComposerPillEntry;
  /**
   * The rings this pill stacks, on the self-drawn rail, each named by its
   * pool. Empty for a provider with no ring to draw, which shows its mark and
   * readout instead.
   */
  rings: readonly PillRingCell[];
  title: string;
  label: string;
  model: string | null;
  modelLabel: string | null;
}

/**
 * Pills are per agent, and the host wants one registration per composer, so the
 * live set is the cross product of open agents and the providers whose rules
 * accept that agent's own harness and model. The icon reads the numbers itself;
 * this loop decides which pills exist and what text each one carries.
 */
export function contributeComposerPills(client: PluginClientContext): () => void {
  // The card content gets theme, host and layout, and no way to open
  // anything. The client entrypoint is the only place holding that capability,
  // so the card body borrows it from here rather than duplicating navigation.
  clientContext = client;
  // Paseo 0.20 lets a plugin draw the whole pill; older hosts draw it from a
  // 14px icon and a line of text.
  const pillItems = typeof client.addComposerPillItem === "function";
  const removePillItem = pillItems
    ? client.addComposerPillItem({
        id: RAIL_ITEM_ID,
        title: "Usage",
        Component: UsageRailItem,
      })
    : undefined;
  const selectionByAgent = new Map<string, AgentSelection>();
  const registrations = new Map<string, Registration>();
  let entries: ComposerPillEntry[] = [];
  let providers: readonly UsageProviderSnapshot[] = [];
  let live = false;
  let stopped = false;
  const lifetime = new AbortController();
  function releaseObservation(handle: AgentObservation): void {
    void handle.release().catch((error: unknown) => {
      console.warn("[usage-monitor] agent observation release failed", error);
    });
  }
  let observation: AgentObservation | undefined;
  /**
   * Model id to the catalog label the harness shows. The pill uses it to find
   * the pool a model actually bills to: Antigravity names an orchestrator by
   * its id but puts the primary model — `Orchestrator (Argon)` — in the label.
   */
  const modelLabelsByProvider = new Map<string, Map<string, string>>();
  const catalogState = new Map<string, "loading" | "loaded">();

  function modelLabelFor(selection: AgentSelection): string | null {
    if (selection.provider === null || selection.model === null) return null;
    const labels = modelLabelsByProvider.get(selection.provider);
    if (labels === undefined) return null;
    const exact = labels.get(selection.model);
    if (exact !== undefined) return exact;
    // Some harnesses record a shorter id than the catalog lists; the catalog
    // entry then extends the agent's with a suffix (`…-g1-pro`).
    let best: string | null = null;
    let bestId = "";
    for (const [id, label] of labels) {
      if (!id.startsWith(`${selection.model}-`) || id.length <= bestId.length) continue;
      best = label;
      bestId = id;
    }
    return best;
  }

  async function ensureCatalogs(): Promise<void> {
    const providersToLoad = new Set<string>();
    for (const selection of selectionByAgent.values()) {
      if (selection.provider === null || catalogState.has(selection.provider)) continue;
      providersToLoad.add(selection.provider);
    }
    if (providersToLoad.size === 0) return;
    for (const provider of providersToLoad) catalogState.set(provider, "loading");
    await Promise.all(
      [...providersToLoad].map(async (provider) => {
        try {
          const listModels = client.paseo.providers.listModels;
          const result = await listModels(
            provider as Parameters<typeof client.paseo.providers.listModels>[0],
          );
          const labels = new Map<string, string>();
          for (const model of result.models ?? []) {
            labels.set(model.id, model.label);
            for (const alias of model.aliases ?? []) labels.set(alias, model.label);
          }
          modelLabelsByProvider.set(provider, labels);
        } catch (error) {
          // A provider whose catalog cannot be read keeps the id-based rules.
          console.warn("[usage-monitor] model catalog read failed", error);
          modelLabelsByProvider.set(provider, new Map());
        }
        catalogState.set(provider, "loaded");
      }),
    );
    if (!stopped) sync();
  }

  function sync(): void {
    if (stopped) {
      return;
    }
    const wanted = new Map<string, WantedPill>();
    for (const [agentId, selection] of selectionByAgent) {
      for (const entry of entries) {
        if (!matchesPillSelection(entry.pill, selection)) {
          continue;
        }
        const modelLabel = modelLabelFor(selection);
        wanted.set(registrationKey(agentId, entry.providerId), {
          agentId,
          workspaceId: selection.workspaceId,
          entry,
          title: `${entry.providerLabel} usage`,
          label: entryLabel(
            findProvider(providers, entry.providerId),
            entry,
            selection.model,
            modelLabel,
          ),
          model: selection.model,
          modelLabel,
          rings: [],
        });
      }
    }
    if (pillItems) {
      publishRail([...wanted.values()].map((pill) => withRings(pill, providers)));
      void ensureCatalogs();
      return;
    }
    for (const [key, registration] of registrations) {
      const target = wanted.get(key);
      // The host copies the workspace once, so a pill that moves pane is a new
      // registration rather than an update; everything else publishes in place.
      if (target === undefined || target.workspaceId !== registration.workspaceId) {
        registration.handle.remove();
        registrations.delete(key);
        continue;
      }
      if (registration.title !== target.title) {
        registration.handle.update({ title: target.title });
        registration.title = target.title;
      }
      if (registration.label !== target.label) {
        registration.handle.update({ label: target.label });
        registration.label = target.label;
      }
      // A different model, or the catalog label that names its primary pool,
      // can change which reading the pill tracks; the icon captures that
      // choice, so the button is rebuilt when either changes.
      if (registration.model !== target.model || registration.modelLabel !== target.modelLabel) {
        registration.handle.update(pillAction(target));
        registration.model = target.model;
        registration.modelLabel = target.modelLabel;
      }
    }
    for (const [key, target] of wanted) {
      if (registrations.has(key)) {
        continue;
      }
      const { agentId, workspaceId, entry, title, label, model, modelLabel } = target;
      const handle = client.addComposerPill({
        id: composerPillId(entry.providerId),
        workspaceId,
        agentId,
        button: {
          title,
          label,
          ...pillAction(target),
        },
      });
      registrations.set(key, { handle, workspaceId, title, label, model, modelLabel });
    }
    void ensureCatalogs();
  }

  function trackAgent(agent: {
    id: string;
    workspaceId?: string | null;
    provider?: string | null;
    model?: string | null;
  }): boolean {
    const workspaceId = agent.workspaceId;
    if (typeof workspaceId !== "string" || workspaceId === "") {
      return false;
    }
    const selection: AgentSelection = {
      workspaceId,
      provider: agent.provider ?? null,
      model: agent.model ?? null,
    };
    const previous = selectionByAgent.get(agent.id);
    if (
      previous !== undefined &&
      previous.workspaceId === selection.workspaceId &&
      previous.provider === selection.provider &&
      previous.model === selection.model
    ) {
      return false;
    }
    selectionByAgent.set(agent.id, selection);
    return true;
  }

  /**
   * The subscription only reports changes, so a page that opens onto idle
   * agents would see none of them. The list is the starting state the
   * subscription then keeps current.
   */
  async function refresh(): Promise<void> {
    const [snapshot, directory] = await Promise.all([
      client.rpc(readUsageLimits, { refresh: false }),
      client.paseo.agents.list(),
    ]);
    if (stopped) {
      return;
    }
    entries = selectComposerPills(snapshot.providers);
    providers = snapshot.providers;
    live = snapshot.providers.some((provider) => provider.live);
    for (const entry of directory.entries) {
      trackAgent(entry.agent);
    }
    sync();
  }

  function refreshQuietly(): void {
    refresh().catch((error: unknown) => {
      // The rail is ambient: a failed read leaves the pills that already exist
      // showing their last numbers, and the panel reports the error properly.
      console.warn("[usage-monitor] composer pill refresh failed", error);
    });
  }

  function onAgentUpdate(update: AgentUpdate): void {
    if (update.kind === "remove") {
      if (selectionByAgent.delete(update.agentId)) sync();
      return;
    }
    if (trackAgent(update.agent)) sync();
  }

  // Older hosts broadcast updates to local listeners. Since 0.9, each
  // plugin owns an observation instead of borrowing the app's stream.
  const ownsObservation =
    "observeEvents" in client.paseo && typeof client.paseo.observeEvents === "function";
  const unsubscribe = ownsObservation ? undefined : client.paseo.agents.subscribe(onAgentUpdate);
  if (ownsObservation) {
    void (
      client.paseo.agents.list({
        subscribe: {},
        signal: lifetime.signal,
      } as PaseoAgentListOptions & { signal: AbortSignal }) as Promise<
        AgentDirectory & { subscription: AgentObservation }
      >
    )
      .then((directory) => {
        const handle = directory.subscription;
        if (stopped) {
          releaseObservation(handle);
          return undefined;
        }
        observation = handle;
        handle.subscribe({
          snapshot(snapshot) {
            if (stopped) return;
            // A redelivered snapshot is the whole directory again: an agent
            // that vanished while the subscription was down is gone, not idle.
            // `refresh()` must not do this — its plain list can be one page.
            const present = new Set(snapshot.entries.map((entry) => entry.agent.id));
            for (const agentId of selectionByAgent.keys()) {
              if (!present.has(agentId)) selectionByAgent.delete(agentId);
            }
            for (const entry of snapshot.entries) {
              trackAgent(entry.agent);
            }
            sync();
          },
          update(message) {
            if (message.type === "agent_update") onAgentUpdate(message.payload as AgentUpdate);
          },
        });
        return undefined;
      })
      .catch((error: unknown) => {
        if (!stopped) console.warn("[usage-monitor] agent observation failed", error);
      });
  }

  refreshQuietly();
  // Re-armed rather than fixed, so a watched file source gets the shorter poll
  // as soon as one appears in the snapshot.
  let timer: ReturnType<typeof setTimeout> | undefined;
  function scheduleRefresh(): void {
    timer = setTimeout(
      () => {
        refreshQuietly();
        scheduleRefresh();
      },
      live ? LIVE_LIMITS_POLL_MS : LIMITS_POLL_MS,
    );
  }
  scheduleRefresh();

  return () => {
    stopped = true;
    lifetime.abort();
    if (observation) releaseObservation(observation);
    clearTimeout(timer);
    unsubscribe?.();
    for (const registration of registrations.values()) {
      registration.handle.remove();
    }
    registrations.clear();
    removePillItem?.();
    publishRail([]);
  };
}

/** The one composer pill item; it draws every usage pill of the agent it sits under. */
const RAIL_ITEM_ID = "usage";

/**
 * The pills each agent's rail shows, published by the control loop for the
 * item to draw. An agent whose pills did not change keeps its array, so only
 * the rails that changed re-render.
 */
let railPills = new Map<string, readonly WantedPill[]>();
const railListeners = new Set<() => void>();
const NO_PILLS: readonly WantedPill[] = [];

/**
 * A ring provider stacks every ring it has in its one pill, each named by its
 * pool with no number: the ring already says how full it is. A provider with
 * no ring to draw keeps its mark-and-number pill.
 */
function withRings(pill: WantedPill, providers: readonly UsageProviderSnapshot[]): WantedPill {
  const provider = findProvider(providers, pill.entry.providerId);
  if (provider === null) return pill;
  const rings = pillRingCells(provider.readings, pill.entry.settings);
  return rings.length === 0 ? pill : { ...pill, rings };
}

function railPillKey(pill: WantedPill): string {
  return JSON.stringify([
    pill.entry.providerId,
    pill.rings,
    pill.workspaceId,
    pill.title,
    pill.label,
    pill.model,
    pill.modelLabel,
    pill.entry.settings,
  ]);
}

function samePills(left: readonly WantedPill[], right: readonly WantedPill[]): boolean {
  return (
    left.length === right.length &&
    left.every((pill, index) => {
      const other = right[index];
      return other !== undefined && railPillKey(pill) === railPillKey(other);
    })
  );
}

function publishRail(wanted: Iterable<WantedPill>): void {
  const grouped = new Map<string, WantedPill[]>();
  for (const pill of wanted) {
    const list = grouped.get(pill.agentId) ?? [];
    list.push(pill);
    grouped.set(pill.agentId, list);
  }
  const next = new Map<string, readonly WantedPill[]>();
  let changed = grouped.size !== railPills.size;
  for (const [agentId, pills] of grouped) {
    const previous = railPills.get(agentId);
    if (previous !== undefined && samePills(previous, pills)) {
      next.set(agentId, previous);
    } else {
      next.set(agentId, pills);
      changed = true;
    }
  }
  if (!changed) return;
  railPills = next;
  for (const listener of railListeners) listener();
}

function subscribeRail(listener: () => void): () => void {
  railListeners.add(listener);
  return () => railListeners.delete(listener);
}

/** What the rail under one agent shows. Exported for tests. */
export function composerRailPills(agentId: string): readonly WantedPill[] {
  return railPills.get(agentId) ?? NO_PILLS;
}

function UsageRailItem(props: PluginComposerPillItemProps) {
  const { agentId } = props;
  const getPills = useCallback(() => composerRailPills(agentId), [agentId]);
  const pills = useSyncExternalStore(subscribeRail, getPills, getPills);
  const row = useMemo<ViewStyle>(
    () => ({ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }),
    [],
  );
  const rowRef = useRef<View>(null);
  const hasPills = pills.length > 0;
  useEffect(() => (hasPills ? wheelScrollsTrack(rowRef.current) : undefined), [hasPills]);
  if (!hasPills) return null;
  // One line, never wrapped: the composer reserves one line for its track. The
  // host's track is itself a sideways scroller that already settles touch
  // swipes against the panes around it, so the pills sit in it as they are; a
  // scroller of our own would take those swipes from it.
  return (
    <View ref={rowRef} style={row}>
      {pills.map((pill) => (
        <UsageRailPill key={pill.entry.providerId} pill={pill} {...props} />
      ))}
    </View>
  );
}

/** The host's composer track scroller, by the test id Paseo gives it. */
const TRACK_SCROLLER_SELECTOR = '[data-testid="composer-track-scroll"]';
/** Pixels per line when a wheel reports lines rather than pixels. */
const WHEEL_LINE_PX = 16;

/**
 * On the web a mouse wheel only scrolls vertically, so the host's sideways
 * track would not move under it. This turns a vertical wheel over the track
 * into sideways scroll, and lets it fall through to the page once the track
 * is at that end or has nothing to scroll. A trackpad's sideways swipe is
 * already horizontal and is left alone, as is any wheel the host handled.
 */
function wheelScrollsTrack(row: View | null): (() => void) | undefined {
  if (Platform.OS !== "web" || row === null) return undefined;
  const element = row as unknown as HTMLElement;
  if (typeof element.closest !== "function") return undefined;
  const track = element.closest<HTMLElement>(TRACK_SCROLLER_SELECTOR);
  if (track === null) return undefined;
  const onWheel = (event: WheelEvent) => {
    if (event.defaultPrevented || event.ctrlKey) return;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    const room = track.scrollWidth - track.clientWidth;
    if (room <= 0) return;
    const delta = event.deltaMode === 1 ? event.deltaY * WHEEL_LINE_PX : event.deltaY;
    const next = Math.min(room, Math.max(0, track.scrollLeft + delta));
    if (next === track.scrollLeft) return;
    event.preventDefault();
    track.scrollLeft = next;
  };
  track.addEventListener("wheel", onWheel, { passive: false });
  return () => track.removeEventListener("wheel", onWheel);
}

interface RailPillStyles {
  body: ViewStyle;
  bodyRing: ViewStyle;
  bodyRings: ViewStyle;
  ringCell: ViewStyle;
  ringName: TextStyle;
  bodyActive: ViewStyle;
  label: TextStyle;
}

/**
 * The host pill's own measurements — 32px tall, fully rounded, 12px sides —
 * so the plugin's pills sit beside Paseo's without looking foreign. A ring
 * pill drops its left padding to 2px so the ring nests in the rounded cap.
 */
function createRailPillStyles(theme: PluginTheme): RailPillStyles {
  return {
    body: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      height: RAIL_PILL_HEIGHT,
      maxWidth: 200,
      paddingHorizontal: 12,
      borderRadius: RAIL_PILL_HEIGHT / 2,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    bodyRing: {
      paddingLeft: (RAIL_PILL_HEIGHT - 2 - RAIL_RING_SIZE) / 2,
      gap: 6,
    },
    /** Rings side by side at the one pill height, each name right of its ring. */
    bodyRings: { gap: 10, maxWidth: undefined },
    ringCell: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 },
    ringName: {
      fontSize: 13,
      color: theme.colors.foregroundMuted,
      maxWidth: RING_NAME_MAX_WIDTH,
    },
    bodyActive: { backgroundColor: theme.colors.surface2 },
    label: { fontSize: 13, color: theme.colors.foregroundMuted, flexShrink: 1 },
  };
}

function UsageRailPill({
  pill,
  theme,
  host,
  layout,
  workspaceId,
  agentId,
}: PluginComposerPillItemProps & { pill: WantedPill }) {
  const { entry, model, modelLabel, title, label, rings } = pill;
  const [hovered, setHovered] = useState(false);
  const [open, setOpen] = useState(false);
  const Mark = pillIconFor(entry.providerId, model, modelLabel);
  // A stacked pill's card opens on its first ring; the card lists the rest.
  const Card = pillContentFor(entry.providerId, model, modelLabel, rings[0]?.readingId ?? null);
  const styles = useMemo(() => createRailPillStyles(theme), [theme]);
  const ring = entry.settings.style === "ring";
  const context = { context: "agent" as const, workspaceId, agentId };
  const close = useCallback(() => setOpen(false), []);
  const show = useCallback(() => setOpen(true), []);
  const hoverIn = useCallback(() => setHovered(true), []);
  const hoverOut = useCallback(() => setHovered(false), []);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        onPress={show}
        onHoverIn={hoverIn}
        onHoverOut={hoverOut}
        style={[
          styles.body,
          ring && styles.bodyRing,
          rings.length > 1 && styles.bodyRings,
          (hovered || open) && styles.bodyActive,
        ]}
      >
        {rings.length > 0 ? (
          rings.map((cell) => {
            const RingMark = pillIconFor(entry.providerId, model, modelLabel, cell.readingId);
            return (
              <View key={cell.readingId} style={styles.ringCell}>
                <RingMark
                  theme={theme}
                  host={host}
                  layout={layout}
                  {...context}
                  size={RAIL_RING_SIZE}
                  color={theme.colors.foregroundMuted}
                />
                <Text numberOfLines={1} style={styles.ringName}>
                  {cell.name}
                </Text>
              </View>
            );
          })
        ) : (
          <>
            <Mark
              theme={theme}
              host={host}
              layout={layout}
              {...context}
              size={ring ? RAIL_RING_SIZE : RAIL_MARK_SIZE}
              color={theme.colors.foregroundMuted}
            />
            <Text numberOfLines={1} style={styles.label}>
              {label}
            </Text>
          </>
        )}
      </Pressable>
      {open && (
        <Modal title={title} open onOpenChange={setOpen}>
          <Modal.Content>
            <Card theme={theme} host={host} layout={layout} {...context} close={close} />
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}

/**
 * The client entrypoint is the only place holding navigation, so the card
 * borrows it from here to reach the settings surface.
 */
let clientContext: PluginClientContext | null = null;
