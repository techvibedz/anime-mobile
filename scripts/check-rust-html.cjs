const assert = require("node:assert/strict");
const { direct, response } = require("./check-anime-search.cjs");

module.exports = async (invoke, load, seed) => {
  const modern = '<A href="/movie/test?a=1&amp;b=2"><img src="p-400x300.jpg"><H3>🕊️ <b>فيلم</b> &amp; X</H3><div class="top-3">8.0</div><div class="top-2">فيلم</div></a>';
  const legacy = '<div class="anime-card-container"><img data-src="image.jpg?w=20"><div class="anime-card-title">\n<h3><a href="/anime/show">Test &#039;A&#39;</a></h3></div><div class="anime-card-type"><a>TV</a></div><div class="anime-card-status"><a>مستمر</a></div></div>';
  const meta = '<meta property="og:title" content="Show">';
  const listing = meta + modern + legacy + modern + legacy + '<a href="/anime/incomplete">';
  const episodes = '<title>Anime4up</title><a href="/episode/outside-99/">x</a><div class="anime-grid"><a title="الحلقة 7" href="/episode/انمي-show-الحلقة-7-مترجمة/">7</a><nav class="pagination"><a href="/episode/ignored-8/">';
  const detail = meta + '<title>Anime3rb</title><a href="/episode/show/1"></a> \\/episode\\/show\\/3 /episode/other/20';
  const slugs = seed.split("\n");
  const sitemap = slugs.map(s => "<loc>https://anime3rb.com/titles/" + s + "/</loc>").join("\n") + "<loc>partial";
  const cases = { wit: listing, up4: listing, episodes, a3rbEpisodes: detail, slugs: sitemap };
  const input = Object.entries(cases).map(([key, value]) => key + " " + Buffer.from(value).toString("base64")).join("\n");
  const results = invoke(input, "--html").toString().trimEnd().split("\n");
  const captured = Object.fromEntries(Object.keys(cases).map((key, i) => [key, results[i]]));
  const used = new Set();
  const engine = { available: true, extractHtmlV1: async (kind, html) => {
    if (html !== cases[kind]) return null;
    used.add(kind);
    return captured[kind];
  }};
  const { nativeExtract } = load("lib/nativeCatalog.ts", { expo: { requireOptionalNativeModule: () => engine } });
  assert.deepEqual(await nativeExtract("slugs", sitemap), slugs);
  const run = async (kind, fn) => {
    const api = module => direct(async () => response(cases[kind]), async () => null, module);
    const expected = JSON.stringify(await fn(api(null)));
    const actual = JSON.stringify(await fn(api(engine)));
    assert.ok(used.has(kind), kind + " did not call native bridge");
    assert.ok(await nativeExtract(kind, cases[kind]), kind + " returned no usable rows");
    assert.equal(actual, expected, kind);
    return JSON.parse(actual);
  };
  assert.equal((await run("wit", d => d.fetchWitListingDirect("https://witanime.site/movies"))).length, 2);
  assert.equal((await run("up4", d => d.searchAnime4upDirectList("show"))).length, 1);
  assert.ok(await run("episodes", d => d.findUp4EpisodeAcrossPages("https://w1.anime4up.rest/anime/show/", 7)));
  assert.equal((await run("a3rbEpisodes", d => d.scrapeAnime3rbTitlePage("https://anime3rb.com/titles/show"))).episodes.length, 3);
  for (const value of [null, "[]", "[[]]", "{", '[["href",2]]']) {
    engine.extractHtmlV1 = async () => value;
    assert.equal(await nativeExtract("wit", listing), null);
  }
  engine.extractHtmlV1 = async () => { throw Error("unavailable"); };
  assert.equal(await nativeExtract("up4", listing), null);
  console.log("JNI HTML parity passed for both card layouts, episode grids, escaped episodes and", slugs.length, "sitemap entries");
};
