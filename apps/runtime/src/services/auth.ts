import { createHash, randomUUID } from "node:crypto";

import argon2 from "argon2";

import { isClientTokenProfile, OWNER_AGENT_CAPABILITY, PASSWORD_ONLY_OPERATIONS, type ClientTokenProfile } from "@agency_hub_core/contracts";

import {
  assignUserToPage,
  advanceDeviceTokenEpoch,
  createAuthSession,
  createUser,
  deletePendingDeviceTokensForUser,
  findAgentKeyByDigest,
  findAuthSessionByDigest,
  findUserById,
  findUserByUsername,
  insertAuditEvent,
  insertObservation,
  isUniqueViolation,
  listActiveDeviceTokensForUser,
  listDeviceTokenLastUseForUsers,
  listUserPageAssignments,
  listUserPageAssignmentsForUsers,
  listUsers,
  lockUserForDeviceTokenMutation,
  markUserDeleted,
  recordAgentKeyUse,
  revokeActiveAccountLinks,
  revokeAuthSessionsForUser,
  revokeAuthSessionsForUserExcept,
  revokeAuthSession,
  revokeDeviceTokenById,
  touchAuthSession,
  unassignUserFromPage,
  updateUserPasswordHash,
  createDeviceToken,
  findDeviceTokenByDigest,
  findDeviceTokenForUser,
  listDeviceTokensForUser,
  revokeDeviceTokensForUser,
  updateDeviceTokenUse,
  updateUserDisabledAt,
  findHandoffSession,
} from "@agency_hub_core/db";
import {
  creatableUserRoles,
  randomToken,
  sha256Hex,
  type CreatableUserRole,
  type Platform,
  type UserRole,
} from "@agency_hub_core/shared";

import { findLoginPersonScope } from "@agency_hub_core/db";
import type { AppContext } from "../bootstrap.ts";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  TooManyRequestsError,
  UnauthorizedError,
  type AuthFailureReason,
} from "./errors.ts";
import { findPageSummaryByLabel, isTestUser, listTestPageIds } from "@agency_hub_core/db";
import { ownerCanAccessPage, principalSandboxOf, realmOf, type PrincipalSandbox } from "./sandbox/realm.ts";

export const SESSION_COOKIE_NAME = "agency_hub_core_session";

/**
 * A narrow web session's token carries its own prefix and its own digest form.
 * A build from before narrow sessions looks a cookie up by `sha256(token)`
 * alone, finds no row for this one and refuses it: after a rollback a narrow
 * session can never be read as a full one.
 */
export const NARROW_SESSION_TOKEN_PREFIX = "agency_hub_narrow_";

/** The `auth_sessions.token_digest` of a session cookie's value. */
export function sessionTokenDigest(sessionToken: string): string {
  return sessionToken.startsWith(NARROW_SESSION_TOKEN_PREFIX)
    ? sha256Hex(`narrow-web-session:${sessionToken}`)
    : sha256Hex(sessionToken);
}
/** How much of a bearer is safe to show an operator (and to store as the
 * lookup-free display prefix). Exported so a fixture cannot drift from it. */
export const KEY_PREFIX_DISPLAY_LENGTH = 10;

// Fixed argon2id hash used to equalize timing on login failure paths so that a
// missing/ineligible user is indistinguishable from a wrong password. The plaintext
// is irrelevant; it is never expected to verify successfully.
const DUMMY_PASSWORD_HASH =
  "$argon2id$v=19$m=65536,t=3,p=4$uBvthN/XqL8U0tfIpEFZog$GEU0fF0w4vScnjMXlxqLdhsBF8L7Ixzhj8R3ISHudHA";

export interface AuditContext {
  source: string;
  actorUserId?: number | null;
  /** Set instead of `actorUserId` when the actor is an agent key (no human);
   *  recorded inside the audit metadata, since `actor_user_id` references users. */
  actorAgentKeyId?: number | null;
}

export interface AuthenticatedUser {
  id: number;
  username: string;
  role: UserRole;
  assignedPages: Array<{
    id: number;
    label: string;
    platform: Platform;
    modelSlug: string;
    modelName: string;
  }>;
  /** DEPRECATED: a wire-only constant. See authUserSchema. */
  mustChangePassword: false;
}

export interface AdminUserDetailed extends AuthenticatedUser {
  disabledAt: string | null;
  deletedAt: string | null;
  lastActiveAt: string | null;
  /** "invited" until the invite link sets a password. */
  registrationState: "invited" | "active";
}

/**
 * A request made BY A PERSON: a cookie session or a device token, each carrying
 * the human whose grants decide what the request may read. (The third lane,
 * the API key, is retired.)
 */
export interface HumanAuthPrincipal {
  /** Absent by design: the discriminant only exists on the agent variant. */
  kind?: undefined;
  authMethod: "session" | "device_token";
  user: AuthenticatedUser;
  assignedPageIds: number[];
  /** Present only for a device-token principal; never caller-controlled. */
  deviceTokenId?: number;
  /** Present only for a cookie-session principal; used to revalidate a
   * reserve request after taking the user credential-mutation lock. */
  authSessionId?: number;
  /** Owner viewing an approved Workboard read. The cookie and authSessionId still belong to this owner. */
  previewOwnerId?: number;
  /** Which client the device token was issued to (`chat-extension`), from the token row, never from the request. */
  clientProfile?: ClientTokenProfile;
  /** A Workboard session opened from the extension, without a password: the device token it lives by, from its row. */
  narrowDeviceTokenId?: number;
  /** An owner's sign-in without a password (`withoutPassword`): a chatter that opens every page of its realm. */
  everyPage?: true;
  /**
   * The test realm (0414, services/sandbox/realm.ts): set for an owner of either realm and for every test login,
   * from the person behind the login. Absent: a live non-owner, whose pages are live by the database.
   */
  sandbox?: PrincipalSandbox;
}

/**
 * Agent Read Plane principal (slice 0b). There is deliberately NO `user` here.
 *
 * The key's creator is the owner, and an owner-shaped principal would walk
 * straight through `canAccessPage`'s owner short-circuit and every roles-gated
 * route, making the key's explicit `pageIds` grant decorative. Modelling the
 * agent as its own variant makes that impossible to express: TypeScript refuses
 * every `principal.user` read until the site says what an agent gets instead,
 * and the answer for a human-only surface is always "refused".
 */
export interface AgentAuthPrincipal {
  kind: "agent";
  authMethod: "agent_key";
  agentKeyId: number;
  /** Operator-facing key name; safe for logs and audit rows, never secret. */
  keyName: string;
  /** Values from AGENT_CAPABILITIES; stored per key, checked per operation. */
  capabilities: readonly string[];
  /** The explicit page grant. No wildcard, never widened by role. */
  pageIds: number[];
  /**
   * The test realm (0414, sandbox/realm.ts): a key granted test pages only (the test team's checker) is a test
   * principal; every other key is live. A key never holds pages of both realms (the database refuses it).
   */
  sandbox?: { test: true };
}

/**
 * The owner's agent door (payouts plan 2026-11-24, §1.8; 0442): an `act:owner` key, acting AS the live owner it names
 * (`agent_keys.acts_as_user_id`), on the owner's word with a reason on every call. Its own variant, neither a person
 * nor an agent: it is in no `HUMAN_AUTH_METHODS` and `isAgentPrincipal` refuses it, so every route but its own
 * (`ownerAgentKey`) refuses it by kind, and it holds no page (`pageScopeFor` and `canAccessPage` give it nothing). Its
 * route runs the owner's own services with `principalOfLogin(owner)` and names the key beside it
 * (services/owner-agent-door.ts).
 */
export interface OwnerAgentPrincipal {
  kind: "owner_agent";
  authMethod: "owner_agent_key";
  agentKeyId: number;
  /** Operator-facing key name; safe for logs and audit rows, never secret. */
  keyName: string;
  /** The live owner the key acts as: `actsAsUserId`, checked on every request (an active owner of the live realm). */
  ownerUserId: number;
  actsAsUserId: number;
}

export type AuthPrincipal = HumanAuthPrincipal | AgentAuthPrincipal | OwnerAgentPrincipal;

/** The authentication methods that existed before the agent plane. Never the owner's agent door's key. */
const HUMAN_AUTH_METHODS: ReadonlySet<AuthPrincipal["authMethod"]> = new Set<
  AuthPrincipal["authMethod"]
>(["session", "device_token"]);

export function isAgentPrincipal(principal: AuthPrincipal): principal is AgentAuthPrincipal {
  return principal.kind === "agent";
}

/** The owner's agent door's principal (an `act:owner` key). Never an agent's, never a person's. */
export function isOwnerAgentPrincipal(principal: AuthPrincipal): principal is OwnerAgentPrincipal {
  return principal.kind === "owner_agent";
}

/**
 * Fail-closed narrowing for every pre-agent surface. The check is an explicit
 * ALLOWLIST of the human authentication methods rather than `!== "agent"`, so a
 * future principal kind is refused by default instead of inheriting access.
 */
export function requireHumanPrincipal(
  principal: AuthPrincipal,
): asserts principal is HumanAuthPrincipal {
  if (isAgentPrincipal(principal) || !HUMAN_AUTH_METHODS.has(principal.authMethod)) {
    throw new ForbiddenError("This route is not available to agent keys");
  }
}

/** The mirror guard: an agent-plane route admits nothing but an agent key. */
export function requireAgentPrincipal(
  principal: AuthPrincipal,
): asserts principal is AgentAuthPrincipal {
  if (!isAgentPrincipal(principal)) {
    throw new ForbiddenError("This route requires an agent key");
  }
}

/** The owner's agent door admits its `act:owner` key and nothing else. */
export function requireOwnerAgentPrincipal(
  principal: AuthPrincipal,
): asserts principal is OwnerAgentPrincipal {
  if (!isOwnerAgentPrincipal(principal)) {
    throw new ForbiddenError("This route requires the owner's agent key");
  }
}

function roleNeedsPassword(role: UserRole) {
  return role === "owner" || role === "team_lead";
}

export function roleCanUseSession(role: UserRole) {
  // Every human role is session-capable; dashboard route access
  // stays a separate, narrower check below. A content manager's session opens
  // ContentOps alone (content-manager-operations.ts).
  return role === "owner" || role === "team_lead" || role === "chatter" || role === "content_manager";
}

/**
 * The pages a login reads: its own assignments (`user_page_assignments`) — except a content manager's, which are the
 * pages of the models of their working pages in the registry and nothing else (products plan §4.1); a person who
 * left, or a login nobody holds, reads none.
 */
async function pageScopeOfLogin(app: AppContext, user: { id: number; role: UserRole; assignedPages: readonly { id: number }[] }): Promise<number[]> {
  if (user.role !== "content_manager") return user.assignedPages.map((page) => page.id);
  const person = await findLoginPersonScope(app.db, user.id);
  return person === null || person.state === "left" ? [] : person.modelPageIds;
}

function roleCanUseDashboard(role: UserRole) {
  return role === "owner" || role === "team_lead";
}

/**
 * A user's pages: the `user_page_assignments` rows. The
 * `assignedPageIds` enforcement shape is load-bearing for the middleware and
 * SSE filtering.
 */
export async function listEffectivePageAssignments(app: Pick<AppContext, "db">, userId: number) {
  return listUserPageAssignments(app.db, userId);
}

function mapAssignedPages(
  assignedPages: Awaited<ReturnType<typeof listUserPageAssignments>>,
): AuthenticatedUser["assignedPages"] {
  return assignedPages.map((page) => ({
    id: page.pageId,
    label: page.label,
    platform: page.platform,
    modelSlug: page.modelSlug,
    modelName: page.modelName,
  }));
}

/** Deleted identities remain in storage for history, never for account work. */
export async function getExistingUserById(db: AppContext["db"], userId: number) {
  const user = await findUserById(db, userId);
  if (!user || user.deletedAt) throw new NotFoundError("User not found");
  return user;
}

/** Every existing-account write takes the same identity lock and revalidates
 * permanent deletion after waiting. A reusable username is never re-resolved. */
export async function lockExistingUserById(dbTx: AppContext["db"], userId: number) {
  const user = await lockUserForDeviceTokenMutation(dbTx, userId);
  if (!user || user.deletedAt) throw new NotFoundError("User not found");
  return user;
}

/** Disabled accounts are frozen for new credentials and assignment changes;
 * a permanently deleted account can never be restored at all. */
export function assertUserNotDeactivated(user: { username: string; disabledAt: Date | null; deletedAt: Date | null }) {
  if (user.deletedAt) throw new NotFoundError("User not found");
  if (user.disabledAt) {
    throw new BadRequestError(`User "${user.username}" is deactivated`);
  }
}

async function getAuthenticatedUserById(app: AppContext, userId: number, requireActivated = false) {
  const user = await findUserById(app.db, userId);
  // Deactivation is fail-closed at the principal root: every
  // authenticate* path resolves through here, so a disabled row can never
  // become a principal even if a credential row survived revocation.
  if (!user || user.disabledAt || user.deletedAt || (requireActivated && user.passwordHash === null)) {
    return null;
  }

  const assignedPages = await listEffectivePageAssignments(app, user.id);
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    // The #116(b) flag is retired. The column survives as a fact;
    // the wire says `false` for everyone, always.
    mustChangePassword: false,
    assignedPages: mapAssignedPages(assignedPages),
  } satisfies AuthenticatedUser;
}

export async function getAdminUserById(app: AppContext, userId: number) {
  const user = await findUserById(app.db, userId);
  if (!user || user.deletedAt) {
    return null;
  }

  const [assignedPages, userDeviceTokens] = await Promise.all([
    listEffectivePageAssignments(app, user.id),
    roleCanUseSession(user.role) ? listDeviceTokensForUser(app.db, user.id) : Promise.resolve([]),
  ]);

  return adminUserDetailOf(user, assignedPages, userDeviceTokens);
}

function adminUserDetailOf(
  user: NonNullable<Awaited<ReturnType<typeof findUserById>>>,
  assignedPages: Awaited<ReturnType<typeof listUserPageAssignments>>,
  userDeviceTokens: ReadonlyArray<{ lastUsedAt: Date | null }>,
) {
  // Honest activity signal: the freshest use across every device token, live or
  // revoked — a revoked row can still hold the most recent real activity.
  const lastActiveMs = Math.max(
    0,
    ...userDeviceTokens.map((token) => token.lastUsedAt?.getTime() ?? 0),
  );

  return {
    id: user.id,
    username: user.username,
    role: user.role,
    mustChangePassword: false,
    assignedPages: mapAssignedPages(assignedPages),
    disabledAt: user.disabledAt?.toISOString() ?? null,
    deletedAt: null,
    lastActiveAt: lastActiveMs > 0 ? new Date(lastActiveMs).toISOString() : null,
    registrationState: user.passwordHash === null ? "invited" : "active",
  } satisfies AdminUserDetailed;
}

export async function recordAudit(app: Pick<AppContext, "db">, input: AuditContext & {
  eventType: string;
  targetUserId?: number | null;
  platformAccountId?: number | null;
  metadata?: Record<string, unknown>;
}) {
  // An agent key has no row in `users`, so its identity travels in the metadata
  // rather than in actor_user_id; a human audit row is byte-identical to before.
  const metadata = input.actorAgentKeyId == null
    ? input.metadata
    : { ...input.metadata, actorAgentKeyId: input.actorAgentKeyId };

  await insertAuditEvent(app.db, {
    actorUserId: input.actorUserId ?? null,
    targetUserId: input.targetUserId ?? null,
    platformAccountId: input.platformAccountId ?? null,
    source: input.source,
    eventType: input.eventType,
    ...(metadata === undefined ? {} : { metadata: metadata }),
  });

  // Producer 6: the audit choke point dual-writes an observation.
  // Operator actions carry no natural idempotency key — each call is a
  // distinct fact, so the key is a UUID. Callers that run inside a
  // transaction get both writes atomically; a failed capture fails the
  // mutation loudly (admin actions are retryable).
  const payload = {
    source: input.source,
    eventType: input.eventType,
    actorUserId: input.actorUserId ?? null,
    targetUserId: input.targetUserId ?? null,
    platformAccountId: input.platformAccountId ?? null,
    metadata: metadata ?? null,
  };
  await insertObservation(app.db, {
    source: "operator",
    producer: "api:admin",
    accountId: input.platformAccountId ?? null,
    kind: input.eventType,
    payload,
    payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest(),
    idempotencyKey: `op:${randomUUID()}`,
    actorPrincipalId: input.actorUserId ?? null,
  });
}

/** A delegated owner's authority and the reason supplied for this operation. */
export interface OperatorContext {
  agentKeyId: number;
  onBehalfOfUserId: number;
  reason: string;
}

export function recordOwnerWrite(
  db: AppContext["db"], ownerId: number, operator: OperatorContext | undefined, eventType: string, metadata: Record<string, unknown>,
) {
  return recordAudit({ db }, {
    source: operator ? "owner_agent" : "workboard",
    actorUserId: ownerId,
    actorAgentKeyId: operator?.agentKeyId ?? null,
    eventType,
    metadata: operator ? { ...metadata, agentKeyId: operator.agentKeyId, onBehalfOfUserId: operator.onBehalfOfUserId, reason: operator.reason } : metadata,
  });
}

/** Mutation + audit dual-write commit together (review R1-7). Mirrors the
 * sync-context idiom: a handle without a transaction API (unit-test fakes)
 * runs directly — the real Database always has one.
 *
 * Exported because every credential mutation needs it and re-implementing it per
 * service is how one of them ends up without it (agent-read review round 2 found
 * exactly that: an issued key committed before its audit row). */
export async function withAuditTransaction<T>(
  app: Pick<AppContext, "db">,
  run: (db: AppContext["db"]) => Promise<T>,
): Promise<T> {
  const transaction = (
    app.db as AppContext["db"] & {
      transaction?: (callback: (tx: unknown) => Promise<T>) => Promise<T>;
    }
  ).transaction;

  if (typeof transaction !== "function") {
    return run(app.db);
  }

  return transaction.call(app.db, async (tx) => run(tx as unknown as AppContext["db"]));
}

async function recordFailedLoginAuditBestEffort(
  app: Pick<AppContext, "db" | "logger">,
  input: {
    username: string;
    targetUserId?: number | null;
  },
) {
  try {
    await recordAudit(app, {
      source: "api",
      eventType: "auth.login_failed",
      targetUserId: input.targetUserId ?? null,
      metadata: { username: input.username },
    });
  } catch (error) {
    app.logger.warn({
      username: input.username,
      targetUserId: input.targetUserId ?? null,
      err: error,
    }, "Failed-login audit insert failed; continuing with unauthorized response");
  }
}

/** Three statements for the whole list (users, their pages, their device
 * tokens' last use) — the same result `getAdminUserById` gives per user. */
export async function listUsersDetailed(app: AppContext): Promise<AdminUserDetailed[]> {
  const users = await listUsers(app.db);
  const userIds = users.map((user) => user.id);
  const sessionUserIds = users.filter((user) => roleCanUseSession(user.role)).map((user) => user.id);
  const [pageRows, tokenRows] = await Promise.all([
    listUserPageAssignmentsForUsers(app.db, userIds),
    listDeviceTokenLastUseForUsers(app.db, sessionUserIds),
  ]);

  const pagesByUser = new Map<number, typeof pageRows>();
  for (const row of pageRows) {
    const list = pagesByUser.get(row.userId);
    if (list) list.push(row);
    else pagesByUser.set(row.userId, [row]);
  }
  const tokensByUser = new Map<number, typeof tokenRows>();
  for (const row of tokenRows) {
    const list = tokensByUser.get(row.userId);
    if (list) list.push(row);
    else tokensByUser.set(row.userId, [row]);
  }

  return users.map((user) => adminUserDetailOf(
    user,
    pagesByUser.get(user.id) ?? [],
    tokensByUser.get(user.id) ?? [],
  ));
}

/** Two concurrent creates of the same login (any case) race
 * on the lower(username) unique index; the loser gets the same 400 the
 * pre-check gives, never a 500. */
export async function createUserOrRefuseDuplicate(
  db: AppContext["db"],
  input: Parameters<typeof createUser>[1],
) {
  let created: Awaited<ReturnType<typeof createUser>>;
  try {
    created = await createUser(db, input);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new BadRequestError(`User "${input.username}" already exists`);
    }
    throw error;
  }
  if (!created) {
    throw new Error("User insert returned no row");
  }
  return created;
}

/** One normalization for invite, legacy create and login. */
export function normalizeUsername(username: string) {
  return username.trim();
}

export async function createUserAccount(
  app: AppContext,
  input: {
    username: string;
    role: CreatableUserRole;
    password?: string | null;
  },
  audit: AuditContext,
) {
  if (!creatableUserRoles.includes(input.role)) {
    throw new BadRequestError(`Unsupported role "${input.role}"`);
  }

  if (roleNeedsPassword(input.role) && !input.password) {
    throw new BadRequestError(`Role "${input.role}" requires a password`);
  }

  if (!roleNeedsPassword(input.role) && input.password) {
    throw new BadRequestError(`Role "${input.role}" does not accept a password in Phase 2`);
  }

  const existing = await findUserByUsername(app.db, normalizeUsername(input.username));
  if (existing) {
    throw new BadRequestError(`User "${input.username}" already exists`);
  }

  const passwordHash = input.password
    ? await argon2.hash(input.password, { type: argon2.argon2id })
    : null;

  // Mutation + audit dual-write commit together (review R1-7): an audit
  // failure must not leave the user row committed behind a 500 (the retry
  // then hits "already exists").
  const created = await withAuditTransaction(app, async (dbTx) => {
    const createdUser = await createUserOrRefuseDuplicate(dbTx, {
      username: normalizeUsername(input.username),
      role: input.role,
      passwordHash,
    });

    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "user.created",
      targetUserId: createdUser.id,
      metadata: {
        username: createdUser.username,
        role: createdUser.role,
      },
    });

    return createdUser;
  });

  const user = await getAuthenticatedUserById(app, created.id);
  if (!user) throw new NotFoundError("Created account is no longer available");
  return user;
}

/**
 * Owner-set password, CLI only (the HTTP route is gone; the
 * owner resets a chatter with a link). It is the SAME reset primitive the link
 * redemption uses: every sign-in of that person ends with the old password —
 * previously this path left device tokens alive, which made "I reset his
 * password" a false statement about a laptop still holding a live token.
 */
export async function setUserPassword(
  app: AppContext,
  input: {
    userId: number;
    password: string;
  },
  audit: AuditContext,
) {
  const user = await getExistingUserById(app.db, input.userId);
  // Every session-capable role may hold a password (the chatter
  // invite flow v1 is admin-set-password); content_manager stays out.
  if (!roleCanUseSession(user.role)) {
    throw new BadRequestError(`Role "${user.role}" cannot use password login`);
  }
  assertUserNotDeactivated(user);

  const passwordHash = await argon2.hash(input.password, { type: argon2.argon2id });
  await withAuditTransaction(app, async (dbTx) => {
    const lockedUser = await lockExistingUserById(dbTx, user.id);
    if (!roleCanUseSession(lockedUser.role)) {
      throw new BadRequestError(`Role "${lockedUser.role}" cannot use password login`);
    }
    assertUserNotDeactivated(lockedUser);
    await updateUserPasswordHash(
      dbTx,
      user.id,
      passwordHash,
    );
    // §4.4 "Завершить все входы": device tokens, reservations, sessions and the
    // epoch bump that invalidates any authority snapshot already in flight.
    const terminated = await terminateAccessTx(dbTx, user, "password_reset");
    // A password set by any path retires every active link.
    const revokedAccountLinks = await revokeActiveAccountLinks(dbTx, user.id, "password_set");

    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "user.password_updated",
      targetUserId: user.id,
      metadata: {
        username: lockedUser.username,
        revokedDeviceTokens: terminated.deviceTokens,
        revokedSessions: terminated.sessions,
        deletedPendingDeviceTokens: terminated.pendingDeviceTokens,
        revokedAccountLinks: revokedAccountLinks.length,
      },
    });
  });
}

/** Disable keeps the login reserved and can be explicitly reversed. Both
 * lifecycle operations revoke credentials under the same immutable-user lock. */
export async function deactivateUser(
  app: AppContext,
  input: { userId: number },
  audit: AuditContext,
) {
  return withAuditTransaction(app, async (dbTx) => {
    const user = await lockExistingUserById(dbTx, input.userId);
    assertUserCanBeOffboarded(user, audit, "deactivated");
    if (user.disabledAt) {
      throw new BadRequestError(`User "${user.username}" is already deactivated`);
    }
    await updateUserDisabledAt(dbTx, user.id, new Date());
    const revoked = await terminateAccessTx(dbTx, user, "user_deactivated");
    const links = await revokeActiveAccountLinks(dbTx, user.id, "user_deactivated");
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "user.deactivated",
      targetUserId: user.id,
      metadata: {
        username: user.username,
        revokedDeviceTokens: revoked.deviceTokens,
        revokedSessions: revoked.sessions,
        deletedPendingDeviceTokens: revoked.pendingDeviceTokens,
        revokedAccountLinks: links.length,
      },
    });
    return {
      ok: true as const,
      revokedDeviceTokens: revoked.deviceTokens,
      revokedSessions: revoked.sessions,
    };
  });
}

function assertUserCanBeOffboarded(
  user: { id: number; role: UserRole },
  audit: AuditContext,
  action: "deactivated" | "deleted",
) {
  if (user.role === "owner") throw new BadRequestError(`Owner accounts cannot be ${action}`);
  if (audit.actorUserId === user.id) throw new BadRequestError("You cannot remove your own account access");
}

/** Permanent deletion retains the row, name and every attribution FK, while
 * releasing the login for an unrelated new identity. It cannot be undone. */
export async function deleteUser(
  app: AppContext,
  input: { userId: number },
  audit: AuditContext,
) {
  return withAuditTransaction(app, async (dbTx) => {
    const user = await lockExistingUserById(dbTx, input.userId);
    assertUserCanBeOffboarded(user, audit, "deleted");
    const deletedAt = new Date();
    const revoked = await terminateAccessTx(dbTx, user, "user_deleted");
    const links = await revokeActiveAccountLinks(dbTx, user.id, "user_deleted");
    const assignments = await listUserPageAssignments(dbTx, user.id);
    for (const assignment of assignments) {
      await unassignUserFromPage(dbTx, user.id, assignment.pageId);
    }
    await markUserDeleted(dbTx, user.id, deletedAt);
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "user.deleted",
      targetUserId: user.id,
      metadata: {
        username: user.username,
        revokedDeviceTokens: revoked.deviceTokens,
        revokedSessions: revoked.sessions,
        deletedPendingDeviceTokens: revoked.pendingDeviceTokens,
        revokedAccountLinks: links.length,
        unassignedPageIds: assignments.map((assignment) => assignment.pageId),
      },
    });
    return {
      ok: true as const,
      revokedDeviceTokens: revoked.deviceTokens,
      revokedSessions: revoked.sessions,
    };
  });
}

/** Restore only a disabled, non-deleted identity. Old credentials stay revoked;
 * a password-change requirement is preserved along with the stored password. */
export async function reactivateUser(
  app: AppContext,
  input: { userId: number },
  audit: AuditContext,
) {
  return withAuditTransaction(app, async (dbTx) => {
    const user = await lockExistingUserById(dbTx, input.userId);
    if (!user.disabledAt) {
      throw new BadRequestError(`User "${user.username}" is not deactivated`);
    }
    await updateUserDisabledAt(dbTx, user.id, null);
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "user.reactivated",
      targetUserId: user.id,
      metadata: { username: user.username },
    });
    return { ok: true as const };
  });
}

/**
 * Self-serve password change: verifies the current password, sets
 * the new one and revokes every session — the caller re-logs-in with the new
 * credential.
 */
export async function changeOwnPassword(
  app: AppContext,
  input: {
    userId: number;
    currentPassword: string;
    newPassword: string;
  },
) {
  const user = await findUserById(app.db, input.userId);
  if (!user || user.deletedAt || user.disabledAt || !user.passwordHash) {
    throw new UnauthorizedError("Invalid current password");
  }
  const isValid = await argon2.verify(user.passwordHash, input.currentPassword);
  if (!isValid) {
    throw new UnauthorizedError("Invalid current password");
  }

  const passwordHash = await argon2.hash(input.newPassword, { type: argon2.argon2id });
  await withAuditTransaction(app, async (dbTx) => {
    const lockedUser = await lockUserForDeviceTokenMutation(dbTx, user.id);
    if (
      !lockedUser
      || lockedUser.disabledAt
      || lockedUser.deletedAt
      || !roleCanUseSession(lockedUser.role)
      || lockedUser.passwordHash !== user.passwordHash
      || lockedUser.deviceTokenEpoch !== user.deviceTokenEpoch
    ) {
      throw new UnauthorizedError("Password authority changed while the request was in flight");
    }
    // See setUserPassword: linearize legacy token issuance with the password
    // boundary, not merely with session lookup at request entry.
    await advanceDeviceTokenEpoch(dbTx, user.id);
    await updateUserPasswordHash(dbTx, user.id, passwordHash);
    const revokedSessions = await revokeAuthSessionsForUser(dbTx, user.id, "password_changed");
    const deletedPendingDeviceTokens = await deletePendingDeviceTokensForUser(dbTx, user.id);
    const revokedAccountLinks = await revokeActiveAccountLinks(dbTx, user.id, "password_set");
    await recordAudit({ db: dbTx }, {
      source: "api",
      actorUserId: user.id,
      eventType: "user.password_changed_self",
      targetUserId: user.id,
      metadata: {
        username: user.username,
        revokedSessions: revokedSessions.length,
        deletedPendingDeviceTokens: deletedPendingDeviceTokens.length,
        revokedAccountLinks: revokedAccountLinks.length,
      },
    });
  });
  return { ok: true as const };
}

export async function assignPageToUser(
  app: AppContext,
  input: {
    userId: number;
    pageLabel: string;
  },
  audit: AuditContext,
) {
  const user = await getExistingUserById(app.db, input.userId);
  assertUserNotDeactivated(user);

  const page = await findPageSummaryByLabel(app.db, input.pageLabel);
  if (!page) {
    throw new NotFoundError(`Page "${input.pageLabel}" not found`);
  }

  // Assignment + audit commit together (review R1-7).
  await withAuditTransaction(app, async (dbTx) => {
    await assignPageToUserTx(app, dbTx, { userId: user.id, page }, audit);
  });
}

/**
 * The transaction-aware core of a page assignment: callers
 * that already hold a transaction — the atomic invite — compose it; the
 * standalone route wraps it. The audit row is the history.
 */
export async function assignPageToUserTx(
  app: Pick<AppContext, "config">,
  dbTx: AppContext["db"],
  input: {
    userId: number;
    page: { id: number; label: string };
  },
  audit: AuditContext,
) {
  const user = await lockExistingUserById(dbTx, input.userId);
  assertUserNotDeactivated(user);
  await assignUserToPage(dbTx, user.id, input.page.id);

  await recordAudit({ db: dbTx }, {
    ...audit,
    eventType: "user.page_assigned",
    targetUserId: user.id,
    platformAccountId: input.page.id,
    metadata: {
      username: user.username,
      pageLabel: input.page.label,
    },
  });
}

export async function unassignPageFromUser(
  app: AppContext,
  input: {
    userId: number;
    pageLabel: string;
  },
  audit: AuditContext,
) {
  const user = await getExistingUserById(app.db, input.userId);

  const page = await findPageSummaryByLabel(app.db, input.pageLabel);
  if (!page) {
    throw new NotFoundError(`Page "${input.pageLabel}" not found`);
  }

  // Unassign + audit commit together (review R1-7).
  await withAuditTransaction(app, async (dbTx) => {
    const lockedUser = await lockExistingUserById(dbTx, user.id);
    assertUserNotDeactivated(lockedUser);
    await unassignUserFromPage(dbTx, user.id, page.id);

    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "user.page_unassigned",
      targetUserId: user.id,
      platformAccountId: page.id,
      metadata: {
        username: lockedUser.username,
        pageLabel: page.label,
      },
    });
  });
}

// Audit B7: the route-level @fastify/rate-limit plugin runs at onRequest where
// the body is not yet parsed, so it can only honestly key on the client IP.
// This registry adds the per-account half: consecutive failures for a username
// earn an escalating lockout regardless of which IPs the attempts come from.
// State is in-memory (one API process) and keyed per AppContext so parallel
// test servers stay isolated; a restart clearing it only resets the backoff.
interface LoginBackoffEntry {
  failures: number;
  lastFailureAt: number;
  lockedUntil: number;
}

export const LOGIN_BACKOFF_FREE_FAILURES = 5;
const LOGIN_BACKOFF_BASE_LOCK_MS = 30_000;
const LOGIN_BACKOFF_MAX_LOCK_MS = 15 * 60_000;
const LOGIN_BACKOFF_FORGET_MS = 30 * 60_000;
const LOGIN_BACKOFF_MAX_TRACKED_ACCOUNTS = 10_000;

const loginBackoffRegistries = new WeakMap<object, Map<string, LoginBackoffEntry>>();

function loginBackoffRegistryFor(app: AppContext): Map<string, LoginBackoffEntry> {
  let registry = loginBackoffRegistries.get(app);
  if (!registry) {
    registry = new Map();
    loginBackoffRegistries.set(app, registry);
  }
  return registry;
}

function loginBackoffKey(username: string): string {
  return username.trim().toLowerCase();
}

// Applies to existing and unknown usernames alike, so the 429 carries no
// username-enumeration signal.
function assertLoginNotBackedOff(app: AppContext, username: string, now: number): void {
  const registry = loginBackoffRegistryFor(app);
  const key = loginBackoffKey(username);
  const entry = registry.get(key);
  if (!entry) {
    return;
  }

  if (now - entry.lastFailureAt >= LOGIN_BACKOFF_FORGET_MS) {
    registry.delete(key);
    return;
  }

  if (entry.lockedUntil > now) {
    throw new TooManyRequestsError("Too many login attempts");
  }
}

function recordLoginFailureForBackoff(app: AppContext, username: string, now: number): void {
  const registry = loginBackoffRegistryFor(app);
  const key = loginBackoffKey(username);
  const previous = registry.get(key);
  const failures = previous && now - previous.lastFailureAt < LOGIN_BACKOFF_FORGET_MS
    ? previous.failures + 1
    : 1;
  const lockMs = failures >= LOGIN_BACKOFF_FREE_FAILURES
    ? Math.min(
      LOGIN_BACKOFF_BASE_LOCK_MS * 2 ** (failures - LOGIN_BACKOFF_FREE_FAILURES),
      LOGIN_BACKOFF_MAX_LOCK_MS,
    )
    : 0;

  // Delete-then-set keeps Map insertion order aligned with recency so the
  // size-cap eviction below drops the stalest usernames first.
  registry.delete(key);
  registry.set(key, { failures, lastFailureAt: now, lockedUntil: now + lockMs });

  if (registry.size <= LOGIN_BACKOFF_MAX_TRACKED_ACCOUNTS) {
    return;
  }

  for (const [trackedKey, entry] of registry) {
    if (now - entry.lastFailureAt >= LOGIN_BACKOFF_FORGET_MS && entry.lockedUntil <= now) {
      registry.delete(trackedKey);
    }
  }

  // Still over the cap means an active spray across many usernames; the
  // per-IP limiter is the primary bound there, so shedding the stalest
  // entries is safe.
  while (registry.size > LOGIN_BACKOFF_MAX_TRACKED_ACCOUNTS) {
    const oldest = registry.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    registry.delete(oldest);
  }
}

function clearLoginBackoff(app: AppContext, username: string): void {
  loginBackoffRegistryFor(app).delete(loginBackoffKey(username));
}

/** The user row as it stands under the credential-mutation lock. */
export type LockedUserRow = NonNullable<Awaited<ReturnType<typeof lockUserForDeviceTokenMutation>>>;

/**
 * The ONE password check for every password-based sign-in
 * (cookie login and device sign-in alike), closing the login race:
 *
 * 1. the shared per-account backoff;
 * 2. lookup (case-insensitive); unknown / deactivated / no password / not
 *    session-capable → dummy verify, backoff, `auth.login_failed`, 401 — the
 *    same answer as a wrong password, no oracle;
 * 3. argon2 verify OUTSIDE the transaction (it is slow; the lock stays short);
 * 4. INSIDE the transaction: `FOR UPDATE` on the user row, then the hash, the
 *    tombstone and the device-token epoch are compared with what was verified.
 *    A reset, a deactivation or a revoke-all that committed while this request
 *    was in flight makes the request 401 — it never mints on stale authority;
 * 5. only then does `run` create the session or token in the SAME transaction.
 */
export async function verifyPasswordAndLockUser<T>(
  app: AppContext,
  input: {
    username: string;
    password: string;
  },
  run: (dbTx: AppContext["db"], user: LockedUserRow) => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const username = normalizeUsername(input.username);
  assertLoginNotBackedOff(app, username, now);

  const user = await findUserByUsername(app.db, username);

  // Deactivated shares the invalid-credentials path: the same
  // 401, dummy verify, and backoff as an unknown username — no oracle.
  if (!user || !roleCanUseSession(user.role) || !user.passwordHash || user.disabledAt || user.deletedAt) {
    // Run a dummy verification so this path takes comparable time to the
    // wrong-password path below, avoiding a username-enumeration timing oracle.
    await argon2.verify(DUMMY_PASSWORD_HASH, input.password).catch(() => false);
    recordLoginFailureForBackoff(app, username, now);
    await recordFailedLoginAuditBestEffort(app, {
      username,
    });
    throw new UnauthorizedError("Invalid username or password");
  }

  const isValid = await argon2.verify(user.passwordHash, input.password);
  if (!isValid) {
    recordLoginFailureForBackoff(app, username, now);
    await recordFailedLoginAuditBestEffort(app, {
      username: user.username,
      targetUserId: user.id,
    });
    throw new UnauthorizedError("Invalid username or password");
  }

  clearLoginBackoff(app, username);

  // Credential row + audit dual-write commit together (review R1-7), and the
  // authority is re-read under the lock: what was verified must still be true.
  return withAuditTransaction(app, async (dbTx) => {
    const locked = await lockUserForDeviceTokenMutation(dbTx, user.id);
    if (
      !locked
      || locked.disabledAt
      || locked.deletedAt
      || !roleCanUseSession(locked.role)
      || locked.passwordHash !== user.passwordHash
      || locked.deviceTokenEpoch !== user.deviceTokenEpoch
    ) {
      // The same wording as a wrong password: which boundary won the race is
      // not the caller's business.
      throw new UnauthorizedError("Invalid username or password");
    }
    return run(dbTx, locked);
  });
}

export async function loginWithPassword(
  app: AppContext,
  input: {
    username: string;
    password: string;
  },
) {
  // Session row + audit dual-write commit together (review R1-7): an audit
  // failure must not leave a usable-but-undisclosed session row behind a 500.
  let sessionToken = "";
  let expiresAt = new Date(0);
  const user = await verifyPasswordAndLockUser(app, input, async (dbTx, locked) => {
    ({ sessionToken, expiresAt } = await createWebSessionTx(app, dbTx, { userId: locked.id }));

    await recordAudit({ db: dbTx }, {
      source: "api",
      actorUserId: locked.id,
      targetUserId: locked.id,
      eventType: "auth.login",
      metadata: { username: locked.username },
    });
    return locked;
  });

  const authenticatedUser = await getAuthenticatedUserById(app, user.id);
  if (!authenticatedUser) {
    throw new UnauthorizedError("Authentication failed");
  }

  return {
    sessionToken,
    expiresAt,
    authMethod: "session" as const,
    user: authenticatedUser,
  };
}

/**
 * A new web session row in the caller's transaction: its token (the cookie's
 * value, returned once, never stored) and expiry, fixed now. A narrow session
 * names the device token it lives by and gets a token of its own form
 * (`NARROW_SESSION_TOKEN_PREFIX`).
 */
export async function createWebSessionTx(
  app: Pick<AppContext, "config">,
  dbTx: AppContext["db"],
  input: { userId: number; narrowDeviceTokenId?: number; openedBy?: "contentops" },
) {
  const sessionToken = input.narrowDeviceTokenId === undefined
    ? randomToken(32)
    : `${NARROW_SESSION_TOKEN_PREFIX}${randomToken(32)}`;
  // Time is sampled after the caller's lock wait.
  const expiresAt = new Date(Date.now() + app.config.sessionTtlDays * 24 * 60 * 60 * 1000);
  const created = await createAuthSession(dbTx, {
    userId: input.userId,
    tokenDigest: sessionTokenDigest(sessionToken),
    expiresAt,
    ...(input.narrowDeviceTokenId === undefined ? {} : { narrowDeviceTokenId: input.narrowDeviceTokenId }),
    ...(input.openedBy === undefined ? {} : { openedBy: input.openedBy }),
  });
  return { sessionToken, expiresAt, sessionId: created.id };
}

/**
 * The session row behind a cookie's value while it can still sign in: not
 * revoked, not expired, and — a narrow one — its device token still alive and
 * still the same person's. Reads only (no touch). Null otherwise.
 */
export async function findLiveSession(app: Pick<AppContext, "db">, sessionToken: string) {
  const session = await findAuthSessionByDigest(app.db, sessionTokenDigest(sessionToken));
  const now = new Date();
  if (!session || session.revokedAt || session.expiresAt <= now) {
    return null;
  }
  const narrowDeviceTokenId = session.narrowDeviceTokenId ?? null;
  // The token's form and the row agree, or it is nobody (belt: the digests already differ).
  if ((narrowDeviceTokenId !== null) !== sessionToken.startsWith(NARROW_SESSION_TOKEN_PREFIX)) {
    return null;
  }
  if (narrowDeviceTokenId !== null) {
    // A narrow session dies with its device token: revoked (by its person, the
    // owner, a password reset, a deactivation) or expired.
    const device = await findDeviceTokenForUser(app.db, { deviceTokenId: narrowDeviceTokenId, userId: session.userId });
    if (!device || device.revokedAt || device.expiresAt <= now) {
      return null;
    }
  }
  return { ...session, narrowDeviceTokenId };
}

/** The live FULL session behind this name's cookie and its person, or null (none, dead, narrow, deactivated). */
export async function liveFullSession(app: AppContext, sessionToken: string | undefined) {
  if (!sessionToken) return null;
  const session = await findLiveSession(app, sessionToken);
  if (!session || session.narrowDeviceTokenId !== null) return null;
  const user = await findUserById(app.db, session.userId);
  if (!user || user.disabledAt || user.deletedAt || !roleCanUseSession(user.role)) return null;
  return { session, user };
}

/** `last_seen_at` is written at most once in this time per session: a screen's burst of reads is one write. */
const SESSION_TOUCH_EVERY_MS = 60_000;

export async function authenticateSessionToken(app: AppContext, sessionToken: string) {
  const session = await findLiveSession(app, sessionToken);
  if (!session) {
    return null;
  }

  const user = await getAuthenticatedUserById(app, session.userId);
  if (!user || !roleCanUseSession(user.role)) {
    return null;
  }

  const now = new Date();
  const notSince = new Date(now.getTime() - SESSION_TOUCH_EVERY_MS);
  if (!session.lastSeenAt || session.lastSeenAt <= notSince) {
    await touchAuthSession(app.db, session.id, { now, notSince });
  }

  const sandbox = await principalSandboxOf(app, user);
  return {
    authMethod: "session" as const,
    ...(session.narrowDeviceTokenId === null ? { user } : { ...withoutPassword(user), narrowDeviceTokenId: session.narrowDeviceTokenId }),
    assignedPageIds: await pageScopeOfLogin(app, user),
    authSessionId: session.id,
    ...(sandbox === undefined ? {} : { sandbox }),
  } satisfies AuthPrincipal;
}

/**
 * The principal of a full session known by its id — the session behind another service's sign-in grant
 * (signin-handoff.ts `principalOfServerGrant`): the same person, page scope and realm as a cookie of that session
 * would be. Null for a narrow, revoked or expired session, or a user who may not hold one.
 */
export async function authenticateSessionById(app: AppContext, sessionId: number, userId: number) {
  const session = await findHandoffSession(app.db, sessionId);
  if (!session || session.userId !== userId || session.revokedAt || session.expiresAt <= new Date() || session.narrowDeviceTokenId !== null) {
    return null;
  }
  const user = await getAuthenticatedUserById(app, userId);
  if (!user || !roleCanUseSession(user.role)) {
    return null;
  }
  const sandbox = await principalSandboxOf(app, user);
  return {
    authMethod: "session" as const,
    user,
    assignedPageIds: await pageScopeOfLogin(app, user),
    authSessionId: sessionId,
    ...(sandbox === undefined ? {} : { sandbox }),
  } satisfies AuthPrincipal;
}

/**
 * The principal of a living login as a full session of theirs would be (the same page scope and realm), with no
 * session behind it: an agent acting on that person's word with the request named (custom-orders/agent.ts, the board's
 * steps «со слов»), where the board's own rules read it as that person — the agent never gets more than they have.
 * Null — no such living login, or one that may not hold a session.
 */
export async function principalOfLogin(app: AppContext, userId: number, options?: { requireActivated: boolean }) {
  const user = await getAuthenticatedUserById(app, userId, options?.requireActivated);
  if (!user || !roleCanUseSession(user.role)) {
    return null;
  }
  const sandbox = await principalSandboxOf(app, user);
  return {
    authMethod: "session" as const,
    user,
    assignedPageIds: await pageScopeOfLogin(app, user),
    ...(sandbox === undefined ? {} : { sandbox }),
  } satisfies AuthPrincipal;
}

/**
 * Who a cookie's session is, for a check that must not write (nginx's
 * `auth_request` on every request of a name): a live FULL session's user, or
 * null. A narrow session is null here: it opens the team's place alone.
 */
export async function readSessionIdentity(app: AppContext, sessionToken: string) {
  const live = await liveFullSession(app, sessionToken);
  return live === null
    ? null
    : { sessionId: live.session.id, expiresAt: live.session.expiresAt, user: { id: live.user.id, username: live.user.username, role: live.user.role } };
}

/** The fixed expiry of an active live owner's full session, or null.
 *  An open screen repeats this read without refreshing the session. */
export async function ownerSessionExpiry(app: AppContext, sessionToken: string): Promise<Date | null> {
  const live = await liveFullSession(app, sessionToken);
  if (live === null || live.user.role !== "owner") return null;
  if (await isTestUser(app.db, live.user.id)) return null;
  return live.session.expiresAt;
}

export async function logoutSessionToken(app: AppContext, sessionToken: string) {
  // One session row behind every name it was planted on (signin-handoff.ts):
  // revoking it signs the browser out of all of them at once.
  const session = await findAuthSessionByDigest(app.db, sessionTokenDigest(sessionToken));
  if (!session || session.revokedAt) {
    return false;
  }

  // Revoke + audit commit together (review R1-7).
  await withAuditTransaction(app, async (dbTx) => {
    await revokeAuthSession(dbTx, session.id, "logout");
    await recordAudit({ db: dbTx }, {
      source: "api",
      actorUserId: session.userId,
      targetUserId: session.userId,
      eventType: "auth.logout",
    });
  });

  return true;
}

/**
 * THE BOUNDARY of a sign-in without a password (the extension's token and the Workboard session opened from it): an
 * owner acts as a chatter there, so no check of the owner's role anywhere opens the console, other people's money or a
 * decision to it. It still opens every page of its realm, as the extension always worked. Any other role is as it is.
 * Beside it stand `requireDashboardUser` and `passwordOnlyRefusal`.
 */
function withoutPassword(user: AuthenticatedUser): { user: AuthenticatedUser; everyPage?: true } {
  return user.role === "owner" ? { user: { ...user, role: "chatter" }, everyPage: true } : { user };
}

/** What a session opened without a password is told where the password is asked for: a plain 403 with no `reason`. */
export const PASSWORD_REQUIRED_MESSAGE = "This sign-in opens only the team's place";

/** The refusal of an operation that asks for the password (PASSWORD_ONLY_OPERATIONS), or null. A token never reaches one: they take a cookie. */
export function passwordOnlyRefusal(routeKey: string, principal: AuthPrincipal | null | undefined): ForbiddenError | null {
  if (!principal || principal.kind !== undefined || principal.narrowDeviceTokenId === undefined) return null;
  return (PASSWORD_ONLY_OPERATIONS as readonly string[]).includes(routeKey) ? new ForbiddenError(PASSWORD_REQUIRED_MESSAGE) : null;
}

export function canAccessPage(principal: AuthPrincipal, pageId: number) {
  // The agent branch comes FIRST and returns: an agent key is granted exactly
  // the pages it was issued for, and the owner short-circuit below must stay
  // unreachable for it (the key's creator is the owner).
  if (isAgentPrincipal(principal)) {
    return principal.pageIds.includes(pageId);
  }
  // The owner's agent door reads no page itself: its operations run as the owner's principal (owner-agent-door.ts).
  if (isOwnerAgentPrincipal(principal)) {
    return false;
  }

  if (principal.user.role === "owner" || principal.everyPage === true) {
    // The wall of the test realm (sandbox/realm.ts): a live owner never opens a test page, a test owner only those.
    return ownerCanAccessPage(principal, pageId);
  }

  return principal.assignedPageIds.includes(pageId);
}

export function requireDashboardUser(
  principal: AuthPrincipal,
): asserts principal is HumanAuthPrincipal {
  if (principal.authMethod !== "session") {
    throw new ForbiddenError("Dashboard routes require a cookie session");
  }
  // A session without a password opens the team's place alone: no owner or
  // team route, screen, stream or document, a team lead's neither.
  if (principal.narrowDeviceTokenId !== undefined) {
    throw new ForbiddenError(PASSWORD_REQUIRED_MESSAGE);
  }
  if (!roleCanUseDashboard(principal.user.role)) {
    throw new ForbiddenError("This role cannot access dashboard routes");
  }
}

/**
 * Any live cookie session, any human role (self-serve auth surface). Asserts
 * rather than returns, so the narrowed `principal.authSessionId` is available to
 * the caller and an agent key cannot reach the body at all.
 */
export function requireSessionUser(
  principal: AuthPrincipal,
): asserts principal is HumanAuthPrincipal & { authSessionId: number } {
  if (principal.authMethod !== "session" || principal.authSessionId === undefined) {
    throw new ForbiddenError("This route requires a cookie session");
  }
}

export function requireOwner(principal: AuthPrincipal): asserts principal is HumanAuthPrincipal {
  requireDashboardUser(principal);
  if (principal.user.role !== "owner") {
    throw new ForbiddenError("Owner access required");
  }
}

/** For resources outside the sandbox owner's operation table, including raw screen upgrades. */
export function requireLiveOwner(principal: AuthPrincipal): asserts principal is HumanAuthPrincipal {
  requireOwner(principal);
  if (realmOf(principal) === "test") {
    throw new ForbiddenError("Этого в тестовой команде нет");
  }
}

/** Policy kind `apiKey` (the NAME is kept, the credential is retired):
 * the one bearer a person can hold is a device token. */
export function requireApiKeyUser(
  principal: AuthPrincipal,
): asserts principal is HumanAuthPrincipal {
  if (principal.authMethod !== "device_token") {
    throw new ForbiddenError("Bearer credential required");
  }
}

export function requireDeviceTokenUser(principal: AuthPrincipal) {
  if (principal.authMethod !== "device_token" || principal.deviceTokenId === undefined) {
    throw new ForbiddenError("Device-token bearer required");
  }
  return principal.deviceTokenId;
}

/**
 * Chatter-read-scope fix: raw revenue/transaction reads are a
 * dashboard-session-role surface (owner/team_lead) — a leaked chatter bearer
 * key must not read a page's ledger, so anything else gets a 403. Agent keys
 * are refused outright. Callers keep their canAccessPage page-scope check on
 * top; this narrows role scope only.
 */
export function enforceRevenueRouteRoleScope(principal: AuthPrincipal) {
  requireHumanPrincipal(principal);
  requireDashboardUser(principal);
}

// --- Device tokens ---

export const DEVICE_TOKEN_PREFIX = "agency_hub_device_";
export const DEVICE_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** Sliding refresh never extends past creation + this hard cap. */
const DEVICE_TOKEN_MAX_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
/** Refresh writes are throttled: bump only when it gains at least a day. */
const DEVICE_TOKEN_REFRESH_GRANULARITY_MS = 24 * 60 * 60 * 1000;
/** `last_used_at` is written once a minute at most: a client's every request
 * authenticates, and what reads the stamp (the «вход … назад» labels, the
 * fleet's 14-day freshness) counts in minutes and days. */
const DEVICE_TOKEN_USE_GRANULARITY_MS = 60 * 1000;

/** Why a presented bearer was refused, when that is safe to
 * say. Only a device token that MATCHED a row carries a reason. */
export interface AuthFailure {
  reason: AuthFailureReason;
}

export type DeviceTokenAuthResult =
  | { principal: HumanAuthPrincipal; failure: null }
  | { principal: null; failure: AuthFailure | null };

/** x-client-version as the device-token lane records it: a short trimmed
 * string or nothing (the same bounds client-versions.ts logs under). */
export function normalizeClientVersionHeader(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const version = value.trim();
  return version.length > 0 && version.length <= 64 ? version : null;
}

export async function authenticateDeviceToken(
  app: AppContext,
  deviceToken: string,
  options?: { clientVersion?: string | null },
): Promise<DeviceTokenAuthResult> {
  const record = await findDeviceTokenByDigest(app.db, sha256Hex(deviceToken));
  const now = new Date();
  if (!record) {
    // Unknown digest: no reason — a reason here would be an enumeration oracle.
    return { principal: null, failure: null };
  }
  if (record.revokedAt) {
    return { principal: null, failure: { reason: "token_revoked" } };
  }
  if (record.expiresAt <= now) {
    return { principal: null, failure: { reason: "token_expired" } };
  }

  // chat-extension H-3: a profile this build does not know (a later hub's,
  // seen after a rollback) must never authenticate as a FULL token. Refused
  // without a reason, so the client keeps its sign-in.
  if (record.clientProfile !== null && !isClientTokenProfile(record.clientProfile)) {
    return { principal: null, failure: null };
  }

  const user = await getAuthenticatedUserById(app, record.userId);
  if (!user || !roleCanUseSession(user.role)) {
    // Unreachable by design (deactivation revokes every token); if a row ever
    // survives, fail closed without a reason.
    return { principal: null, failure: null };
  }

  // Sliding expiry: each (throttled) use extends the token up to the hard cap;
  // an idle device dies at expires_at. The client version rides the same
  // statement (Р7): one write per request at most, never a second — and none
  // while the stamp is under a minute old and nothing else changes (a write
  // per request was 0.7 commits a second on production, 2026-11-10).
  const cap = new Date(record.createdAt.getTime() + DEVICE_TOKEN_MAX_LIFETIME_MS);
  const slid = new Date(Math.min(now.getTime() + DEVICE_TOKEN_TTL_MS, cap.getTime()));
  const worthBumping = slid.getTime() - record.expiresAt.getTime() >= DEVICE_TOKEN_REFRESH_GRANULARITY_MS;
  const clientVersion = options?.clientVersion ?? null;
  const versionChanged = clientVersion !== null && clientVersion !== record.lastClientVersion;
  const stampDue = record.lastUsedAt === null
    || now.getTime() - record.lastUsedAt.getTime() >= DEVICE_TOKEN_USE_GRANULARITY_MS;
  if (stampDue || worthBumping || versionChanged) {
    await updateDeviceTokenUse(app.db, record.id, {
      lastUsedAt: now,
      ...(worthBumping ? { expiresAt: slid } : {}),
      ...(versionChanged ? { lastClientVersion: clientVersion } : {}),
    });
  }

  const sandbox = await principalSandboxOf(app, user);
  return {
    principal: {
      authMethod: "device_token" as const,
      ...(isClientTokenProfile(record.clientProfile) ? { ...withoutPassword(user), clientProfile: record.clientProfile } : { user }),
      assignedPageIds: await pageScopeOfLogin(app, user),
      deviceTokenId: record.id,
      ...(sandbox === undefined ? {} : { sandbox }),
    },
    failure: null,
  };
}

// --- Agent Read Plane keys (agent-read slice 0b) ---

/** Distinct prefix: an agent key is never mistaken for a human credential. */
export const AGENT_KEY_TOKEN_PREFIX = "agency_hub_agent_";

/**
 * Authenticates an agent key into the `user`-less agent principal.
 *
 * Revoked and expired keys are refused by `recordAgentKeyUse` itself: its WHERE
 * clause carries the `revoked_at is null and expires_at > now` guard, so a dead
 * key matches nothing, gets neither a fresh `last_used_at` nor a resurrected
 * expiry, and returns null here. The lookup before it exists only so an unknown
 * digest and a dead key are the same non-answer; nothing about the row is
 * revealed either way.
 */
export async function authenticateAgentKey(app: AppContext, agentKeyToken: string): Promise<AgentAuthPrincipal | OwnerAgentPrincipal | null> {
  const record = await findAgentKeyByDigest(app.db, sha256Hex(agentKeyToken));
  if (!record) {
    return null;
  }

  if (record.capabilities.includes(OWNER_AGENT_CAPABILITY)) {
    const owner = await ownerAgentPrincipalOf(app, record);
    if (owner === null) return null;
    return await recordAgentKeyUse(app.db, { id: record.id }) ? owner : null;
  }
  if (!(await recordAgentKeyUse(app.db, { id: record.id }))) return null;

  const testPages = record.pageIds.length === 0 ? [] : await listTestPageIds(app.db);
  const test = testPages.length > 0 && record.pageIds.every((pageId) => testPages.includes(pageId));
  return {
    kind: "agent" as const,
    authMethod: "agent_key" as const,
    agentKeyId: record.id,
    keyName: record.name,
    capabilities: record.capabilities,
    pageIds: record.pageIds,
    ...(test ? { sandbox: { test: true as const } } : {}),
  } satisfies AgentAuthPrincipal;
}

/**
 * An `act:owner` key as its principal: only while the login it acts as is an active owner of the LIVE realm — not
 * disabled, not deleted, not the test team's owner (0414). Anything else is no principal at all (401): the key is dead
 * while its owner is. Read on every request, nothing cached.
 */
async function ownerAgentPrincipalOf(
  app: AppContext,
  record: { id: number; name: string; capabilities: readonly string[]; pageIds: readonly number[]; actsAsUserId: number | null },
): Promise<OwnerAgentPrincipal | null> {
  if (record.actsAsUserId === null || record.capabilities.length !== 1 || record.pageIds.length !== 0) {
    return null;
  }
  const owner = await findUserById(app.db, record.actsAsUserId);
  if (!owner || owner.role !== "owner" || owner.disabledAt !== null || owner.deletedAt !== null) {
    return null;
  }
  if (await isTestUser(app.db, owner.id)) {
    return null;
  }
  return {
    kind: "owner_agent",
    authMethod: "owner_agent_key",
    agentKeyId: record.id,
    keyName: record.name,
    ownerUserId: owner.id,
    actsAsUserId: owner.id,
  };
}

export interface BearerAuthResult {
  principal: AuthPrincipal | null;
  /** Set only by the device-token lane. */
  failure: AuthFailure | null;
}

/** Prefix-discriminated bearer authentication with the structured refusal:
 * device token or agent key. The request layer memoizes both halves.
 *
 * There is no longer a fallback branch. A bearer whose prefix
 * matches neither lane is nobody — the api-key lane that used to catch every
 * unknown string is gone, and an unrecognized credential now fails closed with
 * no database lookup and no reason (an enumeration oracle would be the only
 * thing a reason could buy here). */
export async function authenticateBearerCredential(
  app: AppContext,
  token: string,
  options?: { clientVersion?: string | null },
): Promise<BearerAuthResult> {
  if (token.startsWith(DEVICE_TOKEN_PREFIX)) {
    return authenticateDeviceToken(app, token, options);
  }
  if (token.startsWith(AGENT_KEY_TOKEN_PREFIX)) {
    return { principal: await authenticateAgentKey(app, token), failure: null };
  }
  return { principal: null, failure: null };
}

export async function listDeviceTokensForUserId(app: AppContext, userId: number) {
  const user = await getExistingUserById(app.db, userId);
  const tokens = await listDeviceTokensForUser(app.db, user.id);
  return tokens.map((token) => deviceTokenResponse(token));
}

function deviceTokenResponse(token: Awaited<ReturnType<typeof listDeviceTokensForUser>>[number]) {
  return {
    id: token.id,
    label: token.label,
    keyPrefix: token.keyPrefix,
    // Kept in the response for tabs opened before the harvest lane's removal:
    // their schema still requires it. Nothing reads it any more.
    harvestMachineId: token.harvestMachineId ?? null,
    isActive: token.revokedAt === null && token.expiresAt > new Date(),
    expiresAt: token.expiresAt.toISOString(),
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    lastClientVersion: token.lastClientVersion ?? null,
    createdAt: token.createdAt.toISOString(),
    revokedAt: token.revokedAt?.toISOString() ?? null,
    revokedReason: token.revokedReason ?? null,
  };
}

export async function revokeCurrentDeviceToken(
  app: AppContext,
  principal: AuthPrincipal,
  audit: AuditContext,
) {
  requireHumanPrincipal(principal);
  const deviceTokenId = requireDeviceTokenUser(principal);
  await withAuditTransaction(app, async (dbTx) => {
    await lockExistingUserById(dbTx, principal.user.id);
    const revoked = await revokeDeviceTokenById(dbTx, {
      deviceTokenId,
      userId: principal.user.id,
      reason: "self_revoked",
    });
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "device_token.self_revoked",
      targetUserId: principal.user.id,
      metadata: {
        username: principal.user.username,
        deviceTokenId,
        changed: revoked !== null,
      },
    });
  });
  return { revoked: true as const };
}

export async function revokeDeviceTokensForUserId(
  app: AppContext,
  input: { userId: number },
  audit: AuditContext,
) {
  // Revoke + audit commit together (review R1-7).
  const revoked = await withAuditTransaction(app, async (dbTx) => {
    const user = await lockExistingUserById(dbTx, input.userId);
    await advanceDeviceTokenEpoch(dbTx, user.id);
    const revokedTokens = await revokeDeviceTokensForUser(dbTx, user.id, "revoked");
    const deletedPendingDeviceTokens = await deletePendingDeviceTokensForUser(dbTx, user.id);
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "device_token.revoked",
      targetUserId: user.id,
      metadata: {
        username: user.username,
        revokedCount: revokedTokens.length,
        deletedPendingDeviceTokens: deletedPendingDeviceTokens.length,
      },
    });
    return revokedTokens;
  });
  return { revokedCount: revoked.length };
}

// --- Password-based device sign-in and the revocation ladder ---

/** Static device-token issuance policy shared by the cookie and password lanes. */
function mintDeviceTokenMaterial() {
  const tokenBody = randomToken(24);
  return {
    rawToken: `${DEVICE_TOKEN_PREFIX}${tokenBody}`,
    keyPrefix: `${DEVICE_TOKEN_PREFIX}${tokenBody.slice(0, KEY_PREFIX_DISPLAY_LENGTH)}`,
  };
}

export interface IssuedDeviceCredential {
  mode: "active";
  token: string;
  id: number;
  label: string;
  keyPrefix: string;
  expiresAt: Date;
  /** chat-extension H-3: the profile the token is bound to; null = a full token. */
  clientProfile: ClientTokenProfile | null;
}

/**
 * Р2: the single client sign-in — username + password → a device token,
 * with no cookie session anywhere. Rides the §4.3 core, so a reset
 * that commits mid-request wins and the request answers 401.
 */
export async function issueDeviceTokenWithPassword(
  app: AppContext,
  input: {
    username: string;
    password: string;
    label: string;
    clientVersion: string | null;
    /** chat-extension H-3: a narrow token's profile; null = a full token. */
    clientProfile?: ClientTokenProfile | null;
  },
): Promise<IssuedDeviceCredential> {
  const clientProfile = input.clientProfile ?? null;
  const material = mintDeviceTokenMaterial();
  return verifyPasswordAndLockUser(app, input, async (dbTx, user) => {
    // A content manager's login has no extension and no desktop client: ContentOps alone (products plan §4.1).
    if (user.role === "content_manager") {
      throw new ForbiddenError("У контент-менеджера нет входа в расширение: его рабочее место в ContentOps.");
    }
    // Time is sampled after the lock wait.
    const expiresAt = new Date(Date.now() + DEVICE_TOKEN_TTL_MS);
    const created = await createDeviceToken(dbTx, {
      userId: user.id,
      label: input.label,
      tokenDigest: sha256Hex(material.rawToken),
      keyPrefix: material.keyPrefix,
      expiresAt,
      lastClientVersion: input.clientVersion,
      clientProfile,
    });
    await recordAudit({ db: dbTx }, {
      source: "api",
      actorUserId: user.id,
      targetUserId: user.id,
      eventType: "device_token.issued",
      metadata: {
        username: user.username,
        label: input.label,
        keyPrefix: material.keyPrefix,
        via: "password",
        clientVersion: input.clientVersion,
        // Only a narrow token adds the key: a full token's audit row is unchanged.
        ...(clientProfile !== null ? { clientProfile } : {}),
      },
    });
    return {
      mode: "active",
      token: material.rawToken,
      id: created.id,
      label: created.label,
      keyPrefix: material.keyPrefix,
      expiresAt,
      clientProfile,
    };
  });
}

/**
 * §4.4 "Завершить все входы" inside a transaction that already holds the user
 * lock: device tokens, reservations, sessions, epoch. Shared by the owner
 * action, the CLI password reset and the link-based reset.
 */
export async function terminateAccessTx(
  dbTx: AppContext["db"],
  user: { id: number },
  reason: string,
) {
  await advanceDeviceTokenEpoch(dbTx, user.id);
  const deviceTokens = await revokeDeviceTokensForUser(dbTx, user.id, reason);
  const pending = await deletePendingDeviceTokensForUser(dbTx, user.id);
  const sessions = await revokeAuthSessionsForUser(dbTx, user.id, reason);
  return {
    deviceTokens: deviceTokens.length,
    pendingDeviceTokens: pending.length,
    sessions: sessions.length,
  };
}

/** Owner action "Завершить все входы" (§4.4): every credential and every
 * active link, epoch advanced. The password stays; the account stays enabled. */
export async function terminateAllAccess(
  app: AppContext,
  input: { userId: number },
  audit: AuditContext,
) {

  return withAuditTransaction(app, async (dbTx) => {
    const user = await lockExistingUserById(dbTx, input.userId);
    if (user.role === "owner") {
      throw new BadRequestError("Owner sign-ins cannot be terminated this way");
    }
    const terminated = await terminateAccessTx(dbTx, user, "access_terminated");
    const links = await revokeActiveAccountLinks(dbTx, user.id, "access_terminated");
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "user.access_terminated",
      targetUserId: user.id,
      metadata: {
        username: user.username,
        revokedDeviceTokens: terminated.deviceTokens,
        deletedPendingDeviceTokens: terminated.pendingDeviceTokens,
        revokedSessions: terminated.sessions,
        revokedAccountLinks: links.length,
      },
    });
    return {
      deviceTokens: terminated.deviceTokens,
      sessions: terminated.sessions,
      links: links.length,
    };
  });
}

/** Owner action "Отозвать вход" (§4.4): exactly one device token. */
export async function revokeDeviceTokenForUserId(
  app: AppContext,
  input: { userId: number; deviceTokenId: number },
  audit: AuditContext,
) {
  return withAuditTransaction(app, async (dbTx) => {
    const user = await lockExistingUserById(dbTx, input.userId);
    const token = await findDeviceTokenForUser(dbTx, {
      deviceTokenId: input.deviceTokenId,
      userId: user.id,
    });
    if (!token) {
      throw new NotFoundError(`Device ${input.deviceTokenId} not found for "${input.userId}"`);
    }
    const revoked = await revokeDeviceTokenById(dbTx, {
      deviceTokenId: token.id,
      userId: user.id,
      reason: "revoked_by_owner",
    });
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "device_token.revoked_by_owner",
      targetUserId: user.id,
      metadata: {
        username: user.username,
        deviceTokenId: token.id,
        label: token.label,
        changed: revoked !== null,
      },
    });
    return { revoked: true as const };
  });
}

function ownDeviceResponse(token: Awaited<ReturnType<typeof listActiveDeviceTokensForUser>>[number]) {
  return {
    id: token.id,
    label: token.label,
    keyPrefix: token.keyPrefix,
    lastClientVersion: token.lastClientVersion ?? null,
    expiresAt: token.expiresAt.toISOString(),
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    createdAt: token.createdAt.toISOString(),
  };
}

/** Cabinet: the caller's live devices. Revoked and expired rows stay in the
 * owner's list; the person sees only what can still sign in. */
export async function listOwnDevices(app: AppContext, principal: AuthPrincipal) {
  requireSessionUser(principal);
  const tokens = await listActiveDeviceTokensForUser(app.db, principal.user.id, new Date());
  return tokens.map((token) => ownDeviceResponse(token));
}

/** Cabinet "Выйти с этого устройства": one of the caller's own device tokens.
 * A device that is not the caller's is 404 — never 403, which would confirm
 * the id exists. */
export async function revokeOwnDevice(
  app: AppContext,
  principal: AuthPrincipal,
  input: { deviceId: number },
  audit: AuditContext,
) {
  requireSessionUser(principal);
  const userId = principal.user.id;
  return withAuditTransaction(app, async (dbTx) => {
    await lockExistingUserById(dbTx, userId);
    const token = await findDeviceTokenForUser(dbTx, { deviceTokenId: input.deviceId, userId });
    if (!token) {
      throw new NotFoundError("Device not found");
    }
    const revoked = await revokeDeviceTokenById(dbTx, {
      deviceTokenId: token.id,
      userId,
      reason: "self_revoked",
    });
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "device_token.self_revoked",
      targetUserId: userId,
      metadata: {
        username: principal.user.username,
        deviceTokenId: token.id,
        label: token.label,
        changed: revoked !== null,
      },
    });
    return { revoked: true as const };
  });
}

/** Cabinet "Выйти на всех устройствах" (§4.4 self): every device token and
 * reservation, every session EXCEPT the one making the request, epoch++. */
export async function revokeAllOwnDevices(
  app: AppContext,
  principal: AuthPrincipal,
  audit: AuditContext,
) {
  requireSessionUser(principal);
  const userId = principal.user.id;
  const keepSessionId = principal.authSessionId;
  return withAuditTransaction(app, async (dbTx) => {
    await lockExistingUserById(dbTx, userId);
    await advanceDeviceTokenEpoch(dbTx, userId);
    const deviceTokens = await revokeDeviceTokensForUser(dbTx, userId, "self_revoked_all");
    const pending = await deletePendingDeviceTokensForUser(dbTx, userId);
    const sessions = await revokeAuthSessionsForUserExcept(dbTx, {
      userId,
      keepSessionId,
      revokedReason: "self_revoked_all",
    });
    await recordAudit({ db: dbTx }, {
      ...audit,
      eventType: "auth.devices_revoked_all",
      targetUserId: userId,
      metadata: {
        username: principal.user.username,
        revokedDeviceTokens: deviceTokens.length,
        deletedPendingDeviceTokens: pending.length,
        revokedSessions: sessions.length,
        keptSessionId: keepSessionId,
      },
    });
    return { deviceTokens: deviceTokens.length, sessions: sessions.length };
  });
}

