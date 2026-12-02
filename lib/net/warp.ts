// Cloudflare WARP account registration (pure TS, no native deps).
//
// WARP is Cloudflare's free consumer VPN. Its Android client registers a device
// by POSTing a fresh WireGuard public key to api.cloudflareclient.com; the reply
// carries everything a WireGuard tunnel needs: the peer public key, endpoint,
// and the interface addresses Cloudflare assigned. This is the same flow the
// open-source `wgcf` tool uses. The API is unofficial / undocumented, so every
// version-specific value lives in WARP_API_VERSIONS and is tried in order.
//
// The private key never leaves the device: the native module generates the
// keypair and only the public half is sent here.

export type WarpKeyPair = { publicKey: string; privateKey: string };

export type WarpConfig = {
  /** Device id issued by Cloudflare. */
  id: string;
  /** Bearer token for later account calls (unused today, kept for re-reg). */
  token: string;
  privateKey: string;
  peerPublicKey: string;
  /** host:port the tunnel dials. Prefers a raw IP so DNS blocks can't stop it. */
  endpoint: string;
  addressV4: string;
  addressV6: string | null;
  registeredAt: number;
};

// Known-good wgcf values, newest first. If Cloudflare retires one, the next is
// tried; adding a new pair here is the whole fix.
export const WARP_API_VERSIONS: readonly { path: string; clientVersion: string }[] = [
  { path: "v0a2158", clientVersion: "a-6.11-2158" },
  { path: "v0a1922", clientVersion: "a-6.3-1922" },
];

const API_BASE = "https://api.cloudflareclient.com";
// Cloudflare's published WARP peer key + anycast endpoint, used when a reply
// omits them. Port 2408 is the documented WARP WireGuard port.
export const WARP_DEFAULT_PEER_KEY = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=";
export const WARP_DEFAULT_ENDPOINT = "162.159.192.1:2408";
const WARP_PORT = 2408;

type RegResponse = {
  id?: string;
  token?: string;
  config?: {
    peers?: { public_key?: string; endpoint?: { v4?: string; v6?: string; host?: string } }[];
    interface?: { addresses?: { v4?: string; v6?: string } };
  };
};

/** The reply's v4 endpoint is "ip:0"; WARP actually listens on 2408. */
export function normalizeWarpEndpoint(v4: string | undefined): string {
  const host = (v4 || "").replace(/:\d+$/, "").trim();
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ? `${host}:${WARP_PORT}` : WARP_DEFAULT_ENDPOINT;
}

export function parseWarpRegistration(body: unknown, keys: WarpKeyPair, now = Date.now()): WarpConfig | null {
  const r = body as RegResponse | null;
  const iface = r?.config?.interface?.addresses;
  const peer = r?.config?.peers?.[0];
  if (!r?.id || !r?.token || !iface?.v4) return null;
  return {
    id: r.id,
    token: r.token,
    privateKey: keys.privateKey,
    peerPublicKey: peer?.public_key || WARP_DEFAULT_PEER_KEY,
    endpoint: normalizeWarpEndpoint(peer?.endpoint?.v4),
    addressV4: iface.v4,
    addressV6: iface.v6 || null,
    registeredAt: now,
  };
}

/** Register a new WARP device for `keys`. Returns null when every API version fails. */
export async function registerWarp(keys: WarpKeyPair, fetcher: typeof fetch = fetch): Promise<WarpConfig | null> {
  for (const version of WARP_API_VERSIONS) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 12_000);
    try {
      const res = await fetcher(`${API_BASE}/${version.path}/reg`, {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "User-Agent": "okhttp/3.12.1",
          "CF-Client-Version": version.clientVersion,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({
          key: keys.publicKey,
          install_id: "",
          fcm_token: "",
          tos: new Date().toISOString(),
          model: "Android",
          serial_number: "",
          locale: "en_US",
          type: "Android",
        }),
      });
      if (!res.ok) continue;
      const parsed = parseWarpRegistration(await res.json(), keys);
      if (parsed) return parsed;
    } catch {
      // Network error / timeout / bad JSON: try the next API version.
    } finally {
      clearTimeout(t);
    }
  }
  return null;
}

/** A stored config is reusable as long as it has every field the tunnel needs. */
export function isUsableWarpConfig(value: unknown): value is WarpConfig {
  const c = value as WarpConfig | null;
  return !!c && typeof c.privateKey === "string" && !!c.privateKey &&
    typeof c.peerPublicKey === "string" && !!c.peerPublicKey &&
    typeof c.endpoint === "string" && /:\d+$/.test(c.endpoint) &&
    typeof c.addressV4 === "string" && !!c.addressV4;
}
