import { findLoginPersonScope } from "@agency_hub_core/db";
import type { UserRole } from "@agency_hub_core/shared";

import type { AuthPrincipal, HumanAuthPrincipal } from "./auth.ts";
import { AppError, ForbiddenError, UnauthorizedError } from "./errors.ts";
import type { AppContext } from "../bootstrap.ts";
import { principalOfServerGrant } from "./signin-handoff.ts";

/**
 * ContentOps acts in Hub AS THE SIGNED-IN PERSON (products plan §2.4, package C2: «Публикации» and «Статистика» are
 * ContentOps' own screens, Hub stays the engine). Its server calls these routes with its own key (`signin:contentops`)
 * and the person's live sign-in grant; Hub resolves the grant to that person's principal (signin-handoff.ts
 * `principalOfServerGrant`) and runs the same service functions the console's routes run, so the rights are Hub's alone:
 * the owner every page, a content manager the pages of the models of her working pages (`pageScopeFor`),
 * anyone else nothing. Every change is recorded as the person's (`auditCtx` of the person), never as the key's.
 *
 * THIS TABLE is every operation of the door, AND NOTHING ELSE: a route of the door that is not here refuses (deny by
 * default, `doorPerson`). The mechanism is not publications': another package adds a row here and nothing else of it.
 *
 * Adding a row: (1) its contract entry in packages/contracts (key = the row's key, `auth: { kind: "agentKey" }`,
 * `tags: ["person-door"]`, body extends `{ client: "contentops", grant }`, path under `/api/v1/person/`); (2) its route
 * calls `doorPerson(app, agentKey, request.body, "<row key>")` and then the console's own service with the returned
 * person; (3) the row here with its `roles`; (4) its call in `CALLS` of
 * tests/person-door.integration.test.ts — the test fails until every `person-door` route of the contract is a row and
 * has a call, and walks it as every persona by `roles`. The owner's standing rules (a page's settings, the global
 * switches, deleting a live post, «Убрать всё», the pages' sign-in state) are rows of `OWNER`.
 */
/** Who opens a row: the owner and a content manager (her pages), or the owner alone. A row may name any roles. */
const SCREEN = ["owner", "content_manager"] as const satisfies readonly UserRole[];
const OWNER = ["owner"] as const satisfies readonly UserRole[];
/**
 * «Съёмка»'s custom orders: the owner, a content manager, and whoever leads customs of a model — the record «ведёт
 * кастомы» may be held by a chatter's or a team lead's login, and Hub gives such a person ContentOps whatever the role
 * (`productsOf`). So every role is let in here; who reads and moves which order is cut by
 * services/custom-orders/person.ts and the leaders' rule: a chatter or a team lead who leads no customs reads none.
 */
const SHOOTING = ["owner", "content_manager", "chatter", "team_lead"] as const satisfies readonly UserRole[];
/**
 * A content manager's publications and statistics are HER WORKING PAGES' (plan §11 item 13: «КМ OF Лоры видит общую
 * библиотеку Лоры, а план и публикации — своих страниц»): Lora's OnlyFans content manager neither reads nor approves
 * the posts of Lora's Fansly pages. «Съёмка» keeps its own rule (custom-orders/person.ts); the owner, every page.
 */
const OWN = "working" as const;

export const PERSON_DOOR_OPERATIONS = {
  // «Публикации»: the feed, the card, the platforms' schedules and the settings, and their actions.
  personPublicationList: { roles: SCREEN, pages: OWN },
  personPublicationGet: { roles: SCREEN, pages: OWN },
  // The card's «Стена» and «Тиры»: the page's walls and tiers by name, never prices (the agents' read).
  personPublicationTargets: { roles: SCREEN, pages: OWN },
  personPublicationApprove: { roles: SCREEN, pages: OWN },
  personPublicationCancel: { roles: SCREEN, pages: OWN },
  personPublicationWithdraw: { roles: SCREEN, pages: OWN },
  personPublicationReplace: { roles: SCREEN, pages: OWN },
  personPublicationResolve: { roles: SCREEN, pages: OWN },
  personPublicationQueueList: { roles: SCREEN, pages: OWN },
  personPublicationQueueRefresh: { roles: SCREEN, pages: OWN },
  personPublicationSettingsList: { roles: SCREEN, pages: OWN },
  // Read beside the settings: the publishing switches alone, never the rest of the config.
  personPublicationSwitches: { roles: SCREEN, pages: OWN },
  personPublicationSettingsUpdate: { roles: OWNER, pages: OWN },
  personPublicationDeletePost: { roles: OWNER, pages: OWN },
  personPublicationWithdrawPage: { roles: OWNER, pages: OWN },
  personPublicationSwitchSet: { roles: OWNER },
  personFanslyLoginPages: { roles: OWNER },
  // «Статистика»: what of a page's media is watched, bought and commented.
  personCreatorStatsContent: { roles: SCREEN, pages: OWN },
  personCreatorStatsMedia: { roles: SCREEN, pages: OWN },
  personContentComments: { roles: SCREEN, pages: OWN },
  // «Съёмка» (package C3): the shooting side of custom orders, and its steps.
  personCustomOrderList: { roles: SHOOTING },
  personCustomOrderStep: { roles: SHOOTING },
} as const satisfies Record<string, PersonDoorRow>;

/**
 * A row of the door: `roles` — the Hub roles of the people it serves. What a person reads or changes within it is cut by
 * the operation's own service by the person's page scope (`pageScopeFor`, `canAccessPage`), never here.
 */
export interface PersonDoorRow {
  roles: readonly UserRole[];
  /** `working`: a content manager acts on her own working pages alone, not every page of her models. */
  pages?: typeof OWN;
}

export type PersonDoorOperation = keyof typeof PERSON_DOOR_OPERATIONS;

/** The one client that acts as a person here: ContentOps, the content manager's product. */
export const PERSON_DOOR_CLIENT = "contentops";
const CAPABILITY = "signin:contentops";

/**
 * The person a door request acts as, or the refusal: the key must be ContentOps' (`signin:contentops`), the grant live,
 * the operation on the table and open to the person's role.
 */
export async function doorPerson(
  app: AppContext,
  key: AuthPrincipal,
  body: { client: string; grant: string },
  operation: string,
): Promise<HumanAuthPrincipal> {
  if (key.kind !== "agent" || !key.capabilities.includes(CAPABILITY)) {
    throw new AppError(`agent key lacks the ${CAPABILITY} capability`, 403, "agent_capability_missing");
  }
  const row = (PERSON_DOOR_OPERATIONS as Readonly<Record<string, PersonDoorRow>>)[operation];
  if (row === undefined || body.client !== PERSON_DOOR_CLIENT) throw new ForbiddenError("Not an operation of the person's door");
  const person = await principalOfServerGrant(app, { client: body.client, grant: body.grant });
  if (person === null) throw new UnauthorizedError("The person's sign-in is over", { reason: null });
  if (!row.roles.includes(person.user.role)) throw new ForbiddenError("Это действие вашей роли не открыто");
  if (row.pages === OWN && person.user.role === "content_manager") {
    const scope = await findLoginPersonScope(app.db, person.user.id);
    const own = scope === null || scope.state === "left" ? [] : scope.workingPageIds;
    return { ...person, assignedPageIds: own.filter((id) => person.assignedPageIds.includes(id)) };
  }
  return person;
}

/**
 * A vault album's OnlyFans API account — the day's ceiling, what the albums spent of it, what is left, the balance —
 * is agency money: the owner's alone through the door. Anyone else gets the album's own run and cost (its estimate,
 * what it spent, why the uploads stopped), never the account (the reviewers' P3-6).
 */
export function albumAccountFor<P extends { albumRun?: { account: unknown } | null | undefined }>(role: string, publication: P): P {
  if (role === "owner" || !publication.albumRun) return publication;
  return { ...publication, albumRun: { ...publication.albumRun, account: null } } as P;
}
