import { useVisibleItems, animeTarget } from "../lib/contentFilter";
// Upcoming anime, loaded a page at a time so the full not-yet-released catalogue
// remains scrollable. Cards open the metadata detail page before release.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, Text, Pressable, FlatList, StyleSheet } from "react-native";
import { LogoRefreshControl } from "../components/LogoRefreshControl";
import { LogoLoader } from "../components/LogoLoader";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { fetchUpcomingAnimePage, sortUpcomingAnime, formatStartDate, upcomingSeason, type CatalogAnime, type UpcomingMode } from "../lib/seasons";
import { CatalogCard, type CatalogCardData } from "../components/CatalogCard";
import { C, S, R } from "../lib/theme";
import { t } from "../lib/i18n";
import { Aurora, ScreenHeader, OfflineNotice } from "../components/ScreenChrome";
import { useOnlineStatus } from "../lib/net";
import { CardLayoutControl } from "../components/CardLayoutControl";
import { useCardLayout } from "../lib/cardLayout";

type SortMode = UpcomingMode;

const PAD = S.paddingContent;
const GAP = S.gapRelaxed;

const DAY = 24 * 60 * 60;

function badgeFor(item: CatalogAnime): string {
  if (!item.startAt) return t.upcomingSoon;
  // Only an exact day earns a countdown; "2027" / "أكتوبر 2027" stay honest.
  if (item.startPrecision === "year" || item.startPrecision === "month") {
    return formatStartDate(item.startAt, item.startPrecision) ?? t.upcomingSoon;
  }
  const secs = item.startAt - Date.now() / 1000;
  if (item.startPrecision === "time" && secs > 0 && secs < DAY) return t.upcomingToday;
  const days = Math.ceil(secs / DAY);
  if (days <= 0) return t.upcomingSoon;
  // Far-off exact dates read better as the date itself than "in 74 days".
  if (days > 30) return formatStartDate(item.startAt, "day") ?? t.upcomingInDays(days);
  return t.upcomingInDays(days);
}

// Thin pages happen (the "soonest" view drops year-only titles), and a page
// that adds nothing never retriggers onEndReached — pull until there's enough
// to fill the screen or the catalogue ends.
const MIN_BATCH = 18;
async function fetchBatch(mode: SortMode, fromPage: number, force: boolean) {
  let page = fromPage;
  const items: CatalogAnime[] = [];
  let hasNext = true;
  for (let i = 0; i < 4 && hasNext; i++, page++) {
    const r = await fetchUpcomingAnimePage(page, force, mode);
    items.push(...r.items);
    hasNext = r.hasNext;
    if (items.length >= MIN_BATCH) { page++; break; }
  }
  return { items, hasNext, lastPage: page - 1 };
}

function toCard(item: CatalogAnime): CatalogCardData {
  return { id: item.id, title: item.title, image: item.image, score: item.score, badge: badgeFor(item) };
}

// Map a card back to its source item by id so the tap can open the AniList
// detail page with the poster passed through for an instant first paint.
function makeOpener(items: CatalogAnime[]) {
  const byId = new Map(items.map((i) => [i.id, i]));
  return (c: CatalogCardData) => {
    const it = byId.get(c.id);
    router.push({
      pathname: `/title/${c.id}`,
      params: {
        title: encodeURIComponent(it?.title || c.title),
        img: it?.image ? encodeURIComponent(it.image) : "",
        kitsu: it?.kitsuId ? String(it.kitsuId) : "",
      },
    });
  };
}

export default function UpcomingScreen() {
  const cards = useCardLayout("upcoming", GAP);
  const insets = useSafeAreaInsets();
  const { online } = useOnlineStatus();
  const [items, setItems] = useState<CatalogAnime[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // Pagination + dedupe juggling lives in refs, NOT in the loadMore closure:
  // state updates commit a frame later, so a fast second onEndReached used to
  // re-enter with a stale page and refetch/append the same items. `gen` marks a
  // refresh so an in-flight append from the previous generation can't clobber
  // the fresh page-1 list.
  const itemsRef = useRef<CatalogAnime[] | null>(null);
  const pageRef = useRef(1);
  const hasMoreRef = useRef(true);
  const loadingMoreRef = useRef(false);
  const genRef = useRef(0);
  // Default to next season's lineup: concrete dates, the full slate.
  const [sort, setSort] = useState<SortMode>("season");
  const sortRef = useRef<SortMode>("season");
  const nextSeason = useMemo(() => upcomingSeason(), []);

  const load = useCallback(async (force = false) => {
    const gen = ++genRef.current;
    const mode = sortRef.current;
    try {
      const result = await fetchBatch(mode, 1, force);
      if (genRef.current !== gen) return;
      itemsRef.current = result.items;
      pageRef.current = result.lastPage;
      hasMoreRef.current = result.hasNext && result.items.length > 0;
      setItems(result.items);
    } catch {
      // A failed refresh keeps the already-loaded list instead of wiping it.
      if (genRef.current === gen && itemsRef.current === null) setItems([]);
    } finally {
      if (genRef.current === gen) setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const changeSort = useCallback((mode: SortMode) => {
    if (mode === sortRef.current) return;
    sortRef.current = mode;
    setSort(mode);
    itemsRef.current = null;
    hasMoreRef.current = true;
    setItems(null);
    void load();
  }, [load]);

  const onRefresh = useCallback(() => { setRefreshing(true); void load(true); }, [load]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || !hasMoreRef.current || itemsRef.current === null) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const gen = genRef.current;
    const nextPage = pageRef.current + 1;
    try {
      const result = await fetchBatch(sortRef.current, nextPage, false);
      if (genRef.current !== gen) return;
      const current = itemsRef.current || [];
      const seen = new Set(current.map((item) => item.id));
      const fresh = result.items.filter((item) => !seen.has(item.id));
      if (fresh.length > 0) {
        itemsRef.current = [...current, ...fresh];
        setItems(itemsRef.current);
      }
      pageRef.current = result.lastPage;
      hasMoreRef.current = result.hasNext;
    } catch {
      // Failed page — keep hasMore so the next scroll retries instead of
      // silently ending the list (refresh always works too).
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, []);

  // AniList already returns each view in order; "soonest" still gets the
  // precision-aware pass so "يناير 2027" lands after 10 January, not before.
  const sorted = useMemo(() => (items ? (sort === "soon" ? sortUpcomingAnime(items, "soon") : items) : []), [items, sort]);
  const visibleCards = useVisibleItems(sorted, animeTarget);

  const openItem = useCallback(
    (c: CatalogCardData) => makeOpener(items ?? [])(c),
    [items],
  );

  const FilterBar = (
    <View style={s.filterRow}>
      {([
        { key: "season" as SortMode, label: nextSeason.label, icon: "calendar" as const },
        { key: "popular" as SortMode, label: t.upcomingFilterPopular, icon: "flame" as const },
        { key: "soon" as SortMode, label: t.upcomingFilterSoon, icon: "time" as const },
      ]).map((f) => {
        const active = sort === f.key;
        return (
          <Pressable key={f.key} onPress={() => changeSort(f.key)} style={[s.filterChip, active && s.filterChipActive]}>
            {active && (
              <LinearGradient colors={[C.accent, C.violet]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />
            )}
            <Ionicons name={f.icon} size={13} color={active ? C.textOnAccent : C.textSecondary} />
            <Text style={[s.filterText, active && s.filterTextActive]}>{f.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );

  return (
    <View style={[s.root, { paddingTop: insets.top }]}>
      <Aurora />
      <ScreenHeader title={t.upcomingTitle} right={<CardLayoutControl layout={cards.layout} onChange={cards.setLayout} />} />

      {items === null ? (
        <View style={s.center}><LogoLoader size="large" color={C.accent} /></View>
      ) : (
        <FlatList
          key={`${cards.layout}-${cards.columns}`}
          data={visibleCards}
          numColumns={cards.columns}
          keyExtractor={(item) => String(item.id)}
          showsVerticalScrollIndicator={false}
          // Appending a page re-sorts the whole list (Kitsu's feed order isn't
          // the client sort order), which used to shift cards in above the
          // viewport and make the grid "jump back". Keep the visible content
          // anchored while items are inserted.
          maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
          initialNumToRender={12}
          maxToRenderPerBatch={9}
          windowSize={7}
          updateCellsBatchingPeriod={50}
          onEndReached={loadMore}
          onEndReachedThreshold={0.6}
          contentContainerStyle={{ paddingHorizontal: PAD, paddingBottom: insets.bottom + 24, rowGap: GAP }}
          columnWrapperStyle={cards.columnWrapperStyle}
          ListHeaderComponent={
            <View>
              <Text style={s.intro}>{t.upcomingSub}</Text>
              {FilterBar}
            </View>
          }
          refreshControl={
            <LogoRefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={C.accent} colors={[C.accent]} progressBackgroundColor={C.void} />
          }
          ListEmptyComponent={<OfflineNotice offline={online === false} onRetry={onRefresh} />}
          ListFooterComponent={loadingMore ? <LogoLoader color={C.accent} style={{ marginVertical: 20 }} /> : null}
          renderItem={({ item }) => <CatalogCard item={toCard(item)} width={cards.cardWidth} layout={cards.layout} onPress={openItem} />}
        />
      )}
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 40 },
  intro: {
    color: C.textSecondary, fontSize: 14, lineHeight: 25, textAlign: "right",
    fontFamily: "Cairo_500Medium", marginBottom: 12, marginTop: 2,
  },
  filterRow: { flexDirection: "row-reverse", gap: 8, marginBottom: 24 }, // first option on the right (RTL)
  filterChip: {
    flexDirection: "row", alignItems: "center", gap: 6,
    flex: 1, minHeight: 48, justifyContent: "center", paddingHorizontal: 12, paddingVertical: 10, borderRadius: R.md,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.borderSoft,
    overflow: "hidden",
  },
  filterChipActive: { borderColor: "transparent" },
  filterText: { flexShrink: 1, textAlign: "center", lineHeight: 22, color: C.textSecondary, fontSize: 12.5, fontFamily: "Cairo_600SemiBold" },
  filterTextActive: { color: C.textOnAccent, fontFamily: "Cairo_700Bold" },
  empty: { alignItems: "center", justifyContent: "center", paddingTop: 80, gap: 10 },
  emptyIcon: {
    width: 80, height: 80, borderRadius: 40, backgroundColor: C.glass,
    borderWidth: 1, borderColor: C.glassBorder, alignItems: "center", justifyContent: "center", marginBottom: 4,
  },
  emptyTitle: { color: C.text, fontSize: 16, fontFamily: "Cairo_700Bold", textAlign: "center" },
  emptySub: { color: C.textSecondary, fontSize: 13, lineHeight: 20, textAlign: "center", maxWidth: 260, fontFamily: "Cairo_500Medium" },
});
