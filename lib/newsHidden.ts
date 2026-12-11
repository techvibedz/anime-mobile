// Admin-hidden News posts (table public.hidden_news, see supabase/hidden-news.sql).
// The admin can hide any post the automatic filter missed; it disappears from
// the News feed for every user. Everyone reads the list; only the admin email
// can write (enforced by RLS, not just the UI).

import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabase } from "./supabase";

const KEY = "news-hidden-ids-v1";
const REFRESH_MS = 60_000;

let hidden: Set<number> | null = null;
let lastFetch = 0;
let inflight: Promise<void> | null = null;

async function loadLocal(): Promise<Set<number>> {
  if (hidden) return hidden;
  try { hidden = new Set<number>(JSON.parse((await AsyncStorage.getItem(KEY)) || "[]")); }
  catch { hidden = new Set(); }
  return hidden;
}

function saveLocal(): void {
  if (hidden) AsyncStorage.setItem(KEY, JSON.stringify([...hidden])).catch(() => {});
}

/** Pull the shared list (throttled). Never throws; keeps the last known list. */
export async function refreshHiddenNews(force = false): Promise<void> {
  await loadLocal();
  if (!force && Date.now() - lastFetch < REFRESH_MS) return;
  inflight ??= (async () => {
    try {
      const { data, error } = await supabase.from("hidden_news").select("post_id").limit(5000);
      if (!error && Array.isArray(data)) {
        hidden = new Set(data.map((r: { post_id: number }) => Number(r.post_id)));
        lastFetch = Date.now();
        saveLocal();
      }
    } catch { /* offline — keep cached list */ }
  })().finally(() => { inflight = null; });
  return inflight;
}

/** Sync check (after refreshHiddenNews / loadLocal has run once). */
export function isHiddenNews(id: number): boolean {
  return !!hidden?.has(id);
}

/** Admin only: hide a post for everyone. Returns false if the server refused. */
export async function hideNews(id: number, title?: string): Promise<boolean> {
  await loadLocal();
  const { error } = await supabase.from("hidden_news").insert({ post_id: id, title: title ?? null });
  // 23505 = already hidden (e.g. from another device) — that's success too.
  if (error && error.code !== "23505") return false;
  hidden!.add(id);
  saveLocal();
  return true;
}
