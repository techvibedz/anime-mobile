import assert from "node:assert/strict";
import {
  _resetArchive,
  archiveSnapshot,
  fetchArchiveHtml,
  isVid3rbPlayerUrlExpired,
  resolveArchiveSnapshot,
} from "./a3rbArchive";

async function main() {
  // ── isVid3rbPlayerUrlExpired ──────────────────────────────────────────────
  const future = Math.floor(Date.now() / 1000) + 600;
  assert.equal(
    isVid3rbPlayerUrlExpired(`https://video.vid3rb.com/player/abc?token=x&expires=${future}`),
    false,
    "future expiry must be considered live",
  );
  const past = Math.floor(Date.now() / 1000) - 100;
  assert.equal(
    isVid3rbPlayerUrlExpired(`https://video.vid3rb.com/player/abc?token=x&expires=${past}`),
    true,
    "past expiry must be flagged as stale",
  );
  // Missing expires param: unknown — treat as live. (Callers only use this to
  // DROP dead servers; don't drop an unparseable URL that may still play.)
  assert.equal(
    isVid3rbPlayerUrlExpired("https://video.vid3rb.com/player/abc?token=x"),
    false,
  );
  // Non-numeric expires: ignore.
  assert.equal(
    isVid3rbPlayerUrlExpired("https://video.vid3rb.com/player/abc?token=x&expires=soon"),
    false,
  );
  // Malformed URL: safe default (false).
  assert.equal(isVid3rbPlayerUrlExpired("not a url"), false);

  // ── resolveArchiveSnapshot: rewrites /web/<ts>/ to /web/<ts>id_/ ──────────
  _resetArchive();
  const origFetch = globalThis.fetch;
  let availCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    availCalls++;
    const url = String(input);
    assert.ok(url.startsWith("https://archive.org/wayback/available?"), "availability endpoint must be hit");
    return new Response(
      JSON.stringify({
        archived_snapshots: {
          closest: {
            available: true,
            url: "https://web.archive.org/web/20250101120000/https://anime3rb.com/titles/one-piece",
            timestamp: "20250101120000",
            status: "200",
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const snap = await resolveArchiveSnapshot("https://anime3rb.com/titles/one-piece");
  assert.equal(
    snap,
    "https://web.archive.org/web/20250101120000id_/https://anime3rb.com/titles/one-piece",
    "snapshot URL must carry the id_ raw modifier",
  );
  const snap2 = await resolveArchiveSnapshot("https://anime3rb.com/titles/one-piece");
  assert.equal(snap2, snap, "availability cache must serve the second lookup");
  assert.equal(availCalls, 1, "availability must be fetched only once within TTL");

  // ── resolveArchiveSnapshot: rejects a capture whose origin was not 200 ────
  _resetArchive();
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        archived_snapshots: {
          closest: {
            available: true,
            url: "https://web.archive.org/web/20250101120000/https://anime3rb.com/titles/foo",
            status: "403",
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;
  assert.equal(
    await resolveArchiveSnapshot("https://anime3rb.com/titles/foo"),
    null,
    "non-200 captures must be rejected (snapshot would be of a CF block page)",
  );

  // ── resolveArchiveSnapshot: no snapshot available ────────────────────────
  _resetArchive();
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ archived_snapshots: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  assert.equal(await resolveArchiveSnapshot("https://anime3rb.com/titles/absent"), null);

  // ── fetchArchiveHtml: happy path validates with `looksValid` ──────────────
  _resetArchive();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://archive.org/wayback/available?")) {
      return new Response(
        JSON.stringify({
          archived_snapshots: {
            closest: {
              available: true,
              url: "https://web.archive.org/web/20250101120000/https://anime3rb.com/titles/one-piece",
              status: "200",
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    assert.ok(
      url === "https://web.archive.org/web/20250101120000id_/https://anime3rb.com/titles/one-piece",
      "html fetch must hit the id_-rewritten URL",
    );
    return new Response("<html>ok anime3rb /titles/ marker</html>", { status: 200 });
  }) as typeof fetch;

  const html = await fetchArchiveHtml("https://anime3rb.com/titles/one-piece", (h) => h.includes("anime3rb"));
  assert.ok(html && html.includes("anime3rb"), "valid archive HTML must be returned");

  // Memoized: a second call within TTL must not hit the network.
  let fetched = 0;
  globalThis.fetch = (async () => { fetched++; return new Response(""); }) as typeof fetch;
  const html2 = await fetchArchiveHtml("https://anime3rb.com/titles/one-piece", (h) => h.includes("anime3rb"));
  assert.equal(html2, html);
  assert.equal(fetched, 0, "memoized html must not refetch");

  // ── fetchArchiveHtml: invalid body (snapshot captured a CF challenge) ────
  _resetArchive();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://archive.org/wayback/available?")) {
      return new Response(
        JSON.stringify({
          archived_snapshots: {
            closest: {
              available: true,
              url: "https://web.archive.org/web/20250101120000/https://anime3rb.com/titles/x",
              status: "200",
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("<html>just a moment… cloudflare</html>", { status: 200 });
  }) as typeof fetch;
  assert.equal(
    await fetchArchiveHtml("https://anime3rb.com/titles/x", (h) => !/just a moment/i.test(h)),
    null,
    "archived CF page must be rejected by the looksValid guard",
  );

  // ── archiveSnapshot debug surface ────────────────────────────────────────
  const snapshot = archiveSnapshot();
  assert.equal(typeof snapshot.availabilityEntries, "number");
  assert.equal(typeof snapshot.htmlEntries, "number");

  globalThis.fetch = origFetch;
  console.log("a3rbArchive.test.ts: ok");
}

void main().catch((e) => { console.error(e); process.exit(1); });
