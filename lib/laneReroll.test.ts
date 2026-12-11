// Lane re-roll decisions (lib/laneReroll): stalls and slow refills on a nearly
// empty buffer get a fresh connection; healthy buffers, seeks and a server that
// is slow on every route do not cause a reload loop.
import assert from "node:assert";
import { LANE, LaneWatch } from "./laneReroll";

const base = { started: true, playing: true, loadingForMs: 0, sinceSeekMs: 60_000, currentTime: 100, bufferedPosition: 160 };

// A mid-watch stall gets a new connection.
{
  const w = new LaneWatch();
  assert.equal(w.tick({ ...base, now: 1000, loadingForMs: 1000 }), null, "short hiccup ignored");
  assert.equal(w.tick({ ...base, now: 3000, loadingForMs: 3000 }), "stalled");
  // Cooldown: the reload's own loading isn't a second reason.
  assert.equal(w.tick({ ...base, now: 7000, loadingForMs: 4000 }), null, "cooldown after a re-roll");
}

// A seek's refill is never a slow lane.
{
  const w = new LaneWatch();
  assert.equal(w.tick({ ...base, now: 5000, loadingForMs: 5000, sinceSeekMs: 2000 }), null);
}

// Slow refill on a low buffer → re-roll; the same rate on a deep buffer → keep it.
{
  const slow = new LaneWatch();
  let r: string | null = null;
  for (let t = 0; t <= 12_000; t += 1000) {
    // buffer grows 0.5s per second while playback consumes 1s/s: draining
    r = slow.tick({ ...base, now: t, currentTime: 100 + t / 1000, bufferedPosition: 110 + 0.5 * t / 1000 });
    if (r) break;
  }
  assert.ok(r && /slow refill/.test(r), `low buffer slow refill re-rolls (${r})`);

  const deep = new LaneWatch();
  for (let t = 0; t <= 12_000; t += 1000) {
    assert.equal(deep.tick({ ...base, now: t, currentTime: 100 + t / 1000, bufferedPosition: 200 + 0.5 * t / 1000 }), null, "deep buffer is left alone");
  }

  const fast = new LaneWatch();
  for (let t = 0; t <= 12_000; t += 1000) {
    assert.equal(fast.tick({ ...base, now: t, currentTime: 100 + t / 1000, bufferedPosition: 105 + 3 * t / 1000 }), null, "fast refill is left alone");
  }
}

// Budget: a server slow on every route stops reloading.
{
  const w = new LaneWatch();
  let count = 0;
  for (let t = 0; t < LANE.budgetWindowMs; t += 1000) {
    if (w.tick({ ...base, now: t, loadingForMs: 5000 })) count++;
  }
  assert.equal(count, LANE.budget, `re-rolls capped at ${LANE.budget} per window (got ${count})`);
}

console.log("PASS lane re-roll: stall, low-buffer slow refill, seek/deep-buffer exemptions, cooldown, budget");
