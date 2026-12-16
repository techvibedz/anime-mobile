export function shouldRunEpisodeNotifier(inserted: unknown[] | null): boolean {
  return (inserted?.length ?? 0) > 0;
}

// Slugs that differ completely between sources for the same show.
const FP_ALIASES: Record<string, string> = {
  detectiveconan: "meitanteiconan",
};

/**
 * Source-independent identity for an anime, used to dedup episode notifications.
 *
 * The SAME episode is reported under many keys: witanime (`witanime.site/anime/x`),
 * anime4up's main domain AND its rotating random mirrors (`animee4up.com`,
 * `q9k3a2g.shop`, …), anime3rb (`/titles/x`), plus legacy stored keys
 * (`anime/x`, `animee4up/anime/x`). Sources also spell the slug differently
 * (`hotel-inhumans-season-2` vs `hotel-inhumans-2nd-season`, `-2nd-cour` vs
 * `-part-2`, `zekkai-no-ku` vs `zekkai-no-kuu`, `magical-explorer` vs
 * `magicalexplorer`). Every variant collapses to ONE fingerprint here.
 *
 * Only plain regex replaces, so it is mirrored EXACTLY by:
 *   - episodeFp() in supabase/functions/episode-notifier/index.ts
 *   - public.episode_fp(text) in supabase/notifications.sql
 * Change all three together (lib/notificationQueue.test.ts checks the first two).
 */
export function episodeFp(key: string): string {
  let s = (key || "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^[a-z]+:\/\/[^/]+/, ""); // drop scheme + host
  s = s.replace(/[?#].*$/, ""); // drop query / hash
  s = s.replace(/\/+$/, ""); // trailing slashes
  s = s.replace(/^.*\//, ""); // keep the last path segment (the slug)
  s = s.replace(/%[0-9a-f]{2}/g, ""); // URL-encoded Arabic / symbols
  s = "-" + s.replace(/[^a-z0-9]+/g, "-") + "-";
  s = s.replace(/-([0-9]+)(?:st|nd|rd|th)(?=-)/g, "-$1"); // 2nd → 2
  s = s.replace(/-season([0-9]+)(?=-)/g, "-$1"); // season2 → 2
  s = s.replace(/-(?:season|part|cour|the|animation|tv)(?=-)/g, "");
  s = s.replace(/-/g, "");
  s = s.replace(/ou/g, "o");
  s = s.replace(/([aeiou])\1+/g, "$1"); // kuu → ku
  s = FP_ALIASES[s] ?? s;
  return s ? "fp:" + s : "";
}
