import { describe, expect, it } from "vitest";

import { deriveVpnProbePeer, vpnProbeConfigVersion, vpnProbeEpoch } from "../apps/runtime/src/services/connectivity-vpn-probe.ts";

// The VPN probe's hourly keys are derived twice: here and by the responder on the node (Go). These vectors are the
// agreement: the same seed gives the same bytes on both sides. The seed is the bytes 0…31, nobody's secret.

const SEED = Buffer.from(Array.from({ length: 32 }, (_, index) => index)).toString("base64");

const VECTORS = [
  {
    node: "vpn-test", mode: "awg31", epoch: 490_000, slot: 0,
    clientPrivateKey: "cKgZ9JDJLZFjtP/PFRi9iqcKttoawqvqt00qLVr1AnQ=", presharedKey: "Gnq5I9klWhSHcYvoxM4FZ4/gRs1n9129hZkMXYM+25Y=",
    clientAddress: "198.18.240.10/32", tunnelTarget: "198.18.240.1",
  },
  {
    node: "vpn-test", mode: "awg31", epoch: 490_001, slot: 99,
    clientPrivateKey: "+FAdVyoD5bbrW1vnVQ31s8xp7ouIBFUtvSH9+70HNFQ=", presharedKey: "NBk345LlTNHb8IWHRy8aQZnwkeAEeR4Wu0qSc9x8Ld0=",
    clientAddress: "198.18.241.109/32", tunnelTarget: "198.18.241.1",
  },
  {
    node: "vpn-test", mode: "wg", epoch: 490_000, slot: 42,
    clientPrivateKey: "sBnnlct6FwU6Bp2mvtrb61OKShZF5gd0AkGtC9B2q1w=", presharedKey: "/35T/sScy8dpX1HXAfSSdzwBG9I9ku70Dx3ll9UeBNM=",
    clientAddress: "198.18.240.52/32", tunnelTarget: "198.18.240.1",
  },
] as const;

describe("the VPN probe's hourly keys", () => {
  it.each(VECTORS)("$node $mode, hour $epoch, slot $slot: the responder's own bytes", ({ node, mode, epoch, slot, ...peer }) => {
    expect(deriveVpnProbePeer({ seed: SEED, node, mode, epoch, slot })).toEqual(peer);
    // Clamped for Curve25519, as WireGuard keeps a private key.
    const key = Buffer.from(peer.clientPrivateKey, "base64");
    expect([key.length, key[0]! & 7, key[31]! & 192]).toEqual([32, 0, 64]);
  });

  it("an hour is one epoch of UTC", () => {
    expect(vpnProbeEpoch(new Date(490_000 * 3_600_000))).toBe(490_000);
    expect(vpnProbeEpoch(new Date(490_001 * 3_600_000 - 1))).toBe(490_000);
  });

  it("the settings' name follows the settings, not their order, and never the seed or the header key", () => {
    const mode = { mode: "awg31", endpoint: "198.51.100.10", port: 40_000, serverPublicKey: SEED, seed: SEED, awgParams: { Jc: 4, S1: 86 }, mtu: 1_380 };
    const version = vpnProbeConfigVersion("vpn-test", mode);
    expect(version).toMatch(/^[0-9a-f]{8}$/);
    expect(vpnProbeConfigVersion("vpn-test", {
      ...mode, awgParams: { S1: 86, Jc: 4 }, seed: VECTORS[0].presharedKey, responderHpk: VECTORS[1].presharedKey,
    })).toBe(version);
    for (const other of [{ ...mode, port: 40_001 }, { ...mode, mtu: 1_280 }, { ...mode, awgParams: { Jc: 5, S1: 86 } }]) {
      expect(vpnProbeConfigVersion("vpn-test", other)).not.toBe(version);
    }
  });
});
