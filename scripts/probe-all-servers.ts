// @ts-nocheck — Node-only dev tool, outside the app tsconfig types.
// Live end-to-end audit of every episode server the app can surface.
// For a few CURRENT episodes from witanime, anime4up and anime3rb it lists the
// servers exactly like the app (direct scrapers), runs the same native
// extractor resolveVideoFresh would, range-probes the media with the app's
// playback headers, and — for HLS — downloads the first segment and runs
// ffprobe to confirm there is an AUDIO stream (the "no sound" complaint).
// Network-dependent, NOT part of `npm test`.
// Run: npx tsx scripts/probe-all-servers.ts [maxEpisodesPerSource]
import { execFileSync } from "child_process";
import { writeFileSync, mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import "./curl-fetch-shim";
import * as D from "../lib/scraper/direct";
import { videoPlaybackHeaders, videoContentType, validateMediaUrl, providerPolicy } from "../lib/videoProviders";

const MAX = parseInt(process.argv[2] || "2", 10);
const UP4 = "https://w1.anime4up.rest";
const tmp = mkdtempSync(join(tmpdir(), "probe-"));

type Ex = (u: string) => Promise<{ url: string; type: string } | null>;
const EXTRACTORS: Record<string, Ex> = {
  vid3rb: D.extractVid3rb, mp4upload: D.extractMp4upload, anime4upcdn: D.extractAnime4upCdn,
  streamwish: D.extractStreamwish, videas: D.extractVideas, videa: D.extractVidea, vk: D.extractVk,
  share4max: D.extractShare4max, gdrive: D.extractGoogleDrive, doodstream: D.extractDoodstream,
  voe: D.extractVoe, mixdrop: (u) => D.extractMixdrop(u), uqload: (u) => D.extractXfsEmbed(u), luluvdo: (u) => D.extractPackedEmbed(u), streamruby: (u) => D.extractPackedEmbed(u),
};

async function timed<T>(p: Promise<T>): Promise<[T | null, number, string]> {
  const t = Date.now();
  try { return [await p, Date.now() - t, ""]; } catch (e: any) { return [null, Date.now() - t, String(e?.message || e)]; }
}

async function get(url: string, headers: Record<string, string>, ms = 12000): Promise<Response | null> {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { headers, signal: c.signal }); } catch { return null; } finally { clearTimeout(t); }
}

function ffprobe(file: string): string {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,channels,width,height", "-of", "compact", file], { encoding: "utf8", timeout: 20000 });
    return out.trim().split(/\r?\n/).map((l) => l.replace(/^stream\|/, "")).join(" ; ");
  } catch (e: any) { return "ffprobe-fail " + String(e?.stderr || e?.message).slice(0, 120); }
}

async function mediaCheck(url: string, iframe: string, provider: string): Promise<string> {
  const h = videoPlaybackHeaders(url, iframe, provider);
  const kind = videoContentType(url, provider);
  if (kind === "progressive") {
    const t = Date.now();
    const r = await get(url, { ...h, Range: "bytes=0-2000000" }, 15000);
    if (!r) return "mp4 FETCH-FAIL";
    const buf = Buffer.from(await r.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const kbps = Math.round(buf.length / 1024 / ((Date.now() - t) / 1000));
    const f = join(tmp, `p${Math.random().toString(36).slice(2)}.mp4`); writeFileSync(f, buf);
    return `mp4 ${r.status} ${buf.length}B ${kbps}KB/s | ${ffprobe(f)}`;
  }
  // HLS: walk master → media → first segment
  let r = await get(url, h); if (!r) return "hls FETCH-FAIL";
  let text = await r.text(); let base = url; const notes: string[] = [`m3u8 ${r.status}`];
  if (/#EXT-X-MEDIA:TYPE=AUDIO/i.test(text)) notes.push("has-AUDIO-group");
  const codecs = text.match(/CODECS="([^"]+)"/i)?.[1]; if (codecs) notes.push(`codecs=${codecs}`);
  if (/#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(text)) {
    // Separate audio rendition (+ maybe AES): let ffprobe play the master the
    // way ExoPlayer would and report every stream it can open.
    const hdr = Object.entries(h).filter(([k]) => k !== "User-Agent").map(([k, v]) => `${k}: ${v}\r\n`).join("");
    try {
      const out = execFileSync("ffprobe", ["-v", "error", "-user_agent", h["User-Agent"], ...(hdr ? ["-headers", hdr] : []),
        "-show_entries", "stream=codec_type,codec_name,width,height", "-of", "compact", url], { encoding: "utf8", timeout: 60000 });
      const kinds = [...new Set(out.match(/codec_type=\w+/g) || [])].join(",");
      return notes.join(" ") + ` | master ffprobe: ${kinds}`;
    } catch (e: any) { return notes.join(" ") + " master ffprobe FAIL " + String(e?.message).slice(0, 80); }
  }
  if (/#EXT-X-STREAM-INF/i.test(text)) {
    const variant = D.pickHighestHlsVariant(text, url); if (!variant) return notes.join(" ") + " no-variant";
    base = variant; r = await get(variant, h); if (!r) return notes.join(" ") + " variant FETCH-FAIL";
    text = await r.text(); notes.push(`variant ${r.status}`);
  }
  if (/#EXT-X-KEY:METHOD=(?!NONE)/i.test(text)) notes.push("ENCRYPTED");
  const seg = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"));
  if (!seg) return notes.join(" ") + " no-segment";
  const segUrl = new URL(seg.trim(), base).toString();
  const t = Date.now();
  const sr = await get(segUrl, h, 15000); if (!sr) return notes.join(" ") + " seg FETCH-FAIL";
  const buf = Buffer.from(await sr.arrayBuffer().catch(() => new ArrayBuffer(0)));
  notes.push(`seg ${sr.status} ${buf.length}B ${Math.round(buf.length / 1024 / ((Date.now() - t) / 1000))}KB/s`);
  const f = join(tmp, `s${Math.random().toString(36).slice(2)}.ts`); writeFileSync(f, buf);
  notes.push("| " + ffprobe(f));
  return notes.join(" ");
}

async function episodes(): Promise<{ label: string; url: string; kind: "wit" | "up4" | "a3rb" }[]> {
  const out: { label: string; url: string; kind: "wit" | "up4" | "a3rb" }[] = [];
  const wit = process.env.SKIP_WIT ? null : await D.fetchWitHomeDirect().catch(() => null);
  if (!process.env.SKIP_WIT) for (const ep of ((wit as any)?.episodes ?? []).slice(0, MAX)) out.push({ label: ep.title || ep.href, url: ep.href, kind: "wit" });
  const up4Home = await D.fetchHtml(`${UP4}/`).catch(() => null);
  const hrefs = up4Home ? [...new Set([...up4Home.matchAll(/href=["']([^"']*\/episode\/[^"']+)["']/g)].map((m) => m[1]))].slice(0, MAX) : [];
  for (const h of hrefs) out.push({ label: decodeURIComponent(h).split("/episode/")[1], url: h.startsWith("http") ? h : UP4 + h, kind: "up4" });
  const a3 = await D.fetchAnime3rbHomeDirect().catch(() => null);
  for (const ep of ((a3 as any)?.episodes ?? []).slice(0, MAX)) out.push({ label: ep.title || ep.href, url: ep.href, kind: "a3rb" });
  return out;
}

async function main() {
  const eps = await episodes();
  console.log(`episodes: wit=${eps.filter(e => e.kind === "wit").length} up4=${eps.filter(e => e.kind === "up4").length} a3rb=${eps.filter(e => e.kind === "a3rb").length}`);
  const summary: Record<string, { ok: number; fail: number; ms: number[]; notes: Set<string> }> = {};
  for (const ep of eps) {
    const [list, ms, err] = await timed(
      ep.kind === "wit" ? D.scrapeWitanimeEpisodePageDirect(ep.url).then((r) => r?.servers ?? []) :
      ep.kind === "up4" ? D.scrapeAnime4upEpisodePageDirect(ep.url).then((r) => r?.servers ?? []) :
      D.scrapeAnime3rbEpisodeServers(ep.url));
    console.log(`\n=== [${ep.kind}] ${ep.label}  list=${(list as any[] | null)?.length ?? 0} in ${ms}ms ${err}`);
    for (const s of (list as any[]) ?? []) {
      const ex = EXTRACTORS[s.provider];
      const pol = providerPolicy(s.provider);
      const key = `${ep.kind}:${s.provider}`;
      summary[key] ??= { ok: 0, fail: 0, ms: [], notes: new Set() };
      if (!ex) {
        const [dead] = await timed(D.probeEmbedDead(s.iframeUrl));
        console.log(`  - ${s.provider.padEnd(11)} ${s.name}  [no native extractor, ${pol.resolution}] dead=${dead} ${s.iframeUrl.slice(0, 90)}`);
        summary[key].fail++; summary[key].notes.add(dead ? "dead" : "webview-only");
        continue;
      }
      const [res, ems, eerr] = await timed(ex(s.iframeUrl));
      summary[key].ms.push(ems);
      if (!res?.url) {
        console.log(`  ✗ ${s.provider.padEnd(11)} ${s.name}  extract FAIL ${ems}ms ${eerr} dead=${D.isKnownDeadEmbed(s.iframeUrl)} ${s.iframeUrl.slice(0, 90)}`);
        summary[key].fail++; continue;
      }
      const valid = validateMediaUrl(res.url, s.provider);
      const media = await mediaCheck(res.url, s.iframeUrl, s.provider);
      const silent = /codec_type=video/.test(media) && !/codec_type=audio/.test(media);
      if (silent) summary[key].notes.add("NO-AUDIO");
      summary[key].ok++;
      console.log(`  ✓ ${s.provider.padEnd(11)} ${s.name}  ${ems}ms valid=${valid}${silent ? " ⚠NO-AUDIO" : ""}\n      ${res.url.slice(0, 110)}\n      ${media}`);
    }
  }
  console.log("\n=== SUMMARY");
  for (const [k, v] of Object.entries(summary).sort()) {
    const p50 = v.ms.sort((a, b) => a - b)[Math.floor(v.ms.length / 2)] ?? 0;
    console.log(`${k.padEnd(24)} ok=${v.ok} fail=${v.fail} p50=${p50}ms ${[...v.notes].join(",")}`);
  }
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
