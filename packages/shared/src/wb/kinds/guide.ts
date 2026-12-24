/** A person's estimate of a week, as Hub prepared it (apps/runtime weekly-guide.ts): the key is `<its Monday>:<person id>`, the row theirs and the owner's. */
export interface WbGuideDoc {
  from: string;
  to: string;
  mode: "target" | "range" | "learning" | "no_schedule";
  flexible: boolean;
  forecast?: {
    shifts: number; weeklyCounts: number[]; availableDays: number; minutes: number; expectedMinutes: number; pages: string[];
    perShiftMills: number | null; sample: number; rateMills: number | null; growthRateMills: number | null;
  } | undefined;
  stretch?: { targetMills: number; repeatedRateMills: number | null; rateMills: number | null } | undefined;
  leaves?: { from: string; to: string }[] | undefined;
  swaps?: { kind: "off" | "cover"; start: string; end: string; pages: string[] }[] | undefined;
  baseMills: number | null;
  targetMills: number | null;
  range: { lowMills: number; highMills: number } | null;
  bestWeekMills: number | null;
  slots: {
    start: string; end: string; pages: string[]; expectedMinutes: number; sample: number; weeks: number; coveragePercent?: number | undefined;
    rateMills: number | null; growthRateMills: number | null; estimateMills: number | null;
  }[];
  comparison: {
    pages: string[]; recent: WbGuidePeriod; previous: WbGuidePeriod;
    highlight: { userId: number; startedAt: string; fromMinute: number; toMinute: number; purchases: number; netMills: number } | null;
  } | null;
  /** The owner's alone, for the pace (rules/weekly-pace.ts): the windows a shift with no day of its own may take; null — not known. */
  floating?: { start: string; end: string }[] | null | undefined;
}

export interface WbGuidePeriod {
  from: string;
  to: string;
  shifts: number;
  ppv: number;
  ppvPerHourMills: number;
}

export const guideKeyOf = (monday: string, personId: number): string => `${monday}:${personId}`;
