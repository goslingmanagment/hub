import type { PersonLogin, PersonScheduleSlot } from "@agency_hub_core/contracts";
import type { PersonLoginRow, PersonScheduleSlotRow } from "@agency_hub_core/db";

/** How a person's login and schedule read, pure: the registry's doors (index.ts) and Workboard's rows show the same. */

/** Minute of the day → `HH:MM`; 1440 → `24:00`. */
export function slotTime(minute: number): string {
  const hours = Math.floor(minute / 60);
  return `${String(hours).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

export function loginState(login: Pick<PersonLoginRow, "hasPassword" | "disabledAt" | "deletedAt">): PersonLogin["state"] {
  if (login.deletedAt) return "deleted";
  if (login.disabledAt) return "disabled";
  return login.hasPassword ? "active" : "invited";
}

export function slotView(slot: PersonScheduleSlotRow): PersonScheduleSlot {
  return {
    id: slot.id,
    personId: slot.personId,
    pageId: slot.pageId,
    pageLabel: slot.pageLabel,
    startMinute: slot.startMinute,
    endMinute: slot.endMinute,
    start: slotTime(slot.startMinute),
    end: slotTime(slot.endMinute),
    weekdays: (slot.weekdays as PersonScheduleSlot["weekdays"]) ?? null,
    validFrom: slot.validFrom,
    validTo: slot.validTo,
  };
}

/** The slot holding on `today`, else the next one to begin; slots come oldest first. */
function currentSlot<T extends { validFrom: string | null; validTo: string | null }>(slots: readonly T[], today: string): T | null {
  let holding: T | null = null;
  for (const slot of slots) {
    if ((slot.validFrom === null || slot.validFrom <= today) && (slot.validTo === null || slot.validTo >= today)) holding = slot;
  }
  if (holding) return holding;
  return slots.find((slot) => slot.validFrom !== null && slot.validFrom > today) ?? null;
}

/** The person's line for every page, and each page's own line, as they hold on `today`. */
export function slotsNow(slots: readonly PersonScheduleSlotRow[], today: string) {
  const general = currentSlot(slots.filter((slot) => slot.pageId === null), today);
  const pageIds = [...new Set(slots.flatMap((slot) => (slot.pageId === null ? [] : [slot.pageId])))];
  const pages = pageIds.flatMap((pageId) => {
    const slot = currentSlot(slots.filter((one) => one.pageId === pageId), today);
    return slot ? [slot] : [];
  });
  return { general, pages };
}
