import assert from "node:assert/strict";
import { BYPASS_HOSTS, createBypass, isBypassHost, parseDohAnswer, type BypassDeps, type BypassEvent } from "./bypass";

const reg = {
  id: "dev", token: "tok",
  config: { peers: [{ public_key: "PEER=", endpoint: { v4: "162.159.192.1:0" } }], interface: { addresses: { v4: "172.16.0.2", v6: "2606::2" } } },
};

type Consent = boolean | "no-activity";

function harness(opts: { consent?: Consent; handshake?: boolean; native?: boolean; storage?: Record<string, string> } = {}) {
  let clock = 1_000_000_000;
  const kv = new Map<string, string>(Object.entries(opts.storage ?? {}));
  const secure = new Map<string, string>();
  const calls = { register: 0, prepare: 0, up: [] as any[], down: 0, cleared: [] as string[] };
  let tunnelUp = false;
  let consent: Consent = opts.consent ?? true;
  const native = {
    generateKeyPair: () => ({ publicKey: "PUB=", privateKey: "PRIV=" }),
    prepare: async () => {
      calls.prepare++;
      if (consent === "no-activity") throw Object.assign(new Error("No foreground activity to show VPN consent"), { code: "NO_ACTIVITY" });
      return consent;
    },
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
    // Handshake polling (400ms) elapses instantly; the 15s ensure timeout
    // never fires on its own, so outcomes are driven explicitly.
    sleep: (ms) => (ms >= 10_000 ? new Promise<void>(() => {}) : (clock += ms, Promise.resolve())),
    clearBlocks: (h) => { calls.cleared.push(h); },
  };
  const b = createBypass(deps);
  const events: BypassEvent[] = [];
  b.subscribe((e) => events.push(e));
  return {
    b, calls, kv, events,
    advance: (ms: number) => { clock += ms; },
    setConsent: (c: Consent) => { consent = c; },
  };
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
    assert.equal(await h.b.awaitForBlockedFetch(), false);
    assert.equal(h.b.snapshot().state, "unsupported");
  }

  // 2) Never banned → nothing happens, even with the default "on" mode.
  {
    const h = harness();
    assert.equal(await h.b.getMode(), "on", "automatic by default");
    await h.b.ensureIfRecentlyBlocked();
    await h.b.noteConfirmedBlock("witanime.site");
    assert.equal(h.calls.prepare, 0, "no VPN dialog for users who were never banned");
    assert.equal(h.calls.up.length, 0);
    assert.equal(h.b.snapshot().state, "idle");
  }

  // 3) Confirmed ban → starts automatically, no in-app prompt. Routes split.
  {
    const h = harness();
    assert.equal(await h.b.awaitForBlockedFetch(), true);
    assert.equal(h.b.snapshot().state, "on");
    assert.equal(h.calls.prepare, 1, "only Android's own consent step");
    const cfg = h.calls.up[0];
    assert.equal(cfg.endpoint, "162.159.192.1:2408");
    assert.ok(cfg.allowedIps.includes("104.21.1.1/32"));
    assert.ok(cfg.allowedIps.includes("2606:4700::6812:101/128"), "IPv6 must be routed too or it leaks around the tunnel");
    assert.ok(cfg.allowedIps.every((c: string) => /\/(32|128)$/.test(c)), "only host routes, never a default route");
    assert.deepEqual(h.calls.cleared.sort(), [...BYPASS_HOSTS].sort());
  }

  // 4) A ban noticed by any path (e.g. launch warm-up) starts it silently too.
  {
    const h = harness();
    await h.b.noteConfirmedBlock("anime3rb.com");
    await h.b.start();
    assert.equal(h.b.snapshot().state, "on");
  }

  // 5) Migration: 4.3.0's unanswered "ask" → automatic; explicit "off" sticks.
  {
    const ask = harness({ storage: { "@bypass_mode_v1": "ask" } });
    assert.equal(await ask.b.getMode(), "on");
    const off = harness({ storage: { "@bypass_mode_v1": "off" } });
    assert.equal(await off.b.getMode(), "off");
    await off.b.noteConfirmedBlock("anime3rb.com");
    assert.equal(await off.b.awaitForBlockedFetch(), false);
    assert.equal(off.calls.prepare, 0, "a user who turned it off is never asked");
  }

  // 6) Recently banned → re-armed before the next request; ban aged out → not.
  {
    const h = harness({ storage: { "@bypass_last_block_v1": String(1_000_000_000 - 60_000) } });
    await h.b.ensureIfRecentlyBlocked();
    assert.equal(h.b.snapshot().state, "on");
    const old = harness({ storage: { "@bypass_last_block_v1": String(1_000_000_000 - 25 * 3600_000) } });
    await old.b.ensureIfRecentlyBlocked();
    assert.equal(old.calls.up.length, 0, "after 24h the app tries without the tunnel again");
  }

  // 7) Declined Android's dialog → not shown again for a day.
  {
    const h = harness({ consent: false });
    assert.equal(await h.b.awaitForBlockedFetch(), false);
    assert.equal(h.b.snapshot().reason, "consent-denied");
    h.advance(2 * 3600_000);
    assert.equal(await h.b.awaitForBlockedFetch(), false);
    assert.equal(h.calls.prepare, 1, "no repeat dialog within 24h");
    h.advance(23 * 3600_000);
    h.setConsent(true);
    assert.equal(await h.b.awaitForBlockedFetch(), true, "asks again after a day");
  }

  // 8) Backgrounded (no screen for the dialog) → not a refusal, retried later.
  {
    const h = harness({ consent: "no-activity" });
    assert.equal(await h.b.awaitForBlockedFetch(), false);
    assert.equal(h.b.snapshot().state, "idle", "no failure, no cooldown");
    h.setConsent(true);
    assert.equal(await h.b.awaitForBlockedFetch(), true, "next foreground request starts it");
  }

  // 9) Turning it back on in Settings clears a cooldown.
  {
    const h = harness({ consent: false });
    await h.b.awaitForBlockedFetch();
    h.setConsent(true);
    await h.b.setMode("on");
    assert.equal(await h.b.awaitForBlockedFetch(), true);
  }

  // 10) No handshake (WARP endpoint unreachable) → torn down.
  {
    const h = harness({ handshake: false });
    assert.equal(await h.b.start(), false);
    assert.equal(h.b.snapshot().reason, "no-handshake");
    assert.ok(h.calls.down >= 1, "a dead tunnel must not stay up");
  }

  // 11) Banned through WARP: one re-resolve, then give up for the session.
  {
    const h = harness();
    await h.b.start();
    await h.b.noteConfirmedBlock("anime3rb.com");
    assert.equal(h.calls.up.length, 2, "first re-ban re-resolves routes");
    assert.equal(h.b.snapshot().state, "on");
    await h.b.noteConfirmedBlock("anime3rb.com");
    assert.equal(h.b.snapshot().state, "failed");
    assert.equal(h.b.snapshot().reason, "warp-blocked");
  }

  // 12) Registration is reused across starts; never prompts in-app.
  {
    const h = harness();
    await h.b.start();
    await h.b.stop();
    await h.b.start();
    assert.equal(h.calls.register, 1);
    assert.ok(h.events.every((e) => e.type === "state"), "the controller emits no prompt events");
  }

  console.log("bypass controller tests passed");
}

void main().catch((e) => { console.error(e); process.exit(1); });
