import { randomUUID } from "node:crypto";

import { setConfigOverride } from "@agency_hub_core/db";
import type { Pool } from "pg";

import type { AppContext } from "../../apps/runtime/src/bootstrap.ts";
import { refreshSaleHomes } from "../../apps/runtime/src/services/sale-homes.ts";

/**
 * Reports in every state a board has: a draft of a shift going and of one that ended, one being checked, one that waits
 * for «Подтвердите», counted ones, one of a cancelled shift, a shift merged into another. The work they stand on is
 * minutes and messages, and their sales are given out by the rule itself. For the tests of the rows made of them: the
 * first rows of a table are what helpers/workboard-rows.ts changes, so the ones that say the most come first. Invented
 * people and round amounts only.
 */
export const REPORTS_NOW = new Date("2026-12-20T15:00:00Z");
const DAY_MS = 86_400_000;

export type ReportsFixture = Awaited<ReturnType<typeof seedReports>>;

export async function seedReports(app: AppContext, pool: Pool) {
  const insert = async (table: string, row: Record<string, unknown>): Promise<number> => {
    const columns = Object.keys(row);
    // Lists of numbers and names are the database's own arrays, the rest of what has parts is json.
    const values = Object.values(row).map((value) => (typeof value !== "object" || value === null || (Array.isArray(value) && value.length > 0 && typeof value[0] !== "object") ? value : JSON.stringify(value)));
    const result = await pool.query<{ row: { id?: number | string } }>(
      `insert into ${table} (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, at) => `$${at + 1}`).join(", ")}) returning to_jsonb(${table}.*) as row`, values,
    );
    return Number(result.rows[0]!.row.id ?? 0);
  };
  const observed = { content_hash: "0".repeat(64), first_observed_at: "2026-12-10T00:00:00Z", last_observed_at: "2026-12-10T00:00:00Z", source_event_id: 1, source_observation_id: 1, source_account_seq: 1 };

  // ── People, pages, fans ────────────────────────────────────────────────────

  // `annaSecond` is Anna's other login; `vera` has a login and a page and no card; Cora works for another model.
  const user = (username: string, role: string) => insert("users", { username, role, password_hash: "-" });
  const users = {
    anna: await user("anna", "chatter"), bella: await user("bella", "chatter"), cora: await user("cora", "chatter"), annaSecond: await user("anna-2", "chatter"),
    dora: await user("dora", "chatter"), vera: await user("vera", "chatter"), lena: await user("lena", "team_lead"), boss: await user("boss", "owner"), nora: await user("nora", "chatter"),
  };
  const mia = await insert("models", { slug: "mia", name: "Mia" });
  const ada = await insert("models", { slug: "ada", name: "Ada" });
  const person = async (code: string, name: string, role: string, logins: number[], since?: string, state = "working") => {
    const id = await insert("people", { code, display_name: name, kind: "human", role, state, origin: "owner", report_tag: `#${code}` });
    for (const userId of logins) await insert("person_logins", { person_id: id, user_id: userId });
    if (since !== undefined) await insert("person_rights", { person_id: id, right: "submits_shift", granted_at: since });
    return id;
  };
  const people = {
    anna: await person("anna", "Анна", "chatter", [users.anna, users.annaSecond], "2026-12-01T00:00:00Z"), bella: await person("bella", "Белла", "chatter", [users.bella], "2026-12-01T00:00:00Z"),
    // Her right is younger than one of her shifts: that one is handed in the old way.
    cora: await person("cora", "Кора", "chatter", [users.cora], "2026-12-17T00:00:00Z"), dora: await person("dora", "Дора", "chatter", [users.dora]),
    lena: await person("lena", "Лена", "team_lead", [users.lena]), boss: await person("boss", "Босс", "owner", [users.boss]),
    nora: await person("nora", "Нора", "chatter", [users.nora], undefined, "left"),
  };
  // On what day, nobody said: she is gone since the registry came to know it, whatever was edited in her card later.
  await insert("audit_events", { event_type: "person.updated", source: "api", actor_user_id: users.boss, metadata: { code: "nora", state: "left" }, created_at: "2026-12-19T12:00:00Z" });
  await insert("team_roles", { person_id: people.lena, model_id: mia, kind: "lead" });
  await insert("person_pay_terms", { person_id: people.anna, model_id: mia, valid_from: "2026-11-01", share_basis_points: 2500 });

  const page = (model: number, label: string, platform: string) => insert("pages", { model_id: model, platform, label, username: label, external_page_id: `9${model}${label.length}${platform.length}` });
  const pages = { main: await page(mia, "mia-1", "fansly"), side: await page(mia, "mia-2", "onlyfans"), far: await page(ada, "ada-1", "fansly") };
  for (const [userId, pageId] of [[users.anna, pages.main], [users.anna, pages.side], [users.bella, pages.main], [users.vera, pages.side], [users.cora, pages.far], [users.lena, pages.main], [users.lena, pages.side]] as const) {
    await insert("user_page_assignments", { user_id: userId, platform_account_id: pageId });
  }
  for (const [at, [personId, pageId]] of ([[people.anna, pages.main], [people.bella, pages.main], [people.anna, pages.side], [people.cora, pages.far]] as const).entries()) {
    await insert("person_working_pages", { person_id: personId, page_id: pageId, position: at });
  }
  await pool.query("update person_working_periods set from_day = '2026-11-01'");
  await pool.query("update person_working_page_periods set from_day = '2026-11-01'");
  // Anna's slot goes on for two hours after the work of her day.
  await insert("person_schedule_slots", { person_id: people.anna, page_id: pages.main, start_minute: 9 * 60, end_minute: 19 * 60, valid_from: "2026-11-01" });
  await insert("person_schedule_slots", { person_id: people.bella, page_id: null, start_minute: 17 * 60, end_minute: 60, valid_from: "2026-11-01" });
  await insert("person_schedule_leaves", { person_id: people.bella, starts_on: "2026-12-20", ends_on: "2026-12-20" });

  const fan = async (pageId: number, ref: string, name: string) => {
    const platform = pageId === pages.side ? "onlyfans" : "fansly";
    const id = await insert("fans", { platform, platform_user_id: ref, username: name, display_name: `Fan ${name}` });
    await insert("page_fans", { fan_id: id, platform_account_id: pageId, page_alias: `alias of ${name}` });
    // A chat of OnlyFans goes by its fan.
    const chat = pageId === pages.side ? ref : `5${ref}`;
    const threadId = await insert("page_dm_threads", { platform_account_id: pageId, fan_id: id, platform_conversation_id: chat, partner_platform_user_id: ref });
    return { id, ref, pageId, chat, threadId };
  };
  const fans = { one: await fan(pages.main, "7001", "one"), two: await fan(pages.main, "7002", "two"), three: await fan(pages.side, "7003", "three"), four: await fan(pages.far, "7004", "four"), five: await fan(pages.main, "7005", "five"), six: await fan(pages.main, "7006", "six") };

  // ── The work and its messages ──────────────────────────────────────────────

  let messages = 8_000;
  const wrote = async (to: { ref: string; pageId: number; chat: string }, at: string, text: string, price: number | null = null) => {
    messages += 1;
    await insert("message_archive", {
      account_id: to.pageId, platform: to.pageId === pages.side ? "onlyfans" : "fansly", conversation_ref: to.chat, message_ref: String(messages), fan_native_id: to.ref, sender_role: "model", is_sent_by_me: true,
      occurred_at: at, text_plain: text, price_mills: price,
    });
    return String(messages);
  };
  const send = async (userId: number, to: { ref: string; pageId: number; chat: string }, at: string, priced = false) => {
    const message = await wrote(to, at, priced ? "a video" : "hey", priced ? 25_000 : null);
    const side = to.pageId === pages.side;
    await insert("client_send_attributions", {
      platform: side ? "onlyfans" : "fansly", page_id: to.pageId, platform_message_id: message, fan_ref: to.ref, conversation_ref: to.chat, user_id: userId,
      source: side ? "chatspace-extension" : "fansly-extension", priced, with_media: priced, observed_at: at, recorded_at: at,
    });
    return message;
  };
  /** Minutes with an action of the person on the page, every five of [from, to), and enough messages for a shift. */
  const work = async (userId: number, to: { ref: string; pageId: number; chat: string }, from: string, until: string) => {
    await pool.query("insert into chatter_activity_minutes (user_id, page_id, minute, input) select $1, $2, at, true from generate_series($3::timestamptz, $4::timestamptz, '5 minutes') as at", [userId, to.pageId, from, until]);
    await pool.query(`
      insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, conversation_ref, user_id, source, priced, with_media, observed_at)
      select $1, $2, ($3::bigint + row_number() over (order by at))::text, $4, $5, $6, $7, false, false, at
        from generate_series($8::timestamptz, $9::timestamptz, '7 minutes') as at`,
    [to.pageId === pages.side ? "onlyfans" : "fansly", to.pageId, messages += 1_000, to.ref, to.chat, userId, to.pageId === pages.side ? "chatspace-extension" : "fansly-extension", from, until]);
    messages += 1_000;
  };
  // The first rows of the two tables: a minute Anna looked in for before her shift, a word to a fan and his tip, and a priced message bought later.
  await insert("chatter_activity_minutes", { user_id: users.anna, page_id: pages.main, minute: "2026-12-20T04:58:00Z", input: true });
  const video = await send(users.anna, fans.one, "2026-12-20T08:10:00Z", true);
  await send(users.anna, fans.six, "2026-12-20T04:58:00Z");
  const lateVideo = await send(users.dora, fans.two, "2026-12-19T10:00:00Z", true);
  const leftVideo = await send(users.nora, fans.two, "2026-12-18T10:00:00Z", true);
  // OnlyFans says when it was unlocked, and the money comes by itself.
  const unlocked = await send(users.dora, fans.three, "2026-12-20T10:10:00Z", true);
  await insert("page_dm_messages", { conversation_id: fans.three.threadId, platform_account_id: pages.side, platform_message_id: unlocked, created_at: "2026-12-20T10:10:00Z", purchased_at: "2026-12-20T10:30:00Z" });
  // Before the disputed sale half of the page's messages have an author. One more without, and nobody knows whose it is:
  // these three are Hub's own send, an answer to a new subscription, and the page's automatic words.
  await send(users.anna, fans.three, "2026-12-20T08:00:00Z");
  await wrote(fans.three, "2026-12-20T08:05:00Z", "as I said");
  await insert("ofapi_commands", {
    id: "00000000-0000-4000-8000-000000000001", client_command_id: "00000000-0000-4000-8000-000000000002", page_id: pages.side, chatter_user_id: users.anna, ofapi_account_id: "acct_1", conversation_id: fans.three.chat,
    kind: "send_text_message_v1", payload: {}, payload_hash: "0".repeat(64), state: "confirmed", platform_message_id: await wrote(fans.three, "2026-12-20T08:10:00Z", "on its way"),
    created_at: "2026-12-20T08:10:00Z", dedupe_expires_at: "2026-12-21T08:10:00Z",
  });
  await wrote(fans.three, "2026-12-20T08:30:30Z", "glad you came");
  await insert("page_subscriptions", {
    platform_subscription_id: fans.three.ref, platform_account_id: pages.side, fan_id: fans.three.id, raw_status: 1, canonical_status: "active", price_mills: 5_000, renew_price_mills: 5_000, source_created_at: "2026-12-20T08:30:00Z",
  });
  await wrote(fans.three, "2026-12-20T08:40:00Z", "Welcome to my page");

  const shift = async (userId: number, state: string, on: typeof fans.one, from: string, until: string, more: Record<string, unknown> = {}) => {
    const label = { [pages.main]: "mia-1", [pages.side]: "mia-2", [pages.far]: "ada-1" }[on.pageId]!;
    const start = Date.parse(from);
    return insert("shifts", {
      user_id: userId, state, started_at: from, ended_at: until, worked_minutes: 420, messages: 60, report_date: new Date(start + 3 * 3_600_000).toISOString().slice(0, 10),
      pages: [{ pageLabel: label, activeMinutes: 420, messages: 60, salesFrom: from }], ...more,
    });
  };
  const shifts = {
    annaGoing: await shift(users.anna, "going", fans.one, "2026-12-20T07:00:00Z", "2026-12-20T14:55:00Z", {
      pages: [{ pageLabel: "mia-1", activeMinutes: 400, messages: 60, salesFrom: "2026-12-20T07:00:00Z" }, { pageLabel: "mia-2", activeMinutes: 30, messages: 12, salesFrom: "2026-12-20T07:30:00Z" }],
    }),
    annaConfirm: await shift(users.anna, "closed", fans.one, "2026-12-18T07:00:00Z", "2026-12-18T14:00:00Z"),
    bellaCounted: await shift(users.bella, "closed", fans.two, "2026-12-18T14:30:00Z", "2026-12-18T21:30:00Z"),
    bellaChecking: await shift(users.bella, "closed", fans.two, "2026-12-19T14:30:00Z", "2026-12-19T21:30:00Z"),
    // Under her other login; never handed in.
    annaDraft: await shift(users.annaSecond, "closed", fans.one, "2026-12-19T07:00:00Z", "2026-12-19T14:00:00Z"),
    coraDropped: await shift(users.cora, "dropped", fans.four, "2026-12-18T07:00:00Z", "2026-12-18T14:00:00Z"),
    coraOld: await shift(users.cora, "closed", fans.four, "2026-12-16T07:00:00Z", "2026-12-16T14:00:00Z"),
    coraJoined: 0,
  };
  shifts.coraJoined = await shift(users.cora, "merged", fans.four, "2026-12-16T05:00:00Z", "2026-12-16T06:00:00Z", { merged_into: shifts.coraOld });
  await work(users.anna, fans.one, "2026-12-20T07:00:00Z", "2026-12-20T14:50:00Z");
  await work(users.anna, fans.three, "2026-12-20T07:30:00Z", "2026-12-20T10:00:00Z");
  // Bella came on her day off, and the slot that goes on is Anna's.
  await work(users.bella, fans.two, "2026-12-20T14:00:00Z", "2026-12-20T14:50:00Z");
  await work(users.anna, fans.one, "2026-12-18T07:00:00Z", "2026-12-18T14:00:00Z");
  await work(users.bella, fans.two, "2026-12-18T14:30:00Z", "2026-12-18T21:30:00Z");
  await work(users.bella, fans.two, "2026-12-19T14:30:00Z", "2026-12-19T21:30:00Z");
  await work(users.annaSecond, fans.one, "2026-12-19T07:00:00Z", "2026-12-19T14:00:00Z");
  await work(users.cora, fans.four, "2026-12-16T07:00:00Z", "2026-12-16T14:00:00Z");

  // ── Sales ──────────────────────────────────────────────────────────────────

  let count = 0;
  const sale = async (of: typeof fans.one, at: string, mills: number, more: Record<string, unknown> = {}) => {
    count += 1;
    return insert("transactions", {
      platform_account_id: of.pageId, fan_id: of.id, transaction_id: `sale-${count}`, raw_type: "message", canonical_type: "tip", transaction_state: "posted", raw_status: "done",
      gross_amount_mills: mills * 5 / 4, source_destination_amount_mills: mills * 5 / 4, creator_net_amount_mills: mills, platform_fee_mills: mills / 4, occurred_at: at,
      sender_id: of.ref, source: of.pageId === pages.side ? "chatspace:ws" : "fansly:rest", currency: "USD", ...more,
    });
  };
  const bought = (message: string) => ({ canonical_type: "message_purchase", correlation_id: `offer-${message}` });
  const sales = {
    video: await sale(fans.one, "2026-12-20T09:10:00Z", 20_000, bought(video)),
    // Dora's, bought in Anna's shift: it waits a week for Dora's next one.
    waits: await sale(fans.two, "2026-12-20T09:30:00Z", 40_000, bought(lateVideo)),
    postTip: await sale(fans.one, "2026-12-20T10:00:00Z", 60_000, { correlation_id: "610" }),
    given: await sale(fans.one, "2026-12-20T11:00:00Z", 80_000),
    disputed: await sale(fans.three, "2026-12-20T09:00:00Z", 24_000),
    before: await sale(fans.one, "2026-12-20T03:00:00Z", 16_000),
    counted: await sale(fans.two, "2026-12-18T16:00:00Z", 100_000),
    halved: await sale(fans.two, "2026-12-18T17:00:00Z", 48_000),
    confirmed: await sale(fans.one, "2026-12-18T09:00:00Z", 36_000),
    checked: await sale(fans.two, "2026-12-19T16:00:00Z", 28_000),
    waitsForReport: await sale(fans.one, "2026-12-19T09:00:00Z", 12_000),
    gone: await sale(fans.four, "2026-12-18T09:00:00Z", 32_000),
    old: await sale(fans.four, "2026-12-16T09:00:00Z", 44_000),
    // Nobody worked then; Anna knows the fan.
    nobodys: await sale(fans.one, "2026-12-20T04:00:00Z", 8_000),
    // Nora's, bought the day after she left.
    left: await sale(fans.two, "2026-12-20T09:40:00Z", 52_000, bought(leftVideo)),
    unlocked: await sale(fans.three, "2026-12-20T10:30:00Z", 20_000, { canonical_type: "message_purchase" }),
    lookedIn: await sale(fans.six, "2026-12-20T04:58:30Z", 4_000),
    // Of two who work, neither wrote to the fan: whose slot goes on.
    junction: await sale(fans.five, "2026-12-20T14:20:00Z", 56_000),
    // Under the pot's post too, but it has paid for a chargeback of the pot's.
    absorbed: await sale(fans.one, "2026-12-20T10:20:00Z", 10_000, { correlation_id: "611" }),
  };
  for (const [message, to] of [[video, fans.one], [lateVideo, fans.two], [leftVideo, fans.two]] as const) {
    await insert("message_media_offers", {
      page_id: to.pageId, platform: "fansly", message_ref: message, offer_ordinal: 0, media_offer_ref: `offer-${message}`, bundle_ref: `bundle-${message}`, conversation_ref: to.chat, fan_platform_user_id: to.ref,
      message_created_at: "2026-12-19T10:00:00Z", price_mills: 25_000, purchase_state: "purchased", ...observed,
    });
    await insert("media_orders", {
      page_id: to.pageId, platform: "fansly", media_offer_ref: `offer-${message}`, buyer_platform_user_id: to.ref, occurred_at: { [video]: "2026-12-20T09:10:00Z", [lateVideo]: "2026-12-20T09:30:00Z" }[message] ?? "2026-12-20T09:40:00Z", order_ref: `order-${message}`,
      conversation_ref: to.chat, message_ref: message, ...observed,
    });
    await insert("media_offer_locations", {
      page_id: to.pageId, platform: "fansly", location_ref: `place-${message}`, media_offer_ref: `offer-${message}`, bundle_ref: `bundle-${message}`, correlation_ref: `offer-${message}`,
      created_at_platform: "2026-12-19T10:00:00Z", ...observed,
    });
  }
  await insert("page_automated_messages", { page_id: pages.main, platform: "fansly", automation_ref: "hello", message_text: "Welcome to my page", ...observed });

  const pot = await insert("pots", {
    code: "mia", name: "Mia", model_id: mia, page_ids: [pages.main], opens_on: "2026-11-01", participants_mode: "listed", formula: { kind: "equal" },
    participants: ["anna", "bella"].map((personCode) => ({ personCode, fromDay: "2026-11-01", toDay: null })),
  });
  await pool.query("insert into pots_switch (id, pots_from, set_by) values (true, '2026-11-20', 'owner') on conflict (id) do update set pots_from = excluded.pots_from");
  await insert("creator_posts", { account_id: pages.main, platform: "fansly", platform_post_id: "600", published_at: "2026-12-15T00:00:00Z", ...observed });
  await insert("pot_post_bindings", { page_id: pages.main, platform_post_id: "600", pot_id: pot, starts_at: "2026-12-15T00:00:00Z" });
  for (const [tip, mills, at] of [["610", 75_000, "2026-12-20T10:00:00Z"], ["611", 12_500, "2026-12-20T10:20:00Z"]] as const) {
    await insert("creator_post_tips", {
      account_id: pages.main, platform: "fansly", platform_post_id: "600", platform_tip_id: tip, tip_sender_platform_user_id: fans.one.ref, post_tip_amount_mills: mills, occurred_at: at, ...observed,
    });
  }

  // ── Reports ────────────────────────────────────────────────────────────────

  const line = (id: number, mills: number, more: Record<string, unknown> = {}) => ({
    transactionId: id, offPlatformId: null, group: "mine", pageLabel: "mia-1", kind: "tip", occurredAt: "2026-12-18T16:00:00.000Z", netMills: mills, amountMills: mills, statement: null,
    shareWithUserId: null, note: null, added: false, disputed: false, alreadyIn: null, rule: { home: "shift", reason: "holder", shareMills: mills, toUserId: null, senderUserId: null }, ...more,
  });
  const handin = (userId: number, personId: number, shiftId: number, day: string, more: Record<string, unknown> = {}) =>
    insert("shift_handins", { shift_id: shiftId, user_id: userId, person_id: personId, report_date: day, comment: "", ...more });
  const counted = (at: string, version: number) => ({ state: "submitted", current_version: version, submitted_at: at, phase: "counted", phase_at: at });
  const reports = {
    annaGoing: await handin(users.anna, people.anna, shifts.annaGoing, "2026-12-20", { comment: "A slow start", draft_updated_at: "2026-12-20T12:00:00Z" }),
    annaConfirm: await handin(users.anna, people.anna, shifts.annaConfirm, "2026-12-18", { phase: "confirm", phase_at: "2026-12-18T15:10:00Z", comment: "Quiet" }),
    bellaCounted: await handin(users.bella, people.bella, shifts.bellaCounted, "2026-12-18", {
      ...counted("2026-12-18T22:00:00Z", 2), comment: "Fan two is back", model_comments: { mia: "Fan two is back" }, post_copied_at: "2026-12-18T22:05:00Z", post_copied_version: 1,
    }),
    bellaChecking: await handin(users.bella, people.bella, shifts.bellaChecking, "2026-12-19", { phase: "checking", phase_at: "2026-12-20T14:55:00Z", comment: "See fan two" }),
    coraDropped: await handin(users.cora, people.cora, shifts.coraDropped, "2026-12-18", counted("2026-12-18T15:00:00Z", 1)),
  };
  // What the lead wrote to Bella of the shift she handed in.
  await insert("review_notes", { shift_id: shifts.bellaCounted, chatter_user_id: users.bella, author_user_id: users.lena, text: "Well done" });
  const reviewer = await insert("agent_keys", { name: "reviewer", key_prefix: "test", key_digest: "1".repeat(64), capabilities: ["review:shift_reports"], page_ids: [pages.main], expires_at: "2027-12-01T00:00:00Z", created_by: users.boss });
  await insert("person_agent_keys", { agent_key_id: reviewer, person_id: await insert("people", { code: "reviewer", display_name: "Проверка", kind: "agent", role: "agent", state: "working", origin: "owner" }) });

  const version = (handinId: number, shiftId: number, number: number, lines: ReturnType<typeof line>[], more: Record<string, unknown>) => {
    const totals = new Map<string, number>();
    for (const one of lines) totals.set(one.pageLabel, (totals.get(one.pageLabel) ?? 0) + one.amountMills);
    return insert("shift_handin_versions", {
      handin_id: handinId, shift_id: shiftId, version: number, door: "workboard", total_mills: [...totals.values()].reduce((sum, one) => sum + one, 0), rule_version: "2026-12-19.2",
      pages: [...totals].map(([pageLabel, amountMills]) => ({ pageLabel, amountMills })), lines, off_platform: [], ...more,
    });
  };
  // Counted, and one sale of it halved by a decision since.
  await version(reports.bellaCounted, shifts.bellaCounted, 2, [line(sales.counted, 100_000, { note: "Asked for more" }), line(sales.halved, 24_000, { settled: "owner" })], {
    actor_user_id: users.boss, submitted_at: "2026-12-19T08:00:00Z", report_date: "2026-12-18", comment: "Fan two is back", made_for: { kind: "decision", decisionId: 1, transactionId: sales.halved, outcome: "half" },
  });
  await version(reports.bellaCounted, shifts.bellaCounted, 1, [line(sales.counted, 100_000, { note: "Asked for more" }), line(sales.halved, 48_000)], {
    door: "telegram", agent_key_id: reviewer, telegram_message_ref: "-1001:5", telegram_sender_id: 77, actor_user_id: users.bella, submitted_at: "2026-12-18T22:00:00Z", report_date: "2026-12-18", comment: "Fan two is back",
  });
  await version(reports.coraDropped, shifts.coraDropped, 1, [line(sales.gone, 32_000, { pageLabel: "ada-1" })], { actor_user_id: users.cora, submitted_at: "2026-12-18T15:00:00Z", report_date: "2026-12-18" });
  await insert("shift_handin_post_copies", { handin_id: reports.bellaCounted, model_slug: "mia", version: 1, copied_at: "2026-12-18T22:05:00Z" });

  const candidate = (handinId: number, made: string, lines: ReturnType<typeof line>[], more: Record<string, unknown>) => insert("shift_handin_candidates", {
    handin_id: handinId, number: 1, made_at: made, cutoff_at: made, door: "workboard", total_mills: lines.reduce((sum, one) => sum + one.amountMills, 0), rule_version: "2026-12-19.2",
    pages: [{ pageLabel: "mia-1", amountMills: lines.reduce((sum, one) => sum + one.amountMills, 0) }], lines, comment: "See fan two", expected_reviewer_person_id: people.lena,
    hub_check: [{ pageLabel: "mia-1", state: "matched", foundCount: 0, foundMills: 0, at: made }], hub_checked_at: made, ...more,
  });
  const candidates = {
    // Handed in five minutes ago: Gengar still reads it.
    bella: await candidate(reports.bellaChecking, "2026-12-20T14:55:00Z", [line(sales.checked, 28_000)], { actor_user_id: users.bella }),
    anna: await candidate(reports.annaConfirm, "2026-12-18T15:00:00Z", [line(sales.confirmed, 36_000)], { actor_user_id: users.anna, gengar_answered_at: "2026-12-18T15:10:00Z", gengar_clean: false }),
  };
  const proposal = (id: number, more: Record<string, unknown>) => insert("shift_handin_proposals", { candidate_id: candidates.anna, handin_id: reports.annaConfirm, transaction_id: id, agent_key_id: reviewer, why: "Bella wrote last", ...more });
  await proposal(sales.confirmed, { kind: "owner_change", from_word: "rule", to_word: "give", to_user_id: users.bella, delta_mills: -36_000 });
  await proposal(sales.confirmed, { kind: "note", note: "A long talk before it" });

  const mark = (handinId: number, id: number, more: Record<string, unknown>) => insert("shift_handin_marks", { handin_id: handinId, transaction_id: id, updated_by_user_id: users.anna, updated_at: "2026-12-20T12:00:00Z", ...more });
  await mark(reports.annaGoing, sales.given, { statement: "share", share_with_user_id: users.bella, note: "We did it together" });
  await mark(reports.annaGoing, sales.before, { statement: "give", to_user_id: users.bella });
  await mark(reports.bellaChecking, sales.before, { note: "He will be back" });
  await insert("off_platform_sales", { handin_id: reports.annaGoing, user_id: users.anna, page_id: pages.main, amount_mills: 30_000, from_whom: "A fan", what_for: "A call", created_by_user_id: users.anna, created_at: "2026-12-20T12:00:00Z" });
  await insert("sale_sightings", { page_id: pages.main, platform_ref: "seen-1", kind: "tip", fan_ref: fans.one.ref, fan_name: "one", occurred_at: "2026-12-20T13:00:00Z", net_mills: 5_000, seen_by_user_id: users.anna, first_seen_at: "2026-12-20T13:00:00Z" });
  await insert("object_events", { object_type: "shift_report", object_id: String(reports.annaConfirm), event: "shift_report.signature_declined", actor_user_id: users.anna, door: "workboard", created_at: "2026-12-18T15:05:00Z" });

  // ── Words and decisions on the sales ───────────────────────────────────────

  const claim = (id: number, more: Record<string, unknown>) => insert("sale_claims", { transaction_id: id, kind: "claim", statement: "mine", claimed_at: "2026-12-20T10:00:00Z", ...more });
  await setConfigOverride(app.db, { key: "saleArbiterMinutes", value: 360, userId: null, groupId: randomUUID() });
  const claims = {
    // A colleague took it by their word: Anna may object for a week.
    taken: await claim(sales.video, { page_id: pages.main, claimant_user_id: users.bella, claimant_handin_id: reports.bellaChecking, state: "agreed", side_user_id: users.anna, side_shift_id: shifts.annaGoing, silence_at: "2026-12-20T10:00:00Z", claimant_note: "I sold it" }),
    // On Gengar's line until his moment.
    disputed: await claim(sales.disputed, { page_id: pages.side, claimant_user_id: users.anna, origin: "move", state: "owner", side_user_id: users.bella, answer: "disagree", answered_at: "2026-12-20T10:30:00Z", answered_by_user_id: users.bella, escalated_at: "2026-12-20T10:30:00Z", escalated_why: "disagree", arbiter_until: "2026-12-20T16:00:00Z" }),
  };
  const decision = (id: number, pageId: number, more: Record<string, unknown>) => insert("sale_owner_decisions", { transaction_id: id, page_id: pageId, kind: "split", outcome: "said", decided_at: "2026-12-19T08:00:00Z", source: "agent", ...more });
  const halves = [{ userId: users.bella, percent: 50 }, { userId: users.anna, percent: 50 }];
  const decisions = {
    halved: await decision(sales.halved, pages.main, { shares: halves, outcome: "half", source: "dispute", decided_by_user_id: users.boss, line: 3, note: "Both wrote" }),
    // Given to Cora, who has no shift for it yet.
    arriving: await decision(sales.old, pages.far, { shares: [{ userId: users.cora, percent: 100 }], decided_by_user_id: users.lena, line: 1, moved_by_user_id: users.lena }),
  };
  await insert("sale_decision_deliveries", { decision_id: decisions.halved, recipient_user_id: users.anna, state: "pending" });
  await insert("sale_decision_deliveries", { decision_id: decisions.halved, recipient_user_id: users.bella, state: "applied", shift_id: shifts.bellaCounted, report_date: "2026-12-18" });
  await insert("sale_decision_deliveries", { decision_id: decisions.arriving, recipient_user_id: users.cora, state: "pending" });

  const reversal = await insert("payment_reversals", {
    platform_account_id: pages.main, platform: "fansly", kind: "chargeback", event_key: "reversal-1", state: "linked", match_tier: "exact_id", fan_id: fans.two.id, original_transaction_row_id: sales.counted,
    gross_mills: 125_000, net_mills: 100_000, sale_at: "2026-12-18T16:00:00Z", reversed_at: "2026-12-19T20:00:00Z", reversed_at_basis: "platform", first_seen_at: "2026-12-19T21:00:00Z", telegram_state: "sent",
  });
  await insert("reversal_deductions", {
    reversal_id: reversal, transaction_id: sales.counted, page_id: pages.main, target: "person", person_id: people.bella, report_date: "2026-12-18", counted_base_mills: 100_000, base_mills: 50_000,
    decided_by_user_id: users.boss, decided_at: "2026-12-20T08:00:00Z",
  });
  const charge = await insert("reversal_deductions", {
    reversal_id: reversal, transaction_id: sales.counted, page_id: pages.main, target: "pot", pot_id: pot, counted_base_mills: 10_000, base_mills: 10_000, decided_by_user_id: users.boss, decided_at: "2026-12-20T08:00:00Z",
  });
  // A sale of a pot, all of it given to Nora, who has left: nobody is asked for it.
  await insert("payment_reversals", {
    platform_account_id: pages.main, platform: "fansly", kind: "refund", event_key: "reversal-2", state: "linked", match_tier: "exact_id", fan_id: fans.one.id, original_transaction_row_id: sales.postTip,
    gross_mills: 75_000, net_mills: 60_000, sale_at: "2026-12-20T10:00:00Z", reversed_at: "2026-12-20T12:00:00Z", reversed_at_basis: "platform", first_seen_at: "2026-12-20T12:00:00Z", telegram_state: "sent",
  });
  const order = await insert("custom_orders", { page_id: pages.main, fan_id: fans.two.id, origin: "workboard", price_mills: 125_000 });
  await insert("custom_order_payments", { transaction_id: sales.counted, order_id: order });

  // Whose each sale is, by the rule itself.
  await refreshSaleHomes(app.db, { from: new Date("2026-12-16T00:00:00+03:00"), to: REPORTS_NOW, now: REPORTS_NOW });
  // Its home is not written yet: once the pot's, it would stay the pot's.
  await pool.query("delete from sale_homes where transaction_id = $1", [sales.absorbed]);
  await insert("pot_charge_absorptions", { deduction_id: charge, pot_id: pot, donor_transaction_id: sales.absorbed, donor_sale_day: "2026-12-20", base_mills: 10_000 });
  // Its day and why the pot has it are taken off the sale's home.
  const distribution = await insert("pot_distributions", { pot_id: pot, day: "2026-12-20", formula: { kind: "equal" }, base_mills: 60_000, lines: [{ personCode: "nora", baseMills: 60_000, basis: "equal" }], posted_at: "2026-12-20T11:00:00Z" });
  await insert("pot_distribution_parts", { distribution_id: distribution, transaction_id: sales.postTip, page_id: pages.main, base_mills: 60_000 });

  return { users, people, pages, fans, shifts, sales, reports, candidates, claims, decisions };
}

export const daysBefore = (days: number) => new Date(REPORTS_NOW.getTime() - days * DAY_MS).toISOString().slice(0, 10);
