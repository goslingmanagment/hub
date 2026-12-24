import type { CardLogin } from "../person-shifts.ts";

/** The money of the shifts, as far as no single sale or shift says it. */
export type WbDayPageDoc = WbDaySum | WbMoneyRule;

/** Key `<day>:<pageId>`: what the sales of a page's Moscow day add up to in the data itself. The owner's, who alone has every sale. */
export interface WbDaySum {
  is: "day";
  sales: number;
  netMills: number;
}

/** What the shifts' money is counted by; the row is of no day. */
export const WB_MONEY_RULE_KEY = "rule";

export interface WbMoneyRule {
  is: "rule";
  /** The first Moscow day the screens count by the rule of whose a sale is; null — they do not. */
  ruleFrom: string | null;
  /** The first minute of anybody's work Hub has; null — none. */
  knownSince: string | null;
  /** The logins that worked on the reader's pages, whenever it was, or are of whom they lead or see the team of, their people's other ones and the reader's own. The owner — every login. */
  logins: WbWorkedLogin[];
}

export interface WbWorkedLogin {
  userId: number;
  username: string;
  personId: number | null;
  /** The ledger's code of the person too; absent in a row made before it was told. */
  personCode?: string | null;
  /** As the registry has the person; null — a login of nobody. */
  displayName: string | null;
  /** The login's first minute Hub has; null — it never worked. */
  firstAt: string | null;
  /** For the owner, and for whoever leads a team or was given «видит команду» of one: of the logins of their teams, and of any that worked on their pages. */
  card?: WbLoginCard;
}

/** What a login's card says of it: its role, whether it signs in, the pages it was given. */
export type WbLoginCard = Omit<CardLogin, "userId" | "username">;
