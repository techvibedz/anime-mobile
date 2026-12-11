// Pure (no RN imports) brand-safety rules for the News feed — kept separate
// from lib/news.ts so they are unit-tested (lib/newsSafety.test.ts).
//
// Three layers, all strict:
//  1. Keyword guard on the English headline + MAL tag chips (isSafeNews).
//  2. Subject check: each quoted work title is looked up on AniList and judged
//     with isUnsafeMedia (adult flag, Hentai/Ecchi, heavy nudity, adult tags,
//     Boys' Love / strong Yuri romance).
//  3. Body guard on the article text when it's opened (isSafeArticleText).

/* ── 1. Keyword guard ───────────────────────────────── */

// Matched case-insensitively on the ENGLISH headline (before translation).
const NSFW_RE = new RegExp(
  [
    "\\bhentai\\b", "\\becchi\\b", "\\bnsfw\\b", "18\\s*\\+", "\\br-?18\\+?\\b", "\\br-?15\\b",
    "\\beroge\\b", "\\bporn", "\\bdoujin(?:shi)?\\b", "\\badults?[- ]only\\b",
    "\\badult (?:game|visual novel|anime|manga|video|film|content|actress|actor)s?\\b",
    "\\bav (?:actress|actor|idol|debut)\\b", "\\bjav\\b",
    "\\buncensored\\b", "\\buncut version\\b", "\\bsexy\\b", "\\bsexual(?:ly)?\\b", "\\bsex\\b",
    "\\blewd\\b", "\\berotic", "\\bero\\b", "\\bnude\\b", "\\bnudity\\b", "\\bnaked\\b",
    "\\bfan ?service\\b", "\\bgravure\\b", "\\bphotobook\\b", "\\bphoto book\\b",
    "\\bbikini", "\\bswimsuit", "\\blingerie\\b", "\\bunderwear\\b", "\\bpant(?:y|ies)\\b",
    "\\boppai\\b", "\\bboobs?\\b", "\\bbreasts?\\b", "\\bbust(?:y)?\\b", "\\bplayboy\\b",
    "\\bstrip(?:per|tease)\\b", "\\bfetish", "\\bbdsm\\b", "\\bkinky\\b", "\\bharem\\b",
    "\\bboys'? ?love\\b", "\\byaoi\\b", "\\byuri\\b", "\\bshoujo[- ]ai\\b", "\\bshounen[- ]ai\\b",
    "\\bbl (?:manga|anime|drama|series|title|work)s?\\b", "\\bgay\\b", "\\blesbian\\b", "\\blgbt",
    "\\bdoutei\\b", "\\bvirgin", "\\bincest\\b", "\\bcheating wife\\b", "\\baffair\\b",
    "\\bonlyfans\\b", "\\bcosplay(?:er)?s?\\b",
  ].join("|"),
  "i",
);

/** True when a headline (or tag string) carries no unsafe keyword. */
export function isSafeNews(text: string): boolean {
  return !NSFW_RE.test(text || "");
}

// Article bodies are long prose (synopses mention "affair", "swimsuit episode"…),
// so they get a narrower net of unambiguous terms only.
const BODY_RE = new RegExp(
  [
    "\\bhentai\\b", "\\becchi\\b", "\\bnsfw\\b", "\\b18\\s*\\+", "\\br-?18\\+?\\b", "\\beroge\\b",
    "\\bporn", "\\buncensored\\b", "\\berotic", "\\bnudity\\b", "\\bnude\\b", "\\bgravure\\b",
    "\\badults?[- ]only\\b", "\\badult (?:game|visual novel|anime|manga|video|content)s?\\b",
    "\\bsexual(?:ly)?\\b", "\\bfan ?service\\b", "\\bboys'? ?love\\b", "\\byaoi\\b",
    "\\bshounen[- ]ai\\b", "\\bshoujo[- ]ai\\b", "\\bav (?:actress|actor|idol)\\b",
  ].join("|"),
  "i",
);

/** Article body guard — unambiguous adult terms over the whole English text. */
export function isSafeArticleText(text: string): boolean {
  return !BODY_RE.test(text || "");
}

/* ── 2. Subject (AniList) judgement ─────────────────────── */

export interface AlTag { name: string; rank: number | null; isAdult?: boolean | null }
export interface AlMedia {
  isAdult: boolean;
  genres: string[] | null;
  popularity: number | null;
  synonyms: string[] | null;
  title: { romaji: string | null; english: string | null; native?: string | null } | null;
  tags?: AlTag[] | null;
}

const BLOCKED_GENRES = new Set(["hentai", "ecchi"]);
/** Tag → minimum rank (0-100) at which the work is blocked. */
const BLOCKED_TAGS: Record<string, number> = {
  "nudity": 50,
  "boys' love": 50,
  "yuri": 75,
  "large breasts": 40,
  "ero guro": 30,
  "exhibitionism": 30,
  "sexual abuse": 30,
  "psychosexual": 50,
  "incest": 30,
  "prostitution": 50,
  "sex toys": 1,
  "virginity": 50,
};

export function isUnsafeMedia(m: AlMedia | null | undefined): boolean {
  if (!m) return false;
  if (m.isAdult) return true;
  if ((m.genres || []).some((g) => BLOCKED_GENRES.has(g.toLowerCase()))) return true;
  for (const t of m.tags || []) {
    const rank = t.rank ?? 0;
    // AniList's own adult-only tags (Sex, Masochism, …) at any real weight.
    if (t.isAdult && rank >= 30) return true;
    const min = BLOCKED_TAGS[t.name.toLowerCase()];
    if (min !== undefined && rank >= min) return true;
  }
  return false;
}

/* ── Title matching ─────────────────────────────────── */

/** The work titles a headline quotes ('…'). */
export function quotedTitles(headline: string): string[] {
  const out: string[] = [];
  const re = /['‘’]([^'‘’]{2,80})['‘’]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(headline)) && out.length < 3) out.push(m[1].trim());
  return out;
}

export const normTitle = (s: string | null | undefined) =>
  (s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "");

/** Drop season / part / movie decorations so "X 2nd Season" matches "X". */
export function stripSeason(s: string): string {
  return s
    .replace(/\s*(?:\(TV\)|\bTV\b)\s*/gi, " ")
    .replace(/\s*[:\-–]?\s*(?:movie|gekijouban|the movie)\b.*$/i, "")
    .replace(/\s*\b(?:season\s*\d+|\d+(?:st|nd|rd|th)\s+season|part\s*\d+|cour\s*\d+|s\d+)\b.*$/i, "")
    .replace(/\s+(?:II|III|IV|V|VI|2|3|4|5)$/i, "")
    .trim();
}

/** Shorter fallback search string for long titles AniList search misses. */
export function shortQuery(q: string): string {
  const words = stripSeason(q).replace(/["“”<>\[\]]/g, " ").split(/\s+/).filter(Boolean);
  return words.slice(0, 4).join(" ");
}

function titlesOf(m: AlMedia): string[] {
  return [m.title?.romaji, m.title?.english, m.title?.native, ...(m.synonyms || [])]
    .filter((s): s is string => !!s);
}

/**
 * Pick the AniList entry a quoted title refers to: exact match first, then a
 * season-stripped match, then a containment match for long titles (AniList
 * often lists the full light-novel title where MAL headlines use a short one).
 * Most popular wins within a tier. Short titles (<8 chars) must match exactly
 * so 'Magi' can't hit an adult 'Magi Magic'.
 */
export function pickMedia(query: string, media: AlMedia[]): AlMedia | null {
  const want = normTitle(query);
  const wantBase = normTitle(stripSeason(query));
  if (!want) return null;
  const byPop = (a: AlMedia, b: AlMedia) => (b.popularity || 0) - (a.popularity || 0);
  const tiers: ((t: string) => boolean)[] = [
    (t) => normTitle(t) === want,
    (t) => wantBase.length >= 3 && normTitle(stripSeason(t)) === wantBase,
    (t) => {
      if (wantBase.length < 8) return false;
      const n = normTitle(stripSeason(t));
      return n.length >= 8 && (n.includes(wantBase) || wantBase.includes(n));
    },
  ];
  for (const ok of tiers) {
    const hit = media.filter((m) => titlesOf(m).some(ok)).sort(byPop)[0];
    if (hit) return hit;
  }
  return null;
}

/**
 * Judge every quoted title of a headline. Unsafe if ANY candidate list holds an
 * unsafe match. `lists` is the AniList result arrays for the full query and its
 * shortened fallback.
 */
export function judgeTitle(query: string, lists: AlMedia[][]): boolean {
  const all = lists.flat();
  const best = pickMedia(query, all);
  return isUnsafeMedia(best);
}
