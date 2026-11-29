import assert from "node:assert/strict";
import { canonicalSourceUrl, isAnime4upHost, isAnime4upMirrorHost } from "./up4Mirror";
import { identifySource, isAnime4upUrl, sourceCandidates } from "./sourceDomains";
import { canonicalizeLinks } from "./bus";
import { toAnimeUrl } from "../favoritesIdentity";

const MIRROR_EP = "https://4o.nt2ja8i.shop/episode/%D8%A7%D9%86%D9%85%D9%8A-tank-chair-%D8%A7%D9%84%D8%AD%D9%84%D9%82%D8%A9-9-%D9%85%D8%AA%D8%B1%D8%AC%D9%85%D8%A9/";
const CANON_EP = MIRROR_EP.replace("4o.nt2ja8i.shop", "w1.anime4up.rest");

// The rotating mirror is anime4up — the bug was treating it as witanime.
assert.equal(isAnime4upMirrorHost("4o.nt2ja8i.shop"), true);
assert.equal(isAnime4upMirrorHost("4i.nku67qv.shop"), true);
assert.equal(isAnime4upMirrorHost("cdn3.nt2ja8i.shop"), false, "video CDN is not a page host");
assert.equal(isAnime4upMirrorHost("44y4h0r.shop"), false, "bare player host is not a page host");
assert.equal(isAnime4upMirrorHost("witanime.site"), false);
assert.equal(isAnime4upHost("w1.anime4up.rest"), true);
assert.equal(isAnime4upHost("anime4up.xyz"), true);
assert.equal(identifySource(MIRROR_EP), "anime4up");
assert.equal(identifySource("https://anime4up.xyz/anime/x/"), "anime4up");
assert.equal(isAnime4upUrl(MIRROR_EP), true);
assert.equal(isAnime4upUrl("https://witanime.site/watch/tank-chair/9"), false);
assert.equal(isAnime4upUrl(null), false);

// Canonicalization keeps path/query, rewrites only mirror hosts.
assert.equal(canonicalSourceUrl(MIRROR_EP), CANON_EP);
assert.equal(canonicalSourceUrl("https://4o.nt2ja8i.shop/anime/kanata-kara/?x=1"), "https://w1.anime4up.rest/anime/kanata-kara/?x=1");
assert.equal(canonicalSourceUrl("https://witanime.site/watch/a/1"), "https://witanime.site/watch/a/1");
assert.equal(canonicalSourceUrl("https://cdn2.nt2ja8i.shop/?token=a"), "https://cdn2.nt2ja8i.shop/?token=a");
assert.equal(canonicalSourceUrl(""), "");
assert.equal(canonicalSourceUrl("not a url"), "not a url");

// Fetch routing never pins the rotating mirror host.
assert.deepEqual(sourceCandidates(MIRROR_EP, null), [CANON_EP, CANON_EP.replace("w1.anime4up.rest", "anime4up.rest")]);

// WebView results: link fields canonicalized, embed/media fields untouched.
const result = canonicalizeLinks({
  episodes: [{ href: MIRROR_EP, animeHref: "https://4o.nt2ja8i.shop/anime/tank-chair/" }],
  servers: [{ iframeUrl: "https://4o.nt2ja8i.shop/Anime4up-S1/mal/63751/9/sub/" }],
  up4EpisodeUrl: MIRROR_EP,
});
assert.equal(result.episodes[0].href, CANON_EP);
assert.equal(result.episodes[0].animeHref, "https://w1.anime4up.rest/anime/tank-chair/");
assert.equal(result.servers[0].iframeUrl, "https://4o.nt2ja8i.shop/Anime4up-S1/mal/63751/9/sub/");
assert.equal(result.up4EpisodeUrl, CANON_EP);

// A mirror episode maps to its anime page with anime4up's slug rule.
assert.equal(toAnimeUrl(MIRROR_EP)?.includes("/anime/tank-chair"), true);

console.log("up4Mirror tests passed");
