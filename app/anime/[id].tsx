import { useEffect, useState, useCallback, useMemo, useRef, memo } from "react";
import { Glass } from "../../components/Glass";
import {
  View,
  Text,
  ScrollView,
  Pressable,
  useWindowDimensions,
  StyleSheet,
  Modal,
  I18nManager,
  Animated,
  Easing,
  Keyboard,
  TextInput,
  AppState,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
} from "react-native";
import { LogoRefreshControl } from "../../components/LogoRefreshControl";
import { LogoLoader, LoaderOverlay } from "../../components/LogoLoader";
import { Image } from "expo-image";
import { useLocalSearchParams, router, useFocusEffect } from "expo-router";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { fetchEpisodes, fetchEpisodesUp4, fetchAnime3rbEpisodes, fetchWitanimeSections, warmAnimeDetail } from "../../lib/api";
import { isAnime4upUrl } from "../../lib/scraper/sourceDomains";
import type { AnimeDetail, Episode, RelatedAnimeCard } from "../../lib/api";
import { addFavorite, removeFavorite, favoriteListOf, subscribeFavorites } from "../../lib/favorites";
import type { FavoriteList } from "../../lib/favorites";
import { getCompletedSets, isEpisodeWatched, isEpisodeTracked, animeTitleKey, normHref, toggleWatched, subscribeHistory, type CompletedSets } from "../../lib/history";
import { recordAnimeCompletion, setAnimeMarkedCompleted, useAnimeCompletion } from "../../lib/completion";
import { noteScrollActivity } from "../../lib/scrollIdle";
import { getDownloads, subscribeDownloads, type DownloadStatus, type DownloadMeta } from "../../lib/downloads";
import { fetchAnimeInfo, fetchAnimeMal, fetchAnimeRelations, fetchSeasonInfo, peekMalRating } from "../../lib/animeInfo";
import { seasonLabelAr } from "../../lib/seasonLabel";
import { translateToArabic } from "../../lib/translate";
import type { AnimeInfoField, RelatedAnimeEntry } from "../../lib/animeInfo";
import { MalBadge, MalCardBadge } from "../../components/MalRating";
import { AniListPosterCard } from "../../components/AniListPosterCard";
import { isPendingAniListHref, pendingAniListEntry, resolveEntryToSource } from "../../lib/anilistResolve";
import { AiringCountdown } from "../../components/AiringCountdown";
import { Shimmer } from "../../components/Shimmer";
import { LiquidGlass } from "../../components/LiquidGlass";
import { DownloadPicker } from "../../components/DownloadPicker";
import { ShareCard } from "../../components/ShareCard";
import { DubBadge, isDubbedHref, PosterCard, INLINE_POSTER_BADGE, GRID_TITLE_BAND } from "../../components/PosterCard";
import { openContentActions } from "../../components/ContentActionSheet";
import { ZoomableImage } from "../../components/ZoomableImage";
import { useSuppressed, useContentState, revealAnime } from "../../lib/contentFilter";
import { CardLayoutControl } from "../../components/CardLayoutControl";
import { useCardLayout } from "../../lib/cardLayout";
import { C, R, S, TAr, ELEVATION_CARD, ELEVATION_NAV, ABSOLUTE_FILL } from "../../lib/theme";
import { posterUrl, originalImageUrl } from "../../lib/img";
import { t } from "../../lib/i18n";
import { Rise } from "../../components/Rise";
import { useReducedMotion } from "../../lib/motion";
import { useSidebarActions } from "../../components/Sidebar";
import { shouldShowSynopsis, synopsisForDisplay } from "../../lib/animeDetail";
import { getFillerData, peekFillerData, summarizeFiller, hoursSaved, isSkippable, type EpKind, type FillerData } from "../../lib/filler";
import { getSkipFiller, setSkipFiller } from "../../lib/settings";
import { bridgeIsShowable, getMangaBridge, type BridgeInfo } from "../../lib/mangaBridge";
import { MangaBridgeCard } from "../../components/MangaBridgeCard";
import { seasonNum, slugToTitle } from "../../lib/relations";

// Core React Native bundles a Clipboard native module (no extra dependency), so
// copying works over OTA on the existing build. Deep-import since the top-level
// `Clipboard` export was removed from react-native.
const Clipboard = require("react-native/Libraries/Components/Clipboard/Clipboard")
  .default as { setString(s: string): void };

const BANNER_H = 380;
const POSTER_W = 150;
const PAD = S.paddingContent;
// Episode grid geometry (windowed — see EpisodesTab).
const EP_GAP = 10;
const EP_TITLE_H = 30; // title marginTop 10 + one 20px line
const EP_WIN_BLOCK = 4; // rows; the render window moves in blocks of this size

type TabKey = "episodes" | "related" | "maylike" | "info";

// A Related-tab card: Witanime's own rail (exact href — opens directly) or an
// AniList relation (no source link — resolved by title search on tap).
type RelatedTabItem =
  | { source: "wit"; card: RelatedAnimeCard }
  | { source: "anilist"; entry: RelatedAnimeEntry };

export default function AnimeDetailScreen() {
  const { width: SW } = useWindowDimensions();
  const { id, play } = useLocalSearchParams<{ id: string; play?: string }>();
  const insets = useSafeAreaInsets();
  const { openSidebar } = useSidebarActions();
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<AnimeDetail | null>(null);
  const [episodes4up, setEpisodes4up] = useState<Episode[]>([]);
  const [episodes3rb, setEpisodes3rb] = useState<Episode[]>([]);
  const [merged, setMerged] = useState<{ anime4up: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [synopsisOpen, setSynopsisOpen] = useState(false);
  // Sequels usually ship without a synopsis or a number in the name — a
  // season pill and an AniList description (translated) fill both gaps.
  const [seasonLabel, setSeasonLabel] = useState<string | null>(null);
  const [fallbackSynopsis, setFallbackSynopsis] = useState("");
  const [bookmarkList, setBookmarkList] = useState<FavoriteList | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<TabKey>("episodes");
  // Completed-episode index (across all anime). Carries both per-href matches
  // (same source) and per-anime episode-number matches (cross source), so a
  // "watched" badge shows regardless of which source the episode was played in.
  const [completed, setCompleted] = useState<CompletedSets>({ hrefs: new Set(), numbersByTitle: new Map(), knownTitles: new Set(), knownNumbersByTitle: new Map(), knownHrefs: new Set() });
  // True once the first getCompletedSets() has resolved. The completion-record
  // effect below must wait for it — running against the initial EMPTY set wrote
  // caughtUp:false over a good record whenever the episode payload landed first.
  const [setsLoaded, setSetsLoaded] = useState(false);
  const [malScore, setMalScore] = useState<number | null>(null);
  // Related anime. First choice is the Witanime anime page's own "ذات صلة"
  // rail (exact links, no title guessing — direct when this page IS Witanime,
  // else the page is resolved by title). Only when that rail is empty do we
  // fall back to the AniList relation graph, whose cards are resolved back to a
  // source page by title search on tap.
  const [relations, setRelations] = useState<RelatedTabItem[]>([]);
  const [relationsLoading, setRelationsLoading] = useState(true);
  // "You may like" — the Witanime anime page's own قد يعجبك أيضًا rail. The
  // anime page is resolved by title (season-aware, ambiguity-rejecting) when
  // this page was opened from another source.
  const [mayLike, setMayLike] = useState<RelatedAnimeCard[]>([]);
  const [mayLikeLoading, setMayLikeLoading] = useState(true);
  const [titleCopied, setTitleCopied] = useState(false);
  const [completedToast, setCompletedToast] = useState<string | null>(null);
  const completedToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [posterOpen, setPosterOpen] = useState(false);
  const [shareCardOpen, setShareCardOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const detailScrollRef = useRef<ScrollView>(null);
  // Header scrim: animate only when crossing the threshold, never per frame.
  const headerScrim = useRef(new Animated.Value(0)).current;
  const scrimShown = useRef(false);
  // Scroll position fan-out for the windowed episode grid (no re-render here).
  const scrollBus = useMemo(() => makeScrollBus(), []);
  const onDetailScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    noteScrollActivity();
    scrollBus.emit(e.nativeEvent.contentOffset.y);
    const show = e.nativeEvent.contentOffset.y > 24; // the centred poster starts just under the buttons
    if (show === scrimShown.current) return;
    scrimShown.current = show;
    Animated.timing(headerScrim, { toValue: show ? 1 : 0, duration: 180, useNativeDriver: true }).start();
  }, [headerScrim, scrollBus]);
  const tabContentYRef = useRef(0);
  const scrollToEpisodeOffset = useCallback((offset: number) => {
    detailScrollRef.current?.scrollTo({
      y: Math.max(0, tabContentYRef.current + offset - 12),
      animated: true,
    });
  }, []);
  const bookmarked = bookmarkList !== null;
  // An AniList card (For You rail, Related tab) opens this page instantly on a
  // placeholder href; resolve it to a real source page behind the skeleton.
  // Everything below keys on `animeHref`, which stays "" until resolved.
  const routeHref = id ? decodeURIComponent(id) : "";
  const pendingEntry = useMemo(() => pendingAniListEntry(routeHref), [routeHref]);
  const isPending = isPendingAniListHref(routeHref);
  const [resolvedHref, setResolvedHref] = useState<string | null>(null);
  const animeHref = isPending ? resolvedHref ?? "" : routeHref;
  const isMainSource = /witanime/i.test(animeHref) || animeHref.startsWith("https://www.stardima.com/");
  const refreshDetailRef = useRef<(force?: boolean) => Promise<void>>(async () => {});
  const dataRef = useRef(data);
  dataRef.current = data;

  useEffect(() => {
    if (!isPending) return;
    setResolvedHref(null);
    if (!pendingEntry) { setError(t.notFound); setLoading(false); return; }
    let alive = true;
    void resolveEntryToSource(pendingEntry).then((href) => {
      if (!alive) return;
      if (href) setResolvedHref(href);
      else { setError(t.notFound); setLoading(false); }
    });
    return () => { alive = false; };
  }, [isPending, pendingEntry]);

  useEffect(() => {
    setData(null);
    setEpisodes4up([]);
    setEpisodes3rb([]);
    setMerged(null);
    setError(null);
    setLoading(true);
    setSeasonLabel(null);
    setFallbackSynopsis("");
  }, [animeHref]);

  // Focus, resume and polling share one refresh; late callbacks from a page
  // that lost focus cannot put cached episodes back over the active page.
  useFocusEffect(useCallback(() => {
    if (!animeHref) return;
    let active = true;
    let running: Promise<void> | null = null;
    const refresh = (forceRefresh = false): Promise<void> => {
      if (running) return running;
      running = (async () => {
        let updated = false;
        const apply = (fresh: Awaited<ReturnType<typeof fetchEpisodes>>) => {
          if (!active || !fresh?.success || !fresh.data.episodes.length) return;
          setData(fresh.data);
          if (fresh.data.episodes4up?.length) setEpisodes4up(fresh.data.episodes4up);
          if (fresh.data.merged) setMerged(fresh.data.merged);
          setError(null);
          setLoading(false);
        };
        try {
          const res = await fetchEpisodes(animeHref, (fresh) => { updated = true; apply(fresh); }, { forceRefresh });
          if (!active) return;
          if (!updated) apply(res);
          if (animeHref.startsWith("https://www.stardima.com/")) return;
          const title = res.data.title;
          const applyUp4 = (enrich: Awaited<ReturnType<typeof fetchEpisodesUp4>>) => {
            if (!active) return;
            if (enrich.merged) setMerged(enrich.merged);
            if (enrich.episodes4up.length) setEpisodes4up(enrich.episodes4up);
          };
          const apply3rb = (episodes: Episode[]) => { if (active && episodes.length) setEpisodes3rb(episodes); };
          let up4Updated = false;
          let a3rbUpdated = false;
          await Promise.all([
            fetchEpisodesUp4(animeHref, title, { forceRefresh: forceRefresh && !isAnime4upUrl(animeHref), onUpdated: (fresh) => { up4Updated = true; applyUp4(fresh); } })
              .then((cached) => { if (!up4Updated) applyUp4(cached); }).catch(() => {}),
            /anime3rb\.com/i.test(animeHref) ? Promise.resolve() :
              fetchAnime3rbEpisodes(title, { forceRefresh, onUpdated: (fresh) => { a3rbUpdated = true; apply3rb(fresh); } })
                .then((cached) => { if (!a3rbUpdated) apply3rb(cached); }).catch(() => {}),
          ]);
        } catch (e: any) {
          if (active && !dataRef.current) setError(e.message ?? t.failedToLoad);
        } finally {
          if (active) { setLoading(false); setRefreshing(false); }
        }
      })().finally(() => { running = null; });
      return running;
    };
    refreshDetailRef.current = refresh;
    void refresh();
    const timer = setInterval(() => { if (AppState.currentState === "active") void refresh(); }, 60_000);
    const sub = AppState.addEventListener("change", (state) => { if (state === "active") void refresh(); });
    return () => { active = false; clearInterval(timer); sub.remove(); refreshDetailRef.current = async () => {}; };
  }, [animeHref]));

  // Re-check on focus and whenever local/cloud favorites change. Cloud hydration
  // happens asynchronously after sign-in, so a one-time mount check can race it
  // and leave an already-favorited anime showing an empty heart.
  useFocusEffect(useCallback(() => {
    if (!animeHref) return;
    let active = true;
    const refresh = () => {
      favoriteListOf(animeHref).then((list) => {
        if (active) setBookmarkList(list);
      });
    };
    refresh();
    const unsubscribe = subscribeFavorites(refresh);
    return () => { active = false; unsubscribe(); };
  }, [animeHref]));

  // Resolve the lightweight MyAnimeList score for the header badge once the
  // title is known, and prefetch the slower full facts so the Info tab is
  // ready (or already in flight — fetchAnimeMal de-dupes) when it's opened.
  useEffect(() => {
    if (!data?.title) return;
    setMalScore(peekMalRating(data.title) ?? null);
    let cancelled = false;
    fetchAnimeMal(data.title).then((m) => { if (!cancelled) setMalScore(m.score); });
    void fetchAnimeInfo(data.title);
    return () => { cancelled = true; };
  }, [data?.title]);

  // Anime → manga bridge ("continue from chapter N"). Runs after the page is
  // up; a first-ever lookup for a season asks the AI once for everyone.
  const [bridge, setBridge] = useState<BridgeInfo | null>(null);
  const [bridgeTick, setBridgeTick] = useState(0);
  useEffect(() => {
    if (!data?.title) return;
    let cancelled = false;
    const season = seasonNum(data.title) || seasonNum(animeHref) || 0;
    const alt = slugToTitle(animeHref);
    const timer = setTimeout(() => {
      void getMangaBridge({
        animeTitle: data.title,
        altTitle: alt && alt.toLowerCase() !== data.title.toLowerCase() ? alt : undefined,
        season,
        totalEpisodes: data.totalEpisodes || null,
        refresh: bridgeTick > 0,
      }).then((info) => { if (!cancelled) setBridge(info); });
    }, bridgeTick > 0 ? 0 : 700);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [data?.title, animeHref, data?.totalEpisodes, bridgeTick]);

  const sourceSynopsisEmpty = !synopsisForDisplay(data?.synopsis ?? "");
  useEffect(() => {
    if (!data?.title) return;
    let cancelled = false;
    void fetchSeasonInfo(data.title, animeHref).then(async (info) => {
      if (cancelled || !info) return;
      setSeasonLabel(seasonLabelAr(info.season, info.part));
      if (!sourceSynopsisEmpty || !info.description) return;
      const ar = await translateToArabic(info.description).catch(() => "");
      // translateToArabic hands back the English on failure — show Arabic only.
      if (!cancelled && /[؀-ۿ]/.test(ar)) setFallbackSynopsis(ar);
    });
    return () => { cancelled = true; };
  }, [data?.title, animeHref, sourceSynopsisEmpty]);

  // Related + "you may like": one static GET of the Witanime anime page (that
  // page itself when opened from Witanime, else resolved by a season-aware
  // title match) yields both rails. Related shows the site's own "ذات صلة"
  // cards — direct links, no guessing. Only when that rail is empty do we fall
  // back to the AniList relation graph. Runs after the UI is showing.
  useEffect(() => {
    if (!data?.title) return;
    let cancelled = false;
    setRelationsLoading(true);
    setMayLikeLoading(true);
    (async () => {
      if (animeHref.startsWith("https://www.stardima.com/")) {
        setRelationsLoading(false);
        setMayLikeLoading(false);
        return;
      }
      const sections = await fetchWitanimeSections(animeHref, data.title).catch(() => null);
      if (cancelled) return;
      setMayLike(sections?.mayLike ?? []);
      setMayLikeLoading(false);
      if (sections?.related?.length) {
        setRelations(sections.related.map((card) => ({ source: "wit" as const, card })));
        setRelationsLoading(false);
        return;
      }
      const entries = await fetchAnimeRelations(data.title, animeHref).catch(() => []);
      if (cancelled) return;
      setRelations(entries.map((entry) => ({ source: "anilist" as const, entry })));
      setRelationsLoading(false);
    })();
    return () => { cancelled = true; };
  }, [data?.title, animeHref]);

  // Refresh watched flags when the screen regains focus (e.g. after watching).
  useFocusEffect(useCallback(() => {
    let active = true;
    const refresh = () => { void getCompletedSets().then((s) => { if (active) { setCompleted(s); setSetsLoaded(true); } }); };
    refresh();
    const unsubscribe = subscribeHistory(refresh);
    return () => { active = false; unsubscribe(); };
  }, []));

  // The two cross-source lists (anime4up + anime3rb) are resolved by TITLE, so a
  // fuzzy match can land on the WRONG entry — a split-cour or continuous-numbered
  // listing whose episodes are numbered 13–24 instead of 1–12. Merging that by
  // number doubled the count (a 12-episode anime suddenly showed 24). Only trust
  // a secondary source when it OVERLAPS the opened page's own episode numbers;
  // zero overlap means it resolved to a different anime/season, so drop it. When
  // the page's own list is empty (primary scrape failed) we keep the secondaries
  // — they're the only data we have to validate against.
  const trusted = useMemo(
    () => trustedSources(data?.episodes ?? [], episodes4up, episodes3rb),
    [data?.episodes, episodes4up, episodes3rb],
  );

  // Record this anime's completion state — the data behind the poster-card
  // badges (lib/completion) and the profile's "completed" stat. Recomputed
  // whenever the merged episode list or the watched-set changes, so watching the
  // last available episode flips the badge on, and a newly-aired episode flips it
  // back off. "finished" is gated on the series no longer airing, so a still-
  // running show's latest episode reads as "caught up" rather than "completed".
  // Derive the last episode number + whether it's been watched. Memoized so the
  // recording effect below depends only on these PRIMITIVES — not the `completed`
  // object (which gets a new reference on every focus) — so toggling any
  // non-final episode no longer re-fires the AniList airing check.
  const { maxNum, caughtUp, lastTracked } = useMemo(() => {
    if (!data) return { maxNum: 0, caughtUp: false, lastTracked: false };
    const all = [...data.episodes, ...trusted.up4, ...trusted.a3rb];
    let mx = 0;
    let hasNum = false;
    for (const e of all) {
      if (e.number != null && e.number > mx) { mx = e.number; hasNum = true; }
    }
    if (!hasNum) return { maxNum: 0, caughtUp: false, lastTracked: false };
    const lastHrefs = all.filter((e) => e.number === mx).map((e) => e.href);
    const last = { hrefs: lastHrefs, epNum: mx, animeTitle: data.title };
    return { maxNum: mx, caughtUp: isEpisodeWatched(completed, last), lastTracked: isEpisodeTracked(completed, last) };
  }, [data, trusted, completed]);

  useEffect(() => {
    if (!data || !animeHref || maxNum === 0 || !setsLoaded) return;
    void recordAnimeCompletion({ hrefs: [animeHref, merged?.anime4up], titles: [data.title], lastEpNum: maxNum, caughtUp, lastTracked }).catch(() => {});
  }, [data?.title, animeHref, merged?.anime4up, maxNum, caughtUp, lastTracked, setsLoaded]);

  const handleToggleWatched = useCallback(async (ep: GridEpisode) => {
    // Use whichever source href exists so source-only episodes (no witanime
    // href) can still be toggled — and store under that same href so the
    // marker matches on the next render. The episode number rides along so the
    // flag bridges to the other sources too.
    const primary = ep.href || ep.href4up || ep.href3rb;
    if (!data || !primary) return;
    await toggleWatched(primary, {
      hrefs: [ep.href, ep.href4up, ep.href3rb],
      episodeTitle: ep.title || `${t.episode} ${ep.number}`,
      animeTitle: data.title,
      animeHref,
      image: data.poster,
      epNum: ep.number ?? undefined,
    });
    // Re-read the index so both the href and per-title number sets reflect the
    // toggle (a cross-source episode has no href in this page to flip locally).
    getCompletedSets().then(setCompleted);
  }, [data, animeHref]);

  // Tapping the heart: if not saved, open the picker so the user chooses Watching vs Planned.
  // If already saved, remove from list.
  const toggleBookmark = useCallback(async () => {
    if (!data || !animeHref) return;
    if (bookmarked) {
      await removeFavorite(animeHref);
      setBookmarkList(null);
    } else {
      setPickerOpen(true);
    }
  }, [data, animeHref, bookmarked]);

  const saveToList = useCallback(async (list: FavoriteList) => {
    if (!data || !animeHref) return;
    const ok = await addFavorite({ title: data.title, href: animeHref, image: data.poster, list });
    if (ok) setBookmarkList(list);
    setPickerOpen(false);
  }, [data, animeHref]);

  // "I've finished this" — for anime watched before the app / elsewhere. Saved
  // to the account (anime_completion) and hides the anime from Continue Watching.
  const completion = useAnimeCompletion([animeHref, merged?.anime4up], [data?.title]);
  const isCompleted = !!completion?.finished;
  const isMarked = !!completion?.marked;
  const toggleCompleted = useCallback(() => {
    if (!data || !animeHref) return;
    const flash = (msg: string) => {
      setCompletedToast(msg);
      if (completedToastTimer.current) clearTimeout(completedToastTimer.current);
      completedToastTimer.current = setTimeout(() => setCompletedToast(null), 1800);
    };
    // Finished through watch history, not by hand: nothing to undo here.
    if (isCompleted && !isMarked) { flash(t.completedFromHistory); return; }
    const marked = !isMarked;
    flash(marked ? t.markedCompleted : t.unmarkedCompleted);
    void setAnimeMarkedCompleted({
      hrefs: [animeHref, merged?.anime4up],
      titles: [data.title],
      image: data.poster,
      lastEpNum: maxNum,
      marked,
      caughtUp,
      lastTracked,
    }).catch(() => {});
  }, [data, animeHref, merged?.anime4up, isCompleted, isMarked, maxNum, caughtUp, lastTracked]);
  useEffect(() => () => { if (completedToastTimer.current) clearTimeout(completedToastTimer.current); }, []);

  // Long-press the title to copy it instantly — no manual text selection.
  const copyTitle = useCallback(() => {
    if (!data?.title) return;
    Clipboard.setString(data.title);
    setTitleCopied(true);
    setTimeout(() => setTitleCopied(false), 1500);
  }, [data?.title]);

  // Pull-to-refresh: re-scrape the page, its anime4up enrichment, and retry the
  // MAL rating (handy when a transient Jikan/CF blip left it without a score).
  const reload = useCallback(async () => {
    if (!animeHref) return;
    setRefreshing(true);
    try { await refreshDetailRef.current(true); }
    finally { setRefreshing(false); }
    if (data?.title) void fetchAnimeMal(data.title).then((m) => setMalScore(m.score)).catch(() => {});
  }, [animeHref, data?.title]);

  // Home hero "Watch now" opens this page with play=1: start the first playable
  // episode as soon as the list is in, exactly like the bottom play button.
  // Fires once; Back from the player returns here instead of replaying.
  const autoPlayed = useRef(false);
  useEffect(() => {
    if (play !== "1" || autoPlayed.current) return;
    const href = data?.episodes.find((e) => e.href)?.href;
    if (!href) return;
    autoPlayed.current = true;
    router.setParams({ play: undefined });
    router.push(`/watch/${encodeURIComponent(href)}`);
  }, [play, data]);

  // Content filter: hidden / Safe-mode-flagged art stays blurred until tapped.
  const target = { title: data?.title || pendingEntry?.title || "", href: animeHref,
    image: data?.poster || pendingEntry?.image, titleEnglish: pendingEntry?.titleEnglish, anilistId: pendingEntry?.anilistId };
  const suppressed = useSuppressed(target);
  const safety = useContentState(data?.title);
  const contentState = suppressed ? "hidden" : safety;
  const artCovered = contentState !== "ok";
  // Detail poster loads the ORIGINAL file (full quality, also in the zoom
  // viewer); if the original fails, fall back to the sized Photon copy.
  const [origFailed, setOrigFailed] = useState(false);
  useEffect(() => setOrigFailed(false), [data?.poster]);
  const heroPosterUri = origFailed ? posterUrl(data?.poster, POSTER_W) : originalImageUrl(data?.poster) ?? posterUrl(data?.poster, POSTER_W);

  if (loading) return <DetailSkeleton poster={suppressed ? undefined : pendingEntry?.image} />;

  if (error || !data) {
    return (
      <View style={[ss.root, ss.center]}>
        <View style={ss.errorCircle}>
          <Ionicons name="alert" size={28} color={C.accent} />
        </View>
        <Text style={ss.errorMsg}>{error ?? t.notFound}</Text>
        <Pressable onPress={() => router.back()} style={ss.btnPrimary}>
          <Text style={ss.btnPrimaryText}>{t.goBack}</Text>
        </Pressable>
      </View>
    );
  }

  const firstPlayable = data.episodes.find((e) => e.href);
  const sourceSynopsis = synopsisForDisplay(data.synopsis);
  const synopsis = sourceSynopsis || fallbackSynopsis;
  const tabs: { key: TabKey; label: string; count?: number }[] = [
    { key: "episodes", label: t.tabEpisodes, count: data.totalEpisodes },
    { key: "related", label: t.tabRelated, count: relationsLoading ? undefined : relations.length },
    { key: "maylike", label: t.mayLikeTab, count: mayLikeLoading ? undefined : mayLike.length },
    { key: "info", label: t.tabInfo },
  ];

  return (
    <View style={ss.root}>
      <ScrollView
        ref={detailScrollRef}
        showsVerticalScrollIndicator={false}
        onScroll={onDetailScroll}
        scrollEventThrottle={16}
        refreshControl={
          <LogoRefreshControl
            refreshing={refreshing}
            onRefresh={reload}
            indicatorTop={insets.top + 64}
            tintColor={C.accent}
            colors={[C.accent]}
            progressBackgroundColor={C.void}
          />
        }
      >
        {/* ── Backdrop — a blurred wash of the art behind a centred poster ── */}
        <View style={ss.banner}>
          {!suppressed && (data.banner || data.poster) ? (
            <Image
              // Tiny source: it is blurred anyway, so decode cost stays trivial.
              source={{ uri: posterUrl(data.banner || data.poster, 180) }}
              style={ABSOLUTE_FILL}
              contentFit="cover"
              cachePolicy="memory-disk"
              blurRadius={artCovered ? 60 : 14}
              transition={200}
            />
          ) : null}
          <LinearGradient
            colors={["rgba(8,9,12,0.35)", "rgba(8,9,12,0.05)", "rgba(8,9,12,0.7)", C.void]}
            locations={[0, 0.4, 0.8, 1]}
            style={ABSOLUTE_FILL}
          />
        </View>

        {/* ── Hero — big centred poster, title and meta beneath ──────── */}
        <Rise style={[ss.hero, { marginTop: -(BANNER_H - insets.top - 72) }]}>
          <View style={ss.heroCenter}>
            {data.poster ? (
              <Pressable
                onLongPress={() => openContentActions(target)}
                onPress={() => {
                  if (contentState === "adult") revealAnime(data.title);
                  else if (contentState === "hidden") openContentActions(target);
                  else setPosterOpen(true);
                }}
                style={({ pressed }) => [ss.heroPosterPressable, pressed && { opacity: 0.86 }]}
                accessibilityRole="imagebutton"
                accessibilityLabel={t.viewPoster}
              >
                {suppressed ? <View style={ss.heroPoster} /> : <Image
                  source={{ uri: heroPosterUri }}
                  style={ss.heroPoster}
                  priority="high"
                  onError={() => { if (!origFailed) setOrigFailed(true); }}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                  transition={200}
                  blurRadius={artCovered ? 45 : undefined}
                />}
                {!artCovered && isDubbedHref(animeHref) && <View pointerEvents="none" style={{ position: "absolute", top: 9, left: 9 }}><DubBadge /></View>}
                {artCovered ? (
                  <View style={ss.heroCover} pointerEvents="none">
                    <Ionicons name={contentState === "hidden" ? "eye-off" : "alert-circle"} size={28} color={C.white} />
                    <Text style={ss.heroCoverText}>
                      {contentState === "hidden" ? "مخفي — اضغط للخيارات" : "+18 محتوى حساس\nاضغط للعرض"}
                    </Text>
                  </View>
                ) : null}
                <View style={ss.posterExpandBadge} pointerEvents="none">
                  <Ionicons name="expand-outline" size={13} color={C.white} />
                </View>
              </Pressable>
            ) : (
              <View style={[ss.heroPoster, ss.heroPosterFallback]}>
                <Ionicons name="image-outline" size={26} color={C.textMuted} />
              </View>
            )}
            <Pressable onLongPress={copyTitle} delayLongPress={350} style={ss.titleWrap}>
              <Text style={ss.title}>{data.title}</Text>
            </Pressable>
            {titleCopied && (
              <View style={ss.copiedPill}>
                <Ionicons name="checkmark-circle" size={13} color={C.accent} />
                <Text style={ss.copiedText}>{t.titleCopied}</Text>
              </View>
            )}

            {/* Quick meta — MAL score · site rating · episode count */}
            <View style={ss.quickMeta}>
              {seasonLabel ? (
                <View style={[ss.metaPill, ss.seasonPill]}>
                  <Ionicons name="layers-outline" size={12} color={C.accent} />
                  <Text style={[ss.metaPillText, ss.seasonPillText]}>{seasonLabel}</Text>
                </View>
              ) : null}
              {isCompleted ? (
                <View style={[ss.metaPill, ss.completedPill]}>
                  <Ionicons name="checkmark-done" size={12} color={C.mint} />
                  <Text style={[ss.metaPillText, ss.completedPillText]}>{t.completedBadge}</Text>
                </View>
              ) : null}
              <MalBadge score={malScore} />
              {data.rating && (
                <View style={ss.ratingPill}>
                  <Ionicons name="star" size={12} color={C.gold} />
                  <Text style={ss.ratingText}>{data.rating}</Text>
                </View>
              )}
              {data.totalEpisodes > 0 && (
                <View style={ss.metaPill}>
                  <Ionicons name="film-outline" size={12} color={C.textSecondary} />
                  <Text style={ss.metaPillText}>{data.totalEpisodes} {t.episodesShort}</Text>
                </View>
              )}
            </View>
          </View>

          {/* Next-episode countdown — only shows for currently-airing anime */}
          <AiringCountdown title={data.title} lastEpisode={maxNum} />

          {/* Synopsis */}
          {shouldShowSynopsis(animeHref, synopsis) ? (
            <Pressable onPress={() => setSynopsisOpen((v) => !v)}>
              <Text style={ss.synopsis} numberOfLines={synopsisOpen ? undefined : 3}>
                {synopsis}
              </Text>
              <Text style={ss.readMore}>{synopsisOpen ? t.showLess : t.readMore}</Text>
              {!sourceSynopsis ? <Text style={ss.synopsisNote}>{t.autoTranslatedSynopsis}</Text> : null}
            </Pressable>
          ) : null}

          {/* All genre chips */}
          <View style={ss.chipRow}>
            {data.genres.map((g, i) => (
              <View key={i} style={ss.chip}>
                <Text style={ss.chipText}>{g}</Text>
              </View>
            ))}
          </View>

          {/* Continue the story in the source manga */}
          {bridge && bridgeIsShowable(bridge.payload) && (
            <MangaBridgeCard
              key={bridge.key + bridge.votes.length + (bridge.mine ?? "")}
              info={bridge}
              animeTitle={data.title}
              onVoted={() => setBridgeTick((n) => n + 1)}
            />
          )}
        </Rise>

        {/* ── Glow divider ──────────────────── */}
        <View style={ss.glowLine} />

        {/* ── Tab Bar ───────────────────────── */}
        <Glass radius={R.pill} style={ss.tabBar}>
          {tabs.map((tab) => {
            const active = activeTab === tab.key;
            return (
              <Pressable
                key={tab.key}
                onPress={() => setActiveTab(tab.key)}
                style={[ss.tabItem, active && ss.tabItemActive]}
              >
                <Text style={[ss.tabText, active && ss.tabTextActive]} numberOfLines={1}>{tab.label}</Text>
                {tab.count != null && (
                  <View style={[ss.tabCount, active && ss.tabCountActive]}>
                    <Text style={[ss.tabCountText, active && ss.tabCountTextActive]}>{tab.count}</Text>
                  </View>
                )}
              </Pressable>
            );
          })}
        </Glass>

        {/* ── Tab Content ───────────────────── */}
        <View
          style={ss.tabContent}
          onLayout={(event) => { tabContentYRef.current = event.nativeEvent.layout.y; }}
        >
          {activeTab === "episodes" && (
            <EpisodesTab
              episodes={data.episodes}
              episodes4up={trusted.up4}
              episodes3rb={trusted.a3rb}
              merged={merged}
              poster={data.poster}
              completed={completed}
              onToggleWatched={handleToggleWatched}
              animeHref={animeHref}
              animeTitle={data.title}
              onJumpToOffset={scrollToEpisodeOffset}
              scrollBus={scrollBus}
              tabTopRef={tabContentYRef}
            />
          )}
          {activeTab === "related" && <RelatedTab items={relations} loading={relationsLoading} />}
          {activeTab === "maylike" && <MayLikeTab items={mayLike} loading={mayLikeLoading} />}
          {activeTab === "info" && <InfoTab data={data} isMainSource={isMainSource} />}
        </View>
      </ScrollView>

      {/* Header scrim — fades in once the banner scrolls away so the status bar
          and the floating buttons never sit on top of posters/text. */}
      <Animated.View pointerEvents="none" style={[ss.headerScrim, { height: insets.top + 64, opacity: headerScrim }]}>
        <LinearGradient colors={[C.void, C.void, "rgba(8,9,12,0)"]} locations={[0, 0.62, 1]} style={ABSOLUTE_FILL} />
      </Animated.View>

      {/* ── Floating top bar — back + menu ──── */}
      <View style={[ss.topBar, { top: insets.top + 8 }]}>
        <View style={ss.topBarGroup}>
          <GlassCircleBtn icon="menu" onPress={openSidebar} />
          <View style={{ width: 10 }} />
          <GlassCircleBtn
            icon="ellipsis-horizontal"
            label="إخفاء أو إبلاغ"
            onPress={() => openContentActions(target)}
          />
        </View>
        <GlassCircleBtn icon="chevron-forward" onPress={() => router.back()} />
      </View>

      {completedToast && (
        <View pointerEvents="none" style={[ss.completedToastWrap, { bottom: insets.bottom + 84 }]}>
          <View style={ss.completedToastPill}>
            <Ionicons name="checkmark-done" size={14} color={C.mint} style={ss.completedToastIcon} />
            <Text style={ss.completedToastText}>{completedToast}</Text>
          </View>
        </View>
      )}

      {/* ── Floating action bar — playback is always one tap away ── */}
      <LiquidGlass preset="floatingTabBar" variant="clear" radius={30} tintColor="rgba(10,10,14,0.18)" legibilityFloor={0.3} edgeReflectionStrength={0.35} style={[ss.actionBar, { bottom: insets.bottom + 10 }]}>
        <Pressable
          style={ss.actionPlayWrap}
          onPress={() => firstPlayable?.href && router.push(`/watch/${encodeURIComponent(firstPlayable.href)}`)}
        >
           <LinearGradient colors={[C.accent, C.accent]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={ss.actionPlayGrad}>
            <Ionicons name="play" size={16} color={C.textOnAccent} />
            <Text style={ss.btnPrimaryText}>{t.watchNow}</Text>
          </LinearGradient>
        </Pressable>
        <Pressable style={ss.actionIcon} onPress={toggleBookmark}>
          <Ionicons name={bookmarked ? "heart" : "heart-outline"} size={20} color={bookmarked ? C.accent : C.text} />
        </Pressable>
        <Pressable
          style={[ss.actionIcon, isCompleted && ss.actionIconCompleted]}
          onPress={toggleCompleted}
          accessibilityRole="button"
          accessibilityState={{ checked: isCompleted }}
          accessibilityLabel={isMarked ? t.unmarkCompleted : t.markCompleted}
        >
          <Ionicons name={isCompleted ? "checkmark-done-circle" : "checkmark-done-circle-outline"} size={21} color={isCompleted ? C.mint : C.text} />
        </Pressable>
        <Pressable style={ss.actionIcon} onPress={() => setShareCardOpen(true)}>
          <Ionicons name="share-outline" size={19} color={C.text} />
        </Pressable>
      </LiquidGlass>

      {/* ── Add-to-list picker (slide-up sheet) ───────────────── */}
      {pickerOpen && (
        <ListPickerSheet title={data.title} onPick={saveToList} onClose={() => setPickerOpen(false)} />
      )}

      {/* Full-resolution poster viewer. The hardware back button and the
          visible top button both close the modal without leaving this anime. */}
      {data.poster && (
        <Modal
          visible={posterOpen}
          animationType="fade"
          presentationStyle="fullScreen"
          statusBarTranslucent
          onRequestClose={() => setPosterOpen(false)}
        >
          <View style={ss.posterViewer}>
            <LogoLoader style={ss.posterViewerLoader} size="large" color={C.accent} />
            {/* Pinch / drag / double-tap to zoom into the original-quality art. */}
            <ZoomableImage
              uri={origFailed ? posterUrl(data.poster, SW, 1200) : originalImageUrl(data.poster)}
              onError={() => { if (!origFailed) setOrigFailed(true); }}
              style={ss.posterViewerImage}
            />
            <LinearGradient
              colors={["rgba(0,0,0,0.78)", "rgba(0,0,0,0.22)", "transparent"]}
              style={ss.posterViewerTopGradient}
              pointerEvents="none"
            />
            <Pressable
              onPress={() => setPosterOpen(false)}
              style={[ss.posterViewerBack, { top: insets.top + 10 }]}
              accessibilityRole="button"
              accessibilityLabel={t.back}
            >
              <Ionicons name="chevron-back" size={21} color={C.white} />
              <Text style={ss.posterViewerBackText}>{t.back}</Text>
            </Pressable>
            <Text style={[ss.posterViewerTitle, { bottom: insets.bottom + 18 }]} numberOfLines={2}>
              {data.title}
            </Text>
          </View>
        </Modal>
      )}

      {/* Share card — screenshot-able card; Share uses RN core, no native dep. */}
      <ShareCard
        visible={shareCardOpen}
        onClose={() => setShareCardOpen(false)}
        anime={{
          title: data.title,
          poster: data.poster,
          banner: data.banner,
          score: malScore != null ? String(malScore) : data.rating,
          genres: data.genres,
          episodes: data.totalEpisodes,
        }}
      />
    </View>
  );
}

/* ── Add-to-list bottom sheet ────────────────── */

function ListPickerSheet({ title, onPick, onClose }: { title: string; onPick: (list: FavoriteList) => void; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const translateY = useRef(new Animated.Value(reduced ? 0 : 520)).current;
  const backdrop = useRef(new Animated.Value(reduced ? 1 : 0)).current;

  useEffect(() => {
    if (reduced) return;
    Animated.parallel([
      Animated.timing(translateY, { toValue: 0, duration: 300, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
      Animated.timing(backdrop, { toValue: 1, duration: 200, useNativeDriver: true }),
    ]).start();
  }, []);

  const animateClose = () => {
    if (reduced) { onClose(); return; }
    Animated.parallel([
      Animated.timing(translateY, { toValue: 520, duration: 220, easing: Easing.in(Easing.cubic), useNativeDriver: true }),
      Animated.timing(backdrop, { toValue: 0, duration: 200, useNativeDriver: true }),
    ]).start(({ finished }) => { if (finished) onClose(); });
  };

  return (
    <Modal transparent visible animationType="none" onRequestClose={animateClose}>
      <View style={{ flex: 1 }}>
        <Pressable style={ABSOLUTE_FILL} onPress={animateClose}>
          <Animated.View style={[ABSOLUTE_FILL, ss.sheetBackdrop, { opacity: backdrop }]} />
        </Pressable>
        <View style={ss.sheetAnchor} pointerEvents="box-none">
          <Animated.View
            style={[ss.sheetPanel, { paddingBottom: insets.bottom + 16, transform: [{ translateY }] }]}
            onStartShouldSetResponder={() => true}
          >
            <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: 10 }}>
            <View style={ss.sheetGrabber} />
            <Text style={ss.pickerTitle}>{t.addToList}</Text>
            <Text style={ss.pickerSub}>{t.saveWhere(title)}</Text>

            <Pressable style={ss.pickerOption} onPress={() => onPick("watching")}>
              <View style={[ss.pickerIcon, { backgroundColor: C.accent + "22" }]}>
                <Ionicons name="play-circle" size={22} color={C.accent} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={ss.pickerOptTitle}>{t.currentlyWatching}</Text>
                <Text style={ss.pickerOptSub}>{t.watchingDesc}</Text>
              </View>
              <Ionicons name={I18nManager.isRTL ? "chevron-back" : "chevron-forward"} size={18} color={C.textMuted} />
            </Pressable>

            <Pressable style={ss.pickerOption} onPress={() => onPick("planned")}>
              <View style={[ss.pickerIcon, { backgroundColor: C.accent + "22" }]}>
                <Ionicons name="bookmark" size={20} color={C.accent} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={ss.pickerOptTitle}>{t.planToWatch}</Text>
                <Text style={ss.pickerOptSub}>{t.plannedDesc}</Text>
              </View>
              <Ionicons name={I18nManager.isRTL ? "chevron-back" : "chevron-forward"} size={18} color={C.textMuted} />
            </Pressable>

            <Pressable style={ss.pickerCancel} onPress={animateClose}>
              <Text style={ss.pickerCancelText}>{t.cancel}</Text>
            </Pressable>
            </ScrollView>
          </Animated.View>
        </View>
      </View>
    </Modal>
  );
}

function GlassCircleBtn({ icon, color = C.text, onPress, label }: { icon: string; color?: string; onPress?: () => void; label?: string }) {
  return (
    <Pressable onPress={onPress} hitSlop={6} accessibilityRole="button" accessibilityLabel={label ?? (icon === "menu" ? t.menu : t.back)}>
      <LiquidGlass preset="compactControl" radius={23} interactive style={ss.glassCircle}>
        <Ionicons name={icon as any} size={20} color={color} />
      </LiquidGlass>
    </Pressable>
  );
}

/* ── Cross-source trust guard ───────────────── */
// anime4up + anime3rb episode lists are resolved by TITLE, so a fuzzy match can
// land on a different anime/season whose episodes are numbered disjointly (e.g.
// a split-cour entry numbered 13–24 instead of 1–12). Unioning that by number
// doubled the episode count.
//
// A zero-overlap secondary clearly resolved to the wrong entry, so it's dropped.
// But a PARTIAL-overlap secondary is just as wrong: a title like "Dr. Stone:
// Science Future Part 3" resolves on the other sites to the CONTINUOUS-numbered
// full-series listing, which shares the anchor's numbers (passing a simple
// overlap test) yet also carries dozens of episodes from the OTHER parts/cours.
// Appended, those inflate the count well past the part's real episode list.
//
// So a secondary is clamped to the anchor's own episode-number RANGE — keeping
// gap-fills (a number missing from witanime but inside its range) while dropping
// any cross-part block that falls outside it. The lookahead past the max is 0:
// allowing even one episode beyond the anchor let the continuous-numbered
// full-series listing append the NEXT part's episode 1 (numbered max+1), so the
// detail page still showed one foreign episode. The home "new episodes" feed
// surfaces genuinely-newer episodes separately. When the page's own list is
// empty (the primary scrape failed) the secondaries are the only data we have,
// so they're kept as-is.
const NEWER_EP_LOOKAHEAD = 0;

function trustedSources(
  anchor: Episode[],
  up4: Episode[],
  a3rb: Episode[],
): { up4: Episode[]; a3rb: Episode[] } {
  const anchorNums = new Set<number>();
  for (const e of anchor) if (e.number != null) anchorNums.add(e.number);
  if (anchorNums.size === 0) return { up4, a3rb };
  let min = Infinity;
  let max = -Infinity;
  for (const n of anchorNums) {
    if (n < min) min = n;
    if (n > max) max = n;
  }
  const ceil = max + NEWER_EP_LOOKAHEAD;
  const clamp = (list: Episode[]) => {
    // Must share at least one number (zero overlap = wrong entry entirely)…
    let overlaps = false;
    for (const e of list) if (e.number != null && anchorNums.has(e.number)) { overlaps = true; break; }
    if (!overlaps) return [];
    // …then keep only episodes within the anchor's own range (+ newest lookahead),
    // so a continuous-numbered cross-part listing can't append foreign episodes.
    return list.filter((e) => e.number != null && e.number >= min && e.number <= ceil);
  };
  return { up4: clamp(up4), a3rb: clamp(a3rb) };
}

/* ── Tab: Episodes ──────────────────────────── */

type ScrollBus = { y: () => number; emit: (y: number) => void; subscribe: (fn: (y: number) => void) => () => void };
function makeScrollBus(): ScrollBus {
  let last = 0;
  const subs = new Set<(y: number) => void>();
  return {
    y: () => last,
    emit: (y) => { last = y; subs.forEach((fn) => fn(y)); },
    subscribe: (fn) => { subs.add(fn); return () => { subs.delete(fn); }; },
  };
}

function EpisodesTab({
  episodes,
  episodes4up,
  episodes3rb,
  merged,
  poster,
  completed,
  onToggleWatched,
  animeHref,
  animeTitle,
  onJumpToOffset,
  scrollBus,
  tabTopRef,
}: {
  episodes: AnimeDetail["episodes"];
  episodes4up: Episode[];
  episodes3rb: Episode[];
  merged: { anime4up: string } | null;
  poster: string;
  completed: CompletedSets;
  onToggleWatched: (ep: GridEpisode) => void;
  animeHref: string;
  animeTitle: string;
  onJumpToOffset: (offset: number) => void;
  scrollBus: ScrollBus;
  /** Y of the tab content inside the page ScrollView. */
  tabTopRef: { current: number };
}) {
  const [sortDesc, setSortDesc] = useState(true); // true = newest first
  // Filler/canon data (animefillerlist / MAL) + the canon-only preference.
  const [filler, setFiller] = useState<FillerData | null>(() => peekFillerData(animeTitle) ?? null);
  const [canonOnly, setCanonOnly] = useState(false);
  useEffect(() => {
    let alive = true;
    getSkipFiller().then((v) => { if (alive) setCanonOnly(v); });
    if (animeTitle) {
      getFillerData({ title: animeTitle, href: animeHref }).then((d) => { if (alive) setFiller(d); });
    }
    return () => { alive = false; };
  }, [animeTitle, animeHref]);
  const toggleCanonOnly = useCallback(() => {
    setCanonOnly((v) => {
      void setSkipFiller(!v);
      return !v;
    });
  }, []);
  const [episodeQuery, setEpisodeQuery] = useState("");
  const [jumpError, setJumpError] = useState(false);
  const [highlightedEpisode, setHighlightedEpisode] = useState<number | null>(null);
  const gridYRef = useRef(0);
  // Live per-episode download state, keyed by the episode's primary href, so each
  // grid card can show idle / progress / done and trigger an offline save.
  const [downloads, setDownloads] = useState<Record<string, { status: DownloadStatus; progress: number }>>({});
  const [dlPicker, setDlPicker] = useState<DownloadMeta | null>(null);
  useEffect(() => {
    const sync = () => getDownloads().then((list) => {
      const m: Record<string, { status: DownloadStatus; progress: number }> = {};
      for (const d of list) m[d.episodeHref] = { status: d.status, progress: d.progress };
      setDownloads(m);
    });
    sync();
    return subscribeDownloads(sync);
  }, []);

  const onDownloadEp = useCallback((ep: GridEpisode) => {
    const primary = ep.href || ep.href4up || ep.href3rb;
    if (!primary) return;
    setDlPicker({
      animeTitle,
      episodeTitle: ep.title || `${t.episode} ${ep.number}`,
      epNum: ep.number ?? null,
      image: poster,
      animeHref,
      episodeHref: primary,
      url4up: ep.href4up || undefined,
      url3rb: ep.href3rb || undefined,
    });
  }, [animeTitle, poster, animeHref]);


  // Union the episode lists across ALL THREE sources, keyed by episode number,
  // so the grid is as complete as the *most up-to-date* source — not just
  // witanime. witanime frequently lags a week behind and anime4up paginates, so
  // an episode that only exists on anime4up or anime3rb still shows up and stays
  // playable (the watch screen layers each source's servers on the href). For
  // an episode present in several sources, witanime's data wins (richer
  // hrefs/screenshots); the others fill the gaps and contribute newer episodes.
  const mergedEps = useMemo(() => {
    const byNum = new Map<number, GridEpisode>();
    const ensure = (num: number, seed: Partial<GridEpisode>): GridEpisode => {
      let g = byNum.get(num);
      if (!g) {
        g = {
          title: seed.title || `${t.episode} ${num}`,
          number: num,
          type: seed.type || "",
          screenshot: seed.screenshot || "",
          href: null,
          href4up: null,
          href3rb: null,
        };
        byNum.set(num, g);
      }
      return g;
    };
    for (const ep of episodes) {
      const g = ensure(ep.number, ep);
      g.href = ep.href ?? g.href;
      g.title = ep.title || g.title;
      if (ep.type) g.type = ep.type;
      if (ep.screenshot) g.screenshot = ep.screenshot;
    }
    for (const e of episodes4up) {
      const g = ensure(e.number, e);
      g.href4up = e.href || g.href4up;
      if (!g.screenshot && e.screenshot) g.screenshot = e.screenshot;
    }
    for (const e of episodes3rb) {
      const g = ensure(e.number, e);
      g.href3rb = e.href || g.href3rb;
      if (!g.screenshot && e.screenshot) g.screenshot = e.screenshot;
    }
    return Array.from(byNum.values());
  }, [episodes, episodes4up, episodes3rb]);

  const fillerSummary = useMemo(
    () => (filler ? summarizeFiller(filler.kinds, mergedEps.map((e) => e.number ?? 0)) : null),
    [filler, mergedEps],
  );
  // Canon-only hides skippable episodes (filler/recap) from the grid AND from
  // next/prev, so playing through the grid never lands on filler.
  const hideFiller = canonOnly && !!fillerSummary && fillerSummary.fillerCount > 0;
  const shownEps = useMemo(
    () => (hideFiller && filler ? mergedEps.filter((e) => !isSkippable(filler.kinds[e.number ?? -1])) : mergedEps),
    [hideFiller, filler, mergedEps],
  );

  const sorted = useMemo(() => [...shownEps].sort((a, b) => {
    const an = a.number ?? 0;
    const bn = b.number ?? 0;
    return sortDesc ? bn - an : an - bn;
  }), [shownEps, sortDesc]);

  // Highest episode number = the last available episode. Its card gets a
  // "finale" tag so the user can see which episode finishes the anime.
  const lastEpNum = useMemo(
    () => mergedEps.reduce((m, e) => Math.max(m, e.number ?? 0), 0),
    [mergedEps],
  );

  // Ascending order, computed once — used to derive prev/next for the watch
  // screen. Previously re-sorted inside every card's onPress handler.
  const byNum = useMemo(
    () => [...shownEps].sort((a, b) => (a.number ?? 0) - (b.number ?? 0)),
    [shownEps],
  );

  // The set of episode numbers watched for THIS anime (cross-source), resolved
  // ONCE here instead of re-deriving the anime's title key (NFKD + regex) inside
  // every one of the 80 grid cards on every render. Cards then do a plain Set
  // lookup. This is the hot path the watched-state change made expensive.
  const watchedNumbers = useMemo(
    () => completed.numbersByTitle.get(animeTitleKey(animeTitle)) ?? null,
    [completed, animeTitle],
  );

  useEffect(() => { setHighlightedEpisode(null); }, [sortDesc]);

  // ── Windowed grid ──
  // The grid lives inside the page ScrollView, so it can't be a FlatList. It
  // used to mount every card (or 80 per "show more" tap) — 1,000+ episodes
  // meant tens of thousands of views and a choppy scroll. Rows are a fixed
  // height, so we render only the rows near the viewport and stand in spacers
  // for the rest; every episode stays reachable by scrolling, no "show more".
  const { width: winW, height: winH } = useWindowDimensions();
  const cardW = Math.floor((winW - PAD * 2 - EP_GAP) / 2);
  const [rowH, setRowH] = useState(() => Math.round(cardW * 9 / 16) + 2 + EP_TITLE_H + EP_GAP);
  const totalRows = Math.ceil(sorted.length / 2);
  const [win, setWin] = useState<[number, number]>([0, Math.min(totalRows, EP_WIN_BLOCK * 2)]);
  const computeWindow = useCallback((y: number) => {
    const top = tabTopRef.current + gridYRef.current;
    const first = Math.floor((y - top) / rowH);
    const last = Math.ceil((y + winH - top) / rowH);
    const start = Math.max(0, Math.floor((first - EP_WIN_BLOCK) / EP_WIN_BLOCK) * EP_WIN_BLOCK);
    const end = Math.min(totalRows, Math.max(EP_WIN_BLOCK * 2, Math.ceil((last + EP_WIN_BLOCK) / EP_WIN_BLOCK) * EP_WIN_BLOCK));
    setWin((cur) => (cur[0] === start && cur[1] === end ? cur : [start, end]));
  }, [rowH, winH, totalRows]);
  useEffect(() => {
    computeWindow(scrollBus.y());
    return scrollBus.subscribe(computeWindow);
  }, [scrollBus, computeWindow]);

  const [winStart, winEnd] = win;
  const visibleRows = useMemo(() => {
    const rows: GridEpisode[][] = [];
    for (let r = winStart; r < winEnd; r++) {
      const row = sorted.slice(r * 2, r * 2 + 2);
      if (row.length) rows.push(row);
    }
    return rows;
  }, [sorted, winStart, winEnd]);
  const onMeasureCard = useCallback((h: number) => {
    const next = Math.round(h) + EP_GAP;
    setRowH((cur) => (Math.abs(cur - next) < 1 ? cur : next));
  }, []);

  const scrollToEpisodeIndex = useCallback((index: number) => {
    onJumpToOffset(gridYRef.current + Math.floor(index / 2) * rowH);
  }, [onJumpToOffset, rowH]);

  const jumpToEpisode = useCallback(() => {
    const normalized = episodeQuery
      .trim()
      .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
      .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)));
    const wanted = Number(normalized);
    const index = Number.isInteger(wanted) && wanted > 0
      ? sorted.findIndex((episode) => episode.number === wanted)
      : -1;
    if (index < 0) {
      setJumpError(true);
      setHighlightedEpisode(null);
      return;
    }
    Keyboard.dismiss();
    setJumpError(false);
    setHighlightedEpisode(wanted);
    scrollToEpisodeIndex(index);
  }, [episodeQuery, sorted, scrollToEpisodeIndex]);

  if (mergedEps.length === 0) {
    return (
      <View style={ss.emptyTab}>
        <Ionicons name="film-outline" size={40} color={C.textMuted} />
        <Text style={ss.emptyTabText}>{t.noEpisodes}</Text>
      </View>
    );
  }

  return (
    <>
      {/* Sort + source row */}
      <View style={ss.epToolbar}>
        <View style={ss.epToolbarLeft}>
          <Pressable
            onPress={() => setSortDesc(true)}
            style={[ss.sortChip, sortDesc && ss.sortChipActive]}
          >
            <Ionicons name="arrow-down" size={12} color={sortDesc ? C.textOnAccent : C.textSecondary} />
            <Text style={[ss.sortChipText, sortDesc && ss.sortChipTextActive]}>{t.sortNewest}</Text>
          </Pressable>
          <Pressable
            onPress={() => setSortDesc(false)}
            style={[ss.sortChip, !sortDesc && ss.sortChipActive]}
          >
            <Ionicons name="arrow-up" size={12} color={!sortDesc ? C.textOnAccent : C.textSecondary} />
            <Text style={[ss.sortChipText, !sortDesc && ss.sortChipTextActive]}>{t.sortOldest}</Text>
          </Pressable>
        </View>
        <Text style={ss.epCount}>{t.episodeCount(mergedEps.length)}</Text>
      </View>

      {fillerSummary && fillerSummary.fillerCount > 0 && (
        <View style={ss.fillerRow}>
          <Pressable
            onPress={toggleCanonOnly}
            style={[ss.sortChip, canonOnly && ss.canonChipActive]}
            accessibilityRole="switch"
            accessibilityState={{ checked: canonOnly }}
            accessibilityLabel={t.canonOnly}
          >
            <Ionicons name={canonOnly ? "checkmark-circle" : "cut-outline"} size={13} color={canonOnly ? C.textOnAccent : C.mint} />
            <Text style={[ss.sortChipText, canonOnly && ss.canonChipTextActive]}>{t.canonOnly}</Text>
          </Pressable>
          <View style={ss.fillerInfo}>
            <Text style={ss.fillerInfoText} numberOfLines={1}>
              {t.fillerSummary(fillerSummary.fillerCount)} · {t.fillerSaves(hoursSaved(fillerSummary.fillerCount))}
            </Text>
            <Text style={ss.fillerSourceText} numberOfLines={1}>
              {canonOnly ? t.canonOnlyOn : filler?.source === "afl" ? t.fillerSource : "MyAnimeList"}
            </Text>
          </View>
        </View>
      )}

      {merged && (
        <View style={ss.sourceBadge}>
          <Ionicons name="checkmark-circle" size={12} color={C.accent} />
          <Text style={ss.sourceBadgeText}>{t.bothSourcesMerged}</Text>
        </View>
      )}

      <View style={ss.episodeJumpRow}>
        <TextInput
          value={episodeQuery}
          onChangeText={(value) => { setEpisodeQuery(value); if (jumpError) setJumpError(false); }}
          onSubmitEditing={jumpToEpisode}
          keyboardType="number-pad"
          returnKeyType="go"
          placeholder={t.episodeJumpPlaceholder}
          placeholderTextColor={C.textMuted}
          selectionColor={C.accent}
          style={[ss.episodeJumpInput, jumpError && ss.episodeJumpInputError]}
          accessibilityLabel={t.episodeJumpPlaceholder}
        />
        <Pressable onPress={jumpToEpisode} style={ss.episodeJumpButton} accessibilityRole="button">
          <Ionicons name="locate" size={16} color={C.textOnAccent} />
          <Text style={ss.episodeJumpButtonText}>{t.goToEpisode}</Text>
        </Pressable>
      </View>
      {jumpError && <Text style={ss.episodeJumpError}>{t.episodeNotFound}</Text>}

      <Text style={ss.hint}>{t.tapToToggleWatched}</Text>

      {/* Episode grid: 2 columns for thumbnail cards */}
      <View
        style={{ height: Math.max(0, totalRows * rowH - EP_GAP) }}
        onLayout={(event) => { gridYRef.current = event.nativeEvent.layout.y; computeWindow(scrollBus.y()); }}
      >
       <View style={{ height: winStart * rowH }} />
       {visibleRows.map((row, ri) => (
        <View key={`r${winStart + ri}`} style={ss.epRow}>
        {row.map((ep, ci) => {
          const i = ri * 2 + ci;
          const primary = ep.href || ep.href4up || ep.href3rb || "";
          // Cheap per-card check: href set membership (any source) OR the
          // precomputed cross-source episode-number set. No NFKD per card.
          const watched =
            (!!ep.href && completed.hrefs.has(normHref(ep.href))) ||
            (!!ep.href4up && completed.hrefs.has(normHref(ep.href4up))) ||
            (!!ep.href3rb && completed.hrefs.has(normHref(ep.href3rb))) ||
            (ep.number != null && !!watchedNumbers?.has(ep.number));
          return (
            <EpisodeGridCard
              key={ep.number != null ? `n${ep.number}` : `i${winStart * 2 + i}`}
              ep={ep}
              width={cardW}
              kind={filler?.kinds[ep.number ?? -1]}
              watched={watched}
              highlighted={ep.number === highlightedEpisode}
              onMeasure={i === 0 ? onMeasureCard : undefined}
              isLast={mergedEps.length > 1 && ep.number === lastEpNum}
              poster={poster}
              animeHref={animeHref}
              animeTitle={animeTitle}
              byNum={byNum}
              onToggleWatched={onToggleWatched}
              dl={downloads[primary]}
              onDownload={onDownloadEp}
            />
          );
        })}
        </View>
       ))}
      </View>
      <DownloadPicker visible={!!dlPicker} meta={dlPicker} onClose={() => setDlPicker(null)} />
    </>
  );
}

/* ── Episode grid card (memoized) ───────────── */
// Memoized so toggling a "watched" flag (or the focus refetch of watched
// hrefs) only re-renders the single card whose state changed — not all 80
// cards in a long series. byNum is a stable reference from the parent.
type GridEpisode = Episode & { href4up: string | null; href3rb: string | null };

const EpisodeGridCard = memo(function EpisodeGridCard({
  ep,
  width,
  watched,
  highlighted,
  onMeasure,
  isLast,
  poster,
  animeHref,
  animeTitle,
  byNum,
  onToggleWatched,
  dl,
  onDownload,
  kind,
}: {
  ep: GridEpisode;
  watched: boolean;
  highlighted: boolean;
  width: number;
  /** Set on one card per window so the parent can learn the real row height. */
  onMeasure?: (height: number) => void;
  isLast: boolean;
  poster: string;
  animeHref: string;
  animeTitle: string;
  byNum: GridEpisode[];
  onToggleWatched: (ep: GridEpisode) => void;
  dl?: { status: DownloadStatus; progress: number };
  onDownload: (ep: GridEpisode) => void;
  /** Filler/canon classification (undefined = canon / unknown). */
  kind?: EpKind;
}) {
  const visibility = useContentState(animeTitle);
  const artBlur = visibility === "adult" ? 45 : undefined;
  const dlDone = dl?.status === "completed";
  const dlBusy = dl?.status === "downloading" || dl?.status === "resolving";
  const dlPct = Math.round((dl?.progress ?? 0) * 100);
  return (
    <Pressable
      disabled={!ep.href && !ep.href4up && !ep.href3rb}
      onPress={() => {
        // Pick the primary source: witanime first (richest page), then anime4up,
        // then anime3rb — so an episode missing from witanime still plays from
        // whichever source has it. Every source href + the episode number and
        // anime title ride along so the watch screen can layer the OTHER
        // sources' servers on top regardless of which one is primary.
        const primary = ep.href || ep.href4up || ep.href3rb;
        if (!primary) return;
        const up4IsPrimary = !ep.href && !!ep.href4up;
        // Derive next/prev by EPISODE NUMBER, not array index, so the
        // buttons stay correct regardless of the visible sort order.
        const sib = (e?: GridEpisode) => (e ? (e.href || e.href4up || e.href3rb || '') : '');
        const myIdx = byNum.findIndex((e) => (e.href || e.href4up || e.href3rb) === primary);
        const nextE = myIdx >= 0 ? sib(byNum[myIdx + 1]) : '';
        const prevE = myIdx >= 0 ? sib(byNum[myIdx - 1]) : '';
        // Defer the push one frame so the Pressable's pressed style (opacity +
        // scale) paints first — the watch screen's mount (video player + WebView
        // + server scrape) is heavy enough to otherwise swallow the tap feedback.
        requestAnimationFrame(() => router.push({
          pathname: `/watch/${encodeURIComponent(primary)}`,
          params: {
            url4up: up4IsPrimary ? '' : (ep.href4up || ''),
            url3rb: ep.href3rb || '',
            epNum: ep.number != null ? String(ep.number) : '',
            animeTitle: animeTitle || '',
            img: poster || '',
            nextEp: nextE,
            prevEp: prevE,
            anime: animeHref,
          },
        }));
      }}
      onLongPress={() => onToggleWatched(ep)}
      delayLongPress={300}
      onLayout={onMeasure ? (event) => onMeasure(event.nativeEvent.layout.height) : undefined}
      style={({ pressed }) => [
        ss.epCard,
        { width },
        highlighted && ss.epCardHighlighted,
        pressed && { opacity: 0.85, transform: [{ scale: 0.98 }] },
      ]}
    >
      <View style={[ss.epCardThumb, watched && ss.epCardThumbWatched]}>
        {visibility === "hidden" ? null : ep.screenshot ? (
          <Image source={{ uri: posterUrl(ep.screenshot, width) }} style={ABSOLUTE_FILL} contentFit="cover" cachePolicy="memory-disk" recyclingKey={ep.screenshot} transition={120} blurRadius={artBlur} />
        ) : poster ? (
          <Image source={{ uri: posterUrl(poster, width) }} style={ABSOLUTE_FILL} contentFit="cover" cachePolicy="memory-disk" recyclingKey={poster} transition={120} blurRadius={artBlur} />
        ) : null}
        {watched && <View style={ss.watchedDim} />}
        <LinearGradient
          colors={["transparent", "rgba(0,0,0,0.85)"]}
          style={ss.epCardGradient}
        />
        <View style={ss.epCardPlayBtn}>
          <Ionicons name={watched ? "checkmark" : "play"} size={14} color="#fff" />
        </View>
        <View style={ss.epCardNumBadge}>
          <Text style={ss.epCardNumText}>{String(ep.number ?? '?').padStart(2, '0')}</Text>
        </View>
        {isLast && (
          <View style={ss.latestBadge}>
            <Ionicons name="sparkles" size={9} color="#fff" />
            <Text style={ss.latestBadgeText} numberOfLines={1}>{t.latestEpBadge}</Text>
          </View>
        )}
        {watched && (
          <View style={ss.watchedBadge}>
            <Ionicons name="checkmark-circle" size={11} color="#fff" />
            <Text style={ss.watchedBadgeText}>{t.watchedBadge}</Text>
          </View>
        )}
        {(kind === "filler" || kind === "recap" || kind === "mixed") && !isLast && (
          <View style={[ss.fillerBadge, kind === "mixed" && ss.mixedBadge]}>
            <Text style={[ss.fillerBadgeText, kind === "mixed" && { color: C.textSecondary }]} numberOfLines={1}>
              {kind === "filler" ? t.fillerBadge : kind === "recap" ? t.recapBadge : t.mixedBadge}
            </Text>
          </View>
        )}
        {ep.href4up && !watched && (
          <View style={ss.epCardSourceBadge}>
            <Ionicons name="layers" size={10} color="#000" />
          </View>
        )}
        {/* Download button — top-left. Stops propagation so it never opens the
            player; shows idle / progress / done state. */}
        <Pressable
          onPress={() => { if (!dlBusy && !dlDone) onDownload(ep); else router.push("/downloads"); }}
          hitSlop={8}
          style={ss.epDownloadBtn}
        >
          {dl?.status === "downloading" ? (
            <Text style={ss.epDownloadPct}>{dlPct}%</Text>
          ) : (
            <Ionicons
              name={dlDone ? "checkmark-circle" : dlBusy ? "cloud-download" : "download-outline"}
              size={15}
              color={dlDone ? C.success : C.white}
            />
          )}
        </Pressable>
      </View>
      <Text style={[ss.epCardTitle, watched && { color: C.textMuted }]} numberOfLines={1}>
        {`${t.episode} ${ep.number ?? ''}`.trim()}
      </Text>
    </Pressable>
  );
});

/* ── Tab: Related (AniList) ─────────────────── */

// Card resolution (title → source page) lives in components/AniListPosterCard,
// shared with the home "مقترح لك" rail; its pure scoring is in lib/relations.

// Cards from the Witanime rail link straight to their anime page. AniList
// relations only know the name — tapping one resolves the title to a playable
// source URL via the same cross-source search the search screen uses, then
// opens its detail page. A per-card spinner shows while that lookup runs.
function RelatedTab({ items, loading }: { items: RelatedTabItem[]; loading: boolean }) {
  const cards = useCardLayout("related");

  if (loading) {
    return (
      <View style={ss.emptyTab}>
        <LogoLoader color={C.accent} />
        <Text style={ss.emptyTabText}>{t.loading}</Text>
      </View>
    );
  }
  if (items.length === 0) {
    return (
      <View style={ss.emptyTab}>
        <Ionicons name="film-outline" size={40} color={C.textMuted} />
        <Text style={ss.emptyTabText}>{t.noRelated}</Text>
      </View>
    );
  }
  return (
    <View>
      <View style={ss.cardToolbar}>
        <CardLayoutControl layout={cards.layout} onChange={cards.setLayout} />
        <Text style={ss.epCount}>{t.scheduleCount(items.length)}</Text>
      </View>
      <View style={ss.relatedGrid}>
      {items.map((item) => {
        if (item.source === "wit") {
          const card = item.card;
          return (
            <PosterCard
              key={card.href}
              image={card.image}
              title={card.title}
              subtitle={card.type || undefined}
              onPress={() => router.push(`/anime/${encodeURIComponent(card.href)}`)}
              onPressIn={() => warmAnimeDetail(card.href)}
              width={cards.cardWidth}
              layout={cards.layout}
              recyclingKey={card.href}
              titleLines={2}
              topRight={<MalCardBadge title={card.title} style={INLINE_POSTER_BADGE} />}
              footer={card.mark ? (
                <View style={[ss.relationBadge, cards.layout === "list" && { position: "relative", bottom: 0, marginTop: 8, borderRadius: R.sm }]}>
                  <Text style={ss.relationBadgeText} numberOfLines={1}>{card.mark}</Text>
                </View>
              ) : undefined}
            />
          );
        }
        const entry = item.entry;
        return (
          <AniListPosterCard
            key={entry.anilistId}
            entry={entry}
            width={cards.cardWidth}
            layout={cards.layout}
            topRight={<MalCardBadge title={entry.title} style={INLINE_POSTER_BADGE} />}
            footer={
              <View style={[ss.relationBadge, cards.layout === "list" && { position: "relative", bottom: 0, marginTop: 8, borderRadius: R.sm }]}>
                <Text style={ss.relationBadgeText} numberOfLines={1}>{entry.relation}</Text>
              </View>
            }
          />
        );
      })}
      </View>
    </View>
  );
}

/* ── Tab: You may like (Witanime قد يعجبك أيضًا) ── */

// Cards come straight from the Witanime anime page's own recommendation rail
// and link to the exact anime page they came from — no title search/guess.
function MayLikeTab({ items, loading }: { items: RelatedAnimeCard[]; loading: boolean }) {
  const cards = useCardLayout("related");
  if (loading) {
    return (
      <View style={ss.emptyTab}>
        <LogoLoader color={C.accent} />
        <Text style={ss.emptyTabText}>{t.loading}</Text>
      </View>
    );
  }
  if (items.length === 0) {
    return (
      <View style={ss.emptyTab}>
        <Ionicons name="film-outline" size={40} color={C.textMuted} />
        <Text style={ss.emptyTabText}>{t.noRelated}</Text>
      </View>
    );
  }
  return (
    <View>
      <View style={ss.cardToolbar}>
        <CardLayoutControl layout={cards.layout} onChange={cards.setLayout} />
        <Text style={ss.epCount}>{t.scheduleCount(items.length)}</Text>
      </View>
      <View style={ss.relatedGrid}>
      {items.map((item) => (
        <PosterCard
          key={item.href}
          image={item.image}
          title={item.title}
          subtitle={item.type || undefined}
          onPress={() => router.push(`/anime/${encodeURIComponent(item.href)}`)}
          onPressIn={() => warmAnimeDetail(item.href)}
          width={cards.cardWidth}
          layout={cards.layout}
          recyclingKey={item.href}
          titleLines={2}
          topRight={<MalCardBadge title={item.title} style={INLINE_POSTER_BADGE} />}
        />
      ))}
      </View>
    </View>
  );
}

/* ── Tab: Info ───────────────────────────────── */

function InfoTab({ data, isMainSource }: { data: AnimeDetail; isMainSource: boolean }) {
  const [fields, setFields] = useState<AnimeInfoField[] | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchAnimeInfo(data.title)
      .then((f) => { if (!cancelled) setFields(f); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [data.title]);

  // Prefer the API-enriched facts; fall back to whatever the scrape provided.
  const scraped = isMainSource ? Object.entries(data.metadata).map(([label, value]) => ({ label, value })) : [];
  const rows: AnimeInfoField[] = fields && fields.length > 0 ? fields : scraped;

  if (loading && rows.length === 0) {
    return (
      <View style={ss.emptyTab}>
        <LogoLoader color={C.accent} />
        <Text style={ss.emptyTabText}>{t.loadingInfo}</Text>
      </View>
    );
  }

  if (rows.length === 0) {
    return (
      <View style={ss.emptyTab}>
        <Ionicons name="information-circle-outline" size={40} color={C.textMuted} />
        <Text style={ss.emptyTabText}>{t.noInfo}</Text>
      </View>
    );
  }

  return (
    <View>
      {rows.map((row, i) => (
        <View key={i} style={ss.infoRow}>
          <Text style={ss.infoLabel}>{row.label}</Text>
          <Text style={ss.infoValue}>{row.value}</Text>
        </View>
      ))}
    </View>
  );
}

/* ── Skeleton ─────────────────────────────────── */

// `poster` — the AniList card's art while a placeholder href resolves.
function DetailSkeleton({ poster }: { poster?: string | null }) {
  return (
    <View style={ss.root}>
      <View>
        <Shimmer style={{ width: "100%", height: BANNER_H }} borderRadius={0} />
        <LoaderOverlay top={Math.max(40, BANNER_H / 2 - 80)} />
      </View>
      <View style={{ paddingHorizontal: PAD, marginTop: -88, flexDirection: "row-reverse", alignItems: "flex-end" }}>
        {poster ? (
          <Image source={{ uri: poster }} style={{ width: 112, height: 168, borderRadius: R.lg }} contentFit="cover" cachePolicy="memory-disk" transition={0} />
        ) : (
          <Shimmer style={{ width: 112, height: 168 }} borderRadius={R.lg} />
        )}
        <View style={{ flex: 1, marginRight: 14, alignItems: "flex-end" }}>
          <Shimmer style={{ width: "80%" as any, height: 26, marginBottom: 10 }} />
          <Shimmer style={{ width: "50%" as any, height: 14, marginBottom: 10 }} />
          <Shimmer style={{ width: 88, height: 22 }} borderRadius={100} />
        </View>
      </View>
      <View style={{ paddingHorizontal: PAD, marginTop: 24 }}>
        {Array.from({ length: 5 }).map((_, i) => (
          <Shimmer key={i} style={{ width: "100%" as any, height: 68, marginBottom: 8 }} borderRadius={R.lg} />
        ))}
      </View>
    </View>
  );
}

/* ── Styles ───────────────────────────────────── */

const ss = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },

  // Banner
  banner: { width: "100%", height: BANNER_H, backgroundColor: C.void, overflow: "hidden", borderBottomLeftRadius: R.xxl, borderBottomRightRadius: R.xxl },
  meshBg: { ...ABSOLUTE_FILL },

  // Hero — poster overlaps the banner base, title/meta beside it (RTL).
  hero: { paddingHorizontal: PAD },
  heroCenter: { alignItems: "center" },
  heroPoster: {
    width: POSTER_W, aspectRatio: 2 / 3, borderRadius: R.lg,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.borderLight,
    ...ELEVATION_CARD,
  },
  heroPosterPressable: { position: "relative", borderRadius: R.lg },
  posterExpandBadge: {
    position: "absolute", right: 7, bottom: 7,
    width: 26, height: 26, borderRadius: R.circle,
    alignItems: "center", justifyContent: "center",
    backgroundColor: "rgba(0,0,0,0.72)",
    borderWidth: 1, borderColor: "rgba(255,255,255,0.24)",
  },
  heroPosterFallback: { alignItems: "center", justifyContent: "center" },

  // Full-screen poster viewer
  posterViewer: { flex: 1, backgroundColor: C.player, alignItems: "center", justifyContent: "center" },
  posterViewerLoader: { position: "absolute" },
  posterViewerImage: { width: "100%", height: "100%" },
  posterViewerTopGradient: { position: "absolute", top: 0, left: 0, right: 0, height: 130 },
  posterViewerBack: {
    position: "absolute", left: 16, zIndex: 2,
    minHeight: 42, flexDirection: "row", alignItems: "center", gap: 5,
    paddingHorizontal: 13, borderRadius: R.pill,
    backgroundColor: "rgba(0,0,0,0.62)",
    borderWidth: 1, borderColor: "rgba(255,255,255,0.2)",
  },
  posterViewerBackText: { color: C.white, fontSize: 13, fontWeight: "700", fontFamily: "Cairo_700Bold" },
  posterViewerTitle: {
    position: "absolute", left: 24, right: 24,
    color: C.white, fontSize: 17, fontWeight: "700", textAlign: "center",
    fontFamily: "Cairo_700Bold", textShadowColor: "rgba(0,0,0,0.9)", textShadowRadius: 8,
  },
  // marginRight (physical) spaces the text from the poster in the row-reverse
  // layout using margins between the fixed poster and flexible text.
  titleWrap: { marginTop: 18, alignSelf: "stretch" },
  title: {
    ...TAr.h1, fontSize: 26, lineHeight: 38,
    color: C.bone, textAlign: "center", writingDirection: "rtl",
  },
  copiedPill: {
    flexDirection: "row", alignItems: "center", gap: 5,
    alignSelf: "center", marginTop: 8,
    paddingHorizontal: 10, paddingVertical: 4, borderRadius: R.pill,
    backgroundColor: C.accent + "1F",
  },
  copiedText: { color: C.accent, fontSize: 11, fontWeight: "700", fontFamily: "Cairo_600SemiBold" },
  quickMeta: {
    flexDirection: "row", flexWrap: "wrap", justifyContent: "center", alignItems: "center",
    gap: 8, marginTop: 12,
  },
  metaPill: {
    flexDirection: "row", alignItems: "center", gap: 5,
    backgroundColor: C.surfaceLight, borderRadius: R.pill,
    paddingHorizontal: 12, paddingVertical: 5,
  },
  metaPillText: { color: C.textSecondary, fontSize: 12, lineHeight: 18, fontFamily: "Cairo_600SemiBold" },
  seasonPill: { backgroundColor: C.accentSoft },
  seasonPillText: { color: C.accent },
  completedPill: { backgroundColor: C.mintSoft },
  completedPillText: { color: C.mint },
  completedToastWrap: { position: "absolute", left: 0, right: 0, alignItems: "center", zIndex: 20 },
  completedToastPill: {
    flexDirection: "row", alignItems: "center",
    paddingHorizontal: 14, paddingVertical: 7, borderRadius: R.pill,
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.mintGlow,
  },
  completedToastIcon: { marginHorizontal: 6 },
  completedToastText: { color: C.mint, fontSize: 12, lineHeight: 20, fontFamily: "Cairo_600SemiBold" },
  synopsisNote: { color: C.textMuted, fontSize: 11, marginTop: 4, fontFamily: "Cairo_500Medium", textAlign: "right" },
  ratingPill: {
    flexDirection: "row", alignItems: "center", gap: 4,
    backgroundColor: C.goldSoft, borderRadius: R.pill,
    paddingHorizontal: 12, paddingVertical: 5,
  },
  ratingText: { color: C.gold, fontSize: 11, fontWeight: "600", fontFamily: "Cairo_600SemiBold" },

  // Error-state primary button (also the "go back" action).
  btnPrimary: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
    backgroundColor: C.accent, borderRadius: R.md, minHeight: 52, paddingHorizontal: 28, paddingVertical: 15,
  },
  btnPrimaryText: { color: C.textOnAccent, fontSize: 14, fontWeight: "600", fontFamily: "Cairo_600SemiBold" },

  // Floating action bar — frosted, pinned to the bottom over the scroll.
  // Floating Liquid Glass capsule (iOS 26 style), inset from the edges.
  actionBar: {
    position: "absolute", left: 14, right: 14, zIndex: 40,
    flexDirection: "row", alignItems: "center", gap: 8,
    padding: 8,
  },
  actionPlayWrap: { flex: 1, borderRadius: 22 },
  actionPlayGrad: {
    flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
    minHeight: 46, paddingVertical: 12, borderRadius: 22, overflow: "hidden",
  },
  actionIcon: {
    width: 46, height: 46, alignItems: "center", justifyContent: "center",
    borderRadius: 23, backgroundColor: "rgba(255,255,255,0.10)",
  },
  actionIconCompleted: { backgroundColor: C.mintSoft, borderColor: C.mintGlow },

  // Synopsis
  synopsis: { color: C.textSecondary, fontSize: 14, lineHeight: 26, marginTop: 24, fontFamily: "Cairo_500Medium", textAlign: "right" },
  readMore: { color: C.accent, fontSize: 12, fontWeight: "600", marginTop: 8, fontFamily: "Cairo_600SemiBold", textAlign: "right" },

  // Chips
  chipRow: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 20 },
  chip: {
    paddingHorizontal: 11, paddingVertical: 5, borderRadius: R.sm, overflow: "hidden",
    backgroundColor: C.surface,
  },
  chipText: { color: C.textSecondary, fontSize: 10.5, fontWeight: "600", letterSpacing: 0.3, fontFamily: "Cairo_600SemiBold" },

  // Section divider — a faint brand-violet hairline, no glow.
  glowLine: {
    height: 1, marginTop: 20, marginHorizontal: PAD,
    backgroundColor: C.violetSoft,
  },

  // Tabs
  // Editorial underline tabs — an ember stroke marks the active tab, no filled pill.
  // Segmented pill tabs — first tab on the right (RTL), active = filled accent.
  tabBar: {
    flexDirection: "row-reverse", marginTop: 22, marginHorizontal: PAD,
    padding: 4,
  },
  tabItem: {
    flex: 1, flexDirection: "row-reverse", alignItems: "center", justifyContent: "center",
    minHeight: 44, paddingHorizontal: 4, borderRadius: R.pill,
  },
  tabItemActive: { backgroundColor: C.accent },
  tabText: { color: C.textSecondary, fontSize: 12, lineHeight: 18, fontWeight: "600", fontFamily: "Cairo_600SemiBold" },
  tabTextActive: { color: C.textOnAccent, fontFamily: "Cairo_700Bold" },
  tabCount: {
    backgroundColor: C.glass, borderRadius: R.pill, marginRight: 5,
    paddingHorizontal: 6, paddingVertical: 1,
  },
  tabCountActive: { backgroundColor: "rgba(10,11,18,0.16)" },
  tabCountText: { color: C.textMuted, fontSize: 10, fontWeight: "600" },
  tabCountTextActive: { color: C.textOnAccent },

  // Tab content — extra bottom pad clears the floating action bar.
  tabContent: { paddingHorizontal: PAD, paddingTop: 16, paddingBottom: 132 },

  // Episodes — toolbar
  epToolbar: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between",
    paddingVertical: 10, paddingHorizontal: 4, marginBottom: 8,
  },
  epToolbarLeft: { flexDirection: "row", gap: 8 },
  sortChip: {
    flexDirection: "row", alignItems: "center", gap: 4,
    minHeight: 48, paddingHorizontal: 12, paddingVertical: 10, borderRadius: R.sm,
    backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassBorder,
  },
  sortChipActive: { backgroundColor: C.accent, borderColor: "transparent" },
  sortChipText: { color: C.textSecondary, fontSize: 12, fontWeight: "600", fontFamily: "Cairo_600SemiBold" },
  sortChipTextActive: { color: C.textOnAccent },
  epCount: { color: C.textMuted, fontSize: 12, fontFamily: "Cairo_500Medium" },

  sourceBadge: {
    flexDirection: "row", alignItems: "center", gap: 6,
    paddingVertical: 6, paddingHorizontal: 10, marginBottom: 10,
    backgroundColor: C.accent + "1F", borderRadius: R.pill,
    alignSelf: "flex-start",
  },
  sourceBadgeText: { color: C.accent, fontSize: 11, fontWeight: "700", fontFamily: "Cairo_600SemiBold" },

  episodeJumpRow: {
    flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 6,
  },
  episodeJumpInput: {
    flex: 1, minHeight: 48, borderRadius: R.md, paddingHorizontal: 14,
    color: C.text, backgroundColor: C.surfaceLight,
    borderWidth: 1, borderColor: C.border,
    fontFamily: "Outfit_600SemiBold", fontSize: 14, textAlign: "left",
  },
  episodeJumpInputError: { borderColor: C.error },
  episodeJumpButton: {
    minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
    paddingHorizontal: 14, borderRadius: R.lg, backgroundColor: C.accent,
  },
  episodeJumpButtonText: {
    color: C.textOnAccent, fontSize: 12, fontWeight: "700", fontFamily: "Cairo_700Bold",
  },
  episodeJumpError: {
    color: C.error, fontSize: 11, marginBottom: 8, textAlign: "right", fontFamily: "Cairo_500Medium",
  },

  // Episodes — grid (2 columns)
  // Explicit 2-card rows (not wrap + gap: RN 0.81 Yoga mis-lays gap with
  // row-reverse). direction ltr keeps Arabic-locale devices from re-flipping.
  epRow: { direction: "ltr", flexDirection: "row-reverse", justifyContent: "space-between", marginBottom: EP_GAP },
  epCard: { borderRadius: R.lg },
  epCardHighlighted: {
    backgroundColor: C.accentSoft, shadowColor: C.accent,
    shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.45, shadowRadius: 10, elevation: 6,
  },
  epCardThumb: {
    width: "100%", aspectRatio: 16 / 9, borderRadius: R.lg, overflow: "hidden",
    backgroundColor: C.surface, borderWidth: 1, borderColor: C.border,
    position: "relative",
  },
  epCardGradient: { ...ABSOLUTE_FILL },
  epCardPlayBtn: {
    position: "absolute", left: "50%", top: "50%",
    width: 36, height: 36, borderRadius: 18, marginLeft: -18, marginTop: -18,
    backgroundColor: C.accent, alignItems: "center", justifyContent: "center",
  },
  epCardNumBadge: {
    position: "absolute", bottom: 6, left: 8,
    paddingHorizontal: 8, paddingVertical: 2, borderRadius: R.pill,
    backgroundColor: "rgba(0,0,0,0.75)",
  },
  epCardNumText: { color: "#fff", fontSize: 11, fontWeight: "700", fontFamily: "Outfit_600SemiBold" },
  epCardSourceBadge: {
    position: "absolute", top: 6, right: 6,
    paddingHorizontal: 6, paddingVertical: 2, borderRadius: R.pill,
    backgroundColor: C.accent,
  },
  epCardSourceText: { color: "#000", fontSize: 9, fontWeight: "800", fontFamily: "Outfit_700Bold" },
  epDownloadBtn: {
    position: "absolute", top: 6, left: 6,
    minWidth: 26, height: 26, paddingHorizontal: 5, borderRadius: R.pill,
    backgroundColor: "rgba(0,0,0,0.6)", alignItems: "center", justifyContent: "center",
    borderWidth: 1, borderColor: "rgba(255,255,255,0.18)",
  },
  epDownloadPct: { color: "#fff", fontSize: 9, fontWeight: "800", fontFamily: "Outfit_700Bold" },
  hint: {
    color: C.textMuted, fontSize: 11, marginBottom: 10,
    fontFamily: "Cairo_500Medium", textAlign: "right", writingDirection: "rtl",
  },
  epCardThumbWatched: { borderColor: C.accent },
  watchedDim: {
    ...ABSOLUTE_FILL,
    backgroundColor: "rgba(0,0,0,0.55)",
  },
  watchedBadge: {
    position: "absolute", top: 6, right: 6,
    flexDirection: "row", alignItems: "center", gap: 3,
    paddingHorizontal: 7, paddingVertical: 3, borderRadius: R.pill,
    backgroundColor: C.accent,
  },
  watchedBadgeText: {
    color: C.textOnAccent, fontSize: 9, fontWeight: "800",
    fontFamily: "Cairo_700Bold",
  },
  latestBadge: {
    position: "absolute", bottom: 6, right: 8,
    flexDirection: "row", alignItems: "center", gap: 3,
    paddingHorizontal: 7, paddingVertical: 3, borderRadius: R.pill,
    backgroundColor: C.ember,
  },
  latestBadgeText: {
    color: C.textOnAccent, fontSize: 8, fontWeight: "800",
    fontFamily: "Cairo_700Bold",
  },
  epCardTitle: {
    color: C.text, fontSize: 12, lineHeight: 20, fontWeight: "600",
    marginTop: 10, fontFamily: "Cairo_600SemiBold", textAlign: "right",
  },
  // Filler / canon
  fillerRow: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between",
    marginBottom: 10, paddingHorizontal: 4,
  },
  fillerInfo: { flex: 1, marginLeft: 10, alignItems: "flex-end" },
  fillerInfoText: { color: C.text, fontSize: 12, fontFamily: "Cairo_600SemiBold", textAlign: "right" },
  fillerSourceText: { color: C.textMuted, fontSize: 10, fontFamily: "Cairo_500Medium", textAlign: "right" },
  canonChipActive: { backgroundColor: C.mint, borderColor: "transparent" },
  canonChipTextActive: { color: C.textOnAccent, fontFamily: "Cairo_700Bold" },
  fillerBadge: {
    position: "absolute", bottom: 6, right: 8,
    paddingHorizontal: 7, paddingVertical: 2, borderRadius: R.pill,
    backgroundColor: "rgba(255,206,92,0.92)",
  },
  mixedBadge: { backgroundColor: "rgba(20,22,30,0.85)", borderWidth: 1, borderColor: "rgba(255,255,255,0.22)" },
  fillerBadgeText: { color: "#1A1400", fontSize: 9, fontFamily: "Cairo_700Bold", includeFontPadding: false },

  // Related — 2 columns, relaxed gap.
  relatedGrid: { flexDirection: "row-reverse", flexWrap: "wrap", gap: 12 },
  cardToolbar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: 16 },
  // Grid: sits just above the overlaid poster title; list renders it inline.
  relationBadge: {
    position: "absolute", bottom: GRID_TITLE_BAND, left: 0, right: 0,
    paddingHorizontal: 6, paddingVertical: 3,
    backgroundColor: C.ember, alignItems: "center",
  },
  relationBadgeText: {
    color: C.textOnAccent, fontSize: 9, fontWeight: "800",
      fontFamily: "Cairo_700Bold", writingDirection: "rtl",
  },


  // Info
  infoRow: { flexDirection: "row-reverse", paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: C.borderSoft },
  infoLabel: { color: C.textMuted, fontSize: 13, fontWeight: "500", width: 110, fontFamily: "Cairo_500Medium", textAlign: "right" },
  infoValue: { color: C.textSecondary, fontSize: 13, flex: 1, fontFamily: "Cairo_500Medium", textAlign: "left", writingDirection: "rtl" },

  // Empty
  emptyTab: { alignItems: "center", paddingVertical: 48, gap: 12 },
  emptyTabText: { color: C.textMuted, fontSize: 14, fontFamily: "Cairo_500Medium" },

  // Top bar
  headerScrim: { position: "absolute", top: 0, left: 0, right: 0 },
  topBar: {
    position: "absolute", left: PAD, right: PAD,
    flexDirection: "row", justifyContent: "space-between",
  },
  topBarGroup: { flexDirection: "row", alignItems: "center" },
  heroCover: {
    ...ABSOLUTE_FILL,
    alignItems: "center", justifyContent: "center",
    backgroundColor: "rgba(10,10,14,0.5)",
    borderRadius: R.lg,
  },
  heroCoverText: {
    color: C.white, fontSize: 12, marginTop: 6, textAlign: "center",
    fontFamily: "Cairo_700Bold", lineHeight: 18,
  },
  glassCircle: {
    width: 46, height: 46,
    alignItems: "center", justifyContent: "center",
  },

  // Error
  errorCircle: {
    width: 64, height: 64, borderRadius: R.circle,
    backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassBorder,
    alignItems: "center", justifyContent: "center", marginBottom: 16,
  },
  errorMsg: { color: C.textMuted, fontSize: 16, marginBottom: 20, fontFamily: "Cairo_500Medium" },

  // List picker modal
  pickerBackdrop: {
    flex: 1, backgroundColor: "rgba(0,0,0,0.7)",
    alignItems: "center", justifyContent: "center", padding: 24,
  },
  pickerSheet: {
    width: "100%", maxWidth: 380,
    backgroundColor: C.glassSheet, borderRadius: R.xl, padding: 20,
    borderWidth: 1, borderColor: C.border, gap: 10,
  },
  pickerTitle: {
    color: C.text, fontSize: 18, fontWeight: "700",
    fontFamily: "Cairo_700Bold", textAlign: "center",
  },
  pickerSub: {
    color: C.textMuted, fontSize: 12, textAlign: "center",
    fontFamily: "Cairo_500Medium", marginBottom: 8,
  },
  pickerOption: {
    flexDirection: "row", alignItems: "center", gap: 12,
    padding: 12, borderRadius: R.lg,
    backgroundColor: C.glass, borderWidth: 1, borderColor: C.glassBorder,
  },
  pickerIcon: {
    width: 40, height: 40, borderRadius: R.circle,
    alignItems: "center", justifyContent: "center",
  },
  pickerOptTitle: {
    color: C.text, fontSize: 14, fontWeight: "700",
    fontFamily: "Cairo_600SemiBold",
  },
  pickerOptSub: {
    color: C.textMuted, fontSize: 11, marginTop: 2,
    fontFamily: "Cairo_500Medium",
  },
  pickerCancel: { paddingVertical: 10, alignItems: "center", marginTop: 4 },
  pickerCancelText: {
    color: C.textMuted, fontSize: 13, fontWeight: "600",
    fontFamily: "Cairo_500Medium",
  },

  // Slide-up bottom sheet (add-to-list) — matches the home episode sheet.
  sheetBackdrop: { backgroundColor: "rgba(6,7,18,0.62)" },
  sheetAnchor: { flex: 1, justifyContent: "flex-end", paddingTop: 24 },
  sheetPanel: {
    maxHeight: "100%",
    backgroundColor: C.glassSheet,
    borderTopLeftRadius: R.xxl, borderTopRightRadius: R.xxl,
    paddingHorizontal: 20, paddingTop: 12,
    borderTopWidth: 1, borderColor: C.border, gap: 10,
    ...ELEVATION_NAV,
  },
  sheetGrabber: {
    width: 40, height: 4, borderRadius: 2, backgroundColor: C.controlDim,
    alignSelf: "center", marginBottom: 8,
  },
});
