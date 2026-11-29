/** Pure anime4up host rules (no AsyncStorage) so Node tests and the pure
 * favorites/history helpers can share them.
 *
 * w1.anime4up.rest 307s to a ROTATING mirror (e.g. 4o.nt2ja8i.shop) and every
 * link on the live pages points at that mirror — no "anime4up" anywhere in the
 * URL. Never test URLs with /anime4up/i: mirror links fail it. */
export const UP4_CANONICAL_ORIGIN = "https://w1.anime4up.rest";

// The mirror's page host: 1-3 char label + 5-9 char random SLD + .shop. Its
// video CDNs are also *.shop but named cdnN.* — those are not pages.
const UP4_MIRROR_HOST = /^(?!cdn)[a-z0-9]{1,3}\.[a-z0-9]{5,9}\.shop$/i;

export function isAnime4upMirrorHost(host: string): boolean {
  return UP4_MIRROR_HOST.test((host || "").toLowerCase());
}

/** Any anime4up host: canonical, legacy, or the rotating mirror. */
export function isAnime4upHost(host: string): boolean {
  const h = (host || "").toLowerCase();
  return /(^|\.)anime4up\./.test(h) || isAnime4upMirrorHost(h);
}

/** Rewrite an anime4up mirror URL onto the canonical host (path, query and
 * hash kept). Every other URL is returned unchanged. The canonical host
 * redirects to whichever mirror is live, so canonical URLs never go stale. */
export function canonicalSourceUrl(rawUrl: string): string {
  if (!rawUrl) return rawUrl;
  try {
    const url = new URL(rawUrl);
    if (!isAnime4upMirrorHost(url.hostname)) return rawUrl;
    const canonical = new URL(UP4_CANONICAL_ORIGIN);
    url.protocol = canonical.protocol;
    url.host = canonical.host;
    return url.toString();
  } catch {
    return rawUrl;
  }
}
