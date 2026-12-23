import type { Pool } from "pg";

/**
 * Sales with everything that can be said of one: a counted one taken back and disputed, one given to two people, one
 * nobody held, a pot's. For the tests of the rows made of them. The first three rows of a table are what
 * helpers/workboard-rows.ts changes: the ones that say the most come first. Invented people and round amounts only.
 */
export const SALES_NOW = new Date("2026-12-14T12:00:00Z");
const DAY = "2026-12-12";
const NEXT_DAY = "2026-12-13";

export type SalesFixture = Awaited<ReturnType<typeof seedSales>>;

export async function seedSales(pool: Pool) {
  const insert = async (table: string, row: Record<string, unknown>): Promise<number> => {
    const columns = Object.keys(row);
    // Lists of numbers and names are the database's own arrays, the rest of what has parts is json.
    const values = Object.values(row).map((value) => (typeof value !== "object" || value === null || (Array.isArray(value) && value.length > 0 && typeof value[0] !== "object") ? value : JSON.stringify(value)));
    const result = await pool.query<{ row: { id?: number | string } }>(
      `insert into ${table} (${columns.join(", ")}) values (${columns.map((_, at) => `$${at + 1}`).join(", ")}) returning to_jsonb(${table}.*) as row`, values,
    );
    return Number(result.rows[0]!.row.id ?? 0);
  };

  // People. `annaSecond` is Anna's other login, `dora` has left, `cora` has a login and no card.
  const user = (username: string, role: string) => insert("users", { username, role, password_hash: "-" });
  const users = {
    anna: await user("anna", "chatter"), bella: await user("bella", "chatter"), cora: await user("cora", "chatter"),
    annaSecond: await user("anna-2", "chatter"), dora: await user("dora", "chatter"), lena: await user("lena", "team_lead"), boss: await user("boss", "owner"),
  };
  const person = async (code: string, name: string, role: string, logins: number[], state = "working") => {
    const id = await insert("people", { code, display_name: name, kind: "human", role, state, origin: "owner" });
    for (const userId of logins) await insert("person_logins", { person_id: id, user_id: userId });
    return id;
  };
  const people = {
    anna: await person("anna", "Анна", "chatter", [users.anna, users.annaSecond]), bella: await person("bella", "Белла", "chatter", [users.bella]),
    dora: await person("dora", "Дора", "chatter", [users.dora], "left"), lena: await person("lena", "Лена", "team_lead", [users.lena]),
    boss: await person("boss", "Босс", "owner", [users.boss]),
  };

  // Bella works for another model: of Mia's sales she sees her own share alone.
  const mia = await insert("models", { slug: "mia", name: "Mia" });
  const ada = await insert("models", { slug: "ada", name: "Ada" });
  const page = (model: number, label: string) => insert("pages", { model_id: model, platform: "onlyfans", label, username: label });
  const pages = { shared: await page(mia, "mia-1"), solo: await page(mia, "mia-2"), far: await page(ada, "ada-1") };
  for (const [userId, pageId] of [[users.anna, pages.shared], [users.lena, pages.shared], [users.lena, pages.solo], [users.cora, pages.shared]]) {
    await insert("user_page_assignments", { user_id: userId, platform_account_id: pageId });
  }
  await insert("person_working_pages", { person_id: people.anna, page_id: pages.solo, position: 0 });
  await insert("person_working_pages", { person_id: people.anna, page_id: pages.shared, position: 1 });
  await insert("person_working_pages", { person_id: people.bella, page_id: pages.far, position: 0 });
  await pool.query("update person_working_periods set from_day = '2026-11-01'");
  await pool.query("update person_working_page_periods set from_day = '2026-11-01'");

  const fan = async (ref: string, name: string, pageId: number) => {
    const id = await insert("fans", { platform: "onlyfans", platform_user_id: ref, username: name, display_name: `Fan ${name}` });
    await insert("page_fans", { fan_id: id, platform_account_id: pageId, page_alias: `alias of ${name}` });
    return id;
  };
  const fans = [await fan("7001", "one", pages.shared), await fan("7002", "two", pages.shared), await fan("7003", "three", pages.solo), await fan("7004", "four", pages.shared)];

  // Shifts: Anna's is over, Bella's goes on, Anna's second login had one of its own the day before.
  const shift = (userId: number, day: string, state: string) => insert("shifts", {
    user_id: userId, state, started_at: `${day}T07:00:00Z`, ended_at: `${day}T15:00:00Z`, worked_minutes: 480, messages: 100, report_date: day,
    pages: [{ pageLabel: "mia-1", activeMinutes: 480, messages: 100, salesFrom: `${day}T07:00:00Z` }],
  });
  const shifts = { anna: await shift(users.anna, NEXT_DAY, "closed"), bella: await shift(users.bella, NEXT_DAY, "going"), annaSecond: await shift(users.annaSecond, DAY, "closed") };
  const workOf = (userId: number, day: string) => `${userId}:${Date.parse(`${day}T07:00:00Z`)}`;

  let minute = 0;
  const sale = async (input: { page: number; fan: number; mills: number; day?: string; kind?: string }) => {
    minute += 1;
    return insert("transactions", {
      platform_account_id: input.page, fan_id: input.fan, transaction_id: `sale-${minute}`, raw_type: "message", canonical_type: input.kind ?? "message_purchase",
      transaction_state: "posted", raw_status: "done", gross_amount_mills: input.mills * 5 / 4, source_destination_amount_mills: input.mills * 5 / 4,
      creator_net_amount_mills: input.mills, platform_fee_mills: input.mills / 4, occurred_at: `${input.day ?? DAY}T08:${String(minute).padStart(2, "0")}:00Z`,
      source: "chatspace:ws", currency: "USD",
    });
  };
  const sales = {
    takenBack: await sale({ page: pages.shared, fan: fans[0]!, mills: 80_000 }),
    givenToTwo: await sale({ page: pages.shared, fan: fans[1]!, mills: 40_000 }),
    nobodys: await sale({ page: pages.solo, fan: fans[2]!, mills: 24_000 }),
    pots: await sale({ page: pages.shared, fan: fans[0]!, mills: 60_000, kind: "tip" }),
    potsDonor: await sale({ page: pages.shared, fan: fans[1]!, mills: 100_000, kind: "tip" }),
    undecided: await sale({ page: pages.shared, fan: fans[3]!, mills: 16_000 }),
    nobodysClaimed: await sale({ page: pages.shared, fan: fans[3]!, mills: 12_000 }),
    secondLogins: await sale({ page: pages.shared, fan: fans[3]!, mills: 48_000 }),
    nobodysCounted: await sale({ page: pages.shared, fan: fans[3]!, mills: 8_000 }),
    waiting: await sale({ page: pages.shared, fan: fans[3]!, mills: 20_000, day: NEXT_DAY }),
    notPlaced: await sale({ page: pages.shared, fan: fans[3]!, mills: 4_000, day: NEXT_DAY }),
    potsGone: await sale({ page: pages.shared, fan: fans[1]!, mills: 32_000, kind: "tip" }),
  };
  const home = (id: number, kind: string, reason: string, shares: [userId: number, shiftId: number, day: string, percent: number][], more: Record<string, unknown> = {}) =>
    pool.query(`
      insert into sale_homes (transaction_id, page_id, occurred_at, net_mills, home, reason, pot, waits_until, suggested_person_id, shares, rule_version, computed_at)
      select id, platform_account_id, occurred_at, creator_net_amount_mills, $2, $3, $4, $5, $6,
             (select coalesce(jsonb_agg(one || jsonb_build_object('mills', creator_net_amount_mills * (one ->> 'percent')::int / 100)), '[]') from jsonb_array_elements($7::jsonb) as one),
             '2026-11-12.1', '2026-12-14T00:00:00Z' from transactions where id = $1`,
    [id, kind, reason, more.pot ?? null, more.waits_until ?? null, more.suggested_person_id ?? null,
      JSON.stringify(shares.map(([userId, shiftId, day, percent]) => ({ userId, workRef: workOf(userId, day), shiftId, percent })))]);
  await home(sales.takenBack, "shift", "shift", [[users.anna, shifts.anna, NEXT_DAY, 100]]);
  await home(sales.givenToTwo, "shift", "decision", [[users.anna, shifts.anna, NEXT_DAY, 50], [users.bella, shifts.bella, NEXT_DAY, 50]]);
  await home(sales.nobodys, "nobody", "no_holder", [], { suggested_person_id: people.anna });
  await home(sales.pots, "pot", "post_tip", [], { pot: "mia" });
  await home(sales.potsDonor, "pot", "post_tip", [], { pot: "mia" });
  await home(sales.potsGone, "pot", "post_tip", [], { pot: "mia" });
  await home(sales.undecided, "decide", "several_holders", []);
  await home(sales.nobodysClaimed, "nobody", "test_account", []);
  await home(sales.secondLogins, "shift", "shift", [[users.annaSecond, shifts.annaSecond, DAY, 100]]);
  await home(sales.nobodysCounted, "nobody", "test_account", []);
  await home(sales.waiting, "waiting", "ppv_waits", [], { waits_until: "2026-12-15T08:00:00Z" });

  // Anna's report counts four of them; Bella's is a draft.
  const line = (id: number, mills: number, more: Record<string, unknown> = {}) => ({
    transactionId: id, pageLabel: "mia-1", kind: "message_purchase", occurredAt: `${DAY}T08:00:00Z`, netMills: mills, amountMills: mills, group: "mine", statement: "mine",
    disputed: false, alreadyIn: null, note: null, rule: { home: "shift", reason: "shift", shareMills: mills, toUserId: users.anna, senderUserId: users.anna }, ...more,
  });
  const handin = async (userId: number, personId: number, shiftId: number, submitted: boolean) => insert("shift_handins", {
    shift_id: shiftId, user_id: userId, person_id: personId, report_date: NEXT_DAY, comment: "A quiet day", ...submitted ? {
      state: "submitted", current_version: 1, submitted_at: `${NEXT_DAY}T16:00:00Z`, phase: "counted", phase_at: `${NEXT_DAY}T16:00:00Z` } : { state: "open" },
  });
  const reports = { anna: await handin(users.anna, people.anna, shifts.anna, true), bella: await handin(users.bella, people.bella, shifts.bella, false) };
  await insert("shift_handin_versions", {
    handin_id: reports.anna, version: 1, door: "workboard", actor_user_id: users.anna, submitted_at: `${NEXT_DAY}T16:00:00Z`, total_mills: 156_000, rule_version: "v1",
    pages: [{ pageLabel: "mia-1", amountMills: 156_000 }],
    lines: [line(sales.takenBack, 80_000), line(sales.givenToTwo, 20_000), line(sales.secondLogins, 48_000), line(sales.nobodysCounted, 8_000)],
  });
  for (const [mills, what] of [[30_000, "A call"], [10_000, "A gift"]] as const) {
    await insert("off_platform_sales", { handin_id: reports.anna, user_id: users.anna, amount_mills: mills, from_whom: "A fan", what_for: what, created_by_user_id: users.anna });
  }

  const claim = (id: number, claimant: number, more: Record<string, unknown>) => insert("sale_claims", {
    transaction_id: id, page_id: pages.shared, kind: "claim", claimant_user_id: claimant, claimant_handin_id: reports.bella, statement: "mine", claimed_at: `${NEXT_DAY}T09:00:00Z`, ...more,
  });
  await claim(sales.takenBack, users.bella, { state: "asked", side_user_id: users.anna, side_shift_id: shifts.anna, silence_at: "2026-12-14T09:00:00Z", arbiter_until: "2026-12-14T10:00:00Z" });
  await claim(sales.nobodysClaimed, users.bella, { state: "owner", escalated_at: `${NEXT_DAY}T09:00:00Z`, escalated_why: "no_side" });

  const decision = (more: Record<string, unknown>) => insert("sale_owner_decisions", {
    page_id: pages.shared, kind: "split", shares: [{ userId: users.anna, percent: 50 }, { userId: users.bella, percent: 50 }], outcome: "said", decided_at: "2026-12-13T10:00:00Z", said_by: "owner",
    source: "agent", ...more,
  });
  const imported = (ref: Record<string, unknown>, more: Record<string, unknown> = {}) =>
    decision({ source: "ledger", outcome: "imported", needs_link: true, ledger_ref: ref, shares: [{ userId: users.anna, percent: 100 }], ...more });
  const decisions = {
    split: await decision({ transaction_id: sales.givenToTwo, note: "Both wrote to him", decided_by_user_id: users.boss, line: 3, moved_by_user_id: users.lena }),
    // «Nobody's», of a day: any sale of the page near it.
    vague: await imported({ occurredAt: `${DAY}T08:00:00Z`, fanRef: "one" }, { kind: "nobody", shares: [], ledger_decision_id: 11, note: "Nobody was there" }),
    // An agreement on a fan and a price.
    quoted: await imported({ fanRef: "u7004", netMills: 48_000 }, { ledger_decision_id: 12, shares: [{ userId: users.cora, percent: 100 }] }),
    // Of a moment an hour ahead of `SALES_NOW`, with a sale of the fan's near it.
    ahead: await imported({ occurredAt: "2026-12-14T13:00:00Z", fanRef: "two" }, { ledger_decision_id: 13 }),
  };
  await insert("sale_decision_deliveries", { decision_id: decisions.split, recipient_user_id: users.anna, state: "applied", shift_id: shifts.anna, report_date: NEXT_DAY });
  await insert("sale_decision_deliveries", { decision_id: decisions.split, recipient_user_id: users.bella, state: "pending", shift_id: shifts.bella, owner_since: "2026-12-13T12:00:00Z" });

  // The pot of Anna and Dora, who has left. One sale of it is given out to both, one to Dora alone, one is held.
  const pot = await insert("pots", {
    code: "mia", name: "Mia", model_id: mia, page_ids: [pages.shared], opens_on: "2026-11-01", participants_mode: "listed", formula: { kind: "equal" },
    participants: ["anna", "dora"].map((personCode) => ({ personCode, fromDay: "2026-11-01", toDay: null })),
  });
  await pool.query("insert into pots_switch (id, pots_from, set_by) values (true, '2026-11-20', 'owner') on conflict (id) do update set pots_from = excluded.pots_from");
  const distribute = async (id: number, lines: Record<string, number>) => {
    const mills = Object.values(lines).reduce((sum, one) => sum + one, 0);
    const distribution = await insert("pot_distributions", {
      pot_id: pot, day: DAY, formula: { kind: "equal" }, base_mills: mills, posted_by_user_id: users.boss, lines: Object.entries(lines).map(([personCode, baseMills]) => ({ personCode, baseMills })),
    });
    await insert("pot_distribution_parts", { distribution_id: distribution, transaction_id: id, page_id: pages.shared, base_mills: mills, sale_day: DAY, intake: "post_tip" });
    return distribution;
  };
  const distributions = { pots: await distribute(sales.pots, { anna: 30_000, dora: 30_000 }), potsGone: await distribute(sales.potsGone, { dora: 32_000 }) };
  await insert("pot_auto_post_holds", { transaction_id: sales.potsDonor, pot_id: pot, participants: ["anna", "dora"] });

  const reversal = (id: number, net: number, kind = "chargeback") => insert("payment_reversals", {
    platform_account_id: pages.shared, platform: "onlyfans", kind, event_key: `reversal-${id}`, state: "linked", match_tier: "exact_id", fan_id: fans[0], original_transaction_row_id: id,
    gross_mills: net * 5 / 4, net_mills: net, sale_at: `${DAY}T08:00:00Z`, reversed_at: "2026-12-13T20:00:00Z", reversed_at_basis: "platform", first_seen_at: "2026-12-13T21:00:00Z", telegram_state: "sent",
  });
  const reversals = {
    person: await reversal(sales.takenBack, 80_000), pot: await reversal(sales.pots, 60_000), pending: await reversal(sales.givenToTwo, 40_000, "refund"),
    // Nothing decided of these two: the pot still has the one, and all of the other went to who has left.
    potPending: await reversal(sales.potsDonor, 100_000), potGone: await reversal(sales.potsGone, 32_000),
  };
  const deduction = (reversalId: number, id: number, more: Record<string, unknown>) => insert("reversal_deductions", {
    reversal_id: reversalId, transaction_id: id, page_id: pages.shared, decided_by_user_id: users.boss, decided_at: "2026-12-14T08:00:00Z", ...more,
  });
  const ofPerson = await deduction(reversals.person, sales.takenBack, { target: "person", person_id: people.anna, report_date: NEXT_DAY, counted_base_mills: 80_000, base_mills: 40_000 });
  const ofPot = await deduction(reversals.pot, sales.pots, { target: "pot", pot_id: pot, counted_base_mills: 60_000, base_mills: 60_000 });
  await insert("pot_charge_absorptions", { deduction_id: ofPot, pot_id: pot, donor_transaction_id: sales.potsDonor, donor_sale_day: DAY, base_mills: 24_000 });

  const order = await insert("custom_orders", { page_id: pages.shared, fan_id: fans[0], origin: "workboard", card: {}, state: "paid" });
  await insert("custom_order_payments", { transaction_id: sales.takenBack, order_id: order, added_by_user_id: users.anna });

  return { users, people, pages, shifts, sales, reports, decisions, distributions, reversals, deductions: { person: ofPerson, pot: ofPot }, pot };
}

/**
 * What the database only lets be added or closed, never changed by a column: a new version of Anna's report, without two of
 * its sales; the deduction from her taken back; a distribution of the pot reversed.
 */
export async function reviseSales(pool: Pool, made: SalesFixture) {
  const { sales, reports, users, deductions, distributions } = made;
  await pool.query(`
    insert into shift_handin_versions (handin_id, version, door, actor_user_id, submitted_at, total_mills, rule_version, pages, lines)
    select handin_id, 2, door, actor_user_id, submitted_at + interval '1 hour', 100000, rule_version, pages,
           (select jsonb_agg(line) from jsonb_array_elements(lines) as line where (line ->> 'transactionId')::bigint = any($2)) from shift_handin_versions where handin_id = $1`,
  [reports.anna, [sales.takenBack, sales.givenToTwo]]);
  await pool.query("update shift_handins set current_version = 2 where id = $1", [reports.anna]);
  await pool.query("update reversal_deductions set state = 'cancelled', cancelled_at = '2026-12-14T11:00:00Z', cancelled_reason = 'redecided', updated_rev = updated_rev + 1 where id = $1", [deductions.person]);
  await pool.query("update pot_distributions set reversed_at = '2026-12-14T11:00:00Z', reversed_by_user_id = $2, reversed_reason = 'By mistake' where id = $1", [distributions.pots, users.boss]);
}
