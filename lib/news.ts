// Anime News feed — scraped straight from MyAnimeList's global news index
// (https://myanimelist.net/news), which lists the LATEST articles across every
// anime, newest-first, ~20 per page (?p=N). This replaces the old Jikan
// per-season aggregation, which could only ever surface news about a handful
// of airing titles and routinely showed weeks-old items as "latest".
//
// Brand safety: two layers drop adult (+18) articles before they are translated
// or displayed — a keyword guard on the English headline (isSafeNews), and a
// subject check (adultNewsIds): the work each headline quotes is looked up on
// AniList (one batched request per index page) and adult / Hentai / Ecchi
// subjects are dropped. Headlines use Japanese titles ("Killing Bites",
// "Yumene Connect"), so the keyword guard alone let most of these through.
//
// Speed: the adult check and the Arabic translation run in parallel, and the
// first page is cached on disk so the screen paints instantly on open
// (getCachedNewsFirstPage) while the fresh feed loads behind it.
//
// Everything user-facing is Arabic: headlines, tag chips and article bodies are
// translated lazily (only the visible page / the opened article) via
// translateToArabic, which caches results on disk.
//
// The article DETAIL (app/news/[id].tsx) wants the full body + inline images +
// trailer embeds. MAL serves the article statically inside
// `<div class="… news-content-body">` — fetchNewsArticle() scrapes it into
// ordered text/image/video blocks and translates every text block, so the whole
// post (trailers included) reads in-app, in Arabic.

import AsyncStorage from "@react-native-async-storage/async-storage";
import { translateToArabic } from "./translate";
import { fetchHtml } from "./scraper/direct";
import { refreshHiddenNews, isHiddenNews, hideNews } from "./newsHidden";
import { isSafeNews, isSafeArticleText, quotedTitles, shortQuery, pickMedia, isUnsafeMedia, normTitle, type AlMedia } from "./newsSafety";

export { isSafeNews, quotedTitles };

const MAL = "https://myanimelist.net";
const PAGE_SIZE = 20; // == MAL index page size, so one app page == one GET

export interface NewsItem {
  /** MAL news post id — stable list key + de-dupe. */
  id: number;
  /** Headline, translated to Arabic (the NSFW guard runs on the English original first). */
  title: string;
  url: string;
  /** ISO timestamp of publication. */
  date: string;
  image: string | null;
  /** MAL tag chips ("Preview · Fall 2026"), translated to Arabic. */
  tags: string;
  comments: number;
  /** Position in MAL's newest-first index (page*100 + row) — the feed's sort key. */
  seq?: number;
}

/* ── Brand safety ─────────────────────────────────────────────
 * Rules live in lib/newsSafety.ts (pure + unit-tested). This section runs the
 * AniList subject check and caches a permanent verdict per MAL post id.
 *
 * STRICT by design: a post is shown only once it has a SAFE verdict. If
 * AniList can't answer (429 / outage), unverified posts that quote a work are
 * held back (not cached) and retried on the next load — they never "fail open".
 * Posts that quote no work are judged by the keyword guard alone. */

const VERDICT_KEY = "news-adult-verdicts-v3"; // v3: stricter rules → re-judge everything
const VERDICT_MAX = 1200;
let verdicts: Record<string, 0 | 1> | null = null;

async function loadVerdicts(): Promise<Record<string, 0 | 1>> {
  if (verdicts) return verdicts;
  try { verdicts = JSON.parse((await AsyncStorage.getItem(VERDICT_KEY)) || "{}") || {}; }
  catch { verdicts = {}; }
  return verdicts!;
}
function saveVerdicts(): void {
  if (!verdicts) return;
  const keys = Object.keys(verdicts);
  if (keys.length > VERDICT_MAX) {
    // Keep the newest posts (MAL ids grow over time).
    const keep = keys.sort((a, b) => Number(b) - Number(a)).slice(0, VERDICT_MAX);
    verdicts = Object.fromEntries(keep.map((k) => [k, verdicts![k]]));
  }
  AsyncStorage.setItem(VERDICT_KEY, JSON.stringify(verdicts)).catch(() => {});
}

/* Per-WORK verdict cache (normalized title → 0 safe / 1 unsafe). The same
 * shows appear in headline after headline, so after the first load almost no
 * post needs an AniList request at all — that is what keeps the feed fast. */
const TITLE_KEY = "news-title-verdicts-v1";
const TITLE_MAX = 4000;
let titleVerdicts: Record<string, 0 | 1> | null = null;
async function loadTitleVerdicts(): Promise<Record<string, 0 | 1>> {
  if (titleVerdicts) return titleVerdicts;
  try { titleVerdicts = JSON.parse((await AsyncStorage.getItem(TITLE_KEY)) || "{}") || {}; }
  catch { titleVerdicts = {}; }
  return titleVerdicts!;
}
function saveTitleVerdicts(): void {
  if (!titleVerdicts) return;
  const keys = Object.keys(titleVerdicts);
  if (keys.length > TITLE_MAX) {
    titleVerdicts = Object.fromEntries(keys.slice(keys.length - TITLE_MAX).map((k) => [k, titleVerdicts![k]]));
  }
  AsyncStorage.setItem(TITLE_KEY, JSON.stringify(titleVerdicts)).catch(() => {});
}

const AL_FIELDS = "isAdult genres popularity synonyms title{romaji english native} tags{name rank isAdult}";
/** AniList asked us to back off (429 Retry-After) until this time. */
let alCooldownUntil = 0;

/** Ms until AniList may be asked again (0 = now). */
export function newsCheckCooldownMs(): number {
  return Math.max(0, alCooldownUntil - Date.now());
}

async function anilistBatch(queries: string[]): Promise<AlMedia[][] | null> {
  if (!queries.length) return [];
  if (Date.now() < alCooldownUntil) return null; // don't burn a request into a 429
  const vars: Record<string, string> = {};
  const decl: string[] = [];
  const body: string[] = [];
  queries.forEach((q, i) => {
    vars[`q${i}`] = q;
    decl.push(`$q${i}:String`);
    body.push(`r${i}:Page(perPage:6){media(search:$q${i}){${AL_FIELDS}}}`);
  });
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: `query(${decl.join(",")}){${body.join(" ")}}`, variables: vars }),
      signal: ctrl.signal,
    });
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      alCooldownUntil = Date.now() + (Number.isFinite(ra) && ra > 0 ? Math.min(ra, 90) : 30) * 1000;
      return null;
    }
    if (!res.ok) return null;
    const j = await res.json();
    if (!j?.data) return null;
    return queries.map((_, i) => (j.data[`r${i}`]?.media || []) as AlMedia[]);
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Judge every not-yet-known work title. One request with the full titles; a
 * second, smaller one with shortened queries ONLY for titles the first missed.
 * Returns false when AniList couldn't answer (caller holds the posts back).
 */
async function judgeTitles(titles: string[]): Promise<boolean> {
  const tv = await loadTitleVerdicts();
  const todo = [...new Set(titles)].filter((q) => tv[normTitle(q)] === undefined);
  if (!todo.length) return true;
  const first = await anilistBatch(todo);
  if (!first) return false;
  const misses: string[] = [];
  todo.forEach((q, i) => {
    const m = pickMedia(q, first[i]);
    if (m) tv[normTitle(q)] = isUnsafeMedia(m) ? 1 : 0;
    else misses.push(q);
  });
  if (misses.length) {
    const shorts = misses.map((q) => shortQuery(q) || q);
    const second = await anilistBatch(shorts);
    if (!second) { saveTitleVerdicts(); return false; }
    misses.forEach((q, i) => {
      const m = pickMedia(q, [...first[todo.indexOf(q)], ...second[i]]);
      // Not on AniList at all → the headline keyword guard is the judge.
      tv[normTitle(q)] = m && isUnsafeMedia(m) ? 1 : 0;
    });
  }
  saveTitleVerdicts();
  return true;
}

/**
 * Split posts into safe / unsafe / held. `english` maps id → ENGLISH headline
 * (captured before translation mutates the items). Held = AniList unreachable;
 * held posts are NOT shown and NOT cached — they're retried later.
 */
async function classify(posts: NewsItem[], english: Map<number, string>): Promise<{ safe: NewsItem[]; held: NewsItem[] }> {
  const v = await loadVerdicts();
  const tv = await loadTitleVerdicts();
  const unknown = posts.filter((n) => v[n.id] === undefined);
  const ok = await judgeTitles(unknown.flatMap((n) => quotedTitles(english.get(n.id) || "")));
  const safe: NewsItem[] = [];
  const held: NewsItem[] = [];
  for (const n of posts) {
    if (v[n.id] === undefined) {
      const qs = quotedTitles(english.get(n.id) || "");
      const known = qs.map((q) => tv[normTitle(q)]);
      if (known.some((x) => x === 1)) v[n.id] = 1;
      else if (known.every((x) => x === 0)) v[n.id] = 0;
      else if (!ok) { held.push(n); continue; }
    }
    if (v[n.id] === 0) safe.push(n);
    else registry.delete(n.id);
  }
  saveVerdicts();
  return { safe, held };
}

/** Sync: has this post been judged unsafe or hidden by the admin (detail screen closes itself). */
export function isNewsPostBlocked(id: number): boolean {
  return verdicts?.[id] === 1 || isHiddenNews(id);
}

/**
 * Admin only: hide a post for every user (shared list, RLS-enforced) and drop
 * it from this session's feed. Returns false if the server refused.
 */
export async function hideNewsPost(id: number): Promise<boolean> {
  const english = englishTitles.get(id) ?? registry.get(id)?.title;
  const ok = await hideNews(id, english);
  if (ok) {
    feed = feed.filter((n) => n.id !== id);
    registry.delete(id);
    articleCache.delete(id);
  }
  return ok;
}

/** Permanently block a post (e.g. its body tripped the keyword guard). */
async function blockPost(id: number): Promise<void> {
  const v = await loadVerdicts();
  v[id] = 1;
  saveVerdicts();
  registry.delete(id);
  feed = feed.filter((n) => n.id !== id);
}

/* ── HTML helpers ─────────────────────────────── */

const ENTITIES: Record<string, string> = {
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#039;": "'",
  "&#39;": "'", "&apos;": "'", "&nbsp;": " ", "&mdash;": "—", "&ndash;": "–", "&hellip;": "…",
};
function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&[a-z#0-9]+;/gi, (e) => ENTITIES[e.toLowerCase()] ?? e);
}
function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "");
}

// MAL thumbnails are served resized (cdn…/r/130x130/….jpeg?s=sig) — strip the
// resize prefix + signature so the card shows the full-resolution image.
function malFullImg(u: string): string {
  return u.replace(/\/r\/\d+x\d+/, "").replace(/\?s=.*$/, "");
}

// MAL index dates look like "Jul 15, 2:48 AM" (no year for the current year).
// ponytail: parsed in DEVICE time while MAL shows US-Pacific — a few hours of
// skew on "time ago" labels; sorting is unaffected since the skew is uniform.
const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};
function parseMalDate(s: string): string {
  const m = s.trim().match(/^([A-Za-z]{3})\.?\s+(\d{1,2}),?\s+(?:(\d{4}),?\s+)?(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return "";
  const year = m[3] ? Number(m[3]) : new Date().getFullYear();
  const hour = (Number(m[4]) % 12) + (m[6].toUpperCase() === "PM" ? 12 : 0);
  const d = new Date(year, MONTHS[m[1].slice(0, 3).toLowerCase()] ?? 0, Number(m[2]), hour, Number(m[5]));
  // At the year boundary a December post parsed in January lands in the
  // future — roll it back a year.
  if (!m[3] && d.getTime() - Date.now() > 24 * 3600 * 1000) d.setFullYear(d.getFullYear() - 1);
  return d.toISOString();
}

/* ── News index (the feed) ──────────────────────
 * The whole feed is the MAL index itself: globally newest-first. Index pages
 * are fetched on demand as the user scrolls; only the visible slice is
 * translated so first paint isn't gated on translating everything. */

// Flat id→item registry so the detail screen can render an item the list
// already fetched, without re-scraping the index or passing objects via params.
const registry = new Map<number, NewsItem>();

/** Concurrency-capped map — keeps fetch/translation bursts polite. */
async function mapLimit<T>(arr: T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async () => { while (i < arr.length) await fn(arr[i++]); };
  await Promise.all(Array.from({ length: Math.min(limit, arr.length) }, worker));
}

export function getNewsItem(id: number): NewsItem | undefined {
  return registry.get(id);
}

// Parse one MAL news index page. Scoped to the main list (everything before
// the pagination bar) — the "New Anime" rail below it is DB additions, not news.
function parseNewsIndex(html: string): NewsItem[] {
  const cut = html.indexOf('class="pagination');
  const scope = cut > 0 ? html.slice(0, cut) : html;
  const out: NewsItem[] = [];
  const blocks = scope.split('<div class="box-unit3">');
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    const hm = b.match(/href="https:\/\/myanimelist\.net\/news\/(\d+)"/);
    const tm = b.match(/<li class="title">([\s\S]*?)<\/li>/);
    if (!hm || !tm) continue;
    const title = decodeEntities(stripTags(tm[1])).replace(/\s+/g, " ").trim();
    if (!title || !isSafeNews(title)) continue;
    const im = b.match(/<img[^>]*\bdata-src="([^"]+)"/);
    const dm = b.match(/<span class="di-ib pr4">([^<]+)<\/span>/);
    const cm = b.match(/<span class="di-b comment">(\d+)/);
    const tags: string[] = [];
    const gre = /<span class="tag tag-color\d+">([\s\S]*?)<\/span>/g;
    let g: RegExpExecArray | null;
    while ((g = gre.exec(b))) {
      const tag = decodeEntities(stripTags(g[1])).trim();
      if (tag) tags.push(tag);
    }
    out.push({
      id: Number(hm[1]),
      title,
      url: `${MAL}/news/${hm[1]}`,
      date: dm ? parseMalDate(dm[1]) : "",
      image: im ? malFullImg(im[1]) : null,
      tags: tags.join(" · "),
      comments: cm ? Number(cm[1]) : 0,
    });
  }
  return out;
}

let feed: NewsItem[] = [];        // SAFE posts only, sorted by seq (MAL newest-first)
let held: NewsItem[] = [];        // awaiting an AniList answer — never shown
const englishTitles = new Map<number, string>();
let malPage = 0;                  // index pages fetched so far
let exhausted = false;            // an index page came back empty
let feedInflight: Promise<void> | null = null;

function addToFeed(items: NewsItem[]): void {
  if (!items.length) return;
  const have = new Set(feed.map((n) => n.id));
  for (const n of items) if (!have.has(n.id)) feed.push(n);
  // MAL's own index order, so a late-verified post lands exactly where it
  // belongs instead of after older news.
  feed.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/** Re-check held posts (no-op while AniList asks us to back off). */
async function retryHeld(): Promise<void> {
  if (!held.length || newsCheckCooldownMs() > 0) return;
  const r = await classify(held, englishTitles);
  held = r.held;
  addToFeed(r.safe);
}

async function fetchNextIndexPage(): Promise<boolean> {
  if (exhausted) return false;
  const p = malPage + 1;
  const html = await fetchHtml(`${MAL}/news${p > 1 ? `?p=${p}` : ""}`, `${MAL}/`).catch(() => null);
  if (!html) return false; // transient failure — state untouched so a retry can succeed
  const batch = parseNewsIndex(html);
  if (!batch.length) { exhausted = true; return false; }
  malPage = p;
  const seen = new Set([...feed, ...held].map((n) => n.id));
  const fresh = batch.filter((n) => !seen.has(n.id));
  fresh.forEach((n, i) => {
    n.seq = p * 100 + i;
    englishTitles.set(n.id, n.title);
  });
  // Safety check and Arabic translation run side by side.
  const [r] = await Promise.all([classify(fresh, englishTitles), mapLimit(fresh, 8, translateItem)]);
  held.push(...r.held);
  addToFeed(r.safe);
  return true;
}

// Translate a visible item to Arabic in place + register it for the detail page.
// Idempotent: translateToArabic returns already-Arabic text untouched.
async function translateItem(n: NewsItem): Promise<void> {
  const [title, tags] = await Promise.all([
    translateToArabic(n.title),
    n.tags ? translateToArabic(n.tags) : Promise.resolve(""),
  ]);
  n.title = title;
  n.tags = tags;
  registry.set(n.id, n);
}

/**
 * The feed up to page `page` (inclusive), newest-first, translated to Arabic.
 * Returns the WHOLE list so far (not just the new page): a post verified late
 * slots into its proper place, so the screen replaces its list each time.
 * `retryInMs` > 0 means some posts are still awaiting the safety check —
 * call again after that delay to merge them in.
 */
export async function fetchNewsPage(page: number): Promise<{ items: NewsItem[]; hasMore: boolean; retryInMs: number }> {
  const need = (page + 1) * PAGE_SIZE;
  await Promise.all([retryHeld(), refreshHiddenNews()]);
  // Top of the feed: if the newest posts are only briefly blocked by AniList's
  // back-off, wait it out once so the first screen isn't missing them.
  if (page === 0 && held.length && newsCheckCooldownMs() > 0 && newsCheckCooldownMs() <= 3000) {
    await new Promise((r) => setTimeout(r, newsCheckCooldownMs()));
    await retryHeld();
  }
  let pages = 0;
  // Posts still awaiting their check NEVER block loading — they stay hidden
  // and slot into their exact place (seq order) once verified.
  while (feed.length < need && !exhausted && pages < 4) {
    feedInflight ??= fetchNextIndexPage().then(() => {}).finally(() => { feedInflight = null; });
    const before = malPage;
    await feedInflight;
    pages++;
    if (malPage === before) break; // index fetch failed — don't spin
  }
  const items = feed.filter((n) => !isHiddenNews(n.id)).slice(0, need);
  await mapLimit(items, 8, translateItem); // no-op for already-translated items
  if (items.length) {
    AsyncStorage.setItem(FEED_CACHE_KEY, JSON.stringify(items.slice(0, PAGE_SIZE))).catch(() => {});
  }
  return {
    items,
    hasMore: !exhausted || feed.length > need,
    retryInMs: held.length ? Math.max(newsCheckCooldownMs(), 4000) : 0,
  };
}

const FEED_CACHE_KEY = "news-feed-first-page-v1";

/**
 * Last successfully loaded first page (already translated + filtered), for an
 * instant first paint while fetchNewsPage(0) refreshes. Null if none cached.
 */
export async function getCachedNewsFirstPage(): Promise<NewsItem[] | null> {
  try {
    const raw = await AsyncStorage.getItem(FEED_CACHE_KEY);
    if (!raw) return null;
    const v = await loadVerdicts();
    await refreshHiddenNews().catch(() => {});
    const items = (JSON.parse(raw) as NewsItem[])
      .filter((n) => n && n.id && v[n.id] === 0 && !isHiddenNews(n.id)); // only SAFE, not admin-hidden
    for (const n of items) if (!registry.has(n.id)) registry.set(n.id, n);
    return items.length ? items : null;
  } catch {
    return null;
  }
}

/* ── Article detail (full body + images + trailers) ──────────
 * The MAL news page serves the whole article statically inside
 * `<div class="… news-content-body">` (inline <img>, <br>-separated text and
 * YouTube <iframe> embeds). We split it into ordered text/image/video blocks
 * and translate every text block to Arabic. If the container markup drifts,
 * fall back to the page's og:description so the screen never shows just a link. */

export interface ArticleBlock {
  type: "text" | "image" | "video";
  /** Arabic paragraph (text), absolute image URL (image), embed URL (video). */
  value: string;
}

const articleCache = new Map<number, ArticleBlock[]>();
const MAX_BLOCKS = 120; // bound translation cost on pathological list-style posts

// Inner HTML of the article container via balanced-div matching (the article
// can contain nested divs, so a naïve cut-to-next-marker would truncate).
function extractArticleDiv(html: string): string | null {
  const m = /<div[^>]*class="[^"]*news-content-body[^"]*"[^>]*>/i.exec(html);
  if (!m) return null;
  const from = m.index + m[0].length;
  const re = /<\/?div\b[^>]*>/gi;
  re.lastIndex = from;
  let depth = 1;
  let mm: RegExpExecArray | null;
  while ((mm = re.exec(html))) {
    if (mm[0].startsWith("</")) { if (--depth === 0) return html.slice(from, mm.index); }
    else depth++;
  }
  return html.slice(from); // unbalanced fallback
}

function parseArticle(inner: string): ArticleBlock[] {
  const normalized = inner
    .replace(/\r/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<p\b[^>]*>/gi, "");

  const blocks: ArticleBlock[] = [];
  const pushText = (raw: string) => {
    const text = decodeEntities(stripTags(raw)).replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    for (const para of text.split(/\n{2,}/)) {
      const p = para.trim();
      if (p) blocks.push({ type: "text", value: p });
    }
  };

  // Single pass over <img> and <iframe> tokens keeps blocks in article order.
  const tokRe = /<img[^>]*?\bsrc="([^"]+)"[^>]*>|<iframe[^>]*?\bsrc="([^"]+)"[^>]*>[\s\S]*?<\/iframe>/gi;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokRe.exec(normalized))) {
    pushText(normalized.slice(last, m.index));
    if (m[1]) {
      // MAL bodies occasionally carry cleartext http:// (or protocol-relative
      // //) image URLs — Android blocks cleartext, so those images silently
      // never render. Upgrade everything to https (the CDN serves it fine).
      let src = m[1];
      if (src.startsWith("//")) src = `https:${src}`;
      else if (src.startsWith("http://")) src = `https://${src.slice(7)}`;
      if (/^https:\/\//.test(src) && !/sprite|icon|blank\.gif/i.test(src)) {
        blocks.push({ type: "image", value: src });
      }
    } else if (m[2]) {
      // Trailers embed as youtube-nocookie iframes — normalize to a clean embed.
      const vid = m[2].match(/(?:youtube(?:-nocookie)?\.com\/embed\/|youtu\.be\/)([\w-]{6,})/i);
      if (vid) blocks.push({ type: "video", value: `https://www.youtube-nocookie.com/embed/${vid[1]}?rel=0` });
    }
    last = tokRe.lastIndex;
  }
  pushText(normalized.slice(last));
  return blocks.slice(0, MAX_BLOCKS);
}

/**
 * Full article for the detail screen — ordered Arabic text + image + trailer
 * blocks, or null if the page couldn't be fetched at all. Cached per id for
 * the session.
 */
export async function fetchNewsArticle(id: number): Promise<ArticleBlock[] | null> {
  const cached = articleCache.get(id);
  if (cached) return cached;

  // Safety net for deep links / stale screens: never render a blocked post.
  if ((await loadVerdicts())[id] === 1) return null;
  await refreshHiddenNews();
  if (isHiddenNews(id)) return null;
  const item = registry.get(id);
  const url = item?.url || `${MAL}/news/${id}`;
  const html = await fetchHtml(url, `${MAL}/`).catch(() => null);
  if (!html) return null;

  const inner = extractArticleDiv(html);
  // Body guard: the English article text (and page title) must pass the
  // keyword net too — a clean headline can still front an adult story.
  const pageTitle = html.match(/<meta property="og:title" content="([^"]+)"/i)?.[1] || "";
  const englishBody = decodeEntities(stripTags(inner || "")) + " " + decodeEntities(pageTitle);
  if (!isSafeArticleText(englishBody)) {
    await blockPost(id);
    return null;
  }
  let blocks = inner ? parseArticle(inner) : [];
  if (!blocks.length) {
    // Markup drift fallback: og:description always ships with the page, so the
    // screen still shows the story's gist in-app instead of just a link.
    const og = html.match(/<meta property="og:description" content="([^"]+)"/i);
    if (!og) return null;
    blocks = [{ type: "text", value: decodeEntities(og[1]) }];
  }

  // Translate text blocks to Arabic (images/videos pass through untouched).
  await mapLimit(blocks.filter((b) => b.type === "text"), 4, async (b) => {
    b.value = await translateToArabic(b.value);
  });

  articleCache.set(id, blocks);
  return blocks;
}

/** Drop the session caches so a pull-to-refresh re-fetches everything. */
export function resetNews(): void {
  feed = [];
  held = [];
  englishTitles.clear();
  malPage = 0;
  exhausted = false;
  registry.clear();
  articleCache.clear();
}

// ── self-check (security path) ────────────────────────────────────
// The NSFW guard is the brand-safety contract; assert it can't silently break.
if (__DEV__) {
  console.assert(isSafeNews("New season announced") === true, "news: safe item rejected");
  console.assert(isSafeNews("Uncensored Hentai OVA listed") === false, "news: hentai not filtered");
  console.assert(isSafeNews("Spring Ecchi roundup") === false, "news: ecchi keyword not filtered");
  console.assert(isSafeNews("Top 10 of 2026") === true, "news: clean item wrongly rejected");
  console.assert(quotedTitles("Manga 'Hagure Idol: Jigoku-hen' Gets TV Anime").join() === "Hagure Idol: Jigoku-hen", "news: quoted title parse broke");
  console.assert(quotedTitles("Voice Actress Announces Marriage").length === 0, "news: phantom quoted title");
  // Date parser: a yearless date must land in the recent past, not the future.
  const iso = parseMalDate("Jul 15, 2:48 AM");
  console.assert(!!iso && new Date(iso).getTime() <= Date.now(), "news: yearless date in future");
}
