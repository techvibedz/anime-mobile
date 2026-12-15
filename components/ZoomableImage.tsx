// Pinch-to-zoom + drag + double-tap image for the full-screen poster viewer.
// Built on gesture-handler with RN core Animated (JS-thread callbacks via
// runOnJS(true)) — no Reanimated, which crashes older runtimes at import.
// Must sit inside its own GestureHandlerRootView when rendered in a <Modal>.

import { useMemo, useRef } from "react";
import { Animated, StyleSheet, type StyleProp, type ImageStyle } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { Image } from "expo-image";

const MAX = 5;

export function ZoomableImage({
  uri,
  style,
  onError,
}: {
  uri?: string;
  style?: StyleProp<ImageStyle>;
  onError?: () => void;
}) {
  const scale = useRef(new Animated.Value(1)).current;
  const tx = useRef(new Animated.Value(0)).current;
  const ty = useRef(new Animated.Value(0)).current;
  const st = useRef({ scale: 1, baseScale: 1, x: 0, y: 0, baseX: 0, baseY: 0 }).current;

  const gesture = useMemo(() => {
    const reset = () => {
      st.scale = st.baseScale = 1;
      st.x = st.y = st.baseX = st.baseY = 0;
      Animated.parallel([
        Animated.spring(scale, { toValue: 1, useNativeDriver: true, bounciness: 0 }),
        Animated.spring(tx, { toValue: 0, useNativeDriver: true, bounciness: 0 }),
        Animated.spring(ty, { toValue: 0, useNativeDriver: true, bounciness: 0 }),
      ]).start();
    };
    const pinch = Gesture.Pinch()
      .runOnJS(true)
      .onUpdate((e) => {
        st.scale = Math.min(MAX, Math.max(0.8, st.baseScale * e.scale));
        scale.setValue(st.scale);
      })
      .onEnd(() => {
        if (st.scale <= 1) reset();
        else st.baseScale = st.scale;
      });
    const pan = Gesture.Pan()
      .runOnJS(true)
      .averageTouches(true)
      .onUpdate((e) => {
        if (st.scale <= 1) return;
        st.x = st.baseX + e.translationX;
        st.y = st.baseY + e.translationY;
        tx.setValue(st.x);
        ty.setValue(st.y);
      })
      .onEnd(() => {
        st.baseX = st.x;
        st.baseY = st.y;
      });
    const doubleTap = Gesture.Tap()
      .runOnJS(true)
      .numberOfTaps(2)
      .onEnd(() => {
        if (st.scale > 1) return reset();
        st.scale = st.baseScale = 2.5;
        Animated.spring(scale, { toValue: 2.5, useNativeDriver: true, bounciness: 0 }).start();
      });
    return Gesture.Simultaneous(pinch, pan, doubleTap);
  }, [scale, tx, ty, st]);

  return (
    <GestureHandlerRootView style={s.fill}>
      <GestureDetector gesture={gesture}>
        <Animated.View style={[s.fill, { transform: [{ translateX: tx }, { translateY: ty }, { scale }] }]}>
          <Image
            source={{ uri }}
            style={style}
            contentFit="contain"
            cachePolicy="memory-disk"
            transition={250}
            onError={onError}
          />
        </Animated.View>
      </GestureDetector>
    </GestureHandlerRootView>
  );
}

const s = StyleSheet.create({ fill: { flex: 1, width: "100%" } });
