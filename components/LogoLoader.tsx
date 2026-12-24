// The Pantoufa loading mark — replaces every ActivityIndicator in the app.
//
// Anatomy (all layers are plain Views/Images driven by RN core Animated with the
// native driver, so it ships over OTA — no SVG/Reanimated/Lottie native code):
//   1. orbit   — a two-tone periwinkle→mint arc spinning around the mark
//   2. halo    — a soft breathing glow behind the mark (large sizes only)
//   3. ghost   — the "P" glyph at low opacity (the empty vessel)
//   4. fill    — the gradient "P" wiped in from the bottom and drained out the
//                top through a counter-translated clip window ("liquid fill")
//
// API mirrors ActivityIndicator (size: "small" | "large" | number, color) so the
// swap is drop-in. When `color` is outside the accent family (white/dark ink
// inside buttons, gold, muted) the mark renders monochrome in that color.

import { memo, useEffect, useRef } from "react";
import {
  Animated,
  Easing,
  Image,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { C, AR } from "../lib/theme";
import { useReducedMotion } from "../lib/motion";

const MARK = require("../assets/brand/loader-mark.png");
const MARK_MONO = require("../assets/brand/loader-mark-mono.png");
const MARK_RATIO = 114 / 192; // width / height of the generated PNGs

const ACCENT_FAMILY = new Set(
  [C.accent, C.ember, C.violet, C.mint, C.accentMuted, C.emberDeep, "#8B93FF", "#5EEAD4", "#9B8CFF"]
    .map((c) => c.toLowerCase()),
);

export type LoaderSize = "small" | "large" | number;

function boxFor(size: LoaderSize | undefined) {
  // Sized so the liquid fill inside the "P" is actually legible: below ~34dp
  // the glyph shrank to ~14px and the animation read as a static dot.
  if (typeof size === "number") return Math.max(28, size);
  return size === "large" ? 84 : 36;
}

export interface LogoLoaderProps {
  size?: LoaderSize;
  color?: string;
  style?: StyleProp<ViewStyle>;
  /** Optional caption under the mark (full-page states). */
  label?: string;
  /** ActivityIndicator compat — when false nothing is rendered. */
  animating?: boolean;
  /** ActivityIndicator compat; accepted and ignored. */
  hidesWhenStopped?: boolean;
  testID?: string;
}

export const LogoLoader = memo(function LogoLoader({
  size = "small",
  color,
  style,
  label,
  animating = true,
  testID,
}: LogoLoaderProps) {
  const reduced = useReducedMotion();
  const D = boxFor(size);
  const glyphH = Math.round(D * 0.6);
  const glyphW = Math.round(glyphH * MARK_RATIO);
  const ring = Math.max(2.5, Math.round(D * 0.07 * 2) / 2);
  const mono = !!color && !ACCENT_FAMILY.has(color.toLowerCase());
  const big = D >= 44;

  const spin = useRef(new Animated.Value(0)).current;
  const fill = useRef(new Animated.Value(0)).current;
  const pulse = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!animating) return;
    // isInteraction:false — an infinite loop must never hold an
    // InteractionManager handle (see Shimmer / runAfterInteractions memory).
    const opts = { useNativeDriver: true, isInteraction: false } as const;
    if (reduced) {
      fill.setValue(1);
      spin.setValue(0.125);
      const calm = Animated.loop(Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 1100, easing: Easing.inOut(Easing.sin), ...opts }),
        Animated.timing(pulse, { toValue: 0, duration: 1100, easing: Easing.inOut(Easing.sin), ...opts }),
      ]));
      calm.start();
      return () => calm.stop();
    }
    spin.setValue(0);
    fill.setValue(0);
    const anim = Animated.parallel([
      Animated.loop(Animated.timing(spin, { toValue: 1, duration: 1300, easing: Easing.linear, ...opts })),
      // Slow, deliberate fill → hold → drain so the motion reads at a glance.
      Animated.loop(Animated.sequence([
        Animated.timing(fill, { toValue: 1, duration: 1050, easing: Easing.inOut(Easing.cubic), ...opts }),
        Animated.delay(320),
        Animated.timing(fill, { toValue: 2, duration: 850, easing: Easing.inOut(Easing.cubic), ...opts }),
        Animated.timing(fill, { toValue: 0, duration: 0, ...opts }),
        Animated.delay(180),
      ])),
      Animated.loop(Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 860, easing: Easing.inOut(Easing.sin), ...opts }),
        Animated.timing(pulse, { toValue: 0, duration: 860, easing: Easing.inOut(Easing.sin), ...opts }),
      ])),
    ]);
    anim.start();
    return () => anim.stop();
  }, [animating, reduced, spin, fill, pulse]);

  if (!animating) return null;

  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  const clipY = fill.interpolate({ inputRange: [0, 1, 2], outputRange: [glyphH, 0, -glyphH] });
  const innerY = fill.interpolate({ inputRange: [0, 1, 2], outputRange: [-glyphH, 0, glyphH] });
  const breathe = pulse.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1.04] });
  const haloOpacity = pulse.interpolate({ inputRange: [0, 1], outputRange: [0.35, 0.85] });

  const arcA = mono ? color! : C.accent;
  const arcB = mono ? withAlpha(color!, 0.45) : C.mint;
  const track = mono ? withAlpha(color!, 0.14) : "rgba(139,147,255,0.12)";

  return (
    <View
      style={[s.wrap, style]}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label || "Loading"}
      accessibilityState={{ busy: true }}
      testID={testID}
    >
      <View style={{ width: D, height: D, alignItems: "center", justifyContent: "center" }}>
        {big && !mono ? (
          <Animated.View
            pointerEvents="none"
            style={[s.halo, { width: D * 0.92, height: D * 0.92, borderRadius: D, opacity: haloOpacity }]}
          />
        ) : null}
        {/* static track */}
        <View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { borderRadius: D / 2, borderWidth: ring, borderColor: track }]}
        />
        {/* spinning two-tone arc */}
        <Animated.View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: D / 2,
              borderWidth: ring,
              borderTopColor: arcA,
              borderRightColor: arcB,
              borderBottomColor: "transparent",
              borderLeftColor: "transparent",
              transform: [{ rotate }],
            },
          ]}
        />
        <Animated.View style={{ width: glyphW, height: glyphH, transform: [{ scale: breathe }] }}>
          {/* ghost vessel */}
          <Image
            source={MARK_MONO}
            style={{ position: "absolute", width: glyphW, height: glyphH, tintColor: mono ? color : C.white, opacity: mono ? 0.3 : 0.2 }}
            resizeMode="contain"
          />
          {/* liquid fill through a counter-translated clip */}
          <Animated.View style={{ width: glyphW, height: glyphH, overflow: "hidden", transform: [{ translateY: clipY }] }}>
            <Animated.View style={{ transform: [{ translateY: innerY }] }}>
              <Image
                source={mono ? MARK_MONO : MARK}
                style={mono ? { width: glyphW, height: glyphH, tintColor: color } : { width: glyphW, height: glyphH }}
                resizeMode="contain"
              />
            </Animated.View>
          </Animated.View>
        </Animated.View>
      </View>
      {label ? <Text style={[s.label, { color: mono ? color : C.textSecondary }]} numberOfLines={2}>{label}</Text> : null}
    </View>
  );
});

/** Centered full-area loading state: the mark + optional caption. */
export function LoaderScreen({ label, style }: { label?: string; style?: StyleProp<ViewStyle> }) {
  return (
    <View style={[s.screen, style]}>
      <LogoLoader size="large" label={label} />
    </View>
  );
}

function withAlpha(color: string, a: number): string {
  const c = color.trim();
  const hex = c.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = h.split("").map((x) => x + x).join("");
    const n = parseInt(h, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  const rgb = c.match(/^rgba?\(([^)]+)\)$/i);
  if (rgb) {
    const [r, g, b] = rgb[1].split(",").map((x) => x.trim());
    return `rgba(${r},${g},${b},${a})`;
  }
  if (c === "white") return `rgba(255,255,255,${a})`;
  if (c === "black") return `rgba(0,0,0,${a})`;
  return c;
}

const s = StyleSheet.create({
  wrap: { alignItems: "center", justifyContent: "center" },
  halo: {
    position: "absolute",
    backgroundColor: "rgba(139,147,255,0.16)",
    shadowColor: C.accent,
    shadowOpacity: 0.6,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 0 },
  },
  label: {
    marginTop: 14,
    fontSize: 13,
    fontFamily: AR.medium,
    textAlign: "center",
    maxWidth: 260,
    letterSpacing: 0,
  },
  screen: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
});

/** Absolutely-centered mark laid over a skeleton region (hero, grid). */
export function LoaderOverlay({ size = "large", top }: { size?: LoaderSize; top?: number }) {
  return (
    <View
      pointerEvents="none"
      style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: top == null ? "center" : "flex-start", paddingTop: top ?? 0 }]}
    >
      <LogoLoader size={size} />
    </View>
  );
}
