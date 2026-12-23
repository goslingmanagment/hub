import {
  isMatterCheckKind, isMatterMirrorKind, isReportPostMatterKind, MATTER_CHECK_KIND_PERIODS, MATTER_CHECK_KINDS, MATTER_MIRROR_KIND_ROLES,
  MATTER_MIRROR_KINDS, type MatterMirrorKind,
} from "@agency_hub_core/contracts";
import type { MatterCheckRow } from "@agency_hub_core/db";
import type { MatterKindState } from "@agency_hub_core/shared";

/** The kinds of matters Hub's own server keeps: whose they are, how often their source is asked, whether it answered lately. Pure. */

/** The mirrored kinds and the checks (package K). */
export const KEPT_MATTER_KINDS: readonly string[] = [...MATTER_MIRROR_KINDS, ...MATTER_CHECK_KINDS];

/** Whose matters a kept kind's are: a mirrored one's role, the owner's checks; null — another writer's kind. */
export function matterKindRole(kind: string): "owner" | "team_lead" | null {
  if (isMatterMirrorKind(kind)) return MATTER_MIRROR_KIND_ROLES[kind];
  return isMatterCheckKind(kind) ? "owner" : null;
}

const MINUTE = 60_000;
/** The ledger's reads are heavier and change with the posts' collection: every five minutes, as the screens read them. */
const LEDGER_KINDS: ReadonlySet<MatterMirrorKind> = new Set(["ledger.sale_question", "ledger.report_post", "ledger.paid_day_changed"]);

/** How often the mirror asks a kind's source. */
export function matterMirrorPeriodMs(kind: MatterMirrorKind): number {
  return LEDGER_KINDS.has(kind) ? 5 * MINUTE : MINUTE;
}

/** How often Hub's server asks the source of a kind it keeps (the mirrors' and the checks' of package K); null — another writer's kind. */
export function matterKindPeriodMs(kind: string): number | null {
  if (isMatterMirrorKind(kind)) return matterMirrorPeriodMs(kind);
  if (isMatterCheckKind(kind)) return MATTER_CHECK_KIND_PERIODS[kind] * MINUTE;
  // A chatter's post to fix: the mirror's ledger read of the reports, every five minutes.
  if (isReportPostMatterKind(kind)) return 5 * MINUTE;
  return null;
}

/**
 * Whether a kind the server keeps is known now: its source answered on the
 * last try, within three of its periods and a minute. Otherwise it is «не
 * проверено». Another writer's kind with a check row is known while its last
 * try answered.
 */
export function matterKindChecked(check: Pick<MatterCheckRow, "attemptedAt" | "answeredAt"> | undefined, kind: string, now: Date): boolean {
  if (check === undefined || check.answeredAt === null) return false;
  if (check.attemptedAt.getTime() > check.answeredAt.getTime()) return false;
  const period = matterKindPeriodMs(kind);
  return period === null || now.getTime() - check.answeredAt.getTime() <= 3 * period + MINUTE;
}

/** What «Ждут вас» says of a kind. One nobody checks (an agent's) is known as it is: its matters are what its writer said. */
export function matterKindState(kind: string, check: Pick<MatterCheckRow, "attemptedAt" | "answeredAt" | "applicable"> | undefined, now: Date): MatterKindState {
  if (check === undefined && matterKindPeriodMs(kind) === null) return { checked: true, applicable: true };
  return { checked: matterKindChecked(check, kind, now), applicable: check?.applicable ?? true };
}
