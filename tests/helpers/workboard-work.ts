import {
  createFanslyPage, createModel, createOnlyFansPage, ensureHandin, grantTeamRole, insertPersonLogin, insertPersonRow, insertPersonScheduleSlot,
  replacePersonWorkingPages, upsertTransaction, writeScheduleLeave,
} from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";
import type { Pool } from "pg";

import type { AppContext } from "../../apps/runtime/src/bootstrap.ts";
import { assignPageToUser, createUserAccount } from "../../apps/runtime/src/services/auth.ts";
import { fixtureUserId } from "./user-identity.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;

/** One message of a chat; the fans are 1–9. */
interface Said {
  page: keyof WorkFixture["pages"];
  fan: number;
  /** Minutes before the one going on. */
  ago: number;
  text: string;
  /** The page's message, and whose it is (null — nobody reported it); a fan's has none. */
  by?: keyof WorkFixture["users"] | null;
  how?: "hand" | "reply" | "fix";
  price?: number;
  media?: number;
  /** A Fansly mass message. */
  mass?: boolean;
  /** Deleted this many seconds after it was sent. */
  deletedAfter?: number;
  /** The archive does not hold it: the page's socket alone saw it. */
  live?: boolean;
}

/**
 * A few days of a team at work: Mia's (lena leads, anna works; lena looks in), Ada's (bob; the owner writes there too).
 * Each piece is one only for what is around it: bob's long day is whole by his slot, his short one by its hand-in.
 */
export class WorkFixture {
  readonly users = {} as Record<"boss" | "lena" | "anna" | "bob", number>;
  readonly people = {} as Record<"boss" | "lena" | "anna" | "bob", number>;
  readonly pages = {} as Record<"mia" | "mia2" | "ada" | "of", number>;
  /** The minute going on, and the moment in it the fixture is read at. */
  readonly minute = Math.floor(Date.now() / MINUTE) * MINUTE;
  readonly now = this.minute + MINUTE / 2;
  private message = 7_000_000_000;
  private chatMessage = 6_000_000_000;

  constructor(private readonly app: AppContext, readonly pool: Pool) {}

  query(text: string, values: unknown[] = []) {
    return this.pool.query(text, values);
  }

  /** The Moscow day `back` days ago. */
  day(back: number): string {
    return moscowDayOfMs(this.now - back * DAY);
  }

  /** `time` of the Moscow day `back` days ago, ms. */
  at(back: number, time: string): number {
    return Date.parse(`${this.day(back)}T${time}:00+03:00`);
  }

  /** Active minutes [from, to) on a page. */
  async active(login: keyof WorkFixture["users"], page: keyof WorkFixture["pages"], from: number, to: number, input = true): Promise<void> {
    await this.query(`insert into chatter_activity_minutes (user_id, page_id, minute, input)
      select $1, $2, minute, $5 from generate_series(to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0) - interval '1 minute', interval '1 minute') minute
      on conflict (user_id, page_id, minute) do update set input = chatter_activity_minutes.input or excluded.input`,
    [this.users[login], this.pages[page], from, to, input]);
  }

  /** A message every `every` minutes of [from, to). */
  async wrote(login: keyof WorkFixture["users"], page: keyof WorkFixture["pages"], from: number, to: number, every = 2): Promise<void> {
    const first = this.message;
    this.message += 10_000;
    await this.query(`insert into client_send_attributions (platform, page_id, platform_message_id, fan_ref, user_id, source, priced, with_media, observed_at, composed_with)
      select (select platform from pages where id = $1), $1, ($2::bigint + n)::text, '700' || n % 4, $3, 'fansly-extension', false, false, to_timestamp($4 / 1000.0) + make_interval(mins => $6 * n), 'hand'
      from generate_series(0, 999) n where to_timestamp($4 / 1000.0) + make_interval(mins => $6 * n) < to_timestamp($5 / 1000.0)`,
    [this.pages[page], first, this.users[login], from, to, every]);
  }

  async works(login: keyof WorkFixture["users"], page: keyof WorkFixture["pages"], from: number, to: number, every = 2): Promise<void> {
    await this.active(login, page, from, to);
    await this.wrote(login, page, from, to, every);
  }

  /** The shift as the job keeps it, and its report handed in. */
  async handedIn(login: keyof WorkFixture["users"], from: number, to: number): Promise<{ shift: number; handin: number }> {
    const { rows } = await this.query(`insert into shifts (user_id, state, started_at, ended_at, worked_minutes, messages, report_date, closed_at)
      values ($1, 'closed', to_timestamp($2 / 1000.0), to_timestamp($3 / 1000.0), 40, 20, $4, now()) returning id::int`,
    [this.users[login], from, to, moscowDayOfMs(from)]);
    const shift = (rows[0] as { id: number }).id;
    const { id: handin } = await ensureHandin(this.app.db, { shiftId: shift, userId: this.users[login], personId: this.people[login], reportDate: moscowDayOfMs(from) });
    await this.query(`insert into shift_handin_versions (handin_id, version, door, actor_user_id, total_mills, lines, rule_version, shift_id)
      values ($1, 1, 'workboard', $2, 0, '[]', 'test', $3)`, [handin, this.users[login], shift]);
    await this.query("update shift_handins set state = 'submitted', current_version = 1, submitted_at = now(), phase = 'counted' where id = $1", [handin]);
    return { shift, handin };
  }

  /** A message as the archive, or the page's socket, and the extension keep it; its ref. */
  async said(one: Said): Promise<string> {
    const ref = String(this.chatMessage++);
    const [page, platform, at] = [this.pages[one.page], one.page === "of" ? "onlyfans" : "fansly", new Date(this.minute - one.ago * MINUTE)];
    const fan = `7950${one.fan}`;
    const conv = platform === "onlyfans" ? fan : `88${fan}`;
    const files = JSON.stringify(Array.from({ length: one.media ?? 0 }, (_, file) => ({ id: `${ref}-${file}` })));
    const [sent, type] = [one.by !== undefined, one.mass === true ? 2 : 1];
    if (one.live === true) {
      await this.query(`insert into dm_live_messages (page_id, platform_message_id, platform_conversation_id, sender_platform_user_id, is_sent_by_page, created_at, content, attachments, message_type, decoder_version)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1)`, [page, ref, conv, sent ? null : fan, sent, at, one.text, files, type]);
    } else {
      await this.query(`insert into message_archive (account_id, platform, conversation_ref, message_ref, sender_role, is_sent_by_me, occurred_at, text_plain, media_metadata, message_type, fan_native_id, price_mills, deleted_at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [page, platform, conv, ref, sent ? "model" : "fan", sent, at, one.text, files, type, sent ? null : fan, one.price ?? null,
        one.deletedAfter === undefined ? null : new Date(at.getTime() + one.deletedAfter * 1000)]);
    }
    if (one.by) {
      await this.query(`insert into client_send_attributions (platform, page_id, platform_message_id, conversation_ref, fan_ref, user_id, source, priced, with_media, observed_at, composed_with, edited)
        values ($1, $2, $3, $4, $5, $6, 'fansly-extension', $7, $8, $9, $10, false)`,
      [platform, page, ref, platform === "onlyfans" ? null : conv, fan, this.users[one.by], one.price !== undefined, (one.media ?? 0) > 0, at, one.how ?? "hand"]);
    }
    return ref;
  }

  async seed(): Promise<void> {
    await this.seedTeam();
    await this.seedWork();
  }

  async seedTeam(): Promise<void> {
    const { app, users, people, pages } = this;
    const [ada, mia] = [await createModel(app.db, { slug: "ada", name: "Ada" }), await createModel(app.db, { slug: "mia", name: "Mia" })];
    pages.mia = (await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-1" }))!.id;
    pages.mia2 = (await createFanslyPage(app.db, { modelId: mia!.id, label: "mia-2" }))!.id;
    pages.ada = (await createFanslyPage(app.db, { modelId: ada!.id, label: "ada-1" }))!.id;
    for (const [name, role, working] of [["boss", "owner", []], ["bob", "chatter", ["ada"]], ["lena", "team_lead", ["mia", "mia2"]], ["anna", "chatter", ["mia", "mia2"]]] as const) {
      await createUserAccount(app, { username: name, role, ...(role === "chatter" ? {} : { password: `${name}-password-for-tests` }) }, { source: "cli" });
      users[name] = await fixtureUserId(app, name);
      people[name] = (await insertPersonRow(app.db, {
        code: name, displayName: name, kind: "human", role, state: "working", leftOn: null, telegramUserId: null, telegramHandle: null, reportTag: null,
        onboarding: [], note: null, importNotes: [], origin: "owner", createdByUserId: null,
      })).id;
      await insertPersonLogin(app.db, { personId: people[name], userId: users[name], linkedByUserId: null });
      await replacePersonWorkingPages(app.db, people[name], working.map((page) => pages[page]));
      if (role !== "owner") for (const page of working) await assignPageToUser(app, { userId: users[name], pageLabel: { mia: "mia-1", mia2: "mia-2", ada: "ada-1" }[page] }, { source: "cli" });
    }
    await grantTeamRole(app.db, { personId: people.lena, modelId: mia!.id, kind: "lead", grantedByUserId: users.boss });
  }

  /**
   * What the numbers of a shift are counted from: the chats of the one anna works now, each there for one rule. Her
   * OnlyFans page went to lena at the end of its slot; lena worked before her, too.
   */
  async seedChats(): Promise<void> {
    const { app, users, people, pages, minute } = this;
    const ago = (minutes: number) => new Date(minute - minutes * MINUTE);
    const { rows: [mia] } = await this.query("select model_id::int as id from pages where id = $1", [pages.mia]);
    await this.query("update pages set external_page_id = '79509' where id = $1", [pages.ada]);
    pages.of = (await createOnlyFansPage(app.db, { modelId: (mia as { id: number }).id, label: "mia-of" }))!.id;
    for (const name of ["lena", "anna"] as const) {
      await assignPageToUser(app, { userId: users[name], pageLabel: "mia-of" }, { source: "cli" });
      await replacePersonWorkingPages(app.db, people[name], [pages.mia, pages.mia2, pages.of]);
    }
    const { rows: [buyer] } = await this.query("insert into fans (platform, platform_user_id, username) values ('fansly', '79501', 'sam') returning id::int");
    const thread = async (page: number, conv: string, partner: string, fan: number | null) => {
      const { rows } = await this.query(`insert into page_dm_threads (platform_account_id, platform_conversation_id, partner_platform_user_id, partner_username, fan_id)
        values ($1, $2, $3, 'partner', $4) returning id::int`, [page, conv, partner, fan]);
      return (rows[0] as { id: number }).id;
    };
    const offered = async (offer: string, state: string, one: Omit<Said, "page" | "by" | "price" | "media">) => {
      const ref = await this.said({ ...one, page: "mia", by: "anna", price: 25_000, media: 1 });
      await this.query(`insert into message_media_offers (page_id, platform, message_ref, offer_ordinal, media_offer_ref, conversation_ref, fan_platform_user_id, message_created_at, price_mills, purchase_state,
          first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
        values ($1, 'fansly', $2, 0, $3, '887950' || $4::int, '7950' || $4::int, $5, 25000, $6, now(), now(), $7, 1, 1, 1)`,
      [pages.mia, ref, offer, one.fan, ago(one.ago), state, "a".repeat(64)]);
      return ref;
    };
    const paid = (type: "tip" | "message_purchase", back: number, offer?: string) => upsertTransaction(app.db, {
      platformAccountId: pages.mia, source: "fansly:rest", fanId: (buyer as { id: number }).id, transactionId: `chats-${type}`, rawType: "7001", canonicalType: type,
      transactionState: "posted", rawStatus: "ok", grossAmountMills: 25_000n, sourceDestinationAmountMills: 25_000n, creatorNetAmountMills: 20_000n,
      occurredAt: ago(back), ...(offer === undefined ? {} : { correlationId: offer }),
    });

    // The first fan bought a PPV whose offer never said so: the payment names it.
    await thread(pages.mia, "8879501", "79501", (buyer as { id: number }).id);
    await this.said({ page: "mia", fan: 1, ago: 86, text: "are you there" });
    await this.said({ page: "mia", fan: 1, ago: 83, text: "always here for you", by: "anna" });
    await offered("9100000001", "unknown", { fan: 1, ago: 80, text: "a little something" });
    await paid("message_purchase", 70, "9100000001");
    await paid("tip", 60);
    // An offer that says it was bought, one its order says was, one nobody wanted.
    await offered("9100000002", "purchased", { fan: 2, ago: 78, text: "another one" });
    const ordered = await offered("9100000003", "unpurchased", { fan: 3, ago: 77, text: "one more for you" });
    await this.query(`insert into media_orders (page_id, platform, media_offer_ref, buyer_platform_user_id, message_ref, occurred_at, first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
      values ($1, 'fansly', '9100000003', '79503', $2, $3, now(), now(), $4, 1, 1, 1)`, [pages.mia, ordered, ago(70), "b".repeat(64)]);
    await offered("9100000004", "unpurchased", { fan: 3, ago: 60, text: "and the last one" });
    // The page's own welcome answers nobody.
    await this.said({ page: "mia", fan: 4, ago: 55, text: "hello, who is this" });
    await this.said({ page: "mia", fan: 4, ago: 54, text: "welcome to my page, tell me about yourself", by: null });
    await this.query(`insert into page_automated_messages (page_id, platform, automation_ref, message_text, first_observed_at, last_observed_at, content_hash, source_event_id, source_observation_id, source_account_seq)
      values ($1, 'fansly', 'welcome', 'welcome to my page, tell me about yourself', now(), now(), $2, 1, 1, 1)`, [pages.mia, "c".repeat(64)]);
    // An answer the archive never got.
    await this.said({ page: "mia", fan: 5, ago: 50, text: "what are you doing today" });
    await this.said({ page: "mia", fan: 5, ago: 47, text: "thinking about you all day", by: "anna", live: true });
    // A text of the AI's sent as it was, and a draft it corrected.
    for (const [feature, how, back, text, prompt] of [
      ["fast-reply", "reply", 44, "you always know how to make me smile today", []],
      ["improve-draft", "fix", 40, "tell me what you have been dreaming about", [{ role: "user", blocks: [{ text: "<current_draft>tel me what you ben dreaming about</current_draft>" }] }]],
    ] as const) {
      const message = await this.said({ page: "mia", fan: 6, ago: back, text, by: "anna", how });
      await this.query(`insert into ai_generation_content (generation_ref, feature, model, provider, user_id, page_id, conversation_ref, fan_ref, prompt_blocks, completion, params, created_at)
        values ($1, $1, 'test', 'test', $2, $3, '8879506', '79506', $4, $5, '{}', $6)`, [feature, users.anna, pages.mia, JSON.stringify(prompt), text, ago(back + 1)]);
      await this.query(`insert into observations (source, producer, kind, payload, payload_hash, idempotency_key, received_at)
        values ('client_capture', 'test', 'desktop.ai_acceptance', $1, $2, $3, $4)`,
      [JSON.stringify({ lifecycle: "sent", platformMessageId: message, generationRef: feature }), Buffer.alloc(32), feature, ago(back)]);
    }
    // A mass message; an answer taken back before anybody saw it; a chat with another page of ours.
    await this.said({ page: "mia", fan: 8, ago: 35, text: "good evening everyone", by: "anna", mass: true });
    await this.said({ page: "mia", fan: 7, ago: 32, text: "do you have a minute" });
    await this.said({ page: "mia", fan: 7, ago: 31, text: "wrong chat sorry", by: "anna", deletedAfter: 5 });
    await thread(pages.mia, "8879509", "79509", null);
    await this.said({ page: "mia", fan: 9, ago: 30, text: "a page of ours sharing a file" });

    const slotStart = minute - 195 * MINUTE;
    const minuteOfDay = (at: number) => (at - Date.parse(`${moscowDayOfMs(at)}T00:00:00+03:00`)) / MINUTE;
    await insertPersonScheduleSlot(app.db, {
      personId: people.anna, pageId: pages.of, startMinute: minuteOfDay(slotStart), endMinute: minuteOfDay(minute - 75 * MINUTE), weekdays: null,
      validFrom: moscowDayOfMs(slotStart), createdByUserId: users.boss,
    });
    await writeScheduleLeave(app.db, people.anna, users.boss, { from: moscowDayOfMs(slotStart + DAY), to: moscowDayOfMs(slotStart + 2 * DAY) });
    await this.active("anna", "of", minute - 90 * MINUTE, minute - 5 * MINUTE);
    const unlocked = await this.said({ page: "of", fan: 1, ago: 85, text: "come and see this", by: "anna", price: 15_000, media: 1 });
    await this.query("insert into page_dm_messages (conversation_id, platform_account_id, platform_message_id, created_at, purchased_at) values ($1, $2, $3, $4, $5)",
      [await thread(pages.of, "79501", "79501", null), pages.of, unlocked, ago(85), ago(80)]);
    await this.works("lena", "of", minute - 70 * MINUTE, minute);
    await this.said({ page: "of", fan: 2, ago: 50, text: "is anybody here" });
    await this.works("lena", "mia", minute - 420 * MINUTE, minute - 180 * MINUTE);
    await this.said({ page: "mia", fan: 6, ago: 300, text: "good morning beautiful" });
    await this.said({ page: "mia", fan: 6, ago: 290, text: "good morning to you", by: "lena" });
    await this.said({ page: "mia", fan: 8, ago: 200, text: "are you still up" });
  }

  async seedWork(): Promise<void> {
    const { app, users, people, pages } = this;
    // Anna's night: a break of over ten minutes, the extension open all along, a second page after it.
    await this.works("anna", "mia", this.at(4, "21:00"), this.at(4, "22:30"));
    await this.active("anna", "mia", this.at(4, "22:30"), this.at(4, "22:55"), false);
    await this.works("anna", "mia", this.at(4, "22:55"), this.at(4, "23:50"));
    await this.works("anna", "mia2", this.at(4, "23:50"), this.at(3, "00:40"));
    // Lena looks in at it.
    await this.works("lena", "mia", this.at(4, "22:00"), this.at(4, "22:08"));
    await this.works("boss", "ada", this.at(4, "12:00"), this.at(4, "15:00"));
    // Bob's day: over an hour away inside his slot. His leave ends the day before.
    const slot = (page: "ada" | null, back: number, from: number, to: number) => insertPersonScheduleSlot(app.db, {
      personId: people.bob, pageId: page === null ? null : pages[page], startMinute: from * 60, endMinute: to * 60, weekdays: null, validFrom: this.day(back), createdByUserId: users.boss,
    });
    await this.works("bob", "ada", this.at(2, "12:00"), this.at(2, "13:00"));
    await this.works("bob", "ada", this.at(2, "14:40"), this.at(2, "17:00"));
    await slot(null, 2, 11, 18);
    await writeScheduleLeave(app.db, people.bob, users.boss, { from: this.day(5), to: this.day(3) });
    // The page he works had a slot of its own that day, and the longer one of every page said nothing of it: two look-ins.
    await this.works("bob", "ada", this.at(6, "12:00"), this.at(6, "13:00"));
    await this.works("bob", "ada", this.at(6, "14:40"), this.at(6, "15:40"));
    await slot(null, 6, 11, 18);
    await slot("ada", 6, 12, 13);
    await this.query("update person_schedule_slots set valid_to = valid_from");
    // Forty minutes: a shift because he handed it in. The owner has written what they think of it.
    await this.works("bob", "ada", this.at(1, "10:00"), this.at(1, "10:40"));
    const { shift } = await this.handedIn("bob", this.at(1, "10:00"), this.at(1, "10:40"));
    await this.query("insert into review_notes (shift_id, chatter_user_id, author_user_id, text) values ($1, $2, $3, 'Well done')", [shift, users.bob, users.boss]);
    // Anna works now.
    await this.works("anna", "mia", this.minute - 90 * MINUTE, this.minute - 5 * MINUTE);
    await this.active("anna", "mia", this.minute - 5 * MINUTE, this.minute + MINUTE, false);
  }
}
