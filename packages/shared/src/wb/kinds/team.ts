import type { ScheduleLine } from "../schedule.ts";

/**
 * The chat team of a model with its schedule, for whoever leads it and the owner: what «Сегодня» finds of it who is due and
 * is not at work, and the hours nobody covers. The key is the model's id.
 */
export interface WbTeamDoc {
  name: string;
  /** Null — nobody leads it: its matters are the owner's. */
  leadName: string | null;
  pages: { id: number; label: string }[];
  /** By name. */
  members: WbTeamMember[];
  /** Any of them has a standing line in the schedule, of whatever days. */
  scheduled: boolean;
  /** Their lines that run in the days around now: the standing ones, then the swaps'. */
  lines: ScheduleLine[];
}

export interface WbTeamMember {
  personId: number;
  name: string;
  /** Their living logins. */
  userIds: number[];
  /** The pages of the team they work. */
  pageIds: number[];
  /** On a shift now, on whatever pages: which, is not said, they may be another team's. */
  onShift: boolean;
}
