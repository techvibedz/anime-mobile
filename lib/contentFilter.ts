// Content filter — what a poster may show. Three layers:
//
//  1. Personal hide  — the user hides an anime for THEIR account only
//     (AsyncStorage + Supabase user_hidden_anime, RLS own rows). Synced on
//     sign-in so it follows the account across devices.
//  2. Safe mode      — OFF by default (opt-in in Settings). Posters of works AniList judges unsafe
//     (adult flag, Hentai/Ecchi, nudity tags — the same strict rules as the
//     News filter, lib/newsSafety isUnsafeMedia) are blurred. Verdicts are
//     looked up in batches of 10 titles per AniList request and cached on
//     disk, so each work costs one lookup ever.
//  3. Global hide    — the admin hides an anime for EVERY user (Supabase
//     hidden_anime, admin-only writes via RLS). See supabase/content-filter.sql.
//
// Personal identities include known aliases. Admin and safe mode keep their original keys.
// PosterCard reads the state through useContentState(), which only re-renders
// a card when ITS state changes (useSyncExternalStore with a per-card snapshot).

import { useMemo, useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { contentTokens, hiddenKey, indexHidden, type ContentTarget } from "./contentIdentity";
import { readStoredSession, supabase, isSupabaseConfigured } from "./supabase";
import { animeTitleKey } from "./history";
import { pickMedia, isUnsafeMedia, shortQuery, type AlMedia } from "./newsSafety";

export type ContentState = "ok" | "hidden" | "adult";

export interface HiddenAnime {
  key: string;
  title: string;
  image: string | null;
}

const SAFE_KEY = "@settings_safe_mode";
const PERSONAL_KEY = "@content_hidden_personal_v1";
const GLOBAL_KEY = "@content_hidden_global_v1";
const VERDICT_KEY = "@content_adult_verdicts_v1";
const VERDICT_MAX = 6000;

let safeMode = false;
let personal = new Map<string, HiddenAnime>();
let globalHidden = new Set<string>();
let verdicts: Record<string, 0 | 1> = {};
/** Titles the user tapped "show anyway" on, this session only. */
const revealed = new Set<string>();

/* ── Change notification ─────────────────────── */

const listeners = new Set<() => void>();
function emit(): void {
  for (const l of listeners) l();
}
function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/* ── Boot ─────────────────────────────────────── */

let owner = "";
let generation = 0;
let pending = new Set<string>();
let index = new Map<string, string>();
let ready = false;
let loading = Promise.resolve();
let sync = Promise.resolve();
let lastRemote = 0;
const storageKey = (id: string) => PERSONAL_KEY + ":" + (id || "guest");
function publish() {
  index = indexHidden(personal.values());
  emit();
}
function savePersonal() {
  const value = JSON.stringify({ rows: [...personal.values()], pending: [...pending] });
  return AsyncStorage.setItem(storageKey(owner), value);
}

function changeOwner(id: string) {
  if (generation && owner === id) return loading;
  const epoch = ++generation;
  owner = id;
  lastRemote = 0;
  ready = false;
  personal = new Map();
  pending = new Set();
  revealed.clear();
  publish();
  loading = (async () => {
    try {
      const raw = await AsyncStorage.getItem(storageKey(id));
      const legacy = raw ? null : await AsyncStorage.getItem(PERSONAL_KEY);
      if (epoch !== generation) return;
      const saved = raw ? JSON.parse(raw) : { rows: JSON.parse(legacy || "[]") };
      const rows: HiddenAnime[] = Array.isArray(saved.rows) ? saved.rows : [];
      personal = new Map(rows.filter(h => h?.key).map(h => [h.key, h]));
      pending = new Set(saved.pending ?? personal.keys());
      if (legacy) {
        await savePersonal();
        await AsyncStorage.removeItem(PERSONAL_KEY);
      }
    } catch { /* offline or damaged local data */ }
    if (epoch === generation) {
      ready = true;
      publish();
    }
  })();
  return loading;
}

const booted = (async () => {
  const session = isSupabaseConfigured ? await readStoredSession() : null;
  if (!generation) void changeOwner(session?.user.id || "");
  try {
    const [s, g, v] = await AsyncStorage.multiGet([SAFE_KEY, GLOBAL_KEY, VERDICT_KEY]);
    safeMode = s[1] === "1";
    globalHidden = new Set(JSON.parse(g[1] || "[]"));
    verdicts = JSON.parse(v[1] || "{}") || {};
  } catch {}
  await loading;
  publish();
})();
export async function initContentFilter() { await booted; await loading; }

// Serialize writes and reads. Pending removals act as tombstones offline.
// A late response from a previous account can never populate the active list.
export function refreshRemote(force = false): Promise<void> {
  if (!isSupabaseConfigured) return Promise.resolve();
  const epoch = generation;
  sync = sync.then(async () => {
    await initContentFilter();
    if (epoch !== generation) return;
    const id = owner;
    const pull = force || Date.now() - lastRemote >= 60000;
    if (id) {
      for (const key of [...pending]) {
        if (epoch !== generation) return;
        const h = personal.get(key);
        const table = supabase.from("user_hidden_anime");
        const { error } = h
          ? await table.upsert({ user_id: id, title_key: key, title: h.title, image: h.image }, { onConflict: "user_id,title_key" })
          : await table.delete().eq("user_id", id).eq("title_key", key);
        if (epoch !== generation) return;
        if (!error && personal.get(key) === h) pending.delete(key);
      }
      await savePersonal();
      if (pull) {
        const rows = new Map<string, HiddenAnime>();
        for (let offset = 0; ; offset += 500) {
          const { data, error } = await supabase.from("user_hidden_anime").select("title_key,title,image")
            .eq("user_id", id).order("title_key").range(offset, offset + 499);
          if (epoch !== generation || error || !data) return;
          for (const r of data) rows.set(r.title_key, { key: r.title_key, title: r.title || "", image: r.image });
          if (data.length < 500) break;
        }
        for (const key of pending) {
          const h = personal.get(key);
          if (h) rows.set(key, h); else rows.delete(key);
        }
        personal = rows;
        publish();
        await savePersonal();
      }
    }
    if (!pull || epoch !== generation) return;
    const { data, error } = await supabase.from("hidden_anime").select("title_key").limit(5000);
    if (!error && data && epoch === generation) {
      globalHidden = new Set(data.map(r => r.title_key));
      lastRemote = Date.now();
      publish();
      await AsyncStorage.setItem(GLOBAL_KEY, JSON.stringify([...globalHidden]));
    }
  }).catch(() => { /* retry pending changes on next refresh */ });
  return sync;
}
void booted.then(() => refreshRemote());
if (isSupabaseConfigured) supabase.auth.onAuthStateChange((event, session) => {
  if (event === "SIGNED_OUT" || event === "SIGNED_IN" || event === "INITIAL_SESSION") {
    void changeOwner(session?.user.id || "").then(() => refreshRemote(true));
  }
});

export function personalKey(t: ContentTarget) {
  if (!index.size) return;
  if ((!t.kind || t.kind === "anime") && personal.has(animeTitleKey(t.title))) return animeTitleKey(t.title);
  for (const token of contentTokens(t)) {
    const key = index.get((t.kind ?? "anime") + "|" + token);
    if (key) return key;
  }
}
export function isSuppressed(t: ContentTarget) {
  return !ready || !!personalKey(t) || ((!t.kind || t.kind === "anime") && globalHidden.has(animeTitleKey(t.title)));
}
export function useSuppressed(t: ContentTarget) {
  return useSyncExternalStore(subscribe, () => isSuppressed(t));
}
export function useVisibleItems<T>(items: readonly T[], target: (item: T) => ContentTarget) {
  const revision = useSyncExternalStore(subscribe, () => index);
  return useMemo(() => !ready ? [] : !revision.size && !globalHidden.size ? items
    : items.filter(item => !isSuppressed(target(item))), [revision, items, target]);
}
export function animeTarget(item: {
  title: string; animeTitle?: string | null; image?: string | null;
  href?: string | null; animeHref?: string | null; titleEnglish?: string | null;
  anilistId?: number | null; lookupTitles?: string[];
}): ContentTarget {
  return { title: item.animeTitle || item.title, href: item.animeHref || item.href,
    image: item.image, titleEnglish: item.titleEnglish, anilistId: item.anilistId, lookupTitles: item.lookupTitles };
}
export function mangaTarget(item: { title: string; id?: string; cover?: string | null }): ContentTarget {
  return { kind: "manga", id: item.id, title: item.title, image: item.cover };
}
export function newsTarget(item: { title: string; id: number; image?: string | null }): ContentTarget {
  return { kind: "news", title: item.title, id: item.id, image: item.image };
}

/* ── Safe mode ───────────────────────────────── */

export function getSafeMode(): boolean {
  return safeMode;
}
export function setSafeMode(on: boolean): void {
  safeMode = on;
  AsyncStorage.setItem(SAFE_KEY, on ? "1" : "0").catch(() => {});
  emit();
}
export function useSafeMode(): boolean {
  return useSyncExternalStore(subscribe, getSafeMode);
}

/* ── Personal hide ───────────────────────────── */

async function changePersonal(target: ContentTarget | string) {
  const epoch = generation;
  await initContentFilter();
  if (epoch && epoch !== generation) return;
  const key = typeof target === "string" ? target : hiddenKey(target);
  if (typeof target === "string") personal.delete(key);
  else {
    if (!target.title.trim() || personalKey(target)) return;
    personal.set(key, { key, title: target.title, image: target.image ?? null });
  }
  if (owner) pending.add(key);
  publish();
  await savePersonal().catch(() => {});
  void refreshRemote();
}
export function hideContentForMe(t: ContentTarget) { return changePersonal(t); }
export function unhideAnimeForMe(key: string) { return changePersonal(key); }

let personalSnapshot: HiddenAnime[] = [];
let personalSnapshotSrc: Map<string, HiddenAnime> | null = null;
let personalSnapshotSize = -1;
function getPersonalList(): HiddenAnime[] {
  if (personalSnapshotSrc !== personal || personalSnapshotSize !== personal.size) {
    personalSnapshotSrc = personal;
    personalSnapshotSize = personal.size;
    personalSnapshot = [...personal.values()].reverse();
  }
  return personalSnapshot;
}
/** The user's hidden anime, newest first (Settings list). */
export function usePersonalHidden(): HiddenAnime[] {
  return useSyncExternalStore(subscribe, getPersonalList);
}

/* ── Global (admin) hide ─────────────────────── */

/** Admin only — RLS refuses anyone else. Returns false if the server refused. */
export async function hideAnimeForEveryone(title: string, image?: string | null): Promise<boolean> {
  const key = animeTitleKey(title);
  if (!key) return false;
  const { error } = await supabase.from("hidden_anime").insert({ title_key: key, title, image: image ?? null });
  if (error && error.code !== "23505") return false;
  globalHidden.add(key);
  AsyncStorage.setItem(GLOBAL_KEY, JSON.stringify([...globalHidden])).catch(() => {});
  publish();
  return true;
}

export async function unhideAnimeForEveryone(title: string): Promise<boolean> {
  const key = animeTitleKey(title);
  const { error } = await supabase.from("hidden_anime").delete().eq("title_key", key);
  if (error) return false;
  globalHidden.delete(key);
  AsyncStorage.setItem(GLOBAL_KEY, JSON.stringify([...globalHidden])).catch(() => {});
  publish();
  return true;
}

export function isHiddenForEveryone(title: string): boolean {
  return globalHidden.has(animeTitleKey(title));
}

/* ── "Show anyway" (session-only) ─────────────── */

export function revealAnime(title: string): void {
  revealed.add(animeTitleKey(title));
  emit();
}

/* ── State per title ─────────────────────────── */

/** Synchronous state; queues a safe-mode lookup when the verdict is unknown. */
export function contentStateOf(title: string | null | undefined): ContentState {
  if (!title) return "ok";
  const key = animeTitleKey(title);
  if (!key) return "ok";
  if (personalKey({ title }) || globalHidden.has(key)) return "hidden";
  if (revealed.has(key)) return "ok";
  if (!safeMode) return "ok";
  const v = verdicts[key];
  if (v === 1) return "adult";
  if (v === undefined) queueVerdict(title, key);
  return "ok";
}

/** Per-card hook: re-renders only when this title's state changes. */
export function useContentState(title: string | null | undefined): ContentState {
  return useSyncExternalStore(subscribe, () => contentStateOf(title));
}

/* ── AniList verdict lookups (batched) ────────── */

const BATCH = 10;
const queue = new Map<string, string>(); // key → title
const asked = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let cooldownUntil = 0;

/** Romaji/English part of a source title ("X الموسم الثاني" → "X"). */
export function verdictQuery(title: string): string {
  return title
    .replace(/[؀-ۿݐ-ݿ]+/g, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(19|20)\d{2}\b/g, " ")
    .replace(/[_–—]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function queueVerdict(title: string, key: string): void {
  if (asked.has(key) || queue.has(key)) return;
  const q = verdictQuery(title);
  // Arabic-only titles can't be judged on AniList — treat as safe, don't retry.
  if (q.replace(/[^a-z0-9]/gi, "").length < 2) {
    verdicts[key] = 0;
    return;
  }
  queue.set(key, title);
  if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; void drain(); }, 300);
}

async function alBatch(queries: string[]): Promise<AlMedia[][] | null> {
  if (Date.now() < cooldownUntil) return null;
  const vars: Record<string, string> = {};
  const decl: string[] = [];
  const body: string[] = [];
  queries.forEach((q, i) => {
    vars[`q${i}`] = q;
    decl.push(`$q${i}:String`);
    body.push(
      `r${i}:Page(perPage:5){media(search:$q${i},type:ANIME){isAdult genres popularity synonyms title{romaji english native} tags{name rank isAdult}}}`,
    );
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query: `query(${decl.join(",")}){${body.join(" ")}}`, variables: vars }),
      signal: ctrl.signal,
    });
    if (res.status === 429) {
      const ra = Number(res.headers.get("retry-after"));
      cooldownUntil = Date.now() + (Number.isFinite(ra) && ra > 0 ? Math.min(ra, 90) : 30) * 1000;
      return null;
    }
    if (!res.ok) return null;
    const j = await res.json();
    if (!j?.data) return null;
    return queries.map((_, i) => (j.data[`r${i}`]?.media || []) as AlMedia[]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function saveVerdicts(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const keys = Object.keys(verdicts);
    if (keys.length > VERDICT_MAX) {
      verdicts = Object.fromEntries(keys.slice(keys.length - VERDICT_MAX).map((k) => [k, verdicts[k]]));
    }
    AsyncStorage.setItem(VERDICT_KEY, JSON.stringify(verdicts)).catch(() => {});
  }, 1500);
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await initContentFilter();
    while (queue.size && safeMode) {
      const wait = cooldownUntil - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const batch = [...queue].slice(0, BATCH);
      const queries = batch.map(([, title]) => verdictQuery(title));
      const first = await alBatch(queries);
      if (!first) {
        // Rate-limited / offline: back off and retry the same batch.
        if (Date.now() >= cooldownUntil) cooldownUntil = Date.now() + 20_000;
        continue;
      }
      const misses: number[] = [];
      batch.forEach(([key], i) => {
        const m = pickMedia(queries[i], first[i]);
        if (m) verdicts[key] = isUnsafeMedia(m) ? 1 : 0;
        else misses.push(i);
      });
      if (misses.length) {
        const second = await alBatch(misses.map((i) => shortQuery(queries[i]) || queries[i]));
        // Second request failed → leave those unjudged (retried next launch).
        if (second) misses.forEach((i, n) => {
          const m = pickMedia(queries[i], [...first[i], ...second[n]]);
          // Not on AniList at all → nothing to judge with; leave it shown.
          verdicts[batch[i][0]] = m && isUnsafeMedia(m) ? 1 : 0;
        });
      }
      for (const [key] of batch) {
        queue.delete(key);
        asked.add(key);
      }
      saveVerdicts();
      emit();
      // Stay well under AniList's per-minute budget (shared with other features).
      await new Promise((r) => setTimeout(r, 6000));
    }
  } finally {
    running = false;
  }
}
