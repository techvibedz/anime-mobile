import assert from "node:assert/strict";
import { isSafeNews, isSafeArticleText, isUnsafeMedia, pickMedia, quotedTitles, shortQuery, stripSeason, judgeTitle, type AlMedia } from "./newsSafety";

const media = (romaji: string, extra: Partial<AlMedia> = {}): AlMedia => ({
  isAdult: false, genres: [], popularity: 100, synonyms: [], title: { romaji, english: null }, tags: [], ...extra,
});

// Headline keyword guard
assert.equal(isSafeNews("New season announced"), true);
assert.equal(isSafeNews("Top 10 of 2026"), true);
assert.equal(isSafeNews("'Phantom Busters' Announces Main Cast, Staff"), true);
assert.equal(isSafeNews("'Ookami to Koushinryou' Reveals Additional Cast"), true);
assert.equal(isSafeNews("Uncensored Hentai OVA listed"), false);
assert.equal(isSafeNews("Spring Ecchi roundup"), false);
assert.equal(isSafeNews("Gravure Idol Releases Photobook"), false);
assert.equal(isSafeNews("Boys' Love Manga Gets Anime"), false);
assert.equal(isSafeNews("Sexy Swimsuit Figure Revealed"), false);
assert.equal(isSafeNews("R-18 Game Gets Anime"), false);
assert.equal(isSafeNews("Manga '30-sai made Doutei dato Mahoutsukai ni Nareru Rashii' Ends"), false);

// Body guard is narrower: plot words pass, explicit terms don't
assert.equal(isSafeArticleText("The story follows a love affair between two rivals."), true);
assert.equal(isSafeArticleText("The anime will stream uncensored on the platform."), false);

// Media judgement
assert.equal(isUnsafeMedia(media("A", { genres: ["Comedy", "Ecchi"] })), true);
assert.equal(isUnsafeMedia(media("A", { isAdult: true })), true);
assert.equal(isUnsafeMedia(media("A", { tags: [{ name: "Nudity", rank: 63 }] })), true);
assert.equal(isUnsafeMedia(media("A", { tags: [{ name: "Nudity", rank: 13 }] })), false);
assert.equal(isUnsafeMedia(media("A", { tags: [{ name: "Boys' Love", rank: 76 }] })), true);
assert.equal(isUnsafeMedia(media("A", { tags: [{ name: "Masochism", rank: 40, isAdult: true }] })), true);
assert.equal(isUnsafeMedia(media("A", { genres: ["Action"], tags: [{ name: "Heterosexual", rank: 80 }] })), false);

// Title matching
assert.equal(stripSeason("Kanan-sama wa Akumade Choroi 2nd Season"), "Kanan-sama wa Akumade Choroi");
assert.equal(stripSeason("One Punch Man Season 3 Part 2"), "One Punch Man");
assert.equal(shortQuery("30-sai made Doutei dato Mahoutsukai ni Nareru Rashii"), "30-sai made Doutei dato");
assert.deepEqual(quotedTitles("Manga 'Hagure Idol: Jigoku-hen' Gets TV Anime"), ["Hagure Idol: Jigoku-hen"]);
assert.equal(quotedTitles("Voice Actress Announces Marriage").length, 0);

// The real leak: season-suffixed headline vs AniList's different sequel title.
const kanan = media("Kanan-sama wa Akumade Choroi 2 EASY", { genres: ["Comedy", "Ecchi"] });
const kanan1 = media("Kanan-sama wa Akumade Choroi", { genres: ["Comedy", "Ecchi"], popularity: 5000 });
assert.equal(judgeTitle("Kanan-sama wa Akumade Choroi 2nd Season", [[kanan], [kanan1]]), true);

// Short titles must match exactly — 'Magi' must not hit an adult lookalike.
assert.equal(pickMedia("Magi", [media("Magi Magic", { isAdult: true })]), null);
// Long short-name → full LN title containment
const cheat = media("Tsuihou Sareta Cheat Fuyo Majutsushi wa Kimama na Second Life wo Ouka Suru");
assert.equal(pickMedia("Cheat Fuyo Majutsushi", [cheat]), cheat);

console.log("newsSafety: ok");
