import { useVisibleItems, animeTarget } from "../../lib/contentFilter";
import { useEffect, useState, useCallback, useRef, memo } from "react";
import { noteScrollActivity } from "../../lib/scrollIdle";
import {
  View,
  Text,
  Pressable,
  FlatList,
  StyleSheet,
  Modal,
  ScrollView,
} from "react-native";
import { LogoRefreshControl } from "../../components/LogoRefreshControl";
import { LogoLoader } from "../../components/LogoLoader";
import { Image } from "expo-image";
import { useLocalSearchParams, router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { fetchHome, fetchRecent, fetchRecentArchive } from "../../lib/api";
import type { AnimeItem, EpisodeItem, HomeSection } from "../../lib/api";
import { MalCardBadge } from "../../components/MalRating";
import { CompletionBadge } from "../../components/CompletionBadge";
import { C, S, R } from "../../lib/theme";
import { PosterCard, PosterPill, INLINE_POSTER_BADGE } from "../../components/PosterCard";
import { CardLayoutControl } from "../../components/CardLayoutControl";
import { useCardLayout, type CardLayout } from "../../lib/cardLayout";
import { dedupeRecentEpisodes } from "../../lib/homeSourceSelection";
import { ScreenHeader } from "../../components/ScreenChrome";
import { t } from "../../lib/i18n";

/**
 * Parses an episode number out of a title like "Anime - الحلقة 12" or
 * pulls it from the trailing digits of an episode URL.
 */
function episodeNumberFrom(item: EpisodeItem): number | null {
  // 1) explicit "الحلقة N" or "Episode N" in title
  const titleMatch = String(item.title || "").match(/الحلقة[\s-]*(\d+)|episode\s*(\d+)/i);
  if (titleMatch) return parseInt(titleMatch[1] || titleMatch[2], 10);
  // 2) try the URL
  if (item.href) {
    try {
      const decoded = decodeURIComponent(item.href);
      const arMatch = decoded.match(/الحلقة[\s-]*(\d+)/);
      if (arMatch) return parseInt(arMatch[1], 10);
      const tail = decoded.replace(/\/$/, "").match(/-(\d+)(?:[-/].*)?$/);
      if (tail) return parseInt(tail[1], 10);
    } catch {}
  }
  return null;
}

const PAD = S.paddingContent;
const GAP = S.gapRelaxed;

// The "new episodes" feed is two sources back to back: witanime's own short
// new-episodes feed (~4 pages, strictly newest-first), then anime4up's recent
// archive from ITS page 1 for endless scrolling. The archive overlaps witanime
// heavily under different spellings, so everything runs through one shared
// per-anime dedupe (dedupeRecentEpisodes — see titleAnimeKey).
type FeedSource = "wit" | "archive";
type FeedCursor = { src: FeedSource; page: number; done: boolean };
const FEED_START: FeedCursor = { src: "wit", page: 1, done: false };

// One cycle gathers ~FILL_TARGET fresh cards (≈3-4 rows), fetching pages
// PAGES_PER_BATCH at a time in parallel, bounded by MAX_PAGES_PER_FILL.
const FILL_TARGET = 12;
const MAX_PAGES_PER_FILL = 8;
const PAGES_PER_BATCH = 4;

function fetchFeedPage(src: FeedSource, page: number, prefetch = false) {
  return (src === "wit" ? fetchRecent(page) : fetchRecentArchive(page, { directOnly: prefetch })).catch(() => null);
}

/**
 * Warm the next cycle's pages into the page cache while the user is still
 * reading, so reaching the bottom is instant. A whole cycle's worth: the first
 * archive pages mostly repeat witanime's shows (deduped away), so one batch
 * of lookahead wasn't enough to produce fresh cards.
 */
function prefetchFeed(cur: FeedCursor) {
  if (cur.done) return;
  // Two waves of PAGES_PER_BATCH, not all at once: each archive page also
  // costs an AniList lookup, and a burst of 8 trips its rate limit.
  const wave = (from: number) =>
    Promise.all(Array.from({ length: PAGES_PER_BATCH }, (_, i) => fetchFeedPage(cur.src, from + i, true)));
  void wave(cur.page).then(() => wave(cur.page + PAGES_PER_BATCH));
}

/**
 * Fetches pages from `cur`, deduping against the shared `seen` Set. Pages are
 * requested in parallel but consumed in order, and each page's fresh cards are
 * handed to `onChunk` as soon as it (and every page before it) has landed —
 * so the grid grows progressively instead of after the whole batch.
 */
async function fillFeed(
  cur: FeedCursor,
  seen: Set<string>,
  onChunk: (items: EpisodeItem[]) => boolean, // false ⇒ stale, stop
): Promise<FeedCursor> {
  let { src, page, done } = cur;
  let gathered = 0;
  let fetched = 0;
  let failures = 0;
  while (!done && gathered < FILL_TARGET && fetched < MAX_PAGES_PER_FILL && failures < 2) {
    const requests = Array.from({ length: PAGES_PER_BATCH }, (_, i) => fetchFeedPage(src, page + i));
    for (const request of requests) {
      let res = await request;
      // May have joined a direct-only prefetch that missed; retry once with
      // the full (WebView-backed) path.
      if (!res?.success && src === "archive") res = await fetchFeedPage(src, page);
      fetched += 1;
      if (!res?.success) {
        // witanime unreachable → move on to the archive. An archive page that
        // timed out is skipped; two in one cycle ends it (scroll again to retry).
        if (src === "wit") { src = "archive"; page = 1; break; }
        failures += 1;
        page += 1;
        continue;
      }
      page += 1;
      const fresh = dedupeRecentEpisodes(res.data.episodes, seen);
      if (fresh.length) {
        if (!onChunk(fresh)) return { src, page, done };
        gathered += fresh.length;
      }
      if (!res.data.hasNext) {
        if (src === "wit") { src = "archive"; page = 1; } else done = true;
        break;
      }
    }
  }
  return { src, page, done };
}

/* Memoized grid cell — keeps the whole grid from re-rendering its visible
 * rows every time the parent's pagination state (loadingMore/hasNext) flips. */
const GridCard = memo(function GridCard({
  item,
  isEpisodeType,
  onPressEpisode,
  width,
  layout,
}: {
  item: AnimeItem | EpisodeItem;
  isEpisodeType: boolean;
  onPressEpisode: (ep: EpisodeItem) => void;
  width: number;
  layout: CardLayout;
}) {
  const epNum = isEpisodeType ? episodeNumberFrom(item as EpisodeItem) : null;
  return (
    <PosterCard identity={animeTarget(item)}
      width={width}
      layout={layout}
      image={item.image}
      title={isEpisodeType ? (item as EpisodeItem).animeTitle || item.title : item.title}
      subtitle={isEpisodeType ? undefined : (item as AnimeItem).type || undefined}
      recyclingKey={item.href}
      onPress={() => {
        if (isEpisodeType) onPressEpisode(item as EpisodeItem);
        else router.push(`/anime/${encodeURIComponent(item.href)}`);
      }}
      topRight={isEpisodeType ? (epNum != null ? <PosterPill><Text style={s.episodeTag}>{t.episode} {epNum}</Text></PosterPill> : null) : <MalCardBadge title={item.title} style={INLINE_POSTER_BADGE} />}
      bottomRight={<CompletionBadge hrefs={[isEpisodeType ? (item as EpisodeItem).animeHref : item.href]} titles={[isEpisodeType ? (item as EpisodeItem).animeTitle : item.title]} style={INLINE_POSTER_BADGE} />}
    />
  );
});

export default function SeeAllScreen() {
  const cards = useCardLayout("see-all", GAP);
  const { section: sectionId, title, type } = useLocalSearchParams<{
    section: string;
    title: string;
    type: string;
  }>();
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<(AnimeItem | EpisodeItem)[]>([]);
  const visibleCards = useVisibleItems(items ?? [], animeTarget);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasNext, setHasNext] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [episodePopup, setEpisodePopup] = useState<EpisodeItem | null>(null);
  const cursorRef = useRef<FeedCursor>(FEED_START);
  const seenRef = useRef<Set<string>>(new Set());
  const isPaginated = sectionId === "recently_updated";
  const isEpisodeType = type === "episode";

  // Bumped by every (re)load so a load-more still in flight from before a
  // pull-to-refresh can't append its page against the reset dedupe set
  // (that showed up as duplicate cards).
  const genRef = useRef(0);
  const loadingMoreRef = useRef(false);

  const loadFirst = useCallback(async () => {
    if (isPaginated) {
      const gen = ++genRef.current;
      // Hold the load-more lock for the whole (re)load: during a refresh
      // hasNext is still true and cards stream in, so onEndReached would
      // otherwise start a load-more from the OLD cursor mid-refresh.
      loadingMoreRef.current = true;
      setLoadingMore(false);
      const seen = new Set<string>();
      let first = true;
      const cur = await fillFeed(FEED_START, seen, (fresh) => {
        if (gen !== genRef.current) return false;
        // First chunk replaces (a pull-to-refresh keeps the old grid on screen
        // until new cards exist), later chunks append.
        if (first) { first = false; seenRef.current = seen; setItems(fresh); }
        else setItems((prev) => [...prev, ...fresh]);
        return true;
      });
      if (gen !== genRef.current) return;
      loadingMoreRef.current = false;
      if (first) { seenRef.current = seen; setItems([]); }
      cursorRef.current = cur;
      setHasNext(!cur.done);
      prefetchFeed(cur);
    } else {
      const res = await fetchHome();
      if (res.success) {
        const sec = res.data.sections.find((s: HomeSection) => s.id === sectionId);
        if (sec) setItems(sec.items);
      }
    }
  }, [sectionId, isPaginated]);

  useEffect(() => { loadFirst(); }, [loadFirst]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try { await loadFirst(); } finally { setRefreshing(false); }
  }, [loadFirst]);

  const loadMore = useCallback(async () => {
    // Ref guard: onEndReached can fire twice before the loadingMore state
    // re-renders, which fetched (and raced) the same pages twice.
    if (!isPaginated || loadingMoreRef.current || !hasNext) return;
    loadingMoreRef.current = true;
    const gen = genRef.current;
    setLoadingMore(true);
    try {
      const cur = await fillFeed(cursorRef.current, seenRef.current, (fresh) => {
        if (gen !== genRef.current) return false;
        setItems((prev) => [...prev, ...fresh]);
        return true;
      });
      if (gen !== genRef.current) return;
      cursorRef.current = cur;
      setHasNext(!cur.done);
      prefetchFeed(cur);
    } catch {} finally {
      if (gen === genRef.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [isPaginated, hasNext]);

  return (
    <View style={[s.root, { paddingTop: insets.top }]}>
      <ScreenHeader title={title ? decodeURIComponent(title) : t.seeAllShort} right={<CardLayoutControl layout={cards.layout} onChange={cards.setLayout} />} />

      <FlatList onScroll={noteScrollActivity} scrollEventThrottle={32}
        key={`${cards.layout}-${cards.columns}`}
        data={visibleCards}
        numColumns={cards.columns}
        keyExtractor={(item, i) => item.href + i}
        showsVerticalScrollIndicator={false}
        removeClippedSubviews
        initialNumToRender={12}
        maxToRenderPerBatch={9}
        windowSize={7}
        updateCellsBatchingPeriod={50}
        contentContainerStyle={{ padding: PAD, paddingBottom: insets.bottom + 20, rowGap: GAP }}
        columnWrapperStyle={cards.columnWrapperStyle}
        onEndReached={loadMore}
        onEndReachedThreshold={1.5}
        refreshControl={
          <LogoRefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={C.accent}
            colors={[C.accent]}
            progressBackgroundColor={C.void}
          />
        }
        ListHeaderComponent={<Text style={s.resultCount}>{isEpisodeType ? t.episodeCount(items.length) : t.scheduleCount(items.length)}</Text>}
        ListFooterComponent={loadingMore
          ? <LogoLoader color={C.accent} style={{ paddingVertical: 20 }} />
          : isPaginated && hasNext && items.length > 0
            // onEndReached won't re-fire if a cycle added nothing while the
            // user sits at the bottom; this keeps the list from dead-ending.
            ? <Pressable onPress={loadMore} style={s.moreBtn}><Text style={s.moreBtnText}>{t.retry}</Text></Pressable>
            : null}
        renderItem={({ item }) => (
          <GridCard item={item} isEpisodeType={isEpisodeType} onPressEpisode={setEpisodePopup} width={cards.cardWidth} layout={cards.layout} />
        )}
      />

      {/* Episode tap popup */}
      {episodePopup && (
        <Modal transparent animationType="fade" visible onRequestClose={() => setEpisodePopup(null)}>
          <Pressable style={s.modalBackdrop} onPress={() => setEpisodePopup(null)}>
            <Pressable style={s.modalSheet} onPress={() => {}}>
              <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: 10 }}>
              {episodePopup.image ? (
                <Image source={{ uri: episodePopup.image }} style={s.modalImage} contentFit="cover" />
              ) : null}
              <Text style={s.modalTitle} numberOfLines={2}>{episodePopup.title}</Text>
              {episodePopup.animeTitle ? (
                <Text style={s.modalSub} numberOfLines={1}>{episodePopup.animeTitle}</Text>
              ) : null}
              <Pressable
                style={s.modalBtnPrimary}
                onPress={() => {
                  const ep = episodePopup;
                  setEpisodePopup(null);
                  const params: Record<string, string> = {};
                  if (ep.image) params.img = encodeURIComponent(ep.image);
                  if (ep.animeTitle) params.animeTitle = ep.animeTitle;
                  const epNum = episodeNumberFrom(ep);
                  if (epNum != null) params.epNum = String(epNum);
                  router.push({ pathname: `/watch/${encodeURIComponent(ep.href)}`, params });
                }}
              >
                <Ionicons name="play" size={16} color={C.textOnAccent} />
                <Text style={s.modalBtnPrimaryText}>{t.watchEpisode}</Text>
              </Pressable>
              <Pressable
                style={s.modalBtnSecondary}
                disabled={!episodePopup.animeHref}
                onPress={() => {
                  const ep = episodePopup;
                  setEpisodePopup(null);
                  if (ep.animeHref) router.push(`/anime/${encodeURIComponent(ep.animeHref)}`);
                }}
              >
                <Ionicons name="information-circle-outline" size={16} color={C.white} />
                <Text style={s.modalBtnSecondaryText}>{t.openAnimePage}</Text>
              </Pressable>
              <Pressable style={s.modalCancel} onPress={() => setEpisodePopup(null)}>
                <Text style={s.modalCancelText}>{t.cancel}</Text>
              </Pressable>
              </ScrollView>
            </Pressable>
          </Pressable>
        </Modal>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  resultCount: { fontFamily: "Cairo_500Medium", fontSize: 12, color: C.textMuted, textAlign: "right", marginBottom: 4 },
  moreBtn: { alignSelf: "center", marginVertical: 16, paddingHorizontal: 20, paddingVertical: 8, borderRadius: R.pill, borderWidth: 1, borderColor: C.glassBorder, backgroundColor: C.glass },
  moreBtnText: { fontFamily: "Cairo_600SemiBold", fontSize: 13, lineHeight: 22, color: C.textMuted },
  episodeTag: { fontFamily: "Cairo_600SemiBold", fontSize: 10, color: C.text },

  // Episode action modal
  modalBackdrop: {
    flex: 1, backgroundColor: "rgba(0,0,0,0.75)",
    alignItems: "center", justifyContent: "center", padding: 24,
  },
  modalSheet: {
    width: "100%", maxWidth: 360, maxHeight: "100%",
    backgroundColor: C.glassSheet, borderRadius: R.xl, padding: 20,
    borderWidth: 1, borderColor: C.border,
    alignItems: "stretch", gap: 10,
  },
  modalImage: {
    width: "100%", aspectRatio: 16 / 9, borderRadius: R.lg,
    backgroundColor: C.surface, marginBottom: 4,
  },
  modalTitle: { fontFamily: "Cairo_700Bold", lineHeight: 26, color: C.white, fontSize: 16, fontWeight: "700", textAlign: "center" },
  modalSub: { fontFamily: "Cairo_500Medium", lineHeight: 21, color: C.textMuted, fontSize: 12, textAlign: "center", marginBottom: 6 },
  modalBtnPrimary: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
    backgroundColor: C.accent, paddingVertical: 12, borderRadius: R.pill,
  },
  modalBtnPrimaryText: { flexShrink: 1, textAlign: "center", fontFamily: "Cairo_600SemiBold", lineHeight: 24, color: C.textOnAccent, fontSize: 14, fontWeight: "700" },
  modalBtnSecondary: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
    backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassBorder,
    paddingVertical: 12, borderRadius: R.pill,
  },
  modalBtnSecondaryText: { flexShrink: 1, textAlign: "center", fontFamily: "Cairo_600SemiBold", lineHeight: 24, color: C.white, fontSize: 14, fontWeight: "700" },
  modalCancel: { paddingVertical: 10, alignItems: "center" },
  modalCancelText: { flexShrink: 1, textAlign: "center", fontFamily: "Cairo_600SemiBold", lineHeight: 24, color: C.textMuted, fontSize: 13, fontWeight: "600" },
});
