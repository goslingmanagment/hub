import { randomUUID } from "node:crypto";

import { OFAPI_CAPTURE_PROOF_POLICY_VERSION, replacePersonWorkingPages } from "@agency_hub_core/db";
import { millsFromDollars } from "@agency_hub_core/shared";

import type { WaitingLogin, WaitingTeams } from "./workboard-waiting.ts";

// The fans of «Пульс» for the tests of its rows: Mia's two Fansly pages and her OnlyFans one, and among them a row
// in every table the kinds hear of. The first three rows of a table are what helpers/workboard-rows.ts changes: the
// ones that say the most come first. Invented people and round amounts only.

const HOUR = 3_600_000;
export const PULSE_NOW = new Date("2026-12-14T09:30:30Z");
export type PulsePageName = "mia-1" | "mia-2" | "mia-of";
export type PulseFanName = "alex" | "ben" | "cole" | "dan" | "eve" | "winner" | "sister" | "gone" | "olga" | "oz";
interface Said { text: string; by?: WaitingLogin; type?: number; tip?: boolean; ref?: string }

export class PulseFans {
  readonly pages = {} as Record<PulsePageName, number>;
  readonly fans = {} as Record<PulseFanName, number>;
  private said = 0;

  private constructor(private readonly teams: WaitingTeams, readonly now: Date) {}

  static async found(teams: WaitingTeams, now: Date): Promise<PulseFans> {
    const pulse = new PulseFans(teams, now);
    await pulse.seed();
    return pulse;
  }

  /** So many hours before the bench's moment, on the second. */
  readonly ago = (hours: number): Date => new Date(this.now.getTime() - Math.round(hours * 3600) * 1000);
  readonly chat = (page: PulsePageName, fan: PulseFanName): string => `${Object.keys(this.pages).indexOf(page) + 3}0${this.fans[fan]}`;

  async insert(table: string, row: Record<string, unknown>): Promise<number> {
    const columns = Object.keys(row);
    const values = Object.values(row).map((value) => (typeof value === "object" && value !== null && !(value instanceof Date) && !Buffer.isBuffer(value) ? JSON.stringify(value) : value));
    const { rows } = await this.teams.query(
      `insert into ${table} (${columns.join(", ")}) values (${columns.map((_, at) => `$${at + 1}`).join(", ")}) returning to_jsonb(${table}.*) as row`, values);
    return Number((rows[0] as { row: { id?: number | string } }).row.id ?? 0);
  }

  /** A message of the chat, in the archive: the fan's, or with `by` the team's. Its number on the platform. */
  async say(page: PulsePageName, fan: PulseFanName, at: Date, { text, by, type = 1, tip = false, ref }: Said, sent = by !== undefined): Promise<string> {
    const { teams, pages, fans } = this;
    const platform = page === "mia-of" ? "onlyfans" : "fansly";
    const message = ref ?? String(500_000 + ++this.said);
    await this.insert("message_archive", {
      account_id: pages[page], platform, conversation_ref: this.chat(page, fan), message_ref: message, sender_role: sent ? "model" : "fan", is_sent_by_me: sent,
      occurred_at: at, text_plain: text, message_type: type, is_tip: tip,
    });
    await teams.query("update page_dm_threads set last_message_at=greatest(last_message_at,$3), last_fan_message_at=case when $4 then last_fan_message_at else greatest(last_fan_message_at,$3) end where platform_account_id=$1 and fan_id=$2",
      [pages[page], fans[fan], at, sent]);
    if (by !== undefined) {
      await this.insert("client_send_attributions", {
        platform, page_id: pages[page], platform_message_id: message, fan_ref: this.refOf(fan), conversation_ref: this.chat(page, fan), user_id: teams.users[by],
        source: "fansly-extension", priced: false, with_media: false, observed_at: at, observation_id: Number(message),
      });
    }
    return message;
  }

  readonly refOf = (fan: PulseFanName): string => String(7_000_000 + this.fans[fan]);

  private async fan(name: PulseFanName, dollars: number, on: PulsePageName[], ref?: string): Promise<void> {
    const { fans, pages } = this;
    fans[name] = await this.insert("fans", { platform: on[0] === "mia-of" ? "onlyfans" : "fansly", platform_user_id: randomUUID(), username: name, display_name: `${name} by name` });
    await this.teams.query("update fans set platform_user_id=$2 where id=$1", [fans[name], ref ?? this.refOf(name)]);
    for (const page of on) {
      await this.insert("page_fans", { fan_id: fans[name], platform_account_id: pages[page], account_probe_at: this.ago(20), account_probe_resolved: true, is_subscriber: true, external_presence_at: this.ago(3) });
      const gross = millsFromDollars(dollars);
      await this.insert("fan_spend_lifetime", { platform_account_id: pages[page], fan_id: fans[name], gross_amount_mills: gross, creator_net_amount_mills: gross, last_transaction_at: this.ago(500) });
      await this.insert("page_dm_threads", {
        platform_account_id: pages[page], fan_id: fans[name], platform_conversation_id: this.chat(page, name), partner_platform_user_id: ref ?? this.refOf(name), is_visible: true, history_state: "complete",
      });
    }
  }

  private pay(fan: PulseFanName, page: PulsePageName, dollars: number, hours: number, more: Record<string, unknown> = {}): Promise<number> {
    const gross = millsFromDollars(dollars);
    return this.insert("transactions", {
      platform_account_id: this.pages[page], fan_id: this.fans[fan], transaction_id: `t-${fan}-${hours}`, raw_type: "7000", canonical_type: "message_purchase", transaction_state: "posted", raw_status: "2",
      gross_amount_mills: gross, source_destination_amount_mills: gross, creator_net_amount_mills: gross, occurred_at: this.ago(hours), source: "harvest", currency: "USD", ...more,
    });
  }

  private async seed(): Promise<void> {
    const { teams, pages, fans, ago } = this;
    const { users } = teams;
    pages["mia-1"] = teams.pages["mia-1"];
    pages["mia-2"] = teams.pages["mia-2"];
    pages["mia-of"] = await this.insert("pages", { model_id: teams.models.mia, platform: "onlyfans", label: "mia-of", external_page_id: "9009", status: "active" });
    for (const [i, page] of (["mia-1", "mia-2"] as const).entries()) {
      await teams.query("update pages set external_page_id=$2, platform='fansly', status='active' where id=$1", [pages[page], `900${i + 1}`]);
    }
    // Anna works all three, Carl the first alone. Conversations are read where a person works and their login has the page.
    await teams.givePage("anna", "mia-2");
    await this.insert("user_page_assignments", { user_id: users.anna, platform_account_id: pages["mia-of"] });
    await replacePersonWorkingPages(teams.app.db, teams.people.anna, [pages["mia-1"], pages["mia-2"], pages["mia-of"]]);

    await this.fan("alex", 700, ["mia-1", "mia-2"]);
    await this.fan("ben", 300, ["mia-1"]);
    await this.fan("cole", 250, ["mia-1"]);
    await this.fan("dan", 120, ["mia-1", "mia-2"]);
    await this.fan("eve", 90, ["mia-1"]);
    await this.fan("winner", 60, ["mia-1"]);
    await this.fan("sister", 40, ["mia-1"], "9002");
    await this.fan("gone", 800, ["mia-1"]);
    await this.fan("olga", 500, ["mia-of"]);
    await this.fan("oz", 100, ["mia-of"]);
    await teams.query("update fans set deleted_detected_at=$2 where id=$1", [fans.gone, ago(900)]);
    // Two faces, one of an account that is no more, and the page's own.
    for (const [owner, id, digit] of [["fan_id", fans.alex, "a"], ["fan_id", fans.gone, "b"], ["page_id", pages["mia-1"], "c"]] as const) {
      await this.insert("avatars", {
        [owner]: id, source_ref: "1", observed_at: ago(30), image: Buffer.from("a face"), image_ref: "1", image_sha256: digit.repeat(64), key: digit.repeat(32),
      });
    }

    // One text to five chats within an hour: a mailing, though the archive has not got the fifth yet.
    const hour = Math.floor(ago(48).getTime() / HOUR) * HOUR;
    const mailing = async (fan: PulseFanName, minute: number) => this.say("mia-1", fan, new Date(hour + minute * 60_000), { text: "New set tonight, my loves" }, true);
    await mailing("alex", 0);

    // Alex, ten days of a talk and Anna's word under it; Lena wrote to him from the other page since.
    const post = "Only today https://fansly.com/post/8000";
    const thanks = await this.say("mia-1", "alex", ago(150), { text: "How did the exam go?", by: "anna" });
    await this.say("mia-1", "alex", ago(151), { text: "I have an exam tomorrow, wish me luck" });
    await this.say("mia-1", "cole", ago(20), { text: post, by: "carl" });
    for (let day = 1; day <= 9; day += 1) {
      await this.say("mia-1", "alex", ago(151 + 24 * day), { text: `A thought number ${day}` });
      await this.say("mia-1", "alex", ago(150.5 + 24 * day), { text: `An answer number ${day}`, by: day % 2 === 0 ? "anna2" : "carl" });
    }
    await this.say("mia-2", "alex", ago(60), { text: "And here I am too" });
    await this.say("mia-2", "alex", ago(50), { text: "Good to see you here, love", by: "lena" });
    // A year of silence before the tail, on both sides; the week the calibration looks at.
    await this.say("mia-2", "dan", ago(24 * 200), { text: "Hello from the spring" });
    await this.say("mia-2", "dan", ago(24 * 199), { text: "And to you, dear", by: "anna" });
    await this.say("mia-2", "dan", ago(24 * 188), { text: "Page news", type: 2, ref: "609900" }, true);
    await this.say("mia-1", "ben", ago(300), { text: "Will you be around on Friday?" });
    await this.say("mia-1", "ben", ago(299), { text: "All evening for you", by: "anna2" });
    await this.say("mia-1", "cole", ago(400), { text: "Make me a video please" });
    await this.say("mia-1", "cole", ago(399), { text: "What should be in it?", by: "carl" });
    await this.say("mia-1", "dan", ago(100), { text: "ok" });
    await this.say("mia-1", "eve", ago(1000), { text: "hi there" });
    // The page's own greeting: nobody of the team sent it.
    await this.say("mia-1", "eve", ago(999), { text: "Welcome to my little page" }, true);
    for (const fan of ["olga", "oz"] as const) {
      await this.say("mia-of", fan, ago(200), { text: "Just got home" });
      await this.say("mia-of", fan, ago(190), { text: "How was the way?", by: "carl" });
    }

    for (const [i, fan] of (["ben", "cole", "dan"] as const).entries()) await mailing(fan, i + 1);

    // On the socket: the mailing's fifth and Ben's last word, both ahead of the archive; Anna's answer to Alex, in both; one of
    // the page's, deleted there.
    const live = (page: PulsePageName, fan: PulseFanName, ref: string, row: Record<string, unknown>) => this.insert("dm_live_messages", {
      page_id: pages[page], platform_message_id: ref, platform_conversation_id: this.chat(page, fan), sender_platform_user_id: this.refOf(fan), is_sent_by_page: false,
      message_type: 1, source_received_at: ago(1), decoder_version: 1, ...row,
    });
    await live("mia-1", "eve", "600000", { created_at: new Date(hour + 300_000), content: "New set tonight, my loves", is_sent_by_page: true, sender_platform_user_id: "9001" });
    await live("mia-1", "ben", "600001", { created_at: ago(1), content: "Are you awake?" });
    await live("mia-1", "alex", thanks, { created_at: ago(150), content: "How did the exam go?", is_sent_by_page: true, sender_platform_user_id: "9001", confirmed_at: ago(149), confirm_outcome: "match", confirm_source: "message_archive" });
    const taken = await this.say("mia-1", "cole", ago(19), { text: "A word taken back", by: "carl" });
    await live("mia-1", "cole", taken, { created_at: ago(19), content: "A word taken back", is_sent_by_page: true, sender_platform_user_id: "9001", confirmed_at: ago(18), confirm_outcome: "match", confirm_source: "message_archive", deleted_at: ago(18) });

    const at = (hours: number) => ago(hours).getTime() / 1000;
    const thread = async (page: PulsePageName, fan: PulseFanName) =>
      Number(((await teams.query("select id from page_dm_threads where platform_account_id=$1 and fan_id=$2", [pages[page], fans[fan]])).rows[0] as { id: string }).id);
    const [alex, cole, dan] = [await thread("mia-1", "alex"), await thread("mia-1", "cole"), await thread("mia-1", "dan")];
    // Both paths to a live hand: a working chatter with a page grant and the team's lead.
    // Changes to the person, the login, the grant or the team must retire the hand on every sibling.
    for (const [member, chat, user] of [[fans.alex, alex, users.anna], [fans.eve, await thread("mia-1", "eve"), users.lena], [fans.ben, await thread("mia-1", "ben"), users.carl]] as const) {
      await this.insert("fan_contact_entries", {
        model_id: teams.models.mia, page_id: pages["mia-1"], thread_id: chat, fan_id: member, slot: "holder",
        revision: 1, changed_by: user, holder: user, changed_at: ago(0.1),
      });
    }
    await this.insert("online_attempts", { page_id: pages["mia-1"], fan_id: fans.ben, fan_ref: this.refOf("ben"),
      user_id: users.lena, action: "dismissed", attempted_at: ago(4) });
    await this.insert("fan_pulse_dates", { page_id: pages["mia-1"], thread_id: alex, fan_id: fans.alex, revision: 1, changed_by: users.anna, review_day: "2026-12-20", purpose: "topic", changed_at: ago(5) });
    await this.insert("fan_pulse_reviews", {
      page_id: pages["mia-1"], thread_id: alex, fan_id: fans.alex, reviewed_at: ago(4), assessment: {
        at: at(4), incoming: at(151), outgoing: at(150), caution: null, guarded: false, scope: "normal", disposition: "back", kind: "topic", intent: "conversation", ack: null,
        checkpoint: { at: at(4), prior: "skip", outcome: "care" },
      },
    });

    // Money: a tip under a goal, a purchase, a prize, a payment taken back.
    await this.pay("ben", "mia-1", 20, 298, { canonical_type: "tip", raw_type: "1", correlation_id: "tip-1" });
    await this.pay("alex", "mia-1", 50, 700);
    await this.pay("winner", "mia-1", 60, 800, { raw_type: "24101", canonical_type: "other" });
    await this.pay("alex", "mia-2", 30, 24 * 40);
    await this.pay("olga", "mia-of", 100, 24 * 90);
    const goal = { account_id: pages["mia-1"], platform: "fansly", platform_post_id: "8000", first_observed_at: ago(700), last_observed_at: ago(300), source_event_id: 1, source_observation_id: 1, source_account_seq: 1, content_hash: "a".repeat(64) };
    await this.insert("creator_posts", { ...goal, published_at: ago(700), tip_goal_linked: true, tip_goal_ref: "8123" });
    await this.insert("creator_post_tips", { ...goal, platform_tip_id: "tip-1", tip_sender_platform_user_id: this.refOf("ben"), post_tip_amount_mills: millsFromDollars(20), occurred_at: ago(298) });
    const reversed = await this.pay("cole", "mia-1", 25, 600, { canonical_type: "tip", raw_type: "1" });
    await this.insert("payment_reversals", {
      platform_account_id: pages["mia-1"], platform: "fansly", kind: "chargeback", event_key: "r-1", fan_id: fans.cole, original_transaction_row_id: reversed, state: "linked", reversed_at: ago(500), reversed_at_basis: "platform",
      gross_mills: millsFromDollars(25), net_mills: millsFromDollars(20),
    });
    await this.insert("custom_orders", { page_id: pages["mia-1"], fan_id: fans.cole, state: "paid", origin: "workboard" });

    // Tasks: Ben's is in the hand of Anna's other login, Alex's was done with that very answer.
    const queue = await this.insert("fan_queues", { page_id: pages["mia-1"], name: "December goal", scenario: {}, requested_by_user_id: users.lena, created_by_user_id: users.lena });
    const task = (fan: PulseFanName, row: Record<string, unknown>) =>
      this.insert("fan_queue_items", { page_id: pages["mia-1"], queue_id: queue, fan_id: fans[fan], fan_ref: this.refOf(fan), rank: 1, ...row });
    await task("ben", { state: "leased", leased_to_user_id: users.anna2, lease_until: ago(-2), assignee_user_id: users.carl });
    await task("cole", { state: "sent", done_at: ago(20), done_by_user_id: users.carl, text: post, observation_id: 3 });
    await task("alex", { state: "sent", done_at: ago(150), done_by_user_id: users.anna, text: "How did the exam go?", observation_id: Number(thanks) });

    // What makes a chat not to be touched, or not to be trusted.
    await this.insert("client_fan_leases", { lease_id: randomUUID(), page_id: pages["mia-1"], fan_ref: this.refOf("dan"), user_id: users.carl, instance_id: randomUUID(), state: "active", expires_at: ago(-0.2) });
    await this.insert("client_send_custody", {
      attempt_id: randomUUID(), page_id: pages["mia-1"], fan_ref: this.refOf("dan"), user_id: users.carl, instance_id: randomUUID(), purpose: "greeting", origin: "preview-send", text_revision: 0, generation_ref: "g-1",
      variant: 0, part_count: 1, part_index: 0, request_hash: Buffer.alloc(32), state: "dispatching", ticket_hash: Buffer.alloc(32), ticket_expires_at: ago(-1),
    });
    const outreach = randomUUID();
    await this.insert("client_outreaches", { id: outreach, page_id: pages["mia-1"], author_user_id: users.lena, created_at: ago(9), updated_by_user_id: users.lena, updated_at: ago(9) });
    await this.insert("client_outreach_fans", {
      outreach_id: outreach, fan_ref: this.refOf("eve"), page_id: pages["mia-1"], fan_id: fans.eve, send_state: "uncertain", attempt_id: randomUUID(), sender_user_id: users.anna, clicked_at: ago(8), sent_text: "Are you there?",
    });
    await this.insert("fansly_dm_head_debt", { conversation_id: cole, message_id: "700001", message_at: ago(30) });
    await this.insert("page_dm_thread_unavailability", {
      thread_id: dan, state: "refusing", opened_at: ago(9), refusals: 1, last_refusal_at: ago(9), first_attempt_id: 1, last_attempt_id: 1, first_observation_id: 1, first_observation_received_at: ago(9),
      last_observation_id: 1, last_observation_received_at: ago(9),
    });
    await this.insert("page_dm_message_sync_health", { conversation_id: cole, platform_account_id: pages["mia-1"], quarantine_until: ago(-3) });
    await this.insert("page_automated_messages", {
      page_id: pages["mia-1"], platform: "fansly", automation_ref: "a-1", message_text: "Welcome to my little page", parse_ok: true, first_observed_at: ago(2000), last_observed_at: ago(20),
      content_hash: "b".repeat(64), source_event_id: 1, source_observation_id: 1, source_account_seq: 1,
    });
    const link = await this.insert("page_link_fans", {
      platform_account_id: pages["mia-1"], link_kind: "tracking", platform_link_id: "31", fan_id: fans.eve, in_subscriber_list: true, first_seen_at: ago(900), last_seen_at: ago(5), first_raw_payload_id: 1, last_raw_payload_id: 1,
    });
    const channel = await this.insert("traffic_channels", { key: "source.spring", title: "Spring" });
    const binding = await this.insert("traffic_link_bindings", { platform_account_id: pages["mia-1"], link_kind: "tracking", platform_link_id: "31", channel_id: channel, valid_from: ago(1000), valid_from_basis: "confirmed" });
    await this.insert("source_fan_holds", { link_fan_id: link, binding_id: binding, user_id: users.lena, revision: 1, evidence_version: "v1", action: "later", until_at: ago(-30) });

    // Olga's chat is proven whole, Oz's is not.
    await this.insert("projection_seq_watermarks", { projection: "message_archive", account_id: pages["mia-of"], high_seq: 50 });
    await this.insert("ofapi_message_coverage", {
      page_id: pages["mia-of"], chat_id: this.chat("mia-of", "olga"), classification: "continuous_history", source: "pagination_exhausted", frozen_head_id: "1", target: {}, target_hash: "c".repeat(64), page_chain_hash: "d".repeat(64),
      raw_count: 2, accepted_count: 2, boundary_duplicate_count: 0, explicitly_irrelevant_count: 0, rejected_count: 0, parse_debt: 0, required_serving_high_water: 40, proof_observation_id: 1,
      proof_observation_received_at: ago(100), proof_policy_version: OFAPI_CAPTURE_PROOF_POLICY_VERSION, source_contract_version: "1", parser_version: "1", source_account_seq: 1,
    });
  }
}
