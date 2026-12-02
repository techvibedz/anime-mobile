import assert from "node:assert/strict";
import vm from "node:vm";
import { COLLECT_VID3RB_SOURCES_AFTER, HOOK_VID3RB_SOURCES_BEFORE } from "./scripts";
import { normalizeVid3rbSources, parseVid3rbSources } from "./direct";

// vid3rb now serves qualities only from /player/<id>/sources after the page's
// own Turnstile check (raw GETs get 422). These run the injected scripts
// against a simulated player page.

type Msg = { type: string; data?: any; message?: string };

function page(opts: { title?: string; body?: string; html?: string; captchaDisplay?: string } = {}) {
  const messages: Msg[] = [];
  const listeners: Record<string, (() => void)[]> = {};
  class FakeXHR {
    status = 0;
    responseText = "";
    private handlers: (() => void)[] = [];
    open(_m: string, _u: string) {}
    send() {}
    addEventListener(ev: string, fn: () => void) { if (ev === "load") this.handlers.push(fn); }
    finish(status: number, text: string) { this.status = status; this.responseText = text; this.handlers.forEach((h) => h()); }
  }
  class FakeMedia { muted = false; paused = false; pause() { this.paused = true; } play() { return "REAL_PLAY"; } }
  const captcha = { style: {} };
  const ctx: any = {
    XMLHttpRequest: FakeXHR,
    HTMLMediaElement: FakeMedia,
    Promise,
    Date,
    JSON,
    String,
    navigator: { userAgent: "RealWebView/1.0" },
    setTimeout: (fn: () => void) => { listeners.tick = [fn]; return 0; },
    ReactNativeWebView: { postMessage: (s: string) => messages.push(JSON.parse(s)) },
    getComputedStyle: () => ({ display: opts.captchaDisplay ?? "none" }),
    document: {
      title: opts.title ?? "[Anime3rb.com] Show - 1",
      body: { innerText: opts.body ?? "" },
      documentElement: { outerHTML: opts.html ?? "<html><script>var video_sources = [];</script></html>" },
      querySelector: (sel: string) => (sel === ".captcha-wrapper" ? captcha : null),
      querySelectorAll: () => [],
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(HOOK_VID3RB_SOURCES_BEFORE, ctx);
  return {
    ctx,
    messages,
    xhr(url: string) {
      const x = new ctx.XMLHttpRequest();
      x.open("GET", url);
      x.send();
      return x as FakeXHR;
    },
    collect() { vm.runInContext(COLLECT_VID3RB_SOURCES_AFTER(25000), ctx); },
    tick() { const fn = listeners.tick?.[0]; listeners.tick = []; fn?.(); },
  };
}

const reply = [
  { src: "https://video.vid3rb.com/video/a?speed=1&token=t1&expires=9", type: "video/mp4", label: "1080p", res: "1080" },
  { src: "https://video.vid3rb.com/video/b?speed=1&token=t2&expires=9", type: "video/mp4", label: "720p", res: "720" },
  { src: "https://video.vid3rb.com/video/c?speed=1&token=t3&expires=9", type: "video/mp4", label: "480p", res: "480" },
  { src: "", type: "video/mp4", label: "4K", res: "2160", premium: true },
];

function main() {
  // Normalizer: three free qualities, premium dropped, highest first.
  assert.deepEqual(normalizeVid3rbSources(reply).map((s) => s.res), [1080, 720, 480]);
  assert.deepEqual(normalizeVid3rbSources({ message: "nope" }), []);
  assert.deepEqual(normalizeVid3rbSources(null), []);
  // Legacy inline page still parses.
  const inline = `<script>var video_sources = ${JSON.stringify(reply).replace(/\//g, "\\/")};</script>`;
  assert.deepEqual(parseVid3rbSources(inline).map((s) => s.res), [1080, 720, 480]);

  // 1) The page's own /sources reply is captured and reported with the real UA.
  {
    const p = page();
    const x = p.xhr("https://video.vid3rb.com/player/abc/sources?token=t&expires=9&cf_token=T&cf_token_type=invisible");
    x.finish(200, JSON.stringify(reply));
    p.collect();
    assert.equal(p.messages.length, 1);
    assert.equal(p.messages[0].type, "result");
    assert.equal(p.messages[0].data.ua, "RealWebView/1.0");
    assert.deepEqual(normalizeVid3rbSources(p.messages[0].data.sources).map((s) => s.res), [1080, 720, 480]);
  }

  // 2) Collector started before the reply arrives: waits, then reports.
  {
    const p = page();
    p.collect();
    assert.equal(p.messages.length, 0, "nothing yet — still polling");
    p.xhr("https://video.vid3rb.com/player/abc/sources?x=1").finish(200, JSON.stringify(reply));
    p.tick();
    assert.equal(p.messages[0]?.type, "result");
  }

  // 3) Unrelated XHRs are ignored.
  {
    const p = page();
    p.xhr("https://video.vid3rb.com/analytics?e=1").finish(200, "[1,2,3]");
    p.collect();
    assert.equal(p.messages.length, 0);
  }

  // 4) Token rejected (422) → fail fast, never wait out the timeout.
  {
    const p = page();
    p.xhr("https://video.vid3rb.com/player/abc/sources?x=1").finish(422, '{"message":"invalid"}');
    p.collect();
    assert.equal(p.messages[0]?.type, "error");
    assert.match(p.messages[0].message!, /turnstile rejected \(422\)/);
  }

  // 5) Firewall page → the cf-hard-block marker the bypass listens for.
  {
    const p = page({ title: "Attention Required! | Cloudflare", body: "Sorry, you have been blocked" });
    p.collect();
    assert.match(p.messages[0]?.message ?? "", /cf-hard-block/);
  }

  // 6) Legacy inline sources (no XHR at all) → raw HTML handed back.
  {
    const p = page({ html: inline });
    p.collect();
    assert.equal(p.messages[0]?.type, "result");
    assert.deepEqual(parseVid3rbSources(p.messages[0].data.html).map((s) => s.res), [1080, 720, 480]);
  }

  // 7) Hidden player can't make sound: play() is neutralised.
  {
    const p = page();
    const media = new p.ctx.HTMLMediaElement();
    const out = media.play();
    assert.notEqual(out, "REAL_PLAY");
    assert.equal(media.muted, true);
    assert.equal(media.paused, true);
  }

  // 8) Hook is idempotent (re-injection on reload must not double-wrap).
  {
    const p = page();
    vm.runInContext(HOOK_VID3RB_SOURCES_BEFORE, p.ctx);
    p.xhr("https://video.vid3rb.com/player/abc/sources?x=1").finish(200, JSON.stringify(reply));
    p.collect();
    assert.equal(p.messages.filter((m) => m.type === "result").length, 1);
  }

  console.log("vid3rb source capture tests passed");
}

main();
