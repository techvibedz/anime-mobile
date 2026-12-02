import assert from "node:assert/strict";
import { BYPASS_HOSTS, createBypass, isBypassHost, parseDohAnswer, type BypassDeps, type BypassEvent } from "./bypass";

const reg = {
  id: "dev", token: "tok",
  config: { peers: [{ public_key: "PEER=", endpoint: { v4: "162.159.192.1:0" } }], interface: { addresses: { v4: "172.16.0.2", v6: "2606::2" } } },
};

function harness(opts: { consent?: boolean; handshake?: boolean; native?: boolean; storage?: Record<string, string> } = {}) {
  let clock = 1_000_000_000;
  const kv = new Map<string, string>(Object.entries(opts.storage ?? {}));
  const secure = new Map<string, string>();
  const calls = { register: 0, prepare: 0, up: [] as any[], down: 0, cleared: [] as string[] };
  let tunnelUp = false;
  const native = {
    generateKeyPair: () => ({ publicKey: "PUB=", privateKey: "PRIV=" }),
    prepare: async () => { calls.prepare++; return opts.consent ?? true; },
    up: async (cfg: any) => { calls.up.push(cfg); tunnelUp = true; return true; },
    down: async () => { calls.down++; tunnelUp = false; return true; },
    stats: async () => (tunnelUp ? { rxBytes: 1, txBytes: 1, lastHandshakeMs: opts.handshake === false ? 0 : clock } : null),
  };
  const fetcher = (async (url: string) => {
    if (url.includes("cloudflareclient.com")) { calls.register++; return new Response(JSON.stringify(reg)); }
    const type = new URL(url).searchParams.get("type");
    const host = new URL(url).searchParams.get("name");
    const answer = type === "A"
      ? [{ type: 1, data: host === "anime3rb.com" ? "104.21.1.1" : "172.67.2.2" }]
      : [{ type: 28, data: "2606:4700::6812:101" }];
    return new Response(JSON.stringify({ Answer: answer }));
  }) as unknown as typeof fetch;
  const deps: BypassDeps = {
    native: opts.native === false ? null : native,
    storage: { get: async (k) => kv.get(k) ?? null, set: async (k, v) => { kv.set(k, v); } },
    secure: { get: async (k) => secure.get(k) ?? null, set: async (k, v) => { secure.set(k, v); } },
    fetcher,
    now: () => clock,
    // Handshake polling (400ms) elapses instantly; the ensure/prompt timeouts
    // (15s/60s) never fire on their own, so tests drive outcomes explicitly.
    sleep: (ms) => (ms >= 10_000 ? new Promise<void>(() => {}) : (clock += ms, Promise.resolve())),
    clearBlocks: (h) => { calls.cleared.push(h); },
  };
  const b = createBypass(deps);
  const events: BypassEvent[] = [];
  return { b, calls, kv, secure, events, advance: (ms: number) => { clock += ms; }, listen: () => b.subscribe((e) => events.push(e)) };
}

async function main() {
  // Pure helpers.
  assert.ok(isBypassHost("anime3rb.com"));
  assert.ok(isBypassHost("video.vid3rb.com"));
  assert.ok(!isBypassHost("witanime.site"), "other sources must never trigger the bypass");
  assert.ok(!isBypassHost("notanime3rb.com"));
  assert.deepEqual(
    parseDohAnswer({ Answer: [{ type: 5, data: "cname." }, { type: 1, data: "1.2.3.4" }, { type: 28, data: "2606::1" }] }),
    ["1.2.3.4/32", "2606::1/128"],
  );

  // 1) Unsupported binary (OTA'd install without the native module): inert.
  {
    const h = harness({ native: false });
    assert.equal(await h.b.awaitForBlockedFetch(true), false);
    assert.equal(h.b.snapshot().state, "unsupported");
  }

  // 2) Not blocked → nothing happens. A ban on another source is ignored.
  {
    const h = harness({ storage: { "@bypass_mode_v1": "on" } });
    await h.b.ensureIfRecentlyBlocked();
    await h.b.noteConfirmedBlock("witanime.site");
    assert.equal(h.calls.prepare, 0, "no consent dialog for users who were never banned");
    assert.equal(h.calls.up.length, 0);
    assert.equal(h.b.snapshot().state, "idle");
  }

  // 3) Default "ask": interactive fetch prompts; Allow → tunnel up, routes split, blocks cleared.
  {
    const h = harness();
    h.listen();
    await h.b.noteConfirmedBlock("anime3rb.com");
    assert.equal(h.calls.up.length, 0, "ask mode must not start before the user answers");
    const pending = h.b.awaitForBlockedFetch(true);
    await new Promise((r) => setImmediate(r));
    assert.ok(h.events.some((e) => e.type === "prompt"));
    await h.b.respondToPrompt("allow");
    assert.equal(await pending, true);
    assert.equal(h.b.snapshot().state, "on");
    assert.equal(h.kv.get("@bypass_mode_v1"), "on");
    const cfg = h.calls.up[0];
    assert.equal(cfg.endpoint, "162.159.192.1:2408");
    assert.ok(cfg.allowedIps.includes("104.21.1.1/32"));
    assert.ok(cfg.allowedIps.includes("2606:4700::6812:101/128"), "IPv6 must be routed too or it leaks around the tunnel");
    assert.ok(cfg.allowedIps.every((c: string) => /\/(32|128)$/.test(c)), "only host routes, never a default route");
    assert.deepEqual(h.calls.cleared.sort(), [...BYPASS_HOSTS].sort());
    assert.ok(!h.secure.get("bypass_warp_v1")?.includes("\"PUB=\""), "stored config holds the private key, not just the pub");
  }

  // 4) "Not now": no tunnel, and no second prompt this session.
  {
    const h = harness();
    h.listen();
    const p = h.b.awaitForBlockedFetch(true);
    await new Promise((r) => setImmediate(r));
    await h.b.respondToPrompt("later");
    assert.equal(await p, false);
    const prompts = h.events.filter((e) => e.type === "prompt").length;
    assert.equal(await h.b.awaitForBlockedFetch(true), false);
    assert.equal(h.events.filter((e) => e.type === "prompt").length, prompts, "must not nag again");
    assert.equal(h.calls.up.length, 0);
  }

  // 5) "Never": mode off, persisted, inert afterwards.
  {
    const h = harness();
    h.listen();
    const p = h.b.awaitForBlockedFetch(true);
    await new Promise((r) => setImmediate(r));
    await h.b.respondToPrompt("never");
    assert.equal(await p, false);
    assert.equal(h.kv.get("@bypass_mode_v1"), "off");
    await h.b.noteConfirmedBlock("anime3rb.com");
    assert.equal(h.calls.up.length, 0);
  }

  // 6) Background fetch never waits on the prompt.
  {
    const h = harness();
    h.listen();
    assert.equal(await h.b.awaitForBlockedFetch(false), false);
    assert.ok(h.events.some((e) => e.type === "prompt"), "still offers the prompt");
  }

  // 7) Consenting user, banned recently → re-armed at next request; ban aged out → not.
  {
    const h = harness({ storage: { "@bypass_mode_v1": "on", "@bypass_last_block_v1": String(1_000_000_000 - 60_000) } });
    await h.b.ensureIfRecentlyBlocked();
    assert.equal(h.b.snapshot().state, "on");
    const old = harness({ storage: { "@bypass_mode_v1": "on", "@bypass_last_block_v1": String(1_000_000_000 - 25 * 3600_000) } });
    await old.b.ensureIfRecentlyBlocked();
    assert.equal(old.calls.up.length, 0, "after 24h the app tries without the tunnel again");
  }

  // 8) Mode "on": a confirmed ban starts it silently (no prompt).
  {
    const h = harness({ storage: { "@bypass_mode_v1": "on" } });
    h.listen();
    await h.b.noteConfirmedBlock("anime3rb.com");
    await new Promise((r) => setImmediate(r));
    await h.b.start();
    assert.equal(h.b.snapshot().state, "on");
    assert.ok(!h.events.some((e) => e.type === "prompt"));
  }

  // 9) Consent denied → failed + cooldown, no retry storm.
  {
    const h = harness({ consent: false, storage: { "@bypass_mode_v1": "on" } });
    assert.equal(await h.b.awaitForBlockedFetch(true), false);
    assert.equal(h.b.snapshot().reason, "consent-denied");
    assert.equal(await h.b.awaitForBlockedFetch(true), false);
    assert.equal(h.calls.prepare, 1, "cooldown must stop repeated consent dialogs");
  }

  // 10) No handshake (WARP endpoint unreachable) → torn down.
  {
    const h = harness({ handshake: false, storage: { "@bypass_mode_v1": "on" } });
    assert.equal(await h.b.start(), false);
    assert.equal(h.b.snapshot().reason, "no-handshake");
    assert.ok(h.calls.down >= 1, "a dead tunnel must not stay up");
  }

  // 11) Banned through WARP: one re-resolve, then give up for the session.
  {
    const h = harness({ storage: { "@bypass_mode_v1": "on" } });
    await h.b.start();
    await h.b.noteConfirmedBlock("anime3rb.com");
    assert.equal(h.calls.up.length, 2, "first re-ban re-resolves routes");
    assert.equal(h.b.snapshot().state, "on");
    await h.b.noteConfirmedBlock("anime3rb.com");
    assert.equal(h.b.snapshot().state, "failed");
    assert.equal(h.b.snapshot().reason, "warp-blocked");
  }

  // 12) Registration is reused across starts.
  {
    const h = harness({ storage: { "@bypass_mode_v1": "on" } });
    await h.b.start();
    await h.b.stop();
    await h.b.start();
    assert.equal(h.calls.register, 1);
  }

  console.log("bypass controller tests passed");
}

void main().catch((e) => { console.error(e); process.exit(1); });
