// Web Archive (Wayback Machine) fallback for anime3rb.
//
// anime3rb.com periodically answers mobile-IP visitors with a Cloudflare
// firewall block page ("Sorry, you have been blocked", err 1020). The raw-fetch
// path marks the host hard-blocked on the direct layer, the WebView layer is
// then tried (its system-Chrome TLS fingerprint passes on more IPs than
// OkHttp's), and only when both fail does this fallback kick in: a snapshot of
// the page from the Wayback Machine, which runs on different infrastructure
// and is reachable from every mobile IP the app has ever seen.
//
// The `id_` modifier returns the RAW captured HTML (no toolbar injection), so
// the existing parsers — parseA3rbSynopsis / parseA3rbGenres /
// parseA3rbEpisodesFromTitle / collectItemLists / the titles_sitemap XML —
// accept the body unchanged.
//
// What this is NOT for:
//  - Live video playback. vid3rb /player URLs carry `token=…&expires=…`; the
//    token is a short-lived (~40 min) HMAC bound to the capture moment, so any
//    snapshot from an earlier week is unplayable. Archive-sourced episode
//    pages still carry title / screenshot / server names, but the caller must
//    drop the stale vid3rb server (see isVid3rbPlayerUrlExpired) so the watch
//    screen falls through to witanime / anime4up for play.
//  - Rate-dependent hot paths. Wayback is slow (~2–6s cold) and politely
//    rate-limited, so we cache aggressively and only call it when the live
//    paths have already failed.

// AsyncStorage is required lazily (same pattern as cfGate.ts) so this module
// loads in the Node test harness too — tsx can import it without pulling in
// the RN native module. A missing / errored storage layer just means the
// in-memory cache is the only cache, which is fine for tests.
type AsyncStorageLike = {
  getItem(k: string): Promise<string | null>;
  setItem(k: string, v: string): Promise<void>;
  removeItem(k: string): Promise<void>;
};
function asyncStorage(): AsyncStorageLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("@react-native-async-storage/async-storage");
    return (mod?.default ?? mod) as AsyncStorageLike;
  } catch {
    return null;
  }
}
async function storageGet(key: string): Promise<string | null> {
  const s = asyncStorage();
  if (!s) return null;
  try { return await s.getItem(key); } catch { return null; }
}
function storageSet(key: string, value: string): void {
  const s = asyncStorage();
  if (!s) return;
  void s.setItem(key, value).catch(() => {});
}

const AVAILABILITY_API = "https://archive.org/wayback/available";

// How long to trust an availability lookup (the "closest snapshot" does drift
// forward as new captures arrive, but anime3rb pages rarely change, so a
// week-stale pointer is fine).
const AVAILABILITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// How long to trust archive HTML on disk. Longer than live caches because
// archived content, by definition, does not change.
const ARCHIVE_HTML_TTL_MS = 24 * 60 * 60 * 1000;

const AVAILABILITY_KEY = "@a3rb_archive_avail_v1";
const HTML_KEY_PREFIX = "@a3rb_archive_html_v1:";

type AvailabilityEntry = { snapshot: string; ts: number };
const availabilityMem = new Map<string, AvailabilityEntry>();
const htmlMem = new Map<string, { html: string; ts: number }>();
let availabilityLoaded = false;

async function loadAvailabilityCache(): Promise<void> {
  if (availabilityLoaded) return;
  availabilityLoaded = true;
  try {
    const raw = await storageGet(AVAILABILITY_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, AvailabilityEntry>;
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v.snapshot === "string" && typeof v.ts === "number" && now - v.ts < AVAILABILITY_TTL_MS) {
        availabilityMem.set(k, v);
      }
    }
  } catch { /* corrupt / missing cache is fine */ }
}

function persistAvailabilityCache(): void {
  const now = Date.now();
  const out: Record<string, AvailabilityEntry> = {};
  for (const [k, v] of availabilityMem) if (now - v.ts < AVAILABILITY_TTL_MS) out[k] = v;
  storageSet(AVAILABILITY_KEY, JSON.stringify(out));
}

function htmlKey(url: string): string {
  return HTML_KEY_PREFIX + url;
}

// Resolve the closest archived capture for a URL.
// archive.org/wayback/available?url=<url> returns
// { archived_snapshots: { closest: { url, timestamp, available, status } } }
// or an empty object when nothing is archived. We only accept captures that
// came back as HTTP 2xx on the original crawl ("status": "200"), to avoid
// handing back a snapshot of an older Cloudflare block page.
export async function resolveArchiveSnapshot(targetUrl: string): Promise<string | null> {
  await loadAvailabilityCache();
  const now = Date.now();
  const hit = availabilityMem.get(targetUrl);
  if (hit && now - hit.ts < AVAILABILITY_TTL_MS) return hit.snapshot;

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`${AVAILABILITY_API}?url=${encodeURIComponent(targetUrl)}`, {
      signal: ctrl.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      archived_snapshots?: { closest?: { url?: string; status?: string; available?: boolean } };
    };
    const closest = json?.archived_snapshots?.closest;
    const rawUrl = closest?.url;
    if (!closest?.available || !rawUrl || closest.status !== "200") return null;
    // Rewrite /web/<ts>/<url> → /web/<ts>id_/<url>. The `id_` modifier returns
    // the raw captured HTML; without it the response carries archive.org's
    // injected toolbar, which breaks several of our regex parsers.
    const snapshot = rawUrl.replace(/^(https?:\/\/web\.archive\.org\/web\/\d+)\//, "$1id_/");
    availabilityMem.set(targetUrl, { snapshot, ts: now });
    persistAvailabilityCache();
    return snapshot;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// Fetch the archived HTML for an anime3rb URL. Returns null on no-such-snapshot,
// network failure, or when the captured body no longer passes `looksValid`
// (e.g. a snapshot taken on a day the site itself was serving a CF page).
export async function fetchArchiveHtml(
  targetUrl: string,
  looksValid: (html: string) => boolean,
): Promise<string | null> {
  const now = Date.now();
  const mem = htmlMem.get(targetUrl);
  if (mem && now - mem.ts < ARCHIVE_HTML_TTL_MS) {
    return looksValid(mem.html) ? mem.html : null;
  }
  const disk = await storageGet(htmlKey(targetUrl));
  if (disk) {
    try {
      const parsed = JSON.parse(disk) as { html: string; ts: number };
      if (parsed && typeof parsed.html === "string" && typeof parsed.ts === "number" && now - parsed.ts < ARCHIVE_HTML_TTL_MS) {
        htmlMem.set(targetUrl, parsed);
        if (looksValid(parsed.html)) return parsed.html;
      }
    } catch { /* corrupt entry — fall through and refetch */ }
  }

  const snapshot = await resolveArchiveSnapshot(targetUrl);
  if (!snapshot) return null;

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(snapshot, {
      signal: ctrl.signal,
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    if (!res.ok) return null;
    const html = await res.text();
    if (!html || !looksValid(html)) return null;
    const entry = { html, ts: now };
    htmlMem.set(targetUrl, entry);
    storageSet(htmlKey(targetUrl), JSON.stringify(entry));
    return html;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// A Wayback-sourced episode page carries a vid3rb player URL whose `token=…`
// was signed by vid3rb at archive-crawl time. The token expires in ~40 minutes,
// so any snapshot older than that is useless for playback. Callers resolving
// anime3rb episode servers use this to skip returning a dead player entry: the
// watch screen then falls through to witanime / anime4up cross-source servers
// which the app already discovers in parallel.
export function isVid3rbPlayerUrlExpired(playerUrl: string, now = Date.now()): boolean {
  try {
    const u = new URL(playerUrl);
    const expires = u.searchParams.get("expires");
    if (!expires) return false;
    const seconds = Number(expires);
    if (!Number.isFinite(seconds) || seconds <= 0) return false;
    // vid3rb's `expires` is a UNIX timestamp in seconds.
    return seconds * 1000 <= now;
  } catch {
    return false;
  }
}

// Debug-surface snapshot: how many archive entries are cached in memory, and a
// best-effort "last ok" timestamp. The on-disk cache is intentionally not
// enumerated here (an AsyncStorage keys scan is slow on cold start).
export function archiveSnapshot(now = Date.now()): { availabilityEntries: number; htmlEntries: number; freshestMinAgo: number | null } {
  let freshest = 0;
  for (const v of htmlMem.values()) if (v.ts > freshest) freshest = v.ts;
  return {
    availabilityEntries: availabilityMem.size,
    htmlEntries: htmlMem.size,
    freshestMinAgo: freshest ? Math.round((now - freshest) / 60_000) : null,
  };
}

/** Test hook — reset all in-memory state. */
export function _resetArchive(): void {
  availabilityMem.clear();
  htmlMem.clear();
  availabilityLoaded = false;
}
