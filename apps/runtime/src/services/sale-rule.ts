import { millsFromInteger, millsPercentOf, millsToNumber } from "@agency_hub_core/shared";

import { SALE_LAST_WRITER_HOURS, dayOfWork, moscowDayOf } from "./chatter-shifts.ts";
import { standingLinesOn, weekdayOfDay, type DatedLine, type RuleWeekday } from "./schedule-slots.ts";

/**
 * Whose a sale is: one rule for the whole of Hub, a pure function of the facts
 * (`now` is an argument). The homes it gives are written to `sale_homes`
 * (sale-homes.ts), read by Hub's screens, and served to the ledger on
 * `GET /api/v1/agent/sale-homes/feed`.
 *
 * From SALE_RULE.since (2026-11-02 00:00 MSK), in this order:
 *
 *  1. A PPV a chatter sent is the sender's whoever's shift it was bought in: in
 *     their own shift or look-in that holds it; else in their shift going at
 *     the purchase, on another page; else in their next shift, if it begins
 *     within SALE_RULE.ppvWaitMs (till then it waits, later nobody's). A PPV of
 *     a team lead or the owner has no sender here. When no shift of a sender who
 *     has left the team takes it, it goes by the shifts that held it, as 3.
 *  2. Wall tips and OnlyFans Campaign contributions go to the post's dedicated
 *     pot when bound, otherwise to the page's pot (общак).
 *  3. The rest by the shifts that hold the sale (H): one person's — theirs;
 *     several — the one whose person last wrote to the fan (48 h, Hub's fact);
 *     none of them — the one person of H whose schedule slot on the page runs at
 *     the sale (`slots`, an argument), when exactly one does, whether or not she
 *     wrote; else it waits for a decision (the owner's split of the disputed
 *     sale, or the chatters' confirmed marks when they agree). A holder outside
 *     the slot who last wrote keeps it («sold it personally»): that is the
 *     last-writer step above, before the slot is asked. No shift holds it: the
 *     look-in whose person last wrote, else nobody's.
 *  4. A sale before the rule, or one the old rule gives to work of a Moscow day
 *     before it (the night of 1 November past midnight), is before the rule.
 *  5. A nobody's sale the owner gave to a person who claimed it is theirs whole,
 *     on no work; so is one a gap in the page's authors holds. A claim moves no
 *     other home: when later facts find a holder, the claim stops applying.
 *
 * Before all of it but 4: the owner's decision of a sale — his split, «никому»,
 * a pot — and the statements of the people the rule gives it to agreeing to give
 * it away: one «моё» with every person of the home saying «не моё», two «делим»
 * naming each other with the rest of the home saying «не моё», everyone of the
 * home saying «не моё». A claim alone never moves a home (a nobody's sale, a
 * pot's, one the owner must decide keep theirs); at a junction marks stand as
 * they are (a lone «моё» there settles it).
 *
 * Money is mills, split through money.ts.
 */

const DAY_MS = 86_400_000;

/**
 * The owner's rule, every date and threshold of it: a new answer of the owner
 * is one line here, and `version` names it on every home written.
 */
export const SALE_RULE = {
  version: "2026-12-19.2",
  /** A lone page worker is an owner suggestion. Only a decision gives them the sale. */
  soloPageToChatter: false,
  /** The first instant the rule settles; its Moscow date is the first day of work it pays (owner, 2026-11-08). */
  since: Date.parse("2026-11-02T00:00:00+03:00"),
  /** How long a chatter's bought PPV waits for its sender's next shift (owner, 2026-11-08). */
  ppvWaitMs: 7 * DAY_MS,
  /**
   * How far back «who last wrote to the fan» looks. Hub's fact, read where the facts are
   * (chatter-shifts.ts SALE_LAST_WRITER_HOURS): the screens read the same one.
   */
  lastWriterHours: SALE_LAST_WRITER_HOURS,
  /**
   * The first instant a gap in the authors of a page's sends holds a sale (`authors_pending`): ChatSpace 0.449's
   * release. Before it the sends were never reported whole, so a gap there says nothing.
   */
  authorsPendingFrom: Date.parse("2026-12-18T14:57:00+03:00"),
} as const;

export type SaleRuleConfig = {
  readonly version: string;
  readonly since: number;
  readonly ppvWaitMs: number;
  readonly lastWriterHours: number;
};

/** The kinds of a home. */
export const SALE_HOME_KINDS = ["shift", "visit", "pot", "waiting", "decide", "nobody", "before_rule", "unknown"] as const;
export type SaleHomeKind = (typeof SALE_HOME_KINDS)[number];

/**
 * Canonical predicate for sales hidden from chatters and team leads: nobody's sales belong to the owner's view alone
 * (H8). Applied on the server before LIMIT/OFFSET across team sales list, draft «Рядом», claimable list, and sale chain.
 */
export function isTeamHiddenSaleHome(home: string | null | undefined): boolean {
  return home === "nobody";
}

/** Default page pot for wall tips and Campaign contributions without a dedicated post binding. */
export const POT_OBSHAK = "obshak";

/** Why a sale's home is what it is: ledger's reasons, and the two of the owner's newer answers. */
export const SALE_HOME_REASONS = [
  "sale_before_rule",
  "work_before_rule",
  "holder_not_in_works",
  "authors_pending",
  "ppv_sender",
  "ppv_sender_other_page",
  "ppv_sender_next_shift",
  "ppv_sender_waiting",
  "ppv_sender_no_shift",
  "ppv_sender_left",
  "post_tip",
  "campaign",
  "holder",
  "last_writer",
  "slot_owner",
  "look_in_last_writer",
  "no_holder",
  "no_last_writer",
  "marks_disagree",
  "marks",
  "owner_split",
  "owner_claim",
  "owner_nobody",
  "owner_pot",
  "agreed",
] as const;
export type SaleHomeReason = (typeof SALE_HOME_REASONS)[number];

const waitDays = SALE_RULE.ppvWaitMs / DAY_MS;

/** A reason in the owner's words, for the comparison tool and the screens to come. */
export const SALE_HOME_REASON_TEXT: Readonly<Record<SaleHomeReason, string>> = {
  sale_before_rule: "продажа до правила",
  work_before_rule: "по-старому: смена дня до правила",
  authors_pending: "Проверяем: автор уточняется",
  holder_not_in_works: "факты неполны: смены держателя нет",
  ppv_sender: "PPV отправителя, его смена",
  ppv_sender_other_page: "PPV отправителя, его смена на другой странице",
  ppv_sender_next_shift: "PPV отправителя, следующая смена",
  ppv_sender_waiting: "PPV ждёт смены отправителя",
  ppv_sender_no_shift: `PPV отправителя, смены за ${waitDays} дней не было`,
  ppv_sender_left: "PPV ушедшего из команды: смене, в которую купили",
  post_tip: "чаевые под постом, общак",
  campaign: "Campaign OnlyFans, общак",
  holder: "страницу держала одна смена",
  last_writer: "держали несколько смен, последним фану писал он",
  slot_owner: "стык смен, никто из них не писал фану: смене, чей слот идёт",
  look_in_last_writer: "заход, последним фану писал он",
  no_holder: "страницу никто не держал",
  no_last_writer: "держали несколько смен, последним не писал никто из них",
  marks_disagree: "метки чаттеров не сходятся",
  marks: "по меткам чаттеров",
  owner_split: "раздел владельца",
  owner_claim: "ничья, отдана по слову владельца",
  owner_nobody: "владелец решил: никому",
  owner_pot: "владелец решил: в общак",
  agreed: "по согласию: тот, чья она по правилу, согласился или не возразил",
};

/** The days of the week a slot runs on, and a Moscow day's: the registry's schedule (schedule-slots.ts, a leaf). */
export { RULE_WEEKDAYS, standingLinesOn, weekdayOfDay, type DatedLine, type RuleWeekday } from "./schedule-slots.ts";

/**
 * A person's schedule slot: from `startMinute` to `endMinute` of the Moscow day (minutes from 00:00; a slot whose end
 * is not after its start crosses midnight), on one page (`pageId`) or on every page (null), on the Moscow days of its
 * start that are within [validFrom, validTo] (null — open) and are one of its `weekdays` (null — every day). A slot of
 * a page valid on a day stands for the person on that page that day instead of their every-page slot: an earlier end on
 * one page (today: an evening slot that ends at 00:00 on one of its two pages). `personId` names the person as a work
 * does (`RuleWork.userId`, Hub's users.id); the provider maps its people to it.
 */
export interface RuleSlot {
  personId: number;
  pageId: number | null;
  startMinute: number;
  endMinute: number;
  /** The days of its start it runs on; null — every day. */
  weekdays: readonly RuleWeekday[] | null;
  /** YYYY-MM-DD (Moscow) or null. */
  validFrom: string | null;
  validTo: string | null;
  /**
   * A swap's one-day line (0422; absent — a standing line): `cover` runs on top of the person's own lines of that page
   * that day; `off` — none of the person's lines runs on that page that day.
   */
  day?: "cover" | "off";
}

/** A person's shift or look-in, as Hub computes it (chatter-shifts.ts). */
export interface RuleWork {
  /** `<userId>:<startedAt ISO>`, as a sale's `holders` name it. */
  ref: string;
  userId: number;
  kind: "shift" | "visit";
  startedAt: number;
  endedAt: number;
  /** The pages it holds sales of (`salesFrom` set), by id; absent — not known (any page may take a share). */
  pageIds?: readonly number[];
}

export type RuleRole = "owner" | "team_lead" | "chatter";

export interface RuleMark {
  userId: number;
  mark: "mine" | "share" | "not_mine";
  /** The colleague a «делим» names; two «делим» agree only naming each other. */
  shareWith: number | null;
  /** The chatter's own amount of a «моё» (never above the net); null — the whole net. */
  ownAmountMills: number | null;
  /** The chatter's confirmed shift report holds it: a draft mark decides nothing. */
  confirmed: boolean;
}

/** One sale with the facts the rule reads. */
export interface RuleSale {
  authorsPending?: boolean;
  ref: string;
  /** The page of the sale: the schedule slots it is read against; null — unknown, no slot runs. */
  pageId: number | null;
  kind: "ppv" | "tip" | "subscription" | "post";
  netMills: number;
  occurredAt: number;
  /** The refs of every work holding the page at the sale (Hub's `workHoldsSale`; a look-in only to its person's fan). */
  holders: readonly string[];
  /** The bought PPV's sender with their role now and when they left the team (null — still in it); null — no sender. */
  ppvSender: { userId: number; role: RuleRole; leftAt: number | null } | null;
  postTip: boolean;
  campaign: boolean;
  /** Dedicated pot of the exact post this contribution paid into, when known. */
  postPot?: string;
  /** Who last wrote to the fan on the page within the last-writer hours before the sale; null — nobody known. */
  lastWriter: number | null;
  marks: readonly RuleMark[];
  /** The owner's split of a disputed sale; null or empty — none. */
  resolution: ReadonlyArray<{ userId: number; percent: number }> | null;
  /** Whom the owner gives the sale if it is nobody's (ledger's sale_claims); null — nobody. */
  claimedBy: number | null;
  /** The owner decided the sale is nobody's («никому»). */
  ownerNobody?: boolean;
  /** The owner gave the sale to a pot (its slug); null — not. */
  ownerPot?: string | null;
}

export interface SaleShare {
  /** The work credited; null — a person the owner or a «делим» gave a share who has no work holding the sale: date it by the sale. */
  workRef: string | null;
  userId: number;
  /** Percent of the net: 100, the halves' 50, the owner's; an own amount's, rounded down. Count `mills`. */
  percent: number;
  mills: number;
}

export interface SaleHome {
  kind: SaleHomeKind;
  reason: SaleHomeReason;
  /** A shift or visit home's shares: they sum to the net, except a «моё» with an own amount below it (the rest is nobody's). */
  shares: SaleShare[];
  /** A pot home's pot. */
  pot: string | null;
  /** A waiting PPV's last moment for its sender's shift. */
  waitsUntil: number | null;
  /**
   * Several people's shifts held it and none of them wrote last to the fan: the home is the schedule slot's (one
   * holder's slot running) or, without one, the owner's to decide. Such a home moves when the slots do.
   */
  slotJunction: boolean;
}

/**
 * Maps each login id to a stable person key so multi-login people match across any of their logins; and, when known,
 * each page to its model (`modelOf`: a page's model id, the page's own key when it has none), so a PPV's sender's shift
 * on another page takes it only on a page of the sale's model (the ledger's `Fix()` refuses a line of another model).
 */
export interface SaleRuleLogins {
  personOf(userId: number): string;
  modelOf?(pageId: number): string;
}

const SINGLE_LOGIN_PEOPLE: SaleRuleLogins = {
  personOf: (userId) => `login:${userId}`,
};

interface Index {
  works: readonly RuleWork[];
  byRef: Map<string, number>;
  slots: readonly RuleSlot[];
  personOf: (userId: number) => string;
  modelOf: ((pageId: number) => string) | null;
}

function indexOf(works: readonly RuleWork[], slots: readonly RuleSlot[], logins: SaleRuleLogins = SINGLE_LOGIN_PEOPLE): Index {
  const byRef = new Map<string, number>();
  works.forEach((work, at) => {
    if (!byRef.has(work.ref)) byRef.set(work.ref, at);
  });
  return { works, byRef, slots, personOf: logins.personOf, modelOf: logins.modelOf ?? null };
}

/** Whether a work holds a page of the sale's model (its pages or the models unknown: it may). */
function holdsModelOf(work: RuleWork, sale: Pick<RuleSale, "pageId">, ix: Index): boolean {
  if (ix.modelOf === null || work.pageIds === undefined || sale.pageId === null) return true;
  const model = ix.modelOf(sale.pageId);
  return work.pageIds.some((pageId) => ix.modelOf!(pageId) === model);
}

/**
 * A sale's home. `works` — everyone's around it (the wait and a day more on each side), any order; `slots` — the
 * schedule slots of the people (none: a junction nobody wrote to waits for the owner, as ledger's Go); `logins` —
 * optional person-login map so a share's holding work matches any login of the same person. Pure.
 */
export function homeOfSale(
  sale: RuleSale,
  works: readonly RuleWork[],
  slots: readonly RuleSlot[],
  now: number,
  rule: SaleRuleConfig = SALE_RULE,
  logins: SaleRuleLogins = SINGLE_LOGIN_PEOPLE,
): SaleHome {
  return home(rule, sale, indexOf(works, slots, logins), now);
}

/** Every sale's home, in the order given. Pure. */
export function homesOfSales(
  sales: readonly RuleSale[],
  works: readonly RuleWork[],
  slots: readonly RuleSlot[],
  now: number,
  rule: SaleRuleConfig = SALE_RULE,
  logins: SaleRuleLogins = SINGLE_LOGIN_PEOPLE,
): SaleHome[] {
  const ix = indexOf(works, slots, logins);
  return sales.map((sale) => home(rule, sale, ix, now));
}

const MINUTES_OF_DAY = 1440;

/**
 * Whether a person's schedule slot on a page runs at an instant: a slot that began today or, crossing midnight, the
 * day before, among the person's standing lines of the day it began — their lines of that page valid that day if any,
 * else their every-page ones — and that runs on that day's weekday. An approved swap's one-day lines (0422) act on their
 * OWN hours only: inside an `off` line's interval the person's standing lines do not run on that page, before and after
 * it they do; a `cover` line runs inside its interval, on top. Both cross midnight as a standing slot does. Pure.
 */
export function slotRuns(slots: readonly RuleSlot[], input: { personId: number; pageId: number | null; at: number }): boolean {
  const own = slots.filter((slot) => slot.personId === input.personId);
  const day = moscowDayOf(input.at);
  const minute = Math.floor((input.at - Date.parse(`${day}T00:00:00+03:00`)) / 60_000);
  // Begun today; or the day before, `minute` past its midnight being a day more of minutes from its start.
  const begun = [{ on: day, minute }, { on: moscowDayOf(input.at - DAY_MS), minute: minute + MINUTES_OF_DAY }];
  const anyRuns = (lines: (on: string) => RuleSlot[]) => begun.some(({ on, minute: sinceMidnight }) => {
    const weekday = weekdayOfDay(on);
    return lines(on).some((slot) => {
      const length = (slot.endMinute - slot.startMinute + MINUTES_OF_DAY) % MINUTES_OF_DAY;
      return length > 0 && sinceMidnight >= slot.startMinute && sinceMidnight - slot.startMinute < length
        && (slot.weekdays === null || slot.weekdays.includes(weekday));
    });
  });
  if (anyRuns((on) => swapLinesOn(own, input.pageId, on, "cover"))) return true;
  return anyRuns((on) => linesOn(own, input.pageId, on)) && !anyRuns((on) => swapLinesOn(own, input.pageId, on, "off"));
}

const validOn = (slot: DatedLine, on: string) => (slot.validFrom === null || slot.validFrom <= on) && (slot.validTo === null || on <= slot.validTo);

/** A person's STANDING lines on a page for a Moscow day (`standingLinesOn` of their lines that are not a swap's). */
function linesOn(own: readonly RuleSlot[], pageId: number | null, on: string): RuleSlot[] {
  return standingLinesOn(own.filter((slot) => slot.day === undefined), pageId, on);
}

/** A swap's one-day lines of a kind on a page that began on a Moscow day (each acts on its own hours). */
function swapLinesOn(own: readonly RuleSlot[], pageId: number | null, on: string, kind: "cover" | "off"): RuleSlot[] {
  return own.filter((slot) => slot.day === kind && slot.pageId === pageId && validOn(slot, on));
}

const homeOf = (
  kind: SaleHomeKind,
  reason: SaleHomeReason,
  extra: Partial<Pick<SaleHome, "shares" | "pot" | "waitsUntil" | "slotJunction">> = {},
): SaleHome => ({
  kind, reason, shares: extra.shares ?? [], pot: extra.pot ?? null, waitsUntil: extra.waitsUntil ?? null, slotJunction: extra.slotJunction ?? false,
});

function home(rule: SaleRuleConfig, sale: RuleSale, ix: Index, now: number): SaleHome {
  const found = ruleHome(rule, sale, ix, now);
  if (found.kind !== "before_rule") {
    const first = ownerOrAgreed(sale, found, ix);
    if (first !== null) return first;
  }
  // A gap in the authors makes the holder found unsure, so the owner's claim stands over it as over a nobody's sale.
  const gapProtected = Boolean(sale.authorsPending && (found.kind === "decide"
    || ["holder", "last_writer", "look_in_last_writer", "slot_owner", "no_holder", "no_last_writer"].includes(found.reason)));
  if ((found.kind === "nobody" || gapProtected) && sale.claimedBy !== null) {
    return homeOf("shift", "owner_claim", {
      shares: [{ workRef: null, userId: sale.claimedBy, percent: 100, mills: sale.netMills }], slotJunction: found.slotJunction,
    });
  }
  if (gapProtected) return homeOf("unknown", "authors_pending");
  return found;
}

/** The home by the rule alone, the claims aside. */
function ruleHome(rule: SaleRuleConfig, sale: RuleSale, ix: Index, now: number): SaleHome {
  if (sale.occurredAt < rule.since) return homeOf("before_rule", "sale_before_rule");
  const shifts: RuleWork[] = [];
  const visits: RuleWork[] = [];
  const seen = new Set<string>();
  for (const ref of sale.holders) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    const at = ix.byRef.get(ref);
    if (at === undefined) return homeOf("unknown", "holder_not_in_works");
    const work = ix.works[at]!;
    if (work.kind === "visit") visits.push(work);
    else shifts.push(work);
  }
  // Hub's old rule: the shifts holding it that `settleSale` does not call a colleague's.
  const old = oldHolders(shifts, sale.lastWriter, ix);
  if (old.some((work) => beforeRule(rule, work))) return homeOf("before_rule", "work_before_rule");
  if (sale.kind === "ppv" || sale.kind === "tip") {
    if (sale.postTip) return homeOf("pot", "post_tip", { pot: sale.postPot ?? POT_OBSHAK });
    if (sale.campaign) return homeOf("pot", "campaign", { pot: sale.postPot ?? POT_OBSHAK });
    if (sale.ppvSender !== null && sale.ppvSender.role === "chatter") {
      const sender = sale.ppvSender;
      const own = homeOfSender(rule, sale, sender.userId, [...shifts, ...visits], ix, now);
      const left = sender.leftAt !== null && sender.leftAt <= now;
      const noShiftTakesIt = own.kind === "waiting" || own.reason === "ppv_sender_no_shift";
      if (!(left && noShiftTakesIt)) return own;
      // A sender who left the team: the PPV is the shift's that held it (owner, 2026-10-20 and 2026-11-12).
      const byHolders = holdersHome(rule, sale, shifts, visits, old, ix);
      return byHolders.shares.length > 0 ? { ...byHolders, reason: "ppv_sender_left" } : byHolders;
    }
  }
  return holdersHome(rule, sale, shifts, visits, old, ix);
}

/** Rule 3: by the shifts that hold the sale, a look-in when none does. */
function holdersHome(rule: SaleRuleConfig, sale: RuleSale, shifts: readonly RuleWork[], visits: readonly RuleWork[], old: readonly RuleWork[], ix: Index): SaleHome {
  if (old.length === 0) {
    for (const visit of visits) {
      if (sale.lastWriter !== null && ix.personOf(visit.userId) === ix.personOf(sale.lastWriter)) {
        if (beforeRule(rule, visit)) return homeOf("before_rule", "work_before_rule");
        return whole(visit, sale.netMills, "look_in_last_writer");
      }
    }
    return homeOf("nobody", "no_holder");
  }
  if (oneUser(old, ix) && oneUser(shifts, ix)) return whole(old[0]!, sale.netMills, "holder");
  if (oneUser(old, ix)) return whole(old[0]!, sale.netMills, "last_writer");
  // Several people's shifts, none of them wrote last: the one whose slot runs, else the owner decides.
  const slottedWorks = shifts.filter((work) => slotRuns(ix.slots, { personId: work.userId, pageId: sale.pageId, at: sale.occurredAt }));
  const slottedPeople = [...new Set(slottedWorks.map((work) => ix.personOf(work.userId)))];
  if (slottedPeople.length === 1) {
    return { ...whole(slottedWorks[0]!, sale.netMills, "slot_owner"), slotJunction: true };
  }
  return { ...decide(sale, [...shifts, ...visits], shifts, ix), slotJunction: true };
}

/**
 * The shifts Hub's `settleSale` gives the sale to: each that is alone or whose person wrote last; when the last writer
 * is a colleague among them, only theirs; when none of them is, all of them.
 */
function oldHolders(shifts: readonly RuleWork[], lastWriter: number | null, ix: Index): RuleWork[] {
  const writerPerson = lastWriter === null ? null : ix.personOf(lastWriter);
  return shifts.filter((work) => {
    const workPerson = ix.personOf(work.userId);
    let others = false;
    let writerAmong = false;
    for (const other of shifts) {
      const otherPerson = ix.personOf(other.userId);
      if (otherPerson === workPerson) continue;
      others = true;
      if (writerPerson !== null && otherPerson === writerPerson) writerAmong = true;
    }
    const mine = !others || (writerPerson !== null && writerPerson === workPerson);
    return mine || !writerAmong;
  });
}

function oneUser(works: readonly RuleWork[], ix: Index): boolean {
  if (works.length === 0) return false;
  const first = ix.personOf(works[0]!.userId);
  return works.every((work) => ix.personOf(work.userId) === first);
}

/**
 * A chatter's PPV goes to their own work holding it, their shift going then, their next one within the wait; till the
 * wait is over it waits. Their work of a day before the rule takes nothing.
 */
function homeOfSender(rule: SaleRuleConfig, sale: RuleSale, sender: number, holders: readonly RuleWork[], ix: Index, now: number): SaleHome {
  const at = sale.occurredAt;
  const senderPerson = ix.personOf(sender);
  const theirs = (work: RuleWork) => ix.personOf(work.userId) === senderPerson && !beforeRule(rule, work);
  for (const work of holders) {
    if (theirs(work)) return whole(work, sale.netMills, "ppv_sender");
  }
  const next: RuleWork[] = [];
  for (const work of ix.works) {
    // Their shift on another page takes it only on a page of the sale's model.
    if (work.kind === "visit" || !theirs(work) || !holdsModelOf(work, sale, ix)) continue;
    if (work.startedAt <= at && at < work.endedAt) return whole(work, sale.netMills, "ppv_sender_other_page");
    if (work.startedAt > at && work.startedAt <= at + rule.ppvWaitMs) next.push(work);
  }
  if (next.length > 0) {
    // Stable, as Go's sort.SliceStable: of two starting together, the one listed first.
    const first = next.reduce((best, work) => (work.startedAt < best.startedAt ? work : best));
    return whole(first, sale.netMills, "ppv_sender_next_shift");
  }
  const until = at + rule.ppvWaitMs;
  if (until > now) return homeOf("waiting", "ppv_sender_waiting", { waitsUntil: until });
  return homeOf("nobody", "ppv_sender_no_shift");
}

/**
 * Work of a Moscow day before the rule's first day keeps what the old rule gives it, takes nothing new. Its day is
 * Hub's `dayOfWork` (the day of its middle instant), as ledger's `DayOfWork`.
 */
function beforeRule(rule: SaleRuleConfig, work: RuleWork): boolean {
  return dayOfWork(work) < moscowDayOf(rule.since);
}

function whole(work: RuleWork, net: number, reason: SaleHomeReason): SaleHome {
  return homeOf(work.kind, reason, { shares: [{ workRef: work.ref, userId: work.userId, percent: 100, mills: net }] });
}

// ─── The owner's decision and agreeing statements first (plan §4.1) ──────────

/**
 * The home the owner's decision gives, or the people the rule names agreeing to give it away; null — neither, the
 * rule's home stands. At a junction Go's own marks and the owner's split already settled it (`decide`).
 */
function ownerOrAgreed(sale: RuleSale, found: SaleHome, ix: Index): SaleHome | null {
  if (sale.ownerNobody === true) return homeOf("nobody", "owner_nobody", { slotJunction: found.slotJunction });
  if (sale.ownerPot != null && sale.ownerPot !== "") return homeOf("pot", "owner_pot", { pot: sale.ownerPot });
  const resolution = sale.resolution ?? [];
  if (resolution.length > 0) {
    if (found.reason === "owner_split") return null;
    return sharesHome(splitShares(sale.netMills, resolution, (user) => workRefFor(user, sale, found, ix)), "owner_split", ix);
  }
  return agreedHome(sale, found, ix);
}

/**
 * The owner's split as shares of the net, by the largest remainder (Hamilton) in mills: each share takes the whole mills
 * of its percent of the net's size, and the mills left over go one each to the shares with the largest remainders (a
 * tie to the lower login), the net's sign restored. The shares sum to the net exactly, whatever order they come in, each
 * within a mill of its exact part; on 50/50 it is `halvesOf` to the mill (the odd mill to the lower login). Percents that
 * do not sum to 100 (an old decision) split in proportion to their sum. In the order given; `workRefOf` names each
 * person's work. Pure.
 */
export function splitShares(
  net: number,
  resolution: ReadonlyArray<{ userId: number; percent: number }>,
  workRefOf: (userId: number) => string | null = () => null,
): SaleShare[] {
  const size = Math.abs(net);
  const sign = net < 0 ? -1 : 1;
  const whole = resolution.reduce((sum, share) => sum + share.percent, 0);
  if (whole <= 0) return resolution.map((share) => ({ workRef: workRefOf(share.userId), userId: share.userId, percent: share.percent, mills: 0 }));
  const parts = resolution.map((share, index) => ({
    index, userId: share.userId, base: Math.floor((size * share.percent) / whole), remainder: (size * share.percent) % whole,
  }));
  let left = size - parts.reduce((sum, part) => sum + part.base, 0);
  const order = [...parts].sort((a, b) => b.remainder - a.remainder || a.userId - b.userId || a.index - b.index);
  for (let at = 0; left > 0 && order.length > 0; at = (at + 1) % order.length, left -= 1) order[at]!.base += 1;
  return resolution.map((share, index) => ({
    workRef: workRefOf(share.userId), userId: share.userId, percent: share.percent, mills: sign * parts[index]!.base + 0,
  }));
}

/**
 * Why the shares of a decision are refused, or null — they stand: whole percents from 1 to 100 that sum to 100, one share
 * a login and one a person (`personOf`: the person's id, null — a login no person holds), and, when the net is known and
 * not zero, none worth nothing once split (`splitShares`). Pure.
 */
export function validateShares(
  shares: ReadonlyArray<{ userId: number; percent: number }>,
  input: { net: number | null; personOf: (userId: number) => number | null },
): "shares_empty" | "shares_percent" | "shares_sum" | "shares_duplicate_user" | "shares_duplicate_person" | "shares_zero_mills" | null {
  if (shares.length === 0) return "shares_empty";
  if (shares.some((share) => !Number.isInteger(share.percent) || share.percent < 1 || share.percent > 100)) return "shares_percent";
  if (shares.reduce((sum, share) => sum + share.percent, 0) !== 100) return "shares_sum";
  if (new Set(shares.map((share) => share.userId)).size !== shares.length) return "shares_duplicate_user";
  const persons = shares.map((share) => input.personOf(share.userId)).filter((person): person is number => person !== null);
  if (new Set(persons).size !== persons.length) return "shares_duplicate_person";
  if (input.net !== null && input.net !== 0 && splitShares(input.net, shares).some((share) => share.mills === 0)) return "shares_zero_mills";
  return null;
}

/** Halves of a net as two «делим» naming each other give them: the odd mill to the lower user id. Pure. */
export function halvesOf(net: number, a: number, b: number): Array<{ userId: number; mills: number }> {
  const low = Math.min(a, b);
  const high = Math.max(a, b);
  const first = millsToNumber(millsPercentOf(net, 50));
  return [{ userId: low, mills: first }, { userId: high, mills: net - first }];
}

/**
 * A person's work for a share: the one the rule's home already names (own login first, else another of the same
 * person), else their work holding the sale across any of their logins (own login first, shift before look-in).
 */
function workRefFor(user: number, sale: RuleSale, found: SaleHome, ix: Index): string | null {
  const person = ix.personOf(user);
  const ownShare = found.shares.find((one) => one.userId === user && one.workRef !== null);
  if (ownShare) return ownShare.workRef;
  const personShare = found.shares.find((one) => ix.personOf(one.userId) === person && one.workRef !== null);
  if (personShare) return personShare.workRef;
  const holders = sale.holders.flatMap((ref) => {
    const at = ix.byRef.get(ref);
    return at === undefined ? [] : [ix.works[at]!];
  });
  return workRefOf(user, holders, ix);
}

/**
 * The people the rule's home names agreeing to give it away, in Go's forms (`judgeMarks`), every mark confirmed (in a
 * handed-in report or an answer): one «моё» of another person with each of them saying «не моё»; two «делим» naming
 * each other with the rest of them saying «не моё»; each of them saying «не моё» — nobody's. A home that names nobody
 * (nobody's, a pot's, the owner's to decide, before the rule) is never moved by words alone.
 */
function agreedHome(sale: RuleSale, found: SaleHome, ix: Index): SaleHome | null {
  if (found.reason === "marks" || found.reason === "owner_claim") return null;
  const people = found.kind === "waiting"
    ? (sale.ppvSender === null ? [] : [ix.personOf(sale.ppvSender.userId)])
    : [...new Set(found.shares.map((share) => ix.personOf(share.userId)))];
  if (people.length === 0) return null;
  const marks = sale.marks.filter((mark) => mark.confirmed);
  if (marks.length === 0) return null;
  const saysNotMine = (person: string) => marks.some((mark) => ix.personOf(mark.userId) === person && mark.mark === "not_mine");
  const net = sale.netMills;
  const settled = judgeMarks(marks, ix);
  if (settled.kind === "mine") {
    const user = settled.users[0]!;
    if (people.includes(ix.personOf(user)) || !people.every(saysNotMine)) return null;
    const mills = mineMills(markOf(marks, user, ix), net);
    return sharesHome([{ workRef: workRefFor(user, sale, found, ix), userId: user, percent: percentOfNet(mills, net), mills }], "agreed", ix);
  }
  if (settled.kind === "share") {
    const [a, b] = settled.users as [number, number];
    const pa = ix.personOf(a);
    const pb = ix.personOf(b);
    if (!people.every((person) => person === pa || person === pb || saysNotMine(person))) return null;
    const halves = halvesOf(net, a, b);
    const same = found.shares.length === 2
      && halves.every((half) => found.shares.some((share) => ix.personOf(share.userId) === ix.personOf(half.userId) && share.mills === half.mills));
    if (same) return null;
    return sharesHome(halves.map((half) => ({ workRef: workRefFor(half.userId, sale, found, ix), userId: half.userId, percent: 50, mills: half.mills })), "agreed", ix);
  }
  if (settled.kind === "not_mine" && people.every(saysNotMine)) return homeOf("nobody", "agreed", { slotJunction: found.slotJunction });
  return null;
}

// ─── marks.go ────────────────────────────────────────────────────────────────

/**
 * Several shifts hold the sale and none of their people wrote last to the fan. The owner's split wins; else the
 * chatters' confirmed marks, when they agree (Hub's `judgeMarks` and `dueCreditsOf`); else it waits for a decision.
 * `holders` — every work holding it, shifts first; `shifts` — the shifts among them.
 */
function decide(sale: RuleSale, holders: readonly RuleWork[], shifts: readonly RuleWork[], ix: Index): SaleHome {
  const net = sale.netMills;
  const resolution = sale.resolution ?? [];
  if (resolution.length > 0) return sharesHome(splitShares(net, resolution, (user) => workRefOf(user, holders, ix)), "owner_split", ix);
  const settled = judgeMarks(sale.marks, ix);
  if (settled.kind === "mine") {
    const user = settled.users[0]!;
    const mark = markOf(sale.marks, user, ix);
    if (mark.confirmed) {
      const mills = mineMills(mark, net);
      return sharesHome([{ workRef: workRefOf(user, holders, ix), userId: user, percent: percentOfNet(mills, net), mills }], "marks", ix);
    }
  } else if (settled.kind === "share") {
    const [a, b] = settled.users as [number, number];
    if (markOf(sale.marks, a, ix).confirmed || markOf(sale.marks, b, ix).confirmed) {
      return sharesHome(halvesOf(net, a, b).map((half) => ({ workRef: workRefOf(half.userId, holders, ix), userId: half.userId, percent: 50, mills: half.mills })), "marks", ix);
    }
  } else if (settled.kind === "not_mine") {
    if (sale.marks.length > 0 && everyoneSaysNotMine(sale.marks, shifts, ix)) return homeOf("nobody", "marks");
  } else {
    return homeOf("decide", "marks_disagree");
  }
  return homeOf("decide", "no_last_writer");
}

/**
 * Hub's `judgeMarks`: the marks agree only as one «моё» or as two «делим» naming each other («не моё» beside them is
 * fine); no claim at all — nobody's; anything else is a dispute the owner splits.
 */
function judgeMarks(marks: readonly RuleMark[], ix: Index): { kind: "mine" | "share" | "not_mine" | "dispute"; users: number[] } {
  const claims = marks.filter((mark) => mark.mark !== "not_mine");
  if (claims.length === 0) return { kind: "not_mine", users: [] };
  if (claims.length === 1 && claims[0]!.mark === "mine") return { kind: "mine", users: [claims[0]!.userId] };
  if (claims.length === 2) {
    const [a, b] = claims as [RuleMark, RuleMark];
    if (
      a.mark === "share"
      && b.mark === "share"
      && a.shareWith !== null
      && b.shareWith !== null
      && ix.personOf(a.userId) !== ix.personOf(b.userId)
      && ix.personOf(a.shareWith) === ix.personOf(b.userId)
      && ix.personOf(b.shareWith) === ix.personOf(a.userId)
    ) {
      return { kind: "share", users: [a.userId, b.userId] };
    }
  }
  return { kind: "dispute", users: [] };
}

const NO_MARK: RuleMark = { userId: 0, mark: "not_mine", shareWith: null, ownAmountMills: null, confirmed: false };

function markOf(marks: readonly RuleMark[], user: number, ix: Index): RuleMark {
  const person = ix.personOf(user);
  return marks.find((mark) => mark.userId === user) ?? marks.find((mark) => ix.personOf(mark.userId) === person) ?? NO_MARK;
}

/** Every person whose shift holds the sale confirmed «не моё». */
function everyoneSaysNotMine(marks: readonly RuleMark[], shifts: readonly RuleWork[], ix: Index): boolean {
  return shifts.every((work) => {
    const person = ix.personOf(work.userId);
    return marks.some((mark) => ix.personOf(mark.userId) === person && mark.mark === "not_mine" && mark.confirmed);
  });
}

/** The person's work holding the sale across any of their logins (own login before another; shift before look-in), or null. */
function workRefOf(user: number, holders: readonly RuleWork[], ix: Index): string | null {
  const person = ix.personOf(user);
  let personShift: string | null = null;
  let ownVisit: string | null = null;
  let personVisit: string | null = null;
  for (const work of holders) {
    const own = work.userId === user;
    if (!own && ix.personOf(work.userId) !== person) continue;
    if (work.kind === "shift") {
      if (own) return work.ref;
      personShift ??= work.ref;
    } else if (own) {
      ownVisit ??= work.ref;
    } else {
      personVisit ??= work.ref;
    }
  }
  return personShift ?? ownVisit ?? personVisit;
}

/** A home of shares: a visit's when every share is a look-in's, else a shift's. */
function sharesHome(shares: SaleShare[], reason: SaleHomeReason, ix: Index): SaleHome {
  const allVisits = shares.every((share) => {
    const at = share.workRef === null ? undefined : ix.byRef.get(share.workRef);
    return at !== undefined && ix.works[at]!.kind === "visit";
  });
  return homeOf(allVisits ? "visit" : "shift", reason, { shares });
}

/** What a «моё» claims: the net, or the chatter's own amount, never above it. */
function mineMills(mark: RuleMark, net: number): number {
  return mark.ownAmountMills !== null && mark.ownAmountMills < net ? mark.ownAmountMills : net;
}

/** The whole percent of the net an amount is, rounded down; all of it — 100. */
function percentOfNet(mills: number, net: number): number {
  if (net === 0 || mills === net) return 100;
  return millsToNumber((millsFromInteger(mills) * 100n) / millsFromInteger(net));
}
