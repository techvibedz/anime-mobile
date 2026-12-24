// Lane re-roll for native playback (desktop 0.17.2 parity).
//
// Measured 2026-12-11 on the user's ISP: six connections to the SAME server at
// the SAME moment ran at 0.4, 0.6, 0.6, 1.9, 3.2 and 19.7 MB/s. The ISP spreads
// TCP connections over routes of very different speed, so one unlucky
// connection made a stream crawl on a fast line, for the whole episode,
// because ExoPlayer keeps reading from the connection it opened.
//
// The fix in JS (OTA-safe): when playback stalls, or the buffer is nearly
// gone and refilling slower than real time, reload the same source in place
// at the current position. That drops the in-flight connection and ExoPlayer
// opens a new one, which means a new route. Reloading discards the buffer, so it
// only fires when there is (almost) none left to lose, and within a budget so a
// server that is slow on every route doesn't reload in a loop.

export const LANE = {
  stallMs: 3000,          // mid-watch "loading" this long → new connection
  afterSeekMs: 8000,      // a seek's refill is not a slow lane
  lowBufferSec: 15,       // proactive re-roll only below this much buffer
  growthWindowMs: 10_000,
  minGrowth: 1.1,         // media seconds buffered per wall second
  cooldownMs: 15_000,
  budget: 4,
  budgetWindowMs: 3 * 60_000,
} as const;

export type LaneSample = { t: number; buffered: number };

export class LaneWatch {
  private samples: LaneSample[] = [];
  private rerolls: number[] = [];
  private lastRerollAt = -Infinity;

  /** Forget growth history (seek, reload, pause). */
  reset(): void { this.samples = []; }

  private canReroll(now: number): boolean {
    if (now - this.lastRerollAt < LANE.cooldownMs) return false;
    this.rerolls = this.rerolls.filter((t) => now - t < LANE.budgetWindowMs);
    return this.rerolls.length < LANE.budget;
  }

  /** Media-seconds buffered per wall second over the window (null = not enough data). */
  growth(now: number): number | null {
    const recent = this.samples.filter((s) => now - s.t <= LANE.growthWindowMs);
    if (recent.length < 2) return null;
    const first = recent[0];
    const last = recent[recent.length - 1];
    if (last.t - first.t < LANE.growthWindowMs * 0.8) return null;
    return (last.buffered - first.buffered) / ((last.t - first.t) / 1000);
  }

  /**
   * Feed one watchdog tick. Returns a reason when the connection should be
   * replaced now (the caller reloads the source), else null.
   */
  tick(input: {
    now: number;
    started: boolean;
    playing: boolean;          // user wants playback (not paused)
    loadingForMs: number;      // 0 unless status === "loading"
    sinceSeekMs: number;
    currentTime: number;       // seconds
    bufferedPosition: number;  // seconds (absolute end of buffer)
  }): string | null {
    const { now } = input;
    if (!input.started || input.sinceSeekMs < LANE.afterSeekMs) { this.reset(); return null; }
    if (input.bufferedPosition > 0) {
      this.samples.push({ t: now, buffered: input.bufferedPosition });
      while (this.samples.length && now - this.samples[0].t > LANE.growthWindowMs + 2000) this.samples.shift();
    }
    let reason: string | null = null;
    if (input.loadingForMs >= LANE.stallMs) {
      reason = "stalled";
    } else if (input.playing && input.loadingForMs === 0) {
      const ahead = input.bufferedPosition - input.currentTime;
      const g = this.growth(now);
      if (ahead >= 0 && ahead < LANE.lowBufferSec && g !== null && g < LANE.minGrowth) {
        reason = `slow refill ${g.toFixed(2)}x`;
      }
    }
    if (!reason || !this.canReroll(now)) return null;
    this.rerolls.push(now);
    this.lastRerollAt = now;
    this.reset();
    return reason;
  }
}
