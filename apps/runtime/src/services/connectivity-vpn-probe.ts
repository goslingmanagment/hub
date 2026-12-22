import { createHash, hkdfSync, randomInt } from "node:crypto";

import type { DiagVpnProbeResponse } from "@agency_hub_core/contracts";
import {
  claimVpnProbeSlot,
  countVpnProbeClaims,
  findUsableDiagTicket,
  VPN_PROBE_SLOTS,
  type Database,
} from "@agency_hub_core/db";
import type { ConnectivityVpnProbeConfig } from "@agency_hub_core/shared";

import type { AppContext } from "../bootstrap.ts";
import type { DiagDoor } from "./client-connectivity.ts";
import { AppError, ForbiddenError, NotFoundError, ServiceUnavailableError, UnauthorizedError } from "./errors.ts";

// The connection doctor's live probe of the agency's VPN (0482). Each node runs a small responder beside its real VPN;
// Hub and the responder hold one seed and derive the same peers from it, a hundred for every hour, so Hub gives a key
// out with no call to the node and the node learns nothing about who asked. A key is given out once, by the slot's row
// in `client_diag_vpn_slot_claims`, and dies with its hour. Nothing here is logged: neither a key nor the answer.
//
// The derivation is the responder's too (Go, tools/connection-doctor/internal/awg): the vectors of
// tests/connectivity-vpn-probe.test.ts are checked on both sides.

type VpnProbeMode = ConnectivityVpnProbeConfig["nodes"][number]["modes"][number];

export const VPN_PROBE_EPOCH_SEC = 3_600;
/** The responder still answers an hour's keys this long after it, for a probe begun at its end. */
const VPN_PROBE_GRACE_SEC = 600;
/** Probes one ticket may take in 24 hours. */
export const VPN_PROBES_PER_DAY = 12;
const EPOCHS_PER_DAY = 24;
const HKDF_SALT = "cg-doctor/awg/v1";

export function vpnProbeEpoch(now: Date): number {
  return Math.floor(now.getTime() / 1000 / VPN_PROBE_EPOCH_SEC);
}

/** One hour's network inside the tunnel. Two alternate, so an hour's peers never meet the last one's. */
function tunnelNetwork(epoch: number): string {
  return `198.18.${240 + (epoch % 2)}`;
}

export interface VpnProbePeer {
  clientPrivateKey: string;
  presharedKey: string;
  clientAddress: string;
  tunnelTarget: string;
}

/**
 * The peer of one slot. `seed` is base64 of 32 bytes, and the bytes are the key material; the private key is clamped
 * for Curve25519 as WireGuard keeps it. Pure.
 */
export function deriveVpnProbePeer(input: { seed: string; node: string; mode: string; epoch: number; slot: number }): VpnProbePeer {
  const material = Buffer.from(input.seed, "base64");
  const place = `${input.node}|${input.mode}|${input.epoch}|${input.slot}`;
  const derive = (what: "priv" | "psk") => Buffer.from(hkdfSync("sha256", material, HKDF_SALT, `${what}|${place}`, 32));
  const privateKey = derive("priv");
  privateKey[0] = privateKey[0]! & 248;
  privateKey[31] = (privateKey[31]! & 127) | 64;
  const network = tunnelNetwork(input.epoch);
  return {
    clientPrivateKey: privateKey.toString("base64"),
    presharedKey: derive("psk").toString("base64"),
    clientAddress: `${network}.${10 + input.slot}/32`,
    tunnelTarget: `${network}.1`,
  };
}

/**
 * The name of a mode's settings: the first 8 hex digits of SHA-256 over their JSON with sorted keys and no spaces. The
 * seed and the header-protection key are not in it, so the name can stand in a report. Pure.
 */
export function vpnProbeConfigVersion(node: string, mode: VpnProbeMode): string {
  const params = Object.fromEntries(Object.entries(mode.awgParams ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const canonical = JSON.stringify({
    awgParams: params,
    endpoint: mode.endpoint,
    mode: mode.mode,
    mtu: mode.mtu,
    node,
    port: mode.port,
    serverPublicKey: mode.serverPublicKey,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 8);
}

/**
 * Lends the ticket one hourly key of a node's responder. The ticket names its nodes; a guest has none. The ticket is
 * held locked while its day is counted and the slot is taken, so two requests at once cannot both be the twelfth.
 */
export async function issueVpnProbe(
  app: AppContext,
  door: Pick<DiagDoor, "codeHash" | "switches">,
  wanted: { node: string; mode?: string | undefined },
  now: Date = new Date(),
): Promise<DiagVpnProbeResponse> {
  if (!door.switches.connectionDoctorVpnProbeEnabled) {
    throw new ServiceUnavailableError("The VPN probe is switched off");
  }
  const epoch = vpnProbeEpoch(now);
  const epochEnd = (epoch + 1) * VPN_PROBE_EPOCH_SEC;
  return app.db.transaction(async (transaction) => {
    const tx = transaction as unknown as Database;
    const ticket = await findUsableDiagTicket(tx, door.codeHash, { lock: true });
    if (ticket === null) throw new UnauthorizedError();
    if (ticket.userId === null || !ticket.vpnNodes.includes(wanted.node)) {
      throw new ForbiddenError("This ticket does not open a probe of that VPN node");
    }
    const modes = app.config.connectivityVpnProbe?.nodes.find((one) => one.node === wanted.node)?.modes ?? [];
    const mode = wanted.mode === undefined ? modes[0] : modes.find((one) => one.mode === wanted.mode);
    if (mode === undefined) throw new NotFoundError("No such VPN probe");

    if (await countVpnProbeClaims(tx, { ticketId: ticket.id, sinceEpoch: epoch - EPOCHS_PER_DAY }) >= VPN_PROBES_PER_DAY) {
      throw new AppError("This ticket's probes of the last 24 hours are spent", 429, "diag_ticket_probe_limit");
    }
    const slot = await claimVpnProbeSlot(tx, {
      node: wanted.node,
      mode: mode.mode,
      epoch,
      offset: randomInt(VPN_PROBE_SLOTS),
      ticketId: ticket.id,
      // Kept until the ticket's day no longer counts it.
      expiresAt: new Date((epochEnd + EPOCHS_PER_DAY * VPN_PROBE_EPOCH_SEC) * 1000),
    });
    if (slot === null) {
      throw new AppError("The hour's probes of this VPN node are all taken; try after the hour", 429, "diag_vpn_slots_spent");
    }
    const awgParams = {
      ...mode.awgParams,
      ...(mode.responderHpk === undefined ? {} : { headerProtectionKey: mode.responderHpk }),
    };
    return {
      node: wanted.node,
      mode: mode.mode,
      endpoint: mode.endpoint,
      port: mode.port,
      serverPublicKey: mode.serverPublicKey,
      ...deriveVpnProbePeer({ seed: mode.seed, node: wanted.node, mode: mode.mode, epoch, slot }),
      mtu: mode.mtu,
      ...(Object.keys(awgParams).length === 0 ? {} : { awgParams }),
      configVersion: vpnProbeConfigVersion(wanted.node, mode),
      expiresAt: new Date((epochEnd + VPN_PROBE_GRACE_SEC) * 1000).toISOString(),
    };
  });
}
