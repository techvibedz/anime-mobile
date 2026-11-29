// All-users health telemetry — feeds the admin App Health "live" view.
//
// Cost to the user, by design:
//   • NO extra network work: nothing here fetches a source, opens a WebView or
//     probes a video. It only counts the outcome of work the app is already
//     doing for the user (source page loads recorded by scraper/timing.ts).
//   • Counting is an O(1) in-memory increment.
//   • Sending is ONE small RPC (≤ 40 rows of numbers, ~1–2 KB) at most every
//     5 minutes while the app is open, plus one when it goes to the background
//     — and only if there is something to send and the user is signed in.
//     What can't be sent yet is kept in one small local entry until next time.
//   • Never throws, never awaited by the caller, never blocks a screen.
// The server keeps only hourly counters per component (no user id).

import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabase, isSupabaseConfigured } from "./supabase";
import { HealthCounters, timingToHealth, type HealthRow } from "./healthTelemetryCore";
import { addTimingListener } from "./scraper/timing";

const FLUSH_EVERY_MS = 5 * 60_000;
/** The server drops a second batch inside 4 minutes; don't even send it. */
const MIN_GAP_MS = 4.5 * 60_000;
const PENDING_KEY = "@health_telemetry_pending_v1";

const counters = new HealthCounters();
let timer: ReturnType<typeof setInterval> | null = null;
let lastSentAt = 0;
let sending = false;
let restored = false;

/** Record one outcome of something the app just did for the user. */
export function noteHealth(component: string, ok: boolean, ms?: number): void {
  try { counters.note(component, ok, ms); } catch {}
}

// Every source page load the app already makes (direct fetch or hidden-WebView
// fallback, anime and manga) is recorded by scraper/timing.ts; count those.
addTimingListener((sample) => {
  const h = timingToHealth(sample);
  if (h) noteHealth(h.component, h.ok, sample.ms);
});

async function flush(): Promise<boolean> {
  if (sending || !isSupabaseConfigured || counters.size === 0) return false;
  if (Date.now() - lastSentAt < MIN_GAP_MS) return false;
  sending = true;
  const batch = counters.drain();
  try {
    // Local session read (no network). Signed-out users don't report.
    const { data } = await supabase.auth.getSession();
    if (!data.session) { counters.restore(batch); return false; }
    const { error } = await supabase.rpc("report_app_health", { p_rows: batch });
    if (error) { counters.restore(batch); return false; }
    lastSentAt = Date.now();
    return true;
  } catch {
    counters.restore(batch);
    return false;
  } finally {
    sending = false;
  }
}

/** App came to the foreground (signed in): send at most every 5 minutes. */
export function startHealthTelemetry(): void {
  if (!restored) {
    restored = true;
    // Counts the previous session couldn't send (killed in the background).
    AsyncStorage.getItem(PENDING_KEY).then((raw) => {
      if (!raw) return;
      AsyncStorage.removeItem(PENDING_KEY).catch(() => {});
      const rows = JSON.parse(raw) as HealthRow[];
      if (Array.isArray(rows)) counters.restore(rows);
    }).catch(() => {});
  }
  if (timer) return;
  timer = setInterval(() => { void flush(); }, FLUSH_EVERY_MS);
}

/** App went to the background: stop the timer and send what's pending —
 * or, if it's too soon to send, keep it locally for the next session. */
export function stopHealthTelemetry(): void {
  if (timer) { clearInterval(timer); timer = null; }
  void flush().then((sent) => {
    if (sent || counters.size === 0) {
      AsyncStorage.removeItem(PENDING_KEY).catch(() => {});
      return;
    }
    // Snapshot without draining: still in memory if the app comes back.
    const snapshot = counters.drain();
    counters.restore(snapshot);
    AsyncStorage.setItem(PENDING_KEY, JSON.stringify(snapshot)).catch(() => {});
  });
}
