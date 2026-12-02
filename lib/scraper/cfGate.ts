// Cloudflare gate memory (Phase 2 of the speed pass).
//
// When a plain fetch to a source host comes back as a Cloudflare challenge, the
// host is marked BLOCKED for a few minutes. While blocked, the direct path skips
// that host entirely and the caller falls straight through to the hidden
// WebView. Without this, every request in a burst paid a doomed direct GET
// first (and on anime3rb burned the shared ~48 req/min rate budget doing it).
//
// The WebView and RN fetch share Android's cookie jar, and the scraper sends
// the same User-Agent on both, so once a WebView job on that host finishes
// (markCfCleared), the cf_clearance cookie is usable by the direct path again:
// the block is lifted and the next request tries the fast path once more. If
// Cloudflare still rejects it, the host is simply re-blocked.
//
// Hosts that were challenged recently are remembered across launches
// ("CF-prone") so cfWarm.ts can solve the challenge in the background right
// after startup, before the user asks for anything from that host.
//
// Pure apart from a lazily-required AsyncStorage, so node tests can load it.

const BLOCK_MS = 4 * 60_000;
/** A host challenged within this window counts as CF-prone for launch warm-up. */
const PRONE_MS = 3 * 24 * 60 * 60_000;
const STORAGE_KEY = "@cf_gate_prone_v1";

type HostState = { blockedUntil: number; lastBlockedAt: number; lastClearedAt: number; persistedAt: number };

const hosts = new Map<string, HostState>();
let loaded = false;
let loadPromise: Promise<void> | null = null;

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function state(host: string): HostState {
  let s = hosts.get(host);
  if (!s) {
    s = { blockedUntil: 0, lastBlockedAt: 0, lastClearedAt: 0, persistedAt: 0 };
    hosts.set(host, s);
  }
  return s;
}

function storage(): { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void> } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("@react-native-async-storage/async-storage");
    return mod?.default ?? mod ?? null;
  } catch {
    return null;
  }
}

/** Load the persisted CF-prone hosts. Safe to call repeatedly. */
export function loadCfGate(): Promise<void> {
  loadHardBlocks();
  if (loaded) return Promise.resolve();
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const raw = await storage()?.getItem(STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as Record<string, number>) : {};
      const now = Date.now();
      for (const [host, at] of Object.entries(parsed)) {
        if (typeof at === "number" && now - at < PRONE_MS) {
          const s = state(host);
          s.lastBlockedAt = Math.max(s.lastBlockedAt, at);
        }
      }
    } catch { /* corrupt/missing: start empty */ }
    loaded = true;
  })();
  return loadPromise;
}

function persist(): void {
  const now = Date.now();
  const out: Record<string, number> = {};
  for (const [host, s] of hosts) if (s.lastBlockedAt && now - s.lastBlockedAt < PRONE_MS) out[host] = s.lastBlockedAt;
  void storage()?.setItem(STORAGE_KEY, JSON.stringify(out)).catch(() => {});
}

/** A direct fetch to this URL's host just received a Cloudflare challenge. */
export function markCfBlocked(url: string, now = Date.now()): void {
  const host = hostnameOf(url);
  if (!host) return;
  const s = state(host);
  s.blockedUntil = now + BLOCK_MS;
  s.lastBlockedAt = now;
  // Persist on the first block of a host, then at most every 10 minutes.
  if (now - s.persistedAt > 10 * 60_000) {
    s.persistedAt = now;
    persist();
  }
}

/** A real browser just finished a page on this host: its cookies are fresh. */
export function markCfCleared(url: string, now = Date.now()): void {
  const host = hostnameOf(url);
  if (!host) return;
  const s = hosts.get(host);
  // Only hosts that were challenged at some point are tracked.
  if (!s) return;
  s.blockedUntil = 0;
  s.lastClearedAt = now;
}

/** True while direct fetches to this host should be skipped. */
export function isCfBlocked(url: string, now = Date.now()): boolean {
  const host = hostnameOf(url);
  if (!host) return false;
  const s = hosts.get(host);
  return !!s && s.blockedUntil > now;
}

/**
 * Hosts worth warming in the background: challenged within the last few days
 * and not cleared by a browser within `freshMs` (Cloudflare clearance cookies
 * typically last ~30 minutes, so 25 minutes refreshes them just before expiry).
 */
export function hostsNeedingWarm(freshMs = 25 * 60_000, now = Date.now()): string[] {
  const out: string[] = [];
  for (const [host, s] of hosts) {
    if (!s.lastBlockedAt || now - s.lastBlockedAt >= PRONE_MS) continue;
    if (s.lastClearedAt && now - s.lastClearedAt < freshMs) continue;
    // A firewall block can't be warmed away — loading it only burns a slot.
    if ((hardUntil.get(host) ?? 0) > now) continue;
    out.push(host);
  }
  return out;
}

/** Snapshot for the debug screen. */
export function cfGateSnapshot(now = Date.now()): { host: string; blocked: boolean; blockedForS: number; lastBlockedMinAgo: number | null; lastClearedMinAgo: number | null }[] {
  return [...hosts].map(([host, s]) => ({
    host,
    blocked: s.blockedUntil > now,
    blockedForS: Math.max(0, Math.round((s.blockedUntil - now) / 1000)),
    lastBlockedMinAgo: s.lastBlockedAt ? Math.round((now - s.lastBlockedAt) / 60_000) : null,
    lastClearedMinAgo: s.lastClearedAt ? Math.round((now - s.lastClearedAt) / 60_000) : null,
  }));
}

/* ── Hard (firewall) blocks ──
 * A Cloudflare "you have been blocked" page can't be solved by the WebView, so
 * the host is skipped ENTIRELY (direct + WebView) for HARD_BLOCK_MS, persisted
 * across launches so a cold start doesn't pay the stall again. When it expires
 * the next request is a single cheap probe: still blocked → re-marked; site
 * back → normal behaviour resumes on its own.
 *
 * The window used to be 30 min, chosen for the old "the whole site is dead"
 * scenario. In practice Cloudflare's per-IP firewall rulings cycle in minutes
 * (ASN-level mobile IPs are especially bursty), so a 10 min window is a better
 * trade: a transient flag clears within one normal browsing session instead of
 * stranding the user for half an hour. The probe on expiry is a single raw
 * GET, so a persistent block just re-marks without burning a WebView slot. */
const HARD_BLOCK_MS = 10 * 60_000;
const HARD_STORAGE_KEY = "@cf_gate_hard_v1";
const hardUntil = new Map<string, number>();
let hardLoaded = false;

function loadHardBlocks(): void {
  if (hardLoaded) return;
  hardLoaded = true;
  void (async () => {
    try {
      const raw = await storage()?.getItem(HARD_STORAGE_KEY);
      const parsed = raw ? (JSON.parse(raw) as Record<string, number>) : {};
      const now = Date.now();
      for (const [host, until] of Object.entries(parsed)) {
        if (typeof until === "number" && until > now && !(hardUntil.get(host)! > until)) hardUntil.set(host, until);
      }
    } catch { /* ignore */ }
  })();
}

function persistHard(): void {
  const now = Date.now();
  const out: Record<string, number> = {};
  for (const [host, until] of hardUntil) if (until > now) out[host] = until;
  void storage()?.setItem(HARD_STORAGE_KEY, JSON.stringify(out)).catch(() => {});
}

// Only the WebView paths mark hard blocks (a raw-GET block isn't conclusive —
// the WebView's browser fingerprint may still pass), so every call here is a
// confirmed firewall ban. The WARP bypass listens for exactly that signal.
type HardBlockListener = (host: string) => void;
const hardBlockListeners = new Set<HardBlockListener>();
export function onCfHardBlock(listener: HardBlockListener): () => void {
  hardBlockListeners.add(listener);
  return () => { hardBlockListeners.delete(listener); };
}

/** The host answered with a Cloudflare firewall block page. */
export function markCfHardBlocked(url: string, now = Date.now(), ms = HARD_BLOCK_MS): void {
  const host = hostnameOf(url);
  if (!host) return;
  hardUntil.set(host, now + ms);
  persistHard();
  for (const listener of hardBlockListeners) {
    try { listener(host); } catch { /* a listener must never break the gate */ }
  }
}

/** The host served real content again. */
export function clearCfHardBlock(url: string): void {
  const host = hostnameOf(url);
  if (!host || !hardUntil.has(host)) return;
  hardUntil.delete(host);
  persistHard();
}

/** True while every request to this host should fail fast. */
export function isCfHardBlocked(url: string, now = Date.now()): boolean {
  loadHardBlocks();
  const host = hostnameOf(url);
  if (!host) return false;
  return (hardUntil.get(host) ?? 0) > now;
}

/** Debug-screen view of the hard-blocked hosts (seconds left). */
export function cfHardBlockSnapshot(now = Date.now()): { host: string; blockedForS: number }[] {
  return [...hardUntil].filter(([, u]) => u > now).map(([host, u]) => ({ host, blockedForS: Math.round((u - now) / 1000) }));
}

/** Test hook. */
export function _resetCfGate(): void {
  hardBlockListeners.clear();
  hardUntil.clear();
  hardLoaded = false;
  hosts.clear();
  loaded = false;
  loadPromise = null;
}
