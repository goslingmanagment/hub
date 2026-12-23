import { findCustomFinding } from "@agency_hub_core/db";

import type { AppContext } from "../../apps/runtime/src/bootstrap.ts";
import { principalOfLogin, type HumanAuthPrincipal } from "../../apps/runtime/src/services/auth.ts";
import type { StartedTestDatabase } from "./db.ts";

/**
 * The customs of an invented agency, for the tests of their rows: a row in every table they are made of, and orders in the
 * states where each column says something. The bench tries the first three rows of a table, so those come first, and
 * `object_events` is written last: what an agent said of a finding holds only while the rest stays as it was.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const HASH = "a".repeat(64);

export interface CustomsFixture {
  readers: Record<"boss" | "lena" | "rita" | "kate" | "anna", HumanAuthPrincipal>;
  pages: { mia: number; miaOf: number; ada: number };
  fans: { bob: number; bobToo: number; rob: number; olly: number };
  orders: Record<"shot" | "reversed" | "nowhere" | "recorded" | "closed" | "given" | "cancelled" | "atModel" | "old" | "held", number>;
  findings: Record<"read" | "dismissed" | "bought" | "alone" | "ordered" | "pageless", number>;
  users: Record<string, number>;
}

export async function seedCustoms(app: AppContext, testDb: Pick<StartedTestDatabase, "pool">, now: Date): Promise<CustomsFixture> {
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  /** One row, `id` of it when the table has one. */
  const put = async (table: string, row: Record<string, unknown>): Promise<number> => {
    const names = Object.keys(row);
    const { rows } = await testDb.pool.query<{ row: { id?: number } }>(
      `insert into ${table} as t (${names.map((name) => `"${name}"`).join(", ")}) values (${names.map((_, at) => `$${at + 1}`).join(", ")}) returning to_jsonb(t) as row`,
      Object.values(row).map((value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? JSON.stringify(value) : value)),
    );
    return Number(rows[0]!.row.id ?? 0);
  };

  const [mia, ada] = [await put("models", { slug: "mia", name: "Mia" }), await put("models", { slug: "ada", name: "Ada" })];
  const pages = {
    mia: await put("pages", { model_id: mia, platform: "fansly", label: "mia-1" }),
    miaOf: await put("pages", { model_id: mia, platform: "onlyfans", label: "mia-of" }),
    ada: await put("pages", { model_id: ada, platform: "fansly", label: "ada-1" }),
  };

  // Anna took the shot order, Zoe is on shift on its page now, Kate shoots for Mia, Lena leads Mia's team, Rita leads every
  // page's customs, Nick is invited and has not come yet.
  const users: Record<string, number> = {};
  const people: Record<string, number> = {};
  for (const [name, role, state] of [
    ["anna", "chatter", "working"], ["lena", "team_lead", "working"], ["kate", "content_manager", "working"], ["zoe", "chatter", "working"],
    ["rita", "chatter", "working"], ["boss", "owner", "working"], ["nick", "chatter", "invited"],
  ] as const) {
    users[name] = await put("users", { username: name, role, password_hash: state === "invited" ? null : "not a hash" });
    people[name] = await put("people", { code: name, display_name: `${name[0]!.toUpperCase()}${name.slice(1)} P.`, role, state });
    await put("person_logins", { user_id: users[name], person_id: people[name] });
  }
  for (const [name, page] of [["anna", pages.mia], ["kate", pages.mia], ["zoe", pages.mia], ["lena", pages.miaOf], ["nick", pages.ada]] as const) {
    await put("person_working_pages", { person_id: people[name], page_id: page, position: 0 });
  }
  await put("team_roles", { person_id: people["lena"], model_id: mia, kind: "lead" });
  await put("team_roles", { person_id: people["rita"], model_id: ada, kind: "customs" });
  await put("team_roles", { person_id: people["nick"], model_id: ada, kind: "lead" });
  await put("person_rights", { person_id: people["rita"], right: "customs_lead" });
  const key = (name: string) => put("agent_keys", { name, key_prefix: `ahk_${name}`, key_digest: name.repeat(8), expires_at: new Date(now.getTime() + 30 * DAY).toISOString() });
  const [reader, sorter, cleaner] = [await key("Reader"), await key("Sorter"), await key("Cleaner")];

  // Bob has two accounts. Olly is of OnlyFans, where the chat is the fan's own number.
  const fan = (platform: string, ref: string, name: string) => put("fans", { platform, platform_user_id: ref, username: name.toLowerCase(), display_name: name });
  const fans = { bob: await fan("fansly", "7001", "Bob"), bobToo: await fan("fansly", "7002", "Bobby"), olly: await fan("onlyfans", "7003", "Olly"), rob: await fan("fansly", "7004", "Rob") };
  await put("fan_links", { fan_id: fans.bob, other_fan_id: fans.bobToo, decision: "same", reason_kind: "same_alias", decided_by_user_id: users["boss"] });
  const thread = (page: number, fanId: number, chat: string, partner: string) => put("page_dm_threads", {
    platform_account_id: page, fan_id: fanId, platform_conversation_id: chat, partner_platform_user_id: partner, message_coverage_status: "complete", last_message_at: ago(HOUR),
  });
  await thread(pages.mia, fans.bob, "8001", "7001");
  const ollyThread = await thread(pages.miaOf, fans.olly, "7003", "7003");
  await thread(pages.mia, fans.bobToo, "8002", "7002");

  const message = (row: Record<string, unknown>) => put("message_archive", { platform: "fansly", account_id: pages.mia, conversation_ref: "8001", fan_native_id: "7001", message_type: 1, ...row });
  const proof = await message({ message_ref: "9001", sender_role: "fan", occurred_at: ago(20 * HOUR), text_plain: "so when is my custom ready?" });
  const file = await message({
    message_ref: "9002", sender_role: "model", is_sent_by_me: true, occurred_at: ago(30 * HOUR), text_plain: "here it is", price_mills: 30_000, media_metadata: "[{}]",
  });
  // A tip whose words only the message has.
  await message({
    message_ref: "9003", sender_role: "fan", occurred_at: ago(50 * HOUR), is_tip: true, tip_amount_mills: 20_000, tip_text_plain: "for the second one",
    conversation_ref: "8002", fan_native_id: "7002",
  });
  const again = await message({ message_ref: "9004", sender_role: "model", is_sent_by_me: true, occurred_at: ago(28 * HOUR), price_mills: 15_000, media_metadata: "[{}, {}]" });
  const ollyFile = await message({
    platform: "onlyfans", account_id: pages.miaOf, conversation_ref: "7003", fan_native_id: "7003", message_ref: "9005", sender_role: "model", is_sent_by_me: true,
    occurred_at: ago(26 * HOUR), price_mills: 40_000, media_metadata: "[{}]",
  });
  const seen = { first_observed_at: ago(26 * HOUR), last_observed_at: ago(26 * HOUR), content_hash: HASH, source_event_id: 1, source_observation_id: 1, source_account_seq: 1 };
  const offer = (ref: string, state: string) => put("message_media_offers", {
    page_id: pages.mia, platform: "fansly", message_ref: ref, offer_ordinal: 0, media_offer_ref: `offer-${ref}`, conversation_ref: "8001",
    message_created_at: ago(28 * HOUR), price_mills: 15_000, purchase_state: state, ...seen,
  });
  await offer("9002", "purchased");
  await offer("9004", "unknown");
  await put("media_orders", {
    page_id: pages.mia, platform: "fansly", media_offer_ref: "offer-9004", buyer_platform_user_id: "7001", occurred_at: ago(27 * HOUR), message_ref: "9004", ...seen,
  });
  await put("page_dm_messages", {
    conversation_id: ollyThread, platform_account_id: pages.miaOf, platform_message_id: "9005", created_at: ago(26 * HOUR), purchased_at: ago(25 * HOUR), sender_role: "model",
  });

  const sale = (row: Record<string, unknown>) => put("transactions", {
    platform_account_id: pages.mia, raw_type: "1", canonical_type: "tip", transaction_state: "posted", raw_status: "ok", source: "fansly:rest",
    gross_amount_mills: 25_000, source_destination_amount_mills: 25_000, creator_net_amount_mills: 20_000, ...row,
  });
  const offered = await sale({ fan_id: fans.bob, transaction_id: "s-1", correlation_id: "tip-1", occurred_at: ago(40 * HOUR) });
  const taken = await sale({ fan_id: fans.rob, transaction_id: "s-2", canonical_type: "message_purchase", occurred_at: ago(3 * DAY) });
  await sale({ fan_id: fans.rob, transaction_id: "s-2:reversal", canonical_type: "chargeback", occurred_at: ago(2 * DAY), is_active: false });
  await sale({ fan_id: fans.bobToo, transaction_id: "s-4", occurred_at: ago(50 * HOUR), gross_amount_mills: 20_000 });
  const paid = await sale({ fan_id: fans.bob, transaction_id: "s-5", correlation_id: "tip-5", occurred_at: ago(4 * DAY), gross_amount_mills: 60_000 });
  const tip = (id: string, text: string) => put("transaction_tip_contexts", {
    account_id: pages.mia, platform: "fansly", platform_tip_id: id, captured_conversation_ref: "8001", tip_message_text: text, tip_message_captured_at: ago(DAY),
    occurred_at: ago(40 * HOUR), sender_platform_user_id: "7001", captured_at: ago(DAY), provenance: "fansly_dm_tip_sidecar",
  });
  await tip("tip-1", "for a custom");
  await tip("tip-5", "the custom we agreed");
  await put("client_send_attributions", {
    platform: "fansly", page_id: pages.mia, platform_message_id: "9102", fan_ref: "7004", user_id: users["anna"], source: "fansly-extension", priced: false, with_media: true,
    observed_at: ago(DAY),
  });

  const order = (row: Record<string, unknown>) => put("custom_orders", {
    page_id: pages.mia, origin: "workboard", created_at: ago(6 * DAY), updated_at: ago(HOUR), state_at: ago(2 * DAY), card: { task: "A clip", duration: "5 min" }, ...row,
  });
  const daysOn = (days: number) => new Date(now.getTime() + days * DAY).toISOString().slice(0, 10);
  const orders = {
    shot: await order({
      fan_id: fans.bob, state: "shot", accepted_by_user_id: users["anna"], deadline_on: daysOn(1), price_mills: 90_000, parts_done: ["video"], source_text: "the card as it came",
      state_note: "ready", state_ref: "tg:models/12",
    }),
    reversed: await order({
      fan_id: fans.rob, state: "given", given_message_ref: "9102", given_at: ago(DAY), conversation_ref: "8004", accepted_by_user_id: users["nick"],
    }),
    nowhere: await order({ page_id: null, buyer: "somebody", state: "recorded" }),
    recorded: await order({ fan_id: fans.bobToo, state: "recorded", deadline_on: daysOn(-2), deadline_default: true, fan_asked_at: ago(5 * HOUR), fan_asked_ref: "9001" }),
    closed: await order({ fan_id: fans.bob, state: "closed", given_at: ago(13 * DAY), state_at: ago(10 * DAY) }),
    given: await order({ page_id: pages.ada, state: "given", given_at: ago(DAY), fan_erased_at: ago(DAY), buyer: "gone" }),
    cancelled: await order({ state: "cancelled", state_at: ago(3 * DAY), buyer: "nobody" }),
    atModel: await order({ page_id: pages.miaOf, fan_id: fans.olly, state: "at_model", paid_word: { kind: "gift", note: "hers", by: "boss", at: ago(3 * DAY) } }),
    old: await order({ state: "closed", given_at: ago(60 * DAY), state_at: ago(45 * DAY), created_at: ago(70 * DAY), updated_at: ago(45 * DAY) }),
    held: await order({
      page_id: pages.ada, state: "at_model", hold_reason: "she is away", issue: { text: "two prices", by: "Reader", at: ago(DAY) }, sent_at: ago(DAY), sent_message_ref: "9300",
    }),
  };
  const link = (orderId: number, transactionId: number) => put("custom_order_payments", { order_id: orderId, transaction_id: transactionId, added_by_user_id: users["anna"] });
  await link(orders.shot, paid);
  await link(orders.reversed, taken);
  await put("custom_order_cards", { telegram_ref: "tg:work/1", order_id: orders.shot, posted_at: ago(6 * DAY) });
  await put("custom_order_cards", { telegram_ref: "tg:models/2", order_id: orders.shot, posted_at: ago(5 * DAY) });
  const word = (row: Record<string, unknown>) => put("custom_order_messages", { order_id: orders.shot, posted_at: ago(3 * DAY), ...row });
  await word({ telegram_ref: "tg:models/12", kind: "delivery", part: "video", complete: true, author: "Mia", excerpt: "done" });
  await word({ telegram_ref: "tg:models/13", kind: "revision", part: "video", excerpt: "a bit longer" });
  await word({ telegram_ref: "tg:models/14", kind: "revision", excerpt: "the light", done_at: ago(2 * DAY) });

  const finding = (row: Record<string, unknown>) => put("custom_findings", { page_id: pages.mia, fan_id: fans.bob, happened_at: ago(2 * DAY), created_at: ago(2 * DAY), ...row });
  const findings = {
    read: await finding({ source: "sale", ref: String(offered), amount_mills: 25_000, quote: "for a custom" }),
    dismissed: await finding({
      source: "work_chat", ref: "tg:work/9", status: "dismissed", dismiss_reason: "not_asked", resolved_at: ago(3 * DAY), resolved_by_agent_key_id: sorter, order_id: orders.closed,
    }),
    bought: await finding({ source: "fan_chat", ref: "9004", page_id: pages.miaOf, fan_id: fans.olly }),
    // Rob's chat is known by nothing: what stands here does so by his order alone.
    alone: await finding({ source: "fan_chat", ref: "9010", fan_id: fans.rob }),
    ordered: await finding({ source: "fan_chat", ref: "9011" }),
    pageless: await finding({ source: "work_chat", ref: "tg:work/10", page_id: null, fan_id: null, quote: "somebody asked" }),
  };
  // Out of the board: a person dismissed it, or an agent did long ago.
  await finding({ source: "work_chat", ref: "tg:work/11", status: "dismissed", dismiss_reason: "test", resolved_at: ago(DAY), resolved_by_user_id: users["boss"] });
  await finding({ source: "work_chat", ref: "tg:work/12", status: "dismissed", dismiss_reason: "test", resolved_at: ago(15 * DAY), resolved_by_agent_key_id: cleaner });

  const event = (row: Record<string, unknown>) => put("object_events", { created_at: ago(2 * HOUR), door: "api", ...row });
  const read = async (id: number, changes: Record<string, unknown>) => event({
    object_type: "custom_finding", object_id: String(id), event: "custom_finding.reviewed", actor_agent_key_id: sorter,
    changes: { revision: (await findCustomFinding(app.db, id))!.revision, ...changes },
  });
  const hash = async (id: number) => (await testDb.pool.query<{ hash: string }>("select md5(coalesce(text_plain, '')) as hash from message_archive where id = $1", [id])).rows[0]!.hash;
  await read(findings.read, { verdict: "delivery", proofId: proof, proofHash: await hash(proof), deliveryId: file, deliveryHash: await hash(file) });
  await event({
    object_type: "custom_order", object_id: String(orders.shot), event: "custom_order.payment", actor_agent_key_id: reader, changes: { transactionId: paid },
  });
  await event({ object_type: "custom_order", object_id: String(orders.cancelled), event: "custom_order.cancelled", door: "system", changes: { reason: "a repeat" } });
  await event({
    object_type: "custom_order", object_id: String(orders.shot), event: "custom_order.recorded", actor_user_id: users["anna"], on_behalf_of_user_id: users["boss"],
    door: "workboard", created_at: ago(6 * DAY),
  });
  await read(findings.bought, { verdict: "delivery", deliveryId: ollyFile, deliveryHash: await hash(ollyFile) });
  await read(findings.ordered, { verdict: "delivery", deliveryId: again, deliveryHash: await hash(again) });

  await put("shifts", {
    user_id: users["zoe"], state: "going", started_at: ago(3 * HOUR), ended_at: ago(5 * 60_000), worked_minutes: 170, messages: 12, report_date: ago(3 * HOUR).slice(0, 10),
    pages: "[{\"pageLabel\": \"mia-1\"}]",
  });
  await put("system_reporters", { reporter: "robot", place: "server", last_report_at: ago(HOUR), online_since: ago(DAY) });
  for (const [routine, at] of [["customs-reader", ago(HOUR)], ["customs-nightly", ago(9 * HOUR)]] as const) {
    await put("system_routines", {
      routine_key: routine, reporter: "robot", place: "server", title: routine, period_seconds: 1800, last_success_at: at, first_seen_at: ago(DAY), reported_at: ago(HOUR),
    });
  }

  const readers = {} as CustomsFixture["readers"];
  for (const name of ["boss", "lena", "rita", "kate", "anna"] as const) readers[name] = { ...(await principalOfLogin(app, users[name]!))!, authSessionId: 1 };
  return { readers, pages, fans, orders, findings, users };
}
