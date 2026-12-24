import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { demoError, hoursAgo, iso, queryNumber, type DemoHandlers, type DemoRequest } from "../core.ts";
import { DEMO_MODELS } from "../world.ts";
import { peopleHandlers } from "./people.ts";
import { answerOf } from "./rows.ts";
import { chatterLeads } from "./shell.ts";

/**
 * Teams (products package T): the team records and a lead's notes on a shift, kept in memory. The demo's team lead
 * leads «Mia Hart»; the owner grants all three, the lead «видит» and «ведёт кастомы» on it.
 */

type Roles = KernelOperationResponse<"teamRoles">;
type Note = KernelOperationResponse<"reviewNotes">["notes"][number];

const records: Roles["records"] = [
  { personId: 4, personCode: "alex", personName: "Алекс", modelId: 1, kind: "customs", grantedByName: "владелец", grantedAt: "2026-11-01T09:00:00.000Z" },
];
/** Who leads the first model, since when: Марта, or the chatter who does (`chatter-lead`). `today-noteam` — nobody yet, `today-first` — from yesterday. */
function leadRecord(request: DemoRequest): Roles["records"] {
  if (request.scenario === "today-noteam") return [];
  const lead = chatterLeads(request) ? { personId: 4, personCode: "alex", personName: "Алекс" } : { personId: 2, personCode: "marta", personName: "Марта" };
  const grantedAt = request.scenario === "today-first" ? iso(hoursAgo(request.now, 24)) : "2026-11-01T09:00:00.000Z";
  return [{ ...lead, modelId: 1, kind: "lead", grantedByName: "владелец", grantedAt }];
}

const notes = new Map<string, Note[]>();
let nextNote = 1;

/** A lead or the owner wrote a note on a review of theirs. */
export const demoNoted = (userId: number): boolean => notes.has(String(userId));

export const teamsHandlers: DemoHandlers = {
  teamRoles: (request) => ({
    models: DEMO_MODELS.map((model) => ({
      id: model.id, slug: model.slug, name: model.name,
      canGrant: request.role === "owner" || ((request.role === "team_lead" || chatterLeads(request)) && model.id === 1),
      canGrantLead: request.role === "owner",
      leadName: model.id === 1 ? "Тимлид" : null,
    })),
    records: [...leadRecord(request), ...records],
    serverNow: request.now.toISOString(),
  }),
  teamRoleSet: (request) => {
    const body = request.body as { personCode: string; modelId: number; kind: "lead" | "customs" | "view"; granted: boolean };
    const lead = request.role === "team_lead" || chatterLeads(request);
    if ((request.role === "chatter" && !lead) || (lead && (body.kind === "lead" || body.modelId !== 1))) {
      return demoError(403, "Forbidden", "Это может тот, кто ведёт команду этой модели");
    }
    const at = records.findIndex((one) => one.personCode === body.personCode && one.modelId === body.modelId && one.kind === body.kind);
    const person = answerOf(peopleHandlers, "teamPeople", { ...request, role: "owner" })?.people.find((one) => one.code === body.personCode);
    if (person === undefined) return demoError(404, "Not Found", "No such person");
    if (body.granted && at < 0) {
      records.push({ personId: person.id, personCode: person.code, personName: person.displayName, modelId: body.modelId, kind: body.kind, grantedByName: "вы", grantedAt: request.now.toISOString() });
    }
    if (!body.granted && at >= 0) records.splice(at, 1);
    return { changed: true, savedAt: request.now.toISOString() };
  },
  reviewNotes: (request) => {
    const key = `${queryNumber(request, "userId", 0)}`;
    return { shiftId: 1, notes: notes.get(key) ?? [], canWrite: request.role !== "chatter", serverNow: request.now.toISOString() };
  },
  reviewNoteAdd: (request) => {
    if (request.role === "chatter") return demoError(403, "Forbidden", "Заметку оставляет тот, кто ведёт команду");
    const body = request.body as { userId: number; text: string };
    const list = notes.get(String(body.userId)) ?? [];
    const id = nextNote++;
    list.push({ id, chatKey: null, authorName: request.role === "owner" ? "Владелец" : "Тимлид", text: body.text, createdAt: request.now.toISOString() });
    notes.set(String(body.userId), list);
    return { id, savedAt: request.now.toISOString() };
  },
};
