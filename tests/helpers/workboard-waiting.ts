import type { TeamQuestionAskBody } from "@agency_hub_core/contracts";
import {
  createFanslyPage, createModel, grantTeamRole, insertPersonLogin, insertPersonRow, insertPersonScheduleSlot, openMatter, replacePersonWorkingPages,
  type MatterOpenInput,
} from "@agency_hub_core/db";
import { moscowDayOfMs } from "@agency_hub_core/shared";

import type { buildApiServer } from "../../apps/runtime/src/api/server.ts";
import type { AppContext } from "../../apps/runtime/src/bootstrap.ts";
import { assignPageToUser, createUserAccount, principalOfLogin, setUserPassword, type HumanAuthPrincipal } from "../../apps/runtime/src/services/auth.ts";
import { answerQuestion, askTeamQuestion, revokeSwap } from "../../apps/runtime/src/services/team-questions.ts";
import { fixtureUserId } from "./user-identity.ts";

// The teams whose «Ждут вас» the tests of its rows read. Mia is Lena's: Anna (with a second login) and Carl work one of her
// two pages. Ada has no lead: Boris works her page. Nova's lead, Mira, is invited and has not signed in: she leads nothing yet.

const DAY_MS = 86_400_000;
const CLI = { source: "cli" } as const;
const passwordOf = (login: string) => `${login}-password-for-tests`;
export const WAITING_LOGINS = ["boss", "lena", "anna", "anna2", "carl", "boris", "mira", "kate"] as const;
export type WaitingLogin = (typeof WAITING_LOGINS)[number];

export class WaitingTeams {
  readonly users = {} as Record<WaitingLogin, number>;
  readonly people = {} as Record<Exclude<WaitingLogin, "boss" | "anna2">, number>;
  readonly models = {} as Record<"mia" | "ada" | "nova", number>;
  readonly pages = {} as Record<"mia-1" | "mia-2" | "ada-1" | "nova-1", number>;
  /** Days ahead of a real today: the services refuse a swap of a passed one. */
  readonly day = (ahead: number) => moscowDayOfMs(Date.now() + ahead * DAY_MS);

  private constructor(readonly app: AppContext) {}

  static async found(app: AppContext): Promise<WaitingTeams> {
    const teams = new WaitingTeams(app);
    await teams.seed();
    return teams;
  }

  query(text: string, values: unknown[] = []) {
    return this.app.pool.query(text, values);
  }

  async reader(login: WaitingLogin): Promise<HumanAuthPrincipal> {
    return { ...(await principalOfLogin(this.app, this.users[login]))!, authSessionId: 1 };
  }

  /** The login's own session of a running server. */
  async cookie(server: Awaited<ReturnType<typeof buildApiServer>>, login: WaitingLogin): Promise<string> {
    const response = await server.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: login, password: passwordOf(login) } });
    const header = response.headers["set-cookie"];
    if (response.statusCode !== 200 || header === undefined) throw new Error(`${login} cannot sign in: ${response.body}`);
    return String(Array.isArray(header) ? header[0] : header).split(";")[0]!;
  }

  async givePage(login: WaitingLogin, pageLabel: keyof WaitingTeams["pages"]): Promise<void> {
    await assignPageToUser(this.app, { userId: this.users[login], pageLabel }, CLI);
  }

  private async seed(): Promise<void> {
    const { app, users, people, models, pages } = this;
    for (const [slug, labels] of [["mia", ["mia-1", "mia-2"]], ["ada", ["ada-1"]], ["nova", ["nova-1"]]] as const) {
      models[slug] = (await createModel(app.db, { slug, name: slug }))!.id;
      for (const label of labels) pages[label] = (await createFanslyPage(app.db, { modelId: models[slug], label }))!.id;
    }
    for (const [name, role, assigned] of [
      ["boss", "owner", []], ["lena", "team_lead", ["mia-1", "mia-2"]], ["anna", "chatter", ["mia-1"]], ["anna2", "chatter", []],
      ["carl", "chatter", ["mia-1"]], ["boris", "chatter", ["ada-1"]], ["mira", "chatter", ["nova-1"]], ["kate", "chatter", []],
    ] as const) {
      const password = passwordOf(name);
      await createUserAccount(app, { username: name, role, ...(role === "chatter" ? {} : { password }) }, CLI);
      users[name] = await fixtureUserId(app, name);
      if (role === "chatter" && name !== "mira") await setUserPassword(app, { userId: users[name], password }, CLI);
      for (const pageLabel of assigned) await this.givePage(name, pageLabel);
      if (name === "boss") continue;
      if (name === "anna2") {
        await insertPersonLogin(app.db, { personId: people.anna, userId: users.anna2, linkedByUserId: null });
        continue;
      }
      people[name] = (await insertPersonRow(app.db, {
        code: name, displayName: `${name} by name`, kind: "human", role: name === "lena" || name === "mira" ? "team_lead" : "chatter",
        state: name === "mira" ? "invited" : "working", leftOn: null, telegramUserId: null, telegramHandle: null, reportTag: null, onboarding: [],
        note: null, importNotes: [], origin: "owner", createdByUserId: null,
      })).id;
      await insertPersonLogin(app.db, { personId: people[name], userId: users[name], linkedByUserId: null });
      await replacePersonWorkingPages(app.db, people[name], assigned.map((label) => pages[label]));
    }
    await grantTeamRole(app.db, { personId: people.lena, modelId: models.mia, kind: "lead", grantedByUserId: users.boss });
    await grantTeamRole(app.db, { personId: people.mira, modelId: models.nova, kind: "lead", grantedByUserId: users.boss });
  }

  /** An open matter of an agent's; its kind is what stands before the colon. */
  async matter(key: string, over: Partial<MatterOpenInput> = {}, at?: Date): Promise<number> {
    const { matter } = await openMatter(this.app.db, {
      key, kind: key.slice(0, key.indexOf(":")), source: "agent", title: `A matter ${key}`, object: null, pageIds: [], owner: { role: "owner" },
      money: false, evidence: {}, link: null, ...over,
    }, { door: "system" }, at);
    return matter.id;
  }

  async ask(login: WaitingLogin, body: Pick<TeamQuestionAskBody, "pageLabel" | "kind" | "text"> & Partial<TeamQuestionAskBody>): Promise<number> {
    return (await askTeamQuestion(this.app, await this.reader(login), { door: "workboard", ...body })).question.id;
  }

  async answer(login: WaitingLogin, id: number, answer: "yes" | "no", text?: string): Promise<void> {
    await answerQuestion(this.app, await this.reader(login), id, { answer, ...(text === undefined ? {} : { text }) });
  }

  async revoke(login: WaitingLogin, id: number): Promise<void> {
    await revokeSwap(this.app, await this.reader(login), id);
  }

  /** Anna's standing hours, which a swap of hers takes. */
  async annaWorks(): Promise<void> {
    await insertPersonScheduleSlot(this.app.db, {
      personId: this.people.anna, pageId: null, startMinute: 720, endMinute: 1200, weekdays: null, validFrom: "2026-01-01", createdByUserId: null,
    });
  }

  /** Anna cannot come in so many days, Carl covers her. */
  swap(ahead: number): Promise<number> {
    return this.ask("anna", {
      pageLabel: "mia-1", kind: "swap", text: "Cannot come", swap: { date: this.day(ahead), pageLabels: ["mia-1"], start: "12:00", end: "20:00", coverPersonCode: "carl" },
    });
  }
}
