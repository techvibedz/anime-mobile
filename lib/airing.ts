// Next-episode countdown for the anime detail page.
//
// The streaming sources expose no exact future air times, so the countdown uses
// AniList's nextAiringEpisode — the only source with a real timestamp. The
// weekly schedule screen (witanime) lists days but no times, so it can't back
// a countdown.
//
// One POST per title, deduped in-flight and cached. Because the payload is an
// absolute `airingAt` timestamp (not a relative "X seconds left"), a slightly
// stale cache is still correct — the countdown is always recomputed from the
// timestamp on the device clock. We still cap the cache at 6h so that once an
// episode airs the next one rolls in promptly. A null result (anime finished or
// not on the timetable) is cached briefly so finished series don't re-hit the network
// on every visit.

import AsyncStorage from "@react-native-async-storage/async-storage";
import { getAltTitles } from "./animeInfo";

export interface NextAiring {
  /** Episode number that is about to air. */
  episode: number;
  /** Unix timestamp (seconds) when it airs. */
  airingAt: number;
}

// v2 drops outage-era null entries written while AniList was disabled.
const CACHE_PREFIX = "@anime_airing_v2:";
const HIT_TTL = 6 * 60 * 60 * 1000;  // 6h for "currently airing" hits
const MISS_TTL = 24 * 60 * 60 * 1000; // 24h for "no upcoming episode" misses

const ANILIST_URL = "https://graphql.anilist.co";
// Pull a *page* of candidates (not just AniList's single top hit) with every
// name they're known by. A plain `Media(search)` often locks onto a finished
// season/movie and reports "no upcoming episode" even when another season of
// the same show is actively airing — fetching several entries lets us pick the
// best title match that is genuinely releasing.
const QUERY = `query ($search: String) {
  Page(perPage: 10) {
    media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
      title { romaji english native }
      synonyms
      status
      episodes
      nextAiringEpisode { airingAt episode }
    }
  }
}`;

type Cached = { ts: number; data: NextAiring | null };

const mem = new Map<string, NextAiring | null>();
const inflight = new Map<string, Promise<NextAiring | null>>();

function norm(s: string): string {
  return (s || "")
    // NFKC folds Unicode numerals ("Mushoku Tensei Ⅲ" → "III"); stripping them
    // as non-ASCII used to lose the season and miss the AniList match.
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Strip season / part / arc qualifiers so a noisy scraped title collapses to
// the base franchise name AniList indexes under. The source sites tack on lots
// of extra context the API never sees, e.g.
//   "Youkoso Jitsuryoku Shijou Shugi no Kyoushitsu e 4th Season : 2-nensei-hen 1 gakki"
//   → "youkoso jitsuryoku shijou shugi no kyoushitsu e"
// Searching the bare franchise name returns every season (one of which is the
// airing one we're after), whereas the full noisy string returns junk or
// nothing.
function baseTitle(title: string): string {
  let s = (title || "").normalize("NFKC").toLowerCase();
  // Drop an arc subtitle after a colon ("… : 2-nensei-hen 1 gakki").
  s = s.split(/[:：]/)[0];
  // Cut from the first season/part/cour marker onward.
  s = s.replace(/\b\d+(st|nd|rd|th)\s+season\b.*$/i, "");
  s = s.replace(/\bseason\s*\d+\b.*$/i, "");
  s = s.replace(/\b(the\s+)?final\s+season\b.*$/i, "");
  s = s.replace(/\bpart\s*\d+\b.*$/i, "");
  s = s.replace(/\bcour\s*\d+\b.*$/i, "");
  s = s.replace(/\b\d+(st|nd|rd|th)\b.*$/i, ""); // bare ordinal: "4th …"
  s = s.replace(/[-–]?hen\b.*$/i, "");           // "-hen" arc marker
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

// How well a candidate's various titles match any of the query forms (the full
// scraped title and its stripped base). Exact (normalized) match scores
// highest; a candidate whose title STARTS WITH the query is a real same-series
// match ("… 4th Season"); a mere containment ("Boruto: Naruto Next
// Generations" for query "naruto") is too weak to trust with a countdown.
export function titleScore(c: any, queries: string[]): number {
  const titles: string[] = [
    c?.title?.romaji,
    c?.title?.english,
    c?.title?.native,
    ...(Array.isArray(c?.synonyms) ? c.synonyms : []),
  ].filter(Boolean).map(norm).filter(Boolean);
  let score = 0;
  for (const q of queries) {
    if (!q) continue;
    for (const nt of titles) {
      if (nt === q) score = Math.max(score, 1000);
      else if (nt.startsWith(q)) score = Math.max(score, 500);
      else if (nt.includes(q)) score = Math.max(score, 300);
    }
  }
  return score;
}

function validAiring(n: any): NextAiring | null {
  if (!n || typeof n.airingAt !== "number" || typeof n.episode !== "number") return null;
  // Guard against a stale "next" episode whose airing time has already passed.
  if (n.airingAt * 1000 <= Date.now()) return null;
  return { episode: n.episode, airingAt: n.airingAt };
}

async function searchCandidates(search: string): Promise<any[]> {
  const res = await fetch(ANILIST_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { search: search.normalize("NFKC").trim() } }),
  });
  if (!res.ok) return [];
  const json = await res.json();
  return json?.data?.Page?.media || [];
}

// From a candidate pool, return the airing episode of the best title match.
// ONLY exact/prefix matches are trusted: falling back to AniList's raw ordering
// (or to weak containment matches) is how a finished "Naruto" page ended up
// showing "Boruto" episode numbers. No trustworthy match = no countdown.
export function pickAiring(candidates: any[], queries: string[]): NextAiring | null {
  if (candidates.length === 0) return null;
  const ranked = candidates
    .map((c) => ({ c, s: titleScore(c, queries) }))
    .filter((x) => x.s >= 500)
    .sort((a, b) => b.s - a.s);
  for (const x of ranked) {
    const n = validAiring(x.c.nextAiringEpisode);
    if (n) return n;
  }
  return null;
}

function rankedCandidates(candidates: any[], queries: string[]): any[] {
  return candidates
    .map((c) => ({ c, s: titleScore(c, queries) }))
    .filter((x) => x.s >= 500)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.c);
}

function pickFinished(candidates: any[], queries: string[], lastKnownEp?: number | null): boolean | null {
  for (const c of rankedCandidates(candidates, queries)) {
    if (validAiring(c.nextAiringEpisode) || c.status === "RELEASING") return false;
    if (c.status === "FINISHED") {
      const total = typeof c.episodes === "number" ? c.episodes : null;
      // ponytail: 1-episode tolerance. AniList often counts an episode 0 /
      // recap the sources don't list (Mushoku Tensei II: 13 vs 12), which
      // blocked "finished" forever. Ceiling: a source missing exactly the
      // real finale would read finished — rare, and the airing status
      // already says the series is over.
      if (total && lastKnownEp && lastKnownEp < total - 1) return false;
      return true;
    }
  }
  return null;
}

async function doFetch(title: string): Promise<NextAiring | null> {
  // The weekly schedule carries no air times, so it can't back a countdown —
  // AniList is the only source with a real nextAiringEpisode timestamp.
  return doFetchAniList(title);
}

async function doFetchAniList(title: string): Promise<NextAiring | null> {
  const base = baseTitle(title);
  const queries = new Set([norm(title), norm(base)].filter(Boolean));

  // First try the title as-is (precise when it already matches AniList).
  let pick = pickAiring(await searchCandidates(title), [...queries]);
  if (pick) return pick;

  // Fall back to the stripped franchise name, which surfaces the airing season
  // for titles weighed down by arc/part suffixes the API doesn't recognize.
  if (base && base !== title.trim().toLowerCase()) {
    pick = pickAiring(await searchCandidates(base), [...queries]);
    if (pick) return pick;
  }

  // Last resort: resolve cross-language names via Jikan (romaji / English /
  // Japanese / synonyms) and search AniList with each. Catches titles whose
  // romanization on the source site differs from AniList's spelling — the same
  // bridge the search screen uses. Each alt also feeds the match queries so the
  // airing candidate is recognised. Bounded to a few tries; results are cached.
  try {
    const alts = await getAltTitles(base || title);
    for (const alt of alts.slice(0, 4)) {
      const altBase = baseTitle(alt);
      [norm(alt), norm(altBase)].filter(Boolean).forEach((q) => queries.add(q));
      pick = pickAiring(await searchCandidates(altBase || alt), [...queries]);
      if (pick) return pick;
    }
  } catch {}
  return null;
}

async function doFetchFinished(title: string, lastKnownEp?: number | null): Promise<boolean> {
  const base = baseTitle(title);
  const queries = new Set([norm(title), norm(base)].filter(Boolean));

  let pick = pickFinished(await searchCandidates(title), [...queries], lastKnownEp);
  if (pick != null) return pick;

  if (base && base !== title.trim().toLowerCase()) {
    pick = pickFinished(await searchCandidates(base), [...queries], lastKnownEp);
    if (pick != null) return pick;
  }

  try {
    const alts = await getAltTitles(base || title);
    for (const alt of alts.slice(0, 4)) {
      const altBase = baseTitle(alt);
      [norm(alt), norm(altBase)].filter(Boolean).forEach((q) => queries.add(q));
      pick = pickFinished(await searchCandidates(altBase || alt), [...queries], lastKnownEp);
      if (pick != null) return pick;
    }
  } catch {}
  return false;
}

/**
 * Resolve the next airing episode for `title`, or null when the anime isn't
 * currently airing (finished, between seasons, or not on the timetable). Cached in
 * memory + on disk so re-opening a page never re-hits the network.
 */
export async function fetchNextAiring(title: string): Promise<NextAiring | null> {
  if (!title || !title.trim()) return null;
  const key = title.toLowerCase().trim();
  if (mem.has(key)) {
    const hit = mem.get(key);
    // A memoized result whose airing time has passed is stale — the next
    // episode must be resolved instead of showing the just-aired one forever.
    if (!hit || hit.airingAt * 1000 > Date.now()) return hit!;
    mem.delete(key);
  }
  const pending = inflight.get(key);
  if (pending) return pending;

  const p = (async (): Promise<NextAiring | null> => {
    try {
      const raw = await AsyncStorage.getItem(CACHE_PREFIX + key);
      if (raw) {
        const parsed: Cached = JSON.parse(raw);
        const ttl = parsed.data ? HIT_TTL : MISS_TTL;
        // A cached hit is only valid while its airing time is still in the future.
        const stillFuture = !parsed.data || parsed.data.airingAt * 1000 > Date.now();
        if (Date.now() - parsed.ts < ttl && stillFuture) {
          mem.set(key, parsed.data);
          return parsed.data;
        }
      }
    } catch {}
    try {
      const data = await doFetch(title);
      mem.set(key, data);
      try {
        await AsyncStorage.setItem(CACHE_PREFIX + key, JSON.stringify({ ts: Date.now(), data } as Cached));
      } catch {}
      return data;
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

/** True only when AniList explicitly says the matching series is finished. */
export async function fetchSeriesFinished(title: string, lastKnownEp?: number | null): Promise<boolean> {
  if (!title || !title.trim()) return false;
  try { return await doFetchFinished(title, lastKnownEp); }
  catch { return false; }
}

/* ── Backfill filter for the "new episodes" feed ──────────────────
 *
 * anime4up's /episode/ archive (and its home widget) list whatever episode
 * post was created last, so long-finished shows resurface as "new" whenever
 * the site backfills them (e.g. Serial Experiments Lain (1998) — الحلقة 3).
 * AniList is the only source that knows the real airing status, so drop
 * recent items whose series is explicitly FINISHED and has no releasing
 * season. Fail-open: an unresolved title or an AniList outage keeps the item
 * rather than hiding a genuinely new episode. */

/** Finished only when a trusted (exact/prefix) match exists, says FINISHED,
 *  and no trusted match is still releasing (a later season under the same
 *  base title must keep the episode). Untrusted candidates ⇒ false. */
export function seriesIsFinished(candidates: any[], queries: string[]): boolean {
  const ranked = rankedCandidates(candidates, queries);
  if (ranked.some((c) => validAiring(c.nextAiringEpisode) || c.status === "RELEASING")) return false;
  return ranked.some((c) => c.status === "FINISHED");
}

const BATCH_FIELDS =
  "title { romaji english native } synonyms status episodes nextAiringEpisode { airingAt episode }";
const BATCH_SIZE = 8;

function batchQuery(count: number): string {
  const vars = Array.from({ length: count }, (_, i) => `$s${i}: String`).join(", ");
  const picks = Array.from(
    { length: count },
    (_, i) => `p${i}: Page(perPage: 5) { media(search: $s${i}, type: ANIME) { ${BATCH_FIELDS} } }`,
  ).join(" ");
  return `query (${vars}) { ${picks} }`;
}

// One POST resolves BATCH_SIZE titles at once (aliased Page lookups, so an
// unknown title returns an empty media list instead of failing the request).
async function searchTitlesBatch(words: string[]): Promise<any[][]> {
  const out: any[][] = words.map(() => []);
  const chunks: number[][] = [];
  for (let i = 0; i < words.length; i += BATCH_SIZE) {
    chunks.push(Array.from({ length: Math.min(BATCH_SIZE, words.length - i) }, (_, j) => i + j));
  }
  await Promise.all(
    chunks.map(async (idxs) => {
      const variables: Record<string, string> = {};
      idxs.forEach((wordIdx, aliasIdx) => { variables[`s${aliasIdx}`] = words[wordIdx]; });
      const post = () => fetch(ANILIST_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query: batchQuery(idxs.length), variables }),
      });
      let res = await post();
      if (res.status === 429) {
        // One polite retry: AniList's per-minute window usually frees a slot fast.
        const after = Number(res.headers.get("retry-after")) || 0;
        await new Promise((r) => setTimeout(r, Math.min(Math.max(after, 2), 8) * 1000));
        res = await post();
      }
      // A rate-limited/failed reply must NOT read as "no match": that path
      // caches "keep" for 24h, so a burst (see-all prefetch) let finished
      // backfill through for a day. Throw → caller fails open WITHOUT caching.
      if (!res.ok) throw new Error(`anilist ${res.status}`);
      const json = await res.json();
      idxs.forEach((wordIdx, aliasIdx) => {
        const media = json?.data?.[`p${aliasIdx}`]?.media;
        if (Array.isArray(media)) out[wordIdx] = media;
      });
    }),
  );
  return out;
}

// v1: title → whether AniList says the series is finished.
const FINISHED_CACHE_PREFIX = "@anime_finished_v1:";
const FINISHED_TTL = 7 * 24 * 60 * 60 * 1000; // terminal until a new season entry appears
const KEEP_TTL = 24 * 60 * 60 * 1000;         // releasing → re-check daily
const finishedMem = new Map<string, boolean>();

async function readFinishedCache(title: string): Promise<boolean | null> {
  const key = norm(title);
  if (!key) return null;
  if (finishedMem.has(key)) return finishedMem.get(key)!;
  try {
    const raw = await AsyncStorage.getItem(FINISHED_CACHE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { finished?: boolean; ts?: number };
    const ttl = parsed.finished ? FINISHED_TTL : KEEP_TTL;
    if (typeof parsed.finished === "boolean" && typeof parsed.ts === "number" && Date.now() - parsed.ts < ttl) {
      finishedMem.set(key, parsed.finished);
      return parsed.finished;
    }
  } catch {}
  return null;
}

function writeFinishedCache(title: string, finished: boolean) {
  const key = norm(title);
  if (!key) return;
  finishedMem.set(key, finished);
  AsyncStorage.setItem(FINISHED_CACHE_PREFIX + key, JSON.stringify({ finished, ts: Date.now() })).catch(() => {});
}

/** Keep only episodes that are not backfilled uploads of a finished series.
 *  Never throws: every failure keeps the item. */
// Callers (the see-all grid fetches/prefetches several archive pages at once)
// run one at a time: a parallel burst trips AniList's rate limit, and each run
// warms the per-title cache for the next.
let filterChain: Promise<unknown> = Promise.resolve();
export function filterFinishedEpisodes<T extends { animeTitle?: string | null }>(
  episodes: readonly T[],
): Promise<T[]> {
  const run = filterChain.then(() => filterFinishedEpisodesNow(episodes));
  filterChain = run.catch(() => {});
  return run;
}

async function filterFinishedEpisodesNow<T extends { animeTitle?: string | null }>(
  episodes: readonly T[],
): Promise<T[]> {
  const titles = [...new Set(episodes.map((e) => (e.animeTitle || "").trim()).filter(Boolean))].slice(0, 40);
  if (titles.length === 0) return [...episodes];

  const verdict = new Map<string, boolean>(); // norm(title) → finished?
  const missing: string[] = [];
  for (const title of titles) {
    if (!norm(title)) { verdict.set(norm(title), false); continue; } // Arabic-only: AniList can't resolve
    const cached = await readFinishedCache(title);
    if (cached == null) missing.push(title);
    else verdict.set(norm(title), cached);
  }

  if (missing.length) {
    try {
      // Wave 1 — the title as scraped. Wave 2 (base franchise name) only runs
      // for titles whose raw search had no trusted match, e.g. arc-heavy names
      // AniList doesn't index ("…: U-17 World Cup Kesshou Member Ketteisen").
      const first = await searchTitlesBatch(missing);
      const retry: string[] = [];
      missing.forEach((title, i) => {
        const candidates = first[i] || [];
        const queries = [...new Set([norm(title), norm(baseTitle(title))].filter(Boolean))];
        if (rankedCandidates(candidates, queries).length > 0) {
          verdict.set(norm(title), seriesIsFinished(candidates, queries));
        } else if (norm(baseTitle(title)) !== norm(title)) {
          retry.push(title);
        } else {
          verdict.set(norm(title), false); // nothing trusted ⇒ keep
        }
      });
      if (retry.length) {
        const second = await searchTitlesBatch(retry.map((title) => baseTitle(title)));
        retry.forEach((title, i) => {
          const candidates = second[i] || [];
          const queries = [...new Set([norm(title), norm(baseTitle(title))].filter(Boolean))];
          verdict.set(
            norm(title),
            rankedCandidates(candidates, queries).length > 0 && seriesIsFinished(candidates, queries),
          );
        });
      }
      for (const title of missing) writeFinishedCache(title, verdict.get(norm(title)) ?? false);
    } catch {
      // fail-open, but keep verdicts wave 1 already settled
      for (const title of missing) if (!verdict.has(norm(title))) verdict.set(norm(title), false);
    }
  }

  return episodes.filter((e) => !verdict.get(norm((e.animeTitle || "").trim())));
}
