function engineModule() {
  const { requireOptionalNativeModule } = require("expo") as typeof import("expo");
  return requireOptionalNativeModule<CatalogModule>("PantoufaSearch");
}

export async function computeBatch(kind: "pairs" | "recommendations", data: unknown): Promise<unknown> {
  try {
    const engine = engineModule();
    if (!engine?.available || !engine.extractHtmlV1) return null;
    const input = JSON.stringify(data);
    if (input.length > 1024 * 1024) return null;
    const raw = await engine.extractHtmlV1(kind, input);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

type CatalogModule = {
  available: boolean;
  extractHtmlV1?(kind: string, html: string): Promise<string | null>;
  scoreBatchV1(query: string, titles: string): Promise<number[] | null>;
};

type CardFields = [string, string, string | null, string | null, string | null, string[] | null];
type Extraction = {
  wit: CardFields[];
  up4: CardFields[];
  episodes: [string, string | null][];
  a3rbEpisodes: [string, string][];
  slugs: string[];
  images: string[];
};

const nullableString = (v: unknown) => v === null || typeof v === "string";

export async function nativeExtract<K extends keyof Extraction>(
  kind: K, html: string,
): Promise<Extraction[K] | null> {
  // Bound the temporary UTF-16, JNI and JSON copies on low-memory phones.
  if (!html || html.length > 4 * 1024 * 1024) return null;
  try {
    const engine = engineModule();
    if (!engine?.available || !engine.extractHtmlV1) return null;
    const raw = await engine.extractHtmlV1(kind, html);
    if (!raw) return null;
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows) || !rows.length) return null;
    for (const row of rows) {
      if (kind === "slugs" || kind === "images") {
        if (typeof row !== "string" || !row) return null;
        continue;
      }
      if (!Array.isArray(row) || typeof row[0] !== "string") return null;
      if (kind === "a3rbEpisodes") {
        if (row.length !== 2 || typeof row[1] !== "string" || !/^[0-9]+$/.test(row[1])) return null;
        continue;
      }
      if (kind === "episodes") {
        if (row.length !== 2 || !nullableString(row[1])) return null;
        continue;
      }
      if (row.length !== 6 || typeof row[1] !== "string" ||
          !nullableString(row[2]) || !nullableString(row[3]) || !nullableString(row[4])) return null;
      if (row[5] !== null && (kind !== "wit" || !row[2] || !Array.isArray(row[5]) ||
          row[5].some((badge: unknown) => typeof badge !== "string"))) return null;
    }
    return rows as Extraction[K];
  } catch {
    return null;
  }
}

// Old APKs, iOS and web still use the time-sliced TypeScript scorer.
export async function nativeCatalogScores(
  query: string,
  slugs: string[],
  normalizedTitle: (slug: string) => string,
): Promise<number[] | null> {
  try {
    const engine = engineModule();
    if (!engine?.available) return null;
    // normFuzzy strips newlines, so empty titles retain their original positions.
    const scores = await engine.scoreBatchV1(query, slugs.map(normalizedTitle).join("\n"));
    if (!Array.isArray(scores) || scores.length !== slugs.length) return null;
    for (const value of scores) {
      if (!Number.isFinite(value) || value < 0 || value > 1) return null;
    }
    return scores;
  } catch {
    return null;
  }
}
