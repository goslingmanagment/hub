import * as work from "../../apps/runtime/src/services/chatter-work.ts";

// A person's minutes as a test writes them, one by one, and the work of them (services/chatter-work.ts takes them packed).

export interface ActivityMinute {
  /** The start of the minute, ms. */
  at: number;
  pageLabel: string;
  input: boolean;
}

type Rest<Args extends unknown[]> = Args extends [unknown, ...infer After] ? After : never;

export const packed = (minutes: readonly ActivityMinute[]): work.PageMinutes[] => [...new Set(minutes.map((minute) => minute.pageLabel))].map((pageLabel) => ({
  pageLabel, minutes: minutes.filter((minute) => minute.pageLabel === pageLabel).map(({ at, input }) => (at / 60_000) * 2 + Number(input)),
}));
export const workOfMinutes = (minutes: readonly ActivityMinute[], ...rest: Rest<Parameters<typeof work.workOfMinutes>>) => work.workOfMinutes(packed(minutes), ...rest);
export const standingWorkOfMinutes = (minutes: readonly ActivityMinute[], ...rest: Rest<Parameters<typeof work.standingWorkOfMinutes>>) =>
  work.standingWorkOfMinutes(packed(minutes), ...rest);
