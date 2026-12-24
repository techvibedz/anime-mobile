// Pull-to-refresh with the Pantoufa loading mark instead of the stock Material
// spinner — a drop-in for RN's <RefreshControl> (pass it as `refreshControl`).
//
// How it works on Android (OTA-safe, no native code):
//   • RN's ScrollView clones the `refreshControl` element and hands it the
//     scroll view as `children` + the outer layout `style`. We render the real
//     native RefreshControl (so the swipe gesture, thresholds and onRefresh are
//     untouched) but park its Material disc far off-screen via
//     progressViewOffset and make it transparent.
//   • Our own LogoLoader disc is drawn on top. A downward pull at the top of
//     the list springs it into a "peek"; on release it settles and animates
//     while `refreshing`, or tucks away if the pull fell short. It stays at
//     least MIN_VISIBLE_MS so instant (cached) reloads still show it.
//   • JS can't follow the finger once the native pull starts: the scroll view
//     grabs the touch and gesture-handler cancels every handler. So a Manual
//     gesture (never activates, observe-only) detects the pull's start, and
//     the scroll view's onScrollEndDrag (wrapped) reports the finger lift.
//   • "At the top" comes from the scroll view's own onScroll, also wrapped.
// iOS keeps the native control (tinted) — the RefreshControl is a child there.

import { cloneElement, isValidElement, useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  Animated,
  Easing,
  Platform,
  RefreshControl,
  StyleSheet,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { C } from "../lib/theme";
import { LogoLoader } from "./LogoLoader";

const DISC = 72;
/** Pull value while the finger is down (1 = resting spot while refreshing). */
const PEEK = 0.7;
/** Minimum time the mark stays up once shown, so cached reloads still read. */
const MIN_VISIBLE_MS = 1400;

export interface LogoRefreshControlProps {
  refreshing: boolean;
  onRefresh?: () => void;
  /** Where the disc settles while refreshing, from the list's top edge (dp). */
  indicatorTop?: number;
  /** Accepted for RefreshControl compatibility. */
  tintColor?: string;
  colors?: string[];
  progressBackgroundColor?: string;
  enabled?: boolean;
  // Injected by ScrollView on Android:
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

export function LogoRefreshControl(props: LogoRefreshControlProps) {
  if (Platform.OS !== "android") {
    return (
      <RefreshControl
        refreshing={props.refreshing}
        onRefresh={props.onRefresh}
        tintColor={C.accent}
        enabled={props.enabled}
      />
    );
  }
  return <AndroidLogoRefresh {...props} />;
}

function AndroidLogoRefresh({
  refreshing,
  onRefresh,
  indicatorTop = 14,
  enabled = true,
  style,
  children,
}: LogoRefreshControlProps) {
  const pull = useRef(new Animated.Value(0)).current; // 0 hidden · PEEK pulling · 1 resting
  const [shown, setShown] = useState(false);
  const shownRef = useRef(false);
  const scrollY = useRef(0);
  const downAt = useRef<{ y: number; top: boolean } | null>(null);
  const peeking = useRef(false);
  const refreshAt = useRef(0); // when the native control last fired onRefresh
  const refreshingRef = useRef(refreshing);
  refreshingRef.current = refreshing;
  const settle = useRef<Animated.CompositeAnimation | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const later = (fn: () => void, ms: number) => { timers.current.push(setTimeout(fn, ms)); };
  const clearTimers = () => { timers.current.forEach(clearTimeout); timers.current = []; };
  useEffect(() => () => clearTimers(), []);

  const show = useCallback((v: boolean) => {
    if (shownRef.current === v) return;
    shownRef.current = v;
    setShown(v);
  }, []);

  const animateTo = useCallback((to: number, done?: () => void) => {
    settle.current?.stop();
    settle.current = to === 0
      ? Animated.timing(pull, { toValue: 0, duration: 240, easing: Easing.in(Easing.cubic), useNativeDriver: true, isInteraction: false })
      : Animated.spring(pull, { toValue: to, damping: 14, stiffness: 170, mass: 0.7, useNativeDriver: true, isInteraction: false });
    settle.current.start(({ finished }) => { if (finished) done?.(); });
  }, [pull]);

  const retract = useCallback(() => {
    peeking.current = false;
    if (refreshingRef.current) return;
    // Hold the mark long enough to read as an animation even when the reload
    // resolves from cache in a few ms.
    const wait = Math.max(0, MIN_VISIBLE_MS - (Date.now() - refreshAt.current));
    clearTimers();
    later(() => {
      if (refreshingRef.current || peeking.current) return;
      animateTo(0, () => { if (!refreshingRef.current && !peeking.current) show(false); });
    }, wait);
  }, [animateTo, show]);

  // refreshing true → park the disc at its resting spot; false → tuck away.
  useEffect(() => {
    if (refreshing) {
      clearTimers();
      show(true);
      animateTo(1);
    } else if (shownRef.current && !peeking.current) {
      retract();
    }
  }, [refreshing, animateTo, show, retract]);

  // A downward pull began at the very top: the native control now owns the
  // touch (gesture-handler gets cancelled), so spring the mark into a "peek"
  // and resolve it when the finger lifts (onScrollEndDrag below).
  const startPeek = useCallback(() => {
    if (peeking.current || refreshingRef.current || !enabled) return;
    peeking.current = true;
    clearTimers();
    show(true);
    animateTo(PEEK);
    later(() => { if (peeking.current) retract(); }, 5000); // never strand it
  }, [enabled, animateTo, show, retract]);

  const onTouchDown = useCallback((y: number) => {
    downAt.current = { y, top: scrollY.current <= 1 };
  }, []);

  const onTouchMove = useCallback((y: number) => {
    const d = downAt.current;
    if (!d || !d.top) return;
    if (y - d.y > 3) startPeek();
  }, [startPeek]);

  const onFingerUp = useCallback(() => {
    downAt.current = null;
    if (!peeking.current) return;
    // The native control flips `refreshing` (via onRefresh) on release when
    // the pull passed its threshold; give that a beat before deciding.
    later(() => {
      if (!peeking.current) return;
      peeking.current = false;
      if (refreshingRef.current || Date.now() - refreshAt.current < MIN_VISIBLE_MS) { animateTo(1); retract(); }
      else retract();
    }, 140);
  }, [animateTo, retract]);

  // The native control calls this the instant a long-enough pull is released —
  // the most reliable "it's refreshing" signal (a cached reload may flip
  // `refreshing` true→false before React even paints).
  const handleRefresh = useCallback(() => {
    refreshAt.current = Date.now();
    peeking.current = false;
    clearTimers();
    show(true);
    animateTo(1);
    onRefresh?.();
    later(() => { if (!refreshingRef.current) retract(); }, MIN_VISIBLE_MS);
  }, [onRefresh, animateTo, show, retract]);

  const gesture = useMemo(
    () =>
      Gesture.Manual()
        .runOnJS(true)
        .shouldCancelWhenOutside(false)
        .onTouchesDown((e) => { const t = e.allTouches[0]; if (t) onTouchDown(t.absoluteY); })
        .onTouchesMove((e) => { const t = e.allTouches[0]; if (t) onTouchMove(t.absoluteY); })
        .onTouchesUp((e, manager) => { if (e.numberOfTouches === 0) { onFingerUp(); manager.end(); } })
        .onTouchesCancelled((_e, manager) => { manager.end(); }),
    [onTouchDown, onTouchMove, onFingerUp],
  );

  // Wrap the scroll view's own handlers: offset (are we at the top?), drag
  // start (catch pulls the Manual gesture missed) and drag end (finger lift).
  type ScrollerProps = {
    onScroll?: (e: NativeSyntheticEvent<NativeScrollEvent>) => void;
    onScrollBeginDrag?: (e: NativeSyntheticEvent<NativeScrollEvent>) => void;
    onScrollEndDrag?: (e: NativeSyntheticEvent<NativeScrollEvent>) => void;
    scrollEventThrottle?: number;
  };
  const scroller = isValidElement(children)
    ? (() => {
        const el = children as ReactElement<ScrollerProps>;
        const { onScroll, onScrollBeginDrag, onScrollEndDrag } = el.props;
        return cloneElement(el, {
          scrollEventThrottle: el.props.scrollEventThrottle ?? 16,
          onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
            scrollY.current = e.nativeEvent.contentOffset.y;
            if (scrollY.current > 1 && peeking.current) retract(); // it was a scroll, not a pull
            if (typeof onScroll === "function") onScroll(e);
          },
          onScrollBeginDrag: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
            if (typeof onScrollBeginDrag === "function") onScrollBeginDrag(e);
          },
          onScrollEndDrag: (e: NativeSyntheticEvent<NativeScrollEvent>) => {
            onFingerUp();
            if (typeof onScrollEndDrag === "function") onScrollEndDrag(e);
          },
        });
      })()
    : children;

  const translateY = pull.interpolate({
    inputRange: [0, 1, 2],
    outputRange: [-DISC - 8, indicatorTop, indicatorTop + 26],
  });
  const opacity = pull.interpolate({ inputRange: [0, 0.25, 1], outputRange: [0, 0.85, 1], extrapolate: "clamp" });
  const scale = pull.interpolate({ inputRange: [0, 1], outputRange: [0.7, 1], extrapolate: "clamp" });

  return (
    <GestureDetector gesture={gesture}>
      <View style={style} collapsable={false}>
        <RefreshControl
          refreshing={refreshing}
          onRefresh={handleRefresh}
          enabled={enabled}
          style={s.fill}
          // Hide the Material disc: transparent AND parked far above the view.
          colors={["transparent"]}
          progressBackgroundColor="transparent"
          progressViewOffset={-400}
        >
          {scroller}
        </RefreshControl>
        {shown ? (
          <Animated.View
            pointerEvents="none"
            style={[s.disc, { opacity, transform: [{ translateY }, { scale }] }]}
          >
            <LogoLoader size={58} />
          </Animated.View>
        ) : null}
      </View>
    </GestureDetector>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  disc: {
    position: "absolute",
    top: 0,
    alignSelf: "center",
    width: DISC,
    height: DISC,
    borderRadius: DISC / 2,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(16,17,22,0.92)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(139,147,255,0.45)",
    shadowColor: C.accent,
    shadowOpacity: 0.5,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 0 },
    elevation: 8,
    zIndex: 50,
  },
});
