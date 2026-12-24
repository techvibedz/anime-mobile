import { probeMediaUrl } from "./videoProviders";
import assert from "node:assert/strict";
import { catalogUrl, dubDetail, dubServers, nativeServer, parseDubPage, rankDubbed } from "./stardima";
import { isEpisodeUrl, toAnimeUrl, favoriteKey, isAnimeDetailUrl } from "./favoritesIdentity";

const site = "https://www.stardima.com";
const show = site + "/tvshow/one";
const ep = show + "/play/123";
const movie = site + "/movie/two";
const film = site + "/play/two";
const card = (url: string, label: string) =>
  '<img src="https://image.tmdb.org/t/p/w500/x.jpg"><a href="' + url + '"></a><h4>A &amp; B</h4><p>' + label + '</p>';
const page = '<div data-last-page="2">' + card(show, "مدبلج فصحى") + card(movie, "مدبلج") +
  card(show, "مدبلج فصحى") + card(site + "/movie/sub", "مترجم") + card("https://evil.example/movie/x", "مدبلج");
const parsed = parseDubPage(page, 1);
assert.deepEqual(parsed.items.map(x => x.href), [show, movie]);
assert.equal(parsed.items[0].title, "A & B");
assert.equal(parsed.more, true);
const episodeCard = card(ep, "مدبلج").replace("</a>", "<h3>Episode 1</h3><p>Show title</p></a>");
assert.equal(parseDubPage(page + episodeCard, 1).items.length, 2);
assert.equal(parseDubPage('<div data-last-page="1">' + episodeCard, 1).items[0].title, "Show title");
assert.equal(parseDubPage(page, 2).more, false);
const verified = parseDubPage(page, 1).items;
const trending = 'الرائج</h2>embla__slide<a href="/tvshow/unknown">embla__slide<a href="/movie/two"><h2>Other';
assert.deepEqual(rankDubbed(verified, trending).map(i => i.href), [movie, show]);
assert.deepEqual(rankDubbed(verified, ""), verified);
assert.throws(() => parseDubPage("unavailable", 1));
assert.equal(catalogUrl("summer", 2, ""), site + "/search?query=" + encodeURIComponent("صيف") + "&page=2");
assert.equal(catalogUrl("search", 1, "a&b"), site + "/search?query=a%26b&page=1");
for (const [link, parent] of [[ep, show], [film, movie]]) {
  assert.ok(isEpisodeUrl(link));
  assert.ok(isAnimeDetailUrl(parent));
  assert.equal(toAnimeUrl(link), parent);
  assert.equal(favoriteKey(link), favoriteKey(parent));
}
assert.equal(nativeServer("https://mixdrop.ag/f/123", 1, "Mixdrop")?.iframeUrl, "https://mixdrop.ag/e/123");
assert.equal(nativeServer("https://iimag.top/embed2/?id=https%3A%2F%2Flulustream.com%2Fe%2F123", 2, "Lulu")?.provider, "luluvdo");
assert.equal(nativeServer("https://mixdrop.ag.evil.example/e/x", 3, "Fake"), null);

async function run() {
  const original = global.fetch;
  const hub = "https://v2.hyperwatching.com";
  const routes = new Map<string, string>([
    [show, '<meta property="og:title" content="A"><meta property="og:video" content="' + ep + '">'],
    [movie, '<meta property="og:title" content="B"><a href="' + film + '">'],
    [ep, '<div data-season-id="8"></div><div data-season-id="9"></div>'],
    [hub + "/watch/id", '<div data-page="' + JSON.stringify({ props: { video: { servers:
      [1, 2, 3].map(id => ({ id, name: "Mixdrop", status: "completed", is_vip: id === 3 }))
    } } }).replace(/"/g, "&quot;") + '">'],
    [hub + "/embed/id/server/2/url", JSON.stringify({ watch_url: "https://mixdrop.ag/f/123" })],
    [hub + "/master.m3u8", "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900\nchild/list.m3u8"],
    [hub + "/child/list.m3u8", "#EXTM3U\n#EXTINF:5,\nseg.ts"],
  ]);
  for (const season of [8, 9]) routes.set(site + "/series/season/" + season + "?X-Requested-With=XMLHttpRequest",
    JSON.stringify({ series_id: "one", episodes: [
      { id: 115 + season, episode_number: 1, title: "Episode", watch_url: hub + "/watch/id", is_exclusive: false },
      { id: 215 + season, episode_number: 2, is_exclusive: true },
    ] }));
  const calls: string[] = [];
  global.fetch = async input => {
    const url = String(input);
    calls.push(url);
    return routes.has(url) ? new Response(routes.get(url)) : new Response("", { status: 403 });
  };
  try {
    assert.equal((await dubDetail(movie)).episodes[0].href, film);
    const detail = await dubDetail(show);
    assert.deepEqual(detail.episodes.map(x => x.number), [1, 2]);
    let partial = 0;
    const result = await dubServers({ episodeUrl: ep, onPartial: () => partial++ }, async () => hub + "/play.mp4");
    assert.equal(partial, 1);
    assert.equal(result.data.serverCount, 1);
    assert.ok(!calls.includes(hub + "/embed/id/server/3/url"));
    assert.equal(await probeMediaUrl(hub + "/master.m3u8", {}), false);
    assert.ok(calls.includes(hub + "/child/seg.ts"));
    routes.set(hub + "/child/seg.ts", "video");
    assert.equal(await probeMediaUrl(hub + "/master.m3u8", {}), true);
  } finally {
    global.fetch = original;
  }
  console.log("Stardima catalog, identity, seasons, native mirrors and segment checks passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
