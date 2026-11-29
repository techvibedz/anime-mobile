// Live health checks for the admin App Health panel (app/admin/health.tsx).
//
// Every check runs ON THE PHONE through the app's own code paths (the same
// direct parsers, WebView fallbacks, extractors and APIs users hit), so the
// panel answers "does this work for a user right now" rather than "is the
// site up". Nothing here throws: each step is timed and recorded as ok / slow
// / fail, and lib/healthCheckCore.ts rolls the steps up into a status.

import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import {
  fetchWitHomeDirect,
  searchWitanimeDirect,
  scrapeWitanimeEpisodePageDirect,
  fetchAnime4upHomeDirect,
  searchAnime4upDirectList,
  fetchAnime4upSeasonListing,
  scrapeAnime4upEpisodePageDirect,
  fetchAnime3rbHomeDirect,
  searchAnime3rbDirect,
  scrapeAnime3rbTitlePage,
  scrapeAnime3rbEpisodeServers,
} from "./scraper/direct";
import { scrapeWitanimeHome, scrapeVideoServers, type RawServer } from "./scraper";
import { resolveVideo } from "./api";
import { probeMediaUrl, videoPlaybackHeaders, VIDEO_USER_AGENT } from "./videoProviders";
import { MANGA_SOURCES } from "./manga/api";
import { chapterImageReferer, probePageAlive } from "./manga/readable";
import type { MangaSourceId } from "./manga/types";
import { anilistPost } from "./animeInfo";
import { supabase, isSupabaseConfigured } from "./supabase";
import {
  agoLabel, crowdStatus, logStatus, rollUpStatus, stepStatusFor, summarizeSteps, liveSourceResults, liveVideoResults,
  type HealthGroupId, type HealthResult, type HealthStatus, type HealthStep, type LiveCounter,
} from "./healthCheckCore";

export * from "./healthCheckCore";

const STEP_TIMEOUT_MS = 30_000;
// "Slow" thresholds are deliberately generous: a step only counts as slow when
// a user would clearly feel it, not on ordinary network jitter (a tight 6s cut
// made the same check flip between healthy and slow from run to run).
const PAGE_SLOW_MS = 25_000;
const VIDEO_SLOW_MS = 25_000;
/** Direct video extraction is normally 0.1–9s; a stall past this is cut and
 * retried once (vid3rb's edge occasionally hangs a single request). */
const VIDEO_DIRECT_TIMEOUT_MS = 12_000;
/** A manga page that takes longer than this is broken from a reader's view
 * (mangawy's dead backend used to burn the full 30s before failing). */
const MANGA_STEP_TIMEOUT_MS = 15_000;
/** Public APIs answer in <1s when up; a dead one (Jikan) shouldn't hold the run. */
const SERVICE_TIMEOUT_MS = 6_000;
const RETRY_DELAY_MS = 1_500;
/** A failure this fast is worth one retry (blip / rate-limit / reset); a step
 * that already burned its whole timeout is not retried (bounds run time). */
const RETRY_IF_FAILED_WITHIN_MS = 15_000;
const CACHE_KEY = "@admin_health_v1";

/* ── step runner ───────────────────────────────────────────────────────── */

function withTimeout<T>(p: Promise<T>, ms = STEP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`انتهت المهلة (${Math.round(ms / 1000)} ث)`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

type Attempt<T> = { value: NonNullable<T>; detail: string; ms: number } | { error: string; ms: number };

async function attempt<T>(
  run: () => Promise<T>,
  ok: (value: NonNullable<T>) => string | null,
  timeoutMs?: number,
): Promise<Attempt<T>> {
  const t0 = Date.now();
  try {
    const value = await withTimeout(run(), timeoutMs);
    const ms = Date.now() - t0;
    const detail = value == null ? null : ok(value as NonNullable<T>);
    if (value == null || detail == null) return { error: "لا توجد نتائج", ms };
    return { value: value as NonNullable<T>, detail, ms };
  } catch (e: any) {
    return { error: String(e?.message ?? e).slice(0, 140), ms: Date.now() - t0 };
  }
}

/** Run one step. `ok` returns a detail string on success or null on failure;
 * throwing also counts as failure. A quick failure is retried once, so a
 * single network blip doesn't mark a working source broken for the run. */
async function step<T>(
  steps: HealthStep[],
  label: string,
  run: () => Promise<T>,
  ok: (value: NonNullable<T>) => string | null,
  opts: { critical?: boolean; slowMs?: number; timeoutMs?: number; retry?: boolean; retryWithinMs?: number } = {},
): Promise<NonNullable<T> | null> {
  let a = await attempt(run, ok, opts.timeoutMs);
  let retried = false;
  if ("error" in a && opts.retry !== false && a.ms < (opts.retryWithinMs ?? RETRY_IF_FAILED_WITHIN_MS)) {
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    retried = true;
    a = await attempt(run, ok, opts.timeoutMs);
  }
  if ("error" in a) {
    steps.push({ label, status: "fail", ms: a.ms, detail: retried ? `${a.error} (فشل مرتين)` : a.error, critical: opts.critical });
    return null;
  }
  steps.push({
    label,
    status: stepStatusFor(a.ms, opts.slowMs ?? PAGE_SLOW_MS),
    ms: a.ms,
    detail: retried ? `${a.detail} · نجح في المحاولة الثانية` : a.detail,
    critical: opts.critical,
  });
  return a.value;
}

/** Run independent step chains in parallel; each gets its own step list. */
async function lanes(...chains: ((steps: HealthStep[]) => Promise<void>)[]): Promise<HealthStep[][]> {
  const lists = chains.map(() => [] as HealthStep[]);
  await Promise.all(chains.map((chain, i) => chain(lists[i]).catch(() => {})));
  return lists;
}

function skip(steps: HealthStep[], label: string, why: string) {
  steps.push({ label, status: "skipped", detail: why });
}

function finish(id: string, group: HealthGroupId, title: string, icon: string, steps: HealthStep[], t0: number): HealthResult {
  return {
    id, group, title, icon, steps,
    status: rollUpStatus(steps),
    summary: summarizeSteps(steps),
    ms: Date.now() - t0,
    checkedAt: Date.now(),
  };
}

/* ── shared context: servers found by the anime checks feed the video-host checks ── */

type FoundServer = RawServer & { source: string };

/** The app has ONE hidden WebView. Two video checks needing it at once made
 * the second wait behind the first and time out (a working host reported as
 * broken, depending on what it happened to be queued behind). */
let webviewChain: Promise<unknown> = Promise.resolve();
function withWebViewTurn<T>(fn: () => Promise<T>): Promise<T> {
  const turn = webviewChain.then(fn, fn);
  webviewChain = turn.catch(() => {});
  return turn;
}
interface Ctx {
  servers: FoundServer[];
  /** Deep scan also exercises the hidden-WebView fallbacks (slow: up to 40s
   * per host). Quick scan skips them and uses real users' playback data. */
  deep: boolean;
  /** 24h crowd playback per provider (merged across sources). */
  crowd: Map<string, { ok: number; fail: number }>;
  /** Last deep-scan verdicts for WebView-only hosts (quick scan reuses them). */
  deepHosts: Record<string, HealthResult>;
}

const DEEP_HOSTS_KEY = "@admin_health_deep_hosts_v1";
const DEEP_HOST_MAX_AGE_MS = 24 * 3_600_000;

async function readDeepHosts(): Promise<Record<string, HealthResult>> {
  try {
    const raw = await AsyncStorage.getItem(DEEP_HOSTS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/** Remember deep-scan results for hosts that needed the hidden WebView, so a
 * quick scan scores them the same way instead of leaving them out. */
async function saveDeepHosts(results: readonly HealthResult[]): Promise<void> {
  const prev = await readDeepHosts();
  for (const r of results) {
    if (r.group !== "video" || r.status === "skipped") continue;
    if (!r.steps.some((s) => s.label === "عبر المتصفح المخفي")) continue;
    prev[r.id.replace(/^video:/, "")] = r;
  }
  AsyncStorage.setItem(DEEP_HOSTS_KEY, JSON.stringify(prev)).catch(() => {});
}

/* ── anime sources ─────────────────────────────────────────────────────── */

/** One cheap GET: is this page answering 429 right now? */
async function isRateLimited(url: string): Promise<boolean> {
  try {
    const r = await timedFetch(url, { headers: { Accept: "text/html", "User-Agent": VIDEO_USER_AGENT } }, 8_000);
    return r.status === 429;
  } catch {
    return false;
  }
}

async function checkWitanime(ctx: Ctx): Promise<HealthResult> {
  const t0 = Date.now();
  const [main, side] = await lanes(
    (lane) => witanimeChain(lane, ctx),
    async (lane) => { await step(lane, "البحث", () => searchWitanimeDirect("one piece"), (c) => c.length ? `${c.length} نتيجة` : null); },
  );
  // Order: home, search, servers…
  const homeEnd = main.findIndex((x) => !x.label.startsWith("الرئيسية"));
  const cut = homeEnd < 0 ? main.length : homeEnd;
  return finish("witanime", "anime", "WitAnime", "tv-outline", [...main.slice(0, cut), ...side, ...main.slice(cut)], t0);
}

async function witanimeChain(steps: HealthStep[], ctx: Ctx): Promise<void> {
  let home: any = await step(steps, "الرئيسية", () => fetchWitHomeDirect(), (h) => h.episodes.length || h.animes.length ? `${h.episodes.length} حلقة · ${h.animes.length} انمي` : null);
  if (!home && ctx.deep) {
    // Direct parse failed: does the slower WebView path still work for users?
    home = await step(steps, "الرئيسية (المتصفح الاحتياطي)", () => scrapeWitanimeHome(), (h: any) => h?.episodes?.length ? `${h.episodes.length} حلقة عبر المتصفح المخفي` : null, { critical: true });
  }
  const ep = home?.episodes?.[0]?.href as string | undefined;
  if (!ep) skip(steps, "سيرفرات الحلقة", "لا توجد حلقة للفحص");
  else {
    let got: any = await step(steps, "سيرفرات الحلقة", () => scrapeWitanimeEpisodePageDirect(ep), (r) => r.servers.length ? `${r.servers.length} سيرفر` : null, { retry: false });
    if (!got) {
      const limited = await isRateLimited(ep);
      if (limited) {
        // Temporarily throttled, not broken: the WebView would hit the same
        // 429, and every extra request keeps the block going.
        steps[steps.length - 1] = {
          ...steps[steps.length - 1], status: "slow", critical: false,
          detail: "WitAnime يحدّ الطلبات مؤقتًا (429) لهذه الشبكة — غالبًا بسبب الفحوصات المتكررة. أعد الفحص بعد دقائق.",
        };
      } else if (ctx.deep) {
        got = await withWebViewTurn(() => step(steps, "السيرفرات (المتصفح الاحتياطي)", () => scrapeVideoServers(ep), (r: any) => r?.servers?.length ? `${r.servers.length} سيرفر عبر المتصفح المخفي` : null, { critical: true, slowMs: 60_000, timeoutMs: 60_000, retry: false }));
      } else {
        steps[steps.length - 1] = { ...steps[steps.length - 1], detail: "فشل المسار المباشر — المسار الاحتياطي يُفحص في «الفحص العميق»" };
      }
    }
    for (const s of got?.servers ?? []) ctx.servers.push({ ...s, source: "witanime" });
  }
}

async function checkAnime4up(ctx: Ctx): Promise<HealthResult> {
  const t0 = Date.now();
  // Independent steps run side by side (each lane has its own list, merged in
  // a fixed order so the timeline always reads the same).
  const [main, side] = await lanes(
    async (steps) => {
      const home: any = await step(steps, "الرئيسية", () => fetchAnime4upHomeDirect(), (h) => h.animes.length || h.episodes.length ? `${h.animes.length} انمي · ${h.episodes.length} حلقة` : null, { critical: true });
      const ep = home?.episodes?.[0]?.href as string | undefined;
      if (!ep) skip(steps, "سيرفرات الحلقة", "لا توجد حلقة للفحص");
      else {
        const got = await step(steps, "سيرفرات الحلقة", () => scrapeAnime4upEpisodePageDirect(ep), (r) => r.servers.length ? `${r.servers.length} سيرفر` : null, { critical: true });
        for (const s of got?.servers ?? []) ctx.servers.push({ ...s, source: "anime4up" });
      }
    },
    async (steps) => {
      await Promise.all([
        step(steps, "البحث", () => searchAnime4upDirectList("one piece"), (c) => c.length ? `${c.length} نتيجة` : null),
        step(steps, "انميات الموسم", () => fetchAnime4upSeasonListing(), (c) => c.length ? `${c.length} انمي` : null),
      ]);
    },
  );
  return finish("anime4up", "anime", "Anime4up", "film-outline", [main[0], ...side, ...main.slice(1)].filter(Boolean), t0);
}

async function checkAnime3rb(ctx: Ctx): Promise<HealthResult> {
  const t0 = Date.now();
  const [homeSteps, steps] = await lanes(
    async (lane) => { await step(lane, "الرئيسية", () => fetchAnime3rbHomeDirect(), (h) => h.episodes.length || h.animes.length ? `${h.episodes.length} حلقة` : null); },
    (lane) => anime3rbChain(lane, ctx),
  );
  return finish("anime3rb", "anime", "Anime3rb", "play-circle-outline", [...homeSteps, ...steps], t0);
}

async function anime3rbChain(steps: HealthStep[], ctx: Ctx): Promise<void> {
  const titleUrl = await step(steps, "البحث", () => searchAnime3rbDirect("One Piece"), (u) => u ? "تم العثور على العنوان" : null, { critical: true });
  if (!titleUrl) skip(steps, "قائمة الحلقات", "البحث فشل");
  else {
    const det = await step(steps, "قائمة الحلقات", () => scrapeAnime3rbTitlePage(titleUrl), (d) => d.episodes.length ? `${d.episodes.length} حلقة` : null, { critical: true });
    const ep = det?.episodes?.at(-1)?.href;
    if (!ep) skip(steps, "سيرفرات الحلقة", "لا توجد حلقة");
    else {
      const servers = await step(steps, "سيرفرات الحلقة", () => scrapeAnime3rbEpisodeServers(ep), (s) => s.length ? `${s.length} جودة` : null, { critical: true });
      for (const s of servers ?? []) ctx.servers.push({ ...s, source: "anime3rb" });
    }
  }
}

/* ── video hosts ───────────────────────────────────────────────────────── */

const PROVIDER_LABEL: Record<string, string> = {
  anime4upcdn: "Anime4up CDN", mp4upload: "Mp4upload", vid3rb: "Vid3rb", share4max: "Megamax",
  vk: "VK", doodstream: "DoodStream", uqload: "Uqload", voe: "Voe", streamwish: "StreamWish",
  videa: "Videa", videas: "Videas", gdrive: "Google Drive", mega: "Mega", vikingfile: "Vikingfile",
  hgcloud: "HGCloud", dailymotion: "Dailymotion", luluvdo: "LuluStream",
};

/** The hosts the panel always reports on, in display order. A FIXED list (it
 * used to be "first 10 providers found", which depended on which anime check
 * happened to finish first — so each run tested a different set of hosts). */
export const VIDEO_HOSTS = [
  "anime4upcdn", "vid3rb", "mp4upload", "share4max", "doodstream", "mega",
  "vk", "uqload", "vikingfile", "videa", "voe", "streamwish", "gdrive",
] as const;

/** Sources in a fixed preference order, so the same kind of sample is picked
 * every run regardless of which check finished first. */
const SOURCE_ORDER = ["anime4up", "anime3rb", "witanime"];

/** One sample per catalogue host, chosen deterministically; null = the host
 * didn't appear in this run's episodes (reported as "not tested", not scored). */
export function pickHostSamples(servers: readonly FoundServer[]): { provider: string; sample: FoundServer | null }[] {
  const rank = (src: string) => { const i = SOURCE_ORDER.indexOf(src); return i < 0 ? 99 : i; };
  const ranked = [...servers].sort((a, b) => rank(a.source) - rank(b.source));
  return VIDEO_HOSTS.map((provider) => ({
    provider,
    sample: ranked.find((s) => (s.provider || "").toLowerCase() === provider) ?? null,
  }));
}

function untestedHost(provider: string): HealthResult {
  return {
    id: `video:${provider}`, group: "video", title: PROVIDER_LABEL[provider] ?? provider,
    icon: "videocam-outline", status: "skipped", ms: 0, checkedAt: Date.now(),
    summary: "لم يظهر في الحلقات المفحوصة — غير محسوب",
    steps: [{ label: "العينة", status: "skipped", detail: "لا يوجد سيرفر من هذا النوع في حلقات هذا الفحص" }],
  };
}

async function checkVideoHost(sample: FoundServer, ctx: Ctx): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  const provider = sample.provider;
  // Background mode = only the fast direct extractors (no WebView).
  let directError = "";
  let resolved = await step(
    steps, "استخراج مباشر (سريع)",
    async () => {
      const r = await resolveVideo(sample.iframeUrl, provider, { priority: false, fresh: true });
      if (!r.success) directError = r.error ?? "";
      return r;
    },
    (r) => r.success && r.data?.videoUrl ? `${r.data.type.toUpperCase()} · ${hostOf(r.data.videoUrl)}` : null,
    { slowMs: VIDEO_SLOW_MS, timeoutMs: VIDEO_DIRECT_TIMEOUT_MS },
  );
  if (!resolved?.success) {
    if (directError === "dead-embed") {
      steps[steps.length - 1] = { ...steps[steps.length - 1], detail: "الملف محذوف من السيرفر", critical: true };
    } else {
      // What happens when a user taps the server: foreground resolution, which
      // may borrow the hidden WebView. Working only here = slow, not broken.
      if (directError === "needs-webview") steps[steps.length - 1] = { ...steps[steps.length - 1], detail: "يحتاج المتصفح المخفي" };
      if (!ctx.deep) return crowdVerdict(sample, steps, ctx, t0);
      // The whole step runs INSIDE the WebView turn, so its timer and timeout
      // measure only this host — not time spent queued behind another host.
      resolved = await withWebViewTurn(() => step(
        steps, "عبر المتصفح المخفي",
        () => resolveVideo(sample.iframeUrl, provider, { priority: true, fresh: true }),
        (r) => r.success && r.data?.videoUrl ? `${r.data.type.toUpperCase()} · ${hostOf(r.data.videoUrl)}` : null,
        // Same 40s budget the player gives the WebView: over it, a user would
        // have failed too. Not graded by time — needing this path already = "slow".
        { critical: true, slowMs: 40_000, timeoutMs: 40_000, retryWithinMs: 39_000 },
      ));
    }
  }
  const url = resolved?.data?.videoUrl;
  if (!url) skip(steps, "تشغيل الفيديو", "لم يُستخرج رابط");
  else {
    await step(
      steps, "تشغيل الفيديو",
      () => probeMediaUrl(url, videoPlaybackHeaders(url, sample.iframeUrl, provider)),
      (alive) => alive ? "السيرفر يرسل البيانات" : null,
      { critical: true },
    );
  }
  const title = PROVIDER_LABEL[provider] ?? provider;
  const r = finish(`video:${provider}`, "video", title, "videocam-outline", steps, t0);
  const viaFallback = r.status === "degraded" && steps.some((s) => s.label === "عبر المتصفح المخفي" && s.status !== "fail");
  r.summary = `${sourceLabel(sample.source)} · ${viaFallback ? "يعمل عبر المتصفح المخفي فقط (أبطأ)" : r.summary}`;
  return r;
}

/** Quick scan, host needs the hidden WebView: instead of a 15–40s WebView run
 * on this phone, use what actually happened when users played it (24h). */
function crowdVerdict(sample: FoundServer, steps: HealthStep[], ctx: Ctx, t0: number): HealthResult {
  const provider = sample.provider;
  const title = PROVIDER_LABEL[provider] ?? provider;
  const c = ctx.crowd.get(provider.toLowerCase());
  const status = c ? crowdStatus(c.ok, c.fail) : "skipped";
  const n = c ? c.ok + c.fail : 0;
  steps.push({
    label: "التشغيل عند المستخدمين (24 س)",
    status: status === "skipped" ? "skipped" : status === "down" ? "fail" : "ok",
    critical: status === "down",
    detail: c ? `${c.ok} نجح · ${c.fail} فشل` : "لا توجد بيانات",
  });
  const r = finish(`video:${provider}`, "video", title, "videocam-outline", steps, t0);
  const deep = ctx.deepHosts[provider.toLowerCase()];
  if (status === "skipped" && deep && Date.now() - deep.checkedAt < DEEP_HOST_MAX_AGE_MS) {
    // Too little user data: reuse this host's last deep-scan verdict (≤ 24h).
    return {
      ...deep,
      checkedAt: deep.checkedAt,
      summary: `${deep.summary} · من آخر فحص عميق (${agoLabel(deep.checkedAt)})`,
    };
  }
  if (status === "skipped") {
    r.status = "skipped";
    r.summary = `${sourceLabel(sample.source)} · يحتاج المتصفح المخفي — بيانات المستخدمين قليلة (${n})، جرّب «الفحص العميق»`;
  } else if (status === "down") {
    r.status = "down";
    r.summary = `${sourceLabel(sample.source)} · يفشل عند المستخدمين (${Math.round((c!.ok / n) * 100)}% من ${n})`;
  } else {
    r.status = "degraded";
    r.summary = `${sourceLabel(sample.source)} · يعمل عبر المتصفح المخفي (${Math.round((c!.ok / n) * 100)}% عند المستخدمين)`;
  }
  return r;
}

/* ── manga sources ─────────────────────────────────────────────────────── */

const MANGA_LABEL: Record<MangaSourceId, string> = { asq: "مانجا العاشق (3asq)", hijala: "حجالة", mangalik: "مانجا ليك", mangawy: "مانجاوي" };

async function checkManga(id: MangaSourceId): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  const src = MANGA_SOURCES[id];
  const homeSteps: HealthStep[] = [], searchSteps: HealthStep[] = [];
  const [home, search] = await Promise.all([
    step(homeSteps, "الرئيسية", () => src.home(), (h) => {
      const n = h.sections.reduce((sum, s) => sum + s.items.length, 0) + h.featured.length;
      return n ? `${n} عنصر` : null;
    }, { critical: true, timeoutMs: MANGA_STEP_TIMEOUT_MS }),
    step(searchSteps, "البحث", () => src.search("solo"), (c) => c.length ? `${c.length} نتيجة` : null, { timeoutMs: MANGA_STEP_TIMEOUT_MS }),
  ]);
  steps.push(...homeSteps, ...searchSteps);
  const card = search?.[0] ?? home?.sections.flatMap((s) => s.items)[0] ?? home?.featured[0];
  if (!card) {
    skip(steps, "صفحة المانجا", "لا توجد عناصر");
    return finish(`manga:${id}`, "manga", MANGA_LABEL[id], "book-outline", steps, t0);
  }
  const detail = await step(steps, "صفحة المانجا", () => src.detail(card.id), (d) => d.chapters.length ? `${d.chapters.length} فصل` : null, { critical: true, timeoutMs: MANGA_STEP_TIMEOUT_MS });
  const chapter = detail?.chapters.find((c: any) => !c.locked) ?? detail?.chapters[0];
  if (!chapter) skip(steps, "صفحات الفصل", "لا توجد فصول");
  else {
    const reader = await step(steps, "صفحات الفصل", () => src.chapter(card.id, chapter.id), (r) => r.pages.length ? `${r.pages.length} صفحة` : null, { critical: true, timeoutMs: MANGA_STEP_TIMEOUT_MS });
    const page = reader?.pages[0];
    if (!page) skip(steps, "تحميل الصورة", "لا توجد صفحات");
    else {
      const referer = chapterImageReferer({ source: id, mangaId: card.id, id: chapter.id } as any);
      await step(steps, "تحميل الصورة", () => probePageAlive(page, { Referer: referer }), (alive) => alive ? hostOf(page) : null, { critical: true });
    }
  }
  return finish(`manga:${id}`, "manga", MANGA_LABEL[id], "book-outline", steps, t0);
}

/* ── services ──────────────────────────────────────────────────────────── */

async function timedFetch(url: string, init: RequestInit = {}, ms = 12_000): Promise<Response> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { ...init, signal: c.signal }); }
  finally { clearTimeout(t); }
}

async function checkSupabase(): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  if (!isSupabaseConfigured) skip(steps, "الاتصال", "غير مهيأ");
  else {
    await step(steps, "تسجيل الدخول", () => supabase.auth.getSession(), (r) => r.data.session ? "الجلسة سليمة" : null);
    await step(steps, "قاعدة البيانات", async () => {
      const { error } = await supabase.rpc("get_server_health");
      if (error) throw new Error(error.message);
      return true;
    }, () => "الاستعلام نجح", { critical: true });
  }
  return finish("svc:supabase", "services", "Supabase (الحسابات والمزامنة)", "server-outline", steps, t0);
}

async function checkAniList(): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  await step(steps, "واجهة البيانات", () => anilistPost("query($id:Int){Media(id:$id){id}}", { id: 21 }), (j) => j?.data?.Media?.id ? "يستجيب" : null, { critical: true });
  return finish("svc:anilist", "services", "AniList (المواسم والتفاصيل)", "albums-outline", steps, t0);
}

async function checkJikan(): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  await step(steps, "واجهة البيانات", async () => {
    const r = await timedFetch("https://api.jikan.moe/v4/anime/21", {}, SERVICE_TIMEOUT_MS);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }, (j: any) => j?.data?.mal_id ? "يستجيب" : null, { critical: true });
  return finish("svc:jikan", "services", "Jikan (الفلر وأسماء MAL)", "list-outline", steps, t0);
}

async function checkExpoUpdates(): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  const projectId = (Constants.expoConfig as any)?.extra?.eas?.projectId as string | undefined;
  if (!projectId) skip(steps, "خادم التحديثات", "لا يوجد معرف مشروع");
  else {
    await step(steps, "خادم التحديثات", async () => {
      const r = await timedFetch(`https://u.expo.dev/${projectId}`, {
        headers: {
          "expo-platform": "android", "expo-channel-name": "production",
          "expo-runtime-version": String(Constants.expoConfig?.version ?? ""),
          "expo-protocol-version": "1", Accept: "multipart/mixed",
        },
      });
      // 200 = an update is served for this runtime; 204/404 = reachable, nothing published.
      if (r.status >= 500) throw new Error(`HTTP ${r.status}`);
      return r.status;
    }, (status) => status === 200 ? "يوجد تحديث منشور لهذا الإصدار" : `يستجيب (${status})`);
  }
  return finish("svc:updates", "services", "تحديثات OTA", "cloud-download-outline", steps, t0);
}

/* ── what real users hit (last 24h, from Supabase) ─────────────────────── */

function sourceLabel(source: string): string {
  return source === "witanime" ? "WitAnime" : source === "anime4up" ? "Anime4up" : source === "anime3rb" ? "Anime3rb" : source;
}

type CrowdRow = Record<string, any>;

async function fetchCrowdRows(): Promise<CrowdRow[]> {
  if (!isSupabaseConfigured) return [];
  try {
    const { data } = await supabase.rpc("get_server_health");
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function crowdByProvider(rows: readonly CrowdRow[]): Map<string, { ok: number; fail: number }> {
  const m = new Map<string, { ok: number; fail: number }>();
  for (const r of rows) {
    const p = String(r.provider || "").toLowerCase();
    if (!p) continue;
    const acc = m.get(p) ?? { ok: 0, fail: 0 };
    acc.ok += Number(r.ok) || 0;
    acc.fail += Number(r.fail) || 0;
    m.set(p, acc);
  }
  return m;
}

/** Crowd playback outcomes per source|provider + error-log volume per tag. */
export async function fetchUserSignals(crowdRows?: readonly CrowdRow[]): Promise<HealthResult[]> {
  if (!isSupabaseConfigured) return [];
  const out: HealthResult[] = [];
  const now = Date.now();
  try {
    for (const r of crowdRows ?? await fetchCrowdRows()) {
      const ok = Number(r.ok) || 0, fail = Number(r.fail) || 0;
      const status = crowdStatus(ok, fail);
      if (status === "skipped") continue;
      const provider = String(r.provider || "generic");
      const rate = Math.round((ok / (ok + fail)) * 100);
      const steps: HealthStep[] = [{
        label: "نجاح التشغيل (24 س)", status: status === "ok" ? "ok" : "fail", critical: status === "down",
        detail: `${ok} نجح · ${fail} فشل${typeof r.avg_ms === "number" ? ` · متوسط ${Math.round(r.avg_ms / 100) / 10}s` : ""}`,
      }];
      out.push({
        id: `users:server:${r.source}|${provider}`, group: "users",
        title: `${PROVIDER_LABEL[provider] ?? provider} · ${sourceLabel(String(r.source))}`,
        summary: `${rate}% من ${ok + fail} محاولة تشغيل`, icon: "people-outline",
        status, ms: 0, steps, checkedAt: now,
      });
    }
  } catch {}
  out.push(...await fetchLogSignals(now));
  return out;
}

/** Error/warn volume per log tag over the last 24h (admin-only RPC). */
async function fetchLogSignals(now = Date.now()): Promise<HealthResult[]> {
  const out: HealthResult[] = [];
  try {
    const { data } = await supabase.rpc("admin_list_logs", { p_limit: 500, p_level: null });
    const cutoff = now - 86_400_000;
    const byTag = new Map<string, { errors: number; warns: number; last: string; users: Set<string> }>();
    for (const row of (Array.isArray(data) ? data : []) as Record<string, any>[]) {
      if (new Date(row.created_at).getTime() < cutoff) continue;
      if (row.level !== "error" && row.level !== "warn") continue;
      const tag = String(row.tag || "other");
      const e = byTag.get(tag) ?? { errors: 0, warns: 0, last: "", users: new Set<string>() };
      if (row.level === "error") e.errors++; else e.warns++;
      if (!e.last) e.last = String(row.message || "");
      if (row.email) e.users.add(String(row.email));
      byTag.set(tag, e);
    }
    for (const [tag, e] of byTag) {
      const status = logStatus(e.errors, e.warns);
      out.push({
        id: `users:log:${tag}`, group: "users", title: `سجل الأخطاء · ${tag}`,
        summary: `${e.errors} خطأ · ${e.warns} تحذير · ${e.users.size} مستخدم`, icon: "bug-outline",
        status, ms: 0, checkedAt: now,
        steps: [{ label: "آخر رسالة", status: status === "ok" ? "ok" : "fail", detail: e.last.slice(0, 160) }],
      });
    }
  } catch {}
  return out;
}

/* ── orchestration ─────────────────────────────────────────────────────── */

export interface HealthRun {
  results: HealthResult[];
  startedAt: number;
  finishedAt: number;
}

async function pool<T>(tasks: (() => Promise<T>)[], limit: number, onEach: (v: T) => void): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const i = next++;
      try { onEach(await tasks[i]()); } catch {}
    }
  }));
}

/** Every run plans exactly this many live checks (anime 3 + services 4 +
 * manga 4 + the fixed video-host catalogue), so the progress bar and the
 * score's denominator never depend on what a run happened to find. */
export const BASE_CHECK_COUNT = 3 + 4 + 4 + VIDEO_HOSTS.length;

/**
 * Run every check. `onResult` fires as each finishes so the panel fills in
 * live; `onPlan` reports the total once the video-host list is known.
 */
export async function runHealthChecks(handlers: {
  onResult?: (r: HealthResult) => void;
  onPlan?: (total: number) => void;
  /** Also exercise the hidden-WebView fallbacks on this phone (slow). */
  deep?: boolean;
} = {}): Promise<HealthRun> {
  const startedAt = Date.now();
  const results: HealthResult[] = [];
  const push = (r: HealthResult) => { results.push(r); handlers.onResult?.(r); };
  const crowdRows = fetchCrowdRows();
  const ctx: Ctx = { servers: [], deep: !!handlers.deep, crowd: new Map(), deepHosts: {} };

  handlers.onPlan?.(BASE_CHECK_COUNT);
  const signals = crowdRows.then((rows) => fetchUserSignals(rows)).then((rows) => rows.forEach(push));

  // Phases, not one big burst: everything used to run at once (up to 8
  // checks sharing the network and the ONE hidden WebView), so timings — and
  // with them healthy/slow — depended on what else was running that moment.
  // Phase 1: anime sources + backend services (plain HTTP, light).
  // Manga + services don't depend on anything: start them right away.
  const independent = pool<HealthResult>([
    () => checkSupabase(), () => checkAniList(), () => checkJikan(), () => checkExpoUpdates(),
    ...(Object.keys(MANGA_SOURCES) as MangaSourceId[]).map((id) => () => checkManga(id)),
  ], 3, push);
  // Anime sources, then video hosts from the servers they found — without
  // waiting on the independent checks (a dead Jikan used to hold everything).
  await pool<HealthResult>([() => checkAnime4up(ctx), () => checkAnime3rb(ctx), () => checkWitanime(ctx)], 3, push);
  ctx.crowd = crowdByProvider(await crowdRows);
  ctx.deepHosts = await readDeepHosts();
  const plan = pickHostSamples(ctx.servers);
  plan.filter((p) => !p.sample).forEach((p) => push(untestedHost(p.provider)));
  // Quick scan does no WebView work for video; in a deep scan the WebView
  // steps take turns (withWebViewTurn).
  await pool(plan.filter((p) => p.sample).map((p) => () => checkVideoHost(p.sample!, ctx)), ctx.deep ? 2 : 4, push);
  await Promise.all([independent, signals]);
  if (ctx.deep) await saveDeepHosts(results);

  const run = { results, startedAt, finishedAt: Date.now() };
  AsyncStorage.setItem(CACHE_KEY, JSON.stringify(run)).catch(() => {});
  return run;
}

/* ── all users, live (no scan) ─────────────────────────────────────────── */

export interface LiveHealth {
  results: HealthResult[];
  /** Users whose phones reported in the window. */
  reporters: number;
  hours: number;
  fetchedAt: number;
  error?: string;
}

const LIVE_CACHE_KEY = "@admin_health_live_v1";

/**
 * What every user's phone experienced (no scan anywhere): source page loads
 * from report_app_health counters, video playback from the crowd server-health
 * buckets, error-log volume per tag. `hours` = 2 ("now") or 24.
 */
export async function fetchLiveHealth(hours: 2 | 24): Promise<LiveHealth> {
  const fetchedAt = Date.now();
  if (!isSupabaseConfigured) return { results: [], reporters: 0, hours, fetchedAt, error: "Supabase غير مهيأ" };
  const [appHealth, crowd, logs] = await Promise.all([
    supabase.rpc("admin_app_health", { p_hours: hours }),
    fetchCrowdRows(),
    hours === 24 ? fetchLogSignals(fetchedAt) : Promise.resolve([] as HealthResult[]),
  ]);
  if (appHealth.error) return { results: [], reporters: 0, hours, fetchedAt, error: appHealth.error.message };
  const rows = (appHealth.data ?? []) as Record<string, any>[];
  const counters = new Map<string, LiveCounter>();
  let reporters = 0;
  for (const r of rows) {
    counters.set(String(r.component), {
      ok: Number(r.ok) || 0,
      fail: Number(r.fail) || 0,
      avgMs: typeof r.avg_ms === "number" ? r.avg_ms : null,
    });
    reporters = Math.max(reporters, Number(r.reporters_window) || 0);
  }
  // Crowd buckets: 24h totals, or the last-2h counters for "now".
  const video = liveVideoResults(crowd.map((r) => ({
    provider: String(r.provider || ""),
    ok: hours === 24 ? Number(r.ok) || 0 : Number(r.recent_ok) || 0,
    fail: hours === 24 ? Number(r.fail) || 0 : Number(r.recent_fail) || 0,
    avgMs: typeof r.avg_ms === "number" ? r.avg_ms : null,
  })), PROVIDER_LABEL, fetchedAt);
  const live: LiveHealth = { results: [...liveSourceResults(counters, fetchedAt), ...video, ...logs], reporters, hours, fetchedAt };
  AsyncStorage.setItem(LIVE_CACHE_KEY, JSON.stringify(live)).catch(() => {});
  return live;
}

export async function readLastLiveHealth(): Promise<LiveHealth | null> {
  try {
    const raw = await AsyncStorage.getItem(LIVE_CACHE_KEY);
    const v = raw ? (JSON.parse(raw) as LiveHealth) : null;
    return v && Array.isArray(v.results) ? v : null;
  } catch {
    return null;
  }
}

/** Last run, so the panel paints instantly on open. */
export async function readLastHealthRun(): Promise<HealthRun | null> {
  try {
    const raw = await AsyncStorage.getItem(CACHE_KEY);
    const run = raw ? (JSON.parse(raw) as HealthRun) : null;
    return run && Array.isArray(run.results) ? run : null;
  } catch {
    return null;
  }
}

function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return url.slice(0, 40); }
}

export type { HealthStatus };
