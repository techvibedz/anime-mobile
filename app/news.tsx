import { openContentActions } from "../components/ContentActionSheet";
import { useVisibleItems, newsTarget } from "../lib/contentFilter";
// Anime News — an infinitely-scrolling, 100% SFW feed of the LATEST MAL news
// (global index, newest-first). Brand safety is enforced in lib/news.ts
// (headline keyword guard + AniList adult-subject check); this screen only
// renders what survives it. The last first page is painted instantly from disk
// while the fresh feed loads. Tapping
// a card opens the full article in-app (app/news/[id].tsx).

import { useCallback, useEffect, useRef, useState } from "react";
import { View, Text, Pressable, FlatList, StyleSheet, Alert } from "react-native";
import { LogoRefreshControl } from "../components/LogoRefreshControl";
import { LogoLoader } from "../components/LogoLoader";
import { Image } from "expo-image";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { fetchNewsPage, getCachedNewsFirstPage, resetNews, hideNewsPost, type NewsItem } from "../lib/news";
import { useAuth } from "../lib/auth";
import { isAdmin } from "../lib/presence";
import { C, R, S, AR, F } from "../lib/theme";
import { t } from "../lib/i18n";
import { Aurora, ScreenHeader, OfflineNotice } from "../components/ScreenChrome";
import { useOnlineStatus } from "../lib/net";

export default function NewsScreen() {
  const insets = useSafeAreaInsets();
  const { online } = useOnlineStatus();
  const { user } = useAuth();
  const admin = isAdmin(user?.email);
  const [items, setItems] = useState<NewsItem[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const pageRef = useRef(0);
  const hasMoreRef = useRef(true);
  const firstLoading = useRef(false); // page 0 in flight (cached page may be showing)
  const moreQueued = useRef(false);   // user hit the end while page 0 was loading
  const loadMoreRef = useRef<(attempt?: number) => void>(() => {});
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
    if (retryTimer.current) clearTimeout(retryTimer.current);
  }, []);

  // fetchNewsPage returns the WHOLE ordered list so far, so every result simply
  // replaces the list. When some newer posts are still awaiting the safety
  // check, re-ask after the suggested delay so they slot in at the top.
  const scheduleRetry = useCallback((ms: number) => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
    if (!ms) return;
    retryTimer.current = setTimeout(async () => {
      retryTimer.current = null;
      try {
        const r = await fetchNewsPage(pageRef.current);
        if (!alive.current) return;
        if (r.items.length) setItems(r.items);
        else if (!r.retryInMs) setItems((prev) => prev ?? []);
        hasMoreRef.current = r.hasMore;
        scheduleRetry(r.retryInMs);
      } catch {}
    }, ms);
  }, []);

  const loadFirst = useCallback(async (useCache = false) => {
    pageRef.current = 0;
    hasMoreRef.current = true;
    firstLoading.current = true;
    let fresh = false;
    if (useCache) {
      // Instant paint from the last session's first page; replaced below.
      getCachedNewsFirstPage().then((cached) => {
        if (cached && !fresh) setItems((prev) => prev ?? cached);
      });
    } else {
      setItems(null);
    }
    try {
      const { items: batch, hasMore, retryInMs } = await fetchNewsPage(0);
      fresh = true;
      if (!alive.current) return;
      hasMoreRef.current = hasMore;
      // Keep the cached page on screen if the network fetch came back empty.
      // Empty only because posts await the safety check → keep the loader up.
      if (batch.length) { countRef.current = batch.length; setItems(batch); }
      else if (!retryInMs) setItems((prev) => prev ?? []);
      scheduleRetry(retryInMs);
    } catch {
      fresh = true;
      setItems((prev) => prev ?? []);
    } finally {
      firstLoading.current = false;
      setRefreshing(false);
      if (moreQueued.current) { moreQueued.current = false; loadMoreRef.current(0); }
    }
  }, [scheduleRetry]);

  // Refs, not state: onEndReached fires from FlatList with whatever closure it
  // last saw, so a stale `loadingMore`/`items` must never swallow a scroll.
  const loadingMoreRef = useRef(false);
  const countRef = useRef(0);
  useEffect(() => { countRef.current = items?.length ?? 0; }, [items]);
  const moreRetry = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (moreRetry.current) clearTimeout(moreRetry.current); }, []);

  const loadMore = useCallback(async (attempt = 0) => {
    if (firstLoading.current) { moreQueued.current = true; return; }
    if (loadingMoreRef.current || !hasMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    let grew = false;
    try {
      const next = pageRef.current + 1;
      const { items: all, hasMore, retryInMs } = await fetchNewsPage(next);
      if (!alive.current) return;
      hasMoreRef.current = hasMore;
      if (all.length > countRef.current) {
        grew = true;
        pageRef.current = next;
        countRef.current = all.length;
        setItems(all);
      }
      scheduleRetry(retryInMs);
    } catch {
      // network hiccup — retried below
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
    // FlatList won't fire onEndReached again until the list grows, so a load
    // that added nothing (network blip) must retry by itself.
    if (!grew && hasMoreRef.current && alive.current && attempt < 5) {
      if (moreRetry.current) clearTimeout(moreRetry.current);
      moreRetry.current = setTimeout(() => loadMore(attempt + 1), 2500 * (attempt + 1));
    }
  }, [scheduleRetry]);
  loadMoreRef.current = loadMore;
  const onEndReached = useCallback(() => { loadMore(0); }, [loadMore]);

  useEffect(() => { loadFirst(true); }, [loadFirst]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    resetNews();
    loadFirst();
  }, [loadFirst]);

  // Admin only: hide a post for every user (RLS rejects anyone else).
  const askHide = useCallback((n: NewsItem) => {
    Alert.alert(t.newsHideTitle, t.newsHideBody, [
      { text: t.newsHideCancel, style: "cancel" },
      {
        text: t.newsHideConfirm,
        style: "destructive",
        onPress: async () => {
          // Optimistic: gone at once; restored if the server refuses.
          setItems((prev) => prev?.filter((x) => x.id !== n.id) ?? prev);
          const ok = await hideNewsPost(n.id);
          if (!ok) {
            Alert.alert(t.newsHideFailed);
            const { items: all } = await fetchNewsPage(pageRef.current).catch(() => ({ items: [] as NewsItem[] }));
            if (all.length && alive.current) setItems(all);
          }
        },
      },
    ]);
  }, []);

  const openArticle = useCallback((n: NewsItem) => {
    router.push(`/news/${n.id}`);
  }, []);

  const visible = useVisibleItems(items ?? [], newsTarget);
  return (
    <View style={[s.root, { paddingTop: insets.top }]}>
      <Aurora />
      <ScreenHeader title={t.newsTitle} />

      {items === null ? (
        <View style={s.center}><LogoLoader size="large" color={C.accent} /></View>
      ) : (
        <FlatList
          data={visible}
          keyExtractor={(item) => String(item.id)}
          showsVerticalScrollIndicator={false}
          removeClippedSubviews
          initialNumToRender={6}
          maxToRenderPerBatch={5}
          windowSize={7}
          onEndReached={onEndReached}
          onEndReachedThreshold={0.6}
          contentContainerStyle={{ paddingHorizontal: S.paddingContent, paddingBottom: insets.bottom + 24 }}
          ListHeaderComponent={<Text style={s.intro}>{t.newsSub}</Text>}
          refreshControl={
            <LogoRefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={C.accent} colors={[C.accent]} progressBackgroundColor={C.void} />
          }
          ListEmptyComponent={<OfflineNotice offline={online === false} onRetry={onRefresh} />}
          ListFooterComponent={
            loadingMore ? <View style={s.footer}><LogoLoader color={C.accent} /></View> : null
          }
          renderItem={({ item }) => <NewsCard item={item} onPress={openArticle} onHide={admin ? askHide : undefined} />}
        />
      )}
    </View>
  );
}

/* ── NewsCard ──────────────────────────────────────
 * Edge-to-edge thumbnail under an ink gradient (keeps the headline legible over
 * any image), then a meta row (source chip · time-ago), a bold Cairo headline
 * and a two-line excerpt — SUMI ink surface, ember hairline, soft black lift. */
function NewsCard({ item, onPress, onHide }: { item: NewsItem; onPress: (n: NewsItem) => void; onHide?: (n: NewsItem) => void }) {
  return (
    <Pressable
      onPress={() => onPress(item)}
      onLongPress={() => openContentActions(newsTarget(item))}
      style={({ pressed }) => [s.card, pressed && s.cardPressed]}
    >
      {item.image ? (
        <View style={s.thumbWrap}>
          <Image source={{ uri: item.image }} style={s.thumb} contentFit="cover" transition={150} />
          <LinearGradient
            colors={["transparent", "rgba(10,10,11,0.35)", C.surface]}
            locations={[0, 0.6, 1]}
            style={StyleSheet.absoluteFill}
          />
          {item.tags ? (
            <View style={s.thumbTag}>
              <Ionicons name="newspaper" size={11} color={C.ember} />
              <Text style={s.thumbTagText} numberOfLines={1}>{item.tags}</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={s.body}>
        <View style={s.meta}>
          <Text style={s.metaTime}>{t.newsTimeAgo(item.date)}</Text>
          {!item.image && item.tags ? (
            <Text style={s.metaSource} numberOfLines={1}>{item.tags}</Text>
          ) : null}
        </View>
        <Text style={s.headline} numberOfLines={3}>{item.title}</Text>
        <View style={s.readRow}>
          <Text style={s.readText}>{t.newsRead}</Text>
          <Ionicons name="arrow-back" size={14} color={C.ember} />
          {onHide ? (
            // Admin-only control: hide this post for every user.
            <Pressable onPress={() => onHide(item)} hitSlop={10} style={({ pressed }) => [s.hideBtn, pressed && { opacity: 0.7 }]}>
              <Ionicons name="eye-off-outline" size={14} color={C.bone} />
              <Text style={s.hideText}>{t.newsHide}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 40 },
  footer: { paddingVertical: 22, alignItems: "center" },
  hideBtn: {
    flexDirection: "row", alignItems: "center", marginStart: "auto",
    paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999,
    backgroundColor: "rgba(239,68,68,0.18)", borderWidth: 1, borderColor: "rgba(239,68,68,0.45)",
  },
  hideText: { color: C.bone, fontSize: 12, fontFamily: AR.medium, marginStart: 4 },
  intro: {
    color: C.textSecondary, fontSize: 12.5, lineHeight: 20, textAlign: "right",
    fontFamily: AR.medium, marginBottom: 16, marginTop: 2,
  },

  card: {
    marginBottom: 32, overflow: "hidden",
    borderBottomWidth: 1, borderBottomColor: C.borderSoft, paddingBottom: 24,
  },
  cardPressed: { transform: [{ scale: 0.99 }], borderColor: C.borderAccent },

  thumbWrap: { height: 210, borderRadius: R.lg, overflow: "hidden", backgroundColor: C.surfaceLight },
  thumb: { width: "100%", height: "100%" },
  thumbTag: {
    position: "absolute", top: 10, right: 10, flexDirection: "row", alignItems: "center", gap: 6,
    maxWidth: "70%", paddingHorizontal: 10, paddingVertical: 5, borderRadius: R.pill,
    backgroundColor: C.overlayMedium, borderWidth: 1, borderColor: C.borderAccent,
  },
  thumbTagText: { color: C.bone, fontSize: 11, fontFamily: F.bodySemi },

  body: { paddingTop: 16 },
  meta: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 10, marginBottom: 8 },
  metaTime: { color: C.ember, fontSize: 11, fontFamily: AR.semibold },
  metaSource: { color: C.textMuted, fontSize: 11, fontFamily: AR.medium, flexShrink: 1 },

  headline: { color: C.bone, fontSize: 21, lineHeight: 33, fontFamily: AR.bold, textAlign: "right" },

  readRow: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 6, marginTop: 16, minHeight: 40 },
  readText: { color: C.ember, fontSize: 12.5, fontFamily: AR.bold },

  // Ember hairline pinned to the reading (right) edge — the SUMI accent tick.
  edge: { position: "absolute", top: 0, bottom: 0, right: 0, width: 2.5, backgroundColor: C.ember, opacity: 0.5 },
});
