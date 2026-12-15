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
// Keys are animeTitleKey(title) so the same show matches across sources.
// PosterCard reads the state through useContentState(), which only re-renders
// a card when ITS state changes (useSyncExternalStore with a per-card snapshot).

import { useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabase, isSupabaseConfigured } from "./supabase";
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

let booted: Promise<void> | null = null;
export function initContentFilter(): Promise<void> {
  booted ??= (async () => {
    try {
      const [s, p, g, v] = await AsyncStorage.multiGet([SAFE_KEY, PERSONAL_KEY, GLOBAL_KEY, VERDICT_KEY]);
      safeMode = s[1] === "1"; // never toggled → off
      const list: HiddenAnime[] = JSON.parse(p[1] || "[]");
      personal = new Map(list.map((h) => [h.key, h]));
      globalHidden = new Set<string>(JSON.parse(g[1] || "[]"));
      verdicts = JSON.parse(v[1] || "{}") || {};
    } catch { /* keep defaults */ }
    emit();
    void refreshRemote();
  })();
  return booted;
}
void initContentFilter();

/* ── Remote sync (personal + global lists) ────── */

let lastRemote = 0;
let remoteInflight: Promise<void> | null = null;

/** Pull the admin list and this user's hidden list (throttled to 60s). */
export function refreshRemote(force = false): Promise<void> {
  if (!isSupabaseConfigured) return Promise.resolve();
  if (!force && Date.now() - lastRemote < 60_000) return remoteInflight ?? Promise.resolve();
  remoteInflight ??= (async () => {
    try {
      const { data: g, error: ge } = await supabase.from("hidden_anime").select("title_key").limit(5000);
      if (!ge && Array.isArray(g)) {
        globalHidden = new Set(g.map((r: { title_key: string }) => r.title_key));
        AsyncStorage.setItem(GLOBAL_KEY, JSON.stringify([...globalHidden])).catch(() => {});
      }
      const { data: u } = await supabase.auth.getUser();
      if (u?.user) {
        const { data: mine, error: me } = await supabase
          .from("user_hidden_anime")
          .select("title_key,title,image")
          .limit(5000);
        if (!me && Array.isArray(mine)) {
          // Union: local hides made offline / before sign-in are pushed up.
          const local = [...personal.values()];
          const remoteKeys = new Set(mine.map((r: any) => r.title_key));
          for (const r of mine as any[]) personal.set(r.title_key, { key: r.title_key, title: r.title || "", image: r.image ?? null });
          const missing = local.filter((h) => !remoteKeys.has(h.key));
          if (missing.length) {
            await supabase.from("user_hidden_anime").upsert(
              missing.map((h) => ({ user_id: u.user!.id, title_key: h.key, title: h.title, image: h.image })),
              { onConflict: "user_id,title_key" },
            );
          }
          savePersonal();
        }
      }
      lastRemote = Date.now();
      emit();
    } catch { /* offline — keep cached lists */ }
  })().finally(() => { remoteInflight = null; });
  return remoteInflight;
}

// Re-sync when the account changes (sign-in pulls that account's hidden list).
supabase.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_IN") void refreshRemote(true);
  if (event === "SIGNED_OUT") {
    personal = new Map();
    savePersonal();
    emit();
  }
});

function savePersonal(): void {
  AsyncStorage.setItem(PERSONAL_KEY, JSON.stringify([...personal.values()])).catch(() => {});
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

export async function hideAnimeForMe(title: string, image?: string | null): Promise<void> {
  const key = animeTitleKey(title);
  if (!key) return;
  personal.set(key, { key, title, image: image ?? null });
  revealed.delete(key);
  savePersonal();
  emit();
  try {
    const { data: u } = await supabase.auth.getUser();
    if (u?.user) {
      await supabase.from("user_hidden_anime").upsert(
        { user_id: u.user.id, title_key: key, title, image: image ?? null },
        { onConflict: "user_id,title_key" },
      );
    }
  } catch { /* stays local; pushed on next sync */ }
}

export async function unhideAnimeForMe(key: string): Promise<void> {
  personal.delete(key);
  savePersonal();
  emit();
  try {
    const { data: u } = await supabase.auth.getUser();
    if (u?.user) await supabase.from("user_hidden_anime").delete().eq("title_key", key);
  } catch {}
}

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
  emit();
  return true;
}

export async function unhideAnimeForEveryone(title: string): Promise<boolean> {
  const key = animeTitleKey(title);
  const { error } = await supabase.from("hidden_anime").delete().eq("title_key", key);
  if (error) return false;
  globalHidden.delete(key);
  AsyncStorage.setItem(GLOBAL_KEY, JSON.stringify([...globalHidden])).catch(() => {});
  emit();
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
  if (revealed.has(key)) return "ok";
  if (personal.has(key) || globalHidden.has(key)) return "hidden";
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
