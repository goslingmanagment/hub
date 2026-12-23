// The client SDK contract hashes this hub serves (H-1b): its own contract
// hash plus every frozen SDK in the hub-side registry. /api/v1/health lists
// them as `compatibleClientSdks`, so a client release gate can refuse to
// ship an SDK the production hub does not serve.

import { KERNEL_CONTRACT_HASH } from "@agency_hub_core/contracts";

import { CLIENT_SDK_REGISTRY } from "./client-sdk-registry.ts";

/** `health.compatibleClientSdks`: this hub's own contract hash first, then the
 *  registered ones, sorted, no repeats (released and candidate rows alike: a
 *  candidate must be served before its client may ship it). */
export function listCompatibleClientSdks(): string[] {
  return [...new Set([KERNEL_CONTRACT_HASH, ...CLIENT_SDK_REGISTRY.map((row) => row.contractHash).sort()])];
}
