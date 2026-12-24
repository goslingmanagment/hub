import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { fanSourceBoardSchema } from "@agency_hub_core/contracts";
import { reviewedLinks, sourceTemplateFingerprints, storeSourceAnalyses } from "@agency_hub_core/db";
import { fanSourceListBuilder, type WbSourceBoard } from "@agency_hub_core/shared";

import type { AppContext } from "../apps/runtime/src/bootstrap.ts";
import { createUserAccount, principalOfLogin, type HumanAuthPrincipal } from "../apps/runtime/src/services/auth.ts";
import { evidenceVersion, readSourceMembers } from "../apps/runtime/src/services/fan-source-rows.ts";
import { rowsAskOf, runRowsChecks } from "../apps/runtime/src/services/workboard-compare/rows.ts";
import { fanSourceListCheck } from "../apps/runtime/src/services/workboard-compare/rows/fanSourceList.ts";
import { fanSourcesCheck } from "../apps/runtime/src/services/workboard-compare/rows/fanSources.ts";
import { workboardNavCheck } from "../apps/runtime/src/services/workboard-compare/rows/workboardNav.ts";
import { sourceFanKind } from "../apps/runtime/src/workboard/kinds/sourceFan.ts";
import { sourceHealthKind } from "../apps/runtime/src/workboard/kinds/sourceHealth.ts";
import { sourceKind } from "../apps/runtime/src/workboard/kinds/source.ts";
import { sourceSyncKind } from "../apps/runtime/src/workboard/kinds/sourceSync.ts";
import { sourceTextsKind } from "../apps/runtime/src/workboard/kinds/sourceTexts.ts";
import { sourceViewKind } from "../apps/runtime/src/workboard/kinds/sourceView.ts";
import { buildFromRows } from "../apps/runtime/src/workboard/rows-read.ts";
import { wbViewerOf } from "../apps/runtime/src/workboard/viewer.ts";
import { startIntegrationTestDatabase, type StartedTestDatabase } from "./helpers/db.ts";
import { createTestAppContext } from "./helpers/runtime.ts";
import { fixtureUserId } from "./helpers/user-identity.ts";
import { RowsBench, wirePaths, type TouchReport } from "./helpers/workboard-rows.ts";

// The rows of «Источники»: a source, its members with whose turn each is, a reader's own marks, how fresh it all is. The
// fixture has a member for every reason a talk can stand for, and the first three rows of each table are ones that matter.

vi.mock("argon2", () => import("./helpers/cheap-argon2.ts"));

const TOUCH_TIMEOUT_MS = 180_000;
const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
const KINDS = [sourceKind, sourceFanKind, sourceHealthKind, sourceSyncKind, sourceTextsKind, sourceViewKind];

let testDb: StartedTestDatabase | null = null;
let app: AppContext;
let bench: RowsBench;
const ids = {} as Record<"page" | "other" | "fansly" | "source" | "second" | "future" | "ending", number>;
const logins = {} as Record<"boss" | "lena" | "anna" | "vera" | "nick" | "chatspace-server", number>;
const readers = {} as Record<"boss" | "lena" | "anna" | "vera" | "nick", HumanAuthPrincipal>;
/** The subscriber's number on OnlyFans → their number on the link. */
const members = new Map<string, number>();

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) => (await testDb!.pool.query(text, values)).rows as T[];
const ago = (ms: number) => new Date(bench.now.getTime() - ms).toISOString();

const WELCOME = "A long welcome that goes to everyone who comes to the page, one by one";
const MASS = "Tonight only: the new set is out";

interface Subscriber {
  came?: number; closed?: number; prior?: boolean; subscribed?: boolean; contact?: string; online?: number; gone?: boolean; link?: string;
}

/** A subscriber of the link; `came` — how long ago. */
async function subscriber(fan: number, { came = 10 * DAY, closed, prior, subscribed = true, contact, online, gone, link = "100" }: Subscriber = {}) {
  const [row] = await q<{ id: string }>(`
    with fan as (
      insert into fans (platform, platform_user_id, username, display_name, deleted_detected_at) values ('onlyfans', $1, 'fan' || $1, 'Fan ' || $1, $2)
      on conflict (platform, platform_user_id) do update set username = excluded.username returning id
    ), page as (
      insert into page_fans (fan_id, platform_account_id, is_subscriber, account_contactability, external_presence_at)
      select id, $3, $4, $5, $6 from fan
      on conflict (fan_id, platform_account_id) do update set is_subscriber = excluded.is_subscriber returning fan_id
    ), member as (
      insert into page_link_fans (platform_account_id, link_kind, platform_link_id, fan_id, in_subscriber_list, first_seen_at, last_seen_at,
        vendor_subscribed_at, first_raw_payload_id, last_raw_payload_id)
      select $3, 'trial', $7, fan_id, true, $8, $8, $9, 1, 1 from page returning id, fan_id
    ), walk as (select min(id) as id from page_link_fan_walks), period as (
      insert into page_link_fan_periods (platform_account_id, link_kind, platform_link_id, fan_id, link_fan_id, period_start_at, period_start_source,
        opened_at, opened_walk_id, closed_at, close_reason, closed_walk_id)
      select $3, 'trial', $7, m.fan_id, m.id, $8, 'first_seen', $8, w.id, $10, case when $10::timestamptz is not null then 'absent' end,
        case when $10::timestamptz is not null then w.id end from member m, walk w
    ) select id from member`,
  [String(fan), gone ? ago(HOUR) : null, ids.page, subscribed, contact ?? null, online === undefined ? null : ago(online), link, ago(came),
    prior ? ago(came + 30 * DAY) : null, closed === undefined ? null : ago(closed)]);
  if (link === "100") members.set(String(fan), Number(row!.id));
}

interface Message { by?: "fan" | "us" | keyof typeof logins; with?: string; text?: string; tip?: number; price?: number; type?: number; media?: unknown; reply?: string }
let message = 9_000;

/** A message of the chat, with who sent it by the extension. */
async function said(fan: number, at: number, { by = "fan", with: composed = "hand", text = "", tip, price, type, media, reply }: Message = {}) {
  message += 1;
  await q(`
    insert into message_archive (account_id, platform, conversation_ref, message_ref, native_message_id, fan_native_id, sender_role, is_sent_by_me, occurred_at,
      text_plain, tip_amount_mills, is_tip, tip_text_plain, price_mills, message_type, media_metadata, in_reply_to_ref)
    values ($1, 'onlyfans', $2, $3::text, $3::bigint, $2, $4, $5, $6, $7, $8::bigint, $8 > 0, case when $8 > 0 then 'For you' else '' end, $9, $10, $11::jsonb, $12)`,
  [ids.page, String(fan), String(message), by === "fan" ? "fan" : "creator", by !== "fan", ago(at), text, tip ?? 0, price ?? null, type ?? null, JSON.stringify(media ?? []), reply ?? null]);
  if (by !== "fan" && by !== "us") await sent(fan, at, by, composed, String(message));
}

const sent = (fan: number, at: number, by: keyof typeof logins, composed = "hand", ref = String(message += 1)) => q(`
  insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at, composed_with)
  values ('onlyfans', $1, $2, $3, $3, $4, 'chatspace-extension', false, false, $5, $6)`, [ids.page, ref, String(fan), logins[by], ago(at), composed]);

const paid = (fan: number, at: number, mills: number, tip = false) => q(`
  insert into transactions (platform_account_id, fan_id, transaction_id, raw_type, canonical_type, transaction_state, raw_status, gross_amount_mills,
    source_destination_amount_mills, creator_net_amount_mills, occurred_at, source)
  select $1, id, gen_random_uuid()::text, 'x', $5::transaction_type, 'posted', 'done', $3::bigint, $3::bigint, $3::bigint * 8 / 10, $4, 'ofapi:webhook' from fans where platform_user_id = $2`,
[ids.page, String(fan), mills, ago(at), tip ? "tip" : "message_purchase"]);

async function people() {
  const model = await q<{ id: string }>("insert into models (slug, name) values ('mia', 'Mia'), ('ada', 'Ada') returning id");
  const pages = await q<{ id: string }>(`
    insert into pages (model_id, platform, label, username, external_page_id, status, ofapi_account_id) values
      ($1, 'onlyfans', 'mia-of', 'mia', '1001', 'active', 'acct_1'), ($1, 'fansly', 'mia-fansly', 'mia', '1002', 'active', null),
      ($2, 'onlyfans', 'ada-of', 'ada', '1003', 'active', null) returning id`, [model[0]!.id, model[1]!.id]);
  [ids.page, ids.fansly, ids.other] = pages.map((page) => Number(page.id)) as [number, number, number];
  const roles = { boss: "owner", anna: "chatter", vera: "chatter", lena: "team_lead", nick: "chatter", "chatspace-server": "chatter" } as const;
  for (const [name, role] of Object.entries(roles) as [keyof typeof roles, "owner" | "team_lead" | "chatter"][]) {
    await createUserAccount(app, { username: name, role, ...(role === "chatter" ? {} : { password: `${name}-password-for-tests` }) }, { source: "cli" });
    logins[name] = await fixtureUserId(app, name);
    if (name === "chatspace-server") continue;
    const [person] = await q<{ id: string }>(`insert into people (code, display_name, kind, role, state, origin) values ($1, initcap($1), 'human', $2, 'working', 'owner') returning id`, [name, role]);
    await q("insert into person_logins (person_id, user_id) values ($1, $2)", [person!.id, logins[name]]);
  }
  // Lena leads Mia's team; Anna works on Mia's page, Nick on Ada's; Vera has no page.
  await q("insert into team_roles (person_id, model_id, kind) select p.id, m.id, 'lead' from people p, models m where p.code = 'lena' and m.slug = 'mia'");
  await q("insert into person_working_pages (person_id, page_id, position) select p.id, x.page, 0 from people p join (values ('anna', $1::bigint), ('nick', $2::bigint)) as x(code, page) on x.code = p.code", [ids.page, ids.other]);
  await q("insert into user_page_assignments (user_id, platform_account_id) values ($1, $4), ($2, $5), ($3, $4)", [logins.anna, logins.nick, logins["chatspace-server"], ids.page, ids.other]);
}

async function sources() {
  const [channel] = await q<{ id: string }>("insert into traffic_channels (key, title) values ('mia.ads', 'Ads'), ('mia.swap', 'Swap') returning id");
  const bound = await q<{ id: string }>(`
    insert into traffic_link_bindings (platform_account_id, link_kind, platform_link_id, channel_id, valid_from, valid_to, valid_from_basis) values
      ($1, 'trial', '100', $2, $3, null, 'confirmed'), ($1, 'trial', '200', $2, $3, null, 'confirmed'),
      ($1, 'trial', '300', $2, $4, null, 'confirmed'), ($1, 'trial', '400', $2, $3, $5, 'confirmed') returning id`,
  [ids.page, channel!.id, ago(60 * DAY), ago(-6 * HOUR), ago(-8 * HOUR)]);
  [ids.source, ids.second, ids.future, ids.ending] = bound.map((row) => Number(row.id)) as [number, number, number, number];
  await q(`with run as (insert into page_link_stat_runs (platform_account_id, link_kind, status, pulled_at) values ($1, 'trial', 'complete', $2) returning id)
    insert into page_link_stat_snapshots (run_id, platform_account_id, link_kind, platform_link_id, name, clicks_count, subscribers_count, created_at)
    select run.id, $1, 'trial', x.link, x.name, 1, 1, $2 from run, (values ('100', 'Trial in the ads'), ('200', '')) as x(link, name)`, [ids.page, ago(DAY)]);
  await q(`insert into page_link_fan_walks (platform_account_id, link_kind, platform_link_id, list_kind, request_seq, started_at, finished_at, last_offset, last_page_items, evidential,
    first_raw_payload_id, last_raw_payload_id) values ($1, 'trial', '100', 'subscribers', 1, $2, $3, 0, 1, true, 1, 1)`, [ids.page, ago(2 * HOUR), ago(HOUR)]);
  await q("insert into page_sync_cursors (page_id, stream, state) values ($1, 'dm_conversations', $2::jsonb)", [ids.page, JSON.stringify({ mode: "ofapi", lastReconcileAt: ago(3 * HOUR) })]);
  await q(`insert into chatspace_tab_reports (user_id, instance_id, reported_at, extension_version, route, accounts) values ($1, 'server', $2, '1.0.0', '/', $3::jsonb)`,
    [logins["chatspace-server"], ago(MINUTE), JSON.stringify([{ hostAccountId: "90210", pageLabel: "mia-of", covered: true, since: ago(DAY) }])]);
}

/** Two shifts of the page: most subscribers came on Anna's, Vera's was the next one. */
const shifts = () => q(`insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, pages, pauses) values
  ($1, 'closed', $3, $4, 1, 1, '2026-01-01', '[{"pageLabel":"mia-of"}]', $5::jsonb), ($2, 'going', $6, $7, 1, 1, '2026-01-02', '[{"pageLabel":"mia-of"}]', '[]'),
  ($1, 'closed', $8, $9, 1, 1, '2026-01-03', '[{"pageLabel":"ada-of"}]', '[]')`,
[logins.anna, logins.vera, ago(10 * DAY + 2 * HOUR), ago(10 * DAY - 6 * HOUR), JSON.stringify([{ from: ago(10 * DAY - 3 * HOUR), to: ago(10 * DAY - 4 * HOUR) }]),
  ago(9 * DAY), ago(9 * DAY - 8 * HOUR), ago(8 * DAY), ago(8 * DAY - HOUR)]);

async function talks() {
  const evening = 30 * HOUR + (bench.now.getTime() % HOUR) - 20 * MINUTE;
  // The first rows of the archive: the fan's question, the message that makes a text a mass one, the first «Hi».
  await subscriber(101, { online: 2 * HOUR });
  await subscriber(102, { online: HOUR });
  await subscriber(103);
  await said(101, 3 * DAY, { text: "How much is the new set?", tip: 5_000, media: [{ id: "m1", type: "photo" }], reply: "8000" });
  await said(104, evening, { by: "us", text: MASS, price: 10_000 });
  await said(102, 60 * HOUR, { by: "anna", with: "hi", text: "Hi there" });
  for (const fan of [104, 105, 106]) await subscriber(fan);
  for (const [fan, minute] of [[105, 1], [106, 2], [801, 3], [802, 4]] as const) await said(fan, evening - minute * MINUTE, { by: "us", text: MASS, price: 10_000 });
  // Vera writes to them right now, and Anna wrote yesterday.
  await said(103, DAY, { by: "anna", text: "How was the day?" });
  await said(103, 6 * MINUTE, { text: "Good, and yours?" });
  await said(103, 5 * MINUTE, { by: "vera", text: "Better now" });
  await q("insert into chatter_activity_instances (user_id, instance_id, last_beat_at) values ($1, 'instance-vera', $2), ($3, 'instance-anna', $4)",
    [logins.vera, ago(MINUTE), logins.anna, ago(DAY)]);

  await subscriber(107);
  await said(107, 7 * DAY, { by: "us", text: "Thank you for the follow, dear! And something of mine for you" });
  await q(`insert into page_automated_messages (page_id, platform, automation_ref, message_text, first_observed_at, last_observed_at, content_hash, source_event_id,
    source_observation_id, source_account_seq) values ($1, 'onlyfans', 'a1', 'Thank you for the follow, dear!', $2, $2, repeat('a', 64), 1, 1, 1)`, [ids.page, ago(20 * DAY)]);
  // Asked and answered: held for later, held open, somebody's lease, a send under way, a queue's turn.
  for (const fan of [108, 109, 110, 111, 112]) {
    await subscriber(fan);
    await said(fan, 3 * DAY, { text: "What do you have for me?" });
  }
  await q("insert into client_fan_leases (lease_id, page_id, fan_ref, user_id, instance_id, state, expires_at) values (gen_random_uuid(), $1, '110', $2, gen_random_uuid(), 'active', $3)",
    [ids.page, logins.anna, ago(-2 * MINUTE)]);
  await q(`insert into client_send_custody (attempt_id, page_id, fan_ref, user_id, instance_id, purpose, origin, generation_ref, variant, part_count, part_index, text_revision, request_hash, state,
    ticket_hash, ticket_expires_at) values (gen_random_uuid(), $1, '111', $2, gen_random_uuid(), 'greeting', 'preview-send', 'g1', 0, 1, 0, 1, sha256('a'), 'dispatching', sha256('b'), $3)`,
  [ids.page, logins.anna, ago(-MINUTE)]);
  const [queue] = await q<{ id: string }>("insert into fan_queues (page_id, name, scenario, requested_by_user_id, created_by_user_id) values ($1, 'Back', '{}', $2, $2) returning id", [ids.page, logins.boss]);
  await subscriber(113);
  await q(`insert into fan_queue_items (queue_id, page_id, fan_id, fan_ref, rank, state, leased_to_user_id, lease_until, done_at)
    select $1, $2, f.id, f.platform_user_id, 1, case platform_user_id when '112' then 'leased' else 'sent' end, case platform_user_id when '112' then $3::bigint end,
      case platform_user_id when '112' then $4::timestamptz end, case platform_user_id when '113' then $5::timestamptz end
      from fans f where platform_user_id in ('112', '113') order by platform_user_id`, [queue!.id, ids.page, logins.anna, ago(-10 * MINUTE), ago(3 * DAY)]);
  // Written to from elsewhere: a mailing that went, one nobody knows of, «Онлайн», and one taken off it.
  for (const fan of [114, 115, 116, 117]) await subscriber(fan);
  const [outreach] = await q<{ id: string }>(`insert into client_outreaches (id, page_id, author_user_id, created_at, updated_by_user_id, updated_at)
    values (gen_random_uuid(), $1, $2, $3, $2, $3) returning id`, [ids.page, logins.boss, ago(3 * DAY)]);
  await q(`insert into client_outreach_fans (outreach_id, page_id, fan_id, fan_ref, send_state, attempt_id, sender_user_id, clicked_at, sent_at, sent_text)
    select $1, $2, f.id, f.platform_user_id, s.state, gen_random_uuid(), $3, s.clicked, s.sent, 'Hey' from fans f
      join (values ('114', 'sent', $4::timestamptz, $4::timestamptz), ('115', 'uncertain', $5, null)) as s(ref, state, clicked, sent) on s.ref = f.platform_user_id order by s.ref`,
  [outreach!.id, ids.page, logins.anna, ago(2 * DAY), ago(HOUR)]);
  await q(`insert into online_attempts (page_id, fan_id, fan_ref, user_id, action, attempted_at)
    select $1, f.id, f.platform_user_id, $2, case platform_user_id when '116' then 'sent' else 'dismissed' end, $3 from fans f
     where platform_user_id in ('116', '117') order by platform_user_id`, [ids.page, logins.anna, ago(4 * DAY)]);

  // The money first of all of the one who left, then of the one who asks.
  await subscriber(118, { closed: DAY });
  await said(118, 5 * DAY, { text: "Hey" });
  await paid(118, 4 * DAY, 20_000);
  await paid(118, 4 * DAY - HOUR, 5_000, true);
  await paid(101, 2 * DAY, 30_000);
  await subscriber(119, { prior: true });
  await said(119, 20 * DAY, { text: "From before" });
  // Came by two links at one moment: a member of both sources.
  await subscriber(120);
  await subscriber(120, { link: "200" });
  await subscriber(121, { subscribed: false });
  await subscriber(122, { gone: true });
  // Sent in ChatSpace, not in the archive yet; the chat's head is ahead of the archive; a message and a payment dated a little ahead.
  await subscriber(123);
  await said(123, 6 * DAY, { by: "us", text: "Are you there?" });
  await sent(123, 20 * MINUTE, "anna");
  await subscriber(124);
  await subscriber(125);
  await said(125, -2 * MINUTE, { text: "From a clock ahead" });
  await paid(125, -3 * MINUTE, 7_000);
  await q(`insert into page_dm_threads (platform_account_id, fan_id, platform_conversation_id, last_message_id, last_message_at)
    select $1, id, platform_user_id, case platform_user_id when '124' then '9999999' else '9001' end, $2 from fans where platform_user_id in ('101', '124') order by platform_user_id desc`,
  [ids.page, ago(HOUR)]);
  await subscriber(126, { came: 9 * DAY - HOUR });
  // One text to a hundred chats over weeks, theirs among them.
  await subscriber(127);
  await said(127, 8 * DAY, { by: "us", text: WELCOME });
  await q(`insert into message_archive (account_id, platform, conversation_ref, message_ref, native_message_id, sender_role, is_sent_by_me, occurred_at, text_plain)
    select $1, 'onlyfans', (5000 + n)::text, (70000 + n)::text, 70000 + n, 'creator', true, $2::timestamptz - n * interval '7 hours', $3 from generate_series(1, 99) n`,
  [ids.page, ago(20 * DAY), WELCOME]);
}

/** What was reviewed: two of the conversations as they are, others as they were. */
async function reviews() {
  const digests = await sourceTemplateFingerprints(app.db, ids.page);
  const [link] = await reviewedLinks(app.db, [ids.page], { importing: ids.source });
  const versions = new Map((await readSourceMembers(app.db, link!, digests, { now: bench.now })).map((row) => [row.ref, evidenceVersion(row)]));
  const analysis = { group: "reply", rank: 5, title: "Asks for the price", reason: "", action: "", evidence: [{ ref: "9001", label: "asks" }] };
  const reviewed = [101, 102, 103, 118].map((fan, index) => ({
    id: members.get(String(fan))!, number: index + 3, version: fan === 101 || fan === 118 ? versions.get(String(fan))! : "historical", analysis,
  }));
  // The only review of the second source comes first: with it the source goes.
  for (const [binding, member] of [[ids.second, 104], [ids.future, 105], [ids.ending, 106]] as const) {
    await storeSourceAnalyses(app.db, binding, ago(HOUR), [{ id: members.get(String(member))!, number: 1, version: "historical", analysis }]);
    if (binding === ids.second) await storeSourceAnalyses(app.db, ids.source, ago(HOUR), reviewed);
  }
  await q("insert into source_fan_holds (link_fan_id, binding_id, user_id, revision, evidence_version, action, until_at) values ($1, $2, $3, 2, $4, 'later', $5), ($6, $2, $7, 1, 'other', 'open', $8)",
    [members.get("108"), ids.source, logins.vera, versions.get("108"), ago(-HOUR), members.get("109"), logins.anna, ago(-5 * MINUTE)]);
  await q("insert into source_fan_grants (user_id, person_id, binding_id, login_linked_at) select pl.user_id, pl.person_id, $2, pl.linked_at from person_logins pl where pl.user_id = $1", [logins.vera, ids.source]);
  await q("insert into source_fan_views (binding_id, user_id, revision, preferences) values ($1, $2, 3, $3::jsonb), ($1, $4, 1, $5::jsonb)", [
    ids.source, logins.anna, JSON.stringify({ stars: [members.get("101")], seen: {}, notes: { [members.get("101")!]: "ask again" }, lists: [] }),
    logins.boss, JSON.stringify({ stars: [], seen: {}, notes: {}, lists: [] }),
  ]);
}

const board = async (reader: keyof typeof readers, binding = ids.source): Promise<WbSourceBoard | null> => {
  const built = await buildFromRows(app.db, fanSourceListBuilder, { binding }, await wbViewerOf(app, readers[reader]), bench.now);
  return built!.value;
};
const memberOf = async (reader: keyof typeof readers, fan: number) => (await board(reader))!.rows.find((row) => row.ref === String(fan));

/** What the bench is told, then as it was. */
async function during(change: () => Promise<unknown>, back: () => Promise<unknown>, look: () => Promise<void>) {
  await change();
  try {
    await bench.settle();
    await look();
  } finally {
    await back();
    await bench.settle();
  }
}

/** `touch` with nothing on the bench but the kind and what it is made of: the others' rows are away meanwhile. */
async function touched(kind: (typeof KINDS)[number], ...below: typeof KINDS): Promise<TouchReport> {
  const alone = new RowsBench(testDb!.pool, [...below, kind]);
  alone.now = bench.now;
  const report = await alone.touch(kind.kind);
  await bench.settle();
  return report;
}

/** The bench's clock ahead by this much, then back. */
async function later(ms: number, look: () => Promise<void>) {
  const { now } = bench;
  bench.now = new Date(now.getTime() + ms);
  try {
    await bench.settle();
    await look();
  } finally {
    bench.now = now;
    // The moments of the rows are of the hour that did not come: everything is computed anew.
    await q("update wb_kinds set rule_hash = ''");
    await bench.settle();
  }
}

describe("the rows of sources", () => {
  beforeAll(async () => {
    testDb = await startIntegrationTestDatabase();
    if (!testDb) return;
    app = createTestAppContext(testDb);
    bench = new RowsBench(testDb.pool, KINDS);
    await people();
    await sources();
    await shifts();
    await talks();
    await reviews();
    for (const name of ["boss", "lena", "anna", "vera", "nick"] as const) readers[name] = { ...(await principalOfLogin(app, logins[name]))!, authSessionId: 1 };
    await bench.settle();
  }, TOUCH_TIMEOUT_MS);

  afterAll(async () => {
    await testDb?.stop();
  });

  it("say what the old read says, to each reader", async (context) => {
    if (!testDb) return context.skip();
    expect(await bench.failed()).toEqual([]);
    const asked: Record<string, number[]> = {};
    for (const name of ["boss", "lena", "anna", "vera", "nick"] as const) {
      const reports = await runRowsChecks(await rowsAskOf(app, readers[name], { days: 1, now: bench.now }), [fanSourcesCheck, fanSourceListCheck]);
      expect(reports.map(({ unanswered, differs, known, errors }) => ({ unanswered, differs: [...differs], known: [...known], errors })), name)
        .toEqual(Array(2).fill({ unanswered: 0, differs: [], known: [], errors: [] }));
      asked[name] = reports.map((report) => report.asked);
    }
    // Three sources live; Vera was given one, Nick works on another page.
    expect(asked).toEqual({ boss: [1, 3], lena: [1, 3], anna: [1, 3], vera: [1, 1], nick: [1, 0] });
    expect(await board("nick")).toBeNull();
  }, TOUCH_TIMEOUT_MS);

  it("give the menu their number, and whether the person has worked", async (context) => {
    if (!testDb) return context.skip();
    const wide = new RowsBench(testDb.pool);
    await wide.settle();
    for (const name of ["boss", "lena", "anna", "vera", "nick"] as const) {
      const [report] = await runRowsChecks(await rowsAskOf(app, readers[name], { days: 1, now: wide.now }), [workboardNavCheck]);
      expect({ asked: report!.asked, unanswered: report!.unanswered, differs: [...report!.differs], errors: report!.errors }, name).toEqual({ asked: 1, unanswered: 0, differs: [], errors: [] });
    }
    await bench.settle();
  }, TOUCH_TIMEOUT_MS);

  it("stand for every reason there is, and are the contract's board", async (context) => {
    if (!testDb) return context.skip();
    const boss = (await board("boss"))!;
    expect(fanSourceBoardSchema.parse(boss)).toEqual(boss);
    const reasons = Object.fromEntries(boss.rows.map((row) => [row.ref, row.work.reason]));
    expect(reasons).toMatchObject({
      101: "incoming", 102: "after_hi", 103: "busy", 104: "no_contact", 107: "no_contact", 110: "busy", 111: "busy", 112: "busy", 113: "attempt", 114: "attempt",
      115: "busy", 116: "attempt", 117: "dismissed", 118: "ended", 121: "restricted", 122: "restricted", 123: "catching_up", 124: "catching_up", 127: "no_contact",
    });
    expect(boss).toMatchObject({ chatReady: true, roster: { state: "ready" }, dialogs: { state: "ready" }, view: { revision: 1 } });
    expect(boss.rows.find((row) => row.ref === "101")).toMatchObject({ number: 3, analysisOrigin: "review", online: ago(2 * HOUR), arrival: ["Anna"], next: ["Vera"] });
  });

  it("give each reader their own side of a row", async (context) => {
    if (!testDb) return context.skip();
    // Vera talks to them now: to her it is her own chat, to the others a colleague's.
    expect((await memberOf("vera", 103))?.work).toMatchObject({ kind: "wait", reason: "recent", colleague: null });
    expect((await memberOf("anna", 103))?.work).toMatchObject({ kind: "wait", reason: "busy", colleague: "vera", hold: null });
    expect([(await memberOf("vera", 108))?.work.hold?.mine, (await memberOf("anna", 108))?.work.hold?.mine, (await memberOf("anna", 109))?.work.hold?.mine]).toEqual([true, false, true]);
    expect([(await memberOf("vera", 103))?.mineToday, (await memberOf("anna", 103))?.mineToday, (await memberOf("lena", 103))?.today]).toEqual([true, false, true]);
    expect((await board("anna"))?.view.revision).toBe(3);
    expect((await board("vera"))?.view).toEqual({ revision: 0, preferences: { stars: [], seen: {}, notes: {}, lists: [] } });
  });

  it("give these fields and no others: no text of a fan, no login", async (context) => {
    if (!testDb) return context.skip();
    const viewer = await wbViewerOf(app, readers.vera);
    expect(wirePaths(await bench.rows(viewer, "sourceFan"))).toEqual([
      "analysis.action", "analysis.evidence[]", "analysis.evidence[].label", "analysis.evidence[].ref", "analysis.group", "analysis.rank", "analysis.reason",
      "analysis.title", "analysisOrigin", "archiveBehind", "arrival[]", "basis", "before", "closed", "firstHi", "firstOut", "firstSender", "handle", "id", "incoming",
      "last", "lastHi", "lastIn", "lastOut", "lastPaid", "lastSender", "linked", "messages", "mineToday", "name", "netMills", "next[]", "number", "outgoing", "payments",
      "personal", "ref", "reviewedAt", "sender", "side", "started", "status", "today", "version", "waitingSince", "work.colleague", "work.hold", "work.hold.action",
      "work.hold.by", "work.hold.mine", "work.hold.until", "work.kind", "work.reason", "work.revision", "work.until",
    ]);
    expect(wirePaths(await bench.rows(viewer, "source"))).toEqual(["account", "pageLabel", "title"]);
    expect(wirePaths(await bench.rows(viewer, "sourceSync"))).toEqual([
      "chatReady", "dialogs.at", "dialogs.cadenceSeconds", "dialogs.state", "online.*", "roster.cadenceSeconds", "roster.state", "walkedAt",
    ]);
    // Her own marks: none yet; the page's health and the templates are not hers.
    expect(await bench.rows(viewer, "sourceView", "sourceHealth", "sourceTexts")).toEqual([]);
    expect(wirePaths(await bench.rows(await wbViewerOf(app, readers.anna), "sourceView", "sourceHealth")))
      .toEqual(["preferences.lists[]", "preferences.notes.*", "preferences.stars[]", "reason", "revision", "since", "state"]);
    expect(await bench.rows(await wbViewerOf(app, readers.boss), "sourceTexts")).toEqual([]);
  });

  it("learn of every change of a source", async (context) => {
    if (!testDb) return context.skip();
    expect(await touched(sourceKind)).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
  }, TOUCH_TIMEOUT_MS);

  it("learn of every change of a reader's marks", async (context) => {
    if (!testDb) return context.skip();
    // Marks without their lists: the table's only writer checks them.
    expect(await touched(sourceViewKind)).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: ["source_fan_views.preferences"] });
  }, TOUCH_TIMEOUT_MS);

  it("learn of every change of a page whose messages come", async (context) => {
    if (!testDb) return context.skip();
    expect(await touched(sourceHealthKind)).toMatchObject({ missed: [], unseeded: [], unlisted: [], idle: [], broken: [] });
  }, TOUCH_TIMEOUT_MS);

  it("learn of every change of a member", async (context) => {
    if (!testDb) return context.skip();
    expect(await touched(sourceFanKind, sourceKind, sourceSyncKind, sourceTextsKind)).toMatchObject({
      missed: [], unseeded: [], unlisted: [],
      // What a source is called is on its own row.
      idle: ["page_link_stat_snapshots", "traffic_channels"],
      // An analysis without its fields, and what was attached not a list: the only writers of both never store one.
      broken: ["message_archive.media_metadata", "source_fan_reviews.analysis"],
    });
    expect(await bench.failed()).toEqual([]);
  }, TOUCH_TIMEOUT_MS);

  it("change at their moment, by time alone, all through two days", async (context) => {
    if (!testDb) return context.skip();
    const { now } = bench;
    const seen = new Set<string>();
    try {
      for (let step = 0; step <= 60; step += 1) {
        // Every minute at first, where the leases and the talks end, then by the hour.
        bench.now = new Date(now.getTime() + (step <= 20 ? step * MINUTE : (step - 20) * 75 * MINUTE));
        await bench.settle();
        expect(await bench.stale("sourceFan"), bench.now.toISOString()).toEqual([]);
        expect(await bench.stale("source"), bench.now.toISOString()).toEqual([]);
        for (const row of await bench.rows(await wbViewerOf(app, readers.boss), "source")) seen.add(row.i);
      }
      // One began in six hours, one ended in eight.
      expect([...seen].sort()).toEqual([ids.source, ids.second, ids.future, ids.ending].map(String).sort());
      expect((await bench.rows(await wbViewerOf(app, readers.boss), "source")).map((row) => Number(row.i)).sort((left, right) => left - right)).toEqual([ids.source, ids.second, ids.future]);
    } finally {
      bench.now = now;
      await q("update wb_kinds set rule_hash = ''");
      await bench.settle();
    }
  }, TOUCH_TIMEOUT_MS);

  it("take a text for a mass one at the fifth chat of the hour, in the first four too", async (context) => {
    if (!testDb) return context.skip();
    expect((await memberOf("boss", 105))?.outgoing).toBe(0);
    await during(
      () => q("update message_archive set text_plain = text_plain || '!' where conversation_ref = '802'"),
      () => q("update message_archive set text_plain = $1 where conversation_ref = '802'", [MASS]),
      async () => {
        expect(await Promise.all([104, 105, 106].map(async (fan) => (await memberOf("boss", fan))?.outgoing))).toEqual([1, 1, 1]);
        expect(await bench.stale("sourceFan")).toEqual([]);
      },
    );
    expect((await memberOf("boss", 105))?.outgoing).toBe(0);
  }, TOUCH_TIMEOUT_MS);

  it("take a text for a template at its hundredth chat, once an hour, and the hold and the history with them", async (context) => {
    if (!testDb) return context.skip();
    const before = (await memberOf("boss", 127))!;
    expect(before.outgoing).toBe(0);
    await q("update message_archive set deleted_at = $1 where message_ref = '70001'", [ago(0)]);
    await bench.settle();
    expect((await memberOf("boss", 127))?.version).toBe(before.version);
    // The live count says ninety-nine already: by it the version would be another one, and the hold of what the list shows refused.
    const [link] = await reviewedLinks(app.db, [ids.page], { importing: ids.source });
    const live = await readSourceMembers(app.db, link!, await sourceTemplateFingerprints(app.db, ids.page), { now: bench.now, members: [before.id] });
    expect(evidenceVersion(live[0]!)).not.toBe(before.version);
    await later(HOUR, async () => {
      expect(await memberOf("boss", 127)).toMatchObject({ outgoing: 1, side: "us" });
      expect(await bench.stale("sourceFan")).toEqual([]);
    });
    await q("update message_archive set deleted_at = null where message_ref = '70001'");
    await q("update wb_kinds set rule_hash = ''");
    await bench.settle();
    expect((await memberOf("boss", 127))?.outgoing).toBe(0);
  }, TOUCH_TIMEOUT_MS);

  it("look at the walks, the tab and who is online by timer", async (context) => {
    if (!testDb) return context.skip();
    // Not seen since their «Hi»: they are left alone for five days, not two.
    await q("update page_fans set external_presence_at = $1 where fan_id = (select id from fans where platform_user_id = '102')", [ago(3 * DAY)]);
    await q("update chatspace_tab_reports set reported_at = $1", [ago(10 * MINUTE)]);
    await q("insert into page_sync_states (page_id, stream, status, cadence_seconds, slot_offset_seconds, started_at) values ($1, 'dm_conversations', 'running', 60, 0, $2)", [ids.page, ago(0)]);
    await bench.settle();
    expect(await memberOf("boss", 102)).toMatchObject({ work: { reason: "after_hi" } });
    await later(10_000, async () => {
      expect(await board("boss")).toMatchObject({ chatReady: false, dialogs: { state: "waiting" } });
      expect(await memberOf("boss", 102)).toMatchObject({ online: ago(3 * DAY + 10_000), work: { kind: "wait", reason: "recent" } });
      expect(await bench.stale("sourceFan")).toEqual([]);
    });
  }, TOUCH_TIMEOUT_MS);

  it("say whether a page's messages come, with one revision a change of it", async (context) => {
    if (!testDb) return context.skip();
    const health = async () => new Map((await bench.rows(await wbViewerOf(app, readers.boss), "sourceHealth")).map((row) => [Number(row.i), row]));
    const first = await health();
    // The page's browser is not there, Ada's page was never connected.
    expect([...first].map(([page, row]) => [page, row.x])).toEqual(expect.arrayContaining([
      [ids.page, { state: "live", reason: null, since: null }], [ids.fansly, { state: "stopped", reason: "browser_off", since: null }],
      [ids.other, { state: "stopped", reason: "of_paused", since: null }],
    ]));
    await q("insert into ofapi_webhook_events (idempotency_key, event_type, payload, received_at) values ('k1', 'messages.received', '{}', $1)", [ago(20_000)]);
    await later(5_000, async () => {
      expect((await health()).get(ids.page)?.x).toEqual({ state: "delayed", reason: "of_backlog", since: null });
    });
    await later(5 * MINUTE, async () => {
      const stopped = (await health()).get(ids.page)!;
      expect(stopped.x).toMatchObject({ state: "stopped", reason: "of_backlog", since: expect.stringMatching(/:00\.000Z$/) });
      bench.now = new Date(bench.now.getTime() + 10_000);
      await bench.settle();
      expect((await health()).get(ids.page)?.r).toBe(stopped.r);
    });
  }, TOUCH_TIMEOUT_MS);
});
