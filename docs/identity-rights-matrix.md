# Identity rights matrix

One login is not one set of rights. Every person in the
agency has a single account and signs in to the dashboard and the chat
extension with the same login and password — but what that
account can actually reach depends on five independent axes, and "the chatter
has an account" answers none of them. This document is the map, and
`tests/rights-matrix.integration.test.ts` is its proof: every row below names
the test case that holds it.

Read with the `auth` every route declares in `packages/contracts/src`
([`routes.ts`](../packages/contracts/src/routes.ts) and the modules it spreads),
[chatter onboarding](runbooks/chatter-onboarding.md) and
[chatter offboarding](runbooks/chatter-offboarding.md).

Account-target operations use immutable `userId`. A login can belong to a new
account after deletion; credentials, rights, cached cards and historical usage
remain bound to the original ID. See
[account deletion](runbooks/user-account-deletion.md).

## The five axes

1. **Role** — `owner`, `team_lead`, `chatter`, `content_manager`. Set at
   invitation, changed only by the owner. (`content_manager` signs in for
   ContentOps alone — see *Honest boundaries*.)
2. **Sign-in method** — a cookie session (the browser) or a device token (both
   clients, minted by `POST /auth/device-tokens/password`). There is no third:
   the API-key lane is gone. The method is a right in
   itself — the same person reaches different things depending on how they
   signed in.
3. **Page assignments** — which pages of which platform the account is granted.
   Resolved from the database on **every request**, so a change lands on the
   next call without a re-login or a re-issued credential.
4. **Device rights** — which sign-ins exist on which machines, and which of the
   four revocation operations has been used on them.
5. **The client's local cache** — the extension's `storage.local`. The hub
   does not own this axis at all; see *Honest boundaries*.

## Role × sign-in method

What each combination reaches. "Assigned" means the page-scoped routes of the
pages that account is granted; the owner is granted every page implicitly.

| Surface (policy kind) | owner, cookie | owner, device token | team_lead, cookie | team_lead, device token | chatter, cookie | chatter, device token | `content_manager` (ContentOps) | chat-extension token (any role) |
|---|---|---|---|---|---|---|---|---|
| Sign in at all (`login`, password sign-in) | yes | yes | yes | yes | yes | yes | **cookie session only** (`login`, and ContentOps' `sso/password`); device token 403 | yes (password sign-in, `client`) |
| Owner console — `/admin/*` (`owner-session`) | **yes** | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |
| A page browser's login and screen — `/page-browser/pages/{label}/login*`, `/screen/*` and its WebSocket (`owner-session`; the WebSocket checks the cookie session and its Origin itself) | **yes** | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |
| A new page's onboarding through its browser — `/page-browser/profiles*` (its proxy, pin, login, screen and its WebSocket), `/page-browser/drafts*` and `/page-browser/proxy-check` (a page's browser started in the dashboard: its proxy pasted and checked, its environment confirmed) (`owner-session`; the WebSocket checks the cookie session and its Origin itself) | **yes** | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |
| Dashboard — `/models`, revenue (`session`) | yes | no (403) | **no (403)** — the console's own reads (`team-lead-reads.ts`) | no (403) | no (403) | no (403) | — | no (403) |
| Cabinet `/account` — `/auth/devices`, `/auth/usage` (`any-session`) | yes | no (403) | yes | no (403) | **yes** | no (403) | `/auth/devices` yes, `/auth/usage` no (403) | no (403) |
| `/auth/me` (`any`) | yes | yes | yes | yes | yes | yes | yes, `products: ["contentops"]` | yes |
| Clients — `/pages`, `/pages/{label}/…` (`any` + page scope) | every page | every page | assigned | assigned | assigned | **assigned** | — | yes, by the role's reach |
| Chat-extension bootstrap — `/client/bootstrap` (`apiKey`) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Chat-extension shared recaps — `/client/pages/{label}/conversations/{fan}/recaps` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Chat-extension archive feed — `/client/pages/{label}/conversations/{fan}/feed` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Chat-extension dossier save — `/client/pages/{label}/fans/{fan}/profile/from-generation` (`apiKey` + page scope) | no (403) | own generations, every page | no (403) | own generations, assigned | no (403) | **own generations, assigned** | — | own generations, by the role's reach |
| Chat-extension own AI spend — `/client/pages/{label}/ai-usage` (`apiKey` + page scope) | no (403) | yes, every page, **own rows only** | no (403) | yes, assigned, own rows only | no (403) | **yes, assigned, own rows only** | — | yes, by the role's reach |
| Chat-extension Spenders statistics — `/client/pages/{label}/spenders/stats` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Chat-extension awaiting-reply queue — `/client/pages/{label}/spenders/awaiting-reply` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Chat-extension greeting lease and send custody — `/client/pages/{label}/fans/{fan}/claim`, POST and GET (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Manual resolve of a held chat-extension send — `/pages/{label}/client-send-custody/{attempt}/resolve` (`session` + page scope) | **yes, every page** | no (403) | **yes, assigned** | no (403) | no (403) | no (403) | — | no (403) |
| List of held chat-extension sends and of the ones resolved by hand — `/client-send-custody` (`session`; the page is a filter in the query) | **yes, every page** | no (403) | **yes, assigned** | no (403) | no (403) | no (403) | — | no (403) |
| The team's actual shifts from the extension's activity — `/team/shifts` (`session`; the page is a filter in the query) | **yes, every page** | no (403) | **yes, assigned** | no (403) | no (403) | no (403) | — | no (403) |
| The share of each page's outgoing messages with an author — `/team/authorship` (`session`) | **yes, every page** | no (403) | **yes, assigned** | no (403) | no (403) | no (403) | — | no (403) |
| The extension's activity beat — `/client/activity` (`apiKey`; a named page that is not the caller's is skipped) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| The extension's connection report and its ticket for ChatGoose Doctor — `/client/connectivity-reports`, `/client/connectivity-ticket` (`apiKey`, then the token's own profile: only `client: "chat-extension"`; in production on `gosling-agency.ru` alone) | no (403) | **no (403)** | no (403) | **no (403)** | no (403) | **no (403)** | — | **yes, own reports and tickets only** |
| Connection reports with names and ChatGoose Doctor's tickets — `/admin/connectivity-reports[/{receipt}]`, `/admin/diag-tickets`, `/admin/diag-tickets/{id}/revoke` (`owner-session`, and the owner is read live again) | **yes** | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |
| «В разговоре»: who is talking to which fan of the page now — `/client/pages/{label}/in-conversation` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| The fan's card across pages — `/client/pages/{label}/fans/{fan}/card` (`apiKey` + page scope). Only a fan of the asked page (he or an account joined to him has a page-fan row or a chat there); asked from an assigned page, it shows the fan's rows on **every** page — the team's alias, subscription and money — and facts and customs only of the pages the caller works, never a message or a text of another page (week-2.md §2) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| «Same person» decision on a suggested account — `/client/pages/{label}/fans/{fan}/links` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| The win-back list and an approach pick — `/client/pages/{label}/win-back`, `/win-back/attempts` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Win-back results by approach and chatter — `/team/win-back/results` (`session`) | **yes, every page** | no (403) | **yes, assigned** | no (403) | no (403) | no (403) | — | no (403) |
| The owner's list of win-back approaches — `/team/win-back/approaches` (`owner-session`) | **yes** | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |
| The shift handoff of a page — `/client/pages/{label}/handoff` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Own draft shift report: read, mark a sale, confirm — `/account/shift-report[/marks\|/confirm]` (`any-session`; only the caller's shifts and sales shared with them) | yes | no (403) | yes | no (403) | **yes** | no (403) | — | no (403) |
| The eight numbers of each chatter's shifts and week — `/team/chatter-numbers` (`session`) | **yes, every page** | no (403) | **yes, assigned** | no (403) | no (403) | no (403) | — | no (403) |
| Shift-report disputes and the payout export — `/team/shift-reports/disputes`, `/team/shift-reports/export` (`session`) | **yes, every page** | no (403) | **yes, assigned** | no (403) | no (403) | no (403) | — | no (403) |
| Split a disputed sale — `POST /team/shift-reports/disputes/{sale}` (`owner-session`) | **yes** | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |
| Delete or correct a fact from the chat — `/client/pages/{label}/fans/{fan}/facts/{fact}` (`apiKey` + page scope; only a fact of a page the caller works) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| Chat-extension "new subscribers" list — `/client/pages/{label}/audience-new` (`apiKey` + page scope) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach |
| AI persona prompts and raw prompts — `/ai/personas`, `/ai/personas/{key}`, `/ai/gateway/stream`, `/admin/ai/personas*` (`owner-session`) | **yes** (legacy writes answer 409: edit in the console) | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |
| Client AI — `/ai/persona-catalog` (metadata, no prompt text), `/ai/features/{feature}` (`apiKey`) | no (403) | yes, every page | no (403) | yes, assigned | no (403) | **yes, assigned** | — | yes, by the role's reach (features behind the owner's switches) |
| Publications (wall posts) — `/admin/publications*`: drafts, approval, cancel, the answer to "unknown", each page's publishing settings, uploaded files (`/admin/publications/files*`) (`owner-session`) | **yes** | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |
| Agent keys — `/agent/keys` (issue, list), `/agent/keys/{id}` (PATCH: a live key's capabilities), `/agent/keys/{id}/replace`, `/agent/keys/{id}/revoke` (`owner-session`; an agent key is refused too) | **yes** | no (403) | no (403) | no (403) | no (403) | no (403) | — | no (403) |

In the `content_manager` column «—» is a 403: such a login reaches only the
operations of `CONTENT_MANAGER_OPERATIONS`
(`apps/runtime/src/services/content-manager-operations.ts`), whatever a route's
own declaration admits — see *Honest boundaries*.

The client bootstrap lists the caller's **active** pages only (a tombstoned
page is never listed, assigned or not) and announces every feature off until
the owner switches it on (the audited `chatExtension*` settings). Its
`bindingsByHost` keeps an owner host binding only when it points at one of
those pages, so a binding never reveals a page the caller is not granted, and
only when the host holds accounts of that page's platform (an OnlyMonster
account binds an OnlyFans page, never a Fansly one). A
live agent key is refused with 403 even on a page it is granted. Its own
suite was removed on 2026-10-20; what holds it now: the chat-extension token's
bootstrap (assigned pages only) in `rights-matrix.integration` › *chatter,
chat-extension token*, an owner's in `signin-handoff.integration` › *THE
BOUNDARY*, and the switches and bindings in `client-features.test.ts`.

Publications (docs/plans/2026-10-23-wall-posts) are the owner's: only the
owner's cookie session drafts, approves, cancels, answers "unknown" and sets a
page's publishing. Besides the owner, an agent key with
`write:publication_drafts` drafts on its granted pages
(`/agent/pages/{label}/publications`, POST and GET), reads those pages' media
for a draft (`/agent/pages/{label}/publication-media`) and edits only the
drafts it wrote (`/agent/publications/{id}`); an edit of an approved one
returns it to draft. A key approves only on its own route and pages, with
`approve:publications` every kind, with `approve:vault_albums` vault albums alone;
the owner's routes refuse every agent key with 403. A key with
`withdraw:publications` (owner 2026-11-11) takes any Hub post of its pages off
the platform's schedule (`/agent/publications/{id}/withdraw`, the owner's
withdrawal services, the same refusals; the owner's audit row names the key)
and reads its pages' schedules (`/agent/pages/{label}/publication-queue`, and
its refresh), as `write:publication_drafts` does. By the platform's post id
(`/agent/pages/{label}/posts/{postRef}/withdraw`) the same key takes any post of
its pages off the schedule, one placed by hand too, once Hub's own read of the
page's schedule (an hour old at most) shows it. A key with `delete:posts`
(owner 2026-11-11, only on the owner's «да» for that post — the agent holds it)
deletes a published post among its page's own posts
(`/agent/pages/{label}/posts/{postRef}/delete`): a daily ceiling per key
(`AGENT_POST_DELETE_DAILY_LIMIT_PER_KEY`), one command per post whichever route
asks, its reason in the owner's audit row with the key. A key that drafts and
approves vault albums (`write:publication_drafts` with `approve:publications` or
`approve:vault_albums`) also renames a Fansly vault album of its pages
(`/agent/pages/{label}/vault-album-renames`, 0451): no approval, one command on
the page's engine, the owner's audit row names the key; with the same rights,
on the owner's «да», it takes cards out of one and deletes one
(`…/vault-album-removals`, `…/vault-album-deletions`, 0477): one command each,
the files staying in the vault, its reason in the owner's audit row. A whole page's
withdrawal stays the owner's. A page outside the grant is the plane's static 404, a key without the
capability 403. The rows are held by `publications.integration`,
`publications-fansly-withdraw.integration` and `agent-post-commands.integration`.

Page management (0463, docs/plans/2026-12-10-page-management) has two doors and one service
(`services/page-changes/service.ts`): the owner's console (`/admin/pages/{label}/page-changes…`, the owner's cookie
session) and agent keys of the page (`/agent/pages/{label}/page-changes…`). `write:page_changes` reads a page's
state and its sets, prepares and discards; `approve:page_changes` approves (its own drafts too — the owner's button),
resolves an unknown or held change and prepares an undo. The page's own switch (`page_publishing_settings.manage_enabled`,
`/admin/pages/{label}/manage`, or the audited CLI `page-manage:page <label> --enable|--disable --owner-user-id … --note …` under the active owner who asked, with source `cli`), its stop, the global `pageManageEnabled`, the limits and the dictionary of forbidden
words are the owner's alone; a key's grant is the owner's (`agent-keys`). A page outside the grant is the plane's static
404, a key without the capability 403, a page whose management is off `409 page_manage_off` on prepare and approve. The
owner's agent door has none of it. A test page's change is never sent (the actor stops it `test_page`).

A key with `look:media` (owner 2026-11-11) sees frames (≤ 512 px) of a file of
its Fansly pages' posts — scheduled, or published ones Hub has among the page's
own posts — and of their own vaults (`/agent/pages/{label}/media-looks`, POST
and GET by id): the page's engine at its pace, one image request (a published
post or a vault file: one read of it first), a daily limit per page, one look
in flight per page; never the file or a link, and a file that is not the page's
own account's is refused. A page outside the grant, or a look or publication of
another page, is the plane's static 404, a key without the capability 403. The
rows are held by `media-looks.integration` and `media-looks-resolve.integration`.

Matters (`/matters…`, package D of the ecosystem plan): a person reads by
session only what is theirs — the owner every matter, a team lead their own
and their role's on their pages, a chatter their own — and nobody but the owner
a matter whose evidence carries money; the extension's narrow token reads the
same, without evidence and never a money matter (`/client/matters`). «Ждут вас»
from matters (`/matters/waiting`) is the dashboard session's. A key with
`write:matters` opens, closes and comments by reason key its own kinds, on its
pages, for living people; the kinds Hub's server mirrors are 409 for it. The
rows are held by `matters.integration`.

Agent reports (`/reports…`, package O of the ecosystem plan): a key with
`write:reports` publishes a named markdown page by its slug and lists what is
published (`/agent/reports…`), each publish leaving an `agent_read_audit` row
with the body's digest and length. A person reads by session: the owner every
report, a team lead only the ones the agent opened to team leads (another is the
same 404 as a missing one), a chatter's session none (403); a device token, an
agent key and an anonymous request are refused. The rows are held by
`agent-reports.integration`.

«Состояние» (`/system/state`, package P of the ecosystem plan): only the
owner's session reads the state of every routine and copy; a team lead, a
chatter, a device token and an agent key do not. A key with
`write:system_state` sends a reporter's whole list of routines and copies
(`/agent/system/routines`, `/agent/system/copies`), never as Hub's own reporter
`hub` and never over a routine another reporter keeps (409); without the
capability it is 403. The matters Hub's server keeps for it (`routine.*`,
`copy.stale`, `reporter.silent`) are 409 for every agent key. The rows are held
by `system-state-rights.integration`.

Agent keys are the owner's too: only the owner's cookie session issues, lists,
revokes and changes one. A live key's capabilities change in place (owner,
2026-10-24): the whole new set replaces the old one, the key sees it on its
next request, and an `agent_key.capabilities_updated` audit row (before, after)
commits with it; a revoked or expired key is 409. The CLI
`agent-keys:capabilities <name> --add … --remove … --owner-user-id … --note …`
does the same under the active owner who asked, with source `cli`. A key's
pages change in place too, from the CLI only (`agent-keys:pages <name> --add …
--remove …`, audited as `agent_key.pages_updated`).

An agent holds one live key (the services give a key its agent's rights), so a
new key is issued only to replace one: `/agent/keys/{id}/replace`, or the CLI
`agent-keys:replace <name> --name <new> --days … --owner-user-id …`. The new
key is the same agent's and takes the old key's pages and capabilities exactly;
the old key is not revoked, it works 24 hours more (its expiry stops sliding)
and ends by itself, so nothing that uses the key stops meanwhile. While both
live neither changes in place (409), and a second replacement is refused. The
rows are held by `agent-read-key-issuance.integration`.

The shared recaps read (chat-extension H-13) is the one route on which a
chatter reads a **restricted generation record**. A stored AI generation
(`ai_generation_content`: its prompt and its output) is otherwise read back
only by the owner; here every chatter granted a page reads the **text** of
that page's recaps, whoever generated them. The owner ruled recaps shared, with
no private recap per chatter (chat-extension `docs/architecture.md` §19
and question 8 of its `docs/hub-pr-plan.md` §6), and the widening
stops exactly there:

- only `fan-summary` generations, and only the two usable ones the recap
  status already describes: the freshest completed full and short recap of the
  fan (and of the persona, when the caller names one);
- never a generation that carries a `contextScope`: one whose context held
  something only its caller saw is that person's draft, not a shared recap, so
  it is excluded from this read, from the recap status, from the Coach attach
  and from the proof of a dossier alike. A recap itself is never scoped: one
  built with the open chat's latest messages (chat-extension X52, owner ruling
  2026-10-17) is the fan's shared recap like any other;
- only on a page granted to the caller (page scope, as on every page route),
  and only while the owner's `recap` switch is on for it;
- only the text and its provenance (`generationRef`, time, persona, coverage):
  no prompt block, no author, no context manifest. The reader names its
  columns, so the rest never leaves the database for this route.

A page that is not the caller's serves no recap in either auth-policy mode;
only the refusal differs. With the policy enforced, the declared page scope
answers before the handler, as on every page route: 403 for a page that is not
granted, 404 for one that does not exist. In `log` mode the handler decides,
and the chat-extension feature check (`requireClientFeature`, the same on
every chat-extension page route) answers both `409 client_feature_disabled`
with the reason `not_granted`, which does not tell a missing page from another
person's.

No test holds its row now: its suite was removed on 2026-10-20.

The archive feed (chat-extension H-9c) is the route on which a device token
reads a conversation's **messages from the hub's own stores**. The dashboard's
read of a stored conversation (`pageConversationPreview`) stays a cookie-session
route; a client saw messages through the desktop read gateway and the event
streams, and the chat-extension token reaches neither, so this is the one way
that token reads message text. Every chatter granted a page reads, for any fan
of that page, what the message archive and the webhook store hold of the chat,
a page at a time:

- only on a page granted to the caller (page scope, as on every page route),
  and only while the owner's `preview` switch is on for it. A page that is not
  the caller's answers as on the shared recaps (403 / 404 with the policy
  enforced, `409 client_feature_disabled` / `not_granted` in `log` mode);
- only one conversation per request, the fan in the path. Another fan's chat
  and the same fan on another page are other conversations and never mixed in;
- the text, the time, the sender, a tip or a price in mills and a caption of
  what is attached. No media id or URL, no prompt, no generation, and nothing
  about who of the team read or wrote what;
- a message deleted on the platform is served as a row flagged `deleted`,
  without its text: the row says a message was there and is gone from the
  chat, with its time, its sender, a tip or a price and a caption. The stores
  keep the text they captured (nothing captured is deleted), and no client
  route hands it on, to the owner's device token no more than to a chatter's;
- it only reads. Nothing is asked of the platform and nothing is queued, so a
  chat read here stays unread on OnlyFans.

Its cursor adds no right and tells nothing: it is signed and bound to the page,
the fan and the person, so one chatter's cursor opens nothing for another; it
is checked after the page and the switch, never in their place; and its state
is sealed, so its holder cannot read from it the hub-wide row ids that bound a
walk (they would say how many messages the whole hub holds). No test holds
its row now: its suite was removed on 2026-10-20.

The dossier save from a stored generation (chat-extension H-5) writes the
fan's dossier, as the older `PUT …/fans/{fan}/profile` does, with one
difference in who decides the text: the caller names one of its own
generations and the hub copies the text from the restricted record. The right
is narrower than the page grant on purpose:

- only the **author's own** generation is found. Another person's generation
  answers 404 exactly as one that does not exist, to a chatter of the same
  page, to the team lead and to the owner alike: the route is no way to learn
  that a generation exists, and no way to publish someone else's;
- only of the page in the path and of the fan in the path, and only a usable
  full recap (the same rule as the shared recaps, so never one with a
  `contextScope`). The fan in the path is the chat: a generation of one fan's
  chat that names another fan is found for neither, so the route never writes
  one fan's recap into another fan's dossier;
- nothing of the record comes back: the answer is the dossier version's
  number and times;
- only on a page granted to the caller, and only while the owner's `recap`
  switch is on for it. A page that is not the caller's answers as on the
  shared recaps (403 / 404 with the policy enforced, `409
  client_feature_disabled` / `not_granted` in `log` mode).

The chat-extension token saves a dossier this way only. No test holds its row
now: its suite was removed on 2026-10-20.

Fresh text (chat-extension H-4c, `liveTextContext` on the AI feature stream;
Fansly since R20 HF-8б) adds no right and no route. A caller who may generate for a page may send the
last messages its client read off that page's open chat; they join the
transcript of that one generation and are stored in its restricted record
only, scoped `contextScope: principal-draft` as above. Two limits keep it
inside what the caller could already do:

- nothing the client sends is read back by anyone else: it reaches no message
  archive, no observation and no dossier, and no shared reader selects a scoped
  generation;
- the check that a snapshot belongs to the chat the request names reads other
  pages' message stores (the archive and the webhook archive) only for pages
  granted to the caller (every page for the owner). A message id that exists
  on a page the caller is not granted is not looked up, so the
  `context_conflict` refusal never says that an id exists there. On Fansly
  (R20 HF-8б) the page's own socket overlay is read too, and only the
  request's page's: it adds no page to what the caller may read.

No test holds it now: its two suites were removed on 2026-10-20.

The own-AI-spend read (chat-extension H-15) answers the **caller's own**
ledger rows on the page of the path, by day, and nothing else: an owner's
device token reads the owner's spend, never a chatter's (everyone's spend is
the owner console's usage report, cookie only). The page is in the path, so
page scope applies as on every page route; a page or a user named in the query
is refused, not ignored. It waits for the owner's master switch
(`chatExtensionEnabled`) and the extension's version
(`chatExtensionMinVersion`); it has no flag of its own and asks for no
platform or host binding. Its row is held by `client-ai-usage.integration`:
every cell, the agent key, and a page that is not granted, tombstoned or
missing, in both auth-policy modes.

The Spenders statistics (chat-extension H-8b) answer **one page's** numbers to
everyone granted it, the same body whoever asks: 30 local days of gross and
creator-net money, tiers by lifetime spend, silence, new payers and how many
payers wait for a reply. They name no fan, and they open no money a device
token could not already read: `/api/v2/spenders` answers the same page's gross
and creator-net totals for a period (`diagnostics`) and every payer's own
amounts to the same callers. The dashboard's revenue routes stay session-only.
The page is in the path; a page or an instant named in the query is refused,
not ignored. It waits for the owner's `stats` switch on the page (OnlyFans
only) and the extension's version, and a page that is not the caller's answers
as on the shared recaps. An answer is kept in the process for up to 60 seconds
and shared between callers; the checks above run on **every** request, before
the kept answer is looked at, so a caller the hub refuses never reads one. No
test holds its row now: its suite was removed on 2026-10-20.

The awaiting-reply queue (chat-extension H-8c) lists **one page's** payers
whose fan wrote after the page's last message, biggest spender first, the same
rows to everyone granted the page. A row names a fan: the platform id and the
names, the lifetime gross, when the fan and the page last wrote, and how many
messages are unread or that this is not known. It opens nothing a device token
could not already read: `/api/v2/spenders` answers the same fields of every
payer of the page to the same callers, and the queue is the hub's own choice
and order of them over the whole page. It only reads: nothing is asked of the
platform and nothing is queued, so a chat listed here stays unread on
OnlyFans. It waits for the same `stats` switch as the statistics (OnlyFans
only) and the extension's version, a page that is not the caller's answers as
on the shared recaps, and nothing is kept between requests. Its cursor adds no
right: it is signed and bound to the page and the person for an hour, so one
chatter's cursor opens nothing for another, and it is checked after the page
and the switch, never in their place. Its state is sealed, so its holder reads
nothing from it, the hub's own id of a fan included. No test holds its row
now: its suite was removed on 2026-10-20.

The greeting lease and send custody (chat-extension H-7b) let a person
granted a page hold a fan's first greeting for themselves and report a send
from the preview; the hub sends nothing itself. What one caller learns about
another is deliberately small:

- the holder of a lease is never named. The answer says `you-elsewhere` (the
  caller's own lease, held by another of their client installs) or
  `someone-else`, and a lease token is answered only to the install that
  holds it;
- a send in flight shows its attempt id and state to everyone granted the
  page, so nobody dispatches over it; its one-time ticket is answered once, to
  the dispatcher, and only its sha256 is stored. A finished send is shown by
  the status read only to the person who dispatched it (their own last send to
  the fan, so their client learns of a manual resolve), never to anyone else;
- a desktop new-follower command whose outcome is unknown shows the same way
  to everyone granted the page, as a send nobody can vouch for
  (`uncertain-held`) under the command's id, and gives no lease: it may have
  greeted the fan. Who queued it is not shown;
- the outcome of a send (`sent`, `failed`) is taken only from the person and
  the client install that dispatched it. `registerNativeSend` records the
  caller's own proven send and frees nobody's custody: over a held send of
  the same part it records the greeting alone, and the send stays held;
- only a confirmed greeting's owner may dispatch the rest of its group, and
  only the owner still gets a lease on a greeted fan.

Which of the owner's switches an action waits for: `claim` and `renew` need
`newcomers`; `dispatch` needs `previewSend` (and `newcomers` for a greeting)
on OnlyFans and `newcomers` alone on Fansly, read from the owner's stored
switches inside the dispatch's own transaction; the status read needs only
the master switch and the minimum version, on a page of a platform where the
custody exists; `release`, `sent` and `failed` end what the hub already
admitted and need only the page grant; `registerNativeSend` reports a send
that already happened and needs only the page grant on a page of such a
platform, so no switch, flag or minimum version ever loses the proof of a
send. What a platform takes of a send is its admission (chat-extension R20
HF-3, `apps/runtime/src/services/client-claim-admission.ts`): OnlyFans, a
greeting or a reply with an AI group; Fansly, a greeting only, with an AI or
a manual group (`manual-greeting-v1`), never a reply. The custody exists on
Fansly since `newcomers` does (chat-extension R20 HF-2): a Fansly page's
`newcomers` is the page's own row of the owner's switches, never the `"*"`
row, and until the owner sets it `claim`, `renew` and `dispatch` there are
`flag_off`. A page
that is not the caller's answers as on every chat-extension page route (403 /
404 with the policy enforced, `409 client_feature_disabled` / `not_granted`
in `log` mode).

The **manual resolve** of a held send is the one right here that is not the
sender's: the owner, or a team lead of the page, ends an unresolved attempt
as sent or not sent after looking at the chat, with a note. It is a cabinet
route (cookie session), so a chatter, any device token and the
chat-extension token are refused; it is audited as
`client.send_custody_resolved` (who, which page, which attempt, which
outcome; no fan id) in the transaction that resolves; and no chat-extension
switch gates it, so a held send stays resolvable while the extension is
switched off. "Not sent" waits for the attempt's ticket to run out (`409
conflict` / `ticket_live` before that): inside it the page may still send. Both rows are held by `client-claim-routes.integration`: every
cell, the agent key, a page that is not granted and one that does not exist,
in both auth-policy modes.

The **list of held sends** (chat-extension H-7e) is what those two people
read before they resolve: every send from the preview whose client never
reported and whose ticket ran out, and, on request, the sends already
resolved by hand. It is the resolve's right and no wider:

- a cabinet route (cookie session) of the owner and team leads. A chatter,
  any device token (the owner's and a team lead's included), the
  chat-extension token and an agent key are refused with 403;
- the owner reads every active page, a team lead the pages assigned to them,
  and a team lead with no page reads an empty list. The page is an optional
  filter in the query, not a path parameter, so the route declares no page
  scope and the handler checks the page itself: 404 for a page that does not
  exist, 403 for one the viewer does not reach, in both auth-policy modes;
- it names the person who dispatched each send and the client install it came
  from, and for a resolved one the resolver and their note. That is more than
  the claim routes tell a chatter (a lease holder is never named there): the
  resolver has to know whom to ask what was sent;
- it serves no text of a message: the custody tables hold none, and the hub
  does not know which text went out. It does serve each send's
  `generationRef`, the id of the AI generation the text came from. That
  generation's record (its prompt and its output) stays restricted: the
  owner reads it on `/ai/restricted/generations/{ref}`, and a team lead
  learns the id here, not the text. It says whether the fan's greeting is on
  record, in the words of the claim status read, and not the greeting's
  message id;
- it only reads the hub's own records: nothing is asked of OnlyFans, nothing
  is queued and nothing is written, the audit trail included. No
  chat-extension switch gates it.

Its own suite was removed on 2026-10-20; what holds it now: the
chat-extension token's 403 in `rights-matrix.integration` › *chatter,
chat-extension token*, and a chatter's session refused in
`workboard-chatter-access.integration`. How to judge a held send is
[the held-sends runbook](runbooks/client-held-sends.md).

The "new subscribers" list (chat-extension H-7c) answers who subscribed to a
page, or came back to it, inside a window of up to 720 hours: the fan's id and
names, when they subscribed, their subscription as the hub holds it, a
summary of the chat (times and a count, no text) and where the greeting
stands. The whole list of a page's subscribers is
`/pages/{label}/subscribers`, by the role's reach; here only those of the
window:

- only on a page granted to the caller (page scope, as on every page route),
  and only while the owner's `newcomers` switch is on for it. A page that is
  not the caller's answers as on the shared recaps (403 / 404 with the policy
  enforced, `409 client_feature_disabled` / `not_granted` in `log` mode);
- nobody of the team is named. A row's `claim` carries the states the claim
  status read answers for the same fan and caller and nothing more: a lease
  reads `you-elsewhere` or `someone-else`, a finished send shows only to the
  person who dispatched it, and a greeting says that the fan is greeted, never
  by whom;
- it only reads the hub's own records. Nothing is asked of the platform and
  nothing is queued, so no chat is marked read on OnlyFans.

Its cursor adds no right: it is signed and bound to the page and the person,
so one chatter's cursor opens nothing for another, and it is checked after the
page and the switch, never in their place. No test holds its row now: its suite was removed on 2026-10-20.

The **chat-extension token** (chat-extension H-3) is a device token the
extension asks for at password sign-in with `client: "chat-extension"`. The
sign-in echoes `client`, the token row keeps the profile for good (a trigger
refuses any change), and the bootstrap names it in `identity.tokenClient`.
From then on it signs in without a password, and so does the Workboard session
opened from it (`authWebLink`, `narrow` in `/auth/me`). **One rule covers both**
(`withoutPassword`, `apps/runtime/src/services/auth.ts`): such a sign-in has the
rights of its person's role, except that

- an owner acts as a chatter there: no owner console, no other people's money
  and no decision, though every page of its realm stays open to it;
- no dashboard route opens to it, a team lead's neither (`requireDashboardUser`);
- what asks for the password stays closed, a plain 403 with no `reason`: where
  the person is paid, the password, the list of sign-ins and ending them, the
  decision of a dispute between two chatters (`PASSWORD_ONLY_OPERATIONS`,
  `packages/contracts/src/web-session-scopes.ts`). Where payouts go is not even
  told: only that it is written, and when.

Page scope applies to it as to anyone, and a revoked or expired token answers
401 with its reason; the session opened from it ends with it. On the capture
lane the token sends only `ai_acceptance`, journaled as
`chat-extension@<version>`, and `client_health` (chat-extension H-11b), and it
can never carry the desktop harvest capability. A `client_health` report is never journaled, from any
token: the journal keeps the payload and the user forever. The lane folds it
into hourly rollups that hold no user, page or fan (the `client_health_*_hourly`
tables) and drops the report; with `chatExtensionHealthIngestEnabled` off (or
the master switch off) it accepts the report and keeps nothing, and the
bootstrap does not list `client-health-perf-v1`, so the extension does not send
one. Held by `client-sdk-compat.integration` (a report folded, never
journaled), `client-token-scopes.test.ts` (the token's two capture kinds) and
`client-features.test.ts` (kept only with both switches on). The owner reads the rollups at
`GET /api/v1/admin/client-health` (chat-extension H-11c), an `owner-session`
route like the rest of the owner console: no device token reaches it, the
extension's own included. It names no person, since the rollups hold none: the
figures are by client version and host build, and a group of fewer than 20
observations in the range asked for shows its size and no mean, maximum or
percentile. That floor is on the range of one read and no narrower: the mean
and the maximum of a few observations can be worked out from two reads of
larger ranges, so it keeps a thin figure from being read as the version's and
does not seal a small group off. Contract verdicts and counters are counts of
reports and events and are shown at any size. No test holds this read now:
its suite was removed on 2026-10-20. Its AI generations wait for
the owner's switches (`chatExtensionEnabled`, the Coach / Recap / Review flags) and its
version for `chatExtensionMinVersion`, and each generation record is labelled
`clientProfile: "chat-extension"`. A full device token of the same person is
untouched. Held by `signin-handoff.integration` › *THE BOUNDARY* (an owner's
token and the session opened from it, on every route of the console), by
`device-token-client-profile.integration` and by `rights-matrix.integration` ›
*chatter, chat-extension token*.

**Connection diagnostics** turn that rule around: the extension's two routes
(`clientConnectivityReport`, `clientConnectivityTicket`) take its narrow token
and refuse a full device token of the same person, because a named report of a
person's computer has one sender. Both answer 503 while
`chatExtensionConnectivityEnabled` or the extension's master switch is off, and
the bootstrap lists `connectivity-reports-v1` only while both are on. ChatGoose
Doctor itself has no login at all: `/api/v1/diag/*` opens with a ticket
(`Authorization: DiagTicket CGD-…`), which is no principal, reaches nothing
else and dies with its login or person. The owner gives tickets out in the
console or with `cli.js diag:issue`; the extension takes one for its own person
for 24 hours, never with a VPN node, and a guest's ticket never has one
either. A VPN probe key is good for one hour, is given to one caller once and
is never logged. Only the owner's console session reads the reports. Held by
`rights-matrix.integration` › *connection reports*,
`device-token-client-profile.integration` and
`client-connectivity-console.integration`.

Three consequences worth stating out loud, because each has already surprised
someone:

- **A device token is never an owner session.** The owner signing in to a
  client on a chatter's machine gets a client principal, not the console — this
  is the mechanical half of Р10 (the two owner accounts stay separate).
- **The cabinet is cookie-only.** A device token on `/auth/devices` answers 403,
  not 401, and carries no `reason`: it is a scope decision, not a dead
  credential, and a client must not wipe its custody over it.
- **The dashboard and the cabinet are different gates.** A chatter holds a real
  cookie session and still cannot open `/models`; `any-session` is the
  self-serve surface, `session` is the dashboard.
- **Persona prompts are owner content.** No device token — any role, any client
  version, a legacy token with no client profile, the owner's own — reads a
  persona's system prompt, writes or archives a persona, or sends a raw prompt.
  Before this cutover every full device token could do all of that, with no
  audit row (the narrow chat-extension token never could). The clients keep
  exactly what they use: the metadata catalog and the feature lane, where the
  hub assembles the prompt itself.

## The event matrix

| Event | What must happen | How it is verified |
|---|---|---|
| Assigned a Fansly page | `GET /pages` and `/auth/me` for the device token carry it on the next request; the page's operations open | `rights-matrix.integration` › *row «assigned a Fansly page»* |
| Assignment removed | The Fansly page's operations answer 403 (404 for a label that never existed); the removed pages leave `GET /pages`; the pages that remain still work | `rights-matrix.integration` › *row «assignment removed»* |
| Revoked one sign-in | The other device of the same person keeps working; the revoked one answers 401 `reason: token_revoked` | `rights-matrix.integration` › *row «revoked one sign-in»*; the reason itself: `auth-unauthorized-reason.integration` |
| Revoked every device | Every device token 401s; **the cookie session stays alive** | `rights-matrix.integration` › *row «revoked every device»* |
| Terminated all access | Device tokens, sessions and active links all die; a fresh `login` with the same valid password still works | `rights-matrix.integration` › *row «terminated all access»*; the counts: `auth-devices.integration` |
| Password reset by link | The old password 401s and the new one 200s; every prior device token and session 401s | `rights-matrix.integration` › *row «password reset by link»*; the link lifecycle: `account-links.integration` |
| Deactivated | Every credential 401s and both sign-in lanes refuse **with no oracle** — byte-identical answers for a disabled account and for one that never existed | `rights-matrix.integration` › *row «deactivated»*; the tombstone and the frozen mutations: `user-deactivation.integration` |
| Deleted and login reused | Old credentials/links and old-ID actions fail; a new account has a new ID and only newly assigned access; old audit/spend attribution survives | `user-identity-reuse.integration` |
| Stale username route or old card | It cannot resolve to a replacement user, including numeric logins | `user-identity-reuse.integration` |
| Persona edited | Only the owner by cookie, through `/admin/ai/personas`: every change is compare-and-set on the version (a stale tab gets 409) and commits an `ai_persona.created` / `updated` / `archived` audit row with no prompt text in the same transaction. The legacy `/ai/personas` writes are retired (409 for the owner, 403 for every bearer) | `rights-matrix.integration` › *row «persona edited»* |
| Persona prompts are owner content | Every device token — fresh or legacy, full or the chat-extension's narrow one, any role, the owner's included — and a chatter's cookie session answer 403 on the full-text list, the legacy writes and the raw prompt gateway; nothing changes and no AI spend is booked; the catalog still answers 200 to every device token without prompt text | `rights-matrix.integration` › *row «persona prompts are owner content»*; both enforcement modes: `auth-policy.integration` |
| Client AI keeps working | A chatter's device token, a legacy one included, still streams through `/ai/features/{feature}` | `rights-matrix.integration` › *row «client AI keeps working»* |
| Roles | owner: every page, console by cookie only; team_lead: Workboard by cookie, not the console's own reads (`team-lead-reads.ts`) nor the owner's routes, clients by assignment; chatter: cabinet and clients, never the dashboard; `content_manager`: a cookie session that opens ContentOps alone, every operation off `content-manager-operations.ts` 403, no device token | `rights-matrix.integration` › *§7 — roles* (five cases). The declarative policy grid per module: `auth-policy.integration` |
| Another person signs in on the same PC | The principal and the assigned pages are the new person's; what the extension kept in the browser profile's `storage.local` stays there | **not the hub's** — see *Honest boundaries* |
| No pages of that platform | The extension shows CG-HUB-05 | **unit tests in the client** |

`auth-policy.integration.test.ts` is deliberately **not** extended with the
roles row: it pins the declarative policy layer against the legacy in-handler
guards in both enforcement modes and has no device tokens or password sign-in in
its fixture. The roles row is about principals, not about the two layers
agreeing, so it lives here in one place.

## Honest boundaries

The matrix is only worth having if it also says what the hub does **not**
control.

- **The hub does not own the chatter's Fansly session.** A chatter stays logged
  into Fansly in their own Firefox regardless of every revocation here. Signing
  them out of Fansly is a manual step of the offboarding runbook.
- **"Revoke all devices" is not "this person is out."** By design (§4.4) it
  touches device tokens only: the cookie session survives. Use
  **«Завершить все входы»** (terminate all access) for a real cut-off, and
  deactivation to close the account. (A legacy API key used to survive it
  too; that half of the trap is gone with the lane.)
- **The chat-extension token narrows a client, not a person.** A leaked one
  opens what its person's role opens, never the owner's part and never what
  asks for the password; the person who signed it in can still sign in again
  with the same password and take a full device token. An application rollback
  to a hub older than H-3 also reads a narrow token as a full one until the
  next forward deploy. Before
  rolling back past H-3, list the live narrow tokens read-only
  (`select id, user_id, label from device_tokens where client_profile is not
  null and revoked_at is null and expires_at > now()`) and revoke each one in
  the cabinet (the person's card, «Завершить вход на устройстве»); the
  extension signs in again after the forward deploy.
- **The extension's local data outlives the account.** What the extension
  keeps in the browser profile's `storage.local` stays on the machine when an
  assignment or the whole account is removed. Nothing the hub does reaches it.
- **A `content_manager` login opens ContentOps alone.** It signs in by cookie
  (Hub's `login`, or ContentOps' own form through `sso/password`) and Hub hands
  it on to ContentOps. Every operation outside `CONTENT_MANAGER_OPERATIONS`
  (`apps/runtime/src/services/content-manager-operations.ts`: who am I, its own
  sign-ins and password) answers 403 before its handler runs, so an operation
  added later stays closed to it until it is written there. It gets no device
  token (403), and ContentOps' form refuses the owner's login before any check.
  Held by `rights-matrix.integration` › *content_manager: a session that opens
  ContentOps alone*.

## Where this is enforced

Declarations live in `packages/contracts/src/routes.ts` (`auth: { kind, scope }`);
the verdict is computed in `apps/runtime/src/api/auth-policy.ts` by running the same guard
functions the handlers call (`requireOwner`, `requireDashboardUser`,
`requireSessionUser`, `requireApiKeyUser` — whose name is historical: the one
bearer it admits is a device token), so a declared
decision and an in-handler decision cannot drift apart by construction. Page scope resolves
through `canAccessPage` against `assignedPageIds`, recomputed per request.
