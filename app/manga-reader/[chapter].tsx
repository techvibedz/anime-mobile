import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AppState,
  FlatList,
  Modal,
  PanResponder,
  PixelRatio,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  KeyboardAvoidingView,
  Platform,
  AccessibilityInfo,
  useWindowDimensions,
  View,
} from "react-native";
import { LogoLoader } from "../../components/LogoLoader";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { StatusBar } from "expo-status-bar";
import { MangaPageImage } from "../../components/MangaPageImage";
import { cachedImageSize, isTileHost, pageColumns, parseImageSize, planPage, probeImageSize, type ImageSize, type PageLayout } from "../../lib/manga/tiles";
import { normFuzzy } from "../../lib/fuzzy";
import { chapterNumberKey } from "../../lib/manga/aggregate";
import { useReducedMotion } from "../../lib/motion";
import { Ionicons } from "@expo/vector-icons";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { cancelAnimation, runOnJS, useAnimatedStyle, useSharedValue, withDecay, withTiming } from "react-native-reanimated";
import * as ScreenOrientation from "expo-screen-orientation";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { M, MT, MANGA_FILL } from "../../lib/manga/design";
import { t } from "../../lib/i18n";
import { chapterImageReferer, fetchReadableChapter } from "../../lib/manga/readable";
import { fetchMergedDetail } from "../../lib/manga/aggregate";
import { decodeReaderRef, type ChapterCopy, type MergedChapter, type MergedMangaDetail } from "../../lib/manga/types";
import {
  flushMangaStore,
  getMangaProgress,
  mangaChapterReadKey,
  markMangaChapterRead,
  saveMangaProgress,
  setMangaChapterRead,
  useReadChapters,
} from "../../lib/manga/store";
import { openMangaDetail, replaceMangaReader } from "../../lib/manga/nav";
import { ChapterRow } from "../../components/ChapterRow";
import { MangaState } from "../../components/MangaUI";

type ReaderMode = "vertical" | "paged" | "pagedV";
type ReaderDirection = "ltr" | "rtl";
type RotationPref = "auto" | "locked";
type FitMode = "width" | "screen" | "height" | "stretch" | "original" | "smart";

interface ReaderPrefs {
  mode: ReaderMode;
  direction: ReaderDirection;
  rotation: RotationPref;
  fit: FitMode;
  /** Auto-scroll speed level, 1 (slowest) … AUTO_LEVELS (fastest). */
  autoSpeed: number;
}

const PREFS_KEY = "manga_reader_prefs_v2";
const RATIOS_KEY = "manga_page_ratios_v1";
const DEFAULT_PREFS: ReaderPrefs = { mode: "vertical", direction: "rtl", rotation: "auto", fit: "width", autoSpeed: 4 };

// ── auto-scroll ──────────────────────────────────────────────────────────────
// Continuous mode scrolls at AUTO_PX_PER_SEC[level-1] (dp/s); the paged modes
// turn a page every AUTO_PAGE_SECONDS[level-1] seconds.
const AUTO_PX_PER_SEC = [20, 35, 50, 70, 95, 125, 160, 200, 250, 320];
const AUTO_PAGE_SECONDS = [14, 12, 10, 8.5, 7, 6, 5, 4, 3.2, 2.5];
const AUTO_LEVELS = AUTO_PX_PER_SEC.length;

/** Screen stays on while auto-scrolling (nobody touches the phone). Required
 * lazily: an install whose binary lacks the native module must not crash. */
function setKeepAwake(on: boolean): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const keepAwake = require("expo-keep-awake") as typeof import("expo-keep-awake");
    if (on) void keepAwake.activateKeepAwakeAsync("manga-autoscroll").catch(() => {});
    else void Promise.resolve(keepAwake.deactivateKeepAwake("manga-autoscroll")).catch(() => {});
  } catch {
    // native module missing on this build — the screen timeout still applies
  }
}

const FIT_MODES: FitMode[] = ["width", "screen", "height", "stretch", "original", "smart"];

// ── aspect-ratio cache (persisted) ───────────────────────────────────────────
// Knowing a page's ratio before its bitmap arrives keeps placeholder heights
// correct, which is what makes the continuous scroll anchor stable and the
// page edges uniform.
const ratioCache = new Map<string, number>();
// Natural pixel width (memory-only) — feeds the "original size" fit mode and
// intrinsic-size fit mode.
const naturalWidthCache = new Map<string, number>();
// Last measured page ratio (session-only). Consecutive pages in a chapter are
// almost always the same shape, so seeding the next page's box with the
// previous page's ratio lets it decode once at (nearly) its final size instead
// of decoding a small placeholder bitmap and re-decoding at full size on every
// first read.
let recentRatio = 0;

/** Keep intrinsic dimensions without retaining decoded image references. */
function noteNaturalWidth(uri: string, width: number): number {
  const known = naturalWidthCache.get(uri) ?? 0;
  if (width > known) naturalWidthCache.set(uri, width);
  return Math.max(known, width > 0 ? width : 0);
}
let ratiosLoaded = false;
let ratioSaveTimer: ReturnType<typeof setTimeout> | null = null;

async function loadRatioCache(): Promise<void> {
  if (ratiosLoaded) return;
  ratiosLoaded = true;
  try {
    const raw = await AsyncStorage.getItem(RATIOS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && value > 0) ratioCache.set(key, value);
    }
  } catch {
    // corrupt cache — start fresh
  }
}

// Hosts that ignore Range (answer 200 with the whole file) — probing them
// would download every page twice, so they fall back to measured heights.
const rangeBlockedHosts = new Set<string>();
const hostOf = (uri: string) => uri.match(/^https?:\/\/([^/]+)/i)?.[1]?.toLowerCase() ?? "";

/** Header-only size probe (first 32 KB) that seeds the page's ratio. Skips
 * hosts that don't honour Range. */
async function probePageRatio(uri: string, headers: Record<string, string>): Promise<void> {
  if (ratioCache.has(uri)) return;
  const host = hostOf(uri);
  if (!host || rangeBlockedHosts.has(host)) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(uri, { signal: controller.signal, headers: { ...headers, Range: "bytes=0-32767" } });
    if (res.status !== 206) {
      if (res.ok) rangeBlockedHosts.add(host);
      return;
    }
    const size = parseImageSize(new Uint8Array(await res.arrayBuffer()).subarray(0, 32768));
    if (size && !ratioCache.has(uri)) {
      noteNaturalWidth(uri, size.width);
      rememberRatio(uri, size.height / size.width);
    }
  } catch {
    // network hiccup — the page measures itself when it renders
  } finally {
    clearTimeout(timer);
  }
}

function persistRatioCache(): void {
  const out: Record<string, number> = {};
  let count = 0;
  for (const [key, value] of ratioCache) {
    out[key] = value;
    if (++count >= 4000) break;
  }
  void AsyncStorage.setItem(RATIOS_KEY, JSON.stringify(out)).catch(() => {});
}

// The continuous reader's getItemLayout reads ratioCache; it re-lays out when
// a page's real ratio becomes known.
const ratioListeners = new Set<() => void>();

function rememberRatio(uri: string, ratio: number): void {
  if (!(ratio > 0) || ratioCache.get(uri) === ratio) return;
  if (ratio > 0.4 && ratio < 16) recentRatio = ratio;
  ratioCache.set(uri, ratio);
  for (const listener of ratioListeners) listener();
  if (ratioCache.size > 4500) {
    const keys = ratioCache.keys();
    for (let i = 0; i < 1500; i++) {
      const key = keys.next().value;
      if (key === undefined) break;
      ratioCache.delete(key);
    }
  }
  if (ratioSaveTimer) return;
  ratioSaveTimer = setTimeout(() => {
    ratioSaveTimer = null;
    persistRatioCache();
  }, 3000);
}

// ── helpers ──────────────────────────────────────────────────────────────────

function clamp(value: number, min: number, max: number): number {
  "worklet";
  return Math.min(max, Math.max(min, value));
}

// Pinch may dip below 1× / past 5× while the fingers are down (elastic feel);
// on release it settles back inside [1×, 5×].
const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
const MIN_PINCH = 0.6;
const MAX_PINCH = 6;
const SETTLE = { duration: 220 };

/** Pan bound on one axis: how far the scaled content may slide before an edge
 * of it would leave the screen (0 when it's smaller than the screen). */
function panLimit(scale: number, content: number, view: number): number {
  "worklet";
  return Math.max(0, (scale * content - view) / 2);
}

/** Past the bound the content follows the finger at a fraction — rubber band. */
function rubber(value: number, limit: number): number {
  "worklet";
  if (value > limit) return limit + (value - limit) * 0.35;
  if (value < -limit) return -limit + (value + limit) * 0.35;
  return value;
}

/** Pinch zoom anchored at the fingers + one-finger pan while zoomed. Shared by
 * the paged pages and the continuous list. `panAxis: "x"` leaves vertical drags
 * to the scrolling list underneath. `contentW/H` are the fitted content size at
 * 1×; 0 means "same as the measured view". */
function useZoomGestures({
  contentW,
  contentH,
  panAxis,
  scrollGesture,
  onInteract,
  onZoomChange,
  onPinchingChange,
}: {
  contentW: number;
  contentH: number;
  panAxis: "x" | "both";
  scrollGesture: unknown;
  onInteract: () => void;
  onZoomChange: (zoomed: boolean) => void;
  onPinchingChange?: (pinching: boolean) => void;
}) {
  const scale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  // Measured size of the gesture view — focal points are relative to it, so
  // its real center (not the window's) is the transform origin.
  const viewW = useSharedValue(0);
  const viewH = useSharedValue(0);
  const cW = useSharedValue(contentW);
  const cH = useSharedValue(contentH);
  useEffect(() => {
    cW.value = contentW;
    cH.value = contentH;
  }, [cW, cH, contentW, contentH]);
  // Incremental pinch: each frame is applied relative to the previous one, so
  // finger drift pans and a finger lifting (focal jump) doesn't move the page.
  const last = useSharedValue({ scale: 1, fx: 0, fy: 0, n: 0 });
  const panStart = useSharedValue({ x: 0, y: 0, tx: 0, ty: 0 });
  const pinching = useSharedValue(false);
  // Worklets read this synchronously (React state lags behind the UI thread).
  const zoomFlag = useSharedValue(false);
  const zoomedRef = useRef(false);

  const setZoom = useCallback(
    (on: boolean) => {
      zoomedRef.current = on;
      onZoomChange(on);
    },
    [onZoomChange],
  );
  const setPinching = useCallback((on: boolean) => onPinchingChange?.(on), [onPinchingChange]);

  const onLayout = useCallback(
    (event: { nativeEvent: { layout: { width: number; height: number } } }) => {
      viewW.value = event.nativeEvent.layout.width;
      viewH.value = event.nativeEvent.layout.height;
    },
    [viewW, viewH],
  );

  const reset = useCallback(() => {
    cancelAnimation(scale);
    cancelAnimation(tx);
    cancelAnimation(ty);
    zoomFlag.value = false;
    scale.value = withTiming(1, SETTLE);
    tx.value = withTiming(0, SETTLE);
    ty.value = withTiming(0, SETTLE);
    if (zoomedRef.current) setZoom(false);
  }, [scale, tx, ty, zoomFlag, setZoom]);

  const pinch = useMemo(
    () =>
      Gesture.Pinch()
        // NOT blocksExternalGesture: a one-finger touch keeps the pinch
        // undecided until lift, so a swipe landing mid-fling stopped the fling
        // and its drag never reached the list. The list is frozen during a
        // real pinch via scrollEnabled={!pinching} instead.
        .simultaneousWithExternalGesture(scrollGesture as never)
        .onStart((event) => {
          cancelAnimation(scale);
          cancelAnimation(tx);
          cancelAnimation(ty);
          pinching.value = true;
          last.value = { scale: event.scale, fx: event.focalX, fy: event.focalY, n: event.numberOfPointers };
          runOnJS(setPinching)(true);
          runOnJS(onInteract)();
        })
        .onUpdate((event) => {
          const prev = last.value;
          if (!pinching.value || event.numberOfPointers !== prev.n || prev.scale <= 0) {
            last.value = { scale: event.scale, fx: event.focalX, fy: event.focalY, n: event.numberOfPointers };
            return;
          }
          const s0 = scale.value;
          const s1 = clamp(s0 * (event.scale / prev.scale), MIN_PINCH, MAX_PINCH);
          const k = s1 / s0;
          const hw = viewW.value / 2;
          const hh = viewH.value / 2;
          // The content point that was under the fingers last frame lands
          // under the fingers now (origin = view center).
          const nx = event.focalX - hw - k * (prev.fx - hw - tx.value);
          const ny = event.focalY - hh - k * (prev.fy - hh - ty.value);
          // Loose leash while pinching (exact bounds are applied on release).
          const slackX = panLimit(s1, cW.value || viewW.value, viewW.value) + hw;
          const slackY = panLimit(s1, cH.value || viewH.value, viewH.value) + hh;
          scale.value = s1;
          tx.value = clamp(nx, -slackX, slackX);
          ty.value = clamp(ny, -slackY, slackY);
          last.value = { scale: event.scale, fx: event.focalX, fy: event.focalY, n: event.numberOfPointers };
          if (s1 > 1.02 && !zoomFlag.value) {
            zoomFlag.value = true;
            runOnJS(setZoom)(true);
          }
        })
        .onFinalize(() => {
          if (!pinching.value) return;
          pinching.value = false;
          runOnJS(setPinching)(false);
          // Settle inside [1×, 5×] and inside the pan bounds — no gaps.
          let target = clamp(scale.value, MIN_ZOOM, MAX_ZOOM);
          if (target < 1.05) target = 1;
          let nx = tx.value;
          let ny = ty.value;
          if (target !== scale.value) {
            // Rescale about the last finger position so it doesn't jump away.
            const k = target / scale.value;
            const hw = viewW.value / 2;
            const hh = viewH.value / 2;
            nx = last.value.fx - hw - k * (last.value.fx - hw - nx);
            ny = last.value.fy - hh - k * (last.value.fy - hh - ny);
          }
          const limX = panLimit(target, cW.value || viewW.value, viewW.value);
          const limY = panLimit(target, cH.value || viewH.value, viewH.value);
          scale.value = withTiming(target, SETTLE);
          tx.value = withTiming(clamp(nx, -limX, limX), SETTLE);
          ty.value = withTiming(clamp(ny, -limY, limY), SETTLE);
          const on = target > 1;
          if (on !== zoomFlag.value) {
            zoomFlag.value = on;
            runOnJS(setZoom)(on);
          }
        }),
    [scrollGesture, last, pinching, scale, tx, ty, viewW, viewH, cW, cH, zoomFlag, setZoom, setPinching, onInteract],
  );

  // Manual activation on the LIVE scale: at 1× the pan fails at once so the
  // native list keeps its swipe; zoomed, it drags the content.
  const pan = useMemo(
    () =>
      Gesture.Pan()
        .maxPointers(1)
        .manualActivation(true)
        .onTouchesDown((event) => {
          const touch = event.allTouches[0];
          if (touch) panStart.value = { ...panStart.value, x: touch.absoluteX, y: touch.absoluteY };
        })
        .onTouchesMove((event, state) => {
          if (pinching.value) return;
          if (scale.value <= 1.01) {
            state.fail();
            return;
          }
          const touch = event.allTouches[0];
          if (!touch) return;
          const dx = Math.abs(touch.absoluteX - panStart.value.x);
          const dy = Math.abs(touch.absoluteY - panStart.value.y);
          if (panAxis === "both") {
            if (dx > 4 || dy > 4) state.activate();
            return;
          }
          if (dx > 10 && dx > dy) state.activate();
          else if (dy > 10) state.fail();
        })
        .onStart(() => {
          cancelAnimation(tx);
          cancelAnimation(ty);
          panStart.value = { ...panStart.value, tx: tx.value, ty: ty.value };
          runOnJS(onInteract)();
        })
        .onUpdate((event) => {
          if (pinching.value) return;
          const limX = panLimit(scale.value, cW.value || viewW.value, viewW.value);
          tx.value = rubber(panStart.value.tx + event.translationX, limX);
          if (panAxis === "both") {
            const limY = panLimit(scale.value, cH.value || viewH.value, viewH.value);
            ty.value = rubber(panStart.value.ty + event.translationY, limY);
          }
        })
        .onEnd((event, success) => {
          // A second finger cancels the pan — the pinch owns the transform then.
          if (!success || pinching.value) return;
          const limX = panLimit(scale.value, cW.value || viewW.value, viewW.value);
          tx.value = Math.abs(tx.value) > limX
            ? withTiming(clamp(tx.value, -limX, limX), SETTLE)
            : withDecay({ velocity: event.velocityX, clamp: [-limX, limX] });
          if (panAxis === "both") {
            const limY = panLimit(scale.value, cH.value || viewH.value, viewH.value);
            ty.value = Math.abs(ty.value) > limY
              ? withTiming(clamp(ty.value, -limY, limY), SETTLE)
              : withDecay({ velocity: event.velocityY, clamp: [-limY, limY] });
          }
        }),
    [panAxis, panStart, pinching, scale, tx, ty, viewW, viewH, cW, cH, onInteract],
  );

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: scale.value }],
  }));

  return { pinch, pan, animatedStyle, reset, onLayout };
}

async function loadReaderPrefs(): Promise<ReaderPrefs> {
  try {
    const raw = await AsyncStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<ReaderPrefs>;
    return {
      mode: parsed.mode === "paged" ? "paged" : parsed.mode === "pagedV" ? "pagedV" : "vertical",
      direction: parsed.direction === "ltr" ? "ltr" : "rtl",
      rotation: parsed.rotation === "locked" ? "locked" : "auto",
      fit: FIT_MODES.includes(parsed.fit as FitMode) ? (parsed.fit as FitMode) : "width",
      autoSpeed: typeof parsed.autoSpeed === "number" ? clamp(Math.round(parsed.autoSpeed), 1, AUTO_LEVELS) : DEFAULT_PREFS.autoSpeed,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

interface VerticalDims {
  width: number;
  height: number;
  contentFit: "fill" | "cover" | "contain";
}

/** Container dimensions for a vertical page under the selected fit mode.
 * Every non-cover mode uses the exact ratio, so `contain` fills the box exactly
 * (same pixels as `fill`) while still letting expo-image re-decode when the
 * placeholder box grows to the measured ratio — expo-image skips the resize
 * re-request for `fill`, which left the small placeholder bitmap stretched and
 * blurry until the reader remounted. "height" fills the screen height and only
 * crops ultra-wide spreads (cover). */
function verticalDims(
  fit: FitMode,
  screenW: number,
  screenH: number,
  ratio: number,
  naturalW: number,
  dpr: number,
): VerticalDims {
  switch (fit) {
    case "stretch":
      return { width: screenW, height: screenH, contentFit: "fill" };
    case "screen": {
      const width = Math.min(screenW, screenH / ratio);
      return { width, height: width * ratio, contentFit: "contain" };
    }
    case "height": {
      const exactWidth = screenH / ratio;
      if (exactWidth <= screenW) return { width: exactWidth, height: screenH, contentFit: "contain" };
      return { width: screenW, height: screenH, contentFit: "cover" };
    }
    case "original": {
      const width = naturalW > 0 ? Math.min(screenW, naturalW / dpr) : screenW;
      return { width, height: width * ratio, contentFit: "contain" };
    }
    case "smart": {
      if (ratio >= 1) return { width: screenW, height: screenW * ratio, contentFit: "contain" };
      const width = Math.min(screenW, screenH / ratio);
      return { width, height: width * ratio, contentFit: "contain" };
    }
    case "width":
    default:
      return { width: screenW, height: screenW * ratio, contentFit: "contain" };
  }
}

/** A continuous-mode page's box height — must match what VerticalPage draws. */
function verticalPageHeight(uri: string, fallbackRatio: number, fit: FitMode, screenW: number, screenH: number, dpr: number): number {
  const ratio = ratioCache.get(uri) ?? fallbackRatio;
  return ratio > 0
    ? verticalDims(fit, screenW, screenH, ratio, naturalWidthCache.get(uri) ?? 0, dpr).height
    : screenW * 1.45;
}

// A fixed decode target avoids decoding again at every measured-height change.
function verticalDecodeSize(screenWidth: number, dpr: number): { width: number; height: number } {
  const width = Math.max(1, Math.ceil(screenWidth * dpr));
  // Glide's contain fit must be limited by display width, never strip height.
  return { width, height: 2_147_483_647 };
}

export default function MangaReaderScreen() {
  const params = useLocalSearchParams<{ chapter?: string; title?: string; num?: string; cover?: string }>();
  const ref = typeof params.chapter === "string" ? params.chapter : "";
  const decoded = useMemo(() => decodeReaderRef(ref), [ref]);
  // Anchor = stable work identity (progress/library); the chapter may live on
  // a different source after the cross-source merge.
  const source = decoded?.source ?? "asq";
  const mangaId = decoded?.mangaId ?? "";
  const chapterSource = decoded?.chapterSource ?? source;
  const chapterMangaId = decoded?.chapterMangaId ?? mangaId;
  const chapterId = decoded?.chapterId ?? "";
  const mangaTitle = typeof params.title === "string" ? params.title : "";
  const chapterNumber = typeof params.num === "string" ? params.num : "";
  const coverParam = typeof params.cover === "string" ? params.cover : "";

  const navigation = useNavigation();
  // Title tap → the manga's detail page. If the reader was opened FROM that
  // detail page, pop back to it instead of stacking a second copy.
  const openDetail = useCallback(() => {
    if (!mangaId) return;
    const detailId = `${source}:${mangaId}`;
    try {
      const state = navigation.getState();
      const prev = state && state.index > 0 ? state.routes[state.index - 1] : null;
      const prevId = (prev?.params as { id?: string } | undefined)?.id;
      if (prev?.name === "manga/[id]" && prevId === detailId) {
        router.back();
        return;
      }
    } catch {}
    openMangaDetail({ source, id: mangaId, title: mangaTitle, cover: coverParam || null });
  }, [navigation, source, mangaId, mangaTitle, coverParam]);

  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const [screenReader, setScreenReader] = useState(false);
  useEffect(() => {
    void AccessibilityInfo.isScreenReaderEnabled().then(setScreenReader);
    const sub = AccessibilityInfo.addEventListener("screenReaderChanged", setScreenReader);
    return () => sub.remove();
  }, []);
  // The copy actually served — another source's when this one's images are
  // dead (lib/manga/readable). Image Referers must follow it.
  const [served, setServed] = useState<ChapterCopy | null>(null);
  const imageHeaders = useMemo(
    () => ({ Referer: chapterImageReferer(served ?? { source: chapterSource, mangaId: chapterMangaId, id: chapterId }) }),
    [served, chapterSource, chapterMangaId, chapterId],
  );
  const { width, height } = useWindowDimensions();
  const widthRounded = Math.round(width);
  const dpr = PixelRatio.get() || 2;

  const [pages, setPages] = useState<string[] | null>(null);
  const [detail, setDetail] = useState<MergedMangaDetail | null>(null);
  const [error, setError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [prefs, setPrefs] = useState<ReaderPrefs>(DEFAULT_PREFS);
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [progressReady, setProgressReady] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [index, setIndex] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  // Two fingers down: the list must not scroll under the pinch, or the page
  // slides away from the fingers.
  const [pinching, setPinching] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [chapterQuery, setChapterQuery] = useState("");
  // Bumped once the persisted ratio cache hydrates (AsyncStorage is async and
  // can lose the race against the chapter fetch). Re-renders the vertical pages
  // so they pick up exact heights instead of the 1.45× placeholder.
  const [ratioTick, setRatioTick] = useState(0);
  // Keep the next-chapter network request out of active drags and flings.
  const [scrolling, setScrolling] = useState(false);
  // Auto-scroll: `autoOn` is the user's toggle; `autoPaused` their pause.
  const [autoOn, setAutoOn] = useState(false);
  const [autoPaused, setAutoPaused] = useState(false);
  const [appActive, setAppActive] = useState(true);
  // Latest list geometry from onScroll, plus the offset the auto-scroll loop
  // last commanded (onScroll lags it by a frame or two).
  const autoScrollRef = useRef({ offset: 0, expected: -1, contentH: 0, viewH: 0 });

  const verticalRef = useRef<FlatList<string>>(null);
  const pagedRef = useRef<FlatList<string>>(null);
  const pagedVRef = useRef<FlatList<string>>(null);
  const pendingPageRef = useRef(0);
  const jumpRetryRef = useRef({ target: -1, attempts: 0, timer: null as ReturnType<typeof setTimeout> | null });
  const restoredRef = useRef(false);
  const userInteractedRef = useRef(false);
  const pagesRef = useRef<string[] | null>(null);
  const displayedPagesRef = useRef(new Set<string>());
  const indexRef = useRef(0);
  const directionRef = useRef(prefs.direction);
  const saveRef = useRef<(pageIndex: number, total: number) => void>(() => {});
  const touchRef = useRef({ x: 0, y: 0, t: 0 });
  const nextChapterPrefetchRef = useRef<string | null>(null);
  const zoomedRef = useRef(false);
  const restoringRef = useRef(false);
  const scrollToTargetRef = useRef<(target: number) => void>(() => {});
  const scrollSettleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  pagesRef.current = pages;
  indexRef.current = index;
  directionRef.current = prefs.direction;
  zoomedRef.current = zoomed;

  // Programmatic, non-animated jump used by restore paths. Reads everything
  // from refs so it can be called from async callbacks without stale closures.
  scrollToTargetRef.current = (target: number) => {
    const totalNow = pagesRef.current?.length ?? 0;
    if (!totalNow) return;
    const clamped = clamp(target, 0, totalNow - 1);
    try {
      if (prefs.mode === "vertical") {
        verticalRef.current?.scrollToIndex({ index: clamped, animated: false, viewPosition: 0 });
      } else if (prefs.mode === "paged") {
        const display = prefs.direction === "rtl" ? totalNow - 1 - clamped : clamped;
        pagedRef.current?.scrollToIndex({ index: display, animated: false });
      } else {
        pagedVRef.current?.scrollToIndex({ index: clamped, animated: false });
      }
    } catch {
      // unmeasured list — the failed handler retries
    }
  };

  const readIds = useReadChapters(source, mangaId);
  const readSet = useMemo(() => new Set(readIds), [readIds]);

  // One native scroll gesture, composed against pinch so the list and the
  // zoom layer arbitrate instead of racing (Android).
  const listNative = useMemo(() => Gesture.Native(), []);

  // ── prefs / ratios / rotation ──────────────────────────────────────────────
  useEffect(() => {
    void loadRatioCache().then(() => setRatioTick((tick) => tick + 1));
    let alive = true;
    void loadReaderPrefs().then((loaded) => {
      if (!alive) return;
      setPrefs(loaded);
      setPrefsLoaded(true);
    });
    return () => {
      alive = false;
      persistRatioCache();
    };
  }, []);

  useEffect(() => {
    if (!prefsLoaded) return;
    void AsyncStorage.setItem(PREFS_KEY, JSON.stringify(prefs)).catch(() => {});
  }, [prefs, prefsLoaded]);

  useEffect(() => {
    if (!prefsLoaded) return;
    if (prefs.rotation === "auto") {
      void ScreenOrientation.unlockAsync().catch(() => {});
    } else {
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {});
    }
  }, [prefs.rotation, prefsLoaded]);

  useEffect(() => {
    return () => {
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {});
    };
  }, []);

  // ── load chapter + detail + saved position ─────────────────────────────────
  // Pages and detail are fetched independently: the first page paints as soon
  // as the chapter payload lands, even if the detail payload is still in
  // flight (it only feeds chapter navigation).
  useEffect(() => {
    if (!decoded) return;
    let alive = true;
    setPages(null);
    setProgressReady(false);
    restoringRef.current = true;
    setDetail(null);
    setChrome(true);
    displayedPagesRef.current.clear();
    setError(false);
    setIndex(0);
    restoredRef.current = false;
    userInteractedRef.current = false;
    pendingPageRef.current = 0;
    nextChapterPrefetchRef.current = null;

    setServed(null);

    // Other sources' copies of this chapter, read off the merged detail only
    // when this copy turns out dead or missing.
    const alternates = async (): Promise<ChapterCopy[]> => {
      const merged = await fetchMergedDetail(source, mangaId);
      const numberKey = chapterNumberKey(chapterNumber);
      const match =
        merged.chapters.find((chapter) => chapter.id === chapterId && chapter.source === chapterSource) ??
        (numberKey ? merged.chapters.find((chapter) => chapterNumberKey(chapter.number) === numberKey) : undefined);
      if (!match) return [];
      return [{ source: match.source, mangaId: match.mangaId, id: match.id }, ...(match.alternates ?? [])];
    };

    void fetchReadableChapter(
      { source: chapterSource, mangaId: chapterMangaId, id: chapterId },
      alternates,
      { force: reloadKey > 0 },
    )
      .then(({ data, copy }) => {
        if (!alive) return;
        setServed(copy);
        if (data.pages.length > 0) setPages(data.pages);
        else setError(true);
      })
      .catch(() => {
        if (alive) setError(true);
      });

    void fetchMergedDetail(source, mangaId, {
      onUpdate: (merged) => {
        if (alive) setDetail(merged);
      },
    })
      .then((merged) => {
        if (alive) setDetail(merged);
      })
      .catch(() => {});

    void getMangaProgress(source, mangaId).then((progress) => {
      if (!alive) return;
      if (!progress || progress.page <= 0) return;
      // Same chapter, possibly served by a different source after a merge
      // reshuffle — match by native id first, then by chapter number.
      const sameChapter =
        progress.chapterId === chapterId
          ? (progress.chapterSource ?? source) === chapterSource
          : !!chapterNumber && chapterNumberKey(progress.chapterNumber) === chapterNumberKey(chapterNumber);
      if (!sameChapter) return;
      pendingPageRef.current = progress.page;
    }).catch(() => {}).finally(() => { if (alive) setProgressReady(true); });

    return () => {
      alive = false;
      if (jumpRetryRef.current.timer) clearTimeout(jumpRetryRef.current.timer);
      flushMangaStore();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, mangaId, chapterSource, chapterMangaId, chapterId, chapterNumber, reloadKey]);

  // Re-anchor when the layout changes (rotation, mode or direction switch).
  useEffect(() => {
    if (restoredRef.current && pagesRef.current) pendingPageRef.current = indexRef.current;
    restoredRef.current = false;
    userInteractedRef.current = false;
  }, [widthRounded, height, prefs.mode, prefs.direction]);

  // A remount while zoomed would leave the fresh list with scrollEnabled=false
  // and no way out — always drop zoom on any list remount trigger.
  useEffect(() => {
    setZoomed(false);
    setPinching(false);
  }, [widthRounded, height, prefs.mode, prefs.direction]);

  // Restore the saved page once pages arrive — but never yank the list after
  // the user has already started swiping.
  useEffect(() => {
    if (!pages || !prefsLoaded || !progressReady || pages.length === 0 || restoredRef.current) return;
    restoredRef.current = true;
    if (userInteractedRef.current) return;
    const target = clamp(pendingPageRef.current, 0, pages.length - 1);
    pendingPageRef.current = target;
    setIndex(target);
    if (target <= 0) {
      restoringRef.current = false;
      return;
    }
    restoringRef.current = true;
    const timer = setTimeout(() => {
      if (!userInteractedRef.current) scrollToTargetRef.current(target);
    }, 260);
    return () => {
      restoringRef.current = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, prefsLoaded, progressReady, prefs.mode, prefs.direction, widthRounded, height]);

  // ── progress saving ────────────────────────────────────────────────────────
  saveRef.current = (pageIndex: number, total: number) => {
    if (total <= 0) return;
    // Don't let the first viewability tick (page 0) overwrite the saved
    // position while the restore jump is still in flight.
    if (!progressReady || !prefsLoaded) return;
    if (restoringRef.current) {
      if (pageIndex !== pendingPageRef.current) return;
      restoringRef.current = false;
    }
    setIndex(pageIndex);
    void saveMangaProgress({
      source,
      id: mangaId,
      title: mangaTitle,
      cover: coverParam || detail?.cover || null,
      chapterId,
      chapterSource,
      chapterMangaId,
      chapterNumber,
      page: pageIndex,
      total,
    });
    if (pageIndex >= total - 1 && displayedPagesRef.current.size === total) {
      void markMangaChapterRead(source, mangaId, mangaChapterReadKey(chapterSource, chapterId));
    }
  };

  const onPageDisplayed = useCallback((uri: string) => {
    displayedPagesRef.current.add(uri);
    if (indexRef.current >= (pagesRef.current?.length ?? 0) - 1) {
      saveRef.current(indexRef.current, pagesRef.current?.length ?? 0);
    }
  }, []);

  const onViewableItemsChanged = useRef(({ viewableItems }: any) => {
    const first = viewableItems?.find((v: any) => v?.isViewable);
    if (first?.index != null) saveRef.current(first.index, pagesRef.current?.length ?? 0);
  }).current;

  const onPagedViewableItemsChanged = useRef(({ viewableItems }: any) => {
    const first = viewableItems?.find((item: any) => item?.isViewable);
    const totalNow = pagesRef.current?.length ?? 0;
    if (first?.index == null || !totalNow) return;
    const realIndex = directionRef.current === "rtl" ? totalNow - 1 - first.index : first.index;
    saveRef.current(realIndex, totalNow);
  }).current;
  const pagedViewabilityConfig = useRef({ viewAreaCoveragePercentThreshold: 95, minimumViewTime: 150 }).current;

  const beginInteraction = useCallback(() => {
    userInteractedRef.current = true;
    restoringRef.current = false;
    if (jumpRetryRef.current.timer) clearTimeout(jumpRetryRef.current.timer);
    jumpRetryRef.current.timer = null;
  }, []);

  // Drag end fires just before momentum begins; the short tail keeps prefetch
  // paused across that gap (momentum begin cancels the pending stop).
  const markScrolling = useCallback((on: boolean) => {
    if (scrollSettleRef.current) {
      clearTimeout(scrollSettleRef.current);
      scrollSettleRef.current = null;
    }
    if (on) {
      setScrolling(true);
    } else {
      scrollSettleRef.current = setTimeout(() => {
        scrollSettleRef.current = null;
        setScrolling(false);
      }, 140);
    }
  }, []);

  useEffect(() => () => {
    if (scrollSettleRef.current) clearTimeout(scrollSettleRef.current);
  }, []);

  // Viewport coverage, not item visibility: a webtoon page taller than the
  // screen can never be 60% visible, so itemVisiblePercentThreshold would
  // silently stop saving progress in continuous mode.
  const viewabilityConfig = useRef({ viewAreaCoveragePercentThreshold: 15, minimumViewTime: 250 }).current;

  // Virtualized page cells load ahead at display size; Image.prefetch on
  // Android would add uncancellable full-resolution decodes during scrolling.

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") flushMangaStore();
    });
    return () => sub.remove();
  }, []);

  // ── chapter navigation ─────────────────────────────────────────────────────
  const chapters = detail?.chapters ?? [];
  const currentIdx = useMemo(() => {
    let idx = chapters.findIndex(
      (chapter) => chapter.id === chapterId && chapter.source === chapterSource,
    );
    if (idx < 0 && chapterNumber) idx = chapters.findIndex((chapter) => chapter.number === chapterNumber);
    return idx;
  }, [chapters, chapterId, chapterSource, chapterNumber]);
  const newerChapter = currentIdx > 0 ? chapters[currentIdx - 1] : null;
  const olderChapter = currentIdx >= 0 && currentIdx < chapters.length - 1 ? chapters[currentIdx + 1] : null;

  useEffect(() => {
    if (!pages || !newerChapter || !newerChapter.id || scrolling) return;
    if (index < pages.length - 5) return;
    if (nextChapterPrefetchRef.current === `${newerChapter.source}:${newerChapter.id}`) return;
    nextChapterPrefetchRef.current = `${newerChapter.source}:${newerChapter.id}`;
    void fetchReadableChapter(
      { source: newerChapter.source, mangaId: newerChapter.mangaId, id: newerChapter.id },
      async () => newerChapter.alternates ?? [],
    ).catch(() => {});
  }, [index, pages, newerChapter, scrolling]);

  const goToChapter = useCallback(
    (chapter: MergedChapter) => {
      replaceMangaReader({
        source,
        mangaId,
        mangaTitle,
        chapter: {
          source: chapter.source,
          mangaId: chapter.mangaId,
          id: chapter.id,
          number: chapter.number,
        },
        cover: coverParam || detail?.cover || null,
      });
    },
    [source, mangaId, mangaTitle, coverParam, detail?.cover],
  );

  // ── jumping ────────────────────────────────────────────────────────────────
  const total = pages?.length ?? 0;

  const jumpTo = useCallback(
    (target: number) => {
      if (!pages || pages.length === 0) return;
      beginInteraction();
      const clamped = clamp(target, 0, pages.length - 1);
      jumpRetryRef.current.attempts = 0;
      setIndex(clamped);
      try {
        if (prefs.mode === "vertical") {
          verticalRef.current?.scrollToIndex({ index: clamped, animated: !reducedMotion, viewPosition: 0 });
        } else if (prefs.mode === "paged") {
          const display = prefs.direction === "rtl" ? pages.length - 1 - clamped : clamped;
          pagedRef.current?.scrollToIndex({ index: display, animated: !reducedMotion });
        } else {
          pagedVRef.current?.scrollToIndex({ index: clamped, animated: !reducedMotion });
        }
      } catch {
        // unmeasured list — the failed handler retries
      }
    },
    [pages, prefs.mode, prefs.direction, reducedMotion, beginInteraction],
  );

  // ── auto-scroll ────────────────────────────────────────────────────────────
  const autoRunning =
    autoOn && !autoPaused && appActive && !scrolling && !pinching && !listOpen && !jumpOpen && !!pages && prefsLoaded && progressReady;

  const stopAuto = useCallback(() => {
    setAutoOn(false);
    setAutoPaused(false);
  }, []);
  const toggleAuto = useCallback(() => {
    setAutoPaused(false);
    autoScrollRef.current.expected = -1;
    setAutoOn((on) => {
      if (!on) setChrome(false);
      return !on;
    });
  }, []);
  const changeAutoSpeed = useCallback((delta: number) => {
    setPrefs((p) => ({ ...p, autoSpeed: clamp(p.autoSpeed + delta, 1, AUTO_LEVELS) }));
  }, []);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => setAppActive(state === "active"));
    return () => sub.remove();
  }, []);

  // A new chapter starts with auto-scroll off; the user re-arms it.
  useEffect(() => {
    setAutoOn(false);
    setAutoPaused(false);
  }, [chapterSource, chapterId]);

  useEffect(() => {
    if (!autoOn) return;
    setKeepAwake(true);
    return () => setKeepAwake(false);
  }, [autoOn]);

  // Continuous mode: per-frame scrollToOffset at the chosen speed.
  useEffect(() => {
    if (!autoRunning || prefs.mode !== "vertical") return;
    const pxPerSec = AUTO_PX_PER_SEC[clamp(prefs.autoSpeed, 1, AUTO_LEVELS) - 1];
    const st = autoScrollRef.current;
    st.expected = -1;
    let last = 0;
    let raf = 0;
    const frame = (ts: number) => {
      const dt = last ? Math.min(ts - last, 64) / 1000 : 0;
      last = ts;
      // Trust our own commanded offset unless the list moved by itself (a page
      // above re-measured and maintainVisibleContentPosition shifted it).
      const base = st.expected >= 0 && Math.abs(st.offset - st.expected) < 40 ? st.expected : st.offset;
      const next = base + pxPerSec * dt;
      const max = st.contentH > 0 ? Math.max(0, st.contentH - st.viewH) : Infinity;
      if (next >= max - 1) {
        verticalRef.current?.scrollToOffset({ offset: max, animated: false });
        setAutoOn(false);
        setChrome(true);
        return;
      }
      st.expected = next;
      verticalRef.current?.scrollToOffset({ offset: next, animated: false });
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [autoRunning, prefs.mode, prefs.autoSpeed]);

  // Paged modes: turn the page on a timer (restarts whenever the page changes).
  useEffect(() => {
    if (!autoRunning || prefs.mode === "vertical" || zoomed) return;
    const seconds = AUTO_PAGE_SECONDS[clamp(prefs.autoSpeed, 1, AUTO_LEVELS) - 1];
    const timer = setTimeout(() => {
      const totalNow = pagesRef.current?.length ?? 0;
      if (indexRef.current >= totalNow - 1) {
        setAutoOn(false);
        setChrome(true);
        return;
      }
      jumpTo(indexRef.current + 1);
    }, seconds * 1000);
    return () => clearTimeout(timer);
  }, [autoRunning, prefs.mode, prefs.autoSpeed, zoomed, index, jumpTo]);

  // ── chrome / taps ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!chrome || !pages || screenReader || listOpen || settingsOpen || jumpOpen) return;
    const timer = setTimeout(() => setChrome(false), 4000);
    return () => clearTimeout(timer);
  }, [chrome, pages, screenReader, listOpen, settingsOpen, jumpOpen]);

  const onTouchStart = useCallback((event: any) => {
    touchRef.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY, t: Date.now() };
  }, []);

  const onTouchEnd = useCallback((event: any) => {
    const start = touchRef.current;
    const dx = Math.abs(event.nativeEvent.pageX - start.x);
    const dy = Math.abs(event.nativeEvent.pageY - start.y);
    if (dx < 8 && dy < 8 && Date.now() - start.t < 300) setChrome((visible) => !visible);
  }, []);

  const hideChrome = useCallback(() => setChrome(false), []);
  const onVerticalScroll = useCallback((event: any) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const st = autoScrollRef.current;
    st.offset = contentOffset.y;
    st.contentH = contentSize.height;
    st.viewH = layoutMeasurement.height;
  }, []);
  const handleZoomChange = useCallback((on: boolean) => {
    setZoomed(on);
    if (on) setChrome(false);
  }, []);

  const handlePagedTap = useCallback(
    (zone: "left" | "right" | "center" | "top" | "bottom") => {
      if (zoomedRef.current) return;
      if (zone === "center") {
        setChrome((visible) => !visible);
        return;
      }
      // A page-turn tap is reading, not a request for the UI — keep it hidden
      // unless the tap lands on a dead edge (there the chrome is the feedback).
      setChrome(false);
      let target: number;
      if (prefs.mode === "pagedV") {
        target = zone === "bottom" ? indexRef.current + 1 : indexRef.current - 1;
      } else {
        const forward = prefs.direction === "ltr" ? zone === "right" : zone === "left";
        target = forward ? indexRef.current + 1 : indexRef.current - 1;
      }
      if (target < 0 || target >= (pagesRef.current?.length ?? 0)) {
        setChrome(true);
        return;
      }
      jumpTo(target);
    },
    [prefs.direction, prefs.mode, jumpTo],
  );

  const filteredChapters = useMemo(() => {
    const query = normFuzzy(chapterQuery);
    const number = chapterNumberKey(chapterQuery);
    if (!chapterQuery.trim()) return chapters;
    return chapters.filter(
      (chapter) => (number && chapterNumberKey(chapter.number).includes(number)) || (query && normFuzzy(chapter.title ?? "").includes(query)),
    );
  }, [chapters, chapterQuery]);

  const pagedData = useMemo(() => {
    if (!pages) return [];
    return prefs.direction === "rtl" ? [...pages].reverse() : pages;
  }, [pages, prefs.direction]);

  // Stable identities so VirtualizedList cells don't re-render when only the
  // visible page index changes (progress ticks re-render this whole screen).
  // Pages whose ratio isn't known yet are sized like the chapter's known pages
  // (webtoon strips are all ~the same shape), not a generic 1.45.
  const fallbackRatio = useMemo(() => {
    if (!pages) return 0;
    let sum = 0;
    let n = 0;
    for (const uri of pages) {
      const r = ratioCache.get(uri);
      if (r && r > 0.4 && r < 16) { sum += r; n++; }
    }
    return n ? sum / n : recentRatio;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, ratioTick]);
  // Exact cumulative page offsets for getItemLayout. Without them the list's
  // length was estimated from the few measured (often placeholder) cells, so
  // a long fling ran into that provisional end and stopped dead.
  const pageOffsets = useMemo(() => {
    if (!pages) return [0];
    const out = new Array<number>(pages.length + 1);
    out[0] = 0;
    for (let i = 0; i < pages.length; i++) {
      out[i + 1] = out[i] + verticalPageHeight(pages[i], fallbackRatio, prefs.fit, width, height, dpr);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, fallbackRatio, prefs.fit, width, height, dpr, ratioTick]);
  const getVerticalItemLayout = useCallback(
    (_: unknown, i: number) => ({
      length: (pageOffsets[i + 1] ?? 0) - (pageOffsets[i] ?? 0),
      offset: pageOffsets[i] ?? 0,
      index: i,
    }),
    [pageOffsets],
  );

  // Ratios that become known (probe / decode) re-lay out the list, batched.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const listener = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        setRatioTick((tick) => tick + 1);
      }, 120);
    };
    ratioListeners.add(listener);
    return () => {
      ratioListeners.delete(listener);
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Probe every page's size up front (header bytes only, 3 at a time) so the
  // whole strip has its real length before the user flings through it.
  useEffect(() => {
    if (!pages || prefs.mode !== "vertical") return;
    let alive = true;
    const queue = pages.filter((uri) => pageColumns(uri).length === 1 && !ratioCache.has(uri));
    const worker = async () => {
      while (alive && queue.length) {
        const uri = queue.shift()!;
        await probePageRatio(uri, imageHeaders);
      }
    };
    for (let i = 0; i < 3; i++) void worker();
    return () => { alive = false; };
  }, [pages, prefs.mode, imageHeaders]);

  const renderVerticalItem = useCallback(
    ({ item, index: page }: { item: string; index: number }) => (
      <VerticalPage
        page={page}
        headers={imageHeaders}
        onDisplayed={onPageDisplayed}
        uri={item}
        screenWidth={width}
        screenHeight={height}
        fit={prefs.fit}
        dpr={dpr}
        ratioTick={ratioTick}
        fallbackRatio={fallbackRatio}
      />
    ),
    [imageHeaders, onPageDisplayed, width, height, prefs.fit, dpr, ratioTick, fallbackRatio],
  );
  const maintainVisible = useMemo(() => ({ minIndexForVisible: 0 }), []);

  if (!decoded) {
    return (
      <View style={s.root}>
        <StatusBar style="light" />
        <MangaState dark
          icon="alert-circle-outline"
          variant="error"
          title={t.mangaLoadError}
          message={t.mangaLoadErrorSub}
          primary={{ label: t.back, onPress: () => router.back(), icon: "arrow-forward" }}
        />
      </View>
    );
  }

  const progressPercent = total > 0 ? ((index + 1) / total) * 100 : 0;
  const currentDisplay = prefs.direction === "rtl" ? total - 1 - index : index;

  return (
    <View style={s.root}>
      <StatusBar hidden={!chrome && !screenReader} style="light" />
      {pages && prefsLoaded && progressReady ? (
        prefs.mode === "vertical" ? (
          <View style={s.listWrap} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
            <ZoomLayer resetKey={`${chapterSource}:${chapterId}:${widthRounded}x${Math.round(height)}`} scrollGesture={listNative} onInteract={hideChrome} onZoomChange={handleZoomChange} onPinchingChange={setPinching}>
            <GestureDetector gesture={listNative}>
            <FlatList
              key="manga-vertical"
              scrollEnabled={!pinching}
              ref={verticalRef}
              data={pages}
              extraData={ratioTick}
              keyExtractor={(uri, i) => `${i}:${uri}`}
              renderItem={renderVerticalItem}
              getItemLayout={getVerticalItemLayout}
              onViewableItemsChanged={onViewableItemsChanged}
              viewabilityConfig={viewabilityConfig}
              // A page's height changes after its bitmap decodes (placeholder →
              // measured ratio). Without this, changing content above the
              // viewport shifts the raw offset and the reader visibly jumps
              // mid-scroll. RN keeps the first visible item pinned instead.
              maintainVisibleContentPosition={maintainVisible}
              scrollEventThrottle={16}
              onScroll={onVerticalScroll}
              onScrollBeginDrag={() => {
                beginInteraction();
                setChrome(false);
                markScrolling(true);
              }}
              onMomentumScrollBegin={() => markScrolling(true)}
              onScrollEndDrag={() => markScrolling(false)}
              onMomentumScrollEnd={() => markScrolling(false)}
              onScrollToIndexFailed={(info) => {
                verticalRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
                const retry = jumpRetryRef.current;
                if (retry.target !== info.index) { retry.target = info.index; retry.attempts = 0; }
                if (retry.attempts++ >= 4) return;
                if (retry.timer) clearTimeout(retry.timer);
                const restoring = restoringRef.current;
                retry.timer = setTimeout(() => {
                  if (restoring && userInteractedRef.current) return;
                  try { verticalRef.current?.scrollToIndex({ index: info.index, animated: false, viewPosition: 0 }); } catch {}
                }, 200);
              }}
              ListFooterComponent={
                <ChapterEnd
                  newer={newerChapter}
                  older={olderChapter}
                  onGo={goToChapter}
                  bottomInset={insets.bottom}
                />
              }
              removeClippedSubviews={true}
              initialNumToRender={1}
              maxToRenderPerBatch={1}
              windowSize={3}
              updateCellsBatchingPeriod={60}
              showsVerticalScrollIndicator={false}
            />
            </GestureDetector>
            </ZoomLayer>
          </View>
        ) : prefs.mode === "paged" ? (
          <GestureDetector gesture={listNative}>
            <FlatList
              key={`manga-paged-${prefs.direction}-${widthRounded}`}
              ref={pagedRef}
              data={pagedData}
              onViewableItemsChanged={onPagedViewableItemsChanged}
              viewabilityConfig={pagedViewabilityConfig}
              horizontal
              pagingEnabled
              scrollEnabled={!zoomed && !pinching}
              bounces={!zoomed}
              decelerationRate="fast"
              keyExtractor={(uri, i) => `p:${i}:${uri}`}
              getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
              initialScrollIndex={total > 0 ? clamp(prefs.direction === "rtl" ? total - 1 - indexRef.current : indexRef.current, 0, total - 1) : 0}
              renderItem={({ item, index: displayIndex }) => (
                <PagedPage
                  uri={item}
                  page={prefs.mode === "paged" && prefs.direction === "rtl" ? total - 1 - displayIndex : displayIndex}
                  headers={imageHeaders}
                  onDisplayed={onPageDisplayed}
                  width={width}
                  height={height}
                  axis="x"
                  fit={prefs.fit}
                  active={displayIndex === currentDisplay}
                  scrollGesture={listNative}
                  onTapZone={handlePagedTap}
                  onZoomChange={handleZoomChange}
                  onPinchingChange={setPinching}
                  onInteract={hideChrome}
                />
              )}
              onScrollToIndexFailed={() => {}}
              onScrollBeginDrag={() => {
                beginInteraction();
                setChrome(false);
              }}
              onMomentumScrollEnd={(event) => {
                const displayIndex = Math.round(event.nativeEvent.contentOffset.x / width);
                const realIndex = prefs.direction === "rtl" ? total - 1 - displayIndex : displayIndex;
                saveRef.current(realIndex, total);
              }}
              initialNumToRender={2}
              maxToRenderPerBatch={2}
              windowSize={3}
              showsHorizontalScrollIndicator={false}
            />
          </GestureDetector>
        ) : (
          <GestureDetector gesture={listNative}>
            <FlatList
              key={`manga-pagedv-${widthRounded}x${Math.round(height)}`}
              ref={pagedVRef}
              data={pages}
              onViewableItemsChanged={onViewableItemsChanged}
              viewabilityConfig={pagedViewabilityConfig}
              pagingEnabled
              scrollEnabled={!zoomed && !pinching}
              bounces={!zoomed}
              decelerationRate="fast"
              keyExtractor={(uri, i) => `v:${i}:${uri}`}
              getItemLayout={(_, i) => ({ length: height, offset: height * i, index: i })}
              initialScrollIndex={total > 0 ? clamp(indexRef.current, 0, total - 1) : 0}
              renderItem={({ item, index: pageIndex }) => (
                <PagedPage
                  uri={item}
                  page={pageIndex}
                  headers={imageHeaders}
                  onDisplayed={onPageDisplayed}
                  width={width}
                  height={height}
                  axis="y"
                  fit={prefs.fit}
                  active={pageIndex === index}
                  scrollGesture={listNative}
                  onTapZone={handlePagedTap}
                  onZoomChange={handleZoomChange}
                  onPinchingChange={setPinching}
                  onInteract={hideChrome}
                />
              )}
              onScrollToIndexFailed={() => {}}
              onScrollBeginDrag={() => {
                beginInteraction();
                setChrome(false);
              }}
              onMomentumScrollEnd={(event) => {
                saveRef.current(Math.round(event.nativeEvent.contentOffset.y / height), total);
              }}
              initialNumToRender={2}
              maxToRenderPerBatch={2}
              windowSize={3}
              showsVerticalScrollIndicator={false}
            />
          </GestureDetector>
        )
      ) : error ? (
        <MangaState dark
          icon="cloud-offline-outline"
          variant="error"
          title={t.mangaChapterError}
          message={t.mangaLoadErrorSub}
          primary={{
            label: t.retry,
            onPress: () => setReloadKey((key) => key + 1),
            icon: "refresh",
          }}
        />
      ) : (
        <View style={s.loading}>
          <LogoLoader size="large" color={M.nightAccent} />
          <Text style={s.loadingText}>{t.mangaLoadingChapter}</Text>
        </View>
      )}

      {/* top chrome */}
      {(chrome || screenReader) && (
        <View style={[s.topBar, { paddingTop: insets.top + 8 }]} pointerEvents="box-none">
                    <Pressable
            style={s.roundBtn}
            onPress={() => router.back()}
            accessibilityRole="button"
            accessibilityLabel={t.back}
          >
            <Ionicons name="chevron-forward" size={20} color={M.white} />
          </Pressable>
          <Pressable
            style={s.topInfo}
            onPress={openDetail}
            disabled={!mangaId}
            accessibilityRole="link"
            accessibilityLabel={mangaTitle}
            hitSlop={6}
          >
            <Text style={s.topTitle} numberOfLines={1}>{mangaTitle}</Text>
            <Text style={s.topSub} numberOfLines={1}>الفصل {chapterNumber}</Text>
          </Pressable>
          <Pressable
            style={[s.roundBtn, autoOn && s.roundBtnActive]}
            onPress={toggleAuto}
            accessibilityRole="button"
            accessibilityLabel={autoOn ? t.mangaAutoScrollStop : t.mangaAutoScrollStart}
            accessibilityState={{ selected: autoOn }}
          >
            <Ionicons name={autoOn ? "stop" : "play"} size={18} color={M.white} />
          </Pressable>
          <Pressable
            style={s.roundBtn}
            onPress={() => setSettingsOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={t.mangaReaderSettings}
          >
            <Ionicons name="options-outline" size={19} color={M.white} />
          </Pressable>
          <View style={s.topProgress}>
            <View style={[s.topProgressFill, { width: `${progressPercent}%` }]} />
          </View>
        </View>
      )}

      {/* bottom chrome */}
      {(chrome || screenReader) && pages && (
        <View style={[s.bottomBar, { paddingBottom: insets.bottom + 10 }]} pointerEvents="box-none">
                    <Pressable
            style={[s.toolBtn, !olderChapter && s.roundBtnDim]}
            disabled={!olderChapter}
            accessibilityState={{ disabled: !olderChapter }}
            onPress={() => olderChapter && goToChapter(olderChapter)}
            accessibilityRole="button"
            accessibilityLabel={t.mangaPrevChapter}
          >
            <Ionicons name="chevron-forward" size={18} color={M.white} />
            <Text style={s.toolLabel}>السابق</Text>
          </Pressable>
          <Pressable
            style={s.toolBtn}
            onPress={() => {
              setChapterQuery("");
              setListOpen(true);
            }}
            accessibilityRole="button"
            accessibilityLabel={t.mangaChaptersList}
          >
            <Ionicons name="list" size={18} color={M.white} />
            <Text style={s.toolLabel}>الفصول</Text>
          </Pressable>
          <Pressable
            style={s.pageIndicator}
            onPress={() => setJumpOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={t.mangaPageJump}
          >
            <Text style={s.toolLabel}>الصفحة</Text>
            <Text style={s.pageIndicatorText}>
              {Math.min(index + 1, total)} / {total}
            </Text>
          </Pressable>

          <Pressable
            style={[s.toolBtn, !newerChapter && s.roundBtnDim]}
            disabled={!newerChapter}
            accessibilityState={{ disabled: !newerChapter }}
            onPress={() => newerChapter && goToChapter(newerChapter)}
            accessibilityRole="button"
            accessibilityLabel={t.mangaNextChapter}
          >
            <Ionicons name="chevron-back" size={18} color={M.white} />
            <Text style={s.toolLabel}>التالي</Text>
          </Pressable>
        </View>
      )}

      {/* auto-scroll controls — visible while auto-scroll is armed */}
      {autoOn && pages && (
        <View
          style={[s.autoPill, { bottom: chrome || screenReader ? insets.bottom + 96 : insets.bottom + 16 }]}
          pointerEvents="box-none"
        >
          <View style={s.autoPillInner}>
            <Pressable style={s.autoPillBtn} onPress={stopAuto} hitSlop={4} accessibilityRole="button" accessibilityLabel={t.mangaAutoScrollStop}>
              <Ionicons name="close" size={18} color={M.nightMuted} />
            </Pressable>
            <Pressable
              style={[s.autoPillBtn, prefs.autoSpeed <= 1 && s.roundBtnDim]}
              disabled={prefs.autoSpeed <= 1}
              onPress={() => changeAutoSpeed(-1)}
              hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel={t.mangaAutoSlower}
            >
              <Ionicons name="remove" size={20} color={M.white} />
            </Pressable>
            <Text style={s.autoPillSpeed} accessibilityLabel={`${t.mangaAutoSpeed} ${prefs.autoSpeed}`}>{`×${prefs.autoSpeed}`}</Text>
            <Pressable
              style={[s.autoPillBtn, prefs.autoSpeed >= AUTO_LEVELS && s.roundBtnDim]}
              disabled={prefs.autoSpeed >= AUTO_LEVELS}
              onPress={() => changeAutoSpeed(1)}
              hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel={t.mangaAutoFaster}
            >
              <Ionicons name="add" size={20} color={M.white} />
            </Pressable>
            <Pressable
              style={[s.autoPillBtn, s.autoPillPlay]}
              onPress={() => setAutoPaused((p) => !p)}
              hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel={autoPaused ? t.mangaAutoResume : t.mangaAutoPause}
            >
              <Ionicons name={autoPaused ? "play" : "pause"} size={18} color={M.white} />
            </Pressable>
          </View>
        </View>
      )}

      {/* page jump */}
      <Modal visible={jumpOpen} transparent animationType={reducedMotion ? "none" : "fade"} onRequestClose={() => setJumpOpen(false)}>
        <Pressable style={s.modalBackdrop} onPress={() => setJumpOpen(false)} />
        <View style={[s.jumpSheet, { paddingBottom: insets.bottom + 18 }]}>
          <View style={s.sheetHeader}><Pressable style={s.sheetClose} onPress={() => setJumpOpen(false)} accessibilityRole="button" accessibilityLabel={t.cancel}><Ionicons name="close" size={20} color={M.ink} /></Pressable><Text style={s.sheetTitle}>انتقل إلى صفحة</Text></View>
          {jumpOpen && <PageSlider total={total} index={index} onJump={(target) => { setJumpOpen(false); jumpTo(target); }} />}
        </View>
      </Modal>

      {/* chapter sheet */}
      <Modal visible={listOpen} transparent animationType={reducedMotion ? "none" : "fade"} onRequestClose={() => setListOpen(false)}>
        <Pressable style={s.modalBackdrop} onPress={() => setListOpen(false)} />
        <KeyboardAvoidingView pointerEvents="box-none" style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : "height"}>
        <View style={[s.sheet, { paddingBottom: insets.bottom + 8 }]}>
          <View style={s.sheetHeader}>
            <Pressable onPress={() => setListOpen(false)} style={s.sheetClose} accessibilityRole="button" accessibilityLabel={t.cancel}>
              <Ionicons name="close" size={20} color={M.muted} />
            </Pressable>
            <Text style={s.sheetTitle}>{t.mangaChaptersList}</Text>
          </View>
          {chapters.length > 0 && (
            <View style={s.sheetSearch}>
              <Ionicons name="search" size={15} color={M.muted} />
              <TextInput
                value={chapterQuery}
                onChangeText={setChapterQuery}
                placeholder={t.mangaChapterFilter}
                placeholderTextColor={M.muted}
                accessibilityLabel={t.mangaChapterFilter}
                style={s.sheetSearchInput}
              />
            </View>
          )}
          {listOpen && <FlatList
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={<Text style={s.sheetHint}>{chapterQuery ? "لا توجد فصول مطابقة" : t.loading}</Text>}
            data={filteredChapters}
            keyExtractor={(chapter) => `${chapter.source}:${chapter.id}`}
            renderItem={({ item }) => {
              const read = readSet.has(mangaChapterReadKey(item.source, item.id));
              const active = item.id === chapterId && item.source === chapterSource;
              return (
                <View>
                  <ChapterRow
                    number={item.number}
                    title={item.title}
                    date={item.date}
                    read={read}
                    active={active}
                    onPress={() => {
                      setListOpen(false);
                      if (!active) goToChapter(item);
                    }}
                    onLongPress={() =>
                      void setMangaChapterRead(
                        source,
                        mangaId,
                        mangaChapterReadKey(item.source, item.id),
                        !read,
                      )
                    }
                  />
                  {active && <Text style={s.readingNow}>{t.mangaReadingNow}</Text>}
                </View>
              );
            }}
            ItemSeparatorComponent={() => <View style={{ height: 8 }} />}
            contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 16 }}
            initialNumToRender={18}
            windowSize={9}
            removeClippedSubviews
          />}
          <Text style={s.sheetHint}>{t.mangaReadHint}</Text>
        </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* settings sheet */}
      <Modal visible={settingsOpen} transparent animationType={reducedMotion ? "none" : "fade"} onRequestClose={() => setSettingsOpen(false)}>
        <Pressable style={s.modalBackdrop} onPress={() => setSettingsOpen(false)} />
        <View style={[s.settingsSheet, { paddingBottom: insets.bottom + 18 }]}>
          <View style={s.sheetHeader}>
            <Pressable onPress={() => setSettingsOpen(false)} style={s.sheetClose} accessibilityRole="button" accessibilityLabel={t.cancel}>
              <Ionicons name="close" size={20} color={M.muted} />
            </Pressable>
            <Text style={s.sheetTitle}>{t.mangaReaderSettings}</Text>
          </View>

          {/* Scrollable body: six fit chips + three choice rows overflow short
              screens; the sheet is capped so it can never run off the top.
              Built only while the sheet is open so page-progress re-renders
              don't reconcile the whole chip grid. */}
          {settingsOpen && <ScrollView
            style={s.settingsScroll}
            contentContainerStyle={s.settingsBody}
            showsVerticalScrollIndicator={false}
            bounces={false}
          >
            <SettingBlock label={t.mangaReaderMode}>
              <ChoiceChip
                label={t.mangaReaderVertical}
                icon="swap-vertical"
                active={prefs.mode === "vertical"}
                onPress={() => setPrefs((p) => ({ ...p, mode: "vertical" }))}
              />
              <ChoiceChip
                label={t.mangaReaderPaged}
                icon="albums-outline"
                active={prefs.mode === "paged"}
                onPress={() => setPrefs((p) => ({ ...p, mode: "paged" }))}
              />
              <ChoiceChip
                label={t.mangaReaderPagedV}
                icon="layers-outline"
                active={prefs.mode === "pagedV"}
                onPress={() => setPrefs((p) => ({ ...p, mode: "pagedV" }))}
              />
            </SettingBlock>

            {prefs.mode === "paged" && <SettingBlock label={t.mangaDirection}>
              <ChoiceChip
                label={t.mangaDirectionRtl}
                active={prefs.direction === "rtl"}
                onPress={() => setPrefs((p) => ({ ...p, direction: "rtl" }))}
              />
              <ChoiceChip
                label={t.mangaDirectionLtr}
                active={prefs.direction === "ltr"}
                onPress={() => setPrefs((p) => ({ ...p, direction: "ltr" }))}
              />
            </SettingBlock>}

            <SettingBlock label={t.mangaRotation}>
              <ChoiceChip
                label={t.mangaRotationAuto}
                active={prefs.rotation === "auto"}
                onPress={() => setPrefs((p) => ({ ...p, rotation: "auto" }))}
              />
              <ChoiceChip
                label={t.mangaRotationLocked}
                active={prefs.rotation === "locked"}
                onPress={() => setPrefs((p) => ({ ...p, rotation: "locked" }))}
              />
            </SettingBlock>

            <SettingBlock label={t.mangaAutoSpeed}>
              <View style={s.speedRow}>
                <Pressable
                  style={[s.speedBtn, prefs.autoSpeed <= 1 && s.roundBtnDim]}
                  disabled={prefs.autoSpeed <= 1}
                  onPress={() => changeAutoSpeed(-1)}
                  accessibilityRole="button"
                  accessibilityLabel={t.mangaAutoSlower}
                >
                  <Ionicons name="remove" size={20} color={M.ink} />
                </Pressable>
                <View style={s.speedBars}>
                  {Array.from({ length: AUTO_LEVELS }, (_, i) => (
                    <Pressable
                      key={i}
                      onPress={() => setPrefs((p) => ({ ...p, autoSpeed: i + 1 }))}
                      hitSlop={{ top: 12, bottom: 12 }}
                      style={[s.speedBar, { height: 10 + i * 2.6 }, i + 1 <= prefs.autoSpeed && s.speedBarOn]}
                      accessibilityRole="button"
                      accessibilityLabel={`${t.mangaAutoSpeed} ${i + 1}`}
                    />
                  ))}
                </View>
                <Pressable
                  style={[s.speedBtn, prefs.autoSpeed >= AUTO_LEVELS && s.roundBtnDim]}
                  disabled={prefs.autoSpeed >= AUTO_LEVELS}
                  onPress={() => changeAutoSpeed(1)}
                  accessibilityRole="button"
                  accessibilityLabel={t.mangaAutoFaster}
                >
                  <Ionicons name="add" size={20} color={M.ink} />
                </Pressable>
              </View>
              <ChoiceChip
                label={autoOn ? t.mangaAutoScrollStop : t.mangaAutoScrollStart}
                icon={autoOn ? "stop" : "play"}
                active={autoOn}
                onPress={() => {
                  toggleAuto();
                  setSettingsOpen(false);
                }}
              />
            </SettingBlock>

            <SettingBlock label={t.mangaReaderFit}>
              {prefs.mode !== "vertical" ? (<>
                <ChoiceChip label={t.mangaFitScreen} active={prefs.fit !== "stretch"} onPress={() => setPrefs((p) => ({ ...p, fit: "screen" }))} />
                <ChoiceChip label={t.mangaFitStretch} active={prefs.fit === "stretch"} onPress={() => setPrefs((p) => ({ ...p, fit: "stretch" }))} />
              </>) : (<>
              <ChoiceChip
                label={t.mangaFitWidth}
                active={prefs.fit === "width"}
                onPress={() => setPrefs((p) => ({ ...p, fit: "width" }))}
              />
              <ChoiceChip
                label={t.mangaFitScreen}
                active={prefs.fit === "screen"}
                onPress={() => setPrefs((p) => ({ ...p, fit: "screen" }))}
              />
              <ChoiceChip
                label={t.mangaFitHeight}
                active={prefs.fit === "height"}
                onPress={() => setPrefs((p) => ({ ...p, fit: "height" }))}
              />
              <ChoiceChip
                label={t.mangaFitStretch}
                active={prefs.fit === "stretch"}
                onPress={() => setPrefs((p) => ({ ...p, fit: "stretch" }))}
              />
              <ChoiceChip
                label={t.mangaFitOriginal}
                active={prefs.fit === "original"}
                onPress={() => setPrefs((p) => ({ ...p, fit: "original" }))}
              />
              <ChoiceChip
                label={t.mangaFitSmart}
                active={prefs.fit === "smart"}
                onPress={() => setPrefs((p) => ({ ...p, fit: "smart" }))}
              />
              </>)}
            </SettingBlock>
          </ScrollView>}
        </View>
      </Modal>
    </View>
  );
}

// ── pages ────────────────────────────────────────────────────────────────────

/** Zoomable full-screen page for the paged modes. Pinch (0.5×–5×), free pan
 * while zoomed, tap zones. No double-tap zoom — pinch only. */
const PagedPage = memo(function PagedPage({
  uri,
  page,
  headers,
  onDisplayed,
  width,
  height,
  axis,
  fit,
  active,
  scrollGesture,
  onTapZone,
  onZoomChange,
  onPinchingChange,
  onInteract,
}: {
  uri: string;
  page: number;
  headers: Record<string, string>;
  onDisplayed: (uri: string) => void;
  width: number;
  height: number;
  axis: "x" | "y";
  fit: FitMode;
  active: boolean;
  scrollGesture: unknown;
  onTapZone: (zone: "left" | "right" | "center" | "top" | "bottom") => void;
  onZoomChange: (zoomed: boolean) => void;
  onPinchingChange: (pinching: boolean) => void;
  onInteract: () => void;
}) {
  const [ratio, setRatio] = useState(() => ratioCache.get(uri) ?? 1.5);
  const [naturalWidth, setNaturalWidth] = useState(() => naturalWidthCache.get(uri) ?? 0);
  // Split-column pages (left/right halves) render side by side here too.
  const columns = useMemo(() => pageColumns(uri), [uri]);
  const { layout: columnLayout } = usePageLayout(uri, columns.length > 1, headers, setRatio);

  // Fitted (visible) image box at scale 1 — the pan bounds are measured from it.
  const fitted = useMemo(() => {
    if (fit === "stretch") return { dw: width, dh: height };
    const r = ratio;
    let dw = width;
    let dh = width * r;
    if (dh > height) {
      dh = height;
      dw = height / r;
    }
    return { dw, dh };
  }, [ratio, width, height, fit]);

  const { pinch, pan, animatedStyle, reset, onLayout } = useZoomGestures({
    contentW: fitted.dw,
    contentH: fitted.dh,
    panAxis: "both",
    scrollGesture,
    onInteract,
    onZoomChange,
    onPinchingChange,
  });

  // Leaving the page always resets its transform — no sticky zoom.
  useEffect(() => {
    if (!active) reset();
  }, [active, reset]);

  const singleTap = useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(1)
        .maxDuration(250)
        .onEnd((event, success) => {
          if (!success) return;
          if (axis === "x") {
            if (event.x < width / 3) runOnJS(onTapZone)("left");
            else if (event.x > (width * 2) / 3) runOnJS(onTapZone)("right");
            else runOnJS(onTapZone)("center");
          } else {
            if (event.y < height / 3) runOnJS(onTapZone)("top");
            else if (event.y > (height * 2) / 3) runOnJS(onTapZone)("bottom");
            else runOnJS(onTapZone)("center");
          }
        }),
    [axis, width, height, onTapZone],
  );
  const composed = useMemo(
    () => Gesture.Simultaneous(pinch, pan, singleTap),
    [pinch, pan, singleTap],
  );

  return (
    <GestureDetector gesture={composed}>
      <View style={{ width, height, overflow: "hidden", backgroundColor: M.night }} collapsable={false} onLayout={onLayout}>
        <Animated.View style={[MANGA_FILL, animatedStyle]}>
          {columns.length > 1 ? (
            <View style={[MANGA_FILL, { alignItems: "center", justifyContent: "center" }]}>
              {columnLayout && (
                <PageGrid layout={columnLayout} pageUri={uri} width={fitted.dw} height={fitted.dh} page={page} headers={headers}
                  dpr={PixelRatio.get() || 2} onDisplayed={onDisplayed} />
              )}
            </View>
          ) : (
          <MangaPageImage key={uri} uri={uri} page={page} headers={headers} contentFit={fit === "stretch" ? "fill" : "contain"}
            fullResolution={naturalWidth > 0 && naturalWidth * naturalWidth * ratio < 16_000_000 && naturalWidth * ratio < 8192}
            onDisplayed={onDisplayed}
            onMeasure={(event) => {
              const { width: w, height: h } = event.source;
              if (w > 0 && h > 0) {
                rememberRatio(uri, h / w);
                noteNaturalWidth(uri, w);
                setRatio(h / w);
                setNaturalWidth(w);
              }
            }} />
          )}
        </Animated.View>
      </View>
    </GestureDetector>
  );
});

/** Continuous-mode zoom: pinch scales the whole scrolling strip, horizontal
 * drags pan it, vertical drags still scroll the list underneath. */
function ZoomLayer({ resetKey, scrollGesture, onInteract, onZoomChange, onPinchingChange, children }: {
  resetKey: string; scrollGesture: unknown; onInteract: () => void;
  onZoomChange: (zoomed: boolean) => void; onPinchingChange: (pinching: boolean) => void; children: ReactNode;
}) {
  // Content = the layer itself (0 → measured view size).
  const { pinch, pan, animatedStyle, reset, onLayout } = useZoomGestures({
    contentW: 0, contentH: 0, panAxis: "x", scrollGesture, onInteract, onZoomChange, onPinchingChange,
  });
  // New chapter / rotation / mode → start unzoomed (the parent drops its
  // zoomed flag on the same triggers).
  useEffect(() => {
    reset();
  }, [resetKey, reset]);
  const gesture = useMemo(() => Gesture.Simultaneous(pinch, pan), [pinch, pan]);
  return (
    <GestureDetector gesture={gesture}>
      <View style={s.zoomLayer} collapsable={false} onLayout={onLayout}>
        <Animated.View style={[MANGA_FILL, animatedStyle]}>{children}</Animated.View>
      </View>
    </GestureDetector>
  );
}

/** Real sizes for a page entry's columns → its grid layout (lib/manga/tiles).
 * `pending` while probing; the measured ratio is reported via `onRatio` so the
 * page box takes its exact height before any pixels arrive. */
function usePageLayout(
  uri: string,
  enabled: boolean,
  headers: Record<string, string>,
  onRatio: (ratio: number) => void,
): { layout: PageLayout | null; pending: boolean } {
  const columns = useMemo(() => pageColumns(uri), [uri]);
  const cached = useCallback(() => {
    const known = columns.map((col) => cachedImageSize(col));
    return known.every(Boolean) ? (known as ImageSize[]) : undefined;
  }, [columns]);
  const [sizes, setSizes] = useState<(ImageSize | null)[] | undefined>(() => (enabled ? cached() : []));
  useEffect(() => {
    if (!enabled) { setSizes([]); return; }
    const known = cached();
    setSizes(known);
    if (known) return;
    let alive = true;
    void Promise.all(columns.map((col) => probeImageSize(col, headers))).then((probed) => {
      if (alive) setSizes(probed);
    });
    return () => { alive = false; };
  }, [enabled, columns, cached, headers]);
  const layout = useMemo<PageLayout | null>(() => {
    if (!sizes || !sizes.length) return null;
    const planned = planPage(uri, sizes);
    if (planned || columns.length < 2) return planned;
    // Columns whose sizes couldn't be read (or don't match): still side by
    // side — never stacked — at their known widths, unknowns as equal shares.
    const height = Math.max(...sizes.map((size) => size?.height ?? 0)) || 1450 * columns.length;
    return { width: sizes.reduce((sum, size) => sum + (size?.width ?? 1000), 0), height,
      rows: [{ height, cells: columns.map((col, i) => ({ uri: col, width: sizes[i]?.width ?? 1000 })) }] };
  }, [uri, columns, sizes]);
  useEffect(() => {
    if (!layout) {
      const single = sizes?.length === 1 ? sizes[0] : null;
      if (single) { rememberRatio(uri, single.height / single.width); noteNaturalWidth(uri, single.width); onRatio(single.height / single.width); }
      return;
    }
    const ratio = layout.height / layout.width;
    rememberRatio(uri, ratio);
    noteNaturalWidth(uri, layout.width);
    onRatio(ratio);
  }, [uri, layout, sizes, onRatio]);
  return { layout, pending: enabled && sizes === undefined };
}

const PageCellImage = memo(function PageCellImage({ uri, width, page, headers, dpr, onDisplayed }: {
  uri: string; width: number; page: number; headers: Record<string, string>; dpr: number; onDisplayed: () => void;
}) {
  const decodeSize = useMemo(() => verticalDecodeSize(width, dpr), [width, dpr]);
  return <MangaPageImage uri={uri} page={page} headers={headers} contentFit="fill" onDisplayed={onDisplayed} decodeSize={decodeSize} onMeasure={() => {}} />;
});

/** A page entry drawn as rows × columns of crops filling `width × height`.
 * direction:"ltr" — an Arabic-locale device would otherwise flip the row and
 * swap the left/right halves. */
function PageGrid({ layout, pageUri, width, height, page, headers, dpr, onDisplayed }: {
  layout: PageLayout; pageUri: string; width: number; height: number; page: number;
  headers: Record<string, string>; dpr: number; onDisplayed: (uri: string) => void;
}) {
  const displayed = useCallback(() => onDisplayed(pageUri), [onDisplayed, pageUri]);
  return (
    <View style={{ width, height, direction: "ltr" }}>
      {layout.rows.map((row, r) => (
        <View key={r} style={{ width, height: (height * row.height) / layout.height, flexDirection: "row" }}>
          {row.cells.map((cell) => {
            const cellWidth = (width * cell.width) / layout.width;
            return (
              <View key={cell.uri} style={{ width: cellWidth, height: "100%" }}>
                <PageCellImage uri={cell.uri} width={cellWidth} page={page} headers={headers} dpr={dpr} onDisplayed={displayed} />
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}

/** Continuous-mode page. Intrinsic size comes from the <Image>'s own onLoad
 * event (no `useImage` — holding a decoded full-res ref per windowed cell is
 * an OOM risk on mid-range devices), with the persisted ratio cache providing
 * the exact container before the bitmap arrives. */
const VerticalPage = memo(function VerticalPage({ uri, page, headers, onDisplayed, screenWidth, screenHeight, fit, dpr, ratioTick, fallbackRatio }: {
  uri: string; page: number; headers: Record<string, string>; onDisplayed: (uri: string) => void;
  screenWidth: number; screenHeight: number; fit: FitMode; dpr: number; ratioTick: number; fallbackRatio: number;
}) {
  // Same source of truth as the list's getItemLayout (verticalPageHeight).
  const [ratio, setRatio] = useState(() => ratioCache.get(uri) ?? fallbackRatio);
  useEffect(() => { setRatio(ratioCache.get(uri) ?? fallbackRatio); }, [uri, ratioTick, fallbackRatio]);
  // Giant strips (hijala) and split-column pages (`01_001` + `01_002`) are
  // probed for their real sizes, then drawn as a grid of full-density tiles
  // (lib/manga/tiles.ts) instead of one bitmap the GPU can't hold or two
  // stacked half-pages. Fit-to-screen modes shrink a plain strip anyway.
  const columns = useMemo(() => pageColumns(uri), [uri]);
  const fitTiles = fit === "width" || fit === "smart" || fit === "original";
  const { layout, pending } = usePageLayout(uri, columns.length > 1 || (fitTiles && isTileHost(columns[0])), headers, setRatio);
  const dims = ratio > 0
    ? verticalDims(fit, screenWidth, screenHeight, ratio, naturalWidthCache.get(uri) ?? 0, dpr)
    : { width: screenWidth, height: screenWidth * 1.45, contentFit: "contain" as const };
  const decodeSize = useMemo(() => verticalDecodeSize(screenWidth, dpr), [screenWidth, dpr]);
  if (pending) {
    // Probing (one 64 KB range request per column) — hold the box.
    return <View style={{ width: dims.width, height: dims.height, alignSelf: "center", backgroundColor: M.night }} />;
  }
  if (layout) {
    return (
      <View style={{ width: dims.width, height: dims.height, alignSelf: "center", backgroundColor: M.night }}>
        <PageGrid layout={layout} pageUri={uri} width={dims.width} height={dims.height} page={page} headers={headers} dpr={dpr} onDisplayed={onDisplayed} />
      </View>
    );
  }
  return (
    <View style={{ width: dims.width, height: dims.height, alignSelf: "center", backgroundColor: M.night }}>
      <MangaPageImage key={uri} uri={columns[0]} page={page} headers={headers} contentFit={dims.contentFit} onDisplayed={onDisplayed}
        decodeSize={fit === "width" || fit === "smart" ? decodeSize : undefined}
        onMeasure={(event) => {
          const { width: w, height: h } = event.source;
          if (w > 0 && h > 0) {
            rememberRatio(uri, h / w);
            noteNaturalWidth(uri, w);
            setRatio(h / w);
          }
        }} />
    </View>
  );
});

function ChapterEnd({
  newer,
  older,
  onGo,
  bottomInset,
}: {
  newer: MergedChapter | null;
  older: MergedChapter | null;
  onGo: (chapter: MergedChapter) => void;
  bottomInset: number;
}) {
  return (
    <View style={[s.endBlock, { paddingBottom: bottomInset + 100 }]}>
      <View style={s.endDisc}>
        <Ionicons name="checkmark-done" size={26} color={M.nightAccent} />
      </View>
      <Text style={s.endTitle}>{t.mangaFinishedChapter}</Text>
      {newer ? (
        <Pressable style={s.endBtn} onPress={() => onGo(newer)} accessibilityRole="button">
          <Text style={s.endBtnText}>{t.mangaNextChapter} • الفصل {newer.number}</Text>
          <Ionicons name="chevron-back" size={16} color={M.white} />
        </Pressable>
      ) : (
        <Text style={s.endSub}>{t.mangaNoNewer}</Text>
      )}
      {older ? (
        <Pressable style={s.endBtnGhost} onPress={() => onGo(older)} accessibilityRole="button">
          <Text style={s.endBtnGhostText}>{t.mangaPrevChapter} • الفصل {older.number}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// ── controls ─────────────────────────────────────────────────────────────────

/** Drag/tap track to seek. Pure JS (PanResponder) — no slider dependency. */
function PageSlider({
  total,
  index,
  onJump,
}: {
  total: number;
  index: number;
  onJump: (target: number) => void;
}) {
  const [trackW, setTrackW] = useState(0);
  const [pos, setPos] = useState<number | null>(null);
  const posRef = useRef<number | null>(null);
  const trackWRef = useRef(0);
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  trackWRef.current = trackW;

  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (event) => {
          const x = clamp(event.nativeEvent.locationX, 0, trackWRef.current);
          posRef.current = x;
          setPos(x);
        },
        onPanResponderMove: (event) => {
          const x = clamp(event.nativeEvent.locationX, 0, trackWRef.current);
          posRef.current = x;
          setPos(x);
        },
        onPanResponderRelease: () => {
          const width = trackWRef.current;
          const x = posRef.current ?? 0;
          posRef.current = null;
          setPos(null);
          if (width > 0 && total > 1) onJumpRef.current(Math.round((x / width) * (total - 1)));
        },
        onPanResponderTerminate: () => {
          posRef.current = null;
          setPos(null);
        },
      }),
    [total],
  );

  const baseX = total > 1 && trackW > 0 ? (index / (total - 1)) * trackW : 0;
  const displayX = pos ?? baseX;
  const preview = pos != null && trackW > 0
    ? Math.round((pos / trackW) * (total - 1)) + 1
    : Math.min(index + 1, total);

  return (
    <View style={s.sliderWrap}>
      <Text style={s.sliderNumber}>{preview}<Text style={s.sliderTotal}> / {total}</Text></Text>
      <Text style={s.sliderLabel}>اسحب المؤشر لاختيار الصفحة</Text>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={t.mangaPageJump}
        accessibilityValue={{ min: 1, max: Math.max(1, total), now: preview }}
        accessibilityActions={[{ name: "increment", label: "الصفحة التالية" }, { name: "decrement", label: "الصفحة السابقة" }]}
        onAccessibilityAction={(event) => onJump(clamp(index + (event.nativeEvent.actionName === "increment" ? 1 : -1), 0, Math.max(0, total - 1)))}
        style={s.sliderTrack}
        onLayout={(event) => setTrackW(event.nativeEvent.layout.width)}
        {...responder.panHandlers}
      >
        <View pointerEvents="none" style={s.sliderRail} />
        <View pointerEvents="none" style={[s.sliderFill, { width: displayX }]} />
        <View pointerEvents="none" style={[s.sliderThumb, { left: clamp(displayX - 9, 0, Math.max(0, trackW - 18)) }]} />
      </View>
    </View>
  );
}

function SettingBlock({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={s.settingBlock}>
      <Text style={s.settingLabel}>{label}</Text>
      <View style={s.settingChoicesWrap}>{children}</View>
    </View>
  );
}

function ChoiceChip({ label, active, onPress, icon }: { label: string; active: boolean; onPress: () => void; icon?: keyof typeof Ionicons.glyphMap }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      style={({ pressed }) => [s.choiceChip, active && s.choiceChipActive, pressed && { opacity: 0.7 }]}
    >
      {icon && <Ionicons name={icon} size={18} color={active ? M.white : M.muted} />}
      <Text style={[s.choiceChipText, active && s.choiceChipTextActive]}>{label}</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: M.night },
  listWrap: { flex: 1 },
  zoomLayer: { flex: 1, overflow: "hidden" },
  loading: { flex: 1, alignItems: "center", justifyContent: "center", gap: 14 },
  loadingText: { ...MT.body, color: M.nightMuted },
  topBar: { position: "absolute", top: 0, left: 0, right: 0, flexDirection: "row-reverse", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingBottom: 12, backgroundColor: M.night },
  topInfo: { flex: 1, alignItems: "flex-end", minWidth: 0 },
  topTitle: { ...MT.label, color: M.white, textAlign: "right" },
  topSub: { ...MT.caption, color: M.nightAccent, textAlign: "right" },
  topProgress: { position: "absolute", bottom: 0, left: 0, right: 0, height: 3, backgroundColor: M.nightLine, alignItems: "flex-end" },
  topProgressFill: { height: 3, backgroundColor: M.nightAccent },
  roundBtn: { minWidth: 48, minHeight: 48, borderRadius: 4, alignItems: "center", justifyContent: "center", backgroundColor: M.nightPanel },
  roundBtnDim: { opacity: 0.35 },
  roundBtnActive: { backgroundColor: M.accent },
  autoPill: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  autoPillInner: { direction: "ltr", flexDirection: "row", alignItems: "center", paddingHorizontal: 6, paddingVertical: 6, borderRadius: 28, backgroundColor: "rgba(12,13,18,0.88)", borderWidth: 1, borderColor: M.nightLine },
  autoPillBtn: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", marginHorizontal: 2 },
  autoPillPlay: { backgroundColor: M.accent, marginLeft: 6 },
  autoPillSpeed: { ...MT.number, minWidth: 40, textAlign: "center", color: M.nightAccent },
  speedRow: { direction: "ltr", width: "100%", flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  speedBtn: { width: 48, height: 48, borderRadius: 4, alignItems: "center", justifyContent: "center", backgroundColor: M.sheet, borderWidth: 1, borderColor: M.line },
  speedBars: { flex: 1, flexDirection: "row", alignItems: "flex-end", justifyContent: "center", marginHorizontal: 12 },
  speedBar: { width: 14, marginHorizontal: 3, borderRadius: 2, backgroundColor: M.line },
  speedBarOn: { backgroundColor: M.accent },
  bottomBar: { position: "absolute", bottom: 0, left: 0, right: 0, flexDirection: "row-reverse", alignItems: "stretch", justifyContent: "space-between", gap: 6, paddingHorizontal: 12, paddingTop: 12, backgroundColor: M.night, borderTopWidth: 1, borderColor: M.nightLine },
  toolBtn: { flex: 1, minWidth: 48, minHeight: 56, borderRadius: 4, alignItems: "center", justifyContent: "center", backgroundColor: M.nightPanel },
  toolLabel: { ...MT.caption, fontSize: 11, color: M.nightMuted },
  pageIndicator: { minHeight: 56, flex: 1, justifyContent: "center", alignItems: "center", paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4, backgroundColor: M.nightPanel },
  pageIndicatorText: { ...MT.number, color: M.nightAccent },
  endBlock: { alignItems: "center", gap: 14, paddingHorizontal: 24, paddingTop: 40, backgroundColor: M.night },
  endDisc: { width: 64, height: 64, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: M.nightPanel, borderWidth: 1, borderColor: M.nightLine },
  endTitle: { ...MT.heading, color: M.white, textAlign: "center" },
  endSub: { ...MT.body, color: M.nightMuted, textAlign: "center" },
  endBtn: { minHeight: 52, flexDirection: "row-reverse", alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: M.accent, borderRadius: 4, paddingHorizontal: 20, paddingVertical: 12 },
  endBtnText: { ...MT.label, color: M.white, flexShrink: 1, textAlign: "center" },
  endBtnGhost: { minHeight: 48, justifyContent: "center", borderRadius: 4, borderWidth: 1, borderColor: M.nightLine, backgroundColor: M.nightPanel, paddingHorizontal: 18, paddingVertical: 10 },
  endBtnGhostText: { ...MT.caption, color: M.nightMuted, textAlign: "center" },
  modalBackdrop: { ...MANGA_FILL, backgroundColor: M.scrim },
  sheet: { position: "absolute", left: 0, right: 0, bottom: 0, maxHeight: "82%", backgroundColor: M.paper, borderTopLeftRadius: 12, borderTopRightRadius: 12 },
  settingsSheet: { position: "absolute", left: 0, right: 0, bottom: 0, maxHeight: "88%", backgroundColor: M.paper, borderTopLeftRadius: 12, borderTopRightRadius: 12 },
  settingsScroll: { flexShrink: 1 },
  settingsBody: { paddingBottom: 12 },
  sheetHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 20, paddingTop: 16, paddingBottom: 12, gap: 12, borderBottomWidth: 1, borderColor: M.line },
  sheetClose: { width: 48, height: 48, borderRadius: 4, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: M.line, backgroundColor: M.sheet },
  sheetTitle: { ...MT.heading, flexShrink: 1, color: M.ink, textAlign: "right" },
  sheetSearch: { flexDirection: "row", alignItems: "center", gap: 10, marginHorizontal: 20, marginVertical: 12, minHeight: 56, paddingHorizontal: 12, borderRadius: 4, backgroundColor: M.sheet, borderWidth: 1, borderColor: M.line },
  sheetSearchInput: { ...MT.body, flex: 1, minWidth: 0, color: M.ink, textAlign: "right", paddingVertical: 12 },
  readingNow: { ...MT.caption, color: M.accent, textAlign: "right", marginTop: 4, marginRight: 4 },
  sheetHint: { ...MT.caption, color: M.muted, textAlign: "center", paddingVertical: 10, paddingHorizontal: 20 },
  jumpSheet: { position: "absolute", left: 0, right: 0, bottom: 0, backgroundColor: M.paper, borderTopLeftRadius: 12, borderTopRightRadius: 12 },
  sliderWrap: { paddingHorizontal: 28, paddingTop: 24, gap: 8 },
  sliderNumber: { ...MT.number, fontSize: 36, lineHeight: 46, color: M.accent, textAlign: "center" },
  sliderTotal: { ...MT.number, fontSize: 18, color: M.muted },
  sliderLabel: { ...MT.body, color: M.muted, textAlign: "center" },
  sliderTrack: { minHeight: 56, justifyContent: "center" },
  sliderRail: { position: "absolute", left: 0, right: 0, height: 4, backgroundColor: M.line },
  sliderFill: { position: "absolute", left: 0, height: 4, backgroundColor: M.accent },
  sliderThumb: { position: "absolute", width: 18, height: 24, borderRadius: 4, backgroundColor: M.accent, borderWidth: 2, borderColor: M.sheet },
  settingBlock: { paddingHorizontal: 20, paddingVertical: 18, alignItems: "flex-end", gap: 12, borderBottomWidth: 1, borderColor: M.line },
  settingLabel: { ...MT.label, color: M.ink },
  settingChoicesWrap: { flexDirection: "row-reverse", flexWrap: "wrap", gap: 8 },
  choiceChip: { minHeight: 48, flexDirection: "row-reverse", alignItems: "center", justifyContent: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 4, backgroundColor: M.sheet, borderWidth: 1, borderColor: M.line },
  choiceChipActive: { backgroundColor: M.ink, borderColor: M.ink },
  choiceChipText: { ...MT.label, color: M.muted, flexShrink: 1 },
  choiceChipTextActive: { color: M.white },
});
