// Unified poster card — the ONE anatomy for every anime/episode poster across
// the app. Replaces the 4+ competing card variants that previously diverged
// (home anime card, search result, related card, my-list card, catalog card).
//
// Slot-based so each call site composes its own overlay furniture without
// forking the card itself:
//   • topLeft / topRight   — badges, remove buttons, status pills
//   • bottomLeft / bottomRight — MAL rating, completion badge, type tag
//   • centerOverlay        — play hint, resolving spinner
//   • footer               — full-width ribbon (e.g. relation type)
//   • rank                 — editorial numeral (home trending)
//   • newBadge             — "جديد" pill
//
// All posters share: 2:3 artwork-first plate, R.lg crisp corner, hairline
// border, ambient lift (no per-card glow), bottom scrim so overlay text clears
// AA, RTL right-aligned Arabic title (Cairo). One vocabulary, one feel.

import { memo, useState, type ReactNode } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { LogoLoader } from "./LogoLoader";
import { Image } from "expo-image";
import { LinearGradient } from "expo-linear-gradient";
import { Ionicons } from "@expo/vector-icons";
import { C, R, TAr, ABSOLUTE_FILL } from "../lib/theme";
import { posterUrl } from "../lib/img";
import { t } from "../lib/i18n";
import type { CardLayout } from "../lib/cardLayout";
import { useSuppressed, useContentState } from "../lib/contentFilter";
import { openContentActions } from "./ContentActionSheet";

export const INLINE_POSTER_BADGE = { position: "relative" as const, top: 0, right: 0, bottom: 0, left: 0 };

/** Height of the overlaid title band at the bottom of a grid poster. */
export const GRID_TITLE_BAND = 48;

export interface PosterCardProps {
  identity?: import("../lib/contentIdentity").ContentTarget;
  image?: string | null;
  title: string;
  onPress: () => void;
  onLongPress?: () => void;
  width: number;
  layout?: CardLayout;
  /** Poster aspect ratio. Defaults to 2/3 (standard anime poster). */
  aspectRatio?: number;
  /** Editorial rank numeral overlaid bottom-left (home trending). */
  rank?: number;
  /** "جديد" pill, top-left. */
  newBadge?: boolean;
  /** Overlay furniture — each rendered absolutely if provided. */
  topLeft?: ReactNode;
  topRight?: ReactNode;
  bottomLeft?: ReactNode;
  bottomRight?: ReactNode;
  /** Centered overlay (play hint / resolving spinner). */
  centerOverlay?: ReactNode;
  /** Full-width bar across the poster bottom (relation ribbon). */
  footer?: ReactNode;
  /** Spinner overlay while a tap resolves. */
  loading?: boolean;
  /** Disable press (no source href yet). */
  disabled?: boolean;
  /** Title line clamp in list layout; grid titles always fit two poster lines. */
  titleLines?: number;
  /** Muted subtitle under the title — rendered in list layout only. */
  subtitle?: string;
  /** Recycling key for expo-image caching. */
  recyclingKey?: string;
  /** Touch-down hook: screens start the detail load here (warmAnimeDetail). */
  onPressIn?: () => void;
}

export const PosterCard = memo(function PosterCard({
  image,
  title, identity,
  onPress,
  onLongPress,
  width,
  layout = "comfortable",
  aspectRatio = 2 / 3,
  rank,
  newBadge,
  topLeft,
  topRight,
  bottomLeft,
  bottomRight,
  centerOverlay,
  footer,
  loading = false,
  disabled = false,
  titleLines = 2,
  subtitle,
  recyclingKey,
  onPressIn,
}: PosterCardProps) {
  // Serve witanime posters right-sized as WebP via Photon; fall back to the raw
  // URL if the sized fetch errors. failedUri self-resets on recycle because a
  // new `image` prop yields a new `sized` that won't match the stale value.
  const [failedUri, setFailedUri] = useState<string | null>(null);
  const row = layout === "list";
  const plateWidth = row ? 84 : width;
  const sized = posterUrl(image, plateWidth);
  const uri = failedUri === sized ? image ?? undefined : sized;
  // Personal hides remove the card. Safe mode keeps its blurred cover.
  const cstate = useContentState(title);
  const covered = cstate !== "ok";
  const target = { href: recyclingKey, ...identity, title, image };
  const hidden = useSuppressed(target);
  if (hidden || cstate === "hidden") return null;
  const handleLongPress = onLongPress ?? (() => openContentActions(target));
  const handlePress = onPress;
  // List layout keeps a readable inline caption; grid layouts carry the title
  // ON the poster, so a grid cell is exactly one artwork and no caption can
  // ever add space between rows.
  const dubbed = isDubbedHref(target.href);
  const caption = (
    <View style={s.listBody}>
      <Text style={s.title} numberOfLines={Math.min(titleLines, 2)} ellipsizeMode="tail">{title}</Text>
      {subtitle ? <Text style={s.subtitle} numberOfLines={1}>{subtitle}</Text> : null}
      <View style={s.listMeta}>{dubbed && <DubBadge />}{topLeft}{topRight}{bottomLeft}{bottomRight}</View>
      {footer}
    </View>
  );
  const gridTitle = (
    <View style={s.titleBand} pointerEvents="none">
      <Text
        style={[s.gridTitle, layout === "compact" && s.gridTitleCompact]}
        numberOfLines={2}
        ellipsizeMode="tail"
        maxFontSizeMultiplier={1.2}
      >
        {title}
      </Text>
    </View>
  );
  return (
    <Pressable
      disabled={disabled}
      onPressIn={onPressIn}
      onPress={handlePress}
      onLongPress={handleLongPress}
      delayLongPress={300}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={subtitle}
      accessibilityState={{ disabled, busy: loading }}
      style={({ pressed }) => [
        { width },
        row && s.listCard,
        pressed && { opacity: 0.85, transform: [{ scale: 0.97 }] },
      ]}
    >
      {row ? caption : null}
      <View style={[s.plate, { width: plateWidth, aspectRatio }]}>
        {uri ? (
          <Image
            source={{ uri }}
            style={ABSOLUTE_FILL}
            contentFit="cover"
            cachePolicy="memory-disk"
            recyclingKey={recyclingKey}
            transition={200}
            blurRadius={covered ? 45 : undefined}
            onError={() => { if (sized && sized !== image) setFailedUri(sized); }}
          />
        ) : (
          <View style={[ABSOLUTE_FILL, s.fallback]}>
            <Ionicons name="image-outline" size={26} color={C.textMuted} />
          </View>
        )}

        {/* Bottom scrim — guarantees overlay text clears WCAG AA over art. */}
        <LinearGradient
          colors={["transparent", "rgba(10,10,11,0.55)", "rgba(10,10,11,0.92)"]}
          locations={[0, 0.55, 1]}
          style={s.scrim}
        />

        {/* Rank numeral — editorial, oversized, sits behind badges. */}
        {rank != null && (
          <Text style={s.rank}>{rank}</Text>
        )}

        {/* Slot furniture — each corner pair shares one wrapping row so the
            pills can never overlap on narrow (3-column) cards; when both don't
            fit, the left one drops to its own line instead. */}
        {!row && (dubbed || newBadge || topLeft || topRight) ? (
          <View style={[s.slotRow, s.topRow]} pointerEvents="box-none">
            {topRight ? <View style={s.slot}>{topRight}</View> : null}
            {dubbed ? <View style={[s.slot, s.slotLeft]}><DubBadge /></View> : newBadge ? (
              <View style={[s.slot, s.slotLeft, s.newBadge]}>
                <Text style={s.newBadgeText}>{t.newBadge}</Text>
              </View>
            ) : topLeft ? <View style={[s.slot, s.slotLeft]}>{topLeft}</View> : null}
          </View>
        ) : null}
        {!row && (bottomLeft || bottomRight) ? (
          <View style={[s.slotRow, s.bottomRow]} pointerEvents="box-none">
            {bottomRight ? <View style={s.slot}>{bottomRight}</View> : null}
            {bottomLeft ? <View style={[s.slot, s.slotLeft]}>{bottomLeft}</View> : null}
          </View>
        ) : null}
        {centerOverlay ? <View style={s.center}>{centerOverlay}</View> : null}
        {!row ? footer : null}
        {!row ? gridTitle : null}

        {covered && (
          <View style={s.coverOverlay} pointerEvents="none">
            <Ionicons name={"alert-circle"} size={row ? 18 : 24} color="#fff" />
            {!row ? <Text style={s.coverText}>{"+18 محتوى حساس"}</Text> : null}
          </View>
        )}

        {loading && (
          <View style={s.loadingOverlay} pointerEvents="none">
            <LogoLoader color="#fff" />
          </View>
        )}
      </View>
    </Pressable>
  );
});

/* ── Slot helpers ──────────────────────────────
 * Reusable overlay pieces call sites compose into the slots, so the chrome
 * vocabulary stays consistent without each screen reinventing a pill. */

/** Compact dark pill for a corner — used by type tags, source tags, etc. */
export function isDubbedHref(href?: string | null) {
  return !!href && /^https:\/\/www\.stardima\.com\/(?:tvshow|movie|play)\//i.test(href);
}

export function DubBadge() {
  return <View style={s.dubBadge}>
    <Ionicons name="mic" size={11} color={C.textOnAccent} />
    <Text style={s.dubText}>مدبلج</Text>
  </View>;
}

export function PosterPill({
  children,
  tint,
  style,
}: {
  children: ReactNode;
  tint?: string;
  style?: any;
}) {
  return (
    <View style={[s.pill, tint ? { backgroundColor: tint } : null, style]}>
      {children}
    </View>
  );
}

/** Small circular control button pinned to a corner (remove / download). */
export function PosterCornerBtn({
  icon,
  onPress,
  tint = "#fff",
  size = 15,
  style,
  label,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  onPress: () => void;
  tint?: string;
  size?: number;
  style?: any;
  label?: string;
}) {
  return (
    <Pressable
      onPress={(e) => { e.stopPropagation?.(); onPress(); }}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={8}
      style={[s.cornerBtn, style]}
    >
      <Ionicons name={icon} size={size} color={tint} />
    </Pressable>
  );
}

/** Centered play hint (continue-watching / my-list). */
export function PosterPlayHint() {
  return (
    <View style={s.playHint}>
      <Ionicons name="play" size={14} color={C.textOnAccent} />
    </View>
  );
}

const s = StyleSheet.create({
  plate: {
    borderRadius: R.lg,
    overflow: "hidden",
    backgroundColor: C.surface,
  },
  fallback: {
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: C.surface,
  },
  scrim: {
    position: "absolute",
    bottom: 0, left: 0, right: 0,
    height: "55%",
  },

  // Rank — oversized editorial numeral, bottom-left, behind furniture.
  rank: {
    position: "absolute",
    bottom: GRID_TITLE_BAND - 2, left: -4,
    fontSize: 48, fontWeight: "900", lineHeight: 48, letterSpacing: -1.5,
    color: "#ffffff",
    fontFamily: "Outfit_900Black",
    textShadowColor: "rgba(0,0,0,0.6)",
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 4,
    opacity: 0.95,
  },

  // NEW badge — top-left reserved spot (clears the rank).
  dubBadge: { backgroundColor: C.accent, flexDirection: "row-reverse", alignItems: "center", gap: 2, borderRadius: 7, paddingHorizontal: 5, paddingVertical: 1 },
  dubText: { color: C.textOnAccent, fontFamily: "Cairo_700Bold", fontSize: 10, lineHeight: 17 },
  newBadge: {
    backgroundColor: C.ember,
    borderRadius: R.xs, paddingHorizontal: 7, paddingVertical: 3,
  },
  newBadgeText: {
    color: C.textOnAccent, fontSize: 9, fontWeight: "700", letterSpacing: 0.8,
    fontFamily: "Cairo_700Bold",
  },

  // Slot anchors
  // row-reverse puts the first child (right slot) on the right; direction ltr
  // stops Arabic-locale devices flipping it. Margins, not gap (Yoga bug with
  // gap + row-reverse).
  slotRow: {
    position: "absolute", left: 6, right: 6, zIndex: 3,
    direction: "ltr", flexDirection: "row-reverse", flexWrap: "wrap",
  },
  topRow: { top: 6, alignItems: "flex-start" },
  bottomRow: { bottom: GRID_TITLE_BAND + 6, alignItems: "flex-end" },
  slot: { margin: 2, maxWidth: "100%" },
  slotLeft: { marginRight: "auto" }, // keeps left slots left, alone or wrapped
  center: {
    ...ABSOLUTE_FILL,
    alignItems: "center", justifyContent: "center",
    zIndex: 2,
  },

  // Reusable pieces
  pill: {
    flexDirection: "row", alignItems: "center", gap: 3,
    backgroundColor: "rgba(0,0,0,0.7)", borderRadius: R.sm,
    paddingHorizontal: 7, paddingVertical: 3,
    borderWidth: 1, borderColor: "rgba(255,255,255,0.12)",
  },
  cornerBtn: {
    width: 36, height: 36, borderRadius: R.sm,
    backgroundColor: "rgba(0,0,0,0.6)",
    alignItems: "center", justifyContent: "center",
  },
  playHint: {
    width: 36, height: 36, borderRadius: R.circle,
    backgroundColor: C.ember,
    alignItems: "center", justifyContent: "center",
  },

  coverOverlay: {
    ...ABSOLUTE_FILL,
    alignItems: "center", justifyContent: "center",
    backgroundColor: "rgba(10,10,14,0.55)",
    paddingBottom: GRID_TITLE_BAND / 2,
    zIndex: 1,
  },
  coverText: {
    color: "#fff", fontSize: 11, marginTop: 4, textAlign: "center",
    fontFamily: "Cairo_700Bold", paddingHorizontal: 6,
  },

  loadingOverlay: {
    ...ABSOLUTE_FILL,
    alignItems: "center", justifyContent: "center",
    backgroundColor: "rgba(10,10,11,0.55)",
  },

  // Grid poster title — overlaid on the artwork above the scrim. The band is a
  // fixed height so bottom badges stay put and no title can grow the card.
  titleBand: {
    position: "absolute", left: 0, right: 0, bottom: 0,
    height: GRID_TITLE_BAND, justifyContent: "flex-end",
    paddingHorizontal: 8, paddingBottom: 6,
  },
  gridTitle: {
    fontFamily: "Cairo_600SemiBold", fontWeight: "600" as const,
    fontSize: 12, lineHeight: 17, color: "#FFFFFF",
    textAlign: "right", includeFontPadding: false,
    textShadowColor: "rgba(0,0,0,0.65)",
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 3,
  },
  gridTitleCompact: { fontSize: 11, lineHeight: 16 },

  // List layout caption.
  listCard: { flexDirection: "row", alignItems: "center", padding: 12, borderRadius: R.lg, backgroundColor: C.surfaceContainer },
  listBody: { flex: 1, marginRight: 14, minWidth: 0 },
  listMeta: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", gap: 8, marginTop: 12 },
  title: {
    ...TAr.bodySmall,
    fontSize: 16,
    lineHeight: 26,
    flexShrink: 1,
    includeFontPadding: false,
    color: C.text,
    textAlign: "right",
  },
  subtitle: {
    ...TAr.caption,
    color: C.textMuted,
    marginTop: 2,
    textAlign: "right",
  },
});
