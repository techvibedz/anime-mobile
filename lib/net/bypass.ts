// Built-in network bypass for users whose IP Cloudflare firewall-bans on anime3rb.
//
// Engaged ONLY after a confirmed ban: cfGate.markCfHardBlocked fires solely
// from the WebView path, i.e. a real browser was refused (a raw-GET block alone
// never counts — the WebView often still passes). Users who can reach the site
// never see a prompt, a VPN icon, or any added latency.
//
// When engaged it brings up a Cloudflare WARP WireGuard tunnel that is split on
// two axes: only this app's traffic enters it, and of that only the anime3rb /
// vid3rb IPs are routed. Everything else (witanime, anime4up, video CDNs,
// Supabase…) keeps the normal network.
//
// Modes (persisted): "ask" (default — prompt on the first confirmed ban),
// "on" (user allowed — start silently whenever banned), "off" (never).

import { clearCfHardBlock, markCfCleared, onCfHardBlock } from "../scraper/cfGate";
import { isUsableWarpConfig, registerWarp, type WarpConfig, type WarpKeyPair } from "./warp";

export const BYPASS_HOSTS = ["anime3rb.com", "video.vid3rb.com", "images.anime3rb.com"] as const;

export type BypassMode = "ask" | "on" | "off";
export type BypassState = "unsupported" | "idle" | "starting" | "on" | "failed";
export type BypassFailure = "register" | "dns" | "consent-denied" | "no-handshake" | "warp-blocked" | "error";
export type BypassEvent = { type: "prompt" } | { type: "state"; state: BypassState; reason?: BypassFailure };
export type PromptChoice = "allow" | "later" | "never";

type TunnelStats = { rxBytes: number; txBytes: number; lastHandshakeMs: number };
export type BypassNative = {
  generateKeyPair(): WarpKeyPair;
  prepare(): Promise<boolean>;
  up(config: {
    privateKey: string; addressV4: string; addressV6: string | null;
    peerPublicKey: string; endpoint: string; allowedIps: string[];
  }): Promise<boolean>;
  down(): Promise<boolean>;
  stats(): Promise<TunnelStats | null>;
};
type KV = { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void> };

export type BypassDeps = {
  native: BypassNative | null;
  storage: KV;
  secure: KV;
  fetcher: typeof fetch;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  clearBlocks: (host: string) => void;
};

// A ban this recent re-arms the tunnel at the next anime3rb request, so a
// banned user doesn't pay a failed live attempt on every launch. Once it ages
// out the app tries without the tunnel again — "only when blocked".
const RECENT_BLOCK_MS = 24 * 60 * 60 * 1000;
const HANDSHAKE_TIMEOUT_MS = 8000;
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;
const PROMPT_TIMEOUT_MS = 60_000;
// A ban confirmed this soon after the tunnel came up means traffic didn't go
// through it (IPs moved) or WARP is banned too.
const REBLOCK_WINDOW_MS = 2 * 60 * 1000;
const ENSURE_TIMEOUT_MS = 15_000;
export const BACKGROUND_STOP_MS = 5 * 60 * 1000;

const MODE_KEY = "@bypass_mode_v1";
const LAST_BLOCK_KEY = "@bypass_last_block_v1";
const WARP_KEY = "bypass_warp_v1";

const DOH_RESOLVERS = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];

export function isBypassHost(host: string): boolean {
  const h = host.toLowerCase();
  return BYPASS_HOSTS.some((b) => h === b || h.endsWith("." + b));
}

/** Parse a DoH JSON answer into CIDRs: A → /32, AAAA → /128. */
export function parseDohAnswer(body: unknown): string[] {
  const answers = (body as { Answer?: { type?: number; data?: string }[] } | null)?.Answer ?? [];
  const out: string[] = [];
  for (const a of answers) {
    const data = String(a?.data ?? "").trim();
    if (a?.type === 1 && /^\d{1,3}(\.\d{1,3}){3}$/.test(data)) out.push(`${data}/32`);
    else if (a?.type === 28 && /^[0-9a-f:]+$/i.test(data) && data.includes(":")) out.push(`${data}/128`);
  }
  return out;
}

export function createBypass(deps: BypassDeps) {
  let loaded: Promise<void> | null = null;
  let mode: BypassMode = "ask";
  let lastBlockAt = 0;
  let state: BypassState = deps.native ? "idle" : "unsupported";
  let reason: BypassFailure | undefined;
  let failedUntil = 0;
  let upAt = 0;
  let reconfigured = false;
  let routes: string[] = [];
  let starting: Promise<boolean> | null = null;
  let prompt: Promise<PromptChoice> | null = null;
  let resolvePrompt: ((c: PromptChoice) => void) | null = null;
  let laterThisSession = false;
  const listeners = new Set<(e: BypassEvent) => void>();

  const emit = (e: BypassEvent) => { for (const l of listeners) { try { l(e); } catch {} } };
  const setState = (next: BypassState, why?: BypassFailure) => {
    state = next;
    reason = why;
    emit({ type: "state", state: next, reason: why });
  };

  function load(): Promise<void> {
    return (loaded ??= (async () => {
      try {
        const m = await deps.storage.get(MODE_KEY);
        if (m === "on" || m === "off" || m === "ask") mode = m;
        const lb = Number(await deps.storage.get(LAST_BLOCK_KEY));
        if (Number.isFinite(lb) && lb > 0) lastBlockAt = lb;
      } catch { /* defaults */ }
    })());
  }

  const recentlyBlocked = () => lastBlockAt > 0 && deps.now() - lastBlockAt < RECENT_BLOCK_MS;
  const coolingDown = () => deps.now() < failedUntil;

  async function fail(why: BypassFailure): Promise<false> {
    failedUntil = deps.now() + FAIL_COOLDOWN_MS;
    try { await deps.native?.down(); } catch {}
    setState("failed", why);
    return false;
  }

  async function loadOrRegister(): Promise<WarpConfig | null> {
    try {
      const raw = await deps.secure.get(WARP_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (isUsableWarpConfig(parsed)) return parsed;
    } catch { /* re-register */ }
    const cfg = await registerWarp(deps.native!.generateKeyPair(), deps.fetcher);
    if (cfg) await deps.secure.set(WARP_KEY, JSON.stringify(cfg)).catch(() => {});
    return cfg;
  }

  async function resolveRoutes(): Promise<string[]> {
    const out = new Set<string>();
    await Promise.all(BYPASS_HOSTS.flatMap((host) => ["A", "AAAA"].map(async (type) => {
      for (const resolver of DOH_RESOLVERS) {
        try {
          const res = await deps.fetcher(`${resolver}?name=${host}&type=${type}`, {
            headers: { Accept: "application/dns-json" },
          });
          if (!res.ok) continue;
          for (const cidr of parseDohAnswer(await res.json())) out.add(cidr);
          return;
        } catch { /* next resolver */ }
      }
    })));
    return [...out];
  }

  async function bringUp(cfg: WarpConfig): Promise<boolean> {
    routes = await resolveRoutes();
    if (!routes.length) return fail("dns");
    const ok = await deps.native!.up({
      privateKey: cfg.privateKey, addressV4: cfg.addressV4, addressV6: cfg.addressV6,
      peerPublicKey: cfg.peerPublicKey, endpoint: cfg.endpoint, allowedIps: routes,
    });
    if (!ok) return fail("error");
    // UP only means the interface exists; a handshake proves WARP answers.
    const deadline = deps.now() + HANDSHAKE_TIMEOUT_MS;
    while (deps.now() < deadline) {
      const s = await deps.native!.stats().catch(() => null);
      if (s && s.lastHandshakeMs > 0) return true;
      await deps.sleep(400);
    }
    return fail("no-handshake");
  }

  function start(): Promise<boolean> {
    if (!deps.native) return Promise.resolve(false);
    if (state === "on") return Promise.resolve(true);
    return (starting ??= (async () => {
      setState("starting");
      try {
        const cfg = await loadOrRegister();
        if (!cfg) return fail("register");
        if (!(await deps.native!.prepare())) return fail("consent-denied");
        if (!(await bringUp(cfg))) return false;
        upAt = deps.now();
        reconfigured = false;
        // Hosts the live paths gave up on are worth retrying right away.
        for (const host of BYPASS_HOSTS) deps.clearBlocks(host);
        setState("on");
        return true;
      } catch {
        return fail("error");
      }
    })().finally(() => { starting = null; }));
  }

  async function stop(): Promise<void> {
    if (!deps.native || state === "unsupported") return;
    try { await deps.native.down(); } catch {}
    if (state !== "failed") setState("idle");
  }

  async function setMode(next: BypassMode): Promise<void> {
    await load();
    mode = next;
    await deps.storage.set(MODE_KEY, next).catch(() => {});
    if (next === "off") await stop();
    else if (next === "on") failedUntil = 0;
  }

  function requestPrompt(): Promise<PromptChoice> {
    if (prompt) return prompt;
    // No UI mounted to ask (e.g. tests, early startup): treat as "later".
    if (!listeners.size) return Promise.resolve("later");
    prompt = new Promise<PromptChoice>((resolve) => { resolvePrompt = resolve; });
    emit({ type: "prompt" });
    return prompt;
  }

  async function respondToPrompt(choice: PromptChoice): Promise<void> {
    const r = resolvePrompt;
    // Stray second callback from the dialog (e.g. a dismiss after a button).
    if (!r) return;
    prompt = null;
    resolvePrompt = null;
    if (choice === "allow") await setMode("on");
    else if (choice === "never") await setMode("off");
    else laterThisSession = true;
    r?.(choice);
  }

  async function noteConfirmedBlock(host: string): Promise<void> {
    if (!isBypassHost(host)) return;
    await load();
    lastBlockAt = deps.now();
    await deps.storage.set(LAST_BLOCK_KEY, String(lastBlockAt)).catch(() => {});
    if (state === "on") {
      if (deps.now() - upAt > REBLOCK_WINDOW_MS) return;
      if (!reconfigured) {
        // First re-ban: the site's IPs may have moved off our routes.
        reconfigured = true;
        try {
          const raw = await deps.secure.get(WARP_KEY);
          const cfg = raw ? JSON.parse(raw) : null;
          if (isUsableWarpConfig(cfg) && (await bringUp(cfg))) {
            upAt = deps.now();
            for (const h of BYPASS_HOSTS) deps.clearBlocks(h);
          }
        } catch { await fail("error"); }
        return;
      }
      // Banned again through WARP: give up for this session, don't loop.
      await fail("warp-blocked");
      return;
    }
    if (mode === "on" && state !== "starting" && !coolingDown()) void start();
  }

  /** Before an anime3rb request: re-arm the tunnel for a recently banned, consenting user. */
  async function ensureIfRecentlyBlocked(): Promise<void> {
    if (!deps.native) return;
    await load();
    if (mode !== "on" || state === "on" || coolingDown() || !recentlyBlocked()) return;
    await Promise.race([start(), deps.sleep(ENSURE_TIMEOUT_MS)]);
  }

  /**
   * After a fetch hit a confirmed ban. Interactive (user-facing) fetches may
   * wait on the prompt; background ones only trigger it. Resolves true when
   * the tunnel is up and the fetch is worth retrying.
   */
  async function awaitForBlockedFetch(interactive: boolean): Promise<boolean> {
    if (!deps.native) return false;
    await load();
    if (mode === "off" || state === "on" || coolingDown()) return false;
    if (mode === "on") return start();
    if (laterThisSession) return false;
    const decision = requestPrompt();
    if (!interactive) return false;
    const choice = await Promise.race([decision, deps.sleep(PROMPT_TIMEOUT_MS).then(() => "later" as const)]);
    return choice === "allow" ? start() : false;
  }

  return {
    load,
    start,
    stop,
    setMode,
    getMode: async () => { await load(); return mode; },
    respondToPrompt,
    noteConfirmedBlock,
    ensureIfRecentlyBlocked,
    awaitForBlockedFetch,
    subscribe(listener: (e: BypassEvent) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => ({
      supported: !!deps.native,
      mode,
      state,
      reason,
      routes: [...routes],
      lastBlockMinAgo: lastBlockAt ? Math.round((deps.now() - lastBlockAt) / 60_000) : null,
    }),
  };
}

export type Bypass = ReturnType<typeof createBypass>;

/* ── App singleton (real native module, storage, cfGate) ── */

// Literal require() calls only: Metro bundles a require solely when its
// argument is a string literal. Each is guarded so the module still loads in
// the Node test harness.
/* eslint-disable @typescript-eslint/no-require-imports */
type RN = {
  Platform: { OS: string };
  AppState: { addEventListener(e: string, fn: (s: string) => void): { remove(): void } };
};
function reactNative(): RN | null {
  try { return require("react-native") as RN; } catch { return null; }
}
function tunnelModule(): BypassNative | null {
  try { return (require("../../modules/pantoufa-tunnel").default ?? null) as BypassNative | null; } catch { return null; }
}
function asyncStorageModule(): { getItem(k: string): Promise<string | null>; setItem(k: string, v: string): Promise<void> } | null {
  try { const m = require("@react-native-async-storage/async-storage"); return m?.default ?? m; } catch { return null; }
}
function secureStoreModule(): { getItemAsync(k: string): Promise<string | null>; setItemAsync(k: string, v: string): Promise<void> } | null {
  try { return require("expo-secure-store"); } catch { return null; }
}
/* eslint-enable @typescript-eslint/no-require-imports */

function realDeps(): BypassDeps {
  const native = reactNative()?.Platform?.OS === "android" ? tunnelModule() : null;
  const async = asyncStorageModule();
  const secureStore = secureStoreModule();
  const storage: KV = {
    get: async (k) => (async ? async.getItem(k) : null),
    set: async (k, v) => { await async?.setItem(k, v); },
  };
  return {
    native,
    storage,
    secure: secureStore
      ? { get: (k) => secureStore.getItemAsync(k), set: (k, v) => secureStore.setItemAsync(k, v) }
      : storage,
    fetcher: (...args) => fetch(...args),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    clearBlocks: (host) => {
      clearCfHardBlock(`https://${host}/`);
      markCfCleared(`https://${host}/`);
    },
  };
}

let singleton: Bypass | null = null;
export function getBypass(): Bypass {
  return (singleton ??= createBypass(realDeps()));
}

export const bypassEnsureIfRecentlyBlocked = () => getBypass().ensureIfRecentlyBlocked();
export const bypassAwaitForBlockedFetch = (interactive: boolean) => getBypass().awaitForBlockedFetch(interactive);

/** Call once from the root layout. Returns a cleanup. */
export function initBypass(): () => void {
  const b = getBypass();
  void b.load();
  const offBlock = onCfHardBlock((host) => { void b.noteConfirmedBlock(host); });
  // Drop the tunnel (and its VPN notification) once the app sits in the
  // background; a consenting, recently banned user gets it back silently at
  // the next anime3rb request.
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  const sub = reactNative()?.AppState?.addEventListener("change", (s) => {
    if (s === "background") {
      if (stopTimer) clearTimeout(stopTimer);
      stopTimer = setTimeout(() => { void b.stop(); }, BACKGROUND_STOP_MS);
    } else if (s === "active" && stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  });
  return () => {
    offBlock();
    sub?.remove();
    if (stopTimer) clearTimeout(stopTimer);
  };
}
