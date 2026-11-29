// Pure scoring for the admin App Health panel (app/admin/health.tsx).
// No React Native imports — unit-tested by lib/healthCheckCore.test.ts.
//
// A check is a short pipeline of steps (e.g. home → search → servers). Each
// step is ok / slow / fail; the check's status rolls up from them:
//   every step ok                       → "ok"
//   something slow, or a non-critical
//   step failed, or it only worked via
//   the slower fallback path            → "degraded"
//   a critical step failed              → "down"

export type HealthStatus = "ok" | "degraded" | "down" | "skipped";
export type StepStatus = "ok" | "slow" | "fail" | "skipped";

export interface HealthStep {
  label: string;
  status: StepStatus;
  ms?: number;
  detail?: string;
  /** A failed critical step means users can't use the thing at all. */
  critical?: boolean;
}

export type HealthGroupId = "anime" | "video" | "manga" | "services" | "users";

export interface HealthResult {
  id: string;
  group: HealthGroupId;
  title: string;
  /** Short line under the title: what was checked / what broke. */
  summary: string;
  icon: string;
  status: HealthStatus;
  ms: number;
  steps: HealthStep[];
  checkedAt: number;
}

export function stepStatusFor(ms: number, slowMs: number): StepStatus {
  return ms > slowMs ? "slow" : "ok";
}

export function rollUpStatus(steps: readonly HealthStep[]): HealthStatus {
  const ran = steps.filter((s) => s.status !== "skipped");
  if (!ran.length) return "skipped";
  if (ran.some((s) => s.status === "fail" && s.critical)) return "down";
  if (ran.every((s) => s.status === "fail")) return "down";
  if (ran.some((s) => s.status === "fail" || s.status === "slow")) return "degraded";
  return "ok";
}

/** One-line Arabic summary for a check card. */
export function summarizeSteps(steps: readonly HealthStep[]): string {
  const failed = steps.filter((s) => s.status === "fail");
  const slow = steps.filter((s) => s.status === "slow");
  if (failed.length) return `فشل: ${failed.map((s) => s.label).join("، ")}`;
  if (slow.length) return `بطيء: ${slow.map((s) => s.label).join("، ")}`;
  const ran = steps.filter((s) => s.status !== "skipped");
  return ran.length ? `${ran.length}/${ran.length} اختبارات ناجحة` : "لم يتم الفحص";
}

export interface HealthTotals {
  ok: number;
  degraded: number;
  down: number;
  total: number;
  /** 0–100: ok counts 1, degraded 0.5, down 0. */
  score: number;
  overall: HealthStatus;
}

/** Groups that are historical context (last 24h of users' data), shown but NOT
 * part of the live score: their row count changes with time (log tags come and
 * go), which made the score move between runs with nothing actually broken. */
export const UNSCORED_GROUPS: readonly HealthGroupId[] = ["users"];

export function healthTotals(results: readonly HealthResult[]): HealthTotals {
  let ok = 0, degraded = 0, down = 0;
  for (const r of results) {
    if (UNSCORED_GROUPS.includes(r.group)) continue;
    if (r.status === "ok") ok++;
    else if (r.status === "degraded") degraded++;
    else if (r.status === "down") down++;
  }
  const total = ok + degraded + down;
  const score = total ? Math.round(((ok + degraded * 0.5) / total) * 100) : 0;
  const overall: HealthStatus = !total ? "skipped" : down ? "down" : degraded ? "degraded" : "ok";
  return { ok, degraded, down, total, score, overall };
}

/** Crowd playback stats (24h) → status. Needs a few attempts to judge. */
export function crowdStatus(ok: number, fail: number): HealthStatus {
  const n = ok + fail;
  if (n < 5) return "skipped";
  const rate = ok / n;
  if (rate >= 0.8) return "ok";
  if (rate >= 0.5) return "degraded";
  return "down";
}

/** Error-log volume (24h) for one tag → status. */
export function logStatus(errors: number, warns: number): HealthStatus {
  if (errors >= 20) return "down";
  if (errors >= 3 || warns >= 30) return "degraded";
  return "ok";
}

const STATUS_RANK: Record<HealthStatus, number> = { down: 0, degraded: 1, ok: 2, skipped: 3 };

/** Problems first, then by title — what the admin should look at is on top. */
export function sortResults<T extends Pick<HealthResult, "status" | "title">>(results: readonly T[]): T[] {
  return [...results].sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.title.localeCompare(b.title));
}

/** "الآن" / "قبل 5 د" / "قبل 2 س" / "قبل 3 ي". */
export function agoLabel(ts: number, now = Date.now()): string {
  const ms = now - ts;
  if (!Number.isFinite(ms) || ms < 60_000) return "الآن";
  if (ms < 3_600_000) return `قبل ${Math.floor(ms / 60_000)} د`;
  if (ms < 86_400_000) return `قبل ${Math.floor(ms / 3_600_000)} س`;
  return `قبل ${Math.floor(ms / 86_400_000)} ي`;
}

export function formatMs(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

/* ── all-users (live) view ──────────────────────────────────────────────
 * Built from counters every user's phone sends about work it was already
 * doing (lib/healthTelemetry.ts → admin_app_health) plus crowd playback
 * outcomes (get_server_health). Same HealthResult shape as a device scan so
 * the panel renders both the same way. */

export interface LiveCounter { ok: number; fail: number; avgMs: number | null }
const EMPTY: LiveCounter = { ok: 0, fail: 0, avgMs: null };

/** Fewer attempts than this → "not enough data" (unscored), never a verdict. */
export const LIVE_MIN_SAMPLES = 3;

function rate(c: LiveCounter): number | null {
  const n = c.ok + c.fail;
  return n ? c.ok / n : null;
}

function pct(r: number): string {
  return `${Math.round(r * 100)}%`;
}

function counterStep(label: string, c: LiveCounter): HealthStep {
  const n = c.ok + c.fail;
  if (!n) return { label, status: "skipped", detail: "لم يُستخدم" };
  const r = c.ok / n;
  const avg = c.avgMs != null ? ` · متوسط ${formatMs(c.avgMs)}` : "";
  return {
    label,
    status: r >= 0.85 ? "ok" : r >= 0.5 ? "slow" : "fail",
    detail: `${pct(r)} نجاح · ${c.ok} نجح · ${c.fail} فشل${avg}`,
  };
}

/**
 * One source from users' counters. Users get the page if the fast direct
 * fetch works OR the hidden-WebView fallback rescues it:
 *   direct ≥ 85%                        → healthy
 *   direct weak, fallback ≥ 70%         → slow (works, but via the fallback)
 *   direct 50–85% (no good fallback)    → slow
 *   otherwise                           → broken
 */
export function liveSourceStatus(direct: LiveCounter, fallback: LiveCounter): { status: HealthStatus; summary: string } {
  const n = direct.ok + direct.fail;
  const w = fallback.ok + fallback.fail;
  if (n + w < LIVE_MIN_SAMPLES) return { status: "skipped", summary: `بيانات قليلة (${n + w} محاولة) — غير محسوب` };
  const dr = rate(direct);
  const wr = rate(fallback);
  if (dr != null && dr >= 0.85) return { status: "ok", summary: `${pct(dr)} نجاح مباشر · ${n} محاولة` };
  if (wr != null && wr >= 0.7 && w >= 2) {
    return { status: "degraded", summary: `يعمل عبر المتصفح الاحتياطي (${pct(wr)})${dr != null ? ` · المباشر ${pct(dr)}` : ""}` };
  }
  if (dr != null && dr >= 0.5) return { status: "degraded", summary: `${pct(dr)} نجاح مباشر · ${n} محاولة` };
  return { status: "down", summary: `يفشل لدى المستخدمين${dr != null ? ` · المباشر ${pct(dr)}` : ""}${wr != null ? ` · الاحتياطي ${pct(wr)}` : ""}` };
}

export interface LiveSourceDef { id: string; group: HealthGroupId; title: string; icon: string }

export const LIVE_SOURCES: readonly LiveSourceDef[] = [
  { id: "witanime", group: "anime", title: "WitAnime", icon: "tv-outline" },
  { id: "anime4up", group: "anime", title: "Anime4up", icon: "film-outline" },
  { id: "anime3rb", group: "anime", title: "Anime3rb", icon: "play-circle-outline" },
  { id: "asq", group: "manga", title: "مانجا العاشق (3asq)", icon: "book-outline" },
  { id: "hijala", group: "manga", title: "حجالة", icon: "book-outline" },
  { id: "mangalik", group: "manga", title: "مانجا ليك", icon: "book-outline" },
  { id: "mangawy", group: "manga", title: "مانجاوي", icon: "book-outline" },
];

/** Live source cards from admin_app_health rows ("src:<id>" / "wv:<id>"). */
export function liveSourceResults(counters: ReadonlyMap<string, LiveCounter>, now = Date.now()): HealthResult[] {
  return LIVE_SOURCES.map((def) => {
    const direct = counters.get(`src:${def.id}`) ?? EMPTY;
    const fallback = counters.get(`wv:${def.id}`) ?? EMPTY;
    const { status, summary } = liveSourceStatus(direct, fallback);
    return {
      id: `live:${def.id}`, group: def.group, title: def.title, icon: def.icon,
      status, summary, ms: direct.avgMs ?? 0, checkedAt: now,
      steps: [counterStep("المسار المباشر (سريع)", direct), counterStep("المتصفح الاحتياطي", fallback)],
    };
  });
}

/** Live video-host cards from crowd playback rows, merged across sources. */
export function liveVideoResults(
  rows: readonly { provider: string; ok: number; fail: number; avgMs: number | null }[],
  labels: Readonly<Record<string, string>>,
  now = Date.now(),
): HealthResult[] {
  const byProvider = new Map<string, { ok: number; fail: number; msSum: number; msN: number }>();
  for (const r of rows) {
    const p = (r.provider || "generic").toLowerCase();
    if (p === "generic") continue;
    const acc = byProvider.get(p) ?? { ok: 0, fail: 0, msSum: 0, msN: 0 };
    acc.ok += r.ok; acc.fail += r.fail;
    if (r.avgMs != null && r.ok > 0) { acc.msSum += r.avgMs * r.ok; acc.msN += r.ok; }
    byProvider.set(p, acc);
  }
  return [...byProvider].map(([provider, a]) => {
    const n = a.ok + a.fail;
    const status = crowdStatus(a.ok, a.fail);
    const avgMs = a.msN ? Math.round(a.msSum / a.msN) : null;
    const r = n ? a.ok / n : 0;
    return {
      id: `live:video:${provider}`, group: "video" as HealthGroupId, title: labels[provider] ?? provider, icon: "videocam-outline",
      status,
      summary: status === "skipped" ? `بيانات قليلة (${n} تشغيل) — غير محسوب` : `${pct(r)} من ${n} تشغيل نجح عند المستخدمين`,
      ms: avgMs ?? 0, checkedAt: now,
      steps: [{
        label: "التشغيل عند المستخدمين",
        status: status === "skipped" ? "skipped" : status === "ok" ? "ok" : status === "degraded" ? "slow" : "fail",
        detail: `${a.ok} نجح · ${a.fail} فشل${avgMs != null ? ` · بدء التشغيل ${formatMs(avgMs)}` : ""}`,
      }],
    } satisfies HealthResult;
  });
}
