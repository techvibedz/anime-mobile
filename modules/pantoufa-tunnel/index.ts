import { requireOptionalNativeModule } from "expo-modules-core";

export type TunnelUpConfig = {
  privateKey: string;
  addressV4: string;
  addressV6: string | null;
  peerPublicKey: string;
  endpoint: string;
  /** CIDRs routed through the tunnel (e.g. "104.21.5.9/32"). Nothing else is. */
  allowedIps: string[];
};

export type TunnelStats = {
  rxBytes: number;
  txBytes: number;
  /** 0 until the first WireGuard handshake completes. */
  lastHandshakeMs: number;
};

type PantoufaTunnelModule = {
  generateKeyPair(): { publicKey: string; privateKey: string };
  /** Shows Android's VPN consent dialog when needed. Resolves true once granted. */
  prepare(): Promise<boolean>;
  up(config: TunnelUpConfig): Promise<boolean>;
  down(): Promise<boolean>;
  state(): "UP" | "DOWN" | "TOGGLE";
  stats(): Promise<TunnelStats | null>;
};

// Optional: binaries built before this module existed (OTA-updated installs)
// get null here and the bypass simply reports itself unsupported.
export default requireOptionalNativeModule<PantoufaTunnelModule>("PantoufaTunnel");
