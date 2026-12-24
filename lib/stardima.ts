import type { AnimeDetail, CompleteVideoServersOptions, Episode, VideoServer } from "./api";
import { classifyProvider, providerRank } from "./videoProviders";

export type DubSection = "series" | "films" | "summer" | "search";
export type DubTitle = {
  href: string;
  title: string;
  image?: string;
  audio: string;
  kind: string;
};

const origin = "https://www.stardima.com";

export function catalogUrl(section: DubSection, page: number, query: string) {
  // The site's language=dub omits مدبلج فصحى. Inspect each card instead.
  if (section === "summer" || section === "search") {
    const term = section === "summer" ? "صيف" : query.trim();
    return origin + "/search?query=" + encodeURIComponent(term) + "&page=" + page;
  }
  return origin + (section === "series" ? "/mosalsalat" : "/aflam") + "?page=" + page;
}

function plain(value = "") {
  return value.replace(/<[^>]*>/g, "").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

export function parseDubPage(html: string, page: number) {
  const last = Number(html.match(/data-last-page=["'](\d+)["']/)?.[1]);
  if (!last) throw new Error("Missing Stardima catalog");
  const items = new Map<string, DubTitle>();
  let labels = 0;
  // Keep the caption scoped to its own poster, even if an adjacent card is incomplete.
  for (const card of html.split(/<img\b/i).slice(1)) {
    const link = card.match(/<a\b[^>]*\bhref=["'](?:https:\/\/(?:www\.)?stardima\.com)?\/(tvshow|movie)\/([\w-]+)(\/play\/\d+)?\/?["']/i);
    const caption = card.match(/<h4\b[^>]*>([\s\S]*?)<\/h4>\s*<p\b[^>]*>([^<]+)<\/p>/i);
    if (!link || !caption) continue;
    labels++;
    const audio = plain(caption[2]);
    // Search returns individual episodes after its series results. Group them
    // by the parent show so twenty matches don't create twenty identical cards.
    const title = link[3] ? plain(card.match(/<\/h3>[\s\S]*?<p\b[^>]*>([^<]*)<\/p>/i)?.[1]) : plain(caption[1]);
    if (!title || !/^مدبلج(?:ة)?(?:\s|$)/.test(audio) || audio.includes("مترجم")) continue;
    const href = origin + "/" + link[1] + "/" + link[2];
    if (link[3] && items.has(href)) continue;
    const image = card.match(/^[^>]*?\bsrc=["'](https:\/\/(?:(?:www\.)?stardima\.com\/storage|image\.tmdb\.org\/t\/p|imgsrv\.crunchyroll\.com)\/[^"'<>]+)["']/i)?.[1];
    items.set(href, { href, title, audio, image,
      kind: link[1] === "movie" ? "فيلم" : "مسلسل" });
  }
  if (!labels && !/لا توجد اي نتائج|لم يتم العثور/.test(html)) throw new Error("Unknown Stardima layout");
  return { items: Array.from(items.values()), more: page < last };
}

export async function fetchDubPage(section: DubSection, page: number, query: string, controller: AbortController) {
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(catalogUrl(section, page, query), { signal: controller.signal });
    if (!res.ok) throw new Error("Stardima HTTP " + res.status);
    return parseDubPage(await res.text(), page);
  } finally {
    clearTimeout(timer);
  }
}

// Trending includes subtitled and subscriber-only titles. Only re-order
// already verified dubbed catalog entries, never add an unverified title.
export function rankDubbed(items: DubTitle[], html: string): DubTitle[] {
  const block = html.split(/الرائج\s*<\/h2>/)[1]?.split(/<h2\b/)[0] || "";
  const order = new Map<string, number>();
  for (const slide of block.split("embla__slide").slice(1)) {
    const path = slide.match(/href=["'](?:https:\/\/www\.stardima\.com)?(\/(?:tvshow|movie)\/[\w-]+)\/?["']/)?.[1];
    if (path && !order.has(origin + path)) order.set(origin + path, order.size);
  }
  return [...items].sort((a, b) => (order.get(a.href) ?? Infinity) - (order.get(b.href) ?? Infinity));
}

const hub = "https://v2.hyperwatching.com";
const embeds = new Map<string, string>();
const hubPattern = /^https:\/\/v2\.hyperwatching\.com\/watch\/[\w-]+$/;

async function read(url: string, referer: string, json = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, { signal: controller.signal,
      headers: { Referer: referer, Accept: json ? "application/json" : "text/html" } });
    if (!response.ok) throw new Error("تعذّر الاتصال بستارديما");
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

async function pooled<T>(items: T[], work: (item: T, index: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      await work(items[index], index);
    }
  }));
}

export async function dubDetail(href: string): Promise<AnimeDetail> {
  const match = href.match(/^https:\/\/www\.stardima\.com\/(tvshow|movie)\/([\w-]+)\/?$/);
  if (!match) throw new Error("رابط غير صالح");
  const [, kind, slug] = match;
  const html = await read(href, origin + "/");
  const meta = (key: string) => plain(html.match(new RegExp('<meta property="og:' + key + '" content="([^"]*)"'))?.[1]);
  const title = meta("title").split("|")[0].trim();
  const poster = meta("image");
  const episodes: Episode[] = [];
  if (kind === "movie") {
    const play = origin + "/play/" + slug;
    if (html.includes('href="' + play + '"')) episodes.push({ title, type: "فيلم", number: 1, screenshot: poster, href: play });
  } else {
    const first = meta("video");
    if (!first.startsWith(origin + "/tvshow/" + slug + "/play/") || !/\/play\/\d+$/.test(first))
      throw new Error("لا توجد حلقات متاحة");
    const player = await read(first, href);
    const seasons = Array.from(new Set(Array.from(player.matchAll(/data-season-id="(\d+)"/g), m => m[1])));
    const groups: Episode[][] = [];
    await pooled(seasons, async (id, index) => {
      const season = JSON.parse(await read(origin + "/series/season/" + id + "?X-Requested-With=XMLHttpRequest", first, true));
      if (season.series_id !== slug || !Array.isArray(season.episodes)) throw new Error("تعذّر تحميل الموسم");
      const rows: Episode[] = [];
      for (const ep of season.episodes) {
        if (ep.is_exclusive || !Number.isSafeInteger(ep.id) || !Number.isFinite(Number(ep.episode_number))) continue;
        const link = origin + "/tvshow/" + slug + "/play/" + ep.id;
        if (hubPattern.test(ep.watch_url)) {
          if (embeds.size >= 600) embeds.delete(embeds.keys().next().value!);
          embeds.set(link, ep.watch_url);
        }
        rows.push({ href: link, title: plain(ep.title), number: Number(ep.episode_number), type: "حلقة", screenshot: poster });
      }
      groups[index] = rows.sort((a, b) => a.number - b.number);
    });
    // The existing player keys next/previous and watch progress by episode number.
    for (const group of groups) for (const ep of group) {
      if (groups.length > 1) ep.number = episodes.length + 1;
      episodes.push(ep);
    }
  }
  if (!title || !episodes.length) throw new Error("لا توجد حلقات متاحة حالياً");
  return { title, poster, banner: poster, synopsis: meta("description"), genres: ["مدبلج"],
    rating: null, metadata: { "المصدر": "ستارديما", "الصوت": "مدبلج بالعربية" },
    externalLinks: [], relatedAnime: [], totalEpisodes: episodes.length, episodes };
}

export function nativeServer(raw: string, id: number, name: string) {
  if (typeof raw !== "string") return null;
  const wrapped = raw.match(/^https:\/\/iimag\.top\/embed2\/\?id=([^&]+)/);
  if (wrapped) {
    try { raw = decodeURIComponent(wrapped[1]); } catch { return null; }
  }
  if (!/^https:\/\/(?:[\w-]+\.)*(?:lulustream\.com|uqload\.[a-z]+|mixdrop\.[a-z]+|savefiles\.com|hgcloud\.to|streamwish\.[a-z]+|mp4upload\.com)\/[^\s\\]+$/i.test(raw)) return null;
  const provider = classifyProvider(new URL(raw).origin);
  if (provider === "generic") return null;
  const iframeUrl = provider === "mixdrop" ? raw.replace("/f/", "/e/") : raw;
  return { id: "stardima-" + id, name, provider, iframeUrl, source: "stardima" };
}

type DubServer = VideoServer & { source: string };
export async function dubServers(options: CompleteVideoServersOptions, resolve: (s: DubServer) => Promise<string | null>) {
  const url = options.episodeUrl;
  const match = url.match(/^https:\/\/www\.stardima\.com\/(?:tvshow\/([\w-]+)\/play\/\d+|play\/([\w-]+))\/?$/);
  if (!match) throw new Error("رابط غير صالح");
  const animeHref = origin + (match[1] ? "/tvshow/" + match[1] : "/movie/" + match[2]);
  const embed = (!options.force && embeds.get(url)) ||
    (await read(url, animeHref)).match(/<iframe\b[^>]*\bsrc="(https:\/\/v2\.hyperwatching\.com\/watch\/[\w-]+)"/)?.[1];
  if (!embed || !hubPattern.test(embed)) throw new Error("لا يتوفر مشغّل لهذه الحلقة");
  const page = (await read(embed, origin + "/")).match(/data-page="([^"]+)"/)?.[1];
  if (!page) throw new Error("تعذّر تحميل السيرفرات");
  const video = JSON.parse(page.replace(/&quot;/g, '"').replace(/&amp;/g, "&")).props.video;
  const links: {id: number; name: string; status: string; is_vip: boolean}[] = video.servers;
  const servers: DubServer[] = [];
  const payload = () => ({ success: servers.length > 0, data: { animeHref, animeTitle: options.animeTitle || "",
    episodeTitle: options.episodeNumber ? "الحلقة " + options.episodeNumber : options.animeTitle || "",
    serverCount: servers.length, servers: [...servers], navigation: { prev: null, next: null } } });
  const rank = (name: string) => providerRank(name === "Streamhg" ? "streamwish" : classifyProvider(name));
  await pooled(links.filter(x => x.status === "completed" && !x.is_vip && Number.isSafeInteger(x.id))
    .sort((a, b) => rank(a.name) - rank(b.name)), async link => {
    try {
      const data = JSON.parse(await read(hub + "/embed/" + embed.slice(embed.lastIndexOf("/") + 1) + "/server/" + link.id + "/url", embed, true));
      const server = nativeServer(data.watch_url, link.id, link.name);
      if (!server) return;
      const videoUrl = await resolve(server);
      if (!videoUrl || servers.some(s => s.iframeUrl === server.iframeUrl)) return;
      servers.push({ ...server, videoUrl });
      options.onPartial?.(payload());
    } catch { /* One unavailable host must not take down the remaining mirrors. */ }
  });
  return payload();
}
