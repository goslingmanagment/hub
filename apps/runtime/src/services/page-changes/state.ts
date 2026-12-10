// What Hub knows of a page's face (page management): its last reads, as the projections keep them — the profile's
// versions (name, bio, pins), the settings' versions (the display name's input, the profile tags), the walls, the
// tiers, the automated messages. A change is prepared against this (its `before`); the page's actor reads the page
// again right before every write and stops a change whose page moved meanwhile.

import { sql } from "drizzle-orm";

import type { Database } from "@agency_hub_core/db";

type Row = Record<string, unknown>;

export interface ManagedTier {
  id: string;
  name: string | null;
  color: string | null;
  pos: number | null;
  benefits: string[];
  active: boolean;
  promos: boolean;
}

export interface ManagedRule {
  id: string;
  triggerType: number | null;
  tierId: string | null;
  delayMs: number | null;
  cooldownMs: number | null;
  content: string | null;
  attachments: number;
}

export interface ManagedWall {
  id: string;
  name: string | null;
  pos: number | null;
  hidden: boolean;
  main: boolean;
  default: boolean;
}

export interface ManagedPin {
  postId: string;
  wallId: string;
  pos: number | null;
  pinnedAtMs: number | null;
}

export interface PageManageFacts {
  pageId: number;
  /** The page's own Fansly account id. */
  accountId: string | null;
  displayName: string | null;
  about: string | null;
  socials: number;
  badges: number;
  tags: Array<{ id: string; tag: string }>;
  rules: ManagedRule[];
  tiers: ManagedTier[];
  walls: ManagedWall[];
  pins: ManagedPin[];
  readAt: { profile: Date | null; settings: Date | null; tags: Date | null; automatedMessages: Date | null; tiers: Date | null; walls: Date | null };
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : value === null || value === undefined ? null : String(value));
const intOrNull = (value: unknown): number | null => (value === null || value === undefined || value === "" ? null : Number.isFinite(Number(value)) ? Number(value) : null);
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : value instanceof Date ? value : new Date(String(value)));
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

function parseJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The display name from the settings' `account` category (its input's data is a JSON text). */
export function displayNameOfSettings(body: unknown): string | null {
  for (const category of list(record(body).categories)) {
    if (record(category).name !== "account") continue;
    for (const input of list(record(category).inputs)) {
      if (record(input).name !== "displayName") continue;
      const value = parseJson(record(input).data)?.value;
      return typeof value === "string" ? value : null;
    }
  }
  return null;
}

/** The profile's own tags from `discovery.tags` (content type 12000, the account itself). */
export function profileTagsOf(body: unknown, accountId: string | null): Array<{ id: string; tag: string }> {
  return list(body).map(record)
    .filter((tag) => Number(tag.contentType) === 12000 && (accountId === null || str(tag.contentId) === accountId) && typeof tag.tag === "string")
    .map((tag) => ({ id: String(tag.id), tag: String(tag.tag) }));
}

/** Pins of one wall, top first: the lowest `pos`, and among equal ones the latest pinned (as the profile shows them). */
export function pinsOnWall(pins: readonly ManagedPin[], wallId: string): string[] {
  return pins.filter((pin) => pin.wallId === wallId)
    .sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0) || (b.pinnedAtMs ?? 0) - (a.pinnedAtMs ?? 0))
    .map((pin) => pin.postId);
}

export async function readPageManageFacts(db: Database, pageId: number): Promise<PageManageFacts> {
  const [page, profile, settings, tags, rules, tiers, walls] = await Promise.all([
    db.execute<Row>(sql`select external_page_id from pages where id = ${pageId}`),
    db.execute<Row>(sql`
      select display_name, about, socials, badges, pinned_posts, last_seen_at
        from fansly_page_profile_versions where page_id = ${pageId} order by last_seen_at desc limit 1
    `),
    db.execute<Row>(sql`
      select body, last_seen_at from fansly_page_settings_versions where page_id = ${pageId} and route = 'settings.account' order by last_seen_at desc limit 1
    `),
    db.execute<Row>(sql`
      select body, last_seen_at from fansly_page_settings_versions where page_id = ${pageId} and route = 'discovery.tags' order by last_seen_at desc limit 1
    `),
    db.execute<Row>(sql`
      select automation_ref, trigger_type, trigger_metadata, coalesce(delay_ms, delay_seconds) as delay_ms,
             coalesce(cooldown_ms, cooldown_seconds) as cooldown_ms, message_text,
             jsonb_array_length(coalesce(attachment_refs, '[]'::jsonb))::int as attachments, last_observed_at
        from page_automated_messages where page_id = ${pageId} and missing_since is null
       order by trigger_type nulls last, automation_ref
    `),
    db.execute<Row>(sql`
      select tier_ref, name, color, pos, subscription_benefits, plans, last_observed_at
        from page_subscription_tiers where page_id = ${pageId} and missing_since is null
       order by pos nulls last, tier_ref
    `),
    db.execute<Row>(sql`
      select wall_ref, name, pos, private, main_wall, default_wall, last_observed_at
        from page_walls where page_id = ${pageId} and missing_since is null
       order by pos nulls last, wall_ref
    `),
  ]);
  const accountId = str(page.rows[0]?.external_page_id);
  const p = profile.rows[0];
  const settingsBody = settings.rows[0]?.body;
  const displayName = settingsBody !== undefined ? displayNameOfSettings(settingsBody) : str(p?.display_name);
  const maxAt = (rows: Row[], key: string) => rows.reduce<Date | null>((at, row) => {
    const value = date(row[key]);
    return value !== null && (at === null || value > at) ? value : at;
  }, null);
  return {
    pageId,
    accountId,
    displayName: displayName === "" ? null : displayName,
    about: str(p?.about),
    socials: list(p?.socials).length,
    badges: list(p?.badges).length,
    tags: profileTagsOf(tags.rows[0]?.body, accountId),
    rules: rules.rows.map((row) => ({
      id: String(row.automation_ref),
      triggerType: intOrNull(row.trigger_type),
      tierId: str(record(row.trigger_metadata).subscriptionTierId),
      delayMs: intOrNull(row.delay_ms),
      cooldownMs: intOrNull(row.cooldown_ms),
      content: str(row.message_text),
      attachments: Number(row.attachments ?? 0),
    })),
    tiers: tiers.rows.map((row) => {
      const plans = list(row.plans).map(record);
      return {
        id: String(row.tier_ref),
        name: str(row.name),
        color: str(row.color),
        pos: intOrNull(row.pos),
        benefits: list(row.subscription_benefits).filter((item): item is string => typeof item === "string"),
        active: plans.some((plan) => Number(plan.status) === 1),
        promos: plans.some((plan) => list(plan.promos).length > 0),
      };
    }),
    walls: walls.rows.map((row) => ({
      id: String(row.wall_ref),
      name: str(row.name),
      pos: intOrNull(row.pos),
      hidden: row.private === true || Number(row.private) === 1,
      main: row.main_wall === true,
      default: row.default_wall === true,
    })),
    pins: list(p?.pinned_posts).map(record).map((pin) => ({
      postId: String(pin.postRef ?? pin.postId ?? ""),
      wallId: String(pin.wallRef ?? pin.wallId ?? ""),
      pos: intOrNull(pin.pos),
      pinnedAtMs: date(pin.pinnedAt)?.getTime() ?? null,
    })).filter((pin) => pin.postId !== "" && pin.wallId !== ""),
    readAt: {
      profile: date(p?.last_seen_at),
      settings: date(settings.rows[0]?.last_seen_at),
      tags: date(tags.rows[0]?.last_seen_at),
      automatedMessages: maxAt(rules.rows, "last_observed_at"),
      tiers: maxAt(tiers.rows, "last_observed_at"),
      walls: maxAt(walls.rows, "last_observed_at"),
    },
  };
}
