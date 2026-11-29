import { normFuzzy } from "./fuzzy";
import { withTimeout } from "./requestCache";
import { hedge } from "./scraper/hedge";

const FALLBACK_STAGGER_MS = 1200;
const HOME_HEDGE_MS = 6000;

export async function loadWitanimeHome<T>(
  direct: () => Promise<T | null>,
  webView: (signal?: AbortSignal) => Promise<T | null>,
  fallbacks: (() => Promise<T | null>)[] = [],
): Promise<T | null> {
  // Direct first; the WebView joins if direct is slow/hung or fails (hedge.ts),
  // instead of waiting out the direct fetch's whole retry ladder.
  const primary = hedge<T>(
    () => direct().catch(() => null),
    (signal) => webView(signal).catch(() => null),
    { delayMs: HOME_HEDGE_MS },
  );
  if (!fallbacks.length) return primary;
  const secondary = Promise.any(fallbacks.map(async (load) => {
    // Stagger the fallbacks behind the primary direct fetch: three full-page
    // parses landing on the JS thread together is what makes the first taps lag.
    await new Promise((resolve) => setTimeout(resolve, FALLBACK_STAGGER_MS));
    const home = await withTimeout(load(), 40_000, null);
    if (!home) throw new Error("source home unavailable");
    return home;
  })).catch(() => null);
  return Promise.race([
    primary.then((home) => home || secondary),
    // Prefer the canonical feed when it answers promptly; a blocked primary
    // must not hold a reachable source behind its full browser timeout.
    secondary.then(async (home) => home ? await withTimeout(primary, 3000, null) || home : primary),
  ]);
}

type RecentEpisodeLike = { href?: string | null; animeHref?: string | null; animeTitle?: string | null };

// One episode card per anime (the primary source's newest), in source order.
// Anime4up's recent archive is often dominated by a batch upload (a whole
// season dumped at once), so its own per-anime de-dupe can collapse page 1 to
// a couple of cards. Merging the witanime home feed backfills the rail.
// The same anime carries a different animeHref per source, so de-dupe on the
// normalized title too ("Liar Game" from anime4up vs "LIAR GAME" from witanime).
export function mergeRecentEpisodes<T extends RecentEpisodeLike>(
  primary: readonly T[],
  fallback: readonly T[],
): T[] {
  const seenHref = new Set<string>();
  const seenTitle = new Set<string>();
  const out: T[] = [];
  for (const ep of [...primary, ...fallback]) {
    const hrefKey = (ep.animeHref || ep.href || "").toLowerCase().replace(/\/+$/, "").trim();
    const titleKey = normFuzzy(ep.animeTitle || "");
    if ((hrefKey && seenHref.has(hrefKey)) || (titleKey && seenTitle.has(titleKey))) continue;
    if (hrefKey) seenHref.add(hrefKey);
    if (titleKey) seenTitle.add(titleKey);
    out.push(ep);
  }
  return out;
}

type EpisodeLike = {
  href?: string | null;
  title?: string | null;
  animeHref?: string | null;
  animeTitle?: string | null;
};

// Keys identifying the parent anime: the per-source href AND the normalized
// title. One anime arrives from witanime and anime4up with different hrefs, so
// href alone lets cross-source duplicates through — and the same source can
// spell the title differently ("World Is Dancing" vs "World is dancing").
// witanime rotates its TLD (.site/.life/.you) and cached pages can straddle a
// rotation, so the href key drops the TLD (same rule as lib/history normAnimeKey).
function hrefAnimeKey(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    const labels = u.hostname.replace(/^www\./, "").split(".");
    const sld = labels.length >= 2 ? labels[labels.length - 2] : labels[0];
    let path = u.pathname;
    try { path = decodeURIComponent(path); } catch {}
    return (sld + path).replace(/\/+$/, "").toLowerCase();
  } catch {
    return s.toLowerCase().replace(/\/+$/, "");
  }
}

// "Kusuriya no Hitorigoto 3rd Season Cour 1" (witanime) and "…3rd Season"
// (anime4up) are the same show for a one-card-per-anime feed.
function titleAnimeKey(raw: string): string {
  return normFuzzy(String(raw || "").replace(/[\s\-:–]*\b(?:cour|part)\s*\d+\s*$/i, ""));
}

export function episodeAnimeKeys(ep: EpisodeLike): string[] {
  const keys: string[] = [];
  const href = hrefAnimeKey(String(ep.animeHref || ""));
  if (href) keys.push("h:" + href);
  const title = titleAnimeKey(ep.animeTitle || "");
  if (title) keys.push("t:" + title);
  if (!keys.length) keys.push("x:" + String(ep.href || ep.title || ""));
  return keys;
}

/** Keep only the newest episode for each anime across every loaded page. */
export function dedupeRecentEpisodes<T extends EpisodeLike>(
  eps: readonly T[],
  seen: Set<string>,
): T[] {
  const out: T[] = [];
  for (const ep of eps) {
    const keys = episodeAnimeKeys(ep);
    if (keys.some((key) => seen.has(key))) continue;
    for (const key of keys) seen.add(key);
    out.push(ep);
  }
  return out;
}
