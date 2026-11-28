import { useEffect, useState, type ReactNode } from "react";
import { type StyleProp, type ViewStyle } from "react-native";
import { LiquidGlassView, type GlassPresetProps } from "react-native-liquid-glassmorphism";
import { useGlassPaused } from "../lib/glassPause";

type Preset = "navigationBar" | "floatingTabBar" | "cardOverMedia" | "compactControl" | "frosted" | "crystal";

/** How long a `staticBackdrop` glass keeps capturing after mount / a resume —
 *  covers entrance animations (Rise ≈ 400ms + delay) and first layout. */
const STATIC_SETTLE_MS = 1200;

/**
 * Real Liquid Glass (react-native-liquid-glassmorphism):
 *  - iOS 26: Apple's native UIGlassEffect.
 *  - Android 13+: per-frame backdrop capture → blur → AGSL refractive lens
 *    (edge refraction, chromatic dispersion, Fresnel rim, specular).
 *  - Android 12: RenderEffect blur + tint; older: translucent tint.
 *
 * Use it for FLOATING CHROME over content (tab bar, top bars, floating
 * buttons) — that's where Apple uses it, and each view captures its backdrop
 * every frame, so keep the count per screen small. Over a solid background
 * the refraction has nothing to bend; content cards use <Glass> panels.
 */
export function LiquidGlass({
  children,
  style,
  radius,
  preset = "compactControl",
  interactive,
  tintColor,
  variant,
  legibilityFloor,
  thickness,
  edgeReflectionStrength,
  pointerEvents,
  paused: pausedProp,
  staticBackdrop,
}: {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  radius: number;
  preset?: Preset;
  interactive?: boolean;
  tintColor?: string;
  variant?: GlassPresetProps["variant"];
  legibilityFloor?: number;
  thickness?: number;
  /** Mirrored "echo" band at the rim (Android). Keep low over text/busy art. */
  edgeReflectionStrength?: number;
  pointerEvents?: "box-none" | "none" | "box-only" | "auto";
  /** Hold the last frame (no per-frame capture), e.g. while hidden at opacity 0. */
  paused?: boolean;
  /**
   * Nothing behind this glass ever changes relative to it — a header button on
   * an opaque, non-scrolling header. Capturing re-draws the screen in software
   * on EVERY frame anything moves (each scroll frame of the list below), yet
   * the glass would only redraw if its own backdrop changed, which it never
   * does. So: capture for a moment after mount / every transition, then hold
   * that frame. Pixel-identical, and the scroll pays nothing for it.
   */
  staticBackdrop?: boolean;
}) {
  // Capture is suspended while a screen transition runs (see lib/glassPause).
  const navPaused = useGlassPaused();
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!staticBackdrop) return;
    // Each resume (mount, end of a transition, the refresh pulse) re-opens the
    // capture window so the held frame is always of the settled screen.
    if (navPaused) { setSettled(false); return; }
    const timer = setTimeout(() => setSettled(true), STATIC_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [staticBackdrop, navPaused]);
  const paused = navPaused || !!pausedProp || (!!staticBackdrop && settled);
  return (
    <LiquidGlassView
      paused={paused}
      preset={preset}
      borderRadius={radius}
      interactive={interactive}
      tintColor={tintColor}
      variant={variant}
      legibilityFloor={legibilityFloor}
      thickness={thickness}
      edgeReflectionStrength={edgeReflectionStrength}
      pointerEvents={pointerEvents}
      style={[{ borderRadius: radius, overflow: "hidden" }, style]}
    >
      {children}
    </LiquidGlassView>
  );
}
