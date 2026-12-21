// Direct (no-WebView) static-HTML scraping over React Native's native fetch.
//
// RN's fetch has no CORS, so a plain GET reads the source sites' static HTML
// straight from JS — no WebView slot, no render, no ad gates. anime4up serves
// its search results / episode lists / server lists in the initial HTML, and
// anime3rb is Laravel-rendered (the whole payload is in the first response),
// so everything here resolves in one or two cheap GETs where the WebView path
// takes many seconds and frequently comes back empty.
//
// Ported from the desktop app (pantoufa-desktop src/lib/scraper.ts +
// electron/main.ts) with window.pantoufa.fetchHtml replaced by fetchHtml().

import type { RawDetail, RawServer } from "./index";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { enqueue } from "./bus";
import { COLLECT_VID3RB_SOURCES_AFTER, EXTRACT_RENDERED_HTML, HOOK_VID3RB_SOURCES_BEFORE } from "./scripts";
import { fuzzyScore, fuzzyScoreNormalized, normFuzzy, sourceSearchQueries } from "../fuzzy";
import { A3RB_CATALOG_SEED } from "./a3rbCatalogSeed";
import { fetchArchiveHtml, isVid3rbPlayerUrlExpired } from "./a3rbArchive";
import { bypassAwaitForBlockedFetch, bypassEnsureIfRecentlyBlocked, isBypassHost } from "../net/bypass";
import { remoteLog } from "../remoteLog";
import { hostLabel, recordTiming, type TimingOutcome } from "./timing";
import { clearCfHardBlock, isCfBlocked, isCfHardBlocked, markCfBlocked, markCfHardBlocked } from "./cfGate";
import { hedge } from "./hedge";
import { classifyProvider, classifyProviderWithName, probeMediaUrl, videoPlaybackHeaders, VIDEO_USER_AGENT as BROWSER_UA } from "../videoProviders";
import {
  canonicalSourceUrl,
  candidateForAttempt,
  clearSourcePreference,
  getSourceCandidates,
  identifySource,
  isRetryableSourceStatus,
  isValidSourceHtml,
  looksLikeCfChallenge,
  looksLikeCfHardBlock,
  markSourceHealthy,
  rewriteToCandidate,
  SOURCE_DOMAINS,
} from "./sourceDomains";

export { classifyProvider } from "../videoProviders";
export { looksLikeCfChallenge } from "./sourceDomains";

const UP4_BASE = "https://w1.anime4up.rest";
const A3RB_BASE = "https://anime3rb.com";

// Keep domain selection centralized so legacy saved links are rewritten when
// WitAnime moves hosts again.
export const WIT_DOMAINS = SOURCE_DOMAINS.witanime.map((host) => `https://${host}`);
let _resolvedWitBase: string | null = null;
let _witBaseInflight: Promise<string> | null = null;
// After a total probe failure, don't re-probe (or re-log) on every call —
// but also don't poison the session with a permanent fallback. Calls inside
// this window get the primary domain back immediately; the next call after
// the window re-probes, so a transient outage self-heals.
let _witFailUntil = 0;
const WIT_FAIL_WINDOW_MS = 60_000;
const WIT_BASE_STORAGE_KEY = "@wit_base_v1";

export function isWitAnimeHtml(html: string): boolean {
  return /anime-card-container|episodes-card-container|lucodeia-slider-slide-item|\/watch\/|\/anime\/|وايت\s*انمي|witanime/i.test(html);
}

export function rewriteWitUrl(raw: string, base: string): string {
  try {
    const url = new URL(raw);
    if (!/(^|\.)witanime\./i.test(url.hostname)) return raw;
    const target = new URL(base);
    url.protocol = target.protocol;
    url.host = target.host;
    return url.toString();
  } catch {
    return raw;
  }
}

async function probeWit(base: string): Promise<string | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(base + "/", { signal: ctrl.signal, headers: { "User-Agent": BROWSER_UA } });
    if (!res.ok) return null;
    return isWitAnimeHtml(await res.text()) ? base : null;
  } catch {
    return null; // DNS fail / timeout / unreachable
  } finally {
    clearTimeout(t);
  }
}

async function resolveWitBase(): Promise<string> {
  let saved: string | null = null;
  try {
    const stored = await AsyncStorage.getItem(WIT_BASE_STORAGE_KEY);
    if (stored && WIT_DOMAINS.includes(stored)) saved = stored;
  } catch {
    // storage unreadable — use the normal preference order
  }

  const candidates = saved
    ? [saved, ...WIT_DOMAINS.filter((domain) => domain !== saved)]
    : WIT_DOMAINS;
  const results = await Promise.all(candidates.map(probeWit));
  const hit = candidates.find((_, i) => results[i]);
  if (hit) {
    _resolvedWitBase = hit;
    void AsyncStorage.setItem(WIT_BASE_STORAGE_KEY, hit).catch(() => {});
    return hit;
  }

  // None answered — return the primary WITHOUT caching it, and hold off
  // re-probing (and re-logging) for the failure window.
  _witFailUntil = Date.now() + WIT_FAIL_WINDOW_MS;
  remoteLog("warn", "scraper", "all witanime TLDs unreachable", { tried: WIT_DOMAINS });
  return WIT_DOMAINS[0];
}

/** Return a semantically-valid WitAnime mirror. Concurrent callers share one
 * probe so cold-start bursts cannot emit duplicate warnings or select different hosts. */
export async function getWitBase(): Promise<string> {
  if (_resolvedWitBase) return _resolvedWitBase;
  // One configured host has nothing to fail over to. Probing it here only
  // downloads the full home page once, then fetchWitHomeDirect downloads it
  // again immediately — the main cold-start regression on the new domain.
  if (WIT_DOMAINS.length === 1) return (_resolvedWitBase = WIT_DOMAINS[0]);
  if (Date.now() < _witFailUntil) return WIT_DOMAINS[0];
  if (_witBaseInflight) return _witBaseInflight;
  _witBaseInflight = resolveWitBase().finally(() => { _witBaseInflight = null; });
  return _witBaseInflight;
}

// Must match the scraper WebView / native player UA (see ScraperHost.tsx and
// the watch screen's videoSource headers) — some CDNs bind tokens to the UA
// that minted them.
// Both sites are intermittently flaky: a single GET routinely hits a timeout,
// a 429 rate-limit (lookups fire several GETs in a burst), a 503, or a
// transient Cloudflare hiccup. Retry each GET a few times with a GROWING
// per-attempt timeout and a small growing backoff. A fixed short timeout loses
// on a consistently slow link: every attempt aborts mid-download at the same
// byte and the retry re-downloads from scratch, so all attempts fail
// identically. The first attempt stays short so a flaky link fails fast and
// retries quickly; later attempts give a slow-but-steady link room to finish.
// A hard 4xx (404/410 — e.g. a slug probe miss) won't change on retry, so bail
// fast.
const FETCH_ATTEMPT_TIMEOUTS = [8000, 16000, 24000];

/** Server-requested retry delay (Retry-After in seconds or as an HTTP-date). */
function retryAfterMs(header: string | null, capMs = 10_000): number {
  if (!header) return 0;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(capMs, seconds * 1000);
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.min(capMs, Math.max(0, date - Date.now())) : 0;
}
export async function fetchHtml(
  url: string,
  referer?: string,
  attemptTimeouts: readonly number[] = FETCH_ATTEMPT_TIMEOUTS,
  extraHeaders?: Record<string, string>,
): Promise<string | null> {
  if (!attemptTimeouts.length) return null;
  const started = Date.now();
  let outcome: TimingOutcome = "error";
  try {
    const html = await fetchHtmlAttempts(url, referer, attemptTimeouts, extraHeaders, (o) => { outcome = o; });
    if (html) outcome = "ok";
    return html;
  } finally {
    recordTiming({ kind: "direct", host: hostLabel(url), ms: Date.now() - started, outcome });
  }
}

async function fetchHtmlAttempts(
  url: string,
  referer: string | undefined,
  attemptTimeouts: readonly number[],
  extraHeaders: Record<string, string> | undefined,
  setOutcome: (o: TimingOutcome) => void,
): Promise<string | null> {
  // Hosts Cloudflare is currently challenging are skipped: the caller's
  // WebView fallback starts now instead of after a doomed GET (see cfGate.ts).
  const candidates = (await getSourceCandidates(url)).filter((c) => !isCfBlocked(c));
  if (!candidates.length) {
    setOutcome("skipped");
    return null;
  }
  const ATTEMPTS = Math.max(attemptTimeouts.length, candidates.length);
  const deadline = Date.now() + Math.max(attemptTimeouts.reduce((sum, ms) => sum + ms, 0), attemptTimeouts[0] * candidates.length);
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const attemptUrl = candidateForAttempt(candidates, attempt);
    const controller = new AbortController();
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    // A fast-path call still tries every configured mirror inside its budget.
    const timeoutMs = Math.min(attemptTimeouts[Math.min(attempt - 1, attemptTimeouts.length - 1)], remaining);
    const t = setTimeout(() => controller.abort(), timeoutMs);
    // 429/503 mean "too fast": honour Retry-After and step back harder than the
    // generic 600ms, otherwise the retry lands in the same rate-limit window and
    // every attempt is wasted.
    let retryDelayMs = 600 * attempt;
    try {
      const res = await fetch(attemptUrl, {
        signal: controller.signal,
        credentials: "include",
        headers: {
          "User-Agent": BROWSER_UA,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ar,en;q=0.9",
          ...(referer ? { Referer: rewriteToCandidate(referer, attemptUrl) } : {}),
          ...(extraHeaders ?? {}),
        },
      });
      if (res.ok) {
        const html = await res.text();
        const source = identifySource(attemptUrl);
        if (html && !looksLikeCfChallenge(html) && (!source || isValidSourceHtml(source, html))) {
          void markSourceHealthy(attemptUrl).catch(() => {});
          return html;
        }
        void clearSourcePreference(attemptUrl).catch(() => {});
        if (looksLikeCfChallenge(html)) {
          markCfBlocked(attemptUrl);
          setOutcome("cf");
        } else setOutcome("empty");
        if (attempt === ATTEMPTS || (looksLikeCfChallenge(html) && candidates.length === 1)) return null;
        throw new Error("unexpected source content");
      }
      if (res.status === 404 || res.status === 410) { setOutcome("notfound"); return null; }
      setOutcome("http");
      // Cloudflare's managed challenge answers 403/503 with the challenge page.
      if (res.status === 403 || res.status === 503) {
        const body = await res.text().catch(() => "");
        if (looksLikeCfChallenge(body)) {
          markCfBlocked(attemptUrl);
          setOutcome("cf");
          if (candidates.length === 1) return null;
        }
      }
      if (res.status === 429 && identifySource(attemptUrl) === "witanime") {
        noteWitRateLimit(429, res.headers.get("retry-after"));
      }
      const retryable = isRetryableSourceStatus(res.status);
      if (!retryable || attempt === ATTEMPTS) return null;
      if (res.status === 429 || res.status === 503) {
        retryDelayMs = Math.max(retryAfterMs(res.headers.get("retry-after")), 1200 * attempt);
      }
    } catch (e) {
      if (!(e instanceof Error && e.message === "unexpected source content")) setOutcome(controller.signal.aborted ? "timeout" : "error");
      void clearSourcePreference(attemptUrl).catch(() => {});
      if (attempt === ATTEMPTS) return null;
    } finally {
      // Includes the body read: headers alone do not complete a request.
      clearTimeout(t);
    }
    await new Promise((r) => setTimeout(r, Math.min(retryDelayMs, Math.max(0, deadline - Date.now()))));
  }
  return null;
}

// ── anime3rb / vid3rb: CF-resilient HTML fetch ───────────────────────────────
// anime3rb is the ONLY source scraped over raw fetch instead of the hidden
// WebView. When Cloudflare challenges the on-device OkHttp client (its TLS/HTTP
// fingerprint differs from a desktop browser, so the residential-IP allowance
// isn't enough), the raw GET comes back as a 403/503 challenge page with NO real
// content — so the episode page yields no video_url and the player page yields
// no video_sources, and "no Anime3rb server shows up". The rest of the app dodges
// this by loading pages in a real-browser WebView, which solves the challenge
// naturally (see ScraperHost's 403/503 handling). These helpers give the
// anime3rb path the same escape hatch: try the fast raw GET first, and on a
// block/challenge fall through to a one-shot WebView render of the same URL.

// Raw GET that surfaces the final HTTP status (so callers can tell a genuine
// 404 "slug doesn't exist" apart from a 403/503 Cloudflare block — only the
// latter is worth escalating to the WebView). Second attempt gets a longer
// budget so a slow-but-steady link can finish instead of aborting mid-download
// (see fetchHtml above).
// anime3rb rate-limits per IP: measured 2026-10-21, ~48 requests per rolling
// minute, then HTTP 429 for EVERY page (playback included) until traffic stops.
// One search used to fetch up to 40 title pages, so a second search — or the
// Play right after — hit the wall (anime3rb was the "incomplete" source in up to
// 75% of searches). All anime3rb requests share this window; search cards may
// only use part of it so a detail open or Play always has headroom.
const A3RB_WINDOW_MS = 60_000;
const A3RB_BUDGET = 44;
const A3RB_BACKGROUND_BUDGET = 28;
const a3rbStamps: number[] = [];
async function takeA3rbSlot(background: boolean): Promise<boolean> {
  for (;;) {
    const now = Date.now();
    while (a3rbStamps.length && now - a3rbStamps[0] >= A3RB_WINDOW_MS) a3rbStamps.shift();
    if (a3rbStamps.length < (background ? A3RB_BACKGROUND_BUDGET : A3RB_BUDGET)) {
      a3rbStamps.push(now);
      return true;
    }
    // Search cards are optional — drop them rather than queue behind the window.
    if (background) return false;
    await new Promise((r) => setTimeout(r, a3rbStamps[0] + A3RB_WINDOW_MS - now + 50));
  }
}

async function rawGetA3rb(url: string, background = false): Promise<{ html: string | null; status: number }> {
  const started = Date.now();
  const r = await rawGetA3rbAttempts(url, background);
  recordTiming({
    kind: "direct",
    host: hostLabel(url),
    ms: Date.now() - started,
    outcome: r.html ? "ok" : r.status === 404 || r.status === 410 ? "notfound" : r.status === CF_SKIPPED_STATUS ? "skipped" : r.status === 403 || r.status === 503 ? "cf" : r.status === 0 ? "timeout" : "http",
  });
  return r;
}

// Synthetic status for "skipped: host is CF-blocked" — not 404/410/429, so
// fetchAnime3rbHtml escalates straight to the WebView.
const CF_SKIPPED_STATUS = 403;
// Synthetic status for "host serves a Cloudflare FIREWALL block" (see
// looksLikeCfHardBlock). Terminal: the WebView can't solve it either.
export const HARD_BLOCKED_STATUS = 451;

/** anime3rb.com currently answers with a Cloudflare firewall block (re-probed
 * every 30 min). Callers skip anime3rb work entirely while this is true. */
export function isAnime3rbBlocked(): boolean {
  return isCfHardBlocked(A3RB_BASE + "/");
}

async function rawGetA3rbAttempts(url: string, background: boolean): Promise<{ html: string | null; status: number }> {
  const ATTEMPT_TIMEOUTS = [8000, 20000];
  const ATTEMPTS = ATTEMPT_TIMEOUTS.length;
  if (isCfHardBlocked(url)) return { html: null, status: HARD_BLOCKED_STATUS };
  const candidates = (await getSourceCandidates(url)).filter((c) => !isCfBlocked(c));
  // Known-challenged host: skip the doomed GET (and save the shared anime3rb
  // rate budget) — the caller renders it in the WebView instead.
  if (!candidates.length) return { html: null, status: CF_SKIPPED_STATUS };
  let lastStatus = 0;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (!(await takeA3rbSlot(background))) return { html: null, status: 429 };
    const attemptUrl = candidateForAttempt(candidates, attempt);
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUTS[attempt - 1]);
    try {
      const res = await fetch(attemptUrl, {
        signal: controller.signal,
        headers: {
          "User-Agent": BROWSER_UA,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ar,en;q=0.9",
          // Client Hints a real Chrome 120 Android sends on a navigation.
          // Cloudflare's "verified browser" check compares these against the
          // declared UA; a missing set is a strong "not-a-browser" signal
          // that flips the bot-score into the firewall.
          "Sec-CH-UA": '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
          "Sec-CH-UA-Mobile": "?1",
          "Sec-CH-UA-Platform": '"Android"',
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "none",
          "Sec-Fetch-User": "?1",
          "Upgrade-Insecure-Requests": "1",
          Referer: rewriteToCandidate(A3RB_BASE + "/", attemptUrl),
        },
      });
      lastStatus = res.status;
      // Rate-limited: a retry 0.5s later lands in the same window — stop.
      if (res.status === 429) return { html: null, status: 429 };
      // Cloudflare challenge / firewall: a retry at this layer won't clear — but
      // DO NOT mark the hard-block gate yet. The raw GET uses OkHttp's TLS/UA
      // fingerprint, which Cloudflare flags on many mobile IPs where the system
      // Chrome WebView (different ja3 + Client Hints) still passes. The caller
      // escalates to fetchHtmlViaWebView on this status, and that path marks
      // hard-block only when the WebView ALSO sees the firewall page.
      if (res.status === 403 || res.status === 503) {
        const body = await res.text().catch(() => "");
        if (looksLikeCfHardBlock(body)) {
          return { html: null, status: HARD_BLOCKED_STATUS };
        }
        if (looksLikeCfChallenge(body)) {
          markCfBlocked(attemptUrl);
          return { html: null, status: res.status };
        }
      }
      if (res.ok) {
        const html = await res.text();
        if (!identifySource(attemptUrl) ? !looksLikeCfChallenge(html) : isValidSourceHtml("anime3rb", html)) {
          clearCfHardBlock(url);
          void markSourceHealthy(attemptUrl).catch(() => {});
          return { html, status: res.status };
        }
        void clearSourcePreference(attemptUrl).catch(() => {});
        if (looksLikeCfChallenge(html)) {
          markCfBlocked(attemptUrl);
          return { html: null, status: 403 };
        }
      }
      // 404/410 won't change on retry — bail immediately so a wrong slug probe
      // stays cheap and does NOT escalate to a WebView load.
      if (res.status === 404 || res.status === 410) return { html: null, status: res.status };
    } catch {
      lastStatus = 0;
      void clearSourcePreference(attemptUrl).catch(() => {});
    } finally {
      clearTimeout(t);
    }
    if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  return { html: null, status: lastStatus };
}

// One-shot WebView render: loads the URL in the hidden real-browser pool and
// returns its fully-rendered HTML once `marker` appears (CF solved). Returns
// null on timeout/error so callers degrade gracefully.
async function fetchHtmlViaWebView(url: string, marker: string, priority = false, timeoutMs = 25000, signal?: AbortSignal): Promise<string | null> {
  // Firewall-blocked host: the WebView would only sit on the block page.
  if (isCfHardBlocked(url)) return null;
  try {
    const r = (await enqueue({
      url,
      // Use the browser job's available budget on slow verification pages.
      injectAfter: EXTRACT_RENDERED_HTML(marker, false, timeoutMs - 1000),
      timeoutMs,
      priority,
    }, signal)) as { html?: string } | null;
    const html = r?.html || null;
    if (html && looksLikeCfHardBlock(html)) {
      markCfHardBlocked(url);
      return null;
    }
    return html && !looksLikeCfChallenge(html) && (!marker || html.includes(marker)) ? html : null;
  } catch (e) {
    // The injected _waitFor bails early on a firewall page (see scripts.ts).
    if (/cf-hard-block/.test(String((e as Error)?.message ?? e))) markCfHardBlocked(url);
    return null;
  }
}

// Cross-source discovery must survive the same Cloudflare blocks as playback.
export async function fetchSourceHtml(url: string, referer: string, marker: string): Promise<string | null> {
  return hedge<string>(
    async () => {
      const html = await fetchHtml(url, referer, [8000]);
      return html && (!marker || html.includes(marker)) ? html : null;
    },
    (signal) => fetchHtmlViaWebView(url, marker, true, 25000, signal),
    { delayMs: DIRECT_HEDGE_MS },
  );
}

// Same value as scraper/index.ts DIRECT_HEDGE_MS (not imported: index imports
// this module, and the cycle would leave it undefined at load time).
const DIRECT_HEDGE_MS = 5000;

// anime3rb/vid3rb HTML with automatic WebView escalation. `marker` is a
// substring that proves the real content rendered (e.g. "video_url" on an
// episode page, "video_sources" on a vid3rb player page, "og:title" on a title
// page). Fast path: a raw GET whose body carries the marker and isn't a
// challenge. Otherwise — block, challenge, timeout, or marker-missing — render
// it in the WebView. A clean 404 short-circuits to null (genuine miss).
type A3rbLiveResult = {
  /** Verified page (marker present, not a challenge). */
  html: string | null;
  /** Unverified last body, handed back when nothing better exists. */
  fallback: string | null;
  status: number;
};

// One live attempt: raw GET, escalating to the WebView. A hard block from the
// raw GET still escalates — the WebView's system-Chrome TLS/UA fingerprint
// often passes where OkHttp's does not; fetchHtmlViaWebView marks the gate
// itself when the WebView ALSO hits the firewall page (a confirmed ban).
async function fetchAnime3rbLive(
  url: string,
  marker: string,
  good: (h: string | null) => h is string,
  priority: boolean,
  background: boolean,
): Promise<A3rbLiveResult> {
  // 404/410: genuine miss. 429: the WebView shares this IP's limit — rendering
  // there only adds a ~25s stall before failing the same way.
  const terminal = (status: number) => status === 404 || status === 410 || status === 429 || status === HARD_BLOCKED_STATUS;
  if (!priority) {
    // Background reads stay strictly sequential: running the WebView alongside
    // would spend the shared anime3rb rate budget twice.
    const { html, status } = await rawGetA3rb(url, background);
    if (good(html)) return { html, fallback: null, status };
    if (status === 404 || status === 410) return { html: null, fallback: null, status };
    const viaWv = await fetchHtmlViaWebView(url, marker, priority);
    if (good(viaWv)) return { html: viaWv, fallback: null, status };
    return { html: null, fallback: viaWv || html, status };
  }
  // User-facing (Play / detail open): hedge. The WebView joins after
  // DIRECT_HEDGE_MS, or immediately on a challenge. Only a genuine miss or a
  // rate limit stops it — not a raw-layer hard block (see above).
  let raw: { html: string | null; status: number } | null = null;
  const stopsWebView = (status: number) => status === 404 || status === 410 || status === 429;
  const result = await hedge<string>(
    async () => {
      raw = await rawGetA3rb(url, background);
      return good(raw.html) ? raw.html : null;
    },
    (signal) => (raw && stopsWebView(raw.status) ? Promise.resolve(null) : fetchHtmlViaWebView(url, marker, priority, 25000, signal)),
    { delayMs: DIRECT_HEDGE_MS },
  );
  const last = raw as { html: string | null; status: number } | null;
  const status = last?.status ?? 0;
  if (result) return { html: result, fallback: null, status };
  return { html: null, fallback: last && !terminal(status) ? last.html : null, status };
}

// anime3rb/vid3rb HTML. Ladder: live (raw → WebView) → built-in WARP bypass
// when the WebView confirmed a firewall ban → Wayback snapshot. Users who
// aren't banned only ever touch the first rung.
async function fetchAnime3rbHtml(url: string, marker: string, priority = false, background = false): Promise<string | null> {
  const good = (h: string | null): h is string => !!h && !looksLikeCfChallenge(h) && (!marker || h.indexOf(marker) >= 0);
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch {}
  const bypassable = isBypassHost(host);
  // Wayback only for anime3rb's own pages — vid3rb player tokens expire in
  // ~40 min, so a snapshot of those is unplayable.
  const canUseArchive = /(^|\.)anime3rb\.com$/i.test(host);

  // A recently banned user who allowed the bypass gets the tunnel back before
  // the request, instead of paying a failed live attempt first. No-op for
  // everyone else.
  if (bypassable) await bypassEnsureIfRecentlyBlocked().catch(() => {});

  let live = await fetchAnime3rbLive(url, marker, good, priority, background);
  if (live.html) return live.html;
  if (live.status === 404 || live.status === 410) return null;

  // The WebView was refused too (the gate is now marked) — this user is
  // genuinely banned. Offer / start the tunnel; on success retry once through it.
  if (bypassable && isCfHardBlocked(url) && (await bypassAwaitForBlockedFetch().catch(() => false))) {
    live = await fetchAnime3rbLive(url, marker, good, priority, background);
    if (live.html) return live.html;
  }

  const archived = canUseArchive ? await fetchArchiveHtml(url, good).catch(() => null) : null;
  return archived ?? live.fallback;
}

/* ── witanime: direct static-HTML listings & search ──
 *
 * witanime serves its genre / all-anime / search pages as plain static HTML
 * (the anime cards are in the initial response — no JS gate, no CF challenge on
 * a residential IP). A genre page in particular is ONE huge page that lists
 * EVERY title in the genre (Action ≈ 900 cards, ~1.7 MB) with no server
 * pagination, so rendering it in the hidden WebView (which also tries to load
 * ~900 poster images) is slow and frequently times out — categories "never
 * showed". A plain GET + regex parse reads the same cards in one cheap request
 * with no rendering, so this is the fast path for those screens; the WebView
 * scrape stays as the fallback. */

export type WitCard = {
  title: string;
  href: string;
  image: string | null;
  type: string | null;
  status: string | null;
  synopsis: string | null;
};

function htmlDecode(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

// Strip WordPress' resize suffix (…-323x470.jpg → ….jpg) and CDN resize query
// params so the card shows a full-resolution poster (mirrors _upgradeImg in
// scripts.ts).
function witUpgradeImg(u: string | null): string | null {
  if (!u) return null;
  return String(u)
    .replace(/-\d+x\d+(\.\w+)$/, "$1")
    .replace(/\?resize=\d+,\d+/, "")
    .replace(/\?w=\d+/, "");
}

// Parse every .anime-card-container in a witanime listing/search page. Splitting
// on the container class keeps each card's image/title/type/status in scope
// without a brittle single mega-regex.
export function parseWitCards(html: string): WitCard[] {
  const out: WitCard[] = [];
  const seen = new Set<string>();
  // Current Laravel/Tailwind cards are one self-contained anchor. Keeping this
  // branch before the old WordPress parser lets cached/legacy HTML still work.
  const cardRe = /<a\b[^>]*href=["']([^"']*\/(?:anime|movie)\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let card: RegExpExecArray | null;
  while ((card = cardRe.exec(html))) {
    const href = htmlDecode(card[1] || "");
    const body = card[2] || "";
    if (!href || seen.has(href)) continue;
    const titleMatch = body.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
    const imageMatch = body.match(/<img[^>]*\bsrc=["']([^"']+)["'][^>]*>/i);
    const title = htmlDecode((titleMatch?.[1] || "").replace(/<[^>]+>/g, ""));
    if (!title || !imageMatch) continue;
    // Type badges sit top-3 in the current layout (top-2 in older cards); the
    // score badge is also top-3 but its text (a number) never matches the
    // whitelist below.
    const badges = [...body.matchAll(/<div[^>]*\btop-(?:2|3)\b[^>]*>([\s\S]*?)<\/div>/gi)]
      .map((m) => htmlDecode(m[1].replace(/<[^>]+>/g, "")));
    const type = badges.find((value) => /^(?:TV|TV Short|OVA|ONA|Special|Music|PV|CM|فيلم)$/i.test(value)) || null;
    seen.add(href);
    out.push({ title, href, image: witUpgradeImg(imageMatch[1]), type, status: null, synopsis: null });
  }
  const blocks = html.split("anime-card-container");
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    const tm = b.match(
      /anime-card-title[^>]*>\s*<h3[^>]*>\s*<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!tm) continue;
    const href = (tm[1] || "").trim();
    if (href.indexOf("/anime/") < 0 || seen.has(href)) continue;
    const title = htmlDecode((tm[2] || "").replace(/<[^>]+>/g, ""));
    if (!title) continue;
    seen.add(href);
    const im = b.match(/<img[^>]*\b(?:data-src|data-original|data-image|src)=["']([^"']+)["']/i);
    const ty = b.match(/anime-card-type[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/i);
    const st = b.match(/anime-card-status[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/i);
    out.push({
      title,
      href,
      image: im ? witUpgradeImg(im[1]) : null,
      type: ty ? htmlDecode(ty[1].replace(/<[^>]+>/g, "")) : null,
      status: st ? htmlDecode(st[1].replace(/<[^>]+>/g, "")) : null,
      synopsis: null,
    });
  }
  return out;
}

// The native parser returns raw captures. Apply the same source-specific
// URL, badge and deduplication rules as the synchronous reference parsers.
function extractor() {
  return (require("../nativeCatalog") as typeof import("../nativeCatalog")).nativeExtract;
}

async function listingCards(html: string, source: "wit" | "up4"): Promise<WitCard[]> {
  const rows = await extractor()(source, html);
  if (!rows) return source === "wit" ? parseWitCards(html) : parseUp4SearchCards(html);
  const cards: WitCard[] = [];
  const seen = new Set<string>();
  const text = (s: string) => htmlDecode(s.replace(/<[^>]+>/g, ""));
  for (const [link, heading, image, kind, status, badges] of rows) {
    let href = badges ? htmlDecode(link) : link.trim();
    if (!href || (!badges && !href.includes("/anime/"))) continue;
    if (source === "up4") href = up4AbsoluteUrl(href);
    if (seen.has(href)) continue;
    const title = text(heading);
    if (!title) continue;
    const type = badges
      ? badges.map(text).find(value => /^(?:TV|TV Short|OVA|ONA|Special|Music|PV|CM|فيلم)$/i.test(value)) || null
      : kind === null ? null : text(kind);
    seen.add(href);
    cards.push({ title, href, image: witUpgradeImg(image), type,
      status: status === null ? null : text(status), synopsis: null });
  }
  return cards;
}

// Fetch + parse a witanime listing page (genre or all-anime). Returns null on a
// fetch failure so the caller can fall back to the WebView scrape.
export async function fetchWitListingDirect(url: string): Promise<WitCard[] | null> {
  const base = await getWitBase();
  const html = await fetchHtml(rewriteWitUrl(url, base), base + "/");
  if (!html) return null;
  return listingCards(html, "wit");
}

/* ── Witanime anime-page recommendation widgets ─────────────────────────────
 * The detail page carries two recommendation sections that the app's Related
 * tab / "you may like" rail are sourced from:
 *   <h2>ذات صلة</h2>        — same-franchise / suggested titles (banner cards)
 *   <h2>قد يعجبك أيضًا</h2> — "you may also like" (poster grid)
 * Older HTML used the heading مقترحة for the first rail — still parsed as a
 * fallback. Both are plain static anchors with an <h3> + <img>, so the existing
 * card parser handles them once the HTML is sliced to the section. */

function witSectionSlice(html: string, heading: RegExp): string {
  const m = heading.exec(html);
  if (!m || m.index == null) return "";
  const start = m.index;
  const end = html.indexOf("</section>", start);
  return end > start ? html.slice(start, end) : html.slice(start);
}

export function parseWitAnimeSections(html: string): { related: WitCard[]; mayLike: WitCard[] } {
  const slice = (heading: RegExp) => parseWitCards(witSectionSlice(html, heading));
  const related = slice(/<h2[^>]*>\s*ذات\s*صلة\s*<\/h2>/);
  return {
    related: related.length > 0 ? related : slice(/<h2[^>]*>\s*مقترحة\s*<\/h2>/),
    mayLike: slice(/<h2[^>]*>\s*قد\s*يعجبك\s*أيضًا\s*<\/h2>/),
  };
}

// The anime page's own <h1> (its canonical title), used to verify a page that
// was resolved by title search really is the requested anime.
export function parseWitAnimePageTitle(html: string): string {
  const m = html.match(/<main[\s\S]*?<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (!m) return "";
  return htmlDecode(m[1].replace(/<[^>]+>/g, ""));
}

export async function fetchWitanimeAnimeSections(
  animeUrl: string,
): Promise<{ related: WitCard[]; mayLike: WitCard[]; title: string } | null> {
  const base = await getWitBase();
  const html = await fetchHtml(rewriteWitUrl(animeUrl, base), base + "/");
  if (!html) return null;
  return { ...parseWitAnimeSections(html), title: parseWitAnimePageTitle(html) };
}

/* ── witanime: direct static-HTML anime DETAIL ──
 * The anime page ships title, poster, synopsis, genres and EVERY episode link
 * in its initial HTML (One Piece: 1,200 links, ~3 MB, <1s). The detail screen
 * used to render it in the hidden WebView — a 35s job on the serial scraper
 * bus — so big pages timed out and busy queues made every cold open slow. A
 * failed detail also never recorded completion, so finished anime lost their
 * badge. Same selectors as EXTRACT_EPISODES_WIT's current-layout branch; null
 * (not a partial) when the layout isn't recognised, so the WebView takes over. */
export function parseWitAnimeDetail(html: string, origin: string): RawDetail | null {
  const start = html.search(/<main\b/i);
  if (start < 0) return null;
  const main = html.slice(start);
  const title = parseWitAnimePageTitle(main);
  if (!title) return null;
  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}=["']([^"']*)["']`, "i"))?.[1] ?? "";
  // The poster is the first <img> with a non-empty alt; the banner's alt is "".
  const posterTag = [...main.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]).find((tag) => attr(tag, "alt").trim());
  const poster = posterTag ? attr(posterTag, "src") : "";
  const afterTitle = main.slice(main.search(/<h1\b/i));
  const synopsisMatch = afterTitle.match(/<p\b[^>]*class=["'][^"']*leading-relaxed[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
  const synopsis = synopsisMatch ? htmlDecode(synopsisMatch[1].replace(/<[^>]+>/g, "")).trim() : "";
  const genreBlock = afterTitle.match(/<div\b[^>]*class=["']mb-6 flex flex-wrap gap-2[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const genres = genreBlock
    ? [...genreBlock[1].matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)].map((m) => htmlDecode(m[1].replace(/<[^>]+>/g, "")).trim()).filter(Boolean)
    : [];
  const episodes: RawDetail["episodes"] = [];
  const seen = new Set<string>();
  for (const m of main.matchAll(/<a\b[^>]*href=["']([^"']*\/watch\/[^"']*)["']/gi)) {
    let href = htmlDecode(m[1]);
    if (!/^https?:/i.test(href)) href = origin + (href.startsWith("/") ? "" : "/") + href;
    if (seen.has(href)) continue;
    const ep = href.match(/\/watch\/([^/?#]+)\/(\d+)(?:[/?#]|$)/i);
    const movie = href.match(/\/watch\/movie\/([^/?#]+)(?:[/?#]|$)/i);
    if (!ep && !movie) continue;
    seen.add(href);
    const number = ep ? parseInt(ep[2], 10) : 1;
    episodes.push({ title: movie ? "فيلم" : `الحلقة ${number}`, number, type: movie ? "فيلم" : "", screenshot: poster, href });
  }
  if (!episodes.length) return null;
  episodes.sort((a, b) => a.number - b.number);
  return { title, poster, synopsis, genres, episodes };
}

// 12s + 15s attempts: room for the 3 MB One Piece page on slow mobile data,
// while a dead network still hands over to the WebView within ~30s.
const WIT_DETAIL_TIMEOUTS = [12000, 15000] as const;
export async function fetchWitDetailDirect(animeUrl: string): Promise<RawDetail | null> {
  const base = await getWitBase();
  const url = rewriteWitUrl(animeUrl, base);
  const html = await fetchHtml(url, base + "/", WIT_DETAIL_TIMEOUTS);
  if (!html) return null;
  let origin = base;
  try { origin = new URL(url).origin; } catch {}
  return parseWitAnimeDetail(html, origin);
}

/* ── witanime: direct static-HTML HOME ──
 *
 * The home page (witanime.you/) is the SAME static-HTML shape as the listing
 * pages — featured slider, anime cards, and recent-episode cards all ship in
 * the initial response (verified: residential IP passes CF). The app used to
 * render it in the hidden WebView, which paid the ~10-15s cold-start +
 * Cloudflare-clear tax on every launch (the single slowest screen). A plain
 * GET + regex parse reads the whole page in well under a second, so this is the
 * fast path for the home feed; the WebView scrape stays as the fallback. */

export type WitHomeFeatured = { title: string; href: string; image: string | null; description: string | null; genres: string[] };
export type WitHomeAnime = { title: string; href: string; image: string | null; type: string | null; status: string | null; description: string | null; isNew: boolean; rating: string | null };
export type WitHomeEpisode = { title: string; href: string; image: string | null; animeTitle: string; animeHref: string; isNew: boolean };
export type WitHome = {
  featured: WitHomeFeatured[];
  animes: WitHomeAnime[];
  episodes: WitHomeEpisode[];
  // Rails the home feed renders as-is, in page order. Optional: only the
  // witanime direct parse fills them (anime4up / anime3rb homes have no such
  // sections, and old cached payloads simply yield none).
  latestMovies?: WitHomeAnime[];
  topAnimes?: WitHomeAnime[];
  topMovies?: WitHomeAnime[];
};

function parseHomeSlides(html: string): { featured: WitHomeFeatured[]; episodes: WitHomeEpisode[] } {
  const featured: WitHomeFeatured[] = [];
  const episodes: WitHomeEpisode[] = [];
  const seen = new Set<string>();
  const re = /<a\b([^>]*\bclass=["'][^"']*lucodeia-slider-slide-item[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tag = m[1] || "";
    const body = m[2] || "";
    const href = canonicalSourceUrl((tag.match(/\bhref=["']([^"']+)["']/i)?.[1] || "").trim());
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const fullTitle = htmlDecode(
      tag.match(/\btitle=["']([^"']*)["']/i)?.[1] || body.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1]?.replace(/<[^>]+>/g, "") || "",
    ).trim();
    if (!fullTitle) continue;
    const episodeMatch = fullTitle.match(/^(.*?)\s+الحلقة\s*(\d+)/);
    const animeTitle = episodeMatch?.[1]?.trim() || fullTitle;
    const image = tag.match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/i)?.[1]?.trim() || null;
    featured.push({ title: animeTitle, href, image, description: null, genres: [] });
    if (episodeMatch) {
      episodes.push({
        title: `الحلقة ${episodeMatch[2]}`,
        href,
        image,
        animeTitle,
        animeHref: "",
        isNew: true,
      });
    }
  }
  return { featured: featured.slice(0, 5), episodes };
}

// Parse the home hero slider. The current Laravel/Tailwind home renders a
// server-side hero carousel ([data-hero-slide]): each block carries the banner
// image, an h2 > /anime/<slug> link, a meta row (…, genres) and a synopsis
// paragraph. The old WordPress slider (.lucodeia-slider-slide-item, title +
// background-image only) stays as the fallback for cached/legacy HTML.
export function parseWitFeatured(html: string): WitHomeFeatured[] {
  const out: WitHomeFeatured[] = [];
  const seen = new Set<string>();
  for (const block of html.split("data-hero-slide").slice(1)) {
    const titleM = block.match(/<h2[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!titleM) continue;
    const href = htmlDecode(titleM[1]);
    const title = htmlDecode(titleM[2].replace(/<[^>]+>/g, ""));
    if (!href || !title || seen.has(href)) continue;
    seen.add(href);
    const imageM = block.match(/<img[^>]*\bsrc=["']([^"']+)["'][^>]*>/i);
    const descM = block.match(/<p class="mb-6[^"]*">\s*([\s\S]*?)<\/p>/i);
    // Genres are the meta row's trailing plain-text span (year/count/status are
    // plain-but-numeric or nested, so the LAST simple span is the comma list).
    const metaM = block.match(/<div class="mb-4[^"]*">([\s\S]*?)<\/div>\s*<p class="mb-6/i);
    const genreText = metaM
      ? [...metaM[1].matchAll(/<span>([^<>]+)<\/span>/g)].map((g) => htmlDecode(g[1])).pop() || ""
      : "";
    out.push({
      title,
      href,
      image: witUpgradeImg(imageM?.[1] || null),
      description: descM ? htmlDecode(descM[1].replace(/<[^>]+>/g, "")) : null,
      genres: genreText
        ? genreText.split(/[,،]/).map((g) => g.trim()).filter((g) =>
            g && !/^\d+$/.test(g) && !/^(?:TV|TV Short|OVA|ONA|Special|Movie|فيلم|مستمر|مكتمل)$/.test(g))
        : [],
    });
  }
  if (out.length) return out;

  const re = /<a\b([^>]*\bclass=["'][^"']*lucodeia-slider-slide-item[^"']*["'][^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tag = m[1] || "";
    const hrefM = tag.match(/\bhref=["']([^"']+)["']/i);
    const href = hrefM ? hrefM[1].trim() : "";
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const titleM = tag.match(/\btitle=["']([^"']*)["']/i);
    const bgM = tag.match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/i);
    out.push({
      title: titleM ? htmlDecode(titleM[1]) : "",
      href,
      image: bgM ? witUpgradeImg(bgM[1].trim()) : null,
      description: null,
      genres: [],
    });
  }
  return out.slice(0, 5);
}

// Parse the home anime cards into the home payload's anime shape. parseWitCards
// already extracts every .anime-card-container (title/href/image/type/status),
// so reuse it and derive isNew from the ongoing-status marker.
function toWitHomeAnimes(cards: WitCard[]): WitHomeAnime[] {
  return cards.map((c) => ({
    title: c.title,
    href: c.href,
    image: c.image,
    type: c.type,
    status: c.status,
    description: null,
    isNew: (c.status || "").indexOf("مستمر") >= 0,
    rating: null,
  }));
}

function witSectionHtml(html: string, heading: string): string {
  const m = new RegExp(`<h2[^>]*>\\s*${heading}\\s*</h2>`).exec(html);
  if (!m || m.index == null) return "";
  const end = html.indexOf("</section>", m.index);
  return end > m.index ? html.slice(m.index, end) : html.slice(m.index);
}

// Slice one server-rendered home section and parse its cards with the shared
// card parser.
function witSectionCards(html: string, heading: string): WitCard[] {
  const section = witSectionHtml(html, heading);
  return section ? parseWitCards(section) : [];
}

// The three witanime home rails the app shows below "latest episodes": latest
// movies, all-time most-watched animes, all-time most-watched movies. All live
// in the same home-page GET as everything else — no extra request per rail.
export function parseWitHomeRails(html: string): {
  latestMovies: WitHomeAnime[];
  topAnimes: WitHomeAnime[];
  topMovies: WitHomeAnime[];
} {
  return {
    latestMovies: toWitHomeAnimes(witSectionCards(html, "أحدث الأفلام")),
    topAnimes: toWitHomeAnimes(witSectionCards(html, "أكثر الأنميات مشاهدة")),
    topMovies: toWitHomeAnimes(witSectionCards(html, "أكثر الأفلام مشاهدة")),
  };
}

// Collect the /watch/ episode-card anchors of a card grid in DOM order.
// Shared by the home page's "أحدث الحلقات" rail and the /new-episodes pager
// fragment, which carry identical card markup.
function collectWitWatchCards(scope: string, out: WitHomeEpisode[], seen: Set<string>): void {
  const currentRe = /<a\b[^>]*href=["']([^"']*\/watch\/([^"']+?)\/(\d+))["'][^>]*>([\s\S]*?)<\/a>/gi;
  let current: RegExpExecArray | null;
  while ((current = currentRe.exec(scope))) {
    const href = htmlDecode(current[1]);
    const slug = current[2];
    const number = parseInt(current[3], 10);
    const body = current[4] || "";
    if (!href || seen.has(href) || slug === "movie") continue;
    const title = htmlDecode((body.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i)?.[1] || "").replace(/<[^>]+>/g, ""));
    const image = body.match(/<img[^>]*\bsrc=["']([^"']+)["'][^>]*>/i)?.[1] || null;
    if (!title) continue;
    seen.add(href);
    out.push({
      title: `الحلقة ${number}`,
      href,
      image: witUpgradeImg(image),
      animeTitle: title,
      animeHref: `${new URL(href).origin}/anime/${slug}`,
      isNew: true,
    });
  }
}

// Parse the recent-episode cards from the "أحدث الحلقات" (latest episodes)
// rail. The home page also renders an "الأكثر مشاهدة" (most-watched) rail of
// /watch/ links BEFORE it, whose episodes are popularity-ranked and often from
// earlier weeks — scanning the whole page mixed those into the new-episodes
// feed. Scope the scan to the latest rail's <section>; legacy cached HTML
// without the heading keeps the old whole-page behavior.
export function parseWitHomeEpisodes(html: string): WitHomeEpisode[] {
  const out: WitHomeEpisode[] = [];
  const seen = new Set<string>();
  const scope = witSectionHtml(html, "أحدث الحلقات") || html;
  collectWitWatchCards(scope, out, seen);
  const blocks = scope.split("episodes-card-container");
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    const epM = b.match(/episodes-card-title[^>]*>\s*<h3[^>]*>\s*<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!epM) continue;
    const href = (epM[1] || "").trim();
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const title = htmlDecode((epM[2] || "").replace(/<[^>]+>/g, ""));
    const imM = b.match(/<img[^>]*\b(?:data-src|data-original|data-image|src)=["']([^"']+)["']/i);
    const anM = b.match(/ep-card-anime-title[^>]*>\s*<h3[^>]*>\s*<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    out.push({
      title,
      href,
      image: imM ? witUpgradeImg(imM[1]) : null,
      animeTitle: anM ? htmlDecode((anM[2] || "").replace(/<[^>]+>/g, "")) : "",
      animeHref: anM ? (anM[1] || "").trim() : "",
      isNew: true,
    });
  }
  return out;
}

// The "أحدث الحلقات" rail's own next/prev pager hits /new-episodes, which
// answers JSON { page, html, hasOlder } whose `html` is the same card grid as
// the home rail. It is the site's canonical newest-first episode order,
// paginated — the recent feed sources every page from it so page N+1 always
// continues page N (the anime4up archive merge could interleave stale batch
// uploads mid-list, which pushed brand-new episodes out of the lead).
export function parseWitNewEpisodes(body: unknown): { episodes: WitHomeEpisode[]; hasNext: boolean; page: number } | null {
  const data = body as { html?: unknown; hasOlder?: unknown; page?: unknown } | null;
  if (!data || typeof data.html !== "string") return null;
  const page = typeof data.page === "number" && Number.isFinite(data.page) ? data.page : 0;
  const episodes: WitHomeEpisode[] = [];
  collectWitWatchCards(data.html, episodes, new Set<string>());
  return { episodes, hasNext: !!data.hasOlder, page };
}

export async function fetchWitNewEpisodesDirect(
  page = 1,
): Promise<{ episodes: WitHomeEpisode[]; hasNext: boolean; page: number } | null> {
  const safePage = Math.max(1, Math.floor(page));
  const base = await getWitBase();
  // The route only answers with JSON when the request accepts it; the default
  // HTML Accept falls through to a 404 page.
  const body = await fetchHtml(
    `${base}/new-episodes?page=${safePage}`,
    base + "/",
    [8000, 16000],
    { Accept: "application/json" },
  );
  if (!body) return null;
  try {
    return parseWitNewEpisodes(JSON.parse(body));
  } catch {
    return null;
  }
}

// Fetch + parse the witanime home page directly (no WebView). Returns null on a
// fetch failure OR when the page yielded no cards (a CF challenge / cold body),
// so the caller falls back to the WebView home scrape.
export async function fetchWitHomeDirect(): Promise<WitHome | null> {
  const base = await getWitBase();
  // Single short attempt: a WebView fallback follows immediately, so a
  // 3-attempt/48s retry chain (same CF block would fail all three) only makes
  // the home screen wait longer before trying the path that actually works.
  const html = await fetchHtml(base + "/", base + "/", [7000]);
  if (!html) return null;
  const animes = toWitHomeAnimes(await listingCards(html, "wit"));
  const episodes = parseWitHomeEpisodes(html);
  if (animes.length === 0 && episodes.length === 0) return null;
  const featured = parseWitFeatured(html);
  return { featured: featured.length ? featured : animes.slice(0, 5).map((item) => ({
    title: item.title, href: item.href, image: item.image, description: null, genres: [],
  })), animes, episodes, ...parseWitHomeRails(html) };
}

// The witanime schedule page (/schedule) is static HTML grouped by weekday with
// a ready /anime/<slug> href + poster per row, so it replaces the old slow
// schedule source entirely. Rows are duplicated across the list/grid views, so
// they are de-duplicated per weekday.
export type WitScheduleEntry = {
  weekday: string; // Mon..Sun
  title: string;
  href: string;
  image: string | null;
  episode: number;
  format: string | null;
  score: number | null;
};

export function parseWitanimeSchedule(html: string): WitScheduleEntry[] {
  const out: WitScheduleEntry[] = [];
  const dayParts = html.split('id="schedule-day-').slice(1);
  for (const part of dayParts) {
    const weekday = part.slice(0, 3);
    const block = part.split('id="schedule-day-')[0];
    // Splitting on the row anchor keeps each row's img/h3/spans in scope.
    const tokens = block.split(/<a[^>]*href="(https:\/\/witanime\.site\/anime\/[^"]+)"/);
    const seen = new Set<string>();
    for (let i = 1; i + 1 < tokens.length; i += 2) {
      const href = tokens[i];
      const row = tokens[i + 1];
      if (seen.has(href)) continue;
      seen.add(href);
      const titleMatch = row.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i);
      const imageMatch = row.match(/<img[^>]*\bsrc=["']([^"']+)["'][^>]*>/i);
      const episodeMatch = row.match(/الحلقة\s*(\d+)/);
      const formatMatch = row.match(/<span[^>]*>(TV|ONA|OVA|Special|فيلم)<\/span>/i);
      const scoreMatch = row.match(/font-semibold[^>]*>([\d.]+)</);
      const title = htmlDecode((titleMatch?.[1] || "").replace(/<[^>]+>/g, "").trim());
      if (!title) continue;
      out.push({
        weekday,
        title,
        href,
        image: witUpgradeImg(imageMatch?.[1] || null),
        episode: Number(episodeMatch?.[1] || 0),
        format: formatMatch ? formatMatch[1] : null,
        score: scoreMatch ? Number(scoreMatch[1]) : null,
      });
    }
  }
  return out;
}

export async function fetchWitanimeScheduleDirect(): Promise<WitScheduleEntry[] | null> {
  const base = await getWitBase();
  const html = await fetchHtml(base + "/schedule", base + "/");
  if (!html) return null;
  const entries = parseWitanimeSchedule(html);
  return entries.length ? entries : null;
}

export type WitRecentSitemapEntry = { href: string; slug: string; number: number; updatedAt: number };

export function parseWitEpisodeSitemap(xml: string): WitRecentSitemapEntry[] {
  const entries: WitRecentSitemapEntry[] = [];
  for (const match of xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const body = match[1];
    const href = htmlDecode(body.match(/<loc>([\s\S]*?)<\/loc>/i)?.[1] || "");
    try {
      const path = new URL(href).pathname.match(/^\/watch\/(.+)\/(\d+)\/?$/i);
      if (path) entries.push({
        href,
        slug: decodeURIComponent(path[1]),
        number: Number(path[2]),
        updatedAt: Date.parse(body.match(/<lastmod>([\s\S]*?)<\/lastmod>/i)?.[1] || "") || 0,
      });
    } catch {}
  }
  return entries;
}

export function selectWitRecentEntries(
  sitemapXmlsNewestFirst: readonly string[],
  excludedSlugs: ReadonlySet<string>,
  page: number,
  pageSize = 24,
): { entries: WitRecentSitemapEntry[]; hasNext: boolean } {
  const offset = Math.max(0, page - 2) * pageSize;
  const seen = new Set(excludedSlugs);
  const recent = sitemapXmlsNewestFirst
    .flatMap(parseWitEpisodeSitemap)
    // Full-season imports share one lastmod; the highest episode is the only
    // card the recent feed should show for that anime.
    .sort((a, b) => b.updatedAt - a.updatedAt || b.number - a.number)
    .filter((entry) => {
      if (seen.has(entry.slug)) return false;
      seen.add(entry.slug);
      return true;
    });
  return {
    entries: recent.slice(offset, offset + pageSize),
    hasNext: recent.length > offset + pageSize,
  };
}

export function parseWitEpisodeMeta(
  html: string,
  entry: WitRecentSitemapEntry,
): WitHomeEpisode {
  let animeTitle = decodeURIComponent(entry.slug).replace(/-/g, " ");
  let animeHref = `${new URL(entry.href).origin}/anime/${entry.slug}`;
  let image: string | null = null;
  for (const match of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const value = JSON.parse(match[1]);
      if (value?.["@type"] !== "TVEpisode") continue;
      animeTitle = value.partOfSeries?.name || animeTitle;
      animeHref = value.partOfSeries?.url || animeHref;
      image = typeof value.image === "string" ? value.image : value.image?.url || null;
      break;
    } catch {}
  }
  return {
    title: `الحلقة ${entry.number}`,
    href: entry.href,
    image: witUpgradeImg(image),
    animeTitle,
    animeHref,
    isNew: true,
  };
}

async function hydrateWitRecentFromAniList(entries: readonly WitRecentSitemapEntry[]): Promise<WitHomeEpisode[]> {
  if (entries.length === 0) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const media = new Map<number, any>();
  const lookup = async (index: number, search: string) => {
    const response = await fetch("https://graphql.anilist.co", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        query: `query ($search: String) { Media(search: $search, type: ANIME) { title { romaji english } coverImage { large } } }`,
        variables: { search },
      }),
    });
    const match = (await response.json().catch(() => null))?.data?.Media;
    if (match) media.set(index, match);
  };
  try {
    await Promise.all(entries.map(async (entry, index) => {
      await lookup(index, entry.slug.replace(/[-_]+/g, " "));
    }));
    await Promise.all(entries.map(async (entry, index) => {
      if (media.has(index)) return;
      const words = entry.slug.replace(/[-_]+/g, " ").split(/\s+/);
      if (words.length > 4) await lookup(index, words.slice(0, 4).join(" "));
    }));
  } catch {} finally {
    clearTimeout(timer);
  }
  return entries.map((entry, index) => {
    const match = media.get(index);
    return {
      title: `الحلقة ${entry.number}`,
      href: entry.href,
      image: match?.coverImage?.large || null,
      animeTitle: match?.title?.romaji || match?.title?.english || entry.slug.replace(/[-_]+/g, " "),
      animeHref: `${new URL(entry.href).origin}/anime/${entry.slug}`,
      isNew: true,
    };
  });
}

/** The redesigned site has no recent-episode pagination route. Its public
 * episode sitemaps remain chronological, so use them for page 2 onward. */
export async function fetchWitRecentPageDirect(
  page: number,
  pageSize = 12,
): Promise<{ episodes: WitHomeEpisode[]; hasNext: boolean } | null> {
  if (page < 2) return null;
  const base = await getWitBase();
  const [homeHtml, sitemapIndex] = await Promise.all([
    fetchHtml(`${base}/`, `${base}/`),
    fetchHtml(`${base}/sitemap.xml`, `${base}/`),
  ]);
  if (!homeHtml || !sitemapIndex) return null;

  const homeEpisodes = parseWitHomeEpisodes(homeHtml);
  const excluded = new Set(homeEpisodes.map((episode) => {
    try { return decodeURIComponent(new URL(episode.href).pathname.match(/^\/watch\/(.+)\/\d+\/?$/i)?.[1] || ""); }
    catch { return ""; }
  }).filter(Boolean));
  const sitemapUrls = [...sitemapIndex.matchAll(/<loc>([\s\S]*?sitemap-episodes-(\d+)\.xml)<\/loc>/gi)]
    .map((match) => ({ url: htmlDecode(match[1]), number: Number(match[2]) }))
    .sort((a, b) => b.number - a.number);
  if (sitemapUrls.length === 0) return null;

  const xmls: string[] = [];
  let selected = { entries: [] as WitRecentSitemapEntry[], hasNext: false };
  for (const sitemap of sitemapUrls) {
    const xml = await fetchHtml(sitemap.url, `${base}/sitemap.xml`);
    if (!xml) continue;
    xmls.push(xml);
    selected = selectWitRecentEntries(xmls, excluded, page, pageSize);
    if (selected.hasNext) break;
  }

  // One batched AniList request supplies titles/posters for every sitemap item.
  // The href remains the exact Witanime episode, so no per-card title search or
  // redirect is needed when the user presses Play.
  const episodes = await hydrateWitRecentFromAniList(selected.entries);
  return { episodes, hasNext: selected.hasNext };
}

// Search witanime via its static-HTML results page.
//
// The site answers HTTP 429 after a short burst of /search GETs, and the
// cross-source episode lookup fires several queries back to back (the title,
// its normalized spelling, then single words). Firing them in parallel used to
// 429 every one of them, so an episode opened from anime4up found no Witanime
// copy and its servers never appeared. Every search GET now goes through one
// queue with a small gap and a shared cooldown that a 429 (or its Retry-After)
// extends — the queue also stops two screens from stampeding the site at once.
const WIT_SEARCH_MIN_GAP_MS = 350;
const WIT_SEARCH_RETRY_LIMIT = 2;
const WIT_SEARCH_COOLDOWN_MAX_MS = 10_000;
let _witSearchTail: Promise<unknown> = Promise.resolve();
let _witSearchCooldownUntil = 0;
let _witSearchNextAt = 0;

async function witSearchGet(url: string, referer: string): Promise<{ html: string | null; status: number; retryAfterMs: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      credentials: "include",
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ar,en;q=0.9",
        Referer: referer,
      },
    });
    if (res.ok) {
      void markSourceHealthy(url).catch(() => {});
      return { html: await res.text(), status: res.status, retryAfterMs: 0 };
    }
    return { html: null, status: res.status, retryAfterMs: retryAfterMs(res.headers.get("retry-after")) };
  } catch {
    return { html: null, status: 0, retryAfterMs: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function witSearchRequest(url: string, referer: string): Promise<string | null> {
  const task = _witSearchTail.then(async () => {
    for (let attempt = 0; attempt <= WIT_SEARCH_RETRY_LIMIT; attempt++) {
      const wait = Math.max(0, _witSearchCooldownUntil - Date.now(), _witSearchNextAt - Date.now());
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      _witSearchNextAt = Date.now() + WIT_SEARCH_MIN_GAP_MS;
      const { html, status, retryAfterMs } = await witSearchGet(url, referer);
      if (html) return html;
      if (status === 429 || status === 503) {
        const backoff = Math.min(
          WIT_SEARCH_COOLDOWN_MAX_MS,
          Math.max(retryAfterMs, 1200 * (attempt + 1)),
        );
        _witSearchCooldownUntil = Date.now() + backoff;
        // A long pause is the site saying "stop for a while": hand it to the
        // queue (the next query is worth more) instead of burning the whole
        // discovery window retrying this one.
        if (backoff > 2_500) return null;
        continue;
      }
      if (!isRetryableSourceStatus(status)) return null;
    }
    return null;
  });
  _witSearchTail = task.catch(() => {});
  return task;
}

export async function searchWitanimeDirect(query: string): Promise<WitCard[] | null> {
  if (!query) return null;
  const base = await getWitBase();
  const url = `${base}/search?q=${encodeURIComponent(query)}`;
  const direct = await witSearchRequest(url, base + "/");
  const html = direct && !looksLikeCfChallenge(direct) ? direct : await fetchHtmlViaWebView(url, "og:title", true);
  if (!html) return null;
  return listingCards(html, "wit");
}

/* ── Title matching (mirrors EXTRACT_TITLE_MATCH in scripts.ts) ── */

// Roman-numeral season markers ("Mushoku Tensei III", anime3rb's own lowercase
// "mushoku-tensei-ii-…" slug). MAL/witanime romaji titles number later seasons
// this way, never "season 3", and anime3rb slugs mirror it — so this MUST work
// case-insensitively (the catalog matcher lowercases both sides). Multi-letter
// romans (ii..ix) are unambiguous, so match any case. Single-letter V/X collide
// with real words, so only accept them UPPERCASE. "I" is season 1 (the default)
// and too collision-prone (English pronoun) to ever match.
// ponytail: a bare "VII"/"II" in a non-season title (e.g. "Final Fantasy VII")
// is misread as a season; acceptable — vanishingly rare in this catalog, and it
// only affects season-equality in matching. Extend the map for season XI+.
const ROMAN_SEASON: Record<string, number> = {
  II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10,
};
// WitAnime prints season numerals with UNICODE roman characters ("Mushoku
// Tensei Ⅲ"), not ASCII "III". The season detector read Ⅲ as season 1 while the
// lookup title said 3, so every season-match was rejected and the episode found
// no Witanime copy — the servers simply never appeared. Fold them to ASCII
// before matching.
const UNICODE_ROMAN: Record<string, string> = {
  "Ⅰ": "I", "Ⅱ": "II", "Ⅲ": "III", "Ⅳ": "IV", "Ⅴ": "V", "Ⅵ": "VI",
  "Ⅶ": "VII", "Ⅷ": "VIII", "Ⅸ": "IX", "Ⅹ": "X", "Ⅺ": "XI", "Ⅻ": "XII",
};
function tm_asciiRomans(s: string): string {
  return String(s || "").replace(/[\u2160-\u217f]/g, (ch) => UNICODE_ROMAN[ch] ?? ch);
}
function tm_romanSeason(orig: string): number {
  const s = tm_asciiRomans(orig);
  const multi = s.match(/\b(VIII|VII|VI|IV|IX|III|II)\b/i);
  if (multi) return ROMAN_SEASON[multi[1].toUpperCase()];
  const single = s.match(/\b(X|V)\b/); // uppercase-only for the word-colliding singles
  return single ? ROMAN_SEASON[single[1]] : 0;
}
export function tm_seasonNum(orig: string): number {
  const s = tm_asciiRomans(orig).toLowerCase();
  const m =
    s.match(/\b(?:season|s|part|cour)\s*(\d+)\b/) ||
    // Ordinal-before-keyword form: "7th Season", "2nd Part", "3rd Cour".
    s.match(/\b(\d+)(?:st|nd|rd|th)\s+(?:season|part|cour)\b/) ||
    s.match(/الموسم\s*([٠-٩\d]+)/) ||
    s.match(/الجزء\s*([٠-٩\d]+)/);
  if (m) {
    const n = m[1].replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
    const v = parseInt(n, 10);
    if (!isNaN(v)) return v;
  }
  return tm_romanSeason(tm_asciiRomans(orig)) || 1;
}
function tm_normLatin(s: string): string {
  return String(s || "").toLowerCase()
    // Slugs drop apostrophes ("Darwin's Game" → darwins-game); a space here
    // split it into "darwin s" and the strict anime3rb match never fired.
    .replace(/['’`]/g, "")
    .replace(/\b(?:season|s|part|cour)\s*\d+\b/g, " ")
    .replace(/\b(?:the|a|an|of|to|wa|no|wo|ga|ni)\b/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ").trim();
}
function tm_normArabic(s: string): string {
  return String(s || "")
    .replace(/[ً-ٰٟ]/g, "")
    .replace(/[آأإ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^؀-ۿ ]+/g, " ")
    .replace(/\s+/g, " ").trim();
}
function tm_toks(s: string): string[] {
  return s ? s.split(" ").filter((w) => w.length >= 2) : [];
}
function tm_overlap(a: string, b: string): number {
  const A = tm_toks(a), B = tm_toks(b);
  if (!A.length || !B.length) return 0;
  const setB: Record<string, boolean> = {};
  B.forEach((w) => { setB[w] = true; });
  let common = 0;
  A.forEach((w) => { if (setB[w]) common++; });
  return common / Math.min(A.length, B.length);
}
function tm_score(want: string, title: string): number {
  const latinWant = tm_normLatin(want), latinGot = tm_normLatin(title);
  const arWant = tm_normArabic(want), arGot = tm_normArabic(title);
  const latinOverlap = tm_overlap(latinWant, latinGot);
  const arabicOverlap = tm_overlap(arWant, arGot);
  let s: number;
  if (latinWant && latinGot === latinWant) s = 100;
  // Same name, different word breaks ("Aoashi" vs anime3rb's "Ao Ashi"):
  // word overlap scores that 0, so compare with the spaces taken out.
  else if (latinWant.length >= 5 && latinGot.replace(/ /g, "") === latinWant.replace(/ /g, "")) s = 98;
  else if (latinWant && latinGot.indexOf(latinWant) === 0) s = 85;
  else if (arWant && arGot === arWant) s = 95;
  else s = Math.round(Math.max(latinOverlap, arabicOverlap) * 75);
  const sw = tm_seasonNum(want), sg = tm_seasonNum(title);
  if (sw === sg) s += 8; else s -= 12;
  // A movie never matches its TV series (or vice versa). Overlap is measured
  // against the SHORTER title, so "Kimetsu no Yaiba" scored 83 for "Kimetsu no
  // Yaiba Movie: Mugen-jou-hen …" and the movie row played TV episode 1.
  if (tm_isMovie(want) !== tm_isMovie(title)) s -= 60;
  return s;
}
export function tm_isMovie(title: string): boolean {
  return /\b(?:movie|film|gekijou?ban)\b|فيلم/i.test(String(title || ""));
}

// Normalize mp4upload URLs to the canonical embed form so they autoplay
// (watch-page and bare-host embed URLs render blank/redirect otherwise).
function normalizeEmbedUrl(src: string): string {
  try {
    const u = new URL(src);
    if (/mp4upload/.test(u.hostname)) {
      const embedM = u.pathname.match(/\/embed-([a-z0-9]+)\.html/i);
      if (embedM) return `https://www.mp4upload.com/embed-${embedM[1]}.html`;
      const codeM = u.pathname.match(/^\/([a-z0-9]{8,})/i);
      if (codeM) return `https://www.mp4upload.com/embed-${codeM[1]}.html`;
    }
    // megamax lists every file twice (/iframe/<id> and /e/<id>); /e/ serves a
    // page without the Inertia payload, so it always failed. One canonical URL.
    if (/(^|\.)megamax\.me$/i.test(u.hostname)) {
      const id = u.pathname.match(/^\/(?:e|iframe|f|v)\/([A-Za-z0-9]+)/)?.[1];
      if (id) return `https://megamax.me/iframe/${id}`;
    }
  } catch {}
  return src;
}

/* ── anime4up: direct search / episode list / server list ── */

// Search anime4up for `searchTitle` via a direct GET and return the best-scoring
// anime page URL (or null). Threshold matches EXTRACT_TITLE_MATCH (>=34).
//
// `scoreTitle` is what candidates are scored against and defaults to the search
// term. Callers that fall back to truncated search variants (e.g. "Boku no
// Hero" for "Boku no Hero Academia 7th Season") MUST pass the full title here —
// otherwise the season is stripped from the comparison and a different season's
// anime page outscores the correct one, so the episode lookup later fails.
export async function searchAnime4upDirect(
  searchTitle: string,
  scoreTitle: string = searchTitle,
): Promise<string | null> {
  if (!searchTitle) return null;
  const url = `${UP4_BASE}/?search_param=animes&s=${encodeURIComponent(searchTitle)}`;
  const html = await fetchSourceHtml(url, UP4_BASE + "/", "anime4up");
  if (!html) return null;
  // anime4up cards expose the anime URL twice (overlay <a> + title <h3><a>).
  // Pull the title link so we get the URL and display title together.
  const re = /class=["'][^"']*anime-card-title[^"']*["'][^>]*>\s*<h3[^>]*>\s*<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  let best: { url: string | null; score: number } = { url: null, score: 0 };
  while ((m = re.exec(html))) {
    const href = (m[1] || "").trim();
    const cardTitle = (m[2] || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (!href || href.indexOf("/anime/") < 0 || !cardTitle) continue;
    const s = tm_score(scoreTitle, cardTitle);
    if (s > best.score) best = { url: up4AbsoluteUrl(href), score: s };
  }
  // Fallback: if the card markup didn't match (layout drift), scan every
  // /anime/ anchor and score it by its link text — failing that, by the
  // human-readable slug derived from the URL.
  if (!best.url || best.score < 34) {
    const seen = new Set<string>();
    const are = /<a[^>]*href=["']([^"']*\/anime\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let a: RegExpExecArray | null;
    while ((a = are.exec(html))) {
      let href = (a[1] || "").trim();
      if (!href) continue;
      href = up4AbsoluteUrl(href);
      if (seen.has(href)) continue;
      seen.add(href);
      let label = (a[2] || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      if (!label) {
        try {
          const slug = decodeURIComponent(new URL(href).pathname.replace(/\/$/, "").split("/").pop() || "");
          label = slug.replace(/[-_]+/g, " ").trim();
        } catch {}
      }
      if (!label) continue;
      const s = tm_score(scoreTitle, label);
      if (s > best.score) best = { url: href, score: s };
    }
  }
  return best.score >= 34 ? best.url : null;
}

// Search anime4up via a direct GET and return the FULL card list (not just the
// best match), shaped like the WebView scraper's results. anime4up's search page
// ships its cards in the static HTML, so a plain GET + regex parse returns them
// in well under a second — the WebView render takes many seconds and often trips
// anime4up's ad gates. The caller uses this as the fast path and only falls back
// to the WebView scrape when it comes back empty (network / CF hiccup).
export async function searchAnime4upDirectList(
  query: string,
): Promise<{ title: string; href: string; image: string | null; type: string | null; status: string | null; synopsis: string | null }[] | null> {
  if (!query) return null;
  const url = `${UP4_BASE}/?search_param=animes&s=${encodeURIComponent(query)}`;
  const html = await fetchSourceHtml(url, UP4_BASE + "/", "og:title");
  if (!html) return null;
  return listingCards(html, "up4");
}

function parseUp4SearchCards(html: string): WitCard[] {
  const out: WitCard[] = [];
  const seen = new Set<string>();
  const blocks = html.split("anime-card-container");
  for (let i = 1; i < blocks.length; i++) {
    const b = blocks[i];
    const tm = b.match(/anime-card-title[^>]*>\s*<h3[^>]*>\s*<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (!tm) continue;
    let href = (tm[1] || "").trim();
    if (href.indexOf("/anime/") < 0) continue;
    href = up4AbsoluteUrl(href);
    if (seen.has(href)) continue;
    const title = htmlDecode((tm[2] || "").replace(/<[^>]+>/g, ""));
    if (!title) continue;
    seen.add(href);
    const im = b.match(/<img[^>]*\b(?:data-src|data-original|data-image|src)=["']([^"']+)["']/i);
    const ty = b.match(/anime-card-type[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/i);
    const st = b.match(/anime-card-status[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/i);
    out.push({
      title,
      href,
      image: im ? witUpgradeImg(im[1]) : null,
      type: ty ? htmlDecode(ty[1].replace(/<[^>]+>/g, "")) : null,
      status: st ? htmlDecode(st[1].replace(/<[^>]+>/g, "")) : null,
      synopsis: null,
    });
  }
  return out;
}

/* ── Source-direct home rails (no AniList, no verification sweep) ──
 *
 * The "most popular" home rails used to pull AniList's global ranking and then
 * source-verify every title (50 searches × 3 rails) on the home screen — the
 * single biggest launch-time cost. These read a source's OWN listing page in
 * ONE static GET instead: each card already carries its real source URL, so the
 * rail opens the detail page directly with zero per-tap resolution. */

// Parse anime4up's standard .anime-card-container cards (season / movie listing
// pages and home widgets all use this markup) from static HTML. Same block-split
// shape as searchAnime4upDirectList.
function listingSummary({ title, href, image, type }: WitCard) {
  return { title, href, image, type };
}

// witanime's full movie listing — every movie in ONE static GET (no server
// pagination), parsed by the shared card parser.
export async function fetchWitMoviesListing(): Promise<WitCard[] | null> {
  return fetchWitListingDirect(`${await getWitBase()}/movies`);
}

// anime4up home page via plain fetch (NO WebView). fetchHtml follows the home
// redirect (…/ → /home8/) and parseAnime4upCards reads the same
// .anime-card-container cards the WebView extractor waits for — but from the
// initial HTML, no rendering. This is the fallback for devices/users whose
// hidden WebView can't reach or solve witanime (or anime4up's WebView path):
// the direct fetch only needs the network, not a working WebView, so a brand-
// new user whose WebView is broken/outdated still gets a populated home.
export async function fetchAnime4upHomeDirect(): Promise<
  WitHome | null
> {
  const html = await fetchSourceHtml(UP4_BASE + "/", UP4_BASE + "/", "anime-card-container");
  if (!html) return null;
  return anime4upHome(html, await listingCards(html, "up4"));
}

export function parseAnime4upHomeHtml(html: string): WitHome | null {
  return anime4upHome(html, parseUp4SearchCards(html));
}

function anime4upHome(html: string, cards: WitCard[]): WitHome | null {
  const { featured, episodes } = parseHomeSlides(html);
  const animes: WitHomeAnime[] = cards.map((card) => ({
    ...listingSummary(card),
    status: null,
    description: null,
    isNew: true,
    rating: null,
  }));
  return featured.length || episodes.length || animes.length ? { featured, animes, episodes } : null;
}

// Every anime4up link the app keeps goes through here: the live pages link the
// rotating *.shop mirror, which must never leak into app state (it fails every
// "is this anime4up?" check and goes stale when the mirror rotates).
function up4AbsoluteUrl(href: string): string {
  try { return canonicalSourceUrl(new URL(htmlDecode(href), UP4_BASE).toString()); }
  catch { return htmlDecode(href); }
}

/** Parse Anime4up's paginated episode archive, keeping only the newest card
 * for each anime on the page. The see-all screen performs the same de-dupe
 * across pages, so old consecutive episodes never reappear while scrolling. */
export function parseAnime4upRecentHtml(
  html: string,
  page = 1,
): { episodes: WitHomeEpisode[]; hasNext: boolean } {
  const episodes: WitHomeEpisode[] = [];
  const seenAnime = new Set<string>();
  for (const block of html.split("anime-card-container").slice(1)) {
    const episodeAnchor = [...block.matchAll(/<a\b[^>]*href=["']([^"']*\/episode\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)][0];
    if (!episodeAnchor) continue;
    const animeAnchor = [...block.matchAll(/<a\b[^>]*href=["']([^"']*\/anime\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
      .find((match) => htmlDecode(match[2].replace(/<[^>]+>/g, "")).trim());
    const href = up4AbsoluteUrl(episodeAnchor[1]);
    const animeHref = animeAnchor ? up4AbsoluteUrl(animeAnchor[1]) : href;
    const animeTitle = animeAnchor
      ? htmlDecode(animeAnchor[2].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim()
      : "";
    const episodeText = htmlDecode(episodeAnchor[2].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    let decodedHref = href;
    try { decodedHref = decodeURIComponent(href); } catch {}
    const number = Number((episodeText.match(/(?:الحلقة|episode)\s*(\d+)/i) || decodedHref.match(/الحلقة[-\s]*(\d+)/i) || [])[1]);
    const key = (animeHref || animeTitle || href).toLowerCase().replace(/\/+$/, "");
    if (!href || !animeTitle || seenAnime.has(key)) continue;
    seenAnime.add(key);
    const image = block.match(/<img[^>]*\b(?:data-image|data-src|data-original|src)=["']([^"']+)["']/i)?.[1] || null;
    episodes.push({
      title: Number.isFinite(number) && number > 0 ? `الحلقة ${number}` : episodeText,
      href,
      image: witUpgradeImg(image),
      animeTitle,
      animeHref,
      isNew: true,
    });
  }
  const nextPage = Math.max(1, page) + 1;
  return {
    episodes,
    hasNext: new RegExp(`/episode/page/${nextPage}/?(?:["'#?]|$)`, "i").test(html),
  };
}

export async function fetchAnime4upRecentPageDirect(
  page = 1,
): Promise<{ episodes: WitHomeEpisode[]; hasNext: boolean } | null> {
  const safePage = Math.max(1, Math.floor(page));
  const url = safePage === 1 ? `${UP4_BASE}/episode/` : `${UP4_BASE}/episode/page/${safePage}/`;
  // The home feed must stay fast when Anime4up is temporarily blocked. One
  // bounded attempt is enough; see-all still has the hidden-WebView fallback.
  const html = await fetchHtml(url, UP4_BASE + "/", [10_000]);
  if (!html) return null;
  const result = parseAnime4upRecentHtml(html, safePage);
  return result.episodes.length ? result : null;
}

// The anime4up current-season catalogue, scraped directly. anime4up's main menu
// links the live season page (e.g. "ربيع 2026" → /anime-season/<slug>/), and the
// site's notion of "current" tracks the airing calendar — which disagrees with a
// device-clock season at the boundary (mid-June is still Spring on the site) — so
// read the link off the home page rather than constructing the slug. fetchHtml
// follows anime4up's home redirect (…/ → /home8/) automatically. One menu GET +
// one listing GET, both plain static HTML.
export async function fetchAnime4upSeasonListing(): Promise<
  { title: string; href: string; image: string | null; type: string | null }[] | null
> {
  // The home page used to link the current season; since 2026-11 it no longer
  // does, but /anime-season/<arabic-season>-<year>/ is still served. Try the
  // home link first (keeps working if the site re-adds it or renames the
  // slug), then the date-derived URLs: this season, then last season for the
  // first weeks after a season flips while the new page is still sparse/404.
  const home = await fetchHtml(UP4_BASE + "/", UP4_BASE + "/", [8000]);
  const linked = home?.match(/href=["'](https?:\/\/[^"']*\/anime-season\/[^"']+)["']/i)?.[1];
  const candidates = [...(linked ? [linked] : []), ...anime4upSeasonUrls(new Date())];
  for (const url of candidates) {
    const html = await fetchHtml(url, UP4_BASE + "/", [8000]);
    const cards = html ? (await listingCards(html, "up4")).map(listingSummary) : [];
    if (cards.length) return cards;
  }
  return null;
}

/** anime4up season-archive URLs for `now` and the season before it.
 * Seasons follow the anime calendar: winter=Jan–Mar, spring=Apr–Jun,
 * summer=Jul–Sep, fall=Oct–Dec; slugs are Arabic ("خريف-2026"). */
export function anime4upSeasonUrls(now: Date): string[] {
  const names = ["شتاء", "ربيع", "صيف", "خريف"];
  const q = Math.floor(now.getMonth() / 3);
  const year = now.getFullYear();
  const prevQ = (q + 3) % 4;
  const prevYear = q === 0 ? year - 1 : year;
  return [[q, year], [prevQ, prevYear]].map(([s, y]) =>
    `${UP4_BASE}/anime-season/${encodeURIComponent(`${names[s]}-${y}`)}/`);
}

/* ── anime3rb: direct static-HTML HOME (JSON-LD) ──
 *
 * Third, fully independent home source. anime3rb's Laravel home page embeds
 * schema.org JSON-LD ItemLists (latest episodes / latest added animes) with
 * clean titles, URLs and poster images — no fragile class scraping. Used only
 * when BOTH witanime and anime4up yield nothing (e.g. an ISP-level block on
 * those domains): anime3rb lives on a different domain, so a block list that
 * covers the two WordPress sources often misses it. Cards point at anime3rb
 * /titles/ and /episode/ URLs, which the detail and watch screens already
 * handle as first-class sources. */

// Recursively collect every schema.org ItemList node in a parsed JSON-LD doc.
function collectItemLists(node: any, out: any[]): void {
  if (!node || typeof node !== "object") return;
  if (node["@type"] === "ItemList" && Array.isArray(node.itemListElement)) out.push(node);
  for (const k of Object.keys(node)) collectItemLists(node[k], out);
}

// Strip the " - Anime3rb أنمي عرب" site suffix the JSON-LD names carry.
function a3rbCleanName(s: string): string {
  return (s || "").replace(/\s*[-–—]\s*Anime3rb[\s\S]*$/i, "").replace(/\s+/g, " ").trim();
}

// Fetch + parse anime3rb's home page. Laravel renders the whole payload into
// the first response, so one plain GET (with the usual WebView escalation on a
// CF challenge) is enough. Returns null on a fetch failure or when no usable
// list was found, so the caller can fall through to the next fallback.
export async function fetchAnime3rbHomeDirect(): Promise<WitHome | null> {
  const html = await fetchAnime3rbHtml(A3RB_BASE + "/", "itemListElement");
  if (!html) return null;
  const lists: any[] = [];
  const re = /<script[^>]*ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try { collectItemLists(JSON.parse(m[1]), lists); } catch {}
  }
  if (!lists.length) return null;

  // "أحدث الحلقات" carries flat episode ListItems ({position, url, name, image}).
  const epList = lists.find((l) => typeof l?.name === "string" && l.name.indexOf("الحلقات") >= 0);
  // "Latest Added Animes" wraps each entry in an `item` Movie/TVSeries object.
  const animeList = lists.find((l) => typeof l?.name === "string" && /latest added/i.test(l.name));

  const episodes: WitHomeEpisode[] = [];
  const seenEp = new Set<string>();
  for (const e of epList?.itemListElement ?? []) {
    const href = typeof e?.url === "string" ? e.url : "";
    if (!href || seenEp.has(href)) continue;
    const full = a3rbCleanName(typeof e?.name === "string" ? e.name : "");
    const numM = full.match(/الحلقة\s*(\d+)/);
    // /episode/<slug>/<n> → the anime's /titles/<slug> page.
    const slugM = href.match(/\/episode\/([^/]+)\/\d+/);
    if (!numM || !slugM) continue;
    seenEp.add(href);
    episodes.push({
      title: "الحلقة " + numM[1],
      href,
      image: typeof e?.image === "string" ? e.image : null,
      animeTitle: full.replace(/\s*الحلقة\s*\d+[\s\S]*$/, "").trim(),
      animeHref: `${A3RB_BASE}/titles/${slugM[1]}`,
      isNew: true,
    });
  }

  const animes: WitHomeAnime[] = [];
  const seenAn = new Set<string>();
  for (const e of animeList?.itemListElement ?? []) {
    const it = e?.item ?? e;
    const href = typeof it?.url === "string" ? it.url : "";
    const title = a3rbCleanName(typeof it?.name === "string" ? it.name : "");
    if (!href || !title || seenAn.has(href)) continue;
    seenAn.add(href);
    animes.push({
      title,
      href,
      image: typeof it?.image === "string" ? it.image : null,
      // The home rails filter on these exact markers ("TV"/"Movie").
      type: typeof it?.["@type"] === "string" && /movie/i.test(it["@type"]) ? "Movie" : "TV Series",
      status: null,
      description: typeof it?.description === "string" ? it.description : null,
      isNew: true,
      rating: null,
    });
  }

  if (!episodes.length && !animes.length) return null;
  // Hero: latest-added titles carry a real synopsis, so they fill the featured
  // slider better than the pinned-works episode list.
  const featured: WitHomeFeatured[] = animes.slice(0, 5).map((a) => ({
    title: a.title, href: a.href, image: a.image, description: a.description, genres: [],
  }));
  return { featured, animes, episodes };
}

// Episode number for an anime4up link. The URL slug is NOT reliable: anime4up
// uses random hash slugs (…-الحلقة-wtgjd/), so the number must come from the
// anchor's title attribute ("… الحلقة 20"). Falls back to the slug only when a
// title number is unavailable (older pages embed the number in the URL).
function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

function up4EpisodeNumber(href: string, title?: string): number | null {
  if (title) {
    const tm = title.match(/الحلقة\s*(\d+)/) || title.match(/\bepisode\s*(\d+)/i) || title.match(/\bep\s*(\d+)/i);
    if (tm) return parseInt(tm[1], 10);
  }
  if (!href) return null;
  try {
    const d = decodeURIComponent(href);
    // Only trust a URL number when it directly follows الحلقة (…-الحلقة-21-…).
    // A bare trailing -\d+ would wrongly match hash slugs, so don't use it.
    const m = d.match(/الحلقة[\s-]+(\d+)\b/);
    if (m) return parseInt(m[1], 10);
  } catch {}
  return null;
}

// Parse an anime4up anime page's episode list straight from static HTML.
export function parseUp4Episodes(
  html: string,
): { title: string; number: number; type: string; screenshot: string; href: string }[] {
  // Current pages use a real .anime-grid element; matching the old class name
  // with indexOf hit its CSS declaration and sliced away every episode card.
  const grid = /<div[^>]*class=["'][^"']*\banime-grid\b[^"']*["'][^>]*>/i.exec(html);
  if (grid?.index != null) {
    const rest = html.slice(grid.index);
    const pagination = /<(?:div|nav)[^>]*class=["'][^"']*\bpagination\b/i.exec(rest);
    html = rest.slice(0, pagination?.index);
  }
  const links: [string, string | null][] = [];
  // Match an episode anchor and grab the whole opening tag so title= (which may
  // appear before OR after href=) is in scope.
  const re = /<a\b([^>]*\bhref=["'][^"']*\/episode\/[^"']+["'][^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const tag = m[1] || "";
    const hrefM = tag.match(/\bhref=["']([^"']+)["']/i);
    if (!hrefM) continue;
    links.push([hrefM[1], tag.match(/\btitle=["']([^"']*)["']/i)?.[1] ?? null]);
  }
  return episodeRows(links);
}

async function listingEpisodes(html: string) {
  const links = await extractor()("episodes", html);
  return links ? episodeRows(links) : parseUp4Episodes(html);
}

function episodeRows(links: [string, string | null][]) {
  const out: { title: string; number: number; type: string; screenshot: string; href: string }[] = [];
  const seen = new Set<string>();
  for (const [link, rawTitle] of links) {
    let href = link.trim();
    if (!href) continue;
    href = up4AbsoluteUrl(href.indexOf("//") === 0 ? "https:" + href : href);
    if (seen.has(href)) continue;
    const title = rawTitle ?? undefined;
    // A movie's single entry carries no number ("…/episode/فيلم-<slug>/"); it
    // is episode 1 everywhere else (anime3rb /episode/<slug>/1, MAL players).
    let num = up4EpisodeNumber(href, title);
    if (num == null && /فيلم/.test(safeDecode(href) + (title || ""))) num = 1;
    if (num == null) continue;
    seen.add(href);
    out.push({ title: "الحلقة " + num, number: num, type: "", screenshot: "", href });
  }
  out.sort((a, b) => a.number - b.number);
  return out;
}

function up4PageUrl(animeUrl: string, page: number): string {
  const base = animeUrl.replace(/\/+$/, "");
  return page <= 1 ? base + "/" : `${base}/page/${page}/`;
}

function up4MaxPage(html: string): number {
  let max = 1;
  const re = /\/page\/(\d+)\//g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const v = parseInt(m[1], 10);
    if (!isNaN(v) && v > max) max = v;
  }
  return max;
}

// anime4up PAGINATES anime episode lists (newest-first, ~40 episodes per page;
// One Piece spans 25 pages), so a page-1 parse only ever sees the newest chunk.
// Episodes older than that chunk used to be unresolvable — the cross-source
// lookup found the anime page, parsed page 1, missed the episode, and anime4up
// servers NEVER showed for it no matter how often it retried. This walks the
// pagination toward the requested episode number instead: estimate the target
// page from the numbers on page 1, fetch it, and correct the estimate from
// what that page actually shows. Bounded to a handful of fetches.
export async function findUp4EpisodeAcrossPages(
  animeUrl: string,
  epNumber: number,
): Promise<string | null> {
  const html = await fetchSourceHtml(animeUrl, UP4_BASE + "/", "/episode/");
  if (!html) return null;
  const eps = await listingEpisodes(html);
  const hit = eps.find((e) => e.number === epNumber);
  if (hit) return hit.href;
  if (eps.length === 0) return null;
  const maxPage = up4MaxPage(html);
  if (maxPage <= 1) return null;
  const lo = eps[0].number;
  const hi = eps[eps.length - 1].number;
  const perPage = Math.max(eps.length, 1);
  // Episode within page 1's range but absent → a numbering gap (special /
  // movie), not a pagination miss; other pages won't have it either.
  if (epNumber >= lo && epNumber <= hi) return null;
  // First estimate. Direction-agnostic: newest-first lists put older episodes
  // on higher pages (epNumber < lo), oldest-first the reverse — the correction
  // loop below converges either way because it re-reads each page's range.
  const clamp = (p: number) => Math.min(Math.max(p, 2), maxPage);
  let page = clamp(
    1 + Math.ceil((epNumber < lo ? lo - epNumber : epNumber - hi) / perPage),
  );
  const visited = new Set<number>([1]);
  for (let i = 0; i < 5; i++) {
    if (visited.has(page)) break;
    visited.add(page);
    const ph = await fetchSourceHtml(up4PageUrl(animeUrl, page), UP4_BASE + "/", "/episode/");
    if (!ph) return null;
    const pe = await listingEpisodes(ph);
    if (pe.length === 0) return null;
    const phit = pe.find((e) => e.number === epNumber);
    if (phit) return phit.href;
    const plo = pe[0].number;
    const phi = pe[pe.length - 1].number;
    // Within this page's range but missing → a numbering gap, stop.
    if (epNumber >= plo && epNumber <= phi) return null;
    // Derive the sort order by comparing this page's numbers to page 1's:
    // anime4up lists newest-first (numbers DECREASE as the page increases),
    // but derive it rather than assume so an ordering flip can't strand us.
    const numbersDecreaseWithPage = phi < lo;
    const distance = epNumber < plo ? plo - epNumber : epNumber - phi;
    const step = Math.max(1, Math.ceil(distance / perPage));
    const needLowerNumbers = epNumber < plo;
    page = clamp(needLowerNumbers === numbersDecreaseWithPage ? page + step : page - step);
  }
  return null;
}

// Read anime4up's server list straight from the episode page HTML. anime4up
// serves every server as a <li data-watch="EMBED_URL"><a>NAME</a></li> in the
// initial response, so a single GET returns all servers fast and reliably —
// the WebView render trips anime4up's ad redirects / JS gates and frequently
// comes back empty.
export function parseUp4Servers(html: string): RawServer[] {
  // Constrain to the #episode-servers list when present to avoid menu/li noise.
  let scope = html;
  const segStart = html.indexOf('id="episode-servers"');
  if (segStart >= 0) {
    const segEnd = html.indexOf("</ul>", segStart);
    if (segEnd > segStart) scope = html.slice(segStart, segEnd);
  }
  const out: RawServer[] = [];
  const seen = new Set<string>();
  const re = /<li[^>]*\sdata-watch=["']([^"']+)["'][^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(scope))) {
    // Raw attribute text: "&amp;" must become "&" or multi-param embeds (vk's
    // oid/id/hash) reach the provider as "amp;id" and resolve to nothing.
    const src = normalizeEmbedUrl((m[1] || "").replace(/&amp;/g, "&").trim());
    if (!src || src.indexOf("http") !== 0 || seen.has(src)) continue;
    if (/google|facebook|pyppo|popads|disqus/.test(src) && !/\/\/(?:drive|docs)\.google\.com\//.test(src)) continue;
    try {
      const h = new URL(src).hostname.toLowerCase();
      if (!h || h === "undefined" || h === "null" || h.indexOf(".") < 0) continue;
    } catch { continue; }
    seen.add(src);
    const name = (m[2] || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim() || `Server ${out.length + 1}`;
    out.push({ id: String(out.length), name, iframeUrl: src, provider: classifyProviderWithName(src, name) });
  }
  return out;
}

/* ── anime4up hashed servers (2026-11-29) ──
 * anime4up stopped putting embed URLs in data-watch. Each <li> now carries an
 * opaque 64-hex server id, and the page's own player resolves it with
 *   POST <episode page>?a4sl_media=1   body: ep=<episodeId>&kind=watch&id=<hex>
 * → {"play":"https://<embed>"}. The endpoint checks Origin against the site's
 * CURRENT host (now a rotating *.shop domain that w1.anime4up.rest 307s to);
 * the old host's origin gets {"message":"Origin not allowed"}. No cookies are
 * needed, so it works from a plain fetch. */
export type Up4HashedEntry = { token: string; name: string; quality: string };

/** Hashed `<li data-watch="<64 hex>">` entries with their display names. */
export function parseUp4HashedEntries(html: string): Up4HashedEntry[] {
  let scope = html;
  const segStart = html.indexOf('id="episode-servers"');
  if (segStart >= 0) {
    const segEnd = html.indexOf("</ul>", segStart);
    if (segEnd > segStart) scope = html.slice(segStart, segEnd);
  }
  const out: Up4HashedEntry[] = [];
  const seen = new Set<string>();
  const re = /<li[^>]*\sdata-watch=["']([a-f0-9]{64})["'][^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(scope))) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    // Prefer the dedicated name element; the <a> also holds a quality badge
    // and a "featured" star label.
    const named = m[2].match(/watch-server-name[^>]*>([^<]+)</i)?.[1];
    const name = htmlDecode((named ?? m[2].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim()) || `Server ${out.length + 1}`;
    // Quality badge: "FHD" / "HD" / "SD" or "متعدد الجودات" (multiple qualities).
    const quality = htmlDecode(m[2].match(/class=["'][^"']*\bquality\b[^"']*["'][^>]*>([^<]*)</i)?.[1] ?? "").replace(/\s+/g, " ").trim();
    out.push({ token: m[1], name, quality });
  }
  return out;
}

/** The numeric episode id the player sends as `ep` (`const episodeId = 157259;`). */
export function parseUp4EpisodeId(html: string): string | null {
  return html.match(/\bepisodeId\s*=\s*["']?(\d+)/)?.[1] ?? null;
}

/** The site's live origin, read from its own theme/core asset URLs — the
 * canonical link and server tabs still say w1.anime4up.rest, which the
 * resolve endpoint rejects as an Origin. */
export function parseUp4LiveOrigin(html: string, fallbackUrl: string): string {
  const asset = html.match(/(https:\/\/[a-z0-9.-]+)\/wp-(?:includes|content\/themes)\//i)?.[1];
  if (asset) return asset;
  try { return new URL(fallbackUrl).origin; } catch { return UP4_BASE; }
}

/** Bracketed quality tag appended to the server name — qualityScore() and the
 * watch screen's FHD/HD/SD badge read it from the name, exactly like the old
 * "anime4up1 [FHD]" labels. "متعدد الجودات" (multiple qualities) depends on
 * the host, verified 2026-11-29: anime4up's own HLS players and megamax carry
 * a 1080p rendition (we play the top one) → FHD; on single-file hosts it is
 * the middle copy (vik1ngfile sizes: SD 141 MB < multi 227 MB < FHD 580 MB)
 * → HD. Unknown text → no tag. */
export function up4QualityTag(quality: string, provider: string): string {
  const q = quality.trim();
  if (/^(?:fhd|full\s*hd|1080p?)$/i.test(q)) return "FHD";
  if (/^(?:hd|720p?)$/i.test(q)) return "HD";
  if (/^(?:sd|480p?|360p?)$/i.test(q)) return "SD";
  if (/متعدد|multi/i.test(q)) return provider === "anime4upcdn" || provider === "share4max" ? "FHD" : "HD";
  return "";
}

// 8 parallel POSTs measured live without a single 429; 4 took 3-8s for 16 ids.
const UP4_RESOLVE_WORKERS = 8;
async function resolveUp4HashedServers(html: string, episodeUrl: string): Promise<RawServer[]> {
  const entries = parseUp4HashedEntries(html);
  const epId = parseUp4EpisodeId(html);
  if (!entries.length || !epId) return [];
  const origin = parseUp4LiveOrigin(html, episodeUrl);
  let pageUrl: string;
  try {
    const u = new URL(episodeUrl);
    pageUrl = origin + u.pathname;
  } catch { return []; }
  const resolveOne = async (entry: Up4HashedEntry): Promise<string | null> => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${pageUrl}?a4sl_media=1`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: origin,
          Referer: pageUrl,
        },
        body: `ep=${encodeURIComponent(epId)}&kind=watch&id=${entry.token}`,
      });
      if (!res.ok) return null;
      const play = (JSON.parse(await res.text()) as { play?: unknown })?.play;
      return typeof play === "string" && /^https?:\/\//i.test(play) ? play : null;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };
  // Small worker pool: 16 servers in parallel bursts would invite a 429, one
  // at a time adds seconds before the list shows.
  const urls: (string | null)[] = new Array(entries.length).fill(null);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(UP4_RESOLVE_WORKERS, entries.length) }, async () => {
    while (next < entries.length) {
      const i = next++;
      urls[i] = await resolveOne(entries[i]);
    }
  }));
  const out: RawServer[] = [];
  const seen = new Set<string>();
  entries.forEach((entry, i) => {
    const raw = urls[i];
    if (!raw) return;
    const src = normalizeEmbedUrl(raw);
    if (!src || seen.has(src)) return;
    seen.add(src);
    const provider = classifyProviderWithName(src, entry.name);
    const tag = up4QualityTag(entry.quality, provider);
    const name = tag ? `${entry.name} [${tag}]` : entry.name;
    out.push({ id: String(out.length), name, iframeUrl: src, provider });
  });
  return out;
}

// Full episode-page parse (servers + display titles) from a single static GET.
// Used when the episode is an anime4up URL: the WebView render takes many
// seconds and frequently trips anime4up's ad gates, while the static HTML
// reliably carries the entire server list — so this path shows servers
// near-instantly. Returns null when the fetch fails or no servers parse, in
// which case the caller falls back to the WebView scrape.
export async function scrapeAnime4upEpisodePageDirect(
  episodeUrl: string,
): Promise<{ servers: RawServer[]; episodeTitle: string; animeTitle: string } | null> {
  const html = await fetchHtml(episodeUrl, UP4_BASE + "/", [8000]);
  if (!html) return null;
  let servers = parseUp4Servers(html);
  // Current anime4up layout: hashed ids resolved one POST each (see above).
  if (servers.length === 0) servers = await resolveUp4HashedServers(html, episodeUrl);
  if (servers.length === 0) return null;
  const { episodeTitle, animeTitle } = parseAnime4upEpisodeTitles(html);
  return { servers, episodeTitle, animeTitle };
}

export function parseAnime4upEpisodeTitles(html: string): { episodeTitle: string; animeTitle: string } {
  const raw = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "";
  const pageTitle = htmlDecode(raw.replace(/<[^>]+>/g, ""))
    .split(/\s*[|–—]\s*(?:anime4up|أنمي فور أب).*/i)[0]
    .trim();
  const number = (pageTitle.match(/(?:الحلقة|episode)\s*(\d+)/i) || [])[1];
  const animeTitle = pageTitle
    .replace(/^\s*(?:مشاهدة|تحميل)?\s*(?:انمي|أنمي|انيمي)\s+/i, "")
    .replace(/\s+(?:الحلقة|episode)\s*\d+.*$/i, "")
    .trim();
  return {
    episodeTitle: number ? `الحلقة ${number}` : pageTitle,
    animeTitle: /روابط\s+تحميل\s+الحلقة/i.test(animeTitle) ? "" : animeTitle,
  };
}

/* ── witanime direct server decode ── */
// witanime no longer ships plain server iframes. Each episode page carries an
// obfuscated registry — `_zX` = a base64 JSON array of reversed+base64 embed
// URLs, `_zK` = per-server decode config — that the site's gh100.js
// `renderModuleContent()` decodes on click. The WebView scrape depends on those
// clicks firing past witanime's Cloudflare gate and frequently comes back empty
// → "no servers". Decode the registry straight from the static HTML instead
// (mirrors the anime4up direct path). Ported 1:1 from gh100.js.
// ponytail: FRAMEWORK_HASH is hardcoded in gh100.js and only yonaplay embeds
// need it; if witanime rotates it, re-read gh100.js.
const WIT_FRAMEWORK_HASH = "23a97133-caf3-4eb4-9466-93d0a4ff8198";

// base64 → binary (latin1) string. Hand-rolled because atob/Buffer aren't
// reliably present in the RN runtime (same reason profile.ts hand-rolls it).
// Matches atob() output for witanime's registry (verified on live pages).
function b64ToBinary(b64: string): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup: Record<string, number> = {};
  for (let i = 0; i < chars.length; i++) lookup[chars[i]] = i;
  const clean = String(b64).replace(/[^A-Za-z0-9+/]/g, "");
  let out = "";
  for (let i = 0; i < clean.length; i += 4) {
    const e1 = lookup[clean[i]], e2 = lookup[clean[i + 1]];
    const e3 = lookup[clean[i + 2]], e4 = lookup[clean[i + 3]];
    if (e1 === undefined || e2 === undefined) break;
    out += String.fromCharCode((e1 << 2) | (e2 >> 4));
    if (e3 !== undefined) out += String.fromCharCode(((e2 & 15) << 4) | (e3 >> 2));
    if (e4 !== undefined) out += String.fromCharCode(((e3 & 3) << 6) | e4);
  }
  return out;
}

function witDecodeServer(res: string, cfg: { d?: number[]; k?: string }): string | null {
  try {
    if (!res || !cfg || !Array.isArray(cfg.d) || !cfg.k) return null;
    const s = res.split("").reverse().join("").replace(/[^A-Za-z0-9+/=]/g, "");
    const off = cfg.d[parseInt(b64ToBinary(cfg.k), 10)];
    if (off == null || off < 0) return null;
    const decoded = b64ToBinary(s);
    let out = decoded.slice(0, decoded.length - off);
    if (/^https:\/\/yonaplay\.net\/embed\.php\?id=\d+$/.test(out)) out += "&apiKey=" + WIT_FRAMEWORK_HASH;
    return out;
  } catch { return null; }
}

export function parseWitServers(html: string): RawServer[] {
  const zx = html.match(/_zX\s*=\s*"([^"]+)"/) || html.match(/_zH\s*=\s*"([^"]+)"/);
  const zk = html.match(/_zK\s*=\s*"([^"]+)"/) || html.match(/_zW\s*=\s*"([^"]+)"/);
  if (!zx || !zk) return [];
  let reg: string[], cfg: { d?: number[]; k?: string }[];
  try {
    reg = JSON.parse(b64ToBinary(zx[1]));
    cfg = JSON.parse(b64ToBinary(zk[1]));
  } catch { return []; }
  if (!Array.isArray(reg) || !Array.isArray(cfg)) return [];
  // Server labels sit in <span class="ser"> in data-server-id (= registry) order.
  const names: string[] = [];
  const nre = /<span[^>]*class=["']ser["'][^>]*>([\s\S]*?)<\/span>/gi;
  let nm: RegExpExecArray | null;
  while ((nm = nre.exec(html))) names.push(nm[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
  const out: RawServer[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < reg.length; i++) {
    const url = witDecodeServer(reg[i], cfg[i]);
    if (!url || url.indexOf("http") !== 0 || seen.has(url)) continue;
    if (/google|facebook|pyppo|popads|disqus/.test(url) && !/\/\/(?:drive|docs)\.google\.com\//.test(url)) continue;
    try {
      const h = new URL(url).hostname.toLowerCase();
      if (!h || h === "undefined" || h === "null" || h.indexOf(".") < 0) continue;
    } catch { continue; }
    seen.add(url);
    out.push({ id: String(out.length), name: names[i] || `Server ${out.length + 1}`, iframeUrl: normalizeEmbedUrl(url), provider: classifyProvider(url) });
  }
  return out;
}

type WitPlayerEntry = { quality: string; label: string; token: string };

export function parseWitPlayerConfig(html: string, episodeUrl: string): { sourcesUrl: string; csrf: string } | null {
  const source = html.match(/sourcesUrl:\s*'([^']+)'/i)?.[1]?.replace(/\\\//g, "/");
  const csrf = html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i)?.[1];
  if (!source || !csrf) return null;
  try { return { sourcesUrl: new URL(source, episodeUrl).toString(), csrf: htmlDecode(csrf) }; }
  catch { return null; }
}

export function parseWitManifestEntries(manifest: any): WitPlayerEntry[] {
  const entries: WitPlayerEntry[] = [];
  const seen = new Set<string>();
  for (const [quality, group] of Object.entries(manifest?.players || {})) {
    if (!Array.isArray(group)) continue;
    for (const raw of group as any[]) {
      const label = String(raw?.label || "witanime").toLowerCase();
      const token = String(raw?.token || "");
      if (seen.has(label) || !/^[a-f0-9]{64}$/i.test(token)) continue;
      seen.add(label);
      entries.push({ quality, label, token });
    }
  }
  const rank = (label: string) => label.includes("hgcloud") ? 0 : label.includes("videa") ? 1 : label.includes("mp4upload") ? 2 : 3;
  return entries.sort((a, b) => rank(a.label) - rank(b.label));
}

export function parseWitGateTarget(
  location: string | null | undefined,
  body: string,
  responseUrl: string,
  gateUrl: string,
): string | null {
  const candidates = [
    location || "",
    body.match(/http-equiv=["']refresh["'][^>]+content=["'][^"']*url=['"]?([^'"\s>]+)/i)?.[1] || "",
    body.match(/<a[^>]+href=["']([^"']+)["']/i)?.[1] || "",
    responseUrl,
  ];
  for (const raw of candidates) {
    try {
      const url = new URL(htmlDecode(raw), gateUrl).toString();
      if (/^https?:\/\//i.test(url) && url.replace(/\/+$/, "") !== gateUrl.replace(/\/+$/, "")) return normalizeEmbedUrl(url);
    } catch {}
  }
  return null;
}

async function fetchWitPlayerResponse(url: string, init: RequestInit, timeoutMs = 12000): Promise<{ response: Response; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, credentials: "include" });
    return { response, text: await response.text() };
  } finally {
    clearTimeout(timer);
  }
}

function witSessionCookie(response: Response): string {
  const values: string[] = [];
  const getSetCookie = (response.headers as any).getSetCookie;
  if (typeof getSetCookie === "function") values.push(...getSetCookie.call(response.headers));
  else {
    const combined = response.headers.get("set-cookie");
    if (combined) values.push(combined);
  }
  const pairs: string[] = [];
  for (const value of values) {
    for (const match of value.matchAll(/(?:^|,\s*)(XSRF-TOKEN|[A-Za-z0-9_-]*session)=([^;,]+)/gi)) {
      pairs.push(`${match[1]}=${match[2]}`);
    }
  }
  return pairs.join("; ");
}

// WitAnime 429s an IP for minutes once it sees a burst. The hidden WebView
// shares that IP, so falling back to it after a 429 only sat there for its 30s
// timeout (device logs: "webview:witanime timeout" right after "http" fails)
// while sending more requests that extend the ban. Remember the 429 briefly:
// callers skip the WebView/retries and let anime3rb/anime4up fill the list.
let witRateLimitedUntil = 0;
export function noteWitRateLimit(status: number, retryAfter?: string | null): void {
  if (status !== 429) return;
  const hinted = retryAfterMs(retryAfter ?? null, 5 * 60_000);
  witRateLimitedUntil = Date.now() + Math.max(hinted, 60_000);
}
export function isWitRateLimited(): boolean {
  return Date.now() < witRateLimitedUntil;
}

// WitAnime's player endpoints answer only requests that look like Chrome's own:
// without client hints + fetch metadata, /sources returns 404 and every gate
// 404s, so the fast path silently fell back to the slow WebView scrape (whose
// gates often stayed embeds). Verified live 2026-10-21: these headers alone
// turn both into 200/302.
const WIT_CLIENT_HINTS = {
  "Sec-CH-UA": `"Chromium";v="${BROWSER_UA.match(/Chrome\/(\d+)/)?.[1] || "120"}", "Not_A Brand";v="24"`,
  "Sec-CH-UA-Mobile": "?1",
  "Sec-CH-UA-Platform": '"Android"',
  "Accept-Language": "ar,en;q=0.9",
};

async function resolveWitManifestServers(
  html: string,
  episodeUrl: string,
  cookie: string,
  onServer?: (servers: RawServer[]) => void,
): Promise<RawServer[]> {
  const config = parseWitPlayerConfig(html, episodeUrl);
  if (!config) return [];
  const origin = new URL(episodeUrl).origin;
  const headers = {
    ...WIT_CLIENT_HINTS,
    Accept: "application/json",
    "X-CSRF-TOKEN": config.csrf,
    "Sec-Fetch-Site": "same-origin",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    Referer: episodeUrl,
    Origin: origin,
    "User-Agent": BROWSER_UA,
    ...(cookie ? { Cookie: cookie } : {}),
  };
  // Gates are iframe navigations under referrerpolicy=no-referrer (same
  // identity as lib/scraper/witGate.ts, minus the WebView's X-Requested-With).
  const gateHeaders = {
    ...WIT_CLIENT_HINTS,
    "User-Agent": BROWSER_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Sec-Fetch-Dest": "iframe",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "same-origin",
    "Upgrade-Insecure-Requests": "1",
    ...(cookie ? { Cookie: cookie } : {}),
  };
  const manifestResponse = await fetchWitPlayerResponse(config.sourcesUrl, { method: "POST", headers });
  if (!manifestResponse.response.ok) return [];
  const entries = parseWitManifestEntries(JSON.parse(manifestResponse.text));
  // WitAnime rate-limits bursts: parallel stream-source/gate calls measured
  // live as 429s that silently dropped 1-3 of the mirrors. Walk the entries one
  // at a time (like the site's own player) and retry a 429 after a pause.
  const call = async (url: string, init: RequestInit) => {
    for (let attempt = 0; ; attempt++) {
      const got = await fetchWitPlayerResponse(url, init).catch(() => null);
      if (got?.response.status === 429 && attempt >= 1) noteWitRateLimit(429, got.response.headers.get("retry-after"));
      if (got?.response.status !== 429 || attempt >= 1) return got;
      await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
    }
  };
  const resolved: (RawServer | null)[] = [];
  for (const [index, entry] of entries.entries()) {
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, 400));
    const ready = await call(`${origin}/watch/stream-source/${entry.token}`, { method: "POST", headers });
    if (!ready?.response.ok) { resolved.push(null); continue; }
    const gateUrl = `${origin}/watch/stream-gate/${entry.token}`;
    let target: string | null = null;
    const gate = await call(gateUrl, { method: "GET", headers: gateHeaders, redirect: "manual" });
    if (gate && gate.response.status < 400) {
      target = parseWitGateTarget(gate.response.headers.get("location"), gate.text, gate.response.url, gateUrl);
    }
    // Some React Native networking versions ignore/manual-hide redirects.
    // A normal follow still exposes the final provider URL on Response.url.
    if (!target && (!gate || gate.response.status < 400)) {
      const followed = await call(gateUrl, { method: "GET", headers: gateHeaders, redirect: "follow" });
      if (followed) target = parseWitGateTarget(null, "", followed.response.url, gateUrl);
    }
    // A rejected gate bounces back to WitAnime itself — that is not a server.
    if (!target || new URL(target).origin === origin) { resolved.push(null); continue; }
    const server: RawServer = {
      id: entry.token,
      name: `${entry.label} ${entry.quality}`.trim(),
      iframeUrl: target,
      provider: classifyProvider(target),
    };
    resolved.push(server);
    // The walk is deliberately serial (WitAnime 429s bursts), ~2-3s per entry.
    // Hand each server out as soon as it resolves so the picker shows the
    // first one in seconds instead of after the whole walk.
    if (onServer) {
      try {
        onServer(resolved.filter((r, i): r is RawServer =>
          !!r && resolved.findIndex((o) => o?.iframeUrl === r.iframeUrl) === i));
      } catch {}
    }
  }
  const servers: RawServer[] = [];
  for (const server of resolved) {
    if (!server || servers.some((existing) => existing.iframeUrl === server.iframeUrl)) continue;
    servers.push(server);
  }
  return servers;
}

// Full witanime episode-page parse (servers + display titles) from one static
// GET plus the site's current same-session manifest/gate handshake. Returns
// real provider embed URLs (not /stream-gate placeholders), so the existing
// provider extractors can feed the native player.
export async function scrapeWitanimeEpisodePageDirect(
  episodeUrl: string,
  onProgress?: () => void,
  onServers?: (servers: RawServer[]) => void,
): Promise<{ servers: RawServer[]; episodeTitle: string; animeTitle: string } | null> {
  if (isWitRateLimited()) return null;
  const base = await getWitBase();
  const resolvedEpisodeUrl = rewriteWitUrl(episodeUrl, base);
  const page = await fetchWitPlayerResponse(resolvedEpisodeUrl, {
    method: "GET",
    headers: {
      ...WIT_CLIENT_HINTS,
      "User-Agent": BROWSER_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
      Referer: base + "/",
    },
  }).catch(() => null);
  if (page?.response.status === 429) {
    noteWitRateLimit(429, page.response.headers.get("retry-after"));
    return null;
  }
  const html = page?.response.ok && !looksLikeCfChallenge(page.text) ? page.text : await fetchHtml(resolvedEpisodeUrl, base + "/");
  if (!html) return null;
  // Page in hand: the manifest walk below is progressing, not hanging.
  onProgress?.();
  const servers = parseWitServers(html);
  if (servers.length === 0) servers.push(...await resolveWitManifestServers(html, resolvedEpisodeUrl, page ? witSessionCookie(page.response) : "", onServers));
  if (servers.length === 0) return null;
  const deent = (s: string) =>
    s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
  // Titles: the watch page's <h1> is the ANIME name (current layout, e.g.
  // "BLACK TORCH") while the episode label sits in a sibling span and in the
  // JSON-LD TVEpisode. Reading the h1 alone made episodeTitle === animeTitle,
  // so the player header and the Continue-watching card showed the anime name
  // twice and no "الحلقة N" anywhere.
  let episodeTitle = "";
  let animeTitle = "";
  for (const block of html.match(/<script[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) || []) {
    if (!/TVEpisode/i.test(block)) continue;
    try {
      const json = JSON.parse(block.replace(/^[^>]*>/, "").replace(/<\/script>$/i, ""));
      if (json?.["@type"] !== "TVEpisode") continue;
      if (json.name) episodeTitle = deent(String(json.name));
      if (json.partOfSeries?.name) animeTitle = deent(String(json.partOfSeries.name));
      break;
    } catch {}
  }
  const h1 = html.match(/<main[\s\S]*?<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || "";
  const h1Text = h1 ? deent(h1.replace(/<[^>]+>/g, "")) : "";
  if (!animeTitle && h1Text) animeTitle = h1Text;
  if (!episodeTitle && h1Text) {
    const label = h1Text.match(/(?:الحلقة|الحلقه)\s*\d+|فيلم/);
    if (label) {
      episodeTitle = label[0];
      animeTitle = h1Text.replace(label[0], "").replace(/[-–—:]\s*$/, "").trim() || animeTitle;
    }
  }
  if (!episodeTitle) {
    const span = html.match(/<h1[^>]*>[\s\S]*?<\/h1>[\s\S]{0,600}?<(?:span|div)[^>]*>([^<]*(?:الحلقة|الحلقه|فيلم)[^<]*)<\/(?:span|div)>/i);
    if (span) episodeTitle = deent(span[1]);
  }
  if (!episodeTitle) {
    let decodedUrl = episodeUrl;
    try { decodedUrl = decodeURIComponent(episodeUrl); } catch {}
    const num = decodedUrl.match(/الحلقة[\s_-]*(\d+)/) || decodedUrl.match(/\/watch\/[^/]+\/(\d+)(?:\/|$)/i);
    if (num) episodeTitle = `الحلقة ${num[1]}`;
  }
  // Never let the two fields collapse to the same string (the old bug).
  if (episodeTitle && animeTitle && episodeTitle === animeTitle) episodeTitle = "";
  return { servers, episodeTitle, animeTitle };
}

/* ── anime3rb (third server source) ── */
// anime3rb serves its pages statically (Laravel/Livewire — the full payload
// is in the initial HTML) and uses PREDICTABLE URLs: /titles/<slug> for the
// anime page and /episode/<slug>/<number> for episodes, with clean
// Str::slug-style slugs ("Dr. Stone: Science Future Part 3" →
// dr-stone-science-future-part-3). So the whole resolution chain is: derive
// candidate slugs from the title → probe /titles/<slug> (a miss is a fast
// 404) → construct the episode URL directly. /search sits behind a Cloudflare
// managed challenge, so free-text search is replaced by sitemap catalog
// matching (below) — never the challenge-gated endpoint.

function a3rbSlugify(s: string): string {
  return (s || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // strip diacritics (é → e)
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function a3rbOrdinal(n: number): string {
  return n === 1 ? "1st" : n === 2 ? "2nd" : n === 3 ? "3rd" : `${n}th`;
}

// Candidate slugs for a title, most-specific first. anime3rb's season naming
// is inconsistent ("kanojo-okarishimasu-5th-season" but "dorohedoro-season-2"),
// so when the title carries a season marker we emit every common shape. The
// bare base name is only probed for season 1 — matching season 1's page for a
// later season would resolve to the WRONG episodes (numbering restarts).
// Parenthesized alternative names get their own variant set: witanime often
// appends the romaji original in parens ("Blades of the Guardians Season 2
// (Biao Ren 2)") and anime3rb may index the anime ONLY under that name.
// `full` = the slug is an EXACT, complete slugification of the whole title (or a
// whole parenthesized alt name) — not a colon-split / season / truncation form.
// An exact full slug landing on a live page is a confident match on its own
// (anime3rb slugs are unique, so there's nothing to collide with), so the caller
// can accept it WITHOUT the og:title language-match guard — which is what lets a
// cross-language title resolve (English "one piece" → anime3rb's Arabic-og:title
// /titles/one-piece page). Reduced forms keep the strict guard since a truncated
// slug ("kanojo" for "Kanojo, Okarishimasu") could land on a different anime.
function a3rbSlugVariants(title: string): { slug: string; full: boolean }[] {
  const out: { slug: string; full: boolean }[] = [];
  const add = (s: string, full: boolean) => {
    const v = a3rbSlugify(s);
    if (v && !out.some((o) => o.slug === v)) out.push({ slug: v, full });
  };
  const forms: string[] = [title];
  const reParen = /[\(\[]([^\)\]]+)[\)\]]/g;
  let pm: RegExpExecArray | null;
  while ((pm = reParen.exec(title))) { const p = pm[1].trim(); if (p) forms.push(p); }
  for (const form of forms) {
    const cleaned = form
      .replace(/[\(\[][^\)\]]*[\)\]]/g, " ")
      // Episode markers leak into titles derived from episode pages/URLs
      // ("… الحلقة 11", "… Episode 11") — and a percent-encoded الحلقة arrives
      // as "%D8%A7%D9%84… 11" junk. Strip all of it or every slug guess 404s.
      .replace(/الحلقة\s*\d+.*$/, " ")
      .replace(/\bepisodes?\s*\d+.*$/i, " ")
      .replace(/(?:%[0-9a-f]{2})+[\s\d]*$/gi, " ") // trailing junk drags its episode number along
      .replace(/(?:%[0-9a-f]{2})+/gi, " ")
      .replace(/\s+/g, " ").trim();
    // Exact, complete slugifications of the full form — confident on existence.
    add(cleaned, true);
    // Laravel's Str::slug DROPS a colon that touches both words instead of
    // dashing it: "Re:Zero kara…" lives at rezero-kara-…, not re-zero-kara-….
    add(cleaned.replace(/(\S)[:：](\S)/g, "$1$2"), true);
    // Dotted acronyms slugify letter-by-letter ("A.I.C.O." → a-i-c-o) but
    // anime3rb collapses them ("aico-incarnation"). Strip the dots inside any
    // run of single letters so the collapsed slug ("aico") is also probed.
    const collapsedAcr = cleaned.replace(/\b[a-z](?:\.[a-z]){1,}\.?/gi, (m) => m.replace(/\./g, ""));
    if (collapsedAcr !== cleaned) add(collapsedAcr, true);
    // Reduced / truncated forms — keep the strict title-score guard.
    add(cleaned.split(/\s*[:：]\s*/)[0], false);
    const seasonM =
      cleaned.match(/\b(\d+)(?:st|nd|rd|th)\s+season\b/i) ||
      cleaned.match(/\bseason\s+(\d+)\b/i) ||
      cleaned.match(/\bpart\s+(\d+)\b/i);
    if (seasonM) {
      const n = parseInt(seasonM[1], 10);
      const base = cleaned
        .replace(/\b(?:the\s+)?(?:\d+(?:st|nd|rd|th)\s+season|season\s+\d+|part\s+\d+)\b/i, " ")
        .replace(/\s+/g, " ").trim();
      if (base && !isNaN(n)) {
        add(`${base} ${a3rbOrdinal(n)} season`, false);
        add(`${base} season ${n}`, false);
        add(`${base} part ${n}`, false);
        add(`${base} ${n}`, false);
        if (n === 1) add(base, false);
      }
    }
  }
  return out.slice(0, 12);
}

// Probe /titles/<slug> and verify the page's own title actually matches the
// wanted anime (same >=34 threshold as the other cross-source matchers) so a
// coincidental slug can't hijack the match. Returns the page URL or null.
// `relaxed` skips the title-score guard for an exact full-title slug (see
// a3rbSlugVariants): the page exists, the slug is unique, so it IS the anime —
// even when its og:title is in a different language than the query.

// What the caller knows about the wanted anime beyond its name (AniList).
// Used to reject a same-name page from the WRONG franchise entry — an old
// film vs a new TV remake share the base name ("koukaku-kidoutai" 1995 vs
// "koukaku-kidoutai-tv" 2026), which title scoring alone can't tell apart.
export type A3rbWant = { year: number | null; isMovie: boolean | null } | null;

// anime3rb's SEO meta description ends with the airing season + year
// ("…أنميات خريف 1995" film, "…أنميات صيف 2026" series) and its og:title
// opens with the format word ("فيلم …" film, "أنمي …" series). Both are in
// <head>, so the first chunk of HTML is enough. Missing markers yield nulls
// (no rejection).
export function a3rbPageYearType(html: string): { year: number | null; isMovie: boolean | null } {
  const head = html.slice(0, 12000);
  const ym = head.match(/(?:أنميات\s+\S+|عام|سنة)\s+((?:19|20)\d{2})/);
  const tm =
    head.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
    head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const og = tm ? tm[1].replace(/^\s+/, "") : "";
  const isMovie = /^فيلم\s/.test(og) ? true : (/^(?:أنمي|انمي)\s/.test(og) ? false : null);
  return { year: ym ? parseInt(ym[1], 10) : null, isMovie };
}

// Reject a page when the caller's known year/format contradicts it. A ±1-year
// tolerance absorbs premiere-year boundary cases (a show listed 2025 on one
// side and 2026 on the other); franchise entries are years apart, so the
// tolerance never saves a wrong one. Only the series→film direction is checked
// for format (the reported bug: a new TV series resolving to the old film).
export function a3rbWantRejects(want: A3rbWant, html: string): boolean {
  if (!want) return false;
  const pt = a3rbPageYearType(html);
  if (want.year != null && pt.year != null && Math.abs(pt.year - want.year) > 1) return true;
  if (want.isMovie === false && pt.isMovie === true) return true;
  return false;
}

async function probeA3rbTitlePage(slug: string, title: string, relaxed = false, want: A3rbWant = null): Promise<string | null> {
  const url = `${A3RB_BASE}/titles/${slug}`;
  const html = await fetchAnime3rbHtml(url, "og:title");
  if (!html) return null; // 404 / fetch failure
  if (a3rbWantRejects(want, html)) return null; // same base name, wrong franchise entry
  if (relaxed) return url; // exact full slug on a live page — confident match
  const tm =
    html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  // anime3rb's og:title now uses a plain hyphen separator
  // ("<name> مترجم - Anime3rb أنمي عرب"), so the strip must include "-" (as the
  // sibling scrapeAnime3rbTitlePage already does) — otherwise the match score is
  // computed against the trailing "Anime3rb أنمي عرب" junk.
  const got = tm ? tm[1].replace(/\s*[|–-]\s*Anime3rb.*$/i, "").trim() : slug.replace(/-+/g, " ");
  return tm_score(title, got) >= 34 ? url : null;
}

// Probe /titles/<slug> for each candidate slug shape derived from the title.
export async function searchAnime3rbDirect(title: string, want: A3rbWant = null): Promise<string | null> {
  if (!title) return null;
  for (const { slug, full } of a3rbSlugVariants(title)) {
    const url = await probeA3rbTitlePage(slug, title, full, want);
    if (url) return url;
  }
  return null;
}

// The EXACT, complete slug guesses for a title (the `full` variants only). The
// watch path uses these to build an episode URL DIRECTLY and skip a separate
// title-page fetch — the episode page itself proves the slug. Reduced/season
// variants are intentionally excluded here (they could land on a different
// anime, which only the title-score guard catches).
export function anime3rbExactSlugs(title: string): string[] {
  return a3rbSlugVariants(title).filter((v) => v.full).map((v) => v.slug);
}

/* ── anime3rb catalog (sitemap) matching ── */
// /search sits behind a Cloudflare managed challenge, so free-text search is
// effectively dead. But anime3rb publishes a daily titles sitemap (~6300
// slugs, one plain GET, no Cloudflare) — fuzzy-matching the wanted title
// against the whole catalog finds anime whose slug can't be guessed from the
// witanime title: different romanization (Re:Zero → rezero-…), an anime
// indexed only under its alternative name, or a shortened witanime title
// ("Yuusha no Rokkotsu de" lives at megami-isekai-tensei-…-ore-yuusha-no-rokkotsu-de).
let a3rbCatalog: { slugs: string[]; ts: number } | null = null;
const A3RB_CATALOG_TTL = 6 * 60 * 60 * 1000;

// The catalog is a 2.6 MB sitemap that used to be downloaded on every app
// launch before anime3rb search could run — slow on mobile data, and when the
// big transfer dropped mid-body the search silently got no anime3rb results.
// Keep the slug list (~170 KB) on device; a stale copy answers immediately
// while a background download refreshes it.
const A3RB_CATALOG_KEY = "@a3rb_catalog_v1";
const A3RB_CATALOG_MAX_STALE = 7 * 24 * 60 * 60 * 1000;
let a3rbCatalogInflight: Promise<string[]> | null = null;
// After a failed/truncated download, answer from what's on hand for a while
// instead of making every search wait on another 2+ MB attempt.
const A3RB_CATALOG_RETRY_MS = 10 * 60 * 1000;
let a3rbNextDownloadAt = 0;
// anime3rb serves the 2+ MB sitemap truncated mid-transfer more often than not
// (one file came back with 194, 325 and 6,465 titles), and the partial XML still
// parses — the old code then REPLACED the catalog with that fragment for 6h
// (a phone was seen on 525 titles), so most anime3rb titles vanished from
// search and playback. The live file is now MERGED into the bundled baseline
// (+ what this device has seen) and the list never shrinks.
let a3rbSeed: string[] | null = null;
function a3rbSeedSlugs(): string[] {
  return (a3rbSeed ??= A3RB_CATALOG_SEED.split(/\r?\n/));
}
function mergeSlugs(...lists: string[][]): string[] {
  return [...new Set(lists.flat())];
}

async function fetchA3rbCatalog(): Promise<string[]> {
  if (a3rbCatalog && Date.now() - a3rbCatalog.ts < A3RB_CATALOG_TTL) return a3rbCatalog.slugs;
  if (!a3rbCatalog) {
    let stored: { ts?: number; slugs?: string[] } | null = null;
    try {
      const raw = await AsyncStorage.getItem(A3RB_CATALOG_KEY);
      stored = raw ? JSON.parse(raw) : null;
    } catch {}
    if (!a3rbCatalog) {
      const storedOk = !!stored && Array.isArray(stored.slugs) && typeof stored.ts === "number" && Date.now() - stored.ts < A3RB_CATALOG_MAX_STALE;
      // ts 0 = this device never refreshed from the live site.
      a3rbCatalog = { slugs: mergeSlugs(a3rbSeedSlugs(), storedOk ? stored!.slugs! : []), ts: storedOk ? stored!.ts! : 0 };
    }
    if (Date.now() - a3rbCatalog.ts < A3RB_CATALOG_TTL) return a3rbCatalog.slugs;
  }
  if (Date.now() < a3rbNextDownloadAt) return a3rbCatalog.slugs;
  const download = a3rbCatalogInflight ??= downloadA3rbCatalog().finally(() => { a3rbCatalogInflight = null; });
  // Never refreshed (once per install): wait, so titles newer than the bundled
  // baseline are searchable; a failed download still answers with the baseline.
  if (a3rbCatalog.ts === 0) return download.catch(() => a3rbCatalog!.slugs);
  // Merely stale: answer now, refresh in the background.
  void download.catch(() => {});
  return a3rbCatalog.slugs;
}

async function downloadA3rbCatalog(): Promise<string[]> {
  // Route through fetchAnime3rbHtml so the Wayback fallback kicks in when the
  // live host is firewall-blocked: archive.org keeps /storage/sitemaps/
  // captures that still carry all historical title slugs, which is enough for
  // search to light up anime beyond the bundled seed.
  const xml = await fetchAnime3rbHtml(
    `${A3RB_BASE}/storage/sitemaps/titles_sitemap.xml`,
    "anime3rb.com/titles/",
    false,
    true,
  );
  if (!xml) {
    a3rbNextDownloadAt = Date.now() + A3RB_CATALOG_RETRY_MS;
    return a3rbCatalog?.slugs ?? a3rbSeedSlugs();
  }
  const re = /<loc>\s*https?:\/\/anime3rb\.com\/titles\/([^<\s]+?)\/?\s*<\/loc>/g;
  const rawSlugs = await extractor()("slugs", xml) ?? Array.from(xml.matchAll(re), m => m[1]);
  const slugs = rawSlugs.map(slug => {
    try { return decodeURIComponent(slug); } catch { return slug; }
  });
  // A truncated transfer still adds what it carried, but doesn't count as a
  // refresh — another download is tried after the back-off.
  const complete = /<\/urlset>\s*$/.test(xml);
  if (!complete) a3rbNextDownloadAt = Date.now() + A3RB_CATALOG_RETRY_MS;
  if (!slugs.length) return a3rbCatalog?.slugs ?? a3rbSeedSlugs();
  const current = a3rbCatalog ?? { slugs: a3rbSeedSlugs(), ts: 0 };
  a3rbCatalog = { slugs: mergeSlugs(current.slugs, slugs), ts: complete ? Date.now() : current.ts };
  void AsyncStorage.setItem(A3RB_CATALOG_KEY, JSON.stringify(a3rbCatalog)).catch(() => {});
  return a3rbCatalog.slugs;
}

// Season number for a catalog slug / title. Falls back to a small trailing
// number ("haikyuu-2" style naming) — capped low so number-bearing titles
// (mob-psycho-100) aren't misread as season markers.
function a3rbSeasonOf(label: string): number {
  const k = tm_seasonNum(label);
  if (k !== 1) return k;
  const t = label.match(/(?:^|[\s-])(\d{1,2})$/);
  if (t) {
    const v = parseInt(t[1], 10);
    if (v >= 2 && v <= 20) return v;
  }
  return 1;
}

// Per-slug derived forms, computed once: catalog scans touch all ~5.5k slugs
// per lookup, and re-normalizing every label each time froze the JS thread
// for hundreds of ms on phones.
type A3rbSlugInfo = { norm: string; toks: string[]; season: number; compact: string };
const a3rbSlugInfo = new Map<string, A3rbSlugInfo>();
// Deriving every slug's info (normalisation, tokens, compact key) is ~6.5k
// regex-heavy passes — done in one go it froze the JS thread for seconds on
// the first search after launch (taps and scrolling stalled with it). Callers
// await this time-sliced warm-up first, so the scans below only read the
// memoised info.
const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const A3RB_SLICE_MS = 8;
let a3rbInfoWarm: { slugs: string[]; done: Promise<void> } | null = null;
function warmA3rbInfo(slugs: string[]): Promise<void> {
  if (a3rbInfoWarm?.slugs === slugs) return a3rbInfoWarm.done;
  const done = (async () => {
    let sliceAt = Date.now();
    for (let i = 0; i < slugs.length; i++) {
      a3rbInfo(slugs[i]);
      if ((i & 31) === 0 && Date.now() - sliceAt > A3RB_SLICE_MS) {
        await yieldToUi();
        sliceAt = Date.now();
      }
    }
  })();
  a3rbInfoWarm = { slugs, done };
  return done;
}

function a3rbInfo(slug: string): A3rbSlugInfo {
  let info = a3rbSlugInfo.get(slug);
  if (!info) {
    const label = slug.replace(/[-_]+/g, " ");
    const season = a3rbSeasonOf(label);
    info = { norm: normFuzzy(label), toks: tm_toks(tm_normLatin(label)), season, compact: a3rbCompactKey(label, season) };
    a3rbSlugInfo.set(slug, info);
  }
  return info;
}

// Word-boundary-blind key: the title's words glued together, minus how the
// season is WRITTEN ("season 2", "2nd season", "s2", a trailing "2"/"ii" for
// season 2 — the season NUMBER is compared separately and strictly). Sites
// split romaji differently — witanime's "Aoashi Season 2" is anime3rb's
// "ao-ashi-season-2" — and token coverage can't see "aoashi" = "ao"+"ashi".
// Deliberately KEEPS what tm_normLatin drops: one-letter words ("dragon-ball-z"
// ≠ "dragon-ball", "blood-c" ≠ "blood"), "part N" (a cour is a different page
// with different episode numbers) and a bare ordinal ("Major 2nd" is its own
// show). The matcher still only trusts a key that is UNIQUE in the catalog.
const A3RB_ROMAN: Record<string, number> = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
export function a3rbCompactKey(label: string, season: number): string {
  return String(label || "").toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/\b\d+(?:st|nd|rd|th)\s+season\b/g, " ")
    .replace(/\bseason\s*\d+\b|\bs\d+\b|\bseasons?\b/g, " ")
    .replace(/\b(?:the|a|an|of|to|wa|no|wo|ga|ni)\b/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(" ")
    .filter(Boolean)
    // A bare season number only counts as the season when it TRAILS the title
    // ("chihayafuru-2"); mid-title it belongs to something else ("part 2").
    .filter((t, i, all) => !(season >= 2 && (A3RB_ROMAN[t] === season || (t === String(season) && i === all.length - 1))))
    .join("");
}

// Conservative matcher: a wrong match plays the WRONG anime's episodes, so it
// requires near-total coverage of the wanted title's tokens, an exact season
// match, and (for short titles) near-total coverage of the slug's tokens too.
export function a3rbCatalogMatch(title: string, slugs: string[]): string | null {
  // Want-forms: the full title, every parenthesized alternative name, and a
  // tight-colon-joined copy of each (Str::slug turns "Re:Zero" into "rezero").
  const rawForms: string[] = [title];
  const reParen = /[\(\[]([^\)\]]+)[\)\]]/g;
  let pm: RegExpExecArray | null;
  while ((pm = reParen.exec(title))) { const p = pm[1].trim(); if (p) rawForms.push(p); }
  type Want = { set: Record<string, true>; toks: string[]; pairs: Record<string, true>; n: number; season: number; compact: string };
  const wants: Want[] = [];
  for (const f of rawForms) {
    for (const v of [f, f.replace(/(\S)[:：](\S)/g, "$1$2")]) {
      const toks = tm_toks(tm_normLatin(v));
      if (!toks.length) continue;
      const set: Record<string, true> = {};
      toks.forEach((t) => { set[t] = true; });
      // Adjacent pairs joined: sites split compound romaji differently
      // ("Mugen-jou-hen" on witanime vs anime3rb's "mugenjou-hen").
      const pairs: Record<string, true> = {};
      for (let i = 0; i + 1 < toks.length; i++) pairs[toks[i] + toks[i + 1]] = true;
      const season = a3rbSeasonOf(v.toLowerCase());
      wants.push({ set, toks, pairs, n: toks.length, season, compact: a3rbCompactKey(v, season) });
    }
  }
  if (!wants.length) return null;
  let best: { slug: string | null; score: number } = { slug: null, score: 0 };
  const compactHits = new Set<string>();
  for (const slug of slugs) {
    const { toks: gotToks, season: gotSeason, compact: gotCompact } = a3rbInfo(slug);
    if (!gotToks.length) continue;
    for (const w of wants) {
      // Wrong season page = wrong episode numbering. Hard reject.
      if (gotSeason !== w.season) continue;
      // Same name with different word breaks ("aoashi" vs "ao-ashi"). Only
      // decisive when exactly ONE catalog entry carries the key (+season) —
      // collected here, settled after the scan.
      // (No `continue`: when the key turns out ambiguous, the ordinary
      // token scoring below must still have ranked these slugs.)
      if (w.compact.length >= 5 && gotCompact === w.compact) compactHits.add(slug);
      let gc = 0;
      const gotSet: Record<string, true> = {};
      for (const t of gotToks) { gotSet[t] = true; if (w.set[t] || w.pairs[t]) gc++; }
      let wc = 0;
      for (let i = 0; i < w.toks.length; i++) {
        const t = w.toks[i];
        if (gotSet[t]) wc++;
        else if (i + 1 < w.toks.length && gotSet[t + w.toks[i + 1]]) { wc += 2; i++; }
      }
      const wantCov = Math.min(1, wc / w.n);
      const gotCov = Math.min(1, gc / gotToks.length);
      // Containment: the slug's ENTIRE name appears inside the wanted title
      // (with enough tokens to be non-coincidental). Catches witanime titles
      // that concatenate the English and romaji names — especially the
      // slug-derived title, where "X (Y)" arrives flattened as "x y" and no
      // single name covers 80% of the combined token set.
      const contained = gotCov === 1 && gc >= 4;
      const ok = contained || (
        w.n >= 3 ? wantCov >= 0.8 :
        w.n === 2 ? wantCov === 1 && gotCov >= 0.6 :
        wantCov === 1 && gotCov === 1);
      if (!ok) continue;
      const score = wantCov * 60 + gotCov * 40;
      if (score > best.score) best = { slug, score };
    }
  }
  if (compactHits.size === 1) return [...compactHits][0];
  return best.slug;
}

export async function searchAnime3rbCatalog(title: string, want: A3rbWant = null): Promise<string | null> {
  if (!title) return null;
  const slugs = await fetchA3rbCatalog();
  if (!slugs.length) return null;
  await warmA3rbInfo(slugs);
  const slug = a3rbCatalogMatch(title, slugs);
  if (!slug) return null;
  // Confirm against the real page's own title before trusting the match.
  return probeA3rbTitlePage(slug, title, false, want);
}

// Family disambiguation: franchises with BOTH an old film and a new TV remake
// share one base slug ("koukaku-kidoutai" 1995 film vs "koukaku-kidoutai-tv"
// 2026 series). Neither the slug guesses (they never emit the "-tv" form) nor
// the strict catalog matcher (its token coverage rejects both) can find the
// new entry, so the resolver used to lock onto the OLD film and play its
// "episode 1". With a known year/format, scan the same-base slug family and
// take the entry whose page year/format matches — the only reliable
// discriminator. Runs only when a year/format is known AND the family has 2+
// entries, so ordinary anime pay zero extra fetches.
export async function searchAnime3rbFamily(title: string, want: A3rbWant): Promise<string | null> {
  if (!title || !want || (want.year == null && want.isMovie == null)) return null;
  const head = title.replace(/[\(\[][^\)\]]*[\)\]]/g, " ").split(/\s*[:：]\s*/)[0].trim();
  const base = a3rbSlugify(head);
  if (!base || base.length < 4) return null;
  const slugs = await fetchA3rbCatalog();
  const family = slugs.filter((s) => s === base || s.startsWith(base + "-")).slice(0, 15);
  if (family.length < 2) return null;
  let best: { url: string; score: number } | null = null;
  for (const slug of family) {
    const url = `${A3RB_BASE}/titles/${slug}`;
    const html = await fetchAnime3rbHtml(url, "og:title");
    if (!html || a3rbWantRejects(want, html)) continue;
    const tm =
      html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
      html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const got = tm ? tm[1].replace(/\s*[|–-]\s*Anime3rb.*$/i, "").trim() : slug.replace(/-+/g, " ");
    const sc = tm_score(title, got);
    if (sc >= 34 && (!best || sc > best.score)) best = { url, score: sc };
  }
  return best?.url ?? null;
}

// Typo-tolerant catalog ranking for the SEARCH screen (not the watch path).
// a3rbCatalogMatch above is deliberately strict — a wrong match there plays the
// WRONG anime's episodes. But on the search screen the user PICKS from the
// list, so we can afford to be lenient: fuzzy-rank every catalog slug against
// the query (absorbing one-letter typos, dropped colons, and spacing
// differences via fuzzyScore) and return the strongest candidates so a
// misspelled / oddly-spaced query still surfaces the anime. Pure local compute
// over the cached sitemap — no extra network until the caller fetches a result
// it wants to show. The wanted-season is a soft preference (the user can pick a
// different season), not a hard filter.
export async function searchAnime3rbCatalogFuzzy(
  title: string,
  limit = 5,
): Promise<{ slug: string; score: number }[]> {
  if (!title) return [];
  const slugs = await fetchA3rbCatalog();
  if (!slugs.length) return [];
  await warmA3rbInfo(slugs);
  const wantSeason = a3rbSeasonOf(title.toLowerCase());
  const want = normFuzzy(title);
  const { nativeCatalogScores } = require("../nativeCatalog") as typeof import("../nativeCatalog");
  const nativeScores = await nativeCatalogScores(want, slugs, slug => a3rbInfo(slug).norm);
  const scored: { slug: string; score: number }[] = [];
  let sliceAt = Date.now();
  for (let i = 0; i < slugs.length; i++) {
    if ((i & 63) === 0 && Date.now() - sliceAt > A3RB_SLICE_MS) {
      await yieldToUi();
      sliceAt = Date.now();
    }
    const slug = slugs[i];
    const info = a3rbInfo(slug);
    const score = nativeScores?.[i] ?? fuzzyScoreNormalized(want, info.norm);
    if (score < 0.62) continue;
    const adj = info.season === wantSeason ? 0.04 : -0.08;
    scored.push({ slug, score: score + adj });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

// Search lists need every matching franchise entry, unlike playback's one-title lookup.
export async function searchAnime3rbDirectList(
  query: string,
  onResult?: (card: WitCard) => void,
): Promise<WitCard[] | null> {
  // Site firewall-blocks us: an empty answer, not an "incomplete" search.
  if (isAnime3rbBlocked()) return [];
  if (!(await fetchA3rbCatalog()).length) return null;
  const matches = new Map<string, { slug: string; score: number }>();
  for (const sourceQuery of sourceSearchQueries(query)) {
    const hits = await searchAnime3rbCatalogFuzzy(sourceQuery, 40);
    const exact = hits.filter(({ slug }) => normFuzzy(slug).includes(normFuzzy(sourceQuery)));
    // Broad franchise hits win over unrelated fuzzy guesses such as JoJo → Heat Guy J.
    for (const hit of exact.length ? exact : hits.slice(0, 3)) {
      matches.set(hit.slug, { slug: hit.slug, score: fuzzyScore(query, hit.slug.replace(/-/g, " ")) });
    }
  }
  const candidates = [...matches.values()].sort((a, b) => b.score - a.score).slice(0, 40);
  const results: WitCard[] = [];
  let next = 0;
  let failed = false;
  // Fresh page loads per search are capped (best-scored first) so one big
  // franchise can't spend the whole anime3rb budget and starve the next search;
  // cached title pages are free and always included.
  let freshLeft = A3RB_SEARCH_FRESH_MAX;
  const deadline = Date.now() + 60_000;
  await Promise.all(Array.from({ length: Math.min(3, candidates.length) }, async () => {
    while (next < candidates.length) {
      if (Date.now() >= deadline) { failed = true; break; }
      const { slug } = candidates[next++];
      const href = `${A3RB_BASE}/titles/${slug}`;
      if (!isA3rbTitleFresh(href)) {
        // Deliberate cap, not a failure: the best-scored titles are already in.
        if (freshLeft <= 0) continue;
        freshLeft--;
      }
      const detail = await scrapeAnime3rbTitlePage(href, { background: true }).catch(() => null);
      if (!detail?.title) { failed = true; continue; }
      const card = { title: detail.title, href, image: detail.poster || null,
        type: null, status: null, synopsis: detail.synopsis || null };
      results.push(card);
      onResult?.(card);
    }
  }));
  // Successful siblings already streamed; null tells the caller recovery was partial.
  return failed ? null : results;
}

/* ── anime3rb: anime (title) page → detail + full episode list ──
 * anime3rb `/titles/<slug>` pages are server-rendered, so a single GET carries
 * the poster (og:image), synopsis (og:description), and — crucially — every
 * episode as a predictable `/episode/<slug>/<n>` link. We parse those links to
 * build a complete, numbered, directly-playable episode list. Used both to add
 * anime3rb's episodes into the detail page's cross-source union (so episodes
 * missing from witanime/anime4up still show) and to open anime3rb-only anime
 * as a first-class detail page. */

export type A3rbEpisode = { title: string; number: number; type: string; screenshot: string; href: string };
export type A3rbDetail = {
  title: string;
  poster: string;
  synopsis: string;
  genres: string[];
  episodes: A3rbEpisode[];
};

function a3rbMetaContent(html: string, prop: string): string | null {
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`,
    "i",
  );
  const m = html.match(re) || html.match(
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, "i"),
  );
  return m ? htmlDecode(m[1]) : null;
}

// Pull every episode number anime3rb links for THIS title's slug, then build
// the full contiguous 1..max list. anime3rb numbers episodes from 1 with no
// gaps for standard series, and its URLs are constructible, so filling the
// range guarantees the user sees every episode (including ones the page only
// exposes through its "load more" control) — each card is a valid, playable
// URL. The parsed set is used to cap the range so we never invent episodes
// beyond what the site actually has.
async function parseA3rbEpisodesFromTitle(html: string, slug: string): Promise<A3rbEpisode[]> {
  const nums = new Set<number>();
  // anime3rb is Livewire-rendered: episode links appear both as plain <a href>
  // and inside JSON snapshots where slashes are escaped (…\/episode\/slug\/11).
  // Unescape so a single scan catches both forms.
  const links = await extractor()("a3rbEpisodes", html);
  // Slug may be percent-encoded in the page's hrefs; compare decoded forms.
  const wantSlug = slug.toLowerCase();
  const re = /\/episode\/([^/"'\s\\]+)\/(\d+)/gi;
  const rows = links ?? Array.from(html.replace(/\\\//g, "/").matchAll(re), m => [m[1], m[2]]);
  for (const [rawSlug, number] of rows) {
    let s = rawSlug;
    try { s = decodeURIComponent(s); } catch {}
    if (s.toLowerCase() !== wantSlug) continue;
    const n = parseInt(number, 10);
    if (!isNaN(n) && n > 0 && n < 5000) nums.add(n);
  }
  if (nums.size === 0) return [];
  const max = Math.max(...nums);
  const out: A3rbEpisode[] = [];
  for (let n = 1; n <= max; n++) {
    out.push({
      title: "الحلقة " + n,
      number: n,
      type: "",
      screenshot: "",
      href: `${A3RB_BASE}/episode/${slug}/${n}`,
    });
  }
  return out;
}

// Pull the real story from an anime3rb title page body. The synopsis is split
// across `leading-loose text-justify` paragraphs (the page renders a collapsed
// first-paragraph copy plus a full copy under an Alpine toggle), so collect
// every distinct paragraph and join them. Returns "" when none are found.
export function parseA3rbSynopsis(html: string): string {
  // CRUCIAL: scope to the story block only. anime3rb reuses the
  // `leading-loose text-justify` paragraph class for the cards in its
  // "related works" / seasons grid (genres + season + year + rating + episode
  // count + a synopsis snippet each). A page-wide scan swept those in and the
  // detail page showed a wall of per-season blocks instead of the real story.
  // The story lives in the default-visible block `<div … x-show="! summary">`;
  // its sibling `x-show="summary"` is a short re-telling of the SAME story.
  // Find the story div's own closing tag by walking <div> depth. The old
  // "next marker or +8000 chars" scope overshot on pages whose toggle markup
  // changed (both markers missing, e.g. Bleach: Kashin-tan), sweeping the
  // short version / grid text in right after the real story.
  const start = html.indexOf('x-show="! summary"');
  if (start < 0) return ""; // structure changed → caller leaves the synopsis empty
  const openEnd = html.indexOf(">", start);
  if (openEnd < 0) return "";
  let scopeEnd = -1;
  {
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = openEnd + 1;
    let depth = 1;
    let t: RegExpExecArray | null;
    while ((t = tagRe.exec(html))) {
      depth += t[0].charAt(1) === "/" ? -1 : 1;
      if (depth === 0) { scopeEnd = t.index; break; }
    }
  }
  if (scopeEnd < 0) {
    // Malformed nesting — keep the old conservative cap.
    let markerEnd = html.indexOf('x-show="summary"', openEnd);
    if (markerEnd < 0) markerEnd = html.indexOf("summary = ! summary", openEnd);
    scopeEnd = markerEnd > openEnd ? markerEnd : Math.min(html.length, openEnd + 8000);
  }
  const scope = html.slice(openEnd + 1, scopeEnd);
  const re = /<p[^>]*class=["'][^"']*leading-loose[^"']*text-justify[^"']*["'][^>]*>([\s\S]*?)<\/p>/gi;
  let m: RegExpExecArray | null;
  const seen = new Set<string>();
  const parts: string[] = [];
  // Belt-and-suspenders: even within the story block, reject any paragraph that
  // smells like a listing/card row — a rating label ("التقييم"), an episode
  // count ("N حلقات"), or an air-season+year badge ("صيف 1998"). This guarantees
  // a layout change can never leak the seasons/related grid into the synopsis.
  // Once one card paragraph is seen, STOP: the grid runs in groups, and the
  // paragraphs that follow a card meta are the card DESCRIPTIONS (the same
  // story re-told per season) — keeping them made the detail page show "the
  // description repeated in another format" right after the real story.
  const JUNK = /التقييم|\d+\s*حلقات|(?:صيف|شتاء|ربيع|خريف)\s*\d{4}/;
  while ((m = re.exec(scope))) {
    const txt = htmlDecode(m[1].replace(/<[^>]+>/g, "")).trim();
    if (!txt || seen.has(txt)) continue;
    if (JUNK.test(txt)) break;
    seen.add(txt);
    parts.push(txt);
  }
  return parts.join("\n\n");
}

// Genres: anime3rb links them under /genres/<name> (best-effort). SCOPE: the
// page reuses the same /genre/ markup inside the "اعمال ذات صلة" carousel's
// cards, and a card's genre span sits inside an <a> that wraps the card's
// season/year, rating and episode-count badges AND its synopsis paragraph —
// so a page-wide match captured "كوميدي … ربيع 2016 … التقييم 6.92 11 حلقات
// <full synopsis>" up to the card's </a>. The detail screen rendered each
// capture as a genre chip, which showed up as "the description repeated in
// another format" under the real genres. Only look ABOVE the related-works
// carousels, and reject any capture that is not a short genre name.
export function parseA3rbGenres(html: string): string[] {
  const relatedAt = (() => {
    const marks = ['li class="glide__slide"', "اعمال ذات صلة", "أعمال ذات صلة", "أنميات مشابهة", "أنمي مشابه"];
    let cut = -1;
    for (const mk of marks) {
      const i = html.indexOf(mk);
      if (i >= 0 && (cut < 0 || i < cut)) cut = i;
    }
    return cut >= 0 ? cut : html.length;
  })();
  const scope = html.slice(0, relatedAt);
  const genres: string[] = [];
  const seenG = new Set<string>();
  const gre = /\/genres?\/[^"']+["'][^>]*>([\s\S]*?)<\/a>/gi;
  let gm: RegExpExecArray | null;
  while ((gm = gre.exec(scope)) && genres.length < 12) {
    const g = htmlDecode(gm[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (g && g.length <= 40 && !/[.!؟،]/.test(g) && !seenG.has(g)) { seenG.add(g); genres.push(g); }
  }
  return genres;
}

// Scrape a full anime3rb anime page (detail + episodes). Returns null on a
// fetch/parse failure so callers degrade gracefully to the other sources.
// Search cards reuse a title page for 30 min (retyping "nar"→"naruto" hits the
// same franchise pages); detail/playback reads are always fresh so new episodes
// show, and refresh the entry.
const A3RB_TITLE_TTL = 30 * 60_000;
const A3RB_SEARCH_FRESH_MAX = 14;
const a3rbTitleMemo = new Map<string, { ts: number; detail: A3rbDetail }>();
function isA3rbTitleFresh(titleUrl: string): boolean {
  const memo = a3rbTitleMemo.get(titleUrl);
  return !!memo && Date.now() - memo.ts < A3RB_TITLE_TTL;
}
export async function scrapeAnime3rbTitlePage(titleUrl: string, opts: { background?: boolean } = {}): Promise<A3rbDetail | null> {
  const memo = a3rbTitleMemo.get(titleUrl);
  if (opts.background && memo && Date.now() - memo.ts < A3RB_TITLE_TTL) return memo.detail;
  const detail = await scrapeAnime3rbTitlePageFresh(titleUrl, !!opts.background);
  if (detail) {
    if (a3rbTitleMemo.size > 300) a3rbTitleMemo.clear();
    a3rbTitleMemo.set(titleUrl, { ts: Date.now(), detail });
  }
  return detail;
}

async function scrapeAnime3rbTitlePageFresh(titleUrl: string, background: boolean): Promise<A3rbDetail | null> {
  const html = await fetchAnime3rbHtml(titleUrl, "og:title", false, background);
  if (!html) return null;
  const slug = decodeURIComponent(titleUrl.replace(/\/+$/, "").split("/").pop() || "");
  if (!slug) return null;

  const ogTitle = a3rbMetaContent(html, "og:title");
  let title = ogTitle || "";
  if (!title) {
    const tm = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (tm) title = htmlDecode(tm[1]);
  }
  title = title.replace(/\s*[|–-]\s*Anime3rb.*$/i, "").trim() || slug.replace(/-+/g, " ");

  const poster = a3rbMetaContent(html, "og:image") || "";
  // Story comes ONLY from the page-body story block (parseA3rbSynopsis). We do
  // NOT fall back to og:description: on anime3rb it's SEO boilerplate ("مشاهدة و
  // تحميل X - <alt names> - … Anime3rb أنمي عرب"), so falling back to it showed
  // that junk as the "synopsis". Better to leave it empty (the detail page just
  // hides the synopsis) than to display the boilerplate.
  const synopsis = parseA3rbSynopsis(html);

  const genres = parseA3rbGenres(html);

  const episodes = await parseA3rbEpisodesFromTitle(html, slug);
  return { title, poster, synopsis, genres, episodes };
}

// Parse the anime3rb episode page's player out of the static HTML. The page
// is Livewire-rendered server-side: its wire:snapshot JSON carries video_url =
// https://video.vid3rb.com/player/<uuid>?token=…&expires=…, anime3rb's
// first-party player. That URL is both iframe-embeddable (the page serves
// X-Frame-Options: ALLOWALL) and the input extractVid3rb pulls direct
// tokenized .mp4 qualities from — so the native player path works end-to-end
// with two plain GETs.
export async function scrapeAnime3rbEpisodeServers(episodeUrl: string): Promise<RawServer[]> {
  const html = await fetchAnime3rbHtml(episodeUrl, "video_url");
  if (!html) return [];
  // The snapshot lives inside an HTML attribute, so quotes arrive as &quot;
  // and the URL as JSON-escaped https:\/\/… with &amp; between query params.
  const raw =
    html.match(/video_url&quot;:&quot;(https:[\s\S]*?)&quot;/)?.[1] ||
    html.match(/"video_url"\s*:\s*"(https:[\s\S]*?)"/)?.[1] ||
    null;
  if (!raw) return [];
  const playerUrl = raw.replace(/\\\//g, "/").replace(/&amp;/g, "&");
  try {
    const h = new URL(playerUrl).hostname.toLowerCase();
    if (!h || h.indexOf(".") < 0) return [];
  } catch { return []; }
  // A Wayback-sourced episode page carries a vid3rb `token=…&expires=…` from
  // the capture moment; once expired, the /player page still loads but every
  // quality 403s. Return no anime3rb server in that case so the watch screen's
  // cross-source fallback (witanime / anime4up) plays the episode instead of
  // spinning on a dead CDN. Live pages always carry a fresh (future) expiry.
  if (isVid3rbPlayerUrlExpired(playerUrl)) return [];
  // Expose each free quality as its own native server ("Anime3rb 1080p",
  // "Anime3rb 720p", …), highest first so the user can choose manually. The
  // quality is encoded in a `#vid3rb=<res>` fragment; extractVid3rb resolves
  // that exact stream at play time. The watch screen deliberately does not
  // switch between these entries automatically.
  const resolutions = await listVid3rbResolutions(playerUrl);
  if (resolutions.length === 0) {
    return [{ id: "a3rb", name: "Anime3rb", iframeUrl: playerUrl, provider: "vid3rb" }];
  }
  return resolutions.map((res) => ({
    id: `a3rb_${res}`,
    name: `Anime3rb ${res}p`,
    iframeUrl: `${playerUrl}#vid3rb=${res}`,
    provider: "vid3rb",
  }));
}

// anime3rb's first-party video host (video.vid3rb.com). The /player/<uuid>
// page inlines a `video_sources` JSON array carrying direct tokenized .mp4
// URLs per quality (480p/720p/1080p), so a single cheap GET yields a stream
// the native player plays directly — the CDN URLs answer Range requests,
// need no Referer, and aren't IP-locked (their signed redirect carries
// noip=yes). Premium-gated qualities ship with an empty src and are skipped.
// Tokens expire in ~40 minutes, which is why extraction happens at play time
// rather than when the server list is built.
// mp4upload's embed page no longer ships its player config in Dean-Edwards
// packed JS — it now inlines `player.src({ type: "video/mp4", src: "…" })`
// in the initial static HTML (verified live 2026-06). The WebView extractor
// frequently times out on this page, so pull the URL with one plain GET the
// same way vid3rb/anime3rb is handled. The token in the .mp4 URL is bound to
// the UA that fetched the embed page — fetchHtml's BROWSER_UA matches the
// native player's playback UA, so the extracted URL stays valid.
/* ── Anime4up CDN (anime4up1 / anime4up2) ──────────────────────────────────
 * The episode page's featured servers anime4up1/anime4up2 (Anime4up-S1/S2)
 * embed a VnxPlayer page on a rotating *.shop host. That page ships its HLS
 * master URL in the STATIC HTML as `let streamUrl = "https://cdnN.<edge>.shop/
 * ?token=…"`. One plain GET gets it, where the hidden-WebView collector never
 * recognized the private host/URL shape and timed out — which is why these two
 * servers looked broken. The master carries 360p/720p/1080p variants, each with
 * its own signed token, so we return the HIGHEST-resolution variant and the
 * native player always runs at max quality instead of adaptively starting low. */

export function parseAnime4upStreamUrl(html: string): string | null {
  const m = String(html || "").match(/(?:let|const|var)\s+streamUrl\s*=\s*["']([^"']+)["']/i);
  if (!m) return null;
  const raw = m[1].replace(/\\\//g, "/").trim();
  return /^https?:\/\//i.test(raw) ? raw : null;
}

export type MediaSubtitle = { url: string; label?: string; lang?: string };

// Extract a top-level `key = [...]` JSON array with a string-aware bracket
// scan (the page's tracks array nests a `fallbacks` array, so a non-greedy
// regex would stop at the inner closing bracket).
function jsonArrayAfter(src: string, key: string): string | null {
  const at = src.search(new RegExp(`(?:let|const|var)\\s+${key}\\s*=\\s*`, "i"));
  if (at < 0) return null;
  const start = src.indexOf("[", at);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let quote = "";
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === "[") depth++;
    else if (ch === "]") { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  return null;
}

// The Anime4up player page ships its Arabic subtitle as a sidecar VTT in the
// inline `tracks` array — separate from the HLS stream, so the player must
// load it explicitly or the episode plays without subtitles.
export function parseAnime4upSubtitles(html: string): MediaSubtitle[] {
  const raw = jsonArrayAfter(String(html || ""), "tracks");
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw.replace(/\\\//g, "/"));
    const out: MediaSubtitle[] = [];
    const seen = new Set<string>();
    for (const track of Array.isArray(arr) ? arr : []) {
      const url = String(track?.file || "").replace(/\\\//g, "/").trim();
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        label: track?.label ? String(track.label) : undefined,
        lang: track?.srclang ? String(track.srclang) : undefined,
      });
    }
    return out;
  } catch {
    return [];
  }
}

// Highest-bandwidth variant of an HLS master playlist (null when the playlist
// is already a media playlist or malformed).
export function pickHighestHlsVariant(playlist: string, masterUrl?: string): string | null {
  // Variants that pull audio from a separate rendition group are video-only
  // on their own — picking one silently drops the sound. Keep the master.
  if (/^#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*URI=/im.test(String(playlist || ""))) return null;
  const lines = String(playlist || "").split(/\r?\n/);
  let best: { bw: number; url: string } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const info = lines[i].match(/^#EXT-X-STREAM-INF:.*\bBANDWIDTH=(\d+)/i);
    if (!info) continue;
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || lines[j].trim().startsWith("#"))) j++;
    const uri = (lines[j] || "").trim();
    if (!uri) continue;
    let resolved: string;
    try {
      resolved = /^https?:\/\//i.test(uri) ? uri : new URL(uri, masterUrl).toString();
    } catch {
      continue;
    }
    const bw = parseInt(info[1], 10);
    if (!best || bw > best.bw) best = { bw, url: resolved };
  }
  return best?.url || null;
}

export async function extractAnime4upCdn(iframeUrl: string): Promise<{ url: string; type: "hls"; subtitles?: MediaSubtitle[] } | null> {
  // Embed hosts answer fast or not at all (same policy as mp4upload): one
  // attempt, then a second with a longer budget. No escalating CF retries.
  let html: string | null = null;
  for (const timeoutMs of [6000, 12000]) {
    const got = await fetchEmbed(iframeUrl, timeoutMs, UP4_BASE + "/");
    if (got.blocked) return null;
    if (got.html) { html = got.html; break; }
  }
  // Plain GET blocked (ISP filter / bot gate): render it once in the hidden
  // WebView, which passes those naturally. The inline `streamUrl` is part of
  // the served HTML, so the marker check is enough.
  if (!html) html = await fetchHtmlViaWebView(iframeUrl, "streamUrl").catch(() => null);
  if (!html) return null;
  const stream = parseAnime4upStreamUrl(html);
  if (!stream) return null;
  const subtitles = parseAnime4upSubtitles(html);
  // Hand the player the MASTER playlist, never a hand-picked variant:
  //  - anime4up3 (S4) ships audio as a separate EXT-X-MEDIA rendition; its
  //    video variant is video-only, so pinning it played with NO SOUND.
  //  - S1/S2 masters carry 360p→1080p; pinning 1080p made slow links wait
  //    ~14s (crowd avg) for 3.7 MB segments. ExoPlayer's ABR starts at what
  //    the link sustains and climbs to 1080p within a few segments.
  // It also saves the extra playlist round-trip before playback can begin.
  return { url: stream, type: "hls", subtitles };
}

// anime4up's own HLS players are addressed by MyAnimeList id, not by title:
// /Anime4up-S{1,2}/mal/<malId>/<episode>/sub/. With the MAL id in hand, its two
// best native servers resolve without ANY cross-site title matching — the fix
// for "the other source names it differently, so its servers never show".
// A page without `streamUrl` (episode not uploaded) or whose <title> names a
// different episode/season is rejected, so a wrong MAL guess can't play the
// wrong show.
export function anime4upMalPageMatches(html: string, episode: number, wantTitle: string): boolean {
  if (!parseAnime4upStreamUrl(html)) return false;
  const pageTitle = htmlDecode(html.match(/<title>([^<]*)/i)?.[1] || "");
  const ep = pageTitle.match(/(?:الحلقة|episode)\s*(\d+)/i);
  if (ep && parseInt(ep[1], 10) !== episode) return false;
  if (tm_isMovie(pageTitle) !== tm_isMovie(wantTitle)) return false;
  const want = tm_seasonNum(wantTitle) || 1;
  const got = tm_seasonNum(pageTitle.replace(/(?:الحلقة|episode)\s*\d+.*/i, "")) || 1;
  return want === got;
}

export async function fetchAnime4upMalPlayer(malId: number, episode: number, wantTitle: string): Promise<RawServer[]> {
  if (!malId || !episode) return [];
  const pages = await Promise.all([1, 2].map(async (slot) => {
    const iframeUrl = `${UP4_BASE}/Anime4up-S${slot}/mal/${malId}/${episode}/sub/`;
    // The player page is ~270 KB; 9s was measured to cut off healthy loads.
    const got = await fetchEmbed(iframeUrl, 15000, UP4_BASE + "/");
    if (!got.html || !anime4upMalPageMatches(got.html, episode, wantTitle)) return null;
    // Adaptive HLS with a 1080p rendition (we play the top one) → FHD badge.
    return { id: `mal-${slot}`, name: `anime4up${slot} [FHD]`, iframeUrl, provider: "anime4upcdn" } as RawServer;
  }));
  return pages.filter((server): server is RawServer => !!server);
}

export async function extractMp4upload(iframeUrl: string): Promise<{ url: string; type: "mp4" } | null> {
  const embedUrl = normalizeEmbedUrl(iframeUrl);
  // The embed page is tiny (~4 KB) and the direct .mp4 sits in its static HTML
  // or its packed player, so a miss is nearly always a transient timeout/5xx on
  // a slow phone link — not a parse failure. A single attempt used to hand the
  // episode to the WebView fallback (up to 40s), which is what made mp4upload
  // feel like it took forever to appear. A Cloudflare challenge is NOT retried:
  // it cannot clear on an immediate second GET, so that case still bails out.
  for (const timeoutMs of [6000, 12000]) {
    const got = await fetchEmbed(embedUrl, timeoutMs, "https://www.mp4upload.com/");
    if (got.blocked || got.dead) return null;
    const url = got.html ? extractMp4uploadUrl(got.html) : null;
    if (url) return { url, type: "mp4" };
  }
  return null;
}

/* ── Direct embed resolvers: streamwish / doodstream ───────────────────────
 * These providers ship the real stream URL in the embed page's STATIC HTML
 * (packed JS / a pass_md5 endpoint), exactly like mp4upload. Resolving them
 * with one or two plain GETs takes ~1s where the WebView path burns up to 40s
 * (page + player JS + ads on a slow link, then the 28s collector loop) and
 * frequently times out — the "servers keep loading, then fail" complaint. The
 * WebView extractor stays as the fallback when the static parse comes back
 * empty (markup drift, new mirror, Cloudflare bot-block). */

const DECOY_RE =
  /test-videos\.co\.uk|bigbuckbunny|sample[-_.]|placeholder|tos\.mp4|googleapis\.com\/.*oggtheora|\/lol\/file\.mp4|doubleclick|adserv|\/vast|preroll|\/ads\//i;

// Embed hosts answer fast or not at all — a Cloudflare 403 won't clear on an
// immediate retry (the WebView fallback exists for exactly that case), so
// unlike fetchHtml this makes ONE attempt with the given budget and never
// retries statuses. Keeps the direct path cheap when a host is bot-blocking
// plain GETs: bail to the WebView in seconds instead of burning ~48s in
// escalating retries first.
// Returns the FINAL (post-redirect) URL too: doodstream mirrors 301 to a new
// domain (dsvplay → playmogo), and the pass_md5 endpoint + Referer must hit
// that final host, not the dead one. `blocked` marks a Cloudflare challenge
// (403/503 or a challenge body) so callers bail to the WebView NOW instead of
// spending their second attempt on a block that won't clear.
// `dead`: the host answered definitively that the file is gone (404/410 or its
// own "file was deleted" page). Device logs showed most "server keeps loading"
// cases were deleted uploads that then burned the 40s WebView extractor — a dead
// embed must fail in about a second instead. Pattern verified against live and
// dead pages of doodstream/mp4upload/streamruby/voe (a live dood page carries a
// hidden "<h1>Not Found</h1>" template, so headings are NOT a signal).
const EMBED_DEAD_RE =
  /\bfile (?:was |has been )?(?:deleted|removed)\b|\bfile not found\b|\bfile is no longer available\b|\bvideo (?:not found|has been (?:deleted|removed)|is (?:no longer available|unavailable))\b|<title>\s*(?:404\b|not found\b|file not found)/i;
export function isDeadEmbedPage(status: number, html: string): boolean {
  if (status === 404 || status === 410) return true;
  return EMBED_DEAD_RE.test(html) && !/eval\(function\(p,a,c,k|pass_md5|\.m3u8|\.mp4\b/i.test(html);
}

// Embeds proven dead this session. The resolver checks it to skip the WebView
// fallback, and server discovery drops them from the list. ponytail: in-memory,
// session-scoped; a re-upload under the same URL is vanishingly rare.
const deadEmbeds = new Set<string>();
const deadKey = (raw: string) => raw.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
export function isKnownDeadEmbed(url: string): boolean {
  return deadEmbeds.has(deadKey(url));
}
function markDeadEmbed(...urls: string[]) {
  for (const url of urls) if (url) deadEmbeds.add(deadKey(url));
}

// One cheap GET to learn whether a WebView-only provider's file still exists,
// so a deleted upload fails in seconds instead of after the 40s WebView scrape.
export async function probeEmbedDead(url: string, timeoutMs = 7000): Promise<boolean> {
  if (isKnownDeadEmbed(url)) return true;
  const got = await fetchEmbed(url, timeoutMs);
  return !!got.dead;
}

type EmbedPage = { html: string | null; finalUrl: string; blocked: boolean; dead?: boolean };
async function fetchEmbed(url: string, timeoutMs: number, referer?: string): Promise<EmbedPage> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": BROWSER_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ar,en;q=0.9",
        ...(referer ? { Referer: referer } : {}),
      },
    });
    const finalUrl = res.url || url;
    if (res.status === 403 || res.status === 503) return { html: null, finalUrl, blocked: true };
    if (!res.ok) {
      const dead = isDeadEmbedPage(res.status, "");
      if (dead) markDeadEmbed(url, finalUrl);
      return { html: null, finalUrl, blocked: false, dead };
    }
    const html = await res.text();
    if (looksLikeCfChallenge(html)) return { html: null, finalUrl, blocked: true };
    if (isDeadEmbedPage(res.status, html)) {
      markDeadEmbed(url, finalUrl);
      return { html: null, finalUrl, blocked: false, dead: true };
    }
    return { html, finalUrl, blocked: false };
  } catch {
    return { html: null, finalUrl: url, blocked: false };
  } finally {
    clearTimeout(t);
  }
}

function mediaType(url: string): "hls" | "mp4" {
  return /\.m3u8(\?|$)/i.test(url) ? "hls" : "mp4";
}

// ── Google Drive ("google" server on witanime's older shows) ────────────────
// The gate lands on drive.google.com/file/d/<id>/preview — an iframe player
// whose googlevideo streams are cookie-bound, so the WebView collector never
// captured a playable URL. The file's own download endpoint serves the
// ORIGINAL upload (full quality, Range-seekable progressive MP4) without
// cookies, which is the smoothest thing the native player can get.
const GDRIVE_HOST_RE = /(^|\.)(drive|docs)\.google\.com$|^drive\.usercontent\.google\.com$/i;

export function googleDriveFileId(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (!GDRIVE_HOST_RE.test(url.hostname)) return null;
  const id = url.pathname.match(/\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})/)?.[1] ||
    url.searchParams.get("id") || url.searchParams.get("docid") || "";
  return /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : null;
}

export function googleDriveDownloadUrl(id: string): string {
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
}

/** Big files (every episode) answer the download URL with a "can't scan for
 * viruses" page; its form carries the one-time uuid that unlocks the file. */
export function googleDriveConfirmUrl(html: string): string | null {
  const form = html.match(/<form[^>]*id=["']download-form["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!form) return null;
  const action = htmlDecode(form[0].match(/action=["']([^"']+)["']/i)?.[1] || "");
  let url: URL;
  try { url = new URL(action, "https://drive.usercontent.google.com/"); } catch { return null; }
  if (!GDRIVE_HOST_RE.test(url.hostname)) return null;
  for (const input of form[1].match(/<input[^>]*>/gi) || []) {
    const name = input.match(/name=["']([^"']+)["']/i)?.[1];
    const value = input.match(/value=["']([^"']*)["']/i)?.[1];
    if (name && value !== undefined) url.searchParams.set(name, htmlDecode(value));
  }
  return url.searchParams.get("id") ? url.toString() : null;
}

type DriveProbe = { media: boolean; html: string; dead: boolean; finalUrl: string };
async function probeGoogleDrive(url: string): Promise<DriveProbe> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 12000);
  try {
    // Range keeps a media hit to 2 bytes (RN's fetch buffers whole bodies).
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": BROWSER_UA, Range: "bytes=0-1", Accept: "*/*" },
    });
    const type = res.headers.get("content-type") || "";
    const finalUrl = res.url || url;
    if ((res.status === 206 || res.ok) && !/text\/html|json/i.test(type)) return { media: true, html: "", dead: false, finalUrl };
    const html = res.status < 500 ? await res.text().catch(() => "") : "";
    return { media: false, html, dead: res.status === 404 || res.status === 410, finalUrl };
  } catch {
    return { media: false, html: "", dead: false, finalUrl: url };
  } finally {
    clearTimeout(t);
  }
}

export async function extractGoogleDrive(embedUrl: string): Promise<{ url: string; type: "mp4" } | null> {
  const id = googleDriveFileId(embedUrl);
  if (!id) return null;
  let candidate = googleDriveDownloadUrl(id);
  for (let step = 0; step < 2; step++) {
    const probe = await probeGoogleDrive(candidate);
    // Return the URL we asked for, not a redirected googleusercontent hop:
    // those are short-lived and IP/session-pinned, the download URL is not.
    if (probe.media) return { url: candidate, type: "mp4" };
    if (probe.dead) { markDeadEmbed(embedUrl); return null; }
    const confirm = googleDriveConfirmUrl(probe.html);
    if (!confirm || confirm === candidate) return null;
    candidate = confirm;
  }
  return null;
}

// Dean-Edwards unpacker — same algorithm as the WebView collector's.
export function unpackPacked(p: string, a: number, c: number, k: string[]): string {
  const chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const baseN = (n: number, r: number): string => {
    let s = "";
    while (n > 0) { s = chars[n % r] + s; n = Math.floor(n / r); }
    return s || "0";
  };
  while (c--) {
    if (k[c]) p = p.replace(new RegExp("\\b" + baseN(c, a) + "\\b", "g"), k[c]);
  }
  return p;
}

// Pull the first playable m3u8/mp4 out of arbitrary (possibly unpacked) text.
// Exported for the round-trip test in embedExtract.test.ts.
export function pickMediaUrl(text: string): string | null {
  const res = [
    /file\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /file\s*:\s*["']([^"']+\.mp4[^"']*)["']/i,
    /sources\s*:\s*\[\s*\{\s*(?:type\s*:\s*["'][^"']*["']\s*,\s*)?file\s*:\s*["']([^"']+)["']/i,
    /src\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /src\s*:\s*["']([^"']+\.mp4[^"']*)["']/i,
    /source\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /source\s*:\s*["']([^"']+\.mp4[^"']*)["']/i,
  ];
  for (const re of res) {
    const m = text.match(re);
    if (m && /^https?:\/\//.test(m[1]) && !/\/embed|\/e\//i.test(m[1]) && !DECOY_RE.test(m[1])) return m[1];
  }
  const generic = text.match(/https?:\/\/[^"'\s<>\\]+\.(?:m3u8|mp4)[^"'\s<>\\]*/gi);
  if (generic) {
    for (const u of generic) {
      if (!/\/embed|\/e\//i.test(u) && !/google|facebook|cloudflare|analytics|tracker/i.test(u) && !DECOY_RE.test(u)) return u;
    }
  }
  return null;
}

// Exported for the round-trip test in embedExtract.test.ts.
export function extractFromPacked(html: string): string | null {
  for (const head of html.matchAll(/eval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)/g)) {
    const m = html
      .slice(head.index)
      .match(/\}\s*\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\s*\.\s*split\s*\(\s*'\|'\s*\)/);
    if (!m) continue;
    try {
      const unpacked = unpackPacked(m[1].replace(/\\(.)/g, "$1"), +m[2], +m[3], m[4].split("|"));
      const url = pickMediaUrl(unpacked);
      if (url) return url;
    } catch {}
  }
  return null;
}

export function extractVkUrl(html: string): string | null {
  const sources = Array.from(html.matchAll(/"(?:url|mp4_)(\d{3,4})"\s*:\s*"([^"]+)"/g))
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  const rawSources = [...sources.map(source => source[2]), ...Array.from(html.matchAll(/"hls(?:_fmp4)?"\s*:\s*"([^"]+)"/g), source => source[1])];
  for (const raw of rawSources) {
    const url = raw.replace(/\\\//g, "/").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
    if (/^https?:\/\//.test(url) && !DECOY_RE.test(url)) return url;
  }
  return null;
}

// vk's video_ext.php became a client-rendered shell (window.isBFF) with no
// player data, so every vk server failed (22 device-log failures in 5 days).
// The legacy in-page endpoint still answers anonymously with the full player
// config (url144…url1080 progressive MP4 + hls), bound to the caller's IP.
const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
async function fetchVkAlVideo(oid: string, id: string, hash: string, referer: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch("https://vkvideo.ru/al_video.php?act=show", {
      method: "POST",
      signal: controller.signal,
      headers: {
        // A mobile UA gets the touch layout, which carries no url*/hls fields.
        // The media URLs it returns play fine with the mobile player UA.
        "User-Agent": DESKTOP_UA,
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        Referer: referer,
        Origin: "https://vkvideo.ru",
      },
      body: `act=show&al=1&video=${encodeURIComponent(`${oid}_${id}`)}${hash ? `&hash=${encodeURIComponent(hash)}` : ""}`,
    });
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function extractVk(embedUrl: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  const canonical = new URL(embedUrl);
  if (canonical.hostname === "vkvideo.ru") canonical.hostname = "vk.com";
  const oid = canonical.searchParams.get("oid") || "";
  const vid = canonical.searchParams.get("id") || "";
  const hash = canonical.searchParams.get("hash") || "";
  // The JSON endpoint first: the HTML page no longer carries sources.
  let html = oid && vid ? await fetchVkAlVideo(oid, vid, hash, embedUrl) : null;
  let url = html ? extractVkUrl(html) : null;
  if (!url) {
    const got = await fetchEmbed(canonical.toString(), 10000, "https://vk.com/");
    html = got.html;
    url = html ? extractVkUrl(html) : null;
  }
  if (!url) return null;
  const candidates = [url];
  const failover = html?.match(/"failover_host"\s*:\s*"([^"]+)"/)?.[1];
  if (failover && /(^|\.)(?:vkuser\.net|okcdn\.ru)$/i.test(failover) && /(^|\.)(?:vkuser\.net|okcdn\.ru)$/i.test(new URL(url).hostname)) {
    const alternate = new URL(url);
    alternate.hostname = failover;
    candidates.push(alternate.toString());
  }
  for (const candidate of candidates) {
    if (await probeMediaUrl(candidate, videoPlaybackHeaders(candidate, canonical.toString(), "vk"), fetch, 8000)) return { url: candidate, type: mediaType(candidate) };
  }
  return null;
}

export async function extractShare4max(rawEmbedUrl: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  const embedUrl = normalizeEmbedUrl(rawEmbedUrl);
  const got = await fetchEmbed(embedUrl, 8000);
  const data = got.html?.match(/<script\b[^>]*data-page=["']app["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
  if (!data) return null;
  const page = JSON.parse(data);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let streams: unknown;
  try {
    const response = await fetch(got.finalUrl, {
      signal: controller.signal,
      headers: { "User-Agent": BROWSER_UA, "X-Inertia": "true", "X-Inertia-Version": page.version,
        "X-Inertia-Partial-Component": page.component, "X-Inertia-Partial-Data": "streams", "X-Requested-With": "XMLHttpRequest" },
    });
    if (!response.ok) return null;
    streams = (await response.json())?.props?.streams?.data;
  } finally { clearTimeout(timer); }
  if (!Array.isArray(streams)) return null;
  // Megamax aggregates mirrors (earnvids, lulustream, mixdrop, savefiles,
  // voe, mp4upload, …). Resolving them one by one took 10-16s and usually
  // ended empty: earnvids only serves its player with the embedding site as
  // Referer (bare GET = landing page) and mixdrop/savefiles had no resolver.
  // Now every mirror of every quality resolves IN PARALLEL with the megamax
  // Referer, each result is range-probed with the exact headers playback will
  // send (videoPlaybackHeaders(<url>, megamax, "share4max")), and the best
  // quality with a live mirror wins.
  const referer = (() => { try { return new URL(got.finalUrl).origin + "/"; } catch { return "https://megamax.me/"; } })();
  const groups = (streams as any[])
    .filter((stream) => Array.isArray(stream?.mirrors))
    .sort((a, b) => (parseInt(b.label) || 0) - (parseInt(a.label) || 0))
    .map((stream) => {
      const attempts = (stream.mirrors as any[]).map(async (mirror) => {
        if (typeof mirror?.link !== "string") throw new Error("no link");
        const url = new URL(mirror.link, got.finalUrl).toString();
        const resolved = await withDeadline(resolveMegamaxMirror(url, String(mirror.driver || ""), referer), 12000);
        if (!resolved) throw new Error("unresolved");
        if (!await probeMediaUrl(resolved.url, videoPlaybackHeaders(resolved.url, embedUrl, "share4max"))) throw new Error("unreachable");
        return resolved;
      });
      return firstFulfilled(attempts);
    });
  for (const group of groups) {
    const winner = await group;
    if (winner) return winner;
  }
  return null;
}

function withDeadline<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(null); });
  });
}

/** First promise to fulfil, or null once every one has rejected. */
function firstFulfilled<T>(promises: Promise<T>[]): Promise<T | null> {
  if (!promises.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    let pending = promises.length;
    for (const p of promises) {
      p.then(resolve, () => { if (--pending === 0) resolve(null); });
    }
  });
}

async function resolveMegamaxMirror(url: string, driverRaw: string, referer: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  const driver = driverRaw.toLowerCase();
  const host = new URL(url).hostname.toLowerCase();
  const provider = classifyProvider(url);
  // A mirror is only followed to the host its driver names (no open redirect
  // into arbitrary pages via a spoofed driver label).
  if (driver === "mp4upload") return provider === "mp4upload" ? extractMp4upload(url) : null;
  if (provider === "mp4upload") return extractMp4upload(url);
  if (driver === "voe" || provider === "voe") return extractVoe(url);
  if (driver === "mixdrop" || provider === "mixdrop") return extractMixdrop(url, referer);
  if (driver === "savefiles" || provider === "uqload" || /(^|\.)savefiles\.com$/.test(host)) return extractXfsEmbed(url, referer);
  if (driver === "earnvids" || driver === "lulustream" || driver === "streamwish" || driver === "filemoon" ||
      provider === "streamwish" || provider === "luluvdo" || provider === "streamruby") {
    return extractPackedEmbed(url, referer);
  }
  // byse (SPA) / Fileserve ("Video mod is disabled") have no static player.
  return null;
}

// mixdrop: the packed player sets MDCore.wurl to a protocol-relative signed
// MP4 (…mxcontent.net/v2/<id>.mp4?s=…&e=…) that serves Range requests without
// any Referer — a native progressive file (downloadable too).
export function extractMixdropUrl(html: string): string | null {
  const sources = [html];
  for (const m of html.matchAll(/\}\s*\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\s*\.\s*split\s*\(\s*'\|'\s*\)/g)) {
    try { sources.push(unpackPacked(m[1].replace(/\\(.)/g, "$1"), +m[2], +m[3], m[4].split("|"))); } catch {}
  }
  for (const text of sources) {
    const raw = text.match(/MDCore\.wurl\s*=\s*["']([^"']+)["']/)?.[1];
    if (!raw || !raw.trim()) continue;
    const url = raw.startsWith("//") ? `https:${raw}` : raw;
    if (/^https?:\/\//i.test(url) && !DECOY_RE.test(url)) return url;
  }
  return null;
}

export async function extractMixdrop(embedUrl: string, referer?: string): Promise<{ url: string; type: "mp4" } | null> {
  // mixdrop.ag 301s to its rotating mirror; /f/ (file page) has no player.
  const target = embedUrl.replace(/\/f\/([a-z0-9]+)/i, "/e/$1");
  // Without a Referer mixdrop serves a page with no player; the embed's own
  // origin works when no embedding site is known (standalone mixdrop server).
  const got = await fetchEmbed(target, 10000, referer || `${new URL(target).origin}/`);
  const url = got.html ? extractMixdropUrl(got.html) : null;
  return url ? { url, type: "mp4" } : null;
}

// XFileSharing-script hosts (uqload, savefiles): the embed page is just a
// "click to play" form that POSTs op=embed&file_code=<code> to /dl; that
// response is the jwplayer page with `sources:[{file:"…master.m3u8"}]`
// (plain or packed). Verified live 2026-11-29: CDN serves without Referer.
export async function extractXfsEmbed(embedUrl: string, referer?: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  let u: URL;
  try { u = new URL(embedUrl); } catch { return null; }
  const code = u.pathname.replace(/\.html$/i, "").split("/").pop()?.split("-").pop() || "";
  if (!/^[a-z0-9]{6,}$/i.test(code)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(`${u.origin}/dl`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${u.origin}/e/${code}`,
        Origin: u.origin,
      },
      body: `op=embed&file_code=${encodeURIComponent(code)}&auto=1&referer=${encodeURIComponent(referer || "")}`,
    });
    if (res.status === 404 || res.status === 410) { markDeadEmbed(embedUrl); return null; }
    if (!res.ok) return null;
    const html = await res.text();
    if (isDeadEmbedPage(res.status, html)) { markDeadEmbed(embedUrl); return null; }
    const plain = html.match(/sources\s*:\s*\[\s*\{\s*file\s*:\s*["']([^"']+)["']/)?.[1];
    const url = (plain && /^https?:\/\//.test(plain) ? plain : null) || extractFromPacked(html) || pickMediaUrl(html);
    return url ? { url, type: mediaType(url) } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function isMp4uploadMediaUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    return (host === "mp4upload.com" || host.endsWith(".mp4upload.com")) &&
      url.pathname.toLowerCase().endsWith(".mp4") &&
      !DECOY_RE.test(raw);
  } catch {
    return false;
  }
}

export function extractMp4uploadUrl(html: string): string | null {
  const decoded = String(html || "").replace(/\\\//g, "/").replace(/&amp;|&#0?38;/gi, "&");
  const plain = decoded.match(/https?:\/\/[^"'\s<>\\]+\.mp4[^"'\s<>\\]*/gi)?.find(isMp4uploadMediaUrl);
  if (plain) return plain;
  const packed = extractFromPacked(decoded);
  return packed && isMp4uploadMediaUrl(packed) ? packed : null;
}

export function extractVideasUrl(html: string): string | null {
  return pickMediaUrl(html);
}

type VideaRequest = { url: string; keyPrefix: string };

// Videa's player splits its request key across the page's `_xt` token. This is
// the same small transform used by VideaPlayerClasses.min.js; no browser DOM is
// needed, so the signed media URL can go straight to Expo Video.
export function buildVideaXmlRequest(embedUrl: string, html: string, sessionId = "pantoufa"): VideaRequest | null {
  const token = html.match(/\b(?:var|let|const)\s+_xt\s*=\s*["']([^"']+)["']/)?.[1];
  let videoId = "";
  try { videoId = new URL(embedUrl).searchParams.get("v") || ""; } catch {}
  if (!token || !videoId) return null;
  const state: Record<string, string> = {};
  let keys = ["e", "a", "g", "j", "d", "c", "h", "i", "b", "f"];
  for (let i = 0; i < token.length; i++) {
    const key = keys[Math.floor(i / 8) + 1];
    if (!key) break;
    if (i % 8 === 0) state[key] = "";
    state[key] += token[i];
  }
  state.e = sessionId.slice(0, 8).padEnd(8, "0");
  const alphabet = "xHb0ZvME5q8CBcoQi6AngerDu3FGO9fkUlwPmLVY_RTzj2hJIS4NasXWKy1td7p";
  const encoded = state.a + state.g + state.j + state.d;
  const source = state.c + state.h + state.i + state.b;
  let mixed = "";
  for (let i = 0; i < encoded.length; i++) mixed += source.at(i - (alphabet.indexOf(encoded[i]) - 31)) || "";
  keys = ["f", "h", "c", "b", "i"];
  for (let i = 0; i < mixed.length; i++) {
    const key = keys[Math.floor(i / 8) + 1];
    if (!key) break;
    if (i % 8 === 0) state[key] = "";
    state[key] += mixed[i];
  }
  state.f = "";
  const query = `v=${encodeURIComponent(videoId)}&_s=${encodeURIComponent(state.e)}&_t=${encodeURIComponent(state.h + state.c)}`;
  return { url: `https://videa.hu/player/xml?${query}`, keyPrefix: state.b + state.i + state.e };
}

function rc4Binary(binary: string, key: string): string {
  if (!binary || !key) return "";
  const box = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + box[i] + key.charCodeAt(i % key.length)) & 255;
    [box[i], box[j]] = [box[j], box[i]];
  }
  let i = 0;
  j = 0;
  let out = "";
  for (let n = 0; n < binary.length; n++) {
    i = (i + 1) & 255;
    j = (j + box[i]) & 255;
    [box[i], box[j]] = [box[j], box[i]];
    out += String.fromCharCode(binary.charCodeAt(n) ^ box[(box[i] + box[j]) & 255]);
  }
  return out;
}

export function decodeVideaXml(body: string, key: string): string {
  return rc4Binary(b64ToBinary(body), key);
}

// Android's ExoPlayer plays Videa's WebM/VP9 renditions natively, and they are
// the ONLY ones above 240p (live 2026-10-21: 240p mp4, 480p/1080p webm). Only
// iOS needs the portable MP4. Lazy require keeps this file importable in node.
function playsWebm(): boolean {
  try { return require("react-native").Platform.OS === "android"; } catch { return false; }
}

export function extractVideaXmlUrl(xml: string, allowWebm = false): string | null {
  const decoded = htmlDecode(xml).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const hashes = new Map<string, string>();
  for (const match of decoded.matchAll(/<hash_value_([^>\s]+)[^>]*>([^<]+)<\/hash_value_[^>]+>/gi)) {
    hashes.set(match[1], match[2].trim());
  }
  const sources: { url: string; quality: number; nativeScore: number }[] = [];
  for (const match of decoded.matchAll(/<video_source\b([^>]*)>([\s\S]*?)<\/video_source>/gi)) {
    const attrs = match[1];
    const attr = (name: string) => attrs.match(new RegExp(`\\b${name}=["']([^"']+)["']`, "i"))?.[1] || "";
    let url = attr("value") || match[2].replace(/<[^>]+>/g, "").trim();
    if (url.startsWith("//")) url = "https:" + url;
    if (!/^https?:\/\//i.test(url)) continue;
    const name = attr("name");
    const exp = attr("exp");
    const hash = hashes.get(name);
    if (hash && exp && !/[?&]md5=/i.test(url)) url += `${url.includes("?") ? "&" : "?"}md5=${encodeURIComponent(hash)}&expires=${encodeURIComponent(exp)}`;
    sources.push({
      url,
      quality: Number((name.match(/\d+/) || [])[0]) || 0,
      // MP4/H.264 is native on both Android and iOS; Videa's higher WebM/VP9
      // renditions are Android-only, so prefer the portable stream off Android.
      nativeScore: allowWebm || /video\/mp4/i.test(attr("mimetype")) ? 1 : 0,
    });
  }
  sources.sort((a, b) => b.nativeScore - a.nativeScore || b.quality - a.quality);
  return sources[0]?.url || pickMediaUrl(decoded);
}

// streamwish family (streamwish/hlswish/wishembed/wishfast/…): the master
// m3u8 lives in packed JS in the embed page's initial HTML.
// Packed-JS players (streamwish clones, earnvids, lulustream, streamruby): the
// m3u8 sits in the embed page's static HTML. One page, no WebView.
export async function extractPackedEmbed(embedUrl: string, referer?: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const got = await fetchEmbed(embedUrl, attempt === 0 ? 8000 : 15000, referer);
    if (got.blocked || got.dead) return null;
    const html = got.html;
    if (!html) continue;
    const url = extractFromPacked(html) || pickMediaUrl(html);
    // Got a page but no URL — markup drift; retrying won't change it.
    return url ? { url, type: mediaType(url) } : null;
  }
  return null;
}

// hgcloud/streamwish.to now serve a ~450-byte obfuscated JS loader that picks a
// mirror in the browser, so the static page has no player. The same file id is
// served with the packed player on these mirrors (verified live 2026-10-21).
const STREAMWISH_MIRRORS = ["swdyu.com", "embedwish.com"];

export async function extractStreamwish(embedUrl: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  const direct = await extractPackedEmbed(embedUrl);
  if (direct || isKnownDeadEmbed(embedUrl)) return direct;
  let path = "";
  let host = "";
  try { const u = new URL(embedUrl); path = u.pathname; host = u.hostname; } catch { return null; }
  const id = path.match(/\/(?:e|v|f|embed)\/([a-z0-9]+)/i)?.[1];
  if (!id) return null;
  for (const mirror of STREAMWISH_MIRRORS) {
    if (host === mirror) continue;
    const r = await extractPackedEmbed(`https://${mirror}/e/${id}`);
    if (r) return r;
  }
  return null;
}

// voe: the embed page JS-redirects to a rotating mirror, which carries the
// sources in an obfuscated JSON blob (<script type="application/json">["…"]).
// Decoding is the public voe scheme (same as yt-dlp/resolveurl): ROT13 → drop
// junk markers → base64 → char-3 → reverse → base64 → JSON {source: m3u8}.
export function decodeVoeBlob(enc: string): { source?: string; direct_access_url?: string } | null {
  try {
    let s = enc.replace(/[a-zA-Z]/g, (c) => {
      const b = c <= "Z" ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - b + 13) % 26) + b);
    });
    for (const junk of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"]) s = s.split(junk).join("");
    s = Array.from(b64ToBinary(s), (c) => String.fromCharCode(c.charCodeAt(0) - 3)).join("");
    s = s.split("").reverse().join("");
    const bin = b64ToBinary(s);
    // JSON may carry UTF-8 titles; decode bytes properly.
    const json = decodeURIComponent(Array.from(bin, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")).join(""));
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export async function extractVoe(embedUrl: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  let url = embedUrl;
  for (let hop = 0; hop < 3; hop++) {
    const got = await fetchEmbed(url, 10000);
    if (got.blocked || got.dead || !got.html) return null;
    const blob = got.html.match(/<script type=["']application\/json["']>\s*\[\s*"([^"]+)"\s*\]\s*<\/script>/i)?.[1];
    if (blob) {
      const data = decodeVoeBlob(blob);
      const src = data?.source;
      return src && /^https?:\/\//.test(src) ? { url: src, type: mediaType(src) } : null;
    }
    const next = got.html.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/)?.[1];
    if (!next) return null;
    url = next;
  }
  return null;
}

export async function extractVideas(embedUrl: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  const got = await fetchEmbed(embedUrl, 10000);
  const url = got.html ? extractVideasUrl(got.html) : null;
  return url ? { url, type: mediaType(url) } : null;
}

export async function extractVidea(embedUrl: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  const got = await fetchEmbed(embedUrl, 10000, "https://videa.hu/");
  if (!got.html) return null;
  const request = buildVideaXmlRequest(got.finalUrl, got.html, Math.random().toString(36).slice(2, 10));
  if (!request) return null;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(request.url, {
      signal: controller.signal,
      headers: { "User-Agent": BROWSER_UA, Referer: got.finalUrl, Accept: "application/xml,text/xml,*/*" },
    });
    if (!response.ok) return null;
    let xml = await response.text();
    if (!/^\s*</.test(xml)) {
      const xs = response.headers.get("X-Videa-XS") || response.headers.get("x-videa-xs") || "";
      xml = decodeVideaXml(xml, request.keyPrefix + xs);
    }
    const url = extractVideaXmlUrl(xml, playsWebm());
    return url ? { url, type: mediaType(url) } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// NOTE: voe deliberately has NO direct resolver. Live testing (2026-07) shows
// voe.sx now answers a JS-redirect page whose mirror gates the player behind
// a session-sync interstitial (localStorage token + postMessage handshake) —
// a plain GET can never reach the sources, and trying costs 8-20s before the
// WebView fallback. voe resolves via the WebView extractor only.

// doodstream family: read /pass_md5/<…> + token from the embed page, then GET
// the endpoint (Referer = the embed page, like an in-page XHR) and decorate
// the returned base URL with a random tail + the page token — same recipe as
// the WebView collector's tryDood().
export async function extractDoodstream(embedUrl: string): Promise<{ url: string; type: "mp4" } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const got = await fetchEmbed(embedUrl, attempt === 0 ? 8000 : 15000);
    if (got.blocked || got.dead) return null;
    const html = got.html;
    if (!html) continue;
    const m = html.match(/['"]([^'"]*\/pass_md5\/[^'"]+)['"]/);
    if (!m) return null;
    const passUrl = m[1].startsWith("http") ? m[1] : new URL(m[1], got.finalUrl).toString();
    const tk = html.match(/token=([a-zA-Z0-9]+)/);
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 10000);
    try {
      const resp = await fetch(passUrl, {
        signal: controller.signal,
        headers: {
          "User-Agent": BROWSER_UA,
          Referer: got.finalUrl,
          "X-Requested-With": "XMLHttpRequest",
        },
      });
      const base = (await resp.text()).trim();
      if (!base.startsWith("http")) continue;
      const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      let rand = "";
      for (let i = 0; i < 10; i++) rand += chars.charAt(Math.floor(Math.random() * chars.length));
      const url = `${base}${rand}?token=${tk ? tk[1] : ""}&expiry=${Date.now()}`;
      return { url, type: "mp4" };
    } catch {
      continue;
    } finally {
      clearTimeout(t);
    }
  }
  return null;
}
// Resolve vid3rb's `/video` redirect to the FINAL files-N CDN URL, validating
// that the edge actually serves bytes.
//
// A source src is `https://video.vid3rb.com/video/<uuid>?speed&token&expires`,
// which 302-redirects to a per-request signed `https://files-N.vid3rb.com/…mp4?
// e&t&noip=yes` URL. That intermediate endpoint INTERMITTENTLY routes to a hung
// edge (measured live: ~1 in 6 requests never returns the files response and
// just hangs) — and the native player follows the redirect only ONCE with no
// retry, so it gets stuck buffering forever ("anime3rb not loading"). The final
// files-N URL itself is reliable (noip=yes, ~4h expiry, answers Range), so we
// follow + validate the redirect HERE and retry until an edge serves, then hand
// the player the resolved direct URL. RN's fetch follows redirects and exposes
// the final URL as `res.url`.
async function resolveVid3rbCdnUrl(src: string, ua?: string): Promise<string | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 400 * attempt));
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(src, {
        signal: controller.signal,
        headers: {
          // The UA the sources were minted for (the WebView's real one).
          "User-Agent": ua || BROWSER_UA,
          Referer: A3RB_BASE + "/",
          // Tiny range: confirms the resolved edge answers with a body (a hung
          // edge never gets here — the fetch aborts on the 8s timeout). Reading
          // the 2-byte body inside the timeout window catches a header-then-
          // hang edge too.
          Range: "bytes=0-1",
        },
      });
      const finalUrl = res.url || src;
      const okStatus = res.status === 206 || res.status === 200;
      if (okStatus && /vid3rb\.com/i.test(finalUrl)) {
        const buf = await res.arrayBuffer();
        clearTimeout(t);
        if (buf.byteLength > 0) return finalUrl;
        continue;
      }
      clearTimeout(t);
    } catch {
      clearTimeout(t);
    }
  }
  return null;
}

// Parse the non-premium playable sources from a vid3rb player page, highest
// resolution first. The page declares `video_sources` twice — an empty [] then
// the real array — so match the non-empty form (starts with `[{`); accept a
// trailing `;` or none (markup drift). The match is valid JSON as-is (URLs use
// JSON's escaped https:\/\/… slashes). Premium-gated tiers ship an empty src
// and are dropped.
export function parseVid3rbSources(html: string): { src: string; res: number }[] {
  const m =
    html.match(/video_sources\s*=\s*(\[\{[\s\S]*?\}\])\s*;/) ||
    html.match(/video_sources\s*=\s*(\[\{[\s\S]*?\}\])/);
  if (!m) return [];
  try { return normalizeVid3rbSources(JSON.parse(m[1])); } catch { return []; }
}

// Same entries the player hands video.js — from the old inline array or the
// current /sources JSON reply. Premium tiers ship an empty src.
export function normalizeVid3rbSources(value: unknown): { src: string; res: number }[] {
  const list = Array.isArray(value) ? value : [];
  return list
    .filter((s): s is { src: string; res?: unknown; premium?: unknown } =>
      !!s && typeof s.src === "string" && /^https?:\/\//.test(s.src) && !s.premium)
    .map((s) => ({ src: s.src, res: parseInt(String(s.res ?? "0"), 10) || 0 }))
    .sort((a, b) => b.res - a.res); // highest resolution first (1080p preferred)
}

// Order parsed sources so the requested quality (if any) is first, then the
// rest as fallbacks (exact res → closest at-or-below → highest).
function orderVid3rbSources(free: { src: string; res: number }[], desiredRes: number): { src: string; res: number }[] {
  if (desiredRes > 0 && free.length) {
    const pick =
      free.find((s) => s.res === desiredRes) ||
      free.find((s) => s.res > 0 && s.res <= desiredRes) ||
      free[0];
    return [pick, ...free.filter((s) => s !== pick)];
  }
  return free;
}

// Resolve the first source whose signed CDN redirect actually serves bytes.
// Returns the validated direct URL, or null if NONE could be validated (so the
// caller can decide whether to refetch fresh sources vs hand back a raw src).
async function resolveVid3rbFromSources(
  free: { src: string; res: number }[],
  desiredRes: number,
  ua?: string,
): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  for (const q of orderVid3rbSources(free, desiredRes)) {
    const cdn = await resolveVid3rbCdnUrl(q.src, ua);
    if (cdn) return { url: cdn, type: /\.m3u8(\?|$)/i.test(cdn) ? "hls" : "mp4" };
  }
  return null;
}

// Building the server list loads the vid3rb player (to enumerate qualities);
// pressing play needs the same sources. Cache them so playback starts in just
// the redirect-resolve time. The src URLs carry tokens that expire ~40min, so
// keep the cache well under that and refetch if a cached source can't be
// validated.
type Vid3rbSources = { sources: { src: string; res: number }[]; ua?: string };
const _vid3rbSourcesCache = new Map<string, Vid3rbSources & { ts: number }>();
const _vid3rbInflight = new Map<string, Promise<Vid3rbSources | null>>();
const VID3RB_SOURCES_TTL = 25 * 60 * 1000;
function cacheVid3rbSources(playerUrl: string, got: Vid3rbSources) {
  if (got.sources.length) _vid3rbSourcesCache.set(playerUrl, { ...got, ts: Date.now() });
}
function getCachedVid3rbSources(playerUrl: string): Vid3rbSources | null {
  const hit = _vid3rbSourcesCache.get(playerUrl);
  if (hit && Date.now() - hit.ts < VID3RB_SOURCES_TTL) return hit;
  if (hit) _vid3rbSourcesCache.delete(playerUrl);
  return null;
}

// One hidden-WebView load of the player (see HOOK_VID3RB_SOURCES_BEFORE).
async function fetchVid3rbSourcesViaWebView(playerUrl: string, priority: boolean): Promise<Vid3rbSources | null> {
  if (isCfHardBlocked(playerUrl)) return null;
  try {
    const r = (await enqueue({
      url: playerUrl,
      injectBefore: HOOK_VID3RB_SOURCES_BEFORE,
      injectAfter: COLLECT_VID3RB_SOURCES_AFTER(25000),
      timeoutMs: 30000,
      priority,
    })) as { sources?: unknown; html?: string; ua?: string } | null;
    const sources = r?.sources !== undefined
      ? normalizeVid3rbSources(r.sources)
      : r?.html ? parseVid3rbSources(r.html) : [];
    return sources.length ? { sources, ua: typeof r?.ua === "string" ? r.ua : undefined } : null;
  } catch (e) {
    // A real browser was refused: a confirmed ban (feeds the bypass).
    if (/cf-hard-block/.test(String((e as Error)?.message ?? e))) markCfHardBlocked(playerUrl);
    return null;
  }
}

// Sources for a player URL, through the same ladder as anime3rb pages: re-arm
// the bypass for a recently banned user, try, and on a confirmed ban start the
// bypass and retry once. Concurrent callers (list build + play) share a load.
async function loadVid3rbSources(playerUrl: string, priority: boolean): Promise<Vid3rbSources | null> {
  const cached = getCachedVid3rbSources(playerUrl);
  if (cached) return cached;
  const running = _vid3rbInflight.get(playerUrl);
  if (running) return running;
  const job = (async () => {
    await bypassEnsureIfRecentlyBlocked().catch(() => {});
    let got = await fetchVid3rbSourcesViaWebView(playerUrl, priority);
    if (!got && isCfHardBlocked(playerUrl) && (await bypassAwaitForBlockedFetch().catch(() => false))) {
      got = await fetchVid3rbSourcesViaWebView(playerUrl, priority);
    }
    if (got) cacheVid3rbSources(playerUrl, got);
    return got;
  })().finally(() => { _vid3rbInflight.delete(playerUrl); });
  _vid3rbInflight.set(playerUrl, job);
  return job;
}

// List the available free resolutions for an anime3rb episode (e.g. [1080, 720,
// 480]) from its player page. Used to expose each quality as a manual server
// choice while also warming the source cache for fast playback.
// Returns [] on any miss so the caller can degrade gracefully.
export async function listVid3rbResolutions(playerUrl: string): Promise<number[]> {
  const got = await loadVid3rbSources(playerUrl, true);
  return got ? got.sources.map((s) => s.res).filter((r) => r > 0) : [];
}

export async function extractVid3rb(playerUrlWithHint: string): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  // An optional `#vid3rb=<res>` fragment selects a specific quality (the
  // multi-quality server list encodes it there); without one we take the
  // highest. The fragment never reaches the network — strip it before the GET.
  let desiredRes = 0;
  let playerUrl = playerUrlWithHint;
  const hashIdx = playerUrlWithHint.indexOf("#vid3rb=");
  if (hashIdx >= 0) {
    desiredRes = parseInt(playerUrlWithHint.slice(hashIdx + "#vid3rb=".length), 10) || 0;
    playerUrl = playerUrlWithHint.slice(0, hashIdx);
  }
  // Fast path: reuse the sources the server-list build already parsed for this
  // player page — skips a full player-page re-fetch (and its potential WebView
  // CF escalation), so playback starts in just the redirect-resolve time. If
  // none of the cached sources can be validated (tokens expired), drop the
  // cache and fall through to a fresh fetch.
  const cached = getCachedVid3rbSources(playerUrl);
  if (cached) {
    const r = await resolveVid3rbFromSources(cached.sources, desiredRes, cached.ua);
    if (r) return r;
    _vid3rbSourcesCache.delete(playerUrl);
  }
  // One retry: a Turnstile token occasionally isn't issued on the first load.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 800));
    const got = await loadVid3rbSources(playerUrl, true);
    if (!got) continue;
    // Hand the native player the RESOLVED files-N CDN URL. The reliability
    // problem was never the resolution — it was vid3rb's unretried redirect hop
    // (see resolveVid3rbCdnUrl) — so resolving it here makes every quality,
    // 1080p included, actually play.
    const r = await resolveVid3rbFromSources(got.sources, desiredRes, got.ua);
    if (r) return r;
    // No edge could be validated (network down?) — return the chosen src and
    // let the native player / self-heal retry, rather than failing the server.
    const top = orderVid3rbSources(got.sources, desiredRes)[0];
    return { url: top.src, type: /\.m3u8(\?|$)/i.test(top.src) ? "hls" : "mp4" };
  }
  return null;
}
