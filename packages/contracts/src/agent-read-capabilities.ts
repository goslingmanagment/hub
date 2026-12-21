/**
 * Agent Read Plane — the closed capability matrix.
 *
 * WHY A SEPARATE CONST (and why it is closed): a key's grant is the only thing
 * standing between a machine principal and the agency's verbatim transcripts and
 * money. An unknown capability at issuance is REJECTED, never ignored — silently
 * dropping a typo would mint a key the owner believes is narrower than it is, and
 * silently accepting one would mint a grant nothing in the code can check.
 *
 * The list is normative in the contract appendix (§17.0.5). It is declared here
 * once so that key issuance, the per-operation requirement table, the `agent_keys`
 * CHECK constraint and the capabilities response all derive from the same literal.
 * Sibling of `agent-read-registry.ts`, which owns the claim/plane vocabulary only.
 *
 * Design reference: `investigations/agent-read-api-design-2026-07-31.md` §8.
 */

/**
 * Adding one is a contract change: it widens what a key can be granted, so it
 * travels with a migration for the `agent_keys` CHECK, an entry in the
 * per-operation requirement table, and regression coverage.
 */
export const AGENT_CAPABILITIES = [
  /** Verbatim message text: transcripts, search snippets, thread material. */
  "read:messages",
  /** Money: transactions, spend rollups, subscription prices. */
  "read:money",
  /** Observation ENVELOPES (metadata only — the payload is owner-session, #9b). */
  "read:observations_envelope",
  /** The registered dataset queries (#10). Money-bearing datasets ALSO need read:money. */
  "read:datasets",
  /** Filing a hydration request (#11/#12). Execution stays an owner decision. */
  "request:hydration",
  /** Drafting publications (wall posts, vault albums) on the key's pages, and uploading their files. */
  "write:publication_drafts",
  /** Approving those drafts, on the owner's word in the chat (owner 2026-10-27). */
  "approve:publications",
  /**
   * Approving vault albums and nothing else, on the word of the person who asked
   * (owner 2026-11-04). Fans do not see an album, so a content manager's own agent
   * holds this instead of approve:publications, which also reaches paid posts.
   * With write:publication_drafts (as approve:publications) it also renames a
   * Fansly vault album of the key's pages (0451): no approval of its own; and,
   * on the owner's «да», takes cards out of one or deletes one (0477), their
   * files staying in the vault.
   */
  "approve:vault_albums",
  /**
   * Managing fan queues on the key's pages (docs/plans/2026-10-29-fan-queues):
   * preview a rule, create, change, add fans, read results — each write on the
   * word of the person who asked (`requestedBy`). Nothing is sent to a fan.
   */
  "write:fan_queues",
  /**
   * The page's own published material and its statistics, nothing else: the
   * datasets marked `ownContent` (posts, attachments, files, vault, their
   * views and likes, capture coverage, sync streams) with this capability
   * ALONE — no `read:datasets`, so no thread inventory, fans, purchases or
   * money. The ContentOps key's narrow right (owner 2026-10-29).
   */
  "read:content",
  /**
   * The team's work and the facts of every sale on the key's pages: who held
   * the page, the bought PPV's sender, post tips and Campaign, the last
   * writer, and the owner's split (`agentTeamSales`). Needs read:money too.
   * Alone it reads the people registry's feed (`agentPeople`): who is who,
   * their logins, working pages, schedule and Telegram — no money.
   * Whose a sale is is computed in Hub (`sale_homes`, `agentSaleHomesFeed`);
   * what anyone is paid stays the ledger's.
   */
  "read:team",
  /** Granted pages only. Custom fulfillment and publication/queue status, without cards, captions or controls. */
  "read:work_status",
  /**
   * Taking a Hub post off the platform's schedule on the key's pages, any Hub
   * post there, not only this key's drafts (owner 2026-11-11: an agent may take
   * a post off the schedule at any time without asking): the owner's own
   * withdrawal, refusals and all, and the page's schedule read to see it.
   * Never a published post's deletion, never a whole page at once. With it a
   * key also takes off a post put in the schedule by hand, by the platform's
   * post id, once Hub's own fresh read of the page's schedule shows it.
   */
  "withdraw:publications",
  /**
   * Deleting a published post of the key's pages (owner 2026-11-11: only on the
   * owner's «да» for that post — the agent's rules hold that word, Hub does not
   * check it): a post Hub has among the page's own synced posts, never one still
   * in the schedule. A daily ceiling per key, one command per post, the agent's
   * reason in the owner's audit.
   */
  "delete:posts",
  /**
   * Looking at the page's own media: frames (≤ 512 px) of a file of a post in
   * the platform's schedule, pulled through the page's session at its pace —
   * never the file, never a link (owner 2026-11-11). Fansly only; a daily cap
   * per page; a fan's media is refused.
   */
  "look:media",
  /**
   * Matters (ecosystem plan, package D): open, close and comment a matter by
   * its reason key — a finding or a reminder for a person or a role. The
   * agent's own kinds only: the kinds Hub's server mirrors are the server's.
   * Nothing is read back but the matter's key and state.
   */
  "write:matters",
  /**
   * The people registry's pay terms in the people feed (`agentPeople`, which
   * itself needs read:team): each person's share and fix per shift by model,
   * with the day each holds from. Money, for the agency ledger's key only
   * (ecosystem plan 2026-11-12, package A); without it the feed carries none.
   */
  "read:pay_terms",
  /**
   * Proposing a change about a person, or a new person (`agentPersonProposal`):
   * the proposal waits for the owner, who accepts or rejects it; an agent never
   * changes a person itself. Never pay terms (ecosystem plan 2026-11-12).
   */
  "propose:people",
  /**
   * «Войти через хаб» for another service's server, one capability per
   * service, so a key redeems only its own service's codes: it exchanges a
   * one-time sign-in code for «who is this» — the person and whether they are
   * the owner, never a Hub session token — and re-checks that sign-in later
   * (`authSsoRedeem`, `authSsoCheck`; ecosystem plan §3.2). Reads nothing of a
   * page: the key's page grant does not widen it. SIGNIN_CLIENT_CAPABILITIES.
   * ContentOps' answers also carry the person in the registry, and it reads
   * what waits for a person it signed in (`authSsoWaiting`, products plan §4.1).
   */
  "signin:contentops",
  "signin:taskindex",
  "signin:monitor",
  /**
   * Agent reports (ecosystem plan, package O): publish a named markdown page
   * by its slug — the traffic routine's daily summary, a board — that people
   * read in the app. Nothing of the hub's data is read through it.
   */
  "write:reports",
  /**
   * «Состояние» (ecosystem plan, package P): a reporter sends its whole list of
   * routines and copies (`agentSystemRoutines`, `agentSystemCopies`): when each
   * last ran and what it came to, when each copy was taken. Writes nothing
   * else and reads nothing back; the page grant does not widen it.
   */
  "write:system_state",
  /**
   * «Кто этот ключ» for another service's server (ledger, ContentOps,
   * TaskIndex; ecosystem plan §3.3): an agent shows the service its hub key,
   * the service sends Hub the key's sha256 with its OWN key holding this
   * capability (`agentKeyIntrospect`), and learns the agent's code, whether the
   * key is active and when it expires — never a key, a digest or a grant.
   * Reads nothing of a page: the key's page grant does not widen it.
   */
  "introspect:agent_keys",
  /**
   * Custom orders (ecosystem plan 2026-11-12, package I): create an order from
   * the card's fields and the fan's link (Gengar's `/tz`), update its fields,
   * write what the model's group says (partly shot, shot, a revision, a
   * refusal) with the model's message, attach a Telegram card, report the
   * cards no order has, and read the orders of the key's pages. Never money:
   * a payment is a person's «Это оплата?»; never «отдали»: that is the chatter's.
   */
  "write:customs",
  /**
   * The shift report «со слов» (ecosystem plan 2026-11-12, package F): read a
   * person's draft as the person sees it, set what they say of a sale, the
   * comment and «мимо площадки», and hand the shift in — every write with the
   * Telegram sender's id, which must be the person's, and the hand-in also with
   * the message it was said in. Gengar's /smena. Never another person's money.
   */
  "write:shift_reports",
  /**
   * The «Отчёт» board's check after the hand-in (products plan 2026-11-13,
   * package R): read the candidates waiting for a check on the key's pages and
   * answer «замечаний нет» or proposals (whose a sale is, a note), each with
   * why and the messages read. A proposal is a card the person accepts or
   * declines; it is never the person's own word. Never confirms a report.
   */
  "review:shift_reports",
  /**
   * Page management (docs/plans/2026-12-10-page-management): read a granted page's face as Hub last read it,
   * prepare a change of it (the name, the bio, tags, automated messages, tiers' words and order, walls, pins — never
   * a price, a deletion, the username or a published post), see its diff, list, show and discard. Each page's own
   * switch, the owner's, gates it: off, nothing is prepared.
   */
  "write:page_changes",
  /**
   * Approve a page change — its own draft too: equal to the owner's button (owner 2026-12-09) — resolve an unknown one
   * by what the page shows, prepare an undo. What fans read (automated messages, the bio) goes on the owner's word in
   * the chat (the agent's rules hold it). Each page's switch gates it as above.
   */
  "approve:page_changes",
] as const;

export type AgentCapability = (typeof AGENT_CAPABILITIES)[number];

/**
 * The owner's agent door (payouts plan 2026-11-24, §1.8; 0442): a key that acts AS the owner, on the owner's word with
 * a reason on every call, through its own routes (`/api/v1/owner-agent/*`) alone. NOT a capability of the agent plane:
 * a key holding it is no agent principal (every `agentKey` route refuses it), holds nothing else, names the owner's
 * login it acts as (`agent_keys.acts_as_user_id`), and is issued and rotated only by the server's CLI
 * (`owner-agent-keys:issue`). The dashboard lists it and may revoke it; it never issues, changes or replaces one.
 */
export const OWNER_AGENT_CAPABILITY = "act:owner";

/** Every value `agent_keys.capabilities` may hold: the agent plane's matrix and the owner's agent door. */
export const AGENT_KEY_CAPABILITIES = [...AGENT_CAPABILITIES, OWNER_AGENT_CAPABILITY] as const;

export type AgentKeyCapability = (typeof AGENT_KEY_CAPABILITIES)[number];

const AGENT_CAPABILITY_SET: ReadonlySet<string> = new Set(AGENT_CAPABILITIES);

/**
 * Boundary check for an UNVALIDATED capability name (it arrives from an issuance
 * request or from a stored row). Typed callers keep the literal union; only this
 * seam widens to `string`.
 */
export function isAgentCapability(value: string): value is AgentCapability {
  return AGENT_CAPABILITY_SET.has(value);
}
