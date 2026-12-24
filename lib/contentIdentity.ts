import { slugToTitle, titleAliasParts } from "./relations";

export type ContentKind = "anime" | "manga" | "news";
export interface ContentTarget {
  title: string;
  kind?: ContentKind;
  image?: string | null;
  href?: string | null;
  id?: string | number;
  anilistId?: number | null;
  titleEnglish?: string | null;
  lookupTitles?: string[];
}

// Personal hiding has its own identity rules. Never change library/history keys.
const ordinals = ["الاول", "الثاني", "الثالث", "الرابع", "الخامس", "السادس", "السابع", "الثامن", "التاسع", "العاشر"];
export function workName(raw: string) {
  const name = raw.normalize("NFKD").toLowerCase()
    .replace(/[\p{M}ـ]/gu, "").replace(/ى/g, "ي").replace(/ة/g, "ه")
    .replace(/[٠-٩۰-۹]/g, d => String(d.charCodeAt(0) & 15))
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/(?:^| )(?:انمي|انيمي|مترجمه?|مدبلجه?|مشاهده|تحميل|اون لاين|اونلاين|بجوده عاليه|جميع الحلقات|anime4up|anime3rb|witanime|مانجا|مانغا|مانهوا|دبلجه عربيه)(?= |$)/g, " ")
    .replace(/ +/g, " ").trim()
    .replace(/ (?:الحلقه|حلقه|الفصل|episode|ep|chapter|ch) *\d+.*$/, "")
    .replace(/ (?:الموسم|موسم) (\S+)/g, (all, word) => {
      const n = ordinals.indexOf(word) + 1;
      return n ? " season " + n : /^\d+$/.test(word) ? " season " + word : all;
    })
    .replace(/ (\d+)(?:st|nd|rd|th) season\b/g, " season $1")
    .replace(/ (?:season|s) *0*(\d+)(?= |$)/g, (_, n) => Number(n) === 1 ? "" : " season" + n)
    .replace(/\s/g, "");
  return name || raw.toLowerCase().trim();
}

export function contentTokens(t: ContentTarget): string[] {
  if (t.kind === "news") return ["post:" + (t.id ?? t.href ?? t.title)];
  const names = new Set<string>();
  const add = (s?: string | null) => { if (s?.trim()) names.add("t:" + workName(s).slice(0, 180)); };
  add(t.title);
  // Don't turn a broadcaster, edition, year or season into a shared alias.
  const cleaned = t.title.replace(/[(\[]\s*(?:سبيستون|نسخة سبيستون|spacetoon|مدبلج|مترجم|دبلجة عربية|hd|dub|sub)\s*[)\]]/gi, " ").trim();
  if (cleaned && cleaned !== t.title) add(cleaned);
  const parts = /[(\[]\s*(?:season |الموسم |s?\d+|movie|ova|film|special)/i.test(cleaned) ? [] : titleAliasParts(cleaned);
  for (const part of parts) {
    // Ignore metadata groups like "(TV)", "(2024)" and "(مدبلج)".
    if (part === cleaned || /^(?:tv|ova|ona|film|movie|special|dub|sub|hd|مدبلج|مترجم|كامل|فيلم|انمي|الموسم .+|season .+|s\d+|\d+)$/i.test(part)) continue;
    if (/[\p{L}]/u.test(part) && workName(part).length >= 3) add(part);
  }
  add(t.titleEnglish);
  t.lookupTitles?.slice(0, 6).forEach(add);
  if (t.anilistId) names.add("al:" + t.anilistId);
  // Use descriptive source slugs as aliases, never opaque episode IDs.
  const mangaId = t.kind === "manga" && typeof t.id === "string" ? t.id : "";
  const slug = mangaId ? slugToTitle(mangaId) : t.href?.match(/\/(?:anime|manga|series|titles(?:\/\d+)?)\/([^/?#]+)\/?(?:[?#].*)?$/i)?.[1];
  if (slug) {
    try {
      const decoded = decodeURIComponent(slug);
      if (/^[a-z][a-z0-9_ -]{3,}$/i.test(decoded) && !/^[a-f\d]{10,}$/i.test(decoded)) add(decoded);
    } catch { /* malformed source URL */ }
  }
  const art = t.image?.match(/(?:s4\.anilist\.co|s\.anilist\.co)\/file\/anilistcdn\/media\/(anime|manga)\/cover\/\w+\/[a-z]*(\d+)[-.]/i);
  if (art && art[1] === (t.kind ?? "anime")) names.add("al:" + art[2]);
  return [...names];
}

// Versioned tokens travel in the existing user-scoped text primary key.
export function hiddenKey(t: ContentTarget) {
  // Keep the indexed text key small even when a catalog supplies many aliases.
  let key = "v2|" + (t.kind ?? "anime");
  for (const token of contentTokens(t)) {
    const encoded = encodeURIComponent(token);
    if (key.length + encoded.length < 2200) key += "|" + encoded;
  }
  return key;
}
export function hiddenKind(key: string): ContentKind {
  return key.startsWith("v2|news|") ? "news" : key.startsWith("v2|manga|") ? "manga" : "anime";
}
export function indexHidden(rows: Iterable<{ key: string; title: string; image: string | null }>) {
  const index = new Map<string, string>();
  for (const row of rows) {
    const kind = hiddenKind(row.key);
    if (row.key.startsWith("v2|")) {
      for (const token of row.key.split("|").slice(2)) {
        try { index.set(kind + "|" + decodeURIComponent(token), row.key); } catch {}
      }
    } else {
      for (const token of contentTokens(row)) index.set("anime|" + token, row.key);
    }
  }
  return index;
}
