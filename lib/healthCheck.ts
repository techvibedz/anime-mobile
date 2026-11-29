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
import { probeMediaUrl, videoPlaybackHeaders } from "./videoProviders";
import { MANGA_SOURCES } from "./manga/api";
import { chapterImageReferer, probePageAlive } from "./manga/readable";
import type { MangaSourceId } from "./manga/types";
import { anilistPost } from "./animeInfo";
import { supabase, isSupabaseConfigured } from "./supabase";
import {
  crowdStatus, logStatus, rollUpStatus, stepStatusFor, summarizeSteps,
  type HealthGroupId, type HealthResult, type HealthStatus, type HealthStep,
} from "./healthCheckCore";

export * from "./healthCheckCore";

const STEP_TIMEOUT_MS = 30_000;
const PAGE_SLOW_MS = 6_000;
const VIDEO_SLOW_MS = 10_000;
const CACHE_KEY = "@admin_health_v1";

/* ── step runner ───────────────────────────────────────────────────────── */

function withTimeout<T>(p: Promise<T>, ms = STEP_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`انتهت المهلة (${Math.round(ms / 1000)} ث)`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/** Run one step. `check` returns a detail string on success or null/false on
 * failure; throwing also counts as failure. */
async function step<T>(
  steps: HealthStep[],
  label: string,
  run: () => Promise<T>,
  ok: (value: NonNullable<T>) => string | null,
  opts: { critical?: boolean; slowMs?: number; timeoutMs?: number } = {},
): Promise<NonNullable<T> | null> {
  const t0 = Date.now();
  try {
    const value = await withTimeout(run(), opts.timeoutMs);
    const ms = Date.now() - t0;
    const detail = value == null ? null : ok(value as NonNullable<T>);
    if (value == null || detail == null) {
      steps.push({ label, status: "fail", ms, detail: "لا توجد نتائج", critical: opts.critical });
      return null;
    }
    steps.push({ label, status: stepStatusFor(ms, opts.slowMs ?? PAGE_SLOW_MS), ms, detail, critical: opts.critical });
    return value;
  } catch (e: any) {
    steps.push({ label, status: "fail", ms: Date.now() - t0, detail: String(e?.message ?? e).slice(0, 140), critical: opts.critical });
    return null;
  }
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
interface Ctx { servers: FoundServer[] }

/* ── anime sources ─────────────────────────────────────────────────────── */

async function checkWitanime(ctx: Ctx): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  let home: any = await step(steps, "الرئيسية", () => fetchWitHomeDirect(), (h) => h.episodes.length || h.animes.length ? `${h.episodes.length} حلقة · ${h.animes.length} انمي` : null);
  if (!home) {
    // Direct parse failed: does the slower WebView path still work for users?
    home = await step(steps, "الرئيسية (المتصفح الاحتياطي)", () => scrapeWitanimeHome(), (h: any) => h?.episodes?.length ? `${h.episodes.length} حلقة عبر المتصفح المخفي` : null, { critical: true });
  }
  await step(steps, "البحث", () => searchWitanimeDirect("one piece"), (c) => c.length ? `${c.length} نتيجة` : null);
  const ep = home?.episodes?.[0]?.href as string | undefined;
  if (!ep) skip(steps, "سيرفرات الحلقة", "لا توجد حلقة للفحص");
  else {
    let got: any = await step(steps, "سيرفرات الحلقة", () => scrapeWitanimeEpisodePageDirect(ep), (r) => r.servers.length ? `${r.servers.length} سيرفر` : null);
    if (!got) got = await step(steps, "السيرفرات (المتصفح الاحتياطي)", () => scrapeVideoServers(ep), (r: any) => r?.servers?.length ? `${r.servers.length} سيرفر عبر المتصفح المخفي` : null, { critical: true, slowMs: 20_000 });
    for (const s of got?.servers ?? []) ctx.servers.push({ ...s, source: "witanime" });
  }
  return finish("witanime", "anime", "WitAnime", "tv-outline", steps, t0);
}

async function checkAnime4up(ctx: Ctx): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  const home: any = await step(steps, "الرئيسية", () => fetchAnime4upHomeDirect(), (h) => h.animes.length || h.episodes.length ? `${h.animes.length} انمي · ${h.episodes.length} حلقة` : null, { critical: true });
  await step(steps, "البحث", () => searchAnime4upDirectList("one piece"), (c) => c.length ? `${c.length} نتيجة` : null);
  await step(steps, "انميات الموسم", () => fetchAnime4upSeasonListing(), (c) => c.length ? `${c.length} انمي` : null);
  const ep = home?.episodes?.[0]?.href as string | undefined;
  if (!ep) skip(steps, "سيرفرات الحلقة", "لا توجد حلقة للفحص");
  else {
    const got = await step(steps, "سيرفرات الحلقة", () => scrapeAnime4upEpisodePageDirect(ep), (r) => r.servers.length ? `${r.servers.length} سيرفر` : null, { critical: true });
    for (const s of got?.servers ?? []) ctx.servers.push({ ...s, source: "anime4up" });
  }
  return finish("anime4up", "anime", "Anime4up", "film-outline", steps, t0);
}

async function checkAnime3rb(ctx: Ctx): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  await step(steps, "الرئيسية", () => fetchAnime3rbHomeDirect(), (h) => h.episodes.length || h.animes.length ? `${h.episodes.length} حلقة` : null);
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
  return finish("anime3rb", "anime", "Anime3rb", "play-circle-outline", steps, t0);
}

/* ── video hosts ───────────────────────────────────────────────────────── */

const PROVIDER_LABEL: Record<string, string> = {
  anime4upcdn: "Anime4up CDN", mp4upload: "Mp4upload", vid3rb: "Vid3rb", share4max: "Megamax",
  vk: "VK", doodstream: "DoodStream", uqload: "Uqload", voe: "Voe", streamwish: "StreamWish",
  videa: "Videa", videas: "Videas", gdrive: "Google Drive", mega: "Mega", vikingfile: "Vikingfile",
  hgcloud: "HGCloud", dailymotion: "Dailymotion", luluvdo: "LuluStream",
};

/** One sample per provider (first found), skipping unplayable/generic ones. */
export function pickHostSamples(servers: readonly FoundServer[], max = 10): FoundServer[] {
  const seen = new Set<string>();
  const out: FoundServer[] = [];
  for (const s of servers) {
    const p = (s.provider || "generic").toLowerCase();
    if (p === "generic" || seen.has(p)) continue;
    seen.add(p);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

async function checkVideoHost(sample: FoundServer): Promise<HealthResult> {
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
    { slowMs: VIDEO_SLOW_MS },
  );
  if (!resolved?.success) {
    if (directError === "dead-embed") {
      steps[steps.length - 1] = { ...steps[steps.length - 1], detail: "الملف محذوف من السيرفر", critical: true };
    } else {
      // What happens when a user taps the server: foreground resolution, which
      // may borrow the hidden WebView. Working only here = slow, not broken.
      if (directError === "needs-webview") steps[steps.length - 1] = { ...steps[steps.length - 1], detail: "يحتاج المتصفح المخفي" };
      resolved = await step(
        steps, "عبر المتصفح المخفي",
        () => resolveVideo(sample.iframeUrl, provider, { priority: true, fresh: true }),
        (r) => r.success && r.data?.videoUrl ? `${r.data.type.toUpperCase()} · ${hostOf(r.data.videoUrl)}` : null,
        // The player's own WebView extraction allows 40s; don't fail it sooner.
        { critical: true, slowMs: VIDEO_SLOW_MS, timeoutMs: 45_000 },
      );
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

/* ── manga sources ─────────────────────────────────────────────────────── */

const MANGA_LABEL: Record<MangaSourceId, string> = { asq: "مانجا العاشق (3asq)", hijala: "حجالة", mangalik: "مانجا ليك", mangawy: "مانجاوي" };

async function checkManga(id: MangaSourceId): Promise<HealthResult> {
  const t0 = Date.now(), steps: HealthStep[] = [];
  const src = MANGA_SOURCES[id];
  const home = await step(steps, "الرئيسية", () => src.home(), (h) => {
    const n = h.sections.reduce((sum, s) => sum + s.items.length, 0) + h.featured.length;
    return n ? `${n} عنصر` : null;
  }, { critical: true });
  const search = await step(steps, "البحث", () => src.search("solo"), (c) => c.length ? `${c.length} نتيجة` : null);
  const card = search?.[0] ?? home?.sections.flatMap((s) => s.items)[0] ?? home?.featured[0];
  if (!card) {
    skip(steps, "صفحة المانجا", "لا توجد عناصر");
    return finish(`manga:${id}`, "manga", MANGA_LABEL[id], "book-outline", steps, t0);
  }
  const detail = await step(steps, "صفحة المانجا", () => src.detail(card.id), (d) => d.chapters.length ? `${d.chapters.length} فصل` : null, { critical: true });
  const chapter = detail?.chapters.find((c: any) => !c.locked) ?? detail?.chapters[0];
  if (!chapter) skip(steps, "صفحات الفصل", "لا توجد فصول");
  else {
    const reader = await step(steps, "صفحات الفصل", () => src.chapter(card.id, chapter.id), (r) => r.pages.length ? `${r.pages.length} صفحة` : null, { critical: true });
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
    const r = await timedFetch("https://api.jikan.moe/v4/anime/21");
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

/** Crowd playback outcomes per source|provider + error-log volume per tag. */
export async function fetchUserSignals(): Promise<HealthResult[]> {
  if (!isSupabaseConfigured) return [];
  const out: HealthResult[] = [];
  const now = Date.now();
  try {
    const { data } = await supabase.rpc("get_server_health");
    for (const r of (Array.isArray(data) ? data : []) as Record<string, any>[]) {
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

/** Planned check count before video hosts are known (for the progress bar). */
export const BASE_CHECK_COUNT = 3 + 4 + 4;

/**
 * Run every check. `onResult` fires as each finishes so the panel fills in
 * live; `onPlan` reports the total once the video-host list is known.
 */
export async function runHealthChecks(handlers: {
  onResult?: (r: HealthResult) => void;
  onPlan?: (total: number) => void;
} = {}): Promise<HealthRun> {
  const startedAt = Date.now();
  const results: HealthResult[] = [];
  const push = (r: HealthResult) => { results.push(r); handlers.onResult?.(r); };
  const ctx: Ctx = { servers: [] };

  const anime = pool([() => checkWitanime(ctx), () => checkAnime4up(ctx), () => checkAnime3rb(ctx)], 3, push);
  const others = pool<HealthResult>([
    () => checkSupabase(), () => checkAniList(), () => checkJikan(), () => checkExpoUpdates(),
    ...(Object.keys(MANGA_SOURCES) as MangaSourceId[]).map((id) => () => checkManga(id)),
  ], 3, push);
  const signals = fetchUserSignals().then((rows) => rows.forEach(push));

  await anime;
  const samples = pickHostSamples(ctx.servers);
  handlers.onPlan?.(BASE_CHECK_COUNT + samples.length);
  // Video hosts last: they reuse the servers the anime checks just found.
  await pool(samples.map((s) => () => checkVideoHost(s)), 2, push);
  await Promise.all([others, signals]);

  const run = { results, startedAt, finishedAt: Date.now() };
  AsyncStorage.setItem(CACHE_KEY, JSON.stringify(run)).catch(() => {});
  return run;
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
