// Run: npx tsx lib/healthTelemetryCore.test.ts
import assert from "node:assert";
import { HealthCounters, MAX_COMPONENTS, timingToHealth } from "./healthTelemetryCore";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e: any) { failed++; console.error(`FAIL  ${name}\n      ${e?.message || e}`); }
}

test("counts ok/fail and averages only successful durations", () => {
  const c = new HealthCounters();
  c.note("src:witanime", true, 1000);
  c.note("src:witanime", true, 3000);
  c.note("src:witanime", false, 9000);
  c.note("src:witanime", true); // no duration
  assert.deepEqual(c.drain(), [{ c: "src:witanime", ok: 3, fail: 1, ms: 4000, n: 2 }]);
  assert.equal(c.size, 0);
});

test("invalid names and absurd durations are ignored", () => {
  const c = new HealthCounters();
  c.note("BAD NAME", true);
  c.note("x".repeat(60), true);
  c.note("home", true, -5);
  c.note("home", true, 999_999);
  assert.deepEqual(c.drain(), [{ c: "home", ok: 2, fail: 0, ms: 0, n: 0 }]);
});

test("component count is capped (server accepts ≤ 40 rows)", () => {
  const c = new HealthCounters();
  for (let i = 0; i < MAX_COMPONENTS + 10; i++) c.note(`c${i}`, true);
  assert.equal(c.drain().length, MAX_COMPONENTS);
});

test("a failed send is restored and merged with new events", () => {
  const c = new HealthCounters();
  c.note("servers", true, 500);
  const batch = c.drain();
  c.note("servers", false);
  c.restore(batch);
  assert.deepEqual(c.drain(), [{ c: "servers", ok: 1, fail: 1, ms: 500, n: 1 }]);
});

test("timing samples map to source components", () => {
  assert.deepEqual(timingToHealth({ kind: "direct", host: "witanime", outcome: "ok" }), { component: "src:witanime", ok: true });
  assert.deepEqual(timingToHealth({ kind: "webview", host: "anime3rb", outcome: "cf" }), { component: "wv:anime3rb", ok: false });
  assert.deepEqual(timingToHealth({ kind: "direct", host: "3asq.online", outcome: "timeout" }), { component: "src:asq", ok: false });
  assert.deepEqual(timingToHealth({ kind: "webview", host: "lekmanga.site", outcome: "ok" }), { component: "wv:mangalik", ok: true });
  assert.deepEqual(timingToHealth({ kind: "direct", host: "hijala.org", outcome: "ok" }), { component: "src:hijala", ok: true });
  assert.deepEqual(timingToHealth({ kind: "direct", host: "mangawy.org", outcome: "http" }), { component: "src:mangawy", ok: false });
  // not reported: video hosts, video resolves, warm-ups, skipped/cancelled
  assert.equal(timingToHealth({ kind: "direct", host: "vid3rb", outcome: "ok" }), null);
  assert.equal(timingToHealth({ kind: "resolve", host: "witanime", outcome: "ok" }), null);
  assert.equal(timingToHealth({ kind: "cf-warm", host: "anime3rb", outcome: "ok" }), null);
  assert.equal(timingToHealth({ kind: "direct", host: "witanime", outcome: "skipped" }), null);
  assert.equal(timingToHealth({ kind: "direct", host: "anime3rb", outcome: "notfound" }), null);
  assert.equal(timingToHealth({ kind: "direct", host: "evil.example", outcome: "ok" }), null);
  assert.deepEqual(timingToHealth({ kind: "webview", host: "4i.nku67qv.shop", outcome: "error" }), { component: "wv:anime4up", ok: false });
  assert.equal(timingToHealth({ kind: "direct", host: "cdn1.k1c6x8p.shop", outcome: "ok" }), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
