import { enqueue } from "./bus";
import { hedge } from "./hedge";
import { isAnime4upUrl } from "./sourceDomains";
import {
  fetchWitListingDirect,
  fetchAnime4upRecentPageDirect,
  searchWitanimeDirect,
  fetchWitDetailDirect,
  getWitBase,
  rewriteWitUrl,
  type WitCard,
} from "./direct";
import {
  EXTRACT_HOME_WIT,
  EXTRACT_HOME_4UP,
  EXTRACT_EPISODES_WIT,
  EXTRACT_EPISODES_4UP,
  EXTRACT_SEARCH,
  EXTRACT_RECENT,
  EXTRACT_LISTING,
  EXTRACT_WIT_GENRE,
  EXTRACT_VIDEO_SERVERS,
  EXTRACT_TITLE_MATCH,
  HOOK_VIDEO_BEFORE,
  COLLECT_VIDEO_AFTER,
} from "./scripts";

export { ScraperHost } from "./ScraperHost";

// How long a direct (plain fetch) read gets on its own before the WebView
// fallback is started alongside it (see hedge.ts). Direct reads of these
// pages normally finish in well under a second; past a few seconds the
// connection is usually hung or Cloudflare-blocked.
export const DIRECT_HEDGE_MS = 5000;

const UP4_BASE = "https://w1.anime4up.rest";

/* ── HOME ──────────────────────────────────────── */

export type RawAnime = {
  title: string; href: string; image: string | null;
  type: string | null; status: string | null; description: string | null;
  isNew: boolean; rating: string | null;
};
export type RawFeatured = {
  title: string; href: string; image: string | null;
  description: string | null; genres: string[];
};
export type RawEpisodeCard = {
  title: string; href: string; image: string | null;
  animeTitle: string; animeHref: string; isNew: boolean;
};

export async function scrapeWitanimeHome(signal?: AbortSignal) {
  const base = await getWitBase();
  return enqueue({
    url: `${base}/`,
    injectAfter: EXTRACT_HOME_WIT,
    timeoutMs: 35000,
  }, signal) as Promise<{
    featured: RawFeatured[];
    animes: RawAnime[];
    episodes: RawEpisodeCard[];
    // Home rails below "latest episodes" (present on the current layout only).
    latestMovies?: RawAnime[];
    topAnimes?: RawAnime[];
    topMovies?: RawAnime[];
  }>;
}

export async function scrapeAnime4upHome() {
  return enqueue({
    url: `${UP4_BASE}/home8/`,
    injectAfter: EXTRACT_HOME_4UP,
    timeoutMs: 35000,
  }) as Promise<{
    featured: RawFeatured[];
    animes: Pick<RawAnime, "title" | "href" | "image" | "type">[];
    episodes: RawEpisodeCard[];
  }>;
}

/* ── EPISODES (detail page) ────────────────────── */

export type RawDetail = {
  title: string; poster: string; synopsis: string;
  genres: string[];
  episodes: { title: string; number: number; type: string; screenshot: string; href: string | null }[];
};

export async function scrapeEpisodesPage(animeUrl: string, priority = false) {
  const is4up = isAnime4upUrl(animeUrl);
  const isWit = /witanime\./i.test(animeUrl);
  const viaWebView = async (signal?: AbortSignal) => {
    const url = isWit ? rewriteWitUrl(animeUrl, await getWitBase()) : animeUrl;
    return enqueue({
      url,
      injectAfter: is4up ? EXTRACT_EPISODES_4UP : EXTRACT_EPISODES_WIT,
      timeoutMs: 35000,
      priority,
    }, signal) as Promise<RawDetail>;
  };
  // Static HTML carries the full detail in <1s; the WebView render is the
  // fallback (unknown layout, CF challenge, network failure). Hedged: a hung
  // direct fetch no longer holds the WebView back for its whole retry ladder.
  if (isWit) {
    let webViewError: unknown = null;
    const result = await hedge<RawDetail>(
      () => fetchWitDetailDirect(animeUrl).catch(() => null),
      (signal) => viaWebView(signal).catch((e) => { webViewError = e; return null; }),
      { delayMs: DIRECT_HEDGE_MS },
    );
    if (result) return result;
    throw webViewError instanceof Error ? webViewError : new Error("detail unavailable");
  }
  return viaWebView();
}

/* ── SEARCH ────────────────────────────────────── */

export type RawSearchResult = { title: string; href: string; image: string | null; type: string | null; status: string | null; synopsis: string | null };

export async function scrapeSearch(query: string) {
  const base = await getWitBase();
  const url = `${base}/search?q=${encodeURIComponent(query)}`;
  return enqueue({
    url,
    injectAfter: EXTRACT_SEARCH,
    timeoutMs: 25000,
  }) as Promise<{ results: RawSearchResult[] }>;
}

// Same card grid, anime4up side. Run in parallel with scrapeSearch so the
// search page can merge results from both sources.
export async function scrapeSearchUp4(query: string) {
  const url = `${UP4_BASE}/?search_param=animes&s=${encodeURIComponent(query)}`;
  return enqueue({
    url,
    injectAfter: EXTRACT_SEARCH,
    timeoutMs: 25000,
  }) as Promise<{ results: RawSearchResult[] }>;
}

/* ── RECENT (episode archive paginated) ────────── */

export async function scrapeRecent(page = 1) {
  const url = page === 1 ? `${UP4_BASE}/episode/` : `${UP4_BASE}/episode/page/${page}/`;
  let webViewError: unknown = null;
  const result = await hedge<{ episodes: RawEpisodeCard[]; hasNext: boolean }>(
    () => fetchAnime4upRecentPageDirect(page).catch(() => null),
    async (signal) => {
      try {
        const r = await enqueue({ url, injectAfter: EXTRACT_RECENT, timeoutMs: 30000 }, signal) as { episodes: RawEpisodeCard[] };
        return { ...r, hasNext: r.episodes.length > 0 };
      } catch (e) {
        webViewError = e;
        return null;
      }
    },
    { delayMs: DIRECT_HEDGE_MS, valid: (r) => r.episodes.length > 0 },
  );
  if (result) return result;
  if (webViewError) throw webViewError;
  return { episodes: [] as RawEpisodeCard[], hasNext: false };
}

/* ── GENRE / ALL-ANIME (paginated card grid) ───── */

// The current Livewire browse filter uses stable English genre values.
const GENRE_SLUG_MAP: Record<string, string> = {
  Action: "action",
  Adventure: "adventure",
  Comedy: "comedy",
  Drama: "drama",
  Fantasy: "fantasy",
  Horror: "horror",
  Mystery: "mystery",
  Romance: "romance",
  "Sci-Fi": "sci-fi",
  "Slice of Life": "slice-of-life",
  Sports: "sports",
  Supernatural: "supernatural",
  Thriller: "thriller",
  Mecha: "mecha",
  Shounen: "shounen",
  Seinen: "seinen",
};

export async function scrapeGenre(genre: string, page = 1) {
  const base = await getWitBase();
  const slug = GENRE_SLUG_MAP[genre] || genre.toLowerCase();
  const url = `${base}/browse?page=${page}`;
  return enqueue({
    url,
    injectAfter: EXTRACT_WIT_GENRE(slug, page),
    timeoutMs: 30000,
  }) as Promise<{ items: { title: string; href: string; image: string | null; type: string | null; status: string | null; synopsis: null }[] }>;
}

export async function scrapeAllAnime(page = 1, signal?: AbortSignal) {
  const base = await getWitBase();
  const url = `${base}/browse?page=${page}`;
  return enqueue({
    url,
    injectAfter: EXTRACT_LISTING,
    timeoutMs: 30000,
  }, signal) as Promise<{ items: { title: string; href: string; image: string | null; type: string | null; status: string | null; synopsis: null }[] }>;
}

/* ── DIRECT (no-WebView) listing/search fast paths ──────────────
 * witanime serves these pages as static HTML, so a plain GET + regex parse is
 * far faster and more reliable than rendering them in the hidden WebView.
 * Each returns null on failure so callers can fall back to the WebView scrape. */

export async function scrapeGenreDirect(
  _genre: string,
  _page = 1,
): Promise<{ items: WitCard[]; hasNext: boolean } | null> {
  // The current site applies genre filters through Livewire; use the WebView
  // path above rather than returning an unfiltered /browse page.
  return null;
}

export async function scrapeAllAnimeDirect(page = 1) {
  const base = await getWitBase();
  const url = `${base}/browse?page=${page}`;
  const items = await fetchWitListingDirect(url);
  if (!items) return null;
  return { items, hasNext: items.length > 0 };
}

export async function searchWitanimeDirectList(query: string) {
  const results = await searchWitanimeDirect(query);
  if (!results) return null;
  return { results };
}

/* ── CROSS-SOURCE TITLE MATCH ─────────────────── */

// Searches a different source by title and returns the best-matching anime
// URL. Used to discover an anime's anime4up URL from its witanime title (or
// vice versa) so video-server extraction can pull from BOTH sources.
export async function findCrossSourceUrl(
  title: string,
  primarySource: "witanime" | "anime4up",
): Promise<string | null> {
  if (!title) return null;
  const wantTarget = primarySource === "witanime" ? "anime4up" : "witanime";
  const base = wantTarget === "anime4up" ? UP4_BASE : await getWitBase();
  const searchUrl = wantTarget === "anime4up"
    ? `${base}/?search_param=animes&s=${encodeURIComponent(title)}`
    : `${base}/search?q=${encodeURIComponent(title)}`;
  try {
    const r = await enqueue({
      url: searchUrl,
      injectAfter: EXTRACT_TITLE_MATCH(title),
      timeoutMs: 25000,
    }) as { url: string | null; score: number };
    return r.url;
  } catch {
    return null;
  }
}

/* ── VIDEO SERVERS (find iframes on episode page) ── */

export type RawServer = { id: string; name: string; iframeUrl: string; provider: string; sandbox?: string | false; referrerPolicy?: string };

export async function scrapeVideoServers(episodeUrl: string, signal?: AbortSignal) {
  const url = /witanime\./i.test(episodeUrl)
    ? rewriteWitUrl(episodeUrl, await getWitBase())
    : episodeUrl;
  return enqueue({
    url,
    injectAfter: EXTRACT_VIDEO_SERVERS,
    timeoutMs: 60000,
    // This is the list the watch screen is waiting to display. The host keeps
    // a WebView slot reserved for priority work, so use it instead of sitting
    // behind unrelated background scrapes while that slot stays idle.
    priority: true,
  }, signal) as Promise<{ servers: RawServer[]; episodeTitle: string; animeTitle: string; up4EpisodeUrl?: string | null; up4AnimeUrl?: string | null }>;
}

/* ── VIDEO URL (m3u8/mp4 from embed) ──────────── */

export async function extractVideoUrl(embedUrl: string, priority = false) {
  return enqueue({
    url: embedUrl,
    injectBefore: /vik(?:i|1)ngfile\.(?:com|site)/i.test(embedUrl) ? undefined : HOOK_VIDEO_BEFORE,
    injectAfter: COLLECT_VIDEO_AFTER,
    // 40s: the collector's internal 28s loop starts at early injection (first
    // bytes), so on a slow connection the page load no longer eats the whole
    // budget — but the job still needs to outlast the loop plus load slack.
    timeoutMs: 40000,
    priority,
    allFrames: true,
  }) as Promise<{ url: string }>;
}
