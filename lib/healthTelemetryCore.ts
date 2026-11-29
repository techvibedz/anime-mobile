// Pure core of the all-users health telemetry (see lib/healthTelemetry.ts).
// No React Native imports — unit-tested by lib/healthTelemetryCore.test.ts.
//
// Counting is O(1) per event and allocation-free after the first event per
// component; batches are tiny (≤ MAX_COMPONENTS rows of five numbers).

export const COMPONENT_RE = /^[a-z0-9:._-]{1,48}$/;
/** Server accepts at most 40 rows per batch. */
export const MAX_COMPONENTS = 40;

export interface HealthRow {
  c: string;
  ok: number;
  fail: number;
  /** Sum of durations of the successful events that carried one. */
  ms: number;
  /** How many successful events carried a duration. */
  n: number;
}

export class HealthCounters {
  private rows = new Map<string, HealthRow>();

  /** Record one outcome. Unknown/invalid component names are ignored. */
  note(component: string, ok: boolean, ms?: number): void {
    if (!COMPONENT_RE.test(component)) return;
    let row = this.rows.get(component);
    if (!row) {
      if (this.rows.size >= MAX_COMPONENTS) return;
      row = { c: component, ok: 0, fail: 0, ms: 0, n: 0 };
      this.rows.set(component, row);
    }
    if (ok) {
      row.ok++;
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0 && ms <= 120_000) {
        row.ms += Math.round(ms);
        row.n++;
      }
    } else {
      row.fail++;
    }
  }

  get size(): number {
    return this.rows.size;
  }

  /** Take everything recorded so far and reset. */
  drain(): HealthRow[] {
    const out = [...this.rows.values()].filter((r) => r.ok + r.fail > 0);
    this.rows.clear();
    return out;
  }

  /** Put a batch back (send failed) — merged with anything recorded since. */
  restore(batch: readonly HealthRow[]): void {
    for (const b of batch) {
      if (!COMPONENT_RE.test(b.c)) continue;
      const row = this.rows.get(b.c);
      if (row) {
        row.ok += b.ok; row.fail += b.fail; row.ms += b.ms; row.n += b.n;
      } else if (this.rows.size < MAX_COMPONENTS) {
        this.rows.set(b.c, { ...b });
      }
    }
  }
}

/** Timing-recorder host label (scraper/timing.ts hostLabel: "witanime" /
 * "anime4up" / "anime3rb" or a bare hostname) → source id, or null for hosts
 * we don't report (video hosts, CDNs, APIs). */
export function sourceIdFor(label: string): string | null {
  const host = (label || "").toLowerCase();
  if (host === "witanime" || host === "anime4up" || host === "anime3rb") return host;
  // anime4up's rotating mirror (w1.anime4up.rest 307s to e.g. 4i.nku67qv.shop).
  // Its video CDNs are also *.shop but named cdnN.* — and never page loads.
  if (/^(?!cdn)[a-z0-9]{1,3}\.[a-z0-9]{5,9}\.shop$/.test(host)) return "anime4up";
  if (/(^|\.)3asq\.online$/.test(host)) return "asq";
  if (/(^|\.)hijala\.(org|com)$/.test(host)) return "hijala";
  if (/(^|\.)(lekmanga\.site|mangalik\.net)$/.test(host)) return "mangalik";
  if (/(^|\.)mangawy\.org$/.test(host)) return "mangawy";
  return null;
}

/** One timing sample → health component ("src:<id>" for the fast direct path,
 * "wv:<id>" for the hidden-WebView fallback) + whether it worked; null when
 * the sample isn't a source page load or says nothing (skipped/cancelled). */
export function timingToHealth(sample: { kind: string; host: string; outcome: string }): { component: string; ok: boolean } | null {
  // skipped/cancelled say nothing; notfound (404) is a normal answer to a slug probe.
  if (sample.outcome === "skipped" || sample.outcome === "cancelled" || sample.outcome === "notfound") return null;
  const prefix = sample.kind === "direct" ? "src" : sample.kind === "webview" ? "wv" : null;
  const id = prefix ? sourceIdFor(sample.host) : null;
  return prefix && id ? { component: `${prefix}:${id}`, ok: sample.outcome === "ok" } : null;
}
