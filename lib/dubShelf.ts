import { useEffect, useState } from "react";
import { fetchDubPage, rankDubbed, type DubTitle } from "./stardima";

// Share the browse shelf between Home and All. A source outage must never
// prevent the other catalogs from rendering.
let shelf: DubTitle[] = [];
let expires = 0;
let inflight: Promise<DubTitle[]> | undefined;
async function browse() {
  if (Date.now() < expires) return shelf;
  if (!inflight) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const trends = fetch("https://www.stardima.com/", { signal: controller.signal })
      .then(res => res.ok ? res.text() : "").catch(() => "");
    inflight = Promise.all([fetchDubPage("series", 1, "", new AbortController()), trends])
      .then(([page, html]) => {
        shelf = rankDubbed(page.items, html);
        expires = Date.now() + 10 * 60_000;
        return shelf;
      }).finally(() => { clearTimeout(timer); inflight = undefined; });
  }
  return inflight;
}

export function useDubShelf(query: string | null, refreshing: boolean) {
  const [result, setResult] = useState<{ term: string; items: DubTitle[] }>({ term: "", items: shelf });
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (refreshing) { if (query === "") expires = 0; return; }
    if (query === null || query.length === 1) { setPending(false); return; }
    let active = true;
    const controller = new AbortController();
    setPending(true);
    const timer = setTimeout(() => {
      const work = query ? fetchDubPage("search", 1, query, controller).then(p => p.items) : browse();
      work.then(items => {
        if (active) setResult({ term: query, items });
      }).catch(() => {
        if (active && query) setResult({ term: query, items: [] });
      }).finally(() => { if (active) setPending(false); });
    }, query ? 450 : 0);
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [query, refreshing]);
  return { items: result.term === query ? result.items : [], pending };
}
