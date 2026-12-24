import { useDubShelf } from "../../lib/dubShelf";
import { useVisibleItems, animeTarget } from "../../lib/contentFilter";
import { useState, useCallback, useRef, useEffect, memo, startTransition } from "react";
import { GlassIconButton } from "../../components/ScreenChrome";
import { Glass } from "../../components/Glass";
import { noteScrollActivity } from "../../lib/scrollIdle";
import {
  View,
  Text,
  TextInput,
  Pressable,
  FlatList,
  StyleSheet,
  Animated,
  Easing,
  useWindowDimensions,
} from "react-native";
import { LogoRefreshControl } from "../../components/LogoRefreshControl";
import { LogoLoader, LoaderOverlay } from "../../components/LogoLoader";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { searchAnime, fetchAllAnime, fetchGenre, warmAnimeDetail } from "../../lib/api";
import type { SearchResult } from "../../lib/api";
import { MalCardBadge } from "../../components/MalRating";
import { CompletionBadge } from "../../components/CompletionBadge";
import { RtlRow } from "../../components/RtlRow";
import { PosterCard, PosterPill, INLINE_POSTER_BADGE } from "../../components/PosterCard";
import { CardLayoutControl } from "../../components/CardLayoutControl";
import { useCardLayout, type CardLayout } from "../../lib/cardLayout";
import { StateView } from "../../components/StateView";
import { Rise } from "../../components/Rise";
import { useSidebarActions } from "../../components/Sidebar";
import { C, S, R, TAr, ABSOLUTE_FILL } from "../../lib/theme";
import { t } from "../../lib/i18n";
import { useReducedMotion } from "../../lib/motion";

const PAD = S.paddingContent;
const GAP = 10;

const GENRE_LABELS: Record<string, string> = {
  All: "الكل",
  Action: "أكشن",
  Adventure: "مغامرة",
  Comedy: "كوميدي",
  Drama: "دراما",
  Fantasy: "خيال",
  Horror: "رعب",
  Mystery: "غموض",
  Romance: "رومانسي",
  "Sci-Fi": "خيال علمي",
  "Slice of Life": "حياة يومية",
  Sports: "رياضي",
  Supernatural: "خارق",
  Thriller: "إثارة",
  Mecha: "ميكا",
  Shounen: "شونين",
  Seinen: "سينين",
};
const GENRES = Object.keys(GENRE_LABELS);
const SOURCE_NAMES = { witanime: "WitAnime", anime4up: "Anime4up", anime3rb: "Anime3rb" };

/* ── Skeleton card (pulsing placeholder while the grid loads) ── */
function SkeletonGrid({ width, layout }: { width: number; layout: CardLayout }) {
  const pulse = useRef(new Animated.Value(0.35)).current;
  const reduced = useReducedMotion();
  useEffect(() => {
    // Reduced motion: hold a calm static opacity instead of pulsing.
    if (reduced) { pulse.setValue(0.5); return; }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.8, duration: 700, useNativeDriver: true, isInteraction: false }),
        Animated.timing(pulse, { toValue: 0.35, duration: 700, useNativeDriver: true, isInteraction: false }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse, reduced]);
  return (
    <View style={ss.skeletonWrap}>
      {Array.from({ length: 12 }).map((_, i) => (
        <View key={i} style={{ width }}>
          <Animated.View style={[ss.skeletonCard, { width, height: layout === "list" ? 150 : width * 1.5, opacity: pulse }]} />
        </View>
      ))}
      <LoaderOverlay top={90} />
    </View>
  );
}

/* Indeterminate sweep for the console's bottom edge while a search runs —
 * the old static gradient read as a frozen line, not activity. */
function ProgressSweep() {
  const { width } = useWindowDimensions();
  const reduced = useReducedMotion();
  const x = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduced) { x.setValue(0.5); return; }
    const loop = Animated.loop(
      Animated.timing(x, { toValue: 1, duration: 1100, easing: Easing.inOut(Easing.cubic), useNativeDriver: true, isInteraction: false }),
    );
    x.setValue(0);
    loop.start();
    return () => loop.stop();
  }, [x, reduced]);
  const bar = width * 0.4;
  return (
    <Animated.View style={{ width: bar, height: 2, transform: [{ translateX: x.interpolate({ inputRange: [0, 1], outputRange: [-bar, width] }) }] }}>
      <LinearGradient colors={["transparent", C.accent, "transparent"]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={ABSOLUTE_FILL} />
    </Animated.View>
  );
}

/* Memoized result card — built on the unified <PosterCard>. Without this,
 * every visible poster re-rendered on each keystroke (the search-progress strip
 * toggles parent state) and on every pagination append. */
const ResultCard = memo(function ResultCard({ item, width, layout }: { item: SearchResult; width: number; layout: CardLayout }) {
  // Short fade-rise so streamed-in results ease in instead of popping.
  return (
    <Rise distance={8} duration={220}>
    <PosterCard
      image={item.image}
      title={item.title}
      onPress={() => router.push(`/anime/${encodeURIComponent(item.href)}`)}
      onPressIn={() => warmAnimeDetail(item.href)}
      width={width}
      layout={layout}
      subtitle={layout === "list" ? item.type : undefined}
      aspectRatio={2 / 3}
      recyclingKey={item.href}
      titleLines={2}
      topRight={<MalCardBadge title={item.title} style={INLINE_POSTER_BADGE} />}
      topLeft={item.source ? <PosterPill><Text style={ss.typeBadgeText}>{SOURCE_NAMES[item.source]}</Text></PosterPill> : undefined}
      bottomLeft={
        layout !== "list" && item.type ? (
          <PosterPill>
            <Text style={ss.typeBadgeText}>{item.type}</Text>
          </PosterPill>
        ) : null
      }
      bottomRight={<CompletionBadge hrefs={[item.href]} titles={[item.title]} style={INLINE_POSTER_BADGE} />}
    />
    </Rise>
  );
});

export default function SearchScreen() {
  const cards = useCardLayout("search", GAP);
  const insets = useSafeAreaInsets();
  const { openSidebar } = useSidebarActions();
  const { genre: genreParam, q: qParam } = useLocalSearchParams<{ genre?: string; q?: string }>();
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<SearchResult[]>([]);
  const visibleCards = useVisibleItems(items ?? [], animeTarget);
  const [loading, setLoading] = useState(true);
  const [searching, setSearching] = useState(false);
  // The previous grid stays up while a new query runs — dimmed, so it doesn't
  // read as this query's results until the first real ones land.
  const [stale, setStale] = useState(false);
  const [incompleteSearch, setIncompleteSearch] = useState(false);
  const [activeGenre, setActiveGenre] = useState("All");
  const [genrePage, setGenrePage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<TextInput>(null);
  const lastGenreParam = useRef<string | undefined>(undefined);
  const lastQParam = useRef<string | undefined>(undefined);
  const modeRef = useRef<"browse" | "search" | "genre">("browse");
  // Monotonically increasing request id — a slow stale response must never
  // overwrite the results of a newer query the user already typed.
  const reqSeq = useRef(0);

  // Smart (AI) search lives on its own screen (app/smart-search.tsx), never
  // mixed into the normal title search results.
  const openSmartSearch = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const q = query.trim();
    router.push(q.length >= 2 ? { pathname: "/smart-search", params: { q } } : "/smart-search");
  }, [query]);

  const loadBrowse = useCallback(async (page = 1) => {
    const seq = ++reqSeq.current;
    if (page === 1 && items.length === 0) setLoading(true);
    else if (page === 1) setSearching(true);
    else setLoadingMore(true);
    try {
      const res = await fetchAllAnime(page);
      if (seq !== reqSeq.current) return; // superseded by a newer request
      if (res.success && res.data.items.length > 0) {
        const newItems: SearchResult[] = res.data.items.map((it) => ({
          title: it.title, href: it.href, image: it.image, type: it.type || undefined,
        }));
        if (page === 1) setItems(newItems);
        else {
          setItems((prev) => {
            const seen = new Set(prev.map((p) => p.href));
            return [...prev, ...newItems.filter((n) => !seen.has(n.href))];
          });
        }
        setHasMore(res.data.hasNext);
        setGenrePage(page);
        // Warm the next page in the background so infinite scroll is instant.
        void fetchAllAnime(page + 1).catch(() => {});
        return;
      }
      // Fallback if all-anime returns nothing
      if (page === 1) {
        const fallback = await fetchGenre("Action", 1);
        if (seq !== reqSeq.current) return;
        if (fallback.success && fallback.data.items.length > 0) {
          setItems(fallback.data.items.map((it: any) => ({
            title: it.title, href: it.href, image: it.image, type: it.type || undefined,
          })));
          setHasMore(fallback.data.hasNext);
          setGenrePage(1);
        }
      }
    } catch {} finally {
      if (seq === reqSeq.current) {
        setLoading(false);
        setSearching(false);
        setLoadingMore(false);
      }
    }
  }, [items.length]);

  const loadGenre = useCallback(async (name: string, page = 1) => {
    const seq = ++reqSeq.current;
    if (page === 1) setSearching(true);
    else setLoadingMore(true);
    try {
      const res = await fetchGenre(name, page);
      if (seq !== reqSeq.current) return;
      if (res.success) {
        const newItems = res.data.items.map((it: any) => ({
          title: it.title, href: it.href, image: it.image, type: it.type || undefined,
        }));
        if (page === 1) setItems(newItems);
        else setItems((prev) => [...prev, ...newItems]);
        setHasMore(res.data.hasNext);
        setGenrePage(page);
        // Prefetch the next genre page too.
        void fetchGenre(name, page + 1).catch(() => {});
      }
    } catch {} finally {
      if (seq === reqSeq.current) {
        setLoading(false);
        setSearching(false);
        setLoadingMore(false);
      }
    }
  }, []);

  // The tabs are pre-mounted (lazy:false) so switching never flashes. Loading
  // the browse grid on MOUNT, however, queued a full all-anime scrape at app
  // launch — competing with the home feed for the same WebView slots. Defer the
  // first load until the tab is actually focused; later focuses keep the grid.
  const browseLoadedRef = useRef(false);
  useFocusEffect(useCallback(() => {
    if (browseLoadedRef.current) return;
    browseLoadedRef.current = true;
    // Arriving via ?q= / ?genre= already started that load; a browse load here
    // would take a newer request id and silently discard it.
    if (modeRef.current !== "browse") return;
    loadBrowse();
  }, [loadBrowse]));

  const doSearch = useCallback(async (q: string) => {
    if (!q.trim()) {
      modeRef.current = "browse";
      loadBrowse();
      return;
    }
    modeRef.current = "search";
    const seq = ++reqSeq.current;
    // Keep the current grid visible while searching — a slim progress bar
    // signals activity instead of blanking the whole screen.
    setSearching(true);
    setStale(true);
    setIncompleteSearch(false);
    setHasMore(false);
    // Progressive: the first source paints at once; later ones (anime3rb
    // streams card-by-card) are coalesced to one repaint per 250ms so the grid
    // doesn't re-sort and jump a dozen times a second. The seq guard drops any
    // partial from a query the user has already moved past.
    let latest: SearchResult[] = [];
    let lastPaint = 0;
    let paintTimer: ReturnType<typeof setTimeout> | null = null;
    const paint = () => {
      paintTimer = null;
      if (seq !== reqSeq.current) return;
      lastPaint = Date.now();
      // Transition: re-sorting the grid yields to keystrokes instead of
      // freezing them while results stream in.
      startTransition(() => {
        setItems(latest);
        setLoading(false);
        setStale(false);
      });
    };
    try {
      const res = await searchAnime(q.trim(), (partial) => {
        if (seq !== reqSeq.current) return;
        latest = partial;
        if (paintTimer) return;
        const wait = 250 - (Date.now() - lastPaint);
        if (wait <= 0) paint();
        else paintTimer = setTimeout(paint, wait);
      });
      if (paintTimer) { clearTimeout(paintTimer); paintTimer = null; }
      if (seq !== reqSeq.current) return;
      startTransition(() => {
        if (res.success) {
          setItems(res.data.results);
          setIncompleteSearch(!!res.data.incompleteSources?.length);
        }
        else setItems([]);
      });
    } catch { if (seq === reqSeq.current) startTransition(() => setItems([])); }
    finally {
      if (paintTimer) clearTimeout(paintTimer);
      // Same lane as the result paints so the stale dimming can't lift before
      // the new grid commits.
      if (seq === reqSeq.current) startTransition(() => { setLoading(false); setSearching(false); setStale(false); });
    }
  }, [loadBrowse]);

  const onChangeText = useCallback((text: string) => {
    ++reqSeq.current;
    setQuery(text);
    if (text.trim() === "") setActiveGenre("All");
    if (debounceRef.current) clearTimeout(debounceRef.current);
    // Each keystroke costs a full WebView scrape, so wait until the user
    // pauses and has typed something meaningful (≥2 chars).
    if (text.trim() !== "" && text.trim().length < 2) { setSearching(false); return; }
    debounceRef.current = setTimeout(() => doSearch(text), 450);
  }, [doSearch]);

  const handleClear = () => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setQuery("");
    setActiveGenre("All");
    modeRef.current = "browse";
    loadBrowse();
    inputRef.current?.focus();
  };

  const handleGenre = useCallback((genre: string) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setActiveGenre(genre);
    setQuery("");
    if (genre === "All") {
      modeRef.current = "browse";
      loadBrowse();
      return;
    }
    modeRef.current = "genre";
    loadGenre(genre, 1);
  }, [loadBrowse, loadGenre]);

  const renderResult = useCallback(
    ({ item }: { item: SearchResult }) => (
      <ResultCard item={item} width={cards.cardWidth} layout={cards.layout} />
    ),
    [cards.cardWidth, cards.layout],
  );
  // Stable key: href alone. The old `href + index` remounted every cell on any
  // list refresh (all keys changed) — the whole grid flickered and re-decoded
  // images.
  const keyExtractor = useCallback((item: SearchResult) => item.href, []);

  const loadMoreGenre = useCallback(() => {
    if (loadingMore || !hasMore) return;
    if (modeRef.current === "genre") {
      loadGenre(activeGenre, genrePage + 1);
    } else if (modeRef.current === "browse") {
      loadBrowse(genrePage + 1);
    }
  }, [activeGenre, genrePage, loadingMore, hasMore, loadGenre, loadBrowse]);

  useEffect(() => {
    if (genreParam && genreParam !== lastGenreParam.current) {
      lastGenreParam.current = genreParam;
      const decoded = decodeURIComponent(genreParam);
      if (GENRES.includes(decoded)) {
        handleGenre(decoded);
      }
    }
  }, [genreParam, handleGenre]);

  // ?q=<title> from any "search our sources" link pre-fills the box and runs the
  // search. The param is consumed (cleared) so the same title linked again
  // later searches again instead of being ignored as "already handled".
  useEffect(() => {
    // Reset once consumed, so the same title linked again searches again.
    if (!qParam) { lastQParam.current = undefined; return; }
    // doSearch's identity changes as results land; don't re-run for that.
    if (qParam === lastQParam.current) return;
    lastQParam.current = qParam;
    let decoded = qParam;
    try { decoded = decodeURIComponent(qParam); } catch {} // titles like "100%"
    router.setParams({ q: undefined });
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setQuery(decoded);
    setActiveGenre("All");
    modeRef.current = "search";
    doSearch(decoded);
  }, [qParam, doSearch]);

  useEffect(() => {
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, []);

  // Pull-to-refresh — re-run whichever mode is active (search / genre / browse).
  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      if (modeRef.current === "search" && query.trim()) await doSearch(query);
      else if (modeRef.current === "genre" && activeGenre !== "All") await loadGenre(activeGenre, 1);
      else await loadBrowse(1);
    } finally {
      setRefreshing(false);
    }
  }, [query, activeGenre, doSearch, loadGenre, loadBrowse]);

  const showingSearch = modeRef.current === "search" && query.trim().length > 0;
  const trimmedQuery = query.trim();
  const dubTerm = activeGenre === "All" ? trimmedQuery : null;
  const dub = useDubShelf(dubTerm, refreshing);
  const dubbed = useVisibleItems(dub.items, animeTarget);
  const grid = dubbed.length && stale && searching ? [] : visibleCards;
  const count = grid.length + dubbed.length;
  return (
    <View style={[ss.root, { paddingTop: insets.top }]}>
      {/* ── Search console — one cohesive surface lifted over the grid ── */}
      <View style={ss.header}>
        <Rise style={ss.headerTop}>
          <View style={ss.headerActions}>
          <GlassIconButton icon="menu" size={20} label={t.menu} onPress={openSidebar} />
          <CardLayoutControl layout={cards.layout} onChange={cards.setLayout} />
          </View>
          <View style={ss.headerTitleRow}>
            <Text style={ss.heading}>{t.discover}</Text>
            {!loading && count > 0 && (
              <View style={ss.countPill}>
                <Text style={ss.countPillText}>{count}</Text>
              </View>
            )}
          </View>
        </Rise>
        <Text style={ss.intro}>{t.searchSub}</Text>

        {/* Glass search field — the hero control */}
        <Glass radius={R.pill} style={[ss.searchBar, searching && ss.searchBarActive]}>
          <View style={[ss.searchIcon, searching && ss.searchIconActive]}>
            {searching ? (
              <LogoLoader size="small" color={C.accent} />
            ) : (
              <Ionicons name="search" size={18} color={C.accent} />
            )}
          </View>
          <TextInput
            ref={inputRef}
            style={ss.input}
            placeholder={t.searchPlaceholder}
            placeholderTextColor={C.textMuted}
            value={query}
            onChangeText={onChangeText}
            onSubmitEditing={() => { if (debounceRef.current) clearTimeout(debounceRef.current); doSearch(query); }}
            returnKeyType="search"
            autoCapitalize="none"
            autoCorrect={false}
            textAlign="right"
            accessibilityLabel={t.searchPlaceholder}
            selectionColor={C.accent}
          />
          <Pressable
            onPress={openSmartSearch}
            hitSlop={6}
            style={ss.aiBtn}
            accessibilityRole="button"
            accessibilityLabel={t.aiSearchTitle}
          >
            <Ionicons name="sparkles" size={14} color={C.accent} />
            <Text style={ss.aiBtnText}>{t.smartSearchShort}</Text>
          </Pressable>
          {query.length > 0 && (
            <Pressable onPress={handleClear} hitSlop={8} style={ss.clearBtn}>
              <Ionicons name="close-circle" size={18} color={C.textMuted} />
            </Pressable>
          )}
        </Glass>

        {/* Genre filter strip — part of the console, prevents vertical scroll capture */}
        <View style={ss.chipContainer}>
          <RtlRow
            nestedScrollEnabled
            contentContainerStyle={ss.chipScroll}
            keyboardShouldPersistTaps="handled"
          >
            {GENRES.map((g) => (
              <Pressable key={g} accessibilityRole="button" accessibilityState={{ selected: activeGenre === g }} onPress={() => handleGenre(g)}>
                <View style={[ss.chip, activeGenre === g && ss.chipActive]}>
                  <Text style={[ss.chipText, activeGenre === g && ss.chipTextActive]}>{GENRE_LABELS[g] || g}</Text>
                </View>
              </Pressable>
            ))}
          </RtlRow>
        </View>

        {/* Console bottom edge — full-width hairline that doubles as the live
            search-progress strip while a search/genre refresh is in flight */}
        <View style={ss.glowLineWrap}>
          <View style={ss.glowLine} />
          {searching && (
            <View style={ss.progressStrip}>
              <ProgressSweep />
            </View>
          )}
        </View>
      </View>

      {/* Content */}
      {showingSearch && incompleteSearch && !searching && (
        <Pressable accessibilityRole="button" onPress={() => doSearch(query)} style={{ paddingHorizontal: PAD, paddingVertical: 10 }}>
          <Text style={ss.resultsLabel}>{t.searchSourcesIncomplete} {t.retry}</Text>
        </Pressable>
      )}
      {!dubbed.length && (loading || (dub.pending && !visibleCards.length)) ? (
        <SkeletonGrid width={cards.cardWidth} layout={cards.layout} />
      ) : count > 0 ? (
        <FlatList onScroll={noteScrollActivity} scrollEventThrottle={32}
          style={!dubbed.length && stale && searching ? { opacity: 0.45 } : undefined}
          key={`${cards.layout}-${cards.columns}`}
          data={grid}
          numColumns={cards.columns}
          keyExtractor={keyExtractor}
          showsVerticalScrollIndicator={false}
          removeClippedSubviews
          keyboardShouldPersistTaps="handled"
          initialNumToRender={12}
          maxToRenderPerBatch={9}
          windowSize={7}
          updateCellsBatchingPeriod={50}
          contentContainerStyle={{ padding: PAD, paddingBottom: insets.bottom + 100, rowGap: GAP + 8 }}
          columnWrapperStyle={cards.columnWrapperStyle}
          onEndReached={loadMoreGenre}
          onEndReachedThreshold={0.5}
          refreshControl={
            <LogoRefreshControl
              refreshing={refreshing}
              onRefresh={onRefresh}
              tintColor={C.accent}
              colors={[C.accent]}
              progressBackgroundColor={C.void}
            />
          }
          ListHeaderComponent={<>
            {!!dubbed.length && <View style={{ marginBottom: 14 }}>
              <View style={ss.dubHeading}>
                <Text style={ss.dubTitle}>أنمي وكرتون مدبلج</Text>
                <Pressable hitSlop={10} onPress={() => router.push({ pathname: "/dubbed", params: { q: trimmedQuery } })}>
                  <Text style={ss.dubAll}>{t.seeAllShort}  ‹</Text>
                </Pressable>
              </View>
              <FlatList horizontal inverted showsHorizontalScrollIndicator={false} data={dubbed}
                initialNumToRender={4} keyExtractor={d => d.href}
                contentContainerStyle={{ gap: 12 }}
                renderItem={({item}) => <PosterCard image={item.image} title={item.title}
                  width={116} recyclingKey={item.href} onPressIn={() => warmAnimeDetail(item.href)}
                  onPress={() => router.push(`/anime/${encodeURIComponent(item.href)}`)} />} />
            </View>}
            {showingSearch && grid.length > 0 && !stale && <Text style={ss.resultsLabel}>{t.searchResultsFor(trimmedQuery)}</Text>}
            {!showingSearch && !!dubbed.length && !!grid.length && <Text style={[ss.dubTitle, { alignSelf: "flex-end", marginBottom: 12 }]}>كل الأنميات</Text>}
          </>}
          ListFooterComponent={loadingMore ? <LogoLoader color={C.accent} style={{ paddingVertical: 20 }} /> : null}
          renderItem={renderResult}
        />
      ) : (
        <View style={{ flex: 1 }}>
          {(
            <StateView
              icon="search-outline"
              variant="empty"
              title={t.noResults}
              message={t.searchSub}
              primary={showingSearch && trimmedQuery.length >= 2
                ? { label: t.aiSearchTry, onPress: openSmartSearch, icon: "sparkles-outline" }
                : showingSearch ? { label: t.browseAll, onPress: handleClear, icon: "grid-outline" } : undefined}
            />
          )}
        </View>
      )}
    </View>
  );
}

const ss = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 16, paddingBottom: 80 },

  // Search console — a cohesive surface on the opaque canvas, softly lifted over
  // the scrolling grid (opaque bg so scrolled content never bleeds through).
  header: {
    backgroundColor: C.void, zIndex: 10,
  },
  headerTop: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between",
    paddingHorizontal: PAD, paddingTop: 16, paddingBottom: 12,
  },
  headerTitleRow: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 8, marginLeft: 12 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  menuBtn: {
    width: 48, height: 48, borderRadius: R.circle, overflow: "hidden", backgroundColor: "rgba(255,255,255,0.07)",
    alignItems: "center", justifyContent: "center",
    borderWidth: 1, borderColor: "rgba(255,255,255,0.10)",
  },
  heading: {
    ...TAr.display, fontSize: 30, lineHeight: 44, flexShrink: 1, textAlign: "right", color: C.bone,
  },
  intro: { ...TAr.body, color: C.textMuted, textAlign: "right", paddingHorizontal: PAD, marginBottom: 20 },
  countPill: {
    backgroundColor: C.accentSoft,
    borderRadius: R.pill, paddingHorizontal: 10, paddingVertical: 3,
  },
  countPillText: { color: C.ember, fontSize: 11, fontWeight: "700", fontFamily: "Outfit_700Bold" },

  // Search bar — the hero control: taller, big soft radius, accent ring on active.
  // row-reverse: search icon on the right (reading edge), clear button on the left.
  searchBar: {
    flexDirection: "row-reverse", alignItems: "center", gap: 6,
    marginHorizontal: PAD, marginBottom: 14,
    height: 56, paddingHorizontal: 8,
  },
  searchBarActive: { borderColor: C.borderAccent, borderTopColor: "rgba(139,147,255,0.6)" },
  searchIcon: {
    width: 40, height: 40, borderRadius: 20,
    alignItems: "center", justifyContent: "center", backgroundColor: C.accentSoft,
  },
  searchIconActive: { backgroundColor: C.accentGlow },
  clearBtn: { width: 40, height: 48, alignItems: "center", justifyContent: "center" },
  aiBtn: {
    direction: "ltr", flexDirection: "row", alignItems: "center", justifyContent: "center",
    height: 34, paddingHorizontal: 10, borderRadius: 17, backgroundColor: C.accentSoft,
  },
  aiBtnText: { color: C.accent, fontSize: 12, fontFamily: "Cairo_700Bold", marginLeft: 4, includeFontPadding: false },
  input: {
    flex: 1, color: C.text, fontSize: 15, height: 56, paddingHorizontal: 6,
    fontFamily: "Cairo_500Medium",
  },

  // Chips
  chipContainer: { height: 60, overflow: "visible" },
  chipScroll: { paddingHorizontal: PAD, gap: 8, paddingBottom: 14, alignItems: "center" as const },
  chip: {
    height: 42, justifyContent: "center",
    paddingHorizontal: 18, borderRadius: R.pill,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.borderSoft,
  },
  chipActive: { backgroundColor: C.accent, borderColor: C.accent },
  chipText: { color: C.textSecondary, fontSize: 13, lineHeight: 20, fontWeight: "600", fontFamily: "Cairo_600SemiBold", includeFontPadding: false, textAlignVertical: "center" },
  chipTextActive: { color: C.textOnAccent, fontFamily: "Cairo_700Bold" },

  // Console bottom edge — full-width hairline + search-progress strip
  glowLineWrap: { height: 2, justifyContent: "center" },
  glowLine: {
    height: 0.5,
    backgroundColor: C.line,
  },
  progressStrip: { ...ABSOLUTE_FILL, overflow: "hidden", borderRadius: 1 },

  // Results
  dubHeading: { flexDirection: "row-reverse", alignItems: "center", justifyContent: "space-between", marginBottom: 10 },
  dubTitle: { fontFamily: "Cairo_700Bold", fontSize: 17, color: C.bone, paddingRight: 8, borderRightWidth: 3, borderColor: C.accent },
  dubAll: { fontFamily: "Cairo_700Bold", color: C.accent, fontSize: 13 },
  resultsLabel: {
    ...TAr.bodySmall, color: C.textSecondary,
    textAlign: "right",
    marginBottom: 12,
  },
  typeBadgeText: { color: C.textSoft, fontSize: 8, fontWeight: "700", fontFamily: "Cairo_600SemiBold" },

  // Skeletons
  skeletonWrap: {
    flexDirection: "row", flexWrap: "wrap", gap: GAP,
    padding: PAD,
  },
  skeletonCard: {
    borderRadius: R.lg,
    backgroundColor: C.surfaceLight,
  },
});
