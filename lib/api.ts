// All data is scraped in-app via a hidden WebView (lib/scraper).
// No HTTP backend is required.

import AsyncStorage from "@react-native-async-storage/async-storage";
import PantoufaDownloads from "../modules/pantoufa-downloads";
import { resolveWitanimeEpisode, matchWitanimeBatch, witRelatedCards, witRelationMark, witSearchNames, witTitleScore } from "./witanimeMatch";
import {
  scrapeWitanimeHome,
  scrapeEpisodesPage,
  scrapeRecent,
  scrapeGenre,
  scrapeAllAnime,
  scrapeGenreDirect,
  scrapeAllAnimeDirect,
  searchWitanimeDirectList,
  scrapeVideoServers,
  findCrossSourceUrl,
  extractVideoUrl as scrapeExtractVideoUrl,
  DIRECT_HEDGE_MS,
  type RawServer,
} from "./scraper";
import { hedge } from "./scraper/hedge";
import {
  searchAnime4upDirect,
  searchWitanimeDirect,
  fetchSourceHtml,
  getWitBase,
  rewriteWitUrl,
  searchAnime4upDirectList,
  scrapeAnime4upEpisodePageDirect,
  scrapeWitanimeEpisodePageDirect,
  findUp4EpisodeAcrossPages,
  searchAnime3rbDirect,
  searchAnime3rbCatalog,
  isAnime3rbBlocked,
  searchAnime3rbDirectList,
  searchAnime3rbFamily,
  scrapeAnime3rbEpisodeServers,
  scrapeAnime3rbTitlePage,
  anime3rbExactSlugs,
  tm_seasonNum,
  extractVid3rb,
  extractMp4upload,
  extractAnime4upCdn,
  extractStreamwish,
  extractVideas,
  extractVidea,
  extractVk,
  extractShare4max,
  extractDoodstream,
  extractVoe,
  extractGoogleDrive,
  extractPackedEmbed,
  isWitRateLimited,
  extractMixdrop,
  extractXfsEmbed,
  isKnownDeadEmbed,
  probeEmbedDead,
  fetchAnime4upMalPlayer,
  fetchAnime4upRecentPageDirect,
  fetchWitHomeDirect,
  fetchAnime4upHomeDirect,
  fetchAnime3rbHomeDirect,
  fetchWitNewEpisodesDirect,
  fetchWitanimeAnimeSections,
  type WitHome,
  type WitHomeEpisode,
  type WitCard,
  type MediaSubtitle,
} from "./scraper/direct";
import { getAltTitles, getAniListAltTitles, getAnimeYearType, getMalId } from "./animeInfo";
import { fuzzyScore, normFuzzy, sourceSearchQueries, wordSearchFallbacks } from "./fuzzy";
import { canonicalSourceUrl, identifySource, isAnime4upUrl, type SourceId } from "./scraper/sourceDomains";
import { readCloudMetadata, writeCloudMetadata } from "./metadataCache";
import { readCloudHome, writeCloudHome } from "./homeCloudCache";
import { loadWitanimeHome, mergeRecentEpisodes } from "./homeSourceSelection";
import { filterFinishedEpisodes } from "./airing";
import { remoteLog } from "./remoteLog";
import { measureServerSpeed, recordUnresponsive } from "./linkSpeed";
import { cleanSynopsis } from "./animeDetail";
import { createRequestCache, withTimeout } from "./requestCache";
import {
  anime4upEpisodeUrl,
  episodeNumberFromUrl,
  isResolvedDownloadServer,
  validateDirectServers,
  isProviderSupported,
  mergePlayableServers,
  mergeVideoServers,
  selectDownloadCandidates,
  serverCandidateSignature,
  normalizeServerUrl,
  probeMediaUrl,
  providerPolicy,
  preferredAnime4upEpisodeUrl,
  selectWarmupServers,
  validateMediaUrl,
  videoContentType,
  videoPlaybackHeaders,
} from "./videoProviders";

// v2 cache keys: bumped to discard payloads written by the earlier build that
// merged anime3rb into the "new episodes" rail and could cache an anime3rb
// detail page with a boilerplate/seasons-grid synopsis. Old cached entries
// are simply ignored, forcing a fresh scrape with the current parsers.
// v8: the home feed dropped the mixed "trending"/"movies" rails for witanime's
// own latest-movies / most-watched animes / most-watched movies rails, so
// pre-v8 payloads (wrong section ids) are discarded too.
// v9: the recent rail now leads with witanime's canonical newest-first order
// (anime4up only backfills the tail), so pre-v9 anime4up-led rails are purged.
const HOME_CACHE_KEY = "@home_cache_v9";
const HOME_CACHE_TTL = 30 * 60 * 1000; // 30 min
// Serve an expired payload for up to a day while revalidating in the background:
// blocking the first paint on a live scrape (which can take ~1 min when a
// source is slow/CF-challenged) is far worse than showing slightly old rails.
const HOME_SERVE_TTL = 24 * 60 * 60 * 1000; // 24 h
// v3: v2 payloads could carry anime3rb related-card text (genre chips polluted
// by the page-wide /genre/ match) — the prefix bump purges them on next run.
const DETAIL_CACHE_PREFIX = "@detail_v3:";
const DETAIL_CACHE_TTL = 30 * 60 * 1000; // 30 min
// v3/v2/v2 (2026-10-21): movies were matched to their TV series (Kimetsu no
// Yaiba movie → TV episode 1); discard those persisted cross-source mappings.
const UP4_CACHE_PREFIX = "@up4_eps_v3:";
const UP4_CACHE_TTL = 24 * 60 * 60 * 1000; // stable source URLs; episode lists revalidate
const SEARCH_CACHE_PREFIX = "@search_v4:";
const SEARCH_CACHE_TTL = 15 * 60 * 1000; // 15 min
const LISTING_CACHE_PREFIX = "@listing_v1:";
const LISTING_CACHE_TTL = 30 * 60 * 1000; // 30 min
// v10: recent pages come from witanime's contiguous /new-episodes pager, so
// pre-v10 per-page caches (anime4up archive order) are discarded.
const RECENT_CACHE_PREFIX = "@recent_v11:"; // v11: honor witanime hasOlder (drop archive-tail pages)
const RECENT_ARCHIVE_CACHE_PREFIX = "@recent_archive_v1:";
const RECENT_CACHE_TTL = 10 * 60 * 1000; // 10 min — new episodes land often
// v9: lists built before the witanime handshake/gate fixes could carry a junk
// "witanime.site/" target (a 404 gate parsed as a server) and miss mirrors.
// v10: witanime's "google" server (Drive) used to be cached as an unresolved
// generic gate/embed; it now classifies as gdrive and plays natively.
const SERVERS_CACHE_PREFIX = "@servers_v11:"; // v11: megamax /e/+/iframe/ deduped, new native mirrors
// Resolved Witanime ANIME pages per source title (see fetchCompleteVideoServers).
// Remembers what a free-text search resolved to so later episodes of the same
// anime skip the site's rate-limited /search and only fetch the anime page.
const WIT_ANIME_CACHE_PREFIX = "@wit_anime_v1:";
const SERVERS_CACHE_TTL = 6 * 60 * 60 * 1000; // 6 h — embed URLs are stable
const XSOURCE_CACHE_KEY = "@xsource_v2";
const serverRequests = createRequestCache<VideoServersPayload>(SERVERS_CACHE_TTL);
const completeVideoServerRequests = createRequestCache<VideoServersPayload>(30_000);
// Progress fan-out for in-flight complete-server lookups. Reopening an episode
// joins the request already running for it; without this, the progressive
// candidates/partials only reached the screen that STARTED it (now closed), so
// the reopened picker sat empty until the whole ~2-minute discovery finished.
// Every subscriber gets each update, and a late joiner gets a replay.
type ServerProgressHub = {
  listeners: Set<{ onCandidates?: (p: VideoServersPayload) => void; onPartial?: (p: VideoServersPayload) => void }>;
  history: { kind: "candidates" | "partial"; payload: VideoServersPayload }[];
};
const completeVideoServerHubs = new Map<string, ServerProgressHub>();
const videoResolutionRequests = createRequestCache<ResolveVideoResult>(90_000);

async function readCacheEntry<T>(key: string, ttlMs: number): Promise<{ data: T; ts: number } | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Date.now() - parsed.ts > ttlMs) return null;
    return { data: parsed.data as T, ts: parsed.ts };
  } catch {
    return null;
  }
}
async function readCache<T>(key: string, ttlMs: number): Promise<T | null> {
  return (await readCacheEntry<T>(key, ttlMs))?.data ?? null;
}
async function writeCache(key: string, data: unknown) {
  try {
    await AsyncStorage.setItem(key, JSON.stringify({ ts: Date.now(), data }));
  } catch {}
}

// Stale-while-revalidate: cached payload renders instantly; a background
// refresh keeps the cache fresh for the next visit. `valid` gates what gets
// cached so transient empty scrapes aren't frozen for the whole TTL.
const _swrMisses = new Map<string, Promise<unknown>>();
async function swr<T>(
  key: string,
  ttlMs: number,
  fresh: () => Promise<T>,
  valid: (d: T) => boolean = () => true,
  options: { forceRefresh?: boolean; onUpdated?: (data: T) => void; revalidateAfterMs?: number } = {},
): Promise<T> {
  const entry = await readCacheEntry<T>(key, ttlMs);
  const cached = entry?.data ?? null;
  if (cached && valid(cached) && !options.forceRefresh && options.revalidateAfterMs &&
    Date.now() - entry!.ts < options.revalidateAfterMs) return cached;
  let request = _swrMisses.get(key) as Promise<T> | undefined;
  if (!request) {
    request = fresh().then(async (data) => {
      if (valid(data)) await writeCache(key, data);
      return data;
    }).finally(() => _swrMisses.delete(key));
    _swrMisses.set(key, request);
  }
  if (cached && valid(cached) && !options.forceRefresh) {
    void request.then((data) => { if (valid(data)) options.onUpdated?.(data); }).catch(() => {});
    return cached;
  }
  try {
    const data = await request;
    return valid(data) ? data : cached && valid(cached) ? cached : data;
  } catch (error) {
    if (cached && valid(cached)) return cached;
    throw error;
  }
}

/* ── Home types ─────────────────────────────── */

export interface FeaturedItem {
  title: string;
  href: string;
  image: string | null;
  description: string | null;
  genres: string[];
}

export interface AnimeItem {
  title: string;
  href: string;
  image: string;
  type: string | null;
  status: string | null;
  description: string | null;
  rating: string | null;
  isNew: boolean;
  sources?: string[];
  sourceHrefs?: Record<string, string>;
}

export interface EpisodeItem {
  title: string;
  href: string;
  image: string;
  animeTitle: string;
  animeHref: string;
  isNew: boolean;
}

export interface HomeSection {
  id: string;
  title: string;
  type: "anime" | "episode";
  items: (AnimeItem | EpisodeItem)[];
}

/* ── Detail types ───────────────────────────── */

export interface Episode {
  title: string;
  number: number;
  type: string;
  screenshot: string;
  href: string | null;
}

export interface RelatedAnime {
  title: string;
  href: string;
  image: string;
  type: string | null;
}

export interface AnimeDetail {
  title: string;
  poster: string;
  banner: string;
  synopsis: string;
  genres: string[];
  rating: string | null;
  metadata: Record<string, string>;
  externalLinks: { label: string; href: string }[];
  relatedAnime: RelatedAnime[];
  totalEpisodes: number;
  episodes: Episode[];
}

/* ── Video types ────────────────────────────── */

export interface VideoServer {
  id: string;
  name: string;
  iframeUrl: string;
  provider: string;
  videoUrl?: string;
  sandbox?: string | false;
  referrerPolicy?: string;
}

/* ── Search types ───────────────────────────── */

export interface SearchResult {
  title: string;
  href: string;
  image: string;
  type?: string;
  status?: string;
  synopsis?: string;
  source?: SourceId;
}

/* ── Legacy compat ──────────────────────────── */
export type SliderItem = FeaturedItem;
export type AnimeCard = AnimeItem;
export type EpisodeCard = EpisodeItem;

/* ── Helpers ────────────────────────────────── */

function norm(s: string) {
  return (s || "").toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

function imgOrEmpty(s: string | null | undefined): string {
  return s ?? "";
}

// Strip the SEO/source decoration the sites bake into an anime's TITLE so the
// detail page shows just the anime's name. anime3rb's og:title arrives as
// "أنمي <Name> مترجم - Anime3rb أنمي عرب" — a leading "أنمي" word, a trailing
// "مترجم"/"مدبلج", and a site-name suffix — and witanime/anime4up occasionally
// add the same. A clean name ALSO makes the downstream Jikan/AniList lookups
// (rating badge, Info tab, related anime) resolve to the right entry instead of
// choking on the decorated string. Clean titles (witanime/anime4up's
// .anime-details-title) pass through unchanged.
function cleanAnimeTitle(raw: string | null | undefined): string {
  let s = (raw || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  // Site-name suffix: "… - Anime3rb أنمي عرب", "… - Anime4up", "… | WitAnime".
  s = s.replace(/\s*[|–—\-]\s*(?:anime3rb|anime4up|witanime)\b.*$/i, "").trim();
  // Leading source words ("مشاهدة"، "تحميل"، "جميع حلقات"، "أنمي"…).
  s = s.replace(/^(?:مشاهدة|تحميل|جميع\s*(?:حلقات|الحلقات)|أنمي|انمي|انيمي)\s+/g, "").trim();
  s = s.replace(/^(?:أنمي|انمي|انيمي)\s+/g, "").trim(); // a second leading word
  // Trailing decoration ("مترجم"، "مدبلج"، "اون لاين"، "بجودة عالية"…), chained.
  for (let i = 0; i < 3; i++) {
    s = s.replace(/\s*(?:مترجمة?|مدبلجة?|اون\s*لاين|أون\s*لاين|أونلاين|بجودة\s*عالية|كامل[ةه]?)\s*$/g, "").trim();
  }
  return s.replace(/\s+/g, " ").trim();
}

/* ── /home ──────────────────────────────────── */

type HomePayload = { success: boolean; data: { featured: FeaturedItem[]; sections: HomeSection[] } };

let homeFreshInFlight: Promise<HomePayload> | null = null;

// A home payload is only worth caching/showing if it actually carries content.
// A cold WebView or an un-cleared Cloudflare challenge can yield an empty
// scrape; freezing that for the 30-min TTL is exactly what made the app open to
// "zero content". Gate both the cache write and the cache read on this.
function homeHasContent(p: HomePayload | null | undefined): p is HomePayload {
  return !!p?.data && Array.isArray(p.data.featured) && Array.isArray(p.data.sections) &&
    (p.data.featured.length > 0 || p.data.sections.length > 0);
}

function sourceHomeHasContent(home: WitHome | null | undefined): home is WitHome {
  return !!home && (home.featured.length > 0 || home.animes.length > 0 || home.episodes.length > 0);
}

// Build the home feed from witanime's own home rails, in display order: the
// newest episodes first, then the three source rails below them — latest
// movies, most-watched animes, most-watched movies. The old "trending" rail
// mixed every card on the page (upcoming titles + movies) and the derived
// TV/Movies rails duplicated the source's own sections, so all three were
// dropped. A rail the source didn't render is simply omitted.
function buildHomePayload(wit: {
  featured: FeaturedItem[];
  episodes: any[];
  latestMovies?: any[];
  topAnimes?: any[];
  topMovies?: any[];
}): HomePayload {
  const featured: FeaturedItem[] = wit.featured;
  const recentEpisodes: EpisodeItem[] = wit.episodes.map((e: any) => ({
    title: e.title, href: e.href, image: imgOrEmpty(e.image),
    animeTitle: e.animeTitle, animeHref: e.animeHref, isNew: e.isNew,
  }));
  const toAnimeItems = (cards: any[] | undefined): AnimeItem[] => (cards ?? []).map((c: any) => ({
    title: c.title, href: c.href, image: imgOrEmpty(c.image),
    type: c.type ?? null, status: c.status ?? null, description: c.description ?? null,
    rating: c.rating ?? null, isNew: !!c.isNew,
  }));

  const sections: HomeSection[] = [];
  if (recentEpisodes.length > 0) sections.push({ id: "recently_updated", title: "Recently Updated", type: "episode", items: recentEpisodes });
  const rails: [string, string, any[] | undefined][] = [
    ["latest_movies", "Latest Movies", wit.latestMovies],
    ["top_animes", "Most Watched Animes", wit.topAnimes],
    ["top_movies", "Most Watched Movies", wit.topMovies],
  ];
  for (const [id, title, cards] of rails) {
    const items = toAnimeItems(cards);
    if (items.length > 0) sections.push({ id, title, type: "anime", items });
  }

  return { success: true, data: { featured: featured.slice(0, 6), sections } };
}

async function fetchHomeFresh(): Promise<HomePayload> {
  const home = await loadWitanimeHome<WitHome>(
    async () => {
      const direct = await fetchWitHomeDirect();
      return sourceHomeHasContent(direct) ? direct : null;
    },
    async (signal?: AbortSignal) => {
      const viaWebView = await scrapeWitanimeHome(signal);
      return sourceHomeHasContent(viaWebView) ? viaWebView : null;
    },
    [fetchAnime4upHomeDirect, fetchAnime3rbHomeDirect],
  );
  // A ready home must not wait for optional archive/airing enrichment.
  const up4Episodes = home ? [] : await fetchAnime4upRecentPageDirect(1)
    // anime4up backfills old episodes of finished shows into its archive;
    // they must not surface as "new episodes" (see filterFinishedEpisodes).
    .then((r) => (r ? filterFinishedEpisodes(r.episodes) : []))
    .catch(() => [] as WitHomeEpisode[]);
  if (!home && !up4Episodes.length) {
    void remoteLog("warn", "home", "Witanime home unavailable", { witanime: "empty" });
    return { success: true, data: { featured: [], sections: [] } };
  }
  const baseHome = home || { featured: [], animes: [], episodes: [] };
  // Witanime's own latest rail leads the feed — it is the canonical
  // newest-first order, so a freshly-released episode always sits at the top.
  // anime4up only backfills the tail: its archive often leads with a batch
  // upload of an older show, and leading with it pushed new episodes into the
  // middle of the rail. Conversely, a failed/empty anime4up page must not wipe
  // Witanime's own recent episodes.
  const recentEps = mergeRecentEpisodes(baseHome.episodes, up4Episodes);
  const result = buildHomePayload({ ...baseHome, episodes: recentEps });
  // Only persist a payload that actually has content. Caching an empty scrape
  // would freeze "zero content" for the whole TTL and the SWR path would keep
  // serving it on every launch.
  if (homeHasContent(result)) {
    void writeCache(HOME_CACHE_KEY, result);
    // Scout upload: share this live-scraped feed so source-blocked devices can
    // serve it from the cloud cache (throttled + validated server-side).
    void writeCloudHome(result);
  }
  return result;
}

function fetchHomeFreshShared(): Promise<HomePayload> {
  if (homeFreshInFlight) return homeFreshInFlight;
  homeFreshInFlight = fetchHomeFresh().finally(() => { homeFreshInFlight = null; });
  return homeFreshInFlight;
}

// Cheap change detector for the SWR push: a new episode / new rail lead item
// always alters a section's item count or its first item, so comparing section
// counts + lead hrefs catches every visible change without a full deep-equal.
function homeSignature(p: HomePayload): string {
  return (
    p.data.sections.map((s) => `${s.id}:${s.items.length}:${s.items[0]?.href || ""}`).join("|") +
    "#" + (p.data.featured[0]?.href || "")
  );
}

export async function fetchHome(
  onUpdated?: (p: HomePayload) => void,
  options: { forceRefresh?: boolean } = {},
): Promise<HomePayload> {
  // Stale-while-revalidate: return cached payload immediately if present
  // (even past its freshness TTL — up to HOME_SERVE_TTL), then kick off a
  // background refresh. When the fresh scrape lands with visibly different
  // content, push it to the open screen via onUpdated so the user sees new
  // episodes WITHOUT a manual pull-to-refresh. A still-fresh cache skips the
  // background scrape entirely (a full home scrape on every visit is wasteful);
  // pull-to-refresh passes forceRefresh to revalidate anyway.
  const entry = await readCacheEntry<HomePayload>(HOME_CACHE_KEY, HOME_SERVE_TTL);
  const cached = entry?.data ?? null;
  if (homeHasContent(cached)) {
    const stale = !entry || Date.now() - entry.ts > HOME_CACHE_TTL;
    const revalidate = () => {
      void fetchHomeFreshShared()
        .then((fresh) => {
          if (onUpdated && homeHasContent(fresh) && homeSignature(fresh) !== homeSignature(cached))
            onUpdated(fresh);
        })
        .catch(() => {});
    };
    if (options.forceRefresh || homeFreshInFlight) {
      revalidate();
    } else if (stale) {
      // The background revalidate's full-page parses run on the JS thread;
      // content is already on screen, so the first seconds belong to the user's taps.
      setTimeout(revalidate, 2500);
    }
    return cached;
  }
  let liveReady = false;
  const fresh = fetchHomeFreshShared().then((live) => { liveReady = homeHasContent(live); return live; });
  const cloud = withTimeout(readCloudHome<HomePayload>(), 5000, null).catch(() => null);
  return Promise.race([
    fresh.then((live) => homeHasContent(live) ? live : cloud.then((shared) => homeHasContent(shared) ? shared : live)),
    cloud.then(async (shared) => {
      if (!homeHasContent(shared) || liveReady) return fresh;
      void writeCache(HOME_CACHE_KEY, shared);
      void fresh.then((updated) => {
        if (onUpdated && homeHasContent(updated)) onUpdated(updated);
      }).catch(() => {});
      return shared;
    }),
  ]);
}

/* ── /episodes ──────────────────────────────── */

// Cache cross-source URL lookups for 24h — anime URLs are stable.
// Persisted to AsyncStorage so lookups survive app restarts.
const xsourceCache: Map<string, { url: string | null; ts: number }> = new Map();
const XSOURCE_TTL = 24 * 60 * 60 * 1000;

let _xsourceLoaded = false;
async function loadXsourceCache() {
  if (_xsourceLoaded) return;
  _xsourceLoaded = true;
  try {
    const raw = await AsyncStorage.getItem(XSOURCE_CACHE_KEY);
    if (!raw) return;
    const entries: [string, { url: string | null; ts: number }][] = JSON.parse(raw);
    for (const [k, v] of entries) {
      if (Date.now() - v.ts < XSOURCE_TTL && !xsourceCache.has(k)) xsourceCache.set(k, v);
    }
  } catch {}
}
function saveXsourceCache() {
  try {
    void AsyncStorage.setItem(XSOURCE_CACHE_KEY, JSON.stringify(Array.from(xsourceCache.entries())));
  } catch {}
}

// Progressively cleaner / shorter title variants. The full title is most
// precise but anime4up's search is fussy — it returns ZERO results when the
// query carries a long subtitle after a colon or trailing punctuation.
function searchVariants(title: string): string[] {
  // Drop bracketed/parenthetical notes and collapse whitespace.
  const cleaned = title.replace(/[([][^)\]]*[)\]]/g, "").replace(/\s+/g, " ").trim();
  const variants = new Set<string>();
  const add = (s: string) => { const t = (s || "").replace(/\s+/g, " ").trim(); if (t) variants.add(t); };

  // Full cleaned title first — when it matches it's the most precise.
  add(cleaned);
  // Emit cleaner — but still specific — variants BEFORE the crude word-count
  // truncations so the FIRST hit is a precise, correctly-scored match instead
  // of a lucky first-word result that can resolve to the wrong anime.
  // Candidates are always scored against the FULL title by the caller, so a
  // too-broad variant can't mis-match.
  add(cleaned.split(/\s*[:：]\s*/)[0]);              // strip ": subtitle"
  add(cleaned.split(/\s+[-–—]\s+/)[0]);             // strip " - subtitle"
  add(cleaned.replace(/[^\p{L}\p{N} ]+/gu, " "));   // strip stray punctuation (!, ., …)

  // Parenthesized alternative names: witanime often appends the romaji
  // original in parens ("The Beginning After the End Season 2 (Saikyou no
  // Ousama Nidome no Jinsei wa Nani wo Suru Season 2)") and anime4up indexes
  // the anime ONLY under the romaji name — every English-title query returns
  // zero results. Candidates are still scored against the FULL title, whose
  // tokens include the parenthesized words, so this can't mis-match.
  const reParen = /[([]([^)\]]+)[)\]]/g;
  let pm: RegExpExecArray | null;
  while ((pm = reParen.exec(title))) {
    const inner = pm[1].trim();
    if (!inner) continue;
    add(inner);
    add(inner.split(/\s*[:：]\s*/)[0]);
    // The long-query-returns-zero quirk applies to the alt name too
    // (the full "Saikyou no Ousama Nidome no Jinsei wa Nani wo Suru Season 2"
    // finds nothing; "Saikyou no Ousama" finds it), so truncate it as well.
    const iw = inner.split(/\s+/);
    if (iw.length > 3) add(iw.slice(0, 3).join(" "));
    if (iw.length > 2) add(iw.slice(0, 2).join(" "));
  }

  // Last-resort progressive head truncations.
  const words = cleaned.split(/\s+/);
  if (words.length > 3) add(words.slice(0, 3).join(" "));
  if (words.length > 2) add(words.slice(0, 2).join(" "));
  if (words.length > 1) add(words[0]);
  return Array.from(variants);
}

async function getCrossSourceUrl(
  title: string,
  primary: "witanime" | "anime4up",
): Promise<string | null> {
  const key = `${primary}:${title.toLowerCase().trim()}`;
  await loadXsourceCache();
  const hit = xsourceCache.get(key);
  if (hit && Date.now() - hit.ts < XSOURCE_TTL) return hit.url;

  let url: string | null = null;
  // Fast lane: when the target is anime4up, search its static HTML directly
  // (plain fetch, no WebView). The WebView render trips anime4up's ad
  // redirects / JS gates and often returns an empty result (so even
  // "One Piece" got no cross-source match).
  if (primary === "witanime") {
    for (const v of searchVariants(title)) {
      try {
        // Search with the (possibly truncated) variant but score candidates
        // against the full title so season disambiguation survives.
        const direct = await searchAnime4upDirect(v, title);
        if (direct) { url = direct; break; }
      } catch { /* fall through to the WebView path */ }
    }
    if (url) {
      xsourceCache.set(key, { url, ts: Date.now() });
      saveXsourceCache();
      return url;
    }
  }
  // Try each title variant; for each, retry a couple of times since
  // anime4up is intermittently unreachable and a single timeout shouldn't
  // kill the lookup. Stop at the first hit.
  for (const v of searchVariants(title)) {
    for (let attempt = 0; attempt < 3 && !url; attempt++) {
      url = await findCrossSourceUrl(v, primary).catch(() => null);
      if (!url && attempt < 2) await new Promise((r) => setTimeout(r, 2000));
    }
    if (url) break;
  }
  // Only cache positive hits — a null is likely a transient search/CF miss,
  // so let the next call retry instead of remembering the failure.
  if (url) {
    xsourceCache.set(key, { url, ts: Date.now() });
    saveXsourceCache();
  }
  return url;
}

// Last path segment as a searchable title. Episode URLs end in the episode
// number ("/watch/one-piece/1180"), so walk back to the anime slug — callers
// resolving from an episode URL must get "one piece", not "1180". Route words
// ("anime", "watch", …) are never useful as a title and yield "".
function titleFromSlug(url: string): string {
  try {
    const parts = decodeURIComponent(new URL(url).pathname.replace(/\/$/, ""))
      .split("/")
      .filter(Boolean);
    let slug = parts.pop() || "";
    if (/^\d+$/.test(slug)) slug = parts.pop() || slug;
    if (/^(?:watch|anime|episode|titles|movies?)$/i.test(slug)) return "";
    return slug.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

type EpisodesPayload = {
  success: boolean;
  data: AnimeDetail & { episodes4up?: Episode[]; merged?: { anime4up: string } | null };
};

async function fetchEpisodesFresh(animeUrl: string, priority = false): Promise<EpisodesPayload> {
  if (animeUrl.startsWith("https://www.stardima.com/")) {
    const { dubDetail } = require("./stardima") as typeof import("./stardima");
    const payload = { success: true, data: await dubDetail(animeUrl) };
    void writeCache(DETAIL_CACHE_PREFIX + animeUrl, payload);
    return payload;
  }
  // anime3rb anime pages aren't witanime/anime4up shaped, so they're scraped
  // via the static title-page parser instead of the WebView episode scraper.
  // This lets anime that live ONLY on anime3rb (surfaced by search) open as a
  // first-class detail page with a full, playable episode list.
  if (/anime3rb\.com/i.test(animeUrl)) {
    const a = await scrapeAnime3rbTitlePage(animeUrl);
    const payload: EpisodesPayload = {
      success: !!a,
      data: {
        title: cleanAnimeTitle(a?.title),
        poster: a?.poster || "",
        banner: a?.poster || "",
        synopsis: cleanSynopsis(a?.synopsis),
        genres: a?.genres || [],
        rating: null,
        metadata: {},
        externalLinks: [],
        relatedAnime: [],
        totalEpisodes: a?.episodes.length || 0,
        episodes: a?.episodes || [],
        episodes4up: [],
        merged: null,
      },
    };
    if (payload.data.episodes.length > 0) {
      void writeCache(DETAIL_CACHE_PREFIX + animeUrl, payload);
      // Scout upload to the crowdsourced cloud cache so the next user of any
      // device renders this anime3rb page instantly. Only a payload with real
      // episodes is shared — never an empty/failed scrape.
      if (payload.data.episodes.length > 0)
        void writeCloudMetadata(animeUrl, payload, payload.data.episodes.length, payload.data.title);
    }
    return payload;
  }
  // Fast path: primary source only. Cross-source enrichment is fetched in
  // the background via fetchEpisodesUp4 — see the detail screen.
  const d = await scrapeEpisodesPage(animeUrl, priority);
  const payload: EpisodesPayload = {
    success: true,
    data: {
      title: cleanAnimeTitle(d.title),
      poster: d.poster,
      banner: d.poster,
      synopsis: cleanSynopsis(d.synopsis),
      genres: d.genres,
      rating: null,
      metadata: {},
      externalLinks: [],
      relatedAnime: [],
      totalEpisodes: d.episodes.length,
      episodes: d.episodes,
      episodes4up: [],
      merged: null,
    },
  };
  // Scout upload to the crowdsourced cloud cache (only when the scrape actually
  // produced episodes — a zero-episode detail page is usually a failed scrape
  // and must not poison the shared cache).
  if (payload.data.episodes.length > 0) {
    void writeCache(DETAIL_CACHE_PREFIX + animeUrl, payload);
    void writeCloudMetadata(animeUrl, payload, payload.data.episodes.length, payload.data.title);
  }
  return payload;
}

// Cheap change detector for the detail-page SWR push: a newly-aired episode
// changes the episode count (and a lead href), so this catches every visible
// update without deep-comparing the whole payload.
function detailSignature(p: EpisodesPayload): string {
  const eps = p.data.episodes;
  return `${p.data.totalEpisodes}:${eps.map((e) => `${e.number}:${e.href || ""}`).join("|")}`;
}

// Dedupe concurrent scrapes of the SAME anime URL: the home For You rail
// warms a resolved card's detail payload in the background, and the detail
// screen opening that same card moments later must SHARE that one scrape
// instead of queueing a second WebView job behind the serial scraper bus.
const episodesFreshInflight = new Map<string, Promise<EpisodesPayload>>();
function fetchEpisodesFreshOnce(animeUrl: string, priority = false): Promise<EpisodesPayload> {
  const existing = episodesFreshInflight.get(animeUrl);
  if (existing) return existing;
  const p = fetchEpisodesFresh(animeUrl, priority).finally(() => episodesFreshInflight.delete(animeUrl));
  episodesFreshInflight.set(animeUrl, p);
  return p;
}

/** True when a fresh detail payload is already on disk. Warm-ups check this
 *  first: calling fetchEpisodes on a cached-but-not-brand-new entry starts a
 *  background re-scrape, which a speculative warm-up must never cause. */
export async function hasFreshEpisodes(animeUrl: string): Promise<boolean> {
  const entry = await readCacheEntry<EpisodesPayload>(DETAIL_CACHE_PREFIX + animeUrl, DETAIL_CACHE_TTL).catch(() => null);
  return !!entry?.data?.success && (entry.data.data?.episodes?.length ?? 0) > 0;
}

// Press-in warm-up (Phase 4 of the speed pass): a poster's detail load starts
// on touch-down instead of after the tap + screen transition, so the opened
// page joins a request that is already in flight (fetchEpisodesFreshOnce is
// single-flight). Speculative, so it is cheap by construction: skipped when a
// fresh payload is on disk, at most once per href per 2 minutes, and globally
// rate-limited so a scroll that brushes many cards can't start a burst.
const warmedDetailAt = new Map<string, number>();
let lastDetailWarmAt = 0;
export function warmAnimeDetail(animeUrl: string | null | undefined): void {
  if (!animeUrl || !/^https?:\/\//i.test(animeUrl)) return;
  const now = Date.now();
  if (now - lastDetailWarmAt < 1200) return;
  const last = warmedDetailAt.get(animeUrl);
  if (last && now - last < 120_000) return;
  lastDetailWarmAt = now;
  warmedDetailAt.set(animeUrl, now);
  if (warmedDetailAt.size > 100) {
    for (const [k, ts] of warmedDetailAt) if (now - ts > 120_000) warmedDetailAt.delete(k);
  }
  void hasFreshEpisodes(animeUrl)
    .then((fresh) => (fresh ? null : fetchEpisodes(animeUrl)))
    .catch(() => {});
}

export async function fetchEpisodes(animeUrl: string, onUpdated?: (p: EpisodesPayload) => void, options: { forceRefresh?: boolean } = {}): Promise<EpisodesPayload> {
  // anime4up mirror links (*.shop) from older caches/history → canonical host.
  animeUrl = canonicalSourceUrl(animeUrl);
  // Re-clean the title AND synopsis on every return path so entries
  // cached/uploaded by an older build display cleanly too. Crucial for the
  // synopsis: older builds (and anime3rb's og:description fallback) cached SEO
  // boilerplate as the "story" ("مشاهدة وتحميل … اون لاين بجودة عالية …
  // Anime3rb أنمي عرب"). The live scrape already nukes that via cleanSynopsis,
  // but a cache/cloud HIT skipped re-cleaning, so the junk wall persisted under
  // the genres on every reopen. Re-running cleanSynopsis collapses pure
  // boilerplate to "" and the synopsis block simply hides.
  const clean = (p: EpisodesPayload): EpisodesPayload => {
    if (p?.data) {
      p.data.title = cleanAnimeTitle(p.data.title);
      p.data.synopsis = cleanSynopsis(p.data.synopsis);
      // Cached/cloud payloads written before the mirror fix carry *.shop links.
      for (const ep of p.data.episodes || []) if (ep?.href) ep.href = canonicalSourceUrl(ep.href);
    }
    return p;
  };
  const priority = !!onUpdated || !!options.forceRefresh;
  if (options.forceRefresh) return clean(await fetchEpisodesFreshOnce(animeUrl, priority));
  // Read-through cache, fastest tier first:
  // 1) On-device cache — instant, offline-capable. Revalidate in the background
  //    and PUSH the fresh payload to the open screen when it visibly changed,
  //    so a newly-aired episode shows without a manual refresh.
  const entry = await readCacheEntry<EpisodesPayload>(DETAIL_CACHE_PREFIX + animeUrl, DETAIL_CACHE_TTL);
  const cached = entry?.data ?? null;
  if (cached?.success && cached.data.episodes.length > 0) {
    if (Date.now() - entry!.ts < 60_000) return clean(cached);
    void fetchEpisodesFreshOnce(animeUrl, priority)
      .then((fresh) => {
        if (onUpdated && fresh?.success && fresh.data.episodes.length > 0 && detailSignature(fresh) !== detailSignature(cached))
          onUpdated(clean(fresh));
      })
      .catch(() => {});
    return clean(cached);
  }
  if (animeUrl.startsWith("https://www.stardima.com/")) return fetchEpisodesFreshOnce(animeUrl, priority);
  // 2) Shared cache supplies the first paint; an open detail page still
  //    revalidates, since new episodes can arrive within the cloud's 6h TTL.
  const cloud = await withTimeout(readCloudMetadata<EpisodesPayload>(animeUrl), 2500, null).catch(() => null);
  if (cloud?.payload?.success && cloud.payload.data.episodes.length > 0) {
    void writeCache(DETAIL_CACHE_PREFIX + animeUrl, cloud.payload);
    if (cloud.stale || onUpdated)
      void fetchEpisodesFreshOnce(animeUrl, priority)
        .then((fresh) => {
          if (onUpdated && fresh?.success && fresh.data.episodes.length > 0 && detailSignature(fresh) !== detailSignature(cloud.payload))
            onUpdated(clean(fresh));
        })
        .catch(() => {});
    return clean(cloud.payload);
  }
  // 3) Cold path — live scrape on the residential IP, then scout-upload.
  return clean(await fetchEpisodesFreshOnce(animeUrl, priority));
}

/**
 * Background enrichment: find the cross-source anime URL and scrape its
 * episode list so the UI can show "both sources" badges and pass url4up to
 * the watch screen. Called separately from fetchEpisodes so the primary
 * scrape never has to wait on this.
 */
export async function fetchEpisodesUp4(
  animeUrl: string,
  title: string | null,
  options: { forceRefresh?: boolean; onUpdated?: (data: { merged: { anime4up: string } | null; episodes4up: Episode[] }) => void } = {},
): Promise<{ merged: { anime4up: string } | null; episodes4up: Episode[] }> {
  animeUrl = canonicalSourceUrl(animeUrl);
  const isAnime4up = isAnime4upUrl(animeUrl);
  if (isAnime4up) {
    // anime4up is the primary; reuse the payload fetchEpisodes just scraped
    // (written to the detail cache) instead of scraping the same page a second
    // time — two identical 35s WebView jobs per detail open.
    const detail = await readCache<EpisodesPayload>(DETAIL_CACHE_PREFIX + animeUrl, DETAIL_CACHE_TTL);
    if (!options.forceRefresh && detail?.data?.episodes?.length) {
      return { merged: { anime4up: animeUrl }, episodes4up: detail.data.episodes };
    }
    const d = await scrapeEpisodesPage(animeUrl).catch(() => null);
    return { merged: { anime4up: animeUrl }, episodes4up: d?.episodes ?? [] };
  }

  // Check up4-episodes cache first. Entries cached before the mirror fix hold
  // *.shop links — canonicalize on the way out.
  const cacheKey = UP4_CACHE_PREFIX + animeUrl;
  const canon = (data: { merged: { anime4up: string } | null; episodes4up: Episode[] }) => {
    if (data?.merged?.anime4up) data.merged.anime4up = canonicalSourceUrl(data.merged.anime4up);
    for (const ep of data?.episodes4up || []) if (ep?.href) ep.href = canonicalSourceUrl(ep.href);
    return data;
  };
  return canon(await swr(cacheKey, UP4_CACHE_TTL, async () => {
    const lookupTitle = title || titleFromSlug(animeUrl);
    if (!lookupTitle) return { merged: null, episodes4up: [] };
    const crossUrl = await getCrossSourceUrl(lookupTitle, "witanime").catch(() => null);
    if (!crossUrl) return { merged: null, episodes4up: [] };
    const up4 = await scrapeEpisodesPage(crossUrl).catch(() => null);
    return { merged: { anime4up: crossUrl }, episodes4up: up4?.episodes ?? [] };
  }, (data) => data.episodes4up.length > 0, {
    ...options,
    revalidateAfterMs: 60_000,
    onUpdated: options.onUpdated ? (data) => options.onUpdated!(canon(data)) : undefined,
  }));
}

// ── Witanime anime-page recommendation widgets ──
// The detail page's "ذات صلة" (مقترحة) and "قد يعجبك أيضًا" rails come from the
// Witanime anime page itself — one static GET + parse, no WebView. Pages opened
// from another source resolve their Witanime URL by title first (memoized).
export interface RelatedAnimeCard {
  title: string;
  href: string;
  image: string | null;
  type: string | null;
  /** AniList-style relation mark ("الموسم القادم" / "الموسم السابق" / "تكملة" …)
   * derived from the source page's own titles/formats. Related rail only. */
  mark?: string;
}

export interface WitanimeSections {
  related: RelatedAnimeCard[];
  mayLike: RelatedAnimeCard[];
}

// v4: related cards now carry an AniList-style relation mark — earlier caches
// hold cards without it.
const WIT_SECTIONS_CACHE_PREFIX = "@wit_sections_v4:";
const WIT_SECTIONS_TTL = 6 * 60 * 60 * 1000; // 6 h

const emptySections = (): WitanimeSections => ({ related: [], mayLike: [] });

// Resolve a Witanime anime page by title with the SAME season-aware,
// ambiguity-rejecting matcher the episode resolver uses. A plain cross-source
// title search could lock onto another season/spin-off, which surfaced a
// different anime's rail. Direct static search only — no WebView.
//
// The name list it searches and scores includes decoration-stripped spellings
// ("Bleach (2022)" → "Bleach", years dropped) and the source page's own slug
// ("bleach-sennen-kessen-hen" → the site's romaji form), so symbols/format
// differences on either side don't block the match. The full list is returned
// with the href so the caller's page-identity check uses the same spellings.
async function resolveWitanimeAnimeForTitle(
  title: string,
  animeHref?: string | null,
): Promise<{ href: string; names: string[]; cardTitle: string } | null> {
  if (!title) return null;
  const names = witSearchNames(title, animeHref ? titleFromSlug(animeHref) : "");
  const tried = new Set<string>();
  const cards: WitCard[] = [];
  const find = async (queries: string[]) => {
    for (const query of [...new Set(queries)]) {
      if (!query || tried.has(query)) continue;
      tried.add(query);
      const results = await searchWitanimeDirect(query).catch(() => null);
      if (results?.length) cards.push(...results);
      // allowLoose: rails-only (see matchWitanimeTitle) — the site often files
      // an anime under a longer official title than the one we scraped.
      const match = await matchWitanimeBatch(names, cards, tm_seasonNum, { allowLoose: true });
      if (match) return match;
    }
    return null;
  };
  let found = await find(sourceSearchQueries(title, 4));
  if (found) return { href: found, names, cardTitle: cards.find((card) => card.href === found)?.title || "" };
  const alt = await getAltTitles(title).catch(() => []);
  names.push(...alt.filter((name) => !names.includes(name)).slice(0, 4));
  found = await find(names.slice(1).flatMap((name) => sourceSearchQueries(name, 2)));
  return found ? { href: found, names, cardTitle: cards.find((card) => card.href === found)?.title || "" } : null;
}

// The fetched page must really be this anime — a search result can be a
// renamed/redirected page. Reuses the matcher's cleaning + variant scoring
// against EVERY name the anime is known by (title, decoration-stripped forms,
// slug, aliases) plus the matched card's own title, so a page matched via an
// alias or a long official title isn't vetoed after being resolved.
function witanimePageMatchesTitle(names: string[], pageTitle: string): boolean {
  if (!pageTitle) return true; // unparseable title: trust the matcher's pick
  return witTitleScore(names, pageTitle) >= 0.8;
}

export async function fetchWitanimeSections(
  animeHref: string | null | undefined,
  title: string,
): Promise<WitanimeSections> {
  const toCard = (card: WitCard): RelatedAnimeCard => ({
    title: card.title,
    href: card.href,
    image: imgOrEmpty(card.image),
    type: card.type,
  });
  const key = WIT_SECTIONS_CACHE_PREFIX + (title || animeHref || "").toLowerCase().trim();
  if (!title && !animeHref) return emptySections();
  const cached = await readCache<WitanimeSections>(key, WIT_SECTIONS_TTL);
  if (cached) return cached;
  const direct = animeHref && /witanime\./i.test(animeHref) ? animeHref : null;
  let url = direct;
  let names = [title];
  if (!url && title) {
    const resolved = await resolveWitanimeAnimeForTitle(title, animeHref);
    if (resolved) {
      url = resolved.href;
      names = resolved.cardTitle && !resolved.names.includes(resolved.cardTitle)
        ? [...resolved.names, resolved.cardTitle]
        : resolved.names;
    }
  }
  if (!url) return emptySections();
  const sections = await fetchWitanimeAnimeSections(url).catch(() => null);
  if (!sections) return emptySections();
  // Only a page found by SEARCH needs the identity check; a page the user
  // opened directly is authoritative.
  if (!direct && title && !witanimePageMatchesTitle(names, sections.title)) return emptySections();
  const bases = [...names, sections.title];
  const payload: WitanimeSections = {
    // The site's related rail is padded with genre-similar suggestions when an
    // anime has no genuine relations — keep only entries that share the base
    // title (either spelling). An empty result falls back to AniList upstream.
    related: witRelatedCards(bases, sections.related).map((card) => ({
      ...toCard(card),
      mark: witRelationMark(bases, card, tm_seasonNum),
    })),
    mayLike: sections.mayLike.map(toCard),
  };
  if (payload.related.length > 0 || payload.mayLike.length > 0) void writeCache(key, payload);
  return payload;
}

// Public resolver for an anime's Witanime page (or null). The detail page only
// knows the Witanime URL when the anime was opened FROM Witanime — a completion
// record written on an anime4up / anime3rb page then carries no Witanime href,
// and Witanime-sourced poster cards look that record up BY href, so their badge
// never lit up. Memoized per title for the session (a null is remembered too, so
// the recording effect's re-fires don't re-run the rate-limited search).
const witAnimeUrlCache = new Map<string, Promise<string | null>>();
export function findWitanimeAnimeUrl(title: string): Promise<string | null> {
  const key = (title || "").toLowerCase().trim();
  if (!key) return Promise.resolve(null);
  if (!witAnimeUrlCache.has(key)) {
    witAnimeUrlCache.set(key, getCrossSourceUrl(title, "anime4up").catch(() => null));
  }
  return witAnimeUrlCache.get(key)!;
}

// Same idea, the other direction: the anime's anime4up page (or null). The
// detail page only knows it when episodes merged from anime4up, so a record
// written on a witanime/anime3rb page would miss it — and anime4up-sourced
// rails (recent feed, seasons) look records up BY that href.
const up4AnimeUrlCache = new Map<string, Promise<string | null>>();
export function findAnime4upAnimeUrl(title: string): Promise<string | null> {
  const key = (title || "").toLowerCase().trim();
  if (!key) return Promise.resolve(null);
  if (!up4AnimeUrlCache.has(key)) {
    up4AnimeUrlCache.set(key, getCrossSourceUrl(title, "witanime").catch(() => null));
  }
  return up4AnimeUrlCache.get(key)!;
}

// ── anime4up episode-level resolution (pagination-aware) ──
// anime4up anime pages only list the newest ~40 episodes on page 1 (One Piece
// spans 25 pages), so the episode-list match above can NEVER find an older
// episode — which made anime4up servers permanently absent for catch-up
// watching. This resolves a single episode by anime title + number, walking
// the pagination toward the requested number. Only successful resolutions are
// cached (anime4up is intermittently empty under its ad gates / rate limits;
// caching a null for 24h would permanently block retries), and successes are
// persisted so revisits after an app restart skip the search + list fetches.
const up4EpUrlCache = new Map<string, { url: string; ts: number }>();
const UP4_EP_URL_PREFIX = "@up4_ep_url_v2:";
// Resolved anime page per title (session) so later episodes skip the search,
// and titles whose alt-name bridge already ran (it costs Jikan + searches).
const up4AnimeByTitle = new Map<string, string>();
const up4BridgeTried = new Set<string>();
export async function resolveUp4EpisodeUrl(animeTitle: string, epNumber: number): Promise<string | null> {
  if (!animeTitle || epNumber == null) return null;
  const key = `${animeTitle.toLowerCase().trim()}#${epNumber}`;
  const hit = up4EpUrlCache.get(key);
  if (hit && Date.now() - hit.ts < UP4_CACHE_TTL) return hit.url;
  const stored = await readCache<string>(UP4_EP_URL_PREFIX + key, UP4_CACHE_TTL);
  if (stored) { up4EpUrlCache.set(key, { url: stored, ts: Date.now() }); return stored; }
  const titleKey = animeTitle.toLowerCase().trim();
  let animeUrl: string | null = up4AnimeByTitle.get(titleKey) || null;
  for (const v of animeUrl ? [] : searchVariants(animeTitle)) {
    try {
      // Score against the full title so season disambiguation survives.
      animeUrl = await searchAnime4upDirect(v, animeTitle);
    } catch { animeUrl = null; }
    if (animeUrl) break;
  }
  if (!animeUrl && !up4BridgeTried.has(titleKey)) {
    // anime4up indexed it under another name (English vs romaji, a different
    // romanization). Retry with every Latin name MAL knows, re-attaching the
    // season so "X Season 2" can't land on season 1's page.
    up4BridgeTried.add(titleKey);
    const season = tm_seasonNum(animeTitle);
    const alts = await withTimeout(getAltTitles(animeTitle), 15_000, []).catch(() => [] as string[]);
    for (const alt of alts) {
      if (!/[a-z]/i.test(alt)) continue;
      const altTitle = season >= 2 && tm_seasonNum(alt) !== season ? `${alt} Season ${season}` : alt;
      if (altTitle.toLowerCase().trim() === titleKey) continue;
      for (const v of searchVariants(altTitle).slice(0, 3)) {
        animeUrl = await searchAnime4upDirect(v, altTitle).catch(() => null);
        if (animeUrl) break;
      }
      if (animeUrl) break;
    }
  }
  if (!animeUrl) return null;
  up4AnimeByTitle.set(titleKey, animeUrl);
  let url: string | null = null;
  try {
    url = await findUp4EpisodeAcrossPages(animeUrl, epNumber);
  } catch {}
  if (url) {
    up4EpUrlCache.set(key, { url, ts: Date.now() });
    void writeCache(UP4_EP_URL_PREFIX + key, url);
  }
  return url;
}

// MAL id per title, persisted: one Jikan lookup per anime instead of per
// episode. Only hits are stored — a miss is usually Jikan rate-limiting.
const MAL_ID_PREFIX = "@mal_id_v1:";
const malIdMem = new Map<string, Promise<number | null>>();
function cachedMalId(title: string): Promise<number | null> {
  const key = title.toLowerCase().replace(/\s+/g, " ").trim();
  if (!key || !/[a-z]/i.test(key)) return Promise.resolve(null);
  if (!malIdMem.has(key)) {
    malIdMem.set(key, (async () => {
      const stored = await readCache<number>(MAL_ID_PREFIX + key, 30 * 24 * 60 * 60 * 1000);
      if (stored) return stored;
      const id = await withTimeout(getMalId(title), 15_000, null).catch(() => null);
      if (id) void writeCache(MAL_ID_PREFIX + key, id);
      else malIdMem.delete(key);
      return id;
    })());
  }
  return malIdMem.get(key)!;
}

// anime4up's MAL-addressed HLS players for an episode (see
// fetchAnime4upMalPlayer). Title-independent, so it works even when anime4up
// lists the anime under a name no title search would match.
async function fetchAnime4upServersByMal(titles: string[], episode: number): Promise<RawServer[]> {
  for (const title of titles) {
    const malId = await cachedMalId(title);
    if (!malId) continue;
    return fetchAnime4upMalPlayer(malId, episode, title).catch(() => []);
  }
  return [];
}

// ── anime3rb (third server source) ──
// anime3rb's episode URLs are constructible (/episode/<slug>/<number>), so
// resolving an episode is just "find the title page once, then append the
// number". The title resolution result is cached in memory AND persisted so
// every later episode of the same anime resolves instantly. Mirrors the
// anime4up lesson: only successful resolutions are cached — caching a miss
// for 24h would permanently block retries while the site is briefly flaky.
const a3rbTitleCache = new Map<string, { url: string; ts: number }>();
// v2: bumped to discard slug mappings written by the pre-Roman-season build,
// which resolved later seasons ("Mushoku Tensei III") to season 1's page and
// re-wrote that wrong slug on every hit so it never aged out. A fresh key forces
// re-resolution with the season-aware logic (which correctly returns nothing
// when a later season isn't on anime3rb).
// v3: bumped to discard slug mappings that predate the year/format
// disambiguation — franchises with an old film + a new TV remake ("Koukaku
// Kidoutai" 1995 vs "Koukaku Kidoutai (TV)" 2026) could be locked onto the OLD
// entry, and the wrong slug was re-written on every hit so it never aged out.
const A3RB_TITLE_PREFIX = "@a3rb_title_v3:";
// Titles whose alt-name bridge has run, and when. A bridge that GOT names but
// still found nothing won't change between the watch screen's retries, so it
// runs once per session; a bridge whose name lookups came back empty (Jikan and
// AniList both down/slow) may run again after A3RB_BRIDGE_RETRY_MS instead of
// being written off for the whole session.
const a3rbBridgeTried = new Map<string, number>();
const A3RB_BRIDGE_RETRY_MS = 10 * 60 * 1000;

// Cache-only lookup of an anime's resolved anime3rb title URL — no network.
// Lets the watch path use a known slug instantly and otherwise fall through to
// the fast direct-slug probe before paying for the full resolver.
async function peekAnime3rbTitleUrl(animeTitle: string): Promise<string | null> {
  const key = animeTitle.toLowerCase().trim();
  const hit = a3rbTitleCache.get(key);
  if (hit && Date.now() - hit.ts < UP4_CACHE_TTL) return hit.url;
  const stored = await readCache<string>(A3RB_TITLE_PREFIX + key, UP4_CACHE_TTL);
  if (stored) { a3rbTitleCache.set(key, { url: stored, ts: Date.now() }); return stored; }
  return null;
}

// Persist a confirmed title URL so later episodes of the same anime are instant.
function rememberAnime3rbTitleUrl(animeTitle: string, url: string) {
  const key = animeTitle.toLowerCase().trim();
  a3rbTitleCache.set(key, { url, ts: Date.now() });
  void writeCache(A3RB_TITLE_PREFIX + key, url);
}

async function resolveAnime3rbTitleUrl(animeTitle: string): Promise<string | null> {
  if (isAnime3rbBlocked()) return null;
  if (!animeTitle) return null;
  const key = animeTitle.toLowerCase().trim();
  const cached = await peekAnime3rbTitleUrl(animeTitle);
  if (cached) return cached;
  // What AniList knows about this anime (release year, film vs series). Franchises
  // with an old film AND a new TV remake share the base name, so title matching
  // alone can lock onto the wrong entry ("Koukaku Kidoutai" 1995 instead of the
  // 2026 TV remake). Null-safe: when AniList can't resolve the title, matching
  // falls back to title-only behaviour.
  const want = await getAnimeYearType(animeTitle).catch(() => null);
  // Slug guessing first: anime3rb's slugs derive cleanly from romaji titles,
  // so this lands in one or two cheap GETs for the vast majority of anime.
  let url = await searchAnime3rbDirect(animeTitle, want).catch(() => null);
  if (!url) {
    // Catalog matching second: anime3rb's daily titles sitemap (one plain
    // GET, cached in-memory) covers anime whose slug can't be guessed —
    // different romanization, alt-name-only indexing, shortened titles.
    url = await searchAnime3rbCatalog(animeTitle, want).catch(() => null);
  }
  if (!url && want) {
    // Same-base family scan: the new TV remake of an old franchise lives at a
    // "-tv"/suffixed slug no guess produces, so only a year/format-filtered
    // scan of the whole family finds it. No extra fetches for ordinary anime.
    url = await searchAnime3rbFamily(animeTitle, want).catch(() => null);
  }
  // NOTE: no /search fallback. anime3rb's /search sits behind a Cloudflare
  // managed challenge, so failing fast here lets the watch screen's retry
  // loop converge instead of pinning a doomed request.
  const bridgeAt = a3rbBridgeTried.get(key);
  if (!url && (bridgeAt == null || (bridgeAt > 0 && Date.now() - bridgeAt > A3RB_BRIDGE_RETRY_MS))) {
    // Cross-language bridge — the main reason anime3rb "sometimes doesn't show".
    // witanime/anime4up may hand us an Arabic title, or a romanization anime3rb
    // doesn't index under (King's Game ↔ Ousama Game, Re:Zero ↔ rezero). Ask
    // Jikan for the anime's other names and retry the slug + catalog match with
    // each Latin one (anime3rb's slugs are Latin). This is the SAME bridge the
    // search screen uses, and getAltTitles caches its result so retries are free.
    a3rbBridgeTried.set(key, Date.now());
    // getAltTitles cleans the season off the query before hitting Jikan, so its
    // names are the BASE franchise names (season 1's). Bridging them as-is for a
    // later season would match the WRONG season's page (wrong episode numbering).
    // So detect the wanted season and, for season >= 2, RE-ATTACH it to each alt
    // name — a3rbSlugVariants then builds the correct season's slugs and
    // probeA3rbTitlePage's own season check keeps the match locked to that
    // season. This lets later-season anime resolve their anime3rb page too
    // (previously they were skipped entirely, the main reason "a lot of animes"
    // never showed anime3rb servers).
    // Pass the ORIGINAL-case title so Roman-numeral seasons ("Mushoku Tensei
    // III") are detected — the lowercased `key` would hide the uppercase-roman
    // discriminator that keeps a stray "v"/"x" from being read as a season.
    const seasonNum = tm_seasonNum(animeTitle);
    // Two independent name sources — Jikan and AniList — so one being slow or
    // unreachable doesn't leave the anime without anime3rb servers.
    const [jikanAlts, aniListAlts] = await Promise.all([
      withTimeout(getAltTitles(animeTitle), 15_000, [] as string[]).catch(() => [] as string[]),
      withTimeout(getAniListAltTitles(animeTitle), 12_000, [] as string[]).catch(() => [] as string[]),
    ]);
    const seenAlt = new Set<string>();
    const alts = [...jikanAlts, ...aniListAlts].filter((alt) => {
      const k = alt.toLowerCase().trim();
      return !seenAlt.has(k) && !!seenAlt.add(k);
    });
    // Names in hand → this outcome is final for the session (0 = never retry).
    if (alts.length) a3rbBridgeTried.set(key, 0);
    for (const alt of alts) {
      if (!/[a-z]/i.test(alt)) continue;            // need Latin script for the slug
      // Re-attach the season marker for later seasons; season 1 / no-season
      // titles probe the alt name as-is. An alt that already names its season
      // ("Ao Ashi 2nd Season") is used as-is — doubling it would garble slugs.
      const altQ = seasonNum >= 2 && tm_seasonNum(alt) !== seasonNum ? `${alt} season ${seasonNum}` : alt;
      if (altQ.toLowerCase().trim() === key) continue; // already tried as the primary
      url =
        (await searchAnime3rbDirect(altQ, want).catch(() => null)) ||
        (await searchAnime3rbCatalog(altQ, want).catch(() => null));
      if (url) break;
    }
  }
  if (url) {
    a3rbTitleCache.set(key, { url, ts: Date.now() });
    void writeCache(A3RB_TITLE_PREFIX + key, url);
  }
  return url;
}

// Built anime3rb server lists, keyed by `${titleKey}#${epNum}`. The playerUrl
// embedded in each server carries a token (~expires), so the TTL is short. This
// makes re-opening an episode — and, crucially, a PREFETCHED next episode while
// binge-watching — play instantly with no fetch at all.
const a3rbServersMem = new Map<string, { servers: RawServer[]; ts: number }>();
const A3RB_SERVERS_TTL = 12 * 60 * 1000;
const a3rbServerRequests = createRequestCache<RawServer[]>(A3RB_SERVERS_TTL);
function a3rbServersKey(animeTitle: string, epNumber: number) {
  return `${animeTitle.toLowerCase().trim()}#${epNumber}`;
}

// Warm the caches for an episode the user is LIKELY to watch next (called from
// the watch screen for epNum±1 while the current one plays). Fire-and-forget;
// fetchAnime3rbServers stores the result, so the actual tap is instant.
export function prefetchAnime3rbServers(animeTitle: string, epNumber: number): void {
  if (!animeTitle || epNumber == null || epNumber < 1) return;
  if (a3rbServersMem.has(a3rbServersKey(animeTitle, epNumber))) return;
  void fetchAnime3rbServers(animeTitle, epNumber).catch(() => {});
}

// Servers for an episode by anime title + episode number. Returns [] on any
// miss (unknown anime, episode not yet uploaded, transient fetch failure).
// Explicit refresh is the retry boundary; identical in-flight calls coalesce.
async function fetchAnime3rbServersFresh(animeTitle: string, epNumber: number): Promise<RawServer[]> {
  if (!animeTitle || epNumber == null) return [];
  // anime3rb firewall-blocks this device: fail instantly so the other sources'
  // servers aren't held behind doomed lookups (re-probed every 30 min).
  if (isAnime3rbBlocked()) return [];
  const epUrlFor = (slug: string) => `https://anime3rb.com/episode/${slug}/${epNumber}`;
  const memKey = a3rbServersKey(animeTitle, epNumber);

  // 0) Already built (re-open or prefetch hit) — instant, no network.
  const mem = a3rbServersMem.get(memKey);
  if (mem && Date.now() - mem.ts < A3RB_SERVERS_TTL) return mem.servers;
  const remember = (servers: RawServer[]) => {
    if (servers.length) a3rbServersMem.set(memKey, { servers, ts: Date.now() });
    return servers;
  };

  // 1) Known slug (cache hit) — one episode-page fetch, straight to servers.
  const cachedTitle = await peekAnime3rbTitleUrl(animeTitle);
  if (cachedTitle) {
    const slug = cachedTitle.replace(/\/+$/, "").split("/").pop();
    if (slug) {
      const servers = await scrapeAnime3rbEpisodeServers(epUrlFor(slug)).catch(() => [] as RawServer[]);
      if (servers.length) return remember(servers);
      // Cached slug yielded nothing (episode not on anime3rb yet, or stale
      // mapping) — fall through to the guess/resolve paths below.
    }
  }

  // 2) Fast direct-slug path: try the EXACT slug guesses' episode URLs directly.
  // The episode page itself proves the slug (it carries video_url only for the
  // right anime), so this skips a whole separate title-page fetch — which on
  // device is frequently a slow WebView Cloudflare render. Wrong guesses 404 on
  // a cheap raw GET (no WebView escalation), so the overhead is tiny. The first
  // slug that produces servers is remembered so later episodes are instant.
  for (const slug of anime3rbExactSlugs(animeTitle)) {
    const servers = await scrapeAnime3rbEpisodeServers(epUrlFor(slug)).catch(() => [] as RawServer[]);
    if (servers.length) {
      rememberAnime3rbTitleUrl(animeTitle, `https://anime3rb.com/titles/${slug}`);
      return remember(servers);
    }
  }

  // 3) Full resolver (catalog sitemap + Jikan cross-language bridge) for anime
  // whose slug can't be guessed. Verifies the title page, then builds the URL.
  const titleUrl = await resolveAnime3rbTitleUrl(animeTitle);
  if (!titleUrl) return [];
  const slug = titleUrl.replace(/\/+$/, "").split("/").pop();
  if (!slug) return [];
  return remember(await scrapeAnime3rbEpisodeServers(epUrlFor(slug)).catch(() => [] as RawServer[]));
}

export function fetchAnime3rbServers(animeTitle: string, epNumber: number): Promise<RawServer[]> {
  if (!animeTitle || epNumber == null) return Promise.resolve([]);
  const key = a3rbServersKey(animeTitle, epNumber);
  return a3rbServerRequests.run(
    key,
    () => fetchAnime3rbServersFresh(animeTitle, epNumber),
    { valid: (servers) => servers.length > 0 },
  );
}

// Servers for a KNOWN anime3rb episode URL (no title/number resolution needed).
// Used when an anime3rb episode is the primary source on the watch screen.
export async function fetchAnime3rbServersByUrl(episodeUrl: string): Promise<RawServer[]> {
  if (!episodeUrl) return [];
  return scrapeAnime3rbEpisodeServers(episodeUrl).catch(() => [] as RawServer[]);
}

// Public resolver for an anime's anime3rb /titles/<slug> page (or null).
export async function findAnime3rbAnimeUrl(animeTitle: string): Promise<string | null> {
  return resolveAnime3rbTitleUrl(animeTitle).catch(() => null);
}

// On-device diagnostic: walks the whole anime3rb chain for a title + episode and
// returns a human-readable trace of each step, so a "no Anime3rb server" report
// can be pinpointed on the actual phone/network (where it works from a desktop).
// Surfaced on the /scraper-debug screen.
export async function diagnoseAnime3rb(title: string, epNum: number): Promise<string> {
  const log: string[] = [];
  const stamp = (label: string, v: any) => log.push(`${label}: ${v}`);
  try {
    const t0 = Date.now();
    const titleUrl = await resolveAnime3rbTitleUrl(title).catch((e) => `ERR ${e?.message || e}`);
    stamp(`1) resolve title (${Date.now() - t0}ms)`, titleUrl || "NULL — title not found on anime3rb");
    if (!titleUrl || typeof titleUrl !== "string" || !/^https?:/.test(titleUrl)) {
      log.push("→ STOP: title resolution failed (slug guess + catalog + Jikan bridge all missed).");
      return log.join("\n");
    }
    const slug = titleUrl.replace(/\/+$/, "").split("/").pop();
    const episodeUrl = `https://anime3rb.com/episode/${slug}/${epNum}`;
    stamp("2) episode url", episodeUrl);
    const t1 = Date.now();
    const servers = await scrapeAnime3rbEpisodeServers(episodeUrl).catch((e) => {
      log.push(`   scrape ERR: ${e?.message || e}`);
      return [] as RawServer[];
    });
    stamp(`3) servers built (${Date.now() - t1}ms)`, servers.length);
    servers.forEach((s) => log.push(`   • ${s.name} [${s.provider}] ${s.iframeUrl.slice(0, 64)}`));
    if (servers.length === 0) {
      log.push("→ STOP: episode page reachable? player url / video_sources missing (CF block or wrong episode).");
      return log.join("\n");
    }
    const t2 = Date.now();
    const r = await resolveVideo(servers[0].iframeUrl, servers[0].provider).catch((e) => ({ success: false, error: e?.message || String(e) }));
    stamp(`4) extract play url (${Date.now() - t2}ms)`, r.success ? (r as any).data?.videoUrl?.slice(0, 90) : `FAIL — ${(r as any).error}`);
    log.push(r.success ? "→ OK: full chain works on this device/network." : "→ extraction failed (player page or CDN unreachable).");
  } catch (e: any) {
    log.push(`FATAL: ${e?.message || String(e)}`);
  }
  return log.join("\n");
}

// anime3rb's full episode list for an anime, for the detail page's cross-source
// union — so episodes missing from witanime/anime4up still appear (and stay
// playable, since each href is a real anime3rb episode URL). Cached 6h; a miss
// isn't cached so a flaky resolve can retry on the next visit.
const A3RB_EPS_PREFIX = "@a3rb_eps_v3:"; // v3: discard episode lists keyed by pre-disambiguation (wrong-version) title URLs
const A3RB_EPS_TTL = 6 * 60 * 60 * 1000;
export async function fetchAnime3rbEpisodes(animeTitle: string, options: { forceRefresh?: boolean; onUpdated?: (episodes: Episode[]) => void } = {}): Promise<Episode[]> {
  if (!animeTitle || !animeTitle.trim()) return [];
  const titleUrl = await resolveAnime3rbTitleUrl(animeTitle);
  if (!titleUrl) return [];
  const cacheKey = A3RB_EPS_PREFIX + titleUrl;
  return swr(cacheKey, A3RB_EPS_TTL, async () => {
    const detail = await scrapeAnime3rbTitlePage(titleUrl).catch(() => null);
    return (detail?.episodes || []).map((e) => ({
      title: e.title, number: e.number, type: e.type, screenshot: e.screenshot, href: e.href,
    }));
  }, (episodes) => episodes.length > 0, { ...options, revalidateAfterMs: 60_000 });
}

/* ── /recent ────────────────────────────────── */

export async function fetchRecent(page = 1, options: { forceRefresh?: boolean } = {}): Promise<{
  success: boolean;
  data: { page: number; episodes: EpisodeItem[]; hasNext: boolean };
}> {
  return swr(
    RECENT_CACHE_PREFIX + page,
    RECENT_CACHE_TTL,
    async () => {
      // Canonical path: witanime's own paginated new-episodes feed. Pages are
      // contiguous and strictly newest-first, so the see-all grid continues
      // the home rail's order page after page. The finished-show filter is
      // unnecessary here — it guards anime4up's archive, not this feed.
      // The feed is short (~4 pages) and its `hasOlder` flag marks the end.
      // Past it the pager clamps (response `page` < requested): that is the
      // end of THIS feed, not a failure. The see-all grid then continues with
      // fetchRecentArchive from ITS page 1 (the old code mapped page 5 here to
      // anime4up page 5, skipping archive pages 1-4).
      const wit = await fetchWitNewEpisodesDirect(page).catch(() => null);
      if (wit && wit.page > 0 && wit.page < page) {
        return { success: true, data: { page, episodes: [] as EpisodeItem[], hasNext: false } };
      }
      if (wit?.page === page && wit.episodes.length) {
        const episodes: EpisodeItem[] = wit.episodes.map((e) => ({
          title: e.title,
          href: e.href,
          image: imgOrEmpty(e.image),
          animeTitle: e.animeTitle,
          animeHref: e.animeHref,
          isNew: e.isNew,
        }));
        return { success: true, data: { page, episodes, hasNext: wit.hasNext } };
      }
      // Fallback when witanime is blocked: page 1 mirrors the home rail, later
      // pages scrape anime4up's archive.
      let r: Awaited<ReturnType<typeof scrapeRecent>>;
      if (page === 1) {
        const home = await fetchHome();
        const recent = home.data.sections.find((section) => section.id === "recently_updated");
        if (recent?.items.length) {
          return {
            success: true,
            data: { page, episodes: recent.items as EpisodeItem[], hasNext: true },
          };
        }
      }
      r = await scrapeRecent(page);
      // Fallback pages are anime4up's raw archive: backfill pollution applies.
      const fresh = await filterFinishedEpisodes(r.episodes);
      const episodes: EpisodeItem[] = fresh.map((e) => ({
        title: e.title,
        href: e.href,
        image: imgOrEmpty(e.image),
        animeTitle: e.animeTitle,
        animeHref: e.animeHref,
        isNew: e.isNew,
      }));
      return { success: true, data: { page, episodes, hasNext: r.hasNext ?? episodes.length > 0 } };
    },
    (d) => d.data.episodes.length > 0,
    options,
  );
}

/**
 * anime4up's recent-episodes archive, page by page, with its own numbering.
 * The see-all "new episodes" grid continues with this once witanime's short
 * feed ends. Archive pages are sparse (2-11 cards) and polluted by backfilled
 * finished series, so each page is run through the finished-show filter
 * (per-title cached). Overlap with witanime is removed by the caller's dedupe.
 */
export async function fetchRecentArchive(page = 1, opts: { directOnly?: boolean } = {}): Promise<{
  success: boolean;
  data: { page: number; episodes: EpisodeItem[]; hasNext: boolean };
}> {
  // `raw` = cards before the finished filter, so an all-filtered page still
  // counts as a real (cacheable) page rather than a failed scrape.
  type R = { success: boolean; data: { page: number; episodes: EpisodeItem[]; hasNext: boolean; raw?: number } };
  return swr<R>(
    RECENT_ARCHIVE_CACHE_PREFIX + page,
    RECENT_CACHE_TTL,
    async () => {
      // Background prefetch stays on the plain GET: the WebView fallback runs
      // on the serial scraper bus and would queue ahead of user-facing scrapes.
      const r = opts.directOnly
        ? await fetchAnime4upRecentPageDirect(page).then((x) => { if (!x) throw new Error("archive direct miss"); return x; })
        : await scrapeRecent(page);
      const fresh = await filterFinishedEpisodes(r.episodes);
      const episodes: EpisodeItem[] = fresh.map((e) => ({
        title: e.title,
        href: e.href,
        image: imgOrEmpty(e.image),
        animeTitle: e.animeTitle,
        animeHref: e.animeHref,
        isNew: e.isNew,
      }));
      // A page whose cards were ALL filtered is still a real page: keep going.
      return { success: true, data: { page, episodes, hasNext: r.hasNext ?? r.episodes.length > 0, raw: r.episodes.length } };
    },
    (d) => d.data.episodes.length > 0 || (d.data.raw ?? 0) > 0,
    // A page the grid just prefetched must not trigger a second network
    // round-trip when it is consumed a few seconds later.
    { revalidateAfterMs: 5 * 60_000 },
  );
}

/* ── /extract-video ─────────────────────────── */

type VideoServersPayload = {
  success: boolean;
  data: {
    episodeTitle: string;
    animeTitle: string;
    animeHref: string;
    serverCount: number;
    servers: (VideoServer & { source?: string })[];
    navigation: { prev: string | null; next: string | null };
    up4EpisodeUrl?: string;
  };
};

export async function fetchVideoServers(episodeUrl: string, url4up?: string, force = false): Promise<VideoServersPayload> {
  if (episodeUrl.startsWith("https://www.stardima.com/")) return fetchCompleteVideoServers({ episodeUrl, force });
  // anime4up's rotating *.shop mirror links → canonical host, so the source is
  // recognized (a mirror URL used to be treated as witanime: wrong label, and
  // a 60s WebView fallback instead of the ~1s direct parse).
  episodeUrl = canonicalSourceUrl(episodeUrl);
  if (url4up) url4up = canonicalSourceUrl(url4up);
  // Embed URLs on the episode page are stable for hours, so SWR-cache the
  // server LIST (the per-server video URL is still resolved live, since
  // those carry short-lived tokens). Re-opening an episode is instant.
  const primaryIsUp4 = isAnime4upUrl(episodeUrl);
  const key = `${SERVERS_CACHE_PREFIX}${episodeUrl}|${url4up || ""}`;
  // When a cross-source URL was requested, only cache COMPLETE results.
  // Caching a wit-only list (because the anime4up scrape timed out once)
  // used to hide the anime4up servers for the whole 6h TTL.
  const valid = (d: VideoServersPayload) =>
    d.data.servers.length > 0 &&
    // Session-bound WitAnime gates cannot use the six-hour embed cache.
    !d.data.servers.some((s) => /\/watch\/stream-gate\//i.test(s.iframeUrl)) &&
    (!url4up || primaryIsUp4 || d.data.servers.some((s) => s.source === "anime4up"));
  return serverRequests.run(key, async () => {
    if (!force) {
      const cached = await readCache<VideoServersPayload>(key, SERVERS_CACHE_TTL);
      if (cached && valid(cached)) return cached;
    }
    const data = await fetchVideoServersFresh(episodeUrl, url4up);
    if (valid(data)) void writeCache(key, data);
    return data;
  }, { force, valid });
}

// anime4up's server list lives in the static HTML, so a single plain GET
// returns it in well under a second — the WebView render takes many seconds
// and often trips anime4up's ad gates. Fall back to the WebView scrape only
// when the direct parse yields nothing.
// Hedged (scraper/hedge.ts): the WebView starts as soon as the direct parse
// fails, or after DIRECT_HEDGE_MS if it is still hanging; first list wins.
async function scrapeUp4ServersFast(episodeUrl: string) {
  type R = { source: string; servers: any[]; episodeTitle: string; animeTitle: string; up4EpisodeUrl: string | null };
  return hedge<R>(
    async () => {
      const direct = await scrapeAnime4upEpisodePageDirect(episodeUrl).catch(() => null);
      return direct ? { source: "anime4up", servers: direct.servers, episodeTitle: direct.episodeTitle, animeTitle: direct.animeTitle, up4EpisodeUrl: null } : null;
    },
    (signal) => scrapeVideoServers(episodeUrl, signal)
      .then((r) => ({ source: "anime4up", servers: r.servers, episodeTitle: r.episodeTitle, animeTitle: r.animeTitle, up4EpisodeUrl: null }))
      .catch(() => null),
    { delayMs: DIRECT_HEDGE_MS },
  );
}

// Live progress of witanime's serial manifest walk, keyed by episode path (the
// host rotates). fetchCompleteVideoServers subscribes so each server reaches
// the picker as soon as it resolves; the snapshot lets a late subscriber (the
// list request is single-flight + shared) catch up.
type WitProgressListener = (servers: RawServer[]) => void;
const witProgressListeners = new Map<string, Set<WitProgressListener>>();
const witProgressSnapshot = new Map<string, RawServer[]>();
function witProgressKey(url: string): string {
  try { return decodeURIComponent(new URL(url).pathname).replace(/\/+$/, "").toLowerCase(); }
  catch { return (url || "").replace(/\/+$/, "").toLowerCase(); }
}
function publishWitProgress(url: string, servers: RawServer[]) {
  const key = witProgressKey(url);
  witProgressSnapshot.set(key, servers);
  for (const listener of witProgressListeners.get(key) || []) {
    try { listener(servers); } catch {}
  }
}
function subscribeWitProgress(url: string, listener: WitProgressListener): () => void {
  const key = witProgressKey(url);
  let set = witProgressListeners.get(key);
  if (!set) { set = new Set(); witProgressListeners.set(key, set); }
  set.add(listener);
  const snapshot = witProgressSnapshot.get(key);
  if (snapshot?.length) { try { listener(snapshot); } catch {} }
  return () => {
    set!.delete(listener);
    if (set!.size === 0 && witProgressListeners.get(key) === set) witProgressListeners.delete(key);
  };
}

// Resolve WitAnime's current session-bound manifest/gates directly first. The
// direct scraper returns the underlying provider embeds, which can be resolved
// into native media URLs; WebView remains the compatibility fallback.
async function scrapeWitServersFast(episodeUrl: string) {
  type R = { source: string; servers: any[]; episodeTitle: string; animeTitle: string; up4EpisodeUrl: string | null; direct?: boolean };
  // Once the direct path has the page it walks the manifest one entry at a
  // time (WitAnime 429s bursts); starting the WebView alongside it doubled the
  // request rate and CAUSED the 429s. A progressing direct path is awaited;
  // the WebView runs only if it fails — and never into a known 429 window
  // (same IP: it would just sit on the error page for its 30s timeout).
  let progressing = false;
  let directDone: Promise<unknown> = Promise.resolve();
  return hedge<R>(
    async () => {
      const run = scrapeWitanimeEpisodePageDirect(
        episodeUrl,
        () => { progressing = true; },
        (servers) => publishWitProgress(episodeUrl, servers),
      ).catch(() => null).finally(() => witProgressSnapshot.delete(witProgressKey(episodeUrl)));
      directDone = run;
      const direct = await run;
      return direct ? { source: "witanime", servers: direct.servers, episodeTitle: direct.episodeTitle, animeTitle: direct.animeTitle, up4EpisodeUrl: null, direct: true } : null;
    },
    async (signal) => {
      if (progressing) await directDone;
      if (signal.aborted || isWitRateLimited()) return null;
      return scrapeVideoServers(episodeUrl, signal)
        .then((r) => ({ source: "witanime", servers: r.servers, episodeTitle: r.episodeTitle, animeTitle: r.animeTitle, up4EpisodeUrl: r.up4EpisodeUrl ?? null }))
        .catch(() => null);
    },
    // The witanime direct path resolves session-bound stream gates first, so
    // it legitimately takes longer than anime4up's single GET.
    { delayMs: DIRECT_HEDGE_MS + 3000 },
  );
}

async function fetchVideoServersFresh(episodeUrl: string, url4up?: string): Promise<VideoServersPayload> {
  // The site a URL belongs to decides BOTH the scraper and the server label.
  // Never guess from the URL text, and never run the witanime scraper (and its
  // WebView fallback) on another site's page: that is what labeled anime4up
  // servers "witanime" and made them take up to a minute to appear.
  const site = identifySource(episodeUrl);
  type Scraped = { source: string; servers: any[]; episodeTitle: string; animeTitle: string; up4EpisodeUrl?: string | null; direct?: boolean } | null;
  const tasks: Promise<Scraped>[] = [];

  if (site === "anime4up") {
    tasks.push(scrapeUp4ServersFast(episodeUrl));
  } else if (site === "witanime") {
    tasks.push(scrapeWitServersFast(episodeUrl));
    // A cross-source anime4up URL rides along in parallel.
    if (url4up && isAnime4upUrl(url4up)) tasks.push(scrapeUp4ServersFast(url4up));
  }
  // Any other host (anime3rb episodes go through their own path) → no scrape.

  const results = (await Promise.all(tasks)).filter((x): x is NonNullable<typeof x> => !!x);
  // Witanime first so its metadata (titles, harvested anime4up link) wins.
  results.sort((a, b) => (a.source === "witanime" ? 0 : 1) - (b.source === "witanime" ? 0 : 1));
  const primary = results[0];

  // If the witanime page embedded a direct anime4up episode link, surface it
  // so the caller can enrich anime4up servers in the BACKGROUND. We don't
  // scrape it inline — that would delay showing the primary servers.
  const witResult = results.find((r) => r.source === "witanime");
  const harvestedUp4 = witResult?.up4EpisodeUrl ? canonicalSourceUrl(witResult.up4EpisodeUrl) : null;

  const groups: (VideoServer & { source?: string })[][] = [];
  function add(arr: any[] | undefined, source: string) {
    if (!arr) return;
    const group: (VideoServer & { source?: string })[] = [];
    for (const s of arr) {
      if (!s.iframeUrl || !isProviderSupported(s.provider)) continue;
      group.push({
        id: String(group.length),
        name: s.name,
        iframeUrl: s.iframeUrl,
        provider: s.provider,
        sandbox: s.sandbox,
        referrerPolicy: s.referrerPolicy,
        source,
      });
    }
    groups.push(group);
  }
  // Each result is labeled by the site that was actually scraped.
  for (const result of results) add(result.servers, result.source);
  const merged = mergeVideoServers(groups);

  return {
    success: true,
    data: {
      episodeTitle: primary?.episodeTitle || "",
      animeTitle: primary?.animeTitle || "",
      animeHref: "",
      serverCount: merged.length,
      servers: merged,
      navigation: { prev: null, next: null },
      up4EpisodeUrl: harvestedUp4 || undefined,
    },
  };
}

export type CompleteVideoServersOptions = {
  episodeUrl: string;
  url4up?: string | null;
  url3rb?: string | null;
  animeHref?: string | null;
  animeTitle?: string | null;
  episodeNumber?: number | null;
  force?: boolean;
  // Called once the PRIMARY source's servers are ready, before the slower
  // anime4up/anime3rb cross-source lookups finish — the watch screen shows
  // these immediately and merges the complete list when it lands.
  onPartial?: (payload: VideoServersPayload) => void;
  onCandidates?: (payload: VideoServersPayload) => void;
};

// The same mirror can arrive via streaming discovery, the primary page and
// the final merge. Share both successful and failed attempts within one lookup.
type MirrorChecks = Map<string, Promise<string | null>>;

async function resolveDirectServerList(
  servers: readonly (VideoServer & { source?: string })[],
  timeoutMs: number,
  fresh: boolean,
  onUpdate?: (servers: (VideoServer & { source?: string; videoUrl: string })[]) => void,
  checks: MirrorChecks = new Map(),
): Promise<(VideoServer & { source?: string; videoUrl: string })[]> {
  return validateDirectServers(
    servers,
    (server) => {
      const key = server.provider + "|" + server.iframeUrl;
      let attempt = checks.get(key);
      if (!attempt) {
        attempt = resolveDirectServerUrl(server, timeoutMs, fresh).catch(() => null);
        checks.set(key, attempt);
      }
      return attempt;
    },
    onUpdate,
  );
}

async function resolveDirectServerUrl(
  server: VideoServer,
  timeoutMs: number,
  fresh: boolean,
  dubbed = false,
): Promise<string | null> {
  const result = await withTimeout(
    dubbed ? resolveVideoFresh(server.iframeUrl, server.provider, false, true)
      : resolveVideo(server.iframeUrl, server.provider, { priority: false, fresh }),
    timeoutMs,
    { success: false } as ResolveVideoResult,
  );
  const videoUrl = result.success ? result.data?.videoUrl || null : null;
  if (!videoUrl) return null;
  const headers = videoPlaybackHeaders(videoUrl, server.iframeUrl, server.provider);
  // expo/fetch streams the body. Stop as soon as the response is known,
  // including hosts that ignore Range and start sending the entire movie.
  const streamFetch = (require("expo/fetch") as typeof import("expo/fetch")).fetch;
  const reachable = await probeMediaUrl(videoUrl, headers, streamFetch, 8000,
    videoContentType(videoUrl, server.provider));
  if (!reachable) {
    recordUnresponsive(server.iframeUrl);
    return null;
  }
  // Reachable isn't playable: measure what the link really delivers so the
  // picker ranks a crawling host last. Started BEFORE the playable broadcast
  // so the screen sees it in flight and holds its vid3rb prefetch (a second
  // connection to the same file gets a 503) until the probe ends.
  void measureServerSpeed(server, videoUrl, headers);
  return videoUrl;
}

/** Discover every applicable source concurrently and return one complete,
 * bounded list. A source failure is isolated; successful siblings survive. */
export function fetchCompleteVideoServers(rawOptions: CompleteVideoServersOptions): Promise<VideoServersPayload> {
  if (rawOptions.episodeUrl.startsWith("https://www.stardima.com/")) {
    const { dubServers } = require("./stardima") as typeof import("./stardima");
    return dubServers(rawOptions, server => resolveDirectServerUrl(server, 12000, !!rawOptions.force, true));
  }
  // History, notifications and older caches can still hold anime4up *.shop
  // mirror links: canonicalize every input URL before any source decision.
  const options: CompleteVideoServersOptions = {
    ...rawOptions,
    episodeUrl: canonicalSourceUrl(rawOptions.episodeUrl),
    url4up: rawOptions.url4up ? canonicalSourceUrl(rawOptions.url4up) : rawOptions.url4up,
    animeHref: rawOptions.animeHref ? canonicalSourceUrl(rawOptions.animeHref) : rawOptions.animeHref,
  };
  const episodeUrl = normalizeServerUrl(options.episodeUrl) || options.episodeUrl;
  const key = JSON.stringify([
    episodeUrl,
    options.url4up || "",
    options.url3rb || "",
    options.animeHref || "",
    options.animeTitle || "",
    options.episodeNumber ?? "",
  ]);
  let hub = completeVideoServerHubs.get(key);
  if (!hub) {
    hub = { listeners: new Set(), history: [] };
    completeVideoServerHubs.set(key, hub);
  }
  const progress = hub;
  const listener = { onCandidates: options.onCandidates, onPartial: options.onPartial };
  // Late joiner: replay what the running lookup already surfaced.
  for (const { kind, payload } of progress.history) {
    try {
      if (kind === "candidates") listener.onCandidates?.(payload);
      else listener.onPartial?.(payload);
    } catch {}
  }
  progress.listeners.add(listener);
  const broadcast = (kind: "candidates" | "partial", payload: VideoServersPayload) => {
    progress.history.push({ kind, payload });
    for (const l of progress.listeners) {
      try {
        if (kind === "candidates") l.onCandidates?.(payload);
        else l.onPartial?.(payload);
      } catch {}
    }
  };
  const request = completeVideoServerRequests.run(key, async () => {
    const discoveryDeadline = Date.now() + 90_000;
    const discovered = new Map<string, (VideoServer & { source?: string })[]>();
    const primaryIsUp4 = isAnime4upUrl(episodeUrl);
    const primaryIsA3rb = /anime3rb\.com\/episode\//i.test(episodeUrl);
    const primaryPromise = primaryIsA3rb
      ? Promise.resolve(null)
      : fetchVideoServers(episodeUrl, undefined, !!options.force).catch(() => null);

    // Witanime's serial manifest walk streams servers as they resolve. The
    // handler is bound once emitEarly exists (below); until then it buffers.
    const witUnsubs: (() => void)[] = [];
    let pendingWitProgress: RawServer[] | null = null;
    let onWitProgress: (servers: RawServer[]) => void = (servers) => { pendingWitProgress = servers; };
    const watchWitProgress = (url: string) => {
      if (identifySource(url) !== "witanime") return;
      witUnsubs.push(subscribeWitProgress(url, (servers) => onWitProgress(servers)));
    };
    watchWitProgress(episodeUrl);

    const episodeNumber = options.episodeNumber ?? episodeNumberFromUrl(episodeUrl);
    // Cross-source discovery: an episode opened from anime4up / anime3rb carries
    // a title the site may spell differently (mixed script, romaji vs English),
    // so resolveWitanimeEpisode searches for it. Remember what that search
    // landed on — the next episode of the same anime then skips /search (which
    // the site rate-limits with HTTP 429) and only fetches the anime page.
    const witAnimeKey = (title: string) =>
      WIT_ANIME_CACHE_PREFIX + title.toLowerCase().replace(/\s+/g, " ").trim();
    const loadWit = async (title: string): Promise<VideoServersPayload | null> => {
      if ((!primaryIsUp4 && !primaryIsA3rb) || episodeNumber == null) return null;
      const base = await getWitBase();
      const known = options.animeHref ? rewriteWitUrl(options.animeHref, base) : null;
      const remembered = !known && title ? await readCache<string>(witAnimeKey(title), UP4_CACHE_TTL) : null;
      const href = await resolveWitanimeEpisode(
        title, episodeNumber, known || remembered,
        (query) => withTimeout(searchWitanimeDirect(query), 45_000, null),
        (name) => withTimeout(getAltTitles(name), 5_000, []), tm_seasonNum,
        (url) => withTimeout(fetchSourceHtml(url, base + "/", "/watch/"), 35_000, null),
        (animeUrl) => { if (title) void writeCache(witAnimeKey(title), animeUrl); },
      ).catch(() => null);
      if (href) watchWitProgress(href);
      return href ? fetchVideoServers(href, undefined, !!options.force).catch(() => null) : null;
    };
    const loadUp4 = async (title: string): Promise<VideoServersPayload | null> => {
      if (primaryIsUp4) return null;
      let href = options.url4up || null;
      if (!href && title && episodeNumber != null) {
        const guessed = anime4upEpisodeUrl(title, episodeNumber);
        const direct = guessed
          ? await scrapeAnime4upEpisodePageDirect(guessed).catch(() => null)
          : null;
        if (direct) {
          const servers = mergeVideoServers([direct.servers.map((server) => ({ ...server, source: "anime4up" }))]);
          return {
            success: servers.length > 0,
            data: {
              episodeTitle: direct.episodeTitle,
              animeTitle: direct.animeTitle || title,
              animeHref: "",
              serverCount: servers.length,
              servers,
              navigation: { prev: null, next: null },
              up4EpisodeUrl: guessed || undefined,
            },
          };
        }
      }
      if (!href && title && episodeNumber != null) {
        href = await resolveUp4EpisodeUrl(title, episodeNumber).catch(() => null);
      }
      if (!href || normalizeServerUrl(href) === normalizeServerUrl(episodeUrl)) return null;
      return fetchVideoServers(href, undefined, !!options.force).catch(() => null);
    };
    const loadA3rb = async (title: string): Promise<RawServer[]> => {
      if (/anime3rb\.com\/episode\//i.test(episodeUrl)) {
        return fetchAnime3rbServersByUrl(episodeUrl);
      }
      if (options.url3rb) return fetchAnime3rbServersByUrl(options.url3rb);
      if (title && episodeNumber != null) return fetchAnime3rbServers(title, episodeNumber);
      return [];
    };

    // Title for cross-source discovery. Some entry points carry no title
    // (notification taps, deep links, cold history hits) and a dead/blocked
    // primary can't supply one either — derive it from the anime or episode
    // URL slug so Anime3rb/Anime4up lookup still runs instead of leaving the
    // user with zero servers.
    const initialTitle = (options.animeTitle || "").trim()
      || titleFromSlug(options.animeHref || "")
      || titleFromSlug(episodeUrl);
    const checks: MirrorChecks = new Map();
    const warming = new Set<string>();
    const warm = (payload: VideoServersPayload) => {
      const servers = selectWarmupServers(payload.data.servers).filter((server) => !warming.has(server.iframeUrl));
      servers.forEach((server) => warming.add(server.iframeUrl));
      if (servers.length) void resolveDirectServerList(servers, 25_000, !!options.force, (playable) => {
        broadcast("partial", { ...payload, data: { ...payload.data, servers: playable, serverCount: playable.length } });
      }, checks).catch(() => {});
    };
    let witPromise = initialTitle || options.animeHref ? loadWit(initialTitle) : null;
    let up4Promise = initialTitle || options.url4up ? loadUp4(initialTitle) : null;
    let a3rbPromise = initialTitle || options.url3rb || /anime3rb\.com\/episode\//i.test(episodeUrl)
      ? loadA3rb(initialTitle)
      : null;

    // Surface whichever source answers first. The complete merge still runs
    // below, but a blocked primary must not hide a ready sibling for 45s.
    const emitEarly = (
      raw: (VideoServer & { source?: string })[],
      metadata: VideoServersPayload | null,
    ) => {
      // Canonical URLs before the screen sees them — its merge keys on iframeUrl.
      const servers = mergeVideoServers([raw]);
      if (servers.length === 0) return;
      for (const server of servers) discovered.set(server.iframeUrl, [server]);
      warm({ success: true, data: { episodeTitle: metadata?.data.episodeTitle || "", animeTitle: initialTitle || metadata?.data.animeTitle || "", animeHref: options.animeHref || "", servers, serverCount: servers.length, navigation: { prev: null, next: null } } });
      broadcast("candidates", {
        success: true,
        data: {
          episodeTitle: metadata?.data.episodeTitle || (episodeNumber != null ? `الحلقة ${episodeNumber}` : ""),
          animeTitle: initialTitle || metadata?.data.animeTitle || "",
          animeHref: options.animeHref || metadata?.data.animeHref || "",
          serverCount: servers.length,
          servers,
          navigation: metadata?.data.navigation || { prev: null, next: null },
        },
      });
    };
    onWitProgress = (servers) => emitEarly(servers.map((server) => ({ ...server, source: "witanime" })), null);
    if (pendingWitProgress) onWitProgress(pendingWitProgress);
    void primaryPromise.then((result) => {
      if (result?.data.servers.length) emitEarly(result.data.servers, result);
    });
    if (witPromise) void witPromise.then((result) => {
      if (result?.data.servers.length) emitEarly(result.data.servers, result);
    });
    if (up4Promise) void up4Promise.then((result) => {
      if (result?.data.servers.length) emitEarly(result.data.servers, result);
    });
    if (a3rbPromise) void a3rbPromise.then((servers) => {
      emitEarly(servers.map((server) => ({ ...server, source: "anime3rb" })), null);
    });
    // anime4up by MAL id — independent of how any site spells the title.
    const malTitles = [initialTitle, titleFromSlug(options.animeHref || "")]
      .filter((title, index, all) => title && all.indexOf(title) === index);
    const malPromise: Promise<RawServer[]> = episodeNumber != null && malTitles.length
      ? fetchAnime4upServersByMal(malTitles, episodeNumber)
      : Promise.resolve([]);
    void malPromise.then((servers) => {
      emitEarly(servers.map((server) => ({ ...server, source: "anime4up" })), null);
    });

    const primary = await withTimeout(primaryPromise, discoveryDeadline - Date.now(), null);
    const resolvedTitle = initialTitle || primary?.data.animeTitle || "";
    const exactUp4 = preferredAnime4upEpisodeUrl(options.url4up, primary?.data.up4EpisodeUrl);
    if (!options.url4up && exactUp4 && normalizeServerUrl(exactUp4) !== normalizeServerUrl(episodeUrl)) {
      up4Promise = fetchVideoServers(exactUp4, undefined, !!options.force).catch(() => null);
    }
    if (!up4Promise) up4Promise = loadUp4(resolvedTitle);
    if (!a3rbPromise) a3rbPromise = loadA3rb(resolvedTitle);
    if (!witPromise) witPromise = loadWit(resolvedTitle);

    let lastCandidateSignature = "";
    const emitCandidates = (metadata: VideoServersPayload | null) => {
      const servers = mergeVideoServers([...discovered.values()]);
      if (servers.length === 0) return;
      const signature = serverCandidateSignature(servers);
      if (signature === lastCandidateSignature) return;
      lastCandidateSignature = signature;
      broadcast("candidates", {
        success: true,
        data: {
          episodeTitle: metadata?.data.episodeTitle || (episodeNumber != null ? `الحلقة ${episodeNumber}` : ""),
          animeTitle: resolvedTitle || metadata?.data.animeTitle || "",
          animeHref: options.animeHref || metadata?.data.animeHref || "",
          serverCount: servers.length,
          servers,
          navigation: metadata?.data.navigation || { prev: null, next: null },
        },
      });
    };
    if (primary?.data.servers.length) {
      discovered.set("primary", primary.data.servers);
      emitCandidates(primary);
    }
    const observedUp4 = up4Promise.then((result) => {
      if (result?.data.servers.length) {
        warm(result);
        discovered.set("anime4up", result.data.servers);
        emitCandidates(primary || result);
      }
      return result;
    });
    const observedWit = witPromise.then((result) => {
      if (result?.data.servers.length) {
        warm(result);
        discovered.set("witanime", result.data.servers);
        emitCandidates(primary || result);
      }
      return result;
    });
    const observedA3rb = a3rbPromise.then((servers) => {
      if (servers.length) {
        discovered.set("anime3rb", servers.map((server) => ({ ...server, source: "anime3rb" })));
        emitCandidates(primary);
      }
      return servers;
    });

    let lastPlayableSignature = "";
    const emit = (
      playable: (VideoServer & { source?: string; videoUrl: string })[],
      metadata: VideoServersPayload | null,
    ) => {
      if (playable.length === 0) return;
      const signature = serverCandidateSignature(playable);
      if (signature === lastPlayableSignature) return;
      lastPlayableSignature = signature;
      broadcast("partial", {
        success: true,
        data: {
          episodeTitle: metadata?.data.episodeTitle || (episodeNumber != null ? `الحلقة ${episodeNumber}` : ""),
          animeTitle: resolvedTitle || metadata?.data.animeTitle || "",
          animeHref: options.animeHref || metadata?.data.animeHref || "",
          serverCount: playable.length,
          servers: playable,
          navigation: metadata?.data.navigation || { prev: null, next: null },
        },
      });
    };

    // Warm native candidates without tying up the hidden scraper.
    if (primary) warm(primary);
    const remaining = Math.max(0, discoveryDeadline - Date.now());
    const [up4, a3rb, wit, mal] = await Promise.all([
      withTimeout(observedUp4, remaining, null),
      withTimeout(observedA3rb, remaining, [] as RawServer[]),
      withTimeout(observedWit, remaining, null),
      withTimeout(malPromise, remaining, [] as RawServer[]),
    ]);
    const a3rbServers: (VideoServer & { source?: string })[] = a3rb.map((server) => ({
      ...server,
      source: "anime3rb",
    }));
    const candidates = mergeVideoServers([
      ...discovered.values(),
      primary?.data.servers || [],
      wit?.data.servers || [],
      up4?.data.servers || [],
      a3rbServers,
      mal.map((server) => ({ ...server, source: "anime4up" })),
    ]);
    witUnsubs.forEach((unsubscribe) => unsubscribe());
    const metadata = primary || wit || up4;
    const playable = await resolveDirectServerList(
      candidates,
      25_000,
      false,
      (playable) => emit(playable, metadata),
      checks,
    );
    // A fallback can finish during media resolution, after the lookup cutoff.
    // Uploads proven deleted during validation never reach the picker.
    const servers = mergePlayableServers(mergeVideoServers([candidates, ...discovered.values()]), playable)
      .filter((server) => !isKnownDeadEmbed(server.iframeUrl));
    return {
      success: servers.length > 0,
      data: {
        episodeTitle: metadata?.data.episodeTitle || (episodeNumber != null ? `الحلقة ${episodeNumber}` : ""),
        animeTitle: resolvedTitle || metadata?.data.animeTitle || "",
        animeHref: options.animeHref || metadata?.data.animeHref || "",
        serverCount: servers.length,
        servers,
        navigation: metadata?.data.navigation || { prev: null, next: null },
        up4EpisodeUrl: options.url4up || up4?.data.up4EpisodeUrl || undefined,
      },
    };
  }, {
    force: !!options.force,
    valid: (result) => result.data.servers.length > 0,
  });
  const release = () => {
    progress.listeners.delete(listener);
    if (progress.listeners.size === 0 && completeVideoServerHubs.get(key) === progress) {
      completeVideoServerHubs.delete(key);
    }
  };
  request.then(release, release);
  return request;
}

/* ── /search ────────────────────────────────── */

function toSearchResult(it: { title: string; href: string; image: string | null; type: string | null; status: string | null; synopsis?: string | null }): SearchResult {
  return {
    title: it.title,
    href: it.href,
    image: imgOrEmpty(it.image),
    type: it.type ?? undefined,
    status: it.status ?? undefined,
    synopsis: it.synopsis ?? undefined,
    source: identifySource(it.href) ?? undefined,
  };
}

type SearchPayload = {
  success: boolean;
  data: { query: string; totalResults: number; results: SearchResult[]; incompleteSources?: SourceId[] };
};

// Each source completes independently; one fast hit must not suppress its siblings.
async function searchAnimeFresh(
  query: string,
  onPartial?: (results: SearchResult[]) => void,
  cached: SearchResult[] = [],
): Promise<SearchPayload> {
  const startedAt = Date.now();
  // One card per anime: the detail page already unions episodes from every
  // source by title, so the same show from witanime + anime4up + anime3rb was
  // three identical cards. URL keys drop the host's TLD (witanime rotates
  // .life/.you, so cached and fresh hrefs differed); title keys only collapse
  // ACROSS sources — one source's same-named batches stay distinct parts.
  const urlKey = (href: string) => href.replace(/^https?:\/\/(www\.)?/i, "").replace(/^([^/]*?)\.[a-z]+(?=\/|$)/i, "$1").replace(/\/+$/, "").toLowerCase();
  // anime3rb decorates titles ("أنمي … مترجم"); strip that on the raw text —
  // normFuzzy's NFKD splits the hamza off أ, so a post-normalize match misses.
  const titleKey = (title: string) => normFuzzy(title.replace(/(^|\s)(أنمي|انمي|إنمي|مترجم|مترجمة|اونلاين|أونلاين)(?=\s|$)/g, " "));
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const titleSource = new Map<string, string | undefined>();
  const incomplete = new Set<SourceId>();
  let active = true;
  let pairFound = false;
  const accept = (item: SearchResult): boolean => {
    const key = urlKey(item.href);
    if (!item.title || !key || seen.has(key)) return false;
    const tk = titleKey(item.title);
    const source = item.source ?? identifySource(item.href) ?? undefined;
    if (tk && titleSource.has(tk) && titleSource.get(tk) !== source) return false;
    seen.add(key);
    if (tk && !titleSource.has(tk)) titleSource.set(tk, source);
    results.push(item);
    return true;
  };
  for (const item of cached) accept({ ...item });
  const scores = new Map<string, number>();
  const rank = () => {
    for (const item of results) if (!scores.has(item.href)) scores.set(item.href, fuzzyScore(query, item.title));
    results.sort((a, b) => (scores.get(b.href) ?? 0) - (scores.get(a.href) ?? 0));
  };
  const emit = () => { rank(); onPartial?.(results.slice()); };
  const mergeIn = (arr: { title: string; href: string; image: string | null; type: string | null; status: string | null; synopsis?: string | null }[]) => {
    if (!active) return;
    let added = false;
    for (const item of arr) if (accept(toSearchResult(item))) added = true;
    if (added) emit();
  };
  const SOURCE_MS = 60_000;
  const searchPair = async (sourceQuery: string) => {
    await Promise.all([
      withTimeout(searchWitanimeDirectList(sourceQuery).catch(() => null), SOURCE_MS, null)
        .then((hit) => { if (hit) { if (hit.results.length) pairFound = true; mergeIn(hit.results); } else incomplete.add("witanime"); }),
      withTimeout(searchAnime4upDirectList(sourceQuery).catch(() => null), SOURCE_MS, null)
        .then((hit) => { if (hit) { if (hit.length) pairFound = true; mergeIn(hit); } else incomplete.add("anime4up"); }),
    ]);
  };
  // Full text + its normalized spelling first. The single-word fallbacks
  // ("naruto", "shippuden") only run when those found nothing: firing all six
  // variants per source at once flooded the grid with loose word matches and
  // queued ~12 page loads (some through the serial WebView) per keystroke.
  const wordSet = new Set(wordSearchFallbacks(query));
  const plan = sourceSearchQueries(query);
  const primary = plan.filter((q) => !wordSet.has(q.toLowerCase()));
  const words = plan.filter((q) => wordSet.has(q.toLowerCase()));
  await Promise.all([
    Promise.all(primary.map(searchPair)).then(() => (pairFound ? undefined : Promise.all(words.map(searchPair)))),
    withTimeout(searchAnime3rbDirectList(query, (card) => mergeIn([card])).catch(() => null), SOURCE_MS, null)
      .then((hit) => { if (hit) mergeIn(hit); else incomplete.add("anime3rb"); }),
  ]);

  // Alternate language names recover a true miss without delaying existing matches.
  if (results.length === 0) {
    const alts = await withTimeout(getAltTitles(query).catch(() => []), 5_000, [] as string[]);
    const tried = new Set<string>([norm(query)]);
    const candidates = alts.filter((alt) => /[a-z]/i.test(alt)).filter((alt) => {
      const key = norm(alt);
      if (!key || tried.has(key)) return false;
      tried.add(key);
      return true;
    }).slice(0, 2);
    await Promise.all(candidates.map(searchPair));
  }
  active = false;
  rank();
  const sourceCounts = { witanime: 0, anime4up: 0, anime3rb: 0 };
  for (const result of results) {
    const source = identifySource(result.href);
    if (source) sourceCounts[source]++;
  }
  remoteLog(incomplete.size ? "warn" : "info", "scraper", incomplete.size ? "anime search incomplete" : "anime search completed", {
    query: query.slice(0, 200), sourceCounts, incompleteSources: [...incomplete],
    cachedCount: cached.length, elapsedMs: Date.now() - startedAt,
  });
  return { success: true, data: { query, totalResults: results.length, results, incompleteSources: [...incomplete] } };
}

const searchRequests = createRequestCache<SearchPayload>(0);
export async function searchAnime(
  query: string,
  onPartial?: (results: SearchResult[]) => void,
): Promise<SearchPayload> {
  query = query.trim();
  if (!query) return { success: true, data: { query, totalResults: 0, results: [] } };
  const key = SEARCH_CACHE_PREFIX + query.toLowerCase();
  const cached = await readCache<SearchPayload>(key, SEARCH_CACHE_TTL);
  if (cached?.data.results.length) onPartial?.(cached.data.results);
  // A complete search from the last 15 min is answered instantly — re-scraping
  // three sites for the same query (back-navigation, retyping) was pure wait.
  if (cached?.data.results.length && cached.data.incompleteSources?.length === 0) return cached;
  // Cached partial searches must refresh this screen, not just tomorrow's disk cache.
  const data = await searchRequests.run(key, () => searchAnimeFresh(query, onPartial, cached?.data.results));
  if (data.data.results.length > 0) void writeCache(key, data);
  return data;
}

/* ── /genre ─────────────────────────────────── */

export async function fetchGenre(name: string, page = 1): Promise<{
  success: boolean;
  data: { genre: string; page: number; items: SearchResult[]; hasNext: boolean };
}> {
  return swr(
    `${LISTING_CACHE_PREFIX}genre:${name}:${page}`,
    LISTING_CACHE_TTL,
    async () => {
      // Fast path: parse the static genre page directly (no WebView). The page
      // lists every title at once, so this paginates client-side.
      const direct = await scrapeGenreDirect(name, page).catch(() => null);
      if (direct && direct.items.length > 0) {
        const items: SearchResult[] = direct.items.map(toSearchResult);
        return { success: true, data: { genre: name, page, items, hasNext: direct.hasNext } };
      }
      // Fallback: WebView scrape.
      const r = await scrapeGenre(name, page);
      const items: SearchResult[] = r.items.map((it) => ({
        title: it.title,
        href: it.href,
        image: imgOrEmpty(it.image),
        type: it.type ?? undefined,
        status: it.status ?? undefined,
      }));
      return { success: true, data: { genre: name, page, items, hasNext: items.length > 0 } };
    },
    (d) => d.data.items.length > 0,
  );
}

/* ── /all-anime ─────────────────────────────── */

export async function fetchAllAnime(page = 1): Promise<{
  success: boolean;
  data: { page: number; items: SearchResult[]; hasNext: boolean };
}> {
  return swr(
    `${LISTING_CACHE_PREFIX}all:${page}`,
    LISTING_CACHE_TTL,
    async () => {
      // Fast path: parse the static all-anime page directly (no WebView);
      // the WebView scrape is the hedged fallback (scraper/hedge.ts).
      let webViewError: unknown = null;
      const winner = await hedge<{ direct: true; items: WitCard[]; hasNext: boolean } | { direct: false; items: Awaited<ReturnType<typeof scrapeAllAnime>>["items"] }>(
        async () => {
          const d = await scrapeAllAnimeDirect(page).catch(() => null);
          return d ? { direct: true as const, items: d.items, hasNext: d.hasNext } : null;
        },
        async (signal) => {
          try {
            const r = await scrapeAllAnime(page, signal);
            return { direct: false as const, items: r.items };
          } catch (e) {
            webViewError = e;
            return null;
          }
        },
        { delayMs: DIRECT_HEDGE_MS + 3000, valid: (w) => w.items.length > 0 },
      );
      if (winner?.direct) {
        const items: SearchResult[] = winner.items.map(toSearchResult);
        return { success: true, data: { page, items, hasNext: winner.hasNext } };
      }
      if (!winner && webViewError) throw webViewError;
      const r = { items: winner && !winner.direct ? winner.items : [] };
      const items: SearchResult[] = r.items.map((it) => ({
        title: it.title,
        href: it.href,
        image: imgOrEmpty(it.image),
        type: it.type ?? undefined,
        status: it.status ?? undefined,
      }));
      return { success: true, data: { page, items, hasNext: items.length > 0 } };
    },
    (d) => d.data.items.length > 0,
  );
}

/* ── downloads ──────────────────────────────────
 * Resolve a DIRECT, progressive .mp4 URL for an episode so it can be saved to
 * disk for offline viewing. HLS (.m3u8) sources are skipped — they're a playlist
 * of segments, not a single downloadable file — so only providers proven to hand
 * out a progressive file are considered. Returns the URL plus the exact CDN
 * headers the player uses (signed URLs are often bound to Referer/UA). */

export type DownloadServer = {
  name: string;
  iframeUrl: string;
  provider: string;
  quality: string;
  videoUrl?: string;
};

export async function listDownloadServers(opts: {
  episodeHref: string;
  url4up?: string;
  url3rb?: string;
  epNum?: number | null;
  animeTitle?: string | null;
  force?: boolean;
  onUpdate?: (servers: DownloadServer[]) => void;
}): Promise<DownloadServer[]> {
  const complete = await fetchCompleteVideoServers({
    episodeUrl: opts.episodeHref,
    url4up: opts.url4up,
    url3rb: opts.url3rb,
    animeTitle: opts.animeTitle,
    episodeNumber: opts.epNum,
    force: opts.force,
    onPartial: (payload) => {
      const servers = selectDownloadCandidates([payload.data.servers]);
      if (servers.length) opts.onUpdate?.(servers);
    },
  }).catch(() => null);
  // fetchCompleteVideoServers has already resolved and range-probed every
  // native candidate. This exposes every progressive mirror that works for
  // this episode instead of hard-coding the picker to Anime3rb + MP4Upload.
  return selectDownloadCandidates([complete?.data.servers || []]);
}

export async function resolveDownloadUrl(opts: {
  episodeHref: string;
  url4up?: string;
  url3rb?: string;
  epNum?: number | null;
  animeTitle?: string | null;
  server?: { iframeUrl: string; provider: string; videoUrl?: string } | null;
}): Promise<{ url: string; headers: Record<string, string>; type: "mp4"; provider: string } | null> {
  const { episodeHref, url4up, url3rb, epNum, animeTitle } = opts;

  const resolveCandidate = async (server: {
    iframeUrl: string;
    provider: string;
    videoUrl?: string;
  }) => {
    const usable = async (url: string) => {
      if (!url || videoContentType(url, server.provider) !== "progressive" ||
          !validateMediaUrl(url, server.provider)) return null;
      const headers = videoPlaybackHeaders(url, server.iframeUrl, server.provider);
      const reachable = await probeMediaUrl(url, headers);
      return reachable ? { url, headers, type: "mp4" as const, provider: server.provider } : null;
    };

    // The picker carries the URL it just validated. If its short-lived token
    // expired while the dialog was open, refresh the embed and probe once more.
    const cached = await usable(server.videoUrl || "");
    if (cached) return cached;
    const result = await resolveVideo(server.iframeUrl, server.provider, {
      priority: true,
      fresh: true,
    }).catch(() => null);
    return usable(result?.success ? result.data?.videoUrl || "" : "");
  };

  if (opts.server?.iframeUrl) {
    const selected = await resolveCandidate(opts.server);
    if (selected) return selected;
  }

  const complete = await fetchCompleteVideoServers({
    episodeUrl: episodeHref,
    url4up,
    url3rb,
    animeTitle,
    episodeNumber: epNum,
    force: true,
  }).catch(() => null);
  const downloadable = selectDownloadCandidates([complete?.data.servers || []]);

  for (const c of downloadable) {
    if (!isResolvedDownloadServer(c)) continue;
    const resolved = await resolveCandidate(c);
    if (resolved) return resolved;
  }
  return null;
}

/* ── /resolve-video ─────────────────────────── */

export type ResolveVideoResult = {
  success: boolean;
  data?: { videoUrl: string; type: string; subtitles?: MediaSubtitle[] };
  error?: string;
};

export type ResolveVideoOptions = boolean | { priority?: boolean; fresh?: boolean };

async function resolveVideoFresh(iframeUrl: string, provider: string, priority: boolean, nativeOnly = false): Promise<ResolveVideoResult> {
  const success = (result: { url: string; type: string; subtitles?: MediaSubtitle[] } | null): ResolveVideoResult | null =>
    result && validateMediaUrl(result.url, provider)
      ? { success: true, data: { videoUrl: result.url, type: result.type, subtitles: result.subtitles } }
      : null;
  const policy = providerPolicy(provider);

  // anime3rb's first-party host: one static GET on the player page yields
  // direct tokenized .mp4 qualities — near-instant, no WebView slot needed.
  if (provider === "vid3rb") {
    const r = await extractVid3rb(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
    return { success: false, error: "Could not extract vid3rb video URL" };
  }
  // mp4upload now inlines the direct .mp4 URL in the embed page's static
  // HTML (no more packed JS), so a plain GET resolves it instantly and
  // reliably — the WebView scrape below stays as the fallback for the rare
  // mirror that still serves the packed player.
  if (provider === "mp4upload") {
    const r = await extractMp4upload(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
    void remoteLog("warn", "video", "mp4upload direct extraction missed; using WebView", {
      iframeUrl: iframeUrl.slice(0, 200),
    });
  }
  // Anime4up's featured servers (anime4up1/anime4up2) ship their token-signed
  // HLS master in the embed page's static HTML, so one/two plain GETs resolve
  // them at max quality where the WebView collector never recognized the host.
  if (provider === "anime4upcdn") {
    const r = await extractAnime4upCdn(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
    return { success: false, error: "Could not extract anime4up video URL" };
  }
  // streamwish / doodstream carry the real stream in the embed page's STATIC
  // HTML (packed JS / pass_md5 endpoint), so one or two plain GETs resolve
  // them in ~1s — where the WebView path below burns up to 40s on a slow link
  // and routinely times out (the "servers keep loading" complaint). WebView
  // scrape stays as the fallback on parse miss. (voe is NOT here on purpose:
  // its mirrors now gate the player behind a session-sync interstitial that a
  // plain GET can't pass — see the note in direct.ts.)
  if (provider === "streamwish") {
    const r = await extractStreamwish(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  if (provider === "videas") {
    const r = await extractVideas(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  if (provider === "videa") {
    const r = await extractVidea(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  if (provider === "vk" || provider === "share4max") {
    const r = await (provider === "vk" ? extractVk(iframeUrl) : extractShare4max(iframeUrl)).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  // witanime's "google" server → the original Drive upload as a progressive MP4.
  if (provider === "gdrive") {
    const r = await extractGoogleDrive(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  if (provider === "mega") {
    const url = await PantoufaDownloads?.startMegaStream(iframeUrl).catch(() => null);
    const resolved = success(url ? { url, type: "mp4" } : null);
    return resolved || { success: false, error: "Could not start MEGA native stream" };
  }
  if (provider === "doodstream") {
    const r = await extractDoodstream(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  if (provider === "voe") {
    const r = await extractVoe(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  if (provider === "luluvdo" || provider === "streamruby") {
    const r = await extractPackedEmbed(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  // mixdrop (signed progressive MP4) and the XFileSharing hosts (uqload,
  // savefiles: POST /dl → jwplayer HLS) resolve from static responses — they
  // used to burn the 40s WebView scrape and usually fail.
  if (provider === "mixdrop") {
    const r = await extractMixdrop(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  if (provider === "uqload") {
    const r = await extractXfsEmbed(iframeUrl).catch(() => null);
    const resolved = success(r);
    if (resolved) return resolved;
  }
  if (nativeOnly || policy.resolution === "direct") return { success: false, error: `Could not extract ${provider} video URL` };
  // A deleted upload must fail in a second, not after the 40s WebView scrape —
  // that wait was most of the "server stuck loading" reports in device logs.
  // Providers with a direct extractor already fetched the page above (and
  // recorded a dead one); only the WebView-only ones need the extra probe.
  const fetchedAbove = ["mp4upload", "streamwish", "videas", "videa", "vk", "share4max", "doodstream", "voe", "luluvdo", "streamruby", "gdrive", "mixdrop", "uqload"].includes(provider);
  if (isKnownDeadEmbed(iframeUrl) || (!fetchedAbove && await probeEmbedDead(iframeUrl).catch(() => false))) {
    return { success: false, error: "dead-embed" };
  }
  // Background validation never borrows a WebView: those slots belong to source
  // discovery and to the server the user actually picked. WebView-only mirrors
  // stay listed and resolve in the foreground when chosen.
  if (!priority) return { success: false, error: "needs-webview" };
  try {
    const r = await scrapeExtractVideoUrl(iframeUrl, priority);
    if (!validateMediaUrl(r.url, provider)) return { success: false, error: `${provider} returned an invalid media URL` };
    return {
      success: true,
      data: { videoUrl: r.url, type: /\.m3u8/i.test(r.url) ? "hls" : "mp4" },
    };
  } catch (e: any) {
    void remoteLog("error", "video", "resolveVideo failed", {
      provider, iframeUrl: iframeUrl.slice(0, 200), error: e?.message ?? "unknown",
    });
    return { success: false, error: e?.message ?? "Could not extract video URL" };
  }
}

export function resolveVideo(
  iframeUrl: string,
  provider: string,
  options: ResolveVideoOptions = false,
): Promise<ResolveVideoResult> {
  const normalized = normalizeServerUrl(iframeUrl);
  if (!normalized) return Promise.resolve({ success: false, error: "Invalid embed URL" });
  const opts = typeof options === "boolean" ? { priority: options, fresh: false } : options;
  const key = `${provider}|${normalized}|${opts.priority ? "fg" : "bg"}`;
  return videoResolutionRequests.run(
    key,
    () => resolveVideoFresh(normalized, provider, !!opts.priority),
    { force: !!opts.fresh, valid: (result) => result.success && !!result.data?.videoUrl },
  );
}
