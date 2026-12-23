import type { KernelOperationKey } from "./sdk-runtime.ts";

/**
 * What a Workboard session opened from the extension (`authWebLink`, no password) does not do: where a person is paid,
 * the password, the devices, and the decision of a dispute between two chatters. Everything else follows the person's
 * rights; an owner acts as a chatter there (`withoutPassword`, apps/runtime/src/services/auth.ts). The screens show the
 * way in with a password at these places (Workboard's `PasswordWayIn`).
 */
export const PASSWORD_ONLY_OPERATIONS = [
  "accountPayoutDetailsSet",
  "authChangePassword",
  "authListDevices",
  "authRevokeDevice",
  "authRevokeAllDevices",
  "saleDisputeDecide",
] as const satisfies readonly KernelOperationKey[];
