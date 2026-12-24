import { openContentActions } from "../components/ContentActionSheet";
import { LinearGradient } from "expo-linear-gradient";
import { Image } from "expo-image";
import { useVisibleItems, animeTarget } from "../lib/contentFilter";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Aurora, ScreenHeader } from "../components/ScreenChrome";
import { CardLayoutControl } from "../components/CardLayoutControl";
import { DubBadge, PosterCard } from "../components/PosterCard";
import { RtlRow } from "../components/RtlRow";
import { useCardLayout } from "../lib/cardLayout";
import { warmAnimeDetail } from "../lib/api";
import { fetchDubPage, type DubSection, type DubTitle } from "../lib/stardima";
import { C, R, S, TAr } from "../lib/theme";

const tabs = { series: "مسلسلات", films: "أفلام", summer: "أجواء الصيف" } as const;
const gap = S.gapRelaxed;

export default function DubbedScreen() {
  const insets = useSafeAreaInsets();
  const cards = useCardLayout("dubbed", gap);
  const [tab, setTab] = useState<keyof typeof tabs>("series");
  const { q } = useLocalSearchParams<{ q?: string }>();
  const [input, setInput] = useState(q || "");
  const [query, setQuery] = useState(q || "");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(input.trim()), 450);
    return () => clearTimeout(timer);
  }, [input]);
  const section = query ? "search" : tab;
  return <View style={{ flex: 1, backgroundColor: C.void, paddingTop: insets.top }}>
    <Aurora />
    <ScreenHeader title="المدبلجات" right={<CardLayoutControl layout={cards.layout} onChange={cards.setLayout} />} />
    <View style={s.search}>
      <Ionicons name="search" size={20} color={C.textSecondary} />
      <TextInput style={s.input} placeholder="ابحث عن أنمي أو كرتون مدبلج" placeholderTextColor={C.textMuted}
        value={input} onChangeText={setInput} onSubmitEditing={() => setQuery(input.trim())} returnKeyType="search" />
      {!!input && <Pressable hitSlop={10} accessibilityLabel="مسح البحث" onPress={() => { setInput(""); setQuery(""); }}>
        <Ionicons name="close-circle" color={C.textMuted} size={21} />
      </Pressable>}
    </View>
    <View>
      <RtlRow contentContainerStyle={s.rail}>
        {(Object.keys(tabs) as (keyof typeof tabs)[]).map(key =>
          <Pressable key={key} accessibilityRole="tab" accessibilityState={{ selected: section === key }}
            style={[s.pill, section === key && { backgroundColor: C.accent }]}
            onPress={() => { setInput(""); setQuery(""); setTab(key); }}>
            <Ionicons name={key === "summer" ? "sunny-outline" : key === "films" ? "film-outline" : "tv-outline"} size={17} color={section === key ? C.textOnAccent : C.text} />
            <Text style={[s.label, section === key && { color: C.textOnAccent }]}>{tabs[key]}</Text>
          </Pressable>)}
      </RtlRow>
    </View>
    <Catalog key={section + query} section={section} query={query} cards={cards} bottom={insets.bottom} />
  </View>;
}

function Spotlight({ item }: { item: DubTitle }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={item.title}
      onLongPress={() => openContentActions(animeTarget(item))}
      onPressIn={() => warmAnimeDetail(item.href)}
      onPress={() => router.push(`/anime/${encodeURIComponent(item.href)}`)}
      style={({pressed}) => [s.hero, pressed && { opacity: 0.86 }]}>
      <Image source={{ uri: item.image }} style={StyleSheet.absoluteFill} contentFit="cover" blurRadius={18} />
      <LinearGradient colors={["rgba(16,17,31,0.36)", "rgba(14,15,28,0.88)", "#10111F"]}
        start={{x:0,y:0}} end={{x:1,y:0}} style={StyleSheet.absoluteFill} />
      <View style={s.heroCopy}>
        <View style={s.eyebrow}>
          <Ionicons name="sparkles" size={14} color={C.accent} />
          <Text style={s.pick}>من اختياراتنا</Text>
        </View>
        <Text numberOfLines={2} style={s.heroTitle}>{item.title}</Text>
        <Text style={s.meta}>{item.kind}  •  {item.audio}</Text>
        <View style={s.cta}>
          <Text style={s.ctaText}>عرض التفاصيل</Text>
          <Ionicons name="arrow-back" size={15} color={C.textOnAccent} />
        </View>
      </View>
      <View>
        <Image source={{uri: item.image}} style={s.cover} contentFit="cover" />
        <View style={s.mic}><DubBadge /></View>
      </View>
    </Pressable>
  );
}

function Catalog({ section, query, cards, bottom }: {
  section: DubSection; query: string; cards: ReturnType<typeof useCardLayout>; bottom: number;
}) {
  const [items, setItems] = useState<DubTitle[]>([]);
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"loading" | "error" | "more" | "end">("loading");
  const loaded = useRef(0);
  const requested = useRef(1);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setStatus("loading");
    fetchDubPage(section, page, query, controller).then(result => {
      if (!active) return;
      loaded.current = page;
      setItems(old => Array.from(new Map([...(page === 1 ? [] : old), ...result.items].map(x => [x.href, x])).values()));
      setStatus(result.more ? "more" : "end");
    }).catch(() => { if (active) setStatus("error"); });
    return () => { active = false; controller.abort(); };
  }, [section, page, query, attempt]);

  const visibleCards = useVisibleItems(items, animeTarget);
  const next = () => {
    if (status !== "more" || requested.current !== loaded.current) return;
    requested.current++;
    setStatus("loading");
    setPage(requested.current);
  };
  // Filtered search pages can contain only subtitles or repeats. Keep
  // advancing even when the list height doesn't change to trigger another end event.
  const lastCount = useRef(0);
  useEffect(() => {
    if (status !== "more") return;
    const skipped = visibleCards.length === lastCount.current;
    lastCount.current = visibleCards.length;
    if (skipped || visibleCards.length < cards.columns * 2) next();
  }, [status, visibleCards.length, cards.columns]);
  const spotlight = !query && cards.layout !== "list" && visibleCards[0]?.image ? visibleCards[0] : null;
  const grid = spotlight ? visibleCards.slice(1) : visibleCards;
  return <FlatList key={cards.layout + cards.columns} data={grid} numColumns={cards.columns}
    keyExtractor={item => item.href} columnWrapperStyle={cards.columnWrapperStyle}
    contentContainerStyle={{ paddingHorizontal: S.paddingContent, paddingBottom: bottom + 32, rowGap: gap }}
    keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
    refreshing={status === "loading" && page === 1 && !!items.length}
    showsVerticalScrollIndicator={false} initialNumToRender={12} maxToRenderPerBatch={9} windowSize={7}
    onEndReached={next} onEndReachedThreshold={0.65}
    ListHeaderComponent={visibleCards.length ? <View>
      {spotlight && <Spotlight item={spotlight} />}
      {!!grid.length && <View style={s.heading}>
        <View style={s.tick} />
        <Text style={s.headingTitle} numberOfLines={1}>{query ? "نتائج البحث" : section === "films" ? "أفلام مدبلجة" : section === "summer" ? "مختارات الصيف" : "مسلسلات مدبلجة"}</Text>
      </View>}
    </View> : null}
    onRefresh={() => { requested.current = 1; lastCount.current = 0; setStatus("loading"); setPage(1); setAttempt(n => n + 1); }}
    renderItem={({ item }) => <PosterCard title={item.title} image={item.image} width={cards.cardWidth}
      layout={cards.layout} recyclingKey={item.href} subtitle={item.kind}
      onPressIn={() => warmAnimeDetail(item.href)}
      onPress={() => router.push(`/anime/${encodeURIComponent(item.href)}`)} />}
    ListFooterComponent={<View style={s.footer}>
      {status === "loading" ? <ActivityIndicator color={C.accent} /> :
        status === "error" ? <Pressable style={s.pill} onPress={() => setAttempt(n => n + 1)}>
          <Text style={s.label}>تعذّر تحميل ستارديما · إعادة المحاولة</Text></Pressable> :
        !visibleCards.length && status === "end" ? <Text style={s.label}>لا توجد عناوين مدبلجة مطابقة</Text> : null}
    </View>} />;
}

const s = StyleSheet.create({
  hero: { flexDirection: "row-reverse", alignItems: "center", padding: 14, gap: 14, backgroundColor: C.surface,
    borderRadius: R.lg, borderWidth: 1, borderColor: C.line, overflow: "hidden", marginBottom: 18 },
  heroCopy: { flex: 1, alignItems: "flex-end" },
  cover: { width: 102, height: 153, borderRadius: R.md },
  mic: { position: "absolute", left: 6, top: 6 },
  eyebrow: { flexDirection: "row-reverse", alignItems: "center", gap: 6 },
  pick: { ...TAr.caption, color: C.accent },
  heroTitle: { ...TAr.h2, color: C.bone, textAlign: "right", marginVertical: 3 },
  meta: { ...TAr.caption, color: C.textSecondary, textAlign: "right" },
  cta: { flexDirection: "row-reverse", alignItems: "center", gap: 6, marginTop: 11, backgroundColor: C.accent,
    borderRadius: 20, paddingHorizontal: 13, paddingVertical: 5 },
  ctaText: { ...TAr.bodySmall, color: C.textOnAccent },
  heading: { flexDirection: "row-reverse", gap: 9, alignItems: "center", marginBottom: 10 },
  tick: { height: 19, width: 4, borderRadius: 2, backgroundColor: C.accent },
  headingTitle: { ...TAr.h3, color: C.bone, flexShrink: 1 },
  search: { borderWidth: 1, borderColor: C.line, flexDirection: "row-reverse", alignItems: "center", gap: 10, backgroundColor: C.surface,
    paddingHorizontal: 14, marginHorizontal: S.paddingContent, borderRadius: R.lg },
  input: { ...TAr.body, color: C.text, flex: 1, textAlign: "right", minHeight: 48 },
  rail: { paddingHorizontal: S.paddingContent, paddingVertical: 14, gap: 8 },
  pill: { flexDirection: "row-reverse", alignItems: "center", gap: 6, paddingHorizontal: 16, paddingVertical: 10,
    backgroundColor: C.surface, borderRadius: 24 },
  label: { ...TAr.bodySmall, color: C.text },
  footer: { alignItems: "center", paddingVertical: 20, gap: 12 },
});
