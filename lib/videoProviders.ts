export type ProviderFailureMode = "failed" | "webview";
export type ProviderResolution = "direct" | "directThenWebView" | "webview";

export type ProviderPolicy = {
  patterns: string[];
  rank: number;
  resolution: ProviderResolution;
  failureMode: ProviderFailureMode;
  supported: boolean;
  downloadable?: boolean;
  adaptive?: boolean;
};

export const STREAM_BUFFER_POLICY = {
  lowBufferSeconds: 12,
  unhealthySwitchMs: 7_000,
  recoveryBufferSeconds: 30,
  recoveryStableMs: 120_000,
} as const;

export const VIDEO_USER_AGENT =
  "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

export function witanimeGateSource(raw: string, settings: { sandbox?: string | false; referrerPolicy?: string } = {}): { html: string; baseUrl: string } | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.origin !== "https://witanime.site" || !/^\/watch\/stream-gate\/[a-f0-9]{64}$/.test(url.pathname)) return null;
  // Gates require an iframe request; opening one as the main document returns 404.
  const sandbox = settings.sandbox === false ? "" : ` sandbox="${typeof settings.sandbox === "string" && /^[a-z][a-z -]*$/i.test(settings.sandbox) ? settings.sandbox : "allow-scripts allow-same-origin allow-presentation allow-forms allow-orientation-lock"}"`;
  const referrerPolicy = settings.referrerPolicy === "origin" ? "origin" : "no-referrer";
  return {
    html: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;background:#000}</style></head><body><iframe src="${url.origin}${url.pathname}"${sandbox} referrerpolicy="${referrerPolicy}" allow="autoplay *; encrypted-media *; picture-in-picture *; fullscreen *" allowfullscreen></iframe></body></html>`,
    baseUrl: url.origin + "/",
  };
}

export function createGenerationGuard() {
  let current = 0;
  return {
    next: () => ++current,
    isCurrent: (generation: number) => generation === current,
  };
}

export function episodeNumberFromUrl(raw: string): number | null {
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch {}
  const match = decoded.match(/الحلقة[\s_-]*(\d+)/) || decoded.match(/\/(?:episode|watch)\/[^/]+\/(\d+)(?:\/|$)/i);
  if (match) return parseInt(match[1], 10);
  // Movies carry no number (witanime /watch/movie/<slug>, anime4up
  // /episode/فيلم-<slug>/) but are episode 1 on every other source — without
  // this, the anime3rb + MAL lookups were skipped for every movie.
  return /\/watch\/movie\/|\/movie\/|\/episode\/فيلم-/i.test(decoded) ? 1 : null;
}

export function anime4upEpisodeUrl(title: string, episodeNumber: number): string | null {
  const slug = String(title || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug ? `https://w1.anime4up.rest/episode/انمي-${slug}-الحلقة-${episodeNumber}-مترجمة/` : null;
}

export function preferredAnime4upEpisodeUrl(explicit?: string | null, harvested?: string | null): string | null {
  return explicit || harvested || null;
}

// Ordered: specific aliases must match before the generic fallback.
export const PROVIDER_POLICIES: Record<string, ProviderPolicy> = {
  anime4upcdn: { patterns: ["anime4up-s\\d", "44y4h0r\\.shop", "z4m2r9t\\.shop", "k1c6x8p\\.shop"], rank: 0, resolution: "direct", failureMode: "failed", supported: true, adaptive: true },
  mp4upload: { patterns: ["mp4upload"], rank: 1, resolution: "directThenWebView", failureMode: "failed", supported: true, downloadable: true },
  dailymotion: { patterns: ["dailymotion", "dai\\.ly"], rank: 0, resolution: "directThenWebView", failureMode: "failed", supported: true, adaptive: true },
  streamwish: { patterns: ["streamwish", "hlswish", "wishembed", "wishfast", "hgcloud", "jwembed", "vibuxer", "audinifer", "masukestin", "hanerix", "playerwish"], rank: 2, resolution: "directThenWebView", failureMode: "failed", supported: true, adaptive: true },
  voe: { patterns: ["voe\\."], rank: 4, resolution: "directThenWebView", failureMode: "failed", supported: true, adaptive: true },
  share4max: { patterns: ["share4max", "megamax"], rank: 7, resolution: "directThenWebView", failureMode: "failed", supported: true },
  streamruby: { patterns: ["rubyvidhub", "streamruby", "rubystm", "ruby"], rank: 7, resolution: "directThenWebView", failureMode: "failed", supported: true },
  doodstream: { patterns: ["doodstream", "dood\\.", "dsvplay", "d-s\\.io", "vidply", "ds2play", "ds2video", "d0o0d", "do0od", "all3do", "doply", "playmogo"], rank: 5, resolution: "directThenWebView", failureMode: "failed", supported: true },
  uqload: { patterns: ["uqload", "savefiles\\.com"], rank: 8, resolution: "directThenWebView", failureMode: "failed", supported: true },
  mixdrop: { patterns: ["mixdrop", "mxdrop", "mixdrp", "mdbekjwqa", "mdy48tn97"], rank: 6, resolution: "directThenWebView", failureMode: "failed", supported: true, downloadable: true },
  okru: { patterns: ["ok\\.ru", "odnoklassniki"], rank: 6, resolution: "directThenWebView", failureMode: "failed", supported: true, adaptive: true },
  videas: { patterns: ["app\\.videas\\.fr"], rank: 3, resolution: "directThenWebView", failureMode: "failed", supported: true },
  videa: { patterns: ["videa\\.", "vidvaita", "vidit", "videakid"], rank: 3, resolution: "directThenWebView", failureMode: "failed", supported: true },
  vk: { patterns: ["vk\\.com", "vkvideo\\.ru"], rank: 11, resolution: "directThenWebView", failureMode: "failed", supported: true },
  vikingfile: { patterns: ["vik(?:i|1)ngfile"], rank: 8, resolution: "directThenWebView", failureMode: "failed", supported: true },
  mega: { patterns: ["mega\\.nz"], rank: 12, resolution: "direct", failureMode: "failed", supported: true },
  vid3rb: { patterns: ["vid3rb", "anime3rb"], rank: -1, resolution: "direct", failureMode: "failed", supported: true, downloadable: true },
  // witanime's "google" server: Drive's /preview player. Direct = the original
  // upload via drive.usercontent; failureMode webview keeps the Drive player
  // as a fallback when Google refuses the download (quota exceeded).
  gdrive: { patterns: ["drive\\.google\\.com", "docs\\.google\\.com\\/file", "drive\\.usercontent\\.google\\.com"], rank: 6, resolution: "directThenWebView", failureMode: "webview", supported: true, downloadable: true },
  luluvdo: { patterns: ["luluvdo", "lulustream", "luluvid"], rank: 9, resolution: "directThenWebView", failureMode: "failed", supported: true },
  yonaplay: { patterns: ["yonaplay"], rank: 99, resolution: "webview", failureMode: "failed", supported: false },
  generic: { patterns: [], rank: 10, resolution: "webview", failureMode: "webview", supported: true },
};

const PROVIDER_ENTRIES = Object.entries(PROVIDER_POLICIES).filter(([id]) => id !== "generic");

export function classifyProvider(url: string): string {
  const value = String(url || "").toLowerCase();
  for (const [id, policy] of PROVIDER_ENTRIES) {
    if (policy.patterns.some((pattern) => new RegExp(pattern, "i").test(value))) return id;
  }
  return "generic";
}

export function classifyProviderWithName(url: string, name: string): string {
  const provider = classifyProvider(url);
  if (provider !== "generic") return provider;
  if (/anime4up\s*\d/i.test(name)) return "anime4upcdn";
  if (/doodstream/i.test(name)) return "doodstream";
  return provider;
}

export function providerClassifierScript(functionName = "provider"): string {
  const lines = PROVIDER_ENTRIES.map(([id, policy]) => {
    const condition = policy.patterns
      .map((pattern) => `new RegExp(${JSON.stringify(pattern)},'i').test(url)`)
      .join("||");
    return `if(${condition})return ${JSON.stringify(id)};`;
  });
  return `function ${functionName}(url){url=String(url||'').toLowerCase();${lines.join("")}return 'generic';}`;
}

export function providerPolicy(provider: string): ProviderPolicy {
  return PROVIDER_POLICIES[provider] || PROVIDER_POLICIES.generic;
}

export function providerRank(provider: string): number {
  return providerPolicy(provider).rank;
}

export function providerFailureMode(provider?: string): ProviderFailureMode {
  return providerPolicy(provider || "generic").failureMode;
}

export function isProviderSupported(provider: string): boolean {
  return providerPolicy(provider).supported;
}

export function isDirectProvider(provider: string): boolean {
  const policy = providerPolicy(provider);
  return policy.supported && policy.resolution !== "webview";
}

// Providers resolveVideoFresh (lib/api.ts) can turn into a media URL without
// a WebView. Everything else (vikingfile, okru, dailymotion, unknown "generic"
// hosts, WitAnime gates) only plays through a 40s hidden-WebView scrape or an
// embedded web player — the "servers that don't work" in the picker.
const NATIVE_EXTRACTOR_PROVIDERS = new Set([
  "vid3rb", "anime4upcdn", "mp4upload", "streamwish", "voe", "share4max", "streamruby",
  "doodstream", "uqload", "mixdrop", "videas", "videa", "vk", "mega", "gdrive", "luluvdo", "local",
]);

export function hasNativeExtractor(provider: string): boolean {
  return NATIVE_EXTRACTOR_PROVIDERS.has(provider);
}

export function isDownloadProvider(provider: string): boolean {
  return providerPolicy(provider).downloadable === true;
}

/** A server is downloadable when its resolved media is a reachable progressive
 * file. Provider flags are only a pre-resolution hint; several mirrors switch
 * between HLS and MP4 per episode, so the final URL is the source of truth. */
export function isResolvedDownloadServer(server: {
  provider: string;
  videoUrl?: string | null;
}): boolean {
  const videoUrl = server.videoUrl || "";
  return isDirectProvider(server.provider) &&
    validateMediaUrl(videoUrl, server.provider) &&
    videoContentType(videoUrl, server.provider) === "progressive";
}

export function providerSupportsAdaptivePlayback(provider: string): boolean {
  return providerPolicy(provider).adaptive === true;
}

export function bufferAheadSeconds(currentTime: number, bufferedPosition: number): number | null {
  if (!Number.isFinite(currentTime) || !Number.isFinite(bufferedPosition) || bufferedPosition < 0) return null;
  return Math.max(0, bufferedPosition - currentTime);
}

export function isUnhealthyBufferSample(
  status: string,
  currentTime: number,
  bufferAhead: number | null,
  previousBufferAhead: number | null,
): boolean {
  if (currentTime <= 0) return false;
  if (status === "loading") return true;
  if (bufferAhead == null || previousBufferAhead == null) return false;
  return bufferAhead < STREAM_BUFFER_POLICY.lowBufferSeconds && bufferAhead <= previousBufferAhead + 0.25;
}

export function updateBufferRiskMs(currentMs: number, unhealthy: boolean, elapsedMs = 1_000): number {
  return unhealthy
    ? currentMs + elapsedMs
    : Math.max(0, currentMs - elapsedMs * 2);
}

export function isStableBufferSample(status: string, bufferAhead: number | null): boolean {
  return status === "readyToPlay" && bufferAhead != null && bufferAhead >= STREAM_BUFFER_POLICY.recoveryBufferSeconds;
}

export function qualityScore(name: string): number {
  const value = String(name || "").toLowerCase();
  if (value.includes("fhd") || value.includes("1080")) return 3;
  if (value.includes("hd") || value.includes("720")) return 2;
  if (value.includes("sd") || value.includes("480") || value.includes("360")) return 0;
  return 1;
}

export function sortVideoServers<T extends { name: string; provider: string }>(servers: T[]): T[] {
  return [...servers].sort((a, b) =>
    providerRank(a.provider) - providerRank(b.provider) || qualityScore(b.name) - qualityScore(a.name));
}

export function selectWarmupServers<T extends { name: string; provider: string }>(servers: T[], limit = 5): T[] {
  // One server per provider before a second quality of the same one: the
  // three vid3rb qualities share ONE file box, so warming all three said
  // nothing new when that box's route crawled, and the first alternative was
  // only resolved (and speed-measured) after the user sat through it.
  const sorted = sortVideoServers(servers.filter((server) => isDirectProvider(server.provider)));
  const picked: T[] = [];
  const seenProviders = new Set<string>();
  for (const server of sorted) {
    if (picked.length >= limit) break;
    if (seenProviders.has(server.provider)) continue;
    seenProviders.add(server.provider);
    picked.push(server);
  }
  for (const server of sorted) {
    if (picked.length >= limit) break;
    if (!picked.includes(server)) picked.push(server);
  }
  return picked;
}

export function selectServerCandidates<T extends { provider: string }>(servers: readonly T[]): T[] {
  return servers.filter((server) => isDirectProvider(server.provider));
}

export function selectDownloadCandidates<
  T extends { id?: string; name: string; provider: string; iframeUrl: string; videoUrl?: string },
>(groups: readonly (readonly T[])[]): (T & { id: string; quality: string })[] {
  return mergeVideoServers(groups)
    // Before resolution, retain the two historically proven progressive
    // providers. Once a media URL is present, accept every provider that
    // actually resolved to a progressive file and reject HLS-only mirrors.
    .filter((server) => server.videoUrl
      ? isResolvedDownloadServer(server)
      : isDownloadProvider(server.provider))
    .map((server) => ({
      ...server,
      quality: qualityScore(server.name) === 3
        ? "FHD"
        : qualityScore(server.name) === 2
          ? "HD"
          : qualityScore(server.name) === 0 ? "SD" : "",
    }));
}

export function serverCandidateSignature(servers: readonly { provider: string; iframeUrl: string; source?: string }[]): string {
  return servers.map((server) => `${server.source || ""}|${server.provider}|${server.iframeUrl}`).join("\n");
}

export function mergeVideoServers<T extends { id?: string; name: string; provider: string; iframeUrl: string }>(
  groups: readonly (readonly T[])[],
): (T & { id: string })[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const group of groups) {
    for (const server of group) {
      const iframeUrl = normalizeServerUrl(server.iframeUrl);
      const dedupeKey = serverDedupeKey(iframeUrl);
      const provider = server.provider || classifyProvider(iframeUrl);
      if (!iframeUrl || !isProviderSupported(provider) || seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      merged.push({ ...server, provider, iframeUrl });
    }
  }
  return sortVideoServers(merged).map((server, index) => ({ ...server, id: String(index) }));
}

/** Keep resolved native streams plus providers that intentionally play in the
 * visible WebView (including Witanime's session-bound stream gates). */
export function mergePlayableServers<T extends {
  id?: string; name: string; provider: string; iframeUrl: string; videoUrl?: string;
}>(candidates: readonly T[], playable: readonly T[]): (T & { id: string })[] {
  // Keep every discovered server visible. Pre-resolution is an optimization,
  // not an eligibility check: a provider may need the user's live WebView/
  // cookie session and still resolve successfully when selected.
  return mergeVideoServers([playable, candidates]);
}

export function normalizeServerUrl(raw: string): string {
  const value = String(raw || "").trim();
  if (!value) return "";
  try {
    const url = new URL(value.startsWith("//") ? `https:${value}` : value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
    // anime4up's MAL-addressed players are linked on rotating hosts that all
    // redirect to w1.anime4up.rest — one canonical URL, so every merge (lists
    // AND the watch screen's iframeUrl map) sees the same server once.
    if (/^\/anime4up-s\d+\/mal\/\d+\/\d+(?:\/|$)/i.test(url.pathname)) url.host = "w1.anime4up.rest";
    return url.toString();
  } catch {
    return "";
  }
}

function serverDedupeKey(raw: string): string {
  try {
    const url = new URL(raw);
    if (!/^#vid3rb=\d+$/i.test(url.hash)) url.hash = "";
    return url.toString();
  } catch {
    return raw;
  }
}

const MEDIA_DECOY_RE =
  /test-videos\.co\.uk|bigbuckbunny|sample[-_.]|placeholder|tos\.mp4|googleapis\.com\/.*oggtheora|\/lol\/file\.mp4|doubleclick|adserv|\/vast|preroll|\/ads\//i;

export function validateMediaUrl(raw: string, provider = "generic"): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (MEDIA_DECOY_RE.test(raw) || /\/embed(?:[-/]|$)|\/e\/[^/]*\.(?:mp4|m3u8)/i.test(url.pathname)) return false;
    if (provider === "mp4upload") {
      return (url.hostname === "mp4upload.com" || url.hostname.endsWith(".mp4upload.com")) &&
        url.pathname.toLowerCase().endsWith(".mp4");
    }
    // Anime4up's CDN serves extension-less, token-signed HLS URLs
    // (https://cdnN.<edge>.shop/?token=…), so the generic media-extension rule
    // below would reject every valid extraction.
    if (provider === "anime4upcdn") {
      return url.searchParams.has("token") || /\.(?:m3u8|mp4)$/i.test(url.pathname);
    }
    if (provider === "vid3rb" && /(^|\.)vid3rb\.com$/i.test(url.hostname)) {
      return /\.(?:m3u8|mp4)$/i.test(url.pathname) || /^\/video\//i.test(url.pathname);
    }
    if (provider === "doodstream" && url.searchParams.has("token") && url.searchParams.has("expiry")) return true;
    if (provider === "gdrive" && /^drive\.usercontent\.google\.com$/i.test(url.hostname)) return url.pathname === "/download" && url.searchParams.has("id");
    if (provider === "vikingfile") return /\.(?:mp4|mkv|webm|ogg)$/i.test(url.pathname);
    if (provider === "vk" && /(^|\.)(?:vkuser\.net|okcdn\.ru)$/i.test(url.hostname)) return url.searchParams.has("sig") && url.searchParams.has("expires");
    if (provider === "dailymotion" && /(^|\.)(?:dailymotion\.com|dmcdn\.net)$/i.test(url.hostname)) return true;
    if (provider === "okru" && /(^|\.)(?:ok\.ru|mycdn\.me|okcdn\.)/i.test(url.hostname)) return true;
    if (/videa\.hu$/i.test(url.hostname) && /\/static\//i.test(url.pathname) && url.searchParams.has("md5")) return true;
    return /\.(?:m3u8|mp4)(?:$|\?)/i.test(raw);
  } catch {
    return false;
  }
}

export async function validateDirectServers<
  T extends { provider: string; iframeUrl: string },
>(
  servers: readonly T[],
  resolve: (server: T) => Promise<string | null>,
  onUpdate?: (servers: (T & { videoUrl: string })[]) => void,
): Promise<(T & { videoUrl: string })[]> {
  const candidates = servers.filter((server) => isDirectProvider(server.provider));
  const playable = new Map<string, T & { videoUrl: string }>();
  await Promise.all(candidates.map(async (server) => {
    try {
      const videoUrl = await resolve(server);
      if (!videoUrl || !validateMediaUrl(videoUrl, server.provider)) return;
      playable.set(server.iframeUrl, { ...server, videoUrl });
      onUpdate?.(candidates.flatMap((candidate) => {
        const resolved = playable.get(candidate.iframeUrl);
        return resolved ? [resolved] : [];
      }));
    } catch {}
  }));
  return candidates.flatMap((server) => {
    const resolved = playable.get(server.iframeUrl);
    return resolved ? [resolved] : [];
  });
}

export function videoContentType(videoUrl: string, provider = "generic"): "hls" | "progressive" {
  if (/\.m3u8(?:\?|$)/i.test(videoUrl)) return "hls";
  // Anime4up's CDN URLs carry no extension — the resolver always returns HLS.
  if (provider === "anime4upcdn" && !/\.mp4(?:\?|$)/i.test(videoUrl)) return "hls";
  if (["streamwish", "voe", "dailymotion", "okru"].includes(provider) && !/\.mp4(?:\?|$)/i.test(videoUrl)) return "hls";
  return "progressive";
}

export function videoPlaybackHeaders(videoUrl: string, iframeUrl: string, provider = "generic"): Record<string, string> {
  const headers: Record<string, string> = { "User-Agent": VIDEO_USER_AGENT, Connection: "keep-alive" };
  // Anime4up's CDN accepts the signed token without a Referer (its own player
  // fetches it with credentials omitted); sending a Referer/Origin from the
  // embed host can trip the WAF, so keep this request bare.
  if (provider === "anime4upcdn") return headers;
  // Drive's download endpoint is a plain cookieless file URL; an Origin/Referer
  // from the witanime gate or drive.google.com only invites a CORS-style 403.
  if (provider === "gdrive") return headers;
  let referer = "";
  let origin = "";
  try {
    const host = new URL(videoUrl).hostname.toLowerCase();
    if (provider === "mp4upload" || /mp4upload/.test(host)) referer = "https://www.mp4upload.com/";
    else if (provider === "vid3rb" || /vid3rb|anime3rb/.test(host)) referer = "https://anime3rb.com/";
    else if (provider === "streamwish") {
      const root = host.split(".").slice(-2).join(".");
      referer = `https://${root}/`;
      origin = `https://${root}`;
    }
    else if (provider === "voe") { referer = "https://voe.sx/"; origin = "https://voe.sx"; }
    else if (provider === "okru") { referer = "https://ok.ru/"; origin = "https://ok.ru"; }
    else if (provider === "dailymotion") { referer = "https://www.dailymotion.com/"; origin = "https://www.dailymotion.com"; }
    else if (provider === "videa" || provider === "videas") referer = "https://videa.hu/";
    else if (provider === "vk") { referer = "https://vk.com/"; origin = "https://vk.com"; }
    else if (provider === "doodstream") referer = iframeUrl ? `${new URL(iframeUrl).origin}/` : `https://${host}/`;
    else {
      const sourceOrigin = iframeUrl ? new URL(iframeUrl).origin : new URL(videoUrl).origin;
      referer = `${sourceOrigin}/`;
      origin = sourceOrigin;
    }
  } catch {}
  if (referer) headers.Referer = referer;
  if (origin) headers.Origin = origin;
  return headers;
}

type MediaProbeFetch = (
  url: string, init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; headers?: { get(name: string): string | null };
  url?: string; text?(): Promise<string> }>;

// Check playlists as the player does. A 200 on the master alone can hide a
// deleted rendition, a login page or an edge that refuses segment requests.
export async function probeMediaUrl(
  url: string,
  headers: Record<string, string>,
  fetcher: MediaProbeFetch = fetch,
  timeoutMs = 8000,
  type?: string,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = controller.signal;
  const isMedia = (res: Awaited<ReturnType<MediaProbeFetch>>) =>
    res.ok && !/text\/html|application\/(?:json|xhtml)/i.test(res.headers?.get("content-type") || "");
  try {
    const hls = type === "hls" || /\.m3u8(?:[?#]|$)/i.test(url);
    if (hls) {
      for (let depth = 0; depth < 3; depth++) {
        const res = await fetcher(url, { headers, signal });
        if (!isMedia(res) || !res.text || Number(res.headers?.get("content-length")) > 2_000_000) return false;
        const playlist = (await res.text()).trim();
        if (!playlist.startsWith("#EXTM3U")) return false;
        const first = playlist.split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith("#"));
        if (!first) return false;
        const next = new URL(first, res.url || url);
        if (!/^https?:$/.test(next.protocol) || next.username || next.password ||
            (url.startsWith("https:") && next.protocol !== "https:")) return false;
        url = next.href;
        if (playlist.includes("#EXTINF:")) break;
        if (depth === 2 || !playlist.includes("#EXT-X-STREAM-INF:")) return false;
      }
    }
    const res = await fetcher(url, { headers: { ...headers, Range: hls ? "bytes=0-511" : "bytes=0-1" }, signal });
    return isMedia(res) && (res.status === 200 || res.status === 206)
      && res.headers?.get("content-length") !== "0";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
