import { useEffect } from "react";
import { initBypass } from "../lib/net/bypass";

// Headless: mounts the automatic anime3rb bypass (lib/net/bypass.ts). It has no
// UI of its own — the only thing a user ever sees is Android's one-time VPN
// consent dialog, shown by the OS the first time a ban is confirmed.
export function BypassHost() {
  useEffect(() => initBypass(), []);
  return null;
}
