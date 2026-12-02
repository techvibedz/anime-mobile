import assert from "node:assert/strict";
import {
  isUsableWarpConfig,
  normalizeWarpEndpoint,
  parseWarpRegistration,
  registerWarp,
  WARP_API_VERSIONS,
  WARP_DEFAULT_ENDPOINT,
  WARP_DEFAULT_PEER_KEY,
} from "./warp";

const keys = { publicKey: "PUB=", privateKey: "PRIV=" };

const goodReply = {
  id: "dev-1",
  token: "tok",
  config: {
    peers: [{ public_key: "PEER=", endpoint: { v4: "162.159.192.7:0", host: "engage.cloudflareclient.com:2408" } }],
    interface: { addresses: { v4: "172.16.0.2", v6: "2606:4700:110::2" } },
  },
};

async function main() {
  // Endpoint: reply carries "ip:0"; the tunnel must dial 2408. Junk → default.
  assert.equal(normalizeWarpEndpoint("162.159.192.7:0"), "162.159.192.7:2408");
  assert.equal(normalizeWarpEndpoint("engage.cloudflareclient.com:2408"), WARP_DEFAULT_ENDPOINT);
  assert.equal(normalizeWarpEndpoint(undefined), WARP_DEFAULT_ENDPOINT);

  const cfg = parseWarpRegistration(goodReply, keys, 123);
  assert.deepEqual(cfg, {
    id: "dev-1", token: "tok", privateKey: "PRIV=", peerPublicKey: "PEER=",
    endpoint: "162.159.192.7:2408", addressV4: "172.16.0.2", addressV6: "2606:4700:110::2", registeredAt: 123,
  });
  assert.ok(isUsableWarpConfig(cfg));

  // Missing peer → Cloudflare's published defaults.
  const noPeer = parseWarpRegistration({ ...goodReply, config: { interface: goodReply.config.interface } }, keys);
  assert.equal(noPeer?.peerPublicKey, WARP_DEFAULT_PEER_KEY);
  assert.equal(noPeer?.endpoint, WARP_DEFAULT_ENDPOINT);

  // Unusable replies.
  assert.equal(parseWarpRegistration({ id: "x" }, keys), null);
  assert.equal(parseWarpRegistration(null, keys), null);
  assert.equal(isUsableWarpConfig({ privateKey: "a" }), false);

  // registerWarp: first API version fails, second succeeds; public key only.
  const calls: { url: string; body: any; headers: any }[] = [];
  const fetcher = (async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    if (calls.length === 1) return new Response("gone", { status: 410 });
    return new Response(JSON.stringify(goodReply), { status: 200 });
  }) as unknown as typeof fetch;
  const reg = await registerWarp(keys, fetcher);
  assert.equal(reg?.id, "dev-1");
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith(`/${WARP_API_VERSIONS[0].path}/reg`));
  assert.ok(calls[1].url.endsWith(`/${WARP_API_VERSIONS[1].path}/reg`));
  assert.equal(calls[1].headers["CF-Client-Version"], WARP_API_VERSIONS[1].clientVersion);
  assert.equal(calls[0].body.key, "PUB=");
  assert.ok(!JSON.stringify(calls).includes("PRIV="), "private key must never be sent");

  // Every version failing → null, no throw.
  const dead = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  assert.equal(await registerWarp(keys, dead), null);

  console.log("warp registration tests passed");
}

void main().catch((e) => { console.error(e); process.exit(1); });
