import { createServer, type Server } from "node:http";

import { listWbLedgerHashes, saveWbLedgerReading, type Database, type WbLedgerBody } from "@agency_hub_core/db";

import { collectLedger, placeKey } from "../../apps/runtime/src/workboard/ledger-doors.ts";
import { listenOnLoopback } from "./network.ts";

/**
 * The agency ledger's doors over a journal in memory, each counted for the window it is asked as the real one counts it
 * (ledger: internal/payroll/payouts.go, person.go, internal/reports/read.go, days.go). So a period asked whole and the same
 * one put together from the mirror's months may be compared. Amounts are micro-dollars.
 */

export interface JournalDay {
  person: string;
  date: string;
  model: string;
  amount: number;
  paid?: number;
  source?: string;
  pots?: { code: string; distributions: number; amount: number }[];
}

export interface JournalDeduction {
  person: string;
  eventId: number;
  entry: number;
  kind: "deduct" | "restore";
  date: string;
  reportDate: string;
  amount: number;
  unpaid: number;
  waived?: number;
  fanName: string;
}

type Row = Record<string, unknown>;
type Draft = Row & { id: number; person: string | null; hub_username: string; hub_user_id: number | null; report_date: string; version: number };
type ReportDay = Row & { person: string; report_date: string; page: string };
type Post = Row & { id: number; report_date: string | null; posted_at: string };

/** What no answer of Hub may carry on: the terms of pay, and what names the owner's sales and documents. */
export const LEDGER_SECRETS = { rate: 0.2345, shiftFixMicros: 7_000_000, revenueMicros: 640_000_000 };

export class FakeAgencyLedger {
  now = new Date();
  rev = 1;
  accrualFrom = "2026-10-01";
  reportsFrom = "2026-11-09";
  termsHubFrom: string | null = null;
  rebuiltAt: string | null = null;
  collectedAt: string | null = null;
  /** By the ledger's code; what is true now, as /v1/payouts says it. */
  people: Record<string, Row & { name: string; aliases: string[]; balanceMicros: number }> = {};
  days: JournalDay[] = [];
  payouts: { person: string; date: string; document: number; amount: number }[] = [];
  deductions: JournalDeduction[] = [];
  /** A person whose pots of that day the ledger cannot tell. */
  potsUnknown: { person: string; date: string } | null = null;
  drafts: Draft[] = [];
  reportDays: ReportDay[] = [];
  posts: Post[] = [];
  questions: Row[] = [];
  asked: string[] = [];
  /** It answers nothing. */
  down = false;

  answer(path: string, params: Record<string, string>): { status: number; body: unknown } {
    const { from = "", to = "" } = params;
    const inside = ({ date }: { date: string }) => date >= from && date <= to;
    const stale = (at: string | null, hours: number) => at === null || this.now.getTime() - Date.parse(at) > hours * 3_600_000;
    const generatedAt = this.now.toISOString();
    switch (path) {
      case "/v1/payouts":
        return { status: 200, body: {
          ok: true, from, to, accrualFrom: this.accrualFrom, factsFrom: "", reportsFrom: this.reportsFrom, termsHubFrom: this.termsHubFrom, basisHubFrom: null, generatedAt,
          people: Object.keys(this.people).sort().map((slug) => {
            const days = this.daysOf(slug).filter(inside);
            return {
              slug, ...this.people[slug],
              days: days.map((day) => ({ date: day.date, model: day.model, amountMicros: day.amount, worked: day.amount !== 0, pages: [{ page: "mia-1", ...LEDGER_SECRETS }], source: day.source ?? "reports" })),
              accruedMicros: sum(days), paidMicros: sum(this.payouts.filter((one) => one.person === slug && inside(one))),
            };
          }),
          checks: { stale: stale(this.collectedAt, 3) || stale(this.rebuiltAt, 2), lastSheetsCollectAt: this.collectedAt, lastRebuildAt: this.rebuiltAt },
        } };
      case "/v1/payouts/person": return this.person(params.person ?? "", from, to, generatedAt, stale(this.rebuiltAt, 2));
      case "/v1/reports": {
        const mine = this.personOf(params);
        const reports = this.drafts.filter((one) => inside({ date: one.report_date }) && (params.hub_user_id === undefined
          || String(one.hub_user_id) === params.hub_user_id || one.hub_username === params.hub_username || (mine !== null && one.person === mine)));
        return { status: 200, body: { from, to, reports: order(reports, (one) => [one.report_date, one.hub_username, one.version]) } };
      }
      case "/v1/report-days": {
        const mine = this.personOf(params);
        const days = this.reportDays.filter((one) => inside({ date: one.report_date }) && (params.hub_user_id === undefined || one.person === mine));
        return { status: 200, body: { from, to, days: order(days, (one) => [one.report_date, one.person, one.page]) } };
      }
      case "/v1/report-posts":
        return { status: 200, body: { from, to, posts: order(this.posts.filter((one) => inside({ date: one.report_date ?? one.posted_at.slice(0, 10) })), (one) => [one.posted_at, one.id]) } };
      case "/v1/questions": return { status: 200, body: { questions: this.questions } };
      case "/v1/pots": return { status: 200, body: { pots: null } };
      default: return { status: 404, body: { error: "no such door" } };
    }
  }

  private person(slug: string, from: string, to: string, generatedAt: string, stale: boolean): { status: number; body: unknown } {
    const known = this.people[slug];
    if (known === undefined) return { status: 404, body: { error: "no payout tab" } };
    const inside = ({ date }: { date: string }) => date >= from && date <= to;
    const days = this.daysOf(slug).filter(inside);
    const payouts = this.payouts.filter((one) => one.person === slug).map(({ date, document, amount }) => ({ date, document, amountMicros: amount }));
    return { status: 200, body: {
      ok: true, person: slug, name: known.name, from, to, accrualFrom: this.accrualFrom, factsFrom: "", reportsFrom: this.reportsFrom, generatedAt, ...LEDGER_SECRETS,
      accruedMicros: sum(days), paidMicros: payouts.filter(inside).reduce((total, one) => total + one.amountMicros, 0),
      balanceMicros: known.balanceMicros, oldestUnpaidDate: known.oldestUnpaidDate ?? null, lastPayout: payouts.at(-1) ?? null,
      days: days.map(({ date, model, amount, paid = 0, source }) => ({
        date, model, amountMicros: amount, worked: true, source: source ?? "reports", posts: [700], state: paid < amount ? "to_pay" : paid > 0 ? "paid" : "",
        paidMicros: paid, unpaidMicros: amount - paid, paidBy: paid > 0 ? [412] : [],
      })),
      potPay: this.potsUnknown?.person === slug && inside(this.potsUnknown) ? null
        : days.flatMap((day) => (day.pots ?? []).map((pot) => ({ date: day.date, code: pot.code, distributions: pot.distributions, amountMicros: pot.amount }))),
      adjustments: inside({ date: "2026-12-02" }) ? [{ date: "2026-12-02", amountMicros: 5_000_000, memo: "memo of the owner", document: 415 }] : [],
      deductions: this.deductions
        .filter((one) => one.person === slug && (one.unpaid !== 0 || inside(one) || inside({ date: one.reportDate })))
        .sort((left, right) => (left.reportDate === right.reportDate ? right.entry - left.entry : left.reportDate < right.reportDate ? 1 : -1))
        .map((one) => ({
          eventId: one.eventId, kind: one.kind, date: one.date, reportDate: one.reportDate, pageLabel: "mia-1", fanName: one.fanName, amountMicros: one.amount,
          ...(one.waived ? { waivedMicros: one.waived } : {}), state: one.kind === "restore" ? "returned" : one.unpaid !== 0 ? "open" : "settled", settledBy: one.unpaid === 0 ? [412] : null,
        })),
      payouts: payouts.filter(inside),
      checks: { stale, lastRebuildAt: this.rebuiltAt },
    } };
  }

  private daysOf(slug: string): JournalDay[] {
    return order(this.days.filter((day) => day.person === slug), (day) => [day.date, day.model]);
  }

  /** The person of a login: by a draft that names it, else by their names. */
  private personOf(params: Record<string, string>): string | null {
    const byDraft = this.drafts.find((one) => one.person !== null && String(one.hub_user_id) === params.hub_user_id);
    return byDraft?.person ?? Object.keys(this.people).find((slug) => [slug, ...this.people[slug]!.aliases].includes(params.hub_username ?? "")) ?? null;
  }

  /** Its own service at an address; null — no address could be taken here. */
  async listen(key: string): Promise<{ url: string; close(): Promise<void> } | null> {
    const server: Server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://ledger.test");
      const allowed = request.headers.authorization === `Bearer ${key}`;
      this.asked.push(url.pathname);
      const { status, body } = !allowed ? { status: 401, body: {} } : this.down ? { status: 500, body: { error: "a sum 43210" } } : this.answer(url.pathname, Object.fromEntries(url.searchParams));
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
    const address = await listenOnLoopback(server, "the fake agency ledger");
    if (!address) return null;
    return { url: `http://${address.host}:${address.port}`, close: () => new Promise((resolve) => void server.close(() => resolve())) };
  }
}

const sum = (rows: readonly { amount: number }[]) => rows.reduce((total, one) => total + one.amount, 0);

function order<T>(rows: readonly T[], by: (row: T) => readonly (string | number)[]): T[] {
  return [...rows].sort((left, right) => {
    const [a, b] = [by(left), by(right)];
    const at = a.findIndex((value, index) => value !== b[index]);
    return at < 0 ? 0 : a[at]! < b[at]! ? -1 : 1;
  });
}

/** The mirror as it is after a whole reading of this ledger. `first` — the bodies written before the others. */
export async function mirrorLedger(db: Database, ledger: FakeAgencyLedger, options: { asOf?: Date; first?: (body: WbLedgerBody) => boolean } = {}): Promise<void> {
  const collected = await collectLedger(undefined, async (path, params, absentOn) => {
    const { status, body } = ledger.answer(path, params);
    if (status === 200) return JSON.parse(JSON.stringify(body)) as unknown;
    if (absentOn?.includes(status)) return undefined;
    throw new Error(`the fake ledger: ${status} of ${path}`);
  }, { now: ledger.now, whole: true, people: new Map() });
  const bodies = [...collected.bodies.values()];
  const first = options.first ?? (() => false);
  ledger.rev += 1;
  await saveWbLedgerReading(db, {
    instance: "one", rev: ledger.rev, asOf: options.asOf ?? ledger.now, whole: true, filledFrom: collected.filledFrom, recentFrom: collected.recentFrom, feeds: {},
    checks: collected.checks, changed: [...bodies.filter(first), ...bodies.filter((body) => !first(body))],
    gone: (await listWbLedgerHashes(db)).filter((place) => !collected.bodies.has(placeKey(place))),
  });
}
