import type { Platform } from "../../types.ts";

/** A person of the registry as their team sees them. The key is the person's id. */
export interface WbPersonDoc {
  code: string;
  displayName: string;
  kind: "human" | "agent" | "service";
  role: "owner" | "team_lead" | "chatter" | "content_manager" | "contractor" | "agent" | "service";
  state: "invited" | "set_up" | "working" | "left";
  /** Days are Moscow's, moments ISO. */
  leftOn: string | null;
  origin: "owner" | "import" | "proposal";
  createdAt: string;
  updatedAt: string;
  logins: WbPersonLogin[];
  /** The pages they work, in the owner's order: their teams follow from these, never from what their login was given. */
  workingPages: { pageLabel: string; platform: Platform; modelSlug: string; modelName: string }[];
  /** The line of the schedule for every page that holds today, else the next to begin, and the pages with a line of their own. */
  schedule: WbScheduleSlot | null;
  pageSchedules: WbScheduleSlot[];
  /** In the reader's own row alone. */
  own?: WbPersonOwn;
  /** Of a chatter not working yet, or in the week from their first minute of work: for the owner and whoever leads a team of theirs. */
  newcomer?: WbPersonNewcomer;
}

/** The first week of a chatter, on the reader's pages. */
export interface WbPersonNewcomer {
  start: WbPersonStart | null;
  /** The beginning of their first minute of work. Null — there was none, or `elsewhere`. */
  firstActiveAt: string | null;
  /** It was on a page the reader does not see: when, is not told. */
  elsewhere?: true;
}

export interface WbPersonLogin {
  userId: number;
  /** The login itself: for the owner, whoever leads a team, and the person; empty for anyone else. */
  username: string;
  role: "owner" | "team_lead" | "chatter" | "content_manager";
  /** `invited` — it has no password yet. */
  state: "active" | "invited" | "disabled" | "deleted";
  /** Its latest use, the beginning of that quarter of an hour. The owner's; no field — never used. */
  seenAt?: string;
}

export interface WbScheduleSlot {
  id: number;
  personId: number;
  pageId: number | null;
  pageLabel: string | null;
  startMinute: number;
  endMinute: number;
  start: string;
  end: string;
  weekdays: ("mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun")[] | null;
  validFrom: string | null;
  validTo: string | null;
}

export interface WbPersonOwn {
  /** «Начало»; null — nothing to show: not a human, or no login that can sign in. */
  start: WbPersonStart | null;
  /** Since when it stands written where to pay them. What is written is in no row. */
  payoutWrittenAt: string | null;
  /** They hand shifts in through Hub. */
  submitsShift: boolean;
  /** Hub has kept a shift or a look-in of theirs. */
  hasShifts: boolean;
  /** The models of their teams, the live records on these, and what they may give. */
  teams: WbTeamRecords;
}

export type WbPersonStartStep = "install" | "extension" | "pages" | "activity" | "payout";

export interface WbPersonStart {
  newcomer: boolean;
  signedUp: boolean;
  steps: { step: WbPersonStartStep; done: boolean; doneAt: string | null }[];
  done: number;
  total: number;
  current: WbPersonStartStep | null;
  since: string | null;
  stuck: boolean;
  extension: { label: string; signedInAt: string; active: boolean } | null;
  pages: { pageLabel: string; platform: Platform; modelName: string }[];
  firstActivity: { at: string; pageLabel: string } | null;
}

export interface WbTeamRecords {
  models: { id: number; slug: string; name: string; canGrant: boolean; canGrantLead: boolean; leadName: string | null }[];
  records: {
    personId: number; personCode: string; personName: string; modelId: number;
    kind: "lead" | "customs" | "view"; grantedByName: string | null; grantedAt: string;
  }[];
}
