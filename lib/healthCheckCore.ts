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
