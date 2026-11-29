// Run: npx tsx lib/healthCheckCore.test.ts
import assert from "node:assert";
import {
  agoLabel, crowdStatus, formatMs, healthTotals, liveSourceResults, liveSourceStatus, liveVideoResults, logStatus, rollUpStatus, sortResults, stepStatusFor, summarizeSteps,
  type HealthResult, type HealthStep,
} from "./healthCheckCore";

let passed = 0, failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e: any) { failed++; console.error(`FAIL  ${name}\n      ${e?.message || e}`); }
}

const step = (status: HealthStep["status"], critical = false, label = "x"): HealthStep => ({ label, status, critical });

test("roll-up: all ok → ok, slow → degraded, critical fail → down", () => {
  assert.equal(rollUpStatus([step("ok"), step("ok")]), "ok");
  assert.equal(rollUpStatus([step("ok"), step("slow")]), "degraded");
  assert.equal(rollUpStatus([step("ok"), step("fail")]), "degraded");
  assert.equal(rollUpStatus([step("ok"), step("fail", true)]), "down");
  assert.equal(rollUpStatus([step("fail"), step("fail")]), "down");
  assert.equal(rollUpStatus([step("skipped")]), "skipped");
  assert.equal(rollUpStatus([]), "skipped");
});

test("slow threshold", () => {
  assert.equal(stepStatusFor(900, 1000), "ok");
  assert.equal(stepStatusFor(1200, 1000), "slow");
});

test("summary names what failed, else what was slow", () => {
  assert.equal(summarizeSteps([step("ok", false, "الرئيسية"), step("fail", true, "السيرفرات")]), "فشل: السيرفرات");
  assert.equal(summarizeSteps([step("slow", false, "البحث")]), "بطيء: البحث");
  assert.equal(summarizeSteps([step("ok"), step("ok"), step("skipped")]), "2/2 اختبارات ناجحة");
});

test("totals + score + overall", () => {
  const r = (status: HealthResult["status"]) => ({ status } as HealthResult);
  const t = healthTotals([r("ok"), r("ok"), r("degraded"), r("down"), r("skipped")]);
  assert.deepEqual([t.ok, t.degraded, t.down, t.total], [2, 1, 1, 4]);
  assert.equal(t.score, 63);
  assert.equal(t.overall, "down");
  assert.equal(healthTotals([r("ok")]).overall, "ok");
  assert.equal(healthTotals([r("ok"), r("degraded")]).overall, "degraded");
  assert.equal(healthTotals([]).overall, "skipped");
});

test("24h user signals are shown but never move the live score", () => {
  const live = [{ status: "ok", group: "anime" }, { status: "degraded", group: "video" }] as HealthResult[];
  const withUsers = [...live, { status: "down", group: "users" }, { status: "down", group: "users" }] as HealthResult[];
  assert.deepEqual(healthTotals(withUsers), healthTotals(live));
});

test("crowd + log thresholds", () => {
  assert.equal(crowdStatus(2, 1), "skipped");
  assert.equal(crowdStatus(9, 1), "ok");
  assert.equal(crowdStatus(6, 4), "degraded");
  assert.equal(crowdStatus(2, 8), "down");
  assert.equal(logStatus(0, 0), "ok");
  assert.equal(logStatus(3, 0), "degraded");
  assert.equal(logStatus(25, 0), "down");
});

test("problems sort first", () => {
  const out = sortResults([
    { status: "ok", title: "b" }, { status: "down", title: "z" }, { status: "degraded", title: "a" }, { status: "ok", title: "a" },
  ] as const);
  assert.deepEqual(out.map((x) => x.status + x.title), ["downz", "degradeda", "oka", "okb"]);
});

test("labels", () => {
  const now = 10_000_000;
  assert.equal(agoLabel(now - 30_000, now), "الآن");
  assert.equal(agoLabel(now - 5 * 60_000, now), "قبل 5 د");
  assert.equal(agoLabel(now - 2 * 3_600_000, now), "قبل 2 س");
  assert.equal(formatMs(420), "420ms");
  assert.equal(formatMs(2340), "2.3s");
  assert.equal(formatMs(12_400), "12s");
  assert.equal(formatMs(undefined), "");
});

test("live source status from users' counters", () => {
  const c = (ok: number, fail: number) => ({ ok, fail, avgMs: null });
  assert.equal(liveSourceStatus(c(1, 0), c(0, 0)).status, "skipped");        // too little data
  assert.equal(liveSourceStatus(c(19, 1), c(0, 0)).status, "ok");            // 95% direct
  assert.equal(liveSourceStatus(c(2, 8), c(7, 1)).status, "degraded");       // direct fails, fallback rescues
  assert.equal(liveSourceStatus(c(6, 4), c(0, 0)).status, "degraded");       // 60% direct
  assert.equal(liveSourceStatus(c(1, 9), c(1, 4)).status, "down");           // both fail
  assert.equal(liveSourceStatus(c(0, 0), c(5, 0)).status, "degraded");       // only the fallback path used
});

test("live cards: sources always present, video merged across sources", () => {
  const counters = new Map([["src:witanime", { ok: 10, fail: 0, avgMs: 800 }]]);
  const src = liveSourceResults(counters, 1);
  assert.equal(src.length, 7);
  assert.equal(src.find((r) => r.id === "live:witanime")?.status, "ok");
  assert.equal(src.find((r) => r.id === "live:mangawy")?.status, "skipped");
  const video = liveVideoResults([
    { provider: "mp4upload", ok: 6, fail: 0, avgMs: 1000 },
    { provider: "mp4upload", ok: 3, fail: 1, avgMs: 2000 },
    { provider: "vk", ok: 0, fail: 6, avgMs: null },
    { provider: "generic", ok: 9, fail: 0, avgMs: null },
  ], { mp4upload: "Mp4upload" }, 1);
  assert.deepEqual(video.map((v) => [v.title, v.status]), [["Mp4upload", "ok"], ["vk", "down"]]);
  assert.equal(video[0].ms, 1333); // ok-weighted average start time
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
