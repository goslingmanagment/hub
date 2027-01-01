import { z } from "zod";
import type { ContactBody, FanPulseDateBody, FanPulseHistory } from "@agency_hub_core/contracts";
import {
  listPulsePages, pulseConversation, pulseFanChat, readDmLiveAhead, saveContact, savePulseDate, visibleContact, type ContactWrite, type PulsePage,
} from "@agency_hub_core/db";
import {
  FAN_PULSE_QUEUES, millsToNumber, PULSE_PAGE_SIZE,
  type WbPulsePosition,
} from "@agency_hub_core/shared";
import type { AppContext } from "../bootstrap.ts";
import { wbRuleHash } from "../workboard/rule-hashes.ts";
import type { AuthPrincipal } from "./auth.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import { requireSessionUser } from "./auth.ts";
import { ledPagesFor } from "./teams.ts";
import { reactivationAccess } from "./fan-sources.ts";
import { decodeSignedCursor, encodeSignedCursor, SignedCursorInvalidError, signedCursorKeyRing, type SignedCursorSpec } from "./signed-cursor.ts";

/** The working pages of the viewer: what every read below may touch, decided before an analytics slot is taken. */
async function pulseScopeFor(app: AppContext, principal: AuthPrincipal) {
  const { scope, user } = await reactivationAccess(app, principal);
  const pages = await listPulsePages(app.db, scope);
  return { user, pages, related: pages.map((p) => p.id) };
}

/** No binding-only grants and no browser-supplied scope. Do this before taking an analytics slot. */
export async function pulsePageFor(app: AppContext, principal: AuthPrincipal, label: string) {
  const { user, pages, related } = await pulseScopeFor(app, principal);
  const page = pages.find((candidate) => candidate.pageLabel === label);
  if (!page) throw new NotFoundError("No such page");
  return { page, user, related };
}

export async function setPulseDate(app: AppContext, principal: AuthPrincipal, label: string, member: number, input: FanPulseDateBody) {
  const { page, user } = await pulsePageFor(app, principal, label);
  if (input.schedule && Date.parse(input.schedule.day + "T00:00:00+03:00") <= Date.now()) {
    throw new BadRequestError("Choose a future Moscow day");
  }
  const updated = await savePulseDate(app.db, page.id, member, user, input);
  if (!updated) throw new ConflictError("Refresh the chat and check its current review date");
  return updated;
}

export async function writeFanContact(app: AppContext, principal: AuthPrincipal, label: string, member: number, input: ContactBody) {
  requireSessionUser(principal);
  const { page, user } = await pulsePageFor(app, principal, label);
  const manager = principal.user.role === "owner" || (await ledPagesFor(app, principal)).includes(page.id);
  const { change, ...basis } = input;
  const now = new Date();
  const write: ContactWrite = { ...basis, slot: change.slot };
  switch (change.slot) {
    case "holder": write.to = change.to === "me" ? user : change.to; break;
    case "seen": Object.assign(write, change); break;
    case "remind": write.day = change.day; break;
    case "boundary": if (change.rule) Object.assign(write, change.rule); break;
    default: if (change.note) Object.assign(write, change.note);
  }
  if ((write.slot === "remind" || write.slot === "boundary") && write.day && Date.parse(write.day + "T00:00:00+03:00") <= now.getTime()) {
    throw new BadRequestError("Choose a future Moscow day");
  }
  const changed = await app.db.transaction(async (tx) => {
    const live = page.platform === "fansly" ? await readDmLiveAhead(tx, page.id, { conversations: [write.conversation] }) : undefined;
    return saveContact(tx, page, member, user, manager, { asOf: now, live }, write);
  });
  if (!changed) throw new ConflictError("Check the conversation, assignment and source again");
  return changed;
}

// ── A queue in parts ──

const PULSE_PAGE_MAX = 200;

const position = z.object({
  /** The walk's clock, unix ms: every part is worked out for the moment the first one was. */
  asOf: z.number().int().positive(),
  /** The last row served. */
  after: z.object({ priority: z.number().int(), recent: z.number().int(), grossMills: z.number().int(), member: z.number().int().positive() }).strict(),
}).strict() satisfies z.ZodType<WbPulsePosition>;
const CURSOR: SignedCursorSpec<WbPulsePosition> = { domain: "agency-hub:fan-pulse-cursor:v5", state: position, ttlMs: 10 * 60_000 };

export interface PulsePartQuery { queue?: string | undefined; limit?: number | undefined; cursor?: string | undefined }

/**
 * What part of a queue is asked for: `from` — the opened cursor. The cursor is the viewer's own: it is good for this login,
 * page, set of accessible pages, queue and size, and for ten minutes.
 */
export function pulseWalk(app: Pick<AppContext, "config">, page: Pick<PulsePage, "id">, viewer: { user: number; related: readonly number[] }, query: PulsePartQuery) {
  const { limit = PULSE_PAGE_SIZE } = query;
  const queue = FAN_PULSE_QUEUES.find((name) => name === (query.queue ?? "all"));
  if (!queue) throw new BadRequestError("No such queue");
  if (!Number.isInteger(limit) || limit < 1 || limit > PULSE_PAGE_MAX) throw new BadRequestError(`limit is 1 to ${PULSE_PAGE_MAX}`);
  const scope = { user: viewer.user, page: page.id, related: [...viewer.related].sort((a, b) => a - b).join(","), queue, limit };
  const ring = signedCursorKeyRing(app.config);
  const open = (cursor: string): WbPulsePosition => {
    try {
      return decodeSignedCursor(CURSOR, cursor, { scope, now: new Date() }, ring);
    } catch (error) {
      if (error instanceof SignedCursorInvalidError) throw new BadRequestError("Start the list again", { reason: "cursor_invalid" });
      throw error;
    }
  };
  return {
    queue, limit, from: query.cursor === undefined ? undefined : open(query.cursor), open,
    sign: (position: WbPulsePosition) => encodeSignedCursor(CURSOR, { scope, now: new Date(), state: position }, ring),
  };
}

/** A page of a fan's conversation: the archive's lines and, on Fansly, the socket's ahead of it, as the fan's row has them. */
export async function pulseHistory(app: AppContext, page: PulsePage, member: number,
  { before, showDeleted = false, focus, contact = false }: { before?: string | undefined; showDeleted?: boolean; focus?: string | undefined; contact?: boolean } = {}): Promise<FanPulseHistory> {
  const now = new Date();
  const result = await app.db.transaction(async (tx) => {
    const fan = contact ? await visibleContact(tx, page.id, member, now) : await pulseFanChat(tx, page.id, member, now);
    if (!fan) throw new NotFoundError("No such conversation");
    // On every page: a deletion may be of any line, and OnlyFans has no socket's messages of its own.
    const live = page.platform === "fansly" ? await readDmLiveAhead(tx, page.id, { conversations: [fan.conversation], showDeleted }) : undefined;
    return pulseConversation(tx, page.id, page.platform, fan, { asOf: now, live }, { before, burstRule: wbRuleHash("burst"), showDeleted: !contact && showDeleted, contact, focus });
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
  if (focus !== undefined && !result.rows.some((line) => line.ref === focus && !line.deleted && line.kind !== "pending")) {
    throw new NotFoundError("No current message here");
  }
  return {
    member, before: result.before, asOf: now.toISOString(),
    messages: result.rows.map(({ id, at, kind, deleted, sender, text, media, price, ref, stamp, activity }) => ({
      ...(contact && !deleted && kind !== "pending" && { ref, ...(activity && { activity }),
        ...(stamp && !activity && (kind === "fan" || kind === "us") && { source: { ref, stamp } }) }),
      id, kind: deleted ? "deleted" : kind, sender, text, media, at: new Date(at).toISOString(), priceMills: price === null ? null : millsToNumber(price),
      ...(deleted && kind !== "deleted" && kind !== "pending" && { originalKind: kind }),
    })),
  };
}
